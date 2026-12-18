use std::ops::Range;

use tree_sitter::{Node, Tree};

pub(super) fn repair(source: &str, tree: &Tree, output: &mut [u8]) -> bool {
    let mut cursor = tree.walk();
    let mut changed = false;
    loop {
        let node = cursor.node();
        if node.is_error() {
            if let Some(range) = initializer_include(source, node) {
                output[range].fill(b' ');
                changed = true;
            }
        } else if node.has_error() && cursor.goto_first_child() {
            continue;
        }

        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return changed;
            }
        }
    }
}

fn initializer_include(source: &str, error: Node<'_>) -> Option<Range<usize>> {
    // The grammar already recognizes the header literal as an initializer child.
    // Blanking the directive token keeps the header and every surrounding span.
    if error.parent()?.kind() != "initializer_list"
        || error.child_count() != 1
        || error.child(0)?.kind() != "#include"
    {
        return None;
    }

    let range = error.byte_range();
    let directive = source[range.clone()].strip_prefix('#')?;
    if directive.trim_start_matches([' ', '\t']) != "include" {
        return None;
    }

    let literal = error.next_sibling()?;
    if literal.kind() != "string_literal"
        || !source[range.end..literal.start_byte()]
            .trim_matches([' ', '\t'])
            .is_empty()
    {
        return None;
    }
    let header = source[literal.byte_range()]
        .strip_prefix('"')?
        .strip_suffix('"')?;
    if header.is_empty()
        || header
            .bytes()
            .any(|byte| byte.is_ascii_control() || matches!(byte, b'\\' | b'"'))
    {
        return None;
    }

    let line_start = range.start - error.start_position().column;
    let suffix = source[literal.end_byte()..].trim_start_matches([' ', '\t']);
    if !(suffix.starts_with('\n') || suffix.starts_with("\r\n"))
        || !source[line_start..range.start]
            .trim_matches([' ', '\t'])
            .is_empty()
    {
        return None;
    }
    if let Some(previous) = source[..line_start].strip_suffix('\n') {
        let previous = previous.trim_end_matches([' ', '\t', '\r']);
        if previous.ends_with('\\') || previous.ends_with("??/") {
            return None;
        }
    }
    Some(range)
}
