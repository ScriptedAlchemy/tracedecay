//! Which symbols a generation confirms as tests.

use std::fmt::Write;
use std::sync::Arc;

use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;

use crate::production_orchestration::{ActiveControl, applying_owner};
use crate::support::{RUST_SOURCE, request};

fn index(path: &str, source: &str) -> CodeIndexPublishedGenerationV1 {
    applying_owner()
        .build(
            request(&[("file.tests", path, "rust", source)]),
            None,
            &ActiveControl,
        )
        .expect("test generation publishes")
}

/// The qualified names of the selected roots, sorted.
fn roots(generation: &CodeIndexPublishedGenerationV1) -> Vec<String> {
    let bits = generation
        .prepare_test_attribution(&ActiveControl)
        .expect("test roots")
        .root_words();
    let symbols = &generation.symbols().symbols;
    assert_eq!(bits.len(), symbols.len().div_ceil(64).max(1));
    let mut names = symbols
        .iter()
        .enumerate()
        .filter(|(row, _)| bits[row / 64] >> (row % 64) & 1 == 1)
        .map(|(_, symbol)| symbol.qualified_name.clone())
        .collect::<Vec<_>>();
    names.sort();
    names
}

#[test]
fn every_callable_in_a_test_file_is_a_test() {
    let generation = index("tests/production.rs", RUST_SOURCE);
    assert_eq!(
        roots(&generation),
        [
            "tests/production.rs::Holder::get",
            "tests/production.rs::alpha"
        ]
    );
    assert_eq!(roots(&index("src/production.rs", RUST_SOURCE)), [""; 0]);
}

#[test]
fn inline_tests_are_roots_and_their_helpers_are_not() {
    let generation = index(
        "src/lib.rs",
        r#"pub fn feedback_entry(input: u32) -> u32 {
    feedback_public_replay_missing_symbol(input)
}

#[cfg(test)]
mod tests {
    fn support_helper() {
        super::feedback_entry(0);
    }

    #[test]
    fn feedback_entry_test() {
        assert_eq!(super::feedback_entry(1), 1);
    }
}

#[test]
fn root_feedback_entry_test() {
    assert_eq!(feedback_entry(2), 2);
}
"#,
    );
    assert_eq!(
        roots(&generation),
        [
            "src/lib.rs::root_feedback_entry_test",
            "src/lib.rs::tests::feedback_entry_test",
        ]
    );
}

/// Many tests share one cycle, one test calls itself, and one calls nothing.
#[test]
fn cyclic_and_isolated_tests_are_selected_once_and_shared() {
    let mut source = String::new();
    for node in 0..32 {
        writeln!(
            source,
            "fn node_{node}() {{ node_{}(); node_{}(); node_{}(); }}",
            (node + 1) % 32,
            (node + 2) % 32,
            (node + 3) % 32,
        )
        .unwrap();
    }
    for test in 0..64 {
        writeln!(source, "#[test] fn shared_{test}() {{ node_0(); }}").unwrap();
    }
    source.push_str("#[test] fn self_cycle() { self_cycle(); }\n#[test] fn isolated() {}\n");
    let generation = index("src/lib.rs", &source);
    assert_eq!(generation.test_provider_state(), "indexing");

    let mut expected = (0..64)
        .map(|test| format!("src/lib.rs::shared_{test}"))
        .chain(["self_cycle", "isolated"].map(|name| format!("src/lib.rs::{name}")))
        .collect::<Vec<_>>();
    expected.sort();
    assert_eq!(roots(&generation), expected);
    let read = || {
        generation
            .prepare_test_attribution(&ActiveControl)
            .unwrap()
            .root_words()
    };
    assert!(Arc::ptr_eq(&read(), &read()));
}

/// The state is complete only when no source and no relation is missing.
#[test]
fn missing_evidence_makes_the_roots_partial() {
    let state = |source: &str| {
        let generation = index("src/lib.rs", source);
        assert_eq!(generation.test_provider_state(), "indexing");
        roots(&generation);
        (
            generation.edge_abstentions().is_empty(),
            generation.test_provider_state(),
        )
    };
    assert_eq!(
        state("// nothing\n"),
        (true, "supported_completed_complete")
    );
    // The file itself has no symbol, so what it contains is not an edge.
    assert_eq!(state("#[test]\nfn first() {}\n"), (false, "partial"));
    let (_, unfinished) = state("fn broken(\n");
    assert_eq!(unfinished, "partial");
}
