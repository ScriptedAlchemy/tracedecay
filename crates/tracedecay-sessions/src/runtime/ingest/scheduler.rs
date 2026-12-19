use std::collections::BTreeSet;
use std::future::Future;
use std::path::Path;

use futures_util::stream::{FuturesUnordered, StreamExt};

use tracedecay_domain::ObservationScopeV1;
use tracedecay_store::ParseOffset;

use crate::admission::{DEFAULT_MAX_RECORDS, HostAdmission};
use crate::observation::ObservationCancellation;
use crate::runtime::SessionProvider;
use crate::runtime::hosts::claude_observation;
use crate::runtime::hosts::codex::CodexDiscoveryFrontier;
use crate::runtime::jsonl_observation_admission::shared_jsonl_preparation_capacity;
use crate::runtime::snapshot_observation::MAX_SNAPSHOT_CAPTURE_UNIT_BYTES;
use crate::runtime::source::{MAX_JSONL_RECORD_BYTES, TranscriptIngestResult};
use crate::runtime::store_port::TranscriptIngestStore;

use super::failure::{
    IngestPassBounds, IngestPassCoverage, IngestPassOutcome, ProviderRunFold, RoundRobinAdmission,
    TranscriptCatchUpFailure, observation_catch_up_failure, plan_round_robin_admission,
    provider_rotation_advances,
};
use super::provider::ProviderRunResult;

/// Durable fair-rotation cursor for profile-wide provider catch-up passes.
pub const USER_INGEST_PROVIDER_FRONTIER_KEY: &str =
    "tracedecay-internal:user-ingest-provider-frontier:v1";

/// Durable fair-rotation cursor for project-scoped provider catch-up passes.
/// Lives in the project's transcript store, so a daemon restart resumes the
/// sweep at the provider after the last persisted pass instead of restarting
/// the rotation at the first provider.
pub const PROJECT_INGEST_PROVIDER_FRONTIER_KEY: &str =
    "tracedecay-internal:project-ingest-provider-frontier:v1";

/// Durable versioned Codex discovery frontier for the profile corpus.
pub const USER_INGEST_CODEX_HISTORY_FRONTIER_KEY: &str =
    "tracedecay-internal:user-ingest-codex-history-frontier:v2";
pub const USER_INGEST_CODEX_HISTORY_EPOCH_KEY: &str =
    "tracedecay-internal:user-ingest-codex-history-epoch:v2";

/// Production bounds for transcript multi-source passes (discovery/queue/work).
pub fn default_ingest_pass_bounds() -> IngestPassBounds {
    let jsonl_bytes = u64::try_from(MAX_JSONL_RECORD_BYTES)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    let bytes_per_unit = jsonl_bytes.max(MAX_SNAPSHOT_CAPTURE_UNIT_BYTES);
    IngestPassBounds {
        discovered_units: DEFAULT_MAX_RECORDS,
        units_per_pass: 64,
        units_per_source: 32,
        queue_depth: 256,
        bytes_per_unit,
        bytes_per_pass: bytes_per_unit.saturating_mul(8),
        retries: 0,
    }
}

pub(super) fn merge_project_provider_backpressure(
    coverage: IngestPassCoverage,
    source_units: u64,
    provider_units: u64,
    provider_deferred: u64,
) -> IngestPassCoverage {
    if provider_deferred == 0 {
        return coverage;
    }
    let (admitted_units, rejected_units) = match coverage {
        IngestPassCoverage::Complete => (
            source_units.saturating_add(provider_units),
            provider_deferred,
        ),
        IngestPassCoverage::Partial { deferred_units } => (
            source_units.saturating_add(provider_units),
            deferred_units.saturating_add(provider_deferred),
        ),
        IngestPassCoverage::Backpressured {
            admitted_units,
            rejected_units,
        } => (
            admitted_units.saturating_add(provider_units),
            rejected_units.saturating_add(provider_deferred),
        ),
    };
    IngestPassCoverage::Backpressured {
        admitted_units,
        rejected_units,
    }
}

/// Stable provider order for profile-wide fair catch-up rotation.
pub(super) const USER_CATCH_UP_PROVIDERS: &[SessionProvider] = &[
    SessionProvider::Codex,
    SessionProvider::Cursor,
    SessionProvider::Claude,
    SessionProvider::Kiro,
    SessionProvider::Kimi,
    SessionProvider::OpenCode,
    SessionProvider::Pi,
    SessionProvider::Cline,
    SessionProvider::RooCode,
    SessionProvider::Kilo,
    SessionProvider::Vibe,
];

/// No provider has been admitted if the durable rotation cannot be read.
/// Preserve that distinction from a completed pass with a failed save.
#[tracing::instrument(name = "sessions.ingest.rotation_plan", level = "trace", skip_all)]
pub(super) async fn plan_provider_pass<S: TranscriptIngestStore>(
    store: &S,
    key: &str,
    selected: usize,
    bounds: IngestPassBounds,
) -> Result<(u64, RoundRobinAdmission), IngestPassOutcome> {
    let Some(frontier) = read_ingest_frontier(store, key).await else {
        return Err(IngestPassOutcome {
            coverage: IngestPassCoverage::Partial {
                deferred_units: u64::try_from(selected).unwrap_or(u64::MAX),
            },
            ..IngestPassOutcome::failed(TranscriptCatchUpFailure::pass_frontier_unavailable())
        });
    };
    Ok((
        frontier,
        plan_provider_rotation_admission(selected, frontier, bounds),
    ))
}

pub(super) fn plan_provider_rotation_admission(
    selected_count: usize,
    frontier: u64,
    bounds: IngestPassBounds,
) -> RoundRobinAdmission {
    let admitted_limit = bounds
        .discovered_units
        .min(bounds.units_per_pass)
        .min(bounds.queue_depth);
    plan_round_robin_admission(selected_count, frontier, admitted_limit)
}

pub(super) struct ProviderPass {
    pub(super) runs: ProviderRunFold,
    claude_projected_session_ids: BTreeSet<String>,
    pub(super) attempted: usize,
    pub(super) rotation_advance: usize,
}

pub(super) async fn run_provider_pass<F, Fut>(
    selected: &[SessionProvider],
    plan: &RoundRobinAdmission,
    bounds: IngestPassBounds,
    cancellation: &ObservationCancellation,
    mut run: F,
) -> ProviderPass
where
    F: FnMut(SessionProvider, u64) -> Fut,
    Fut: Future<Output = ProviderRunResult>,
{
    let mut runs = ProviderRunFold::default();
    let mut claude_projected_session_ids = BTreeSet::new();
    let mut remaining = bounds.bytes_per_pass;
    let mut attempted = 0;
    let mut first_underfunded_slot = None;
    let mut active = FuturesUnordered::new();
    let mut completed = Vec::with_capacity(plan.admitted_indices.len());
    let unit = bounds.bytes_per_unit.min(bounds.bytes_per_pass);
    let mut exclusive_active = false;
    loop {
        let capacity = shared_jsonl_preparation_capacity();
        while !cancellation.is_cancelled()
            && !exclusive_active
            && active.len() < capacity
            && remaining > 0
            && unit > 0
            && let Some(&index) = plan.admitted_indices.get(attempted)
        {
            let candidate = selected[index];
            let drains_shared_projection = matches!(
                candidate,
                SessionProvider::Codex | SessionProvider::Claude | SessionProvider::Cursor
            );
            let requires_exclusive_run = drains_shared_projection || bounds.retries != 0;
            let wait_for_active_reservations = requires_exclusive_run || remaining < unit;
            if !active.is_empty() && wait_for_active_reservations {
                break;
            }
            let grant = remaining.min(unit);
            remaining -= grant;
            let future = run(candidate, grant);
            let slot = attempted;
            active.push(async move { (slot, candidate, grant, future.await) });
            attempted += 1;
            exclusive_active = requires_exclusive_run;
        }
        let Some((slot, candidate, mut grant, mut result)) = active.next().await else {
            break;
        };
        exclusive_active = false;
        let mut retries = 0;
        loop {
            claude_projected_session_ids.extend(result.claude_projected_session_ids);
            let mut outcome = result.outcome;
            outcome.byte_bounds_enforced &= outcome.bytes_consumed <= grant;
            remaining += grant.saturating_sub(outcome.bytes_consumed);
            if retries < bounds.retries
                && outcome.retryable()
                && remaining > 0
                && !cancellation.is_cancelled()
            {
                runs.record_retry(&outcome);
                retries += 1;
                grant = remaining.min(unit);
                remaining -= grant;
                result = run(candidate, grant).await;
                continue;
            }
            if grant < unit && slot > 0 && outcome.deferred_units > 0 {
                first_underfunded_slot.get_or_insert(slot);
            }
            completed.push((slot, candidate, outcome));
            break;
        }
    }
    completed.sort_unstable_by_key(|(slot, _, _)| *slot);
    for (_, provider, outcome) in completed {
        runs.record(provider.id(), outcome);
    }
    for &index in &plan.admitted_indices[attempted..] {
        runs.park(selected[index].id());
    }
    ProviderPass {
        runs,
        claude_projected_session_ids,
        attempted,
        rotation_advance: first_underfunded_slot.unwrap_or(attempted),
    }
}

impl ProviderPass {
    pub(super) async fn drain_projection(
        &mut self,
        facade: &dyn HostAdmission,
        scope: &ObservationScopeV1,
        cancellation: &ObservationCancellation,
    ) {
        if cancellation.is_cancelled() {
            return;
        }
        match claude_observation::drain_projection_queue(facade, scope, cancellation).await {
            Ok(stats) => {
                let drained =
                    stats.deduplicated_transcript_stats(&mut self.claude_projected_session_ids);
                self.runs.stats = self.runs.stats.merge(drained);
                self.runs.deferred_units = self
                    .runs
                    .deferred_units
                    .saturating_add(stats.deferred_sources);
            }
            Err(error) if error.is_typed_cancellation() && cancellation.is_cancelled() => {}
            Err(error) => {
                let provider = match scope {
                    ObservationScopeV1::Profile => "observation",
                    ObservationScopeV1::Project { .. } => "claude",
                };
                let failure = observation_catch_up_failure(provider, "projection", &error);
                tracing::warn!(
                    reason_code = failure.reason_code,
                    retryable = failure.retryable,
                    "observation projection drain failed"
                );
                self.runs.failures.push(failure);
            }
        }
    }

    pub(super) async fn finish<S: TranscriptIngestStore>(
        self,
        store: &S,
        scope: &ObservationScopeV1,
        frontier: Option<u64>,
        selected: usize,
        plan: &RoundRobinAdmission,
        cancellation: &ObservationCancellation,
    ) -> IngestPassOutcome {
        let Self {
            mut runs,
            attempted,
            rotation_advance,
            ..
        } = self;
        let cancelled = cancellation.is_cancelled();
        if cancelled {
            runs.failures
                .push(TranscriptCatchUpFailure::pass_cancelled());
        }
        let (key, coverage) = match scope {
            ObservationScopeV1::Profile => {
                let coverage = if cancelled {
                    let deferred = u64::try_from(selected.saturating_sub(attempted))
                        .unwrap_or(u64::MAX)
                        .max(1);
                    match plan.coverage {
                        IngestPassCoverage::Backpressured { rejected_units, .. } => {
                            IngestPassCoverage::Backpressured {
                                admitted_units: u64::try_from(attempted).unwrap_or(u64::MAX),
                                rejected_units: rejected_units.max(deferred),
                            }
                        }
                        _ => IngestPassCoverage::Partial {
                            deferred_units: deferred,
                        },
                    }
                } else {
                    finish_user_provider_coverage(
                        plan.coverage,
                        selected,
                        attempted,
                        usize::try_from(runs.deferred_units).unwrap_or(usize::MAX),
                    )
                };
                (USER_INGEST_PROVIDER_FRONTIER_KEY, coverage)
            }
            ObservationScopeV1::Project { .. } => {
                let parked = u64::try_from(plan.admitted_indices.len().saturating_sub(attempted))
                    .unwrap_or(u64::MAX);
                let deferred = runs
                    .deferred_units
                    .saturating_add(parked.max(u64::from(cancelled)));
                (
                    PROJECT_INGEST_PROVIDER_FRONTIER_KEY,
                    merge_project_provider_backpressure(
                        plan.coverage,
                        0,
                        runs.units_admitted,
                        deferred,
                    ),
                )
            }
        };
        if matches!(coverage, IngestPassCoverage::Backpressured { .. })
            && !runs
                .failures
                .contains(&TranscriptCatchUpFailure::pass_backpressured())
        {
            runs.failures
                .push(TranscriptCatchUpFailure::pass_backpressured());
        }
        let mut scheduling_state_written = false;
        if let Some(previous) = frontier
            && provider_rotation_advances(selected, rotation_advance, cancelled)
        {
            scheduling_state_written =
                write_ingest_frontier(store, key, previous, rotation_advance).await;
            if !scheduling_state_written {
                runs.failures
                    .push(TranscriptCatchUpFailure::pass_frontier_unavailable());
            }
        }
        IngestPassOutcome {
            stats: runs.stats,
            failures: runs.failures,
            coverage,
            scheduling_state_written,
            units_admitted: u64::try_from(attempted).unwrap_or(u64::MAX),
            units_completed: runs.units_completed,
            units_failed: runs.units_failed,
            byte_bounds_enforced: runs.byte_bounds_enforced,
            coverage_advanced: runs.coverage_advanced || scheduling_state_written,
            provider_units: runs.provider_units,
        }
    }
}

pub(super) fn finish_user_provider_coverage(
    coverage: IngestPassCoverage,
    selected: usize,
    attempted: usize,
    providers_deferred: usize,
) -> IngestPassCoverage {
    if providers_deferred == 0 && attempted >= selected {
        return coverage;
    }
    let rejected = selected
        .saturating_sub(attempted)
        .saturating_add(providers_deferred);
    if attempted == 0
        || providers_deferred > 0
        || matches!(coverage, IngestPassCoverage::Backpressured { .. })
    {
        IngestPassCoverage::Backpressured {
            admitted_units: u64::try_from(attempted).unwrap_or(u64::MAX),
            rejected_units: u64::try_from(rejected).unwrap_or(u64::MAX),
        }
    } else {
        IngestPassCoverage::Partial {
            deferred_units: u64::try_from(rejected).unwrap_or(u64::MAX),
        }
    }
}

async fn read_ingest_frontier<S: TranscriptIngestStore>(store: &S, key: &str) -> Option<u64> {
    match store.get_parse_offset(Path::new(key)).await {
        Ok(offset) => Some(offset.byte_offset),
        Err(_) => None,
    }
}

pub(super) async fn write_ingest_frontier<S: TranscriptIngestStore>(
    store: &S,
    key: &str,
    previous: u64,
    advance: usize,
) -> bool {
    if advance == 0 {
        return false;
    }
    let processed = u64::try_from(advance).unwrap_or(u64::MAX);
    store
        .advance_parse_offset_monotonic(
            Path::new(key),
            ParseOffset {
                byte_offset: previous.saturating_add(processed),
                mtime: 0,
                file_id: 1,
            },
        )
        .await
        .is_ok()
}

pub(super) async fn read_codex_discovery_frontier<S: TranscriptIngestStore>(
    store: &S,
) -> TranscriptIngestResult<CodexDiscoveryFrontier> {
    let stored = store
        .get_parse_offset(Path::new(USER_INGEST_CODEX_HISTORY_FRONTIER_KEY))
        .await?;
    let epoch = store
        .get_parse_offset(Path::new(USER_INGEST_CODEX_HISTORY_EPOCH_KEY))
        .await?;
    CodexDiscoveryFrontier::from_parse_offsets(stored, epoch)
}

pub(super) async fn write_codex_discovery_frontier<S: TranscriptIngestStore>(
    store: &S,
    expected: CodexDiscoveryFrontier,
    frontier: CodexDiscoveryFrontier,
) -> TranscriptIngestResult<()> {
    let (frontier_offset, epoch_offset) = frontier.into_parse_offsets();
    let (expected_frontier, expected_epoch) = expected.into_parse_offsets();
    store
        .replace_parse_offset_pair(
            (
                Path::new(USER_INGEST_CODEX_HISTORY_FRONTIER_KEY),
                expected_frontier,
                frontier_offset,
            ),
            (
                Path::new(USER_INGEST_CODEX_HISTORY_EPOCH_KEY),
                expected_epoch,
                epoch_offset,
            ),
        )
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use tempfile::TempDir;
    use tracedecay_store::{
        ParseOffset, TranscriptStore, TranscriptStoreError, TranscriptStoreResult,
        TranscriptWriteBatch,
    };

    use super::{
        PROJECT_INGEST_PROVIDER_FRONTIER_KEY, USER_INGEST_PROVIDER_FRONTIER_KEY,
        default_ingest_pass_bounds, plan_provider_pass, plan_provider_rotation_admission,
        read_ingest_frontier, run_provider_pass,
    };
    use crate::observation::ObservationCancellation;
    use crate::runtime::SessionProvider;
    use crate::runtime::hosts::codex;
    use crate::runtime::ingest::failure::{
        IngestPassCoverage, IngestPassOutcome, ProviderRunOutcome, TranscriptCatchUpFailure,
    };
    use crate::runtime::ingest::provider::ProviderRunResult;
    use crate::runtime::source::{TranscriptDiscoveryBounds, spin_until_jsonl_change_settled};
    use crate::runtime::store_port::TranscriptIngestStore;
    use tracedecay_domain::{ObservationScopeV1, ProjectId};

    use super::{read_codex_discovery_frontier, write_codex_discovery_frontier};

    #[derive(Default)]
    struct RestartableStore {
        offsets: Mutex<BTreeMap<PathBuf, ParseOffset>>,
        fail_reads: AtomicBool,
        fail_writes: AtomicBool,
        writes: AtomicUsize,
    }

    impl TranscriptStore for RestartableStore {
        fn get_parse_offset(
            &self,
            cursor_path: &Path,
        ) -> impl std::future::Future<Output = TranscriptStoreResult<ParseOffset>> + Send {
            let result = if self.fail_reads.load(Ordering::Relaxed) {
                Err(TranscriptStoreError::Storage {
                    operation: "get_parse_offset",
                    source: Box::new(std::io::Error::other("injected frontier read failure")),
                })
            } else {
                Ok(*self
                    .offsets
                    .lock()
                    .expect("offset lock")
                    .get(cursor_path)
                    .unwrap_or(&ParseOffset::default()))
            };
            std::future::ready(result)
        }

        fn persist_transcript_batch(
            &self,
            batch: TranscriptWriteBatch,
        ) -> impl std::future::Future<Output = TranscriptStoreResult<()>> + Send {
            let (cursor_path, expected, next) = batch.into_parts();
            let mut offsets = self.offsets.lock().expect("offset lock");
            let actual = *offsets.get(&cursor_path).unwrap_or(&ParseOffset::default());
            let result = if self.fail_writes.load(Ordering::Relaxed) {
                Err(TranscriptStoreError::Storage {
                    operation: "persist_transcript_batch",
                    source: Box::new(std::io::Error::other("injected frontier write failure")),
                })
            } else if actual == expected {
                offsets.insert(cursor_path, next);
                self.writes.fetch_add(1, Ordering::Relaxed);
                Ok(())
            } else {
                Err(TranscriptStoreError::Conflict {
                    cursor_path,
                    expected,
                    actual,
                })
            };
            std::future::ready(result)
        }
    }

    impl TranscriptIngestStore for RestartableStore {
        fn replace_parse_offset_pair(
            &self,
            first: (&Path, ParseOffset, ParseOffset),
            second: (&Path, ParseOffset, ParseOffset),
        ) -> impl std::future::Future<Output = TranscriptStoreResult<()>> + Send {
            let mut offsets = self.offsets.lock().expect("offset lock");
            let first_actual = *offsets.get(first.0).unwrap_or(&ParseOffset::default());
            let second_actual = *offsets.get(second.0).unwrap_or(&ParseOffset::default());
            let result = if first_actual != first.1 {
                Err(TranscriptStoreError::Conflict {
                    cursor_path: first.0.to_path_buf(),
                    expected: first.1,
                    actual: first_actual,
                })
            } else if second_actual != second.1 {
                Err(TranscriptStoreError::Conflict {
                    cursor_path: second.0.to_path_buf(),
                    expected: second.1,
                    actual: second_actual,
                })
            } else {
                offsets.insert(first.0.to_path_buf(), first.2);
                offsets.insert(second.0.to_path_buf(), second.2);
                self.writes.fetch_add(1, Ordering::Relaxed);
                Ok(())
            };
            std::future::ready(result)
        }
    }

    #[tokio::test]
    async fn cancellation_after_capture_preserves_the_previous_rotation() {
        let store = RestartableStore::default();
        let selected = [SessionProvider::Kimi, SessionProvider::Pi];
        let mut bounds = default_ingest_pass_bounds();
        bounds.units_per_pass = 1;
        let plan = plan_provider_rotation_admission(selected.len(), 0, bounds);
        for cancelled in [true, false] {
            let cancellation = ObservationCancellation::default();
            let pass = run_provider_pass(&selected, &plan, bounds, &cancellation, |_, _| async {
                ProviderRunResult::provider(ProviderRunOutcome::bounded(
                    Default::default(),
                    1,
                    false,
                ))
            })
            .await;
            if cancelled {
                cancellation.cancel();
            }
            let outcome = pass
                .finish(
                    &store,
                    &ObservationScopeV1::Profile,
                    Some(0),
                    selected.len(),
                    &plan,
                    &cancellation,
                )
                .await;
            assert_eq!(outcome.scheduling_state_written, !cancelled);
            assert_eq!(
                outcome
                    .failures
                    .contains(&TranscriptCatchUpFailure::pass_cancelled()),
                cancelled
            );
            assert_eq!(outcome.units_completed, 1);
            assert_eq!(
                store.writes.load(Ordering::Relaxed),
                usize::from(!cancelled)
            );
        }
    }

    const ROTATION_PROVIDERS: [SessionProvider; 2] = [SessionProvider::Kimi, SessionProvider::Pi];

    #[derive(Clone, Copy)]
    enum Cancel {
        Never,
        BeforeCapture,
        AfterCapture,
    }

    fn rotation_scopes() -> [(ObservationScopeV1, &'static str); 2] {
        [
            (
                ObservationScopeV1::Profile,
                USER_INGEST_PROVIDER_FRONTIER_KEY,
            ),
            (
                ObservationScopeV1::Project {
                    project_id: ProjectId::new("scheduler-rotation").expect("project id"),
                },
                PROJECT_INGEST_PROVIDER_FRONTIER_KEY,
            ),
        ]
    }

    /// One catch-up pass the way a restarted daemon runs it: the rotation is
    /// read from the store alone, one of two providers is admitted, and the
    /// capture consumes no bytes, so only a rotation save can claim progress.
    async fn rotation_pass(
        store: &RestartableStore,
        scope: &ObservationScopeV1,
        key: &str,
        cancel: Cancel,
    ) -> (IngestPassOutcome, Vec<SessionProvider>) {
        let mut bounds = default_ingest_pass_bounds();
        bounds.units_per_pass = 1;
        let (frontier, plan) =
            match plan_provider_pass(store, key, ROTATION_PROVIDERS.len(), bounds).await {
                Ok(planned) => planned,
                Err(failed) => return (failed, Vec::new()),
            };
        let cancellation = ObservationCancellation::default();
        if matches!(cancel, Cancel::BeforeCapture) {
            cancellation.cancel();
        }
        let mut ran = Vec::new();
        let pass = run_provider_pass(
            &ROTATION_PROVIDERS,
            &plan,
            bounds,
            &cancellation,
            |provider, _| {
                ran.push(provider);
                async {
                    ProviderRunResult::provider(ProviderRunOutcome::bounded(
                        Default::default(),
                        0,
                        false,
                    ))
                }
            },
        )
        .await;
        if matches!(cancel, Cancel::AfterCapture) {
            cancellation.cancel();
        }
        let outcome = pass
            .finish(
                store,
                scope,
                Some(frontier),
                ROTATION_PROVIDERS.len(),
                &plan,
                &cancellation,
            )
            .await;
        (outcome, ran)
    }

    #[tokio::test]
    async fn unreadable_rotation_defers_every_selected_provider_until_recovery() {
        for (scope, key) in rotation_scopes() {
            let store = RestartableStore::default();
            store.fail_reads.store(true, Ordering::Relaxed);
            let (failed, ran) = rotation_pass(&store, &scope, key, Cancel::Never).await;
            assert!(ran.is_empty());
            assert_eq!(failed.units_admitted, 0);
            assert_eq!(
                failed.failures,
                [TranscriptCatchUpFailure::pass_frontier_unavailable()]
            );
            assert_eq!(
                failed.coverage,
                IngestPassCoverage::Partial { deferred_units: 2 }
            );
            assert!(failed.into_transcript_outcome().has_deferred_work());
            assert_eq!(store.writes.load(Ordering::Relaxed), 0);

            store.fail_reads.store(false, Ordering::Relaxed);
            let (recovered, ran) = rotation_pass(&store, &scope, key, Cancel::Never).await;
            assert_eq!(ran, [SessionProvider::Kimi]);
            assert!(recovered.scheduling_state_written);
        }
    }

    #[tokio::test]
    async fn a_failed_rotation_save_is_typed_claims_no_progress_and_recovers() {
        for (scope, key) in rotation_scopes() {
            let store = RestartableStore::default();
            store.fail_writes.store(true, Ordering::Relaxed);

            for attempt in 0..2 {
                let (outcome, ran) = rotation_pass(&store, &scope, key, Cancel::Never).await;
                assert_eq!(ran, [SessionProvider::Kimi], "{key} attempt {attempt}");
                assert!(
                    outcome
                        .failures
                        .contains(&TranscriptCatchUpFailure::pass_frontier_unavailable()),
                    "{key} attempt {attempt}: {:?}",
                    outcome.failures
                );
                assert!(!outcome.scheduling_state_written, "{key}");
                assert!(!outcome.coverage_advanced, "{key}");
                assert_eq!(
                    outcome.coverage,
                    IngestPassCoverage::Partial { deferred_units: 1 },
                    "{key}"
                );
                assert_eq!(store.writes.load(Ordering::Relaxed), 0, "{key}");
                assert_eq!(read_ingest_frontier(&store, key).await, Some(0), "{key}");
            }

            store.fail_writes.store(false, Ordering::Relaxed);
            let (recovered, ran) = rotation_pass(&store, &scope, key, Cancel::Never).await;
            assert_eq!(
                ran,
                [SessionProvider::Kimi],
                "{key}: the unsaved rotation must not skip the provider after restart"
            );
            assert!(
                recovered.failures.is_empty(),
                "{key}: {:?}",
                recovered.failures
            );
            assert!(recovered.scheduling_state_written, "{key}");
            assert!(recovered.coverage_advanced, "{key}");
            assert_eq!(read_ingest_frontier(&store, key).await, Some(1), "{key}");

            let (next, ran) = rotation_pass(&store, &scope, key, Cancel::Never).await;
            assert_eq!(ran, [SessionProvider::Pi], "{key}");
            assert!(next.scheduling_state_written, "{key}");
        }
    }

    #[tokio::test]
    async fn cancellation_preserves_the_rotation_across_restart_in_both_scopes() {
        for (scope, key) in rotation_scopes() {
            for cancel in [Cancel::BeforeCapture, Cancel::AfterCapture] {
                let store = RestartableStore::default();

                let (cancelled, ran) = rotation_pass(&store, &scope, key, cancel).await;
                assert_eq!(
                    ran.len(),
                    usize::from(matches!(cancel, Cancel::AfterCapture)),
                    "{key}"
                );
                assert!(
                    cancelled
                        .failures
                        .contains(&TranscriptCatchUpFailure::pass_cancelled()),
                    "{key}: {:?}",
                    cancelled.failures
                );
                assert!(!cancelled.coverage.is_complete(), "{key}");
                if matches!(scope, ObservationScopeV1::Project { .. }) {
                    assert!(
                        matches!(cancelled.coverage, IngestPassCoverage::Backpressured { .. }),
                        "{key}: {:?}",
                        cancelled.coverage
                    );
                    assert!(
                        cancelled
                            .failures
                            .contains(&TranscriptCatchUpFailure::pass_backpressured()),
                        "{key}"
                    );
                }
                assert!(!cancelled.scheduling_state_written, "{key}");
                assert!(!cancelled.coverage_advanced, "{key}");
                assert_eq!(store.writes.load(Ordering::Relaxed), 0, "{key}");
                assert_eq!(read_ingest_frontier(&store, key).await, Some(0), "{key}");

                let (recovered, ran) = rotation_pass(&store, &scope, key, Cancel::Never).await;
                assert_eq!(ran, [SessionProvider::Kimi], "{key}");
                assert!(
                    !recovered
                        .failures
                        .contains(&TranscriptCatchUpFailure::pass_cancelled()),
                    "{key}"
                );
                assert!(recovered.scheduling_state_written, "{key}");
                assert_eq!(read_ingest_frontier(&store, key).await, Some(1), "{key}");
            }
        }
    }

    fn write_dated_rollout(home: &Path, name: &str) -> PathBuf {
        let dir = home.join(".codex/sessions/2026/08/17");
        std::fs::create_dir_all(&dir).expect("session directory");
        let path = dir.join(format!("rollout-{name}.jsonl"));
        std::fs::write(&path, b"{}\n").expect("rollout");
        // Discovery proves a file unchanged only by a settled identity.
        spin_until_jsonl_change_settled(&path);
        path
    }

    #[tokio::test]
    async fn profile_codex_frontier_converges_beyond_budget_and_survives_restart() {
        let temp = TempDir::new().expect("tempdir");
        let mut expected = BTreeSet::new();
        for index in 0..41 {
            expected.insert(write_dated_rollout(temp.path(), &format!("{index:02}")));
        }
        let source = codex::CodexSource::with_home(temp.path());
        let bounds = TranscriptDiscoveryBounds::from_discovered_units(8);
        let store = RestartableStore::default();
        let mut covered = BTreeSet::new();
        let mut discovery_state = codex::CodexDiscoveryState::default();

        for _ in 0..128 {
            let frontier = read_codex_discovery_frontier(&store)
                .await
                .expect("read frontier");
            let pass = source
                .discover_transcript_paths_with_state(bounds, frontier, &mut discovery_state)
                .expect("discover");
            covered.extend(pass.report.paths.iter().cloned());
            write_codex_discovery_frontier(&store, frontier, pass.next_frontier)
                .await
                .expect("persist frontier");
            discovery_state.acknowledge();
            if pass.next_frontier.is_complete() {
                break;
            }
        }
        assert_eq!(covered, expected);

        let reloaded = read_codex_discovery_frontier(&store)
            .await
            .expect("reload frontier");
        assert!(reloaded.is_complete());
        let idle = codex::CodexSource::with_home(temp.path())
            .discover_transcript_paths_with_state(bounds, reloaded, &mut discovery_state)
            .expect("restart discovery");
        assert!(idle.report.paths.is_empty());
        let settled = expected
            .iter()
            .all(|path| spin_until_jsonl_change_settled(path));
        assert_eq!(idle.next_frontier.is_complete(), settled);
        // Production consumers acknowledge every delivered pass (idle ones
        // included); an unacknowledged pass replays verbatim on the next
        // discovery, which would mask the addition below.
        discovery_state.acknowledge();

        let added = write_dated_rollout(temp.path(), "after-restart");
        // Change detection restarts discovery through a validation sweep that
        // measures the corpus before it emits, so the addition is delivered
        // across the following bounded passes, not in the detection pass
        // itself.
        let awakened_source = codex::CodexSource::with_home(temp.path());
        let detection = awakened_source
            .discover_transcript_paths_with_state(bounds, reloaded, &mut discovery_state)
            .expect("addition detection");
        assert!(!detection.next_frontier.is_complete());
        write_codex_discovery_frontier(&store, reloaded, detection.next_frontier)
            .await
            .expect("persist detection frontier");
        discovery_state.acknowledge();
        let mut awakened_paths: BTreeSet<_> = detection.report.paths.iter().cloned().collect();
        for _ in 0..128 {
            let frontier = read_codex_discovery_frontier(&store)
                .await
                .expect("read awakened frontier");
            let pass = awakened_source
                .discover_transcript_paths_with_state(bounds, frontier, &mut discovery_state)
                .expect("addition discovery");
            awakened_paths.extend(pass.report.paths.iter().cloned());
            write_codex_discovery_frontier(&store, frontier, pass.next_frontier)
                .await
                .expect("persist awakened frontier");
            discovery_state.acknowledge();
            if pass.next_frontier.is_complete() {
                break;
            }
        }
        assert!(awakened_paths.contains(&added));
        assert!(
            read_codex_discovery_frontier(&store)
                .await
                .expect("final frontier")
                .is_complete()
        );
    }

    #[tokio::test]
    async fn profile_codex_frontier_read_error_performs_no_persistence() {
        let store = RestartableStore::default();
        store.fail_reads.store(true, Ordering::Relaxed);

        let error = read_codex_discovery_frontier(&store)
            .await
            .expect_err("a failed frontier read must not look complete");
        assert!(matches!(
            error,
            crate::runtime::source::TranscriptIngestError::Store(
                tracedecay_store::TranscriptStoreError::Storage {
                    operation: "get_parse_offset",
                    ..
                }
            )
        ));
        assert_eq!(store.writes.load(Ordering::Relaxed), 0);
    }
}
