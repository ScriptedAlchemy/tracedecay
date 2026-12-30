//! Blood owns every captured source with its identities. Rust reads the JS
//! rows and keeps a typed view of each file for the code that still needs one.
use std::ops::Deref;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use std::{slice, str};

use napi::{JsString, Result};
use tracedecay_code_index::extract::import_statements;
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_domain::{
    CodeSnapshotFileV1, CodeSnapshotV1, CommitId, ContentDigest, FileOccurrenceId, LanguageId,
    RepositoryId, SnapshotFileDispositionV1, SourceSpan, UtcMicros, WorktreeId,
    validate_code_logical_path,
};

use crate::generation::NotRead;
use crate::{Control, blood, invalid_input, native_error};

mod admission;
mod discovery;
mod roster;
pub(crate) use admission::source_files;
pub(crate) use discovery::{DiscoveryFile, discover};
pub(crate) use roster::Roster;

pub(crate) const MAX_PATH_BYTES: usize = 4096;
const MAX_SOURCE_BYTES: usize = 8 * 1024 * 1024;

const OVERSIZED: u32 = 2;

unsafe extern "C" {
    fn td_release_source(file: u64);
    fn td_holds_imports(
        language: *const u8,
        language_len: usize,
        text: *const u8,
        text_len: usize,
    ) -> bool;
    fn td_capture_source(
        file: u64,
        position: u32,
        prior: u64,
        repository: *const u8,
        repository_len: usize,
        language: *const u8,
        language_len: usize,
        statements: *const [u64; 2],
        statements_len: usize,
        address: usize,
        captured: *mut SourceFile,
        captured_len: usize,
    ) -> u32;
    fn td_source_statement(
        file: u64,
        start: u64,
        end: u64,
        statement: *mut [u64; 2],
        len: usize,
    ) -> bool;
    fn td_roster_identity(
        files: *const u64,
        files_len: usize,
        identity: *mut u8,
        identity_len: usize,
    ) -> bool;
}

// Blood reads each statement as two words, its start and then its end.
const _: () = assert!(
    size_of::<SourceSpan>() == 16
        && std::mem::offset_of!(SourceSpan, start_byte) == 0
        && std::mem::offset_of!(SourceSpan, end_byte) == 8
);

/// Bytes of a Blood file. They stay in place while the file has an owner, so
/// a value never leaves the [`SourceFile`] or [`PreparedFile`] it came with.
#[repr(C)]
#[derive(Default)]
pub(crate) struct Text {
    address: usize,
    length: usize,
}

impl Deref for Text {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        if self.length == 0 {
            return &[];
        }
        // SAFETY: the value holding this text owns the file behind it.
        unsafe { slice::from_raw_parts(self.address as *const u8, self.length) }
    }
}

impl Text {
    fn text(&self) -> Result<&str> {
        str::from_utf8(self).map_err(native_error)
    }
}

/// One owner of a source file in Blood.
#[repr(C)]
#[derive(Default)]
pub(crate) struct SourceFile {
    file: u64,
    kind: u32,
    rank: u32,
    path: Text,
    text: Text,
    digest: Text,
    occurrence: Text,
    language: Text,
}

impl Drop for SourceFile {
    fn drop(&mut self) {
        // SAFETY: this value was one owner. Blood ignores an empty handle.
        unsafe { td_release_source(self.file) }
    }
}

impl SourceFile {
    /// The path and the text, unless the file is too large.
    pub(crate) fn into_text(self) -> Option<(String, String)> {
        // Both came from JS strings, so the conversion replaces nothing.
        let owned = |text: &Text| String::from_utf8_lossy(text).into_owned();
        (self.kind != OVERSIZED).then(|| (owned(&self.path), owned(&self.text)))
    }
}

/// Where Blood's bytes are. The buffers of an open file never move.
unsafe extern "C" fn address(bytes: *const u8) -> u64 {
    bytes as u64
}

pub(crate) struct Captured {
    pub(crate) source_bytes: Text,
}

pub(crate) struct PreparedFile {
    source: SourceFile,
    pub(crate) file: CodeSnapshotFileV1,
    pub(crate) rank: u32,
    pub(crate) captured: Option<Captured>,
}

impl PreparedFile {
    fn open(source: SourceFile) -> Result<Self> {
        let language = (!source.language.is_empty())
            .then(|| LanguageId::new(source.language.text()?).map_err(native_error))
            .transpose()?;
        Ok(Self {
            rank: source.rank,
            captured: language.is_some().then_some(Captured {
                source_bytes: Text { ..source.text },
            }),
            file: CodeSnapshotFileV1 {
                file_occurrence_id: FileOccurrenceId::new(source.occurrence.text()?)
                    .map_err(native_error)?,
                logical_path: source.path.text()?.to_owned(),
                disposition: match language {
                    Some(_) => SnapshotFileDispositionV1::Present,
                    None => SnapshotFileDispositionV1::UnsupportedLanguage,
                },
                language,
                content_digest: ContentDigest::new(source.digest.text()?).map_err(native_error)?,
            },
            source,
        })
    }

    pub(crate) fn import_statement(&self, binding: SourceSpan) -> Option<SourceSpan> {
        let mut statement = [0; 2];
        // SAFETY: Blood writes the one span only when it returns true.
        unsafe {
            td_source_statement(
                self.source.file,
                binding.start_byte,
                binding.end_byte,
                &mut statement,
                1,
            )
        }
        .then(|| SourceSpan {
            start_byte: statement[0],
            end_byte: statement[1],
        })
    }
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

/// Capture an admitted roster against the previous generation. A refusal drops
/// the partial roster and leaves that generation untouched.
pub(crate) fn capture(
    files: Vec<SourceFile>,
    previous: Option<&Roster>,
    repository: RepositoryId,
    worktree: WorktreeId,
    head_commit: Option<CommitId>,
    control: &Control,
) -> Result<Capture> {
    let captured_at = UtcMicros(
        i64::try_from(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(native_error)?
                .as_micros(),
        )
        .map_err(native_error)?,
    );
    let mut prepared = Roster::new(files.len())?;
    let mut not_read = Vec::new();
    let registry = StaticLanguageRegistry::try_new().map_err(native_error)?;
    let scope = repository.as_str();
    for (position, input) in (0..).zip(&files) {
        control.checkpoint()?;
        let path = input.path.text()?;
        let extension = Path::new(path).extension().and_then(|text| text.to_str());
        let language = extension
            .and_then(|text| registry.descriptor_for_extension(&text.to_ascii_lowercase()))
            .map_or("", |descriptor| descriptor.language.as_str());
        let mut unread = |reason: String| {
            not_read.push(NotRead {
                path: path.to_owned(),
                reason,
            });
        };
        // SAFETY: Blood borrows both texts for this call.
        let imports = blood::checked(unsafe {
            td_holds_imports(
                language.as_ptr(),
                language.len(),
                input.text.as_ptr(),
                input.text.len(),
            )
        })?;
        let statements = if imports {
            match import_statements(input.text.text()?, extension.unwrap_or_default()) {
                Ok(statements) => statements,
                Err(reason) => {
                    unread(reason);
                    continue;
                }
            }
        } else {
            Vec::new()
        };
        let prior = previous.and_then(|roster| roster.get(path));
        let mut file = SourceFile::default();
        // SAFETY: both handles have an owner here, and the texts and spans
        // outlive the call. Blood makes `file` one more owner when it fills it.
        let status = blood::checked(unsafe {
            td_capture_source(
                input.file,
                position,
                prior.map_or(0, |row| row.source.file),
                scope.as_ptr(),
                scope.len(),
                language.as_ptr(),
                language.len(),
                statements.as_ptr().cast(),
                statements.len(),
                address as *const () as usize,
                &mut file,
                1,
            )
        })?;
        match status {
            1 | 2 => prepared.push(PreparedFile::open(file)?, status == 2)?,
            3 => {
                return Err(invalid_input(
                    "retained path and digest do not match the active generation",
                ));
            }
            4 => unread("source exceeds the 1 MiB file limit".to_owned()),
            _ => return Err(native_error("invalid source capture")),
        }
    }
    if not_read.is_empty() && !prepared.readable() {
        return Err(invalid_input("the source roster has no admissible files"));
    }
    let handles = prepared
        .rows()
        .iter()
        .map(|row| row.source.file)
        .collect::<Vec<_>>();
    let mut identity = [0; 71];
    // SAFETY: the roster owns every handle, and the output has a digest's length.
    if !blood::checked(unsafe {
        td_roster_identity(
            handles.as_ptr(),
            handles.len(),
            identity.as_mut_ptr(),
            identity.len(),
        )
    })? {
        return Err(native_error("invalid source roster identity"));
    }
    Ok(Capture {
        not_read,
        snapshot: CodeSnapshotV1 {
            repository,
            worktree: Some(worktree),
            reference: None,
            source_revision: head_commit,
            content_identity: ContentDigest::new(str::from_utf8(&identity).map_err(native_error)?)
                .map_err(native_error)?,
            captured_at,
            files: prepared.rows().iter().map(|row| row.file.clone()).collect(),
            omitted_sources: Vec::new(),
        },
        prepared,
    })
}
