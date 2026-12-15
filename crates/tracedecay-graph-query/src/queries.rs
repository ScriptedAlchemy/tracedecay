use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use crate::{GraphQueryError, GraphQueryResult as Result};
use tracedecay_code_index::graph_projection::{
    CodeGraphFileDependenciesV1, CodeGraphInteractiveReader, CodeGraphSemanticEdgeV1,
    CodeGraphSymbolPageV1, CodeGraphSymbolSummaryV1,
};
use tracedecay_domain::code_intelligence::NodeKind;
use tracedecay_domain::{
    CanonicalRelationEdgeV1, CodeGenerationId, RelationEdgeKindV1, SymbolOccurrenceId,
};
use tracedecay_graph_db::GraphCancellation;

use super::CodeGraphReadError;
use crate::test_classification::{
    TestClassification, classified_symbol, rust_module_declarer_candidates,
};

const MAX_ANALYTICAL_SYMBOLS: usize = 500_000;
const MAX_ANALYTICAL_RELATIONS: usize = 2_000_000;
const HEALTH_EDGE_KINDS: [RelationEdgeKindV1; 8] = [
    RelationEdgeKindV1::Calls,
    RelationEdgeKindV1::Uses,
    RelationEdgeKindV1::TypeOf,
    RelationEdgeKindV1::Implements,
    RelationEdgeKindV1::Extends,
    RelationEdgeKindV1::Returns,
    RelationEdgeKindV1::Receives,
    RelationEdgeKindV1::Annotates,
];

/// Files that call or use symbols defined in one file, and whether the graph
/// also holds call sites it could not bind to that file's symbols.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FileDependentsV1 {
    pub files: Vec<String>,
    /// Some retained call to a same-named symbol has no bound target, so a
    /// dependent may be missing; the file list is partial evidence.
    pub unresolved_callers: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct VerifiedHealthFileAggregateV1 {
    pub file_path: String,
    /// Summed over symbols whose bounded complexity walk covered their body;
    /// the others are counted in `incomplete_complexity_symbols` instead of
    /// contributing lower-bound counters as if exact.
    pub complexity: f64,
    pub incomplete_complexity_symbols: usize,
    pub function_methods: usize,
    pub skipped_function_methods: usize,
    pub dead_function_methods: usize,
}

pub struct VerifiedHealthInputsV1 {
    pub adjacency: HashMap<String, HashSet<String>>,
    pub aggregates: Vec<VerifiedHealthFileAggregateV1>,
}

/// Generation-pinned analytical queries over the verified Grafeo projection.
pub struct GraphQueryManager<'a> {
    reader: &'a CodeGraphInteractiveReader,
    cancellation: Arc<dyn GraphCancellation>,
}

impl<'a> GraphQueryManager<'a> {
    pub fn new(
        reader: &'a CodeGraphInteractiveReader,
        cancellation: Arc<dyn GraphCancellation>,
    ) -> Self {
        Self {
            reader,
            cancellation,
        }
    }

    pub fn generation(&self) -> &CodeGenerationId {
        self.reader.generation()
    }

    #[tracing::instrument(name = "usecases.graph.query.page", level = "trace", skip_all)]
    pub fn page_all_symbols(
        &self,
        page_size: usize,
        overflow_detail: &str,
    ) -> Result<Vec<CodeGraphSymbolSummaryV1>> {
        let mut after = None;
        let mut symbols = Vec::new();
        loop {
            let page = self
                .reader
                .symbols_page(
                    after.as_ref(),
                    page_size.max(1),
                    Arc::clone(&self.cancellation),
                )
                .map_err(GraphQueryError::from)?;
            if symbols.len().saturating_add(page.symbols.len()) > MAX_ANALYTICAL_SYMBOLS {
                return Err(unavailable(overflow_detail));
            }
            after = page.symbols.last().map(|symbol| symbol.occurrence.clone());
            symbols.extend(page.symbols);
            if !page.has_more {
                return Ok(symbols);
            }
        }
    }

    pub fn symbols_in_logical_files_page(
        &self,
        logical_paths: &HashSet<String>,
        after: Option<&SymbolOccurrenceId>,
        limit: usize,
        max_symbols_examined: usize,
    ) -> Result<CodeGraphSymbolPageV1> {
        if limit == 0 || max_symbols_examined == 0 {
            return Err(invalid_request(
                "verified graph file-symbol paging requires positive limits",
            ));
        }
        let mut matched = Vec::new();
        for path in logical_paths {
            let budget = max_symbols_examined
                .checked_sub(matched.len())
                .filter(|remaining| *remaining > 0)
                .ok_or_else(|| {
                    budget_exhausted("verified graph file-symbol paging exceeded its scan budget")
                })?;
            let mut in_file = self
                .reader
                .symbols_in_logical_file(
                    path,
                    budget.saturating_add(1),
                    Arc::clone(&self.cancellation),
                )
                .map_err(GraphQueryError::from)?;
            if in_file.len() > budget {
                return Err(budget_exhausted(
                    "verified graph file-symbol paging exceeded its scan budget",
                ));
            }
            matched.append(&mut in_file);
        }
        matched.sort_by(|left, right| left.occurrence.cmp(&right.occurrence));
        let mut symbols = Vec::with_capacity(limit.min(matched.len()));
        let mut has_more = false;
        for symbol in matched {
            if after.is_some_and(|after| symbol.occurrence <= *after) {
                continue;
            }
            if symbols.len() == limit {
                has_more = true;
                break;
            }
            symbols.push(symbol);
        }
        Ok(CodeGraphSymbolPageV1 { symbols, has_more })
    }

    /// Symbols no indexed relation reaches, narrowed to `path_prefix` before
    /// `limit` truncates the page.
    ///
    /// `path_prefix` scopes what is reported, never what counts as a reference:
    /// liveness is decided over every indexed symbol, so a call from outside
    /// the prefix still keeps a symbol inside it alive. Filtering the census
    /// before the relation scan would drop those incoming edges and report
    /// live symbols as dead.
    ///
    /// Constants and statics are excluded because extraction omits value
    /// reads within the declaring file. Data keys and headings are excluded.
    #[tracing::instrument(name = "usecases.graph.dead_code", level = "trace", skip_all)]
    pub async fn find_dead_code(
        &self,
        kinds: &[NodeKind],
        include_public: bool,
        path_prefix: Option<&str>,
        limit: Option<usize>,
    ) -> Result<Vec<CodeGraphSymbolSummaryV1>> {
        let (mut dead, candidates) =
            self.dead_code_candidates(kinds, include_public, path_prefix)?;
        // An unbound call anywhere in the graph can still reach a candidate
        // by name. Resolve the entire candidate set before limiting the page.
        let unresolved_reached = self
            .reader
            .targets_with_unresolved_callers(&candidates, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)?;
        dead.retain(|symbol| !unresolved_reached.contains(&symbol.occurrence));
        dead.sort_by(|left, right| {
            let left_binding = left.binding.as_ref();
            let right_binding = right.binding.as_ref();
            left_binding
                .and_then(|binding| binding.logical_path.as_deref())
                .cmp(&right_binding.and_then(|binding| binding.logical_path.as_deref()))
                .then_with(|| {
                    left.metadata
                        .as_ref()
                        .map(|metadata| metadata.start_line)
                        .cmp(&right.metadata.as_ref().map(|metadata| metadata.start_line))
                })
                .then_with(|| left.occurrence.cmp(&right.occurrence))
        });
        if let Some(limit) = limit {
            dead.truncate(limit);
        }
        Ok(dead)
    }

    fn dead_code_candidates(
        &self,
        kinds: &[NodeKind],
        include_public: bool,
        path_prefix: Option<&str>,
    ) -> Result<(Vec<CodeGraphSymbolSummaryV1>, Vec<SymbolOccurrenceId>)> {
        if let Some(kind) = kinds
            .iter()
            .find(|kind| !dead_code_supports_kind(kind.as_str()))
        {
            return Err(invalid_request(&format!(
                "dead code cannot judge `{}` symbols because extraction omits reads within the declaring file",
                kind.as_str()
            )));
        }
        // Value kinds are excluded separately. Only module queries and the
        // all-kinds census can still include data tables or headings.
        let data_files = if kinds.is_empty() || kinds.contains(&NodeKind::Module) {
            let _span = tracing::trace_span!("usecases.graph.dead_code.files").entered();
            self.reader
                .files(MAX_ANALYTICAL_SYMBOLS, Arc::clone(&self.cancellation))
                .map_err(GraphQueryError::from)?
                .into_iter()
                .filter(|file| {
                    file.language
                        .as_ref()
                        .is_some_and(|language| is_data_language(language.as_str()))
                })
                .map(|file| file.file_occurrence_id)
                .collect::<HashSet<_>>()
        } else {
            HashSet::new()
        };
        let symbols = {
            let _span = tracing::trace_span!("usecases.graph.dead_code.symbols").entered();
            {
                self.page_all_symbols(
                    MAX_ANALYTICAL_SYMBOLS,
                    "verified dead-code census exceeded its analytical budget",
                )
            }
        }?;
        if symbols
            .iter()
            .any(|symbol| classified_symbol(symbol).is_none())
        {
            return Err(unavailable(
                "verified dead-code evidence is incomplete for one or more symbols",
            ));
        }
        let occurrences = symbols
            .iter()
            .map(|symbol| symbol.occurrence.clone())
            .collect::<Vec<_>>();
        let edges = {
            let _span = tracing::trace_span!("usecases.graph.dead_code.edges").entered();
            {
                self.reader
                    .edges_among(
                        &occurrences,
                        &HEALTH_EDGE_KINDS,
                        MAX_ANALYTICAL_RELATIONS,
                        Arc::clone(&self.cancellation),
                    )
                    .map_err(GraphQueryError::from)
            }
        }?;
        let contained = self.edges_among(&occurrences, &[RelationEdgeKindV1::Contains])?;
        let classification = TestClassification::new(
            &symbols
                .iter()
                .filter_map(classified_symbol)
                .collect::<Vec<_>>(),
            edges.iter().chain(&contained),
        );
        let live_targets = edges
            .into_iter()
            .filter(|edge| edge.kind != RelationEdgeKindV1::Annotates)
            .map(|edge| edge.to_occurrence)
            .collect::<HashSet<_>>();
        let kind_filter = kinds.iter().map(NodeKind::as_str).collect::<HashSet<_>>();
        // Reuse the census IDs for the unresolved-call lookup. Only targets
        // that could still appear in the report need that lookup.
        Ok(symbols
            .into_iter()
            .zip(occurrences)
            .filter(|(symbol, occurrence)| {
                let Some((path, metadata)) = classified_symbol(symbol) else {
                    return false;
                };
                tracedecay_domain::path_matches_scope(path, path_prefix)
                    && (kind_filter.is_empty() || kind_filter.contains(metadata.kind.as_str()))
                    && dead_code_supports_kind(&metadata.kind)
                    && symbol
                        .binding
                        .as_ref()
                        .is_some_and(|binding| !data_files.contains(&binding.file))
                    && (include_public || metadata.visibility != "public")
                    && metadata.simple_name != "main"
                    && !live_targets.contains(occurrence)
                    && !classification.is_test_entrypoint(path, metadata)
            })
            .unzip())
    }

    #[tracing::instrument(name = "usecases.graph.file_dependents", level = "trace", skip_all)]
    pub async fn get_file_dependents(&self, file_path: &str) -> Result<FileDependentsV1> {
        let symbols = {
            let _span = tracing::trace_span!("usecases.graph.file_neighbors.symbols").entered();
            {
                self.reader
                    .symbols_in_logical_file(
                        file_path,
                        MAX_ANALYTICAL_SYMBOLS,
                        Arc::clone(&self.cancellation),
                    )
                    .map_err(GraphQueryError::from)
            }
        }?;
        let seeds = symbols
            .iter()
            .map(|symbol| symbol.occurrence.clone())
            .collect::<Vec<_>>();
        // `symbols_in_logical_file` answers a path this generation never
        // published with an empty vector by contract, and adjacency refuses an
        // empty seed list by contract. Without this the seam between the two
        // turned "no such file here" into a non-retryable invalid request.
        // `incoming_edges` and `edges_among` below already carry this guard;
        // this was the one adjacency call site missing it.
        if seeds.is_empty() {
            return Ok(FileDependentsV1::default());
        }
        // A call site the seal could not bind to this file's symbols (an
        // unresolved receiver, an import of project code that reached no
        // indexed module) may belong to a dependent this list cannot name.
        let unresolved_callers = self
            .reader
            .has_unresolved_callers(&seeds, None, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)?;
        let edges = {
            let _span = tracing::trace_span!("usecases.graph.file_neighbors.edges").entered();
            {
                self.reader
                    .callers(
                        &seeds,
                        &[RelationEdgeKindV1::Calls, RelationEdgeKindV1::Uses],
                        MAX_ANALYTICAL_RELATIONS,
                        Arc::clone(&self.cancellation),
                    )
                    .map_err(GraphQueryError::from)
            }
        }?;
        let mut paths = edges
            .into_iter()
            .flatten()
            .filter_map(|edge| edge.neighbor.binding?.logical_path)
            .filter(|path| path != file_path)
            .collect::<HashSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        paths.sort();
        Ok(FileDependentsV1 {
            files: paths,
            unresolved_callers,
        })
    }

    #[tracing::instrument(
        name = "usecases.graph.circular_dependencies",
        level = "trace",
        skip_all
    )]
    pub async fn find_circular_dependencies(&self) -> Result<Vec<Vec<String>>> {
        let adjacency = tracing::Instrument::instrument(
            self.build_file_adjacency(None),
            tracing::trace_span!("usecases.graph.circular.adjacency"),
        )
        .await?;
        let mut cycles = {
            let _span = tracing::trace_span!("usecases.graph.circular.scc").entered();
            {
                super::scc::tarjan_scc_cancellable(&adjacency, self.cancellation.as_ref())
                    .map_err(|super::scc::SccCancelled| {
                        GraphQueryError::from(super::CodeGraphReadError::Cancelled)
                    })?
                    .into_iter()
                    .filter(|component| super::scc::is_cyclic_scc(component, &adjacency))
                    .collect::<Vec<_>>()
            }
        };
        for cycle in &mut cycles {
            cycle.sort_unstable();
        }
        Ok(cycles)
    }

    /// File-level `calls`/`uses` adjacency, restricted to files under
    /// `path_prefix` when one is given.
    #[tracing::instrument(name = "usecases.graph.file_adjacency", level = "trace", skip_all)]
    pub async fn build_file_adjacency(
        &self,
        path_prefix: Option<&str>,
    ) -> Result<HashMap<String, HashSet<String>>> {
        let dependencies = self.file_dependencies()?;
        Ok(match path_prefix {
            Some(path_prefix) => scoped_file_adjacency(&dependencies.adjacency, path_prefix),
            None => dependencies.adjacency.as_ref().clone(),
        })
    }

    /// The generation's file dependencies, folded once by the interactive
    /// catalog.
    pub fn file_dependencies(&self) -> Result<CodeGraphFileDependenciesV1> {
        self.reader
            .file_dependencies(Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    /// Folds every health input from one immutable graph generation. Symbol
    /// metrics are parser-attested metadata; liveness and test annotations are
    /// derived from the same generation's canonical relation set.
    #[tracing::instrument(name = "usecases.graph.health_inputs", level = "trace", skip_all)]
    pub async fn health_inputs(&self, path_prefix: Option<&str>) -> Result<VerifiedHealthInputsV1> {
        let files = {
            let _span = tracing::trace_span!("usecases.graph.health.files").entered();
            {
                self.reader
                    .files(MAX_ANALYTICAL_SYMBOLS, Arc::clone(&self.cancellation))
                    .map_err(GraphQueryError::from)
            }
        }?;
        let logical_paths = path_prefix.map(|prefix| {
            files
                .iter()
                .map(|file| file.logical_path.clone())
                .filter(|path| path_is_within(path, prefix))
                .collect::<HashSet<_>>()
        });
        let (symbols, edges, classification) = self.health_evidence(logical_paths.as_ref())?;
        let metadata = health_symbol_metadata(&symbols)?;
        let mut adjacency = files
            .into_iter()
            .map(|file| (file.logical_path, HashSet::new()))
            .collect::<HashMap<_, _>>();
        for edge in edges.iter().filter(|edge| {
            matches!(
                edge.kind,
                RelationEdgeKindV1::Calls | RelationEdgeKindV1::Uses
            )
        }) {
            let (Some((source, _)), Some((target, _))) = (
                metadata.get(&edge.from_occurrence),
                metadata.get(&edge.to_occurrence),
            ) else {
                continue;
            };
            if source != target {
                adjacency
                    .entry(source.clone())
                    .or_default()
                    .insert(target.clone());
            }
        }
        adjacency.retain(|source, targets| {
            if path_prefix.is_some_and(|prefix| !path_is_within(source, prefix)) {
                return false;
            }
            targets
                .retain(|target| path_prefix.is_none_or(|prefix| path_is_within(target, prefix)));
            true
        });
        Ok(VerifiedHealthInputsV1 {
            adjacency,
            aggregates: fold_health_aggregates(metadata, &edges, &classification, path_prefix),
        })
    }

    /// Health symbols, the induced edge set, and their test classification.
    /// A scoped census also classifies with the far endpoints of the scoped
    /// `callers` walk and the files that could declare a scoped module, since
    /// their markers and `#[cfg(test)]` gates sit outside the scoped symbols.
    fn health_evidence(
        &self,
        logical_paths: Option<&HashSet<String>>,
    ) -> Result<(
        Vec<CodeGraphSymbolSummaryV1>,
        Vec<CanonicalRelationEdgeV1>,
        TestClassification,
    )> {
        let symbols = {
            let _span = tracing::trace_span!("usecases.graph.health.symbols").entered();
            {
                match logical_paths {
                    Some(paths) => self
                        .symbols_in_logical_files_page(
                            paths,
                            None,
                            MAX_ANALYTICAL_SYMBOLS,
                            MAX_ANALYTICAL_SYMBOLS,
                        )
                        .map(|page| page.symbols),
                    None => self.page_all_symbols(
                        MAX_ANALYTICAL_SYMBOLS,
                        "verified health symbol census exceeded its analytical budget",
                    ),
                }
            }
        }?;
        let occurrences = symbols
            .iter()
            .map(|symbol| symbol.occurrence.clone())
            .collect::<Vec<_>>();
        let _span = tracing::trace_span!("usecases.graph.health.edges").entered();
        let Some(paths) = logical_paths else {
            let edges = self.edges_among(&occurrences, &HEALTH_EDGE_KINDS)?;
            let contained = self.edges_among(&occurrences, &[RelationEdgeKindV1::Contains])?;
            let classification = TestClassification::new(
                &symbols
                    .iter()
                    .filter_map(classified_symbol)
                    .collect::<Vec<_>>(),
                edges.iter().chain(&contained),
            );
            return Ok((symbols, edges, classification));
        };
        let (edges, neighbors) = self
            .incoming_edges(&symbols, &HEALTH_EDGE_KINDS)?
            .into_iter()
            .map(|edge| (edge.edge, edge.neighbor))
            .unzip::<_, _, Vec<_>, Vec<_>>();
        let mut declarer_paths = rust_module_declarer_candidates(paths);
        declarer_paths.retain(|path| !paths.contains(path));
        let declarers = if declarer_paths.is_empty() {
            Vec::new()
        } else {
            self.symbols_in_logical_files_page(
                &declarer_paths,
                None,
                MAX_ANALYTICAL_SYMBOLS,
                MAX_ANALYTICAL_SYMBOLS,
            )?
            .symbols
        };
        let declarer_edges = self.edges_among(
            &declarers
                .iter()
                .map(|symbol| symbol.occurrence.clone())
                .collect::<Vec<_>>(),
            &[RelationEdgeKindV1::Annotates, RelationEdgeKindV1::Contains],
        )?;
        // `#[cfg(test)]` containment is intra-file, so every member a gate
        // encloses sits inside the scoped census.
        let contained = self.edges_among(&occurrences, &[RelationEdgeKindV1::Contains])?;
        let classification = TestClassification::new(
            &symbols
                .iter()
                .chain(&neighbors)
                .chain(&declarers)
                .filter_map(classified_symbol)
                .collect::<Vec<_>>(),
            edges.iter().chain(&declarer_edges).chain(&contained),
        );
        Ok((symbols, edges, classification))
    }

    fn incoming_edges(
        &self,
        symbols: &[CodeGraphSymbolSummaryV1],
        kinds: &[RelationEdgeKindV1],
    ) -> Result<Vec<CodeGraphSemanticEdgeV1>> {
        if symbols.is_empty() {
            return Ok(Vec::new());
        }
        let occurrences = symbols
            .iter()
            .map(|symbol| symbol.occurrence.clone())
            .collect::<Vec<_>>();
        self.reader
            .callers(
                &occurrences,
                kinds,
                MAX_ANALYTICAL_RELATIONS,
                Arc::clone(&self.cancellation),
            )
            .map(|edges| edges.into_iter().flatten().collect())
            .map_err(GraphQueryError::from)
    }

    fn edges_among(
        &self,
        occurrences: &[SymbolOccurrenceId],
        kinds: &[RelationEdgeKindV1],
    ) -> Result<Vec<CanonicalRelationEdgeV1>> {
        if occurrences.is_empty() {
            return Ok(Vec::new());
        }
        self.reader
            .edges_among(
                occurrences,
                kinds,
                MAX_ANALYTICAL_RELATIONS,
                Arc::clone(&self.cancellation),
            )
            .map_err(GraphQueryError::from)
    }
}

/// The adjacency induced on the files under `path_prefix`.
fn scoped_file_adjacency(
    adjacency: &HashMap<String, HashSet<String>>,
    path_prefix: &str,
) -> HashMap<String, HashSet<String>> {
    adjacency
        .iter()
        .filter(|(source, _)| path_is_within(source, path_prefix))
        .map(|(source, targets)| {
            (
                source.clone(),
                targets
                    .iter()
                    .filter(|target| path_is_within(target, path_prefix))
                    .cloned()
                    .collect(),
            )
        })
        .collect()
}

fn health_symbol_metadata(
    symbols: &[CodeGraphSymbolSummaryV1],
) -> Result<
    HashMap<
        SymbolOccurrenceId,
        (
            String,
            &tracedecay_code_index::lineage::LineageSymbolRecordV1,
        ),
    >,
> {
    let metadata = symbols
        .iter()
        .filter_map(|symbol| {
            Some((
                symbol.occurrence.clone(),
                (
                    symbol.binding.as_ref()?.logical_path.clone()?,
                    symbol.metadata.as_ref()?,
                ),
            ))
        })
        .collect::<HashMap<_, _>>();
    if metadata.len() != symbols.len() {
        return Err(unavailable(
            "verified health evidence is incomplete for one or more symbols",
        ));
    }
    Ok(metadata)
}

fn fold_health_aggregates(
    metadata: HashMap<
        SymbolOccurrenceId,
        (
            String,
            &tracedecay_code_index::lineage::LineageSymbolRecordV1,
        ),
    >,
    edges: &[CanonicalRelationEdgeV1],
    classification: &TestClassification,
    path_prefix: Option<&str>,
) -> Vec<VerifiedHealthFileAggregateV1> {
    let live_targets = edges
        .iter()
        .filter(|edge| edge.kind != RelationEdgeKindV1::Annotates)
        .map(|edge| edge.to_occurrence.clone())
        .collect::<HashSet<_>>();
    let mut by_file = HashMap::<String, VerifiedHealthFileAggregateV1>::new();
    for (occurrence, (file_path, record)) in metadata {
        if path_prefix.is_some_and(|prefix| !path_is_within(&file_path, prefix)) {
            continue;
        }
        let entrypoint = record.simple_name == "main"
            || record.visibility == "public"
            || classification.is_test_entrypoint(&file_path, record);
        let aggregate =
            by_file
                .entry(file_path.clone())
                .or_insert_with(|| VerifiedHealthFileAggregateV1 {
                    file_path,
                    ..VerifiedHealthFileAggregateV1::default()
                });
        match record.exact_complexity() {
            Some(complexity) => {
                aggregate.complexity += f64::from(complexity.branches) * 2.0
                    + f64::from(complexity.loops) * 2.0
                    + f64::from(complexity.max_nesting) * 3.0
                    + f64::from(record.line_span);
            }
            None => aggregate.incomplete_complexity_symbols += 1,
        }
        if !matches!(record.kind.as_str(), "function" | "method") {
            continue;
        }
        aggregate.function_methods += 1;
        aggregate.skipped_function_methods += usize::from(record.skip_test_coverage);
        if !entrypoint && !live_targets.contains(&occurrence) {
            aggregate.dead_function_methods += 1;
        }
    }
    let mut aggregates = by_file.into_values().collect::<Vec<_>>();
    aggregates.sort_by(|left, right| left.file_path.cmp(&right.file_path));
    aggregates
}

/// Whether dead code accepts the wire spelling of a known [`NodeKind`].
pub fn dead_code_supports_kind(kind: &str) -> bool {
    !matches!(kind, "const" | "static")
}

/// Languages whose symbols are data keys or prose headings, not code.
fn is_data_language(language: &str) -> bool {
    matches!(language, "json" | "toml" | "yaml" | "markdown")
}

fn unavailable(detail: &str) -> GraphQueryError {
    GraphQueryError::EvidenceUnavailable {
        reason_code: "verified-code-graph-evidence-unavailable",
        detail: detail.to_owned(),
    }
}

fn invalid_request(detail: &str) -> GraphQueryError {
    CodeGraphReadError::InvalidRequest {
        detail: detail.to_owned(),
    }
    .into()
}

fn budget_exhausted(detail: &str) -> GraphQueryError {
    CodeGraphReadError::BudgetExhausted {
        detail: detail.to_owned(),
    }
    .into()
}

fn path_is_within(path: &str, directory: &str) -> bool {
    Path::new(path).starts_with(directory)
}

#[cfg(test)]
mod path_scope_tests {
    use std::collections::{HashMap, HashSet};
    use std::fmt::Debug;

    use tracedecay_code_index::graph_projection::{
        CodeGraphSymbolBindingV1, CodeGraphSymbolSummaryV1,
    };
    use tracedecay_code_index::lineage::LineageSymbolRecordV1;
    use tracedecay_domain::errors::TraceDecayError;
    use tracedecay_domain::{
        CanonicalRelationEdgeV1, ComplexityAnalysisV1, EdgeAuthorityV1, FileOccurrenceId,
        LanguageDescriptorRevision, RelationEdgeKindV1, SourceSpan, SymbolOccurrenceId,
    };

    use super::{
        GraphQueryError, TestClassification, fold_health_aggregates, health_symbol_metadata,
        path_is_within, scoped_file_adjacency,
    };
    use crate::test_risk::verified_test_symbol_parts;

    fn digest<T>(byte: char) -> T
    where
        T: TryFrom<String>,
        T::Error: Debug,
    {
        T::try_from(format!("sha256:{}", byte.to_string().repeat(64))).expect("digest")
    }

    fn metadata(occurrence: &str, name: &str, kind: &str) -> LineageSymbolRecordV1 {
        LineageSymbolRecordV1 {
            occurrence: SymbolOccurrenceId::new(occurrence).expect("occurrence"),
            identity: digest('1'),
            qualified_name: name.to_owned(),
            simple_name: name.to_owned(),
            kind: kind.to_owned(),
            visibility: "private".to_owned(),
            branches: 0,
            loops: 0,
            max_nesting: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            line_span: 1,
            start_line: 1,
            signature: None,
            docstring: None,
            is_async: false,
            derives: Vec::new(),
            skip_test_coverage: false,
            file_identity: digest('2'),
            content_digest: digest('3'),
        }
    }

    fn symbol(occurrence: &str, file: &str) -> CodeGraphSymbolSummaryV1 {
        CodeGraphSymbolSummaryV1 {
            occurrence: SymbolOccurrenceId::new(occurrence).expect("occurrence"),
            binding: Some(CodeGraphSymbolBindingV1 {
                file: FileOccurrenceId::new(format!("file.{occurrence}")).expect("file occurrence"),
                logical_path: Some(file.to_owned()),
                source_span: None,
                chunk: None,
                language_descriptor_revision: LanguageDescriptorRevision::new("language.rust.v1")
                    .expect("language revision"),
            }),
            metadata: None,
        }
    }

    fn edge(
        from: &CodeGraphSymbolSummaryV1,
        to: &CodeGraphSymbolSummaryV1,
    ) -> CanonicalRelationEdgeV1 {
        CanonicalRelationEdgeV1 {
            from_occurrence: from.occurrence.clone(),
            to_occurrence: to.occurrence.clone(),
            kind: RelationEdgeKindV1::Calls,
            authority: EdgeAuthorityV1::SyntaxExact,
            evidence_span: SourceSpan {
                start_byte: 0,
                end_byte: 1,
            },
        }
    }

    #[test]
    fn incomplete_health_and_test_metadata_keep_typed_unavailability() {
        let incomplete = symbol("symbol.incomplete", "src/incomplete.rs");
        let health_error = health_symbol_metadata(std::slice::from_ref(&incomplete))
            .expect_err("health cannot be measured without extraction metadata");
        let test_error = verified_test_symbol_parts(&incomplete)
            .expect_err("test evidence requires extraction metadata");

        for (error, expected_code, expected_detail) in [
            (
                health_error,
                "verified-code-graph-evidence-unavailable",
                "verified health evidence is incomplete for one or more symbols",
            ),
            (
                test_error,
                "verified-test-evidence-unavailable",
                "verified test evidence is missing extraction metadata",
            ),
        ] {
            assert!(matches!(
                &error,
                GraphQueryError::EvidenceUnavailable { reason_code, detail }
                    if *reason_code == expected_code && detail == expected_detail
            ));
            let TraceDecayError::ProjectRoute {
                reason_code,
                retryable,
                detail,
                typed_detail,
            } = error.into()
            else {
                panic!("the outbound runtime contract must remain a project-route refusal");
            };
            assert_eq!(reason_code, expected_code);
            assert!(!retryable);
            assert_eq!(detail, expected_detail);
            assert!(typed_detail.is_none());
        }
    }

    #[test]
    fn directory_scope_excludes_sibling_names_with_the_same_prefix() {
        assert!(path_is_within(
            "crates/tracedecay/src/lib.rs",
            "crates/tracedecay"
        ));
        assert!(path_is_within("crates/tracedecay", "crates/tracedecay"));
        assert!(!path_is_within(
            "crates/tracedecay-code-index/src/lib.rs",
            "crates/tracedecay"
        ));
    }

    #[test]
    fn scoped_adjacency_keeps_only_dependencies_between_files_in_scope() {
        let whole = HashMap::from([
            (
                "src/scoped/inside.rs".to_owned(),
                HashSet::from(["src/scoped/next.rs".to_owned(), "src/outside.rs".to_owned()]),
            ),
            ("src/scoped/next.rs".to_owned(), HashSet::new()),
            (
                "src/outside.rs".to_owned(),
                HashSet::from(["src/scoped/inside.rs".to_owned()]),
            ),
            (
                "src/scoped-sibling.rs".to_owned(),
                HashSet::from(["src/scoped/next.rs".to_owned()]),
            ),
        ]);

        assert_eq!(
            scoped_file_adjacency(&whole, "src/scoped"),
            HashMap::from([
                (
                    "src/scoped/inside.rs".to_owned(),
                    HashSet::from(["src/scoped/next.rs".to_owned()]),
                ),
                ("src/scoped/next.rs".to_owned(), HashSet::new()),
            ])
        );
    }

    #[test]
    fn scoped_health_recognizes_an_external_test_marker_from_the_incoming_edge() {
        let inside_record = metadata("symbol.inside_test", "inside_test", "function");
        let marker_record = metadata("symbol.test_marker", "test", "annotation_usage");
        let mut inside = symbol("symbol.inside_test", "src/scoped/inside.rs");
        inside.metadata = Some(inside_record.clone());
        let mut marker = symbol("symbol.test_marker", "src/outside.rs");
        marker.metadata = Some(marker_record.clone());
        let mut annotation = edge(&marker, &inside);
        annotation.kind = RelationEdgeKindV1::Annotates;
        let classification = TestClassification::new(
            &[
                ("src/scoped/inside.rs", &inside_record),
                ("src/outside.rs", &marker_record),
            ],
            [&annotation],
        );
        let aggregates = fold_health_aggregates(
            HashMap::from([(
                inside.occurrence.clone(),
                ("src/scoped/inside.rs".to_owned(), &inside_record),
            )]),
            &[annotation.clone()],
            &classification,
            Some("src/scoped"),
        );

        assert_eq!(aggregates.len(), 1);
        assert_eq!(aggregates[0].function_methods, 1);
        assert_eq!(aggregates[0].dead_function_methods, 0);
    }
}

#[cfg(test)]
mod dead_code_scope_tests {
    use std::collections::HashMap;
    use std::fmt::Debug;
    use std::sync::Arc;

    use tracedecay_code_index::graph_projection::HermeticCodeGraphProjectionStore;
    use tracedecay_code_index::lineage::{GenerationSymbolIndexV1, LineageSymbolRecordV1};
    use tracedecay_contracts::CancellationSignal;
    use tracedecay_domain::{
        BoundedSanitizedText, CanonicalRelationEdgeV1, CodeGenerationId, CodeSearchChunkAnchorV1,
        CodeSearchChunkGrainV1, CodeSearchChunkV1, ComplexityAnalysisV1, EdgeAuthorityV1,
        FileOccurrenceId, LanguageId, RelationEdgeKindV1, SanitizedCodeFileV1, SensitivityDecision,
        SensitivityLevelV1, SnapshotFileDispositionV1, SourceSpan, SymbolOccurrenceId,
    };
    use tracedecay_graph_db::NeverCancelled;

    use super::{
        CodeGraphInteractiveReader, CodeGraphReadError, GraphQueryError, GraphQueryManager,
        NodeKind,
    };

    struct FixtureSymbol {
        path: &'static str,
        name: &'static str,
        kind: NodeKind,
    }

    fn fixture_id<T>(value: impl Into<String>) -> T
    where
        T: TryFrom<String>,
        T::Error: Debug,
    {
        T::try_from(value.into()).expect("valid fixture identity")
    }

    fn fixture_digest<T>(ordinal: usize) -> T
    where
        T: TryFrom<String>,
        T::Error: Debug,
    {
        fixture_id(format!("sha256:{ordinal:064x}"))
    }

    /// Language metadata for the synthetic graph, independent of installed extractors.
    fn fixture_language(path: &str) -> &'static str {
        match path.rsplit('.').next() {
            Some("json") => "json",
            Some("toml") => "toml",
            Some("yaml" | "yml") => "yaml",
            Some("md") => "markdown",
            _ => "rust",
        }
    }

    /// Publishes `symbols` into an in-memory generation, drawing a `Calls` edge
    /// for every `(caller, callee)` index pair, and returns a reader over it.
    fn fixture_reader(
        symbols: &[FixtureSymbol],
        calls: &[(usize, usize)],
    ) -> CodeGraphInteractiveReader {
        let generation: CodeGenerationId = fixture_id("generation.dead-code-scope.1");
        let mut files = Vec::new();
        let mut file_occurrences = HashMap::<&str, FileOccurrenceId>::new();
        let mut records = Vec::new();
        let mut chunks = Vec::new();
        let mut occurrences = Vec::new();

        for (ordinal, fixture) in symbols.iter().enumerate() {
            let file = file_occurrences
                .entry(fixture.path)
                .or_insert_with(|| {
                    let occurrence: FileOccurrenceId = fixture_id(format!("file.{}", files.len()));
                    files.push(SanitizedCodeFileV1 {
                        file_occurrence_id: occurrence.clone(),
                        logical_path: fixture.path.to_owned(),
                        language: Some(
                            LanguageId::new(fixture_language(fixture.path))
                                .expect("fixture language"),
                        ),
                        content_digest: fixture_digest(5_000 + files.len()),
                        disposition: SnapshotFileDispositionV1::Present,
                    });
                    occurrence
                })
                .clone();
            let occurrence: SymbolOccurrenceId = fixture_id(format!("symbol.{ordinal}"));
            records.push(Arc::new(LineageSymbolRecordV1 {
                occurrence: occurrence.clone(),
                identity: fixture_digest(1_000 + ordinal),
                qualified_name: fixture.name.to_owned(),
                simple_name: fixture.name.to_owned(),
                kind: fixture.kind.as_str().to_owned(),
                visibility: "private".to_owned(),
                branches: 0,
                loops: 0,
                max_nesting: 0,
                complexity_analysis: ComplexityAnalysisV1::Complete,
                line_span: 1,
                start_line: u32::try_from(ordinal).expect("fixture line") + 1,
                signature: None,
                docstring: None,
                is_async: false,
                derives: Vec::new(),
                skip_test_coverage: false,
                file_identity: fixture_digest(3_000 + ordinal),
                content_digest: fixture_digest(2_000 + ordinal),
            }));
            chunks.push(Arc::new(CodeSearchChunkV1 {
                id: fixture_id(format!("chunk.{ordinal}")),
                anchor: CodeSearchChunkAnchorV1 {
                    generation_id: generation.clone(),
                    file_occurrence_id: file,
                    symbol_occurrence_id: Some(occurrence.clone()),
                    parent_chunk_id: None,
                    source_span: SourceSpan {
                        start_byte: ordinal as u64,
                        end_byte: ordinal as u64 + 1,
                    },
                    grain: CodeSearchChunkGrainV1::SymbolBody,
                    ordinal: u32::try_from(ordinal).expect("fixture ordinal"),
                },
                content_digest: fixture_digest(4_000 + ordinal),
                language_descriptor_revision: fixture_id("language.rust.fixture.v1"),
                chunker_revision: fixture_id("chunker.fixture.v1"),
                sanitizer_revision: fixture_id("sanitizer.fixture.v1"),
                sensitivity: SensitivityDecision {
                    level: SensitivityLevelV1::Public,
                    policy_revision: fixture_id("policy.fixture.v1"),
                },
                exact_terms: Vec::new(),
                subtokens: Vec::new(),
                sanitized_text: BoundedSanitizedText::new("fixture symbol")
                    .expect("bounded fixture text"),
            }));
            occurrences.push(occurrence);
        }

        let edges = calls
            .iter()
            .map(|(caller, callee)| CanonicalRelationEdgeV1 {
                from_occurrence: occurrences[*caller].clone(),
                to_occurrence: occurrences[*callee].clone(),
                kind: RelationEdgeKindV1::Calls,
                authority: EdgeAuthorityV1::SyntaxExact,
                evidence_span: SourceSpan {
                    start_byte: 0,
                    end_byte: 1,
                },
            })
            .collect::<Vec<_>>();
        let index = GenerationSymbolIndexV1::new(generation.clone(), records)
            .expect("fixture symbol index");
        let cancellation =
            CancellationSignal::active("cancel.dead-code-scope").expect("fixture cancellation");
        let store =
            HermeticCodeGraphProjectionStore::memory(&cancellation).expect("fixture projection");
        store
            .publish_indexed_with_cancellation(
                &generation,
                &edges,
                &chunks,
                &files,
                &index,
                Arc::new(NeverCancelled),
            )
            .expect("publish fixture generation");
        store
            .verified_store(&generation)
            .expect("open fixture generation")
            .interactive_reader_with_cancellation(&generation, Arc::new(NeverCancelled))
            .expect("fixture reader")
    }

    fn reported_paths(symbols: &[super::CodeGraphSymbolSummaryV1]) -> Vec<&str> {
        symbols
            .iter()
            .map(|symbol| {
                symbol
                    .binding
                    .as_ref()
                    .and_then(|binding| binding.logical_path.as_deref())
                    .expect("reported symbol carries its logical path")
            })
            .collect()
    }

    /// A fixture corpus that sorts ahead of product source used to consume the
    /// whole page: the limit was applied to the unfiltered census, so no
    /// `crates/` symbol was ever reported.
    #[tokio::test]
    async fn path_prefix_bounds_the_limit_to_the_filtered_symbols() {
        let reader = fixture_reader(
            &[
                FixtureSymbol {
                    path: "benchmark_data/index-bench/a.rs",
                    name: "bench_alpha",
                    kind: NodeKind::Function,
                },
                FixtureSymbol {
                    path: "benchmark_data/index-bench/b.rs",
                    name: "bench_beta",
                    kind: NodeKind::Function,
                },
                FixtureSymbol {
                    path: "crates/product/src/lib.rs",
                    name: "orphan_gamma",
                    kind: NodeKind::Function,
                },
            ],
            &[],
        );
        let manager = GraphQueryManager::new(&reader, Arc::new(NeverCancelled));

        let unscoped = manager
            .find_dead_code(&[NodeKind::Function], false, None, Some(2))
            .await
            .expect("unscoped dead-code census");
        assert_eq!(
            reported_paths(&unscoped),
            vec![
                "benchmark_data/index-bench/a.rs",
                "benchmark_data/index-bench/b.rs"
            ],
            "an unscoped census keeps reporting the whole graph in path order"
        );

        let scoped = manager
            .find_dead_code(&[NodeKind::Function], false, Some("crates"), Some(2))
            .await
            .expect("scoped dead-code census");
        assert_eq!(
            reported_paths(&scoped),
            vec!["crates/product/src/lib.rs"],
            "the prefix must be applied before the limit truncates the page"
        );
    }

    #[tokio::test]
    async fn unresolved_lookup_only_checks_reportable_targets_before_paging() {
        let mut symbols = (0..128)
            .map(|_| FixtureSymbol {
                path: "crates_extra/other.rs",
                name: "other",
                kind: NodeKind::Function,
            })
            .collect::<Vec<_>>();
        for name in ["called", "main", "first", "second"] {
            symbols.push(FixtureSymbol {
                path: "crates/app.rs",
                name,
                kind: NodeKind::Function,
            });
        }
        let reader = fixture_reader(&symbols, &[(0, 128)]);
        let manager = GraphQueryManager::new(&reader, Arc::new(NeverCancelled));
        let kinds = &[NodeKind::Function];
        let (candidates, targets) = manager
            .dead_code_candidates(kinds, false, Some("crates"))
            .expect("scoped unresolved-call candidates");
        assert_eq!(
            candidates
                .iter()
                .map(|symbol| symbol.metadata.as_ref().unwrap().simple_name.as_str())
                .collect::<Vec<_>>(),
            ["first", "second"],
            "only the two uncalled non-entrypoints need unresolved-call lookup"
        );
        assert!(candidates.iter().map(|s| &s.occurrence).eq(&targets));

        let page = manager
            .find_dead_code(kinds, false, Some("crates"), Some(1))
            .await
            .expect("scoped dead-code page");
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].metadata.as_ref().unwrap().simple_name, "first");
    }

    /// Scoping the report must not turn an outside caller into no caller.
    #[tokio::test]
    async fn path_prefix_does_not_discard_callers_outside_the_prefix() {
        let reader = fixture_reader(
            &[
                FixtureSymbol {
                    path: "benchmark_data/index-bench/a.rs",
                    name: "bench_caller",
                    kind: NodeKind::Function,
                },
                FixtureSymbol {
                    path: "crates/product/src/lib.rs",
                    name: "called_from_the_corpus",
                    kind: NodeKind::Function,
                },
                FixtureSymbol {
                    path: "crates/product/src/orphan.rs",
                    name: "orphan_delta",
                    kind: NodeKind::Function,
                },
            ],
            &[(0, 1)],
        );
        let manager = GraphQueryManager::new(&reader, Arc::new(NeverCancelled));

        let scoped = manager
            .find_dead_code(&[NodeKind::Function], false, Some("crates"), Some(10))
            .await
            .expect("scoped dead-code census");

        assert_eq!(
            reported_paths(&scoped),
            vec!["crates/product/src/orphan.rs"],
            "a symbol called only from outside the prefix is still alive"
        );
    }

    #[tokio::test]
    async fn data_file_symbols_are_not_dead_code_candidates() {
        let reader = fixture_reader(
            &[
                FixtureSymbol {
                    path: "docs/guide.md",
                    name: "usage_heading",
                    kind: NodeKind::Module,
                },
                FixtureSymbol {
                    path: "package.json",
                    name: "engines",
                    kind: NodeKind::Const,
                },
                FixtureSymbol {
                    path: "config/settings.toml",
                    name: "server",
                    kind: NodeKind::Module,
                },
                FixtureSymbol {
                    path: "config/ci.yaml",
                    name: "jobs",
                    kind: NodeKind::Module,
                },
                FixtureSymbol {
                    path: "config/workflow.yml",
                    name: "on",
                    kind: NodeKind::Const,
                },
                FixtureSymbol {
                    path: "src/lib.rs",
                    name: "orphan_module",
                    kind: NodeKind::Module,
                },
                FixtureSymbol {
                    path: "src/limits.rs",
                    name: "limit",
                    kind: NodeKind::Static,
                },
            ],
            &[],
        );
        let manager = GraphQueryManager::new(&reader, Arc::new(NeverCancelled));

        for kinds in [&[NodeKind::Module][..], &[]] {
            let dead = manager
                .find_dead_code(kinds, false, None, Some(10))
                .await
                .expect("dead-code census");
            assert_eq!(reported_paths(&dead), vec!["src/lib.rs"]);
        }
    }

    #[tokio::test]
    async fn value_kinds_are_refused_instead_of_reported() {
        let reader = fixture_reader(
            &[FixtureSymbol {
                path: "src/lib.rs",
                name: "orphan_code",
                kind: NodeKind::Function,
            }],
            &[],
        );
        let manager = GraphQueryManager::new(&reader, Arc::new(NeverCancelled));

        for kind in [NodeKind::Const, NodeKind::Static] {
            let error = manager
                .find_dead_code(&[NodeKind::Function, kind.clone()], true, None, Some(10))
                .await
                .expect_err("a value kind cannot be judged");
            let GraphQueryError::Read(CodeGraphReadError::InvalidRequest { detail }) = &error
            else {
                panic!("a value kind must be an invalid request: {error:?}");
            };
            assert!(detail.contains(&format!("`{}`", kind.as_str())), "{detail}");
        }
    }
}
