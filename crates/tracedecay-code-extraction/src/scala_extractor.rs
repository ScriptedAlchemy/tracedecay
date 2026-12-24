/// Tree-sitter based Scala source code extractor.
///
/// Parses Scala source files and emits nodes and edges for the code graph.
/// Supports Scala 2 and Scala 3 constructs including classes, case classes,
/// traits, objects, enums, and extension methods.
use std::time::Instant;

use tree_sitter::{Node as TsNode, Tree};

use crate::common::local_node_id;
use crate::complexity::{SCALA_COMPLEXITY, count_complexity};
use crate::traversal::{
    CallOwner, EnclosingMembers, OwnerBindings, ShadowedCallNames, find_direct_child_by_kind,
    record_binding_pattern,
};
use crate::types::{
    ComplexityAnalysisV1, Edge, EdgeKind, ExtractionResult, Node, NodeKind, UnresolvedRef,
    Visibility,
};

/// Extracts code graph nodes and edges from Scala source files using tree-sitter.
pub struct ScalaExtractor;

/// Internal state used during AST traversal.
struct ExtractionState<'s> {
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    unresolved_refs: Vec<UnresolvedRef>,
    errors: Vec<String>,
    /// Stack of (name, `node_id`) for building qualified names and parent edges.
    node_stack: Vec<(String, String)>,
    file_path: String,
    source: &'s [u8],
    timestamp: u64,
    /// Track nesting depth to distinguish inner classes from top-level classes.
    class_depth: usize,
    /// Track whether we are inside a trait (for abstract method detection).
    inside_trait: bool,
    /// Members of the types around the owners visited so far.
    enclosing_members: EnclosingMembers,
}

impl<'s> ExtractionState<'s> {
    fn new(file_path: &str, source: &'s str) -> Self {
        let timestamp = crate::common::unix_timestamp_secs();
        Self {
            nodes: Vec::new(),
            edges: Vec::new(),
            unresolved_refs: Vec::new(),
            errors: Vec::new(),
            node_stack: Vec::new(),
            file_path: file_path.to_string(),
            source: source.as_bytes(),
            timestamp,
            class_depth: 0,
            inside_trait: false,
            enclosing_members: EnclosingMembers::default(),
        }
    }

    /// Returns the current qualified name prefix from the node stack.
    ///
    /// The file root is pushed onto `node_stack` as the first frame when
    /// extraction begins, so iterating the stack already yields the file
    /// path as the leading segment.
    fn qualified_prefix(&self) -> String {
        self.node_stack
            .iter()
            .map(|(name, _)| name.as_str())
            .collect::<Vec<_>>()
            .join("::")
    }

    /// Returns the current parent node ID, or None if at file root level.
    fn parent_node_id(&self) -> Option<&str> {
        self.node_stack.last().map(|(_, id)| id.as_str())
    }

    /// Gets the text of a tree-sitter node from the source.
    fn node_text(&self, node: TsNode<'_>) -> &'s str {
        node.utf8_text(self.source).unwrap_or("<invalid utf8>")
    }
}

impl ScalaExtractor {
    fn extract_tree(
        file_path: &str,
        source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtraction {
        let start = Instant::now();
        let mut state = ExtractionState::new(file_path, source);

        let file_node = crate::common::file_node(file_path, source, tree, state.timestamp);
        let file_node_id = file_node.id.clone();
        state.nodes.push(file_node);
        state.node_stack.push((file_path.to_string(), file_node_id));

        let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |child| {
            Self::visit_node(&mut state, child);
        });

        state.node_stack.pop();

        crate::parsed_extraction::ParsedExtraction::complete(
            Self::build_result(state, start),
            scope,
            metrics,
        )
    }

    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                Self::visit_node(state, child);
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "package_clause" => Self::visit_package(state, node),
            "import_declaration" => Self::visit_import(state, node),
            "class_definition" => Self::visit_class(state, node),
            "trait_definition" => Self::visit_trait(state, node),
            "object_definition" => Self::visit_object(state, node),
            "enum_definition" => Self::visit_enum(state, node),
            "function_definition" => Self::visit_function_def(state, node),
            "function_declaration" => Self::visit_function_decl(state, node),
            "val_definition" | "val_declaration" => {
                Self::visit_val_or_var(state, node, NodeKind::ValField);
            }
            "var_definition" | "var_declaration" => {
                Self::visit_val_or_var(state, node, NodeKind::VarField);
            }
            "type_definition" => Self::visit_type_def(state, node),
            _ => {
                Self::visit_children(state, node);
            }
        }
    }

    /// Extract a package clause.
    fn visit_package(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node.child_by_field_name("name").map_or_else(
            || "<unknown>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::ScalaPackage,
            &name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::ScalaPackage,
            name,
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature: Some(
                state
                    .node_text(node)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .to_string(),
            ),
            docstring: None,
            visibility: Visibility::Pub,
            is_async: false,
            branches: 0,
            loops: 0,
            returns: 0,
            max_nesting: 0,
            unsafe_blocks: 0,
            unchecked_calls: 0,
            assertions: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            updated_at: state.timestamp,
            parent_id: None,
        };
        state.nodes.push(graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id,
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
    }

    /// Extract an import declaration as a Use node.
    fn visit_import(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node);
        let path = text
            .trim()
            .strip_prefix("import ")
            .unwrap_or(text)
            .trim()
            .to_string();

        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), path);
        let id = local_node_id(&state.file_path, state.source, &NodeKind::Use, &path, node);

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Use,
            name: path.clone(),
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature: Some(text.trim().to_string()),
            docstring: None,
            visibility: Visibility::Private,
            is_async: false,
            branches: 0,
            loops: 0,
            returns: 0,
            max_nesting: 0,
            unsafe_blocks: 0,
            unchecked_calls: 0,
            assertions: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            updated_at: state.timestamp,
            parent_id: None,
        };
        state.nodes.push(graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        state.unresolved_refs.push(UnresolvedRef {
            from_node_id: id,
            reference_name: path,
            reference_kind: EdgeKind::Uses,
            line: start_line,
            column: start_column,
            file_path: state.file_path.clone(),
            unmodeled_import: None,
            argument_count: None,
        });
    }

    /// Extract a class definition. Detects case classes via modifiers.
    fn visit_class(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let is_case = Self::has_modifier_keyword(node, state, "case");
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_scaladoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);

        let kind = if is_case {
            NodeKind::CaseClass
        } else if state.class_depth > 0 {
            NodeKind::InnerClass
        } else {
            NodeKind::Class
        };

        let id = local_node_id(&state.file_path, state.source, &kind, &name, node);

        let graph_node = Node {
            id: id.clone(),
            kind,
            name: name.clone(),
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature,
            docstring,
            visibility,
            is_async: false,
            branches: 0,
            loops: 0,
            returns: 0,
            max_nesting: 0,
            unsafe_blocks: 0,
            unchecked_calls: 0,
            assertions: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            updated_at: state.timestamp,
            parent_id: None,
        };
        state.nodes.push(graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        Self::extract_annotations(state, node, &id);
        Self::extract_extends(state, node, &id);
        Self::extract_type_parameters(state, node, &id);
        Self::extract_class_params_as_fields(state, node, &id);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract a trait definition.
    fn visit_trait(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_scaladoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Trait,
            &name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Trait,
            name: name.clone(),
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature,
            docstring,
            visibility,
            is_async: false,
            branches: 0,
            loops: 0,
            returns: 0,
            max_nesting: 0,
            unsafe_blocks: 0,
            unchecked_calls: 0,
            assertions: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            updated_at: state.timestamp,
            parent_id: None,
        };
        state.nodes.push(graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        Self::extract_annotations(state, node, &id);
        Self::extract_extends(state, node, &id);
        Self::extract_type_parameters(state, node, &id);

        let prev_inside_trait = state.inside_trait;
        state.inside_trait = true;
        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
        state.inside_trait = prev_inside_trait;
    }

    /// Extract an object definition (Scala singleton).
    fn visit_object(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_scaladoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::ScalaObject,
            &name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::ScalaObject,
            name: name.clone(),
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature,
            docstring,
            visibility,
            is_async: false,
            branches: 0,
            loops: 0,
            returns: 0,
            max_nesting: 0,
            unsafe_blocks: 0,
            unchecked_calls: 0,
            assertions: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            updated_at: state.timestamp,
            parent_id: None,
        };
        state.nodes.push(graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        Self::extract_annotations(state, node, &id);
        Self::extract_extends(state, node, &id);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_children(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Extract an enum definition.
    fn visit_enum(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_scaladoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(&state.file_path, state.source, &NodeKind::Enum, &name, node);

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Enum,
            name: name.clone(),
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature,
            docstring,
            visibility,
            is_async: false,
            branches: 0,
            loops: 0,
            returns: 0,
            max_nesting: 0,
            unsafe_blocks: 0,
            unchecked_calls: 0,
            assertions: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            updated_at: state.timestamp,
            parent_id: None,
        };
        state.nodes.push(graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        Self::extract_annotations(state, node, &id);
        Self::extract_type_parameters(state, node, &id);

        state.node_stack.push((name, id));
        state.class_depth += 1;
        if let Some(body) = node.child_by_field_name("body") {
            Self::visit_enum_body(state, body);
        }
        state.class_depth -= 1;
        state.node_stack.pop();
    }

    /// Visit enum body to extract individual enum cases.
    fn visit_enum_body(state: &mut ExtractionState, node: TsNode<'_>) {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                match child.kind() {
                    "simple_enum_case" | "full_enum_case" => {
                        Self::visit_enum_case(state, child);
                    }
                    "enum_case_definitions" => {
                        Self::visit_enum_body(state, child);
                    }
                    _ => {
                        Self::visit_node(state, child);
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Extract a single enum case.
    fn visit_enum_case(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node
            .child_by_field_name("name")
            .or_else(|| find_direct_child_by_kind(node, "identifier"))
            .map_or_else(
                || state.node_text(node).trim().to_string(),
                |n| state.node_text(n).to_string(),
            );

        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::EnumVariant,
            &name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::EnumVariant,
            name,
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature: Some(state.node_text(node).trim().to_string()),
            docstring: None,
            visibility: Visibility::Pub,
            is_async: false,
            branches: 0,
            loops: 0,
            returns: 0,
            max_nesting: 0,
            unsafe_blocks: 0,
            unchecked_calls: 0,
            assertions: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            updated_at: state.timestamp,
            parent_id: None,
        };
        state.nodes.push(graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id,
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }
    }

    /// Extract a function/method definition (has a body).
    fn visit_function_def(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_scaladoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);

        let kind = if state.class_depth > 0 {
            NodeKind::Method
        } else {
            NodeKind::Function
        };

        let id = local_node_id(&state.file_path, state.source, &kind, &name, node);
        let metrics = count_complexity(node, &SCALA_COMPLEXITY, state.source);

        let graph_node = Node {
            id: id.clone(),
            kind,
            name: name.clone(),
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature,
            docstring,
            visibility,
            is_async: false,
            branches: metrics.branches,
            loops: metrics.loops,
            returns: metrics.returns,
            max_nesting: metrics.max_nesting,
            unsafe_blocks: metrics.unsafe_blocks,
            unchecked_calls: metrics.unchecked_calls,
            assertions: metrics.assertions,
            complexity_analysis: metrics.analysis,
            updated_at: state.timestamp,
            parent_id: None,
        };
        state.nodes.push(graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        Self::extract_annotations(state, node, &id);

        if let Some(body) = node.child_by_field_name("body") {
            Self::extract_owned_calls(state, node, body, &id);
        }
    }

    /// Extract a function/method declaration (abstract, no body).
    fn visit_function_decl(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = Self::extract_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());
        let visibility = Self::extract_visibility(node, state);
        let docstring = Self::extract_scaladoc(state, node);
        let signature = Some(Self::extract_declaration_signature(state, node));
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);

        let kind = if state.inside_trait {
            NodeKind::AbstractMethod
        } else {
            NodeKind::Method
        };

        let id = local_node_id(&state.file_path, state.source, &kind, &name, node);

        let graph_node = Node {
            id: id.clone(),
            kind,
            name,
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature,
            docstring,
            visibility,
            is_async: false,
            branches: 0,
            loops: 0,
            returns: 0,
            max_nesting: 0,
            unsafe_blocks: 0,
            unchecked_calls: 0,
            assertions: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            updated_at: state.timestamp,
            parent_id: None,
        };
        state.nodes.push(graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        Self::extract_annotations(state, node, &id);
    }

    /// Extract a val (`ValField`) or var (`VarField`) definition or declaration.
    fn visit_val_or_var(state: &mut ExtractionState, node: TsNode<'_>, kind: NodeKind) {
        let name = Self::extract_val_var_name(state, node);
        let visibility = Self::extract_visibility(node, state);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(&state.file_path, state.source, &kind, &name, node);

        let graph_node = Node {
            id: id.clone(),
            kind,
            name,
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature: Some(
                state
                    .node_text(node)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string(),
            ),
            docstring: Self::extract_scaladoc(state, node),
            visibility,
            is_async: false,
            branches: 0,
            loops: 0,
            returns: 0,
            max_nesting: 0,
            unsafe_blocks: 0,
            unchecked_calls: 0,
            assertions: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            updated_at: state.timestamp,
            parent_id: None,
        };
        state.nodes.push(graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        Self::extract_annotations(state, node, &id);

        if let Some(value) = node.child_by_field_name("value") {
            Self::extract_owned_calls(state, node, value, &id);
        }
    }

    /// Extract a type alias definition.
    fn visit_type_def(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node.child_by_field_name("name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );
        let visibility = Self::extract_visibility(node, state);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::TypeAlias,
            &name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::TypeAlias,
            name,
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature: Some(state.node_text(node).trim().to_string()),
            docstring: Self::extract_scaladoc(state, node),
            visibility,
            is_async: false,
            branches: 0,
            loops: 0,
            returns: 0,
            max_nesting: 0,
            unsafe_blocks: 0,
            unchecked_calls: 0,
            assertions: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            updated_at: state.timestamp,
            parent_id: None,
        };
        state.nodes.push(graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id,
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }
    }

    /// Extract the name from a node's "name" field.
    fn extract_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        node.child_by_field_name("name")
            .map(|n| state.node_text(n).to_string())
    }

    /// Extract the name from a val/var definition.
    ///
    /// `val_definition` uses a "pattern" field; `val_declaration` uses "name".
    fn extract_val_var_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        if let Some(name_node) = node.child_by_field_name("name") {
            return state.node_text(name_node).to_string();
        }
        if let Some(pattern_node) = node.child_by_field_name("pattern") {
            let text = state.node_text(pattern_node);
            // For simple patterns like `x`, return the text directly.
            // For tuple patterns like `(a, b)`, return the whole thing.
            return text.to_string();
        }
        "<anonymous>".to_string()
    }

    /// Extract Scala visibility from `access_modifier` or modifiers children.
    fn extract_visibility(node: TsNode<'_>, state: &ExtractionState) -> Visibility {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                match child.kind() {
                    "access_modifier" => {
                        let text = state.node_text(child);
                        if text.contains("private") {
                            return Visibility::Private;
                        } else if text.contains("protected") {
                            return Visibility::PubCrate;
                        }
                    }
                    "modifiers" => {
                        // Check inside modifiers for access_modifier.
                        let mut inner = child.walk();
                        if inner.goto_first_child() {
                            loop {
                                let inner_child = inner.node();
                                if inner_child.kind() == "access_modifier" {
                                    let text = state.node_text(inner_child);
                                    if text.contains("private") {
                                        return Visibility::Private;
                                    } else if text.contains("protected") {
                                        return Visibility::PubCrate;
                                    }
                                }
                                if !inner.goto_next_sibling() {
                                    break;
                                }
                            }
                        }
                    }
                    _ => {}
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        // Scala default visibility is public.
        Visibility::Pub
    }

    /// Check if a node has a specific modifier keyword (e.g. "case", "abstract", "sealed").
    fn has_modifier_keyword(node: TsNode<'_>, state: &ExtractionState, keyword: &str) -> bool {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "modifiers" {
                    let text = state.node_text(child);
                    if text.split_whitespace().any(|w| w == keyword) {
                        return true;
                    }
                }
                // "case" can also appear as a direct keyword child.
                if child.kind() == keyword {
                    return true;
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        false
    }

    /// Extract the declaration signature (everything before the body).
    fn extract_declaration_signature(state: &ExtractionState, node: TsNode<'_>) -> String {
        let text = state.node_text(node);
        // Cut at first '{' for brace-delimited bodies.
        if let Some(brace_pos) = text.find('{') {
            return text[..brace_pos].trim().to_string();
        }
        // Cut at first '=' for expression-bodied definitions (but not inside type bounds).
        // Only if there's a body field (function_definition, val_definition).
        if (node.child_by_field_name("body").is_some()
            || node.child_by_field_name("value").is_some())
            && let Some(eq_pos) = text.find('=')
        {
            return text[..eq_pos].trim().to_string();
        }
        text.lines().next().unwrap_or("").trim().to_string()
    }

    /// Extract Scaladoc comments (/** ... */) preceding a declaration.
    fn extract_scaladoc(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        let mut current = node.prev_named_sibling();
        while let Some(sibling) = current {
            match sibling.kind() {
                "block_comment" => {
                    let text = state.node_text(sibling);
                    if text.starts_with("/**") {
                        return Some(Self::clean_scaladoc(text));
                    }
                    current = sibling.prev_named_sibling();
                }
                "comment" => {
                    current = sibling.prev_named_sibling();
                }
                _ => break,
            }
        }
        None
    }

    /// Clean a Scaladoc comment block, stripping markers.
    fn clean_scaladoc(comment: &str) -> String {
        let trimmed = comment.trim();
        let inner = if trimmed.starts_with("/**") && trimmed.ends_with("*/") {
            &trimmed[3..trimmed.len() - 2]
        } else {
            trimmed
        };
        inner
            .lines()
            .map(|line| {
                let stripped = line.trim();
                stripped
                    .strip_prefix("* ")
                    .unwrap_or(stripped.strip_prefix('*').unwrap_or(stripped))
            })
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_string()
    }

    /// Extract extends/with clauses and create Extends edges.
    fn extract_extends(state: &mut ExtractionState, node: TsNode<'_>, owner_id: &str) {
        if let Some(extends) = node.child_by_field_name("extend") {
            let mut cursor = extends.walk();
            if cursor.goto_first_child() {
                loop {
                    let child = cursor.node();
                    if child.is_named() && child.kind() != "extends" && child.kind() != "with" {
                        let type_name = state.node_text(child);
                        // Strip generic params for the ref name.
                        let base_name = type_name
                            .split('[')
                            .next()
                            .unwrap_or(type_name)
                            .trim()
                            .to_string();
                        if !base_name.is_empty() {
                            state.unresolved_refs.push(UnresolvedRef {
                                from_node_id: owner_id.to_string(),
                                reference_name: base_name,
                                reference_kind: EdgeKind::Extends,
                                line: child.start_position().row as u32,
                                column: child.start_position().column as u32,
                                file_path: state.file_path.clone(),
                                unmodeled_import: None,
                                argument_count: None,
                            });
                        }
                    }
                    if !cursor.goto_next_sibling() {
                        break;
                    }
                }
            }
        }
    }

    /// Extract type parameters and create `GenericParam` nodes.
    fn extract_type_parameters(state: &mut ExtractionState, node: TsNode<'_>, owner_id: &str) {
        let tp_node = node
            .child_by_field_name("type_parameters")
            .or_else(|| find_direct_child_by_kind(node, "type_parameters"));
        if let Some(tp) = tp_node {
            let mut cursor = tp.walk();
            if cursor.goto_first_child() {
                loop {
                    let child = cursor.node();
                    if child.is_named() && child.kind().contains("type_parameter") {
                        let param_name = find_direct_child_by_kind(child, "identifier")
                            .or_else(|| find_direct_child_by_kind(child, "type_identifier"))
                            .map_or_else(
                                || state.node_text(child).to_string(),
                                |n| state.node_text(n).to_string(),
                            );
                        let start_line = child.start_position().row as u32;
                        let id = local_node_id(
                            &state.file_path,
                            state.source,
                            &NodeKind::GenericParam,
                            &param_name,
                            child,
                        );
                        state.nodes.push(Node {
                            id: id.clone(),
                            kind: NodeKind::GenericParam,
                            name: param_name,
                            qualified_name: format!("{}::<generic>", state.qualified_prefix()),
                            file_path: state.file_path.clone(),
                            start_line,
                            attrs_start_line: start_line,
                            end_line: child.end_position().row as u32,
                            start_column: child.start_position().column as u32,
                            end_column: child.end_position().column as u32,
                            signature: Some(state.node_text(child).to_string()),
                            docstring: None,
                            visibility: Visibility::Private,
                            is_async: false,
                            branches: 0,
                            loops: 0,
                            returns: 0,
                            max_nesting: 0,
                            unsafe_blocks: 0,
                            unchecked_calls: 0,
                            assertions: 0,
                            complexity_analysis: ComplexityAnalysisV1::Complete,
                            updated_at: state.timestamp,
                            parent_id: None,
                        });
                        state.edges.push(Edge {
                            source: owner_id.to_string(),
                            target: id,
                            kind: EdgeKind::Contains,
                            line: Some(start_line),
                        });
                    }
                    if !cursor.goto_next_sibling() {
                        break;
                    }
                }
            }
        }
    }

    /// Extract class parameters (constructor params) as field nodes.
    ///
    /// In Scala, `class Foo(val x: Int, var y: String)` creates fields.
    /// Parameters with `val` or `var` are public fields; others are private.
    fn extract_class_params_as_fields(
        state: &mut ExtractionState,
        node: TsNode<'_>,
        owner_id: &str,
    ) {
        let cp_node = node.child_by_field_name("class_parameters");
        if let Some(cp) = cp_node {
            let mut cursor = cp.walk();
            if cursor.goto_first_child() {
                loop {
                    let child = cursor.node();
                    if child.kind() == "class_parameter" {
                        let param_name = child.child_by_field_name("name").map_or_else(
                            || "<param>".to_string(),
                            |n| state.node_text(n).to_string(),
                        );

                        let text = state.node_text(child);
                        let is_val = text.contains("val ");
                        let is_var = text.contains("var ");
                        let kind = if is_var {
                            NodeKind::VarField
                        } else {
                            NodeKind::ValField
                        };
                        let visibility = if is_val || is_var {
                            Visibility::Pub
                        } else {
                            Visibility::Private
                        };

                        let start_line = child.start_position().row as u32;
                        let id = local_node_id(
                            &state.file_path,
                            state.source,
                            &kind,
                            &param_name,
                            child,
                        );

                        state.nodes.push(Node {
                            id: id.clone(),
                            kind,
                            name: param_name,
                            qualified_name: format!("{}::<param>", state.qualified_prefix()),
                            file_path: state.file_path.clone(),
                            start_line,
                            attrs_start_line: start_line,
                            end_line: child.end_position().row as u32,
                            start_column: child.start_position().column as u32,
                            end_column: child.end_position().column as u32,
                            signature: Some(text.trim().to_string()),
                            docstring: None,
                            visibility,
                            is_async: false,
                            branches: 0,
                            loops: 0,
                            returns: 0,
                            max_nesting: 0,
                            unsafe_blocks: 0,
                            unchecked_calls: 0,
                            assertions: 0,
                            complexity_analysis: ComplexityAnalysisV1::Complete,
                            updated_at: state.timestamp,
                            parent_id: None,
                        });
                        state.edges.push(Edge {
                            source: owner_id.to_string(),
                            target: id,
                            kind: EdgeKind::Contains,
                            line: Some(start_line),
                        });
                    }
                    if !cursor.goto_next_sibling() {
                        break;
                    }
                }
            }
        }
    }

    fn extract_owned_calls(
        state: &mut ExtractionState,
        owner: TsNode<'_>,
        body: TsNode<'_>,
        id: &str,
    ) {
        let mut bindings = OwnerBindings::default();
        Self::collect_bindings(state, owner, &mut bindings);
        bindings.record_enclosing_members(&state.enclosing_members, owner, |ancestor, members| {
            Self::record_members(state, ancestor, members);
        });
        Self::extract_call_sites(state, body, CallOwner::new(id, &bindings));
    }

    /// Whether definitions directly under `node` are local ones, not members
    /// of a template or an extension.
    fn is_local_scope(node: TsNode<'_>) -> bool {
        matches!(
            node.kind(),
            "block" | "indented_block" | "case_clause" | "lambda_expression"
        )
    }

    /// Record the values that `node`, a type or its body, declares. Every
    /// class parameter is in scope in the body, with or without `val`.
    fn record_members(state: &ExtractionState, node: TsNode<'_>, members: &mut ShadowedCallNames) {
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            let field = match (node.kind(), child.kind()) {
                (
                    "class_definition" | "trait_definition" | "enum_definition",
                    "class_parameters",
                )
                | ("extension_definition" | "given_definition", "parameters") => {
                    Self::record_members(state, child, members);
                    continue;
                }
                ("class_parameters", "class_parameter") | ("parameters", "parameter") => "name",
                (
                    "template_body" | "enum_body" | "with_template_body",
                    "val_definition" | "var_definition",
                ) => "pattern",
                (
                    "template_body" | "enum_body" | "with_template_body",
                    "val_declaration" | "var_declaration",
                ) => "name",
                _ => continue,
            };
            let mut names = child.walk();
            for name in child.children_by_field_name(field, &mut names) {
                record_binding_pattern(name, state.source, members);
            }
        }
    }

    /// Record the names bound under `node`. Members of a local template are
    /// reached through that type, so they bind no name here.
    fn collect_bindings(state: &ExtractionState, node: TsNode<'_>, bindings: &mut OwnerBindings) {
        let is_local = Self::is_local_scope(node);
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            let fields: &[&str] = match child.kind() {
                "class_definition"
                | "object_definition"
                | "trait_definition"
                | "enum_definition"
                | "function_definition" => {
                    if is_local && let Some(name) = child.child_by_field_name("name") {
                        bindings.definitions.record(state.node_text(name));
                    }
                    if !is_local || child.kind() != "function_definition" {
                        continue;
                    }
                    &[]
                }
                "function_declaration" => continue,
                "parameter" | "binding" => &["name"],
                "lambda_expression" => &["parameters"],
                "colon_argument" => &["lambda_start"],
                "val_definition" | "var_definition" | "case_clause" => &["pattern"],
                "enumerator" => {
                    if let Some(pattern) = child.named_child(0)
                        && pattern.kind() != "guard"
                    {
                        record_binding_pattern(pattern, state.source, &mut bindings.values);
                    }
                    &[]
                }
                _ => &[],
            };
            for field in fields {
                let mut names = child.walk();
                for name in child.children_by_field_name(field, &mut names) {
                    record_binding_pattern(name, state.source, &mut bindings.values);
                }
            }
            Self::collect_bindings(state, child, bindings);
        }
    }

    /// Recursively find `call_expression` nodes and create unresolved Calls
    /// references. A local `def` is not a graph symbol, so its calls belong to
    /// the enclosing definition. Members of a local class, object or anonymous
    /// template stay out: a bare name there may be inherited.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, owner: CallOwner<'_>) {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                match child.kind() {
                    "call_expression" => {
                        let callee_name = Self::extract_call_name(state, child);
                        if !owner.hides(&callee_name) {
                            state.unresolved_refs.push(UnresolvedRef {
                                from_node_id: owner.id.to_string(),
                                reference_name: callee_name,
                                reference_kind: EdgeKind::Calls,
                                line: child.start_position().row as u32,
                                column: child.start_position().column as u32,
                                file_path: state.file_path.clone(),
                                unmodeled_import: None,
                                argument_count: None,
                            });
                        }
                        Self::extract_call_sites(state, child, owner);
                    }
                    "instance_expression" => {
                        let type_name = Self::extract_instance_type(state, child);
                        state.unresolved_refs.push(UnresolvedRef {
                            from_node_id: owner.id.to_string(),
                            reference_name: format!("new {type_name}"),
                            reference_kind: EdgeKind::Calls,
                            line: child.start_position().row as u32,
                            column: child.start_position().column as u32,
                            file_path: state.file_path.clone(),
                            unmodeled_import: None,
                            argument_count: None,
                        });
                        Self::extract_call_sites(state, child, owner);
                    }
                    "function_definition" if Self::is_local_scope(node) => {
                        Self::extract_call_sites(state, child, owner.local_function());
                    }
                    "function_definition"
                    | "function_declaration"
                    | "class_definition"
                    | "object_definition"
                    | "trait_definition" => {}
                    _ => {
                        Self::extract_call_sites(state, child, owner);
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Extract the callee name from a `call_expression`.
    fn extract_call_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        // call_expression's first named child is usually the function reference.
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            let child = cursor.node();
            if child.kind() == "field_expression" {
                // e.g. obj.method(...)
                return state.node_text(child).to_string();
            }
            if child.kind() == "identifier" {
                return state.node_text(child).to_string();
            }
            // generic_function wraps the callee
            if child.kind() == "generic_function"
                && let Some(inner) = child.child(0)
            {
                return state.node_text(inner).to_string();
            }
            return state.node_text(child).to_string();
        }
        let text = state.node_text(node);
        text.split('(').next().unwrap_or(text).trim().to_string()
    }

    /// Extract the type name from an `instance_expression` (new Foo(...)).
    fn extract_instance_type(state: &ExtractionState, node: TsNode<'_>) -> String {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.is_named()
                    && (child.kind() == "type_identifier"
                        || child.kind() == "generic_type"
                        || child.kind() == "stable_type_identifier")
                {
                    return state.node_text(child).to_string();
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        "<unknown>".to_string()
    }

    /// Extract annotations from a declaration node and create `AnnotationUsage`
    /// nodes and Annotates edges.
    ///
    /// Scala annotations appear as direct `"annotation"` children of the
    /// declaration node (`class_definition`, `function_definition`, etc.).
    fn extract_annotations(state: &mut ExtractionState, node: TsNode<'_>, target_id: &str) {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "annotation" {
                    let annot_name = Self::extract_annotation_name(state, child);
                    let start_line = child.start_position().row as u32;
                    let end_line = child.end_position().row as u32;
                    let start_column = child.start_position().column as u32;
                    let end_column = child.end_position().column as u32;
                    let qualified_name = format!("{}::@{}", state.qualified_prefix(), annot_name);
                    let id = local_node_id(
                        &state.file_path,
                        state.source,
                        &NodeKind::AnnotationUsage,
                        &annot_name,
                        child,
                    );

                    let graph_node = Node {
                        id: id.clone(),
                        kind: NodeKind::AnnotationUsage,
                        name: annot_name.clone(),
                        qualified_name,
                        file_path: state.file_path.clone(),
                        start_line,
                        attrs_start_line: start_line,
                        end_line,
                        start_column,
                        end_column,
                        signature: Some(state.node_text(child).trim().to_string()),
                        docstring: None,
                        visibility: Visibility::Private,
                        is_async: false,
                        branches: 0,
                        loops: 0,
                        returns: 0,
                        max_nesting: 0,
                        unsafe_blocks: 0,
                        unchecked_calls: 0,
                        assertions: 0,
                        complexity_analysis: ComplexityAnalysisV1::Complete,
                        updated_at: state.timestamp,
                        parent_id: None,
                    };
                    state.nodes.push(graph_node);

                    state.unresolved_refs.push(UnresolvedRef {
                        from_node_id: id.clone(),
                        reference_name: annot_name,
                        reference_kind: EdgeKind::Annotates,
                        line: start_line,
                        column: start_column,
                        file_path: state.file_path.clone(),
                        unmodeled_import: None,
                        argument_count: None,
                    });

                    state.edges.push(Edge {
                        source: id,
                        target: target_id.to_string(),
                        kind: EdgeKind::Annotates,
                        line: Some(start_line),
                    });
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Extract the name from an annotation node.
    ///
    /// Looks for a `type_identifier` child first, then falls back to
    /// stripping `@` prefix and `(` suffix from the text.
    fn extract_annotation_name(state: &ExtractionState, node: TsNode<'_>) -> String {
        if let Some(ti) = find_direct_child_by_kind(node, "type_identifier") {
            return state.node_text(ti).to_string();
        }
        // Fallback: text after '@', before '('
        let text = state.node_text(node);
        text.trim()
            .strip_prefix('@')
            .unwrap_or(text)
            .split('(')
            .next()
            .unwrap_or(text)
            .trim()
            .to_string()
    }

    /// Build the final `ExtractionResult` from the accumulated state.
    fn build_result(state: ExtractionState, start: Instant) -> ExtractionResult {
        ExtractionResult {
            nodes: state.nodes,
            edges: state.edges,
            unresolved_refs: state.unresolved_refs,
            errors: state.errors,
            duration_ms: start.elapsed().as_millis() as u64,
        }
    }
}

impl crate::LanguageExtractor for ScalaExtractor {
    fn extensions(&self) -> &[&str] {
        &["scala", "sc"]
    }

    fn language_name(&self) -> &'static str {
        "Scala"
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
            ScalaExtractor::extract_tree(file_path, source, tree, scope),
        )
    }
}
