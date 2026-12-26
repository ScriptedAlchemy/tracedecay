//! Module reachability evidence from an already parsed source tree.

use tree_sitter::Node as TsNode;

use crate::traversal::find_direct_child_by_kind;

/// The syntax that names a module, without claiming that it always executes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TypeScriptModuleReferenceKind {
    Static,
    Require,
    DynamicImport,
}

/// ESM source clauses and TypeScript's import-equals form share the same
/// literal authority. The latter nests its source below the statement.
pub(super) fn module_source_node(node: TsNode<'_>) -> Option<TsNode<'_>> {
    node.child_by_field_name("source").or_else(|| {
        find_direct_child_by_kind(node, "import_require_clause")
            .and_then(|clause| clause.child_by_field_name("source"))
    })
}

/// Only direct `require(...)` and `import(...)` syntax names a module here.
/// An absent/nonliteral argument remains an expression, not an empty literal.
pub(super) fn module_call<'tree>(
    source: &[u8],
    node: TsNode<'tree>,
) -> Option<(TypeScriptModuleReferenceKind, Option<TsNode<'tree>>)> {
    if node.kind() != "call_expression" {
        return None;
    }
    let callee = node.child_by_field_name("function")?;
    let kind = match (callee.kind(), callee.utf8_text(source).ok()?) {
        ("identifier", "require") => TypeScriptModuleReferenceKind::Require,
        ("import", "import") => TypeScriptModuleReferenceKind::DynamicImport,
        _ => return None,
    };
    let argument = node
        .child_by_field_name("arguments")
        .filter(|arguments| arguments.kind() == "arguments")
        .and_then(|arguments| {
            let mut cursor = arguments.walk();
            arguments
                .named_children(&mut cursor)
                .find(|child| !child.is_extra())
        });
    Some((kind, argument))
}

#[cfg(test)]
mod tests {}
