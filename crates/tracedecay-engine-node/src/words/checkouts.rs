//! The head is the only persistent checkout handle. Readers can inspect it
//! concurrently until their join. Blood then publishes and retires rows alone.
use napi::Result;

use super::Stamp;
use super::rows::release;
use crate::{blood, native_error};

unsafe extern "C" {
    fn td_checkout_select(head: usize, root: *const u8, bytes: usize, release: usize) -> usize;
    fn td_checkout_drop(head: usize, release: usize);
    fn td_checkout_known(
        head: usize,
        key: u64,
        hosted: bool,
        version: *const u8,
        len: usize,
        size: u64,
        stamp: u64,
    ) -> bool;
}

#[derive(Default)]
pub(super) struct Checkouts(usize);

impl Drop for Checkouts {
    fn drop(&mut self) {
        // SAFETY: the last owner releases every remaining pin exactly once.
        unsafe { td_checkout_drop(self.0, release as *const () as usize) }
    }
}

impl Checkouts {
    pub(super) fn select(&mut self, root: &str) -> Result<()> {
        // SAFETY: the old list is exclusively held. Blood copies the root on a miss.
        let head = blood::checked(unsafe {
            td_checkout_select(
                self.0,
                root.as_ptr(),
                root.len(),
                release as *const () as usize,
            )
        })?;
        if head == 0 {
            return Err(native_error("cannot allocate word checkout"));
        }
        self.0 = head;
        Ok(())
    }

    pub(super) fn known(&self, key: u64, version: Option<&str>, stamp: Stamp) -> Result<bool> {
        let bytes = version.unwrap_or_default();
        // SAFETY: source lanes borrow the selected root read-only until they join.
        blood::checked(unsafe {
            td_checkout_known(
                self.0,
                key,
                version.is_some(),
                bytes.as_ptr(),
                bytes.len(),
                stamp.size,
                stamp.key,
            )
        })
    }

    /// The selected checkout, which only a running refresh may change.
    pub(super) fn head(&self) -> usize {
        self.0
    }
}
