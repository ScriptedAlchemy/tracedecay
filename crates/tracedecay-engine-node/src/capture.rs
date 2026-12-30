use std::mem::offset_of;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use napi::{JsString, Result};
use tracedecay_code_index::chunks::content_digest;
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_code_index::production::CodeIndexCapturedFileV1;
use tracedecay_domain::{
    CodeSnapshotFileV1, CodeSnapshotV1, CommitId, ContentDigest, FileOccurrenceId, LanguageId,
    RepositoryId, SnapshotFileDispositionV1, SourceSpan, UtcMicros, WorktreeId, canonical_sha256,
    validate_code_logical_path,
};

use crate::generation::NotRead;
use crate::{Control, invalid_input, native_error};

mod admission;
mod discovery;
mod roster;
pub(crate) use admission::source_files;
pub(crate) use discovery::{DiscoveryFile, discover};
pub(crate) use roster::Roster;

pub(crate) const MAX_PATH_BYTES: usize = 4096;
const MAX_SOURCE_BYTES: usize = 8 * 1024 * 1024;

pub(crate) struct SourceFile {
    path: String,
    input: SourceInput,
    path_rank: Option<u32>,
}

impl SourceFile {
    /// The path and the text, unless the file is too large.
    pub(crate) fn into_text(self) -> Option<(String, String)> {
        match self.input {
            SourceInput::Read(text) => Some((self.path, text)),
            _ => None,
        }
    }
}

enum SourceInput {
    TooLarge,
    Read(String),
    Retained(ContentDigest),
}

unsafe extern "C" {
    fn td_enclosing_statement(statements: *const [u64; 2], len: usize, start: u64, end: u64)
    -> u64;
}

// Blood reads each statement as two words, its start and then its end.
const _: () = assert!(
    size_of::<SourceSpan>() == 16
        && offset_of!(SourceSpan, start_byte) == 0
        && offset_of!(SourceSpan, end_byte) == 8
);

#[derive(Clone)]
pub(crate) struct PreparedFile {
    pub(crate) file: CodeSnapshotFileV1,
    pub(crate) rank: u32,
    pub(crate) captured: Option<CodeIndexCapturedFileV1>,
    digest: ContentDigest,
    bytes: usize,
    statements: Arc<[SourceSpan]>,
}

impl PreparedFile {
    pub(crate) fn import_statement(&self, binding: SourceSpan) -> Option<SourceSpan> {
        // SAFETY: Blood borrows the spans, whose layout is checked above, only
        // for this call. Zero means that no statement holds the binding.
        let row = unsafe {
            td_enclosing_statement(
                self.statements.as_ptr().cast(),
                self.statements.len(),
                binding.start_byte,
                binding.end_byte,
            )
        };
        let index = usize::try_from(row).ok()?.checked_sub(1)?;
        self.statements.get(index).copied()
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
    let (prepared, not_read) = admission::prepare_sources(files, previous, &repository, control)?;
    let roster = prepared
        .rows()
        .iter()
        .map(|row| row.file.clone())
        .collect::<Vec<_>>();
    let identity = canonical_sha256(&("node.source-roster.v2", &roster)).map_err(native_error)?;
    Ok(Capture {
        not_read,
        snapshot: CodeSnapshotV1 {
            repository,
            worktree: Some(worktree),
            reference: None,
            source_revision: head_commit,
            content_identity: content_digest(identity.as_str().as_bytes()),
            captured_at,
            files: roster,
            omitted_sources: Vec::new(),
        },
        prepared,
    })
}

fn extension(path: &str) -> Option<&str> {
    Path::new(path).extension()?.to_str()
}

fn registered_language(path: &str, registry: &StaticLanguageRegistry) -> Option<LanguageId> {
    registry
        .descriptor_for_extension(&extension(path)?.to_ascii_lowercase())
        .map(|descriptor| descriptor.language.clone())
}

/// Record a source that Blood found no language for.
fn unsupported(
    path: String,
    source: &str,
    rank: u32,
    repository: &RepositoryId,
) -> Result<PreparedFile> {
    let digest = content_digest(source.as_bytes());
    let disposition = SnapshotFileDispositionV1::UnsupportedLanguage;
    let occurrence = canonical_sha256(&(
        "node.omitted-source.v1",
        repository,
        &path,
        &digest,
        disposition,
    ))
    .map_err(native_error)?;
    Ok(PreparedFile {
        file: CodeSnapshotFileV1 {
            file_occurrence_id: FileOccurrenceId::new(occurrence.as_str()).map_err(native_error)?,
            logical_path: path,
            language: None,
            content_digest: digest.clone(),
            disposition,
        },
        rank,
        statements: Arc::default(),
        captured: None,
        digest,
        bytes: source.len(),
    })
}

/// Record a source with the import statements parsed from it, if any. Digest
/// reuse carries these offsets with the exact bytes, even when a different
/// file changes resolution.
fn present(
    path: String,
    source: String,
    rank: u32,
    repository: &RepositoryId,
    language: LanguageId,
    statements: Arc<[SourceSpan]>,
) -> Result<PreparedFile> {
    let digest = content_digest(source.as_bytes());
    let bytes = source.len();
    let occurrence =
        canonical_sha256(&("node.source.v2", repository, &path, &digest)).map_err(native_error)?;
    let file_occurrence_id = FileOccurrenceId::new(occurrence.as_str()).map_err(native_error)?;
    Ok(PreparedFile {
        file: CodeSnapshotFileV1 {
            file_occurrence_id: file_occurrence_id.clone(),
            logical_path: path,
            language: Some(language),
            content_digest: digest.clone(),
            disposition: SnapshotFileDispositionV1::Present,
        },
        rank,
        statements,
        captured: Some(CodeIndexCapturedFileV1 {
            file_occurrence_id,
            source_bytes: source.into_bytes().into(),
        }),
        digest,
        bytes,
    })
}
