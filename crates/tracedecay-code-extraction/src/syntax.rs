//! One file's syntax tree as flat rows, for readers that need statement order.
//!
//! Blood owns the read: admission, limits, the walk and the state it reports.
//! This host parses with the same grammar table, plan and recovery as
//! extraction, so a consumer never carries a second parser.

use std::cell::{Cell, OnceCell};
use std::ffi::{CStr, c_char, c_void};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::{Duration, Instant};

use tree_sitter::{Tree, TreeCursor, ffi::TSTreeCursor};
use tree_sitter_language::LanguageFn;

use crate::grammar_limits;
use crate::incremental::{
    ParseError, ParseGrammar, ParseLimits, native, recovery::Grammar as Recovery,
};
use crate::ts_provider::try_grammar;

#[derive(Default)]
pub struct SyntaxRows {
    /// Kind and field spellings. Entry 0 is empty and means "no field".
    pub names: Vec<String>,
    /// Preorder rows of five numbers: `kind * 2 + named`, field, start byte,
    /// end byte and the row after this node's subtree.
    pub nodes: Vec<u32>,
}

pub struct SyntaxRead {
    pub state: String,
    /// Present only for a complete tree. No prefix is ever returned.
    pub rows: Option<SyntaxRows>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum SyntaxFailure {
    /// The caller's job refused to continue. The caller knows why.
    Interrupted,
    Parse(ParseError),
    Failed(String),
}

impl From<ParseError> for SyntaxFailure {
    fn from(error: ParseError) -> Self {
        Self::Parse(error)
    }
}

unsafe extern "C" {
    fn td_read_syntax(
        indexed: bool,
        language: *const u8,
        language_len: usize,
        context: *mut c_void,
        grammar: unsafe extern "C" fn(*mut c_void, *const u8, usize) -> u32,
        parse: unsafe extern "C" fn(*mut c_void) -> u64,
        clock: unsafe extern "C" fn(*mut c_void) -> u64,
        name: unsafe extern "C" fn(*mut c_void, *const c_char) -> u32,
        rows: unsafe extern "C" fn(*mut c_void, *const u32, usize) -> u32,
        state: unsafe extern "C" fn(*mut c_void, *const u8, usize) -> u32,
    ) -> u32;
    fn td_syntax_proceed(reading: u64) -> bool;
    fn blood_last_trap_code() -> i32;
}

/// A tree and the cursor Blood moves over it.
struct Parsed {
    cursor: *mut TSTreeCursor,
    _tree: Tree,
}

impl Parsed {
    fn new(tree: Tree) -> Self {
        let cursor = Box::into_raw(Box::new(tree.walk().into_raw()));
        Self {
            cursor,
            _tree: tree,
        }
    }
}

impl Drop for Parsed {
    fn drop(&mut self) {
        // SAFETY: `new` made this cursor, and the tree it reads is still alive.
        drop(unsafe { TreeCursor::from_raw(*Box::from_raw(self.cursor)) });
    }
}

struct Host<'a> {
    source: &'a str,
    admitted: &'a dyn Fn() -> bool,
    started: Instant,
    grammar: Option<(String, LanguageFn)>,
    parsed: Option<Parsed>,
    names: Vec<String>,
    rows: Option<SyntaxRows>,
    state: String,
    /// Set for good once `admitted` panics.
    faulted: Cell<bool>,
    /// The first failure. Later ones only follow from it.
    error: OnceCell<SyntaxFailure>,
}

/// The clock readings Blood takes as a refused job and a failed admission.
const REFUSED: u64 = u64::MAX;
const FAULTED: u64 = u64::MAX - 1;
/// In place of a cursor, a parse the clock stopped.
const STOPPED: u64 = 1;

impl Host<'_> {
    fn record(&self, error: SyntaxFailure) {
        self.error.get_or_init(|| error);
    }

    /// The parser polls this from its own C callbacks, which abort on a panic.
    fn reading(&self) -> u64 {
        if self.faulted.get() {
            return FAULTED;
        }
        match catch_unwind(AssertUnwindSafe(self.admitted)) {
            Ok(true) => self.started.elapsed().as_millis() as u64,
            Ok(false) => REFUSED,
            Err(_) => {
                self.faulted.set(true);
                self.record(SyntaxFailure::Failed("syntax check panicked".to_owned()));
                FAULTED
            }
        }
    }

    /// The document's plan and repair. Its nesting cut is for recursive
    /// extractors, and would put a literal the author never wrote in the rows.
    fn parse(&self) -> Result<Tree, SyntaxFailure> {
        let Some((key, language)) = &self.grammar else {
            return Err(SyntaxFailure::Failed("missing syntax grammar".to_owned()));
        };
        let recovery = Recovery::for_key(key);
        let (fuel, range) = recovery.plan(self.source)?;
        let fitted = grammar_limits::fit(recovery, self.source)?;
        let source = match &fitted {
            Some(fit) => fit.text.as_str(),
            None => self.source,
        };
        let mut grammar = ParseGrammar::new(key, *language);
        grammar.range = range;
        // Blood's clock is the only time limit. The repair shares the fuel.
        let limits = ParseLimits {
            max_parse_time: Duration::MAX,
            ..ParseLimits::default()
        };
        let fuel = Cell::new(fuel);
        // SAFETY: Blood reads only the number.
        let proceed = || unsafe { td_syntax_proceed(self.reading()) };
        let parse = |text: &str| {
            native::parse(
                grammar,
                text.as_bytes(),
                None,
                limits,
                Some(&proceed),
                self.started,
                &fuel,
            )
        };
        let tree = parse(source)?;
        let (tree, _) = recovery.retry(source, tree, parse)?;
        Ok(tree)
    }
}

/// Neither an error nor a panic may unwind through Blood.
unsafe fn answer<T>(
    context: *mut c_void,
    refused: T,
    work: impl FnOnce(&mut Host<'_>) -> Result<T, SyntaxFailure>,
) -> T {
    // SAFETY: `read_syntax` lends its host to one synchronous call, and Blood
    // calls back one at a time on that thread.
    let host = unsafe { &mut *context.cast::<Host<'_>>() };
    let error = match catch_unwind(AssertUnwindSafe(|| work(host))) {
        Ok(Ok(value)) => return value,
        Ok(Err(error)) => error,
        Err(_) => SyntaxFailure::Failed("syntax provider panicked".to_owned()),
    };
    host.record(error);
    refused
}

/// # Safety
/// A nonempty slice must stay initialized and unmodified for `'a`.
unsafe fn lent<'a, T>(start: *const T, len: usize) -> &'a [T] {
    if len == 0 {
        &[]
    } else {
        // SAFETY: the caller upholds this for every nonempty slice.
        unsafe { std::slice::from_raw_parts(start, len) }
    }
}

unsafe fn lent_text<'a>(start: *const u8, len: usize) -> Result<&'a str, SyntaxFailure> {
    // SAFETY: the caller passes on a slice Blood lends for its callback.
    std::str::from_utf8(unsafe { lent(start, len) })
        .map_err(|error| SyntaxFailure::Failed(error.to_string()))
}

unsafe extern "C" fn find_grammar(context: *mut c_void, key: *const u8, len: usize) -> u32 {
    // SAFETY: see `answer`. Blood lends the key for this call.
    unsafe {
        answer(context, 0, |host| {
            let key = lent_text(key, len)?;
            let Ok(language) = try_grammar(key) else {
                return Ok(2);
            };
            host.grammar = Some((key.to_owned(), language));
            Ok(1)
        })
    }
}

unsafe extern "C" fn parse_tree(context: *mut c_void) -> u64 {
    // SAFETY: see `answer`. The host keeps the cursor and its tree alive.
    unsafe {
        answer(context, 0, |host| {
            match host.parse() {
                Ok(tree) => Ok(host.parsed.insert(Parsed::new(tree)).cursor as u64),
                // Only the clock can stop a parse without a deadline.
                Err(error @ SyntaxFailure::Parse(ParseError::TimedOut { .. })) => {
                    host.record(error);
                    Ok(STOPPED)
                }
                Err(error) => Err(error),
            }
        })
    }
}

unsafe extern "C" fn read_clock(context: *mut c_void) -> u64 {
    // SAFETY: see `answer`. A reading never panics.
    unsafe { &*context.cast::<Host<'_>>() }.reading()
}

unsafe extern "C" fn add_name(context: *mut c_void, spelling: *const c_char) -> u32 {
    // SAFETY: see `answer`. Blood passes a live nul-terminated grammar string.
    unsafe {
        answer(context, 0, |host| {
            let spelling = CStr::from_ptr(spelling)
                .to_str()
                .map_err(|error| SyntaxFailure::Failed(error.to_string()))?;
            host.names.push(spelling.to_owned());
            Ok(1)
        })
    }
}

unsafe extern "C" fn take_rows(context: *mut c_void, words: *const u32, len: usize) -> u32 {
    // SAFETY: see `answer`. Blood lends the finished table for this call.
    unsafe {
        answer(context, 0, |host| {
            host.rows = Some(SyntaxRows {
                names: std::mem::take(&mut host.names),
                nodes: lent(words, len).to_vec(),
            });
            Ok(1)
        })
    }
}

unsafe extern "C" fn take_state(context: *mut c_void, name: *const u8, len: usize) -> u32 {
    // SAFETY: see `answer`. Blood lends the name for this call.
    unsafe {
        answer(context, 0, |host| {
            host.state = lent_text(name, len)?.to_owned();
            Ok(1)
        })
    }
}

/// The syntax of one file, given its language identity and source, or the
/// state of a file the index does not hold. `admitted` is polled while parsing
/// and walking, and must keep refusing once it has refused.
pub fn read_syntax(
    file: Option<(&str, &str)>,
    admitted: &dyn Fn() -> bool,
) -> Result<SyntaxRead, SyntaxFailure> {
    let (language, source) = file.unwrap_or_default();
    let mut host = Host {
        source,
        admitted,
        started: Instant::now(),
        grammar: None,
        parsed: None,
        names: vec![String::new()],
        rows: None,
        state: String::new(),
        faulted: Cell::new(false),
        error: OnceCell::new(),
    };
    // SAFETY: Blood borrows the language and the exclusive host only for this
    // synchronous call. The host frees the cursor and tree on every return.
    let (status, trap) = unsafe {
        let status = td_read_syntax(
            file.is_some(),
            language.as_ptr(),
            language.len(),
            std::ptr::from_mut(&mut host).cast(),
            find_grammar,
            parse_tree,
            read_clock,
            add_name,
            take_rows,
            take_state,
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        // A parse the time limit stopped leaves an error behind its state.
        (1, 0) => Ok(SyntaxRead {
            state: host.state,
            rows: host.rows,
        }),
        (2, 0) => Err(SyntaxFailure::Interrupted),
        _ => Err(host.error.into_inner().unwrap_or_else(|| {
            SyntaxFailure::Failed(format!(
                "Blood syntax read failed (status {status}, trap {trap})"
            ))
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::{ParseError, SyntaxFailure, SyntaxRows, read_syntax};
    use std::cell::Cell;

    const COLUMNS: usize = 5;

    fn rows(language: &str, source: &str) -> SyntaxRows {
        let read = read_syntax(Some((language, source)), &|| true).expect("syntax");
        assert_eq!(read.state, "rows");
        read.rows.expect("a complete tree")
    }

    #[test]
    fn rows_are_preorder_with_nested_spans_fields_and_operators() {
        let source = "fn add(a: u8) -> u8 { a + 1 }";
        let tree = rows("rust", source);
        let spelled: Vec<_> = tree
            .nodes
            .chunks(COLUMNS)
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
        let count = tree.nodes.len() / COLUMNS;
        assert_eq!(tree.nodes[4] as usize, count);
        for (index, row) in tree.nodes.chunks(COLUMNS).enumerate() {
            assert!(index < row[4] as usize && row[4] as usize <= count);
            for child in index + 1..row[4] as usize {
                let child = &tree.nodes[child * COLUMNS..];
                assert!(row[2] <= child[2] && child[3] <= row[3]);
                assert!(child[4] <= row[4]);
            }
        }
    }

    #[test]
    fn missing_type_keeps_its_field_and_zero_width() {
        let tree = rows("rust", "struct A { x: }");
        assert_eq!(tree.nodes.len(), 8 * COLUMNS);
        let last = &tree.nodes[7 * COLUMNS..];
        assert_eq!(tree.names[last[0] as usize / 2], "MISSING");
        assert_eq!(last[0] % 2, 1);
        assert_eq!(tree.names[last[1] as usize], "type");
        assert_eq!(last[2..], [13, 13, 8]);
    }

    #[test]
    fn unread_files_name_their_state() {
        for (file, state) in [
            (None, "not-indexed"),
            (Some(("definitely-not-registered", "a")), "unsupported"),
        ] {
            let read = read_syntax(file, &|| true).expect("syntax");
            assert_eq!(read.state, state);
            assert!(read.rows.is_none());
        }
    }

    #[test]
    fn csharp_reads_under_its_language_identity() {
        let tree = rows("csharp", "class A {}");
        assert!(tree.names.iter().any(|name| name == "class_declaration"));
    }

    #[test]
    fn a_tree_past_the_row_limit_returns_no_prefix() {
        // The module, two rows per statement and one per comment.
        let mut source = "a\n".repeat(199_999) + "# b\n";
        assert_eq!(rows("python", &source).nodes.len(), 400_000 * COLUMNS);
        source.push_str("# c\n");
        let read = read_syntax(Some(("python", source.as_str())), &|| true).expect("syntax");
        assert_eq!(read.state, "too-large");
        assert!(read.rows.is_none());
    }

    #[cfg(feature = "lang-objc")]
    #[test]
    fn objc_blocks_past_the_document_limit_are_refused_before_parsing() {
        let nested = "{-".repeat(5000);
        assert_eq!(
            read_syntax(Some(("objc", nested.as_str())), &|| true).err(),
            Some(SyntaxFailure::Parse(ParseError::WorkLimit))
        );
        let source = format!("/* {nested} */\nint a;");
        let tree = rows("objc", &source);
        assert_eq!(tree.nodes[3] as usize, source.len());
    }

    #[cfg(feature = "lang-elixir")]
    #[test]
    fn elixir_reads_past_leading_blank_lines_at_the_original_offsets() {
        let prefix = "  \r\n".repeat(16_384);
        let source = format!("{prefix}  defmodule Tiny do end\n");
        let tree = rows("elixir", &source);
        let start = source.find("defmodule").unwrap();
        let item = tree
            .nodes
            .chunks(COLUMNS)
            .find(|row| tree.names[row[0] as usize / 2] == "call")
            .expect("the module call");
        assert_eq!(item[2..4], [start as u32, start as u32 + 21]);
    }

    #[cfg(feature = "lang-elixir")]
    #[test]
    fn scanner_work_stops_a_read_where_it_stops_the_document() {
        // Every newline inside the run scans the rest of it.
        let source = format!("a\n{}b\n", "  \n".repeat(16_384));
        let grammar = crate::ts_provider::try_grammar("elixir").unwrap();
        let parser = super::ParseGrammar::new("elixir", grammar);
        let document = crate::incremental::parse_fresh(parser, "elixir", &source);
        assert_eq!(document.err(), Some(ParseError::WorkLimit));
        assert_eq!(
            read_syntax(Some(("elixir", source.as_str())), &|| true).err(),
            Some(SyntaxFailure::Parse(ParseError::WorkLimit))
        );
    }

    #[test]
    fn a_panic_at_any_poll_fails_the_read_even_when_later_polls_admit_it() {
        let source = "x = 1\n".repeat(1400);
        let file = Some(("python", source.as_str()));
        let polls = Cell::new(0);
        let read = |bad: usize| {
            polls.set(0);
            read_syntax(file, &|| {
                polls.set(polls.get() + 1);
                assert_ne!(polls.get(), bad, "admission fault");
                true
            })
        };
        assert!(read(0).expect("syntax").rows.is_some());
        let total = polls.get();
        assert!(total >= 4, "{total}");
        let failure = SyntaxFailure::Failed("syntax check panicked".to_owned());
        for bad in 1..=total {
            assert_eq!(read(bad).err().as_ref(), Some(&failure), "{bad}");
        }
    }

    #[test]
    fn a_refusal_at_any_poll_interrupts_the_read() {
        let source = "x = 1\n".repeat(1400);
        let file = Some(("python", source.as_str()));
        let polls = Cell::new(0);
        let read = |last: usize| {
            polls.set(0);
            read_syntax(file, &|| {
                polls.set(polls.get() + 1);
                polls.get() < last
            })
        };
        let whole = read(usize::MAX).expect("syntax").rows.expect("rows");
        // At least one parse poll, two walk polls and the closing one.
        let total = polls.get();
        assert!(total >= 4, "{total}");
        for last in 1..=total {
            assert_eq!(read(last).err(), Some(SyntaxFailure::Interrupted), "{last}");
        }
        let again = rows("python", &source);
        assert_eq!((again.names, again.nodes), (whole.names, whole.nodes));
    }
}
