/// Tree-sitter based TypeScript/JavaScript source code extractor.
///
/// Parses TypeScript (.ts, .tsx) and JavaScript (.js, .jsx) source files and
/// emits nodes and edges for the code graph.
use std::collections::HashSet;
use std::time::Instant;

use tree_sitter::{Node as TsNode, Tree};

use crate::common::{declaration_start, local_node_id};
use crate::complexity::{TYPESCRIPT_COMPLEXITY, count_complexity};
use crate::extraction_artifact::{
    ExtractedImportEvidenceV1, ExtractedTypeScriptTypeRowV1, ExtractionArtifactV1,
};
use crate::traversal::{ShadowedCallNames, find_direct_child_by_kind, record_binding_pattern};
use crate::types::{
    ComplexityAnalysisV1, Edge, EdgeKind, ExtractionResult, Node, NodeKind, UnresolvedRef,
    Visibility,
};

mod imports;
mod module_references;
mod receiver_types;
mod string_literals;
mod test_calls;

pub use module_references::TypeScriptModuleReferenceKind;
pub use test_calls::is_test_framework_call_signature;

/// Extracts code graph nodes and edges from TypeScript/JavaScript source files
/// using tree-sitter.
pub struct TypeScriptExtractor;

/// Internal state used during AST traversal.
///
/// Borrows the caller's source for the lifetime of the walk: copying the
/// whole file here made every `extract_parsed` pass, including incremental
/// walks of one tiny item, pay a full-file memcpy before visiting a node.
struct ExtractionState<'s> {
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    unresolved_refs: Vec<UnresolvedRef>,
    // These calls already have a lexical binding. Keep them apart until
    // name-based shadow checks have filtered the other references.
    bound_calls: Vec<UnresolvedRef>,
    // Resolve after visiting the file so a declaration below its use works.
    value_uses: Vec<ValueUse<'s>>,
    errors: Vec<String>,
    imports: Vec<ExtractedImportEvidenceV1>,
    typescript_types: Vec<ExtractedTypeScriptTypeRowV1>,
    // Every owner in the file asks about the same tree. A lookup per owner
    // walked the module scope again for each top-level declaration.
    receivers: receiver_types::ReceiverLookup<'s>,
    /// Stack of (name, `node_id`) for building qualified names and parent edges.
    node_stack: Vec<(String, String)>,
    file_path: String,
    source: &'s [u8],
    timestamp: u64,
    /// Whether the current declaration is inside an `export_statement`.
    in_export: bool,
    /// Whether the caller reads call sites as well as declarations.
    calls: bool,
}

struct ValueUse<'s> {
    owner: String,
    name: &'s str,
    line: u32,
    column: u32,
}

impl<'s> ExtractionState<'s> {
    fn new(file_path: &str, source: &'s str, tree: &'s Tree) -> Self {
        let timestamp = crate::common::unix_timestamp_secs();
        Self {
            nodes: Vec::new(),
            edges: Vec::new(),
            unresolved_refs: Vec::new(),
            bound_calls: Vec::new(),
            value_uses: Vec::new(),
            errors: Vec::new(),
            imports: Vec::new(),
            typescript_types: Vec::new(),
            receivers: receiver_types::ReceiverLookup::new(tree.root_node()),
            node_stack: Vec::new(),
            file_path: file_path.to_string(),
            source: source.as_bytes(),
            timestamp,
            in_export: false,
            calls: true,
        }
    }

    /// Only admit known module bindings. A callback value is evidence of
    /// use, but cannot establish that the receiver ever invoked it.
    fn resolve_value_uses(&mut self, file_id: &str) {
        if self.value_uses.is_empty() {
            return;
        }
        let top_level = self
            .edges
            .iter()
            .filter(|edge| edge.kind == EdgeKind::Contains && edge.source == file_id)
            .map(|edge| edge.target.as_str())
            .collect::<HashSet<_>>();
        let mut names = self
            .nodes
            .iter()
            .filter(|node| {
                matches!(node.kind, NodeKind::Function | NodeKind::ArrowFunction)
                    && top_level.contains(node.id.as_str())
            })
            .map(|node| node.name.as_str())
            .collect::<HashSet<_>>();
        names.extend(
            self.imports
                .iter()
                .filter(|binding| {
                    !binding.is_public
                        && binding.namespace == crate::extraction_artifact::ImportNamespaceV1::Value
                })
                .filter_map(|binding| binding.local_name.as_deref()),
        );
        for site in self.value_uses.drain(..) {
            if names.contains(site.name) {
                self.unresolved_refs.push(UnresolvedRef {
                    from_node_id: site.owner,
                    reference_name: site.name.to_owned(),
                    reference_kind: EdgeKind::Uses,
                    line: site.line,
                    column: site.column,
                    file_path: self.file_path.clone(),
                    unmodeled_import: None,
                    argument_count: None,
                });
            }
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

    /// Gets the text of a tree-sitter node, borrowed from the source.
    ///
    /// The `'s` lifetime is tied to the source, not `&self`, so callers can
    /// keep the text across mutations of the state. Signature helpers slice
    /// a small prefix from it and own only that prefix.
    fn node_text(&self, node: TsNode<'_>) -> &'s str {
        node.utf8_text(self.source).unwrap_or("<invalid utf8>")
    }
}

impl TypeScriptExtractor {
    fn extract_tree_artifact(
        file_path: &str,
        source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        if matches!(
            scope,
            crate::parsed_extraction::ParsedExtractionScope::ChangedRegions(_)
        ) {
            // Receiver proof reads lexical module bindings and writes in
            // sibling declarations. Reuse the retained tree, but re-extract
            // this file so an edit outside a caller cannot retain stale proof.
            let mut full = Self::extract_tree_artifact(
                file_path,
                source,
                tree,
                crate::parsed_extraction::ParsedExtractionScope::FullDocument,
            );
            full.disposition = crate::parsed_extraction::ParsedExtractionDisposition::Reset {
                reason:
                    crate::parsed_extraction::ParsedExtractionResetReason::ModuleBindingsChanged,
            };
            return full;
        }
        let start = Instant::now();
        let (state, metrics) = Self::visit_document(file_path, source, tree, scope, true);
        crate::parsed_extraction::ParsedExtractionArtifactV1::complete(
            Self::build_artifact(state, start),
            scope,
            metrics,
        )
    }

    fn visit_document<'s>(
        file_path: &str,
        source: &'s str,
        tree: &'s Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
        calls: bool,
    ) -> (
        ExtractionState<'s>,
        crate::parsed_extraction::ParsedTraversalMetrics,
    ) {
        let mut state = ExtractionState::new(file_path, source, tree);
        state.calls = calls;

        let file_node = crate::common::file_node(file_path, source, tree, state.timestamp);
        let file_node_id = file_node.id.clone();
        state.nodes.push(file_node);
        state
            .node_stack
            .push((file_path.to_string(), file_node_id.clone()));

        let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |child| {
            Self::visit_node(&mut state, child);
            Self::visit_module_scope_calls(&mut state, &file_node_id, child);
        });

        state.node_stack.pop();
        state.unresolved_refs.append(&mut state.bound_calls);
        state.resolve_value_uses(&file_node_id);
        (state, metrics)
    }

    fn node_name(state: &ExtractionState<'_>, node: TsNode<'_>) -> String {
        Self::clean_name(state.node_text(node))
    }

    fn child_name(state: &ExtractionState<'_>, node: Option<TsNode<'_>>) -> String {
        node.map_or_else(Self::anonymous_name, |n| Self::node_name(state, n))
    }

    fn clean_name(name: &str) -> String {
        let name = name.trim();
        if name.is_empty() {
            Self::anonymous_name()
        } else {
            name.to_string()
        }
    }

    fn anonymous_name() -> String {
        "<anonymous>".to_string()
    }

    /// Parse with the same grammar policy as graph and retained extraction.
    /// Grammar failures remain errors; callers must also inspect syntax errors
    /// on the returned tree when complete coverage is required.
    pub fn parse_source(source: &str, extension: &str) -> Result<Tree, String> {
        let (key, label) = Self::grammar_for_extension(extension);
        crate::ts_provider::parse_extractor_source_with_labeled_lookup(key, label, source)
    }

    pub(crate) fn grammar_for_extension(extension: &str) -> (&str, &str) {
        if extension.eq_ignore_ascii_case("tsx") {
            ("tsx", "TSX")
        } else if ["ts", "mts", "cts", "astro", "svelte"]
            .iter()
            .any(|candidate| extension.eq_ignore_ascii_case(candidate))
        {
            ("typescript", "TypeScript")
        } else if ["js", "jsx", "mjs", "cjs"]
            .iter()
            .any(|candidate| extension.eq_ignore_ascii_case(candidate))
        {
            ("javascript", "JavaScript")
        } else {
            (extension, extension)
        }
    }

    /// Visit all children of a node.
    fn visit_children<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>) {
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

    /// Visit a single AST node, dispatching on its type.
    fn visit_node<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>) {
        match node.kind() {
            "export_statement" => Self::visit_export_statement(state, node),
            "function_declaration" | "generator_function_declaration" => {
                Self::visit_function(state, node);
            }
            "lexical_declaration" | "variable_declaration" => {
                Self::visit_lexical_declaration(state, node, None);
            }
            "class_declaration" | "abstract_class_declaration" => Self::visit_class(state, node),
            "interface_declaration" => Self::visit_interface(state, node),
            "enum_declaration" => Self::visit_enum(state, node),
            "type_alias_declaration" => Self::visit_type_alias(state, node),
            "internal_module" | "module" => Self::visit_namespace(state, node),
            "import_statement" => imports::visit_import(state, node),
            "expression_statement" => {
                // Namespace declarations appear as expression_statement > internal_module.
                if let Some(internal) = find_direct_child_by_kind(node, "internal_module") {
                    Self::visit_namespace(state, internal);
                } else if let Some(call) = find_direct_child_by_kind(node, "call_expression") {
                    // Test-framework calls (describe/it/test/…) carry their body in
                    // a callback argument, which is otherwise invisible to the
                    // graph. Attribute those callbacks so tests map to sources.
                    if test_calls::is_test_framework_call(state, call) {
                        test_calls::visit_test_call(state, call);
                    } else {
                        imports::visit_commonjs_export(state, node);
                    }
                } else if let Some((assignment, name)) =
                    Self::commonjs_export_assignment(state, node)
                {
                    // `module.exports = { … }` and `exports.foo = …` are the
                    // CommonJS public surface. Without a symbol grain they
                    // stay off the indexed-file census even though `.js`
                    // admission already captured them.
                    Self::visit_commonjs_export(state, assignment, name);
                    // `module.exports = Name` is also the CommonJS default
                    // export; collect that binding so `require()` can resolve
                    // the exported identifier.
                    imports::visit_commonjs_export(state, node);
                }
            }
            _ => {
                // For other node types, skip. Children are visited explicitly
                // by the specific visit_* methods when needed.
            }
        }
    }

    /// Whether no symbol visit owns a module- or namespace-scope statement's
    /// calls: `createRoot(el).render(<App />)`,
    /// `export default defineConfig({ plugins: [react()] })`. Declarations own
    /// their calls, and namespaces and test-framework calls are visited as
    /// their own symbols.
    fn has_unowned_calls(state: &ExtractionState<'_>, statement: TsNode<'_>) -> bool {
        match statement.kind() {
            "expression_statement" => {
                find_direct_child_by_kind(statement, "internal_module").is_none()
                    && !find_direct_child_by_kind(statement, "call_expression")
                        .is_some_and(|call| test_calls::is_test_framework_call(state, call))
                    && Self::commonjs_export_assignment(state, statement).is_none()
            }
            "export_statement" => statement.child_by_field_name("declaration").is_none(),
            "import_statement" | "comment" | "internal_module" | "module" => false,
            kind => !kind.ends_with("declaration"),
        }
    }

    /// Give a module-scope statement's unowned calls a `<module>` owner.
    fn visit_module_scope_calls<'t>(
        state: &mut ExtractionState<'t>,
        file_node_id: &str,
        statement: TsNode<'t>,
    ) {
        if !Self::has_unowned_calls(state, statement) {
            return;
        }
        let (owner, contains) = crate::common::module_scope_init_block(
            &state.file_path,
            state.source,
            file_node_id,
            statement,
            state.timestamp,
        );
        let before = state.unresolved_refs.len();
        let before_values = state.value_uses.len();
        // These calls decide whether the owner exists, so a declaration walk
        // reads them too.
        let calls = std::mem::replace(&mut state.calls, true);
        Self::extract_owned_call_sites(state, statement, &owner.id);
        state.calls = calls;
        if state.unresolved_refs.len() > before || state.value_uses.len() > before_values {
            state.nodes.push(owner);
            state.edges.push(contains);
        }
    }

    /// `module.exports = …`, `exports.foo = …`, or `module.exports.foo = …`.
    fn commonjs_export_assignment<'a>(
        state: &ExtractionState<'_>,
        statement: TsNode<'a>,
    ) -> Option<(TsNode<'a>, String)> {
        let assignment = find_direct_child_by_kind(statement, "assignment_expression")?;
        let left = assignment.child_by_field_name("left")?;
        let name = Self::commonjs_export_name(state, left)?;
        Some((assignment, name))
    }

    fn commonjs_export_name(state: &ExtractionState<'_>, left: TsNode<'_>) -> Option<String> {
        if left.kind() != "member_expression" {
            return None;
        }
        if Self::member_is(state, left, "module", "exports") {
            return Some("module.exports".to_owned());
        }
        if let Some(object) = left.child_by_field_name("object") {
            if Self::identifier_is(state, object, "exports") {
                return Self::member_property_name(state, left)
                    .map(|property| format!("exports.{property}"));
            }
            if object.kind() == "member_expression"
                && Self::member_is(state, object, "module", "exports")
            {
                return Self::member_property_name(state, left)
                    .map(|property| format!("module.exports.{property}"));
            }
        }
        None
    }

    fn member_is(
        state: &ExtractionState<'_>,
        node: TsNode<'_>,
        object: &str,
        property: &str,
    ) -> bool {
        node.kind() == "member_expression"
            && node
                .child_by_field_name("object")
                .is_some_and(|object_node| Self::identifier_is(state, object_node, object))
            && node
                .child_by_field_name("property")
                .is_some_and(|property_node| Self::property_is(state, property_node, property))
    }

    fn identifier_is(state: &ExtractionState<'_>, node: TsNode<'_>, name: &str) -> bool {
        node.kind() == "identifier" && state.node_text(node) == name
    }

    fn property_is(state: &ExtractionState<'_>, node: TsNode<'_>, name: &str) -> bool {
        matches!(node.kind(), "property_identifier" | "identifier") && state.node_text(node) == name
    }

    fn member_property_name<'s>(
        state: &ExtractionState<'s>,
        member: TsNode<'_>,
    ) -> Option<&'s str> {
        let property = member.child_by_field_name("property")?;
        if !matches!(property.kind(), "property_identifier" | "identifier") {
            return None;
        }
        let name = state.node_text(property);
        (!name.is_empty() && name != "<invalid utf8>").then_some(name)
    }

    fn visit_commonjs_export<'t>(
        state: &mut ExtractionState<'t>,
        assignment: TsNode<'t>,
        name: String,
    ) {
        let text = state.node_text(assignment);
        let start_line = assignment.start_position().row as u32;
        let end_line = assignment.end_position().row as u32;
        let start_column = assignment.start_position().column as u32;
        let end_column = assignment.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Const,
            &name,
            assignment,
        );
        state.nodes.push(Node {
            id: id.clone(),
            kind: NodeKind::Const,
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
        });
        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id.clone(),
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }
        Self::extract_owned_call_sites(state, assignment, &id);
    }

    /// Visit an `export_statement`. Sets `in_export` flag and recurses into the
    /// inner declaration.
    fn visit_export_statement<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>) {
        let prev_in_export = state.in_export;
        state.in_export = true;

        let start_line = node.start_position().row as u32;
        imports::visit_reexport(state, node);
        imports::visit_default_export(state, node);

        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                match child.kind() {
                    "function_declaration" | "generator_function_declaration" => {
                        Self::visit_function(state, child);
                    }
                    "class_declaration" | "abstract_class_declaration" => {
                        Self::visit_class(state, child);
                    }
                    "interface_declaration" => Self::visit_interface(state, child),
                    "enum_declaration" => Self::visit_enum(state, child),
                    "type_alias_declaration" => Self::visit_type_alias(state, child),
                    "internal_module" | "module" => Self::visit_namespace(state, child),
                    "lexical_declaration" | "variable_declaration" => {
                        Self::visit_lexical_declaration(state, child, None);
                    }
                    // Re-export or bare export like `export { foo }`
                    "export_clause" => {
                        let text = state.node_text(node);
                        let name = "export";
                        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
                        let id = local_node_id(
                            &state.file_path,
                            state.source,
                            &NodeKind::Export,
                            text,
                            node,
                        );
                        let graph_node = Node {
                            id: id.clone(),
                            kind: NodeKind::Export,
                            name: name.to_string(),
                            qualified_name,
                            file_path: state.file_path.clone(),
                            start_line,
                            attrs_start_line: start_line,
                            end_line: node.end_position().row as u32,
                            start_column: node.start_position().column as u32,
                            end_column: node.end_position().column as u32,
                            signature: Some(text.to_string()),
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
                    _ => {}
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }

        state.in_export = prev_in_export;
    }

    /// Extract a function declaration node.
    fn visit_function<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>) {
        let name = Self::child_name(state, find_direct_child_by_kind(node, "identifier"));
        let visibility = if state.in_export {
            Visibility::Pub
        } else {
            Visibility::Private
        };
        let is_async = Self::has_child_kind(node, "async");
        let signature = Some(Self::extract_signature(state, node));
        let docstring = Self::extract_jsdoc(state, node);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Function,
            &name,
            node,
        );
        let metrics = count_complexity(node, &TYPESCRIPT_COMPLEXITY, state.source);

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Function,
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

        Self::extract_type_refs(state, node, &id);
        receiver_types::record_callable(state, node, &id, false);

        // The body and default parameter values (`x = defaults()`) run on
        // each call.
        Self::extract_owned_call_sites(state, node, &id);
    }

    /// Extract a `const`/`let`/`var` declaration, looking for arrow functions
    /// and variable declarations. An arrow binding owns its body's calls;
    /// other initializer calls belong to `initializer_owner` when given (a
    /// test callback that maps its setup to sources), else to the binding.
    fn visit_lexical_declaration<'t>(
        state: &mut ExtractionState<'t>,
        node: TsNode<'t>,
        initializer_owner: Option<&str>,
    ) {
        let variable_kind = if Self::has_child_kind(node, "const") {
            NodeKind::Const
        } else {
            NodeKind::VarField
        };

        let mut cursor = node.walk();
        for declarator in node
            .named_children(&mut cursor)
            .filter(|child| child.kind() == "variable_declarator")
        {
            if let Some(arrow) = find_direct_child_by_kind(declarator, "arrow_function") {
                Self::visit_arrow_function(state, declarator, arrow);
                continue;
            }
            let kind = if variable_kind == NodeKind::Const
                && Self::callable_initializer(state, declarator)
            {
                NodeKind::Function
            } else {
                variable_kind.clone()
            };
            let binding = Self::visit_variable(state, declarator, kind);
            imports::visit_require_declarator(
                state,
                declarator,
                initializer_owner.is_some() && variable_kind == NodeKind::Const,
            );
            match initializer_owner {
                Some(owner) => Self::extract_call_sites(state, declarator, owner),
                None => Self::extract_owned_call_sites(state, declarator, &binding),
            }
        }
    }

    /// An immutable function expression, or a function wrapped by the imported
    /// Effect.fn constructor, is a callable binding. Keep the declarator span
    /// and the initializer's own calls, including calls inside its callback.
    fn callable_initializer(state: &ExtractionState<'_>, declarator: TsNode<'_>) -> bool {
        let Some(value) = declarator.child_by_field_name("value") else {
            return false;
        };
        if matches!(value.kind(), "function_expression" | "generator_function") {
            return true;
        }
        if state.node_stack.len() != 1 || value.kind() != "call_expression" {
            return false;
        }
        let Some(args) = value.child_by_field_name("arguments") else {
            return false;
        };
        if !args.named_child(0).is_some_and(|callback| {
            matches!(
                callback.kind(),
                "function_expression" | "generator_function" | "arrow_function"
            )
        }) {
            return false;
        }
        let Some(mut callee) = value.child_by_field_name("function") else {
            return false;
        };
        // The named form is Effect.fn("label")(callback).
        if callee.kind() == "call_expression" {
            let Some(label) = callee.child_by_field_name("arguments") else {
                return false;
            };
            if label.named_child_count() != 1
                || !label
                    .named_child(0)
                    .is_some_and(|arg| arg.kind() == "string")
            {
                return false;
            }
            let Some(factory) = callee.child_by_field_name("function") else {
                return false;
            };
            callee = factory;
        }
        if callee.kind() != "member_expression"
            || !callee
                .child_by_field_name("property")
                .is_some_and(|name| state.node_text(name) == "fn")
        {
            return false;
        }
        let Some(receiver) = callee.child_by_field_name("object") else {
            return false;
        };
        receiver.kind() == "identifier"
            && state.imports.iter().any(|binding| {
                !binding.is_public
                    && binding.namespace == crate::extraction_artifact::ImportNamespaceV1::Value
                    && binding.local_name.as_deref() == Some(state.node_text(receiver))
                    && matches!(
                        (
                            binding.module_specifier.as_str(),
                            binding.imported_name.as_deref()
                        ),
                        ("effect/Effect", Some("*")) | ("effect", Some("Effect"))
                    )
            })
    }

    /// Extract an arrow function from a `variable_declarator` node.
    fn visit_arrow_function<'t>(
        state: &mut ExtractionState<'t>,
        declarator: TsNode<'t>,
        arrow_node: TsNode<'t>,
    ) {
        let name = Self::child_name(state, find_direct_child_by_kind(declarator, "identifier"));
        let visibility = if state.in_export {
            Visibility::Pub
        } else {
            Visibility::Private
        };
        let is_async = Self::has_child_kind(arrow_node, "async");

        // Use the declarator's parent (lexical_declaration) for docstring lookup.
        let docstring = if let Some(parent) = declarator.parent() {
            Self::extract_jsdoc(state, parent)
        } else {
            None
        };

        let signature = Some(Self::extract_arrow_signature(state, declarator));
        let start_line = declarator.start_position().row as u32;
        let end_line = arrow_node.end_position().row as u32;
        let start_column = declarator.start_position().column as u32;
        let end_column = arrow_node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::ArrowFunction,
            &name,
            declarator,
        );
        let metrics = count_complexity(arrow_node, &TYPESCRIPT_COMPLEXITY, state.source);

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::ArrowFunction,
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

        Self::extract_type_refs(state, arrow_node, &id);
        receiver_types::record_callable(state, arrow_node, &id, false);

        // Extract call sites from the arrow function body. Block-bodied arrows
        // (`() => { ... }`) have a `statement_block`; expression-bodied arrows
        // (`() => foo()`) have their call expression directly under the arrow
        // node, so fall back to scanning the arrow node itself.
        if let Some(body) = find_direct_child_by_kind(arrow_node, "statement_block") {
            Self::extract_call_sites(state, body, &id);
        } else {
            Self::extract_call_sites(state, arrow_node, &id);
        }
        Self::suppress_shadowed_calls(state, arrow_node, &id);
    }

    /// Extract a typed or untyped variable declaration (not an arrow function).
    fn visit_variable(
        state: &mut ExtractionState<'_>,
        declarator: TsNode<'_>,
        kind: NodeKind,
    ) -> String {
        let name = Self::child_name(state, find_direct_child_by_kind(declarator, "identifier"));
        let visibility = if state.in_export {
            Visibility::Pub
        } else {
            Visibility::Private
        };
        let text = state.node_text(declarator);
        let start_line = declarator.start_position().row as u32;
        let end_line = declarator.end_position().row as u32;
        let start_column = declarator.start_position().column as u32;
        let end_column = declarator.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(&state.file_path, state.source, &kind, &name, declarator);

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

        if let Some(annotation) = find_direct_child_by_kind(declarator, "type_annotation") {
            Self::collect_type_identifiers(state, annotation, &id, EdgeKind::TypeOf);
        }
        id
    }

    /// Extract a class declaration node.
    fn visit_class<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>) {
        // TS uses type_identifier, JS uses identifier for class names.
        let name = Self::child_name(
            state,
            find_direct_child_by_kind(node, "type_identifier")
                .or_else(|| find_direct_child_by_kind(node, "identifier")),
        );
        let visibility = if state.in_export {
            Visibility::Pub
        } else {
            Visibility::Private
        };
        let docstring = Self::extract_jsdoc(state, node);
        let signature = Some(Self::extract_signature(state, node));
        let (start_line, start_column) = declaration_start(node, &["decorator"]);
        let end_line = node.end_position().row as u32;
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
            attrs_start_line: node.start_position().row as u32,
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

        Self::extract_decorators(state, node, &id);
        // `@Component({ … })` is called to wrap the declaration.
        for decorator in node
            .children(&mut node.walk())
            .filter(|child| child.kind() == "decorator")
        {
            Self::extract_call_sites(state, decorator, &id);
        }

        Self::extract_class_heritage(state, node, &id);

        if let Some(body) = find_direct_child_by_kind(node, "class_body") {
            state.node_stack.push((name, id.clone()));
            Self::visit_class_body(state, body);
            state.node_stack.pop();
        }
    }

    /// Visit the body of a class, extracting methods and fields.
    fn visit_class_body<'t>(state: &mut ExtractionState<'t>, body: TsNode<'t>) {
        let mut cursor = body.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                match child.kind() {
                    "method_definition" => Self::visit_method(state, child),
                    "public_field_definition" | "field_definition" => {
                        Self::visit_field(state, child);
                    }
                    // `static { … }` and member decorators (`@memo()`) run
                    // when the class is defined.
                    "class_static_block" | "decorator" => {
                        if let Some(class_id) = state.parent_node_id().map(str::to_owned) {
                            Self::extract_owned_call_sites(state, child, &class_id);
                        }
                    }
                    _ => {}
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Extract a `method_definition` from a class body.
    fn visit_method<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>) {
        let name = Self::child_name(
            state,
            find_direct_child_by_kind(node, "property_identifier"),
        );

        let kind = if name == "constructor" {
            NodeKind::Constructor
        } else {
            NodeKind::Method
        };

        let visibility = Self::extract_ts_accessibility(state, node);
        let is_async = Self::has_child_kind(node, "async");
        let signature = Some(Self::extract_signature(state, node));
        let docstring = Self::extract_jsdoc(state, node);
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(&state.file_path, state.source, &kind, &name, node);
        let metrics = count_complexity(node, &TYPESCRIPT_COMPLEXITY, state.source);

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

        Self::extract_type_refs(state, node, &id);
        let instance = node
            .child_by_field_name("name")
            .is_some_and(|name| state.node_text(name) != "constructor");
        receiver_types::record_callable(state, node, &id, instance);

        // Default parameter values and the body run on each call.
        Self::extract_owned_call_sites(state, node, &id);
    }

    /// Extract a field from a class body (`public_field_definition`).
    fn visit_field<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>) {
        let name = Self::child_name(
            state,
            find_direct_child_by_kind(node, "property_identifier"),
        );
        let visibility = Self::extract_ts_accessibility(state, node);
        let text = state.node_text(node);
        // Unlike a method's, a field's decorators are its own leading children.
        let (start_line, start_column) = declaration_start(node, &["decorator"]);
        let end_line = node.end_position().row as u32;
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
            attrs_start_line: node.start_position().row as u32,
            end_line,
            start_column,
            end_column,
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

        Self::extract_decorators(state, node, &id);

        // A field initializer (`onClick = () => this.save()`) runs as part of
        // construction, and `@Input()` wraps the field; the field is the
        // named symbol that owns both calls.
        Self::extract_owned_call_sites(state, node, &id);
    }

    /// Extract an interface declaration node.
    fn visit_interface<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>) {
        let name = Self::child_name(state, find_direct_child_by_kind(node, "type_identifier"));
        let visibility = if state.in_export {
            Visibility::Pub
        } else {
            Visibility::Private
        };
        let docstring = Self::extract_jsdoc(state, node);
        let signature = Some(Self::extract_signature(state, node));
        let start_line = node.start_position().row as u32;
        let end_line = node.end_position().row as u32;
        let start_column = node.start_position().column as u32;
        let end_column = node.end_position().column as u32;
        let qualified_name = format!("{}::{}", state.qualified_prefix(), name);
        let id = local_node_id(
            &state.file_path,
            state.source,
            &NodeKind::Interface,
            &name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Interface,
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

        if let Some(heritage) = find_direct_child_by_kind(node, "extends_type_clause") {
            let mut cursor = heritage.walk();
            if cursor.goto_first_child() {
                loop {
                    let parent = cursor.node();
                    if let Some(reference_name) = Self::declared_type_name(state, parent) {
                        state.unresolved_refs.push(UnresolvedRef {
                            from_node_id: id.clone(),
                            reference_name,
                            reference_kind: EdgeKind::Extends,
                            line: parent.start_position().row as u32,
                            column: parent.start_position().column as u32,
                            file_path: state.file_path.clone(),
                            unmodeled_import: None,
                            argument_count: None,
                        });
                    }
                    if !cursor.goto_next_sibling() {
                        break;
                    }
                }
            }
        }

        if let Some(body) = find_direct_child_by_kind(node, "interface_body") {
            state.node_stack.push((name, id.clone()));
            Self::visit_interface_body(state, body);
            state.node_stack.pop();
        }
    }

    /// Visit the body of an interface, extracting method signatures.
    fn visit_interface_body<'t>(state: &mut ExtractionState<'t>, body: TsNode<'t>) {
        let mut cursor = body.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "method_signature" {
                    Self::visit_interface_method(state, child);
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Extract a `method_signature` from an interface body.
    fn visit_interface_method<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>) {
        let name = Self::child_name(
            state,
            find_direct_child_by_kind(node, "property_identifier"),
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
            &NodeKind::Method,
            &name,
            node,
        );

        let graph_node = Node {
            id: id.clone(),
            kind: NodeKind::Method,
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
        receiver_types::record_callable(state, node, &id, true);

        if let Some(parent_id) = state.parent_node_id() {
            state.edges.push(Edge {
                source: parent_id.to_string(),
                target: id,
                kind: EdgeKind::Contains,
                line: Some(start_line),
            });
        }
    }

    /// Extract an enum declaration node.
    fn visit_enum<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>) {
        let name = Self::child_name(state, find_direct_child_by_kind(node, "identifier"));
        let visibility = if state.in_export {
            Visibility::Pub
        } else {
            Visibility::Private
        };
        let docstring = Self::extract_jsdoc(state, node);
        let text = state.node_text(node);
        let signature = text.find('{').map(|pos| text[..pos].trim().to_string());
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

        if let Some(body) = find_direct_child_by_kind(node, "enum_body") {
            state.node_stack.push((name, id.clone()));
            Self::visit_enum_body(state, body);
            state.node_stack.pop();
        }
    }

    /// Visit the body of an enum, extracting variants.
    fn visit_enum_body<'t>(state: &mut ExtractionState<'t>, body: TsNode<'t>) {
        let mut cursor = body.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                match child.kind() {
                    "property_identifier" => Self::visit_enum_member(state, child),
                    // `A = compute()` runs when the enum is defined.
                    "enum_assignment" => {
                        if let Some(enum_id) = state.parent_node_id().map(str::to_owned) {
                            Self::extract_call_sites(state, child, &enum_id);
                        }
                    }
                    _ => {}
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Extract an enum member (variant).
    fn visit_enum_member(state: &mut ExtractionState<'_>, node: TsNode<'_>) {
        let name = Self::node_name(state, node);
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
            signature: None,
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

    /// Extract a type alias declaration.
    fn visit_type_alias(state: &mut ExtractionState<'_>, node: TsNode<'_>) {
        let name = Self::child_name(state, find_direct_child_by_kind(node, "type_identifier"));
        let visibility = if state.in_export {
            Visibility::Pub
        } else {
            Visibility::Private
        };
        let text = state.node_text(node);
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

    /// Extract a `namespace` (`internal_module`) or `module` declaration.
    /// `namespace A.B {}` nests `B` in `A`, so it qualifies as `A::B`.
    fn visit_namespace<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>) {
        let name_node = node.child_by_field_name("name");
        let mut name = Self::child_name(state, name_node);
        if name_node.is_some_and(|n| n.kind() == "nested_identifier") {
            name = name
                .split('.')
                .map(str::trim)
                .collect::<Vec<_>>()
                .join("::");
        }
        let visibility = if state.in_export {
            Visibility::Pub
        } else {
            Visibility::Private
        };
        let docstring = Self::extract_jsdoc(state, node);
        let text = state.node_text(node);
        let signature = text.find('{').map(|pos| text[..pos].trim().to_string());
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

        if let Some(body) = find_direct_child_by_kind(node, "statement_block") {
            state.node_stack.push((name, id.clone()));
            let in_export = std::mem::replace(&mut state.in_export, false);
            Self::visit_children(state, body);
            state.in_export = in_export;
            state.node_stack.pop();
            // The namespace owns the calls its body runs when it is entered.
            let mut cursor = body.walk();
            for statement in body.named_children(&mut cursor) {
                if Self::has_unowned_calls(state, statement) {
                    Self::extract_owned_call_sites(state, statement, &id);
                }
            }
        }
    }

    // Helper extraction methods

    /// Extract the leading decorators of a class or field declaration. Their
    /// call sites are left to the caller.
    fn extract_decorators(state: &mut ExtractionState<'_>, node: TsNode<'_>, parent_id: &str) {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "decorator" {
                    let text = state.node_text(child);
                    let name = Self::clean_name(
                        text.trim_start_matches('@')
                            .split('(')
                            .next()
                            .unwrap_or(text),
                    );
                    let start_line = child.start_position().row as u32;
                    let end_line = child.end_position().row as u32;
                    let start_column = child.start_position().column as u32;
                    let end_column = child.end_position().column as u32;
                    let qualified_name = format!("{}::@{}", state.qualified_prefix(), name);
                    let id = local_node_id(
                        &state.file_path,
                        state.source,
                        &NodeKind::Decorator,
                        &name,
                        child,
                    );

                    let graph_node = Node {
                        id: id.clone(),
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

                    state.edges.push(Edge {
                        source: id,
                        target: parent_id.to_string(),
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

    /// Extract extends/implements from a class heritage clause.
    fn extract_class_heritage(state: &mut ExtractionState<'_>, node: TsNode<'_>, class_id: &str) {
        if let Some(heritage) = find_direct_child_by_kind(node, "class_heritage") {
            let mut cursor = heritage.walk();
            if cursor.goto_first_child() {
                loop {
                    let child = cursor.node();
                    match child.kind() {
                        "extends_clause" => {
                            // Find the extended class name (identifier or type_identifier).
                            let ext_name = find_direct_child_by_kind(child, "identifier")
                                .or_else(|| find_direct_child_by_kind(child, "type_identifier"))
                                .map(|n| state.node_text(n).to_string());
                            if let Some(name) = ext_name {
                                state.unresolved_refs.push(UnresolvedRef {
                                    from_node_id: class_id.to_string(),
                                    reference_name: name,
                                    reference_kind: EdgeKind::Extends,
                                    line: child.start_position().row as u32,
                                    column: child.start_position().column as u32,
                                    file_path: state.file_path.clone(),
                                    unmodeled_import: None,
                                    argument_count: None,
                                });
                            }
                        }
                        "implements_clause" => {
                            // May implement multiple interfaces.
                            let mut inner = child.walk();
                            if inner.goto_first_child() {
                                loop {
                                    let iface = inner.node();
                                    if let Some(name) = Self::declared_type_name(state, iface) {
                                        state.unresolved_refs.push(UnresolvedRef {
                                            from_node_id: class_id.to_string(),
                                            reference_name: name,
                                            reference_kind: EdgeKind::Implements,
                                            line: iface.start_position().row as u32,
                                            column: iface.start_position().column as u32,
                                            file_path: state.file_path.clone(),
                                            unmodeled_import: None,
                                            argument_count: None,
                                        });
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
        }
    }

    fn declared_type_name(state: &ExtractionState<'_>, node: TsNode<'_>) -> Option<String> {
        match node.kind() {
            "type_identifier" => Some(state.node_text(node).to_string()),
            "generic_type" => node
                .child_by_field_name("name")
                .and_then(|name| Self::declared_type_name(state, name)),
            "nested_type_identifier" => Some(state.node_text(node).replace('.', "::")),
            _ => None,
        }
    }

    /// Recursively find call sites inside a node and create unresolved Calls
    /// references. Nested arrow functions, function expressions, and local
    /// function declarations are not graph symbols, so the calls in their
    /// bodies (`.map((row) => format(row))`, JSX event handlers) belong to the
    /// enclosing symbol. A JSX element naming a component (`<Card />`,
    /// `<Layout.Header>`) renders, and so calls, that component.
    fn extract_call_sites<'t>(state: &mut ExtractionState<'t>, node: TsNode<'t>, fn_node_id: &str) {
        if !state.calls {
            return;
        }
        let mut lookup = std::mem::take(&mut state.receivers);
        Self::extract_call_sites_with_lookup(state, node, fn_node_id, &mut lookup);
        state.receivers = lookup;
    }

    fn extract_call_sites_with_lookup<'t>(
        state: &mut ExtractionState<'_>,
        node: TsNode<'t>,
        fn_node_id: &str,
        lookup: &mut receiver_types::ReceiverLookup<'t>,
    ) {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "shorthand_property_identifier"
                    || child.kind() == "identifier"
                        && match node.kind() {
                            "arguments" | "jsx_expression" => true,
                            "pair" => node.child_by_field_name("value") == Some(child),
                            "binary_expression" => node
                                .child_by_field_name("operator")
                                .is_some_and(|op| matches!(op.kind(), "??" | "||" | "&&")),
                            _ => false,
                        }
                {
                    let position = child.start_position();
                    state.value_uses.push(ValueUse {
                        owner: fn_node_id.to_owned(),
                        name: state.node_text(child),
                        line: position.row as u32,
                        column: position.column as u32,
                    });
                }
                let callee = match child.kind() {
                    "call_expression" => child.child_by_field_name("function").and_then(|callee| {
                        if callee.kind() == "import" {
                            imports::visit_dynamic_import(state, child);
                            None
                        } else {
                            Some((callee, child))
                        }
                    }),
                    // `new Foo()` is a constructor call site of `Foo`. Omitting
                    // it left callers of a class empty while the disk still
                    // had `new` invocations. The name is the site, as for a call.
                    "new_expression" => child
                        .child_by_field_name("constructor")
                        .or_else(|| child.named_child(0))
                        .map(|callee| (callee, callee)),
                    "jsx_opening_element" | "jsx_self_closing_element" => child
                        .child_by_field_name("name")
                        .filter(|name| Self::is_jsx_component_name(state, *name))
                        .map(|name| (name, name)),
                    _ => None,
                };
                if let Some((callee, site)) = callee {
                    let reference = UnresolvedRef {
                        from_node_id: fn_node_id.to_string(),
                        reference_name: tracedecay_domain::bounded_call_name(
                            state.node_text(callee),
                        )
                        .into_owned(),
                        reference_kind: EdgeKind::Calls,
                        line: site.start_position().row as u32,
                        column: site.start_position().column as u32,
                        file_path: state.file_path.clone(),
                        unmodeled_import: None,
                        argument_count: None,
                    };
                    if let Some(receiver) = receiver_types::required_export(state, callee, lookup) {
                        receiver_types::push_call(state, callee, fn_node_id, receiver);
                        state.bound_calls.push(reference);
                    } else {
                        receiver_types::record_call(state, callee, fn_node_id, lookup);
                        state.unresolved_refs.push(reference);
                    }
                }
                Self::extract_call_sites_with_lookup(state, child, fn_node_id, lookup);
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Lower-case JSX names (`<div>`) and namespaced names (`<svg:rect>`) are
    /// intrinsic elements, not components.
    fn is_jsx_component_name(state: &ExtractionState<'_>, name: TsNode<'_>) -> bool {
        match name.kind() {
            "member_expression" => true,
            "identifier" => state
                .node_text(name)
                .starts_with(|first: char| first.is_ascii_uppercase()),
            _ => false,
        }
    }

    /// Call sites owned by the symbol `owner_id`, less calls to names a
    /// binding inside `scope` shadows.
    fn extract_owned_call_sites<'t>(
        state: &mut ExtractionState<'t>,
        scope: TsNode<'t>,
        owner_id: &str,
    ) {
        if !state.calls {
            return;
        }
        Self::extract_call_sites(state, scope, owner_id);
        Self::suppress_shadowed_calls(state, scope, owner_id);
    }

    /// Import rows are file-scoped, so a local binding makes the same bare
    /// call name ambiguous for its whole owning function. Withhold that call
    /// rather than claiming statement-level resolution the artifact lacks.
    fn suppress_shadowed_calls(
        state: &mut ExtractionState<'_>,
        function: TsNode<'_>,
        fn_node_id: &str,
    ) {
        let mut shadows = ShadowedCallNames::default();
        Self::collect_shadowed_names(state, function, function, &mut shadows, false);
        shadows.retain_unshadowed_calls(&mut state.unresolved_refs, fn_node_id);
        state
            .value_uses
            .retain(|site| site.owner != fn_node_id || !shadows.contains(site.name));
    }

    /// A test binds a call of an import that a local of the same name hides.
    /// Its other locals are declarations of their own, so their calls stay.
    fn suppress_shadowed_imports(
        state: &mut ExtractionState<'_>,
        callback: TsNode<'_>,
        test_id: &str,
    ) {
        let mut locals = ShadowedCallNames::default();
        Self::collect_shadowed_names(state, callback, callback, &mut locals, true);
        let mut shadows = ShadowedCallNames::default();
        for name in state
            .imports
            .iter()
            .filter_map(|row| row.local_name.as_deref())
        {
            if locals.contains(name) {
                shadows.record(name);
            }
        }
        shadows.retain_unshadowed_calls(&mut state.unresolved_refs, test_id);
    }

    fn collect_shadowed_names(
        state: &ExtractionState<'_>,
        node: TsNode<'_>,
        function: TsNode<'_>,
        shadows: &mut ShadowedCallNames,
        in_test: bool,
    ) {
        if in_test && node.kind() == "shorthand_property_identifier_pattern" {
            shadows.record(state.node_text(node));
        }
        if let Some(binding) = Self::declared_binding(node, function) {
            record_binding_pattern(binding, state.source, shadows);
        }
        if node.kind() == "formal_parameters" {
            Self::record_bare_parameters(state, node, shadows);
        }
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                Self::collect_shadowed_names(state, cursor.node(), function, shadows, in_test);
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// JavaScript parameters are bare patterns, not `required_parameter`.
    fn record_bare_parameters(
        state: &ExtractionState<'_>,
        parameters: TsNode<'_>,
        shadows: &mut ShadowedCallNames,
    ) {
        let mut cursor = parameters.walk();
        for parameter in parameters.named_children(&mut cursor) {
            let binding = match parameter.kind() {
                "identifier" | "object_pattern" | "array_pattern" | "rest_pattern" => {
                    Some(parameter)
                }
                "assignment_pattern" => parameter.child_by_field_name("left"),
                _ => None,
            };
            if let Some(binding) = binding {
                record_binding_pattern(binding, state.source, shadows);
            }
        }
    }

    /// The binding pattern `node` declares in `function`'s scope. A nested
    /// function declaration is a local binding too: its body's calls are
    /// attributed to `function`, so its name shadows there.
    fn declared_binding<'t>(node: TsNode<'t>, function: TsNode<'t>) -> Option<TsNode<'t>> {
        match node.kind() {
            "required_parameter" | "optional_parameter" | "rest_parameter" => {
                node.child_by_field_name("pattern")
            }
            "variable_declarator" => node.child_by_field_name("name"),
            "catch_clause" | "for_in_statement" => node
                .child_by_field_name("parameter")
                .or_else(|| node.child_by_field_name("left")),
            "arrow_function" => node.child_by_field_name("parameter"),
            "function_declaration" | "generator_function_declaration" if node != function => {
                node.child_by_field_name("name")
            }
            _ => None,
        }
    }

    /// Extract type references from parameter annotations and return type.
    ///
    /// In tree-sitter-typescript, type annotations appear as `type_annotation`
    /// children on parameter nodes and on the function itself (return type).
    /// Each `type_identifier` inside creates a "uses" unresolved ref.
    fn extract_type_refs(state: &mut ExtractionState<'_>, node: TsNode<'_>, fn_node_id: &str) {
        let mut cursor = node.walk();
        if !cursor.goto_first_child() {
            return;
        }
        loop {
            let child = cursor.node();
            match child.kind() {
                // Parameter nodes contain type_annotation children; also the return type annotation
                "required_parameter" | "optional_parameter" | "rest_parameter"
                | "type_annotation" => {
                    Self::collect_type_identifiers(state, child, fn_node_id, EdgeKind::Uses);
                }
                // Formal parameters container
                "formal_parameters" => {
                    Self::extract_type_refs(state, child, fn_node_id);
                }
                _ => {}
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }

    /// Recursively collect `type_identifier` nodes and emit unresolved refs.
    fn collect_type_identifiers(
        state: &mut ExtractionState<'_>,
        node: TsNode<'_>,
        from_node_id: &str,
        reference_kind: EdgeKind,
    ) {
        let mut cursor = node.walk();
        if !cursor.goto_first_child() {
            return;
        }
        loop {
            let child = cursor.node();
            if child.kind() == "type_identifier" {
                let type_name = state.node_text(child);
                // Skip built-in types
                if !matches!(
                    type_name,
                    "string"
                        | "number"
                        | "boolean"
                        | "void"
                        | "null"
                        | "undefined"
                        | "any"
                        | "never"
                        | "unknown"
                        | "object"
                        | "symbol"
                        | "bigint"
                ) {
                    state.unresolved_refs.push(UnresolvedRef {
                        from_node_id: from_node_id.to_string(),
                        reference_name: type_name.to_string(),
                        reference_kind,
                        line: child.start_position().row as u32,
                        column: child.start_position().column as u32,
                        file_path: state.file_path.clone(),
                        unmodeled_import: None,
                        argument_count: None,
                    });
                }
            } else {
                Self::collect_type_identifiers(state, child, from_node_id, reference_kind);
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }

    /// Extract the function/method signature (everything up to the body `{`).
    fn extract_signature(state: &ExtractionState<'_>, node: TsNode<'_>) -> String {
        let text = state.node_text(node);
        if let Some(body) = node.child_by_field_name("body") {
            // Prefer the body child's start so a `{` in a parameter type
            // (`x: { a: number }`) cannot truncate the header, and the
            // (possibly huge) body is never scanned.
            let body_offset = body.start_byte() - node.start_byte();
            text[..body_offset].trim().to_string()
        } else if let Some(brace_pos) = text.find('{') {
            text[..brace_pos].trim().to_string()
        } else {
            // Signature-only declaration: the whole (small) text is the
            // signature.
            text.trim().to_string()
        }
    }

    /// Extract the signature for an arrow function from its `variable_declarator`.
    fn extract_arrow_signature(state: &ExtractionState<'_>, declarator: TsNode<'_>) -> String {
        let text = state.node_text(declarator);
        // For arrow functions, the signature is "name = (params) => ..."
        // We want everything up to the arrow body.
        if let Some(arrow_pos) = text.find("=>") {
            text[..arrow_pos + 2].trim().to_string()
        } else if let Some(body) = find_direct_child_by_kind(declarator, "arrow_function")
            .and_then(|arrow| arrow.child_by_field_name("body"))
        {
            // Arrow shapes where the `=>` token is not found in the text:
            // own only the header before the body child instead of copying
            // the whole item.
            let body_offset = body.start_byte() - declarator.start_byte();
            text[..body_offset].trim().to_string()
        } else {
            text.trim().to_string()
        }
    }

    /// Extract `JSDoc` docstrings from preceding comment nodes.
    /// Only picks up `/** ... */` style comments (`JSDoc`).
    fn extract_jsdoc(state: &ExtractionState<'_>, node: TsNode<'_>) -> Option<String> {
        // In TS, we also need to check the parent if this is inside an export_statement.
        let mut target = node;
        if let Some(parent) = node.parent()
            && parent.kind() == "export_statement"
        {
            target = parent;
        }

        let current = target.prev_named_sibling();
        if let Some(sibling) = current
            && sibling.kind() == "comment"
        {
            let text = state.node_text(sibling);
            if text.starts_with("/**") {
                return Some(Self::clean_jsdoc(text));
            }
        }
        None
    }

    /// Clean `JSDoc` comment markers.
    fn clean_jsdoc(comment: &str) -> String {
        let trimmed = comment.trim();
        if trimmed.starts_with("/**") && trimmed.ends_with("*/") {
            if trimmed.len() <= 5 {
                return String::new();
            }
            let inner = &trimmed[3..trimmed.len() - 2];
            inner
                .lines()
                .map(|line| {
                    let l = line.trim();
                    l.strip_prefix("* ")
                        .or_else(|| l.strip_prefix('*'))
                        .unwrap_or(l)
                })
                .collect::<Vec<_>>()
                .join("\n")
                .trim()
                .to_string()
        } else {
            trimmed.to_string()
        }
    }

    /// Extract TypeScript accessibility modifier (public/private/protected).
    fn extract_ts_accessibility(state: &ExtractionState<'_>, node: TsNode<'_>) -> Visibility {
        if let Some(modifier) = find_direct_child_by_kind(node, "accessibility_modifier") {
            let text = state.node_text(modifier);
            match text {
                "private" => Visibility::Private,
                "protected" => Visibility::PubSuper,
                _ => Visibility::Pub,
            }
        } else {
            // In TypeScript, class members without explicit modifier are public by default.
            Visibility::Pub
        }
    }

    /// Check if a node has a direct child of a given kind.
    fn has_child_kind(node: TsNode<'_>, kind: &str) -> bool {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                if cursor.node().kind() == kind {
                    return true;
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        false
    }

    /// Build the graph and parser-backed evidence accumulated in one traversal.
    fn build_artifact(state: ExtractionState<'_>, start: Instant) -> ExtractionArtifactV1 {
        ExtractionArtifactV1 {
            result: ExtractionResult {
                nodes: state.nodes,
                edges: state.edges,
                unresolved_refs: state.unresolved_refs,
                errors: state.errors,
                duration_ms: start.elapsed().as_millis() as u64,
            },
            imports: state.imports,
            schema_evidence: None,
            callable_arities: Vec::new(),
            go_method_sets: Vec::new(),
            typescript_types: state.typescript_types,
        }
    }
}

impl crate::LanguageExtractor for TypeScriptExtractor {
    fn extensions(&self) -> &[&str] {
        &["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]
    }

    fn language_name(&self) -> &'static str {
        "TypeScript"
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        TypeScriptExtractor::extract_tree_artifact(file_path, source, tree, scope)
    }

    fn extract_declarations(&self, file_path: &str, source: &str) -> ExtractionArtifactV1 {
        let extension = file_path.rsplit('.').next().unwrap_or("ts");
        let Ok(tree) = Self::parse_source(source, extension) else {
            return self.extract_artifact(file_path, source);
        };
        let start = Instant::now();
        let scope = crate::parsed_extraction::ParsedExtractionScope::FullDocument;
        let (state, _) = Self::visit_document(file_path, source, &tree, scope, false);
        Self::build_artifact(state, start)
    }
}

#[cfg(test)]
mod value_use_tests {
    use super::*;
    use crate::LanguageExtractor;

    #[test]
    fn a_declaration_walk_finds_every_declaration_and_records_no_calls() {
        let source = r#"
import { run } from './run';
export const schema = z.object({ id: z.string() });
export class Store { read(id: string): Row { return this.rows.get(id); } rows = new Map(); }
export function outer() { function inner() { run(); } return inner(); }
interface Row { id: string; load(): void }
namespace Inner { run(); export const nested = () => run(); }
describe('a suite', () => { it('a case', () => { run(schema); }); });
run(schema);
"#;
        let names = |artifact: ExtractionArtifactV1| {
            artifact
                .result
                .nodes
                .into_iter()
                .map(|node| (node.kind, node.name, node.start_line))
                .collect::<Vec<_>>()
        };
        let walked = TypeScriptExtractor.extract_declarations("a.ts", source);
        let full = TypeScriptExtractor.extract_artifact("a.ts", source);
        let calls = |artifact: &ExtractionArtifactV1| artifact.result.unresolved_refs.len();
        assert!(calls(&walked) < calls(&full));
        let mut walked = names(walked);
        walked.sort_by(|a, b| (a.2, &a.1).cmp(&(b.2, &b.1)));
        let mut full = names(full);
        full.sort_by(|a, b| (a.2, &a.1).cmp(&(b.2, &b.1)));
        assert_eq!(walked, full);
    }

    #[test]
    fn callbacks_and_dispatch_tables_are_uses_without_call_claims() {
        let source = r#"
import { compare as byId } from './order';
import type { Absent } from './types';
const handlers = { render, layout: arrange, renderKey: 'render' };
function draw(rows, override) {
    rows.sort(byId).map(render);
    const layout = override ?? arrange;
    return <Button onClick={render} />;
}
function render() {}
const arrange = () => {};
function shadow(render, rows) { rows.map(render); }
function other(rows) { rows.map(unknown); rows.map(Absent); }
"#;
        let result = TypeScriptExtractor
            .extract_artifact("view.tsx", source)
            .result;
        let mut values: Vec<_> = result
            .unresolved_refs
            .iter()
            .filter(|r| r.reference_kind == EdgeKind::Uses)
            .map(|r| r.reference_name.as_str())
            .collect();
        values.sort_unstable();
        assert_eq!(
            values,
            [
                "./order", "./types", "arrange", "arrange", "byId", "render", "render", "render"
            ]
        );
        assert!(
            !result
                .unresolved_refs
                .iter()
                .any(|r| r.reference_kind == EdgeKind::Calls
                    && matches!(r.reference_name.as_str(), "render" | "arrange" | "byId"))
        );
    }
}
