//! Typed read models for the structure-visualization graph surfaces.
//!
//! These routes preserve the distinction between a measured empty result, an
//! unavailable authority, and a failed read. The existing graph Explorer JSON
//! remains unchanged; new structure consumers receive `DashboardEnvelopeV1`.

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;

use super::graph_service::{GraphReadAdmissionOperation, admitted_graph};
use super::read_model::{
    DashboardCoverageV1, DashboardDomainStateV1, DashboardEnvelopeV1, DashboardFreshnessV1,
    DashboardVersionV1, scope_from_state,
};
use super::util::{JsonPath, JsonQuery, query_rows};
use super::{DashboardHttpRequestControlV1, DashboardState, RequestControl};
use crate::graph::health::{dependency_depth, dsm_clusters};
use crate::graph::{CodeGraphReadError, GraphQueryError};
use crate::project_graph::retained_route_is_live;
use tracedecay_code_index::graph_projection::{CodeGraphSemanticEdgeV1, CodeGraphSymbolSummaryV1};
use tracedecay_contracts::CallableCodeOperationKind;
use tracedecay_contracts::code_index_freshness::{
    CodeIndexFreshnessCoverageV1, CodeIndexWorktreeFreshnessV1,
};
use tracedecay_domain::{
    EdgeAuthorityV1, RelationEdgeKindV1, SnapshotFileDispositionV1, SourceSpan, SymbolOccurrenceId,
    validate_code_logical_path,
};
use tracedecay_global_db::{ProjectRegistryContext, registry_context_candidate_roots};
use tracedecay_graph_query::VerifiedGraphQuery;
use tracedecay_runtime_core::db::engine::params;
use tracedecay_runtime_core::native_runtime;
use tracedecay_session_memory::memory::entities::normalize_entity;
use tracedecay_tool_catalog::ApplicationSurfaceOperation;

const MAX_CALL_CHAIN_DEPTH: usize = 20;
const TEST_CALLER_DEPTH: usize = 3;
const FACT_MATCH_LIMIT: usize = 100;
const STRATA_MAX_FILES: usize = 50_000;
const STRATA_MAX_DEPENDENCY_EDGES: usize = 250_000;
const FILE_GRAPH_SYMBOL_LIMIT: usize = 32;
const FILE_GRAPH_CALL_LIMIT: usize = 16;
const FILE_GRAPH_UNRESOLVED_LIMIT: usize = 4;
const DIRECTORY_PAGE_LIMIT: usize = 100;

#[path = "graph_reachability.rs"]
mod reachability;
pub(super) use reachability::ReachabilityMeasurementV1;
use reachability::reachability;

#[cfg(test)]
#[path = "graph_structure_api_tests.rs"]
mod tests;

#[derive(Debug, Deserialize, JsonSchema)]
pub struct CallChainParamsV1 {
    #[serde(default)]
    from: String,
    #[serde(default)]
    to: String,
    max_depth: Option<usize>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(super) enum StructureReadV1<T> {
    Measured {
        measurement: T,
    },
    Unmeasured {
        reason: &'static str,
        detail: String,
    },
    Failed {
        code: &'static str,
        detail: String,
        retryable: bool,
    },
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct NodeRefV1 {
    id: String,
    name: String,
    qualified_name: String,
    kind: String,
    file_path: String,
    start_line: u32,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct IncomingCallEdgeV1 {
    source: String,
    target: String,
    kind: &'static str,
    line: Option<u32>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct CallChainStepV1 {
    node: NodeRefV1,
    incoming_edge: Option<IncomingCallEdgeV1>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct CallChainMeasurementV1 {
    from_node_id: String,
    to_node_id: String,
    max_depth: usize,
    directed: bool,
    edge_kind: &'static str,
    selection: &'static str,
    complete: bool,
    found: bool,
    hop_count: Option<usize>,
    steps: Vec<CallChainStepV1>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct StrataFileV1 {
    path: String,
    depth: usize,
    scc_size: usize,
    chain: Vec<String>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct StrataClusterV1 {
    order: usize,
    directory: String,
    file_count: usize,
    internal_edges: usize,
    outgoing_edges: usize,
    incoming_edges: usize,
    boundary_edges: usize,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct StrataScanV1 {
    cache_scope: &'static str,
    cache_state: &'static str,
    files_examined: usize,
    dependency_edges_examined: u64,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct StrataMeasurementV1 {
    graph_generation: String,
    granularity: &'static str,
    dependency_edge_kinds: [&'static str; 2],
    algorithm: &'static str,
    cluster_ordering: &'static str,
    max_depth: usize,
    ideal_depth: usize,
    files: Vec<StrataFileV1>,
    clusters: Vec<StrataClusterV1>,
    scan: StrataScanV1,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct VerifiedFileParamsV1 {
    path: String,
    #[serde(default)]
    include_source: bool,
}

#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct VerifiedFileSymbolV1 {
    occurrence_id: String,
    identity: String,
    qualified_name: String,
    kind: String,
    source_span: SourceSpan,
    start_line: u32,
    line_span: u32,
}

#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct VerifiedFileCallV1 {
    from_occurrence_id: String,
    to_occurrence_id: String,
    target_path: Option<String>,
    kind: &'static str,
    authority: EdgeAuthorityV1,
    evidence_span: SourceSpan,
}

#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct VerifiedFileMeasurementV1 {
    worktree_id: String,
    revision: String,
    graph_generation: String,
    path: String,
    file_occurrence_id: String,
    content_digest: String,
    source: Option<String>,
    symbols: Vec<VerifiedFileSymbolV1>,
    calls: Vec<VerifiedFileCallV1>,
    unresolved_calls: Vec<VerifiedFileUnresolvedCallV1>,
}

#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct VerifiedFileUnresolvedCallV1 {
    from_occurrence_id: String,
    evidence_span: SourceSpan,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct VerifiedDirectoryParamsV1 {
    #[serde(default)]
    directory: String,
    after: Option<String>,
    worktree_id: Option<String>,
    graph_generation: Option<String>,
}

#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct VerifiedDirectoryFileV1 {
    path: String,
    file_occurrence_id: Option<String>,
    content_digest: Option<String>,
    #[schemars(with = "String")]
    disposition: SnapshotFileDispositionV1,
}

#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct VerifiedDirectoryMeasurementV1 {
    directory: String,
    source_reference: Option<String>,
    worktree_id: String,
    revision: String,
    graph_generation: String,
    omitted_sources: u64,
    next_after: Option<String>,
    files: Vec<VerifiedDirectoryFileV1>,
}

/// One cached dependency-strata computation for a code-graph generation.
#[derive(Clone, Debug)]
pub(crate) struct CachedStrataV1 {
    graph_generation: String,
    max_depth: usize,
    ideal_depth: usize,
    files: Vec<StrataFileV1>,
    clusters: Vec<StrataClusterV1>,
    files_examined: usize,
    dependency_edges_examined: u64,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct FactArmCoverageV1 {
    completeness: &'static str,
    returned: usize,
    truncated: bool,
    limit: usize,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct FactMatchArmV1 {
    match_basis: &'static str,
    strength: &'static str,
    collision_warning: &'static str,
    coverage: FactArmCoverageV1,
    facts: Vec<Value>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct FactMatchesMeasurementV1 {
    node: NodeRefV1,
    name: String,
    normalized_name: String,
    granularity: &'static str,
    identity_semantics: &'static str,
    caption: &'static str,
    same_name_collision_possible: bool,
    entity_matches: Vec<Value>,
    payload_fts_matches: Vec<Value>,
    arms: Vec<FactMatchArmV1>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct CoveringTestV1 {
    id: String,
    name: String,
    file_path: String,
    start_line: u32,
    qualification: &'static str,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct TestMapMeasurementV1 {
    node: NodeRefV1,
    granularity: &'static str,
    algorithm: &'static str,
    caller_depth: usize,
    applicable: bool,
    reason: Option<&'static str>,
    tests: Vec<CoveringTestV1>,
    test_files: Vec<String>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub(super) struct NodeSessionsMeasurementV1 {
    node: NodeRefV1,
    linkage: super::loom_api::LoomFileSessionProjectionV1,
    available_granularities: Vec<&'static str>,
    symbol_granularity_available: bool,
    symbol_granularity_reason: &'static str,
}

pub(super) struct RegisteredDashboardRouteContractV1 {
    pub(super) method: &'static str,
    pub(super) path: &'static str,
    pub(super) response_schema_name: fn() -> Cow<'static, str>,
}

fn response_schema_name<T: JsonSchema>() -> Cow<'static, str> {
    T::schema_name()
}

macro_rules! contracted_graph_routes {
    ($($path:literal => $handler:ident => $response:ty),+ $(,)?) => {
        pub(super) fn contracted_routes() -> Router<DashboardState> {
            Router::new()$(.route($path, get($handler)))+
        }

        pub(super) fn registered_route_contracts(
        ) -> &'static [RegisteredDashboardRouteContractV1] {
            &[
                $(RegisteredDashboardRouteContractV1 {
                    method: "GET",
                    path: $path,
                    response_schema_name: response_schema_name::<$response>,
                },)+
            ]
        }
    };
}

contracted_graph_routes! {
    "/api/plugins/graph/call-chain"
        => call_chain
        => StructureReadV1<CallChainMeasurementV1>,
    "/api/plugins/graph/strata"
        => strata
        => StructureReadV1<StrataMeasurementV1>,
    "/api/plugins/graph/verified-file"
        => verified_file
        => StructureReadV1<VerifiedFileMeasurementV1>,
    "/api/plugins/graph/verified-directory"
        => verified_directory
        => StructureReadV1<VerifiedDirectoryMeasurementV1>,
    "/api/plugins/graph/node/{node_id}/facts"
        => node_facts
        => StructureReadV1<FactMatchesMeasurementV1>,
    "/api/plugins/graph/node/{node_id}/tests"
        => node_tests
        => StructureReadV1<TestMapMeasurementV1>,
    "/api/plugins/graph/node/{node_id}/sessions"
        => node_sessions
        => StructureReadV1<NodeSessionsMeasurementV1>,
    "/api/plugins/graph/reachability"
        => reachability
        => StructureReadV1<ReachabilityMeasurementV1>,
}

/// `GET /api/plugins/graph/call-chain`
async fn call_chain(
    State(state): State<DashboardState>,
    RequestControl(control): RequestControl,
    JsonQuery(params): JsonQuery<CallChainParamsV1>,
) -> Response {
    tracing::Instrument::instrument(
        async move {
            let from = params.from.trim();
            let to = params.to.trim();
            if from.is_empty() || to.is_empty() {
                return unmeasured_response::<CallChainMeasurementV1>(
                    &state,
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "both from and to node ids are required",
                );
            }
            let max_depth = params
                .max_depth
                .unwrap_or(MAX_CALL_CHAIN_DEPTH)
                .clamp(1, MAX_CALL_CHAIN_DEPTH);
            let graph = match admitted_structure_graph::<CallChainMeasurementV1>(
                &state,
                &control,
                CallableCodeOperationKind::Callees,
            )
            .await
            {
                Ok(graph) => graph,
                Err(response) => return *response,
            };
            let from_occurrence = match SymbolOccurrenceId::new(from.to_owned()) {
                Ok(occurrence) => occurrence,
                Err(error) => {
                    return unmeasured_response::<CallChainMeasurementV1>(
                        &state,
                        StatusCode::BAD_REQUEST,
                        "invalid_node_identity",
                        &error.to_string(),
                    );
                }
            };
            let to_occurrence = match SymbolOccurrenceId::new(to.to_owned()) {
                Ok(occurrence) => occurrence,
                Err(error) => {
                    return unmeasured_response::<CallChainMeasurementV1>(
                        &state,
                        StatusCode::BAD_REQUEST,
                        "invalid_node_identity",
                        &error.to_string(),
                    );
                }
            };
            let from_node = match symbol_summary(&graph, &from_occurrence) {
                Ok(Some(node)) => node,
                Ok(None) => {
                    return unmeasured_response::<CallChainMeasurementV1>(
                        &state,
                        StatusCode::NOT_FOUND,
                        "node_not_found",
                        &format!("source node not found: {from}"),
                    );
                }
                Err(error) => return graph_error_response::<CallChainMeasurementV1>(&state, error),
            };
            match symbol_summary(&graph, &to_occurrence) {
                Ok(Some(_)) => {}
                Ok(None) => {
                    return unmeasured_response::<CallChainMeasurementV1>(
                        &state,
                        StatusCode::NOT_FOUND,
                        "node_not_found",
                        &format!("target node not found: {to}"),
                    );
                }
                Err(error) => return graph_error_response::<CallChainMeasurementV1>(&state, error),
            }
            let path = match graph.shortest_path(
                &from_occurrence,
                &to_occurrence,
                &[RelationEdgeKindV1::Calls],
                max_depth as u32,
                STRATA_MAX_DEPENDENCY_EDGES,
            ) {
                Ok(path) => path,
                Err(error) => {
                    return graph_error_response::<CallChainMeasurementV1>(
                        &state,
                        super::graph_service::graph_query_read_error(error),
                    );
                }
            };
            let steps = match call_chain_steps(&state, &graph, from_node, path.path.as_deref()) {
                Ok(steps) => steps,
                Err(error) => return graph_error_response::<CallChainMeasurementV1>(&state, error),
            };
            let found = path.path.is_some();
            let hop_count = path.path.as_ref().map(Vec::len);
            measured_response(
                &state,
                CallChainMeasurementV1 {
                    from_node_id: from.to_string(),
                    to_node_id: to.to_string(),
                    max_depth,
                    directed: true,
                    edge_kind: "calls",
                    selection: "single_shortest_path",
                    complete: path.complete,
                    found,
                    hop_count,
                    steps,
                },
                2,
                "endpoint nodes",
                Some(graph.generation().as_str().to_owned()),
                graph.freshness(),
            )
        },
        tracing::trace_span!("dashboard_api.graph.call_chain"),
    )
    .await
}

/// `GET /api/plugins/graph/strata`
async fn strata(
    State(state): State<DashboardState>,
    RequestControl(control): RequestControl,
) -> Response {
    tracing::Instrument::instrument(
        async move {
            let graph = match admitted_structure_graph::<StrataMeasurementV1>(
                &state,
                &control,
                CallableCodeOperationKind::Facets,
            )
            .await
            {
                Ok(graph) => graph,
                Err(response) => return *response,
            };
            let graph_generation = graph.generation().as_str().to_owned();
            let (snapshot, cache_state) = match state
                .derived_snapshots
                .strata
                .get_or_compute(graph_generation.clone(), || async {
                    let match_result = {
                        let _span = tracing::trace_span!("dashboard_api.graph.strata_dependencies")
                            .entered();
                        graph.file_dependencies()
                    };
                    let dependencies = match match_result {
                        Ok(dependencies) => dependencies,
                        Err(error) => {
                            return Err(graph_query_error_response::<StrataMeasurementV1>(
                                &state, error,
                            ));
                        }
                    };
                    let observed_generation = graph_generation.clone();
                    let computed_generation = graph_generation.clone();
                    let snapshot = native_runtime::spawn_blocking(move || {
                        let _span =
                            tracing::trace_span!("dashboard_api.graph.strata_compute").entered();
                        {
                            let adjacency = dependencies.adjacency.as_ref();
                            let depth = dependency_depth(adjacency, adjacency.len());
                            let mut files = Vec::with_capacity(adjacency.len());
                            for chain in &depth.chains {
                                for path in &chain.scc_files {
                                    files.push(StrataFileV1 {
                                        path: path.clone(),
                                        depth: chain.depth,
                                        scc_size: chain.scc_files.len(),
                                        chain: chain.chain.clone(),
                                    });
                                }
                            }
                            files.sort_by(|left, right| {
                                right
                                    .depth
                                    .cmp(&left.depth)
                                    .then_with(|| left.path.cmp(&right.path))
                            });
                            let clusters = dsm_clusters(adjacency)
                                .into_iter()
                                .enumerate()
                                .map(|(index, cluster)| {
                                    let boundary_edges = cluster.boundary_edges();
                                    StrataClusterV1 {
                                        order: index,
                                        directory: cluster.directory,
                                        file_count: cluster.file_count,
                                        internal_edges: cluster.internal_edges,
                                        outgoing_edges: cluster.outgoing_edges,
                                        incoming_edges: cluster.incoming_edges,
                                        boundary_edges,
                                    }
                                })
                                .collect();
                            Arc::new(CachedStrataV1 {
                                graph_generation: computed_generation,
                                max_depth: depth.max_depth,
                                ideal_depth: depth.ideal_depth,
                                files,
                                clusters,
                                files_examined: adjacency.len(),
                                dependency_edges_examined: dependencies.dependency_edges,
                            })
                        }
                    })
                    .await
                    .map_err(|error| {
                        failed_response::<StrataMeasurementV1>(
                            &state,
                            "strata_compute_task_failed",
                            error.to_string(),
                            true,
                        )
                    })?;
                    Ok((observed_generation, snapshot))
                })
                .await
            {
                Ok(cached) => cached,
                Err(response) => return response,
            };

            measured_response(
                &state,
                StrataMeasurementV1 {
                    graph_generation: snapshot.graph_generation.clone(),
                    granularity: "file",
                    dependency_edge_kinds: ["calls", "uses"],
                    algorithm: "tarjan_scc_then_longest_path",
                    cluster_ordering: "dsm_boundary_edges_desc_then_file_count_desc",
                    max_depth: snapshot.max_depth,
                    ideal_depth: snapshot.ideal_depth,
                    files: snapshot.files.clone(),
                    clusters: snapshot.clusters.clone(),
                    scan: StrataScanV1 {
                        cache_scope: "graph_generation",
                        cache_state: cache_state.as_str(),
                        files_examined: snapshot.files_examined,
                        dependency_edges_examined: snapshot.dependency_edges_examined,
                    },
                },
                snapshot.files_examined as u64,
                "files",
                Some(snapshot.graph_generation.clone()),
                graph.freshness(),
            )
        },
        tracing::trace_span!("dashboard_api.graph.strata"),
    )
    .await
}

async fn verified_file(
    State(state): State<DashboardState>,
    RequestControl(control): RequestControl,
    JsonQuery(params): JsonQuery<VerifiedFileParamsV1>,
) -> Response {
    match read_verified_file(&state, &control, &params.path, params.include_source).await {
        Ok(envelope) => Json(envelope).into_response(),
        Err(error) => graph_error_response::<VerifiedFileMeasurementV1>(&state, error),
    }
}

async fn verified_directory(
    State(state): State<DashboardState>,
    RequestControl(control): RequestControl,
    JsonQuery(params): JsonQuery<VerifiedDirectoryParamsV1>,
) -> Response {
    match read_verified_directory(&state, &control, params).await {
        Ok(envelope) => Json(envelope).into_response(),
        Err(error) => graph_error_response::<VerifiedDirectoryMeasurementV1>(&state, error),
    }
}

async fn read_verified_directory(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
    params: VerifiedDirectoryParamsV1,
) -> Result<DashboardEnvelopeV1<StructureReadV1<VerifiedDirectoryMeasurementV1>>, CodeGraphReadError>
{
    let prefix = if params.directory.is_empty() {
        String::new()
    } else {
        validate_code_logical_path(&params.directory).map_err(|error| {
            CodeGraphReadError::InvalidRequest {
                detail: error.to_string(),
            }
        })?;
        format!("{}/", params.directory)
    };
    if let Some(after) = params.after.as_deref()
        && (validate_code_logical_path(after).is_err()
            || !after.starts_with(&prefix)
            || params.worktree_id.is_none()
            || params.graph_generation.is_none())
    {
        return Err(CodeGraphReadError::InvalidRequest {
            detail:
                "the directory cursor must name a path in its worktree, directory and generation"
                    .to_owned(),
        });
    }
    let graph = admitted_graph(state, control, CallableCodeOperationKind::Facets).await?;
    let registry = verified_checkout_registry_context(state).await?;
    let identity = verified_checkout_generation(state, &graph).await?;
    let generation = graph.generation().as_str();
    if params
        .worktree_id
        .as_deref()
        .is_some_and(|id| id != identity.worktree_id)
        || params
            .graph_generation
            .as_deref()
            .is_some_and(|id| id != generation)
    {
        return Err(CodeGraphReadError::Stale {
            detail: "the directory cursor is for a different checkout generation".to_owned(),
        });
    }
    let mut rows = graph
        .files_under_directory(&prefix, params.after.as_deref(), DIRECTORY_PAGE_LIMIT + 1)
        .map_err(super::graph_service::graph_query_read_error)?;
    let has_more = rows.len() > DIRECTORY_PAGE_LIMIT;
    rows.truncate(DIRECTORY_PAGE_LIMIT);
    let next_after = rows
        .last()
        .filter(|_| has_more)
        .map(|row| row.logical_path.clone());
    let files = rows
        .into_iter()
        .map(|file| {
            let present = file.disposition == SnapshotFileDispositionV1::Present;
            VerifiedDirectoryFileV1 {
                path: file.logical_path,
                file_occurrence_id: present.then(|| file.file_occurrence_id.as_str().to_owned()),
                content_digest: present.then(|| file.content_digest.as_str().to_owned()),
                disposition: file.disposition,
            }
        })
        .collect::<Vec<_>>();
    confirm_verified_checkout(state, control, &graph, &registry, &identity).await?;

    let (domain_state, coverage) = if has_more {
        let mut coverage = DashboardCoverageV1::unknown();
        coverage.completeness = super::read_model::DashboardCoverageCompletenessV1::Partial;
        coverage
            .omission_reasons
            .push("directory_has_more".to_owned());
        (DashboardDomainStateV1::Partial, coverage)
    } else {
        (
            DashboardDomainStateV1::Ready,
            DashboardCoverageV1::complete(files.len() as u64, "remaining_files"),
        )
    };
    Ok(DashboardEnvelopeV1::new(
        scope_from_state(state),
        domain_state,
        coverage,
        super::graph_service::graph_envelope_freshness(graph.freshness()),
        StructureReadV1::Measured {
            measurement: VerifiedDirectoryMeasurementV1 {
                directory: params.directory,
                source_reference: identity.source_reference,
                worktree_id: identity.worktree_id,
                revision: identity.revision,
                graph_generation: generation.to_owned(),
                omitted_sources: identity.omitted_sources,
                next_after,
                files,
            },
        },
    )
    .with_version(DashboardVersionV1 {
        entity_version: None,
        graph_version: Some(generation.to_owned()),
    }))
}

async fn read_verified_file(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
    path: &str,
    include_source: bool,
) -> Result<DashboardEnvelopeV1<StructureReadV1<VerifiedFileMeasurementV1>>, CodeGraphReadError> {
    validate_code_logical_path(path).map_err(|error| CodeGraphReadError::InvalidRequest {
        detail: error.to_string(),
    })?;
    let graph = admitted_graph(state, control, CallableCodeOperationKind::Callees).await?;
    let registry = verified_checkout_registry_context(state).await?;
    let identity = verified_checkout_generation(state, &graph).await?;
    let file = graph
        .file_by_logical_path(path)
        .map_err(super::graph_service::graph_query_read_error)?
        .ok_or_else(|| CodeGraphReadError::Refused {
            detail: "the requested file has no row in the verified generation".to_owned(),
        })?;
    if file.disposition != SnapshotFileDispositionV1::Present {
        return Err(CodeGraphReadError::Refused {
            detail: format!(
                "the requested source file is unavailable: {:?}",
                file.disposition
            ),
        });
    }
    let source_query =
        admitted_graph(state, control, CallableCodeOperationKind::SourceMetadata).await?;
    if source_query.generation() != graph.generation()
        || source_query.freshness().is_stale()
        || !source_query
            .request_context()
            .scope()
            .identifies_same_checkout(graph.request_context().scope())
    {
        return Err(CodeGraphReadError::Stale {
            detail: "source and relationships do not share a current checkout generation"
                .to_owned(),
        });
    }
    let source = source_query
        .sanitized_file(path)
        .await
        .map_err(super::graph_service::graph_query_read_error)?;
    let summaries = graph
        .symbols_in_logical_file(path, FILE_GRAPH_SYMBOL_LIMIT + 1)
        .map_err(super::graph_service::graph_query_read_error)?;
    let mut limitations = Vec::new();
    if summaries.len() > FILE_GRAPH_SYMBOL_LIMIT {
        limitations.push("file_symbol_limit".to_owned());
    }
    let mut symbols = Vec::new();
    let mut calls = Vec::new();
    let mut unresolved_calls = Vec::new();
    let mut call_limit = false;
    let mut omitted_call_edges = false;
    let mut unresolved_limit = false;
    for summary in summaries.into_iter().take(FILE_GRAPH_SYMBOL_LIMIT) {
        let metadata = summary.metadata.as_ref().ok_or_else(|| {
            graph_reset_required("verified file symbol is missing lineage metadata")
        })?;
        let binding = summary
            .binding
            .as_ref()
            .filter(|binding| {
                binding.file == file.file_occurrence_id
                    && binding.logical_path.as_deref() == Some(path)
            })
            .ok_or_else(|| {
                graph_reset_required("verified symbol belongs to another file occurrence")
            })?;
        let source_span = binding.source_span.ok_or_else(|| {
            graph_reset_required("verified file symbol is missing its source span")
        })?;
        if source_span.start_byte > source_span.end_byte
            || source_span.end_byte > source.len() as u64
        {
            return Err(graph_reset_required(
                "verified symbol span exceeds the sealed source",
            ));
        }
        symbols.push(VerifiedFileSymbolV1 {
            occurrence_id: summary.occurrence.as_str().to_owned(),
            identity: metadata.identity.as_str().to_owned(),
            qualified_name: metadata.qualified_name.clone(),
            kind: metadata.kind.clone(),
            source_span,
            start_line: metadata.start_line,
            line_span: metadata.line_span,
        });
        let outgoing = graph
            .callees_truncated(
                std::slice::from_ref(&summary.occurrence),
                &[RelationEdgeKindV1::Calls],
                FILE_GRAPH_CALL_LIMIT + 1,
            )
            .map_err(super::graph_service::graph_query_read_error)?;
        for edges in outgoing {
            call_limit |= edges.len() > FILE_GRAPH_CALL_LIMIT;
            for edge in edges.into_iter().take(FILE_GRAPH_CALL_LIMIT) {
                match verified_file_call(edge) {
                    Some(call) => calls.push(call),
                    None => omitted_call_edges = true,
                }
            }
        }
        if let Some(unresolved) = graph
            .unresolved_call_sites(&summary.occurrence, FILE_GRAPH_UNRESOLVED_LIMIT)
            .map_err(super::graph_service::graph_query_read_error)?
        {
            unresolved_limit |= unresolved.has_more;
            unresolved_calls.extend(unresolved.references.into_iter().map(|reference| {
                VerifiedFileUnresolvedCallV1 {
                    from_occurrence_id: reference.from_occurrence.as_str().to_owned(),
                    evidence_span: reference.evidence_span,
                }
            }));
        }
    }
    if call_limit {
        limitations.push("outgoing_call_limit".to_owned());
    }
    if omitted_call_edges {
        limitations.push("nonstatic_call_evidence_excluded".to_owned());
    }
    if unresolved_limit || !unresolved_calls.is_empty() {
        limitations.push("unresolved_calls".to_owned());
    }
    confirm_verified_checkout(state, control, &graph, &registry, &identity).await?;
    let (domain_state, coverage) = if limitations.is_empty() {
        (
            DashboardDomainStateV1::Ready,
            DashboardCoverageV1::complete(1, "file"),
        )
    } else {
        (
            DashboardDomainStateV1::Partial,
            DashboardCoverageV1::partial(1, 0, "file", limitations),
        )
    };
    let graph_generation = graph.generation().as_str().to_owned();
    Ok(DashboardEnvelopeV1::new(
        scope_from_state(state),
        domain_state,
        coverage,
        super::graph_service::graph_envelope_freshness(graph.freshness()),
        StructureReadV1::Measured {
            measurement: VerifiedFileMeasurementV1 {
                worktree_id: identity.worktree_id,
                revision: identity.revision,
                graph_generation: graph_generation.clone(),
                path: path.to_owned(),
                file_occurrence_id: file.file_occurrence_id.as_str().to_owned(),
                content_digest: file.content_digest.as_str().to_owned(),
                source: include_source.then_some(source),
                symbols,
                calls,
                unresolved_calls,
            },
        },
    )
    .with_version(DashboardVersionV1 {
        entity_version: None,
        graph_version: Some(graph_generation),
    }))
}

fn verified_file_call(call: CodeGraphSemanticEdgeV1) -> Option<VerifiedFileCallV1> {
    let edge = call.edge;
    match edge.authority {
        EdgeAuthorityV1::SyntaxExact
        | EdgeAuthorityV1::NameResolved
        | EdgeAuthorityV1::CompilerOrLspResolved => Some(VerifiedFileCallV1 {
            from_occurrence_id: edge.from_occurrence.as_str().to_owned(),
            to_occurrence_id: edge.to_occurrence.as_str().to_owned(),
            target_path: call
                .neighbor
                .binding
                .and_then(|binding| binding.logical_path),
            kind: edge.kind.as_str(),
            authority: edge.authority,
            evidence_span: edge.evidence_span,
        }),
        _ => None,
    }
}

async fn verified_checkout_registry_context(
    state: &DashboardState,
) -> Result<ProjectRegistryContext, CodeGraphReadError> {
    if state.project_route_live.is_none() {
        return Err(CodeGraphReadError::MissingRegistry);
    }
    if !retained_route_is_live(state.project_route_live.as_ref()) {
        return Err(CodeGraphReadError::Denied);
    }
    let registry = state
        .savings_db
        .as_ref()
        .ok_or(CodeGraphReadError::MissingRegistry)?;
    let project_id = state
        .project_id
        .as_deref()
        .ok_or(CodeGraphReadError::Denied)?;
    registry
        .project_registry_context_by_id(project_id)
        .await
        .map_err(|error| CodeGraphReadError::Unavailable {
            detail: error.to_string(),
        })?
        .filter(|context| registry_context_candidate_roots(context).contains(&state.project_root))
        .ok_or(CodeGraphReadError::Denied)
}

async fn confirm_verified_checkout(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
    graph: &VerifiedGraphQuery,
    registry: &ProjectRegistryContext,
    identity: &VerifiedCheckout,
) -> Result<(), CodeGraphReadError> {
    if &verified_checkout_generation(state, graph).await? != identity {
        return Err(CodeGraphReadError::Stale {
            detail: "the graph worktree or revision changed during the read".to_owned(),
        });
    }
    if &verified_checkout_registry_context(state).await? != registry {
        return Err(CodeGraphReadError::Denied);
    }
    if control.cancellation().is_cancelled() {
        return Err(CodeGraphReadError::Cancelled);
    }
    if control
        .deadline()
        .is_elapsed_at(tracedecay_contracts::now_micros())
    {
        return Err(CodeGraphReadError::TimedOut);
    }
    if !retained_route_is_live(state.project_route_live.as_ref()) {
        return Err(CodeGraphReadError::Denied);
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
struct VerifiedCheckout {
    omitted_sources: u64,
    worktree_id: String,
    revision: String,
    source_reference: Option<String>,
}

async fn verified_checkout_generation(
    state: &DashboardState,
    graph: &VerifiedGraphQuery,
) -> Result<VerifiedCheckout, CodeGraphReadError> {
    let stale = || CodeGraphReadError::Stale {
        detail: "the graph generation is not current for this checkout".to_owned(),
    };
    if graph.freshness().is_stale() {
        return Err(stale());
    }
    let reader = state
        .code_index_freshness_reader
        .as_ref()
        .ok_or(CodeGraphReadError::MissingRegistry)?;
    let observation = reader(state.project_root.clone())
        .await
        .map_err(|_| CodeGraphReadError::Unavailable {
            detail: "the checkout code-index freshness read failed".to_owned(),
        })?
        .ok_or(CodeGraphReadError::MissingRegistry)?;
    let scope = graph.request_context().scope();
    if state.project_id.as_deref() != Some(scope.project_id.as_str()) {
        return Err(CodeGraphReadError::Denied);
    }
    if !matches_file_generation(
        &state.project_root,
        scope,
        graph.generation().as_str(),
        &observation,
    ) {
        return Err(stale());
    }
    Ok(VerifiedCheckout {
        omitted_sources: observation.omitted_sources.map_or(0, |files| files.count),
        worktree_id: observation.worktree_id.ok_or_else(stale)?,
        revision: observation.source_revision.ok_or_else(stale)?,
        source_reference: observation.source_reference,
    })
}

fn matches_file_generation(
    root: &Path,
    scope: &tracedecay_contracts::ResolvedScope,
    generation: &str,
    observation: &CodeIndexWorktreeFreshnessV1,
) -> bool {
    observation.is_authoritative()
        && (observation.coverage != CodeIndexFreshnessCoverageV1::PartialOmittedSources
            || observation
                .omitted_sources
                .as_ref()
                .is_some_and(|files| files.count > 0))
        && Path::new(&observation.worktree_root) == root
        && observation.repository_id.as_deref() == Some(scope.repository_id.as_str())
        && observation.worktree_id.as_deref() == Some(scope.worktree_id.as_str())
        && observation.latest_generation_id.as_deref() == Some(generation)
}

/// `GET /api/plugins/graph/node/{node_id}/facts`
async fn node_facts(
    State(state): State<DashboardState>,
    RequestControl(control): RequestControl,
    JsonPath(node_id): JsonPath<String>,
) -> Response {
    tracing::Instrument::instrument(
        async move {
            let graph = match admitted_structure_graph::<FactMatchesMeasurementV1>(
                &state,
                &control,
                CallableCodeOperationKind::ExactOccurrence,
            )
            .await
            {
                Ok(graph) => graph,
                Err(response) => return *response,
            };
            let occurrence = match parse_occurrence::<FactMatchesMeasurementV1>(&state, &node_id) {
                Ok(occurrence) => occurrence,
                Err(response) => return *response,
            };
            let symbol = match symbol_summary(&graph, &occurrence) {
                Ok(Some(node)) => node,
                Ok(None) => {
                    return unmeasured_response::<FactMatchesMeasurementV1>(
                        &state,
                        StatusCode::NOT_FOUND,
                        "node_not_found",
                        &format!("node not found: {node_id}"),
                    );
                }
                Err(error) => {
                    return graph_error_response::<FactMatchesMeasurementV1>(&state, error);
                }
            };
            let node = match node_ref(&state, &symbol) {
                Ok(node) => node,
                Err(error) => {
                    return graph_error_response::<FactMatchesMeasurementV1>(&state, error);
                }
            };
            let normalized_name = normalize_entity(&node.name).to_ascii_lowercase();
            let row_limit = i64::try_from(FACT_MATCH_LIMIT + 1).unwrap_or(i64::MAX);
            let connection = state.mem_db.read_connection();
            let fts_query = format!("\"{}\"", node.name.replace('"', "\"\""));
            let fts_sql = "
        SELECT current.fact_id, payload.content, current.trust_score,
               current.updated_at, payload.payload_json
        FROM memory_v2_assertion_payloads_fts fts
        JOIN memory_v2_assertion_payloads payload ON payload.rowid = fts.rowid
        JOIN memory_v2_current_facts current
          ON current.fact_id = payload.fact_id
         AND current.owner_kind = payload.owner_kind
         AND current.project_id = payload.project_id
         AND current.active_assertion_id = payload.assertion_id
        WHERE memory_v2_assertion_payloads_fts MATCH ?1
          AND current.payload_access = 'eligible'
        ORDER BY bm25(memory_v2_assertion_payloads_fts), current.updated_at DESC
        LIMIT ?2";
            let mut fts_rows =
                match query_rows(&connection, fts_sql, params![fts_query, row_limit]).await {
                    Ok(rows) => rows,
                    Err(error) => {
                        return failed_response::<FactMatchesMeasurementV1>(
                            &state,
                            "fact_payload_fts_read_failed",
                            error,
                            true,
                        );
                    }
                };
            let fts_truncated = fts_rows.len() > FACT_MATCH_LIMIT;
            fts_rows.truncate(FACT_MATCH_LIMIT);
            let fts_coverage = fact_arm_coverage(fts_rows.len(), fts_truncated);
            let node_name = node.name.clone();
            let measurement = FactMatchesMeasurementV1 {
                node,
                name: node_name,
                normalized_name,
                granularity: "name_match",
                identity_semantics: "not_symbol_identity",
                caption: "citing this name",
                same_name_collision_possible: true,
                entity_matches: Vec::new(),
                payload_fts_matches: fts_rows.clone(),
                arms: vec![FactMatchArmV1 {
                    match_basis: "memory_v2_assertion_payloads_fts",
                    strength: "free_text_phrase",
                    collision_warning: "text mentions are not symbol identity",
                    coverage: fts_coverage,
                    facts: fts_rows,
                }],
            };
            measured_response(
                &state,
                measurement,
                1,
                "canonical fact-match arms",
                Some(graph.generation().as_str().to_owned()),
                graph.freshness(),
            )
        },
        tracing::trace_span!("dashboard_api.graph.node_facts"),
    )
    .await
}

/// `GET /api/plugins/graph/node/{node_id}/tests`
async fn node_tests(
    State(state): State<DashboardState>,
    RequestControl(control): RequestControl,
    JsonPath(node_id): JsonPath<String>,
) -> Response {
    tracing::Instrument::instrument(
        async move {
            let graph = match admitted_structure_graph::<TestMapMeasurementV1>(
                &state,
                &control,
                ApplicationSurfaceOperation::CodeCallers,
            )
            .await
            {
                Ok(graph) => graph,
                Err(response) => return *response,
            };
            let occurrence = match parse_occurrence::<TestMapMeasurementV1>(&state, &node_id) {
                Ok(occurrence) => occurrence,
                Err(response) => return *response,
            };
            let symbol = match symbol_summary(&graph, &occurrence) {
                Ok(Some(node)) => node,
                Ok(None) => {
                    return unmeasured_response::<TestMapMeasurementV1>(
                        &state,
                        StatusCode::NOT_FOUND,
                        "node_not_found",
                        &format!("node not found: {node_id}"),
                    );
                }
                Err(error) => return graph_error_response::<TestMapMeasurementV1>(&state, error),
            };
            let node = match node_ref(&state, &symbol) {
                Ok(node) => node,
                Err(error) => return graph_error_response::<TestMapMeasurementV1>(&state, error),
            };
            let graph_version = Some(graph.generation().as_str().to_owned());
            if !is_callable_kind(&node.kind) {
                return measured_response(
                    &state,
                    TestMapMeasurementV1 {
                        node,
                        granularity: "symbol",
                        algorithm: "callers_depth_3_intersect_test_files_or_test_annotations",
                        caller_depth: TEST_CALLER_DEPTH,
                        applicable: false,
                        reason: Some("source node is not callable"),
                        tests: Vec::new(),
                        test_files: Vec::new(),
                    },
                    1,
                    "source symbols",
                    graph_version,
                    graph.freshness(),
                );
            }

            // Depth-3 caller expansion dominates test-map cost and scales with
            // fan-in, unlike the fixed-price phases around it.
            let match_result = {
                let _span = tracing::trace_span!("dashboard_api.graph.test_map_impact").entered();
                {
                    graph.impact(
                        std::slice::from_ref(&occurrence),
                        &[RelationEdgeKindV1::Calls],
                        TEST_CALLER_DEPTH as u32,
                        STRATA_MAX_FILES,
                        STRATA_MAX_DEPENDENCY_EDGES,
                    )
                }
            };
            let callers = match match_result {
                Ok(callers) => callers,
                Err(error) => {
                    return graph_error_response::<TestMapMeasurementV1>(
                        &state,
                        super::graph_service::graph_query_read_error(error),
                    );
                }
            };
            if !callers.complete && callers.impacted.len() == STRATA_MAX_FILES {
                return graph_error_response::<TestMapMeasurementV1>(
                    &state,
                    CodeGraphReadError::BudgetExhausted {
                        detail: "test-map caller expansion exceeded its complete-symbol budget"
                            .to_owned(),
                    },
                );
            }
            let caller_occurrences = callers
                .impacted
                .iter()
                .map(|caller| caller.summary.occurrence.clone())
                .collect::<Vec<_>>();
            let annotations = match graph.callers(
                &caller_occurrences,
                &[RelationEdgeKindV1::Annotates],
                STRATA_MAX_DEPENDENCY_EDGES,
            ) {
                Ok(annotations) => annotations,
                Err(error) => {
                    return graph_error_response::<TestMapMeasurementV1>(
                        &state,
                        super::graph_service::graph_query_read_error(error),
                    );
                }
            };
            if annotations.len() != callers.impacted.len() {
                return graph_error_response::<TestMapMeasurementV1>(
                    &state,
                    graph_reset_required(
                        "test-map annotation batches did not match their caller seeds",
                    ),
                );
            }
            let mut tests = Vec::new();
            for (caller, annotations) in callers.impacted.iter().zip(annotations) {
                let caller = match node_ref(&state, &caller.summary) {
                    Ok(caller) => caller,
                    Err(error) => {
                        return graph_error_response::<TestMapMeasurementV1>(&state, error);
                    }
                };
                let qualification = if tracedecay_code_index::is_test_file(&caller.file_path) {
                    "test_file"
                } else if match has_test_annotation(&annotations) {
                    Ok(has_test_annotation) => has_test_annotation,
                    Err(error) => {
                        return graph_error_response::<TestMapMeasurementV1>(&state, error);
                    }
                } {
                    "test_annotation"
                } else {
                    continue;
                };
                tests.push(CoveringTestV1 {
                    id: caller.id,
                    name: caller.name,
                    file_path: caller.file_path,
                    start_line: caller.start_line,
                    qualification,
                });
            }
            tests.sort_by(|left, right| {
                left.file_path
                    .cmp(&right.file_path)
                    .then_with(|| left.start_line.cmp(&right.start_line))
                    .then_with(|| left.id.cmp(&right.id))
            });
            let test_files = tests
                .iter()
                .map(|test| test.file_path.clone())
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            measured_response(
                &state,
                TestMapMeasurementV1 {
                    node,
                    granularity: "symbol",
                    algorithm: "callers_depth_3_intersect_test_files_or_test_annotations",
                    caller_depth: TEST_CALLER_DEPTH,
                    applicable: true,
                    reason: None,
                    tests,
                    test_files,
                },
                1,
                "source symbols",
                graph_version,
                graph.freshness(),
            )
        },
        tracing::trace_span!("dashboard_api.graph.node_tests"),
    )
    .await
}

/// `GET /api/plugins/graph/node/{node_id}/sessions`
async fn node_sessions(
    State(state): State<DashboardState>,
    RequestControl(control): RequestControl,
    JsonPath(node_id): JsonPath<String>,
) -> Response {
    tracing::Instrument::instrument(async move {
            let graph = match admitted_structure_graph::<NodeSessionsMeasurementV1>(
            &state,
            &control,
            CallableCodeOperationKind::ExactOccurrence,
        )
        .await
        {
            Ok(graph) => graph,
            Err(response) => return *response,
        };
        let occurrence = match parse_occurrence::<NodeSessionsMeasurementV1>(&state, &node_id) {
            Ok(occurrence) => occurrence,
            Err(response) => return *response,
        };
        let symbol = match symbol_summary(&graph, &occurrence) {
            Ok(Some(node)) => node,
            Ok(None) => {
                return unmeasured_response::<NodeSessionsMeasurementV1>(
                    &state,
                    StatusCode::NOT_FOUND,
                    "node_not_found",
                    &format!("node not found: {node_id}"),
                );
            }
            Err(error) => return graph_error_response::<NodeSessionsMeasurementV1>(&state, error),
        };
        let node = match node_ref(&state, &symbol) {
            Ok(node) => node,
            Err(error) => return graph_error_response::<NodeSessionsMeasurementV1>(&state, error),
        };
        let Some(database) = state.lcm_db.as_deref() else {
            return unmeasured_response::<NodeSessionsMeasurementV1>(
                &state,
                StatusCode::SERVICE_UNAVAILABLE,
                "session_authority_unavailable",
                "the resolved project session authority is unavailable",
            );
        };
        let snapshot = match database.read_snapshot().await {
            Ok(snapshot) => snapshot,
            Err(error) => {
                return failed_response::<NodeSessionsMeasurementV1>(
                    &state,
                    "session_snapshot_read_failed",
                    error.to_string(),
                    true,
                );
            }
        };
        let linkage =
            match super::loom_api::sessions_for_edited_file(&snapshot, &node.file_path).await {
                Ok(linkage) => linkage,
                Err(error) => {
                    return failed_response::<NodeSessionsMeasurementV1>(
                        &state,
                        "session_linkage_read_failed",
                        error,
                        true,
                    );
                }
            };
        let eligible = linkage.eligible_sessions;
        measured_response(
            &state,
            NodeSessionsMeasurementV1 {
                node,
                linkage,
                available_granularities: vec!["file"],
                symbol_granularity_available: false,
                symbol_granularity_reason: "exact-source-occurrence anchors exist, but no indexed graph-node-to-session join is mounted",
            },
            eligible,
            "sessions with provider-native edited-file metadata",
            Some(graph.generation().as_str().to_owned()),
            graph.freshness(),
        )

        }, tracing::trace_span!("dashboard_api.graph.node_sessions"))
    .await
}

async fn admitted_structure_graph<T: Serialize>(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
    operation: impl Into<GraphReadAdmissionOperation>,
) -> std::result::Result<VerifiedGraphQuery, Box<Response>> {
    admitted_graph(state, control, operation)
        .await
        .map_err(|error| match error {
            CodeGraphReadError::MissingRegistry => Box::new(unmeasured_response::<T>(
                state,
                StatusCode::SERVICE_UNAVAILABLE,
                "graph_authority_unavailable",
                "the exact-project verified code graph authority is unavailable",
            )),
            error => Box::new(graph_error_response::<T>(state, error)),
        })
}

fn parse_occurrence<T: Serialize>(
    state: &DashboardState,
    node_id: &str,
) -> std::result::Result<SymbolOccurrenceId, Box<Response>> {
    SymbolOccurrenceId::new(node_id.to_owned()).map_err(|error| {
        Box::new(unmeasured_response::<T>(
            state,
            StatusCode::BAD_REQUEST,
            "invalid_node_identity",
            &error.to_string(),
        ))
    })
}

fn symbol_summary(
    graph: &VerifiedGraphQuery,
    occurrence: &SymbolOccurrenceId,
) -> std::result::Result<Option<CodeGraphSymbolSummaryV1>, CodeGraphReadError> {
    graph
        .symbol_summary(occurrence)
        .map_err(super::graph_service::graph_query_read_error)
}

fn node_ref(
    state: &DashboardState,
    symbol: &CodeGraphSymbolSummaryV1,
) -> std::result::Result<NodeRefV1, CodeGraphReadError> {
    let metadata = symbol.metadata.as_ref().ok_or_else(|| {
        graph_reset_required("verified graph symbol is missing its lineage metadata")
    })?;
    let binding = symbol.binding.as_ref().ok_or_else(|| {
        graph_reset_required("verified graph symbol is missing its source binding")
    })?;
    let file_path = binding.logical_path.clone().ok_or_else(|| {
        graph_reset_required("verified graph symbol binding is missing its logical path")
    })?;
    let source_span = binding.source_span.as_ref().ok_or_else(|| {
        graph_reset_required("verified graph symbol binding is missing its source span")
    })?;
    let source = std::fs::read(state.project_root.join(&file_path)).map_err(|error| {
        CodeGraphReadError::Stale {
            detail: format!(
                "verified graph source {file_path:?} cannot be read for line mapping: {error}"
            ),
        }
    })?;
    let start_line = line_for_byte_offset(&source, source_span.start_byte).ok_or_else(|| {
        graph_reset_required(
            "verified graph symbol source span exceeds the admitted source file bytes",
        )
    })?;
    Ok(NodeRefV1 {
        id: symbol.occurrence.as_str().to_owned(),
        name: simple_symbol_name(&metadata.qualified_name).to_owned(),
        qualified_name: metadata.qualified_name.clone(),
        kind: metadata.kind.clone(),
        file_path,
        start_line,
    })
}

fn call_chain_steps(
    state: &DashboardState,
    graph: &VerifiedGraphQuery,
    from: CodeGraphSymbolSummaryV1,
    path: Option<&[tracedecay_domain::CanonicalRelationEdgeV1]>,
) -> std::result::Result<Vec<CallChainStepV1>, CodeGraphReadError> {
    let mut previous = node_ref(state, &from)?;
    let mut steps = vec![CallChainStepV1 {
        node: previous.clone(),
        incoming_edge: None,
    }];
    let Some(path) = path else {
        return Ok(Vec::new());
    };
    let mut previous_occurrence = from.occurrence;
    for edge in path {
        if edge.kind != RelationEdgeKindV1::Calls || edge.from_occurrence != previous_occurrence {
            return Err(graph_reset_required(
                "verified call path is not a contiguous directed calls path",
            ));
        }
        let target = symbol_summary(graph, &edge.to_occurrence)?.ok_or_else(|| {
            graph_reset_required("verified call path target symbol is missing from its generation")
        })?;
        let target_ref = node_ref(state, &target)?;
        let line = line_for_project_file(state, &previous.file_path, edge.evidence_span.start_byte);
        steps.push(CallChainStepV1 {
            node: target_ref.clone(),
            incoming_edge: Some(IncomingCallEdgeV1 {
                source: edge.from_occurrence.as_str().to_owned(),
                target: edge.to_occurrence.as_str().to_owned(),
                kind: "calls",
                line,
            }),
        });
        previous = target_ref;
        previous_occurrence = edge.to_occurrence.clone();
    }
    Ok(steps)
}

fn line_for_project_file(state: &DashboardState, file_path: &str, byte_offset: u64) -> Option<u32> {
    let source = std::fs::read(state.project_root.join(file_path)).ok()?;
    line_for_byte_offset(&source, byte_offset)
}

fn line_for_byte_offset(source: &[u8], byte_offset: u64) -> Option<u32> {
    let offset = usize::try_from(byte_offset).ok()?;
    let prefix = source.get(..offset)?;
    u32::try_from(prefix.iter().filter(|byte| **byte == b'\n').count()).ok()
}

fn simple_symbol_name(qualified_name: &str) -> &str {
    let segment = qualified_name.rsplit("::").next().unwrap_or(qualified_name);
    segment.rsplit('.').next().unwrap_or(segment)
}

fn is_callable_kind(kind: &str) -> bool {
    matches!(
        kind.to_ascii_lowercase().as_str(),
        "function" | "method" | "constructor" | "lambda" | "closure"
    )
}

fn has_test_annotation(
    annotations: &[CodeGraphSemanticEdgeV1],
) -> std::result::Result<bool, CodeGraphReadError> {
    for annotation in annotations {
        let metadata = annotation.neighbor.metadata.as_ref().ok_or_else(|| {
            graph_reset_required("verified annotation edge is missing source-symbol metadata")
        })?;
        if simple_symbol_name(&metadata.qualified_name).eq_ignore_ascii_case("test") {
            return Ok(true);
        }
    }
    Ok(false)
}

fn graph_reset_required(detail: &str) -> CodeGraphReadError {
    CodeGraphReadError::ResetRequired {
        detail: detail.to_owned(),
    }
}

fn fact_arm_coverage(returned: usize, truncated: bool) -> FactArmCoverageV1 {
    FactArmCoverageV1 {
        completeness: if truncated { "partial" } else { "complete" },
        returned,
        truncated,
        limit: FACT_MATCH_LIMIT,
    }
}

fn graph_error_response<T: Serialize>(
    state: &DashboardState,
    error: CodeGraphReadError,
) -> Response {
    match error {
        CodeGraphReadError::MissingRegistry => unmeasured_response::<T>(
            state,
            StatusCode::SERVICE_UNAVAILABLE,
            "graph_registry_missing",
            "the exact-project code graph registry is unavailable",
        ),
        CodeGraphReadError::Unavailable { detail } | CodeGraphReadError::Refused { detail } => {
            unmeasured_response::<T>(
                state,
                StatusCode::SERVICE_UNAVAILABLE,
                "graph_authority_unavailable",
                &detail,
            )
        }
        CodeGraphReadError::Stale { detail } => unmeasured_response::<T>(
            state,
            StatusCode::SERVICE_UNAVAILABLE,
            "graph_generation_stale",
            &detail,
        ),
        CodeGraphReadError::Cancelled => unmeasured_response::<T>(
            state,
            StatusCode::REQUEST_TIMEOUT,
            "graph_request_cancelled",
            "the verified code graph request was cancelled",
        ),
        CodeGraphReadError::TimedOut => unmeasured_response::<T>(
            state,
            StatusCode::GATEWAY_TIMEOUT,
            "graph_request_timed_out",
            "the verified code graph request exceeded its admitted deadline",
        ),
        CodeGraphReadError::BudgetExhausted { detail } => unmeasured_response::<T>(
            state,
            StatusCode::SERVICE_UNAVAILABLE,
            "graph_read_budget_exhausted",
            &detail,
        ),
        CodeGraphReadError::Denied => unmeasured_response::<T>(
            state,
            StatusCode::FORBIDDEN,
            "graph_read_denied",
            "the request is not authorized for this exact project graph",
        ),
        CodeGraphReadError::InvalidRequest { detail } => unmeasured_response::<T>(
            state,
            StatusCode::BAD_REQUEST,
            "invalid_graph_request",
            &detail,
        ),
        CodeGraphReadError::ResetRequired { detail } => {
            failed_response::<T>(state, "graph_reset_required", detail, false)
        }
        CodeGraphReadError::Corrupt { detail } => {
            failed_response::<T>(state, "graph_projection_corrupt", detail, false)
        }
        parked @ CodeGraphReadError::Parked { .. } => unmeasured_response::<T>(
            state,
            StatusCode::SERVICE_UNAVAILABLE,
            "code_index_parked",
            &parked.to_string(),
        ),
        rewarming @ CodeGraphReadError::Rewarming { .. } => unmeasured_response::<T>(
            state,
            StatusCode::SERVICE_UNAVAILABLE,
            "graph_authority_unavailable",
            &rewarming.to_string(),
        ),
    }
}

fn graph_query_error_response<T: Serialize>(
    state: &DashboardState,
    error: GraphQueryError,
) -> Response {
    match error {
        GraphQueryError::Read(error) => graph_error_response::<T>(state, error),
        GraphQueryError::EvidenceUnavailable { detail, .. } => {
            graph_error_response::<T>(state, CodeGraphReadError::Unavailable { detail })
        }
        GraphQueryError::Runtime(error) => {
            failed_response::<T>(state, "strata_read_failed", error.to_string(), false)
        }
    }
}

fn measured_response<T: Serialize>(
    state: &DashboardState,
    measurement: T,
    eligible: u64,
    unit: &'static str,
    graph_version: Option<String>,
    freshness: crate::graph::CodeGraphReadFreshnessV1,
) -> Response {
    let mut envelope = DashboardEnvelopeV1::ready(
        scope_from_state(state),
        DashboardCoverageV1::complete(eligible, unit),
        StructureReadV1::Measured { measurement },
    );
    // A last-complete stale serve stays complete for the served generation
    // but must carry the staleness marker instead of presenting as fresh.
    envelope.freshness = super::graph_service::graph_envelope_freshness(freshness);
    if let Some(graph_version) = graph_version {
        envelope = envelope.with_version(DashboardVersionV1 {
            entity_version: None,
            graph_version: Some(graph_version),
        });
    }
    Json(envelope).into_response()
}

fn unmeasured_response<T: Serialize>(
    state: &DashboardState,
    status: StatusCode,
    reason: &'static str,
    detail: &str,
) -> Response {
    (
        status,
        Json(DashboardEnvelopeV1::new(
            scope_from_state(state),
            DashboardDomainStateV1::Unknown,
            DashboardCoverageV1::unknown(),
            DashboardFreshnessV1::unknown(),
            StructureReadV1::<T>::Unmeasured {
                reason,
                detail: detail.to_string(),
            },
        )),
    )
        .into_response()
}

fn failed_response<T: Serialize>(
    state: &DashboardState,
    code: &'static str,
    detail: String,
    retryable: bool,
) -> Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(DashboardEnvelopeV1::new(
            scope_from_state(state),
            DashboardDomainStateV1::Error,
            DashboardCoverageV1::unknown(),
            DashboardFreshnessV1::unknown(),
            StructureReadV1::<T>::Failed {
                code,
                detail,
                retryable,
            },
        )),
    )
        .into_response()
}
