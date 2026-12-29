//! Blood owns the immutable rows. Arc synchronizes their last release across
//! the index, worker threads and views that outlive a refresh or clear.
use std::borrow::Borrow;
use std::hash::{Hash, Hasher};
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

impl Borrow<[u32]> for FileWords {
    fn borrow(&self) -> &[u32] {
        self.words()
    }
}

impl PartialEq for FileWords {
    fn eq(&self, other: &Self) -> bool {
        self.words() == other.words()
    }
}

impl Eq for FileWords {}

impl Hash for FileWords {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.words().hash(state);
    }
}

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
    fn td_store_words(
        used: usize,
        words: *const u32,
        len: usize,
        output: *mut usize,
        capacity: usize,
    ) -> u32;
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
        // SAFETY: the checkout still owns the original pin throughout this
        // borrow. The view takes an independent strong reference.
        unsafe {
            Arc::increment_strong_count(ptr);
            Self(Arc::from_raw(ptr))
        }
    }

    pub(super) fn store(used: usize, words: &[u32]) -> Result<Option<Self>> {
        let mut address = 0;
        // SAFETY: Blood copies the entire slice before returning a non-null address.
        match blood::checked(unsafe {
            td_store_words(used, words.as_ptr(), words.len(), &mut address, 1)
        })? {
            1 if address != 0 => Ok(Some(Self(Arc::new(Block {
                address,
                len: words.len(),
            })))),
            2 => Ok(None),
            3 => Err(native_error("cannot allocate word row")),
            _ => Err(native_error("invalid word row")),
        }
    }

    fn words(&self) -> &[u32] {
        // SAFETY: the Arc pins all initialized words, including the empty allocation.
        unsafe { std::slice::from_raw_parts(self.0.address as *const u32, self.0.len) }
    }

    pub(super) fn len(&self) -> usize {
        self.0.len
    }
    pub(super) fn in_use(&self) -> bool {
        Arc::strong_count(&self.0) > 1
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
