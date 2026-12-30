//! The prepared files of one generation. Blood allocates the roster, holds
//! its budget and sets one extraction flag per file. Rust fills each slot.
use std::sync::Arc;
use std::{ptr, slice};

use napi::Result;
use tracedecay_code_index::production::CodeIndexCapturedFileV1;

use super::{MAX_SOURCE_BYTES, PreparedFile};
use crate::{blood, invalid_input, native_error};

const _: () = assert!(align_of::<PreparedFile>() <= 16 && size_of::<PreparedFile>() > 0);
const _: fn() = || {
    fn shareable<T: Send + Sync>() {}
    shareable::<PreparedFile>();
};

#[repr(C)]
#[derive(Default)]
pub(crate) struct Roster {
    address: usize,
    capacity: u32,
    readable: u32,
    count: usize,
    remaining: usize,
    retained: u64,
}

unsafe extern "C" {
    fn td_roster(state: *mut Roster, capacity: usize, stride: usize, budget: usize) -> u32;
    fn td_append_file(
        state: *mut Roster,
        flags: *mut u8,
        len: usize,
        file: u64,
        identical: bool,
    ) -> u32;
    fn td_release_roster(state: *mut Roster);
}

impl Roster {
    pub(super) fn new(capacity: usize) -> Result<Self> {
        let mut state = Self::default();
        // SAFETY: Blood writes into an empty record and allocates a non-null
        // address even for an empty manifest.
        if blood::checked(unsafe {
            td_roster(
                &mut state,
                capacity,
                size_of::<PreparedFile>(),
                MAX_SOURCE_BYTES,
            )
        })? != 1
        {
            return Err(native_error("cannot allocate prepared file roster"));
        }
        Ok(state)
    }

    fn flags(&self) -> *mut u8 {
        (self.address as *mut PreparedFile)
            .wrapping_add(self.capacity as usize)
            .cast()
    }

    pub(super) fn push(&mut self, row: PreparedFile, identical: bool) -> Result<()> {
        let slot = self.count;
        // SAFETY: Blood owns the flag suffix and admits at most one new record.
        // Initialize that slot before any fallible operation, including trap handling.
        let status = unsafe {
            td_append_file(
                self,
                self.flags(),
                self.capacity as usize,
                row.source.file,
                identical,
            )
        };
        if self.count > slot {
            unsafe { (self.address as *mut PreparedFile).add(slot).write(row) };
        }
        match blood::checked(status)? {
            1 => Ok(()),
            2 => Err(invalid_input("source exceeds the 8 MiB roster limit")),
            _ => Err(native_error("invalid prepared file slot")),
        }
    }

    pub(crate) fn readable(&self) -> bool {
        self.readable != 0
    }

    pub(crate) fn len(&self) -> usize {
        self.count
    }

    pub(crate) fn bytes(&self) -> u64 {
        self.retained
    }

    pub(crate) fn rows(&self) -> &[PreparedFile] {
        // SAFETY: push completes the prefix before a shared borrow is possible.
        unsafe { slice::from_raw_parts(self.address as *const PreparedFile, self.count) }
    }

    /// The file at `path`. Rows keep the byte order of their paths.
    pub(crate) fn get(&self, path: &str) -> Option<&PreparedFile> {
        let rows = self.rows();
        let row = rows
            .binary_search_by(|row| row.file.logical_path.as_str().cmp(path))
            .ok()?;
        rows.get(row)
    }

    pub(crate) fn take_sources(&mut self) -> Vec<CodeIndexCapturedFileV1> {
        self.sources(|_| true)
    }

    // The flag suffix is disjoint from the prepared rows borrowed during assembly.
    pub(crate) fn plan_storage(&mut self) -> *mut u8 {
        self.flags()
    }

    pub(crate) fn extraction_inputs(&self, flags: &[u8]) -> Vec<CodeIndexCapturedFileV1> {
        self.sources(|row| flags.get(row) == Some(&1))
    }

    /// Copies for the extractor, whose files outlive this borrow.
    fn sources(&self, wanted: impl Fn(usize) -> bool) -> Vec<CodeIndexCapturedFileV1> {
        self.rows()
            .iter()
            .enumerate()
            .filter(|(row, _)| wanted(*row))
            .filter_map(|(_, row)| {
                Some(CodeIndexCapturedFileV1 {
                    file_occurrence_id: row.file.file_occurrence_id.clone(),
                    source_bytes: Arc::from(&row.captured.as_ref()?.source_bytes[..]),
                })
            })
            .collect()
    }
}

impl Drop for Roster {
    fn drop(&mut self) {
        if self.address == 0 {
            return;
        }
        // SAFETY: only admitted records require their provider destructor.
        // The trailing plan has no destructor. Blood releases the whole block.
        unsafe {
            ptr::drop_in_place(ptr::slice_from_raw_parts_mut(
                self.address as *mut PreparedFile,
                self.count,
            ));
            td_release_roster(self);
        }
    }
}
