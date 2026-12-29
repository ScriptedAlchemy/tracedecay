/// Tree-sitter based Pascal source code extractor.
///
/// Parses Pascal source files (.pas, .pp, .dpr, .lpr) and emits nodes and edges
/// for the code graph. Supports programs, units, classes, records, interfaces,
/// functions, procedures, constructors, destructors, properties, constants,
/// variables, uses clauses, and visibility sections.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::docstring_from_preceding_comments;
use crate::complexity::{PASCAL_COMPLEXITY, count_complexity};
use crate::traversal::find_direct_child_by_kind;
use crate::types::{EdgeKind, Node, NodeKind, Visibility};

/// Extracts code graph nodes and edges from Pascal source files using tree-sitter.
pub struct PascalExtractor;

type ExtractionState<'s> = crate::common::ExtractionState<'s, PascalState>;

/// What the pascal walk tracks beyond the shared state.
struct PascalState {
    /// Current visibility context (from declSection nodes).
    current_visibility: Visibility,
    /// Whether we are in the implementation section (items default to Private).
    in_implementation: bool,
}

impl Default for PascalState {
    fn default() -> Self {
        Self {
            current_visibility: Visibility::Pub,
            in_implementation: false,
        }
    }
}

impl PascalExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "program" => Self::visit_module(state, node, NodeKind::PascalProgram, "program"),
            "unit" => Self::visit_module(state, node, NodeKind::PascalUnit, "unit"),
            "interface" => Self::visit_interface_section(state, node),
            "implementation" => Self::visit_implementation_section(state, node),
            "declUses" => Self::visit_uses_clause(state, node),
            "declTypes" => Self::visit_type_section(state, node),
            "declConsts" => Self::visit_decl_section(state, node, "declConst", NodeKind::Const),
            "declVars" => Self::visit_decl_section(state, node, "declVar", NodeKind::Static),
            "defProc" => Self::visit_def_proc(state, node),
            _ => Self::visit_children(state, node),
        }
    }

    /// Extract a program or unit declaration as a node of `kind`; `keyword`
    /// heads the signature.
    fn visit_module(state: &mut ExtractionState, node: TsNode<'_>, kind: NodeKind, keyword: &str) {
        let name = Self::find_module_name(state, node);

        let graph_node = Node {
            signature: Some(format!("{keyword} {name}")),
            docstring: Self::extract_docstring(state, node),
            ..state.declaration(kind, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        Self::visit_children(state, node);
        state.node_stack.pop();
    }

    /// Visit the interface section of a unit.
    fn visit_interface_section(state: &mut ExtractionState, node: TsNode<'_>) {
        state.language.in_implementation = false;
        state.language.current_visibility = Visibility::Pub;
        Self::visit_children(state, node);
    }

    /// Visit the implementation section of a unit.
    fn visit_implementation_section(state: &mut ExtractionState, node: TsNode<'_>) {
        state.language.in_implementation = true;
        state.language.current_visibility = Visibility::Private;
        Self::visit_children(state, node);
    }

    /// Extract a uses clause (e.g., `uses SysUtils, Classes;`).
    fn visit_uses_clause(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "moduleName" {
                Self::visit_single_use(state, child);
            }
        }
    }

    /// Extract a single uses reference as a Use node.
    fn visit_single_use(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || state.node_text(node).to_string(),
            |n| state.node_text(n).to_string(),
        );

        let graph_node = Node {
            signature: Some(format!("uses {name}")),
            visibility: Visibility::Private,
            ..state.declaration(NodeKind::Use, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.push_reference(&id, name, EdgeKind::Uses, node);
    }

    /// Visit a type section (declTypes), processing each type declaration.
    fn visit_type_section(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "declType" {
                Self::visit_type_decl(state, child);
            }
        }
    }

    /// Visit a single type declaration (declType).
    /// Dispatches based on whether it's a class, record, interface, or type alias.
    fn visit_type_decl(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        if let Some(class_node) = find_direct_child_by_kind(node, "declClass") {
            if find_direct_child_by_kind(class_node, "kRecord").is_some() {
                Self::visit_record_or_interface_type(
                    state,
                    &name,
                    class_node,
                    node,
                    NodeKind::PascalRecord,
                    "record",
                    Self::visit_record_body,
                );
            } else {
                Self::visit_class_type(state, &name, class_node, node);
            }
        } else if let Some(intf_node) = find_direct_child_by_kind(node, "declIntf") {
            Self::visit_record_or_interface_type(
                state,
                &name,
                intf_node,
                node,
                NodeKind::Interface,
                "interface",
                Self::visit_interface_body,
            );
        } else {
            // Plain type alias (e.g., TMyAlias = Integer).
            Self::visit_type_alias(state, &name, node);
        }
    }

    /// Extract a class type declaration.
    fn visit_class_type(
        state: &mut ExtractionState,
        name: &str,
        class_node: TsNode<'_>,
        decl_node: TsNode<'_>,
    ) {
        let visibility = if state.language.in_implementation {
            Visibility::Private
        } else {
            Visibility::Pub
        };
        let docstring = Self::extract_docstring(state, decl_node);

        let mut sig = format!("{name} = class");
        if let Some(parent_ref) = find_direct_child_by_kind(class_node, "typeref") {
            let parent_name = state.node_text(parent_ref);
            sig = format!("{name} = class({parent_name})");
        }

        let graph_node = Node {
            signature: Some(sig),
            docstring,
            visibility,
            ..state.declaration(NodeKind::Class, name, decl_node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(parent_ref) = find_direct_child_by_kind(class_node, "typeref") {
            let parent_name = state.node_text(parent_ref);
            state.push_reference(&id, parent_name, EdgeKind::Extends, parent_ref);
        }

        state.class_depth += 1;
        let saved_visibility = state.language.current_visibility.clone();
        // Default visibility inside a class is Pub (for undeclared section).
        state.language.current_visibility = Visibility::Pub;
        state.node_stack.push((name.to_string(), id));
        Self::visit_class_body(state, class_node);
        state.node_stack.pop();
        state.language.current_visibility = saved_visibility;
        state.class_depth -= 1;
    }

    /// Extract a record or interface type declaration as a node of `kind`
    /// (signature `{name} = {keyword}`), then walk its members with `visit_body`.
    fn visit_record_or_interface_type(
        state: &mut ExtractionState,
        name: &str,
        body_node: TsNode<'_>,
        decl_node: TsNode<'_>,
        kind: NodeKind,
        keyword: &str,
        visit_body: fn(&mut ExtractionState, TsNode<'_>),
    ) {
        let visibility = if state.language.in_implementation {
            Visibility::Private
        } else {
            Visibility::Pub
        };
        let docstring = Self::extract_docstring(state, decl_node);

        let graph_node = Node {
            signature: Some(format!("{name} = {keyword}")),
            docstring,
            visibility,
            ..state.declaration(kind, name, decl_node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name.to_string(), id));
        visit_body(state, body_node);
        state.node_stack.pop();
    }

    /// Extract a type alias declaration.
    fn visit_type_alias(state: &mut ExtractionState, name: &str, decl_node: TsNode<'_>) {
        let visibility = if state.language.in_implementation {
            Visibility::Private
        } else {
            Visibility::Pub
        };
        let docstring = Self::extract_docstring(state, decl_node);
        let text = state.node_text(decl_node);

        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            docstring,
            visibility,
            ..state.declaration(NodeKind::TypeAlias, name, decl_node)
        };
        state.push_declaration(graph_node);
    }

    /// Visit children of a class body, handling visibility sections, fields, etc.
    fn visit_class_body(state: &mut ExtractionState, class_node: TsNode<'_>) {
        for child in class_node.children(&mut class_node.walk()) {
            match child.kind() {
                "declSection" => Self::visit_visibility_section(state, child),
                "declField" => Self::visit_member(state, child, NodeKind::Field),
                "declProc" => Self::visit_class_method_decl(state, child),
                "declProp" => Self::visit_member(state, child, NodeKind::Property),
                _ => {}
            }
        }
    }

    /// Visit children of a record body (fields only).
    fn visit_record_body(state: &mut ExtractionState, class_node: TsNode<'_>) {
        for child in class_node.children(&mut class_node.walk()) {
            if child.kind() == "declField" {
                Self::visit_member(state, child, NodeKind::Field);
            }
        }
    }

    /// Visit children of an interface body (method declarations).
    fn visit_interface_body(state: &mut ExtractionState, intf_node: TsNode<'_>) {
        for child in intf_node.children(&mut intf_node.walk()) {
            if child.kind() == "declProc" {
                Self::visit_interface_method_decl(state, child);
            }
        }
    }

    /// Visit a visibility section (public, private, protected) and update `current_visibility`.
    fn visit_visibility_section(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "kPublic" => state.language.current_visibility = Visibility::Pub,
                "kPrivate" => state.language.current_visibility = Visibility::Private,
                "kProtected" => state.language.current_visibility = Visibility::PubSuper,
                "declField" => Self::visit_member(state, child, NodeKind::Field),
                "declProc" => Self::visit_class_method_decl(state, child),
                "declProp" => Self::visit_member(state, child, NodeKind::Property),
                _ => {}
            }
        }
    }

    /// Extract a field (`NodeKind::Field`) or property (`NodeKind::Property`) declaration.
    fn visit_member(state: &mut ExtractionState, node: TsNode<'_>, kind: NodeKind) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );
        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            visibility: state.language.current_visibility.clone(),
            ..state.declaration(kind, name.clone(), node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a method declaration inside a class.
    fn visit_class_method_decl(state: &mut ExtractionState, node: TsNode<'_>) {
        let (_kind_str, node_kind) = Self::determine_proc_kind(node);
        let name = Self::find_proc_name(state, node);
        let text = state.node_text(node);
        let metrics = count_complexity(node, &PASCAL_COMPLEXITY, state.source);

        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            visibility: state.language.current_visibility.clone(),
            ..state.measured_declaration(node_kind, name.clone(), node, metrics)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a method declaration inside an interface type.
    fn visit_interface_method_decl(state: &mut ExtractionState, node: TsNode<'_>) {
        let (_, node_kind) = Self::determine_proc_kind(node);
        let name = Self::find_proc_name(state, node);
        let text = state.node_text(node);
        let metrics = count_complexity(node, &PASCAL_COMPLEXITY, state.source);

        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            ..state.measured_declaration(node_kind, name.clone(), node, metrics)
        };
        state.push_declaration(graph_node);
    }

    /// Visit a const (declConsts) or var (declVars) section, emitting each
    /// `item_kind` child as a node of `kind`.
    fn visit_decl_section(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        item_kind: &str,
        kind: NodeKind,
    ) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == item_kind {
                Self::visit_decl(state, child, kind.clone());
            }
        }
    }

    /// Extract a single constant (`Const`) or variable (`Static`) declaration.
    fn visit_decl(state: &mut ExtractionState, node: TsNode<'_>, kind: NodeKind) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );
        let text = state.node_text(node);

        let visibility = if state.language.in_implementation {
            Visibility::Private
        } else {
            Visibility::Pub
        };

        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            visibility,
            ..state.declaration(kind, name.clone(), node)
        };
        state.push_declaration(graph_node);
    }

    /// Visit a function/procedure definition (defProc), which has a declProc and block.
    fn visit_def_proc(state: &mut ExtractionState, node: TsNode<'_>) {
        let decl = find_direct_child_by_kind(node, "declProc");
        let block = find_direct_child_by_kind(node, "block");

        if let Some(decl_node) = decl {
            let (kind_str, node_kind) = Self::determine_proc_kind(decl_node);
            let name = Self::find_proc_name(state, decl_node);
            let decl_text = state.node_text(decl_node);
            let docstring = Self::extract_docstring(state, node);

            // For method implementations like TMyClass.DoSomething, use the full name
            // but detect if it's a class method.
            let (is_method, class_name, method_name) = Self::parse_dotted_name(state, decl_node);
            let display_name = if is_method {
                method_name.clone()
            } else {
                name.clone()
            };

            let actual_kind = if is_method {
                if kind_str == "constructor" {
                    NodeKind::Constructor
                } else {
                    NodeKind::Method
                }
            } else {
                node_kind.clone()
            };

            let visibility = if state.language.in_implementation {
                Visibility::Private
            } else {
                Visibility::Pub
            };

            let metrics = count_complexity(node, &PASCAL_COMPLEXITY, state.source);
            let graph_node = Node {
                signature: Some(decl_text.trim().trim_end_matches(';').trim().to_string()),
                docstring,
                visibility,
                ..state.measured_declaration(actual_kind, display_name, node, metrics)
            };
            let id = graph_node.id.clone();
            state.push_declaration(graph_node);

            // If this is a method implementation, create a Receives edge to the class.
            if is_method && !class_name.is_empty() {
                state.push_reference(&id, class_name, EdgeKind::Receives, node);
            }

            if let Some(block_node) = block {
                Self::extract_call_sites(state, block_node, &id);
            }
        }
    }

    /// Find the module name from a program or unit node.
    fn find_module_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        if let Some(mod_name) = find_direct_child_by_kind(node, "moduleName") {
            if let Some(ident) = find_direct_child_by_kind(mod_name, "identifier") {
                return state.node_text(ident).to_string();
            }
            return state.node_text(mod_name).to_string();
        }
        "<unknown>".to_string()
    }

    /// Determine the procedure kind from a declProc node.
    /// Returns (`kind_str`, `NodeKind`).
    fn determine_proc_kind(node: TsNode<'_>) -> (&'static str, NodeKind) {
        if find_direct_child_by_kind(node, "kConstructor").is_some() {
            ("constructor", NodeKind::Constructor)
        } else if find_direct_child_by_kind(node, "kDestructor").is_some() {
            ("destructor", NodeKind::Method)
        } else if find_direct_child_by_kind(node, "kProcedure").is_some() {
            ("procedure", NodeKind::Procedure)
        } else if find_direct_child_by_kind(node, "kFunction").is_some() {
            ("function", NodeKind::Function)
        } else {
            ("unknown", NodeKind::Function)
        }
    }

    /// Find the procedure/function name from a declProc node.
    /// Handles both simple names and dotted names (e.g., TMyClass.DoSomething).
    fn find_proc_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        // Check for genericDot first (dotted name like TMyClass.DoSomething).
        if let Some(dot_node) = find_direct_child_by_kind(node, "genericDot") {
            return state.node_text(dot_node).to_string();
        }
        find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        )
    }

    /// Parse a dotted name from a declProc node.
    /// Returns (`is_method`, `class_name`, `method_name`).
    fn parse_dotted_name(state: &ExtractionState, decl_node: TsNode<'_>) -> (bool, String, String) {
        if let Some(dot_node) = find_direct_child_by_kind(decl_node, "genericDot") {
            // genericDot has identifiers separated by kDot.
            let mut identifiers = Vec::new();
            for child in dot_node.children(&mut dot_node.walk()) {
                if child.kind() == "identifier" {
                    identifiers.push(state.node_text(child).to_string());
                }
            }
            if identifiers.len() >= 2 {
                let class_name = identifiers[0].clone();
                let method_name = identifiers[identifiers.len() - 1].clone();
                return (true, class_name, method_name);
            }
        }
        (false, String::new(), String::new())
    }

    /// Recursively find exprCall nodes and create unresolved Calls references.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                match child.kind() {
                    "exprCall" => {
                        // The callee is the first child (identifier or expression).
                        if let Some(callee) = child.named_child(0) {
                            let callee_name = state.node_text(callee);
                            state.push_reference(fn_node_id, callee_name, EdgeKind::Calls, child);
                        }
                        Self::extract_call_sites(state, child, fn_node_id);
                    }
                    "statement" => {
                        // Check if statement has a direct identifier child that looks like
                        // a procedure call without parentheses (e.g., `DoOtherThing;`).
                        // In tree-sitter-pascal, a bare procedure call appears as
                        // statement > identifier > ;
                        let first_child = child.named_child(0);
                        if let Some(fc) = first_child
                            && fc.kind() == "identifier"
                        {
                            // Check there's no exprCall - just a bare identifier.
                            let has_call = find_direct_child_by_kind(child, "exprCall").is_some();
                            if !has_call {
                                let callee_name = state.node_text(fc);
                                // Skip some keywords that aren't calls.
                                if !matches!(
                                    callee_name,
                                    "inherited" | "break" | "continue" | "exit"
                                ) {
                                    state.push_reference(
                                        fn_node_id,
                                        callee_name,
                                        EdgeKind::Calls,
                                        fc,
                                    );
                                }
                            }
                        }
                        Self::extract_call_sites(state, child, fn_node_id);
                    }
                    _ => {
                        Self::extract_call_sites(state, child, fn_node_id);
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Extract docstrings from preceding comment nodes.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        docstring_from_preceding_comments(state.source, node, Self::clean_comment)
    }

    /// Strip comment markers from a single Pascal comment text.
    fn clean_comment(comment: &str) -> String {
        let trimmed = comment.trim();
        if let Some(stripped) = trimmed.strip_prefix("//") {
            stripped.strip_prefix(' ').unwrap_or(stripped).to_string()
        } else if trimmed.starts_with('{') && trimmed.ends_with('}') {
            let inner = &trimmed[1..trimmed.len() - 1];
            inner.trim().to_string()
        } else if trimmed.starts_with("(*") && trimmed.ends_with("*)") {
            let inner = &trimmed[2..trimmed.len() - 2];
            inner
                .lines()
                .map(str::trim)
                .collect::<Vec<_>>()
                .join("\n")
                .trim()
                .to_string()
        } else {
            trimmed.to_string()
        }
    }
}

impl crate::LanguageExtractor for PascalExtractor {
    fn extensions(&self) -> &[&str] {
        &["pas", "pp", "dpr", "lpr"]
    }

    fn language_name(&self) -> &'static str {
        "Pascal"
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
