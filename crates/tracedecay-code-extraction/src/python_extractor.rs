use std::collections::{HashMap, HashSet};
/// Tree-sitter based Python source code extractor.
///
/// Parses Python source files and emits nodes and edges for the code graph.
use std::time::Instant;

use tree_sitter::{Node as TsNode, Tree};

use crate::common::local_node_id;
use crate::complexity::{PYTHON_COMPLEXITY, count_complexity};
use crate::extraction_artifact::{
    ExtractedImportEvidenceV1, ExtractionArtifactV1, ImportBindingV1, ImportNamespaceV1,
};
use crate::traversal::find_direct_child_by_kind;
use crate::types::{
    ComplexityAnalysisV1, Edge, EdgeKind, ExtractionResult, Node, NodeKind, UnresolvedRef,
    Visibility,
};

/// Extracts code graph nodes and edges from Python source files using tree-sitter.
pub struct PythonExtractor;

/// A function binds its locals for the whole body, but a definition is
/// available as a value only after its defaults and decorators execute.
/// Class suites bind in statement order and are not closure scopes.
#[derive(Default)]
struct Scope {
    locals: HashSet<String>,
    definitions: HashMap<String, String>,
    class: Option<ClassScope>,
}

struct ClassScope {
    path: String,
    members: HashSet<String>,
    imported_base: Option<String>,
}

/// Internal state used during AST traversal.
///
/// Borrows the caller's source for the lifetime of the walk: copying the
/// whole file here made every `extract_parsed` pass, including incremental
/// walks of one tiny item, pay a full-file memcpy before visiting a node.
struct ExtractionState<'s> {
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    unresolved_refs: Vec<UnresolvedRef>,
    imports: Vec<ExtractedImportEvidenceV1>,
    errors: Vec<String>,
    /// Stack of (name, `node_id`) for building qualified names and parent edges.
    node_stack: Vec<(String, String)>,
    file_path: String,
    source: &'s [u8],
    timestamp: u64,
    scopes: Vec<Scope>,
    module_imports: HashSet<String>,
    local_calls: Vec<UnresolvedRef>,
}

impl<'s> ExtractionState<'s> {
    fn new(file_path: &str, source: &'s str) -> Self {
        let timestamp = crate::common::unix_timestamp_secs();
        Self {
            nodes: Vec::new(),
            edges: Vec::new(),
            unresolved_refs: Vec::new(),
            imports: Vec::new(),
            errors: Vec::new(),
            node_stack: Vec::new(),
            file_path: file_path.to_string(),
            source: source.as_bytes(),
            timestamp,
            scopes: Vec::new(),
            module_imports: HashSet::new(),
            local_calls: Vec::new(),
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

    fn in_class(&self) -> bool {
        self.scopes
            .last()
            .is_some_and(|scope| scope.class.is_some())
    }

    fn relative_name(&self, name: &str) -> String {
        self.node_stack
            .iter()
            .skip(1)
            .map(|(part, _)| part.as_str())
            .chain(std::iter::once(name))
            .collect::<Vec<_>>()
            .join("::")
    }

    fn bind_definition(&mut self, name: &str) {
        let qualified = self.relative_name(name);
        if let Some(scope) = self.scopes.last_mut() {
            scope.locals.insert(name.to_owned());
            scope.definitions.insert(name.to_owned(), qualified);
        }
    }

    fn binding(&self, name: &str) -> Option<&Scope> {
        self.scopes
            .iter()
            .rev()
            .enumerate()
            .find_map(|(depth, scope)| {
                ((depth == 0 || scope.class.is_none()) && scope.locals.contains(name))
                    .then_some(scope)
            })
    }

    /// Returns the current parent node ID, or None if at file root level.
    fn parent_node_id(&self) -> Option<&str> {
        self.node_stack.last().map(|(_, id)| id.as_str())
    }

    /// Gets the text of a tree-sitter node, borrowed from the source.
    ///
    /// The `'s` lifetime is tied to the source, not `&self`, so callers can
    /// keep the text across mutations of the state. Signature helpers slice
    /// a small prefix from it and own only that prefix.
    fn node_text(&self, node: TsNode<'_>) -> &'s str {
        node.utf8_text(self.source).unwrap_or("<invalid utf8>")
    }
}

impl PythonExtractor {
    fn extract_tree(
        file_path: &str,
        source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        let start = Instant::now();
        let mut state = ExtractionState::new(file_path, source);

        let file_node = crate::common::file_node(file_path, source, tree, state.timestamp);
        let file_node_id = file_node.id.clone();
        state.nodes.push(file_node);
        state
            .node_stack
            .push((file_path.to_string(), file_node_id.clone()));

        let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |child| {
            Self::visit_node(&mut state, child);
            let first_import = state.imports.len();
            Self::collect_import_evidence(&mut state, child);
            if child.kind() == "import_from_statement" {
                for row in &state.imports[first_import..] {
                    if let Some(local) = &row.local_name {
                        state.module_imports.insert(local.clone());
                    }
                }
            } else if !state.module_imports.is_empty() {
                let mut rebound = HashSet::new();
                Self::local_binding_names(&state, child, &mut rebound);
                for name in rebound {
                    state.module_imports.remove(&name);
                }
            }
            Self::visit_module_scope_calls(&mut state, &file_node_id, child);
        });

        state.node_stack.pop();

        // Retain dynamic calls for diagnostics, but never let a local parameter
        // or reassigned name bind to an unrelated declaration or import.
        if !state.local_calls.is_empty() {
            let names = state
                .nodes
                .iter()
                .filter(|node| matches!(node.kind, NodeKind::Function | NodeKind::Class))
                .map(|node| node.name.as_str())
                .chain(
                    state
                        .imports
                        .iter()
                        .filter_map(|row| row.local_name.as_deref()),
                )
                .collect::<HashSet<_>>();
            state.unresolved_refs.extend(
                state
                    .local_calls
                    .drain(..)
                    .filter(|reference| !names.contains(reference.reference_name.as_str())),
            );
        }
        let imports = std::mem::take(&mut state.imports);
        crate::parsed_extraction::ParsedExtractionArtifactV1::complete(
            ExtractionArtifactV1::with_imports(Self::build_result(state, start), imports),
            scope,
            metrics,
        )
    }

    /// Record the binding evidence of every import statement in `node`,
    /// including imports nested in functions, classes, and `if`/`try`
    /// blocks: each binds its names for the calls that follow it.
    fn collect_import_evidence(state: &mut ExtractionState<'_>, node: TsNode<'_>) {
        match node.kind() {
            "import_statement" => Self::import_statement_evidence(state, node),
            "import_from_statement" => Self::import_from_evidence(state, node),
            _ => {
                let mut cursor = node.walk();
                for child in node.named_children(&mut cursor) {
                    Self::collect_import_evidence(state, child);
                }
            }
        }
    }

    /// `import a.b` binds the dotted path `a.b`; `import a.b as c` binds `c`.
    fn import_statement_evidence(state: &mut ExtractionState<'_>, node: TsNode<'_>) {
        let mut cursor = node.walk();
        for child in node.children_by_field_name("name", &mut cursor) {
            let (module, local) = match child.kind() {
                "dotted_name" => {
                    let module = state.node_text(child);
                    (module, module)
                }
                "aliased_import" => {
                    let (Some(name), Some(alias)) = (
                        child.child_by_field_name("name"),
                        child.child_by_field_name("alias"),
                    ) else {
                        continue;
                    };
                    (state.node_text(name), state.node_text(alias))
                }
                _ => continue,
            };
            Self::push_import(state, module, ImportBindingV1::Namespace { local }, child);
        }
    }

    /// `from m import a, b as c` binds `a` and `c`; `from m import *` is a glob.
    fn import_from_evidence(state: &mut ExtractionState<'_>, node: TsNode<'_>) {
        let Some(module) = node.child_by_field_name("module_name") else {
            return;
        };
        let module = state.node_text(module);
        if find_direct_child_by_kind(node, "wildcard_import").is_some() {
            Self::push_import(state, module, ImportBindingV1::Glob, node);
            return;
        }
        let mut cursor = node.walk();
        for child in node.children_by_field_name("name", &mut cursor) {
            let (imported, local) = match child.kind() {
                "dotted_name" => {
                    let name = state.node_text(child);
                    (name, name)
                }
                "aliased_import" => {
                    let (Some(name), Some(alias)) = (
                        child.child_by_field_name("name"),
                        child.child_by_field_name("alias"),
                    ) else {
                        continue;
                    };
                    (state.node_text(name), state.node_text(alias))
                }
                _ => continue,
            };
            Self::push_import(
                state,
                module,
                ImportBindingV1::Named { imported, local },
                child,
            );
        }
    }

    fn push_import(
        state: &mut ExtractionState<'_>,
        module: &str,
        binding: ImportBindingV1<'_>,
        evidence: TsNode<'_>,
    ) {
        match ExtractedImportEvidenceV1::private_binding(
            &state.file_path,
            "python",
            module,
            binding,
            ImportNamespaceV1::Value,
            evidence,
        ) {
            Ok(row) => state.imports.push(row),
            Err(error) => state.errors.push(error),
        }
    }

    /// Visit a single AST node, dispatching on its type.
    fn visit_node(state: &mut ExtractionState<'_>, node: TsNode<'_>) {
        match node.kind() {
            "function_definition" => {
                let is_async = Self::has_async_keyword(node);
                Self::visit_function(state, node, is_async);
            }
            "class_definition" => Self::visit_class(state, node),
            "decorated_definition" => Self::visit_decorated_definition(state, node),
            "import_statement" => Self::visit_import(state, node),
            "import_from_statement" => Self::visit_import_from(state, node),
            "expression_statement" if state.scopes.is_empty() => {
                // Check for module-level assignments that look like constants.
                let mut cursor = node.walk();
                if cursor.goto_first_child() {
                    loop {
                        let child = cursor.node();
                        if child.kind() == "assignment" {
                            Self::visit_assignment(state, child);
                        }
                        if !cursor.goto_next_sibling() {
                            break;
                        }
                    }
                }
            }
            _ => {}
        }
    }

    /// Give a module-scope statement's calls (`if __name__ == "__main__":
    /// main()`, `register(handler)`) a `<module>` owner. Definitions,
    /// imports, and `UPPER_CASE` constants own their calls.
    fn visit_module_scope_calls(
        state: &mut ExtractionState<'_>,
        file_node_id: &str,
        statement: TsNode<'_>,
    ) {
        match statement.kind() {
            "function_definition"
            | "class_definition"
            | "decorated_definition"
            | "import_statement"
            | "import_from_statement"
            | "future_import_statement"
            | "comment" => return,
            "expression_statement" if Self::declares_constant(state, statement) => return,
            _ => {}
        }
        let (owner, contains) = crate::common::module_scope_init_block(
            &state.file_path,
            state.source,
            file_node_id,
            statement,
            state.timestamp,
        );
        let before = state.unresolved_refs.len();
        Self::extract_call_sites(state, statement, &owner.id);
        if state.unresolved_refs.len() > before {
            state.nodes.push(owner);
            state.edges.push(contains);
        }
    }

    /// Whether a module-level statement assigns an `UPPER_CASE` constant,
    /// which [`Self::visit_assignment`] emits as a symbol.
    fn declares_constant(state: &ExtractionState<'_>, statement: TsNode<'_>) -> bool {
        let mut cursor = statement.walk();
        statement.named_children(&mut cursor).any(|child| {
            child.kind() == "assignment"
                && child
                    .child_by_field_name("left")
                    .is_some_and(|left| Self::is_upper_snake_case(state.node_text(left)))
        })
    }

    /// Only definitions in a class suite are methods, including decorated methods.
    fn visit_function(state: &mut ExtractionState<'_>, node: TsNode<'_>, is_async: bool) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let in_class = state.in_class();
        let kind = if in_class {
            NodeKind::Method
        } else {
            NodeKind::Function
        };
        let visibility = if !in_class && !state.scopes.is_empty() {
            Visibility::Private
        } else {
            Self::python_visibility(&name)
        };
        let signature = Some(Self::extract_function_signature(state, node));
        let docstring = Self::extract_docstring(state, node);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(&state.file_path, state.source, &kind, &name, node);
        let metrics = count_complexity(node, &PYTHON_COMPLEXITY, state.source);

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
            is_async,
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

        Self::extract_callable(state, node, &id, Some(name), false);
    }

    /// Extract a class definition.
    fn visit_class(state: &mut ExtractionState<'_>, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "identifier").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let visibility = Self::python_visibility(&name);
        let docstring = Self::extract_docstring(state, node);
        let signature = Some(Self::extract_class_signature(state, node));
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Class,
            &name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Class,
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

        Self::extract_base_classes(state, node, &id);
        // `class Rows(Base, metaclass=registry())` calls when it is defined.
        if let Some(arguments) = node.child_by_field_name("superclasses") {
            Self::extract_call_sites(state, arguments, &id);
        }

        let path = state.relative_name(&name);
        state.node_stack.push((name.clone(), id.clone()));
        if let Some(body) = node.child_by_field_name("body") {
            let mut members = HashSet::new();
            Self::local_binding_names(state, body, &mut members);
            let imported_base = Self::imported_base(state, node);
            state.scopes.push(Scope {
                class: Some(ClassScope {
                    path,
                    members,
                    imported_base,
                }),
                ..Scope::default()
            });
            let mut cursor = body.walk();
            for statement in body.named_children(&mut cursor) {
                match statement.kind() {
                    "function_definition"
                    | "class_definition"
                    | "decorated_definition"
                    | "import_statement"
                    | "import_from_statement" => Self::visit_node(state, statement),
                    _ => Self::extract_call_sites(state, statement, &id),
                }
            }
            state.scopes.pop();
        }
        state.node_stack.pop();
        state.bind_definition(&name);
    }

    // A single named base imported from another module can be looked up by
    // the module resolver. Do not choose a base in a multiple-inheritance MRO.
    fn imported_base(state: &ExtractionState<'_>, class: TsNode<'_>) -> Option<String> {
        let bases = class.child_by_field_name("superclasses")?;
        let base = bases.named_child(0)?;
        if bases.named_child_count() != 1
            || base.kind() != "identifier"
            || state.node_stack.len() != 2
        {
            return None;
        }
        let name = state.node_text(base);
        state.module_imports.contains(name).then(|| name.to_owned())
    }

    /// Extract a decorated definition (decorator + function or class).
    fn visit_decorated_definition(state: &mut ExtractionState<'_>, node: TsNode<'_>) {
        let inner_def = find_direct_child_by_kind(node, "function_definition")
            .or_else(|| find_direct_child_by_kind(node, "class_definition"));

        // Check if the inner def is an async function (could be wrapped in decorated_definition)
        let is_async = Self::has_async_keyword(node);

        // Determine the inner definition's node ID ahead of time so we can
        // create Annotates edges from decorators to it. It must be minted from
        // the same node the inner visit uses, or the edge target dangles.
        let inner_id = inner_def.map(|inner| {
            let name = find_direct_child_by_kind(inner, "identifier").map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            );
            let kind = match inner.kind() {
                "class_definition" => NodeKind::Class,
                _ => {
                    if state.in_class() {
                        NodeKind::Method
                    } else {
                        NodeKind::Function
                    }
                }
            };
            local_node_id(&state.file_path, state.source, &kind, &name, inner)
        });

        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "decorator" {
                    let text = state.node_text(child);
                    let raw = text.trim_start_matches('@');
                    let name = raw.split('(').next().unwrap_or(raw).trim().to_string();
                    let start_line = child.start_position().row as u32;
                    let end_line = child.end_position().row as u32;
                    let start_column = child.start_position().column as u32;
                    let end_column = child.end_position().column as u32;
                    let qualified_name = format!("{}::@{}", state.qualified_prefix(), name);
                    let dec_id = local_node_id(
                        &state.file_path,
                        state.source,
                        &NodeKind::Decorator,
                        &name,
                        child,
                    );

                    let graph_node = Node {
                        id: dec_id.clone(),
                        kind: NodeKind::Decorator,
                        name: name.clone(),
                        qualified_name,
                        file_path: state.file_path.clone(),
                        start_line,
                        attrs_start_line: start_line,
                        end_line,
                        start_column,
                        end_column,
                        signature: Some(text.to_string()),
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

                    if let Some(target_id) = inner_id.clone() {
                        // `@app.route("/")` is called to wrap the definition.
                        Self::extract_call_sites(state, child, &target_id);
                        // Applying a decorator passes the definition as a value.
                        // Decorator nodes themselves aren't published symbols.
                        // Preserve the executable site without inventing a call
                        // to the decorated function.
                        if let Some(parent) = state.parent_node_id() {
                            let (site, contains) = crate::common::module_scope_init_block(
                                &state.file_path,
                                state.source,
                                parent,
                                child,
                                state.timestamp,
                            );
                            state.edges.push(contains);
                            state.edges.push(Edge {
                                source: site.id.clone(),
                                target: target_id.clone(),
                                kind: EdgeKind::ValueUse,
                                line: Some(start_line),
                            });
                            state.nodes.push(site);
                        }
                        state.edges.push(Edge {
                            source: dec_id,
                            target: target_id,
                            kind: EdgeKind::Annotates,
                            line: Some(start_line),
                        });
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }

        if let Some(inner) = inner_def {
            match inner.kind() {
                "function_definition" => Self::visit_function(state, inner, is_async),
                "class_definition" => Self::visit_class(state, inner),
                _ => {}
            }
        }
    }

    /// Extract an import statement (e.g., `import os`).
    fn visit_import(state: &mut ExtractionState<'_>, node: TsNode<'_>) {
        // import_statement children include dotted_name nodes.
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "dotted_name" || child.kind() == "aliased_import" {
                    let import_name = if child.kind() == "aliased_import" {
                        // aliased_import has a dotted_name child
                        find_direct_child_by_kind(child, "dotted_name")
                            .map_or_else(|| state.node_text(child), |n| state.node_text(n))
                    } else {
                        state.node_text(child)
                    };
                    Self::create_use_node(state, import_name, node);
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Extract a from-import statement (e.g., `from os.path import join, exists`).
    fn visit_import_from(state: &mut ExtractionState<'_>, node: TsNode<'_>) {
        let module_name = find_direct_child_by_kind(node, "dotted_name")
            .or_else(|| find_direct_child_by_kind(node, "relative_import"))
            .map_or_default(|n| state.node_text(n))
            .to_string();

        // Find the imported names in the import list or a single name.
        // Look for import_prefix children that represent the imported symbols.
        let mut found_names = false;

        // Check for wildcard import: from X import *
        if find_direct_child_by_kind(node, "wildcard_import").is_some() {
            let full_name = format!("{module_name}.*");
            Self::create_use_node(state, &full_name, node);
            return;
        }

        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "aliased_import" {
                    // aliased_import has a dotted_name child for the original name
                    let import_name = find_direct_child_by_kind(child, "dotted_name").map_or_else(
                        || state.node_text(child).to_string(),
                        |n| state.node_text(n).to_string(),
                    );
                    let full_name = if module_name.is_empty() {
                        import_name
                    } else {
                        format!("{module_name}.{import_name}")
                    };
                    Self::create_use_node(state, &full_name, node);
                    found_names = true;
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }

        // If we didn't find aliased imports, look for the import list pattern
        // where names appear as direct identifiers or dotted_names after "import"
        if !found_names {
            Self::extract_from_import_names(state, node, &module_name);
        }
    }

    /// Extract individual import names from a from-import statement.
    fn extract_from_import_names(
        state: &mut ExtractionState<'_>,
        node: TsNode<'_>,
        module_name: &str,
    ) {
        // In tree-sitter-python, `from X import a, b` has children:
        // "from", dotted_name, "import", dotted_name, ",", dotted_name
        let mut cursor = node.walk();
        let mut past_import_keyword = false;
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "import" {
                    past_import_keyword = true;
                } else if past_import_keyword {
                    match child.kind() {
                        "dotted_name" => {
                            let import_name = state.node_text(child).to_string();
                            let full_name = if module_name.is_empty() {
                                import_name
                            } else {
                                format!("{module_name}.{import_name}")
                            };
                            Self::create_use_node(state, &full_name, node);
                        }
                        "aliased_import" => {
                            let import_name = find_direct_child_by_kind(child, "dotted_name")
                                .map_or_else(
                                    || state.node_text(child).to_string(),
                                    |n| state.node_text(n).to_string(),
                                );
                            let full_name = if module_name.is_empty() {
                                import_name
                            } else {
                                format!("{module_name}.{import_name}")
                            };
                            Self::create_use_node(state, &full_name, node);
                        }
                        _ => {}
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Create a Use node for an import.
    fn create_use_node(state: &mut ExtractionState<'_>, name: &str, node: TsNode<'_>) {
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(&state.file_path, state.source, &NodeKind::Use, name, node);

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Use,
            name: name.to_string(),
            qualified_name,
            file_path: state.file_path.clone(),
            start_line,
            attrs_start_line: start_line,
            end_line,
            start_column,
            end_column,
            signature: Some(state.node_text(node).trim().to_string()),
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
            reference_name: name.to_string(),
            reference_kind: EdgeKind::Uses,
            line: start_line,
            column: start_column,
            file_path: state.file_path.clone(),
            unmodeled_import: None,
            argument_count: None,
        });
    }

    /// Visit an assignment at module level and check if it's a constant (`UPPER_CASE`).
    fn visit_assignment(state: &mut ExtractionState<'_>, node: TsNode<'_>) {
        let left = node.child_by_field_name("left");
        if let Some(left_node) = left {
            let name = state.node_text(left_node);
            if Self::is_upper_snake_case(name) {
                let start_line = node.start_position().row as u32;
                let end_line = node.end_position().row as u32;
                let start_column = node.start_position().column as u32;
                let end_column = node.end_position().column as u32;
                let text = state.node_text(node);
                let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
                let id =
                    local_node_id(&state.file_path, state.source, &NodeKind::Const, name, node);

                let graph_node = Node {
                    id: id.clone(),
                    kind: NodeKind::Const,
                    name: name.to_string(),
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
                        target: id.clone(),
                        kind: EdgeKind::Contains,
                        line: Some(start_line),
                    });
                }
                Self::extract_call_sites(state, node, &id);
            }
        }
    }

    // Helper extraction methods

    /// Extract base classes from a class definition's `argument_list`.
    fn extract_base_classes(state: &mut ExtractionState<'_>, node: TsNode<'_>, class_id: &str) {
        if let Some(arg_list) = find_direct_child_by_kind(node, "argument_list") {
            let mut cursor = arg_list.walk();
            if cursor.goto_first_child() {
                loop {
                    let child = cursor.node();
                    match child.kind() {
                        "identifier" => {
                            let base_name = state.node_text(child).to_string();
                            let line = child.start_position().row as u32;
                            let column = child.start_position().column as u32;
                            state.unresolved_refs.push(UnresolvedRef {
                                from_node_id: class_id.to_string(),
                                reference_name: base_name,
                                reference_kind: EdgeKind::Extends,
                                line,
                                column,
                                file_path: state.file_path.clone(),
                                unmodeled_import: None,
                                argument_count: None,
                            });
                        }
                        "attribute" => {
                            // e.g., module.ClassName
                            let base_name = state.node_text(child).to_string();
                            let line = child.start_position().row as u32;
                            let column = child.start_position().column as u32;
                            state.unresolved_refs.push(UnresolvedRef {
                                from_node_id: class_id.to_string(),
                                reference_name: base_name,
                                reference_kind: EdgeKind::Extends,
                                line,
                                column,
                                file_path: state.file_path.clone(),
                                unmodeled_import: None,
                                argument_count: None,
                            });
                        }
                        _ => {}
                    }
                    if !cursor.goto_next_sibling() {
                        break;
                    }
                }
            }
        }
    }

    /// Extract the function signature (def name(params) or async def name(params)).
    fn extract_function_signature(state: &ExtractionState<'_>, node: TsNode<'_>) -> String {
        // Use the block child's start byte to find where the body begins,
        // so we don't truncate at `:` inside type annotations. Fall back to
        // the `body` field for suite shapes that are not a `block` kind, so
        // the whole huge item is never copied while a body child exists.
        let body =
            find_direct_child_by_kind(node, "block").or_else(|| node.child_by_field_name("body"));
        if let Some(block) = body {
            let text = state.node_text(node);
            let block_offset = block.start_byte() - node.start_byte();
            let before_block = &text[..block_offset];
            // Strip the trailing `:` and whitespace before the block.
            before_block.trim().trim_end_matches(':').trim().to_string()
        } else {
            // Body-less definition: the whole (small) text is the signature.
            state.node_text(node).trim().to_string()
        }
    }

    /// Extract the class signature (class Name or class Name(Base)).
    fn extract_class_signature(state: &ExtractionState<'_>, node: TsNode<'_>) -> String {
        let body =
            find_direct_child_by_kind(node, "block").or_else(|| node.child_by_field_name("body"));
        if let Some(block) = body {
            let text = state.node_text(node);
            let block_offset = block.start_byte() - node.start_byte();
            let before_block = &text[..block_offset];
            before_block.trim().trim_end_matches(':').trim().to_string()
        } else {
            state.node_text(node).trim().to_string()
        }
    }

    /// Extract docstrings from the first statement in a function/class body.
    /// Python convention: first `expression_statement` containing a string literal.
    fn extract_docstring(state: &ExtractionState<'_>, node: TsNode<'_>) -> Option<String> {
        let body = find_direct_child_by_kind(node, "block")?;
        let mut cursor = body.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "expression_statement" {
                    if let Some(string_node) = find_direct_child_by_kind(child, "string") {
                        let text = state.node_text(string_node);
                        return Some(Self::strip_docstring_quotes(text));
                    }
                    // If the first expression_statement isn't a string, stop looking.
                    return None;
                }
                // Skip comment nodes at the top of the block.
                if child.kind() != "comment" {
                    return None;
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        None
    }

    /// Strip triple-quote markers from a docstring.
    fn strip_docstring_quotes(text: &str) -> String {
        let trimmed = text.trim();
        // Handle triple double quotes
        if trimmed.starts_with("\"\"\"") && trimmed.ends_with("\"\"\"") && trimmed.len() >= 6 {
            return trimmed[3..trimmed.len() - 3].trim().to_string();
        }
        // Handle triple single quotes
        if trimmed.starts_with("'''") && trimmed.ends_with("'''") && trimmed.len() >= 6 {
            return trimmed[3..trimmed.len() - 3].trim().to_string();
        }
        // Handle single quotes
        if (trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\''))
        {
            return trimmed[1..trimmed.len() - 1].trim().to_string();
        }
        trimmed.to_string()
    }

    /// Check if a `function_definition` (possibly inside `decorated_definition`) has async keyword.
    fn has_async_keyword(node: TsNode<'_>) -> bool {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "async" {
                    return true;
                }
                // Also check inside function_definition for `async` keyword
                if child.kind() == "function_definition" {
                    return Self::has_async_keyword(child);
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        false
    }

    fn extract_call_sites(state: &mut ExtractionState<'_>, node: TsNode<'_>, fn_node_id: &str) {
        Self::extract_scoped_calls(state, node, fn_node_id, false);
    }

    fn binding_names(state: &ExtractionState<'_>, node: TsNode<'_>, names: &mut HashSet<String>) {
        match node.kind() {
            "identifier" => {
                names.insert(state.node_text(node).to_owned());
            }
            "default_parameter" | "typed_default_parameter" => {
                if let Some(name) = node.child_by_field_name("name") {
                    Self::binding_names(state, name, names);
                }
            }
            "parameters"
            | "lambda_parameters"
            | "typed_parameter"
            | "tuple_pattern"
            | "list_pattern"
            | "pattern_list"
            | "list_splat_pattern"
            | "dictionary_splat_pattern" => {
                let mut cursor = node.walk();
                for child in node.named_children(&mut cursor) {
                    if child.kind() != "type" {
                        Self::binding_names(state, child, names);
                    }
                }
            }
            _ => {}
        }
    }

    fn local_binding_names(
        state: &ExtractionState<'_>,
        node: TsNode<'_>,
        names: &mut HashSet<String>,
    ) {
        match node.kind() {
            "function_definition" | "class_definition" => {
                if let Some(name) = node.child_by_field_name("name") {
                    Self::binding_names(state, name, names);
                }
                return;
            }
            "lambda" => return,
            "assignment" | "augmented_assignment" | "for_statement" => {
                if let Some(target) = node.child_by_field_name("left") {
                    Self::binding_names(state, target, names);
                }
            }
            "named_expression" => {
                if let Some(target) = node.child_by_field_name("name") {
                    Self::binding_names(state, target, names);
                }
            }
            _ => {}
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            Self::local_binding_names(state, child, names);
        }
    }

    fn extract_callable(
        state: &mut ExtractionState<'_>,
        node: TsNode<'_>,
        owner: &str,
        name: Option<String>,
        instance_body: bool,
    ) {
        let body = node.child_by_field_name("body");
        // Defaults and annotations use the enclosing bindings.
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            if Some(child) != body {
                Self::extract_scoped_calls(state, child, owner, instance_body);
            }
        }
        let Some(body) = body else { return };
        let mut scope = Scope::default();
        Self::local_binding_names(state, body, &mut scope.locals);
        let mut method = false;
        if let Some(parameters) = node.child_by_field_name("parameters") {
            method = state.in_class()
                && name.is_some()
                && node
                    .parent()
                    .and_then(|block| block.parent())
                    .is_some_and(|parent| parent.kind() == "class_definition")
                && !scope.locals.contains("self")
                && parameters
                    .named_child(0)
                    .is_some_and(|first| state.node_text(first) == "self");
            Self::binding_names(state, parameters, &mut scope.locals);
        }
        if let Some(name) = &name {
            state.bind_definition(name);
            state.node_stack.push((name.clone(), owner.to_owned()));
        }
        state.scopes.push(scope);
        Self::extract_scoped_calls(state, body, owner, method);
        state.scopes.pop();
        if name.is_some() {
            state.node_stack.pop();
        }
    }

    fn extract_scoped_calls(
        state: &mut ExtractionState<'_>,
        node: TsNode<'_>,
        owner: &str,
        instance_body: bool,
    ) {
        match node.kind() {
            "function_definition" | "class_definition" | "decorated_definition" => {
                Self::visit_node(state, node);
                return;
            }
            "lambda" => {
                Self::extract_callable(state, node, owner, None, instance_body);
                return;
            }
            _ => {}
        }
        if node.kind() == "call"
            && let Some(callee) = node.child_by_field_name("function")
        {
            let direct = Self::instance_member(state, callee, instance_body);
            let raw = state.node_text(callee);
            let head = raw.split('.').next().unwrap_or(raw);
            let binding = state.binding(head);
            let local = binding.and_then(|scope| scope.definitions.get(raw));
            if direct.is_some()
                || local.is_some()
                || binding.is_none()
                || !state
                    .imports
                    .iter()
                    .any(|row| row.local_name.as_deref() == Some(head))
            {
                let dynamic = callee.kind() == "identifier" && binding.is_some() && local.is_none();
                let (name, site) = direct
                    .unwrap_or_else(|| (local.cloned().unwrap_or_else(|| raw.to_owned()), callee));
                let calls = if dynamic {
                    &mut state.local_calls
                } else {
                    &mut state.unresolved_refs
                };
                calls.push(UnresolvedRef {
                    from_node_id: owner.to_owned(),
                    reference_name: name,
                    reference_kind: EdgeKind::Calls,
                    line: site.start_position().row as u32,
                    column: site.start_position().column as u32,
                    file_path: state.file_path.clone(),
                    unmodeled_import: None,
                    argument_count: None,
                });
            }
        }
        Self::record_value_use(state, node, owner, instance_body);
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            Self::extract_scoped_calls(state, child, owner, instance_body);
        }
        // Assignment evaluates the RHS before replacing any binding, including
        // for a chain like `clear = pop = update = _fail`.
        let target = match node.kind() {
            "assignment" | "augmented_assignment" => node.child_by_field_name("left"),
            "named_expression" => node.child_by_field_name("name"),
            "delete_statement" => node.named_child(0),
            _ => None,
        };
        if let Some(target) = target
            && !state.scopes.is_empty()
        {
            let mut names = HashSet::new();
            Self::binding_names(state, target, &mut names);
            if let Some(scope) = state.scopes.last_mut() {
                for name in names {
                    scope.definitions.remove(&name);
                    scope.locals.insert(name);
                }
            }
        }
    }

    // A direct receiver has a class-scoped lookup key. Keep the actual token
    // for citations, and leave arbitrary chains like self.child.run unbound.
    fn instance_member<'a>(
        state: &ExtractionState<'_>,
        value: TsNode<'a>,
        instance_body: bool,
    ) -> Option<(String, TsNode<'a>)> {
        if !instance_body
            || value.kind() != "attribute"
            || value.has_error()
            || state.node_text(value.child_by_field_name("object")?) != "self"
        {
            return None;
        }
        let token = value.child_by_field_name("attribute")?;
        let member = state.node_text(token);
        let class = state.scopes.iter().rev().nth(1)?.class.as_ref()?;
        if !class.members.contains(member)
            && let Some(base) = &class.imported_base
        {
            return Some((format!("{base}.{member}"), token));
        }
        Some((format!("{}::{member}", class.path), token))
    }

    fn record_value_use(
        state: &mut ExtractionState<'_>,
        value: TsNode<'_>,
        owner: &str,
        instance_body: bool,
    ) {
        if !matches!(value.kind(), "identifier" | "attribute") || value.has_error() {
            return;
        }
        let Some(parent) = value.parent() else { return };
        let used_as_value = match parent.kind() {
            "argument_list"
            | "list"
            | "tuple"
            | "set"
            | "return_statement"
            | "parenthesized_expression"
            | "decorator" => true,
            "conditional_expression" => parent.named_child(1) != Some(value),
            "assignment" => parent.child_by_field_name("right") == Some(value),
            "keyword_argument" | "pair" | "default_parameter" | "typed_default_parameter" => {
                parent.child_by_field_name("value") == Some(value)
            }
            "lambda" => parent.child_by_field_name("body") == Some(value),
            _ => false,
        };
        if !used_as_value {
            return;
        }
        let name = state.node_text(value);
        let head = name.split('.').next().unwrap_or(name);
        let receiver = Self::instance_member(state, value, instance_body);
        let reference_name = if let Some((qualified, _)) = receiver {
            qualified
        } else if let Some(scope) = state.binding(head) {
            let Some(local) = scope.definitions.get(name) else {
                return;
            };
            local.clone()
        } else {
            name.to_owned()
        };
        let token = if value.kind() == "attribute" {
            let Some(attribute) = value.child_by_field_name("attribute") else {
                return;
            };
            attribute
        } else {
            value
        };
        let position = token.start_position();
        state.unresolved_refs.push(UnresolvedRef {
            from_node_id: owner.to_owned(),
            reference_name,
            reference_kind: EdgeKind::ValueUse,
            line: position.row as u32,
            column: position.column as u32,
            file_path: state.file_path.clone(),
            unmodeled_import: None,
            argument_count: None,
        });
    }

    /// Determine Python visibility:
    /// - `__dunder__` (starts and ends with __) → Pub
    /// - `__mangled` (starts with __ but doesn't end with __) → Private
    /// - `_private` (starts with _) → Private
    /// - everything else → Pub
    fn python_visibility(name: &str) -> Visibility {
        if name.starts_with("__") && name.ends_with("__") && name.len() > 4 {
            Visibility::Pub // dunder methods
        } else if name.starts_with('_') {
            Visibility::Private // name mangling or convention private
        } else {
            Visibility::Pub
        }
    }

    /// Check if a name is `UPPER_SNAKE_CASE` (module-level constant convention).
    fn is_upper_snake_case(name: &str) -> bool {
        if name.is_empty() {
            return false;
        }
        // Must contain at least one uppercase letter
        let has_upper = name.chars().any(|c| c.is_ascii_uppercase());
        // All chars must be uppercase letters, digits, or underscores
        let all_valid = name
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
        // Must not start with a digit
        let starts_ok = !name.starts_with(|c: char| c.is_ascii_digit());
        has_upper && all_valid && starts_ok
    }

    /// Build the final `ExtractionResult` from the accumulated state.
    fn build_result(state: ExtractionState<'_>, start: Instant) -> ExtractionResult {
        ExtractionResult {
            nodes: state.nodes,
            edges: state.edges,
            unresolved_refs: state.unresolved_refs,
            errors: state.errors,
            duration_ms: start.elapsed().as_millis() as u64,
        }
    }
}

impl crate::LanguageExtractor for PythonExtractor {
    fn extensions(&self) -> &[&str] {
        &["py"]
    }

    fn language_name(&self) -> &'static str {
        "Python"
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        PythonExtractor::extract_tree(file_path, source, tree, scope)
    }
}
