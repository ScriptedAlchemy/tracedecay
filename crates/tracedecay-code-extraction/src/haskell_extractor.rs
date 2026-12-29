use tree_sitter::{Node as TsNode, Tree};

use crate::common::ExtractionState;
use crate::types::{Node, NodeKind, Visibility};

pub struct HaskellExtractor;

impl HaskellExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "function" => Self::visit_function(state, node),
            "bind" => Self::visit_bind(state, node),
            "data_type" | "newtype" => Self::visit_data_type(state, node),
            "class" => Self::visit_class(state, node),
            "instance" => Self::visit_instance(state, node),
            "import" => Self::visit_import(state, node),
            _ => Self::visit_children(state, node),
        }
    }

    fn visit_function(state: &mut ExtractionState, node: TsNode<'_>) {
        // tree-sitter-haskell: function has a `name` field or first child is the variable name.
        let name = Self::extract_function_name(state, node);
        let Some(name) = name else { return };

        let sig = Self::first_line(state, node);

        state.push_declaration(Node {
            signature: sig,
            ..state.declaration(NodeKind::Function, name, node)
        });
    }

    fn visit_bind(state: &mut ExtractionState, node: TsNode<'_>) {
        // `bind` is a pattern binding. Skip signatures, only emit function-shaped binds.
        let name = Self::extract_function_name(state, node);
        let Some(name) = name else { return };

        let sig = Self::first_line(state, node);

        state.push_declaration(Node {
            signature: sig,
            ..state.declaration(NodeKind::Function, name, node)
        });
    }

    fn visit_data_type(state: &mut ExtractionState, node: TsNode<'_>) {
        // data Foo = ...  or  newtype Bar = ...
        // The type name is typically the second named child after the `data`/`newtype` keyword.
        let name = Self::find_first_constructor_name(state, node);
        let Some(name) = name else { return };

        let sig = Self::first_line(state, node);

        state.push_declaration(Node {
            signature: sig,
            ..state.declaration(NodeKind::Class, name, node)
        });
    }

    fn visit_class(state: &mut ExtractionState, node: TsNode<'_>) {
        // class (Context =>) ClassName tvar where ...
        let name = Self::find_first_constructor_name(state, node);
        let Some(name) = name else { return };

        let sig = Self::first_line(state, node);

        state.push_declaration(Node {
            signature: sig,
            ..state.declaration(NodeKind::Class, name, node)
        });
    }

    fn visit_instance(state: &mut ExtractionState, node: TsNode<'_>) {
        // instance ClassName Type where ...
        let sig_text = Self::first_line(state, node).unwrap_or_default();
        let name = sig_text
            .trim_start_matches("instance")
            .split_whitespace()
            .take(2)
            .collect::<Vec<_>>()
            .join(" ");
        if name.is_empty() {
            return;
        }

        state.push_declaration(Node {
            qualified_name: format!("{}::instance {}", state.file_path, name),
            signature: Some(sig_text),
            ..state.declaration(NodeKind::Class, name, node)
        });
    }

    fn visit_import(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        // "import Module.Name" or "import qualified Module.Name"
        let parts: Vec<&str> = text.split_whitespace().collect();
        let name = parts
            .iter()
            .skip(1)
            .find(|p| p.chars().next().is_some_and(char::is_uppercase))
            .copied()
            .unwrap_or("?")
            .to_string();

        state.push_declaration(Node {
            qualified_name: format!("{}::import", state.file_path),
            signature: Some(text.trim().to_string()),
            visibility: Visibility::Private,
            ..state.declaration(NodeKind::Use, name, node)
        });
    }

    /// Finds the function/binding name. Tries named field "name", then first `variable` child.
    fn extract_function_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        // Try the `name` field first.
        if let Some(n) = node.child_by_field_name("name") {
            return Some(state.node_text(n).to_string());
        }
        // Fall back to first child with kind "variable" or "operator".
        for child in node.children(&mut node.walk()) {
            if matches!(child.kind(), "variable" | "operator" | "prefix_id") {
                return Some(state.node_text(child).to_string());
            }
        }
        None
    }

    /// Finds the first uppercase identifier (constructor/type name) in a node.
    fn find_first_constructor_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        for child in node.children(&mut node.walk()) {
            if matches!(child.kind(), "constructor" | "type" | "name") {
                let text = state.node_text(child);
                if text.chars().next().is_some_and(char::is_uppercase) {
                    return Some(text.to_string());
                }
            }
        }
        None
    }

    fn first_line(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        text.lines().next().map(|l| l.trim().to_string())
    }
}

impl crate::LanguageExtractor for HaskellExtractor {
    fn extensions(&self) -> &[&str] {
        &["hs", "lhs"]
    }

    fn language_name(&self) -> &'static str {
        "Haskell"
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
