use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use tracedecay_code_index::graph_projection::{
    CodeGraphRankedSymbolV1, CodeGraphSemanticEdgeV1, CodeGraphSymbolSummaryV1,
};
use tracedecay_contracts::retrieval::catalog::primitive_read_operation;
use tracedecay_contracts::{
    ApplicationOperation, CallableCodeOperationKind, callable_code_operation,
};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, ComplexityAnalysisV1, RelationEdgeKindV1, SymbolOccurrenceId,
};
use tracedecay_graph_query::{
    CodeGraphReadError, GraphQueryError, VerifiedGraphQuery, VerifiedGraphQueryRequest,
    open_verified_graph_query,
};
use tracedecay_tool_catalog::ApplicationSurfaceOperation;

use super::{DashboardHttpRequestControlV1, DashboardState};

const TOP_CONNECTED_SYMBOLS: usize = 12;
const LARGEST_FILES: usize = 20;
const MAX_GRAPH_RELATIONS: usize = tracedecay_graph_db::MAX_VERIFIED_GENERATION_RELATIONS;

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub(super) struct GraphSpanV1 {
    start_line: i64,
    end_line: i64,
    start_column: Option<i64>,
    end_column: Option<i64>,
    attrs_start_line: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub(super) struct GraphNodeV1 {
    id: String,
    kind: String,
    name: Option<String>,
    qualified_name: Option<String>,
    file_path: Option<String>,
    start_line: Option<i64>,
    end_line: Option<i64>,
    start_column: Option<i64>,
    end_column: Option<i64>,
    attrs_start_line: Option<i64>,
    doc: Option<String>,
    signature: Option<String>,
    visibility: Option<String>,
    is_async: Option<i64>,
    /// Exact counters; `None` when `complexity_analysis` reports that the
    /// bounded walk did not cover the body.
    branches: Option<i64>,
    loops: Option<i64>,
    returns: Option<i64>,
    max_nesting: Option<i64>,
    unsafe_blocks: Option<i64>,
    unchecked_calls: Option<i64>,
    assertions: Option<i64>,
    /// `None` only where this surface carries no extraction metadata at all.
    complexity_analysis: Option<ComplexityAnalysisV1>,
    updated_at: Option<i64>,
    parent_id: Option<String>,
    degree: Option<i64>,
    span: Option<GraphSpanV1>,
    edge_kind: Option<String>,
    edge_line: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub(super) struct GraphEdgeV1 {
    source: String,
    target: String,
    kind: String,
    line: Option<i64>,
    source_name: Option<String>,
    target_name: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
struct GraphKindCountV1 {
    kind: String,
    count: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
struct GraphLanguageCountV1 {
    language: String,
    count: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
struct GraphLargestFileV1 {
    path: String,
    node_count: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
struct GraphTotalsV1 {
    nodes: u64,
    edges: u64,
    files: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub(super) struct GraphOverviewPayloadV1 {
    totals: GraphTotalsV1,
    nodes_by_kind: Vec<GraphKindCountV1>,
    files_by_language: Vec<GraphLanguageCountV1>,
    largest_files: Vec<GraphLargestFileV1>,
    path: String,
    top_connected: Vec<GraphNodeV1>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub(super) struct GraphSearchPayloadV1 {
    query: String,
    limit: i64,
    offset: i64,
    /// Exact match count, or `None` when the search stopped past this page.
    pub(super) total: Option<u64>,
    /// Symbols in the served generation — the population a completed scan
    /// examined, so an empty hit list can report its real denominator
    /// instead of claiming the index was empty.
    pub(super) indexed_symbols: u64,
    pub(super) has_more: bool,
    count: usize,
    pub(super) results: Vec<GraphNodeV1>,
}

impl GraphSearchPayloadV1 {
    /// A query that fully examined the launch project and found nothing.
    /// Distinct from a wrong-project or empty-scope refusal.
    pub(super) fn is_complete_zero_in_bound_project(&self) -> bool {
        !self.query.is_empty()
            && self.results.is_empty()
            && !self.has_more
            && self.total.unwrap_or(0) == 0
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub(super) struct GraphNodePayloadV1 {
    pub(super) node: GraphNodeV1,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub(super) struct GraphNeighborsPayloadV1 {
    node_id: String,
    depth: i64,
    limit: i64,
    callers: Vec<GraphNodeV1>,
    callees: Vec<GraphNodeV1>,
    edges: Vec<GraphEdgeV1>,
    edges_by_kind: Vec<GraphKindCountV1>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
struct GraphCappedV1 {
    nodes: bool,
    edges: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
struct GraphLimitsV1 {
    nodes: i64,
    edges: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub(super) struct GraphSubgraphPayloadV1 {
    seed_id: Option<String>,
    mode: String,
    nodes: Vec<GraphNodeV1>,
    edges: Vec<GraphEdgeV1>,
    capped: GraphCappedV1,
    limits: GraphLimitsV1,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub(super) struct GraphPathPayloadV1 {
    from: String,
    to: String,
    found: bool,
    path: Vec<String>,
    nodes: Vec<GraphNodeV1>,
    edges: Vec<GraphEdgeV1>,
    max_depth: i64,
}

pub(super) struct GraphServiceReadV1<T> {
    pub(super) payload: T,
    pub(super) generation: String,
    pub(super) freshness: crate::graph::CodeGraphReadFreshnessV1,
}

/// Envelope freshness for a verified graph read: a proven-current open is
/// fresh, while a last-complete stale serve is marked stale so the dashboard
/// carries the same caveat the MCP `code_graph_freshness` trailer does
/// instead of presenting a rebuild-window answer as current.
pub(super) fn graph_envelope_freshness(
    freshness: crate::graph::CodeGraphReadFreshnessV1,
) -> super::read_model::DashboardFreshnessV1 {
    if freshness.is_stale() {
        super::read_model::DashboardFreshnessV1::stale_now()
    } else {
        super::read_model::DashboardFreshnessV1::fresh_now()
    }
}

pub(super) struct AdmittedGraphReadV1 {
    pub(super) query: VerifiedGraphQuery,
}

impl AdmittedGraphReadV1 {
    pub(super) fn generation(&self) -> &str {
        self.query.generation().as_str()
    }

    pub(super) fn freshness(&self) -> crate::graph::CodeGraphReadFreshnessV1 {
        self.query.freshness()
    }
}

pub(super) enum GraphReadAdmissionOperation {
    CallableCode(CallableCodeOperationKind),
    ApplicationSurface(ApplicationSurfaceOperation),
}

impl From<CallableCodeOperationKind> for GraphReadAdmissionOperation {
    fn from(kind: CallableCodeOperationKind) -> Self {
        Self::CallableCode(kind)
    }
}

impl From<ApplicationSurfaceOperation> for GraphReadAdmissionOperation {
    fn from(operation: ApplicationSurfaceOperation) -> Self {
        Self::ApplicationSurface(operation)
    }
}

impl GraphReadAdmissionOperation {
    pub(super) fn resolve(self) -> Result<ApplicationOperation, CodeGraphReadError> {
        match self {
            Self::CallableCode(kind) => {
                callable_code_operation(kind).map_err(|error| CodeGraphReadError::InvalidRequest {
                    detail: error.to_string(),
                })
            }
            Self::ApplicationSurface(operation) => primitive_read_operation(operation.as_str())
                .map_err(|error| CodeGraphReadError::InvalidRequest {
                    detail: error.to_string(),
                })?
                .ok_or_else(|| CodeGraphReadError::InvalidRequest {
                    detail: format!(
                        "dashboard graph operation {} has no canonical read authority",
                        operation.as_str()
                    ),
                }),
        }
    }
}

#[tracing::instrument(name = "dashboard_api.graph.admitted_read", level = "trace", skip_all)]
pub(super) async fn admitted_graph(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
    operation: impl Into<GraphReadAdmissionOperation>,
) -> Result<AdmittedGraphReadV1, CodeGraphReadError> {
    let (Some(admission), Some(projection)) = (
        state.code_graph_read_admission.as_ref(),
        state.code_graph_projection_read_port.as_ref(),
    ) else {
        return Err(CodeGraphReadError::MissingRegistry);
    };
    let operation = operation.into().resolve()?;
    let query = open_verified_graph_query(
        admission.as_ref(),
        projection.as_ref(),
        VerifiedGraphQueryRequest::new(
            &operation,
            control.request_id(),
            control.deadline(),
            control.cancellation(),
        ),
        None,
    )
    .await
    .map_err(graph_query_read_error)?;
    Ok(AdmittedGraphReadV1 { query })
}

pub(super) fn graph_query_read_error(error: GraphQueryError) -> CodeGraphReadError {
    match error {
        GraphQueryError::Read(error) => error,
        error => CodeGraphReadError::Unavailable {
            detail: error.to_string(),
        },
    }
}

pub async fn overview_payload(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
) -> Result<GraphServiceReadV1<GraphOverviewPayloadV1>, CodeGraphReadError> {
    let graph = admitted_graph(state, control, CallableCodeOperationKind::Facets).await?;
    let census = graph
        .query
        .census(LARGEST_FILES)
        .map_err(graph_query_read_error)?;
    let top_connected = graph
        .query
        .degree_ranking(TOP_CONNECTED_SYMBOLS)
        .map_err(graph_query_read_error)?
        .ranked
        .iter()
        .map(ranked_node)
        .collect::<Result<Vec<_>, _>>()?;
    let generation = graph.generation().to_owned();
    Ok(GraphServiceReadV1 {
        payload: GraphOverviewPayloadV1 {
            totals: GraphTotalsV1 {
                nodes: census.symbols,
                edges: census.semantic_edges,
                files: census.files,
            },
            nodes_by_kind: census
                .symbols_by_kind
                .into_iter()
                .map(|(kind, count)| GraphKindCountV1 {
                    kind,
                    count: count as i64,
                })
                .collect(),
            files_by_language: census
                .files_by_language
                .into_iter()
                .map(|(language, count)| GraphLanguageCountV1 {
                    language,
                    count: count as i64,
                })
                .collect(),
            largest_files: census
                .largest_files
                .into_iter()
                .map(|file| GraphLargestFileV1 {
                    path: file.logical_path,
                    node_count: file.symbols as i64,
                })
                .collect(),
            path: generation.clone(),
            top_connected,
        },
        generation,
        freshness: graph.freshness(),
    })
}

pub async fn search_payload(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
    query: &str,
    limit: i64,
    offset: i64,
) -> Result<GraphServiceReadV1<GraphSearchPayloadV1>, CodeGraphReadError> {
    let graph = admitted_graph(
        state,
        control,
        ApplicationSurfaceOperation::CodeSymbolSearch,
    )
    .await?;
    let page = graph
        .query
        .search_symbols(
            query,
            None,
            non_negative_usize(offset, "graph search offset")?,
            non_negative_usize(limit, "graph search limit")?,
        )
        .map_err(graph_query_read_error)?;
    let occurrences: Vec<_> = page
        .symbols
        .iter()
        .map(|symbol| symbol.occurrence.clone())
        .collect();
    let degree_by_id = degree_map(&graph, &occurrences)?;
    let results = page
        .symbols
        .iter()
        .map(|symbol| node_from_summary(symbol, degree_by_id.get(&symbol.occurrence).copied()))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(GraphServiceReadV1 {
        payload: GraphSearchPayloadV1 {
            query: query.to_owned(),
            limit,
            offset,
            total: page.total,
            indexed_symbols: page.indexed_symbols,
            has_more: page.has_more,
            count: results.len(),
            results,
        },
        generation: graph.generation().to_owned(),
        freshness: graph.freshness(),
    })
}

pub async fn node_payload(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
    node_id: &str,
) -> Result<GraphServiceReadV1<Option<GraphNodePayloadV1>>, CodeGraphReadError> {
    let graph = admitted_graph(state, control, CallableCodeOperationKind::ExactOccurrence).await?;
    let occurrence = parse_occurrence(node_id)?;
    let summary = graph
        .query
        .symbol_summary(&occurrence)
        .map_err(graph_query_read_error)?;
    let payload = if let Some(summary) = summary {
        let degrees = degree_map(&graph, std::slice::from_ref(&occurrence))?;
        Some(GraphNodePayloadV1 {
            node: node_from_summary(&summary, degrees.get(&occurrence).copied())?,
        })
    } else {
        None
    };
    Ok(GraphServiceReadV1 {
        payload,
        generation: graph.generation().to_owned(),
        freshness: graph.freshness(),
    })
}

pub async fn neighbors_payload(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
    node_id: &str,
    limit: i64,
) -> Result<GraphServiceReadV1<Option<GraphNeighborsPayloadV1>>, CodeGraphReadError> {
    let graph = admitted_graph(state, control, ApplicationSurfaceOperation::CodeCallers).await?;
    let occurrence = parse_occurrence(node_id)?;
    if graph
        .query
        .symbol_summary(&occurrence)
        .map_err(graph_query_read_error)?
        .is_none()
    {
        return Ok(GraphServiceReadV1 {
            payload: None,
            generation: graph.generation().to_owned(),
            freshness: graph.freshness(),
        });
    }
    let seeds = [occurrence.clone()];
    let callers = single_seed(
        graph
            .query
            .callers(&seeds, &[], MAX_GRAPH_RELATIONS)
            .map_err(graph_query_read_error)?,
    )?;
    let callees = single_seed(
        graph
            .query
            .callees(&seeds, &[], MAX_GRAPH_RELATIONS)
            .map_err(graph_query_read_error)?,
    )?;
    let mut neighbor_occurrences = BTreeSet::new();
    for edge in callers.iter().chain(&callees) {
        neighbor_occurrences.insert(edge.neighbor.occurrence.clone());
    }
    let neighbor_occurrences: Vec<_> = neighbor_occurrences.into_iter().collect();
    let degrees = degree_map(&graph, &neighbor_occurrences)?;
    let row_limit = non_negative_usize(limit, "graph neighbor limit")?;
    let hydrate =
        |edges: &[CodeGraphSemanticEdgeV1]| -> Result<Vec<GraphNodeV1>, CodeGraphReadError> {
            let mut rows: Vec<_> = edges
                .iter()
                .filter(|edge| edge.edge.kind == RelationEdgeKindV1::Calls)
                .map(|edge| {
                    let mut node = node_from_summary(
                        &edge.neighbor,
                        degrees.get(&edge.neighbor.occurrence).copied(),
                    )?;
                    node.edge_kind = Some(edge.edge.kind.as_str().to_owned());
                    Ok(node)
                })
                .collect::<Result<Vec<_>, CodeGraphReadError>>()?;
            rows.sort_by(|left, right| {
                left.qualified_name
                    .cmp(&right.qualified_name)
                    .then_with(|| left.id.cmp(&right.id))
            });
            rows.truncate(row_limit);
            Ok(rows)
        };
    let counts = graph
        .query
        .edge_kind_counts(&occurrence)
        .map_err(graph_query_read_error)?;
    let mut merged = counts.outgoing;
    for (kind, count) in counts.incoming {
        *merged.entry(kind).or_default() += count;
    }
    let mut edges = Vec::with_capacity(callers.len() + callees.len());
    edges.extend(callers.iter().map(|edge| edge_from_semantic(&edge.edge)));
    edges.extend(callees.iter().map(|edge| edge_from_semantic(&edge.edge)));
    Ok(GraphServiceReadV1 {
        payload: Some(GraphNeighborsPayloadV1 {
            node_id: node_id.to_owned(),
            depth: 1,
            limit,
            callers: hydrate(&callers)?,
            callees: hydrate(&callees)?,
            edges,
            edges_by_kind: merged
                .into_iter()
                .map(|(kind, count)| GraphKindCountV1 {
                    kind: kind.as_str().to_owned(),
                    count: count as i64,
                })
                .collect(),
        }),
        generation: graph.generation().to_owned(),
        freshness: graph.freshness(),
    })
}

pub async fn subgraph_payload(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
    node_id: Option<String>,
    query: &str,
    node_limit: i64,
    edge_limit: i64,
) -> Result<GraphServiceReadV1<GraphSubgraphPayloadV1>, CodeGraphReadError> {
    let graph = admitted_graph(state, control, CallableCodeOperationKind::Facets).await?;
    let node_budget = non_negative_usize(node_limit, "graph subgraph node limit")?;
    let edge_budget = non_negative_usize(edge_limit, "graph subgraph edge limit")?;
    let explicit_seed = node_id.filter(|value| !value.trim().is_empty());
    let seed = if let Some(seed) = explicit_seed {
        Some(parse_occurrence(&seed)?)
    } else if query.is_empty() {
        None
    } else {
        graph
            .query
            .search_symbols(query, None, 0, 1)
            .map_err(graph_query_read_error)?
            .symbols
            .into_iter()
            .next()
            .map(|symbol| symbol.occurrence)
    };
    let (mode, seed_id, nodes, nodes_capped) = if let Some(seed) = seed {
        let seed_id = Some(seed.as_str().to_owned());
        match graph
            .query
            .symbol_summary(&seed)
            .map_err(graph_query_read_error)?
        {
            None => ("seeded", seed_id, Vec::new(), false),
            Some(seed_summary) => {
                let seeds = [seed.clone()];
                let incoming = single_seed(
                    graph
                        .query
                        .callers(&seeds, &[], MAX_GRAPH_RELATIONS)
                        .map_err(graph_query_read_error)?,
                )?;
                let outgoing = single_seed(
                    graph
                        .query
                        .callees(&seeds, &[], MAX_GRAPH_RELATIONS)
                        .map_err(graph_query_read_error)?,
                )?;
                let mut seen: BTreeSet<&SymbolOccurrenceId> = BTreeSet::from([&seed]);
                let mut selected = vec![seed_summary];
                for edge in incoming.iter().chain(&outgoing) {
                    if seen.insert(&edge.neighbor.occurrence) {
                        selected.push(edge.neighbor.clone());
                    }
                }
                let capped = selected.len() > node_budget;
                selected.truncate(node_budget);
                let occurrences: Vec<_> = selected
                    .iter()
                    .map(|summary| summary.occurrence.clone())
                    .collect();
                let degrees = degree_map(&graph, &occurrences)?;
                let nodes = selected
                    .into_iter()
                    .map(|summary| {
                        let degree = degrees.get(&summary.occurrence).copied();
                        (summary, degree)
                    })
                    .collect();
                ("seeded", seed_id, nodes, capped)
            }
        }
    } else if !query.is_empty() {
        ("seeded", None, Vec::new(), false)
    } else {
        let ranking = graph
            .query
            .degree_ranking(node_budget.max(1))
            .map_err(graph_query_read_error)?;
        let capped = ranking.symbol_count > node_budget;
        let nodes = ranking
            .ranked
            .into_iter()
            .take(node_budget)
            .map(|ranked| {
                let degree = ranked.outgoing.saturating_add(ranked.incoming);
                (ranked.summary, Some(degree))
            })
            .collect();
        ("default", None, nodes, capped)
    };
    let selected: Vec<_> = nodes
        .iter()
        .map(|(summary, _)| summary.occurrence.clone())
        .collect();
    let mut edges = if selected.is_empty() {
        Vec::new()
    } else {
        graph
            .query
            .edges_among(&selected, &[], MAX_GRAPH_RELATIONS)
            .map_err(graph_query_read_error)?
    };
    let edges_capped = edges.len() > edge_budget;
    edges.truncate(edge_budget);
    Ok(GraphServiceReadV1 {
        payload: GraphSubgraphPayloadV1 {
            seed_id,
            mode: mode.to_owned(),
            nodes: nodes
                .iter()
                .map(|(summary, degree)| node_from_summary(summary, *degree))
                .collect::<Result<Vec<_>, _>>()?,
            edges: edges.iter().map(edge_from_semantic).collect(),
            capped: GraphCappedV1 {
                nodes: nodes_capped,
                edges: edges_capped,
            },
            limits: GraphLimitsV1 {
                nodes: node_limit,
                edges: edge_limit,
            },
        },
        generation: graph.generation().to_owned(),
        freshness: graph.freshness(),
    })
}

pub async fn path_payload(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
    from: &str,
    to: &str,
    max_depth: i64,
) -> Result<GraphServiceReadV1<GraphPathPayloadV1>, CodeGraphReadError> {
    let graph = admitted_graph(state, control, CallableCodeOperationKind::Callees).await?;
    let from_occurrence = parse_occurrence(from)?;
    let to_occurrence = parse_occurrence(to)?;
    let path = graph
        .query
        .shortest_path(
            &from_occurrence,
            &to_occurrence,
            &[],
            u32::try_from(max_depth).map_err(|error| CodeGraphReadError::InvalidRequest {
                detail: format!("graph path depth is invalid: {error}"),
            })?,
            MAX_GRAPH_RELATIONS,
        )
        .map_err(graph_query_read_error)?;
    let (ids, summaries, edges) = if let Some(edges) = path.path {
        let mut ids = vec![from_occurrence.clone()];
        ids.extend(edges.iter().map(|edge| edge.to_occurrence.clone()));
        let summaries = summaries_for(&graph, &ids)?;
        (ids, summaries, edges)
    } else {
        (Vec::new(), Vec::new(), Vec::new())
    };
    let degrees = degree_map(&graph, &ids)?;
    Ok(GraphServiceReadV1 {
        payload: GraphPathPayloadV1 {
            from: from.to_owned(),
            to: to.to_owned(),
            found: !ids.is_empty(),
            path: ids.iter().map(|id| id.as_str().to_owned()).collect(),
            nodes: summaries
                .iter()
                .map(|summary| {
                    node_from_summary(summary, degrees.get(&summary.occurrence).copied())
                })
                .collect::<Result<Vec<_>, _>>()?,
            edges: edges
                .iter()
                .map(|edge| GraphEdgeV1 {
                    source: edge.from_occurrence.as_str().to_owned(),
                    target: edge.to_occurrence.as_str().to_owned(),
                    kind: edge.kind.as_str().to_owned(),
                    line: None,
                    source_name: None,
                    target_name: None,
                })
                .collect(),
            max_depth,
        },
        generation: graph.generation().to_owned(),
        freshness: graph.freshness(),
    })
}

fn parse_occurrence(value: &str) -> Result<SymbolOccurrenceId, CodeGraphReadError> {
    SymbolOccurrenceId::new(value.to_owned()).map_err(|error| CodeGraphReadError::InvalidRequest {
        detail: error.to_string(),
    })
}

fn single_seed(
    mut batches: Vec<Vec<CodeGraphSemanticEdgeV1>>,
) -> Result<Vec<CodeGraphSemanticEdgeV1>, CodeGraphReadError> {
    if batches.len() != 1 {
        return Err(CodeGraphReadError::Corrupt {
            detail: format!(
                "graph adjacency returned {} batches for one seed",
                batches.len()
            ),
        });
    }
    Ok(batches.remove(0))
}

fn summaries_for(
    graph: &AdmittedGraphReadV1,
    occurrences: &[SymbolOccurrenceId],
) -> Result<Vec<CodeGraphSymbolSummaryV1>, CodeGraphReadError> {
    let mut summaries = Vec::with_capacity(occurrences.len());
    for occurrence in occurrences {
        let Some(summary) = graph
            .query
            .symbol_summary(occurrence)
            .map_err(graph_query_read_error)?
        else {
            return Err(CodeGraphReadError::Corrupt {
                detail: format!("selected symbol {occurrence} is absent"),
            });
        };
        summaries.push(summary);
    }
    Ok(summaries)
}

fn degree_map(
    graph: &AdmittedGraphReadV1,
    occurrences: &[SymbolOccurrenceId],
) -> Result<BTreeMap<SymbolOccurrenceId, u64>, CodeGraphReadError> {
    if occurrences.is_empty() {
        return Ok(BTreeMap::new());
    }
    Ok(graph
        .query
        .degrees(occurrences)
        .map_err(graph_query_read_error)?
        .into_iter()
        .map(|degree| {
            (
                degree.occurrence,
                degree.outgoing.saturating_add(degree.incoming),
            )
        })
        .collect())
}

fn node_from_summary(
    summary: &CodeGraphSymbolSummaryV1,
    degree: Option<u64>,
) -> Result<GraphNodeV1, CodeGraphReadError> {
    let metadata = summary
        .metadata
        .as_ref()
        .ok_or_else(|| CodeGraphReadError::Corrupt {
            detail: format!(
                "dashboard graph symbol {} has no published metadata",
                summary.occurrence
            ),
        })?;
    let complexity = metadata.exact_complexity();
    let start_line = Some(i64::from(metadata.start_line));
    let end_line = Some({
        i64::from(
            metadata
                .start_line
                .saturating_add(metadata.line_span.saturating_sub(1)),
        )
    });
    Ok(GraphNodeV1 {
        id: summary.occurrence.as_str().to_owned(),
        kind: metadata.kind.clone(),
        name: Some(metadata.simple_name.clone()),
        qualified_name: Some(metadata.qualified_name.clone()),
        file_path: summary
            .binding
            .as_ref()
            .and_then(|binding| binding.logical_path.clone()),
        start_line,
        end_line,
        start_column: None,
        end_column: None,
        attrs_start_line: start_line,
        doc: None,
        signature: metadata.signature.clone(),
        visibility: Some(metadata.visibility.clone()),
        is_async: None,
        branches: complexity.map(|complexity| i64::from(complexity.branches)),
        loops: complexity.map(|complexity| i64::from(complexity.loops)),
        returns: None,
        max_nesting: complexity.map(|complexity| i64::from(complexity.max_nesting)),
        unsafe_blocks: None,
        unchecked_calls: None,
        assertions: None,
        complexity_analysis: Some(metadata.complexity_analysis),
        updated_at: None,
        parent_id: None,
        degree: degree.map(|value| value as i64),
        span: start_line
            .zip(end_line)
            .map(|(start_line, end_line)| GraphSpanV1 {
                start_line,
                end_line,
                start_column: None,
                end_column: None,
                attrs_start_line: None,
            }),
        edge_kind: None,
        edge_line: None,
    })
}

fn ranked_node(ranked: &CodeGraphRankedSymbolV1) -> Result<GraphNodeV1, CodeGraphReadError> {
    node_from_summary(
        &ranked.summary,
        Some(ranked.outgoing.saturating_add(ranked.incoming)),
    )
}

fn non_negative_usize(value: i64, field: &'static str) -> Result<usize, CodeGraphReadError> {
    usize::try_from(value).map_err(|error| CodeGraphReadError::InvalidRequest {
        detail: format!("{field} is invalid: {error}"),
    })
}

fn edge_from_semantic(edge: &CanonicalRelationEdgeV1) -> GraphEdgeV1 {
    let source = &edge.from_occurrence;
    let target = &edge.to_occurrence;
    GraphEdgeV1 {
        source: source.as_str().to_owned(),
        target: target.as_str().to_owned(),
        kind: edge.kind.as_str().to_owned(),
        line: None,
        source_name: None,
        target_name: None,
    }
}

#[cfg(test)]
mod complexity_rendering_tests {
    use tracedecay_code_index::lineage::LineageSymbolRecordV1;
    use tracedecay_domain::{
        ComplexityAnalysisV1, ContentDigest, FileIdentityDigest, SymbolIdentityDigest,
    };

    use super::*;

    fn summary(complexity_analysis: ComplexityAnalysisV1) -> CodeGraphSymbolSummaryV1 {
        let occurrence = SymbolOccurrenceId::new("symbol.fixture").expect("occurrence");
        CodeGraphSymbolSummaryV1 {
            occurrence: occurrence.clone(),
            binding: None,
            metadata: Some(LineageSymbolRecordV1 {
                occurrence,
                identity: SymbolIdentityDigest::new(format!("sha256:{:064x}", 1))
                    .expect("identity"),
                qualified_name: "src/lib.rs::huge".to_owned(),
                simple_name: "huge".to_owned(),
                kind: "function".to_owned(),
                visibility: "public".to_owned(),
                branches: 7,
                loops: 2,
                max_nesting: 3,
                complexity_analysis,
                line_span: 40,
                start_line: 4,
                signature: None,
                docstring: None,
                is_async: false,
                derives: Vec::new(),
                skip_test_coverage: false,
                file_identity: FileIdentityDigest::new(format!("sha256:{:064x}", 2))
                    .expect("file identity"),
                content_digest: ContentDigest::new(format!("sha256:{:064x}", 3))
                    .expect("content digest"),
            }),
        }
    }

    #[test]
    fn incomplete_complexity_renders_its_state_instead_of_counters() {
        let node = node_from_summary(
            &summary(ComplexityAnalysisV1::TraversalBudgetExhausted),
            None,
        )
        .expect("node");
        assert_eq!(
            node.complexity_analysis,
            Some(ComplexityAnalysisV1::TraversalBudgetExhausted)
        );
        assert_eq!(
            (node.branches, node.loops, node.max_nesting),
            (None, None, None)
        );

        let exact =
            node_from_summary(&summary(ComplexityAnalysisV1::Complete), None).expect("node");
        assert_eq!(
            exact.complexity_analysis,
            Some(ComplexityAnalysisV1::Complete)
        );
        assert_eq!(
            (exact.branches, exact.loops, exact.max_nesting),
            (Some(7), Some(2), Some(3))
        );
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod acquisition_tests {
    use std::sync::Arc;
    use std::time::Duration;

    use tracedecay_contracts::{
        CancellationSignal, Deadline, RequestContext, ResolvedScope, now_micros,
    };
    use tracedecay_domain::UtcMicros;

    use crate::authority_tests::DashboardStateFixture;
    use crate::graph::{
        CodeGraphProjectionReadPort, CodeGraphReadAdmissionFuture, CodeGraphReadAdmissionPort,
        CodeGraphReadAdmissionRequest, CodeGraphReadFuture, CodeGraphReadRequest,
        VerifiedCodeGraphRead,
    };

    use super::*;

    fn scope(tag: &str) -> ResolvedScope {
        ResolvedScope::new(
            tracedecay_domain::ProjectId::new(format!("project.{tag}")).expect("project"),
            tracedecay_domain::RepositoryId::new(format!("repository.{tag}")).expect("repository"),
            tracedecay_domain::WorktreeId::new(format!("worktree.{tag}")).expect("worktree"),
            Some(tracedecay_domain::RefId::new(format!("refs/heads/{tag}")).expect("reference")),
        )
        .expect("scope")
    }

    fn admitted_context(
        request: &CodeGraphReadAdmissionRequest<'_>,
        scope: &ResolvedScope,
    ) -> RequestContext {
        let actor = tracedecay_domain::ActorId::new("actor.dashboard-acquisition").expect("actor");
        let grant = tracedecay_contracts::CapabilityGrantSnapshot::new(
            tracedecay_contracts::CapabilityGrantId::new("grant.dashboard-acquisition")
                .expect("grant"),
            1,
            tracedecay_domain::ManifestDigest::new(format!("sha256:{}", "a".repeat(64)))
                .expect("digest"),
            actor.clone(),
            request.observed_at,
            UtcMicros(i64::MAX),
            scope.clone(),
            std::collections::BTreeSet::from([request.operation.capability_id().clone()]),
            std::collections::BTreeSet::from([request.operation.use_case_id().clone()]),
            tracedecay_contracts::DisclosureClass::Evidence,
        )
        .expect("grant");
        RequestContext::new(
            actor,
            scope.clone(),
            grant,
            request.request_id.clone(),
            request.deadline.clone(),
            request.cancellation.context(),
        )
        .expect("context")
    }

    struct ImmediateAdmission {
        scope: ResolvedScope,
    }

    impl CodeGraphReadAdmissionPort for ImmediateAdmission {
        fn admit<'a>(
            &'a self,
            request: CodeGraphReadAdmissionRequest<'a>,
        ) -> CodeGraphReadAdmissionFuture<'a> {
            let scope = self.scope.clone();
            Box::pin(async move { Ok(admitted_context(&request, &scope)) })
        }
    }

    struct WaitingProjection;

    impl CodeGraphProjectionReadPort for WaitingProjection {
        fn open<'a>(&'a self, request: CodeGraphReadRequest<'a>) -> CodeGraphReadFuture<'a> {
            Box::pin(async move {
                request
                    .live_cancellation
                    .expect("dashboard acquisition binds live cancellation")
                    .cancelled()
                    .await;
                std::future::pending::<Result<VerifiedCodeGraphRead, CodeGraphReadError>>().await
            })
        }
    }

    struct DelayedProjection {
        delay: Duration,
    }

    impl CodeGraphProjectionReadPort for DelayedProjection {
        fn open<'a>(&'a self, _request: CodeGraphReadRequest<'a>) -> CodeGraphReadFuture<'a> {
            let delay = self.delay;
            Box::pin(async move {
                tokio::time::sleep(delay).await;
                panic!("projection wait must end through the deadline");
            })
        }
    }

    fn control(
        cancellation: CancellationSignal,
        observed_at: UtcMicros,
        deadline_at: UtcMicros,
    ) -> DashboardHttpRequestControlV1 {
        DashboardHttpRequestControlV1::test_fixture_with(
            "dashboard-shared-acquisition",
            cancellation,
            observed_at,
            deadline_at,
        )
    }

    #[tokio::test]
    async fn missing_authority_remains_a_typed_registry_missing_error() {
        let fixture =
            DashboardStateFixture::open("project.dashboard-shared-missing-registry").await;
        let control = control(
            CancellationSignal::active("cancel.dashboard-shared-missing").expect("cancel"),
            UtcMicros(1),
            UtcMicros(i64::MAX),
        );

        let error = admitted_graph(&fixture.state, &control, CallableCodeOperationKind::Facets)
            .await
            .expect_err("missing authority must be typed");
        assert_eq!(error, CodeGraphReadError::MissingRegistry);
    }

    #[tokio::test]
    async fn live_cancellation_reaches_the_shared_projection_wait() {
        let mut fixture =
            DashboardStateFixture::open("project.dashboard-shared-cancellation").await;
        let scope = scope("dashboard-shared-cancellation");
        fixture.state.code_graph_read_admission = Some(Arc::new(ImmediateAdmission {
            scope: scope.clone(),
        }));
        fixture.state.code_graph_projection_read_port = Some(Arc::new(WaitingProjection));
        let cancellation =
            CancellationSignal::active("cancel.dashboard-shared-cancellation").expect("cancel");
        let control = control(cancellation.clone(), UtcMicros(1), UtcMicros(i64::MAX));
        let open = admitted_graph(
            &fixture.state,
            &control,
            CallableCodeOperationKind::ExactOccurrence,
        );
        let cancel = async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            cancellation.cancel(now_micros());
        };

        let (result, _) = tokio::join!(open, cancel);
        assert_eq!(
            result.expect_err("cancelled open"),
            CodeGraphReadError::Cancelled
        );
    }

    #[tokio::test]
    async fn deadline_is_rechecked_after_the_projection_wait() {
        let mut fixture = DashboardStateFixture::open("project.dashboard-shared-deadline").await;
        let scope = scope("dashboard-shared-deadline");
        fixture.state.code_graph_read_admission = Some(Arc::new(ImmediateAdmission {
            scope: scope.clone(),
        }));
        fixture.state.code_graph_projection_read_port = Some(Arc::new(DelayedProjection {
            delay: Duration::from_millis(80),
        }));
        let cancellation =
            CancellationSignal::active("cancel.dashboard-shared-deadline").expect("cancel");
        let observed_at = now_micros();
        let deadline =
            Deadline::new(UtcMicros(observed_at.0.saturating_add(20_000))).expect("deadline");
        let control = control(cancellation, observed_at, deadline.expires_at);

        let error = admitted_graph(&fixture.state, &control, CallableCodeOperationKind::Facets)
            .await
            .expect_err("deadline open");
        assert_eq!(error, CodeGraphReadError::TimedOut);
    }
}
