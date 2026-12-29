/// Tree-sitter based VB.NET source code extractor.
///
/// Parses VB.NET source files and emits nodes and edges for the code graph.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::complexity::{ComplexityConfig, count_complexity};
use crate::types::{EdgeKind, Node, NodeKind, UnresolvedRef, Visibility};

/// Complexity configuration for VB.NET.
pub static VBNET_COMPLEXITY: ComplexityConfig = ComplexityConfig {
    branch_types: &[
        "if_statement",
        "select_case_statement",
        "case_clause",
        "catch_clause",
    ],
    loop_types: &[
        "for_statement",
        "for_each_statement",
        "while_statement",
        "do_statement",
    ],
    return_types: &[
        "return_statement",
        "exit_statement",
        "continue_statement",
        "throw_statement",
    ],
    nesting_types: &["statement"],
    unsafe_types: &[],
    unchecked_types: &[],
    unchecked_methods: &[],
    call_expression_types: &["invocation"],
    call_method_field: "target",
    assertion_names: &["Assert", "AreEqual", "IsTrue", "IsFalse"],
    macro_invocation_types: &[],
};

/// Extracts code graph nodes and edges from VB.NET source files using tree-sitter.
pub struct VbNetExtractor;

impl VbNetExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "imports_statement" => Self::visit_imports(state, node),
            "type_declaration" => Self::visit_type_declaration(state, node),
            "ERROR" => Self::visit_error_node(state, node),
            _ => {
                Self::visit_children(state, node);
            }
        }
    }

    /// Visit a `type_declaration` node and dispatch to the inner block type.
    fn visit_type_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        let docstring = Self::extract_xml_docstring(state, node);

        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "class_block" => Self::visit_class(state, child, docstring.clone()),
                "structure_block" => Self::visit_member_block(
                    state,
                    child,
                    docstring.clone(),
                    NodeKind::Struct,
                    "Structure",
                ),
                "interface_block" => Self::visit_member_block(
                    state,
                    child,
                    docstring.clone(),
                    NodeKind::Interface,
                    "Interface",
                ),
                "enum_block" => Self::visit_enum(state, child, docstring.clone()),
                "module_block" => Self::visit_member_block(
                    state,
                    child,
                    docstring.clone(),
                    NodeKind::Module,
                    "Module",
                ),
                _ => {}
            }
        }
    }

    /// Handle ERROR nodes that may be top-level `Const` declarations.
    fn visit_error_node(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        let trimmed = text.trim();

        // Check if this looks like a Const declaration: "Const NAME As TYPE = VALUE"
        if trimmed.starts_with("Const ")
            || trimmed.starts_with("Public Const ")
            || trimmed.starts_with("Private Const ")
        {
            let after_const = if let Some(rest) = trimmed.strip_prefix("Public Const ") {
                rest
            } else if let Some(rest) = trimmed.strip_prefix("Private Const ") {
                rest
            } else {
                trimmed.strip_prefix("Const ").unwrap_or(trimmed)
            };

            let name = after_const
                .split_whitespace()
                .next()
                .unwrap_or("<anonymous>")
                .to_string();

            let docstring = Self::extract_xml_docstring(state, node);

            let visibility = if trimmed.starts_with("Private ") {
                Visibility::Private
            } else if trimmed.starts_with("Public ") {
                Visibility::Pub
            } else {
                Visibility::Private
            };

            let graph_node = Node {
                signature: Some(trimmed.to_string()),
                docstring,
                visibility,
                ..state.declaration(NodeKind::Const, name, node)
            };
            state.push_declaration(graph_node);
        }
    }

    /// Extract an imports statement as a Use node.
    fn visit_imports(state: &mut ExtractionState, node: TsNode<'_>) {
        let path = node.child_by_field_name("namespace").map_or_else(
            || {
                let text = state.node_text(node);
                text.trim()
                    .strip_prefix("Imports ")
                    .unwrap_or(text)
                    .trim()
                    .to_string()
            },
            |n| state.node_text(n).to_string(),
        );

        let graph_node = Node {
            signature: Some(state.node_text(node).trim().to_string()),
            visibility: Visibility::Private,
            ..state.declaration(NodeKind::Use, path.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.push_reference(&id, path, EdgeKind::Uses, node);
    }

    /// Extract a `class_block` declaration.
    fn visit_class(state: &mut ExtractionState, node: TsNode<'_>, docstring: Option<String>) {
        let name =
            Self::extract_block_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());

        let kind = if state.class_depth > 0 {
            NodeKind::InnerClass
        } else {
            NodeKind::Class
        };

        let signature = Some(Self::extract_block_signature(state, node, "Class"));

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(kind, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(type_decl) = node.parent() {
            Self::extract_annotations_from_prev_siblings(state, type_decl, &id);
        }

        Self::extract_inherits_implements(state, node, &id);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        Self::visit_block_children(state, node);
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract a `structure_block`, `interface_block`, or `module_block`
    /// declaration as a node of `kind`; `keyword` heads the signature.
    fn visit_member_block(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        docstring: Option<String>,
        kind: NodeKind,
        keyword: &str,
    ) {
        let name =
            Self::extract_block_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let signature = Some(Self::extract_block_signature(state, node, keyword));

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(kind, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        Self::visit_block_children(state, node);
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract an `enum_block` declaration with its members.
    fn visit_enum(state: &mut ExtractionState, node: TsNode<'_>, docstring: Option<String>) {
        let name =
            Self::extract_block_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());

        let graph_node = Node {
            signature: Some(format!("Enum {name}")),
            docstring,
            ..state.declaration(NodeKind::Enum, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        Self::extract_enum_members(state, node);
        state.node_stack.pop();
    }

    /// Visit the children of a block node (`class_block`, `structure_block`, etc.),
    /// dispatching to the appropriate handler for each child.
    fn visit_block_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "method_declaration" => Self::visit_method(state, child),
                "constructor_declaration" => Self::visit_constructor(state, child),
                "property_declaration" => Self::visit_property(state, child),
                "field_declaration" => Self::visit_field(state, child),
                "type_declaration" => Self::visit_type_declaration(state, child),
                _ => {}
            }
        }
    }

    /// Extract a method declaration (Sub or Function).
    fn visit_method(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_vbnet_visibility(node, state);

        // If inside a class/struct/module, it's a Method; otherwise Function
        let kind = if state.class_depth > 0 {
            NodeKind::Method
        } else {
            NodeKind::Function
        };

        let metrics = count_complexity(node, &VBNET_COMPLEXITY, state.source);
        let signature = Self::extract_method_signature(state, node);

        let graph_node = Node {
            signature,
            visibility,
            ..state.measured_declaration(kind, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_annotations_from_children(state, node, &id);

        Self::extract_call_sites_from_children(state, node, &id);
    }

    /// Extract a constructor declaration (Sub New).
    fn visit_constructor(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = "New".to_string();
        let visibility = Self::extract_vbnet_visibility(node, state);
        let metrics = count_complexity(node, &VBNET_COMPLEXITY, state.source);

        let sig_text = state.node_text(node);
        let signature = sig_text.lines().next().map(|l| l.trim().to_string());

        let graph_node = Node {
            signature,
            visibility,
            ..state.measured_declaration(NodeKind::Constructor, name, node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_call_sites_from_children(state, node, &id);
    }

    /// Extract a property declaration.
    fn visit_property(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_vbnet_visibility(node, state);

        let type_str = Self::extract_as_clause_type(state, node);
        let sig = if let Some(t) = &type_str {
            format!("Property {name} As {t}")
        } else {
            format!("Property {name}")
        };

        let graph_node = Node {
            signature: Some(sig),
            visibility,
            ..state.declaration(NodeKind::Property, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a field declaration.
    fn visit_field(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        let trimmed = text.trim();

        // Skip Inherits/Implements lines that the grammar mis-parses as field_declaration.
        if trimmed.starts_with("Inherits")
            || trimmed.starts_with("erializable")
            || trimmed.starts_with("Implements")
        {
            return;
        }

        let visibility = Self::extract_vbnet_visibility(node, state);

        // Look for variable_declarator children.
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "variable_declarator" {
                    let field_name = child.child_by_field_name("name").map_or_else(
                        || {
                            // Try direct identifier child
                            for ic in child.children(&mut child.walk()) {
                                if ic.kind() == "identifier" {
                                    return state.node_text(ic).to_string();
                                }
                            }
                            state.node_text(child).to_string()
                        },
                        |n| state.node_text(n).to_string(),
                    );

                    // Skip field names that look like mis-parsed Inherits/Implements
                    if field_name == "Inherits" || field_name.starts_with("erializable") {
                        continue;
                    }

                    let graph_node = Node {
                        signature: Some(trimmed.to_string()),
                        visibility: visibility.clone(),
                        ..state.declaration(NodeKind::Field, field_name, node)
                    };
                    state.push_declaration(graph_node);
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Extract enum members from an `enum_block`.
    fn extract_enum_members(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "enum_member" {
                Self::extract_single_enum_member(state, child);
            }
        }
    }

    /// Extract a single enum member as an `EnumVariant` node.
    fn extract_single_enum_member(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node.child_by_field_name("name").map_or_else(
            || {
                // Fallback: try identifier child
                for child in node.children(&mut node.walk()) {
                    if child.kind() == "identifier" {
                        return state.node_text(child).to_string();
                    }
                }
                "<anonymous>".to_string()
            },
            |n| state.node_text(n).to_string(),
        );

        let graph_node = Node {
            signature: Some(state.node_text(node).trim().to_string()),
            ..state.declaration(NodeKind::EnumVariant, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract the name from a block node (`class_block`, etc.) via the first identifier child.
    fn extract_block_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        // Block nodes in VB.NET grammar use `name` field
        if let Some(name_node) = node.child_by_field_name("name") {
            return Some(state.node_text(name_node).to_string());
        }
        // Fallback: find first identifier child
        for child in node.children(&mut node.walk()) {
            if child.kind() == "identifier" {
                return Some(state.node_text(child).to_string());
            }
        }
        None
    }

    /// Extract the name from a node via its "name" field.
    fn extract_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        if let Some(name_node) = node.child_by_field_name("name") {
            return Some(state.node_text(name_node).to_string());
        }
        // Fallback: first identifier child
        for child in node.children(&mut node.walk()) {
            if child.kind() == "identifier" {
                return Some(state.node_text(child).to_string());
            }
        }
        None
    }

    /// Extract a simple block signature like "Class Foo" or "Module Bar".
    fn extract_block_signature(state: &ExtractionState, node: TsNode<'_>, keyword: &str) -> String {
        let text = state.node_text(node);
        // Take the first line which contains the declaration keyword and name.
        let first_line = text.lines().next().unwrap_or("").trim();
        if first_line.is_empty() {
            format!(
                "{} {}",
                keyword,
                Self::extract_block_name(state, node).unwrap_or_default()
            )
        } else {
            first_line.to_string()
        }
    }

    /// Extract the method signature (first line of the method declaration).
    fn extract_method_signature(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        text.lines().next().map(|l| l.trim().to_string())
    }

    /// Extract the type from an `as_clause` child.
    fn extract_as_clause_type(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "as_clause" {
                // The as_clause contains "As" keyword and a type node
                if let Some(type_node) = child.child_by_field_name("type") {
                    return Some(state.node_text(type_node).to_string());
                }
                // Fallback: get type child
                for ic in child.children(&mut child.walk()) {
                    if ic.kind() == "type" {
                        return Some(state.node_text(ic).to_string());
                    }
                }
            }
        }
        None
    }

    /// Extract VB.NET visibility from modifier keywords.
    fn extract_vbnet_visibility(node: TsNode<'_>, state: &ExtractionState) -> Visibility {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "modifiers" {
                // Look inside modifiers for individual modifier nodes
                for mc in child.children(&mut child.walk()) {
                    if mc.kind() == "modifier" {
                        let text = state.node_text(mc);
                        match text {
                            "Public" => return Visibility::Pub,
                            "Private" => return Visibility::Private,
                            "Friend" => return Visibility::PubCrate,
                            "Protected" => return Visibility::PubSuper,
                            _ => {}
                        }
                    }
                }
            }
        }
        // No modifier -> Private for class members
        Visibility::Private
    }

    /// Extract Inherits and Implements references from the text of a class block.
    /// The VB.NET tree-sitter grammar mis-parses these as `field_declaration/ERROR`,
    /// so we do text-based extraction from the full block text.
    fn extract_inherits_implements(state: &mut ExtractionState, node: TsNode<'_>, class_id: &str) {
        let text = state.node_text(node);
        let base_line = node.start_position().row as u32;

        for (i, line) in text.lines().enumerate() {
            let trimmed = line.trim();
            if let Some(base_type) = trimmed.strip_prefix("Inherits ") {
                let base_type = base_type.trim();
                if !base_type.is_empty() {
                    state.unresolved_refs.push(UnresolvedRef {
                        from_node_id: class_id.to_string(),
                        reference_name: base_type.to_string(),
                        reference_kind: EdgeKind::Extends,
                        line: base_line + i as u32,
                        column: 0,
                        file_path: state.file_path.clone(),
                        unmodeled_import: None,
                        argument_count: None,
                    });
                }
            } else if let Some(iface_list) = trimmed.strip_prefix("Implements ") {
                // Can be comma-separated: "Implements IFoo, IBar"
                for iface in iface_list.split(',') {
                    let iface = iface.trim();
                    if !iface.is_empty() {
                        state.unresolved_refs.push(UnresolvedRef {
                            from_node_id: class_id.to_string(),
                            reference_name: iface.to_string(),
                            reference_kind: EdgeKind::Implements,
                            line: base_line + i as u32,
                            column: 0,
                            file_path: state.file_path.clone(),
                            unmodeled_import: None,
                            argument_count: None,
                        });
                    }
                }
            }
        }
    }

    /// Extract XML doc comments (''' ...) preceding a declaration.
    fn extract_xml_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut comments = Vec::new();
        let mut current = node.prev_sibling();
        while let Some(sibling) = current {
            let kind = sibling.kind();
            if kind == "comment" {
                let text = state.node_text(sibling);
                let trimmed = text.trim();
                if trimmed.starts_with("'''") {
                    comments.push(trimmed.to_string());
                    current = sibling.prev_sibling();
                } else {
                    break;
                }
            } else if kind == "blank_line" {
                // Skip blank lines between doc comments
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

        // Clean the comments: strip ''', strip XML tags for clean text.
        let cleaned: Vec<String> = comments
            .iter()
            .map(|line| {
                let stripped = line.strip_prefix("'''").unwrap_or(line).trim();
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

    /// Recursively find invocation nodes and create unresolved Calls references.
    fn extract_call_sites_from_children(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        fn_node_id: &str,
    ) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "invocation" => {
                    let callee_name = Self::extract_invocation_name(state, child);
                    state.push_reference(fn_node_id, callee_name, EdgeKind::Calls, child);
                    Self::extract_call_sites_from_children(state, child, fn_node_id);
                }
                // Skip nested declarations.
                "method_declaration" | "constructor_declaration" | "class_block" => {}
                _ => {
                    Self::extract_call_sites_from_children(state, child, fn_node_id);
                }
            }
        }
    }

    /// Extract the name from an invocation node.
    fn extract_invocation_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        if let Some(target) = node.child_by_field_name("target") {
            return state.node_text(target).to_string();
        }
        // Fallback: first child
        if let Some(first) = node.child(0)
            && first.kind() != "argument_list"
        {
            return state.node_text(first).to_string();
        }
        state.node_text(node).to_string()
    }

    /// Extract VB.NET attributes from a node's children (for methods,
    /// constructors, properties) and create `AnnotationUsage` nodes and
    /// Annotates edges.
    ///
    /// VB.NET attributes appear as `attribute_block` children containing
    /// `attribute` nodes with `identifier` name children.
    fn extract_annotations_from_children(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        target_id: &str,
    ) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "attribute_block" {
                Self::extract_annotations_from_block(state, child, target_id);
            }
        }
    }

    /// Extract VB.NET attributes from previous siblings (for classes, structs,
    /// etc. where `attribute_block` appears before the `type_declaration`).
    fn extract_annotations_from_prev_siblings(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        target_id: &str,
    ) {
        let mut sibling = node.prev_sibling();
        while let Some(sib) = sibling {
            if sib.kind() == "attribute_block" {
                Self::extract_annotations_from_block(state, sib, target_id);
            } else if sib.kind() != "blank_line" && sib.kind() != "comment" {
                // Stop if we hit a non-attribute, non-whitespace sibling.
                break;
            }
            sibling = sib.prev_sibling();
        }
    }

    /// Walk an `attribute_block` node to create `AnnotationUsage` nodes.
    fn extract_annotations_from_block(
        state: &mut ExtractionState,
        attr_block: TsNode<'_>,
        target_id: &str,
    ) {
        for child in attr_block.children(&mut attr_block.walk()) {
            if child.kind() == "attribute" {
                let attr_name = Self::extract_vb_attribute_name(state, child);
                let signature = format!("<{}>", state.node_text(child).trim());
                state.push_annotation(attr_name, signature, child, target_id);
            }
        }
    }

    /// Extract the name from a VB.NET attribute node.
    fn extract_vb_attribute_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "identifier" || child.kind() == "qualified_name" {
                return state.node_text(child).to_string();
            }
        }
        // Fallback: text before '('
        let text = state.node_text(node);
        text.split('(').next().unwrap_or(text).trim().to_string()
    }
}

impl crate::LanguageExtractor for VbNetExtractor {
    fn extensions(&self) -> &[&str] {
        &["vb"]
    }

    fn language_name(&self) -> &'static str {
        "VB.NET"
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
