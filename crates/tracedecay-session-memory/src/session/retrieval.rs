use std::fmt;

use serde::Serialize;
use sha2::{Digest, Sha256};
use tracedecay_contracts::RequestContext;
use tracedecay_contracts::retrieval::{
    SessionRetrievalBudgetAccountingV1, SessionRetrievalBudgetStageV1,
};
use tracedecay_domain::canonical_text::{encode_lowercase_hex, encode_tagged_lowercase_hex};
use tracedecay_domain::{
    ContextOmissionReasonV1, CursorBindingMismatchV1, CursorBindingV1, CursorManifestLimitKindV1,
    DomainError, ManifestDigest, RetrievalAnchorId, RetrievalGrainV1, SessionId, TemporalModeV1,
    canonical_sha256,
};
use tracedecay_temporal_query::context::{ContextBudget, ContextError, VersionedTokenEstimator};
use tracedecay_temporal_query::cursor::CursorError;
use tracedecay_temporal_query::execution::TemporalPortError;
use tracedecay_temporal_query::execution::{ExecutionControl, ExecutionLimits};
use tracedecay_temporal_query::hydration::HydrationError;
use tracedecay_temporal_query::ranking::DiversityLimits;
use tracedecay_temporal_query::resolution::SummaryLineageRejection;
use tracedecay_temporal_query::snapshot::{
    TemporalAuthorizedRoot, TemporalCandidateFilterV1, TemporalRetrievalScope,
};
use tracedecay_temporal_query::{TemporalKernelError, TemporalKernelResult};

use crate::context::{
    PolicyDigest, RequestInterruption, ResolvedSessionIdentity, SessionOwner,
    application_observed_at, application_request_interruption,
    run_application_request_interruptible,
};
use crate::session::types::{
    SessionAccess, SessionAuthorizationError, SessionDataFreshness, SessionFreshnessPolicy,
    SessionRequestBinding, SessionRetrievalOutcome, SessionRetrievalScope,
    SessionRetrievalUnavailableCause, SessionScopeAuthorizationRequest, SessionScopeAuthorizer,
};
use tracedecay_session_temporal_store::execution::{
    AuthorizedTemporalExecutionRequest, SessionTemporalExecutionError,
    SessionTemporalExecutionReport,
};
use tracedecay_session_temporal_store::{
    RegisteredGlobalDbSessionTemporalExecution, SessionTemporalRegisteredDb,
};

/// The operation of retrievals that never hand a caller a continuation
/// (automation context, internal context assembly); user-facing operations name
/// themselves with [`SessionTemporalQuery::with_cursor_request`].
const INTERNAL_SESSION_RETRIEVAL_OPERATION: &str = "session_retrieval";

/// One admitted temporal execution: the sealed request the kernel runs and
/// the cooperative cancellation control bound to the caller's deadline.
pub(crate) struct AdmittedSessionTemporalExecution {
    pub(crate) execution: AuthorizedTemporalExecutionRequest,
    pub(crate) cancellation_control: ExecutionControl,
}

/// Typed admission refusal shared by every session retrieval entry point.
#[derive(Clone, Copy, Debug)]
pub(crate) enum SessionExecutionAdmissionFailure {
    WrongScope,
    Denied,
    Unavailable,
    BudgetExhausted {
        stage: SessionRetrievalBudgetStageV1,
    },
    TimedOut,
    Cancelled,
}

impl SessionExecutionAdmissionFailure {
    pub(crate) fn into_outcome<T>(self) -> SessionRetrievalOutcome<T> {
        match self {
            Self::WrongScope => SessionRetrievalOutcome::WrongScope,
            Self::Denied => SessionRetrievalOutcome::Denied,
            Self::Unavailable => SessionRetrievalOutcome::Unavailable(
                SessionRetrievalUnavailableCause::AuthorityAbsent,
            ),
            Self::BudgetExhausted { stage } => budget_exhausted(stage, None),
            Self::TimedOut => SessionRetrievalOutcome::TimedOut,
            Self::Cancelled => SessionRetrievalOutcome::Cancelled,
        }
    }
}

fn map_authorization_failure(error: SessionAuthorizationError) -> SessionExecutionAdmissionFailure {
    match error {
        SessionAuthorizationError::WrongScope
        | SessionAuthorizationError::WrongTarget
        | SessionAuthorizationError::WrongAccess
        | SessionAuthorizationError::UnresolvedGitRoute
        | SessionAuthorizationError::UnresolvedApplicationScope => {
            SessionExecutionAdmissionFailure::WrongScope
        }
        SessionAuthorizationError::WrongContext | SessionAuthorizationError::Denied => {
            SessionExecutionAdmissionFailure::Denied
        }
        SessionAuthorizationError::Unavailable
        | SessionAuthorizationError::InvalidGrantId
        | SessionAuthorizationError::InvalidProviderScope
        | SessionAuthorizationError::ZeroRevision => SessionExecutionAdmissionFailure::Unavailable,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SessionRetrievalConfiguration {
    schema_version: u32,
    ranking_version: u32,
}

impl SessionRetrievalConfiguration {
    pub fn new(
        schema_version: u32,
        ranking_version: u32,
    ) -> Result<Self, SessionTemporalQueryError> {
        if schema_version == 0 {
            return Err(SessionTemporalQueryError::ZeroVersion("schema"));
        }
        if ranking_version == 0 {
            return Err(SessionTemporalQueryError::ZeroVersion("ranking"));
        }
        Ok(Self {
            schema_version,
            ranking_version,
        })
    }

    pub const fn schema_version(self) -> u32 {
        self.schema_version
    }

    pub const fn ranking_version(self) -> u32 {
        self.ranking_version
    }
}

/// The operation a session retrieval continuation belongs to and the
/// caller-visible request parameters that shape its result set.
///
/// The caller names its own request fields, so a refused cursor names the
/// field the caller changed; the query's own normalized fields are bound
/// after them and catch anything the caller did not name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionCursorRequest {
    operation: &'static str,
    parameters: Vec<(&'static str, ManifestDigest)>,
}

impl SessionCursorRequest {
    #[must_use]
    pub const fn new(operation: &'static str) -> Self {
        Self {
            operation,
            parameters: Vec::new(),
        }
    }

    /// Binds the caller-visible request field `name` to `value`.
    pub fn parameter<T: Serialize + ?Sized>(
        mut self,
        name: &'static str,
        value: &T,
    ) -> Result<Self, DomainError> {
        self.parameters.push((name, canonical_sha256(&value)?));
        Ok(self)
    }

    #[must_use]
    pub const fn operation(&self) -> &'static str {
        self.operation
    }

    /// The binding over the caller's parameters.
    pub fn binding(self) -> Result<CursorBindingV1, DomainError> {
        CursorBindingV1::new(self.operation, self.parameters)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionTemporalQuery {
    cursor_request: SessionCursorRequest,
    session_id: SessionId,
    retrieval_scope: SessionRetrievalScope,
    provider: Option<String>,
    query: String,
    direct_anchor: Option<RetrievalAnchorId>,
    compatibility_filter_digest: Option<String>,
    semantic_filter: TemporalCandidateFilterV1,
    cursor: Option<String>,
    temporal_mode: TemporalModeV1,
    grain: RetrievalGrainV1,
    limit: usize,
    diversity: DiversityLimits,
    context_budget: ContextBudget,
    execution_limits: ExecutionLimits,
    freshness_policy: SessionFreshnessPolicy,
}

impl SessionTemporalQuery {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        session_id: SessionId,
        provider: Option<String>,
        query: impl Into<String>,
        cursor: Option<String>,
        temporal_mode: TemporalModeV1,
        grain: RetrievalGrainV1,
        limit: usize,
        diversity: DiversityLimits,
        context_budget: ContextBudget,
    ) -> Result<Self, SessionTemporalQueryError> {
        if limit == 0 {
            return Err(SessionTemporalQueryError::ZeroLimit);
        }
        if provider.as_deref().is_some_and(|value| {
            value.is_empty()
                || value.trim() != value
                || value.len() > 512
                || value.chars().any(char::is_control)
        }) {
            return Err(SessionTemporalQueryError::InvalidProvider);
        }
        if context_budget.estimator_version.is_empty()
            || context_budget.estimator_version.len() > 512
            || context_budget
                .estimator_version
                .chars()
                .any(char::is_control)
        {
            return Err(SessionTemporalQueryError::InvalidEstimatorVersion);
        }
        let retrieval_scope = SessionRetrievalScope::Session(session_id.clone());
        Ok(Self {
            cursor_request: SessionCursorRequest::new(INTERNAL_SESSION_RETRIEVAL_OPERATION),
            session_id,
            retrieval_scope,
            provider,
            query: query.into(),
            direct_anchor: None,
            compatibility_filter_digest: None,
            semantic_filter: TemporalCandidateFilterV1::default(),
            cursor,
            temporal_mode,
            grain,
            limit,
            diversity,
            context_budget,
            execution_limits: ExecutionLimits::default(),
            freshness_policy: SessionFreshnessPolicy::AllowStored,
        })
    }

    /// Names the user-facing operation, and its request fields, a
    /// continuation from this query is minted for.
    #[must_use]
    pub fn with_cursor_request(mut self, cursor_request: SessionCursorRequest) -> Self {
        self.cursor_request = cursor_request;
        self
    }

    #[must_use]
    pub fn with_execution_limits(mut self, execution_limits: ExecutionLimits) -> Self {
        self.execution_limits = execution_limits;
        self
    }

    #[must_use]
    pub fn with_freshness_policy(mut self, freshness_policy: SessionFreshnessPolicy) -> Self {
        self.freshness_policy = freshness_policy;
        self
    }

    #[must_use]
    pub fn with_retrieval_scope(mut self, retrieval_scope: SessionRetrievalScope) -> Self {
        if let SessionRetrievalScope::Session(session_id) = &retrieval_scope {
            self.session_id = session_id.clone();
        }
        self.retrieval_scope = retrieval_scope;
        self
    }

    #[must_use]
    pub fn with_compatibility_filter_digest(mut self, digest: String) -> Self {
        self.compatibility_filter_digest = Some(digest);
        self
    }

    #[must_use]
    pub fn with_semantic_filter(mut self, semantic_filter: TemporalCandidateFilterV1) -> Self {
        self.semantic_filter = semantic_filter;
        self
    }

    #[must_use]
    pub fn with_direct_anchor(mut self, anchor_id: RetrievalAnchorId) -> Self {
        self.direct_anchor = Some(anchor_id);
        self
    }

    pub fn session_id(&self) -> &SessionId {
        &self.session_id
    }

    pub fn retrieval_scope(&self) -> &SessionRetrievalScope {
        &self.retrieval_scope
    }

    pub fn provider(&self) -> Option<&str> {
        self.provider.as_deref()
    }

    pub fn query(&self) -> &str {
        &self.query
    }

    pub fn compatibility_filter_digest(&self) -> Option<&str> {
        self.compatibility_filter_digest.as_deref()
    }

    pub fn semantic_filter(&self) -> &TemporalCandidateFilterV1 {
        &self.semantic_filter
    }

    pub fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref()
    }

    pub const fn temporal_mode(&self) -> TemporalModeV1 {
        self.temporal_mode
    }

    pub const fn grain(&self) -> RetrievalGrainV1 {
        self.grain
    }

    pub const fn limit(&self) -> usize {
        self.limit
    }

    pub const fn diversity(&self) -> DiversityLimits {
        self.diversity
    }

    pub fn context_budget(&self) -> &ContextBudget {
        &self.context_budget
    }

    pub const fn execution_limits(&self) -> ExecutionLimits {
        self.execution_limits
    }

    pub const fn freshness_policy(&self) -> SessionFreshnessPolicy {
        self.freshness_policy
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionTemporalQueryError {
    ZeroLimit,
    InvalidProvider,
    InvalidEstimatorVersion,
    ZeroVersion(&'static str),
}

impl fmt::Display for SessionTemporalQueryError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ZeroLimit => {
                formatter.write_str("temporal query limit must be greater than zero")
            }
            Self::InvalidProvider => {
                formatter.write_str("temporal query provider is not canonical")
            }
            Self::InvalidEstimatorVersion => {
                formatter.write_str("temporal query estimator version is not canonical")
            }
            Self::ZeroVersion(field) => {
                write!(formatter, "temporal query {field} version must be non-zero")
            }
        }
    }
}

impl std::error::Error for SessionTemporalQueryError {}

pub struct SessionRetrievalService<'db, A, D: SessionTemporalRegisteredDb, E> {
    authorizer: A,
    execution: RegisteredGlobalDbSessionTemporalExecution<'db, D>,
    estimator: E,
    configuration: SessionRetrievalConfiguration,
}

impl<'db, A, D: SessionTemporalRegisteredDb, E> SessionRetrievalService<'db, A, D, E> {
    pub const fn new(
        authorizer: A,
        execution: RegisteredGlobalDbSessionTemporalExecution<'db, D>,
        estimator: E,
        configuration: SessionRetrievalConfiguration,
    ) -> Self {
        Self {
            authorizer,
            execution,
            estimator,
            configuration,
        }
    }
}

impl<A, D, E> SessionRetrievalService<'_, A, D, E>
where
    A: SessionScopeAuthorizer,
    D: SessionTemporalRegisteredDb + Sync,
    E: VersionedTokenEstimator + Sync,
{
    /// Authorizes one temporal retrieval and seals the exact snapshot, cursor
    /// binding, budgets, and cancellation control the kernel executes.
    #[tracing::instrument(name = "usecases.session.admit", level = "trace", skip_all)]
    pub(crate) fn admit_execution(
        &self,
        context: &RequestContext,
        binding: &SessionRequestBinding,
        query: &SessionTemporalQuery,
    ) -> Result<AdmittedSessionTemporalExecution, SessionExecutionAdmissionFailure> {
        match application_request_interruption(context, binding.cancellation()) {
            Some(crate::context::RequestInterruption::Cancelled) => {
                return Err(SessionExecutionAdmissionFailure::Cancelled);
            }
            Some(crate::context::RequestInterruption::DeadlineExceeded) => {
                return Err(SessionExecutionAdmissionFailure::TimedOut);
            }
            None => {}
        }
        let authorization = SessionScopeAuthorizationRequest::new(
            context.actor().clone(),
            binding.identity().clone(),
            query.session_id.clone(),
            query.provider.clone(),
            query.temporal_mode,
            query.grain,
            SessionAccess::Hydrate,
        )
        .map(|request| request.with_retrieval_scope(query.retrieval_scope.clone()))
        .map_err(|_| SessionExecutionAdmissionFailure::Unavailable)?;
        let grant = self
            .authorizer
            .authorize(context, binding, &authorization)
            .map_err(map_authorization_failure)?;
        grant
            .validate(context, binding, &authorization)
            .map_err(map_authorization_failure)?;
        if let Some(stage) = request_budget_refusal(binding, query) {
            return Err(SessionExecutionAdmissionFailure::BudgetExhausted { stage });
        }
        if self.estimator.version() != query.context_budget.estimator_version {
            return Err(SessionExecutionAdmissionFailure::BudgetExhausted {
                stage: SessionRetrievalBudgetStageV1::EstimatorVersionMismatch,
            });
        }
        match application_request_interruption(context, binding.cancellation()) {
            Some(crate::context::RequestInterruption::Cancelled) => {
                return Err(SessionExecutionAdmissionFailure::Cancelled);
            }
            Some(crate::context::RequestInterruption::DeadlineExceeded) => {
                return Err(SessionExecutionAdmissionFailure::TimedOut);
            }
            None => {}
        }

        let root_digest = digest_root(grant.scope().authorized_root().identity());
        let grant_digest = digest_grant(&grant);
        let access_digest = digest_policy(grant.policy_digest());
        let filter_digest = digest_filters(query);
        let request_digest = digest_request(
            context,
            binding,
            query,
            &grant,
            self.configuration,
            &root_digest,
            &grant_digest,
        );
        let control = ExecutionControl::new(Some(execution_deadline(context))).with_work_limit(
            usize::try_from(binding.budgets().max_work_units()).unwrap_or(usize::MAX),
        );
        let cancellation_control = control.clone();
        if binding.cancellation().is_cancelled() || context.cancellation().is_cancelled() {
            control.cancel();
        }
        let snapshot_request = tracedecay_temporal_query::snapshot::TemporalSnapshotRequest::new(
            query.session_id.clone(),
            root_digest,
            request_digest,
            access_digest,
            query.temporal_mode,
            query.grain,
        )
        .and_then(|request| request.with_filter_digest(filter_digest))
        .and_then(|request| request.with_semantic_filter(query.semantic_filter.clone()))
        .and_then(|request| {
            temporal_authorized_root(grant.scope().authorized_root().identity())
                .and_then(|root| request.with_authorized_root(root))
        })
        .map(|request| {
            request.with_retrieval_scope(temporal_retrieval_scope(&query.retrieval_scope))
        })
        .and_then(|request| request.with_provider_scope(query.provider.clone()))
        .map_err(|_| SessionExecutionAdmissionFailure::Unavailable)?
        .with_limits(query.execution_limits)
        .with_execution_control(control);
        let execution = AuthorizedTemporalExecutionRequest::new(
            snapshot_request,
            session_cursor_binding(query)
                .map_err(|_| SessionExecutionAdmissionFailure::Unavailable)?,
            query.query.clone(),
            query.cursor.clone(),
            query.limit,
            query.diversity,
            query.context_budget.clone(),
            self.configuration.schema_version,
            self.configuration.ranking_version,
            sha256_binding(binding.configuration_digest().as_bytes()),
        );
        let execution = match query.direct_anchor.clone() {
            Some(anchor_id) => execution.with_direct_anchor(anchor_id),
            None => execution,
        };
        Ok(AdmittedSessionTemporalExecution {
            execution,
            cancellation_control,
        })
    }

    #[tracing::instrument(name = "usecases.session.retrieve", level = "trace", skip_all)]
    pub async fn retrieve(
        &self,
        context: &RequestContext,
        binding: &SessionRequestBinding,
        query: SessionTemporalQuery,
    ) -> SessionRetrievalOutcome<TemporalKernelResult> {
        let admitted = match self.admit_execution(context, binding, &query) {
            Ok(admitted) => admitted,
            Err(failure) => return failure.into_outcome(),
        };
        let expected_execution = admitted.execution.clone();
        let result = tracing::Instrument::instrument(
            run_application_request_interruptible(
                context,
                binding.cancellation(),
                Box::pin(self.execution.execute(admitted.execution, &self.estimator)),
                || {
                    admitted.cancellation_control.cancel();
                },
            ),
            tracing::trace_span!("usecases.session.execute"),
        )
        .await;
        let result = match result {
            Ok(result) => result,
            Err(RequestInterruption::Cancelled) => return SessionRetrievalOutcome::Cancelled,
            Err(RequestInterruption::DeadlineExceeded) => {
                return SessionRetrievalOutcome::TimedOut;
            }
        };
        match result {
            Ok(report) if expected_execution.validates_report(&report) => {
                map_report(report, query.freshness_policy)
            }
            Ok(_) => SessionRetrievalOutcome::Unavailable(
                SessionRetrievalUnavailableCause::KernelRefused,
            ),
            Err(error) => map_execution_error(error),
        }
    }
}

fn execution_deadline(context: &RequestContext) -> std::time::Instant {
    let terminal_at = context
        .deadline()
        .expires_at
        .0
        .min(context.grant().expires_at.0);
    let remaining_micros =
        u64::try_from(terminal_at.saturating_sub(application_observed_at().0)).unwrap_or(0);
    std::time::Instant::now() + std::time::Duration::from_micros(remaining_micros)
}

fn budget_exhausted<T>(
    stage: SessionRetrievalBudgetStageV1,
    accounting: Option<SessionRetrievalBudgetAccountingV1>,
) -> SessionRetrievalOutcome<T> {
    SessionRetrievalOutcome::BudgetExhausted { stage, accounting }
}

fn request_budget_refusal(
    binding: &SessionRequestBinding,
    query: &SessionTemporalQuery,
) -> Option<SessionRetrievalBudgetStageV1> {
    let budgets = binding.budgets();
    let limits = query.execution_limits;
    if !u64::try_from(query.limit).is_ok_and(|limit| limit <= budgets.max_results()) {
        return Some(SessionRetrievalBudgetStageV1::RequestResultLimit);
    }
    if query.limit > limits.hydration_limit {
        return Some(SessionRetrievalBudgetStageV1::RequestHydrationLimit);
    }
    if query.context_budget.max_bytes > budgets.max_bytes() {
        return Some(SessionRetrievalBudgetStageV1::RequestContextBytes);
    }
    let workspace = ExecutionLimits::default();
    if limits.candidate_total_bytes > workspace.candidate_total_bytes {
        return Some(SessionRetrievalBudgetStageV1::RequestCandidateBytes);
    }
    if limits.record_total_bytes > workspace.record_total_bytes {
        return Some(SessionRetrievalBudgetStageV1::RequestRecordBytes);
    }
    if !u64::try_from(limits.hydration_total_bytes).is_ok_and(|bytes| bytes <= budgets.max_bytes())
    {
        return Some(SessionRetrievalBudgetStageV1::RequestHydrationBytes);
    }
    None
}

fn temporal_retrieval_scope(scope: &SessionRetrievalScope) -> TemporalRetrievalScope {
    match scope {
        SessionRetrievalScope::Session(session_id) => {
            TemporalRetrievalScope::Session(session_id.clone())
        }
        SessionRetrievalScope::AllSessionsInAuthorizedRoot => {
            TemporalRetrievalScope::AllSessionsInAuthorizedRoot
        }
    }
}

fn temporal_authorized_root(
    identity: &ResolvedSessionIdentity,
) -> Result<TemporalAuthorizedRoot, TemporalPortError> {
    match identity.owner() {
        SessionOwner::Profile { .. } => TemporalAuthorizedRoot::profile(
            identity.profile_id().as_str(),
            identity.store_id().as_str(),
            identity.root_id().as_str(),
        ),
        SessionOwner::Project { project_id, .. } => TemporalAuthorizedRoot::project(
            identity.profile_id().as_str(),
            project_id.as_str(),
            identity.store_id().as_str(),
            identity.root_id().as_str(),
        ),
    }
}

fn map_report(
    report: SessionTemporalExecutionReport,
    freshness_policy: SessionFreshnessPolicy,
) -> SessionRetrievalOutcome<TemporalKernelResult> {
    let (result, freshness) = report.into_parts();
    let coverage = result.coverage;
    let omissions = &result.context.bundle.omissions;
    let coverage_omitted = coverage
        .hidden
        .saturating_add(coverage.unknown)
        .saturating_add(coverage.redacted);
    let explicit_omitted = u64::try_from(
        omissions
            .len()
            .saturating_add(result.summary_omissions.len()),
    )
    .unwrap_or(u64::MAX);
    let freshness_omitted = match freshness {
        SessionDataFreshness::Partial { generation_lag } => generation_lag.max(1),
        SessionDataFreshness::Fresh | SessionDataFreshness::Stored { .. } => 0,
    };
    let record_omitted = coverage_omitted.max(explicit_omitted);
    let omitted = record_omitted.max(freshness_omitted);
    let has_partial_coverage =
        omitted != 0 || !omissions.is_empty() || !result.summary_omissions.is_empty();
    if result.ranked.is_empty() {
        let summary_rejections = result
            .summary_omissions
            .iter()
            .map(|omission| &omission.rejection);
        if omissions
            .iter()
            .any(|omission| omission.reason == ContextOmissionReasonV1::Unauthorized)
            || summary_rejections.clone().any(|rejection| {
                matches!(
                    rejection,
                    SummaryLineageRejection::UnauthorizedSource { .. }
                        | SummaryLineageRejection::SessionMismatch
                )
            })
            || coverage.hidden != 0
        {
            return SessionRetrievalOutcome::Denied;
        }
        if omissions
            .iter()
            .any(|omission| omission.reason == ContextOmissionReasonV1::Locked)
            || summary_rejections
                .clone()
                .any(|rejection| matches!(rejection, SummaryLineageRejection::LockedSource { .. }))
        {
            return SessionRetrievalOutcome::Locked;
        }
        if omissions.iter().any(|omission| {
            matches!(
                omission.reason,
                ContextOmissionReasonV1::Deleted | ContextOmissionReasonV1::RetentionExpired
            )
        }) || summary_rejections.clone().any(|rejection| {
            matches!(
                rejection,
                SummaryLineageRejection::DeletedSource { .. }
                    | SummaryLineageRejection::ExpiredSource { .. }
            )
        }) {
            return SessionRetrievalOutcome::Deleted;
        }
        if omissions
            .iter()
            .any(|omission| omission.reason == ContextOmissionReasonV1::Redacted)
            || summary_rejections.clone().any(|rejection| {
                matches!(rejection, SummaryLineageRejection::RedactedSource { .. })
            })
            || coverage.redacted != 0
        {
            return SessionRetrievalOutcome::Redacted;
        }
        if omissions.iter().any(|omission| {
            matches!(
                omission.reason,
                ContextOmissionReasonV1::ByteBudget | ContextOmissionReasonV1::TokenBudget
            )
        }) {
            return budget_exhausted(SessionRetrievalBudgetStageV1::ContextBytes, None);
        }
        if !freshness_policy.accepts(freshness) {
            return SessionRetrievalOutcome::Stale { freshness };
        }
        if matches!(freshness, SessionDataFreshness::Partial { .. }) {
            return SessionRetrievalOutcome::Partial {
                items: vec![result],
                freshness,
                omitted,
                record_omitted,
            };
        }
        if has_partial_coverage || result.next_cursor.is_some() || coverage.visible != 0 {
            return SessionRetrievalOutcome::Unavailable(
                SessionRetrievalUnavailableCause::HydrationUnavailable,
            );
        }
        // Authorized empty roots are searchable zero-hit results, not unavailable.
        return SessionRetrievalOutcome::CompleteZero { freshness };
    }
    if !freshness_policy.accepts(freshness) {
        return SessionRetrievalOutcome::Stale { freshness };
    }
    if has_partial_coverage || result.next_cursor.is_some() {
        // A continuation cursor keeps a windowed read visibly partial, but it
        // is pagination, not omission: only genuine coverage gaps carry a
        // non-zero omitted count. Fabricating `omitted = 1` for a paged read
        // made every multi-record session describe a partial description.
        let omitted = if has_partial_coverage {
            omitted.max(1)
        } else {
            omitted
        };
        return SessionRetrievalOutcome::Partial {
            items: vec![result],
            freshness,
            omitted,
            record_omitted,
        };
    }
    SessionRetrievalOutcome::Complete {
        items: vec![result],
        freshness,
    }
}

fn map_execution_error(
    error: SessionTemporalExecutionError,
) -> SessionRetrievalOutcome<TemporalKernelResult> {
    match error {
        SessionTemporalExecutionError::WrongScope => SessionRetrievalOutcome::WrongScope,
        SessionTemporalExecutionError::Stale { generation_lag } => SessionRetrievalOutcome::Stale {
            freshness: SessionDataFreshness::Stored { generation_lag },
        },
        SessionTemporalExecutionError::Locked => SessionRetrievalOutcome::Locked,
        SessionTemporalExecutionError::Redacted => SessionRetrievalOutcome::Redacted,
        SessionTemporalExecutionError::Deleted => SessionRetrievalOutcome::Deleted,
        SessionTemporalExecutionError::Denied => SessionRetrievalOutcome::Denied,
        SessionTemporalExecutionError::Unavailable => {
            SessionRetrievalOutcome::Unavailable(SessionRetrievalUnavailableCause::AuthorityAbsent)
        }
        SessionTemporalExecutionError::ResetRequired => SessionRetrievalOutcome::ResetRequired,
        // A partial generation is a projection still converging, not an
        // authoritative empty root: answering `CompleteZero` there publishes
        // "nothing exists, and that is final" for rows the store has already
        // committed but not yet published. `map_report` refuses that for an
        // empty ranked page; the execution-error path owes the same refusal,
        // so the caller re-reads instead of believing the zero.
        SessionTemporalExecutionError::Empty {
            freshness: freshness @ SessionDataFreshness::Partial { generation_lag },
        } => SessionRetrievalOutcome::Partial {
            items: Vec::new(),
            freshness,
            omitted: generation_lag.max(1),
            record_omitted: 0,
        },
        SessionTemporalExecutionError::Empty { freshness } => {
            SessionRetrievalOutcome::CompleteZero { freshness }
        }
        SessionTemporalExecutionError::BudgetExhausted { stage, accounting } => {
            budget_exhausted(stage, accounting)
        }
        // A failed storage read is not an absent authority; the operation and
        // cause travel with it so the surface can say which read broke.
        SessionTemporalExecutionError::Storage { .. } => {
            SessionRetrievalOutcome::Unavailable(SessionRetrievalUnavailableCause::ReadFailed)
        }
        SessionTemporalExecutionError::Cancelled => SessionRetrievalOutcome::Cancelled,
        SessionTemporalExecutionError::DeadlineExceeded => SessionRetrievalOutcome::TimedOut,
        SessionTemporalExecutionError::Kernel(error) => map_kernel_error(error),
    }
}

fn map_kernel_error(error: TemporalKernelError) -> SessionRetrievalOutcome<TemporalKernelResult> {
    match error {
        TemporalKernelError::InvalidLimit => {
            budget_exhausted(SessionRetrievalBudgetStageV1::KernelResultLimit, None)
        }
        TemporalKernelError::BudgetExceeded => {
            budget_exhausted(SessionRetrievalBudgetStageV1::ExecutionWorkExhausted, None)
        }
        TemporalKernelError::Cancelled => SessionRetrievalOutcome::Cancelled,
        TemporalKernelError::DeadlineExceeded => SessionRetrievalOutcome::TimedOut,
        TemporalKernelError::Port(error) => match error {
            TemporalPortError::Cancelled => SessionRetrievalOutcome::Cancelled,
            TemporalPortError::DeadlineExceeded => SessionRetrievalOutcome::TimedOut,
            TemporalPortError::BudgetExceeded {
                resource,
                accounting,
            } => budget_exhausted(
                SessionRetrievalBudgetStageV1::for_port_budget_resource(resource),
                accounting
                    .map(tracedecay_session_temporal_store::execution::port_budget_accounting),
            ),
            TemporalPortError::ParticipantLimitExceeded { observed, maximum } => {
                SessionRetrievalOutcome::CursorManifestLimitExceeded {
                    kind: CursorManifestLimitKindV1::Participants,
                    observed,
                    maximum,
                }
            }
            TemporalPortError::ParticipantManifestBytesExceeded { observed, maximum } => {
                SessionRetrievalOutcome::CursorManifestLimitExceeded {
                    kind: CursorManifestLimitKindV1::CanonicalBytes,
                    observed,
                    maximum,
                }
            }
            TemporalPortError::UnauthorizedSnapshot => SessionRetrievalOutcome::Denied,
            TemporalPortError::EmptyParticipantManifest => SessionRetrievalOutcome::Unavailable(
                SessionRetrievalUnavailableCause::AuthorityAbsent,
            ),
            TemporalPortError::ResetRequired { .. } => SessionRetrievalOutcome::ResetRequired,
            TemporalPortError::InvalidBinding { .. }
            | TemporalPortError::DuplicateParticipant
            | TemporalPortError::ZeroGeneration
            | TemporalPortError::ZeroVersion { .. } => SessionRetrievalOutcome::Unavailable(
                SessionRetrievalUnavailableCause::KernelRefused,
            ),
            TemporalPortError::Read { .. } => {
                SessionRetrievalOutcome::Unavailable(SessionRetrievalUnavailableCause::ReadFailed)
            }
        },
        TemporalKernelError::Cursor(error) => match error {
            CursorError::Binding(mismatch) => SessionRetrievalOutcome::CursorRefused(mismatch),
            // Unverifiable, or authentic with a matching binding but minted
            // for another admitted request: no retry repairs either.
            CursorError::Malformed | CursorError::Tampered | CursorError::WrongRequest => {
                SessionRetrievalOutcome::CursorRefused(CursorBindingMismatchV1::Foreign)
            }
            CursorError::RootMismatch
            | CursorError::SessionMismatch
            | CursorError::WrongAccess
            | CursorError::FilterMismatch
            | CursorError::TemporalModeMismatch
            | CursorError::GrainMismatch => SessionRetrievalOutcome::WrongScope,
            CursorError::Expired
            | CursorError::UnknownOrExpiredKey
            | CursorError::SortKeyMismatch => SessionRetrievalOutcome::Denied,
            CursorError::SchemaMismatch
            | CursorError::RankingMismatch
            | CursorError::ConfigurationMismatch
            | CursorError::GenerationMismatch
            | CursorError::ParticipantManifestMismatch
            | CursorError::EpochMismatch
            | CursorError::SourceWatermarkMismatch
            | CursorError::ProjectionWatermarkMismatch
            | CursorError::IndexWatermarkMismatch
            | CursorError::SummaryWatermarkMismatch
            | CursorError::KeyIdMismatch
            | CursorError::KeyVersionMismatch
            | CursorError::InvalidKeyMaterial => SessionRetrievalOutcome::Unavailable(
                SessionRetrievalUnavailableCause::KernelRefused,
            ),
            CursorError::KeyUnavailable => SessionRetrievalOutcome::Unavailable(
                SessionRetrievalUnavailableCause::AuthorityAbsent,
            ),
            CursorError::CandidateCohortMismatch => SessionRetrievalOutcome::CursorStale,
        },
        TemporalKernelError::Hydration(error) => match error {
            HydrationError::BudgetExceeded { .. } => {
                budget_exhausted(SessionRetrievalBudgetStageV1::HydrationBytes, None)
            }
            HydrationError::Interrupted(TemporalPortError::Cancelled) => {
                SessionRetrievalOutcome::Cancelled
            }
            HydrationError::Interrupted(TemporalPortError::DeadlineExceeded) => {
                SessionRetrievalOutcome::TimedOut
            }
            HydrationError::Interrupted(TemporalPortError::BudgetExceeded { .. }) => {
                budget_exhausted(SessionRetrievalBudgetStageV1::HydrationBytes, None)
            }
            HydrationError::ResetRequired { .. }
            | HydrationError::Interrupted(TemporalPortError::ResetRequired { .. }) => {
                SessionRetrievalOutcome::ResetRequired
            }
            HydrationError::Unavailable
            | HydrationError::InvalidDenial
            | HydrationError::Interrupted(_) => SessionRetrievalOutcome::Unavailable(
                SessionRetrievalUnavailableCause::HydrationUnavailable,
            ),
        },
        TemporalKernelError::Context(error) => match error {
            ContextError::BudgetExceeded { resource } => {
                budget_exhausted(context_budget_stage(resource), None)
            }
            ContextError::Interrupted(TemporalPortError::Cancelled) => {
                SessionRetrievalOutcome::Cancelled
            }
            ContextError::Interrupted(TemporalPortError::DeadlineExceeded) => {
                SessionRetrievalOutcome::TimedOut
            }
            ContextError::Interrupted(TemporalPortError::BudgetExceeded { .. }) => {
                budget_exhausted(SessionRetrievalBudgetStageV1::ContextBytes, None)
            }
            ContextError::Interrupted(TemporalPortError::ResetRequired { .. }) => {
                SessionRetrievalOutcome::ResetRequired
            }
            ContextError::EstimatorVersionMismatch
            | ContextError::InvalidBundle(_)
            | ContextError::Interrupted(_) => SessionRetrievalOutcome::Unavailable(
                SessionRetrievalUnavailableCause::KernelRefused,
            ),
        },
        TemporalKernelError::Ranking(_) | TemporalKernelError::CandidateExportContract(_) => {
            SessionRetrievalOutcome::Unavailable(SessionRetrievalUnavailableCause::KernelRefused)
        }
    }
}

fn context_budget_stage(resource: &'static str) -> SessionRetrievalBudgetStageV1 {
    match resource {
        "token" => SessionRetrievalBudgetStageV1::ContextTokens,
        _ => SessionRetrievalBudgetStageV1::ContextBytes,
    }
}

fn digest_root(identity: &ResolvedSessionIdentity) -> String {
    #[derive(Serialize)]
    struct RootBinding<'a> {
        profile_id: &'a str,
        project_id: Option<&'a str>,
        store_id: &'a str,
        root_id: &'a str,
        repository_id: Option<&'a str>,
        worktree_id: Option<&'a str>,
        branch_id: Option<&'a str>,
        owner_kind: &'static str,
    }

    let route = identity.git_route();
    sha256_json(&RootBinding {
        profile_id: identity.profile_id().as_str(),
        project_id: identity
            .project_id()
            .map(tracedecay_domain::ProjectId::as_str),
        store_id: identity.store_id().as_str(),
        root_id: identity.root_id().as_str(),
        repository_id: route.map(|value| value.repository_id().as_str()),
        worktree_id: route.map(|value| value.worktree_id().as_str()),
        branch_id: route.map(|value| value.branch_id().as_str()),
        owner_kind: match identity.owner() {
            SessionOwner::Profile { .. } => "profile",
            SessionOwner::Project { .. } => "project",
        },
    })
}

fn digest_grant(grant: &crate::session::types::SessionAuthorizationGrant) -> String {
    #[derive(Serialize)]
    struct AccessBinding<'a> {
        format_version: u8,
        actor_id: &'a str,
        grant_id: &'a str,
        grant_revision: u64,
        capability_digest: String,
        policy_digest: String,
        configuration_digest: String,
        access: &'static str,
        scope_kind: &'static str,
        session_id: Option<&'a str>,
        provider: Option<&'a str>,
        temporal_mode: &'static str,
        cutoff_micros: Option<i64>,
        grain: &'static str,
        root_digest: String,
    }

    sha256_json(&AccessBinding {
        format_version: 2,
        actor_id: grant.scope().actor_id().as_str(),
        grant_id: grant.id().as_str(),
        grant_revision: grant.revision(),
        capability_digest: encode_lowercase_hex(grant.capability_digest().as_bytes()),
        policy_digest: encode_lowercase_hex(grant.policy_digest().as_bytes()),
        configuration_digest: encode_lowercase_hex(grant.configuration_digest().as_bytes()),
        access: match grant.scope().access() {
            SessionAccess::Read => "read",
            SessionAccess::Search => "search",
            SessionAccess::Hydrate => "hydrate",
        },
        scope_kind: grant.scope().retrieval_scope().kind(),
        session_id: grant
            .scope()
            .retrieval_scope()
            .session_id()
            .map(SessionId::as_str),
        provider: grant.scope().provider_scope(),
        temporal_mode: grant.scope().temporal_mode().as_str(),
        cutoff_micros: match grant.scope().temporal_mode() {
            TemporalModeV1::AsOf { cutoff } => Some(cutoff.0),
            TemporalModeV1::Current | TemporalModeV1::Evolution | TemporalModeV1::Forensic => None,
        },
        grain: grant.scope().grain().as_str(),
        root_digest: digest_root(grant.scope().authorized_root().identity()),
    })
}

fn digest_policy(policy_digest: PolicyDigest) -> String {
    encode_tagged_lowercase_hex("sha256:", policy_digest.as_bytes())
}

fn digest_request(
    context: &RequestContext,
    binding: &SessionRequestBinding,
    query: &SessionTemporalQuery,
    grant: &crate::session::types::SessionAuthorizationGrant,
    configuration: SessionRetrievalConfiguration,
    root_digest: &str,
    grant_digest: &str,
) -> String {
    #[derive(Serialize)]
    struct RequestBinding<'a> {
        format_version: u8,
        actor_id: &'a str,
        grant_id: &'a str,
        grant_revision: u64,
        grant_capability_digest: String,
        grant_policy_digest: String,
        grant_configuration_digest: String,
        access: &'static str,
        scope_kind: &'static str,
        session_id: Option<&'a str>,
        provider: Option<&'a str>,
        query: &'a str,
        direct_anchor: Option<String>,
        compatibility_filter_digest: Option<&'a str>,
        semantic_filter: &'a TemporalCandidateFilterV1,
        temporal_mode: &'static str,
        cutoff_micros: Option<i64>,
        grain: &'static str,
        root_digest: &'a str,
        grant_digest: &'a str,
        limit: usize,
        diversity: [usize; 5],
        context_budget: (u64, u64, &'a str),
        execution_limits: [usize; 15],
        request_budgets: [u64; 3],
        freshness_policy: &'static str,
        schema_version: u32,
        ranking_version: u32,
        configuration_version: String,
    }

    let limits = query.execution_limits;
    sha256_json(&RequestBinding {
        format_version: 5,
        actor_id: context.actor().as_str(),
        grant_id: grant.id().as_str(),
        grant_revision: grant.revision(),
        grant_capability_digest: encode_lowercase_hex(grant.capability_digest().as_bytes()),
        grant_policy_digest: encode_lowercase_hex(grant.policy_digest().as_bytes()),
        grant_configuration_digest: encode_lowercase_hex(grant.configuration_digest().as_bytes()),
        access: "hydrate",
        scope_kind: query.retrieval_scope.kind(),
        session_id: query.retrieval_scope.session_id().map(SessionId::as_str),
        provider: query.provider.as_deref(),
        query: &query.query,
        direct_anchor: query.direct_anchor.as_ref().map(ToString::to_string),
        compatibility_filter_digest: query.compatibility_filter_digest.as_deref(),
        semantic_filter: &query.semantic_filter,
        temporal_mode: query.temporal_mode.as_str(),
        cutoff_micros: match query.temporal_mode {
            TemporalModeV1::AsOf { cutoff } => Some(cutoff.0),
            TemporalModeV1::Current | TemporalModeV1::Evolution | TemporalModeV1::Forensic => None,
        },
        grain: query.grain.as_str(),
        root_digest,
        grant_digest,
        limit: query.limit,
        diversity: [
            query.diversity.per_logical_message,
            query.diversity.per_turn,
            query.diversity.per_session,
            query.diversity.per_source,
            query.diversity.per_evidence_role,
        ],
        context_budget: (
            query.context_budget.max_bytes,
            query.context_budget.max_tokens,
            &query.context_budget.estimator_version,
        ),
        execution_limits: [
            limits.candidate_limit,
            limits.candidate_total_bytes,
            limits.candidate_item_bytes,
            limits.candidate_key_bytes,
            limits.candidate_stable_id_bytes,
            limits.candidate_anchor_id_bytes,
            limits.candidate_metadata_field_bytes,
            limits.record_limit,
            limits.record_total_bytes,
            limits.record_item_bytes,
            limits.record_key_bytes,
            limits.hydration_limit,
            limits.hydration_total_bytes,
            limits.hydration_payload_bytes,
            limits.hydration_chunk_bytes,
        ],
        request_budgets: [
            binding.budgets().max_results(),
            binding.budgets().max_bytes(),
            binding.budgets().max_work_units(),
        ],
        freshness_policy: match query.freshness_policy {
            SessionFreshnessPolicy::AllowStored => "allow_stored",
            SessionFreshnessPolicy::RequireFresh => "require_fresh",
        },
        schema_version: configuration.schema_version,
        ranking_version: configuration.ranking_version,
        configuration_version: encode_lowercase_hex(binding.configuration_digest().as_bytes()),
    })
}

/// The operation and request parameters a session retrieval continuation is
/// minted for: the caller's named fields first, then the normalized query.
fn session_cursor_binding(query: &SessionTemporalQuery) -> Result<CursorBindingV1, DomainError> {
    query
        .cursor_request
        .clone()
        .parameter("query", &query.query)?
        .parameter("scope", &query.retrieval_scope.kind())?
        .parameter(
            "session_id",
            &query.retrieval_scope.session_id().map(SessionId::as_str),
        )?
        .parameter("provider", &query.provider)?
        .parameter("direct_anchor", &query.direct_anchor)?
        .parameter("filters", &query.semantic_filter)?
        .parameter("compatibility_filter", &query.compatibility_filter_digest)?
        .parameter("temporal_mode", &query.temporal_mode)?
        .parameter("grain", &query.grain)?
        .parameter("limit", &query.limit)?
        .binding()
}

fn digest_filters(query: &SessionTemporalQuery) -> String {
    #[derive(Serialize)]
    struct FilterBinding<'a> {
        format_version: u8,
        query: &'a str,
        scope_kind: &'static str,
        session_id: Option<&'a str>,
        provider: Option<&'a str>,
        temporal_mode: &'static str,
        cutoff_micros: Option<i64>,
        grain: &'static str,
        direct_anchor: Option<String>,
        compatibility_filter_digest: Option<&'a str>,
        semantic_filter: &'a TemporalCandidateFilterV1,
    }

    sha256_json(&FilterBinding {
        format_version: 3,
        query: &query.query,
        scope_kind: query.retrieval_scope.kind(),
        session_id: query.retrieval_scope.session_id().map(SessionId::as_str),
        provider: query.provider.as_deref(),
        temporal_mode: query.temporal_mode.as_str(),
        cutoff_micros: match query.temporal_mode {
            TemporalModeV1::AsOf { cutoff } => Some(cutoff.0),
            TemporalModeV1::Current | TemporalModeV1::Evolution | TemporalModeV1::Forensic => None,
        },
        grain: query.grain.as_str(),
        direct_anchor: query.direct_anchor.as_ref().map(ToString::to_string),
        compatibility_filter_digest: query.compatibility_filter_digest.as_deref(),
        semantic_filter: &query.semantic_filter,
    })
}

fn sha256_json(value: &impl Serialize) -> String {
    // The canonical request binding is plain serializable data; encoding it cannot fail.
    #[allow(clippy::expect_used)]
    let encoded = serde_json::to_vec(value).expect("canonical request binding is serializable");
    sha256_binding(&encoded)
}

fn sha256_binding(bytes: &[u8]) -> String {
    encode_tagged_lowercase_hex("sha256:", &Sha256::digest(bytes))
}

#[cfg(test)]
mod tests {
    use tracedecay_contracts::retrieval::SessionRetrievalBudgetObservationV1;
    use tracedecay_domain::test_fixtures::repeated_sha256_text as digest;
    use tracedecay_domain::{
        CompactContextBundleV1, CompactContextOmissionV1, SessionSummaryIdV1,
        TemporalCoverageCountsV1,
    };
    use tracedecay_temporal_query::context::CompactContext;
    use tracedecay_temporal_query::execution::BindingDigest;
    use tracedecay_temporal_query::ranking::RankedCandidate;
    use tracedecay_temporal_query::resolution::{SummaryOmission, ValidatedAuthorization};
    use tracedecay_temporal_query::snapshot::{
        KernelVersions, TemporalExecutionSnapshot, TemporalSnapshotRequest, TemporalWatermarks,
    };

    use super::*;

    /// One executed page as the store reports it, before the application maps
    /// it onto a retrieval outcome.
    #[derive(Default)]
    struct Page {
        coverage: TemporalCoverageCountsV1,
        ranked: usize,
        omissions: Vec<ContextOmissionReasonV1>,
        summary_rejections: Vec<SummaryLineageRejection>,
        next_cursor: Option<String>,
    }

    fn anchor(index: usize) -> RetrievalAnchorId {
        RetrievalAnchorId::new(format!("anchor-{index}")).unwrap()
    }

    fn outcome(
        page: Page,
        freshness: SessionDataFreshness,
        policy: SessionFreshnessPolicy,
    ) -> SessionRetrievalOutcome<TemporalKernelResult> {
        let snapshot = TemporalExecutionSnapshot::new_authorized(
            TemporalSnapshotRequest::new(
                SessionId::new("session.mapping").unwrap(),
                digest('0'),
                digest('1'),
                digest('2'),
                TemporalModeV1::Current,
                RetrievalGrainV1::LogicalMessage,
            )
            .unwrap(),
            TemporalWatermarks {
                generation: 1,
                source: 2,
                projection: 3,
                index: 3,
                summary: 4,
            },
            KernelVersions {
                schema: 3,
                ranking: 5,
                configuration_digest: BindingDigest::new("configuration_digest", digest('3'))
                    .unwrap(),
            },
            None,
            ValidatedAuthorization::Authorized,
        )
        .unwrap();
        let omissions = page
            .omissions
            .into_iter()
            .map(|reason| CompactContextOmissionV1 {
                anchor_id: Some(anchor(0)),
                reason,
            })
            .collect();
        let summary_omissions = page
            .summary_rejections
            .into_iter()
            .enumerate()
            .map(|(index, rejection)| SummaryOmission {
                summary_id: SessionSummaryIdV1::new(format!("summary-{index}")).unwrap(),
                anchor_id: anchor(index),
                rejection,
            })
            .collect();
        let ranked = (0..page.ranked)
            .map(|index| RankedCandidate {
                stable_id: format!("candidate-{index}"),
                anchor_id: anchor(index),
                normalized_score_micros: 1,
                knowledge_at_micros: 1,
                logical_message: None,
                turn: None,
                session: None,
                source: None,
                evidence_role: None,
                contributions: Vec::new(),
            })
            .collect();
        let result = TemporalKernelResult {
            snapshot,
            ranked,
            hydrated: Vec::new(),
            context: CompactContext {
                rendered: String::new(),
                bundle: CompactContextBundleV1 {
                    omissions,
                    coverage: page.coverage,
                    ..CompactContextBundleV1::default()
                },
                accounted_bytes: 0,
                estimated_tokens: 0,
                estimator_version: "words-v1".to_owned(),
            },
            coverage: page.coverage,
            conflicts: Vec::new(),
            lineage: Vec::new(),
            summary_omissions,
            next_cursor: page.next_cursor,
        };
        map_report(
            SessionTemporalExecutionReport::new(result, freshness),
            policy,
        )
    }

    fn fresh(page: Page) -> SessionRetrievalOutcome<TemporalKernelResult> {
        outcome(
            page,
            SessionDataFreshness::Fresh,
            SessionFreshnessPolicy::AllowStored,
        )
    }

    fn coverage(
        visible: u64,
        hidden: u64,
        unknown: u64,
        redacted: u64,
    ) -> TemporalCoverageCountsV1 {
        TemporalCoverageCountsV1 {
            visible,
            hidden,
            unknown,
            redacted,
        }
    }

    #[test]
    fn empty_page_omissions_keep_their_typed_outcome() {
        for (reason, coverage, expected) in [
            (
                ContextOmissionReasonV1::Deleted,
                coverage(0, 0, 0, 1),
                SessionRetrievalOutcome::Deleted,
            ),
            (
                ContextOmissionReasonV1::RetentionExpired,
                coverage(0, 0, 0, 1),
                SessionRetrievalOutcome::Deleted,
            ),
            (
                ContextOmissionReasonV1::Redacted,
                coverage(0, 0, 0, 1),
                SessionRetrievalOutcome::Redacted,
            ),
            (
                ContextOmissionReasonV1::Unauthorized,
                coverage(0, 1, 0, 0),
                SessionRetrievalOutcome::Denied,
            ),
            (
                ContextOmissionReasonV1::Locked,
                coverage(0, 0, 1, 0),
                SessionRetrievalOutcome::Locked,
            ),
            (
                ContextOmissionReasonV1::Unavailable,
                coverage(0, 0, 1, 0),
                SessionRetrievalOutcome::Unavailable(
                    SessionRetrievalUnavailableCause::HydrationUnavailable,
                ),
            ),
            (
                ContextOmissionReasonV1::ByteBudget,
                coverage(0, 0, 1, 0),
                SessionRetrievalOutcome::BudgetExhausted {
                    stage: SessionRetrievalBudgetStageV1::ContextBytes,
                    accounting: None,
                },
            ),
        ] {
            assert_eq!(
                fresh(Page {
                    coverage,
                    omissions: vec![reason],
                    ..Page::default()
                }),
                expected,
                "{reason:?}"
            );
        }
        assert_eq!(
            outcome(
                Page {
                    coverage: coverage(0, 0, 0, 1),
                    omissions: vec![ContextOmissionReasonV1::Deleted],
                    ..Page::default()
                },
                SessionDataFreshness::Stored { generation_lag: 2 },
                SessionFreshnessPolicy::RequireFresh,
            ),
            SessionRetrievalOutcome::Deleted,
            "deletion outranks a stale generation"
        );
        assert_eq!(
            fresh(Page {
                coverage: coverage(1, 0, 0, 0),
                ..Page::default()
            }),
            SessionRetrievalOutcome::Unavailable(
                SessionRetrievalUnavailableCause::HydrationUnavailable
            ),
            "visible coverage without ranked items is not an authoritative zero"
        );
    }

    #[test]
    fn empty_page_summary_rejections_keep_their_typed_outcome() {
        let anchor_id = anchor(0);
        for (rejection, expected) in [
            (
                SummaryLineageRejection::LockedSource {
                    anchor_id: anchor_id.clone(),
                },
                SessionRetrievalOutcome::Locked,
            ),
            (
                SummaryLineageRejection::DeletedSource {
                    anchor_id: anchor_id.clone(),
                },
                SessionRetrievalOutcome::Deleted,
            ),
            (
                SummaryLineageRejection::ExpiredSource {
                    anchor_id: anchor_id.clone(),
                },
                SessionRetrievalOutcome::Deleted,
            ),
            (
                SummaryLineageRejection::RedactedSource {
                    anchor_id: anchor_id.clone(),
                },
                SessionRetrievalOutcome::Redacted,
            ),
            (
                SummaryLineageRejection::UnauthorizedSource {
                    anchor_id: anchor_id.clone(),
                },
                SessionRetrievalOutcome::Denied,
            ),
            (
                SummaryLineageRejection::StaleSource {
                    anchor_id: anchor_id.clone(),
                },
                SessionRetrievalOutcome::Unavailable(
                    SessionRetrievalUnavailableCause::HydrationUnavailable,
                ),
            ),
            (
                SummaryLineageRejection::UnavailableSource {
                    anchor_id: anchor_id.clone(),
                },
                SessionRetrievalOutcome::Unavailable(
                    SessionRetrievalUnavailableCause::HydrationUnavailable,
                ),
            ),
            (
                SummaryLineageRejection::MissingSource {
                    anchor_id: anchor_id.clone(),
                },
                SessionRetrievalOutcome::Unavailable(
                    SessionRetrievalUnavailableCause::HydrationUnavailable,
                ),
            ),
            (
                SummaryLineageRejection::CycleSource {
                    anchor_id: anchor_id.clone(),
                },
                SessionRetrievalOutcome::Unavailable(
                    SessionRetrievalUnavailableCause::HydrationUnavailable,
                ),
            ),
        ] {
            let label = format!("{rejection:?}");
            assert_eq!(
                fresh(Page {
                    coverage: coverage(0, 0, 1, 0),
                    summary_rejections: vec![rejection],
                    ..Page::default()
                }),
                expected,
                "{label}"
            );
        }
    }

    #[test]
    fn ranked_pages_preserve_partial_coverage_continuation_and_freshness() {
        assert!(matches!(
            fresh(Page {
                coverage: coverage(1, 0, 2, 0),
                ranked: 1,
                ..Page::default()
            }),
            SessionRetrievalOutcome::Partial { omitted: 2, .. }
        ));
        assert!(matches!(
            fresh(Page {
                coverage: coverage(1, 0, 0, 0),
                ranked: 1,
                next_cursor: Some("cursor.next".to_owned()),
                ..Page::default()
            }),
            SessionRetrievalOutcome::Partial { omitted: 0, .. }
        ));
        let unavailable = |index| SummaryLineageRejection::UnavailableSource {
            anchor_id: anchor(index),
        };
        assert!(matches!(
            fresh(Page {
                coverage: coverage(1, 0, 1, 0),
                ranked: 1,
                summary_rejections: vec![unavailable(0), unavailable(1)],
                ..Page::default()
            }),
            SessionRetrievalOutcome::Partial { omitted: 2, .. }
        ));
        assert_eq!(
            outcome(
                Page {
                    coverage: coverage(1, 0, 0, 0),
                    ranked: 1,
                    ..Page::default()
                },
                SessionDataFreshness::Stored { generation_lag: 2 },
                SessionFreshnessPolicy::RequireFresh,
            ),
            SessionRetrievalOutcome::Stale {
                freshness: SessionDataFreshness::Stored { generation_lag: 2 }
            }
        );
        assert!(matches!(
            fresh(Page {
                coverage: coverage(1, 0, 0, 0),
                ranked: 1,
                ..Page::default()
            }),
            SessionRetrievalOutcome::Complete {
                freshness: SessionDataFreshness::Fresh,
                ..
            }
        ));
    }

    #[test]
    fn execution_refusals_keep_their_typed_outcome() {
        let accounting = SessionRetrievalBudgetAccountingV1 {
            limit: 1_024,
            observed: SessionRetrievalBudgetObservationV1::ConsumedWithMoreAvailable {
                units: 1_024,
            },
        };
        for (error, expected) in [
            (
                SessionTemporalExecutionError::WrongScope,
                SessionRetrievalOutcome::WrongScope,
            ),
            (
                SessionTemporalExecutionError::Stale { generation_lag: 3 },
                SessionRetrievalOutcome::Stale {
                    freshness: SessionDataFreshness::Stored { generation_lag: 3 },
                },
            ),
            (
                SessionTemporalExecutionError::Locked,
                SessionRetrievalOutcome::Locked,
            ),
            (
                SessionTemporalExecutionError::Redacted,
                SessionRetrievalOutcome::Redacted,
            ),
            (
                SessionTemporalExecutionError::Deleted,
                SessionRetrievalOutcome::Deleted,
            ),
            (
                SessionTemporalExecutionError::Denied,
                SessionRetrievalOutcome::Denied,
            ),
            (
                SessionTemporalExecutionError::Unavailable,
                SessionRetrievalOutcome::Unavailable(
                    SessionRetrievalUnavailableCause::AuthorityAbsent,
                ),
            ),
            // The store names the boundary it refused at and the numbers that
            // boundary counted; the service forwards both instead of
            // re-labelling every refusal as work-unit exhaustion.
            (
                SessionTemporalExecutionError::BudgetExhausted {
                    stage: SessionRetrievalBudgetStageV1::RecordReadExhausted,
                    accounting: Some(accounting),
                },
                SessionRetrievalOutcome::BudgetExhausted {
                    stage: SessionRetrievalBudgetStageV1::RecordReadExhausted,
                    accounting: Some(accounting),
                },
            ),
            (
                SessionTemporalExecutionError::Cancelled,
                SessionRetrievalOutcome::Cancelled,
            ),
        ] {
            let label = format!("{error:?}");
            assert_eq!(map_execution_error(error), expected, "{label}");
        }
    }

    #[test]
    fn cursor_refusals_split_into_scope_denial_refusal_and_unavailability() {
        for error in [
            CursorError::RootMismatch,
            CursorError::SessionMismatch,
            CursorError::WrongAccess,
            CursorError::TemporalModeMismatch,
            CursorError::GrainMismatch,
        ] {
            assert_eq!(
                map_kernel_error(TemporalKernelError::Cursor(error)),
                SessionRetrievalOutcome::WrongScope
            );
        }
        assert_eq!(
            map_kernel_error(TemporalKernelError::Cursor(CursorError::SortKeyMismatch)),
            SessionRetrievalOutcome::Denied
        );
        for error in [
            CursorError::Malformed,
            CursorError::Tampered,
            CursorError::WrongRequest,
        ] {
            assert_eq!(
                map_kernel_error(TemporalKernelError::Cursor(error)),
                SessionRetrievalOutcome::CursorRefused(CursorBindingMismatchV1::Foreign)
            );
        }
        for error in [
            CursorError::SchemaMismatch,
            CursorError::RankingMismatch,
            CursorError::ConfigurationMismatch,
            CursorError::GenerationMismatch,
            CursorError::SourceWatermarkMismatch,
            CursorError::ProjectionWatermarkMismatch,
            CursorError::IndexWatermarkMismatch,
            CursorError::SummaryWatermarkMismatch,
            CursorError::KeyIdMismatch,
            CursorError::KeyVersionMismatch,
            CursorError::InvalidKeyMaterial,
        ] {
            assert_eq!(
                map_kernel_error(TemporalKernelError::Cursor(error)),
                SessionRetrievalOutcome::Unavailable(
                    SessionRetrievalUnavailableCause::KernelRefused
                )
            );
        }
        assert_eq!(
            map_kernel_error(TemporalKernelError::Cursor(CursorError::KeyUnavailable)),
            SessionRetrievalOutcome::Unavailable(SessionRetrievalUnavailableCause::AuthorityAbsent)
        );
    }

    #[test]
    fn deadline_and_cancellation_remain_distinct_application_outcomes() {
        assert_eq!(
            map_kernel_error(TemporalKernelError::DeadlineExceeded),
            SessionRetrievalOutcome::TimedOut
        );
        assert_eq!(
            map_kernel_error(TemporalKernelError::Port(
                TemporalPortError::DeadlineExceeded,
            )),
            SessionRetrievalOutcome::TimedOut
        );
        assert_eq!(
            map_kernel_error(TemporalKernelError::Cancelled),
            SessionRetrievalOutcome::Cancelled
        );
    }

    #[test]
    fn structural_refusals_preserve_their_source() {
        for (error, expected) in [
            (
                TemporalKernelError::InvalidLimit,
                SessionRetrievalOutcome::BudgetExhausted {
                    stage: SessionRetrievalBudgetStageV1::KernelResultLimit,
                    accounting: None,
                },
            ),
            (
                TemporalKernelError::BudgetExceeded,
                SessionRetrievalOutcome::BudgetExhausted {
                    stage: SessionRetrievalBudgetStageV1::ExecutionWorkExhausted,
                    accounting: None,
                },
            ),
            (
                TemporalKernelError::Port(TemporalPortError::ParticipantLimitExceeded {
                    observed: 257,
                    maximum: 256,
                }),
                SessionRetrievalOutcome::CursorManifestLimitExceeded {
                    kind: CursorManifestLimitKindV1::Participants,
                    observed: 257,
                    maximum: 256,
                },
            ),
            (
                TemporalKernelError::Port(TemporalPortError::ParticipantManifestBytesExceeded {
                    observed: 4_097,
                    maximum: 4_096,
                }),
                SessionRetrievalOutcome::CursorManifestLimitExceeded {
                    kind: CursorManifestLimitKindV1::CanonicalBytes,
                    observed: 4_097,
                    maximum: 4_096,
                },
            ),
        ] {
            assert_eq!(map_kernel_error(error), expected);
        }
    }

    #[test]
    fn evidence_bearing_empty_execution_maps_to_complete_zero() {
        assert_eq!(
            map_execution_error(SessionTemporalExecutionError::Empty {
                freshness: SessionDataFreshness::Fresh,
            }),
            SessionRetrievalOutcome::CompleteZero {
                freshness: SessionDataFreshness::Fresh,
            }
        );
        assert_eq!(
            map_kernel_error(TemporalKernelError::Port(
                TemporalPortError::EmptyParticipantManifest,
            )),
            SessionRetrievalOutcome::Unavailable(SessionRetrievalUnavailableCause::AuthorityAbsent)
        );
    }

    #[test]
    fn partial_generation_empty_execution_is_never_an_authoritative_zero() {
        let freshness = SessionDataFreshness::Partial { generation_lag: 1 };
        assert_eq!(
            map_execution_error(SessionTemporalExecutionError::Empty { freshness }),
            SessionRetrievalOutcome::Partial {
                items: Vec::new(),
                freshness,
                omitted: 1,
                record_omitted: 0,
            }
        );
    }

    #[test]
    fn persisted_reset_and_unavailable_remain_distinct() {
        assert_eq!(
            map_kernel_error(TemporalKernelError::Port(
                TemporalPortError::ResetRequired {
                    resource: "session relation projection",
                },
            )),
            SessionRetrievalOutcome::ResetRequired
        );
        assert_eq!(
            map_kernel_error(TemporalKernelError::Port(TemporalPortError::Read {
                operation: "read temporal candidates",
                message: "unavailable".to_owned(),
            })),
            SessionRetrievalOutcome::Unavailable(SessionRetrievalUnavailableCause::ReadFailed)
        );
    }

    #[test]
    fn kernel_refusal_is_not_reported_as_a_missing_store() {
        assert_eq!(
            map_execution_error(SessionTemporalExecutionError::Kernel(
                TemporalKernelError::CandidateExportContract(
                    "temporal export repeated a hydration anchor".to_owned(),
                ),
            )),
            SessionRetrievalOutcome::Unavailable(SessionRetrievalUnavailableCause::KernelRefused)
        );
        assert_eq!(
            map_execution_error(SessionTemporalExecutionError::Unavailable),
            SessionRetrievalOutcome::Unavailable(SessionRetrievalUnavailableCause::AuthorityAbsent)
        );
    }

    #[test]
    fn candidate_cohort_cursor_mismatch_requires_cursorless_restart() {
        assert_eq!(
            map_kernel_error(TemporalKernelError::Cursor(
                CursorError::CandidateCohortMismatch,
            )),
            SessionRetrievalOutcome::CursorStale
        );
    }
}
