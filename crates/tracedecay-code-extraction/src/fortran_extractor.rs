/// Tree-sitter based Fortran source code extractor.
///
/// Parses Fortran source files and emits nodes and edges for the code graph.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::complexity::{FORTRAN_COMPLEXITY, count_complexity};
use crate::traversal::find_direct_child_by_kind;
use crate::types::{EdgeKind, Node, NodeKind};

/// Extracts code graph nodes and edges from Fortran source files using tree-sitter.
pub struct FortranExtractor;

impl FortranExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        // The keyword that opens a definition has the same kind as the definition.
        if !node.is_named() {
            return;
        }
        match node.kind() {
            "module" => Self::visit_module(state, node),
            "program" => Self::visit_program(state, node),
            "subroutine" => Self::visit_procedure(state, node, "subroutine_statement"),
            "function" => Self::visit_procedure(state, node, "function_statement"),
            "derived_type_definition" => Self::visit_derived_type(state, node),
            "interface" => Self::visit_interface(state, node),
            "variable_declaration" => Self::visit_variable_declaration(state, node),
            "use_statement" => Self::visit_use_statement(state, node),
            "internal_procedures" => Self::visit_children(state, node),
            _ => {}
        }
    }

    /// Extract a module definition.
    fn visit_module(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::find_module_name(state, node);
        let docstring = Self::extract_docstring(state, node);

        let text = state.node_text(node);
        let signature = text
            .lines()
            .next()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty());

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Module, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name.clone(), id));
        Self::visit_children(state, node);
        state.node_stack.pop();
    }

    /// Extract a program definition (treated as a Function node).
    fn visit_program(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::find_program_name(state, node);
        let docstring = Self::extract_docstring(state, node);

        let text = state.node_text(node);
        let signature = text
            .lines()
            .next()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty());

        let metrics = count_complexity(node, &FORTRAN_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            ..state.measured_declaration(NodeKind::Function, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name.clone(), id.clone()));
        Self::visit_children(state, node);
        Self::extract_call_sites(state, node, &id);
        state.node_stack.pop();
    }

    /// Extract a subroutine or function definition whose header is a
    /// `statement_kind` child.
    fn visit_procedure(state: &mut ExtractionState, node: TsNode<'_>, statement_kind: &str) {
        let name = Self::find_procedure_name(state, node, statement_kind);
        let docstring = Self::extract_docstring(state, node);

        let signature = Self::extract_first_line_signature(state, node);
        let metrics = count_complexity(node, &FORTRAN_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            ..state.measured_declaration(NodeKind::Function, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_call_sites(state, node, &id);
    }

    /// Extract a derived type definition (Fortran's struct equivalent).
    fn visit_derived_type(state: &mut ExtractionState, node: TsNode<'_>) {
        let (name, base_type) = Self::find_derived_type_info(state, node);
        let docstring = Self::extract_docstring(state, node);

        let text = state.node_text(node);
        let signature = text
            .lines()
            .next()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty());

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Struct, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        // Extends edge for base type (type, extends(BaseType) :: DerivedType).
        if let Some(base_name) = base_type {
            state.push_reference(&id, base_name, EdgeKind::Extends, node);
        }

        state.node_stack.push((name.clone(), id));
        Self::visit_derived_type_fields(state, node);
        state.node_stack.pop();
    }

    /// Visit `variable_declaration` children inside a `derived_type_definition` to extract fields.
    fn visit_derived_type_fields(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "variable_declaration" {
                Self::visit_field(state, child);
            }
        }
    }

    /// Extract a field from a `variable_declaration` inside a derived type.
    fn visit_field(state: &mut ExtractionState, node: TsNode<'_>) {
        // The field name is in the `declarator` field, which is an `identifier`.
        let name = node.child_by_field_name("declarator").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Field, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract an interface definition.
    fn visit_interface(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::find_interface_name(state, node);
        let docstring = Self::extract_docstring(state, node);

        let text = state.node_text(node);
        let signature = text
            .lines()
            .next()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty());

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Interface, name.clone(), node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a `variable_declaration` at module/program scope.
    ///
    /// If it has a `parameter` `type_qualifier` and an `init_declarator`, treat it as a Const.
    fn visit_variable_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        // Check for `parameter` attribute (Fortran constant).
        if !Self::has_parameter_attribute(state, node) {
            return;
        }

        // Look for init_declarator child with left (name) and right (value).
        let declarator = node.child_by_field_name("declarator");
        if let Some(decl) = declarator
            && decl.kind() == "init_declarator"
        {
            let name = decl.child_by_field_name("left").map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            );

            let docstring = Self::extract_docstring(state, node);
            let text = state.node_text(node);

            let graph_node = Node {
                signature: Some(text.trim().to_string()),
                docstring,
                ..state.declaration(NodeKind::Const, name, node)
            };
            state.push_declaration(graph_node);
        }
    }

    /// Extract a use statement.
    fn visit_use_statement(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "module_name").map_or_else(
            || "<unknown>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let graph_node = state.declaration(NodeKind::Use, name, node);
        state.push_declaration(graph_node);
    }

    /// Find the module name from a module node.
    /// Structure: module -> `module_statement` -> name
    fn find_module_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        find_direct_child_by_kind(node, "module_statement")
            .and_then(|stmt| find_direct_child_by_kind(stmt, "name"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            )
    }

    /// Find the program name from a program node.
    /// Structure: program -> `program_statement` -> name
    fn find_program_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        find_direct_child_by_kind(node, "program_statement")
            .and_then(|stmt| find_direct_child_by_kind(stmt, "name"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            )
    }

    /// Find the procedure name from a subroutine or function node.
    /// Structure: subroutine -> `subroutine_statement` (field name="name"),
    /// function -> `function_statement` (field name="name")
    fn find_procedure_name(
        state: &ExtractionState,
        node: TsNode<'_>,
        statement_kind: &str,
    ) -> String {
        find_direct_child_by_kind(node, statement_kind)
            .and_then(|stmt| stmt.child_by_field_name("name"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            )
    }

    /// Find the derived type name and optional base type.
    /// Structure: `derived_type_definition` -> `derived_type_statement` -> `type_name`, optional `base_type_specifier`
    fn find_derived_type_info(
        state: &ExtractionState,
        node: TsNode<'_>,
    ) -> (String, Option<String>) {
        let stmt = find_direct_child_by_kind(node, "derived_type_statement");
        let name = stmt
            .and_then(|s| find_direct_child_by_kind(s, "type_name"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            );

        let base_type = stmt
            .and_then(|s| s.child_by_field_name("base"))
            .and_then(|base_spec| find_direct_child_by_kind(base_spec, "identifier"))
            .map(|n| state.node_text(n).to_string());

        (name, base_type)
    }

    /// Find the interface name.
    /// Structure: interface -> `interface_statement` -> name
    fn find_interface_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        find_direct_child_by_kind(node, "interface_statement")
            .and_then(|stmt| find_direct_child_by_kind(stmt, "name"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            )
    }

    /// Check if a `variable_declaration` has a `parameter` attribute.
    fn has_parameter_attribute(state: &ExtractionState, node: TsNode<'_>) -> bool {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "type_qualifier" {
                let text = state.node_text(child);
                if text.to_lowercase() == "parameter" {
                    return true;
                }
            }
        }
        false
    }

    /// Extract the first line of a node as its signature.
    fn extract_first_line_signature(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        let first_line = text.lines().next()?.trim().to_string();
        if first_line.is_empty() {
            None
        } else {
            Some(first_line)
        }
    }

    /// Extract docstrings from `! comment` lines preceding definitions.
    ///
    /// Fortran uses comment lines (! ...) as documentation. We look for `comment`
    /// sibling nodes that immediately precede the given definition node.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut comments: Vec<String> = Vec::new();
        let mut prev = node.prev_named_sibling();
        while let Some(prev_node) = prev {
            if prev_node.kind() == "comment" {
                let text = state.node_text(prev_node);
                let stripped = text.trim_start_matches('!').trim().to_string();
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

    /// Recursively find call nodes inside a given node and create unresolved Calls references.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "subroutine_call" => {
                    // subroutine_call has a `subroutine` field pointing to the identifier.
                    if let Some(sub_node) = child.child_by_field_name("subroutine") {
                        let callee_name = state.node_text(sub_node);
                        state.push_reference(fn_node_id, callee_name, EdgeKind::Calls, child);
                    }
                    Self::extract_call_sites(state, child, fn_node_id);
                }
                "call_expression" => {
                    // call_expression: first named child is typically the identifier.
                    if let Some(ident) = child.named_child(0)
                        && ident.kind() == "identifier"
                    {
                        let callee_name = state.node_text(ident);
                        state.push_reference(fn_node_id, callee_name, EdgeKind::Calls, child);
                    }
                    Self::extract_call_sites(state, child, fn_node_id);
                }
                // Skip nested subroutine/function definitions.
                "subroutine" | "function" | "module" | "program" => {}
                _ => {
                    Self::extract_call_sites(state, child, fn_node_id);
                }
            }
        }
    }
}

impl crate::LanguageExtractor for FortranExtractor {
    fn extensions(&self) -> &[&str] {
        &["f90", "f95", "f03", "f08", "f18", "f", "for"]
    }

    fn language_name(&self) -> &'static str {
        "Fortran"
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
