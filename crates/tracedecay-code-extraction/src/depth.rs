//! One nesting limit for every extractor.
//!
//! Extractors walk syntax recursively, and generated code can nest thousands
//! of levels deep, so an unbounded tree overflows the stack and ends the
//! process. Trees are cut here, before any extractor sees them. A subtree past
//! the limit is parsed again as a single literal of the same bytes, which keeps
//! every other declaration and every source position.

use std::borrow::Cow;
use std::ops::Range;

use tree_sitter::Tree;

/// Levels an extractor may be asked to walk. People write a few dozen.
pub const MAX_TREE_DEPTH: usize = 1_000;

/// Stack for a thread that extracts. At the limit the Rust extractor uses
/// close to 3 MiB, more than a default worker has. Only the pages a thread
/// touches are ever backed by memory.
pub const EXTRACTION_STACK_BYTES: usize = 16 * 1024 * 1024;

/// The Markdown grammar saves its open quotes and list items in a fixed buffer
/// of 254 entries and writes past it without a check.
const MAX_MARKDOWN_BLOCKS: usize = 200;

/// The text to parse with `language_key`: `source` itself, or a copy of the
/// same shape without the lines its grammar cannot hold.
pub(crate) fn within_grammar<'a>(language_key: &str, source: &'a str) -> Cow<'a, str> {
    if language_key != "markdown" {
        return Cow::Borrowed(source);
    }
    let mut text: Option<Vec<u8>> = None;
    let mut open = 0;
    let mut start = 0;
    for line in source.split_inclusive('\n') {
        let content = line.trim_end_matches(['\r', '\n']).len();
        // Every quote and list marker at the head of a line can open a block.
        // Blocks opened above stay open below a marker or two columns each.
        let (mut markers, mut columns) = (0, 0);
        let mut head = line.bytes().peekable();
        while let Some(byte) = head.next() {
            match byte {
                b' ' => columns += 1,
                b'\t' => columns += 4,
                b'>' => markers += 1,
                b'0'..=b'9' => {}
                // A list marker ends at a blank. `-----` is a rule.
                b'-' | b'+' | b'*' | b'.' | b')'
                    if head.peek().is_none_or(u8::is_ascii_whitespace) =>
                {
                    markers += 1;
                }
                _ => break,
            }
        }
        let blocks = markers + open.min(columns / 2);
        if blocks > MAX_MARKDOWN_BLOCKS {
            text.get_or_insert_with(|| source.as_bytes().to_vec())[start..start + content]
                .fill(b' ');
        } else if content > 0 {
            open = blocks;
        }
        start += line.len();
    }
    match text {
        Some(text) => Cow::Owned(String::from_utf8_lossy(&text).into_owned()),
        None => Cow::Borrowed(source),
    }
}

/// Whether some node of `tree` lies past [`MAX_TREE_DEPTH`].
pub(crate) fn is_too_deep(tree: &Tree) -> bool {
    !owners_of_deep_nodes(tree, 0).is_empty()
}

/// Return `tree`, or a parse of `source` without its deepest parts and `true`.
pub(crate) fn limit<E>(
    source: &str,
    mut tree: Tree,
    mut parse: impl FnMut(&str) -> Result<Tree, E>,
) -> Result<(Tree, bool), E> {
    let mut text = source.as_bytes().to_vec();
    // A grammar can answer the literal with another deep tree. Then the whole
    // top-level item goes, and at last the whole file.
    for level in [MAX_TREE_DEPTH, 1, 0] {
        let deep = owners_of_deep_nodes(&tree, level);
        if deep.is_empty() {
            return Ok((tree, level != MAX_TREE_DEPTH));
        }
        for range in deep {
            let start = range.start;
            for byte in &mut text[range] {
                if !matches!(byte, b'\r' | b'\n') {
                    *byte = b' ';
                }
            }
            // A number stands in an expression, a statement and most types.
            if level == MAX_TREE_DEPTH && text[start] == b' ' {
                text[start] = b'0';
            }
        }
        // Nodes begin and end on character boundaries, so this stays UTF-8.
        tree = parse(&String::from_utf8_lossy(&text))?;
    }
    Ok((tree, true))
}

/// The ancestors at `level` of every node past the limit, in source order.
fn owners_of_deep_nodes(tree: &Tree, level: usize) -> Vec<Range<usize>> {
    let mut owners = Vec::new();
    let mut owner = 0..0;
    let mut cursor = tree.walk();
    let mut depth = 0;
    loop {
        if depth == level {
            owner = cursor.node().byte_range();
        }
        if depth < MAX_TREE_DEPTH {
            if cursor.goto_first_child() {
                depth += 1;
                continue;
            }
        } else if cursor.node().child_count() > 0 && owners.last() != Some(&owner) {
            owners.push(owner.clone());
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return owners;
            }
            depth -= 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_MARKDOWN_BLOCKS, within_grammar};

    #[test]
    fn markdown_loses_only_the_lines_its_grammar_cannot_hold() {
        let rule = format!("Title\n{}\n", "-".repeat(400));
        let code = format!("- a\n{}deep code\n", " ".repeat(900));
        let nested = "> ".repeat(MAX_MARKDOWN_BLOCKS) + "a\n";
        for kept in [&rule, &code, &nested] {
            assert_eq!(within_grammar("markdown", kept), kept.as_str());
        }
        let quotes = ">".repeat(MAX_MARKDOWN_BLOCKS + 1);
        let source = format!("# Before\r\n{quotes} \u{e9}\r\n# After\r\n");
        let read = within_grammar("markdown", &source);
        assert_eq!(read.len(), source.len());
        assert!(read.starts_with("# Before\r\n ") && read.ends_with("\r\n# After\r\n"));
        assert!(!read.contains('>'));
        assert_eq!(within_grammar("python", &source), source);
        // A list can also nest one line at a time.
        let steps = (0..400).fold(String::new(), |list, level| {
            list + &"  ".repeat(level) + "- a\n"
        });
        let kept = within_grammar("markdown", &steps).matches('-').count();
        assert!(
            (MAX_MARKDOWN_BLOCKS / 2..=MAX_MARKDOWN_BLOCKS).contains(&kept),
            "{kept}"
        );
    }
}
