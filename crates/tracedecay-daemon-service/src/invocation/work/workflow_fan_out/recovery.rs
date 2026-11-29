//! Durable restart recovery for workflow fan-out runs.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tracedecay_contracts::{
    ApplicationContractError, ApplicationProblem, CancellationContext, Deadline, RequestContext,
    RequestId,
};
use tracedecay_domain::UtcMicros;

use crate::invocation::recovery_schedule::{timer_fired, wait_for_recovery};

use super::super::workflow_effect_journal::workflow_storage_problem;
use super::super::workflow_run_control::{
    workflow_run_storage_problem, workflow_runtime_unavailable,
};
use super::super::{RegisteredWorkRuntime, work_background_context};
use super::reconcile_workflow_fan_out;
use tracedecay_contracts::now_micros;

const RECOVERY_RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(5);
const IDLE_SAFETY_INTERVAL: std::time::Duration = std::time::Duration::from_mins(1);

struct RecoveredWorkflowFanOutPageV1 {
    continuation: Option<tracedecay_contracts::WorkflowActiveRunRecoveryCursorV1>,
    has_pending_work: bool,
}

impl RecoveredWorkflowFanOutPageV1 {
    fn next_wait(&self, sweep_has_pending_work: &mut bool) -> (std::time::Duration, bool) {
        *sweep_has_pending_work |= self.has_pending_work;
        if self.continuation.is_some() {
            (std::time::Duration::from_millis(100), false)
        } else if *sweep_has_pending_work {
            (RECOVERY_RETRY_DELAY, false)
        } else {
            (IDLE_SAFETY_INTERVAL, true)
        }
    }
}

pub(crate) async fn reconcile_active_workflow_fan_out(
    registered: &RegisteredWorkRuntime,
    attempt_processes: Arc<super::super::super::work_attempt_exec::WorkAttemptProcessRegistryV1>,
    project_root: &Path,
    observability_producer: Option<
        Arc<tracedecay_application::observability::BoundedObservabilityProducerV1>,
    >,
) -> Result<(), ApplicationProblem> {
    reconcile_active_workflow_fan_out_page(
        registered,
        attempt_processes,
        project_root,
        observability_producer,
        None,
    )
    .await
    .map(|_| ())
}

#[tracing::instrument(
    name = "daemon.service.workflow.reconcile_fan_out_page",
    level = "trace",
    skip_all
)]
async fn reconcile_active_workflow_fan_out_page(
    registered: &RegisteredWorkRuntime,
    attempt_processes: Arc<super::super::super::work_attempt_exec::WorkAttemptProcessRegistryV1>,
    project_root: &Path,
    observability_producer: Option<
        Arc<tracedecay_application::observability::BoundedObservabilityProducerV1>,
    >,
    cursor: Option<tracedecay_contracts::WorkflowActiveRunRecoveryCursorV1>,
) -> Result<RecoveredWorkflowFanOutPageV1, ApplicationProblem> {
    let services = tracedecay_application::work::RegisteredWorkflowApplicationServicesV1::attach(
        &registered.database,
    )
    .await
    .map_err(|error| workflow_storage_problem(&error))?;
    let registered_authority = tracedecay_domain::WorkAuthority::new(
        registered.grant.scope.project_id.clone(),
        registered.grant.scope.repository_id.clone(),
        registered.grant.scope.worktree_id.clone(),
        registered.actor.clone(),
        registered.grant.digest.clone(),
    )
    .map_err(|_| workflow_runtime_unavailable())?;
    let page = {
        let (authority, cursor) = (registered_authority.clone(), cursor.clone());
        services
            .read(move |services| {
                tracedecay_contracts::WorkflowRunReadPort::active_projection_page(
                    services.effects(),
                    &authority,
                    cursor.as_ref(),
                )
                .map_err(workflow_run_storage_problem)
            })
            .await?
    };
    let has_active_runs = !page.projections.is_empty();
    for projection in page.projections {
        let Some(identity) = projection
            .fan_out_plans()
            .values()
            .flat_map(|plan| &plan.children)
            .map(|child| &child.attempt_identity)
            .next()
        else {
            continue;
        };
        let context = work_background_context(registered, identity)
            .map_err(|_| workflow_runtime_unavailable())?;
        Box::pin(reconcile_workflow_fan_out(
            registered,
            &services,
            &context,
            projection,
            now_micros(),
            Arc::clone(&attempt_processes),
            project_root,
            observability_producer.clone(),
        ))
        .await?;
    }
    let census_page = services
        .read(move |services| {
            tracedecay_contracts::WorkflowFanOutCensusReadPort::census_backfill_projection_page(
                services.effects(),
                &registered_authority,
                cursor.as_ref(),
            )
            .map_err(|_| workflow_runtime_unavailable())
        })
        .await?;
    if census_page.continuation != page.continuation {
        return Err(workflow_runtime_unavailable());
    }
    let has_pending_work = has_active_runs || !census_page.projections.is_empty();
    for projection in census_page.projections {
        let Some(identity) = projection
            .fan_out_plans()
            .values()
            .flat_map(|plan| &plan.children)
            .map(|child| &child.attempt_identity)
            .next()
        else {
            return Err(workflow_runtime_unavailable());
        };
        let context = work_background_context(registered, identity)
            .map_err(|_| workflow_runtime_unavailable())?;
        super::super::workflow_census::persist_workflow_fan_out_census(
            registered,
            &services,
            &context,
            &projection,
            now_micros(),
            observability_producer.clone(),
        )
        .await;
    }
    Ok(RecoveredWorkflowFanOutPageV1 {
        continuation: page.continuation,
        has_pending_work,
    })
}

async fn resume_work_attempts_for_workflow_recovery(
    registered: &RegisteredWorkRuntime,
    context: &RequestContext,
) -> Result<(), ApplicationProblem> {
    let work = tracedecay_application::work::RegisteredWorkApplicationServicesV1::attach(
        &registered.database,
    )
    .map_err(|error| {
        tracing::error!(
            ?error,
            stage = "work_application_services",
            "workflow fan-out startup recovery authority failed"
        );
        workflow_runtime_unavailable()
    })?;
    // Restart recovery fences open attempts and retains their uncertain
    // outcome. It does not authorize dispatching an existing identity again.
    work.resume_attempts(
        context.clone(),
        tracedecay_contracts::ResumeWorkAttemptsCommand {
            occurred_at: now_micros(),
        },
    )
    .await
    .map_err(|error| {
        tracing::error!(
            ?error,
            stage = "resume_work_attempts",
            "workflow fan-out startup recovery authority failed"
        );
        workflow_runtime_unavailable()
    })?;
    Ok(())
}

#[tracing::instrument(
    name = "daemon.service.workflow.recover_fan_out_startup",
    level = "trace",
    skip_all
)]
async fn recover_workflow_fan_out_startup(
    registered: &RegisteredWorkRuntime,
) -> Result<(), ApplicationProblem> {
    let context = workflow_fan_out_recovery_context(registered).map_err(|error| {
        tracing::error!(
            ?error,
            stage = "startup_context",
            "workflow fan-out startup recovery authority failed"
        );
        workflow_runtime_unavailable()
    })?;
    resume_work_attempts_for_workflow_recovery(registered, &context).await
}

fn workflow_fan_out_recovery_context(
    registered: &RegisteredWorkRuntime,
) -> Result<RequestContext, ApplicationContractError> {
    const BACKGROUND_DEADLINE_MICROS: i64 = 86_400_000_000;
    RequestContext::new(
        registered.actor.clone(),
        registered.grant.scope.clone(),
        registered.grant_at(now_micros()),
        RequestId::new("workflow-fan-out-startup-recovery")?,
        Deadline::new(UtcMicros(
            now_micros().0.saturating_add(BACKGROUND_DEADLINE_MICROS),
        ))?,
        CancellationContext::active("cancel.workflow-fan-out-startup-recovery")?,
    )
}

#[derive(Clone)]
pub(crate) struct WorkflowFanOutRecoveryOwnerV1 {
    inner: Arc<WorkflowFanOutRecoveryInnerV1>,
}

struct WorkflowFanOutRecoveryInnerV1 {
    cancellation: tracedecay_runtime_core::cancellation::CancellationToken,
    task: std::sync::Mutex<Option<tracedecay_runtime_core::native_runtime::NativeTask<()>>>,
    registered: Arc<std::sync::Mutex<RegisteredWorkRuntime>>,
}

impl WorkflowFanOutRecoveryOwnerV1 {
    pub(crate) fn mount(
        registered: RegisteredWorkRuntime,
        attempt_processes: Arc<
            super::super::super::work_attempt_exec::WorkAttemptProcessRegistryV1,
        >,
        project_root: PathBuf,
        observability_producer: Option<
            Arc<tracedecay_application::observability::BoundedObservabilityProducerV1>,
        >,
        holder_admission: tracedecay_agent_hosts::native_integration::WorktreeHolderAdmissionFenceV1,
    ) -> Result<Self, ApplicationProblem> {
        let holder_root = project_root
            .canonicalize()
            .map_err(|_| workflow_runtime_unavailable())?;
        let cancellation = tracedecay_runtime_core::cancellation::CancellationToken::new();
        let worker_cancellation = cancellation.clone();
        let mut durable_writes = registered.durable_write_signal.subscribe();
        let registered = Arc::new(std::sync::Mutex::new(registered));
        let worker_registered = Arc::clone(&registered);
        let task = tracedecay_runtime_core::native_runtime::NativeTask::spawn(async move {
            let mut cursor = None;
            let mut resume_pending = true;
            let mut sweep_has_pending_work = false;
            loop {
                if cursor.is_none() {
                    // Mark before reading: a write during the sweep must wake
                    // the subsequent idle wait instead of being lost.
                    durable_writes.borrow_and_update();
                    sweep_has_pending_work = false;
                }
                let admission = tokio::select! {
                    biased;
                    () = worker_cancellation.cancelled() => return,
                    admission = holder_admission.admit_holders([holder_root.clone()]) => admission,
                };
                let Some(_holder_admission) = admission else {
                    tracing::warn!(
                        root = %holder_root.display(),
                        "workflow fan-out restart recovery is fenced by native worktree cleanup"
                    );
                    tokio::select! {
                        biased;
                        () = worker_cancellation.cancelled() => return,
                        elapsed = timer_fired(
                            "workflow fan-out recovery",
                            RECOVERY_RETRY_DELAY,
                        ) => {
                            if elapsed {
                                continue;
                            }
                            return;
                        }
                    }
                };

                if resume_pending {
                    let resume_registered = worker_registered
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .clone();
                    let resume = recover_workflow_fan_out_startup(&resume_registered);
                    tokio::pin!(resume);
                    let resumed = tokio::select! {
                        biased;
                        () = worker_cancellation.cancelled() => {
                            return;
                        }
                        result = &mut resume => result,
                    };
                    match resumed {
                        Ok(()) => resume_pending = false,
                        Err(problem) => {
                            tracing::warn!(
                                ?problem,
                                "workflow fan-out startup recovery remains pending"
                            );
                            drop(_holder_admission);
                            tokio::select! {
                                biased;
                                () = worker_cancellation.cancelled() => return,
                                elapsed = timer_fired(
                                    "workflow fan-out recovery",
                                    RECOVERY_RETRY_DELAY,
                                ) => {
                                    if elapsed {
                                        continue;
                                    }
                                    return;
                                }
                            }
                        }
                    }
                }

                let page_registered = worker_registered
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone();
                let page = reconcile_active_workflow_fan_out_page(
                    &page_registered,
                    Arc::clone(&attempt_processes),
                    &project_root,
                    observability_producer.clone(),
                    cursor.clone(),
                );
                tokio::pin!(page);
                let (delay, idle) = tokio::select! {
                    biased;
                    () = worker_cancellation.cancelled() => {
                        return;
                    }
                    result = &mut page => match result {
                        Ok(page) => {
                            let wait = page.next_wait(&mut sweep_has_pending_work);
                            cursor = page.continuation;
                            wait
                        }
                        Err(problem) => {
                            tracing::warn!(
                                ?problem,
                                "bounded workflow fan-out recovery page failed"
                            );
                            (RECOVERY_RETRY_DELAY, false)
                        }
                    },
                };
                drop(_holder_admission);
                if wait_for_recovery(
                    &mut durable_writes,
                    &worker_cancellation,
                    "workflow fan-out recovery",
                    delay,
                    idle,
                )
                .await
                .is_none()
                {
                    return;
                }
            }
        })
        .map_err(|error| {
            tracing::error!(%error, "workflow fan-out recovery could not start");
            workflow_runtime_unavailable()
        })?;
        Ok(Self {
            inner: Arc::new(WorkflowFanOutRecoveryInnerV1 {
                cancellation,
                task: std::sync::Mutex::new(Some(task)),
                registered,
            }),
        })
    }

    pub(crate) fn refresh_admission(&self, registered: &RegisteredWorkRuntime) {
        let mut retained = self
            .inner
            .registered
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Future recovery pages use the same complete admission as requests.
        // Keep the existing recovery owners and signal; copying the published
        // fan-out owner into its own retained state would also create a cycle.
        retained.grant = registered.grant.clone();
        retained.policy_digest = registered.policy_digest.clone();
        retained.configuration_digest = registered.configuration_digest.clone();
        retained.work_topology_policy = registered.work_topology_policy.clone();
        retained.proposal_routing = registered.proposal_routing.clone();
        retained.evidence_retrieval = registered.evidence_retrieval.clone();
    }

    /// Stop this owner from starting another fan-out reconciliation pass,
    /// synchronously. See
    /// [`super::super::super::work_blocked_interval_recovery::WorkBlockedIntervalObservationRecoveryOwnerV1::cancel`]
    /// for why cancellation is hoisted ahead of the join. Idempotent.
    pub(crate) fn cancel(&self) {
        self.inner.cancellation.cancel();
    }

    pub(crate) async fn shutdown(&self) {
        self.cancel();
        let task = self
            .inner
            .task
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(task) = task {
            let outcome = task.wait().await;
            if outcome != tracedecay_runtime_core::native_runtime::NativeTaskOutcome::Completed(())
            {
                tracing::warn!(?outcome, "workflow fan-out recovery shutdown failed");
            }
        }
    }
}

impl Drop for WorkflowFanOutRecoveryInnerV1 {
    fn drop(&mut self) {
        self.cancellation.cancel();
        let task = match self.task.get_mut() {
            Ok(task) => task.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        if let Some(task) = task {
            task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use tracedecay_application::work::RegisteredWorkflowApplicationServicesV1;
    use tracedecay_contracts::{WorkflowAdmissionSnapshot, work_executable_catalog_digest};
    use tracedecay_domain::test_fixtures::{digest, id};
    use tracedecay_domain::{
        UtcMicros, WorkAttemptIdentityV1, WorkflowDefinition, WorkflowRunCommand,
        WorkflowRunEventContext, WorkflowRunProjection, WorkflowStep, WorktreeId,
    };

    use super::super::super::super::work_attempt_exec::WorkAttemptProcessRegistryV1;
    use crate::invocation::tests::RegisteredWorkFixture;

    #[test]
    fn a_reconcile_page_dispatches_a_child_from_a_synchronous_host() {
        let registry = Arc::new(WorkAttemptProcessRegistryV1::default());
        let identity = WorkAttemptIdentityV1::new(
            id("task.fan-out-page"),
            id("run.fan-out-page"),
            id("attempt.fan-out-page"),
        )
        .expect("attempt identity");
        let worktree_id: WorktreeId = id("worktree.fan-out-page");
        let (ran, child_ran) = std::sync::mpsc::channel();

        let dispatched = tracedecay_runtime_core::native_runtime::block_on(async {
            assert!(tokio::runtime::Handle::try_current().is_ok());
            registry.spawn_for_worktree(&identity, &worktree_id, move |_cancellation| async move {
                let _ = ran.send(());
            })
        })
        .expect("native runtime");

        assert!(dispatched, "the page must dispatch the child");
        child_ran
            .recv_timeout(Duration::from_secs(30))
            .expect("the dispatched child must run");
    }

    async fn cancel_recovery_run(
        services: &RegisteredWorkflowApplicationServicesV1,
        projection: WorkflowRunProjection,
    ) {
        let run_id = projection.run_id().clone();
        let cancelling = services
            .apply_run(
                run_id.clone(),
                projection.sequence(),
                WorkflowRunCommand::RequestCancellation,
                WorkflowRunEventContext {
                    command_id: id(&format!("command.{}.cancel", run_id.as_str())),
                    input_digest: digest('2'),
                    occurred_at: UtcMicros(2),
                },
            )
            .await
            .expect("request cancellation");
        let terminal = services
            .apply_run(
                run_id.clone(),
                cancelling.sequence(),
                WorkflowRunCommand::ReconcileCancelled,
                WorkflowRunEventContext {
                    command_id: id(&format!("command.{}.cancelled", run_id.as_str())),
                    input_digest: digest('3'),
                    occurred_at: UtcMicros(3),
                },
            )
            .await
            .expect("settle cancellation");
        assert!(terminal.status().is_terminal());
    }

    #[tokio::test]
    async fn registered_pages_only_idle_after_a_complete_empty_sweep() {
        let fixture = RegisteredWorkFixture::start("fan-out-recovery-pages").await;
        let registered = fixture
            .service
            .project_runtimes
            .read::<super::RegisteredWorkRuntime, _, _>(fixture.project.path(), Clone::clone)
            .await
            .expect("registered Work runtime");
        // Control the durable page contents without a concurrent owner
        // consuming or changing them between assertions.
        registered.shut_down_background_recovery().await;
        let services = RegisteredWorkflowApplicationServicesV1::attach(&fixture.database)
            .await
            .expect("registered workflow services");
        let processes = Arc::clone(&fixture.service.work_attempt_processes);

        let empty = super::reconcile_active_workflow_fan_out_page(
            &registered,
            Arc::clone(&processes),
            fixture.project.path(),
            None,
            None,
        )
        .await
        .expect("empty recovery page");
        assert!(empty.continuation.is_none());
        assert!(!empty.has_pending_work);
        let mut sweep_has_pending_work = false;
        assert_eq!(
            empty.next_wait(&mut sweep_has_pending_work),
            (super::IDLE_SAFETY_INTERVAL, true)
        );

        let catalog_digest = work_executable_catalog_digest().expect("Work executable catalog");
        let definition = WorkflowDefinition::new(
            id("workflow.definition.recovery-pages"),
            1,
            registered.grant.scope.project_id.clone(),
            vec![WorkflowStep {
                step_id: id("prepare"),
                operation: id("operation.work.start_attempt"),
                predecessors: std::collections::BTreeSet::new(),
                inputs: Vec::new(),
                outputs: vec![id("context")],
                fan_out: None,
            }],
            registered.policy_digest.clone(),
            registered.configuration_digest.clone(),
            catalog_digest.clone(),
        )
        .expect("workflow definition");
        let admission = WorkflowAdmissionSnapshot {
            policy_digest: registered.policy_digest.clone(),
            configuration_digest: registered.configuration_digest.clone(),
            catalog_digest,
            topology_digest: digest('c'),
            provider_registry_digest: digest('d'),
        };
        let mut active_run = None;
        // The durable query pages 32 journal heads, including terminal heads.
        // Only the first head remains active; the last page is wholly terminal.
        for ordinal in 0..=32 {
            let projection = services
                .admit_run(
                    id(&format!("run.recovery-pages.{ordinal:02}")),
                    definition.clone(),
                    admission.clone(),
                    Vec::new(),
                    WorkflowRunEventContext {
                        command_id: id(&format!("command.recovery-pages.{ordinal:02}.admit")),
                        input_digest: digest('1'),
                        occurred_at: UtcMicros(1),
                    },
                )
                .await
                .expect("admit durable workflow run");
            if ordinal == 0 {
                active_run = Some(projection);
            } else {
                cancel_recovery_run(&services, projection).await;
            }
        }

        let first = super::reconcile_active_workflow_fan_out_page(
            &registered,
            Arc::clone(&processes),
            fixture.project.path(),
            None,
            None,
        )
        .await
        .expect("first recovery page");
        assert!(first.has_pending_work);
        assert!(first.continuation.is_some());
        assert_eq!(
            first.next_wait(&mut sweep_has_pending_work),
            (Duration::from_millis(100), false)
        );
        let last = super::reconcile_active_workflow_fan_out_page(
            &registered,
            Arc::clone(&processes),
            fixture.project.path(),
            None,
            first.continuation,
        )
        .await
        .expect("terminal final page");
        assert!(last.continuation.is_none());
        assert!(!last.has_pending_work);
        assert_eq!(
            last.next_wait(&mut sweep_has_pending_work),
            (super::RECOVERY_RETRY_DELAY, false),
            "an empty final page cannot hide active work earlier in the sweep"
        );

        cancel_recovery_run(&services, active_run.expect("the first run stayed active")).await;
        sweep_has_pending_work = false;
        let first = super::reconcile_active_workflow_fan_out_page(
            &registered,
            Arc::clone(&processes),
            fixture.project.path(),
            None,
            None,
        )
        .await
        .expect("terminal first page");
        assert!(!first.has_pending_work);
        assert!(first.continuation.is_some());
        assert_eq!(
            first.next_wait(&mut sweep_has_pending_work),
            (Duration::from_millis(100), false),
            "an empty intermediate page must continue the bounded sweep"
        );
        let last = super::reconcile_active_workflow_fan_out_page(
            &registered,
            processes,
            fixture.project.path(),
            None,
            first.continuation,
        )
        .await
        .expect("terminal final page");
        assert!(last.continuation.is_none());
        assert!(!last.has_pending_work);
        assert_eq!(
            last.next_wait(&mut sweep_has_pending_work),
            (super::IDLE_SAFETY_INTERVAL, true)
        );
    }

    #[test]
    fn idle_recovery_wakes_for_writes_without_losing_scan_time_notifications() {
        tracedecay_runtime_core::native_runtime::block_on(async {
            let signal = crate::invocation::types::WorkDurableWriteSignalV1::default();
            let mut receiver = signal.subscribe();
            let cancellation = tracedecay_runtime_core::cancellation::CancellationToken::new();
            // The owner marks the signal before its sweep. Writes committed
            // while that sweep runs must be visible before the next timer.
            receiver.borrow_and_update();
            for _ in 0..100 {
                signal.bump();
            }
            assert!(
                tracedecay_runtime_core::native_runtime::timeout(
                    Duration::from_secs(30),
                    super::wait_for_recovery(
                        &mut receiver,
                        &cancellation,
                        "fixture workflow fan-out recovery",
                        super::IDLE_SAFETY_INTERVAL,
                        true,
                    ),
                )
                .await
                .expect("the durable write must wake idle recovery")
                .is_some()
            );

            // The burst coalesces to one wake; it cannot cause another scan
            // until another write, cancellation, or the safety interval.
            assert!(
                tracedecay_runtime_core::native_runtime::timeout(
                    Duration::from_millis(20),
                    super::wait_for_recovery(
                        &mut receiver,
                        &cancellation,
                        "fixture workflow fan-out recovery",
                        super::IDLE_SAFETY_INTERVAL,
                        true,
                    ),
                )
                .await
                .is_err()
            );
            cancellation.cancel();
            assert!(
                super::wait_for_recovery(
                    &mut receiver,
                    &cancellation,
                    "fixture workflow fan-out recovery",
                    super::IDLE_SAFETY_INTERVAL,
                    true,
                )
                .await
                .is_none()
            );
        })
        .expect("native runtime");
    }

    #[test]
    fn active_recovery_keeps_its_delay_despite_its_own_write_signal() {
        tracedecay_runtime_core::native_runtime::block_on(async {
            let signal = crate::invocation::types::WorkDurableWriteSignalV1::default();
            let mut receiver = signal.subscribe();
            let cancellation = tracedecay_runtime_core::cancellation::CancellationToken::new();
            signal.bump();
            let delay = Duration::from_millis(20);
            let started = std::time::Instant::now();
            assert!(
                super::wait_for_recovery(
                    &mut receiver,
                    &cancellation,
                    "fixture workflow fan-out recovery",
                    delay,
                    false,
                )
                .await
                .is_some()
            );
            assert!(started.elapsed() >= delay);
            assert!(receiver.has_changed().expect("signal owner is alive"));
            cancellation.cancel();
            assert!(
                super::wait_for_recovery(
                    &mut receiver,
                    &cancellation,
                    "fixture workflow fan-out recovery",
                    delay,
                    false,
                )
                .await
                .is_none()
            );
        })
        .expect("native runtime");
    }
}
