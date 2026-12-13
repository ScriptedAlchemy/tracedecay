use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::ops::Range;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::PoisonError;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use futures_util::future::{FusedFuture, FutureExt};
use tokio::sync::{AcquireError, OwnedSemaphorePermit, Semaphore};
use tracedecay_lcm::LcmError;
use tracedecay_store::{
    SessionRefreshBeginOrJoinRequestV1, SessionRefreshCompletionRequestV1,
    SessionRefreshDispositionV1, SessionRefreshFailureRequestV1, SessionRefreshFrontierV1,
    SessionRefreshProgressV1, SessionRefreshStore, SessionStoreError, SessionStoreResult,
};

use super::history::{
    SessionHistoricalCapacityRelease, SessionHistoricalIngestOutcome,
    SharedSessionHistoricalIngestor,
};
use super::projector::{
    SessionTemporalRefreshEffect, SessionTemporalRefreshPolicy, SessionTemporalRefreshProjector,
    SessionTemporalRefreshProjectorError, SessionTemporalRefreshProjectorErrorClass,
    durable_projector_failure_code, zero_refresh_coverage,
};
use super::registry::{SessionTemporalRefreshPassReport, session_refresh_retry_delay};
use super::wake::{
    HISTORY_INGESTOR_MISSING_REASON, PendingBeginRequestGuard, RecoverySelectionGuard,
    SessionProjectionJoin, SessionTemporalRefreshWakeState, TerminalAttemptGuard,
};
use tracedecay_global_db::{RegisteredGlobalDb, RegisteredGlobalDbLeaseV1};
use tracedecay_runtime_core::db::engine::Error as EngineError;
use tracedecay_runtime_core::native_runtime::{self, TimeoutError};
use tracedecay_session_temporal_store::{
    SessionRefreshBeginBatchItemV1, SessionRefreshBeginBatchOutcomeV1, SessionRefreshBeginPlanV1,
    SessionRefreshCompletionStage, SessionRefreshRecoveryV1, SessionRefreshRestartStateV1,
    SessionTemporalAccess, SessionTemporalStore, relations::SessionRelationProjection,
};
use tracedecay_sessions::serving::SessionProjectionWorkerRetryClass;

const HISTORY_IDLE_RECHECK_INTERVAL: Duration = Duration::from_mins(1);

// Only use the one-minute discovery cadence when historical ingest can run.
// During terminal backoff a minute-by-minute timer would schedule suppressed
// history passes, which can still wake unrelated summary convergence. External
// projection/cancellation wakes remain independently selectable.
pub(super) fn history_idle_recheck_at(now: Instant, blocked_until: Option<Instant>) -> Instant {
    let discovery_at = now + HISTORY_IDLE_RECHECK_INTERVAL;
    blocked_until.map_or(discovery_at, |until| until.max(discovery_at))
}

/// A history refresh's outcome and the release its next pass waits on.
type HistoryPassReport = (SessionHistoricalIngestOutcome, Option<HistoryRelease>);

fn history_allows_summary_convergence(outcome: Option<SessionHistoricalIngestOutcome>) -> bool {
    !outcome
        .as_ref()
        .is_some_and(SessionHistoricalIngestOutcome::needs_another_pass)
}

/// What a pass may spend its historical-work admission on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LcmConvergenceAdmission {
    /// Historical continuation owns the pass outright.
    Deferred,
    /// The raw frontier is terminal for now, so derived convergence takes the
    /// shared admission permit for one bounded page.
    Admitted,
}

/// Decides what one pass owes retained LCM convergence.
///
/// Deferring derived summaries to historical continuation is deliberate: a
/// model call placed between source windows delays both project and profile
/// readiness.
fn lcm_convergence_admission(
    outcome: Option<SessionHistoricalIngestOutcome>,
) -> LcmConvergenceAdmission {
    if history_allows_summary_convergence(outcome) {
        LcmConvergenceAdmission::Admitted
    } else {
        LcmConvergenceAdmission::Deferred
    }
}

/// Typed deferral reported when the daemon-wide historical-ingest admission
/// has no free permit. The worker retries once a permit is released while
/// projection serving continues unblocked.
pub(super) const HISTORY_ADMISSION_SATURATED_REASON: &str = "history_admission_saturated";

/// How the worker schedules the pass after one that still needs history.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HistoryContinuation {
    /// The window committed coverage and yielded. Run the next window now.
    Immediate,
    /// The pass needs another window but committed nothing. Wait for the
    /// capacity it was refused to be released.
    AwaitRelease,
    /// History does not need another pass.
    Settled,
}

/// A window that committed coverage resumes from it immediately, whether it
/// yielded as pending or as retryable backpressure. Re-running a window that
/// committed nothing would only re-read the same sources, so it waits for a
/// release instead.
fn history_continuation(outcome: Option<SessionHistoricalIngestOutcome>) -> HistoryContinuation {
    match outcome {
        Some(outcome) if outcome.needs_another_pass() && outcome.made_progress() => {
            HistoryContinuation::Immediate
        }
        Some(outcome) if outcome.needs_another_pass() => HistoryContinuation::AwaitRelease,
        _ => HistoryContinuation::Settled,
    }
}

/// Only an actually executed, unblocked history pass clears terminal backoff.
/// A suppressed wake has no evidence of recovery; a blocked pass may have
/// advanced healthy providers while the corrupt one remains blocked.
/// Conversely, a completed, pending, or retryable pass may clear the terminal
/// blocker without committing a source row.
fn clears_blocked_history_backoff(
    outcome: Option<&SessionHistoricalIngestOutcome>,
    release: Option<&HistoryRelease>,
) -> bool {
    // Admission refusal returns Retryable without ever running the ingestor.
    // Only a held history capacity subscription proves that a pass executed.
    matches!(release, Some(HistoryRelease::Capacity(_)))
        && matches!(
            outcome,
            Some(
                SessionHistoricalIngestOutcome::Complete
                    | SessionHistoricalIngestOutcome::Pending { .. }
                    | SessionHistoricalIngestOutcome::Retryable { .. }
            )
        )
}

/// What a history pass that committed nothing waits on before it runs again.
type HistoryAdmissionWait =
    Pin<Box<dyn Future<Output = Result<OwnedSemaphorePermit, AcquireError>> + Send>>;

enum HistoryRelease {
    /// The daemon-wide historical admission had no free permit. The owned
    /// waiter preserves this worker's FIFO turn across projection wakes.
    Admission(HistoryAdmissionWait),
    /// The pass ran and reported capacity it could not get.
    Capacity(SessionHistoricalCapacityRelease),
}

impl HistoryRelease {
    fn admission(admission: &Arc<Semaphore>) -> Self {
        Self::Admission(Box::pin(Arc::clone(admission).acquire_owned()))
    }

    /// Resolves once the refused capacity frees. Repeated polling must never
    /// register a new waiter behind profiles that arrived after this worker.
    async fn released(&mut self) -> Option<OwnedSemaphorePermit> {
        match self {
            Self::Admission(wait) => match wait.as_mut().await {
                Ok(permit) => Some(permit),
                Err(_) => std::future::pending().await,
            },
            Self::Capacity(release) => {
                release.released().await;
                None
            }
        }
    }
}

/// What the worker does after one pass while history still owes another window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WindowFollowUp {
    /// The admitted window is not searchable yet. Run another projection pass
    /// before opening the next history window.
    PublishBeforeNextHistory,
    /// Publication finished or stalled. Open the next history window now.
    ContinueHistory,
    /// The history window made no progress. Wait for a release.
    AwaitHistoryRelease,
    /// History does not own the next pass.
    Settle,
}

fn projection_published_work(report: &SessionTemporalRefreshPassReport) -> bool {
    report.begun > 0
        || report.joined > 0
        || report.projected_batches > 0
        || report.completed > 0
        || report.failed > 0
}

fn projection_still_unpublished(report: &SessionTemporalRefreshPassReport) -> bool {
    report.backlog.is_some_and(|backlog| backlog > 0) || report.saturated
}

/// An in-scope Codex window becomes searchable only after its projection
/// backlog reaches an active generation. The next history window, which on a
/// large corpus is the out-of-scope cursor sweep, waits until that publish
/// finishes or a projection pass stops moving.
fn window_follow_up(
    history: HistoryContinuation,
    publication_pending: bool,
    projection_moved: bool,
    holding: bool,
) -> WindowFollowUp {
    // A newest-day yield is often `Retryable` backpressure that committed
    // nothing, so it waits for a release rather than continuing. Waiting before
    // the projection backlog is published hands the worker back to the
    // out-of-scope cursor sweep with the newest day still on a building
    // generation. The release wait applies only when this pass did not move
    // that backlog.
    let owed = publication_pending
        && projection_moved
        && match history {
            HistoryContinuation::Immediate | HistoryContinuation::AwaitRelease => true,
            HistoryContinuation::Settled => holding,
        };
    if owed {
        return WindowFollowUp::PublishBeforeNextHistory;
    }
    match history {
        HistoryContinuation::Immediate => WindowFollowUp::ContinueHistory,
        HistoryContinuation::AwaitRelease => WindowFollowUp::AwaitHistoryRelease,
        HistoryContinuation::Settled if holding => WindowFollowUp::ContinueHistory,
        HistoryContinuation::Settled => WindowFollowUp::Settle,
    }
}

pub(super) async fn run_session_temporal_refresh_scheduler(
    database: RegisteredGlobalDbLeaseV1,
    state: Arc<SessionTemporalRefreshWakeState>,
    projector: Arc<dyn SessionTemporalRefreshProjector>,
    history: Arc<std::sync::RwLock<Option<SharedSessionHistoricalIngestor>>>,
    history_admission: Arc<tokio::sync::Semaphore>,
    policy: SessionTemporalRefreshPolicy,
) {
    // A Blocked outcome is terminal per host (for example
    // `projection_store_corrupt`, retryable=false upstream): the same pass
    // over the same broken store re-fails identically on every wake. Back
    // the history pass off exponentially instead of re-reading the store at
    // full cadence; any progressing pass clears it.
    const BLOCKED_HISTORY_BACKOFF_FLOOR: Duration = Duration::from_secs(60);
    const BLOCKED_HISTORY_BACKOFF_CAP: Duration = Duration::from_secs(60 * 60);
    let mut blocked_history_attempts = 0u32;
    let mut blocked_history_until: Option<Instant> = None;
    let mut retry_attempt = 0u32;
    let mut summary_retry_attempt = 0u32;
    let mut summary_recheck = false;
    let mut history_release = None;
    let mut granted_history_admission = None;
    let mut projection_joins: Vec<SessionProjectionJoin> = Vec::new();
    let live_projection = LiveProjection {
        database: &database,
        state: &state,
        projector: projector.as_ref(),
        policy,
    };
    let _instrumentation = SessionTemporalRefreshWorkerInstrumentation::new(&state);
    // The registry marks a newly admitted worker running. A replacement keeps
    // its recovery blocker until a pass succeeds; spawning alone has not
    // established that the durable backlog can make progress again.
    loop {
        if state.cancelled.load(Ordering::Acquire) {
            return;
        }
        loop {
            // Busy before any wake is consumed: a waiter must never see its
            // wake taken while the worker still reads idle.
            state.mark_worker_busy();
            let mut history_requested = state.take_historical_dirty();
            // A pending historical admission already owns this source wake.
            // Reattempting try_acquire would discard its FIFO queue position.
            if state.history_retry_pending()
                && matches!(history_release.as_ref(), Some(HistoryRelease::Admission(_)))
                && granted_history_admission.is_none()
            {
                history_requested = false;
            }
            // A wake that arrives while the admitted window is still
            // unpublished must not start the next history window. Publish
            // the newest day before admitting the out-of-scope cursor sweep.
            let holding_projection = state.history_held_for_projection();
            if holding_projection {
                history_requested = false;
            }
            // A history window polls live projection alongside ingest, so leave
            // its dirty flag available until that work can actually start.
            let mut projection_requested =
                !history_requested && (state.take_dirty() || holding_projection);
            if !projection_requested && !history_requested && !summary_recheck {
                break;
            }
            summary_recheck = false;
            state.begin_pass();
            if projection_requested || history_requested {
                state.pass_count.fetch_add(1, Ordering::AcqRel);
            }
            // A granted turn this iteration does not spend on history is
            // returned before the summary page queues for a permit of its own.
            let history_suppressed = history_requested
                && blocked_history_until.is_some_and(|until| Instant::now() < until);
            let granted = granted_history_admission
                .take()
                .filter(|_| history_requested && !history_suppressed);
            let mut report = SessionTemporalRefreshPassReport::default();
            let history_outcome = if history_requested && !history_suppressed {
                let history_pass: Pin<Box<dyn Future<Output = HistoryPassReport> + Send + '_>> =
                    Box::pin(session_history_refresh(
                        &history,
                        &history_admission,
                        granted,
                        &state,
                    ));
                let history_pass = tracing::Instrument::instrument(
                    history_pass,
                    tracing::trace_span!("daemon.scheduler.session_temporal.history"),
                )
                .fuse();
                tokio::pin!(history_pass);
                // A hook can arrive before or during this source window. Keep the
                // admitted ingestor running while publishing its already-durable input.
                let Some(((outcome, release), _)) = live_projection
                    .wait_for(
                        &mut history_pass,
                        &mut projection_joins,
                        &mut report,
                        BackgroundStage::History,
                    )
                    .await
                else {
                    // Retirement owns this join. Cancellation has signalled the
                    // ingestor, but its store and admission stay leased until it exits.
                    if !history_pass.is_terminated() {
                        history_pass.await;
                    }
                    return;
                };
                history_release = release;
                if matches!(history_release.as_ref(), Some(HistoryRelease::Admission(_))) {
                    // Refusal owns the waiter before publication starts.
                    // Projection retries must not strand it by skipping the
                    // normal history-release follow-up branch.
                    state.update_history_retry_state(true);
                }
                Some(outcome)
            } else {
                None
            };
            // A wake that lands after this pass started is served by its
            // projection instead of a pass of its own.
            if state.take_dirty() {
                projection_requested = true;
                state.pass_count.fetch_add(1, Ordering::AcqRel);
            }
            if let Some(outcome) = &history_outcome {
                match (outcome, history_release.as_ref()) {
                    (
                        SessionHistoricalIngestOutcome::Retryable { reason_code, .. },
                        Some(HistoryRelease::Admission(_)),
                    ) => state.record_history_admission_refusal(reason_code),
                    _ => state.record_history_outcome(outcome.clone()),
                }
            }
            if matches!(
                history_outcome,
                Some(SessionHistoricalIngestOutcome::Cancelled)
            ) || state.cancelled.load(Ordering::Acquire)
            {
                return;
            }
            match &history_outcome {
                Some(SessionHistoricalIngestOutcome::Retryable { reason_code, .. }) => {
                    tracing::debug!(
                        reason_code,
                        "retained historical session ingest pass will retry"
                    );
                }
                Some(SessionHistoricalIngestOutcome::Blocked { reason_code, .. })
                    if reason_code == HISTORY_INGESTOR_MISSING_REASON =>
                {
                    // No provider pass ran. Mounting its owner supplies the
                    // missing authority and wakes the already accepted work;
                    // terminal source backoff must not suppress that wake.
                    tracing::debug!(
                        reason_code,
                        "historical session ingest awaits a mounted ingestor"
                    );
                }
                Some(SessionHistoricalIngestOutcome::Blocked { reason_code, .. }) => {
                    blocked_history_attempts = blocked_history_attempts.saturating_add(1);
                    let backoff = BLOCKED_HISTORY_BACKOFF_FLOOR
                        .saturating_mul(1_u32 << blocked_history_attempts.saturating_sub(1).min(6))
                        .min(BLOCKED_HISTORY_BACKOFF_CAP);
                    blocked_history_until = Some(Instant::now() + backoff);
                    if blocked_history_attempts == 1 {
                        tracing::error!(
                            reason_code,
                            retry_after_secs = backoff.as_secs(),
                            "retained historical session ingest is blocked; backing off and retrying hourly at most until the store heals or is rebuilt"
                        );
                    } else {
                        tracing::warn!(
                            reason_code,
                            attempt = blocked_history_attempts,
                            retry_after_secs = backoff.as_secs(),
                            "retained historical session ingest is blocked; history passes back off"
                        );
                    }
                }
                Some(
                    SessionHistoricalIngestOutcome::Complete
                    | SessionHistoricalIngestOutcome::Pending { .. }
                    | SessionHistoricalIngestOutcome::Cancelled,
                )
                | None => {}
            }
            let history_requires_projection = matches!(
                history_outcome,
                Some(SessionHistoricalIngestOutcome::Complete)
            ) || history_outcome
                .as_ref()
                .is_some_and(SessionHistoricalIngestOutcome::made_progress);
            // A nonblocked attempt clears old terminal backoff even when it
            // committed no new rows. A suppressed wake or progress by healthy
            // providers while another remains Blocked cannot clear it.
            if clears_blocked_history_backoff(history_outcome.as_ref(), history_release.as_ref()) {
                blocked_history_attempts = 0;
                blocked_history_until = None;
            }
            if projection_requested || state.has_requests() || history_requires_projection {
                let projection: Pin<
                    Box<dyn Future<Output = SessionTemporalRefreshPassReport> + Send + '_>,
                > = Box::pin(session_projection_refresh(
                    &database,
                    &state,
                    projector.as_ref(),
                    policy,
                    &mut projection_joins,
                ));
                let pass = tracing::Instrument::instrument(
                    projection,
                    tracing::trace_span!("daemon.scheduler.session_temporal.projection"),
                );
                tokio::pin!(pass);
                report = tokio::select! {
                    biased;
                    () = tracing::Instrument::instrument(state.wait_for_cancellation(), tracing::trace_span!("daemon.scheduler.session_temporal.projection_cancel")) => return,
                    report = &mut pass => report,
                };
            }
            if state.cancelled.load(Ordering::Acquire) {
                return;
            }
            let holding_publication = state.history_held_for_projection();
            // A projection-only iteration that is finishing the admitted window
            // must not spend the pass on summary convergence. History did not
            // run, so the real outcome is `None`, which would otherwise admit
            // the full page.
            let convergence_outcome = if holding_publication && history_outcome.is_none() {
                Some(SessionHistoricalIngestOutcome::Pending {
                    made_progress: true,
                })
            } else {
                history_outcome.clone()
            };
            let mut convergence_admission = lcm_convergence_admission(convergence_outcome);
            // A queued historical turn belongs to this worker even while
            // projection publication runs. No second summary acquisition or
            // fresh historical attempt may overtake that owned waiter.
            let historical_admission_queued =
                matches!(history_release.as_ref(), Some(HistoryRelease::Admission(_)))
                    && granted_history_admission.is_none();
            if historical_admission_queued {
                convergence_admission = LcmConvergenceAdmission::Deferred;
            }
            let history_needs_another_pass =
                !matches!(convergence_admission, LcmConvergenceAdmission::Admitted);
            // Finish the temporal generation before spending the next pass on
            // derived summaries. In particular, waiting for summary admission
            // must not strand a live hook's partially published projection.
            // The bounded predecessor rewrite retains its history fairness
            // turn; it performs no model call.
            if matches!(convergence_admission, LcmConvergenceAdmission::Admitted)
                && (report.retry_class.is_some()
                    || (projection_still_unpublished(&report)
                        && (projection_published_work(&report)
                            || (!projection_joins.is_empty() && report.discovery_advanced))))
            {
                // A retryable projection has not settled its generation. Retry
                // publication before competing for summary admission, even
                // when this attempt committed no progress.
                convergence_admission = LcmConvergenceAdmission::Deferred;
            }
            let (
                summary_convergence_made_progress,
                summary_convergence_has_more,
                summary_retry_delay,
            ) = match convergence_admission {
                LcmConvergenceAdmission::Deferred => {
                    // Historical continuation or temporal publication owns the
                    // next bounded pass. Summaries can run after those frontiers
                    // settle without delaying live projection joins.
                    (false, false, None)
                }
                LcmConvergenceAdmission::Admitted => {
                    // Queue through the semaphore's fair async admission even when a
                    // permit appears immediately available. A retrying profile must
                    // not use `try_acquire` to jump ahead of profiles already waiting
                    // for the shared historical-work budget.
                    let admission = history_admission.acquire();
                    tokio::pin!(admission);
                    let registered = tokio::select! {
                        biased;
                        () = tracing::Instrument::instrument(state.wait_for_cancellation(), tracing::trace_span!("daemon.scheduler.lcm_summary.admission_cancel")) => return,
                        permit = &mut admission => Some(permit),
                        () = tokio::task::yield_now() => None,
                    };
                    let summary_admission = if let Some(permit) = registered {
                        permit
                    } else {
                        // The acquisition future has now been polled and joined the
                        // semaphore's FIFO queue. Only then advertise idle so an
                        // observer cannot release permits before this worker is
                        // registered to receive one.
                        state.mark_worker_idle();
                        state.idle.notify_waiters();
                        let Some((permit, _)) = live_projection
                            .wait_for(
                                &mut admission,
                                &mut projection_joins,
                                &mut report,
                                BackgroundStage::SummaryAdmission,
                            )
                            .await
                        else {
                            return;
                        };
                        state.mark_worker_busy();
                        permit
                    };
                    let Ok(summary_admission) = summary_admission else {
                        tracing::warn!(
                            "retained LCM summary convergence admission closed; worker stopped"
                        );
                        return;
                    };
                    let summary_result = {
                        let permit = summary_admission;
                        let page: Pin<
                            Box<
                                dyn Future<
                                        Output = Result<
                                            crate::lcm_summary_convergence::LcmSummaryConvergencePage,
                                            LcmError,
                                        >,
                                    > + Send,
                            >,
                        > = Box::pin(
                            crate::lcm_summary_convergence::run_summary_convergence_page(
                                database.clone(),
                                crate::lcm_summary_convergence::LCM_SUMMARY_CONVERGENCE_PAGE_LIMIT,
                            ),
                        );
                        tokio::pin!(page);
                        let Some((result, recheck)) = live_projection
                            .wait_for(
                                &mut page,
                                &mut projection_joins,
                                &mut report,
                                BackgroundStage::SummaryPage,
                            )
                            .await
                        else {
                            return;
                        };
                        drop(permit);
                        summary_recheck = recheck;
                        result
                    };
                    match summary_result {
                        Ok(page) => {
                            summary_retry_attempt = 0;
                            (
                                !page.sessions.is_empty()
                                    || page.backfill_rows_scanned > 0
                                    || page.parked_rows_requeued > 0
                                    || page.relation_receipts_processed > 0,
                                page.has_more,
                                page.next_retry_delay,
                            )
                        }
                        Err(LcmError::Cancelled) => return,
                        Err(error @ LcmError::ProfileResetRequired { .. }) => {
                            tracing::error!(
                                %error,
                                "retained LCM summary convergence is permanently blocked"
                            );
                            (false, false, None)
                        }
                        Err(error) => {
                            let class = if matches!(error, LcmError::DeadlineExceeded) {
                                SessionProjectionWorkerRetryClass::Deadline
                            } else {
                                SessionProjectionWorkerRetryClass::Storage
                            };
                            summary_retry_attempt = summary_retry_attempt.saturating_add(1);
                            tracing::warn!(
                                %error,
                                ?class,
                                "retained LCM summary convergence page will retry"
                            );
                            (
                                false,
                                false,
                                Some(session_refresh_retry_delay(class, summary_retry_attempt)),
                            )
                        }
                    }
                }
            };
            if state.cancelled.load(Ordering::Acquire) {
                return;
            }
            let made_progress = report.begun > 0
                || report.projected_batches > 0
                || report.completed > 0
                || report.failed > 0
                || report.cancelled > 0
                || history_outcome
                    .as_ref()
                    .is_some_and(SessionHistoricalIngestOutcome::made_progress)
                || summary_convergence_made_progress;
            if let Some(backlog) = report.backlog {
                state.record_pass(
                    backlog.saturating_add(usize::from(history_needs_another_pass)),
                    made_progress,
                );
            }
            if let Some(class) = report.retry_class {
                retry_attempt = retry_attempt.saturating_add(1);
                tracing::warn!(
                    ?class,
                    retry_attempt,
                    error = report.last_error.as_deref(),
                    "session temporal refresh pass will retry"
                );
                state.mark_recovering(class.into(), class);
                state.requeue_projection();
                let retry_delay = session_refresh_retry_delay(class, retry_attempt);
                tokio::select! {
                    () = tracing::Instrument::instrument(state.wait_for_cancellation(), tracing::trace_span!("daemon.scheduler.session_temporal.retry_cancel")) => return,
                    () = tracing::Instrument::instrument(state.wake.notified(), tracing::trace_span!("daemon.scheduler.session_temporal.wake_wait")) => {}
                    fired = tracing::Instrument::instrument(native_runtime::sleep_until(Instant::now() + retry_delay), tracing::trace_span!("daemon.scheduler.session_temporal.retry_wait")) => {
                        if stop_without_timer(fired) {
                            return;
                        }
                    }
                }
            } else if history_needs_another_pass {
                state.mark_running();
                retry_attempt = 0;
                // A projection retry does not run history, but the refused
                // admission still owns its next turn. Keep that continuation
                // while publishing the retried operation's remaining batches
                // and completion instead of settling after its first progress.
                let continuation = if historical_admission_queued {
                    HistoryContinuation::AwaitRelease
                } else {
                    history_continuation(history_outcome)
                };
                match window_follow_up(
                    continuation,
                    projection_still_unpublished(&report),
                    projection_published_work(&report)
                        || (!projection_joins.is_empty() && report.discovery_advanced),
                    holding_publication,
                ) {
                    // The admitted window is not searchable until this backlog
                    // is published. Opening the next history window first is
                    // the out-of-scope cursor sweep, and search stays empty
                    // until that sweep ends.
                    WindowFollowUp::PublishBeforeNextHistory => {
                        state.hold_history_for_projection();
                        // Publication is not permission to discard an already
                        // refused admission turn; it resumes after projection.
                        state.update_history_retry_state(historical_admission_queued);
                        state.requeue_projection();
                        tokio::task::yield_now().await;
                    }
                    WindowFollowUp::ContinueHistory => {
                        state.release_history_for_projection();
                        if historical_admission_queued {
                            // The queued release, not a fresh history wake,
                            // owns the next pass after publication settles.
                            state.update_history_retry_state(true);
                        } else {
                            state.update_history_retry_state(false);
                            state.wake_history();
                        }
                    }
                    WindowFollowUp::AwaitHistoryRelease => {
                        state.release_history_for_projection();
                        state.update_history_retry_state(true);
                    }
                    WindowFollowUp::Settle => {}
                }
            } else {
                state.release_history_for_projection();
                if history_outcome.is_some() {
                    state.update_history_retry_state(false);
                }
                state.mark_running();
                retry_attempt = 0;
                if state.has_requests()
                    || report.begun > 0
                    || report.saturated
                    || report.projected_batches > 0
                    || summary_convergence_has_more
                {
                    state.requeue_projection();
                    tokio::task::yield_now().await;
                } else if let Some(delay) = summary_retry_delay {
                    state.requeue_projection();
                    tokio::select! {
                        () = tracing::Instrument::instrument(state.wait_for_cancellation(), tracing::trace_span!("daemon.scheduler.lcm_summary.retry_cancel")) => return,
                        () = tracing::Instrument::instrument(state.wake.notified(), tracing::trace_span!("daemon.scheduler.lcm_summary.retry_wake")) => {}
                        fired = tracing::Instrument::instrument(native_runtime::sleep_until(Instant::now() + delay), tracing::trace_span!("daemon.scheduler.lcm_summary.retry_wait")) => {
                            if stop_without_timer(fired) {
                                return;
                            }
                        }
                    }
                }
            }
        }
        state.observe_quiescence();
        let awaiting_admission = state.history_retry_pending()
            && matches!(history_release.as_ref(), Some(HistoryRelease::Admission(_)));
        let release = tracing::Instrument::instrument(
            async {
                match history_release.as_mut() {
                    Some(release) if state.history_retry_pending() => release.released().await,
                    _ => std::future::pending().await,
                }
            },
            tracing::trace_span!("daemon.scheduler.session_temporal.history_release_wait"),
        );
        tokio::pin!(release);
        // Poll the release wait once so a refused pass joins the admission's
        // FIFO queue before the worker reads idle: an observer that frees a
        // permit once it sees idle must find this worker queued for it.
        let granted_at_once = tokio::select! {
            biased;
            granted = &mut release => Some(granted),
            () = tokio::task::yield_now() => None,
        };
        state.mark_worker_idle();
        state.idle.notify_waiters();
        if let Some(granted) = granted_at_once {
            granted_history_admission = granted;
            state.update_history_retry_state(false);
            state.wake_history();
            continue;
        }
        loop {
            let wake = tracing::Instrument::instrument(
                state.wake.notified(),
                tracing::trace_span!("daemon.scheduler.session_temporal.wake_wait"),
            );
            if state.has_pending_work() {
                break;
            }
            let history_idle_deadline =
                history_idle_recheck_at(Instant::now(), blocked_history_until);
            tokio::select! {
                () = tracing::Instrument::instrument(state.wait_for_cancellation(), tracing::trace_span!("daemon.scheduler.session_temporal.idle_cancel")) => return,
                // Every wake sets its work flag first, so a wake without work
                // is a stale permit whose work a pass already took. Waiting
                // on keeps a refused pass's place in the admission queue.
                () = wake => {
                    if state.has_pending_work() {
                        break;
                    }
                }
                granted = &mut release => {
                    granted_history_admission = granted;
                    state.update_history_retry_state(false);
                    state.wake_history();
                    break;
                }
                // Ordinary source discovery retains its one-minute cadence.
                // While history owns a queued admission turn, discover only
                // projection work: a redundant history retry would surrender
                // that queue position. Terminal blockers retain their backoff.
                fired = tracing::Instrument::instrument(native_runtime::sleep_until(history_idle_deadline), tracing::trace_span!("daemon.scheduler.session_temporal.history_idle_wait")), if state.history_recheck_enabled() => {
                    if stop_without_timer(fired) {
                        return;
                    }
                    if awaiting_admission {
                        state.wake();
                    } else {
                        state.update_history_retry_state(false);
                        if history
                            .read()
                            .unwrap_or_else(PoisonError::into_inner)
                            .is_some()
                        {
                            state.wake_history();
                        }
                    }
                    break;
                }
            }
        }
    }
}

/// Without a timer every retry or idle wait would return at once and the
/// worker would spin, so an unavailable timer stops it.
fn stop_without_timer(fired: Result<(), String>) -> bool {
    let Err(error) = fired else {
        return false;
    };
    tracing::error!(%error, "session temporal refresh worker stopped without a native timer");
    true
}

/// Records a deadline wait that ended without its work. An elapsed deadline
/// retries; an unavailable timer is terminal because the retry needs it too.
fn record_deadline_failure(
    report: &mut SessionTemporalRefreshPassReport,
    stage: &str,
    error: TimeoutError,
) {
    match error {
        TimeoutError::Elapsed => {
            report.last_error = Some(format!("{stage}_deadline_exceeded"));
            report.deadline_errors += 1;
            report.observe_retry(SessionProjectionWorkerRetryClass::Deadline);
        }
        TimeoutError::TimerUnavailable(error) => {
            report.last_error = Some(format!("{stage}_timer_unavailable: {error}"));
            report.terminal_errors += 1;
        }
    }
}

struct SessionTemporalRefreshWorkerInstrumentation<'a> {
    state: &'a SessionTemporalRefreshWakeState,
}

impl<'a> SessionTemporalRefreshWorkerInstrumentation<'a> {
    fn new(state: &'a SessionTemporalRefreshWakeState) -> Self {
        Self { state }
    }
}

impl Drop for SessionTemporalRefreshWorkerInstrumentation<'_> {
    fn drop(&mut self) {
        stop_worker(self.state);
    }
}

fn stop_worker(state: &SessionTemporalRefreshWakeState) {
    state.clear_worker_activity_instrumentation();
}

/// Runs one historical ingest pass under the daemon-wide bounded admission.
///
/// The permit is held for the whole pass, so at most
/// `MAX_CONCURRENT_HISTORICAL_INGEST_PASSES` passes run concurrently across
/// every mounted project and the profile. A saturated admission defers this
/// worker's pass as typed retryable state rather than queueing behind it:
/// the worker's projection serving continues while the release wait queues
/// for a permit, and the next pass runs under the permit that wait was
/// `granted`. The capacity-release signals are subscribed before the pass
/// runs, so a release during it is not lost.
async fn session_history_refresh(
    history: &Arc<std::sync::RwLock<Option<SharedSessionHistoricalIngestor>>>,
    admission: &Arc<Semaphore>,
    granted: Option<OwnedSemaphorePermit>,
    state: &SessionTemporalRefreshWakeState,
) -> HistoryPassReport {
    let history = history
        .read()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    match history {
        Some(history) => {
            let Some(_permit) = granted.or_else(|| Arc::clone(admission).try_acquire_owned().ok())
            else {
                return (
                    SessionHistoricalIngestOutcome::Retryable {
                        reason_code: HISTORY_ADMISSION_SATURATED_REASON.to_owned(),
                        made_progress: false,
                    },
                    Some(HistoryRelease::admission(admission)),
                );
            };
            let release = history.capacity_release();
            let pass = history.run_pass().await;
            state.record_history_pass(&pass);
            (pass.outcome, Some(HistoryRelease::Capacity(release)))
        }
        None => (
            SessionHistoricalIngestOutcome::Blocked {
                reason_code: HISTORY_INGESTOR_MISSING_REASON.to_owned(),
                made_progress: false,
            },
            None,
        ),
    }
}

async fn session_projection_refresh(
    database: &RegisteredGlobalDbLeaseV1,
    state: &Arc<SessionTemporalRefreshWakeState>,
    projector: &dyn SessionTemporalRefreshProjector,
    policy: SessionTemporalRefreshPolicy,
    joins: &mut Vec<SessionProjectionJoin>,
) -> SessionTemporalRefreshPassReport {
    joins.retain(|join| !join.completion.is_closed());
    joins.extend(state.take_projection_joins());
    let access = SessionTemporalAccess::new(database.as_ref());
    capture_projection_targets(&access, joins).await;
    let report = run_session_temporal_refresh_pass(database, state, projector, policy).await;
    if state.cancelled.load(Ordering::Acquire) {
        return report;
    }
    let result = if report.failed > 0 || report.cancelled > 0 || report.terminal_errors > 0 {
        Some(false)
    } else if report.backlog == Some(0)
        && !report.saturated
        && report.retry_class.is_none()
        && report.retryable_errors == 0
        && report.deadline_errors == 0
        && report.deferred == 0
        && !state.has_requests()
    {
        Some(true)
    } else {
        None
    };
    settle_projection_joins(&access, joins, &report, result).await;
    report
}

async fn capture_projection_targets(
    access: &SessionTemporalAccess<'_, RegisteredGlobalDb>,
    joins: &mut Vec<SessionProjectionJoin>,
) {
    let mut frontiers = HashMap::new();
    for mut join in std::mem::take(joins) {
        if let Some(session_id) = &join.session_id
            && join.observed_through.is_none()
        {
            if let std::collections::hash_map::Entry::Vacant(entry) =
                frontiers.entry(session_id.clone())
            {
                let frontier = access
                    .session_temporal_publication_result(session_id)
                    .await
                    .map(|publication| publication.observed_through())
                    .map_err(|error| {
                        tracing::warn!(%session_id, %error, "session publication target unavailable");
                    })
                    .ok();
                entry.insert(frontier);
            }
            let Some(frontier) = frontiers.get(session_id).copied().flatten() else {
                let _ = join.completion.send(false);
                continue;
            };
            join.observed_through = Some(frontier);
        }
        joins.push(join);
    }
}

async fn settle_projection_joins(
    access: &SessionTemporalAccess<'_, RegisteredGlobalDb>,
    joins: &mut Vec<SessionProjectionJoin>,
    report: &SessionTemporalRefreshPassReport,
    aggregate: Option<bool>,
) {
    let mut publications = HashMap::new();
    for join in std::mem::take(joins) {
        if join.completion.is_closed() {
            continue;
        }
        let result = if let Some(session_id) = &join.session_id {
            if let std::collections::hash_map::Entry::Vacant(entry) =
                publications.entry(session_id.clone())
            {
                let publication = access
                    .session_temporal_publication_result(session_id)
                    .await
                    .map_err(|error| {
                        tracing::warn!(%session_id, %error, "session publication proof unavailable");
                    })
                    .ok();
                entry.insert(publication);
            }
            match publications.get(session_id).and_then(Option::as_ref) {
                Some(publication)
                    if join
                        .observed_through
                        .is_some_and(|target| publication.covers(target)) =>
                {
                    Some(true)
                }
                Some(_)
                    if report.failed_sessions.contains(session_id) || aggregate == Some(true) =>
                {
                    // The named session must prove its own frontier. A drained
                    // scope or another session's successful receipt is not proof.
                    Some(false)
                }
                Some(_) => None,
                None => Some(false),
            }
        } else {
            aggregate
        };
        if let Some(published) = result {
            let _ = join.completion.send(published);
        } else {
            joins.push(join);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BackgroundStage {
    History,
    SummaryAdmission,
    SummaryPage,
}

/// Keeps history, summary admission, or a summary page in flight while serving
/// live projection. A stage holding a writer must keep polling so it can release it.
struct LiveProjection<'a> {
    database: &'a RegisteredGlobalDbLeaseV1,
    state: &'a Arc<SessionTemporalRefreshWakeState>,
    projector: &'a dyn SessionTemporalRefreshProjector,
    policy: SessionTemporalRefreshPolicy,
}

impl LiveProjection<'_> {
    fn projection_due(&self, stage: BackgroundStage, joins: &[SessionProjectionJoin]) -> bool {
        // An admitted history window owns background recovery until its SQL
        // source frontier settles. Only a waiting reader needs to publish
        // ahead of that window.
        self.state.dirty.load(Ordering::Acquire)
            && (stage != BackgroundStage::History
                || joins.iter().any(|join| !join.completion.is_closed())
                || self.state.has_pending_projection_join())
    }

    async fn wait_for<F>(
        &self,
        stage: F,
        joins: &mut Vec<SessionProjectionJoin>,
        report: &mut SessionTemporalRefreshPassReport,
        background: BackgroundStage,
    ) -> Option<(F::Output, bool)>
    where
        F: Future + Send,
        F::Output: Send,
    {
        tokio::pin!(stage);
        let mut retry_attempt = 0u32;
        let mut retry_at = None;
        // The preceding projection may have consumed its wake without making
        // progress. Carry that owed retry into this wait while retaining the
        // same fair summary admission or in-flight page.
        if let Some(class) = report.retry_class {
            retry_attempt = 1;
            self.state.mark_recovering(class.into(), class);
            self.state.requeue_projection();
            retry_at = Some(Instant::now() + session_refresh_retry_delay(class, retry_attempt));
        }
        let mut recheck_summary = false;
        let result = loop {
            let projection_wake = async {
                let wake = self.state.wake.notified();
                if !self.projection_due(background, joins) {
                    wake.await;
                    return true;
                }
                if let Some(deadline) = retry_at {
                    tokio::select! {
                        () = wake => true,
                        fired = native_runtime::sleep_until(deadline) => !stop_without_timer(fired),
                    }
                } else {
                    true
                }
            };
            let woke = tokio::select! {
                biased;
                () = self.state.wait_for_cancellation() => return None,
                result = &mut stage => break result,
                woke = projection_wake => woke,
            };
            if !woke {
                return None;
            }
            if !self.projection_due(background, joins) || !self.state.take_dirty() {
                continue;
            }
            recheck_summary |= background == BackgroundStage::SummaryPage;
            self.state.mark_worker_busy();
            self.state.begin_pass();
            self.state.pass_count.fetch_add(1, Ordering::AcqRel);
            let (next_report, completed_stage) = {
                let projection: Pin<
                    Box<dyn Future<Output = SessionTemporalRefreshPassReport> + Send + '_>,
                > = Box::pin(session_projection_refresh(
                    self.database,
                    self.state,
                    self.projector,
                    self.policy,
                    joins,
                ));
                let projection = tracing::Instrument::instrument(
                    projection,
                    tracing::trace_span!("daemon.scheduler.session_temporal.projection"),
                );
                tokio::pin!(projection);
                tokio::select! {
                    biased;
                    () = self.state.wait_for_cancellation() => return None,
                    next = &mut projection => (next, None),
                    result = &mut stage => {
                        // Finish the admitted projection rather than cancelling
                        // it when the summary stage happens to complete first.
                        let next = tokio::select! {
                            biased;
                            () = self.state.wait_for_cancellation() => return None,
                            next = &mut projection => next,
                        };
                        (next, Some(result))
                    }
                }
            };
            *report = next_report;
            if let Some(backlog) = report.backlog {
                self.state
                    .record_pass(backlog, projection_published_work(report));
            }
            if let Some(class) = report.retry_class {
                retry_attempt = retry_attempt.saturating_add(1);
                self.state.mark_recovering(class.into(), class);
                self.state.requeue_projection();
                retry_at = Some(Instant::now() + session_refresh_retry_delay(class, retry_attempt));
            } else {
                retry_attempt = 0;
                retry_at = None;
                self.state.mark_running();
                if self.state.has_requests()
                    || report.begun > 0
                    || report.saturated
                    || report.projected_batches > 0
                {
                    self.state.requeue_projection();
                }
            }
            if let Some(result) = completed_stage {
                break result;
            }
            if background == BackgroundStage::SummaryAdmission {
                self.state.mark_worker_idle();
                self.state.idle.notify_waiters();
            }
        };
        // A summary page may have read its inputs before this projection,
        // while a queued admission still has its first page ahead of it.
        Some((result, recheck_summary))
    }
}

/// True when replaying this store failure unchanged could still succeed.
///
/// `is_storage` only says the failure came from the storage adapter; it does
/// not say the failure is transient. A schema-contract trigger refusing the
/// submitted row, or an exact-SQL ceiling refusing the submitted statement, is
/// deterministic: the worker resubmits the identical request every pass, so
/// treating it as retryable is an unbounded spin at the backoff cap rather
/// than a recovery. Those are terminal, and the caller durably fails the
/// refresh instead of retrying it.
fn is_retryable_storage(error: &SessionStoreError) -> bool {
    matches!(error, SessionStoreError::Storage { .. }) && !is_deterministic_refusal(error)
}

/// True when the durable contract refused the exact submitted row or
/// statement: a typed store refusal, or an engine failure that replays
/// identically. Only such a refusal retires a running refresh. An
/// interrupted pass (cancelled control, deadline, budget) and transient
/// storage leave the operation for the next pass, which may hold a
/// different control.
fn is_deterministic_refusal(error: &SessionStoreError) -> bool {
    match error {
        SessionStoreError::Cancelled
        | SessionStoreError::DeadlineExceeded
        | SessionStoreError::BudgetExceeded { .. } => false,
        SessionStoreError::Storage { source, .. } => {
            source
                .downcast_ref::<EngineError>()
                .is_some_and(EngineError::is_deterministic_refusal)
                || tracedecay_store::error_chain_writer_fence(source.as_ref()).is_some()
        }
        _ => true,
    }
}

/// A queued begin request whose begin has been replayed and rolled back so
/// the projector can build the first batch before anything commits. The
/// operation becomes durable when the first batch's commit folds the begin's
/// rows in; until then the guard retains the request so a dropped pass
/// re-queues it for the durable-state discovery the request came from.
pub struct PreparedSessionRefresh<'a> {
    request: SessionRefreshBeginOrJoinRequestV1,
    recovery: SessionRefreshRecoveryV1,
    pending: PendingBeginRequestGuard<'a>,
}

impl PreparedSessionRefresh<'_> {
    fn disarm(&mut self) {
        self.pending.disarm();
    }
}

struct DeferredPreparedBegin<'a> {
    prepared: PreparedSessionRefresh<'a>,
    item: SessionRefreshBeginBatchItemV1,
}

struct ClaimedTerminalAttempt<'a> {
    state: &'a SessionTemporalRefreshWakeState,
    recovery: SessionRefreshRecoveryV1,
    retain: bool,
}

impl<'a> ClaimedTerminalAttempt<'a> {
    fn new(state: &'a SessionTemporalRefreshWakeState, recovery: SessionRefreshRecoveryV1) -> Self {
        Self {
            state,
            recovery,
            retain: false,
        }
    }

    fn retain(&mut self) {
        self.retain = true;
    }
}

impl Drop for ClaimedTerminalAttempt<'_> {
    fn drop(&mut self) {
        if !self.retain {
            self.state.release_terminal_attempt(&self.recovery);
        }
    }
}

struct StagedReadyCompletion<'a> {
    claim: ClaimedTerminalAttempt<'a>,
    request: SessionRefreshCompletionRequestV1,
    projection: SessionRelationProjection,
}

pub async fn process_refresh_begin_requests<'a>(
    store: &SessionTemporalStore<'_, tracedecay_global_db::RegisteredGlobalDb>,
    state: &'a SessionTemporalRefreshWakeState,
    limit: usize,
    report: &mut SessionTemporalRefreshPassReport,
) -> Vec<PreparedSessionRefresh<'a>> {
    let mut prepared = Vec::new();
    for _ in 0..limit {
        let Some(request) = state.take_requests(1).pop() else {
            break;
        };
        let mut pending = PendingBeginRequestGuard::new(state, request);
        if state.cancelled.load(Ordering::Acquire) {
            return prepared;
        }
        match store
            .plan_session_refresh_begin(pending.request().clone())
            .await
        {
            Ok(SessionRefreshBeginPlanV1::Prepared(recovery)) => {
                prepared.push(PreparedSessionRefresh {
                    request: pending.request().clone(),
                    recovery: *recovery,
                    pending,
                });
            }
            // A pending reset committed the begin instead of folding; the
            // running operation joins this pass's durable recoveries.
            Ok(SessionRefreshBeginPlanV1::Begun) => {
                pending.disarm();
                report.begun += 1;
            }
            Ok(SessionRefreshBeginPlanV1::Joined) => {
                pending.disarm();
                report.joined += 1;
            }
            Err(error) if is_retryable_storage(&error) => {
                report.last_error = Some(format!("{error:?}"));
                report.retryable_errors += 1;
                report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
                break;
            }
            Err(_) => {
                pending.disarm();
                report.terminal_errors += 1;
            }
        }
    }
    report.saturated |= state.has_requests();
    prepared
}

#[tracing::instrument(
    name = "daemon.scheduler.session_temporal.begin_admitted",
    level = "trace",
    skip_all
)]
pub async fn begin_admitted_session_refreshes<'a>(
    database: &RegisteredGlobalDb,
    store: &SessionTemporalStore<'_, tracedecay_global_db::RegisteredGlobalDb>,
    state: &'a SessionTemporalRefreshWakeState,
    limit: usize,
    report: &mut SessionTemporalRefreshPassReport,
) -> Vec<PreparedSessionRefresh<'a>> {
    if state.has_requests() {
        report.saturated = true;
        return Vec::new();
    }
    let cursor = state.projection_discovery_cursor();
    let active_scan_slots = state.projection_discovery_active_slots(limit);
    let page = match SessionTemporalAccess::new(database)
        .pending_session_temporal_refresh_page_result(limit, active_scan_slots, &cursor)
        .await
    {
        Ok(page) => page,
        Err(error) => {
            if is_retryable_storage(&error) {
                report.last_error = Some(format!("{error:?}"));
                report.retryable_errors += 1;
                report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
            } else {
                report.terminal_errors += 1;
            }
            return Vec::new();
        }
    };
    let (requests, next_cursor, has_more) = page.into_parts();
    report.discovery_advanced |= next_cursor != cursor;
    for request in requests.into_iter().rev() {
        if !state.suppresses_discovered_request(&request) {
            state.requeue_request(request);
        }
    }
    state.update_projection_discovery_cursor(next_cursor);
    report.saturated |= has_more;
    process_refresh_begin_requests(store, state, limit, report).await
}

fn completion_request(
    recovery: &SessionRefreshRecoveryV1,
) -> Option<SessionRefreshCompletionRequestV1> {
    let progress = recovery.progress()?;
    let request = SessionRefreshCompletionRequestV1::new(
        recovery.operation_id().clone(),
        recovery.session_id().clone(),
        progress.frontier(),
        *progress.coverage(),
    )
    .ok()?;
    Some(match progress.source_coverage().cloned() {
        Some(source_coverage) => request.with_source_coverage(source_coverage),
        None => request,
    })
}

struct RefreshPassContext<'a> {
    database: &'a RegisteredGlobalDbLeaseV1,
    store: &'a SessionTemporalStore<'a, tracedecay_global_db::RegisteredGlobalDb>,
    state: &'a SessionTemporalRefreshWakeState,
    projector: &'a dyn SessionTemporalRefreshProjector,
    policy: SessionTemporalRefreshPolicy,
}

struct RefreshDrain<'a> {
    deferred_begins: Vec<DeferredPreparedBegin<'a>>,
    staged_completions: Vec<StagedReadyCompletion<'a>>,
}

async fn stage_ready_completion<'a>(
    access: &SessionTemporalAccess<'_, RegisteredGlobalDb>,
    store: &SessionTemporalStore<'_, tracedecay_global_db::RegisteredGlobalDb>,
    state: &'a SessionTemporalRefreshWakeState,
    policy: SessionTemporalRefreshPolicy,
    recovery: SessionRefreshRecoveryV1,
    drain: &mut RefreshDrain<'a>,
    report: &mut SessionTemporalRefreshPassReport,
) {
    if !state.claim_terminal_attempt(&recovery) {
        return;
    }
    let mut claim = ClaimedTerminalAttempt::new(state, recovery);
    let Some(request) = completion_request(&claim.recovery) else {
        claim.retain();
        report.terminal_errors += 1;
        return;
    };
    match native_runtime::timeout(
        policy.operation_deadline,
        access.stage_session_refresh_completion(request, &state.completion_control()),
    )
    .await
    {
        Err(error) => record_deadline_failure(report, "completion", error),
        Ok(Ok(SessionRefreshCompletionStage::Durable(_))) => {
            report.completed += 1;
        }
        Ok(Ok(SessionRefreshCompletionStage::Ready {
            request,
            relation_projection,
        })) => drain.staged_completions.push(StagedReadyCompletion {
            claim,
            request,
            projection: *relation_projection,
        }),
        Ok(Err(error)) => {
            reject_staged_completion(store, state, claim, error, report).await;
        }
    }
}

async fn reject_staged_completion<'a>(
    store: &SessionTemporalStore<'_, tracedecay_global_db::RegisteredGlobalDb>,
    state: &'a SessionTemporalRefreshWakeState,
    claim: ClaimedTerminalAttempt<'a>,
    error: SessionStoreError,
    report: &mut SessionTemporalRefreshPassReport,
) {
    if matches!(error, SessionStoreError::DeadlineExceeded) {
        report.last_error = Some(format!("{error:?}"));
        report.deadline_errors += 1;
        report.observe_retry(SessionProjectionWorkerRetryClass::Deadline);
        return;
    }
    if is_retryable_storage(&error) {
        report.last_error = Some(format!("{error:?}"));
        report.retryable_errors += 1;
        report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
        return;
    }
    if is_deterministic_refusal(&error) {
        report.last_error = Some(format!("{error:?}"));
        let recovery = claim.recovery.clone();
        drop(claim);
        match durable_failure_request(
            &recovery,
            durable_projector_failure_code(REFRESH_COMPLETION_REFUSED),
        ) {
            Some(request) => {
                let disposition = match error {
                    SessionStoreError::RefreshSupersededByReset => {
                        RefreshFailureDisposition::Rediscover
                    }
                    _ => RefreshFailureDisposition::SuppressDiscovery,
                };
                apply_fail_effect(store, state, &recovery, request, disposition, report).await;
            }
            None => report.terminal_errors += 1,
        }
        return;
    }
    let mut claim = claim;
    claim.retain();
    report.last_error = Some(format!("{error:?}"));
    report.terminal_errors += 1;
}

/// A timed-out writer transaction rolls back its whole group. Retrying each
/// item alone under the same operation deadline lets every individually
/// affordable item commit, and a degraded pass waits for at most one more
/// timeout per item than the group's own.
async fn commit_refresh_groups<T, F, Fut>(
    item_count: usize,
    deadline: Duration,
    mut commit: F,
) -> SessionStoreResult<Vec<SessionStoreResult<T>>>
where
    F: FnMut(Range<usize>) -> Fut,
    Fut: Future<Output = SessionStoreResult<Vec<SessionStoreResult<T>>>>,
{
    if let Some(outcomes) = commit_refresh_group(0..item_count, deadline, &mut commit).await? {
        return Ok(outcomes);
    }
    let mut outcomes = Vec::with_capacity(item_count);
    if item_count == 1 {
        outcomes.push(Err(SessionStoreError::DeadlineExceeded));
        return Ok(outcomes);
    }
    for item in 0..item_count {
        match commit_refresh_group(item..item + 1, deadline, &mut commit).await? {
            Some(alone) => outcomes.extend(alone),
            None => outcomes.push(Err(SessionStoreError::DeadlineExceeded)),
        }
    }
    Ok(outcomes)
}

/// `None` when the group's transaction did not commit within `deadline`.
async fn commit_refresh_group<T, F, Fut>(
    range: Range<usize>,
    deadline: Duration,
    commit: &mut F,
) -> SessionStoreResult<Option<Vec<SessionStoreResult<T>>>>
where
    F: FnMut(Range<usize>) -> Fut,
    Fut: Future<Output = SessionStoreResult<Vec<SessionStoreResult<T>>>>,
{
    let items = range.len();
    let result = native_runtime::timeout(
        deadline,
        tracing::Instrument::instrument(
            commit(range),
            tracing::trace_span!("session_temporal.commit_refresh_group", items),
        ),
    )
    .await;
    match result {
        Err(TimeoutError::Elapsed) | Ok(Err(SessionStoreError::DeadlineExceeded)) => Ok(None),
        Err(error @ TimeoutError::TimerUnavailable(_)) => {
            Err(SessionStoreError::storage("time refresh group", error))
        }
        Ok(Err(error)) => Err(error),
        Ok(Ok(outcomes)) if outcomes.len() == items => Ok(Some(outcomes)),
        Ok(Ok(_)) => Err(SessionStoreError::InvalidStateTransition {
            context: "refresh group returned inconsistent item count",
        }),
    }
}

async fn commit_deferred_begins<'a>(
    access: &SessionTemporalAccess<'_, RegisteredGlobalDb>,
    state: &SessionTemporalRefreshWakeState,
    policy: SessionTemporalRefreshPolicy,
    deferred: Vec<DeferredPreparedBegin<'a>>,
    report: &mut SessionTemporalRefreshPassReport,
) {
    if deferred.is_empty() {
        return;
    }
    let (items, prepared): (Vec<_>, Vec<_>) = deferred
        .into_iter()
        .map(|deferred| (deferred.item, deferred.prepared))
        .unzip();
    let outcomes = match commit_refresh_groups(items.len(), policy.operation_deadline, |range| {
        let committed = tracedecay_runtime_core::erase_send!(
            access.commit_session_refresh_begin_batch_group(
                &items[range],
                state.completion_control(),
            ),
            SessionStoreResult<Vec<SessionStoreResult<SessionRefreshBeginBatchOutcomeV1>>>
        );
        committed
    })
    .await
    {
        Err(error) => {
            report.last_error = Some(format!("{error:?}"));
            if is_retryable_storage(&error) {
                report.retryable_errors += 1;
                report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
            } else {
                report.terminal_errors += 1;
            }
            return;
        }
        Ok(outcomes) => outcomes,
    };
    for (mut prepared, outcome) in prepared.into_iter().zip(outcomes) {
        match outcome {
            Ok(SessionRefreshBeginBatchOutcomeV1::Persisted { .. }) => {
                prepared.disarm();
                report.begun += 1;
                report.projected_batches += 1;
            }
            Ok(SessionRefreshBeginBatchOutcomeV1::BeganOnly) => {
                prepared.disarm();
                report.begun += 1;
            }
            Ok(SessionRefreshBeginBatchOutcomeV1::Joined) => {
                prepared.disarm();
                report.joined += 1;
            }
            Err(SessionStoreError::DeadlineExceeded) => {
                report.last_error = Some("begin_commit_deadline_exceeded".to_string());
                report.deadline_errors += 1;
                report.observe_retry(SessionProjectionWorkerRetryClass::Deadline);
            }
            Err(error) if is_retryable_storage(&error) => {
                report.last_error = Some(format!("{error:?}"));
                report.retryable_errors += 1;
                report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
            }
            Err(error) => {
                report.last_error = Some(format!("{error:?}"));
                prepared.disarm();
                report.terminal_errors += 1;
            }
        }
    }
}

async fn drain_staged_completions<'a>(
    access: &SessionTemporalAccess<'_, RegisteredGlobalDb>,
    store: &SessionTemporalStore<'_, tracedecay_global_db::RegisteredGlobalDb>,
    state: &'a SessionTemporalRefreshWakeState,
    policy: SessionTemporalRefreshPolicy,
    staged: Vec<StagedReadyCompletion<'a>>,
    report: &mut SessionTemporalRefreshPassReport,
) {
    if staged.is_empty() {
        return;
    }
    let projections = staged
        .iter()
        .map(|item| item.projection.clone())
        .collect::<Vec<_>>();
    let receipt_control = state.completion_control();
    let receipt_outcomes =
        match commit_refresh_groups(projections.len(), policy.operation_deadline, |range| {
            let recorded = tracedecay_runtime_core::erase_send!(
                access.record_relation_receipts_group(&projections[range], &receipt_control),
                SessionStoreResult<Vec<SessionStoreResult<tracedecay_graph_db::GraphWatermark>>>
            );
            recorded
        })
        .await
        {
            Err(error) => {
                report.last_error = Some(format!("{error:?}"));
                if is_retryable_storage(&error) {
                    report.retryable_errors += 1;
                    report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
                } else {
                    report.terminal_errors += 1;
                }
                return;
            }
            Ok(outcomes) => outcomes,
        };
    let mut survivors = Vec::with_capacity(staged.len());
    for (item, outcome) in staged.into_iter().zip(receipt_outcomes) {
        match outcome {
            Ok(_) => survivors.push(item),
            Err(error) => {
                reject_staged_completion(store, state, item.claim, error, report).await;
            }
        }
    }
    let mut applied = Vec::with_capacity(survivors.len());
    for item in survivors {
        match native_runtime::timeout(
            policy.operation_deadline,
            access
                .apply_candidate_relation_projection(&item.projection, &state.completion_control()),
        )
        .await
        {
            Err(error) => record_deadline_failure(report, "apply", error),
            Ok(Ok(verified)) => {
                applied.push((item, verified));
            }
            Ok(Err(error)) => {
                reject_staged_completion(store, state, item.claim, error, report).await;
            }
        }
    }
    if applied.is_empty() {
        return;
    }
    let complete_items = applied
        .iter()
        .map(|(item, verified)| (item.request.clone(), verified.clone()))
        .collect::<Vec<_>>();
    let outcomes =
        match commit_refresh_groups(complete_items.len(), policy.operation_deadline, |range| {
            let completed = tracedecay_runtime_core::erase_send!(
                access.complete_session_refresh_group(
                    &complete_items[range],
                    state.completion_control(),
                ),
                SessionStoreResult<
                    Vec<SessionStoreResult<tracedecay_store::SessionRefreshReceiptV1>>,
                >
            );
            completed
        })
        .await
        {
            Err(error) => {
                report.last_error = Some(format!("{error:?}"));
                if is_retryable_storage(&error) {
                    report.retryable_errors += 1;
                    report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
                } else {
                    report.terminal_errors += 1;
                }
                return;
            }
            Ok(outcomes) => outcomes,
        };
    for ((item, _), outcome) in applied.into_iter().zip(outcomes) {
        match outcome {
            Ok(_) => report.completed += 1,
            Err(error) => {
                reject_staged_completion(store, state, item.claim, error, report).await;
            }
        }
    }
}

fn record_projector_error(
    error: SessionTemporalRefreshProjectorError,
    report: &mut SessionTemporalRefreshPassReport,
) {
    report.last_error = Some(error.code);
    match error.class {
        SessionTemporalRefreshProjectorErrorClass::Retryable => {
            report.retryable_errors += 1;
            report.observe_retry(SessionProjectionWorkerRetryClass::Projector);
        }
        SessionTemporalRefreshProjectorErrorClass::Terminal => {
            report.terminal_errors += 1;
        }
    }
}

/// Typed failure recorded when the durable contract refuses the projected
/// progress row. It is not a projector fault: the row was well formed for the
/// state the projector read, and the durable state disagrees.
const REFRESH_PROGRESS_REFUSED: &str = "refresh_progress_refused";

/// Typed failure recorded when the durable contract refuses to activate a
/// refresh whose progress is complete.
const REFRESH_COMPLETION_REFUSED: &str = "refresh_completion_refused";

/// Builds the durable failure request that retires one running refresh.
fn durable_failure_request(
    recovery: &SessionRefreshRecoveryV1,
    failure_code: String,
) -> Option<SessionRefreshFailureRequestV1> {
    let (frontier, coverage) = match recovery.progress() {
        Some(progress) => (progress.frontier(), *progress.coverage()),
        None => (
            SessionRefreshFrontierV1::new(
                recovery.target_frontier().observed_through(),
                recovery.source_frontier(),
            )
            .ok()?,
            zero_refresh_coverage(),
        ),
    };
    let request = SessionRefreshFailureRequestV1::new(
        recovery.operation_id().clone(),
        recovery.session_id().clone(),
        frontier,
        coverage,
        failure_code,
    )
    .ok()?;
    Some(
        match recovery
            .progress()
            .and_then(SessionRefreshProgressV1::source_coverage)
            .cloned()
            .or_else(|| recovery.source_coverage(frontier.committed_through()).ok())
        {
            Some(source_coverage) => request.with_source_coverage(source_coverage),
            None => request,
        },
    )
}

pub async fn apply_refresh_effect(
    store: &SessionTemporalStore<'_, tracedecay_global_db::RegisteredGlobalDb>,
    state: &SessionTemporalRefreshWakeState,
    recovery: &SessionRefreshRecoveryV1,
    effect: SessionTemporalRefreshEffect,
    report: &mut SessionTemporalRefreshPassReport,
) {
    match effect {
        SessionTemporalRefreshEffect::Projection { progress, batch } => {
            match store
                .persist_session_refresh_projection_batch_controlled(
                    progress,
                    batch,
                    state.completion_control(),
                )
                .await
            {
                Ok(_) => report.projected_batches += 1,
                Err(error) if is_retryable_storage(&error) => {
                    report.last_error = Some(format!("{error:?}"));
                    report.retryable_errors += 1;
                    report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
                }
                Err(error) if is_deterministic_refusal(&error) => {
                    // A refused progress row is not work the next pass can
                    // finish: rediscovery hands the projector the same durable
                    // state and the same row comes back refused. Retire the
                    // operation so it leaves `running` and a fresh refresh can
                    // be admitted, instead of resubmitting it forever.
                    report.last_error = Some(format!("{error:?}"));
                    match durable_failure_request(
                        recovery,
                        durable_projector_failure_code(REFRESH_PROGRESS_REFUSED),
                    ) {
                        Some(request) => {
                            apply_fail_effect(
                                store,
                                state,
                                recovery,
                                request,
                                RefreshFailureDisposition::SuppressDiscovery,
                                report,
                            )
                            .await;
                        }
                        None => report.terminal_errors += 1,
                    }
                }
                Err(error) => {
                    // Cancelled control, budget ceiling: this pass could not
                    // persist, but the row itself was not refused, so the
                    // operation stays `running` for the next pass.
                    report.last_error = Some(format!("{error:?}"));
                    report.terminal_errors += 1;
                }
            }
        }
        SessionTemporalRefreshEffect::Fail(request) => {
            apply_fail_effect(
                store,
                state,
                recovery,
                request,
                RefreshFailureDisposition::SuppressDiscovery,
                report,
            )
            .await;
        }
        SessionTemporalRefreshEffect::Deferred => report.deferred += 1,
    }
}

/// Applies the projected effect for a begin that has not committed yet.
/// The first projected batch folds the begin's rows into one commit;
/// deferral, refusal, and durable failure keep the request queued or retire
/// it through the same paths a durable operation uses.
async fn apply_prepared_refresh_effect(
    store: &SessionTemporalStore<'_, tracedecay_global_db::RegisteredGlobalDb>,
    state: &SessionTemporalRefreshWakeState,
    mut prepared: PreparedSessionRefresh<'_>,
    effect: SessionTemporalRefreshEffect,
    report: &mut SessionTemporalRefreshPassReport,
) {
    match effect {
        SessionTemporalRefreshEffect::Projection { progress, batch } => {
            let committed: Pin<
                Box<
                    dyn Future<
                            Output = SessionStoreResult<
                                tracedecay_session_temporal_store::SessionRefreshBeginBatchOutcomeV1,
                            >,
                        > + Send
                        + '_,
                >,
            > = Box::pin(store.commit_session_refresh_begin_batch(
                prepared.request.clone(),
                prepared.recovery.accepted_at(),
                progress,
                batch,
                state.completion_control(),
            ));
            match committed.await {
                Ok(SessionRefreshBeginBatchOutcomeV1::Persisted { .. }) => {
                    prepared.disarm();
                    report.begun += 1;
                    report.projected_batches += 1;
                }
                // The begin committed alone; durable recovery resumes the
                // operation next pass.
                Ok(SessionRefreshBeginBatchOutcomeV1::BeganOnly) => {
                    prepared.disarm();
                    report.begun += 1;
                }
                Ok(SessionRefreshBeginBatchOutcomeV1::Joined) => {
                    prepared.disarm();
                    report.joined += 1;
                }
                Err(error) if is_retryable_storage(&error) => {
                    report.last_error = Some(format!("{error:?}"));
                    report.retryable_errors += 1;
                    report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
                }
                Err(error) => {
                    report.last_error = Some(format!("{error:?}"));
                    prepared.disarm();
                    report.terminal_errors += 1;
                }
            }
        }
        SessionTemporalRefreshEffect::Fail(request) => {
            // The durable failure marker needs an operation row: begin through
            // the committing path, then retire it like any durable refresh.
            let begun: Pin<
                Box<
                    dyn Future<
                            Output = SessionStoreResult<
                                tracedecay_store::SessionRefreshBeginOrJoinReceiptV1,
                            >,
                        > + Send
                        + '_,
                >,
            > = Box::pin(store.begin_or_join_session_refresh(prepared.request.clone()));
            match begun.await {
                Ok(receipt) => {
                    prepared.disarm();
                    match receipt.disposition() {
                        SessionRefreshDispositionV1::Started => report.begun += 1,
                        SessionRefreshDispositionV1::Joined => report.joined += 1,
                    }
                    if receipt.operation_id() == prepared.recovery.operation_id() {
                        apply_fail_effect(
                            store,
                            state,
                            &prepared.recovery,
                            request,
                            RefreshFailureDisposition::SuppressDiscovery,
                            report,
                        )
                        .await;
                    } else {
                        report.terminal_errors += 1;
                    }
                }
                Err(error) if is_retryable_storage(&error) => {
                    report.last_error = Some(format!("{error:?}"));
                    report.retryable_errors += 1;
                    report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
                }
                Err(_) => {
                    prepared.disarm();
                    report.terminal_errors += 1;
                }
            }
        }
        SessionTemporalRefreshEffect::Deferred => report.deferred += 1,
    }
}

enum RefreshFailureDisposition {
    SuppressDiscovery,
    Rediscover,
}

async fn apply_fail_effect(
    store: &SessionTemporalStore<'_, tracedecay_global_db::RegisteredGlobalDb>,
    state: &SessionTemporalRefreshWakeState,
    recovery: &SessionRefreshRecoveryV1,
    request: SessionRefreshFailureRequestV1,
    disposition: RefreshFailureDisposition,
    report: &mut SessionTemporalRefreshPassReport,
) {
    if !state.claim_terminal_attempt(recovery) {
        return;
    }
    let mut attempt = TerminalAttemptGuard::new(state, recovery);
    let session = recovery.session_id().as_str().to_owned();
    let cause = report.last_error.clone();
    match store.fail_session_refresh(request).await {
        Ok(_) => {
            tracing::warn!(
                session,
                error = cause.as_deref(),
                "session temporal refresh failed durably"
            );
            report.failed += 1;
            report.failed_sessions.insert(recovery.session_id().clone());
            if matches!(disposition, RefreshFailureDisposition::SuppressDiscovery) {
                state.record_terminal_discovery_failure(recovery);
            }
        }
        Err(error) if is_retryable_storage(&error) => {
            report.last_error = Some(format!("{error:?}"));
            report.retryable_errors += 1;
            report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
        }
        Err(error) => {
            attempt.retain();
            report.last_error = Some(format!("{error:?}"));
            report.terminal_errors += 1;
        }
    }
}

/// One projection unit for a pass: the recovery the projector reads and,
/// when its begin has not committed yet, the prepared begin whose rows fold
/// into the first projected batch's commit.
struct ProjectionWorkItem<'a> {
    recovery: SessionRefreshRecoveryV1,
    prepared: Option<PreparedSessionRefresh<'a>>,
}

async fn project_running_refresh<'a>(
    context: &RefreshPassContext<'a>,
    work: ProjectionWorkItem<'a>,
    drain: &mut RefreshDrain<'a>,
    report: &mut SessionTemporalRefreshPassReport,
) {
    let ProjectionWorkItem { recovery, prepared } = work;
    let policy = context.policy;
    let state = context.state;
    let store = context.store;
    let deadline_at = Instant::now() + policy.operation_deadline;
    let projection = tracing::Instrument::instrument(
        context
            .projector
            .project(context.database, recovery.clone()),
        tracing::trace_span!("daemon.scheduler.session_temporal.projector"),
    );
    tokio::pin!(projection);
    let deadline = tracing::Instrument::instrument(
        native_runtime::sleep_until(deadline_at),
        tracing::trace_span!("daemon.scheduler.session_temporal.projector_deadline"),
    );
    tokio::pin!(deadline);
    let effect = tokio::select! {
        biased;
        () = tracing::Instrument::instrument(state.wait_for_cancellation(), tracing::trace_span!("daemon.scheduler.session_temporal.projector_cancel")) => return,
        fired = &mut deadline => {
            let error = fired.map_or_else(TimeoutError::TimerUnavailable, |()| TimeoutError::Elapsed);
            record_deadline_failure(report, "projector", error);
            return;
        }
        effect = &mut projection => effect,
    };
    let effect = match effect {
        Ok(effect) => effect,
        Err(error) if error.class == SessionTemporalRefreshProjectorErrorClass::Retryable => {
            record_projector_error(error, report);
            return;
        }
        Err(error) => {
            let failure_code = durable_projector_failure_code(&error.code);
            report.last_error = Some(failure_code.clone());
            let Some(request) = durable_failure_request(&recovery, failure_code) else {
                report.terminal_errors += 1;
                return;
            };
            SessionTemporalRefreshEffect::Fail(request)
        }
    };
    if state.cancelled.load(Ordering::Acquire) {
        return;
    }
    // The generation seed commits each page. Dropping this apply at the
    // projector deadline rolled back only the in-flight page, then the next
    // pass never recorded progress because the batch itself had not committed.
    tokio::select! {
        biased;
        () = tracing::Instrument::instrument(state.wait_for_cancellation(), tracing::trace_span!("daemon.scheduler.session_temporal.effect_apply_cancel")) => {}
        () = async {
            match prepared {
                Some(prepared) => match effect {
                    SessionTemporalRefreshEffect::Projection { progress, batch } => {
                        drain.deferred_begins.push(DeferredPreparedBegin {
                            item: SessionRefreshBeginBatchItemV1 {
                                request: prepared.request.clone(),
                                accepted_at: prepared.recovery.accepted_at(),
                                progress,
                                batch,
                            },
                            prepared,
                        });
                    }
                    effect => {
                        let applied: Pin<Box<dyn Future<Output = ()> + Send + '_>> = Box::pin(
                            apply_prepared_refresh_effect(
                                store, state, prepared, effect, report,
                            ),
                        );
                        applied.await;
                    }
                },
                None => {
                    let applied: Pin<Box<dyn Future<Output = ()> + Send + '_>> =
                        Box::pin(apply_refresh_effect(store, state, &recovery, effect, report));
                    applied.await;
                }
            }
        } => {}
    }
}

async fn running_refreshes(
    store: &SessionTemporalStore<'_, tracedecay_global_db::RegisteredGlobalDb>,
    report: &mut SessionTemporalRefreshPassReport,
) -> Option<Vec<SessionRefreshRecoveryV1>> {
    match store.running_session_refreshes().await {
        Ok(recoveries) => Some(recoveries),
        Err(error) => {
            report.last_error = Some(format!("{error:?}"));
            if is_retryable_storage(&error) {
                report.retryable_errors += 1;
                report.observe_retry(SessionProjectionWorkerRetryClass::Storage);
            } else {
                report.terminal_errors += 1;
            }
            None
        }
    }
}

async fn recoveries_for_pass<'a>(
    database: &RegisteredGlobalDbLeaseV1,
    store: &SessionTemporalStore<'_, tracedecay_global_db::RegisteredGlobalDb>,
    state: &'a SessionTemporalRefreshWakeState,
    policy: SessionTemporalRefreshPolicy,
    report: &mut SessionTemporalRefreshPassReport,
) -> Option<(
    Vec<SessionRefreshRecoveryV1>,
    Vec<PreparedSessionRefresh<'a>>,
    bool,
)> {
    let mut recoveries = running_refreshes(store, report).await?;
    if !recoveries.is_empty() {
        // Existing durable work owns this pass; discovery waits until these
        // recoveries drain.
        return Some((recoveries, Vec::new(), true));
    }
    let prepared = begin_admitted_session_refreshes(
        database,
        store,
        state,
        policy.max_begin_requests_per_pass,
        report,
    )
    .await;
    recoveries = running_refreshes(store, report).await?;
    Some((recoveries, prepared, false))
}

fn recovery_key(recovery: &SessionRefreshRecoveryV1) -> String {
    format!(
        "{}\0{}",
        recovery.session_id().as_str(),
        recovery.operation_id().as_str()
    )
}

pub async fn run_session_temporal_refresh_pass(
    database: &RegisteredGlobalDbLeaseV1,
    state: &Arc<SessionTemporalRefreshWakeState>,
    projector: &dyn SessionTemporalRefreshProjector,
    policy: SessionTemporalRefreshPolicy,
) -> SessionTemporalRefreshPassReport {
    let store = SessionTemporalStore::new(database.as_ref());
    let access = SessionTemporalAccess::new(database.as_ref());
    let context = RefreshPassContext {
        database,
        store: &store,
        state: state.as_ref(),
        projector,
        policy,
    };
    let mut report = SessionTemporalRefreshPassReport::default();
    if state.cancelled.load(Ordering::Acquire) {
        return report;
    }
    let begins: Pin<Box<dyn Future<Output = Vec<PreparedSessionRefresh<'_>>> + Send + '_>> =
        Box::pin(process_refresh_begin_requests(
            &store,
            state,
            policy.max_begin_requests_per_pass,
            &mut report,
        ));
    let mut prepared = begins.await;
    let recovered = tracedecay_runtime_core::erase_send!(
        recoveries_for_pass(database, &store, state, policy, &mut report,),
        Option<(
            Vec<SessionRefreshRecoveryV1>,
            Vec<PreparedSessionRefresh<'_>>,
            bool,
        )>
    );
    let Some((mut recoveries, admitted, discovery_deferred)) = recovered.await else {
        return report;
    };
    prepared.extend(admitted);
    // Planned begins are not durable: a durable operation holding the same
    // key owns the request already, and a second plan of an equivalent
    // request attaches to the first plan.
    let durable_keys = recoveries.iter().map(recovery_key).collect::<HashSet<_>>();
    let mut prepared_by_key = HashMap::new();
    for mut prepared_begin in prepared {
        let key = recovery_key(&prepared_begin.recovery);
        if durable_keys.contains(&key) || prepared_by_key.contains_key(&key) {
            prepared_begin.disarm();
            report.joined += 1;
            continue;
        }
        prepared_by_key.insert(key, prepared_begin);
    }
    recoveries.extend(
        prepared_by_key
            .values()
            .map(|prepared_begin| prepared_begin.recovery.clone()),
    );
    recoveries.sort_by_cached_key(recovery_key);
    state.observe_durable_backlog(recoveries.len());
    let ordered_keys = recoveries.iter().map(recovery_key).collect::<Vec<_>>();
    let current_keys = ordered_keys.iter().cloned().collect::<HashSet<_>>();
    let (selected_keys, recoveries_remaining) = {
        let mut pending = state
            .recovery_cycle_pending
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        pending.retain(|operation| current_keys.contains(operation));
        if pending.is_empty() {
            pending.extend(ordered_keys);
        }
        let limit = policy.max_operations_per_pass.max(1);
        let mut selected = Vec::with_capacity(limit.min(pending.len()));
        for _ in 0..limit {
            let Some(operation) = pending.pop_front() else {
                break;
            };
            selected.push(operation);
        }
        let remaining = !pending.is_empty();
        (selected, remaining)
    };
    let mut recoveries_by_key = recoveries
        .into_iter()
        .map(|recovery| (recovery_key(&recovery), recovery))
        .collect::<HashMap<_, _>>();
    let mut selection = RecoverySelectionGuard::new(state, selected_keys.clone());
    let selected = selected_keys
        .into_iter()
        .filter_map(|operation| recoveries_by_key.remove(&operation))
        .collect::<Vec<_>>();
    let selected_count = selected.len();
    report.saturated |= recoveries_remaining;
    let mut drain = RefreshDrain {
        deferred_begins: Vec::new(),
        staged_completions: Vec::new(),
    };
    for recovery in selected {
        let operation = recovery_key(&recovery);
        if state.cancelled.load(Ordering::Acquire) {
            return report;
        }
        match recovery.restart_state() {
            SessionRefreshRestartStateV1::ReadyToComplete => {
                let staged: Pin<Box<dyn Future<Output = ()> + Send + '_>> =
                    Box::pin(stage_ready_completion(
                        &access,
                        &store,
                        state,
                        policy,
                        recovery,
                        &mut drain,
                        &mut report,
                    ));
                staged.await;
            }
            SessionRefreshRestartStateV1::BeginProjection
            | SessionRefreshRestartStateV1::ResumeProjection { .. } => {
                let projected: Pin<Box<dyn Future<Output = ()> + Send + '_>> =
                    Box::pin(project_running_refresh(
                        &context,
                        ProjectionWorkItem {
                            recovery,
                            prepared: prepared_by_key.remove(&operation),
                        },
                        &mut drain,
                        &mut report,
                    ));
                projected.await;
            }
        }
        selection.complete(&operation);
        if report.retry_class.is_some() {
            break;
        }
    }
    let committed: Pin<Box<dyn Future<Output = ()> + Send + '_>> = Box::pin(
        commit_deferred_begins(&access, state, policy, drain.deferred_begins, &mut report),
    );
    committed.await;
    let drained: Pin<Box<dyn Future<Output = ()> + Send + '_>> =
        Box::pin(drain_staged_completions(
            &access,
            &store,
            state,
            policy,
            drain.staged_completions,
            &mut report,
        ));
    drained.await;
    let terminal = report
        .completed
        .saturating_add(report.failed)
        .saturating_add(report.cancelled);
    report.saturated |= discovery_deferred && (report.projected_batches > 0 || terminal > 0);
    report.backlog = Some(
        recoveries_by_key
            .len()
            .saturating_add(selected_count.saturating_sub(terminal)),
    );
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_temporal_refresh_scheduler::projector::CanonicalSessionTemporalProjector;
    use tracedecay_domain::SessionId;
    use tracedecay_global_db::tests::harness::RegisteredGlobalDbHarness;
    use tracedecay_runtime_core::db::engine::params;
    use tracedecay_store::{SessionRefreshReceiptRequestV1, SessionRefreshTerminalStateV1};

    #[tokio::test]
    async fn a_history_window_leaves_background_projection_queued() {
        let harness = RegisteredGlobalDbHarness::open("history-retains-background-work").await;
        let state = Arc::new(SessionTemporalRefreshWakeState::default());
        state.wake();
        let live = LiveProjection {
            database: &harness.registered,
            state: &state,
            projector: &CanonicalSessionTemporalProjector,
            policy: SessionTemporalRefreshPolicy::default(),
        };
        let mut joins = Vec::new();
        let mut report = SessionTemporalRefreshPassReport::default();
        live.wait_for(
            tokio::task::yield_now(),
            &mut joins,
            &mut report,
            BackgroundStage::History,
        )
        .await
        .expect("the history window finishes");
        assert_eq!(state.pass_count.load(Ordering::Acquire), 0);
        assert!(
            state.take_dirty(),
            "background recovery still owns its turn"
        );
    }

    #[tokio::test]
    async fn a_live_wake_during_summary_retains_one_convergence_pass() {
        for (name, background, cancel, owes_convergence) in [
            ("completed-page", BackgroundStage::SummaryPage, false, true),
            (
                "completed-admission",
                BackgroundStage::SummaryAdmission,
                false,
                false,
            ),
            ("cancelled-page", BackgroundStage::SummaryPage, true, false),
        ] {
            let harness = RegisteredGlobalDbHarness::open(name).await;
            let state = Arc::new(SessionTemporalRefreshWakeState::default());
            let entered = Arc::new(tokio::sync::Notify::new());
            let finish = Arc::new(tokio::sync::Notify::new());
            let worker = tokio::spawn({
                let database = harness.registered.clone();
                let state = Arc::clone(&state);
                let entered = Arc::clone(&entered);
                let finish = Arc::clone(&finish);
                async move {
                    let stage = async {
                        entered.notify_one();
                        finish.notified().await;
                    };
                    let live_projection = LiveProjection {
                        database: &database,
                        state: &state,
                        projector: &CanonicalSessionTemporalProjector,
                        policy: SessionTemporalRefreshPolicy::default(),
                    };
                    let mut joins = Vec::new();
                    let mut report = SessionTemporalRefreshPassReport::default();
                    live_projection
                        .wait_for(stage, &mut joins, &mut report, background)
                        .await
                }
            });
            entered.notified().await;

            // A running page may already have checked the old summarizer
            // binding. Publishing this empty temporal frontier cannot cover
            // the convergence work requested by a later configuration wake.
            assert!(
                state
                    .handle()
                    .wake_and_wait_for_projection(Duration::from_secs(5))
                    .await,
                "{name}: live projection must join before the held stage finishes"
            );
            assert!(!worker.is_finished(), "{name}: stage must remain in flight");
            assert!(
                !state.dirty.load(Ordering::Acquire),
                "{name}: do not spin on the consumed wake while the stage is in flight"
            );

            if cancel {
                state.cancel();
            } else {
                finish.notify_one();
            }
            let completed = tokio::time::timeout(Duration::from_secs(5), worker)
                .await
                .expect("held stage must settle")
                .expect("worker must join");
            assert_eq!(
                completed,
                (!cancel).then_some(((), owes_convergence)),
                "{name}: a consumed wake still owes convergence after a running page"
            );
            assert_eq!(state.pass_count.load(Ordering::Acquire), 1, "{name}");
            assert!(
                !state.take_dirty(),
                "{name}: summary convergence must not replay the consumed projection"
            );
        }
    }

    #[tokio::test]
    async fn an_in_flight_summary_stage_keeps_polling_while_a_live_wake_projects() {
        let harness = RegisteredGlobalDbHarness::open("refresh-during-summary-writer").await;
        let store = SessionTemporalStore::new(harness.registered.as_ref());
        let begun = store
            .begin_or_join_session_refresh(SessionRefreshBeginOrJoinRequestV1::new(
                SessionId::new("refresh-during-summary-writer").expect("session id"),
                SessionRefreshFrontierV1::new(0, 0).expect("empty frontier"),
            ))
            .await
            .expect("running refresh");
        let state = Arc::new(SessionTemporalRefreshWakeState::default());
        let entered = Arc::new(tokio::sync::Notify::new());
        let release_writer = Arc::new(tokio::sync::Notify::new());
        let finish = Arc::new(tokio::sync::Notify::new());
        let worker = tokio::spawn({
            let database = harness.registered.clone();
            let state = Arc::clone(&state);
            let entered = Arc::clone(&entered);
            let release_writer = Arc::clone(&release_writer);
            let finish = Arc::clone(&finish);
            async move {
                let stage = async {
                    let transaction = database.begin_write_transaction().await.expect("writer");
                    entered.notify_one();
                    release_writer.notified().await;
                    transaction.commit().await.expect("release summary writer");
                    finish.notified().await;
                    17usize
                };
                let live_projection = LiveProjection {
                    database: &database,
                    state: &state,
                    projector: &CanonicalSessionTemporalProjector,
                    policy: SessionTemporalRefreshPolicy::default(),
                };
                let mut joins = Vec::new();
                let mut report = SessionTemporalRefreshPassReport::default();
                live_projection
                    .wait_for(stage, &mut joins, &mut report, BackgroundStage::SummaryPage)
                    .await
            }
        });
        entered.notified().await;

        let handle = state.handle();
        let join = handle.wake_and_wait_for_projection(Duration::from_secs(5));
        tokio::pin!(join);
        assert!(
            std::future::poll_fn(|cx| std::task::Poll::Ready(join.as_mut().poll(cx)))
                .await
                .is_pending()
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while state.pass_count.load(Ordering::Acquire) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("live projection starts while the summary stage owns the writer");
        release_writer.notify_one();
        assert!(
            join.await,
            "summary must keep polling to release the writer needed by projection"
        );
        let receipt = store
            .session_refresh_receipt(SessionRefreshReceiptRequestV1::new(
                begun.operation_id().clone(),
                begun.session_id().clone(),
            ))
            .await
            .expect("read terminal receipt")
            .expect("projection publishes before summary finishes");
        assert_eq!(receipt.state(), SessionRefreshTerminalStateV1::Complete);
        assert!(!worker.is_finished(), "the summary stage remains in flight");
        finish.notify_one();
        assert_eq!(
            worker.await.expect("summary stage completes"),
            Some((17, true))
        );
    }

    /// A lease the store has fenced resubmits the identical request on every
    /// pass and can never commit through it, so the pass retires the refresh
    /// instead of backing off forever.
    #[test]
    fn a_fenced_writer_is_a_deterministic_refusal_not_a_retry() {
        let fence = tracedecay_store::StoreWriterFencedV1 {
            requested: tracedecay_store::StoreAuthorityEpochV1::new(2).unwrap(),
            current: tracedecay_store::StoreAuthorityEpochV1::new(3).unwrap(),
        };
        let wrapped = tracedecay_store::ObservationStoreError::Storage {
            operation: "submit anchored observation",
            source: Box::new(fence),
        };
        let error = SessionStoreError::storage("persist session history batch", wrapped);

        assert!(is_deterministic_refusal(&error));
        assert!(!is_retryable_storage(&error));
    }

    /// Commits `item_count` items. A group of several items never commits, and
    /// neither does a `slow` item alone: its transaction ends in the
    /// `DeadlineExceeded` that storage reports when its own deadline passes.
    /// Every other item alone commits. Real writes race no wall-clock deadline
    /// (`Duration::MAX` starts no timer), so host load cannot cut an item that
    /// the test means to commit. Returns how many commits were cut short.
    async fn timed_refresh_group_progress(item_count: usize, slow: &[usize]) -> usize {
        let harness = RegisteredGlobalDbHarness::open("refresh-group-progress").await;
        let database = &harness.registered;
        let transaction = database.begin_write_transaction().await.unwrap();
        transaction
            .execute(
                "CREATE TABLE refresh_group_progress (item INTEGER PRIMARY KEY)",
                (),
            )
            .await
            .unwrap();
        transaction.commit().await.unwrap();

        let cut_short = std::sync::atomic::AtomicUsize::new(0);
        let cut_short = &cut_short;
        let outcomes = commit_refresh_groups(item_count, Duration::MAX, |range| async move {
            let transaction = database
                .begin_write_transaction()
                .await
                .map_err(|error| SessionStoreError::storage("begin refresh group", error))?;
            for item in range.clone() {
                transaction
                    .execute(
                        "INSERT INTO refresh_group_progress (item) VALUES (?1)",
                        params![item as i64],
                    )
                    .await
                    .map_err(|error| SessionStoreError::storage("write refresh group", error))?;
            }
            if range.len() > 1 || slow.contains(&range.start) {
                cut_short.fetch_add(1, Ordering::SeqCst);
                return Err(SessionStoreError::DeadlineExceeded);
            }
            transaction
                .commit()
                .await
                .map_err(|error| SessionStoreError::storage("commit refresh group", error))?;
            Ok(range.map(Ok).collect())
        })
        .await
        .unwrap();

        assert_eq!(outcomes.len(), item_count);
        for (item, outcome) in outcomes.into_iter().enumerate() {
            if slow.contains(&item) {
                assert!(matches!(outcome, Err(SessionStoreError::DeadlineExceeded)));
            } else {
                assert_eq!(outcome.unwrap(), item);
            }
        }
        let snapshot = database.read_snapshot().await.unwrap();
        let mut rows = snapshot
            .query("SELECT item FROM refresh_group_progress ORDER BY item", ())
            .await
            .unwrap();
        let mut committed = Vec::new();
        while let Some(row) = rows.next().await.unwrap() {
            committed.push(row.get::<i64>(0).unwrap() as usize);
        }
        assert_eq!(
            committed,
            (0..item_count)
                .filter(|item| !slow.contains(item))
                .collect::<Vec<_>>(),
            "cancelled groups must roll back before their items are retried"
        );
        cut_short.load(Ordering::SeqCst)
    }

    #[tokio::test]
    async fn timed_refresh_groups_commit_individually_affordable_items() {
        assert_eq!(timed_refresh_group_progress(16, &[]).await, 1);
    }

    #[tokio::test]
    async fn timed_refresh_groups_do_not_starve_items_after_a_slow_one() {
        assert_eq!(timed_refresh_group_progress(16, &[0]).await, 2);
    }

    #[tokio::test]
    async fn timed_refresh_groups_wait_at_most_one_timeout_per_item_beyond_the_group() {
        assert_eq!(
            timed_refresh_group_progress(4, &[0, 1, 2, 3]).await,
            5,
            "a pass of slow items must wait for the group and then each item once"
        );
    }

    /// The deadline itself ends a group that never commits. No I/O races it:
    /// a commit that is ready at its first poll wins even past the deadline,
    /// so only the pending group is ever cut, however loaded the host.
    #[tokio::test]
    async fn a_refresh_group_that_outlives_its_deadline_is_retried_item_by_item() {
        let outcomes = commit_refresh_groups(3, Duration::from_millis(10), |range| async move {
            if range.len() > 1 {
                std::future::pending::<()>().await;
            }
            Ok(range.map(Ok).collect())
        })
        .await
        .unwrap();
        assert_eq!(
            outcomes
                .into_iter()
                .map(|outcome| outcome.unwrap())
                .collect::<Vec<usize>>(),
            [0, 1, 2]
        );
    }

    #[tokio::test]
    async fn a_timed_out_completion_stays_claimable_by_the_next_pass() {
        let harness = RegisteredGlobalDbHarness::open("refresh-timed-out-completion").await;
        let store = SessionTemporalStore::new(harness.registered.as_ref());
        store
            .begin_or_join_session_refresh(SessionRefreshBeginOrJoinRequestV1::new(
                SessionId::new("timed-out-completion").unwrap(),
                SessionRefreshFrontierV1::new(0, 0).unwrap(),
            ))
            .await
            .unwrap();
        let recovery = store.running_session_refreshes().await.unwrap().remove(0);
        let state = SessionTemporalRefreshWakeState::default();
        assert!(state.claim_terminal_attempt(&recovery));
        let mut report = SessionTemporalRefreshPassReport::default();

        reject_staged_completion(
            &store,
            &state,
            ClaimedTerminalAttempt::new(&state, recovery.clone()),
            SessionStoreError::DeadlineExceeded,
            &mut report,
        )
        .await;

        assert_eq!(
            report.retry_class,
            Some(SessionProjectionWorkerRetryClass::Deadline)
        );
        assert_eq!(report.terminal_errors, 0);
        assert!(
            state.claim_terminal_attempt(&recovery),
            "a completion that missed its deadline must be retried, not held as terminal"
        );
    }

    #[test]
    fn deterministic_storage_refusals_are_not_retryable() {
        // The schema-contract trigger that refused eleven hours of identical
        // progress rows in #1794: transport-level `Storage`, but replaying it
        // can never succeed.
        let refused = SessionStoreError::storage(
            "persist session refresh progress",
            EngineError::Sqlite {
                operation: "execute",
                code: Some(19),
                extended_code: Some(1811),
                message: "invalid session refresh progress".to_owned(),
            },
        );
        assert!(!is_retryable_storage(&refused));

        // Contention is the transient case the retry loop exists for.
        assert!(is_retryable_storage(&SessionStoreError::storage(
            "persist session refresh progress",
            EngineError::Busy,
        )));

        // Typed contract failures were already terminal and stay terminal.
        assert!(!is_retryable_storage(
            &SessionStoreError::InvalidStateTransition {
                context: "refresh progress successor",
            }
        ));
    }

    #[test]
    fn dropping_worker_instrumentation_clears_pending_state_once() {
        let state = SessionTemporalRefreshWakeState::default();
        {
            let _instrumentation = SessionTemporalRefreshWorkerInstrumentation::new(&state);
            state.requeue_projection();
            state.wake_history();
            state.mark_worker_busy();
            state.update_history_retry_state(true);
        }

        assert!(state.dirty.load(Ordering::Acquire));
        assert!(state.has_pending_work());
        assert!(!state.busy.load(Ordering::Acquire));
        assert!(!state.history_retry_pending());

        state.cancel();
        assert!(!state.dirty.load(Ordering::Acquire));
        assert!(!state.has_pending_work());
    }

    #[tokio::test]
    async fn refused_history_admission_keeps_its_fifo_turn_across_wait_repolls() {
        let admission = Arc::new(Semaphore::new(0));
        let mut release = HistoryRelease::admission(&admission);
        {
            let first_wait = release.released();
            tokio::pin!(first_wait);
            assert!(
                std::future::poll_fn(|cx| std::task::Poll::Ready(first_wait.as_mut().poll(cx)))
                    .await
                    .is_pending(),
                "the refused worker must register its FIFO turn"
            );
        }

        let later = Arc::clone(&admission).acquire_owned();
        tokio::pin!(later);
        assert!(
            std::future::poll_fn(|cx| std::task::Poll::Ready(later.as_mut().poll(cx)))
                .await
                .is_pending(),
            "a second profile must queue behind the first"
        );

        admission.add_permits(1);
        let first_permit = tokio::time::timeout(Duration::from_secs(5), release.released())
            .await
            .expect("original waiter must receive its permit")
            .expect("admission must remain open");
        assert!(
            std::future::poll_fn(|cx| std::task::Poll::Ready(later.as_mut().poll(cx)))
                .await
                .is_pending(),
            "re-polling must not move the first waiter behind another profile"
        );
        drop(first_permit);
        let later_permit = tokio::time::timeout(Duration::from_secs(5), later)
            .await
            .expect("later profile must receive the released permit")
            .expect("admission must remain open");
        drop(later_permit);
    }

    #[test]
    fn terminal_history_backoff_clears_only_after_an_admitted_unblocked_pass() {
        let admitted = HistoryRelease::Capacity(SessionHistoricalCapacityRelease::new(Vec::new()));
        let refused = HistoryRelease::admission(&Arc::new(Semaphore::new(0)));
        assert!(!clears_blocked_history_backoff(None, Some(&admitted)));
        for made_progress in [false, true] {
            let blocked = SessionHistoricalIngestOutcome::Blocked {
                reason_code: "projection_store_corrupt".to_owned(),
                made_progress,
            };
            assert!(
                !clears_blocked_history_backoff(Some(&blocked), Some(&admitted)),
                "a healthy sibling's progress cannot reset a corrupt provider's backoff"
            );
            let pending = SessionHistoricalIngestOutcome::Pending { made_progress };
            assert!(clears_blocked_history_backoff(
                Some(&pending),
                Some(&admitted)
            ));
            assert!(!clears_blocked_history_backoff(
                Some(&pending),
                Some(&refused)
            ));
            let retryable = SessionHistoricalIngestOutcome::Retryable {
                reason_code: "provider_temporarily_unavailable".to_owned(),
                made_progress,
            };
            assert!(clears_blocked_history_backoff(
                Some(&retryable),
                Some(&admitted)
            ));
            assert!(!clears_blocked_history_backoff(
                Some(&retryable),
                Some(&refused)
            ));
        }
        let admission_saturated = SessionHistoricalIngestOutcome::Retryable {
            reason_code: HISTORY_ADMISSION_SATURATED_REASON.to_owned(),
            made_progress: false,
        };
        assert!(
            !clears_blocked_history_backoff(Some(&admission_saturated), Some(&refused)),
            "blocked, admission-refused, then blocked again must retain escalating backoff"
        );
        assert!(clears_blocked_history_backoff(
            Some(&SessionHistoricalIngestOutcome::Complete),
            Some(&admitted)
        ));
        assert!(!clears_blocked_history_backoff(
            Some(&SessionHistoricalIngestOutcome::Cancelled),
            Some(&admitted)
        ));
    }

    #[test]
    fn a_window_that_committed_coverage_continues_and_one_that_did_not_awaits_release() {
        assert_eq!(
            history_continuation(Some(SessionHistoricalIngestOutcome::Pending {
                made_progress: true,
            })),
            HistoryContinuation::Immediate
        );
        assert_eq!(
            history_continuation(Some(SessionHistoricalIngestOutcome::Pending {
                made_progress: false,
            })),
            HistoryContinuation::AwaitRelease
        );
        assert_eq!(
            history_continuation(Some(SessionHistoricalIngestOutcome::Retryable {
                reason_code: "ingest_pass_backpressured".to_owned(),
                made_progress: true,
            })),
            HistoryContinuation::Immediate,
            "a backpressured window resumes from the coverage it committed"
        );
        assert_eq!(
            history_continuation(Some(SessionHistoricalIngestOutcome::Retryable {
                reason_code: "history_admission_saturated".to_owned(),
                made_progress: false,
            })),
            HistoryContinuation::AwaitRelease
        );
        assert_eq!(
            history_continuation(Some(SessionHistoricalIngestOutcome::Complete)),
            HistoryContinuation::Settled
        );
    }

    #[test]
    fn an_admitted_window_publishes_before_the_next_history_window() {
        let unpublished = SessionTemporalRefreshPassReport {
            projected_batches: 1,
            backlog: Some(84),
            ..SessionTemporalRefreshPassReport::default()
        };
        assert_eq!(
            window_follow_up(
                HistoryContinuation::Immediate,
                projection_still_unpublished(&unpublished),
                projection_published_work(&unpublished),
                false,
            ),
            WindowFollowUp::PublishBeforeNextHistory,
            "a progressing history window with a projection backlog must not open the next window"
        );
        assert_eq!(
            window_follow_up(
                HistoryContinuation::AwaitRelease,
                projection_still_unpublished(&unpublished),
                projection_published_work(&unpublished),
                false,
            ),
            WindowFollowUp::PublishBeforeNextHistory,
            "a retryable yield must publish before its release opens the next window"
        );

        let still_moving = SessionTemporalRefreshPassReport {
            completed: 16,
            backlog: Some(68),
            ..SessionTemporalRefreshPassReport::default()
        };
        assert_eq!(
            window_follow_up(
                HistoryContinuation::Settled,
                projection_still_unpublished(&still_moving),
                projection_published_work(&still_moving),
                true,
            ),
            WindowFollowUp::PublishBeforeNextHistory,
            "projection-only passes keep the hold while the admitted window is still unpublished"
        );

        let published = SessionTemporalRefreshPassReport {
            completed: 16,
            backlog: Some(0),
            ..SessionTemporalRefreshPassReport::default()
        };
        assert_eq!(
            window_follow_up(
                HistoryContinuation::Settled,
                projection_still_unpublished(&published),
                projection_published_work(&published),
                true,
            ),
            WindowFollowUp::ContinueHistory,
            "a published window releases the next history window"
        );

        let stalled = SessionTemporalRefreshPassReport {
            backlog: Some(68),
            ..SessionTemporalRefreshPassReport::default()
        };
        assert_eq!(
            window_follow_up(
                HistoryContinuation::Settled,
                projection_still_unpublished(&stalled),
                projection_published_work(&stalled),
                true,
            ),
            WindowFollowUp::ContinueHistory,
            "a projection pass that moves nothing must not spin ahead of history"
        );

        assert_eq!(
            window_follow_up(HistoryContinuation::AwaitRelease, true, false, false),
            WindowFollowUp::AwaitHistoryRelease,
            "a yield whose projection pass moved nothing still waits for a release"
        );
    }

    #[test]
    fn pending_history_windows_take_precedence_over_derived_summaries() {
        assert!(!history_allows_summary_convergence(Some(
            SessionHistoricalIngestOutcome::Pending {
                made_progress: true,
            },
        )));
        assert!(!history_allows_summary_convergence(Some(
            SessionHistoricalIngestOutcome::Retryable {
                reason_code: "provider_busy".to_owned(),
                made_progress: false,
            },
        )));
        assert!(history_allows_summary_convergence(Some(
            SessionHistoricalIngestOutcome::Complete,
        )));
        assert!(history_allows_summary_convergence(Some(
            SessionHistoricalIngestOutcome::Blocked {
                reason_code: "invalid_observation_contract".to_owned(),
                made_progress: false,
            },
        )));
        assert!(history_allows_summary_convergence(None));
    }

    #[test]
    fn a_terminal_history_window_releases_the_full_convergence_page() {
        assert_eq!(
            lcm_convergence_admission(Some(SessionHistoricalIngestOutcome::Complete)),
            LcmConvergenceAdmission::Admitted
        );
    }
}
