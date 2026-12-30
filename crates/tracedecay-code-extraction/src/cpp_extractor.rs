/// Tree-sitter based C++ source code extractor.
///
/// Parses C++ source files and emits nodes and edges for the code graph.
/// Handles `.cpp`, `.cc`, `.cxx`, `.hpp`, `.hxx`, `.hh` files.
use tree_sitter::{Node as TsNode, Tree};

use crate::traversal::{find_descendant_by_kind, find_direct_child_by_kind};
use crate::types::{Node, NodeKind, Visibility};

mod functions;
mod metadata;
mod types;

/// Extracts code graph nodes and edges from C++ source files using tree-sitter.
pub struct CppExtractor;

type ExtractionState<'s> = crate::common::ExtractionState<'s, CppState>;

/// What the cpp walk tracks beyond the shared state.
#[derive(Default)]
struct CppState {
    /// Current access specifier visibility inside a class/struct body.
    access_specifier: Visibility,
}

impl<'s> ExtractionState<'s> {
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

/// Expand only conditional containers. A preprocessor expression is not a
/// runtime call, and bodies are owned by the definitions that contain them.
fn visit_conditional_items<'tree>(item: TsNode<'tree>, mut visit: impl FnMut(TsNode<'tree>)) {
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

fn is_conditional(node: TsNode<'_>) -> bool {
    matches!(
        node.kind(),
        "preproc_if" | "preproc_ifdef" | "preproc_elif" | "preproc_elifdef" | "preproc_else"
    )
}

impl CppExtractor {
    fn visit_children(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            visit_conditional_items(child, |item| Self::visit_node(state, item));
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
            |n| state.node_text(n).to_string(),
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
            |n| state.node_text(n).to_string(),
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
        let signature = find_direct_child_by_kind(node, "field_declaration_list")
            .map(|body| state.signature_before_child(node, body));

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(kind, name, node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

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
        let old_access = std::mem::replace(&mut state.language.access_specifier, default_access);
        state.class_depth += 1;
        state.node_stack.push((name, id));
        Self::visit_class_body(state, body);
        state.node_stack.pop();
        state.class_depth -= 1;
        state.language.access_specifier = old_access;
    }

    fn visit_class_body(state: &mut ExtractionState, body: TsNode<'_>) {
        let entry_access = state.language.access_specifier.clone();
        let mut cursor = body.walk();
        for child in body.named_children(&mut cursor) {
            match child.kind() {
                "field_declaration" => Self::visit_field_declaration(state, child),
                _ if is_conditional(child) => {
                    // Access labels are local to an alternative. An #else
                    // starts with the access in force before the matching #if.
                    let previous = state.language.access_specifier.clone();
                    if matches!(
                        child.kind(),
                        "preproc_else" | "preproc_elif" | "preproc_elifdef"
                    ) {
                        state.language.access_specifier = entry_access.clone();
                    }
                    Self::visit_class_body(state, child);
                    state.language.access_specifier = previous;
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
            |n| state.node_text(n).to_string(),
        );

        if name == "<anonymous>" {
            return;
        }

        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().trim_end_matches(';').trim().to_string()),
            visibility: state.language.access_specifier.clone(),
            ..state.declaration(NodeKind::Field, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn visit_access_specifier(state: &mut ExtractionState, node: TsNode<'_>) {
        let text = state.node_text(node).trim().trim_end_matches(':').trim();
        state.language.access_specifier = match text {
            "public" => Visibility::Pub,
            "private" => Visibility::Private,
            "protected" => Visibility::PubSuper,
            _ => state.language.access_specifier.clone(),
        };
    }

    fn visit_namespace(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = node.child_by_field_name("name").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let docstring = Self::extract_docstring(state, node);
        let signature = find_direct_child_by_kind(node, "declaration_list")
            .map(|body| state.signature_before_child(node, body));

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Namespace, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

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
            signature,
            docstring,
            ..state.declaration(NodeKind::Template, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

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
                state.extract_call_expression_sites(body, &id);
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
            return Some(state.node_text(name));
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
            crate::common::extract_root_children(file_path, source, tree, scope, |state, child| {
                visit_conditional_items(child, |item| Self::visit_node(state, item));
            }),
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
