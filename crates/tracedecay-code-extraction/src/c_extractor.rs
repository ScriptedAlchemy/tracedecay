/// Tree-sitter based C source code extractor.
///
/// Parses C source files and emits nodes and edges for the code graph.
/// Handles `.c` and `.h` files.
use std::collections::{HashMap, HashSet};
use std::time::Instant;

use tree_sitter::{Node as TsNode, Tree};

use crate::common::{ExtractionState, local_node_id};
use crate::types::{
    ComplexityAnalysisV1, Edge, EdgeKind, Node, NodeKind, UnresolvedRef, Visibility,
};
use crate::{
    common::{clean_c_comment, docstring_from_preceding_comments, extract_call_expression_sites},
    complexity::{C_COMPLEXITY, count_complexity},
    traversal::{find_descendant_by_kind, find_direct_child_by_kind, has_direct_child_kind},
};

/// Extracts code graph nodes and edges from C source files using tree-sitter.
pub struct CExtractor;

impl<'s> ExtractionState<'s> {
    /// Source slice from `node.start_byte()` up to `end_byte`.
    fn text_before(&self, node: TsNode<'_>, end_byte: usize) -> &str {
        let start = node.start_byte();
        let end = end_byte.min(self.source.len()).max(start);
        std::str::from_utf8(&self.source[start..end]).unwrap_or("<invalid utf8>")
    }

    /// Function header: slice to the body child when present.
    fn signature_up_to_body(&self, node: TsNode<'_>) -> String {
        let end = node
            .child_by_field_name("body")
            .or_else(|| find_direct_child_by_kind(node, "compound_statement"))
            .map_or_else(|| node.end_byte(), |body| body.start_byte());
        self.text_before(node, end)
            .trim()
            .trim_end_matches(';')
            .trim()
            .to_string()
    }
}

impl CExtractor {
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

        let callbacks = CallbackDefinitions::collect(tree, state.source, file_path);
        let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |child| {
            visit_conditional_items(child, |item| {
                Self::visit_node(&mut state, item);
                if item.kind() == "function_definition"
                    && let Some(owner) = state.nodes.last()
                    && owner.kind == NodeKind::Function
                {
                    callbacks.record_values(
                        item,
                        &owner.id,
                        file_path,
                        file_path,
                        state.source,
                        &mut state.unresolved_refs,
                    );
                }
            });
        });

        state.node_stack.pop();

        crate::parsed_extraction::ParsedExtraction::complete(
            state.into_result(start),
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
            "function_definition" => Self::visit_function_definition(state, node),
            "declaration" => Self::visit_declaration(state, node),
            "type_definition" => Self::visit_type_definition(state, node),
            "struct_specifier" | "union_specifier" | "enum_specifier" => {
                Self::visit_standalone_aggregate(state, node);
            }
            "preproc_def" => Self::visit_identifier_leaf(state, node, NodeKind::PreprocessorDef),
            "preproc_include" => Self::visit_preproc_include(state, node),
            _ => {
                // For other node types, skip. Comments are picked up as docstrings.
            }
        }
    }

    /// Extract a function definition (has a body).
    fn visit_function_definition(state: &mut ExtractionState, node: TsNode<'_>) {
        let is_static = Self::has_storage_class(state, node, "static");
        let visibility = if is_static {
            Visibility::Private
        } else {
            Visibility::Pub
        };

        let name = Self::extract_function_name(state, node).unwrap_or("<anonymous>");
        let signature = Some(Self::extract_function_signature(state, node));
        let docstring = Self::extract_docstring(state, node);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Function,
            name,
            node,
        );
        let metrics = count_complexity(node, &C_COMPLEXITY, state.source);

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Function,
            name: name.to_string(),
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

        if let Some(body) = find_direct_child_by_kind(node, "compound_statement") {
            Self::extract_call_sites(state, body, &id);
        }
    }

    /// Extract the function name from a `function_definition` or declaration node.
    /// The name is typically inside a `function_declarator` -> `identifier`.
    fn extract_function_name<'a>(state: &'a ExtractionState, node: TsNode<'_>) -> Option<&'a str> {
        // Look for function_declarator which contains the name
        if let Some(declarator) = find_descendant_by_kind(node, "function_declarator") {
            // The function name is the identifier child of the function_declarator
            if let Some(ident) = find_direct_child_by_kind(declarator, "identifier") {
                return Some(state.node_text(ident));
            }
            // Could also be inside a pointer_declarator -> function_declarator
            if let Some(ident) = find_direct_child_by_kind(declarator, "parenthesized_declarator") {
                // For function pointer patterns, try finding identifier deeper
                if let Some(inner_ident) = find_descendant_by_kind(ident, "identifier") {
                    return Some(state.node_text(inner_ident));
                }
            }
        }
        None
    }

    /// Extract the function signature (everything except the body).
    fn extract_function_signature(state: &ExtractionState, node: TsNode<'_>) -> String {
        state.signature_up_to_body(node)
    }

    /// Visit a declaration node. This can be a function prototype, global variable,
    /// or other declaration.
    fn visit_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        // Check if this declaration contains a function_declarator (prototype)
        if find_descendant_by_kind(node, "function_declarator").is_some() {
            Self::visit_function_prototype(state, node);
            return;
        }

        // A declaration can introduce both an aggregate and an instance.
        // A reference to a tag alone has no variable declarator.
        if has_direct_child_kind(node, "struct_specifier")
            || has_direct_child_kind(node, "union_specifier")
            || has_direct_child_kind(node, "enum_specifier")
        {
            Self::visit_children(state, node);
        }
        Self::visit_global_variable(state, node);
    }

    /// Extract a function prototype (declaration without body).
    fn visit_function_prototype(state: &mut ExtractionState, node: TsNode<'_>) {
        let is_static = Self::has_storage_class(state, node, "static");
        let visibility = if is_static {
            Visibility::Private
        } else {
            Visibility::Pub
        };

        let name = Self::extract_function_name(state, node).unwrap_or("<anonymous>");
        let signature = Some(
            state
                .node_text(node)
                .trim()
                .trim_end_matches(';')
                .trim()
                .to_string(),
        );
        let docstring = Self::extract_docstring(state, node);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Function,
            name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Function,
            name: name.to_string(),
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
                target: id,
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }
    }

    /// Extract a global variable declaration.
    fn visit_global_variable(state: &mut ExtractionState, node: TsNode<'_>) {
        let is_static = Self::has_storage_class(state, node, "static");
        let visibility = if is_static {
            Visibility::Private
        } else {
            Visibility::Pub
        };

        let Some(decl) = node.child_by_field_name("declarator") else {
            return;
        };
        let Some(name) = Self::extract_variable_name(state, decl) else {
            return;
        };

        // Keep potentially large initializer tables out of array signatures.
        let signature_end = decl
            .child_by_field_name("declarator")
            .filter(|inner| decl.kind() == "init_declarator" && inner.kind() == "array_declarator")
            .map_or_else(|| node.end_byte(), |array| array.end_byte());
        let signature = Some(
            state
                .text_before(node, signature_end)
                .trim()
                .trim_end_matches(';')
                .trim()
                .to_owned(),
        );
        let docstring = Self::extract_docstring(state, node);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Static,
            name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Static,
            name: name.to_string(),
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
                target: id,
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }
    }

    /// Follow only the declarator so a dimension or initializer cannot supply the name.
    fn extract_variable_name<'a>(
        state: &'a ExtractionState,
        mut decl: TsNode<'_>,
    ) -> Option<&'a str> {
        while matches!(
            decl.kind(),
            "init_declarator" | "pointer_declarator" | "array_declarator"
        ) {
            decl = decl.child_by_field_name("declarator")?;
        }
        (decl.kind() == "identifier" && !decl.is_missing()).then(|| state.node_text(decl))
    }

    /// Visit a `type_definition` node (typedef).
    fn visit_type_definition(state: &mut ExtractionState, node: TsNode<'_>) {
        // Check for typedef struct/union/enum { ... } Name;
        for spec_kind in ["struct_specifier", "union_specifier", "enum_specifier"] {
            if let Some(spec) = find_direct_child_by_kind(node, spec_kind) {
                Self::visit_typedef_aggregate(state, node, spec);
                return;
            }
        }

        // Check for function pointer typedef: typedef int (*name)(args);
        if find_descendant_by_kind(node, "function_declarator").is_some() {
            Self::visit_typedef_function_pointer(state, node);
            return;
        }

        // Simple typedef: typedef old_type new_name;
        Self::visit_simple_typedef(state, node);
    }

    /// Extract a typedef for a struct, union, or enum.
    fn visit_typedef_aggregate(
        state: &mut ExtractionState,
        typedef_node: TsNode<'_>,
        spec: TsNode<'_>,
    ) {
        let typedef_name = Self::find_typedef_name(state, typedef_node)
            .unwrap_or_else(|| "<anonymous>".to_string());

        let start_line = typedef_node.start_position().row as u32;
        let end_line = typedef_node.end_position().row as u32;
        let start_column = typedef_node.start_position().column as u32;
        let end_column = typedef_node.end_position().column as u32;
        let text = state.node_text(typedef_node);
        let docstring = Self::extract_docstring(state, typedef_node);

        let typedef_qualified = format!("{}::{}", state.qualified_prefix(), typedef_name);
        let typedef_id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Typedef,
            &typedef_name,
            typedef_node,
        );
        let typedef_graph_node = Node {
            id: typedef_id.clone(),
            kind: NodeKind::Typedef,
            name: typedef_name.clone(),
            qualified_name: typedef_qualified,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            docstring: docstring.clone(),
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
        state.nodes.push(typedef_graph_node);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: typedef_id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        if find_direct_child_by_kind(spec, Self::aggregate_shape(spec).1).is_some() {
            let name = find_direct_child_by_kind(spec, "type_identifier")
                .map_or_else(|| typedef_name.clone(), |n| state.node_text(n).to_string());

            Self::create_aggregate_node(state, &name, spec, docstring);
        }
    }

    /// Extract a function pointer typedef.
    fn visit_typedef_function_pointer(state: &mut ExtractionState, node: TsNode<'_>) {
        // For `typedef int (*compare_fn)(const void *, const void *);`
        // The name is inside the parenthesized_declarator within the function_declarator
        let name = Self::extract_function_pointer_typedef_name(state, node).unwrap_or_else(|| {
            // Fallback: try the standard typedef name extraction
            Self::find_typedef_name(state, node).unwrap_or_else(|| "<anonymous>".to_string())
        });

        let text = state.node_text(node);
        let docstring = Self::extract_docstring(state, node);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Typedef,
            &name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Typedef,
            name,
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            docstring,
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

    /// Extract the name from a function pointer typedef.
    fn extract_function_pointer_typedef_name(
        state: &ExtractionState,
        node: TsNode<'_>,
    ) -> Option<String> {
        // In `typedef int (*name)(args)`, the name is inside
        // function_declarator -> parenthesized_declarator -> pointer_declarator -> identifier
        // or function_declarator -> parenthesized_declarator -> identifier
        if let Some(func_decl) = find_descendant_by_kind(node, "function_declarator")
            && let Some(paren_decl) =
                find_direct_child_by_kind(func_decl, "parenthesized_declarator")
        {
            if let Some(ident) = find_descendant_by_kind(paren_decl, "identifier") {
                return Some(state.node_text(ident).to_string());
            }
            if let Some(ident) = find_descendant_by_kind(paren_decl, "type_identifier") {
                return Some(state.node_text(ident).to_string());
            }
        }
        None
    }

    /// Extract a simple typedef (e.g., `typedef unsigned long ulong;`).
    fn visit_simple_typedef(state: &mut ExtractionState, node: TsNode<'_>) {
        let name =
            Self::find_typedef_name(state, node).unwrap_or_else(|| "<anonymous>".to_string());

        let text = state.node_text(node);
        let docstring = Self::extract_docstring(state, node);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Typedef,
            &name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Typedef,
            name,
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            docstring,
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

    /// Find the typedef name, which is usually the last `type_identifier` child of the
    /// `type_definition` node.
    fn find_typedef_name(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        // The typedef name is typically the last type_identifier direct child
        let mut last_type_id = None;
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "type_identifier" {
                    last_type_id = Some(state.node_text(child).to_string());
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        last_type_id
    }

    /// Node kind and body child kind of a `struct`/`union`/`enum` specifier.
    fn aggregate_shape(spec: TsNode<'_>) -> (NodeKind, &'static str) {
        match spec.kind() {
            "struct_specifier" => (NodeKind::Struct, "field_declaration_list"),
            "union_specifier" => (NodeKind::Union, "field_declaration_list"),
            _ => (NodeKind::Enum, "enumerator_list"),
        }
    }

    /// Visit a standalone struct, union, or enum specifier
    /// (e.g., `struct Point { int x; int y; };`).
    fn visit_standalone_aggregate(state: &mut ExtractionState, node: TsNode<'_>) {
        // Only handle if it has a body
        if find_direct_child_by_kind(node, Self::aggregate_shape(node).1).is_none() {
            return;
        }
        let name = find_direct_child_by_kind(node, "type_identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        // Skip anonymous aggregates that are not inside a typedef
        if name == "<anonymous>" {
            return;
        }

        let docstring = Self::extract_docstring(state, node);
        Self::create_aggregate_node(state, &name, node, docstring);
    }

    /// Create a Struct/Union node with field children, or an Enum node with
    /// `EnumVariant` children.
    fn create_aggregate_node(
        state: &mut ExtractionState,
        name: &str,
        spec_node: TsNode<'_>,
        docstring: Option<String>,
    ) {
        let (kind, body_kind) = Self::aggregate_shape(spec_node);
        let start_line = spec_node.start_position().row as u32;
        let end_line = spec_node.end_position().row as u32;
        let start_column = spec_node.start_position().column as u32;
        let end_column = spec_node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(&state.file_path, state.source, &kind, name, spec_node);
        let signature = find_direct_child_by_kind(spec_node, body_kind).map(|body| {
            state
                .text_before(spec_node, body.start_byte())
                .trim()
                .to_string()
        });

        let graph_node = Node {
            id: id.clone(),
            kind: kind.clone(),
            name: name.to_string(),
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature,
            docstring,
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
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }

        state.node_stack.push((name.to_string(), id.clone()));
        if kind == NodeKind::Enum {
            Self::extract_enum_variants(state, spec_node);
        } else {
            Self::extract_struct_fields(state, spec_node);
        }
        state.node_stack.pop();
    }

    /// Extract a preprocessor #define (`PreprocessorDef`) or a single enumerator
    /// (`EnumVariant`), named by its `identifier` child.
    fn visit_identifier_leaf(state: &mut ExtractionState, node: TsNode<'_>, kind: NodeKind) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let text = state.node_text(node);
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
            signature: Some(text.trim().to_string()),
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

    /// Extract a preprocessor #include.
    fn visit_preproc_include(state: &mut ExtractionState, node: TsNode<'_>) {
        // The include path is in a string_literal or system_lib_string child
        let path = find_direct_child_by_kind(node, "string_literal")
            .or_else(|| find_direct_child_by_kind(node, "system_lib_string"))
            .map_or_else(
                || "<unknown>".to_string(),
                |n| {
                    let text = state.node_text(n);
                    // Strip quotes/angle brackets
                    text.trim_matches(|c| c == '"' || c == '<' || c == '>')
                        .to_string()
                },
            );

        let text = state.node_text(node);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), path);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Include,
            &path,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Include,
            name: path,
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature: Some(text.trim().to_string()),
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

    /// Extract fields from a struct or union specifier.
    fn extract_struct_fields(state: &mut ExtractionState, spec_node: TsNode<'_>) {
        if let Some(field_list) = find_direct_child_by_kind(spec_node, "field_declaration_list") {
            let mut cursor = field_list.walk();
            if cursor.goto_first_child() {
                loop {
                    let child = cursor.node();
                    if child.kind() == "field_declaration" {
                        Self::extract_single_field(state, child);
                    }
                    if !cursor.goto_next_sibling() {
                        break;
                    }
                }
            }
        }
    }

    /// Extract a single field from a `field_declaration` node.
    fn extract_single_field(state: &mut ExtractionState, node: TsNode<'_>) {
        // In C, the field name is a field_identifier child of the field_declaration
        // or inside a field_declarator child.
        let name = find_descendant_by_kind(node, "field_identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let text = state.node_text(node);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Field,
            &name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Field,
            name,
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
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

    /// Extract enum variants from an `enum_specifier` node.
    fn extract_enum_variants(state: &mut ExtractionState, enum_spec: TsNode<'_>) {
        if let Some(enumerator_list) = find_direct_child_by_kind(enum_spec, "enumerator_list") {
            let mut cursor = enumerator_list.walk();
            if cursor.goto_first_child() {
                loop {
                    let child = cursor.node();
                    if child.kind() == "enumerator" {
                        Self::visit_identifier_leaf(state, child, NodeKind::EnumVariant);
                    }
                    if !cursor.goto_next_sibling() {
                        break;
                    }
                }
            }
        }
    }

    /// Recursively find `call_expression` nodes and create unresolved Calls references.
    fn extract_call_sites(state: &mut ExtractionState, node: TsNode<'_>, fn_node_id: &str) {
        extract_call_expression_sites(
            state.source,
            &state.file_path,
            &mut state.unresolved_refs,
            node,
            fn_node_id,
        );
    }

    /// Extract docstrings from preceding comment nodes.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        docstring_from_preceding_comments(state.source, node, clean_c_comment)
    }

    /// Check if a declaration has a specific storage class specifier (e.g., "static").
    fn has_storage_class(state: &ExtractionState, node: TsNode<'_>, class: &str) -> bool {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "storage_class_specifier" {
                    let text = state.node_text(child);
                    if text == class {
                        return true;
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        false
    }
}

/// Expand only conditional containers. A preprocessor expression is not a
/// runtime call, and bodies are owned by the definitions that contain them.
pub(crate) fn visit_conditional_items<'tree>(
    item: TsNode<'tree>,
    mut visit: impl FnMut(TsNode<'tree>),
) {
    if !is_conditional(item) && !item.is_error() {
        visit(item);
        return;
    }
    let mut cursor = item.walk();
    loop {
        let node = cursor.node();
        if is_conditional(node) {
            if cursor.goto_first_child() {
                continue;
            }
        } else if node.is_error() {
            if node
                .child(0)
                .is_some_and(|token| matches!(token.kind(), "#if" | "#ifdef" | "#ifndef"))
            {
                // Alternative function headers can share a body after #endif.
                // Recover direct definitions only, never a detached header.
                let mut children = node.walk();
                for definition in node.named_children(&mut children).filter(has_function_body) {
                    visit(definition);
                }
            }
        } else if node.is_named() {
            visit(node);
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return;
            }
        }
    }
}

fn has_function_body(node: &TsNode<'_>) -> bool {
    node.kind() == "function_definition"
        && node
            .child_by_field_name("declarator")
            .is_some_and(|d| !d.has_error())
        && node.child_by_field_name("body").is_some_and(|body| {
            body.kind() == "compound_statement"
                && body
                    .child(0)
                    .is_some_and(|t| t.kind() == "{" && !t.is_missing())
                && body
                    .child(body.child_count().saturating_sub(1))
                    .is_some_and(|t| t.kind() == "}" && !t.is_missing())
        })
}

pub(crate) fn is_conditional(node: TsNode<'_>) -> bool {
    matches!(
        node.kind(),
        "preproc_if" | "preproc_ifdef" | "preproc_elif" | "preproc_elifdef" | "preproc_else"
    )
}

/// Direct callback evidence requires a unique free function in the same
/// namespace. Inspect declaration headers even outside changed regions, but
/// never scan other function bodies to build this lookup.
#[derive(Default)]
pub(crate) struct CallbackDefinitions<'s> {
    scopes: HashMap<String, HashMap<&'s str, bool>>,
}

impl<'s> CallbackDefinitions<'s> {
    pub(crate) fn collect(tree: &Tree, source: &'s [u8], file_path: &str) -> Self {
        let mut callbacks = Self::default();
        callbacks.collect_scope(tree.root_node(), source, file_path);
        callbacks
    }

    fn collect_scope(&mut self, scope: TsNode<'_>, source: &'s [u8], prefix: &str) {
        let mut cursor = scope.walk();
        for child in scope.named_children(&mut cursor) {
            visit_conditional_items(child, |item| {
                if item.kind() == "namespace_definition"
                    && let Some(body) = item.child_by_field_name("body")
                {
                    let name = item
                        .child_by_field_name("name")
                        .and_then(|name| name.utf8_text(source).ok())
                        .unwrap_or("<anonymous>");
                    self.collect_scope(body, source, &format!("{prefix}::{name}"));
                } else if item.kind() == "function_definition"
                    && let Some(decl) = item.child_by_field_name("declarator")
                    && let Some(name) = free_function_name(decl)
                    && let Ok(name) = name.utf8_text(source)
                {
                    self.scopes
                        .entry(prefix.to_owned())
                        .or_default()
                        .entry(name)
                        .and_modify(|unique| *unique = false)
                        .or_insert(true);
                }
            });
        }
    }

    pub(crate) fn record_values(
        &self,
        function: TsNode<'_>,
        owner: &str,
        prefix: &str,
        file_path: &str,
        source: &[u8],
        refs: &mut Vec<UnresolvedRef>,
    ) {
        let Some(functions) = self.scopes.get(prefix) else {
            return;
        };
        let mut shadowed = HashSet::new();
        let mut values = Vec::new();
        let mut cursor = function.walk();
        'walk: loop {
            let node = cursor.node();
            if node.kind() == "identifier"
                && let Ok(name) = node.utf8_text(source)
                && functions.get(name) == Some(&true)
            {
                if is_callback_value(node) {
                    values.push((name, node.start_position()));
                } else if shadows_function(node) {
                    shadowed.insert(name);
                }
            }
            // Do not attribute a nested scope's reads or a preprocessor
            // condition to the outer function.
            let nested = node != function
                && matches!(
                    node.kind(),
                    "lambda_expression"
                        | "function_definition"
                        | "class_specifier"
                        | "struct_specifier"
                );
            let directive = cursor.field_name() == Some("condition")
                && node.parent().is_some_and(is_conditional);
            if !nested && !directive && cursor.goto_first_child() {
                continue;
            }
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    break 'walk;
                }
            }
        }
        for (name, position) in values {
            if !shadowed.contains(name) {
                refs.push(UnresolvedRef {
                    from_node_id: owner.to_owned(),
                    reference_name: name.to_owned(),
                    reference_kind: EdgeKind::ValueUse,
                    line: position.row as u32,
                    column: position.column as u32,
                    file_path: file_path.to_owned(),
                    unmodeled_import: None,
                    argument_count: None,
                });
            }
        }
    }
}

fn is_callback_value(node: TsNode<'_>) -> bool {
    let value = node
        .parent()
        .filter(|parent| {
            parent.kind() == "pointer_expression"
                && parent
                    .child_by_field_name("operator")
                    .is_some_and(|op| op.kind() == "&")
        })
        .unwrap_or(node);
    let Some(parent) = value.parent() else {
        return false;
    };
    match parent.kind() {
        "argument_list" => parent
            .parent()
            .is_some_and(|call| call.kind() == "call_expression"),
        "assignment_expression" => {
            parent.child_by_field_name("right") == Some(value)
                && parent
                    .child_by_field_name("operator")
                    .is_some_and(|op| op.kind() == "=")
        }
        _ => false,
    }
}

fn free_function_name(mut decl: TsNode<'_>) -> Option<TsNode<'_>> {
    while matches!(decl.kind(), "pointer_declarator" | "reference_declarator") {
        decl = decl.child_by_field_name("declarator")?;
    }
    decl.child_by_field_name("declarator").filter(|name| {
        decl.kind() == "function_declarator" && name.kind() == "identifier" && !name.is_missing()
    })
}

fn shadows_function(mut node: TsNode<'_>) -> bool {
    while let Some(parent) = node.parent() {
        match parent.kind() {
            "parameter_declaration"
            | "optional_parameter_declaration"
            | "declaration"
            | "for_range_loop" => return true,
            "init_declarator" if parent.child_by_field_name("declarator") != Some(node) => {
                return false;
            }
            "pointer_declarator"
            | "reference_declarator"
            | "parenthesized_declarator"
            | "function_declarator"
            | "init_declarator"
            | "array_declarator"
            | "structured_binding_declarator" => node = parent,
            _ => return false,
        }
    }
    false
}

impl crate::LanguageExtractor for CExtractor {
    fn extensions(&self) -> &[&str] {
        &["c", "h"]
    }

    fn language_name(&self) -> &'static str {
        "C"
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        crate::parsed_extraction::ParsedExtractionArtifactV1::from_parsed(CExtractor::extract_tree(
            file_path, source, tree, scope,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        incremental::ParseChangedRange,
        parsed_extraction::{ParsedExtractionDisposition, ParsedExtractionScope},
    };

    #[test]
    fn parsed_extraction_limits_c_to_changed_top_level_declaration() {
        let source = "int untouched(void) { return 1; }\n\nint edited(void) { return 2; }\n";
        let tree =
            crate::ts_provider::parse_extractor_source("c", "C", source).expect("parse C source");
        let root = tree.root_node();
        let mut cursor = root.walk();
        let edited = root
            .children(&mut cursor)
            .find(|node| {
                node.kind() == "function_definition"
                    && source[node.start_byte()..node.end_byte()].contains("edited")
            })
            .expect("edited top-level C declaration");
        let range = ParseChangedRange {
            start_byte: edited.start_byte().saturating_add(1),
            end_byte: edited.end_byte().saturating_sub(1),
            start_position: edited.start_position().into(),
            end_position: edited.end_position().into(),
        };

        let extracted = crate::LanguageExtractor::extract_parsed_artifact_prepared(
            &CExtractor,
            "sample.c",
            source,
            source,
            &tree,
            ParsedExtractionScope::ChangedRegions(&[range]),
        );

        assert_eq!(
            extracted.disposition,
            ParsedExtractionDisposition::ChangedRegions
        );
        assert_eq!(extracted.metrics.visited_top_level_nodes, 1);
        assert_eq!(
            extracted.metrics.visited_bytes,
            edited.end_byte() - edited.start_byte()
        );
        let functions = extracted
            .artifact
            .result
            .nodes
            .iter()
            .filter(|node| node.kind == NodeKind::Function)
            .map(|node| node.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(functions, vec!["edited"]);
    }
}
