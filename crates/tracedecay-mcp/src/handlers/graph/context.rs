//! `tracedecay_context`: ranked search matches, their graph neighborhood,
//! code blocks, and scoped memory, assembled for one task.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::Value;
use tracedecay_code_index::graph_projection::CodeGraphSymbolSummaryV1;
use tracedecay_contracts::graph_tool::{GraphToolCompletionV1, GraphToolResultV1};
use tracedecay_contracts::retrieval::{
    ContextCodeBlockV1, ContextLexicalAnchorV1, ContextModeV1, ContextPathSourceOmissionV1,
    ContextPathSourceV1, ContextRelatedOmissionV1, ContextResultV1, ContextRetrievalPlanV1,
    ContextRetrievalRouteV1, ContextSearchMatchV1, ContextStageV1, ContextSurfaceRequestV1,
    LexicalAnchorDropReasonV1, PrimitiveSymbolLocationV1,
};
use tracedecay_contracts::{
    CancellationSignal, InvocationAnalyticsV1, RequestAdmission, RequestContext, now_micros,
};
use tracedecay_domain::errors::Result;
use tracedecay_domain::{
    ExactClass, MAX_CHUNK_TEXT_BYTES, RankedCandidate, RelationEdgeKindV1, RetrieverKind,
};
use tracedecay_query::retrieval::lexical::{
    LexicalRouteKindV1, preferred_symbol_tokens, task_is_name_shaped,
};

use crate::McpToolContext;
use crate::analysis::line_number_at;
#[cfg(test)]
use crate::context_headings::CONTEXT_SEEN_NODE_IDS_LABEL;
use crate::handlers::dependency_hints;
use crate::handlers::support::{decode_primitive_request, unique_file_paths};
use crate::handlers::token_budget::{SectionCut, cut, estimated_tokens, quotas, trim_section};

use super::context_markdown::verified_plan_context;
use super::context_path::{
    ContextCallPathProjection, context_call_path, mark_path_source_budget_omissions,
    validate_call_path,
};
use super::context_support::{
    ContextMemoryOutcome, context_memory_analytics, context_memory_options, context_memory_outcome,
    context_memory_read_control, context_memory_stage,
};
use super::lexical_routing;
use super::primitive_surface::{
    search_coverage as primitive_search_coverage, symbol_location as primitive_symbol_location,
};
use super::search::execute_code_index_search;
use super::search_evidence::{
    bind_verified_graph_to_search, graph_symbol_for_display, race_primary_search_with_graph,
};
use super::search_freshness::{
    ServedGenerationV1, lanes_under_scheduler_freshness, search_freshness,
    worktree_freshness_from_payload,
};
use super::verified::CODE_SYMBOL_EVIDENCE_PREFIX;
use super::{graph_symbol_paths, required_graph_file_path, user_line};

#[cfg(test)]
use super::context_support::{context_markdown_lane_preview, context_memory_section};

/// Edge rows each direction of the related-symbol walk reads across all
/// selected symbols. The walk takes each neighbor from its edge row and
/// ranks it from the catalog without reading a symbol entity, so it covers
/// a hub's neighborhood before the `max_nodes` cut; past this many rows the
/// omission reports its total as a lower bound.
const CONTEXT_RELATED_WALK_ROWS: usize = 4_096;

fn context_occurrence_key(node_id: &str) -> &str {
    node_id
        .strip_prefix(CODE_SYMBOL_EVIDENCE_PREFIX)
        .unwrap_or(node_id)
}

struct ContextCodeHydration {
    include_code: bool,
    max_code_blocks: usize,
    path_nodes: HashSet<String>,
    graph_admission: Option<(RequestContext, CancellationSignal)>,
}

impl ContextCodeHydration {
    fn is_path_node(&self, node_id: &str) -> bool {
        self.path_nodes.contains(context_occurrence_key(node_id))
    }

    fn allows(&self, ctx: &McpToolContext<'_>, node_id: &str, served: usize) -> bool {
        if !self.include_code || served >= self.max_code_blocks || self.is_path_node(node_id) {
            return false;
        }
        let now = now_micros();
        !ctx.cancellation()
            .is_some_and(CancellationSignal::is_cancelled)
            && !ctx
                .deadline()
                .is_some_and(|deadline| deadline.is_elapsed_at(now))
            && self
                .graph_admission
                .as_ref()
                .is_none_or(|(request, cancellation)| {
                    !cancellation.is_cancelled()
                        && matches!(request.admission_at(now), RequestAdmission::Admitted)
                })
    }
}

/// Related symbols rank by the best edge kind joining them to a selected
/// symbol, lower first: behavior (calls), then the type hierarchy
/// (implements, extends), then signatures (`type_of`, returns, receives),
/// then looser references (uses, annotates), then containment.
fn context_related_kind_rank(kind: RelationEdgeKindV1) -> u8 {
    match kind {
        RelationEdgeKindV1::Calls => 0,
        RelationEdgeKindV1::Implements => 1,
        RelationEdgeKindV1::Extends => 2,
        RelationEdgeKindV1::TypeOf => 3,
        RelationEdgeKindV1::Returns => 4,
        RelationEdgeKindV1::Receives => 5,
        RelationEdgeKindV1::Uses => 6,
        RelationEdgeKindV1::Annotates => 7,
        RelationEdgeKindV1::Contains => 8,
    }
}

#[derive(Default)]
struct ContextGraphProjection {
    selected: Vec<CodeGraphSymbolSummaryV1>,
    related: Vec<CodeGraphSymbolSummaryV1>,
    related_omission: Option<ContextRelatedOmissionV1>,
    code_blocks: Vec<ContextCodeBlockV1>,
    /// Selected symbols whose attested window is only part of the
    /// declaration.
    oversized: Vec<CodeGraphSymbolSummaryV1>,
    touched_files: Vec<String>,
    /// Selected symbols whose search display attested a whole-declaration
    /// code window. Drives the code stage's admitted/truncated accounting so a
    /// catalog-ready projection uses the same eligibility as search
    /// hydration instead of raw selected-symbol count.
    code_sites: usize,
}

/// Whether only the graph lane ranked this candidate. Such a candidate is a
/// neighbor of the task's matches, not a match; context ranks the neighbors
/// of its matches itself.
fn graph_lane_only(ranked: &RankedCandidate) -> bool {
    let contributions = &ranked.candidate.contributions;
    !contributions.is_empty()
        && contributions
            .iter()
            .all(|contribution| contribution.retriever == RetrieverKind::Graph)
}

fn context_search_matches(
    complete: &tracedecay_query::code_search::CodeIndexSearchCompletedV1,
    scope_prefix: Option<&str>,
) -> Vec<ContextSearchMatchV1> {
    complete
        .ordered_candidates
        .iter()
        .filter(|ranked| !graph_lane_only(ranked))
        .filter_map(|ranked| {
            let display = complete
                .display_by_anchor
                .get(&ranked.candidate.anchor_id)?;
            if scope_prefix.is_some_and(|prefix| !display.path.starts_with(prefix)) {
                return None;
            }
            let exact_class = match ranked.candidate.exact_class {
                ExactClass::ExactMessage => "exact_message",
                ExactClass::ExactLiteralPhrase => "exact_literal_phrase",
                ExactClass::Approximate => "approximate",
            };
            Some(ContextSearchMatchV1 {
                anchor_id: ranked.candidate.anchor_id.as_str().to_owned(),
                name: display.name.clone(),
                qualified_name: display.qualified_name.clone(),
                kind: display.kind.clone(),
                file: display.path.clone(),
                exact_class: exact_class.to_owned(),
                rank: ranked.final_ordinal.saturating_add(1),
                utility_micros: ranked.candidate.utility_micros,
                anchors: match_anchors(complete, ranked),
            })
        })
        .collect()
}

/// Each anchor whose route ranked `ranked`, once, in route order: one anchor
/// can rank a site through several of its fields.
fn match_anchors(
    complete: &tracedecay_query::code_search::CodeIndexSearchCompletedV1,
    ranked: &RankedCandidate,
) -> Vec<String> {
    let mut anchors = Vec::<String>::new();
    for route_match in complete
        .lexical_routes
        .matches_by_anchor
        .get(&ranked.candidate.anchor_id)
        .into_iter()
        .flatten()
    {
        if let LexicalRouteKindV1::Anchor { anchor } = &route_match.route
            && !anchors.iter().any(|seen| seen == anchor.as_str())
        {
            anchors.push(anchor.as_str().to_owned());
        }
    }
    anchors
}

/// Each display's serving-lane-attested site, keyed by its anchor's wire
/// form so search-match hydration can resolve them without a second
/// display lookup.
fn context_search_sites(
    complete: &tracedecay_query::code_search::CodeIndexSearchCompletedV1,
) -> HashMap<String, tracedecay_query::code_search::CodeIndexSearchSiteV1> {
    complete
        .display_by_anchor
        .iter()
        .filter_map(|(anchor, display)| {
            display
                .site
                .clone()
                .map(|site| (anchor.as_str().to_owned(), site))
        })
        .collect()
}

/// The kernel's per-anchor receipts in the context wire shape, counted
/// against the search matches this context carries: a served site outside
/// `scope_prefix` is dropped as out of scope.
fn context_lexical_anchors(
    complete: &tracedecay_query::code_search::CodeIndexSearchCompletedV1,
    scope_prefix: Option<&str>,
) -> Vec<ContextLexicalAnchorV1> {
    let mut receipt = complete.lexical_routes.clone();
    if let Some(prefix) = scope_prefix {
        receipt.reconcile_served(|site| {
            complete
                .display_by_anchor
                .get(site)
                .filter(|display| !display.path.starts_with(prefix))
                .map(|_| LexicalAnchorDropReasonV1::OutOfScope)
        });
    }
    receipt
        .anchors
        .iter()
        .map(lexical_routing::anchor_outcome)
        .collect()
}

fn context_graph_projection(
    ctx: &McpToolContext<'_>,
    graph: &tracedecay_graph_query::VerifiedGraphQuery,
    complete: &tracedecay_query::code_search::CodeIndexSearchCompletedV1,
    scope_prefix: Option<&str>,
    max_nodes: usize,
    code_hydration: &ContextCodeHydration,
) -> Result<ContextGraphProjection> {
    let mut selected = Vec::new();
    let mut selected_sites = Vec::new();
    for ranked in complete
        .ordered_candidates
        .iter()
        .filter(|ranked| !graph_lane_only(ranked))
    {
        let Some(display) = complete.display_by_anchor.get(&ranked.candidate.anchor_id) else {
            continue;
        };
        if scope_prefix.is_some_and(|prefix| !display.path.starts_with(prefix)) {
            continue;
        }
        let Some(candidate) = graph_symbol_for_display(graph, display)? else {
            continue;
        };
        if !selected
            .iter()
            .any(|existing: &CodeGraphSymbolSummaryV1| existing.occurrence == candidate.occurrence)
        {
            selected.push(candidate);
            selected_sites.push(display.site.clone());
        }
    }
    let seeds = selected
        .iter()
        .map(|symbol| symbol.occurrence.clone())
        .collect::<Vec<_>>();
    let (related, related_omission) = if seeds.is_empty() {
        (Vec::new(), None)
    } else {
        let ranked = graph.ranked_neighbors(
            &seeds,
            context_related_kind_rank,
            CONTEXT_RELATED_WALK_ROWS,
            max_nodes,
        )?;
        let omitted = ranked.total.saturating_sub(ranked.neighbors.len());
        let omission = (omitted > 0 || ranked.walk_truncated).then_some(ContextRelatedOmissionV1 {
            total: ranked.total,
            omitted,
            total_is_lower_bound: ranked.walk_truncated,
        });
        (ranked.neighbors, omission)
    };

    let mut all_symbols = selected.clone();
    all_symbols.extend(related.iter().cloned());
    let touched_files = graph_symbol_paths(&all_symbols)?;
    let mut code_blocks = Vec::new();
    let mut oversized = Vec::new();
    let mut code_sites = 0_usize;
    if code_hydration.include_code {
        let mut sanitized_by_path = HashMap::<String, Option<String>>::new();
        for (symbol, site) in selected.iter().zip(selected_sites.iter()) {
            if code_hydration.is_path_node(symbol.occurrence.as_str()) {
                continue;
            }
            if site
                .as_ref()
                .and_then(tracedecay_query::code_search::CodeIndexSearchSiteV1::code_window)
                .is_none()
            {
                continue;
            }
            // Chunking splits a declaration over the chunk ceiling into
            // several windows, none of which is the declaration.
            if symbol
                .binding
                .as_ref()
                .and_then(|binding| binding.source_span)
                .is_some_and(|declaration| declaration.len() > MAX_CHUNK_TEXT_BYTES as u64)
            {
                oversized.push(symbol.clone());
                continue;
            }
            code_sites += 1;
            if code_hydration.allows(ctx, symbol.occurrence.as_str(), code_blocks.len()) {
                let file_path = required_graph_file_path(symbol)?;
                if let Some((start_line, end_line, code)) =
                    serve_site_code(ctx, file_path, site.as_ref(), &mut sanitized_by_path)
                {
                    code_blocks.push(ContextCodeBlockV1 {
                        node_id: symbol.occurrence.as_str().to_owned(),
                        file: file_path.to_owned(),
                        start_line: user_line(start_line),
                        end_line: user_line(end_line),
                        code,
                    });
                }
            }
        }
    }
    Ok(ContextGraphProjection {
        selected,
        related,
        related_omission,
        code_blocks,
        oversized,
        touched_files,
        code_sites,
    })
}

struct SearchMatchHydration {
    symbols: Vec<PrimitiveSymbolLocationV1>,
    code_blocks: Vec<ContextCodeBlockV1>,
    touched_files: Vec<String>,
    /// Matches carrying an attested site: the candidates the code stage
    /// could have served. Drives the stage's admitted/truncated accounting
    /// instead of raw match count, so file hits and unsited matches cannot
    /// mark complete output truncated.
    code_sites: usize,
}

/// `path`'s sanitized bytes under the same source-shape rule the
/// doc-coverage lane reads with. Artifact windows index these bytes; a
/// file that cannot be read or refuses sanitization has no window to
/// serve.
fn sanitized_match_source(ctx: &McpToolContext<'_>, path: &str) -> Option<String> {
    let raw = std::fs::read(ctx.project_root().join(path)).ok()?;
    let shape = match path.rsplit('.').next() {
        Some("json" | "toml" | "yaml" | "yml") => {
            tracedecay_privacy::CodeSourceShapeV1::StructuredData
        }
        _ => tracedecay_privacy::CodeSourceShapeV1::CodeOrProse,
    };
    let (bytes, _receipt) = tracedecay_privacy::sanitize_code_source_bytes(&raw, shape)
        .ok()?
        .into_parts();
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// The 0-based inclusive line extent an artifact window serves over the
/// file's current sanitized `source`, plus the attested code text. The
/// range must still carry the admitted bytes verbatim: a file that
/// drifted since extraction has no attested site to serve.
fn artifact_window_site(
    source: &str,
    window: &tracedecay_query::code_search::CodeIndexSearchWindowV1,
) -> Option<(u32, u32, String)> {
    let bytes = source.as_bytes();
    let start = usize::try_from(window.source_span.start_byte).ok()?;
    let end = usize::try_from(window.source_span.end_byte).ok()?;
    if start >= end {
        return None;
    }
    let slice = bytes.get(start..end)?;
    if slice != window.sanitized_text.as_str().as_bytes() {
        return None;
    }
    // Body chunks absorb the blank lines that follow a declaration; the
    // served block ends at its last non-blank byte.
    let code = window.sanitized_text.as_str().trim_end();
    if code.is_empty() {
        return None;
    }
    let start_line = line_number_at(source, start).saturating_sub(1);
    let end_line = line_number_at(source, start + code.len() - 1).saturating_sub(1);
    Some((start_line, end_line, code.to_owned()))
}

/// Verified code for `path` from the site's attested window, or `None`
/// when the site has no window or the live file no longer matches it.
fn serve_site_code(
    ctx: &McpToolContext<'_>,
    path: &str,
    site: Option<&tracedecay_query::code_search::CodeIndexSearchSiteV1>,
    sanitized_by_path: &mut HashMap<String, Option<String>>,
) -> Option<(u32, u32, String)> {
    let window = site?.code_window()?;
    let source = sanitized_by_path
        .entry(path.to_owned())
        .or_insert_with(|| sanitized_match_source(ctx, path))
        .as_deref()?;
    artifact_window_site(source, window)
}

/// Lineage attests the declaration's rows. A window must cover those rows
/// and their non-whitespace bytes; equal line numbers alone do not prove
/// that a window ending halfway through a one-line body is complete.
fn whole_symbol_window_site(
    source: &str,
    window: &tracedecay_query::code_search::CodeIndexSearchWindowV1,
    declaration_start: u32,
    declaration_end: u32,
) -> Option<(u32, u32, String)> {
    let block = artifact_window_site(source, window)?;
    if block.0 > declaration_start || block.1 < declaration_end {
        return None;
    }
    let start = usize::try_from(window.source_span.start_byte).ok()?;
    let end = start.checked_add(block.2.len())?;
    let before = source.get(..start)?.rsplit('\n').next()?;
    let after = source.get(end..)?.split('\n').next()?;
    (before.trim().is_empty() && after.trim().is_empty()).then_some(block)
}

/// Symbols and code from search matches when the graph catalog cannot
/// resolve them. Locations and code come only from the site the serving
/// lane attested for each match: lineage rows attest declaration extent,
/// and a byte-verified window must cover it before serving symbol code.
/// An artifact window alone supplies only file code. Missing declaration
/// authority reports unavailable fields rather than window coordinates,
/// and a file hit names no symbol location.
fn hydrate_context_from_search_matches(
    ctx: &McpToolContext<'_>,
    search_matches: &[ContextSearchMatchV1],
    sites: &HashMap<String, tracedecay_query::code_search::CodeIndexSearchSiteV1>,
    code_hydration: &ContextCodeHydration,
) -> SearchMatchHydration {
    let mut symbols = Vec::new();
    let mut code_blocks = Vec::new();
    let mut sanitized_by_path = HashMap::<String, Option<String>>::new();
    let mut touched_files = Vec::new();
    let mut code_sites = 0_usize;
    for search_match in search_matches {
        if !touched_files.iter().any(|path| path == &search_match.file) {
            touched_files.push(search_match.file.clone());
        }
        let site = sites.get(&search_match.anchor_id);
        // Only a match carrying a code-capable site counts as a
        // candidate the code stage could serve.
        if !code_hydration.is_path_node(&search_match.anchor_id)
            && site
                .and_then(tracedecay_query::code_search::CodeIndexSearchSiteV1::code_window)
                .is_some()
        {
            code_sites += 1;
        }
        // A byte window alone attests no declaration extent. Keep lexical
        // matches visible while that authority is unavailable, without
        // presenting a body piece as the whole symbol.
        let needs_code = code_hydration.allows(ctx, &search_match.anchor_id, code_blocks.len());
        let verified_window = if needs_code {
            match site {
                Some(tracedecay_query::code_search::CodeIndexSearchSiteV1::SymbolLines {
                    start_line,
                    end_line,
                    code_window: Some(window),
                }) => sanitized_by_path
                    .entry(search_match.file.clone())
                    .or_insert_with(|| sanitized_match_source(ctx, &search_match.file))
                    .as_deref()
                    .and_then(|source| {
                        whole_symbol_window_site(source, window, *start_line, *end_line)
                    }),
                Some(tracedecay_query::code_search::CodeIndexSearchSiteV1::ArtifactWindow(_))
                    if search_match.kind == "file" =>
                {
                    serve_site_code(ctx, &search_match.file, site, &mut sanitized_by_path)
                }
                _ => None,
            }
        } else {
            None
        };
        let mut attested_lines = None;
        match site {
            Some(tracedecay_query::code_search::CodeIndexSearchSiteV1::SymbolLines {
                start_line,
                end_line,
                ..
            }) => {
                attested_lines = Some((*start_line, *end_line));
            }
            Some(tracedecay_query::code_search::CodeIndexSearchSiteV1::ArtifactWindow(_))
            | None => {}
        }
        let node_id = search_match.anchor_id.clone();
        // A file hit names no symbol location; it stays visible in
        // search_matches and touched_files instead of inventing one.
        if search_match.kind != "file" {
            let (start_line, end_line, unavailable_fields) = match attested_lines {
                Some((start_line, end_line)) => (
                    user_line(start_line),
                    user_line(end_line),
                    vec!["attrs_start_line".to_owned()],
                ),
                None => (
                    0,
                    0,
                    vec![
                        "start_line".to_owned(),
                        "end_line".to_owned(),
                        "attrs_start_line".to_owned(),
                    ],
                ),
            };
            symbols.push(PrimitiveSymbolLocationV1 {
                node_id: node_id.clone(),
                name: search_match.name.clone(),
                qualified_name: search_match.qualified_name.clone(),
                kind: search_match.kind.clone(),
                file: search_match.file.clone(),
                start_line,
                end_line,
                unavailable_fields,
            });
        }
        if let Some((start_line, end_line, code)) = verified_window {
            code_blocks.push(ContextCodeBlockV1 {
                node_id,
                file: search_match.file.clone(),
                start_line: user_line(start_line),
                end_line: user_line(end_line),
                code,
            });
        }
    }
    SearchMatchHydration {
        symbols,
        code_blocks,
        touched_files,
        code_sites,
    }
}

#[tracing::instrument(name = "mcp.graph.context.total", level = "trace", skip_all)]
pub async fn compute_context<G, F>(
    ctx: &McpToolContext<'_>,
    open_graph: G,
    args: Value,
    scope_prefix: Option<&str>,
) -> Result<GraphToolCompletionV1>
where
    G: Fn() -> F,
    F: Future<Output = Result<tracedecay_graph_query::VerifiedGraphQuery>>,
{
    let search_executor = ctx.code_index_search_executor();
    let search_authority = ctx.code_index_search_authority();
    let deadline = ctx.deadline().cloned();
    let cancellation = ctx.cancellation().cloned();
    let request: ContextSurfaceRequestV1 = decode_primitive_request(&args, "tracedecay_context")?;
    let call_path_request = request
        .call_path
        .as_ref()
        .map(validate_call_path)
        .transpose()?;
    let require_call_path = call_path_request.is_some();
    let task = request.task.as_str();
    let mode = request.mode.unwrap_or(ContextModeV1::Explore);
    let max_nodes = request
        .max_nodes
        .map_or(20, |value| value.clamp(1, 200) as usize);
    let include_code = request.include_code.unwrap_or(false);
    let max_code_blocks = request
        .max_code_blocks
        .map_or(5, |value| value.clamp(1, 20) as usize);
    let prefer_symbol = request
        .prefer_symbol
        .unwrap_or_else(|| task_is_name_shaped(task));
    let lexical_routing = lexical_routing::routing_from_parts(
        request.lexical_anchors.clone().unwrap_or_default(),
        Some(prefer_symbol),
    )?
    .with_task_identifiers(task);
    let requested_anchors: Vec<String> = lexical_routing
        .anchors
        .iter()
        .map(|anchor| anchor.as_str().to_owned())
        .collect();
    let memory_options = context_memory_options(&args);
    let memory_read_control =
        context_memory_read_control(&memory_options, deadline.as_ref(), cancellation.as_ref())?;
    // Graph enrichment is optional unless the caller asks for source bodies
    // or an exact call path.
    // That request waits for graph admission under the same deadline and
    // cancellation as search; ordinary lexical/exact retrieval stays independent.
    let search = execute_code_index_search(
        search_executor,
        tracedecay_query::code_search::CodeIndexSearchRequestV1 {
            project_root: ctx.project_root().to_path_buf(),
            query: task.to_owned(),
            source_revision: None,
            source_tree: None,
            source_reference: None,
            limit: max_nodes,
            cursor: None,
            lexical_routing,
            authority: search_authority.cloned(),
            deadline,
            cancellation,
        },
    );
    let memory = context_memory_outcome(ctx, task, &memory_options, memory_read_control.as_ref());
    let graph_refused_early = AtomicBool::new(false);
    let graph = async {
        let graph = open_graph().await;
        graph_refused_early.store(graph.is_err(), Ordering::Relaxed);
        graph
    };
    let search_and_graph = async {
        if require_call_path {
            // Exact endpoints can be answered even if task search has no
            // matches or is unavailable. Both reads retain their admitted
            // deadline and cancellation.
            tokio::join!(search, graph)
        } else {
            race_primary_search_with_graph(search, graph, false, None, include_code).await
        }
    };
    let ((outcome, graph), memory_outcome) = tokio::join!(search_and_graph, memory);
    // A graph open refused while search was still waiting for a restart's
    // retained generation to seat saw the unseated graph; a complete search
    // proves that seat, so the graph is read again rather than answered empty.
    let graph = match (&outcome, graph) {
        (tracedecay_query::code_search::CodeIndexSearchOutcomeV1::Complete(_), Err(_))
            if graph_refused_early.load(Ordering::Relaxed) =>
        {
            open_graph().await
        }
        (_, graph) => graph,
    };
    // Read after the search settles: the verdict must describe the scheduler
    // state at serve time, not a snapshot taken before the lanes ran.
    let freshness_payload = ctx.freshness().await;
    let worktree_freshness = worktree_freshness_from_payload(freshness_payload.as_ref());
    let (
        complete,
        code_generation,
        coverage,
        freshness,
        search_matches,
        lexical_anchors,
        search_sites,
    ) = match outcome {
        tracedecay_query::code_search::CodeIndexSearchOutcomeV1::Complete(complete) => {
            let search_matches = context_search_matches(&complete, scope_prefix);
            let search_sites = context_search_sites(&complete);
            let lexical_anchors = context_lexical_anchors(&complete, scope_prefix);
            let code_generation = Some(complete.code_generation.clone());
            let lanes = lanes_under_scheduler_freshness(
                complete.coverage.clone(),
                &complete.code_generation,
                &worktree_freshness,
            );
            let coverage = primitive_search_coverage(&lanes);
            let freshness = search_freshness(
                ServedGenerationV1::Served(&complete.code_generation),
                &lanes,
                &worktree_freshness,
            );
            (
                Some(complete),
                code_generation,
                coverage,
                freshness,
                search_matches,
                lexical_anchors,
                search_sites,
            )
        }
        tracedecay_query::code_search::CodeIndexSearchOutcomeV1::Unavailable(unavailable) => (
            None,
            unavailable.code_generation,
            primitive_search_coverage(&unavailable.coverage),
            search_freshness(
                ServedGenerationV1::Unavailable {
                    reason: unavailable.reason.as_str(),
                },
                &unavailable.coverage,
                &worktree_freshness,
            ),
            Vec::new(),
            requested_anchors
                .iter()
                .map(|anchor| ContextLexicalAnchorV1::NotServed {
                    anchor: anchor.clone(),
                })
                .collect(),
            HashMap::new(),
        ),
    };
    let graph = match complete.as_ref() {
        Some(complete) => bind_verified_graph_to_search(graph, &complete.code_generation),
        None => graph,
    };
    let path_projection = if let Some(path_request) = call_path_request {
        let unavailable = graph
            .as_ref()
            .err()
            .map(dependency_hints::unavailable_evidence);
        Some(
            context_call_path(
                ctx,
                graph.as_ref().ok(),
                unavailable.as_ref(),
                path_request,
                scope_prefix,
                freshness_payload.as_ref(),
                include_code.then_some(max_code_blocks),
            )
            .await,
        )
    } else {
        None
    };
    // Source admission remains live after the interruptible path read. A
    // cancellation or expiry must not fall through to an ordinary file read,
    // and a path body must never be read again through a weaker search window.
    let code_hydration = ContextCodeHydration {
        include_code,
        max_code_blocks,
        path_nodes: path_projection
            .iter()
            .flat_map(ContextCallPathProjection::nodes)
            .map(|node| node.symbol.node_id.clone())
            .collect(),
        graph_admission: graph.as_ref().ok().map(|graph| {
            (
                graph.request_context().clone(),
                graph.cancellation_signal().clone(),
            )
        }),
    };
    // Preserve the path's metered reads even if later neighborhood
    // enrichment refuses and releases its query.
    let path_cost = path_projection
        .as_ref()
        .and(graph.as_ref().ok())
        .map(tracedecay_graph_query::VerifiedGraphQuery::read_cost);
    let (graph, mut projection, verified_graph_evidence, graph_stage) =
        match (graph, complete.as_ref()) {
            (Ok(graph), Some(complete)) => {
                let match_result = {
                    let _span = tracing::trace_span!("mcp.graph.context.graph").entered();
                    context_graph_projection(
                        ctx,
                        &graph,
                        complete,
                        scope_prefix,
                        max_nodes,
                        &code_hydration,
                    )
                };
                match match_result {
                    Ok(projection) => {
                        let stage =
                            ContextStageV1::ran(max_nodes, projection.selected.len(), false);
                        (Some(graph), projection, None, stage)
                    }
                    Err(error) => (
                        None,
                        ContextGraphProjection::default(),
                        Some(dependency_hints::unavailable_evidence(&error)),
                        ContextStageV1::Unavailable,
                    ),
                }
            }
            (Ok(graph), None) => (
                Some(graph),
                ContextGraphProjection::default(),
                None,
                ContextStageV1::Skipped,
            ),
            (Err(error), _) => (
                None,
                ContextGraphProjection::default(),
                Some(dependency_hints::unavailable_evidence(&error)),
                ContextStageV1::Unavailable,
            ),
        };
    // Search already ranked the sites. When the catalog is still warming,
    // name lookup admits nothing; hydrate symbols and code from the lanes'
    // attested sites instead of answering an empty success.
    let search_hydration =
        (projection.selected.is_empty() && !search_matches.is_empty()).then(|| {
            hydrate_context_from_search_matches(
                ctx,
                &search_matches,
                &search_sites,
                &code_hydration,
            )
        });
    if let Some(hydrated) = search_hydration.as_ref() {
        if include_code && projection.code_blocks.is_empty() {
            projection.code_blocks.clone_from(&hydrated.code_blocks);
        }
        projection.touched_files = unique_file_paths(
            projection
                .touched_files
                .iter()
                .map(String::as_str)
                .chain(hydrated.touched_files.iter().map(String::as_str)),
        );
    }
    let ordinary_code_eligible = search_hydration
        .as_ref()
        .map_or(projection.code_sites, |hydrated| hydrated.code_sites);
    let ordinary_code_ids = projection
        .code_blocks
        .iter()
        .map(|block| context_occurrence_key(&block.node_id).to_owned())
        .collect::<HashSet<_>>();
    let mut path_code_requested = false;
    let mut path_code_limited = false;
    let call_path = path_projection.map(|mut path| {
        path_code_requested = include_code && !code_hydration.path_nodes.is_empty();
        path_code_limited = path.nodes().iter().any(|node| {
            matches!(
                node.source,
                ContextPathSourceV1::Omitted {
                    reason: ContextPathSourceOmissionV1::CodeBlockLimit,
                }
            )
        });
        projection
            .touched_files
            .extend(path.nodes().iter().map(|node| node.symbol.file.clone()));
        // The connecting declarations have first claim on the source budget.
        path.code.append(&mut projection.code_blocks);
        path.code.truncate(max_code_blocks);
        projection.code_blocks = path.code;
        path.result
    });
    let ordinary_code_served = projection
        .code_blocks
        .iter()
        .filter(|block| ordinary_code_ids.contains(context_occurrence_key(&block.node_id)))
        .count();
    let retrieval = ContextRetrievalPlanV1 {
        search: match complete.as_ref() {
            Some(complete) => ContextStageV1::ran(
                max_nodes,
                search_matches.len(),
                complete.next_cursor.is_some(),
            ),
            None => ContextStageV1::Unavailable,
        },
        graph: graph_stage,
        related: if projection.selected.is_empty() {
            ContextStageV1::Skipped
        } else {
            ContextStageV1::ran(
                max_nodes,
                projection.related.len(),
                projection.related_omission.is_some(),
            )
        },
        // Eligible code candidates are window-bearing attested sites —
        // hydration's search matches, or the graph-selected symbols'
        // matching search displays — never raw selected-symbol or
        // search-match count. When no candidate could be served the
        // stage is a typed unavailable, not an empty `ran`.
        code: if !include_code {
            ContextStageV1::NotRequested
        } else if projection.code_blocks.is_empty() {
            if ordinary_code_eligible == 0 && !path_code_requested {
                ContextStageV1::Skipped
            } else {
                ContextStageV1::Unavailable
            }
        } else {
            ContextStageV1::ran(
                max_code_blocks,
                projection.code_blocks.len(),
                ordinary_code_eligible > ordinary_code_served || path_code_limited,
            )
        },
        memory: ContextStageV1::NotRequested,
    };
    let ContextMemoryOutcome {
        hits: memory_matches,
        graph_coverage: memory_graph_coverage,
        error: memory_matches_error,
    } = memory_outcome;
    let symbols = if let Some(hydrated) = search_hydration {
        hydrated.symbols
    } else {
        projection
            .selected
            .iter()
            .map(primitive_symbol_location)
            .collect::<Result<Vec<_>>>()?
    };
    let related_symbols = projection
        .related
        .iter()
        .map(primitive_symbol_location)
        .collect::<Result<Vec<_>>>()?;
    let oversized_symbols = projection
        .oversized
        .iter()
        .map(primitive_symbol_location)
        .collect::<Result<Vec<_>>>()?;
    let plan = match (mode, graph.as_ref()) {
        (ContextModeV1::Plan, Some(graph)) => {
            Some(verified_plan_context(graph, &projection.selected)?)
        }
        _ => None,
    };
    let touched_files = unique_file_paths(
        projection.touched_files.iter().map(String::as_str).chain(
            search_matches
                .iter()
                .map(|search_match| search_match.file.as_str()),
        ),
    );
    let analytics = InvocationAnalyticsV1 {
        context_memory: Some(context_memory_analytics(
            &memory_options,
            &memory_matches,
            memory_matches_error.as_deref(),
        )),
        pr_context: None,
        source_read_receipts: Vec::new(),
    };
    let retrieval = ContextRetrievalPlanV1 {
        memory: context_memory_stage(
            &memory_options,
            &memory_matches,
            memory_matches_error.as_deref(),
        ),
        ..retrieval
    };
    let cost = graph
        .as_ref()
        .map(tracedecay_graph_query::VerifiedGraphQuery::read_cost)
        .or(path_cost);
    // Mirror the lexical planner's admission rule: a name preference only
    // becomes a served name route when at least one eligible symbol token
    // survives normalization and the stoplist.
    let route = if prefer_symbol && !preferred_symbol_tokens(task).is_empty() {
        ContextRetrievalRouteV1::Name
    } else {
        ContextRetrievalRouteV1::Prose
    };
    let budget_tokens = request.budget_tokens;
    let mut result = ContextResultV1 {
        task: request.task,
        route,
        mode,
        freshness,
        code_generation,
        search_matches,
        lexical_anchors,
        symbols,
        related_symbols,
        related_omission: projection.related_omission,
        code: projection.code_blocks,
        call_path,
        oversized_symbols,
        coverage,
        memory_matches,
        memory_graph_coverage,
        memory_matches_error,
        verified_graph_evidence,
        plan,
        retrieval,
        token_budget: None,
    };
    if let Some(budget) = budget_tokens {
        apply_context_token_budget(&mut result, budget)?;
    }
    Ok(GraphToolCompletionV1 {
        result: GraphToolResultV1::Context(Box::new(result)),
        touched_files,
        code_graph: None,
        analytics: Some(analytics),
        cost,
    })
}

fn apply_context_token_budget(result: &mut ContextResultV1, budget: u32) -> Result<()> {
    // A partial chain would misrepresent the connection. Reserve the whole
    // bounded path, including the longer source-omission receipts a cut may
    // require, before allocating the ranked sections' quotas.
    let path_reserved = result
        .call_path
        .as_ref()
        .map(|path| {
            let mut with_omissions = path.clone();
            mark_path_source_budget_omissions(&mut with_omissions, &[]);
            estimated_tokens(&with_omissions)
        })
        .transpose()?
        .unwrap_or(0);
    let shares = quotas(budget.saturating_sub(path_reserved), &[40, 25, 25, 10]);
    let mut sections = vec![
        trim_section("symbols", &mut result.symbols, shares[0])?,
        trim_section("related_symbols", &mut result.related_symbols, shares[1])?,
        trim_section("code", &mut result.code, shares[2])?,
        trim_section("memory_matches", &mut result.memory_matches, shares[3])?,
    ];
    if let Some(path) = &mut result.call_path {
        mark_path_source_budget_omissions(path, &result.code);
        sections.insert(
            0,
            SectionCut {
                section: "call_path",
                total: 1,
                shown: 1,
                est_tokens: estimated_tokens(path)?,
                over_ceiling: path_reserved > budget,
            },
        );
    }
    result.token_budget = Some(cut(budget, sections)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tracedecay_contracts::memory::FactSearchHitV1;

    fn context_memory_hit(content: &str) -> FactSearchHitV1 {
        serde_json::from_value(json!({
            "fact": {
                "owner": {"kind": "profile"},
                "fact_id": "fact.0000000000000000000000000000000000000000000000000000000000000000.1111111111111111111111111111111111111111111111111111111111111111",
                "content": content,
                "category": "project",
                "tags": [],
                "entities": [],
                "trust_score_millionths": 900_000,
                "source": {"kind": "application", "operation_id": "operation.context-memory"},
                "source_label": "context-test",
                "active_assertion_id": "assertion.context-memory",
                "last_event_id": "event.context-memory",
                "projected_as_of": 1,
                "telemetry": {
                    "retrieval_count": 0,
                    "access_count": 0,
                    "helpful_count": 0,
                    "unhelpful_count": 0,
                    "created_at": 1,
                    "updated_at": 1,
                    "last_retrieved_at": null,
                    "last_recalled_at": null,
                    "last_feedback_at": null
                },
                "metadata": {}
            },
            "scores": {
                "score_millionths": 500_000,
                "fts_score_millionths": 250_000,
                "jaccard_score_millionths": 250_000,
                "holographic_score_millionths": 0,
                "trust_score_millionths": 900_000
            },
            "why": null
        }))
        .expect("canonical context memory hit")
    }

    #[test]
    fn context_markdown_lane_preview_keeps_all_lanes_visible() {
        let full = format!(
            "## Code Context\n**Query:** q\n\n### Memory Matches\n{}\n### Entry Points\n{}\n### Related Symbols\n{}\n### Code\n{}\n### Index Coverage Hint\n{}\n### Extension Points\n{}\n### Test Coverage\n{}\nseen_node_ids: [{}]\n",
            "memory fact with unicode caf\u{e9}\n".repeat(300),
            "- **entry** src/lib.rs:1\n".repeat(300),
            "- related\n".repeat(500),
            "```rust\nfn demo() {}\n```\n".repeat(500),
            "hint\n".repeat(500),
            "- trait\n".repeat(400),
            "- tests/context_test.rs\n".repeat(400),
            "\"node-id\",".repeat(400)
        );

        let preview = context_markdown_lane_preview(&full);

        for heading in [
            "## Code Context",
            "### Memory Matches",
            "### Entry Points",
            "### Related Symbols",
            "### Code",
            "### Index Coverage Hint",
            "### Extension Points",
            "### Test Coverage",
            "seen_node_ids:",
        ] {
            assert!(preview.contains(heading), "missing {heading}: {preview}");
        }
        assert!(preview.len() < full.len());
        assert!(preview.contains("lane truncated"));
        assert!(preview.is_char_boundary(preview.len()));
    }

    #[test]
    fn context_lane_preview_keeps_seen_node_ids_parseable() {
        let ids: Vec<String> = (0..100).map(|i| format!("function:{i:032x}")).collect();
        let markdown = format!(
            "{} {}\n",
            CONTEXT_SEEN_NODE_IDS_LABEL,
            serde_json::to_string(&ids)
                .unwrap_or_else(|err| panic!("failed to serialize seen node ids: {err}"))
        );

        let preview = context_markdown_lane_preview(&markdown);
        let json = match preview.strip_prefix(CONTEXT_SEEN_NODE_IDS_LABEL) {
            Some(json) => json.trim(),
            None => panic!("preview should keep seen_node_ids label: {preview}"),
        };
        let parsed: Vec<String> = serde_json::from_str(json)
            .unwrap_or_else(|err| panic!("failed to parse seen node ids: {err}: {json}"));

        assert_eq!(parsed, ids);
        assert!(!preview.contains("lane truncated"));
    }

    #[test]
    fn context_memory_section_keeps_full_content_for_retrieval_handle() {
        let content = format!("{}tail-marker", "long memory body ".repeat(100));
        let hit = context_memory_hit(&content);

        let Some(section) = context_memory_section(&[hit], None) else {
            panic!("memory hit should render");
        };

        assert!(section.contains(&content));
        assert!(section.contains("tail-marker"));
        assert!(!section.contains("..."));
        assert!(section.contains("tracedecay_fact_feedback"));
    }

    #[test]
    fn context_lane_preview_omits_partial_code_before_truncation_note() {
        let markdown = format!("### Code\n```rust\n{}\n", "fn demo() {}\n".repeat(1_000));

        let preview = context_markdown_lane_preview(&markdown);

        assert_eq!(
            preview,
            "### Code\n\n... lane truncated; retrieve the full response handle for omitted details.\n"
        );
    }

    #[test]
    fn context_lane_preview_ignores_heading_markers_inside_code_fences() {
        let markdown = format!(
            "### Code\n```markdown\n{}\n```\n### Test Coverage\n- real lane\n",
            "### not a lane\n".repeat(1_000)
        );

        let preview = context_markdown_lane_preview(&markdown);

        assert!(preview.contains("### Code"));
        assert!(preview.contains("### Test Coverage"));
        assert_eq!(preview.matches("lane truncated").count(), 1);
    }

    #[test]
    fn artifact_window_site_maps_the_attested_bytes_to_lines() {
        let source = "// noise before the declaration\nfn caller() { widget(); }\nfn widget() -> u32 { 7 }\n";
        let admitted = "fn widget() -> u32 { 7 }";
        let start = source.find(admitted).expect("window offset");
        let span = tracedecay_domain::SourceSpan {
            start_byte: u64::try_from(start).expect("span start"),
            end_byte: u64::try_from(start + admitted.len()).expect("span end"),
        };
        let text =
            tracedecay_domain::BoundedSanitizedText::new(admitted).expect("bounded sanitized text");

        let window = tracedecay_query::code_search::CodeIndexSearchWindowV1 {
            source_span: span,
            sanitized_text: text,
        };
        let Some((start_line, end_line, code)) = artifact_window_site(source, &window) else {
            panic!("attested window should serve");
        };

        assert_eq!(start_line, 2);
        assert_eq!(end_line, 2);
        assert_eq!(code, admitted);

        let body = "fn widget() -> u32 { 7 }\n\n";
        let trailing = tracedecay_query::code_search::CodeIndexSearchWindowV1 {
            source_span: tracedecay_domain::SourceSpan {
                start_byte: window.source_span.start_byte,
                end_byte: window.source_span.start_byte + body.len() as u64,
            },
            sanitized_text: tracedecay_domain::BoundedSanitizedText::new(body)
                .expect("bounded sanitized text"),
        };
        let padded = format!("{source}\n");
        assert_eq!(
            artifact_window_site(&padded, &trailing),
            Some((2, 2, admitted.to_owned()))
        );
    }

    #[test]
    fn artifact_window_site_refuses_drifted_or_unbounded_ranges() {
        let source = "fn widget() {}\n";
        let text = tracedecay_domain::BoundedSanitizedText::new("fn widget() {}")
            .expect("bounded sanitized text");

        let drifted = tracedecay_query::code_search::CodeIndexSearchWindowV1 {
            source_span: tracedecay_domain::SourceSpan {
                start_byte: 0,
                end_byte: 4,
            },
            sanitized_text: text.clone(),
        };
        assert_eq!(artifact_window_site(source, &drifted), None);

        let out_of_bounds = tracedecay_query::code_search::CodeIndexSearchWindowV1 {
            source_span: tracedecay_domain::SourceSpan {
                start_byte: 0,
                end_byte: u64::MAX,
            },
            sanitized_text: text.clone(),
        };
        assert_eq!(artifact_window_site(source, &out_of_bounds), None);

        let empty = tracedecay_query::code_search::CodeIndexSearchWindowV1 {
            source_span: tracedecay_domain::SourceSpan {
                start_byte: 3,
                end_byte: 3,
            },
            sanitized_text: text,
        };
        assert_eq!(artifact_window_site(source, &empty), None);
    }

    #[test]
    fn whole_symbol_window_refuses_body_pieces_and_source_drift() {
        let source = "pub fn widget() {\n    work();\n}\n";
        let window = |text: &str| tracedecay_query::code_search::CodeIndexSearchWindowV1 {
            source_span: tracedecay_domain::SourceSpan {
                start_byte: 0,
                end_byte: text.len() as u64,
            },
            sanitized_text: tracedecay_domain::BoundedSanitizedText::new(text)
                .expect("bounded fixture text"),
        };
        let opening_piece = window("pub fn widget() {\n");
        assert_eq!(whole_symbol_window_site(source, &opening_piece, 0, 2), None);

        let one_line = "pub fn widget() { work(); }\n";
        let partial_line = window("pub fn widget() { work();");
        assert_eq!(
            whole_symbol_window_site(one_line, &partial_line, 0, 0),
            None
        );

        let complete = window(source);
        assert_eq!(
            whole_symbol_window_site(source, &complete, 0, 2),
            Some((0, 2, source.trim_end().to_owned()))
        );
        assert_eq!(
            whole_symbol_window_site("pub fn widget() {\n    fail();\n}\n", &complete, 0, 2),
            None
        );
    }
}
