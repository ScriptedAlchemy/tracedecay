//! Recover C++ spellings that the bundled grammar rejects. Each edit changes
//! only the rejected token, so every declaration and call keeps its name.
use super::macros::macro_name;
use tree_sitter::{Node, Tree};

/// Scopes where a declaration or a statement macro can stand alone.
const SCOPES: [&str; 7] = [
    "translation_unit",
    "declaration_list",
    "preproc_if",
    "preproc_ifdef",
    "preproc_else",
    "preproc_elif",
    "preproc_elifdef",
];

/// Keywords that open a type specifier. Passed as a name to a test macro, as
/// in `TEST(suite, enum) { ... }`, they stop the grammar from reading a
/// definition.
const TYPE_KEYWORDS: [&str; 5] = ["class", "enum", "struct", "typename", "union"];

/// Byte substitutions for one recovered site, applied together or not at all.
type Edit = Vec<(usize, u8)>;

pub(super) fn repair(source: &str, tree: &Tree, output: &mut [u8]) -> bool {
    let original = source.as_bytes();
    let mut changed = false;
    let mut cursor = tree.walk();
    loop {
        let node = cursor.node();
        let edit = match node.kind() {
            "#if" | "#elif" => header_arguments(source, node),
            // A branch orphaned by an earlier error reads as an unknown directive.
            "preproc_call" => child(node, 0, "preproc_directive")
                .filter(|d| {
                    source[d.byte_range()]
                        .strip_prefix('#')
                        .is_some_and(|name| matches!(name.trim_start(), "if" | "elif"))
                })
                .and_then(|d| header_arguments(source, d)),
            "using_declaration" => using_typename(source, node),
            "expression_statement" => keyword_arguments(source, node),
            "init_declarator" => deleted_function(node),
            "ERROR" => negated_constraint(source, node).or_else(|| statement_macro(source, node)),
            _ => None,
        };
        // Inspect the original tree throughout and preserve prior wrapper edits.
        if let Some(edit) = edit
            && !edit.is_empty()
            && edit.iter().all(|&(at, _)| output[at] == original[at])
        {
            for (at, byte) in edit {
                output[at] = byte;
            }
            changed = true;
        }
        if node.has_error() && cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return changed;
            }
        }
    }
}

fn child<'tree>(node: Node<'tree>, index: u32, kind: &str) -> Option<Node<'tree>> {
    node.child(index).filter(|c| c.kind() == kind)
}

fn blank(node: Node<'_>) -> Edit {
    node.byte_range().map(|at| (at, b' ')).collect()
}

fn in_scope(node: Node<'_>) -> bool {
    node.parent().is_some_and(|p| SCOPES.contains(&p.kind()))
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

// `__has_include(<version>)` and its wrapper macros take a header name, which
// a conditional expression cannot hold. Spell it as an identifier.
fn header_arguments(source: &str, directive: Node<'_>) -> Option<Edit> {
    let start = directive.end_byte();
    let line = source[start..].split('\n').next()?.as_bytes();
    if line.trim_ascii_end().ends_with(b"\\") {
        return None;
    }
    let mut edit = Vec::new();
    for open in (0..line.len()).filter(|&i| line[i] == b'(') {
        let callee = line[..open]
            .iter()
            .rev()
            .take_while(|&&b| is_word(b))
            .count();
        if callee == 0 || line[open - callee].is_ascii_digit() {
            continue;
        }
        let name = &line[open - callee..open];
        if name != b"__has_include" && name != b"HAS_INCLUDE" && !name.ends_with(b"_HAS_INCLUDE") {
            continue;
        }
        let lead = line[open + 1..]
            .iter()
            .take_while(|&&b| matches!(b, b' ' | b'\t'))
            .count();
        let less = open + 1 + lead;
        if line.get(less) != Some(&b'<') {
            continue;
        }
        let path = line[less + 1..]
            .iter()
            .take_while(|&&b| is_word(b) || matches!(b, b'.' | b'/' | b'-' | b'+'))
            .count();
        let greater = less + 1 + path;
        if path == 0 || line.get(greater) != Some(&b'>') {
            continue;
        }
        let close = line[greater + 1..]
            .iter()
            .find(|&&b| !matches!(b, b' ' | b'\t'));
        if close != Some(&b')') {
            continue;
        }
        edit.push((start + less, b' '));
        for (offset, &byte) in line[less + 1..greater].iter().enumerate() {
            if !is_word(byte) || (offset == 0 && byte.is_ascii_digit()) {
                edit.push((start + less + 1 + offset, b'_'));
            }
        }
        edit.push((start + greater, b' '));
    }
    Some(edit)
}

// `using typename Base::type;` names a dependent type the grammar has no rule
// for. Recovery reads `typename` either as an ERROR, or as a namespace
// qualifier with the base name in an ERROR.
fn using_typename(source: &str, node: Node<'_>) -> Option<Edit> {
    child(node, 0, "using")?;
    let next = node.child(1)?;
    let keyword = if next.is_error() {
        next.next_sibling()
            .filter(|n| n.kind() == "qualified_identifier")
            .map(|_| next)
    } else if next.kind() == "qualified_identifier"
        && child(next, 2, "::").is_some()
        && next.child(1).is_some_and(|base| {
            base.is_error() && base.child_count() == 1 && child(base, 0, "identifier").is_some()
        })
    {
        child(next, 0, "namespace_identifier")
    } else {
        None
    }?;
    (&source[keyword.byte_range()] == "typename").then(|| blank(keyword))
}

// A test macro whose name argument is a type keyword reads as a call missing
// its `;`, followed by a free block. Rename only the keyword argument.
fn keyword_arguments(source: &str, statement: Node<'_>) -> Option<Edit> {
    let call = child(statement, 0, "call_expression")?;
    let end = child(statement, 1, ";")?;
    if !end.is_missing()
        || statement.child_count() != 2
        || !in_scope(statement)
        || statement.next_sibling()?.kind() != "compound_statement"
        || call.child_by_field_name("function")?.kind() != "identifier"
    {
        return None;
    }
    let function = &source[call.child_by_field_name("function")?.byte_range()];
    if !macro_name(function) || !function.split('_').any(|word| word == "TEST") {
        return None;
    }
    let arguments = call.child_by_field_name("arguments")?;
    let mut cursor = arguments.walk();
    let names: Vec<_> = arguments.named_children(&mut cursor).collect();
    if names.len() != 2 || names.iter().any(|n| n.kind() != "identifier") {
        return None;
    }
    Some(
        names
            .iter()
            .filter(|n| TYPE_KEYWORDS.contains(&&source[n.byte_range()]))
            .map(|n| (n.start_byte(), b'_'))
            .collect(),
    )
}

// The grammar accepts `= delete` only on members. At namespace scope it reads
// a delete expression with a missing operand. The plain declaration remains.
fn deleted_function(node: Node<'_>) -> Option<Edit> {
    let assign = child(node, 1, "=")?;
    let value = child(node, 2, "delete_expression")?;
    let keyword = child(value, 0, "delete")?;
    (node.child_count() == 3
        && value.child_count() == 2
        && value.child(1)?.is_missing()
        && child(node, 0, "function_declarator").is_some()
        && node.parent()?.kind() == "declaration"
        && node.next_sibling()?.kind() == ";")
        .then(|| blank(assign).into_iter().chain(blank(keyword)).collect())
}

// `template <typename T, ENABLE_IF(!cond)>`: the grammar reads the macro as a
// parameter type with an abstract declarator, where `!` cannot start a parameter.
fn negated_constraint(source: &str, node: Node<'_>) -> Option<Edit> {
    let mut cursor = node.walk();
    if node.child_count() == 0 || !node.children(&mut cursor).all(|c| c.kind() == "!") {
        return None;
    }
    let list = node.parent().filter(|p| p.kind() == "parameter_list")?;
    let declarator = list.parent()?;
    let parameter = declarator.parent()?;
    let name = &source[child(parameter, 0, "type_identifier")?.byte_range()];
    (macro_name(name)
        && (name == "ENABLE_IF" || name.ends_with("_ENABLE_IF"))
        && node.prev_sibling()?.kind() == "("
        && node.next_sibling()?.kind() == "parameter_declaration"
        && matches!(
            declarator.kind(),
            "abstract_function_declarator" | "function_declarator"
        )
        && parameter.kind() == "parameter_declaration"
        && parameter.parent()?.kind() == "template_parameter_list")
        .then(|| blank(node))
}

// Only recognize a diagnostic pragma wrapper with the full directive
// shape. Treating arbitrary macro errors as directives could hide calls.
fn statement_macro(source: &str, node: Node<'_>) -> Option<Edit> {
    let name = child(node, 0, "identifier")?;
    child(node, 1, "(")?;
    let directive = child(node, 2, "parameter_declaration")?;
    let flag = child(node, 3, "string_literal")?;
    child(node, 4, ")")?;
    let text = &source[name.byte_range()];
    let line_start = node.start_byte() - node.start_position().column;
    let rest = source[node.end_byte()..].split('\n').next()?;
    (in_scope(node)
        && node.child_count() == 5
        && !directive.has_error()
        && !flag.has_error()
        && node.start_position().row == node.end_position().row
        && macro_name(text)
        && text.split('_').any(|word| word == "PRAGMA")
        && matches!(
            &source[directive.byte_range()],
            "diagnostic ignored" | "diagnostic warning" | "diagnostic error"
        )
        && source[flag.byte_range()].starts_with("\"-W")
        && source[line_start..node.start_byte()].trim().is_empty()
        && rest.trim().is_empty())
    .then(|| vec![(name.start_byte(), b'#')])
}
