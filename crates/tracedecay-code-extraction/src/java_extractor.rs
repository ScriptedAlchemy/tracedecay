/// Tree-sitter based Java source code extractor.
///
/// Parses Java source files and emits nodes and edges for the code graph.
use std::time::Instant;

use tree_sitter::{Node as TsNode, Tree};

use crate::common::{declaration_start, local_node_id};
use crate::extraction_artifact::{
    CallableArityV1, ExtractedCallableArityV1, ExtractedImportEvidenceV1, ExtractionArtifactV1,
    ImportBindingV1, ImportNamespaceV1,
};
use crate::types::{Edge, EdgeKind, Node, NodeKind, UnresolvedRef, Visibility};
use crate::{
    annotations::scan_children_for_annotation_kinds,
    complexity::{JAVA_COMPLEXITY, count_complexity},
    traversal::has_direct_child_kind,
};

/// Annotation nodes a Java declaration's `modifiers` may lead with.
const JAVA_ANNOTATION_KINDS: &[&str] = &["marker_annotation", "annotation"];

/// Extracts code graph nodes and edges from Java source files using tree-sitter.
pub struct JavaExtractor;

type ExtractionState<'s> = crate::common::ExtractionState<'s, JavaState>;

/// What the java walk tracks beyond the shared state.
#[derive(Default)]
struct JavaState {
    callable_arities: Vec<ExtractedCallableArityV1>,
    /// Track whether we are inside an interface (for abstract method detection).
    inside_interface: bool,
}

impl JavaExtractor {
    fn extract_tree(
        file_path: &str,
        source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        let start = Instant::now();
        let mut state = ExtractionState::new(file_path, source);
        let mut imports = Vec::new();

        state.open_file(source, tree);

        let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |child| {
            Self::visit_node(&mut state, child);
            if child.kind() == "import_declaration" {
                Self::import_evidence(&mut state, &mut imports, child);
            }
        });

        state.node_stack.pop();

        let callable_arities = std::mem::take(&mut state.language.callable_arities);
        let mut artifact = ExtractionArtifactV1::with_imports(state.into_result(start), imports);
        artifact.callable_arities = callable_arities;
        crate::parsed_extraction::ParsedExtractionArtifactV1::complete(artifact, scope, metrics)
    }

    /// `import a.b.C;` binds type `C` from package `a.b`; `import static
    /// a.b.C.m;` binds member `m` of class `a.b.C`; `.*` imports are globs.
    fn import_evidence(
        state: &mut ExtractionState,
        imports: &mut Vec<ExtractedImportEvidenceV1>,
        node: TsNode<'_>,
    ) {
        let mut cursor = node.walk();
        let children = node.children(&mut cursor).collect::<Vec<_>>();
        let Some(name) = children
            .iter()
            .find(|child| matches!(child.kind(), "scoped_identifier" | "identifier"))
        else {
            return;
        };
        let path = state.node_text(*name);
        let is_static = children.iter().any(|child| child.kind() == "static");
        let namespace = if is_static {
            ImportNamespaceV1::Value
        } else {
            ImportNamespaceV1::Type
        };
        let (module, binding) = if children.iter().any(|child| child.kind() == "asterisk") {
            (path, ImportBindingV1::Glob)
        } else {
            let Some((module, imported)) = path.rsplit_once('.') else {
                return;
            };
            (
                module,
                ImportBindingV1::Named {
                    imported,
                    local: imported,
                },
            )
        };
        match ExtractedImportEvidenceV1::private_binding(
            &state.file_path,
            "java",
            module,
            binding,
            namespace,
            node,
        ) {
            Ok(row) => imports.push(row),
            Err(error) => state.errors.push(error),
        }
    }

    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "package_declaration" => Self::visit_package(state, node),
            "import_declaration" => Self::visit_import(state, node),
            "class_declaration" => Self::visit_class(state, node),
            "interface_declaration" => Self::visit_interface(state, node),
            "enum_declaration" => Self::visit_enum(state, node),
            "annotation_type_declaration" => Self::visit_annotation_type(state, node),
            "method_declaration" => Self::visit_method(state, node),
            "constructor_declaration" => Self::visit_constructor(state, node),
            "field_declaration" => Self::visit_field(state, node),
            "static_initializer" => Self::visit_static_initializer(state, node),
            "marker_annotation" | "annotation" => {
                // Annotations at the top level (not inside modifiers) are visited here.
                // But most annotations are inside modifiers of declarations; those are
                // handled in the declaration visitors directly.
            }
            _ => {
                Self::visit_children(state, node);
            }
        }
    }

    /// Extract a package declaration.
    fn visit_package(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        // Package text is like "package com.example.app;"
        let pkg_name = text
            .trim()
            .strip_prefix("package ")
            .unwrap_or(text)
            .trim_end_matches(';')
            .trim()
            .to_string();

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Package, pkg_name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract an import declaration as a Use node.
    fn visit_import(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        // Strip "import " prefix, optional "static ", and trailing ";"
        let path = text
            .trim()
            .strip_prefix("import ")
            .unwrap_or(text)
            .trim()
            .strip_prefix("static ")
            .unwrap_or(text.trim().strip_prefix("import ").unwrap_or(text).trim())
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
        let visibility = Self::extract_java_visibility(node, state);
        let docstring = Self::extract_java_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, JAVA_ANNOTATION_KINDS);

        // Determine if this is an inner class or a top-level class.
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

        Self::extract_superclass(state, node, &id);
        Self::extract_super_interfaces(state, node, &id);

        Self::extract_type_parameters(state, node, &id);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract an interface declaration.
    fn visit_interface(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_java_visibility(node, state);
        let docstring = Self::extract_java_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, JAVA_ANNOTATION_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.declaration(NodeKind::Interface, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_type_parameters(state, node, &id);

        // Methods inside an interface with no block are AbstractMethod.
        let prev_inside_interface = state.language.inside_interface;
        state.language.inside_interface = true;
        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
        state.language.inside_interface = prev_inside_interface;
    }

    /// Extract an enum declaration with its constants.
    fn visit_enum(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_java_visibility(node, state);
        let docstring = Self::extract_java_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, JAVA_ANNOTATION_KINDS);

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
            Self::extract_enum_constants(state, body);
        }
        state.node_stack.pop();
    }

    /// Extract enum constants from an `enum_body` node.
    fn extract_enum_constants(state: &mut ExtractionState, body: TsNode<'_>) {
        for child in body.children(&mut body.walk()) {
            if child.kind() == "enum_constant" {
                Self::extract_single_enum_constant(state, child);
            }
        }
    }

    /// Extract a single enum constant as an `EnumVariant` node.
    fn extract_single_enum_constant(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let (start_line, start_column) = declaration_start(node, JAVA_ANNOTATION_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature: Some(state.node_text(node).trim().to_string()),
            ..state.declaration(NodeKind::EnumVariant, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract an annotation type declaration (@interface).
    fn visit_annotation_type(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_java_visibility(node, state);
        let docstring = Self::extract_java_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, JAVA_ANNOTATION_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.declaration(NodeKind::Annotation, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a method declaration.
    fn visit_method(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_java_visibility(node, state);
        let docstring = Self::extract_java_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, JAVA_ANNOTATION_KINDS);

        // Determine if this is an abstract method.
        // A method is abstract if:
        //   1. It has the `abstract` modifier, or
        //   2. It is in an interface and has no body (no `block` child).
        let has_abstract_modifier = Self::has_modifier(node, state, "abstract");
        let has_body =
            node.child_by_field_name("body").is_some() || has_direct_child_kind(node, "block");
        let is_abstract = has_abstract_modifier || (state.language.inside_interface && !has_body);

        let kind = if is_abstract {
            NodeKind::AbstractMethod
        } else {
            NodeKind::Method
        };

        let id = local_node_id(&state.file_path, state.source, &kind, &name, node);
        let metrics = count_complexity(node, &JAVA_COMPLEXITY, state.source);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.measured_declaration(kind, name, node, metrics)
        };
        state.nodes.push(graph_node);
        Self::record_arity(state, node, &id);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        Self::extract_annotations_from_modifiers(state, node, &id);

        Self::extract_type_refs(state, node, &id);

        if has_body {
            Self::extract_call_sites(state, node, &id);
        }
    }

    /// Extract a constructor declaration.
    fn visit_constructor(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_java_visibility(node, state);
        let docstring = Self::extract_java_docstring(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, JAVA_ANNOTATION_KINDS);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Constructor,
            &name,
            node,
        );
        let metrics = count_complexity(node, &JAVA_COMPLEXITY, state.source);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.measured_declaration(NodeKind::Constructor, name, node, metrics)
        };
        state.nodes.push(graph_node);
        Self::record_arity(state, node, &id);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        Self::extract_type_refs(state, node, &id);

        Self::extract_call_sites(state, node, &id);
    }

    /// Record the parameter list of a method or constructor declaration.
    /// A receiver parameter (`Outer this`) is no argument.
    fn record_arity(state: &mut ExtractionState, node: TsNode<'_>, node_id: &str) {
        let Some(parameters) = node.child_by_field_name("parameters") else {
            return;
        };
        let mut cursor = parameters.walk();
        let kinds = parameters
            .named_children(&mut cursor)
            .map(|parameter| parameter.kind())
            .filter(|kind| matches!(*kind, "formal_parameter" | "spread_parameter"))
            .collect::<Vec<_>>();
        state
            .language
            .callable_arities
            .push(ExtractedCallableArityV1 {
                node_id: node_id.to_owned(),
                arity: CallableArityV1 {
                    parameters: kinds.len() as u32,
                    variadic: kinds.last() == Some(&"spread_parameter"),
                },
            });
    }

    /// Arguments a call passes; `None` without a parsed argument list.
    fn argument_count(node: TsNode<'_>) -> Option<u32> {
        let arguments = node
            .child_by_field_name("arguments")
            .filter(|arguments| !arguments.has_error())?;
        let mut cursor = arguments.walk();
        let count = arguments
            .named_children(&mut cursor)
            .filter(|argument| !argument.is_extra())
            .count();
        Some(count as u32)
    }

    /// Extract field declarations. Each `variable_declarator` in the field becomes a Field node.
    fn visit_field(state: &mut ExtractionState, node: TsNode<'_>) {
        let visibility = Self::extract_java_visibility(node, state);
        let (start_line, start_column) = declaration_start(node, JAVA_ANNOTATION_KINDS);
        let signature_text = state.node_text(node).trim().to_string();

        // Iterate over variable_declarator children to extract each field name.
        for child in node.children(&mut node.walk()) {
            if child.kind() == "variable_declarator" {
                // The variable_declarator contains an identifier as its "name" field.
                let field_name = child.child_by_field_name("name").map_or_else(
                    || {
                        Self::extract_name(state, child)
                            .unwrap_or_else(|| "<anonymous>".to_string())
                    },
                    |n| state.node_text(n).to_string(),
                );

                let graph_node = Node {
                    start_line,
                    start_column,
                    signature: Some(signature_text.clone()),
                    visibility: visibility.clone(),
                    ..state.declaration(NodeKind::Field, field_name, node)
                };
                state.push_declaration(graph_node);
            }
        }
    }

    /// Extract a static initializer block.
    fn visit_static_initializer(state: &mut ExtractionState, node: TsNode<'_>) {
        let start_line = node.start_position().row as u32;
        let name = format!("<static_init>:{start_line}");

        let graph_node = Node {
            signature: Some("static { ... }".to_string()),
            visibility: Visibility::Private,
            ..state.declaration(NodeKind::InitBlock, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract the name of a node by looking for a "name" field child.
    fn extract_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        node.child_by_field_name("name")
            .map(|n| state.node_text(n).to_string())
    }

    /// Extract Java visibility from modifiers child.
    fn extract_java_visibility(node: TsNode<'_>, state: &ExtractionState) -> Visibility {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "modifiers" {
                let text = state.node_text(child);
                if text.contains("public") {
                    return Visibility::Pub;
                } else if text.contains("protected") {
                    return Visibility::PubCrate;
                } else if text.contains("private") {
                    return Visibility::Private;
                }
                // No access modifier → package-private, map to Private.
                return Visibility::Private;
            }
        }
        // No modifiers at all → package-private, map to Private.
        Visibility::Private
    }

    fn has_modifier(node: TsNode<'_>, state: &ExtractionState, modifier: &str) -> bool {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "modifiers" {
                let text = state.node_text(child);
                return text.split_whitespace().any(|w| w == modifier);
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
            // For declarations without a body (e.g., abstract methods ending with `;`).
            text.trim_end_matches(';').trim().to_string()
        }
    }

    /// Extract Java-style doc comments (/** ... */) preceding a declaration.
    fn extract_java_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut current = node.prev_named_sibling();
        while let Some(sibling) = current {
            match sibling.kind() {
                "block_comment" => {
                    let text = state.node_text(sibling);
                    if text.starts_with("/**") {
                        return Some(Self::clean_javadoc(text));
                    }
                    // Skip non-javadoc block comments.
                    current = sibling.prev_named_sibling();
                }
                "line_comment" => {
                    current = sibling.prev_named_sibling();
                }
                _ => break,
            }
        }
        None
    }

    /// Clean a Javadoc comment block, stripping the /** and */ markers and leading * on each line.
    fn clean_javadoc(comment: &str) -> String {
        let trimmed = comment.trim();
        let inner = if trimmed.starts_with("/**") && trimmed.ends_with("*/") {
            if trimmed.len() >= 5 {
                &trimmed[3..trimmed.len() - 2]
            } else {
                "" // Handles "/**/"
            }
        } else {
            trimmed
        };

        inner
            .lines()
            .map(|line| {
                let l = line.trim();
                l.strip_prefix("* ")
                    .or_else(|| l.strip_prefix('*'))
                    .unwrap_or(l)
            })
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_string()
    }

    /// Extract superclass (extends) from a `class_declaration`.
    fn extract_superclass(state: &mut ExtractionState, node: TsNode<'_>, class_id: &str) {
        // In tree-sitter-java, `superclass` is a named child of class_declaration.
        for child in node.children(&mut node.walk()) {
            if child.kind() == "superclass" {
                // The superclass node contains the type identifier.
                for inner_child in child.children(&mut child.walk()) {
                    if inner_child.is_named()
                        && inner_child.kind() != "extends"
                        && inner_child.kind() != "superclass"
                    {
                        let type_name = state.node_text(inner_child);
                        state.push_reference(class_id, type_name, EdgeKind::Extends, inner_child);
                        break;
                    }
                }
            }
        }
    }

    /// Extract `super_interfaces` (implements) from a `class_declaration`.
    fn extract_super_interfaces(state: &mut ExtractionState, node: TsNode<'_>, class_id: &str) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "super_interfaces" {
                // Inside super_interfaces there is a type_list containing type_identifiers.
                Self::extract_type_list_as_implements(state, child, class_id);
            }
        }
    }

    /// Extract types from a `type_list` as Implements unresolved refs.
    fn extract_type_list_as_implements(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        class_id: &str,
    ) {
        for child in node.children(&mut node.walk()) {
            if child.is_named()
                && (child.kind() == "type_identifier" || child.kind() == "generic_type")
            {
                let type_name = state.node_text(child);
                state.push_reference(class_id, type_name, EdgeKind::Implements, child);
            } else if child.kind() == "type_list" {
                Self::extract_type_list_as_implements(state, child, class_id);
            }
        }
    }

    /// Extract type parameters (generics) from a declaration.
    fn extract_type_parameters(state: &mut ExtractionState, node: TsNode<'_>, parent_id: &str) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "type_parameters" {
                Self::extract_type_params_from_list(state, child, parent_id);
            }
        }
    }

    /// Extract individual `type_parameter` nodes from a `type_parameters` node.
    fn extract_type_params_from_list(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        parent_id: &str,
    ) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "type_parameter" {
                let param_name = state.node_text(child);
                // Extract just the type name (first identifier).
                let name = param_name.split_whitespace().next().unwrap_or(param_name);
                let start_line = child.start_position().row as u32;
                let id = local_node_id(
                    &state.file_path,
                    state.source,
                    &NodeKind::GenericParam,
                    name,
                    child,
                );

                let graph_node = Node {
                    signature: Some(param_name.trim().to_string()),
                    visibility: Visibility::Private,
                    ..state.declaration(NodeKind::GenericParam, name, child)
                };
                state.nodes.push(graph_node);

                state.edges.push(Edge {
                    source: parent_id.to_string(),
                    target: id,
                    kind: EdgeKind::Contains,
                    line: Some(start_line),
                });
            }
        }
    }

    /// Extract annotations from the modifiers of a declaration and create
    /// `AnnotationUsage` nodes and Annotates edges/refs.
    fn extract_annotations_from_modifiers(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        target_id: &str,
    ) {
        scan_children_for_annotation_kinds(node, JAVA_ANNOTATION_KINDS, |child| {
            let name = Self::extract_annotation_name(state, child);
            let signature = state.node_text(child).trim().to_string();
            state.push_annotation(name, signature, child, target_id);
        });
    }

    /// Extract the name from an annotation node (e.g., "Override" from "@Override").
    fn extract_annotation_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        // Annotation nodes have a child that is the name (identifier or scoped_identifier).
        for child in node.children(&mut node.walk()) {
            if child.is_named()
                && (child.kind() == "identifier" || child.kind() == "scoped_identifier")
            {
                return state.node_text(child).to_string();
            }
        }
        // Fallback: extract from text.
        let text = state.node_text(node);
        text.trim_start_matches('@').to_string()
    }

    /// Extract type references from parameter types and return type.
    ///
    /// In Java, `formal_parameter` children contain a `type_identifier` (or
    /// `generic_type` wrapping one). The method's return type also appears as a
    /// `type_identifier` direct child.
    fn extract_type_refs(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        let java_builtins: &[&str] = &[
            "void",
            "int",
            "long",
            "short",
            "byte",
            "char",
            "float",
            "double",
            "boolean",
            "String",
            "Object",
            "Integer",
            "Long",
            "Short",
            "Byte",
            "Character",
            "Float",
            "Double",
            "Boolean",
            "Void",
        ];

        let mut cursor = node.walk();
        if !cursor.goto_first_child() {
            return;
        }
        loop {
            let child = cursor.node();
            match child.kind() {
                "formal_parameters" => {
                    Self::extract_type_refs(state, child, fn_node_id);
                }
                "formal_parameter" | "spread_parameter" | "type_identifier" | "generic_type" => {
                    Self::collect_java_type_ids(state, child, fn_node_id, java_builtins);
                }
                _ => {}
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }

    /// Recursively collect `type_identifier` nodes and emit "uses" refs.
    fn collect_java_type_ids(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        fn_node_id: &str,
        builtins: &[&str],
    ) {
        if node.kind() == "type_identifier" {
            let type_name = state.node_text(node);
            if !builtins.contains(&type_name) {
                state.push_reference(fn_node_id, type_name, EdgeKind::Uses, node);
            }
            return;
        }
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                Self::collect_java_type_ids(state, cursor.node(), fn_node_id, builtins);
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Recursively find `method_invocation` and `object_creation_expression` nodes inside a
    /// given node and create unresolved Calls references.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "method_invocation" => {
                    let callee_name = Self::extract_method_invocation_name(state, child);
                    state.unresolved_refs.push(UnresolvedRef {
                        from_node_id: fn_node_id.to_string(),
                        reference_name: callee_name,
                        reference_kind: EdgeKind::Calls,
                        line: child.start_position().row as u32,
                        column: child.start_position().column as u32,
                        file_path: state.file_path.clone(),
                        unmodeled_import: None,
                        argument_count: Self::argument_count(child),
                    });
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
                // Skip nested method/constructor declarations.
                "method_declaration" | "constructor_declaration" | "class_declaration" => {}
                _ => {
                    Self::extract_call_sites(state, child, fn_node_id);
                }
            }
        }
    }

    /// Extract the method name from a `method_invocation` node.
    fn extract_method_invocation_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        // method_invocation can be like:
        //   identifier "helper" + argument_list
        //   field_access "System.out" + "." + identifier "println" + argument_list
        // The tree-sitter "name" field gives the method name.
        if let Some(name_node) = node.child_by_field_name("name") {
            let name = state.node_text(name_node);
            // Optionally prefix with the object.
            if let Some(obj_node) = node.child_by_field_name("object") {
                let obj = state.node_text(obj_node);
                return crate::common::member_call(obj, name);
            }
            return name.to_string();
        }
        // Fallback: full text of invocation.
        let text = state.node_text(node);
        text.split('(').next().unwrap_or(text).trim().to_string()
    }

    /// Extract the type name from an `object_creation_expression`.
    fn extract_object_creation_type(state: &ExtractionState, node: TsNode<'_>) -> String {
        // object_creation_expression: "new" type argument_list
        // The "type" field gives the type name.
        if let Some(type_node) = node.child_by_field_name("type") {
            return state.node_text(type_node).to_string();
        }
        // Fallback: try to extract the type from children.
        for child in node.children(&mut node.walk()) {
            if child.is_named()
                && (child.kind() == "type_identifier"
                    || child.kind() == "generic_type"
                    || child.kind() == "scoped_type_identifier")
            {
                return state.node_text(child).to_string();
            }
        }
        "<unknown>".to_string()
    }
}

impl crate::LanguageExtractor for JavaExtractor {
    fn extensions(&self) -> &[&str] {
        &["java"]
    }

    fn language_name(&self) -> &'static str {
        "Java"
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        JavaExtractor::extract_tree(file_path, source, tree, scope)
    }
}
