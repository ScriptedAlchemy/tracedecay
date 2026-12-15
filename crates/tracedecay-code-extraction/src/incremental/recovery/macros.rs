//! Recover declaration and exception macros that the C++ grammar reads as types.
use tree_sitter::{Node, Tree};

pub(super) fn repair(source: &str, tree: &Tree, output: &mut [u8]) -> bool {
    let mut changed = false;
    let mut scopes = vec![tree.root_node()];
    while let Some(scope) = scopes.pop() {
        let mut opening = None;
        let mut cursor = scope.walk();
        let mut items = scope.named_children(&mut cursor).peekable();
        while let Some(item) = items.next() {
            match item.kind() {
                "preproc_if" | "preproc_ifdef" | "preproc_else" | "preproc_elif"
                    if item.has_error() =>
                {
                    scopes.push(item);
                }
                "function_definition" if item.has_error() => {
                    if let Some(api) = decoration(source, item) {
                        output[api.byte_range()].fill(b' ');
                        changed = true;
                    }
                    if let Some((attempt, handler)) = items
                        .peek()
                        .and_then(|next| exception_pair(source, item, *next))
                    {
                        replace(output, attempt, b"try");
                        replace(output, handler, b"catch");
                        changed = true;
                    }
                }
                _ => {}
            }

            // Pair markers only among siblings, never across conditional branches.
            let Some(marker) = namespace_marker(source, item) else {
                continue;
            };
            let name = &source[marker.byte_range()];
            if let Some(prefix) = name.strip_suffix("_BEGIN_NAMESPACE") {
                opening = Some((prefix, marker, item));
            } else if let Some((prefix, begin, first)) = opening.take()
                && name.strip_suffix("_END_NAMESPACE") == Some(prefix)
            {
                // The expansion's namespace name is unknown. Don't invent a symbol.
                // Without a separating directive the opening marker takes
                // the return-type slot and the API decoration moves into
                // the following qualified type's error.
                if let Some(api) = wrapped_decoration(source, first, prefix) {
                    output[api.byte_range()].fill(b' ');
                }
                output[begin.byte_range()].fill(b' ');
                output[marker.byte_range()].fill(b' ');
                changed = true;
            }
        }
    }
    changed
}

fn replace(output: &mut [u8], token: Node<'_>, keyword: &[u8]) {
    let bytes = &mut output[token.byte_range()];
    bytes.fill(b' ');
    bytes[..keyword.len()].copy_from_slice(keyword);
}

fn child<'tree>(node: Node<'tree>, index: u32, kind: &str) -> Option<Node<'tree>> {
    node.child(index).filter(|c| c.kind() == kind)
}

pub(super) fn macro_name(name: &str) -> bool {
    name.as_bytes().first().is_some_and(u8::is_ascii_uppercase)
        && name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

fn namespace_marker<'tree>(source: &str, item: Node<'tree>) -> Option<Node<'tree>> {
    let token = item
        .child(0)
        .filter(|t| matches!(t.kind(), "identifier" | "type_identifier"))?;
    let name = source.get(token.byte_range())?;
    let prefix = name
        .strip_suffix("_BEGIN_NAMESPACE")
        .or_else(|| name.strip_suffix("_END_NAMESPACE"))?;
    if !macro_name(prefix)
        || !source[token.start_byte() - token.start_position().column..token.start_byte()]
            .trim()
            .is_empty()
        || !source[token.end_byte()..]
            .split('\n')
            .next()?
            .trim()
            .is_empty()
    {
        return None;
    }

    // A bare marker gets a missing terminator. Before a specialization it
    // consumes "template <>", and before a test macro it becomes a return type.
    match (item.kind(), token.kind()) {
        ("expression_statement", "identifier") if child(item, 1, ";")?.is_missing() => Some(token),
        ("ERROR", "type_identifier") if child(item, 1, "template").is_some() => Some(token),
        ("function_definition" | "declaration", "type_identifier")
            if item.child(1).is_some_and(|child| child.is_error())
                || (name.ends_with("_END_NAMESPACE")
                    && has_displaced_return_after_specifiers(item)) =>
        {
            Some(token)
        }
        ("function_definition", "type_identifier") if name.ends_with("_END_NAMESPACE") => {
            let ident = child(child(item, 1, "function_declarator")?, 0, "identifier")?;
            macro_name(&source[ident.byte_range()]).then_some(token)
        }
        _ => None,
    }
}

// A marker can occupy the type slot while `static`, `inline`, `const`, or
// another specifier is parsed before the real return type. The grammar then
// places the displaced return type in an ERROR immediately before the
// declarator rather than as the marker's second child.
fn has_displaced_return_after_specifiers(item: Node<'_>) -> bool {
    let declarator: Option<u32> = (0..item.child_count()).find(|&index| {
        item.child(index)
            .is_some_and(|child| child.kind() == "function_declarator")
    });
    let Some(declarator) = declarator else {
        return false;
    };
    let Some(error_index) = declarator.checked_sub(1) else {
        return false;
    };
    item.child(error_index)
        .is_some_and(|child| child.is_error())
}

fn wrapped_decoration<'tree>(source: &str, item: Node<'tree>, prefix: &str) -> Option<Node<'tree>> {
    if item.kind() != "function_definition" {
        return None;
    }
    let error = child(item, 1, "ERROR")?;
    let ty = child(error, 0, "qualified_identifier")?;
    let api = child(ty, 0, "namespace_identifier")?;
    let displaced = child(ty, 1, "ERROR")?;
    (source[api.byte_range()].strip_suffix("_API") == Some(prefix)
        && displaced.child_count() == 2
        && &source[displaced.child(0)?.byte_range()] == "const"
        && child(displaced, 1, "identifier").is_some()
        && child(ty, 2, "::").is_some())
    .then_some(api)
}

// An export annotation was parsed as the return type, leaving the real
// qualified return type in an ERROR immediately before the declarator.
fn decoration<'tree>(source: &str, item: Node<'tree>) -> Option<Node<'tree>> {
    let api = child(item, 0, "type_identifier")?;
    let prefix = source[api.byte_range()].strip_suffix("_API")?;
    let index = 1 + u32::from(child(item, 1, "type_qualifier").is_some());
    let error = child(item, index, "ERROR")?;
    let ty = child(error, 0, "qualified_identifier")?;
    (macro_name(prefix) && error.byte_range() == ty.byte_range() && !ty.has_error()).then_some(api)
}

// A missing initializer brace prematurely ends the function at the try
// block's closing brace. The catch-all then parses as a sibling function.
fn exception_pair<'tree>(
    source: &str,
    function: Node<'tree>,
    catch: Node<'tree>,
) -> Option<(Node<'tree>, Node<'tree>)> {
    let body = function.child_by_field_name("body")?;
    let statement = child(body, 1, "expression_statement")?;
    let literal = child(statement, 0, "compound_literal_expression")?;
    let attempt = child(literal, 0, "type_identifier")?;
    let prefix = source[attempt.byte_range()].strip_suffix("_TRY")?;
    let init = child(literal, 1, "initializer_list")?;
    let close = child(init, init.child_count().checked_sub(1)?, "}")?;
    if catch.kind() != "function_definition" {
        return None;
    }
    let declarator = child(catch, 0, "function_declarator")?;
    let handler = child(declarator, 0, "identifier")?;
    let params = child(declarator, 1, "parameter_list")?;
    (close.is_missing()
        && macro_name(prefix)
        && source[handler.byte_range()].strip_suffix("_CATCH") == Some(prefix)
        && &source[params.byte_range()] == "(...)"
        && child(catch, 1, "compound_statement").is_some())
    .then_some((attempt, handler))
}
