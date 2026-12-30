use std::sync::atomic::{AtomicUsize, Ordering};

use tracedecay_code_index::chunks::content_digest;
use tracedecay_code_index::extract::ParseOutcomeV1;
use tracedecay_code_index::intake::IntakeRejectionV1;
use tracedecay_code_index::production::{
    CodeIndexBuildRequestV1, CodeIndexExecutionControlV1, CodeIndexInputErrorV1,
    CodeIndexInterruptionV1, CodeIndexProductionConfigV1, CodeIndexProductionErrorV1,
    CodeIndexProductionOwnerV1,
};
use tracedecay_domain::{EdgeAuthorityV1, RelationEdgeKindV1, SymbolOccurrenceId};

use crate::support::{RUST_SOURCE, id, request};

mod parallel_equivalence;

pub(super) struct ActiveControl;

impl CodeIndexExecutionControlV1 for ActiveControl {
    fn is_cancelled(&self) -> bool {
        false
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

struct CancelledControl;

impl CodeIndexExecutionControlV1 for CancelledControl {
    fn is_cancelled(&self) -> bool {
        true
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

struct ExpiredControl;

impl CodeIndexExecutionControlV1 for ExpiredControl {
    fn is_cancelled(&self) -> bool {
        false
    }

    fn is_deadline_exceeded(&self) -> bool {
        true
    }
}

pub(super) fn config() -> CodeIndexProductionConfigV1 {
    CodeIndexProductionConfigV1 {
        project_id: id("project.production"),
        repository: id("repository.production"),
        chunker_revision: id("chunker.v2"),
    }
}

pub(super) fn applying_owner() -> CodeIndexProductionOwnerV1 {
    CodeIndexProductionOwnerV1::new(config()).expect("production owner")
}

#[test]
fn cross_file_edges_require_path_binding_evidence() {
    let sources = [
        (
            "file.binding.feedback-consumer",
            "crates/consumer/src/lib.rs",
            "rust",
            "use tracedecay_contracts::feedback::{CanonicalAffectedTestsProjectionV1, CanonicalFeedbackImpactProjectionV1};\npub fn project(tests: CanonicalAffectedTestsProjectionV1, impact: CanonicalFeedbackImpactProjectionV1) { let _ = (tests, impact); }\n",
        ),
        (
            "file.binding.other-read",
            "crates/other/src/read.rs",
            "rust",
            "pub struct CanonicalAffectedTestsProjectionV1;\n",
        ),
        (
            "file.binding.feedback-mod",
            "crates/tracedecay-contracts/src/feedback/mod.rs",
            "rust",
            "mod read;\npub use read::{CanonicalAffectedTestsProjectionV1, CanonicalFeedbackImpactProjectionV1};\n",
        ),
        (
            "file.binding.feedback-read",
            "crates/tracedecay-contracts/src/feedback/read.rs",
            "rust",
            "pub struct CanonicalAffectedTestsProjectionV1;\npub struct CanonicalFeedbackImpactProjectionV1;\n",
        ),
        (
            "file.binding.contracts-lib",
            "crates/tracedecay-contracts/src/lib.rs",
            "rust",
            "pub mod feedback;\n",
        ),
        (
            "file.binding.model",
            "dashboard/model.tsx",
            "typescript",
            "import { imported } from './target.js';\nexport function str(value: unknown): string { return String(value); }\nexport function local(): string { imported(); return str('x'); }\nexport function shadowed(imported: () => void): void { imported(); }\nexport function locallyShadowed(): void { const imported = () => {}; imported(); }\nexport function arrowShadowed(): void { const run = imported => imported(); run(() => {}); }\nexport function varShadowed(): void { if (true) { var imported = () => {}; } imported(); }\nexport function nestedCapture(): () => void { const imported = () => {}; function inner(): void { imported(); } return inner; }\n",
        ),
        (
            "file.binding.ts-target",
            "dashboard/target.ts",
            "typescript",
            "export function imported() {}\n",
        ),
        (
            "file.binding.caller",
            "src/caller.rs",
            "rust",
            "use crate::target::helper;\npub fn caller(value: &str) { let _ = value; helper(); let _ = crate::target::real(); }\npub fn shadowed(helper: fn()) { helper(); }\npub fn locally_shadowed() { let helper: fn() = || {}; helper(); }\n",
        ),
        (
            "file.binding.target",
            "src/target.rs",
            "rust",
            "pub fn helper() {}\npub fn real() {}\n",
        ),
    ];
    let generation = applying_owner()
        .build(request(&sources), None, &ActiveControl)
        .expect("generation publishes");

    let occurrence = |qualified_name: &str| {
        generation
            .symbols()
            .symbols
            .iter()
            .find(|symbol| symbol.qualified_name == qualified_name)
            .unwrap_or_else(|| panic!("missing {qualified_name}"))
            .occurrence
            .clone()
    };
    let caller = occurrence("src/caller.rs::caller");
    let helper = occurrence("src/target.rs::helper");
    let real = occurrence("src/target.rs::real");
    let imported = occurrence("dashboard/target.ts::imported");
    let str_helper = occurrence("dashboard/model.tsx::str");
    let local = occurrence("dashboard/model.tsx::local");
    let ts_shadowed = occurrence("dashboard/model.tsx::shadowed");
    let ts_locally_shadowed = occurrence("dashboard/model.tsx::locallyShadowed");
    let ts_arrow_shadowed = occurrence("dashboard/model.tsx::arrowShadowed");
    let ts_var_shadowed = occurrence("dashboard/model.tsx::varShadowed");
    let rust_shadowed = occurrence("src/caller.rs::shadowed");
    let rust_locally_shadowed = occurrence("src/caller.rs::locally_shadowed");
    let affected_tests = occurrence(
        "crates/tracedecay-contracts/src/feedback/read.rs::CanonicalAffectedTestsProjectionV1",
    );
    let feedback_impact = occurrence(
        "crates/tracedecay-contracts/src/feedback/read.rs::CanonicalFeedbackImpactProjectionV1",
    );
    let incoming = |target: &SymbolOccurrenceId| {
        generation
            .edges()
            .iter()
            .filter(|edge| &edge.to_occurrence == target)
            .count()
    };
    let incoming_sites = |target: &SymbolOccurrenceId| {
        let mut sites = generation
            .edges()
            .iter()
            .filter(|edge| &edge.to_occurrence == target)
            .map(|edge| (edge.from_occurrence.clone(), edge.kind))
            .collect::<Vec<_>>();
        sites.sort();
        sites
    };
    let mut reexport_and_type_sites = vec![
        (
            occurrence("crates/tracedecay-contracts/src/feedback/mod.rs::read"),
            RelationEdgeKindV1::Uses,
        ),
        (
            occurrence("crates/consumer/src/lib.rs::project"),
            RelationEdgeKindV1::TypeOf,
        ),
    ];
    reexport_and_type_sites.sort();

    assert_eq!(incoming(&str_helper), 1, "only the same-file call is real");
    assert_eq!(
        incoming(&helper),
        1,
        "the explicit Rust import remains bound"
    );
    assert_eq!(incoming(&real), 1, "the qualified Rust path remains bound");
    assert_eq!(
        incoming_sites(&affected_tests),
        reexport_and_type_sites,
        "the grouped re-export and dependent parameter type retain their exact owners",
    );
    assert_eq!(
        incoming_sites(&feedback_impact),
        reexport_and_type_sites,
        "both grouped bindings preserve the same import and type evidence",
    );
    assert_eq!(
        incoming(&occurrence(
            "crates/other/src/read.rs::CanonicalAffectedTestsProjectionV1"
        )),
        0,
        "a same-named struct off the re-export path stays unbound",
    );
    assert_eq!(
        incoming(&imported),
        1,
        "only the unshadowed imported call remains bound"
    );
    assert!(generation.edges().iter().any(|edge| {
        edge.from_occurrence == local
            && edge.to_occurrence == str_helper
            && edge.kind == RelationEdgeKindV1::Calls
            && edge.authority == EdgeAuthorityV1::SyntaxExact
    }));
    assert!(generation.edges().iter().any(|edge| {
        edge.from_occurrence == caller
            && edge.to_occurrence == helper
            && edge.kind == RelationEdgeKindV1::Calls
            && edge.authority == EdgeAuthorityV1::NameResolved
    }));
    assert!(generation.edges().iter().any(|edge| {
        edge.from_occurrence == caller
            && edge.to_occurrence == real
            && edge.kind == RelationEdgeKindV1::Calls
            && edge.authority == EdgeAuthorityV1::NameResolved
    }));
    assert!(generation.edges().iter().any(|edge| {
        edge.from_occurrence == local
            && edge.to_occurrence == imported
            && edge.kind == RelationEdgeKindV1::Calls
            && edge.authority == EdgeAuthorityV1::NameResolved
    }));
    assert!(
        !generation
            .edges()
            .iter()
            .any(|edge| { edge.from_occurrence == ts_shadowed && edge.to_occurrence == imported })
    );
    assert!(
        !generation
            .edges()
            .iter()
            .any(|edge| { edge.from_occurrence == rust_shadowed && edge.to_occurrence == helper })
    );
    assert!(!generation.edges().iter().any(|edge| {
        edge.from_occurrence == ts_locally_shadowed && edge.to_occurrence == imported
    }));
    assert!(!generation.edges().iter().any(|edge| {
        edge.from_occurrence == ts_arrow_shadowed && edge.to_occurrence == imported
    }));
    assert!(
        !generation.edges().iter().any(|edge| {
            edge.from_occurrence == ts_var_shadowed && edge.to_occurrence == imported
        })
    );
    assert!(!generation.edges().iter().any(|edge| {
        edge.from_occurrence == rust_locally_shadowed && edge.to_occurrence == helper
    }));
}

fn library(occurrence: &str, source: &str) -> CodeIndexBuildRequestV1 {
    request(&[(occurrence, "src/lib.rs", "rust", source)])
}

#[test]
fn an_unchanged_successor_shares_its_symbols_and_survives_interruption() {
    let owner = applying_owner();
    let first = owner
        .build(library("file.carry.1", RUST_SOURCE), None, &ActiveControl)
        .unwrap();
    let mut next = library("file.carry.1", RUST_SOURCE);
    next.captured_files.clear();
    for (control, reason) in [
        (
            &CancelledControl as &dyn CodeIndexExecutionControlV1,
            CodeIndexInterruptionV1::Cancelled,
        ),
        (&ExpiredControl, CodeIndexInterruptionV1::DeadlineExceeded),
    ] {
        assert!(matches!(
            owner.build(next.clone(), Some(&first), control),
            Err(CodeIndexProductionErrorV1::Interrupted(actual)) if actual == reason
        ));
    }
    let second = owner.build(next, Some(&first), &ActiveControl).unwrap();
    assert!(!first.symbols().symbols.is_empty());
    assert_eq!(first.symbols(), second.symbols());
    for (before, after) in first
        .symbols()
        .symbols
        .iter()
        .zip(second.symbols().symbols.iter())
    {
        assert!(std::ptr::eq(&**before, &**after));
    }
}

/// A stop part way through a long file publishes nothing, and the same owner
/// can build that file afterwards.
#[test]
fn a_build_stopped_inside_a_file_publishes_nothing_and_can_retry() {
    struct StopAt {
        polls: AtomicUsize,
        limit: usize,
        deadline: bool,
    }
    impl StopAt {
        fn reached(&self) -> bool {
            self.polls.fetch_add(1, Ordering::Relaxed) >= self.limit
        }
    }
    impl CodeIndexExecutionControlV1 for StopAt {
        fn is_cancelled(&self) -> bool {
            !self.deadline && self.reached()
        }
        fn is_deadline_exceeded(&self) -> bool {
            self.deadline && self.reached()
        }
    }
    let source = (0..2_000)
        .map(|n| format!("fn item_{n}() -> u64 {{ {n} }}\n"))
        .collect::<String>();
    let owner = applying_owner();
    let request = library("file.interrupted", &source);
    let memory = request.resident_memory.clone();
    for (deadline, expected) in [
        (false, CodeIndexInterruptionV1::Cancelled),
        (true, CodeIndexInterruptionV1::DeadlineExceeded),
    ] {
        let control = |limit| StopAt {
            polls: AtomicUsize::new(0),
            limit,
            deadline,
        };
        let full = control(usize::MAX);
        let whole = owner
            .build(request.clone(), None, &full)
            .expect("whole build");
        let polls = full.polls.load(Ordering::Relaxed);
        assert!(polls > 20, "a long file asked only {polls} times");
        for limit in [polls / 4, polls / 2, polls - 1] {
            assert!(
                matches!(
                    owner.build(request.clone(), None, &control(limit)),
                    Err(CodeIndexProductionErrorV1::Interrupted(actual)) if actual == expected
                ),
                "stop at {limit} of {polls}"
            );
            assert_eq!(memory.snapshot().used_bytes, 0);
        }
        let retried = owner
            .build(request.clone(), None, &ActiveControl)
            .expect("retry");
        assert_eq!(retried.symbols(), whole.symbols());
        assert_eq!(retried.symbols().symbols.len(), 2_000);
    }
}

#[test]
fn a_syntax_error_publishes_partial_coverage() {
    let generation = applying_owner()
        .build(
            library("file.partial", "fn broken(\n"),
            None,
            &ActiveControl,
        )
        .expect("partial generation publishes");
    let coverage = generation.analysis_coverage().collect::<Vec<_>>();
    assert_eq!(coverage.len(), 1);
    assert_eq!(coverage[0].0, "src/lib.rs");
    assert!(matches!(
        coverage[0].1.parse_outcome,
        ParseOutcomeV1::Partial { .. }
    ));
}

/// Each capture must belong to one present file and hold its declared bytes.
#[test]
fn captures_that_do_not_match_the_snapshot_are_refused() {
    let owner = applying_owner();
    let refuse = |request| match owner.build(request, None, &ActiveControl) {
        Err(error) => error,
        Ok(_) => panic!("a mismatched capture was indexed"),
    };
    let request = library("file.capture", RUST_SOURCE);

    let mut missing = request.clone();
    missing.captured_files.clear();
    let mut repeated = request.clone();
    repeated
        .captured_files
        .push(request.captured_files[0].clone());
    let mut foreign = request.clone();
    foreign.captured_files[0].file_occurrence_id = id("file.other");
    let mut altered = request;
    altered.captured_files[0].source_bytes = b"pub fn forged() {}\n"[..].into();
    for (request, expected) in [
        (missing, CodeIndexInputErrorV1::MissingCapturedFile),
        (repeated, CodeIndexInputErrorV1::DuplicateCapturedFile),
        (foreign, CodeIndexInputErrorV1::UnexpectedCapturedFile),
        (altered, CodeIndexInputErrorV1::ContentDigestMismatch),
    ] {
        assert!(matches!(
            refuse(request),
            CodeIndexProductionErrorV1::Input(actual) if actual == expected
        ));
    }

    let mut binary = library("file.capture", "");
    let bytes = b"fn \xff";
    binary.snapshot.files[0].content_digest = content_digest(bytes);
    binary.captured_files[0].source_bytes = bytes[..].into();
    assert!(matches!(
        refuse(binary),
        CodeIndexProductionErrorV1::Intake(IntakeRejectionV1::InvalidSnapshot)
    ));
}

#[test]
fn cross_file_resolution_is_width_invariant() {
    parallel_equivalence::assert_cross_file_resolution_is_width_invariant();
}

#[test]
fn empty_python_suites_do_not_refuse_the_generation() {
    const PYTHON_SOURCE: &str = "\
def pending():
    # leftover from a generator

def publish(value):
    parsed = parse(value)
    return validate(parsed)
";
    let generation = applying_owner()
        .build(
            request(&[(
                "file.empty-span.python",
                "src/hooks.py",
                "python",
                PYTHON_SOURCE,
            )]),
            None,
            &ActiveControl,
        )
        .expect("one empty Python suite must not refuse the generation");

    let names = generation
        .symbols()
        .symbols
        .iter()
        .map(|symbol| symbol.qualified_name.as_str())
        .collect::<Vec<_>>();
    assert!(
        names.iter().any(|name| name.ends_with("::pending")),
        "the stub remains a symbol: {names:?}"
    );
    assert!(
        names.iter().any(|name| name.ends_with("::publish")),
        "the neighboring function remains a symbol: {names:?}"
    );
}

#[test]
fn a_500_file_generation_stays_within_the_resident_budget() {
    const RESIDENT_BUDGET_BYTES: u64 = 13_500_000;

    let files = (0..500)
        .map(|ordinal| {
            let source = format!(
                "pub fn transform_{ordinal}(input: &str, limit: usize) -> usize {{\n    let trimmed = input.trim();\n    let mut total = 0;\n    for (index, part) in trimmed.split(',').enumerate() {{\n        if index >= limit {{ break; }}\n        total += part.len() * {ordinal};\n    }}\n    total\n}}\n\npub fn describe_{ordinal}(value: u64) -> String {{\n    let doubled = value * 2;\n    let label = format!(\"{{doubled}}-{ordinal}\");\n    label.to_uppercase()\n}}\n"
            );
            (
                format!("file.resident.{ordinal:03}"),
                format!("src/module_{ordinal:03}.rs"),
                source,
            )
        })
        .collect::<Vec<_>>();
    let rows = files
        .iter()
        .map(|(occurrence, path, source)| (&**occurrence, &**path, "rust", &**source))
        .collect::<Vec<_>>();
    let generation = applying_owner()
        .build(request(&rows), None, &ActiveControl)
        .expect("generation publishes");

    assert_eq!(generation.symbols().symbols.len(), 1_000);
    let retained = generation.retained_bytes();
    assert!(
        retained <= RESIDENT_BUDGET_BYTES,
        "a 500-file generation retains {retained} bytes, over its {RESIDENT_BUDGET_BYTES}-byte budget"
    );
}
