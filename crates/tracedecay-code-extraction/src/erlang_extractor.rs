use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::types::{EdgeKind, Node, NodeKind, UnresolvedRef};

pub struct ErlangExtractor;

impl ErlangExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "fun_decl" => Self::visit_fun_decl(state, node),
            "module_attribute" => Self::visit_module_attr(state, node),
            "type_alias" | "opaque" => Self::visit_type(state, node),
            "spec" => Self::visit_spec(state, node),
            _ => Self::visit_children(state, node),
        }
    }

    fn visit_fun_decl(state: &mut ExtractionState, node: TsNode<'_>) {
        // fun_decl contains one or more function_clause nodes.
        // The function name is in the first function_clause's `name` child.
        let Some(first_clause) =
            crate::traversal::find_direct_child_by_kind(node, "function_clause")
        else {
            return;
        };

        let name = Self::extract_atom_name(state, first_clause)
            .unwrap_or_else(|| "<anonymous>".to_string());

        let sig = Self::first_line(state, node);
        let arity = Self::count_arity(first_clause);
        let full_name = format!("{name}/{arity}");
        let graph_node = Node {
            signature: sig,
            ..state.declaration(NodeKind::Function, full_name, node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        for child in node.children(&mut node.walk()) {
            if child.kind() == "function_clause"
                && let Some(body) = child.child_by_field_name("body")
            {
                Self::extract_calls(state, body, &id);
            }
        }
    }

    fn visit_module_attr(state: &mut ExtractionState, node: TsNode<'_>) {
        // -module(name). represented as module_attribute with atom child.
        let text = state.node_text(node);
        if !text.starts_with("-module") {
            return;
        }
        let name = Self::extract_attr_value(state, node).unwrap_or_else(|| "?".to_string());
        state.push_declaration(Node {
            qualified_name: format!("{}::module", state.file_path),
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Module, name, node)
        });
    }

    fn visit_type(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_attr_value(state, node).unwrap_or_else(|| "?".to_string());
        let sig = Self::first_line(state, node);
        state.push_declaration(Node {
            qualified_name: format!("{}::type", state.file_path),
            signature: sig,
            ..state.declaration(NodeKind::Class, name, node)
        });
    }

    fn visit_spec(state: &mut ExtractionState, node: TsNode<'_>) {
        // -spec name(Type) -> Type.  Track as an unresolved ref to the function.
        let start_line = node.start_position().row as u32;
        if let Some(name) = Self::extract_attr_value(state, node)
            && let Some(file_id) = state.parent_node_id().map(str::to_owned)
        {
            state.unresolved_refs.push(UnresolvedRef {
                from_node_id: file_id,
                reference_name: name,
                reference_kind: EdgeKind::Calls,
                line: start_line,
                column: 0,
                file_path: state.file_path.clone(),
                unmodeled_import: None,
                argument_count: None,
            });
        }
    }

    /// Extracts the atom (function name) from the first child of a `function_clause`.
    fn extract_atom_name(state: &ExtractionState, clause: TsNode<'_>) -> Option<String> {
        if let Some(n) = clause.child_by_field_name("name") {
            return Some(state.node_text(n).to_string());
        }
        // Fall back to first atom child.
        for child in clause.children(&mut clause.walk()) {
            if child.kind() == "atom" {
                return Some(state.node_text(child).to_string());
            }
        }
        None
    }

    /// Counts the arity of a `function_clause` by counting its argument patterns.
    fn count_arity(clause: TsNode<'_>) -> usize {
        if let Some(args) = clause.child_by_field_name("args") {
            return args.named_child_count();
        }
        // Find a `clause_args` or `argument_list` child.
        for child in clause.children(&mut clause.walk()) {
            if matches!(
                child.kind(),
                "clause_args" | "argument_list" | "pat_argument_list"
            ) {
                return child.named_child_count();
            }
        }
        0
    }

    /// Extracts the value from an attribute like `-module(foo)` → "foo".
    fn extract_attr_value(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "atom" {
                let text = state.node_text(child);
                // Skip keywords like "module", "type", "spec".
                if !matches!(text, "module" | "type" | "opaque" | "spec" | "callback") {
                    return Some(text.to_string());
                }
            }
        }
        None
    }

    fn extract_calls(state: &mut ExtractionState, node: TsNode<'_>, fn_id: &str) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "call"
                && let Some(callee) = child.child_by_field_name("function")
            {
                let name = state.node_text(callee);
                state.push_reference(fn_id, name, EdgeKind::Calls, child);
            }
            Self::extract_calls(state, child, fn_id);
        }
    }

    fn first_line(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        text.lines().next().map(|l| l.trim().to_string())
    }
}

impl crate::LanguageExtractor for ErlangExtractor {
    fn extensions(&self) -> &[&str] {
        &["erl", "hrl"]
    }

    fn language_name(&self) -> &'static str {
        "Erlang"
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        crate::parsed_extraction::ParsedExtractionArtifactV1::from_parsed(
            crate::common::extract_root_children(file_path, source, tree, scope, Self::visit_node),
        )
    }
}
