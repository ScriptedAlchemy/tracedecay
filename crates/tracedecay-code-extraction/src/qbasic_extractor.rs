/// Tree-sitter based `QBasic` source code extractor.
///
/// Parses `QBasic` source files and emits nodes and edges for the code graph.
/// `QBasic` has proper structured programming constructs: SUB/END SUB,
/// FUNCTION/END FUNCTION, TYPE/END TYPE, SELECT CASE, DO/LOOP. This
/// extractor maps SUB and FUNCTION definitions to Function nodes, TYPE
/// definitions to Struct nodes with Field children, CONST statements to
/// Const nodes, DIM SHARED to Field nodes, CALL sites to unresolved refs,
/// and apostrophe comments to docstrings.
use std::time::Instant;

use tree_sitter::{Node as TsNode, Tree};

use crate::common::{ExtractionState, basic_identifier_text};
use crate::complexity::{ComplexityMetrics, QBASIC_COMPLEXITY, count_complexity};
use crate::traversal::find_direct_child_by_kind;
use crate::types::{EdgeKind, Node, NodeKind};

/// Extracts code graph nodes and edges from `QBasic` source files using tree-sitter.
pub struct QBasicExtractor;

impl QBasicExtractor {
    fn extract_tree(
        file_path: &str,
        source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtraction {
        let start = Instant::now();
        let mut state = ExtractionState::new(file_path, source);

        state.open_file(source, tree);

        // Collect preceding comments for docstrings.
        let mut pending_comment: Option<String> = None;
        let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |node| {
            match node.kind() {
                "line" => {
                    // A line can contain: apostrophe_comment, const_statement,
                    // dim_statement, call_statement, declare_statement, let_statement, etc.
                    if let Some(comment) = Self::extract_line_comment(&state, node) {
                        // Accumulate comments as potential docstrings.
                        pending_comment = Some(comment);
                    } else {
                        Self::visit_line(&mut state, node, pending_comment.as_deref());
                        pending_comment = None;
                    }
                }
                "type_definition" => {
                    Self::visit_type_definition(&mut state, node, pending_comment.as_deref());
                    pending_comment = None;
                }
                "sub_definition" | "function_definition" => {
                    Self::visit_routine_definition(&mut state, node, pending_comment.as_deref());
                    pending_comment = None;
                }
                _ => {
                    pending_comment = None;
                }
            }
        });

        state.node_stack.pop();
        crate::parsed_extraction::ParsedExtraction::complete(
            state.into_result(start),
            scope,
            metrics,
        )
    }

    /// Extract a comment from a line node, if the line is purely a comment.
    /// Returns the comment text (with leading ' stripped), or None if not a comment line.
    fn extract_line_comment(state: &ExtractionState, line: TsNode<'_>) -> Option<String> {
        let stmt_list = find_direct_child_by_kind(line, "statement_list")?;
        let stmt = find_direct_child_by_kind(stmt_list, "statement")?;
        let comment = find_direct_child_by_kind(stmt, "apostrophe_comment")?;
        let text = state.node_text(comment);
        // Strip leading ' and whitespace.
        let stripped = text.trim_start_matches('\'').trim().to_string();
        Some(stripped)
    }

    /// Visit a top-level `line` node, extracting CONST, DIM SHARED, CALL, etc.
    fn visit_line(state: &mut ExtractionState, line: TsNode<'_>, pending_comment: Option<&str>) {
        let Some(stmt_list) = find_direct_child_by_kind(line, "statement_list") else {
            return;
        };
        let Some(stmt) = find_direct_child_by_kind(stmt_list, "statement") else {
            return;
        };

        // Get the first named child to determine the statement kind.
        let mut stmt_cursor = stmt.walk();
        if !stmt_cursor.goto_first_child() {
            return;
        }
        let child = stmt_cursor.node();
        let kind = child.kind();

        match kind {
            "const_statement" => {
                Self::visit_const_statement(state, line, child, pending_comment);
            }
            "dim_statement" => {
                Self::visit_dim_statement(state, line, child, pending_comment);
            }
            "call_statement" => {
                Self::extract_call_from_call_statement(state, child);
            }
            _ => {}
        }
    }

    /// Visit a CONST statement and emit a Const node.
    fn visit_const_statement(
        state: &mut ExtractionState,
        line: TsNode<'_>,
        const_stmt: TsNode<'_>,
        pending_comment: Option<&str>,
    ) {
        let Some(id_node) = find_direct_child_by_kind(const_stmt, "identifier") else {
            return;
        };
        let name = basic_identifier_text(state.source, id_node);

        let text = state.node_text(line);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            docstring: pending_comment.map(std::string::ToString::to_string),
            ..state.declaration(NodeKind::Const, name, line)
        };
        state.push_declaration(graph_node);
    }

    /// Visit a DIM SHARED statement and emit a Field node.
    fn visit_dim_statement(
        state: &mut ExtractionState,
        line: TsNode<'_>,
        dim_stmt: TsNode<'_>,
        pending_comment: Option<&str>,
    ) {
        // Check if this is DIM SHARED by looking at the text.
        let text = state.node_text(line);
        if !text.contains("SHARED") {
            return; // Only extract DIM SHARED at top level
        }

        let Some(dim_var) = find_direct_child_by_kind(dim_stmt, "dim_variable") else {
            return;
        };
        let Some(id_node) = find_direct_child_by_kind(dim_var, "identifier") else {
            return;
        };
        let name = basic_identifier_text(state.source, id_node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            docstring: pending_comment.map(std::string::ToString::to_string),
            ..state.declaration(NodeKind::Field, name, line)
        };
        state.push_declaration(graph_node);
    }

    /// Visit a TYPE...END TYPE definition and emit a Struct node with Field children.
    fn visit_type_definition(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        pending_comment: Option<&str>,
    ) {
        // type_definition has name: (identifier) and type_member children.
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = basic_identifier_text(state.source, name_node);

        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let text = state.node_text(node);
        let signature = text.lines().next().unwrap_or("").trim().to_string();

        let graph_node = Node {
            qualified_name: qualified_name.clone(),
            signature: Some(signature),
            docstring: pending_comment.map(std::string::ToString::to_string),
            ..state.declaration(NodeKind::Struct, name, node)
        };
        let struct_id = graph_node.id.clone();
        state.push_declaration(graph_node);

        // Extract type_member children as Field nodes.
        state.node_stack.push((name.to_string(), struct_id.clone()));
        for child in node.children(&mut node.walk()) {
            if child.kind() == "type_member" {
                Self::visit_type_member(state, child);
            }
        }
        state.node_stack.pop();
    }

    /// Visit a `type_member` inside a TYPE block and emit a Field node.
    fn visit_type_member(state: &mut ExtractionState, member: TsNode<'_>) {
        let name = match find_direct_child_by_kind(member, "identifier") {
            Some(id_node) => basic_identifier_text(state.source, id_node),
            None => return,
        };

        let text = state.node_text(member);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Field, name, member)
        };
        state.push_declaration(graph_node);
    }

    /// Visit a SUB...END SUB or FUNCTION...END FUNCTION definition and emit a
    /// Function node.
    fn visit_routine_definition(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        pending_comment: Option<&str>,
    ) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = basic_identifier_text(state.source, name_node);

        // Build signature from the first line of text.
        let text = state.node_text(node);
        let signature = text.lines().next().unwrap_or("").trim().to_string();

        // Count complexity using the generic counter.
        let metrics = if node.child_count() > 0 {
            count_complexity(node, &QBASIC_COMPLEXITY, state.source)
        } else {
            ComplexityMetrics::default()
        };

        let graph_node = Node {
            signature: Some(signature),
            docstring: pending_comment.map(std::string::ToString::to_string),
            ..state.measured_declaration(NodeKind::Function, name, node, metrics)
        };
        let fn_id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name.to_string(), fn_id.clone()));
        Self::walk_for_calls(state, node);
        state.node_stack.pop();
    }

    /// Extract a call reference from a `call_statement` node.
    fn extract_call_from_call_statement(state: &mut ExtractionState, call_stmt: TsNode<'_>) {
        let target_name = match find_direct_child_by_kind(call_stmt, "identifier") {
            Some(id_node) => basic_identifier_text(state.source, id_node),
            None => return,
        };

        let from_node_id = state.node_stack.last().map_or_default(|(_, id)| id.clone());

        state.push_reference(&from_node_id, target_name, EdgeKind::Calls, call_stmt);
    }

    /// Recursively walk AST nodes looking for `call_statement` nodes.
    ///
    /// `function_call` nodes (built-ins like `STR$()`) are deliberately not
    /// extracted. They aren't user-defined.
    fn walk_for_calls(state: &mut ExtractionState, node: TsNode<'_>) {
        if node.kind() == "call_statement" {
            Self::extract_call_from_call_statement(state, node);
        }

        // Recurse into children.
        for child in node.children(&mut node.walk()) {
            Self::walk_for_calls(state, child);
        }
    }
}

impl crate::LanguageExtractor for QBasicExtractor {
    fn extensions(&self) -> &[&str] {
        &["qb"]
    }

    fn language_name(&self) -> &'static str {
        "QBasic"
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        crate::parsed_extraction::ParsedExtractionArtifactV1::from_parsed(Self::extract_tree(
            file_path, source, tree, scope,
        ))
    }
}
