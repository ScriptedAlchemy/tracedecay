//! A single position-preserving retry for syntax outside the bundled grammars.
//! Substitute tokens only for parsing. Extractors still read the author's bytes.
use std::ffi::c_void;

use tree_sitter::{Tree, TreeCursor, ffi::TSTreeCursor};

use crate::incremental::ParseError;

unsafe extern "C" {
    fn td_recover(
        grammar: u32,
        cursor: *mut TSTreeCursor,
        source: *const u8,
        source_len: usize,
        candidate: *mut u8,
        candidate_len: usize,
        reparse: unsafe extern "C" fn(*mut c_void, *const u8, usize) -> *mut TSTreeCursor,
        context: *mut c_void,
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

#[derive(Clone, Copy)]
pub(crate) enum Grammar {
    C,
    Cpp,
    Elixir,
    ObjectiveC,
    TypeScript,
    Fortran,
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

    pub(crate) fn retry<F: FnOnce(&str) -> Result<Tree, ParseError>>(
        self,
        source: &str,
        tree: Tree,
        parse: F,
    ) -> Result<(Tree, bool), ParseError> {
        let grammar = match self {
            Self::C => 1,
            Self::Cpp => 2,
            Self::Fortran => 3,
            Self::TypeScript => 4,
            _ => return Ok((tree, false)),
        };
        // Finding a node's parent recurses once per level above it, so a repair
        // may only read a tree within the limit.
        if !tree.root_node().has_error() || crate::depth::is_too_deep(&tree)? {
            return Ok((tree, false));
        }
        let mut candidate = source.as_bytes().to_vec();
        let mut retry = Retry {
            parse: Some(parse),
            outcome: None,
        };
        let mut cursor = tree.walk().into_raw();
        // SAFETY: Blood borrows both cursors, the disjoint buffers and the
        // context synchronously. Rust reclaims each cursor before its tree and
        // before interpreting any status or trap.
        let (status, trap) = unsafe {
            let status = td_recover(
                grammar,
                &mut cursor,
                source.as_ptr(),
                source.len(),
                candidate.as_mut_ptr(),
                candidate.len(),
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
