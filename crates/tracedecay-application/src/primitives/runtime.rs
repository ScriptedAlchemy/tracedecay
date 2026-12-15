//! Owned, daemon-reachable dispatch for the closed application primitive set.
//!
//! This module composes existing application ports. It never calls an MCP,
//! CLI, HTTP, or handler registry and it opens no store or policy authority.

use std::collections::BTreeSet;
use std::future::Future;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::time::Instant;

use serde::Serialize;
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tracedecay_contracts::code_index_freshness::CodeIndexConvergenceParkedV1;
use tracedecay_contracts::retrieval::grep_analysis::PrimitiveCoverageV1;
use tracedecay_contracts::retrieval::{
    AffectedFileTestsPrimitiveResultV1, HealthDeltaRequest, HealthDeltaResult,
    OperationalRetrievalPort, PrimitiveInvocation, PrimitiveRequest, PrimitiveSupportGap,
    RetrievalPortContext, RetrievalPortOutcome, SessionRetrievalBudgetStageV1,
    SessionRetrievalStructuralRefusalV1, SourceLinesRequest, SourceReadPortContext,
    SourceReadPortOutcome, SourceReadPrimitivePort, SourceRetrievalPort, SymbolGraphItem,
    SymbolGraphPage, SymbolGraphPortContext, SymbolGraphPortOutcome, SymbolGraphPrimitivePort,
    TemporalRetrievalPort, TestMapPrimitiveResultV1, TestPrimitivePort, TestPrimitivePortContext,
    TestPrimitivePortOutcome,
};
use tracedecay_contracts::{
    ApplicationContractError, ApplicationEnvelope, ApplicationOperation, ApplicationOutcome,
    ApplicationProblem, ApplicationProblemDetailV1, ApplicationProblemEnvelope,
    ApplicationProblemKind, ApplicationResult, AuthorityReceipt, CancellationObservation,
    CancellationStage, CoverageCompleteness, CoverageDomainState, DiagnosticsSearchedTsconfigV1,
    EvidenceCoverage, EvidenceDomain, EvidencePacket, FreshnessState, LegalAction, Omission,
    OmissionReason, OpaqueCursor, OperationBudgetUsage, OperationReceipt, OperationTermination,
    PageCursor, PageRequest, PageState, PolicyDecisionRef, RequestAdmission, RequestContext,
    RequestCostReceiptV1, ResolvedScope, RetrievalEvidence, RetryDirective, SafeDiagnostic,
    TemporalState,
};
use tracedecay_domain::text::forward_slash_path;
use tracedecay_domain::{
    CodeGenerationId, CommitId, ComponentVersion, CursorBindingMismatchV1, UtcMicros,
};
use tracedecay_tool_catalog::SortContractId;
use url::Url;

use super::concrete::SourceReadAdapter;
use super::symbol_graph::{CanonicalSymbolGraphAdapter, SymbolGraphCursorPort};
use crate::ProjectSourceAccessSnapshot;
use crate::code_index::CodeIndexIgnoredDependencyAdmissionPortV1;
use crate::diagnostics_producer::{
    CompilerProducerRunV1, SearchedTsconfigV1, TypeScriptDiagnosticsAvailabilityV1,
    TypeScriptProducerStatusHandleV1, TypeScriptProjectCheckV1,
    typescript_diagnostics_availability,
};
use crate::managed_test_runs::{
    ManagedTestRunCurrentScope, ManagedTestRunReadOutcome, ManagedTestRunStaleReason,
    managed_test_run_source_refusal,
};
use tracedecay_contracts::feedback::TestResultsResultV1;
use tracedecay_global_db::{
    ManagedTestRunOutcomeV1, ManagedTestRunRecordV1, RegisteredGlobalDbLeaseV1,
};
use tracedecay_runtime_core::db::Database;

const MAX_OPERATION_OUTPUT_BYTES: usize = 1_048_576;
const MAX_ADMITTED_ROOT_URI_BYTES: usize = 4_096;
const MAX_CONCURRENT_PRIMITIVES: usize = 32;
/// [`SafeDiagnostic`] refuses messages longer than this; producer-reported
/// text is folded and cut to fit before it becomes a problem message.
const MAX_SAFE_DIAGNOSTIC_MESSAGE_BYTES: usize = 512;

/// Validated once per process rather than on every paged primitive result.
static PRIMITIVE_SORT_CONTRACT: LazyLock<SortContractId> = LazyLock::new(|| {
    SortContractId::new("sort.application.retrieval.stable")
        .unwrap_or_else(|_| panic!("static primitive sort contract is valid"))
});

type PrimitiveResult<T> = Result<ApplicationResult<T>, ApplicationContractError>;

macro_rules! value_or_problem {
    ($result:expr, $context:expr, $operation:expr) => {
        match $result {
            Ok(value) => value,
            Err(_) => return contract_problem($context, $operation),
        }
    };
}

macro_rules! dispatch_symbol {
    ($runtime:expr, $context:expr, $operation:expr, $observed_at:expr, $request:expr, $method:ident, $domain:expr) => {{
        let outcome = $runtime
            .project_runtime
            .symbol_graph
            .$method(
                symbol_context($context, $operation, $observed_at),
                &$request,
            )
            .await;
        symbol_outcome(&$runtime.access, $context, $operation, $domain, outcome)
    }};
}

macro_rules! dispatch_extended {
    ($runtime:expr, $context:expr, $operation:expr, $observed_at:expr, $request:expr, $method:ident) => {{
        let started = Instant::now();
        let outcome = $runtime
            .project_runtime
            .extended
            .$method(retrieval_context($context, $operation), &$request)
            .await
            .with_port_elapsed(started.elapsed());
        retrieval_outcome(
            &$runtime.access,
            $context,
            $operation,
            outcome,
            $observed_at,
        )
    }};
}

pub type PrimitiveDispatchFuture<'a> =
    Pin<Box<dyn Future<Output = PrimitiveResult<Value>> + Send + 'a>>;

pub type ExtendedPrimitiveFuture<'a, T> =
    Pin<Box<dyn Future<Output = RetrievalPortOutcome<T>> + Send + 'a>>;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ManagedTestRunCurrentIdentity {
    pub head_commit_id: CommitId,
    pub code_generation_id: CodeGenerationId,
}

pub type ManagedTestRunCurrentIdentityFuture<'a> = Pin<
    Box<
        dyn Future<Output = Result<ManagedTestRunCurrentIdentity, ApplicationContractError>>
            + Send
            + 'a,
    >,
>;

pub trait ManagedTestRunCurrentScopePort: Send + Sync {
    fn current_identity(&self) -> ManagedTestRunCurrentIdentityFuture<'_>;
}

/// Authenticated continuation over one retained managed run's result list.
/// The cursor binds the run and the code generation it ran against.
pub trait ManagedTestResultCursorPort: Send + Sync {
    /// The cursor resuming at `offset` under pages of `page_size`; `None`
    /// when the authority cannot mint one for this request.
    fn encode(
        &self,
        context: &RequestContext,
        operation_id: &str,
        generation: &CodeGenerationId,
        page_size: u32,
        offset: usize,
    ) -> Option<OpaqueCursor>;

    /// The offset `cursor` resumes at, or the refusal a cursor minted for
    /// another request, run, or page size receives (`None` when the cursor is
    /// merely stale).
    fn decode(
        &self,
        cursor: &OpaqueCursor,
        context: &RequestContext,
        operation_id: &str,
        generation: &CodeGenerationId,
        page_size: u32,
    ) -> Result<usize, Option<CursorBindingMismatchV1>>;
}

/// The durable managed test-run record `test_results` reads, and the cursor
/// authority its result pages continue under.
#[derive(Clone)]
pub struct RetainedManagedTestRuns {
    pub store: RegisteredGlobalDbLeaseV1,
    pub cursors: Arc<dyn ManagedTestResultCursorPort>,
}

impl RetainedManagedTestRuns {
    /// Where `page` resumes in a run's `available` results, or the refusal
    /// of a cursor this request, run, and generation did not issue.
    fn resume_offset(
        &self,
        page: &PageRequest,
        context: &RequestContext,
        operation_id: &str,
        generation: &CodeGenerationId,
        available: usize,
    ) -> Result<usize, Option<CursorBindingMismatchV1>> {
        let Some(cursor) = page.cursor.as_ref() else {
            return Ok(0);
        };
        let offset =
            self.cursors
                .decode(cursor, context, operation_id, generation, page.page_size)?;
        if offset > available {
            return Err(Some(CursorBindingMismatchV1::Foreign));
        }
        Ok(offset)
    }

    /// The cursor continuing after `end`, absent once the page reached the end.
    fn next_cursor(
        &self,
        context: &RequestContext,
        operation_id: &str,
        generation: &CodeGenerationId,
        page_size: u32,
        end: usize,
        available: usize,
    ) -> Result<Option<OpaqueCursor>, ()> {
        if end >= available {
            return Ok(None);
        }
        self.cursors
            .encode(context, operation_id, generation, page_size, end)
            .map(Some)
            .ok_or(())
    }
}

pub type CodeIndexConvergenceParkFuture<'a> =
    Pin<Box<dyn Future<Output = Option<CodeIndexConvergenceParkedV1>> + Send + 'a>>;

/// The convergence park status and doctor read for a mounted worktree.
pub trait CodeIndexConvergenceParkPortV1: Send + Sync {
    /// The park recorded for `project_root` that no ordinary wake retries,
    /// so only the operator's remedy can let the index converge.
    fn terminal_convergence_park<'a>(
        &'a self,
        project_root: &'a Path,
    ) -> CodeIndexConvergenceParkFuture<'a>;
}

// The extended-primitive wire pairs live at the application boundary
// (`tracedecay_contracts::retrieval`) so the catalog contribution can
// register their schema bodies; this runtime re-exports them for its callers.
pub use tracedecay_contracts::retrieval::{
    CallChainPrimitiveRequest, CallChainPrimitiveResult, DiagnosticPrimitiveRecord,
    DiagnosticsPrimitiveRequest, DiagnosticsPrimitiveResult, DiagnosticsPrimitiveScope,
    FileDependentsPrimitiveRequest, FileDependentsPrimitiveResult, ModuleApiPrimitiveRequest,
    ModuleApiPrimitiveResult, QualifiedNamePrimitiveRequest, QualifiedNamePrimitiveResult,
    SourceBodyPrimitiveRequest, SourceBodyPrimitiveResult, SourceOutlinePrimitiveRequest,
    SourceOutlinePrimitiveResult, StorageStatusHistoryPointV1, StorageStatusPrimitiveRequest,
    StorageStatusPrimitiveResult,
};

/// Typed extension over existing query/source/system services. Every method is
/// independently callable; no operation string or untyped parameter bag is
/// accepted.
pub trait ExtendedPrimitivePort: Send + Sync {
    fn qualified_name<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a QualifiedNamePrimitiveRequest,
    ) -> ExtendedPrimitiveFuture<'a, QualifiedNamePrimitiveResult>;

    fn call_chain<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CallChainPrimitiveRequest,
    ) -> ExtendedPrimitiveFuture<'a, CallChainPrimitiveResult>;

    fn file_dependents<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a FileDependentsPrimitiveRequest,
    ) -> ExtendedPrimitiveFuture<'a, FileDependentsPrimitiveResult>;

    fn source_body<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a SourceBodyPrimitiveRequest,
    ) -> ExtendedPrimitiveFuture<'a, SourceBodyPrimitiveResult>;

    fn source_outline<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a SourceOutlinePrimitiveRequest,
    ) -> ExtendedPrimitiveFuture<'a, SourceOutlinePrimitiveResult>;

    fn module_api<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a ModuleApiPrimitiveRequest,
    ) -> ExtendedPrimitiveFuture<'a, ModuleApiPrimitiveResult>;

    fn health_delta<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a HealthDeltaRequest,
    ) -> ExtendedPrimitiveFuture<'a, HealthDeltaResult>;

    fn storage_status<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a StorageStatusPrimitiveRequest,
    ) -> ExtendedPrimitiveFuture<'a, StorageStatusPrimitiveResult>;

    fn diagnostics<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a DiagnosticsPrimitiveRequest,
    ) -> ExtendedPrimitiveFuture<'a, DiagnosticsPrimitiveResult>;
}

/// Object-safe asynchronous facade retained and called directly by the daemon.
pub trait PrimitiveDispatch: Send + Sync {
    fn dispatch(
        &self,
        invocation: PrimitiveInvocation,
        context: RequestContext,
        observed_at: UtcMicros,
    ) -> PrimitiveDispatchFuture<'_>;
}

/// Owned production authorities supplied by the daemon project-open path.
///
/// The Arc fields are the existing graph/query/source/cursor/test services.
/// This is an ownership boundary, not a locator:
/// every dependency is explicit and no authority can be discovered at call
/// time.
#[derive(Clone)]
struct PrimitiveProjectServices {
    pub symbol_graph: Arc<dyn SymbolGraphPrimitivePort + Send + Sync>,
    pub source: Arc<dyn SourceReadPrimitivePort + Send + Sync>,
    pub tests: Arc<dyn TestPrimitivePort + Send + Sync>,
    pub temporal: Arc<dyn TemporalRetrievalPort + Send + Sync>,
    pub source_lines: Arc<dyn SourceRetrievalPort + Send + Sync>,
    pub health: Arc<dyn OperationalRetrievalPort + Send + Sync>,
    pub extended: Arc<dyn ExtendedPrimitivePort>,
}

/// Cloneable owned runtime retained by the daemon for one admitted root.
#[derive(Clone)]
pub struct OwnedPrimitiveRuntime {
    project_runtime: PrimitiveProjectServices,
    scope: ResolvedScope,
    access: ProjectSourceAccessSnapshot,
    admitted_root_uri: String,
    /// The filesystem root `admitted_root_uri` names; diagnostics reads probe
    /// the producer state here when no publication exists.
    admitted_project_root: PathBuf,
    /// This owner's TypeScript producer status; diagnostics reads that find no
    /// publication describe it, never another owner's run at the same path.
    compiler_status: TypeScriptProducerStatusHandleV1,
    test_runs: RetainedManagedTestRuns,
    test_run_scope: Arc<dyn ManagedTestRunCurrentScopePort>,
    convergence_park: Arc<dyn CodeIndexConvergenceParkPortV1>,
    capacity: PrimitiveCapacity,
}

#[derive(Clone)]
struct PrimitiveCapacity {
    permits: Arc<Semaphore>,
}

impl PrimitiveCapacity {
    fn new(maximum_concurrent: usize) -> Self {
        Self {
            permits: Arc::new(Semaphore::new(maximum_concurrent)),
        }
    }

    fn try_acquire(&self) -> Option<OwnedSemaphorePermit> {
        Arc::clone(&self.permits).try_acquire_owned().ok()
    }
}

/// Teardown owner retained by central project-open.
///
/// Dropping this value releases the dispatch facade and every Arc-backed
/// project primitive authority together. The database and Arc-backed ports
/// keep the exact project-open owners alive for the same lifetime as dispatch.
#[derive(Clone)]
pub struct PrimitiveProjectRuntime {
    database: Database,
    dispatch: Arc<OwnedPrimitiveRuntime>,
}

/// Replace the mount-time authority carried by an owned primitive result with
/// the authority revalidated immediately before publication.
pub fn reauthorize_primitive_evidence(
    result: &mut ApplicationResult<Value>,
    authority: AuthorityReceipt,
) -> bool {
    let Ok(envelope) = result else {
        return true;
    };
    if authority.validate_for(&envelope.scope).is_err() {
        return false;
    }
    let ApplicationOutcome::Evidence(evidence) = &mut envelope.outcome else {
        return false;
    };
    evidence.authority = authority;
    true
}

impl PrimitiveProjectRuntime {
    pub fn dispatch(&self) -> Arc<dyn PrimitiveDispatch> {
        self.dispatch.clone()
    }

    pub fn database(&self) -> &Database {
        &self.database
    }

    pub fn compiler_status(&self) -> TypeScriptProducerStatusHandleV1 {
        self.dispatch.compiler_status.clone()
    }

    pub(super) fn validate_reopen(
        &self,
        database: &Database,
        session_db: &RegisteredGlobalDbLeaseV1,
        access: &ProjectSourceAccessSnapshot,
        admitted_root_uri: &str,
    ) -> Result<bool, ApplicationContractError> {
        // Request admission checks each renewed grant; its expiry is not
        // part of the retained source/configuration authority.
        let retained = &self.dispatch.access;
        let sessions = &self.dispatch.test_runs.store;
        if self.database.canonical_database_path() != database.canonical_database_path()
            || self.database.opened_file_identity() != database.opened_file_identity()
            || sessions.binding() != session_db.binding()
            || sessions.verified_locator() != session_db.verified_locator()
            || self.dispatch.admitted_root_uri != admitted_root_uri
            || retained.scope != access.scope
            || retained.requester != access.requester
            || retained.binding != access.binding
        {
            return Err(ApplicationContractError::Inconsistent {
                field: "retained application primitive authority",
            });
        }
        Ok(
            retained.configuration_revision == access.configuration_revision
                && retained.configuration_digest == access.configuration_digest
                && retained.configuration_provenance_digest
                    == access.configuration_provenance_digest
                && retained.effective_capabilities == access.effective_capabilities,
        )
    }

    /// Install one complete configuration-bound facade after preparing it
    /// outside the registry lock. The captured dispatch fences a concurrent
    /// reopen, so a delayed preparation cannot restore older authority.
    pub fn reconcile_reopen(
        &mut self,
        captured: &Self,
        replacement: &Self,
    ) -> Result<(), ApplicationContractError> {
        if self.validate_reopen(
            &replacement.database,
            &replacement.dispatch.test_runs.store,
            &replacement.dispatch.access,
            &replacement.dispatch.admitted_root_uri,
        )? {
            return Ok(());
        }
        if !Arc::ptr_eq(&self.dispatch, &captured.dispatch) {
            return Err(ApplicationContractError::Inconsistent {
                field: "application primitive authority changed during reopen",
            });
        }
        let mut dispatch = (*replacement.dispatch).clone();
        // The store owner survives route eviction. Its producer publication
        // fence and in-flight operation capacity survive this facade refresh
        // too; only the configuration-bound ports and access are replaced.
        dispatch.compiler_status = self.dispatch.compiler_status.clone();
        dispatch.capacity = self.dispatch.capacity.clone();
        self.dispatch = Arc::new(dispatch);
        Ok(())
    }
}

impl PrimitiveDispatch for OwnedPrimitiveRuntime {
    fn dispatch(
        &self,
        invocation: PrimitiveInvocation,
        context: RequestContext,
        observed_at: UtcMicros,
    ) -> PrimitiveDispatchFuture<'_> {
        self.dispatch_invocation(invocation, context, observed_at)
    }
}

impl OwnedPrimitiveRuntime {
    fn dispatch_invocation(
        &self,
        invocation: PrimitiveInvocation,
        context: RequestContext,
        observed_at: UtcMicros,
    ) -> PrimitiveDispatchFuture<'_> {
        Box::pin(tracing::Instrument::instrument(
            async move {
                if invocation.request.application_operation()?.as_ref()
                    != Some(&invocation.operation)
                {
                    return invalid_request(&context, &invocation.operation);
                }
                if let Some(problem) = admission_problem(
                    &self.scope,
                    &self.access,
                    &context,
                    &invocation.operation,
                    observed_at,
                )? {
                    return Ok(Err(problem));
                }
                let Some(_permit) = self.capacity.try_acquire() else {
                    return saturated(&context, &invocation.operation);
                };
                let reads_code_index = reads_code_index(&invocation.request);
                let result = dispatch_admitted(self, invocation, context, observed_at).await?;
                match result {
                    Err(refusal)
                        if reads_code_index
                            && refusal.problem.kind == ApplicationProblemKind::Unavailable
                            && refusal.problem.retryable =>
                    {
                        self.parked_refusal(refusal).await
                    }
                    result => Ok(result),
                }
            },
            tracing::trace_span!("usecases.primitives.execute"),
        ))
    }
}

impl OwnedPrimitiveRuntime {
    /// A code-index read refused as retryable while the worktree is parked
    /// would be retried forever: nothing converges until the operator acts.
    /// The park's typed cause and remedy replace the generic refusal.
    async fn parked_refusal(&self, refusal: ApplicationProblemEnvelope) -> PrimitiveResult<Value> {
        let Some(parked) = self
            .convergence_park
            .terminal_convergence_park(&self.admitted_project_root)
            .await
        else {
            return Ok(Err(refusal));
        };
        Ok(Err(ApplicationProblemEnvelope::new(
            refusal.contract,
            refusal.request_id,
            ApplicationProblem::from_detail(ApplicationProblemDetailV1::Parked {
                cause: parked.reason,
                remedy: parked.remediation,
                retries_on_wake: parked.retries_on_wake,
            }),
        )?))
    }
}

/// Whether the request is answered from the worktree's code index, so a
/// parked index is the reason it cannot be served.
const fn reads_code_index(request: &PrimitiveRequest) -> bool {
    match request {
        PrimitiveRequest::SymbolSearch(_)
        | PrimitiveRequest::ExactSymbol(_)
        | PrimitiveRequest::SignatureSearch(_)
        | PrimitiveRequest::Implementations(_)
        | PrimitiveRequest::TypeHierarchy(_)
        | PrimitiveRequest::Callers(_)
        | PrimitiveRequest::Callees(_)
        | PrimitiveRequest::Impact(_)
        | PrimitiveRequest::SourceRead(_)
        | PrimitiveRequest::TestMap(_)
        | PrimitiveRequest::AffectedFileTests(_)
        | PrimitiveRequest::QualifiedName(_)
        | PrimitiveRequest::CallChain(_)
        | PrimitiveRequest::FileDependents(_)
        | PrimitiveRequest::SourceBody(_)
        | PrimitiveRequest::SourceOutline(_)
        | PrimitiveRequest::ModuleApi(_)
        | PrimitiveRequest::HealthDelta(_) => true,
        PrimitiveRequest::SourceLines(request) => {
            matches!(request, SourceLinesRequest::Indexed { .. })
        }
        PrimitiveRequest::SessionLookup(_)
        | PrimitiveRequest::HealthRead(_)
        | PrimitiveRequest::StorageStatus(_)
        | PrimitiveRequest::DiagnosticsRead(_)
        | PrimitiveRequest::RecentTestResults(_) => false,
    }
}

/// Concrete project-open factory for the complete owned application primitive
/// runtime.
///
#[allow(clippy::too_many_arguments)]
#[tracing::instrument(name = "usecases.primitives.open_runtime", level = "trace", skip_all)]
pub fn open_primitive_project_runtime(
    database: Database,
    source_runtime: Arc<tracedecay_graph_query::SourceReadContext>,
    code_graph: Arc<dyn tracedecay_graph_query::CodeGraphProjectionReadPort>,
    symbol_graph_cursors: Arc<dyn SymbolGraphCursorPort>,
    ignored_dependency_admission: Option<Arc<dyn CodeIndexIgnoredDependencyAdmissionPortV1>>,
    tests: Arc<dyn TestPrimitivePort + Send + Sync>,
    temporal: Arc<dyn TemporalRetrievalPort + Send + Sync>,
    source_lines: Arc<dyn SourceRetrievalPort + Send + Sync>,
    health: Arc<dyn OperationalRetrievalPort + Send + Sync>,
    extended: Arc<dyn ExtendedPrimitivePort>,
    scope: ResolvedScope,
    access: ProjectSourceAccessSnapshot,
    admitted_root_uri: String,
    test_runs: RetainedManagedTestRuns,
    test_run_scope: Arc<dyn ManagedTestRunCurrentScopePort>,
    convergence_park: Arc<dyn CodeIndexConvergenceParkPortV1>,
    compiler_status: TypeScriptProducerStatusHandleV1,
) -> Result<PrimitiveProjectRuntime, ApplicationContractError> {
    scope.validate()?;
    let admitted_project_root = validate_admitted_root_uri(&admitted_root_uri)?;
    if access.scope != scope {
        return Err(ApplicationContractError::Inconsistent {
            field: "application primitive admitted project authority",
        });
    }
    let symbol_graph: Arc<dyn SymbolGraphPrimitivePort + Send + Sync> =
        Arc::new(CanonicalSymbolGraphAdapter::new(
            Arc::clone(&code_graph),
            source_runtime.project_root().to_path_buf(),
            symbol_graph_cursors,
            ignored_dependency_admission,
        ));
    let source: Arc<dyn SourceReadPrimitivePort + Send + Sync> =
        Arc::new(SourceReadAdapter::new_bound(
            Arc::clone(&source_runtime),
            Arc::clone(&code_graph),
            scope.clone(),
            &admitted_project_root,
        )?);
    let services = PrimitiveProjectServices {
        symbol_graph,
        source,
        tests,
        temporal,
        source_lines,
        health,
        extended,
    };
    let dispatch = Arc::new(OwnedPrimitiveRuntime {
        project_runtime: services,
        scope,
        access,
        admitted_root_uri,
        admitted_project_root,
        compiler_status,
        test_runs,
        test_run_scope,
        convergence_park,
        capacity: PrimitiveCapacity::new(MAX_CONCURRENT_PRIMITIVES),
    });
    Ok(PrimitiveProjectRuntime { database, dispatch })
}

fn validate_admitted_root_uri(
    admitted_root_uri: &str,
) -> Result<PathBuf, ApplicationContractError> {
    if admitted_root_uri.len() > MAX_ADMITTED_ROOT_URI_BYTES {
        return Err(ApplicationContractError::InvalidRange {
            field: "application primitive admitted root URI",
        });
    }
    let uri =
        Url::parse(admitted_root_uri).map_err(|_| ApplicationContractError::Inconsistent {
            field: "application primitive admitted root URI",
        })?;
    if uri.scheme() != "file"
        || !admitted_root_uri
            .strip_prefix("file:")
            .is_some_and(|path| path.starts_with('/'))
        || uri.cannot_be_a_base()
        || !uri.path().starts_with('/')
        || uri.query().is_some()
        || uri.fragment().is_some()
    {
        return Err(ApplicationContractError::Inconsistent {
            field: "application primitive admitted root URI",
        });
    }
    uri.to_file_path()
        .map_err(|()| ApplicationContractError::Inconsistent {
            field: "application primitive admitted root URI",
        })
}

#[tracing::instrument(name = "usecases.primitives.admit", level = "trace", skip_all)]
fn admission_problem(
    scope: &ResolvedScope,
    access: &ProjectSourceAccessSnapshot,
    context: &RequestContext,
    operation: &ApplicationOperation,
    observed_at: UtcMicros,
) -> Result<Option<ApplicationProblemEnvelope>, ApplicationContractError> {
    if context.validate().is_err() || context.scope() != scope {
        return Ok(Some(ApplicationProblemEnvelope::new(
            operation.result_contract().clone(),
            context.request_id().clone(),
            ApplicationProblem::not_found_or_not_authorized(RetryDirective::Never),
        )?));
    }
    match context.admission_at(observed_at) {
        RequestAdmission::Cancelled => {
            return Ok(Some(ApplicationProblemEnvelope::new(
                operation.result_contract().clone(),
                context.request_id().clone(),
                ApplicationProblem::cancelled_before_admission(),
            )?));
        }
        RequestAdmission::TimedOut => {
            return Ok(Some(ApplicationProblemEnvelope::new(
                operation.result_contract().clone(),
                context.request_id().clone(),
                ApplicationProblem::timed_out_before_admission(),
            )?));
        }
        RequestAdmission::GrantExpired => {
            return Ok(Some(ApplicationProblemEnvelope::new(
                operation.result_contract().clone(),
                context.request_id().clone(),
                ApplicationProblem::grant_expired_before_admission(),
            )?));
        }
        RequestAdmission::Admitted => {}
    }
    if !access.allows(context, operation, observed_at) {
        return Ok(Some(ApplicationProblemEnvelope::new(
            operation.result_contract().clone(),
            context.request_id().clone(),
            ApplicationProblem::not_found_or_not_authorized(RetryDirective::Never),
        )?));
    }
    Ok(None)
}

#[tracing::instrument(name = "usecases.primitives.admitted", level = "trace", skip_all)]
async fn dispatch_admitted(
    runtime: &OwnedPrimitiveRuntime,
    invocation: PrimitiveInvocation,
    context: RequestContext,
    observed_at: UtcMicros,
) -> Result<ApplicationResult<Value>, ApplicationContractError> {
    let operation = invocation.operation;
    if !valid_owned_primitive_request(&invocation.request) {
        return invalid_request(&context, &operation);
    }
    match invocation.request {
        PrimitiveRequest::SymbolSearch(request) => dispatch_symbol!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            symbol_search,
            EvidenceDomain::Symbol
        ),
        PrimitiveRequest::ExactSymbol(request) => dispatch_symbol!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            exact_symbol,
            EvidenceDomain::Symbol
        ),
        PrimitiveRequest::SignatureSearch(request) => dispatch_symbol!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            signature_search,
            EvidenceDomain::Symbol
        ),
        PrimitiveRequest::Implementations(request) => dispatch_symbol!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            implementations,
            EvidenceDomain::Graph
        ),
        PrimitiveRequest::TypeHierarchy(request) => dispatch_symbol!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            type_hierarchy,
            EvidenceDomain::Graph
        ),
        PrimitiveRequest::Callers(request) => dispatch_symbol!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            callers,
            EvidenceDomain::Graph
        ),
        PrimitiveRequest::Callees(request) => dispatch_symbol!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            callees,
            EvidenceDomain::Graph
        ),
        PrimitiveRequest::Impact(request) => dispatch_symbol!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            impact,
            EvidenceDomain::Graph
        ),
        PrimitiveRequest::SourceRead(request) => {
            let outcome = runtime
                .project_runtime
                .source
                .source_read(
                    SourceReadPortContext {
                        request: &context,
                        operation: &operation,
                        observed_at,
                    },
                    &request,
                )
                .await;
            source_outcome(&runtime.access, &context, &operation, outcome)
        }
        PrimitiveRequest::TestMap(request) => {
            let outcome = runtime
                .project_runtime
                .tests
                .test_map(test_context(&context, &operation, observed_at), &request)
                .await;
            test_map_outcome(&runtime.access, &context, &operation, outcome)
        }
        PrimitiveRequest::AffectedFileTests(request) => {
            let outcome = runtime
                .project_runtime
                .tests
                .affected_file_tests(test_context(&context, &operation, observed_at), &request)
                .await;
            affected_file_tests_outcome(&runtime.access, &context, &operation, outcome)
        }
        PrimitiveRequest::SessionLookup(request) => {
            let outcome = match runtime
                .project_runtime
                .temporal
                .session_lookup(retrieval_context(&context, &operation), &request)
                .await
            {
                Ok(outcome) => outcome,
                Err(tracedecay_contracts::retrieval::TemporalRetrievalFailure::Unavailable) => {
                    return problem(
                        &context,
                        &operation,
                        ApplicationProblem::unavailable(SafeDiagnostic::new(
                            "application.retrieval.session-temporal-unavailable",
                            "The mounted project session-temporal authority is unavailable.",
                        )?),
                    );
                }
                Err(tracedecay_contracts::retrieval::TemporalRetrievalFailure::ResetRequired) => {
                    return problem(
                        &context,
                        &operation,
                        ApplicationProblem::reset_required(SafeDiagnostic::new(
                            "application.retrieval.session-temporal-reset-required",
                            "The mounted project session-temporal store requires an explicit reset.",
                        )?),
                    );
                }
                Err(
                    tracedecay_contracts::retrieval::TemporalRetrievalFailure::StructuralRefusal(
                        refusal,
                    ),
                ) => {
                    return problem(
                        &context,
                        &operation,
                        session_structural_refusal_problem(refusal)?,
                    );
                }
            };
            retrieval_outcome(&runtime.access, &context, &operation, outcome, observed_at)
        }
        PrimitiveRequest::QualifiedName(request) => dispatch_extended!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            qualified_name
        ),
        PrimitiveRequest::CallChain(request) => dispatch_extended!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            call_chain
        ),
        PrimitiveRequest::FileDependents(request) => dispatch_extended!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            file_dependents
        ),
        PrimitiveRequest::SourceLines(request) => {
            let outcome = runtime
                .project_runtime
                .source_lines
                .source_lines(retrieval_context(&context, &operation), &request)
                .await;
            retrieval_outcome(&runtime.access, &context, &operation, outcome, observed_at)
        }
        PrimitiveRequest::SourceBody(request) => dispatch_extended!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            source_body
        ),
        PrimitiveRequest::SourceOutline(request) => dispatch_extended!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            source_outline
        ),
        PrimitiveRequest::ModuleApi(request) => dispatch_extended!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            module_api
        ),
        PrimitiveRequest::HealthRead(request) => {
            let outcome = runtime
                .project_runtime
                .health
                .health_read(&retrieval_context(&context, &operation), &request);
            retrieval_outcome(&runtime.access, &context, &operation, outcome, observed_at)
        }
        PrimitiveRequest::HealthDelta(request) => dispatch_extended!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            health_delta
        ),
        PrimitiveRequest::StorageStatus(request) => dispatch_extended!(
            runtime,
            &context,
            &operation,
            observed_at,
            request,
            storage_status
        ),
        PrimitiveRequest::DiagnosticsRead(request) => {
            let started = Instant::now();
            let outcome = runtime
                .project_runtime
                .extended
                .diagnostics(retrieval_context(&context, &operation), &request)
                .await
                .with_port_elapsed(started.elapsed());
            let file = match &request.scope {
                DiagnosticsPrimitiveScope::File(path) => Some(Path::new(path.as_str())),
                DiagnosticsPrimitiveScope::Workspace | DiagnosticsPrimitiveScope::Package(_) => {
                    None
                }
            };
            // A diagnostics read that reached no publishing authority has no
            // evidence to report. Returning the evidence envelope anyway made
            // the surface answer `success` with an empty page, indistinguishable
            // from "this workspace is clean". The authority's own omission reason
            // is the actionable state, so it is surfaced as a typed problem.
            if let RetrievalPortOutcome::Unavailable(evidence) = &outcome
                && evidence.payload.is_none()
                && evidence.page.returned == 0
            {
                return diagnostics_unavailable_problem(
                    &context,
                    &operation,
                    evidence.omissions.first().map(|omission| omission.reason),
                    &runtime.admitted_project_root,
                    file,
                    &runtime.compiler_status,
                );
            }
            // Another package's publication is no evidence about a file whose
            // own tsconfig was never checked.
            if let (Some(file), RetrievalPortOutcome::Completed(evidence)) = (file, &outcome)
                && let Some(result) = evidence
                    .payload
                    .as_ref()
                    .filter(|result| result.diagnostics.is_empty())
                && let Some(unchecked) = unchecked_owner_problem(
                    &runtime.admitted_project_root,
                    file,
                    &runtime.compiler_status,
                    &result.generation_id,
                )?
            {
                return problem(&context, &operation, unchecked);
            }
            retrieval_outcome(&runtime.access, &context, &operation, outcome, observed_at)
        }
        PrimitiveRequest::RecentTestResults(page) => {
            recent_test_results(runtime, &context, &operation, &page, observed_at).await
        }
    }
}

fn session_structural_refusal_problem(
    refusal: SessionRetrievalStructuralRefusalV1,
) -> Result<ApplicationProblem, ApplicationContractError> {
    let (code, message) = match refusal {
        SessionRetrievalStructuralRefusalV1::CursorManifestLimitExceeded {
            kind: tracedecay_domain::CursorManifestLimitKindV1::Participants,
            ..
        } => (
            "application.retrieval.session-cursor-manifest-participants-limit-exceeded",
            "The authorized session scope contains too many cursor participants.",
        ),
        SessionRetrievalStructuralRefusalV1::CursorManifestLimitExceeded {
            kind: tracedecay_domain::CursorManifestLimitKindV1::CanonicalBytes,
            ..
        } => (
            "application.retrieval.session-cursor-manifest-canonical-bytes-limit-exceeded",
            "The authorized session scope exceeds the cursor manifest byte limit.",
        ),
        SessionRetrievalStructuralRefusalV1::BudgetExhausted { stage, .. } => (
            session_budget_diagnostic_code(stage),
            "The request exceeds its admitted session retrieval budget.",
        ),
    };
    Ok(ApplicationProblem::invalid_request(code, message))
}

const fn session_budget_diagnostic_code(stage: SessionRetrievalBudgetStageV1) -> &'static str {
    match stage {
        SessionRetrievalBudgetStageV1::RequestResultLimit => {
            "application.retrieval.session-budget-request-result-limit"
        }
        SessionRetrievalBudgetStageV1::RequestHydrationLimit => {
            "application.retrieval.session-budget-request-hydration-limit"
        }
        SessionRetrievalBudgetStageV1::RequestContextBytes => {
            "application.retrieval.session-budget-request-context-bytes"
        }
        SessionRetrievalBudgetStageV1::RequestCandidateBytes => {
            "application.retrieval.session-budget-request-candidate-bytes"
        }
        SessionRetrievalBudgetStageV1::RequestRecordBytes => {
            "application.retrieval.session-budget-request-record-bytes"
        }
        SessionRetrievalBudgetStageV1::RequestHydrationBytes => {
            "application.retrieval.session-budget-request-hydration-bytes"
        }
        SessionRetrievalBudgetStageV1::EstimatorVersionMismatch => {
            "application.retrieval.session-budget-estimator-version-mismatch"
        }
        SessionRetrievalBudgetStageV1::ExecutionWorkExhausted => {
            "application.retrieval.session-budget-execution-work-exhausted"
        }
        SessionRetrievalBudgetStageV1::CandidateReadExhausted => {
            "application.retrieval.session-budget-candidate-read-exhausted"
        }
        SessionRetrievalBudgetStageV1::RecordReadExhausted => {
            "application.retrieval.session-budget-record-read-exhausted"
        }
        SessionRetrievalBudgetStageV1::KernelResultLimit => {
            "application.retrieval.session-budget-kernel-result-limit"
        }
        SessionRetrievalBudgetStageV1::CursorManifestLimit => {
            "application.retrieval.session-budget-cursor-manifest-limit"
        }
        SessionRetrievalBudgetStageV1::ParticipantManifestParticipants => {
            "application.retrieval.session-budget-participant-manifest-participants"
        }
        SessionRetrievalBudgetStageV1::ParticipantManifestCanonicalBytes => {
            "application.retrieval.session-budget-participant-manifest-canonical-bytes"
        }
        SessionRetrievalBudgetStageV1::HydrationBytes => {
            "application.retrieval.session-budget-hydration-bytes"
        }
        SessionRetrievalBudgetStageV1::ContextBytes => {
            "application.retrieval.session-budget-context-bytes"
        }
        SessionRetrievalBudgetStageV1::ContextTokens => {
            "application.retrieval.session-budget-context-tokens"
        }
    }
}

fn valid_owned_primitive_request(request: &PrimitiveRequest) -> bool {
    match request {
        PrimitiveRequest::SymbolSearch(request) => request.validate().is_ok(),
        PrimitiveRequest::ExactSymbol(request) => request.validate().is_ok(),
        PrimitiveRequest::SignatureSearch(request) => request.validate().is_ok(),
        PrimitiveRequest::Implementations(request) => request.validate().is_ok(),
        PrimitiveRequest::TypeHierarchy(request) => request.validate().is_ok(),
        PrimitiveRequest::Callers(request) | PrimitiveRequest::Callees(request) => {
            request.validate().is_ok()
        }
        PrimitiveRequest::Impact(request) => request.validate().is_ok(),
        PrimitiveRequest::TestMap(request) => request.validate(),
        PrimitiveRequest::AffectedFileTests(request) => request.validate(),
        PrimitiveRequest::SourceLines(request) => request.validate().is_ok(),
        _ => true,
    }
}

fn retrieval_context<'a>(
    context: &'a RequestContext,
    operation: &'a ApplicationOperation,
) -> RetrievalPortContext<'a> {
    RetrievalPortContext {
        request: context,
        operation,
    }
}

#[tracing::instrument(
    name = "usecases.primitives.retrieval_outcome",
    level = "trace",
    skip_all
)]
fn retrieval_outcome<T: Serialize>(
    access: &ProjectSourceAccessSnapshot,
    context: &RequestContext,
    operation: &ApplicationOperation,
    outcome: RetrievalPortOutcome<T>,
    started_at: UtcMicros,
) -> Result<ApplicationResult<Value>, ApplicationContractError> {
    let (termination, mut evidence) = match outcome.into_termination() {
        Ok(published) => published,
        Err(problem) => {
            return Ok(Err(ApplicationProblemEnvelope::new(
                operation.result_contract().clone(),
                context.request_id().clone(),
                problem,
            )?));
        }
    };
    if evidence.cancellation.is_none()
        && matches!(
            termination,
            OperationTermination::Cancelled | OperationTermination::TimedOut
        )
    {
        evidence.cancellation = Some(CancellationObservation {
            stage: CancellationStage::DuringRead,
            observed_at: evidence.finished_at,
        });
    }
    let cost = evidence.cost;
    let evidence = value_or_problem!(erase_retrieval_evidence(evidence), context, operation);
    let authority = authority_receipt(access, context, evidence.finished_at)?;
    let execution = OperationReceipt {
        started_at,
        ended_at: evidence.finished_at,
        effective_deadline: context.deadline().clone(),
        cancellation: evidence.cancellation.clone(),
        budget: evidence.budget,
        termination,
    };
    let packet = value_or_problem!(
        EvidencePacket::from_retrieval(evidence, authority, execution),
        context,
        operation
    );
    let mut envelope = ApplicationEnvelope::evidence(
        operation.result_contract().clone(),
        context.request_id().clone(),
        context.scope().clone(),
        packet,
    );
    envelope.cost = cost;
    Ok(Ok(envelope))
}

fn erase_retrieval_evidence<T: Serialize>(
    evidence: RetrievalEvidence<T>,
) -> Result<RetrievalEvidence<Value>, serde_json::Error> {
    Ok(RetrievalEvidence {
        payload: evidence.payload.map(serde_json::to_value).transpose()?,
        temporal: evidence.temporal,
        evidence_authorities: evidence.evidence_authorities,
        coverage: evidence.coverage,
        omissions: evidence.omissions,
        scores: evidence.scores,
        contributions: evidence.contributions,
        page: evidence.page,
        finished_at: evidence.finished_at,
        budget: evidence.budget,
        cancellation: evidence.cancellation,
        cost: None,
    })
}

fn symbol_context<'a>(
    context: &'a RequestContext,
    operation: &'a ApplicationOperation,
    observed_at: UtcMicros,
) -> SymbolGraphPortContext<'a> {
    SymbolGraphPortContext {
        request: context,
        operation,
        observed_at,
    }
}

fn test_context<'a>(
    context: &'a RequestContext,
    operation: &'a ApplicationOperation,
    observed_at: UtcMicros,
) -> TestPrimitivePortContext<'a> {
    TestPrimitivePortContext {
        request: context,
        operation,
        observed_at,
    }
}

fn symbol_outcome<T: Serialize + SymbolGraphItem>(
    access: &ProjectSourceAccessSnapshot,
    context: &RequestContext,
    operation: &ApplicationOperation,
    domain: EvidenceDomain,
    outcome: SymbolGraphPortOutcome<T>,
) -> Result<ApplicationResult<Value>, ApplicationContractError> {
    match outcome {
        SymbolGraphPortOutcome::Completed {
            page,
            finished_at,
            budget,
            cost,
        } => symbol_page(
            access,
            context,
            operation,
            domain,
            page,
            finished_at,
            budget,
            cost,
            false,
        ),
        SymbolGraphPortOutcome::Partial {
            page,
            finished_at,
            budget,
            cost,
        } => symbol_page(
            access,
            context,
            operation,
            domain,
            page,
            finished_at,
            budget,
            cost,
            true,
        ),
        SymbolGraphPortOutcome::Failed { failure, .. } => {
            primitive_failure(context, operation, failure)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn symbol_page<T: Serialize + SymbolGraphItem>(
    access: &ProjectSourceAccessSnapshot,
    context: &RequestContext,
    operation: &ApplicationOperation,
    domain: EvidenceDomain,
    page: SymbolGraphPage<T>,
    finished_at: UtcMicros,
    budget: OperationBudgetUsage,
    cost: Option<RequestCostReceiptV1>,
    partial: bool,
) -> Result<ApplicationResult<Value>, ApplicationContractError> {
    let returned = page.items.len() as u64;
    let total = page.total;
    let continuation = page.next_cursor.clone();
    let temporal = symbol_temporal_state(&page, finished_at);
    let gap_omissions = page
        .support_gaps
        .iter()
        .map(PrimitiveSupportGap::omission_reason)
        .collect::<BTreeSet<_>>();
    let touched_files = page.touched_files();
    let payload = value_or_problem!(serde_json::to_value(page), context, operation);
    let mut result = evidence_result(
        access,
        context,
        operation,
        domain,
        payload,
        PrimitiveCoverageV1 {
            completeness: if partial {
                CoverageCompleteness::Partial
            } else {
                CoverageCompleteness::Complete
            },
            visited: total.or(Some(returned)),
            eligible: total.or(Some(returned)),
            returned,
            unsupported_languages: Vec::new(),
        },
        continuation,
        finished_at,
        budget,
        temporal,
        partial,
    )?;
    if let Ok(envelope) = &mut result {
        envelope.touched_files = touched_files;
        envelope.cost = cost;
    }
    if let Ok(envelope) = &mut result
        && let ApplicationOutcome::Evidence(packet) = &mut envelope.outcome
    {
        // Each gap kind is one capability omission, not an estimate of missing symbols.
        packet
            .omissions
            .extend(gap_omissions.into_iter().map(|reason| Omission {
                domain,
                count: 1,
                reason,
            }));
    }
    Ok(result)
}

fn symbol_temporal_state<T>(page: &SymbolGraphPage<T>, finished_at: UtcMicros) -> TemporalState {
    let mut temporal = TemporalState::current(finished_at);
    temporal.source_generation = Some(page.generation.clone());
    temporal.code_graph_freshness = Some(page.freshness);
    temporal.freshness = if page.freshness.is_stale() {
        FreshnessState::Stale
    } else {
        FreshnessState::Current
    };
    temporal
}

fn source_outcome(
    access: &ProjectSourceAccessSnapshot,
    context: &RequestContext,
    operation: &ApplicationOperation,
    outcome: SourceReadPortOutcome,
) -> Result<ApplicationResult<Value>, ApplicationContractError> {
    match outcome {
        SourceReadPortOutcome::Completed {
            result,
            finished_at,
            budget,
        } => {
            let payload = value_or_problem!(serde_json::to_value(result), context, operation);
            evidence_result(
                access,
                context,
                operation,
                EvidenceDomain::Source,
                payload,
                simple_coverage(false, 1),
                None,
                finished_at,
                budget,
                TemporalState::current(finished_at),
                false,
            )
        }
        SourceReadPortOutcome::Partial {
            result,
            finished_at,
            budget,
        } => {
            let payload = value_or_problem!(serde_json::to_value(result), context, operation);
            evidence_result(
                access,
                context,
                operation,
                EvidenceDomain::Source,
                payload,
                simple_coverage(true, 1),
                None,
                finished_at,
                budget,
                TemporalState::current(finished_at),
                true,
            )
        }
        SourceReadPortOutcome::Failed { .. } => unavailable(context, operation),
    }
}

fn test_map_outcome(
    access: &ProjectSourceAccessSnapshot,
    context: &RequestContext,
    operation: &ApplicationOperation,
    outcome: TestPrimitivePortOutcome<TestMapPrimitiveResultV1>,
) -> Result<ApplicationResult<Value>, ApplicationContractError> {
    test_outcome(access, context, operation, outcome, |result| {
        (
            (result.coverage.len() + result.uncovered.len()) as u64,
            result.total,
            result.next_cursor.clone(),
        )
    })
}

fn affected_file_tests_outcome(
    access: &ProjectSourceAccessSnapshot,
    context: &RequestContext,
    operation: &ApplicationOperation,
    outcome: TestPrimitivePortOutcome<AffectedFileTestsPrimitiveResultV1>,
) -> Result<ApplicationResult<Value>, ApplicationContractError> {
    test_outcome(access, context, operation, outcome, |result| {
        (
            result.affected_tests.len() as u64,
            result.total,
            result.next_cursor.clone(),
        )
    })
}

fn test_outcome<T: Serialize>(
    access: &ProjectSourceAccessSnapshot,
    context: &RequestContext,
    operation: &ApplicationOperation,
    outcome: TestPrimitivePortOutcome<T>,
    page: impl Fn(&T) -> (u64, Option<u64>, Option<OpaqueCursor>),
) -> Result<ApplicationResult<Value>, ApplicationContractError> {
    match outcome {
        TestPrimitivePortOutcome::Completed {
            result,
            finished_at,
            budget,
        } => {
            let (returned, total, continuation) = page(&result);
            typed_result(
                access,
                context,
                operation,
                EvidenceDomain::Test,
                result,
                returned,
                total,
                continuation,
                finished_at,
                budget,
                false,
            )
        }
        TestPrimitivePortOutcome::Partial {
            result,
            finished_at,
            budget,
        } => {
            let (returned, total, continuation) = page(&result);
            typed_result(
                access,
                context,
                operation,
                EvidenceDomain::Test,
                result,
                returned,
                total,
                continuation,
                finished_at,
                budget,
                true,
            )
        }
        TestPrimitivePortOutcome::Failed { .. } => unavailable(context, operation),
        TestPrimitivePortOutcome::Refused(refusal) => problem(context, operation, *refusal),
    }
}

#[allow(clippy::too_many_arguments)]
fn typed_result<T: Serialize>(
    access: &ProjectSourceAccessSnapshot,
    context: &RequestContext,
    operation: &ApplicationOperation,
    domain: EvidenceDomain,
    result: T,
    returned: u64,
    total: Option<u64>,
    continuation: Option<OpaqueCursor>,
    finished_at: UtcMicros,
    budget: OperationBudgetUsage,
    partial: bool,
) -> Result<ApplicationResult<Value>, ApplicationContractError> {
    let payload = value_or_problem!(serde_json::to_value(result), context, operation);
    let mut coverage = simple_coverage(partial, returned);
    coverage.visited = total;
    coverage.eligible = total;
    evidence_result(
        access,
        context,
        operation,
        domain,
        payload,
        coverage,
        continuation,
        finished_at,
        budget,
        TemporalState::current(finished_at),
        partial,
    )
}

/// Byte-counting sink that aborts serialization once the operation output cap
/// is exceeded, so the cap check never materializes a payload copy that the
/// transport re-serializes anyway.
struct CountingSink {
    written: usize,
    limit: usize,
}

impl CountingSink {
    fn exceeded(&self) -> bool {
        self.written > self.limit
    }
}

impl std::io::Write for CountingSink {
    fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
        self.written = self.written.saturating_add(buffer.len());
        if self.exceeded() {
            return Err(std::io::Error::other(
                "operation output exceeds its byte cap",
            ));
        }
        Ok(buffer.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
#[tracing::instrument(name = "usecases.primitives.evidence", level = "trace", skip_all)]
fn evidence_result(
    access: &ProjectSourceAccessSnapshot,
    context: &RequestContext,
    operation: &ApplicationOperation,
    domain: EvidenceDomain,
    payload: Value,
    coverage: PrimitiveCoverageV1,
    continuation: Option<OpaqueCursor>,
    finished_at: UtcMicros,
    budget: OperationBudgetUsage,
    temporal: TemporalState,
    partial: bool,
) -> Result<ApplicationResult<Value>, ApplicationContractError> {
    let mut output = CountingSink {
        written: 0,
        limit: MAX_OPERATION_OUTPUT_BYTES,
    };
    if serde_json::to_writer(&mut output, &payload).is_err() {
        if output.exceeded() {
            return unavailable(context, operation);
        }
        return contract_problem(context, operation);
    }
    let authority = authority_receipt(access, context, finished_at)?;
    let complete = coverage.completeness == CoverageCompleteness::Complete;
    let visited = coverage
        .visited
        .or_else(|| complete.then_some(coverage.returned));
    let eligible = coverage
        .eligible
        .or_else(|| complete.then_some(coverage.returned));
    let evidence_coverage = EvidenceCoverage {
        requested_domains: vec![domain],
        visited,
        eligible,
        returned: coverage.returned,
        completeness: coverage.completeness,
        domains: vec![CoverageDomainState {
            domain,
            completeness: coverage.completeness,
        }],
    };
    if evidence_coverage.validate().is_err() {
        return contract_problem(context, operation);
    }
    let mut page = value_or_problem!(
        PageState::first_page(
            PRIMITIVE_SORT_CONTRACT.clone(),
            1,
            eligible,
            coverage.returned,
        ),
        context,
        operation
    );
    page.cursor = continuation.map(|cursor| PageCursor::Opaque { cursor });
    if page.cursor.is_some() {
        page.expires_at = Some(context.deadline().expires_at);
    }
    let execution = OperationReceipt {
        started_at: context.grant().issued_at,
        ended_at: finished_at,
        effective_deadline: context.deadline().clone(),
        cancellation: None,
        budget,
        termination: if partial {
            OperationTermination::Partial
        } else {
            OperationTermination::Completed
        },
    };
    if execution.validate().is_err() {
        return contract_problem(context, operation);
    }
    Ok(Ok(ApplicationEnvelope::evidence(
        operation.result_contract().clone(),
        context.request_id().clone(),
        context.scope().clone(),
        EvidencePacket {
            temporal,
            authority,
            evidence_authorities: Vec::new(),
            coverage: evidence_coverage,
            omissions: Vec::new(),
            scores: Vec::new(),
            contributions: Vec::new(),
            page,
            execution,
            payload: Some(payload),
        },
    )))
}

/// The `range` page of a retained run's results, with the run's recorded
/// attribution, times, and outcome counts.
fn test_results_payload(
    record: &ManagedTestRunRecordV1,
    generation: CodeGenerationId,
    range: Range<usize>,
) -> TestResultsResultV1 {
    let outcome = record.outcome.as_ref();
    let results = outcome.map_or(&[][..], |outcome| outcome.results.as_slice());
    TestResultsResultV1 {
        operation_id: record.start.operation_id.clone(),
        session_id: record.start.session_id.clone(),
        head_commit_id: record.start.head_commit_id.clone(),
        code_generation_id: Some(generation),
        started_at: record.start.started_at,
        finished_at: outcome.map(|outcome| outcome.receipt.ended_at),
        exit_code: outcome.and_then(|outcome| outcome.exit_code),
        passed: outcome.map(ManagedTestRunOutcomeV1::passed),
        failed: outcome.map(ManagedTestRunOutcomeV1::failed),
        ignored: outcome.map(|outcome| outcome.ignored),
        completed: outcome.map_or(0, |outcome| results.len() as u64 + outcome.ignored),
        total: Some(record.start.requested_tests),
        termination: record.termination(),
        receipt: outcome.map(|outcome| outcome.receipt.clone()),
        result_offset: range.start as u64,
        available_results: results.len() as u64,
        results: results[range].to_vec(),
    }
}

#[tracing::instrument(
    name = "usecases.primitives.recent_test_results",
    level = "trace",
    skip_all
)]
async fn recent_test_results(
    runtime: &OwnedPrimitiveRuntime,
    context: &RequestContext,
    operation: &ApplicationOperation,
    page: &PageRequest,
    observed_at: UtcMicros,
) -> Result<ApplicationResult<Value>, ApplicationContractError> {
    let record = match runtime
        .test_runs
        .store
        .latest_managed_test_run(&runtime.admitted_root_uri)
        .await
    {
        Ok(Some(record)) => record,
        // No managed test run is retained for this root. Retrying cannot
        // produce one.
        Ok(None) => {
            return problem(
                context,
                operation,
                ApplicationProblem::not_found_or_not_authorized(RetryDirective::Never),
            );
        }
        Err(_) => return unavailable(context, operation),
    };
    let current = match runtime.test_run_scope.current_identity().await {
        Ok(identity) => ManagedTestRunCurrentScope {
            root_uri: runtime.admitted_root_uri.clone(),
            head_commit_id: Some(identity.head_commit_id),
            code_generation_id: Some(identity.code_generation_id),
            document_uri: None,
            document_content_digest: None,
        },
        Err(_) => return unavailable(context, operation),
    };
    match managed_test_run_source_refusal(
        record.start.head_commit_id.as_ref(),
        record.start.code_generation_id.as_ref(),
        &current,
    ) {
        None => {}
        Some(ManagedTestRunReadOutcome::Stale(
            ManagedTestRunStaleReason::SourceIdentity | ManagedTestRunStaleReason::DocumentContent,
        )) => {
            return problem(
                context,
                operation,
                ApplicationProblem::stale(SafeDiagnostic::new(
                    "application.retrieval.test-results-stale",
                    "The retained managed test result does not match the current source identity.",
                )?),
            );
        }
        Some(_) => return unavailable(context, operation),
    }
    // The identity check above bound the retained generation.
    let Some(generation) = record.start.code_generation_id.clone() else {
        return unavailable(context, operation);
    };
    let operation_id = record.start.operation_id.as_str();
    let available = record
        .outcome
        .as_ref()
        .map_or(0, |outcome| outcome.results.len());
    let offset =
        match runtime
            .test_runs
            .resume_offset(page, context, operation_id, &generation, available)
        {
            Ok(offset) => offset,
            Err(Some(mismatch)) => {
                return problem(
                    context,
                    operation,
                    ApplicationProblem::cursor_refused(&mismatch),
                );
            }
            Err(None) => {
                return problem(
                    context,
                    operation,
                    ApplicationProblem::not_found_or_not_authorized(RetryDirective::Never),
                );
            }
        };
    let end = offset
        .saturating_add(page.page_size as usize)
        .min(available);
    let Ok(next_cursor) = runtime.test_runs.next_cursor(
        context,
        operation_id,
        &generation,
        page.page_size,
        end,
        available,
    ) else {
        return contract_problem(context, operation);
    };
    let partial = !matches!(record.termination(), Some(OperationTermination::Completed))
        || next_cursor.is_some();
    let available_results = available as u64;
    let payload = value_or_problem!(
        serde_json::to_value(test_results_payload(&record, generation, offset..end)),
        context,
        operation
    );
    evidence_result(
        &runtime.access,
        context,
        operation,
        EvidenceDomain::Test,
        payload,
        PrimitiveCoverageV1 {
            completeness: if partial {
                CoverageCompleteness::Partial
            } else {
                CoverageCompleteness::Complete
            },
            returned: (end - offset) as u64,
            visited: Some(available_results),
            eligible: Some(available_results),
            unsupported_languages: Vec::new(),
        },
        next_cursor,
        observed_at,
        OperationBudgetUsage::default(),
        TemporalState::current(observed_at),
        partial,
    )
}

fn simple_coverage(partial: bool, returned: u64) -> PrimitiveCoverageV1 {
    PrimitiveCoverageV1 {
        completeness: if partial {
            CoverageCompleteness::Partial
        } else {
            CoverageCompleteness::Complete
        },
        visited: Some(returned),
        eligible: Some(returned),
        returned,
        unsupported_languages: Vec::new(),
    }
}

fn authority_receipt(
    access: &ProjectSourceAccessSnapshot,
    context: &RequestContext,
    observed_at: UtcMicros,
) -> Result<AuthorityReceipt, ApplicationContractError> {
    let component_version = ComponentVersion::new("project-source-access.v1")?;
    let policy = PolicyDecisionRef::new(
        format!(
            "route.application.retrieval.{}",
            access.binding.binding_id.as_str()
        ),
        1,
        access.configuration_provenance_digest.clone(),
        component_version,
    )?;
    AuthorityReceipt::from_context(context, policy, observed_at)
}

fn primitive_failure<T>(
    context: &RequestContext,
    operation: &ApplicationOperation,
    failure: tracedecay_contracts::retrieval::PrimitiveFailure,
) -> Result<ApplicationResult<T>, ApplicationContractError> {
    problem(context, operation, failure.into_problem())
}

fn invalid_request<T>(
    context: &RequestContext,
    operation: &ApplicationOperation,
) -> Result<ApplicationResult<T>, ApplicationContractError> {
    problem(
        context,
        operation,
        ApplicationProblem::invalid_request_without_action(
            "application.retrieval.invalid-request",
            "The primitive request is invalid.",
        ),
    )
}

fn unavailable<T>(
    context: &RequestContext,
    operation: &ApplicationOperation,
) -> Result<ApplicationResult<T>, ApplicationContractError> {
    problem(
        context,
        operation,
        ApplicationProblem::unavailable(SafeDiagnostic::new(
            "application.retrieval.unavailable",
            "The admitted primitive authority is unavailable.",
        )?),
    )
}

fn saturated<T>(
    context: &RequestContext,
    operation: &ApplicationOperation,
) -> Result<ApplicationResult<T>, ApplicationContractError> {
    problem(
        context,
        operation,
        ApplicationProblem::saturated(
            "application.retrieval.saturated",
            "The admitted primitive authority has reached its bounded capacity.",
        ),
    )
}

fn problem<T>(
    context: &RequestContext,
    operation: &ApplicationOperation,
    problem: ApplicationProblem,
) -> Result<ApplicationResult<T>, ApplicationContractError> {
    Ok(Err(ApplicationProblemEnvelope::new(
        operation.result_contract().clone(),
        context.request_id().clone(),
        problem,
    )?))
}

/// Renders an unavailable diagnostics read as an actionable typed state.
///
/// The distinction that matters to a caller is "no diagnostics exist" versus
/// "no authority answered". Both used to render as an empty success page, so
/// the reason the authority reported is carried into the problem code here and
/// the retry directive follows it: a stale or absent producer is worth
/// retrying, an unsupported scope never is.
fn diagnostics_unavailable_problem<T>(
    context: &RequestContext,
    operation: &ApplicationOperation,
    reason: Option<OmissionReason>,
    project_root: &Path,
    file: Option<&Path>,
    status: &TypeScriptProducerStatusHandleV1,
) -> Result<ApplicationResult<T>, ApplicationContractError> {
    problem(
        context,
        operation,
        diagnostics_absence_problem(reason, project_root, file, status)?,
    )
}

/// Maps the diagnostic authority's own omission reason onto the typed state a
/// caller can act on. A missing publication is described through the real
/// state of the TypeScript project that owns `file` (or, for a workspace read,
/// of the project's TypeScript projects), so every refusal carries the route
/// that changes it; every other absence is worth retrying once a producer
/// publishes.
fn diagnostics_absence_problem(
    reason: Option<OmissionReason>,
    project_root: &Path,
    file: Option<&Path>,
    status: &TypeScriptProducerStatusHandleV1,
) -> Result<ApplicationProblem, ApplicationContractError> {
    let (code, message) = match reason {
        Some(OmissionReason::Stale) => (
            "application.diagnostics.stale",
            "The diagnostic authority has not published a result for the current code generation."
                .to_owned(),
        ),
        Some(OmissionReason::Unsupported) => {
            return unpublished_diagnostics_problem(project_root, file, status);
        }
        Some(OmissionReason::Redacted) => (
            "application.diagnostics.redacted",
            "The diagnostic result for this scope is not disclosable.".to_owned(),
        ),
        _ => (
            "application.diagnostics.unavailable",
            "The diagnostic authority is unavailable; no diagnostics were read.".to_owned(),
        ),
    };
    let problem = ApplicationProblem::unavailable(SafeDiagnostic::new(code, message)?);
    problem.validate()?;
    Ok(problem)
}

/// The typed state for a project with no diagnostic publication.
///
/// The compiler pillar has two producers: the daemon's TypeScript producer,
/// which runs the project's own `tsc` after each clean generation, and
/// `tracedecay_diagnose`, which publishes compiler output the caller pastes.
/// The problem names whichever route applies, so "no producer" is never the
/// whole answer.
fn unpublished_diagnostics_problem(
    project_root: &Path,
    file: Option<&Path>,
    status: &TypeScriptProducerStatusHandleV1,
) -> Result<ApplicationProblem, ApplicationContractError> {
    // No publication exists for the current generation, so the published
    // programs describe an earlier one and cannot rule a project out.
    let problem = match typescript_diagnostics_availability(project_root, file, status, None) {
        TypeScriptDiagnosticsAvailabilityV1::NoTsconfig { searched } => {
            no_tsconfig_problem(file, &searched)
        }
        TypeScriptDiagnosticsAvailabilityV1::Discovering => discovering_problem()?,
        TypeScriptDiagnosticsAvailabilityV1::NoProducer => no_producer_problem()?,
        TypeScriptDiagnosticsAvailabilityV1::CompilerMissing {
            tsconfig,
            install_command,
        } => compiler_missing_problem(project_root, &tsconfig, install_command)?,
        TypeScriptDiagnosticsAvailabilityV1::MembershipUnknown { reference, reason } => {
            membership_unknown_problem(project_root, &reference, &reason)?
        }
        TypeScriptDiagnosticsAvailabilityV1::Configured {
            check: Some(TypeScriptProjectCheckV1::Failed { reason }),
            ..
        } => producer_failed_problem(&reason)?,
        TypeScriptDiagnosticsAvailabilityV1::Configured {
            compiler, last_run, ..
        } => {
            let compiler =
                forward_slash_path(compiler.strip_prefix(project_root).unwrap_or(&compiler));
            match last_run {
                // A read that found no publication while the last run published
                // is the same pending state: the producer publishes exactly once
                // per generation, so the current generation's run is what the
                // caller is waiting on.
                None
                | Some(
                    CompilerProducerRunV1::CodeIndexGenerationUnavailable
                    | CompilerProducerRunV1::Superseded,
                ) => ApplicationProblem::from_detail(
                    ApplicationProblemDetailV1::DiagnosticsPending {
                        producer: compiler,
                        generation: None,
                    },
                ),
                Some(CompilerProducerRunV1::Published { generation, .. }) => {
                    ApplicationProblem::from_detail(
                        ApplicationProblemDetailV1::DiagnosticsPending {
                            producer: compiler,
                            generation: Some(generation.as_str().to_owned()),
                        },
                    )
                }
                Some(CompilerProducerRunV1::NoResolvableDiagnostics { unresolved }) => {
                    ApplicationProblem::Unsupported {
                        diagnostic: SafeDiagnostic::new(
                            "application.diagnostics.unresolvable",
                            safe_problem_message(&format!(
                                "The TypeScript producer ({compiler}) reported {} finding(s), none in a \
                                 file the code index covers: {}",
                                unresolved.len(),
                                unresolved.join("; ")
                            )),
                        )?,
                        retry: RetryDirective::AfterRevalidate,
                        legal_actions: vec![LegalAction::Refresh],
                        detail: None,
                    }
                }
                Some(CompilerProducerRunV1::CompilerFailed { reason }) => {
                    producer_failed_problem(&reason)?
                }
                Some(CompilerProducerRunV1::PublicationFailed { reason }) => {
                    ApplicationProblem::unavailable(SafeDiagnostic::new(
                        "application.diagnostics.unavailable",
                        safe_problem_message(&format!(
                            "The TypeScript producer checked the project but its publication failed: \
                             {reason}"
                        )),
                    )?)
                }
            }
        }
    };
    problem.validate()?;
    Ok(problem)
}

/// The typed state for a file whose read found a publication of `generation`
/// with nothing on it, when tsc never checked the file: the tsconfig that
/// may hold it has no compiler installed or failed its last check, or it is
/// TypeScript the compiler recorded no project holding. `None` when the empty
/// page is a producer's own clean answer.
fn unchecked_owner_problem(
    project_root: &Path,
    file: &Path,
    status: &TypeScriptProducerStatusHandleV1,
    generation: &CodeGenerationId,
) -> Result<Option<ApplicationProblem>, ApplicationContractError> {
    let problem = match typescript_diagnostics_availability(
        project_root,
        Some(file),
        status,
        Some(generation),
    ) {
        TypeScriptDiagnosticsAvailabilityV1::CompilerMissing {
            tsconfig,
            install_command,
        } => compiler_missing_problem(project_root, &tsconfig, install_command)?,
        TypeScriptDiagnosticsAvailabilityV1::MembershipUnknown { reference, reason } => {
            membership_unknown_problem(project_root, &reference, &reason)?
        }
        TypeScriptDiagnosticsAvailabilityV1::Configured {
            check: Some(TypeScriptProjectCheckV1::Failed { reason }),
            ..
        } => producer_failed_problem(&reason)?,
        // Only tsc checks TypeScript sources, so no other producer's snapshot
        // speaks for an unowned one.
        TypeScriptDiagnosticsAvailabilityV1::NoTsconfig { searched }
            if file
                .extension()
                .is_some_and(|ext| ["ts", "tsx", "mts", "cts"].iter().any(|ts| ext == *ts)) =>
        {
            no_tsconfig_problem(Some(file), &searched)
        }
        // Without a producer's record the publication is the only answer.
        TypeScriptDiagnosticsAvailabilityV1::Configured { .. }
        | TypeScriptDiagnosticsAvailabilityV1::NoTsconfig { .. }
        | TypeScriptDiagnosticsAvailabilityV1::Discovering
        | TypeScriptDiagnosticsAvailabilityV1::NoProducer => return Ok(None),
    };
    problem.validate()?;
    Ok(Some(problem))
}

fn membership_unknown_problem(
    project_root: &Path,
    reference: &Path,
    reason: &str,
) -> Result<ApplicationProblem, ApplicationContractError> {
    let reference = forward_slash_path(reference.strip_prefix(project_root).unwrap_or(reference));
    Ok(ApplicationProblem::Unsupported {
        diagnostic: SafeDiagnostic::new(
            "application.diagnostics.membership-unknown",
            safe_problem_message(&format!(
                "The TypeScript check for referenced project {reference} failed: {reason}. \
                 Its membership for this file is unknown. Fix the compiler setup, then reopen \
                 the project and read again."
            )),
        )?,
        retry: RetryDirective::AfterRevalidate,
        legal_actions: vec![LegalAction::Refresh],
        detail: None,
    })
}

/// The producer was appointed but has not published which TypeScript
/// projects it found; its first run settles that.
fn discovering_problem() -> Result<ApplicationProblem, ApplicationContractError> {
    Ok(ApplicationProblem::unavailable(SafeDiagnostic::new(
        "application.diagnostics.pending",
        "The TypeScript producer has not yet established this project's TypeScript projects; \
         it runs after the code index seals a complete generation. Retry shortly.",
    )?))
}

/// No TypeScript producer runs for this project route, so only output the
/// caller publishes can answer.
fn no_producer_problem() -> Result<ApplicationProblem, ApplicationContractError> {
    Ok(ApplicationProblem::Unsupported {
        diagnostic: SafeDiagnostic::new(
            "application.diagnostics.unsupported",
            "No TypeScript producer runs for this project, so no compiler runs automatically. \
             Run the project's own build or type check and publish its output with \
             tracedecay_diagnose (`cargo_output`), then read again.",
        )?,
        retry: RetryDirective::AfterRevalidate,
        legal_actions: vec![LegalAction::CorrectRequest],
        detail: None,
    })
}

/// Nothing runs a compiler automatically, so the route is publishing the
/// project's own check through `tracedecay_diagnose`. A file read names every
/// tsconfig location the owner search checked.
fn no_tsconfig_problem(file: Option<&Path>, searched: &[SearchedTsconfigV1]) -> ApplicationProblem {
    ApplicationProblem::from_detail(ApplicationProblemDetailV1::DiagnosticsUnsupported {
        file: file.map(forward_slash_path),
        searched: searched
            .iter()
            .map(|candidate| DiagnosticsSearchedTsconfigV1 {
                path: forward_slash_path(&candidate.path),
                present: candidate.present,
            })
            .collect(),
    })
}

fn compiler_missing_problem(
    project_root: &Path,
    tsconfig: &Path,
    install_command: &str,
) -> Result<ApplicationProblem, ApplicationContractError> {
    let tsconfig = tsconfig.strip_prefix(project_root).unwrap_or(tsconfig);
    Ok(ApplicationProblem::Unsupported {
        diagnostic: SafeDiagnostic::new(
            "application.diagnostics.producer-missing",
            safe_problem_message(&format!(
                "`{}` is the nearest tsconfig for this scope but no TypeScript compiler \
                 (node_modules/.bin/tsc) is installed in its package or the workspace root, so \
                 nothing checked it. Run `{install_command}` at the workspace root, then reopen \
                 the project and read again.",
                forward_slash_path(tsconfig)
            )),
        )?,
        retry: RetryDirective::AfterRevalidate,
        legal_actions: vec![LegalAction::Refresh],
        detail: None,
    })
}

fn producer_failed_problem(reason: &str) -> Result<ApplicationProblem, ApplicationContractError> {
    Ok(ApplicationProblem::Unsupported {
        diagnostic: SafeDiagnostic::new(
            "application.diagnostics.producer-failed",
            safe_problem_message(&format!(
                "The TypeScript producer could not check the project: {reason}. Fix the compiler \
                 setup, then reopen the project and read again."
            )),
        )?,
        retry: RetryDirective::AfterRevalidate,
        legal_actions: vec![LegalAction::Refresh],
        detail: None,
    })
}

/// Folds control characters out of producer-reported text and cuts it to the
/// [`SafeDiagnostic`] message bound at a character boundary.
fn safe_problem_message(text: &str) -> String {
    let folded = tracedecay_domain::fold_control_characters(text);
    tracedecay_domain::utf8_prefix_at_or_before(folded.trim(), MAX_SAFE_DIAGNOSTIC_MESSAGE_BYTES)
        .trim_end()
        .to_owned()
}

fn contract_problem<T>(
    context: &RequestContext,
    operation: &ApplicationOperation,
) -> Result<ApplicationResult<T>, ApplicationContractError> {
    problem(
        context,
        operation,
        ApplicationProblem::unavailable(SafeDiagnostic::new(
            "application.retrieval.contract",
            "The primitive authority returned an invalid result.",
        )?),
    )
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::{
        ExtendedPrimitivePort, MAX_SAFE_DIAGNOSTIC_MESSAGE_BYTES, OmissionReason,
        PrimitiveCapacity, PrimitiveDispatch, PrimitiveRequest, StorageStatusPrimitiveRequest,
        TypeScriptProducerStatusHandleV1, diagnostics_absence_problem, membership_unknown_problem,
        safe_problem_message, session_structural_refusal_problem, symbol_temporal_state,
        unchecked_owner_problem, unpublished_diagnostics_problem, valid_owned_primitive_request,
        validate_admitted_root_uri,
    };
    use tracedecay_contracts::retrieval::{
        CodeGraphReadFreshnessV1, GraphRelationRequest, ImplementationSelector,
        ImplementationsRequest, ResultProjection, RetrievalOrder, RetrievalRequestMeta,
        SessionRetrievalBudgetStageV1, SessionRetrievalStructuralRefusalV1, SignatureSearchRequest,
        SymbolGraphPage, SymbolGraphScope, SymbolSearchPrimitiveRequest, TypeHierarchyRequest,
    };
    use tracedecay_contracts::{
        ApplicationProblemDetailV1, ApplicationProblemKind, DiagnosticsSearchedTsconfigV1,
        FreshnessState, LegalAction, PageRequest, RetryDirective, SafeDiagnostic,
    };
    use tracedecay_domain::{
        CodeGenerationId, EphemeralSanitizedQueryViewV1, QueryNormalizationRevision,
        SanitizerRevision, UtcMicros,
    };
    use url::Url;

    // These anonymous constants are compile-time object-safety contracts:
    // rustc rejects either `dyn Trait` parameter if the trait stops being
    // object safe, without adding runtime tests or unused helper items.
    const _: fn(&dyn PrimitiveDispatch) = |_| {};
    const _: fn(&dyn ExtendedPrimitivePort) = |_| {};

    #[test]
    fn stale_symbol_page_carries_items_and_generation_freshness() {
        let generation =
            CodeGenerationId::new("generation.symbol-page.stale.1").expect("generation");
        let page = SymbolGraphPage::complete(
            generation.clone(),
            CodeGraphReadFreshnessV1::LastCompleteStale {
                sealed_at: UtcMicros(10),
                rebuild_in_flight: true,
            },
            vec!["symbol"],
            Some(1),
            None,
        );
        let temporal = symbol_temporal_state(&page, UtcMicros(20));

        assert_eq!(page.items, vec!["symbol"]);
        assert_eq!(page.generation, generation.clone());
        assert_eq!(temporal.code_graph_freshness, Some(page.freshness));
        assert_eq!(temporal.source_generation, Some(generation));
        assert_eq!(temporal.freshness, FreshnessState::Stale);
    }

    /// A diagnostics read that reached no publishing authority must not render
    /// as an empty success page: "no diagnostics exist" and "no authority
    /// answered" are different answers, and only the second is retryable.
    #[test]
    fn absent_diagnostics_authority_is_a_typed_state_not_an_empty_success() {
        let project = tempfile::tempdir().expect("project root");
        for (reason, kind, code) in [
            (
                None,
                ApplicationProblemKind::Unavailable,
                "application.diagnostics.unavailable",
            ),
            (
                Some(OmissionReason::Unavailable),
                ApplicationProblemKind::Unavailable,
                "application.diagnostics.unavailable",
            ),
            (
                Some(OmissionReason::Stale),
                ApplicationProblemKind::Unavailable,
                "application.diagnostics.stale",
            ),
            (
                Some(OmissionReason::Redacted),
                ApplicationProblemKind::Unavailable,
                "application.diagnostics.redacted",
            ),
            (
                Some(OmissionReason::Unsupported),
                ApplicationProblemKind::Unsupported,
                "application.diagnostics.unsupported",
            ),
        ] {
            let problem = diagnostics_absence_problem(
                reason,
                project.path(),
                None,
                &TypeScriptProducerStatusHandleV1::default(),
            )
            .expect("typed diagnostics absence");
            assert_eq!(problem.kind(), kind, "reason {reason:?}");
            assert_eq!(
                problem
                    .diagnostic()
                    .map(|diagnostic| diagnostic.code.as_str()),
                Some(code),
                "reason {reason:?}"
            );
            assert!(
                !problem.legal_actions().is_empty(),
                "every diagnostics absence names a legal action: {reason:?}"
            );
        }
    }

    fn producer_state(
        status: &TypeScriptProducerStatusHandleV1,
    ) -> crate::diagnostics_producer::TypeScriptProducerStateV1 {
        crate::diagnostics_producer::TypeScriptProducerStateV1::new(
            status.clone(),
            crate::diagnostics_producer::test_compiler_admission(std::sync::Arc::new(
                tracedecay_process_resources::background_cpu::ProcessBackgroundCpuV1::new(
                    std::num::NonZeroUsize::new(1).unwrap(),
                ),
            )),
        )
    }

    /// A project with no publication is described through the producer route
    /// that would change that, never as a bare "no producer" with nothing to do,
    /// and only from what the producer published, never a reading of the
    /// project's configuration.
    #[tokio::test]
    async fn unpublished_diagnostics_name_the_producer_route() {
        let project = tempfile::tempdir().expect("project root");
        let root = project.path();
        let file = Path::new("packages/app/src/index.ts");

        let unappointed = TypeScriptProducerStatusHandleV1::default();
        let none =
            unpublished_diagnostics_problem(root, Some(file), &unappointed).expect("no producer");
        assert_eq!(none.kind(), ApplicationProblemKind::Unsupported);
        assert_eq!(none.legal_actions(), [LegalAction::CorrectRequest]);
        assert!(
            none.diagnostic()
                .expect("diagnostic")
                .message
                .contains("tracedecay_diagnose")
        );

        let status = TypeScriptProducerStatusHandleV1::default();
        let mut state = producer_state(&status);
        let discovering =
            unpublished_diagnostics_problem(root, Some(file), &status).expect("discovering");
        assert_eq!(discovering.kind(), ApplicationProblemKind::Unavailable);
        assert_eq!(discovering.legal_actions(), [LegalAction::Retry]);
        assert_eq!(
            discovering.diagnostic().expect("diagnostic").code,
            "application.diagnostics.pending"
        );

        crate::diagnostics_producer::publish_typescript_discovery_v1(root, &[], &mut state).await;
        for (scope, detail) in [
            (
                None,
                ApplicationProblemDetailV1::DiagnosticsUnsupported {
                    file: None,
                    searched: Vec::new(),
                },
            ),
            (
                Some(file),
                ApplicationProblemDetailV1::DiagnosticsUnsupported {
                    file: Some("packages/app/src/index.ts".to_owned()),
                    searched: ["packages/app/src", "packages/app", "packages", ""]
                        .map(|dir| DiagnosticsSearchedTsconfigV1 {
                            path: if dir.is_empty() {
                                "tsconfig.json".to_owned()
                            } else {
                                format!("{dir}/tsconfig.json")
                            },
                            present: false,
                        })
                        .to_vec(),
                },
            ),
        ] {
            let no_tsconfig =
                unpublished_diagnostics_problem(root, scope, &status).expect("no tsconfig");
            assert_eq!(no_tsconfig.detail(), Some(&detail));
            assert_eq!(no_tsconfig.kind(), ApplicationProblemKind::Unsupported);
            assert_eq!(
                no_tsconfig.legal_actions(),
                [LegalAction::CorrectRequest],
                "a project without an automatic producer is routed to tracedecay_diagnose"
            );
            let message = no_tsconfig
                .diagnostic()
                .expect("diagnostic")
                .message
                .clone();
            assert!(message.contains("tracedecay_diagnose"), "{message}");
        }

        // The issue #2025 layout: a package tsconfig extending a root base, no
        // root tsconfig.json, and a pnpm workspace that is not installed.
        std::fs::create_dir_all(root.join("packages/app/src")).expect("package");
        std::fs::write(
            root.join("tsconfig.base.json"),
            "{ \"compilerOptions\": {} }",
        )
        .expect("base");
        std::fs::write(
            root.join("packages/app/tsconfig.json"),
            "{ \"extends\": \"../../tsconfig.base.json\", \"include\": [\"src\"] }",
        )
        .expect("package tsconfig");
        std::fs::write(root.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n").expect("lock");
        crate::diagnostics_producer::publish_typescript_discovery_v1(
            root,
            &tracedecay_lsp::typescript_projects(root).expect("tsconfig discovery"),
            &mut state,
        )
        .await;
        for scope in [None, Some(file)] {
            let missing =
                unpublished_diagnostics_problem(root, scope, &status).expect("missing compiler");
            assert_eq!(missing.kind(), ApplicationProblemKind::Unsupported);
            assert_eq!(missing.legal_actions(), [LegalAction::Refresh]);
            assert_eq!(
                missing.diagnostic().expect("diagnostic").code,
                "application.diagnostics.producer-missing"
            );
            let message = missing.diagnostic().expect("diagnostic").message.clone();
            assert!(
                message.contains("`pnpm install`")
                    && message.contains("packages/app/tsconfig.json"),
                "the refusal names the nearest tsconfig and the workspace install: {message}"
            );
        }
        assert!(
            unchecked_owner_problem(
                root,
                file,
                &status,
                &tracedecay_domain::test_fixtures::id::<CodeGenerationId>("generation.any")
            )
            .expect("owner state")
            .is_some(),
            "an empty page is no evidence for a file whose compiler is missing"
        );
        assert!(
            unchecked_owner_problem(
                root,
                file,
                &unappointed,
                &tracedecay_domain::test_fixtures::id::<CodeGenerationId>("generation.any")
            )
            .expect("owner state")
            .is_none(),
            "without a producer's record the publication is the only answer"
        );
    }

    #[test]
    fn producer_reported_text_is_bounded_and_control_free() {
        let long = format!("tsc said:\u{7}\n{}", "x".repeat(2_000));
        let message = safe_problem_message(&long);
        assert!(message.len() <= MAX_SAFE_DIAGNOSTIC_MESSAGE_BYTES);
        assert!(!message.chars().any(char::is_control), "{message:?}");
        SafeDiagnostic::new("application.diagnostics.producer-failed", message)
            .expect("bounded text satisfies the safe diagnostic contract");
    }

    #[test]
    fn failed_reference_membership_requires_revalidation() {
        let problem = membership_unknown_problem(
            Path::new("/workspace"),
            Path::new("/workspace/packages/app/tsconfig.json"),
            "TS5083: Cannot read file",
        )
        .expect("failed reference problem");
        assert_eq!(problem.kind(), ApplicationProblemKind::Unsupported);
        assert_eq!(problem.retry(), RetryDirective::AfterRevalidate);
        assert_eq!(problem.legal_actions(), [LegalAction::Refresh]);
        let diagnostic = problem.diagnostic().expect("diagnostic");
        assert_eq!(
            diagnostic.code,
            "application.diagnostics.membership-unknown"
        );
        assert!(diagnostic.message.contains("packages/app/tsconfig.json"));
        assert!(diagnostic.message.contains("TS5083: Cannot read file"));
    }

    #[test]
    fn session_structural_refusals_are_non_retryable_and_diagnostic() {
        for (refusal, code) in [
            (
                SessionRetrievalStructuralRefusalV1::CursorManifestLimitExceeded {
                    kind: tracedecay_domain::CursorManifestLimitKindV1::Participants,
                    observed: 257,
                    maximum: 256,
                },
                "application.retrieval.session-cursor-manifest-participants-limit-exceeded",
            ),
            (
                SessionRetrievalStructuralRefusalV1::CursorManifestLimitExceeded {
                    kind: tracedecay_domain::CursorManifestLimitKindV1::CanonicalBytes,
                    observed: 65_537,
                    maximum: 65_536,
                },
                "application.retrieval.session-cursor-manifest-canonical-bytes-limit-exceeded",
            ),
            (
                SessionRetrievalStructuralRefusalV1::BudgetExhausted {
                    stage: SessionRetrievalBudgetStageV1::ContextTokens,
                    accounting: None,
                },
                "application.retrieval.session-budget-context-tokens",
            ),
        ] {
            let problem = session_structural_refusal_problem(refusal).expect("typed refusal");
            assert_eq!(
                problem.kind(),
                tracedecay_contracts::ApplicationProblemKind::InvalidRequest
            );
            assert_eq!(
                problem
                    .diagnostic()
                    .map(|diagnostic| diagnostic.code.as_str()),
                Some(code)
            );
            assert_eq!(problem.retry(), RetryDirective::Never);
            assert_eq!(problem.legal_actions(), &[LegalAction::CorrectRequest]);
        }
    }

    #[test]
    fn primitive_dispatch_capacity_fails_closed_and_recovers() {
        let capacity = PrimitiveCapacity::new(1);
        let permit = capacity.try_acquire().expect("first permit");
        assert!(capacity.try_acquire().is_none());
        drop(permit);
        assert!(capacity.try_acquire().is_some());
    }

    #[test]
    fn admitted_root_uri_must_be_an_absolute_file_url() {
        let fixture = tempfile::tempdir().expect("admitted root fixture");
        let valid = Url::from_directory_path(fixture.path())
            .expect("fixture root must convert to a file URL");
        assert!(validate_admitted_root_uri(valid.as_str()).is_ok());

        let mut with_query = valid.clone();
        with_query.set_query(Some("other=true"));
        let mut with_fragment = valid;
        with_fragment.set_fragment(Some("other"));
        for invalid in [
            "file:relative".to_owned(),
            "https://example.com/project".to_owned(),
            with_query.to_string(),
            with_fragment.to_string(),
        ] {
            assert!(validate_admitted_root_uri(&invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn typed_system_request_round_trips_without_value_parameters() {
        let request = PrimitiveRequest::StorageStatus(StorageStatusPrimitiveRequest {
            include_details: true,
        });
        let encoded = serde_json::to_value(request).expect("encode typed request");
        assert!(matches!(
            serde_json::from_value(encoded).expect("decode typed request"),
            PrimitiveRequest::StorageStatus(_)
        ));

        let legacy_value_parameter_request = serde_json::json!({
            "primitive": "operational",
            "request": {
                "operation": "status",
                "parameters": {},
                "maximum_output_bytes": 4096,
            },
        });
        assert!(
            serde_json::from_value::<PrimitiveRequest>(legacy_value_parameter_request).is_err()
        );
    }

    #[test]
    fn invalid_owned_symbol_request_is_rejected_before_port_dispatch() {
        let meta = || {
            RetrievalRequestMeta::current(
                PageRequest::first(10).expect("page"),
                ResultProjection::Evidence,
                RetrievalOrder::StableIdentity,
            )
        };
        let query = EphemeralSanitizedQueryViewV1::sanitize(
            "query".to_owned(),
            SanitizerRevision::new("sanitizer.test").expect("sanitizer"),
            QueryNormalizationRevision::new("normalization.test").expect("normalization"),
        )
        .expect("query");
        let requests = [
            PrimitiveRequest::SymbolSearch(SymbolSearchPrimitiveRequest {
                query,
                scope: SymbolGraphScope {
                    path_prefix: Some("../other".to_owned()),
                },
                lazy_index_ignored_dependencies: false,
                meta: meta(),
            }),
            PrimitiveRequest::SignatureSearch(SignatureSearchRequest {
                returns: None,
                params: Vec::new(),
                is_async: None,
                scope: SymbolGraphScope::default(),
                meta: meta(),
            }),
            PrimitiveRequest::Implementations(ImplementationsRequest {
                selector: ImplementationSelector::Method {
                    name: String::new(),
                },
                scope: SymbolGraphScope::default(),
                meta: meta(),
            }),
            PrimitiveRequest::TypeHierarchy(TypeHierarchyRequest {
                node_id: "node".to_owned(),
                maximum_depth: 0,
                scope: SymbolGraphScope::default(),
                meta: meta(),
            }),
            PrimitiveRequest::Callers(GraphRelationRequest {
                node_id: "node".to_owned(),
                maximum_depth: 0,
                resolve_trait_dispatch: false,
                scope: SymbolGraphScope::default(),
                meta: meta(),
            }),
        ];

        assert!(
            requests
                .iter()
                .all(|request| !valid_owned_primitive_request(request))
        );
    }
}
