//! Blood reads, captures and keeps the supplied sources. This side lends them
//! to the steps that are still Rust.
use std::marker::PhantomData;
use std::time::{SystemTime, UNIX_EPOCH};
use std::{ptr, slice, str};

use napi::bindgen_prelude::Array;
use napi::{Error, JsString, JsValue, Status, sys};
use tracedecay_code_index::parallelism::indexing_workers;
use tracedecay_domain::{
    CodeSnapshotFileV1, CodeSnapshotV1, CommitId, ContentDigest, FileOccurrenceId, LanguageId,
    RepositoryId, SnapshotFileDispositionV1, SourceSpan, WorktreeId, validate_code_logical_path,
};

use crate::generation::NotRead;
use crate::tape::Answer;
use crate::{Control, Result, blood, invalid_input, native_error};

pub(crate) const MAX_PATH_BYTES: usize = 4096;

/// A text that Blood owns. It stays in place for as long as `'a`.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Text<'a> {
    address: usize,
    length: usize,
    owner: PhantomData<&'a str>,
}

impl<'a> Text<'a> {
    fn bytes(self) -> &'a [u8] {
        if self.length == 0 {
            return &[];
        }
        // SAFETY: the owner behind `'a` keeps these bytes and never moves them.
        unsafe { slice::from_raw_parts(self.address as *const u8, self.length) }
    }

    fn text(self) -> Result<&'a str> {
        str::from_utf8(self.bytes()).map_err(native_error)
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct InputRow<'a> {
    path: Text<'a>,
    text: Text<'a>,
    oversized: bool,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct SourceRow<'a> {
    path: Text<'a>,
    text: Text<'a>,
    digest: Text<'a>,
    occurrence: Text<'a>,
    language: Text<'a>,
    rank: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct UnreadRow<'a> {
    path: Text<'a>,
    reason: Text<'a>,
    outcome: u32,
}

#[repr(C)]
#[derive(Default)]
struct RosterView<'a> {
    files: usize,
    unread: usize,
    identity: Text<'a>,
    readable: bool,
}

#[repr(C)]
struct CaptureCalls {
    context: usize,
    refuse: usize,
    control: usize,
    check: usize,
}

unsafe extern "C" {
    fn td_node_sources(
        env: sys::napi_env,
        files: sys::napi_value,
        fresh: u32,
        retained: sys::napi_value,
        reused: u32,
    ) -> u64;
    fn td_release_inputs(inputs: u64);
    fn td_input_count(inputs: u64) -> usize;
    fn td_input_rows(inputs: u64, address: usize, rows: *mut InputRow<'_>, len: usize);
    fn td_answer_names(inputs: u64, workers: usize, job: usize, answer: &mut u64) -> bool;
    fn td_capture_sources(
        inputs: u64,
        previous: u64,
        repository: *const u8,
        repository_len: usize,
        calls: &CaptureCalls,
    ) -> u64;
    fn td_view_roster(roster: u64, address: usize, view: &mut RosterView<'_>);
    fn td_roster_rows(roster: u64, address: usize, rows: *mut SourceRow<'_>, len: usize);
    fn td_roster_unread(roster: u64, address: usize, rows: *mut UnreadRow<'_>, len: usize);
    fn td_enclosing_import(
        roster: u64,
        file: usize,
        start: u64,
        end: u64,
        statement: &mut [u64; 2],
    ) -> bool;
    fn td_answer_syntax(
        roster: u64,
        file: usize,
        job: usize,
        context: usize,
        refuse: usize,
        answer: &mut u64,
    ) -> bool;
    fn td_release_roster(roster: u64);
}

/// Where Blood's bytes are.
unsafe extern "C" fn address(bytes: *const u8) -> u64 {
    bytes as u64
}

/// The files that one call supplied, in the byte order of their paths.
pub(crate) struct Inputs(u64);

impl Drop for Inputs {
    fn drop(&mut self) {
        // SAFETY: Blood ignores a box that a capture has taken.
        unsafe { td_release_inputs(self.0) }
    }
}

pub(crate) fn source_files(files: Array<'_>, retained: Option<Array<'_>>) -> Result<Inputs> {
    let (reused, count) = retained.map_or((ptr::null_mut(), 0), |rows| (rows.raw(), rows.len()));
    // SAFETY: both arrays belong to the call that is running on this thread.
    let inputs =
        unsafe { td_node_sources(files.value().env, files.raw(), files.len(), reused, count) };
    if inputs == 0 {
        // The exception that says why is pending.
        return Err(Error::new(Status::PendingException, ""));
    }
    Ok(Inputs(inputs))
}

impl Inputs {
    fn rows(&self) -> Result<Vec<InputRow<'_>>> {
        // SAFETY: this value owns the box and lends its texts.
        blood::checked(unsafe {
            let mut rows = vec![InputRow::default(); td_input_count(self.0)];
            let address = address as *const () as usize;
            td_input_rows(self.0, address, rows.as_mut_ptr(), rows.len());
            rows
        })
    }

    /// The declaration names of every file.
    pub(crate) fn names(&self, control: &Control) -> Result<Answer> {
        let mut answer = 0;
        // SAFETY: the box and the job's cell outlive this call.
        let read = blood::checked(unsafe {
            td_answer_names(
                self.0,
                indexing_workers(),
                control.cell.address(),
                &mut answer,
            )
        })?;
        if !read {
            control.checkpoint()?;
        }
        Answer::adopt(answer)
    }

    /// The path and the text of every file that is not too large.
    pub(crate) fn into_texts(self) -> Result<Vec<(String, String)>> {
        self.rows()?
            .iter()
            .filter(|row| !row.oversized)
            .map(|row| Ok((row.path.text()?.to_owned(), row.text.text()?.to_owned())))
            .collect()
    }
}

/// One file of a roster.
pub(crate) struct CapturedFile<'a> {
    pub(crate) file: CodeSnapshotFileV1,
    pub(crate) source: &'a [u8],
    pub(crate) rank: u32,
}

/// The files that a generation keeps, in the byte order of their paths.
#[repr(transparent)]
pub(crate) struct Roster(u64);

impl Drop for Roster {
    fn drop(&mut self) {
        // SAFETY: this value is the only owner of the box.
        unsafe { td_release_roster(self.0) }
    }
}

impl Roster {
    pub(crate) fn handle(&self) -> u64 {
        self.0
    }

    fn view(&self) -> Result<RosterView<'_>> {
        let mut view = RosterView::default();
        // SAFETY: this value owns the box and lends its texts.
        blood::checked(unsafe {
            td_view_roster(self.0, address as *const () as usize, &mut view)
        })?;
        Ok(view)
    }

    pub(crate) fn readable(&self) -> Result<bool> {
        Ok(self.view()?.readable)
    }

    pub(crate) fn files(&self) -> Result<Vec<CapturedFile<'_>>> {
        let mut rows = vec![SourceRow::default(); self.view()?.files];
        // SAFETY: as in `view`. Blood fills exactly these rows.
        blood::checked(unsafe {
            let address = address as *const () as usize;
            td_roster_rows(self.0, address, rows.as_mut_ptr(), rows.len());
        })?;
        rows.into_iter().map(captured_file).collect()
    }

    fn unread(&self) -> Result<Vec<NotRead>> {
        let mut rows = vec![UnreadRow::default(); self.view()?.unread];
        // SAFETY: as in `files`.
        blood::checked(unsafe {
            let address = address as *const () as usize;
            td_roster_unread(self.0, address, rows.as_mut_ptr(), rows.len());
        })?;
        rows.iter()
            .map(|row| {
                Ok(NotRead {
                    path: row.path.text()?.to_owned(),
                    reason: row.reason.text()?.to_owned(),
                })
            })
            .collect()
    }

    /// The syntax of one file, or of a path that the index does not hold.
    pub(crate) fn syntax(&self, file: Option<usize>, control: &Control) -> Result<Answer> {
        let mut refusal = String::new();
        let mut answer = 0;
        // SAFETY: the roster and the job's cell outlive this call, and Blood
        // calls back only until it returns.
        let read = blood::checked(unsafe {
            td_answer_syntax(
                self.0,
                file.map_or(0, |file| file + 1),
                control.cell.address(),
                ptr::from_mut(&mut refusal) as usize,
                refuse as *const () as usize,
                &mut answer,
            )
        })?;
        if read {
            return Answer::adopt(answer);
        }
        if refusal.is_empty() {
            control.checkpoint()?;
            refusal = "syntax read stopped without a refusal".to_owned();
        }
        Err(native_error(refusal))
    }

    /// The import statement of one file that holds the whole binding.
    pub(crate) fn import_statement(
        &self,
        file: usize,
        binding: SourceSpan,
    ) -> Result<Option<SourceSpan>> {
        let mut statement = [0; 2];
        // SAFETY: Blood writes the one span only when it answers true.
        let found = blood::checked(unsafe {
            td_enclosing_import(
                self.0,
                file,
                binding.start_byte,
                binding.end_byte,
                &mut statement,
            )
        })?;
        Ok(found.then(|| SourceSpan {
            start_byte: statement[0],
            end_byte: statement[1],
        }))
    }
}

fn captured_file(row: SourceRow<'_>) -> Result<CapturedFile<'_>> {
    let language = (row.language.length != 0)
        .then(|| LanguageId::new(row.language.text()?).map_err(native_error))
        .transpose()?;
    Ok(CapturedFile {
        rank: row.rank,
        source: row.text.bytes(),
        file: CodeSnapshotFileV1 {
            file_occurrence_id: FileOccurrenceId::new(row.occurrence.text()?)
                .map_err(native_error)?,
            logical_path: row.path.text()?.to_owned(),
            disposition: match language {
                Some(_) => SnapshotFileDispositionV1::Present,
                None => SnapshotFileDispositionV1::UnsupportedLanguage,
            },
            language,
            content_digest: ContentDigest::new(row.digest.text()?).map_err(native_error)?,
        },
    })
}

pub(crate) struct Capture {
    pub not_read: Vec<NotRead>,
    pub snapshot: CodeSnapshotV1,
    pub prepared: Roster,
}

pub(crate) fn owned_string(value: JsString<'_>, limit: usize) -> Result<String> {
    if value.utf8_len()? > limit {
        return Err(invalid_input("string exceeds its UTF-8 byte limit"));
    }
    value.into_utf8()?.into_owned()
}

pub(crate) fn validate_path(path: &str) -> Result<()> {
    validate_code_logical_path(path).map_err(invalid_input)?;
    if path.as_bytes().get(1) == Some(&b':') && path.as_bytes()[0].is_ascii_alphabetic() {
        return Err(invalid_input("logical paths must be repository-relative"));
    }
    Ok(())
}

unsafe extern "C" fn refuse(context: usize, reason: *const u8, len: usize) {
    // SAFETY: Blood passes on the text that its caller lent and one of its own.
    let (refusal, reason) = unsafe {
        (
            &mut *(context as *mut String),
            slice::from_raw_parts(reason, len),
        )
    };
    *refusal = String::from_utf8_lossy(reason).into_owned();
}

/// Capture the supplied files against the previous generation. A refusal
/// leaves that generation untouched.
pub(crate) fn capture(
    inputs: Inputs,
    previous: Option<&Roster>,
    repository: RepositoryId,
    worktree: WorktreeId,
    head_commit: Option<CommitId>,
    control: &Control,
) -> Result<Capture> {
    let captured_at = u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(native_error)?
            .as_micros(),
    )
    .map_err(native_error)?;
    let mut refusal = String::new();
    let calls = CaptureCalls {
        context: ptr::from_mut(&mut refusal) as usize,
        refuse: refuse as *const () as usize,
        control: ptr::from_ref(control) as usize,
        check: blood::check_control as *const () as usize,
    };
    // SAFETY: both handles have owners here, and Blood calls back only until
    // it returns.
    let roster = blood::checked(unsafe {
        td_capture_sources(
            inputs.0,
            previous.map_or(0, Roster::handle),
            repository.as_str().as_ptr(),
            repository.as_str().len(),
            &calls,
        )
    })?;
    if roster == 0 {
        control.checkpoint()?;
        return Err(if refusal.is_empty() {
            native_error("invalid source capture")
        } else {
            invalid_input(refusal)
        });
    }
    let prepared = Roster(roster);
    Ok(Capture {
        not_read: prepared.unread()?,
        snapshot: CodeSnapshotV1 {
            repository,
            worktree: Some(worktree),
            source_revision: head_commit,
            content_identity: ContentDigest::new(prepared.view()?.identity.text()?)
                .map_err(native_error)?,
            captured_at,
            files: prepared.files()?.into_iter().map(|row| row.file).collect(),
        },
        prepared,
    })
}
