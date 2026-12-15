use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::FutureExt;
use tokio::sync::Mutex;
use tracedecay_code_index::parallelism::{
    collect_idle_installed_worker_heaps, collect_installed_worker_heaps_when_idle,
};
use tracedecay_code_index_retention::code_index_generations::code_index_store_root;
use tracedecay_maintenance::clock::now_secs_i64;
use tracedecay_maintenance::compaction_receipt::record_live_compaction_outcome;
use tracedecay_maintenance::generation::{
    run_project_generation_maintenance, run_registered_project_generation_maintenance,
};
use tracedecay_maintenance::lease::ProjectStoreMaintenanceLeaseV1;
use tracedecay_maintenance::loop_run::{MaintenanceWake, run_maintenance_loop};
use tracedecay_maintenance::store_maintenance::RegisteredProjectStoreV1;
use tracedecay_maintenance::telemetry::{
    StoreFileIdentityStateV1, StoreTelemetrySamplingOutcome, StoreTelemetrySamplingRegistry,
};
use tracedecay_maintenance::tick::{
    MaintenanceContinuation, MaintenanceTickOutcome, StoreMaintenanceContinuations,
    cursor_after_attempted_units, select_store_window,
};
use tracedecay_runtime_core::storage::{RESPONSE_HANDLES_DIRECTORY, profile_sharded_data_root};

use super::branch_admin::{StoreAdministration, store_maintenance_writer_scope};
use tracedecay_daemon_service::shutdown::DAEMON_TASK_ABORT_DEADLINE;
use tracedecay_domain::process_heap::request_idle_thread_collection_v1;
use tracedecay_runtime_core::logging::log_daemon_event;
use tracedecay_runtime_core::native_runtime::{self, NativeTask, TimeoutError};
use tracedecay_store_runtime::WriterScope;
const MAINTENANCE_STORE_PAGE_LIMIT: usize = 8;
const REGISTERED_PROJECT_PAGE_LIMIT: usize = 64;

#[cfg(all(test, unix))]
mod store_windows_tests;

/// One owned fair acquisition and its work. Cancellation only governs the
/// acquisition; admitted journaled work finishes cooperatively.
struct RetentionWriterJob<Output> {
    cancellation: tracedecay_runtime_core::cancellation::CancellationToken,
    task: NativeTask<Option<Output>>,
}

/// The coordinator supervises queued store units independently of its cadence.
/// A job consumes its fair turn and runs/releases admission even when no tick
/// can run. Completed outcomes stay here until the next census observes them,
/// preventing duplicate jobs for the same canonical store and work key.
struct RetentionWriterJobs<Output = MaintenanceTickOutcome> {
    pending: std::sync::Mutex<BTreeMap<(String, PathBuf), RetentionWriterJob<Output>>>,
}

impl<Output> Default for RetentionWriterJobs<Output> {
    fn default() -> Self {
        Self {
            pending: std::sync::Mutex::new(BTreeMap::new()),
        }
    }
}

impl<Output: Clone + Send + Sync + 'static> RetentionWriterJobs<Output> {
    fn cancel_all(&self) {
        for job in self
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
        {
            job.cancellation.cancel();
        }
    }

    fn retain(&self, active: &BTreeSet<(String, PathBuf)>) {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|key, job| {
                if active.contains(key) {
                    return true;
                }
                job.cancellation.cancel();
                // Keep admitted work supervised until it settles. Cancelling
                // an acquisition releases its queued permit on the next poll.
                job.task.try_finished().is_none_or(|outcome| {
                    record_retention_job_outcome(outcome);
                    false
                })
            });
    }

    async fn shutdown(&self) {
        let mut jobs = std::mem::take(
            &mut *self
                .pending
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
        for job in jobs.values() {
            job.cancellation.cancel();
        }
        let outcomes = futures_util::future::join_all(jobs.values().map(|job| job.task.wait()));
        let reason = match native_runtime::timeout(DAEMON_TASK_ABORT_DEADLINE, outcomes).await {
            Ok(outcomes) => {
                for outcome in outcomes {
                    let _ = record_retention_job_outcome(outcome);
                }
                return;
            }
            Err(TimeoutError::Elapsed) => "cooperative_join_exceeded_abort_deadline".to_owned(),
            Err(error @ TimeoutError::TimerUnavailable(_)) => error.to_string(),
        };
        Self::record_finished(&mut jobs);
        for job in jobs.values() {
            log_daemon_event(
                "daemon_shutdown",
                &[
                    ("outcome", "maintenance_task_aborted".to_owned()),
                    ("owner", "retention_store".to_owned()),
                    ("reason", reason.clone()),
                ],
            );
            job.task.abort();
        }
        let outcomes = futures_util::future::join_all(jobs.values().map(|job| job.task.wait()));
        let reason = match native_runtime::timeout(DAEMON_TASK_ABORT_DEADLINE, outcomes).await {
            Ok(outcomes) => {
                for outcome in outcomes {
                    let _ = record_retention_job_outcome(outcome);
                }
                return;
            }
            Err(TimeoutError::Elapsed) => "join_exceeded_abort_deadline".to_owned(),
            Err(error @ TimeoutError::TimerUnavailable(_)) => error.to_string(),
        };
        Self::record_finished(&mut jobs);
        for job in jobs.values() {
            if let Some(outcome) = job.task.try_finished() {
                let _ = record_retention_job_outcome(outcome);
                continue;
            }
            log_daemon_event(
                "daemon_shutdown",
                &[
                    ("outcome", "maintenance_task_abandoned".to_owned()),
                    ("owner", "retention_store".to_owned()),
                    ("reason", reason.clone()),
                ],
            );
        }
    }

    fn record_finished(jobs: &mut BTreeMap<(String, PathBuf), RetentionWriterJob<Output>>) {
        jobs.retain(|_, job| {
            let Some(outcome) = job.task.try_finished() else {
                return true;
            };
            let _ = record_retention_job_outcome(outcome);
            false
        });
    }
}

impl<Output> Drop for RetentionWriterJobs<Output> {
    fn drop(&mut self) {
        for job in self
            .pending
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
        {
            job.cancellation.cancel();
        }
    }
}

fn record_retention_job_outcome<Output>(
    outcome: native_runtime::NativeTaskOutcome<Option<Output>>,
) -> Option<Output> {
    match outcome {
        native_runtime::NativeTaskOutcome::Completed(output) => output,
        native_runtime::NativeTaskOutcome::Cancelled => {
            tracing::error!(
                event = "retention_store_task_cancelled",
                "retention store owner did not settle normally"
            );
            None
        }
        native_runtime::NativeTaskOutcome::Panicked(error) => {
            tracing::error!(
                event = "retention_store_task_panicked",
                ?error,
                "retention store owner failed"
            );
            None
        }
    }
}

async fn admit_retention_writer<Operation, OperationFuture, Output>(
    administration: &StoreAdministration,
    cancellation: &tracedecay_runtime_core::cancellation::CancellationToken,
    scope: WriterScope,
    jobs: &RetentionWriterJobs<Output>,
    work_key: &str,
    operation: Operation,
) -> Option<Output>
where
    Operation: FnOnce() -> OperationFuture + Send + 'static,
    OperationFuture: Future<Output = Output> + Send,
    Output: Clone + Send + Sync + 'static,
{
    if cancellation.is_cancelled() {
        jobs.cancel_all();
        return None;
    }
    let WriterScope::StoreMaintenance { data_root } = scope else {
        // Global maintenance remains a nonqueued probe: it must never put
        // unrelated store writers behind an unbounded daemon-wide wait.
        return administration.try_with_writer_in(scope, operation).await;
    };
    let writer = {
        let mut pending = jobs
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if cancellation.is_cancelled() {
            return None;
        }
        let key = (work_key.to_owned(), data_root.clone());
        if let Some(job) = pending.get(&key) {
            let outcome = job.task.try_finished()?;
            pending.remove(&key);
            return record_retention_job_outcome(outcome);
        }
        let mut acquisition = administration
            .retention_writer_acquisition(data_root)
            .boxed();
        if let Some(writer) = acquisition.as_mut().now_or_never() {
            writer
        } else {
            let job_cancellation = tracedecay_runtime_core::cancellation::CancellationToken::new();
            let stopped = job_cancellation.clone();
            let stopping = cancellation.clone();
            // Transfer the exact queued future, together with the operation,
            // to an actively polled owner. Never retain an idle lock future.
            let task = match NativeTask::spawn(async move {
                let writer = tokio::select! {
                    biased;
                    () = stopping.cancelled() => return None,
                    () = stopped.cancelled() => return None,
                    writer = acquisition => writer,
                };
                if stopping.is_cancelled() || stopped.is_cancelled() {
                    return None;
                }
                let _writer = writer;
                Some(operation().await)
            }) {
                Ok(task) => task,
                Err(error) => {
                    tracing::error!(event = "retention_store_task_unavailable", %error, "could not start retention store owner");
                    return None;
                }
            };
            pending.insert(
                key,
                RetentionWriterJob {
                    cancellation: job_cancellation,
                    task,
                },
            );
            return None;
        }
    };
    let _writer = writer;
    Some(operation().await)
}

/// Every registered project whose profile shard exists on disk, keyed for the
/// tick's work list.
///
/// ponytail: reads the whole project registry each full or continuation tick.
/// The round-robin store window bounds the retention work, not this read; page
/// the listing behind the store cursor if registries reach thousands of rows.
async fn registered_project_stores(
    profile_root: &Path,
    profile_database: &tracedecay_global_db::RegisteredGlobalDb,
) -> tracedecay_domain::errors::Result<Vec<(String, RegisteredProjectStoreV1)>> {
    let mut stores = Vec::new();
    let mut after: Option<String> = None;
    loop {
        let page = profile_database
            .list_code_projects_after(after.as_deref(), REGISTERED_PROJECT_PAGE_LIMIT)
            .await?;
        let exhausted = page.len() < REGISTERED_PROJECT_PAGE_LIMIT;
        after = page.last().map(|project| project.project_id.clone());
        for project in page {
            let data_root = profile_sharded_data_root(profile_root, &project.project_id);
            if !data_root.is_dir() {
                continue;
            }
            stores.push((
                project.project_id,
                RegisteredProjectStoreV1 {
                    data_root,
                    canonical_root: PathBuf::from(project.canonical_root),
                },
            ));
        }
        if exhausted {
            return Ok(stores);
        }
    }
}

/// Holds every mounted store whose path no longer names the file this daemon
/// opened in the reset-required state. The writer's file probe closes such a
/// store's connections, but its mounted owners keep the closed runtime, so
/// status and doctor name the restart that remounts them.
fn record_lost_store_files(
    sampling: &StoreTelemetrySamplingRegistry,
    registry: &tracedecay_store_runtime::DaemonSessionRuntimeRegistryV1,
) {
    for (path, state) in sampling.check_store_identities() {
        if matches!(
            state,
            StoreFileIdentityStateV1::Missing | StoreFileIdentityStateV1::Replaced
        ) && registry.record_store_identity_lost(&path)
        {
            log_daemon_event(
                "store_file_identity_lost",
                &[
                    ("path", path.display().to_string()),
                    ("state", format!("{state:?}")),
                ],
            );
        }
    }
}

/// The admitted store unit owns the lease and retirement fence for this
/// sweep. Listing or waiting for another unit must not retain store clients.
async fn sweep_response_handles(
    database: &tracedecay_global_db::RegisteredGlobalDb,
    now: i64,
) -> MaintenanceTickOutcome {
    match tracedecay_mcp::response_handles::cleanup_expired_response_handles(database, now).await {
        Ok(removed) => {
            if removed > 0 {
                log_daemon_event(
                    "response_handle_cleanup",
                    &[
                        ("stores", "1".to_owned()),
                        ("removed_expired", removed.to_string()),
                        ("failed_stores", "0".to_owned()),
                    ],
                );
            }
            MaintenanceTickOutcome::Complete
        }
        Err(_) => MaintenanceTickOutcome::Retry,
    }
}

async fn sweep_retired_response_handle_caches(
    retired_roots: Vec<PathBuf>,
    cancellation: tracedecay_runtime_core::cancellation::CancellationToken,
) {
    if cancellation.is_cancelled() {
        return;
    }
    let retired = native_runtime::spawn_blocking(move || {
        retired_roots
            .iter()
            .filter_map(|root| remove_retired_response_handle_cache(root).err())
            .collect::<Vec<_>>()
    })
    .await;
    let failures = match retired {
        Ok(failures) => failures,
        Err(error) => vec![error],
    };
    for error in failures {
        log_daemon_event(
            "retention_degraded",
            &[
                ("pass", "response_handles".to_owned()),
                ("failure", "retired_cache_removal_failed".to_owned()),
                ("error", error),
            ],
        );
    }
}

/// Removes the retired `response-handles` directory and its writer lock
/// beside it, both owned by the store shard (or profile) root `parent`.
fn remove_retired_response_handle_cache(parent: &Path) -> std::result::Result<(), String> {
    let directory = parent.join(RESPONSE_HANDLES_DIRECTORY);
    let lock = parent.join(format!(".{RESPONSE_HANDLES_DIRECTORY}.lock"));
    tracedecay_runtime_core::storage::reject_symlink_components(
        &directory,
        "retired response-handle cache",
    )
    .map_err(|error| error.to_string())?;
    match std::fs::remove_dir_all(&directory) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("{}: {error}", directory.display())),
    }
    match std::fs::remove_file(&lock) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("{}: {error}", lock.display())),
    }
}

/// Starts one maintenance owner on the native runtime. A refusal is logged
/// with the owner it leaves unstarted.
#[track_caller]
fn spawn_maintenance_task(
    owner: &'static str,
    work: impl std::future::Future<Output = ()> + Send + 'static,
) -> Option<NativeTask<()>> {
    NativeTask::spawn(work)
        .inspect_err(|error| {
            log_daemon_event(
                "maintenance_task_unavailable",
                &[("owner", owner.to_string()), ("reason", error.clone())],
            );
        })
        .ok()
}

/// Joins a cancelled maintenance task. A tick notices cancellation only
/// between store units, and the unit it is in may be awaiting blocking store
/// work that holds a database client. Aborting drops only the awaiting future:
/// the blocking closure keeps that client past the terminal store close, which
/// then leaves the store's WAL untruncated. The task therefore gets the abort
/// deadline to finish cooperatively and is aborted only past it.
async fn join_cancelled_maintenance_task<Output: Clone + Send + Sync + 'static>(
    task: Option<NativeTask<Output>>,
    owner: &'static str,
    abort_deadline: Duration,
) {
    let Some(task) = task else {
        return;
    };
    let reason = match native_runtime::timeout(abort_deadline, task.wait()).await {
        Ok(native_runtime::NativeTaskOutcome::Completed(_)) => return,
        Ok(native_runtime::NativeTaskOutcome::Cancelled) => {
            log_daemon_event(
                "maintenance_task_failed",
                &[
                    ("owner", owner.to_owned()),
                    ("reason", "task_cancelled".to_owned()),
                ],
            );
            return;
        }
        Ok(native_runtime::NativeTaskOutcome::Panicked(error)) => {
            log_daemon_event(
                "maintenance_task_failed",
                &[
                    ("owner", owner.to_owned()),
                    ("reason", format!("{error:?}")),
                ],
            );
            return;
        }
        Err(TimeoutError::Elapsed) => "cooperative_join_exceeded_abort_deadline".to_string(),
        Err(error @ TimeoutError::TimerUnavailable(_)) => error.to_string(),
    };
    log_daemon_event(
        "daemon_shutdown",
        &[
            ("outcome", "maintenance_task_aborted".to_string()),
            ("owner", owner.to_string()),
            ("reason", reason),
        ],
    );
    task.abort();
    let reason = match native_runtime::timeout(abort_deadline, task.wait()).await {
        Ok(_) => return,
        Err(TimeoutError::Elapsed) => "join_exceeded_abort_deadline".to_string(),
        Err(error @ TimeoutError::TimerUnavailable(_)) => error.to_string(),
    };
    log_daemon_event(
        "daemon_shutdown",
        &[
            ("outcome", "maintenance_task_abandoned".to_string()),
            ("owner", owner.to_string()),
            ("reason", reason),
        ],
    );
}

async fn configured_profile_retention(
    administration: &StoreAdministration,
    base: &tracedecay_configuration::RetentionConfig,
    session_policy: &std::sync::OnceLock<tracedecay_lcm::LcmRetentionConfig>,
) -> tracedecay_domain::errors::Result<tracedecay_configuration::RetentionConfig> {
    let mut retention = base.clone();
    retention.session_lcm = match session_policy.get() {
        Some(policy) => *policy,
        None => {
            let identity = administration.profile_identity()?;
            let database = administration.registered_profile_session_database().await?;
            let configuration =
                tracedecay_project::config::read_or_initialize_profile_configuration(
                    database,
                    identity.profile_id(),
                )
                .await?;
            let policy = tracedecay_configuration::config::session_retention_from_profile_snapshot(
                &configuration.snapshot,
            )?;
            // These settings require a daemon restart. Keep the admitted
            // policy across bounded continuations and transient store outages.
            *session_policy.get_or_init(|| policy)
        }
    };
    // A coordinator whose owner disabled session maintenance remains disabled.
    retention.session_lcm.enabled &= base.session_lcm.enabled;
    Ok(retention)
}

#[tracing::instrument(
    name = "daemon.maintenance.registered_store_retention",
    level = "trace",
    skip_all
)]
async fn run_registered_store_retention(
    database: &tracedecay_global_db::RegisteredGlobalDb,
    config: &tracedecay_configuration::RetentionConfig,
) -> MaintenanceTickOutcome {
    let now = match now_secs_i64() {
        Ok(now) => now,
        Err(failure) => {
            log_daemon_event(
                "retention_degraded",
                &[
                    ("pass", "session_retention".to_owned()),
                    ("failure", failure.to_owned()),
                ],
            );
            return MaintenanceTickOutcome::Retry;
        }
    };
    let response_handles_outcome = sweep_response_handles(database, now).await;
    let report =
        tracedecay_maintenance::retention::registered_store::run_registered_store_retention(
            database,
            &config.session_lcm,
            &config.observation,
            now,
        )
        .await;
    let session_storage_outcome = record_session_lcm_outcome(&report.session_lcm);
    match &report.observations {
        Some(Ok(observations)) => {
            let reclaimed = observations.bytes_reclaimed();
            if reclaimed > 0 || !observations.errors.is_empty() {
                log_daemon_event(
                    "retention_observation",
                    &[
                        ("store", "mounted_sessions".to_owned()),
                        ("bytes_reclaimed", reclaimed.to_string()),
                        ("errors", observations.errors.len().to_string()),
                    ],
                );
            }
        }
        Some(Err(_)) => log_daemon_event(
            "retention_degraded",
            &[
                ("pass", "observation".to_owned()),
                ("failure", "retention_pass_failed".to_owned()),
            ],
        ),
        None => {}
    }
    match &report.observability {
        Ok(receipt) if observability_retention_expired_rows(receipt) => {
            log_observability_retention("mounted_sessions", receipt);
        }
        Err(error) => log_daemon_event(
            "retention_degraded",
            &[
                ("pass", "observability_analytics".to_owned()),
                ("failure", error.diagnostic().to_owned()),
            ],
        ),
        Ok(_) => {}
    }
    log_payload_gc_outcome(&report.payload_gc);
    let canonical_body_outcome =
        record_canonical_body_gc_outcome(database.db_path(), &report.canonical_body_gc);
    let replay_metadata_outcome =
        record_replay_metadata_outcome(database.db_path(), &report.replay_metadata);
    let outcome = if report.succeeded() {
        session_storage_outcome
            .combine(canonical_body_outcome)
            .combine(replay_metadata_outcome)
            .combine(record_terminal_housekeeping_outcome(
                &report.github_stack_terminal,
            ))
    } else {
        MaintenanceTickOutcome::Retry
    };
    if let Some(compaction) = &config.compaction {
        let outcome = tracedecay_maintenance::retention::live_compaction::compact_registered_store(
            database, compaction,
        )
        .await;
        if !record_live_compaction_outcome("mounted_sessions", outcome) {
            return MaintenanceTickOutcome::Retry;
        }
    }
    outcome.combine(response_handles_outcome)
}

async fn run_registered_terminal_housekeeping(
    database: &tracedecay_global_db::RegisteredGlobalDb,
) -> MaintenanceTickOutcome {
    let now = match now_secs_i64() {
        Ok(now) => now,
        Err(failure) => {
            log_daemon_event(
                "retention_degraded",
                &[
                    ("pass", "terminal_housekeeping".to_owned()),
                    ("failure", failure.to_owned()),
                ],
            );
            return MaintenanceTickOutcome::Retry;
        }
    };
    let report =
        tracedecay_maintenance::retention::registered_store::run_github_stack_terminal_retention(
            database, now,
        )
        .await;
    record_terminal_housekeeping_outcome(&report)
}

fn record_terminal_housekeeping_outcome(
    report: &Result<
        tracedecay_global_db::GitHubStackTerminalRetirementPageV1,
        tracedecay_maintenance::retention::registered_store::RegisteredStoreRetentionErrorV1,
    >,
) -> MaintenanceTickOutcome {
    match report {
        Ok(report) if report.exhausted => MaintenanceTickOutcome::Complete,
        Ok(_) => MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention),
        Err(_) => MaintenanceTickOutcome::Retry,
    }
}

fn record_session_lcm_outcome(
    outcome: &Option<tracedecay_domain::errors::Result<tracedecay_lcm::LcmRetentionReport>>,
) -> MaintenanceTickOutcome {
    match outcome {
        Some(Ok(session_lcm)) => {
            let reclaimed = session_lcm.bytes_reclaimed();
            if reclaimed > 0
                || session_lcm.inlined.acted > 0
                || session_lcm.canonicalized_rows > 0
                || !session_lcm.errors.is_empty()
            {
                log_daemon_event(
                    "retention_session_lcm",
                    &[
                        ("store", "mounted_sessions".to_owned()),
                        ("bytes_reclaimed", reclaimed.to_string()),
                        ("inlined_rows", session_lcm.inlined.acted.to_string()),
                        (
                            "canonicalized_rows",
                            session_lcm.canonicalized_rows.to_string(),
                        ),
                        ("errors", session_lcm.errors.len().to_string()),
                    ],
                );
            }
        }
        Some(Err(_)) => log_daemon_event(
            "retention_degraded",
            &[
                ("pass", "session_lcm".to_owned()),
                ("failure", "retention_pass_failed".to_owned()),
            ],
        ),
        None => {}
    }
    match outcome {
        Some(Ok(report)) if report.errors.is_empty() => {
            if report.storage_has_more {
                MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention)
            } else {
                MaintenanceTickOutcome::Complete
            }
        }
        None => MaintenanceTickOutcome::Complete,
        _ => MaintenanceTickOutcome::Retry,
    }
}

async fn run_registered_storage_continuation(
    database: &tracedecay_global_db::RegisteredGlobalDb,
    config: &tracedecay_configuration::RetentionConfig,
) -> MaintenanceTickOutcome {
    let now = match now_secs_i64() {
        Ok(now) => now,
        Err(failure) => {
            log_daemon_event(
                "retention_degraded",
                &[
                    ("pass", "session_storage".to_owned()),
                    ("failure", failure.to_owned()),
                ],
            );
            return MaintenanceTickOutcome::Retry;
        }
    };
    let session_lcm =
        tracedecay_maintenance::retention::registered_store::run_session_retention_continuation(
            database,
            &config.session_lcm,
            now,
        )
        .await;
    let canonical_body_gc =
        tracedecay_maintenance::retention::registered_store::run_canonical_body_gc(database).await;
    let replay_metadata =
        tracedecay_maintenance::retention::registered_store::run_replay_metadata_compaction(
            database,
        )
        .await;
    let terminal = run_registered_terminal_housekeeping(database).await;
    record_session_lcm_outcome(&session_lcm)
        .combine(record_canonical_body_gc_outcome(
            database.db_path(),
            &canonical_body_gc,
        ))
        .combine(record_replay_metadata_outcome(
            database.db_path(),
            &replay_metadata,
        ))
        .combine(terminal)
}

fn record_canonical_body_gc_outcome(
    store: &Path,
    outcome: &Result<
        tracedecay_global_db::observation::CanonicalBodyGcReport,
        tracedecay_maintenance::retention::registered_store::RegisteredStoreRetentionErrorV1,
    >,
) -> MaintenanceTickOutcome {
    match outcome {
        Ok(report) => {
            if report.has_committed_work() {
                log_daemon_event(
                    "retention_canonical_bodies",
                    &[
                        ("store", store.display().to_string()),
                        ("roots_scanned", report.roots_scanned.to_string()),
                        ("bodies_scanned", report.bodies_scanned.to_string()),
                        (
                            "bootstrap_frontier_before",
                            report
                                .bootstrap_frontier_before
                                .as_deref()
                                .unwrap_or("not_scanned")
                                .to_owned(),
                        ),
                        (
                            "bootstrap_frontier_after",
                            report
                                .bootstrap_frontier_after
                                .as_deref()
                                .unwrap_or("not_scanned")
                                .to_owned(),
                        ),
                        (
                            "elapsed_ms",
                            report
                                .elapsed_ms
                                .map_or_else(|| "unmeasured".to_owned(), |value| value.to_string()),
                        ),
                        (
                            "candidates_discharged",
                            report.candidates_discharged.to_string(),
                        ),
                        ("bodies_deleted", report.bodies_deleted.to_string()),
                        (
                            "stored_bytes_deleted",
                            report.stored_bytes_deleted.to_string(),
                        ),
                        ("bootstrap_complete", report.bootstrap_complete.to_string()),
                        ("has_more", report.has_more.to_string()),
                    ],
                );
            }
            if report.has_more {
                MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention)
            } else {
                MaintenanceTickOutcome::Complete
            }
        }
        Err(error) => {
            log_daemon_event(
                "retention_degraded",
                &[
                    ("pass", "canonical_body_gc".to_owned()),
                    ("store", store.display().to_string()),
                    ("failure", error.diagnostic().to_owned()),
                ],
            );
            MaintenanceTickOutcome::Retry
        }
    }
}

fn record_replay_metadata_outcome(
    store: &Path,
    outcome: &Result<
        tracedecay_lcm::retention::ReplayMetadataCompactionReport,
        tracedecay_maintenance::retention::registered_store::RegisteredStoreRetentionErrorV1,
    >,
) -> MaintenanceTickOutcome {
    match outcome {
        Ok(report) => {
            if report.rows_scanned > 0 {
                log_daemon_event(
                    "retention_replay_metadata",
                    &[
                        ("store", store.display().to_string()),
                        ("rows_scanned", report.rows_scanned.to_string()),
                        (
                            "elapsed_ms",
                            report
                                .elapsed_ms
                                .map_or_else(|| "unmeasured".to_owned(), |value| value.to_string()),
                        ),
                        (
                            "metadata_bytes_examined",
                            report.metadata_bytes_examined.to_string(),
                        ),
                        (
                            "frontier_before",
                            report.frontier_before.map_or_else(
                                || "not_scanned".to_owned(),
                                |value| value.to_string(),
                            ),
                        ),
                        (
                            "frontier_after",
                            report.frontier_after.map_or_else(
                                || "not_scanned".to_owned(),
                                |value| value.to_string(),
                            ),
                        ),
                        ("rows_compacted", report.rows_compacted.to_string()),
                        ("rows_skipped", report.rows_skipped.to_string()),
                        (
                            "rows_skipped_oversized",
                            report.rows_skipped_oversized.to_string(),
                        ),
                        (
                            "metadata_bytes_removed",
                            report.metadata_bytes_removed.to_string(),
                        ),
                        ("has_more", report.has_more.to_string()),
                    ],
                );
            }
            if report.has_more {
                MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention)
            } else {
                MaintenanceTickOutcome::Complete
            }
        }
        Err(error) => {
            log_daemon_event(
                "retention_degraded",
                &[
                    ("pass", "replay_metadata_compaction".to_owned()),
                    ("store", store.display().to_string()),
                    ("failure", error.diagnostic().to_owned()),
                ],
            );
            MaintenanceTickOutcome::Retry
        }
    }
}

fn log_payload_gc_outcome(
    outcome: &Result<
        tracedecay_lcm::LcmGcReport,
        tracedecay_maintenance::retention::registered_store::RegisteredStoreRetentionErrorV1,
    >,
) {
    match outcome {
        Ok(gc) if gc.totals.files > 0 || !gc.errors.is_empty() => log_daemon_event(
            "retention_lcm_payload_gc",
            &[
                ("store", "mounted_sessions".to_owned()),
                ("reaped_files", gc.totals.files.to_string()),
                ("bytes_reclaimed", gc.totals.bytes.to_string()),
                ("errors", gc.errors.len().to_string()),
            ],
        ),
        Err(error) => log_daemon_event(
            "retention_degraded",
            &[
                ("pass", "lcm_payload_gc".to_owned()),
                ("failure", error.diagnostic().to_owned()),
            ],
        ),
        Ok(_) => {}
    }
}

#[tracing::instrument(
    name = "daemon.maintenance.profile_observability_retention",
    level = "trace",
    skip_all
)]
async fn run_profile_observability_retention(
    database: &tracedecay_global_db::RegisteredGlobalDb,
) -> bool {
    let now = match now_secs_i64() {
        Ok(now) => now,
        Err(failure) => {
            log_daemon_event(
                "retention_degraded",
                &[
                    ("pass", "observability_analytics".to_owned()),
                    ("failure", failure.to_owned()),
                ],
            );
            return false;
        }
    };
    match database.prune_observability_events(now).await {
        Ok(receipt) => {
            if observability_retention_expired_rows(&receipt) {
                log_observability_retention("global.db", &receipt);
            }
            true
        }
        Err(_) => {
            log_daemon_event(
                "retention_degraded",
                &[
                    ("pass", "observability_analytics".to_owned()),
                    ("failure", "retention_pass_failed".to_owned()),
                ],
            );
            false
        }
    }
}

fn observability_retention_expired_rows(
    receipt: &tracedecay_global_db::ObservabilityRetentionReceiptV1,
) -> bool {
    receipt.expired_detail > 0
        || receipt.expired_rollup > 0
        || receipt.expired_rollups.expired_generations > 0
        || receipt.expired_rollups.advanced_frontiers > 0
}

fn log_observability_retention(
    store: &str,
    receipt: &tracedecay_global_db::ObservabilityRetentionReceiptV1,
) {
    log_daemon_event(
        "retention_observability_analytics",
        &[
            ("store", store.to_owned()),
            ("expired_detail", receipt.expired_detail.to_string()),
            ("expired_rollup", receipt.expired_rollup.to_string()),
            (
                "expired_rollup_generations",
                receipt.expired_rollups.expired_generations.to_string(),
            ),
            (
                "advanced_rollup_frontiers",
                receipt.expired_rollups.advanced_frontiers.to_string(),
            ),
        ],
    );
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum MaintenanceStoreOutcomeV1 {
    Processed,
    Busy,
    Missing,
    Unreadable,
    Cancelled,
}

impl From<tracedecay_maintenance::retention::cold_store::ColdStorePageOutcomeV1>
    for MaintenanceStoreOutcomeV1
{
    fn from(
        outcome: tracedecay_maintenance::retention::cold_store::ColdStorePageOutcomeV1,
    ) -> Self {
        use tracedecay_maintenance::retention::cold_store::ColdStorePageOutcomeV1;

        match outcome {
            ColdStorePageOutcomeV1::Processed => Self::Processed,
            ColdStorePageOutcomeV1::Missing => Self::Missing,
            ColdStorePageOutcomeV1::Unreadable => Self::Unreadable,
            ColdStorePageOutcomeV1::Cancelled => Self::Cancelled,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct MaintenanceMetricsV1 {
    pub(super) ticks: u64,
    pub(super) processed_stores: u64,
    pub(super) deferred_stores: u64,
    pub(super) unavailable_stores: u64,
    pub(super) reclaimed_bytes: u64,
    pub(super) last_outcome: Option<MaintenanceStoreOutcomeV1>,
}

/// Grace window for the daily branch-store GC pass, taken from the pinned
/// sync configuration at daemon startup.
#[derive(Clone, Copy, Debug)]
pub(super) struct BranchStoreGcCadenceV1 {
    pub(super) branch_gc_days: u64,
}

/// Interval between branch-store GC passes across mounted projects.
const BRANCH_STORE_GC_PERIOD: Duration = Duration::from_hours(24);

#[derive(Clone)]
pub(super) struct MaintenanceCoordinator {
    cancellation: tracedecay_runtime_core::cancellation::CancellationToken,
    background_cpu:
        Option<Arc<tracedecay_process_resources::background_cpu::ProcessBackgroundCpuV1>>,
    wake: Arc<MaintenanceWake>,
    task: Arc<Mutex<Option<NativeTask<()>>>>,
    metrics: Arc<Mutex<MaintenanceMetricsV1>>,
    /// Round-robin fairness cursor over mounted stores: the sort key of the
    /// last store processed. The next tick resumes immediately after it so no
    /// store is starved when the mounted set exceeds `MAINTENANCE_STORE_PAGE_LIMIT`.
    store_cursor: Arc<Mutex<Option<String>>>,
    store_continuations: Arc<Mutex<StoreMaintenanceContinuations>>,
    /// Supervised canonical store jobs, including admitted work and its outcome.
    writer_jobs: Arc<RetentionWriterJobs>,
    /// Instant of the last branch-store GC pass that succeeded for every
    /// mounted project. `None` keeps the daily cadence retry-eligible.
    last_branch_gc: Arc<Mutex<Option<Instant>>>,
    /// The resident-memory sampler task; see [`Self::spawn`].
    resident_memory_sampler: Arc<Mutex<Option<NativeTask<()>>>>,
    /// Last resident-memory verdict logged, shared by the sampler and the
    /// retention tick so a sustained over-budget state logs once per
    /// transition rather than once per sample.
    resident_memory_log: Arc<std::sync::Mutex<ResidentMemoryLogStateV1>>,
}

impl Default for MaintenanceCoordinator {
    fn default() -> Self {
        Self {
            cancellation: tracedecay_runtime_core::cancellation::CancellationToken::new(),
            background_cpu: None,
            wake: Arc::new(MaintenanceWake::default()),
            task: Arc::new(Mutex::new(None)),
            metrics: Arc::new(Mutex::new(MaintenanceMetricsV1::default())),
            store_cursor: Arc::new(Mutex::new(None)),
            store_continuations: Arc::new(Mutex::new(StoreMaintenanceContinuations::default())),
            writer_jobs: Arc::new(RetentionWriterJobs::default()),
            last_branch_gc: Arc::new(Mutex::new(None)),
            resident_memory_sampler: Arc::new(Mutex::new(None)),
            resident_memory_log: Arc::new(std::sync::Mutex::new(
                ResidentMemoryLogStateV1::default(),
            )),
        }
    }
}

/// One unit of bounded per-tick maintenance work: a mounted session database
/// or a mounted project graph, named by its database path. A tick holds no
/// mounted store between units. Each unit resolves its store when its
/// writer-held section starts and drops it when that section ends. Capacity
/// retirement of an idle project refuses while anything leases its stores, so
/// a tick that kept every listed store for its whole run refused those
/// retirements. A store unmounted since the listing is skipped.
#[derive(Clone)]
enum MaintenanceStoreWork {
    Session(PathBuf),
    Graph {
        database_path: PathBuf,
        data_root: PathBuf,
    },
    /// The code-index scopes of a registered project that no mounted graph
    /// owns. The queued job retains identities only. It issues a fresh profile
    /// lease after admission and never retains a project-store client.
    Registered {
        project_id: String,
        store: RegisteredProjectStoreV1,
    },
}

impl MaintenanceStoreWork {
    fn database_path(&self) -> Option<&Path> {
        match self {
            Self::Session(database_path) | Self::Graph { database_path, .. } => Some(database_path),
            Self::Registered { .. } => None,
        }
    }

    fn writer_scope(&self) -> WriterScope {
        match self {
            // Registered database paths are canonical and sit directly below
            // their owner store root, the same identity used by logical writers.
            Self::Session(path) => path
                .parent()
                .map_or(WriterScope::Daemon, store_maintenance_writer_scope),
            Self::Graph { data_root, .. } => store_maintenance_writer_scope(data_root),
            Self::Registered { store, .. } => store_maintenance_writer_scope(&store.data_root),
        }
    }
}

/// What a tick reads from one mounted project graph, copied out at listing.
struct MountedGraphListing {
    key: String,
    database_path: PathBuf,
    project_root: PathBuf,
    data_root: PathBuf,
}

/// The work-list key includes both the logical graph and its exact store
/// paths. A remount at another store owes its own full pass even if the root
/// and serving branch have not changed.
fn graph_work_key(graph: &tracedecay_project::project::TraceDecay) -> String {
    format!(
        "g:{}\u{1f}{}\u{1f}{}\u{1f}{}",
        graph.project_root().display(),
        graph.serving_branch().unwrap_or_default(),
        graph.store_layout().data_root.display(),
        graph.db().database_path().display(),
    )
}

pub(crate) fn project_store_maintenance_lease(
    graph: &tracedecay_project::project::TraceDecay,
) -> ProjectStoreMaintenanceLeaseV1 {
    ProjectStoreMaintenanceLeaseV1::new(
        graph.project_root().to_path_buf(),
        graph.store_layout().clone(),
        graph.db().clone(),
        graph.retained_store_runtime_registry(),
        graph.profile_database().clone(),
    )
}

impl MaintenanceCoordinator {
    pub(super) async fn spawn(
        profile_root: PathBuf,
        administration: StoreAdministration,
        code_index_schedulers: tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1,
        retention: tracedecay_configuration::RetentionConfig,
        branch_gc: BranchStoreGcCadenceV1,
    ) -> Self {
        let coordinator = Self {
            background_cpu: administration
                .session_temporal_refresh_schedulers()
                .background_cpu(),
            ..Self::default()
        };
        // Measured RSS is a process fact that admission trusts, so it is
        // sampled on its own short cadence regardless of whether retention
        // maintenance runs: the retention tick is hours apart, and a cold
        // index climbs from nothing to the admission watermark in minutes.
        if let Err(error) =
            tracedecay_process_resources::resident_memory::install_process_resident_owners_pressure_reclaimer_v1()
        {
            tracing::error!(
                event = "resident_owners_pressure_reclaimer_unavailable",
                error = %error,
                "could not bind retained owners to the resident-memory pressure cell"
            );
        }
        if let Err(error) =
            tracedecay_process_resources::resident_memory::install_process_allocator_pressure_reclaimer_v1()
        {
            tracing::error!(
                event = "process_allocator_pressure_reclaimer_unavailable",
                error = %error,
                "could not install the allocator pressure reclaimer"
            );
        }
        let sampler_owner = coordinator.clone();
        *coordinator.resident_memory_sampler.lock().await = spawn_maintenance_task(
            "resident_memory_sampler",
            tracing::Instrument::instrument(
                async move {
                    sampler_owner.run_resident_memory_sampler().await;
                },
                tracing::trace_span!("daemon.maintenance.resident_memory_sampler"),
            ),
        );
        let interval = Duration::from_secs(retention.interval_hours.max(1).saturating_mul(3_600));
        // A sealed code generation supersedes its predecessor, whose sealed
        // artifact, read bundle, and segments only the retention tick
        // reclaims. Pull that tick forward on each publication instead of
        // letting a day of publications pile up behind the daily cadence.
        if optional_retention_enabled(&retention) {
            let publication_owner = coordinator.clone();
            let mut publications = code_index_schedulers.subscribe_generation_publications();
            // Detached: it ends with the coordinator's cancellation or the
            // publication channel.
            drop(spawn_maintenance_task(
                "publication_due_requests",
                tracing::Instrument::instrument(
                    async move {
                        loop {
                            tokio::select! {
                                biased;
                                () = publication_owner.cancellation.cancelled() => break,
                                received = publications.recv() => match received {
                                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                        publication_owner.request_due();
                                    }
                                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                                },
                            }
                        }
                    },
                    tracing::trace_span!("daemon.maintenance.publication_due_requests"),
                ),
            ));
        }
        let task_owner = coordinator.clone();
        *coordinator.task.lock().await = spawn_maintenance_task(
            "retention_tick",
            tracing::Instrument::instrument(
                async move {
                    task_owner
                        .run(
                            profile_root,
                            administration,
                            code_index_schedulers,
                            retention,
                            branch_gc,
                            interval,
                        )
                        .await;
                },
                tracing::trace_span!("daemon.maintenance.retention_loop"),
            ),
        );
        coordinator
    }

    #[cfg(unix)]
    pub(super) fn wake(&self) {
        self.wake.wake();
    }

    /// A code generation was sealed: its predecessor's sealed artifact, read
    /// bundle, and segments are collectable now, not at the next daily tick.
    pub(super) fn request_due(&self) {
        self.wake.request_due();
    }

    /// Stop the maintenance loop from starting another pass, synchronously.
    ///
    /// This is the half of `shutdown` that must run at shutdown *prepare*
    /// time rather than when this owner's join is finally polled: the
    /// maintenance owner sits in an early phase, but when an earlier phase
    /// overruns and the coordinator aborts the drain runner, an un-cancelled
    /// loop keeps ticking (retention passes were still logging after the
    /// terminal shutdown receipt). Cancelling here is idempotent, so the
    /// join below stays correct whether or not it already ran.
    pub(super) fn cancel(&self) {
        self.cancellation.cancel();
        self.writer_jobs.cancel_all();
    }

    pub(super) async fn shutdown(&self) {
        self.cancel();
        // Cancel stops the next pass and the sampler at once; an in-flight
        // tick notices between stores. Retention and RSS sampling are
        // abandonable, so the abort deadline bounds each join.
        join_cancelled_maintenance_task(
            self.task.lock().await.take(),
            "retention_tick",
            DAEMON_TASK_ABORT_DEADLINE,
        )
        .await;
        self.writer_jobs.shutdown().await;
        join_cancelled_maintenance_task(
            self.resident_memory_sampler.lock().await.take(),
            "resident_memory_sampler",
            DAEMON_TASK_ABORT_DEADLINE,
        )
        .await;
    }

    /// Sample measured RSS every [`RESIDENT_MEMORY_SAMPLE_INTERVAL_V1`] until
    /// cancelled. Publishing a sample runs the pressure reclaimers when it
    /// reaches the high watermark, so this loop is what turns a climb during
    /// a cold index into released memory instead of refused admissions. Each
    /// sample first releases idle owners, then has an index pool that went
    /// idle collect its workers' heaps (again after a release, which frees
    /// what they built), and asks the async runtime and store workers to
    /// collect theirs as they idle.
    async fn run_resident_memory_sampler(&self) {
        let log = Arc::clone(&self.resident_memory_log);
        run_resident_memory_sampler_loop(
            &self.cancellation,
            RESIDENT_MEMORY_SAMPLE_INTERVAL_V1,
            Arc::new(move || {
                if sweep_resident_owners() {
                    collect_installed_worker_heaps_when_idle();
                }
                collect_idle_installed_worker_heaps();
                request_idle_thread_collection_v1();
                let pages = tracedecay_sessions::runtime::release_unpinned_shared_jsonl_pages();
                if pages.pages > 0 {
                    tracing::info!(
                        event = "shared_jsonl_pages_released",
                        pages = pages.pages,
                        bytes = pages.bytes,
                        "released unpinned prepared transcript pages"
                    );
                }
                sample_process_resident_memory(&log);
            }),
        )
        .await;
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "The task retains independently owned profile, stores, schedulers and cadence for its full cancellation lifetime."
    )]
    async fn run(
        &self,
        profile_root: PathBuf,
        administration: StoreAdministration,
        code_index_schedulers: tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1,
        retention: tracedecay_configuration::RetentionConfig,
        branch_gc: BranchStoreGcCadenceV1,
        interval: Duration,
    ) {
        let session_policy = std::sync::OnceLock::new();
        run_maintenance_loop(&self.cancellation, &self.wake, interval, |continuation| {
            let (profile_root, administration, code_index_schedulers, retention, session_policy) = (
                &profile_root,
                &administration,
                &code_index_schedulers,
                &retention,
                &session_policy,
            );
            async move {
                // Resolved per tick: a reset-required profile authority keeps
                // the daemon serving, and the tick after the operator's reset
                // mounts the fresh store.
                let profile_database = match administration.registered_profile_database().await {
                    Ok(database) => database,
                    Err(error) => {
                        // Without profile authority there is no current work
                        // census to justify retaining store queue positions.
                        self.writer_jobs.cancel_all();
                        log_daemon_event(
                            "retention_degraded",
                            &[
                                ("pass", "maintenance_tick".to_owned()),
                                ("failure", "profile_authority_unavailable".to_owned()),
                                ("error", error.to_string()),
                            ],
                        );
                        return MaintenanceTickOutcome::Retry;
                    }
                };
                let (configured_retention, policy_outcome) =
                    match configured_profile_retention(administration, retention, session_policy)
                        .await
                    {
                        Ok(retention) => (retention, MaintenanceTickOutcome::Complete),
                        Err(error) => {
                            log_daemon_event(
                                "retention_degraded",
                                &[
                                    ("pass", "maintenance_tick".to_owned()),
                                    ("failure", "profile_retention_policy_unavailable".to_owned()),
                                    ("error", error.to_string()),
                                ],
                            );
                            // Unknown session policy cannot authorize deletion,
                            // but independent graph/footprint work must progress.
                            // A failed read is never cached, so a later tick
                            // retries the canonical profile authority.
                            let mut disabled = retention.clone();
                            disabled.session_lcm.enabled = false;
                            (disabled, MaintenanceTickOutcome::Retry)
                        }
                    };
                self.run_tick(
                    profile_root,
                    &profile_database,
                    administration,
                    code_index_schedulers,
                    &configured_retention,
                    branch_gc,
                    continuation,
                    policy_outcome,
                )
                .await
            }
        })
        .await;
    }

    #[tracing::instrument(name = "daemon.maintenance.tick", level = "trace", skip_all)]
    #[allow(
        clippy::too_many_arguments,
        reason = "A tick borrows independently owned stores and policy while retaining the continuation cursor."
    )]
    #[expect(
        clippy::too_many_lines,
        reason = "A maintenance tick is one ordered pass over session, graph, and retention owners."
    )]
    pub(super) async fn run_tick(
        &self,
        profile_root: &Path,
        profile_database: &tracedecay_global_db::RegisteredGlobalDbLeaseV1,
        administration: &StoreAdministration,
        code_index_schedulers: &tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1,
        retention: &tracedecay_configuration::RetentionConfig,
        branch_gc: BranchStoreGcCadenceV1,
        continuation: Option<MaintenanceContinuation>,
        policy_outcome: MaintenanceTickOutcome,
    ) -> MaintenanceTickOutcome {
        let Some(background_cpu) = self.background_cpu.as_ref() else {
            log_daemon_event(
                "retention_degraded",
                &[
                    ("pass", "maintenance_tick".to_owned()),
                    ("failure", "background_cpu_authority_unavailable".to_owned()),
                ],
            );
            return MaintenanceTickOutcome::Retry;
        };
        let optional = optional_retention_enabled(retention);
        administration
            .store_telemetry_sampling()
            .begin_retention_tick_log_window();
        let session_databases = administration
            .mounted_registered_session_databases()
            .await
            .iter()
            .map(|database| database.db_path().to_path_buf())
            .collect::<Vec<_>>();
        let project_graphs = if optional {
            administration
                .mounted_project_graphs()
                .await
                .iter()
                .map(|graph| MountedGraphListing {
                    key: graph_work_key(graph),
                    database_path: graph.db().database_path().to_path_buf(),
                    project_root: graph.project_root().to_path_buf(),
                    data_root: graph.store_layout().data_root.clone(),
                })
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        #[cfg(any(test, feature = "test-helpers"))]
        {
            let _ = crate::test_support::hold_after_maintenance_listing_for_test().await;
        }
        // The listing copies in-memory mounts and is not CPU work, so a tick
        // parked at the listing holds no background CPU unit.
        let Some(tick_cpu) = background_cpu.try_acquire() else {
            return MaintenanceTickOutcome::Retry;
        };
        let (registered_projects, registry_listed) = match if optional {
            registered_project_stores(profile_root, profile_database).await
        } else {
            Ok(Vec::new())
        } {
            Ok(stores) => (stores, true),
            Err(error) => {
                log_daemon_event(
                    "retention_degraded",
                    &[
                        ("pass", "code_generations".to_owned()),
                        ("failure", "project_registry_unavailable".to_owned()),
                        ("error", error.to_string()),
                    ],
                );
                (Vec::new(), false)
            }
        };
        if optional && continuation.is_none() && !self.cancellation.is_cancelled() {
            let retired_roots = std::iter::once(profile_root)
                .chain(
                    registered_projects
                        .iter()
                        .map(|(_, store)| store.data_root.as_path()),
                )
                .map(Path::to_path_buf)
                .collect();
            sweep_retired_response_handle_caches(retired_roots, self.cancellation.clone()).await;
        }
        let mut active_telemetry_paths = BTreeSet::from([profile_database.db_path().to_path_buf()]);
        active_telemetry_paths.extend(session_databases.iter().cloned());
        active_telemetry_paths.extend(
            project_graphs
                .iter()
                .map(|graph| graph.database_path.clone()),
        );
        // Build one stably-sorted work list across both store kinds so the
        // per-tick budget and round-robin cursor bound the total work, not each
        // loop independently. Keys are unique on-disk identities (session db
        // path; graph root, branch and store paths), prefixed by kind so the order
        // is deterministic regardless of the mounted maps' iteration order.
        let mut work: Vec<(String, MaintenanceStoreWork)> = Vec::with_capacity(
            session_databases.len() + project_graphs.len() + registered_projects.len(),
        );
        for database_path in &session_databases {
            work.push((
                format!("s:{}", database_path.display()),
                MaintenanceStoreWork::Session(database_path.clone()),
            ));
        }
        for graph in &project_graphs {
            work.push((
                graph.key.clone(),
                MaintenanceStoreWork::Graph {
                    database_path: graph.database_path.clone(),
                    data_root: graph.data_root.clone(),
                },
            ));
        }
        for (project_id, store) in registered_projects {
            work.push((
                format!("r:{project_id}"),
                MaintenanceStoreWork::Registered { project_id, store },
            ));
        }
        work.sort_by(|left, right| left.0.cmp(&right.0));
        let keys = work.iter().map(|(key, _)| key.clone()).collect::<Vec<_>>();
        {
            let mut continuations = self.store_continuations.lock().await;
            if registry_listed {
                continuations.retain_stores(&keys);
            }
            continuations.seed_stores(&keys);
        }
        if registry_listed {
            self.writer_jobs.retain(
                &work
                    .iter()
                    .filter_map(|(key, unit)| match unit.writer_scope() {
                        WriterScope::StoreMaintenance { data_root } => {
                            Some((key.clone(), data_root))
                        }
                        WriterScope::Daemon | WriterScope::Store { .. } => None,
                    })
                    .collect(),
            );
        }
        let after = self.store_cursor.lock().await.clone();
        let (window, _) =
            select_store_window(&keys, after.as_deref(), MAINTENANCE_STORE_PAGE_LIMIT);
        let mut sampled_telemetry_paths =
            BTreeSet::from([profile_database.db_path().to_path_buf()]);
        sampled_telemetry_paths.extend(
            window
                .iter()
                .filter_map(|index| work[*index].1.database_path().map(Path::to_path_buf)),
        );
        let maintenance_observations = administration.store_telemetry_sampling();
        if continuation.is_none() {
            maintenance_observations.begin_graph_staging_release_journey();
        }
        let active_maintenance_projects = project_graphs
            .iter()
            .map(|graph| graph.project_root.clone())
            .collect::<BTreeSet<_>>();
        // Text-artifact progress belongs to registered project data roots,
        // not only mounted graphs. Mounted-only pruning replays a preserved
        // directory prefix forever for an unmounted registered scope.
        if registry_listed {
            let mut scan_data_roots = project_graphs
                .iter()
                .map(|graph| graph.data_root.clone())
                .collect::<BTreeSet<_>>();
            scan_data_roots.extend(work.iter().filter_map(|(_, unit)| match unit {
                MaintenanceStoreWork::Registered { store, .. } => Some(store.data_root.clone()),
                MaintenanceStoreWork::Session(_) | MaintenanceStoreWork::Graph { .. } => None,
            }));
            maintenance_observations.retain_text_artifact_scan_projects(&scan_data_roots);
        }
        maintenance_observations.retain_project_maintenance_state(&active_maintenance_projects);
        // A capacity retirement releasing stores skips this pass: sampling
        // leases every sampled store until it ends.
        let telemetry_sampling = if optional
            && continuation.is_none()
            && let Ok(_clients) = administration.maintenance_store_clients().try_lock()
        {
            maintenance_observations
                .advance_registered(
                    &active_telemetry_paths,
                    &sampled_telemetry_paths,
                    &self.cancellation,
                )
                .await
        } else {
            StoreTelemetrySamplingOutcome::default()
        };
        if optional
            && continuation.is_none()
            && let Some(registry) = administration.mounted_session_runtime_registry().await
        {
            record_lost_store_files(&maintenance_observations, &registry);
        }

        // Bounded, round-robin slice of mounted stores. Writer admission is
        // per unit so one busy store defers only itself, and the cursor
        // advances past attempted units even on cancellation. A continuation
        // advances bounded session retention and code-generation retention
        // over the same bounded store window rather than pinning one project.
        // CPU capacity belongs to actual work, never a queued acquisition.
        drop(tick_cpu);
        let mut attempted = 0usize;
        let mut deferred = 0u64;
        let mut outcome = policy_outcome;
        for &index in &window {
            if self.cancellation.is_cancelled() {
                outcome = MaintenanceTickOutcome::Retry;
                break;
            }
            let scope = work[index].1.writer_scope();
            let job_admin = administration.clone();
            let job_cancellation = self.cancellation.clone();
            let job_cpu = Arc::clone(background_cpu);
            let job_schedulers = code_index_schedulers.clone();
            let job_retention = retention.clone();
            let job_observations = maintenance_observations.clone();
            let job_continuations = Arc::clone(&self.store_continuations);
            let job_key = keys[index].clone();
            let job_unit = work[index].1.clone();
            let admitted = admit_retention_writer(
                administration,
                &self.cancellation,
                scope,
                &self.writer_jobs,
                &keys[index],
                move || async move {
                    let administration = &job_admin;
                    let cancellation = &job_cancellation;
                    let code_index_schedulers = &job_schedulers;
                    let retention = &job_retention;
                    let maintenance_observations = job_observations;
                    let Some(_background_cpu) = job_cpu.try_acquire() else {
                        return MaintenanceTickOutcome::Retry;
                    };
                    let Ok(_clients) = administration.maintenance_store_clients().try_lock() else {
                        return MaintenanceTickOutcome::Retry;
                    };
                    let (key, unit) = (&job_key, &job_unit);
                    let store_continuation = job_continuations
                        .lock()
                        .await
                        .store_continuation(key, continuation);
                    let unit_outcome = match unit {
                        MaintenanceStoreWork::Session(database_path) => {
                            let Some(database) = administration
                                .mounted_registered_session_databases()
                                .await
                                .into_iter()
                                .find(|database| database.db_path() == database_path)
                            else {
                                return MaintenanceTickOutcome::Complete;
                            };
                            if !optional {
                                run_registered_terminal_housekeeping(&database).await
                            } else if store_continuation.is_some() {
                                run_registered_storage_continuation(&database, retention).await
                            } else {
                                run_registered_store_retention(&database, retention).await
                            }
                        }
                        MaintenanceStoreWork::Graph {
                            database_path,
                            data_root,
                        } => {
                            let Some(graph) = administration
                                .mounted_project_graphs()
                                .await
                                .into_iter()
                                .find(|graph| graph_work_key(graph) == *key)
                            else {
                                return MaintenanceTickOutcome::Complete;
                            };
                            // Revalidate the exact store under writer admission:
                            // the old gate cannot authorize a replacement.
                            if graph.db().database_path() != database_path
                                || graph.store_layout().data_root != *data_root
                            {
                                return MaintenanceTickOutcome::Retry;
                            }
                            run_project_generation_maintenance(
                                &project_store_maintenance_lease(&graph),
                                code_index_schedulers,
                                &maintenance_observations,
                                cancellation,
                                retention.compaction.as_ref(),
                                store_continuation,
                            )
                            .await
                        }
                        MaintenanceStoreWork::Registered { project_id, store } => {
                            let profile_database = match administration
                                .registered_profile_database()
                                .await
                            {
                                Ok(database) => database,
                                Err(error) => {
                                    tracing::error!(event = "retention_registry_unavailable", %error);
                                    return MaintenanceTickOutcome::Retry;
                                }
                            };
                            match profile_database.code_project_exists(project_id).await {
                                Ok(true) => {}
                                Ok(false) => return MaintenanceTickOutcome::Complete,
                                Err(error) => {
                                    tracing::error!(event = "retention_registry_unavailable", %error);
                                    return MaintenanceTickOutcome::Retry;
                                }
                            }
                            let mounted_store_roots = administration.mounted_project_graphs().await
                                .iter().map(|graph| code_index_store_root(&graph.store_layout().data_root, graph.project_root()))
                                .collect();
                            run_registered_project_generation_maintenance(
                                store,
                                &mounted_store_roots,
                                code_index_schedulers,
                                &profile_database,
                                &maintenance_observations,
                                cancellation,
                            )
                            .await
                        }
                    };
                    // A policy refusal disables session LCM before this job
                    // starts. Independent work may succeed, but it cannot
                    // discharge that store's still-unauthorized full pass.
                    if store_continuation.is_none()
                        && (!matches!(unit, MaintenanceStoreWork::Session(_))
                            || policy_outcome.succeeded())
                    {
                        job_continuations
                            .lock()
                            .await
                            .record_full_pass(key, unit_outcome);
                    }
                    unit_outcome
                },
            )
            .await;
            attempted = attempted.saturating_add(1);
            match admitted {
                Some(unit_outcome) => {
                    self.store_continuations
                        .lock()
                        .await
                        .record(&keys[index], unit_outcome);
                    outcome = outcome.combine(unit_outcome);
                }
                None => {
                    self.store_continuations
                        .lock()
                        .await
                        .record(&keys[index], MaintenanceTickOutcome::Retry);
                    deferred = deferred.saturating_add(1);
                    outcome = MaintenanceTickOutcome::Retry;
                }
            }
            if self.cancellation.is_cancelled() {
                outcome = MaintenanceTickOutcome::Retry;
                break;
            }
        }
        *self.store_cursor.lock().await =
            cursor_after_attempted_units(&keys, &window, attempted, after.as_deref());
        outcome = self.store_continuations.lock().await.combine(outcome);
        if !registry_listed {
            outcome = MaintenanceTickOutcome::Retry;
        }
        if !optional {
            if outcome.is_complete() {
                self.store_continuations.lock().await.finish_journey();
            }
            return outcome;
        }

        let Some(_background_cpu) = background_cpu.try_acquire() else {
            return outcome.combine(MaintenanceTickOutcome::Retry);
        };

        // Profile-wide maintenance is intentionally excluded from a bounded
        // continuation: only the owning phase is eligible for the short
        // cadence.
        if continuation.is_none() && !self.cancellation.is_cancelled() {
            match administration
                .try_with_writer(|| async {
                    run_profile_observability_retention(profile_database).await
                })
                .await
            {
                Some(true) => {}
                Some(false) => outcome = MaintenanceTickOutcome::Retry,
                None => {
                    deferred = deferred.saturating_add(1);
                    outcome = MaintenanceTickOutcome::Retry;
                }
            }
        }

        if continuation.is_none()
            && !self.cancellation.is_cancelled()
            && let Some(compaction) = &retention.compaction
        {
            match administration
                .try_with_writer(|| async {
                    let compacted =
                        tracedecay_maintenance::retention::live_compaction::compact_registered_store(
                            profile_database,
                            compaction,
                        )
                        .await;
                    record_live_compaction_outcome("global.db", compacted)
                })
                .await
            {
                Some(true) => {}
                Some(false) => outcome = MaintenanceTickOutcome::Retry,
                None => {
                    deferred = deferred.saturating_add(1);
                    outcome = MaintenanceTickOutcome::Retry;
                }
            }
        }
        if continuation.is_none() && !self.cancellation.is_cancelled() {
            let mut owner_roots = tracedecay_maintenance::store_maintenance::scheduler_owner_roots(
                code_index_schedulers,
            )
            .await;
            owner_roots.extend(
                project_graphs
                    .iter()
                    .map(|graph| graph.project_root.clone()),
            );
            match administration
                .try_with_writer(|| {
                    tracedecay_maintenance::retention::cold_store::run_cold_store_page(
                        profile_root,
                        profile_database,
                        retention.orphan_store_gc_days,
                        &owner_roots,
                        &self.cancellation,
                    )
                })
                .await
            {
                Some(Ok(page)) => {
                    let mut metrics = self.metrics.lock().await;
                    metrics.processed_stores = metrics
                        .processed_stores
                        .saturating_add(page.processed_stores);
                    metrics.unavailable_stores = page.unavailable_stores;
                    metrics.reclaimed_bytes =
                        metrics.reclaimed_bytes.saturating_add(page.reclaimed_bytes);
                    metrics.last_outcome = Some(page.outcome.into());
                    if !page.outcome.was_processed() {
                        outcome = MaintenanceTickOutcome::Retry;
                    }
                }
                Some(Err(_)) => outcome = MaintenanceTickOutcome::Retry,
                None => {
                    deferred = deferred.saturating_add(1);
                    outcome = MaintenanceTickOutcome::Retry;
                }
            }
        }

        // Branch-store GC: the watcher owns no store authorities, while this
        // owner already holds the administration coordinator. Daily cadence,
        // retry-eligible, the stamp advances only when every mounted project's
        // pass succeeded.
        if continuation.is_none() && !self.cancellation.is_cancelled() {
            let gc_due = self
                .last_branch_gc
                .lock()
                .await
                .is_none_or(|at| at.elapsed() >= BRANCH_STORE_GC_PERIOD);
            if gc_due {
                let mut gc_succeeded = true;
                for graph in &project_graphs {
                    if self.cancellation.is_cancelled() {
                        gc_succeeded = false;
                        break;
                    }
                    gc_succeeded &= super::store_maintenance::run_gc(
                        administration,
                        code_index_schedulers,
                        branch_gc.branch_gc_days,
                        &graph.project_root,
                        &graph.data_root,
                    )
                    .await;
                }
                if gc_succeeded {
                    *self.last_branch_gc.lock().await = Some(Instant::now());
                } else {
                    outcome = MaintenanceTickOutcome::Retry;
                }
            }
        }

        if outcome.is_complete() {
            self.store_continuations.lock().await.finish_journey();
            maintenance_observations.finish_registered_scope_retention_journey();
        }
        let mut metrics = self.metrics.lock().await;
        metrics.ticks = metrics.ticks.saturating_add(1);
        metrics.deferred_stores = metrics.deferred_stores.saturating_add(deferred);
        if deferred > 0 {
            metrics.last_outcome = Some(MaintenanceStoreOutcomeV1::Busy);
        } else if self.cancellation.is_cancelled() {
            metrics.last_outcome = Some(MaintenanceStoreOutcomeV1::Cancelled);
        }
        let tick_fields = [
            ("succeeded", outcome.succeeded().to_string()),
            ("outcome", outcome.label().to_owned()),
            ("processed_stores", metrics.processed_stores.to_string()),
            // The lifetime total reads like a queue depth on a live tail
            // (a busy writer makes it "climb every tick"); the per-tick
            // count is the actual deferral pressure of this tick.
            ("deferred_stores_tick", deferred.to_string()),
            ("deferred_stores", metrics.deferred_stores.to_string()),
            ("unavailable_stores", metrics.unavailable_stores.to_string()),
            ("reclaimed_bytes", metrics.reclaimed_bytes.to_string()),
            ("telemetry_samples", telemetry_sampling.observed.to_string()),
            (
                "telemetry_unavailable",
                telemetry_sampling.unavailable.to_string(),
            ),
        ];
        if administration
            .store_telemetry_sampling()
            .admit_retention_tick_log(outcome)
        {
            log_daemon_event("retention_maintenance_tick", &tick_fields);
        }
        outcome
    }
}

/// Samples this process's resident set and feeds its admission bytes to the
/// resident-memory admission authority.
///
/// A 20G RSS overrun past the admission limit was visible only to `ps` during
/// a 2026-08 incident; the dedicated sampler closes that gap on a short
/// cadence. Publishing the sample to
/// [`process_resident_memory_pressure_v1`](tracedecay_process_resources::resident_memory::process_resident_memory_pressure_v1)
/// closes the loop: admission stops trusting its reservation model once the
/// measurement says the process is over budget. Admission and the over-budget
/// log use the pressure state, which also counts cgroup committed bytes.
///
/// The kernel sample is Linux `/proc`, Windows `GetProcessMemoryInfo`, or
/// macOS `TASK_VM_INFO`. A host that cannot observe RSS returns `None` and
/// this function stays quiet rather than publishing zero.
fn sample_process_resident_memory(log: &std::sync::Mutex<ResidentMemoryLogStateV1>) {
    use tracedecay_process_resources::resident_memory::ResidentMemoryPressureStateV1;

    let pressure =
        tracedecay_process_resources::resident_memory::process_resident_memory_pressure_v1();
    let Some((_, state)) = pressure.sample_and_publish() else {
        return;
    };
    let over_budget = matches!(state, ResidentMemoryPressureStateV1::OverBudget { .. });
    let transition = {
        let mut log = log
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        log.observe(over_budget)
    };
    match (transition, state) {
        (
            Some(ResidentMemoryLogTransitionV1::EnteredOverBudget),
            ResidentMemoryPressureStateV1::OverBudget {
                observed_bytes,
                limit_bytes,
                high_watermark_bytes,
                ..
            },
        ) => {
            tracing::warn!(
                event = "daemon_resident_memory_over_budget",
                observed_bytes,
                limit_bytes,
                high_watermark_bytes,
                "measured process RSS reached the admission high watermark; refusing new growth and releasing reclaimable retained state"
            );
        }
        (
            Some(ResidentMemoryLogTransitionV1::ReturnedToNominal),
            ResidentMemoryPressureStateV1::Nominal { observed_bytes, .. },
        ) => {
            tracing::info!(
                event = "daemon_resident_memory_nominal",
                observed_bytes,
                low_watermark_bytes = pressure.low_watermark_bytes(),
                "measured process RSS fell back under the admission low watermark"
            );
        }
        _ => {}
    }
}

/// Scope end and memory stalls both free retained owners: a worktree idle
/// past its window gives its state back, and kernel-reported stalls above
/// [`RESIDENT_MEMORY_PSI_SOME_AVG10_SHED_PERCENT_V1`] shed one tier even
/// while RSS sits under the watermark.
///
/// [`RESIDENT_MEMORY_PSI_SOME_AVG10_SHED_PERCENT_V1`]: tracedecay_process_resources::resident_memory::RESIDENT_MEMORY_PSI_SOME_AVG10_SHED_PERCENT_V1
/// Release idle owners, and shed a tier under memory stall; whether any owner
/// was released.
fn sweep_resident_owners() -> bool {
    use tracedecay_process_resources::resident_memory::{
        RESIDENT_MEMORY_PSI_SOME_AVG10_SHED_PERCENT_V1, log_resident_owner_release_v1,
        process_resident_owners_v1, sampled_memory_pressure_some_avg10_v1,
    };
    let owners = process_resident_owners_v1();
    let now = std::time::Instant::now();
    let mut released = owners.release_idle(now);
    if sampled_memory_pressure_some_avg10_v1()
        .is_some_and(|stalled| stalled >= RESIDENT_MEMORY_PSI_SOME_AVG10_SHED_PERCENT_V1)
    {
        released.extend(owners.shed_one_tier(now));
    }
    for release in &released {
        log_resident_owner_release_v1(release);
    }
    !released.is_empty()
}

type ResidentMemorySampleV1 = Arc<dyn Fn() + Send + Sync + 'static>;

async fn run_resident_memory_sampler_loop(
    cancellation: &tracedecay_runtime_core::cancellation::CancellationToken,
    interval: Duration,
    sample: ResidentMemorySampleV1,
) {
    loop {
        tokio::select! {
            () = cancellation.cancelled() => return,
            slept = native_runtime::sleep_until(Instant::now() + interval) => {
                if let Err(error) = slept {
                    // Without a timer every park would return at once and spin.
                    tracing::error!(event = "resident_memory_sampler_timer_unavailable", %error);
                    return;
                }
            }
        }
        if cancellation.is_cancelled() {
            return;
        }
        let sample = Arc::clone(&sample);
        // Reclaimers run inside the publish and an allocator trim over a
        // multi-gigabyte heap takes real time; keep it off the runtime. A
        // shutdown stops awaiting that blocking pass but cannot unsafely
        // interrupt allocator maintenance already running on its worker.
        let sampled = native_runtime::spawn_blocking(move || sample());
        tokio::select! {
            () = cancellation.cancelled() => return,
            result = sampled => {
                if result.is_err() {
                    return;
                }
            }
        }
    }
}

/// Cadence of the measured-RSS sampler. Reading `/proc/self/status` is
/// microseconds; a cold index of a few thousand files climbs from nothing to
/// the admission watermark in about two minutes, so thirty seconds bounds
/// how long freed-but-retained pages can count against admission.
const RESIDENT_MEMORY_SAMPLE_INTERVAL_V1: Duration = Duration::from_secs(30);

/// Whether the last resident-memory sample was logged as over budget.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct ResidentMemoryLogStateV1 {
    over_budget: bool,
}

/// A change in the logged resident-memory verdict.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ResidentMemoryLogTransitionV1 {
    EnteredOverBudget,
    ReturnedToNominal,
}

impl ResidentMemoryLogStateV1 {
    /// Record one verdict and return the transition it made, if any: a
    /// sustained state is logged once, when it starts and when it ends.
    fn observe(&mut self, over_budget: bool) -> Option<ResidentMemoryLogTransitionV1> {
        let transition = match (self.over_budget, over_budget) {
            (false, true) => Some(ResidentMemoryLogTransitionV1::EnteredOverBudget),
            (true, false) => Some(ResidentMemoryLogTransitionV1::ReturnedToNominal),
            _ => None,
        };
        self.over_budget = over_budget;
        transition
    }
}

/// Whether an operator-controlled age, deletion or compaction policy is on.
/// Soft budgets are Doctor findings and never count. When this is false the
/// daemon still runs the fixed terminal-delivery pass, but none of the full
/// tick's optional work.
pub(super) fn optional_retention_enabled(
    retention: &tracedecay_configuration::RetentionConfig,
) -> bool {
    retention.session_lcm.enabled
        || retention.observation.enabled
        || retention.orphan_store_gc_days.is_some()
        || retention.compaction.is_some()
}

#[cfg(test)]
mod tests {
    use std::future::{Future, poll_fn};
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Condvar, Mutex as StdMutex};
    use std::task::Poll;
    use std::time::Duration;

    use tokio::sync::Notify;

    use super::{MaintenanceCoordinator, NativeTask, run_resident_memory_sampler_loop};
    use crate::daemon::branch_admin::{StoreAdministration, StoreWriterClass, WriterScope};
    #[cfg(unix)]
    use tracedecay_code_index_retention::code_index_generations::fixture::write_generation_store_fixture;
    #[cfg(unix)]
    use tracedecay_code_index_retention::code_index_generations::{
        CodeGenerationGraphReplayReleaseV1, code_generation_graph_replay_release_page,
    };
    #[cfg(unix)]
    use tracedecay_maintenance::telemetry::GraphStagingReleaseProgressV1;
    use tracedecay_maintenance::telemetry::StoreTelemetrySamplingRegistry;
    use tracedecay_maintenance::tick::{MaintenanceContinuation, MaintenanceTickOutcome};
    use tracedecay_runtime_core::cancellation::CancellationToken;
    use tracedecay_runtime_core::native_runtime;

    #[cfg(unix)]
    async fn mount_staging_project(
        administration: &StoreAdministration,
        handshake: &tracedecay_daemon_protocol::DaemonHandshake,
    ) -> Arc<crate::mcp::McpServer> {
        // Open through the registered daemon authority, then use the existing
        // direct server fixture so background indexing cannot replace the
        // retention fixture's active generation or create extra projections.
        let graph = crate::daemon::project_open_handshake::open_project_for_handshake(
            handshake.project_path.as_deref().expect("project root"),
            handshake,
            administration,
            &CancellationToken::new(),
        )
        .await
        .expect("open registered project graph");
        let key = crate::daemon::project_open_admission::ProjectServerKey::from_open_project(
            &graph, handshake,
        )
        .expect("registered project key");
        let context = crate::mcp::server::McpServerConstructionContext::direct(graph, None)
            .with_startup_catch_up_enabled(false);
        let server = crate::mcp::McpServer::new_with_context(context).await;
        administration
            .project_servers()
            .lock()
            .await
            .insert(key, Arc::clone(&server));
        server
    }

    #[cfg(unix)]
    async fn record_finalized_projection_tombstone(
        database: &tracedecay_runtime_core::db::Database,
        sequence: i64,
        projection: &str,
    ) {
        // Finalized tombstones remain in the real projection inventory after
        // their payloads are gone. They exercise scheduling independently of
        // sealed-byte reclamation and the code-generation release queue.
        let shard = serde_json::to_string(&database.registered_binding().shard_id)
            .expect("serialize shard identity");
        let digest = format!("sha256:{}", "0".repeat(64));
        database
            .execute_write(
                "record finalized projection retirement",
                "INSERT INTO graph_publication_replay_tombstones_v1
                 (replay_sequence, shard_id, namespace, projection, generation,
                  idempotency_key, input_digest, dependency_generation_closure_digest,
                  direct_dependency_bytes, expected_recovered_digest,
                  canonical_replay_source_digest)
                 VALUES (?1, ?2, 'project', ?3, 'generation.retired',
                         'publication.retired', ?4, ?4, 2, ?4, ?4)",
                (sequence, shard.as_str(), projection, digest.as_str()),
            )
            .await
            .expect("durable projection tombstone");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn staggered_staging_sweeps_finish_and_reopen_on_the_next_full_tick() {
        let temporary = tempfile::tempdir().expect("fixture root");
        let root = temporary
            .path()
            .canonicalize()
            .expect("canonical fixture root");
        let profile_root = root.join("profile");
        let project_a = root.join("project-a");
        let project_b = root.join("project-b");
        let client_identity = tracedecay_daemon_protocol::DaemonClientIdentity {
            global_db_path: profile_root.join("global.db"),
            profile_root: profile_root.clone(),
        };
        for project in [&project_a, &project_b] {
            std::fs::create_dir_all(project).expect("project root");
            crate::test_support::git::git(project, &["init", "--quiet", "--initial-branch=main"]);
            crate::daemon::tests::initialize_test_project(project, &client_identity).await;
        }
        let _scope = crate::daemon::tests::enter_test_daemon_database_scope(
            &profile_root,
            "staggered staging traversal",
        );
        let engine = crate::daemon::tests::test_daemon_engine_for_profile(&profile_root);
        let administration = &engine.store_administration;
        let profile_database = administration
            .registered_profile_database()
            .await
            .expect("profile database");
        let server_a = mount_staging_project(
            administration,
            &tracedecay_daemon_protocol::DaemonHandshake {
                project_path: Some(project_a.clone()),
                client_identity: client_identity.clone(),
                ..crate::daemon::tests::test_handshake_defaults()
            },
        )
        .await;
        let graph_a = server_a.cg_snapshot().await;
        let store_a =
            super::code_index_store_root(&graph_a.store_layout().data_root, graph_a.project_root());
        write_generation_store_fixture(&store_a, 1);
        record_finalized_projection_tombstone(graph_a.db(), 1, "projection.a1").await;
        assert_eq!(
            code_generation_graph_replay_release_page(&store_a, None)
                .expect("A release queue")
                .releases,
            [] as [CodeGenerationGraphReplayReleaseV1; 0],
        );

        let coordinator = MaintenanceCoordinator {
            background_cpu: Some(Arc::new(
                tracedecay_process_resources::background_cpu::ProcessBackgroundCpuV1::new(
                    std::num::NonZeroUsize::MIN,
                ),
            )),
            ..MaintenanceCoordinator::default()
        };
        let mut retention = tracedecay_configuration::RetentionConfig::default();
        retention.session_lcm.enabled = false;
        retention.observation.enabled = true;
        retention.compaction = None;
        retention.orphan_store_gc_days = None;
        let branch_gc = super::BranchStoreGcCadenceV1 { branch_gc_days: 30 };
        let observations = administration.store_telemetry_sampling();
        let tick = |continuation| {
            coordinator.run_tick(
                &profile_root,
                &profile_database,
                administration,
                &engine.invocation.code_index_schedulers,
                &retention,
                branch_gc,
                continuation,
                MaintenanceTickOutcome::Complete,
            )
        };
        let first = tick(None).await;
        assert_eq!(
            first,
            MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention)
        );
        let GraphStagingReleaseProgressV1::Pending(Some(cursor)) =
            observations.graph_staging_release_progress(graph_a.project_root())
        else {
            panic!("A must retain its first projection cursor");
        };
        assert_eq!(cursor.projection.as_str(), "projection.a1");

        // B joins one tick later. With one projection in A and three in B,
        // restarting completed sweeps makes their empty pages alternate forever.
        let server_b = mount_staging_project(
            administration,
            &tracedecay_daemon_protocol::DaemonHandshake {
                project_path: Some(project_b.clone()),
                client_identity,
                ..crate::daemon::tests::test_handshake_defaults()
            },
        )
        .await;
        let graph_b = server_b.cg_snapshot().await;
        let store_b =
            super::code_index_store_root(&graph_b.store_layout().data_root, graph_b.project_root());
        write_generation_store_fixture(&store_b, 1);
        let b_projections = ["projection.b1", "projection.b2", "projection.b3"];
        for (index, projection) in b_projections.iter().enumerate() {
            record_finalized_projection_tombstone(
                graph_b.db(),
                i64::try_from(index + 1).unwrap(),
                projection,
            )
            .await;
        }
        assert_eq!(
            code_generation_graph_replay_release_page(&store_b, None)
                .expect("B release queue")
                .releases,
            [] as [CodeGenerationGraphReplayReleaseV1; 0],
        );
        let handles = profile_root.join(super::RESPONSE_HANDLES_DIRECTORY);
        std::fs::create_dir_all(&handles).expect("retired profile handle cache");
        std::fs::write(handles.join("rh_000000000000000000000000.json"), b"{}")
            .expect("retired profile handle record");
        for projection in b_projections {
            assert_eq!(
                tick(Some(MaintenanceContinuation::StoreRetention)).await,
                MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention)
            );
            assert_eq!(
                observations.graph_staging_release_progress(graph_a.project_root()),
                GraphStagingReleaseProgressV1::Complete,
                "A must stay exhausted while B finishes its traversal"
            );
            let GraphStagingReleaseProgressV1::Pending(Some(cursor)) =
                observations.graph_staging_release_progress(graph_b.project_root())
            else {
                panic!("B must retain its projection cursor");
            };
            assert_eq!(
                cursor.projection.as_str(),
                projection,
                "each tick visits exactly one B projection"
            );
            assert!(
                handles.exists(),
                "continuations defer the independent profile sweep"
            );
        }
        let exhausted = tick(Some(MaintenanceContinuation::StoreRetention)).await;
        assert_eq!(
            exhausted,
            MaintenanceTickOutcome::Complete,
            "the global journey must leave continuation mode"
        );
        assert_eq!(
            observations.graph_staging_release_progress(graph_b.project_root()),
            GraphStagingReleaseProgressV1::Complete
        );

        record_finalized_projection_tombstone(graph_a.db(), 2, "projection.a2").await;
        let next = tick(exhausted.continuation()).await;
        assert_eq!(
            next,
            MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention),
            "a fresh full tick reopens exhausted traversals"
        );
        assert!(
            !handles.exists(),
            "the next full tick resumes profile cleanup"
        );
        let next = tick(next.continuation()).await;
        assert_eq!(
            next,
            MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention)
        );
        let GraphStagingReleaseProgressV1::Pending(Some(cursor)) =
            observations.graph_staging_release_progress(graph_a.project_root())
        else {
            panic!("new projection must be visited in the next journey");
        };
        assert_eq!(cursor.projection.as_str(), "projection.a2");
        for expected in [
            MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention),
            MaintenanceTickOutcome::Complete,
        ] {
            assert_eq!(
                tick(Some(MaintenanceContinuation::StoreRetention)).await,
                expected
            );
        }
        coordinator.shutdown().await;
        drop((graph_a, graph_b, server_a, server_b, profile_database));
        let shutdown = engine.shutdown_all().await;
        assert!(
            shutdown.project_servers.is_clean(),
            "project servers must close cleanly: {shutdown:?}"
        );
        assert!(
            shutdown.background.unfinished().is_empty(),
            "store runtimes must close cleanly: {shutdown:?}"
        );
    }

    #[test]
    fn profile_session_policy_changes_take_effect_after_owner_restart() {
        native_runtime::block_on(async {
            use tracedecay_domain::configuration::{
                ConfigurationGrantId, ConfigurationGrantReceiptId, ConfigurationIdempotencyKey,
                ConfigurationLayerIdV1, ConfigurationMutationEffectV1,
                ConfigurationMutationGrantReceiptV1, ConfigurationMutationOperationV1,
                ConfigurationMutationSinkV1, ConfigurationValueV1, SettingKey,
                USER_SESSION_RETENTION_DAYS_SETTING_KEY,
            };
            use tracedecay_domain::{AccessPolicyDigest, ActorId, UtcMicros};
            use tracedecay_global_db::configuration::ProfileConfigurationStore;
            use tracedecay_global_db::configuration::contracts::{
                ConfigurationMutationAuthority, DirectConfigurationMutation,
            };

            let temporary = tempfile::tempdir().expect("profile root");
            let administration =
                crate::daemon::tests::test_store_administration_for_profile(temporary.path());
            let base = tracedecay_configuration::RetentionConfig::default();
            let running = std::sync::OnceLock::new();
            let initial = super::configured_profile_retention(&administration, &base, &running)
                .await
                .expect("canonical initial policy");
            assert_eq!(initial.session_lcm.drop_after_days, Some(180));

            let database = administration
                .registered_profile_session_database()
                .await
                .expect("profile sessions");
            let profile_id = administration
                .profile_identity()
                .unwrap()
                .profile_id()
                .clone();
            let store = ProfileConfigurationStore::new_registered(&database, &profile_id).unwrap();
            let before = store.read().await.unwrap();
            let mutation = DirectConfigurationMutation::Set {
                layer: ConfigurationLayerIdV1::UserProfile { profile_id },
                key: SettingKey::new(USER_SESSION_RETENTION_DAYS_SETTING_KEY).unwrap(),
                value: Box::new(ConfigurationValueV1::Unsigned(7)),
            };
            let authority = ConfigurationMutationAuthority {
                receipt: ConfigurationMutationGrantReceiptV1::issue(
                    ConfigurationGrantReceiptId::new("configuration.grant-receipt.retention")
                        .unwrap(),
                    ConfigurationGrantId::new("configuration.grant.retention").unwrap(),
                    ActorId::new("actor.retention-test").unwrap(),
                    ConfigurationMutationOperationV1::DirectMutation,
                    mutation.target_scope_digest().unwrap(),
                    before.revision_id.clone(),
                    1,
                    AccessPolicyDigest::new(format!("sha256:{}", "a".repeat(64))).unwrap(),
                    ConfigurationMutationSinkV1::ConfigurationStore,
                    ConfigurationMutationEffectV1::CommitConfigurationRevision,
                    Some(
                        ConfigurationIdempotencyKey::new("configuration.idempotency.retention")
                            .unwrap(),
                    ),
                    UtcMicros(1),
                    UtcMicros(100),
                )
                .unwrap(),
            };
            store
                .commit_direct(&authority, &mutation, &before.revision_id)
                .await
                .expect("persist updated policy");
            let continued = super::configured_profile_retention(&administration, &base, &running)
                .await
                .unwrap();
            assert_eq!(continued.session_lcm, initial.session_lcm);
            let restarted = super::configured_profile_retention(
                &administration,
                &base,
                &std::sync::OnceLock::new(),
            )
            .await
            .unwrap();
            assert_eq!(restarted.session_lcm.drop_after_days, Some(7));
            let mut disabled_owner = base;
            disabled_owner.session_lcm.enabled = false;
            assert!(
                !super::configured_profile_retention(&administration, &disabled_owner, &running)
                    .await
                    .unwrap()
                    .session_lcm
                    .enabled,
                "a cached profile policy cannot enable a disabled maintenance owner"
            );
        })
        .expect("native runtime");
    }

    #[test]
    fn terminal_storage_failure_is_retry_and_rolls_back_progress() {
        native_runtime::block_on(async {
            let harness = tracedecay_global_db::tests::harness::RegisteredGlobalDbHarness::open(
                "terminal-rollback",
            )
            .await;
            harness
                .registered
                .append_github_stack_signal(
                    tracedecay_global_db::GitHubStackSignalRecordV1 {
                        project_id: "project.rollback".to_owned(),
                        signal_id: "signal.rollback".to_owned(),
                        scope_digest: "scope".to_owned(),
                        repository_id: "repo".to_owned(),
                        watermark_id: "watermark".to_owned(),
                        observed_at_micros: 100,
                        signal_json: "{}".to_owned(),
                    },
                    vec!["actor.rollback".to_owned()],
                )
                .await
                .expect("terminal signal");
            harness
                .registered
                .acknowledge_github_stack_host_delivery(
                    "project.rollback",
                    "signal.rollback",
                    "actor.rollback",
                )
                .await
                .expect("settled");
            harness
                .registered
                .writer_connection()
                .unwrap()
                .execute_batch(
                    "CREATE TRIGGER refuse_terminal_delete
                 BEFORE DELETE ON github_stack_delivery_recipients
                 BEGIN SELECT RAISE(ABORT, 'retirement refused'); END;",
                )
                .await
                .unwrap();
            assert_eq!(
                super::run_registered_terminal_housekeeping(&harness.registered).await,
                MaintenanceTickOutcome::Retry
            );
            assert!(
                harness
                    .registered
                    .github_stack_signal("project.rollback", "signal.rollback")
                    .await
                    .unwrap()
                    .is_some(),
                "payload update rolled back with the failed recipient deletion"
            );
            let mut rows = harness
                .registered
                .read_connection()
                .query(
                    "SELECT COUNT(*) FROM github_stack_delivery_retirement_frontier",
                    (),
                )
                .await
                .unwrap();
            assert_eq!(
                rows.next().await.unwrap().unwrap().get::<i64>(0).unwrap(),
                0
            );
            drop(rows);
            harness
                .registered
                .writer_connection()
                .unwrap()
                .execute_batch("DROP TRIGGER refuse_terminal_delete")
                .await
                .unwrap();
            assert_eq!(
                super::run_registered_terminal_housekeeping(&harness.registered).await,
                MaintenanceTickOutcome::Complete
            );
        })
        .expect("native runtime");
    }

    #[test]
    fn admitted_store_retention_reclaims_expired_handles_and_retries_failed_cleanup() {
        native_runtime::block_on(async {
            let harness = tracedecay_global_db::tests::harness::RegisteredGlobalDbHarness::open(
                "response-handle-retention",
            )
            .await;
            let database = &harness.registered;
            let now = tracedecay_runtime_core::tracedecay::current_timestamp();
            database
                .publish_response_handle("expired", 1)
                .await
                .unwrap();
            let fresh = database
                .publish_response_handle("fresh", now)
                .await
                .unwrap();
            database
                .writer_connection()
                .unwrap()
                .execute_batch(
                    "CREATE TRIGGER refuse_handle_cleanup BEFORE DELETE ON response_handles
                     BEGIN SELECT RAISE(ABORT, 'handle cleanup blocked'); END;",
                )
                .await
                .unwrap();
            let config = tracedecay_configuration::RetentionConfig::default();
            assert_eq!(
                super::run_registered_store_retention(database, &config).await,
                MaintenanceTickOutcome::Retry,
                "failed handle cleanup must keep the store eligible for maintenance"
            );
            assert_eq!(
                database
                    .inventory_response_handles()
                    .await
                    .unwrap()
                    .record_count,
                2
            );
            database
                .writer_connection()
                .unwrap()
                .execute_batch("DROP TRIGGER refuse_handle_cleanup")
                .await
                .unwrap();
            assert!(
                super::run_registered_store_retention(database, &config)
                    .await
                    .succeeded()
            );
            assert_eq!(
                database
                    .inventory_response_handles()
                    .await
                    .unwrap()
                    .record_count,
                1
            );
            assert!(matches!(
                database
                    .lookup_response_handle(&fresh.handle, now)
                    .await
                    .unwrap(),
                tracedecay_global_db::ResponseHandleLookup::Found(record)
                    if record.content == "fresh"
            ));
        })
        .expect("native runtime");
    }

    #[test]
    fn terminal_progress_continues_without_repeating_optional_age_work() {
        native_runtime::block_on(async {
            let harness = tracedecay_global_db::tests::harness::RegisteredGlobalDbHarness::open(
                "terminal-age-continuation",
            )
            .await;
            for ordinal in 0..1041 {
                harness
                    .registered
                    .append_github_stack_signal(
                        tracedecay_global_db::GitHubStackSignalRecordV1 {
                            project_id: "project.age-continuation".to_owned(),
                            signal_id: format!("signal.{ordinal:05}"),
                            scope_digest: "scope".to_owned(),
                            repository_id: "repo".to_owned(),
                            watermark_id: "watermark".to_owned(),
                            observed_at_micros: 100 + ordinal,
                            signal_json: "{}".to_owned(),
                        },
                        Vec::new(),
                    )
                    .await
                    .expect("old terminal signal");
            }
            let config = tracedecay_configuration::RetentionConfig::default();
            let first = super::run_registered_store_retention(&harness.registered, &config).await;
            // Insert old optional detail after the first pass. A successful
            // storage continuation must leave it for the next regular age pass.
            harness
                .registered
                .writer_connection()
                .expect("writer")
                .execute_batch(
                    "CREATE TABLE age_pass_audit (runs INTEGER NOT NULL) STRICT;
                 INSERT INTO age_pass_audit VALUES (0);
                 CREATE TRIGGER count_age_work AFTER DELETE ON analytics_events
                 BEGIN UPDATE age_pass_audit SET runs = runs + 1; END;",
                )
                .await
                .expect("audit actual age deletions");
            harness
                .registered
                .append_observability_event(&tracedecay_global_db::AnalyticsEventInsert {
                    provider: "tracedecay-observability".to_owned(),
                    project_id: "scope:age-continuation".to_owned(),
                    session_id: None,
                    timestamp: 0,
                    event_kind: "retrieval.query.completed.v1".to_owned(),
                    hook_name: None,
                    tool_name: None,
                    tool_category: None,
                    skill_name: None,
                    hint_category: None,
                    hint_id: Some("age-continuation:marker".to_owned()),
                    outcome: Some("succeeded".to_owned()),
                    metadata_json: Some(
                        serde_json::json!({"retention_class":"optional_local_detail30d"})
                            .to_string(),
                    ),
                })
                .await
                .expect("expired optional detail after first pass");
            let resumed = if first.continuation().is_some() {
                super::run_registered_storage_continuation(&harness.registered, &config).await
            } else {
                super::run_registered_store_retention(&harness.registered, &config).await
            };
            let mut rows = harness
                .registered
                .read_connection()
                .query("SELECT runs FROM age_pass_audit", ())
                .await
                .expect("age audit");
            assert_eq!(
                rows.next().await.unwrap().unwrap().get::<i64>(0).unwrap(),
                0,
                "successful terminal progress must not replay optional age deletion"
            );
            assert_eq!(
                first,
                MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention)
            );
            assert!(resumed.succeeded());
        })
        .expect("native runtime");
    }

    #[test]
    fn released_store_admits_ordinary_writer_without_another_retention_tick() {
        native_runtime::block_on(async {
            let administration = StoreAdministration::default();
            let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            let holding = administration.clone();
            let writer = NativeTask::spawn(async move {
                holding
                    .with_writer_in(
                        WriterScope::store("/between-ticks", StoreWriterClass::Content),
                        || async {
                            entered_tx.send(()).expect("writer entered");
                            release_rx.await.expect("writer released");
                        },
                    )
                    .await;
            })
            .expect("native writer");
            entered_rx.await.expect("store held");
            let cancellation = CancellationToken::new();
            let reservations = super::RetentionWriterJobs::default();
            let retained = Arc::new(AtomicUsize::new(0));
            let completed = Arc::clone(&retained);
            assert_eq!(
                super::admit_retention_writer(
                    &administration,
                    &cancellation,
                    WriterScope::maintenance("/between-ticks"),
                    &reservations,
                    "retention",
                    move || async move {
                        completed.fetch_add(1, Ordering::SeqCst);
                    },
                )
                .await,
                None
            );
            // Queue a real later writer before releasing the current writer.
            let following = administration.with_writer_in(
                WriterScope::store("/between-ticks", StoreWriterClass::Owner),
                || async { 43_u8 },
            );
            tokio::pin!(following);
            poll_fn(|cx| {
                assert!(following.as_mut().poll(cx).is_pending());
                Poll::Ready(())
            })
            .await;
            release_tx.send(()).expect("release between ticks");
            assert!(matches!(
                writer.wait().await,
                native_runtime::NativeTaskOutcome::Completed(())
            ));
            // No retention helper or tick is polled after release, including
            // when the next tick cannot obtain background CPU admission.
            assert_eq!(
                native_runtime::timeout(Duration::from_secs(2), &mut following)
                    .await
                    .expect("ordinary writer must resume without a retention tick"),
                43
            );
            assert_eq!(
                retained.load(Ordering::SeqCst),
                1,
                "the earlier fair retention turn ran exactly once"
            );
            reservations.shutdown().await;
        })
        .expect("native runtime");
    }

    #[test]
    fn shutdown_joins_queued_retention_that_has_started_between_ticks() {
        native_runtime::block_on(async {
            let administration = StoreAdministration::default();
            let coordinator = MaintenanceCoordinator::default();
            let (holding_tx, holding_rx) = tokio::sync::oneshot::channel();
            let (release_writer, released_writer) = tokio::sync::oneshot::channel();
            let holding = administration.clone();
            let writer = NativeTask::spawn(async move {
                holding
                    .with_writer_in(
                        WriterScope::store("/shutdown-between-ticks", StoreWriterClass::Content),
                        || async {
                            holding_tx.send(()).expect("writer entered");
                            released_writer.await.expect("writer released");
                        },
                    )
                    .await;
            })
            .expect("native writer");
            holding_rx.await.expect("store held");
            let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
            let (release_work, released_work) = tokio::sync::oneshot::channel();
            let finished = Arc::new(AtomicUsize::new(0));
            let completed = Arc::clone(&finished);
            assert_eq!(
                super::admit_retention_writer(
                    &administration,
                    &coordinator.cancellation,
                    WriterScope::maintenance("/shutdown-between-ticks"),
                    &coordinator.writer_jobs,
                    "retention",
                    move || async move {
                        entered_tx.send(()).expect("retention entered");
                        released_work.await.expect("retention released");
                        completed.fetch_add(1, Ordering::SeqCst);
                        MaintenanceTickOutcome::Complete
                    },
                )
                .await,
                None
            );
            release_writer.send(()).expect("release store writer");
            assert!(matches!(
                writer.wait().await,
                native_runtime::NativeTaskOutcome::Completed(())
            ));
            entered_rx.await.expect("queued work starts without a tick");
            let shutdown = coordinator.shutdown();
            tokio::pin!(shutdown);
            poll_fn(|cx| {
                assert!(
                    shutdown.as_mut().poll(cx).is_pending(),
                    "shutdown joins admitted work"
                );
                Poll::Ready(())
            })
            .await;
            assert!(coordinator.cancellation.is_cancelled());
            assert_eq!(finished.load(Ordering::SeqCst), 0);
            assert_eq!(
                administration.try_with_writer(|| async {}).await,
                None,
                "admitted work retains writer admission through shutdown"
            );
            release_work.send(()).expect("finish admitted work");
            native_runtime::timeout(Duration::from_secs(2), &mut shutdown)
                .await
                .expect("cooperative shutdown");
            assert_eq!(finished.load(Ordering::SeqCst), 1);
            assert_eq!(administration.try_with_writer(|| async {}).await, Some(()));
        })
        .expect("native runtime");
    }

    /// Retry ticks submit only one fair job, which owns no daemon read guard
    /// while the target store is busy.
    #[tokio::test]
    async fn retention_runs_one_fair_job_across_retry_ticks() {
        let administration = StoreAdministration::default();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let holding_admin = administration.clone();
        let holder = tokio::spawn(async move {
            holding_admin
                .with_writer_in(
                    WriterScope::store("/retained-store", StoreWriterClass::Content),
                    move || async move {
                        entered_tx.send(()).expect("store writer entered");
                        release_rx.await.expect("store writer released");
                    },
                )
                .await;
        });
        entered_rx.await.expect("writer acquired its store gate");
        let cancellation = CancellationToken::new();
        let reservations = super::RetentionWriterJobs::default();
        for _ in 0..4 {
            assert_eq!(
                super::admit_retention_writer(
                    &administration,
                    &cancellation,
                    WriterScope::maintenance("/retained-store"),
                    &reservations,
                    "retention",
                    || async { 42_u8 },
                )
                .await,
                None,
                "a held store defers only its own maintenance unit"
            );
            assert_eq!(reservations.pending.lock().unwrap().len(), 1);
        }

        assert_eq!(
            super::admit_retention_writer(
                &administration,
                &cancellation,
                WriterScope::maintenance("/retained-store"),
                &reservations,
                "another-branch",
                || async { 45_u8 },
            )
            .await,
            None,
        );
        assert_eq!(
            reservations.pending.lock().unwrap().len(),
            2,
            "distinct work units in one store retain distinct fair queue positions"
        );

        // Keep unrelated writer activity running through retention admission.
        // Same-store readers must wait behind the retained fair acquisitions.
        let competing_admin = administration.clone();
        let writer_entries = Arc::new(AtomicUsize::new(0));
        let entries = Arc::clone(&writer_entries);
        let stop_churn = CancellationToken::new();
        let stop = stop_churn.clone();
        let competitors = tokio::spawn(async move {
            while !stop.is_cancelled() {
                competing_admin
                    .with_writer_in(
                        WriterScope::store("/another-store", StoreWriterClass::Content),
                        || async {
                            entries.fetch_add(1, Ordering::SeqCst);
                            tokio::task::yield_now().await;
                        },
                    )
                    .await;
            }
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while writer_entries.load(Ordering::SeqCst) < 4 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("unrelated writers churn before retention queues");

        let later_writer = administration.with_writer_in(
            WriterScope::store("/retained-store", StoreWriterClass::Owner),
            || async { 43_u8 },
        );
        tokio::pin!(later_writer);
        poll_fn(|cx| {
            assert!(
                later_writer.as_mut().poll(cx).is_pending(),
                "a later store writer must not overtake queued retention"
            );
            Poll::Ready(())
        })
        .await;

        // An independent store must still open while maintenance is queued.
        let independent = administration.with_writer_in(
            WriterScope::store("/independent-store", StoreWriterClass::Owner),
            || async { 44_u8 },
        );
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), independent)
                .await
                .expect("unrelated project open must not stall behind queued maintenance"),
            44
        );
        let before_release = writer_entries.load(Ordering::SeqCst);
        release_tx.send(()).expect("release the original writer");
        holder.await.expect("first writer finishes");
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), &mut later_writer)
                .await
                .expect("later writer resumes after retention"),
            43
        );

        tokio::time::timeout(Duration::from_secs(5), async {
            while reservations
                .pending
                .lock()
                .unwrap()
                .values()
                .any(|job| !job.task.is_finished())
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("both fair jobs settle before their outcomes are observed");
        assert_eq!(
            super::admit_retention_writer(
                &administration,
                &cancellation,
                WriterScope::maintenance("/retained-store"),
                &reservations,
                "retention",
                || async { 42_u8 },
            )
            .await,
            Some(42)
        );
        assert_eq!(
            super::admit_retention_writer(
                &administration,
                &cancellation,
                WriterScope::maintenance("/retained-store"),
                &reservations,
                "another-branch",
                || async { 45_u8 },
            )
            .await,
            Some(45),
            "the first work unit cannot consume another branch's queued acquisition",
        );
        // Keep the churn alive through retention and observe a subsequent
        // acquisition before stopping it: a finite burst is not this proof.
        tokio::time::timeout(Duration::from_secs(5), async {
            while writer_entries.load(Ordering::SeqCst) <= before_release {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("unrelated writers resume after maintenance admission");
        stop_churn.cancel();
        assert!(reservations.pending.lock().unwrap().is_empty());
        competitors.await.expect("unrelated writer churn finishes");
        assert!(writer_entries.load(Ordering::SeqCst) > before_release);
    }

    #[tokio::test]
    async fn cancelled_retention_never_constructs_work_before_admission() {
        let administration = StoreAdministration::default();
        let cancellation = CancellationToken::new();
        cancellation.cancel();
        let constructed = Arc::new(AtomicUsize::new(0));
        let reservations = super::RetentionWriterJobs::default();
        for scope in [WriterScope::maintenance("/held-store"), WriterScope::Daemon] {
            assert_eq!(
                super::admit_retention_writer(
                    &administration,
                    &cancellation,
                    scope,
                    &reservations,
                    "retention",
                    {
                        let constructed = Arc::clone(&constructed);
                        move || {
                            constructed.fetch_add(1, Ordering::SeqCst);
                            std::future::ready(7_u8)
                        }
                    },
                )
                .await,
                None,
                "cancelled retention refuses even an uncontended acquisition"
            );
        }
        assert_eq!(constructed.load(Ordering::SeqCst), 0);
        assert_eq!(
            administration.try_with_writer(|| async { 9_u8 }).await,
            Some(9),
            "refused work leaves the writer gate available"
        );
    }

    #[tokio::test]
    async fn cancelled_queued_retention_releases_its_writer_place() {
        let administration = StoreAdministration::default();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let holding_admin = administration.clone();
        let writer = tokio::spawn(async move {
            holding_admin
                .with_writer_in(
                    WriterScope::store("/held-store", StoreWriterClass::Owner),
                    move || async move {
                        entered_tx.send(()).expect("entered writer");
                        release_rx.await.expect("released writer");
                    },
                )
                .await;
        });
        entered_rx
            .await
            .expect("writer holds shared daemon admission");
        let coordinator = MaintenanceCoordinator::default();
        let constructed = Arc::new(AtomicUsize::new(0));
        assert_eq!(
            super::admit_retention_writer(
                &administration,
                &coordinator.cancellation,
                WriterScope::maintenance("/held-store"),
                &coordinator.writer_jobs,
                "retention",
                {
                    let constructed = Arc::clone(&constructed);
                    move || {
                        constructed.fetch_add(1, Ordering::SeqCst);
                        std::future::ready(MaintenanceTickOutcome::Complete)
                    }
                },
            )
            .await,
            None
        );
        let follower = administration.with_writer_in(
            WriterScope::store("/held-store", StoreWriterClass::Content),
            || async { 8_u8 },
        );
        tokio::pin!(follower);
        poll_fn(|cx| {
            assert!(follower.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        coordinator.shutdown().await;
        assert!(coordinator.writer_jobs.pending.lock().unwrap().is_empty());
        assert_eq!(constructed.load(Ordering::SeqCst), 0);
        // Owner and content otherwise run concurrently. Only queued exclusive
        // maintenance blocked this content writer on the same store.
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), &mut follower)
                .await
                .expect("content writer resumes while the owner is still active"),
            8
        );
        release_tx.send(()).expect("release held writer");
        writer.await.expect("held writer exits");
        assert_eq!(
            administration.try_with_writer(|| async { 9_u8 }).await,
            Some(9)
        );
    }

    #[tokio::test]
    async fn retired_store_jobs_release_followers_and_replacement_uses_its_own_gate() {
        let temp = tempfile::tempdir().expect("store roots");
        let retired = temp.path().join("retired");
        let replacement = temp.path().join("replacement");
        std::fs::create_dir_all(&retired).expect("retired root");
        std::fs::create_dir_all(&replacement).expect("replacement root");
        let administration = StoreAdministration::default();
        let coordinator = MaintenanceCoordinator::default();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let holding_admin = administration.clone();
        let owner_scope =
            crate::daemon::branch_admin::store_writer_scope(&retired, StoreWriterClass::Owner);
        let owner = tokio::spawn(async move {
            holding_admin
                .with_writer_in(owner_scope, || async {
                    entered_tx.send(()).expect("owner admitted");
                    release_rx.await.expect("owner released");
                })
                .await;
        });
        entered_rx.await.expect("held retired store");
        let work = Arc::new(AtomicUsize::new(0));
        // Different spellings of the same canonical store share one pending
        // acquisition, rather than competing maintenance jobs.
        for root in [&retired, &retired.join(".")] {
            assert_eq!(
                super::admit_retention_writer(
                    &administration,
                    &coordinator.cancellation,
                    super::store_maintenance_writer_scope(root),
                    &coordinator.writer_jobs,
                    "retention",
                    {
                        let work = Arc::clone(&work);
                        move || async move {
                            work.fetch_add(1, Ordering::SeqCst);
                            MaintenanceTickOutcome::Complete
                        }
                    },
                )
                .await,
                None
            );
        }
        assert_eq!(coordinator.writer_jobs.pending.lock().unwrap().len(), 1);
        let following = administration.with_writer_in(
            crate::daemon::branch_admin::store_writer_scope(&retired, StoreWriterClass::Content),
            || async { 8_u8 },
        );
        tokio::pin!(following);
        poll_fn(|cx| {
            assert!(following.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        let replacement_scope = super::store_maintenance_writer_scope(&replacement);
        let WriterScope::StoreMaintenance { data_root } = &replacement_scope else {
            panic!("replacement has canonical identity");
        };
        // The current mounted-work census keeps only the replacement identity.
        coordinator
            .writer_jobs
            .retain(&std::collections::BTreeSet::from([(
                "retention".to_owned(),
                data_root.clone(),
            )]));
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), &mut following)
                .await
                .expect("retirement drops the old queue position while its owner is still active"),
            8
        );
        assert_eq!(
            super::admit_retention_writer(
                &administration,
                &coordinator.cancellation,
                replacement_scope,
                &coordinator.writer_jobs,
                "retention",
                {
                    let work = Arc::clone(&work);
                    move || async move {
                        work.fetch_add(1, Ordering::SeqCst);
                        MaintenanceTickOutcome::Complete
                    }
                },
            )
            .await,
            Some(MaintenanceTickOutcome::Complete)
        );
        assert_eq!(
            work.load(Ordering::SeqCst),
            1,
            "only the replacement executes maintenance"
        );
        coordinator.shutdown().await;
        assert!(coordinator.writer_jobs.pending.lock().unwrap().is_empty());
        release_tx.send(()).expect("release retired owner");
        owner.await.expect("retired owner settles");
    }

    /// Cancellation after writer admission must not drop a running retention
    /// operation: its blocking/journaled work is responsible for cooperating.
    #[tokio::test]
    async fn cancellation_after_writer_admission_preserves_running_work() {
        let administration = StoreAdministration::default();
        let cancellation = CancellationToken::new();
        let working = administration.clone();
        let stopping = cancellation.clone();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let work = tokio::spawn(async move {
            super::admit_retention_writer(
                &working,
                &stopping,
                WriterScope::maintenance("/retention-store"),
                &super::RetentionWriterJobs::default(),
                "retention",
                move || async move {
                    entered_tx
                        .send(())
                        .expect("retention entered its critical section");
                    release_rx.await.expect("retention work released");
                    43_u8
                },
            )
            .await
        });
        entered_rx.await.expect("writer admission succeeded");
        cancellation.cancel();
        assert_eq!(
            administration.try_with_writer(|| async { 44_u8 }).await,
            None,
            "admitted work retains exclusion until it finishes"
        );
        release_tx.send(()).expect("finish admitted work");
        assert_eq!(
            work.await.expect("retention task joins"),
            Some(43),
            "shutdown cancellation cannot drop journaled work already admitted"
        );
        assert_eq!(
            administration.try_with_writer(|| async { 44_u8 }).await,
            Some(44)
        );
    }

    #[tokio::test]
    async fn mounted_store_identity_tracks_native_removal_outcomes() {
        let temporary = tempfile::tempdir().expect("store identity fixture root");
        let profile_root = temporary.path().join("profile");
        let identity = tracedecay_daemon_identity::profile_identity::load_or_create(&profile_root)
            .expect("profile identity");
        let _database_scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
            &profile_root,
            44,
            "maintenance store identity",
        )
        .expect("daemon database scope");
        let registry = tracedecay_store_runtime::DaemonSessionRuntimeRegistryV1::open(identity)
            .await
            .expect("daemon session runtime registry");
        let database_path = temporary.path().join("project.db");
        tracedecay_global_db::register_registered_schema_installer();
        let authority = tracedecay_runtime_core::db::DatabaseAuthority::acquire_test(
            &database_path,
            "maintenance store identity fixture",
        )
        .expect("store identity fixture authority");
        let (database, _) = tracedecay_runtime_core::db::Database::publish_test_runtime(
            &database_path,
            &authority,
            tracedecay_runtime_core::db::TestDatabaseRuntimeMode::Initialize,
        )
        .await
        .expect("store identity fixture database");
        let scope = tracedecay_contracts::ResolvedScope::new(
            tracedecay_domain::ProjectId::new("project.store-identity").expect("project identity"),
            tracedecay_domain::RepositoryId::new("repository.store-identity")
                .expect("repository identity"),
            tracedecay_domain::WorktreeId::new("worktree.store-identity")
                .expect("worktree identity"),
            None,
        )
        .expect("resolved scope");
        let sampling = StoreTelemetrySamplingRegistry::default();
        assert!(sampling.register_port(&database_path, &scope, || {
            database.storage_telemetry_handle()
        }));
        let lost = |registry: &tracedecay_store_runtime::DaemonSessionRuntimeRegistryV1| {
            registry
                .reset_required_stores()
                .into_iter()
                .filter(|store| store.store == database_path.display().to_string())
                .map(|store| store.remedy)
                .collect::<Vec<_>>()
        };

        super::record_lost_store_files(&sampling, &registry);
        assert_eq!(
            lost(&registry),
            Vec::<String>::new(),
            "a live store is not lost"
        );

        #[cfg(windows)]
        {
            let error = std::fs::remove_file(&database_path)
                .expect_err("Windows must refuse deletion of a mounted SQLite store");
            assert!(matches!(error.raw_os_error(), Some(5 | 32)), "{error}");
            super::record_lost_store_files(&sampling, &registry);
            assert!(database_path.is_file());
            assert_eq!(lost(&registry), Vec::<String>::new());
        }
        #[cfg(not(windows))]
        {
            std::fs::remove_file(&database_path).expect("delete the mounted store");
            super::record_lost_store_files(&sampling, &registry);
            assert_eq!(
                lost(&registry),
                [tracedecay_domain::errors::DAEMON_RESTART_COMMAND.to_owned()],
                "a store deleted under the daemon must be reset-required, naming the restart"
            );
        }
    }

    #[test]
    fn soft_budget_alone_never_enables_optional_retention() {
        let mut retention = tracedecay_configuration::RetentionConfig::default();
        retention.session_lcm.enabled = false;
        retention.observation.enabled = false;
        retention.orphan_store_gc_days = None;
        retention.compaction = None;
        retention
            .store_soft_budgets_bytes
            .insert("sessions.db".to_string(), 1);

        assert!(
            !super::optional_retention_enabled(&retention),
            "soft budgets are Doctor findings, never a retention trigger"
        );
    }

    /// Disabled optional policies still start the fixed terminal-delivery
    /// owner, and that owner joins at shutdown like the full retention loop.
    #[test]
    fn disabled_optional_policies_still_start_the_terminal_housekeeping_owner() {
        tracedecay_runtime_core::native_runtime::block_on(async {
            let temp = tempfile::TempDir::new().expect("temp root");
            let mut retention = tracedecay_configuration::RetentionConfig::default();
            retention.session_lcm.enabled = false;
            retention.observation.enabled = false;
            retention.orphan_store_gc_days = None;
            retention.compaction = None;
            retention
                .store_soft_budgets_bytes
                .insert("sessions.db".to_string(), 1);
            assert!(!super::optional_retention_enabled(&retention));
            let coordinator = MaintenanceCoordinator::spawn(
                temp.path().join("profile"),
                crate::daemon::branch_admin::StoreAdministration::default(),
                tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1::new(1),
                retention,
                super::BranchStoreGcCadenceV1 { branch_gc_days: 30 },
            )
            .await;
            assert!(
                coordinator.task.lock().await.is_some(),
                "fixed terminal housekeeping is admitted without optional policies"
            );
            tracedecay_runtime_core::native_runtime::timeout(
                Duration::from_secs(10),
                coordinator.shutdown(),
            )
            .await
            .expect("shutdown joins the terminal housekeeping owner");
            assert!(coordinator.task.lock().await.is_none());
        })
        .expect("native runtime");
    }

    #[test]
    fn resident_memory_log_reports_each_transition_once() {
        use super::{ResidentMemoryLogStateV1, ResidentMemoryLogTransitionV1};

        let mut log = ResidentMemoryLogStateV1::default();
        assert_eq!(log.observe(false), None, "nominal from the start is silent");
        assert_eq!(
            log.observe(true),
            Some(ResidentMemoryLogTransitionV1::EnteredOverBudget)
        );
        assert_eq!(log.observe(true), None, "a sustained overrun logs once");
        assert_eq!(
            log.observe(false),
            Some(ResidentMemoryLogTransitionV1::ReturnedToNominal)
        );
        assert_eq!(log.observe(false), None);
        assert_eq!(
            log.observe(true),
            Some(ResidentMemoryLogTransitionV1::EnteredOverBudget),
            "a fresh overrun after recovery logs again"
        );
    }

    #[tokio::test]
    async fn blocked_resident_memory_reclaimer_never_stalls_runtime_or_sampler_cancellation() {
        const INTERVAL: Duration = Duration::from_millis(200);
        let cancellation = tracedecay_runtime_core::cancellation::CancellationToken::new();
        let started = Arc::new(Notify::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let release = Arc::new((StdMutex::new(false), Condvar::new()));
        let callback_started = Arc::clone(&started);
        let callback_calls = Arc::clone(&calls);
        let callback_release = Arc::clone(&release);
        let fake_reclaimer = Arc::new(move || {
            callback_calls.fetch_add(1, Ordering::SeqCst);
            callback_started.notify_one();
            let (released, ready) = &*callback_release;
            let mut released = released
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            while !*released {
                released = ready
                    .wait(released)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
        });
        let task_cancellation = cancellation.clone();
        let spawned = std::time::Instant::now();
        let mut sampler = tokio::spawn(async move {
            run_resident_memory_sampler_loop(&task_cancellation, INTERVAL, fake_reclaimer).await;
        });

        let started_after_interval =
            tokio::time::timeout(Duration::from_secs(10), started.notified()).await;
        let first_sample_after = spawned.elapsed();
        let heartbeat = tokio::spawn(async { 7_u8 });
        let heartbeat_result = heartbeat.await;

        cancellation.cancel();
        let cancelled_while_blocked =
            tokio::time::timeout(Duration::from_secs(10), &mut sampler).await;

        let (released, ready) = &*release;
        *released
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
        ready.notify_all();

        assert!(started_after_interval.is_ok(), "the sampler must run");
        assert!(
            first_sample_after >= INTERVAL,
            "the sampler must wait its interval first, sampled after {first_sample_after:?}"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(heartbeat_result.expect("runtime heartbeat"), 7);
        cancelled_while_blocked
            .expect("cancellation must not wait for a blocked pressure reclaimer")
            .expect("sampler joins after cancellation");
    }

    /// Busy registered store A cannot park free store B or the profile sweep.
    /// After release, the supervised fair job lets A converge between ticks.
    /// Capacity release still excludes store clients.
    #[test]
    fn full_ticks_preserve_independent_store_progress_from_a_synchronous_host() {
        if !crate::test_support::alone_with_runtime_hazards() {
            return;
        }
        let hazards = crate::test_support::native_runtime_hazards();
        tracedecay_runtime_core::native_runtime::block_on(
            full_ticks_preserve_independent_store_progress(),
        )
        .expect("native runtime");
        assert_eq!(crate::test_support::native_runtime_hazards(), hazards);
    }

    async fn full_ticks_preserve_independent_store_progress() {
        assert!(tokio::runtime::Handle::try_current().is_ok());
        let temp = tempfile::TempDir::new().expect("temp root");
        let profile_root = temp.path().join("profile");
        let checkout = temp.path().join("checkout");
        std::fs::create_dir_all(&checkout).expect("checkout");
        let checkout = checkout.canonicalize().expect("canonical checkout");
        let administration =
            crate::daemon::tests::test_store_administration_for_profile(&profile_root);
        let profile_database = administration
            .registered_profile_database()
            .await
            .expect("profile database");
        let project = profile_database
            .upsert_code_project("proj_unmounted", &checkout, None, None, None)
            .await
            .expect("register project");
        // The scope hash is derived from the registry's stored canonical
        // root, spelled plainly. Hashing the verbatim `\\?\` spelling
        // `canonicalize` returns on Windows names a directory the tick's
        // unmounted-scope lookup cannot prove, so it would skip the fixture.
        let store_root =
            tracedecay_code_index_retention::code_index_generations::code_index_store_root(
                &tracedecay_runtime_core::storage::profile_sharded_data_root(
                    &profile_root,
                    &project.project_id,
                ),
                Path::new(&project.canonical_root),
            );
        tracedecay_code_index_retention::code_index_generations::fixture::write_generation_store_fixture(
            &store_root,
            6,
        );
        let generation_files = || {
            std::fs::read_dir(store_root.join("code-generations-v1"))
                .expect("list generations")
                .count()
        };
        let coordinator = MaintenanceCoordinator {
            background_cpu: Some(Arc::new(
                tracedecay_process_resources::background_cpu::ProcessBackgroundCpuV1::new(
                    std::num::NonZeroUsize::MIN,
                ),
            )),
            ..MaintenanceCoordinator::default()
        };
        let schedulers =
            tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1::new(
                1,
            );
        let mut retention = tracedecay_configuration::RetentionConfig::default();
        // A missing profile session policy disables only that phase. Both
        // stores and profile housekeeping must still progress, while the tick
        // remains visibly retryable until the policy becomes available.
        retention.session_lcm.enabled = false;
        let branch_gc = super::BranchStoreGcCadenceV1 { branch_gc_days: 30 };
        assert_eq!(generation_files(), 6);

        let release = administration.maintenance_store_clients().lock().await;
        let deferred = coordinator
            .run_tick(
                &profile_root,
                &profile_database,
                &administration,
                &schedulers,
                &retention,
                branch_gc,
                None,
                MaintenanceTickOutcome::Retry,
            )
            .await;
        assert_eq!(deferred, MaintenanceTickOutcome::Retry);
        assert_eq!(
            generation_files(),
            6,
            "a tick leases no store while a capacity release runs"
        );
        drop(release);

        // A stays busy across more than two complete retry ticks. New work
        // in B and the profile must still finish while A's gate remains held.
        let (writer_started, writer_entered) = tokio::sync::oneshot::channel();
        let (release_writer, writer_released) = tokio::sync::oneshot::channel();
        let holding_admin = administration.clone();
        let retained_data_root = tracedecay_runtime_core::storage::profile_sharded_data_root(
            &profile_root,
            &project.project_id,
        );
        let writer_data_root = retained_data_root.clone();
        let writer = NativeTask::spawn(async move {
            holding_admin
                .with_writer_in(
                    crate::daemon::branch_admin::store_writer_scope(
                        &writer_data_root,
                        StoreWriterClass::Content,
                    ),
                    move || async move {
                        writer_started.send(()).expect("writer admitted");
                        writer_released.await.expect("writer released");
                    },
                )
                .await;
        })
        .expect("start competing store writer");
        writer_entered
            .await
            .expect("project content writer owns shared store gate");
        for _ in 0..2 {
            let deferred = native_runtime::timeout(
                Duration::from_secs(10),
                coordinator.run_tick(
                    &profile_root,
                    &profile_database,
                    &administration,
                    &schedulers,
                    &retention,
                    branch_gc,
                    None,
                    MaintenanceTickOutcome::Retry,
                ),
            )
            .await
            .expect("busy A cannot park a complete tick");
            assert_eq!(deferred, MaintenanceTickOutcome::Retry);
            assert_eq!(generation_files(), 6, "A cannot collect under its writer");
        }
        let other_checkout = temp.path().join("other-checkout");
        std::fs::create_dir_all(&other_checkout).expect("other checkout");
        let other = profile_database
            .upsert_code_project("proj_z_independent", &other_checkout, None, None, None)
            .await
            .expect("register independent project B");
        assert!(
            project.project_id < other.project_id,
            "A precedes B in the work window"
        );
        let other_store =
            tracedecay_code_index_retention::code_index_generations::code_index_store_root(
                &tracedecay_runtime_core::storage::profile_sharded_data_root(
                    &profile_root,
                    &other.project_id,
                ),
                Path::new(&other.canonical_root),
            );
        tracedecay_code_index_retention::code_index_generations::fixture::write_generation_store_fixture(
            &other_store, 6,
        );
        let handles = profile_root.join(super::RESPONSE_HANDLES_DIRECTORY);
        std::fs::create_dir_all(&handles).expect("retired profile handle cache");
        std::fs::write(handles.join("rh_000000000000000000000000.json"), b"{}")
            .expect("retired profile handle record");
        for _ in 0..2 {
            let deferred = native_runtime::timeout(
                Duration::from_secs(10),
                coordinator.run_tick(
                    &profile_root,
                    &profile_database,
                    &administration,
                    &schedulers,
                    &retention,
                    branch_gc,
                    None,
                    MaintenanceTickOutcome::Retry,
                ),
            )
            .await
            .expect("B and profile maintenance finish while A stays busy beyond two ticks");
            assert_eq!(deferred, MaintenanceTickOutcome::Retry);
            assert_eq!(generation_files(), 6, "A's writer is still held");
            assert_eq!(
                std::fs::read_dir(other_store.join("code-generations-v1"))
                    .expect("B generations")
                    .count(),
                1,
                "B reclaims its five superseded generations before A releases",
            );
            assert!(
                !handles.exists(),
                "the profile sweep retires the filesystem handle cache before A releases",
            );
            let pending = coordinator.writer_jobs.pending.lock().unwrap();
            assert_eq!(pending.len(), 1, "only one acquisition, for busy A");
            let WriterScope::StoreMaintenance { data_root } =
                super::store_maintenance_writer_scope(&retained_data_root)
            else {
                panic!("fixture A has canonical store identity");
            };
            assert!(pending.contains_key(&(format!("r:{}", project.project_id), data_root)));
        }
        let following = administration.with_writer_in(
            super::super::branch_admin::store_writer_scope(
                &retained_data_root,
                StoreWriterClass::Owner,
            ),
            || async {},
        );
        tokio::pin!(following);
        poll_fn(|cx| {
            assert!(following.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        release_writer.send(()).expect("release competing writer");
        assert!(
            matches!(
                writer.wait().await,
                native_runtime::NativeTaskOutcome::Completed(())
            ),
            "competing writer must complete normally"
        );
        native_runtime::timeout(Duration::from_secs(10), &mut following)
            .await
            .expect("ordinary writer resumes after retention without another tick");
        assert_eq!(
            generation_files(),
            1,
            "A collects before any further tick is polled"
        );
        native_runtime::timeout(Duration::from_secs(10), async {
            while coordinator
                .writer_jobs
                .pending
                .lock()
                .unwrap()
                .values()
                .any(|job| !job.task.is_finished())
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("A's supervised owner settles");
        let still_unavailable = coordinator
            .run_tick(
                &profile_root,
                &profile_database,
                &administration,
                &schedulers,
                &retention,
                branch_gc,
                None,
                MaintenanceTickOutcome::Retry,
            )
            .await;
        assert_eq!(
            still_unavailable,
            MaintenanceTickOutcome::Retry,
            "completed store maintenance cannot mask an unavailable session policy"
        );
        assert!(coordinator.writer_jobs.pending.lock().unwrap().is_empty());
        assert_eq!(
            generation_files(),
            1,
            "queued retention reclaims five verified superseded generations after writer release"
        );

        retention.session_lcm.enabled = true;
        let continuation = coordinator
            .run_tick(
                &profile_root,
                &profile_database,
                &administration,
                &schedulers,
                &retention,
                branch_gc,
                Some(MaintenanceContinuation::StoreRetention),
                MaintenanceTickOutcome::Complete,
            )
            .await;
        assert_eq!(continuation, MaintenanceTickOutcome::Complete);
        assert_eq!(generation_files(), 1);
    }

    #[test]
    fn a_full_tick_retires_the_filesystem_handle_cache_of_the_profile_and_each_store() {
        tracedecay_runtime_core::native_runtime::block_on(async {
            let temp = tempfile::TempDir::new().expect("temp root");
            let profile_root = temp.path().join("profile");
            let checkout = temp.path().join("checkout");
            std::fs::create_dir_all(&checkout).expect("checkout");
            let administration =
                crate::daemon::tests::test_store_administration_for_profile(&profile_root);
            let profile_database = administration
                .registered_profile_database()
                .await
                .expect("profile database");
            let project = profile_database
                .upsert_code_project("proj_handles", &checkout, None, None, None)
                .await
                .expect("register project");
            let store_root = tracedecay_runtime_core::storage::profile_sharded_data_root(
                &profile_root,
                &project.project_id,
            );
            let unrelated = store_root.join("sessions.db");
            std::fs::create_dir_all(&store_root).expect("project store");
            std::fs::write(&unrelated, b"unrelated store data").expect("unrelated store file");
            let parents = [profile_root.clone(), store_root.clone()];
            for parent in &parents {
                let directory = parent.join(super::RESPONSE_HANDLES_DIRECTORY);
                std::fs::create_dir_all(&directory).expect("retired cache");
                std::fs::write(directory.join("rh_000000000000000000000000.json"), b"{}")
                    .expect("retired record");
                std::fs::write(
                    parent.join(format!(".{}.lock", super::RESPONSE_HANDLES_DIRECTORY)),
                    b"",
                )
                .expect("retired lock");
            }
            let coordinator = MaintenanceCoordinator {
                background_cpu: Some(Arc::new(
                    tracedecay_process_resources::background_cpu::ProcessBackgroundCpuV1::new(
                        std::num::NonZeroUsize::MIN,
                    ),
                )),
                ..MaintenanceCoordinator::default()
            };

            coordinator
                .run_tick(
                    &profile_root,
                    &profile_database,
                    &administration,
                    &tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1::new(1),
                    &tracedecay_configuration::RetentionConfig::default(),
                    super::BranchStoreGcCadenceV1 { branch_gc_days: 30 },
                    None,
                    MaintenanceTickOutcome::Complete,
                )
                .await;

            for parent in &parents {
                assert!(!parent.join(super::RESPONSE_HANDLES_DIRECTORY).exists());
                assert!(
                    !parent
                        .join(format!(".{}.lock", super::RESPONSE_HANDLES_DIRECTORY))
                        .exists()
                );
            }
            assert_eq!(
                std::fs::read(&unrelated).expect("unrelated store file survives"),
                b"unrelated store data"
            );
        })
        .expect("native runtime");
    }

    /// Tick state released 200 ms after its tick drops, past the abort
    /// deadline, as when a loaded host runs an aborted tick's unwind late. The
    /// release runs on its own thread so no shared runtime worker blocks.
    struct LateUnwind<T: Send + 'static>(Option<T>);

    impl<T: Send + 'static> Drop for LateUnwind<T> {
        fn drop(&mut self) {
            let state = self.0.take();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200));
                drop(state);
            });
        }
    }

    /// The join may abandon an aborted tick whose unwind outlasts the abort
    /// deadline, so the test waits for the tick's state to drop rather than
    /// expecting the join to have seen it.
    #[tokio::test]
    async fn shutdown_aborts_a_stuck_tick_at_the_abort_deadline() {
        let (held_state, released) = tokio::sync::oneshot::channel::<()>();
        let started = Arc::new(Notify::new());
        let task_started = Arc::clone(&started);
        let handle = NativeTask::spawn(async move {
            let _held_state = LateUnwind(Some(held_state));
            task_started.notify_one();
            std::future::pending::<()>().await;
        })
        .expect("native task");
        started.notified().await;

        super::join_cancelled_maintenance_task(
            Some(handle),
            "stuck_tick",
            Duration::from_millis(50),
        )
        .await;

        let released = tokio::time::timeout(Duration::from_secs(30), released)
            .await
            .expect("a tick stuck past the abort deadline must be aborted");
        assert!(released.is_err(), "the aborted tick dropped its state");
    }

    /// A tick cancelled while it awaits blocking store work must not leave
    /// that work holding its database client past the maintenance join: the
    /// terminal store close then finds the client lease and skips the WAL
    /// truncate.
    #[tokio::test]
    async fn shutdown_waits_for_the_blocking_store_work_of_a_cancelled_tick() {
        let coordinator = MaintenanceCoordinator::default();
        let store_client = Arc::new(());
        let blocking_client = Arc::clone(&store_client);
        let started = Arc::new(Notify::new());
        let task_started = Arc::clone(&started);
        let handle = NativeTask::spawn(async move {
            let _ = tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
                task_started.notify_one();
                std::thread::sleep(Duration::from_millis(300));
                drop(blocking_client);
            })
            .await;
        })
        .expect("native task");
        *coordinator.task.lock().await = Some(handle);
        started.notified().await;

        coordinator.shutdown().await;

        assert_eq!(
            Arc::strong_count(&store_client),
            1,
            "the maintenance join returned while the tick's blocking store work held its client"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn retention_job_shutdown_uses_group_deadlines() {
        let jobs = super::RetentionWriterJobs::<MaintenanceTickOutcome>::default();
        let failed: NativeTask<Option<MaintenanceTickOutcome>> =
            NativeTask::spawn(async { panic!("retention job failed before shutdown") })
                .expect("failed retention job");
        assert!(matches!(
            failed.wait().await,
            tracedecay_runtime_core::native_runtime::NativeTaskOutcome::Panicked(_)
        ));
        jobs.pending.lock().unwrap().insert(
            ("failed".to_owned(), std::path::PathBuf::from("/held-store")),
            super::RetentionWriterJob {
                cancellation: CancellationToken::new(),
                task: failed,
            },
        );
        for index in 0..8 {
            let task = NativeTask::spawn(async {
                std::future::pending::<Option<MaintenanceTickOutcome>>().await
            })
            .expect("stuck retention job");
            jobs.pending.lock().unwrap().insert(
                (
                    format!("store-{index}"),
                    std::path::PathBuf::from("/held-store"),
                ),
                super::RetentionWriterJob {
                    cancellation: CancellationToken::new(),
                    task,
                },
            );
        }

        let started = std::time::Instant::now();
        let capture = tracedecay_runtime_core::logging::FormattedTracingCapture::start();
        jobs.shutdown().await;
        assert!(
            capture.text().contains("retention_store_task_panicked"),
            "completed failure must be reported despite a stalled sibling: {}",
            capture.text()
        );

        assert!(
            started.elapsed() < super::DAEMON_TASK_ABORT_DEADLINE.saturating_mul(4),
            "eight stuck jobs must share cooperative and abort deadlines, took {:?}",
            started.elapsed()
        );
    }

    /// The coordinator starts its sampler, publication and retention owners
    /// on the installed runtime and joins them at shutdown from a synchronous
    /// host.
    #[test]
    fn the_coordinator_runs_and_shuts_down_from_a_synchronous_host() {
        if !crate::test_support::alone_with_runtime_hazards() {
            return;
        }
        let hazards = crate::test_support::native_runtime_hazards();
        tracedecay_runtime_core::native_runtime::block_on(async {
            assert!(tokio::runtime::Handle::try_current().is_ok());
            let temp = tempfile::TempDir::new().expect("temp root");
            let retention = tracedecay_configuration::RetentionConfig {
                orphan_store_gc_days: Some(30),
                ..tracedecay_configuration::RetentionConfig::default()
            };
            assert!(super::optional_retention_enabled(&retention));
            let coordinator = MaintenanceCoordinator::spawn(
                temp.path().join("profile"),
                crate::daemon::branch_admin::StoreAdministration::default(),
                tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1::new(1),
                retention,
                super::BranchStoreGcCadenceV1 { branch_gc_days: 30 },
            )
            .await;
            assert!(coordinator.task.lock().await.is_some(), "the retention owner started");
            assert!(
                coordinator.resident_memory_sampler.lock().await.is_some(),
                "the sampler started"
            );
            tracedecay_runtime_core::native_runtime::timeout(
                Duration::from_secs(10),
                coordinator.shutdown(),
            )
            .await
            .expect("shutdown joins every maintenance owner");
            assert!(coordinator.task.lock().await.is_none());
            assert!(coordinator.resident_memory_sampler.lock().await.is_none());
        })
        .expect("native runtime");
        assert_eq!(crate::test_support::native_runtime_hazards(), hazards);
    }

    /// Two mounted databases may commit identical 48-row pages in one tick.
    /// Operator logs must not conflate their independent SQL frontiers.
    #[test]
    fn retention_progress_logs_distinguish_mounted_stores() {
        const CHILD: &str = "TRACEDECAY_RETENTION_STORE_LOG_CHILD";
        const TEST: &str =
            "daemon::maintenance::tests::retention_progress_logs_distinguish_mounted_stores";
        let stores = ["/project-a/sessions.db", "/project-b/sessions.db"];

        if std::env::var_os(CHILD).is_some() {
            for store in stores {
                let canonical = tracedecay_global_db::observation::CanonicalBodyGcReport {
                    roots_scanned: 48,
                    bootstrap_frontier_before: Some("raw:0".to_owned()),
                    bootstrap_frontier_after: Some("raw:48".to_owned()),
                    has_more: true,
                    ..Default::default()
                };
                let _ = super::record_canonical_body_gc_outcome(Path::new(store), &Ok(canonical));
                let replay = tracedecay_lcm::retention::ReplayMetadataCompactionReport {
                    rows_scanned: 48,
                    rows_skipped: 48,
                    frontier_before: Some(0),
                    frontier_after: Some(48),
                    has_more: true,
                    ..Default::default()
                };
                let _ = super::record_replay_metadata_outcome(Path::new(store), &Ok(replay));
            }
            return;
        }

        // Capture the actual operator stderr lines in a child process. The
        // normal daemon logger deliberately bypasses the test output capture.
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .output()
            .expect("spawn isolated operator log test");
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && stdout.contains("1 passed; 0 failed"),
            "isolated test did not execute:\n{stdout}\n{stderr}"
        );

        let lines = stderr
            .lines()
            .filter(|line| {
                line.contains("event=retention_canonical_bodies ")
                    || line.contains("event=retention_replay_metadata ")
            })
            .collect::<Vec<_>>();
        assert_eq!(lines.len(), 4, "expected two events per store: {stderr}");
        for store in stores {
            for (event, frontier) in [
                (
                    "retention_canonical_bodies",
                    "bootstrap_frontier_after=raw:48",
                ),
                ("retention_replay_metadata", "frontier_after=48"),
            ] {
                let count = lines
                    .iter()
                    .filter(|line| {
                        line.contains(&format!("event={event} "))
                            && line.contains(&format!("store={store} "))
                            && line.contains(frontier)
                    })
                    .count();
                assert_eq!(
                    count, 1,
                    "missing distinct {event} page for {store}: {stderr}"
                );
            }
        }
    }
}
