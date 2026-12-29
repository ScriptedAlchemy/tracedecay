/// Tree-sitter based PowerShell source code extractor.
///
/// Parses PowerShell source files and emits nodes and edges for the code graph.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::complexity::{POWERSHELL_COMPLEXITY, count_complexity};
use crate::traversal::{find_descendant_by_kind, find_direct_child_by_kind};
use crate::types::{EdgeKind, Node, NodeKind};

/// Extracts code graph nodes and edges from PowerShell source files using tree-sitter.
pub struct PowerShellExtractor;

impl PowerShellExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "function_statement" => Self::visit_function(state, node),
            "pipeline" => Self::visit_pipeline(state, node),
            "statement_list" => Self::visit_children(state, node),
            _ => {}
        }
    }

    /// Visit a pipeline node, which can contain assignments (consts) or commands (imports).
    fn visit_pipeline(state: &mut ExtractionState, node: TsNode<'_>) {
        // A pipeline wraps either an assignment_expression or a pipeline_chain > command.
        if let Some(assignment) = find_direct_child_by_kind(node, "assignment_expression") {
            Self::visit_assignment(state, assignment, node);
        } else if let Some(chain) = find_direct_child_by_kind(node, "pipeline_chain")
            && let Some(command) = find_direct_child_by_kind(chain, "command")
        {
            Self::visit_command(state, command);
        }
    }

    /// Extract a function definition.
    fn visit_function(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "function_name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let kind = NodeKind::Function;
        let signature = Self::extract_function_signature(state, node);
        let docstring = Self::extract_docstring(state, node);
        let metrics = count_complexity(node, &POWERSHELL_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            ..state.measured_declaration(kind, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_call_sites(state, node, &id);
    }

    /// Extract a typed variable assignment at the top level as a Const.
    ///
    /// Matches patterns like `[int]$MaxRetries = 3`.
    /// The AST is: pipeline > `assignment_expression` > `left_assignment_expression` > ... > `cast_expression` > variable.
    fn visit_assignment(state: &mut ExtractionState, node: TsNode<'_>, pipeline_node: TsNode<'_>) {
        // Only treat top-level typed assignments as constants.
        // We detect a cast_expression inside the left_assignment_expression.
        let Some(left) = find_direct_child_by_kind(node, "left_assignment_expression") else {
            return;
        };

        let Some(cast) = find_descendant_by_kind(left, "cast_expression") else {
            return;
        };

        // The variable is a child of the cast_expression.
        let Some(var_node) = find_descendant_by_kind(cast, "variable") else {
            return;
        };

        let var_text = state.node_text(var_node);
        let name = var_text.trim_start_matches('$').to_string();

        let text = state.node_text(pipeline_node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Const, name, pipeline_node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a top-level command node.
    ///
    /// Detects `Import-Module` and dot-source (`. .\script.ps1`) as Use (import) nodes.
    fn visit_command(state: &mut ExtractionState, node: TsNode<'_>) {
        let cmd_name = node
            .child_by_field_name("command_name")
            .map_or_default(|n| state.node_text(n));

        if cmd_name == "Import-Module" {
            if let Some(elements) = node.child_by_field_name("command_elements")
                && let Some(token) = find_direct_child_by_kind(elements, "generic_token")
            {
                let module_name = state.node_text(token);
                Self::emit_use_node(state, node, module_name);
            }
        } else if find_direct_child_by_kind(node, "command_invokation_operator").is_some() {
            // Dot-source command: `. .\Utils.ps1`
            // The path is in command_name_expr > command_name.
            if let Some(name_expr) = node.child_by_field_name("command_name") {
                let path = state.node_text(name_expr);
                Self::emit_use_node(state, node, path);
            }
        }
    }

    /// Emit a Use (import) node for an import command.
    fn emit_use_node(state: &mut ExtractionState, node: TsNode<'_>, name: &str) {
        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Use, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract the function signature (first line of the definition).
    fn extract_function_signature(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        let first_line = text.lines().next()?.trim().to_string();
        if first_line.is_empty() {
            None
        } else {
            Some(first_line)
        }
    }

    /// Extract docstrings from preceding comment nodes.
    ///
    /// PowerShell uses `# comment` lines or `<# ... #>` block comments as documentation.
    /// We look for `comment` sibling nodes that immediately precede the given definition node.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut comments: Vec<String> = Vec::new();
        let mut prev = node.prev_named_sibling();
        while let Some(prev_node) = prev {
            if prev_node.kind() == "comment" {
                let text = state.node_text(prev_node);
                let stripped = if text.starts_with("<#") {
                    text.trim_start_matches("<#")
                        .trim_end_matches("#>")
                        .trim()
                        .to_string()
                } else {
                    text.trim_start_matches('#').trim().to_string()
                };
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

    /// Recursively find command nodes inside a given node and create unresolved Calls references.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "command" => {
                    if let Some(name_node) = child.child_by_field_name("command_name") {
                        let callee_name = state.node_text(name_node);
                        state.push_reference(fn_node_id, callee_name, EdgeKind::Calls, child);
                    }
                    Self::extract_call_sites(state, child, fn_node_id);
                }
                // Skip nested function definitions.
                "function_statement" => {}
                _ => {
                    Self::extract_call_sites(state, child, fn_node_id);
                }
            }
        }
    }
}

impl crate::LanguageExtractor for PowerShellExtractor {
    fn extensions(&self) -> &[&str] {
        &["ps1", "psm1"]
    }

    fn language_name(&self) -> &'static str {
        "PowerShell"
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
