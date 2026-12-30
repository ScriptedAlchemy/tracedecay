//! Blood owns the immutable rows and every rule that reads them. Arc
//! synchronizes their last release across the index, worker threads and views
//! that outlive a refresh or clear.
use std::mem::ManuallyDrop;
use std::sync::Arc;

use napi::Result;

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

    pub(super) fn pins(&self) -> &[usize] {
        &self.0
    }
}
