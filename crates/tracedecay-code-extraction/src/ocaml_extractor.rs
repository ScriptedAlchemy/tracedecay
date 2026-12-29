use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::complexity::{ComplexityMetrics, OCAML_COMPLEXITY, count_complexity};
use crate::types::{EdgeKind, Node, NodeKind, Visibility};

pub struct OcamlExtractor;

impl OcamlExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                Self::visit_node(state, cursor.node());
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "value_definition" => Self::visit_value_definition(state, node),
            "type_definition" => Self::visit_class_bindings(state, node, "type_binding"),
            "module_definition" => Self::visit_module_definition(state, node),
            "class_definition" => Self::visit_class_bindings(state, node, "class_binding"),
            "open_module" => Self::visit_open(state, node),
            // structure/signature items. Recurse to find definitions inside
            "structure_item" | "signature_item" | "structure" | "signature" => {
                Self::visit_children(state, node);
            }
            _ => {}
        }
    }

    fn visit_value_definition(state: &mut ExtractionState, node: TsNode<'_>) {
        // value_definition contains one or more let_binding nodes.
        for child in node.children(&mut node.walk()) {
            if child.kind() == "let_binding" {
                Self::visit_let_binding(state, child);
            }
        }
    }

    fn visit_let_binding(state: &mut ExtractionState, node: TsNode<'_>) {
        let Some(pattern) = node.child_by_field_name("pattern") else {
            return;
        };

        let name = Self::extract_value_name(state, pattern);
        let Some(name) = name else { return };

        // Determine if it's a function (has parameters or a fun-shaped body).
        let is_fn = node.child_by_field_name("parameters").is_some()
            || node
                .child_by_field_name("body")
                .is_some_and(|b| matches!(b.kind(), "fun_expression" | "function_expression"));

        let kind = if is_fn {
            NodeKind::Function
        } else {
            NodeKind::Const
        };
        let docstring = Self::extract_docstring(state, node);
        let sig = Self::first_line(state, node);

        let metrics = if is_fn && node.child_count() > 0 {
            count_complexity(node, &OCAML_COMPLEXITY, state.source)
        } else {
            ComplexityMetrics::default()
        };

        let graph_node = Node {
            signature: sig,
            docstring,
            unsafe_blocks: 0,
            ..state.measured_declaration(kind, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if is_fn && let Some(body) = node.child_by_field_name("body") {
            Self::extract_calls(state, body, &id);
        }
    }

    /// Emit a Class node for each `binding_kind` child: `type_binding` under a
    /// `type_definition`, `class_binding` under a `class_definition`.
    fn visit_class_bindings(state: &mut ExtractionState, node: TsNode<'_>, binding_kind: &str) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == binding_kind
                && let Some(name_node) = child.child_by_field_name("name")
            {
                let name = state.node_text(name_node);
                let sig = Self::first_line(state, child);

                let graph_node = Node {
                    signature: sig,
                    ..state.declaration(NodeKind::Class, name, child)
                };
                state.push_declaration(graph_node);
            }
        }
    }

    fn visit_module_definition(state: &mut ExtractionState, node: TsNode<'_>) {
        // module_definition contains module_binding nodes.
        for child in node.children(&mut node.walk()) {
            if child.kind() == "module_binding"
                && let Some(name_node) = child.child_by_field_name("name")
            {
                let name = state.node_text(name_node);

                let graph_node = state.declaration(NodeKind::Module, name, child);
                let id = graph_node.id.clone();
                state.push_declaration(graph_node);

                state.node_stack.push((name.to_string(), id));
                if let Some(body) = child.child_by_field_name("body") {
                    Self::visit_children(state, body);
                }
                state.node_stack.pop();
            }
        }
    }

    fn visit_open(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        let name = text
            .split_whitespace()
            .nth(1)
            .unwrap_or("?")
            .trim_end_matches(';')
            .to_string();

        let graph_node = Node {
            qualified_name: format!("{}::open", state.file_path),
            signature: Some(text.trim().to_string()),
            visibility: Visibility::Private,
            ..state.declaration(NodeKind::Use, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extracts an OCaml value name from a pattern node.
    fn extract_value_name(state: &ExtractionState, pattern: TsNode<'_>) -> Option<String> {
        match pattern.kind() {
            "value_name" => {
                // value_name has a child identifier or operator.
                if let Some(inner) = pattern.child(0) {
                    return Some(state.node_text(inner).to_string());
                }
                Some(state.node_text(pattern).to_string())
            }
            "identifier" => Some(state.node_text(pattern).to_string()),
            _ => None,
        }
    }

    fn extract_calls(state: &mut ExtractionState, node: TsNode<'_>, fn_id: &str) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "application_expression" {
                // First child is the callee.
                if let Some(callee) = child.child(0) {
                    let name = state.node_text(callee);
                    state.push_reference(fn_id, name, EdgeKind::Calls, child);
                }
                Self::extract_calls(state, child, fn_id);
            } else if !matches!(child.kind(), "let_binding" | "fun_expression") {
                Self::extract_calls(state, child, fn_id);
            }
        }
    }

    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let prev = node.prev_named_sibling()?;
        if prev.kind() == "attribute" {
            let text = state.node_text(prev);
            if text.contains("@doc") || text.contains("@ocaml.doc") {
                return Some(text.trim_matches('[').trim_matches(']').trim().to_string());
            }
        }
        None
    }

    fn first_line(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        text.lines().next().map(|l| l.trim().to_string())
    }
}

impl crate::LanguageExtractor for OcamlExtractor {
    fn extensions(&self) -> &[&str] {
        &["ml", "mli"]
    }

    fn language_name(&self) -> &'static str {
        "OCaml"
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
