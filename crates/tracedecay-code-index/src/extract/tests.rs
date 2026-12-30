use std::collections::HashSet;
use std::num::NonZeroU64;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use tracedecay_code_extraction::{CallableArityV1, ExtractedCallableArityV1};
use tracedecay_domain::test_fixtures::id;
use tracedecay_domain::{ContentDigest, Edge, EdgeKind, SnapshotFileDispositionV1};
use tracedecay_process_resources::resident_memory::ProcessResidentMemoryV1;

use super::*;
use crate::languages::{LanguageRegistry, StaticLanguageRegistry};
use crate::production::{
    CodeIndexInterruptionV1, UninterruptibleCodeIndexControlV1, parse_for_indexing,
};

fn ledger(limit: u64) -> Arc<ProcessResidentMemoryV1> {
    Arc::new(ProcessResidentMemoryV1::new(
        NonZeroU64::new(limit).unwrap(),
    ))
}

fn fit_unbounded(artifact: &mut ExtractionArtifactV1) -> bool {
    let ledger = ledger(1 << 30);
    let cut = fit_file_budget(
        artifact,
        &ledger.begin_operation(),
        &UninterruptibleCodeIndexControlV1,
    )
    .unwrap();
    assert_eq!(ledger.snapshot().used_bytes, 0);
    cut
}

fn oversized_artifact() -> ExtractionArtifactV1 {
    let source = (0..6000)
        .map(|i| format!("export function caller{i}() {{ first{i}(); second{i}(); }}\n"))
        .collect::<String>();
    tracedecay_code_extraction::LanguageRegistry::new()
        .extractor_for_file("a.ts")
        .expect("TypeScript")
        .extract_artifact("a.ts", &source)
}

#[test]
fn an_oversized_file_is_admitted_before_its_facts_are_selected() {
    struct StopAfter(AtomicUsize);

    impl CodeIndexExecutionControlV1 for StopAfter {
        fn is_cancelled(&self) -> bool {
            self.0
                .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_sub(1))
                .is_err()
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let mut artifact = oversized_artifact();
    let nodes = artifact.result.nodes.len();
    let calls = artifact.result.unresolved_refs.len();
    let small = ledger(64 * 1024);
    assert!(matches!(
        fit_file_budget(
            &mut artifact,
            &small.begin_operation(),
            &UninterruptibleCodeIndexControlV1,
        ),
        Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(_))
    ));
    assert_eq!(small.snapshot().used_bytes, 0);

    // The first poll precedes Blood. Later ones land in its scans and sorts.
    let ledger = ledger(1 << 30);
    for polls in [0, 1, 2, 9, 20] {
        assert!(matches!(
            fit_file_budget(
                &mut artifact,
                &ledger.begin_operation(),
                &StopAfter(AtomicUsize::new(polls)),
            ),
            Err(CodeIndexProductionErrorV1::Interrupted(
                CodeIndexInterruptionV1::Cancelled
            ))
        ));
        assert_eq!(ledger.snapshot().used_bytes, 0);
        assert_eq!(artifact.result.nodes.len(), nodes);
        assert_eq!(artifact.result.unresolved_refs.len(), calls);
    }
    assert!(fit_unbounded(&mut artifact));
    assert!(artifact.result.unresolved_refs.len() < calls);
}

#[test]
fn a_file_over_its_facts_budget_keeps_a_consistent_prefix() {
    let parsers = tracedecay_code_extraction::LanguageRegistry::new();
    let parser = parsers.extractor_for_file("a.ts").expect("TypeScript");
    let mut artifact = oversized_artifact();
    let whole = artifact.clone();
    assert!(fit_unbounded(&mut artifact));

    let result = &artifact.result;
    let ids = result
        .nodes
        .iter()
        .map(|node| &node.id)
        .collect::<HashSet<_>>();
    assert!(
        result
            .edges
            .iter()
            .all(|edge| { ids.contains(&edge.source) && ids.contains(&edge.target) })
    );
    assert!(
        result
            .unresolved_refs
            .iter()
            .all(|row| ids.contains(&row.from_node_id))
    );
    // Every declaration fits here, so only calls near the end are cut.
    assert_eq!(result.nodes.len(), whole.result.nodes.len());
    let last = result.unresolved_refs.iter().map(|row| row.line).max();
    assert!(last.is_some_and(|line| line > 100 && line < 5999));
    assert!(result.unresolved_refs.len() < whole.result.unresolved_refs.len());

    let mut small = parser.extract_artifact("a.ts", "export function one() { two(); }");
    let before = small.clone();
    assert!(!fit_unbounded(&mut small));
    assert_eq!(small.result.nodes.len(), before.result.nodes.len());
    assert_eq!(
        small.result.unresolved_refs.len(),
        before.result.unresolved_refs.len()
    );
}

#[test]
fn budget_keeps_every_occurrence_of_a_selected_declaration_id() {
    let parsers = tracedecay_code_extraction::LanguageRegistry::new();
    let parser = parsers.extractor_for_file("a.ts").expect("TypeScript");
    let mut artifact = parser.extract_artifact("a.ts", "export function one() { two(); }");
    let first = artifact
        .result
        .nodes
        .iter()
        .find(|n| n.name == "one")
        .unwrap()
        .clone();
    let mut duplicate = first.clone();
    duplicate.start_line = 3;
    let mut oversized = first.clone();
    oversized.id = "oversized".into();
    oversized.start_line = 2;
    oversized.signature = Some("a".repeat(4 * 1024 * 1024));
    artifact.callable_arities = [&first, &oversized]
        .map(|node| ExtractedCallableArityV1 {
            node_id: node.id.clone(),
            arity: CallableArityV1 {
                parameters: 0,
                variadic: false,
            },
        })
        .into();
    artifact.result.nodes = vec![oversized, duplicate, first.clone()];
    artifact.result.edges = vec![Edge {
        source: first.id.clone(),
        target: first.id.clone(),
        kind: EdgeKind::Contains,
        line: None,
    }];

    assert!(fit_unbounded(&mut artifact));
    assert_eq!(artifact.result.nodes.len(), 2);
    assert!(artifact.result.nodes.iter().all(|node| node.id == first.id));
    assert_eq!(artifact.result.edges.len(), 1);
    assert_eq!(artifact.callable_arities.len(), 1);
    assert_eq!(artifact.callable_arities[0].node_id, first.id);
}

fn snapshot_file(path: &str, language: &str) -> CodeSnapshotFileV1 {
    CodeSnapshotFileV1 {
        file_occurrence_id: id("file.fixture"),
        logical_path: path.to_owned(),
        language: Some(id(language)),
        content_digest: ContentDigest::of_bytes(path.as_bytes()),
        disposition: SnapshotFileDispositionV1::Present,
    }
}

fn parse(
    source: &str,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<ExtractedCodeFileV1, CodeIndexProductionErrorV1> {
    let registry = StaticLanguageRegistry::try_new().unwrap();
    parse_for_indexing(
        &TreeSitterExtractor::new(),
        &snapshot_file("src/lib.rs", "rust"),
        source,
        registry.descriptor(&id("rust")).unwrap(),
        &ledger(1 << 30).begin_operation(),
        control,
    )
}

/// The reason text reaches callers with the file's path.
#[test]
fn an_unfinished_parse_states_its_reason_and_extent() {
    let whole = parse("pub fn ok() {}\n", &UninterruptibleCodeIndexControlV1).unwrap();
    assert_eq!(whole.parse_outcome, ParseOutcomeV1::Complete);
    assert_eq!(whole.parsed_len, 15);

    let broken = parse(
        "pub fn ok() {}\npub fn bad( {\n",
        &UninterruptibleCodeIndexControlV1,
    )
    .unwrap();
    let ParseOutcomeV1::Partial { reason } = &broken.parse_outcome else {
        panic!("{:?}", broken.parse_outcome);
    };
    assert!(
        reason
            .starts_with("1 extraction error(s); first: retained parse incomplete: [SyntaxErrors]"),
        "{reason}"
    );

    let padding = " ".repeat(MAX_EXTRACTION_SOURCE_BYTES);
    let source = format!("pub fn ok() {{}}{padding}é");
    let capped = parse(&source, &UninterruptibleCodeIndexControlV1).unwrap();
    assert_eq!(capped.parsed_len, MAX_EXTRACTION_SOURCE_BYTES);
    assert_eq!(
        capped.parse_outcome,
        ParseOutcomeV1::Partial {
            reason: "source byte cap 1048576 reached; remaining bytes unsupported".to_owned()
        }
    );
}

#[test]
fn a_stop_during_a_parse_is_an_interruption_and_not_evidence() {
    unsafe extern "C" {
        fn td_telemetry_now() -> u64;
    }

    /// A job that runs out of time while the parser works. Its control cell is
    /// one millisecond short of the 30 seconds that Blood allows.
    struct Expiring {
        checks: AtomicUsize,
        cell: [u64; 2],
    }

    impl CodeIndexExecutionControlV1 for Expiring {
        fn is_cancelled(&self) -> bool {
            false
        }

        fn is_deadline_exceeded(&self) -> bool {
            self.checks.fetch_add(1, Ordering::Relaxed) >= 1
        }

        fn job(&self) -> usize {
            self.cell.as_ptr() as usize
        }
    }

    let source = "pub fn ok() { call(); }\n".repeat(20_000);
    // SAFETY: the call only reads the clock.
    let started = unsafe { td_telemetry_now() } - 29_999_000_000;
    let job = Expiring {
        checks: AtomicUsize::new(0),
        cell: [0, started],
    };
    assert!(matches!(
        parse(&source, &job),
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::DeadlineExceeded
        ))
    ));
}

#[test]
fn a_parser_must_match_the_descriptor_and_the_declared_language() {
    let registry = StaticLanguageRegistry::try_new().unwrap();
    let extractor = TreeSitterExtractor::new();
    let rust = registry.descriptor(&id("rust")).unwrap();
    assert!(
        extractor
            .resolve_parser(&snapshot_file("src/lib.rs", "rust"), rust)
            .is_ok()
    );
    for (path, language) in [("src/lib.rs", "go"), ("src/lib.go", "rust")] {
        assert!(matches!(
            extractor.resolve_parser(&snapshot_file(path, language), rust),
            Err(ExtractionFailureV1::IncompatibleDescriptor { .. })
        ));
    }
}
