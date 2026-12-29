//! The head is the only persistent checkout handle. Readers can inspect it
//! concurrently until their join. All publication and retirement is exclusive.
use napi::Result;

use super::{FileRow, FileWords, Kind, Stamp};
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
    fn td_checkout_put(
        head: usize,
        key: u64,
        size: u64,
        stamp: u64,
        flags: u64,
        version: *const u8,
        len: usize,
        pin: usize,
        retain: usize,
        release: usize,
    ) -> bool;
    fn td_checkout_view(
        head: usize,
        keys: *const u64,
        len: usize,
        checked: usize,
        output: *mut u64,
        words: usize,
    ) -> bool;
    fn td_checkout_finish(head: usize, release: usize) -> usize;
}

#[derive(Default)]
pub(super) struct Checkouts(usize);

impl Drop for Checkouts {
    fn drop(&mut self) {
        // SAFETY: the last owner releases every remaining pin exactly once.
        unsafe { td_checkout_drop(self.0, FileWords::release_pin as *const () as usize) }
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
                FileWords::release_pin as *const () as usize,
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

    pub(super) fn put(&mut self, key: u64, row: FileRow, words: Option<FileWords>) -> Result<()> {
        let flags = match row.kind {
            Kind::Text => 0,
            Kind::Data => 1,
            Kind::Link => 2,
        } | (u64::from(row.settled) << 2)
            | (u64::from(row.version.is_some()) << 3);
        let version = row.version.as_deref().unwrap_or_default();
        let pin = words
            .as_ref()
            .map_or(0, |words| std::ptr::from_ref(words) as usize);
        // SAFETY: the borrowed block and version live through the call.
        // Blood acquires its own reference before replacing any old pin.
        if !blood::checked(unsafe {
            td_checkout_put(
                self.0,
                key,
                row.stamp.size,
                row.stamp.key,
                flags,
                version.as_ptr(),
                version.len(),
                pin,
                FileWords::retain_pin as *const () as usize,
                FileWords::release_pin as *const () as usize,
            )
        })? {
            return Err(native_error("cannot allocate checkout file"));
        }
        Ok(())
    }

    pub(super) fn view(&mut self, keys: &[u64], checked: usize) -> Result<(Vec<[u64; 3]>, usize)> {
        let mut rows = vec![[0; 3]; keys.len()];
        // SAFETY: Blood writes only the completed prefix. Every returned pin
        // belongs to a touched row, so pruning cannot retire it.
        if !blood::checked(unsafe {
            td_checkout_view(
                self.0,
                keys.as_ptr(),
                keys.len(),
                checked,
                rows.as_mut_ptr().cast(),
                rows.len() * 3,
            )
        })? {
            return Err(native_error("invalid checkout view"));
        }
        // SAFETY: no readers remain and the selected root is exclusively held.
        let bytes = blood::checked(unsafe {
            td_checkout_finish(self.0, FileWords::release_pin as *const () as usize)
        })?;
        Ok((rows, bytes))
    }
}
