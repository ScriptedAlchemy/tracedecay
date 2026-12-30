//! Blood owns every parser and each tree until its parse succeeds. Rust names
//! the grammar and takes the finished tree.
use tracedecay_domain::Node;
use tree_sitter::ffi::TSTree;
use tree_sitter::{LanguageError, Tree};
use tree_sitter_language::LanguageFn;

use super::ParseError;

#[repr(C)]
#[derive(Default)]
struct ParseAnswer {
    tree: u64,
    detail: u64,
    cut: u64,
}

/// Rows and columns of one callable's start and end.
#[repr(C)]
struct CallableSpan([u64; 4]);

unsafe extern "C" {
    fn td_parse_source(
        key: *const u8,
        key_len: usize,
        entry: u64,
        source: *const u8,
        source_len: usize,
        job: usize,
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
    fn td_incomplete_reason(
        language: *const u8,
        language_len: usize,
        tree: u64,
        cut: u64,
        callables: *const CallableSpan,
        callables_len: usize,
        line: *mut u8,
        line_len: usize,
        length: *mut u64,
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

/// Parse under the document's work limit, repairs and nesting limit. `job` is
/// the address of the control cell that can stop the parse, or zero. The number
/// is Blood's code for source that the tree leaves out without an error.
pub(crate) fn parse(
    grammar: Grammar<'_>,
    key: &str,
    source: &str,
    job: usize,
) -> Result<(Tree, u64), ParseError> {
    let mut answer = ParseAnswer::default();
    // SAFETY: Blood borrows every input and the job's cell for this synchronous
    // call. Only a successful answer transfers a tree.
    let (status, trap) = unsafe {
        let status = td_parse_source(
            key.as_ptr(),
            key.len(),
            entry(grammar.language),
            source.as_ptr(),
            source.len(),
            job,
            &mut answer,
        );
        (status, blood_last_trap_code())
    };
    if (status, trap) != (1, 0) {
        return Err(refusal(grammar.label, status, answer.detail, trap));
    }
    // SAFETY: Blood gave up exactly one live tree with this answer.
    let tree = unsafe { Tree::from_raw(answer.tree as *mut TSTree) };
    Ok((tree, answer.cut))
}

/// What the parse of a file lost, given the declarations extracted from its
/// tree, as the line that callers read.
pub(crate) fn incomplete_reason(
    language: &str,
    tree: &Tree,
    cut: u64,
    nodes: &[Node],
) -> Result<Option<String>, ParseError> {
    let callables: Vec<_> = nodes
        .iter()
        .filter(|node| node.kind.is_callable_kind())
        .map(|node| {
            CallableSpan([
                node.start_line.into(),
                node.start_column.into(),
                node.end_line.into(),
                node.end_column.into(),
            ])
        })
        .collect();
    let mut line = [0; 512];
    let mut length = 0;
    // SAFETY: Blood borrows the live tree and the rows, and writes the line and
    // its length, only during this call.
    let (status, trap) = unsafe {
        let status = td_incomplete_reason(
            language.as_ptr(),
            language.len(),
            tree.root_node().into_raw().tree as u64,
            cut,
            callables.as_ptr(),
            callables.len(),
            line.as_mut_ptr(),
            line.len(),
            &mut length,
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (2, 0) => return Ok(None),
        (1, 0) => {}
        _ => return Err(ParseError::RecoveryFailed { status, trap }),
    }
    let line = line.get(..length as usize).unwrap_or_default();
    std::str::from_utf8(line)
        .map(|line| Some(line.to_owned()))
        .map_err(|_| ParseError::RecoveryFailed { status, trap })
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
