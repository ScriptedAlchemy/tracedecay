//! One file's syntax tree as flat rows, for readers that need statement order.
//!
//! Blood owns the read: admission, limits, the parse, the walk and the state
//! it reports. This host finds the grammar, answers for the job and copies the
//! finished table.

use std::cell::OnceCell;
use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};

use crate::incremental::{ParseError, native};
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

unsafe extern "C" {
    fn td_read_syntax(
        indexed: bool,
        language: *const u8,
        language_len: usize,
        source: *const u8,
        source_len: usize,
        context: *mut c_void,
        grammar: unsafe extern "C" fn(*mut c_void, *const u8, usize) -> u64,
        admit: unsafe extern "C" fn(*mut c_void) -> u32,
        finish: unsafe extern "C" fn(
            *mut c_void,
            *const u8,
            usize,
            *const u8,
            usize,
            *const u64,
            usize,
            *const u32,
            usize,
        ) -> u32,
        refusal: *mut u64,
        refusal_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

struct Host<'a> {
    admitted: &'a dyn Fn() -> bool,
    read: OnceCell<SyntaxRead>,
    /// The first failure. It is final: later ones only follow from it.
    error: OnceCell<String>,
}

impl Host<'_> {
    /// Neither an error nor a panic may unwind through Blood.
    fn answer<T>(&self, refused: T, fault: &str, work: impl FnOnce() -> Result<T, String>) -> T {
        if self.error.get().is_some() {
            return refused;
        }
        let error = match catch_unwind(AssertUnwindSafe(work)) {
            Ok(Ok(value)) => return value,
            Ok(Err(error)) => error,
            Err(_) => fault.to_owned(),
        };
        self.error.get_or_init(|| error);
        refused
    }
}

/// # Safety
/// `read_syntax` lends its host to one synchronous call.
unsafe fn host<'a>(context: *mut c_void) -> &'a Host<'a> {
    // SAFETY: the caller passes on the context Blood was lent.
    unsafe { &*context.cast::<Host<'_>>() }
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

fn text(bytes: &[u8]) -> Result<&str, String> {
    std::str::from_utf8(bytes).map_err(|error| error.to_string())
}

unsafe extern "C" fn find_grammar(context: *mut c_void, key: *const u8, len: usize) -> u64 {
    // SAFETY: Blood lends the key and the host for this call.
    let (host, key) = unsafe { (host(context), lent(key, len)) };
    host.answer(0, "syntax provider panicked", || {
        Ok(try_grammar(text(key)?).map_or(0, native::entry))
    })
}

/// 1 lets the job continue, 0 refuses it and 2 says it could not be asked.
unsafe extern "C" fn admit(context: *mut c_void) -> u32 {
    // SAFETY: see `host`.
    let host = unsafe { host(context) };
    host.answer(2, "syntax check panicked", || {
        Ok(u32::from((host.admitted)()))
    })
}

unsafe extern "C" fn finish(
    context: *mut c_void,
    state: *const u8,
    state_len: usize,
    names: *const u8,
    names_len: usize,
    ends: *const u64,
    ends_len: usize,
    nodes: *const u32,
    nodes_len: usize,
) -> u32 {
    // SAFETY: Blood lends the host and the finished table for this call.
    let (host, state, names, ends, nodes) = unsafe {
        (
            host(context),
            lent(state, state_len),
            lent(names, names_len),
            lent(ends, ends_len),
            lent(nodes, nodes_len),
        )
    };
    host.answer(0, "syntax provider panicked", || {
        let names = text(names)?;
        let mut start = 0;
        let names = ends
            .iter()
            .map(|&end| {
                let name = names.get(start..end as usize).map(str::to_owned);
                start = end as usize;
                name.ok_or_else(|| "invalid syntax names".to_owned())
            })
            .collect::<Result<Vec<_>, _>>()?;
        let read = SyntaxRead {
            state: text(state)?.to_owned(),
            rows: (!nodes.is_empty()).then(|| SyntaxRows {
                names,
                nodes: nodes.to_vec(),
            }),
        };
        host.read
            .set(read)
            .map_err(|_| "duplicate syntax table".to_owned())?;
        Ok(1)
    })
}

/// The syntax of one file, given its language identity and source, or the
/// state of a file the index does not hold. `admitted` is polled while parsing
/// and walking, and must keep refusing once it has refused.
pub fn read_syntax(
    file: Option<(&str, &str)>,
    admitted: &dyn Fn() -> bool,
) -> Result<SyntaxRead, SyntaxFailure> {
    let (language, source) = file.unwrap_or_default();
    let host = Host {
        admitted,
        read: OnceCell::new(),
        error: OnceCell::new(),
    };
    let mut refusal = [0; 2];
    // SAFETY: Blood borrows the text, the host and the exclusive refusal only
    // for this synchronous call, and the callbacks only share the host.
    let (status, trap) = unsafe {
        let status = td_read_syntax(
            file.is_some(),
            language.as_ptr(),
            language.len(),
            source.as_ptr(),
            source.len(),
            std::ptr::from_ref(&host).cast_mut().cast(),
            find_grammar,
            admit,
            finish,
            refusal.as_mut_ptr(),
            refusal.len(),
        );
        (status, blood_last_trap_code())
    };
    if let (1, 0, Some(read)) = (status, trap, host.read.into_inner()) {
        return Ok(read);
    }
    if (status, trap) == (2, 0) {
        return Err(SyntaxFailure::Interrupted);
    }
    Err(match (host.error.into_inner(), refusal) {
        (Some(error), _) => SyntaxFailure::Failed(error),
        (None, [0, _]) => SyntaxFailure::Failed(format!(
            "Blood syntax read failed (status {status}, trap {trap})"
        )),
        // The grammar lookup used the language identity as its label.
        (None, [code, detail]) => {
            SyntaxFailure::Parse(native::refusal(language, code as u32, detail, trap))
        }
    })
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
        let parser = crate::incremental::ParseGrammar::new("elixir", grammar);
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
