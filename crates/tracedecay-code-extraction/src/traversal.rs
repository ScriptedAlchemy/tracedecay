use crate::types::{EdgeKind, UnresolvedRef};
use tree_sitter::Node as TsNode;

/// Returns whether `node` has a direct child whose tree-sitter kind exactly
/// matches `kind`.
///
/// This helper is intentionally language-agnostic: callers provide the raw
/// `kind()` string they expect, and the traversal checks direct children in
/// source order without filtering to named nodes.
pub(crate) fn has_direct_child_kind(node: TsNode<'_>, kind: &str) -> bool {
    find_direct_child_by_kind(node, kind).is_some()
}

/// Returns the first direct child whose tree-sitter kind exactly matches
/// `kind`.
///
/// The match is an exact `Node::kind()` string comparison. Both named and
/// anonymous children participate so extractor migrations preserve existing
/// behavior.
pub(crate) fn find_direct_child_by_kind<'tree>(
    node: TsNode<'tree>,
    kind: &str,
) -> Option<TsNode<'tree>> {
    let mut found = None;
    visit_children_while(node, |child| {
        if child.kind() == kind {
            found = Some(child);
            return false;
        }
        true
    });

    found
}

/// Returns the first descendant whose tree-sitter kind exactly matches `kind`.
///
/// Descendants are visited with a pre-order depth-first traversal over all
/// children so callers can replace the duplicated recursive extractor helpers
/// without changing search order.
pub(crate) fn find_descendant_by_kind<'tree>(
    node: TsNode<'tree>,
    kind: &str,
) -> Option<TsNode<'tree>> {
    let mut found = None;
    visit_children_while(node, |child| {
        if child.kind() == kind {
            found = Some(child);
            return false;
        }
        if let Some(descendant) = find_descendant_by_kind(child, kind) {
            found = Some(descendant);
            return false;
        }
        true
    });

    found
}

pub(crate) fn visit_children_while<'tree>(
    node: TsNode<'tree>,
    mut visit: impl FnMut(TsNode<'tree>) -> bool,
) {
    let mut cursor = node.walk();
    if cursor.goto_first_child() {
        loop {
            let child = cursor.node();
            if !visit(child) {
                break;
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }
}

/// Names bound by a call-owner scope.
///
/// The set is deliberately syntax-only: every recursive walk records the
/// identifier leaves inside binding patterns, including destructuring and
/// rest patterns. Language-specific scope discovery decides which nodes are
/// bindings; this type owns only the shared accumulation and filtering.
#[derive(Debug, Default)]
pub(crate) struct ShadowedCallNames {
    names: Vec<String>,
}

impl ShadowedCallNames {
    fn record(&mut self, name: String) {
        self.names.push(name);
    }

    fn contains(&self, name: &str) -> bool {
        self.names.iter().any(|bound| bound == name)
    }

    pub(crate) fn retain_unshadowed_calls(
        &self,
        unresolved_refs: &mut Vec<UnresolvedRef>,
        owner_id: &str,
    ) {
        self.retain_unshadowed_refs(unresolved_refs, owner_id, &[EdgeKind::Calls]);
    }

    /// Rust bindings also shadow function values passed as callbacks.
    pub(crate) fn retain_unshadowed_refs(
        &self,
        unresolved_refs: &mut Vec<UnresolvedRef>,
        owner_id: &str,
        kinds: &[EdgeKind],
    ) {
        unresolved_refs.retain(|reference| {
            reference.from_node_id != owner_id
                || !kinds.contains(&reference.reference_kind)
                || !self.contains(&reference.reference_name)
        });
    }
}

/// Recursively records identifier leaves in a binding pattern.
///
/// This intentionally visits every child, including property names and default
/// expressions. The extractors' established behavior withholds ambiguous
/// calls when a destructuring/default subtree may bind an outer name; the
/// shared recursion preserves that conservative outcome.
pub(crate) fn record_binding_pattern(
    node: TsNode<'_>,
    source: &[u8],
    shadows: &mut ShadowedCallNames,
) {
    if node.kind() == "identifier" {
        shadows.record(
            node.utf8_text(source)
                .unwrap_or("<invalid utf8>")
                .to_owned(),
        );
        return;
    }
    visit_children_while(node, |child| {
        record_binding_pattern(child, source, shadows);
        true
    });
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::{
        ShadowedCallNames, find_descendant_by_kind, find_direct_child_by_kind,
        record_binding_pattern, visit_children_while,
    };
    use crate::ts_provider;
    use crate::types::{EdgeKind, ExtractionResult, UnresolvedRef};
    use crate::{LanguageExtractor, RustExtractor, TypeScriptExtractor};
    use tree_sitter::{Node as TsNode, Parser, Tree};

    fn parse_with(language: &str, source: &str) -> Tree {
        let mut parser = Parser::new();
        parser
            .set_language(&ts_provider::try_language(language).expect("grammar should load"))
            .expect("grammar should load");
        let tree = parser.parse(source, None).expect("source should parse");
        assert!(!tree.root_node().has_error(), "invalid {language} fixture");
        tree
    }

    fn c_function(tree: &Tree) -> TsNode<'_> {
        tree.root_node()
            .named_child(0)
            .expect("expected a top-level item")
    }

    fn binding_pattern<'tree>(root: TsNode<'tree>, kind: &str) -> TsNode<'tree> {
        find_descendant_by_kind(root, kind).expect("binding pattern should exist")
    }

    fn call_names_for_owner(result: &ExtractionResult, owner_name: &str) -> Vec<String> {
        let owner = result
            .nodes
            .iter()
            .find(|node| node.name == owner_name)
            .unwrap_or_else(|| panic!("owner {owner_name} should be extracted"));
        let mut names = result
            .unresolved_refs
            .iter()
            .filter(|reference| {
                reference.reference_kind == EdgeKind::Calls && reference.from_node_id == owner.id
            })
            .map(|reference| reference.reference_name.clone())
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    #[test]
    fn shared_binding_recursion_collects_rust_destructuring_and_nested_patterns() {
        let source = "fn f((left, (right, deep), [_, rest @ ..]): (u8, (u8, u8), [u8; 3])) {}";
        let tree = parse_with("rust", source);
        let pattern = binding_pattern(tree.root_node(), "tuple_pattern");
        let mut shadows = ShadowedCallNames::default();

        record_binding_pattern(pattern, source.as_bytes(), &mut shadows);

        for name in ["left", "right", "deep", "rest"] {
            assert!(shadows.contains(name), "missing {name} in {shadows:?}");
        }
    }

    #[test]
    fn shared_binding_recursion_collects_typescript_destructuring_patterns() {
        let source = "function f({ left: left, right: right, nested: [deep], ...rest }: Props) {}";
        let tree = parse_with("typescript", source);
        let pattern = binding_pattern(tree.root_node(), "object_pattern");
        let mut shadows = ShadowedCallNames::default();

        record_binding_pattern(pattern, source.as_bytes(), &mut shadows);

        for name in ["left", "right", "deep", "rest"] {
            assert!(shadows.contains(name), "missing {name} in {shadows:?}");
        }
    }

    #[test]
    fn rust_extraction_filters_shadowed_references_and_keeps_legitimate_nested_calls() {
        let source = r#"
fn shadowed_calls() {
    retained(shadowed_value(nested_call()));
    let shadowed_value = 1;
    shadowed_value();
    let café = 1;
    café();
    let (first, [second], Point { third: third }) = pattern;
    first();
    second();
    third();
}

fn legitimate_calls() {
    retained(helper(nested_call()));
    helper();
}

fn retained() {}
fn helper() {}
fn nested_call() {}
"#;
        let result = RustExtractor
            .extract_artifact("shadowing.rs", source)
            .result;
        assert!(result.errors.is_empty(), "errors: {result:?}");

        assert_eq!(
            call_names_for_owner(&result, "shadowed_calls"),
            vec!["nested_call".to_owned(), "retained".to_owned()]
        );
        assert_eq!(
            call_names_for_owner(&result, "legitimate_calls"),
            vec![
                "helper".to_owned(),
                "helper".to_owned(),
                "nested_call".to_owned(),
                "retained".to_owned(),
            ]
        );
    }

    #[test]
    fn typescript_extraction_filters_shadowed_references_and_keeps_legitimate_nested_calls() {
        let source = r#"
function shadowedCalls() {
  retained(shadowedValue(nestedCall()));
  const shadowedValue = 1;
  shadowedValue();
  const café = 1;
  café();
  const { first: first, nested: [second], ...rest } = input;
  first();
  second();
  rest();
}

function legitimateCalls(value: Worker) {
  retained(helper(nestedCall()));
  helper();
  value.run();
}

function retained() {}
function helper() {}
function nestedCall() {}
"#;
        let result = TypeScriptExtractor
            .extract_artifact("shadowing.ts", source)
            .result;
        assert!(result.errors.is_empty(), "errors: {result:?}");

        assert_eq!(
            call_names_for_owner(&result, "shadowedCalls"),
            vec!["nestedCall".to_owned(), "retained".to_owned()]
        );
        assert_eq!(
            call_names_for_owner(&result, "legitimateCalls"),
            vec![
                "helper".to_owned(),
                "helper".to_owned(),
                "nestedCall".to_owned(),
                "retained".to_owned(),
                "value.run".to_owned(),
            ]
        );
    }

    #[test]
    fn value_use_filtering_depends_on_the_language() {
        let mut shadows = ShadowedCallNames::default();
        shadows.record("callback".to_owned());
        let mut refs = vec![UnresolvedRef {
            from_node_id: "owner".to_owned(),
            reference_name: "callback".to_owned(),
            reference_kind: EdgeKind::ValueUse,
            line: 1,
            column: 0,
            file_path: "test.rs".to_owned(),
            unmodeled_import: None,
            argument_count: None,
        }];
        shadows.retain_unshadowed_calls(&mut refs, "owner");
        assert_eq!(refs.len(), 1);
        shadows.retain_unshadowed_refs(&mut refs, "owner", &[EdgeKind::Calls, EdgeKind::ValueUse]);
        assert!(refs.is_empty());
    }

    #[test]
    fn shared_filter_keeps_legitimate_and_non_call_refs_but_drops_shadowed_calls() {
        let mut refs = vec![
            UnresolvedRef {
                from_node_id: "owner".to_owned(),
                reference_name: "shadowed".to_owned(),
                reference_kind: EdgeKind::Calls,
                line: 1,
                column: 0,
                file_path: "test.rs".to_owned(),
                unmodeled_import: None,
                argument_count: None,
            },
            UnresolvedRef {
                from_node_id: "owner".to_owned(),
                reference_name: "real".to_owned(),
                reference_kind: EdgeKind::Calls,
                line: 2,
                column: 0,
                file_path: "test.rs".to_owned(),
                unmodeled_import: None,
                argument_count: None,
            },
            UnresolvedRef {
                from_node_id: "other".to_owned(),
                reference_name: "shadowed".to_owned(),
                reference_kind: EdgeKind::Calls,
                line: 3,
                column: 0,
                file_path: "test.rs".to_owned(),
                unmodeled_import: None,
                argument_count: None,
            },
            UnresolvedRef {
                from_node_id: "owner".to_owned(),
                reference_name: "shadowed".to_owned(),
                reference_kind: EdgeKind::Uses,
                line: 4,
                column: 0,
                file_path: "test.rs".to_owned(),
                unmodeled_import: None,
                argument_count: None,
            },
        ];
        let mut shadows = ShadowedCallNames::default();
        shadows.record("shadowed".to_owned());
        shadows.retain_unshadowed_calls(&mut refs, "owner");

        assert_eq!(refs.len(), 3);
        assert!(refs.iter().any(|r| r.reference_name == "real"));
        assert!(
            refs.iter()
                .any(|r| r.from_node_id == "other" && r.reference_name == "shadowed")
        );
        assert!(refs.iter().any(|r| r.reference_kind == EdgeKind::Uses));
    }

    #[test]
    fn finds_direct_child_by_exact_kind() {
        let tree = parse_with("c", "int answer(void) { return 42; }");
        let function = c_function(&tree);

        let body = find_direct_child_by_kind(function, "compound_statement")
            .expect("function_definition should contain a compound_statement child");

        assert_eq!(body.kind(), "compound_statement");
    }

    #[test]
    fn direct_child_helper_does_not_match_nested_children() {
        let source = "int answer(void) { return 42; }";
        let tree = parse_with("c", source);
        let function = c_function(&tree);

        assert!(find_direct_child_by_kind(function, "identifier").is_none());
        let nested = find_descendant_by_kind(function, "identifier")
            .expect("the declarator nests the function name");
        assert_eq!(nested.utf8_text(source.as_bytes()), Ok("answer"));
    }

    #[test]
    fn visits_direct_children_in_source_order() {
        let tree = parse_with("c", "int answer(void) { return 42; }");
        let function = c_function(&tree);
        let mut child_kinds = Vec::new();

        visit_children_while(function, |child| {
            child_kinds.push(child.kind().to_owned());
            true
        });

        assert_eq!(
            child_kinds,
            [
                "primitive_type",
                "function_declarator",
                "compound_statement"
            ]
        );
    }
}
