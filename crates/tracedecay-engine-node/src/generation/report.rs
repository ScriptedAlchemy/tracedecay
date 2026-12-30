//! Blood counts, orders and keeps what a job reports about its listed files.
use std::marker::PhantomData;

use napi::Result;
use tracedecay_code_index::extract::ParseOutcomeV1;
use tracedecay_domain::{CodeSnapshotFileV1, SnapshotFileDispositionV1};

use super::render::{self, Rendered};
use super::{Coverage, NotRead};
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
struct Text<'a> {
    address: usize,
    length: usize,
    _source: PhantomData<&'a str>,
}

impl<'a> From<&'a str> for Text<'a> {
    fn from(value: &'a str) -> Self {
        Self {
            address: value.as_ptr() as usize,
            length: value.len(),
            _source: PhantomData,
        }
    }
}

#[repr(u32)]
enum Outcome {
    Omitted = 1,
    Unsupported,
    Complete,
    Partial,
}

/// One listed file. Every file of a job has exactly one row.
#[repr(C)]
pub(super) struct Row<'a> {
    path: Text<'a>,
    reason: Text<'a>,
    outcome: Outcome,
}

impl<'a> Row<'a> {
    fn new(path: &'a str, reason: &'a str, outcome: Outcome) -> Self {
        Self {
            path: path.into(),
            reason: reason.into(),
            outcome,
        }
    }

    pub(super) fn omitted(row: &'a NotRead) -> Self {
        Self::new(&row.path, &row.reason, Outcome::Omitted)
    }

    pub(super) fn unsupported(file: &'a CodeSnapshotFileV1) -> Option<Self> {
        (file.disposition == SnapshotFileDispositionV1::UnsupportedLanguage)
            .then(|| Self::new(&file.logical_path, "", Outcome::Unsupported))
    }

    pub(super) fn analyzed(path: &'a str, outcome: &'a ParseOutcomeV1) -> Self {
        match outcome {
            ParseOutcomeV1::Complete => Self::new(path, "", Outcome::Complete),
            ParseOutcomeV1::Partial { reason } => Self::new(path, reason, Outcome::Partial),
            ParseOutcomeV1::NotRead { reason } => Self::new(path, reason, Outcome::Omitted),
        }
    }
}

unsafe extern "C" {
    fn td_store_report(
        id: *const u8,
        id_len: usize,
        provider: *const u8,
        provider_len: usize,
        abstentions: u32,
        limited: bool,
        rows: *const Row<'_>,
        len: usize,
    ) -> usize;
    fn td_store_unread(
        content: *const u8,
        content_len: usize,
        rows: *const Row<'_>,
        len: usize,
    ) -> usize;
    fn td_release_report(handle: usize);
}

impl Report {
    pub(super) fn new(
        id: &str,
        provider: &str,
        abstentions: u32,
        limited: bool,
        rows: &[Row<'_>],
    ) -> Result<Self> {
        // SAFETY: the rows borrow their text through this synchronous call,
        // and Blood copies what the report keeps.
        Self::stored(blood::checked(unsafe {
            td_store_report(
                id.as_ptr(),
                id.len(),
                provider.as_ptr(),
                provider.len(),
                abstentions,
                limited,
                rows.as_ptr(),
                rows.len(),
            )
        })?)
    }

    /// The report of a generation without a readable file. Blood names the
    /// generation by its content and omissions.
    pub(super) fn unread(content: &str, rows: &[Row<'_>]) -> Result<Self> {
        // SAFETY: as in `new`.
        Self::stored(blood::checked(unsafe {
            td_store_unread(content.as_ptr(), content.len(), rows.as_ptr(), rows.len())
        })?)
    }

    fn stored(handle: usize) -> Result<Self> {
        if handle == 0 {
            return Err(native_error("cannot store Blood generation report"));
        }
        Ok(Self(handle))
    }

    pub(super) fn render(&self) -> Result<Rendered> {
        render::read(self.0, true)
    }

    /// The generation ID and coverage, without copying the partial paths.
    pub(super) fn coverage(&self) -> Result<(String, Coverage)> {
        let report = render::read(self.0, false)?;
        Ok((report.generation, report.coverage))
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
