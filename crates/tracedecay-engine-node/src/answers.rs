//! What Blood keeps of one generation beside its files. Every answer comes back
//! as a tape that Blood wrote.
use tracedecay_code_index::blood::Text;
use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;
use tracedecay_domain::telemetry;

use crate::capture::Roster;
use crate::tape::Answer;
use crate::{Control, Result, blood, native_error};

unsafe extern "C" {
    fn td_seal_index(
        generation: u64,
        roster: u64,
        telemetry: u64,
        job: usize,
        sealed: *mut [u64; 2],
        len: usize,
    ) -> u32;
    fn td_seal_reason(status: u32, reason: *mut u8, len: usize) -> usize;
    fn td_release_sealed_index(index: u64);
    fn td_store_report(generation: u64, index: u64, roster: u64) -> u64;
    fn td_store_unread(roster: u64) -> u64;
    fn td_release_report(report: u64);
    fn td_indexed(report: u64, commit: &Text) -> u64;
    fn td_outline(files: *const u64, file_count: usize, roster: u64) -> u64;
}

/// The counts, omissions and partial paths of one published generation.
#[repr(transparent)]
pub(crate) struct Report(u64);

impl Report {
    fn open(report: u64) -> Result<Self> {
        if report == 0 {
            return Err(native_error("cannot store Blood generation report"));
        }
        Ok(Self(report))
    }

    pub(crate) fn of(index: &GenerationIndex, prepared: &Roster) -> Result<Self> {
        // SAFETY: every handle has an owner here, and Blood copies what the
        // report keeps.
        Self::open(blood::checked(unsafe {
            td_store_report(index.stored, index.handle, prepared.handle())
        })?)
    }

    /// The report of a generation without a readable file. It names itself by
    /// the content identity and the omissions of its roster.
    pub(crate) fn unread(prepared: &Roster) -> Result<Self> {
        // SAFETY: as in `of`.
        Self::open(blood::checked(unsafe {
            td_store_unread(prepared.handle())
        })?)
    }

    pub(crate) fn indexed(&self, commit: Option<&str>) -> Result<Answer> {
        // SAFETY: this value owns the report, and the commit outlives the call.
        Answer::adopt(blood::checked(unsafe {
            td_indexed(self.0, &commit.into())
        })?)
    }
}

impl Drop for Report {
    fn drop(&mut self) {
        // SAFETY: this value was the only owner. Zero releases nothing.
        unsafe { td_release_report(self.0) }
    }
}

/// The declarations of files that no generation seals.
pub(crate) fn outline(files: &[u64], prepared: &Roster) -> Result<Answer> {
    // SAFETY: the caller and the roster own the handles through this call.
    Answer::adopt(blood::checked(unsafe {
        td_outline(files.as_ptr(), files.len(), prepared.handle())
    })?)
}

/// A published generation with the tables that Blood derives from it. The read
/// entries of engine/blood/read_entries.blood open the first two fields.
#[repr(C)]
pub(crate) struct GenerationIndex {
    stored: u64,
    handle: u64,
    bytes: u64,
    pub(crate) sealed: CodeIndexPublishedGenerationV1,
}

impl GenerationIndex {
    pub(crate) fn prepare(
        sealed: CodeIndexPublishedGenerationV1,
        prepared: &Roster,
        control: &Control,
    ) -> Result<Self> {
        let mut index = [0; 2];
        // SAFETY: every input outlives this call, and Blood keeps no address.
        let status = blood::checked(unsafe {
            td_seal_index(
                sealed.stored(),
                prepared.handle(),
                telemetry::handle(),
                control.cell.address(),
                &mut index,
                index.len(),
            )
        })?;
        match status {
            1 => {
                let [handle, bytes] = index;
                return Ok(Self {
                    stored: sealed.stored(),
                    handle,
                    bytes,
                    sealed,
                });
            }
            2 => control.checkpoint()?,
            _ => {}
        }
        let mut reason = [0; 64];
        // SAFETY: Blood writes at most the bytes it is lent.
        let len =
            blood::checked(unsafe { td_seal_reason(status, reason.as_mut_ptr(), reason.len()) })?;
        Err(native_error(String::from_utf8_lossy(&reason[..len])))
    }

    pub(crate) fn retained_bytes(&self) -> u64 {
        self.sealed.retained_bytes().saturating_add(self.bytes)
    }
}

impl Drop for GenerationIndex {
    fn drop(&mut self) {
        // SAFETY: this value was the only owner of its index.
        unsafe { td_release_sealed_index(self.handle) }
    }
}
