//! One file's syntax tree as flat rows, for readers that need statement order.
//!
//! The rows come from the same grammar table and recovery as extraction, so a
//! consumer never carries a second parser.

use std::collections::HashMap;

use tree_sitter::TreeCursor;

use crate::incremental::{ParseGrammar, native};
use crate::ts_provider::try_grammar;

/// Numbers per node: kind, field, start byte, end byte, next sibling row.
pub const SYNTAX_COLUMNS: usize = 5;

pub struct SyntaxRows {
    /// Kind and field spellings. Entry 0 is empty and means "no field".
    pub names: Vec<String>,
    /// Preorder rows. The kind column holds `name * 2 + named`. The last
    /// column is the row after this node's subtree.
    pub nodes: Vec<u32>,
}

pub enum SyntaxRead {
    Rows(SyntaxRows),
    /// The tree has more nodes than the caller accepts. No prefix is returned.
    TooLarge,
    /// The caller stopped the read.
    Stopped,
}

struct Names<'tree> {
    ids: HashMap<&'tree str, u32>,
    list: Vec<&'tree str>,
}

impl<'tree> Names<'tree> {
    fn id(&mut self, name: &'tree str) -> u32 {
        *self.ids.entry(name).or_insert_with(|| {
            self.list.push(name);
            self.list.len() as u32 - 1
        })
    }
}

/// Punctuation carries no meaning a reader cannot recover from its parent.
/// Keywords and operators in a field do.
fn kept(cursor: &TreeCursor<'_>) -> bool {
    let node = cursor.node();
    node.is_named()
        || cursor.field_id().is_some()
        || node.kind().starts_with(|c: char| c.is_ascii_alphabetic())
}

/// Parse `source` and flatten its tree. `proceed` is polled while parsing and
/// flattening; returning false stops the read.
pub fn syntax_rows(
    language_key: &str,
    source: &str,
    max_nodes: usize,
    proceed: &dyn Fn() -> bool,
) -> Result<SyntaxRead, String> {
    let recovery = crate::incremental::recovery::Grammar::for_key(language_key);
    let fitted = crate::grammar_limits::fit(recovery, source);
    let source = fitted.as_ref().map_or(source, |fit| fit.text.as_str());
    let grammar = ParseGrammar::new(language_key, try_grammar(language_key)?);
    let parse = |text: &str| {
        native::parse_fragment(grammar, text.as_bytes(), None, Some(proceed))
            .map_err(|error| error.to_string())
    };
    let parsed = parse(source).and_then(|tree| recovery.retry(source, tree, parse));
    let (tree, _) = match parsed {
        Ok(tree) => tree,
        Err(_) if !proceed() => return Ok(SyntaxRead::Stopped),
        Err(error) => return Err(error),
    };

    let mut names = Names {
        ids: HashMap::from([("", 0)]),
        list: vec![""],
    };
    let mut nodes: Vec<u32> = Vec::new();
    let mut open: Vec<Option<usize>> = Vec::new();
    let mut cursor = tree.walk();
    loop {
        if kept(&cursor) {
            let row = nodes.len() / SYNTAX_COLUMNS;
            if row >= max_nodes {
                return Ok(SyntaxRead::TooLarge);
            }
            if row.is_multiple_of(4096) && !proceed() {
                return Ok(SyntaxRead::Stopped);
            }
            let node = cursor.node();
            let kind = if node.is_missing() {
                "MISSING"
            } else {
                node.kind()
            };
            let kind = names.id(kind) * 2 + u32::from(node.is_named());
            let field = cursor.field_name().map_or(0, |name| names.id(name));
            let end = node.end_byte() as u32;
            nodes.extend([kind, field, node.start_byte() as u32, end, 0]);
            open.push(Some(row));
        } else {
            open.push(None);
        }
        if cursor.goto_first_child() {
            continue;
        }
        loop {
            if let Some(row) = open.pop().flatten() {
                nodes[row * SYNTAX_COLUMNS + 4] = (nodes.len() / SYNTAX_COLUMNS) as u32;
            }
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                return Ok(SyntaxRead::Rows(SyntaxRows {
                    names: names.list.into_iter().map(str::to_owned).collect(),
                    nodes,
                }));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{SYNTAX_COLUMNS, SyntaxRead, SyntaxRows, syntax_rows};

    fn rows(key: &str, source: &str) -> SyntaxRows {
        match syntax_rows(key, source, 10_000, &|| true) {
            Ok(SyntaxRead::Rows(rows)) => rows,
            Ok(_) => panic!("the fixture must fit"),
            Err(error) => panic!("{error}"),
        }
    }

    #[test]
    fn rows_are_preorder_with_nested_spans_fields_and_operators() {
        let source = "fn add(a: u8) -> u8 { a + 1 }";
        let tree = rows("rust", source);
        let spelled: Vec<_> = tree
            .nodes
            .chunks(SYNTAX_COLUMNS)
            .map(|row| {
                (
                    tree.names[row[0] as usize / 2].as_str(),
                    tree.names[row[1] as usize].as_str(),
                    &source[row[2] as usize..row[3] as usize],
                )
            })
            .collect();
        assert!(spelled.contains(&("binary_expression", "", "a + 1")));
        assert!(spelled.contains(&("+", "operator", "+")));
        assert!(!spelled.iter().any(|row| row.2 == "{"));
        let count = tree.nodes.len() / SYNTAX_COLUMNS;
        assert_eq!(tree.nodes[4] as usize, count);
        for (index, row) in tree.nodes.chunks(SYNTAX_COLUMNS).enumerate() {
            assert!(index < row[4] as usize && row[4] as usize <= count);
            for child in index + 1..row[4] as usize {
                let child = &tree.nodes[child * SYNTAX_COLUMNS..];
                assert!(row[2] <= child[2] && child[3] <= row[3]);
            }
        }
    }

    #[test]
    fn missing_type_keeps_its_field_and_zero_width_at_the_row_limit() {
        let source = "struct A { x: }";
        let Ok(SyntaxRead::Rows(tree)) = syntax_rows("rust", source, 8, &|| true) else {
            panic!("the recovered tree fits exactly eight rows");
        };
        assert_eq!(tree.nodes.len(), 8 * SYNTAX_COLUMNS);
        let last = &tree.nodes[7 * SYNTAX_COLUMNS..];
        assert_eq!(tree.names[last[0] as usize / 2], "MISSING");
        assert_eq!(last[0] % 2, 1);
        assert_eq!(tree.names[last[1] as usize], "type");
        assert_eq!(last[2..], [13, 13, 8]);
        assert!(matches!(
            syntax_rows("rust", source, 7, &|| true),
            Ok(SyntaxRead::TooLarge)
        ));
    }

    #[test]
    fn an_oversized_or_stopped_read_returns_no_partial_tree() {
        let source = "x = 1\n".repeat(400);
        assert!(matches!(
            syntax_rows("python", &source, 100, &|| true),
            Ok(SyntaxRead::TooLarge)
        ));
        assert!(matches!(
            syntax_rows("python", &source, 10_000, &|| false),
            Ok(SyntaxRead::Stopped)
        ));
    }
}
