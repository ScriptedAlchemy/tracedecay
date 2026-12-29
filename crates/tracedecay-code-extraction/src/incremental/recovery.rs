//! A single position-preserving retry for syntax outside the bundled grammars.
//! Substitute tokens only for parsing. Extractors still read the author's bytes.
use tree_sitter::{Tree, TreeCursor, ffi::TSTreeCursor};

use crate::incremental::ParseError;

unsafe extern "C" {
    fn td_repair_c(
        cursor: *mut TSTreeCursor,
        source: *const u8,
        source_len: usize,
        output: *mut u8,
        output_len: usize,
    ) -> u32;
    fn td_repair_cpp(
        cursor: *mut TSTreeCursor,
        source: *const u8,
        source_len: usize,
        output: *mut u8,
        output_len: usize,
    ) -> u32;
    fn td_repair_fortran(
        cursor: *mut TSTreeCursor,
        source: *const u8,
        source_len: usize,
        output: *mut u8,
        output_len: usize,
    ) -> u32;
    fn td_repair_typescript(
        cursor: *mut TSTreeCursor,
        source: *const u8,
        source_len: usize,
        output: *mut u8,
        output_len: usize,
    ) -> u32;
    fn td_recovery_shape(
        source: *const u8,
        source_len: usize,
        candidate: *const u8,
        candidate_len: usize,
        last: *mut u64,
        last_len: usize,
    ) -> u32;
    fn td_unchanged_damaged_suffix(
        original: *mut TSTreeCursor,
        repaired: *mut TSTreeCursor,
        last_edit: u64,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

type Repair = unsafe extern "C" fn(*mut TSTreeCursor, *const u8, usize, *mut u8, usize) -> u32;

fn repair_with_cursor(
    repair: Repair,
    tree: &Tree,
    source: &[u8],
    output: &mut [u8],
) -> Result<bool, ParseError> {
    let mut cursor = tree.walk().into_raw();
    // SAFETY: Blood borrows the cursor and disjoint buffers synchronously.
    // Reclaim the cursor before interpreting any return status or trap.
    let (status, trap) = unsafe {
        let status = repair(
            &mut cursor,
            source.as_ptr(),
            source.len(),
            output.as_mut_ptr(),
            output.len(),
        );
        let trap = blood_last_trap_code();
        drop(TreeCursor::from_raw(cursor));
        (status, trap)
    };
    match (status, trap) {
        (1, 0) => Ok(false),
        (2, 0) => Ok(true),
        _ => Err(ParseError::RecoveryFailed { status, trap }),
    }
}

/// Only ASCII substitutions preserving every line ending may be retried.
/// The final changed byte also bounds the damaged suffix check for C++.
fn recovery_shape(source: &[u8], candidate: &[u8]) -> Result<Option<u64>, ParseError> {
    let mut last = u64::MAX;
    // SAFETY: Both slices and the single writable index live through the call.
    let (status, trap) = unsafe {
        let status = td_recovery_shape(
            source.as_ptr(),
            source.len(),
            candidate.as_ptr(),
            candidate.len(),
            &mut last,
            1,
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) if last < source.len() as u64 => Ok(Some(last)),
        (2 | 3, 0) => Ok(None),
        _ => Err(ParseError::RecoveryFailed { status, trap }),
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

    pub(crate) fn retry(
        self,
        source: &str,
        tree: Tree,
        parse: impl FnOnce(&str) -> Result<Tree, ParseError>,
    ) -> Result<(Tree, bool), ParseError> {
        let repair: Repair = match self {
            Self::C => td_repair_c,
            Self::Cpp => td_repair_cpp,
            Self::Fortran => td_repair_fortran,
            Self::TypeScript => td_repair_typescript,
            _ => return Ok((tree, false)),
        };
        // Finding a node's parent recurses once per level above it, so a repair
        // may only read a tree within the limit.
        if !tree.root_node().has_error() || crate::depth::is_too_deep(&tree)? {
            return Ok((tree, false));
        }
        let bytes = source.as_bytes();
        let mut output = bytes.to_vec();
        if repair_with_cursor(repair, &tree, bytes, &mut output)?
            && let Some(last_edit) = recovery_shape(bytes, &output)?
        {
            let candidate = std::str::from_utf8(&output)
                .map_err(|_| ParseError::PreparedSourceShapeMismatch)?;
            let repaired = parse(candidate)?;
            if !repaired.root_node().has_error()
                || (matches!(self, Self::Cpp)
                    && unchanged_damaged_suffix(&tree, &repaired, last_edit)?)
            {
                return Ok((repaired, true));
            }
        }
        Ok((tree, false))
    }
}

// An unrelated error later in the file must not attach a namespace marker
// to the next declaration. Keep the corrected prefix only if all remaining
// damaged top-level items match the original suffix and coverage stays partial.
fn unchanged_damaged_suffix(
    original: &Tree,
    repaired: &Tree,
    last_edit: u64,
) -> Result<bool, ParseError> {
    let mut before = original.walk().into_raw();
    let mut after = repaired.walk().into_raw();
    // SAFETY: Each tree outlives its independent cursor. Blood only borrows
    // them for this call, and Rust reclaims both even when Blood traps.
    let (status, trap) = unsafe {
        let status = td_unchanged_damaged_suffix(&mut before, &mut after, last_edit);
        let trap = blood_last_trap_code();
        drop(TreeCursor::from_raw(before));
        drop(TreeCursor::from_raw(after));
        (status, trap)
    };
    match (status, trap) {
        (1, 0) => Ok(false),
        (2, 0) => Ok(crate::parsed_extraction::syntax_recovery(repaired).unrecovered_sites > 0),
        _ => Err(ParseError::RecoveryFailed { status, trap }),
    }
}
