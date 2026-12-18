use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Debug;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use tracedecay_contracts::CancellationSignal;
use tracedecay_domain::{
    BoundedSanitizedText, CanonicalRelationEdgeV1, ChunkerRevision, CodeGenerationId,
    CodeSearchChunkAnchorV1, CodeSearchChunkGrainV1, CodeSearchChunkV1, ComplexityAnalysisV1,
    ContentDigest, EdgeAuthorityV1, FileOccurrenceId, LanguageDescriptorRevision, LanguageId,
    PolicyRevisionId, RelationEdgeKindV1, SanitizedCodeFileV1, SanitizerRevision,
    SensitivityDecision, SensitivityLevelV1, SnapshotFileDispositionV1, SourceSpan,
    SymbolOccurrenceId,
};
use tracedecay_graph_db::{
    GraphCancellation, GraphGenerationManifest, GraphNamespace, GraphProjectorRevision,
    NeverCancelled, VerifiedGraphSnapshot,
};

use crate::chunks::CodeIndexUnresolvedReferenceV1;
use crate::graph_projection::builder::ProductionCodeGraphInputs;
use crate::graph_projection::schema::SYMBOL_LABEL;
use crate::graph_projection::warm_clock::WarmOwner;
use crate::graph_projection::{
    CODE_GRAPH_PROJECTOR_REVISION, CodeGraphCatalogReleaseV1, CodeGraphEngineReleaseV1,
    CodeGraphProjectionError, CodeGraphProjectionStore, CodeGraphReadCostMeter,
    CodeGraphReadinessRequirement, CodeGraphServingWarmthV1, CodeGraphSymbolSummaryV1,
    build_code_graph_manifest_inputs_checked, code_graph_projection_identity,
    current_generation_entity, has_label,
};
use crate::lineage::{GenerationSymbolIndexV1, LineageSymbolRecordV1};
mod imports;
mod warm_catalog;

struct CancelledNow;

impl GraphCancellation for CancelledNow {
    fn is_cancelled(&self) -> bool {
        true
    }
}

struct CancelAfter {
    observations: AtomicU64,
    allowed: u64,
}

impl GraphCancellation for CancelAfter {
    fn is_cancelled(&self) -> bool {
        self.observations.fetch_add(1, Ordering::Relaxed) >= self.allowed
    }
}

use tracedecay_domain::test_fixtures::id;

fn digest<T>(byte: char) -> T
where
    T: TryFrom<String>,
    <T as TryFrom<String>>::Error: Debug,
{
    T::try_from(format!("sha256:{}", byte.to_string().repeat(64))).expect("valid fixture digest")
}

fn generation() -> CodeGenerationId {
    id("generation.interactive.1")
}

fn edge(from: &str, to: &str, kind: RelationEdgeKindV1, start: u64) -> CanonicalRelationEdgeV1 {
    CanonicalRelationEdgeV1 {
        from_occurrence: id(from),
        to_occurrence: id(to),
        kind,
        authority: EdgeAuthorityV1::SyntaxExact,
        evidence_span: SourceSpan {
            start_byte: start,
            end_byte: start + 1,
        },
    }
}

fn chunk(symbol: &str, file: &str, ordinal: u32) -> CodeSearchChunkV1 {
    CodeSearchChunkV1 {
        id: id(&format!("chunk.{symbol}")),
        anchor: CodeSearchChunkAnchorV1 {
            generation_id: generation(),
            file_occurrence_id: id(file),
            symbol_occurrence_id: Some(id(symbol)),
            parent_chunk_id: None,
            source_span: SourceSpan {
                start_byte: 0,
                end_byte: 4,
            },
            grain: CodeSearchChunkGrainV1::SymbolBody,
            ordinal,
        },
        content_digest: digest::<ContentDigest>('c'),
        language_descriptor_revision: id::<LanguageDescriptorRevision>("language.rust.v1"),
        chunker_revision: id::<ChunkerRevision>("chunker.v1"),
        sanitizer_revision: id::<SanitizerRevision>("sanitizer.v1"),
        sensitivity: SensitivityDecision {
            level: SensitivityLevelV1::Public,
            policy_revision: id::<PolicyRevisionId>("policy.v1"),
        },
        exact_terms: Vec::new(),
        subtokens: Vec::new(),
        sanitized_text: BoundedSanitizedText::new("code").expect("bounded fixture text"),
    }
}

fn file(occurrence: &str, path: &str) -> SanitizedCodeFileV1 {
    SanitizedCodeFileV1 {
        file_occurrence_id: id(occurrence),
        logical_path: path.to_owned(),
        language: Some(LanguageId::new("rust").expect("valid language id")),
        content_digest: digest::<ContentDigest>('f'),
        disposition: SnapshotFileDispositionV1::Present,
    }
}

fn symbol_metadata(
    occurrence: &str,
    qualified_name: &str,
    kind: &str,
    identity_byte: char,
) -> LineageSymbolRecordV1 {
    LineageSymbolRecordV1 {
        occurrence: id(occurrence),
        identity: digest(identity_byte),
        qualified_name: qualified_name.to_owned(),
        simple_name: qualified_name
            .rsplit("::")
            .next()
            .unwrap_or(qualified_name)
            .to_owned(),
        kind: kind.to_owned(),
        visibility: "private".to_owned(),
        branches: 0,
        loops: 0,
        max_nesting: 0,
        complexity_analysis: ComplexityAnalysisV1::Complete,
        line_span: 1,
        start_line: 0,
        signature: None,
        docstring: None,
        is_async: false,
        derives: Vec::new(),
        skip_test_coverage: false,
        file_identity: digest('e'),
        content_digest: digest('d'),
    }
}

/// alpha::run -Calls-> beta::run, gamma::main -Calls-> alpha::run,
/// beta::Runner -Uses-> beta::run.
fn fixture_edges() -> Vec<CanonicalRelationEdgeV1> {
    vec![
        edge(
            "sym.alpha.run",
            "sym.beta.run",
            RelationEdgeKindV1::Calls,
            0,
        ),
        edge(
            "sym.gamma.main",
            "sym.alpha.run",
            RelationEdgeKindV1::Calls,
            2,
        ),
        edge(
            "sym.beta.runner",
            "sym.beta.run",
            RelationEdgeKindV1::Uses,
            4,
        ),
    ]
}

fn fixture_chunks() -> Vec<Arc<CodeSearchChunkV1>> {
    vec![
        Arc::new(chunk("sym.alpha.run", "file.f1", 0)),
        Arc::new(chunk("sym.beta.run", "file.f2", 1)),
        Arc::new(chunk("sym.beta.runner", "file.f2", 2)),
        Arc::new(chunk("sym.gamma.main", "file.f3", 3)),
    ]
}

fn fixture_files() -> Vec<SanitizedCodeFileV1> {
    vec![
        file("file.f1", "src/alpha.rs"),
        file("file.f2", "src/beta.rs"),
        file("file.f3", "src/gamma.rs"),
    ]
}

fn fixture_symbols() -> GenerationSymbolIndexV1 {
    GenerationSymbolIndexV1::new(
        generation(),
        vec![
            Arc::new(symbol_metadata(
                "sym.alpha.run",
                "alpha::run",
                "function",
                '1',
            )),
            Arc::new(symbol_metadata(
                "sym.beta.run",
                "beta::run",
                "function",
                '2',
            )),
            Arc::new(symbol_metadata(
                "sym.beta.runner",
                "beta::Runner",
                "struct",
                '3',
            )),
            Arc::new(symbol_metadata(
                "sym.gamma.main",
                "gamma::main",
                "function",
                '4',
            )),
        ],
    )
    .expect("valid fixture symbol index")
}

fn production_manifest() -> GraphGenerationManifest {
    production_manifest_with_unresolved_calls(&[])
}

fn production_manifest_with_unresolved_calls(
    unresolved_calls: &[CodeIndexUnresolvedReferenceV1],
) -> GraphGenerationManifest {
    let projection =
        code_graph_projection_identity(GraphNamespace::new("code-graph").expect("namespace"))
            .expect("projection identity");
    let files = fixture_files();
    let symbols = fixture_symbols();
    build_code_graph_manifest_inputs_checked(
        projection,
        &generation(),
        &fixture_edges(),
        &fixture_chunks(),
        Some(ProductionCodeGraphInputs {
            files: &files,
            symbols: &symbols,
            imports: &[],
            unresolved_calls,
        }),
        &GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())
            .expect("projector revision"),
        &|| Ok(()),
    )
    .expect("valid fixture manifest")
}

fn large_production_manifest(symbol_count: usize) -> GraphGenerationManifest {
    let projection =
        code_graph_projection_identity(GraphNamespace::new("code-graph").expect("namespace"))
            .expect("projection identity");
    let files = vec![file("file.f1", "src/alpha.rs")];
    let mut chunks = Vec::with_capacity(symbol_count);
    let mut symbols = Vec::with_capacity(symbol_count);
    for index in 0..symbol_count {
        let occurrence = format!("sym.bulk.{index:05}");
        let qualified_name = if index % 2 == 0 {
            format!("bulk::Needle{index}")
        } else {
            format!("bulk::Other{index}")
        };
        chunks.push(Arc::new(chunk(&occurrence, "file.f1", index as u32)));
        let mut metadata = symbol_metadata(&occurrence, &qualified_name, "function", '1');
        metadata.identity = id(&format!("sha256:{index:064x}"));
        symbols.push(Arc::new(metadata));
    }
    let symbols =
        GenerationSymbolIndexV1::new(generation(), symbols).expect("large fixture symbol index");
    build_code_graph_manifest_inputs_checked(
        projection,
        &generation(),
        &[],
        &chunks,
        Some(ProductionCodeGraphInputs {
            files: &files,
            symbols: &symbols,
            imports: &[],
            unresolved_calls: &[],
        }),
        &GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())
            .expect("projector revision"),
        &|| Ok(()),
    )
    .expect("large fixture manifest")
}

fn store_for(manifest: GraphGenerationManifest) -> CodeGraphProjectionStore {
    let snapshot = VerifiedGraphSnapshot::memory(manifest, Arc::new(NeverCancelled))
        .expect("open memory snapshot");
    CodeGraphProjectionStore::from_verified_snapshot(snapshot, generation())
        .expect("open verified store")
}

fn reader(store: &CodeGraphProjectionStore) -> super::CodeGraphInteractiveReader {
    let cancellation =
        CancellationSignal::active("cancellation.interactive.fixture").expect("valid token");
    store
        .interactive_reader(&generation(), &cancellation)
        .expect("open interactive reader")
}

fn request() -> Arc<dyn GraphCancellation> {
    Arc::new(NeverCancelled)
}

fn occurrences(summaries: &[CodeGraphSymbolSummaryV1]) -> Vec<String> {
    let mut names: Vec<_> = summaries
        .iter()
        .map(|summary| summary.occurrence.as_str().to_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn symbol_find_is_bounded_ordered_and_cancellable_during_large_scans() {
    let reader = reader(&store_for(large_production_manifest(5_000)));
    reader
        .symbols_page(None, 1, request())
        .expect("warm large fixture catalog");

    let hits = reader
        .find_symbols(
            &|_, _, metadata| {
                metadata.is_some_and(|metadata| metadata.simple_name.starts_with("Needle"))
            },
            3,
            request(),
        )
        .expect("bounded symbol find");
    assert_eq!(
        occurrences(&hits),
        vec![
            "sym.bulk.00000".to_owned(),
            "sym.bulk.00002".to_owned(),
            "sym.bulk.00004".to_owned(),
        ]
    );

    let cancellation = Arc::new(CancelAfter {
        observations: AtomicU64::new(0),
        allowed: 4,
    });
    let error = reader
        .find_symbols(&|_, _, _| false, 1, cancellation)
        .expect_err("a long catalog scan must observe cancellation");
    assert_eq!(error, CodeGraphProjectionError::Cancelled);
}

#[test]
fn symbol_find_denies_a_pre_cancelled_read() {
    let reader = reader(&store_for(production_manifest()));
    let error = reader
        .find_symbols(&|_, _, _| true, 1, Arc::new(CancelledNow))
        .expect_err("cancelled symbol find must be refused");
    assert_eq!(error, CodeGraphProjectionError::Cancelled);
}

#[test]
fn file_and_page_listings_cover_the_generation_exactly_once() {
    let reader = reader(&store_for(production_manifest()));
    let in_beta = reader
        .symbols_in_file(&id::<FileOccurrenceId>("file.f2"), 8, request())
        .expect("file listing");
    assert_eq!(
        occurrences(&in_beta),
        vec!["sym.beta.run".to_owned(), "sym.beta.runner".to_owned()]
    );

    let mut collected = Vec::new();
    let mut cursor: Option<SymbolOccurrenceId> = None;
    let mut pages = 0;
    loop {
        let page = reader
            .symbols_page(cursor.as_ref(), 3, request())
            .expect("symbol page");
        pages += 1;
        collected.extend(page.symbols.iter().cloned());
        if !page.has_more {
            break;
        }
        cursor = Some(
            page.symbols
                .last()
                .expect("non-empty page when more remain")
                .occurrence
                .clone(),
        );
    }
    assert_eq!(pages, 2, "four symbols paged by three need two pages");
    assert_eq!(
        occurrences(&collected),
        vec![
            "sym.alpha.run".to_owned(),
            "sym.beta.run".to_owned(),
            "sym.beta.runner".to_owned(),
            "sym.gamma.main".to_owned(),
        ]
    );
}

#[test]
fn logical_path_resolution_reports_an_unknown_path_as_empty_not_an_error() {
    let reader = reader(&store_for(production_manifest()));
    let hits = reader
        .symbols_in_logical_file("src/absent.rs", 8, request())
        .expect("an unpublished logical path must not be an error");
    assert_eq!(
        occurrences(&hits),
        Vec::<String>::new(),
        "no file at this path in the generation means no symbols, not a refusal"
    );
    let published = reader
        .symbols_in_logical_file("src/beta.rs", 8, request())
        .expect("a published logical path lists its symbols");
    assert_eq!(
        occurrences(&published),
        vec!["sym.beta.run".to_owned(), "sym.beta.runner".to_owned()]
    );
}

#[test]
fn logical_path_resolution_denies_a_cancelled_read() {
    let reader = reader(&store_for(production_manifest()));
    let error = reader
        .symbols_in_logical_file("src/beta.rs", 8, Arc::new(CancelledNow))
        .expect_err("cancelled logical path listing must be refused");
    assert_eq!(error, CodeGraphProjectionError::Cancelled);
}

#[test]
fn impact_expands_reverse_reachability_and_reports_truncation() {
    let reader = reader(&store_for(production_manifest()));
    let seed = vec![id::<SymbolOccurrenceId>("sym.beta.run")];

    let full = reader
        .impact(&seed, &[RelationEdgeKindV1::Calls], 3, 16, 64, request())
        .expect("full impact");
    assert!(full.complete);
    let depths: Vec<_> = full
        .impacted
        .iter()
        .map(|hit| (hit.summary.occurrence.as_str().to_owned(), hit.depth))
        .collect();
    assert_eq!(
        depths,
        vec![
            ("sym.alpha.run".to_owned(), 1),
            ("sym.gamma.main".to_owned(), 2),
        ]
    );

    let truncated = reader
        .impact(&seed, &[RelationEdgeKindV1::Calls], 3, 1, 64, request())
        .expect("truncated impact");
    assert_eq!(truncated.impacted.len(), 1);
    assert!(
        !truncated.complete,
        "symbol ceiling must mark the batch incomplete"
    );

    let depth_capped = reader
        .impact(&seed, &[RelationEdgeKindV1::Calls], 1, 16, 64, request())
        .expect("depth-capped impact");
    assert_eq!(depth_capped.impacted.len(), 1);
    assert!(
        !depth_capped.complete,
        "unexplored callers past the depth cap must mark the batch incomplete"
    );
}

#[test]
fn shortest_path_distinguishes_no_path_from_truncated_search() {
    let reader = reader(&store_for(production_manifest()));
    let main = id::<SymbolOccurrenceId>("sym.gamma.main");
    let beta = id::<SymbolOccurrenceId>("sym.beta.run");
    let runner = id::<SymbolOccurrenceId>("sym.beta.runner");

    let found = reader
        .shortest_path(&main, &beta, &[RelationEdgeKindV1::Calls], 4, 64, request())
        .expect("path search");
    let path = found.path.expect("two-hop path exists");
    assert!(found.complete);
    assert_eq!(path.len(), 2);
    assert_eq!(path[0].from_occurrence.as_str(), "sym.gamma.main");
    assert_eq!(path[1].to_occurrence.as_str(), "sym.beta.run");

    let unreachable = reader
        .shortest_path(
            &main,
            &runner,
            &[RelationEdgeKindV1::Calls],
            4,
            64,
            request(),
        )
        .expect("unreachable search");
    assert_eq!(unreachable.path, None);
    assert!(
        unreachable.complete,
        "exhausted search is a definitive no-path"
    );

    let capped = reader
        .shortest_path(&main, &beta, &[RelationEdgeKindV1::Calls], 1, 64, request())
        .expect("depth-capped search");
    assert_eq!(capped.path, None);
    assert!(
        !capped.complete,
        "depth cap with live frontier is not a no-path verdict"
    );
}

#[test]
fn generation_mismatch_is_refused_at_reader_construction() {
    let store = store_for(production_manifest());
    let cancellation =
        CancellationSignal::active("cancellation.interactive.mismatch").expect("valid token");
    let error = store
        .interactive_reader(&id::<CodeGenerationId>("generation.other"), &cancellation)
        .expect_err("foreign generation must be refused");
    assert_eq!(error, CodeGraphProjectionError::GenerationMismatch);
}

#[test]
fn stale_current_generation_marker_is_refused() {
    let mut manifest = production_manifest();
    let stale = current_generation_entity(
        &id::<CodeGenerationId>("generation.stale"),
        manifest.entities.len(),
    )
    .expect("stale marker entity");
    for entity in &mut manifest.entities {
        if entity.identity == stale.identity {
            *entity = stale.clone();
        }
    }
    let snapshot = VerifiedGraphSnapshot::memory(manifest, Arc::new(NeverCancelled))
        .expect("open forged snapshot");
    let store = CodeGraphProjectionStore::from_verified_snapshot(snapshot, generation())
        .expect("store admits the manifest before reading the marker");
    let cancellation =
        CancellationSignal::active("cancellation.interactive.stale").expect("valid token");
    let error = store
        .interactive_reader(&generation(), &cancellation)
        .expect_err("stale current-generation marker must be refused");
    assert_eq!(error, CodeGraphProjectionError::GenerationMismatch);
}

#[test]
fn corrupt_symbol_payload_is_refused_not_skipped() {
    let mut manifest = production_manifest();
    // Swap the payloads of two symbol entities so each identity carries the
    // other's record.
    let mut symbol_indices = Vec::new();
    for (index, entity) in manifest.entities.iter().enumerate() {
        if has_label(entity, SYMBOL_LABEL) {
            symbol_indices.push(index);
        }
    }
    assert!(symbol_indices.len() >= 2);
    let (first, second) = (symbol_indices[0], symbol_indices[1]);
    let swapped = manifest.entities[first].properties.clone();
    manifest.entities[first].properties = manifest.entities[second].properties.clone();
    manifest.entities[second].properties = swapped;

    let snapshot = VerifiedGraphSnapshot::memory(manifest, Arc::new(NeverCancelled))
        .expect("open forged snapshot");
    let store = CodeGraphProjectionStore::from_verified_snapshot(snapshot, generation())
        .expect("store admits the manifest before payload reads");
    let reader = reader(&store);
    let error = reader
        .resolve_qualified_name("beta::run", None, 8, request())
        .expect_err("corrupt symbol payload must refuse the read");
    assert!(matches!(error, CodeGraphProjectionError::Corrupt(_)));
}

#[test]
fn cancellation_denies_catalog_and_adjacency_reads() {
    let reader = reader(&store_for(production_manifest()));
    let cancelled: Arc<dyn GraphCancellation> = Arc::new(CancelledNow);
    assert_eq!(
        reader
            .resolve_qualified_name("beta::run", None, 8, Arc::clone(&cancelled))
            .expect_err("cancelled resolve"),
        CodeGraphProjectionError::Cancelled
    );
    assert_eq!(
        reader
            .callers(
                &[id::<SymbolOccurrenceId>("sym.beta.run")],
                &[],
                16,
                cancelled,
            )
            .expect_err("cancelled callers"),
        CodeGraphProjectionError::Cancelled
    );
}

#[test]
fn unreferenced_symbols_refuses_a_needed_over_budget_neighborhood() {
    let reader = reader(&store_for(production_manifest()));
    let scope = Some("src");
    let admit_all = |_: &LineageSymbolRecordV1, _: Option<&str>| true;
    assert!(matches!(
        reader.unreferenced_symbols(scope, 1, 2, &admit_all, request()),
        Err(CodeGraphProjectionError::BudgetExhausted { limit: 2, .. })
    ));
    let page = reader
        .unreferenced_symbols(scope, 1, 3, &admit_all, request())
        .expect("complete candidate evidence at the exact budget");
    assert_eq!(page[0].occurrence.as_str(), "sym.beta.runner");

    let cancelled = Arc::new(CancelAfter {
        observations: AtomicU64::new(0),
        allowed: 4,
    });
    assert_eq!(
        reader.unreferenced_symbols(scope, 1, 3, &admit_all, cancelled),
        Err(CodeGraphProjectionError::Cancelled)
    );
}

#[test]
fn unreferenced_symbols_excludes_unresolved_calls_from_outside_scope() {
    let unresolved = [CodeIndexUnresolvedReferenceV1 {
        from_occurrence: id("sym.gamma.main"),
        reference_name: "object.Runner".to_owned(),
        kind: RelationEdgeKindV1::Calls,
        evidence_span: SourceSpan {
            start_byte: 0,
            end_byte: 1,
        },
        unmodeled_import: None,
        argument_count: None,
        ambiguous_local: false,
    }];
    let reader = reader(&store_for(production_manifest_with_unresolved_calls(
        &unresolved,
    )));
    let page = reader
        .unreferenced_symbols(Some("src/beta.rs"), 2, 3, &|_, _| true, request())
        .expect("scoped unreferenced symbols");
    assert!(
        page.is_empty(),
        "Runner stays uncertain despite its zero in-degree"
    );
}

#[test]
fn edges_among_induces_only_edges_whose_endpoints_are_both_members() {
    let reader = reader(&store_for(production_manifest()));
    let members = [
        id::<SymbolOccurrenceId>("sym.alpha.run"),
        id::<SymbolOccurrenceId>("sym.beta.run"),
        id::<SymbolOccurrenceId>("sym.beta.runner"),
    ];

    let induced = reader
        .edges_among(&members, &[], 16, request())
        .expect("induced edges");
    assert_eq!(
        induced
            .iter()
            .map(|edge| (
                edge.from_occurrence.as_str(),
                edge.to_occurrence.as_str(),
                edge.kind
            ))
            .collect::<Vec<_>>(),
        vec![
            ("sym.alpha.run", "sym.beta.run", RelationEdgeKindV1::Calls),
            ("sym.beta.runner", "sym.beta.run", RelationEdgeKindV1::Uses),
        ],
        "canonical edge order, and the gamma caller outside the member set is never induced"
    );

    let calls_only = reader
        .edges_among(&members, &[RelationEdgeKindV1::Calls], 16, request())
        .expect("kind-filtered induced edges");
    assert_eq!(
        calls_only.iter().map(|edge| edge.kind).collect::<Vec<_>>(),
        vec![RelationEdgeKindV1::Calls],
        "an admitted-kind list drops the Uses edge between the same members"
    );

    let far_endpoint_outside = reader
        .edges_among(
            &[
                id::<SymbolOccurrenceId>("sym.alpha.run"),
                id::<SymbolOccurrenceId>("sym.gamma.main"),
            ],
            &[],
            16,
            request(),
        )
        .expect("induced edges");
    assert_eq!(
        far_endpoint_outside
            .iter()
            .map(|edge| (edge.from_occurrence.as_str(), edge.to_occurrence.as_str()))
            .collect::<Vec<_>>(),
        vec![("sym.gamma.main", "sym.alpha.run")],
        "a seed's edge to a non-member is dropped while its edge from a member is kept"
    );
}

#[test]
fn exhausted_fanout_budget_is_a_typed_refusal() {
    let reader = reader(&store_for(production_manifest()));
    let error = reader
        .callers(
            &[id::<SymbolOccurrenceId>("sym.beta.run")],
            &[],
            0,
            request(),
        )
        .expect_err("zero fan-out budget must refuse");
    assert!(matches!(
        error,
        CodeGraphProjectionError::BudgetExhausted { .. }
    ));
}

#[test]
fn callers_truncated_returns_a_prefix_instead_of_refusing() {
    let reader = reader(&store_for(production_manifest()));
    let beta = vec![id::<SymbolOccurrenceId>("sym.beta.run")];
    let refused = reader
        .callers(&beta, &[], 1, request())
        .expect_err("two incoming edges exceed a unit refuse budget");
    assert!(
        matches!(refused, CodeGraphProjectionError::BudgetExhausted { .. }),
        "refuse must stay typed: {refused:?}"
    );
    let truncated = reader
        .callers_truncated(&beta, &[], 1, request())
        .expect("page-shaped callers stop at the budget");
    assert_eq!(truncated.len(), 1);
    assert_eq!(
        truncated[0].len(),
        1,
        "truncate must return the admitted prefix, not the full neighborhood"
    );
}

#[test]
fn retrieval_only_publication_serves_no_names_truthfully() {
    let projection =
        code_graph_projection_identity(GraphNamespace::new("code-graph").expect("namespace"))
            .expect("projection identity");
    let manifest = build_code_graph_manifest_inputs_checked(
        projection,
        &generation(),
        &fixture_edges(),
        &fixture_chunks(),
        None,
        &GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())
            .expect("projector revision"),
        &|| Ok(()),
    )
    .expect("valid retrieval-only manifest");
    let reader = reader(&store_for(manifest));
    let hits = reader
        .resolve_qualified_name("beta::run", None, 8, request())
        .expect("resolve against metadata-free generation");
    assert!(hits.is_empty(), "no published names means no name hits");
    let summary = reader
        .symbol_summary(&id::<SymbolOccurrenceId>("sym.beta.run"), request())
        .expect("summary read")
        .expect("symbol entity exists");
    assert_eq!(summary.metadata, None, "absent metadata stays absent");
}

/// Ranking reads the degrees the catalog tallied from the relation rows: the
/// same totals adjacency reports, over the whole generation.
#[test]
fn degree_ranking_serves_catalog_degrees_over_the_whole_generation() {
    let reader = reader(&store_for(production_manifest()));

    let ranking = reader.degree_ranking(3, request()).expect("ranking");

    assert_eq!(ranking.symbol_count, 4);
    assert_eq!(
        ranking
            .ranked
            .iter()
            .map(|ranked| (
                ranked.summary.occurrence.as_str(),
                ranked.outgoing,
                ranked.incoming
            ))
            .collect::<Vec<_>>(),
        vec![
            ("sym.alpha.run", 1, 1),
            ("sym.beta.run", 0, 2),
            ("sym.beta.runner", 1, 0),
        ],
        "total degree descending, then qualified name"
    );
    assert_eq!(
        ranking.ranked[0]
            .summary
            .metadata
            .as_ref()
            .map(|m| m.qualified_name.as_str()),
        Some("alpha::run"),
        "ranked entries carry their catalog summary"
    );
    let occurrences: Vec<_> = ranking
        .ranked
        .iter()
        .map(|ranked| ranked.summary.occurrence.clone())
        .collect();
    assert_eq!(
        reader
            .degrees(&occurrences, request())
            .expect("adjacency degrees")
            .iter()
            .map(|degree| (degree.outgoing, degree.incoming))
            .collect::<Vec<_>>(),
        ranking
            .ranked
            .iter()
            .map(|ranked| (ranked.outgoing, ranked.incoming))
            .collect::<Vec<_>>(),
        "catalog degrees must equal adjacency degrees"
    );
}

/// `sym.center` has seven neighbors across four edge kinds; `sym.leaf.*`
/// only raise the degrees of `n::alpha` (3) and `n::Shape` (4).
fn neighbor_manifest() -> GraphGenerationManifest {
    let projection =
        code_graph_projection_identity(GraphNamespace::new("code-graph").expect("namespace"))
            .expect("projection identity");
    let named = [
        ("sym.center", "hub::center", "function"),
        ("sym.n.alpha", "n::alpha", "function"),
        ("sym.n.beta", "n::beta", "function"),
        ("sym.n.zeta", "n::zeta", "function"),
        ("sym.n.both", "n::both", "function"),
        ("sym.n.trait", "n::Trait", "trait"),
        ("sym.n.shape", "n::Shape", "struct"),
        ("sym.n.module", "n::module", "module"),
        ("sym.leaf.1", "leaf::one", "function"),
        ("sym.leaf.2", "leaf::two", "function"),
        ("sym.leaf.3", "leaf::three", "function"),
    ];
    let files = vec![file("file.f1", "src/hub.rs")];
    let chunks = named
        .iter()
        .enumerate()
        .map(|(ordinal, (occurrence, _, _))| Arc::new(chunk(occurrence, "file.f1", ordinal as u32)))
        .collect::<Vec<_>>();
    let symbols = GenerationSymbolIndexV1::new(
        generation(),
        named
            .iter()
            .enumerate()
            .map(|(index, (occurrence, qualified_name, kind))| {
                let mut metadata = symbol_metadata(occurrence, qualified_name, kind, '1');
                metadata.identity = id(&format!("sha256:{index:064x}"));
                Arc::new(metadata)
            })
            .collect(),
    )
    .expect("neighbor fixture symbols");
    let edges = [
        ("sym.n.zeta", "sym.center", RelationEdgeKindV1::Calls),
        ("sym.center", "sym.n.alpha", RelationEdgeKindV1::Calls),
        ("sym.center", "sym.n.beta", RelationEdgeKindV1::Calls),
        ("sym.center", "sym.n.both", RelationEdgeKindV1::Uses),
        ("sym.n.both", "sym.center", RelationEdgeKindV1::Calls),
        ("sym.center", "sym.n.trait", RelationEdgeKindV1::Implements),
        ("sym.center", "sym.n.shape", RelationEdgeKindV1::TypeOf),
        ("sym.n.module", "sym.center", RelationEdgeKindV1::Contains),
        ("sym.n.alpha", "sym.leaf.1", RelationEdgeKindV1::Calls),
        ("sym.n.alpha", "sym.leaf.2", RelationEdgeKindV1::Calls),
        ("sym.n.shape", "sym.leaf.1", RelationEdgeKindV1::Uses),
        ("sym.n.shape", "sym.leaf.2", RelationEdgeKindV1::Uses),
        ("sym.n.shape", "sym.leaf.3", RelationEdgeKindV1::Uses),
    ]
    .iter()
    .enumerate()
    .map(|(index, (from, to, kind))| edge(from, to, *kind, 2 * index as u64))
    .collect::<Vec<_>>();
    build_code_graph_manifest_inputs_checked(
        projection,
        &generation(),
        &edges,
        &chunks,
        Some(ProductionCodeGraphInputs {
            files: &files,
            symbols: &symbols,
            imports: &[],
            unresolved_calls: &[],
        }),
        &GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())
            .expect("projector revision"),
        &|| Ok(()),
    )
    .expect("neighbor fixture manifest")
}

fn neighbor_kind_rank(kind: RelationEdgeKindV1) -> u8 {
    match kind {
        RelationEdgeKindV1::Calls => 0,
        RelationEdgeKindV1::Implements => 1,
        RelationEdgeKindV1::TypeOf => 2,
        RelationEdgeKindV1::Uses | RelationEdgeKindV1::ValueUse => 3,
        RelationEdgeKindV1::Contains => 4,
        RelationEdgeKindV1::Extends
        | RelationEdgeKindV1::Annotates
        | RelationEdgeKindV1::Returns
        | RelationEdgeKindV1::Receives => 5,
    }
}

/// Neighbors rank by their best edge kind to a seed, then total degree
/// descending, then qualified name, whatever order the store returns them
/// in; the cut keeps that prefix and reports the total.
#[test]
fn ranked_neighbors_order_by_kind_then_degree_then_name_before_the_cut() {
    let reader = reader(&store_for(neighbor_manifest()));
    let seeds = [id::<SymbolOccurrenceId>("sym.center")];
    let names = |ranked: &super::CodeGraphRankedNeighborsV1| {
        ranked
            .neighbors
            .iter()
            .map(|summary| {
                summary
                    .metadata
                    .as_ref()
                    .map(|metadata| metadata.qualified_name.clone())
                    .expect("production summary carries its name")
            })
            .collect::<Vec<_>>()
    };

    let whole = reader
        .ranked_neighbors(&seeds, neighbor_kind_rank, 64, 16, request())
        .expect("whole neighborhood");
    assert_eq!(
        names(&whole),
        [
            "n::alpha",
            "n::both",
            "n::beta",
            "n::zeta",
            "n::Trait",
            "n::Shape",
            "n::module",
        ]
    );
    assert_eq!((whole.total, whole.walk_truncated), (7, false));

    let cut = reader
        .ranked_neighbors(&seeds, neighbor_kind_rank, 64, 5, request())
        .expect("cut neighborhood");
    assert_eq!(
        names(&cut),
        ["n::alpha", "n::both", "n::beta", "n::zeta", "n::Trait"]
    );
    assert_eq!((cut.total, cut.walk_truncated), (7, false));

    let walked = reader
        .ranked_neighbors(&seeds, neighbor_kind_rank, 2, 16, request())
        .expect("row-limited walk");
    assert!(
        walked.walk_truncated,
        "a direction stopped at its row limit"
    );
    assert!(walked.total < 7);
}

#[test]
fn degree_ranking_refuses_zero_sized_requests() {
    let reader = reader(&store_for(production_manifest()));

    assert!(matches!(
        reader.degree_ranking(0, request()),
        Err(CodeGraphProjectionError::Contract(_))
    ));
}

#[test]
fn degree_ranking_denies_a_cancelled_read() {
    let reader = reader(&store_for(production_manifest()));

    assert!(matches!(
        reader.degree_ranking(4, Arc::new(CancelledNow)),
        Err(CodeGraphProjectionError::Cancelled)
    ));
}

#[test]
fn census_counts_come_from_catalog_aggregates() {
    let reader = reader(&store_for(production_manifest()));

    let census = reader.census(2, request()).expect("census");
    assert_eq!(
        (census.symbols, census.semantic_edges, census.files),
        (4, 3, 3)
    );
    assert_eq!(
        census.symbols_by_kind,
        BTreeMap::from([("function".to_owned(), 3), ("struct".to_owned(), 1)])
    );
    assert_eq!(
        census.files_by_language,
        BTreeMap::from([("rust".to_owned(), 3)])
    );
    assert_eq!(
        census
            .largest_files
            .iter()
            .map(|file| (file.logical_path.as_str(), file.symbols))
            .collect::<Vec<_>>(),
        vec![("src/beta.rs", 2), ("src/alpha.rs", 1)],
        "densest file first, ties by path, truncated to the requested count"
    );
}

#[test]
fn file_dependencies_are_served_from_the_catalog_without_store_reads() {
    let reader = reader(&store_for(production_manifest()));
    reader.census(0, request()).expect("warm catalog");
    let cost = CodeGraphReadCostMeter::start();

    let dependencies = reader
        .metered(&cost)
        .file_dependencies(request())
        .expect("file dependencies");

    assert_eq!(
        *dependencies.adjacency,
        HashMap::from([
            (
                "src/alpha.rs".to_owned(),
                HashSet::from(["src/beta.rs".to_owned()])
            ),
            ("src/beta.rs".to_owned(), HashSet::new()),
            (
                "src/gamma.rs".to_owned(),
                HashSet::from(["src/alpha.rs".to_owned()])
            ),
        ]),
        "the same-file beta::Runner -> beta::run use folds away"
    );
    assert_eq!(dependencies.dependency_edges, 3);
    let receipt = cost.receipt();
    assert_eq!(
        (
            receipt.point_reads.graph_sealed,
            receipt.adjacency_queries,
            receipt.adjacency_rows,
            receipt.bytes_hydrated,
        ),
        (0, 0, 0, 0)
    );
}

#[test]
fn symbol_search_first_page_stops_before_a_full_catalog_scan() {
    let reader = reader(&store_for(large_production_manifest(5_000)));
    reader
        .search_symbols("warm", None, 0, 1, request())
        .expect("warm catalog");

    let page = reader
        .search_symbols(
            "Needle",
            None,
            0,
            20,
            Arc::new(CancelAfter {
                observations: AtomicU64::new(0),
                allowed: 4,
            }),
        )
        .expect("a first page must finish before the 4096-symbol cancellation checkpoint");
    assert_eq!(page.symbols.len(), 20);
    assert_eq!(
        (page.has_more, page.total),
        (true, None),
        "stopping one match past the window does not claim a total"
    );
}

#[test]
fn symbol_search_ranks_exact_names_first_and_pages_without_a_full_scan() {
    let reader = reader(&store_for(production_manifest()));

    let all = reader
        .search_symbols("RUN", None, 0, 8, request())
        .expect("search");
    assert_eq!(
        all.symbols
            .iter()
            .map(|symbol| symbol.occurrence.as_str())
            .collect::<Vec<_>>(),
        vec!["sym.alpha.run", "sym.beta.run", "sym.beta.runner"],
        "exact simple-name hits precede containment hits"
    );
    assert_eq!((all.has_more, all.total), (false, Some(3)));
    assert_eq!(
        all.indexed_symbols, 4,
        "the page carries the generation's symbol population so coverage can \
         name the real denominator on a miss"
    );

    let first = reader
        .search_symbols("run", None, 0, 1, request())
        .expect("first window");
    assert_eq!(first.symbols.len(), 1);
    assert_eq!(
        (first.has_more, first.total),
        (true, None),
        "a scan stopped past its window does not claim a total"
    );
    let last = reader
        .search_symbols("run", None, 2, 5, request())
        .expect("last window");
    assert_eq!(
        last.symbols
            .iter()
            .map(|symbol| symbol.occurrence.as_str())
            .collect::<Vec<_>>(),
        vec!["sym.beta.runner"]
    );
    assert_eq!((last.has_more, last.total), (false, Some(3)));

    let not_beta = |_: &SymbolOccurrenceId,
                    binding: Option<&crate::graph_projection::CodeGraphSymbolBindingV1>,
                    _: Option<&LineageSymbolRecordV1>| {
        binding
            .and_then(|binding| binding.logical_path.as_deref())
            .is_some_and(|path| path != "src/beta.rs")
    };
    let scoped = reader
        .search_symbols("run", Some(&not_beta), 0, 8, request())
        .expect("scoped search");
    assert_eq!(
        scoped
            .symbols
            .iter()
            .map(|symbol| symbol.occurrence.as_str())
            .collect::<Vec<_>>(),
        vec!["sym.alpha.run"]
    );

    let browse = reader
        .search_symbols("", None, 1, 2, request())
        .expect("browse window");
    assert_eq!(browse.symbols.len(), 2);
    assert_eq!(
        (browse.has_more, browse.total),
        (true, Some(4)),
        "an unfiltered browse knows the census total"
    );
}

#[test]
fn exact_search_page_observes_cancellation_during_admission() {
    struct AdmissionCancellation(AtomicBool);

    impl GraphCancellation for AdmissionCancellation {
        fn is_cancelled(&self) -> bool {
            self.0.load(Ordering::Relaxed)
        }
    }

    let reader = reader(&store_for(production_manifest()));
    reader.census(0, request()).expect("warm catalog");
    let cancellation = Arc::new(AdmissionCancellation(AtomicBool::new(false)));
    let admit = |_: &SymbolOccurrenceId,
                 _: Option<&crate::graph_projection::CodeGraphSymbolBindingV1>,
                 _: Option<&LineageSymbolRecordV1>| {
        cancellation.0.store(true, Ordering::Relaxed);
        true
    };
    let request_cancellation: Arc<dyn GraphCancellation> = cancellation.clone();
    assert_eq!(
        reader.search_symbols("run", Some(&admit), 0, 1, request_cancellation),
        Err(CodeGraphProjectionError::Cancelled)
    );
}

#[test]
fn census_and_search_refuse_zero_sizes_and_cancellation() {
    let reader = reader(&store_for(production_manifest()));
    reader.census(0, request()).expect("warm catalog");

    assert!(matches!(
        reader.search_symbols("run", None, 0, 0, request()),
        Err(CodeGraphProjectionError::Contract(_))
    ));
    let cancelled = || -> Arc<dyn GraphCancellation> { Arc::new(CancelledNow) };
    assert_eq!(
        reader.census(4, cancelled()),
        Err(CodeGraphProjectionError::Cancelled)
    );
    assert_eq!(
        reader.search_symbols("run", None, 0, 4, cancelled()),
        Err(CodeGraphProjectionError::Cancelled)
    );
    let error = reader
        .search_symbols(
            "absent",
            None,
            0,
            4,
            Arc::new(CancelAfter {
                observations: AtomicU64::new(0),
                allowed: 3,
            }),
        )
        .expect_err("the containment scan must observe cancellation");
    assert_eq!(error, CodeGraphProjectionError::Cancelled);
}

#[test]
fn a_released_catalog_gives_back_its_bytes_and_rebuilds_in_the_background() {
    let store = store_for(production_manifest());
    assert_eq!(store.interactive_catalog_bytes(), None, "nothing built yet");
    let reader = reader(&store);
    let before = occurrences(
        &reader
            .symbols_page(None, 10, request())
            .expect("warm catalog")
            .symbols,
    );
    let held = store
        .interactive_catalog_bytes()
        .expect("a warmed catalog reports the bytes it holds");
    // Table sizing follows the target's hash group width, so the exact figure
    // is per-architecture; the catalog still holds every id it serves.
    let served_id_bytes = before.iter().map(|id| id.len() as u64).sum::<u64>();
    assert!(
        held >= served_id_bytes,
        "the catalog holds {held} bytes, less than the {served_id_bytes} bytes of ids it serves"
    );

    // A live reader retains the catalog owner; the release waits for it.
    drop(reader);
    assert_eq!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::Released { bytes: held }
    );
    assert_eq!(store.interactive_catalog_bytes(), None);
    assert_eq!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::NotReady
    );
    assert_eq!(
        store.serving_warmth(),
        Ok(CodeGraphServingWarmthV1::Warming(
            "code graph interactive catalog was released for memory; the next graph read \
             re-warms it"
                .to_owned()
        ))
    );

    // A read whose budget ends after its first look cannot rebuild the
    // catalog itself; it answers warming and the rebuild runs on its own.
    let reopened = self::reader(&store);
    assert_eq!(
        reopened
            .symbols_page(
                None,
                10,
                Arc::new(CancelAfter {
                    observations: AtomicU64::new(0),
                    allowed: 2,
                }),
            )
            .expect_err("a released catalog is not rebuilt on the request"),
        CodeGraphProjectionError::Unavailable(
            "code graph interactive catalog was released and is re-warming in the background"
                .to_owned()
        )
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while store.serving_warmth() != Ok(CodeGraphServingWarmthV1::Warm) {
        assert!(
            std::time::Instant::now() < deadline,
            "the background rebuild finished: {:?}",
            store.serving_warmth()
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(store.interactive_catalog_scan_builds(), 2);
    assert_eq!(store.interactive_catalog_bytes(), Some(held));
    let after = occurrences(
        &reopened
            .symbols_page(None, 10, request())
            .expect("the rebuilt catalog serves")
            .symbols,
    );
    assert_eq!(after, before);
}

/// A parked release cannot evict the catalog under an admitted read: the
/// owner stays retained while a reader lives and frees when the last one
/// drops. Cloned readers — the path `metered` takes — share one hold.
///
/// Fails if the release evicts a ready catalog a live reader is about to
/// walk, or keeps it after every reader is gone.
#[test]
fn a_release_answers_busy_while_a_reader_holds_the_catalog() {
    let store = store_for(production_manifest());
    let reader = reader(&store);
    reader
        .symbols_page(None, 10, request())
        .expect("warm catalog");
    let metered = reader.clone();
    assert_eq!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::Busy
    );
    drop(reader);
    assert_eq!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::Busy,
        "a clone holds the same lease"
    );
    drop(metered);
    assert!(matches!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::Released { .. }
    ));
}

#[test]
fn resident_admission_skips_cold_and_released_data_without_rewarming() {
    let store = store_for(production_manifest());
    assert!(matches!(
        store.try_retain_resident_for(CodeGraphReadinessRequirement::Catalog),
        Err(CodeGraphProjectionError::Unavailable(_))
    ));
    assert!(!store.warm_clock.engine_rewarming());
    assert_eq!(store.interactive_catalog_scan_builds(), 0);

    store.warm_serving_engine().expect("canonical engine warm");
    assert!(matches!(
        store.try_retain_resident_for(CodeGraphReadinessRequirement::Catalog),
        Err(CodeGraphProjectionError::Unavailable(_))
    ));
    let engine = store
        .try_retain_resident_for(CodeGraphReadinessRequirement::Engine)
        .expect("resident engine does not require the catalog");
    assert_eq!(
        store.release_serving_engine().unwrap(),
        CodeGraphEngineReleaseV1::Busy
    );
    drop(engine);

    store
        .warm_interactive_catalog_with_cancellation(None, request())
        .expect("canonical catalog warm");
    let catalog = store
        .try_retain_resident_for(CodeGraphReadinessRequirement::Catalog)
        .expect("resident catalog is usable");
    let admitted = reader(&store);
    assert!(
        !admitted
            .symbols_page(None, 10, request())
            .unwrap()
            .symbols
            .is_empty()
    );
    assert_eq!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::Busy
    );
    assert_eq!(
        store.release_serving_engine().unwrap(),
        CodeGraphEngineReleaseV1::Busy
    );
    drop(admitted);
    drop(catalog);
    assert!(matches!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::Released { .. }
    ));
    let scans = store.interactive_catalog_scan_builds();
    let build = store.interactive_catalog.build.lock().unwrap();
    assert!(matches!(
        store.try_retain_resident_for(CodeGraphReadinessRequirement::Catalog),
        Err(CodeGraphProjectionError::Unavailable(_))
    ));
    assert!(matches!(
        *store.interactive_catalog.state.read().unwrap(),
        super::InteractiveCatalogState::Released
    ));
    assert_eq!(store.interactive_catalog_scan_builds(), scans);
    drop(build);
    let engine = store
        .try_retain_resident_for(CodeGraphReadinessRequirement::Engine)
        .expect("the released catalog does not prevent engine-only reads");
    drop(engine);
    assert!(!store.warm_clock.engine_rewarming());
    assert_eq!(store.interactive_catalog_scan_builds(), scans);
}

#[test]
fn resident_admission_preserves_catalog_failures_and_never_joins_a_transition() {
    let store = store_for(production_manifest());
    store.warm_serving_engine().expect("canonical engine warm");
    let failure = CodeGraphProjectionError::Corrupt("catalog fixture failure".to_owned());
    *store.interactive_catalog.state.write().unwrap() =
        super::InteractiveCatalogState::Failed(failure.clone());
    assert_eq!(
        store
            .try_retain_resident_for(CodeGraphReadinessRequirement::Catalog)
            .unwrap_err(),
        failure
    );
    let transition = store.serving_engine.lock().unwrap();
    assert!(matches!(
        store.try_retain_resident_for(CodeGraphReadinessRequirement::Engine),
        Err(CodeGraphProjectionError::Unavailable(_))
    ));
    drop(transition);
    assert!(!store.warm_clock.engine_rewarming());
    assert_eq!(store.interactive_catalog_scan_builds(), 0);
}

#[test]
fn initial_catalog_wait_reports_pending_then_accepts_a_completed_warm() {
    let store = store_for(production_manifest());
    store.warm_serving_engine().expect("canonical engine warm");
    store
        .mark_interactive_catalog_warming()
        .expect("background warm marked");
    assert!(matches!(
        store.await_initial_catalog_warm(Duration::ZERO),
        Ok(CodeGraphServingWarmthV1::Warming(_))
    ));
    assert_eq!(store.interactive_catalog_scan_builds(), 0);

    store
        .warm_interactive_catalog_with_cancellation(None, request())
        .expect("background owner warms the catalog");
    assert_eq!(
        store.await_initial_catalog_warm(Duration::ZERO),
        Ok(CodeGraphServingWarmthV1::Warm)
    );
    assert!(matches!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::Released { .. }
    ));
    assert!(matches!(
        store.await_initial_catalog_warm(Duration::ZERO),
        Ok(CodeGraphServingWarmthV1::Warming(_))
    ));
    assert_eq!(store.interactive_catalog_scan_builds(), 1);
}

#[test]
fn catalog_admission_retains_a_catalog_that_warms_after_the_wait() {
    let store = store_for(production_manifest());
    let retain = store
        .await_rewarm_and_retain_for(
            Duration::from_secs(5),
            CodeGraphReadinessRequirement::Catalog,
        )
        .expect("cold admission has no released warm to wait for");
    store
        .warm_interactive_catalog_with_cancellation(None, request())
        .expect("the concurrent first warm finishes before the reader opens");
    assert_eq!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::Busy
    );
    let admitted = reader(&store);
    assert!(
        !admitted
            .symbols_page(None, 10, request())
            .unwrap()
            .symbols
            .is_empty()
    );
    drop(admitted);
    drop(retain);
    assert!(matches!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::Released { .. }
    ));
}

#[test]
fn an_engine_admission_is_a_live_read_for_the_park_release_retry() {
    let store = store_for(production_manifest());
    let admission = store
        .await_rewarm_and_retain_for(Duration::ZERO, CodeGraphReadinessRequirement::Engine)
        .expect("cold admission has no released warm to wait for");
    let drained = Arc::new(AtomicBool::new(false));
    let on_drain = Arc::clone(&drained);
    assert!(
        store.park_release_after_reads_drain(Arc::new(move || {
            on_drain.store(true, Ordering::Release);
        })),
        "an engine-only admission must take the park release retry"
    );
    drop(admission);
    assert!(
        drained.load(Ordering::Acquire),
        "the turned-away park release runs when the admission drains"
    );
}

/// Holds the catalog build gate for `hold`, the way a corpus-sized scan
/// keeps a warm running, while `during` runs on another thread.
fn with_catalog_warm_held<T: Send + 'static>(
    store: &CodeGraphProjectionStore,
    hold: Duration,
    during: impl FnOnce() -> T + Send + 'static,
) -> T {
    let gate = store
        .interactive_catalog
        .build
        .lock()
        .expect("hold the catalog build gate");
    // The held warm starts with the hold, not whenever its thread first
    // runs, so its measured wall time covers the whole hold.
    store.warm_clock.begin(WarmOwner::Catalog);
    let running = std::thread::spawn(during);
    std::thread::sleep(hold);
    drop(gate);
    running.join().expect("the held thread finishes")
}

/// A read admitted while a released catalog re-warms waits for it within
/// its budget instead of refusing: a 1 s re-warm under a 5 s budget serves.
///
/// Fails if the read answers the re-warming state at once (it answered
/// "code graph interactive catalog was released and is re-warming in the
/// background" before reads waited), or waits past the re-warm.
#[test]
fn a_read_waits_for_a_rewarm_that_finishes_within_its_budget() {
    let store = store_for(production_manifest());
    let reader = reader(&store);
    let before = occurrences(
        &reader
            .symbols_page(None, 10, request())
            .expect("warm catalog")
            .symbols,
    );
    drop(reader);
    assert!(matches!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::Released { .. }
    ));

    let waiting = store.clone();
    let started = Instant::now();
    let (outcome, finished) = with_catalog_warm_held(&store, Duration::from_secs(1), move || {
        (waiting.await_rewarm(Duration::from_secs(5)), Instant::now())
    });
    let waited = finished.duration_since(started);

    assert_eq!(outcome, Ok(()));
    assert!(
        waited >= Duration::from_secs(1) && waited < Duration::from_secs(5),
        "the read waited {waited:?} for a 1 s re-warm"
    );
    assert_eq!(store.serving_warmth(), Ok(CodeGraphServingWarmthV1::Warm));
    let reopened = self::reader(&store);
    let after = occurrences(
        &reopened
            .symbols_page(None, 10, request())
            .expect("the re-warmed catalog serves the read")
            .symbols,
    );
    assert_eq!(after, before);
}

/// A read whose budget ends before the re-warm does answers the typed
/// pending state with the measured warm-up still needed: the catalog's
/// last warm took 10 s, so a read that waited 2 s of a 10 s re-warm is told
/// to retry after the ~8 s left, not after a fixed default.
///
/// Fails if the read refuses before its budget, waits past it, or reports
/// a delay shorter than the warm-up still running.
#[test]
fn a_read_past_its_budget_answers_the_measured_remaining_rewarm() {
    let hold = Duration::from_secs(10);
    let store = store_for(production_manifest());
    let warming = store.clone();
    with_catalog_warm_held(&store, hold, move || {
        warming
            .warm_interactive_catalog_with_cancellation(None, request())
            .expect("the first warm builds the catalog");
    });
    assert!(matches!(
        store.release_interactive_catalog(),
        CodeGraphCatalogReleaseV1::Released { .. }
    ));

    let gate = store
        .interactive_catalog
        .build
        .lock()
        .expect("hold the re-warm's build gate");
    let started = Instant::now();
    let pending = store
        .await_rewarm(Duration::from_secs(2))
        .expect_err("a 2 s budget ends inside a 10 s re-warm");
    let waited = started.elapsed();
    let remaining = hold.saturating_sub(waited);
    assert!(
        waited >= Duration::from_secs(2) && waited < Duration::from_secs(3),
        "the read waited {waited:?} of its 2 s budget"
    );
    assert!(
        pending.retry_after >= remaining && pending.retry_after < Duration::from_secs(9),
        "retry after {:?} with {remaining:?} of the re-warm left",
        pending.retry_after
    );

    std::thread::sleep(hold.saturating_sub(started.elapsed()));
    drop(gate);
    assert_eq!(store.await_rewarm(Duration::from_secs(5)), Ok(()));
    assert_eq!(store.serving_warmth(), Ok(CodeGraphServingWarmthV1::Warm));
}
