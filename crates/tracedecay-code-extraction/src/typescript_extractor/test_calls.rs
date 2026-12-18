use tree_sitter::Node as TsNode;

use super::receiver_types::LexicalBinding;
use super::{ExtractionState, TypeScriptExtractor};
use crate::common::local_node_id;
use crate::complexity::{TYPESCRIPT_COMPLEXITY, count_complexity};
use crate::traversal::find_direct_child_by_kind;
use crate::types::{Edge, EdgeKind, Node, NodeKind, Visibility};

/// Root callee names that mark a call as a test-framework construct whose
/// callback argument should be attributed as an executable test node.
const TEST_CALLEES: &[&str] = &[
    "describe",
    "it",
    "test",
    "suite",
    "bench",
    "context",
    "specify",
    "beforeEach",
    "afterEach",
    "beforeAll",
    "afterAll",
];

/// Resolve the root callee identifier of a `call_expression`, walking through
/// member accesses (`describe.only`, `it.each`) and curried calls
/// (`test.each([...])('t', fn)`). Returns the base identifier, e.g.
/// `describe`, `it`, `test`.
fn test_call_root<'t>(call: TsNode<'t>) -> Option<TsNode<'t>> {
    // The callee is the first named child of the call_expression (the
    // "function" field); arguments follow.
    let mut callee = call.named_child(0)?;
    loop {
        match callee.kind() {
            "identifier" => return Some(callee),
            // `describe.only`, `it.each`, `test.skip`. Recurse into the
            // object side of the member access. Curried calls like
            // `test.each([...])(...)` are their own `call_expression`, so we
            // descend into that callee the same way.
            "member_expression" | "call_expression" => {
                callee = callee.named_child(0)?;
            }
            _ => return None,
        }
    }
}

fn test_call_root_callee<'s>(state: &ExtractionState<'s>, call: TsNode<'_>) -> Option<&'s str> {
    test_call_root(call).map(|root| state.node_text(root))
}

/// Returns true if the given `call_expression` is a recognized test-framework
/// call (`describe`, `it`, `test`, …). The root callee must denote the
/// framework: an ambient global, an import, or a `require(...)` binding. A
/// function the file declares (`function test(app) {}`) is called, never
/// registered. Any other local binding (`const test = base.extend()`,
/// `var test = request(app)`) registers a test only with a leading title and
/// an inline callback: `test.set('X-Header', 'v')` is an ordinary call.
pub(super) fn is_test_framework_call(state: &ExtractionState<'_>, call: TsNode<'_>) -> bool {
    let Some(root) = test_call_root(call) else {
        return false;
    };
    let name = state.node_text(root);
    if !TEST_CALLEES.contains(&name) {
        return false;
    }
    let binding = super::receiver_types::lexical_binding(
        state,
        root,
        name,
        &mut state.lexical_bindings.borrow_mut(),
    );
    match binding {
        LexicalBinding::Ambient | LexicalBinding::Module => true,
        LexicalBinding::Function => false,
        LexicalBinding::Local => find_direct_child_by_kind(call, "arguments").is_some_and(|args| {
            let mut cursor = args.walk();
            args.named_children(&mut cursor)
                .find(|argument| !argument.is_extra())
                .is_some_and(|title| matches!(title.kind(), "string" | "template_string"))
                && test_call_callback(args).is_some()
        }),
    }
}

/// Whether a `Function` node's signature is the one [`visit_test_call`] writes:
/// the first source line of a call rooted at a test-framework callee
/// (`describe("fn", …`, `it.each(…`). Such a node is named by its title
/// string, not by a declaration, so it must never be a name-resolution target:
/// `fn()` inside `describe("fn", …)` calls the real `fn`.
pub fn is_test_framework_call_signature(signature: &str) -> bool {
    let root_end = signature
        .find(|character: char| !(character.is_alphanumeric() || matches!(character, '_' | '$')))
        .unwrap_or(signature.len());
    let (root, rest) = signature.split_at(root_end);
    TEST_CALLEES.contains(&root) && (rest.starts_with('(') || rest.starts_with('.'))
}

/// Find the title argument (first string / template) of a test call's
/// argument list, stripped of quotes and truncated.
fn test_call_title(state: &ExtractionState<'_>, args: TsNode<'_>) -> Option<String> {
    let mut cursor = args.walk();
    if !cursor.goto_first_child() {
        return None;
    }
    loop {
        let child = cursor.node();
        match child.kind() {
            "string" => {
                let text = state.node_text(child);
                let title = text
                    .trim()
                    .trim_matches('\'')
                    .trim_matches('"')
                    .trim_matches('`');
                return Some(truncate_title(title));
            }
            "template_string" => {
                let text = state.node_text(child);
                let title = text.trim().trim_matches('`');
                return Some(truncate_title(title));
            }
            _ => {}
        }
        if !cursor.goto_next_sibling() {
            break;
        }
    }
    None
}

/// Find the callback argument (last arrow/function expression) of a test
/// call's argument list.
fn test_call_callback(args: TsNode<'_>) -> Option<TsNode<'_>> {
    let mut cursor = args.walk();
    if !cursor.goto_first_child() {
        return None;
    }
    let mut found: Option<TsNode<'_>> = None;
    loop {
        let child = cursor.node();
        if matches!(
            child.kind(),
            "arrow_function" | "function_expression" | "function"
        ) {
            found = Some(child);
        }
        if !cursor.goto_next_sibling() {
            break;
        }
    }
    found
}

/// Truncate a test title to a reasonable length for a node name.
fn truncate_title(title: &str) -> String {
    const MAX: usize = 120;
    let t = title.trim();
    if t.chars().count() <= MAX {
        t.to_string()
    } else {
        t.chars().take(MAX).collect()
    }
}

/// Extract a test-framework call (`describe`/`it`/`test`/…) as an executable
/// `Function` node named by its title, attributing all calls inside the
/// callback to that node so tests map back to the source they exercise.
///
/// The node is deliberately `NodeKind::Function` so it passes `is_callable`
/// filters and the Function|Method coverage universes. The framework callee
/// itself (e.g. `describe`) does NOT get a Calls ref.
pub(super) fn visit_test_call(state: &mut ExtractionState<'_>, call: TsNode<'_>) {
    // The arguments node holds the title and callback.
    let Some(args) = find_direct_child_by_kind(call, "arguments") else {
        return;
    };

    // Empty suite titles are legal. Keep their containment and call edges, but
    // use the extractor-wide anonymous placeholder instead of a blank name.
    let title = TypeScriptExtractor::clean_name(
        &test_call_title(state, args)
            .or_else(|| test_call_root_callee(state, call).map(str::to_string))
            .unwrap_or_else(TypeScriptExtractor::anonymous_name),
    );

    let start_line = call.start_position().row as u32;
    let end_line = call.end_position().row as u32;
    let start_column = call.start_position().column as u32;
    let end_column = call.end_position().column as u32;
    let qualified_name = format!("{}::{}", state.qualified_prefix(), title);
    let id = local_node_id(
        &state.file_path,
        state.source,
        &NodeKind::Function,
        &title,
        call,
    );

    let callback = test_call_callback(args);
    let is_async = callback.is_some_and(|cb| TypeScriptExtractor::has_child_kind(cb, "async"));
    let metrics =
        callback.map_or_default(|cb| count_complexity(cb, &TYPESCRIPT_COMPLEXITY, state.source));

    let call_text = state.node_text(call);
    let signature = truncate_title(call_text.lines().next().unwrap_or_default());

    let graph_node = Node {
        id: id.clone(),
        kind: NodeKind::Function,
        name: title.clone(),
        qualified_name,
        file_path: state.file_path.clone(),
        start_line,
        attrs_start_line: start_line,
        end_line,
        start_column,
        end_column,
        signature: Some(signature),
        docstring: None,
        visibility: Visibility::Pub,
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

    // `it.todo('x')` and other callback-less forms have no inline body, but
    // their arguments are still evaluated: `it('x', helper)` passes a value
    // and `test('x', wrap(async () => run()))` calls through a wrapper.
    let Some(callback) = callback else {
        TypeScriptExtractor::extract_call_sites(state, args, &id);
        return;
    };

    state.node_stack.push((title, id.clone()));
    if let Some(body) = find_direct_child_by_kind(callback, "statement_block") {
        visit_test_body(state, body, &id);
    } else {
        // Expression-bodied callback: `it('x', () => foo())`.
        TypeScriptExtractor::extract_call_sites(state, callback, &id);
    }
    state.node_stack.pop();
}

/// Whether a statement becomes graph symbols that own every call site inside
/// it: a helper function or a class, whose methods and field initializers
/// own their calls. Attributing them again to the test would double-count.
fn defines_own_callable(stmt: TsNode<'_>) -> bool {
    matches!(
        stmt.kind(),
        "function_declaration"
            | "generator_function_declaration"
            | "class_declaration"
            | "abstract_class_declaration"
    )
}

/// Walk the statement block of a test callback: recurse into nested
/// test-framework calls, and for every other statement both register nested
/// declarations (helpers/consts) AND attribute call sites to `test_id`.
fn visit_test_body(state: &mut ExtractionState<'_>, body: TsNode<'_>, test_id: &str) {
    let mut cursor = body.walk();
    if !cursor.goto_first_child() {
        return;
    }
    loop {
        let stmt = cursor.node();
        if stmt.kind() == "expression_statement"
            && let Some(call) = find_direct_child_by_kind(stmt, "call_expression")
            && is_test_framework_call(state, call)
        {
            // Nested describe/it. Recurse as its own test node.
            visit_test_call(state, call);
        } else if matches!(stmt.kind(), "lexical_declaration" | "variable_declaration") {
            // An arrow helper owns its body's calls; setup initializers
            // (`const rows = build()`) map the test to what it exercises.
            TypeScriptExtractor::visit_lexical_declaration(state, stmt, Some(test_id));
        } else {
            // Declarations inside describe (helpers, nested classes) become
            // their own nodes; setup calls and assertions belong to the test.
            TypeScriptExtractor::visit_node(state, stmt);
            if !defines_own_callable(stmt) {
                TypeScriptExtractor::extract_call_sites(state, stmt, test_id);
            }
        }
        if !cursor.goto_next_sibling() {
            break;
        }
    }
}
