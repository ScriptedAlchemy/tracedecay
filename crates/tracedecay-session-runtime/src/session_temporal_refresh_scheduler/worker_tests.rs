use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use tracedecay_domain::{SessionId, UtcMicros};
use tracedecay_global_db::RegisteredGlobalDbLeaseV1;
use tracedecay_global_db::tests::harness::RegisteredGlobalDbHarness;
use tracedecay_lcm::{LcmCompressionOverrides, LcmCompressionRequest, LcmError, LcmSummarizerMode};
use tracedecay_session_temporal_store::{SessionRefreshRecoveryV1, SessionTemporalStore};
use tracedecay_store::{
    SessionRefreshBeginOrJoinRequestV1, SessionRefreshFrontierV1, SessionRefreshProgressV1,
    SessionRefreshReceiptRequestV1, SessionRefreshStore, SessionRefreshTerminalStateV1,
    SessionTemporalProjectionBatchV1,
};

use super::history::{
    SessionHistoricalCapacityRelease, SessionHistoricalIngestOutcome, SessionHistoricalIngestPass,
    SessionHistoricalIngestor, SessionHistoricalPass, SharedSessionHistoricalIngestor,
};
use super::projector::{
    CanonicalSessionTemporalProjector, SessionTemporalRefreshEffect, SessionTemporalRefreshPolicy,
    SessionTemporalRefreshProjectionFuture, SessionTemporalRefreshProjector,
    SessionTemporalRefreshProjectorError, zero_refresh_coverage,
};
use super::registry::{SessionTemporalRefreshPassReport, SessionTemporalRefreshSchedulerRegistry};
use super::wake::{
    HistoricalAdmissionView, SESSION_HISTORY_IMPORT_PAUSED_REASON, SessionTemporalRefreshWake,
    SessionTemporalRefreshWakeState, enabled_idle_notification,
};
use super::worker::{
    apply_refresh_effect, history_idle_recheck_at, run_session_temporal_refresh_pass,
    run_session_temporal_refresh_scheduler,
};
use crate::lcm_effects::DaemonLcmEffectService;
use tracedecay_sessions::ProviderPassUnits;
use tracedecay_sessions::serving::{
    SessionConvergenceState, SessionHistoryProgressState, SessionProjectionServingState,
    SessionProjectionServingStatusPort, SessionProjectionStaleReason,
    SessionProjectionWorkerRetryClass,
};

#[test]
fn blocked_history_idle_recheck_waits_for_terminal_backoff() {
    let now = Instant::now();
    let discovery = Duration::from_mins(1);

    assert_eq!(history_idle_recheck_at(now, None), now + discovery);
    assert_eq!(
        history_idle_recheck_at(now, Some(now + Duration::from_secs(20))),
        now + discovery,
        "a shorter terminal delay cannot turn the idle loop into a spin"
    );
    assert_eq!(
        history_idle_recheck_at(now, Some(now + Duration::from_mins(8))),
        now + Duration::from_mins(8),
        "a blocked worker must not wake every minute before retry admission"
    );
    assert_eq!(
        history_idle_recheck_at(now, Some(now - Duration::from_secs(1))),
        now + discovery,
        "expired backoff resumes the normal discovery cadence"
    );
}

async fn begin_empty_refreshes(
    store: &SessionTemporalStore<'_, tracedecay_global_db::RegisteredGlobalDb>,
    names: impl IntoIterator<Item = &'static str>,
) {
    for name in names {
        store
            .begin_or_join_session_refresh(SessionRefreshBeginOrJoinRequestV1::new(
                SessionId::new(name).expect("session id"),
                SessionRefreshFrontierV1::new(0, 0).expect("empty frontier"),
            ))
            .await
            .expect("running recovery");
    }
}

fn summary_request(session_id: &str) -> LcmCompressionRequest {
    LcmCompressionRequest {
        provider: "codex".to_owned(),
        session_id: session_id.to_owned(),
        messages: (0..4)
            .map(|index| {
                serde_json::json!({
                    "id": format!("message-{index}"),
                    "role": if index % 2 == 0 { "user" } else { "assistant" },
                    "content": format!("durable context message {index}"),
                    "timestamp": index + 1,
                })
            })
            .collect(),
        current_tokens: Some(1_000),
        focus_topic: None,
        ignore_session_patterns: Vec::new(),
        stateless_session_patterns: Vec::new(),
        ignore_message_patterns: Vec::new(),
        expected_current_frontier_store_id: None,
        overrides: LcmCompressionOverrides {
            threshold_tokens: Some(1),
            fresh_tail_count: Some(1),
            ..Default::default()
        },
        summarizer: LcmSummarizerMode::Provided {
            summary_text: "Summary of the durable context".to_owned(),
            route: None,
            extraction_result: None,
        },
    }
}

#[tokio::test]
async fn summary_publication_waits_for_its_session_refresh() {
    let harness = RegisteredGlobalDbHarness::open("summary-refresh-settlement").await;
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    let session_id = "summary-refresh-session";
    begin_empty_refreshes(&store, [session_id, "unrelated-refused-session"]).await;
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let service = DaemonLcmEffectService::new(
        harness.registered.clone(),
        None,
        None,
        Some(Arc::new(state.handle())),
    );
    let mut compression =
        tokio::spawn(async move { service.compress(summary_request(session_id)).await });
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::select! {
            result = &mut compression => panic!("summary must join its unfinished refresh: {result:?}"),
            _ = state.wake.notified() => {},
        }
    }).await.expect("summary did not request projection settlement");

    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(SessionRefusingProjector {
            refused: SessionId::new("unrelated-refused-session").unwrap(),
        }),
        Arc::new(std::sync::RwLock::new(None)),
        Arc::new(tokio::sync::Semaphore::new(0)),
        SessionTemporalRefreshPolicy::default(),
    ));
    let response = tokio::time::timeout(Duration::from_secs(5), compression).await;
    state.cancel();
    worker.await.expect("refresh worker exits on cancellation");
    let response = response.expect("summary did not settle").unwrap().unwrap();
    assert_eq!(response.summary_nodes_created, 1);
    let status = harness
        .registered
        .lcm_status("codex", Some(session_id))
        .await
        .unwrap();
    assert_eq!(status.raw_message_count, 4);
    assert_eq!(status.summary_node_count, 1);
}

#[tokio::test]
async fn cancelled_refresh_does_not_publish_a_summary() {
    let harness = RegisteredGlobalDbHarness::open("summary-refresh-cancelled").await;
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    let session_id = "summary-cancelled-session";
    begin_empty_refreshes(&store, [session_id]).await;
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    state.cancel();
    let service = DaemonLcmEffectService::new(
        harness.registered.clone(),
        None,
        None,
        Some(Arc::new(state.handle())),
    );
    let error = service
        .compress(summary_request(session_id))
        .await
        .unwrap_err();
    assert!(matches!(error, LcmError::StaleSummaryGeneration { .. }));
    let status = harness
        .registered
        .lcm_status("codex", Some(session_id))
        .await
        .unwrap();
    assert_eq!(status.summary_node_count, 0);
    assert_eq!(status.raw_message_count, 0);
}

#[tokio::test]
async fn durable_recovery_progresses_before_another_discovery_scan() {
    let harness = RegisteredGlobalDbHarness::open("refresh-durable-recovery-first").await;
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    begin_empty_refreshes(&store, ["durable-recovery-first"]).await;
    let state = Arc::new(SessionTemporalRefreshWakeState::default());

    let report = run_session_temporal_refresh_pass(
        &harness.registered,
        &state,
        &CanonicalSessionTemporalProjector,
        SessionTemporalRefreshPolicy {
            max_operations_per_pass: 1,
            ..SessionTemporalRefreshPolicy::default()
        },
    )
    .await;

    assert_eq!(report.projected_batches, 1);
    assert_eq!(report.retryable_errors, 0);
    assert!(
        report.saturated,
        "deferring discovery must schedule a follow-up pass"
    );

    let completion = run_session_temporal_refresh_pass(
        &harness.registered,
        &state,
        &CanonicalSessionTemporalProjector,
        SessionTemporalRefreshPolicy {
            max_operations_per_pass: 1,
            ..SessionTemporalRefreshPolicy::default()
        },
    )
    .await;
    assert_eq!(completion.completed, 1);
    assert_eq!(completion.backlog, Some(0));
    assert!(
        completion.saturated,
        "the final durable completion still owes the deferred discovery scan"
    );

    // The bounded discovery sweep alternates pending-effect and
    // active-generation pages, so the drain settles on the pass that confirms
    // the active sweep is exhausted rather than on the first discovery pass.
    let mut discovery = run_session_temporal_refresh_pass(
        &harness.registered,
        &state,
        &CanonicalSessionTemporalProjector,
        SessionTemporalRefreshPolicy {
            max_operations_per_pass: 1,
            ..SessionTemporalRefreshPolicy::default()
        },
    )
    .await;
    assert!(
        discovery.discovery_advanced,
        "the deferred discovery scan must run"
    );
    for _ in 0..4 {
        assert_eq!(discovery.projected_batches, 0);
        assert_eq!(discovery.completed, 0);
        assert_eq!(discovery.backlog, Some(0));
        if !discovery.saturated {
            break;
        }
        discovery = run_session_temporal_refresh_pass(
            &harness.registered,
            &state,
            &CanonicalSessionTemporalProjector,
            SessionTemporalRefreshPolicy {
                max_operations_per_pass: 1,
                ..SessionTemporalRefreshPolicy::default()
            },
        )
        .await;
    }
    assert!(!discovery.saturated, "discovery settles the bounded drain");
}

/// Never finishes a projection, so every operation outlives its deadline.
struct StalledProjector;

impl SessionTemporalRefreshProjector for StalledProjector {
    fn project<'a>(
        &'a self,
        _database: &'a RegisteredGlobalDbLeaseV1,
        _recovery: SessionRefreshRecoveryV1,
    ) -> SessionTemporalRefreshProjectionFuture<'a> {
        Box::pin(std::future::pending())
    }
}

#[tokio::test]
async fn retryable_recovery_stops_the_pass_and_preserves_unattempted_work() {
    let harness = RegisteredGlobalDbHarness::open("refresh-retry-stops-pass").await;
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    begin_empty_refreshes(&store, ["retry-first", "retry-second"]).await;
    let state = Arc::new(SessionTemporalRefreshWakeState::default());

    let report = run_session_temporal_refresh_pass(
        &harness.registered,
        &state,
        &StalledProjector,
        SessionTemporalRefreshPolicy {
            max_operations_per_pass: 2,
            operation_deadline: Duration::from_millis(10),
            ..SessionTemporalRefreshPolicy::default()
        },
    )
    .await;

    assert_eq!(report.deadline_errors, 1);
    assert_eq!(
        report.retry_class,
        Some(SessionProjectionWorkerRetryClass::Deadline)
    );
    assert_eq!(report.backlog, Some(2));
    assert_eq!(state.pending_recovery_operations().len(), 1);
}

#[tokio::test]
async fn refused_projection_progress_retires_the_refresh_instead_of_retrying() {
    let harness = RegisteredGlobalDbHarness::open("refresh-refused-progress-retires").await;
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    begin_empty_refreshes(&store, ["refused-progress"]).await;
    let recovery = store
        .running_session_refreshes()
        .await
        .expect("recoveries")
        .pop()
        .expect("one running recovery");
    let state = SessionTemporalRefreshWakeState::default();
    let mut report = SessionTemporalRefreshPassReport::default();

    // Progress that claims a second committed batch while submitting the
    // first one. The durable contract refuses it, and every later pass would
    // hand the projector the same state and rebuild the same refused row.
    let progress = SessionRefreshProgressV1::new(
        recovery.operation_id().clone(),
        recovery.session_id().clone(),
        SessionRefreshFrontierV1::new(0, 0).expect("empty frontier"),
        zero_refresh_coverage(),
        2,
        0,
        UtcMicros(1),
    );
    let batch = SessionTemporalProjectionBatchV1::new(
        recovery.session_id().clone(),
        recovery.candidate_generation(),
        recovery.frozen_watermarks().clone(),
        vec![],
        vec![],
        vec![],
    )
    .expect("batch")
    .with_checkpoint(0, 0, 0)
    .expect("checkpoint");

    apply_refresh_effect(
        &store,
        &state,
        &recovery,
        SessionTemporalRefreshEffect::Projection { progress, batch },
        &mut report,
    )
    .await;

    assert_eq!(
        report.failed, 1,
        "a refused progress row must retire the refresh, not stay running"
    );
    assert_eq!(report.retryable_errors, 0);
    assert_eq!(report.terminal_errors, 0);
    assert!(
        store
            .running_session_refreshes()
            .await
            .expect("recoveries")
            .is_empty(),
        "the retired refresh must not be rediscovered"
    );
}

/// Holds its history pass open until the test releases it.
struct GatedHistory {
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

impl SessionHistoricalIngestor for GatedHistory {
    fn run_pass(&self) -> SessionHistoricalIngestPass<'_> {
        Box::pin(async move {
            self.entered.notify_one();
            self.release.notified().await;
            SessionHistoricalIngestOutcome::Complete.into()
        })
    }

    fn capacity_release(&self) -> SessionHistoricalCapacityRelease {
        SessionHistoricalCapacityRelease::new(Vec::new())
    }

    fn cancel(&self) {}
}

/// An already admitted history scan must not hold a live hook behind its window.
#[tokio::test]
async fn a_live_session_publishes_while_a_history_window_is_running() {
    let harness = RegisteredGlobalDbHarness::open("refresh-wake-served-mid-pass").await;
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let history = Arc::new(GatedHistory {
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let ingestor: SharedSessionHistoricalIngestor = history.clone();
    state.wake_history();
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(CanonicalSessionTemporalProjector),
        Arc::new(std::sync::RwLock::new(Some(ingestor))),
        Arc::new(tokio::sync::Semaphore::new(1)),
        SessionTemporalRefreshPolicy::default(),
    ));
    history.entered.notified().await;

    let session_id = SessionId::new("live-during-history").expect("session id");
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    let begun = store
        .begin_or_join_session_refresh(SessionRefreshBeginOrJoinRequestV1::new(
            session_id.clone(),
            SessionRefreshFrontierV1::new(0, 0).expect("empty frontier"),
        ))
        .await
        .expect("running refresh");
    let handle = state.handle();
    let published = handle
        .wake_and_wait_for_session_projection(&session_id, Duration::from_secs(5))
        .await;
    history.release.notify_one();
    state.cancel();
    worker.await.expect("refresh worker exits on cancellation");

    assert!(
        published,
        "the live session must publish while history is held"
    );
    let receipt = store
        .session_refresh_receipt(SessionRefreshReceiptRequestV1::new(
            begun.operation_id().clone(),
            begun.session_id().clone(),
        ))
        .await
        .expect("read publication receipt")
        .expect("the live generation must be durable");
    assert_eq!(receipt.state(), SessionRefreshTerminalStateV1::Complete);
}

/// Every history window advances but waits for the test before returning.
/// This leaves the next window running after the preceding projection drains.
struct ContinuingHistory {
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

impl SessionHistoricalIngestor for ContinuingHistory {
    fn run_pass(&self) -> SessionHistoricalIngestPass<'_> {
        Box::pin(async move {
            self.entered.notify_one();
            self.release.notified().await;
            SessionHistoricalIngestOutcome::Pending {
                made_progress: true,
            }
            .into()
        })
    }

    fn capacity_release(&self) -> SessionHistoricalCapacityRelease {
        SessionHistoricalCapacityRelease::new(Vec::new())
    }

    fn cancel(&self) {
        self.release.notify_one();
    }
}

#[tokio::test]
async fn a_published_wake_does_not_wait_for_the_next_history_window() {
    let harness = RegisteredGlobalDbHarness::open("refresh-join-before-next-history").await;
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let history = Arc::new(ContinuingHistory {
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let ingestor: SharedSessionHistoricalIngestor = history.clone();
    state.wake_history();
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(CanonicalSessionTemporalProjector),
        Arc::new(std::sync::RwLock::new(Some(ingestor))),
        Arc::new(tokio::sync::Semaphore::new(1)),
        SessionTemporalRefreshPolicy::default(),
    ));
    history.entered.notified().await;

    let handle = state.handle();
    let join = handle.wake_and_wait_for_projection(Duration::from_secs(1));
    tokio::pin!(join);
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(join.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    history.release.notify_one();
    history.entered.notified().await;

    assert!(
        join.await,
        "the published wake must join while the next history window is still running"
    );
    state.cancel();
    history.release.notify_one();
    worker.await.expect("refresh worker exits on cancellation");
}

#[tokio::test]
async fn a_live_wake_publishes_before_waiting_for_summary_admission() {
    let harness = RegisteredGlobalDbHarness::open("refresh-join-before-summary-admission").await;
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    let begun = store
        .begin_or_join_session_refresh(SessionRefreshBeginOrJoinRequestV1::new(
            SessionId::new("refresh-before-summary").expect("session id"),
            SessionRefreshFrontierV1::new(0, 0).expect("empty frontier"),
        ))
        .await
        .expect("running refresh");
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let handle = state.handle();
    let join = handle.wake_and_wait_for_projection(Duration::from_secs(5));
    tokio::pin!(join);
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(join.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(CanonicalSessionTemporalProjector),
        Arc::new(std::sync::RwLock::new(None)),
        Arc::new(tokio::sync::Semaphore::new(0)),
        SessionTemporalRefreshPolicy::default(),
    ));

    assert!(
        join.await,
        "summary admission must not hold a live projection"
    );
    let receipt = store
        .session_refresh_receipt(SessionRefreshReceiptRequestV1::new(
            begun.operation_id().clone(),
            begun.session_id().clone(),
        ))
        .await
        .expect("read terminal receipt")
        .expect("joining the wake must publish a terminal receipt");
    assert_eq!(receipt.state(), SessionRefreshTerminalStateV1::Complete);

    state.cancel();
    worker.await.expect("refresh worker exits on cancellation");
}

struct RetryOnceProjector {
    retry_pending: AtomicBool,
}

impl SessionTemporalRefreshProjector for RetryOnceProjector {
    fn project<'a>(
        &'a self,
        database: &'a RegisteredGlobalDbLeaseV1,
        recovery: SessionRefreshRecoveryV1,
    ) -> SessionTemporalRefreshProjectionFuture<'a> {
        Box::pin(async move {
            if self.retry_pending.swap(false, Ordering::AcqRel) {
                Err(SessionTemporalRefreshProjectorError::retryable(
                    "fixture_source_temporarily_busy",
                ))
            } else {
                CanonicalSessionTemporalProjector
                    .project(database, recovery)
                    .await
            }
        })
    }
}

#[tokio::test]
async fn a_retryable_projection_publishes_while_summary_admission_is_blocked() {
    let harness = RegisteredGlobalDbHarness::open("refresh-retry-before-summary-admission").await;
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    let session_id = SessionId::new("refresh-retry-before-summary").expect("session id");
    let begun = store
        .begin_or_join_session_refresh(SessionRefreshBeginOrJoinRequestV1::new(
            session_id.clone(),
            SessionRefreshFrontierV1::new(0, 0).expect("empty frontier"),
        ))
        .await
        .expect("running refresh");
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let handle = state.handle();
    let join = handle.wake_and_wait_for_session_projection(&session_id, Duration::from_secs(5));
    tokio::pin!(join);
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(join.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    let admission = Arc::new(tokio::sync::Semaphore::new(0));
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(RetryOnceProjector {
            retry_pending: AtomicBool::new(true),
        }),
        Arc::new(std::sync::RwLock::new(None)),
        Arc::clone(&admission),
        SessionTemporalRefreshPolicy::default(),
    ));

    // No further wake or summary permit is supplied after the initial refusal.
    // The existing projection retry must independently finish publication.
    let published = join.await;
    state.cancel();
    worker.await.expect("refresh worker exits on cancellation");
    assert!(
        published,
        "summary admission must not strand a zero-progress projection retry"
    );
    assert_eq!(admission.available_permits(), 0);
    let receipt = store
        .session_refresh_receipt(SessionRefreshReceiptRequestV1::new(
            begun.operation_id().clone(),
            begun.session_id().clone(),
        ))
        .await
        .expect("read terminal receipt")
        .expect("the retried projection must settle durably");
    assert_eq!(receipt.state(), SessionRefreshTerminalStateV1::Complete);
}

#[tokio::test]
async fn retryable_projection_does_not_strand_refused_history_admission() {
    let harness = RegisteredGlobalDbHarness::open("history-fifo-projection-retry").await;
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    let session_id = SessionId::new("history-fifo-projection-retry").expect("session id");
    let begun = store
        .begin_or_join_session_refresh(SessionRefreshBeginOrJoinRequestV1::new(
            session_id.clone(),
            SessionRefreshFrontierV1::new(0, 0).expect("empty frontier"),
        ))
        .await
        .expect("running refresh");

    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let history = Arc::new(GatedHistory {
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let ingestor: SharedSessionHistoricalIngestor = history.clone();
    let admission = Arc::new(tokio::sync::Semaphore::new(0));
    let projector = Arc::new(RetryOnceProjector {
        retry_pending: AtomicBool::new(true),
    });
    state.wake_history();
    state.wake();
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        projector.clone(),
        Arc::new(std::sync::RwLock::new(Some(ingestor))),
        Arc::clone(&admission),
        SessionTemporalRefreshPolicy::default(),
    ));
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let idle = enabled_idle_notification(&state);
            if state.is_idle() {
                break;
            }
            idle.await;
        }
    })
    .await
    .expect("retrying projection must finish without a historical permit");
    assert!(
        !projector.retry_pending.load(Ordering::Acquire),
        "projection error must actually be exercised"
    );
    let receipt = store
        .session_refresh_receipt(SessionRefreshReceiptRequestV1::new(
            begun.operation_id().clone(),
            session_id,
        ))
        .await
        .expect("read durable receipt")
        .expect("retried projection completes");
    assert_eq!(receipt.state(), SessionRefreshTerminalStateV1::Complete);
    assert!(
        state.history_retry_pending(),
        "refused historical admission must survive a projection retry"
    );
    assert!(
        !state.history_held_for_projection(),
        "the completed projection releases its publication hold"
    );

    // No new history or projection wake follows: only releasing capacity may
    // resume the original historical waiter.
    admission.add_permits(1);
    tokio::time::timeout(Duration::from_secs(5), history.entered.notified())
        .await
        .expect("historical ingest must resume on its already queued permit");
    history.release.notify_one();
    state.cancel();
    worker
        .await
        .expect("refreshed worker exits on cancellation");
}

#[tokio::test]
async fn a_live_wake_during_summary_admission_preserves_the_queued_turn() {
    let harness = RegisteredGlobalDbHarness::open("refresh-join-during-summary-admission").await;
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let admission = Arc::new(tokio::sync::Semaphore::new(0));
    state.wake();
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(CanonicalSessionTemporalProjector),
        Arc::new(std::sync::RwLock::new(None)),
        Arc::clone(&admission),
        SessionTemporalRefreshPolicy::default(),
    ));
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let idle = enabled_idle_notification(&state);
            if state.is_idle() {
                break;
            }
            idle.await;
        }
    })
    .await
    .expect("worker queues for summary admission before advertising idle");

    // Register another profile behind this worker before the live wake. A
    // projection must not surrender the existing FIFO turn and queue anew.
    let later = admission.acquire();
    tokio::pin!(later);
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(later.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    let begun = store
        .begin_or_join_session_refresh(SessionRefreshBeginOrJoinRequestV1::new(
            SessionId::new("refresh-during-summary").expect("session id"),
            SessionRefreshFrontierV1::new(0, 0).expect("empty frontier"),
        ))
        .await
        .expect("running refresh");
    assert!(
        state
            .handle()
            .wake_and_wait_for_projection(Duration::from_secs(5))
            .await,
        "a new wake must publish while summary admission has no permits"
    );
    let receipt = store
        .session_refresh_receipt(SessionRefreshReceiptRequestV1::new(
            begun.operation_id().clone(),
            begun.session_id().clone(),
        ))
        .await
        .expect("read terminal receipt")
        .expect("joining the wake must publish a terminal receipt");
    assert_eq!(receipt.state(), SessionRefreshTerminalStateV1::Complete);
    assert_eq!(admission.available_permits(), 0);

    admission.add_permits(1);
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(later.as_mut().poll(cx)))
            .await
            .is_pending(),
        "the worker's original summary admission must retain the first turn"
    );
    state.cancel();
    worker.await.expect("refresh worker exits on cancellation");
}

#[tokio::test]
async fn a_live_projection_keeps_its_queued_history_admission_turn() {
    let harness = RegisteredGlobalDbHarness::open("history-fifo-survives-projection").await;
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let history = Arc::new(GatedHistory {
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let ingestor: SharedSessionHistoricalIngestor = history.clone();
    let admission = Arc::new(tokio::sync::Semaphore::new(0));
    state.wake_history();
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(CanonicalSessionTemporalProjector),
        Arc::new(std::sync::RwLock::new(Some(ingestor))),
        Arc::clone(&admission),
        SessionTemporalRefreshPolicy::default(),
    ));
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let idle = enabled_idle_notification(&state);
            if state.is_idle() {
                break;
            }
            idle.await;
        }
    })
    .await
    .expect("refused historical worker must queue before advertising idle");

    let later = Arc::clone(&admission).acquire_owned();
    tokio::pin!(later);
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(later.as_mut().poll(cx)))
            .await
            .is_pending()
    );

    let before = state.pass_count.load(Ordering::Acquire);
    state.wake();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let idle = enabled_idle_notification(&state);
            if state.pass_count.load(Ordering::Acquire) > before && state.is_idle() {
                break;
            }
            idle.await;
        }
    })
    .await
    .expect("live projection must finish without consuming summary admission");

    admission.add_permits(1);
    tokio::time::timeout(Duration::from_secs(5), history.entered.notified())
        .await
        .expect("the original historical worker must receive the first permit");
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(later.as_mut().poll(cx)))
            .await
            .is_pending(),
        "another profile cannot overtake the historical worker after its live wake"
    );
    history.release.notify_one();
    let later_permit = tokio::time::timeout(Duration::from_secs(5), later)
        .await
        .expect("later profile must receive the historical worker's released permit")
        .expect("admission must remain open");
    drop(later_permit);
    state.cancel();
    worker
        .await
        .expect("historical worker exits on cancellation");
}

#[tokio::test]
async fn publishing_a_bounded_projection_backlog_keeps_the_original_history_turn() {
    let harness = RegisteredGlobalDbHarness::open("history-fifo-projection-backlog").await;
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    begin_empty_refreshes(&store, ["history-fifo-first", "history-fifo-second"]).await;
    let recoveries = store
        .running_session_refreshes()
        .await
        .expect("two durable projection obligations");
    assert_eq!(recoveries.len(), 2);

    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let history = Arc::new(GatedHistory {
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let ingestor: SharedSessionHistoricalIngestor = history.clone();
    let admission = Arc::new(tokio::sync::Semaphore::new(0));
    state.wake_history();
    state.wake();
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(CanonicalSessionTemporalProjector),
        Arc::new(std::sync::RwLock::new(Some(ingestor))),
        Arc::clone(&admission),
        SessionTemporalRefreshPolicy {
            max_operations_per_pass: 1,
            ..SessionTemporalRefreshPolicy::default()
        },
    ));

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let idle = enabled_idle_notification(&state);
            if state.is_idle() {
                break;
            }
            idle.await;
        }
    })
    .await
    .expect("both projection batches must publish without a history permit");
    assert!(
        state.history_retry_pending(),
        "historical admission remains queued"
    );
    assert!(
        !state.history_held_for_projection(),
        "publication hold is released before waiting for admission"
    );
    assert_eq!(
        state.pass_count.load(Ordering::Acquire),
        1 + 2 * recoveries.len() + 1,
        "one history refusal, each projection and completion, then deferred discovery"
    );
    assert!(
        store.running_session_refreshes().await.unwrap().is_empty(),
        "the bounded drain leaves no durable recovery behind"
    );
    for recovery in recoveries {
        let receipt = store
            .session_refresh_receipt(SessionRefreshReceiptRequestV1::new(
                recovery.operation_id().clone(),
                recovery.session_id().clone(),
            ))
            .await
            .expect("read durable projection receipt")
            .expect("both projections must settle");
        assert_eq!(receipt.state(), SessionRefreshTerminalStateV1::Complete);
    }

    let later = Arc::clone(&admission).acquire_owned();
    tokio::pin!(later);
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(later.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    admission.add_permits(1);
    tokio::time::timeout(Duration::from_secs(5), history.entered.notified())
        .await
        .expect("original historical waiter must retain the first admission");
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(later.as_mut().poll(cx)))
            .await
            .is_pending(),
        "a later profile cannot overtake publication's queued history turn"
    );
    history.release.notify_one();
    let later_permit = tokio::time::timeout(Duration::from_secs(5), later)
        .await
        .expect("later profile receives the released history permit")
        .expect("admission remains open");
    drop(later_permit);
    state.cancel();
    worker
        .await
        .expect("historical worker exits on cancellation");
}

#[tokio::test]
async fn cancelled_historical_waiter_releases_its_queued_turn() {
    let harness = RegisteredGlobalDbHarness::open("history-fifo-cancel").await;
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let history = Arc::new(GatedHistory {
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let ingestor: SharedSessionHistoricalIngestor = history;
    let admission = Arc::new(tokio::sync::Semaphore::new(0));
    state.wake_history();
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(CanonicalSessionTemporalProjector),
        Arc::new(std::sync::RwLock::new(Some(ingestor))),
        Arc::clone(&admission),
        SessionTemporalRefreshPolicy::default(),
    ));
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let idle = enabled_idle_notification(&state);
            if state.is_idle() {
                break;
            }
            idle.await;
        }
    })
    .await
    .expect("refused history wait must be queued");

    let later = Arc::clone(&admission).acquire_owned();
    tokio::pin!(later);
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(later.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    state.cancel();
    worker
        .await
        .expect("cancelled worker must exit and drop its FIFO turn");
    admission.add_permits(1);
    let later_permit = tokio::time::timeout(Duration::from_secs(5), later)
        .await
        .expect("later profile must receive the cancelled worker's permit")
        .expect("admission must remain open");
    drop(later_permit);
}

struct ControlledProjector {
    reject: AtomicBool,
}

/// Fails one session while every other session uses the production projector.
struct SessionRefusingProjector {
    refused: SessionId,
}

impl SessionTemporalRefreshProjector for SessionRefusingProjector {
    fn project<'a>(
        &'a self,
        database: &'a RegisteredGlobalDbLeaseV1,
        recovery: SessionRefreshRecoveryV1,
    ) -> SessionTemporalRefreshProjectionFuture<'a> {
        Box::pin(async move {
            if recovery.session_id() == &self.refused {
                Err(SessionTemporalRefreshProjectorError::terminal(
                    "fixture_session_projection_refused",
                ))
            } else {
                CanonicalSessionTemporalProjector
                    .project(database, recovery)
                    .await
            }
        })
    }
}

#[tokio::test]
async fn named_projection_join_survives_an_unrelated_session_failure() {
    let harness = RegisteredGlobalDbHarness::open("refresh-join-session-isolation").await;
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    let successful = SessionId::new("projection-accepted").expect("successful session");
    let refused = SessionId::new("projection-refused").expect("refused session");
    begin_empty_refreshes(&store, ["projection-accepted", "projection-refused"]).await;
    let recoveries = store.running_session_refreshes().await.expect("recoveries");
    assert_eq!(recoveries.len(), 2);
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let handle = state.handle();
    let successful_join =
        handle.wake_and_wait_for_session_projection(&successful, Duration::from_secs(5));
    let refused_join =
        handle.wake_and_wait_for_session_projection(&refused, Duration::from_secs(5));
    let aggregate_join = handle.wake_and_wait_for_projection(Duration::from_secs(5));
    tokio::pin!(successful_join, refused_join, aggregate_join);
    // Put all three obligations in the same pass before starting the worker.
    // The unnamed caller still owns the aggregate failure contract.
    let started = Instant::now();
    let pending = std::future::poll_fn(|cx| {
        std::task::Poll::Ready((
            successful_join.as_mut().poll(cx).is_pending(),
            refused_join.as_mut().poll(cx).is_pending(),
            aggregate_join.as_mut().poll(cx).is_pending(),
        ))
    })
    .await;
    assert_eq!(pending, (true, true, true));
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(SessionRefusingProjector {
            refused: refused.clone(),
        }),
        Arc::new(std::sync::RwLock::new(None)),
        Arc::new(tokio::sync::Semaphore::new(0)),
        SessionTemporalRefreshPolicy::default(),
    ));

    let (successful_result, refused_result, aggregate_result) =
        tokio::join!(successful_join, refused_join, aggregate_join);
    let elapsed = started.elapsed();
    let worker_status = handle.status();
    let passes = state.pass_count.load(Ordering::Acquire);
    let idle = state.is_idle();
    state.cancel();
    worker.await.expect("worker exits on cancellation");
    let mut receipts = Vec::with_capacity(recoveries.len());
    for recovery in recoveries {
        let receipt = store
            .session_refresh_receipt(SessionRefreshReceiptRequestV1::new(
                recovery.operation_id().clone(),
                recovery.session_id().clone(),
            ))
            .await;
        receipts.push((recovery.session_id().clone(), receipt));
    }
    assert!(
        successful_result,
        "another session cannot veto a committed publication; elapsed={elapsed:?}, \
         refused={refused_result}, aggregate={aggregate_result}, worker={worker_status:?}, \
         passes={passes}, idle={idle}, receipts={receipts:?}"
    );
    assert!(
        !refused_result,
        "the failed session must refuse its own join"
    );
    assert!(
        !aggregate_result,
        "unnamed sweeps must retain aggregate failure"
    );
    for (session_id, receipt) in receipts {
        let receipt = receipt
            .expect("read durable receipt")
            .expect("both sessions must settle durably");
        let expected = if session_id == successful {
            SessionRefreshTerminalStateV1::Complete
        } else {
            SessionRefreshTerminalStateV1::Failed
        };
        assert_eq!(receipt.state(), expected);
    }
}

impl SessionTemporalRefreshProjector for ControlledProjector {
    fn project<'a>(
        &'a self,
        database: &'a RegisteredGlobalDbLeaseV1,
        recovery: SessionRefreshRecoveryV1,
    ) -> SessionTemporalRefreshProjectionFuture<'a> {
        Box::pin(async move {
            if self.reject.load(Ordering::Acquire) {
                Err(SessionTemporalRefreshProjectorError::terminal(
                    "fixture_projection_refused",
                ))
            } else {
                CanonicalSessionTemporalProjector
                    .project(database, recovery)
                    .await
            }
        })
    }
}

#[tokio::test]
async fn projection_joins_keep_their_result_when_later_work_settles_differently() {
    for reject_first in [false, true] {
        let label = format!("refresh-join-result-reject-first-{reject_first}");
        let harness = RegisteredGlobalDbHarness::open(&label).await;
        let store = SessionTemporalStore::new(harness.registered.as_ref());
        begin_empty_refreshes(&store, ["first-projection"]).await;
        let state = Arc::new(SessionTemporalRefreshWakeState::default());
        let history = Arc::new(ContinuingHistory {
            entered: tokio::sync::Notify::new(),
            release: tokio::sync::Notify::new(),
        });
        let ingestor: SharedSessionHistoricalIngestor = history.clone();
        let projector = Arc::new(ControlledProjector {
            reject: AtomicBool::new(reject_first),
        });
        state.wake_history();
        let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
            harness.registered.clone(),
            Arc::clone(&state),
            projector.clone(),
            Arc::new(std::sync::RwLock::new(Some(ingestor))),
            Arc::new(tokio::sync::Semaphore::new(1)),
            SessionTemporalRefreshPolicy::default(),
        ));
        history.entered.notified().await;

        let handle = state.handle();
        let first = handle.wake_and_wait_for_projection(Duration::from_secs(5));
        tokio::pin!(first);
        assert!(
            std::future::poll_fn(|cx| std::task::Poll::Ready(first.as_mut().poll(cx)))
                .await
                .is_pending()
        );
        history.release.notify_one();
        history.entered.notified().await;

        // Do not poll the first join again until a different projection has
        // settled with the opposite result. Neither result may overwrite the
        // one already delivered to the earlier request.
        projector.reject.store(!reject_first, Ordering::Release);
        begin_empty_refreshes(&store, ["second-projection"]).await;
        let second = handle.wake_and_wait_for_projection(Duration::from_secs(5));
        tokio::pin!(second);
        assert!(
            std::future::poll_fn(|cx| std::task::Poll::Ready(second.as_mut().poll(cx)))
                .await
                .is_pending()
        );
        history.release.notify_one();
        assert_eq!(second.await, reject_first);
        assert_eq!(first.await, !reject_first);

        state.cancel();
        history.release.notify_one();
        worker.await.expect("refresh worker exits on cancellation");
    }
}

/// Replays scripted passes, each with its own provider unit tallies.
struct TalliedHistory {
    passes: std::sync::Mutex<std::collections::VecDeque<SessionHistoricalPass>>,
}

impl SessionHistoricalIngestor for TalliedHistory {
    fn run_pass(&self) -> SessionHistoricalIngestPass<'_> {
        let pass = self
            .passes
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| SessionHistoricalIngestOutcome::Complete.into());
        Box::pin(async move { pass })
    }

    fn capacity_release(&self) -> SessionHistoricalCapacityRelease {
        SessionHistoricalCapacityRelease::new(Vec::new())
    }

    fn cancel(&self) {}
}

fn assert_history_paused(
    wake: &SessionTemporalRefreshWake,
    expected_passes: u64,
    expected_serving_state: SessionProjectionServingState,
) {
    let status = wake.serving_status();
    assert_eq!(
        status.history.expect("mounted history status").passes,
        expected_passes
    );
    assert_eq!(
        status.convergence.state,
        SessionConvergenceState::Blocked {
            reason_code: SESSION_HISTORY_IMPORT_PAUSED_REASON.to_owned(),
        }
    );
    assert_eq!(status.convergence.epoch, 0);
    assert_eq!(status.convergence.converged_at_unix_micros, None);
    assert_eq!(status.state, expected_serving_state);
    assert!(
        !wake
            .target()
            .expect("retained worker")
            .history_recheck_enabled()
    );
}

#[tokio::test]
async fn paused_history_preserves_live_projection_and_explicit_bounded_continuations() {
    let harness = RegisteredGlobalDbHarness::open("paused-history-live-and-explicit").await;
    let registry = SessionTemporalRefreshSchedulerRegistry::default();
    assert!(registry.automatic_history_import_enabled());
    assert!(!registry.pin_automatic_history_import(false));
    assert!(
        !registry.pin_automatic_history_import(true),
        "restart policy is pinned"
    );
    let path = harness.registered.db_path().to_path_buf();
    let history = Arc::new(TalliedHistory {
        passes: std::sync::Mutex::new(
            [
                SessionHistoricalIngestOutcome::Pending {
                    made_progress: true,
                }
                .into(),
                SessionHistoricalIngestOutcome::Complete.into(),
                SessionHistoricalIngestOutcome::Blocked {
                    reason_code: "provider_history_unavailable".to_owned(),
                    made_progress: false,
                }
                .into(),
            ]
            .into(),
        ),
    });
    let wake = registry
        .ensure_profile_with_history(path.clone(), harness.registered.clone(), history.clone())
        .await;
    tokio::time::timeout(Duration::from_secs(5), registry.wait_profile_idle(&path))
        .await
        .expect("paused mount settles");
    assert_history_paused(
        &wake,
        0,
        SessionProjectionServingState::Stale {
            reason: SessionProjectionStaleReason::HistoricalBlocked {
                reason_code: SESSION_HISTORY_IMPORT_PAUSED_REASON.to_owned(),
            },
        },
    );

    let session_id = SessionId::new("live-while-history-paused").expect("session id");
    let store = SessionTemporalStore::new(harness.registered.as_ref());
    let begun = store
        .begin_or_join_session_refresh(SessionRefreshBeginOrJoinRequestV1::new(
            session_id.clone(),
            SessionRefreshFrontierV1::new(0, 0).expect("empty frontier"),
        ))
        .await
        .expect("live refresh admission");
    assert!(
        wake.wake_and_wait_for_session_projection(&session_id, Duration::from_secs(5))
            .await
    );
    let receipt = store
        .session_refresh_receipt(SessionRefreshReceiptRequestV1::new(
            begun.operation_id().clone(),
            begun.session_id().clone(),
        ))
        .await
        .expect("durable live receipt")
        .expect("published live generation");
    assert_eq!(receipt.state(), SessionRefreshTerminalStateV1::Complete);

    // Publication returns before the worker's derived summary pass settles.
    // Occupy capacity only after that existing fair turn has finished, so
    // the next refusal belongs to the explicit history admission below.
    tokio::time::timeout(Duration::from_secs(5), registry.wait_profile_idle(&path))
        .await
        .expect("the live projection and its derived work settle before capacity is held");
    let admission = registry.historical_ingest_admission();
    let held = admission
        .try_acquire_many(u32::try_from(admission.available_permits()).unwrap())
        .expect("occupy history capacity");
    assert_eq!(
        wake.schedule_historical_admission(),
        HistoricalAdmissionView::Scheduled
    );
    tokio::time::timeout(Duration::from_secs(5), registry.wait_profile_idle(&path))
        .await
        .expect("explicit admission defers without blocking projection");
    assert!(wake.target().unwrap().history_recheck_enabled());
    assert_eq!(wake.serving_status().history.unwrap().passes, 0);
    drop(held);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            registry.wait_profile_idle(&path).await;
            if wake.serving_status().history.unwrap().passes == 2 {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("explicit import drains both bounded passes");
    assert_history_paused(&wake, 2, SessionProjectionServingState::Current);

    for _ in 0..3 {
        registry
            .ensure_profile_with_history(path.clone(), harness.registered.clone(), history.clone())
            .await;
        tokio::time::timeout(Duration::from_secs(5), registry.wait_profile_idle(&path))
            .await
            .expect("ordinary mount stays idle");
        assert_history_paused(&wake, 2, SessionProjectionServingState::Current);
    }

    assert_eq!(
        wake.schedule_historical_admission(),
        HistoricalAdmissionView::Scheduled
    );
    assert_eq!(
        wake.serving_status().state,
        SessionProjectionServingState::Stale {
            reason: SessionProjectionStaleReason::HistoricalConvergence,
        },
        "another explicit import invalidates the previous completed frontier"
    );
    tokio::time::timeout(Duration::from_secs(5), registry.wait_profile_idle(&path))
        .await
        .expect("provider failure settles without resuming automatic history");
    let status = wake.serving_status();
    assert_eq!(status.history.unwrap().passes, 3);
    assert_eq!(
        status.state,
        SessionProjectionServingState::Stale {
            reason: SessionProjectionStaleReason::HistoricalBlocked {
                reason_code: "provider_history_unavailable".to_owned(),
            },
        },
        "a configured pause cannot hide a real failure of the admitted import"
    );
    assert_eq!(
        status.convergence.state,
        SessionConvergenceState::Blocked {
            reason_code: "provider_history_unavailable".to_owned(),
        }
    );
    assert!(!wake.target().unwrap().history_recheck_enabled());
    registry.shutdown().await;
}

#[tokio::test]
async fn paused_history_resumes_an_explicit_admission_when_its_ingestor_attaches() {
    let harness = RegisteredGlobalDbHarness::open("paused-history-late-ingestor").await;
    let registry = SessionTemporalRefreshSchedulerRegistry::default();
    registry.pin_automatic_history_import(false);
    let path = harness.registered.db_path().to_path_buf();
    let wake = registry
        .ensure_profile(path.clone(), harness.registered.clone())
        .await;
    assert_eq!(
        wake.schedule_historical_admission(),
        HistoricalAdmissionView::Scheduled
    );
    tokio::time::timeout(Duration::from_secs(5), registry.wait_profile_idle(&path))
        .await
        .expect("missing ingestor settles truthfully");
    assert!(
        matches!(wake.serving_status().state, SessionProjectionServingState::Stale {
        reason: SessionProjectionStaleReason::HistoricalBlocked { reason_code },
    } if reason_code == "history_ingestor_missing")
    );
    let history = Arc::new(TalliedHistory {
        passes: std::sync::Mutex::new([SessionHistoricalIngestOutcome::Complete.into()].into()),
    });
    registry
        .ensure_profile_with_history(path.clone(), harness.registered.clone(), history)
        .await;
    tokio::time::timeout(Duration::from_secs(5), registry.wait_profile_idle(&path))
        .await
        .expect("retained explicit admission resumes");
    assert_history_paused(&wake, 1, SessionProjectionServingState::Current);
    registry.shutdown().await;
}

/// Status reads catch-up progress from the worker that ran the passes: each
/// provider's dispositions sum across passes, and a pass that commits work
/// keeps the stall count at zero.
#[tokio::test]
async fn the_worker_reports_provider_units_summed_over_its_history_passes() {
    let harness = RegisteredGlobalDbHarness::open("refresh-history-progress").await;
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let units = |units_projected, units_parked| ProviderPassUnits {
        units_projected,
        units_parked,
        ..ProviderPassUnits::default()
    };
    let history = Arc::new(TalliedHistory {
        passes: std::sync::Mutex::new(
            [
                SessionHistoricalPass {
                    outcome: SessionHistoricalIngestOutcome::Pending {
                        made_progress: true,
                    },
                    made_progress: true,
                    provider_units: [("codex", units(1, 0)), ("cursor", units(0, 1))].into(),
                },
                SessionHistoricalPass {
                    outcome: SessionHistoricalIngestOutcome::Complete,
                    made_progress: true,
                    provider_units: [("cursor", units(1, 0))].into(),
                },
            ]
            .into(),
        ),
    });
    let ingestor: SharedSessionHistoricalIngestor = history;
    let handle = state.handle();
    assert_eq!(
        handle
            .serving_status()
            .history
            .expect("a mounted worker reports catch-up progress")
            .state(),
        SessionHistoryProgressState::AwaitingFirstPass
    );
    state.wake_history();
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(CanonicalSessionTemporalProjector),
        Arc::new(std::sync::RwLock::new(Some(ingestor))),
        Arc::new(tokio::sync::Semaphore::new(1)),
        SessionTemporalRefreshPolicy::default(),
    ));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while handle
        .serving_status()
        .history
        .is_none_or(|history| history.passes < 2)
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the worker must record both history passes, saw {:?}",
            handle.serving_status().history
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let progress = handle
        .serving_status()
        .history
        .expect("a mounted worker reports catch-up progress");
    assert_eq!(progress.passes, 2);
    assert_eq!(progress.passes_without_progress, 0);
    assert!(progress.last_progress_at_unix_micros.is_some());
    assert_eq!(progress.state(), SessionHistoryProgressState::Advancing);
    assert_eq!(
        progress.provider_units.into_iter().collect::<Vec<_>>(),
        vec![("codex", units(1, 0)), ("cursor", units(1, 1))]
    );
    state.cancel();
    worker.await.expect("refresh worker exits on cancellation");
}

async fn wait_worker_idle(state: &SessionTemporalRefreshWakeState) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let idle = enabled_idle_notification(state);
            if state.is_idle() {
                break;
            }
            idle.await;
        }
    })
    .await
    .expect("the worker settles idle");
}

/// A converged project's idle recheck that waits for the shared history
/// admission ran no pass. On a daemon with many mounted projects that
/// admission is saturated by other projects' backlogs, so reporting the
/// refusal as `historical_retry:history_admission_saturated` left every
/// converged project stale and converging indefinitely (#4861). Owed work
/// still reports the saturated admission it waits on; see
/// `retained_history_precedes_summary_admission_on_worker_start`.
#[tokio::test]
async fn a_refused_idle_recheck_keeps_a_converged_frontier_current() {
    let harness = RegisteredGlobalDbHarness::open("refused-idle-recheck").await;
    let state = Arc::new(SessionTemporalRefreshWakeState::default());
    let history = Arc::new(TalliedHistory {
        passes: std::sync::Mutex::new(std::collections::VecDeque::new()),
    });
    let ingestor: SharedSessionHistoricalIngestor = history;
    let admission = Arc::new(tokio::sync::Semaphore::new(1));
    let handle = state.handle();
    state.mark_history_pending();
    state.wake_history();
    let worker = tokio::spawn(run_session_temporal_refresh_scheduler(
        harness.registered.clone(),
        Arc::clone(&state),
        Arc::new(CanonicalSessionTemporalProjector),
        Arc::new(std::sync::RwLock::new(Some(ingestor))),
        Arc::clone(&admission),
        SessionTemporalRefreshPolicy::default(),
    ));
    wait_worker_idle(&state).await;
    let converged = handle.serving_status();
    assert_eq!(converged.state, SessionProjectionServingState::Current);
    assert_eq!(
        converged.convergence.state,
        SessionConvergenceState::Converged
    );
    assert_eq!(converged.history.expect("history status").passes, 1);

    // Another project's backlog holds the only permit while the idle timer
    // rechecks this converged frontier.
    let held = Arc::clone(&admission)
        .try_acquire_owned()
        .expect("the converged worker released its permit");
    state.wake_history();
    wait_worker_idle(&state).await;
    let waiting = handle.serving_status();
    assert_eq!(
        waiting.state,
        SessionProjectionServingState::Current,
        "a refused recheck ran no pass and cannot invalidate the converged frontier"
    );
    assert_eq!(
        waiting.convergence.state,
        SessionConvergenceState::Converged
    );
    assert_eq!(waiting.history.expect("history status").passes, 1);

    // The queued recheck keeps its turn and runs once the permit frees.
    drop(held);
    tokio::time::timeout(Duration::from_secs(5), async {
        while handle
            .serving_status()
            .history
            .is_none_or(|history| history.passes < 2)
            || handle.serving_status().state != SessionProjectionServingState::Current
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the queued admission turn runs its pass");
    state.cancel();
    worker.await.expect("refresh worker exits on cancellation");
}
