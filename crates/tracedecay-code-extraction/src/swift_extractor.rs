/// Tree-sitter based Swift source code extractor.
///
/// Parses Swift source files and emits nodes and edges for the code graph.
use tree_sitter::{Node as TsNode, Tree};

use crate::complexity::{SWIFT_COMPLEXITY, count_complexity};
use crate::traversal::{
    CallOwner, EnclosingMembers, OwnerBindings, ShadowedCallNames, find_direct_child_by_kind,
};
use crate::types::{EdgeKind, Node, NodeKind, UnresolvedRef, Visibility};

/// Extracts code graph nodes and edges from Swift source files using tree-sitter.
pub struct SwiftExtractor;

type ExtractionState<'s> = crate::common::ExtractionState<'s, SwiftState>;

/// What the swift walk tracks beyond the shared state.
#[derive(Default)]
struct SwiftState {
    /// Members of the types around the owners visited so far.
    enclosing_members: EnclosingMembers,
}

impl SwiftExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "import_declaration" => Self::visit_import(state, node),
            "class_declaration" => Self::visit_class_declaration(state, node),
            "protocol_declaration" => Self::visit_protocol(state, node),
            "function_declaration" => Self::visit_function(state, node),
            "init_declaration" => Self::visit_init(state, node),
            "property_declaration" => Self::visit_property(state, node),
            "typealias_declaration" => Self::visit_typealias(state, node),
            _ => {}
        }
    }

    /// Extract an import declaration (e.g. `import Foundation`).
    fn visit_import(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || {
                // Fallback: get everything after "import "
                let text = state.node_text(node);
                text.strip_prefix("import ")
                    .unwrap_or(text)
                    .trim()
                    .to_string()
            },
            |n| state.node_text(n).to_string(),
        );

        let graph_node = Node {
            signature: Some(state.node_text(node).trim().to_string()),
            ..state.declaration(NodeKind::Use, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Dispatch `class_declaration` based on the `declaration_kind` field.
    ///
    /// tree-sitter-swift uses `class_declaration` for class, struct, enum, and extension.
    /// The first anonymous child carries the keyword: "class", "struct", "enum", or "extension".
    fn visit_class_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        let decl_kind = Self::declaration_kind_keyword(state, node);
        match decl_kind.as_str() {
            "struct" => Self::visit_struct(state, node),
            "enum" => Self::visit_enum(state, node),
            "extension" => Self::visit_extension(state, node),
            _ => Self::visit_class(state, node),
        }
    }

    /// Returns the declaration keyword ("class", "struct", "enum", "extension") for a
    /// `class_declaration` node by reading the first child with field "`declaration_kind`".
    fn declaration_kind_keyword(state: &ExtractionState, node: TsNode<'_>) -> String {
        // The keyword is stored as the first anonymous child with field name "declaration_kind".
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                if cursor.field_name() == Some("declaration_kind") {
                    return state.node_text(cursor.node()).to_string();
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        // Fallback: check first child text.
        if let Some(first) = node.child(0) {
            return state.node_text(first).to_string();
        }
        "class".to_string()
    }

    /// Extract a class definition.
    fn visit_class(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_type_name(state, node);
        let docstring = Self::extract_docstring(state, node);
        let signature = Self::extract_first_line_signature(state, node);

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Class, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_inheritance(state, node, &id);

        Self::extract_annotations_from_modifiers(state, node, &id);

        state.node_stack.push((name.clone(), id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract a struct definition.
    fn visit_struct(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_type_name(state, node);
        let docstring = Self::extract_docstring(state, node);
        let signature = Self::extract_first_line_signature(state, node);

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Struct, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_annotations_from_modifiers(state, node, &id);

        state.node_stack.push((name.clone(), id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract an enum definition.
    fn visit_enum(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_type_name(state, node);
        let docstring = Self::extract_docstring(state, node);
        let signature = Self::extract_first_line_signature(state, node);

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Enum, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name.clone(), id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_enum_body(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Visit enum body children, extracting enum entries as `EnumVariant` nodes.
    fn visit_enum_body(state: &mut ExtractionState, body: TsNode<'_>) {
        for child in body.children(&mut body.walk()) {
            match child.kind() {
                "enum_entry" => Self::visit_enum_entry(state, child),
                "function_declaration" => Self::visit_function(state, child),
                "init_declaration" => Self::visit_init(state, child),
                "property_declaration" => Self::visit_property(state, child),
                _ => {}
            }
        }
    }

    /// Extract an enum entry as an `EnumVariant` node.
    fn visit_enum_entry(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node
            .child_by_field_name("name")
            .map(|n| state.node_text(n).to_string())
            .or_else(|| {
                find_direct_child_by_kind(node, "simple_identifier")
                    .map(|n| state.node_text(n).to_string())
            })
            .unwrap_or_else(|| {
                // Fallback: parse text after "case "
                let text = state.node_text(node);
                text.strip_prefix("case ")
                    .unwrap_or(text)
                    .trim()
                    .to_string()
            });

        let graph_node = Node {
            signature: Some(state.node_text(node).trim().to_string()),
            ..state.declaration(NodeKind::EnumVariant, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract an extension declaration.
    fn visit_extension(state: &mut ExtractionState, node: TsNode<'_>) {
        // For extension, the name is in a user_type or type_identifier child with field "name".
        let name = node.child_by_field_name("name").map_or_else(
            || "<anonymous>".to_string(),
            |n| {
                // Could be a user_type wrapping a type_identifier.
                find_direct_child_by_kind(n, "type_identifier").map_or_else(
                    || state.node_text(n).to_string(),
                    |ti| state.node_text(ti).to_string(),
                )
            },
        );

        let docstring = Self::extract_docstring(state, node);
        let signature = Self::extract_first_line_signature(state, node);

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Extension, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name.clone(), id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract a protocol declaration (maps to Interface).
    fn visit_protocol(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node.child_by_field_name("name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let docstring = Self::extract_docstring(state, node);
        let signature = Self::extract_first_line_signature(state, node);

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Interface, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_annotations_from_modifiers(state, node, &id);

        // Protocol functions are `protocol_function_declaration`.
        state.node_stack.push((name.clone(), id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_protocol_body(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Visit protocol body children, extracting protocol function declarations as Method nodes.
    fn visit_protocol_body(state: &mut ExtractionState, body: TsNode<'_>) {
        for child in body.children(&mut body.walk()) {
            match child.kind() {
                "protocol_function_declaration" => {
                    Self::visit_protocol_function(state, child);
                }
                "property_declaration" => Self::visit_property(state, child),
                _ => {}
            }
        }
    }

    /// Extract a protocol function declaration as a Method node.
    fn visit_protocol_function(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node
            .child_by_field_name("name")
            .map(|n| state.node_text(n).to_string())
            .or_else(|| {
                find_direct_child_by_kind(node, "simple_identifier")
                    .map(|n| state.node_text(n).to_string())
            })
            .unwrap_or_else(|| "<anonymous>".to_string());

        let signature = Self::extract_first_line_signature(state, node);

        let graph_node = Node {
            signature,
            ..state.declaration(NodeKind::Method, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a function or method declaration.
    ///
    /// If `class_depth` > 0, it becomes a Method; otherwise a Function.
    fn visit_function(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node
            .child_by_field_name("name")
            .map(|n| state.node_text(n).to_string())
            .or_else(|| {
                find_direct_child_by_kind(node, "simple_identifier")
                    .map(|n| state.node_text(n).to_string())
            })
            .unwrap_or_else(|| "<anonymous>".to_string());

        let in_class = state.class_depth > 0;
        let kind = if in_class {
            NodeKind::Method
        } else {
            NodeKind::Function
        };
        let visibility = Self::extract_visibility(state, node);
        let is_async = Self::has_async_keyword(node);
        let signature = Self::extract_first_line_signature(state, node);
        let docstring = Self::extract_docstring(state, node);
        let metrics = count_complexity(node, &SWIFT_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            visibility,
            is_async,
            ..state.measured_declaration(kind, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_owned_calls(state, node, &id);

        Self::extract_annotations_from_modifiers(state, node, &id);
    }

    /// Extract an init declaration as a Constructor node.
    fn visit_init(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = "init".to_string();
        let visibility = Self::extract_visibility(state, node);
        let signature = Self::extract_first_line_signature(state, node);
        let docstring = Self::extract_docstring(state, node);
        let metrics = count_complexity(node, &SWIFT_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            visibility,
            ..state.measured_declaration(NodeKind::Constructor, name, node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_owned_calls(state, node, &id);

        Self::extract_annotations_from_modifiers(state, node, &id);
    }

    /// Extract a property declaration (let/var).
    ///
    /// Inside a class/struct/protocol body, becomes Property. At top level, becomes Const.
    fn visit_property(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_property_name(state, node);
        let in_class = state.class_depth > 0;
        let kind = if in_class {
            NodeKind::Property
        } else {
            NodeKind::Const
        };
        let visibility = Self::extract_visibility(state, node);
        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.lines().next().unwrap_or("").trim().to_string()),
            visibility,
            ..state.declaration(kind, name, node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_annotations_from_modifiers(state, node, &id);
    }

    /// Extract a typealias declaration.
    fn visit_typealias(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node
            .child_by_field_name("name")
            .map(|n| state.node_text(n).to_string())
            .or_else(|| {
                find_direct_child_by_kind(node, "type_identifier")
                    .map(|n| state.node_text(n).to_string())
            })
            .unwrap_or_else(|| "<anonymous>".to_string());

        let graph_node = Node {
            signature: Some(state.node_text(node).trim().to_string()),
            ..state.declaration(NodeKind::TypeAlias, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract the type name from a `class_declaration` node.
    ///
    /// The name is in a child with field "name", which is a `type_identifier` for
    /// class/struct/enum, or a `user_type` wrapping `type_identifier` for extensions.
    fn extract_type_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        node.child_by_field_name("name").map_or_else(
            || "<anonymous>".to_string(),
            |n| {
                // For class/struct/enum, this is a type_identifier directly.
                // For extension, it may be a user_type wrapping type_identifier.
                if n.kind() == "user_type" {
                    find_direct_child_by_kind(n, "type_identifier").map_or_else(
                        || state.node_text(n).to_string(),
                        |ti| state.node_text(ti).to_string(),
                    )
                } else {
                    state.node_text(n).to_string()
                }
            },
        )
    }

    /// Extract inheritance specifiers (e.g. `class Foo: Bar`).
    ///
    /// Creates Extends `UnresolvedRef` for each inherited type.
    fn extract_inheritance(state: &mut ExtractionState, node: TsNode<'_>, class_id: &str) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "inheritance_specifier" {
                // The inheritance_specifier has a child with field "inherits_from"
                // which is a user_type containing the parent type name.
                if let Some(inherits_from) = child.child_by_field_name("inherits_from") {
                    let base_name = find_direct_child_by_kind(inherits_from, "type_identifier")
                        .map_or_else(
                            || state.node_text(inherits_from).to_string(),
                            |ti| state.node_text(ti).to_string(),
                        );
                    state.push_reference(class_id, base_name, EdgeKind::Extends, inherits_from);
                }
            }
        }
    }

    /// Extract the property name from a `property_declaration`.
    ///
    /// The name is in the `pattern` child (field "name") -> `simple_identifier` (field "`bound_identifier`").
    fn extract_property_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        if let Some(pattern) = node.child_by_field_name("name") {
            if let Some(ident) = pattern.child_by_field_name("bound_identifier") {
                return state.node_text(ident).to_string();
            }
            // Fallback: find simple_identifier in pattern.
            if let Some(ident) = find_direct_child_by_kind(pattern, "simple_identifier") {
                return state.node_text(ident).to_string();
            }
            return state.node_text(pattern).to_string();
        }
        // Fallback: find pattern child then simple_identifier.
        if let Some(pattern) = find_direct_child_by_kind(node, "pattern")
            && let Some(ident) = find_direct_child_by_kind(pattern, "simple_identifier")
        {
            return state.node_text(ident).to_string();
        }
        "<anonymous>".to_string()
    }

    /// Extract the visibility modifier from a node's modifiers children.
    ///
    /// Looks for a `visibility_modifier` inside `modifiers` to determine visibility.
    fn extract_visibility(state: &ExtractionState, node: TsNode<'_>) -> Visibility {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "modifiers"
                && let Some(vis_mod) = find_direct_child_by_kind(child, "visibility_modifier")
            {
                let text = state.node_text(vis_mod);
                return match text {
                    "private" | "fileprivate" => Visibility::Private,
                    "internal" => Visibility::PubCrate,
                    _ => Visibility::Pub,
                };
            }
        }
        // Default: Swift internal (we map to Pub for simplicity, like other extractors).
        Visibility::Pub
    }

    /// Check if a function declaration has the `async` keyword.
    ///
    /// In tree-sitter-swift, `async` is an anonymous child node with kind "async".
    fn has_async_keyword(node: TsNode<'_>) -> bool {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "async" {
                return true;
            }
        }
        false
    }

    /// Extract the first line of a node's text as its signature.
    fn extract_first_line_signature(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        let first_line = text.lines().next()?.trim().to_string();
        if first_line.is_empty() {
            None
        } else {
            Some(first_line)
        }
    }

    /// Extract docstrings from `/// comment` lines preceding definitions.
    ///
    /// Swift uses `///` doc comments. We look for `comment` sibling nodes that
    /// immediately precede the given definition node.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut comments: Vec<String> = Vec::new();
        let mut prev = node.prev_named_sibling();
        while let Some(prev_node) = prev {
            if prev_node.kind() == "comment" {
                let text = state.node_text(prev_node);
                let stripped = text
                    .trim_start_matches("///")
                    .trim_start_matches("//")
                    .trim()
                    .to_string();
                comments.push(stripped);
                prev = prev_node.prev_named_sibling();
            } else {
                break;
            }
        }
        if comments.is_empty() {
            return None;
        }
        // Comments were collected in reverse order; reverse them back.
        comments.reverse();
        Some(comments.join("\n"))
    }

    fn extract_owned_calls(state: &mut ExtractionState, owner: TsNode<'_>, id: &str) {
        let mut bindings = OwnerBindings::default();
        Self::collect_bindings(state, owner, &mut bindings);
        bindings.record_enclosing_members(
            &state.language.enclosing_members,
            owner,
            |ancestor, members| {
                Self::record_members(state, ancestor, members);
            },
        );
        Self::extract_call_sites(state, owner, CallOwner::new(id, &bindings));
    }

    /// Record the properties that `node`, the body of a type, declares.
    fn record_members(state: &ExtractionState, node: TsNode<'_>, members: &mut ShadowedCallNames) {
        if !matches!(node.kind(), "class_body" | "enum_class_body") {
            return;
        }
        let mut cursor = node.walk();
        for property in node.named_children(&mut cursor) {
            if property.kind() != "property_declaration" {
                continue;
            }
            // `var first, second: () -> Void` declares one pattern per name.
            let mut patterns = property.walk();
            for pattern in property.children_by_field_name("name", &mut patterns) {
                if let Some(name) = find_direct_child_by_kind(pattern, "simple_identifier") {
                    members.record(state.node_text(name));
                }
            }
        }
    }

    /// Record the names bound under `node`. Members of a local type are
    /// reached through that type, so they bind no name here.
    fn collect_bindings(state: &ExtractionState, node: TsNode<'_>, bindings: &mut OwnerBindings) {
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            let name = child
                .child_by_field_name("name")
                .filter(|name| matches!(name.kind(), "simple_identifier" | "type_identifier"));
            match child.kind() {
                "class_declaration" | "protocol_declaration" => {
                    if let Some(name) = name {
                        bindings.definitions.record(state.node_text(name));
                    }
                    continue;
                }
                "function_declaration" => {
                    if let Some(name) = name {
                        bindings.definitions.record(state.node_text(name));
                    }
                }
                "parameter" | "lambda_parameter" | "capture_list_item" => {
                    if let Some(name) = name {
                        bindings.values.record(state.node_text(name));
                    }
                }
                "pattern" => {
                    if let Some(name) = find_direct_child_by_kind(child, "simple_identifier") {
                        bindings.values.record(state.node_text(name));
                    }
                }
                _ => {}
            }
            // `if let`, `guard let` and `while let` bind without a pattern node.
            let mut bound = child.walk();
            for name in child.children_by_field_name("bound_identifier", &mut bound) {
                bindings.values.record(state.node_text(name));
            }
            Self::collect_bindings(state, child, bindings);
        }
    }

    /// A navigation suffix starts at its dot. That keeps chained calls
    /// distinct and tells the resolver this name belongs to a receiver.
    fn call_site<'tree>(
        state: &ExtractionState,
        call: TsNode<'tree>,
        owner: CallOwner<'_>,
    ) -> Option<(TsNode<'tree>, TsNode<'tree>)> {
        let callee = call.named_child(0)?;
        match callee.kind() {
            "simple_identifier" => {
                (!owner.hides(state.node_text(callee))).then_some((callee, callee))
            }
            "navigation_expression" => {
                let suffix = callee.child_by_field_name("suffix")?;
                let name = suffix.child_by_field_name("suffix")?;
                if name.kind() != "simple_identifier" {
                    return None;
                }
                if owner.in_local_function
                    && (callee.child_by_field_name("target")?.kind() != "self_expression"
                        || owner.hides_member(state.node_text(name)))
                {
                    return None;
                }
                Some((suffix, name))
            }
            _ => (!owner.in_local_function).then_some((callee, callee)),
        }
    }

    /// Recursively find call nodes inside a given node and create unresolved
    /// Calls references. A local function is not a graph symbol, so its calls
    /// belong to the enclosing function.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, owner: CallOwner<'_>) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "call_expression" => {
                    if let Some((site, name)) = Self::call_site(state, child, owner) {
                        state.unresolved_refs.push(UnresolvedRef {
                            from_node_id: owner.id.to_string(),
                            reference_name: state.node_text(name).to_owned(),
                            reference_kind: EdgeKind::Calls,
                            line: site.start_position().row as u32,
                            column: site.start_position().column as u32,
                            file_path: state.file_path.clone(),
                            unmodeled_import: None,
                            argument_count: None,
                        });
                    }
                    Self::extract_call_sites(state, child, owner);
                }
                "function_declaration" => {
                    Self::extract_call_sites(state, child, owner.local_function());
                }
                // Members of a local type belong to that type.
                "init_declaration" | "class_declaration" | "protocol_declaration" => {}
                _ => {
                    Self::extract_call_sites(state, child, owner);
                }
            }
        }
    }

    /// Walk previous siblings of a declaration looking for `attribute` nodes
    /// and extract annotation usages from each one.
    fn extract_annotations_from_modifiers(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        target_id: &str,
    ) {
        let mut current = node.prev_named_sibling();
        while let Some(sibling) = current {
            if sibling.kind() == "attribute" {
                Self::extract_annotations_from_node(state, sibling, target_id);
                current = sibling.prev_named_sibling();
            } else if sibling.kind() == "comment" || sibling.kind() == "multiline_comment" {
                current = sibling.prev_named_sibling();
            } else {
                break;
            }
        }
        // Also check children of a "modifiers" child node.
        for child in node.children(&mut node.walk()) {
            if child.kind() == "modifiers" {
                for m in child.children(&mut child.walk()) {
                    if m.kind() == "attribute" {
                        Self::extract_annotations_from_node(state, m, target_id);
                    }
                }
            }
        }
    }

    /// Create an `AnnotationUsage` node and edges for a single `attribute` node.
    fn extract_annotations_from_node(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        target_id: &str,
    ) {
        let annot_name = Self::extract_annotation_name(state, node);
        let signature = state.node_text(node).trim().to_string();
        state.push_annotation(annot_name, signature, node, target_id);
    }

    /// Extract the name from a Swift `attribute` node.
    ///
    /// Looks for a `user_type` child, or falls back to text after `@`, before `(`.
    fn extract_annotation_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        // Try user_type -> type_identifier path.
        if let Some(ut) = find_direct_child_by_kind(node, "user_type") {
            if let Some(ti) = find_direct_child_by_kind(ut, "type_identifier") {
                return state.node_text(ti).to_string();
            }
            return state.node_text(ut).to_string();
        }
        // Fallback: text after '@', before '('.
        let text = state.node_text(node);
        text.trim()
            .strip_prefix('@')
            .unwrap_or(text)
            .split('(')
            .next()
            .unwrap_or(text)
            .trim()
            .to_string()
    }
}

impl crate::LanguageExtractor for SwiftExtractor {
    fn extensions(&self) -> &[&str] {
        &["swift"]
    }

    fn language_name(&self) -> &'static str {
        "Swift"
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
    fn parsed_extraction_limits_swift_to_changed_top_level_declaration() {
        let source = "func untouched() {}\n\nfunc changed() {}\n";
        let tree = crate::ts_provider::parse_extractor_source("swift", "Swift", source)
            .expect("parse Swift source");
        let root = tree.root_node();
        let mut cursor = root.walk();
        let changed = root
            .children(&mut cursor)
            .find(|node| {
                node.kind() == "function_declaration"
                    && source[node.start_byte()..node.end_byte()].contains("changed")
            })
            .expect("changed top-level Swift declaration");
        let range = ParseChangedRange {
            start_byte: changed.start_byte().saturating_add(1),
            end_byte: changed.end_byte().saturating_sub(1),
            start_position: changed.start_position().into(),
            end_position: changed.end_position().into(),
        };

        let extracted = crate::LanguageExtractor::extract_parsed_artifact_prepared(
            &SwiftExtractor,
            "sample.swift",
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
            changed.end_byte() - changed.start_byte()
        );
        let functions = extracted
            .artifact
            .result
            .nodes
            .iter()
            .filter(|node| node.kind == NodeKind::Function)
            .map(|node| node.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(functions, vec!["changed"]);
    }
}
