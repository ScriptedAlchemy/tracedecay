use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::complexity::{ComplexityMetrics, FSHARP_COMPLEXITY, count_complexity};
use crate::types::{EdgeKind, Node, NodeKind, Visibility};

pub struct FSharpExtractor;

impl FSharpExtractor {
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
            "function_or_value_defn" => Self::visit_function_or_value(state, node),
            "type_definition" => Self::visit_type_definition(state, node),
            "module_defn" | "named_module" => Self::visit_module(state, node),
            "namespace" => Self::visit_namespace(state, node),
            "open_decl" => Self::visit_open(state, node),
            _ => Self::visit_children(state, node),
        }
    }

    fn visit_function_or_value(state: &mut ExtractionState, node: TsNode<'_>) {
        // function_or_value_defn contains function_declaration_left or value_declaration_left.
        let name = Self::extract_binding_name(state, node);
        let Some(name) = name else { return };

        let is_fn = Self::has_params(node);
        let kind = if is_fn {
            NodeKind::Function
        } else {
            NodeKind::Const
        };
        let sig = Self::first_line(state, node);
        let docstring = Self::extract_docstring(state, node);

        let metrics = if is_fn && node.child_count() > 0 {
            count_complexity(node, &FSHARP_COMPLEXITY, state.source)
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

        Self::extract_calls(state, node, &id);
    }

    fn visit_type_definition(state: &mut ExtractionState, node: TsNode<'_>) {
        // type_definition contains type_name and the body.
        let name = Self::find_child_text(state, node, "type_name")
            .or_else(|| Self::find_child_text(state, node, "identifier"));
        let Some(name) = name else { return };

        let sig = Self::first_line(state, node);

        let graph_node = Node {
            signature: sig,
            ..state.declaration(NodeKind::Class, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn visit_module(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::find_child_text(state, node, "long_identifier")
            .or_else(|| Self::find_child_text(state, node, "identifier"));
        let Some(name) = name else { return };

        let graph_node = state.declaration(NodeKind::Module, name.clone(), node);
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        Self::visit_children(state, node);
        state.node_stack.pop();
    }

    fn visit_namespace(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::find_child_text(state, node, "long_identifier")
            .or_else(|| Self::find_child_text(state, node, "identifier"))
            .unwrap_or_else(|| "?".to_string());

        let qualified_name = format!("{}::{}", state.file_path, name);

        let graph_node = Node {
            qualified_name,
            start_column: 0,
            end_column: 0,
            ..state.declaration(NodeKind::Module, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        Self::visit_children(state, node);
        state.node_stack.pop();
    }

    fn visit_open(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        let name = text.trim_start_matches("open").trim().to_string();

        let graph_node = Node {
            qualified_name: format!("{}::open", state.file_path),
            signature: Some(text.trim().to_string()),
            visibility: Visibility::Private,
            ..state.declaration(NodeKind::Use, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn extract_binding_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        // function_or_value_defn → function_declaration_left | value_declaration_left
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "function_declaration_left" | "value_declaration_left" => {
                    // The first identifier or operator child is the name.
                    return Self::find_child_text(state, child, "identifier")
                        .or_else(|| Self::find_child_text(state, child, "operator_name"));
                }
                _ => {}
            }
        }
        None
    }

    fn has_params(node: TsNode<'_>) -> bool {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "function_declaration_left" {
                // function_declaration_left has parameter children beyond the name.
                return child.named_child_count() > 1;
            }
        }
        false
    }

    fn find_child_text(state: &ExtractionState, node: TsNode<'_>, kind: &str) -> Option<String> {
        for child in node.children(&mut node.walk()) {
            if child.kind() == kind {
                return Some(state.node_text(child).to_string());
            }
        }
        None
    }

    fn extract_calls(state: &mut ExtractionState, node: TsNode<'_>, fn_id: &str) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "application_expression" => {
                    if let Some(callee) = child.child(0) {
                        let name = state.node_text(callee);
                        state.push_reference(fn_id, name, EdgeKind::Calls, child);
                    }
                    Self::extract_calls(state, child, fn_id);
                }
                "function_or_value_defn" | "type_definition" => {}
                _ => Self::extract_calls(state, child, fn_id),
            }
        }
    }

    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        // F# XML doc comments: /// text
        let mut comments = Vec::new();
        let mut prev = node.prev_named_sibling();
        while let Some(p) = prev {
            if p.kind() == "xml_doc" || p.kind() == "line_comment" {
                let text = state.node_text(p);
                if text.starts_with("///") {
                    comments.push(text.trim_start_matches("///").trim().to_string());
                    prev = p.prev_named_sibling();
                } else {
                    break;
                }
            } else {
                break;
            }
        }
        if comments.is_empty() {
            return None;
        }
        comments.reverse();
        Some(comments.join("\n"))
    }

    fn first_line(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        text.lines().next().map(|l| l.trim().to_string())
    }
}

impl crate::LanguageExtractor for FSharpExtractor {
    fn extensions(&self) -> &[&str] {
        &["fs", "fsi", "fsx"]
    }

    fn language_name(&self) -> &'static str {
        "F#"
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
