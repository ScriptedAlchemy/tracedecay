/// Tree-sitter based Batch/CMD source code extractor.
///
/// Parses Windows Batch (.bat/.cmd) source files and emits nodes and edges for the code graph.
use std::time::Instant;

use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::complexity::ComplexityMetrics;
use crate::types::{EdgeKind, Node, NodeKind};

/// Extracts code graph nodes and edges from Batch/CMD source files using tree-sitter.
pub struct BatchExtractor;

/// Collects the direct children of `parent` into a `Vec` via cursor walk.
///
/// Tree-sitter's `parent.child(i)` is O(i), it walks sibling links, so a
/// `for i in 0..N { parent.child(i) }` loop is O(N²). Materializing once
/// up front gives O(N) build + O(1) lookups for the rest of the extraction.
fn collect_children(parent: TsNode<'_>) -> Vec<TsNode<'_>> {
    let mut out = Vec::with_capacity(parent.child_count() as usize);
    let mut cursor = parent.walk();
    if cursor.goto_first_child() {
        loop {
            out.push(cursor.node());
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }
    out
}

impl BatchExtractor {
    fn extract_tree(
        file_path: &str,
        source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtraction {
        let start = Instant::now();
        let mut state = ExtractionState::new(file_path, source);

        state.open_file(source, tree);

        let children = collect_children(tree.root_node());
        let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |child| {
            Self::visit_root_child(&mut state, &children, child);
        });

        state.node_stack.pop();

        crate::parsed_extraction::ParsedExtraction::complete(
            state.into_result(start),
            scope,
            metrics,
        )
    }

    ///
    /// Batch files use labels as function-like constructs. Labels are top-level
    /// siblings in the AST (not containers). We group code between consecutive
    /// labels as the body of each label's "function".
    ///
    /// Children are materialized into a `Vec` once via a cursor (O(N)), and
    /// downstream helpers index into that slice instead of calling
    /// `root.child(i)` repeatedly. Tree-sitter's `child(i)` is O(i), so the
    /// previous index loops were O(N²) on large `.bat` files. See `complexity.rs`
    /// for the same fix on the universal hot path.
    fn visit_root_child(state: &mut ExtractionState, children: &[TsNode<'_>], child: TsNode<'_>) {
        match child.kind() {
            "label" => {
                if let Some(index) = children
                    .iter()
                    .position(|candidate| candidate.id() == child.id())
                {
                    Self::visit_label(state, children, index);
                }
            }
            "variable_assignment" => {
                Self::visit_variable_assignment(state, child);
            }
            _ => {}
        }
    }

    /// Extract a label as a Function node.
    ///
    /// In Batch, labels (:Name) serve as subroutine entry points.
    /// The body extends from the label to the next label or end of file.
    fn visit_label(state: &mut ExtractionState, children: &[TsNode<'_>], label_index: usize) {
        let Some(&label_node) = children.get(label_index) else {
            return;
        };

        let label_text = state.node_text(label_node);
        // Strip leading ':'
        let name = label_text.trim_start_matches(':').trim().to_string();
        if name.is_empty() || name.eq_ignore_ascii_case("EOF") {
            return;
        }

        let kind = NodeKind::Function;

        // Find the end line: scan forward to the next label or end of file.
        let mut end_line = label_node.end_position().row as u32;
        let mut end_column = label_node.end_position().column as u32;
        for sibling in children.iter().skip(label_index + 1) {
            if sibling.kind() == "label" {
                // End just before the next label.
                break;
            }
            end_line = sibling.end_position().row as u32;
            end_column = sibling.end_position().column as u32;
        }

        let signature = Some(label_text.trim().to_string());
        let docstring = Self::extract_docstring(state, children, label_index);
        let metrics = ComplexityMetrics::default();

        let graph_node = Node {
            end_line,
            end_column,
            signature,
            docstring,
            ..state.measured_declaration(kind, name.clone(), label_node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_label_call_sites(state, children, label_index, &id);
    }

    /// Extract a `set VAR=value` variable assignment as a Const node.
    ///
    /// Only top-level variable assignments are treated as constants.
    fn visit_variable_assignment(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        // Text looks like "set MAX_RETRIES=3" or "set /a X=1"
        // Parse the variable name: strip "set " prefix (case-insensitive), then take up to "="
        let after_set = text
            .strip_prefix("set ")
            .or_else(|| text.strip_prefix("SET "))
            .or_else(|| text.strip_prefix("Set "))
            .unwrap_or(text);

        // Handle /a, /p options
        let after_opts = if after_set.starts_with("/a ")
            || after_set.starts_with("/A ")
            || after_set.starts_with("/p ")
            || after_set.starts_with("/P ")
        {
            &after_set[3..]
        } else {
            after_set
        };

        // Name is everything before '='
        let name = match after_opts.split('=').next() {
            Some(n) if !n.is_empty() => n.trim().to_string(),
            _ => return,
        };

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Const, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract docstrings from `REM` or `::` comment lines preceding a label.
    ///
    /// Looks backward from the label's position in the root children list
    /// for consecutive comment nodes. Takes the root child slice materialized
    /// by `extract_tree` rather than repeatedly walking sibling links.
    fn extract_docstring(
        state: &ExtractionState,
        children: &[TsNode<'_>],
        label_index: usize,
    ) -> Option<String> {
        let mut comments: Vec<String> = Vec::new();
        let mut idx = label_index;

        while idx > 0 {
            idx -= 1;
            let prev = *children.get(idx)?;
            if prev.kind() == "comment" {
                let text = state.node_text(prev);
                let stripped = text
                    .trim()
                    .strip_prefix("REM ")
                    .or_else(|| text.trim().strip_prefix("rem "))
                    .or_else(|| text.trim().strip_prefix(":: "))
                    .or_else(|| text.trim().strip_prefix("::"))
                    .unwrap_or(text.trim())
                    .trim()
                    .to_string();
                comments.push(stripped);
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

    /// Extract call sites from the body of a label (sibling nodes after the label).
    ///
    /// Scans forward from the label until the next label or end of file.
    /// Looks for `call_stmt` nodes and extracts the callee label name.
    fn extract_label_call_sites(
        state: &mut ExtractionState,
        children: &[TsNode<'_>],
        label_index: usize,
        fn_node_id: &str,
    ) {
        for sibling in children.iter().skip(label_index + 1) {
            if sibling.kind() == "label" {
                break;
            }
            Self::extract_call_sites_recursive(state, *sibling, fn_node_id);
        }
    }

    /// Recursively find `call_stmt` nodes and create unresolved Calls references.
    fn extract_call_sites_recursive(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        fn_node_id: &str,
    ) {
        if node.kind() == "call_stmt" {
            let text = state.node_text(node);
            // Parse the callee: "call :LabelName ..." → "LabelName"
            if let Some(callee) = Self::parse_call_target(text) {
                state.push_reference(fn_node_id, callee, EdgeKind::Calls, node);
            }
        }

        for child in node.children(&mut node.walk()) {
            Self::extract_call_sites_recursive(state, child, fn_node_id);
        }
    }

    /// Parse the call target from a `call :Label` statement.
    ///
    /// Returns the label name (without the leading ':'), or None if the call
    /// is not to a label (e.g., `call external.bat`).
    fn parse_call_target(text: &str) -> Option<String> {
        let trimmed = text.trim();
        // Expected: "call :LabelName [args...]"
        let after_call = trimmed
            .strip_prefix("call ")
            .or_else(|| trimmed.strip_prefix("CALL "))?;
        let target = after_call.split_whitespace().next()?;
        if target.starts_with(':') {
            let name = target.trim_start_matches(':');
            if !name.is_empty() && !name.eq_ignore_ascii_case("EOF") {
                return Some(name.to_string());
            }
        }
        None
    }
}

impl crate::LanguageExtractor for BatchExtractor {
    fn extensions(&self) -> &[&str] {
        &["bat", "cmd"]
    }

    fn language_name(&self) -> &'static str {
        "Batch"
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        crate::parsed_extraction::ParsedExtractionArtifactV1::from_parsed(match scope {
            crate::parsed_extraction::ParsedExtractionScope::FullDocument => {
                Self::extract_tree(file_path, source, tree, scope)
            }
            crate::parsed_extraction::ParsedExtractionScope::ChangedRegions(_) => {
                let full = Self::extract_tree(
                    file_path,
                    source,
                    tree,
                    crate::parsed_extraction::ParsedExtractionScope::FullDocument,
                );
                crate::parsed_extraction::ParsedExtraction::reset(
                    full.result,
                    crate::parsed_extraction::ParsedExtractionResetReason::ChangedRootIdentity,
                    source.len(),
                )
            }
        })
    }
}
