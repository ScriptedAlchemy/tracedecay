use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::complexity::{ComplexityMetrics, R_COMPLEXITY, count_complexity};
use crate::types::{EdgeKind, Node, NodeKind};

pub struct RExtractor;

impl RExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                Self::visit_node(state, cursor.node());
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "binary_operator" => Self::visit_assignment(state, node),
            _ => Self::visit_children(state, node),
        }
    }

    /// Handles `name <- function(...)` and `name = function(...)` assignments.
    fn visit_assignment(state: &mut ExtractionState, node: TsNode<'_>) {
        // tree-sitter-r binary_operator: child(0)=lhs, child(1)=op, child(2)=rhs
        let (Some(lhs), Some(op_node), Some(rhs)) = (node.child(0), node.child(1), node.child(2))
        else {
            return;
        };

        let op = state.node_text(op_node);
        if op != "<-" && op != "=" && op != "<<-" {
            // Not an assignment; still recurse to find nested assignments.
            Self::visit_children(state, node);
            return;
        }

        if rhs.kind() != "function_definition" {
            // Could be a nested assignment; recurse into rhs.
            Self::visit_node(state, rhs);
            return;
        }

        // Extract function name. Handle simple identifiers and `pkg::fn` forms.
        let name = match lhs.kind() {
            "namespace_operator" => {
                // pkg::fn. Use the rightmost identifier
                lhs.child(lhs.child_count() - 1)
                    .map_or_else(|| state.node_text(lhs), |n| state.node_text(n))
            }
            // identifier and any other shape: fall back to raw text.
            _ => state.node_text(lhs),
        };

        let docstring = Self::extract_docstring(state, node);
        let signature = Self::extract_signature(state, rhs);

        let metrics = if rhs.child_count() > 0 {
            count_complexity(rhs, &R_COMPLEXITY, state.source)
        } else {
            ComplexityMetrics::default()
        };

        let graph_node = Node {
            signature,
            docstring,
            unsafe_blocks: 0,
            ..state.measured_declaration(NodeKind::Function, name, node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(body) = rhs.child_by_field_name("body") {
            Self::extract_calls(state, body, &id);
        }
    }

    fn extract_calls(state: &mut ExtractionState, node: TsNode<'_>, fn_id: &str) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "call" {
                // function name is the first child (the callee)
                if let Some(callee) = child.child(0) {
                    let name = state.node_text(callee);
                    state.push_reference(fn_id, name, EdgeKind::Calls, child);
                }
                Self::extract_calls(state, child, fn_id);
            } else if child.kind() != "function_definition" {
                Self::extract_calls(state, child, fn_id);
            }
        }
    }

    fn extract_signature(state: &ExtractionState, fn_def: TsNode<'_>) -> Option<String> {
        // Signature = "function(param1, param2, ...)"
        if let Some(params) = fn_def.child_by_field_name("parameters") {
            return Some(format!("function{}", state.node_text(params)));
        }
        let text = state.node_text(fn_def);
        text.lines().next().map(|l| l.trim().to_string())
    }

    /// Roxygen2-style docstrings start with `#'`.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut comments = Vec::new();
        let mut prev = node.prev_named_sibling();
        while let Some(p) = prev {
            if p.kind() == "comment" {
                let text = state.node_text(p);
                if text.starts_with("#'") {
                    comments.push(text.trim_start_matches("#'").trim().to_string());
                    prev = p.prev_named_sibling();
                } else {
                    break;
                }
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
}

impl crate::LanguageExtractor for RExtractor {
    fn extensions(&self) -> &[&str] {
        &["r", "R"]
    }

    fn language_name(&self) -> &'static str {
        "R"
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
