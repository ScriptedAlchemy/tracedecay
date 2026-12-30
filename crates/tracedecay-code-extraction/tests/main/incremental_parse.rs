use std::time::Duration;

#[cfg(feature = "lang-clojure")]
use tracedecay_code_extraction::ClojureExtractor;
#[cfg(feature = "lang-perl")]
use tracedecay_code_extraction::PerlExtractor;
use tracedecay_code_extraction::incremental::{
    ParseChangedRange, ParseCompleteness, ParseDocumentIdentity, ParseError, ParseLimits,
    ParsePartialReason, ParsePoint, ParseReuse, RetainedParseDocument,
};
use tracedecay_code_extraction::parsed_extraction::{
    ParsedExtractionDisposition, ParsedExtractionResetReason, ParsedExtractionScope,
};
use tracedecay_code_extraction::{
    CExtractor, CSharpExtractor, CppExtractor, ExtractionArtifactV1, GoExtractor,
    ImportModuleKindV1, ImportNamespaceV1, KotlinExtractor, LanguageExtractor, PythonExtractor,
    RustExtractor, SwiftExtractor, TypeScriptExtractor, TypeScriptReceiverV1, TypeScriptTypeRowV1,
    ts_provider,
};
use tracedecay_domain::{
    CommitId, ContentDigest, ExtractionResult, ManifestDigest, NodeKind, ProjectId, RefId,
    RepositoryDirtyStateV1, RepositoryId, SourceSpan, TreeId, WorktreeId,
};

use tracedecay_domain::test_fixtures::id;

fn identity(commit: &str, tree: &str, dirty: RepositoryDirtyStateV1) -> ParseDocumentIdentity {
    identity_in_worktree(commit, tree, dirty, "worktree.incremental")
}

fn identity_in_worktree(
    commit: &str,
    tree: &str,
    dirty: RepositoryDirtyStateV1,
    worktree: &str,
) -> ParseDocumentIdentity {
    ParseDocumentIdentity::Repository {
        project_id: id::<ProjectId>("project.incremental"),
        repository_id: id::<RepositoryId>("repository.incremental"),
        worktree_id: Some(id::<WorktreeId>(worktree)),
        reference: Some(id::<RefId>("refs/heads/main")),
        commit: Some(id::<CommitId>(commit)),
        tree: Some(id::<TreeId>(tree)),
        dirty,
        logical_path: "src/lib.rs".to_owned(),
    }
}

fn typescript_identity(
    commit: &str,
    tree: &str,
    dirty: RepositoryDirtyStateV1,
) -> ParseDocumentIdentity {
    ParseDocumentIdentity::Repository {
        project_id: id::<ProjectId>("project.incremental"),
        repository_id: id::<RepositoryId>("repository.incremental"),
        worktree_id: Some(id::<WorktreeId>("worktree.incremental")),
        reference: Some(id::<RefId>("refs/heads/main")),
        commit: Some(id::<CommitId>(commit)),
        tree: Some(id::<TreeId>(tree)),
        dirty,
        logical_path: "src/imports.ts".to_owned(),
    }
}

fn assert_artifact_rows_match_fresh_parse(
    incremental: &ExtractionArtifactV1,
    fresh: &ExtractionArtifactV1,
) {
    let mut incremental_result = incremental.result.clone();
    let mut fresh_result = fresh.result.clone();
    incremental_result.duration_ms = 0;
    fresh_result.duration_ms = 0;
    for node in &mut incremental_result.nodes {
        node.updated_at = 0;
    }
    for node in &mut fresh_result.nodes {
        node.updated_at = 0;
    }

    assert_eq!(incremental_result.nodes, fresh_result.nodes);
    assert_eq!(incremental_result.edges, fresh_result.edges);
    assert_eq!(
        incremental_result.unresolved_refs,
        fresh_result.unresolved_refs
    );
    assert_eq!(incremental_result.errors, fresh_result.errors);
    assert_eq!(incremental.imports, fresh.imports);
    assert_eq!(incremental.typescript_types, fresh.typescript_types);
    assert_eq!(incremental.schema_evidence, fresh.schema_evidence);
}

#[test]
fn typescript_module_edits_invalidate_receiver_proof_in_unchanged_functions() {
    let before = "import { Generic as Other } from './custom';\nclass Worker { execute() {} }\nasync function factory(): Promise<Worker> { return new Worker(); }\nfunction run() { const worker = new Worker(); worker.execute(); }\nfunction mutate() { return 1; }\n";
    let (mut document, opened) = RetainedParseDocument::open(
        typescript_identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "typescript",
        before,
        ParseLimits::default(),
    )
    .unwrap();
    let initial = document
        .extract_canonical_artifact(&TypeScriptExtractor, &opened, None)
        .unwrap();
    assert!(initial.artifact.typescript_types.iter().any(|row| matches!(
        &row.row,
        TypeScriptTypeRowV1::CallableReturn { promise: true, .. }
    )));
    assert!(
        initial
            .artifact
            .typescript_types
            .iter()
            .any(|row| matches!(&row.row, TypeScriptTypeRowV1::ReceiverCall { .. }))
    );

    let shadowed = before.replace("as Other", "as Promise");
    let report = document
        .reparse(
            typescript_identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            &shadowed,
        )
        .unwrap();
    assert_eq!(report.reuse, ParseReuse::Incremental);
    assert!(report.metrics.reused_prior_tree);
    let changed = document
        .extract_canonical_artifact(&TypeScriptExtractor, &report, Some(&initial.artifact))
        .unwrap();
    assert_eq!(
        changed.disposition,
        ParsedExtractionDisposition::Reset {
            reason: ParsedExtractionResetReason::ModuleBindingsChanged
        }
    );
    assert!(
        !changed
            .artifact
            .typescript_types
            .iter()
            .any(|row| matches!(&row.row, TypeScriptTypeRowV1::CallableReturn { .. }))
    );
    assert_artifact_rows_match_fresh_parse(
        &changed.artifact,
        &TypeScriptExtractor.extract_artifact("src/imports.ts", &shadowed),
    );

    let rebound = before.replace("return 1;", "Worker = Other;");
    let report = document
        .reparse(
            typescript_identity("commit-c", "tree-c", RepositoryDirtyStateV1::Dirty),
            &rebound,
        )
        .unwrap();
    let changed = document
        .extract_canonical_artifact(&TypeScriptExtractor, &report, Some(&changed.artifact))
        .unwrap();
    assert!(
        !changed
            .artifact
            .typescript_types
            .iter()
            .any(|row| matches!(&row.row, TypeScriptTypeRowV1::ReceiverCall { .. }))
    );
    assert_artifact_rows_match_fresh_parse(
        &changed.artifact,
        &TypeScriptExtractor.extract_artifact("src/imports.ts", &rebound),
    );
}

#[test]
fn dynamic_imports_keep_only_literal_module_paths_after_edits() {
    let before = "beforeAll(async () => { exports.app = await import('./page'); });\n";
    let (mut document, opened) = RetainedParseDocument::open(
        typescript_identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "typescript",
        before,
        ParseLimits::default(),
    )
    .unwrap();
    let initial = document
        .extract_canonical_artifact(&TypeScriptExtractor, &opened, None)
        .unwrap();
    let [row] = initial.artifact.imports.as_slice() else {
        panic!("expected one module dependency");
    };
    assert_eq!(row.module_specifier, "./page");
    assert_eq!(row.namespace, ImportNamespaceV1::SideEffect);
    assert_eq!(
        &before[row.span.start_byte as usize..row.span.end_byte as usize],
        "import('./page')"
    );
    let after = "export function load() { router.import('./page'); return import(`./${page}`); }\n";
    let report = document
        .reparse(
            typescript_identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            after,
        )
        .unwrap();
    assert_eq!(report.reuse, ParseReuse::Incremental);
    let changed = document
        .extract_canonical_artifact(&TypeScriptExtractor, &report, Some(&initial.artifact))
        .unwrap();
    assert!(changed.artifact.imports.is_empty());
}

#[test]
fn typescript_alias_initializer_edits_replace_and_remove_receiver_proof() {
    let before = "import { Worker, Other } from './workers';\nfunction run(first: Worker, second: Other) { const local = first; const alias = local; alias.execute(); }\n";
    let (mut document, opened) = RetainedParseDocument::open(
        typescript_identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "typescript",
        before,
        ParseLimits::default(),
    )
    .unwrap();
    let initial = document
        .extract_canonical_artifact(&TypeScriptExtractor, &opened, None)
        .unwrap();
    let receivers = |artifact: &ExtractionArtifactV1| {
        artifact
            .typescript_types
            .iter()
            .filter_map(|row| match &row.row {
                TypeScriptTypeRowV1::ReceiverCall { receiver, .. } => Some(receiver.clone()),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(
        receivers(&initial.artifact),
        [TypeScriptReceiverV1::Named {
            name: "Worker".to_owned(),
            constructor: false
        }]
    );

    let after = before.replace("local = first", "local = second");
    let report = document
        .reparse(
            typescript_identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            &after,
        )
        .unwrap();
    assert_eq!(report.reuse, ParseReuse::Incremental);
    let changed = document
        .extract_canonical_artifact(&TypeScriptExtractor, &report, Some(&initial.artifact))
        .unwrap();
    assert_eq!(
        receivers(&changed.artifact),
        [TypeScriptReceiverV1::Named {
            name: "Other".to_owned(),
            constructor: false
        }]
    );
    assert_artifact_rows_match_fresh_parse(
        &changed.artifact,
        &TypeScriptExtractor.extract_artifact("src/imports.ts", &after),
    );

    let mutable = after.replace("const local", "let local");
    let report = document
        .reparse(
            typescript_identity("commit-c", "tree-c", RepositoryDirtyStateV1::Dirty),
            &mutable,
        )
        .unwrap();
    let changed = document
        .extract_canonical_artifact(&TypeScriptExtractor, &report, Some(&changed.artifact))
        .unwrap();
    assert!(receivers(&changed.artifact).is_empty());
    assert!(
        changed
            .artifact
            .result
            .unresolved_refs
            .iter()
            .any(|reference| reference.reference_name == "alias.execute")
    );
    assert_artifact_rows_match_fresh_parse(
        &changed.artifact,
        &TypeScriptExtractor.extract_artifact("src/imports.ts", &mutable),
    );
}

#[test]
fn syntax_errors_and_changed_range_caps_are_truthful_partial_states() {
    let limits = ParseLimits {
        max_changed_ranges: 0,
        ..ParseLimits::default()
    };
    let before = "fn main() {}\n";
    let after = "fn main( {\n";
    let (mut document, _) = RetainedParseDocument::open(
        identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "rust",
        before,
        limits,
    )
    .expect("initial parse");

    let report = document
        .reparse(
            identity("commit-a", "tree-a", RepositoryDirtyStateV1::Dirty),
            after,
        )
        .expect("incremental error tree remains inspectable");

    let ParseCompleteness::Partial { reasons } = report.completeness else {
        panic!("syntax error and range truncation must be partial");
    };
    assert!(reasons.contains(&ParsePartialReason::SyntaxErrors));
    assert!(reasons.iter().any(|reason| matches!(
        reason,
        ParsePartialReason::ChangedRangesTruncated { returned: 0, total } if *total > 0
    )));
    assert!(report.changed_ranges.is_empty());
}

#[test]
fn unsupported_language_oversize_and_deadline_are_distinct() {
    let source = "fn main() {}\n";
    assert!(matches!(
        RetainedParseDocument::open(
            identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
            "not-a-language",
            source,
            ParseLimits::default(),
        ),
        Err(ParseError::UnsupportedLanguage { .. })
    ));

    let tiny = ParseLimits {
        max_source_bytes: source.len() - 1,
        ..ParseLimits::default()
    };
    assert!(matches!(
        RetainedParseDocument::open(
            identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
            "rust",
            source,
            tiny,
        ),
        Err(ParseError::SourceTooLarge { .. })
    ));

    let expired = ParseLimits {
        max_parse_time: Duration::ZERO,
        ..ParseLimits::default()
    };
    assert!(matches!(
        RetainedParseDocument::open(
            identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
            "rust",
            source,
            expired,
        ),
        Err(ParseError::TimedOut { .. })
    ));
}

#[test]
fn reparse_keeps_utf8_boundaries_and_byte_columns_across_crlf() {
    let prefix = "// α\r\nfn λ() { let s = \"";
    let suffix = "\"; }\r\nfn after() {}\r\n";
    let before = format!("{prefix}éÀ{suffix}");
    let after = format!("{prefix}ê\r\n中Ā{suffix}");
    let (mut document, _) = RetainedParseDocument::open(
        identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "rust",
        &before,
        ParseLimits::default(),
    )
    .unwrap();
    let report = document
        .reparse(
            identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            &after,
        )
        .unwrap();
    assert_eq!(report.reuse, ParseReuse::Incremental);
    let edit = report.source_edit.unwrap();
    assert_eq!(edit.start_byte, prefix.len());
    assert_eq!(&before[edit.start_byte..edit.old_end_byte], "éÀ");
    assert_eq!(&after[edit.start_byte..edit.new_end_byte], "ê\r\n中Ā");
    let column = "fn λ() { let s = \"".len();
    assert_eq!(edit.start_position, ParsePoint { row: 1, column });
    assert_eq!(
        edit.old_end_position,
        ParsePoint {
            row: 1,
            column: column + 4
        }
    );
    assert_eq!(edit.new_end_position, ParsePoint { row: 2, column: 5 });
}

#[test]
fn a_rejected_prepared_edit_leaves_the_previous_document_reusable() {
    let initial = identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean);
    let next = identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty);
    let before = "// λ\r\nfn before() {}\n";
    let after = "// λ\r\nfn after() {}\n";
    let (mut document, _) =
        RetainedParseDocument::open(initial.clone(), "rust", before, ParseLimits::default())
            .unwrap();

    for invalid in [after.replace("\r\n", "\n "), after.trim_end().to_owned()] {
        let result = document.reparse_prepared_with_control(next.clone(), after, invalid, None);
        assert_eq!(result.unwrap_err(), ParseError::PreparedSourceShapeMismatch);
        assert_eq!(document.identity(), &initial);
        assert_eq!(document.source(), before);
    }

    let prepared = after.replace("λ", "  ");
    let report = document
        .reparse_prepared_with_control(next.clone(), after, prepared, None)
        .unwrap();
    assert_eq!(report.reuse, ParseReuse::Incremental);
    assert_eq!(document.identity(), &next);
    assert_eq!(document.source(), after);
    let edit = report.source_edit.unwrap();
    assert_eq!(edit.start_position, ParsePoint { row: 1, column: 3 });
}

#[test]
fn retained_tree_never_crosses_repository_worktree_or_path_identity() {
    let source = "fn main() {}\n";
    let (mut document, _) = RetainedParseDocument::open(
        identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "rust",
        source,
        ParseLimits::default(),
    )
    .expect("initial parse");
    let foreign = identity_in_worktree(
        "commit-a",
        "tree-a",
        RepositoryDirtyStateV1::Dirty,
        "worktree.foreign",
    );

    assert!(matches!(
        document.reparse(foreign, "fn main() { let _x = 1; }\n"),
        Err(ParseError::IdentityMismatch)
    ));
    assert_eq!(document.source(), source);
}

#[test]
fn session_overlay_reuses_only_within_exact_scope_and_document_identity() {
    let before = "fn main() { let value = 1; }\n";
    let after = "fn main() { let value = 2; }\n";
    let overlay = |scope: u8, version: i64, content: u8| ParseDocumentIdentity::SessionOverlay {
        scope_identity: id::<ManifestDigest>(&format!("sha256:{scope:064x}")),
        document_identity: id::<ManifestDigest>(&format!("sha256:{:064x}", 10)),
        version,
        content_digest: id::<ContentDigest>(&format!("sha256:{content:064x}")),
        logical_path: "src/main.rs".to_owned(),
    };
    let (mut document, _) =
        RetainedParseDocument::open(overlay(1, 1, 11), "rust", before, ParseLimits::default())
            .expect("initial overlay parse");

    let report = document
        .reparse(overlay(1, 2, 12), after)
        .expect("same session document may advance");
    assert_eq!(report.reuse, ParseReuse::Incremental);
    assert!(report.metrics.reused_prior_tree);

    assert!(matches!(
        document.reparse(overlay(2, 3, 13), "fn main() { let value = 3; }\n"),
        Err(ParseError::IdentityMismatch)
    ));
    assert_eq!(document.source(), after);
}

#[test]
fn changed_region_includes_attached_syntax_and_same_line_siblings_once() {
    let before = "fn a() {}\r\n  // café\r\n  #[inline]\r\n  fn f() {} fn g() {}\r\nfn z() {}";
    let after = before.replace("fn f()", "async fn fé()");
    let (mut document, _) = RetainedParseDocument::open(
        identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "rust",
        before,
        ParseLimits::default(),
    )
    .unwrap();
    let report = document
        .reparse(
            identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            after.as_str(),
        )
        .unwrap();
    assert_eq!(report.reuse, ParseReuse::Incremental);
    assert!(!report.changed_ranges.is_empty());
    let [range] = report.extraction_ranges.as_slice() else {
        panic!(
            "expected one expanded range, got {:?}",
            report.extraction_ranges
        );
    };
    assert_eq!(
        &after[range.start_byte..range.end_byte],
        "// café\r\n  #[inline]\r\n  async fn fé() {} fn g() {}"
    );
    assert_eq!(range.start_position, ParsePoint { row: 1, column: 2 });
    assert_eq!(
        range.end_position,
        ParsePoint {
            row: 3,
            column: "  async fn fé() {} fn g() {}".len(),
        }
    );
}

#[test]
fn canonical_reextraction_visits_only_changed_top_level_syntax() {
    let before = "fn unchanged() -> u32 { 1 }\n\nfn edited() -> u32 { 2 }\n";
    let after = "fn unchanged() -> u32 { 1 }\n\nasync fn edited() -> u32 { 2 }\n";
    let (mut document, opened) = RetainedParseDocument::open(
        identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "rust",
        before,
        ParseLimits::default(),
    )
    .expect("initial parse");
    let initial = document
        .extract_canonical_artifact(&RustExtractor, &opened, None)
        .expect("initial canonical extraction");
    assert_eq!(
        initial.disposition,
        ParsedExtractionDisposition::FullDocument
    );

    let report = document
        .reparse(
            identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            after,
        )
        .expect("incremental parse");
    let increment = document
        .extract_canonical_artifact(&RustExtractor, &report, Some(&initial.artifact))
        .expect("incremental canonical extraction");

    assert_eq!(
        increment.disposition,
        ParsedExtractionDisposition::ChangedRegions
    );
    assert_eq!(increment.metrics.visited_top_level_nodes, 1);
    assert!(increment.metrics.visited_bytes < after.len());
    let edited = increment
        .artifact
        .result
        .nodes
        .iter()
        .find(|node| node.name == "edited")
        .expect("edited function");
    assert!(edited.is_async);
    assert!(matches!(
        document.extract_canonical_artifact(&RustExtractor, &opened, Some(&initial.artifact)),
        Err(ParseError::StaleReport)
    ));
}

#[test]
fn same_line_column_shifts_reextract_following_top_level_syntax() {
    let before = "fn a() -> u32 { 1 } fn b() -> u32 { 2 }\n";
    let after = "fn longer() -> u32 { 1 } fn b() -> u32 { 2 }\n";
    let (mut document, opened) = RetainedParseDocument::open(
        identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "rust",
        before,
        ParseLimits::default(),
    )
    .expect("initial parse");
    let initial = document
        .extract_canonical_artifact(&RustExtractor, &opened, None)
        .expect("initial canonical extraction");

    let report = document
        .reparse(
            identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            after,
        )
        .expect("same-line incremental parse");
    let incremental = document
        .extract_canonical_artifact(&RustExtractor, &report, Some(&initial.artifact))
        .expect("same-line canonical extraction");
    let following = incremental
        .artifact
        .result
        .nodes
        .iter()
        .find(|node| node.name == "b")
        .expect("following function");

    assert_eq!(incremental.metrics.visited_top_level_nodes, 2);
    assert_eq!(
        following.start_column as usize,
        after.find("fn b").expect("b")
    );
}

#[test]
fn renaming_an_impl_replaces_its_methods_and_shifted_same_line_rows() {
    // Rust records arities for free functions, so shift the callee alongside both methods.
    let before =
        "impl A { fn run() { sink(1); } } impl B { fn run() { sink(2); } } fn sink(x: u8) {}\n";
    let after = before.replace("impl A", "impl Longer");
    let (mut document, opened) = RetainedParseDocument::open(
        identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "rust",
        before,
        ParseLimits::default(),
    )
    .unwrap();
    let initial = document
        .extract_canonical_artifact(&RustExtractor, &opened, None)
        .unwrap();
    let report = document
        .reparse(
            identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            after.as_str(),
        )
        .unwrap();
    assert_eq!(report.reuse, ParseReuse::Incremental);
    let incremental = document
        .extract_canonical_artifact(&RustExtractor, &report, Some(&initial.artifact))
        .unwrap();
    assert_eq!(
        incremental.disposition,
        ParsedExtractionDisposition::ChangedRegions
    );

    let fresh = RustExtractor.extract_artifact("src/lib.rs", &after);
    let references = &fresh.result.unresolved_refs;
    assert_eq!(references.len(), 3);
    assert_eq!(
        references
            .iter()
            .filter(|row| row.reference_name == "sink")
            .count(),
        2
    );
    assert_eq!(fresh.callable_arities.len(), 1);
    assert_artifact_rows_match_fresh_parse(&incremental.artifact, &fresh);
    assert_eq!(
        incremental.artifact.callable_arities,
        fresh.callable_arities
    );
}

/// Two same-line methods share kind, name, and line. Re-extracting only the
/// second one's `impl` must not hand it the first one's identity: the merged
/// rows must equal a cold extraction of the edited source.
#[test]
fn same_line_method_edit_keeps_both_methods_distinct_after_merge() {
    let before = "fn alpha() {} fn beta() {} fn gamma() {} impl A { fn run() { alpha(); } } impl B { fn run() { beta(); } }\n";
    let after = "fn alpha() {} fn beta() {} fn gamma() {} impl A { fn run() { alpha(); } } impl B { fn run() { gamma(); } }\n";
    let (mut document, opened) = RetainedParseDocument::open(
        identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "rust",
        before,
        ParseLimits::default(),
    )
    .expect("initial parse");
    let initial = document
        .extract_canonical_artifact(&RustExtractor, &opened, None)
        .expect("initial canonical extraction");

    let report = document
        .reparse(
            identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            after,
        )
        .expect("same-line incremental parse");
    assert_eq!(report.reuse, ParseReuse::Incremental);
    let incremental = document
        .extract_canonical_artifact(&RustExtractor, &report, Some(&initial.artifact))
        .expect("same-line canonical extraction");
    assert_eq!(
        incremental.disposition,
        ParsedExtractionDisposition::ChangedRegions
    );
    assert_eq!(incremental.metrics.visited_top_level_nodes, 1);

    let mut cold = RustExtractor.extract_artifact("src/lib.rs", after).result;
    let mut merged = incremental.artifact.result;
    for result in [&mut cold, &mut merged] {
        result.duration_ms = 0;
        for node in &mut result.nodes {
            node.updated_at = 0;
        }
    }
    assert_eq!(
        serde_json::to_string(&merged).expect("merged rows"),
        serde_json::to_string(&cold).expect("cold rows"),
        "the merged same-line rows must equal a cold extraction of the edited source"
    );
    let callee_by_owner = merged
        .unresolved_refs
        .iter()
        .map(|reference| {
            let owner = merged
                .nodes
                .iter()
                .find(|node| node.id == reference.from_node_id)
                .expect("reference owner");
            (
                owner.qualified_name.clone(),
                reference.reference_name.clone(),
            )
        })
        .collect::<std::collections::BTreeSet<_>>();
    assert!(callee_by_owner.contains(&("src/lib.rs::A::run".to_owned(), "alpha".to_owned())));
    assert!(callee_by_owner.contains(&("src/lib.rs::B::run".to_owned(), "gamma".to_owned())));
}

/// Canonical rows with the runtime-only timing fields zeroed, as JSON so the
/// whole row set (file root span included) is compared at once.
fn timeless_rows(result: &ExtractionResult) -> String {
    let mut result = result.clone();
    result.duration_ms = 0;
    for node in &mut result.nodes {
        node.updated_at = 0;
    }
    serde_json::to_string(&result).expect("canonical rows")
}

fn file_root_end_line(result: &ExtractionResult) -> u32 {
    result
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::File)
        .expect("file root row")
        .end_line
}

/// The file root's line span is read off the retained tree, so every
/// line-ending shape must produce the rows a cold extraction of the same
/// source produces: on the initial parse, after a same-line edit that merges
/// through the changed-region path, and after a line-changing edit that takes
/// the multiline reset path. The last shape moves the terminating newline
/// without changing the row delta, so the file root's `end_line` changes on a
/// same-line edit. Reusing the prior span would be wrong there.
#[test]
fn file_root_span_matches_cold_extraction_for_every_line_ending_shape() {
    let shapes = [
        ("fn a() -> u32 { 1 }", "fn a() -> u32 { 12 }"),
        ("fn a() -> u32 { 1 }\n", "fn a() -> u32 { 12 }\n"),
        ("fn a() -> u32 { 1 }\n\n\n", "fn a() -> u32 { 12 }\n\n\n"),
        (
            "fn a() -> u32 { 1 }\r\nfn b() {}\r\n",
            "fn a() -> u32 { 12 }\r\nfn b() {}\r\n",
        ),
        (
            "fn a() -> u32 { 1 } // é界\nfn b() {}",
            "fn a() -> u32 { 12 } // é界\nfn b() {}",
        ),
        ("", "fn a() {}"),
        ("fn a() {}\nfn b() {}", "fn a() {}fn b() {}\n"),
    ];
    for (before, after) in shapes {
        let (mut document, opened) = RetainedParseDocument::open(
            identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
            "rust",
            before,
            ParseLimits::default(),
        )
        .expect("initial parse");
        let initial = document
            .extract_canonical_artifact(&RustExtractor, &opened, None)
            .expect("initial canonical extraction");
        let cold_before = RustExtractor.extract_artifact("src/lib.rs", before).result;
        assert_eq!(
            timeless_rows(&initial.artifact.result),
            timeless_rows(&cold_before),
            "initial rows for {before:?}"
        );
        assert_eq!(
            file_root_end_line(&initial.artifact.result),
            before.lines().count().saturating_sub(1) as u32,
            "initial file root for {before:?}"
        );

        let report = document
            .reparse(
                identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
                after,
            )
            .expect("same-line incremental parse");
        assert_eq!(
            report.reuse,
            ParseReuse::Incremental,
            "{before:?} -> {after:?}"
        );
        let incremental = document
            .extract_canonical_artifact(&RustExtractor, &report, Some(&initial.artifact))
            .expect("same-line canonical extraction");
        assert_eq!(
            incremental.disposition,
            ParsedExtractionDisposition::ChangedRegions,
            "{before:?} -> {after:?}"
        );
        let cold_after = RustExtractor.extract_artifact("src/lib.rs", after).result;
        assert_eq!(
            timeless_rows(&incremental.artifact.result),
            timeless_rows(&cold_after),
            "same-line merged rows for {before:?} -> {after:?}"
        );
        assert_eq!(
            file_root_end_line(&incremental.artifact.result),
            after.lines().count().saturating_sub(1) as u32,
            "same-line file root for {after:?}"
        );

        let multiline = format!("{after}\nfn c() {{}}\n");
        let report = document
            .reparse(
                identity("commit-c", "tree-c", RepositoryDirtyStateV1::Dirty),
                multiline.as_str(),
            )
            .expect("multiline incremental parse");
        let reset = document
            .extract_canonical_artifact(&RustExtractor, &report, Some(&incremental.artifact))
            .expect("multiline canonical extraction");
        assert_eq!(
            reset.disposition,
            ParsedExtractionDisposition::Reset {
                reason: ParsedExtractionResetReason::MultilineEdit
            },
            "{after:?} -> {multiline:?}"
        );
        let cold_multiline = RustExtractor
            .extract_artifact("src/lib.rs", &multiline)
            .result;
        assert_eq!(
            timeless_rows(&reset.artifact.result),
            timeless_rows(&cold_multiline),
            "reset rows for {multiline:?}"
        );
        assert_eq!(
            file_root_end_line(&reset.artifact.result),
            multiline.lines().count().saturating_sub(1) as u32,
            "reset file root for {multiline:?}"
        );
    }
}

#[test]
fn incremental_edit_after_same_line_import_matches_fresh_parser_artifact() {
    let before = "import type { Foo } from \"./foo\"; export const tail = 1;\n";
    let after = "import type { Foo } from \"./foo\"; export const tail = 2;\n";
    let (mut document, opened) = RetainedParseDocument::open(
        typescript_identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "typescript",
        before,
        ParseLimits::default(),
    )
    .expect("initial TypeScript parse");
    let initial = document
        .extract_canonical_artifact(&TypeScriptExtractor, &opened, None)
        .expect("initial extraction artifact");

    let report = document
        .reparse(
            typescript_identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            after,
        )
        .expect("later same-line edit");
    assert_eq!(report.reuse, ParseReuse::Incremental);
    let incremental = document
        .extract_canonical_artifact(&TypeScriptExtractor, &report, Some(&initial.artifact))
        .expect("incremental extraction artifact");
    assert_eq!(
        incremental.disposition,
        ParsedExtractionDisposition::Reset {
            reason: ParsedExtractionResetReason::ModuleBindingsChanged
        }
    );

    assert_eq!(
        incremental
            .artifact
            .result
            .nodes
            .iter()
            .filter(|node| node.kind == NodeKind::Use)
            .count(),
        1,
        "editing later syntax must retain the preceding raw import statement"
    );
    assert_eq!(incremental.artifact.imports.len(), 1);
    assert_eq!(incremental.artifact.imports[0].module_specifier, "./foo");

    let fresh = TypeScriptExtractor.extract_artifact("src/imports.ts", after);
    assert_artifact_rows_match_fresh_parse(&incremental.artifact, &fresh);
}

#[test]
fn incremental_edit_of_duplicate_module_import_matches_fresh_parser_artifact() {
    let before = "import type { A } from \"x\"; import { b } from \"x\";\n";
    let after = "import type { A } from \"x\"; import { c } from \"x\";\n";
    let (mut document, opened) = RetainedParseDocument::open(
        typescript_identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "typescript",
        before,
        ParseLimits::default(),
    )
    .expect("initial duplicate-module TypeScript parse");
    let initial = document
        .extract_canonical_artifact(&TypeScriptExtractor, &opened, None)
        .expect("initial duplicate-module extraction artifact");

    let report = document
        .reparse(
            typescript_identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            after,
        )
        .expect("later duplicate-module import edit");
    assert_eq!(report.reuse, ParseReuse::Incremental);
    let incremental = document
        .extract_canonical_artifact(&TypeScriptExtractor, &report, Some(&initial.artifact))
        .expect("incremental duplicate-module extraction artifact");
    assert_eq!(
        incremental.disposition,
        ParsedExtractionDisposition::Reset {
            reason: ParsedExtractionResetReason::ModuleBindingsChanged
        }
    );

    assert_eq!(
        incremental
            .artifact
            .result
            .nodes
            .iter()
            .filter(|node| node.kind == NodeKind::Use)
            .count(),
        2,
        "editing the later import must retain both same-module Use statements"
    );
    assert_eq!(
        incremental
            .artifact
            .imports
            .iter()
            .map(|row| (row.imported_name.as_deref(), row.namespace))
            .collect::<Vec<_>>(),
        vec![
            (Some("A"), ImportNamespaceV1::Type),
            (Some("c"), ImportNamespaceV1::Value),
        ],
        "the unchanged preceding type row and edited value row must both survive"
    );

    let fresh = TypeScriptExtractor.extract_artifact("src/imports.ts", after);
    assert_artifact_rows_match_fresh_parse(&incremental.artifact, &fresh);
}

#[test]
fn incremental_edit_after_multiline_import_closing_line_matches_fresh_parser_artifact() {
    let before = concat!(
        "import type {\n",
        "  Foo,\n",
        "} from \"./foo\"; export const tail = 1;\n",
    );
    let after = concat!(
        "import type {\n",
        "  Foo,\n",
        "} from \"./foo\"; export const tail = 2;\n",
    );
    let (mut document, opened) = RetainedParseDocument::open(
        typescript_identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "typescript",
        before,
        ParseLimits::default(),
    )
    .expect("initial multiline TypeScript parse");
    let initial = document
        .extract_canonical_artifact(&TypeScriptExtractor, &opened, None)
        .expect("initial multiline extraction artifact");

    let report = document
        .reparse(
            typescript_identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            after,
        )
        .expect("later closing-line edit");
    assert_eq!(report.reuse, ParseReuse::Incremental);
    let incremental = document
        .extract_canonical_artifact(&TypeScriptExtractor, &report, Some(&initial.artifact))
        .expect("incremental multiline extraction artifact");
    assert_eq!(
        incremental.disposition,
        ParsedExtractionDisposition::Reset {
            reason: ParsedExtractionResetReason::ModuleBindingsChanged
        }
    );

    assert_eq!(
        incremental
            .artifact
            .result
            .nodes
            .iter()
            .filter(|node| node.kind == NodeKind::Use)
            .count(),
        1,
        "editing later closing-line syntax must retain the multiline import statement"
    );
    assert_eq!(incremental.artifact.imports.len(), 1);
    assert_eq!(
        incremental.artifact.imports[0].imported_name.as_deref(),
        Some("Foo")
    );

    let fresh = TypeScriptExtractor.extract_artifact("src/imports.ts", after);
    assert_artifact_rows_match_fresh_parse(&incremental.artifact, &fresh);
}

#[test]
fn incremental_import_artifact_does_not_keep_stale_rows_after_add_change_and_delete() {
    let without_import = concat!(
        "export const untouched = 1;\n",
        "\n",
        "export const tail = 2;\n",
    );
    let with_type_import = concat!(
        "export const untouched = 1;\n",
        "import type { Foo } from \"./foo\";\n",
        "export const tail = 2;\n",
    );
    let with_value_import = concat!(
        "export const untouched = 1;\n",
        "import { Bar as Baz } from \"pkg\";\n",
        "export const tail = 2;\n",
    );
    let (mut document, opened) = RetainedParseDocument::open(
        typescript_identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "typescript",
        without_import,
        ParseLimits::default(),
    )
    .expect("initial TypeScript parse");
    let initial = document
        .extract_canonical_artifact(&TypeScriptExtractor, &opened, None)
        .expect("initial extraction artifact");
    assert!(
        initial.artifact.result.errors.is_empty(),
        "initial extraction errors: {:?}",
        initial.artifact.result.errors
    );
    assert!(initial.artifact.imports.is_empty());

    let added_report = document
        .reparse(
            typescript_identity("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            with_type_import,
        )
        .expect("incremental import addition");
    assert_eq!(added_report.reuse, ParseReuse::Incremental);
    let added = document
        .extract_canonical_artifact(&TypeScriptExtractor, &added_report, Some(&initial.artifact))
        .expect("added import artifact");
    assert!(
        added.artifact.result.errors.is_empty(),
        "added extraction errors: {:?}",
        added.artifact.result.errors
    );
    assert_eq!(
        added.disposition,
        ParsedExtractionDisposition::Reset {
            reason: ParsedExtractionResetReason::ModuleBindingsChanged
        }
    );
    assert_eq!(
        added
            .artifact
            .imports
            .iter()
            .map(|row| (
                row.logical_path.as_str(),
                row.module_specifier.as_str(),
                row.imported_name.as_deref(),
                row.local_name.as_deref(),
                row.namespace,
                row.module_kind,
                row.span,
                row.start_line,
                row.start_column,
            ))
            .collect::<Vec<_>>(),
        vec![(
            "src/imports.ts",
            "./foo",
            Some("Foo"),
            Some("Foo"),
            ImportNamespaceV1::Type,
            ImportModuleKindV1::ProjectRelative,
            SourceSpan {
                start_byte: 42,
                end_byte: 45,
            },
            1,
            14,
        )]
    );

    let changed_report = document
        .reparse(
            typescript_identity("commit-c", "tree-c", RepositoryDirtyStateV1::Dirty),
            with_value_import,
        )
        .expect("incremental import change");
    assert_eq!(changed_report.reuse, ParseReuse::Incremental);
    let changed = document
        .extract_canonical_artifact(&TypeScriptExtractor, &changed_report, Some(&added.artifact))
        .expect("changed import artifact");
    assert!(
        changed.artifact.result.errors.is_empty(),
        "changed extraction errors: {:?}",
        changed.artifact.result.errors
    );
    assert_eq!(
        changed.disposition,
        ParsedExtractionDisposition::Reset {
            reason: ParsedExtractionResetReason::ModuleBindingsChanged
        }
    );
    assert_eq!(
        changed
            .artifact
            .imports
            .iter()
            .map(|row| (
                row.logical_path.as_str(),
                row.module_specifier.as_str(),
                row.imported_name.as_deref(),
                row.local_name.as_deref(),
                row.namespace,
                row.module_kind,
                row.span,
                row.start_line,
                row.start_column,
            ))
            .collect::<Vec<_>>(),
        vec![(
            "src/imports.ts",
            "pkg",
            Some("Bar"),
            Some("Baz"),
            ImportNamespaceV1::Value,
            ImportModuleKindV1::BareModule,
            SourceSpan {
                start_byte: 37,
                end_byte: 47,
            },
            1,
            9,
        )]
    );

    let deleted_report = document
        .reparse(
            typescript_identity("commit-d", "tree-d", RepositoryDirtyStateV1::Dirty),
            without_import,
        )
        .expect("incremental import deletion");
    assert_eq!(deleted_report.reuse, ParseReuse::Incremental);
    let deleted = document
        .extract_canonical_artifact(
            &TypeScriptExtractor,
            &deleted_report,
            Some(&changed.artifact),
        )
        .expect("deleted import artifact");
    assert!(
        deleted.artifact.result.errors.is_empty(),
        "deleted extraction errors: {:?}",
        deleted.artifact.result.errors
    );
    assert_eq!(
        deleted.disposition,
        ParsedExtractionDisposition::Reset {
            reason: ParsedExtractionResetReason::ModuleBindingsChanged
        }
    );
    assert!(
        deleted.artifact.imports.is_empty(),
        "deleted import rows must not survive incremental merge: {:#?}",
        deleted.artifact.imports
    );
}

#[test]
fn admitted_parse_continuation_preserves_incremental_rows_and_prior_state_on_abort() {
    let source = (0..2_000)
        .map(|n| format!("fn item_{n}() -> u64 {{ {n} }}\n"))
        .collect::<String>();
    let identity = identity("commit.parse", "tree.parse", RepositoryDirtyStateV1::Clean);
    let limits = ParseLimits {
        max_parse_time: Duration::from_nanos(1),
        ..ParseLimits::default()
    };
    let checks = std::cell::Cell::new(0);
    let admitted = || {
        checks.set(checks.get() + 1);
        true
    };
    let (mut document, _) = RetainedParseDocument::open_prepared_with_control(
        identity.clone(),
        "rust",
        "rust",
        &source,
        &source,
        limits,
        Some(&admitted),
    )
    .unwrap();
    assert!(checks.get() > 10, "many quanta must have resumed");
    let changed = source.replace("{ 100 }", "{ 101 }");
    let report = document
        .reparse_prepared_with_control(identity.clone(), &changed, &changed, Some(&admitted))
        .unwrap();
    assert_eq!(report.reuse, ParseReuse::Incremental);
    let artifact = document
        .extract_canonical_artifact(&RustExtractor, &report, None)
        .unwrap()
        .artifact;
    let fresh = RustExtractor.extract_artifact("src/lib.rs", &changed);
    assert_artifact_rows_match_fresh_parse(&artifact, &fresh);
    let abort = || false;
    assert!(matches!(
        document.reparse_prepared_with_control(identity.clone(), &source, &source, Some(&abort)),
        Err(ParseError::TimedOut { .. })
    ));
    assert_eq!(document.source(), changed);
    document
        .reparse_prepared_with_control(identity, &source, &source, Some(&admitted))
        .unwrap();
    assert_eq!(document.source(), source);
}

#[test]
fn inserted_terminator_inside_a_callable_keeps_parse_partial_and_coverage_whole() {
    let source = "fn main() {\n    let x = 1\n    let y = 2;\n}\n";
    let (document, report) = RetainedParseDocument::open(
        identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "rust",
        source,
        ParseLimits::default(),
    )
    .unwrap();
    // Parse reuse still treats the error tree as partial.
    assert_eq!(
        report.completeness,
        ParseCompleteness::Partial {
            reasons: vec![ParsePartialReason::SyntaxErrors]
        }
    );
    assert_eq!(
        report.syntax.inserted_terminators,
        vec![(25, ParsePoint { row: 1, column: 13 })]
    );
    assert_eq!(report.syntax.unrecovered_sites, 0);
    let extracted = document
        .extract_canonical_artifact(&RustExtractor, &report, None)
        .unwrap();
    assert_eq!(
        report
            .syntax
            .first_unaccounted(&extracted.artifact.result.nodes)
            .expect("check recovery inside the extracted function"),
        None
    );
}

#[test]
fn inserted_terminator_outside_any_callable_stays_unaccounted() {
    let source = "const X: u8 = 1\nfn after() {}\n";
    let (document, report) = RetainedParseDocument::open(
        identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        "rust",
        source,
        ParseLimits::default(),
    )
    .unwrap();
    let extracted = document
        .extract_canonical_artifact(&RustExtractor, &report, None)
        .unwrap();
    let site = report
        .syntax
        .first_unaccounted(&extracted.artifact.result.nodes)
        .expect("check recovery of the top-level constant")
        .expect("top-level terminator has no callable owner");
    assert_eq!(site.start, ParsePoint { row: 0, column: 15 });
    assert_eq!((site.start_byte, site.end_byte), (15, 15));
}

#[test]
fn changed_regions_limit_item_visitors_to_the_edited_declaration() {
    let cases: [(&dyn LanguageExtractor, &str, &str, &str, NodeKind); 6] = [
        (
            &CExtractor,
            "sample.c",
            "int untouched(void) { return 1; }\n\nint changed(void) { return 2; }\n",
            "function_definition",
            NodeKind::Function,
        ),
        (
            &CppExtractor,
            "sample.cpp",
            "int untouched() { return 1; }\n\nint changed() { return 2; }\n",
            "function_definition",
            NodeKind::Function,
        ),
        (
            &CSharpExtractor,
            "Sample.cs",
            "class untouched {}\n\nclass changed {}\n",
            "class_declaration",
            NodeKind::Class,
        ),
        (
            &KotlinExtractor,
            "sample.kt",
            "fun untouched() = 1\n\nfun changed() = 2\n",
            "function_declaration",
            NodeKind::Function,
        ),
        (
            &PythonExtractor,
            "sample.py",
            "def untouched(): pass\n\ndef changed(): pass\n",
            "function_definition",
            NodeKind::Function,
        ),
        (
            &SwiftExtractor,
            "sample.swift",
            "func untouched() {}\n\nfunc changed() {}\n",
            "function_declaration",
            NodeKind::Function,
        ),
    ];
    for (extractor, path, source, syntax, kind) in cases {
        let tree = ts_provider::parse_extractor_source(
            &extractor.retained_grammar_key(path),
            extractor.language_name(),
            source,
        )
        .expect("parse source");
        let root = tree.root_node();
        let changed = root
            .children(&mut root.walk())
            .find(|node| node.kind() == syntax && source[node.byte_range()].contains("changed"))
            .expect("changed top-level declaration");
        let range = ParseChangedRange {
            start_byte: changed.start_byte() + 1,
            end_byte: changed.end_byte() - 1,
            start_position: changed.start_position().into(),
            end_position: changed.end_position().into(),
        };
        let extracted = extractor.extract_parsed_artifact_prepared(
            path,
            source,
            source,
            &tree,
            ParsedExtractionScope::ChangedRegions(&[range]),
        );
        assert_eq!(
            extracted.disposition,
            ParsedExtractionDisposition::ChangedRegions
        );
        assert_eq!(extracted.metrics.visited_top_level_nodes, 1);
        assert_eq!(extracted.metrics.visited_bytes, changed.byte_range().len());
        let declarations = extracted
            .artifact
            .result
            .nodes
            .iter()
            .filter(|node| node.kind == kind)
            .map(|node| node.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(declarations, ["changed"], "{path}");
    }
}

#[cfg(feature = "lang-clojure")]
#[test]
fn clojure_sibling_declarations_own_their_docs_and_calls() {
    let source = "(defn hello [] 1)\n(defn greet \"Greeting\" [] (hello))\n";
    let result = ClojureExtractor
        .extract_artifact("example.clj", source)
        .result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let greet = result
        .nodes
        .iter()
        .find(|node| node.name == "greet")
        .unwrap();
    assert_eq!(greet.docstring.as_deref(), Some("Greeting"));
    let calls = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_name == "hello")
        .collect::<Vec<_>>();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].from_node_id, greet.id);
}

#[cfg(feature = "lang-perl")]
#[test]
fn stale_perl_tree_keeps_the_root_reset_on_failure() {
    let mut parser = tree_sitter::Parser::new();
    parser
        .set_language(&ts_provider::try_language("perl").unwrap())
        .unwrap();
    let tree = parser.parse("# stale\n", None).unwrap();
    let parsed = PerlExtractor.extract_parsed_artifact_prepared(
        "stale.pl",
        "",
        "",
        &tree,
        ParsedExtractionScope::ChangedRegions(&[]),
    );
    assert_eq!(
        parsed.disposition,
        ParsedExtractionDisposition::Reset {
            reason: ParsedExtractionResetReason::ChangedRootIdentity,
        }
    );
    assert_eq!(parsed.artifact.result.errors.len(), 1);
    assert!(parsed.artifact.result.nodes.is_empty());
}

#[test]
fn python_edit_keeps_shadowing_without_republishing_unchanged_imports() {
    let source = "import dep as ns\nfrom utils import helper as h\nif enabled: import plugin as p\ndef changed(ns, h, p): return ns.new(), h.get(), p.run(), visible()\n";
    let tree = ts_provider::parse_extractor_source("python", "Python", source).unwrap();
    let call = tree.root_node().named_child(3).unwrap();
    let range = ParseChangedRange {
        start_byte: call.start_byte(),
        end_byte: call.end_byte(),
        start_position: call.start_position().into(),
        end_position: call.end_position().into(),
    };
    let delta = PythonExtractor.extract_parsed_artifact_prepared(
        "sample.py",
        source,
        source,
        &tree,
        ParsedExtractionScope::ChangedRegions(&[range]),
    );
    assert_eq!(
        delta.disposition,
        ParsedExtractionDisposition::ChangedRegions
    );
    assert_eq!(delta.metrics.visited_top_level_nodes, 1);
    assert!(delta.artifact.imports.is_empty());
    assert!(delta.artifact.result.errors.is_empty());
    let calls = delta
        .artifact
        .result
        .unresolved_refs
        .iter()
        .map(|r| r.reference_name.as_str())
        .collect::<Vec<_>>();
    assert_eq!(calls, ["visible"]);
}

fn check_sibling_edit(
    extractor: &dyn LanguageExtractor,
    path: &str,
    before: &str,
    after: &str,
    reason: ParsedExtractionResetReason,
) {
    let revision = |commit, tree, dirty| {
        let mut revision = identity(commit, tree, dirty);
        if let ParseDocumentIdentity::Repository { logical_path, .. } = &mut revision {
            *logical_path = path.to_owned();
        }
        revision
    };
    let (mut document, opened) = RetainedParseDocument::open(
        revision("commit-a", "tree-a", RepositoryDirtyStateV1::Clean),
        extractor.retained_grammar_key(path),
        before,
        ParseLimits::default(),
    )
    .unwrap();
    let initial = document
        .extract_canonical_artifact(extractor, &opened, None)
        .unwrap();
    let report = document
        .reparse(
            revision("commit-b", "tree-b", RepositoryDirtyStateV1::Dirty),
            after,
        )
        .unwrap();
    assert_eq!(report.reuse, ParseReuse::Incremental);
    let edited = document
        .extract_canonical_artifact(extractor, &report, Some(&initial.artifact))
        .unwrap();
    assert_eq!(
        edited.disposition,
        ParsedExtractionDisposition::Reset { reason }
    );
    let fresh = extractor.extract_artifact(path, after);
    assert!(fresh.result.errors.is_empty());
    assert!(fresh.result.nodes.len() > 1);
    assert_artifact_rows_match_fresh_parse(&edited.artifact, &fresh);
}

#[test]
fn python_import_edits_revisit_shadowed_calls() {
    let shadowed = "import dep as b\ndef f(b): return b.run()\n";
    for other in [
        "import dep as a\ndef f(b): return b.run()\n",
        "pass\ndef f(b): return b.run()\n",
    ] {
        for (before, after) in [(other, shadowed), (shadowed, other)] {
            check_sibling_edit(
                &PythonExtractor,
                "example.py",
                before,
                after,
                ParsedExtractionResetReason::ModuleBindingsChanged,
            );
        }
    }
}

#[cfg(feature = "lang-dockerfile")]
#[test]
fn dockerfile_edit_keeps_the_stage_owner() {
    check_sibling_edit(
        &tracedecay_code_extraction::DockerfileExtractor,
        "example.dockerfile",
        "FROM alpine AS build\nENV X=1\n",
        "FROM alpine AS build\nENV X=2\n",
        ParsedExtractionResetReason::ChangedRootIdentity,
    );
}

#[cfg(feature = "lang-quint")]
#[test]
fn quint_edit_keeps_the_module_owner() {
    check_sibling_edit(
        &tracedecay_code_extraction::QuintExtractor,
        "example.qnt",
        "module M { val x = 1 }\n",
        "module M { val y = 1 }\n",
        ParsedExtractionResetReason::ChangedRootIdentity,
    );
}

#[cfg(feature = "lang-qbasic")]
#[test]
fn qbasic_edit_keeps_the_preceding_comment() {
    check_sibling_edit(
        &tracedecay_code_extraction::QBasicExtractor,
        "example.qb",
        "' Maximum\nCONST MAX = 1\n",
        "' Maximum\nCONST MAX = 2\n",
        ParsedExtractionResetReason::ChangedRootIdentity,
    );
}

#[test]
fn local_python_imports_do_not_hide_calls_in_sibling_functions() {
    let source = "def helper(): import dep as p\nclass C: import pkg as q\ndef f(p, q): return p.run(), q.get()\n";
    let full = PythonExtractor.extract_artifact("example.py", source);
    assert_eq!(full.imports.len(), 2);
    let tree = ts_provider::parse_extractor_source("python", "Python", source).unwrap();
    let function = tree.root_node().named_child(2).unwrap();
    let range = ParseChangedRange {
        start_byte: function.start_byte(),
        end_byte: function.end_byte(),
        start_position: function.start_position().into(),
        end_position: function.end_position().into(),
    };
    let delta = PythonExtractor.extract_parsed_artifact_prepared(
        "example.py",
        source,
        source,
        &tree,
        ParsedExtractionScope::ChangedRegions(&[range]),
    );
    assert!(delta.artifact.imports.is_empty());
    for result in [&full.result, &delta.artifact.result] {
        assert!(result.errors.is_empty());
        let owner = result.nodes.iter().find(|n| n.name == "f").unwrap();
        let calls = result
            .unresolved_refs
            .iter()
            .filter(|r| r.from_node_id == owner.id)
            .map(|r| r.reference_name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(calls, ["p.run", "q.get"]);
    }
}

#[cfg(feature = "lang-gwbasic")]
#[test]
fn basic_return_controls_call_ownership_across_lines() {
    let before = "10 LET N=1\n20 REM Test\n30 GOSUB 110\n40 RETURN\n";
    let after = "10 LET N=1\n20 REM Test\n30 GOSUB 110\n40 PRINT N\n";
    for (a, b) in [(before, after), (after, before)] {
        check_sibling_edit(
            &tracedecay_code_extraction::GwBasicExtractor,
            "main.gw",
            a,
            b,
            ParsedExtractionResetReason::ChangedRootIdentity,
        );
    }
}

#[cfg(feature = "lang-protobuf")]
#[test]
fn protobuf_package_edits_requalify_all_schema_facts() {
    check_sibling_edit(
        &tracedecay_code_extraction::ProtoExtractor,
        "api.proto",
        "syntax = \"proto3\";\npackage old;\nmessage Outer { message Inner { string name = 1; } }\n",
        "syntax = \"proto3\";\npackage new;\nmessage Outer { message Inner { string name = 1; } }\n",
        ParsedExtractionResetReason::ChangedRootIdentity,
    );
}

#[cfg(feature = "lang-protobuf")]
#[test]
fn stale_protobuf_identifier_cannot_publish_complete_schema_evidence() {
    let before = "syntax = \"proto3\"; message A {}/*12345é*/";
    let after = "syntax = \"proto3\"; /*12345é*/message B {}";
    let tree = ts_provider::parse_extractor_source("protobuf", "Protobuf", before).unwrap();
    assert_eq!(before.len(), after.len());
    let parsed = tracedecay_code_extraction::ProtoExtractor.extract_parsed_artifact_prepared(
        "api.proto",
        after,
        after,
        &tree,
        ParsedExtractionScope::FullDocument,
    );
    assert!(parsed.artifact.schema_evidence.is_none());
    assert!(parsed.artifact.result.nodes.is_empty());
    assert_eq!(parsed.artifact.result.errors.len(), 1);
}

#[cfg(feature = "lang-sql")]
#[test]
fn sql_edit_keeps_statement_order_across_siblings() {
    check_sibling_edit(
        &tracedecay_code_extraction::SqlExtractor,
        "migration.sql",
        "SELECT 1;\nCREATE TABLE people (id INT);\nDROP TABLE people;\n",
        "CREATE TABLE pets (id INT);\nCREATE TABLE people (id INT);\nDROP TABLE people;\n",
        ParsedExtractionResetReason::ChangedRootIdentity,
    );
}

#[test]
fn go_edits_rebind_packages_and_restore_direct_receivers() {
    for (before, after) in [
        (
            "package x\nimport b \"\"\nfunc F(b T) { b.Run() }\n",
            "package x\nimport a \"\"\nfunc F(b T) { b.Run() }\n",
        ),
        (
            "package x\n// Old\ntype T struct{}\n",
            "package x\n// New\ntype T struct{}\n",
        ),
        (
            "package x\nimport b \"dep\"\nfunc F(b T) { b.Run() }\n",
            "package x\nimport a \"dep\"\nfunc F(b T) { b.Run() }\n",
        ),
        (
            "package x\ntype T struct{}\nfunc (t T) F() { f() }\n",
            "package x\ntype T struct{}\nfunc (t T) F() { g() }\n",
        ),
        (
            "package x\ntype T struct{}\nfunc (t T) F() {}\n",
            "package x\ntype T struct{ a int }\nfunc (t T) F() {}\n",
        ),
    ] {
        check_sibling_edit(
            &GoExtractor,
            "example.go",
            before,
            after,
            ParsedExtractionResetReason::ModuleBindingsChanged,
        );
    }
}

#[cfg(feature = "lang-markdown")]
#[test]
fn markdown_retains_reference_order_and_rebinds_an_edited_definition() {
    let extractor = tracedecay_code_extraction::MarkdownExtractor;
    let source = "[ref][r]\n\n[direct](b.rs)\n\n[r]: a.rs\n";
    let mut id = identity("commit-a", "tree-a", RepositoryDirtyStateV1::Clean);
    if let ParseDocumentIdentity::Repository { logical_path, .. } = &mut id {
        *logical_path = "doc.md".to_owned();
    }
    let (mut document, open) =
        RetainedParseDocument::open(id.clone(), "markdown", source, ParseLimits::default())
            .unwrap();
    let initial = document
        .extract_canonical_artifact(&extractor, &open, None)
        .unwrap();
    assert!(initial.artifact.result.errors.is_empty());
    assert_eq!(
        initial
            .artifact
            .result
            .edges
            .iter()
            .map(|e| e.line)
            .collect::<Vec<_>>(),
        [Some(0), Some(2)]
    );
    let noop = document.reparse(id.clone(), source).unwrap();
    assert_eq!(noop.reuse, ParseReuse::Noop);
    let same = document
        .extract_canonical_artifact(&extractor, &noop, Some(&initial.artifact))
        .unwrap();
    assert_eq!(initial.artifact.result.edges, same.artifact.result.edges);
    let edit = document
        .reparse(id, source.replace("a.rs", "c.rs"))
        .unwrap();
    assert_eq!(edit.reuse, ParseReuse::Incremental);
    let updated = document
        .extract_canonical_artifact(&extractor, &edit, Some(&same.artifact))
        .unwrap();
    assert!(updated.artifact.result.errors.is_empty());
    assert_eq!(
        updated.artifact.result.edges[0].target,
        tracedecay_domain::generate_node_id("c.rs", &NodeKind::File, "c.rs", 0)
    );
    assert_eq!(
        updated.artifact.result.edges[1],
        initial.artifact.result.edges[1]
    );
}
