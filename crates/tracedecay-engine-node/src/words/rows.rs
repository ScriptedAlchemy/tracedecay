//! Blood owns the immutable rows and every rule that reads them. Arc
//! synchronizes their last release across the index, worker threads and views
//! that outlive a refresh or clear.
use std::mem::ManuallyDrop;
use std::sync::Arc;

use napi::Result;

use super::vocabulary::Mark;
use super::{Holders, Ranked, lent};
use crate::{blood, native_error};

/// Blood reads both fields through a pin.
#[repr(C)]
struct Block {
    address: usize,
    len: usize,
}

impl Drop for Block {
    fn drop(&mut self) {
        // SAFETY: the last owner returns this allocation to its creating service.
        unsafe { td_drop_words(self.address as *mut u32) }
    }
}

unsafe extern "C" {
    fn td_pool_open() -> usize;
    fn td_pool_drop(handle: usize, release: usize);
    fn td_drop_words(address: *mut u32);
    fn td_word_rank(
        pins: *const usize,
        len: usize,
        marks: *const Mark,
        mark_len: usize,
        count: usize,
        files: *mut u32,
        file_len: usize,
        scores: *mut u8,
        score_len: usize,
        declared: *mut u8,
        declared_len: usize,
        every: *mut u8,
        every_len: usize,
    ) -> u32;
    fn td_word_parts(
        pins: *const usize,
        len: usize,
        marks: *const Mark,
        mark_len: usize,
        count: usize,
        files: *mut u32,
        file_len: usize,
    ) -> u32;
    fn td_word_holders(
        pins: *const usize,
        len: usize,
        ids: *const u32,
        count: usize,
        context: u64,
        held: u64,
    ) -> u32;
}

pub(super) extern "C" fn create(address: usize, count: usize) -> usize {
    Arc::into_raw(Arc::new(Block {
        address,
        len: count,
    })) as usize
}

pub(super) unsafe extern "C" fn live(pin: usize) -> bool {
    // SAFETY: Blood passes one live strong reference owned by the pool.
    let words = ManuallyDrop::new(unsafe { Arc::from_raw(pin as *const Block) });
    Arc::strong_count(&words) > 1
}

pub(super) unsafe extern "C" fn retain(pin: usize) -> usize {
    // SAFETY: the caller holds a live strong reference during this call.
    unsafe { Arc::increment_strong_count(pin as *const Block) };
    pin
}

pub(super) unsafe extern "C" fn release(pin: usize) {
    // SAFETY: Blood returns one live strong reference from create or retain.
    drop(unsafe { Arc::from_raw(pin as *const Block) });
}

/// The rows that checkouts share, kept while anything refers to them.
#[derive(Default)]
pub(super) struct Pool(usize);

impl Drop for Pool {
    fn drop(&mut self) {
        if self.0 != 0 {
            // SAFETY: this pool exclusively owns its handle, and Blood releases
            // only the strong references retained by the pool.
            unsafe { td_pool_drop(self.0, release as *const () as usize) }
        }
    }
}

impl Pool {
    pub(super) fn handle(&mut self) -> Result<usize> {
        if self.0 == 0 {
            // SAFETY: Blood returns a fresh pool handle or zero on allocation failure.
            self.0 = blood::checked(unsafe { td_pool_open() })?;
            if self.0 == 0 {
                return Err(native_error("cannot allocate word pool"));
            }
        }
        Ok(self.0)
    }
}

/// One pin for each listed file, or zero for a file without words.
pub(super) struct Rows(Vec<usize>);

impl Drop for Rows {
    fn drop(&mut self) {
        for &pin in self.0.iter().filter(|&&pin| pin != 0) {
            // SAFETY: `retained` took one strong reference for each entry.
            unsafe { release(pin) }
        }
    }
}

impl Rows {
    /// # Safety
    /// Each nonzero pin must have a live strong reference during this call.
    pub(super) unsafe fn retained(pins: &[usize]) -> Self {
        for &pin in pins.iter().filter(|&&pin| pin != 0) {
            // SAFETY: guaranteed by the caller.
            unsafe { retain(pin) };
        }
        Self(pins.to_vec())
    }

    fn found(&self, count: u32) -> Result<usize> {
        let count = blood::checked(count)? as usize;
        if count > self.0.len() {
            return Err(native_error("word outside retained vocabulary"));
        }
        Ok(count)
    }

    pub(super) fn rank(&self, marks: &[Mark], parts: usize) -> Result<Ranked> {
        let len = self.0.len();
        let mut files = vec![0; len];
        let [mut scores, mut declared, mut every] = [(); 3].map(|()| vec![0; len]);
        // SAFETY: this view pins every row. The outputs are disjoint.
        let count = self.found(unsafe {
            td_word_rank(
                self.0.as_ptr(),
                len,
                marks.as_ptr(),
                marks.len(),
                parts,
                files.as_mut_ptr(),
                len,
                scores.as_mut_ptr(),
                len,
                declared.as_mut_ptr(),
                len,
                every.as_mut_ptr(),
                len,
            )
        })?;
        files.truncate(count);
        for row in [&mut scores, &mut declared, &mut every] {
            row.truncate(count);
        }
        Ok(Ranked {
            files: files.into(),
            scores: scores.into(),
            declared: declared.into(),
            every: every.into(),
        })
    }

    pub(super) fn holding(&self, marks: &[Mark], parts: usize) -> Result<Vec<u32>> {
        let mut files = vec![0; self.0.len()];
        // SAFETY: this view pins every row. The output is exclusive.
        let count = self.found(unsafe {
            td_word_parts(
                self.0.as_ptr(),
                self.0.len(),
                marks.as_ptr(),
                marks.len(),
                parts,
                files.as_mut_ptr(),
                files.len(),
            )
        })?;
        files.truncate(count);
        Ok(files)
    }

    pub(super) fn holders(&self, ids: &[u32]) -> Result<Vec<Holders>> {
        let mut answers = Vec::with_capacity(ids.len());
        // SAFETY: this view pins every row, and Blood uses the answers only
        // through `held` before it returns.
        let status = blood::checked(unsafe {
            td_word_holders(
                self.0.as_ptr(),
                self.0.len(),
                ids.as_ptr(),
                ids.len(),
                std::ptr::from_mut(&mut answers) as u64,
                held as *const () as u64,
            )
        })?;
        if status != 1 || answers.len() != ids.len() {
            return Err(native_error("invalid word evidence output"));
        }
        Ok(answers)
    }
}

unsafe extern "C" fn held(
    context: u64,
    files: *const u32,
    len: usize,
    evidence: *const u8,
    evidence_len: usize,
) -> u32 {
    // SAFETY: `holders` lends its answers, and Blood lends both lists.
    unsafe {
        let answers = &mut *(context as *mut Vec<Holders>);
        answers.push(Holders {
            files: lent(files, len).to_vec().into(),
            evidence: lent(evidence, evidence_len).to_vec().into(),
        });
    }
    1
}
