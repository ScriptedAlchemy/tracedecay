//! Root integration tests for the daemon invocation service.
//!
//! These suites use composition-root fixtures (`TraceDecay`, host-admission,
//! session retrieval). Pure unit tests live in `tracedecay-daemon-service`.

use std::sync::Arc;

use tracedecay_application::feedback::observations::FeedbackObservationEmitterV1;
use tracedecay_application::lsp_runtime::DaemonLspSessionFactory;
use tracedecay_contracts::ResolvedScope;
use tracedecay_contracts::feedback::observations::FeedbackSourceEventV1;
use tracedecay_daemon_service::UnavailableFeedbackCycleRuntimeV1;
use tracedecay_domain::{ManifestDigest, ProjectId, UtcMicros};
use tracedecay_lsp::{
    AdmittedRoot, CanonicalContextProjectionAuthority, CanonicalDiagnosticRefreshRequest,
    CanonicalDiagnosticSnapshotAuthority, ContextProjectionOutcome, ContextProjectionRegistration,
    ContextProjectionRequest, GatewayCapabilities, GenerationDiagnostics,
    LspAnalyzerCancellationAuthority, LspRequestId, LspRuntimeFailure, LspRuntimeFuture,
    UnavailableSemanticProvider, UpstreamCapabilities,
};

#[derive(Default)]
struct RecordingFeedbackCycleObservations(std::sync::Mutex<Vec<FeedbackSourceEventV1>>);

impl FeedbackObservationEmitterV1 for RecordingFeedbackCycleObservations {
    fn observe_source_event(
        &self,
        _input: &tracedecay_domain::feedback::FeedbackEvaluationInputV1,
        source_event: FeedbackSourceEventV1,
    ) {
        self.0.lock().expect("observations").push(source_event);
    }

    fn observe_source_event_for_subject(
        &self,
        _subject_digest: ManifestDigest,
        _observed_at: UtcMicros,
        source_event: FeedbackSourceEventV1,
    ) {
        self.0.lock().expect("observations").push(source_event);
    }
}

struct UnavailableDiagnosticAuthority;

impl CanonicalDiagnosticSnapshotAuthority for UnavailableDiagnosticAuthority {
    fn refresh(
        &self,
        _request: CanonicalDiagnosticRefreshRequest,
    ) -> LspRuntimeFuture<Result<GenerationDiagnostics, LspRuntimeFailure>> {
        Box::pin(async { Err(LspRuntimeFailure::new("test-diagnostics-unavailable")) })
    }
}

struct UnavailableCancellationAuthority;

impl LspAnalyzerCancellationAuthority for UnavailableCancellationAuthority {
    fn cancel_request(&self, _root: &AdmittedRoot, _request_id: &LspRequestId) -> bool {
        false
    }
}

struct UnavailableContextAuthority;

impl CanonicalContextProjectionAuthority for UnavailableContextAuthority {
    fn registrations(&self) -> Vec<ContextProjectionRegistration> {
        Vec::new()
    }

    fn snapshot(
        &self,
        _root: AdmittedRoot,
        _request_id: LspRequestId,
        _request: ContextProjectionRequest,
    ) -> LspRuntimeFuture<ContextProjectionOutcome> {
        Box::pin(async { ContextProjectionOutcome::Unsupported })
    }
}

fn unavailable_lsp_session_factory() -> Arc<DaemonLspSessionFactory> {
    Arc::new(DaemonLspSessionFactory::new(
        Arc::new(unavailable_feedback_cycle(Arc::new(
            RecordingFeedbackCycleObservations::default(),
        ))),
        Arc::new(UnavailableSemanticProvider),
        Arc::new(UnavailableDiagnosticAuthority),
        Arc::new(UnavailableCancellationAuthority),
        Arc::new(UnavailableContextAuthority),
        GatewayCapabilities::default(),
        UpstreamCapabilities::default(),
    ))
}

fn unavailable_feedback_cycle(
    observations: Arc<RecordingFeedbackCycleObservations>,
) -> UnavailableFeedbackCycleRuntimeV1 {
    UnavailableFeedbackCycleRuntimeV1::new(
        ProjectId::new("project.feedback-cycle-unavailable").expect("project"),
        observations,
    )
}

/// An absolute project root and the `file:` URI that resolves back to it on
/// the running host.
///
/// The daemon maps an admitted root URI to the owning project by converting it
/// with `Url::to_file_path`, and that conversion rejects a drive-less path on
/// Windows. A hardcoded `file:///name` fixture is therefore a Unix-only shape:
/// it resolves to no owner on Windows and every LSP open is refused.
/// `name` is a `/`-separated relative path such as `projects/recovery-a`.
pub(super) fn admitted_root_fixture(name: &str) -> (std::path::PathBuf, String) {
    if cfg!(windows) {
        (
            std::path::PathBuf::from(format!("C:\\{}", name.replace('/', "\\"))),
            format!("file:///C:/{name}"),
        )
    } else {
        (
            std::path::PathBuf::from(format!("/{name}")),
            format!("file:///{name}"),
        )
    }
}

mod configuration_registrars_tests;
mod lsp_lease_tests;
mod types_tests;
