use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, atomic::Ordering};
use std::time::Instant;

use tracedecay_runtime_core::native_runtime::{self, NativeTask, NativeTaskOutcome};

use super::{ProjectRuntime, ProjectRuntimeRegistryV1};
use crate::invocation::UnavailableFeedbackCycleRuntimeV1;

/// How the project runtimes' teardown ended. Only `DidNotStop` is a failed
/// shutdown: lost work is a gap in best-effort output from owners that joined.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ProjectRuntimesStop {
    Stopped,
    StoppedWithLostWork(Vec<String>),
    DidNotStop,
}

#[derive(Clone, PartialEq, Eq)]
pub(super) enum ShutdownState {
    Pending,
    Finished(ProjectRuntimesStop),
}

impl ProjectRuntimeRegistryV1 {
    #[tracing::instrument(
        name = "daemon.service.project_runtime.retire_roots",
        level = "trace",
        skip_all
    )]
    pub(crate) async fn retire_roots(&self, roots: &BTreeSet<PathBuf>) -> bool {
        {
            let mut fences = self.lock_root_fences();
            fences.retired.extend(roots.iter().cloned());
        }
        self.drain_roots(roots).await
    }

    #[tracing::instrument(
        name = "daemon.service.project_runtime.quiesce_roots",
        level = "trace",
        skip_all
    )]
    pub async fn quiesce_roots(
        &self,
        roots: &BTreeSet<PathBuf>,
    ) -> Option<ProjectRuntimeRootQuiescenceV1> {
        {
            let mut fences = self.lock_root_fences();
            if roots.iter().any(|root| fences.contains(root)) {
                return None;
            }
            fences.quiesced.extend(roots.iter().cloned());
        }
        let drained: Pin<Box<dyn Future<Output = bool> + Send + '_>> =
            Box::pin(self.drain_roots(roots));
        if !drained.await {
            self.release_quiesced_roots(roots);
            return None;
        }
        Some(ProjectRuntimeRootQuiescenceV1 {
            registry: self.clone(),
            roots: roots.clone(),
        })
    }

    async fn drain_roots(&self, roots: &BTreeSet<PathBuf>) -> bool {
        let retired = tracedecay_runtime_core::native_runtime::timeout(
            tracedecay_runtime_core::DAEMON_TASK_ABORT_DEADLINE,
            async {
                loop {
                    let mut changed = self.reservation_changed.subscribe();
                    let retired = {
                        let fences = self.lock_root_fences();
                        let mut current = self.lock_runtimes();
                        (fences.requests_drained(roots)
                            && roots.iter().all(|root| {
                                current
                                    .get(root)
                                    .is_none_or(|runtime| runtime.reservations.is_empty())
                            }))
                        .then(|| {
                            roots
                                .iter()
                                .filter_map(|root| {
                                    current.remove(root).map(|runtime| (root.clone(), runtime))
                                })
                                .collect::<BTreeMap<_, _>>()
                        })
                    };
                    if let Some(retired) = retired {
                        break retired;
                    }
                    if changed.changed().await.is_err() {
                        break BTreeMap::new();
                    }
                }
            },
        )
        .await;
        let Ok(mut runtimes) = retired else {
            return false;
        };
        // The roots are drained once their runtimes leave the registry. Lost
        // work cannot be recovered by a retry and must not fail the
        // retirement of roots already torn down.
        let mut lost_work = shut_down_advisory(&runtimes).await;
        lost_work.extend(shut_down_feedback(&runtimes).await);
        let observability = shut_down_observability(&mut runtimes, None).await;
        let observability_joined = observability.is_ok();
        match observability {
            Ok(lost) => lost_work.extend(lost),
            Err(error) => tracing::error!(%error, "retired observability owners did not join"),
        }
        drop(shut_down_runtimes(runtimes));
        if !lost_work.is_empty() {
            tracing::warn!(
                roots = ?roots,
                ?lost_work,
                "retired project runtimes lost work while shutting down"
            );
        }
        observability_joined
    }

    fn release_quiesced_roots(&self, roots: &BTreeSet<PathBuf>) {
        let mut fences = self.lock_root_fences();
        for root in roots {
            fences.quiesced.remove(root);
        }
        drop(fences);
        self.signal_reservation_changed();
    }

    /// Close registry admission synchronously at shutdown prepare time,
    /// before any owner join is polled.
    pub(crate) fn begin_shutdown(&self) {
        self.closed.store(true, Ordering::Release);
        self.signal_reservation_changed();
    }

    /// Shut every project runtime down and leave the registry empty.
    ///
    /// Routers become unavailable before feedback and observability owners
    /// are joined. The first caller supplies the observability flush deadline
    /// for the shared task. The daemon bounds its own wait separately, and the
    /// registry retains the task until its database workers finish.
    #[tracing::instrument(
        name = "daemon.service.project_runtime.shutdown",
        level = "trace",
        skip_all
    )]
    pub(crate) async fn shut_down_all(&self, deadline: Option<Instant>) -> ProjectRuntimesStop {
        self.begin_shutdown();
        let mut shutdown_complete = self.shutdown_complete.subscribe();
        let mut shutdown_task = self.shutdown_task.lock().await;
        if !self.shutdown_started.swap(true, Ordering::AcqRel) {
            let registry = self.clone();
            self.shutdown_complete.send_replace(ShutdownState::Pending);
            let task = NativeTask::spawn(async move {
                let drain_registry = registry.clone();
                let drained = tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        drain_registry.take_all_blocking()
                    }))
                })
                .await;
                tracedecay_runtime_core::logging::log_daemon_event(
                    "daemon_shutdown",
                    &[("outcome", "project_runtimes_drained".to_string())],
                );
                let stop = match drained {
                    Ok(Ok(runtimes)) => registry.finish_drained_runtimes(runtimes, deadline).await,
                    _ => {
                        registry.shutdown_started.store(false, Ordering::Release);
                        ProjectRuntimesStop::DidNotStop
                    }
                };
                registry
                    .shutdown_complete
                    .send_replace(ShutdownState::Finished(stop));
            });
            match task {
                Ok(task) => *shutdown_task = Some(task),
                Err(error) => {
                    tracing::error!(%error, "project runtime shutdown drain was not started");
                    self.shutdown_started.store(false, Ordering::Release);
                    self.shutdown_complete
                        .send_replace(ShutdownState::Finished(ProjectRuntimesStop::DidNotStop));
                }
            }
        }
        drop(shutdown_task);
        loop {
            let state = shutdown_complete.borrow_and_update().clone();
            match state {
                ShutdownState::Finished(stop) => {
                    self.join_shutdown_task().await;
                    if stop == ProjectRuntimesStop::DidNotStop {
                        self.force_drop_failed_shutdown_runtimes();
                    }
                    return stop;
                }
                ShutdownState::Pending => {
                    if shutdown_complete.changed().await.is_err() {
                        self.shutdown_complete
                            .send_replace(ShutdownState::Finished(ProjectRuntimesStop::DidNotStop));
                        self.join_shutdown_task().await;
                        self.force_drop_failed_shutdown_runtimes();
                        return ProjectRuntimesStop::DidNotStop;
                    }
                }
            }
        }
    }

    fn force_drop_failed_shutdown_runtimes(&self) {
        let runtimes = std::mem::take(&mut *self.lock_runtimes());
        drop(shut_down_runtimes(runtimes));
    }

    async fn join_shutdown_task(&self) {
        let result = {
            let mut retained = self.shutdown_task.lock().await;
            let Some(task) = retained.as_mut() else {
                return;
            };
            let result = task.wait().await;
            retained.take();
            result
        };
        if !matches!(result, NativeTaskOutcome::Completed(())) {
            self.shutdown_started.store(false, Ordering::Release);
            self.shutdown_complete
                .send_replace(ShutdownState::Finished(ProjectRuntimesStop::DidNotStop));
            tracing::error!(outcome = ?result, "project runtime shutdown drain task failed");
        }
    }

    fn take_all_blocking(&self) -> BTreeMap<PathBuf, ProjectRuntime> {
        loop {
            let (version, changed) = &*self.reservation_blocking_changed;
            let observed_version = *version
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let fences = self.lock_root_fences();
            let mut runtimes = self.lock_runtimes();
            if fences.request_leases.is_empty()
                && runtimes
                    .values()
                    .all(|runtime| runtime.reservations.is_empty())
            {
                break std::mem::take(&mut *runtimes);
            }
            drop(runtimes);
            drop(fences);
            #[cfg(any(test, feature = "test-helpers"))]
            if let Some(drain_waiting) = self
                .drain_waiting
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                let _ = drain_waiting.send(());
            }
            let mut current_version = version
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            while *current_version == observed_version {
                current_version = changed
                    .wait(current_version)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
        }
    }

    /// Every teardown here joins its owner before returning, so the drained
    /// runtimes always stop; a teardown can only add lost work.
    async fn finish_drained_runtimes(
        &self,
        mut runtimes: BTreeMap<PathBuf, ProjectRuntime>,
        deadline: Option<Instant>,
    ) -> ProjectRuntimesStop {
        let started = std::time::Instant::now();
        let step = |outcome: &str| {
            tracedecay_runtime_core::logging::log_daemon_event(
                "daemon_shutdown",
                &[
                    ("outcome", outcome.to_string()),
                    ("owner", "project_runtimes".to_string()),
                    ("elapsed_ms", started.elapsed().as_millis().to_string()),
                ],
            );
        };
        let mut lost_work = shut_down_advisory(&runtimes).await;
        step("advisory_shut_down");
        lost_work.extend(shut_down_feedback(&runtimes).await);
        step("feedback_shut_down");
        let observability = shut_down_observability(&mut runtimes, deadline).await;
        let observability_joined = observability.is_ok();
        match observability {
            Ok(lost) => lost_work.extend(lost),
            Err(error) => tracing::error!(%error, "observability owners did not join"),
        }
        step("observability_shut_down");
        release_drained_runtimes(shut_down_runtimes(runtimes));
        step("runtimes_release_detached");
        if !observability_joined {
            ProjectRuntimesStop::DidNotStop
        } else if lost_work.is_empty() {
            ProjectRuntimesStop::Stopped
        } else {
            ProjectRuntimesStop::StoppedWithLostWork(lost_work)
        }
    }
}

/// The advisory hook tasks each project lost: a failed task, or one aborted
/// at the abort deadline and then joined.
async fn shut_down_advisory(runtimes: &BTreeMap<PathBuf, ProjectRuntime>) -> Vec<String> {
    let mut lost_work = Vec::new();
    for (project_root, runtime) in runtimes {
        if let Some(advisory) = runtime.advisory.as_ref()
            && !advisory.shutdown().await
        {
            lost_work.push(format!(
                "{}: advisory hook work failed or was aborted",
                project_root.display()
            ));
        }
    }
    lost_work
}

async fn shut_down_feedback(runtimes: &BTreeMap<PathBuf, ProjectRuntime>) -> Vec<String> {
    // Start every project's terminal write before joining its independent
    // database worker. The retained drain keeps ownership of each store
    // through its terminal write, even if the daemon stops waiting.
    let drains: Vec<_> = runtimes
        .iter()
        .filter_map(|(project_root, runtime)| {
            let feedback = runtime.feedback.as_ref()?;
            Some((
                project_root,
                feedback.runtime().close_and_drain_observations(),
            ))
        })
        .collect();
    let mut lost_work = Vec::new();
    for (project_root, drain) in drains {
        if let Err(error) = drain.await {
            lost_work.push(format!(
                "{}: feedback observations: {error}",
                project_root.display()
            ));
        }
    }
    lost_work
}

pub struct ProjectRuntimeRootQuiescenceV1 {
    registry: ProjectRuntimeRegistryV1,
    roots: BTreeSet<PathBuf>,
}

impl Drop for ProjectRuntimeRootQuiescenceV1 {
    fn drop(&mut self) {
        self.registry.release_quiesced_roots(&self.roots);
    }
}

/// Close and flush each project observability producer before its registered
/// database and dependent runtime owners are dropped. A failed flush is
/// terminal: the producer has entered shutdown and is removed rather than
/// being republished as a live component on a retry. A daemon shutdown passes
/// its phase `deadline`; without one each producer drain keeps its own budget.
async fn shut_down_observability(
    runtimes: &mut BTreeMap<PathBuf, ProjectRuntime>,
    deadline: Option<Instant>,
) -> Result<Vec<String>, String> {
    // Every store gets the same shutdown window. A blocked writer must not
    // spend that window before another project's producer closes admission.
    // Each task owns its observability handles through retirement; dropping a
    // caller's wait detaches the task without abandoning an InFlight store
    // entry before its writer fence settles.
    let drains = runtimes
        .iter_mut()
        .filter_map(|(project_root, runtime)| {
            let observability = runtime.observability.take()?;
            let drain = NativeTask::spawn(async move {
                let shutdown: Pin<
                    Box<
                        dyn Future<
                                Output = Result<(), tracedecay_contracts::ApplicationContractError>,
                            > + Send,
                    >,
                > = Box::pin(observability.shutdown_until(deadline));
                shutdown.await.err().map(|error| error.to_string())
            });
            Some((project_root, drain))
        })
        .collect::<Vec<_>>();
    let mut lost_work = Vec::new();
    let mut join_failures = Vec::new();
    for (project_root, drain) in drains {
        let failure = match drain {
            Ok(drain) => match drain.wait().await {
                NativeTaskOutcome::Completed(failure) => failure,
                NativeTaskOutcome::Cancelled => {
                    join_failures.push(format!("{}: drain was cancelled", project_root.display()));
                    None
                }
                NativeTaskOutcome::Panicked(error) => {
                    join_failures.push(format!(
                        "{}: drain panicked: {error}",
                        project_root.display()
                    ));
                    None
                }
            },
            Err(error) => {
                join_failures.push(format!(
                    "{}: drain could not start: {error}",
                    project_root.display()
                ));
                None
            }
        };
        if let Some(error) = failure {
            lost_work.push(format!(
                "{}: observability: {error}",
                project_root.display()
            ));
        }
    }
    if join_failures.is_empty() {
        Ok(lost_work)
    } else {
        Err(join_failures.join("; "))
    }
}

/// Terminal teardown for a set of drained runtimes. Shared by full daemon
/// shutdown and by targeted retirement (`retire_roots`), so a deletion cleanup
/// tears a project's runtimes down exactly the way shutdown does.
///
/// Returns the torn-down runtimes instead of dropping them: the caller decides
/// whether their deallocation may run inline (targeted retirement, where the
/// next mount must observe every handle released) or off the shutdown path.
fn shut_down_runtimes(
    runtimes: BTreeMap<PathBuf, ProjectRuntime>,
) -> BTreeMap<PathBuf, ProjectRuntime> {
    let started = std::time::Instant::now();
    let step = |outcome: &str| {
        tracedecay_runtime_core::logging::log_daemon_event(
            "daemon_shutdown",
            &[
                ("outcome", outcome.to_string()),
                ("owner", "project_runtimes".to_string()),
                ("elapsed_ms", started.elapsed().as_millis().to_string()),
            ],
        );
    };
    for runtime in runtimes.values() {
        let (Some(router), Some(feedback)) = (&runtime.feedback_cycle_input, &runtime.feedback)
        else {
            continue;
        };
        let _ = router.replace(Arc::new(UnavailableFeedbackCycleRuntimeV1::new(
            feedback.project_id().clone(),
            feedback.source_observation_port(),
        )));
    }
    step("feedback_routers_replaced");
    runtimes
}

/// Free the drained runtimes off the daemon shutdown path.
///
/// A project runtime holds the last references to generation-sized owners
/// (the retained decoded code-index generation, feedback and evidence
/// readers). Dropping them frees millions of small allocations and on a
/// repository-sized corpus that took several seconds, inside the invocation
/// owner's join, after its bounded code-index sweep had already spent its
/// abort deadline, which is exactly what outlived the supervisor's TERM
/// grace. Every owner was already cancelled and joined by the shutdown phases
/// ahead of `shut_down_runtimes`; the blocking pool releases the memory while
/// shutdown proceeds, and process exit reclaims whatever is still being freed.
fn release_drained_runtimes<R: Send + 'static>(runtimes: BTreeMap<PathBuf, R>) {
    let count = runtimes.len();
    let started = std::time::Instant::now();
    let release = move || {
        drop(runtimes);
        tracedecay_runtime_core::logging::log_daemon_event(
            "daemon_shutdown",
            &[
                ("outcome", "project_runtimes_released".to_string()),
                ("runtimes", count.to_string()),
                ("elapsed_ms", started.elapsed().as_millis().to_string()),
            ],
        );
    };
    // Queue immediately and drop the join handle to detach the release.
    // Without a pool the captured runtimes drop inline.
    let _ = native_runtime::handle()
        .map(|runtime| native_runtime::spawn_blocking_on(&runtime, release));
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::thread::{self, ThreadId};
    use std::time::Duration;

    use super::*;

    struct ReleaseProbe(mpsc::Sender<ThreadId>);

    impl Drop for ReleaseProbe {
        fn drop(&mut self) {
            let _ = self.0.send(thread::current().id());
        }
    }

    #[test]
    fn drained_runtimes_are_released_off_the_shutdown_thread() {
        let (released, released_on) = mpsc::channel();
        release_drained_runtimes(BTreeMap::from([(
            PathBuf::from("/project"),
            ReleaseProbe(released),
        )]));
        let released_on = released_on
            .recv_timeout(Duration::from_secs(30))
            .expect("the drained runtimes are released");
        assert_ne!(released_on, thread::current().id());
    }
}
