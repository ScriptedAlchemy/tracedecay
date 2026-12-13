//! Callable application operations over the latest sealed query generation.
//!
//! This is the production consumer of the exact, lexical, and graph owners.
//! It selects one already-mounted worktree generation and translates the
//! generic lane evidence into the typed application-operation records.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use serde::Serialize;

use tracedecay_code_index::graph_projection::{
    CodeGraphInteractiveReader, CodeGraphProjectionStore, CodeGraphReadCostMeter,
    CodeGraphReadinessRequirement, CodeGraphSymbolRefV1, InteractiveCatalogReaderLeaseV1,
    UnresolvedCallerGapsV1,
};
use tracedecay_contracts::retrieval::{
    CodeFacetDimension, CodeFacetRecord, CodeFacetRequest, CodeLexicalField, CodeNavigationRequest,
    CodeTimelineRecord, CodeTimelineRequest, SymbolPrimitiveRecord, SymbolRelationRecord,
    TypeHierarchyRecord,
};
use tracedecay_contracts::{
    ApplicationProblem, CallableCodeQueryFuture, CallableCodeQueryPort, CancellationObservation,
    CancellationStage, CodeHierarchyRequest, CodeImpactRequest, CodeImplementationsRequest,
    CodeOccurrenceRecord, CodeQueryPage, CodeRelationRequest, CodeSignatureRequest,
    CodeSymbolSearchRequest, CoverageCompleteness, CoverageDomainState, EvidenceCoverage,
    EvidenceDomain, ExactOccurrenceRecord, ExactOccurrenceRequest, FreshnessState,
    LexicalOccurrenceRecord, ModuleApiRequest, Omission, OmissionReason, OpaqueCursor,
    OperationBudgetUsage, PageCursor, PageState, PhraseSearchRequest, QualifiedNameRequest,
    RequestAdmission, RequestContext, RequestCostReceiptV1, RetrievalEvidence,
    RetrievalPortContext, RetrievalPortOutcome, RetryDirective, SourceMetadataRecord,
    SourceMetadataRequest, TemporalState,
};
use tracedecay_domain::{
    AuthorizationRevision, CodeGenerationId, CodeGenerationManifestV1, CodeSearchChunkId,
    ComponentRevision, CursorBindingMismatchV1, CursorBindingV1, ExactAdmissionRuleRevision,
    ExactFieldV1, FileOccurrenceId, FreshnessVectorDigest, ManifestDigest, NodeKind, PrincipalId,
    QueryNormalizationRevision, RelationEdgeKindV1, RetrievalBudget, RetrievalBudgetUsage,
    RetrievalFailure, RetrievalRequest, RetrievalScope, RetrievalSnapshot, RetrieverOutcome,
    SanitizedCodeSnapshotV1, SanitizerRevision, ScoreDomainId, SingleRootScopeV1,
    SymbolOccurrenceId, TemporalModeV1, UtcMicros, VectorWatermark, canonical_sha256,
};
use tracedecay_runtime_core::native_runtime;
use tracedecay_tool_catalog::SortContractId;

use super::{
    CodeIndexSchedulerRegistryV1, DaemonCodeIndexPublicationStoreV1, LatestCodeTextGenerationV1,
    LatestCompleteCodeIndexV1, ProductionCodeIndexQueryOwnersV1,
    registry::{
        UniqueMountedWorktree, graph_cursor_retention::GraphCursorRetentionV1,
        latest_matches_scope_identity, unique_mounted_for_scope,
    },
};
use tracedecay_query::code_search;
use tracedecay_query::retrieval::exact::{
    CentralExactAdmissionAuthorityV1, ExactAdmissionAuthority, ExactLaneRequest,
};
use tracedecay_query::retrieval::graph::graph_read_cancellation;
use tracedecay_query::retrieval::lexical::{
    LexicalFieldFilterV1, LexicalFieldV1, LexicalLaneRequest, lexical_query_parts,
};
use tracedecay_query::retrieval::ports::{
    CodeCandidateBindingV1, RetrievalExecutionControl, RetrievalPortError,
};
use tracedecay_query::retrieval::{
    AdmittedGenerationContextV1, NativeCodeOccurrenceV1, NativeExactRecordV1, NativeLanePageV1,
    NativeLexicalRecordV1, NativeRecordReadPortV1, NativeSymbolRecordV1, PreparedQueryBindingsV1,
    PreparedQueryErrorV1, PreparedQueryRoutingBindingsV1, PreparedQueryV1,
    QueryExecutionContractErrorV1, route_authenticated_prepared_query_cursor,
};

const CALLABLE_CODE_SORT: &str = "sort.application.code-index.v1";
/// Inbound kinds `code_callers` and `code_references` share: call sites,
/// usages, type references, and annotations. Walking `Calls` alone dropped
/// import/type/`new` rows and then claimed a complete empty page.
const CALLER_AND_REFERENCE_KINDS: [RelationEdgeKindV1; 4] = [
    RelationEdgeKindV1::Calls,
    RelationEdgeKindV1::Uses,
    RelationEdgeKindV1::TypeOf,
    RelationEdgeKindV1::Annotates,
];
const MAX_GENERATION_RESOLUTION_WAIT: Duration = Duration::from_secs(30);
/// Leave enough of the carried dispatch budget for timeout projection and the
/// typed response to cross the enclosing boundary.
const GENERATION_RESOLUTION_SETTLEMENT_MARGIN: Duration = Duration::from_secs(1);

type GenerationResolutionResultV1<T> =
    Result<Option<T>, code_search::CodeIndexSearchUnavailableReasonV1>;

enum GenerationResolutionSettlementV1<T> {
    Completed(GenerationResolutionResultV1<T>),
    JoinFailed,
    Terminated(code_search::CodeIndexSearchUnavailableReasonV1),
}

fn finish_generation_resolution<T>(
    settlement: GenerationResolutionSettlementV1<T>,
) -> GenerationResolutionResultV1<T> {
    match settlement {
        GenerationResolutionSettlementV1::Completed(result) => result,
        GenerationResolutionSettlementV1::JoinFailed => {
            Err(code_search::CodeIndexSearchUnavailableReasonV1::Internal)
        }
        GenerationResolutionSettlementV1::Terminated(reason) => Err(reason),
    }
}

/// Validated once per process. Live query pages and the unavailable
/// constructor share this identifier; do not rebuild it on the failure path.
static CALLABLE_CODE_SORT_CONTRACT: LazyLock<SortContractId> = LazyLock::new(|| {
    SortContractId::new(CALLABLE_CODE_SORT).unwrap_or_else(|_| panic!("static sort id"))
});

fn empty_callable_page() -> PageState {
    PageState {
        sort_contract_id: CALLABLE_CODE_SORT_CONTRACT.clone(),
        sort_revision: 1,
        total: Some(0),
        returned: 0,
        cursor: None,
        expires_at: None,
    }
}

mod graph_control;
use graph_control::{
    CallableRetrievalExecutionControl, current_utc_micros, graph_budget_for_request,
};

/// The reserved [`CodeGenerationId`] a caller supplies to request ordinary
/// (unpinned) search: it pins no specific immutable generation, so the serving
/// generation is resolved through the three-tier freshness ladder to the latest
/// complete compatible generation (NEXT.md clause 8). Any other value is an
/// explicit caller pin that is served generation-bound and read-only.
pub const UNPINNED_LATEST_GENERATION_SENTINEL: &str = "code-generation:unpinned-latest.v1";

/// Construct the reserved unpinned-latest [`CodeGenerationId`] sentinel a caller
/// passes when it wants the freshness-resolved latest complete generation
/// rather than a pinned one.
#[cfg(test)]
pub fn unpinned_latest_generation() -> CodeGenerationId {
    CodeGenerationId::new(UNPINNED_LATEST_GENERATION_SENTINEL)
        .unwrap_or_else(|_| panic!("static unpinned-latest generation sentinel is valid"))
}

pub fn callable_query_sanitizer_revision() -> SanitizerRevision {
    SanitizerRevision::new(tracedecay_query::retrieval::QUERY_SANITIZER_REVISION_V1)
        .unwrap_or_else(|_| panic!("static sanitizer revision"))
}

pub fn callable_query_normalization_revision() -> QueryNormalizationRevision {
    QueryNormalizationRevision::new(tracedecay_query::retrieval::QUERY_NORMALIZATION_REVISION_V1)
        .unwrap_or_else(|_| panic!("static normalization revision"))
}

fn is_unpinned_latest(generation: &CodeGenerationId) -> bool {
    generation.as_str() == UNPINNED_LATEST_GENERATION_SENTINEL
}

impl CodeIndexSchedulerRegistryV1 {
    /// Compose real exact/lexical/graph lane outcomes only through the query
    /// profile and query/cursor key authority mounted for this exact admitted
    /// scope.
    pub async fn compose_query_fallback(
        &self,
        scope: &tracedecay_contracts::ResolvedScope,
        request: &tracedecay_domain::RetrievalRequest,
        query_view: &tracedecay_domain::EphemeralSanitizedQueryViewV1,
        lanes: Vec<tracedecay_query::retrieval::fusion::CompositionLaneInput>,
        anchor_tiers: &std::collections::BTreeMap<tracedecay_domain::RetrievalAnchorId, u32>,
        page_size: usize,
        cursor: Option<&tracedecay_domain::RetrievalCursor>,
    ) -> Result<
        tracedecay_query::retrieval::AuthorizedQueryFallbackV1,
        tracedecay_query::retrieval::QueryAuthorityErrorV1,
    > {
        let authority = self
            .query_authority_for_scope(scope)
            .await
            .ok_or(tracedecay_query::retrieval::QueryAuthorityErrorV1::AuthorityUnavailable)?;
        authority.compose(request, query_view, lanes, anchor_tiers, page_size, cursor)
    }

    pub async fn generation_for(
        &self,
        scope: &tracedecay_contracts::ResolvedScope,
        generation_id: &CodeGenerationId,
    ) -> Result<Option<LatestCompleteCodeIndexV1>, code_search::CodeIndexSearchUnavailableReasonV1>
    {
        self.generation_for_controlled(scope, generation_id, None)
            .await
    }

    #[tracing::instrument(name = "query.generation.resolve", level = "trace", skip_all)]
    pub async fn generation_for_controlled(
        &self,
        scope: &tracedecay_contracts::ResolvedScope,
        generation_id: &CodeGenerationId,
        control: Option<super::branch_generations::BranchGenerationReadControlV1>,
    ) -> Result<Option<LatestCompleteCodeIndexV1>, code_search::CodeIndexSearchUnavailableReasonV1>
    {
        let (scheduler, serving_generation) = {
            let mounted = self.mounted.lock().await;
            match unique_mounted_for_scope(&mounted, scope) {
                UniqueMountedWorktree::One { worktree, .. } => (
                    std::sync::Arc::clone(&worktree.scheduler),
                    std::sync::Arc::clone(&worktree.serving_generation),
                ),
                UniqueMountedWorktree::None => {
                    return finish_generation_resolution(
                        GenerationResolutionSettlementV1::Completed(Ok(None)),
                    );
                }
                UniqueMountedWorktree::Ambiguous => {
                    return finish_generation_resolution(
                        GenerationResolutionSettlementV1::Completed(Err(
                            code_search::CodeIndexSearchUnavailableReasonV1::GenerationUnavailable,
                        )),
                    );
                }
            }
        };
        let scope = scope.clone();
        let generation_id = generation_id.clone();
        let terminal_control = control.clone();
        // The blocking side may park on the single-flight decode barrier for a
        // sealed generation, which is an O(store) sweep. Do not hold an admission
        // slot across it.
        let task = native_runtime::spawn_blocking(move || {
            if let Some(reason) = control
                .as_ref()
                .and_then(super::branch_generations::BranchGenerationReadControlV1::termination)
            {
                return Err(reason);
            }
            if let Some(generation) = serving_generation
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .as_ref()
                .filter(|generation| {
                    generation.generation.manifest().generation_id == generation_id
                        && latest_matches_scope_identity(generation, &scope)
                })
                .cloned()
            {
                return Ok(Some(generation));
            }

            let scheduler = {
                let _span =
                    tracing::trace_span!("query.generation.resolve.scheduler_wait").entered();
                {
                    scheduler
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                }
            };
            let generation = {
                let _span = tracing::trace_span!("query.generation.resolve.load").entered();
                {
                    scheduler.generation(&generation_id).map_err(|error| {
                            match error {
                        super::CodeIndexSchedulerErrorV1::Production(
                            tracedecay_code_index::production::CodeIndexProductionErrorV1::Publication(
                                error,
                            ),
                        ) => DaemonCodeIndexPublicationStoreV1::exact_read_error(error),
                        _ => code_search::CodeIndexSearchUnavailableReasonV1::Internal,
                    }
                        })
                }
            }?;
            Ok(generation.filter(|generation| latest_matches_scope_identity(generation, &scope)))
        });
        let settlement = match crate::ports::park_admission(
            crate::code_index_task_support::settle_owned_blocking_task(
                task,
                std::time::Duration::from_millis(10),
                || {
                    terminal_control.as_ref().and_then(
                        super::branch_generations::BranchGenerationReadControlV1::termination,
                    )
                },
            ),
        )
        .await
        {
            Ok(Ok(result)) => GenerationResolutionSettlementV1::Completed(result),
            Ok(Err(_)) => GenerationResolutionSettlementV1::JoinFailed,
            Err(reason) => GenerationResolutionSettlementV1::Terminated(reason),
        };
        finish_generation_resolution(settlement)
    }

    /// Resolve the generation a callable-code query serves.
    ///
    /// An explicit, caller-pinned generation is matched exactly and served
    /// generation-bound and read-only, the freshness ladder is deliberately
    /// bypassed so a pin is a stable, reproducible read. The reserved unpinned
    /// sentinel instead runs the three-tier freshness ladder and serves the
    /// latest complete compatible generation, so out-of-band changes are
    /// reconciled at query admission without any standing filesystem watcher.
    /// Partial, stale, failed, or incompatible generations never surface here:
    /// the ladder only ever returns the latest complete generation.
    pub async fn resolve_serving_generation(
        &self,
        request: &RequestContext,
        requested: &CodeGenerationId,
        page: &tracedecay_contracts::PageRequest,
        authority: &tracedecay_query::retrieval::QueryAuthorityV1,
        routing: &PreparedQueryRoutingBindingsV1,
    ) -> Result<LatestCompleteCodeIndexV1, PreparedQueryErrorV1> {
        let wait = remaining_generation_resolution_wait(request)
            .ok_or(PreparedQueryErrorV1::Unavailable)?;
        let deadline = std::time::Instant::now() + wait;
        let resolution = async {
            if let Some(cursor) = page.cursor.as_ref() {
                let expected_generation = (!is_unpinned_latest(requested)).then_some(requested);
                let scope = request.scope().clone();
                route_authenticated_prepared_query_cursor(
                    authority,
                    routing,
                    cursor.as_str(),
                    current_utc_micros()?,
                    expected_generation,
                    |generation| async move { self.generation_for(&scope, &generation).await },
                )?
                .await
                .map_err(|_| PreparedQueryErrorV1::Unavailable)?
                // The generation this authenticated cursor pages is no
                // longer held, so no later retry can serve it either.
                .ok_or(PreparedQueryErrorV1::Stale)
            } else if is_unpinned_latest(requested) {
                self.latest_complete_fresh_for_scope_awaiting_seat(request.scope(), deadline)
                    .await
                    .ok_or(PreparedQueryErrorV1::Unavailable)
            } else {
                self.generation_for(request.scope(), requested)
                    .await
                    .map_err(|_| PreparedQueryErrorV1::Unavailable)?
                    .ok_or(PreparedQueryErrorV1::GenerationNotHeld)
            }
        };
        let latest = native_runtime::timeout_at(deadline, resolution)
            .await
            .map_err(|_| PreparedQueryErrorV1::Unavailable)??;
        if !matches!(
            request.admission_at(current_utc_micros()?),
            RequestAdmission::Admitted
        ) {
            return Err(PreparedQueryErrorV1::Unavailable);
        }
        Ok(latest)
    }

    /// Resolve one exact text generation from either the cursor-authenticated
    /// route or an explicit caller pin. The ready serving slot is checked first
    /// because it is O(1); durable recovery remains the fallback.
    async fn exact_text_generation_for_route(
        &self,
        scope: &tracedecay_contracts::ResolvedScope,
        generation: &CodeGenerationId,
    ) -> Result<Option<LatestCodeTextGenerationV1>, code_search::CodeIndexSearchUnavailableReasonV1>
    {
        if let Some(latest) = self
            .latest_text_serving_for_scope(scope)
            .await
            .filter(|latest| latest.metadata().manifest().generation_id == *generation)
        {
            return Ok(Some(latest));
        }
        self.generation_for(scope, generation)
            .await
            .map(|latest| latest.map(|latest| latest.text_generation_handle()))
    }

    async fn resolve_text_serving_generation(
        &self,
        request: &RequestContext,
        requested: &CodeGenerationId,
        page: &tracedecay_contracts::PageRequest,
        authority: &tracedecay_query::retrieval::QueryAuthorityV1,
        routing: &PreparedQueryRoutingBindingsV1,
    ) -> Result<LatestCodeTextGenerationV1, PreparedQueryErrorV1> {
        let wait = remaining_generation_resolution_wait(request)
            .ok_or(PreparedQueryErrorV1::Unavailable)?;
        let resolution = async {
            if let Some(cursor) = page.cursor.as_ref() {
                let expected_generation = (!is_unpinned_latest(requested)).then_some(requested);
                let scope = request.scope().clone();
                route_authenticated_prepared_query_cursor(
                    authority,
                    routing,
                    cursor.as_str(),
                    current_utc_micros()?,
                    expected_generation,
                    |generation| async move {
                        self.exact_text_generation_for_route(&scope, &generation)
                            .await
                    },
                )?
                .await
                .map_err(|_| PreparedQueryErrorV1::Unavailable)?
                .ok_or(PreparedQueryErrorV1::Stale)
            } else if is_unpinned_latest(requested) {
                self.latest_text_fresh_for_scope(request.scope())
                    .await
                    .ok_or(PreparedQueryErrorV1::Unavailable)
            } else {
                self.exact_text_generation_for_route(request.scope(), requested)
                    .await
                    .map_err(|_| PreparedQueryErrorV1::Unavailable)?
                    .ok_or(PreparedQueryErrorV1::GenerationNotHeld)
            }
        };
        let latest = native_runtime::timeout(wait, resolution)
            .await
            .map_err(|_| PreparedQueryErrorV1::Unavailable)??;
        if !matches!(
            request.admission_at(current_utc_micros()?),
            RequestAdmission::Admitted
        ) {
            return Err(PreparedQueryErrorV1::Unavailable);
        }
        Ok(latest)
    }

    /// Resolve one exact graph generation from either the cursor-authenticated
    /// route or an explicit caller pin. Unlike the text route, the retained
    /// owner and graph retention own the fallback lookup.
    async fn exact_graph_generation_for_route(
        &self,
        scope: &tracedecay_contracts::ResolvedScope,
        generation: &CodeGenerationId,
    ) -> Result<Option<LatestCodeTextGenerationV1>, code_search::CodeIndexSearchUnavailableReasonV1>
    {
        if let Some(latest) = self
            .retained_text_owner_freshness_for_scope(scope)
            .await
            .map(|(latest, _)| latest)
            .filter(|latest| latest.metadata().manifest().generation_id == *generation)
        {
            return Ok(Some(latest));
        }
        self.retained_graph_generation_for_scope(scope, generation)
            .await
            .map_err(|_| code_search::CodeIndexSearchUnavailableReasonV1::GenerationUnavailable)
    }

    async fn resolve_graph_serving_generation(
        &self,
        request: &RequestContext,
        requested: &CodeGenerationId,
        page: &tracedecay_contracts::PageRequest,
        authority: &tracedecay_query::retrieval::QueryAuthorityV1,
        routing: &PreparedQueryRoutingBindingsV1,
    ) -> Result<LatestCodeTextGenerationV1, PreparedQueryErrorV1> {
        let wait = remaining_generation_resolution_wait(request)
            .ok_or(PreparedQueryErrorV1::Unavailable)?;
        let deadline = std::time::Instant::now() + wait;
        let resolution = async {
            if let Some(cursor) = page.cursor.as_ref() {
                let expected_generation = (!is_unpinned_latest(requested)).then_some(requested);
                let scope = request.scope().clone();
                route_authenticated_prepared_query_cursor(
                    authority,
                    routing,
                    cursor.as_str(),
                    current_utc_micros()?,
                    expected_generation,
                    |generation| async move {
                        self.exact_graph_generation_for_route(&scope, &generation)
                            .await
                    },
                )?
                .await
                .map_err(|_| PreparedQueryErrorV1::Unavailable)?
                .ok_or(PreparedQueryErrorV1::Stale)
            } else if is_unpinned_latest(requested) {
                self.current_text_owner_for_scope(request.scope(), deadline)
                    .await
                    .ok_or(PreparedQueryErrorV1::Unavailable)
            } else {
                self.exact_graph_generation_for_route(request.scope(), requested)
                    .await
                    .map_err(|_| PreparedQueryErrorV1::Unavailable)?
                    .ok_or(PreparedQueryErrorV1::GenerationNotHeld)
            }
        };
        let latest = native_runtime::timeout(wait, resolution)
            .await
            .map_err(|_| PreparedQueryErrorV1::Unavailable)??;
        if !matches!(
            request.admission_at(current_utc_micros()?),
            RequestAdmission::Admitted
        ) {
            return Err(PreparedQueryErrorV1::Unavailable);
        }
        Ok(latest)
    }
}

fn typed<T>(value: impl Into<String>) -> Result<T, String>
where
    T: TryFrom<String>,
    T::Error: std::fmt::Display,
{
    T::try_from(value.into()).map_err(|error| error.to_string())
}

fn retrieval_budget(page_size: u32) -> RetrievalBudget {
    RetrievalBudget {
        max_candidates_per_lane: page_size,
        max_fused_candidates: page_size,
        max_hydrated_results: page_size,
        max_hydration_bytes: u64::from(page_size).saturating_mul(65_536),
        deadline_micros: None,
    }
}

fn prepared_routing_bindings(
    context: &RetrievalPortContext<'_>,
    temporal_mode: TemporalModeV1,
    query_binding: CursorBindingV1,
    page_size: u32,
) -> Result<PreparedQueryRoutingBindingsV1, PreparedQueryErrorV1> {
    Ok(PreparedQueryRoutingBindingsV1 {
        scope_digest: context.request.scope().scope_digest.clone(),
        principal: typed::<PrincipalId>(context.request.actor().to_string())
            .map_err(|_| PreparedQueryErrorV1::Unavailable)?,
        root: SingleRootScopeV1 {
            repository: context.request.scope().repository_id.clone(),
            worktree: Some(context.request.scope().worktree_id.clone()),
            reference: context.request.scope().reference.clone(),
        },
        temporal_mode,
        query_binding,
        page_size,
        authorization_revision: AuthorizationRevision::new(format!(
            "authorization.grant.{}",
            context.request.grant().revision
        ))
        .map_err(|_| PreparedQueryErrorV1::Unavailable)?,
    })
}

pub fn maximum_retrieval_budget() -> RetrievalBudget {
    retrieval_budget(tracedecay_contracts::MAX_APPLICATION_PAGE_SIZE)
}

fn query_finished_at() -> UtcMicros {
    current_utc_micros().unwrap_or(UtcMicros(0))
}

fn generation_resolution_wait_from_remaining(remaining: Duration) -> Duration {
    remaining
        .saturating_sub(GENERATION_RESOLUTION_SETTLEMENT_MARGIN)
        .min(MAX_GENERATION_RESOLUTION_WAIT)
}

fn remaining_generation_resolution_wait(request: &RequestContext) -> Option<Duration> {
    let now = current_utc_micros().ok()?;
    if request.admission_at(now) != RequestAdmission::Admitted {
        return None;
    }
    let remaining = request.deadline().expires_at.0.checked_sub(now.0)?;
    let remaining = u64::try_from(remaining).ok().map(Duration::from_micros)?;
    Some(generation_resolution_wait_from_remaining(remaining))
}

fn base_request(
    context: &RetrievalPortContext<'_>,
    latest: &impl CallableServingGenerationV1,
    temporal_mode: TemporalModeV1,
    profile: &tracedecay_domain::FusionProfile,
) -> Result<RetrievalRequest, String> {
    let manifest = latest.manifest();
    let snapshot = latest.snapshot();
    Ok(RetrievalRequest {
        principal: typed::<PrincipalId>(context.request.actor().to_string())?,
        scope: RetrievalScope {
            privacy_domain: manifest.privacy_domain.clone(),
            root: SingleRootScopeV1 {
                repository: snapshot.repository.clone(),
                worktree: snapshot.worktree.clone(),
                reference: snapshot.reference.clone(),
            },
        },
        temporal_mode,
        snapshot: RetrievalSnapshot {
            watermarks: VectorWatermark::default(),
            freshness_digest: FreshnessVectorDigest::new(manifest.snapshot_digest.as_str())
                .map_err(|error| error.to_string())?,
            authorization_revision: AuthorizationRevision::new(format!(
                "authorization.grant.{}",
                context.request.grant().revision
            ))
            .map_err(|error| error.to_string())?,
            captured_at: manifest.seal.sealed_at,
        },
        profile_id: profile.profile_id.clone(),
        budget: profile.retrieval_budget,
    })
}

fn unavailable<T>(finished_at: tracedecay_domain::UtcMicros) -> RetrievalPortOutcome<T> {
    RetrievalPortOutcome::Unavailable(unanswered_evidence(finished_at))
}

fn unanswered_evidence<T>(finished_at: tracedecay_domain::UtcMicros) -> RetrievalEvidence<T> {
    RetrievalEvidence {
        payload: None,
        temporal: TemporalState::current(finished_at),
        evidence_authorities: Vec::new(),
        coverage: EvidenceCoverage {
            requested_domains: vec![EvidenceDomain::Symbol],
            visited: None,
            eligible: None,
            returned: 0,
            completeness: CoverageCompleteness::Unknown,
            domains: vec![CoverageDomainState {
                domain: EvidenceDomain::Symbol,
                completeness: CoverageCompleteness::Unknown,
            }],
        },
        omissions: Vec::new(),
        scores: Vec::new(),
        contributions: Vec::new(),
        page: empty_callable_page(),
        finished_at,
        budget: OperationBudgetUsage::default(),
        cancellation: None,
        cost: None,
    }
}

fn unavailable_for_generation<T>(
    finished_at: tracedecay_domain::UtcMicros,
    generation: CodeGenerationId,
) -> RetrievalPortOutcome<T> {
    let RetrievalPortOutcome::Unavailable(mut evidence) = unavailable(finished_at) else {
        unreachable!("unavailable helper returns the unavailable variant")
    };
    evidence.temporal.source_generation = Some(generation);
    evidence.omissions.push(Omission {
        domain: EvidenceDomain::Symbol,
        count: 0,
        reason: OmissionReason::Unavailable,
    });
    RetrievalPortOutcome::Unavailable(evidence)
}

/// A relation or navigation seed the caller named that this generation cannot
/// start from: a malformed id or one absent from the graph. Retrying the same
/// seed returns the same answer.
fn refused_start_symbol<T>(problem: ApplicationProblem) -> RetrievalPortOutcome<T> {
    RetrievalPortOutcome::Refused(unanswered_evidence(query_finished_at()), Box::new(problem))
}

fn rejected_cursor<T>(
    finished_at: UtcMicros,
    generation: CodeGenerationId,
    error: PreparedQueryErrorV1,
) -> RetrievalPortOutcome<T> {
    let RetrievalPortOutcome::Unavailable(mut evidence) = unavailable(finished_at) else {
        unreachable!("unavailable helper returns the unavailable variant")
    };
    // The unpinned sentinel asks this authority to resolve a generation; it
    // is never itself a source generation. If resolution fails before a
    // serving generation is selected, leave the source identity unbound so
    // the application reports the typed unavailable/cursor cause rather than
    // fabricating a generation mismatch against the sentinel.
    if !is_unpinned_latest(&generation) {
        evidence.temporal.source_generation = Some(generation);
    }
    let reason = match error {
        PreparedQueryErrorV1::Stale => OmissionReason::CursorExpired,
        PreparedQueryErrorV1::Foreign => OmissionReason::CursorForeign,
        PreparedQueryErrorV1::Unavailable => OmissionReason::Unavailable,
        PreparedQueryErrorV1::Invalid | PreparedQueryErrorV1::ParameterChanged { .. } => {
            return RetrievalPortOutcome::Refused(evidence, Box::new(cursor_refusal(&error)));
        }
        PreparedQueryErrorV1::GenerationNotHeld => {
            return RetrievalPortOutcome::Refused(
                evidence,
                Box::new(ApplicationProblem::not_found_or_not_authorized(
                    RetryDirective::Never,
                )),
            );
        }
    };
    evidence.omissions.push(Omission {
        domain: EvidenceDomain::Symbol,
        count: 0,
        reason,
    });
    // Only an unavailable authority is worth retrying; a rejected cursor
    // fails the same way every time it is presented.
    if reason == OmissionReason::Unavailable {
        RetrievalPortOutcome::Unavailable(evidence)
    } else {
        RetrievalPortOutcome::Failed(evidence)
    }
}

/// A cursor this request cannot redeem as presented.
fn cursor_refusal(error: &PreparedQueryErrorV1) -> ApplicationProblem {
    tracing::info!(%error, "callable code query refused its continuation cursor");
    let mismatch = match error {
        PreparedQueryErrorV1::ParameterChanged { parameter } => {
            CursorBindingMismatchV1::ParameterChanged { parameter }
        }
        _ => CursorBindingMismatchV1::Foreign,
    };
    ApplicationProblem::cursor_refused(&mismatch)
}

fn bounded_result<T>(
    page: CodeQueryPage<T>,
    coverage: tracedecay_domain::RetrieverCoverage,
    finished_at: tracedecay_domain::UtcMicros,
    partial_reason: Option<OmissionReason>,
    cursor_expires_at: Option<UtcMicros>,
) -> RetrievalPortOutcome<CodeQueryPage<T>> {
    let returned = page.items.len() as u64;
    let represented = page.total.unwrap_or(returned);
    let mut temporal = TemporalState::current(finished_at);
    temporal.source_generation = Some(page.generation.clone());
    let is_partial = partial_reason.is_some()
        || coverage.capped > 0
        || coverage.unknown > 0
        || represented < coverage.eligible
        || coverage.examined < coverage.eligible;
    let completeness = if is_partial {
        CoverageCompleteness::Partial
    } else {
        CoverageCompleteness::Complete
    };
    let evidence_coverage = EvidenceCoverage {
        requested_domains: vec![EvidenceDomain::Symbol],
        visited: Some(coverage.examined),
        eligible: Some(coverage.eligible),
        returned,
        completeness,
        domains: vec![CoverageDomainState {
            domain: EvidenceDomain::Symbol,
            completeness,
        }],
    };
    let omissions = is_partial
        .then(|| Omission {
            domain: EvidenceDomain::Symbol,
            count: coverage
                .eligible
                .saturating_sub(represented)
                .max(coverage.capped.saturating_add(coverage.unknown)),
            reason: partial_reason.unwrap_or(OmissionReason::Budget),
        })
        .into_iter()
        .collect();
    // `first_page` rejects `returned > total`. Both numbers are store readings
    // on a live query, so disagreement is a stale count, not a caller error.
    let page_state =
        PageState::first_page(CALLABLE_CODE_SORT_CONTRACT.clone(), 1, page.total, returned);
    let mut page_state = match page_state {
        Ok(page_state) => page_state,
        Err(error) => {
            tracing::warn!(
                %error,
                "bounded code query page state failed the application contract"
            );
            return unavailable_for_generation(finished_at, page.generation.clone());
        }
    };
    page_state.cursor = page.next_cursor.clone().map(PageCursor::from);
    page_state.expires_at = cursor_expires_at;
    let evidence = RetrievalEvidence {
        page: page_state,
        payload: Some(page),
        temporal,
        evidence_authorities: Vec::new(),
        coverage: evidence_coverage,
        omissions,
        scores: Vec::new(),
        contributions: Vec::new(),
        finished_at,
        budget: OperationBudgetUsage::default(),
        cancellation: None,
        cost: None,
    };
    if is_partial {
        RetrievalPortOutcome::Partial(evidence)
    } else {
        RetrievalPortOutcome::Completed(evidence)
    }
}

fn path_is_in_code_query_scope(path: &str, scope: &tracedecay_contracts::CodeQueryScope) -> bool {
    tracedecay_domain::path_matches_scope(path, scope.path_prefix.as_deref())
}

fn relation_edge_kind_name(kind: RelationEdgeKindV1) -> &'static str {
    match kind {
        RelationEdgeKindV1::Calls => "calls",
        RelationEdgeKindV1::Uses => "uses",
        RelationEdgeKindV1::TypeOf => "typeof",
        RelationEdgeKindV1::Contains => "contains",
        RelationEdgeKindV1::Implements => "implements",
        RelationEdgeKindV1::Extends => "extends",
        RelationEdgeKindV1::Annotates => "annotates",
        RelationEdgeKindV1::Returns => "returns",
        RelationEdgeKindV1::Receives => "receives",
    }
}

fn ascii_contains_ignore_case(haystack: &str, needle_lower: &str) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    haystack
        .as_bytes()
        .windows(needle_lower.len())
        .any(|window| window.eq_ignore_ascii_case(needle_lower.as_bytes()))
}

fn ascii_starts_with_ignore_case(haystack: &str, needle_lower: &str) -> bool {
    haystack
        .as_bytes()
        .get(..needle_lower.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(needle_lower.as_bytes()))
}

/// One-time point-lookup indices over a sealed generation's in-memory record
/// vectors.
///
/// Every map here replaces a linear `.iter().find(..)` scan that previously ran
/// once per retrieval candidate, making each serving lane
/// `O(candidates x records)`. Building the whole index costs a single
/// `O(files + chunks + symbols + edges)` pass, and
/// [`LatestCompleteCodeIndexV1::record_index`] memoizes it per generation so
/// concurrent queries share one build.
///
/// Equivalence rule: `Iterator::find` returns the *first* match, so duplicate
/// keys keep the lowest position (`or_insert` never overwrites) and the
/// adjacency lists stay in ascending position order. Indexed lookups therefore
/// return the same record the scan returned, and a key that is absent maps to
/// the same miss the scan produced.
pub struct GenerationRecordIndexV1 {
    files_by_occurrence: HashMap<FileOccurrenceId, usize>,
    chunks_by_id: HashMap<CodeSearchChunkId, usize>,
    symbols_by_occurrence: HashMap<SymbolOccurrenceId, usize>,
    chunk_by_symbol: HashMap<SymbolOccurrenceId, usize>,
    chunk_by_file_symbol: HashMap<(FileOccurrenceId, SymbolOccurrenceId), usize>,
    edges_from: HashMap<SymbolOccurrenceId, Vec<usize>>,
    edges_to: HashMap<SymbolOccurrenceId, Vec<usize>>,
    kind_facet_rows: Vec<(usize, usize)>,
    qualified_name_order: Vec<usize>,
    last_segment_order: Vec<usize>,
}

/// The final `::` segment of a qualified name, or the whole name when it has
/// none. `rsplit` always yields at least one item, so the fallback only
/// satisfies the type.
fn last_qualified_segment(qualified_name: &str) -> &str {
    qualified_name.rsplit("::").next().unwrap_or(qualified_name)
}

/// The sub-slice of `order` whose keys equal `selector`.
///
/// `order` must be sorted ascending by `key` with ties in ascending position
/// order, which is what [`GenerationRecordIndexV1::build`] produces; the
/// returned positions are therefore in the same ascending order a full scan
/// would have visited them.
fn sorted_positions_for<'a>(
    order: &'a [usize],
    selector: &str,
    key: impl Fn(usize) -> &'a str,
) -> &'a [usize] {
    let start = order.partition_point(|&position| key(position) < selector);
    let end = start + order[start..].partition_point(|&position| key(position) == selector);
    &order[start..end]
}

impl GenerationRecordIndexV1 {
    pub fn build(
        generation: &tracedecay_code_index::production::CodeIndexPublishedGenerationV1,
    ) -> Self {
        let files = &generation.snapshot().files;
        let mut files_by_occurrence = HashMap::with_capacity(files.len());
        for (position, file) in files.iter().enumerate() {
            files_by_occurrence
                .entry(file.file_occurrence_id.clone())
                .or_insert(position);
        }

        let chunks = generation.chunks().chunks();
        let mut chunks_by_id = HashMap::with_capacity(chunks.len());
        let mut chunk_by_symbol = HashMap::new();
        let mut chunk_by_file_symbol = HashMap::new();
        for (position, chunk) in chunks.iter().enumerate() {
            chunks_by_id.entry(chunk.id.clone()).or_insert(position);
            if let Some(symbol) = chunk.anchor.symbol_occurrence_id.as_ref() {
                chunk_by_symbol.entry(symbol.clone()).or_insert(position);
                chunk_by_file_symbol
                    .entry((chunk.anchor.file_occurrence_id.clone(), symbol.clone()))
                    .or_insert(position);
            }
        }

        let symbols = &generation.symbols().symbols;
        let mut symbols_by_occurrence = HashMap::with_capacity(symbols.len());
        for (position, record) in symbols.iter().enumerate() {
            symbols_by_occurrence
                .entry(record.occurrence.clone())
                .or_insert(position);
        }

        let mut qualified_name_order = (0..symbols.len()).collect::<Vec<_>>();
        qualified_name_order.sort_unstable_by(|left, right| {
            symbols[*left]
                .qualified_name
                .cmp(&symbols[*right].qualified_name)
                .then(left.cmp(right))
        });
        let mut last_segment_order = (0..symbols.len()).collect::<Vec<_>>();
        last_segment_order.sort_unstable_by(|left, right| {
            last_qualified_segment(&symbols[*left].qualified_name)
                .cmp(last_qualified_segment(&symbols[*right].qualified_name))
                .then(left.cmp(right))
        });

        // Keep only the symbol/file joins that `symbol_record_by_id` could
        // resolve. Facet reads can then use the borrowed lineage kind and file
        // path directly instead of allocating a complete application record
        // for every symbol on every request.
        let mut kind_facet_rows = Vec::with_capacity(symbols.len());
        for (symbol_position, symbol) in symbols.iter().enumerate() {
            let Some(chunk_position) = chunk_by_symbol.get(&symbol.occurrence) else {
                continue;
            };
            let file_occurrence = &chunks[*chunk_position].anchor.file_occurrence_id;
            let Some(file_position) = files_by_occurrence.get(file_occurrence) else {
                continue;
            };
            kind_facet_rows.push((symbol_position, *file_position));
        }

        let mut edges_from: HashMap<SymbolOccurrenceId, Vec<usize>> = HashMap::new();
        let mut edges_to: HashMap<SymbolOccurrenceId, Vec<usize>> = HashMap::new();
        for (position, edge) in generation.edges().iter().enumerate() {
            edges_from
                .entry(edge.from_occurrence.clone())
                .or_default()
                .push(position);
            edges_to
                .entry(edge.to_occurrence.clone())
                .or_default()
                .push(position);
        }

        Self {
            files_by_occurrence,
            chunks_by_id,
            symbols_by_occurrence,
            chunk_by_symbol,
            chunk_by_file_symbol,
            edges_from,
            edges_to,
            kind_facet_rows,
            qualified_name_order,
            last_segment_order,
        }
    }

    /// Position of the first snapshot file with this occurrence identity.
    pub fn file_position(&self, file: &FileOccurrenceId) -> Option<usize> {
        self.files_by_occurrence.get(file).copied()
    }

    /// Position of the first chunk with this chunk identity.
    pub fn chunk_position(&self, chunk: &CodeSearchChunkId) -> Option<usize> {
        self.chunks_by_id.get(chunk).copied()
    }

    /// Position of the first lineage symbol record with this occurrence.
    pub fn symbol_position(&self, symbol: &SymbolOccurrenceId) -> Option<usize> {
        self.symbols_by_occurrence.get(symbol).copied()
    }

    /// Position of the first chunk anchored to this symbol occurrence.
    pub fn chunk_position_for_symbol(&self, symbol: &SymbolOccurrenceId) -> Option<usize> {
        self.chunk_by_symbol.get(symbol).copied()
    }

    /// Position of the first chunk anchored to this file and symbol pair.
    pub fn chunk_position_for_file_symbol(
        &self,
        file: &FileOccurrenceId,
        symbol: &SymbolOccurrenceId,
    ) -> Option<usize> {
        self.chunk_by_file_symbol
            .get(&(file.clone(), symbol.clone()))
            .copied()
    }

    /// Ascending positions of the edges incident to `symbol` in the requested
    /// direction, preserving the order a full edge scan would have produced.
    pub fn incident_edge_positions(&self, symbol: &SymbolOccurrenceId, reverse: bool) -> &[usize] {
        let adjacency = if reverse {
            self.edges_to.get(symbol)
        } else {
            self.edges_from.get(symbol)
        };
        adjacency.map_or(&[][..], Vec::as_slice)
    }

    /// Resolvable symbol/file rows in canonical symbol position order.
    pub fn kind_facet_rows(&self) -> &[(usize, usize)] {
        &self.kind_facet_rows
    }

    /// Canonical symbol positions whose full qualified name equals `selector`.
    pub fn qualified_name_positions<'a>(
        &'a self,
        symbols: &'a [Arc<tracedecay_code_index::lineage::LineageSymbolRecordV1>],
        selector: &str,
    ) -> &'a [usize] {
        sorted_positions_for(&self.qualified_name_order, selector, |position| {
            symbols[position].qualified_name.as_str()
        })
    }

    /// Canonical symbol positions whose last qualified segment equals `selector`.
    pub fn last_segment_positions<'a>(
        &'a self,
        symbols: &'a [Arc<tracedecay_code_index::lineage::LineageSymbolRecordV1>],
        selector: &str,
    ) -> &'a [usize] {
        sorted_positions_for(&self.last_segment_order, selector, |position| {
            last_qualified_segment(&symbols[position].qualified_name)
        })
    }
}

impl NativeRecordReadPortV1 for LatestCompleteCodeIndexV1 {
    fn generation(&self) -> &CodeGenerationId {
        &self.generation.manifest().generation_id
    }

    fn occurrence(
        &self,
        binding: &CodeCandidateBindingV1,
    ) -> Result<NativeCodeOccurrenceV1, QueryExecutionContractErrorV1> {
        if &binding.occurrence.generation != NativeRecordReadPortV1::generation(self) {
            return Err(QueryExecutionContractErrorV1::GenerationMismatch);
        }
        let index = self.record_index();
        let file = index
            .file_position(&binding.occurrence.file)
            .map(|position| &self.generation.snapshot().files[position])
            .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?;
        let chunk = match binding.occurrence.chunk.as_ref() {
            Some(chunk_id) => Some(
                index
                    .chunk_position(chunk_id)
                    .map(|position| &self.generation.chunks().chunks()[position])
                    .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?,
            ),
            None => None,
        };
        Ok(NativeCodeOccurrenceV1 {
            file: binding.occurrence.file.clone(),
            symbol: binding.occurrence.symbol.clone(),
            chunk: binding.occurrence.chunk.clone(),
            path: file.logical_path.clone(),
            span: chunk.map_or(
                tracedecay_domain::SourceSpan {
                    start_byte: 0,
                    end_byte: 0,
                },
                |chunk| chunk.anchor.source_span,
            ),
        })
    }

    fn symbol(
        &self,
        symbol: &SymbolOccurrenceId,
        file: &FileOccurrenceId,
    ) -> Result<NativeSymbolRecordV1, QueryExecutionContractErrorV1> {
        let index = self.record_index();
        let lineage = index
            .symbol_position(symbol)
            .map(|position| &self.generation.symbols().symbols[position])
            .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?;
        let source = index
            .file_position(file)
            .map(|position| &self.generation.snapshot().files[position])
            .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?;
        let chunk = index
            .chunk_position_for_file_symbol(file, symbol)
            .map(|position| &self.generation.chunks().chunks()[position]);
        let qualified_name = lineage.qualified_name.clone();
        let name = qualified_name
            .rsplit("::")
            .next()
            .unwrap_or(&qualified_name)
            .to_owned();
        let end_line_zero_based = lineage
            .start_line
            .checked_add(
                lineage
                    .line_span
                    .checked_sub(1)
                    .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?,
            )
            .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?;
        let line = lineage
            .start_line
            .checked_add(1)
            .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?;
        let end_line = end_line_zero_based
            .checked_add(1)
            .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?;
        Ok(NativeSymbolRecordV1 {
            occurrence: symbol.clone(),
            name,
            qualified_name,
            kind: lineage.kind.clone(),
            path: source.logical_path.clone(),
            span: chunk.map_or(
                tracedecay_domain::SourceSpan {
                    start_byte: 0,
                    end_byte: 0,
                },
                |chunk| chunk.anchor.source_span,
            ),
            line,
            end_line,
            signature: lineage.signature.clone(),
            is_async: lineage.is_async,
        })
    }
}

fn graph_projection_symbol_record(
    summary: tracedecay_code_index::graph_projection::CodeGraphSymbolSummaryV1,
    symbol: &SymbolOccurrenceId,
    file: &FileOccurrenceId,
) -> Result<NativeSymbolRecordV1, QueryExecutionContractErrorV1> {
    let binding = summary
        .binding
        .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?;
    let metadata = summary
        .metadata
        .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?;
    if summary.occurrence != *symbol || &binding.file != file || metadata.occurrence != *symbol {
        return Err(QueryExecutionContractErrorV1::RecordIdentityMismatch);
    }
    let path = binding
        .logical_path
        .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?;
    let span = binding
        .source_span
        .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?;
    let end_line_zero_based = metadata
        .start_line
        .checked_add(
            metadata
                .line_span
                .checked_sub(1)
                .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?,
        )
        .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?;
    Ok(NativeSymbolRecordV1 {
        occurrence: symbol.clone(),
        name: metadata.simple_name,
        qualified_name: metadata.qualified_name,
        kind: metadata.kind,
        path,
        span,
        line: metadata
            .start_line
            .checked_add(1)
            .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?,
        end_line: end_line_zero_based
            .checked_add(1)
            .ok_or(QueryExecutionContractErrorV1::RecordUnavailable)?,
        signature: metadata.signature,
        is_async: metadata.is_async,
    })
}

struct TextArtifactNativeRecordReadPortV1 {
    generation: CodeGenerationId,
    owners: std::sync::Arc<ProductionCodeIndexQueryOwnersV1>,
}

impl NativeRecordReadPortV1 for TextArtifactNativeRecordReadPortV1 {
    fn generation(&self) -> &CodeGenerationId {
        &self.generation
    }

    fn occurrence(
        &self,
        binding: &CodeCandidateBindingV1,
    ) -> Result<NativeCodeOccurrenceV1, QueryExecutionContractErrorV1> {
        if &binding.occurrence.generation != self.generation() {
            return Err(QueryExecutionContractErrorV1::GenerationMismatch);
        }
        self.owners.occurrence_by_binding(binding)
    }

    fn symbol(
        &self,
        _symbol: &SymbolOccurrenceId,
        _file: &FileOccurrenceId,
    ) -> Result<NativeSymbolRecordV1, QueryExecutionContractErrorV1> {
        Err(QueryExecutionContractErrorV1::RecordUnavailable)
    }
}

fn application_occurrence(record: NativeCodeOccurrenceV1) -> CodeOccurrenceRecord {
    CodeOccurrenceRecord {
        file: record.file,
        symbol: record.symbol,
        chunk: record.chunk,
        path: record.path,
        span: record.span,
    }
}

fn application_exact_record(record: NativeExactRecordV1) -> ExactOccurrenceRecord {
    ExactOccurrenceRecord {
        occurrence: application_occurrence(record.occurrence),
        matched_kind: record.matched_kind,
        matched_literal: record.matched_literal,
    }
}

fn application_lexical_record(record: NativeLexicalRecordV1) -> LexicalOccurrenceRecord {
    LexicalOccurrenceRecord {
        occurrence: application_occurrence(record.occurrence),
        score_micros: record.score_micros,
        matched_phrases: record.matched_phrases,
        matched_terms: record.matched_terms,
    }
}

fn application_symbol_record(record: NativeSymbolRecordV1) -> SymbolPrimitiveRecord {
    SymbolPrimitiveRecord {
        node_id: record.occurrence.as_str().to_owned(),
        name: record.name,
        qualified_name: record.qualified_name,
        kind: record.kind,
        file: record.path,
        line: record.line,
        end_line: record.end_line,
        signature: record.signature,
        is_async: record.is_async,
        score: None,
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum DispatchExpansionStop {
    Cancelled,
    TimedOut,
    Unavailable,
}

fn dispatch_read_stop(
    control: &dyn RetrievalExecutionControl,
    budget: RetrievalBudget,
) -> DispatchExpansionStop {
    check_dispatch_control(control, budget)
        .err()
        .unwrap_or(DispatchExpansionStop::Unavailable)
}

fn check_dispatch_control(
    control: &dyn RetrievalExecutionControl,
    budget: RetrievalBudget,
) -> Result<(), DispatchExpansionStop> {
    if control.is_cancelled() {
        return Err(DispatchExpansionStop::Cancelled);
    }
    if budget
        .deadline_micros
        .is_some_and(|deadline| control.elapsed_micros() >= deadline)
    {
        return Err(DispatchExpansionStop::TimedOut);
    }
    Ok(())
}

/// One trait-dispatch expansion step over relation keys: `kinds` edges from
/// every `seed` at once, `reverse` for incoming. `None` means the step hit the
/// key ceiling, so dispatch is reported incomplete rather than guessed.
fn dispatch_step(
    reader: &CodeGraphInteractiveReader,
    seeds: &[CodeGraphSymbolRefV1],
    kinds: &[RelationEdgeKindV1],
    reverse: bool,
    budget: RetrievalBudget,
    control: &Arc<dyn RetrievalExecutionControl>,
) -> Result<Option<Vec<Vec<CodeGraphSymbolRefV1>>>, DispatchExpansionStop> {
    check_dispatch_control(control.as_ref(), budget)?;
    let step = reader
        .relation_keys(
            seeds,
            kinds,
            reverse,
            MAX_RELATION_CANDIDATE_KEYS.saturating_add(1),
            graph_read_cancellation(Arc::clone(control), budget.deadline_micros),
        )
        .map_err(|_| dispatch_read_stop(control.as_ref(), budget))?;
    if step.truncated {
        return Ok(None);
    }
    Ok(Some(
        step.per_seed
            .into_iter()
            .map(|keys| keys.into_iter().map(|key| key.neighbor).collect())
            .collect(),
    ))
}

fn dispatch_summary(
    reader: &CodeGraphInteractiveReader,
    symbol: &CodeGraphSymbolRefV1,
    budget: RetrievalBudget,
    control: &Arc<dyn RetrievalExecutionControl>,
) -> Result<tracedecay_code_index::graph_projection::CodeGraphSymbolSummaryV1, DispatchExpansionStop>
{
    check_dispatch_control(control.as_ref(), budget)?;
    reader
        .symbol_summary_for(
            symbol,
            graph_read_cancellation(Arc::clone(control), budget.deadline_micros),
        )
        .map_err(|_| dispatch_read_stop(control.as_ref(), budget))?
        .ok_or(DispatchExpansionStop::Unavailable)
}

fn summary_kind(
    summary: &tracedecay_code_index::graph_projection::CodeGraphSymbolSummaryV1,
) -> Result<Option<NodeKind>, DispatchExpansionStop> {
    summary
        .metadata
        .as_ref()
        .map(|metadata| NodeKind::from_str(&metadata.kind))
        .ok_or(DispatchExpansionStop::Unavailable)
}

/// Appends the concrete impl methods reachable through each direct callee's
/// trait as compact keys (`dispatch_from` names the trait method), so they
/// page and hydrate like every other relation. Dispatch keys follow the
/// direct keys in canonical order; a trait fan-out past the key ceiling
/// leaves the listing incomplete rather than claiming full dispatch.
///
/// Every callee's container comes from one batched relation-key step; only
/// the distinct containers, and the callees and impl children under a trait,
/// are read. A callee with no trait container costs no read at all.
fn augment_callee_dispatch_keys(
    reader: &CodeGraphInteractiveReader,
    found: &mut GraphRelationKeysV1,
    scope: &tracedecay_contracts::CodeQueryScope,
    budget: RetrievalBudget,
    control: &Arc<dyn RetrievalExecutionControl>,
) -> Result<(), DispatchExpansionStop> {
    if found.keys.is_empty() {
        return Ok(());
    }
    let callees = found
        .keys
        .iter()
        .map(|key| key.symbol.clone())
        .collect::<Vec<_>>();
    let Some(containers) = dispatch_step(
        reader,
        &callees,
        &[RelationEdgeKindV1::Contains],
        true,
        budget,
        control,
    )?
    else {
        found.complete = false;
        return Ok(());
    };
    let mut is_trait = BTreeMap::<CodeGraphSymbolRefV1, bool>::new();
    for container in containers.iter().flatten() {
        if is_trait.contains_key(container) {
            continue;
        }
        let kind = summary_kind(&dispatch_summary(reader, container, budget, control)?)?;
        is_trait.insert(
            container.clone(),
            matches!(
                kind,
                Some(NodeKind::Trait | NodeKind::Interface | NodeKind::InterfaceType)
            ),
        );
    }
    let mut seen = callees.iter().cloned().collect::<BTreeSet<_>>();
    let mut dispatch = Vec::new();
    'callees: for (callee, containers) in found.keys.iter().zip(containers) {
        let traits = containers
            .into_iter()
            .filter(|container| is_trait.get(container).copied().unwrap_or(false))
            .collect::<Vec<_>>();
        if traits.is_empty() {
            continue;
        }
        let callee_summary = dispatch_summary(reader, &callee.symbol, budget, control)?;
        let callee_name = callee_summary
            .metadata
            .as_ref()
            .ok_or(DispatchExpansionStop::Unavailable)?
            .simple_name
            .clone();
        let Some(implementors) = dispatch_step(
            reader,
            &traits,
            &[RelationEdgeKindV1::Implements],
            true,
            budget,
            control,
        )?
        else {
            found.complete = false;
            break;
        };
        let implementors = implementors.into_iter().flatten().collect::<Vec<_>>();
        if implementors.is_empty() {
            continue;
        }
        let Some(children) = dispatch_step(
            reader,
            &implementors,
            &[RelationEdgeKindV1::Contains],
            false,
            budget,
            control,
        )?
        else {
            found.complete = false;
            break;
        };
        for child in children.into_iter().flatten() {
            if seen.contains(&child) {
                continue;
            }
            let summary = dispatch_summary(reader, &child, budget, control)?;
            let Some(metadata) = summary.metadata.as_ref() else {
                return Err(DispatchExpansionStop::Unavailable);
            };
            if !matches!(
                NodeKind::from_str(&metadata.kind),
                Some(NodeKind::Function | NodeKind::Method)
            ) || metadata.simple_name != callee_name
                || !summary
                    .binding
                    .as_ref()
                    .and_then(|binding| binding.logical_path.as_deref())
                    .is_some_and(|path| path_is_in_code_query_scope(path, scope))
            {
                continue;
            }
            seen.insert(child.clone());
            dispatch.push(RelationKeyV1 {
                symbol: child,
                edge_kind: RelationEdgeKindV1::Calls,
                dispatch_from: Some(callee.symbol.clone()),
                depth: callee.depth,
            });
            if found.keys.len() + dispatch.len() >= MAX_RELATION_CANDIDATE_KEYS {
                found.complete = false;
                break 'callees;
            }
        }
    }
    check_dispatch_control(control.as_ref(), budget)?;
    dispatch.sort_by(|left, right| {
        left.depth
            .cmp(&right.depth)
            .then(left.symbol.cmp(&right.symbol))
    });
    found.keys.append(&mut dispatch);
    Ok(())
}

/// A relation read that stopped is typed by what stopped it: the request's
/// cancellation, its deadline, or the graph authority.
fn relation_read_stop<T>(
    prepared: &impl PreparedCallableQueryStateV1,
    stop: DispatchExpansionStop,
    control: &Arc<dyn RetrievalExecutionControl>,
) -> RetrievalPortOutcome<CodeQueryPage<T>> {
    let outcome = relation_read_stop_unmetered(prepared, stop, control);
    metered(prepared, outcome)
}

fn relation_read_stop_unmetered<T>(
    prepared: &impl PreparedCallableQueryStateV1,
    stop: DispatchExpansionStop,
    control: &Arc<dyn RetrievalExecutionControl>,
) -> RetrievalPortOutcome<CodeQueryPage<T>> {
    let finished_at = query_finished_at();
    let generation = prepared.generation().clone();
    match stop {
        DispatchExpansionStop::Cancelled => {
            let mut evidence =
                terminal_lane_evidence(finished_at, generation, OmissionReason::Cancelled);
            evidence.cancellation = Some(CancellationObservation {
                stage: CancellationStage::DuringRead,
                observed_at: finished_at,
            });
            RetrievalPortOutcome::Cancelled(evidence)
        }
        DispatchExpansionStop::TimedOut => {
            let mut evidence =
                terminal_lane_evidence(finished_at, generation, OmissionReason::TimedOut);
            evidence.budget.elapsed_micros = control.elapsed_micros();
            RetrievalPortOutcome::TimedOut(evidence)
        }
        DispatchExpansionStop::Unavailable => unavailable_for_generation(finished_at, generation),
    }
}

fn relation_read_failure<T>(
    prepared: &impl PreparedCallableQueryStateV1,
    control: &Arc<dyn RetrievalExecutionControl>,
    budget: RetrievalBudget,
) -> RetrievalPortOutcome<CodeQueryPage<T>> {
    relation_read_stop(
        prepared,
        dispatch_read_stop(control.as_ref(), budget),
        control,
    )
}

fn symbol_record(
    latest: &LatestCompleteCodeIndexV1,
    symbol: &SymbolOccurrenceId,
    file: &tracedecay_domain::FileOccurrenceId,
) -> Option<SymbolPrimitiveRecord> {
    latest
        .symbol(symbol, file)
        .ok()
        .map(application_symbol_record)
}

fn symbol_record_by_id(
    latest: &LatestCompleteCodeIndexV1,
    symbol: &SymbolOccurrenceId,
) -> Option<SymbolPrimitiveRecord> {
    let position = latest.record_index().chunk_position_for_symbol(symbol)?;
    let chunk = &latest.generation.chunks().chunks()[position];
    symbol_record(latest, symbol, &chunk.anchor.file_occurrence_id)
}

fn symbol_scope_path<'a>(
    latest: &'a LatestCompleteCodeIndexV1,
    symbol: &SymbolOccurrenceId,
) -> Option<&'a str> {
    let index = latest.record_index();
    let chunk_position = index.chunk_position_for_symbol(symbol)?;
    let file = &latest.generation.chunks().chunks()[chunk_position]
        .anchor
        .file_occurrence_id;
    let file_position = index.file_position(file)?;
    Some(
        latest.generation.snapshot().files[file_position]
            .logical_path
            .as_str(),
    )
}

fn symbol_signature_line<'a>(
    latest: &'a LatestCompleteCodeIndexV1,
    symbol: &SymbolOccurrenceId,
) -> Option<&'a str> {
    let chunk_position = latest.record_index().chunk_position_for_symbol(symbol)?;
    latest.generation.chunks().chunks()[chunk_position]
        .sanitized_text
        .as_str()
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(str::trim)
        .filter(|line| !line.is_empty())
}

struct PreparedCallableQueryV1<L> {
    latest: L,
    query: PreparedQueryV1,
}

type PreparedTextCallableQueryV1 = PreparedCallableQueryV1<LatestCodeTextGenerationV1>;

/// A serving generation a callable query resolves and binds its request to:
/// the complete generation, or its sealed text generation alone.
trait CallableServingGenerationV1: Sized {
    fn manifest(&self) -> &CodeGenerationManifestV1;
    fn snapshot(&self) -> &SanitizedCodeSnapshotV1;
    async fn resolve(
        registry: &CodeIndexSchedulerRegistryV1,
        request: &RequestContext,
        requested: &CodeGenerationId,
        page: &tracedecay_contracts::PageRequest,
        authority: &tracedecay_query::retrieval::QueryAuthorityV1,
        routing: &PreparedQueryRoutingBindingsV1,
    ) -> Result<Self, PreparedQueryErrorV1>;
}

impl CallableServingGenerationV1 for LatestCompleteCodeIndexV1 {
    fn manifest(&self) -> &CodeGenerationManifestV1 {
        self.generation.manifest()
    }

    fn snapshot(&self) -> &SanitizedCodeSnapshotV1 {
        self.generation.snapshot()
    }

    async fn resolve(
        registry: &CodeIndexSchedulerRegistryV1,
        request: &RequestContext,
        requested: &CodeGenerationId,
        page: &tracedecay_contracts::PageRequest,
        authority: &tracedecay_query::retrieval::QueryAuthorityV1,
        routing: &PreparedQueryRoutingBindingsV1,
    ) -> Result<Self, PreparedQueryErrorV1> {
        registry
            .resolve_serving_generation(request, requested, page, authority, routing)
            .await
    }
}

impl CallableServingGenerationV1 for LatestCodeTextGenerationV1 {
    fn manifest(&self) -> &CodeGenerationManifestV1 {
        self.metadata().manifest()
    }

    fn snapshot(&self) -> &SanitizedCodeSnapshotV1 {
        self.metadata().snapshot()
    }

    async fn resolve(
        registry: &CodeIndexSchedulerRegistryV1,
        request: &RequestContext,
        requested: &CodeGenerationId,
        page: &tracedecay_contracts::PageRequest,
        authority: &tracedecay_query::retrieval::QueryAuthorityV1,
        routing: &PreparedQueryRoutingBindingsV1,
    ) -> Result<Self, PreparedQueryErrorV1> {
        registry
            .resolve_text_serving_generation(request, requested, page, authority, routing)
            .await
    }
}

struct PreparedGraphCallableQueryV1 {
    latest: LatestCodeTextGenerationV1,
    /// Counts every store read on [`Self::cost`].
    reader: CodeGraphInteractiveReader,
    /// Holds the catalog across admission, warming, and the complete read.
    _catalog_retain: Option<Arc<InteractiveCatalogReaderLeaseV1>>,
    cost: CodeGraphReadCostMeter,
    query: PreparedQueryV1,
    /// Absent only when the scope unmounted between resolving `latest` and
    /// preparing the query; the page still serves, and no cursor it mints
    /// can be continued against an unmounted scope anyway.
    cursor_retention: Option<Arc<GraphCursorRetentionV1>>,
}

trait PreparedCallableQueryStateV1 {
    fn generation(&self) -> &CodeGenerationId;
    fn query(&self) -> &PreparedQueryV1;
    /// A cursor pinned to this generation was minted and stays valid until
    /// `expires_at`. Graph queries bind replay retention to that lifetime.
    fn retain_cursor_generation(&self, _expires_at: UtcMicros, _now: UtcMicros) {}
    /// What the query has cost its stores, when its reads are metered.
    fn read_cost(&self) -> Option<RequestCostReceiptV1> {
        None
    }
}

/// `outcome` with the prepared query's read cost recorded on its evidence.
fn metered<T>(
    prepared: &impl PreparedCallableQueryStateV1,
    outcome: RetrievalPortOutcome<T>,
) -> RetrievalPortOutcome<T> {
    match prepared.read_cost() {
        Some(cost) => outcome.with_cost(cost),
        None => outcome,
    }
}

impl<L: CallableServingGenerationV1> PreparedCallableQueryStateV1 for PreparedCallableQueryV1<L> {
    fn generation(&self) -> &CodeGenerationId {
        &self.latest.manifest().generation_id
    }

    fn query(&self) -> &PreparedQueryV1 {
        &self.query
    }
}

impl PreparedCallableQueryStateV1 for PreparedGraphCallableQueryV1 {
    fn generation(&self) -> &CodeGenerationId {
        &self.latest.metadata().manifest().generation_id
    }

    fn query(&self) -> &PreparedQueryV1 {
        &self.query
    }

    fn retain_cursor_generation(&self, expires_at: UtcMicros, now: UtcMicros) {
        if let Some(retention) = &self.cursor_retention {
            retention.retain(&self.latest, expires_at, now);
        }
    }

    fn read_cost(&self) -> Option<RequestCostReceiptV1> {
        Some(self.cost.receipt())
    }
}

fn prepared_query_binding(
    operation: &'static str,
    parameters: Vec<Result<(&'static str, ManifestDigest), tracedecay_domain::DomainError>>,
) -> Result<CursorBindingV1, PreparedQueryErrorV1> {
    let parameters = parameters
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| PreparedQueryErrorV1::Unavailable)?;
    CursorBindingV1::new(operation, parameters).map_err(|_| PreparedQueryErrorV1::Unavailable)
}

macro_rules! prepare_callable_query_or_return {
    (
        $latest:ty,
        $registry:expr,
        $context:expr,
        $request:expr,
        $operation:expr,
        [$($parameter:literal => $value:expr),* $(,)?]
    ) => {{
        let Ok(query_binding) = prepared_query_binding($operation, vec![
            $(canonical_sha256(&$value).map(|digest| ($parameter, digest))),*
        ]) else {
            return unavailable(query_finished_at());
        };
        match $registry
            .prepare_callable_query::<$latest>(
                &$context,
                &$request.scope.generation,
                &$request.meta.page,
                $request.meta.temporal,
                query_binding.clone(),
            )
            .await
        {
            Ok(prepared) => (prepared, query_binding),
            Err(error) => {
                return rejected_cursor(
                    query_finished_at(),
                    $request.scope.generation.clone(),
                    error,
                );
            }
        }
    }};
}

macro_rules! prepare_graph_callable_query_or_return {
    (
        $registry:expr,
        $context:expr,
        $request:expr,
        $operation:expr,
        [$($parameter:literal => $value:expr),* $(,)?]
    ) => {
        prepare_graph_callable_query_or_return!(
            $registry,
            $context,
            $request,
            $operation,
            seed: None,
            [$($parameter => $value),*]
        )
    };
    (
        $registry:expr,
        $context:expr,
        $request:expr,
        $operation:expr,
        seed: $seed:expr,
        [$($parameter:literal => $value:expr),* $(,)?]
    ) => {{
        let Ok(query_binding) = prepared_query_binding($operation, vec![
            $(canonical_sha256(&$value).map(|digest| ($parameter, digest))),*
        ]) else {
            return unavailable(query_finished_at());
        };
        match $registry
            .prepare_graph_callable_query(
                &$context,
                &$request.scope.generation,
                &$request.meta.page,
                $request.meta.temporal,
                query_binding.clone(),
                $seed,
            )
            .await
        {
            Ok(prepared) => (prepared, query_binding),
            Err(error) => {
                return rejected_cursor(
                    query_finished_at(),
                    $request.scope.generation.clone(),
                    error,
                );
            }
        }
    }};
}

macro_rules! resolve_graph_start_symbol {
    ($prepared:expr, $node_id:expr, $cancellation:expr) => {{
        let Ok(start) = typed::<SymbolOccurrenceId>($node_id.clone()) else {
            return refused_start_symbol(ApplicationProblem::invalid_request(
                "callable_code.node_id_invalid",
                "node_id is not a symbol occurrence id",
            ));
        };
        match $prepared
            .reader
            .symbol_summary(&start, Arc::clone(&$cancellation))
        {
            Ok(Some(summary)) if summary.binding.is_some() && summary.metadata.is_some() => start,
            Ok(None) => {
                return refused_start_symbol(ApplicationProblem::not_found_or_not_authorized(
                    RetryDirective::Never,
                ));
            }
            _ => {
                return unavailable_for_generation(
                    query_finished_at(),
                    $prepared.generation().clone(),
                );
            }
        }
    }};
}

impl CodeIndexSchedulerRegistryV1 {
    async fn prepare_callable_query<L: CallableServingGenerationV1>(
        &self,
        context: &RetrievalPortContext<'_>,
        generation: &CodeGenerationId,
        page: &tracedecay_contracts::PageRequest,
        temporal: TemporalModeV1,
        query_binding: CursorBindingV1,
    ) -> Result<PreparedCallableQueryV1<L>, PreparedQueryErrorV1> {
        let authority = self
            .query_authority_for_scope(context.request.scope())
            .await
            .ok_or(PreparedQueryErrorV1::Unavailable)?;
        let routing = prepared_routing_bindings(context, temporal, query_binding, page.page_size)?;
        let latest = L::resolve(
            self,
            context.request,
            generation,
            page,
            authority.as_ref(),
            &routing,
        )
        .await?;
        let base = base_request(context, &latest, temporal, authority.profile())
            .map_err(|_| PreparedQueryErrorV1::Unavailable)?;
        let query = PreparedQueryV1::prepare(
            authority,
            base,
            page.cursor.as_ref().map(OpaqueCursor::as_str),
        )?;
        Ok(PreparedCallableQueryV1 { latest, query })
    }

    /// `seed` names the symbol a seeded query starts from. Whether it exists
    /// is a point read the engine serves, so an absent seed opens the reader
    /// without waiting for a released catalog, and the query refuses it as
    /// not found.
    async fn prepare_graph_callable_query(
        &self,
        context: &RetrievalPortContext<'_>,
        generation: &CodeGenerationId,
        page: &tracedecay_contracts::PageRequest,
        temporal: TemporalModeV1,
        query_binding: CursorBindingV1,
        seed: Option<&str>,
    ) -> Result<PreparedGraphCallableQueryV1, PreparedQueryErrorV1> {
        let authority = self
            .query_authority_for_scope(context.request.scope())
            .await
            .ok_or(PreparedQueryErrorV1::Unavailable)?;
        let routing = prepared_routing_bindings(context, temporal, query_binding, page.page_size)?;
        let latest = self
            .resolve_graph_serving_generation(
                context.request,
                generation,
                page,
                authority.as_ref(),
                &routing,
            )
            .await?;
        let base = base_request(context, &latest, temporal, authority.profile())
            .map_err(|_| PreparedQueryErrorV1::Unavailable)?;
        let query = PreparedQueryV1::prepare(
            authority,
            base,
            page.cursor.as_ref().map(OpaqueCursor::as_str),
        )?;
        let store = latest
            .interactive_graph_store()
            .map_err(|_| PreparedQueryErrorV1::Unavailable)?;
        // A parked worktree released the engine and catalog beside its
        // decode; their re-warm runs in the background, so a callable
        // admitted while they warm would refuse a cold store instead of
        // waiting. Wait within what the request still admits, as project
        // graph reads do, then open the reader on the warmed store. A
        // request that spent its budget mid-warm, was cancelled, or lost
        // the wait task answers the typed unavailable rather than opening
        // a reader on a store it never waited out.
        let seed_budget = remaining_generation_resolution_wait(context.request)
            .ok_or(PreparedQueryErrorV1::Unavailable)?;
        let requirement = match seed {
            Some(seed) if !seed_is_served(&store, &latest, seed, seed_budget).await? => {
                CodeGraphReadinessRequirement::Engine
            }
            _ => CodeGraphReadinessRequirement::Catalog,
        };
        // The seed point read may have spent part of the budget. A released
        // catalog must not consume the rest of the enclosing MCP deadline.
        let budget = remaining_generation_resolution_wait(context.request)
            .ok_or(PreparedQueryErrorV1::Unavailable)?;
        let catalog_retain = Some(await_callable_rewarm(&store, requirement, budget).await?);
        let cost = CodeGraphReadCostMeter::start();
        let reader = store
            .interactive_reader_with_cancellation(
                &latest.metadata().manifest().generation_id,
                Arc::new(tracedecay_graph_db::NeverCancelled),
            )
            .map_err(|_| PreparedQueryErrorV1::Unavailable)?
            .metered(&cost);
        let cursor_retention = self
            .graph_cursor_retention_for_scope(context.request.scope())
            .await;
        Ok(PreparedGraphCallableQueryV1 {
            latest,
            reader,
            _catalog_retain: catalog_retain,
            cost,
            query,
            cursor_retention,
        })
    }
}

/// A callable must reserve dispatch time for the response even when the
/// zero-duration probe blocks on the synchronous graph-engine mutex.
fn callable_rewarm_admission_budget(remaining: Duration) -> Option<Duration> {
    let budget = remaining / 2;
    (budget > Duration::ZERO).then_some(budget)
}

/// A callable's deadline includes route settlement and response delivery.
/// Probe without waiting to start a released graph's background re-warm, then
/// wait only if measured remaining work fits inside the reserved budget.
async fn await_callable_rewarm(
    store: &Arc<CodeGraphProjectionStore>,
    requirement: CodeGraphReadinessRequirement,
    remaining: Duration,
) -> Result<Arc<InteractiveCatalogReaderLeaseV1>, PreparedQueryErrorV1> {
    // Even a zero-budget probe can wait for the synchronous serving-engine
    // mutex while a background engine open holds it. Keep both the probe and
    // the measured wait off Tokio workers. Bound the *whole* admission to
    // half the remaining deadline, not merely the wait after the probe.
    let admission_budget =
        callable_rewarm_admission_budget(remaining).ok_or(PreparedQueryErrorV1::Unavailable)?;
    let waiting = Arc::clone(store);
    let admission = native_runtime::timeout(
        admission_budget,
        native_runtime::spawn_blocking(move || {
            let pending = match waiting.await_rewarm_and_retain_for(Duration::ZERO, requirement) {
                Ok(retain) => return Ok(retain),
                Err(pending) => pending,
            };
            let budget = crate::project_reads::rewarm_wait_budget(remaining, pending.retry_after)
                .ok_or(PreparedQueryErrorV1::Unavailable)?;
            waiting
                .await_rewarm_and_retain_for(budget, requirement)
                .map_err(|_| PreparedQueryErrorV1::Unavailable)
        }),
    )
    .await;
    match admission {
        Ok(Ok(result)) => result,
        Ok(Err(error)) => {
            tracing::warn!(
                event = "code_graph_rewarm_wait_failed",
                %error,
                "a callable's graph re-warm wait did not finish"
            );
            Err(PreparedQueryErrorV1::Unavailable)
        }
        Err(_) => Err(PreparedQueryErrorV1::Unavailable),
    }
}

/// Whether `seed` names a symbol `latest` serves, read once the engine is
/// resident. A malformed seed is not served; the query refuses it as invalid.
async fn seed_is_served(
    store: &Arc<CodeGraphProjectionStore>,
    latest: &LatestCodeTextGenerationV1,
    seed: &str,
    budget: Duration,
) -> Result<bool, PreparedQueryErrorV1> {
    let Ok(seed) = typed::<SymbolOccurrenceId>(seed) else {
        return Ok(false);
    };
    let engine_retain =
        await_callable_rewarm(store, CodeGraphReadinessRequirement::Engine, budget).await?;
    let probing = Arc::clone(store);
    let generation = latest.metadata().manifest().generation_id.clone();
    native_runtime::spawn_blocking(move || {
        let _engine_retain = engine_retain;
        let cancellation: Arc<dyn tracedecay_graph_db::GraphCancellation> =
            Arc::new(tracedecay_graph_db::NeverCancelled);
        probing
            .interactive_reader_with_cancellation(&generation, Arc::clone(&cancellation))
            .and_then(|reader| reader.symbol_summary(&seed, cancellation))
            .map(|summary| summary.is_some())
            .map_err(|_| PreparedQueryErrorV1::Unavailable)
    })
    .await
    .map_err(|_| PreparedQueryErrorV1::Unavailable)?
}

#[allow(clippy::too_many_arguments)]
fn finish_direct_query<T: serde::Serialize>(
    prepared: &impl PreparedCallableQueryStateV1,
    context: &RetrievalPortContext<'_>,
    operation: &'static str,
    query_binding: CursorBindingV1,
    page: CodeQueryPage<T>,
    requested_page: &tracedecay_contracts::PageRequest,
    eligible: u64,
) -> RetrievalPortOutcome<CodeQueryPage<T>> {
    finish_query_with_coverage(
        prepared,
        context,
        operation,
        query_binding,
        page,
        requested_page,
        tracedecay_domain::RetrieverCoverage {
            eligible,
            examined: eligible,
            excluded: 0,
            capped: 0,
            unknown: 0,
        },
    )
}

/// Pages a fully materialized item list owned by the served generation and hands
/// it to [`finish_direct_query`].
///
/// The whole list is in hand, so every item is eligible and no cursor is needed.
/// A page that still fails the application contract means the served generation
/// identity did not validate, which is a degraded read rather than a caller
/// error; `page_label` names what was being paged in that report.
fn finish_generation_page<T: serde::Serialize>(
    prepared: &impl PreparedCallableQueryStateV1,
    context: &RetrievalPortContext<'_>,
    operation: &'static str,
    query_binding: CursorBindingV1,
    items: Vec<T>,
    requested_page: &tracedecay_contracts::PageRequest,
    page_label: &'static str,
) -> RetrievalPortOutcome<CodeQueryPage<T>> {
    let eligible = items.len() as u64;
    let generation = prepared.generation().clone();
    let page = match CodeQueryPage::new(generation.clone(), items, None, None, None) {
        Ok(page) => page,
        Err(error) => {
            tracing::warn!(
                operation,
                page_label,
                %error,
                "generation-owned page failed the application contract"
            );
            return unavailable_for_generation(query_finished_at(), generation);
        }
    };
    finish_direct_query(
        prepared,
        context,
        operation,
        query_binding,
        page,
        requested_page,
        eligible,
    )
}

/// Pages compact candidate keys through [`PreparedQueryV1::paginate_candidates`]
/// and hydrates only the returned slice.
#[allow(clippy::too_many_arguments)]
fn finish_generation_candidate_page<K, T>(
    prepared: &impl PreparedCallableQueryStateV1,
    context: &RetrievalPortContext<'_>,
    operation: &'static str,
    query_binding: CursorBindingV1,
    keys: Vec<K>,
    hydrate: impl FnOnce(&[K]) -> Result<Vec<T>, PreparedQueryErrorV1>,
    requested_page: &tracedecay_contracts::PageRequest,
    page_label: &'static str,
    complete: bool,
) -> RetrievalPortOutcome<CodeQueryPage<T>>
where
    K: Serialize,
    T: Serialize,
{
    let outcome = finish_generation_candidate_page_unmetered(
        prepared,
        context,
        operation,
        query_binding,
        keys,
        hydrate,
        requested_page,
        page_label,
        complete,
    );
    metered(prepared, outcome)
}

#[allow(clippy::too_many_arguments)]
fn finish_query_with_coverage<T: serde::Serialize>(
    prepared: &impl PreparedCallableQueryStateV1,
    context: &RetrievalPortContext<'_>,
    operation: &'static str,
    query_binding: CursorBindingV1,
    page: CodeQueryPage<T>,
    requested_page: &tracedecay_contracts::PageRequest,
    coverage: tracedecay_domain::RetrieverCoverage,
) -> RetrievalPortOutcome<CodeQueryPage<T>> {
    let outcome = finish_query_with_coverage_unmetered(
        prepared,
        context,
        operation,
        query_binding,
        page,
        requested_page,
        coverage,
    );
    metered(prepared, outcome)
}

#[allow(clippy::too_many_arguments)]
fn finish_generation_candidate_page_unmetered<K, T>(
    prepared: &impl PreparedCallableQueryStateV1,
    context: &RetrievalPortContext<'_>,
    operation: &'static str,
    query_binding: CursorBindingV1,
    keys: Vec<K>,
    hydrate: impl FnOnce(&[K]) -> Result<Vec<T>, PreparedQueryErrorV1>,
    requested_page: &tracedecay_contracts::PageRequest,
    page_label: &'static str,
    complete: bool,
) -> RetrievalPortOutcome<CodeQueryPage<T>>
where
    K: Serialize,
    T: Serialize,
{
    let eligible = keys.len() as u64;
    let finished_at = query_finished_at();
    let generation = prepared.generation().clone();
    let bindings = PreparedQueryBindingsV1::new(
        context.request.scope().scope_digest.clone(),
        generation.clone(),
        query_binding,
    );
    let pagination = bindings.and_then(|bindings| {
        prepared.query().paginate_candidates(
            &bindings,
            keys,
            requested_page.page_size,
            finished_at,
            hydrate,
        )
    });
    match pagination {
        Ok(pagination) => {
            let cursor_expires_at = pagination.expires_at;
            let next_cursor = pagination
                .next_cursor
                .map(OpaqueCursor::new)
                .transpose()
                .map_err(|_| PreparedQueryErrorV1::Unavailable);
            let Ok(next_cursor) = next_cursor else {
                return rejected_cursor(finished_at, generation, PreparedQueryErrorV1::Unavailable);
            };
            if let (Some(_), Some(expires_at)) = (&next_cursor, cursor_expires_at) {
                prepared.retain_cursor_generation(expires_at, finished_at);
            }
            let page = match CodeQueryPage::new(
                generation.clone(),
                pagination.items,
                Some(pagination.total),
                next_cursor,
                None,
            ) {
                Ok(page) => page,
                Err(error) => {
                    tracing::warn!(
                        operation,
                        page_label,
                        %error,
                        "prepared candidate page failed the application contract"
                    );
                    return rejected_cursor(
                        finished_at,
                        generation,
                        PreparedQueryErrorV1::Unavailable,
                    );
                }
            };
            let unknown = u64::from(!complete);
            bounded_result(
                page,
                tracedecay_domain::RetrieverCoverage {
                    eligible: eligible.saturating_add(unknown),
                    examined: eligible,
                    excluded: 0,
                    capped: 0,
                    unknown,
                },
                finished_at,
                (!complete).then_some(OmissionReason::Budget),
                cursor_expires_at,
            )
        }
        Err(error) => rejected_cursor(finished_at, generation, error),
    }
}

#[allow(clippy::too_many_arguments)]
fn finish_query_with_coverage_unmetered<T: serde::Serialize>(
    prepared: &impl PreparedCallableQueryStateV1,
    context: &RetrievalPortContext<'_>,
    operation: &'static str,
    query_binding: CursorBindingV1,
    page: CodeQueryPage<T>,
    requested_page: &tracedecay_contracts::PageRequest,
    coverage: tracedecay_domain::RetrieverCoverage,
) -> RetrievalPortOutcome<CodeQueryPage<T>> {
    let finished_at = query_finished_at();
    let generation = prepared.generation().clone();
    let bindings = PreparedQueryBindingsV1::new(
        context.request.scope().scope_digest.clone(),
        generation.clone(),
        query_binding,
    );
    let pagination = bindings.and_then(|bindings| {
        prepared
            .query()
            .paginate(&bindings, page.items, requested_page.page_size, finished_at)
    });
    match pagination {
        Ok(pagination) => {
            let cursor_expires_at = pagination.expires_at;
            let next_cursor = pagination
                .next_cursor
                .map(OpaqueCursor::new)
                .transpose()
                .map_err(|_| PreparedQueryErrorV1::Unavailable);
            let Ok(next_cursor) = next_cursor else {
                return rejected_cursor(finished_at, generation, PreparedQueryErrorV1::Unavailable);
            };
            if let (Some(_), Some(expires_at)) = (&next_cursor, cursor_expires_at) {
                prepared.retain_cursor_generation(expires_at, finished_at);
            }
            // `pagination.total` and the served generation identity are both
            // store readings, so a page that fails the contract is a stale or
            // inconsistent read. Answer with the typed evidence this surface
            // already returns for a rejected cursor.
            let page = match CodeQueryPage::new(
                generation.clone(),
                pagination.items,
                Some(pagination.total),
                next_cursor,
                page.query_fallback,
            ) {
                Ok(page) => page,
                Err(error) => {
                    tracing::warn!(
                        operation,
                        %error,
                        "prepared query page failed the application contract"
                    );
                    return rejected_cursor(
                        finished_at,
                        generation,
                        PreparedQueryErrorV1::Unavailable,
                    );
                }
            };
            bounded_result(page, coverage, finished_at, None, cursor_expires_at)
        }
        Err(error) => rejected_cursor(finished_at, generation, error),
    }
}

/// Compact BFS identity for a relation neighborhood: graph identities only,
/// so enumerating keys reads no symbol and a page hydrates just its slice.
///
/// `depth` is the emitted one-based depth (`parent_depth + 1`), matching the
/// `SymbolRelationRecord::depth` the hydrating path used to store.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub(crate) struct RelationKeyV1 {
    pub symbol: CodeGraphSymbolRefV1,
    pub edge_kind: RelationEdgeKindV1,
    pub dispatch_from: Option<CodeGraphSymbolRefV1>,
    pub depth: u32,
}

struct GraphRelationKeysV1 {
    keys: Vec<RelationKeyV1>,
    complete: bool,
}

/// Compact relation keys one navigation query enumerates before it reports
/// the remainder as unknown (`Partial`, `Budget` omission, `total` = the
/// admitted count the cursor walks).
///
/// This is a runaway guard, not the page budget: the fusion profile's
/// `max_candidates_per_lane` (32) ranks search candidates and must not bound
/// an exhaustive relation listing, which is what made `code_callers` and
/// `code_callees` answer a 104-relation symbol with `total: 32`. Keys are
/// identities only and rows hydrate per page, so `total` is the true relation
/// count whenever the neighborhood fits under this ceiling.
///
/// Enumeration reads relation rows only, two batched fan-outs per walk level
/// and no entity, and is paid again on every page (a path-scoped walk also
/// reads each neighbor for its path). This ceiling bounds that per-page walk
/// while the request deadline (`TimedOut`) remains the bound on the rest.
const MAX_RELATION_CANDIDATE_KEYS: usize = 10_000;

fn graph_summary_symbol_record(
    summary: tracedecay_code_index::graph_projection::CodeGraphSymbolSummaryV1,
) -> Result<SymbolPrimitiveRecord, PreparedQueryErrorV1> {
    let file = summary
        .binding
        .as_ref()
        .map(|binding| binding.file.clone())
        .ok_or(PreparedQueryErrorV1::Unavailable)?;
    let occurrence = summary.occurrence.clone();
    graph_projection_symbol_record(summary, &occurrence, &file)
        .map(application_symbol_record)
        .map_err(|_| PreparedQueryErrorV1::Unavailable)
}

/// The start symbol plus every relation neighbor the walk expanded, the
/// symbols whose call sites the answer had to account for. `None` when a
/// walked key no longer names a symbol.
fn traversed_relation_symbols(
    reader: &CodeGraphInteractiveReader,
    start: SymbolOccurrenceId,
    keys: &[RelationKeyV1],
    maximum_depth: u32,
    cancellation: &Arc<dyn tracedecay_graph_db::GraphCancellation>,
) -> Option<Vec<SymbolOccurrenceId>> {
    let mut traversed = vec![start];
    for key in keys.iter().filter(|key| key.depth < maximum_depth) {
        traversed.push(
            reader
                .symbol_summary_for(&key.symbol, Arc::clone(cancellation))
                .ok()??
                .occurrence,
        );
    }
    Some(traversed)
}

/// The unbound calls made by the start symbol and every callee the walk
/// expanded, read from relation identities without hydrating a symbol.
fn walked_callee_gaps(
    reader: &CodeGraphInteractiveReader,
    start: &SymbolOccurrenceId,
    keys: &[RelationKeyV1],
    maximum_depth: u32,
    cancellation: &Arc<dyn tracedecay_graph_db::GraphCancellation>,
) -> Option<UnresolvedCallerGapsV1> {
    let walked = std::iter::once(CodeGraphSymbolRefV1::for_occurrence(start).ok()?)
        .chain(
            keys.iter()
                .filter(|key| key.depth < maximum_depth)
                .map(|key| key.symbol.clone()),
        )
        .collect::<Vec<_>>();
    reader
        .unresolved_callee_gaps(&walked, Arc::clone(cancellation))
        .ok()
}

/// A relation answer that unresolved call sites could extend is partial,
/// with an omission naming why those sites have no edge.
fn disclose_unresolved_calls<T>(
    outcome: RetrievalPortOutcome<CodeQueryPage<T>>,
    unresolved: &UnresolvedCallerGapsV1,
) -> RetrievalPortOutcome<CodeQueryPage<T>> {
    let reasons = unresolved
        .exact_target_unavailable
        .then_some(OmissionReason::Unsupported)
        .into_iter()
        .chain(
            (!unresolved.unmodeled_imports.is_empty()).then_some(OmissionReason::ImportUnmodeled),
        );
    disclose_symbol_omissions(outcome, reasons)
}

/// Marks an answer partial with one symbol omission per reason, when there
/// is any reason.
fn disclose_symbol_omissions<T>(
    outcome: RetrievalPortOutcome<CodeQueryPage<T>>,
    reasons: impl IntoIterator<Item = OmissionReason>,
) -> RetrievalPortOutcome<CodeQueryPage<T>> {
    let mut reasons = reasons.into_iter().peekable();
    match outcome {
        RetrievalPortOutcome::Completed(mut evidence)
        | RetrievalPortOutcome::Partial(mut evidence)
            if reasons.peek().is_some() =>
        {
            evidence.coverage.completeness = CoverageCompleteness::Partial;
            for domain in &mut evidence.coverage.domains {
                domain.completeness = CoverageCompleteness::Partial;
            }
            evidence.omissions.extend(reasons.map(|reason| Omission {
                domain: EvidenceDomain::Symbol,
                count: 1,
                reason,
            }));
            RetrievalPortOutcome::Partial(evidence)
        }
        outcome => outcome,
    }
}

#[derive(Clone, Copy)]
enum GraphRelationDirection {
    Outgoing,
    Incoming,
    Callers,
}

#[tracing::instrument(name = "query.graph.relation_keys", level = "trace", skip_all)]
fn graph_relation_keys(
    reader: &CodeGraphInteractiveReader,
    start: &SymbolOccurrenceId,
    kinds: &[RelationEdgeKindV1],
    direction: GraphRelationDirection,
    maximum_depth: u32,
    scope: &tracedecay_contracts::CodeQueryScope,
    cancellation: Arc<dyn tracedecay_graph_db::GraphCancellation>,
) -> Result<GraphRelationKeysV1, PreparedQueryErrorV1> {
    let cap = MAX_RELATION_CANDIDATE_KEYS;
    let start = CodeGraphSymbolRefV1::for_occurrence(start)
        .map_err(|_| PreparedQueryErrorV1::Unavailable)?;
    let mut visited = BTreeSet::from([start.clone()]);
    let mut frontier = vec![start];
    let mut keys = Vec::new();
    let mut complete = true;
    let mut depth = 0_u32;
    // A call hierarchy lists a directly recursive seed as its own neighbor.
    // Walks over other relation kinds describe the seed's surroundings, which
    // never include the seed.
    let mut direct_recursion_pending = kinds.contains(&RelationEdgeKindV1::Calls);
    'walk: while !frontier.is_empty() && depth < maximum_depth {
        let remaining = cap.saturating_sub(keys.len());
        if remaining == 0 {
            complete = false;
            break;
        }
        let step = match direction {
            GraphRelationDirection::Callers => reader.caller_keys(
                &frontier,
                kinds,
                remaining.saturating_add(1),
                Arc::clone(&cancellation),
            ),
            GraphRelationDirection::Incoming | GraphRelationDirection::Outgoing => reader
                .relation_keys(
                    &frontier,
                    kinds,
                    matches!(direction, GraphRelationDirection::Incoming),
                    remaining.saturating_add(1),
                    Arc::clone(&cancellation),
                ),
        }
        .map_err(|_| PreparedQueryErrorV1::Unavailable)?;
        if step.truncated {
            complete = false;
        }
        let mut next = Vec::new();
        for (current, seed_keys) in frontier.iter().zip(step.per_seed) {
            for key in seed_keys {
                let direct_recursion =
                    direct_recursion_pending && depth == 0 && key.neighbor == *current;
                if direct_recursion {
                    direct_recursion_pending = false;
                } else if !visited.insert(key.neighbor.clone()) {
                    continue;
                }
                if keys.len() == cap {
                    complete = false;
                    break 'walk;
                }
                // ponytail: a path-scoped walk reads each neighbor to test its
                // path, so its cost stays linear in the neighborhood; a
                // catalog path lookup by graph identity is the upgrade.
                if scope.path_prefix.is_some() {
                    let path = reader
                        .symbol_summary_for(&key.neighbor, Arc::clone(&cancellation))
                        .map_err(|_| PreparedQueryErrorV1::Unavailable)?
                        .and_then(|summary| summary.binding)
                        .and_then(|binding| binding.logical_path)
                        .ok_or(PreparedQueryErrorV1::Unavailable)?;
                    if !path_is_in_code_query_scope(&path, scope) {
                        continue;
                    }
                }
                keys.push(RelationKeyV1 {
                    symbol: key.neighbor.clone(),
                    edge_kind: key.kind,
                    dispatch_from: (key.kind == RelationEdgeKindV1::Implements)
                        .then(|| current.clone()),
                    depth: depth + 1,
                });
                if !direct_recursion {
                    next.push(key.neighbor);
                }
            }
        }
        if !complete {
            break;
        }
        frontier = next;
        depth += 1;
    }
    keys.sort_by(|left, right| {
        left.depth
            .cmp(&right.depth)
            .then(left.symbol.cmp(&right.symbol))
    });
    Ok(GraphRelationKeysV1 { keys, complete })
}

#[tracing::instrument(name = "query.graph.relation_hydrate", level = "trace", skip_all)]
fn hydrate_graph_relation_records(
    reader: &CodeGraphInteractiveReader,
    keys: &[RelationKeyV1],
    cancellation: Arc<dyn tracedecay_graph_db::GraphCancellation>,
) -> Result<Vec<SymbolRelationRecord>, PreparedQueryErrorV1> {
    let summary = |symbol: &CodeGraphSymbolRefV1| {
        reader
            .symbol_summary_for(symbol, Arc::clone(&cancellation))
            .map_err(|_| PreparedQueryErrorV1::Unavailable)?
            .ok_or(PreparedQueryErrorV1::Unavailable)
    };
    keys.iter()
        .map(|key| {
            let dispatch_from = key
                .dispatch_from
                .as_ref()
                .map(|symbol| summary(symbol).map(|parent| parent.occurrence.as_str().to_owned()))
                .transpose()?;
            Ok(SymbolRelationRecord {
                symbol: graph_summary_symbol_record(summary(&key.symbol)?)?,
                edge_kind: relation_edge_kind_name(key.edge_kind).to_owned(),
                dispatch_via_trait: dispatch_from.is_some(),
                dispatch_from,
                depth: Some(key.depth),
            })
        })
        .collect()
}

fn retrieval_failure_omission(reason: &RetrievalFailure) -> OmissionReason {
    match reason {
        RetrievalFailure::AuthorityUnavailable { .. } | RetrievalFailure::GraphWarming => {
            OmissionReason::Unavailable
        }
        RetrievalFailure::IncompatibleProjection { .. } => OmissionReason::Unsupported,
        RetrievalFailure::StaleSource => OmissionReason::Stale,
        RetrievalFailure::CandidateSourcesPruned { .. } => OmissionReason::Budget,
        RetrievalFailure::InvalidRequest { .. } | RetrievalFailure::Internal { .. } => {
            OmissionReason::Failed
        }
    }
}

fn terminal_lane_evidence<T>(
    finished_at: UtcMicros,
    generation: CodeGenerationId,
    reason: OmissionReason,
) -> RetrievalEvidence<CodeQueryPage<T>> {
    let RetrievalPortOutcome::Unavailable(mut evidence) =
        unavailable_for_generation::<CodeQueryPage<T>>(finished_at, generation)
    else {
        unreachable!("generation unavailable helper returns unavailable evidence")
    };
    evidence.omissions[0].reason = reason;
    if reason == OmissionReason::Stale {
        evidence.temporal.freshness = FreshnessState::Stale;
    }
    evidence
}

#[allow(clippy::too_many_arguments)]
fn finish_native_lane_page<T, N>(
    prepared: &impl PreparedCallableQueryStateV1,
    context: &RetrievalPortContext<'_>,
    operation: &'static str,
    query_binding: CursorBindingV1,
    requested_page: &tracedecay_contracts::PageRequest,
    page: NativeLanePageV1<N>,
    map: impl FnMut(N) -> T,
) -> RetrievalPortOutcome<CodeQueryPage<T>>
where
    T: serde::Serialize,
{
    let coverage = page.coverage;
    let generation = page.generation.clone();
    // `total_eligible` is the lane's own count of what it could have returned;
    // if it disagrees with the rows the lane actually produced, the lane read
    // is inconsistent, not the request.
    let page = match CodeQueryPage::new(
        page.generation,
        page.items.into_iter().map(map).collect(),
        Some(page.total_eligible),
        None,
        None,
    ) {
        Ok(page) => page,
        Err(error) => {
            tracing::warn!(
                operation,
                %error,
                "query-native lane page failed the application contract"
            );
            return unavailable_for_generation(query_finished_at(), generation);
        }
    };
    finish_query_with_coverage(
        prepared,
        context,
        operation,
        query_binding,
        page,
        requested_page,
        coverage,
    )
}

fn mark_lane_partial<T>(
    outcome: RetrievalPortOutcome<CodeQueryPage<T>>,
    coverage: tracedecay_domain::RetrieverCoverage,
    reason: OmissionReason,
) -> RetrievalPortOutcome<CodeQueryPage<T>> {
    match outcome {
        RetrievalPortOutcome::Completed(mut evidence)
        | RetrievalPortOutcome::Partial(mut evidence) => {
            evidence.omissions.push(Omission {
                domain: EvidenceDomain::Symbol,
                count: coverage.eligible.saturating_sub(evidence.coverage.returned),
                reason,
            });
            evidence.coverage.completeness = CoverageCompleteness::Partial;
            for domain in &mut evidence.coverage.domains {
                domain.completeness = CoverageCompleteness::Partial;
            }
            RetrievalPortOutcome::Partial(evidence)
        }
        outcome => outcome,
    }
}

#[allow(clippy::too_many_arguments)]
fn finish_native_lane_query<T, N>(
    prepared: &impl PreparedCallableQueryStateV1,
    context: &RetrievalPortContext<'_>,
    operation: &'static str,
    query_binding: CursorBindingV1,
    requested_page: &tracedecay_contracts::PageRequest,
    outcome: RetrieverOutcome<NativeLanePageV1<N>>,
    mut map: impl FnMut(N) -> T,
) -> RetrievalPortOutcome<CodeQueryPage<T>>
where
    T: serde::Serialize,
{
    let finished_at = query_finished_at();
    match outcome {
        RetrieverOutcome::Complete(page) => finish_native_lane_page(
            prepared,
            context,
            operation,
            query_binding,
            requested_page,
            page,
            &mut map,
        ),
        RetrieverOutcome::Partial {
            value: page,
            reason,
        } => {
            let coverage = page.coverage;
            let omission = retrieval_failure_omission(&reason);
            let outcome = finish_native_lane_page(
                prepared,
                context,
                operation,
                query_binding,
                requested_page,
                page,
                &mut map,
            );
            mark_lane_partial(outcome, coverage, omission)
        }
        RetrieverOutcome::Unavailable(reason) => {
            let omission = retrieval_failure_omission(&reason);
            let evidence =
                terminal_lane_evidence(finished_at, prepared.generation().clone(), omission);
            match reason {
                RetrievalFailure::InvalidRequest { .. }
                | RetrievalFailure::Internal { .. }
                | RetrievalFailure::CandidateSourcesPruned { .. } => {
                    RetrievalPortOutcome::Failed(evidence)
                }
                RetrievalFailure::AuthorityUnavailable { .. }
                | RetrievalFailure::GraphWarming
                | RetrievalFailure::IncompatibleProjection { .. }
                | RetrievalFailure::StaleSource => RetrievalPortOutcome::Unavailable(evidence),
            }
        }
        RetrieverOutcome::Denied => RetrievalPortOutcome::Unavailable(terminal_lane_evidence(
            finished_at,
            prepared.generation().clone(),
            OmissionReason::Unavailable,
        )),
        RetrieverOutcome::Stale(_) => RetrievalPortOutcome::Unavailable(terminal_lane_evidence(
            finished_at,
            prepared.generation().clone(),
            OmissionReason::Stale,
        )),
        RetrieverOutcome::BudgetExceeded(usage) => {
            let mut evidence = terminal_lane_evidence(
                finished_at,
                prepared.generation().clone(),
                OmissionReason::Budget,
            );
            evidence.budget = application_budget_usage(usage);
            RetrievalPortOutcome::Partial(evidence)
        }
        RetrieverOutcome::TimedOut(usage) => {
            let mut evidence = terminal_lane_evidence(
                finished_at,
                prepared.generation().clone(),
                OmissionReason::TimedOut,
            );
            evidence.budget = application_budget_usage(usage);
            RetrievalPortOutcome::TimedOut(evidence)
        }
        RetrieverOutcome::Cancelled => {
            let mut evidence = terminal_lane_evidence(
                finished_at,
                prepared.generation().clone(),
                OmissionReason::Cancelled,
            );
            evidence.cancellation = Some(CancellationObservation {
                stage: CancellationStage::DuringRead,
                observed_at: finished_at,
            });
            RetrievalPortOutcome::Cancelled(evidence)
        }
    }
}

fn application_budget_usage(usage: RetrievalBudgetUsage) -> OperationBudgetUsage {
    OperationBudgetUsage {
        units_consumed: usage
            .candidates_examined
            .saturating_add(usage.hydrated_results),
        bytes_consumed: usage.hydration_bytes,
        elapsed_micros: usage.elapsed_micros,
    }
}

type PortFuture<'a, T> =
    Pin<Box<dyn Future<Output = RetrievalPortOutcome<CodeQueryPage<T>>> + Send + 'a>>;

fn execute_prepared_exact_query(
    prepared: &PreparedTextCallableQueryV1,
    context: &RetrievalPortContext<'_>,
    request: &ExactOccurrenceRequest,
    query_binding: CursorBindingV1,
) -> RetrievalPortOutcome<CodeQueryPage<ExactOccurrenceRecord>> {
    let latest = &prepared.latest;
    let served_generation = latest.metadata().manifest().generation_id.clone();
    let finished_at = query_finished_at();
    let base = prepared.query.request();
    let Ok(query_view) = tracedecay_domain::EphemeralSanitizedQueryViewV1::sanitize(
        request.literal.clone(),
        callable_query_sanitizer_revision(),
        callable_query_normalization_revision(),
    ) else {
        return unavailable(finished_at);
    };
    let authority = CentralExactAdmissionAuthorityV1::new(
        ExactAdmissionRuleRevision::new(tracedecay_query::retrieval::QUERY_EXACT_RULE_REVISION_V1)
            .unwrap_or_else(|_| panic!("static exact rule revision")),
    );
    let exact_control = CallableRetrievalExecutionControl::for_request(context.request);
    let lane_request = ExactLaneRequest {
        literals: authority.parse_literals(&query_view, base),
        path_prefix: request.scope.path_prefix.as_deref(),
        generation: served_generation.clone(),
        budget: base.budget,
        base: base.clone(),
        query_view: &query_view,
        control: exact_control.as_ref(),
    };
    let Ok(owners) = latest.production_query_owners_with_budget(&base.budget) else {
        return unavailable(finished_at);
    };
    let records = TextArtifactNativeRecordReadPortV1 {
        generation: served_generation.clone(),
        owners: std::sync::Arc::clone(&owners),
    };
    let Ok(native_context) =
        AdmittedGenerationContextV1::admit(served_generation.clone(), &records)
    else {
        return unavailable_for_generation(finished_at, served_generation);
    };
    // Identifier terms are minted only from definition names, so a complete
    // lane read still omits every use of the identifier.
    let definitions_only = lane_request
        .literals
        .iter()
        .any(|literal| literal.field == ExactFieldV1::Identifier);
    let outcome = match owners.retrieve_exact(&lane_request) {
        Ok(outcome) => {
            let Ok(outcome) =
                native_context.exact(outcome, &lane_request.literals, request.kind, |path| {
                    path_is_in_code_query_scope(path, &request.scope)
                })
            else {
                return unavailable(finished_at);
            };
            match outcome {
                RetrieverOutcome::Complete(page) if definitions_only => RetrieverOutcome::Partial {
                    value: page,
                    reason: RetrievalFailure::IncompatibleProjection {
                        detail: "exact projection indexes identifier definitions, not uses"
                            .to_owned(),
                    },
                },
                outcome => outcome,
            }
        }
        Err(RetrievalPortError::Cancelled) => RetrieverOutcome::Cancelled,
        Err(_) => return unavailable(finished_at),
    };
    finish_native_lane_query(
        prepared,
        context,
        "code_exact_occurrence",
        query_binding,
        &request.meta.page,
        outcome,
        application_exact_record,
    )
}

impl CallableCodeQueryPort for CodeIndexSchedulerRegistryV1 {
    fn exact_occurrence<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a ExactOccurrenceRequest,
    ) -> CallableCodeQueryFuture<'a, ExactOccurrenceRecord> {
        Box::pin(async move {
            let (prepared, query_binding) = prepare_callable_query_or_return!(
                LatestCodeTextGenerationV1,
                self,
                context,
                request,
                "code_exact_occurrence",
                [
                    "literal" => &request.literal,
                    "kind" => &request.kind,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            execute_prepared_exact_query(&prepared, &context, request, query_binding)
        })
    }

    fn phrase_search<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a PhraseSearchRequest,
    ) -> CallableCodeQueryFuture<'a, LexicalOccurrenceRecord> {
        Box::pin(async move {
            let (prepared, query_binding) = prepare_callable_query_or_return!(
                LatestCodeTextGenerationV1,
                self,
                context,
                request,
                "code_phrase_search",
                [
                    "query" => request.query.as_str(),
                    "phrases" => &request.phrases,
                    "field_filters" => &request.field_filters,
                    "fuzzy_budget" => request.fuzzy_budget,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let latest = &prepared.latest;
            let served_generation = latest.metadata().manifest().generation_id.clone();
            let finished_at = query_finished_at();
            let base = prepared.query.request();
            let Ok(mut parts) = lexical_query_parts(request.query.as_str()) else {
                return unavailable(finished_at);
            };
            parts.phrases.extend(request.phrases.iter().cloned());
            parts.phrases.sort();
            parts.phrases.dedup();
            let lexical_control = CallableRetrievalExecutionControl::for_request(context.request);
            let lane_request = LexicalLaneRequest {
                query_view: &request.query,
                generation: served_generation.clone(),
                whole_terms: std::borrow::Cow::Owned(parts.whole_terms),
                explicit_terms: std::borrow::Cow::Owned(parts.explicit_terms),
                subtokens: std::borrow::Cow::Owned(parts.subtokens),
                phrases: std::borrow::Cow::Owned(parts.phrases),
                proximities: std::borrow::Cow::Owned(Vec::new()),
                field_filters: std::borrow::Cow::Owned(
                    request
                        .field_filters
                        .iter()
                        .map(|filter| LexicalFieldFilterV1 {
                            field: match filter.field {
                                CodeLexicalField::SymbolName => LexicalFieldV1::SymbolName,
                                CodeLexicalField::QualifiedName => LexicalFieldV1::QualifiedName,
                                CodeLexicalField::Path => LexicalFieldV1::Path,
                                CodeLexicalField::Signature => LexicalFieldV1::Signature,
                                CodeLexicalField::Documentation => LexicalFieldV1::Documentation,
                                CodeLexicalField::BodyText => LexicalFieldV1::BodyText,
                                CodeLexicalField::PreambleText => LexicalFieldV1::PreambleText,
                                CodeLexicalField::ExactTerm => LexicalFieldV1::ExactTerm,
                                CodeLexicalField::Subtoken => LexicalFieldV1::Subtoken,
                            },
                            include: filter.include,
                        })
                        .collect(),
                ),
                path_prefix: request.scope.path_prefix.as_deref(),
                fuzzy_budget: request.fuzzy_budget,
                lexical_profile_revision: ComponentRevision::new(
                    tracedecay_query::retrieval::QUERY_LEXICAL_PROFILE_REVISION_V1,
                )
                .unwrap_or_else(|_| panic!("static lexical profile")),
                score_domain: ScoreDomainId::new(
                    tracedecay_query::retrieval::QUERY_LEXICAL_SCORE_DOMAIN_V1,
                )
                .unwrap_or_else(|_| panic!("static lexical score domain")),
                budget: base.budget,
                base: base.clone(),
                control: lexical_control.as_ref(),
            };
            let Ok(owners) = latest.production_query_owners_with_budget(&base.budget) else {
                return unavailable(finished_at);
            };
            let records = TextArtifactNativeRecordReadPortV1 {
                generation: served_generation.clone(),
                owners: std::sync::Arc::clone(&owners),
            };
            let Ok(native_context) =
                AdmittedGenerationContextV1::admit(served_generation.clone(), &records)
            else {
                return unavailable_for_generation(finished_at, served_generation);
            };
            let outcome = match owners.retrieve_lexical(&lane_request) {
                Ok(outcome) => {
                    let Ok(outcome) = native_context.lexical(outcome, |path| {
                        path_is_in_code_query_scope(path, &request.scope)
                    }) else {
                        return unavailable(finished_at);
                    };
                    outcome
                }
                Err(RetrievalPortError::Cancelled) => RetrieverOutcome::Cancelled,
                Err(_) => return unavailable(finished_at),
            };
            finish_native_lane_query(
                &prepared,
                &context,
                "code_phrase_search",
                query_binding,
                &request.meta.page,
                outcome,
                application_lexical_record,
            )
        })
    }

    fn callees<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeRelationRequest,
    ) -> CallableCodeQueryFuture<'a, SymbolRelationRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_graph_callable_query_or_return!(
                self,
                context,
                request,
                "code_callees",
                seed: Some(request.node_id.as_str()),
                [
                    "node_id" => &request.node_id,
                    "maximum_depth" => request.maximum_depth,
                    "resolve_trait_dispatch" => request.resolve_trait_dispatch,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let graph_budget =
                graph_budget_for_request(prepared.query.request().budget, context.request);
            let graph_control = CallableRetrievalExecutionControl::for_request(context.request);
            let cancellation =
                graph_read_cancellation(Arc::clone(&graph_control), graph_budget.deadline_micros);
            let start = resolve_graph_start_symbol!(prepared, request.node_id, cancellation);
            let Ok(mut found) = graph_relation_keys(
                &prepared.reader,
                &start,
                &[RelationEdgeKindV1::Calls],
                GraphRelationDirection::Outgoing,
                request.maximum_depth,
                &request.scope,
                Arc::clone(&cancellation),
            ) else {
                return relation_read_failure(&prepared, &graph_control, graph_budget);
            };
            let Some(unresolved) = walked_callee_gaps(
                &prepared.reader,
                &start,
                &found.keys,
                request.maximum_depth,
                &cancellation,
            ) else {
                return unavailable_for_generation(
                    query_finished_at(),
                    prepared.generation().clone(),
                );
            };
            if request.resolve_trait_dispatch
                && let Err(stop) = augment_callee_dispatch_keys(
                    &prepared.reader,
                    &mut found,
                    &request.scope,
                    graph_budget,
                    &graph_control,
                )
            {
                return relation_read_stop(&prepared, stop, &graph_control);
            }
            disclose_unresolved_calls(
                finish_generation_candidate_page(
                    &prepared,
                    &context,
                    "code_callees",
                    binding,
                    found.keys,
                    |slice| hydrate_graph_relation_records(&prepared.reader, slice, cancellation),
                    &request.meta.page,
                    "callees",
                    found.complete,
                ),
                &unresolved,
            )
        })
    }

    fn symbol_search<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeSymbolSearchRequest,
    ) -> PortFuture<'a, SymbolPrimitiveRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_callable_query_or_return!(
                LatestCompleteCodeIndexV1,
                self,
                context,
                request,
                "code_symbol_search",
                [
                    "query" => request.query.as_str(),
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let query = request.query.as_str().to_ascii_lowercase();
            let mut ranked = prepared
                .latest
                .generation
                .symbols()
                .symbols
                .iter()
                .filter_map(|symbol| {
                    if !ascii_contains_ignore_case(&symbol.simple_name, &query)
                        && !ascii_contains_ignore_case(&symbol.qualified_name, &query)
                    {
                        return None;
                    }
                    let path = symbol_scope_path(&prepared.latest, &symbol.occurrence)?;
                    if !path_is_in_code_query_scope(path, &request.scope) {
                        return None;
                    }
                    let name = last_qualified_segment(&symbol.qualified_name);
                    let qualified = symbol.qualified_name.as_str();
                    let tier = if name.eq_ignore_ascii_case(&query)
                        || qualified.eq_ignore_ascii_case(&query)
                    {
                        0_u8
                    } else if ascii_starts_with_ignore_case(name, &query)
                        || ascii_starts_with_ignore_case(qualified, &query)
                    {
                        1
                    } else if ascii_contains_ignore_case(name, &query)
                        || ascii_contains_ignore_case(qualified, &query)
                    {
                        2
                    } else {
                        return None;
                    };
                    let mut record = symbol_record_by_id(&prepared.latest, &symbol.occurrence)?;
                    record.score = Some(match tier {
                        0 => 1.0,
                        1 => 0.75,
                        _ => 0.5,
                    });
                    Some((tier, record))
                })
                .collect::<Vec<_>>();
            ranked.sort_by(|left, right| {
                left.0
                    .cmp(&right.0)
                    .then(left.1.qualified_name.cmp(&right.1.qualified_name))
                    .then(left.1.node_id.cmp(&right.1.node_id))
            });
            let items = ranked
                .into_iter()
                .map(|(_, record)| record)
                .collect::<Vec<_>>();
            finish_generation_page(
                &prepared,
                &context,
                "code_symbol_search",
                binding,
                items,
                &request.meta.page,
                "symbols",
            )
        })
    }

    fn qualified_name<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a QualifiedNameRequest,
    ) -> PortFuture<'a, SymbolPrimitiveRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_callable_query_or_return!(
                LatestCompleteCodeIndexV1,
                self,
                context,
                request,
                "code_qualified_name",
                [
                    "qualified_name" => &request.qualified_name,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let symbols = &prepared.latest.generation.symbols().symbols;
            let mut items = prepared
                .latest
                .record_index()
                .qualified_name_positions(symbols, &request.qualified_name)
                .iter()
                .map(|position| &symbols[*position])
                .filter_map(|symbol| {
                    let path = symbol_scope_path(&prepared.latest, &symbol.occurrence)?;
                    if !path_is_in_code_query_scope(path, &request.scope) {
                        return None;
                    }
                    symbol_record_by_id(&prepared.latest, &symbol.occurrence)
                })
                .collect::<Vec<_>>();
            items.sort_by(|left, right| left.node_id.cmp(&right.node_id));
            finish_generation_page(
                &prepared,
                &context,
                "code_qualified_name",
                binding,
                items,
                &request.meta.page,
                "symbols",
            )
        })
    }

    fn signature_search<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeSignatureRequest,
    ) -> PortFuture<'a, SymbolPrimitiveRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_callable_query_or_return!(
                LatestCompleteCodeIndexV1,
                self,
                context,
                request,
                "code_signature_search",
                [
                    "returns" => &request.returns,
                    "params" => &request.params,
                    "is_async" => request.is_async,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let mut items = prepared
                .latest
                .generation
                .symbols()
                .symbols
                .iter()
                .filter_map(|symbol| {
                    let path = symbol_scope_path(&prepared.latest, &symbol.occurrence)?;
                    if !path_is_in_code_query_scope(path, &request.scope) {
                        return None;
                    }
                    let signature = symbol_signature_line(&prepared.latest, &symbol.occurrence)?;
                    if request
                        .returns
                        .as_ref()
                        .is_some_and(|returns| !signature.contains(returns))
                        || request
                            .params
                            .iter()
                            .any(|param| !signature.contains(param))
                    {
                        return None;
                    }
                    if request
                        .is_async
                        .is_some_and(|is_async| symbol.is_async != is_async)
                    {
                        return None;
                    }
                    symbol_record_by_id(&prepared.latest, &symbol.occurrence)
                })
                .collect::<Vec<_>>();
            items.sort_by(|left, right| {
                left.qualified_name
                    .cmp(&right.qualified_name)
                    .then(left.node_id.cmp(&right.node_id))
            });
            finish_generation_page(
                &prepared,
                &context,
                "code_signature_search",
                binding,
                items,
                &request.meta.page,
                "symbols",
            )
        })
    }

    fn implementations<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeImplementationsRequest,
    ) -> PortFuture<'a, SymbolRelationRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_graph_callable_query_or_return!(
                self,
                context,
                request,
                "code_implementations",
                [
                    "selector" => &request.selector,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let selector = match &request.selector {
                tracedecay_contracts::retrieval::ImplementationSelector::Trait { name }
                | tracedecay_contracts::retrieval::ImplementationSelector::Method { name } => name,
            };
            let graph_budget =
                graph_budget_for_request(prepared.query.request().budget, context.request);
            let graph_control = CallableRetrievalExecutionControl::for_request(context.request);
            let cancellation =
                graph_read_cancellation(Arc::clone(&graph_control), graph_budget.deadline_micros);
            let cap = MAX_RELATION_CANDIDATE_KEYS;
            let selector_simple = selector
                .rsplit_once("::")
                .map_or(selector.as_str(), |(_, name)| name);
            let lookup_limit = cap.saturating_add(1);
            let (Ok(mut targets), Ok(simple_targets)) = (
                prepared.reader.resolve_qualified_name(
                    selector,
                    None,
                    lookup_limit,
                    Arc::clone(&cancellation),
                ),
                prepared.reader.resolve_simple_name(
                    selector_simple,
                    None,
                    lookup_limit,
                    Arc::clone(&cancellation),
                ),
            ) else {
                return relation_read_failure(&prepared, &graph_control, graph_budget);
            };
            let mut complete = targets.len() <= cap && simple_targets.len() <= cap;
            targets.extend(simple_targets);
            targets.sort_by(|left, right| left.occurrence.cmp(&right.occurrence));
            targets.dedup_by(|left, right| left.occurrence == right.occurrence);
            if targets.len() > cap {
                targets.truncate(cap);
                complete = false;
            }
            let interfaces = targets
                .iter()
                .map(|target| target.occurrence.clone())
                .collect::<Vec<_>>();
            let Ok(undecided) = prepared
                .reader
                .has_undecided_implementors(&interfaces, Arc::clone(&cancellation))
            else {
                return relation_read_failure(&prepared, &graph_control, graph_budget);
            };
            let mut keys = Vec::new();
            for target in targets {
                if keys.len() >= cap {
                    complete = false;
                    break;
                }
                let Ok(found) = graph_relation_keys(
                    &prepared.reader,
                    &target.occurrence,
                    &[RelationEdgeKindV1::Implements],
                    GraphRelationDirection::Incoming,
                    1,
                    &request.scope,
                    Arc::clone(&cancellation),
                ) else {
                    return relation_read_failure(&prepared, &graph_control, graph_budget);
                };
                complete &= found.complete;
                keys.extend(found.keys);
            }
            keys.sort_by(|left, right| left.symbol.cmp(&right.symbol));
            keys.dedup_by(|left, right| left.symbol == right.symbol);
            if keys.len() > cap {
                keys.truncate(cap);
                complete = false;
            }
            disclose_symbol_omissions(
                finish_generation_candidate_page(
                    &prepared,
                    &context,
                    "code_implementations",
                    binding,
                    keys,
                    |slice| hydrate_graph_relation_records(&prepared.reader, slice, cancellation),
                    &request.meta.page,
                    "implementations",
                    complete,
                ),
                undecided.then_some(OmissionReason::Unsupported),
            )
        })
    }

    fn type_hierarchy<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeHierarchyRequest,
    ) -> PortFuture<'a, TypeHierarchyRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_graph_callable_query_or_return!(
                self,
                context,
                request,
                "code_type_hierarchy",
                seed: Some(request.node_id.as_str()),
                [
                    "node_id" => &request.node_id,
                    "maximum_depth" => request.maximum_depth,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let graph_budget =
                graph_budget_for_request(prepared.query.request().budget, context.request);
            let graph_control = CallableRetrievalExecutionControl::for_request(context.request);
            let cancellation =
                graph_read_cancellation(Arc::clone(&graph_control), graph_budget.deadline_micros);
            let start = resolve_graph_start_symbol!(prepared, request.node_id, cancellation);
            let Ok(found) = graph_relation_keys(
                &prepared.reader,
                &start,
                &[RelationEdgeKindV1::Implements, RelationEdgeKindV1::Extends],
                GraphRelationDirection::Outgoing,
                request.maximum_depth,
                &request.scope,
                Arc::clone(&cancellation),
            ) else {
                return relation_read_failure(&prepared, &graph_control, graph_budget);
            };
            let parent_node_id = request.node_id.clone();
            finish_generation_candidate_page(
                &prepared,
                &context,
                "code_type_hierarchy",
                binding,
                found.keys,
                |slice| {
                    hydrate_graph_relation_records(&prepared.reader, slice, cancellation).map(
                        |relations| {
                            relations
                                .into_iter()
                                .map(|relation| TypeHierarchyRecord {
                                    parent_node_id: parent_node_id.clone(),
                                    edge_kind: relation.edge_kind,
                                    depth: relation.depth.unwrap_or(1),
                                    symbol: relation.symbol,
                                })
                                .collect()
                        },
                    )
                },
                &request.meta.page,
                "hierarchy entries",
                found.complete,
            )
        })
    }

    fn callers<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeRelationRequest,
    ) -> PortFuture<'a, SymbolRelationRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_graph_callable_query_or_return!(
                self,
                context,
                request,
                "code_callers",
                seed: Some(request.node_id.as_str()),
                [
                    "node_id" => &request.node_id,
                    "maximum_depth" => request.maximum_depth,
                    "resolve_trait_dispatch" => request.resolve_trait_dispatch,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let graph_budget =
                graph_budget_for_request(prepared.query.request().budget, context.request);
            let graph_control = CallableRetrievalExecutionControl::for_request(context.request);
            let cancellation =
                graph_read_cancellation(Arc::clone(&graph_control), graph_budget.deadline_micros);
            let start = resolve_graph_start_symbol!(prepared, request.node_id, cancellation);
            let Ok(found) = graph_relation_keys(
                &prepared.reader,
                &start,
                &CALLER_AND_REFERENCE_KINDS,
                GraphRelationDirection::Callers,
                request.maximum_depth,
                &request.scope,
                Arc::clone(&cancellation),
            ) else {
                return relation_read_failure(&prepared, &graph_control, graph_budget);
            };
            let Some(traversed) = traversed_relation_symbols(
                &prepared.reader,
                start,
                &found.keys,
                request.maximum_depth,
                &cancellation,
            ) else {
                return unavailable_for_generation(
                    query_finished_at(),
                    prepared.generation().clone(),
                );
            };
            let Ok(unresolved) = prepared.reader.unresolved_caller_gaps(
                &traversed,
                request.scope.path_prefix.as_deref(),
                Arc::clone(&cancellation),
            ) else {
                return unavailable_for_generation(
                    query_finished_at(),
                    prepared.generation().clone(),
                );
            };
            disclose_unresolved_calls(
                finish_generation_candidate_page(
                    &prepared,
                    &context,
                    "code_callers",
                    binding,
                    found.keys,
                    |slice| hydrate_graph_relation_records(&prepared.reader, slice, cancellation),
                    &request.meta.page,
                    "callers",
                    found.complete,
                ),
                &unresolved,
            )
        })
    }

    fn impact<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeImpactRequest,
    ) -> PortFuture<'a, SymbolPrimitiveRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_graph_callable_query_or_return!(
                self,
                context,
                request,
                "code_impact",
                seed: Some(request.node_id.as_str()),
                [
                    "node_id" => &request.node_id,
                    "maximum_depth" => request.maximum_depth,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let graph_budget =
                graph_budget_for_request(prepared.query.request().budget, context.request);
            let graph_control = CallableRetrievalExecutionControl::for_request(context.request);
            let cancellation =
                graph_read_cancellation(Arc::clone(&graph_control), graph_budget.deadline_micros);
            let start = resolve_graph_start_symbol!(prepared, request.node_id, cancellation);
            let Ok(found) = graph_relation_keys(
                &prepared.reader,
                &start,
                &[
                    RelationEdgeKindV1::Calls,
                    RelationEdgeKindV1::Uses,
                    RelationEdgeKindV1::TypeOf,
                    RelationEdgeKindV1::Contains,
                    RelationEdgeKindV1::Implements,
                    RelationEdgeKindV1::Extends,
                    RelationEdgeKindV1::Annotates,
                ],
                GraphRelationDirection::Incoming,
                request.maximum_depth,
                &request.scope,
                Arc::clone(&cancellation),
            ) else {
                return relation_read_failure(&prepared, &graph_control, graph_budget);
            };
            finish_generation_candidate_page(
                &prepared,
                &context,
                "code_impact",
                binding,
                found.keys,
                |slice| {
                    hydrate_graph_relation_records(&prepared.reader, slice, cancellation).map(
                        |relations| {
                            relations
                                .into_iter()
                                .map(|relation| relation.symbol)
                                .collect()
                        },
                    )
                },
                &request.meta.page,
                "symbols",
                found.complete,
            )
        })
    }

    fn module_api<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a ModuleApiRequest,
    ) -> PortFuture<'a, SymbolPrimitiveRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_graph_callable_query_or_return!(
                self,
                context,
                request,
                "code_module_api",
                [
                    "path" => &request.path,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let prefix = format!("{}/", request.path.trim_end_matches('/'));
            let graph_budget =
                graph_budget_for_request(prepared.query.request().budget, context.request);
            let graph_control = CallableRetrievalExecutionControl::for_request(context.request);
            let cancellation =
                graph_read_cancellation(Arc::clone(&graph_control), graph_budget.deadline_micros);
            let cap = MAX_RELATION_CANDIDATE_KEYS;
            let Ok(mut summaries) = prepared.reader.find_symbols(
                &|_, binding, metadata| {
                    let Some(path) = binding.and_then(|binding| binding.logical_path.as_deref())
                    else {
                        return false;
                    };
                    (path == request.path || path.starts_with(&prefix))
                        && path_is_in_code_query_scope(path, &request.scope)
                        && metadata.is_some_and(|metadata| metadata.visibility == "public")
                },
                cap.saturating_add(1),
                Arc::clone(&cancellation),
            ) else {
                return relation_read_failure(&prepared, &graph_control, graph_budget);
            };
            let complete = summaries.len() <= cap;
            summaries.truncate(cap);
            let Ok(mut items) = summaries
                .into_iter()
                .map(graph_summary_symbol_record)
                .collect::<Result<Vec<_>, _>>()
            else {
                return unavailable_for_generation(
                    query_finished_at(),
                    prepared.generation().clone(),
                );
            };
            items.sort_by(|left, right| {
                left.file
                    .cmp(&right.file)
                    .then(left.qualified_name.cmp(&right.qualified_name))
                    .then(left.node_id.cmp(&right.node_id))
            });
            finish_generation_candidate_page(
                &prepared,
                &context,
                "code_module_api",
                binding,
                items,
                |slice| Ok(slice.to_vec()),
                &request.meta.page,
                "symbols",
                complete,
            )
        })
    }

    fn source_metadata<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a SourceMetadataRequest,
    ) -> PortFuture<'a, SourceMetadataRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_callable_query_or_return!(
                LatestCompleteCodeIndexV1,
                self,
                context,
                request,
                "code_source_metadata",
                [
                    "files" => &request.files,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let requested = request.files.iter().collect::<BTreeSet<_>>();
            let items = prepared
                .latest
                .generation
                .snapshot()
                .files
                .iter()
                .filter(|file| {
                    requested.contains(&file.file_occurrence_id)
                        && path_is_in_code_query_scope(&file.logical_path, &request.scope)
                })
                .map(|file| SourceMetadataRecord {
                    file: file.file_occurrence_id.clone(),
                    path: file.logical_path.clone(),
                    language: file
                        .language
                        .as_ref()
                        .map(|language| language.as_str().to_owned()),
                    indexed_at: Some(prepared.latest.generation.manifest().seal.sealed_at),
                    byte_size: None,
                })
                .collect::<Vec<_>>();
            let eligible = request.files.len() as u64;
            let generation = prepared.latest.generation.manifest().generation_id.clone();
            let page = match CodeQueryPage::new(generation.clone(), items, None, None, None) {
                Ok(page) => page,
                Err(error) => {
                    tracing::warn!(
                        %error,
                        "generation-owned source metadata page failed the application contract"
                    );
                    return unavailable_for_generation(query_finished_at(), generation);
                }
            };
            finish_direct_query(
                &prepared,
                &context,
                "code_source_metadata",
                binding,
                page,
                &request.meta.page,
                eligible,
            )
        })
    }

    fn facets<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeFacetRequest,
    ) -> PortFuture<'a, CodeFacetRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_callable_query_or_return!(
                LatestCompleteCodeIndexV1,
                self,
                context,
                request,
                "code_facets",
                [
                    "dimension" => request.dimension,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let mut counts = std::collections::BTreeMap::<String, u64>::new();
            match request.dimension {
                CodeFacetDimension::Kind => {
                    let symbols = &prepared.latest.generation.symbols().symbols;
                    let files = &prepared.latest.generation.snapshot().files;
                    for (symbol_position, file_position) in
                        prepared.latest.record_index().kind_facet_rows()
                    {
                        let file = &files[*file_position];
                        if path_is_in_code_query_scope(&file.logical_path, &request.scope) {
                            *counts
                                .entry(symbols[*symbol_position].kind.clone())
                                .or_default() += 1;
                        }
                    }
                }
                CodeFacetDimension::Language => {
                    for file in &prepared.latest.generation.snapshot().files {
                        if path_is_in_code_query_scope(&file.logical_path, &request.scope) {
                            let value = file.language.as_ref().map_or_else(
                                || "unknown".to_owned(),
                                |value| value.as_str().to_owned(),
                            );
                            *counts.entry(value).or_default() += 1;
                        }
                    }
                }
                CodeFacetDimension::Path => {
                    for file in &prepared.latest.generation.snapshot().files {
                        if path_is_in_code_query_scope(&file.logical_path, &request.scope) {
                            *counts.entry(file.logical_path.clone()).or_default() += 1;
                        }
                    }
                }
            }
            let items = counts
                .into_iter()
                .map(|(value, count)| CodeFacetRecord {
                    dimension: request.dimension,
                    value,
                    count,
                })
                .collect::<Vec<_>>();
            finish_generation_page(
                &prepared,
                &context,
                "code_facets",
                binding,
                items,
                &request.meta.page,
                "facets",
            )
        })
    }

    fn timeline<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeTimelineRequest,
    ) -> PortFuture<'a, CodeTimelineRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_callable_query_or_return!(
                LatestCompleteCodeIndexV1,
                self,
                context,
                request,
                "code_timeline",
                [
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let generation = prepared.latest.generation.manifest().generation_id.clone();
            let items = vec![CodeTimelineRecord {
                generation: generation.clone(),
                indexed_at: prepared.latest.generation.manifest().seal.sealed_at,
                file_count: prepared
                    .latest
                    .generation
                    .snapshot()
                    .files
                    .iter()
                    .filter(|file| path_is_in_code_query_scope(&file.logical_path, &request.scope))
                    .count() as u64,
                symbol_count: prepared
                    .latest
                    .record_index()
                    .kind_facet_rows()
                    .iter()
                    .filter(|(_, file_position)| {
                        path_is_in_code_query_scope(
                            &prepared.latest.generation.snapshot().files[*file_position]
                                .logical_path,
                            &request.scope,
                        )
                    })
                    .count() as u64,
            }];
            let page = match CodeQueryPage::new(generation.clone(), items, None, None, None) {
                Ok(page) => page,
                Err(error) => {
                    tracing::warn!(
                        %error,
                        "generation-owned timeline page failed the application contract"
                    );
                    return unavailable_for_generation(query_finished_at(), generation);
                }
            };
            finish_direct_query(
                &prepared,
                &context,
                "code_timeline",
                binding,
                page,
                &request.meta.page,
                1,
            )
        })
    }

    fn declaration<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeNavigationRequest,
    ) -> PortFuture<'a, SymbolPrimitiveRecord> {
        navigation_symbol_query(self, context, request, "code_declaration", false)
    }

    fn type_definition<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeNavigationRequest,
    ) -> PortFuture<'a, SymbolPrimitiveRecord> {
        navigation_symbol_query(self, context, request, "code_type_definition", true)
    }

    fn references<'a>(
        &'a self,
        context: RetrievalPortContext<'a>,
        request: &'a CodeNavigationRequest,
    ) -> PortFuture<'a, SymbolRelationRecord> {
        Box::pin(async move {
            let (prepared, binding) = prepare_graph_callable_query_or_return!(
                self,
                context,
                request,
                "code_references",
                seed: Some(request.node_id.as_str()),
                [
                    "node_id" => &request.node_id,
                    "scope" => &request.scope,
                    "meta.projection" => &request.meta.projection,
                    "meta.order" => &request.meta.order,
                ]
            );
            let graph_budget =
                graph_budget_for_request(prepared.query.request().budget, context.request);
            let graph_control = CallableRetrievalExecutionControl::for_request(context.request);
            let cancellation =
                graph_read_cancellation(Arc::clone(&graph_control), graph_budget.deadline_micros);
            let start = resolve_graph_start_symbol!(prepared, request.node_id, cancellation);
            let Ok(found) = graph_relation_keys(
                &prepared.reader,
                &start,
                &CALLER_AND_REFERENCE_KINDS,
                GraphRelationDirection::Incoming,
                1,
                &request.scope,
                Arc::clone(&cancellation),
            ) else {
                return relation_read_failure(&prepared, &graph_control, graph_budget);
            };
            let Ok(unresolved) = prepared.reader.unresolved_caller_gaps(
                std::slice::from_ref(&start),
                request.scope.path_prefix.as_deref(),
                Arc::clone(&cancellation),
            ) else {
                return unavailable_for_generation(
                    query_finished_at(),
                    prepared.generation().clone(),
                );
            };
            disclose_unresolved_calls(
                finish_generation_candidate_page(
                    &prepared,
                    &context,
                    "code_references",
                    binding,
                    found.keys,
                    |slice| hydrate_graph_relation_records(&prepared.reader, slice, cancellation),
                    &request.meta.page,
                    "references",
                    found.complete,
                ),
                &unresolved,
            )
        })
    }
}

fn navigation_symbol_query<'a>(
    registry: &'a CodeIndexSchedulerRegistryV1,
    context: RetrievalPortContext<'a>,
    request: &'a CodeNavigationRequest,
    operation: &'static str,
    resolve_type: bool,
) -> PortFuture<'a, SymbolPrimitiveRecord> {
    Box::pin(async move {
        let (prepared, binding) = prepare_graph_callable_query_or_return!(
            registry,
            context,
            request,
            operation,
            seed: Some(request.node_id.as_str()),
            [
                "node_id" => &request.node_id,
                "scope" => &request.scope,
                "meta.projection" => &request.meta.projection,
                "meta.order" => &request.meta.order,
            ]
        );
        let graph_budget =
            graph_budget_for_request(prepared.query.request().budget, context.request);
        let graph_control = CallableRetrievalExecutionControl::for_request(context.request);
        let cancellation =
            graph_read_cancellation(Arc::clone(&graph_control), graph_budget.deadline_micros);
        let start = resolve_graph_start_symbol!(prepared, request.node_id, cancellation);
        let mut items = Vec::new();
        let summary = match prepared
            .reader
            .symbol_summary(&start, Arc::clone(&cancellation))
        {
            Ok(Some(summary)) => summary,
            _ => {
                return unavailable_for_generation(
                    query_finished_at(),
                    prepared.generation().clone(),
                );
            }
        };
        let symbol = match graph_summary_symbol_record(summary) {
            Ok(symbol) => symbol,
            Err(_) => {
                return unavailable_for_generation(
                    query_finished_at(),
                    prepared.generation().clone(),
                );
            }
        };
        let is_type = ["struct", "enum", "class", "interface", "trait", "type"]
            .iter()
            .any(|kind| symbol.kind.to_ascii_lowercase().contains(kind));
        if !resolve_type || is_type {
            items.push(symbol);
        }
        if resolve_type && items.is_empty() {
            let Ok(found) = graph_relation_keys(
                &prepared.reader,
                &start,
                &[RelationEdgeKindV1::TypeOf],
                GraphRelationDirection::Outgoing,
                1,
                &request.scope,
                Arc::clone(&cancellation),
            ) else {
                return relation_read_failure(&prepared, &graph_control, graph_budget);
            };
            return finish_generation_candidate_page(
                &prepared,
                &context,
                operation,
                binding,
                found.keys,
                |slice| {
                    hydrate_graph_relation_records(&prepared.reader, slice, cancellation).map(
                        |relations| {
                            relations
                                .into_iter()
                                .map(|relation| relation.symbol)
                                .collect()
                        },
                    )
                },
                &request.meta.page,
                "symbols",
                found.complete,
            );
        }
        items.retain(|symbol| path_is_in_code_query_scope(&symbol.file, &request.scope));
        finish_generation_page(
            &prepared,
            &context,
            operation,
            binding,
            items,
            &request.meta.page,
            "symbols",
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::code_index_scheduler::tests::{
        GitFixture, application_context, mounted_core_query_worktree, query_meta,
        wait_for_queryable_text_generation,
    };
    use tracedecay_contracts::{
        CallableCodeOperationKind, CancellationContext, CodeQueryScope, callable_code_operation,
    };

    #[tokio::test]
    async fn callable_exact_read_preserves_cancellation_after_generation_admission() {
        let fixture = GitFixture::new(&[("src/lib.rs", "pub fn cancellation_target() {}\n")]);
        let store = tempfile::tempdir().expect("isolated store");
        let (registry, scope) = mounted_core_query_worktree(&fixture, &store).await;
        let latest = wait_for_queryable_text_generation(&registry, fixture.path()).await;
        let generation = latest.metadata().manifest().generation_id.clone();
        let operation = callable_code_operation(CallableCodeOperationKind::ExactOccurrence)
            .expect("exact operation");
        let context = application_context(&operation, scope.repository_id, scope.worktree_id);
        let request = ExactOccurrenceRequest::new(
            "cancellation_target",
            None,
            CodeQueryScope::new(generation.clone(), None).expect("exact generation scope"),
            query_meta(),
        )
        .expect("exact request");
        let port_context = RetrievalPortContext {
            request: &context,
            operation: &operation,
        };
        let binding = prepared_query_binding(
            "code_exact_occurrence",
            vec![
                canonical_sha256(&request.literal).map(|digest| ("literal", digest)),
                canonical_sha256(&request.kind).map(|digest| ("kind", digest)),
                canonical_sha256(&request.scope).map(|digest| ("scope", digest)),
                canonical_sha256(&request.meta.projection)
                    .map(|digest| ("meta.projection", digest)),
                canonical_sha256(&request.meta.order).map(|digest| ("meta.order", digest)),
            ],
        )
        .expect("request binding");
        let prepared = registry
            .prepare_callable_query::<LatestCodeTextGenerationV1>(
                &port_context,
                &generation,
                &request.meta.page,
                request.meta.temporal,
                binding.clone(),
            )
            .await
            .expect("real mounted artifact admission");
        let active = registry.exact_occurrence(port_context, &request).await;
        assert!(
            matches!(&active, RetrievalPortOutcome::Partial(evidence) if evidence.payload.is_some()),
            "{active:?}"
        );

        let cancelled = context.with_cancellation(
            CancellationContext::cancelled("cancel.callable-exact", query_finished_at())
                .expect("cancelled request context"),
        );
        let outcome = execute_prepared_exact_query(
            &prepared,
            &RetrievalPortContext {
                request: &cancelled,
                operation: &operation,
            },
            &request,
            binding,
        );
        let RetrievalPortOutcome::Cancelled(evidence) = outcome else {
            panic!("a cancelled exact read must retain its typed outcome: {outcome:?}");
        };
        assert_eq!(evidence.temporal.source_generation, Some(generation));
        assert!(evidence.payload.is_none());
        assert!(
            evidence
                .omissions
                .iter()
                .any(|omission| omission.reason == OmissionReason::Cancelled)
        );
        assert_eq!(
            evidence
                .cancellation
                .expect("cancellation observation")
                .stage,
            CancellationStage::DuringRead
        );
        registry.shutdown().await;
    }

    async fn exact_occurrences(
        files: &[(&str, &str)],
        literal: &str,
        path_prefix: Option<&str>,
    ) -> RetrievalPortOutcome<CodeQueryPage<ExactOccurrenceRecord>> {
        let fixture = GitFixture::new(files);
        let store = tempfile::tempdir().expect("isolated store");
        let (registry, scope) = mounted_core_query_worktree(&fixture, &store).await;
        let latest = wait_for_queryable_text_generation(&registry, fixture.path()).await;
        let generation = latest.metadata().manifest().generation_id.clone();
        let operation = callable_code_operation(CallableCodeOperationKind::ExactOccurrence)
            .expect("exact operation");
        let context = application_context(&operation, scope.repository_id, scope.worktree_id);
        let request = ExactOccurrenceRequest::new(
            literal,
            None,
            CodeQueryScope::new(generation, path_prefix.map(str::to_owned))
                .expect("exact generation scope"),
            query_meta(),
        )
        .expect("exact request");
        let outcome = registry
            .exact_occurrence(
                RetrievalPortContext {
                    request: &context,
                    operation: &operation,
                },
                &request,
            )
            .await;
        registry.shutdown().await;
        outcome
    }

    #[tokio::test]
    async fn exact_identifier_definition_only_page_is_not_complete() {
        let outcome = exact_occurrences(
            &[
                (
                    "src/lib.rs",
                    "mod user;\npub fn shared_probe_target() {}\n\
                     pub fn local_caller() { shared_probe_target(); }\n",
                ),
                (
                    "src/user.rs",
                    "use crate::shared_probe_target;\n\
                     pub fn remote_caller() { shared_probe_target(); }\n",
                ),
            ],
            "shared_probe_target",
            None,
        )
        .await;
        let (RetrievalPortOutcome::Completed(evidence) | RetrievalPortOutcome::Partial(evidence)) =
            &outcome
        else {
            panic!("an exact read over a sealed generation must answer: {outcome:?}");
        };
        let page = evidence.payload.as_ref().expect("exact page");
        assert!(
            !page.items.is_empty(),
            "the definition must match: {page:?}"
        );
        // The exact projection indexes identifier definitions only, so the
        // uses in both files can never be on the page.
        assert_eq!(
            evidence.coverage.completeness,
            CoverageCompleteness::Partial,
            "a definitions-only page must not claim complete coverage: {evidence:?}"
        );
        assert!(matches!(outcome, RetrievalPortOutcome::Partial(_)));
    }

    #[tokio::test]
    async fn prefixed_identifier_exact_reads_return_the_definition_as_partial() {
        for literal in [
            "identifier:shared_probe_target",
            "id:shared_probe_target",
            "symbol:shared_probe_target",
        ] {
            let outcome = exact_occurrences(
                &[(
                    "src/lib.rs",
                    "pub fn shared_probe_target() {}\n\
                     pub fn local_caller() { shared_probe_target(); }\n",
                )],
                literal,
                None,
            )
            .await;
            let RetrievalPortOutcome::Partial(evidence) = &outcome else {
                panic!("`{literal}` reads only identifier definitions: {outcome:?}");
            };
            let page = evidence.payload.as_ref().expect("exact page");
            assert_eq!(
                page.items
                    .iter()
                    .map(|item| (
                        item.occurrence.path.as_str(),
                        item.occurrence.span.start_byte,
                        item.matched_literal.as_str(),
                    ))
                    .collect::<Vec<_>>(),
                vec![("src/lib.rs", 0, "shared_probe_target")],
                "`{literal}` must return the definition once: {page:?}"
            );
            assert_eq!(page.total, Some(1), "`{literal}`: {page:?}");
        }
    }

    #[tokio::test]
    async fn exact_identifier_read_returns_each_definition_once() {
        let outcome = exact_occurrences(
            &[(
                "src/lib.rs",
                "pub fn shared_probe_target() {}\n\
                 pub fn local_caller() { shared_probe_target(); }\n",
            )],
            "shared_probe_target",
            None,
        )
        .await;
        let RetrievalPortOutcome::Partial(evidence) = &outcome else {
            panic!("a bare identifier reads only definitions: {outcome:?}");
        };
        let page = evidence.payload.as_ref().expect("exact page");
        assert_eq!(
            page.items
                .iter()
                .map(|item| (
                    item.occurrence.path.as_str(),
                    item.occurrence.span.start_byte,
                    item.matched_literal.as_str(),
                ))
                .collect::<Vec<_>>(),
            vec![("src/lib.rs", 0, "shared_probe_target")],
            "the definition must answer once: {page:?}"
        );
        assert_eq!(page.total, Some(1), "{page:?}");
    }

    #[tokio::test]
    async fn exact_reads_answer_each_nested_occurrence_once() {
        let source = "pub struct Probe;\n\
                      impl Probe {\n    \
                          pub fn probe_method(&self) {\n        \
                              run(\"--probe-member-flag\");\n    \
                          }\n\
                      }\n\
                      \n\
                      pub fn multi_line_target(\n    value: u32,\n) -> u32 {\n    value\n}\n";
        let start_of = |needle: &str| source.find(needle).expect("fixture needle") as u64;
        for (literal, owner_start) in [
            ("probe_method", start_of("pub fn probe_method")),
            ("--probe-member-flag", start_of("pub fn probe_method")),
            ("multi_line_target", start_of("pub fn multi_line_target")),
        ] {
            let outcome = exact_occurrences(&[("src/lib.rs", source)], literal, None).await;
            let (RetrievalPortOutcome::Completed(evidence)
            | RetrievalPortOutcome::Partial(evidence)) = &outcome
            else {
                panic!("`{literal}` must answer: {outcome:?}");
            };
            let page = evidence.payload.as_ref().expect("exact page");
            assert_eq!(
                page.items
                    .iter()
                    .map(|item| item.occurrence.span.start_byte)
                    .collect::<Vec<_>>(),
                vec![owner_start],
                "`{literal}` must answer from its owning chunk once: {page:?}"
            );
            assert_eq!(page.total, Some(1), "`{literal}`: {page:?}");
        }
    }

    #[tokio::test]
    async fn prefixed_flag_exact_read_is_complete() {
        let outcome = exact_occurrences(
            &[(
                "src/lib.rs",
                "pub fn runner() { run(\"--probe-prefix-flag\"); }\n",
            )],
            "flag:--probe-prefix-flag",
            None,
        )
        .await;
        let RetrievalPortOutcome::Completed(evidence) = &outcome else {
            panic!("a typed flag read is the whole answer: {outcome:?}");
        };
        let page = evidence.payload.as_ref().expect("exact page");
        assert_eq!(
            page.items
                .iter()
                .map(|item| item.matched_literal.as_str())
                .collect::<Vec<_>>(),
            vec!["--probe-prefix-flag"],
            "{page:?}"
        );
    }

    #[tokio::test]
    async fn exact_path_scope_counts_only_in_scope_matches() {
        let outcome = exact_occurrences(
            &[
                (
                    "a/lib.rs",
                    "pub fn a_runner() { run(\"--probe-scope-flag\"); }\n",
                ),
                (
                    "b/lib.rs",
                    "pub fn b_runner() { run(\"--probe-scope-flag\"); }\n",
                ),
            ],
            "--probe-scope-flag",
            Some("b"),
        )
        .await;
        let RetrievalPortOutcome::Completed(evidence) = &outcome else {
            panic!("an in-scope flag match is the whole scoped answer: {outcome:?}");
        };
        let page = evidence.payload.as_ref().expect("exact page");
        assert!(!page.items.is_empty(), "{page:?}");
        assert!(
            page.items
                .iter()
                .all(|item| item.occurrence.path == "b/lib.rs"),
            "{page:?}"
        );
        let in_scope = page.items.len() as u64;
        assert_eq!(page.total, Some(in_scope));
        assert_eq!(evidence.coverage.eligible, Some(in_scope));
        assert!(evidence.omissions.is_empty(), "{:?}", evidence.omissions);
    }

    #[tokio::test]
    async fn exact_path_scope_finds_matches_ranked_past_the_lane_cap() {
        let mut files = (0..64)
            .map(|index| {
                (
                    format!("a/m{index}.rs"),
                    format!("pub fn a_runner_{index}() {{ run(\"--probe-scope-flag\"); }}\n"),
                )
            })
            .collect::<Vec<_>>();
        files.push((
            "b/lib.rs".to_owned(),
            "pub fn b_runner() { run(\"--probe-scope-flag\"); }\n".to_owned(),
        ));
        let files = files
            .iter()
            .map(|(path, text)| (path.as_str(), text.as_str()))
            .collect::<Vec<_>>();
        let outcome = exact_occurrences(&files, "--probe-scope-flag", Some("b")).await;
        let RetrievalPortOutcome::Completed(evidence) = &outcome else {
            panic!("out-of-scope matches must not crowd out the scoped answer: {outcome:?}");
        };
        let page = evidence.payload.as_ref().expect("exact page");
        assert!(!page.items.is_empty(), "{page:?}");
        assert!(
            page.items
                .iter()
                .all(|item| item.occurrence.path == "b/lib.rs"),
            "{page:?}"
        );
        assert_eq!(page.total, Some(page.items.len() as u64));
    }

    #[tokio::test]
    async fn phrase_path_scope_finds_matches_ranked_past_the_lane_cap() {
        let mut files = (0..64)
            .map(|index| {
                (
                    format!("a/m{index}.rs"),
                    format!(
                        "pub fn a_runner_{index}() {{ scoped_probe_phrase(); scoped_probe_phrase(); }}\n"
                    ),
                )
            })
            .collect::<Vec<_>>();
        files.push((
            "b/lib.rs".to_owned(),
            "pub fn b_runner() { scoped_probe_phrase(); }\n".to_owned(),
        ));
        let files = files
            .iter()
            .map(|(path, text)| (path.as_str(), text.as_str()))
            .collect::<Vec<_>>();
        let fixture = GitFixture::new(&files);
        let store = tempfile::tempdir().expect("isolated store");
        let (registry, scope) = mounted_core_query_worktree(&fixture, &store).await;
        let latest = wait_for_queryable_text_generation(&registry, fixture.path()).await;
        let generation = latest.metadata().manifest().generation_id.clone();
        let operation =
            callable_code_operation(CallableCodeOperationKind::PhraseSearch).expect("operation");
        let context = application_context(&operation, scope.repository_id, scope.worktree_id);
        let query = tracedecay_domain::EphemeralSanitizedQueryViewV1::sanitize(
            "scoped_probe_phrase",
            callable_query_sanitizer_revision(),
            callable_query_normalization_revision(),
        )
        .expect("query");
        let request = PhraseSearchRequest::new(
            query,
            vec!["scoped_probe_phrase".to_owned()],
            Vec::new(),
            0,
            CodeQueryScope::new(generation, Some("b".to_owned())).expect("phrase scope"),
            query_meta(),
        )
        .expect("phrase request");
        let outcome = registry
            .phrase_search(
                RetrievalPortContext {
                    request: &context,
                    operation: &operation,
                },
                &request,
            )
            .await;
        registry.shutdown().await;
        let RetrievalPortOutcome::Completed(evidence) = &outcome else {
            panic!("out-of-scope matches must not crowd out the scoped answer: {outcome:?}");
        };
        let page = evidence.payload.as_ref().expect("phrase page");
        assert!(!page.items.is_empty(), "{page:?}");
        assert!(
            page.items
                .iter()
                .all(|item| item.occurrence.path == "b/lib.rs"),
            "{page:?}"
        );
    }

    #[test]
    fn generation_resolution_wait_reserves_outer_settlement_margin() {
        assert_eq!(
            generation_resolution_wait_from_remaining(Duration::ZERO),
            Duration::ZERO
        );
        assert_eq!(
            generation_resolution_wait_from_remaining(Duration::from_millis(999)),
            Duration::ZERO
        );
        assert_eq!(
            generation_resolution_wait_from_remaining(Duration::from_secs(11)),
            Duration::from_secs(10)
        );
        assert_eq!(
            generation_resolution_wait_from_remaining(Duration::from_secs(90)),
            MAX_GENERATION_RESOLUTION_WAIT
        );
    }

    #[test]
    fn callable_rewarm_admission_reserves_response_settlement() {
        assert_eq!(
            callable_rewarm_admission_budget(Duration::from_secs(9)),
            Some(Duration::from_millis(4_500)),
            "a blocked zero-budget probe cannot occupy all of dispatch time"
        );
        assert_eq!(
            callable_rewarm_admission_budget(Duration::from_nanos(1)),
            None,
            "a one-nanosecond deadline cannot admit a background probe"
        );
    }

    #[test]
    fn slow_callable_rewarm_reserves_time_for_seed_and_catalog_reads() {
        let available = generation_resolution_wait_from_remaining(Duration::from_secs(10));
        assert_eq!(available, Duration::from_secs(9));
        assert_eq!(
            crate::project_reads::rewarm_wait_budget(available, Duration::from_secs(17)),
            None,
            "a measured 17-second warm must not occupy a 10-second MCP dispatch"
        );
        assert_eq!(
            crate::project_reads::rewarm_wait_budget(available, Duration::from_secs(2)),
            Some(Duration::from_millis(4_500)),
            "a short warm retains a bounded wait and leaves response time"
        );
    }

    #[test]
    fn rejected_exact_generation_errors_keep_their_typed_refusal_contracts() {
        let generation = CodeGenerationId::new("generation.cursor-refusal").expect("generation");

        let stale = rejected_cursor::<CodeQueryPage<String>>(
            UtcMicros(1),
            generation.clone(),
            PreparedQueryErrorV1::Stale,
        );
        let RetrievalPortOutcome::Failed(stale_evidence) = stale else {
            panic!("a stale cursor is a terminal failed evidence outcome: {stale:?}");
        };
        assert_eq!(
            stale_evidence.omissions[0].reason,
            OmissionReason::CursorExpired
        );

        let foreign = rejected_cursor::<CodeQueryPage<String>>(
            UtcMicros(1),
            generation.clone(),
            PreparedQueryErrorV1::Foreign,
        );
        let RetrievalPortOutcome::Failed(foreign_evidence) = foreign else {
            panic!("a foreign cursor is a terminal failed evidence outcome: {foreign:?}");
        };
        assert_eq!(
            foreign_evidence.omissions[0].reason,
            OmissionReason::CursorForeign
        );

        let not_held = rejected_cursor::<CodeQueryPage<String>>(
            UtcMicros(1),
            generation.clone(),
            PreparedQueryErrorV1::GenerationNotHeld,
        );
        let RetrievalPortOutcome::Refused(_, problem) = not_held else {
            panic!("an unheld pin is a typed refusal: {not_held:?}");
        };
        assert!(
            matches!(
                problem.as_ref(),
                ApplicationProblem::NotFoundOrNotAuthorized { .. }
            ),
            "generation-not-held must stay not-found/not-authorized: {problem:?}"
        );

        let invalid = rejected_cursor::<CodeQueryPage<String>>(
            UtcMicros(1),
            generation,
            PreparedQueryErrorV1::Invalid,
        );
        let RetrievalPortOutcome::Refused(_, problem) = invalid else {
            panic!("an invalid cursor is a typed refusal: {invalid:?}");
        };
        assert_eq!(
            problem
                .diagnostic()
                .map(|diagnostic| diagnostic.code.as_str()),
            Some("cursor.invalid")
        );
    }

    #[test]
    fn rejected_unpinned_query_does_not_claim_the_request_sentinel_as_source() {
        let outcome = rejected_cursor::<CodeQueryPage<String>>(
            UtcMicros(1),
            unpinned_latest_generation(),
            PreparedQueryErrorV1::Unavailable,
        );
        let RetrievalPortOutcome::Unavailable(evidence) = outcome else {
            panic!("a rejected unpinned query must remain unavailable");
        };
        assert_eq!(evidence.temporal.source_generation, None);
        assert_eq!(evidence.omissions[0].reason, OmissionReason::Unavailable);
    }

    #[tokio::test]
    async fn generation_resolution_inner_timeout_precedes_outer_dispatch_expiry() {
        let remaining = GENERATION_RESOLUTION_SETTLEMENT_MARGIN + Duration::from_millis(50);
        let outer_horizon = std::time::Instant::now() + remaining;
        let inner = generation_resolution_wait_from_remaining(remaining);
        let settled = native_runtime::timeout_at(outer_horizon, async move {
            native_runtime::timeout(inner, std::future::pending::<()>()).await
        })
        .await;

        assert!(
            matches!(settled, Ok(Err(native_runtime::TimeoutError::Elapsed))),
            "the inner typed timeout must settle before the outer dispatch horizon"
        );
    }

    #[test]
    fn generation_resolution_settlement_maps_to_one_result() {
        use code_search::CodeIndexSearchUnavailableReasonV1 as Reason;

        let cases = [
            (
                "serving hit",
                GenerationResolutionSettlementV1::Completed(Ok(Some("serving"))),
                Ok(Some("serving")),
            ),
            (
                "durable ready",
                GenerationResolutionSettlementV1::Completed(Ok(Some("durable"))),
                Ok(Some("durable")),
            ),
            (
                "unavailable",
                GenerationResolutionSettlementV1::Completed(Ok(None)),
                Ok(None),
            ),
            (
                "generation error",
                GenerationResolutionSettlementV1::Completed(Err(Reason::GenerationUnavailable)),
                Err(Reason::GenerationUnavailable),
            ),
            (
                "cancellation",
                GenerationResolutionSettlementV1::Terminated(Reason::Cancelled),
                Err(Reason::Cancelled),
            ),
            (
                "join error",
                GenerationResolutionSettlementV1::JoinFailed,
                Err(Reason::Internal),
            ),
        ];

        for (label, settlement, expected_result) in cases {
            assert_eq!(
                finish_generation_resolution(settlement),
                expected_result,
                "{label}"
            );
        }
    }

    fn page(items: Vec<&str>, total: u64) -> CodeQueryPage<String> {
        CodeQueryPage::new(
            CodeGenerationId::new("generation.callable-page").expect("generation"),
            items.into_iter().map(str::to_owned).collect(),
            Some(total),
            None,
            None,
        )
        .expect("page")
    }

    #[test]
    fn bounded_result_preserves_capped_lane_as_partial() {
        let outcome = bounded_result(
            page(vec!["one"], 3),
            tracedecay_domain::RetrieverCoverage {
                examined: 3,
                eligible: 3,
                capped: 2,
                ..Default::default()
            },
            tracedecay_domain::UtcMicros(1),
            None,
            None,
        );
        let RetrievalPortOutcome::Partial(evidence) = outcome else {
            panic!("capped lane must remain partial");
        };
        assert_eq!(
            evidence.coverage.completeness,
            CoverageCompleteness::Partial
        );
        assert_eq!(evidence.omissions.len(), 1);
        assert_eq!(evidence.omissions[0].reason, OmissionReason::Budget);
        assert_eq!(evidence.omissions[0].count, 2);
    }

    #[test]
    fn bounded_result_treats_a_resumable_page_as_complete() {
        let mut page = page(vec!["one"], 3);
        page.next_cursor =
            Some(OpaqueCursor::new("opaque.resumable").expect("bounded opaque cursor"));
        let outcome = bounded_result(
            page,
            tracedecay_domain::RetrieverCoverage {
                examined: 3,
                eligible: 3,
                ..Default::default()
            },
            UtcMicros(1),
            None,
            None,
        );
        let RetrievalPortOutcome::Completed(evidence) = outcome else {
            panic!("a continuation is not a budget omission");
        };
        assert_eq!(evidence.omissions.len(), 0);
        assert_eq!(evidence.page.returned, 1);
        assert_eq!(evidence.page.total, Some(3));
        assert_eq!(evidence.page.expires_at, None);
    }

    #[test]
    fn code_query_path_prefix_is_segment_bounded() {
        let scoped = tracedecay_contracts::CodeQueryScope::new(
            CodeGenerationId::new("generation.callable-page").expect("generation"),
            Some("crates/app".to_owned()),
        )
        .expect("scope");
        assert!(path_is_in_code_query_scope("crates/app", &scoped));
        assert!(path_is_in_code_query_scope(
            "crates/app/src/lib.rs",
            &scoped
        ));
        assert!(!path_is_in_code_query_scope(
            "crates/application/src/lib.rs",
            &scoped
        ));
        let trailing_slash = tracedecay_contracts::CodeQueryScope::new(
            CodeGenerationId::new("generation.callable-page").expect("generation"),
            Some("crates/app/".to_owned()),
        )
        .expect("scope");
        assert!(path_is_in_code_query_scope(
            "crates/app/src/lib.rs",
            &trailing_slash
        ));
    }
}
