//! Exact-scope admission for verified code-graph projection reads.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use thiserror::Error;
use tracedecay_code_index::graph_projection::{
    CodeGraphInteractiveReader, CodeGraphProjectionError, CodeGraphProjectionStore,
    CodeGraphReadinessRequirement, InteractiveCatalogReaderLeaseV1,
};
pub use tracedecay_contracts::retrieval::CodeGraphReadFreshnessV1;
use tracedecay_contracts::{
    ApplicationOperation, CancellationSignal, Deadline, RequestAdmission, RequestContext,
    RequestId, ResolvedScope,
};
use tracedecay_domain::errors::TraceDecayError;
use tracedecay_domain::{
    ApplicationProblemDetailV1, CodeGenerationId, SanitizedCodeFileV1, UtcMicros,
};
use tracedecay_graph_db::GraphCancellation;

const CODE_GRAPH_PARKED_REASON: &str = "code-graph-parked";

#[derive(Clone, Debug, Error, Eq, PartialEq)]
pub enum CodeGraphReadError {
    #[error("the exact project code-graph registry is missing")]
    MissingRegistry,
    #[error("the exact project code graph is unavailable: {detail}")]
    Unavailable { detail: String },
    /// The graph's released engine or catalog was still warming again when
    /// the read's budget ran out; it needs `retry_after_millis` more.
    #[error(
        "the exact project code graph is warming again after a release; retry after \
         {retry_after_millis}ms"
    )]
    Rewarming { retry_after_millis: u64 },
    /// The serving generation's graph is refused for that generation's
    /// lifetime; a retry answers the same until another generation seals.
    #[error("the exact project code graph is refused for this generation: {detail}")]
    Refused { detail: String },
    #[error("the exact project code graph requires reset: {detail}")]
    ResetRequired { detail: String },
    /// The worktree's code index is parked until the operator applies
    /// `remedy`; no wake retries it, so repeating the read cannot help.
    #[error("the exact project code index is parked: {cause}; remedy: {remedy}")]
    Parked {
        cause: String,
        remedy: String,
        retries_on_wake: bool,
    },
    #[error("the requested code-graph generation is stale: {detail}")]
    Stale { detail: String },
    #[error("the code-graph read was cancelled")]
    Cancelled,
    #[error("the code-graph read timed out")]
    TimedOut,
    #[error("the code-graph read exceeded its budget: {detail}")]
    BudgetExhausted { detail: String },
    #[error("the code-graph read is not authorized")]
    Denied,
    #[error("the code-graph read request is invalid: {detail}")]
    InvalidRequest { detail: String },
    #[error("the verified code-graph projection is corrupt: {detail}")]
    Corrupt { detail: String },
}

/// Read and incomplete-evidence refusals remain typed until the host chooses
/// its public outcome; other query and source failures keep their runtime cause.
#[derive(Debug, Error)]
pub enum GraphQueryError {
    #[error(transparent)]
    Read(#[from] CodeGraphReadError),
    /// A query could not establish complete evidence. Hosts classify this
    /// variant; the reason code is retained only for the outbound runtime error.
    #[error("{detail}")]
    EvidenceUnavailable {
        reason_code: &'static str,
        detail: String,
    },
    #[error(transparent)]
    Runtime(#[from] TraceDecayError),
}

pub type GraphQueryResult<T> = Result<T, GraphQueryError>;

impl From<CodeGraphProjectionError> for GraphQueryError {
    fn from(error: CodeGraphProjectionError) -> Self {
        Self::Read(map_projection_error(error))
    }
}

/// The outbound adapter for hosts that still return the runtime error contract.
impl From<GraphQueryError> for TraceDecayError {
    fn from(error: GraphQueryError) -> Self {
        match error {
            GraphQueryError::Read(error) => map_code_graph_read_runtime_error(error),
            GraphQueryError::EvidenceUnavailable {
                reason_code,
                detail,
            } => Self::project_route(reason_code, false, detail),
            GraphQueryError::Runtime(error) => error,
        }
    }
}

/// Whether an optional read may start or await the graph's existing re-warm.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CodeGraphOpenPolicy {
    #[default]
    AwaitRewarm,
    /// Use only already resident data; never start or await a re-warm.
    ResidentOnly,
}

#[derive(Clone)]
pub struct CodeGraphReadRequest<'a> {
    pub context: &'a RequestContext,
    pub observed_at: UtcMicros,
    pub cancellation: Arc<dyn GraphCancellation>,
    pub readiness: CodeGraphReadinessRequirement,
    pub open_policy: CodeGraphOpenPolicy,
    pub deadline: Option<Deadline>,
    pub live_cancellation: Option<&'a CancellationSignal>,
}

impl<'a> CodeGraphReadRequest<'a> {
    pub fn new(
        context: &'a RequestContext,
        observed_at: UtcMicros,
        cancellation: Arc<dyn GraphCancellation>,
    ) -> Self {
        Self {
            context,
            observed_at,
            cancellation,
            readiness: CodeGraphReadinessRequirement::Catalog,
            open_policy: CodeGraphOpenPolicy::AwaitRewarm,
            deadline: None,
            live_cancellation: None,
        }
    }

    pub fn with_readiness(mut self, readiness: CodeGraphReadinessRequirement) -> Self {
        self.readiness = readiness;
        self
    }

    pub fn with_open_policy(mut self, policy: CodeGraphOpenPolicy) -> Self {
        self.open_policy = policy;
        self
    }

    pub fn with_deadline(mut self, deadline: Deadline) -> Self {
        self.deadline = Some(deadline);
        self
    }

    pub fn with_live_cancellation(mut self, cancellation: &'a CancellationSignal) -> Self {
        self.live_cancellation = Some(cancellation);
        self
    }

    pub fn from_context(context: &'a RequestContext, observed_at: UtcMicros) -> Self {
        Self::new(context, observed_at, request_graph_cancellation(context))
    }
}

pub type CodeGraphReadFuture<'a> =
    Pin<Box<dyn Future<Output = Result<VerifiedCodeGraphRead, CodeGraphReadError>> + Send + 'a>>;

pub type SanitizedGraphSourceFuture =
    Pin<Box<dyn Future<Output = Result<String, CodeGraphReadError>> + Send>>;
pub type SanitizedGraphSourceReader =
    Arc<dyn Fn(SanitizedCodeFileV1) -> SanitizedGraphSourceFuture + Send + Sync>;

pub trait CodeGraphProjectionReadPort: Send + Sync {
    fn open<'a>(&'a self, request: CodeGraphReadRequest<'a>) -> CodeGraphReadFuture<'a>;
}

#[derive(Clone)]
pub struct CodeGraphReadAdmissionRequest<'a> {
    pub operation: &'a ApplicationOperation,
    pub request_id: RequestId,
    pub deadline: Deadline,
    pub cancellation: &'a CancellationSignal,
    pub observed_at: UtcMicros,
}

impl<'a> CodeGraphReadAdmissionRequest<'a> {
    pub fn new(
        operation: &'a ApplicationOperation,
        request_id: RequestId,
        deadline: Deadline,
        cancellation: &'a CancellationSignal,
        observed_at: UtcMicros,
    ) -> Self {
        Self {
            operation,
            request_id,
            deadline,
            cancellation,
            observed_at,
        }
    }
}

pub type CodeGraphReadAdmissionFuture<'a> =
    Pin<Box<dyn Future<Output = Result<RequestContext, CodeGraphReadError>> + Send + 'a>>;

/// Canonical admission boundary shared by every code-graph transport.
/// Implementations retain exact project/source authorization and build the
/// request context from the supplied operation and live transport controls.
pub trait CodeGraphReadAdmissionPort: Send + Sync {
    fn admit<'a>(
        &'a self,
        request: CodeGraphReadAdmissionRequest<'a>,
    ) -> CodeGraphReadAdmissionFuture<'a>;
}

impl<T> CodeGraphReadAdmissionPort for Arc<T>
where
    T: CodeGraphReadAdmissionPort + ?Sized,
{
    fn admit<'a>(
        &'a self,
        request: CodeGraphReadAdmissionRequest<'a>,
    ) -> CodeGraphReadAdmissionFuture<'a> {
        (**self).admit(request)
    }
}

impl<T> CodeGraphProjectionReadPort for Arc<T>
where
    T: CodeGraphProjectionReadPort + ?Sized,
{
    fn open<'a>(&'a self, request: CodeGraphReadRequest<'a>) -> CodeGraphReadFuture<'a> {
        (**self).open(request)
    }
}

#[derive(Clone)]
pub struct VerifiedCodeGraphRead {
    scope: ResolvedScope,
    store: Arc<CodeGraphProjectionStore>,
    freshness: CodeGraphReadFreshnessV1,
    pub(crate) sanitized_source: Option<SanitizedGraphSourceReader>,
    _catalog_retain: Option<Arc<InteractiveCatalogReaderLeaseV1>>,
}

impl std::fmt::Debug for VerifiedCodeGraphRead {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VerifiedCodeGraphRead")
            .field("scope", &self.scope)
            .field("generation", self.generation())
            .field("freshness", &self.freshness)
            .finish_non_exhaustive()
    }
}

impl VerifiedCodeGraphRead {
    pub fn new(
        scope: ResolvedScope,
        store: Arc<CodeGraphProjectionStore>,
        freshness: CodeGraphReadFreshnessV1,
        catalog_retain: Option<Arc<InteractiveCatalogReaderLeaseV1>>,
    ) -> Result<Self, CodeGraphReadError> {
        scope
            .validate()
            .map_err(|error| CodeGraphReadError::InvalidRequest {
                detail: error.to_string(),
            })?;
        Ok(Self {
            scope,
            store,
            freshness,
            sanitized_source: None,
            _catalog_retain: catalog_retain,
        })
    }

    pub fn with_sanitized_source(mut self, reader: SanitizedGraphSourceReader) -> Self {
        self.sanitized_source = Some(reader);
        self
    }

    pub fn scope(&self) -> &ResolvedScope {
        &self.scope
    }

    pub fn freshness(&self) -> CodeGraphReadFreshnessV1 {
        self.freshness
    }

    pub fn generation(&self) -> &CodeGenerationId {
        self.store.generation()
    }

    pub fn store(&self) -> &Arc<CodeGraphProjectionStore> {
        &self.store
    }

    pub fn reader(
        &self,
        context: &RequestContext,
        observed_at: UtcMicros,
    ) -> Result<CodeGraphInteractiveReader, CodeGraphReadError> {
        self.reader_with_cancellation(context, observed_at, request_graph_cancellation(context))
    }

    #[tracing::instrument(name = "usecases.graph.reader", level = "trace", skip_all)]
    pub fn reader_with_cancellation(
        &self,
        context: &RequestContext,
        observed_at: UtcMicros,
        cancellation: Arc<dyn GraphCancellation>,
    ) -> Result<CodeGraphInteractiveReader, CodeGraphReadError> {
        context.validate().map_err(|_| CodeGraphReadError::Denied)?;
        // Checkout identity, not label equality: this read may be bound to
        // the scope retained at project open while the request scope was
        // resolved against live HEAD; a branch-label move between the two
        // must not deny the exact checkout its own graph.
        if !context.scope().identifies_same_checkout(&self.scope) {
            return Err(CodeGraphReadError::Denied);
        }
        match context.admission_at(observed_at) {
            RequestAdmission::Admitted => {}
            RequestAdmission::Cancelled => return Err(CodeGraphReadError::Cancelled),
            RequestAdmission::TimedOut => return Err(CodeGraphReadError::TimedOut),
            RequestAdmission::GrantExpired => return Err(CodeGraphReadError::Denied),
        }
        self.store
            .interactive_reader_with_cancellation(self.store.generation(), cancellation)
            .map_err(map_projection_error)
    }
}

struct RequestGraphCancellation {
    cancelled: bool,
}

struct LiveApplicationGraphCancellation(CancellationSignal);

impl GraphCancellation for LiveApplicationGraphCancellation {
    fn is_cancelled(&self) -> bool {
        self.0.is_cancelled()
    }
}

pub fn application_graph_cancellation(
    cancellation: &CancellationSignal,
) -> Arc<dyn GraphCancellation> {
    Arc::new(LiveApplicationGraphCancellation(cancellation.clone()))
}

impl GraphCancellation for RequestGraphCancellation {
    fn is_cancelled(&self) -> bool {
        self.cancelled
    }
}

pub fn request_graph_cancellation(context: &RequestContext) -> Arc<dyn GraphCancellation> {
    Arc::new(RequestGraphCancellation {
        cancelled: context.cancellation().is_cancelled(),
    })
}

pub fn map_projection_error(error: CodeGraphProjectionError) -> CodeGraphReadError {
    match error {
        CodeGraphProjectionError::Cancelled => CodeGraphReadError::Cancelled,
        CodeGraphProjectionError::DeadlineExceeded => CodeGraphReadError::TimedOut,
        CodeGraphProjectionError::Contract(detail) => CodeGraphReadError::InvalidRequest { detail },
        stale @ (CodeGraphProjectionError::GenerationMismatch
        | CodeGraphProjectionError::RecoveredGenerationMismatch { .. }) => {
            CodeGraphReadError::Stale {
                detail: stale.to_string(),
            }
        }
        CodeGraphProjectionError::ResetRequired(detail) => {
            CodeGraphReadError::ResetRequired { detail }
        }
        corrupt @ (CodeGraphProjectionError::ProjectionMismatch { .. }
        | CodeGraphProjectionError::Corrupt(_)) => CodeGraphReadError::Corrupt {
            detail: corrupt.to_string(),
        },
        CodeGraphProjectionError::Unavailable(detail) => CodeGraphReadError::Unavailable { detail },
        budget @ CodeGraphProjectionError::BudgetExhausted { .. } => {
            CodeGraphReadError::BudgetExhausted {
                detail: budget.to_string(),
            }
        }
        unavailable @ (CodeGraphProjectionError::Conflict { .. }
        | CodeGraphProjectionError::DurabilityUncertain(_)
        | CodeGraphProjectionError::Closed) => CodeGraphReadError::Unavailable {
            detail: unavailable.to_string(),
        },
    }
}

/// Render a typed graph refusal for an outbound runtime-error boundary.
pub fn map_code_graph_read_runtime_error(error: CodeGraphReadError) -> TraceDecayError {
    match error {
        CodeGraphReadError::ResetRequired { detail } => TraceDecayError::ResetRequired {
            authority: "verified code graph".to_owned(),
            reason: detail,
        },
        CodeGraphReadError::Parked {
            cause,
            remedy,
            retries_on_wake,
        } => TraceDecayError::project_route_with_detail(
            CODE_GRAPH_PARKED_REASON,
            false,
            ApplicationProblemDetailV1::Parked {
                cause,
                remedy,
                retries_on_wake,
            },
        ),
        // Route readers keep treating it as the retryable unavailable graph.
        CodeGraphReadError::Rewarming { retry_after_millis } => {
            TraceDecayError::project_route_with_detail(
                "code-graph-unavailable",
                true,
                ApplicationProblemDetailV1::CodeGraphRewarming { retry_after_millis },
            )
        }
        error => TraceDecayError::ProjectRoute {
            reason_code: match &error {
                CodeGraphReadError::MissingRegistry => "code-graph-registry-missing",
                CodeGraphReadError::Unavailable { .. } | CodeGraphReadError::Rewarming { .. } => {
                    "code-graph-unavailable"
                }
                CodeGraphReadError::Refused { .. } => "code-graph-refused",
                CodeGraphReadError::Stale { .. } => "code-graph-stale",
                CodeGraphReadError::Cancelled => "code-graph-cancelled",
                CodeGraphReadError::TimedOut => "code-graph-timed-out",
                CodeGraphReadError::BudgetExhausted { .. } => "code-graph-budget-exhausted",
                CodeGraphReadError::Denied => "code-graph-denied",
                CodeGraphReadError::InvalidRequest { .. } => "code-graph-invalid-request",
                CodeGraphReadError::Corrupt { .. } => "code-graph-corrupt",
                CodeGraphReadError::ResetRequired { .. } => "code-graph-reset-required",
                CodeGraphReadError::Parked { .. } => CODE_GRAPH_PARKED_REASON,
            }
            .to_owned(),
            retryable: matches!(
                &error,
                CodeGraphReadError::MissingRegistry
                    | CodeGraphReadError::Unavailable { .. }
                    | CodeGraphReadError::Stale { .. }
                    | CodeGraphReadError::TimedOut
            ),
            detail: error.to_string(),
            typed_detail: None,
        },
    }
}
