/// Tree-sitter based Ruby source code extractor.
///
/// Parses Ruby source files and emits nodes and edges for the code graph.
use std::time::Instant;

use tree_sitter::{Node as TsNode, Tree};

use crate::common::{ExtractionState, docstring_from_hash_comments};
use crate::complexity::{RUBY_COMPLEXITY, count_complexity};
use crate::extraction_artifact::{
    ExtractedImportEvidenceV1, ExtractionArtifactV1, ImportBindingV1, ImportNamespaceV1,
};
use crate::traversal::find_direct_child_by_kind;
use crate::types::{EdgeKind, Node, NodeKind};

/// Extracts code graph nodes and edges from Ruby source files using tree-sitter.
pub struct RubyExtractor;

impl RubyExtractor {
    fn extract_tree(
        file_path: &str,
        source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        let start = Instant::now();
        let mut state = ExtractionState::new(file_path, source);
        let mut imports = Vec::new();

        state.open_file(source, tree);

        let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |child| {
            Self::visit_node(&mut state, child);
            Self::require_evidence(&mut state, &mut imports, child);
        });

        state.node_stack.pop();

        crate::parsed_extraction::ParsedExtractionArtifactV1::complete(
            ExtractionArtifactV1::with_imports(state.into_result(start), imports),
            scope,
            metrics,
        )
    }

    /// Every `require "path"` and `require_relative "path"` with a literal
    /// path loads that file's constants; `require_relative` is recorded as
    /// the `./`-relative path it names.
    fn require_evidence(
        state: &mut ExtractionState,
        imports: &mut Vec<ExtractedImportEvidenceV1>,
        node: TsNode<'_>,
    ) {
        if node.kind() == "call"
            && node.child_by_field_name("receiver").is_none()
            && let Some(method) = node.child_by_field_name("method")
            && let relative @ ("require" | "require_relative") = state.node_text(method)
            && let Some(path) = node
                .child_by_field_name("arguments")
                .and_then(|arguments| arguments.named_child(0))
                .filter(|argument| argument.kind() == "string" && argument.named_child_count() == 1)
                .and_then(|argument| argument.named_child(0))
                .filter(|content| content.kind() == "string_content")
        {
            let path = state.node_text(path);
            let module = if relative == "require_relative"
                && !path.starts_with("./")
                && !path.starts_with("../")
            {
                format!("./{path}")
            } else {
                path.to_owned()
            };
            match ExtractedImportEvidenceV1::private_binding(
                &state.file_path,
                "ruby",
                &module,
                ImportBindingV1::SideEffect,
                ImportNamespaceV1::SideEffect,
                node,
            ) {
                Ok(row) => imports.push(row),
                Err(error) => state.errors.push(error),
            }
            return;
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            Self::require_evidence(state, imports, child);
        }
    }

    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            Self::visit_node(state, child);
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "method" => Self::visit_method(state, node, false),
            "singleton_method" => Self::visit_singleton_method(state, node),
            "class" => Self::visit_class(state, node),
            "module" => Self::visit_module(state, node),
            "assignment" => Self::visit_assignment_for_const(state, node),
            // Traverse blocks (do...end) for nested definitions
            "do_block" | "block" => Self::visit_children(state, node),
            _ => {}
        }
    }

    /// Extract a regular method definition (`def method_name`).
    ///
    /// `is_singleton` controls whether this becomes a Method regardless of class depth
    /// (singleton methods are always `NodeKind::Method`).
    fn visit_method(state: &mut ExtractionState, node: TsNode<'_>, is_singleton: bool) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let in_class = state.class_depth > 0 || is_singleton;
        let kind = if in_class {
            NodeKind::Method
        } else {
            NodeKind::Function
        };
        let signature = Self::extract_method_signature(state, node);
        let docstring = Self::extract_docstring(state, node);
        let metrics = count_complexity(node, &RUBY_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            ..state.measured_declaration(kind, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_call_sites(state, node, &id);
    }

    /// Extract a singleton method definition (`def self.method_name` or `def obj.method_name`).
    fn visit_singleton_method(state: &mut ExtractionState, node: TsNode<'_>) {
        // singleton_method has: "def", object (self or identifier), ".", identifier, parameters?, body
        // We want the method name (the identifier after ".")
        let name = Self::find_last_identifier_before_params(state, node)
            .unwrap_or_else(|| "<anonymous>".to_string());

        let kind = NodeKind::Method;
        let signature = Self::extract_singleton_method_signature(state, node);
        let docstring = Self::extract_docstring(state, node);
        let metrics = count_complexity(node, &RUBY_COMPLEXITY, state.source);

        let graph_node = Node {
            signature,
            docstring,
            ..state.measured_declaration(kind, name.clone(), node, metrics)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_call_sites(state, node, &id);
    }

    /// Extract a class definition.
    fn visit_class(state: &mut ExtractionState, node: TsNode<'_>) {
        // In tree-sitter-ruby, class node children include: "class", constant (name), superclass?, body
        let name = find_direct_child_by_kind(node, "constant").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let docstring = Self::extract_docstring(state, node);
        let signature = Self::extract_class_signature(state, node);

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Class, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        Self::extract_superclass(state, node, &id);

        state.node_stack.push((name.clone(), id));
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "body_statement") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract a module definition.
    fn visit_module(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "constant").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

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
        state.class_depth += 1;
        if let Some(body) = find_direct_child_by_kind(node, "body_statement") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Check if an assignment is a Ruby constant (starts with uppercase) and extract it.
    ///
    /// Ruby constants are identifiers that start with an uppercase letter.
    fn visit_assignment_for_const(state: &mut ExtractionState, node: TsNode<'_>) {
        // In tree-sitter-ruby, assignment has left and right children.
        // Constants are represented as "constant" kind nodes on the left side.
        let left = node.child_by_field_name("left");
        if let Some(left_node) = left
            && left_node.kind() == "constant"
        {
            let name = state.node_text(left_node);
            let text = state.node_text(node);

            let graph_node = Node {
                signature: Some(text.trim().to_string()),
                ..state.declaration(NodeKind::Const, name, node)
            };
            state.push_declaration(graph_node);
        }
    }

    /// Extract the superclass from a class definition (`class Foo < Bar`).
    ///
    /// Creates an Extends `UnresolvedRef` from the class to its superclass.
    fn extract_superclass(state: &mut ExtractionState, node: TsNode<'_>, class_id: &str) {
        // In tree-sitter-ruby, the superclass is a child node with field name "superclass"
        // or a "superclass" kind node. The superclass node contains the constant name.
        if let Some(superclass_node) = node.child_by_field_name("superclass") {
            let base_name = state.node_text(superclass_node);
            // Strip any leading whitespace/symbols from the superclass name
            let base_name = base_name.trim().trim_start_matches('<').trim().to_string();
            if !base_name.is_empty() {
                state.push_reference(class_id, base_name, EdgeKind::Extends, superclass_node);
            }
        } else {
            // Try finding a superclass child node by kind
            for child in node.children(&mut node.walk()) {
                if child.kind() == "superclass" {
                    // The superclass node contains "< ConstantName"
                    // Find the constant child inside superclass
                    if let Some(const_node) = find_direct_child_by_kind(child, "constant")
                        .or_else(|| find_direct_child_by_kind(child, "scope_resolution"))
                    {
                        let base_name = state.node_text(const_node);
                        state.push_reference(class_id, base_name, EdgeKind::Extends, const_node);
                    }
                }
            }
        }
    }

    /// Extract the method signature (def name(params) ... end).
    ///
    /// Returns the first line of the method, which contains the signature.
    fn extract_method_signature(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let text = state.node_text(node);
        // The signature is everything on the first line.
        let first_line = text.lines().next()?.trim().to_string();
        if first_line.is_empty() {
            None
        } else {
            Some(first_line)
        }
    }

    /// Extract the singleton method signature (def self.name(params)).
    fn extract_singleton_method_signature(
        state: &ExtractionState,
        node: TsNode<'_>,
    ) -> Option<String> {
        let text = state.node_text(node);
        let first_line = text.lines().next()?.trim().to_string();
        if first_line.is_empty() {
            None
        } else {
            Some(first_line)
        }
    }

    /// Extract the class signature (class Name or class Name < Base).
    fn extract_class_signature(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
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
    /// Ruby uses comment lines (# ...) as documentation. We look for `comment`
    /// sibling nodes that immediately precede the given definition node.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        docstring_from_hash_comments(state.source, node)
    }

    /// Find the method name identifier in a singleton method.
    ///
    /// In `def self.foo(args)`, we want "foo" (the identifier after the dot).
    /// tree-sitter-ruby's `singleton_method` has: "def", object, ".", name (identifier), parameters?, body
    fn find_last_identifier_before_params(
        state: &ExtractionState,
        node: TsNode<'_>,
    ) -> Option<String> {
        // Walk children and find the last identifier before "method_parameters" or body
        let mut cursor = node.walk();
        let mut last_ident: Option<String> = None;
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                match child.kind() {
                    "identifier" => {
                        last_ident = Some(state.node_text(child).to_string());
                    }
                    "method_parameters" | "body_statement" => {
                        break;
                    }
                    _ => {}
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        last_ident
    }

    /// Recursively find call nodes inside a given node and create unresolved Calls references.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "call" | "method_call" => {
                    // `x.clamp(lo, hi)` names `x.clamp`, not `clamp`: a bare
                    // member name would bind the enclosing `clamp` as
                    // recursion. `self.m` stays `m`, the same object's method.
                    let receiver = child
                        .child_by_field_name("receiver")
                        .filter(|receiver| receiver.kind() != "self");
                    let callee_name = match (receiver, child.child_by_field_name("method")) {
                        (Some(receiver), Some(method)) => Some(crate::common::member_call(
                            state.node_text(receiver),
                            state.node_text(method),
                        )),
                        (None, Some(method)) => Some(state.node_text(method).to_owned()),
                        (_, None) => child.named_child(0).map(|n| state.node_text(n).to_owned()),
                    };

                    if let Some(name) = callee_name {
                        state.push_reference(fn_node_id, name, EdgeKind::Calls, child);
                    }
                    Self::extract_call_sites(state, child, fn_node_id);
                }
                // Skip nested method/singleton_method/class/module definitions to avoid
                // polluting call sites with their internal calls.
                "method" | "singleton_method" | "class" | "module" => {}
                _ => {
                    Self::extract_call_sites(state, child, fn_node_id);
                }
            }
        }
    }
}

impl crate::LanguageExtractor for RubyExtractor {
    fn extensions(&self) -> &[&str] {
        &["rb"]
    }

    fn language_name(&self) -> &'static str {
        "Ruby"
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        Self::extract_tree(file_path, source, tree, scope)
    }
}
