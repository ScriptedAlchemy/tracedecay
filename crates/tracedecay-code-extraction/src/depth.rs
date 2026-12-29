//! One nesting limit for every extractor.
//!
//! Extractors walk syntax recursively, and generated code can nest thousands
//! of levels deep, so an unbounded tree overflows the stack and ends the
//! process. Trees are cut here, before any extractor sees them. A subtree past
//! the limit is parsed again as a single literal of the same bytes, which keeps
//! every other declaration and every source position.

use tree_sitter::{Tree, TreeCursor, ffi::TSTreeCursor};

use crate::incremental::ParseError;

/// Levels an extractor may be asked to walk. People write a few dozen.
pub const MAX_TREE_DEPTH: usize = 1_000;

/// Stack for a thread that extracts. At the limit the Rust extractor uses
/// close to 3 MiB, more than a default worker has. Only the pages a thread
/// touches are ever backed by memory.
pub const EXTRACTION_STACK_BYTES: usize = 16 * 1024 * 1024;

unsafe extern "C" {
    fn td_syntax_depth(
        cursor: *mut TSTreeCursor,
        max_depth: u64,
        pass: u32,
        text: *mut u8,
        len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[repr(u32)]
enum DepthPass {
    Probe = 0,
    Subtree = 1,
    Item = 2,
    Root = 3,
}

fn walk_depth(tree: &Tree, pass: DepthPass, text: &mut [u8]) -> Result<bool, ParseError> {
    let mut cursor = tree.walk().into_raw();
    // SAFETY: the tree, cursor and text outlive this synchronous call. Blood
    // retains none of them and Rust reclaims the cursor on every return.
    let (status, trap) = unsafe {
        let status = td_syntax_depth(
            &mut cursor,
            MAX_TREE_DEPTH as u64,
            pass as u32,
            text.as_mut_ptr(),
            text.len(),
        );
        let trap = blood_last_trap_code();
        drop(TreeCursor::from_raw(cursor));
        (status, trap)
    };
    match (status, trap) {
        (1, 0) => Ok(false),
        (2, 0) => Ok(true),
        _ => Err(ParseError::DepthWalkFailed { status, trap }),
    }
}

/// Whether some node of `tree` lies past [`MAX_TREE_DEPTH`].
pub(crate) fn is_too_deep(tree: &Tree) -> Result<bool, ParseError> {
    walk_depth(tree, DepthPass::Probe, &mut [])
}

/// Return `tree`, or a parse of `source` without its deepest parts and `true`.
pub(crate) fn limit(
    source: &str,
    mut tree: Tree,
    mut parse: impl FnMut(&str) -> Result<Tree, ParseError>,
) -> Result<(Tree, bool), ParseError> {
    if !is_too_deep(&tree)? {
        return Ok((tree, false));
    }

    let mut text = source.as_bytes().to_vec();
    // A grammar can answer the literal with another deep tree. Then the whole
    // top-level item goes, and at last the whole file.
    for pass in [DepthPass::Subtree, DepthPass::Item, DepthPass::Root] {
        if !walk_depth(&tree, pass, &mut text)? {
            return Ok((tree, true));
        }
        let masked =
            std::str::from_utf8(&text).map_err(|_| ParseError::PreparedSourceShapeMismatch)?;
        tree = parse(masked)?;
    }
    Ok((tree, true))
}

#[cfg(test)]
mod tests {
    use std::ops::ControlFlow;

    use tree_sitter::{ParseOptions, Parser, Tree};

    use super::DepthPass;
    use crate::incremental::ParseError;

    fn deep_tree() -> (String, Tree) {
        let nested = format!(
            "{}1{}",
            "(".repeat(super::MAX_TREE_DEPTH),
            ")".repeat(super::MAX_TREE_DEPTH)
        );
        let item = format!("fn deep() {{\r\n    let α = {nested};\r\n}}");
        let source = format!("{item}\r\nfn after() {{}}\r\n");
        let mut parser = Parser::new();
        parser
            .set_language(&crate::ts_provider::try_language("rust").unwrap())
            .unwrap();
        let tree = parser.parse(&source, None).unwrap();
        (source, tree)
    }

    #[test]
    fn wider_cuts_preserve_line_endings_and_mask_only_the_selected_owners() {
        let (source, tree) = deep_tree();
        let sibling = "\r\nfn after() {}\r\n";
        let boundary = source.len() - sibling.len();
        let mut text = source.as_bytes().to_vec();
        assert!(super::walk_depth(&tree, DepthPass::Item, &mut text).unwrap());
        assert_eq!(&text[boundary..], sibling.as_bytes());
        assert!(
            text[..boundary]
                .iter()
                .all(|byte| matches!(byte, b' ' | b'\r' | b'\n'))
        );
        assert!(super::walk_depth(&tree, DepthPass::Root, &mut text).unwrap());
        for (before, after) in source.bytes().zip(text) {
            assert_eq!(
                after,
                if matches!(before, b'\r' | b'\n') {
                    before
                } else {
                    b' '
                }
            );
        }
    }

    #[test]
    fn a_short_repair_buffer_rejects_the_walk_and_leaves_the_tree_readable() {
        let (_, tree) = deep_tree();
        let mut short = *b"x";
        assert!(matches!(
            super::walk_depth(&tree, DepthPass::Subtree, &mut short),
            Err(ParseError::DepthWalkFailed { status: 0, trap: 0 })
        ));
        assert_eq!(short, *b"x");
        assert!(super::is_too_deep(&tree).unwrap());
    }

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
                    .ok_or(ParseError::ParseFailed);
                steps.push(count);
                tree
            };
            let tree = parse(&source).expect("parse");
            let (tree, cut) = super::limit(&source, tree, &mut parse).expect("limit");
            assert!(
                cut && !super::is_too_deep(&tree).expect("depth check"),
                "{open}"
            );
            let (first, again) = (steps[0], steps[1..].iter().sum::<u32>());
            assert!(again * 2 <= first, "{open}: {first} steps, then {again}");
        }
    }
}
