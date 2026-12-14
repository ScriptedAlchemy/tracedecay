use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use napi::bindgen_prelude::{Array, JsObjectValue, Object};
use napi::{JsString, Result};
use napi_derive::napi;
use serde_json::Value;
use tracedecay_code_index::chunks::content_digest;
use tracedecay_code_index::extract::{MAX_EXTRACTION_SOURCE_BYTES, import_statements};
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_code_index::production::CodeIndexCapturedFileV1;
use tracedecay_domain::{
    CommitId, ComponentVersion, ContentDigest, FileOccurrenceId, RepositoryId,
    SanitizationReceiptId, SanitizedCodeFileV1, SanitizedCodeSnapshotV1, SanitizerDispositionV1,
    SanitizerRevision, SensitivityLevelV1, SnapshotFileDispositionV1, SourceSpan, UtcMicros,
    WorktreeId, canonical_sha256, validate_code_logical_path,
};
use tracedecay_privacy::{
    CODE_SOURCE_SANITIZER_VERSION_V1, code_source_scan_batch, declared_code_source_shape,
    sanitize_code_source_bytes, verify_sanitized_json_payload,
};

use crate::{Control, invalid_input, native_error};

pub(crate) const MAX_PATH_BYTES: usize = 4096;
const MAX_FILES: u32 = 512;
const MAX_SOURCE_BYTES: usize = 8 * 1024 * 1024;

pub(crate) struct SourceFile {
    path: String,
    input: SourceInput,
    path_rank: Option<u32>,
}

enum SourceInput {
    Read(String),
    Retained(ContentDigest),
}

#[derive(Clone)]
pub(crate) struct PreparedFile {
    file: SanitizedCodeFileV1,
    captured: Option<CodeIndexCapturedFileV1>,
    receipt: Option<SanitizationReceiptId>,
    window: Option<SourceWindow>,
    unchanged: bool,
    digest: ContentDigest,
    bytes: usize,
    statements: Arc<[SourceSpan]>,
}

impl PreparedFile {
    pub(crate) fn retained_source_bytes(&self) -> u64 {
        self.captured
            .as_ref()
            .map_or(0, |file| file.sanitized_bytes.len() as u64)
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

// The sanitizer can change byte offsets without changing line numbers. Attest
// only complete identical lines outside the first and last changed lines.
#[napi(object, object_from_js = false)]
#[derive(Clone)]
pub struct SourceWindow {
    pub path: String,
    pub checkout_digest: String,
    pub sanitized_digest: String,
    pub sanitized_bytes: u32,
    pub prefix_bytes: u32,
    pub suffix_bytes: u32,
}

fn source_window(
    path: &str,
    source: &str,
    sanitized: &str,
    digest: String,
) -> Option<SourceWindow> {
    let raw = source.split_inclusive('\n');
    let clean = sanitized.split_inclusive('\n');
    if raw.clone().count() != clean.clone().count() {
        return None;
    }
    let prefix_bytes = raw
        .clone()
        .zip(clean.clone())
        .take_while(|(a, b)| a == b)
        .map(|(line, _)| line.len() as u32)
        .sum::<u32>();
    let suffix_bytes = raw
        .rev()
        .zip(clean.rev())
        .take_while(|(a, b)| a == b)
        .map(|(line, _)| line.len() as u32)
        .sum::<u32>();
    (prefix_bytes > 0 || suffix_bytes > 0).then(|| SourceWindow {
        path: path.to_owned(),
        checkout_digest: content_digest(source.as_bytes()).to_string(),
        sanitized_digest: digest,
        sanitized_bytes: sanitized.len() as u32,
        prefix_bytes,
        suffix_bytes,
    })
}

pub(crate) struct Capture {
    pub snapshot: SanitizedCodeSnapshotV1,
    pub captured_files: Vec<CodeIndexCapturedFileV1>,
    pub retained_files: BTreeSet<FileOccurrenceId>,
    pub source_windows: Vec<SourceWindow>,
    pub presentation: Vec<FilePresentation>,
    pub prepared: BTreeMap<String, PreparedFile>,
}

pub(crate) struct FilePresentation {
    pub rank: u32,
    pub unchanged: bool,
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
                if bytes > MAX_EXTRACTION_SOURCE_BYTES || total + bytes > MAX_SOURCE_BYTES {
                    return Err(invalid_input(
                        "source exceeds the 1 MiB file or 8 MiB roster limit",
                    ));
                }
                total += bytes;
                SourceInput::Read(text.into_utf8()?.into_owned()?)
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
    previous: Option<&BTreeMap<String, PreparedFile>>,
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
    let sanitizer_revision =
        ComponentVersion::new(CODE_SOURCE_SANITIZER_VERSION_V1).map_err(native_error)?;
    let _scan = code_source_scan_batch();
    let mut roster = Vec::with_capacity(files.len());
    let mut captured = Vec::with_capacity(files.len());
    let mut retained_files = BTreeSet::new();
    let mut source_windows = Vec::new();
    let mut presentation = Vec::with_capacity(files.len());
    let mut receipts = BTreeSet::<SanitizationReceiptId>::new();
    let mut prepared = BTreeMap::new();
    let mut total = 0;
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
        let row = match input {
            SourceInput::Read(source) => {
                prepare(&path, &source, &repository, &registry, &sanitizer_revision)?
            }
            SourceInput::Retained(digest) => {
                let file = previous
                    .and_then(|files| files.get(&path))
                    .filter(|file| file.digest == digest)
                    .ok_or_else(|| {
                        invalid_input("retained path and digest do not match the active generation")
                    })?;
                if let Some(captured) = &file.captured {
                    retained_files.insert(captured.file_occurrence_id.clone());
                }
                file.clone()
            }
        };
        total += row.bytes;
        if total > MAX_SOURCE_BYTES {
            return Err(invalid_input("source exceeds the 8 MiB roster limit"));
        }
        roster.push(row.file.clone());
        captured.extend(row.captured.clone());
        receipts.extend(row.receipt.clone());
        source_windows.extend(row.window.clone());
        presentation.push(FilePresentation {
            rank: path_rank.unwrap_or(index as u32),
            unchanged: row.unchanged,
        });
        prepared.insert(path, row);
    }
    if captured.is_empty() {
        return Err(invalid_input("the source roster has no admissible files"));
    }
    let receipts = receipts.into_iter().collect::<Vec<_>>();
    let identity =
        canonical_sha256(&("node.source-roster.v1", &roster, &receipts)).map_err(native_error)?;
    Ok(Capture {
        snapshot: SanitizedCodeSnapshotV1 {
            repository,
            worktree: Some(worktree),
            reference: None,
            source_revision: head_commit,
            sanitizer_revision: SanitizerRevision::new(CODE_SOURCE_SANITIZER_VERSION_V1)
                .map_err(native_error)?,
            sanitization_receipts: receipts,
            content_identity: content_digest(identity.as_str().as_bytes()),
            captured_at,
            files: roster,
            omitted_sources: Vec::new(),
        },
        captured_files: captured,
        retained_files,
        source_windows,
        presentation,
        prepared,
    })
}

fn prepare(
    path: &str,
    source: &str,
    repository: &RepositoryId,
    registry: &StaticLanguageRegistry,
    sanitizer_revision: &ComponentVersion,
) -> Result<PreparedFile> {
    let checkout_digest = content_digest(source.as_bytes());
    let extension = Path::new(path).extension().and_then(|ext| ext.to_str());
    let descriptor =
        extension.and_then(|ext| registry.descriptor_for_extension(&ext.to_ascii_lowercase()));
    let sanitized = match descriptor {
        Some(descriptor) => match sanitize_code_source_bytes(
            source.as_bytes(),
            declared_code_source_shape(&descriptor.language),
        ) {
            Ok(output) => Some((descriptor, output)),
            Err(error) if error.is_quarantine_verdict() => None,
            Err(error) => return Err(native_error(error)),
        },
        None => None,
    };
    if let Some((descriptor, output)) = sanitized {
        let sensitivity_level = match output.receipt().disposition() {
            SanitizerDispositionV1::Accepted => SensitivityLevelV1::Public,
            SanitizerDispositionV1::Redacted => SensitivityLevelV1::Redacted,
            _ => return Err(native_error("code sanitizer returned a withheld payload")),
        };
        let receipt_id = output.receipt().receipt().receipt_id().clone();
        let (bytes, receipt) = output.into_parts();
        let payload = Value::String(String::from_utf8(bytes).map_err(native_error)?);
        verify_sanitized_json_payload(&payload, &receipt, sanitizer_revision)
            .map_err(native_error)?;
        let Value::String(text) = payload else {
            return Err(native_error("invalid code sanitizer payload"));
        };
        let digest = content_digest(text.as_bytes());
        let unchanged = text == source;
        let window = if unchanged {
            None
        } else {
            source_window(path, source, &text, digest.to_string())
        };
        let occurrence =
            canonical_sha256(&("node.source.v1", repository, path, &digest, &receipt_id))
                .map_err(native_error)?;
        let file_occurrence_id =
            FileOccurrenceId::new(occurrence.as_str()).map_err(native_error)?;
        let file = SanitizedCodeFileV1 {
            file_occurrence_id: file_occurrence_id.clone(),
            logical_path: path.to_owned(),
            language: Some(descriptor.language.clone()),
            content_digest: digest,
            disposition: SnapshotFileDispositionV1::Present,
        };
        // Parse only new, unredacted files. Digest reuse carries these offsets
        // with the exact bytes, even when a different file changes resolution.
        let statements = match extension {
            Some(ext)
                if unchanged
                    && matches!(
                        descriptor.language.as_str(),
                        "typescript" | "tsx" | "javascript" | "python"
                    )
                    && text.contains("import") =>
            {
                import_statements(&text, ext).map_err(native_error)?.into()
            }
            _ => Arc::default(),
        };
        let captured = CodeIndexCapturedFileV1 {
            file_occurrence_id,
            sanitized_bytes: text.into_bytes().into(),
            sensitivity_level,
        };
        Ok(PreparedFile {
            file,
            statements,
            captured: Some(captured),
            receipt: Some(receipt_id),
            window,
            unchanged,
            digest: checkout_digest,
            bytes: source.len(),
        })
    } else {
        let disposition = if descriptor.is_some() {
            SnapshotFileDispositionV1::Ignored
        } else {
            SnapshotFileDispositionV1::UnsupportedLanguage
        };
        let occurrence = canonical_sha256(&(
            "node.omitted-source.v1",
            repository,
            path,
            &checkout_digest,
            disposition,
        ))
        .map_err(native_error)?;
        let file = SanitizedCodeFileV1 {
            file_occurrence_id: FileOccurrenceId::new(occurrence.as_str()).map_err(native_error)?,
            logical_path: path.to_owned(),
            language: None,
            content_digest: checkout_digest.clone(),
            disposition,
        };
        Ok(PreparedFile {
            file,
            statements: Arc::default(),
            captured: None,
            receipt: None,
            window: None,
            unchanged: false,
            digest: checkout_digest,
            bytes: source.len(),
        })
    }
}
