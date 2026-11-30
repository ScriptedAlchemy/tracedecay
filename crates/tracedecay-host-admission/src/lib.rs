//! Host-event admission broker, spool, and observation capture.
//!
//! Wire bounds and disposition enums live in `tracedecay-sessions::admission`.
//! This crate owns the durable broker, spool, and the observation/memory
//! capture path, and depends on remaining usecases for those edges.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};

use tracedecay_domain::{
    CanonicalObservationIdV1, FactOwnerV1, ObservationOrderingDomainV1, ObservationScopeV1,
    ObservationSourceCursorV1, ObservationSourceGenerationV1, ObservationSourceIdentityV1,
    RetrievalAnchorId,
};
use tracedecay_store::observation::{CursorAdvanceOutcome, ObservationCursorAdvance};
use tracedecay_store::{
    AnchoredObservationWrite, ObservationPersistOutcome, ObservationProjectionStore,
    ObservationStore, ObservationStoreError, ParseOffset, ProjectionStoreError,
    build_scope_resolution_authorization_v1,
};

use tracedecay_global_db::GlobalDbObservationStore;
use tracedecay_global_db::{ObservationSourcePresenceV1, RegisteredGlobalDb};
use tracedecay_privacy::{PrivacySanitizerError, RecordSanitizerV1};
use tracedecay_session_memory::anchor_resolution::{
    EvidenceAnchorReportResolver, EvidenceAnchorResolutionReport,
};
use tracedecay_session_memory::memory::{
    EvidenceAnchorResolutionError, EvidenceAnchorResolver, ResolvedEvidenceAnchor,
};
use tracedecay_sessions::admission::{
    HostAdmissionOutcome, HostAdmissionScope, HostAdmissionStatus, HostProjectionDrainOutcome,
};
use tracedecay_sessions::observation::{
    AdvanceNonDurableSourceCursorRequest, CaptureObservationOutcome, CaptureObservationRequest,
    ExternalSourceProjectionRetryHandleV1, ExternalSourceProjectionStateV1, ObservationApplication,
    ObservationApplicationError, ObservationCancellation,
};
use tracedecay_sessions::repository_provenance::RepositoryProvenanceAdmissionContext;
use tracedecay_sessions::runtime::SessionProvider;
use tracedecay_sessions::runtime::git_correlation::{
    AdmittedWorktrees, DEFAULT_SPAN_MERGE_GAP_SECS, GitEvidenceBatch, GitEvidenceWriter,
    canonical_observation_git_evidence,
};

mod authorities;
mod discovery_queue;
mod projection_drain;
mod replay;
mod runtime;
mod schedule;
/// Session-ingest authority composition over one registered database.
pub mod session_ingest_authority;
mod spool;

pub use replay::{
    REPLAY_BACKOFF_SHIFT_CAP, ReplayPassDecision, classify_replay_pass, replay_backoff,
};

pub use authorities::HostAdmissionAuthorities;
pub use runtime::{DurableHostAdmission, HostAdmissionRuntime};
pub type SharedHostAdmissionBroker = Arc<HostAdmissionBroker>;

pub struct HostAdmissionBroker {
    runtime: Arc<Mutex<HostAdmissionRuntime>>,
    /// Admissions awaiting the next group commit: whichever admission holds
    /// the runtime next appends every queued item as one durable batch.
    appends: Arc<Mutex<Vec<QueuedAppend>>>,
    replay: futures_util::lock::Mutex<()>,
    /// Coalesced wake for daemon-owned profile/project replay workers: at most
    /// one request is pending however many admissions raise it.
    replay_requested: AtomicBool,
    progress_revision: Arc<AtomicU64>,
    progress_changed: Arc<tokio::sync::Notify>,
    replay_wake: tokio::sync::Notify,
}

struct QueuedAppend {
    source: String,
    payload: Vec<u8>,
    admitted: mpsc::Sender<Result<DurableHostAdmission, HostAdmissionOutcome>>,
}

pub struct HostAdmissionReplay<'a> {
    broker: &'a HostAdmissionBroker,
    _guard: futures_util::lock::MutexGuard<'a, ()>,
}

fn spool_runtime_unavailable() -> HostAdmissionOutcome {
    HostAdmissionOutcome::retained_unavailable("spool_runtime_unavailable")
}

/// Append every queued admission as one batch and answer each admitter.
fn commit_queued_appends(runtime: &mut HostAdmissionRuntime, queued: Vec<QueuedAppend>) -> bool {
    if queued.is_empty() {
        return false;
    }
    let items = queued
        .iter()
        .map(|append| (append.source.as_str(), append.payload.as_slice()))
        .collect::<Vec<_>>();
    let admitted = runtime.admit_batch(&items);
    let changed = admitted.iter().any(Result::is_ok);
    for (append, admitted) in queued.into_iter().zip(admitted) {
        // A dropped receiver is a cancelled admitter; its durable record
        // still replays through the worker.
        let _ = append.admitted.send(admitted);
    }
    changed
}

impl HostAdmissionBroker {
    pub fn new(runtime: HostAdmissionRuntime) -> Self {
        Self {
            runtime: Arc::new(Mutex::new(runtime)),
            appends: Arc::new(Mutex::new(Vec::new())),
            replay: futures_util::lock::Mutex::new(()),
            replay_requested: AtomicBool::new(false),
            progress_revision: Arc::new(AtomicU64::new(0)),
            progress_changed: Arc::new(tokio::sync::Notify::new()),
            replay_wake: tokio::sync::Notify::new(),
        }
    }

    #[tracing::instrument(name = "host_admission.with_runtime", level = "trace", skip_all)]
    async fn with_runtime<T, F>(&self, operation: F) -> Result<T, HostAdmissionOutcome>
    where
        T: Send + 'static,
        F: FnOnce(&mut HostAdmissionRuntime) -> Result<T, HostAdmissionOutcome> + Send + 'static,
    {
        self.with_runtime_change(move |runtime| operation(runtime).map(|value| (value, false)))
            .await
    }

    async fn with_runtime_change<T, F>(&self, operation: F) -> Result<T, HostAdmissionOutcome>
    where
        T: Send + 'static,
        F: FnOnce(&mut HostAdmissionRuntime) -> Result<(T, bool), HostAdmissionOutcome>
            + Send
            + 'static,
    {
        let runtime = Arc::clone(&self.runtime);
        let revision = Arc::clone(&self.progress_revision);
        let changed = Arc::clone(&self.progress_changed);
        tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
            let (value, progressed) = {
                let mut runtime = runtime.lock().map_err(|_| spool_runtime_unavailable())?;
                operation(&mut runtime)?
            };
            // The canonical state is readable before waiters are woken. This
            // runs even when the admitting/replaying future has been dropped.
            if progressed {
                revision.fetch_add(1, Ordering::Release);
                changed.notify_waiters();
            }
            Ok(value)
        })
        .await
        .unwrap_or_else(|_| Err(spool_runtime_unavailable()))
    }

    /// Durably admit one record, group-committed with every concurrent
    /// admission queued while an earlier batch holds the spool.
    #[tracing::instrument(name = "usecases.admission.admit", level = "trace", skip_all)]
    pub async fn admit(
        &self,
        source: &str,
        payload: &[u8],
    ) -> Result<DurableHostAdmission, HostAdmissionOutcome> {
        let (admitted, durable) = mpsc::channel();
        self.appends
            .lock()
            .map_err(|_| spool_runtime_unavailable())?
            .push(QueuedAppend {
                source: source.to_owned(),
                payload: payload.to_vec(),
                admitted,
            });
        let appends = Arc::clone(&self.appends);
        self.with_runtime_change(move |runtime| {
            let queued =
                std::mem::take(&mut *appends.lock().map_err(|_| spool_runtime_unavailable())?);
            let changed = commit_queued_appends(runtime, queued);
            Ok(((), changed))
        })
        .await?;
        // This admission was queued before its own runtime turn, so that turn
        // or an earlier one already answered it.
        let admitted = durable
            .try_recv()
            .map_err(|_| spool_runtime_unavailable())??;
        self.request_replay();
        Ok(admitted)
    }

    /// Wake any coalesced replay worker without holding client permits.
    pub fn request_replay(&self) {
        // The flag outlives a worker that has not subscribed yet, closing the
        // broker-creation/admission lost-wake window.
        self.replay_requested.store(true, Ordering::Release);
        self.replay_wake.notify_waiters();
    }

    /// Consume the pending replay request, if any. A worker calls this as a
    /// pass starts: the pass reads the spool after this point, so it answers
    /// every request raised before it, and a stale request would only buy a
    /// redundant pass.
    pub fn clear_replay_request(&self) {
        self.replay_requested.store(false, Ordering::Release);
    }

    pub async fn wait_for_replay_request(&self) {
        loop {
            let notified = self.replay_wake.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.replay_requested.swap(false, Ordering::AcqRel) {
                return;
            }
            notified.await;
        }
    }

    /// Capture before reading pending state. Each waiter owns its revision;
    /// neither this subscription nor its wake consumes the replay worker's flag.
    pub fn progress_revision(&self) -> u64 {
        self.progress_revision.load(Ordering::Acquire)
    }

    pub async fn wait_for_progress(&self, observed: u64) {
        loop {
            let notified = self.progress_changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.progress_revision() != observed {
                return;
            }
            notified.await;
        }
    }

    /// Inspect bounded canonical payloads without the replay lease or copies.
    /// Contention and poison remain unavailable rather than empty pending work.
    pub fn pending_replay_matches(
        &self,
        predicate: impl FnMut(&[u8]) -> Result<bool, HostAdmissionOutcome>,
    ) -> Result<bool, HostAdmissionOutcome> {
        self.runtime
            .try_lock()
            .map_err(|_| spool_runtime_unavailable())?
            .pending_matches(predicate)
    }

    /// Inspect the same canonical records from an existing blocking worker.
    /// Synchronous serving probes use the nonblocking variant instead.
    pub fn pending_replay_matches_blocking(
        &self,
        predicate: impl FnMut(&[u8]) -> Result<bool, HostAdmissionOutcome>,
    ) -> Result<bool, HostAdmissionOutcome> {
        self.runtime
            .lock()
            .map_err(|_| spool_runtime_unavailable())?
            .pending_matches(predicate)
    }

    pub async fn pending_replay_count(&self) -> Result<usize, HostAdmissionOutcome> {
        self.with_runtime(|runtime| Ok(runtime.pending_count()))
            .await
    }

    pub async fn has_pending_replay(&self) -> bool {
        self.pending_replay_count()
            .await
            .is_ok_and(|count| count > 0)
    }

    #[tracing::instrument(name = "usecases.admission.begin_replay", level = "trace", skip_all)]
    pub async fn begin_replay(&self) -> Result<HostAdmissionReplay<'_>, HostAdmissionOutcome> {
        let guard = self.replay.lock().await;
        self.with_runtime_change(|runtime| {
            runtime.recover_leases().map(|count| (count, count > 0))
        })
        .await?;
        Ok(HostAdmissionReplay {
            broker: self,
            _guard: guard,
        })
    }

    #[cfg(any(test, feature = "test-helpers", feature = "test-transport"))]
    pub async fn pending_count(&self) -> usize {
        self.pending_replay_count().await.unwrap_or_default()
    }

    #[cfg(any(test, feature = "test-helpers", feature = "test-transport"))]
    pub async fn quarantine_count(&self) -> usize {
        self.with_runtime(|runtime| Ok(runtime.quarantine_count()))
            .await
            .unwrap_or_default()
    }
}

impl HostAdmissionReplay<'_> {
    #[tracing::instrument(name = "usecases.admission.replay.lease", level = "trace", skip_all)]
    pub async fn lease_next(&self) -> Result<Option<SpoolRecord>, HostAdmissionOutcome> {
        self.broker
            .with_runtime(HostAdmissionRuntime::try_lease_next)
            .await
    }

    #[tracing::instrument(name = "usecases.admission.replay.defer", level = "trace", skip_all)]
    pub async fn defer(&self, seq: u64) -> Result<(), HostAdmissionOutcome> {
        self.broker
            .with_runtime(move |runtime| runtime.defer(seq))
            .await
    }

    #[tracing::instrument(name = "usecases.admission.replay.commit", level = "trace", skip_all)]
    pub async fn commit(&self, seq: u64) -> Result<usize, HostAdmissionOutcome> {
        self.broker
            .with_runtime_change(move |runtime| runtime.commit(seq).map(|count| (count, true)))
            .await
    }

    #[tracing::instrument(
        name = "usecases.admission.replay.quarantine",
        level = "trace",
        skip_all
    )]
    pub async fn quarantine(
        &self,
        seq: u64,
        reason: TerminalReason,
    ) -> Result<usize, HostAdmissionOutcome> {
        self.broker
            .with_runtime_change(move |runtime| {
                runtime.quarantine(seq, reason).map(|count| (count, true))
            })
            .await
    }
}

pub(crate) use schedule::{FairEnqueueOutcome, FairScheduleBounds, FairSourceScheduler};
#[cfg(test)]
pub(crate) use spool::take_cloned_payload_bytes;
pub(crate) use spool::{HostAdmissionSpool, SpoolError, SpoolIntegrity};
pub use spool::{SpoolBounds, SpoolOpenReport, SpoolRecord, TerminalReason};

/// Constructs a [`HostAdmissionOutcome`] for usecases-specific reason codes;
/// the canonical constructors live on the sessions type, whose grouped
/// constructor is private.
pub(crate) const fn admission_outcome(
    status: HostAdmissionStatus,
    retryable: bool,
    reason_code: Option<&'static str>,
) -> HostAdmissionOutcome {
    HostAdmissionOutcome {
        status,
        retryable,
        reason_code,
        recovery: None,
        cause: None,
    }
}

/// Durable success whose external-source projection is still queued.
const fn external_source_projection_pending() -> HostAdmissionOutcome {
    admission_outcome(
        HostAdmissionStatus::AcceptedForReplay,
        false,
        Some("external_source_projection_pending"),
    )
}

pub struct HostAdmissionFacade<'a> {
    authorities: HostAdmissionAuthorities<'a>,
}

impl tracedecay_sessions::admission::HostAdmission for HostAdmissionFacade<'_> {
    fn capture_observation<'a>(
        &'a self,
        request: CaptureObservationRequest,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, CaptureObservationOutcome> {
        Box::pin(HostAdmissionFacade::capture_observation(self, request))
    }

    fn capture_observations<'a>(
        &'a self,
        requests: Vec<CaptureObservationRequest>,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, Vec<CaptureObservationOutcome>> {
        Box::pin(HostAdmissionFacade::capture_observations(self, requests))
    }

    fn advance_non_durable_source_cursor<'a>(
        &'a self,
        advance: ObservationCursorAdvance,
        cancellation: ObservationCancellation,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, CursorAdvanceOutcome> {
        Box::pin(HostAdmissionFacade::advance_non_durable_source_cursor(
            self,
            advance,
            cancellation,
        ))
    }

    fn get_source_cursor<'a>(
        &'a self,
        source: &'a ObservationSourceIdentityV1,
        scope: &'a ObservationScopeV1,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, Option<ObservationSourceCursorV1>>
    {
        Box::pin(HostAdmissionFacade::get_source_cursor(self, source, scope))
    }

    fn committed_source_cursors<'a>(
        &'a self,
        source: &'a ObservationSourceIdentityV1,
        scope: &'a ObservationScopeV1,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, Vec<ObservationSourceCursorV1>> {
        Box::pin(HostAdmissionFacade::committed_source_cursors(
            self, source, scope,
        ))
    }

    fn begin_source_rewrite<'a>(
        &'a self,
        source: &'a ObservationSourceIdentityV1,
        scope: &'a ObservationScopeV1,
        previous: ObservationSourceGenerationV1,
        generation: ObservationSourceGenerationV1,
        retained_through: u64,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, ()> {
        Box::pin(HostAdmissionFacade::begin_source_rewrite(
            self,
            source,
            scope,
            previous,
            generation,
            retained_through,
        ))
    }

    fn complete_source_rewrite<'a>(
        &'a self,
        source: &'a ObservationSourceIdentityV1,
        scope: &'a ObservationScopeV1,
        generation: ObservationSourceGenerationV1,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, u64> {
        Box::pin(HostAdmissionFacade::complete_source_rewrite(
            self, source, scope, generation,
        ))
    }

    fn drain_projection_queue<'a>(
        &'a self,
        provider: &'a str,
        scope: &'a ObservationScopeV1,
        cancellation: &'a ObservationCancellation,
        max: usize,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, HostProjectionDrainOutcome> {
        Box::pin(HostAdmissionFacade::drain_projection_queue(
            self,
            provider,
            scope,
            cancellation,
            max,
        ))
    }

    fn has_session_message<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        provider: &'a str,
        message_id: &'a str,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, bool> {
        Box::pin(HostAdmissionFacade::has_session_message(
            self, scope, provider, message_id,
        ))
    }

    fn existing_session_message_ids<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        provider: &'a str,
        message_ids: Vec<String>,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, Vec<String>> {
        Box::pin(HostAdmissionFacade::existing_session_message_ids(
            self,
            scope,
            provider,
            message_ids,
        ))
    }

    fn read_session_backfill_state<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        key: &'a str,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, Option<String>> {
        Box::pin(HostAdmissionFacade::read_session_backfill_state(
            self, scope, key,
        ))
    }

    fn list_session_backfill_state_page<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        key_prefix: &'a str,
        after_key: Option<&'a str>,
        through_key: &'a str,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, Vec<(String, String)>> {
        Box::pin(HostAdmissionFacade::list_session_backfill_state_page(
            self,
            scope,
            key_prefix,
            after_key,
            through_key,
        ))
    }

    fn session_backfill_state_high_water<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        key_prefix: &'a str,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, Option<String>> {
        Box::pin(HostAdmissionFacade::session_backfill_state_high_water(
            self, scope, key_prefix,
        ))
    }

    fn compare_and_swap_session_backfill_state<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        key: &'a str,
        expected: Option<&'a str>,
        replacement: &'a str,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, bool> {
        Box::pin(
            HostAdmissionFacade::compare_and_swap_session_backfill_state(
                self,
                scope,
                key,
                expected,
                replacement,
            ),
        )
    }

    fn compare_and_delete_session_backfill_state<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        key: &'a str,
        expected: &'a str,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, bool> {
        Box::pin(
            HostAdmissionFacade::compare_and_delete_session_backfill_state(
                self, scope, key, expected,
            ),
        )
    }

    fn get_parse_offset<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        path: &'a str,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, Option<ParseOffset>> {
        Box::pin(HostAdmissionFacade::get_parse_offset(self, scope, path))
    }

    fn advance_parse_offset<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        path: &'a str,
        offset: ParseOffset,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, ()> {
        Box::pin(HostAdmissionFacade::advance_parse_offset(
            self, scope, path, offset,
        ))
    }

    fn replace_parse_offset<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        path: &'a str,
        expected: ParseOffset,
        next: ParseOffset,
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, ()> {
        Box::pin(HostAdmissionFacade::replace_registered_parse_offset(
            self, scope, path, expected, next,
        ))
    }

    fn replace_parse_offset_pair<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        first: (&'a str, ParseOffset, ParseOffset),
        second: (&'a str, ParseOffset, ParseOffset),
    ) -> tracedecay_sessions::admission::AdmissionFuture<'a, ()> {
        Box::pin(HostAdmissionFacade::replace_registered_parse_offset_pair(
            self, scope, first, second,
        ))
    }

    fn enqueue_discovery_paths<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        provider: &'a str,
        paths: Vec<PathBuf>,
    ) -> tracedecay_sessions::admission::AdmissionFuture<
        'a,
        Option<tracedecay_sessions::admission::HostDiscoveryQueueEntry>,
    > {
        Box::pin(HostAdmissionFacade::enqueue_discovery_paths(
            self, scope, provider, paths,
        ))
    }

    fn discovery_paths_after<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        provider: &'a str,
        after_sequence: u64,
        limit: usize,
    ) -> tracedecay_sessions::admission::AdmissionFuture<
        'a,
        Vec<tracedecay_sessions::admission::HostDiscoveryQueueEntry>,
    > {
        Box::pin(HostAdmissionFacade::discovery_paths_after(
            self,
            scope,
            provider,
            after_sequence,
            limit,
        ))
    }

    fn discovery_path<'a>(
        &'a self,
        scope: &'a ObservationScopeV1,
        provider: &'a str,
        sequence: u64,
    ) -> tracedecay_sessions::admission::AdmissionFuture<
        'a,
        Option<tracedecay_sessions::admission::HostDiscoveryQueueEntry>,
    > {
        Box::pin(HostAdmissionFacade::discovery_path(
            self, scope, provider, sequence,
        ))
    }
}

impl<'a> HostAdmissionFacade<'a> {
    pub const fn new(authorities: HostAdmissionAuthorities<'a>) -> Self {
        Self { authorities }
    }

    /// Direct host-call admission, the gate every host route consults before
    /// it captures through this façade.
    pub fn probe(&self, provider: &str, scope: HostAdmissionScope) -> HostAdmissionOutcome {
        self.authority_probe(admits_direct_host_call(provider), scope)
    }

    fn authority_probe(
        &self,
        provider_admitted: bool,
        scope: HostAdmissionScope,
    ) -> HostAdmissionOutcome {
        if !provider_admitted {
            return admission_outcome(
                HostAdmissionStatus::Unknown,
                false,
                Some("unknown_provider"),
            );
        }
        if scope == HostAdmissionScope::Project && self.authorities.project_id.is_none() {
            return HostAdmissionOutcome::project_authority_unbound();
        }
        match self.authorities.registered_database(scope) {
            Ok(Some(_)) => HostAdmissionOutcome::supported(),
            Ok(None) => HostAdmissionOutcome::registered_authority_unavailable(),
            Err(outcome) => outcome,
        }
    }

    pub fn accept_replay(&self, provider: &str, scope: HostAdmissionScope) -> HostAdmissionOutcome {
        let probe = self.probe(provider, scope);
        if probe.status == HostAdmissionStatus::Supported {
            HostAdmissionOutcome::accepted_for_replay()
        } else {
            probe
        }
    }

    #[tracing::instrument(
        name = "usecases.admission.get_source_cursor",
        level = "trace",
        skip_all
    )]
    pub async fn get_source_cursor(
        &self,
        source: &ObservationSourceIdentityV1,
        scope: &ObservationScopeV1,
    ) -> Result<Option<ObservationSourceCursorV1>, HostAdmissionOutcome> {
        let store = self.store(source.provider().as_str(), scope)?;
        store
            .get_source_cursor(source, scope)
            .await
            .map_err(|error| classify_error(&ObservationApplicationError::Store(error)))
    }

    #[tracing::instrument(
        name = "usecases.admission.committed_source_cursors",
        level = "trace",
        skip_all
    )]
    pub async fn committed_source_cursors(
        &self,
        source: &ObservationSourceIdentityV1,
        scope: &ObservationScopeV1,
    ) -> Result<Vec<ObservationSourceCursorV1>, HostAdmissionOutcome> {
        let store = self.store(source.provider().as_str(), scope)?;
        store
            .committed_source_cursors(source, scope)
            .await
            .map_err(|error| classify_error(&ObservationApplicationError::Store(error)))
    }

    #[tracing::instrument(
        name = "usecases.admission.capture_observation",
        level = "trace",
        skip_all,
        fields(provider = request.provider(), records = 1_u64)
    )]
    pub async fn capture_observation(
        &self,
        request: CaptureObservationRequest,
    ) -> Result<CaptureObservationOutcome, HostAdmissionOutcome> {
        let provider = request.provider().to_owned();
        let scope = request.scope().clone();
        self.authorities.validate_scope(&scope)?;
        let database = self
            .authorities
            .registered_database(host_scope(&scope))?
            .ok_or_else(HostAdmissionOutcome::registered_authority_unavailable)?;
        record_source_presence(database, std::slice::from_ref(&request)).await?;
        let application = self.application(&provider, &scope)?;
        let outcome = application
            .capture_observation(
                request.with_repository_provenance(self.authorities.repository_provenance.clone()),
            )
            .await
            .map_err(|error| classify_error(&error))?;
        let mut projected = project_captured_outcomes(
            database,
            self.authorities.repository_provenance.as_ref(),
            vec![outcome],
        )
        .await?;
        projected.pop().ok_or_else(|| {
            HostAdmissionOutcome::retained_unavailable("external_source_commit_failed")
        })
    }

    /// Sanitize then persist a bounded window through one store-owned batch.
    ///
    /// This overrides the trait default, which still walks
    /// [`Self::capture_observation`] one frame at a time. An empty window
    /// returns empty without minting a skipped-authority success.
    #[tracing::instrument(
        name = "usecases.admission.capture_observations",
        level = "trace",
        skip_all,
        fields(
            provider = requests.first().map(|request| request.provider()).unwrap_or("none"),
            records = requests.len()
        )
    )]
    pub async fn capture_observations(
        &self,
        requests: Vec<CaptureObservationRequest>,
    ) -> Result<Vec<CaptureObservationOutcome>, HostAdmissionOutcome> {
        let Some(first) = requests.first() else {
            return Ok(Vec::new());
        };
        let provider = first.provider().to_owned();
        let scope = first.scope().clone();
        self.authorities.validate_scope(&scope)?;
        for request in &requests {
            if request.provider() != provider || request.scope() != &scope {
                return Err(admission_outcome(
                    HostAdmissionStatus::Degraded,
                    false,
                    Some("invalid_observation_contract"),
                ));
            }
        }
        let database = self
            .authorities
            .registered_database(host_scope(&scope))?
            .ok_or_else(HostAdmissionOutcome::registered_authority_unavailable)?;
        record_source_presence(database, &requests).await?;
        let application = self.application(&provider, &scope)?;
        let provenance = self.authorities.repository_provenance.clone();
        let requests = requests
            .into_iter()
            .map(|request| request.with_repository_provenance(provenance.clone()))
            .collect();
        let outcomes = application
            .capture_observations(requests)
            .await
            .map_err(|error| classify_error(&error))?;
        project_captured_outcomes(database, provenance.as_ref(), outcomes).await
    }

    #[tracing::instrument(
        name = "usecases.admission.begin_source_rewrite",
        level = "trace",
        skip_all
    )]
    pub async fn begin_source_rewrite(
        &self,
        source: &ObservationSourceIdentityV1,
        scope: &ObservationScopeV1,
        previous: ObservationSourceGenerationV1,
        generation: ObservationSourceGenerationV1,
        retained_through: u64,
    ) -> Result<(), HostAdmissionOutcome> {
        self.authorities.validate_scope(scope)?;
        let database = self
            .authorities
            .registered_database(host_scope(scope))?
            .ok_or_else(HostAdmissionOutcome::registered_authority_unavailable)?;
        database
            .begin_observation_source_rewrite(source, scope, previous, generation, retained_through)
            .await
            .map_err(|error| projection_error_outcome(&error))
    }

    #[tracing::instrument(
        name = "usecases.admission.complete_source_rewrite",
        level = "trace",
        skip_all
    )]
    pub async fn complete_source_rewrite(
        &self,
        source: &ObservationSourceIdentityV1,
        scope: &ObservationScopeV1,
        generation: ObservationSourceGenerationV1,
    ) -> Result<u64, HostAdmissionOutcome> {
        self.authorities.validate_scope(scope)?;
        let database = self
            .authorities
            .registered_database(host_scope(scope))?
            .ok_or_else(HostAdmissionOutcome::registered_authority_unavailable)?;
        database
            .complete_observation_source_rewrite(source, scope, generation)
            .await
            .map_err(|error| projection_error_outcome(&error))
    }

    /// Persist one sanitized write through the store the façade already holds.
    #[tracing::instrument(
        name = "usecases.admission.persist_observation",
        level = "trace",
        skip_all
    )]
    pub async fn persist_observation(
        &self,
        provider: &str,
        scope: &ObservationScopeV1,
        write: AnchoredObservationWrite,
    ) -> Result<ObservationPersistOutcome, HostAdmissionOutcome> {
        self.authorities.validate_scope(scope)?;
        if write.observation().source().provider().as_str() != provider
            || write.observation().scope() != scope
        {
            return Err(admission_outcome(
                HostAdmissionStatus::Degraded,
                false,
                Some("invalid_observation_contract"),
            ));
        }
        let store = self.store(provider, scope)?;
        store
            .persist_observation(write)
            .await
            .map_err(|error| classify_error(&ObservationApplicationError::Store(error)))
    }

    /// Persist a bounded window through one store-owned writer transaction.
    ///
    /// An empty window returns empty without opening the store or minting a
    /// skipped-authority success. Mixed provider or scope writes fail closed.
    #[tracing::instrument(
        name = "usecases.admission.persist_observations",
        level = "trace",
        skip_all
    )]
    pub async fn persist_observations(
        &self,
        provider: &str,
        scope: &ObservationScopeV1,
        writes: Vec<AnchoredObservationWrite>,
    ) -> Result<Vec<ObservationPersistOutcome>, HostAdmissionOutcome> {
        if writes.is_empty() {
            return Ok(Vec::new());
        }
        self.authorities.validate_scope(scope)?;
        for write in &writes {
            if write.observation().source().provider().as_str() != provider
                || write.observation().scope() != scope
            {
                return Err(admission_outcome(
                    HostAdmissionStatus::Degraded,
                    false,
                    Some("invalid_observation_contract"),
                ));
            }
        }
        let store = self.store(provider, scope)?;
        store
            .persist_observations(writes)
            .await
            .map(|outcomes| {
                outcomes
                    .into_iter()
                    .map(|outcome| outcome.into_parts().0)
                    .collect()
            })
            .map_err(|error| classify_error(&ObservationApplicationError::Store(error)))
    }

    pub async fn capture(&self, request: CaptureObservationRequest) -> HostAdmissionOutcome {
        match self.capture_observation(request).await {
            Ok(outcome) => classify_capture(outcome),
            Err(outcome) => outcome,
        }
    }

    #[tracing::instrument(name = "usecases.admission.advance_cursor", level = "trace", skip_all)]
    pub async fn advance_non_durable_source_cursor(
        &self,
        advance: ObservationCursorAdvance,
        cancellation: ObservationCancellation,
    ) -> Result<CursorAdvanceOutcome, HostAdmissionOutcome> {
        let cursor = advance.next_cursor();
        let application = self.application(cursor.source().provider().as_str(), cursor.scope())?;
        application
            .advance_non_durable_source_cursor(AdvanceNonDurableSourceCursorRequest::new(
                advance,
                cancellation,
            ))
            .await
            .map_err(|error| classify_error(&error))
    }

    fn application(
        &self,
        provider: &str,
        scope: &ObservationScopeV1,
    ) -> Result<ObservationApplication<GlobalDbObservationStore>, HostAdmissionOutcome> {
        let store = self.store(provider, scope)?;
        let sanitizer = RecordSanitizerV1::observation_v1().map_err(|_| {
            admission_outcome(
                HostAdmissionStatus::Unavailable,
                false,
                Some("sanitizer_unavailable"),
            )
        })?;
        let background_cpu = self.authorities.background_cpu.clone().ok_or_else(|| {
            admission_outcome(
                HostAdmissionStatus::Unavailable,
                false,
                Some("background_cpu_unavailable"),
            )
        })?;
        Ok(ObservationApplication::new(store, sanitizer).with_background_cpu(background_cpu))
    }

    fn store(
        &self,
        provider: &str,
        scope: &ObservationScopeV1,
    ) -> Result<GlobalDbObservationStore, HostAdmissionOutcome> {
        self.authorities.validate_scope(scope)?;
        let scope = host_scope(scope);
        let probe = self.authority_probe(admits_provider_capture(provider), scope);
        if probe.status != HostAdmissionStatus::Supported {
            return Err(probe);
        }
        match self.authorities.registered_database(scope)? {
            Some(database) => Ok(database.observation_store()),
            None => Err(HostAdmissionOutcome::registered_authority_unavailable()),
        }
    }
}

impl EvidenceAnchorResolver for HostAdmissionFacade<'_> {
    #[tracing::instrument(
        name = "usecases.admission.resolve_evidence_anchor",
        level = "trace",
        skip_all
    )]
    async fn resolve_evidence_anchor(
        &self,
        owner: FactOwnerV1,
        anchor_id: RetrievalAnchorId,
    ) -> Result<ResolvedEvidenceAnchor, EvidenceAnchorResolutionError> {
        owner
            .validate()
            .map_err(|error| EvidenceAnchorResolutionError::Authority {
                operation: "validate evidence anchor owner",
                source: Box::new(error),
            })?;
        anchor_id
            .validate()
            .map_err(|error| EvidenceAnchorResolutionError::Authority {
                operation: "validate evidence anchor identifier",
                source: Box::new(error),
            })?;
        let scope = ObservationScopeV1::from(owner.clone());
        self.authorities.validate_scope(&scope).map_err(|outcome| {
            EvidenceAnchorResolutionError::Authority {
                operation: "validate evidence anchor authority scope",
                source: Box::new(std::io::Error::other(
                    outcome.reason_code.unwrap_or("authority_unavailable"),
                )),
            }
        })?;
        let authority_scope = host_scope(&scope);
        let record = match self.authorities.registered_database(authority_scope) {
            Ok(Some(registered)) => registered
                .resolve_observation_evidence_anchor(&scope, &anchor_id)
                .await
                .map_err(|error| EvidenceAnchorResolutionError::Authority {
                    operation: "resolve registered observation evidence anchor",
                    source: Box::new(error),
                })?
                .ok_or_else(|| EvidenceAnchorResolutionError::Unavailable {
                    anchor_id: anchor_id.clone(),
                })?,
            Ok(None) => {
                return Err(EvidenceAnchorResolutionError::Authority {
                    operation: "resolve registered observation evidence anchor",
                    source: Box::new(std::io::Error::other("registered_authority_unavailable")),
                });
            }
            Err(outcome) => {
                return Err(EvidenceAnchorResolutionError::Authority {
                    operation: "resolve registered observation evidence anchor",
                    source: Box::new(std::io::Error::other(
                        outcome.reason_code.unwrap_or("authority_unavailable"),
                    )),
                });
            }
        };
        ResolvedEvidenceAnchor::new(record).map_err(|error| {
            EvidenceAnchorResolutionError::Authority {
                operation: "validate resolved observation evidence anchor",
                source: Box::new(error),
            }
        })
    }
}

/// Authority namespace stamped into caller-bound authorization snapshots for
/// record-less anchor resolutions (absent or ambiguous bindings).
const EVIDENCE_ANCHOR_RESOLUTION_NAMESPACE: &str = "observation-resolution.v1";

impl EvidenceAnchorReportResolver for HostAdmissionFacade<'_> {
    #[tracing::instrument(
        name = "usecases.admission.resolve_evidence_anchor_report",
        level = "trace",
        skip_all
    )]
    async fn resolve_evidence_anchor_report(
        &self,
        owner: FactOwnerV1,
        anchor_id: RetrievalAnchorId,
    ) -> Result<EvidenceAnchorResolutionReport, EvidenceAnchorResolutionError> {
        owner
            .validate()
            .map_err(|error| EvidenceAnchorResolutionError::Authority {
                operation: "validate evidence anchor owner",
                source: Box::new(error),
            })?;
        anchor_id
            .validate()
            .map_err(|error| EvidenceAnchorResolutionError::Authority {
                operation: "validate evidence anchor identifier",
                source: Box::new(error),
            })?;
        let scope = ObservationScopeV1::from(owner.clone());
        self.authorities.validate_scope(&scope).map_err(|outcome| {
            EvidenceAnchorResolutionError::Authority {
                operation: "validate evidence anchor authority scope",
                source: Box::new(std::io::Error::other(
                    outcome.reason_code.unwrap_or("authority_unavailable"),
                )),
            }
        })?;
        let authority_scope = host_scope(&scope);
        let observed = match self.authorities.registered_database(authority_scope) {
            Ok(Some(registered)) => registered
                .resolve_observation_evidence_anchor_report(&scope, &anchor_id)
                .await
                .map_err(|error| EvidenceAnchorResolutionError::Authority {
                    operation: "resolve registered observation evidence anchor report",
                    source: Box::new(error),
                })?,
            Ok(None) => {
                return Err(EvidenceAnchorResolutionError::Authority {
                    operation: "resolve registered observation evidence anchor report",
                    source: Box::new(std::io::Error::other("registered_authority_unavailable")),
                });
            }
            Err(outcome) => {
                return Err(EvidenceAnchorResolutionError::Authority {
                    operation: "resolve registered observation evidence anchor report",
                    source: Box::new(std::io::Error::other(
                        outcome.reason_code.unwrap_or("authority_unavailable"),
                    )),
                });
            }
        };
        let authorization = build_scope_resolution_authorization_v1(
            &scope,
            &anchor_id,
            EVIDENCE_ANCHOR_RESOLUTION_NAMESPACE,
        )
        .map_err(|error| EvidenceAnchorResolutionError::Authority {
            operation: "derive evidence anchor resolution authorization",
            source: Box::new(error),
        })?;
        EvidenceAnchorResolutionReport::from_observation(anchor_id, observed, authorization)
            .map_err(|error| EvidenceAnchorResolutionError::Authority {
                operation: "validate observation evidence anchor report",
                source: Box::new(error),
            })
    }
}

const fn projection_store_unavailable() -> HostAdmissionOutcome {
    admission_outcome(
        HostAdmissionStatus::Unavailable,
        true,
        Some("projection_store_unavailable"),
    )
}

fn projection_error_outcome(error: &ProjectionStoreError) -> HostAdmissionOutcome {
    match error {
        ProjectionStoreError::Corrupt { .. } => {
            HostAdmissionOutcome::terminal_unavailable("projection_store_corrupt")
        }
        ProjectionStoreError::Storage { .. } if error.is_sqlite_disk_image_corrupt() => {
            HostAdmissionOutcome::terminal_unavailable("projection_store_corrupt")
        }
        ProjectionStoreError::Storage { .. } if error.writer_fence().is_some() => {
            HostAdmissionOutcome::terminal_unavailable("projection_store_writer_fenced")
        }
        ProjectionStoreError::Storage { .. } => {
            HostAdmissionOutcome::retained_unavailable("projection_storage_retry_scheduled")
        }
        ProjectionStoreError::RetryDeferred { .. } => {
            HostAdmissionOutcome::retained_backpressured("projection_retry_deferred")
        }
        ProjectionStoreError::SequenceOverflow(_)
        | ProjectionStoreError::Gap { .. }
        | ProjectionStoreError::NotQueued
        | ProjectionStoreError::ObservationNotFound
        | ProjectionStoreError::InvalidRebuildFrontier { .. }
        | ProjectionStoreError::ProvenanceCollision
        | ProjectionStoreError::Anchor(_) => {
            HostAdmissionOutcome::degraded("projection_state_invalid")
        }
        ProjectionStoreError::UnsupportedProvider(_) => {
            HostAdmissionOutcome::degraded("projection_provider_unsupported")
        }
        ProjectionStoreError::OutputCollision { .. } => {
            HostAdmissionOutcome::degraded("projection_output_collision")
        }
        ProjectionStoreError::SessionOutputCollision { .. } => {
            HostAdmissionOutcome::degraded("projection_session_collision")
        }
        ProjectionStoreError::Contract(_) => {
            HostAdmissionOutcome::degraded("projection_contract_rejected")
        }
        ProjectionStoreError::SanitizationRefused { .. } => {
            HostAdmissionOutcome::degraded("projection_sanitization_refused")
        }
    }
}

#[cfg(test)]
mod projection_error_outcome_tests {
    use super::projection_error_outcome;
    use tracedecay_sessions::admission::HostAdmissionStatus;
    use tracedecay_store::{ObservationStoreError, ProjectionStoreError};

    fn malformed_disk_image_error(operation: &'static str) -> ProjectionStoreError {
        ProjectionStoreError::Storage {
            operation,
            source: Box::new(std::io::Error::other(
                "SQLite execute failed: database disk image is malformed",
            )),
        }
    }

    fn not_a_database_error(operation: &'static str) -> ProjectionStoreError {
        ProjectionStoreError::Storage {
            operation,
            source: Box::new(std::io::Error::other(
                "SQLite execute failed: file is not a database",
            )),
        }
    }

    fn reader_pool_saturated_head_error() -> ProjectionStoreError {
        ProjectionStoreError::Storage {
            operation: "dispatch observation projection runtime operation",
            source: Box::new(ObservationStoreError::Storage {
                operation: "dispatch observation runtime read",
                source: Box::new(std::io::Error::other(
                    "reader acquisition saturated: ReaderPool",
                )),
            }),
        }
    }

    /// The reporting host retried a malformed page every 5 minutes because
    /// SQLITE_CORRUPT arrived as `ProjectionStoreError::Storage` and mapped to
    /// retryable `projection_storage_retry_scheduled`. Corruption cannot
    /// succeed on retry; status must block and name repair.
    #[test]
    fn sqlite_corrupt_head_classifies_as_blocked_projection_store_corrupt() {
        let outcome = projection_error_outcome(&malformed_disk_image_error(
            "update projection output state",
        ));
        assert_eq!(outcome.reason_code, Some("projection_store_corrupt"));
        assert!(
            !outcome.retryable,
            "a malformed projection store must not stay on the 5-minute retry loop"
        );
        assert_eq!(outcome.status, HostAdmissionStatus::Unavailable);
    }

    #[test]
    fn sqlite_notadb_head_classifies_as_blocked_projection_store_corrupt() {
        let outcome =
            projection_error_outcome(&not_a_database_error("update projection output state"));
        assert_eq!(outcome.reason_code, Some("projection_store_corrupt"));
        assert!(!outcome.retryable);
        assert_eq!(outcome.status, HostAdmissionStatus::Unavailable);
    }

    #[test]
    fn transient_storage_failures_stay_retryable() {
        let outcome = projection_error_outcome(&reader_pool_saturated_head_error());
        assert_eq!(
            outcome.reason_code,
            Some("projection_storage_retry_scheduled")
        );
        assert!(outcome.retryable);
    }

    /// A lease whose authority epoch is behind the store's can never commit
    /// again; the drain must stop instead of rescheduling the same write.
    #[test]
    fn a_fenced_writer_classifies_as_blocked_not_retryable() {
        let fence = tracedecay_store::StoreWriterFencedV1 {
            requested: tracedecay_store::StoreAuthorityEpochV1::new(2).unwrap(),
            current: tracedecay_store::StoreAuthorityEpochV1::new(3).unwrap(),
        };
        let error = ProjectionStoreError::Storage {
            operation: "dispatch observation projection runtime operation",
            source: Box::new(ObservationStoreError::Storage {
                operation: "submit anchored observation",
                source: Box::new(fence),
            }),
        };

        let outcome = projection_error_outcome(&error);

        assert_eq!(outcome.reason_code, Some("projection_store_writer_fenced"));
        assert!(!outcome.retryable, "a fenced writer must not be retried");
        assert_eq!(outcome.status, HostAdmissionStatus::Unavailable);
    }
}

fn host_scope(scope: &ObservationScopeV1) -> HostAdmissionScope {
    match scope {
        ObservationScopeV1::Profile => HostAdmissionScope::Profile,
        ObservationScopeV1::Project { .. } => HostAdmissionScope::Project,
    }
}

fn admits_direct_host_call(provider: &str) -> bool {
    SessionProvider::parse(provider).is_some_and(SessionProvider::supports_host_admission)
}

/// Observation-store access admits every session provider: canonical capture
/// from provider ingestion includes providers with no direct host surface.
fn admits_provider_capture(provider: &str) -> bool {
    SessionProvider::parse(provider).is_some()
}

fn classify_capture(outcome: CaptureObservationOutcome) -> HostAdmissionOutcome {
    match outcome {
        CaptureObservationOutcome::AcceptedForReplay { outcome, .. }
            if matches!(*outcome, ObservationPersistOutcome::ExactDuplicate(_)) =>
        {
            admission_outcome(
                HostAdmissionStatus::ExactDuplicate,
                false,
                Some("external_source_projection_pending"),
            )
        }
        CaptureObservationOutcome::AcceptedForReplay { .. } => external_source_projection_pending(),
        CaptureObservationOutcome::Persisted { outcome, .. } => match *outcome {
            ObservationPersistOutcome::Committed(_) => {
                admission_outcome(HostAdmissionStatus::Committed, false, None)
            }
            ObservationPersistOutcome::ExactDuplicate(_) => {
                admission_outcome(HostAdmissionStatus::ExactDuplicate, false, None)
            }
            ObservationPersistOutcome::CoveredDuplicate(_) => admission_outcome(
                HostAdmissionStatus::Committed,
                false,
                Some("duplicate_coverage_committed"),
            ),
        },
        CaptureObservationOutcome::Rejected { .. } => admission_outcome(
            HostAdmissionStatus::Degraded,
            false,
            Some("sanitizer_rejected"),
        ),
        CaptureObservationOutcome::Quarantined { .. } => admission_outcome(
            HostAdmissionStatus::Degraded,
            false,
            Some("sanitizer_quarantined"),
        ),
    }
}

fn classify_external_source_error(
    error: tracedecay_session_memory::external_source_store::RuntimeExternalSourceErrorV1,
) -> HostAdmissionOutcome {
    tracing::warn!(%error, "registered external-source commit failed");
    match error {
        tracedecay_session_memory::external_source_store::RuntimeExternalSourceErrorV1::Dispatch { .. }
        | tracedecay_session_memory::external_source_store::RuntimeExternalSourceErrorV1::ReadUnavailable { .. } => {
            HostAdmissionOutcome::retained_unavailable("external_source_runtime_unavailable")
        }
        tracedecay_session_memory::external_source_store::RuntimeExternalSourceErrorV1::SubmitRejected { .. } => {
            HostAdmissionOutcome::retained_unavailable("external_source_runtime_rejected")
        }
        _ => HostAdmissionOutcome::retained_unavailable("external_source_commit_failed"),
    }
}

/// Records where each file-byte record sits in its source's current layout,
/// before capture, so a rewrite can tell the records it offered again from
/// the ones it dropped. An identity the contract refuses names no record; its
/// capture reports the refusal.
async fn record_source_presence(
    database: &RegisteredGlobalDb,
    requests: &[CaptureObservationRequest],
) -> Result<(), HostAdmissionOutcome> {
    let mut by_source: Vec<(&ObservationSourceIdentityV1, &ObservationScopeV1, Vec<_>)> =
        Vec::new();
    for request in requests {
        let identity = request.identity();
        if identity.ordering_domain() != ObservationOrderingDomainV1::FileBytes {
            continue;
        }
        let Ok(observation_id) = CanonicalObservationIdV1::derive(identity) else {
            continue;
        };
        let presence = ObservationSourcePresenceV1 {
            observation_id,
            generation: identity.generation(),
            start_offset: identity.position().start(),
        };
        match by_source
            .iter_mut()
            .find(|(source, scope, _)| *source == identity.source() && *scope == identity.scope())
        {
            Some((_, _, records)) => records.push(presence),
            None => by_source.push((identity.source(), identity.scope(), vec![presence])),
        }
    }
    for (source, scope, records) in by_source {
        database
            .record_observation_source_presence(source, scope, &records)
            .await
            .map_err(|error| projection_error_outcome(&error))?;
    }
    Ok(())
}

async fn project_captured_outcomes(
    database: &RegisteredGlobalDb,
    repository_provenance: Option<&RepositoryProvenanceAdmissionContext>,
    outcomes: Vec<CaptureObservationOutcome>,
) -> Result<Vec<CaptureObservationOutcome>, HostAdmissionOutcome> {
    let mut receipts = Vec::new();
    let mut persisted_slots = Vec::new();
    for (slot, outcome) in outcomes.iter().enumerate() {
        // A covered duplicate writes no row: its retained observation was
        // projected under its original receipt, and only the cursor moved.
        if let CaptureObservationOutcome::Persisted {
            outcome: persisted, ..
        } = outcome
            && !matches!(
                persisted.as_ref(),
                ObservationPersistOutcome::CoveredDuplicate(_)
            )
        {
            persisted_slots.push(slot);
            receipts.push(persisted.receipt().clone());
        }
    }
    if receipts.is_empty() {
        return Ok(outcomes);
    }
    let projections =
        tracedecay_session_memory::external_source_store::RuntimeExternalSourceStore::new(
            database.runtime_client(),
        )
        .capture_host_observations(&receipts)
        .await
        .map_err(classify_external_source_error)?;
    if projections.len() != persisted_slots.len() {
        return Err(HostAdmissionOutcome::retained_unavailable(
            "external_source_commit_failed",
        ));
    }
    publish_canonical_git_evidence(database, repository_provenance, &outcomes).await?;
    let mut next = persisted_slots.into_iter().zip(projections);
    let mut pending = next.next();
    let mut projected = Vec::with_capacity(outcomes.len());
    for (slot, outcome) in outcomes.into_iter().enumerate() {
        if let Some((projected_slot, projection)) = pending.take() {
            if projected_slot == slot {
                if let tracedecay_session_memory::external_source_store::RuntimeSourceCaptureOutcomeV1::ProjectionPending(
                    receipt,
                ) = projection
                {
                    projected.push(accepted_for_external_source_replay(outcome, receipt)?);
                } else {
                    projected.push(outcome);
                }
                pending = next.next();
                continue;
            }
            pending = Some((projected_slot, projection));
        }
        projected.push(outcome);
    }
    Ok(projected)
}

async fn publish_canonical_git_evidence(
    database: &RegisteredGlobalDb,
    repository_provenance: Option<&RepositoryProvenanceAdmissionContext>,
    outcomes: &[CaptureObservationOutcome],
) -> Result<(), HostAdmissionOutcome> {
    let Some(repository_provenance) = repository_provenance else {
        return Ok(());
    };
    let mut batch = GitEvidenceBatch {
        merge_gap_secs: DEFAULT_SPAN_MERGE_GAP_SECS,
        ..GitEvidenceBatch::default()
    };
    let mut worktrees = AdmittedWorktrees::new(repository_provenance.admitted_project_root());
    for outcome in outcomes {
        let CaptureObservationOutcome::Persisted {
            sanitized_record, ..
        } = outcome
        else {
            continue;
        };
        let (commit_records, span_observations) =
            canonical_observation_git_evidence(sanitized_record.payload(), &mut worktrees)
                .map_err(classify_git_evidence_error)?;
        batch.commits.extend(commit_records);
        batch.observations.extend(span_observations);
    }
    if batch.commits.is_empty() && batch.observations.is_empty() {
        return Ok(());
    }
    let transaction = database.begin_write_transaction().await.map_err(|error| {
        tracing::warn!(%error, "canonical Git evidence transaction failed");
        HostAdmissionOutcome::retained_unavailable("git_evidence_write_unavailable")
    })?;
    let mut writer = GitEvidenceWriter::open(&transaction)
        .await
        .map_err(classify_git_evidence_error)?;
    writer
        .apply(batch)
        .await
        .map_err(classify_git_evidence_error)?;
    writer.finish().await.map_err(classify_git_evidence_error)?;
    transaction.commit().await.map_err(|error| {
        tracing::warn!(%error, "canonical Git evidence commit failed");
        HostAdmissionOutcome::retained_unavailable("git_evidence_write_unavailable")
    })?;
    Ok(())
}

fn classify_git_evidence_error(
    error: tracedecay_sessions::runtime::git_correlation::GitCorrelationError,
) -> HostAdmissionOutcome {
    tracing::warn!(%error, "canonical Git evidence write failed");
    let mut outcome = HostAdmissionOutcome::retained_unavailable("git_evidence_write_unavailable");
    outcome.cause = Some(error.to_string());
    outcome
}

fn accepted_for_external_source_replay(
    outcome: CaptureObservationOutcome,
    receipt: tracedecay_store::SourceCommitReceiptSummaryV1,
) -> Result<CaptureObservationOutcome, HostAdmissionOutcome> {
    let CaptureObservationOutcome::Persisted {
        outcome,
        projection_status,
        sanitized_record,
        findings,
    } = outcome
    else {
        return Err(HostAdmissionOutcome::retained_unavailable(
            "external_source_projection_receipt_mismatch",
        ));
    };
    let durable_observation_id = outcome.receipt().observation().observation_id().clone();
    let retry_handle = ExternalSourceProjectionRetryHandleV1::new(
        receipt.binding().clone(),
        receipt.receipt_digest().clone(),
    );
    Ok(CaptureObservationOutcome::AcceptedForReplay {
        durable_observation_id,
        projection_state: ExternalSourceProjectionStateV1::Pending,
        retry_handle,
        outcome,
        projection_status,
        sanitized_record,
        findings,
    })
}

fn classify_store_error(error: &ObservationStoreError) -> HostAdmissionOutcome {
    let reason_code = match error {
        ObservationStoreError::ObservationCollision { .. } => {
            return HostAdmissionOutcome::deterministic_content_refusal_with_cause(
                "observation_identity_collision",
                error,
            );
        }
        ObservationStoreError::SanitizationReceiptCollision => {
            return HostAdmissionOutcome::deterministic_content_refusal(
                "observation_sanitization_receipt_collision",
            );
        }
        ObservationStoreError::RetrievalAnchorAliasCollision { .. } => {
            return HostAdmissionOutcome::deterministic_content_refusal(
                "observation_retrieval_anchor_alias_collision",
            );
        }
        ObservationStoreError::CursorConflict { .. }
        | ObservationStoreError::ReaderSaturated { .. }
        | ObservationStoreError::WriterSaturated { .. }
        | ObservationStoreError::Storage { .. } => {
            unreachable!("retryable store failures are classified before static reason mapping")
        }
        ObservationStoreError::CursorObservationMismatch => "observation_cursor_mismatch",
        ObservationStoreError::CursorCoverageMismatch => "observation_cursor_coverage_mismatch",
        ObservationStoreError::CursorAdvanceCollision => "observation_cursor_advance_collision",
        ObservationStoreError::CursorAdvanceLedgerDisagreement { .. } => {
            "observation_cursor_advance_ledger_disagreement"
        }
        ObservationStoreError::CursorSanitizationReceiptMismatch => {
            "observation_cursor_sanitization_receipt_mismatch"
        }
        ObservationStoreError::RetrievalAnchorObservationMismatch => {
            "observation_retrieval_anchor_observation_mismatch"
        }
        ObservationStoreError::RetrievalAnchorOwnerMismatch => {
            "observation_retrieval_anchor_owner_mismatch"
        }
        ObservationStoreError::RetrievalAnchorSourceGenerationMismatch => {
            "observation_retrieval_anchor_source_generation_mismatch"
        }
        ObservationStoreError::RetrievalAnchorSourceLineageMismatch => {
            "observation_retrieval_anchor_source_lineage_mismatch"
        }
        ObservationStoreError::RetrievalAnchorProjectionGenerationMismatch => {
            "observation_retrieval_anchor_projection_generation_mismatch"
        }
        ObservationStoreError::RetrievalAnchorCollision => "observation_retrieval_anchor_collision",
        ObservationStoreError::RetrievalAnchorContract(_) => {
            "observation_retrieval_anchor_contract_invalid"
        }
        ObservationStoreError::RepositoryProvenanceAvailabilityMismatch => {
            "observation_repository_provenance_availability_mismatch"
        }
        ObservationStoreError::RepositoryProvenanceBindingMismatch => {
            "observation_repository_provenance_binding_mismatch"
        }
        ObservationStoreError::RepositoryProvenanceContract(_) => {
            "observation_repository_provenance_contract_invalid"
        }
        ObservationStoreError::InvalidReplayLimit { .. } => "observation_replay_limit_invalid",
        ObservationStoreError::Contract(_) => "observation_store_contract_invalid",
        _ => "observation_store_failed",
    };
    admission_outcome(HostAdmissionStatus::Degraded, false, Some(reason_code))
}

fn classify_error(error: &ObservationApplicationError) -> HostAdmissionOutcome {
    match error {
        ObservationApplicationError::Cancelled => admission_outcome(
            HostAdmissionStatus::Backpressured,
            true,
            Some("admission_cancelled"),
        ),
        // A worker that stopped before finishing left the batch unapplied
        // without saying anything about the observations themselves, so this
        // is an availability failure the caller re-drives once a worker is
        // back, not a rejection of the payload.
        ObservationApplicationError::PreparationWorkerStopped => admission_outcome(
            HostAdmissionStatus::Unavailable,
            true,
            Some("batch_worker_stopped"),
        ),
        ObservationApplicationError::BatchContainsNonDurable => {
            HostAdmissionOutcome::deterministic_content_refusal("privacy_boundary_failed")
        }
        ObservationApplicationError::Store(ObservationStoreError::CursorConflict { .. }) => {
            admission_outcome(
                HostAdmissionStatus::Backpressured,
                true,
                Some("cursor_conflict"),
            )
        }
        ObservationApplicationError::Store(ObservationStoreError::ReaderSaturated { .. }) => {
            HostAdmissionOutcome::retained_backpressured("reader_pool_saturated")
        }
        ObservationApplicationError::Store(ObservationStoreError::WriterSaturated { .. }) => {
            HostAdmissionOutcome::retained_backpressured("writer_lane_saturated")
        }
        // The store fenced this lease: its authority epoch is behind the one
        // the store holds, so re-driving the same batch through it can never
        // commit. The owner must reopen the store, not retry.
        ObservationApplicationError::Store(ObservationStoreError::Storage {
            operation,
            source,
        }) if tracedecay_store::error_chain_writer_fence(source.as_ref()).is_some() => {
            tracing::warn!(
                operation,
                error = %source,
                reason_code = "authority_writer_fenced",
                "observation store fenced this writer; its lease must be reopened"
            );
            let mut outcome = HostAdmissionOutcome::terminal_unavailable("authority_writer_fenced");
            outcome.cause = Some(format!("{operation}: {source}"));
            outcome
        }
        ObservationApplicationError::Store(ObservationStoreError::Storage {
            operation,
            source,
        }) => {
            tracing::warn!(
                operation,
                error = %source,
                reason_code = "authority_write_failed",
                "observation store storage failure classified as authority_write_failed"
            );
            let mut outcome = admission_outcome(
                HostAdmissionStatus::Unavailable,
                true,
                Some("authority_write_failed"),
            );
            outcome.cause = Some(format!("{operation}: {source}"));
            outcome
        }
        ObservationApplicationError::Contract(_) => {
            HostAdmissionOutcome::deterministic_content_refusal("invalid_observation_contract")
        }
        ObservationApplicationError::Privacy(
            PrivacySanitizerError::InvalidPolicy | PrivacySanitizerError::DetectorUnavailable,
        ) => admission_outcome(
            HostAdmissionStatus::Unavailable,
            true,
            Some("privacy_authority_unavailable"),
        ),
        ObservationApplicationError::Privacy(error) => {
            HostAdmissionOutcome::deterministic_content_refusal_with_cause(
                "privacy_boundary_failed",
                error,
            )
        }
        ObservationApplicationError::Store(error) => classify_store_error(error),
    }
}

#[cfg(test)]
#[path = "broker_group_commit_test.rs"]
mod broker_group_commit_test;
#[cfg(test)]
#[path = "host_admission_batch_test.rs"]
mod host_admission_batch_test;
#[cfg(test)]
#[path = "host_admission_test.rs"]
mod host_admission_test;

#[cfg(test)]
mod replay_cancellation_tests;

#[cfg(test)]
mod registered_authority_tests;
