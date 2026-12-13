use std::fmt;

use tracedecay_runtime_core::erase_send;

use sha2::{Digest, Sha256};
use tracedecay_contracts::RequestContext;
use tracedecay_domain::canonical_text::encode_tagged_lowercase_hex;
use tracedecay_domain::{
    RetrievalGrainV1, SessionId, SessionRefreshKeyV1, SessionRefreshOperationIdV1,
    SessionRefreshSourceTargetV1, SessionSourceCoverageReceiptV1, SessionSourceCoverageV1,
    SessionSourceFrontierV1, SessionSourceIdV1, SessionTemporalCoverageRequestV1,
    TemporalCoverageCountsV1, TemporalModeV1, UtcMicros,
};
use tracedecay_store::{
    SessionRefreshBeginOrJoinRequestV1, SessionRefreshCancellationRequestV1,
    SessionRefreshDispositionV1, SessionRefreshFrontierV1, SessionRefreshProgressRequestV1,
    SessionRefreshProgressV1, SessionRefreshReceiptRequestV1, SessionRefreshReceiptV1,
    SessionRefreshStore, SessionRefreshTerminalStateV1, SessionStoreError,
};

use crate::context::{
    RequestInterruption, ResolvedSessionIdentity, SessionOwner, application_request_interruption,
    run_application_request_interruptible,
};
use crate::session::types::{
    SessionAccess, SessionAuthorizationError, SessionAuthorizationGrant, SessionRequestBinding,
    SessionRetrievalScope, SessionScopeAuthorizationRequest, SessionScopeAuthorizer,
};

const MAX_VERSION_LEN: usize = 128;
const MAX_SOURCE_SCOPE_LEN: usize = 512;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRefreshConfiguration {
    projector_version: String,
    config_version: String,
}

impl SessionRefreshConfiguration {
    pub fn new(
        projector_version: impl Into<String>,
        config_version: impl Into<String>,
    ) -> Result<Self, SessionRefreshRequestError> {
        let projector_version = projector_version.into();
        let config_version = config_version.into();
        validate_component(
            &projector_version,
            MAX_VERSION_LEN,
            SessionRefreshRequestError::InvalidProjectorVersion,
        )?;
        validate_component(
            &config_version,
            MAX_VERSION_LEN,
            SessionRefreshRequestError::InvalidConfigVersion,
        )?;
        Ok(Self {
            projector_version,
            config_version,
        })
    }

    pub fn projector_version(&self) -> &str {
        &self.projector_version
    }

    pub fn config_version(&self) -> &str {
        &self.config_version
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRefreshTarget {
    session_id: SessionId,
    source_scope: Option<String>,
    temporal_mode: TemporalModeV1,
    grain: RetrievalGrainV1,
    frozen_frontier: SessionRefreshFrontierV1,
}

impl SessionRefreshTarget {
    pub fn new(
        session_id: SessionId,
        source_scope: Option<String>,
        temporal_mode: TemporalModeV1,
        grain: RetrievalGrainV1,
        frozen_frontier: SessionRefreshFrontierV1,
    ) -> Result<Self, SessionRefreshRequestError> {
        if let Some(source_scope) = source_scope.as_deref() {
            validate_component(
                source_scope,
                MAX_SOURCE_SCOPE_LEN,
                SessionRefreshRequestError::InvalidSourceScope,
            )?;
        }
        Ok(Self {
            session_id,
            source_scope,
            temporal_mode,
            grain,
            frozen_frontier,
        })
    }

    pub fn session_id(&self) -> &SessionId {
        &self.session_id
    }

    pub fn source_scope(&self) -> Option<&str> {
        self.source_scope.as_deref()
    }

    pub const fn temporal_mode(&self) -> TemporalModeV1 {
        self.temporal_mode
    }

    pub const fn grain(&self) -> RetrievalGrainV1 {
        self.grain
    }

    pub const fn frozen_frontier(&self) -> SessionRefreshFrontierV1 {
        self.frozen_frontier
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct SessionRefreshDigest([u8; 32]);

impl SessionRefreshDigest {
    pub const fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRefreshHandle {
    operation_id: SessionRefreshOperationIdV1,
    target: SessionRefreshTarget,
    accepted_at: UtcMicros,
    caller_idempotency_digest: SessionRefreshDigest,
    join_digest: SessionRefreshDigest,
}

impl SessionRefreshHandle {
    pub fn operation_id(&self) -> &SessionRefreshOperationIdV1 {
        &self.operation_id
    }

    pub fn target(&self) -> &SessionRefreshTarget {
        &self.target
    }

    pub const fn accepted_at(&self) -> UtcMicros {
        self.accepted_at
    }

    pub const fn caller_idempotency_digest(&self) -> SessionRefreshDigest {
        self.caller_idempotency_digest
    }

    pub const fn join_digest(&self) -> SessionRefreshDigest {
        self.join_digest
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SessionRefreshOutcome {
    Started(SessionRefreshHandle),
    StartedReconciliationRequired(SessionRefreshHandle),
    Joined(SessionRefreshHandle),
    JoinedReconciliationRequired(SessionRefreshHandle),
    Busy,
    Running(Option<SessionRefreshProgressV1>),
    Complete(SessionRefreshReceiptV1),
    Failed(SessionRefreshReceiptV1),
    Cancelled(SessionRefreshReceiptV1),
    CancelledReconciliationRequired(SessionRefreshReceiptV1),
    Denied,
    WrongScope,
    Stale,
    /// The requested window (observed through `requested`, committed
    /// through `committed`) no longer contains the committed projection
    /// frontier `active`; the caller rebuilds the request from `active`.
    StaleFrontier {
        requested: u64,
        committed: u64,
        active: u64,
    },
    NotFound,
    Aborted,
    DeadlineExceeded,
    Unavailable(SessionRefreshUnavailable),
}

/// Why the refresh authority could not answer, carried to the caller instead
/// of a bare "unavailable".
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SessionRefreshUnavailable {
    /// The session-temporal store failed the operation; `detail` is its error.
    Store { detail: String },
    /// The target cannot form a canonical refresh key.
    RefreshKey,
    /// The store answered for a different session or frontier.
    ReceiptMismatch,
    /// Scope authorization could not produce a grant.
    Authorization(SessionAuthorizationError),
    /// The daemon's refresh configuration is invalid.
    Configuration(SessionRefreshRequestError),
}

impl SessionRefreshUnavailable {
    fn store(error: &SessionStoreError) -> Self {
        Self::Store {
            detail: error.to_string(),
        }
    }
}

impl fmt::Display for SessionRefreshUnavailable {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Store { detail } => write!(formatter, "session refresh store failed: {detail}"),
            Self::RefreshKey => {
                formatter.write_str("the refresh target cannot form a canonical refresh key")
            }
            Self::ReceiptMismatch => formatter
                .write_str("the refresh store answered for a different session or frontier"),
            Self::Authorization(error) => write!(formatter, "{error}"),
            Self::Configuration(error) => write!(formatter, "{error}"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SessionRefreshSchedulerError;

impl fmt::Display for SessionRefreshSchedulerError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("session refresh scheduler unavailable")
    }
}

impl std::error::Error for SessionRefreshSchedulerError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionRefreshRequestError {
    InvalidProjectorVersion,
    InvalidConfigVersion,
    InvalidSourceScope,
}

impl fmt::Display for SessionRefreshRequestError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidProjectorVersion => "invalid session refresh projector version",
            Self::InvalidConfigVersion => "invalid session refresh config version",
            Self::InvalidSourceScope => "invalid session refresh source scope",
        })
    }
}

impl std::error::Error for SessionRefreshRequestError {}

pub struct SessionRefreshService<A, S, W> {
    authorizer: A,
    store: S,
    scheduler: W,
    configuration: SessionRefreshConfiguration,
}

impl<A, S, W> SessionRefreshService<A, S, W> {
    pub fn new(
        authorizer: A,
        store: S,
        scheduler: W,
        configuration: SessionRefreshConfiguration,
    ) -> Self {
        Self {
            authorizer,
            store,
            scheduler,
            configuration,
        }
    }
}

impl<A, S, W> SessionRefreshService<A, S, W>
where
    A: SessionScopeAuthorizer,
    S: SessionRefreshStore,
    W: Fn() -> Result<(), SessionRefreshSchedulerError>,
{
    #[tracing::instrument(name = "usecases.session.refresh.begin", level = "trace", skip_all)]
    pub async fn begin_or_join(
        &self,
        context: &RequestContext,
        binding: &SessionRequestBinding,
        target: SessionRefreshTarget,
    ) -> SessionRefreshOutcome {
        if let Some(outcome) = request_interruption(context, binding) {
            return outcome;
        }
        let grant = match authorize(&self.authorizer, context, binding, &target) {
            Ok(grant) => grant,
            Err(outcome) => return *outcome,
        };
        let digests = refresh_digests(context, binding, &target, &grant, &self.configuration);
        let Ok(source_id) = SessionSourceIdV1::new(format!(
            "{}:{}",
            target.session_id().as_str(),
            target.source_scope().unwrap_or("all")
        )) else {
            return SessionRefreshOutcome::Unavailable(SessionRefreshUnavailable::RefreshKey);
        };
        let Ok(refresh_key) = SessionRefreshKeyV1::new(
            grant.scope().identity().root_id().as_str(),
            target.session_id().clone(),
            vec![match SessionRefreshSourceTargetV1::new(
                source_id,
                SessionSourceFrontierV1::new(target.frozen_frontier().observed_through()),
                SessionSourceFrontierV1::new(target.frozen_frontier().observed_through()),
            ) {
                Ok(source) => source,
                Err(_) => {
                    return SessionRefreshOutcome::Unavailable(
                        SessionRefreshUnavailable::RefreshKey,
                    );
                }
            }],
            self.configuration.projector_version(),
            encode_tagged_lowercase_hex("sha256:", digests.projection.as_bytes()),
        ) else {
            return SessionRefreshOutcome::Unavailable(SessionRefreshUnavailable::RefreshKey);
        };
        let request = SessionRefreshBeginOrJoinRequestV1::new(
            target.session_id().clone(),
            target.frozen_frontier(),
        )
        .with_refresh_key(refresh_key)
        .with_coverage_request(SessionTemporalCoverageRequestV1::new(
            target.temporal_mode(),
        ));
        let joined = erase_send!(
            self.store.begin_or_join_session_refresh(request),
            tracedecay_store::SessionStoreResult<
                tracedecay_store::SessionRefreshBeginOrJoinReceiptV1,
            >
        );
        let receipt = match await_with_request_controls(context, binding, joined).await {
            Ok(Ok(receipt)) => receipt,
            Ok(Err(SessionStoreError::IdempotencyConflict { .. })) => {
                return SessionRefreshOutcome::Busy;
            }
            Ok(Err(SessionStoreError::StaleRefreshFrontier {
                observed_through,
                committed_through,
                active_projection_frontier,
            })) => {
                return SessionRefreshOutcome::StaleFrontier {
                    requested: observed_through,
                    committed: committed_through,
                    active: active_projection_frontier,
                };
            }
            Ok(Err(error)) => {
                return SessionRefreshOutcome::Unavailable(SessionRefreshUnavailable::store(
                    &error,
                ));
            }
            Err(outcome) => return *outcome,
        };
        // The store begins the window at the committed projection frontier,
        // which may have advanced past the caller's view but never past the
        // requested target; the handle binds the window that began.
        let effective = receipt.target_frontier();
        let requested = target.frozen_frontier();
        if receipt.session_id() != target.session_id()
            || effective.observed_through() != requested.observed_through()
            || effective.committed_through() < requested.committed_through()
        {
            return SessionRefreshOutcome::Unavailable(SessionRefreshUnavailable::ReceiptMismatch);
        }
        let target = SessionRefreshTarget {
            frozen_frontier: effective,
            ..target
        };
        let digests = refresh_digests(context, binding, &target, &grant, &self.configuration);
        let handle = SessionRefreshHandle {
            operation_id: receipt.operation_id().clone(),
            target,
            accepted_at: receipt.accepted_at(),
            caller_idempotency_digest: digests.caller,
            join_digest: digests.join,
        };

        // The durable operation is authoritative once the store call returns.
        // Delivery failure must preserve that commit and require reconciliation
        // through the persisted recovery row rather than report plain acceptance.
        match (receipt.disposition(), (self.scheduler)()) {
            (SessionRefreshDispositionV1::Started, Ok(())) => {
                SessionRefreshOutcome::Started(handle)
            }
            (SessionRefreshDispositionV1::Started, Err(_)) => {
                SessionRefreshOutcome::StartedReconciliationRequired(handle)
            }
            (SessionRefreshDispositionV1::Joined, Ok(())) => SessionRefreshOutcome::Joined(handle),
            (SessionRefreshDispositionV1::Joined, Err(_)) => {
                SessionRefreshOutcome::JoinedReconciliationRequired(handle)
            }
        }
    }

    #[tracing::instrument(name = "usecases.session.refresh.status", level = "trace", skip_all)]
    pub async fn status(
        &self,
        context: &RequestContext,
        binding: &SessionRequestBinding,
        handle: &SessionRefreshHandle,
    ) -> SessionRefreshOutcome {
        if let Some(outcome) = request_interruption(context, binding) {
            return outcome;
        }
        if let Err(outcome) = self.authorize_handle(context, binding, handle) {
            return *outcome;
        }
        let query = erase_send!(
            self.store
                .session_refresh_progress(SessionRefreshProgressRequestV1::new(
                    handle.operation_id.clone(),
                    handle.target.session_id.clone(),
                )),
            tracedecay_store::SessionStoreResult<Option<SessionRefreshProgressV1>>
        );
        let progress = match await_with_request_controls(context, binding, query).await {
            Ok(Ok(progress)) => progress,
            Ok(Err(error)) => {
                return SessionRefreshOutcome::Unavailable(SessionRefreshUnavailable::store(
                    &error,
                ));
            }
            Err(outcome) => return *outcome,
        }
        .map(|progress| {
            let source_coverage = progress.source_coverage().and_then(|coverage| {
                source_coverage_for_target(Some(coverage), &handle.target, progress.frontier())
            });
            match source_coverage {
                Some(coverage) => progress.with_source_coverage(coverage),
                None => progress,
            }
        });
        match self.read_receipt(context, binding, handle).await {
            Ok(Some(receipt)) => return terminal_outcome(receipt),
            Ok(None) => {}
            Err(outcome) => return *outcome,
        }
        SessionRefreshOutcome::Running(progress)
    }

    #[tracing::instrument(name = "usecases.session.refresh.cancel", level = "trace", skip_all)]
    pub async fn cancel(
        &self,
        context: &RequestContext,
        binding: &SessionRequestBinding,
        handle: &SessionRefreshHandle,
    ) -> SessionRefreshOutcome {
        if let Some(outcome) = request_interruption(context, binding) {
            return outcome;
        }
        if let Err(outcome) = self.authorize_handle(context, binding, handle) {
            return *outcome;
        }
        // The receipt read and the cancel write are separate store calls. The
        // worker can commit a terminal receipt, or a newer progress row, in
        // that gap. A terminal receipt is the answer; a newer progress row is
        // retried. The same progress snapshot conflicting again is a real
        // refusal, so status reports it instead of spinning.
        let mut attempted_progress = None;
        loop {
            if let Some(outcome) = request_interruption(context, binding) {
                return outcome;
            }
            let query = erase_send!(
                self.store
                    .session_refresh_progress(SessionRefreshProgressRequestV1::new(
                        handle.operation_id.clone(),
                        handle.target.session_id.clone(),
                    )),
                tracedecay_store::SessionStoreResult<Option<SessionRefreshProgressV1>>
            );
            let progress = match await_with_request_controls(context, binding, query).await {
                Ok(Ok(progress)) => progress,
                Ok(Err(error)) => {
                    return SessionRefreshOutcome::Unavailable(SessionRefreshUnavailable::store(
                        &error,
                    ));
                }
                Err(outcome) => return *outcome,
            };
            match self.read_receipt(context, binding, handle).await {
                Ok(Some(receipt)) => return terminal_outcome(receipt),
                Ok(None) => {}
                Err(outcome) => return *outcome,
            }
            if attempted_progress.as_ref() == Some(&progress) {
                return self.status(context, binding, handle).await;
            }
            attempted_progress = Some(progress.clone());
            let request = cancellation_request(handle, progress.as_ref());
            let cancelled = erase_send!(
                self.store.cancel_session_refresh(request),
                tracedecay_store::SessionStoreResult<SessionRefreshReceiptV1>
            );
            match await_with_request_controls(context, binding, cancelled).await {
                Ok(Ok(receipt)) => {
                    return if (self.scheduler)().is_err() {
                        SessionRefreshOutcome::CancelledReconciliationRequired(receipt)
                    } else {
                        terminal_outcome(receipt)
                    };
                }
                Ok(Err(error)) if refresh_cancel_lost_the_race(&error) => continue,
                Ok(Err(error)) => {
                    return SessionRefreshOutcome::Unavailable(SessionRefreshUnavailable::store(
                        &error,
                    ));
                }
                Err(outcome) => return *outcome,
            }
        }
    }

    fn authorize_handle(
        &self,
        context: &RequestContext,
        binding: &SessionRequestBinding,
        handle: &SessionRefreshHandle,
    ) -> Result<(), Box<SessionRefreshOutcome>> {
        let grant = authorize(&self.authorizer, context, binding, &handle.target)?;
        let digests = refresh_digests(
            context,
            binding,
            &handle.target,
            &grant,
            &self.configuration,
        );
        if digests.join != handle.join_digest || digests.caller != handle.caller_idempotency_digest
        {
            return Err(Box::new(SessionRefreshOutcome::WrongScope));
        }
        Ok(())
    }

    async fn read_receipt(
        &self,
        context: &RequestContext,
        binding: &SessionRequestBinding,
        handle: &SessionRefreshHandle,
    ) -> Result<Option<SessionRefreshReceiptV1>, Box<SessionRefreshOutcome>> {
        let query = erase_send!(
            self.store
                .session_refresh_receipt(SessionRefreshReceiptRequestV1::new(
                    handle.operation_id.clone(),
                    handle.target.session_id.clone(),
                )),
            tracedecay_store::SessionStoreResult<Option<SessionRefreshReceiptV1>>
        );
        match await_with_request_controls(context, binding, query).await {
            Ok(Ok(receipt)) => Ok(receipt.map(|receipt| {
                let source_coverage = receipt.source_coverage().and_then(|coverage| {
                    source_coverage_for_target(Some(coverage), &handle.target, receipt.frontier())
                });
                match source_coverage {
                    Some(coverage) => receipt.with_source_coverage(coverage),
                    None => receipt,
                }
            })),
            Ok(Err(error)) => Err(Box::new(SessionRefreshOutcome::Unavailable(
                SessionRefreshUnavailable::store(&error),
            ))),
            Err(outcome) => Err(outcome),
        }
    }
}

#[derive(Clone, Copy)]
struct RefreshDigests {
    caller: SessionRefreshDigest,
    join: SessionRefreshDigest,
    projection: SessionRefreshDigest,
}

fn authorize<A>(
    authorizer: &A,
    context: &RequestContext,
    binding: &SessionRequestBinding,
    target: &SessionRefreshTarget,
) -> Result<SessionAuthorizationGrant, Box<SessionRefreshOutcome>>
where
    A: SessionScopeAuthorizer,
{
    let request = SessionScopeAuthorizationRequest::new(
        context.actor().clone(),
        binding.identity().clone(),
        SessionRetrievalScope::Session(target.session_id.clone()),
        target.source_scope.clone(),
        target.temporal_mode,
        target.grain,
        SessionAccess::Hydrate,
    )
    .map_err(|error| {
        Box::new(SessionRefreshOutcome::Unavailable(
            SessionRefreshUnavailable::Authorization(error),
        ))
    })?;
    let grant = authorizer
        .authorize(context, binding, &request)
        .map_err(|error| Box::new(map_authorization_error(error)))?;
    grant
        .validate(context, binding, &request)
        .map_err(|error| Box::new(map_authorization_error(error)))?;
    Ok(grant)
}

fn map_authorization_error(error: SessionAuthorizationError) -> SessionRefreshOutcome {
    match error {
        SessionAuthorizationError::Denied | SessionAuthorizationError::WrongContext => {
            SessionRefreshOutcome::Denied
        }
        SessionAuthorizationError::WrongScope
        | SessionAuthorizationError::WrongTarget
        | SessionAuthorizationError::WrongAccess
        | SessionAuthorizationError::UnresolvedGitRoute
        | SessionAuthorizationError::UnresolvedApplicationScope => {
            SessionRefreshOutcome::WrongScope
        }
        SessionAuthorizationError::Unavailable
        | SessionAuthorizationError::InvalidGrantId
        | SessionAuthorizationError::InvalidProviderScope
        | SessionAuthorizationError::ZeroRevision => {
            SessionRefreshOutcome::Unavailable(SessionRefreshUnavailable::Authorization(error))
        }
    }
}

fn terminal_outcome(receipt: SessionRefreshReceiptV1) -> SessionRefreshOutcome {
    match receipt.state() {
        SessionRefreshTerminalStateV1::Complete => SessionRefreshOutcome::Complete(receipt),
        SessionRefreshTerminalStateV1::Failed => SessionRefreshOutcome::Failed(receipt),
        SessionRefreshTerminalStateV1::Cancelled => SessionRefreshOutcome::Cancelled(receipt),
    }
}

fn request_interruption(
    context: &RequestContext,
    binding: &SessionRequestBinding,
) -> Option<SessionRefreshOutcome> {
    match application_request_interruption(context, binding.cancellation()) {
        Some(RequestInterruption::Cancelled) => Some(SessionRefreshOutcome::Aborted),
        Some(RequestInterruption::DeadlineExceeded) => {
            Some(SessionRefreshOutcome::DeadlineExceeded)
        }
        None => None,
    }
}

async fn await_with_request_controls<T: Send>(
    context: &RequestContext,
    binding: &SessionRequestBinding,
    future: impl std::future::Future<Output = T> + Send,
) -> Result<T, Box<SessionRefreshOutcome>> {
    if let Some(outcome) = request_interruption(context, binding) {
        return Err(Box::new(outcome));
    }
    run_application_request_interruptible(context, binding.cancellation(), future, || {})
        .await
        .map_err(|interruption| {
            Box::new(match interruption {
                RequestInterruption::Cancelled => SessionRefreshOutcome::Aborted,
                RequestInterruption::DeadlineExceeded => SessionRefreshOutcome::DeadlineExceeded,
            })
        })
}

const fn empty_coverage() -> TemporalCoverageCountsV1 {
    TemporalCoverageCountsV1 {
        visible: 0,
        hidden: 0,
        unknown: 0,
        redacted: 0,
    }
}

fn cancellation_request(
    handle: &SessionRefreshHandle,
    progress: Option<&SessionRefreshProgressV1>,
) -> SessionRefreshCancellationRequestV1 {
    let (frontier, coverage) = progress.map_or_else(
        || (handle.target.frozen_frontier(), empty_coverage()),
        |progress| (progress.frontier(), *progress.coverage()),
    );
    let request = SessionRefreshCancellationRequestV1::new(
        handle.operation_id.clone(),
        handle.target.session_id.clone(),
        frontier,
        coverage,
    );
    match progress
        .and_then(SessionRefreshProgressV1::source_coverage)
        .cloned()
        .or_else(|| source_coverage_for_target(None, &handle.target, frontier))
    {
        Some(source_coverage) => request.with_source_coverage(source_coverage),
        None => request,
    }
}

/// The store refuses a cancel whose snapshot is no longer the running
/// operation: another terminal receipt won, or progress moved. Both are races
/// with the worker, not unavailable storage.
fn refresh_cancel_lost_the_race(error: &SessionStoreError) -> bool {
    matches!(
        error,
        SessionStoreError::InvalidRefreshState { .. }
            | SessionStoreError::InvalidStateTransition { .. }
            | SessionStoreError::ReceiptIdentityMismatch { .. }
            | SessionStoreError::IdempotencyConflict { .. }
    )
}

fn source_coverage_for_target(
    existing: Option<&SessionSourceCoverageReceiptV1>,
    target: &SessionRefreshTarget,
    frontier: SessionRefreshFrontierV1,
) -> Option<SessionSourceCoverageReceiptV1> {
    let request = SessionTemporalCoverageRequestV1::new(target.temporal_mode());
    if let Some(existing) = existing {
        let sources = existing
            .sources()
            .iter()
            .map(|source| {
                SessionSourceCoverageV1::new(
                    source.source_id().clone(),
                    source.observed_frontier(),
                    source.committed_frontier(),
                    source.target_watermark(),
                    request.clone(),
                    source.covered_intervals().to_vec(),
                    source.missing_intervals().to_vec(),
                    source.state(),
                    source.reason().clone(),
                )
            })
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        return SessionSourceCoverageReceiptV1::new(request, sources).ok();
    }
    let source = SessionSourceCoverageV1::from_frontiers(
        SessionSourceIdV1::new(format!(
            "{}:{}",
            target.session_id().as_str(),
            target.source_scope().unwrap_or("all")
        ))
        .ok()?,
        SessionSourceFrontierV1::new(frontier.observed_through()),
        SessionSourceFrontierV1::new(frontier.committed_through()),
        SessionSourceFrontierV1::new(target.frozen_frontier().observed_through()),
        request.clone(),
    )
    .ok()?;
    SessionSourceCoverageReceiptV1::new(request, vec![source]).ok()
}

fn refresh_digests(
    context: &RequestContext,
    binding: &SessionRequestBinding,
    target: &SessionRefreshTarget,
    grant: &SessionAuthorizationGrant,
    configuration: &SessionRefreshConfiguration,
) -> RefreshDigests {
    let mut projection = CanonicalDigest::new("session-refresh-projection.v1");
    digest_identity(&mut projection, binding.identity());
    projection.string("session", target.session_id.as_str());
    projection.optional_string("source", target.source_scope.as_deref());
    projection.u64(
        "source_frontier",
        target.frozen_frontier.committed_through(),
    );
    projection.u64("target_frontier", target.frozen_frontier.observed_through());
    projection.string("projector_version", configuration.projector_version());
    projection.string("config_version", configuration.config_version());
    projection.bytes("capability_digest", grant.capability_digest().as_bytes());
    projection.bytes("policy_digest", grant.policy_digest().as_bytes());
    projection.bytes(
        "configuration_digest",
        grant.configuration_digest().as_bytes(),
    );
    let projection = projection.finish();

    let mut join = CanonicalDigest::new("session-refresh-join.v1");
    digest_identity(&mut join, binding.identity());
    join.string("session", target.session_id.as_str());
    join.optional_string("source", target.source_scope.as_deref());
    join.string("temporal_mode", target.temporal_mode.as_str());
    if let TemporalModeV1::AsOf { cutoff } = target.temporal_mode {
        join.i64("temporal_cutoff", cutoff.0);
    }
    join.string("grain", target.grain.as_str());
    join.string("access", "hydrate");
    join.u64(
        "source_frontier",
        target.frozen_frontier.committed_through(),
    );
    join.u64("target_frontier", target.frozen_frontier.observed_through());
    join.string("projector_version", configuration.projector_version());
    join.string("config_version", configuration.config_version());
    join.bytes("capability_digest", grant.capability_digest().as_bytes());
    join.bytes("policy_digest", grant.policy_digest().as_bytes());
    join.bytes(
        "configuration_digest",
        grant.configuration_digest().as_bytes(),
    );
    let join = join.finish();

    let mut caller = CanonicalDigest::new("session-refresh-caller-idempotency.v1");
    caller.string("actor", context.actor().as_str());
    caller.bytes("join_digest", join.as_bytes());
    RefreshDigests {
        caller: caller.finish(),
        join,
        projection,
    }
}

fn digest_identity(digest: &mut CanonicalDigest, identity: &ResolvedSessionIdentity) {
    match identity.owner() {
        SessionOwner::Profile { profile_id } => {
            digest.string("owner", "profile");
            digest.string("profile_id", profile_id.as_str());
            digest.optional_string("project_id", None);
        }
        SessionOwner::Project {
            profile_id,
            project_id,
        } => {
            digest.string("owner", "project");
            digest.string("profile_id", profile_id.as_str());
            digest.optional_string("project_id", Some(project_id.as_str()));
        }
    }
    digest.string("store_id", identity.store_id().as_str());
    digest.string("root_id", identity.root_id().as_str());
    if let Some(route) = identity.git_route() {
        digest.string("git_route", "present");
        digest.string("repository_id", route.repository_id().as_str());
        digest.string("worktree_id", route.worktree_id().as_str());
        digest.string("branch_id", route.branch_id().as_str());
    } else {
        digest.string("git_route", "absent");
    }
}

struct CanonicalDigest(Sha256);

impl CanonicalDigest {
    fn new(domain: &str) -> Self {
        let mut digest = Self(Sha256::new());
        digest.string("domain", domain);
        digest
    }

    fn string(&mut self, label: &str, value: &str) {
        self.bytes(label, value.as_bytes());
    }

    fn optional_string(&mut self, label: &str, value: Option<&str>) {
        match value {
            Some(value) => {
                self.bytes(label, &[1]);
                self.bytes(label, value.as_bytes());
            }
            None => self.bytes(label, &[0]),
        }
    }

    fn u64(&mut self, label: &str, value: u64) {
        self.bytes(label, &value.to_be_bytes());
    }

    fn i64(&mut self, label: &str, value: i64) {
        self.bytes(label, &value.to_be_bytes());
    }

    fn bytes(&mut self, label: &str, value: &[u8]) {
        self.0.update((label.len() as u64).to_be_bytes());
        self.0.update(label.as_bytes());
        self.0.update((value.len() as u64).to_be_bytes());
        self.0.update(value);
    }

    fn finish(self) -> SessionRefreshDigest {
        SessionRefreshDigest(self.0.finalize().into())
    }
}

#[cfg(test)]
#[path = "refresh_cancel_tests.rs"]
mod refresh_cancel_tests;

fn validate_component(
    value: &str,
    max_len: usize,
    error: SessionRefreshRequestError,
) -> Result<(), SessionRefreshRequestError> {
    if value.is_empty()
        || value.len() > max_len
        || value.trim() != value
        || value.chars().any(char::is_control)
    {
        return Err(error);
    }
    Ok(())
}
