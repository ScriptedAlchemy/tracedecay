use tree_sitter::Node as TsNode;

use super::{CppExtractor, ExtractionState};
use crate::{
    common::{clean_c_comment, docstring_from_preceding_comments, extract_call_expression_sites},
    traversal::{find_descendant_by_kind, find_direct_child_by_kind},
    types::{EdgeKind, Node, NodeKind},
};

impl CppExtractor {
    /// Extract a preprocessor #define (`PreprocessorDef`) or a single enumerator
    /// (`EnumVariant`), named by its `identifier` child.
    pub(super) fn visit_identifier_leaf(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        kind: NodeKind,
    ) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |child| state.node_text(child).to_string(),
        );
        let text = state.node_text(node);
        state.push_declaration(Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(kind, name, node)
        });
    }

    pub(super) fn visit_preproc_include(state: &mut ExtractionState, node: TsNode<'_>) {
        let path = find_direct_child_by_kind(node, "string_literal")
            .or_else(|| find_direct_child_by_kind(node, "system_lib_string"))
            .map_or_else(
                || "<unknown>".to_string(),
                |child| {
                    state
                        .node_text(child)
                        .trim_matches(|character| {
                            character == '"' || character == '<' || character == '>'
                        })
                        .to_string()
                },
            );
        let text = state.node_text(node);
        state.push_declaration(Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Include, path, node)
        });
    }

    pub(super) fn extract_enum_variants(state: &mut ExtractionState, enum_spec: TsNode<'_>) {
        if let Some(enumerators) = find_direct_child_by_kind(enum_spec, "enumerator_list") {
            for child in enumerators.children(&mut enumerators.walk()) {
                if child.kind() == "enumerator" {
                    Self::visit_identifier_leaf(state, child, NodeKind::EnumVariant);
                }
            }
        }
    }

    pub(super) fn extract_base_classes(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        class_id: &str,
    ) {
        if let Some(base_clause) = find_direct_child_by_kind(node, "base_class_clause") {
            for child in base_clause.children(&mut base_clause.walk()) {
                if child.kind() == "type_identifier" || child.kind() == "qualified_identifier" {
                    state.push_reference(
                        class_id,
                        state.node_text(child).to_string(),
                        EdgeKind::Extends,
                        child,
                    );
                }
            }
        }
    }

    pub(super) fn extract_call_sites(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        fn_node_id: &str,
    ) {
        extract_call_expression_sites(
            state.source,
            &state.file_path,
            &mut state.unresolved_refs,
            node,
            fn_node_id,
        );
    }

    pub(super) fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        docstring_from_preceding_comments(state.source, node, clean_c_comment)
    }

    pub(super) fn has_storage_class(
        state: &ExtractionState,
        node: TsNode<'_>,
        class: &str,
    ) -> bool {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "storage_class_specifier" && state.node_text(child) == class {
                return true;
            }
        }
        false
    }

    pub(super) fn is_pure_virtual(state: &ExtractionState, node: TsNode<'_>) -> bool {
        // Prefer the grammar token; fall back to `=` + lone `0` siblings
        // after the parameter list so `int x = 0` defaults and body text
        // cannot be misclassified.
        if find_descendant_by_kind(node, "pure_virtual_clause").is_some() {
            return true;
        }
        let Some(declarator) = find_descendant_by_kind(node, "function_declarator") else {
            return false;
        };
        let param_end = find_direct_child_by_kind(declarator, "parameter_list")
            .map_or(declarator.end_byte(), |params| params.end_byte());
        let body_start = node
            .child_by_field_name("body")
            .or_else(|| find_direct_child_by_kind(node, "compound_statement"))
            .map_or_else(|| node.end_byte(), |body| body.start_byte());
        if tail_has_pure_virtual_token(state, declarator, param_end, body_start)
            || tail_has_pure_virtual_token(state, node, param_end, body_start)
        {
            return true;
        }
        let Some(tail) = state.source.get(param_end..body_start) else {
            return false;
        };
        is_pure_specifier(tail)
    }

    pub(super) fn extract_annotations(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        target_id: &str,
    ) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "attribute_declaration" {
                Self::extract_attributes_from_decl(state, child, target_id);
            }
        }
    }

    fn extract_attributes_from_decl(
        state: &mut ExtractionState,
        declaration: TsNode<'_>,
        target_id: &str,
    ) {
        for child in declaration.children(&mut declaration.walk()) {
            if child.kind() == "attribute" {
                let name = Self::extract_cpp_attribute_name(state, child);
                let signature = format!("[[{}]]", state.node_text(child).trim());
                state.push_annotation(name, signature, child, target_id);
            }
        }
    }

    fn extract_cpp_attribute_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        if let Some(identifier) = find_direct_child_by_kind(node, "identifier") {
            return state.node_text(identifier).to_string();
        }
        let text = state.node_text(node);
        text.split('(').next().unwrap_or(text).trim().to_string()
    }
}

/// Walks direct children in `[tail_start, tail_end)` for a grammar
/// `pure_virtual_clause` or an `=` token followed by a lone `0` literal.
fn tail_has_pure_virtual_token(
    state: &ExtractionState,
    root: TsNode<'_>,
    tail_start: usize,
    tail_end: usize,
) -> bool {
    let mut saw_eq = false;
    let mut cursor = root.walk();
    if !cursor.goto_first_child() {
        return false;
    }
    loop {
        let child = cursor.node();
        if child.start_byte() >= tail_start && child.start_byte() < tail_end {
            match child.kind() {
                "pure_virtual_clause" => return true,
                "=" => saw_eq = true,
                "number_literal" if saw_eq => return state.node_text(child) == "0",
                "comment" => {}
                _ => saw_eq = false,
            }
        }
        if !cursor.goto_next_sibling() {
            break;
        }
    }
    false
}

/// True when `tail` contains a C++ pure-specifier `= 0`.
///
/// The `0` must be a lone token. `= 00`, `= 0x`, and `= 0UL` are not
/// pure-specifiers. `= 0 override` / `= 0;` remain valid.
fn is_pure_specifier(tail: &[u8]) -> bool {
    let mut index = 0;
    while index < tail.len() {
        if tail[index] != b'=' {
            index += 1;
            continue;
        }
        let mut cursor = index + 1;
        while cursor < tail.len() && tail[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= tail.len() || tail[cursor] != b'0' {
            index += 1;
            continue;
        }
        let after = cursor + 1;
        if after < tail.len() && (tail[after].is_ascii_alphanumeric() || tail[after] == b'_') {
            index += 1;
            continue;
        }
        return true;
    }
    false
}
