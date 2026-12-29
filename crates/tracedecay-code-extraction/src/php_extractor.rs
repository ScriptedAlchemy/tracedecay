/// Tree-sitter based PHP source code extractor.
///
/// Parses PHP source files and emits nodes and edges for the code graph.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::complexity::{PHP_COMPLEXITY, count_complexity};
use crate::traversal::find_direct_child_by_kind;
use crate::types::{EdgeKind, Node, NodeKind, Visibility};

/// Extracts code graph nodes and edges from PHP source files using tree-sitter.
pub struct PhpExtractor;

impl PhpExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "function_definition" => Self::visit_function(state, node),
            "method_declaration" => Self::visit_method(state, node),
            "class_declaration" => Self::visit_class(state, node),
            "interface_declaration" => Self::visit_interface_or_trait(state, node, "interface"),
            "trait_declaration" => Self::visit_interface_or_trait(state, node, "trait"),
            "enum_declaration" => Self::visit_enum(state, node),
            "namespace_definition" => Self::visit_namespace(state, node),
            "use_declaration" => Self::visit_use_declaration(state, node),
            "const_declaration" => Self::visit_const_declaration(state, node),
            "property_declaration" => Self::visit_property_declaration(state, node),
            _ => Self::visit_children(state, node),
        }
    }

    /// Extract a top-level function definition.
    fn visit_function(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let signature = Some(Self::extract_function_signature(state, node));
        let docstring = Self::extract_docstring(state, node);
        let metrics = count_complexity(node, &PHP_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            ..state.measured_declaration(NodeKind::Function, name, node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_annotations(state, node, &id);

        if let Some(body) = find_direct_child_by_kind(node, "compound_statement") {
            Self::extract_owned_calls(state, body, &id);
        }
    }

    /// Extract a class method declaration.
    fn visit_method(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let visibility = Self::extract_visibility(state, node);
        let signature = Some(Self::extract_function_signature(state, node));
        let docstring = Self::extract_docstring(state, node);
        let metrics = count_complexity(node, &PHP_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            visibility,
            ..state.measured_declaration(NodeKind::Method, name, node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_annotations(state, node, &id);

        if let Some(body) = find_direct_child_by_kind(node, "compound_statement") {
            Self::extract_owned_calls(state, body, &id);
        }
    }

    /// Extract a class declaration.
    fn visit_class(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let docstring = Self::extract_docstring(state, node);
        let signature = Some(Self::extract_class_signature(state, node));

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Class, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_annotations(state, node, &id);
        Self::extract_class_extends(state, node, &id);
        Self::extract_class_implements(state, node, &id);

        state.node_stack.push((name.clone(), id));
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "declaration_list") {
            Self::visit_class_body(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract an interface or trait declaration (both become Trait nodes);
    /// `keyword` heads the signature.
    fn visit_interface_or_trait(state: &mut ExtractionState, node: TsNode<'_>, keyword: &str) {
        let name = find_direct_child_by_kind(node, "name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let docstring = Self::extract_docstring(state, node);

        let graph_node = Node {
            signature: Some(format!("{keyword} {name}")),
            docstring,
            ..state.declaration(NodeKind::Trait, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name.clone(), id));
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "declaration_list") {
            Self::visit_class_body(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract an enum declaration.
    fn visit_enum(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let docstring = Self::extract_docstring(state, node);

        let graph_node = Node {
            signature: Some(format!("enum {name}")),
            docstring,
            ..state.declaration(NodeKind::Enum, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name.clone(), id));
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "enum_declaration_list") {
            Self::visit_enum_body(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Visit enum body, extracting enum cases as `EnumVariant` nodes.
    fn visit_enum_body(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "enum_case" => Self::visit_named_leaf(state, child, NodeKind::EnumVariant),
                "method_declaration" => Self::visit_method(state, child),
                "const_declaration" => Self::visit_const_declaration(state, child),
                _ => {}
            }
        }
    }

    /// Extract an enum case (`EnumVariant`) or a const element (`Const`): a
    /// named leaf whose signature is its trimmed source text.
    fn visit_named_leaf(state: &mut ExtractionState, node: TsNode<'_>, kind: NodeKind) {
        let name = find_direct_child_by_kind(node, "name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let graph_node = Node {
            signature: Some(state.node_text(node).trim().to_string()),
            ..state.declaration(kind, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a namespace definition.
    fn visit_namespace(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "namespace_name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let graph_node = Node {
            signature: Some(format!("namespace {name}")),
            ..state.declaration(NodeKind::Module, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name.clone(), id));
        if let Some(body) = find_direct_child_by_kind(node, "compound_statement") {
            Self::visit_children(state, body);
        }
        state.node_stack.pop();
    }

    /// Extract a use declaration (import statement).
    fn visit_use_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        // use_declaration contains use_instead_of or namespace_use_clause children.
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "namespace_use_clause" => {
                    Self::visit_use_clause(state, child, node);
                }
                "namespace_use_group" => {
                    Self::visit_use_group(state, child, node);
                }
                "qualified_name" | "name" => {
                    let name = state.node_text(child);
                    Self::create_use_node(state, name, node);
                }
                _ => {}
            }
        }
    }

    /// Extract a single use clause (e.g., `Foo\Bar as Baz`).
    fn visit_use_clause(state: &mut ExtractionState, clause: TsNode<'_>, use_node: TsNode<'_>) {
        let name = find_direct_child_by_kind(clause, "qualified_name")
            .or_else(|| find_direct_child_by_kind(clause, "name"))
            .map_or_else(
                || state.node_text(clause).to_string(),
                |n| state.node_text(n).to_string(),
            );
        Self::create_use_node(state, &name, use_node);
    }

    /// Extract a grouped use declaration (e.g., `use Foo\{Bar, Baz}`).
    fn visit_use_group(state: &mut ExtractionState, group: TsNode<'_>, use_node: TsNode<'_>) {
        // The group has a prefix and individual clauses.
        let prefix = find_direct_child_by_kind(group, "namespace_name")
            .map_or_default(|n| state.node_text(n).to_string());

        for child in group.children(&mut group.walk()) {
            if child.kind() == "namespace_use_clause" {
                let item = find_direct_child_by_kind(child, "name")
                    .or_else(|| find_direct_child_by_kind(child, "qualified_name"))
                    .map_or_else(
                        || state.node_text(child).to_string(),
                        |n| state.node_text(n).to_string(),
                    );
                let full_name = if prefix.is_empty() {
                    item
                } else {
                    format!("{prefix}\\{item}")
                };
                Self::create_use_node(state, &full_name, use_node);
            }
        }
    }

    /// Create a Use node for a PHP use/import declaration.
    fn create_use_node(state: &mut ExtractionState, name: &str, node: TsNode<'_>) {
        let graph_node = Node {
            signature: Some(state.node_text(node).trim().to_string()),
            visibility: Visibility::Private,
            ..state.declaration(NodeKind::Use, name, node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.push_reference(&id, name, EdgeKind::Uses, node);
    }

    /// Extract a const declaration (can be at file level or inside a class).
    fn visit_const_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        // const_declaration contains one or more const_element children.
        for child in node.children(&mut node.walk()) {
            if child.kind() == "const_element" {
                Self::visit_named_leaf(state, child, NodeKind::Const);
            }
        }
    }

    /// Extract a property declaration inside a class.
    fn visit_property_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        let visibility = Self::extract_visibility(state, node);

        // property_declaration contains one or more property_element children.
        for child in node.children(&mut node.walk()) {
            if child.kind() == "property_element" || child.kind() == "variable_name" {
                let name = if child.kind() == "property_element" {
                    find_direct_child_by_kind(child, "variable_name").map_or_else(
                        || state.node_text(child).to_string(),
                        |n| state.node_text(n).to_string(),
                    )
                } else {
                    state.node_text(child).to_string()
                };
                let name = name.trim_start_matches('$').to_string();

                let graph_node = Node {
                    signature: Some(state.node_text(node).trim().to_string()),
                    visibility: visibility.clone(),
                    ..state.declaration(NodeKind::Field, name, child)
                };
                let id = graph_node.id.clone();
                state.push_declaration(graph_node);

                Self::extract_annotations(state, node, &id);
            }
        }
    }

    /// Visit class body, dispatching on member kinds.
    fn visit_class_body(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "method_declaration" => Self::visit_method(state, child),
                "property_declaration" => Self::visit_property_declaration(state, child),
                "const_declaration" => Self::visit_const_declaration(state, child),
                "use_declaration" => Self::visit_use_declaration(state, child),
                _ => {}
            }
        }
    }

    /// Extract the visibility modifier from a node (looks for `visibility_modifier` child).
    fn extract_visibility(state: &ExtractionState, node: TsNode<'_>) -> Visibility {
        if let Some(vis_node) = find_direct_child_by_kind(node, "visibility_modifier") {
            let text = state.node_text(vis_node);
            match text.trim() {
                "protected" | "private" => Visibility::Private,
                _ => Visibility::Pub,
            }
        } else {
            // Default visibility in PHP is public for class methods.
            Visibility::Pub
        }
    }

    /// Extract base class from a class declaration (extends clause).
    fn extract_class_extends(state: &mut ExtractionState, node: TsNode<'_>, class_id: &str) {
        // Look for base_clause child containing a qualified_name or name.
        if let Some(base_clause) = find_direct_child_by_kind(node, "base_clause") {
            let base_name = find_direct_child_by_kind(base_clause, "qualified_name")
                .or_else(|| find_direct_child_by_kind(base_clause, "name"))
                .map(|n| state.node_text(n).to_string());
            if let Some(name) = base_name {
                state.push_reference(class_id, name, EdgeKind::Extends, base_clause);
            }
        }
    }

    /// Extract implemented interfaces from a class declaration (implements clause).
    fn extract_class_implements(state: &mut ExtractionState, node: TsNode<'_>, class_id: &str) {
        if let Some(impl_list) = find_direct_child_by_kind(node, "class_implements") {
            for child in impl_list.children(&mut impl_list.walk()) {
                if child.kind() == "qualified_name" || child.kind() == "name" {
                    let iface_name = state.node_text(child);
                    state.push_reference(class_id, iface_name, EdgeKind::Implements, child);
                }
            }
        }
    }

    /// Extract the function/method signature (everything up to the body).
    fn extract_function_signature(state: &ExtractionState, node: TsNode<'_>) -> String {
        // Use the compound_statement body's start byte to find where the body begins.
        if let Some(body) = find_direct_child_by_kind(node, "compound_statement") {
            let text = state.node_text(node);
            let body_offset = body.start_byte() - node.start_byte();
            if body_offset <= text.len() {
                let before_body = &text[..body_offset];
                return before_body.trim().to_string();
            }
        }
        state.node_text(node).trim().to_string()
    }

    /// Extract the class signature (class Name extends Base implements Iface).
    fn extract_class_signature(state: &ExtractionState, node: TsNode<'_>) -> String {
        if let Some(body) = find_direct_child_by_kind(node, "declaration_list") {
            let text = state.node_text(node);
            let body_offset = body.start_byte() - node.start_byte();
            if body_offset <= text.len() {
                let before_body = &text[..body_offset];
                return before_body.trim().to_string();
            }
        }
        state.node_text(node).trim().to_string()
    }

    /// Extract PHP doc comments (`/** ... */`) preceding a node.
    ///
    /// Looks for a preceding sibling or leading `comment` node with `/**` prefix.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let parent = node.parent()?;
        let mut cursor = parent.walk();
        let mut last_comment: Option<String> = None;

        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.id() == node.id() {
                    return last_comment;
                }
                if child.kind() == "comment" {
                    let text = state.node_text(child);
                    if text.trim_start().starts_with("/**") {
                        last_comment = Some(Self::strip_doc_comment(text));
                    } else {
                        // Non-doc comment resets the docstring candidate.
                        last_comment = None;
                    }
                } else if !child.is_extra() {
                    // Any non-comment, non-whitespace node resets the candidate.
                    last_comment = None;
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        None
    }

    /// Strip `/** ... */` markers from a PHP doc comment.
    fn strip_doc_comment(text: &str) -> String {
        let trimmed = text.trim();
        let inner = trimmed
            .strip_prefix("/**")
            .unwrap_or(trimmed)
            .strip_suffix("*/")
            .unwrap_or(trimmed);
        inner
            .lines()
            .map(|line| line.trim().trim_start_matches('*').trim().to_string())
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// Credit the calls in `body` to `owner_id`.
    fn extract_owned_calls(state: &mut ExtractionState, body: TsNode<'_>, owner_id: &str) {
        let mut local_functions = Vec::new();
        Self::collect_local_functions(state, body, &mut local_functions);
        Self::extract_call_sites(state, body, owner_id, &local_functions);
    }

    /// Record the name of every function declared under `node`.
    fn collect_local_functions<'s>(
        state: &ExtractionState<'s>,
        node: TsNode<'_>,
        names: &mut Vec<&'s str>,
    ) {
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            if child.kind() == "function_definition"
                && let Some(name) = child.child_by_field_name("name")
            {
                names.push(state.node_text(name));
            }
            Self::collect_local_functions(state, child, names);
        }
    }

    /// Recursively find call nodes inside a given node and create unresolved
    /// Calls references. A local function's calls belong to the enclosing symbol.
    ///
    /// A bare call to one of `local_functions` is withheld: that function is not
    /// a graph symbol, and the file may hold an unrelated one of its name. PHP
    /// matches function names without regard to ASCII case. Only a bare name can
    /// mean a local function: variables carry a `$`, and a method is reached
    /// through its receiver or class.
    fn extract_call_sites(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        fn_node_id: &str,
        local_functions: &[&str],
    ) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "function_call_expression" => {
                    // The first child is the callee (function name or expression).
                    if let Some(callee) = child.named_child(0)
                        && !(callee.kind() == "name"
                            && local_functions
                                .iter()
                                .any(|name| name.eq_ignore_ascii_case(state.node_text(callee))))
                    {
                        let callee_name = state.node_text(callee);
                        state.push_reference(fn_node_id, callee_name, EdgeKind::Calls, child);
                    }
                    Self::extract_call_sites(state, child, fn_node_id, local_functions);
                }
                "method_call_expression" | "nullsafe_method_call_expression" => {
                    // method_call_expression: object -> name -> arguments
                    // The method name is the "name" field child.
                    let method_name = child
                        .child_by_field_name("name")
                        .map(|n| state.node_text(n).to_string());
                    if let Some(name) = method_name {
                        state.push_reference(fn_node_id, name, EdgeKind::Calls, child);
                    }
                    Self::extract_call_sites(state, child, fn_node_id, local_functions);
                }
                "static_call_expression" => {
                    // ClassName::method()
                    let method_name = child
                        .child_by_field_name("name")
                        .map(|n| state.node_text(n).to_string());
                    if let Some(name) = method_name {
                        state.push_reference(fn_node_id, name, EdgeKind::Calls, child);
                    }
                    Self::extract_call_sites(state, child, fn_node_id, local_functions);
                }
                "function_definition" => {
                    if let Some(body) = child.child_by_field_name("body") {
                        Self::extract_call_sites(state, body, fn_node_id, local_functions);
                    }
                }
                // Members of a local class belong to that class.
                "class_declaration" => {}
                _ => {
                    Self::extract_call_sites(state, child, fn_node_id, local_functions);
                }
            }
        }
    }

    /// Extract PHP 8 attributes from a declaration node and create
    /// `AnnotationUsage` nodes and Annotates edges.
    ///
    /// PHP 8 attributes appear as `attribute_list` children of the declaration.
    /// Structure: `attribute_list` > `attribute_group` > attribute > name.
    fn extract_annotations(state: &mut ExtractionState, node: TsNode<'_>, target_id: &str) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "attribute_list" {
                Self::extract_annotations_from_attribute_list(state, child, target_id);
            }
        }
    }

    /// Walk an `attribute_list` node, iterating over `attribute_group` > attribute
    /// children to create `AnnotationUsage` nodes.
    fn extract_annotations_from_attribute_list(
        state: &mut ExtractionState,
        attr_list: TsNode<'_>,
        target_id: &str,
    ) {
        for group in attr_list.children(&mut attr_list.walk()) {
            if group.kind() == "attribute_group" {
                for child in group.children(&mut group.walk()) {
                    if child.kind() == "attribute" {
                        let attr_name = Self::extract_attribute_name(state, child);
                        let signature = format!("#[{}]", state.node_text(child).trim());
                        state.push_annotation(attr_name, signature, child, target_id);
                    }
                }
            }
        }
    }

    /// Extract the name from a PHP attribute node.
    fn extract_attribute_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        // PHP attributes have a "name" or "qualified_name" child.
        if let Some(name) = find_direct_child_by_kind(node, "name") {
            return state.node_text(name).to_string();
        }
        if let Some(qn) = find_direct_child_by_kind(node, "qualified_name") {
            return state.node_text(qn).to_string();
        }
        // Fallback: full text before '('
        let text = state.node_text(node);
        text.split('(').next().unwrap_or(text).trim().to_string()
    }
}

impl crate::LanguageExtractor for PhpExtractor {
    fn extensions(&self) -> &[&str] {
        &["php"]
    }

    fn language_name(&self) -> &'static str {
        "PHP"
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
