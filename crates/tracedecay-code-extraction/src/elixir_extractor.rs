use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::types::{EdgeKind, Node, NodeKind, Visibility};

pub struct ElixirExtractor;

impl ElixirExtractor {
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
        if node.kind() != "call" {
            Self::visit_children(state, node);
            return;
        }

        // In Elixir's tree-sitter grammar, def/defmodule/etc. are `call` nodes.
        // The function being called is the first child (target/function).
        let head = Self::call_head(state, node);
        match head.as_deref() {
            Some("defmodule") => Self::visit_defmodule(state, node),
            Some("def" | "defp") => {
                Self::visit_def(state, node, head.as_deref() == Some("defp"));
            }
            Some("defmacro" | "defmacrop") => Self::visit_defmacro(state, node),
            Some("defstruct") => Self::visit_defstruct(state, node),
            Some("import" | "require" | "use" | "alias") => {
                Self::visit_use(state, node);
            }
            _ => Self::visit_children(state, node),
        }
    }

    fn visit_defmodule(state: &mut ExtractionState, node: TsNode<'_>) {
        // defmodule MyModule do ... end
        let name = Self::call_arg_name(state, node).unwrap_or_else(|| "?".to_string());

        let graph_node = state.declaration(NodeKind::Module, name.clone(), node);
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        if let Some(body) = Self::find_do_block(node) {
            Self::visit_children(state, body);
        }
        state.node_stack.pop();
    }

    fn visit_def(state: &mut ExtractionState, node: TsNode<'_>, is_private: bool) {
        // def name(args) do ... end
        let name = Self::call_arg_name(state, node).unwrap_or_else(|| "?".to_string());
        let sig = Self::first_line(state, node);
        let visibility = if is_private {
            Visibility::Private
        } else {
            Visibility::Pub
        };

        let docstring = Self::extract_doc(state, node);

        let graph_node = Node {
            signature: sig,
            docstring,
            visibility,
            ..state.declaration(NodeKind::Function, name, node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        if let Some(body) = Self::find_do_block(node) {
            Self::extract_calls(state, body, &id);
        }
    }

    fn visit_defmacro(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::call_arg_name(state, node).unwrap_or_else(|| "?".to_string());
        let sig = Self::first_line(state, node);

        let graph_node = Node {
            signature: sig,
            ..state.declaration(NodeKind::Function, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn visit_defstruct(state: &mut ExtractionState, node: TsNode<'_>) {
        // defstruct is a macro that defines a struct in the current module.
        // Emit as a Class node using the enclosing module name.
        let name = state
            .node_stack
            .last()
            .map_or_else(|| "?".to_string(), |(n, _)| n.clone());
        let sig = Self::first_line(state, node);

        let graph_node = Node {
            signature: sig,
            ..state.declaration(NodeKind::Class, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn visit_use(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        let name = Self::call_arg_name(state, node).unwrap_or_else(|| "?".to_string());

        let graph_node = Node {
            qualified_name: format!("{}::use", state.file_path),
            signature: Some(text.trim().to_string()),
            visibility: Visibility::Private,
            ..state.declaration(NodeKind::Use, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Returns the identifier of the function being called (the `call` head).
    fn call_head(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        // In tree-sitter-elixir, call has a `target` field or first named child is the callee.
        if let Some(target) = node.child_by_field_name("target") {
            return Some(state.node_text(target).to_string());
        }
        // Fall back: first identifier child.
        for child in node.children(&mut node.walk()) {
            if child.kind() == "identifier" {
                return Some(state.node_text(child).to_string());
            }
        }
        None
    }

    /// Returns the name from the first argument of a call (e.g. module name in defmodule).
    fn call_arg_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        // Look for the `arguments` child, then find the first alias/identifier/call.
        for child in node.children(&mut node.walk()) {
            if child.kind() == "arguments"
                && let Some(arg) = child.named_child(0)
            {
                return Some(state.node_text(arg).to_string());
            }
            // For `def name(args)` the function name might be directly a `call`
            // child (a call of name/args).
            if child.kind() == "call"
                && let Some(inner_head) = Self::call_head(state, child)
            {
                return Some(inner_head);
            }
            if child.kind() == "alias" || child.kind() == "identifier" {
                let text = state.node_text(child);
                // Skip the defmodule/def keyword itself.
                if !matches!(
                    text,
                    "defmodule"
                        | "def"
                        | "defp"
                        | "defmacro"
                        | "defmacrop"
                        | "defstruct"
                        | "import"
                        | "require"
                        | "use"
                        | "alias"
                ) {
                    return Some(text.to_string());
                }
            }
        }
        None
    }

    /// Finds a `do_block` child for recursing into body.
    fn find_do_block(node: TsNode<'_>) -> Option<TsNode<'_>> {
        node.children(&mut node.walk())
            .find(|child| matches!(child.kind(), "do_block" | "body"))
    }

    fn extract_doc(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        // @doc "..." precedes def as a sibling call node.
        let prev = node.prev_named_sibling()?;
        if prev.kind() == "call" {
            let head = Self::call_head(state, prev)?;
            if head == "@doc" {
                let text = state.node_text(prev);
                return Some(text.to_string());
            }
        }
        None
    }

    fn extract_calls(state: &mut ExtractionState, node: TsNode<'_>, fn_id: &str) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "call" {
                let head = Self::call_head(state, child);
                if let Some(name) = head
                    && !matches!(
                        name.as_str(),
                        "def" | "defp" | "defmacro" | "defmacrop" | "defmodule"
                    )
                {
                    state.push_reference(fn_id, name, EdgeKind::Calls, child);
                }
                Self::extract_calls(state, child, fn_id);
            } else {
                Self::extract_calls(state, child, fn_id);
            }
        }
    }

    fn first_line(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        text.lines().next().map(|l| l.trim().to_string())
    }
}

impl crate::LanguageExtractor for ElixirExtractor {
    fn extensions(&self) -> &[&str] {
        &["ex", "exs"]
    }

    fn language_name(&self) -> &'static str {
        "Elixir"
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
