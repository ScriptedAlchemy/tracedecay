//! The complexity walk is bounded by the nodes it actually visits and reports
//! a typed incomplete state when the bound stops it, instead of publishing the
//! counters of a partial walk as exact metrics.

use tracedecay_domain::{ComplexityAnalysisV1, Node, NodeKind};
use tree_sitter::{Parser, Tree};

use super::{TRAVERSAL_BUDGET, walk_items};
use crate::parsed_extraction::ParsedExtractionScope;
use crate::{LanguageExtractor, RustExtractor, ts_provider};

// The production parser cuts deep trees before the walker sees them.
fn parse_rust(source: &str) -> Tree {
    let mut parser = Parser::new();
    parser
        .set_language(&ts_provider::try_language("rust").expect("bundled Rust grammar"))
        .expect("configure Rust parser");
    parser.parse(source, None).expect("parse Rust source")
}

fn extract_body(source: &str, tree: &Tree, budget: u64) -> Node {
    let (artifact, _, _) = walk_items(
        "body.rs",
        source,
        tree,
        ParsedExtractionScope::FullDocument,
        46,
        budget,
    );
    let result = artifact.result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    result
        .nodes
        .into_iter()
        .find(|node| node.kind == NodeKind::Function)
        .expect("function node")
}

fn body_with_statements(statements: usize) -> String {
    let mut source = String::from("fn body(mut x: u64) -> u64 {\n");
    for _ in 0..statements {
        source.push_str("    x += 1;\n");
    }
    source.push_str("    if x > 3 { return x; }\n    x\n}\n");
    source
}

#[test]
fn zero_budget_leaves_unmeasured_nodes_complete() {
    let source = "fn check() { return; }";
    let tree = parse_rust(source);
    let (artifact, _, _) = walk_items(
        "body.rs",
        source,
        &tree,
        ParsedExtractionScope::FullDocument,
        46,
        0,
    );
    let result = artifact.result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let [file, function] = result.nodes.as_slice() else {
        panic!("expected a file and a function");
    };
    assert_eq!(file.kind, NodeKind::File);
    assert_eq!(file.complexity_analysis, ComplexityAnalysisV1::Complete);
    assert_eq!(function.kind, NodeKind::Function);
    assert_eq!(
        function.complexity_analysis,
        ComplexityAnalysisV1::TraversalBudgetExhausted
    );
    assert_eq!((function.max_nesting, function.returns), (0, 0));
}

#[test]
fn visiting_exactly_the_last_descendant_completes_the_walk() {
    let source = body_with_statements(8);
    let tree = parse_rust(&source);
    let function = tree.root_node().named_child(0).expect("function");
    assert_eq!(function.kind(), "function_item");
    // Tree-sitter includes the function itself. The body walk starts at its first child.
    let nodes = function.descendant_count() as u64 - 1;
    for budget in [nodes, nodes + 1] {
        let node = extract_body(&source, &tree, budget);
        assert_eq!(node.complexity_analysis, ComplexityAnalysisV1::Complete);
        assert_eq!((node.branches, node.returns, node.max_nesting), (1, 1, 2));
    }
    let short = extract_body(&source, &tree, nodes - 1);
    assert_eq!(
        short.complexity_analysis,
        ComplexityAnalysisV1::TraversalBudgetExhausted
    );
    assert_eq!(
        (short.branches, short.returns, short.max_nesting),
        (1, 1, 2)
    );
}

#[test]
fn high_fanout_body_stops_before_the_trailing_branch() {
    let source = body_with_statements(5_000);
    let tree = parse_rust(&source);
    let node = extract_body(&source, &tree, 64);
    assert_eq!(
        node.complexity_analysis,
        ComplexityAnalysisV1::TraversalBudgetExhausted
    );
    assert_eq!((node.branches, node.returns, node.max_nesting), (0, 0, 1));
}

#[test]
fn deep_nesting_is_measured_rather_than_asserted_against() {
    let depth = 600;
    let mut source = String::from("fn deep() {\n");
    for _ in 0..depth {
        source.push('{');
    }
    source.push_str("let _x = 1;");
    for _ in 0..depth {
        source.push('}');
    }
    source.push_str("\n}\n");
    let tree = parse_rust(&source);
    let metrics = extract_body(&source, &tree, TRAVERSAL_BUDGET);
    assert_eq!(metrics.complexity_analysis, ComplexityAnalysisV1::Complete);
    assert_eq!(metrics.max_nesting, depth + 1);
}

/// The production budget reaches the extracted node: a body larger than the
/// budget yields an incomplete node, while ordinary bodies stay complete.
#[test]
fn extracted_nodes_carry_the_analysis_state() {
    let statements = TRAVERSAL_BUDGET as usize / 4;
    let over_budget = body_with_statements(statements);
    let result = RustExtractor
        .extract_artifact("huge.rs", &over_budget)
        .result;
    let body = result
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::Function && node.name == "body")
        .expect("function node");
    assert_eq!(
        body.complexity_analysis,
        ComplexityAnalysisV1::TraversalBudgetExhausted
    );

    let small = RustExtractor
        .extract_artifact("small.rs", &body_with_statements(3))
        .result;
    let body = small
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::Function && node.name == "body")
        .expect("function node");
    assert_eq!(body.complexity_analysis, ComplexityAnalysisV1::Complete);
    assert_eq!((body.branches, body.returns), (1, 1));
}

#[cfg(feature = "medium-grammars")]
#[test]
fn refused_type_expansion_discards_prior_graph_and_evidence() {
    let source = r#"package demo
import "fmt"
type Record struct { Value int }
func before() { fmt.Println(1) }
type Writer interface { Write(x, y int) }
"#;
    let tree = ts_provider::parse_extractor_source("go", "Go", source).unwrap();
    assert!(!tree.root_node().has_error());
    let extract = |budget| {
        walk_items(
            "example.go",
            source,
            &tree,
            ParsedExtractionScope::FullDocument,
            45,
            budget,
        )
        .0
    };
    let complete = extract(TRAVERSAL_BUDGET);
    assert!(
        complete.result.errors.is_empty(),
        "{:?}",
        complete.result.errors
    );
    assert!(!complete.imports.is_empty());
    assert!(!complete.go_method_sets.is_empty());
    assert!(!complete.result.unresolved_refs.is_empty());
    assert!(!complete.result.edges.is_empty());

    let refused = extract(0);
    assert_eq!(
        refused.result.errors,
        [super::ItemError::GoTypeLimit.to_string()]
    );
    assert!(refused.result.nodes.is_empty());
    assert!(refused.result.edges.is_empty());
    assert!(refused.result.unresolved_refs.is_empty());
    assert!(refused.imports.is_empty());
    assert!(refused.go_method_sets.is_empty());
}
