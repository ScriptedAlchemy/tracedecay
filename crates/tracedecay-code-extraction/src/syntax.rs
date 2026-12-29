//! One file's syntax tree as flat rows, for readers that need statement order.
//!
//! The rows come from the same grammar table and recovery as extraction, so a
//! consumer never carries a second parser.

use std::ffi::{CStr, c_char, c_void};
use std::panic::{AssertUnwindSafe, catch_unwind};

use tree_sitter::{Tree, TreeCursor, ffi::TSTreeCursor};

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

unsafe extern "C" {
    fn td_syntax_walk(
        cursor: *mut TSTreeCursor,
        max_nodes: u64,
        context: *mut c_void,
        proceed: unsafe extern "C" fn(*mut c_void) -> bool,
        name: unsafe extern "C" fn(*mut c_void, *const c_char) -> u32,
        page: unsafe extern "C" fn(*mut c_void, *const u32, usize) -> u32,
        finish: unsafe extern "C" fn(*mut c_void, *const u32, usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

struct WalkState<'a> {
    names: Vec<String>,
    nodes: Vec<u32>,
    max_nodes: usize,
    proceed: &'a dyn Fn() -> bool,
    failure: Option<&'static str>,
    finished: bool,
}

unsafe fn callback(
    context: *mut c_void,
    work: impl FnOnce(&mut WalkState<'_>) -> Result<bool, &'static str>,
) -> bool {
    // SAFETY: the walk invokes callbacks serially and never retains the context.
    let Some(state) = (unsafe { context.cast::<WalkState<'_>>().as_mut() }) else {
        return false;
    };
    if state.failure.is_some() {
        return false;
    }
    state.failure = Some(match catch_unwind(AssertUnwindSafe(|| work(state))) {
        Ok(Ok(result)) => return result,
        Ok(Err(error)) => error,
        Err(_) => "syntax walk callback panicked",
    });
    false
}

unsafe extern "C" fn walk_proceed(context: *mut c_void) -> bool {
    // SAFETY: the state belongs to the active synchronous walk.
    unsafe { callback(context, |state| Ok((state.proceed)())) }
}

unsafe extern "C" fn walk_name(context: *mut c_void, spelling: *const c_char) -> u32 {
    // SAFETY: Blood lends the walk state and one nul-terminated grammar
    // string until the callback returns. Only an owned spelling escapes.
    u32::from(unsafe {
        callback(context, |state| {
            if state.finished {
                return Err("syntax spelling after finish");
            }
            if spelling.is_null() {
                return Err("syntax spelling is null");
            }
            let spelling = CStr::from_ptr(spelling)
                .to_str()
                .map_err(|_| "syntax spelling is not UTF-8")?;
            if spelling.is_empty() {
                return Err("syntax spelling is empty");
            }
            state.names.push(spelling.to_owned());
            Ok(true)
        })
    })
}

unsafe extern "C" fn walk_page(context: *mut c_void, words: *const u32, len: usize) -> u32 {
    const MAX_PAGE_WORDS: usize = 256 * SYNTAX_COLUMNS;

    // SAFETY: Blood lends one initialized page until this callback returns.
    u32::from(unsafe {
        callback(context, |state| {
            if state.finished
                || len == 0
                || !len.is_multiple_of(SYNTAX_COLUMNS)
                || len > MAX_PAGE_WORDS
                || words.is_null()
                || !words.is_aligned()
            {
                return Err("invalid syntax page");
            }
            let page = std::slice::from_raw_parts(words, len);
            let row_count = state.nodes.len() / SYNTAX_COLUMNS + len / SYNTAX_COLUMNS;
            if row_count > state.max_nodes {
                return Err("syntax page exceeds node limit");
            }
            let name_count = state.names.len();
            for row in page.as_chunks::<SYNTAX_COLUMNS>().0 {
                let kind = (row[0] >> 1) as usize;
                if row[2] > row[3]
                    || kind == 0
                    || kind >= name_count
                    || row[1] as usize >= name_count
                    || row[4] != 0
                {
                    return Err("invalid syntax row");
                }
            }
            state.nodes.extend_from_slice(page);
            Ok(true)
        })
    })
}

unsafe extern "C" fn walk_finish(context: *mut c_void, ends: *const u32, len: usize) -> u32 {
    // SAFETY: Blood lends one initialized end per emitted row until we return.
    u32::from(unsafe {
        callback(context, |state| {
            if state.finished
                || len != state.nodes.len() / SYNTAX_COLUMNS
                || (len > 0 && (ends.is_null() || !ends.is_aligned()))
            {
                return Err("invalid syntax subtree table");
            }
            let ends = if len == 0 {
                &[]
            } else {
                std::slice::from_raw_parts(ends, len)
            };
            for (i, &end) in ends.iter().enumerate() {
                if end as usize <= i || end as usize > len {
                    return Err("syntax subtree end outside the table");
                }
                state.nodes[i * SYNTAX_COLUMNS + 4] = end;
            }
            // Jump over each direct child once to verify nesting without a second stack.
            for (i, &end) in ends.iter().enumerate() {
                let mut child = i + 1;
                while child < end as usize {
                    child = ends[child] as usize;
                }
                if child != end as usize {
                    return Err("syntax subtree crosses its parent");
                }
            }
            state.finished = true;
            Ok(true)
        })
    })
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

    walk(&tree, max_nodes, proceed)
}

fn walk(tree: &Tree, max_nodes: usize, proceed: &dyn Fn() -> bool) -> Result<SyntaxRead, String> {
    let mut state = WalkState {
        names: vec![String::new()],
        nodes: Vec::new(),
        max_nodes,
        proceed,
        failure: None,
        finished: false,
    };
    let mut cursor = tree.walk().into_raw();
    // SAFETY: the tree, cursor and context outlive this synchronous walk.
    // Blood only moves the cursor. Rust reclaims it on every status and trap.
    let (status, trap) = unsafe {
        let status = td_syntax_walk(
            &mut cursor,
            max_nodes as u64,
            std::ptr::from_mut(&mut state).cast(),
            walk_proceed,
            walk_name,
            walk_page,
            walk_finish,
        );
        let trap = blood_last_trap_code();
        drop(TreeCursor::from_raw(cursor));
        (status, trap)
    };
    if let Some(error) = state.failure {
        return Err(error.to_owned());
    }
    if trap != 0 {
        return Err(format!("Blood syntax walker trapped ({trap})"));
    }
    match status {
        1 if state.finished => Ok(SyntaxRead::Rows(SyntaxRows {
            names: state.names,
            nodes: state.nodes,
        })),
        2 => Ok(SyntaxRead::TooLarge),
        3 => Ok(SyntaxRead::Stopped),
        other => Err(format!("Blood syntax walk failed (status {other})")),
    }
}

#[cfg(test)]
mod tests {
    use super::{SYNTAX_COLUMNS, SyntaxRead, SyntaxRows, WalkState, syntax_rows, walk, walk_page};
    use crate::ts_provider::parse_extractor_source;
    use std::cell::Cell;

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
    fn an_unknown_field_rejects_the_whole_page_before_append() {
        let mut state = WalkState {
            names: vec![String::new(), "module".to_owned()],
            nodes: Vec::new(),
            max_nodes: 3,
            proceed: &|| true,
            failure: None,
            finished: false,
        };
        let root = [3, 0, 0, 10, 0];
        let children = [3, 0, 0, 4, 0, 3, 2, 5, 10, 0];
        let context = std::ptr::from_mut(&mut state).cast();
        // SAFETY: both pages and the exclusive context live through both calls.
        unsafe {
            assert_eq!(walk_page(context, root.as_ptr(), root.len()), 1);
            assert_eq!(walk_page(context, children.as_ptr(), children.len()), 0);
        }
        assert_eq!(state.nodes, root);
        assert!(state.failure.is_some());
    }

    #[test]
    fn interrupted_walk_releases_the_cursor_without_publishing_a_prefix() {
        let source = "x = 1\n".repeat(1400);
        let tree = parse_extractor_source("python", "Python", &source).unwrap();
        let polls = Cell::new(0);
        let proceed = || {
            polls.set(polls.get() + 1);
            polls.get() == 1
        };
        assert!(matches!(
            walk(&tree, 4096, &proceed),
            Ok(SyntaxRead::TooLarge)
        ));
        assert_eq!(polls.get(), 1);
        polls.set(0);
        assert!(matches!(
            walk(&tree, 10000, &proceed),
            Ok(SyntaxRead::Stopped)
        ));
        assert_eq!(polls.get(), 2);
        let Ok(SyntaxRead::Rows(retry)) = walk(&tree, 10000, &|| true) else {
            panic!("the same tree must be readable after cancellation");
        };
        let expected = rows("python", &source);
        assert_eq!(retry.names, expected.names);
        assert_eq!(retry.nodes, expected.nodes);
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
