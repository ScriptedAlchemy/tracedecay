/// Tree-sitter based Objective-C source code extractor.
///
/// Parses Objective-C source files and emits nodes and edges for the code graph.
/// Handles `.m` and `.mm` files.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::{ExtractionState, clean_c_comment, docstring_from_preceding_comments};
use crate::complexity::{OBJC_COMPLEXITY, count_complexity};
use crate::traversal::{find_descendant_by_kind, find_direct_child_by_kind};
use crate::types::{EdgeKind, Node, NodeKind, UnresolvedRef};

/// Extracts code graph nodes and edges from Objective-C source files using tree-sitter.
pub struct ObjcExtractor;

impl ObjcExtractor {
    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "preproc_include" => Self::visit_preproc_include(state, node),
            "preproc_def" => Self::visit_preproc_def(state, node),
            "type_definition" => Self::visit_type_definition(state, node),
            "protocol_declaration" => Self::visit_protocol(state, node),
            "class_interface" => Self::visit_class_interface(state, node),
            "class_implementation" => Self::visit_class_implementation(state, node),
            "function_definition" => Self::visit_function_definition(state, node),
            "declaration" => Self::visit_declaration(state, node),
            // Comments are picked up as docstrings by the definitions they precede.
            _ => {}
        }
    }

    /// Extract a preprocessor #import or #include.
    fn visit_preproc_include(state: &mut ExtractionState, node: TsNode<'_>) {
        let path = find_direct_child_by_kind(node, "string_literal")
            .or_else(|| find_direct_child_by_kind(node, "system_lib_string"))
            .map_or_else(
                || "<unknown>".to_string(),
                |n| {
                    let text = state.node_text(n);
                    text.trim_matches(|c| c == '"' || c == '<' || c == '>')
                        .to_string()
                },
            );

        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Include, path, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a preprocessor #define.
    fn visit_preproc_def(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::PreprocessorDef, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Visit a `type_definition` node (typedef).
    ///
    /// For `typedef NS_ENUM(NSInteger, LogLevel) { ... };` the grammar produces
    /// a `type_definition` whose first `macro_type_specifier` child has name "`NS_ENUM`".
    /// The enum variant names appear as `type_identifier` children with field "declarator".
    fn visit_type_definition(state: &mut ExtractionState, node: TsNode<'_>) {
        // Check if this is an NS_ENUM pattern
        if let Some(macro_spec) = find_direct_child_by_kind(node, "macro_type_specifier") {
            let macro_name = find_direct_child_by_kind(macro_spec, "identifier")
                .map_or_default(|n| state.node_text(n).to_string());
            if macro_name == "NS_ENUM" || macro_name == "NS_OPTIONS" {
                Self::visit_ns_enum(state, node, &macro_spec);
                return;
            }
        }

        // Otherwise, fall through to C-style typedef handling (simple typedef)
        Self::visit_simple_typedef(state, node);
    }

    /// Handle `NS_ENUM` / `NS_OPTIONS` typedef.
    ///
    /// The grammar parses this as:
    /// `type_definition`
    ///   `macro_type_specifier` (`NS_ENUM`)
    ///     identifier (`NS_ENUM`)
    ///     `type_descriptor` (`NSInteger`)
    ///     ERROR (, `LogLevel`)
    ///   ERROR ({)
    ///   `type_identifier` (`LogLevelDebug`)   [field=declarator]
    ///   `type_identifier` (`LogLevelInfo`)    [field=declarator]
    ///   ...
    ///   ERROR (})
    fn visit_ns_enum(state: &mut ExtractionState, node: TsNode<'_>, macro_spec: &TsNode<'_>) {
        // Extract the enum name. It's in the ERROR child of the macro_type_specifier
        // as an identifier after the comma. Alternatively, look at all direct children.
        let enum_name = Self::extract_ns_enum_name(state, *macro_spec)
            .unwrap_or_else(|| "<anonymous>".to_string());

        let docstring = Self::extract_docstring(state, node);
        let signature = find_direct_child_by_kind(node, "enumerator_list")
            .or_else(|| find_direct_child_by_kind(node, "compound_statement"))
            .map(|body| {
                state
                    .text_before(node, body.start_byte())
                    .trim()
                    .to_string()
            })
            .or_else(|| {
                let text = state.node_text(node);
                text.find('{').map(|pos| text[..pos].trim().to_string())
            });

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Enum, enum_name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        // Extract enum variants: type_identifier children with field "declarator"
        state.node_stack.push((enum_name.clone(), id.clone()));
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "type_identifier" && cursor.field_name() == Some("declarator") {
                    let variant_name = state.node_text(child);
                    Self::create_enum_variant(state, variant_name, child);
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        state.node_stack.pop();
    }

    /// Extract the `NS_ENUM` name from the `macro_type_specifier`.
    /// The name is inside an ERROR child as an identifier.
    fn extract_ns_enum_name(state: &ExtractionState, macro_spec: TsNode<'_>) -> Option<String> {
        // Look for ERROR child containing an identifier
        for child in macro_spec.children(&mut macro_spec.walk()) {
            if child.kind() == "ERROR" {
                // Inside ERROR, find the identifier
                if let Some(ident) = find_direct_child_by_kind(child, "identifier") {
                    return Some(state.node_text(ident).to_string());
                }
            }
        }
        None
    }

    /// Create an enum variant node.
    fn create_enum_variant(state: &mut ExtractionState, name: &str, node: TsNode<'_>) {
        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::EnumVariant, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Visit a simple typedef (not `NS_ENUM`).
    fn visit_simple_typedef(state: &mut ExtractionState, node: TsNode<'_>) {
        let name =
            Self::find_typedef_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());

        let text = state.node_text(node);
        let docstring = Self::extract_docstring(state, node);

        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            docstring,
            ..state.declaration(NodeKind::Typedef, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Find the typedef name (last `type_identifier` child).
    fn find_typedef_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut last_type_id = None;
        for child in node.children(&mut node.walk()) {
            if child.kind() == "type_identifier" {
                last_type_id = Some(state.node_text(child).to_string());
            }
        }
        last_type_id
    }

    /// Extract a protocol declaration.
    ///
    /// Maps to Interface node kind with method declarations inside.
    fn visit_protocol(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let docstring = Self::extract_docstring(state, node);
        let text = state.node_text(node);
        let signature = Self::extract_first_line(text);
        let start_line = node.start_position().row as u32;

        let graph_node = Node {
            signature: Some(signature),
            docstring,
            ..state.declaration(NodeKind::Interface, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        // Extract protocol inheritance from protocol_reference_list
        if let Some(ref_list) = find_direct_child_by_kind(node, "protocol_reference_list") {
            Self::extract_protocol_refs(state, ref_list, &id, start_line);
        }

        state.class_depth += 1;
        state.node_stack.push((name, id));
        Self::visit_protocol_children(state, node);
        state.node_stack.pop();
        state.class_depth -= 1;
    }

    /// Visit children of a protocol to extract method declarations.
    fn visit_protocol_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "method_declaration" {
                Self::visit_method_declaration(state, child);
            }
        }
    }

    /// Extract protocol references (inheritance/conformance) from a `protocol_reference_list`.
    fn extract_protocol_refs(
        state: &mut ExtractionState,
        ref_list: TsNode<'_>,
        from_node_id: &str,
        line: u32,
    ) {
        for child in ref_list.children(&mut ref_list.walk()) {
            if child.kind() == "identifier" {
                let name = state.node_text(child);
                state.unresolved_refs.push(UnresolvedRef {
                    from_node_id: from_node_id.to_string(),
                    reference_name: name.to_string(),
                    reference_kind: EdgeKind::Implements,
                    line,
                    column: child.start_position().column as u32,
                    file_path: state.file_path.clone(),
                    unmodeled_import: None,
                    argument_count: None,
                });
            }
        }
    }

    /// Extract a class interface declaration (@interface ... @end).
    ///
    /// This includes properties, method declarations, superclass, and protocol conformance.
    fn visit_class_interface(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let docstring = Self::extract_docstring(state, node);
        let text = state.node_text(node);
        let signature = Self::extract_first_line(text);
        let start_line = node.start_position().row as u32;

        let graph_node = Node {
            signature: Some(signature),
            docstring,
            ..state.declaration(NodeKind::Class, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(superclass) = node.child_by_field_name("superclass") {
            let super_name = state.node_text(superclass);
            state.unresolved_refs.push(UnresolvedRef {
                from_node_id: id.clone(),
                reference_name: super_name.to_string(),
                reference_kind: EdgeKind::Extends,
                line: start_line,
                column: superclass.start_position().column as u32,
                file_path: state.file_path.clone(),
                unmodeled_import: None,
                argument_count: None,
            });
        }

        if let Some(params) = find_direct_child_by_kind(node, "parameterized_arguments") {
            Self::extract_protocol_conformance(state, params, &id, start_line);
        }

        state.class_depth += 1;
        state.node_stack.push((name, id));
        Self::visit_interface_children(state, node);
        state.node_stack.pop();
        state.class_depth -= 1;
    }

    /// Extract protocol conformance from `parameterized_arguments` (<Serializable>).
    fn extract_protocol_conformance(
        state: &mut ExtractionState,
        params: TsNode<'_>,
        from_node_id: &str,
        line: u32,
    ) {
        for child in params.children(&mut params.walk()) {
            if child.kind() == "type_name"
                && let Some(type_id) = find_direct_child_by_kind(child, "type_identifier")
            {
                let name = state.node_text(type_id);
                state.unresolved_refs.push(UnresolvedRef {
                    from_node_id: from_node_id.to_string(),
                    reference_name: name.to_string(),
                    reference_kind: EdgeKind::Implements,
                    line,
                    column: type_id.start_position().column as u32,
                    file_path: state.file_path.clone(),
                    unmodeled_import: None,
                    argument_count: None,
                });
            }
        }
    }

    /// Visit children of a class interface to extract properties and method declarations.
    fn visit_interface_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "property_declaration" => Self::visit_property_declaration(state, child),
                "method_declaration" => Self::visit_method_declaration(state, child),
                _ => {}
            }
        }
    }

    /// Extract a property declaration.
    fn visit_property_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        // Property name is inside struct_declaration > struct_declarator > identifier
        // or struct_declaration > struct_declarator > pointer_declarator > identifier
        let name =
            Self::extract_property_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());

        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            ..state.declaration(NodeKind::Property, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract the property name from a `property_declaration` node.
    fn extract_property_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        if let Some(struct_decl) = find_direct_child_by_kind(node, "struct_declaration")
            && let Some(struct_declarator) =
                find_direct_child_by_kind(struct_decl, "struct_declarator")
        {
            // Direct identifier
            if let Some(ident) = find_direct_child_by_kind(struct_declarator, "identifier") {
                return Some(state.node_text(ident).to_string());
            }
            // Pointer declarator (NSString *name)
            if let Some(ptr_decl) =
                find_direct_child_by_kind(struct_declarator, "pointer_declarator")
                && let Some(ident) = find_direct_child_by_kind(ptr_decl, "identifier")
            {
                return Some(state.node_text(ident).to_string());
            }
        }
        None
    }

    /// Extract a method declaration (no body).
    ///
    /// Class (`+`) and instance (`-`) methods both map to `NodeKind::Method`.
    fn visit_method_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        let name =
            Self::extract_method_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());

        let text = state.node_text(node);
        let signature = Some(text.trim().trim_end_matches(';').trim().to_string());
        let docstring = Self::extract_docstring(state, node);

        let kind = NodeKind::Method;

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(kind, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a class implementation block (@implementation ... @end).
    ///
    /// Maps to Impl node kind with method definitions inside.
    fn visit_class_implementation(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let docstring = Self::extract_docstring(state, node);
        let text = state.node_text(node);
        let signature = Self::extract_first_line(text);

        let graph_node = Node {
            signature: Some(signature),
            docstring,
            ..state.declaration(NodeKind::Impl, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        // Visit method definitions inside the implementation
        state.class_depth += 1;
        state.node_stack.push((name, id));
        Self::visit_implementation_children(state, node);
        state.node_stack.pop();
        state.class_depth -= 1;
    }

    /// Visit children of a class implementation to extract method definitions.
    fn visit_implementation_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "implementation_definition" {
                Self::visit_implementation_definition(state, child);
            }
        }
    }

    /// Visit an `implementation_definition` which wraps a `method_definition`.
    fn visit_implementation_definition(state: &mut ExtractionState, node: TsNode<'_>) {
        // The implementation_definition contains a method_definition child
        if let Some(method_def) = find_direct_child_by_kind(node, "method_definition") {
            // Check for docstring on the implementation_definition itself
            // (comments appear as siblings of implementation_definition inside class_implementation)
            let docstring = Self::extract_impl_method_docstring(state, node);
            Self::visit_method_definition(state, method_def, docstring);
        }
    }

    /// Extract docstring for an `implementation_definition` by looking at preceding
    /// sibling comments within the `class_implementation`.
    fn extract_impl_method_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        docstring_from_preceding_comments(state.source, node, clean_c_comment)
    }

    /// Extract a method definition (has a body).
    fn visit_method_definition(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        docstring: Option<String>,
    ) {
        let name =
            Self::extract_method_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());

        let signature = Some(Self::extract_function_signature(state, node));
        let metrics = count_complexity(node, &OBJC_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            ..state.measured_declaration(NodeKind::Method, name, node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(body) = find_direct_child_by_kind(node, "compound_statement") {
            Self::extract_call_sites(state, body, &id);
        }
    }

    /// Extract a top-level C function definition.
    fn visit_function_definition(state: &mut ExtractionState, node: TsNode<'_>) {
        let name =
            Self::extract_function_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let signature = Some(Self::extract_function_signature(state, node));
        let docstring = Self::extract_docstring(state, node);
        let metrics = count_complexity(node, &OBJC_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            ..state.measured_declaration(NodeKind::Function, name, node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(body) = find_direct_child_by_kind(node, "compound_statement") {
            Self::extract_call_sites(state, body, &id);
        }
    }

    /// Extract a C declaration (function prototype or variable).
    fn visit_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        // Check if this declaration contains a function_declarator (prototype)
        if find_descendant_by_kind(node, "function_declarator").is_some() {
            Self::visit_function_prototype(state, node);
        }
    }

    /// Extract a function prototype declaration.
    fn visit_function_prototype(state: &mut ExtractionState, node: TsNode<'_>) {
        let name =
            Self::extract_function_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let text = state.node_text(node);
        let signature = Some(text.trim().trim_end_matches(';').trim().to_string());
        let docstring = Self::extract_docstring(state, node);

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Function, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Recursively find `call_expression` and `message_expression` nodes and create
    /// unresolved Calls references.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "call_expression" => {
                    // C function call
                    if let Some(callee) = child.named_child(0) {
                        let callee_name = state.node_text(callee);
                        state.push_reference(fn_node_id, callee_name, EdgeKind::Calls, child);
                    }
                    Self::extract_call_sites(state, child, fn_node_id);
                }
                "message_expression" => {
                    // Objective-C message send: [receiver method]
                    Self::extract_message_call(state, child, fn_node_id);
                    Self::extract_call_sites(state, child, fn_node_id);
                }
                _ => {
                    Self::extract_call_sites(state, child, fn_node_id);
                }
            }
        }
    }

    /// Extract a message expression call site.
    ///
    /// For `[NSString stringWithFormat:...]`, the receiver is "`NSString`" and
    /// the method is "stringWithFormat".
    fn extract_message_call(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        let method_name = node
            .child_by_field_name("method")
            .map(|n| state.node_text(n).to_string());
        let receiver_name = node
            .child_by_field_name("receiver")
            .map(|n| state.node_text(n).to_string());

        if let Some(method) = method_name {
            let reference_name = if let Some(receiver) = receiver_name {
                format!("{receiver}.{method}")
            } else {
                method
            };
            state.push_reference(fn_node_id, reference_name, EdgeKind::Calls, node);
        }
    }

    /// Extract the method name from a `method_definition` or `method_declaration` node.
    ///
    /// The method name is the first identifier child (not inside `method_type` or `method_parameter`).
    fn extract_method_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "identifier" {
                return Some(state.node_text(child).to_string());
            }
        }
        None
    }

    /// Extract the function name from a `function_definition` or declaration node.
    fn extract_function_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        if let Some(declarator) = find_descendant_by_kind(node, "function_declarator")
            && let Some(ident) = find_direct_child_by_kind(declarator, "identifier")
        {
            return Some(state.node_text(ident).to_string());
        }
        None
    }

    /// Extract the function signature (everything except the body).
    fn extract_function_signature(state: &ExtractionState, node: TsNode<'_>) -> String {
        if let Some(body) = node
            .child_by_field_name("body")
            .or_else(|| find_direct_child_by_kind(node, "compound_statement"))
        {
            return state
                .text_before(node, body.start_byte())
                .trim()
                .to_string();
        }
        let text = state.node_text(node);
        if let Some(brace_pos) = text.find('{') {
            text[..brace_pos].trim().to_string()
        } else {
            text.trim().trim_end_matches(';').trim().to_string()
        }
    }

    /// Extract docstrings from preceding comment nodes.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        docstring_from_preceding_comments(state.source, node, clean_c_comment)
    }

    /// Extract first line of text as a signature.
    fn extract_first_line(text: &str) -> String {
        text.lines().next().unwrap_or(text).trim().to_string()
    }
}

impl crate::LanguageExtractor for ObjcExtractor {
    fn extensions(&self) -> &[&str] {
        &["m", "mm"]
    }

    fn language_name(&self) -> &'static str {
        "Objective-C"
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
