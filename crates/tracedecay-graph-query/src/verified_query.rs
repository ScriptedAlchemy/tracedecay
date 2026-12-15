//! Generation-pinned verified graph query and the open-only admission port.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

use crate::{GraphQueryError, GraphQueryResult as Result};
use tracedecay_code_index::chunks::CodeIndexImportEvidenceV1;
use tracedecay_code_index::graph_projection::{
    CodeGraphCensusV1, CodeGraphDegreeRankingV1, CodeGraphEdgeKindCountsV1,
    CodeGraphFileDependenciesV1, CodeGraphImpactBatchV1, CodeGraphInteractiveReader,
    CodeGraphPathSearchV1, CodeGraphRankedNeighborsV1, CodeGraphReadCostMeter,
    CodeGraphReadinessRequirement, CodeGraphSemanticEdgeV1, CodeGraphSymbolDegreesV1,
    CodeGraphSymbolPageV1, CodeGraphSymbolPredicate, CodeGraphSymbolSearchPageV1,
    CodeGraphSymbolSummaryV1, CodeGraphUnresolvedCallSitesV1,
};
use tracedecay_contracts::retrieval::callable_code_operation;
use tracedecay_contracts::{
    ApplicationOperation, CallableCodeOperationKind, CancellationSignal, Deadline, RequestContext,
    RequestCostReceiptV1, RequestId,
};
use tracedecay_domain::code_intelligence::NodeKind;
use tracedecay_domain::{
    CanonicalRelationEdgeV1, CodeGenerationId, RelationEdgeKindV1, SanitizedCodeFileV1,
    SymbolOccurrenceId,
};
use tracedecay_graph_db::GraphCancellation;
use tracedecay_runtime_core::path_safety::plain_host_path;

use super::projection::SanitizedGraphSourceReader;
use super::queries::{FileDependentsV1, GraphQueryManager};
use super::source_authority::AdmittedSourceAuthority;
use super::{
    CodeGraphOpenPolicy, CodeGraphProjectionReadPort, CodeGraphReadAdmissionPort,
    CodeGraphReadAdmissionRequest, CodeGraphReadError, CodeGraphReadRequest,
    application_graph_cancellation,
};
use crate::SourceReadContext;
use crate::context::source_read;
use tracedecay_session_memory::context::{RequestInterruption, run_deadline_signal_interruptible};

/// Inputs required to admit and open one verified graph query.
#[derive(Clone)]
pub struct VerifiedGraphQueryRequest<'a> {
    pub operation: &'a ApplicationOperation,
    pub request_id: RequestId,
    pub deadline: Deadline,
    pub cancellation: &'a CancellationSignal,
    /// The residency the read's answer needs before the open returns.
    pub readiness: CodeGraphReadinessRequirement,
    pub open_policy: CodeGraphOpenPolicy,
}

impl<'a> VerifiedGraphQueryRequest<'a> {
    pub fn new(
        operation: &'a ApplicationOperation,
        request_id: RequestId,
        deadline: Deadline,
        cancellation: &'a CancellationSignal,
    ) -> Self {
        Self {
            operation,
            request_id,
            deadline,
            cancellation,
            readiness: CodeGraphReadinessRequirement::Catalog,
            open_policy: CodeGraphOpenPolicy::AwaitRewarm,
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
}

pub type VerifiedGraphQueryFuture<'a> =
    Pin<Box<dyn Future<Output = Result<VerifiedGraphQuery>> + Send + 'a>>;

/// Open-only boundary for an admitted verified graph query.
///
/// Implementations close over projection and admission authorities. `open`
/// never names a composition-root type.
pub trait VerifiedGraphQueryPort: Send + Sync {
    fn open<'a>(&'a self, request: VerifiedGraphQueryRequest<'a>) -> VerifiedGraphQueryFuture<'a>;
}

impl<T> VerifiedGraphQueryPort for Arc<T>
where
    T: VerifiedGraphQueryPort + ?Sized,
{
    fn open<'a>(&'a self, request: VerifiedGraphQueryRequest<'a>) -> VerifiedGraphQueryFuture<'a> {
        (**self).open(request)
    }
}

/// Closes over admission, projection, and an optional admitted project source.
/// `open` never names a composition-root type.
pub struct AdmittedVerifiedGraphQueryPort {
    admission: Arc<dyn CodeGraphReadAdmissionPort>,
    projection: Arc<dyn CodeGraphProjectionReadPort>,
    source: Option<SourceReadContext>,
}

impl AdmittedVerifiedGraphQueryPort {
    pub fn new(
        admission: Arc<dyn CodeGraphReadAdmissionPort>,
        projection: Arc<dyn CodeGraphProjectionReadPort>,
        source: Option<SourceReadContext>,
    ) -> Self {
        Self {
            admission,
            projection,
            source,
        }
    }
}

impl VerifiedGraphQueryPort for AdmittedVerifiedGraphQueryPort {
    fn open<'a>(&'a self, request: VerifiedGraphQueryRequest<'a>) -> VerifiedGraphQueryFuture<'a> {
        Box::pin(open_verified_graph_query(
            &*self.admission,
            &*self.projection,
            request,
            self.source.as_ref(),
        ))
    }
}

#[must_use]
pub fn admitted_verified_graph_query_port_with_source(
    admission: Arc<dyn CodeGraphReadAdmissionPort>,
    projection: Arc<dyn CodeGraphProjectionReadPort>,
    source: Option<SourceReadContext>,
) -> Arc<dyn VerifiedGraphQueryPort> {
    Arc::new(AdmittedVerifiedGraphQueryPort::new(
        admission, projection, source,
    ))
}

/// Generation-pinned analytical queries over the verified Grafeo projection.
pub struct VerifiedGraphQuery {
    /// Counts every store read on [`Self::cost`].
    reader: CodeGraphInteractiveReader,
    cost: CodeGraphReadCostMeter,
    cancellation: Arc<dyn GraphCancellation>,
    request_context: RequestContext,
    source: Option<AdmittedSourceAuthority>,
    sanitized_source: Option<SanitizedGraphSourceReader>,
    live_cancellation: CancellationSignal,
    freshness: super::CodeGraphReadFreshnessV1,
}

impl VerifiedGraphQuery {
    #[cfg(any(test, feature = "test-helpers"))]
    pub fn from_fixture_reader(
        reader: CodeGraphInteractiveReader,
        cancellation: Arc<dyn GraphCancellation>,
        request_context: RequestContext,
    ) -> Self {
        Self::from_admitted_parts(
            reader,
            cancellation,
            request_context,
            None,
            CancellationSignal::active("cancel.verified-graph-query.fixture")
                .expect("fixture cancellation"),
            super::CodeGraphReadFreshnessV1::Current,
        )
    }

    /// Fixture-only source binding. It runs the same validation and freeze as
    /// the admitted open path.
    #[cfg(any(test, feature = "test-helpers"))]
    pub fn with_source(mut self, source: SourceReadContext) -> Self {
        self.source = Some(
            AdmittedSourceAuthority::capture(&self.request_context, source)
                .expect("fixture source authority matches the fixture scope"),
        );
        self
    }

    fn from_admitted_parts(
        reader: CodeGraphInteractiveReader,
        cancellation: Arc<dyn GraphCancellation>,
        request_context: RequestContext,
        source: Option<AdmittedSourceAuthority>,
        live_cancellation: CancellationSignal,
        freshness: super::CodeGraphReadFreshnessV1,
    ) -> Self {
        let cost = CodeGraphReadCostMeter::start();
        Self {
            reader: reader.metered(&cost),
            cost,
            cancellation,
            request_context,
            source,
            sanitized_source: None,
            live_cancellation,
            freshness,
        }
    }

    pub fn request_context(&self) -> &RequestContext {
        &self.request_context
    }

    /// The live cancellation signal bound to this admitted query.
    pub fn cancellation_signal(&self) -> &CancellationSignal {
        &self.live_cancellation
    }

    /// What this query has cost its stores since it was opened.
    pub fn read_cost(&self) -> RequestCostReceiptV1 {
        self.cost.receipt()
    }

    /// Freshness of the generation this query answers from, as proven by the
    /// projection open: current, or the last complete seated generation
    /// served while the scheduler rebuilds.
    pub fn freshness(&self) -> super::CodeGraphReadFreshnessV1 {
        self.freshness
    }

    pub(crate) fn manager(&self) -> GraphQueryManager<'_> {
        GraphQueryManager::new(&self.reader, Arc::clone(&self.cancellation))
    }

    fn bound_source(&self) -> Result<&AdmittedSourceAuthority> {
        self.refuse_if_bound_closed()?;
        self.source
            .as_ref()
            .ok_or_else(|| CodeGraphReadError::Denied.into())
    }

    fn refuse_if_bound_closed(&self) -> Result<()> {
        refuse_if_query_closed(
            &self.request_context,
            self.request_context.deadline(),
            &self.live_cancellation,
        )
    }

    async fn await_bound<T>(&self, future: impl Future<Output = Result<T>>) -> Result<T> {
        self.refuse_if_bound_closed()?;
        let result = await_graph_port_wait(
            self.request_context.deadline(),
            &self.live_cancellation,
            future,
        )
        .await?;
        self.refuse_if_bound_closed()?;
        result
    }

    pub fn project_root(&self) -> Result<&Path> {
        Ok(self.bound_source()?.project_root())
    }

    pub fn project_id(&self) -> Result<&str> {
        Ok(self.bound_source()?.project_id())
    }

    #[tracing::instrument(name = "usecases.graph.verified.dead_code", level = "trace", skip_all)]
    pub async fn find_dead_code(
        &self,
        kinds: &[NodeKind],
        include_public: bool,
        path_prefix: Option<&str>,
        limit: usize,
    ) -> Result<Vec<CodeGraphSymbolSummaryV1>> {
        self.await_bound(self.manager().find_dead_code(
            kinds,
            include_public,
            path_prefix,
            Some(limit),
        ))
        .await
    }

    #[tracing::instrument(name = "usecases.graph.verified.circular", level = "trace", skip_all)]
    pub async fn find_circular_dependencies(&self) -> Result<Vec<Vec<String>>> {
        self.await_bound(self.manager().find_circular_dependencies())
            .await
    }

    #[tracing::instrument(
        name = "usecases.graph.verified.file_adjacency",
        level = "trace",
        skip_all
    )]
    pub async fn build_file_adjacency(
        &self,
        path_prefix: Option<&str>,
    ) -> Result<HashMap<String, HashSet<String>>> {
        self.await_bound(self.manager().build_file_adjacency(path_prefix))
            .await
    }

    #[tracing::instrument(
        name = "usecases.graph.verified.file_dependents",
        level = "trace",
        skip_all
    )]
    pub async fn get_file_dependents(&self, file_path: &str) -> Result<FileDependentsV1> {
        self.await_bound(self.manager().get_file_dependents(file_path))
            .await
    }

    #[tracing::instrument(
        name = "usecases.graph.verified.health_snapshot",
        level = "trace",
        skip_all
    )]
    pub async fn verified_health_snapshot(
        &self,
        path_prefix: Option<&str>,
    ) -> Result<super::health::VerifiedHealthSnapshotV1> {
        self.await_bound(super::health::compute_verified_health_snapshot(
            &self.manager(),
            path_prefix,
        ))
        .await
    }

    pub fn resolve_indexed_source_file(&self, file: &str) -> Result<(PathBuf, String)> {
        let source = self.bound_source()?;
        let (absolute, display) = source_read::resolve_indexed_source_file(
            source.project_root(),
            &self.reader,
            Arc::clone(&self.cancellation),
            file,
        )?;
        // The resolved file is always `canonicalize`d, `\\?\`-prefixed on
        // Windows, while the admitted root may carry the plain identity.
        if !plain_host_path(&absolute).starts_with(plain_host_path(source.project_root())) {
            return Err(CodeGraphReadError::Denied.into());
        }
        Ok((absolute, display))
    }

    pub fn generation(&self) -> &CodeGenerationId {
        self.reader.generation()
    }

    pub fn has_unresolved_callers(&self, targets: &[SymbolOccurrenceId]) -> Result<bool> {
        self.refuse_if_bound_closed()?;
        self.reader
            .has_unresolved_callers(targets, None, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    /// A bounded read of the sealed caller's recorded unresolved sites.
    /// Admission, cancellation and cost accounting use this query's lease.
    pub fn unresolved_call_sites(
        &self,
        occurrence: &SymbolOccurrenceId,
        max_references: usize,
    ) -> Result<Option<CodeGraphUnresolvedCallSitesV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .unresolved_call_sites(occurrence, max_references, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    /// Whether the generation's catalog is built and serving; never starts
    /// or waits on a build.
    pub fn catalog_is_resident(&self) -> bool {
        self.reader.catalog_is_resident()
    }

    pub fn symbol_summary(
        &self,
        occurrence: &SymbolOccurrenceId,
    ) -> Result<Option<CodeGraphSymbolSummaryV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .symbol_summary(occurrence, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn symbols_page(
        &self,
        after: Option<&SymbolOccurrenceId>,
        max_symbols: usize,
    ) -> Result<CodeGraphSymbolPageV1> {
        self.refuse_if_bound_closed()?;
        self.reader
            .symbols_page(after, max_symbols, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn files(&self, max_files: usize) -> Result<Vec<SanitizedCodeFileV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .files(max_files, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn files_under_directory(
        &self,
        prefix: &str,
        after: Option<&str>,
        limit: usize,
    ) -> Result<Vec<SanitizedCodeFileV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .files_under_directory(prefix, after, limit, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn file_by_logical_path(&self, path: &str) -> Result<Option<SanitizedCodeFileV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .file_by_logical_path(path, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    /// Read only source whose sanitized bytes still match a file in this
    /// admitted generation. The source reader is attached to the checkout.
    pub async fn sanitized_file(&self, path: &str) -> Result<String> {
        let read = self
            .sanitized_source
            .as_ref()
            .ok_or(CodeGraphReadError::Denied)?;
        let file = self
            .file_by_logical_path(path)?
            .ok_or_else(|| CodeGraphReadError::Refused {
                detail: "source has no sealed file occurrence".to_owned(),
            })?;
        self.await_bound(async { read(file).await.map_err(GraphQueryError::from) })
            .await
    }

    /// Generation-wide counts with the `largest_files` most symbol-dense
    /// files, from aggregates the catalog derived when it was built.
    pub fn census(&self, largest_files: usize) -> Result<CodeGraphCensusV1> {
        self.refuse_if_bound_closed()?;
        self.reader
            .census(largest_files, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn degree_ranking(&self, top: usize) -> Result<CodeGraphDegreeRankingV1> {
        self.refuse_if_bound_closed()?;
        self.reader
            .degree_ranking(top, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn search_symbols(
        &self,
        query: &str,
        admit: Option<&CodeGraphSymbolPredicate<'_>>,
        offset: usize,
        limit: usize,
    ) -> Result<CodeGraphSymbolSearchPageV1> {
        self.refuse_if_bound_closed()?;
        self.reader
            .search_symbols(query, admit, offset, limit, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn edge_kind_counts(
        &self,
        occurrence: &SymbolOccurrenceId,
    ) -> Result<CodeGraphEdgeKindCountsV1> {
        self.refuse_if_bound_closed()?;
        self.reader
            .edge_kind_counts(occurrence, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn degrees(
        &self,
        occurrences: &[SymbolOccurrenceId],
    ) -> Result<Vec<CodeGraphSymbolDegreesV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .degrees(occurrences, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn file_dependencies(&self) -> Result<CodeGraphFileDependenciesV1> {
        self.refuse_if_bound_closed()?;
        self.manager().file_dependencies()
    }

    pub fn find_symbols(
        &self,
        predicate: &CodeGraphSymbolPredicate<'_>,
        limit: usize,
    ) -> Result<Vec<CodeGraphSymbolSummaryV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .find_symbols(predicate, limit, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    /// Returns one stable page restricted to the requested logical files.
    ///
    /// Resolution goes through the per-file catalog index rather than the
    /// whole-corpus occurrence stream, a page for a handful of changed
    /// files must never hydrate every symbol in the generation. The canonical
    /// stream orders by occurrence, so sorting the per-file union preserves
    /// the exact page identity the stream scan produced.
    /// `max_symbols_examined` bounds the requested files' combined symbol
    /// count; exhausting it is a typed budget refusal rather than a false
    /// end-of-page result.
    #[tracing::instrument(
        name = "usecases.graph.verified.file_symbols_page",
        level = "trace",
        skip_all
    )]
    pub fn symbols_in_logical_files_page(
        &self,
        logical_paths: &HashSet<String>,
        after: Option<&SymbolOccurrenceId>,
        limit: usize,
        max_symbols_examined: usize,
    ) -> Result<CodeGraphSymbolPageV1> {
        self.refuse_if_bound_closed()?;
        self.manager().symbols_in_logical_files_page(
            logical_paths,
            after,
            limit,
            max_symbols_examined,
        )
    }

    pub fn symbols_in_logical_file(
        &self,
        logical_path: &str,
        limit: usize,
    ) -> Result<Vec<CodeGraphSymbolSummaryV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .symbols_in_logical_file(logical_path, limit, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn resolve_simple_name(
        &self,
        name: &str,
        kind: Option<&str>,
        limit: usize,
    ) -> Result<Vec<CodeGraphSymbolSummaryV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .resolve_simple_name(name, kind, limit, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn suggest_simple_names(&self, name: &str, limit: usize) -> Result<Vec<String>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .suggest_simple_names(name, limit, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    pub fn external_type_import_candidates(
        &self,
        query: &str,
        scope_prefix: Option<&str>,
        limit: usize,
    ) -> Result<Vec<CodeIndexImportEvidenceV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .external_type_import_candidates(
                query,
                scope_prefix,
                limit,
                Arc::clone(&self.cancellation),
            )
            .map_err(GraphQueryError::from)
    }

    pub fn resolve_qualified_name(
        &self,
        qualified_name: &str,
        kind: Option<&str>,
        limit: usize,
    ) -> Result<Vec<CodeGraphSymbolSummaryV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .resolve_qualified_name(qualified_name, kind, limit, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    #[tracing::instrument(name = "usecases.graph.verified.callers", level = "trace", skip_all)]
    pub fn callers(
        &self,
        seeds: &[SymbolOccurrenceId],
        kinds: &[RelationEdgeKindV1],
        max_relations: usize,
    ) -> Result<Vec<Vec<CodeGraphSemanticEdgeV1>>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .callers(seeds, kinds, max_relations, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    #[tracing::instrument(
        name = "usecases.graph.verified.callers_truncated",
        level = "trace",
        skip_all
    )]
    pub fn callers_truncated(
        &self,
        seeds: &[SymbolOccurrenceId],
        kinds: &[RelationEdgeKindV1],
        max_relations: usize,
    ) -> Result<Vec<Vec<CodeGraphSemanticEdgeV1>>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .callers_truncated(seeds, kinds, max_relations, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    #[tracing::instrument(name = "usecases.graph.verified.callees", level = "trace", skip_all)]
    pub fn callees(
        &self,
        seeds: &[SymbolOccurrenceId],
        kinds: &[RelationEdgeKindV1],
        max_relations: usize,
    ) -> Result<Vec<Vec<CodeGraphSemanticEdgeV1>>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .callees(seeds, kinds, max_relations, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    #[tracing::instrument(
        name = "usecases.graph.verified.callees_truncated",
        level = "trace",
        skip_all
    )]
    pub fn callees_truncated(
        &self,
        seeds: &[SymbolOccurrenceId],
        kinds: &[RelationEdgeKindV1],
        max_relations: usize,
    ) -> Result<Vec<Vec<CodeGraphSemanticEdgeV1>>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .callees_truncated(seeds, kinds, max_relations, Arc::clone(&self.cancellation))
            .map_err(GraphQueryError::from)
    }

    #[tracing::instrument(
        name = "usecases.graph.verified.ranked_neighbors",
        level = "trace",
        skip_all
    )]
    pub fn ranked_neighbors(
        &self,
        seeds: &[SymbolOccurrenceId],
        kind_rank: fn(RelationEdgeKindV1) -> u8,
        max_relations: usize,
        limit: usize,
    ) -> Result<CodeGraphRankedNeighborsV1> {
        self.refuse_if_bound_closed()?;
        self.reader
            .ranked_neighbors(
                seeds,
                kind_rank,
                max_relations,
                limit,
                Arc::clone(&self.cancellation),
            )
            .map_err(GraphQueryError::from)
    }

    pub fn edges_among(
        &self,
        occurrences: &[SymbolOccurrenceId],
        kinds: &[RelationEdgeKindV1],
        max_relations: usize,
    ) -> Result<Vec<CanonicalRelationEdgeV1>> {
        self.refuse_if_bound_closed()?;
        self.reader
            .edges_among(
                occurrences,
                kinds,
                max_relations,
                Arc::clone(&self.cancellation),
            )
            .map_err(GraphQueryError::from)
    }

    /// Bounded shortest path over the same admitted, metered generation as
    /// the other graph reads. An exhausted frontier and a depth cut remain
    /// distinct in the reader's result.
    #[tracing::instrument(
        name = "usecases.graph.verified.shortest_path",
        level = "trace",
        skip_all
    )]
    pub fn shortest_path(
        &self,
        from: &SymbolOccurrenceId,
        to: &SymbolOccurrenceId,
        kinds: &[RelationEdgeKindV1],
        max_depth: u32,
        max_relations_per_hop: usize,
    ) -> Result<CodeGraphPathSearchV1> {
        self.refuse_if_bound_closed()?;
        self.reader
            .shortest_path(
                from,
                to,
                kinds,
                max_depth,
                max_relations_per_hop,
                Arc::clone(&self.cancellation),
            )
            .map_err(GraphQueryError::from)
    }

    #[tracing::instrument(name = "usecases.graph.verified.impact", level = "trace", skip_all)]
    pub fn impact(
        &self,
        seeds: &[SymbolOccurrenceId],
        kinds: &[RelationEdgeKindV1],
        max_depth: u32,
        max_symbols: usize,
        max_relations_per_hop: usize,
    ) -> Result<CodeGraphImpactBatchV1> {
        self.refuse_if_bound_closed()?;
        self.reader
            .impact(
                seeds,
                kinds,
                max_depth,
                max_symbols,
                max_relations_per_hop,
                Arc::clone(&self.cancellation),
            )
            .map_err(GraphQueryError::from)
    }

    /// Finds the requested files that contain functions targeted by canonical
    /// annotation edges whose source is a recognized test annotation marker.
    ///
    /// The request resolves through the per-file catalog index instead of
    /// the whole-corpus symbol stream: the four recognized markers are
    /// lexically attached attributes, so a marker always occupies the same
    /// file as the function it annotates, and only the requested files can
    /// contribute either endpoint.
    #[tracing::instrument(
        name = "usecases.graph.verified.test_annotated_files",
        level = "trace",
        skip_all
    )]
    pub fn test_annotated_logical_files(
        &self,
        logical_paths: &HashSet<String>,
        max_symbols: usize,
        max_relations: usize,
    ) -> Result<HashSet<String>> {
        self.refuse_if_bound_closed()?;
        let mut symbols = Vec::new();
        for path in logical_paths {
            let budget = max_symbols
                .checked_sub(symbols.len())
                .filter(|remaining| *remaining > 0)
                .ok_or_else(|| {
                    graph_budget_exhausted(
                        "verified test-attribution census exceeded its symbol budget",
                    )
                })?;
            let mut in_file = self.symbols_in_logical_file(path, budget.saturating_add(1))?;
            if in_file.len() > budget {
                return Err(graph_budget_exhausted(
                    "verified test-attribution census exceeded its symbol budget",
                ));
            }
            symbols.append(&mut in_file);
        }
        let mut paths = HashMap::new();
        let mut test_markers = HashSet::new();
        for symbol in &symbols {
            let binding = symbol.binding.as_ref().ok_or_else(|| {
                graph_corrupt("verified graph symbol is missing its file binding")
            })?;
            let path = binding.logical_path.as_ref().ok_or_else(|| {
                graph_corrupt("verified graph symbol is missing its logical file path")
            })?;
            let metadata = symbol.metadata.as_ref().ok_or_else(|| {
                graph_corrupt("verified graph symbol is missing lineage metadata")
            })?;
            paths.insert(symbol.occurrence.clone(), path.clone());
            if tracedecay_code_index::is_test_marker(metadata) {
                test_markers.insert(symbol.occurrence.clone());
            }
        }
        if test_markers.is_empty() {
            return Ok(HashSet::new());
        }
        // Outgoing annotation edges from the scoped markers alone; an
        // `edges_among` read would need every endpoint in its seed set.
        let markers = test_markers.iter().cloned().collect::<Vec<_>>();
        Ok(self
            .callees(&markers, &[RelationEdgeKindV1::Annotates], max_relations)?
            .into_iter()
            .flatten()
            .filter_map(|edge| paths.get(&edge.edge.to_occurrence).cloned())
            .collect())
    }
}

/// Admits the request and opens a verified query through the lower graph
/// ports. Every port wait, admission and projection open, is raced against
/// the canonical deadline/cancellation pair, and fresh time is rechecked after
/// each acquisition.
///
/// The composition-root adapter closes over those ports; this function never
/// names a root type, and the source authority is frozen from the supplied
/// context before the query exists, no later entry point accepts a runtime,
/// root, or database.
#[tracing::instrument(name = "usecases.graph.open_verified", level = "trace", skip_all)]
pub async fn open_verified_graph_query(
    admission: &dyn CodeGraphReadAdmissionPort,
    projection: &dyn CodeGraphProjectionReadPort,
    request: VerifiedGraphQueryRequest<'_>,
    source: Option<&SourceReadContext>,
) -> Result<VerifiedGraphQuery> {
    let observed_at = tracedecay_contracts::now_micros();
    let context = await_graph_port_wait(
        &request.deadline,
        request.cancellation,
        admission.admit(CodeGraphReadAdmissionRequest::new(
            request.operation,
            request.request_id.clone(),
            request.deadline.clone(),
            request.cancellation,
            observed_at,
        )),
    )
    .await??;
    refuse_if_query_closed(&context, &request.deadline, request.cancellation)?;
    let source = source
        .map(|source| AdmittedSourceAuthority::capture(&context, source.clone()))
        .transpose()?;
    let graph_cancellation = application_graph_cancellation(request.cancellation);
    let observed_at = tracedecay_contracts::now_micros();
    refuse_if_query_closed(&context, &request.deadline, request.cancellation)?;
    let verified = await_graph_port_wait(
        &request.deadline,
        request.cancellation,
        projection.open(
            CodeGraphReadRequest::new(&context, observed_at, Arc::clone(&graph_cancellation))
                .with_readiness(request.readiness)
                .with_open_policy(request.open_policy)
                .with_deadline(request.deadline.clone())
                .with_live_cancellation(request.cancellation),
        ),
    )
    .await??;
    refuse_if_query_closed(&context, &request.deadline, request.cancellation)?;
    let observed_at = tracedecay_contracts::now_micros();
    let reader = verified.reader_with_cancellation(
        &context,
        observed_at,
        Arc::clone(&graph_cancellation),
    )?;
    refuse_if_query_closed(&context, &request.deadline, request.cancellation)?;
    let mut graph = VerifiedGraphQuery::from_admitted_parts(
        reader,
        graph_cancellation,
        context,
        source,
        request.cancellation.clone(),
        verified.freshness(),
    );
    if callable_code_operation(CallableCodeOperationKind::SourceMetadata)
        .is_ok_and(|operation| &operation == request.operation)
    {
        graph.sanitized_source = verified.sanitized_source;
    }
    Ok(graph)
}

async fn await_graph_port_wait<T>(
    deadline: &Deadline,
    cancellation: &CancellationSignal,
    future: impl Future<Output = T>,
) -> Result<T> {
    match run_deadline_signal_interruptible(deadline, cancellation, future).await {
        Ok(result) => Ok(result),
        Err(RequestInterruption::Cancelled) => Err(CodeGraphReadError::Cancelled.into()),
        Err(RequestInterruption::DeadlineExceeded) => Err(CodeGraphReadError::TimedOut.into()),
    }
}

fn refuse_if_query_closed(
    context: &RequestContext,
    deadline: &Deadline,
    cancellation: &CancellationSignal,
) -> Result<()> {
    if cancellation.is_cancelled() {
        return Err(CodeGraphReadError::Cancelled.into());
    }
    let observed_at = tracedecay_contracts::now_micros();
    if deadline.is_elapsed_at(observed_at) {
        return Err(CodeGraphReadError::TimedOut.into());
    }
    match context.admission_at(observed_at) {
        tracedecay_contracts::RequestAdmission::Admitted => Ok(()),
        tracedecay_contracts::RequestAdmission::Cancelled => {
            Err(CodeGraphReadError::Cancelled.into())
        }
        tracedecay_contracts::RequestAdmission::TimedOut => {
            Err(CodeGraphReadError::TimedOut.into())
        }
        tracedecay_contracts::RequestAdmission::GrantExpired => {
            Err(CodeGraphReadError::Denied.into())
        }
    }
}

fn graph_budget_exhausted(detail: &str) -> GraphQueryError {
    CodeGraphReadError::BudgetExhausted {
        detail: detail.to_owned(),
    }
    .into()
}

fn graph_corrupt(detail: &str) -> GraphQueryError {
    CodeGraphReadError::Corrupt {
        detail: detail.to_owned(),
    }
    .into()
}
