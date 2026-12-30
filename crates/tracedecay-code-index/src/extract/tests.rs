use std::num::NonZeroU64;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use tracedecay_domain::EdgeKind;
use tracedecay_process_resources::resident_memory::ProcessResidentMemoryV1;

use super::*;
use crate::chunks::IndexedFileV1;
use crate::production::{
    CodeIndexExecutionControlV1, CodeIndexInterruptionV1, CodeIndexProductionErrorV1,
    UninterruptibleCodeIndexControlV1,
};
use crate::stored::tests::{StopAfter, index_with};

fn ledger(limit: u64) -> Arc<ProcessResidentMemoryV1> {
    Arc::new(ProcessResidentMemoryV1::new(
        NonZeroU64::new(limit).unwrap(),
    ))
}

fn rust(
    source: &str,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<IndexedFileV1, CodeIndexProductionErrorV1> {
    index_with(&ledger(1 << 30), "src/lib.rs", "rust", source, control)
}

fn typescript(source: &str) -> IndexedFileV1 {
    let control = &UninterruptibleCodeIndexControlV1;
    index_with(&ledger(1 << 30), "a.ts", "typescript", source, control).unwrap()
}

/// Its facts take more than one file may add.
fn oversized() -> String {
    (0..6000)
        .map(|i| format!("export function caller{i}() {{ first{i}(); second{i}(); }}\n"))
        .collect()
}

#[test]
fn an_oversized_file_is_admitted_before_its_facts_are_selected() {
    let source = oversized();
    let index = |limit: u64, control: &dyn CodeIndexExecutionControlV1| {
        let memory = ledger(limit);
        let result = index_with(&memory, "a.ts", "typescript", &source, control);
        assert_eq!(memory.snapshot().used_bytes, 0);
        result
    };
    assert!(matches!(
        index(64 * 1024, &UninterruptibleCodeIndexControlV1),
        Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(_))
    ));

    // The first poll precedes the parse. Later ones land in the selection.
    for polls in [0, 1, 2, 9, 20] {
        assert!(matches!(
            index(1 << 30, &StopAfter(AtomicUsize::new(polls))),
            Err(CodeIndexProductionErrorV1::Interrupted(
                CodeIndexInterruptionV1::Cancelled
            ))
        ));
    }
    let file = index(1 << 30, &UninterruptibleCodeIndexControlV1).unwrap();
    assert!(matches!(file.parse_outcome, ParseOutcomeV1::Partial { .. }));
}

#[test]
fn a_file_over_its_facts_budget_keeps_a_consistent_prefix() {
    let file = typescript(&oversized());
    assert_eq!(
        file.parse_outcome,
        ParseOutcomeV1::Partial {
            reason: "1 extraction error(s); first: extracted facts exceed the per-file budget"
                .to_owned()
        }
    );
    // Every declaration fits here, so only calls near the end are cut.
    let named = |prefix: &str| {
        let rows = file.symbols.iter();
        rows.filter(|row| row.simple_name.starts_with(prefix))
            .count()
    };
    assert_eq!(named("caller"), 6000);
    let last = file
        .unresolved_references
        .iter()
        .filter_map(|row| row.reference_name.strip_prefix("second")?.parse().ok())
        .max();
    assert!(last.is_some_and(|line: u32| line > 100 && line < 5999));
    // A file is no symbol, so the edge that contains each declaration abstains.
    let contained = file.edge_abstentions.iter();
    assert_eq!(
        contained
            .filter(|row| row.kind == EdgeKind::Contains && row.source_node_id.starts_with("file:"))
            .count(),
        6000
    );

    let small = typescript("export function one() { two(); }");
    assert_eq!(small.parse_outcome, ParseOutcomeV1::Complete);
    assert_eq!(small.unresolved_references.len(), 1);
}

/// The reason text reaches callers with the file's path.
#[test]
fn an_unfinished_parse_states_its_reason_and_extent() {
    let control = &UninterruptibleCodeIndexControlV1;
    let whole = rust("pub fn ok() {}\n", control).unwrap();
    assert_eq!(whole.parse_outcome, ParseOutcomeV1::Complete);
    assert!(!whole.truncated);

    let broken = rust("pub fn ok() {}\npub fn bad( {\n", control).unwrap();
    let ParseOutcomeV1::Partial { reason } = &broken.parse_outcome else {
        panic!("{:?}", broken.parse_outcome);
    };
    assert!(
        reason
            .starts_with("1 extraction error(s); first: retained parse incomplete: [SyntaxErrors]"),
        "{reason}"
    );

    let padding = " ".repeat(MAX_EXTRACTION_SOURCE_BYTES);
    let capped = rust(&format!("pub fn ok() {{}}{padding}é"), control).unwrap();
    assert!(capped.truncated);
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
        rust(&source, &job),
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::DeadlineExceeded
        ))
    ));
}
