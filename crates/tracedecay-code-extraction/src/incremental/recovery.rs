//! A single position-preserving retry for syntax outside the bundled grammars.
//! Substitute tokens only for parsing. Extractors still read the author's bytes.
use tree_sitter::{Tree, TreeCursor, ffi::TSTreeCursor};

use crate::incremental::ParseError;

mod cpp;
mod macros;

unsafe extern "C" {
    fn td_repair_c(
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
fn recovery_shape(source: &[u8], candidate: &[u8]) -> Result<Option<usize>, ParseError> {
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
        (1, 0) if last < source.len() as u64 => Ok(Some(last as usize)),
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
        // Finding a node's parent recurses once per level above it, so a repair
        // may only read a tree within the limit.
        if !tree.root_node().has_error()
            || !matches!(self, Self::C | Self::Cpp | Self::TypeScript | Self::Fortran)
            || crate::depth::is_too_deep(&tree)?
        {
            return Ok((tree, false));
        }
        let bytes = source.as_bytes();
        let mut output = bytes.to_vec();
        let changed = match self {
            Self::C => repair_with_cursor(td_repair_c, &tree, bytes, &mut output)?,
            Self::Fortran => repair_with_cursor(td_repair_fortran, &tree, bytes, &mut output)?,
            Self::TypeScript => {
                repair_with_cursor(td_repair_typescript, &tree, bytes, &mut output)?
            }
            Self::Cpp => {
                let wrappers = macros::repair(source, &tree, &mut output);
                cpp::repair(source, &tree, &mut output) || wrappers
            }
            _ => false,
        };
        if changed && let Some(last_edit) = recovery_shape(bytes, &output)? {
            let candidate = std::str::from_utf8(&output)
                .map_err(|_| ParseError::PreparedSourceShapeMismatch)?;
            let repaired = parse(candidate)?;
            if !repaired.root_node().has_error()
                || (matches!(self, Self::Cpp)
                    && unchanged_damaged_suffix(&tree, &repaired, last_edit))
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
fn unchanged_damaged_suffix(original: &Tree, repaired: &Tree, last_edit: usize) -> bool {
    let before = original.root_node();
    let after = repaired.root_node();
    let mut old_cursor = before.walk();
    let mut new_cursor = after.walk();
    let mut original_errors = before
        .children(&mut old_cursor)
        .filter(|n| n.has_error() && n.start_byte() > last_edit);
    for item in after.children(&mut new_cursor).filter(|n| n.has_error()) {
        let Some(old) = original_errors.next() else {
            return false;
        };
        if old.kind_id() != item.kind_id() || old.byte_range() != item.byte_range() {
            return false;
        }
    }
    original_errors.next().is_none()
        && crate::parsed_extraction::syntax_recovery(repaired).unrecovered_sites > 0
}
