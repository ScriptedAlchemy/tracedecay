//! A single position-preserving retry for syntax outside the bundled grammars.
//! Substitute tokens only for parsing. Extractors still read the author's bytes.
use std::ffi::c_void;

use tree_sitter::{
    Tree, TreeCursor,
    ffi::{TSPoint, TSRange, TSTreeCursor},
};

use crate::depth::MAX_TREE_DEPTH;
use crate::incremental::{ParseError, ParsePartialReason};

unsafe extern "C" {
    fn td_recover(
        grammar: u32,
        cursor: *mut TSTreeCursor,
        source: *const u8,
        source_len: usize,
        max_depth: u64,
        reparse: unsafe extern "C" fn(*mut c_void, *const u8, usize) -> *mut TSTreeCursor,
        context: *mut c_void,
    ) -> u32;
    fn td_plan_parse(
        grammar: u32,
        source: *const u8,
        source_len: usize,
        max_depth: u64,
        plan: *mut u64,
        plan_len: usize,
    ) -> u32;
    fn td_settle_parse(
        grammar: u32,
        repaired: bool,
        fitted: bool,
        incomplete: bool,
        nested: bool,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// The single reparse Blood may request, then its tree or typed refusal.
struct Retry<F> {
    parse: Option<F>,
    outcome: Option<Result<(Tree, TSTreeCursor), ParseError>>,
}

unsafe extern "C" fn reparse<F: FnOnce(&str) -> Result<Tree, ParseError>>(
    context: *mut c_void,
    candidate: *const u8,
    len: usize,
) -> *mut TSTreeCursor {
    // SAFETY: Blood passes back the exclusive context lent for this call, and
    // the candidate stays unmodified until this callback returns.
    let (retry, bytes) = unsafe {
        (
            &mut *context.cast::<Retry<F>>(),
            std::slice::from_raw_parts(candidate, len),
        )
    };
    let Some(parse) = retry.parse.take() else {
        return std::ptr::null_mut();
    };
    let parsed = std::str::from_utf8(bytes)
        .map_err(|_| ParseError::PreparedSourceShapeMismatch)
        .and_then(parse)
        .map(|tree| {
            let cursor = tree.walk().into_raw();
            (tree, cursor)
        });
    match retry.outcome.insert(parsed) {
        Ok((_, cursor)) => cursor,
        Err(_) => std::ptr::null_mut(),
    }
}

/// Blood gives the first six a repair or a parse plan of their own.
#[derive(Clone, Copy)]
#[repr(u32)]
pub(crate) enum Grammar {
    C = 1,
    Cpp = 2,
    Fortran = 3,
    TypeScript = 4,
    ObjectiveC = 5,
    Elixir = 6,
    Kotlin,
    Markdown,
    Perl,
    Python,
    Ruby,
    Other,
}

impl Grammar {
    pub(crate) fn for_key(key: &str) -> Self {
        match key {
            "c" => Self::C,
            "cpp" => Self::Cpp,
            "objc" => Self::ObjectiveC,
            "elixir" => Self::Elixir,
            "typescript" | "tsx" => Self::TypeScript,
            "fortran" => Self::Fortran,
            "kotlin" => Self::Kotlin,
            "markdown" => Self::Markdown,
            "perl" => Self::Perl,
            "python" => Self::Python,
            "ruby" => Self::Ruby,
            _ => Self::Other,
        }
    }

    /// Work the document may spend, and the range to parse when not all of it.
    pub(crate) fn plan(self, source: &str) -> Result<(usize, Option<TSRange>), ParseError> {
        let mut plan = [0u64; 5];
        // SAFETY: Blood borrows the source and the exclusive plan for this call.
        let (status, trap) = unsafe {
            let status = td_plan_parse(
                self as u32,
                source.as_ptr(),
                source.len(),
                MAX_TREE_DEPTH as u64,
                plan.as_mut_ptr(),
                plan.len(),
            );
            (status, blood_last_trap_code())
        };
        let [fuel, start, row, end_row, end_column] = plan;
        match (status, trap) {
            (1, 0) => Ok((fuel as usize, None)),
            // Blood plans a range only when every offset fits in 32 bits.
            (2, 0) => Ok((
                fuel as usize,
                Some(TSRange {
                    start_point: TSPoint {
                        row: row as u32,
                        column: 0,
                    },
                    end_point: TSPoint {
                        row: end_row as u32,
                        column: end_column as u32,
                    },
                    start_byte: start as u32,
                    end_byte: source.len() as u32,
                }),
            )),
            (3, 0) => Err(ParseError::WorkLimit),
            _ => Err(ParseError::GrammarFitFailed { status, trap }),
        }
    }

    /// Whether the tree came from substituted bytes, and what it leaves out.
    /// `fitted` holds the fitted text's `incomplete` flag.
    pub(super) fn settle(
        self,
        repaired: bool,
        fitted: Option<bool>,
        nested: bool,
    ) -> Result<(bool, Option<ParsePartialReason>), ParseError> {
        // SAFETY: Blood receives only scalars.
        let (status, trap) = unsafe {
            let status = td_settle_parse(
                self as u32,
                repaired,
                fitted.is_some(),
                fitted.unwrap_or(false),
                nested,
            );
            (status, blood_last_trap_code())
        };
        match (status, trap) {
            (1, 0) => Ok((false, None)),
            (2, 0) => Ok((true, None)),
            (3, 0) => Ok((true, Some(ParsePartialReason::NestedTooDeeply))),
            (4, 0) => Ok((true, Some(ParsePartialReason::SyntaxErrors))),
            _ => Err(ParseError::RecoveryFailed { status, trap }),
        }
    }

    pub(crate) fn retry<F: FnOnce(&str) -> Result<Tree, ParseError>>(
        self,
        source: &str,
        tree: Tree,
        parse: F,
    ) -> Result<(Tree, bool), ParseError> {
        let mut retry = Retry {
            parse: Some(parse),
            outcome: None,
        };
        let mut cursor = tree.walk().into_raw();
        // SAFETY: Blood borrows both cursors, the source and the context
        // synchronously. Rust reclaims each cursor before its tree and before
        // interpreting any status or trap.
        let (status, trap) = unsafe {
            let status = td_recover(
                self as u32,
                &mut cursor,
                source.as_ptr(),
                source.len(),
                MAX_TREE_DEPTH as u64,
                reparse::<F>,
                std::ptr::from_mut(&mut retry).cast(),
            );
            let trap = blood_last_trap_code();
            drop(TreeCursor::from_raw(cursor));
            (status, trap)
        };
        let repaired = match retry.outcome {
            Some(Ok((repaired, cursor))) => {
                // SAFETY: The callback created this cursor and Blood has returned.
                drop(unsafe { TreeCursor::from_raw(cursor) });
                Some(repaired)
            }
            Some(Err(error)) => return Err(error),
            None => None,
        };
        match (status, trap, repaired) {
            (1, 0, _) => Ok((tree, false)),
            (2, 0, Some(repaired)) => Ok((repaired, true)),
            _ => Err(ParseError::RecoveryFailed { status, trap }),
        }
    }
}
