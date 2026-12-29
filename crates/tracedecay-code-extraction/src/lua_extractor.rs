/// Tree-sitter based Lua source code extractor.
///
/// Parses Lua source files and emits nodes and edges for the code graph.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::complexity::{LUA_COMPLEXITY, count_complexity};
use crate::traversal::{CallOwner, OwnerBindings, find_direct_child_by_kind};
use crate::types::{EdgeKind, Node, NodeKind, UnresolvedRef, Visibility};

/// Extracts code graph nodes and edges from Lua source files using tree-sitter.
pub struct LuaExtractor;

impl LuaExtractor {
    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "function_declaration" => Self::visit_function_declaration(state, node),
            "variable_declaration" => Self::visit_variable_declaration(state, node),
            _ => {}
        }
    }

    /// Extract a function declaration.
    ///
    /// Lua function declarations come in three flavours:
    /// - `local function foo(...)` → name is `identifier`, local/private function
    /// - `function Foo.bar(...)` → name is `dot_index_expression`, public function with class context
    /// - `function Foo:bar(...)` → name is `method_index_expression`, method
    fn visit_function_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };

        let is_local = node.child(0).is_some_and(|c| c.kind() == "local");

        let (name, kind, visibility, class_context) = match name_node.kind() {
            "identifier" => {
                let name = state.node_text(name_node).to_string();
                (
                    name,
                    NodeKind::Function,
                    if is_local {
                        Visibility::Private
                    } else {
                        Visibility::Pub
                    },
                    None,
                )
            }
            "dot_index_expression" => {
                // e.g. Connection.new
                let table_name = name_node
                    .child_by_field_name("table")
                    .map(|n| state.node_text(n));
                let field_name = name_node.child_by_field_name("field").map_or_else(
                    || "<anonymous>".to_string(),
                    |n| state.node_text(n).to_string(),
                );
                (field_name, NodeKind::Function, Visibility::Pub, table_name)
            }
            "method_index_expression" => {
                // e.g. Connection:connect
                let table_name = name_node
                    .child_by_field_name("table")
                    .map(|n| state.node_text(n));
                let method_name = name_node.child_by_field_name("method").map_or_else(
                    || "<anonymous>".to_string(),
                    |n| state.node_text(n).to_string(),
                );
                (method_name, NodeKind::Method, Visibility::Pub, table_name)
            }
            _ => return,
        };

        let docstring = Self::extract_docstring(state, node);
        let signature = Self::extract_function_signature(state, node);
        let qualified_name = if let Some(ref ctx) = class_context {
            format!("{}::{}::{}", state.qualified_prefix(), ctx, name)
        } else {
            format!("{}::{}", state.qualified_prefix(), name)
        };
        let metrics = count_complexity(node, &LUA_COMPLEXITY, state.source);

        let graph_node = Node {
            qualified_name,
            signature,
            docstring,
            visibility,
            ..state.measured_declaration(kind, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(body) = node.child_by_field_name("body") {
            let mut bindings = OwnerBindings::default();
            Self::collect_bindings(state, node, &mut bindings);
            Self::extract_call_sites(state, node, body, CallOwner::new(&id, &bindings));
        }
    }

    /// Extract a variable declaration (`local name = value`).
    ///
    /// Handles:
    /// - `local x = require("mod")` → Use node
    /// - `local CONST = <literal>` → Const node (uppercase names)
    fn visit_variable_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        // variable_declaration contains an assignment_statement child.
        let Some(assignment) = find_direct_child_by_kind(node, "assignment_statement") else {
            return;
        };

        let var_list = assignment
            .child_by_field_name("variable_list")
            .or_else(|| find_direct_child_by_kind(assignment, "variable_list"));
        let name_node = var_list.and_then(|vl| {
            // The first named child of variable_list should be the identifier.
            find_direct_child_by_kind(vl, "identifier")
        });
        let Some(n) = name_node else {
            return;
        };
        let name = state.node_text(n);

        let expr_list = assignment
            .child_by_field_name("expression_list")
            .or_else(|| find_direct_child_by_kind(assignment, "expression_list"));
        let value_node = expr_list.and_then(|el| el.named_child(0));

        let Some(value_node) = value_node else {
            return;
        };

        // Check if this is a require call → Use node.
        if value_node.kind() == "function_call" {
            let call_name = value_node
                .child_by_field_name("name")
                .map(|n| state.node_text(n));
            if call_name == Some("require") {
                // Extract the module name from the arguments.
                let mod_name = Self::extract_require_module(state, value_node)
                    .unwrap_or_else(|| name.to_string());
                Self::emit_use_node(state, node, &mod_name);
                return;
            }
        }

        // Check if the value is a table constructor → skip (table declaration, not a const).
        if value_node.kind() == "table_constructor" {
            return;
        }

        // Treat as Const node (Lua convention: uppercase names are constants,
        // but we emit all local variable declarations with literal values as Const).
        let is_literal = matches!(
            value_node.kind(),
            "number" | "string" | "true" | "false" | "nil"
        );
        if !is_literal {
            return;
        }

        let docstring = Self::extract_docstring(state, node);
        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            docstring,
            visibility: Visibility::Private,
            ..state.declaration(NodeKind::Const, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Emit a Use node for a `require` call.
    fn emit_use_node(state: &mut ExtractionState, node: TsNode<'_>, mod_name: &str) {
        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            visibility: Visibility::Private,
            ..state.declaration(NodeKind::Use, mod_name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract the module name from a `require("module")` call.
    ///
    /// Looks for the first string argument inside the arguments node.
    fn extract_require_module(state: &ExtractionState, call_node: TsNode<'_>) -> Option<String> {
        let args = call_node
            .child_by_field_name("arguments")
            .or_else(|| find_direct_child_by_kind(call_node, "arguments"))?;
        // Look for a string node inside arguments.
        for child in args.children(&mut args.walk()) {
            if child.kind() == "string" {
                // The string node contains a string_content child.
                if let Some(content) = find_direct_child_by_kind(child, "string_content") {
                    return Some(state.node_text(content).to_string());
                }
                // Fall back to stripping quotes from the full text.
                let text = state.node_text(child);
                return Some(text.trim_matches(|c| c == '"' || c == '\'').to_string());
            }
        }
        None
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

    /// Extract docstrings from `--` or `---` comment lines preceding definitions.
    ///
    /// Lua uses comment lines (-- or --- for `LDoc`) as documentation. We look for
    /// `comment` sibling nodes that immediately precede the given definition node.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut comments: Vec<String> = Vec::new();
        let mut prev = node.prev_named_sibling();
        while let Some(prev_node) = prev {
            if prev_node.kind() == "comment" {
                let text = state.node_text(prev_node);
                // Strip leading dashes and whitespace: "--- foo" → "foo", "-- bar" → "bar"
                let stripped = text.trim_start_matches('-').trim().to_string();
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

    /// Record the names bound under `node`.
    fn collect_bindings(state: &ExtractionState, node: TsNode<'_>, bindings: &mut OwnerBindings) {
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            let names = match child.kind() {
                "function_declaration" => Some(&mut bindings.definitions),
                "parameters" | "variable_list" | "for_numeric_clause" => Some(&mut bindings.values),
                _ => None,
            };
            if let Some(names) = names {
                let mut fields = child.walk();
                for name in child.children_by_field_name("name", &mut fields) {
                    if name.kind() == "identifier" {
                        names.record(state.node_text(name));
                    }
                }
            }
            Self::collect_bindings(state, child, bindings);
        }
    }

    // A cut receiver can be recovered as an ERROR followed by a bare
    // call. Its apparent identifier cannot prove a free-function call.
    fn lost_receiver(source: &[u8], root: TsNode<'_>, name: TsNode<'_>) -> bool {
        if !root.has_error() || name.kind() != "identifier" {
            return false;
        }
        let mut end = name.start_byte();
        loop {
            let before = source[..end].trim_ascii_end();
            end = before.len();
            if end <= root.start_byte() {
                return false;
            }
            let Some(token) = root.descendant_for_byte_range(end - 1, end) else {
                return false;
            };
            if token.kind() == "comment" {
                end = token.start_byte();
            } else if let Some(comment) = token.parent().filter(|parent| parent.kind() == "comment")
            {
                end = comment.start_byte();
            } else {
                return token.is_error() || token.parent().is_some_and(|parent| parent.is_error());
            }
        }
    }

    /// Recursively find `function_call` nodes inside a given node and create
    /// unresolved Calls references. A nested function is not a graph symbol,
    /// so its calls belong to the enclosing function.
    fn extract_call_sites(
        state: &mut ExtractionState,
        root: TsNode<'_>,
        node: TsNode<'_>,
        owner: CallOwner<'_>,
    ) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "function_call" => {
                    if let Some(name_node) = child.child_by_field_name("name") {
                        // Dotted (`string.format`) and method (`conn:connect`) callees
                        // keep their full source text as the reference name.
                        let callee_name = state.node_text(name_node);
                        if !owner.hides(callee_name)
                            && !Self::lost_receiver(state.source, root, name_node)
                        {
                            state.unresolved_refs.push(UnresolvedRef {
                                from_node_id: owner.id.to_string(),
                                reference_name: callee_name.to_string(),
                                reference_kind: EdgeKind::Calls,
                                line: child.start_position().row as u32,
                                column: child.start_position().column as u32,
                                file_path: state.file_path.clone(),
                                unmodeled_import: None,
                                argument_count: None,
                            });
                        }
                    }
                    // Recurse into the call for nested calls.
                    Self::extract_call_sites(state, root, child, owner);
                }
                "function_declaration" => {
                    Self::extract_call_sites(state, root, child, owner.local_function());
                }
                _ => {
                    Self::extract_call_sites(state, root, child, owner);
                }
            }
        }
    }
}

impl crate::LanguageExtractor for LuaExtractor {
    fn extensions(&self) -> &[&str] {
        &["lua"]
    }

    fn language_name(&self) -> &'static str {
        "Lua"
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
