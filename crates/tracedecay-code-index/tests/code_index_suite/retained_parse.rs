use std::{
    borrow::Cow,
    sync::{Arc, Barrier, mpsc},
    thread,
    time::Duration,
};

use tracedecay_code_extraction::incremental::{ParseError, ParseReport};
use tracedecay_code_extraction::{
    AstroExtractor, LanguageExtractor, RustExtractor, SvelteExtractor,
    incremental::{ParseDocumentIdentity, ParseLimits, ParseResetReason, ParseReuse},
    parsed_extraction::{
        ParsedExtractionArtifactV1, ParsedExtractionDisposition, ParsedExtractionResetReason,
        ParsedExtractionScope,
    },
};
use tracedecay_code_index::retained_parse::{RetainedParsePoolLimits, SharedRetainedParsePool};
use tracedecay_domain::{
    CommitId, ExtractionResult, ExtractorRevision, ProjectId, RefId, RepositoryDirtyStateV1,
    RepositoryId, TreeId, WorktreeId,
};
use tree_sitter::Tree;

use crate::support::id;

fn identity(worktree: &str, commit: &str, tree: &str) -> ParseDocumentIdentity {
    identity_at(worktree, commit, tree, "src/lib.rs")
}

fn identity_at(
    worktree: &str,
    commit: &str,
    tree: &str,
    logical_path: &str,
) -> ParseDocumentIdentity {
    ParseDocumentIdentity::Repository {
        project_id: id::<ProjectId>("project.retained"),
        repository_id: id::<RepositoryId>("repository.retained"),
        worktree_id: Some(id::<WorktreeId>(worktree)),
        reference: Some(id::<RefId>("refs/heads/main")),
        commit: Some(id::<CommitId>(commit)),
        tree: Some(id::<TreeId>(tree)),
        dirty: RepositoryDirtyStateV1::Dirty,
        logical_path: logical_path.to_owned(),
    }
}

struct RendezvousRustExtractor {
    rendezvous: Arc<Barrier>,
}

impl LanguageExtractor for RendezvousRustExtractor {
    fn extensions(&self) -> &[&str] {
        RustExtractor.extensions()
    }

    fn language_name(&self) -> &str {
        RustExtractor.language_name()
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        parsed_source: &str,
        tree: &Tree,
        scope: ParsedExtractionScope<'_>,
    ) -> ParsedExtractionArtifactV1 {
        self.rendezvous.wait();
        RustExtractor.extract_parsed_artifact_prepared(
            file_path,
            source,
            parsed_source,
            tree,
            scope,
        )
    }
}

const REFUSED: ParseError = ParseError::GrammarFitFailed { status: 0, trap: 7 };

struct RefusingRustExtractor;

impl LanguageExtractor for RefusingRustExtractor {
    fn extensions(&self) -> &[&str] {
        RustExtractor.extensions()
    }

    fn language_name(&self) -> &str {
        RustExtractor.language_name()
    }

    fn prepare_parse_source<'a>(&self, _source: &'a str) -> Result<Cow<'a, str>, ParseError> {
        Err(REFUSED)
    }

    fn extract_parsed_artifact_prepared(
        &self,
        _file_path: &str,
        _source: &str,
        _parsed_source: &str,
        _tree: &Tree,
        _scope: ParsedExtractionScope<'_>,
    ) -> ParsedExtractionArtifactV1 {
        unreachable!("refused source has no tree")
    }
}

#[test]
fn a_refused_preparation_keeps_its_error_and_the_retained_tree() {
    let source = "fn one() {}\n";
    let at = || identity("worktree.one", "commit-a", "tree-a");
    let pool = SharedRetainedParsePool::default();
    extract(&pool, at(), "rust", source, &RustExtractor).expect("retained tree");

    let retained = extract(&pool, at(), "rust", "fn two() {}\n", &RefusingRustExtractor);
    assert_eq!(retained.map(|_| ()), Err(REFUSED));
    let unretained = pool.parse_and_extract_artifact_unretained_with_control(
        at(),
        "rust",
        source,
        &RefusingRustExtractor,
        None,
    );
    assert_eq!(unretained.map(|_| ()), Err(REFUSED));
    let direct = RefusingRustExtractor.extract_artifact("src/lib.rs", source);
    assert_eq!(direct.result.errors, [REFUSED.to_string()]);
    assert!(direct.result.nodes.is_empty());

    assert_eq!(pool.stats().failed_parses, 2);
    let (report, _) = extract(&pool, at(), "rust", source, &RustExtractor).expect("same tree");
    assert_eq!(report.reuse, ParseReuse::Noop);
}

fn revision(name: &str) -> ExtractorRevision {
    id::<ExtractorRevision>(name)
}

/// Extract under the one extractor revision most tests run at.
fn extract(
    pool: &SharedRetainedParsePool,
    identity: ParseDocumentIdentity,
    language_id: &str,
    source: &str,
    extractor: &dyn LanguageExtractor,
) -> Result<(ParseReport, ParsedExtractionArtifactV1), ParseError> {
    extract_at(
        pool,
        identity,
        language_id,
        source,
        extractor,
        &revision("extractor.test.current"),
    )
}

fn extract_at(
    pool: &SharedRetainedParsePool,
    identity: ParseDocumentIdentity,
    language_id: &str,
    source: &str,
    extractor: &dyn LanguageExtractor,
    artifact_revision: &ExtractorRevision,
) -> Result<(ParseReport, ParsedExtractionArtifactV1), ParseError> {
    pool.parse_and_extract_artifact_for_revision_with_control(
        identity,
        language_id,
        source,
        extractor,
        artifact_revision,
        None,
    )
}

fn normalize_extraction(mut result: ExtractionResult) -> serde_json::Value {
    for node in &mut result.nodes {
        node.updated_at = 0;
    }
    result.duration_ms = 0;
    result.sanitize();
    serde_json::to_value(result).expect("normalized extraction serializes")
}

#[test]
fn saved_indexing_reuses_one_tree_only_within_the_exact_checkout() {
    let pool = SharedRetainedParsePool::default();
    let initial = pool
        .parse(
            identity("worktree.one", "commit-a", "tree-a"),
            "rust",
            "fn one() -> u32 { 1 }\nfn two() -> u32 { 2 }\n",
        )
        .expect("initial parse");
    let increment = pool
        .parse(
            identity("worktree.one", "commit-a", "tree-a"),
            "rust",
            "fn one() -> u32 { 1 }\nfn two() -> u32 { 20 }\n",
        )
        .expect("incremental parse");
    let other_worktree = pool
        .parse(
            identity("worktree.two", "commit-a", "tree-a"),
            "rust",
            "fn one() -> u32 { 1 }\nfn two() -> u32 { 20 }\n",
        )
        .expect("independent parse");

    assert_eq!(initial.reuse, ParseReuse::Initial);
    assert_eq!(increment.reuse, ParseReuse::Incremental);
    assert!(increment.metrics.changed_bytes < increment.metrics.source_bytes);
    assert_eq!(other_worktree.reuse, ParseReuse::Initial);
    let stats = pool.stats();
    assert_eq!(stats.initial_parses, 2);
    assert_eq!(stats.incremental_parses, 1);
    assert_eq!(stats.retained_documents, 2);
}

#[test]
fn incremental_extraction_matches_cold_canonical_rows_and_visits_only_changed_rust_root() {
    let pool = SharedRetainedParsePool::default();
    let extractor = RustExtractor;
    let before = "fn one() -> u32 { 1 }\nfn two() -> u32 { 2 }\n";
    let after = "fn one() -> u32 { 1 }\nfn two() -> u32 { 20 }\n";

    let (_, initial) = extract(
        &pool,
        identity("worktree.rows", "commit-a", "tree-a"),
        "rust",
        before,
        &extractor,
    )
    .expect("initial canonical extraction");
    let (report, incremental) = extract(
        &pool,
        identity("worktree.rows", "commit-b", "tree-b"),
        "rust",
        after,
        &extractor,
    )
    .expect("incremental canonical extraction");

    assert_eq!(report.reuse, ParseReuse::Incremental);
    assert_eq!(
        incremental.disposition,
        ParsedExtractionDisposition::ChangedRegions
    );
    assert!(incremental.metrics.visited_top_level_nodes <= 2);
    assert!(incremental.metrics.visited_bytes < after.len());
    assert_eq!(
        normalize_extraction(incremental.artifact.result),
        normalize_extraction(extractor.extract_artifact("src/lib.rs", after).result)
    );
    assert_eq!(
        initial.disposition,
        ParsedExtractionDisposition::FullDocument
    );
    let stats = pool.stats();
    assert_eq!(stats.full_extractions, 1);
    assert_eq!(stats.incremental_extractions, 1);
    assert_eq!(stats.reset_extractions, 0);
}

#[test]
fn script_delimiter_edits_replace_the_tree_when_the_mask_changes_elsewhere() {
    let body = "function kept() { return 1; }\n";
    // Each edit touches one byte of the opening delimiter. The mask then
    // covers or reveals the whole script.
    let cases: [(&dyn LanguageExtractor, &str, String, String); 2] = [
        (
            &AstroExtractor,
            "astro",
            format!("---\n{body}---\n<h1>Title</h1>\n"),
            format!("--x\n{body}---\n<h1>Title</h1>\n"),
        ),
        (
            &SvelteExtractor,
            "svelte",
            format!("<script>\n{body}</script>\n<h1>Title</h1>\n"),
            format!("<xcript>\n{body}</script>\n<h1>Title</h1>\n"),
        ),
    ];
    for (extractor, language, scripted, markup) in cases {
        let path = format!("src/page.{language}");
        let pool = SharedRetainedParsePool::default();
        let read = |source: &str| {
            let identity = identity_at("worktree.delimiter", "commit-a", "tree-a", &path);
            extract(&pool, identity, language, source, extractor).expect("component extraction")
        };
        assert_eq!(read(&scripted).0.reuse, ParseReuse::Initial);
        for (source, declares) in [(&markup, false), (&scripted, true)] {
            let (report, parsed) = read(source);
            assert_eq!(
                report.reuse,
                ParseReuse::Reset {
                    reason: ParseResetReason::FullReplacement
                },
                "{language}"
            );
            let result = parsed.artifact.result;
            assert_eq!(
                result.nodes.iter().any(|node| node.name == "kept"),
                declares,
                "{language}"
            );
            assert_eq!(
                normalize_extraction(result),
                normalize_extraction(extractor.extract_artifact(&path, source).result),
                "{language}"
            );
        }
    }
}

#[test]
fn composite_source_masking_preserves_incremental_astro_canonical_rows() {
    let pool = SharedRetainedParsePool::default();
    let extractor = AstroExtractor;
    let before = "---\nconst title = 'old';\n---\n<h1>{title}</h1>\n";
    let after = "---\nconst title = 'new';\n---\n<h1>{title}</h1>\n";

    pool.parse(
        identity_at("worktree.astro", "commit-a", "tree-a", "src/page.astro"),
        "astro",
        before,
    )
    .expect("initial unprepared Astro parse");
    let (prepared_report, prepared) = extract(
        &pool,
        identity_at("worktree.astro", "commit-a", "tree-a", "src/page.astro"),
        "astro",
        before,
        &extractor,
    )
    .expect("prepared Astro extraction resets the raw tree");
    assert!(matches!(
        prepared_report.reuse,
        ParseReuse::Reset {
            reason: tracedecay_code_extraction::incremental::ParseResetReason::FullReplacement
        }
    ));
    assert!(matches!(
        prepared.disposition,
        ParsedExtractionDisposition::Reset { .. }
    ));
    let (report, incremental) = extract(
        &pool,
        identity_at("worktree.astro", "commit-b", "tree-b", "src/page.astro"),
        "astro",
        after,
        &extractor,
    )
    .expect("incremental Astro extraction");

    assert_eq!(report.reuse, ParseReuse::Incremental);
    assert_eq!(
        incremental.disposition,
        ParsedExtractionDisposition::Reset {
            reason: tracedecay_code_extraction::parsed_extraction::ParsedExtractionResetReason::ModuleBindingsChanged,
        }
    );
    assert_eq!(
        normalize_extraction(incremental.artifact.result),
        normalize_extraction(extractor.extract_artifact("src/page.astro", after).result)
    );
}

#[test]
fn retained_pool_eviction_and_failure_preserve_truthful_bounded_state() {
    let pool = SharedRetainedParsePool::new(RetainedParsePoolLimits {
        max_documents: 1,
        max_total_source_bytes: 64,
        document: ParseLimits {
            max_source_bytes: 32,
            max_changed_ranges: 8,
            max_parse_time: Duration::from_millis(250),
        },
    })
    .expect("valid pool limits");
    pool.parse(
        identity("worktree.one", "commit-a", "tree-a"),
        "rust",
        "fn one() {}\n",
    )
    .expect("first parse");
    pool.parse(
        identity("worktree.two", "commit-a", "tree-a"),
        "rust",
        "fn two() {}\n",
    )
    .expect("second parse evicts first");

    let oversized = "fn two() { let value = 12345678901234567890; }\n";
    assert_eq!(
        pool.parse(
            identity("worktree.two", "commit-b", "tree-b"),
            "rust",
            oversized,
        ),
        Err(ParseError::SourceTooLarge {
            size: oversized.len(),
            limit: 32,
        })
    );
    let no_op = pool
        .parse(
            identity("worktree.two", "commit-b", "tree-b"),
            "rust",
            "fn two() {}\n",
        )
        .expect("failed update retained prior tree");

    assert_eq!(no_op.reuse, ParseReuse::Noop);
    let stats = pool.stats();
    assert_eq!(stats.evicted_documents, 1);
    assert_eq!(stats.failed_parses, 1);
    assert_eq!(stats.retained_documents, 1);
    assert!(stats.retained_source_bytes <= 64);
}

#[test]
fn first_admission_failure_releases_the_pool_state_lock() {
    let pool = SharedRetainedParsePool::new(RetainedParsePoolLimits {
        max_documents: 1,
        max_total_source_bytes: 64,
        document: ParseLimits {
            max_source_bytes: 32,
            max_changed_ranges: 8,
            max_parse_time: Duration::from_millis(250),
        },
    })
    .expect("valid pool limits");
    let worker_pool = pool.clone();
    let (finished_tx, finished_rx) = mpsc::channel();
    thread::spawn(move || {
        let failed = worker_pool
            .parse(
                identity("worktree.first-failure", "commit-a", "tree-a"),
                "rust",
                "fn first_failure() { let value = 12345678901234567890; }\n",
            )
            .is_err();
        let _ = finished_tx.send(failed);
    });

    assert_eq!(
        finished_rx.recv_timeout(Duration::from_secs(1)),
        Ok(true),
        "first-admission parse failure re-entered the retained pool state lock"
    );
    assert_eq!(pool.stats().failed_parses, 1);
    assert_eq!(pool.stats().retained_documents, 0);
}

#[test]
fn distinct_first_admissions_extract_concurrently() {
    let pool = SharedRetainedParsePool::default();
    let rendezvous = Arc::new(Barrier::new(2));
    let (finished_tx, finished_rx) = mpsc::channel();
    let handles = (0..2)
        .map(|ordinal| {
            let pool = pool.clone();
            let rendezvous = Arc::clone(&rendezvous);
            let finished_tx = finished_tx.clone();
            thread::spawn(move || {
                let extractor = RendezvousRustExtractor { rendezvous };
                let result = extract(
                    &pool,
                    identity_at(
                        &format!("worktree.distinct-{ordinal}"),
                        "commit-a",
                        "tree-a",
                        &format!("src/distinct_{ordinal}.rs"),
                    ),
                    "rust",
                    &format!("fn distinct_{ordinal}() -> u32 {{ {ordinal} }}\n"),
                    &extractor,
                );
                let _ = finished_tx.send(result.is_ok());
            })
        })
        .collect::<Vec<_>>();
    drop(finished_tx);

    for _ in 0..2 {
        assert_eq!(
            finished_rx.recv_timeout(Duration::from_secs(1)),
            Ok(true),
            "distinct first admissions serialized behind the pool state lock"
        );
    }
    for handle in handles {
        handle.join().expect("parse worker");
    }
    let stats = pool.stats();
    assert_eq!(stats.initial_parses, 2);
    assert_eq!(stats.retained_documents, 2);
}

#[test]
fn concurrent_first_admission_keeps_one_tree_and_one_initial_parse() {
    let pool = SharedRetainedParsePool::default();
    let start = Arc::new(Barrier::new(3));
    let handles = (0..2)
        .map(|_| {
            let pool = pool.clone();
            let start = Arc::clone(&start);
            thread::spawn(move || {
                start.wait();
                pool.parse(
                    identity("worktree.concurrent", "commit-a", "tree-a"),
                    "rust",
                    "fn concurrent() -> u32 { 1 }\n",
                )
            })
        })
        .collect::<Vec<_>>();
    start.wait();
    let reports = handles
        .into_iter()
        .map(|handle| handle.join().expect("parse worker").expect("parse"))
        .collect::<Vec<_>>();

    assert_eq!(
        reports
            .iter()
            .filter(|report| report.reuse == ParseReuse::Initial)
            .count(),
        1
    );
    assert_eq!(
        reports
            .iter()
            .filter(|report| report.reuse == ParseReuse::Noop)
            .count(),
        1
    );
    let stats = pool.stats();
    assert_eq!(stats.initial_parses, 1);
    assert_eq!(stats.noop_parses, 1);
    assert_eq!(stats.retained_documents, 1);
}

#[test]
fn extractor_revision_change_resets_extraction_without_resetting_the_tree() {
    let pool = SharedRetainedParsePool::default();
    let extractor = RustExtractor;
    let (v1, v2) = (revision("extractor.test.v1"), revision("extractor.test.v2"));
    let before = "fn one() -> u32 { 1 }\nfn two() -> u32 { 2 }\n";
    let after = "fn one() -> u32 { 1 }\nfn two() -> u32 { 20 }\n";
    let later = "fn one() -> u32 { 1 }\nfn two() -> u32 { 200 }\n";
    let at = |source: &str, artifact_revision: &ExtractorRevision| {
        extract_at(
            &pool,
            identity("worktree.revision", "commit-a", "tree-a"),
            "rust",
            source,
            &extractor,
            artifact_revision,
        )
        .expect("extraction")
    };

    at(before, &v1);
    let (report, changed_revision) = at(after, &v2);
    assert_eq!(
        report.reuse,
        ParseReuse::Incremental,
        "the retained tree survives a revision change"
    );
    assert_eq!(
        changed_revision.disposition,
        ParsedExtractionDisposition::Reset {
            reason: ParsedExtractionResetReason::MissingPriorExtraction,
        },
        "rows extracted at another revision are not merge authority"
    );
    assert_eq!(
        normalize_extraction(changed_revision.artifact.result),
        normalize_extraction(extractor.extract_artifact("src/lib.rs", after).result)
    );

    let (_, same_revision) = at(later, &v2);
    assert_eq!(
        same_revision.disposition,
        ParsedExtractionDisposition::ChangedRegions
    );
    assert_eq!(
        normalize_extraction(same_revision.artifact.result),
        normalize_extraction(extractor.extract_artifact("src/lib.rs", later).result)
    );

    let (report, reverted) = at(later, &v1);
    assert_eq!(
        report.reuse,
        ParseReuse::Noop,
        "an unchanged source keeps its tree across a revision change"
    );
    assert_eq!(
        reverted.disposition,
        ParsedExtractionDisposition::Reset {
            reason: ParsedExtractionResetReason::MissingPriorExtraction,
        },
        "only the most recent extraction revision is retained"
    );
    let stats = pool.stats();
    assert_eq!(stats.full_extractions, 1);
    assert_eq!(stats.incremental_extractions, 1);
    assert_eq!(stats.reset_extractions, 2);
}

#[test]
fn tree_only_parse_discards_the_retained_extraction_authority() {
    let pool = SharedRetainedParsePool::default();
    let extractor = RustExtractor;
    let before = "fn one() -> u32 { 1 }\nfn two() -> u32 { 2 }\n";
    let after = "fn one() -> u32 { 1 }\nfn two() -> u32 { 20 }\n";
    let checkout = || identity("worktree.tree-only", "commit-a", "tree-a");

    extract(&pool, checkout(), "rust", before, &extractor).expect("initial extraction");
    pool.parse(checkout(), "rust", after)
        .expect("tree-only parse advances the retained tree");
    let (_, extraction) = extract(&pool, checkout(), "rust", after, &extractor)
        .expect("extraction after a tree-only parse");

    assert_eq!(
        extraction.disposition,
        ParsedExtractionDisposition::Reset {
            reason: ParsedExtractionResetReason::MissingPriorExtraction,
        },
        "a tree advanced without extraction leaves no prior rows to merge into"
    );
    assert_eq!(
        normalize_extraction(extraction.artifact.result),
        normalize_extraction(extractor.extract_artifact("src/lib.rs", after).result)
    );
}

#[test]
fn extraction_reuse_is_partitioned_by_checkout_identity() {
    let pool = SharedRetainedParsePool::default();
    let extractor = RustExtractor;
    let before = "fn one() -> u32 { 1 }\nfn two() -> u32 { 2 }\n";
    let after = "fn one() -> u32 { 1 }\nfn two() -> u32 { 20 }\n";

    extract(
        &pool,
        identity("worktree.one", "commit-a", "tree-a"),
        "rust",
        before,
        &extractor,
    )
    .expect("first checkout");
    let (other_report, other) = extract(
        &pool,
        identity("worktree.two", "commit-a", "tree-a"),
        "rust",
        after,
        &extractor,
    )
    .expect("independent checkout");
    let (first_report, first) = extract(
        &pool,
        identity("worktree.one", "commit-b", "tree-b"),
        "rust",
        after,
        &extractor,
    )
    .expect("first checkout advances");

    assert_eq!(other_report.reuse, ParseReuse::Initial);
    assert_eq!(other.disposition, ParsedExtractionDisposition::FullDocument);
    assert_eq!(first_report.reuse, ParseReuse::Incremental);
    assert_eq!(
        first.disposition,
        ParsedExtractionDisposition::ChangedRegions,
        "a commit change inside one checkout keeps its retained rows"
    );
    assert_eq!(
        normalize_extraction(other.artifact.result),
        normalize_extraction(first.artifact.result),
        "both checkouts converge on the canonical rows"
    );
    assert_eq!(pool.stats().retained_documents, 2);
}

#[test]
fn concurrent_extraction_of_one_document_shares_one_retained_artifact() {
    let pool = SharedRetainedParsePool::default();
    let start = Arc::new(Barrier::new(3));
    let source = "fn concurrent() -> u32 { 1 }\n";
    let handles = (0..2)
        .map(|_| {
            let pool = pool.clone();
            let start = Arc::clone(&start);
            thread::spawn(move || {
                start.wait();
                extract(
                    &pool,
                    identity("worktree.concurrent-extract", "commit-a", "tree-a"),
                    "rust",
                    source,
                    &RustExtractor,
                )
            })
        })
        .collect::<Vec<_>>();
    start.wait();
    let results = handles
        .into_iter()
        .map(|handle| {
            handle
                .join()
                .expect("extraction worker")
                .expect("extraction")
        })
        .collect::<Vec<_>>();

    assert_eq!(
        results
            .iter()
            .filter(|(report, _)| report.reuse == ParseReuse::Initial)
            .count(),
        1
    );
    assert_eq!(
        results
            .iter()
            .filter(|(report, _)| report.reuse == ParseReuse::Noop)
            .count(),
        1
    );
    let mut rows = results
        .into_iter()
        .map(|(_, extraction)| normalize_extraction(extraction.artifact.result));
    assert_eq!(rows.next(), rows.next());
    let stats = pool.stats();
    assert_eq!(stats.full_extractions, 1);
    assert_eq!(stats.incremental_extractions, 1);
    assert_eq!(stats.retained_documents, 1);
}

#[test]
fn retained_pool_noop_reuse_refreshes_lru_order() {
    let pool = SharedRetainedParsePool::new(RetainedParsePoolLimits {
        max_documents: 2,
        max_total_source_bytes: 64,
        document: ParseLimits {
            max_source_bytes: 64,
            max_changed_ranges: 8,
            max_parse_time: Duration::from_millis(250),
        },
    })
    .expect("valid pool limits");
    let alpha = "fn alpha() {}\n";
    let bravo = "fn bravo() {}\n";
    let charlie = "fn charlie() {}\n";
    let parse = |name: &str, source: &str| {
        pool.parse(
            identity(&format!("worktree.lru-{name}"), "commit-a", "tree-a"),
            "rust",
            source,
        )
        .expect("parse")
    };

    assert_eq!(parse("alpha", alpha).reuse, ParseReuse::Initial);
    assert_eq!(parse("bravo", bravo).reuse, ParseReuse::Initial);
    assert_eq!(parse("alpha", alpha).reuse, ParseReuse::Noop);
    assert_eq!(parse("charlie", charlie).reuse, ParseReuse::Initial);
    assert_eq!(parse("alpha", alpha).reuse, ParseReuse::Noop);
    assert_eq!(parse("bravo", bravo).reuse, ParseReuse::Initial);

    let stats = pool.stats();
    assert_eq!(stats.initial_parses, 4);
    assert_eq!(stats.noop_parses, 2);
    assert_eq!(stats.evicted_documents, 2);
    assert_eq!(stats.retained_documents, 2);
    assert_eq!(stats.retained_source_bytes, 28);
}

#[test]
fn retained_pool_enforces_document_and_total_byte_limits_together() {
    let pool = SharedRetainedParsePool::new(RetainedParsePoolLimits {
        max_documents: 3,
        max_total_source_bytes: 40,
        document: ParseLimits {
            max_source_bytes: 32,
            max_changed_ranges: 8,
            max_parse_time: Duration::from_millis(250),
        },
    })
    .expect("valid pool limits");
    let sources = ["fn a() {}\n", "fn b() {}\n", "fn c() {}\n", "fn d() {}\n"];
    let large = "fn e() { let value = 123; }\n";
    assert_eq!(sources.map(str::len), [10, 10, 10, 10]);
    assert_eq!(large.len(), 28);
    let parse = |name: &str, source: &str| {
        pool.parse(
            identity(&format!("worktree.limits-{name}"), "commit-a", "tree-a"),
            "rust",
            source,
        )
        .expect("parse")
    };

    for (name, source) in ["alpha", "bravo", "charlie", "delta"]
        .into_iter()
        .zip(sources)
    {
        assert_eq!(parse(name, source).reuse, ParseReuse::Initial);
    }
    let after_document_limit = pool.stats();
    assert_eq!(after_document_limit.initial_parses, 4);
    assert_eq!(after_document_limit.evicted_documents, 1);
    assert_eq!(after_document_limit.retained_documents, 3);
    assert_eq!(after_document_limit.retained_source_bytes, 30);

    assert_eq!(parse("echo", large).reuse, ParseReuse::Initial);
    let after_byte_limit = pool.stats();
    assert_eq!(after_byte_limit.initial_parses, 5);
    assert_eq!(after_byte_limit.evicted_documents, 3);
    assert_eq!(after_byte_limit.retained_documents, 2);
    assert_eq!(after_byte_limit.retained_source_bytes, 38);

    assert_eq!(parse("echo", large).reuse, ParseReuse::Noop);
    assert_eq!(parse("bravo", sources[1]).reuse, ParseReuse::Initial);

    let stats = pool.stats();
    assert_eq!(stats.initial_parses, 6);
    assert_eq!(stats.noop_parses, 1);
    assert_eq!(stats.evicted_documents, 4);
    assert_eq!(stats.retained_documents, 2);
    assert_eq!(stats.retained_source_bytes, 38);
}
