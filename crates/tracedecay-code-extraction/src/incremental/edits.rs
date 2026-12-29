//! Blood reads and writes one edit as nine consecutive native words.

use std::mem::offset_of;

use super::{ParseError, ParseInputEdit, ParsePoint};

const EDIT_WORDS: usize = 9;

const _: () = {
    const WORD: usize = size_of::<u64>();
    assert!(size_of::<usize>() == WORD);
    assert!(size_of::<ParsePoint>() == 2 * WORD);
    assert!(offset_of!(ParsePoint, row) == 0);
    assert!(offset_of!(ParsePoint, column) == WORD);
    assert!(size_of::<ParseInputEdit>() == EDIT_WORDS * WORD);
    assert!(align_of::<ParseInputEdit>() == align_of::<u64>());
    assert!(offset_of!(ParseInputEdit, start_byte) == 0);
    assert!(offset_of!(ParseInputEdit, old_end_byte) == WORD);
    assert!(offset_of!(ParseInputEdit, new_end_byte) == 2 * WORD);
    assert!(offset_of!(ParseInputEdit, start_position) == 3 * WORD);
    assert!(offset_of!(ParseInputEdit, old_end_position) == 5 * WORD);
    assert!(offset_of!(ParseInputEdit, new_end_position) == 7 * WORD);
};

unsafe extern "C" {
    fn td_minimal_edit(
        before: *const u8,
        before_len: usize,
        after: *const u8,
        after_len: usize,
        result: *mut u64,
        result_len: usize,
    ) -> u32;
    fn td_prepared_shape(
        source: *const u8,
        source_len: usize,
        prepared: *const u8,
        prepared_len: usize,
    ) -> u32;
    fn td_validate_edits(
        initial: u64,
        expected: u64,
        edits: *const u64,
        edits_len: usize,
        result: *mut u64,
        result_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

pub(super) fn minimal_edit(before: &str, after: &str) -> Result<ParseInputEdit, ParseError> {
    let mut result = [0u64; EDIT_WORDS];
    // SAFETY: Blood borrows both strings and the exclusive result buffer synchronously.
    let (status, trap) = unsafe {
        let status = td_minimal_edit(
            before.as_ptr(),
            before.len(),
            after.as_ptr(),
            after.len(),
            result.as_mut_ptr(),
            result.len(),
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        // SAFETY: The layout above matches the initialized buffer, and every
        // bit pattern is valid for the nine usize fields.
        (1, 0) => Ok(unsafe { result.as_ptr().cast::<ParseInputEdit>().read() }),
        _ => Err(ParseError::EditPlanFailed { status, trap }),
    }
}

pub(super) fn validate_prepared_source(source: &str, prepared: &str) -> Result<(), ParseError> {
    // SAFETY: Both strings remain live and immutable throughout the call.
    let (status, trap) = unsafe {
        let status = td_prepared_shape(
            source.as_ptr(),
            source.len(),
            prepared.as_ptr(),
            prepared.len(),
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Ok(()),
        (2, 0) => Err(ParseError::PreparedSourceShapeMismatch),
        _ => Err(ParseError::EditPlanFailed { status, trap }),
    }
}

pub(super) fn validate_edits(
    initial_len: usize,
    expected_len: usize,
    edits: &[ParseInputEdit],
) -> Result<(), ParseError> {
    let mut result = 0;
    // SAFETY: Each edit contains exactly EDIT_WORDS aligned words with no
    // padding. Blood borrows the slice and one writable word only for this call.
    let (status, trap) = unsafe {
        let status = td_validate_edits(
            initial_len as u64,
            expected_len as u64,
            edits.as_ptr().cast(),
            edits.len() * EDIT_WORDS,
            &mut result,
            1,
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Ok(()),
        (2, 0) => Err(ParseError::InvalidEdit {
            detail: format!("edit {result} has byte bounds outside the evolving source"),
        }),
        (3, 0) => Err(ParseError::InvalidEdit {
            detail: format!("edit {result} overflows source length"),
        }),
        (4, 0) => Err(ParseError::InvalidEdit {
            detail: format!(
                "ordered edits produce {result} bytes but supplied source has {expected_len}"
            ),
        }),
        _ => Err(ParseError::EditPlanFailed { status, trap }),
    }
}
