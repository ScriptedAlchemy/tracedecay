//! Concrete feedback runtime over existing project-store authorities.
//!
//! Durable publications use the project database's existing transactional
//! metadata lane. Request and continuation handles use the existing
//! response-handle store. Diagnostic expansion uses `DiagnosticsStore`.
//! This module adds no database table, cache, cursor codec, retry loop, or
//! provider execution path. Authorization consumes the daemon-resolved
//! `ProjectSourceAccessSnapshot` once per operation and issues one receipt.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{Mutex as AsyncMutex, mpsc};
use tracedecay_contracts::feedback::observations::{
    FeedbackAnchorOperationV1, FeedbackCoverageV1, FeedbackObservationDeliveryV1,
    FeedbackObservationEnvelopeV1, FeedbackOutcomeV1, FeedbackSourceEventV1,
};
use tracedecay_contracts::feedback::{
    FEEDBACK_DIAGNOSTICS_CAPABILITY_ID_V1, FEEDBACK_DIAGNOSTICS_USE_CASE_ID_V1,
    FEEDBACK_EXPAND_CAPABILITY_ID_V1, FEEDBACK_EXPAND_USE_CASE_ID_V1,
    FEEDBACK_GET_CAPABILITY_ID_V1, FEEDBACK_GET_USE_CASE_ID_V1, FEEDBACK_LIST_CAPABILITY_ID_V1,
    FEEDBACK_LIST_USE_CASE_ID_V1, FeedbackCycleDedupePort, FeedbackCycleDedupeState,
    FeedbackDiagnosticsReadRequestV1, FeedbackDiagnosticsReadResultV1, FeedbackExpandRequestV1,
    FeedbackExpandResultV1, FeedbackFindingLocationV1, FeedbackFindingReadV1, FeedbackGetRequestV1,
    FeedbackGetResultV1, FeedbackListRequestV1, FeedbackListResultV1, FeedbackObservationPort,
    FeedbackPortFuture, FeedbackPublicationReadPort, FeedbackPublicationRecordState,
    FeedbackPublicationV1, FeedbackReadPort, FeedbackReadPortContext, FeedbackReadPortFuture,
    FeedbackReadService, FeedbackRouteAuthorizationPort, feedback_surface_operation,
};
use tracedecay_contracts::{
    ApplicationContractError, ApplicationOperation, ApplicationProblem, AuthorityReceipt,
    CancellationContext, CapabilityGrantId, CapabilityGrantSnapshot, Deadline, DisclosureClass,
    EvidenceDomain, OpaqueCursor, PageRequest, PolicyDecisionRef, RequestAdmission, RequestContext,
    RequestId, ResolvedScope, ResultProjection, RetrievalOrder, RetrievalRequestMeta,
    RetryDirective, now_micros,
};
use tracedecay_domain::errors::TraceDecayError;
use tracedecay_domain::feedback::{
    FeedbackCycleTerminationV1, FeedbackDedupeKeyV1, FeedbackFindingId, FeedbackFindingV1,
};
use tracedecay_domain::{
    ActorId, ComponentVersion, CursorBindingMismatchV1, FileOccurrenceId, ManifestDigest,
    UtcMicros, canonical_sha256,
};
use tracedecay_store::DiagnosticStore;
use tracedecay_tool_catalog::{CapabilityId, UseCaseId};
use tracing::Instrument;

use super::concrete_evidence::{complete, cursor_refused, interruption, unavailable};
use super::observations::{
    DurableFeedbackObservationQueueAdapterV1, DurableFeedbackObservationSinkV1,
    FeedbackObservationAdapter, FeedbackObservationEmitterV1, FeedbackObservationReadModelV1,
    FeedbackObservationSinkOutcome,
};
use super::owner::{
    AuthorizedFeedbackReadRequestV1, DaemonFeedbackReadOwnerV1, FeedbackReadOperationV1,
    FeedbackReadRequestAuthority, FeedbackReadRequestAuthorityFuture,
    FeedbackReadRequestResolutionV1, FeedbackReadRequestV1,
};
use crate::diagnostics_publication::{
    CodeIndexPublicationIdentityPortV1, CodeIndexPublicationIdentityV1, read_current_indexed_file,
};
use crate::diagnostics_store::DiagnosticsStore;
use crate::project_open_authorization::mounted_grant_expires_at;
use crate::source_authorization::ProjectSourceAccessSnapshot;
use tracedecay_runtime_core::db::engine::params;
use tracedecay_runtime_core::db::{Database, DatabaseWriteTransaction};
use tracedecay_runtime_core::native_runtime::{NativeTask, NativeTaskOutcome};
/// The registered handle store [`open_feedback_runtime`] mints request
/// handles into.
pub use tracedecay_session_memory::response_handles::ResponseHandleStore;
use tracedecay_session_memory::response_handles::{
    RESPONSE_HANDLE_TTL_SECS, ResponseHandleLookup, is_valid_response_handle, micros_to_seconds,
};

const PUBLICATION_LEDGER_METADATA_KEY: &str = "feedback.publications.v1";
const OBSERVATION_LEDGER_METADATA_KEY: &str = "feedback.observations.v1";
const PUBLICATION_LEDGER_SCHEMA_VERSION: u16 = 1;
const OBSERVATION_LEDGER_SCHEMA_VERSION: u16 = 3;
const REQUEST_HANDLE_SCHEMA_VERSION: u16 = 1;
const REQUEST_HANDLE_TTL_MICROS: i64 = RESPONSE_HANDLE_TTL_SECS * 1_000_000;
const DEFAULT_EXPANSION_PAGE_SIZE: u32 = 100;
const MAX_STORED_PUBLICATIONS: usize = 4_096;
const MAX_PUBLICATION_LEDGER_BYTES: usize = 8 * 1_024 * 1_024;
const MAX_STORED_OBSERVATIONS: usize = 16_384;
const MAX_STORED_OBSERVATION_BOOTS: usize = 256;
const MAX_OBSERVATION_LEDGER_BYTES: usize = 8 * 1_024 * 1_024;
const OBSERVATION_QUEUE_CAPACITY: usize = 1_024;
const OBSERVATION_SHUTDOWN_CLEAN: u8 = 0;
const OBSERVATION_SHUTDOWN_STORE_FAILED: u8 = 1;
const OBSERVATION_SHUTDOWN_WORKER_FAILED: u8 = 2;

/// Digest-verified source bytes reused across findings in one feedback read.
type IndexedFeedbackFiles = BTreeMap<FileOccurrenceId, Option<(String, Vec<u8>)>>;

pub type ConcreteFeedbackOwner = DaemonFeedbackReadOwnerV1<
    ProjectFeedbackRequestAuthority,
    ProjectFeedbackStore,
    ProjectFeedbackRouteAuthorization,
>;

#[derive(Debug, Error)]
pub enum FeedbackRuntimeError {
    #[error("feedback runtime contract is invalid")]
    Contract(#[from] ApplicationContractError),
    #[error("feedback runtime route access is denied")]
    AccessDenied,
    #[error("feedback runtime store operation failed")]
    Store,
    #[error("feedback runtime handle store failed")]
    HandleStore(#[source] TraceDecayError),
    #[error("feedback runtime record is corrupt")]
    Corrupt,
    #[error("feedback observation worker failed")]
    ObservationWorker,
}

#[derive(Clone)]
pub struct ProjectFeedbackStore {
    database: Database,
    response_handles: ResponseHandleStore,
    source_observations: Option<Arc<dyn FeedbackObservationEmitterV1 + Send + Sync>>,
    project_root: PathBuf,
    code_index_identity: Arc<dyn CodeIndexPublicationIdentityPortV1>,
}

#[derive(Clone)]
pub struct ProjectFeedbackRequestAuthority {
    project_root: PathBuf,
    response_handles: ResponseHandleStore,
    scope: ResolvedScope,
    requester: ActorId,
}

#[derive(Clone)]
pub struct ProjectFeedbackRouteAuthorization {
    access: ProjectSourceAccessSnapshot,
}

impl ProjectFeedbackRouteAuthorization {
    pub fn allows(
        &self,
        context: &RequestContext,
        operation: &ApplicationOperation,
        observed_at: UtcMicros,
    ) -> bool {
        context.admission_at(observed_at) == RequestAdmission::Admitted
            && self.access.allows(context, operation, observed_at)
    }
}

pub struct FeedbackRuntime {
    owner: Arc<ConcreteFeedbackOwner>,
    requests: ProjectFeedbackRequestAuthority,
    publications: ProjectFeedbackStore,
    access: ProjectSourceAccessSnapshot,
    observations: Arc<dyn FeedbackObservationPort + Send + Sync>,
    source_observations: Arc<dyn FeedbackObservationEmitterV1 + Send + Sync>,
    observation_sink: Arc<ProjectFeedbackObservationSinkV1>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredPublicationLedgerV1 {
    schema_version: u16,
    publications: Vec<FeedbackPublicationV1>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredFeedbackObservationLedgerV1 {
    schema_version: u16,
    observations: Vec<FeedbackObservationEnvelopeV1>,
    #[serde(default)]
    retention_dropped: u64,
    #[serde(default)]
    producer_boots: Vec<StoredFeedbackProducerBootV1>,
    #[serde(default)]
    retained_incomplete_boots: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredFeedbackProducerBootV1 {
    boot_id: ManifestDigest,
    last_sequence: u64,
    terminal: bool,
    #[serde(default)]
    last_observed_at: Option<UtcMicros>,
}

struct ProjectFeedbackObservationSinkV1 {
    sender: mpsc::Sender<FeedbackObservationEnvelopeV1>,
    control_sender: mpsc::Sender<FeedbackObservationEnvelopeV1>,
    boot_id: ManifestDigest,
    next_sequence: AtomicU64,
    dropped_count: Arc<AtomicU64>,
    admission: Mutex<()>,
    closed: AtomicBool,
    shutdown_failure: AtomicU8,
    /// Fails with `Err(())` only when the terminal observation was not stored.
    worker: AsyncMutex<Option<NativeTask<Result<(), ()>>>>,
}

impl ProjectFeedbackObservationSinkV1 {
    async fn start(database: Database) -> Result<Self, FeedbackRuntimeError> {
        static BOOT_NONCE: AtomicU64 = AtomicU64::new(0);
        let boot_id = canonical_sha256(&(
            "tracedecay.feedback.producer-boot.v1",
            std::process::id(),
            now_micros(),
            BOOT_NONCE.fetch_add(1, Ordering::Relaxed),
        ))
        .map_err(|_| FeedbackRuntimeError::Corrupt)?;
        persist_feedback_producer_boot(&database, boot_id.clone()).await?;
        let (sender, mut receiver) =
            mpsc::channel::<FeedbackObservationEnvelopeV1>(OBSERVATION_QUEUE_CAPACITY);
        let (control_sender, mut control_receiver) =
            mpsc::channel::<FeedbackObservationEnvelopeV1>(1);
        let dropped_count = Arc::new(AtomicU64::new(0));
        let worker_dropped_count = Arc::clone(&dropped_count);
        let worker = NativeTask::spawn(async move {
            let mut data_open = true;
            let mut control_open = true;
            while data_open || control_open {
                let envelope = tokio::select! {
                    biased;
                    envelope = receiver.recv(), if data_open => {
                        if envelope.is_none() {
                            data_open = false;
                        }
                        envelope
                    },
                    envelope = control_receiver.recv(), if control_open => {
                        if envelope.is_none() {
                            control_open = false;
                        }
                        envelope
                    },
                };
                let Some(mut envelope) = envelope else {
                    continue;
                };
                let terminal = matches!(
                    envelope.source_event.as_ref(),
                    Some(FeedbackSourceEventV1::TelemetryDropObserved { terminal: true, .. })
                );
                let reported_drops =
                    apply_pending_worker_drops(&mut envelope, &worker_dropped_count);
                if persist_feedback_observation(&database, envelope)
                    .await
                    .is_err()
                {
                    saturating_add(&worker_dropped_count, reported_drops.saturating_add(1));
                    if terminal {
                        return Err(());
                    }
                }
                if terminal {
                    return Ok(());
                }
            }
            Ok(())
        })
        .map_err(|_| FeedbackRuntimeError::ObservationWorker)?;
        Ok(Self {
            sender,
            control_sender,
            boot_id,
            next_sequence: AtomicU64::new(0),
            dropped_count,
            admission: Mutex::new(()),
            closed: AtomicBool::new(false),
            shutdown_failure: AtomicU8::new(OBSERVATION_SHUTDOWN_CLEAN),
            worker: AsyncMutex::new(Some(worker)),
        })
    }

    fn close_and_drain(
        self: &Arc<Self>,
    ) -> impl Future<Output = Result<(), FeedbackRuntimeError>> + Send + 'static + use<> {
        let terminal = self.close_admission();
        let sink = Arc::clone(self);
        async move {
            terminal?;
            sink.join_worker().await
        }
    }

    fn close_admission(&self) -> Result<(), FeedbackRuntimeError> {
        let _admission = self
            .admission
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !self.closed.load(Ordering::Acquire) {
            let terminal = self.prepare_terminal_envelope()?;
            self.closed.store(true, Ordering::Release);
            if self.control_sender.try_send(terminal).is_err() {
                self.record_shutdown_failure(&FeedbackRuntimeError::ObservationWorker);
            }
        }
        Ok(())
    }

    #[tracing::instrument(
        name = "usecases.feedback.close_drain",
        level = "trace",
        skip_all,
        fields(producer_boot_id = %self.boot_id)
    )]
    async fn join_worker(&self) -> Result<(), FeedbackRuntimeError> {
        let mut worker = self
            .worker
            .lock()
            .instrument(tracing::trace_span!("usecases.feedback.close_drain.lock"))
            .await;
        let outcome = match worker.as_ref() {
            Some(task) => match task
                .wait()
                .instrument(tracing::trace_span!("usecases.feedback.close_drain.worker"))
                .await
            {
                NativeTaskOutcome::Completed(Ok(())) => Ok(()),
                NativeTaskOutcome::Completed(Err(())) => Err(FeedbackRuntimeError::Store),
                NativeTaskOutcome::Cancelled | NativeTaskOutcome::Panicked(_) => {
                    Err(FeedbackRuntimeError::ObservationWorker)
                }
            },
            None => Ok(()),
        };
        worker.take();
        if let Err(error) = &outcome {
            self.record_shutdown_failure(error);
        }
        self.sticky_shutdown_failure().map_or(outcome, Err)
    }

    fn record_shutdown_failure(&self, error: &FeedbackRuntimeError) {
        let status = match error {
            FeedbackRuntimeError::Store => OBSERVATION_SHUTDOWN_STORE_FAILED,
            _ => OBSERVATION_SHUTDOWN_WORKER_FAILED,
        };
        let _ = self.shutdown_failure.compare_exchange(
            OBSERVATION_SHUTDOWN_CLEAN,
            status,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
    }

    fn sticky_shutdown_failure(&self) -> Option<FeedbackRuntimeError> {
        match self.shutdown_failure.load(Ordering::Acquire) {
            OBSERVATION_SHUTDOWN_CLEAN => None,
            OBSERVATION_SHUTDOWN_STORE_FAILED => Some(FeedbackRuntimeError::Store),
            _ => Some(FeedbackRuntimeError::ObservationWorker),
        }
    }

    fn prepare_terminal_envelope(
        &self,
    ) -> Result<FeedbackObservationEnvelopeV1, FeedbackRuntimeError> {
        loop {
            let dropped = self.dropped_count.load(Ordering::Relaxed);
            let sequence = self.next_sequence.load(Ordering::Relaxed).saturating_add(1);
            let observed_at = now_micros();
            let mut envelope = super::observations::feedback_source_event_envelope_for_subject(
                self.boot_id.clone(),
                observed_at,
                FeedbackSourceEventV1::TelemetryDropObserved {
                    dropped_count: dropped,
                    last_sequence: sequence.saturating_sub(1),
                    terminal: true,
                },
            )
            .ok_or(FeedbackRuntimeError::Corrupt)?;
            envelope
                .assign_delivery(
                    self.boot_id.clone(),
                    sequence,
                    FeedbackObservationDeliveryV1::delivered(dropped),
                )
                .ok_or(FeedbackRuntimeError::Corrupt)?;
            if self
                .dropped_count
                .compare_exchange(dropped, 0, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
            {
                self.next_sequence.store(sequence, Ordering::Relaxed);
                return Ok(envelope);
            }
        }
    }

    fn next_sequence(&self) -> u64 {
        self.next_sequence
            .fetch_add(1, Ordering::Relaxed)
            .saturating_add(1)
    }

    fn record_drop(&self) {
        saturating_add(&self.dropped_count, 1);
    }

    fn restore_drops(&self, dropped: u64) {
        if dropped == 0 {
            return;
        }
        let _ = self
            .dropped_count
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                Some(count.saturating_add(dropped))
            });
    }
}

impl DurableFeedbackObservationSinkV1 for ProjectFeedbackObservationSinkV1 {
    fn enqueue_durable_feedback_observation(
        &self,
        mut envelope: FeedbackObservationEnvelopeV1,
    ) -> FeedbackObservationSinkOutcome {
        let _admission = self
            .admission
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.closed.load(Ordering::Acquire) {
            return FeedbackObservationSinkOutcome::Dropped;
        }
        let sequence = self.next_sequence();
        let dropped = self.dropped_count.swap(0, Ordering::Relaxed);
        if envelope
            .assign_delivery(
                self.boot_id.clone(),
                sequence,
                FeedbackObservationDeliveryV1::delivered(dropped),
            )
            .is_none()
        {
            self.restore_drops(dropped);
            self.record_drop();
            return FeedbackObservationSinkOutcome::Dropped;
        }
        match self.sender.try_send(envelope) {
            Ok(()) => FeedbackObservationSinkOutcome::Enqueued,
            Err(mpsc::error::TrySendError::Full(_) | mpsc::error::TrySendError::Closed(_)) => {
                self.restore_drops(dropped);
                self.record_drop();
                FeedbackObservationSinkOutcome::Dropped
            }
        }
    }
}

impl DurableFeedbackObservationSinkV1 for Arc<ProjectFeedbackObservationSinkV1> {
    fn enqueue_durable_feedback_observation(
        &self,
        envelope: FeedbackObservationEnvelopeV1,
    ) -> FeedbackObservationSinkOutcome {
        self.as_ref().enqueue_durable_feedback_observation(envelope)
    }
}

impl Drop for ProjectFeedbackObservationSinkV1 {
    fn drop(&mut self) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        if let Ok(envelope) = self.prepare_terminal_envelope() {
            self.closed.store(true, Ordering::Release);
            let _ = self.control_sender.try_send(envelope);
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredFeedbackRequestV1 {
    schema_version: u16,
    operation: FeedbackReadOperationV1,
    request: FeedbackReadRequestV1,
    request_id: String,
    scope_digest: ManifestDigest,
    issued_at: UtcMicros,
    expires_at: UtcMicros,
    #[serde(default)]
    after_finding_id: Option<FeedbackFindingId>,
}

/// Concrete factory central daemon integration mounts for one admitted
/// project root.
pub async fn open_feedback_runtime(
    database: Database,
    project_root: impl Into<PathBuf>,
    response_handles: ResponseHandleStore,
    scope: ResolvedScope,
    access: ProjectSourceAccessSnapshot,
    code_index_identity: Arc<dyn CodeIndexPublicationIdentityPortV1>,
) -> Result<FeedbackRuntime, FeedbackRuntimeError> {
    FeedbackRuntime::open(
        database,
        project_root,
        response_handles,
        scope,
        access,
        code_index_identity,
    )
    .await
}

impl FeedbackRuntime {
    #[tracing::instrument(name = "usecases.feedback.open_runtime", level = "trace", skip_all)]
    pub async fn open(
        database: Database,
        project_root: impl Into<PathBuf>,
        response_handles: ResponseHandleStore,
        scope: ResolvedScope,
        access: ProjectSourceAccessSnapshot,
        code_index_identity: Arc<dyn CodeIndexPublicationIdentityPortV1>,
    ) -> Result<Self, FeedbackRuntimeError> {
        scope.validate()?;
        if access.scope != scope {
            return Err(FeedbackRuntimeError::AccessDenied);
        }
        let project_root = project_root.into();
        let requester = access.requester.clone();
        let requests = ProjectFeedbackRequestAuthority {
            project_root: project_root.clone(),
            response_handles: response_handles.clone(),
            scope,
            requester,
        };
        let mut publications = ProjectFeedbackStore {
            database,
            response_handles,
            source_observations: None,
            project_root,
            code_index_identity,
        };
        let route_authorization = ProjectFeedbackRouteAuthorization {
            access: access.clone(),
        };
        let observation_sink =
            Arc::new(ProjectFeedbackObservationSinkV1::start(publications.database.clone()).await?);
        let durable_observations =
            DurableFeedbackObservationQueueAdapterV1::new(Arc::clone(&observation_sink));
        let observation_adapter = Arc::new(FeedbackObservationAdapter::new(durable_observations));
        publications.source_observations = Some(observation_adapter.clone());
        let service = FeedbackReadService::new(
            publications.clone(),
            route_authorization,
            tracedecay_contracts::feedback::feedback_read_operations()?,
        );
        let owner = Arc::new(DaemonFeedbackReadOwnerV1::new(requests.clone(), service));
        Ok(Self {
            owner,
            requests,
            publications,
            access,
            observations: observation_adapter.clone(),
            source_observations: observation_adapter,
            observation_sink,
        })
    }

    /// Close admission immediately and return a join for the terminal write
    /// and worker that owns the project database.
    pub fn close_and_drain_observations(
        &self,
    ) -> impl Future<Output = Result<(), FeedbackRuntimeError>> + Send + 'static + use<> {
        self.observation_sink.close_and_drain()
    }

    pub fn owner(&self) -> Arc<ConcreteFeedbackOwner> {
        Arc::clone(&self.owner)
    }

    pub fn publication_store(&self) -> ProjectFeedbackStore {
        self.publications.clone()
    }

    /// Returns the same daemon-route authorization used by the reader.
    pub fn route_authorization(&self) -> ProjectFeedbackRouteAuthorization {
        ProjectFeedbackRouteAuthorization {
            access: self.access.clone(),
        }
    }

    pub fn observation_port(&self) -> Arc<dyn FeedbackObservationPort + Send + Sync> {
        Arc::clone(&self.observations)
    }

    pub fn source_observation_port(&self) -> Arc<dyn FeedbackObservationEmitterV1 + Send + Sync> {
        Arc::clone(&self.source_observations)
    }

    pub fn project_root(&self) -> &Path {
        &self.requests.project_root
    }

    pub fn response_handles(&self) -> &ResponseHandleStore {
        &self.requests.response_handles
    }

    pub fn scope(&self) -> &ResolvedScope {
        &self.requests.scope
    }

    pub fn request_expiry_at(
        &self,
        observed_at: UtcMicros,
    ) -> Result<UtcMicros, FeedbackRuntimeError> {
        self.requests.expiry_at(observed_at)
    }

    pub async fn mint_request(
        &self,
        request_id: impl Into<String>,
        request: FeedbackReadRequestV1,
        observed_at: UtcMicros,
    ) -> Result<String, FeedbackRuntimeError> {
        self.requests.mint(request_id, request, observed_at).await
    }

    pub async fn mint_diagnostics(
        &self,
        request_id: impl Into<String>,
        request: FeedbackDiagnosticsReadRequestV1,
        observed_at: UtcMicros,
    ) -> Result<String, FeedbackRuntimeError> {
        self.mint_request(
            request_id,
            FeedbackReadRequestV1::Diagnostics(request),
            observed_at,
        )
        .await
    }

    pub async fn mint_list(
        &self,
        request_id: impl Into<String>,
        head_commit_id: Option<tracedecay_domain::CommitId>,
        document: Option<FileOccurrenceId>,
        page_size: u32,
        observed_at: UtcMicros,
    ) -> Result<String, FeedbackRuntimeError> {
        let page = PageRequest::first(page_size)?;
        self.mint_request(
            request_id,
            FeedbackReadRequestV1::List(FeedbackListRequestV1 {
                head_commit_id,
                document,
                page,
            }),
            observed_at,
        )
        .await
    }

    pub async fn mint_get(
        &self,
        request_id: impl Into<String>,
        finding_id: FeedbackFindingId,
        observed_at: UtcMicros,
    ) -> Result<String, FeedbackRuntimeError> {
        self.mint_request(
            request_id,
            FeedbackReadRequestV1::Get(FeedbackGetRequestV1 { finding_id }),
            observed_at,
        )
        .await
    }

    pub async fn mint_expand(
        &self,
        request_id: impl Into<String>,
        request: FeedbackExpandRequestV1,
        observed_at: UtcMicros,
    ) -> Result<String, FeedbackRuntimeError> {
        self.mint_request(
            request_id,
            FeedbackReadRequestV1::Expand(request),
            observed_at,
        )
        .await
    }
}

impl ProjectFeedbackRequestAuthority {
    fn expiry_at(&self, observed_at: UtcMicros) -> Result<UtcMicros, FeedbackRuntimeError> {
        let expires_at = UtcMicros(
            observed_at
                .0
                .saturating_add(REQUEST_HANDLE_TTL_MICROS)
                .min(mounted_grant_expires_at(observed_at).0),
        );
        (expires_at > observed_at)
            .then_some(expires_at)
            .ok_or(FeedbackRuntimeError::AccessDenied)
    }

    pub async fn mint(
        &self,
        request_id: impl Into<String>,
        request: FeedbackReadRequestV1,
        observed_at: UtcMicros,
    ) -> Result<String, FeedbackRuntimeError> {
        validate_request(&request)?;
        let request_id = request_id.into();
        RequestId::new(request_id.clone())?;
        let expires_at = self.expiry_at(observed_at)?;
        store_request_handle(
            &self.response_handles,
            StoredFeedbackRequestV1 {
                schema_version: REQUEST_HANDLE_SCHEMA_VERSION,
                operation: request.operation(),
                request,
                request_id,
                scope_digest: self.scope.scope_digest.clone(),
                issued_at: observed_at,
                expires_at,
                after_finding_id: None,
            },
            observed_at,
        )
        .await
    }

    async fn resolve_record(
        &self,
        operation: FeedbackReadOperationV1,
        handle: &str,
        observed_at: UtcMicros,
    ) -> Result<AuthorizedFeedbackReadRequestV1, FeedbackReadRequestResolutionV1> {
        let mut record = load_handle_content::<StoredFeedbackRequestV1>(
            &self.response_handles,
            handle,
            observed_at,
        )
        .await?;
        let refusal_reason = if record.schema_version != REQUEST_HANDLE_SCHEMA_VERSION {
            Some("schema_version_mismatch")
        } else if record.operation != operation {
            Some("operation_mismatch")
        } else if record.request.operation() != operation {
            Some("request_operation_mismatch")
        } else if record.scope_digest != self.scope.scope_digest {
            Some("scope_digest_mismatch")
        } else if record.issued_at >= record.expires_at {
            Some("invalid_record_expiry")
        } else if observed_at >= record.expires_at {
            Some("expired")
        } else if record.expires_at > mounted_grant_expires_at(observed_at) {
            Some("expiry_exceeds_authority")
        } else if operation != FeedbackReadOperationV1::List && record.after_finding_id.is_some() {
            Some("unexpected_list_cursor")
        } else {
            None
        };
        if let Some(reason) = refusal_reason {
            log_handle_refusal(reason, Some(operation));
            return Err(FeedbackReadRequestResolutionV1::NotFoundOrNotAuthorized);
        }
        if validate_request(&record.request).is_err()
            || RequestId::new(record.request_id.clone()).is_err()
        {
            log_handle_refusal("invalid_request_record", Some(operation));
            return Err(FeedbackReadRequestResolutionV1::NotFoundOrNotAuthorized);
        }
        let (capability, use_case) = operation_ids(operation);
        let capability = CapabilityId::new(capability)
            .map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?;
        let use_case =
            UseCaseId::new(use_case).map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?;
        let grant = CapabilityGrantSnapshot::new(
            CapabilityGrantId::new(format!("grant.daemon.feedback.{handle}"))
                .map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?,
            1,
            canonical_sha256(&(
                "tracedecay.feedback.request-grant.v1",
                handle,
                &record.scope_digest,
                capability.as_str(),
                use_case.as_str(),
            ))
            .map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?,
            ActorId::new("actor.tracedecay-daemon")
                .map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?,
            record.issued_at,
            record.expires_at,
            self.scope.clone(),
            std::collections::BTreeSet::from([capability]),
            std::collections::BTreeSet::from([use_case]),
            DisclosureClass::Evidence,
        )
        .map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?;
        let context = RequestContext::new(
            self.requester.clone(),
            self.scope.clone(),
            grant,
            RequestId::new(record.request_id)
                .map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?,
            Deadline::new(record.expires_at)
                .map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?,
            CancellationContext::active(format!("feedback.request.{handle}"))
                .map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?,
        )
        .map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?;
        if matches!(&record.request, FeedbackReadRequestV1::List(_))
            && record.after_finding_id.is_some()
            && let FeedbackReadRequestV1::List(request) = &mut record.request
        {
            request.page.cursor = Some(
                OpaqueCursor::new(handle.to_owned())
                    .map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?,
            );
        }
        Ok(AuthorizedFeedbackReadRequestV1 {
            context,
            request: record.request,
        })
    }
}

impl FeedbackReadRequestAuthority for ProjectFeedbackRequestAuthority {
    fn resolve<'a>(
        &'a self,
        operation: FeedbackReadOperationV1,
        request_handle: &'a str,
        observed_at: UtcMicros,
    ) -> FeedbackReadRequestAuthorityFuture<'a> {
        Box::pin(async move {
            self.resolve_record(operation, request_handle, observed_at)
                .await
        })
    }
}

impl FeedbackRouteAuthorizationPort for ProjectFeedbackRouteAuthorization {
    fn admit(
        &self,
        context: &RequestContext,
        operation: &ApplicationOperation,
        observed_at: UtcMicros,
    ) -> Result<AuthorityReceipt, ApplicationProblem> {
        match context.admission_at(observed_at) {
            RequestAdmission::Cancelled => {
                return Err(ApplicationProblem::cancelled_before_admission());
            }
            RequestAdmission::TimedOut => {
                return Err(ApplicationProblem::timed_out_before_admission());
            }
            RequestAdmission::GrantExpired => {
                return Err(ApplicationProblem::grant_expired_before_admission());
            }
            RequestAdmission::Admitted => {}
        }
        if !self.allows(context, operation, observed_at) {
            return Err(ApplicationProblem::not_found_or_not_authorized(
                RetryDirective::Never,
            ));
        }
        AuthorityReceipt::from_context(
            context,
            PolicyDecisionRef::new(
                format!("route.feedback.{}", self.access.binding.binding_id.as_str()),
                1,
                self.access.configuration_provenance_digest.clone(),
                ComponentVersion::new("project-source-access.v1").map_err(|_| {
                    ApplicationProblem::not_found_or_not_authorized(RetryDirective::Never)
                })?,
            )
            .map_err(|_| ApplicationProblem::not_found_or_not_authorized(RetryDirective::Never))?,
            observed_at,
        )
        .map_err(|_| ApplicationProblem::not_found_or_not_authorized(RetryDirective::Never))
    }

    fn recheck_publication(
        &self,
        context: &RequestContext,
        operation: &ApplicationOperation,
        admission: &AuthorityReceipt,
        observed_at: UtcMicros,
    ) -> Result<AuthorityReceipt, ApplicationProblem> {
        let current = self.admit(context, operation, observed_at)?;
        if admission.grant_id != current.grant_id
            || admission.grant_revision != current.grant_revision
            || admission.grant_digest != current.grant_digest
            || admission.authorized_scope_digest != current.authorized_scope_digest
            || admission.disclosure != current.disclosure
            || admission.policy != current.policy
        {
            return Err(ApplicationProblem::not_found_or_not_authorized(
                RetryDirective::Never,
            ));
        }
        Ok(current)
    }
}

impl FeedbackCycleDedupePort for ProjectFeedbackStore {
    fn lookup_completed<'a>(
        &'a self,
        context: &'a RequestContext,
        key: &'a FeedbackDedupeKeyV1,
    ) -> FeedbackPortFuture<'a, FeedbackCycleDedupeState> {
        if key.validate().is_err() {
            return Box::pin(async { FeedbackCycleDedupeState::Unavailable });
        }
        Box::pin(async move {
            match self.load_publications().await {
                Ok(publications) => {
                    if publications.iter().any(|publication| {
                        publication.dedupe_key == *key
                            && matches!(
                                publication.result.termination,
                                FeedbackCycleTerminationV1::Clean
                                    | FeedbackCycleTerminationV1::Blocked
                            )
                            && publication_matches_context(publication, context)
                    }) {
                        FeedbackCycleDedupeState::Duplicate
                    } else {
                        FeedbackCycleDedupeState::Unique
                    }
                }
                Err(_) => FeedbackCycleDedupeState::Unavailable,
            }
        })
    }

    fn record_publication<'a>(
        &'a self,
        context: &'a RequestContext,
        publication: &'a FeedbackPublicationV1,
    ) -> FeedbackPortFuture<'a, FeedbackPublicationRecordState> {
        if publication.validate().is_err() {
            return Box::pin(async { FeedbackPublicationRecordState::Unavailable });
        }
        match context.admission_at(publication.authority.revalidated_at) {
            RequestAdmission::Admitted => {}
            RequestAdmission::Cancelled => {
                return Box::pin(async { FeedbackPublicationRecordState::Cancelled });
            }
            RequestAdmission::TimedOut => {
                return Box::pin(async { FeedbackPublicationRecordState::TimedOut });
            }
            RequestAdmission::GrantExpired => {
                return Box::pin(async { FeedbackPublicationRecordState::Unavailable });
            }
        }
        Box::pin(async move {
            if !publication_matches_context(publication, context) {
                return FeedbackPublicationRecordState::Unavailable;
            }
            self.record_publication(publication.clone())
                .await
                .unwrap_or(FeedbackPublicationRecordState::Unavailable)
        })
    }
}

impl FeedbackPublicationReadPort for FeedbackRuntime {
    fn latest_committed<'a>(
        &'a self,
        context: &'a RequestContext,
        observed_at: UtcMicros,
    ) -> FeedbackPortFuture<'a, Option<FeedbackPublicationV1>> {
        if context.admission_at(observed_at) != RequestAdmission::Admitted {
            return Box::pin(async { None });
        }
        let Ok(Some(operation)) = feedback_surface_operation("feedback_list") else {
            return Box::pin(async { None });
        };
        let authorization = self.route_authorization();
        let store = self.publication_store();
        Box::pin(async move {
            if !authorization.allows(context, &operation, observed_at) {
                return None;
            }
            store
                .scoped_publications(context)
                .await
                .ok()?
                .into_iter()
                .max_by(publication_order)
        })
    }
}

/// Publication ledger and anchor owner for the four feedback reads.
///
/// `list` owns stable finding-id ordering and authenticated cursor validation.
/// `expand` accepts only the exact `RetrievalAnchorId` resolved by the
/// server-owned request authority, then hydrates through this store.
impl FeedbackReadPort for ProjectFeedbackStore {
    fn diagnostics<'a>(
        &'a self,
        context: &'a FeedbackReadPortContext<'a>,
        request: &'a FeedbackDiagnosticsReadRequestV1,
    ) -> FeedbackReadPortFuture<'a, FeedbackDiagnosticsReadResultV1> {
        Box::pin(tracing::Instrument::instrument(
            async move {
                let domains = vec![
                    EvidenceDomain::Diagnostic,
                    EvidenceDomain::Graph,
                    EvidenceDomain::Test,
                ];
                if let Some(interrupted) =
                    interruption(context.request, now_micros(), domains.clone())
                {
                    return interrupted;
                }
                let Ok(publications) = self.scoped_publications(context.request).await else {
                    return unavailable(now_micros(), domains);
                };
                let finished_at = now_micros();
                if let Some(interrupted) =
                    interruption(context.request, finished_at, domains.clone())
                {
                    return interrupted;
                }
                let publication = publications
                    .iter()
                    .filter(|publication| {
                        publication.result.scope.head_commit_id == request.head_commit_id
                    })
                    .max_by(|left, right| publication_order(left, right));
                let Some(publication) = publication else {
                    return unavailable(finished_at, domains);
                };
                complete(
                    FeedbackDiagnosticsReadResultV1 {
                        cycle: publication.result.clone(),
                    },
                    vec![publication],
                    domains,
                    None,
                    None,
                    finished_at,
                )
            },
            tracing::trace_span!("usecases.feedback.read_diagnostics"),
        ))
    }

    fn get<'a>(
        &'a self,
        context: &'a FeedbackReadPortContext<'a>,
        request: &'a FeedbackGetRequestV1,
    ) -> FeedbackReadPortFuture<'a, FeedbackGetResultV1> {
        Box::pin(tracing::Instrument::instrument(
            async move {
                let domains = vec![EvidenceDomain::Diagnostic];
                if let Some(interrupted) =
                    interruption(context.request, now_micros(), domains.clone())
                {
                    return interrupted;
                }
                let Ok(publications) = self.scoped_publications(context.request).await else {
                    return unavailable(now_micros(), domains);
                };
                let finished_at = now_micros();
                if let Some(interrupted) =
                    interruption(context.request, finished_at, domains.clone())
                {
                    return interrupted;
                }
                let selected = latest_finding(&publications, &request.finding_id);
                let Some((publication, finding)) = selected else {
                    return unavailable(finished_at, domains);
                };
                let code_index = self.location_index(context.request).await;
                let mut indexed_files = BTreeMap::new();
                let Ok(view) = self
                    .finding_view(
                        context.request,
                        publication,
                        finding,
                        code_index.as_ref(),
                        &mut indexed_files,
                        finished_at,
                    )
                    .await
                else {
                    return unavailable(finished_at, domains);
                };
                let finished_at = now_micros();
                if let Some(interrupted) =
                    interruption(context.request, finished_at, domains.clone())
                {
                    return interrupted;
                }
                complete(
                    FeedbackGetResultV1 { finding: view },
                    vec![publication],
                    domains,
                    None,
                    None,
                    finished_at,
                )
            },
            tracing::trace_span!("usecases.feedback.read_get"),
        ))
    }

    fn expand<'a>(
        &'a self,
        context: &'a FeedbackReadPortContext<'a>,
        request: &'a FeedbackExpandRequestV1,
    ) -> FeedbackReadPortFuture<'a, FeedbackExpandResultV1> {
        Box::pin(tracing::Instrument::instrument(
            async move {
                let domains = vec![EvidenceDomain::Anchor];
                let started_at = now_micros();
                if let Some(interrupted) =
                    interruption(context.request, started_at, domains.clone())
                {
                    self.observe_expansion(
                        context.request,
                        request,
                        interruption_outcome(context.request, started_at),
                        0,
                        started_at,
                    );
                    return interrupted;
                }
                let Ok(publications) = self.scoped_publications(context.request).await else {
                    let observed_at = now_micros();
                    self.observe_expansion(
                        context.request,
                        request,
                        FeedbackOutcomeV1::Unavailable,
                        0,
                        observed_at,
                    );
                    return unavailable(observed_at, domains);
                };
                let mut finished_at = now_micros();
                if let Some(interrupted) =
                    interruption(context.request, finished_at, domains.clone())
                {
                    self.observe_expansion(
                        context.request,
                        request,
                        interruption_outcome(context.request, finished_at),
                        0,
                        finished_at,
                    );
                    return interrupted;
                }
                let Some((publication, finding)) =
                    latest_finding(&publications, &request.finding_id)
                else {
                    self.observe_expansion(
                        context.request,
                        request,
                        FeedbackOutcomeV1::Stale,
                        0,
                        finished_at,
                    );
                    return unavailable(finished_at, domains);
                };
                if finding.retrieval_anchor_id.as_ref() != Some(&request.expansion.anchor) {
                    self.observe_expansion(
                        context.request,
                        request,
                        FeedbackOutcomeV1::Denied,
                        0,
                        finished_at,
                    );
                    return unavailable(finished_at, domains);
                }
                let diagnostics = DiagnosticsStore::new(self.database.clone());
                let Ok(Some(_)) = diagnostics
                    .diagnostic_by_anchor(&request.expansion.anchor)
                    .await
                else {
                    let observed_at = now_micros();
                    self.observe_expansion(
                        context.request,
                        request,
                        FeedbackOutcomeV1::Partial,
                        0,
                        observed_at,
                    );
                    return unavailable(observed_at, domains);
                };
                let expanded = tracedecay_contracts::AnchorExpandResult {
                    anchors: vec![request.expansion.anchor.clone()],
                };
                finished_at = now_micros();
                if let Some(interrupted) =
                    interruption(context.request, finished_at, domains.clone())
                {
                    self.observe_expansion(
                        context.request,
                        request,
                        interruption_outcome(context.request, finished_at),
                        0,
                        finished_at,
                    );
                    return interrupted;
                }
                let code_index = self.location_index(context.request).await;
                let mut indexed_files = BTreeMap::new();
                let Ok(view) = self
                    .finding_view(
                        context.request,
                        publication,
                        finding,
                        code_index.as_ref(),
                        &mut indexed_files,
                        finished_at,
                    )
                    .await
                else {
                    self.observe_expansion(
                        context.request,
                        request,
                        FeedbackOutcomeV1::Unavailable,
                        0,
                        finished_at,
                    );
                    return unavailable(finished_at, domains);
                };
                finished_at = now_micros();
                if let Some(interrupted) =
                    interruption(context.request, finished_at, domains.clone())
                {
                    self.observe_expansion(
                        context.request,
                        request,
                        interruption_outcome(context.request, finished_at),
                        0,
                        finished_at,
                    );
                    return interrupted;
                }
                self.observe_expansion(
                    context.request,
                    request,
                    FeedbackOutcomeV1::Completed,
                    expanded.anchors.len().try_into().unwrap_or(u32::MAX),
                    finished_at,
                );
                complete(
                    FeedbackExpandResultV1 {
                        finding: view,
                        expansion: expanded,
                    },
                    vec![publication],
                    domains,
                    None,
                    None,
                    finished_at,
                )
            },
            tracing::trace_span!("usecases.feedback.read_expand"),
        ))
    }

    fn list<'a>(
        &'a self,
        context: &'a FeedbackReadPortContext<'a>,
        request: &'a FeedbackListRequestV1,
    ) -> FeedbackReadPortFuture<'a, FeedbackListResultV1> {
        Box::pin(tracing::Instrument::instrument(
            async move {
                let domains = vec![EvidenceDomain::Diagnostic];
                if let Some(interrupted) =
                    interruption(context.request, now_micros(), domains.clone())
                {
                    return interrupted;
                }
                let Ok(publications) = self.scoped_publications(context.request).await else {
                    return unavailable(now_micros(), domains);
                };
                let mut finished_at = now_micros();
                if let Some(interrupted) =
                    interruption(context.request, finished_at, domains.clone())
                {
                    return interrupted;
                }
                let mut latest = BTreeMap::<FeedbackFindingId, (usize, FeedbackFindingV1)>::new();
                for (index, publication) in publications.iter().enumerate() {
                    if request
                        .head_commit_id
                        .as_ref()
                        .is_some_and(|head| &publication.result.scope.head_commit_id != head)
                        || request
                            .document
                            .as_ref()
                            .is_some_and(|document| &publication.input.target.file != document)
                        || publications[index + 1..]
                            .iter()
                            .any(|newer| supersedes(newer, publication))
                    {
                        continue;
                    }
                    for finding in &publication.result.findings {
                        match latest.get(&finding.finding_id) {
                            Some((prior, _))
                                if publication_order(&publications[*prior], publication)
                                    == std::cmp::Ordering::Greater => {}
                            _ => {
                                latest.insert(finding.finding_id.clone(), (index, finding.clone()));
                            }
                        }
                    }
                }
                let records: Vec<_> = latest.into_iter().collect();
                let start = match self
                    .list_start(context.request, request, &records, finished_at)
                    .await
                {
                    Ok(start) => start,
                    Err(mismatch) => return cursor_refused(finished_at, domains, &mismatch),
                };
                let end = start
                    .saturating_add(request.page.page_size as usize)
                    .min(records.len());
                let selected = &records[start..end];
                let code_index = if selected
                    .iter()
                    .any(|(_, (_, finding))| finding.diagnostic_projection.is_some())
                {
                    self.location_index(context.request).await
                } else {
                    None
                };
                let mut indexed_files = BTreeMap::new();
                let mut views = Vec::with_capacity(selected.len());
                let mut authorities = Vec::new();
                for (_, (publication_index, finding)) in selected {
                    let publication = &publications[*publication_index];
                    let Ok(view) = self
                        .finding_view(
                            context.request,
                            publication,
                            finding,
                            code_index.as_ref(),
                            &mut indexed_files,
                            finished_at,
                        )
                        .await
                    else {
                        return unavailable(finished_at, domains);
                    };
                    views.push(view);
                    authorities.push(publication);
                }
                let (cursor, expires_at) = if end < records.len() {
                    match self
                        .next_list_handle(
                            context.request,
                            request,
                            &records[end - 1].0,
                            finished_at,
                        )
                        .await
                    {
                        Ok(next) => (Some(next.0), Some(next.1)),
                        Err(_) => {
                            return unavailable(finished_at, domains);
                        }
                    }
                } else {
                    (None, None)
                };
                finished_at = now_micros();
                if let Some(interrupted) =
                    interruption(context.request, finished_at, domains.clone())
                {
                    return interrupted;
                }
                complete(
                    FeedbackListResultV1 { findings: views },
                    authorities,
                    domains,
                    Some((records.len() as u64, cursor)),
                    expires_at,
                    finished_at,
                )
            },
            tracing::trace_span!("usecases.feedback.read_list"),
        ))
    }
}

impl ProjectFeedbackStore {
    pub async fn observation_read_model(
        &self,
    ) -> Result<FeedbackObservationReadModelV1, FeedbackRuntimeError> {
        feedback_observation_read_model(&self.database).await
    }

    fn observe_expansion(
        &self,
        context: &RequestContext,
        request: &FeedbackExpandRequestV1,
        outcome: FeedbackOutcomeV1,
        returned_count: u32,
        observed_at: UtcMicros,
    ) {
        let (Some(observations), Ok(subject_digest)) = (
            self.source_observations.as_ref(),
            canonical_sha256(&(
                "tracedecay.feedback.expansion-observation.v1",
                &context.scope().scope_digest,
                request,
            )),
        ) else {
            return;
        };
        observations.observe_source_event_for_subject(
            subject_digest,
            observed_at,
            FeedbackSourceEventV1::AnchorExpansion {
                operation: FeedbackAnchorOperationV1::EvidenceExpansion,
                outcome,
                returned_count,
                duration_micros: None,
            },
        );
    }

    #[tracing::instrument(
        name = "usecases.feedback.load_publications",
        level = "trace",
        skip_all
    )]
    async fn load_publications(&self) -> Result<Vec<FeedbackPublicationV1>, FeedbackRuntimeError> {
        let Some(encoded) = self
            .database
            .get_metadata(PUBLICATION_LEDGER_METADATA_KEY)
            .await
            .map_err(|_| FeedbackRuntimeError::Store)?
        else {
            return Ok(Vec::new());
        };
        if encoded.len() > MAX_PUBLICATION_LEDGER_BYTES {
            return Err(FeedbackRuntimeError::Corrupt);
        }
        decode_ledger(&encoded)
    }

    async fn scoped_publications(
        &self,
        context: &RequestContext,
    ) -> Result<Vec<FeedbackPublicationV1>, FeedbackRuntimeError> {
        let publications = self.load_publications().await?;
        Ok(publications
            .into_iter()
            .filter(|publication| publication_matches_context(publication, context))
            .collect())
    }

    /// Latest validated durable publication visible in the exact admitted
    /// project/repository/worktree/ref scope. Doctor consumes this mounted read
    /// store; it does not scan provider-local state or mutable paths.
    #[tracing::instrument(name = "usecases.feedback.doctor_latest", level = "trace", skip_all)]
    pub async fn doctor_latest_publication(
        &self,
        context: &RequestContext,
    ) -> Result<Option<FeedbackPublicationV1>, FeedbackRuntimeError> {
        let publication = self
            .scoped_publications(context)
            .await?
            .into_iter()
            .max_by(publication_order);
        if let Some(publication) = &publication {
            publication
                .validate()
                .map_err(|_| FeedbackRuntimeError::Corrupt)?;
        }
        Ok(publication)
    }

    #[tracing::instrument(
        name = "usecases.feedback.record_publication",
        level = "trace",
        skip_all
    )]
    async fn record_publication(
        &self,
        publication: FeedbackPublicationV1,
    ) -> Result<FeedbackPublicationRecordState, FeedbackRuntimeError> {
        publication
            .validate()
            .map_err(|_| FeedbackRuntimeError::Corrupt)?;
        let transaction = self
            .database
            .begin_write_transaction("record feedback publication")
            .await
            .map_err(|_| FeedbackRuntimeError::Store)?;
        let mut publications = load_publication_ledger(&transaction).await?;
        // A durable result identity may replay but may not be rebound to
        // different evidence or a different admission scope.
        if let Some(stored) = publications
            .iter()
            .find(|stored| stored.result.result_id == publication.result.result_id)
        {
            // Saved-content cycle identities remain stable across saves.
            // A fresh observation and revalidation time may reuse the original
            // incomplete record, but its request, evidence and authority may
            // not be rebound. The committed receipt itself remains unchanged.
            let exact_identity = stored == &publication
                || (stored.same_incomplete_evidence(&publication)
                    && stored.input.request == publication.input.request
                    && stored.result == publication.result);
            if !exact_identity
                || stored.result.termination != FeedbackCycleTerminationV1::IncompleteCoverage
            {
                transaction
                    .rollback()
                    .await
                    .map_err(|_| FeedbackRuntimeError::Store)?;
                return if exact_identity {
                    Ok(FeedbackPublicationRecordState::Duplicate)
                } else {
                    Err(FeedbackRuntimeError::Corrupt)
                };
            }
            // An older occurrence of this same incomplete result must not
            // suppress a return to its verdict after an intervening change.
            // The latest-evidence comparison below owns coalescing.
        }
        let completed_duplicate = publications.iter().any(|stored| {
            stored.dedupe_key == publication.dedupe_key
                && matches!(
                    stored.result.termination,
                    FeedbackCycleTerminationV1::Clean | FeedbackCycleTerminationV1::Blocked
                )
                && matches!(
                    publication.result.termination,
                    FeedbackCycleTerminationV1::Clean | FeedbackCycleTerminationV1::Blocked
                )
        });
        // Historic incomplete evidence must not suppress a later recovery.
        // Only the latest published verdict for this exact key can coalesce
        // an identical incomplete evaluation.
        if completed_duplicate {
            transaction
                .rollback()
                .await
                .map_err(|_| FeedbackRuntimeError::Store)?;
            return Ok(FeedbackPublicationRecordState::Duplicate);
        }
        if let Some(stored) = publications
            .iter()
            .filter(|stored| stored.dedupe_key == publication.dedupe_key)
            .max_by(|left, right| publication_order(left, right))
            .filter(|stored| stored.same_incomplete_evidence(&publication))
        {
            let committed = stored.clone();
            transaction
                .rollback()
                .await
                .map_err(|_| FeedbackRuntimeError::Store)?;
            return Ok(FeedbackPublicationRecordState::Reused(Box::new(committed)));
        }
        if publications.len() >= MAX_STORED_PUBLICATIONS {
            transaction
                .rollback()
                .await
                .map_err(|_| FeedbackRuntimeError::Store)?;
            return Err(FeedbackRuntimeError::Store);
        }
        // The latest verdict is the document's current state. Earlier
        // evaluations of the same saved document at the same head that this
        // verdict supersedes describe the same source under an older
        // provider identity; keeping them would list one unchanged
        // diagnostic once per re-run. A stored evaluation revalidated later
        // than this one is newer, so it stays.
        publications.retain(|stored| {
            stored.authority.revalidated_at > publication.authority.revalidated_at
                || !supersedes(&publication, stored)
        });
        publications.push(publication);
        // Sort stably by revalidation time. Equal timestamps must retain
        // their actual commit order, never sort by result identity.
        publications.sort_by_key(|entry| entry.authority.revalidated_at);
        let encoded = serde_json::to_string(&StoredPublicationLedgerV1 {
            schema_version: PUBLICATION_LEDGER_SCHEMA_VERSION,
            publications,
        })
        .map_err(|_| FeedbackRuntimeError::Corrupt)?;
        if encoded.len() > MAX_PUBLICATION_LEDGER_BYTES {
            transaction
                .rollback()
                .await
                .map_err(|_| FeedbackRuntimeError::Store)?;
            return Err(FeedbackRuntimeError::Store);
        }
        self.database
            .set_metadata_unguarded(&transaction, PUBLICATION_LEDGER_METADATA_KEY, &encoded)
            .await
            .map_err(|_| FeedbackRuntimeError::Store)?;
        transaction
            .commit()
            .await
            .map_err(|_| FeedbackRuntimeError::Store)?;
        Ok(FeedbackPublicationRecordState::Recorded)
    }

    async fn finding_view(
        &self,
        context: &RequestContext,
        publication: &FeedbackPublicationV1,
        finding: &FeedbackFindingV1,
        code_index: Option<&CodeIndexPublicationIdentityV1>,
        indexed_files: &mut IndexedFeedbackFiles,
        observed_at: UtcMicros,
    ) -> Result<FeedbackFindingReadV1, FeedbackRuntimeError> {
        let get_handle = store_request_handle(
            &self.response_handles,
            request_record(
                context,
                FeedbackReadRequestV1::Get(FeedbackGetRequestV1 {
                    finding_id: finding.finding_id.clone(),
                }),
            ),
            observed_at,
        )
        .await?;
        let expand_handle = if let Some(anchor) = finding.retrieval_anchor_id.as_ref() {
            let page = PageRequest::first(DEFAULT_EXPANSION_PAGE_SIZE)?;
            Some(
                store_request_handle(
                    &self.response_handles,
                    request_record(
                        context,
                        FeedbackReadRequestV1::Expand(FeedbackExpandRequestV1 {
                            finding_id: finding.finding_id.clone(),
                            expansion: tracedecay_contracts::AnchorExpandRequest {
                                anchor: anchor.clone(),
                                meta: RetrievalRequestMeta::current(
                                    page,
                                    ResultProjection::ReferencesOnly,
                                    RetrievalOrder::StableIdentity,
                                ),
                            },
                        }),
                    ),
                    observed_at,
                )
                .await?,
            )
        } else {
            None
        };
        Ok(FeedbackFindingReadV1 {
            result_id: publication.result.result_id.clone(),
            cycle_id: publication.result.cycle_id.clone(),
            scope: publication.result.scope.clone(),
            finding: finding.clone(),
            get_handle: OpaqueCursor::new(get_handle)?,
            expand_handle: expand_handle.map(OpaqueCursor::new).transpose()?,
            location: self
                .finding_location(finding, code_index, indexed_files)
                .await,
        })
    }

    /// The code-index generation that resolves finding locations for this
    /// request, or `None` when locations cannot be disclosed or resolved.
    /// Paths and lines are source evidence, so a grant below `Evidence`
    /// receives none, exactly as `source_lines` withholds the path.
    async fn location_index(
        &self,
        context: &RequestContext,
    ) -> Option<CodeIndexPublicationIdentityV1> {
        if context.grant().disclosure < DisclosureClass::Evidence {
            return None;
        }
        self.code_index_identity
            .resolve_current_for_scope(self.project_root.clone(), context.scope().clone())
            .await
    }

    /// Resolves the finding's diagnostic file occurrence to a repository path
    /// and turns its byte span into lines. The file must still hold the
    /// content the occurrence names, or the span would point at other text.
    async fn finding_location(
        &self,
        finding: &FeedbackFindingV1,
        code_index: Option<&CodeIndexPublicationIdentityV1>,
        indexed_files: &mut IndexedFeedbackFiles,
    ) -> Option<FeedbackFindingLocationV1> {
        let projection = finding.diagnostic_projection.as_ref()?;
        let source = match indexed_files.entry(projection.file.clone()) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => entry.insert(
                read_current_indexed_file(&self.project_root, code_index?, &projection.file)
                    .await
                    .ok()
                    .map(|(path, bytes)| (path.to_owned(), bytes)),
            ),
        };
        let (path, source) = source.as_ref()?;
        FeedbackFindingLocationV1::from_span(
            path.clone(),
            source,
            projection.span.start_byte,
            projection.span.end_byte,
        )
    }

    /// Where a list page starts: the stored continuation's position when the
    /// presented cursor is a live list continuation minted for this request.
    async fn list_start(
        &self,
        context: &RequestContext,
        request: &FeedbackListRequestV1,
        records: &[(FeedbackFindingId, (usize, FeedbackFindingV1))],
        observed_at: UtcMicros,
    ) -> Result<usize, CursorBindingMismatchV1> {
        let Some(cursor) = request.page.cursor.as_ref() else {
            return Ok(0);
        };
        let stored = load_handle_content::<StoredFeedbackRequestV1>(
            &self.response_handles,
            cursor.as_str(),
            observed_at,
        )
        .await
        .map_err(|_| CursorBindingMismatchV1::Foreign)?;
        let FeedbackReadRequestV1::List(stored_request) = &stored.request else {
            return Err(CursorBindingMismatchV1::Foreign);
        };
        let Some(after_finding_id) = stored.after_finding_id.as_ref() else {
            return Err(CursorBindingMismatchV1::Foreign);
        };
        if stored.schema_version != REQUEST_HANDLE_SCHEMA_VERSION
            || stored.operation != FeedbackReadOperationV1::List
            || stored.scope_digest != context.scope().scope_digest
            || observed_at >= stored.expires_at
        {
            return Err(CursorBindingMismatchV1::Foreign);
        }
        if stored_request.head_commit_id != request.head_commit_id {
            return Err(CursorBindingMismatchV1::ParameterChanged {
                parameter: "head_commit_id",
            });
        }
        if stored_request.document != request.document {
            return Err(CursorBindingMismatchV1::ParameterChanged {
                parameter: "document",
            });
        }
        if stored_request.page.page_size != request.page.page_size {
            return Err(CursorBindingMismatchV1::ParameterChanged {
                parameter: "page_size",
            });
        }
        Ok(records.partition_point(|(finding_id, _)| finding_id <= after_finding_id))
    }

    async fn next_list_handle(
        &self,
        context: &RequestContext,
        request: &FeedbackListRequestV1,
        after_finding_id: &FeedbackFindingId,
        observed_at: UtcMicros,
    ) -> Result<(OpaqueCursor, UtcMicros), FeedbackRuntimeError> {
        let expires_at = context.deadline().expires_at;
        let mut next_request = request_record(
            context,
            FeedbackReadRequestV1::List(FeedbackListRequestV1 {
                head_commit_id: request.head_commit_id.clone(),
                document: request.document.clone(),
                page: PageRequest::first(request.page.page_size)?,
            }),
        );
        next_request.after_finding_id = Some(after_finding_id.clone());
        let next_handle =
            store_request_handle(&self.response_handles, next_request, observed_at).await?;
        Ok((OpaqueCursor::new(next_handle)?, expires_at))
    }
}

/// Read the canonical durable Plan-26 observation projection from an already
/// admitted project database. Doctor uses this same projection rather than
/// deriving a second telemetry model.
#[tracing::instrument(
    name = "usecases.feedback.observation_read_model",
    level = "trace",
    skip_all
)]
pub async fn feedback_observation_read_model(
    database: &Database,
) -> Result<FeedbackObservationReadModelV1, FeedbackRuntimeError> {
    let ledger = match database
        .get_metadata(OBSERVATION_LEDGER_METADATA_KEY)
        .await
        .map_err(|_| FeedbackRuntimeError::Store)?
    {
        Some(encoded) if encoded.len() <= MAX_OBSERVATION_LEDGER_BYTES => {
            decode_observation_ledger(&encoded)?
        }
        Some(_) => return Err(FeedbackRuntimeError::Corrupt),
        None => StoredFeedbackObservationLedgerV1 {
            schema_version: OBSERVATION_LEDGER_SCHEMA_VERSION,
            observations: Vec::new(),
            retention_dropped: 0,
            producer_boots: Vec::new(),
            retained_incomplete_boots: 0,
        },
    };
    project_observation_ledger(&ledger)
}

fn project_observation_ledger(
    ledger: &StoredFeedbackObservationLedgerV1,
) -> Result<FeedbackObservationReadModelV1, FeedbackRuntimeError> {
    let latest_boot = ledger.producer_boots.last().map(|boot| &boot.boot_id);
    let incomplete_boots = ledger
        .producer_boots
        .iter()
        .filter(|boot| !boot.terminal && Some(&boot.boot_id) != latest_boot)
        .count()
        .try_into()
        .unwrap_or(u64::MAX)
        .saturating_add(ledger.retained_incomplete_boots);
    let mut model = FeedbackObservationReadModelV1::project_with_accounting(
        &ledger.observations,
        ledger.retention_dropped,
        incomplete_boots,
    )
    .ok_or(FeedbackRuntimeError::Corrupt)?;
    if let Some(boot) = ledger.producer_boots.last() {
        model.watermark.producer_boot_id = Some(boot.boot_id.clone());
        model.watermark.producer_sequence = (boot.last_sequence > 0).then_some(boot.last_sequence);
        model.watermark.observed_through = boot.last_observed_at;
        if ledger.observations.is_empty() && ledger.retention_dropped == 0 && incomplete_boots == 0
        {
            model.coverage = FeedbackCoverageV1::Known;
        }
    }
    Ok(model)
}

fn request_record(
    context: &RequestContext,
    request: FeedbackReadRequestV1,
) -> StoredFeedbackRequestV1 {
    StoredFeedbackRequestV1 {
        schema_version: REQUEST_HANDLE_SCHEMA_VERSION,
        operation: request.operation(),
        request,
        request_id: context.request_id().as_str().to_owned(),
        scope_digest: context.scope().scope_digest.clone(),
        issued_at: context.grant().issued_at,
        expires_at: context.deadline().expires_at,
        after_finding_id: None,
    }
}

async fn store_request_handle(
    response_handles: &ResponseHandleStore,
    record: StoredFeedbackRequestV1,
    observed_at: UtcMicros,
) -> Result<String, FeedbackRuntimeError> {
    let content = serde_json::to_string(&record).map_err(|_| FeedbackRuntimeError::Corrupt)?;
    let stored = response_handles
        .publish(&content, micros_to_seconds(observed_at))
        .await
        .map_err(|error| FeedbackRuntimeError::HandleStore(error.into()))?;
    Ok(stored.handle)
}

async fn load_handle_content<T>(
    response_handles: &ResponseHandleStore,
    handle: &str,
    observed_at: UtcMicros,
) -> Result<T, FeedbackReadRequestResolutionV1>
where
    T: for<'de> Deserialize<'de>,
{
    if !is_valid_response_handle(handle) {
        log_handle_refusal("invalid_handle", None);
        return Err(FeedbackReadRequestResolutionV1::NotFoundOrNotAuthorized);
    }
    match response_handles
        .lookup(handle, micros_to_seconds(observed_at))
        .await
        .map_err(|_| FeedbackReadRequestResolutionV1::Unavailable)?
    {
        ResponseHandleLookup::Found(record) => {
            serde_json::from_str(&record.content).map_err(|_| {
                log_handle_refusal("invalid_record", None);
                FeedbackReadRequestResolutionV1::NotFoundOrNotAuthorized
            })
        }
        ResponseHandleLookup::Missing => {
            log_handle_refusal("missing", None);
            Err(FeedbackReadRequestResolutionV1::NotFoundOrNotAuthorized)
        }
        ResponseHandleLookup::Expired { .. } => {
            log_handle_refusal("storage_expired", None);
            Err(FeedbackReadRequestResolutionV1::NotFoundOrNotAuthorized)
        }
    }
}

fn log_handle_refusal(reason: &'static str, operation: Option<FeedbackReadOperationV1>) {
    tracing::info!(
        event = "feedback_read_handle_refused",
        reason,
        ?operation,
        "feedback read handle was refused"
    );
}

async fn load_publication_ledger(
    transaction: &DatabaseWriteTransaction<'_>,
) -> Result<Vec<FeedbackPublicationV1>, FeedbackRuntimeError> {
    let mut rows = transaction
        .query_engine(
            "SELECT value FROM metadata WHERE key = ?1",
            params![PUBLICATION_LEDGER_METADATA_KEY],
        )
        .await
        .map_err(|_| FeedbackRuntimeError::Store)?;
    let encoded = rows
        .next()
        .await
        .map_err(|_| FeedbackRuntimeError::Store)?
        .map(|row| row.get::<String>(0))
        .transpose()
        .map_err(|_| FeedbackRuntimeError::Store)?;
    encoded
        .as_deref()
        .map(decode_ledger)
        .transpose()
        .map(|ledger| ledger.unwrap_or_default())
}

fn decode_ledger(encoded: &str) -> Result<Vec<FeedbackPublicationV1>, FeedbackRuntimeError> {
    let ledger: StoredPublicationLedgerV1 =
        serde_json::from_str(encoded).map_err(|_| FeedbackRuntimeError::Corrupt)?;
    if ledger.schema_version != PUBLICATION_LEDGER_SCHEMA_VERSION
        || ledger.publications.len() > MAX_STORED_PUBLICATIONS
        || ledger
            .publications
            .iter()
            .any(|publication| publication.validate().is_err())
    {
        return Err(FeedbackRuntimeError::Corrupt);
    }
    Ok(ledger.publications)
}

fn interruption_outcome(context: &RequestContext, observed_at: UtcMicros) -> FeedbackOutcomeV1 {
    match context.admission_at(observed_at) {
        RequestAdmission::Cancelled => FeedbackOutcomeV1::Cancelled,
        RequestAdmission::TimedOut => FeedbackOutcomeV1::TimedOut,
        RequestAdmission::GrantExpired => FeedbackOutcomeV1::Denied,
        RequestAdmission::Admitted => FeedbackOutcomeV1::Unavailable,
    }
}

#[tracing::instrument(
    name = "usecases.feedback.persist_observation",
    level = "trace",
    skip_all,
    fields(
        producer_boot_id = ?envelope.producer_boot_id,
        producer_sequence = ?envelope.producer_sequence
    )
)]
async fn persist_feedback_observation(
    database: &Database,
    envelope: FeedbackObservationEnvelopeV1,
) -> Result<(), FeedbackRuntimeError> {
    if envelope.validate().is_none() {
        return Err(FeedbackRuntimeError::Corrupt);
    }
    let transaction = database
        .begin_write_transaction("record feedback observation")
        .instrument(tracing::trace_span!("usecases.feedback.writer_admission"))
        .await
        .map_err(|_| FeedbackRuntimeError::Store)?;
    let mut ledger = load_observation_ledger(&transaction)
        .instrument(tracing::trace_span!("usecases.feedback.load_ledger"))
        .await?;
    if ledger
        .observations
        .iter()
        .any(|stored| stored.idempotency_key == envelope.idempotency_key)
    {
        transaction
            .rollback()
            .await
            .map_err(|_| FeedbackRuntimeError::Store)?;
        return Ok(());
    }
    let boot_id = envelope
        .producer_boot_id
        .clone()
        .ok_or(FeedbackRuntimeError::Corrupt)?;
    let producer_sequence = envelope
        .producer_sequence
        .ok_or(FeedbackRuntimeError::Corrupt)?;
    let terminal = matches!(
        envelope.source_event.as_ref(),
        Some(FeedbackSourceEventV1::TelemetryDropObserved { terminal: true, .. })
    );
    match ledger
        .producer_boots
        .iter_mut()
        .find(|boot| boot.boot_id == boot_id)
    {
        Some(boot) => {
            if producer_sequence <= boot.last_sequence {
                transaction
                    .rollback()
                    .await
                    .map_err(|_| FeedbackRuntimeError::Store)?;
                return Err(FeedbackRuntimeError::Corrupt);
            }
            boot.last_sequence = producer_sequence;
            boot.terminal |= terminal;
            boot.last_observed_at = Some(
                boot.last_observed_at
                    .map_or(envelope.observed_at, |observed_at| {
                        observed_at.max(envelope.observed_at)
                    }),
            );
        }
        None => ledger.producer_boots.push(StoredFeedbackProducerBootV1 {
            boot_id,
            last_sequence: producer_sequence,
            terminal,
            last_observed_at: Some(envelope.observed_at),
        }),
    }
    ledger.observations.push(envelope);
    ledger.schema_version = OBSERVATION_LEDGER_SCHEMA_VERSION;
    let encoded = tracing::trace_span!(
        "usecases.feedback.encode_ledger",
        observations = ledger.observations.len(),
        boots = ledger.producer_boots.len()
    )
    .in_scope(|| {
        encode_bounded_observation_ledger(
            &mut ledger,
            MAX_STORED_OBSERVATIONS,
            MAX_STORED_OBSERVATION_BOOTS,
            MAX_OBSERVATION_LEDGER_BYTES,
        )
    })?;
    database
        .set_metadata_unguarded(&transaction, OBSERVATION_LEDGER_METADATA_KEY, &encoded)
        .instrument(tracing::trace_span!("usecases.feedback.persist_ledger"))
        .await
        .map_err(|_| FeedbackRuntimeError::Store)?;
    transaction
        .commit()
        .instrument(tracing::trace_span!("usecases.feedback.commit"))
        .await
        .map_err(|_| FeedbackRuntimeError::Store)
}

#[tracing::instrument(name = "usecases.feedback.persist_boot", level = "trace", skip_all)]
async fn persist_feedback_producer_boot(
    database: &Database,
    boot_id: ManifestDigest,
) -> Result<(), FeedbackRuntimeError> {
    boot_id
        .validate()
        .map_err(|_| FeedbackRuntimeError::Corrupt)?;
    let transaction = database
        .begin_write_transaction("record feedback producer boot")
        .await
        .map_err(|_| FeedbackRuntimeError::Store)?;
    let mut ledger = load_observation_ledger(&transaction).await?;
    if ledger
        .producer_boots
        .iter()
        .any(|boot| boot.boot_id == boot_id)
    {
        transaction
            .rollback()
            .await
            .map_err(|_| FeedbackRuntimeError::Store)?;
        return Ok(());
    }
    ledger.producer_boots.push(StoredFeedbackProducerBootV1 {
        boot_id,
        last_sequence: 0,
        terminal: false,
        last_observed_at: None,
    });
    ledger.schema_version = OBSERVATION_LEDGER_SCHEMA_VERSION;
    let encoded = encode_bounded_observation_ledger(
        &mut ledger,
        MAX_STORED_OBSERVATIONS,
        MAX_STORED_OBSERVATION_BOOTS,
        MAX_OBSERVATION_LEDGER_BYTES,
    )?;
    database
        .set_metadata_unguarded(&transaction, OBSERVATION_LEDGER_METADATA_KEY, &encoded)
        .await
        .map_err(|_| FeedbackRuntimeError::Store)?;
    transaction
        .commit()
        .await
        .map_err(|_| FeedbackRuntimeError::Store)
}

#[tracing::instrument(name = "usecases.feedback.load_ledger", level = "trace", skip_all)]
async fn load_observation_ledger(
    transaction: &DatabaseWriteTransaction<'_>,
) -> Result<StoredFeedbackObservationLedgerV1, FeedbackRuntimeError> {
    let mut rows = transaction
        .query_engine(
            "SELECT value FROM metadata WHERE key = ?1",
            params![OBSERVATION_LEDGER_METADATA_KEY],
        )
        .await
        .map_err(|_| FeedbackRuntimeError::Store)?;
    let encoded = rows
        .next()
        .await
        .map_err(|_| FeedbackRuntimeError::Store)?
        .map(|row| row.get::<String>(0))
        .transpose()
        .map_err(|_| FeedbackRuntimeError::Store)?;
    drop(rows);
    encoded
        .as_deref()
        .map(decode_observation_ledger)
        .transpose()
        .map(|ledger| {
            ledger.unwrap_or(StoredFeedbackObservationLedgerV1 {
                schema_version: OBSERVATION_LEDGER_SCHEMA_VERSION,
                observations: Vec::new(),
                retention_dropped: 0,
                producer_boots: Vec::new(),
                retained_incomplete_boots: 0,
            })
        })
}

fn decode_observation_ledger(
    encoded: &str,
) -> Result<StoredFeedbackObservationLedgerV1, FeedbackRuntimeError> {
    let ledger: StoredFeedbackObservationLedgerV1 =
        serde_json::from_str(encoded).map_err(|_| FeedbackRuntimeError::Corrupt)?;
    if !matches!(
        ledger.schema_version,
        1 | 2 | OBSERVATION_LEDGER_SCHEMA_VERSION
    ) || ledger.observations.len() > MAX_STORED_OBSERVATIONS
        || ledger
            .observations
            .iter()
            .any(|observation| observation.validate().is_none())
        || ledger.producer_boots.len() > MAX_STORED_OBSERVATION_BOOTS
        || ledger
            .producer_boots
            .iter()
            .enumerate()
            .any(|(index, boot)| {
                boot.boot_id.validate().is_err()
                    || ledger.producer_boots[..index]
                        .iter()
                        .any(|prior| prior.boot_id == boot.boot_id)
            })
    {
        return Err(FeedbackRuntimeError::Corrupt);
    }
    Ok(ledger)
}

fn encode_bounded_observation_ledger(
    ledger: &mut StoredFeedbackObservationLedgerV1,
    max_observations: usize,
    max_boots: usize,
    max_bytes: usize,
) -> Result<String, FeedbackRuntimeError> {
    while ledger.observations.len() > max_observations {
        ledger.observations.remove(0);
        ledger.retention_dropped = ledger.retention_dropped.saturating_add(1);
    }
    while ledger.producer_boots.len() > max_boots {
        retain_removed_boot_accounting(ledger, 0);
    }
    loop {
        let encoded = serde_json::to_string(ledger).map_err(|_| FeedbackRuntimeError::Corrupt)?;
        if encoded.len() <= max_bytes {
            return Ok(encoded);
        }
        if ledger.observations.len() > 1 {
            ledger.observations.remove(0);
            ledger.retention_dropped = ledger.retention_dropped.saturating_add(1);
        } else if ledger.producer_boots.len() > 1 {
            retain_removed_boot_accounting(ledger, 0);
        } else {
            return Err(FeedbackRuntimeError::Store);
        }
    }
}

fn retain_removed_boot_accounting(ledger: &mut StoredFeedbackObservationLedgerV1, index: usize) {
    let boot = ledger.producer_boots.remove(index);
    if !boot.terminal {
        ledger.retained_incomplete_boots = ledger.retained_incomplete_boots.saturating_add(1);
    }
}

fn saturating_add(counter: &AtomicU64, increment: u64) {
    let _ = counter.try_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
        Some(count.saturating_add(increment))
    });
}

fn apply_pending_worker_drops(
    envelope: &mut FeedbackObservationEnvelopeV1,
    dropped_count: &AtomicU64,
) -> u64 {
    let pending = dropped_count.swap(0, Ordering::Relaxed);
    envelope.delivery.dropped = envelope.delivery.dropped.saturating_add(pending);
    if envelope.delivery.dropped > 0 {
        envelope.delivery.coverage = FeedbackCoverageV1::Partial;
    }
    envelope.delivery.dropped
}

fn publication_matches_context(
    publication: &FeedbackPublicationV1,
    context: &RequestContext,
) -> bool {
    let scope = context.scope();
    publication.validate().is_ok()
        && publication.authorized_scope == *scope
        && publication.result.scope.project_id == scope.project_id
        && publication.result.scope.repository_id == scope.repository_id
        && publication.result.scope.worktree_id == scope.worktree_id
        && scope.reference.as_ref().is_some_and(|reference| {
            reference.as_str() == publication.result.scope.branch_ref.as_str()
        })
}

/// Whether `newer`, recorded after `older` in ledger order, replaces it:
/// both evaluate the same saved document (scope, head, and target), and
/// `newer` either is a completed verdict or re-measured the document with
/// exactly the provider coverage `older` had. An evaluation whose providers
/// fared differently is a transition, not a re-run, so a provider outage
/// cannot hide a known finding and incomplete history stays inspectable.
fn supersedes(newer: &FeedbackPublicationV1, older: &FeedbackPublicationV1) -> bool {
    newer.result.result_id != older.result.result_id
        && (matches!(
            newer.result.termination,
            FeedbackCycleTerminationV1::Clean | FeedbackCycleTerminationV1::Blocked
        ) || (newer.result.provider_states == older.result.provider_states
            && newer.result.advisory_provider_states == older.result.advisory_provider_states))
        && newer.authorized_scope == older.authorized_scope
        && newer.result.scope == older.result.scope
        && newer.input.target.file == older.input.target.file
        && newer.input.target.span == older.input.target.span
        && newer.input.target.symbol == older.input.target.symbol
}

fn publication_order(
    left: &FeedbackPublicationV1,
    right: &FeedbackPublicationV1,
) -> std::cmp::Ordering {
    left.authority
        .revalidated_at
        .cmp(&right.authority.revalidated_at)
}

fn latest_finding<'a>(
    publications: &'a [FeedbackPublicationV1],
    finding_id: &FeedbackFindingId,
) -> Option<(&'a FeedbackPublicationV1, &'a FeedbackFindingV1)> {
    publications
        .iter()
        .filter_map(|publication| {
            publication
                .result
                .findings
                .iter()
                .find(|finding| &finding.finding_id == finding_id)
                .map(|finding| (publication, finding))
        })
        .max_by(|(left, _), (right, _)| publication_order(left, right))
}

fn operation_ids(operation: FeedbackReadOperationV1) -> (&'static str, &'static str) {
    match operation {
        FeedbackReadOperationV1::Diagnostics => (
            FEEDBACK_DIAGNOSTICS_CAPABILITY_ID_V1,
            FEEDBACK_DIAGNOSTICS_USE_CASE_ID_V1,
        ),
        FeedbackReadOperationV1::Get => {
            (FEEDBACK_GET_CAPABILITY_ID_V1, FEEDBACK_GET_USE_CASE_ID_V1)
        }
        FeedbackReadOperationV1::Expand => (
            FEEDBACK_EXPAND_CAPABILITY_ID_V1,
            FEEDBACK_EXPAND_USE_CASE_ID_V1,
        ),
        FeedbackReadOperationV1::List => {
            (FEEDBACK_LIST_CAPABILITY_ID_V1, FEEDBACK_LIST_USE_CASE_ID_V1)
        }
    }
}

fn validate_request(request: &FeedbackReadRequestV1) -> Result<(), ApplicationContractError> {
    match request {
        FeedbackReadRequestV1::Diagnostics(request) => request.validate(),
        FeedbackReadRequestV1::Get(request) => request.validate(),
        FeedbackReadRequestV1::Expand(request) => request.validate(),
        FeedbackReadRequestV1::List(request) => request.validate(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracedecay_contracts::feedback::FeedbackRuntimeStateV1;
    use tracedecay_contracts::{CancellationContext, CapabilityGrantSnapshot, Deadline, RequestId};
    use tracedecay_domain::configuration::{
        AuthorityRef, ConfigurationRevisionId, ScopeSourceBinding, SourceBindingId, SourceKindV1,
    };
    use tracedecay_domain::feedback::{
        FeedbackActorContextV1, FeedbackAuthoritativeRuntimeStateV1, FeedbackBaselineStateV1,
        FeedbackBudgetV1, FeedbackContentIdentityV1, FeedbackCycleId, FeedbackCycleRequestV1,
        FeedbackCycleResultV1, FeedbackCycleRuntimeSnapshotV1, FeedbackEvaluationInputV1,
        FeedbackScopeV1, FeedbackTargetV1, FeedbackTriggerV1, ProviderEvaluationStateV1,
    };
    use tracedecay_domain::{
        CodeGenerationId, LocatorDigest, ProjectId, RefId, RepositoryId, WorktreeId,
        canonical_sha256,
    };
    use tracedecay_runtime_core::db::{DatabaseAuthority, TestDatabaseRuntimeMode};

    use tracedecay_contracts::{LegalAction, RetrievalPortOutcome};
    use tracedecay_domain::CommitId;
    use tracedecay_domain::test_fixtures::id;

    fn scope() -> ResolvedScope {
        ResolvedScope::new(
            id::<ProjectId>("project.feedback-reader.fixture"),
            id::<RepositoryId>("repository.feedback-reader.fixture"),
            id::<WorktreeId>("worktree.feedback-reader.fixture"),
            Some(id::<RefId>("refs/heads/main")),
        )
        .unwrap()
    }

    fn context(operation: &ApplicationOperation, actor: &str) -> RequestContext {
        let scope = scope();
        let requester = id::<ActorId>(actor);
        let grant = CapabilityGrantSnapshot::new(
            id("grant.feedback-reader.fixture"),
            1,
            canonical_sha256(&"feedback-reader-grant").unwrap(),
            id("actor.feedback-reader.issuer"),
            UtcMicros(1),
            UtcMicros(100),
            scope.clone(),
            [operation.capability_id().clone()].into_iter().collect(),
            [operation.use_case_id().clone()].into_iter().collect(),
            DisclosureClass::Evidence,
        )
        .unwrap();
        RequestContext::new(
            requester,
            scope,
            grant,
            RequestId::new(format!("request.feedback-reader.{actor}")).unwrap(),
            Deadline::new(UtcMicros(100)).unwrap(),
            CancellationContext::active(format!("cancel.feedback-reader.{actor}")).unwrap(),
        )
        .unwrap()
    }

    fn source_access(
        operation: &ApplicationOperation,
        context: &RequestContext,
    ) -> ProjectSourceAccessSnapshot {
        let locator = LocatorDigest::new(
            "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        )
        .unwrap();
        ProjectSourceAccessSnapshot {
            scope: context.scope().clone(),
            requester: context.actor().clone(),
            binding: ScopeSourceBinding::new(
                SourceBindingId::new("binding.feedback-reader.fixture").unwrap(),
                SourceKindV1::Cursor,
                locator,
                AuthorityRef::Project(context.scope().project_id.clone()),
            )
            .unwrap(),
            configuration_revision: ConfigurationRevisionId::new(
                "revision.feedback-reader.fixture",
            )
            .unwrap(),
            configuration_digest: canonical_sha256(&"feedback-reader-configuration").unwrap(),
            configuration_provenance_digest: canonical_sha256(
                &"feedback-reader-configuration-provenance",
            )
            .unwrap(),
            effective_capabilities: [operation.capability_id().clone()].into_iter().collect(),
            grant_expires_at: UtcMicros(100),
        }
    }

    fn incomplete_publication(
        cycle_id: &str,
        evidence: &str,
        remote_state: tracedecay_domain::feedback::ProviderEvaluationStateV1,
    ) -> FeedbackPublicationV1 {
        let admitted_scope = scope();
        let request = FeedbackCycleRequestV1::new(
            id::<FeedbackCycleId>(cycle_id),
            FeedbackScopeV1 {
                project_id: admitted_scope.project_id.clone(),
                repository_id: admitted_scope.repository_id.clone(),
                worktree_id: admitted_scope.worktree_id.clone(),
                branch_ref: "refs/heads/main".to_owned(),
                head_commit_id: id::<CommitId>("commit.feedback.incomplete.fixture"),
            },
            FeedbackContentIdentityV1::SavedContent {
                generation_digest: canonical_sha256(&"feedback.incomplete.generation").unwrap(),
                file_digest: canonical_sha256(&"feedback.incomplete.file").unwrap(),
            },
            FeedbackTriggerV1::PostEditHook,
            canonical_sha256(&"feedback.incomplete.policy").unwrap(),
            canonical_sha256(&"feedback.incomplete.configuration").unwrap(),
            FeedbackBudgetV1::bounded(100, 100, 1_024, 100),
        )
        .unwrap();
        let input = FeedbackEvaluationInputV1 {
            target: FeedbackTargetV1 {
                file: id("file.feedback.incomplete.fixture"),
                span: None,
                symbol: None,
                generation_id: Some(id::<CodeGenerationId>("generation.feedback.incomplete")),
            },
            request,
            actor: FeedbackActorContextV1::default(),
            observed_at: UtcMicros(10),
        };
        let result = FeedbackCycleResultV1::new(
            &input.request,
            FeedbackCycleTerminationV1::IncompleteCoverage,
            vec![
                ProviderEvaluationStateV1::SupportedCompletedComplete,
                remote_state,
            ],
            vec![FeedbackBaselineStateV1::NoPriorBaseline],
            None,
            None,
            None,
            Vec::new(),
            0,
            0,
            0,
        )
        .unwrap();
        let runtime = FeedbackRuntimeStateV1::new(
            FeedbackAuthoritativeRuntimeStateV1 {
                snapshot: FeedbackCycleRuntimeSnapshotV1::from_request(&input.request),
                baseline_horizon: None,
                runtime_watermark: canonical_sha256(&"feedback.incomplete.runtime").unwrap(),
            },
            input.target.generation_id.clone(),
        )
        .unwrap();
        let operation = feedback_surface_operation("feedback_list")
            .unwrap()
            .unwrap();
        let context = context(&operation, "actor.feedback-reader.requester");
        let authority = AuthorityReceipt::from_context(
            &context,
            PolicyDecisionRef::new(
                "policy.feedback.incomplete",
                1,
                canonical_sha256(&"feedback.incomplete.grant-policy").unwrap(),
                ComponentVersion::new("policy.feedback.incomplete.v1").unwrap(),
            )
            .unwrap(),
            UtcMicros(10),
        )
        .unwrap();
        FeedbackPublicationV1::new(
            input.clone(),
            input
                .dedupe_key(&canonical_sha256(&evidence).unwrap())
                .unwrap(),
            result,
            runtime,
            admitted_scope,
            authority,
        )
        .unwrap()
    }

    /// A registered store whose response-handle table backs a fixture; the
    /// harness owns the store files for the test's lifetime.
    async fn handle_store(
        label: &str,
    ) -> (
        tracedecay_global_db::tests::harness::RegisteredGlobalDbHarness,
        ResponseHandleStore,
    ) {
        let harness =
            tracedecay_global_db::tests::harness::RegisteredGlobalDbHarness::open(label).await;
        let store = ResponseHandleStore::registered(harness.registered.clone());
        (harness, store)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn repeated_incomplete_local_saves_do_not_fill_the_durable_ledger() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("feedback-incomplete-dedupe.db");
        crate::register_test_schema_installer();
        let authority =
            DatabaseAuthority::acquire_test(&path, "feedback incomplete dedupe").unwrap();
        let (database, _) =
            Database::publish_test_runtime(&path, &authority, TestDatabaseRuntimeMode::Initialize)
                .await
                .unwrap();
        let (_handles, response_handles) = handle_store("feedback-store-fixture").await;
        let store = ProjectFeedbackStore {
            database,
            response_handles,
            source_observations: None,
            project_root: PathBuf::new(),
            code_index_identity: Arc::new(crate::diagnostics_publication::NoCurrentCodeIndexV1),
        };

        let unavailable = tracedecay_domain::feedback::ProviderEvaluationStateV1::Unavailable;
        let initial = incomplete_publication(
            "cycle.feedback.incomplete.initial",
            "feedback.incomplete.stable-evidence",
            unavailable,
        );
        let state = store.record_publication(initial.clone()).await.unwrap();
        assert_eq!(state, FeedbackPublicationRecordState::Recorded);
        // Every re-run has a fresh result identity but the same exact evidence.
        for ordinal in 0..64 {
            let repeated = incomplete_publication(
                &format!("cycle.feedback.incomplete.repeated.{ordinal}"),
                "feedback.incomplete.stable-evidence",
                unavailable,
            );
            assert_ne!(repeated.result.result_id, initial.result.result_id);
            let state = store.record_publication(repeated).await.unwrap();
            assert_eq!(
                state,
                FeedbackPublicationRecordState::Reused(Box::new(initial.clone()))
            );
        }
        let retained = store.load_publications().await.unwrap();
        assert_eq!(
            retained.len(),
            1,
            "identical incomplete saves must not grow storage"
        );
        assert_eq!(
            retained[0].result.termination,
            FeedbackCycleTerminationV1::IncompleteCoverage
        );
        let operation = feedback_surface_operation("feedback_list")
            .unwrap()
            .unwrap();
        let admitted = context(&operation, "actor.feedback-reader.requester");
        assert_eq!(
            store.lookup_completed(&admitted, &initial.dedupe_key).await,
            FeedbackCycleDedupeState::Unique,
            "incomplete evidence must not grant a completed dedupe verdict"
        );

        // A changed remote verdict is new inspectable evidence even if the
        // source file and request dedupe key have not changed.
        let mut failed = incomplete_publication(
            "cycle.feedback.incomplete.failed",
            "feedback.incomplete.stable-evidence",
            tracedecay_domain::feedback::ProviderEvaluationStateV1::Failed,
        );
        failed.authority.revalidated_at = UtcMicros(11);
        assert_eq!(failed.dedupe_key, initial.dedupe_key);
        assert_ne!(failed.result.result_id, initial.result.result_id);
        let state = store.record_publication(failed.clone()).await.unwrap();
        assert_eq!(state, FeedbackPublicationRecordState::Recorded);

        // Returning to an older verdict is a new transition, not a duplicate
        // of the historical A. Latest readers must observe A -> B -> A.
        let mut recovered = incomplete_publication(
            "cycle.feedback.incomplete.recovered",
            "feedback.incomplete.stable-evidence",
            unavailable,
        );
        recovered.authority.revalidated_at = UtcMicros(12);
        assert!(recovered.validate().is_ok());
        let state = store.record_publication(recovered.clone()).await.unwrap();
        assert_eq!(state, FeedbackPublicationRecordState::Recorded);
        assert_eq!(
            store
                .doctor_latest_publication(&admitted)
                .await
                .unwrap()
                .unwrap()
                .result
                .result_id,
            recovered.result.result_id
        );
        let unchanged = incomplete_publication(
            "cycle.feedback.incomplete.recovered-again",
            "feedback.incomplete.stable-evidence",
            unavailable,
        );
        let state = store.record_publication(unchanged).await.unwrap();
        assert_eq!(
            state,
            FeedbackPublicationRecordState::Reused(Box::new(recovered.clone()))
        );

        // An unchanged verdict with a new runtime watermark also remains
        // inspectable: source identity is not the current runtime receipt.
        let mut changed_runtime = incomplete_publication(
            "cycle.feedback.incomplete.runtime",
            "feedback.incomplete.stable-evidence",
            unavailable,
        );
        changed_runtime.runtime.authoritative.runtime_watermark =
            canonical_sha256(&"feedback.incomplete.new-runtime").unwrap();
        changed_runtime.authority.revalidated_at = UtcMicros(13);
        assert!(changed_runtime.validate().is_ok());
        let state = store
            .record_publication(changed_runtime.clone())
            .await
            .unwrap();
        assert_eq!(state, FeedbackPublicationRecordState::Recorded);
        // Each re-run with the remote provider unavailable again replaces the
        // earlier unavailable runs; only the distinct failed transition stays.
        let retained = store.load_publications().await.unwrap();
        assert_eq!(retained.len(), 2);
        assert!(
            retained
                .iter()
                .any(|item| item.result.result_id == failed.result.result_id)
        );
        assert!(
            retained
                .iter()
                .any(|item| item.runtime == changed_runtime.runtime)
        );

        // Fresh evidence remains publishable and incomplete, not silently
        // hidden by the earlier project's incomplete publication.
        let updated = incomplete_publication(
            "cycle.feedback.incomplete.updated",
            "feedback.incomplete.updated-evidence",
            unavailable,
        );
        assert_ne!(updated.dedupe_key, initial.dedupe_key);
        let state = store.record_publication(updated.clone()).await.unwrap();
        assert_eq!(state, FeedbackPublicationRecordState::Recorded);
        // It was revalidated before the stored runtime-change run, so it
        // cannot replace that later evaluation.
        let retained = store.load_publications().await.unwrap();
        assert_eq!(retained.len(), 3);
        assert!(retained.iter().any(|publication| {
            publication.dedupe_key == updated.dedupe_key
                && publication.result.termination == FeedbackCycleTerminationV1::IncompleteCoverage
        }));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn equal_timestamp_provider_verdicts_follow_durable_commit_order() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("feedback-equal-timestamp.db");
        crate::register_test_schema_installer();
        let authority = DatabaseAuthority::acquire_test(&path, "feedback equal timestamp").unwrap();
        let (database, _) =
            Database::publish_test_runtime(&path, &authority, TestDatabaseRuntimeMode::Initialize)
                .await
                .unwrap();
        let (_handles, response_handles) = handle_store("feedback-store-fixture").await;
        let store = ProjectFeedbackStore {
            database,
            response_handles,
            source_observations: None,
            project_root: PathBuf::new(),
            code_index_identity: Arc::new(crate::diagnostics_publication::NoCurrentCodeIndexV1),
        };
        let unavailable = incomplete_publication(
            "cycle.feedback.equal-timestamp.unavailable",
            "feedback.equal-timestamp.same-content",
            ProviderEvaluationStateV1::Unavailable,
        );
        let failed = incomplete_publication(
            "cycle.feedback.equal-timestamp.failed",
            "feedback.equal-timestamp.same-content",
            ProviderEvaluationStateV1::Failed,
        );
        // Deliberately publish the lexicographically larger result identity
        // first. Its identity must not win a timestamp collision.
        let (older, newer) = if unavailable.result.result_id > failed.result.result_id {
            (unavailable, failed)
        } else {
            (failed, unavailable)
        };
        assert_eq!(older.dedupe_key, newer.dedupe_key);
        assert_eq!(
            older.authority.revalidated_at,
            newer.authority.revalidated_at
        );
        assert!(older.result.result_id > newer.result.result_id);
        assert_ne!(older.result.provider_states, newer.result.provider_states);
        assert_eq!(
            store.record_publication(older.clone()).await.unwrap(),
            FeedbackPublicationRecordState::Recorded
        );
        assert_eq!(
            store.record_publication(newer.clone()).await.unwrap(),
            FeedbackPublicationRecordState::Recorded
        );
        let operation = feedback_surface_operation("feedback_list")
            .unwrap()
            .unwrap();
        let admitted = context(&operation, "actor.feedback-reader.requester");
        let latest = store
            .doctor_latest_publication(&admitted)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.result.result_id, newer.result.result_id);

        // A new cycle with the latest verdict must reuse its committed
        // publication, not resurrect the earlier provider state.
        let replay = incomplete_publication(
            "cycle.feedback.equal-timestamp.replay",
            "feedback.equal-timestamp.same-content",
            newer.result.provider_states[1],
        );
        assert_ne!(replay.result.result_id, newer.result.result_id);
        assert_eq!(
            store.record_publication(replay).await.unwrap(),
            FeedbackPublicationRecordState::Reused(Box::new(newer.clone()))
        );
        let ordered = store.load_publications().await.unwrap();
        assert_eq!(ordered.len(), 2);
        assert_eq!(
            ordered.last().unwrap().result.result_id,
            newer.result.result_id,
            "equal-timestamp publications retain their durable commit order"
        );

        // A later return to the first verdict is a new publication, not
        // a lookup of its older, lexicographically larger identity.
        let recovered = incomplete_publication(
            "cycle.feedback.equal-timestamp.recovered",
            "feedback.equal-timestamp.same-content",
            older.result.provider_states[1],
        );
        assert_eq!(
            store.record_publication(recovered.clone()).await.unwrap(),
            FeedbackPublicationRecordState::Recorded
        );
        assert_eq!(
            store
                .doctor_latest_publication(&admitted)
                .await
                .unwrap()
                .unwrap()
                .result
                .result_id,
            recovered.result.result_id
        );
        // The recovered run re-measured the older verdict's coverage, so it
        // replaces that verdict rather than stacking beside it.
        let ordered = store.load_publications().await.unwrap();
        assert_eq!(ordered.len(), 2);
        assert_eq!(
            ordered.last().unwrap().result.result_id,
            recovered.result.result_id
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn conflicting_durable_result_identity_refuses_rebinding() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("feedback-incomplete-identity.db");
        crate::register_test_schema_installer();
        let authority =
            DatabaseAuthority::acquire_test(&path, "feedback incomplete identity").unwrap();
        let (database, _) =
            Database::publish_test_runtime(&path, &authority, TestDatabaseRuntimeMode::Initialize)
                .await
                .unwrap();
        let (_handles, response_handles) = handle_store("feedback-store-fixture").await;
        let store = ProjectFeedbackStore {
            database,
            response_handles,
            source_observations: None,
            project_root: PathBuf::new(),
            code_index_identity: Arc::new(crate::diagnostics_publication::NoCurrentCodeIndexV1),
        };
        let original = incomplete_publication(
            "cycle.feedback.incomplete.identity",
            "feedback.incomplete.same-result",
            tracedecay_domain::feedback::ProviderEvaluationStateV1::Unavailable,
        );
        let state = store.record_publication(original.clone()).await.unwrap();
        assert_eq!(state, FeedbackPublicationRecordState::Recorded);
        let state = store.record_publication(original.clone()).await.unwrap();
        assert_eq!(
            state,
            FeedbackPublicationRecordState::Reused(Box::new(original.clone()))
        );

        let mut conflicting = original.clone();
        conflicting.runtime.authoritative.runtime_watermark =
            canonical_sha256(&"feedback.incomplete.conflicting-runtime").unwrap();
        assert!(conflicting.validate().is_ok());
        assert!(matches!(
            store.record_publication(conflicting).await,
            Err(FeedbackRuntimeError::Corrupt)
        ));
        // Revalidation for the same saved-content cycle reuses its original
        // publication through the real admission-checking store port.
        let operation = feedback_surface_operation("feedback_list")
            .unwrap()
            .unwrap();
        let admitted = context(&operation, "actor.feedback-reader.requester");
        let mut repeated = original.clone();
        repeated.input.observed_at = UtcMicros(11);
        repeated.authority.revalidated_at = UtcMicros(11);
        assert_eq!(
            FeedbackCycleDedupePort::record_publication(&store, &admitted, &repeated).await,
            FeedbackPublicationRecordState::Reused(Box::new(original.clone()))
        );
        // Each request mints its own time-bounded grant, so re-running the
        // same evaluation arrives under a new grant id and digest. It reuses
        // the committed record; the stored identity keeps its original grant.
        let mut fresh_grant = original.clone();
        fresh_grant.authority.revalidated_at = UtcMicros(11);
        fresh_grant.authority.grant_id = id("grant.feedback-reader.next-request");
        fresh_grant.authority.grant_digest =
            canonical_sha256(&"feedback.incomplete.next-request-grant").unwrap();
        assert!(fresh_grant.validate().is_ok());
        assert_eq!(fresh_grant.result.result_id, original.result.result_id);
        assert_eq!(
            store.record_publication(fresh_grant).await.unwrap(),
            FeedbackPublicationRecordState::Reused(Box::new(original.clone()))
        );
        assert_eq!(
            store.load_publications().await.unwrap(),
            vec![original.clone()]
        );
        // A different disclosure class is different authorization evidence.
        let mut narrower = original.clone();
        narrower.authority.disclosure = DisclosureClass::Metadata;
        assert!(narrower.validate().is_ok());
        assert!(matches!(
            store.record_publication(narrower).await,
            Err(FeedbackRuntimeError::Corrupt)
        ));

        let mut failed = incomplete_publication(
            original.input.request.cycle_id.as_str(),
            "feedback.incomplete.same-result",
            ProviderEvaluationStateV1::Failed,
        );
        failed.authority.revalidated_at = UtcMicros(12);
        assert_eq!(
            store.record_publication(failed).await.unwrap(),
            FeedbackPublicationRecordState::Recorded
        );
        repeated.input.observed_at = UtcMicros(13);
        repeated.authority.revalidated_at = UtcMicros(13);
        assert_eq!(
            FeedbackCycleDedupePort::record_publication(&store, &admitted, &repeated).await,
            FeedbackPublicationRecordState::Recorded
        );
        assert_eq!(
            store.doctor_latest_publication(&admitted).await.unwrap(),
            Some(repeated)
        );
    }

    #[test]
    fn concurrent_request_authorities_keep_handles_in_their_own_store() {
        let roots = [tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap()];
        let stores = tracedecay_runtime_core::native_runtime::block_on(async {
            [
                handle_store("feedback-authority-a").await,
                handle_store("feedback-authority-b").await,
            ]
        })
        .expect("native runtime");
        let authorities = [0, 1].map(|index| ProjectFeedbackRequestAuthority {
            project_root: roots[index].path().to_path_buf(),
            response_handles: stores[index].1.clone(),
            scope: scope(),
            requester: id("actor.feedback-reader.requester"),
        });
        let barrier = std::sync::Barrier::new(authorities.len());
        let handles = std::thread::scope(|threads| {
            let workers = authorities.each_ref().map(|authority| {
                let barrier = &barrier;
                threads.spawn(move || {
                    let request = FeedbackReadRequestV1::List(FeedbackListRequestV1 {
                        head_commit_id: None,
                        document: None,
                        page: PageRequest::first(10).unwrap(),
                    });
                    let request_id = format!(
                        "request.feedback-reader.{}",
                        authority
                            .project_root
                            .file_name()
                            .unwrap()
                            .to_string_lossy()
                    );
                    barrier.wait();
                    tracedecay_runtime_core::native_runtime::block_on(authority.mint(
                        request_id,
                        request,
                        UtcMicros(10),
                    ))
                    .expect("native runtime")
                    .unwrap()
                })
            });
            workers.map(|worker| worker.join().unwrap())
        });
        assert_ne!(handles[0], handles[1]);

        for (owner, other) in [(0, 1), (1, 0)] {
            assert!(
                tracedecay_runtime_core::native_runtime::block_on(
                    authorities[owner].resolve_record(
                        FeedbackReadOperationV1::List,
                        &handles[owner],
                        UtcMicros(11)
                    ),
                )
                .expect("native runtime")
                .is_ok(),
                "owner {owner} resolves its own handle"
            );
            assert!(matches!(
                tracedecay_runtime_core::native_runtime::block_on(
                    authorities[other].resolve_record(
                        FeedbackReadOperationV1::List,
                        &handles[owner],
                        UtcMicros(11)
                    )
                )
                .expect("native runtime"),
                Err(FeedbackReadRequestResolutionV1::NotFoundOrNotAuthorized)
            ));
        }
    }

    /// A list continuation pages only the list that minted it: a changed head
    /// or page size, another read's handle, or an unknown handle is the one
    /// typed cursor refusal instead of an unavailable page.
    #[tokio::test]
    async fn list_refuses_a_continuation_minted_for_another_request() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("feedback-list-cursor.db");
        crate::register_test_schema_installer();
        let authority = DatabaseAuthority::acquire_test(&path, "feedback list cursor").unwrap();
        let (database, _) =
            Database::publish_test_runtime(&path, &authority, TestDatabaseRuntimeMode::Initialize)
                .await
                .unwrap();
        let (_handles, response_handles) = handle_store("feedback-store-fixture").await;
        let store = ProjectFeedbackStore {
            database,
            response_handles,
            source_observations: None,
            project_root: PathBuf::new(),
            code_index_identity: Arc::new(crate::diagnostics_publication::NoCurrentCodeIndexV1),
        };
        let operation = feedback_surface_operation("feedback_list")
            .unwrap()
            .unwrap();
        let now = now_micros();
        let expires_at = UtcMicros(now.0 + 60_000_000);
        let scope = scope();
        let request = RequestContext::new(
            id::<ActorId>("actor.feedback-reader.requester"),
            scope.clone(),
            CapabilityGrantSnapshot::new(
                id("grant.feedback-reader.list-cursor"),
                1,
                canonical_sha256(&"feedback-reader-list-cursor").unwrap(),
                id("actor.feedback-reader.issuer"),
                now,
                expires_at,
                scope,
                [operation.capability_id().clone()].into_iter().collect(),
                [operation.use_case_id().clone()].into_iter().collect(),
                DisclosureClass::Evidence,
            )
            .unwrap(),
            RequestId::new("request.feedback-reader.list-cursor").unwrap(),
            Deadline::new(expires_at).unwrap(),
            CancellationContext::active("cancel.feedback-reader.list-cursor").unwrap(),
        )
        .unwrap();
        let context = FeedbackReadPortContext {
            request: &request,
            operation: &operation,
        };
        let list_request =
            |head: Option<&str>, page_size: u32, cursor: Option<&str>| FeedbackListRequestV1 {
                head_commit_id: head.map(id::<CommitId>),
                document: None,
                page: PageRequest::new(
                    page_size,
                    cursor.map(|cursor| OpaqueCursor::new(cursor.to_owned()).unwrap()),
                )
                .unwrap(),
            };
        let (continuation, _) = store
            .next_list_handle(
                &request,
                &list_request(None, 10, None),
                &id::<FeedbackFindingId>("feedback.finding.fixture"),
                now,
            )
            .await
            .unwrap();
        let get_handle = store_request_handle(
            &store.response_handles,
            request_record(
                &request,
                FeedbackReadRequestV1::Get(FeedbackGetRequestV1 {
                    finding_id: id("feedback.finding.fixture"),
                }),
            ),
            now,
        )
        .await
        .unwrap();
        let refusal = |outcome: RetrievalPortOutcome<FeedbackListResultV1>| {
            let RetrievalPortOutcome::Refused(_, problem) = outcome else {
                panic!("the continuation must be refused: {outcome:?}");
            };
            assert_eq!(
                problem.legal_actions(),
                &[
                    LegalAction::CorrectRequest,
                    LegalAction::RestartWithoutCursor
                ]
            );
            let diagnostic = problem.diagnostic().unwrap();
            (diagnostic.code.clone(), diagnostic.message.clone())
        };
        let invalid = (
            "cursor.invalid".to_owned(),
            "The cursor was not issued by this operation. Restart without it.".to_owned(),
        );

        assert_eq!(
            refusal(
                store
                    .list(
                        &context,
                        &list_request(
                            Some("commit.feedback.other-head"),
                            10,
                            Some(continuation.as_str())
                        )
                    )
                    .await
            ),
            (
                "cursor.parameter_changed".to_owned(),
                "The cursor was issued for a request with a different `head_commit_id`. Repeat \
                 the request with the parameters that returned the cursor, or restart without it."
                    .to_owned()
            )
        );
        assert_eq!(
            refusal(
                store
                    .list(
                        &context,
                        &list_request(None, 5, Some(continuation.as_str()))
                    )
                    .await
            ),
            (
                "cursor.parameter_changed".to_owned(),
                "The cursor was issued for a request with a different `page_size`. Repeat the \
                 request with the parameters that returned the cursor, or restart without it."
                    .to_owned()
            )
        );
        for foreign in [get_handle.as_str(), "rh_unknown_feedback_list"] {
            assert_eq!(
                refusal(
                    store
                        .list(&context, &list_request(None, 10, Some(foreign)))
                        .await
                ),
                invalid
            );
        }
        let RetrievalPortOutcome::Completed(replayed) = store
            .list(
                &context,
                &list_request(None, 10, Some(continuation.as_str())),
            )
            .await
        else {
            panic!("the unchanged continuation must page");
        };
        assert_eq!(replayed.payload.unwrap().findings, Vec::new());
    }

    /// One evaluation of `file.feedback.verdict` at a fixed head with the
    /// given diagnostic provider states. Each run reports the same anchor
    /// under a different `finding_id`, the way a drifted provider identity
    /// re-keys it. Any state short of complete makes it incomplete coverage,
    /// the termination nearly every production cycle has because some
    /// analyzer or advisory provider is unavailable.
    fn verdict_publication(
        provider_run: &str,
        findings: usize,
        revalidated_at: i64,
        provider_states: Vec<ProviderEvaluationStateV1>,
    ) -> FeedbackPublicationV1 {
        let admitted_scope = scope();
        let request = FeedbackCycleRequestV1::new(
            id::<FeedbackCycleId>("cycle.feedback.verdict"),
            FeedbackScopeV1 {
                project_id: admitted_scope.project_id.clone(),
                repository_id: admitted_scope.repository_id.clone(),
                worktree_id: admitted_scope.worktree_id.clone(),
                branch_ref: "refs/heads/main".to_owned(),
                head_commit_id: id::<CommitId>("commit.feedback.verdict"),
            },
            FeedbackContentIdentityV1::SavedContent {
                generation_digest: canonical_sha256(&"feedback.verdict.generation").unwrap(),
                file_digest: canonical_sha256(&"feedback.verdict.file").unwrap(),
            },
            FeedbackTriggerV1::DocumentSave,
            canonical_sha256(&"feedback.verdict.policy").unwrap(),
            canonical_sha256(&"feedback.verdict.configuration").unwrap(),
            FeedbackBudgetV1::bounded(100, 100, 1_024, 100),
        )
        .unwrap();
        let target = FeedbackTargetV1 {
            file: id("file.feedback.verdict"),
            span: None,
            symbol: None,
            generation_id: Some(id::<CodeGenerationId>("generation.feedback.verdict")),
        };
        let input = FeedbackEvaluationInputV1 {
            target: target.clone(),
            request,
            actor: FeedbackActorContextV1::default(),
            observed_at: UtcMicros(revalidated_at),
        };
        let anchor = id::<tracedecay_domain::RetrievalAnchorId>("anchor.diagnostic.verdict");
        let findings = (0..findings)
            .map(|ordinal| tracedecay_domain::feedback::FeedbackFindingV1 {
                finding_id: tracedecay_domain::feedback::derive_feedback_finding_id(
                    &anchor,
                    &canonical_sha256(&(provider_run, ordinal)).unwrap(),
                )
                .unwrap(),
                classification:
                    tracedecay_domain::feedback::FeedbackDiagnosticClassificationV1::New,
                lifecycle: tracedecay_domain::feedback::FeedbackFindingLifecycleV1::Active,
                retrieval_anchor_id: Some(anchor.clone()),
                provider_state: ProviderEvaluationStateV1::SupportedCompletedComplete,
                safe_bounded_preview: Some("Cannot find module".to_owned()),
                diagnostic_projection: None,
            })
            .collect::<Vec<_>>();
        let count = findings.len() as u64;
        let impact = tracedecay_domain::feedback::FeedbackImpactV1 {
            target,
            affected_files: Vec::new(),
            affected_callers: Vec::new(),
            affected_tests: Vec::new(),
            evidence_anchors: Vec::new(),
            state: tracedecay_domain::feedback::FeedbackImpactStateV1::Complete,
            affected_tests_state: tracedecay_domain::feedback::FeedbackImpactStateV1::Complete,
        };
        let result = FeedbackCycleResultV1::new(
            &input.request,
            if provider_states
                .iter()
                .any(|state| *state != ProviderEvaluationStateV1::SupportedCompletedComplete)
            {
                FeedbackCycleTerminationV1::IncompleteCoverage
            } else if findings.is_empty() {
                FeedbackCycleTerminationV1::Clean
            } else {
                FeedbackCycleTerminationV1::Blocked
            },
            provider_states,
            vec![FeedbackBaselineStateV1::NoPriorBaseline],
            Some(impact),
            Some(tracedecay_domain::feedback::FeedbackImpactStateV1::Complete),
            Some(tracedecay_domain::feedback::FeedbackImpactStateV1::Complete),
            findings,
            count,
            count,
            0,
        )
        .unwrap();
        let runtime = FeedbackRuntimeStateV1::new(
            FeedbackAuthoritativeRuntimeStateV1 {
                snapshot: FeedbackCycleRuntimeSnapshotV1::from_request(&input.request),
                baseline_horizon: None,
                runtime_watermark: canonical_sha256(&"feedback.verdict.runtime").unwrap(),
            },
            input.target.generation_id.clone(),
        )
        .unwrap();
        let operation = feedback_surface_operation("feedback_list")
            .unwrap()
            .unwrap();
        let context = context(&operation, "actor.feedback-reader.requester");
        let authority = AuthorityReceipt::from_context(
            &context,
            PolicyDecisionRef::new(
                "policy.feedback.verdict",
                1,
                canonical_sha256(&"feedback.verdict.grant-policy").unwrap(),
                ComponentVersion::new("policy.feedback.verdict.v1").unwrap(),
            )
            .unwrap(),
            UtcMicros(revalidated_at),
        )
        .unwrap();
        FeedbackPublicationV1::new(
            input.clone(),
            input
                .dedupe_key(&canonical_sha256(&(provider_run, count)).unwrap())
                .unwrap(),
            result,
            runtime,
            admitted_scope,
            authority,
        )
        .unwrap()
    }

    /// A completed verdict for a saved document replaces the earlier verdicts
    /// for that document at the same head. Re-running one unchanged
    /// diagnostic must not grow the ledger by one publication per run, and a
    /// later clean verdict retires the error instead of leaving it listed.
    #[tokio::test]
    async fn a_completed_verdict_supersedes_earlier_verdicts_for_its_document() {
        assert_reruns_supersede(vec![ProviderEvaluationStateV1::SupportedCompletedComplete]).await;
    }

    /// Production cycles rarely complete: an unavailable analyzer or advisory
    /// provider leaves them incomplete even when the compiler diagnostics
    /// completed. Re-running such a cycle re-measures the same document with
    /// the same coverage, so it must replace the earlier run all the same.
    #[tokio::test]
    async fn an_incomplete_rerun_with_unchanged_coverage_supersedes_its_document() {
        assert_reruns_supersede(vec![
            ProviderEvaluationStateV1::SupportedCompletedComplete,
            ProviderEvaluationStateV1::Unavailable,
        ])
        .await;
    }

    /// Records 33 runs of one diagnostic under `states`, an outage run in
    /// between, and finally a run that no longer reports it.
    async fn assert_reruns_supersede(states: Vec<ProviderEvaluationStateV1>) {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("feedback-verdict-supersession.db");
        crate::register_test_schema_installer();
        let authority =
            DatabaseAuthority::acquire_test(&path, "feedback verdict supersession").unwrap();
        let (database, _) =
            Database::publish_test_runtime(&path, &authority, TestDatabaseRuntimeMode::Initialize)
                .await
                .unwrap();
        let (_handles, response_handles) = handle_store("feedback-store-fixture").await;
        let store = ProjectFeedbackStore {
            database,
            response_handles,
            source_observations: None,
            project_root: PathBuf::new(),
            code_index_identity: Arc::new(crate::diagnostics_publication::NoCurrentCodeIndexV1),
        };
        let operation = feedback_surface_operation("feedback_list")
            .unwrap()
            .unwrap();
        let now = now_micros();
        let expires_at = UtcMicros(now.0 + 60_000_000);
        let scope = scope();
        let request = RequestContext::new(
            id::<ActorId>("actor.feedback-reader.requester"),
            scope.clone(),
            CapabilityGrantSnapshot::new(
                id("grant.feedback-reader.verdict"),
                1,
                canonical_sha256(&"feedback-reader-verdict").unwrap(),
                id("actor.feedback-reader.issuer"),
                now,
                expires_at,
                scope,
                [operation.capability_id().clone()].into_iter().collect(),
                [operation.use_case_id().clone()].into_iter().collect(),
                DisclosureClass::Evidence,
            )
            .unwrap(),
            RequestId::new("request.feedback-reader.verdict").unwrap(),
            Deadline::new(expires_at).unwrap(),
            CancellationContext::active("cancel.feedback-reader.verdict").unwrap(),
        )
        .unwrap();
        let context = FeedbackReadPortContext {
            request: &request,
            operation: &operation,
        };
        async fn listed(
            store: &ProjectFeedbackStore,
            context: &FeedbackReadPortContext<'_>,
        ) -> Vec<FeedbackFindingReadV1> {
            let request = FeedbackListRequestV1 {
                head_commit_id: Some(id::<CommitId>("commit.feedback.verdict")),
                document: None,
                page: PageRequest::first(100).unwrap(),
            };
            let RetrievalPortOutcome::Completed(listed) = store.list(context, &request).await
            else {
                panic!("the head list must complete");
            };
            listed.payload.unwrap().findings
        }

        let mut latest = None;
        for run in 0..33_i64 {
            let publication =
                verdict_publication(&format!("provider.run.{run}"), 1, 10 + run, states.clone());
            assert_eq!(
                store.record_publication(publication.clone()).await.unwrap(),
                FeedbackPublicationRecordState::Recorded
            );
            latest = Some(publication);
        }
        let latest = latest.unwrap();
        assert_eq!(
            store.load_publications().await.unwrap().len(),
            1,
            "re-running one diagnostic must replace its document's verdict, not append a copy"
        );
        let findings = listed(&store, &context).await;
        assert_eq!(findings.len(), 1, "one diagnostic is one listed finding");
        assert_eq!(findings[0].result_id, latest.result.result_id);

        // A run whose providers were unavailable measured nothing, so it
        // must not hide the finding the earlier runs reported.
        let outage = verdict_publication(
            "provider.run.outage",
            0,
            90,
            vec![ProviderEvaluationStateV1::Unavailable; states.len()],
        );
        assert_eq!(
            store.record_publication(outage.clone()).await.unwrap(),
            FeedbackPublicationRecordState::Recorded
        );
        let findings = listed(&store, &context).await;
        assert_eq!(findings.len(), 1, "an outage must not hide a known finding");
        assert_eq!(findings[0].result_id, latest.result.result_id);

        let clean = verdict_publication("provider.run.fixed", 0, 100, states);
        assert_eq!(
            store.record_publication(clean.clone()).await.unwrap(),
            FeedbackPublicationRecordState::Recorded
        );
        let retained = store.load_publications().await.unwrap();
        assert_eq!(
            retained
                .last()
                .map(|publication| &publication.result.result_id),
            Some(&clean.result.result_id)
        );
        assert!(
            retained
                .iter()
                .all(|publication| publication.result.findings.is_empty()),
            "the run that no longer reports the diagnostic replaces the runs that did"
        );
        assert_eq!(
            listed(&store, &context).await,
            Vec::new(),
            "a clean verdict retires the document's earlier findings"
        );
    }

    #[test]
    fn latest_publication_route_authorization_is_exact_and_fails_closed() {
        let operation = feedback_surface_operation("feedback_list")
            .unwrap()
            .unwrap();
        let admitted = context(&operation, "actor.feedback-reader.requester");
        let authorization = ProjectFeedbackRouteAuthorization {
            access: source_access(&operation, &admitted),
        };
        assert!(authorization.allows(&admitted, &operation, UtcMicros(10)));

        let wrong_actor = context(&operation, "actor.feedback-reader.other");
        assert!(!authorization.allows(&wrong_actor, &operation, UtcMicros(10)));
        assert!(!authorization.allows(&admitted, &operation, UtcMicros(100)));
    }

    /// The feedback owner keeps the project-open access snapshot, which
    /// nothing renews; a request under a live grant must still be admitted
    /// after that snapshot's own expiry has passed.
    #[test]
    fn feedback_route_authorization_outlives_the_project_open_access() {
        let operation = feedback_surface_operation("feedback_list")
            .unwrap()
            .unwrap();
        let admitted = context(&operation, "actor.feedback-reader.requester");
        let mut access = source_access(&operation, &admitted);
        access.grant_expires_at = UtcMicros(50);
        let authorization = ProjectFeedbackRouteAuthorization { access };

        assert!(authorization.allows(&admitted, &operation, UtcMicros(60)));
    }

    fn source_envelope(boot_id: &ManifestDigest, sequence: u64) -> FeedbackObservationEnvelopeV1 {
        super::super::observations::feedback_source_event_envelope_for_subject(
            boot_id.clone(),
            UtcMicros(sequence.try_into().unwrap()),
            FeedbackSourceEventV1::ArgumentRejected {
                operation:
                    tracedecay_contracts::feedback::observations::FeedbackOperationV1::FeedbackGet,
                outcome: FeedbackOutcomeV1::Rejected,
            },
        )
        .unwrap()
    }

    fn sequenced_source_envelope(
        boot_id: &ManifestDigest,
        sequence: u64,
    ) -> FeedbackObservationEnvelopeV1 {
        let mut envelope = source_envelope(boot_id, sequence);
        envelope
            .assign_delivery(
                boot_id.clone(),
                sequence,
                super::FeedbackObservationDeliveryV1::delivered(0),
            )
            .unwrap();
        envelope
    }

    #[test]
    fn durable_queue_carries_drops_and_shutdown_uses_reserved_control_lane() {
        let boot_id = canonical_sha256(&"feedback-concrete-boot").unwrap();
        let (sender, mut receiver) = mpsc::channel(1);
        let (control_sender, mut control_receiver) = mpsc::channel(1);
        let sink = ProjectFeedbackObservationSinkV1 {
            sender,
            control_sender,
            boot_id: boot_id.clone(),
            next_sequence: AtomicU64::new(0),
            dropped_count: Arc::new(AtomicU64::new(0)),
            admission: Mutex::new(()),
            closed: AtomicBool::new(false),
            shutdown_failure: AtomicU8::new(OBSERVATION_SHUTDOWN_CLEAN),
            worker: AsyncMutex::new(None),
        };

        assert_eq!(
            sink.enqueue_durable_feedback_observation(source_envelope(&boot_id, 1)),
            FeedbackObservationSinkOutcome::Enqueued
        );
        assert_eq!(
            sink.enqueue_durable_feedback_observation(source_envelope(&boot_id, 2)),
            FeedbackObservationSinkOutcome::Dropped
        );
        let first = receiver.try_recv().unwrap();
        assert_eq!(first.producer_sequence, Some(1));
        assert_eq!(
            sink.enqueue_durable_feedback_observation(source_envelope(&boot_id, 3)),
            FeedbackObservationSinkOutcome::Enqueued
        );
        let recovered = receiver.try_recv().unwrap();
        assert_eq!(recovered.producer_sequence, Some(3));
        assert_eq!(recovered.delivery.dropped, 1);

        drop(sink);
        let terminal = control_receiver.try_recv().unwrap();
        assert!(matches!(
            terminal.source_event,
            Some(FeedbackSourceEventV1::TelemetryDropObserved {
                dropped_count: 0,
                terminal: true,
                ..
            })
        ));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn cancelled_close_retains_worker_and_terminal_drain_is_joinable() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("feedback-observation-shutdown.db");
        crate::register_test_schema_installer();
        let authority =
            DatabaseAuthority::acquire_test(&path, "feedback observation shutdown").unwrap();
        let (database, _) =
            Database::publish_test_runtime(&path, &authority, TestDatabaseRuntimeMode::Initialize)
                .await
                .unwrap();
        let sink = Arc::new(
            ProjectFeedbackObservationSinkV1::start(database.clone())
                .await
                .unwrap(),
        );
        let boot_id = sink.boot_id.clone();

        let worker_guard = sink.worker.lock().await;
        let drain = sink.close_and_drain();
        assert!(
            sink.closed.load(Ordering::Acquire),
            "admission closes before joining the worker"
        );
        let close = tokio::spawn(drain);
        close.abort();
        assert!(close.await.unwrap_err().is_cancelled());
        drop(worker_guard);

        sink.close_and_drain().await.unwrap();
        assert_eq!(
            sink.enqueue_durable_feedback_observation(source_envelope(&boot_id, 1)),
            FeedbackObservationSinkOutcome::Dropped
        );
        let transaction = database
            .begin_write_transaction("verify feedback observation shutdown")
            .await
            .unwrap();
        let ledger = load_observation_ledger(&transaction).await.unwrap();
        transaction.rollback().await.unwrap();
        let boot = ledger
            .producer_boots
            .iter()
            .find(|boot| boot.boot_id == boot_id)
            .unwrap();
        assert!(boot.terminal);
        assert!(ledger.observations.iter().any(|observation| matches!(
            observation.source_event,
            Some(FeedbackSourceEventV1::TelemetryDropObserved { terminal: true, .. })
        )));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn failed_terminal_persistence_remains_sticky_across_close_retries() {
        let (sender, _receiver) = mpsc::channel(1);
        let (control_sender, mut control_receiver) = mpsc::channel(1);
        let worker = NativeTask::spawn(async move {
            control_receiver
                .recv()
                .await
                .expect("terminal observation command");
            Err(())
        })
        .unwrap();
        let sink = Arc::new(ProjectFeedbackObservationSinkV1 {
            sender,
            control_sender,
            boot_id: canonical_sha256(&"feedback-terminal-failure").unwrap(),
            next_sequence: AtomicU64::new(0),
            dropped_count: Arc::new(AtomicU64::new(3)),
            admission: Mutex::new(()),
            closed: AtomicBool::new(false),
            shutdown_failure: AtomicU8::new(OBSERVATION_SHUTDOWN_CLEAN),
            worker: AsyncMutex::new(Some(worker)),
        });

        assert!(matches!(
            sink.close_and_drain().await,
            Err(FeedbackRuntimeError::Store)
        ));
        assert!(sink.worker.lock().await.is_none());
        assert!(matches!(
            sink.close_and_drain().await,
            Err(FeedbackRuntimeError::Store)
        ));
    }

    #[test]
    fn durable_ledger_retention_keeps_newest_and_reports_omission() {
        let boot_id = canonical_sha256(&"feedback-retention-boot").unwrap();
        let first = sequenced_source_envelope(&boot_id, 1);
        let second = sequenced_source_envelope(&boot_id, 2);
        let expected = second.idempotency_key.clone();
        let last_observed_at = second.observed_at;
        let mut ledger = StoredFeedbackObservationLedgerV1 {
            schema_version: OBSERVATION_LEDGER_SCHEMA_VERSION,
            observations: vec![first, second],
            retention_dropped: 0,
            producer_boots: vec![StoredFeedbackProducerBootV1 {
                boot_id,
                last_sequence: 2,
                terminal: false,
                last_observed_at: Some(last_observed_at),
            }],
            retained_incomplete_boots: 0,
        };

        let encoded = encode_bounded_observation_ledger(&mut ledger, 1, 1, usize::MAX).unwrap();
        let decoded = decode_observation_ledger(&encoded).unwrap();
        assert_eq!(decoded.observations.len(), 1);
        assert_eq!(decoded.observations[0].idempotency_key, expected);
        assert_eq!(decoded.retention_dropped, 1);
    }

    #[test]
    fn retained_incomplete_boot_and_latest_watermark_survive_bounded_history() {
        let old_boot = canonical_sha256(&"feedback-old-incomplete-boot").unwrap();
        let latest_boot = canonical_sha256(&"feedback-latest-boot").unwrap();
        let observed_at = UtcMicros(42);
        let mut ledger = StoredFeedbackObservationLedgerV1 {
            schema_version: OBSERVATION_LEDGER_SCHEMA_VERSION,
            observations: Vec::new(),
            retention_dropped: 1,
            producer_boots: vec![
                StoredFeedbackProducerBootV1 {
                    boot_id: old_boot,
                    last_sequence: 0,
                    terminal: false,
                    last_observed_at: None,
                },
                StoredFeedbackProducerBootV1 {
                    boot_id: latest_boot.clone(),
                    last_sequence: 7,
                    terminal: true,
                    last_observed_at: Some(observed_at),
                },
            ],
            retained_incomplete_boots: 0,
        };

        let encoded = encode_bounded_observation_ledger(&mut ledger, 0, 1, usize::MAX).unwrap();
        let decoded = decode_observation_ledger(&encoded).unwrap();
        assert_eq!(decoded.retained_incomplete_boots, 1);
        let model = project_observation_ledger(&decoded).unwrap();
        assert_eq!(model.coverage, super::FeedbackCoverageV1::Unknown);
        assert_eq!(model.denominators.retention_dropped, 1);
        assert_eq!(model.denominators.incomplete_boots, 1);
        assert_eq!(model.watermark.producer_boot_id, Some(latest_boot));
        assert_eq!(model.watermark.producer_sequence, Some(7));
        assert_eq!(model.watermark.observed_through, Some(observed_at));
    }

    #[test]
    fn worker_persistence_drops_are_carried_into_the_next_envelope() {
        let boot_id = canonical_sha256(&"feedback-worker-drop-boot").unwrap();
        let mut envelope = sequenced_source_envelope(&boot_id, 1);
        envelope.delivery = super::FeedbackObservationDeliveryV1::delivered(2);
        let dropped_count = AtomicU64::new(3);

        assert_eq!(apply_pending_worker_drops(&mut envelope, &dropped_count), 5);
        assert_eq!(dropped_count.load(Ordering::Relaxed), 0);
        assert_eq!(
            envelope.delivery.coverage,
            super::FeedbackCoverageV1::Partial
        );

        saturating_add(&dropped_count, envelope.delivery.dropped.saturating_add(1));
        assert_eq!(dropped_count.load(Ordering::Relaxed), 6);
    }
}
