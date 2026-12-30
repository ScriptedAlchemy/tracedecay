//! Blood owns every parser and each tree until its parse succeeds. Rust names
//! the grammar, answers for admission and takes the finished tree.
use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};

use tree_sitter::ffi::TSTree;
use tree_sitter::{LanguageError, Tree};
use tree_sitter_language::LanguageFn;

use super::{ParseError, ParsePartialReason};

type Admit = unsafe extern "C" fn(*mut c_void) -> u32;

#[repr(C)]
#[derive(Default)]
struct ParseAnswer {
    tree: u64,
    detail: u64,
    cut: u64,
}

unsafe extern "C" {
    fn td_parse_source(
        key: *const u8,
        key_len: usize,
        entry: u64,
        source: *const u8,
        source_len: usize,
        admit: Option<Admit>,
        context: *mut c_void,
        answer: *mut ParseAnswer,
    ) -> u32;
    fn td_parse_fragment(
        entry: u64,
        source: *const u8,
        source_len: usize,
        start: u32,
        start_row: u32,
        start_column: u32,
        end: u32,
        end_row: u32,
        end_column: u32,
        answer: *mut ParseAnswer,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// A grammar and the language that a refusal names.
#[derive(Clone, Copy)]
pub(crate) struct Grammar<'a> {
    label: &'a str,
    language: LanguageFn,
}

impl<'a> Grammar<'a> {
    pub(crate) const fn new(label: &'a str, language: LanguageFn) -> Self {
        Self { label, language }
    }
}

/// The address Blood calls for a grammar's parse table.
pub(crate) fn entry(language: LanguageFn) -> u64 {
    language.into_raw() as *const () as u64
}

/// The one reading of the refusal codes shared by the Blood parse exports.
pub(crate) fn refusal(label: &str, status: u32, detail: u64, trap: i32) -> ParseError {
    let rejected = |detail| ParseError::GrammarRejected {
        language_id: label.to_owned(),
        detail,
    };
    if trap != 0 {
        return rejected(format!("Blood parser trapped ({trap})"));
    }
    match status {
        2 => rejected(LanguageError::Version(detail as usize).to_string()),
        3 => rejected(LanguageError::NotParseable.to_string()),
        4 => rejected("Tree-sitter refused grammar installation".to_owned()),
        5 => ParseError::ParseFailed,
        6 => ParseError::TimedOut,
        7 => ParseError::WorkLimit,
        8 => ParseError::RecoveryFailed { status, trap },
        9 => ParseError::DepthWalkFailed { status, trap },
        _ => rejected(format!("invalid Blood parser status ({status})")),
    }
}

struct Admission<'a> {
    poll: &'a dyn Fn() -> bool,
    failed: bool,
}

unsafe extern "C" fn admit(context: *mut c_void) -> u32 {
    // SAFETY: parse lends this state exclusively for one synchronous call.
    let state = unsafe { &mut *context.cast::<Admission<'_>>() };
    match catch_unwind(AssertUnwindSafe(state.poll)) {
        Ok(allowed) => u32::from(allowed),
        Err(_) => {
            state.failed = true;
            0
        }
    }
}

/// Parse under the document's work limit, repairs and nesting limit. The reason
/// names source that the tree leaves out without an error of its own.
pub(crate) fn parse(
    grammar: Grammar<'_>,
    key: &str,
    source: &str,
    control: Option<&dyn Fn() -> bool>,
) -> Result<(Tree, Option<ParsePartialReason>), ParseError> {
    let mut answer = ParseAnswer::default();
    let mut admission = control.map(|poll| Admission {
        poll,
        failed: false,
    });
    let context: *mut c_void = admission.as_mut().map_or(std::ptr::null_mut(), |control| {
        std::ptr::from_mut(control).cast()
    });
    // SAFETY: Blood borrows every input for this synchronous call. Only a
    // successful answer transfers a tree.
    let (status, trap) = unsafe {
        let status = td_parse_source(
            key.as_ptr(),
            key.len(),
            entry(grammar.language),
            source.as_ptr(),
            source.len(),
            (!context.is_null()).then_some(admit as Admit),
            context,
            &mut answer,
        );
        (status, blood_last_trap_code())
    };
    if admission.is_some_and(|state| state.failed) {
        return Err(ParseError::AdmissionFailed);
    }
    if (status, trap) != (1, 0) {
        return Err(refusal(grammar.label, status, answer.detail, trap));
    }
    // SAFETY: Blood gave up exactly one live tree with this answer.
    let tree = unsafe { Tree::from_raw(answer.tree as *mut TSTree) };
    let cut = match answer.cut {
        1 => Some(ParsePartialReason::NestedTooDeeply),
        2 => Some(ParsePartialReason::SyntaxErrors),
        _ => None,
    };
    Ok((tree, cut))
}

/// Parse part of a file with an embedded grammar. `None` is a fragment nested
/// past the limit, which no recursive extractor may walk.
pub(crate) fn parse_embedded(
    grammar: Grammar<'_>,
    source: &[u8],
    range: tree_sitter::Range,
) -> Result<Option<Tree>, ParseError> {
    let mut answer = ParseAnswer::default();
    // SAFETY: as in `parse`. Blood checks the range against the source.
    let (status, trap) = unsafe {
        let status = td_parse_fragment(
            entry(grammar.language),
            source.as_ptr(),
            source.len(),
            range.start_byte as u32,
            range.start_point.row as u32,
            range.start_point.column as u32,
            range.end_byte as u32,
            range.end_point.row as u32,
            range.end_point.column as u32,
            &mut answer,
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        // SAFETY: Blood gave up exactly one live tree with this answer.
        (1, 0) => Ok(Some(unsafe { Tree::from_raw(answer.tree as *mut TSTree) })),
        (10, 0) => Ok(None),
        _ => Err(refusal(grammar.label, status, answer.detail, trap)),
    }
}

#[cfg(all(test, any(feature = "medium-grammars", feature = "large-grammars")))]
mod tests {
    use std::cell::Cell;

    use super::{Grammar, parse};
    use crate::incremental::ParseError;
    use crate::ts_provider::rust_grammar;

    #[test]
    fn a_refusal_at_any_poll_stops_the_parse_and_a_retry_starts_clean() {
        let grammar = Grammar::new("rust", rust_grammar::LANGUAGE);
        let source = "fn item() { call(); }\n".repeat(512);
        let polls = Cell::new(0);
        let run = |last: usize| {
            polls.set(0);
            let admitted = || {
                polls.set(polls.get() + 1);
                polls.get() < last
            };
            parse(grammar, "rust", &source, Some(&admitted)).map(|(tree, _)| tree)
        };
        run(usize::MAX).unwrap();
        let total = polls.get();
        assert!(total > 10, "{total}");
        for last in [1, 2, total / 2, total] {
            assert_eq!(run(last).err(), Some(ParseError::TimedOut), "{last}");
            assert_eq!(polls.get(), last);
        }
        let tree = run(usize::MAX).unwrap();
        assert!(!tree.root_node().has_error());
        assert_eq!(tree.root_node().named_child_count(), 512);
        assert_eq!(tree.root_node().end_byte(), source.len());
    }
}
