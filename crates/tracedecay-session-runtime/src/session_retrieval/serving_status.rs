use super::contract::{
    SessionRetrievalUnavailable, SessionRetrievalUnavailableReason,
    SessionRetrievalWorkerStatusView,
};
use tracedecay_sessions::serving::{
    SessionProjectionServingState, SessionProjectionServingStatus,
    SessionProjectionServingStatusPort, SessionProjectionStaleReason,
    SessionProjectionUnavailableReason,
};

pub(super) fn not_current_unavailable(
    status_port: &dyn SessionProjectionServingStatusPort,
) -> Option<SessionRetrievalUnavailable> {
    let status = status_port.serving_status();
    // Each refusal reason increments its own static counter so a profile can
    // separate historical-convergence staleness from refresh-worker outages
    // without ever recording session or project identity.
    let reason = match &status.state {
        SessionProjectionServingState::Current => return None,
        SessionProjectionServingState::Stale { reason } => match reason {
            SessionProjectionStaleReason::HistoricalConvergence => {
                SessionRetrievalUnavailableReason::HistoricalConvergence
            }
            SessionProjectionStaleReason::HistoricalRetry { .. } => {
                SessionRetrievalUnavailableReason::HistoricalRetry
            }
            SessionProjectionStaleReason::HistoricalBlocked { .. } => {
                SessionRetrievalUnavailableReason::HistoricalBlocked
            }
        },
        SessionProjectionServingState::Unavailable { reason } => match *reason {
            SessionProjectionUnavailableReason::WorkerMissing => {
                SessionRetrievalUnavailableReason::RefreshWorkerMissing
            }
            SessionProjectionUnavailableReason::WorkerRecovering => {
                SessionRetrievalUnavailableReason::RefreshWorkerRecovering
            }
            SessionProjectionUnavailableReason::WorkerStalled => {
                SessionRetrievalUnavailableReason::RefreshWorkerStalled
            }
            SessionProjectionUnavailableReason::WorkerStopped => {
                SessionRetrievalUnavailableReason::RefreshWorkerStopped
            }
        },
    };
    Some(SessionRetrievalUnavailable {
        reason,
        worker: Some(worker_status(&status)),
    })
}

fn worker_status(status: &SessionProjectionServingStatus) -> SessionRetrievalWorkerStatusView {
    SessionRetrievalWorkerStatusView {
        last_progress_at_unix_micros: status.last_progress_at_unix_micros,
        backlog: status.backlog,
        blocker: status.blocker,
        retry_class: status.retry_class,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracedecay_sessions::serving::{
        RefreshWorkerMissing, SessionConvergenceStatus, SessionProjectionWorkerBlocker,
        SessionProjectionWorkerRetryClass,
    };

    fn status(
        blocker: Option<SessionProjectionWorkerBlocker>,
        retry_class: Option<SessionProjectionWorkerRetryClass>,
    ) -> SessionProjectionServingStatus {
        SessionProjectionServingStatus {
            state: SessionProjectionServingState::Unavailable {
                reason: SessionProjectionUnavailableReason::WorkerStopped,
            },
            last_progress_at_unix_micros: Some(1_765_000_000_000_000),
            backlog: 7,
            blocker,
            retry_class,
            convergence: SessionConvergenceStatus::unavailable(),
            history: None,
        }
    }

    #[test]
    fn worker_status_keeps_canonical_snake_case_labels() {
        let blockers = [
            (
                SessionProjectionWorkerBlocker::WorkerMissing,
                "worker_missing",
            ),
            (
                SessionProjectionWorkerBlocker::WorkerPanicked,
                "worker_panicked",
            ),
            (
                SessionProjectionWorkerBlocker::WorkerStopped,
                "worker_stopped",
            ),
            (SessionProjectionWorkerBlocker::Storage, "storage"),
            (SessionProjectionWorkerBlocker::Projector, "projector"),
            (SessionProjectionWorkerBlocker::Deadline, "deadline"),
        ];
        let retry_classes = [
            (SessionProjectionWorkerRetryClass::Storage, "storage"),
            (SessionProjectionWorkerRetryClass::Projector, "projector"),
            (SessionProjectionWorkerRetryClass::Deadline, "deadline"),
        ];

        for (blocker, expected) in blockers {
            let worker = worker_status(&status(
                Some(blocker),
                Some(SessionProjectionWorkerRetryClass::Storage),
            ));
            let value = serde_json::to_value(worker).expect("worker status serializes");
            assert_eq!(value["blocker"], expected);
        }
        for (retry_class, expected) in retry_classes {
            let worker = worker_status(&status(
                Some(SessionProjectionWorkerBlocker::Deadline),
                Some(retry_class),
            ));
            let value = serde_json::to_value(worker).expect("worker status serializes");
            assert_eq!(value["retry_class"], expected);
        }
    }

    #[test]
    fn missing_worker_refusal_serializes_present_blocker_and_absent_retry() {
        let unavailable = not_current_unavailable(&RefreshWorkerMissing)
            .expect("the missing-worker port is a refusal");
        assert_eq!(
            unavailable.reason,
            SessionRetrievalUnavailableReason::RefreshWorkerMissing
        );
        let worker = unavailable.worker.expect("worker status is present");
        let value = serde_json::to_value(worker).expect("worker status serializes");

        assert_eq!(
            value,
            serde_json::json!({
                "last_progress_at_unix_micros": null,
                "backlog": 0,
                "blocker": "worker_missing",
                "retry_class": null,
            })
        );
    }
}
