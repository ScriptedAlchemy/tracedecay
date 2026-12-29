use tree_sitter::Node as TsNode;

use super::{CppExtractor, ExtractionState};
use crate::{
    complexity::{CPP_COMPLEXITY, count_complexity},
    traversal::{find_descendant_by_kind, find_direct_child_by_kind, has_direct_child_kind},
    types::{Node, NodeKind, Visibility},
};

impl CppExtractor {
    /// Extract a function definition (has a body).
    pub(super) fn visit_function_definition(state: &mut ExtractionState, node: TsNode<'_>) {
        let in_class = state.class_depth > 0;
        // Extract the name once: the constructor/destructor checks and the
        // node itself all need it, and each extraction is a declarator
        // subtree search plus an allocation.
        let extracted_name = Self::extract_function_name(state, node).map(str::to_owned);
        if in_class {
            if Self::is_constructor(state, extracted_name.as_deref()) {
                Self::visit_constructor(state, node, extracted_name.as_deref());
                return;
            }
            if Self::is_destructor(node, extracted_name.as_deref()) {
                Self::visit_destructor(state, node, extracted_name.as_deref());
                return;
            }
        }
        let is_static = Self::has_storage_class(state, node, "static");
        let is_pure_virtual = Self::is_pure_virtual(state, node);
        let visibility = if in_class {
            state.language.access_specifier.clone()
        } else if is_static {
            Visibility::Private
        } else {
            Visibility::Pub
        };
        let name = extracted_name.unwrap_or_else(|| "<anonymous>".to_owned());
        let signature = Some(Self::extract_function_signature(state, node));
        let docstring = Self::extract_docstring(state, node);
        let kind = if in_class {
            if is_pure_virtual {
                NodeKind::AbstractMethod
            } else {
                NodeKind::Method
            }
        } else {
            NodeKind::Function
        };
        let metrics = count_complexity(node, &CPP_COMPLEXITY, state.source);
        let graph_node = Node {
            signature,
            docstring,
            visibility,
            ..state.measured_declaration(kind, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);
        Self::extract_annotations(state, node, &id);
        if let Some(body) = find_direct_child_by_kind(node, "compound_statement") {
            Self::extract_call_sites(state, body, &id);
        }
    }

    pub(super) fn is_constructor(state: &ExtractionState, name: Option<&str>) -> bool {
        if let Some(name) = name
            && let Some((class_name, _)) = state.node_stack.last()
            && name == class_name.as_str()
        {
            return true;
        }
        false
    }

    pub(super) fn is_destructor(node: TsNode<'_>, name: Option<&str>) -> bool {
        if let Some(name) = name
            && name.starts_with('~')
        {
            return true;
        }
        find_descendant_by_kind(node, "destructor_name").is_some()
    }

    pub(super) fn visit_constructor(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        name: Option<&str>,
    ) {
        let name = name.unwrap_or("<anonymous>").to_string();
        let signature = Some(Self::extract_function_signature(state, node));
        let docstring = Self::extract_docstring(state, node);
        let metrics = count_complexity(node, &CPP_COMPLEXITY, state.source);
        let graph_node = Node {
            signature,
            docstring,
            visibility: state.language.access_specifier.clone(),
            ..state.measured_declaration(NodeKind::Constructor, name, node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);
        if let Some(body) = find_direct_child_by_kind(node, "compound_statement") {
            Self::extract_call_sites(state, body, &id);
        }
    }

    pub(super) fn visit_destructor(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        name: Option<&str>,
    ) {
        let name = name.map_or_else(
            || Self::extract_destructor_name(state, node),
            str::to_string,
        );
        let signature = Some(Self::extract_function_signature(state, node));
        let docstring = Self::extract_docstring(state, node);
        let metrics = count_complexity(node, &CPP_COMPLEXITY, state.source);
        let graph_node = Node {
            signature,
            docstring,
            visibility: state.language.access_specifier.clone(),
            ..state.measured_declaration(NodeKind::Method, name, node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);
        if let Some(body) = find_direct_child_by_kind(node, "compound_statement") {
            Self::extract_call_sites(state, body, &id);
        }
    }

    pub(super) fn extract_destructor_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        if let Some(dtor) = find_descendant_by_kind(node, "destructor_name") {
            return state.node_text(dtor).to_string();
        }
        if let Some((class_name, _)) = state.node_stack.last() {
            return format!("~{class_name}");
        }
        "~<unknown>".to_string()
    }

    pub(super) fn extract_function_name<'a>(
        state: &'a ExtractionState,
        node: TsNode<'_>,
    ) -> Option<&'a str> {
        if let Some(declarator) = find_descendant_by_kind(node, "function_declarator") {
            if let Some(operator) = find_direct_child_by_kind(declarator, "operator_name") {
                return Some(state.node_text(operator));
            }
            if let Some(dtor) = find_direct_child_by_kind(declarator, "destructor_name") {
                return Some(state.node_text(dtor));
            }
            if let Some(ident) = find_direct_child_by_kind(declarator, "identifier") {
                return Some(state.node_text(ident));
            }
            if let Some(ident) = find_direct_child_by_kind(declarator, "field_identifier") {
                return Some(state.node_text(ident));
            }
            if let Some(qi) = find_direct_child_by_kind(declarator, "qualified_identifier")
                && let Some(ident) = find_direct_child_by_kind(qi, "identifier")
            {
                return Some(state.node_text(ident));
            }
            if let Some(ident) = find_direct_child_by_kind(declarator, "parenthesized_declarator")
                && let Some(inner_ident) = find_descendant_by_kind(ident, "identifier")
            {
                return Some(state.node_text(inner_ident));
            }
            if let Some(ident) = find_direct_child_by_kind(declarator, "type_identifier") {
                return Some(state.node_text(ident));
            }
        }
        None
    }

    pub(super) fn extract_function_signature(state: &ExtractionState, node: TsNode<'_>) -> String {
        // Slice to the body child's start_byte so a `{` in a default
        // argument or trailing requires-clause cannot truncate the
        // header, and the body is never borrowed.
        state.signature_up_to_body(node)
    }

    pub(super) fn visit_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        let in_class = state.class_depth > 0;
        if has_direct_child_kind(node, "class_specifier")
            || has_direct_child_kind(node, "struct_specifier")
            || has_direct_child_kind(node, "union_specifier")
            || has_direct_child_kind(node, "enum_specifier")
        {
            Self::visit_children(state, node);
            return;
        }
        if find_descendant_by_kind(node, "function_declarator").is_some() {
            if in_class {
                Self::visit_class_method_declaration(state, node);
            } else {
                Self::visit_function_prototype(state, node);
            }
            return;
        }
        if in_class {
            Self::visit_field_declaration_from_declaration(state, node);
            return;
        }
        Self::visit_global_variable(state, node);
    }

    pub(super) fn visit_class_method_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        let is_pure_virtual = Self::is_pure_virtual(state, node);
        let name = Self::extract_function_name(state, node)
            .unwrap_or("<anonymous>")
            .to_string();
        if let Some((class_name, _)) = state.node_stack.last()
            && name == *class_name
        {
            let signature = Some(Self::extract_function_signature(state, node));
            let docstring = Self::extract_docstring(state, node);
            let metrics = count_complexity(node, &CPP_COMPLEXITY, state.source);
            let graph_node = Node {
                signature,
                docstring,
                visibility: state.language.access_specifier.clone(),
                ..state.measured_declaration(NodeKind::Constructor, name, node, metrics)
            };
            state.push_declaration(graph_node);
            return;
        }
        let signature = Some(Self::extract_function_signature(state, node));
        let docstring = Self::extract_docstring(state, node);
        let kind = if is_pure_virtual {
            NodeKind::AbstractMethod
        } else {
            NodeKind::Method
        };
        let metrics = count_complexity(node, &CPP_COMPLEXITY, state.source);
        let graph_node = Node {
            signature,
            docstring,
            visibility: state.language.access_specifier.clone(),
            ..state.measured_declaration(kind, name, node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);
        Self::extract_annotations(state, node, &id);
    }

    pub(super) fn visit_field_declaration_from_declaration(
        state: &mut ExtractionState,
        node: TsNode<'_>,
    ) {
        let Some(name) = Self::extract_variable_name(state, node) else {
            return;
        };
        let name = name.to_string();
        let text = state.node_text(node);
        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            visibility: state.language.access_specifier.clone(),
            ..state.declaration(NodeKind::Field, name, node)
        };
        state.push_declaration(graph_node);
    }

    pub(super) fn visit_function_prototype(state: &mut ExtractionState, node: TsNode<'_>) {
        let is_static = Self::has_storage_class(state, node, "static");
        let visibility = if is_static {
            Visibility::Private
        } else {
            Visibility::Pub
        };
        let name = Self::extract_function_name(state, node)
            .unwrap_or("<anonymous>")
            .to_string();
        let signature = Some(Self::extract_function_signature(state, node));
        let docstring = Self::extract_docstring(state, node);
        let graph_node = Node {
            signature,
            docstring,
            visibility,
            ..state.declaration(NodeKind::Function, name, node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);
        Self::extract_annotations(state, node, &id);
    }

    pub(super) fn visit_global_variable(state: &mut ExtractionState, node: TsNode<'_>) {
        let is_static = Self::has_storage_class(state, node, "static");
        let visibility = if is_static {
            Visibility::Private
        } else {
            Visibility::Pub
        };
        let Some(name) = Self::extract_variable_name(state, node) else {
            return;
        };
        let name = name.to_string();
        let text = state.node_text(node);
        let signature = Some(text.trim().trim_end_matches(';').trim().to_string());
        let graph_node = Node {
            signature,
            visibility,
            ..state.declaration(NodeKind::Static, name, node)
        };
        state.push_declaration(graph_node);
    }

    pub(super) fn extract_variable_name<'a>(
        state: &'a ExtractionState,
        node: TsNode<'_>,
    ) -> Option<&'a str> {
        if let Some(init_decl) = find_direct_child_by_kind(node, "init_declarator") {
            if let Some(ident) = find_direct_child_by_kind(init_decl, "identifier") {
                return Some(state.node_text(ident));
            }
            if let Some(ptr_decl) = find_direct_child_by_kind(init_decl, "pointer_declarator")
                && let Some(ident) = find_direct_child_by_kind(ptr_decl, "identifier")
            {
                return Some(state.node_text(ident));
            }
        }
        if let Some(ident) = find_direct_child_by_kind(node, "identifier") {
            return Some(state.node_text(ident));
        }
        if let Some(ptr_decl) = find_direct_child_by_kind(node, "pointer_declarator")
            && let Some(ident) = find_direct_child_by_kind(ptr_decl, "identifier")
        {
            return Some(state.node_text(ident));
        }
        None
    }
}
