use napi::Result;

use super::{Coverage, Indexed};
use crate::{blood, native_error};

#[repr(transparent)]
pub(super) struct Report(usize);

#[repr(C)]
pub(super) struct Counts {
    pub(super) listed: u32,
    pub(super) indexed: u32,
    pub(super) partial: u32,
    pub(super) unsupported: u32,
    pub(super) abstentions: u32,
    pub(super) limited: bool,
}

#[repr(C)]
struct Text {
    address: usize,
    length: usize,
}

impl From<&str> for Text {
    fn from(value: &str) -> Self {
        Self {
            address: value.as_ptr() as usize,
            length: value.len(),
        }
    }
}

#[repr(C)]
struct Omission {
    path: Text,
    reason: Text,
}

unsafe extern "C" {
    fn td_store_report(
        id: *const u8,
        id_len: usize,
        provider: *const u8,
        provider_len: usize,
        counts: *const Counts,
        counts_len: usize,
        omissions: *const Omission,
        len: usize,
    ) -> usize;
    fn td_release_report(handle: usize);
}

impl Report {
    pub(super) fn new(indexed: &Indexed) -> Result<Self> {
        let counts = Counts {
            listed: indexed.coverage.files_listed,
            indexed: indexed.coverage.files_indexed,
            partial: indexed.coverage.files_partial,
            unsupported: indexed.coverage.files_unsupported,
            abstentions: indexed.coverage.edge_abstentions,
            limited: indexed.coverage.test_attribution_limited,
        };
        let omissions: Vec<Omission> = indexed
            .coverage
            .not_read
            .iter()
            .map(|not_read| Omission {
                path: Text::from(not_read.path.as_str()),
                reason: Text::from(not_read.reason.as_str()),
            })
            .collect();
        let handle = blood::checked(unsafe {
            td_store_report(
                indexed.generation.as_ptr(),
                indexed.generation.len(),
                indexed.coverage.test_provider_state.as_ptr(),
                indexed.coverage.test_provider_state.len(),
                &counts,
                1,
                omissions.as_ptr(),
                omissions.len(),
            )
        })?;
        if handle == 0 {
            return Err(native_error("cannot allocate Blood generation report"));
        }
        Ok(Self(handle))
    }

    pub(super) fn render(&self) -> Result<(String, Coverage)> {
        super::render::read(self.0)
    }
}

impl Drop for Report {
    fn drop(&mut self) {
        if self.0 != 0 {
            // SAFETY: the handle is owned by this report and released once.
            unsafe { td_release_report(self.0) }
        }
    }
}
