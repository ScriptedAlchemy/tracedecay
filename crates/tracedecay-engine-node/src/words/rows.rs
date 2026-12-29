//! Blood owns the immutable rows. Arc synchronizes their last release across
//! the index, worker threads and views that outlive a refresh or clear.
use std::mem::ManuallyDrop;
use std::sync::Arc;

use napi::Result;

use crate::{blood, native_error};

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

#[derive(Clone)]
pub(super) struct FileWords(Arc<Block>);

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub(super) struct Mark {
    pub score: u8,
    pub parts: u8,
}

#[repr(C)]
#[derive(Default)]
pub(super) struct Rank {
    pub best: u8,
    pub declared: u8,
    pub every: u8,
}

unsafe extern "C" {
    fn td_pool_open() -> usize;
    fn td_pool_share(
        handle: usize,
        hash: u64,
        words: *const u32,
        len: usize,
        create: usize,
        live: usize,
        release: usize,
        output: *mut usize,
        output_len: usize,
    ) -> u32;
    fn td_pool_drop(handle: usize, release: usize);
    fn td_drop_words(address: *mut u32);
    fn td_rank_words(
        words: *const u32,
        len: usize,
        marks: *const Mark,
        mark_len: usize,
        count: usize,
        filter: bool,
        output: *mut Rank,
    ) -> u32;
    fn td_word_evidence(
        words: *const u32,
        len: usize,
        ids: *const u32,
        count: usize,
        hits: *mut u8,
        capacity: usize,
    ) -> u32;
}

extern "C" fn create(address: usize, count: usize) -> usize {
    Arc::into_raw(Arc::new(Block {
        address,
        len: count,
    })) as usize
}

unsafe extern "C" fn live(pin: usize) -> bool {
    // SAFETY: Blood passes one live strong reference owned by the pool.
    let words = ManuallyDrop::new(unsafe { Arc::from_raw(pin as *const Block) });
    Arc::strong_count(&words) > 1
}

#[derive(Default)]
pub(super) struct Pool {
    handle: usize,
    bytes: usize,
}

impl Drop for Pool {
    fn drop(&mut self) {
        if self.handle != 0 {
            // SAFETY: this pool exclusively owns its handle, and Blood releases
            // only the strong references retained by the pool.
            unsafe { td_pool_drop(self.handle, FileWords::release_pin as *const () as usize) }
        }
    }
}

impl Pool {
    pub(super) fn bytes(&self) -> usize {
        self.bytes
    }

    pub(super) fn share(&mut self, hash: u64, words: &[u32]) -> Result<Option<FileWords>> {
        if self.handle == 0 {
            // SAFETY: Blood returns a fresh pool handle or zero on allocation failure.
            let handle = blood::checked(unsafe { td_pool_open() })?;
            if handle == 0 {
                return Err(native_error("cannot allocate word pool"));
            }
            self.handle = handle;
        }

        let mut output = [0; 2];
        // SAFETY: words is immutable and output has exactly two initialized slots.
        // Blood retains one pin and calls the supplied lifecycle callbacks only
        // while its handle is live.
        let status = blood::checked(unsafe {
            td_pool_share(
                self.handle,
                hash,
                words.as_ptr(),
                words.len(),
                create as *const () as usize,
                live as *const () as usize,
                FileWords::release_pin as *const () as usize,
                output.as_mut_ptr(),
                output.len(),
            )
        })?;
        self.bytes = output[1];
        match status {
            1 if output[0] != 0 => {
                // SAFETY: Blood returned a live pin owned by the pool.
                Ok(Some(unsafe { FileWords::from_pin(output[0]) }))
            }
            2 => Ok(None),
            3 => Err(native_error("cannot allocate word row")),
            _ => Err(native_error("invalid word pool row")),
        }
    }
}

impl FileWords {
    pub(super) unsafe extern "C" fn retain_pin(borrowed: usize) -> usize {
        // SAFETY: publication borrows a live FileWords until this call returns.
        let words = unsafe { &*(borrowed as *const Self) };
        Arc::into_raw(Arc::clone(&words.0)) as usize
    }

    pub(super) unsafe extern "C" fn release_pin(pin: usize) {
        // SAFETY: Blood returns one live strong reference from retain_pin.
        drop(unsafe { Arc::from_raw(pin as *const Block) });
    }

    pub(super) unsafe fn from_pin(pin: usize) -> Self {
        let ptr = pin as *const Block;
        // SAFETY: the owner keeps the original pin live throughout this borrow.
        // The view takes an independent strong reference.
        unsafe {
            Arc::increment_strong_count(ptr);
            Self(Arc::from_raw(ptr))
        }
    }

    fn words(&self) -> &[u32] {
        // SAFETY: the Arc pins all initialized words, including the empty allocation.
        unsafe { std::slice::from_raw_parts(self.0.address as *const u32, self.0.len) }
    }

    pub(super) fn len(&self) -> usize {
        self.0.len
    }

    pub(super) fn rank(&self, marks: &[Mark], count: usize, filter: bool) -> Result<Rank> {
        let mut result = Rank::default();
        // SAFETY: the immutable row and vocabulary live through this call.
        if blood::checked(unsafe {
            td_rank_words(
                self.words().as_ptr(),
                self.len(),
                marks.as_ptr(),
                marks.len(),
                count,
                filter,
                &mut result,
            )
        })? != 1
        {
            return Err(native_error("word outside retained vocabulary"));
        }
        Ok(result)
    }

    pub(super) fn evidence(&self, ids: &[u32], hits: &mut [u8]) -> Result<()> {
        // SAFETY: hits is exclusive and Blood validates the output length.
        if blood::checked(unsafe {
            td_word_evidence(
                self.words().as_ptr(),
                self.len(),
                ids.as_ptr(),
                ids.len(),
                hits.as_mut_ptr(),
                hits.len(),
            )
        })? != 1
        {
            return Err(native_error("invalid word evidence output"));
        }
        Ok(())
    }
}
