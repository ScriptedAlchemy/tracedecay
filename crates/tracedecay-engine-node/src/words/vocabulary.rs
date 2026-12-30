//! Views keep the Blood handle alive across refresh and clear. Blood locks the
//! vocabulary and reads only the prefix that existed when a view was listed.
use std::sync::Arc;

use napi::{Env, Error, Result, Status, Unknown, sys};

use super::{WordView, lent};
use crate::{blood, native_error};

#[repr(u32)]
pub(super) enum Query {
    Rank,
    Holding,
    Holders,
}

unsafe extern "C" {
    fn td_vocabulary_open() -> usize;
    fn td_vocabulary_drop(handle: usize);
    fn td_node_values() -> *const std::ffi::c_void;
    fn td_word_query(
        api: *const std::ffi::c_void,
        env: sys::napi_env,
        pins: *const usize,
        len: usize,
        handle: usize,
        count: usize,
        mode: Query,
        phrase: *const u8,
        bytes: usize,
        ends: *const usize,
        parts: usize,
        lower: usize,
        out: *mut sys::napi_value,
    ) -> i32;
}

pub(super) struct Vocabulary(pub(super) usize);

impl Vocabulary {
    pub(super) fn open() -> Result<Arc<Self>> {
        // SAFETY: Blood returns a fresh handle or zero on allocation failure.
        let handle = blood::checked(unsafe { td_vocabulary_open() })?;
        if handle == 0 {
            return Err(native_error("cannot allocate word vocabulary"));
        }
        Ok(Arc::new(Self(handle)))
    }
}

impl Drop for Vocabulary {
    fn drop(&mut self) {
        // SAFETY: the last view and the index have released this handle.
        unsafe { td_vocabulary_drop(self.0) }
    }
}

// Whole-word conversion handles expansions and context-sensitive final sigma.
unsafe extern "C" fn lower(word: *const u8, len: usize, out: *mut u8, capacity: usize) -> usize {
    // SAFETY: Blood lends a non-ASCII word and separate writable scratch space.
    let Ok(word) = std::str::from_utf8(unsafe { lent(word, len) }) else {
        return usize::MAX;
    };
    let value = word.to_lowercase();
    if value.len() > capacity {
        return usize::MAX;
    }
    // SAFETY: the checked output fits and cannot alias the new string.
    unsafe { std::ptr::copy_nonoverlapping(value.as_ptr(), out, value.len()) };
    value.len()
}

impl WordView {
    pub(super) fn query<'env>(
        &self,
        env: &'env Env,
        mode: Query,
        parts: &[String],
    ) -> Result<Unknown<'env>> {
        let mut text = String::new();
        let ends = parts
            .iter()
            .map(|part| {
                text.push_str(part);
                text.len()
            })
            .collect::<Vec<_>>();
        let pins = self.rows.pins();
        let mut out = std::ptr::null_mut();
        // SAFETY: this view pins the rows and vocabulary. Blood borrows the
        // inputs and Node handles only for this synchronous JS-thread call.
        let status = unsafe {
            td_word_query(
                td_node_values(),
                env.raw(),
                pins.as_ptr(),
                pins.len(),
                self.vocabulary.0,
                self.word_count,
                mode,
                text.as_ptr(),
                text.len(),
                ends.as_ptr(),
                ends.len(),
                lower as *const () as usize,
                &mut out,
            )
        };
        match blood::checked(status)? {
            // SAFETY: a successful query yields a handle in this JS scope.
            0 if !out.is_null() => Ok(unsafe { Unknown::from_raw_unchecked(env.raw(), out) }),
            code if code > 0 => Err(Error::new(
                Status::from(code),
                "cannot construct word query result",
            )),
            _ => Err(native_error("invalid word query result")),
        }
    }
}
