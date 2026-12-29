use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use napi::bindgen_prelude::{Array, JsObjectValue, Object};
use napi::{JsString, Result};
use tracedecay_code_index::chunks::content_digest;
use tracedecay_code_index::extract::{MAX_EXTRACTION_SOURCE_BYTES, import_statements};
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_code_index::production::{CodeIndexCapturedFileV1, discover_declarations};
use tracedecay_domain::{
    CodeSnapshotFileV1, CodeSnapshotV1, CommitId, ContentDigest, FileOccurrenceId, RepositoryId,
    SnapshotFileDispositionV1, SourceSpan, UtcMicros, WorktreeId, canonical_sha256,
    validate_code_logical_path,
};

use crate::generation::NotRead;
use crate::{Control, blood, invalid_input, native_error, production_error};

mod roster;
pub(crate) use roster::Roster;

pub(crate) const MAX_PATH_BYTES: usize = 4096;
const MAX_FILES: u32 = 512;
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

#[napi_derive::napi(object, object_from_js = false)]
pub struct DiscoveryFile {
    pub path: String,
    pub language: Option<String>,
    pub names: Vec<String>,
    pub partial: bool,
}

unsafe extern "C" {
    fn td_discovery_limits(
        lengths: *const u64,
        lengths_len: usize,
        counts: *mut u64,
        counts_len: usize,
        budget: u64,
        overhead: u64,
    ) -> u32;
}

pub(crate) fn discover(files: Vec<SourceFile>, control: &Control) -> Result<Vec<DiscoveryFile>> {
    let inputs = files
        .iter()
        .filter_map(|file| match &file.input {
            SourceInput::TooLarge => None,
            SourceInput::Read(text) => Some(Ok((file.path.as_str(), text.as_str()))),
            SourceInput::Retained(_) => {
                Some(Err(invalid_input("discovery requires source bodies")))
            }
        })
        .collect::<Result<Vec<_>>>()?;
    let discovered = discover_declarations(&inputs, control).map_err(production_error)?;
    let lengths = discovered
        .iter()
        .filter_map(|result| result.as_ref())
        .flat_map(|hints| hints.names.iter().map(|name| name.len() as u64))
        .collect::<Vec<_>>();
    let mut counts = discovered
        .iter()
        .map(|result| result.as_ref().map_or(0, |hints| hints.names.len() as u64))
        .collect::<Vec<_>>();
    // SAFETY: Lengths and counts are disjoint and live for the synchronous call.
    let status = blood::checked(unsafe {
        td_discovery_limits(
            lengths.as_ptr(),
            lengths.len(),
            counts.as_mut_ptr(),
            counts.len(),
            MAX_SOURCE_BYTES as u64,
            size_of::<String>() as u64,
        )
    })?;
    if status != 1 {
        return Err(native_error("invalid discovery name totals"));
    }
    let mut discovered = counts.into_iter().zip(discovered);
    let mut rows = Vec::with_capacity(files.len());
    for file in files {
        control.checkpoint()?;
        let mut row = DiscoveryFile {
            path: file.path,
            language: None,
            names: Vec::new(),
            partial: matches!(file.input, SourceInput::TooLarge),
        };
        if row.partial {
            rows.push(row);
            continue;
        }
        let (accepted, hints) = discovered
            .next()
            .ok_or_else(|| native_error("missing discovery result"))?;
        if let Some(hints) = hints {
            let accepted = accepted as usize;
            row.language = Some(hints.language);
            row.partial = hints.partial || accepted < hints.names.len();
            row.names = hints.names.into_iter().take(accepted).collect();
        }
        rows.push(row);
    }
    Ok(rows)
}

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
    pub(crate) fn retained_source_bytes(&self) -> u64 {
        self.captured
            .as_ref()
            .map_or(0, |file| file.source_bytes.len() as u64)
            + std::mem::size_of_val(self.statements.as_ref()) as u64
    }

    pub(crate) fn import_statement(&self, binding: SourceSpan) -> Option<SourceSpan> {
        let index = self
            .statements
            .partition_point(|span| span.end_byte <= binding.start_byte);
        self.statements.get(index).copied().filter(|span| {
            span.start_byte <= binding.start_byte && binding.end_byte <= span.end_byte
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

pub(crate) fn source_files(
    files: Array<'_>,
    retained: Option<Array<'_>>,
) -> Result<Vec<SourceFile>> {
    let count = files
        .len()
        .saturating_add(retained.as_ref().map_or(0, Array::len));
    if count > MAX_FILES {
        return Err(invalid_input("source roster exceeds 512 files"));
    }
    let mut total = 0;
    let mut paths = BTreeSet::new();
    let mut source = Vec::with_capacity(count as usize);
    for (files, reuse) in [(Some(files), false), (retained, true)] {
        let Some(files) = files else { continue };
        for index in 0..files.len() {
            let row = files
                .get::<Object<'_>>(index)?
                .ok_or_else(|| invalid_input("source roster contains a missing row"))?;
            let path = owned_string(row.get_named_property("path")?, MAX_PATH_BYTES)?;
            validate_path(&path)?;
            if !paths.insert(path.clone()) {
                return Err(invalid_input("source roster contains a duplicate path"));
            }
            let input = if reuse {
                let digest = owned_string(row.get_named_property("digest")?, 71)?;
                SourceInput::Retained(ContentDigest::new(digest).map_err(invalid_input)?)
            } else {
                let text = row.get_named_property::<JsString<'_>>("source")?;
                let bytes = text.utf8_len()?;
                if bytes > MAX_EXTRACTION_SOURCE_BYTES {
                    SourceInput::TooLarge
                } else {
                    total += bytes;
                    if total > MAX_SOURCE_BYTES {
                        return Err(invalid_input("source exceeds the 8 MiB roster limit"));
                    }
                    SourceInput::Read(text.into_utf8()?.into_owned()?)
                }
            };
            source.push(SourceFile {
                path,
                input,
                path_rank: row.get_named_property("pathRank")?,
            });
        }
    }
    source.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    Ok(source)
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
    let registry = StaticLanguageRegistry::new();
    let mut not_read = Vec::new();
    let mut roster = Vec::with_capacity(files.len());
    let mut prepared = Roster::new(files.len())?;
    for (
        index,
        SourceFile {
            path,
            input,
            path_rank,
        },
    ) in files.into_iter().enumerate()
    {
        control.checkpoint()?;
        let rank = path_rank.unwrap_or(index as u32);
        let prior = previous.and_then(|files| files.get(&path));
        let row = match input {
            SourceInput::TooLarge => {
                not_read.push(NotRead {
                    path,
                    reason: "source exceeds the 1 MiB file limit".to_owned(),
                });
                continue;
            }
            SourceInput::Read(source) => {
                let Some(row) =
                    prepare(&path, source, rank, &repository, &registry, &mut not_read)?
                else {
                    continue;
                };
                row
            }
            SourceInput::Retained(digest) => PreparedFile {
                rank,
                ..prior
                    .filter(|file| file.digest == digest)
                    .cloned()
                    .ok_or_else(|| {
                        invalid_input("retained path and digest do not match the active generation")
                    })?
            },
        };
        let identical = prior.is_some_and(|old| old.file == row.file);
        roster.push(row.file.clone());
        prepared.push(row, identical)?;
    }
    if not_read.is_empty() && !prepared.readable() {
        return Err(invalid_input("the source roster has no admissible files"));
    }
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

fn prepare(
    path: &str,
    source: String,
    rank: u32,
    repository: &RepositoryId,
    registry: &StaticLanguageRegistry,
    not_read: &mut Vec<NotRead>,
) -> Result<Option<PreparedFile>> {
    let digest = content_digest(source.as_bytes());
    let bytes = source.len();
    let extension = Path::new(path).extension().and_then(|ext| ext.to_str());
    let descriptor =
        extension.and_then(|ext| registry.descriptor_for_extension(&ext.to_ascii_lowercase()));
    let (Some(extension), Some(descriptor)) = (extension, descriptor) else {
        let disposition = SnapshotFileDispositionV1::UnsupportedLanguage;
        let occurrence = canonical_sha256(&(
            "node.omitted-source.v1",
            repository,
            path,
            &digest,
            disposition,
        ))
        .map_err(native_error)?;
        return Ok(Some(PreparedFile {
            file: CodeSnapshotFileV1 {
                file_occurrence_id: FileOccurrenceId::new(occurrence.as_str())
                    .map_err(native_error)?,
                logical_path: path.to_owned(),
                language: None,
                content_digest: digest.clone(),
                disposition,
            },
            rank,
            statements: Arc::default(),
            captured: None,
            digest,
            bytes,
        }));
    };
    let occurrence =
        canonical_sha256(&("node.source.v2", repository, path, &digest)).map_err(native_error)?;
    let file_occurrence_id = FileOccurrenceId::new(occurrence.as_str()).map_err(native_error)?;
    // Parse only new files. Digest reuse carries these offsets with the exact
    // bytes, even when a different file changes resolution.
    let statements = if matches!(
        descriptor.language.as_str(),
        "typescript" | "tsx" | "javascript" | "python"
    ) && source.contains("import")
    {
        match import_statements(&source, extension) {
            Ok(spans) => spans.into(),
            Err(reason) => {
                not_read.push(NotRead {
                    path: path.to_owned(),
                    reason,
                });
                return Ok(None);
            }
        }
    } else {
        Arc::default()
    };
    Ok(Some(PreparedFile {
        file: CodeSnapshotFileV1 {
            file_occurrence_id: file_occurrence_id.clone(),
            logical_path: path.to_owned(),
            language: Some(descriptor.language.clone()),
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
    }))
}
