//! One malformed line can leave the grammar without a single definition.
use tree_sitter::{Node, Tree};

/// Blank the first malformed line of a file whose recovery found no structure.
pub(super) fn repair(source: &str, tree: &Tree, output: &mut [u8]) -> bool {
    let root = tree.root_node();
    if !root.is_error() && !(root.child_count() == 1 && root.child(0).is_some_and(|n| n.is_error()))
    {
        return false;
    }
    let Some(error) = first_innermost_error(root) else {
        return false;
    };
    let at = error.start_byte();
    let start = source[..at].rfind('\n').map_or(0, |end| end + 1);
    let end = source[at..].find('\n').map_or(source.len(), |end| at + end);
    // The retry accepts only substitutions of ASCII.
    let line = &mut output[start..end];
    if !line.is_ascii() {
        return false;
    }
    for byte in line {
        if *byte != b'\r' {
            *byte = b' ';
        }
    }
    true
}

fn first_innermost_error(root: Node<'_>) -> Option<Node<'_>> {
    let mut found = None;
    let mut cursor = root.walk();
    loop {
        let node = cursor.node();
        if node.is_error() {
            found = Some(node);
        }
        // Enter only what holds the first error, so the last one found is innermost.
        if node.has_error() && cursor.goto_first_child() {
            while !cursor.node().has_error() {
                if !cursor.goto_next_sibling() {
                    return found;
                }
            }
            continue;
        }
        return found;
    }
}
