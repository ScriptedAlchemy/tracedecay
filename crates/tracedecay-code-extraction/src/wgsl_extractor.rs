/// Tree-sitter based WGSL (WebGPU Shading Language) source code extractor.
///
/// Parses WGSL source files and emits nodes and edges for the code graph.
/// Handles `.wgsl` files.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::complexity::{ComplexityMetrics, body_complexity};
use crate::traversal::{find_descendant_by_kind, find_direct_child_by_kind};
use crate::types::{EdgeKind, Node, NodeKind};

/// Extracts code graph nodes and edges from WGSL source files using tree-sitter.
pub struct WgslExtractor;

impl WgslExtractor {
    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "function_decl" => Self::visit_function_decl(state, node),
            "struct_decl" => Self::visit_struct_decl(state, node),
            "global_variable_decl" => Self::visit_global_variable(state, node),
            "global_constant_decl" => Self::visit_global_constant(state, node),
            "type_alias_decl" => Self::visit_type_alias(state, node),
            _ => {}
        }
    }

    fn visit_function_decl(state: &mut ExtractionState, node: TsNode<'_>) {
        let Some(header) = find_direct_child_by_kind(node, "function_header") else {
            return;
        };
        let name = find_direct_child_by_kind(header, "ident").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        // Collect stage attributes (@vertex, @fragment, @compute).
        let attrs = Self::collect_attributes(state, node);
        let docstring = if attrs.is_empty() {
            None
        } else {
            Some(attrs.join(" "))
        };

        let signature = Some(Self::extract_function_signature(state, node));

        let body = find_direct_child_by_kind(node, "compound_statement");
        let metrics = match body {
            Some(body) => body_complexity!(state, body, C),
            None => ComplexityMetrics::default(),
        };

        let graph_node = Node {
            signature,
            docstring,
            ..state.measured_declaration(NodeKind::Function, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(body) = body {
            Self::extract_call_sites(state, body, &id);
        }
    }

    fn extract_function_signature(state: &ExtractionState, node: TsNode<'_>) -> String {
        let text = state.node_text(node);
        if let Some(brace_pos) = text.find('{') {
            text[..brace_pos].trim().to_string()
        } else {
            text.trim().to_string()
        }
    }

    fn collect_attributes(state: &ExtractionState, node: TsNode<'_>) -> Vec<String> {
        let mut attrs = Vec::new();
        for child in node.children(&mut node.walk()) {
            if child.kind() == "attribute" {
                // attribute children: "@", ident, optional "(…)"
                if let Some(ident) = find_direct_child_by_kind(child, "ident") {
                    attrs.push(format!("@{}", state.node_text(ident)));
                }
            }
        }
        attrs
    }

    fn visit_struct_decl(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "ident").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let graph_node = state.declaration(NodeKind::Struct, name.clone(), node);
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(body) = find_direct_child_by_kind(node, "struct_body_decl") {
            state.node_stack.push((name, id));
            Self::visit_struct_members(state, body);
            state.node_stack.pop();
        }
    }

    fn visit_struct_members(state: &mut ExtractionState, body: TsNode<'_>) {
        for child in body.children(&mut body.walk()) {
            if child.kind() == "struct_member" {
                Self::visit_struct_member(state, child);
            }
        }
    }

    fn visit_struct_member(state: &mut ExtractionState, node: TsNode<'_>) {
        // struct_member: attribute* ident ":" type_decl
        let Some(ident) = find_direct_child_by_kind(node, "ident") else {
            return;
        };
        let name = state.node_text(ident);
        let sig = state.node_text(node);

        let graph_node = Node {
            signature: Some(sig.trim().trim_end_matches(',').trim().to_string()),
            ..state.declaration(NodeKind::Field, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn visit_global_variable(state: &mut ExtractionState, node: TsNode<'_>) {
        // global_variable_decl: attribute* variable_decl ("=" expression)?
        // variable_decl: "var" variable_qualifier? variable_ident_decl
        // variable_ident_decl: ident (":" type_decl)?
        let name = find_descendant_by_kind(node, "variable_ident_decl")
            .and_then(|vid| find_direct_child_by_kind(vid, "ident"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            );

        Self::emit_variable_node(state, node, name, NodeKind::Static);
    }

    fn visit_global_constant(state: &mut ExtractionState, node: TsNode<'_>) {
        // global_constant_decl: attribute* ("const"|"override") (ident | variable_ident_decl) "=" expression
        let name = find_descendant_by_kind(node, "variable_ident_decl")
            .and_then(|vid| find_direct_child_by_kind(vid, "ident"))
            .or_else(|| find_direct_child_by_kind(node, "ident"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            );

        Self::emit_variable_node(state, node, name, NodeKind::Const);
    }

    fn emit_variable_node(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        name: String,
        kind: NodeKind,
    ) {
        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            ..state.declaration(kind, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn visit_type_alias(state: &mut ExtractionState, node: TsNode<'_>) {
        // type_alias_decl: "type" ident "=" type_decl
        let name = find_direct_child_by_kind(node, "ident").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            ..state.declaration(NodeKind::TypeAlias, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        for child in node.children(&mut node.walk()) {
            // WGSL: func_call_statement is a statement-level call.
            // The callee name is the first named child (the callable ident).
            if child.kind() == "func_call_statement"
                && let Some(callee) = child.named_child(0)
            {
                let callee_name = state.node_text(callee);
                state.push_reference(fn_node_id, callee_name, EdgeKind::Calls, child);
            }
            Self::extract_call_sites(state, child, fn_node_id);
        }
    }
}

impl crate::LanguageExtractor for WgslExtractor {
    fn extensions(&self) -> &[&str] {
        &["wgsl"]
    }

    fn language_name(&self) -> &'static str {
        "WGSL"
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
