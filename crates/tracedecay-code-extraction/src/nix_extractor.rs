/// Tree-sitter based Nix source code extractor.
///
/// Parses Nix source files and emits nodes and edges for the code graph.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::{ExtractionState, local_node_id};
use crate::complexity::{ComplexityMetrics, NIX_COMPLEXITY, count_complexity};
use crate::types::{Edge, EdgeKind, Node, NodeKind};

/// Extracts code graph nodes and edges from Nix source files using tree-sitter.
pub struct NixExtractor;

impl NixExtractor {
    /// Visit all children of a node.
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    /// Visit a single AST node, dispatching on its type.
    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "let_expression" => Self::visit_let_expression(state, node),
            "binding" => Self::visit_binding(state, node),
            "inherit" | "inherit_from" => Self::visit_inherit(state, node),
            // Recurse through structural nodes that wrap definitions.
            "function_expression"
            | "binding_set"
            | "apply_expression"
            | "parenthesized_expression" => {
                Self::visit_children(state, node);
            }
            // Recurse into top-level attrset expressions (e.g., flake.nix root).
            "attrset_expression" => {
                Self::visit_attrset_bindings(state, node);
            }
            _ => {}
        }
    }

    fn visit_let_expression(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "binding_set" {
                Self::visit_children(state, child);
            }
        }

        // Process the body field (the expression after `in`).
        // If it's an attrset, extract its bindings and inherits.
        if let Some(body) = node.child_by_field_name("body")
            && body.kind() == "attrset_expression"
        {
            Self::visit_attrset_bindings(state, body);
        }
    }

    /// Visit a binding node. Classify as Function, Module, or Const based on the value.
    fn visit_binding(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_binding_name(state, node);
        let Some(name) = name else {
            return;
        };

        let expr = node.child_by_field_name("expression");

        let docstring = Self::extract_docstring(state, node);

        // In flake.nix files, known output attrs are forced to Module classification.
        let force_module = Self::is_flake_file(state) && Self::is_flake_output_attr(&name);

        // Whether the expression is a builder call (derivation). The attrset
        // argument is re-resolved below when extracting derivation fields.
        let is_builder = expr.is_some_and(|e| Self::is_builder_call(state, e).is_some());

        // Classify based on value expression type
        let classification = if force_module {
            Some(BindingKind::Module)
        } else {
            expr.map(|e| Self::classify_expression(e))
        };

        match classification {
            Some(BindingKind::Function) => {
                let kind = NodeKind::Function;
                let signature = Self::extract_function_signature(state, node);
                let metrics = if let Some(expr_node) = expr {
                    if expr_node.child_count() > 0 {
                        count_complexity(expr_node, &NIX_COMPLEXITY, state.source)
                    } else {
                        ComplexityMetrics::default()
                    }
                } else {
                    ComplexityMetrics::default()
                };

                let graph_node = Node {
                    signature,
                    docstring,
                    ..state.measured_declaration(kind, name.clone(), node, metrics)
                };
                let id = graph_node.id.clone();
                state.push_declaration(graph_node);

                // Extract call sites from the function body.
                if let Some(expr_node) = expr {
                    Self::extract_call_sites(state, expr_node, &id);
                }

                // Also recurse into the function body for nested definitions.
                // This is needed for flake.nix outputs which wrap definitions
                // inside function bodies, apply expressions, and let expressions.
                if let Some(expr_node) = expr {
                    state.node_stack.push((name.clone(), id));
                    Self::visit_function_body_for_defs(state, expr_node);
                    state.node_stack.pop();
                }
            }
            Some(BindingKind::Module) => {
                let kind = NodeKind::Module;

                let text = state.node_text(node);
                let signature = text
                    .lines()
                    .next()
                    .map(|l| l.trim().to_string())
                    .filter(|l| !l.is_empty());

                let graph_node = Node {
                    signature,
                    docstring,
                    ..state.declaration(kind, name.clone(), node)
                };
                let id = graph_node.id.clone();
                state.push_declaration(graph_node);

                // Visit bindings inside the attrset (module body).
                // Also handle builder calls whose attrset arguments contain fields.
                if let Some(expr_node) = expr {
                    state.node_stack.push((name.clone(), id.clone()));
                    if expr_node.kind() == "attrset_expression" {
                        Self::visit_attrset_bindings(state, expr_node);
                    } else if let Some((_callee, attrset_node)) =
                        Self::is_builder_call(state, expr_node)
                    {
                        // Forced-Module binding with a builder call: extract derivation fields.
                        Self::extract_derivation_fields(state, attrset_node, &id);
                    }
                    state.node_stack.pop();
                }
            }
            _ => {
                // Const binding.
                let kind = NodeKind::Const;

                let text = state.node_text(node);
                let signature = Some(text.lines().next().unwrap_or("").trim().to_string())
                    .filter(|s| !s.is_empty());

                let graph_node = Node {
                    signature,
                    docstring,
                    ..state.declaration(kind, name.clone(), node)
                };
                let id = graph_node.id.clone();
                state.push_declaration(graph_node);

                // If this is a builder call, extract derivation fields.
                if is_builder {
                    if let Some(expr_node) = expr
                        && let Some((_callee, attrset_node)) =
                            Self::is_builder_call(state, expr_node)
                    {
                        let parent_id_for_fields = id;
                        Self::extract_derivation_fields(state, attrset_node, &parent_id_for_fields);
                    }
                } else {
                    // Check for import paths in non-function bindings.
                    if let Some(expr_node) = expr {
                        Self::check_import_in_expr(state, expr_node);
                    }
                }
            }
        }
    }

    /// Visit bindings inside an `attrset_expression` (used for module bodies).
    fn visit_attrset_bindings(state: &mut ExtractionState, node: TsNode<'_>) {
        // attrset_expression contains binding_set
        for child in node.children(&mut node.walk()) {
            if child.kind() == "binding_set" {
                // Visit bindings and inherits inside the binding_set
                for item in child.children(&mut child.walk()) {
                    match item.kind() {
                        "binding" => Self::visit_binding(state, item),
                        "inherit" | "inherit_from" => Self::visit_inherit(state, item),
                        _ => {}
                    }
                }
            }
        }
    }

    /// Visit an inherit or `inherit_from` node. Creates Use nodes for imported attributes.
    fn visit_inherit(state: &mut ExtractionState, node: TsNode<'_>) {
        // inherit has `inherited_attrs` with attr children
        // inherit_from has `expression` and `inherited_attrs`

        // Find inherited_attrs
        for child in node.children(&mut node.walk()) {
            if child.kind() == "inherited_attrs" {
                // Each attr child is an identifier being imported
                for attr in child.children(&mut child.walk()) {
                    if attr.kind() == "identifier" {
                        let attr_name = state.node_text(attr);
                        let kind = NodeKind::Use;
                        let qualified_name = format!("{}::{}", state.qualified_prefix(), attr_name);
                        let attr_line = attr.start_position().row as u32;

                        let graph_node = Node {
                            qualified_name,
                            start_line: attr_line,
                            attrs_start_line: attr_line,
                            end_line: attr.end_position().row as u32,
                            start_column: attr.start_position().column as u32,
                            end_column: attr.end_position().column as u32,
                            ..state.declaration(kind, attr_name, node)
                        };
                        let id = graph_node.id.clone();
                        state.push_declaration(graph_node);

                        // Also create an unresolved Uses ref
                        state.push_reference(&id, attr_name, EdgeKind::Uses, node);
                    }
                }
            }
        }
    }

    // Classification helpers

    /// Classify a binding's value expression.
    fn classify_expression(node: TsNode<'_>) -> BindingKind {
        match node.kind() {
            "function_expression" => BindingKind::Function,
            "attrset_expression" => {
                // Check if the attrset has named bindings (not just simple values).
                // If it has binding children with function values, treat as Module.
                if Self::attrset_has_named_bindings(node) {
                    BindingKind::Module
                } else {
                    BindingKind::Const
                }
            }
            _ => BindingKind::Const,
        }
    }

    /// Check if an `attrset_expression` has named bindings (making it a module-like structure).
    fn attrset_has_named_bindings(node: TsNode<'_>) -> bool {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "binding_set" {
                for item in child.children(&mut child.walk()) {
                    if item.kind() == "binding" {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// Recurse into a function body to find nested definitions.
    /// This walks through `function_expression`, `apply_expression`, `let_expression`, etc.
    /// to find `attrset_expression` and `let_expression` nodes that contain bindings.
    fn visit_function_body_for_defs(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "function_expression" => {
                // Recurse into the function body
                Self::visit_children_for_defs(state, node);
            }
            "apply_expression" => {
                // Recurse into both function and argument
                Self::visit_children_for_defs(state, node);
            }
            "let_expression" => {
                Self::visit_let_expression(state, node);
            }
            "attrset_expression" => {
                Self::visit_attrset_bindings(state, node);
            }
            "parenthesized_expression" => {
                Self::visit_children_for_defs(state, node);
            }
            _ => {}
        }
    }

    fn visit_children_for_defs(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_function_body_for_defs(state, child);
        }
    }

    fn is_flake_file(state: &ExtractionState) -> bool {
        state.file_path.ends_with("flake.nix")
    }

    /// Check if a name is a known flake output attribute.
    fn is_flake_output_attr(name: &str) -> bool {
        FLAKE_OUTPUT_ATTRS.contains(&name)
    }

    /// Check if an expression node is a builder call (e.g., `pkgs.stdenv.mkDerivation { ... }`).
    /// Returns the last segment of the callee name if it matches a builder function.
    fn is_builder_call<'a>(
        state: &ExtractionState,
        node: TsNode<'a>,
    ) -> Option<(String, TsNode<'a>)> {
        if node.kind() != "apply_expression" {
            return None;
        }
        let func_node = node.child_by_field_name("function")?;
        let arg_node = node.child_by_field_name("argument")?;
        if arg_node.kind() != "attrset_expression" {
            return None;
        }

        // Extract the callee name and check its last segment
        let callee_name = Self::extract_callee_name(state, func_node)?;
        let last_segment = callee_name.rsplit('.').next().unwrap_or(&callee_name);
        if BUILDER_FUNCTIONS.contains(&last_segment) {
            Some((callee_name, arg_node))
        } else {
            None
        }
    }

    /// Extract Field nodes from the bindings inside a derivation attrset.
    fn extract_derivation_fields(
        state: &mut ExtractionState,
        attrset_node: TsNode<'_>,
        parent_id: &str,
    ) {
        for child in attrset_node.children(&mut attrset_node.walk()) {
            if child.kind() == "binding_set" {
                for item in child.children(&mut child.walk()) {
                    if item.kind() == "binding"
                        && let Some(field_name) = Self::extract_binding_name(state, item)
                    {
                        let start_line = item.start_position().row as u32;
                        let kind = NodeKind::Field;
                        let qualified_name =
                            format!("{}::{}", state.qualified_prefix(), field_name);
                        let id =
                            local_node_id(&state.file_path, state.source, &kind, &field_name, item);

                        let text = state.node_text(item);
                        let signature = text
                            .lines()
                            .next()
                            .map(|l| l.trim().to_string())
                            .filter(|l| !l.is_empty());

                        let graph_node = Node {
                            qualified_name,
                            signature,
                            ..state.declaration(kind, field_name, item)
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
        }
    }

    // Name/signature extraction

    /// Extract the name from a binding's attrpath.
    fn extract_binding_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        // binding has an attrpath child with attr children (identifiers)
        if let Some(attrpath) = node.child_by_field_name("attrpath") {
            // Take the first attr (identifier) from the attrpath
            for child in attrpath.children(&mut attrpath.walk()) {
                if child.kind() == "identifier" {
                    return Some(state.node_text(child).to_string());
                }
            }
        }
        None
    }

    /// Extract the function signature from a binding.
    fn extract_function_signature(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        // Take the first line as the signature
        let first_line = text.lines().next()?.trim().to_string();
        if first_line.is_empty() {
            None
        } else {
            Some(first_line)
        }
    }

    /// Extract docstrings from `# comment` lines preceding a node.
    ///
    /// In Nix, comments may be siblings of the node at the same level, or they
    /// may be at the parent level (e.g., a comment before `binding_set` in a
    /// `let_expression` or `attrset_expression`).
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut comments: Vec<String> = Vec::new();
        let mut prev = node.prev_named_sibling();

        // If no previous sibling at this level, check the parent's previous sibling.
        // This handles cases where the comment is a child of `let_expression` or
        // `attrset_expression` but the binding is inside `binding_set`.
        if prev.is_none()
            && let Some(parent) = node.parent()
            && parent.kind() == "binding_set"
        {
            prev = parent.prev_named_sibling();
        }

        while let Some(prev_node) = prev {
            if prev_node.kind() == "comment" {
                let text = state.node_text(prev_node);
                let stripped = text.trim_start_matches('#').trim().to_string();
                comments.push(stripped);
                prev = prev_node.prev_named_sibling();
            } else {
                break;
            }
        }
        if comments.is_empty() {
            return None;
        }
        comments.reverse();
        Some(comments.join("\n"))
    }

    /// Recursively find call nodes (`apply_expression`) and create unresolved Calls references.
    /// Also handles import path resolution.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "apply_expression" => {
                    // In Nix, apply_expression has `function` and `argument` fields.
                    // The function field can be a variable_expression or a select_expression.
                    let callee_name = child
                        .child_by_field_name("function")
                        .and_then(|func_node| Self::extract_callee_name(state, func_node));

                    if let Some(ref name) = callee_name {
                        state.push_reference(fn_node_id, name.clone(), EdgeKind::Calls, child);
                    }

                    // Import path resolution.
                    // When the callee is `import` and the argument is a path_expression,
                    // emit a Use node and an unresolved Uses ref for cross-file tracking.
                    if callee_name.as_deref() == Some("import")
                        && let Some(arg) = child.child_by_field_name("argument")
                        && arg.kind() == "path_expression"
                    {
                        let path_text = state.node_text(arg);
                        Self::emit_import_use_node(state, path_text, child);
                    }

                    // Recurse into the apply_expression for nested calls.
                    Self::extract_call_sites(state, child, fn_node_id);
                }
                // In Nix, lambdas are pervasive (e.g. callbacks to genList).
                // Recurse into nested function_expressions to capture calls.
                _ => {
                    Self::extract_call_sites(state, child, fn_node_id);
                }
            }
        }
    }

    /// Check for `import ./path` expressions in an arbitrary expression node (for non-function bindings).
    fn check_import_in_expr(state: &mut ExtractionState, node: TsNode<'_>) {
        if node.kind() == "apply_expression" {
            let callee_name = node
                .child_by_field_name("function")
                .and_then(|func_node| Self::extract_callee_name(state, func_node));
            if callee_name.as_deref() == Some("import")
                && let Some(arg) = node.child_by_field_name("argument")
                && arg.kind() == "path_expression"
            {
                let path_text = state.node_text(arg);
                Self::emit_import_use_node(state, path_text, node);
            }
        }
        // Recurse into children
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                Self::check_import_in_expr(state, cursor.node());
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Emit a Use node and Uses unresolved ref for an `import ./path.nix` expression.
    fn emit_import_use_node(state: &mut ExtractionState, path: &str, apply_node: TsNode<'_>) {
        let kind = NodeKind::Use;

        let graph_node = state.declaration(kind, path, apply_node);
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.push_reference(&id, path, EdgeKind::Uses, apply_node);
    }

    /// Extract the callee name from a function position in an `apply_expression`.
    fn extract_callee_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        match node.kind() {
            "variable_expression" => {
                // variable_expression has a `name` field (identifier)
                node.child_by_field_name("name")
                    .map(|n| state.node_text(n).to_string())
            }
            "select_expression" => {
                // select_expression: expression.attrpath
                // Extract the full dotted path for the callee name.
                Some(state.node_text(node).to_string())
            }
            "apply_expression" => {
                // Curried call: (f x) y. Extract the innermost function name
                node.child_by_field_name("function")
                    .and_then(|f| Self::extract_callee_name(state, f))
            }
            _ => Some(state.node_text(node).to_string()),
        }
    }
}

/// Internal classification of a binding's value.
enum BindingKind {
    Function,
    Module,
    Const,
}

/// Known Nix builder function names whose attrset arguments should produce Field nodes.
const BUILDER_FUNCTIONS: &[&str] = &[
    "mkDerivation",
    "mkShell",
    "buildPythonPackage",
    "buildGoModule",
    "buildRustPackage",
    "buildNpmPackage",
];

/// Known flake output attribute names that should be classified as Module nodes.
const FLAKE_OUTPUT_ATTRS: &[&str] = &[
    "packages",
    "devShells",
    "apps",
    "nixosModules",
    "nixosConfigurations",
    "overlays",
    "lib",
    "checks",
    "formatter",
];

impl crate::LanguageExtractor for NixExtractor {
    fn extensions(&self) -> &[&str] {
        &["nix"]
    }

    fn language_name(&self) -> &'static str {
        "Nix"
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
