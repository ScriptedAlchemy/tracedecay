/// Tree-sitter based C# source code extractor.
///
/// Parses C# source files and emits nodes and edges for the code graph.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::{ExtractionState, declaration_start, local_node_id};
use crate::complexity::{CSHARP_COMPLEXITY, count_complexity};
use crate::traversal::find_direct_child_by_kind;
use crate::types::{Edge, EdgeKind, Node, NodeKind, Visibility};

/// Attribute nodes a C# declaration may lead with.
const CSHARP_ATTRIBUTE_KINDS: &[&str] = &["attribute_list", "preproc_if_in_attribute_list"];

/// Extracts code graph nodes and edges from C# source files using tree-sitter.
pub struct CSharpExtractor;

impl CSharpExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "namespace_declaration" | "file_scoped_namespace_declaration" => {
                Self::visit_namespace(state, node);
            }
            "using_directive" => Self::visit_using(state, node),
            "class_declaration" => Self::visit_class(state, node),
            "struct_declaration" => Self::visit_struct_or_interface(state, node, NodeKind::Struct),
            "interface_declaration" => {
                Self::visit_struct_or_interface(state, node, NodeKind::Interface);
            }
            "enum_declaration" => Self::visit_enum(state, node),
            "method_declaration" => Self::visit_method(state, node),
            "constructor_declaration" => Self::visit_constructor(state, node),
            "property_declaration" => Self::visit_property(state, node),
            "field_declaration" => Self::visit_field(state, node),
            "record_declaration" | "record_struct_declaration" => Self::visit_record(state, node),
            "delegate_declaration" => Self::visit_delegate(state, node),
            "event_declaration" | "event_field_declaration" => Self::visit_event(state, node),
            "attribute_list" => Self::visit_attribute_list(state, node),
            _ => {
                Self::visit_children(state, node);
            }
        }
    }

    /// Extract a namespace declaration.
    fn visit_namespace(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| {
            // For file-scoped namespaces or qualified names
            Self::extract_qualified_name_child(state, node)
                .unwrap_or_else(|| "<anonymous>".to_string())
        });

        let graph_node = Node {
            signature: Some(format!("namespace {name}")),
            ..state.declaration(NodeKind::Namespace, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        // For braced namespaces, visit the body (declaration_list)
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        } else {
            // For file-scoped namespace, visit remaining children
            Self::visit_children(state, node);
        }
        state.node_stack.pop();
    }

    /// Extract a using directive as a Use node.
    fn visit_using(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        // Strip "using " prefix and trailing ";"
        let path = text
            .trim()
            .strip_prefix("using ")
            .unwrap_or(text)
            .trim()
            .strip_prefix("static ")
            .unwrap_or(text.trim().strip_prefix("using ").unwrap_or(text).trim())
            .trim_end_matches(';')
            .trim()
            .to_string();

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            visibility: Visibility::Private,
            ..state.declaration(NodeKind::Use, path.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.push_reference(&id, path, EdgeKind::Uses, node);
    }

    /// Extract a class declaration.
    fn visit_class(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_csharp_visibility(node, state);
        let docstring = Self::extract_xml_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, CSHARP_ATTRIBUTE_KINDS);

        let kind = if state.class_depth > 0 {
            NodeKind::InnerClass
        } else {
            NodeKind::Class
        };

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.declaration(kind, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_attributes_from_declaration(state, node, &id);

        Self::extract_base_list(state, node, &id, true);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract a struct or interface declaration as a node of `kind`.
    fn visit_struct_or_interface(state: &mut ExtractionState, node: TsNode<'_>, kind: NodeKind) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_csharp_visibility(node, state);
        let docstring = Self::extract_xml_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, CSHARP_ATTRIBUTE_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.declaration(kind, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_base_list(state, node, &id, false);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract an enum declaration with its members.
    fn visit_enum(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_csharp_visibility(node, state);
        let docstring = Self::extract_xml_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, CSHARP_ATTRIBUTE_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.declaration(NodeKind::Enum, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        if let Some(body) = node.child_by_field_name("body") {
            Self::extract_enum_members(state, body);
        }
        state.node_stack.pop();
    }

    /// Extract enum members from an `enum_member_declaration_list`.
    fn extract_enum_members(state: &mut ExtractionState, body: TsNode<'_>) {
        for child in body.children(&mut body.walk()) {
            if child.kind() == "enum_member_declaration" {
                Self::extract_single_enum_member(state, child);
            }
        }
    }

    /// Extract a single enum member as an `EnumVariant` node.
    fn extract_single_enum_member(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| {
            // Fallback: try to get the identifier child directly
            for child in node.children(&mut node.walk()) {
                if child.kind() == "identifier" {
                    return state.node_text(child).to_string();
                }
            }
            "<anonymous>".to_string()
        });
        let (start_line, start_column) = declaration_start(node, CSHARP_ATTRIBUTE_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature: Some(state.node_text(node).trim().to_string()),
            ..state.declaration(NodeKind::EnumVariant, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a method declaration.
    fn visit_method(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_csharp_visibility(node, state);
        let docstring = Self::extract_xml_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, CSHARP_ATTRIBUTE_KINDS);

        let is_async = Self::has_modifier(node, state, "async");

        // If inside a class/struct, it's a Method; otherwise Function
        let kind = if state.class_depth > 0 {
            NodeKind::Method
        } else {
            NodeKind::Function
        };

        let metrics = count_complexity(node, &CSHARP_COMPLEXITY, state.source);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            is_async,
            ..state.measured_declaration(kind, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_attributes_from_declaration(state, node, &id);

        if let Some(body) = node.child_by_field_name("body") {
            Self::extract_call_sites(state, body, &id);
        }
    }

    /// Extract a constructor declaration.
    fn visit_constructor(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_csharp_visibility(node, state);
        let docstring = Self::extract_xml_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, CSHARP_ATTRIBUTE_KINDS);
        let metrics = count_complexity(node, &CSHARP_COMPLEXITY, state.source);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.measured_declaration(NodeKind::Constructor, name, node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_attributes_from_declaration(state, node, &id);

        if let Some(body) = node.child_by_field_name("body") {
            Self::extract_call_sites(state, body, &id);
        }
    }

    /// Extract a property declaration.
    fn visit_property(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_csharp_visibility(node, state);
        let docstring = Self::extract_xml_docstring(state, node);
        let (start_line, start_column) = declaration_start(node, CSHARP_ATTRIBUTE_KINDS);

        let type_str = node
            .child_by_field_name("type")
            .map_or_default(|n| state.node_text(n).to_string());
        let sig = format!("{type_str} {name}");

        let graph_node = Node {
            start_line,
            start_column,
            signature: Some(sig),
            docstring,
            visibility,
            ..state.declaration(NodeKind::CSharpProperty, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract field declarations.
    fn visit_field(state: &mut ExtractionState, node: TsNode<'_>) {
        let visibility = Self::extract_csharp_visibility(node, state);

        // In C# tree-sitter, field_declaration contains a variable_declaration
        // which has variable_declarator children.
        for child in node.children(&mut node.walk()) {
            if child.kind() == "variable_declaration" {
                Self::extract_variable_declarators(state, child, &visibility, node);
            }
        }
    }

    /// Extract variable declarators from a `variable_declaration` node.
    fn extract_variable_declarators(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        visibility: &Visibility,
        field_decl: TsNode<'_>,
    ) {
        let (start_line, start_column) = declaration_start(field_decl, CSHARP_ATTRIBUTE_KINDS);
        let signature_text = state.node_text(field_decl).trim().to_string();
        for child in node.children(&mut node.walk()) {
            if child.kind() == "variable_declarator" {
                let field_name = child
                    .child_by_field_name("name")
                    .or_else(|| {
                        // Try direct identifier child
                        find_direct_child_by_kind(child, "identifier")
                    })
                    .map_or_else(
                        || state.node_text(child).to_string(),
                        |n| state.node_text(n).to_string(),
                    );

                let graph_node = Node {
                    start_line,
                    start_column,
                    signature: Some(signature_text.clone()),
                    visibility: visibility.clone(),
                    ..state.declaration(NodeKind::Field, field_name, field_decl)
                };
                state.push_declaration(graph_node);
            }
        }
    }

    /// Extract a record declaration.
    fn visit_record(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_csharp_visibility(node, state);
        let docstring = Self::extract_xml_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, CSHARP_ATTRIBUTE_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.declaration(NodeKind::Record, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract a delegate declaration.
    fn visit_delegate(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_csharp_visibility(node, state);
        let (start_line, start_column) = declaration_start(node, CSHARP_ATTRIBUTE_KINDS);
        let signature_text = state
            .node_text(node)
            .trim()
            .trim_end_matches(';')
            .trim()
            .to_string();

        let graph_node = Node {
            start_line,
            start_column,
            signature: Some(signature_text.to_string()),
            visibility,
            ..state.declaration(NodeKind::Delegate, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract an event declaration.
    fn visit_event(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        let name = Self::extract_event_name(state, node).unwrap_or_else(|| {
            // Fallback: parse from text
            text.split_whitespace()
                .last()
                .unwrap_or("<anonymous>")
                .trim_end_matches(';')
                .to_string()
        });

        let visibility = Self::extract_csharp_visibility(node, state);
        let (start_line, start_column) = declaration_start(node, CSHARP_ATTRIBUTE_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature: Some(text.trim().to_string()),
            visibility,
            ..state.declaration(NodeKind::Event, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract attribute lists as `AnnotationUsage` nodes with Annotates edges.
    fn visit_attribute_list(state: &mut ExtractionState, node: TsNode<'_>) {
        // Find the next declaration sibling - that's the declaration this attribute annotates.
        let target_id = Self::find_next_declaration_id(state, node);

        for child in node.children(&mut node.walk()) {
            if child.kind() == "attribute" {
                let attr_name = Self::extract_attribute_name(state, child);
                let start_line = child.start_position().row as u32;
                let qualified_name = format!("{}::@{}", state.qualified_prefix(), attr_name);
                let id = local_node_id(
                    &state.file_path,
                    state.source,
                    &NodeKind::AnnotationUsage,
                    &attr_name,
                    child,
                );

                let graph_node = Node {
                    qualified_name,
                    signature: Some(format!("[{}]", state.node_text(child).trim())),
                    visibility: Visibility::Private,
                    ..state.declaration(NodeKind::AnnotationUsage, attr_name.clone(), child)
                };
                state.nodes.push(graph_node);

                state.push_reference(&id, attr_name, EdgeKind::Annotates, child);

                if let Some(ref tid) = target_id {
                    state.edges.push(Edge {
                        source: id,
                        target: tid.clone(),
                        kind: EdgeKind::Annotates,
                        line: Some(start_line),
                    });
                }
            }
        }
    }

    /// Extract the name of a node by looking for a "name" field child.
    fn extract_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        node.child_by_field_name("name")
            .map(|n| state.node_text(n).to_string())
    }

    /// Try to extract a `qualified_name` child for namespace declarations.
    fn extract_qualified_name_child(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "qualified_name" || child.kind() == "identifier" {
                return Some(state.node_text(child).to_string());
            }
        }
        None
    }

    /// Extract the event name from an event declaration.
    fn extract_event_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        // Try the "name" field first
        if let Some(name_node) = node.child_by_field_name("name") {
            return Some(state.node_text(name_node).to_string());
        }
        // For event_field_declaration, look for variable_declaration > variable_declarator
        for child in node.children(&mut node.walk()) {
            if child.kind() == "variable_declaration" {
                for ic in child.children(&mut child.walk()) {
                    if ic.kind() == "variable_declarator" {
                        if let Some(name_node) = ic.child_by_field_name("name") {
                            return Some(state.node_text(name_node).to_string());
                        }
                        // Try identifier child
                        for dc in ic.children(&mut ic.walk()) {
                            if dc.kind() == "identifier" {
                                return Some(state.node_text(dc).to_string());
                            }
                        }
                        return Some(state.node_text(ic).to_string());
                    }
                }
            }
        }
        None
    }

    /// Extract C# visibility from modifier keywords.
    fn extract_csharp_visibility(node: TsNode<'_>, state: &ExtractionState) -> Visibility {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "modifier" {
                let text = state.node_text(child);
                match text {
                    "public" => return Visibility::Pub,
                    "private" => return Visibility::Private,
                    "internal" => return Visibility::PubCrate,
                    "protected" => return Visibility::PubSuper,
                    _ => {}
                }
            }
        }
        // No modifier -> Private for class members
        Visibility::Private
    }

    /// Check if a node has a specific modifier keyword.
    fn has_modifier(node: TsNode<'_>, state: &ExtractionState, modifier: &str) -> bool {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "modifier" {
                let text = state.node_text(child);
                if text == modifier {
                    return true;
                }
            }
        }
        false
    }

    /// Extract the declaration signature (text from start up to the opening `{`).
    fn extract_declaration_signature(state: &ExtractionState, node: TsNode<'_>) -> String {
        let text = state.node_text(node);
        if let Some(brace_pos) = text.find('{') {
            text[..brace_pos].trim().to_string()
        } else {
            text.trim_end_matches(';').trim().to_string()
        }
    }

    /// Extract XML doc comments (/// ...) preceding a declaration.
    fn extract_xml_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut comments = Vec::new();
        let mut current = node.prev_sibling();
        while let Some(sibling) = current {
            let text = state.node_text(sibling);
            let trimmed = text.trim();
            if trimmed.starts_with("///") {
                comments.push(trimmed.to_string());
                current = sibling.prev_sibling();
            } else if sibling.kind() == "attribute_list" {
                // Skip attribute lists between comments and the declaration
                current = sibling.prev_sibling();
            } else {
                break;
            }
        }

        if comments.is_empty() {
            return None;
        }

        // Comments are collected in reverse order (bottom-up), so reverse them.
        comments.reverse();

        // Clean the comments: strip ///, strip XML tags for clean text.
        let cleaned: Vec<String> = comments
            .iter()
            .map(|line| {
                let stripped = line.strip_prefix("///").unwrap_or(line).trim();
                // Strip XML tags like <summary>, </summary>, <param>, etc.
                Self::strip_xml_tags(stripped)
            })
            .filter(|s| !s.is_empty())
            .collect();

        if cleaned.is_empty() {
            None
        } else {
            Some(cleaned.join("\n").trim().to_string())
        }
    }

    /// Strip XML tags from a string.
    fn strip_xml_tags(s: &str) -> String {
        let mut result = String::new();
        let mut in_tag = false;
        for c in s.chars() {
            if c == '<' {
                in_tag = true;
            } else if c == '>' {
                in_tag = false;
            } else if !in_tag {
                result.push(c);
            }
        }
        result.trim().to_string()
    }

    /// Extract base list (extends/implements) from a type declaration.
    /// For classes, the first base type is Extends, the rest are Implements.
    /// For structs/interfaces, all are Implements.
    fn extract_base_list(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        type_id: &str,
        is_class: bool,
    ) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "base_list" {
                Self::extract_base_types(state, child, type_id, is_class);
            }
        }
    }

    /// Extract types from a `base_list` node.
    fn extract_base_types(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        type_id: &str,
        is_class: bool,
    ) {
        let mut is_first = true;
        for child in node.children(&mut node.walk()) {
            if child.is_named()
                && (child.kind() == "identifier"
                    || child.kind() == "generic_name"
                    || child.kind() == "qualified_name")
            {
                let type_name = state.node_text(child);
                let edge_kind = if is_class && is_first {
                    is_first = false;
                    EdgeKind::Extends
                } else {
                    EdgeKind::Implements
                };

                state.push_reference(type_id, type_name, edge_kind, child);
            }
        }
    }

    /// Extract attributes from a declaration node's `attribute_list` children.
    /// Creates `AnnotationUsage` nodes and Annotates edges pointing to the target declaration.
    fn extract_attributes_from_declaration(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        target_id: &str,
    ) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "attribute_list" => {
                    Self::visit_attribute_list_for_target(state, child, target_id);
                }
                // `#if`/`#elif`/`#else` around an attribute nest its `attribute_list`.
                "preproc_if_in_attribute_list" | "preproc_elif" | "preproc_else" => {
                    Self::extract_attributes_from_declaration(state, child, target_id);
                }
                _ => {}
            }
        }
    }

    /// Visit an `attribute_list` node and create `AnnotationUsage` nodes targeting a known declaration.
    fn visit_attribute_list_for_target(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        target_id: &str,
    ) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "attribute" {
                let attr_name = Self::extract_attribute_name(state, child);
                let start_line = child.start_position().row as u32;
                let qualified_name = format!("{}::@{}", state.qualified_prefix(), attr_name);
                let id = local_node_id(
                    &state.file_path,
                    state.source,
                    &NodeKind::AnnotationUsage,
                    &attr_name,
                    child,
                );

                let graph_node = Node {
                    qualified_name,
                    signature: Some(state.node_text(child).trim().to_string()),
                    ..state.declaration(NodeKind::AnnotationUsage, attr_name, child)
                };
                state.nodes.push(graph_node);

                state.edges.push(Edge {
                    source: id.clone(),
                    target: target_id.to_string(),
                    kind: EdgeKind::Annotates,
                    line: Some(start_line),
                });

                if let Some(parent_id) = state.parent_node_id() {
                    state.edges.push(Edge {
                        source: parent_id.to_string(),
                        target: id,
                        kind: EdgeKind::Contains,
                        line: Some(start_line),
                    });
                }
            }
        }
    }

    /// Extract the attribute name from an attribute node.
    fn extract_attribute_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        if let Some(name_node) = node.child_by_field_name("name") {
            return state.node_text(name_node).to_string();
        }
        // Fallback: find the first named child that is an identifier
        for child in node.children(&mut node.walk()) {
            if child.kind() == "identifier" || child.kind() == "qualified_name" {
                return state.node_text(child).to_string();
            }
        }
        state.node_text(node).trim().to_string()
    }

    /// Find the next declaration sibling after an `attribute_list` and compute its ID.
    fn find_next_declaration_id(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut current = node.next_named_sibling();
        while let Some(sibling) = current {
            match sibling.kind() {
                "attribute_list" => {
                    current = sibling.next_named_sibling();
                }
                "class_declaration"
                | "struct_declaration"
                | "interface_declaration"
                | "enum_declaration"
                | "method_declaration"
                | "constructor_declaration"
                | "property_declaration"
                | "field_declaration"
                | "record_declaration"
                | "record_struct_declaration"
                | "delegate_declaration"
                | "event_declaration"
                | "event_field_declaration" => {
                    let name = Self::extract_name(state, sibling)
                        .unwrap_or_else(|| "<anonymous>".to_string());
                    let kind = match sibling.kind() {
                        "class_declaration" => {
                            if state.class_depth > 0 {
                                NodeKind::InnerClass
                            } else {
                                NodeKind::Class
                            }
                        }
                        "struct_declaration" => NodeKind::Struct,
                        "interface_declaration" => NodeKind::Interface,
                        "enum_declaration" => NodeKind::Enum,
                        "method_declaration" => {
                            if state.class_depth > 0 {
                                NodeKind::Method
                            } else {
                                NodeKind::Function
                            }
                        }
                        "constructor_declaration" => NodeKind::Constructor,
                        "property_declaration" => NodeKind::CSharpProperty,
                        "record_declaration" | "record_struct_declaration" => NodeKind::Record,
                        "delegate_declaration" => NodeKind::Delegate,
                        "event_declaration" | "event_field_declaration" => NodeKind::Event,
                        _ => return None,
                    };
                    return Some(local_node_id(
                        &state.file_path,
                        state.source,
                        &kind,
                        &name,
                        sibling,
                    ));
                }
                _ => return None,
            }
        }
        None
    }

    /// Recursively find `invocation_expression` nodes and create unresolved Calls references.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "invocation_expression" => {
                    let callee_name = Self::extract_invocation_name(state, child);
                    state.push_reference(fn_node_id, callee_name, EdgeKind::Calls, child);
                    Self::extract_call_sites(state, child, fn_node_id);
                }
                "object_creation_expression" => {
                    let type_name = Self::extract_object_creation_type(state, child);
                    state.push_reference(
                        fn_node_id,
                        format!("new {type_name}"),
                        EdgeKind::Calls,
                        child,
                    );
                    Self::extract_call_sites(state, child, fn_node_id);
                }
                // Skip nested declarations.
                "method_declaration" | "constructor_declaration" | "class_declaration" => {}
                _ => {
                    Self::extract_call_sites(state, child, fn_node_id);
                }
            }
        }
    }

    /// Extract the name from an `invocation_expression` node.
    fn extract_invocation_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        // invocation_expression: function + argument_list
        if let Some(func_node) = node.child_by_field_name("function") {
            return state.node_text(func_node).to_string();
        }
        // Fallback: first child
        if let Some(first) = node.child(0)
            && first.kind() != "argument_list"
        {
            return state.node_text(first).to_string();
        }
        state.node_text(node).to_string()
    }

    /// Extract the type name from an `object_creation_expression`.
    fn extract_object_creation_type(state: &ExtractionState, node: TsNode<'_>) -> String {
        if let Some(type_node) = node.child_by_field_name("type") {
            return state.node_text(type_node).to_string();
        }
        // Fallback: look for type identifier children.
        for child in node.children(&mut node.walk()) {
            if child.is_named()
                && (child.kind() == "identifier"
                    || child.kind() == "generic_name"
                    || child.kind() == "qualified_name")
            {
                return state.node_text(child).to_string();
            }
        }
        "<unknown>".to_string()
    }
}

impl crate::LanguageExtractor for CSharpExtractor {
    fn extensions(&self) -> &[&str] {
        &["cs"]
    }

    fn language_name(&self) -> &'static str {
        "C#"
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        incremental::ParseChangedRange,
        parsed_extraction::{ParsedExtractionDisposition, ParsedExtractionScope},
    };

    #[test]
    fn parsed_extraction_limits_csharp_to_changed_top_level_declaration() {
        let source = "class Untouched {}\n\nclass Edited {}\n";
        let tree = crate::ts_provider::parse_extractor_source("c_sharp", "C#", source)
            .expect("parse C# source");
        let root = tree.root_node();
        let mut cursor = root.walk();
        let edited = root
            .children(&mut cursor)
            .find(|node| {
                node.kind() == "class_declaration"
                    && source[node.start_byte()..node.end_byte()].contains("Edited")
            })
            .expect("edited top-level C# declaration");
        let range = ParseChangedRange {
            start_byte: edited.start_byte().saturating_add(1),
            end_byte: edited.end_byte().saturating_sub(1),
            start_position: edited.start_position().into(),
            end_position: edited.end_position().into(),
        };

        let extracted = crate::LanguageExtractor::extract_parsed_artifact_prepared(
            &CSharpExtractor,
            "Sample.cs",
            source,
            source,
            &tree,
            ParsedExtractionScope::ChangedRegions(&[range]),
        );

        assert_eq!(
            extracted.disposition,
            ParsedExtractionDisposition::ChangedRegions
        );
        assert_eq!(extracted.metrics.visited_top_level_nodes, 1);
        assert_eq!(
            extracted.metrics.visited_bytes,
            edited.end_byte() - edited.start_byte()
        );
        let classes = extracted
            .artifact
            .result
            .nodes
            .iter()
            .filter(|node| node.kind == NodeKind::Class)
            .map(|node| node.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(classes, vec!["Edited"]);
    }
}
