/// Tree-sitter based Kotlin source code extractor.
///
/// Parses Kotlin source files and emits nodes and edges for the code graph.
/// Supports Kotlin constructs including classes, data classes, sealed classes,
/// objects, companion objects, interfaces, enums, extension functions, and annotations.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::declaration_start;
use crate::traversal::{
    CallOwner, EnclosingMembers, OwnerBindings, ShadowedCallNames, find_direct_child_by_kind,
};
use crate::types::{EdgeKind, Node, NodeKind, UnresolvedRef, Visibility};
use crate::{
    annotations::scan_children_for_annotation_kinds,
    complexity::{KOTLIN_COMPLEXITY, count_complexity},
};

/// Annotation nodes a Kotlin declaration's `modifiers` may lead with.
const KOTLIN_ANNOTATION_KINDS: &[&str] = &["annotation"];

/// Extracts code graph nodes and edges from Kotlin source files using tree-sitter.
pub struct KotlinExtractor;

type ExtractionState<'s> = crate::common::ExtractionState<'s, KotlinState>;

/// What the kotlin walk tracks beyond the shared state.
#[derive(Default)]
struct KotlinState {
    /// Track whether we are inside an interface (for abstract method detection).
    inside_trait: bool,
    /// Members of the types around the owners visited so far.
    enclosing_members: EnclosingMembers,
}

impl KotlinExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "package_header" => Self::visit_package(state, node),
            "import_list" => Self::visit_import_list(state, node),
            "import_header" => Self::visit_import(state, node),
            "function_declaration" => Self::visit_function(state, node),
            "class_declaration" => Self::visit_class_declaration(state, node),
            "object_declaration" => Self::visit_object(state, node),
            "companion_object" => Self::visit_companion_object(state, node),
            "property_declaration" => Self::visit_property(state, node),
            "secondary_constructor" => Self::visit_secondary_constructor(state, node),
            _ => {
                Self::visit_children(state, node);
            }
        }
    }

    /// Extract a package header.
    fn visit_package(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<unknown>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let graph_node = Node {
            signature: Some(
                state
                    .node_text(node)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .to_string(),
            ),
            ..state.declaration(NodeKind::KotlinPackage, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract imports from an `import_list` node.
    fn visit_import_list(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "import_header" {
                Self::visit_import(state, child);
            }
        }
    }

    /// Extract a single import header as a Use node.
    fn visit_import(state: &mut ExtractionState, node: TsNode<'_>) {
        let path = find_direct_child_by_kind(node, "identifier").map_or_else(
            || {
                let text = state.node_text(node);
                text.trim()
                    .strip_prefix("import ")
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

    /// Dispatch a `class_declaration` based on its modifiers and leading keywords.
    fn visit_class_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        // Determine if this is an interface, enum, data class, sealed class, or regular class
        // by checking the unnamed children and modifiers.
        let is_interface = Self::has_keyword_child(node, "interface");
        let is_enum = Self::has_keyword_child(node, "enum");
        let has_data = Self::has_modifier_keyword(node, state, "data");
        let has_sealed = Self::has_modifier_keyword(node, state, "sealed");

        if is_interface {
            Self::visit_interface(state, node);
        } else if is_enum {
            Self::visit_enum(state, node);
        } else if has_data {
            Self::visit_data_class(state, node);
        } else if has_sealed {
            Self::visit_sealed_class(state, node);
        } else {
            Self::visit_class(state, node);
        }
    }

    /// Extract a regular class.
    fn visit_class(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_class_name(state, node);
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_kdoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, KOTLIN_ANNOTATION_KINDS);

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

        Self::extract_annotations_from_modifiers(state, node, &id);
        Self::extract_delegation_specifiers(state, node, &id);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "class_body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract a data class.
    fn visit_data_class(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_class_name(state, node);
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_kdoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, KOTLIN_ANNOTATION_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.declaration(NodeKind::DataClass, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_annotations_from_modifiers(state, node, &id);
        Self::extract_delegation_specifiers(state, node, &id);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "class_body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract a sealed class.
    fn visit_sealed_class(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_class_name(state, node);
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_kdoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, KOTLIN_ANNOTATION_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.declaration(NodeKind::SealedClass, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_annotations_from_modifiers(state, node, &id);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "class_body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract an interface (treated as Trait kind).
    fn visit_interface(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_class_name(state, node);
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_kdoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, KOTLIN_ANNOTATION_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.declaration(NodeKind::Trait, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_annotations_from_modifiers(state, node, &id);

        let prev_inside_trait = state.language.inside_trait;
        state.language.inside_trait = true;
        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "class_body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
        state.language.inside_trait = prev_inside_trait;
    }

    /// Extract an enum class.
    fn visit_enum(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_class_name(state, node);
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_kdoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, KOTLIN_ANNOTATION_KINDS);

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

        Self::extract_annotations_from_modifiers(state, node, &id);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "enum_class_body") {
            Self::visit_enum_body(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Visit an enum body to extract individual entries.
    fn visit_enum_body(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "enum_entry" {
                Self::visit_enum_entry(state, child);
            } else {
                // Other members (functions, etc.) inside the enum body
                Self::visit_node(state, child);
            }
        }
    }

    /// Extract a single enum entry.
    fn visit_enum_entry(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "simple_identifier").map_or_else(
            || state.node_text(node).trim().to_string(),
            |n| state.node_text(n).to_string(),
        );

        let (start_line, start_column) = declaration_start(node, KOTLIN_ANNOTATION_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature: Some(state.node_text(node).trim().to_string()),
            ..state.declaration(NodeKind::EnumVariant, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract an object declaration (Kotlin singleton).
    fn visit_object(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "type_identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_kdoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, KOTLIN_ANNOTATION_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature,
            docstring,
            visibility,
            ..state.declaration(NodeKind::KotlinObject, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_delegation_specifiers(state, node, &id);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "class_body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract a companion object.
    fn visit_companion_object(state: &mut ExtractionState, node: TsNode<'_>) {
        // Companion objects may have a name or be anonymous.
        let name = find_direct_child_by_kind(node, "type_identifier").map_or_else(
            || "Companion".to_string(),
            |n| state.node_text(n).to_string(),
        );
        let (start_line, start_column) = declaration_start(node, KOTLIN_ANNOTATION_KINDS);

        let graph_node = Node {
            start_line,
            start_column,
            signature: Some(
                state
                    .node_text(node)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string(),
            ),
            ..state.declaration(NodeKind::CompanionObject, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "class_body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract a function or method declaration.
    fn visit_function(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "simple_identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        // Check if this is an extension function (has a receiver type before the dot and name).
        let is_extension = Self::is_extension_function(node);

        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_kdoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let (start_line, start_column) = declaration_start(node, KOTLIN_ANNOTATION_KINDS);

        // Check for suspend modifier.
        let is_async = Self::has_modifier_keyword(node, state, "suspend");

        // Determine if this is a function without a body (abstract) inside an interface.
        let has_body = find_direct_child_by_kind(node, "function_body").is_some();

        let kind = if state.language.inside_trait && !has_body {
            NodeKind::AbstractMethod
        } else if state.class_depth > 0 {
            NodeKind::Method
        } else {
            NodeKind::Function
        };

        let metrics = count_complexity(node, &KOTLIN_COMPLEXITY, state.source);

        // For extension functions, build a richer signature including the receiver type.
        let final_signature = if is_extension {
            Some(Self::extract_extension_signature(state, node))
        } else {
            signature
        };

        let graph_node = Node {
            start_line,
            start_column,
            signature: final_signature,
            docstring,
            visibility,
            is_async,
            ..state.measured_declaration(kind, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_annotations_from_modifiers(state, node, &id);

        Self::extract_type_refs(state, node, &id);

        if let Some(body) = find_direct_child_by_kind(node, "function_body") {
            let mut bindings = OwnerBindings::default();
            Self::collect_bindings(state, node, &mut bindings);
            bindings.record_enclosing_members(
                &state.language.enclosing_members,
                node,
                |ancestor, members| {
                    Self::record_members(state, ancestor, members);
                },
            );
            Self::extract_call_sites(state, body, CallOwner::new(&id, &bindings));
        }
    }

    /// Extract a property declaration (val or var).
    fn visit_property(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_property_name(state, node);

        // Determine val vs var.
        let is_var = find_direct_child_by_kind(node, "binding_pattern_kind").is_some_and(|bpk| {
            let text = state.node_text(bpk);
            text.trim() == "var"
        });

        let visibility = Self::extract_visibility(node, state);
        let (start_line, start_column) = declaration_start(node, KOTLIN_ANNOTATION_KINDS);

        let kind = NodeKind::Property;

        let sig_text = state.node_text(node);
        let sig = if is_var {
            format!(
                "var {}",
                sig_text
                    .trim()
                    .strip_prefix("var ")
                    .unwrap_or(sig_text.trim())
            )
        } else {
            format!(
                "val {}",
                sig_text
                    .trim()
                    .strip_prefix("val ")
                    .unwrap_or(sig_text.trim())
            )
        };
        // Truncate at '=' for the signature
        let sig = sig.split('=').next().unwrap_or(&sig).trim().to_string();

        let graph_node = Node {
            start_line,
            start_column,
            signature: Some(sig),
            docstring: Self::extract_kdoc(state, node),
            visibility,
            ..state.declaration(kind, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a secondary constructor.
    fn visit_secondary_constructor(state: &mut ExtractionState, node: TsNode<'_>) {
        let (start_line, start_column) = declaration_start(node, KOTLIN_ANNOTATION_KINDS);
        let name = "constructor".to_string();
        let metrics = count_complexity(node, &KOTLIN_COMPLEXITY, state.source);

        let graph_node = Node {
            start_line,
            start_column,
            signature: Some(
                state
                    .node_text(node)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string(),
            ),
            docstring: Self::extract_kdoc(state, node),
            visibility: Self::extract_visibility(node, state),
            ..state.measured_declaration(NodeKind::Constructor, name, node, metrics)
        };
        state.push_declaration(graph_node);
    }

    /// Extract the class name from a `class_declaration` node.
    fn extract_class_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        find_direct_child_by_kind(node, "type_identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        )
    }

    /// Extract the property name from a `property_declaration` node.
    fn extract_property_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        // property_declaration has variable_declaration child which has simple_identifier
        if let Some(var_decl) = find_direct_child_by_kind(node, "variable_declaration")
            && let Some(ident) = find_direct_child_by_kind(var_decl, "simple_identifier")
        {
            return state.node_text(ident).to_string();
        }
        // Fallback: look for multi_variable_declaration
        if let Some(multi) = find_direct_child_by_kind(node, "multi_variable_declaration") {
            return state.node_text(multi).to_string();
        }
        "<anonymous>".to_string()
    }

    /// Check if a `function_declaration` is an extension function.
    /// Extension functions have a `user_type` child followed by a "." token before the name.
    fn is_extension_function(node: TsNode<'_>) -> bool {
        let mut found_user_type = false;
        for child in node.children(&mut node.walk()) {
            if child.kind() == "user_type" && !found_user_type {
                found_user_type = true;
            } else if !child.is_named() && child.kind() == "." && found_user_type {
                return true;
            } else if child.kind() == "simple_identifier" {
                // If we hit the name without finding a dot after user_type,
                // this is not an extension function.
                break;
            }
        }
        false
    }

    /// Build the extension function signature from the node text.
    fn extract_extension_signature(state: &ExtractionState, node: TsNode<'_>) -> String {
        let text = state.node_text(node);
        // Cut at the function body.
        if let Some(brace_pos) = text.find('{') {
            return text[..brace_pos].trim().to_string();
        }
        if let Some(eq_pos) = text.find('=') {
            return text[..eq_pos].trim().to_string();
        }
        text.lines().next().unwrap_or("").trim().to_string()
    }

    /// Extract Kotlin visibility from modifier list.
    fn extract_visibility(node: TsNode<'_>, state: &ExtractionState) -> Visibility {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "modifiers" {
                for inner_child in child.children(&mut child.walk()) {
                    if inner_child.kind() == "visibility_modifier" {
                        let text = state.node_text(inner_child);
                        match text.trim() {
                            "private" => return Visibility::Private,
                            "internal" => return Visibility::PubCrate,
                            "protected" => return Visibility::PubSuper,
                            "public" => return Visibility::Pub,
                            _ => {}
                        }
                    }
                }
            }
        }
        // Kotlin default visibility is public.
        Visibility::Pub
    }

    /// Check if a node has a specific modifier keyword (e.g. "data", "sealed", "suspend").
    fn has_modifier_keyword(node: TsNode<'_>, state: &ExtractionState, keyword: &str) -> bool {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "modifiers" {
                for inner_child in child.children(&mut child.walk()) {
                    let text = state.node_text(inner_child);
                    if text.trim() == keyword {
                        return true;
                    }
                    // Check inside modifier children (e.g., class_modifier > data)
                    for deep_child in inner_child.children(&mut inner_child.walk()) {
                        if !deep_child.is_named() && deep_child.kind() == keyword {
                            return true;
                        }
                    }
                }
            }
            // Also check direct keyword children (e.g. "enum" appears as unnamed child).
            if !child.is_named() && child.kind() == keyword {
                return true;
            }
        }
        false
    }

    /// Check if a node has a specific unnamed keyword child.
    fn has_keyword_child(node: TsNode<'_>, keyword: &str) -> bool {
        for child in node.children(&mut node.walk()) {
            if !child.is_named() && child.kind() == keyword {
                return true;
            }
        }
        false
    }

    /// Extract the declaration signature (everything before the body).
    fn extract_declaration_signature(state: &ExtractionState, node: TsNode<'_>) -> String {
        let text = state.node_text(node);
        // Cut at first '{' for brace-delimited bodies.
        if let Some(brace_pos) = text.find('{') {
            return text[..brace_pos].trim().to_string();
        }
        // Cut at first '=' for expression-bodied definitions.
        if find_direct_child_by_kind(node, "function_body").is_some()
            && let Some(eq_pos) = text.find('=')
        {
            return text[..eq_pos].trim().to_string();
        }
        text.lines().next().unwrap_or("").trim().to_string()
    }

    /// Extract `KDoc` comments (/** ... */) preceding a declaration.
    fn extract_kdoc(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut current = node.prev_named_sibling();
        while let Some(sibling) = current {
            match sibling.kind() {
                "multiline_comment" => {
                    let text = state.node_text(sibling);
                    if text.starts_with("/**") {
                        return Some(Self::clean_kdoc(text));
                    }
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

    /// Clean a `KDoc` comment block, stripping markers.
    fn clean_kdoc(comment: &str) -> String {
        let trimmed = comment.trim();
        let inner = if trimmed.starts_with("/**") && trimmed.ends_with("*/") {
            &trimmed[3..trimmed.len() - 2]
        } else {
            trimmed
        };
        inner
            .lines()
            .map(|line| {
                let stripped = line.trim();
                stripped
                    .strip_prefix("* ")
                    .unwrap_or(stripped.strip_prefix('*').unwrap_or(stripped))
            })
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_string()
    }

    /// Extract delegation specifiers (superclass/interface) and create Extends unresolved refs.
    fn extract_delegation_specifiers(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        owner_id: &str,
    ) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "delegation_specifier" {
                Self::extract_single_delegation(state, child, owner_id);
            }
        }
    }

    /// Extract a single delegation specifier (e.g. `: Foo()` or `: Bar`).
    fn extract_single_delegation(state: &mut ExtractionState, node: TsNode<'_>, owner_id: &str) {
        // delegation_specifier can contain constructor_invocation or user_type.
        let type_name = find_direct_child_by_kind(node, "constructor_invocation")
            .and_then(|ci| find_direct_child_by_kind(ci, "user_type"))
            .or_else(|| find_direct_child_by_kind(node, "user_type"))
            .map_or_else(
                || state.node_text(node).to_string(),
                |ut| state.node_text(ut).to_string(),
            );

        let base_name = type_name
            .split('<')
            .next()
            .unwrap_or(&type_name)
            .trim()
            .to_string();

        if !base_name.is_empty() {
            state.push_reference(owner_id, base_name, EdgeKind::Extends, node);
        }
    }

    /// Extract annotations from the modifiers of a declaration and create
    /// `AnnotationUsage` nodes and Annotates edges.
    fn extract_annotations_from_modifiers(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        target_id: &str,
    ) {
        scan_children_for_annotation_kinds(node, KOTLIN_ANNOTATION_KINDS, |child| {
            let name = Self::extract_annotation_name(state, child);
            let signature = state.node_text(child).trim().to_string();
            state.push_annotation(name, signature, child, target_id);
        });
    }

    /// Extract the name from an annotation node.
    fn extract_annotation_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        // annotation has constructor_invocation or user_type children.
        if let Some(ci) = find_direct_child_by_kind(node, "constructor_invocation")
            && let Some(ut) = find_direct_child_by_kind(ci, "user_type")
        {
            if let Some(ti) = find_direct_child_by_kind(ut, "type_identifier") {
                return state.node_text(ti).to_string();
            }
            return state.node_text(ut).to_string();
        }
        if let Some(ut) = find_direct_child_by_kind(node, "user_type") {
            if let Some(ti) = find_direct_child_by_kind(ut, "type_identifier") {
                return state.node_text(ti).to_string();
            }
            return state.node_text(ut).to_string();
        }
        // Fallback: text after '@'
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

    /// Extract type references from Kotlin function parameters and return type.
    ///
    /// Kotlin uses `user_type` containing `type_identifier` for type references.
    /// Parameters are `parameter` nodes with `: Type` syntax.
    fn extract_type_refs(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        let kotlin_builtins: &[&str] = &[
            "Unit",
            "Int",
            "Long",
            "Short",
            "Byte",
            "Char",
            "Float",
            "Double",
            "Boolean",
            "String",
            "Any",
            "Nothing",
            "Array",
            "List",
            "Map",
            "Set",
            "MutableList",
            "MutableMap",
            "MutableSet",
        ];

        let mut cursor = node.walk();
        if !cursor.goto_first_child() {
            return;
        }
        loop {
            let child = cursor.node();
            match child.kind() {
                "function_value_parameters" => {
                    Self::extract_type_refs(state, child, fn_node_id);
                }
                "parameter" | "user_type" | "nullable_type" => {
                    Self::collect_kotlin_type_ids(state, child, fn_node_id, kotlin_builtins);
                }
                _ => {}
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }

    /// Recursively collect `type_identifier` inside Kotlin type nodes.
    fn collect_kotlin_type_ids(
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
                Self::collect_kotlin_type_ids(state, cursor.node(), fn_node_id, builtins);
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Record the properties that `node`, a type or its body, declares. The
    /// companion's are in scope too. A constructor parameter without `val` or
    /// `var` is not a property, so functions cannot see it.
    fn record_members(state: &ExtractionState, node: TsNode<'_>, members: &mut ShadowedCallNames) {
        if !matches!(
            node.kind(),
            "class_declaration" | "class_body" | "enum_class_body"
        ) {
            return;
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            match child.kind() {
                "primary_constructor" => {
                    let mut parameters = child.walk();
                    for parameter in child.named_children(&mut parameters) {
                        if find_direct_child_by_kind(parameter, "binding_pattern_kind").is_some()
                            && let Some(name) =
                                find_direct_child_by_kind(parameter, "simple_identifier")
                        {
                            members.record(state.node_text(name));
                        }
                    }
                }
                "property_declaration" => {
                    members.record(Self::extract_property_name(state, child));
                }
                "companion_object" => {
                    if let Some(body) = find_direct_child_by_kind(child, "class_body") {
                        Self::record_members(state, body, members);
                    }
                }
                _ => {}
            }
        }
    }

    /// Record the names bound under `node`. Members of a local class or object
    /// are reached through that type, so they bind no name here.
    fn collect_bindings(state: &ExtractionState, node: TsNode<'_>, bindings: &mut OwnerBindings) {
        let is_local = node.kind() == "statements";
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            match child.kind() {
                "class_declaration" | "object_declaration" | "companion_object" => {
                    if is_local
                        && let Some(name) = find_direct_child_by_kind(child, "type_identifier")
                    {
                        bindings.definitions.record(state.node_text(name));
                    }
                    continue;
                }
                "function_declaration" => {
                    if !is_local {
                        continue;
                    }
                    if let Some(name) = find_direct_child_by_kind(child, "simple_identifier") {
                        bindings.definitions.record(state.node_text(name));
                    }
                }
                "parameter"
                | "parameter_with_optional_type"
                | "variable_declaration"
                | "catch_block" => {
                    if let Some(name) = find_direct_child_by_kind(child, "simple_identifier") {
                        bindings.values.record(state.node_text(name));
                    }
                }
                _ => {}
            }
            Self::collect_bindings(state, child, bindings);
        }
    }

    /// Recursively find `call_expression` nodes and create unresolved Calls
    /// references. A local function is not a graph symbol, so its calls belong
    /// to the enclosing function. Members of a local class or object and local
    /// extension functions stay out: a bare name there may be a member of a
    /// type this file does not show.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, owner: CallOwner<'_>) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "call_expression" => {
                    let callee_name = Self::extract_call_name(state, child);
                    if !owner.hides(&callee_name) {
                        state.unresolved_refs.push(UnresolvedRef {
                            from_node_id: owner.id.to_string(),
                            reference_name: callee_name,
                            reference_kind: EdgeKind::Calls,
                            line: child.start_position().row as u32,
                            column: child.start_position().column as u32,
                            file_path: state.file_path.clone(),
                            unmodeled_import: None,
                            argument_count: None,
                        });
                    }
                    Self::extract_call_sites(state, child, owner);
                }
                "function_declaration"
                    if node.kind() == "statements"
                        && child.child_by_field_name("receiver").is_none()
                        && !Self::is_extension_function(child) =>
                {
                    Self::extract_call_sites(state, child, owner.local_function());
                }
                "function_declaration"
                | "class_declaration"
                | "object_declaration"
                | "companion_object" => {}
                _ => {
                    Self::extract_call_sites(state, child, owner);
                }
            }
        }
    }

    /// Extract the callee name from a `call_expression`.
    fn extract_call_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        // call_expression's first named child is the function reference.
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            let child = cursor.node();
            return state.node_text(child).to_string();
        }
        let text = state.node_text(node);
        text.split('(').next().unwrap_or(text).trim().to_string()
    }
}

impl crate::LanguageExtractor for KotlinExtractor {
    fn extensions(&self) -> &[&str] {
        &["kt", "kts"]
    }

    fn language_name(&self) -> &'static str {
        "Kotlin"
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
    fn parsed_extraction_limits_kotlin_to_changed_top_level_declaration() {
        let source = "fun untouched() = 1\n\nfun changed() = 2\n";
        let tree = crate::ts_provider::parse_extractor_source("kotlin", "Kotlin", source)
            .expect("parse Kotlin source");
        let root = tree.root_node();
        let mut cursor = root.walk();
        let changed = root
            .children(&mut cursor)
            .find(|node| {
                node.kind() == "function_declaration"
                    && source[node.start_byte()..node.end_byte()].contains("changed")
            })
            .expect("changed top-level Kotlin declaration");
        let range = ParseChangedRange {
            start_byte: changed.start_byte().saturating_add(1),
            end_byte: changed.end_byte().saturating_sub(1),
            start_position: changed.start_position().into(),
            end_position: changed.end_position().into(),
        };

        let extracted = crate::LanguageExtractor::extract_parsed_artifact_prepared(
            &KotlinExtractor,
            "sample.kt",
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
