use std::path::Path;

use crate::lease::ProjectStoreMaintenanceLeaseV1;
use crate::telemetry::GraphStagingReleaseProgressV1;
use tracedecay_code_index_retention::code_index_generations::{
    ActiveCodeScopeIdentityV1, active_code_scope_identities,
    code_generation_graph_replay_release_page, complete_code_generation_graph_replay_release,
    try_acquire_code_generation_store_lock,
};
use tracedecay_runtime_core::logging::log_daemon_event;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReconcileOutcome {
    /// The page from the cursor held no queued release event.
    Complete,
    /// The staging traversal has another projection to probe, the bounded
    /// page has more queued release events, or the page consumed a release:
    /// its replay-pool link was the last reference to some segments, which
    /// only a later census can sweep. Keep the short cadence until those
    /// independent paths have all reached their end.
    MoreWork,
    /// At least one release stays queued because the graph still needs its
    /// replay; nothing failed.
    Retained,
    /// The attempt was skipped without touching the graph runtime because the
    /// consecutive-failure backoff window is open. Durable release evidence
    /// keeps the work safe for a later attempt.
    Deferred,
    Failed,
}

/// Staging traversal and the replay-release queue are independent work. An
/// empty queue must not park the next projection behind the full maintenance
/// interval, and a successful page must not hide a staging failure.
fn with_staging_release(
    page_outcome: ReconcileOutcome,
    staging_outcome: ReconcileOutcome,
) -> ReconcileOutcome {
    match (page_outcome, staging_outcome) {
        (_, ReconcileOutcome::Failed) => ReconcileOutcome::Failed,
        (ReconcileOutcome::Complete | ReconcileOutcome::Retained, ReconcileOutcome::MoreWork) => {
            ReconcileOutcome::MoreWork
        }
        (page_outcome, _) => page_outcome,
    }
}

/// Every code-generation degradation is a genuine anomaly: it keeps the tick
/// summary loud and logs on every attempt.
pub fn log_code_generation_retention_degraded(
    observations: &crate::telemetry::StoreTelemetrySamplingRegistry,
    failure: &str,
) {
    observations.mark_loud_retention_log();
    log_daemon_event(
        "retention_degraded",
        &[
            ("pass", "code_generations".to_string()),
            ("failure", failure.to_string()),
        ],
    );
}

/// Shared deferral for a held graph-replay pool: the outer probe and the
/// collection executor's typed busy result arm the same backoff and must
/// not keep the daemon writer gate.
pub fn defer_graph_replay_pool_busy(
    observations: &crate::telemetry::StoreTelemetrySamplingRegistry,
    project_root: &Path,
) -> super::CodeGenerationRetentionOutcomeV1 {
    observations.record_graph_replay_release_unhealthy(project_root);
    log_code_generation_retention_degraded(observations, "graph_replay_pool_busy");
    super::CodeGenerationRetentionOutcomeV1::Failed
}

/// The degraded event with the typed error attached. A bare failure label
/// proved undiagnosable in production: `graph_replay_release_failed` recurred
/// on every retention tick with no way to tell an unregistered graph shard
/// from a pool-lock deadline from a conflict.
fn log_code_generation_retention_degraded_with_error(
    observations: &crate::telemetry::StoreTelemetrySamplingRegistry,
    failure: &str,
    error: &dyn std::fmt::Debug,
) {
    observations.mark_loud_retention_log();
    log_daemon_event(
        "retention_degraded",
        &[
            ("pass", "code_generations".to_string()),
            ("failure", failure.to_string()),
            ("error", format!("{error:?}")),
        ],
    );
}

/// Whether a release failure names a graph runtime that cannot serve right
/// now, the class worth backing off from, as opposed to evidence or store
/// defects (conflict, corruption, invalid identity) that must stay loud on
/// every attempt until someone fixes them.
fn release_failure_is_runtime_unhealthy(error: &tracedecay_graph_db::GraphDbError) -> bool {
    matches!(
        error,
        tracedecay_graph_db::GraphDbError::DeadlineExceeded
            | tracedecay_graph_db::GraphDbError::Unavailable { .. }
            | tracedecay_graph_db::GraphDbError::BudgetExhausted { .. }
    )
}

/// Non-blocking replay-pool probe. The retention pass used to discover a held
/// pool lock the expensive way: the release reconcile polled it at
/// five-millisecond intervals for the full 30s graph-operation deadline and
/// then failed with `DeadlineExceeded`, every tick, for as long as the
/// holder (typically a publisher hashing a multi-GiB seal under the lock)
/// stayed wedged, and the collection executor behind it would park on the
/// same lock's *deadline-free* blocking flock. One `try_lock` answers the
/// same question for the cost of a syscall, before any full-digest planning
/// is paid. The probe lock is dropped immediately; later acquisitions re-take
/// it under a checked, budget-capped wait so a publisher that wins the
/// probe-to-execute window defers with `GraphReplayPoolBusy` instead of
/// pinning the daemon writer gate.
#[tracing::instrument(
    name = "daemon.git.maintenance.replay_pool_probe",
    level = "trace",
    skip_all
)]
pub fn replay_pool_is_held(replay_pool_root: &Path) -> bool {
    if !replay_pool_root.is_dir() {
        return false;
    }
    match try_acquire_code_generation_store_lock(replay_pool_root) {
        Ok(Some(probe)) => {
            drop(probe);
            false
        }
        Ok(None) => true,
        // An unreadable pool is not "held": let the acquiring operations
        // report the typed storage failure instead of classifying it as busy.
        Err(_) => false,
    }
}

#[tracing::instrument(
    name = "daemon.git.maintenance.graph_replay_release",
    level = "trace",
    skip_all
)]
pub async fn reconcile_graph_replay_releases(
    lease: &ProjectStoreMaintenanceLeaseV1,
    store_root: &Path,
    observations: &crate::telemetry::StoreTelemetrySamplingRegistry,
    cancellation: &tracedecay_runtime_core::cancellation::CancellationToken,
) -> ReconcileOutcome {
    let Some(project_id) = lease.store_layout().identity.project_id.as_ref() else {
        log_code_generation_retention_degraded(
            observations,
            "graph_replay_project_identity_unavailable",
        );
        return ReconcileOutcome::Failed;
    };
    let project_id = match tracedecay_domain::ProjectId::new(project_id.clone()) {
        Ok(project_id) => project_id,
        Err(_) => {
            log_code_generation_retention_degraded(
                observations,
                "graph_replay_project_identity_invalid",
            );
            return ReconcileOutcome::Failed;
        }
    };
    let project_root = lease.project_root();
    // A runtime that answered its last attempts with deadline or
    // unavailability failures is skipped for the bounded backoff window
    // instead of being polled, and timed out against, on every tick. The
    // arming failure was already reported, so skips stay quiet on the log.
    if !observations.graph_replay_release_attempt_admitted(project_root) {
        return ReconcileOutcome::Deferred;
    }
    let staging_outcome = match observations.graph_staging_release_progress(project_root) {
        GraphStagingReleaseProgressV1::Complete => ReconcileOutcome::Complete,
        GraphStagingReleaseProgressV1::Pending(staging_cursor) => {
            let staging_release = lease
                .store_runtime()
                .release_one_sealed_generation_staging_rows(
                    project_id.clone(),
                    lease.graph_db(),
                    cancellation,
                    staging_cursor,
                )
                .await;
            match staging_release {
                Ok(Some(continuation)) => {
                    // The release visits one projection at a time. Only a later empty
                    // page proves traversal is exhausted; retain the short cadence
                    // while the cursor still names a visited projection.
                    observations
                        .record_graph_staging_release_cursor(project_root, Some(continuation));
                    ReconcileOutcome::MoreWork
                }
                // The traversal is the once-per-daemon reconcile of the sealed
                // root against the journal; its end is where artifacts no
                // journal record names (left by a relational reset or an
                // earlier build) are reclaimed. A failure leaves the traversal
                // pending so the next tick retries both.
                Ok(None) => match lease
                    .store_runtime()
                    .reclaim_unjournaled_sealed_code_generations(
                        project_id.clone(),
                        lease.graph_db(),
                        cancellation,
                    )
                    .await
                {
                    Ok(reclaimed) => {
                        if reclaimed > 0 {
                            log_daemon_event(
                                "unjournaled_sealed_generations_reclaimed",
                                &[("reclaimed", reclaimed.to_string())],
                            );
                        }
                        observations.record_graph_staging_release_cursor(project_root, None);
                        ReconcileOutcome::Complete
                    }
                    Err(error) => {
                        if release_failure_is_runtime_unhealthy(&error) {
                            observations.record_graph_replay_release_unhealthy(project_root);
                        }
                        log_code_generation_retention_degraded_with_error(
                            observations,
                            "unjournaled_sealed_reclaim_failed",
                            &error,
                        );
                        ReconcileOutcome::Failed
                    }
                },
                Err(error) => {
                    log_code_generation_retention_degraded_with_error(
                        observations,
                        "graph_staging_release_failed",
                        &error,
                    );
                    ReconcileOutcome::Failed
                }
            }
        }
    };
    // One bounded page per pass, resumed from the durable-queue cursor of the
    // previous attempt. Retained releases fall behind the cursor instead of
    // blocking every later page, and a backlog drains across short-cadence
    // ticks instead of monopolizing one tick (and the daemon writer gate) for
    // the whole queue.
    let after = observations.graph_replay_release_cursor(project_root);
    let page = match code_generation_graph_replay_release_page(store_root, after.as_deref()) {
        Ok(page) => page,
        Err(error) => {
            log_code_generation_retention_degraded_with_error(
                observations,
                "graph_replay_release_evidence_invalid",
                &error,
            );
            return ReconcileOutcome::Failed;
        }
    };
    if page.releases.is_empty() {
        observations.record_graph_replay_release_served(project_root, page.continuation);
        return with_staging_release(ReconcileOutcome::Complete, staging_outcome);
    }
    // Which code shards a live scope still publishes into decides whether a
    // deleted generation's code-shard head may retire. An unproven census
    // keeps every such head, exactly as before the census existed.
    let live_scopes = live_code_scopes(&lease.store_layout().data_root, observations).await;
    let mut retained = false;
    let mut released = false;
    for release in page.releases {
        if cancellation.is_cancelled() {
            return ReconcileOutcome::Failed;
        }
        match lease
            .store_runtime()
            .reconcile_deleted_code_generation_graph_replays(
                project_id.clone(),
                lease.graph_db(),
                &release.generation.generation_id,
                &release.generation.generation_file,
                live_scopes.as_deref(),
                cancellation,
            )
            .await
        {
            Ok(true) => {
                if complete_code_generation_graph_replay_release(store_root, &release).is_err() {
                    log_code_generation_retention_degraded(
                        observations,
                        "graph_replay_release_checkpoint_failed",
                    );
                    return ReconcileOutcome::Failed;
                }
                released = true;
            }
            Ok(false) => retained = true,
            Err(error) => {
                if release_failure_is_runtime_unhealthy(&error) {
                    observations.record_graph_replay_release_unhealthy(project_root);
                }
                log_code_generation_retention_degraded_with_error(
                    observations,
                    "graph_replay_release_failed",
                    &error,
                );
                return ReconcileOutcome::Failed;
            }
        }
    }
    let more_work = page.continuation.is_some();
    observations.record_graph_replay_release_served(project_root, page.continuation);
    let page_outcome = if more_work || released {
        ReconcileOutcome::MoreWork
    } else if retained {
        ReconcileOutcome::Retained
    } else {
        ReconcileOutcome::Complete
    };
    with_staging_release(page_outcome, staging_outcome)
}

/// The active generation identity of every code-index scope of the store,
/// read on the blocking pool (it authenticates each scope's sealed manifest).
/// `None`, logged, when any scope cannot be proven.
async fn live_code_scopes(
    data_root: &Path,
    observations: &crate::telemetry::StoreTelemetrySamplingRegistry,
) -> Option<Vec<ActiveCodeScopeIdentityV1>> {
    let data_root = data_root.to_path_buf();
    let census = tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
        active_code_scope_identities(&data_root)
    })
    .await;
    match census {
        Ok(Ok(scopes)) => Some(scopes),
        failure => {
            log_code_generation_retention_degraded_with_error(
                observations,
                "code_scope_liveness_unavailable",
                &failure.map(|_| ()),
            );
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{ReconcileOutcome, with_staging_release};

    #[test]
    fn staging_release_failure_cannot_be_hidden_by_release_page_result() {
        for page_outcome in [
            ReconcileOutcome::Complete,
            ReconcileOutcome::MoreWork,
            ReconcileOutcome::Retained,
            ReconcileOutcome::Deferred,
            ReconcileOutcome::Failed,
        ] {
            assert_eq!(
                with_staging_release(page_outcome, ReconcileOutcome::Failed),
                ReconcileOutcome::Failed,
                "failed staging release must keep the maintenance retry cadence",
            );
            assert_eq!(
                with_staging_release(page_outcome, ReconcileOutcome::Complete),
                page_outcome,
                "successful staging release must preserve the independent page result",
            );
        }
    }

    #[test]
    fn staging_continuation_survives_an_empty_or_retained_release_page() {
        for page_outcome in [ReconcileOutcome::Complete, ReconcileOutcome::Retained] {
            assert_eq!(
                with_staging_release(page_outcome, ReconcileOutcome::MoreWork),
                ReconcileOutcome::MoreWork,
            );
        }
        for page_outcome in [ReconcileOutcome::Deferred, ReconcileOutcome::Failed] {
            assert_eq!(
                with_staging_release(page_outcome, ReconcileOutcome::MoreWork),
                page_outcome,
                "staging progress cannot hide an independent release failure",
            );
        }
    }
}
