//! The provider lends Blood canonical file comparisons and initializes only
//! admitted slots. Path order comes from the validated source roster.
use std::cmp::Ordering;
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
pub(crate) struct Roster {
    address: usize,
    capacity: u32,
    readable: u32,
    count: usize,
    remaining: usize,
    retained: u64,
}

#[repr(C)]
struct FileAdmission {
    bytes: usize,
    readable: bool,
    identical: bool,
    statements: u64,
}

struct Lookup<'a> {
    rows: &'a [PreparedFile],
    path: &'a str,
}

/// Where Blood places `left` against `right` in canonical path order.
pub(super) fn path_side(left: &str, right: &str) -> u32 {
    match left.cmp(right) {
        Ordering::Less => 1,
        Ordering::Equal => 2,
        Ordering::Greater => 3,
    }
}

unsafe extern "C" fn compare(context: usize, row: usize) -> u32 {
    // SAFETY: Blood lends the caller's stack context for this call only.
    let lookup = unsafe { &*(context as *const Lookup<'_>) };
    lookup.rows.get(row).map_or(0, |row| {
        path_side(lookup.path, row.file.logical_path.as_str())
    })
}

unsafe extern "C" {
    fn td_roster(state: *mut Roster, capacity: usize, stride: usize, budget: usize) -> u32;
    fn td_append_file(
        state: *mut Roster,
        flags: *mut u8,
        len: usize,
        input: *const FileAdmission,
        input_len: usize,
    ) -> u32;
    fn td_roster_row(count: usize, context: usize, compare: usize) -> u64;
    fn td_release_roster(state: *mut Roster);
}

impl Roster {
    pub(super) fn new(capacity: usize) -> Result<Self> {
        let mut state = Self {
            address: 0,
            capacity: 0,
            count: 0,
            remaining: 0,
            readable: 0,
            retained: 0,
        };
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
        let input = FileAdmission {
            bytes: row.bytes,
            readable: row.captured.is_some(),
            identical,
            statements: size_of_val(row.statements.as_ref()) as u64,
        };
        let status =
            unsafe { td_append_file(self, self.flags(), self.capacity as usize, &input, 1) };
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

    pub(crate) fn get(&self, path: &str) -> Option<&PreparedFile> {
        let rows = self.rows();
        let lookup = Lookup { rows, path };
        // SAFETY: the callback matches the declared ABI and lookup outlives it.
        let row = unsafe {
            td_roster_row(
                rows.len(),
                ptr::from_ref(&lookup) as usize,
                compare as *const () as usize,
            )
        };
        rows.get(usize::try_from(row).ok()?.checked_sub(1)?)
    }

    pub(crate) fn take_sources(&mut self) -> Vec<CodeIndexCapturedFileV1> {
        // SAFETY: the outline consumes captured inputs but leaves every slot initialized.
        let rows =
            unsafe { slice::from_raw_parts_mut(self.address as *mut PreparedFile, self.count) };
        rows.iter_mut()
            .filter_map(|row| row.captured.take())
            .collect()
    }

    // The flag suffix is disjoint from the prepared rows borrowed during assembly.
    pub(crate) fn plan_storage(&mut self) -> *mut u8 {
        self.flags()
    }

    pub(crate) fn extraction_inputs(&self, flags: &[u8]) -> Vec<CodeIndexCapturedFileV1> {
        self.rows()
            .iter()
            .zip(flags)
            .filter(|(_, flag)| **flag == 1)
            .filter_map(|(row, _)| row.captured.clone())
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
