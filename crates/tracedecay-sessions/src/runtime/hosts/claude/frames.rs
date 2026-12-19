use std::path::{Path, PathBuf};

use rayon::prelude::*;
use tracedecay_capture::claude::{ClaudeSpawnParent, normalize_spawned, stable_record_id};
use tracedecay_domain::{ObservationOrderingDomainV1, ObservationSourceRangeV1};

use crate::observation::ObservationCancellation;
use crate::runtime::jsonl_observation_admission::{
    shared_jsonl_background_cpu, shared_jsonl_preparation_capacity,
};
use crate::runtime::shared::StoredCursor;
use crate::runtime::source::{
    JsonlFrameDeferral, JsonlPrefixRecovery, JsonlResumeState, MAX_JSONL_FRAMES_PER_BATCH,
    RawJsonlRecord, RawJsonlSkippedReason, TranscriptCursorCheckpoint, TranscriptCursorKey,
    TranscriptIngestError, TranscriptIngestResult,
    try_stream_new_jsonl_raw_strict_with_resume_and_frame_limit,
};
use tracedecay_privacy::{
    MAX_OBSERVATION_RECORD_BYTES, ParsedObservationRecordV1,
    parse_normalized_observation_record_v1, protect_sensitive_structural_id,
};

use super::PROVIDER;
use super::cursor::{
    claude_cursor_key, claude_observation_path_source_id, claude_source_id,
    claude_stem_observation_source_id,
};

/// Stable identity available before the durable cursor lookup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeSourceScanIdentity {
    pub provider: &'static str,
    pub session_id: String,
    pub source_id: String,
    /// Stem-derived key from before path keying. A transcript whose physical
    /// file owns a cursor under it keeps it, so its observation ids never
    /// change.
    pub stem_source_id: String,
    pub source_path: PathBuf,
    pub cursor_key: TranscriptCursorKey,
}

/// Exact byte coverage achieved by one bounded scan.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaudeFrameCoverage {
    Complete {
        start_offset: u64,
        end_offset: u64,
    },
    Deferred {
        start_offset: u64,
        covered_through: u64,
        reason: JsonlFrameDeferral,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaudeSkippedFrameReason {
    Whitespace,
    OutOfScope,
    Malformed,
    Oversized,
    RetainedPrefix,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClaudeSkippedFrame {
    pub offset: u64,
    pub end_offset: u64,
    pub resume_fingerprint: u64,
    pub reason: ClaudeSkippedFrameReason,
}

/// One privacy-parsed Claude frame with its exact original source range.
pub struct ClaudeSourceFrame {
    pub offset: u64,
    pub end_offset: u64,
    pub resume_fingerprint: u64,
    parsed_record: Option<ParsedObservationRecordV1>,
    /// Direct native frame `cwd` extracted before canonical normalization.
    pub(super) cwd: Option<PathBuf>,
}

impl ClaudeSourceFrame {
    pub fn take_parsed_record(&mut self) -> Option<ParsedObservationRecordV1> {
        self.parsed_record.take()
    }
}

/// Parsed Claude frames and the typed cursor transition they cover.
pub struct ClaudeSourceFrameScan {
    pub identity: ClaudeSourceScanIdentity,
    pub file_generation: u64,
    pub file_identity: u64,
    pub previous_cursor: TranscriptCursorCheckpoint,
    pub next_cursor: TranscriptCursorCheckpoint,
    /// Furthest absolute source position inspected by this scan. This may be
    /// beyond `next_cursor` when the final frame is incomplete.
    pub read_through: u64,
    pub frames: Vec<ClaudeSourceFrame>,
    pub skipped_frames: Vec<ClaudeSkippedFrame>,
    pub coverage: ClaudeFrameCoverage,
    /// See [`crate::runtime::source::RawNewJsonl::prefix_diverged`].
    pub prefix_diverged: bool,
}

/// Identify a Claude transcript before loading its durable cursor.
///
/// Session identities are privacy-protected here so scan, capture, and
/// source-cursor lookup/persistence all reuse the same durable key. Public
/// identifiers are preserved byte-for-byte; credential-shaped stems become
/// stable `privacy.structural-id.v1.*` digests. Both source keys are opaque
/// digests: `source_id` of the path relative to `projects_dir`, and
/// `stem_source_id` of the stem alone.
pub fn identify_claude_source(
    projects_dir: &Path,
    path: &Path,
) -> Option<ClaudeSourceScanIdentity> {
    if !super::is_claude_session_transcript(path) {
        return None;
    }
    let session_id = protect_sensitive_structural_id(&claude_source_id(path)?).ok()?;
    Some(ClaudeSourceScanIdentity {
        provider: PROVIDER,
        source_id: claude_observation_path_source_id(projects_dir, path),
        stem_source_id: claude_stem_observation_source_id(path),
        session_id,
        source_path: path.to_path_buf(),
        cursor_key: claude_cursor_key(path),
    })
}

/// Frame and privacy-parse newly appended Claude records exactly once.
#[cfg(test)]
pub fn scan_claude_source_frames(
    identity: ClaudeSourceScanIdentity,
    previous: StoredCursor,
    max_new_bytes: Option<u64>,
) -> Option<ClaudeSourceFrameScan> {
    match try_scan_claude_source_frames_with_resume(
        identity,
        previous,
        max_new_bytes,
        None,
        JsonlPrefixRecovery::rescan(),
        &crate::observation::ObservationCancellation::default(),
    ) {
        Ok(scan) => scan,
        Err(error) => {
            tracing::debug!(error = %error, "skipping Claude transcript scan");
            None
        }
    }
}

#[tracing::instrument(
    name = "sessions.hosts.claude.scan_frames_resume",
    level = "trace",
    skip_all
)]
pub fn try_scan_claude_source_frames_with_resume(
    identity: ClaudeSourceScanIdentity,
    previous: StoredCursor,
    max_new_bytes: Option<u64>,
    resume_state: Option<JsonlResumeState>,
    prefix_recovery: JsonlPrefixRecovery,
    cancellation: &ObservationCancellation,
) -> TranscriptIngestResult<Option<ClaudeSourceFrameScan>> {
    let cancelled = || TranscriptIngestError::Cancelled { provider: PROVIDER };
    if cancellation.is_cancelled() {
        return Err(cancelled());
    }
    let raw = match try_stream_new_jsonl_raw_strict_with_resume_and_frame_limit(
        &identity.source_path,
        previous,
        max_new_bytes,
        MAX_OBSERVATION_RECORD_BYTES,
        resume_state,
        prefix_recovery,
        MAX_JSONL_FRAMES_PER_BATCH,
    ) {
        // Discovery lists the symlink. A removed target is not a retry: the
        // next pass would fail the provider on the same missing file.
        Err(TranscriptIngestError::ScanIo { source, .. })
            if source.kind() == std::io::ErrorKind::NotFound =>
        {
            return Ok(None);
        }
        other => other?,
    };
    let mut frames = Vec::with_capacity(raw.frames.len());
    let mut skipped_frames = raw
        .skipped
        .into_iter()
        .map(|range| ClaudeSkippedFrame {
            offset: range.offset,
            end_offset: range.end_offset,
            resume_fingerprint: range.resume_fingerprint,
            reason: match range.reason {
                RawJsonlSkippedReason::Whitespace => ClaudeSkippedFrameReason::Whitespace,
                RawJsonlSkippedReason::Oversized => ClaudeSkippedFrameReason::Oversized,
                RawJsonlSkippedReason::RetainedPrefix => ClaudeSkippedFrameReason::RetainedPrefix,
            },
        })
        .collect::<Vec<_>>();

    let spawn = super::claude_spawn_parent(&identity.source_path);
    let spawn = spawn
        .as_ref()
        .map(|(session_id, tool_use_id)| ClaudeSpawnParent {
            session_id,
            tool_use_id: tool_use_id.as_deref(),
        });
    let transcript_path = identity.source_path.to_string_lossy();
    // Parsing is independent of the cursor. Indexed collection restores byte
    // order before scope decisions and the single ordered admission pass.
    let parse = |frame: RawJsonlRecord| {
        if cancellation.is_cancelled() {
            return Err(cancelled());
        }
        let range = ObservationSourceRangeV1::new(frame.offset, frame.end_offset)
            .map_err(|_| TranscriptIngestError::InvalidFrameState { provider: PROVIDER })?;
        let mut cwd = None;
        let parsed = parse_normalized_observation_record_v1(
            &frame.bytes,
            range,
            ObservationOrderingDomainV1::FileBytes,
            |native| {
                cwd = super::source_records::native_cwd(&native);
                let stable_record_id =
                    stable_record_id(&native, &identity.session_id, frame.offset)?;
                normalize_spawned(
                    &native,
                    &identity.session_id,
                    spawn,
                    Some(transcript_path.as_ref()),
                    stable_record_id,
                    range,
                )
            },
        );
        Ok(match parsed {
            Ok(record) => Ok(ClaudeSourceFrame {
                offset: frame.offset,
                end_offset: frame.end_offset,
                resume_fingerprint: frame.resume_fingerprint,
                cwd,
                parsed_record: Some(record),
            }),
            Err(_) => Err(ClaudeSkippedFrame {
                offset: frame.offset,
                end_offset: frame.end_offset,
                resume_fingerprint: frame.resume_fingerprint,
                reason: ClaudeSkippedFrameReason::Malformed,
            }),
        })
    };
    let workers = shared_jsonl_preparation_capacity().min(raw.frames.len());
    let mut collect = |parsed| match parsed {
        Ok(frame) => frames.push(frame),
        Err(skipped) => skipped_frames.push(skipped),
    };
    if workers > 1 {
        let cpu = shared_jsonl_background_cpu()?;
        let chunk = raw.frames.len().div_ceil(workers);
        let ordered = raw
            .frames
            .into_par_iter()
            .with_min_len(chunk.max(1))
            .map(|frame| {
                cpu.with_permit_cancellable(|| cancellation.is_cancelled(), || parse(frame))
                    .ok_or_else(cancelled)?
            })
            .collect::<TranscriptIngestResult<Vec<_>>>()?;
        ordered.into_iter().for_each(collect);
    } else {
        for frame in raw.frames {
            collect(parse(frame)?);
        }
    }

    let coverage = raw.deferred.map_or(
        ClaudeFrameCoverage::Complete {
            start_offset: raw.start_offset,
            end_offset: raw.new_cursor.position,
        },
        |reason| ClaudeFrameCoverage::Deferred {
            start_offset: raw.start_offset,
            covered_through: raw.new_cursor.position,
            reason,
        },
    );

    Ok(Some(ClaudeSourceFrameScan {
        file_generation: raw.new_cursor.file_id,
        file_identity: raw.file_identity,
        previous_cursor: TranscriptCursorCheckpoint {
            key: identity.cursor_key.clone(),
            state: previous,
        },
        next_cursor: TranscriptCursorCheckpoint {
            key: identity.cursor_key.clone(),
            state: raw.new_cursor,
        },
        read_through: raw.read_through,
        identity,
        frames,
        skipped_frames,
        coverage,
        prefix_diverged: raw.prefix_diverged,
    }))
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tempfile::TempDir;
    use tracedecay_domain::CanonicalObservationEnvelopeV1;

    use super::*;

    #[test]
    fn scanned_claude_frame_crosses_canonical_normalization_boundary() {
        let temp = TempDir::new().unwrap();
        let path = temp
            .path()
            .join(".claude/projects/fixture/session.fixture.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let native = json!({
            "type": "user",
            "sessionId": "session.fixture",
            "uuid": "message.fixture",
            "cwd": temp.path(),
            "message": {"role": "user", "content": "hello"}
        });
        std::fs::write(&path, format!("{native}\n")).unwrap();

        let identity = identify_claude_source(temp.path(), &path).unwrap();
        let mut scan = try_scan_claude_source_frames_with_resume(
            identity,
            StoredCursor::default(),
            None,
            None,
            JsonlPrefixRecovery::rescan(),
            &crate::observation::ObservationCancellation::default(),
        )
        .unwrap()
        .unwrap();
        let parsed = scan.frames[0].take_parsed_record().unwrap();
        let envelope =
            serde_json::from_value::<CanonicalObservationEnvelopeV1>(parsed.value().clone())
                .unwrap();
        assert_eq!(envelope.provider().as_str(), "claude");
        assert_eq!(envelope.stable_record_id().as_str(), "message.fixture");
        assert_eq!(scan.frames[0].cwd, Some(temp.path().to_path_buf()));
    }

    #[test]
    fn missing_or_empty_native_cwd_leaves_scope_unset() {
        let temp = TempDir::new().unwrap();
        let path = temp.path().join("session.jsonl");
        let mut record = json!({"type":"user", "sessionId":"session", "uuid":"one", "message":{"role":"user","content":"first"}});
        let first = record.to_string();
        record["uuid"] = json!("two");
        record["cwd"] = json!("");
        std::fs::write(&path, format!("{first}\n{record}\n")).unwrap();
        let identity = identify_claude_source(temp.path(), &path).unwrap();
        let scan = scan_claude_source_frames(identity, StoredCursor::default(), None).unwrap();
        assert_eq!(scan.frames.len(), 2);
        assert!(scan.frames.iter().all(|frame| frame.cwd.is_none()));
    }
}
