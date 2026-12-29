/// Tree-sitter based Perl source code extractor.
///
/// Parses Perl source files and emits nodes and edges for the code graph.
use std::time::Instant;

use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::complexity::{PERL_COMPLEXITY, count_complexity};
use crate::traversal::find_direct_child_by_kind;
use crate::types::{EdgeKind, Node, NodeKind};

/// Extracts code graph nodes and edges from Perl source files using tree-sitter.
pub struct PerlExtractor;

impl PerlExtractor {
    fn extract_tree(
        file_path: &str,
        source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtraction {
        let start = Instant::now();
        let mut state = ExtractionState::new(file_path, source);

        state.open_file(source, tree);

        let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |child| {
            Self::visit_node(&mut state, child);
        });

        state.node_stack.pop();

        crate::parsed_extraction::ParsedExtraction::complete(
            state.into_result(start),
            scope,
            metrics,
        )
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "function_definition" => Self::visit_function(state, node),
            "package_statement" => Self::visit_package(state, node),
            "use_no_statement" => Self::visit_use(state, node),
            "binary_expression" => Self::visit_binary_expression_for_const(state, node),
            _ => {}
        }
    }

    /// Extract a function/method definition (`sub name { ... }`).
    ///
    /// If `class_depth` > 0, this is a method inside a package; otherwise it is a top-level function.
    fn visit_function(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node.child_by_field_name("name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let kind = if state.class_depth > 0 {
            NodeKind::Method
        } else {
            NodeKind::Function
        };
        let signature = Self::extract_signature(state, node);
        let docstring = Self::extract_docstring(state, node);
        let metrics = count_complexity(node, &PERL_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            ..state.measured_declaration(kind, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(body) = node.child_by_field_name("body") {
            Self::extract_call_sites(state, body, &id);
        }
    }

    /// Extract a package declaration and track it as a Module.
    ///
    /// In Perl, `package Foo;` starts a new package scope. Subsequent subs
    /// belong to this package until another package statement or end of file.
    /// Since Perl packages don't have explicit end markers (no `end` keyword),
    /// we handle them by scanning ahead through siblings until the next
    /// `package_statement` or end of the `source_file` children.
    fn visit_package(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "package_name").map_or_else(
            || "<anonymous>".to_string(),
            |pn| state.node_text(pn).to_string(),
        );

        // Skip `package main;`. It just returns to the top-level scope.
        if name == "main" {
            // Pop any existing package scope.
            if state.class_depth > 0 {
                state.class_depth -= 1;
                state.node_stack.pop();
            }
            return;
        }

        // If we're already inside a package, pop it before starting a new one.
        if state.class_depth > 0 {
            state.class_depth -= 1;
            state.node_stack.pop();
        }

        let docstring = Self::extract_docstring(state, node);

        // Determine the end line by looking at siblings until next package or EOF.
        let end_line = Self::find_package_end_line(node);
        let end_column = 0u32;

        let text = state.node_text(node);
        let signature = text
            .lines()
            .next()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty());

        let graph_node = Node {
            end_line,
            end_column,
            signature,
            docstring,
            ..state.declaration(NodeKind::Module, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        // Push package onto the stack so subsequent subs become methods.
        state.node_stack.push((name.clone(), id));
        state.class_depth += 1;

        // We don't recurse into the package_statement node itself.
        // The siblings (function_definition, etc.) will be visited by
        // the parent visit_children call. They will see class_depth > 0.
    }

    /// Find the end line of a package scope by looking at the next sibling
    /// that is a `package_statement`, or the last sibling in the `source_file`.
    fn find_package_end_line(node: TsNode<'_>) -> u32 {
        let mut sibling = node.next_named_sibling();
        let mut last_end = node.end_position().row as u32;
        while let Some(sib) = sibling {
            if sib.kind() == "package_statement" {
                // The package ends just before the next package_statement.
                return sib.start_position().row.saturating_sub(1) as u32;
            }
            last_end = sib.end_position().row as u32;
            sibling = sib.next_named_sibling();
        }
        last_end
    }

    /// Extract a `use` or `require` statement as a Use node.
    fn visit_use(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node.child_by_field_name("package_name").map_or_else(
            || "<unknown>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Use, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Check if a binary expression is an `our $CAPS_VAR = value` constant declaration.
    ///
    /// In tree-sitter-perl, `our $MAX_RETRIES = 3` is a `binary_expression` with:
    ///   - left child: `variable_declaration` { scope("our"), `scalar_variable("$MAX_RETRIES`") }
    ///   - right child: integer(3)
    fn visit_binary_expression_for_const(state: &mut ExtractionState, node: TsNode<'_>) {
        let left = node.child_by_field_name("variable");
        if let Some(left_node) = left
            && left_node.kind() == "variable_declaration"
        {
            let scope_node = find_direct_child_by_kind(left_node, "scope");
            let is_our = scope_node.is_some_and(|s| state.node_text(s) == "our");

            if is_our {
                let var_name = left_node
                    .child_by_field_name("variable_name")
                    .map_or_default(|n| state.node_text(n));

                // Only treat ALL_CAPS variables as constants.
                let bare_name = var_name.trim_start_matches('$');
                if !bare_name.is_empty()
                    && bare_name
                        .chars()
                        .all(|c| c.is_ascii_uppercase() || c == '_')
                {
                    let name = bare_name.to_string();
                    let text = state.node_text(node);
                    let docstring = Self::extract_docstring(state, node);

                    let graph_node = Node {
                        signature: Some(text.trim().to_string()),
                        docstring,
                        ..state.declaration(NodeKind::Const, name, node)
                    };
                    state.push_declaration(graph_node);
                }
            }
        }
    }

    /// Extract the function signature (first line of the sub definition).
    fn extract_signature(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        let first_line = text.lines().next()?.trim().to_string();
        if first_line.is_empty() {
            None
        } else {
            Some(first_line)
        }
    }

    /// Extract docstrings from `# comment` lines preceding definitions.
    ///
    /// Perl uses comment lines (# ...) as documentation. We look for `comments`
    /// sibling nodes that immediately precede the given definition node.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut comments: Vec<String> = Vec::new();
        let mut prev = node.prev_named_sibling();
        while let Some(prev_node) = prev {
            if prev_node.kind() == "comments" {
                let text = state.node_text(prev_node);
                // Split multi-line comment blocks into individual lines.
                for line in text.lines().rev() {
                    let stripped = line.trim_start_matches('#').trim().to_string();
                    if !stripped.is_empty() {
                        comments.push(stripped);
                    }
                }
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
                "call_expression_with_spaced_args" | "call_expression_with_args_with_brackets" => {
                    // These contain a call_expression_with_bareword child
                    // with a function_name field.
                    let callee_name =
                        find_direct_child_by_kind(child, "call_expression_with_bareword")
                            .and_then(|ceb| ceb.child_by_field_name("function_name"))
                            .map(|n| state.node_text(n));

                    if let Some(name) = callee_name {
                        // Skip Perl built-in keywords that aren't real calls.
                        if !Self::is_perl_builtin(name) {
                            state.push_reference(fn_node_id, name, EdgeKind::Calls, child);
                        }
                    }
                    // Also check for qualified calls (e.g., main::log_message)
                    if let Some(ceb) =
                        find_direct_child_by_kind(child, "call_expression_with_bareword")
                        && let Some(pkg) = ceb.child_by_field_name("package_name")
                    {
                        let pkg_name = state.node_text(pkg);
                        if let Some(fn_name) = ceb.child_by_field_name("function_name") {
                            let fn_text = state.node_text(fn_name);
                            let qualified = format!("{pkg_name}::{fn_text}");
                            state.push_reference(fn_node_id, qualified, EdgeKind::Calls, child);
                        }
                    }
                    // Recurse into the call for nested calls.
                    Self::extract_call_sites(state, child, fn_node_id);
                }
                "method_invocation" => {
                    // Method calls: Connection->new(...), $conn->connect()
                    if let Some(fn_name) = child.child_by_field_name("function_name") {
                        let name = state.node_text(fn_name);
                        // Try to get the object/package name for qualified reference.
                        let obj_name = child
                            .child_by_field_name("package_name")
                            .or_else(|| child.child_by_field_name("object_return_value"))
                            .map(|n| state.node_text(n));

                        if let Some(obj) = obj_name {
                            let qualified = format!("{obj}->{name}");
                            state.push_reference(fn_node_id, qualified, EdgeKind::Calls, child);
                        } else {
                            state.push_reference(fn_node_id, name, EdgeKind::Calls, child);
                        }
                    }
                    Self::extract_call_sites(state, child, fn_node_id);
                }
                // Skip nested function definitions.
                "function_definition" => {}
                _ => {
                    Self::extract_call_sites(state, child, fn_node_id);
                }
            }
        }
    }

    /// Check if a name is a Perl built-in that we don't want to record as a call.
    fn is_perl_builtin(name: &str) -> bool {
        matches!(
            name,
            "my" | "our"
                | "local"
                | "return"
                | "print"
                | "say"
                | "die"
                | "warn"
                | "push"
                | "pop"
                | "shift"
                | "unshift"
                | "chomp"
                | "chop"
                | "defined"
                | "exists"
                | "delete"
                | "keys"
                | "values"
                | "each"
                | "map"
                | "grep"
                | "sort"
                | "reverse"
                | "join"
                | "split"
                | "length"
                | "substr"
                | "index"
                | "rindex"
                | "sprintf"
                | "printf"
                | "open"
                | "close"
                | "read"
                | "write"
                | "seek"
                | "tell"
                | "eof"
                | "binmode"
                | "stat"
                | "chmod"
                | "chown"
                | "mkdir"
                | "rmdir"
                | "unlink"
                | "rename"
                | "ref"
                | "bless"
        )
    }
}

impl crate::LanguageExtractor for PerlExtractor {
    fn extensions(&self) -> &[&str] {
        &["pl", "pm"]
    }

    fn language_name(&self) -> &'static str {
        "Perl"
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
