//! One nesting limit for every extractor.
//!
//! Extractors walk syntax recursively, and generated code can nest thousands
//! of levels deep, so an unbounded tree overflows the stack and ends the
//! process. Blood cuts each tree here, before any extractor sees it.

/// Levels an extractor may be asked to walk. People write a few dozen.
pub const MAX_TREE_DEPTH: usize = 1_000;

/// Stack for a thread that extracts. At the limit the Rust extractor uses
/// close to 3 MiB, more than a default worker has. Only the pages a thread
/// touches are ever backed by memory.
pub const EXTRACTION_STACK_BYTES: usize = 16 * 1024 * 1024;

#[cfg(all(test, any(feature = "medium-grammars", feature = "large-grammars")))]
mod tests {
    use std::cell::Cell;

    use super::MAX_TREE_DEPTH;
    use crate::incremental::{ParseGrammar, ParsePartialReason, native, parse_fresh};
    use crate::syntax::read_syntax;
    use crate::ts_provider::rust_grammar;

    const RUST: ParseGrammar<'_> = ParseGrammar::new("rust", rust_grammar::LANGUAGE);

    #[test]
    fn a_cut_keeps_every_offset_and_the_declarations_beside_it() {
        let nested = format!(
            "{}1{}",
            "(".repeat(MAX_TREE_DEPTH),
            ")".repeat(MAX_TREE_DEPTH)
        );
        let item = format!("fn deep() {{\r\n    let α = {nested};\r\n}}");
        let source = format!("{item}\r\nfn after() {{}}\r\n");
        let tree = parse_fresh(RUST, "rust", &source).unwrap();
        let root = tree.root_node();
        assert!(!root.has_error());
        assert_eq!(root.end_byte(), source.len());
        let spans: Vec<_> = (0..root.named_child_count() as u32)
            .map(|index| root.named_child(index).unwrap())
            .map(|node| (node.kind(), node.start_byte(), node.start_position().row))
            .collect();
        assert_eq!(
            spans,
            [
                ("function_item", 0, 0),
                ("function_item", item.len() + 2, 3)
            ]
        );
    }

    /// Recovering from errors is most of the work in a malformed file, and
    /// what is left after the cut must not repeat it.
    #[test]
    fn cutting_a_deep_part_costs_little_beside_the_first_parse() {
        let shapes = [("{-", " x ", "-}", 1_000), ("(", "1", " + 1)", 3_000)];
        for (open, inner, close, levels) in shapes {
            let source = format!(
                "fn deep() {{ let a = {}{inner}{}; }}\nfn after() {{ b(); }}\n",
                open.repeat(levels),
                close.repeat(levels)
            );
            let polls = Cell::new(0u32);
            let count = || {
                polls.set(polls.get() + 1);
                true
            };
            // A syntax read makes the same first parse and never cuts it.
            read_syntax(Some(("rust", &source)), &count).expect("syntax");
            let first = polls.replace(0);
            let (_, cut) = native::parse(RUST, "rust", &source, Some(&count)).expect("parse");
            assert_eq!(cut, Some(ParsePartialReason::NestedTooDeeply));
            let whole = polls.get();
            assert!(
                whole * 2 <= first * 3,
                "{open}: {first} polls, then {whole}"
            );
        }
    }
}
