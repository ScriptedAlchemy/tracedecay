/// Tree-sitter based C++ source code extractor.
///
/// Parses C++ source files and emits nodes and edges for the code graph.
/// Handles `.cpp`, `.cc`, `.cxx`, `.hpp`, `.hxx`, `.hh` files.
use std::time::Instant;

use tree_sitter::{Node as TsNode, Tree};

use crate::c_extractor::{CallbackDefinitions, is_conditional, visit_conditional_items};
use crate::common::local_node_id;
use crate::traversal::{find_descendant_by_kind, find_direct_child_by_kind};
use crate::types::{
    ComplexityAnalysisV1, Edge, EdgeKind, Node, NodeKind, UnresolvedRef, Visibility,
};

mod functions;
mod metadata;
mod types;

/// Extracts code graph nodes and edges from C++ source files using tree-sitter.
pub struct CppExtractor;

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
    callbacks: CallbackDefinitions<'s>,
    timestamp: u64,
    /// Current access specifier visibility inside a class/struct body.
    access_specifier: Visibility,
    /// Tracks class nesting depth (for inner classes).
    class_depth: usize,
}

impl<'s> ExtractionState<'s> {
    fn new(file_path: &str, source: &'s str, tree: &Tree) -> Self {
        let timestamp = crate::common::unix_timestamp_secs();
        Self {
            nodes: Vec::new(),
            edges: Vec::new(),
            unresolved_refs: Vec::new(),
            errors: Vec::new(),
            node_stack: Vec::new(),
            file_path: file_path.to_string(),
            source: source.as_bytes(),
            callbacks: CallbackDefinitions::collect(tree, source.as_bytes(), file_path),
            timestamp,
            access_specifier: Visibility::Private,
            class_depth: 0,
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

    /// Borrowed text of a tree-sitter node, sliced straight from the source.
    /// Use for signature extraction on nodes with bodies so the (possibly
    /// huge) body is never materialized into an owned `String`.
    fn node_str(&self, node: TsNode<'_>) -> &'s str {
        node.utf8_text(self.source).unwrap_or("<invalid utf8>")
    }

    /// Source slice from `node.start_byte()` up to `end_byte`.
    ///
    /// Callers pass a body child's start so the (possibly huge) body is
    /// never even borrowed as a `&str`, let alone copied.
    fn text_before(&self, node: TsNode<'_>, end_byte: usize) -> &'s str {
        let start = node.start_byte();
        let end = end_byte.min(self.source.len()).max(start);
        std::str::from_utf8(&self.source[start..end]).unwrap_or("<invalid utf8>")
    }

    /// Header text up to a known body child, trimmed.
    fn signature_before_child(&self, node: TsNode<'_>, body: TsNode<'_>) -> String {
        self.text_before(node, body.start_byte()).trim().to_string()
    }

    /// Function/type header: slice to the body child when present, otherwise
    /// own the (small) declaration without a trailing `;`.
    fn signature_up_to_body(&self, node: TsNode<'_>) -> String {
        let end = node
            .child_by_field_name("body")
            .or_else(|| find_direct_child_by_kind(node, "compound_statement"))
            .or_else(|| find_direct_child_by_kind(node, "try_statement"))
            .or_else(|| find_direct_child_by_kind(node, "field_declaration_list"))
            .or_else(|| find_direct_child_by_kind(node, "declaration_list"))
            .or_else(|| find_direct_child_by_kind(node, "enumerator_list"))
            .map_or_else(|| node.end_byte(), |body| body.start_byte());
        self.text_before(node, end)
            .trim()
            .trim_end_matches(';')
            .trim()
            .to_string()
    }
}

impl CppExtractor {
    fn extract_tree(
        file_path: &str,
        source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtraction {
        let start = Instant::now();
        let mut state = ExtractionState::new(file_path, source, tree);

        let file_node = crate::common::file_node(file_path, source, tree, state.timestamp);
        let file_node_id = file_node.id.clone();
        state.nodes.push(file_node);
        state.node_stack.push((file_path.to_string(), file_node_id));

        let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |child| {
            visit_conditional_items(child, |item| {
                Self::visit_node(&mut state, item);
                if item.kind() == "declaration" {
                    Self::visit_dispatch_table(&mut state, item);
                }
            });
        });

        state.node_stack.pop();

        crate::parsed_extraction::ParsedExtraction::complete(
            Self::build_result(state, start),
            scope,
            metrics,
        )
    }

    // A file-scope array can register callbacks in nested aggregate rows.
    // Only direct identifiers and address-of operands are value reads. Never
    // descend into calls, lambda bodies, field expressions or comments.
    fn visit_dispatch_table(state: &mut ExtractionState, declaration: TsNode<'_>) {
        let Some(init) = find_direct_child_by_kind(declaration, "init_declarator") else {
            return;
        };
        if !init
            .child_by_field_name("declarator")
            .is_some_and(|d| d.kind() == "array_declarator")
        {
            return;
        }
        let Some(list) = init
            .child_by_field_name("value")
            .filter(|n| n.kind() == "initializer_list" && !n.has_error())
        else {
            return;
        };
        let Some(file) = state.parent_node_id().map(str::to_owned) else {
            return;
        };
        let mut pending = vec![list];
        let mut owner = None;
        while let Some(row) = pending.pop() {
            let mut cursor = row.walk();
            for entry in row.named_children(&mut cursor) {
                let token = match entry.kind() {
                    "initializer_list" => {
                        pending.push(entry);
                        continue;
                    }
                    "identifier" => entry,
                    "pointer_expression"
                        if entry
                            .child_by_field_name("operator")
                            .is_some_and(|op| op.kind() == "&") =>
                    {
                        let Some(id) = entry
                            .child_by_field_name("argument")
                            .filter(|id| id.kind() == "identifier")
                        else {
                            continue;
                        };
                        id
                    }
                    _ => continue,
                };
                let (block, _) = owner.get_or_insert_with(|| {
                    crate::common::module_scope_init_block(
                        &state.file_path,
                        state.source,
                        &file,
                        declaration,
                        state.timestamp,
                    )
                });
                state.unresolved_refs.push(UnresolvedRef {
                    from_node_id: block.id.clone(),
                    reference_name: state.node_str(token).to_owned(),
                    reference_kind: EdgeKind::ValueUse,
                    line: token.start_position().row as u32,
                    column: token.start_position().column as u32,
                    file_path: state.file_path.clone(),
                    unmodeled_import: None,
                    argument_count: None,
                });
            }
        }
        if let Some((block, contains)) = owner {
            state.nodes.push(block);
            state.edges.push(contains);
        }
    }

    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                visit_conditional_items(child, |item| Self::visit_node(state, item));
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
            "class_specifier" => Self::visit_class_specifier(state, node),
            "struct_specifier" => Self::visit_struct_specifier(state, node),
            "union_specifier" => Self::visit_standalone_union(state, node),
            "enum_specifier" => Self::visit_standalone_enum(state, node),
            "namespace_definition" => Self::visit_namespace(state, node),
            "template_declaration" => Self::visit_template(state, node),
            "using_declaration" => Self::visit_using_declaration(state, node),
            "preproc_def" => Self::visit_identifier_leaf(state, node, NodeKind::PreprocessorDef),
            "preproc_include" => Self::visit_preproc_include(state, node),
            "access_specifier" => Self::visit_access_specifier(state, node),
            // Comments are picked up as docstrings by the definitions they precede.
            _ => {}
        }
    }

    fn visit_class_specifier(state: &mut ExtractionState, node: TsNode<'_>) {
        if find_direct_child_by_kind(node, "field_declaration_list").is_none() {
            return;
        }
        let name = find_direct_child_by_kind(node, "type_identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_str(n).to_string(),
        );

        if name == "<anonymous>" {
            return;
        }

        let docstring = Self::extract_docstring(state, node);
        Self::create_record_node(
            state,
            &name,
            node,
            docstring,
            NodeKind::Class,
            Visibility::Private,
        );
    }

    fn visit_struct_specifier(state: &mut ExtractionState, node: TsNode<'_>) {
        if find_direct_child_by_kind(node, "field_declaration_list").is_none() {
            return;
        }
        let name = find_direct_child_by_kind(node, "type_identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_str(n).to_string(),
        );

        if name == "<anonymous>" {
            return;
        }

        let docstring = Self::extract_docstring(state, node);
        Self::create_record_node(
            state,
            &name,
            node,
            docstring,
            NodeKind::Struct,
            Visibility::Pub,
        );
    }

    /// C++ classes default members to private access, structs to public;
    /// the record bodies are otherwise handled identically.
    fn create_record_node(
        state: &mut ExtractionState,
        name: &str,
        node: TsNode<'_>,
        docstring: Option<String>,
        kind: NodeKind,
        default_access: Visibility,
    ) {
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(&state.file_path, state.source, &kind, name, node);
        let signature = find_direct_child_by_kind(node, "field_declaration_list")
            .map(|body| state.signature_before_child(node, body));

        let graph_node = Node {
            id: id.clone(),
            kind,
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

        Self::extract_annotations(state, node, &id);
        Self::extract_base_classes(state, node, &id);

        if let Some(body) = find_direct_child_by_kind(node, "field_declaration_list") {
            Self::visit_record_members(state, body, name.to_owned(), id, default_access);
        }
    }

    fn visit_record_members(
        state: &mut ExtractionState,
        body: TsNode<'_>,
        name: String,
        id: String,
        default_access: Visibility,
    ) {
        let old_access = std::mem::replace(&mut state.access_specifier, default_access);
        state.class_depth += 1;
        state.node_stack.push((name, id));
        Self::visit_class_body(state, body);
        state.node_stack.pop();
        state.class_depth -= 1;
        state.access_specifier = old_access;
    }

    fn visit_class_body(state: &mut ExtractionState, body: TsNode<'_>) {
        let entry_access = state.access_specifier.clone();
        let mut cursor = body.walk();
        for child in body.named_children(&mut cursor) {
            match child.kind() {
                "field_declaration" => Self::visit_field_declaration(state, child),
                _ if is_conditional(child) => {
                    // Access labels are local to an alternative. An #else
                    // starts with the access in force before the matching #if.
                    let previous = state.access_specifier.clone();
                    if matches!(
                        child.kind(),
                        "preproc_else" | "preproc_elif" | "preproc_elifdef"
                    ) {
                        state.access_specifier = entry_access.clone();
                    }
                    Self::visit_class_body(state, child);
                    state.access_specifier = previous;
                }
                _ => Self::visit_node(state, child),
            }
        }
    }

    fn visit_field_declaration(state: &mut ExtractionState, node: TsNode<'_>) {
        // Check if this is actually a method declaration (has a function_declarator)
        if find_descendant_by_kind(node, "function_declarator").is_some() {
            Self::visit_class_method_declaration(state, node);
            return;
        }

        let name = find_descendant_by_kind(node, "field_identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_str(n).to_string(),
        );

        if name == "<anonymous>" {
            return;
        }

        let text = state.node_str(node);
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
            visibility: state.access_specifier.clone(),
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

    fn visit_access_specifier(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_str(node).trim().trim_end_matches(':').trim();
        state.access_specifier = match text {
            "public" => Visibility::Pub,
            "private" => Visibility::Private,
            "protected" => Visibility::PubSuper,
            _ => state.access_specifier.clone(),
        };
    }

    fn visit_namespace(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node.child_by_field_name("name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_str(n).to_string(),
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
            &NodeKind::Namespace,
            &name,
            node,
        );
        let signature = find_direct_child_by_kind(node, "declaration_list")
            .map(|body| state.signature_before_child(node, body));

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Namespace,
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

        state.node_stack.push((name, id));
        if let Some(body) = find_direct_child_by_kind(node, "declaration_list") {
            Self::visit_children(state, body);
        }
        state.node_stack.pop();
    }

    fn visit_template(state: &mut ExtractionState, node: TsNode<'_>) {
        let inner_name = Self::extract_template_inner_name(state, node);
        let name = inner_name.unwrap_or("<anonymous>").to_string();

        let docstring = Self::extract_docstring(state, node);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Template,
            &name,
            node,
        );
        let record = find_direct_child_by_kind(node, "class_specifier")
            .or_else(|| find_direct_child_by_kind(node, "struct_specifier"));
        let inner_body = find_direct_child_by_kind(node, "function_definition")
            .and_then(|func| {
                func.child_by_field_name("body")
                    .or_else(|| find_direct_child_by_kind(func, "compound_statement"))
            })
            .or_else(|| {
                record.and_then(|spec| find_direct_child_by_kind(spec, "field_declaration_list"))
            });
        let signature = Some(inner_body.map_or_else(
            || state.signature_up_to_body(node),
            |body| state.signature_before_child(node, body),
        ));

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Template,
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

        if let Some(body) = inner_body {
            if let Some(spec) = record {
                // The template already represents the record. Attach members to
                // that declaration so each method owns its calls exactly once.
                let access = if spec.kind() == "class_specifier" {
                    Visibility::Private
                } else {
                    Visibility::Pub
                };
                Self::visit_record_members(state, body, name, id, access);
            } else {
                Self::extract_call_sites(state, body, &id);
            }
        }
    }

    fn extract_template_inner_name<'a>(
        state: &'a ExtractionState,
        node: TsNode<'_>,
    ) -> Option<&'a str> {
        if let Some(func_def) = find_direct_child_by_kind(node, "function_definition") {
            return Self::extract_function_name(state, func_def);
        }
        if let Some(spec) = find_direct_child_by_kind(node, "class_specifier")
            .or_else(|| find_direct_child_by_kind(node, "struct_specifier"))
        {
            let name = spec.child_by_field_name("name")?;
            return Some(state.node_str(name));
        }
        if let Some(decl) = find_direct_child_by_kind(node, "declaration") {
            return Self::extract_function_name(state, decl);
        }
        None
    }
}
impl crate::LanguageExtractor for CppExtractor {
    fn extensions(&self) -> &[&str] {
        &["cpp", "cc", "cxx", "hpp", "hxx", "hh"]
    }

    fn language_name(&self) -> &'static str {
        "C++"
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
            CppExtractor::extract_tree(file_path, source, tree, scope),
        )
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
    fn parsed_extraction_limits_cpp_to_changed_top_level_declaration() {
        let source = "int untouched() { return 1; }\n\nint edited() { return 2; }\n";
        let tree = crate::ts_provider::parse_extractor_source("cpp", "C++", source)
            .expect("parse C++ source");
        let root = tree.root_node();
        let mut cursor = root.walk();
        let edited = root
            .children(&mut cursor)
            .find(|node| {
                node.kind() == "function_definition"
                    && source[node.start_byte()..node.end_byte()].contains("edited")
            })
            .expect("edited top-level C++ declaration");
        let range = ParseChangedRange {
            start_byte: edited.start_byte().saturating_add(1),
            end_byte: edited.end_byte().saturating_sub(1),
            start_position: edited.start_position().into(),
            end_position: edited.end_position().into(),
        };

        let extracted = crate::LanguageExtractor::extract_parsed_artifact_prepared(
            &CppExtractor,
            "sample.cpp",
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
