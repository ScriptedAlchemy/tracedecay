//! Answers that Blood writes, by handle.
use std::mem::ManuallyDrop;

use crate::{Error, Result, native_error};

unsafe extern "C" {
    fn td_lend_failure(
        code: *const u8,
        code_len: usize,
        message: *const u8,
        message_len: usize,
    ) -> u64;
    fn td_release_answer(tape: u64);
}

/// A finished answer in Blood.
pub(crate) struct Answer(u64);

impl Answer {
    pub(crate) fn adopt(tape: u64) -> Result<Self> {
        if tape == 0 {
            return Err(native_error("cannot store code engine answer"));
        }
        Ok(Self(tape))
    }

    /// The caller releases it.
    pub(crate) fn into_raw(self) -> u64 {
        ManuallyDrop::new(self).0
    }
}

impl Drop for Answer {
    fn drop(&mut self) {
        // SAFETY: this value is the only owner of its tape.
        unsafe { td_release_answer(self.0) }
    }
}

impl Error {
    /// A tape with the failure, or 0 without memory for it.
    pub(crate) fn publish(&self) -> u64 {
        // SAFETY: Blood copies both texts during the call.
        unsafe {
            td_lend_failure(
                self.code.as_ptr(),
                self.code.len(),
                self.reason.as_ptr(),
                self.reason.len(),
            )
        }
    }
}
