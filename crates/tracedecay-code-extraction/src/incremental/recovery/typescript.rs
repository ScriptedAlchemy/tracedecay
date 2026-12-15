//! TypeScript recovery for a generic call signature that follows another call
//! signature in an interface, separated only by a line break.
//!
//! ```ts
//! interface ParseBody {
//!   <T>(request: Request): Promise<T>
//!   <U>(request: Request): Promise<U>
//! }
//! ```
//!
//! The pinned grammar treats `Promise<T>` followed by a newline and `<` as an
//! unfinished type, closes the interface body with a MISSING `}`, and leaves
//! the next signature and the real `}` in an ERROR node at the enclosing
//! level. Spelling the member separator the language already allows (`;`)
//! parses cleanly. The `;` replaces the first indentation byte of the line
//! that starts the next signature, so the byte length and every line ending
//! stay as they were.

use tree_sitter::{Node, Tree};

pub(super) fn repair(source: &str, tree: &Tree, output: &mut [u8]) -> bool {
    let mut changed = false;
    let mut cursor = tree.walk();
    loop {
        let node = cursor.node();
        if node.is_missing() {
            if let Some(error) = overload_error(node) {
                changed |= separate(
                    source.as_bytes(),
                    output,
                    node.end_byte(),
                    error.start_byte(),
                );
                // Additional signatures can be siblings inside the first
                // return type's error. Collect them before the single retry.
                if let Some(rest) = error
                    .child(2)
                    .and_then(|ty| ty.child(1))
                    .filter(|n| n.is_error())
                {
                    let mut children = rest.walk();
                    for params in rest.children(&mut children) {
                        if params.kind() == "}" {
                            break;
                        }
                        if params.kind() == "type_parameters"
                            && let Some(previous) = params.prev_sibling()
                            && let Some(args) = params.next_sibling()
                            && args.kind() == "formal_parameters"
                            && args.next_sibling().is_some_and(|n| n.kind() == ":")
                        {
                            changed |= separate(
                                source.as_bytes(),
                                output,
                                previous.end_byte(),
                                params.start_byte(),
                            );
                        }
                    }
                }
            }
        } else if node.has_error() && !node.is_error() && cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return changed;
            }
        }
    }
}

/// Accepts a MISSING `}` that closes an interface body right after a call
/// signature with a return type, when the very next thing is an ERROR node
/// holding another generic call signature (type parameters, parameters,
/// return type) on a later line.
fn overload_error(missing: Node<'_>) -> Option<Node<'_>> {
    if missing.kind() != "}" {
        return None;
    }
    let body = missing.parent()?;
    let signature = missing.prev_sibling()?;
    let last = signature.child(signature.child_count().checked_sub(1)?)?;
    if body.kind() != "interface_body"
        || signature.kind() != "call_signature"
        || signature.end_byte() != missing.start_byte()
        || last.kind() != "type_annotation"
    {
        return None;
    }
    // Climb to the outermost node that ends where the body was cut off, for
    // example an `export_statement` around the interface declaration.
    let mut owner = body;
    while let Some(parent) = owner.parent() {
        if parent.end_byte() != missing.start_byte() {
            break;
        }
        owner = parent;
    }
    let error = owner.next_sibling()?;
    if !error.is_error()
        || error.child(0)?.kind() != "type_parameters"
        || error.child(0)?.start_byte() != error.start_byte()
        || error.child(1)?.kind() != "formal_parameters"
        || error.child(2)?.kind() != "type_annotation"
    {
        return None;
    }
    Some(error)
}

fn separate(source: &[u8], output: &mut [u8], start: usize, end: usize) -> bool {
    let gap = &source[start..end];
    let Some(newline) = gap.iter().rposition(|&b| b == b'\n') else {
        return false;
    };
    let byte = start + newline + 1;
    if byte >= end
        || !matches!(source[byte], b' ' | b'\t')
        || !gap
            .iter()
            .all(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
    {
        return false;
    }
    output[byte] = b';';
    true
}
