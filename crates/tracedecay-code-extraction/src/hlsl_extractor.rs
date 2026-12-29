/// Tree-sitter based HLSL (High-Level Shading Language) source code extractor.
///
/// Parses HLSL source files and emits nodes and edges for the code graph.
/// Handles `.hlsl` and `.fx` files.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::{ExtractionState, extract_call_expression_sites};
use crate::complexity::{ComplexityMetrics, body_complexity};
use crate::traversal::{find_descendant_by_kind, find_direct_child_by_kind, has_direct_child_kind};
use crate::types::{EdgeKind, Node, NodeKind, Visibility};

/// Extracts code graph nodes and edges from HLSL source files using tree-sitter.
pub struct HlslExtractor;

impl HlslExtractor {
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
            "function_definition" => Self::visit_function_definition(state, node),
            "struct_specifier" => Self::visit_struct_specifier(state, node),
            "cbuffer_specifier" => Self::visit_cbuffer_specifier(state, node),
            "declaration" => Self::visit_declaration(state, node),
            "preproc_def" => Self::visit_preproc_def(state, node),
            "preproc_include" => Self::visit_preproc_include(state, node),
            _ => {}
        }
    }

    fn visit_function_definition(state: &mut ExtractionState, node: TsNode<'_>) {
        let name =
            Self::extract_function_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let signature = Some(Self::extract_function_signature(state, node));

        let body = node.child_by_field_name("body");
        let metrics = match body {
            Some(body) => body_complexity!(state, body, C),
            None => ComplexityMetrics::default(),
        };

        let graph_node = Node {
            signature,
            ..state.measured_declaration(NodeKind::Function, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(body) = body {
            Self::extract_call_sites(state, body, &id);
        }
    }

    fn extract_function_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        // function_definition.declarator → function_declarator.declarator → identifier
        if let Some(func_decl) = find_descendant_by_kind(node, "function_declarator") {
            if let Some(ident) = find_direct_child_by_kind(func_decl, "identifier") {
                return Some(state.node_text(ident).to_string());
            }
            // Qualified identifier (e.g. ClassName::method)
            if let Some(qi) = find_direct_child_by_kind(func_decl, "qualified_identifier") {
                return Some(state.node_text(qi).to_string());
            }
        }
        None
    }

    fn extract_function_signature(state: &ExtractionState, node: TsNode<'_>) -> String {
        let text = state.node_text(node);
        if let Some(brace_pos) = text.find('{') {
            text[..brace_pos].trim().to_string()
        } else {
            text.trim().trim_end_matches(';').trim().to_string()
        }
    }

    fn visit_struct_specifier(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node.child_by_field_name("name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let graph_node = state.declaration(NodeKind::Struct, name.clone(), node);
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(body) = node.child_by_field_name("body") {
            state.node_stack.push((name, id));
            Self::visit_struct_fields(state, body);
            state.node_stack.pop();
        }
    }

    fn visit_struct_fields(state: &mut ExtractionState, body: TsNode<'_>) {
        for child in body.children(&mut body.walk()) {
            if child.kind() == "field_declaration" {
                Self::visit_field_declaration(state, child);
            }
        }
    }

    fn visit_field_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_descendant_by_kind(node, "field_identifier")
            .or_else(|| find_descendant_by_kind(node, "identifier"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            );

        let sig = state.node_text(node);

        let graph_node = Node {
            signature: Some(sig.trim().trim_end_matches(';').trim().to_string()),
            ..state.declaration(NodeKind::Field, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn visit_cbuffer_specifier(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node.child_by_field_name("name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let graph_node = Node {
            signature: Some("cbuffer".to_string()),
            ..state.declaration(NodeKind::Struct, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(body) = node.child_by_field_name("body") {
            state.node_stack.push((name, id));
            Self::visit_cbuffer_members(state, body);
            state.node_stack.pop();
        }
    }

    fn visit_cbuffer_members(state: &mut ExtractionState, body: TsNode<'_>) {
        for child in body.children(&mut body.walk()) {
            if child.kind() == "declaration" {
                Self::visit_field_declaration(state, child);
            }
        }
    }

    fn visit_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        // Skip function prototypes. Handled by function_definition.
        if find_descendant_by_kind(node, "function_declarator").is_some() {
            return;
        }
        // Skip struct/cbuffer declarations (visited separately).
        if has_direct_child_kind(node, "struct_specifier")
            || has_direct_child_kind(node, "cbuffer_specifier")
        {
            Self::visit_children(state, node);
            return;
        }

        let name = Self::extract_declaration_name(state, node)
            .unwrap_or_else(|| "<anonymous>".to_string());

        let text = state.node_text(node);
        let is_const = text.contains("const ") || text.starts_with("static const");
        let (kind, visibility) = if is_const {
            (NodeKind::Const, Visibility::Pub)
        } else {
            (NodeKind::Static, Visibility::Private)
        };

        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            visibility,
            ..state.declaration(kind, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn extract_declaration_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        if let Some(decl) = node.child_by_field_name("declarator") {
            // identifier directly
            if decl.kind() == "identifier" {
                return Some(state.node_text(decl).to_string());
            }
            // init_declarator: identifier "=" value
            if let Some(ident) = find_direct_child_by_kind(decl, "identifier") {
                return Some(state.node_text(ident).to_string());
            }
            // array_declarator: identifier "[" ... "]"
            if let Some(arr) = find_direct_child_by_kind(decl, "array_declarator")
                && let Some(ident) = find_direct_child_by_kind(arr, "identifier")
            {
                return Some(state.node_text(ident).to_string());
            }
        }
        // Fallback: any identifier child
        find_direct_child_by_kind(node, "identifier").map(|n| state.node_text(n).to_string())
    }

    fn visit_preproc_def(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Const, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn visit_preproc_include(state: &mut ExtractionState, node: TsNode<'_>) {
        let include_path = find_direct_child_by_kind(node, "string_literal")
            .or_else(|| find_direct_child_by_kind(node, "system_lib_string"))
            .map_or_else(
                || "<unknown>".to_string(),
                |n| state.node_text(n).to_string(),
            );

        if let Some(parent_id) = state.parent_node_id().map(str::to_owned) {
            state.push_reference(&parent_id, include_path, EdgeKind::Uses, node);
        }
    }

    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        extract_call_expression_sites(
            state.source,
            &state.file_path,
            &mut state.unresolved_refs,
            node,
            fn_node_id,
        );
    }
}

impl crate::LanguageExtractor for HlslExtractor {
    fn extensions(&self) -> &[&str] {
        &["hlsl", "fx"]
    }

    fn language_name(&self) -> &'static str {
        "HLSL"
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
