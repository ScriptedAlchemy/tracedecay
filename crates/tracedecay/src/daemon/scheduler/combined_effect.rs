use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use tracedecay_automation_runtime::automation::combined_effect::{
    AdmissionState, DeferredLegTerminal, PairMode, PairResultMode, PairResultOrder,
    combined_dispatch_terminals, pair_mode,
};

use tracedecay_automation_runtime::automation::registered_run_store::RegisteredAutomationRunStore;
use tracedecay_automation_runtime::automation::run_ledger::AutomationRunLedgerRecord;
use tracedecay_automation_runtime::automation::runner::{
    CombinedReviewAutomationOptions, RetainedAutomationRun,
    run_combined_review_with_backend_and_retrieval_for_retained_settlement,
    run_session_reflector_with_backend_and_retrieval_for_retained_settlement,
    run_skill_writer_with_backend_and_retrieval_for_retained_settlement,
};
use tracedecay_automation_runtime::automation::{AutomationCommittedReceipt, AutomationRunControl};
use tracedecay_automation_runtime::ports::project_runtime::AutomationProjectContext;

use super::scheduler_automation_effect;
use crate::daemon::engine::DaemonEngine;
use tracedecay_automation_runtime::automation::effect_runtime::{
    AutomationSettledTerminal, RetainedAutomationSettlementOutcome,
};

use tracedecay_automation_runtime::automation::effect_runtime::settlement::{
    AutomationEffectAdmission, AutomationEffectAuthority, DeferredProblemSettlementRequest,
    DeferredRunSettlementRequest, DeferredSettlementOutcome, DeferredSettlementRequest,
};
use tracedecay_domain::errors::Result;
use tracedecay_project::project::TraceDecay;
use tracedecay_runtime_core::logging::log_daemon_event;

pub(super) enum CombinedEffectAdmission {
    Execute {
        run_id: String,
        run_control: AutomationRunControl,
        reflector: Box<AutomationEffectAuthority>,
        skill: Box<AutomationEffectAuthority>,
    },
    ReflectorReplay {
        reflector: Box<AutomationSettledTerminal>,
        skill_run_id: String,
        skill_control: AutomationRunControl,
        skill: Box<AutomationEffectAuthority>,
    },
    SkillReplay {
        run_id: String,
        reflector_control: AutomationRunControl,
        reflector: Box<AutomationEffectAuthority>,
        skill: Box<AutomationSettledTerminal>,
    },
    Replay {
        reflector: Box<AutomationSettledTerminal>,
        skill: Box<AutomationSettledTerminal>,
    },
    Conflict,
    PreAdmissionProblem(Vec<tracedecay_contracts::ApplicationProblemEnvelope>),
}

fn admission_state(admission: &AutomationEffectAdmission) -> AdmissionState {
    match admission {
        AutomationEffectAdmission::Execute(_) => AdmissionState::Execute,
        AutomationEffectAdmission::Replay(_) => AdmissionState::Replay,
        AutomationEffectAdmission::Conflict => AdmissionState::Conflict,
        AutomationEffectAdmission::PreAdmissionProblem(_) => AdmissionState::Problem,
    }
}

fn deferred_settlement_request(
    terminal: DeferredLegTerminal,
    engine: &DaemonEngine,
    project_id: &tracedecay_domain::ProjectId,
    project_path: &Path,
) -> DeferredSettlementRequest {
    match terminal {
        DeferredLegTerminal::Run(terminal) => {
            DeferredSettlementRequest::Run(Box::new(DeferredRunSettlementRequest {
                ledger: terminal.record,
                committed: terminal.committed,
                observer: Some(super::scheduler_run_observer(
                    engine,
                    project_id,
                    project_path,
                )),
            }))
        }
        DeferredLegTerminal::Problem(terminal) => {
            DeferredSettlementRequest::Problem(Box::new(DeferredProblemSettlementRequest {
                error: terminal.error,
                observer: Some(super::scheduler_run_observer(
                    engine,
                    project_id,
                    project_path,
                )),
            }))
        }
        DeferredLegTerminal::Abandon => DeferredSettlementRequest::Abandon,
    }
}

fn log_application_problem(
    project_path: &Path,
    task: tracedecay_automation_runtime::automation::backend::AgentTaskKind,
    problem: &tracedecay_contracts::retained_surfaces::AutomationRunProblemV1,
) {
    log_daemon_event(
        "scheduler_task_application_problem",
        &super::scheduler_application_problem_log_fields(project_path, task, problem),
    );
}

fn collect_settlement_result(
    project_path: &Path,
    task: tracedecay_automation_runtime::automation::backend::AgentTaskKind,
    first_error: &mut Option<tracedecay_domain::errors::TraceDecayError>,
    result: Result<DeferredSettlementOutcome>,
) -> Option<DeferredSettlementOutcome> {
    match result {
        Ok(outcome) => {
            if let DeferredSettlementOutcome::Settled(settled) = &outcome
                && let Some(problem) = settled.terminal.problem()
            {
                log_application_problem(project_path, task, problem);
            }
            Some(outcome)
        }
        Err(error) => {
            super::log_scheduler_task_error(project_path, task, &error);
            first_error.get_or_insert(error);
            None
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum CombinedEffectOutcome {
    Completed,
    Handled,
    Deferred,
}

impl CombinedEffectOutcome {
    pub(super) fn handled(self) -> bool {
        self != Self::Deferred
    }

    pub(super) fn completed(self) -> bool {
        self == Self::Completed
    }
}

#[allow(clippy::too_many_arguments)]
async fn settle_single_replay_leg<T, P>(
    engine: &DaemonEngine,
    project_id: &tracedecay_domain::ProjectId,
    project_path: &Path,
    first_error: &mut Option<tracedecay_domain::errors::TraceDecayError>,
    replay_completed: bool,
    executing_kind: tracedecay_automation_runtime::automation::backend::AgentTaskKind,
    control: &AutomationRunControl,
    authority: AutomationEffectAuthority,
    retained: RetainedAutomationRun<T>,
    projector: P,
) -> CombinedEffectOutcome
where
    T: Send + 'static,
    P: FnOnce(
            T,
        ) -> (
            AutomationRunLedgerRecord,
            Option<AutomationCommittedReceipt>,
        ) + Send
        + 'static,
{
    super::synchronize_scheduler_effect_control(control);
    let settlement = authority.start_retained_automation_settlement(
        retained,
        Some(super::scheduler_run_observer(
            engine,
            project_id,
            project_path,
        )),
        projector,
    );
    match settlement.wait().await {
        Ok(RetainedAutomationSettlementOutcome::Run { terminal, .. }) => {
            if replay_completed && terminal.is_completed() {
                return CombinedEffectOutcome::Completed;
            }
            if let Some(problem) = terminal.problem() {
                log_application_problem(project_path, executing_kind, problem);
            }
            CombinedEffectOutcome::Handled
        }
        Ok(RetainedAutomationSettlementOutcome::Problem { problem, .. }) => {
            log_application_problem(project_path, executing_kind, &problem);
            CombinedEffectOutcome::Handled
        }
        Ok(
            RetainedAutomationSettlementOutcome::Reused { .. }
            | RetainedAutomationSettlementOutcome::AbandonedObserved { .. },
        ) => CombinedEffectOutcome::Handled,
        Err(error) => {
            super::log_scheduler_task_error(project_path, executing_kind, &error);
            first_error.get_or_insert(error);
            CombinedEffectOutcome::Handled
        }
    }
}

#[allow(clippy::too_many_arguments)]
#[tracing::instrument(name = "daemon.scheduler.combined_effect", level = "trace", skip_all)]
pub(super) async fn run_combined_scheduler_effect(
    admission: CombinedEffectAdmission,
    engine: &DaemonEngine,
    automation_context: &AutomationProjectContext,
    config: &tracedecay_automation_runtime::automation::config::AutomationSettingsV1,
    configuration_revision_id: &tracedecay_domain::configuration::ConfigurationRevisionId,
    backend: &dyn tracedecay_automation_runtime::automation::backend::AgentTaskBackend,
    retrieval: &dyn tracedecay_automation_runtime::automation::runner::AutomationSessionRetrieval,
    options: CombinedReviewAutomationOptions,
    first_error: &mut Option<tracedecay_domain::errors::TraceDecayError>,
) -> CombinedEffectOutcome {
    run_combined_scheduler_effect_inner(
        admission,
        engine,
        automation_context,
        config,
        configuration_revision_id,
        backend,
        retrieval,
        options,
        first_error,
    )
    .await
}

/// Body of [`run_combined_scheduler_effect`], boxed at definition: the
/// instrumented wrapper inlines whatever it wraps, and this state machine
/// carries every replay leg of the combined review, so it must not sit in
/// the caller's poll frame.
#[allow(clippy::too_many_arguments)]
#[expect(
    clippy::too_many_lines,
    reason = "Combined scheduler effect is one ordered pair of retained automation outcomes."
)]
fn run_combined_scheduler_effect_inner<'a>(
    admission: CombinedEffectAdmission,
    engine: &'a DaemonEngine,
    automation_context: &'a AutomationProjectContext,
    config: &'a tracedecay_automation_runtime::automation::config::AutomationSettingsV1,
    configuration_revision_id: &'a tracedecay_domain::configuration::ConfigurationRevisionId,
    backend: &'a dyn tracedecay_automation_runtime::automation::backend::AgentTaskBackend,
    retrieval: &'a dyn tracedecay_automation_runtime::automation::runner::AutomationSessionRetrieval,
    options: CombinedReviewAutomationOptions,
    first_error: &'a mut Option<tracedecay_domain::errors::TraceDecayError>,
) -> Pin<Box<dyn Future<Output = CombinedEffectOutcome> + Send + 'a>> {
    Box::pin(async move {
        match admission {
            CombinedEffectAdmission::Conflict => {
                super::log_scheduler_admission_conflict(
                    automation_context.project_root(),
                    tracedecay_automation_runtime::automation::backend::AgentTaskKind::CombinedReview,
                );
                CombinedEffectOutcome::Handled
            }
            CombinedEffectAdmission::PreAdmissionProblem(problems) => {
                for problem in problems {
                    super::log_scheduler_pre_admission_problem(
                        automation_context.project_root(),
                        tracedecay_automation_runtime::automation::backend::AgentTaskKind::CombinedReview,
                        &problem,
                    );
                }
                CombinedEffectOutcome::Handled
            }
            CombinedEffectAdmission::Replay { reflector, skill } => {
                super::log_scheduler_automation_replay(
                    automation_context.project_root(),
                    tracedecay_automation_runtime::automation::backend::AgentTaskKind::SessionReflector,
                    &reflector,
                );
                super::log_scheduler_automation_replay(
                    automation_context.project_root(),
                    tracedecay_automation_runtime::automation::backend::AgentTaskKind::SkillWriter,
                    &skill,
                );
                if reflector.is_completed() && skill.is_completed() {
                    CombinedEffectOutcome::Completed
                } else {
                    CombinedEffectOutcome::Handled
                }
            }
            CombinedEffectAdmission::ReflectorReplay {
                reflector,
                skill_run_id,
                skill_control,
                skill,
            } => {
                super::log_scheduler_automation_replay(
                    automation_context.project_root(),
                    tracedecay_automation_runtime::automation::backend::AgentTaskKind::SessionReflector,
                    &reflector,
                );
                let mut skill_options = options.skill_writer;
                skill_options.run_id = Some(skill_run_id);
                skill_options.trigger = options.trigger;
                let replay_completed = reflector.is_completed();
                let retained = run_skill_writer_with_backend_and_retrieval_for_retained_settlement(
                    automation_context,
                    config,
                    configuration_revision_id,
                    backend,
                    retrieval,
                    skill_options,
                )
                .await;
                settle_single_replay_leg(
                    engine,
                    automation_context.project_id(),
                    automation_context.project_root(),
                    first_error,
                    replay_completed,
                    tracedecay_automation_runtime::automation::backend::AgentTaskKind::SkillWriter,
                    &skill_control,
                    *skill,
                    retained,
                    |run| (run.ledger_record, run.committed_receipt),
                )
                .await
            }
            CombinedEffectAdmission::SkillReplay {
                run_id,
                reflector_control,
                reflector,
                skill,
            } => {
                super::log_scheduler_automation_replay(
                    automation_context.project_root(),
                    tracedecay_automation_runtime::automation::backend::AgentTaskKind::SkillWriter,
                    &skill,
                );
                let mut reflector_options = options.session_reflector;
                reflector_options.run_id = Some(run_id);
                reflector_options.trigger = options.trigger;
                let replay_completed = skill.is_completed();
                let retained =
                    run_session_reflector_with_backend_and_retrieval_for_retained_settlement(
                        automation_context,
                        config,
                        &reflector_control,
                        configuration_revision_id,
                        backend,
                        retrieval,
                        reflector_options,
                    )
                    .await;
                settle_single_replay_leg(
                    engine,
                    automation_context.project_id(),
                    automation_context.project_root(),
                    first_error,
                    replay_completed,
                    tracedecay_automation_runtime::automation::backend::AgentTaskKind::SessionReflector,
                    &reflector_control,
                    *reflector,
                    retained,
                    |run| (run.ledger_record, run.committed_receipt),
                )
                .await
            }
            CombinedEffectAdmission::Execute {
                run_id,
                run_control,
                reflector,
                skill,
            } => {
                run_execute_pair(
                    run_id,
                    run_control,
                    *reflector,
                    *skill,
                    engine,
                    automation_context,
                    config,
                    configuration_revision_id,
                    backend,
                    retrieval,
                    options,
                    first_error,
                )
                .await
            }
        }
    })
}

/// Boxed at definition: this is the largest state machine on the scheduler
/// path (it inlines both replay legs), so the caller's frame must hold only
/// a pointer to it.
#[allow(clippy::too_many_arguments)]
#[expect(
    clippy::too_many_lines,
    reason = "An execute pair runs two retained effects under one settlement."
)]
fn run_execute_pair<'a>(
    run_id: String,
    run_control: AutomationRunControl,
    reflector: AutomationEffectAuthority,
    skill: AutomationEffectAuthority,
    engine: &'a DaemonEngine,
    automation_context: &'a AutomationProjectContext,
    config: &'a tracedecay_automation_runtime::automation::config::AutomationSettingsV1,
    configuration_revision_id: &'a tracedecay_domain::configuration::ConfigurationRevisionId,
    backend: &'a dyn tracedecay_automation_runtime::automation::backend::AgentTaskBackend,
    retrieval: &'a dyn tracedecay_automation_runtime::automation::runner::AutomationSessionRetrieval,
    options: CombinedReviewAutomationOptions,
    first_error: &'a mut Option<tracedecay_domain::errors::TraceDecayError>,
) -> Pin<Box<dyn Future<Output = CombinedEffectOutcome> + Send + 'a>> {
    Box::pin(async move {
        let project_id = automation_context.project_id();
        let project_path = automation_context.project_root();
        let retained = run_combined_review_with_backend_and_retrieval_for_retained_settlement(
            automation_context,
            config,
            configuration_revision_id,
            backend,
            retrieval,
            CombinedReviewAutomationOptions {
                run_id: Some(run_id.clone()),
                ..options
            },
            &run_control,
        )
        .await;
        let mut settlement = AutomationEffectAuthority::start_retained_combined_settlement_pair(
            retained, reflector, skill,
        );
        super::synchronize_scheduler_effect_control(&run_control);
        let result = match settlement.take_payload() {
            Ok(result) => result,
            Err(error) => {
                first_error.get_or_insert(error);
                return CombinedEffectOutcome::Handled;
            }
        };
        let (reflector_terminal, skill_terminal, result_order, result_mode) =
            combined_dispatch_terminals(result, |task, error| {
                super::log_scheduler_task_error(project_path, task, error);
            });

        let reflector_request =
            deferred_settlement_request(reflector_terminal, engine, project_id, project_path);
        let skill_request =
            deferred_settlement_request(skill_terminal, engine, project_id, project_path);
        let settlement = match settlement.submit(reflector_request, skill_request) {
            Ok(settlement) => settlement,
            Err(error) => {
                first_error.get_or_insert(error);
                return CombinedEffectOutcome::Handled;
            }
        };
        let (reflector_result, skill_result) = settlement.wait().await;

        let (reflector_outcome, skill_outcome) = match result_order {
            PairResultOrder::ReflectorFirst => {
                let reflector_outcome = collect_settlement_result(
                    project_path,
                    tracedecay_automation_runtime::automation::backend::AgentTaskKind::SessionReflector,
                    first_error,
                    reflector_result,
                );
                let skill_outcome = collect_settlement_result(
                    project_path,
                    tracedecay_automation_runtime::automation::backend::AgentTaskKind::SkillWriter,
                    first_error,
                    skill_result,
                );
                (reflector_outcome, skill_outcome)
            }
            PairResultOrder::SkillFirst => {
                let skill_outcome = collect_settlement_result(
                    project_path,
                    tracedecay_automation_runtime::automation::backend::AgentTaskKind::SkillWriter,
                    first_error,
                    skill_result,
                );
                let reflector_outcome = collect_settlement_result(
                    project_path,
                    tracedecay_automation_runtime::automation::backend::AgentTaskKind::SessionReflector,
                    first_error,
                    reflector_result,
                );
                (reflector_outcome, skill_outcome)
            }
        };

        match result_mode {
            PairResultMode::CompletedIfBoth
                if matches!(
                    reflector_outcome.as_ref(),
                    Some(DeferredSettlementOutcome::Settled(settled))
                        if settled.terminal.is_completed()
                ) && matches!(
                    skill_outcome.as_ref(),
                    Some(DeferredSettlementOutcome::Settled(settled))
                        if settled.terminal.is_completed()
                ) =>
            {
                CombinedEffectOutcome::Completed
            }
            PairResultMode::DeferredIfBothAbandoned
                if matches!(
                    reflector_outcome.as_ref(),
                    Some(DeferredSettlementOutcome::Abandoned)
                ) && matches!(
                    skill_outcome.as_ref(),
                    Some(DeferredSettlementOutcome::Abandoned)
                ) =>
            {
                CombinedEffectOutcome::Deferred
            }
            PairResultMode::CompletedIfBoth
            | PairResultMode::Handled
            | PairResultMode::DeferredIfBothAbandoned => CombinedEffectOutcome::Handled,
        }
    })
}

#[allow(
    clippy::too_many_arguments,
    reason = "composition keeps daemon admission, project memory, cancellation and pinned configuration authorities explicit"
)]
#[tracing::instrument(
    name = "daemon.scheduler.combined_effect_prepare",
    level = "trace",
    skip_all
)]
pub(super) async fn prepare_combined_effects(
    engine: &DaemonEngine,
    memory: &TraceDecay,
    parent_control: &AutomationRunControl,
    project_path: &Path,
    runs: &RegisteredAutomationRunStore,
    requested_run_id: Option<&str>,
    configuration_digest: tracedecay_domain::ManifestDigest,
    options: &CombinedReviewAutomationOptions,
) -> Result<CombinedEffectAdmission> {
    prepare_combined_effects_inner(
        engine,
        memory,
        parent_control,
        project_path,
        runs,
        requested_run_id,
        configuration_digest,
        options,
    )
    .await
}

/// Body of [`prepare_combined_effects`], boxed at definition for the same
/// reason as [`run_combined_scheduler_effect_inner`].
#[allow(clippy::too_many_arguments)]
#[expect(
    clippy::too_many_lines,
    reason = "Combined-effect prepare builds one admission set from the tick's retained work."
)]
fn prepare_combined_effects_inner<'a>(
    engine: &'a DaemonEngine,
    memory: &'a TraceDecay,
    parent_control: &'a AutomationRunControl,
    project_path: &'a Path,
    runs: &'a RegisteredAutomationRunStore,
    requested_run_id: Option<&'a str>,
    configuration_digest: tracedecay_domain::ManifestDigest,
    options: &'a CombinedReviewAutomationOptions,
) -> Pin<Box<dyn Future<Output = Result<CombinedEffectAdmission>> + Send + 'a>> {
    Box::pin(async move {
        let (reflector, run_id, reflector_control) = scheduler_automation_effect(
            engine,
            memory,
            parent_control,
            project_path,
            runs,
            requested_run_id,
            configuration_digest.clone(),
            |run_id| {
                tracedecay_automation_runtime::automation::effect_runtime::session_reflector_run_request(
                    run_id,
                    &options.session_reflector,
                )
            },
        )
        .await?;
        let skill_run_id = format!("{run_id}_skills");
        let skill_preparation = scheduler_automation_effect(
            engine,
            memory,
            parent_control,
            project_path,
            runs,
            Some(&skill_run_id),
            configuration_digest,
            |run_id| {
                tracedecay_automation_runtime::automation::effect_runtime::skill_writer_run_request(
                    run_id,
                    &options.skill_writer,
                )
            },
        )
        .await;
        let (skill, _, skill_control) = match skill_preparation {
            Ok(prepared) => prepared,
            Err(error) => {
                if let AutomationEffectAdmission::Execute(reflector) = reflector {
                    reflector.abandon_uncommitted().await?;
                }
                return Err(error);
            }
        };

        let mode = pair_mode(admission_state(&reflector), admission_state(&skill));
        match (mode, reflector, skill) {
            (
                PairMode::Combined,
                AutomationEffectAdmission::Execute(reflector),
                AutomationEffectAdmission::Execute(skill),
            ) => {
                let reflector_signal = reflector_control.read_control().clone();
                let skill_signal = skill_control.read_control().clone();
                let run_control =
                    AutomationRunControl::from_interrupted(std::sync::Arc::new(move || {
                        reflector_signal.interrupted() | skill_signal.interrupted()
                    }));
                Ok(CombinedEffectAdmission::Execute {
                    run_id,
                    run_control,
                    reflector,
                    skill,
                })
            }
            (
                PairMode::SkillOnly,
                AutomationEffectAdmission::Replay(reflector),
                AutomationEffectAdmission::Execute(skill),
            ) => Ok(CombinedEffectAdmission::ReflectorReplay {
                reflector,
                skill_run_id,
                skill_control,
                skill,
            }),
            (
                PairMode::ReflectorOnly,
                AutomationEffectAdmission::Execute(reflector),
                AutomationEffectAdmission::Replay(skill),
            ) => Ok(CombinedEffectAdmission::SkillReplay {
                run_id,
                reflector_control,
                reflector,
                skill,
            }),
            (
                PairMode::Replayed,
                AutomationEffectAdmission::Replay(reflector),
                AutomationEffectAdmission::Replay(skill),
            ) => Ok(CombinedEffectAdmission::Replay { reflector, skill }),
            (
                PairMode::ProblemAbandonSkill,
                AutomationEffectAdmission::PreAdmissionProblem(problem),
                AutomationEffectAdmission::Execute(skill),
            ) => {
                skill.abandon_uncommitted().await?;
                Ok(CombinedEffectAdmission::PreAdmissionProblem(vec![problem]))
            }
            (
                PairMode::ProblemAbandonReflector,
                AutomationEffectAdmission::Execute(reflector),
                AutomationEffectAdmission::PreAdmissionProblem(problem),
            ) => {
                reflector.abandon_uncommitted().await?;
                Ok(CombinedEffectAdmission::PreAdmissionProblem(vec![problem]))
            }
            (
                PairMode::ProblemNoAbandon,
                AutomationEffectAdmission::PreAdmissionProblem(reflector),
                AutomationEffectAdmission::PreAdmissionProblem(skill),
            ) => Ok(CombinedEffectAdmission::PreAdmissionProblem(vec![
                reflector, skill,
            ])),
            (
                PairMode::ProblemNoAbandon,
                AutomationEffectAdmission::PreAdmissionProblem(problem),
                AutomationEffectAdmission::Replay(_),
            )
            | (
                PairMode::ProblemNoAbandon,
                AutomationEffectAdmission::Replay(_),
                AutomationEffectAdmission::PreAdmissionProblem(problem),
            ) => Ok(CombinedEffectAdmission::PreAdmissionProblem(vec![problem])),
            (
                PairMode::ConflictAbandonSkill,
                AutomationEffectAdmission::Conflict,
                AutomationEffectAdmission::Execute(skill),
            ) => {
                skill.abandon_uncommitted().await?;
                Ok(CombinedEffectAdmission::Conflict)
            }
            (
                PairMode::ConflictAbandonReflector,
                AutomationEffectAdmission::Execute(reflector),
                AutomationEffectAdmission::Conflict,
            ) => {
                reflector.abandon_uncommitted().await?;
                Ok(CombinedEffectAdmission::Conflict)
            }
            (PairMode::ConflictNoAbandon, AutomationEffectAdmission::Conflict, _)
            | (PairMode::ConflictNoAbandon, _, AutomationEffectAdmission::Conflict) => {
                Ok(CombinedEffectAdmission::Conflict)
            }
            _ => Err(tracedecay_domain::errors::TraceDecayError::Config {
                message: "combined automation admission matrix was internally inconsistent"
                    .to_owned(),
            }),
        }
    })
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tempfile::TempDir;
    use tracedecay_application::observability::RegisteredObservabilityPortV1;
    use tracedecay_automation_runtime::automation::AutomationRunControl;
    use tracedecay_automation_runtime::automation::backend::{
        AgentTaskBackend, AgentTaskKind, AgentTaskRequest, AgentTaskResponse,
    };
    use tracedecay_automation_runtime::automation::config::AutomationSettingsV1;
    use tracedecay_automation_runtime::automation::effect_runtime::AutomationSettledTerminal;
    use tracedecay_automation_runtime::automation::registered_run_store::RegisteredAutomationRunStore;
    use tracedecay_automation_runtime::automation::run_ledger::{
        AutomationRunLedgerRecord, AutomationRunStatus, AutomationTrigger,
    };
    use tracedecay_automation_runtime::automation::runner::{
        AutomationSessionRetrieval, AutomationSessionRetrievalFuture, AutomationTemporalRetrieval,
        CombinedReviewAutomationOptions,
    };
    use tracedecay_automation_runtime::ports::project_runtime::AutomationProjectContext;
    use tracedecay_contracts::{
        CancellationSignal, ObservabilityHorizonV1, ObservabilityQueryPort, ObservabilityQueryV1,
    };
    use tracedecay_domain::{
        AutomationTerminalV1, ManifestDigest, ObservabilityPayloadV1, ProjectId, RunId, SessionId,
        canonical_sha256,
    };

    use super::{
        AutomationEffectAdmission, CombinedEffectAdmission, CombinedEffectOutcome,
        RetainedAutomationSettlementOutcome, TraceDecay, prepare_combined_effects,
        run_combined_scheduler_effect,
        run_session_reflector_with_backend_and_retrieval_for_retained_settlement,
        run_skill_writer_with_backend_and_retrieval_for_retained_settlement,
        scheduler_automation_effect,
    };
    use crate::daemon::engine::DaemonEngine;
    use tracedecay_daemon_service::daemon_owned_project_source_access_at;

    struct CombinedAdmissionFixture {
        _temp: TempDir,
        engine: DaemonEngine,
        memory: Arc<TraceDecay>,
        project_root: PathBuf,
        dashboard_root: PathBuf,
        runs: RegisteredAutomationRunStore,
        project_id: ProjectId,
        configuration_revision_id: tracedecay_domain::configuration::ConfigurationRevisionId,
        configuration_digest: ManifestDigest,
    }

    impl CombinedAdmissionFixture {
        async fn new() -> Self {
            let temp = TempDir::new().expect("combined admission fixture");
            let fixture_root = temp.path().canonicalize().expect("canonical fixture root");
            let project_root = fixture_root.join("project");
            let profile_root = fixture_root.join("profile");
            std::fs::create_dir_all(project_root.join("src"))
                .expect("combined admission source directory");
            std::fs::write(project_root.join("src/lib.rs"), "pub fn fixture() {}\n")
                .expect("combined admission source");
            let memory = Arc::new(
                TraceDecay::init_with_options_for_test(
                    &project_root,
                    tracedecay_project::project::TraceDecayOpenOptions {
                        profile_root: Some(profile_root.clone()),
                        global_db_path: Some(profile_root.join("global.db")),
                    },
                )
                .await
                .expect("initialize combined admission project"),
            );
            let project_root = memory
                .project_root()
                .canonicalize()
                .expect("canonical combined admission project");
            let runs = memory.automation_run_store().expect("registered run store");
            let dashboard_root = runs.dashboard_root().to_path_buf();
            let project_id = memory
                .configuration_runtime()
                .configuration_target()
                .project_id
                .clone();
            let scope = tracedecay_code_index_runtime::resolved_scope_for_project(
                &project_root,
                &project_id,
            )
            .expect("combined admission scope");
            let observed_at = tracedecay_contracts::now_micros();
            let configuration = memory
                .configuration_runtime()
                .client()
                .current()
                .await
                .expect("combined admission configuration");
            let configuration_revision_id = configuration.revision_id().clone();
            let access = daemon_owned_project_source_access_at(
                &scope,
                &project_root,
                &configuration,
                observed_at,
            )
            .expect("combined admission retained access");
            let grant = crate::daemon::project_open_owners::project_open_retained_grant(
                &access,
                observed_at,
            )
            .expect("combined admission retained grant");
            let engine = DaemonEngine::default();
            let invocation_service = engine.invocation.invocation_service();
            let retained_ports = tracedecay_daemon_service::retained_owner::retained_surface_ports(
                tracedecay_daemon_service::retained_owner::ProductionRetainedAuthoritiesV1 {
                    cg: Arc::new(tokio::sync::RwLock::new(Arc::clone(&memory))),
                    project_root: project_root.clone(),
                    project_id: project_id.clone(),
                    mounted_profile_id: None,
                    mounted_session_store_id: None,
                    mounted_session_root_id: None,
                    registered_session_db: None,
                    project_refresh: None,
                    project_retrieval: None,
                    project_workflow_index: None,
                    project_lcm: None,
                    configuration_digest: access.configuration_digest.clone(),
                    invocation_service: Some(invocation_service),
                },
            );
            engine
                .invocation
                .retained_runtime_registrar()
                .register(
                    project_root.clone(),
                    scope,
                    access.requester,
                    grant,
                    retained_ports,
                )
                .await
                .expect("register combined admission retained runtime");

            Self {
                _temp: temp,
                engine,
                memory,
                project_root,
                dashboard_root,
                runs,
                project_id,
                configuration_revision_id,
                configuration_digest: access.configuration_digest,
            }
        }

        async fn mount_observability(&self) -> tracedecay_global_db::RegisteredGlobalDbLeaseV1 {
            let session_db = self
                .memory
                .store_runtime_registry()
                .project_sessions(self.project_id.clone(), [self.project_root.clone()])
                .await
                .expect("combined admission project session database");
            let policy_digest = canonical_sha256(&(
                "tracedecay.combined-partial-replay.observability-policy.v1",
                &self.project_id,
                &self.configuration_digest,
            ))
            .expect("combined partial replay observability policy");
            self.engine
                .invocation
                .invocation_service()
                .mount_observability_producer(
                    self.project_root.clone(),
                    session_db.clone(),
                    self.project_id.clone(),
                    self.configuration_digest.clone(),
                    policy_digest,
                )
                .await
                .expect("mount combined partial replay observability");
            session_db
        }
    }

    fn automation_journal_path(dashboard_root: &Path, run_id: &str) -> PathBuf {
        let run_id = RunId::new(run_id).expect("automation run id");
        let digest = canonical_sha256(&("tracedecay.automation-run.terminal-key.v1", &run_id))
            .expect("automation journal key");
        dashboard_root.join("automation_effects").join(format!(
            "{}.json",
            digest.as_str().trim_start_matches("sha256:")
        ))
    }

    fn pending_journal_files(dashboard_root: &Path) -> Vec<String> {
        let bytes = std::fs::read(
            dashboard_root
                .join("automation_effects")
                .join("pending-index.json"),
        )
        .expect("automation pending index");
        let value: serde_json::Value =
            serde_json::from_slice(&bytes).expect("valid automation pending index");
        let mut journals = value["entries"]
            .as_array()
            .expect("automation pending entries")
            .iter()
            .map(|entry| {
                entry["journal_file"]
                    .as_str()
                    .expect("pending journal filename")
                    .to_owned()
            })
            .collect::<Vec<_>>();
        journals.sort();
        journals
    }

    fn automation_terminal_sidecar_path(journal_path: &Path) -> PathBuf {
        let filename = journal_path
            .file_name()
            .and_then(|name| name.to_str())
            .expect("automation journal filename");
        journal_path.with_file_name(format!("{filename}.terminal"))
    }

    struct RecordingEarlyGateBackend {
        calls: AtomicUsize,
    }

    impl RecordingEarlyGateBackend {
        const fn new() -> Self {
            Self {
                calls: AtomicUsize::new(0),
            }
        }
    }

    impl AgentTaskBackend for RecordingEarlyGateBackend {
        fn run_task(
            &self,
            _request: &AgentTaskRequest,
        ) -> std::result::Result<
            AgentTaskResponse,
            tracedecay_automation_runtime::automation::backend::AgentTaskError,
        > {
            self.calls.fetch_add(1, Ordering::SeqCst);
            panic!("a disabled scheduler run must not invoke its backend")
        }

        fn executable(&self) -> Option<&std::path::Path> {
            None
        }
    }

    struct RecordingEarlyGateRetrieval {
        anchor_session_id: SessionId,
        calls: AtomicUsize,
    }

    impl RecordingEarlyGateRetrieval {
        fn new() -> Self {
            Self {
                anchor_session_id: SessionId::new("combined-partial-replay")
                    .expect("combined partial replay session id"),
                calls: AtomicUsize::new(0),
            }
        }
    }

    impl AutomationSessionRetrieval for RecordingEarlyGateRetrieval {
        fn anchor_session_id(&self) -> &SessionId {
            &self.anchor_session_id
        }

        fn retrieve(
            &self,
            _query: tracedecay_session_memory::session::SessionTemporalQuery,
        ) -> AutomationSessionRetrievalFuture<'_> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { AutomationTemporalRetrieval::CompleteZero })
        }
    }

    /// Publishes an exact scheduler skip for the skill writer under
    /// `prior_skill_run_id` and settles the reflector under `combined_run_id`
    /// as a skipped (not completed) replay, so a later skill-writer run for the
    /// same disabled configuration reuses the prior skip.
    #[allow(clippy::too_many_arguments)]
    async fn settle_prior_skill_skip_and_replayed_reflector(
        fixture: &CombinedAdmissionFixture,
        automation_context: &AutomationProjectContext,
        config: &AutomationSettingsV1,
        backend: &RecordingEarlyGateBackend,
        retrieval: &RecordingEarlyGateRetrieval,
        options: &CombinedReviewAutomationOptions,
        parent_control: &AutomationRunControl,
        prior_skill_run_id: &str,
        combined_run_id: &str,
    ) -> (AutomationRunLedgerRecord, AutomationSettledTerminal) {
        let prior_skill_options =
            tracedecay_automation_runtime::automation::runner::SkillWriterAutomationOptions {
                trigger: AutomationTrigger::Scheduler,
                run_id: Some(prior_skill_run_id.to_owned()),
                ..options.skill_writer.clone()
            };
        let AutomationEffectAdmission::Execute(prior_skill_authority) =
            scheduler_automation_effect(
                &fixture.engine,
                fixture.memory.as_ref(),
                parent_control,
                &fixture.project_root,
                &fixture.runs,
                Some(prior_skill_run_id),
                fixture.configuration_digest.clone(),
                |run_id| {
                    tracedecay_automation_runtime::automation::effect_runtime::skill_writer_run_request(
                        run_id,
                        &prior_skill_options,
                    )
                },
            )
            .await
            .expect("reserve prior skill writer")
            .0
        else {
            panic!("prior skill writer fixture must start as Execute")
        };
        let prior_skill_run = run_skill_writer_with_backend_and_retrieval_for_retained_settlement(
            automation_context,
            config,
            &fixture.configuration_revision_id,
            backend,
            retrieval,
            prior_skill_options,
        )
        .await;
        let RetainedAutomationSettlementOutcome::Run {
            record: prior_skill_record,
            ..
        } = prior_skill_authority
            .start_retained_automation_settlement(prior_skill_run, None, |run| {
                (run.ledger_record, run.committed_receipt)
            })
            .wait()
            .await
            .expect("publish prior exact scheduler skip")
        else {
            panic!("prior exact scheduler skip must settle as a current run")
        };
        assert_eq!(prior_skill_record.status, AutomationRunStatus::Skipped);
        assert_eq!(
            prior_skill_record.error.as_deref(),
            Some("automation_disabled")
        );

        let reflector_admission = scheduler_automation_effect(
            &fixture.engine,
            fixture.memory.as_ref(),
            parent_control,
            &fixture.project_root,
            &fixture.runs,
            Some(combined_run_id),
            fixture.configuration_digest.clone(),
            |run_id| {
                tracedecay_automation_runtime::automation::effect_runtime::session_reflector_run_request(
                    run_id,
                    &options.session_reflector,
                )
            },
        )
        .await
        .expect("reserve replayed reflector")
        .0;
        let AutomationEffectAdmission::Execute(reflector_authority) = reflector_admission else {
            panic!("replayed reflector fixture must start as Execute")
        };
        let mut reflector_options = options.session_reflector.clone();
        reflector_options.trigger = AutomationTrigger::Scheduler;
        reflector_options.run_id = Some(combined_run_id.to_owned());
        let reflector_run =
            run_session_reflector_with_backend_and_retrieval_for_retained_settlement(
                automation_context,
                config,
                parent_control,
                &fixture.configuration_revision_id,
                backend,
                retrieval,
                reflector_options,
            )
            .await;
        let RetainedAutomationSettlementOutcome::Run {
            terminal: replayed_reflector,
            ..
        } = reflector_authority
            .start_retained_automation_settlement(reflector_run, None, |run| {
                (run.ledger_record, run.committed_receipt)
            })
            .wait()
            .await
            .expect("settle replayed reflector")
        else {
            panic!("first exact reflector skip must settle as a current run")
        };
        assert!(!replayed_reflector.is_completed());
        (prior_skill_record, *replayed_reflector)
    }

    async fn assert_conflict_abandons_fresh_sibling() {
        let fixture = CombinedAdmissionFixture::new().await;
        let run_id = "combined-conflict-skill";
        let skill_run_id = format!("{run_id}_skills");
        let options = CombinedReviewAutomationOptions::default();
        let parent_control = AutomationRunControl::from_interrupted(Arc::new(|| false));

        let mut conflicting = options.skill_writer.clone();
        conflicting.query.push_str(" conflict");
        let existing_admission = scheduler_automation_effect(
            &fixture.engine,
            fixture.memory.as_ref(),
            &parent_control,
            &fixture.project_root,
            &fixture.runs,
            Some(&skill_run_id),
            fixture.configuration_digest.clone(),
            |run_id| {
                tracedecay_automation_runtime::automation::effect_runtime::skill_writer_run_request(
                    run_id,
                    &conflicting,
                )
            },
        )
        .await
        .expect("reserve conflicting skill")
        .0;
        let AutomationEffectAdmission::Execute(existing) = existing_admission else {
            panic!("fresh conflicting leg must own an Execute reservation")
        };
        let conflicting_run_id = skill_run_id.as_str();
        let fresh_run_id = run_id;
        let conflicting_journal =
            automation_journal_path(&fixture.dashboard_root, conflicting_run_id);
        let fresh_journal = automation_journal_path(&fixture.dashboard_root, fresh_run_id);
        assert!(conflicting_journal.is_file());

        let admission = prepare_combined_effects(
            &fixture.engine,
            fixture.memory.as_ref(),
            &parent_control,
            &fixture.project_root,
            &fixture.runs,
            Some(run_id),
            fixture.configuration_digest.clone(),
            &options,
        )
        .await
        .expect("resolve combined admission conflict");

        assert!(matches!(admission, CombinedEffectAdmission::Conflict));
        assert!(
            conflicting_journal.is_file(),
            "the conflicting sibling remains owned by its original authority"
        );
        assert!(
            !fresh_journal.exists(),
            "the newly reserved sibling must be abandoned before Conflict returns"
        );
        assert_eq!(
            pending_journal_files(&fixture.dashboard_root),
            vec![
                conflicting_journal
                    .file_name()
                    .and_then(|name| name.to_str())
                    .expect("conflicting journal filename")
                    .to_owned()
            ],
            "only the intentionally conflicting live authority remains recoverable"
        );

        let cancellation = CancellationSignal::active(format!("cancel.{run_id}"))
            .expect("combined recovery cancellation");
        let report =
            tracedecay_daemon_service::automation_effect::recovery_composition::reconcile_reserved_automation_effects_for_project(
                fixture.memory.as_ref(),
                &cancellation,
            )
            .await
            .expect("inspect preserved conflicting authority");
        assert_eq!(report.inspected, 1);
        assert_eq!(report.deferred, 1);
        assert_eq!(report.partial_effects, 0);
        assert_eq!(report.reset_required, 0);
        assert_eq!(report.indeterminate, 0);
        assert_eq!(report.already_terminal, 0);

        existing
            .abandon_uncommitted()
            .await
            .expect("abandon preserved conflicting authority");
        assert!(!conflicting_journal.exists());
        assert_eq!(pending_journal_files(&fixture.dashboard_root).len(), 0);
        let report =
            tracedecay_daemon_service::automation_effect::recovery_composition::reconcile_reserved_automation_effects_for_project(
                fixture.memory.as_ref(),
                &cancellation,
            )
            .await
            .expect("verify conflict cleanup has no false recovery");
        assert_eq!(report.inspected, 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn partial_replay_reuses_prior_scheduler_skip_without_current_publication() {
        let fixture = CombinedAdmissionFixture::new().await;
        let session_db = fixture.mount_observability().await;
        let backend = RecordingEarlyGateBackend::new();
        let retrieval = RecordingEarlyGateRetrieval::new();
        let config = AutomationSettingsV1 {
            enabled: false,
            ..AutomationSettingsV1::default()
        };
        let parent_control = AutomationRunControl::from_interrupted(Arc::new(|| false));
        let options = CombinedReviewAutomationOptions::default();
        assert_eq!(options.trigger, AutomationTrigger::Scheduler);
        assert_eq!(options.skill_writer.trigger, AutomationTrigger::ManualCli);
        let automation_context = fixture
            .memory
            .automation_project_context(Some(fixture._temp.path().join("home")))
            .expect("compose project automation context");

        let prior_skill_run_id = "combined-partial-replay-prior-skill";
        let combined_run_id = "combined-partial-replay-current";
        let (prior_skill_record, replayed_reflector) =
            settle_prior_skill_skip_and_replayed_reflector(
                &fixture,
                &automation_context,
                &config,
                &backend,
                &retrieval,
                &options,
                &parent_control,
                prior_skill_run_id,
                combined_run_id,
            )
            .await;

        let history_before = fixture
            .runs
            .load_run_records(10)
            .await
            .expect("run history before replay");
        let current_skill_run_id = format!("{combined_run_id}_skills");
        let current_skill_journal =
            automation_journal_path(&fixture.dashboard_root, &current_skill_run_id);
        let current_skill_sidecar = automation_terminal_sidecar_path(&current_skill_journal);
        let admission = prepare_combined_effects(
            &fixture.engine,
            fixture.memory.as_ref(),
            &parent_control,
            &fixture.project_root,
            &fixture.runs,
            Some(combined_run_id),
            fixture.configuration_digest.clone(),
            &options,
        )
        .await
        .expect("prepare combined partial replay");
        let CombinedEffectAdmission::ReflectorReplay { reflector, .. } = &admission else {
            panic!("expected a partial reflector replay");
        };
        assert_eq!(reflector.as_ref(), &replayed_reflector);
        assert!(current_skill_journal.is_file());

        let journal_lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(tracedecay_runtime_core::storage::append_lock_path(
                &current_skill_journal,
            ))
            .expect("open current skill journal lock");
        journal_lock
            .lock()
            .expect("block current skill abandonment");
        let mut first_error = None;
        let mut effect = Box::pin(run_combined_scheduler_effect(
            admission,
            &fixture.engine,
            &automation_context,
            &config,
            &fixture.configuration_revision_id,
            &backend,
            &retrieval,
            options,
            &mut first_error,
        ));
        let current_skill_task_lock = fixture
            .dashboard_root
            .join("automation_locks")
            .join("skill_writer.lease");
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !std::fs::File::open(&current_skill_task_lock).is_ok_and(|file| {
                matches!(
                    file.try_lock_shared(),
                    Err(std::fs::TryLockError::WouldBlock)
                )
            }) {
                tokio::select! {
                    outcome = &mut effect => {
                        panic!("partial replay returned before current abandonment: {outcome:?}")
                    }
                    () = tokio::time::sleep(std::time::Duration::from_millis(1)) => {}
                }
            }
        })
        .await
        .expect("current skill task lock appears while abandonment is blocked");
        assert!(
            tracedecay_automation_runtime::automation::scheduler::AutomationTaskLock::try_acquire(
                &fixture.dashboard_root,
                AgentTaskKind::SkillWriter,
            )
            .await
            .expect("competing skill task lock")
            .is_none(),
            "the current retained guard owns the task lock through abandonment"
        );
        assert!(current_skill_journal.is_file());
        assert!(!current_skill_sidecar.exists());
        assert_eq!(
            fixture
                .runs
                .load_run_records(10)
                .await
                .expect("history while abandonment blocked"),
            history_before
        );
        assert!(
            fixture
                .runs
                .find_run_record(&current_skill_run_id)
                .await
                .expect("current exact ledger lookup while blocked")
                .is_none()
        );
        assert_eq!(pending_journal_files(&fixture.dashboard_root).len(), 1);

        journal_lock
            .unlock()
            .expect("release current skill abandonment");
        assert_eq!((&mut effect).await, CombinedEffectOutcome::Handled);
        drop(effect);
        assert!(first_error.is_none());
        assert_eq!(backend.calls.load(Ordering::SeqCst), 0);
        assert_eq!(retrieval.calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            fixture
                .runs
                .load_run_records(10)
                .await
                .expect("history after reused abandonment"),
            history_before
        );
        assert_eq!(
            fixture
                .runs
                .find_run_record(prior_skill_run_id)
                .await
                .expect("prior exact ledger lookup after reuse"),
            Some(prior_skill_record.clone())
        );
        assert!(
            fixture
                .runs
                .find_run_record(&current_skill_run_id)
                .await
                .expect("current exact ledger absence after reuse")
                .is_none()
        );
        assert!(!current_skill_journal.exists());
        assert!(!current_skill_sidecar.exists());
        assert_eq!(pending_journal_files(&fixture.dashboard_root).len(), 0);
        assert!(
            tracedecay_automation_runtime::automation::scheduler::AutomationTaskLock::try_acquire(
                &fixture.dashboard_root,
                AgentTaskKind::SkillWriter,
            )
            .await
            .expect("post-abandonment skill task lock")
            .is_some()
        );

        fixture
            .engine
            .invocation
            .invocation_service()
            .expire_all(None)
            .await;
        let observed = RegisteredObservabilityPortV1::new(session_db.as_ref())
            .query(ObservabilityQueryV1 {
                authorized_scope_ref: fixture.project_id.as_str().to_owned(),
                event_kinds: vec!["automation.funnel.observed.v1".to_owned()],
                horizon: ObservabilityHorizonV1 {
                    since_micros: 0,
                    until_micros: i64::MAX,
                },
                after_watermark: None,
                limit: 32,
            })
            .await
            .expect("query partial replay observations");
        let prior_observations = observed
            .events
            .iter()
            .filter(|event| {
                matches!(
                    &event.payload,
                    ObservabilityPayloadV1::AutomationFunnel(observation)
                        if observation.run_ref == prior_skill_run_id
                            && observation.terminal == AutomationTerminalV1::Skipped
                )
            })
            .count();
        assert_eq!(prior_observations, 1, "exact prior row is observed once");
        assert!(observed.events.iter().all(|event| {
            !matches!(
                &event.payload,
                ObservabilityPayloadV1::AutomationFunnel(observation)
                    if observation.run_ref == current_skill_run_id
            )
        }));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn partial_replay_rejects_reused_skip_for_a_foreign_admission() {
        let fixture = CombinedAdmissionFixture::new().await;
        let backend = RecordingEarlyGateBackend::new();
        let retrieval = RecordingEarlyGateRetrieval::new();
        let config = AutomationSettingsV1 {
            enabled: false,
            ..AutomationSettingsV1::default()
        };
        let parent_control = AutomationRunControl::from_interrupted(Arc::new(|| false));
        let options = CombinedReviewAutomationOptions::default();
        let automation_context = fixture
            .memory
            .automation_project_context(Some(fixture._temp.path().join("home")))
            .expect("compose project automation context");
        let prior_skill_run_id = "combined-foreign-replay-prior-skill";
        let combined_run_id = "combined-foreign-replay-current";
        let (prior_skill_record, replayed_reflector) =
            settle_prior_skill_skip_and_replayed_reflector(
                &fixture,
                &automation_context,
                &config,
                &backend,
                &retrieval,
                &options,
                &parent_control,
                prior_skill_run_id,
                combined_run_id,
            )
            .await;

        // The skill writer runs under the current run id, but the authority it
        // settles through was admitted for a different run: the retained reuse
        // cannot be abandoned against it.
        let current_skill_run_id = format!("{combined_run_id}_skills");
        let foreign_skill_run_id = format!("{combined_run_id}_foreign_skills");
        let (foreign_admission, _, skill_control) = scheduler_automation_effect(
            &fixture.engine,
            fixture.memory.as_ref(),
            &parent_control,
            &fixture.project_root,
            &fixture.runs,
            Some(&foreign_skill_run_id),
            fixture.configuration_digest.clone(),
            |run_id| {
                tracedecay_automation_runtime::automation::effect_runtime::skill_writer_run_request(
                    run_id,
                    &options.skill_writer,
                )
            },
        )
        .await
        .expect("reserve foreign skill writer");
        let AutomationEffectAdmission::Execute(foreign_authority) = foreign_admission else {
            panic!("foreign skill writer fixture must start as Execute")
        };
        let history_before = fixture
            .runs
            .load_run_records(10)
            .await
            .expect("run history before foreign replay");

        let mut first_error = None;
        let outcome = run_combined_scheduler_effect(
            CombinedEffectAdmission::ReflectorReplay {
                reflector: Box::new(replayed_reflector),
                skill_run_id: current_skill_run_id.clone(),
                skill_control,
                skill: foreign_authority,
            },
            &fixture.engine,
            &automation_context,
            &config,
            &fixture.configuration_revision_id,
            &backend,
            &retrieval,
            options,
            &mut first_error,
        )
        .await;

        assert_eq!(outcome, CombinedEffectOutcome::Handled);
        let error = first_error.expect("a foreign reused skip surfaces its validation error");
        assert!(
            error
                .to_string()
                .contains("reused scheduler skip does not match"),
            "unexpected error: {error}"
        );
        assert_eq!(backend.calls.load(Ordering::SeqCst), 0);
        assert_eq!(retrieval.calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            fixture
                .runs
                .load_run_records(10)
                .await
                .expect("run history after foreign replay"),
            history_before,
            "a rejected reuse publishes neither the prior skip again nor a current row"
        );
        assert_eq!(
            fixture
                .runs
                .find_run_record(prior_skill_run_id)
                .await
                .expect("prior exact ledger lookup after rejection"),
            Some(prior_skill_record)
        );
        assert!(
            fixture
                .runs
                .find_run_record(&current_skill_run_id)
                .await
                .expect("current exact ledger lookup after rejection")
                .is_none()
        );
        assert!(
            tracedecay_automation_runtime::automation::scheduler::AutomationTaskLock::try_acquire(
                &fixture.dashboard_root,
                AgentTaskKind::SkillWriter,
            )
            .await
            .expect("post-rejection skill task lock")
            .is_some(),
            "the retained guard is released once the failed settlement finishes"
        );
    }

    #[tokio::test]
    async fn conflicting_skill_abandons_only_the_fresh_reflector_reservation() {
        assert_conflict_abandons_fresh_sibling().await;
    }
}
