//! One nesting limit for every extractor.
//!
//! Extractors walk syntax recursively, and generated code can nest thousands
//! of levels deep, so an unbounded tree overflows the stack and ends the
//! process. Trees are cut here, before any extractor sees them. A subtree past
//! the limit is parsed again as a single literal of the same bytes, which keeps
//! every other declaration and every source position.

use std::ops::Range;

use tree_sitter::Tree;

/// Levels an extractor may be asked to walk. People write a few dozen.
pub const MAX_TREE_DEPTH: usize = 1_000;

/// Stack for a thread that extracts. At the limit the Rust extractor uses
/// close to 3 MiB, more than a default worker has. Only the pages a thread
/// touches are ever backed by memory.
pub const EXTRACTION_STACK_BYTES: usize = 16 * 1024 * 1024;

/// Where a part that is both malformed and too deep is cut. Recovering from the
/// errors in what a deeper cut leaves can take as long as the first parse.
const MALFORMED_DEPTH: usize = 50;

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
/// At the limit itself, a malformed part is owned by a higher ancestor.
fn owners_of_deep_nodes(tree: &Tree, level: usize) -> Vec<Range<usize>> {
    let mut owners = Vec::new();
    let mut owner = 0..0;
    let mut malformed = None;
    let mut cursor = tree.walk();
    let mut depth = 0;
    loop {
        if depth == MALFORMED_DEPTH && level == MAX_TREE_DEPTH {
            let node = cursor.node();
            malformed = node.has_error().then(|| node.byte_range());
        }
        if depth == level {
            owner = malformed
                .clone()
                .unwrap_or_else(|| cursor.node().byte_range());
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
    use std::ops::ControlFlow;

    use tree_sitter::{ParseOptions, Parser};

    /// Recovering from errors is most of the work in a malformed file, and
    /// what is left after the cut must not repeat it.
    #[test]
    fn cutting_a_deep_part_costs_little_beside_the_first_parse() {
        let shapes = [
            ("rust", "{-", " x ", "-}", 1_000),
            ("rust", "(", "1", " + 1)", 3_000),
        ];
        for (language, open, inner, close, levels) in shapes {
            let source = format!(
                "fn deep() {{ let a = {}{inner}{}; }}\nfn after() {{ b(); }}\n",
                open.repeat(levels),
                close.repeat(levels)
            );
            let mut parser = Parser::new();
            parser
                .set_language(&crate::ts_provider::try_language(language).expect("language"))
                .expect("grammar");
            let mut steps = Vec::new();
            let mut parse = |text: &str| {
                let mut count = 0u32;
                let mut progress = |_: &tree_sitter::ParseState| {
                    count += 1;
                    ControlFlow::Continue(())
                };
                let tree = parser
                    .parse_with_options(
                        &mut |offset, _| text.as_bytes().get(offset..).unwrap_or_default(),
                        None,
                        Some(ParseOptions::new().progress_callback(&mut progress)),
                    )
                    .ok_or(());
                steps.push(count);
                tree
            };
            let tree = parse(&source).expect("parse");
            let (tree, cut) = super::limit(&source, tree, &mut parse).expect("limit");
            assert!(cut && !super::is_too_deep(&tree), "{open}");
            let (first, again) = (steps[0], steps[1..].iter().sum::<u32>());
            assert!(again * 2 <= first, "{open}: {first} steps, then {again}");
        }
    }
}
