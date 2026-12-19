//! Observation-first Claude transcript ingestion.
//!
//! The provider owns framing and scope. This coordinator routes framed records
//! through the host admission authority, then drains projection work in source
//! order. The projector is the only writer of V1 session and message rows.

use std::collections::BTreeSet;
use std::ops::Range;
use std::path::{Path, PathBuf};

use thiserror::Error;
use tracedecay_domain::{
    DomainError, ObservationContractError, ObservationId, ObservationIdentityMaterialV1,
    ObservationOrderingDomainV1, ObservationScopeV1, ObservationSourceCursorV1,
    ObservationSourceGenerationV1, ObservationSourceIdentityV1, ObservationSourceRangeV1,
    RetentionClass, SanitizationReceiptV1, SessionId,
};
use tracedecay_store::observation::{
    CursorAdvanceOutcome, ObservationCoverageReason, ObservationCursorAdvance,
};
use tracedecay_store::{
    ObservationPersistOutcome, ObservationStoreError, ParseOffset, ProjectionStoreError,
    TranscriptStoreError,
};

use crate::admission::{HostAdmission, is_admission_cancellation};
use crate::observation::{
    CaptureObservationOutcome, CaptureObservationRequest, CaptureObservationRequestError,
    ObservationApplicationError, ObservationCancellation,
};
use crate::runtime::hosts::claude::{
    ClaudeFrameCoverage, ClaudeSkippedFrame, ClaudeSkippedFrameReason, ClaudeSource,
    ClaudeSourceFrame, ClaudeSourceScanIdentity, identify_claude_source,
    is_claude_session_transcript, try_scan_claude_source_frames_with_resume,
};
use crate::runtime::ingest::quarantine::{FileSourceObservation, SourceClaim, SourceSweep};
use crate::runtime::observation::jsonl_observation_admission::is_deterministic_content_refusal;
use crate::runtime::shared::{StoredCursor, TranscriptIngestStats};
use crate::runtime::snapshot_observation::host_admission_error;
use crate::runtime::source::{
    HostProviderCoverage, JsonlPrefixRecovery, JsonlResumeState, STRICT_JSONL_BATCH_BYTES,
    TranscriptDiscoveryBounds, TranscriptIngestError, jsonl_file_identity,
    persist_host_provider_coverage, run_blocking_transcript_section,
};
use tracedecay_privacy::PrivacySanitizerError;

pub const CLAUDE_TRANSCRIPT_RETENTION_CLASS: &str = "transcript.claude.v1";
/// Every pass, including startup recovery, bounds its raw and parsed backlog.
pub const CLAUDE_HOOK_MAX_NEW_BYTES: u64 = STRICT_JSONL_BATCH_BYTES;
const CLAUDE_RECOVERY_MAX_NEW_BYTES: u64 = STRICT_JSONL_BATCH_BYTES * 8;
const MAX_CLAUDE_SOURCES_PER_PASS: usize = 64;
const CLAUDE_SOURCE_FRONTIER_KEY: &str =
    "tracedecay-internal:claude-observation-source-frontier:v1";
const MAX_PROJECTIONS_PER_PASS: usize = 256;
/// Consecutive in-scope frames captured through one batched admission window
/// (one sanitize fan-out, one store transaction). Bounds admission latency and
/// the byte volume a rolled-back window re-scans on scalar replay.
const CLAUDE_CAPTURE_WINDOW_FRAMES: usize = 32;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ClaudeObservationIngestStats {
    pub transcript: TranscriptIngestStats,
    pub observations_committed: u64,
    pub observation_duplicates: u64,
    pub cursor_advances: u64,
    pub cursor_duplicates: u64,
    pub records_rejected: u64,
    pub records_quarantined: u64,
    pub projections_completed: u64,
    pub projection_outputs: u64,
    pub projections_skipped: u64,
    pub projection_duplicates: u64,
    pub deferred_sources: u64,
    pub source_bytes_scanned: u64,
    projected_session_ids: BTreeSet<String>,
}

impl ClaudeObservationIngestStats {
    /// Committed coverage a later pass resumes after. Duplicates re-commit
    /// what an earlier pass already covered, and a deferred source commits
    /// nothing however many bytes it read.
    #[must_use]
    pub fn advanced_coverage(&self) -> bool {
        self.observations_committed > 0
            || self.cursor_advances > 0
            || self.records_rejected > 0
            || self.records_quarantined > 0
            || self.projections_completed > 0
    }

    #[must_use]
    fn merge(mut self, other: Self) -> Self {
        self.transcript = self.transcript.merge(other.transcript);
        self.projected_session_ids
            .extend(other.projected_session_ids);
        self.transcript.sessions_upserted = self
            .projected_session_ids
            .iter()
            .fold(0_u64, |count, _| count.saturating_add(1));
        self.observations_committed = self
            .observations_committed
            .saturating_add(other.observations_committed);
        self.observation_duplicates = self
            .observation_duplicates
            .saturating_add(other.observation_duplicates);
        self.cursor_advances = self.cursor_advances.saturating_add(other.cursor_advances);
        self.cursor_duplicates = self
            .cursor_duplicates
            .saturating_add(other.cursor_duplicates);
        self.records_rejected = self.records_rejected.saturating_add(other.records_rejected);
        self.records_quarantined = self
            .records_quarantined
            .saturating_add(other.records_quarantined);
        self.projections_completed = self
            .projections_completed
            .saturating_add(other.projections_completed);
        self.projection_outputs = self
            .projection_outputs
            .saturating_add(other.projection_outputs);
        self.projections_skipped = self
            .projections_skipped
            .saturating_add(other.projections_skipped);
        self.projection_duplicates = self
            .projection_duplicates
            .saturating_add(other.projection_duplicates);
        self.deferred_sources = self.deferred_sources.saturating_add(other.deferred_sources);
        self.source_bytes_scanned = self
            .source_bytes_scanned
            .saturating_add(other.source_bytes_scanned);
        self
    }

    pub(crate) fn projected_session_ids(&self) -> &BTreeSet<String> {
        &self.projected_session_ids
    }

    pub(crate) fn deduplicated_transcript_stats(
        &self,
        projected_session_ids: &mut BTreeSet<String>,
    ) -> TranscriptIngestStats {
        let mut stats = self.transcript;
        stats.sessions_upserted = self
            .projected_session_ids
            .iter()
            .filter(|session_id| projected_session_ids.insert((*session_id).clone()))
            .fold(0_u64, |count, _| count.saturating_add(1));
        stats
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CapturedClaudeFrame {
    pub committed_cursor: ObservationSourceCursorV1,
    pub exact_duplicate: bool,
}

#[derive(Debug, Error)]
pub enum ClaudeObservationIngestError {
    #[error("Claude observation domain value is invalid")]
    Domain(#[from] DomainError),
    #[error("Claude observation contract is invalid")]
    Contract(#[from] ObservationContractError),
    #[error("Claude observation application failed")]
    Application(#[from] ObservationApplicationError),
    #[error("Claude observation request is invalid")]
    Request(#[from] CaptureObservationRequestError),
    #[error("Claude observation privacy policy is unavailable")]
    Privacy(#[from] PrivacySanitizerError),
    #[error("Claude observation store operation failed")]
    Store(#[from] ObservationStoreError),
    #[error("Claude observation projection failed")]
    Projection(#[from] ProjectionStoreError),
    #[error("Claude transcript ingest failed")]
    Transcript(#[from] TranscriptIngestError),
    #[error("Claude observation ingestion terminated after durable progress")]
    Terminated {
        stats: Box<ClaudeObservationIngestStats>,
        #[source]
        error: Box<Self>,
    },
    #[error("Claude observation frame is not in the parsed state")]
    MissingParsedRecord,
    #[error("Claude observation frame rejected its sanitized replacement")]
    InvalidFrameState,
    #[error("Claude observation scanner returned non-contiguous coverage")]
    NonContiguousCoverage,
    #[error(
        "Claude observation ingestion failed for {failed_sources} source(s); first reason: {first_reason_code}"
    )]
    SourceFailures {
        failed_sources: u64,
        first_reason_code: &'static str,
        first_retryable: bool,
    },
}

impl ClaudeObservationIngestError {
    pub(crate) fn accumulated_stats(&self) -> Option<&ClaudeObservationIngestStats> {
        match self {
            Self::Terminated { stats, .. } => Some(stats),
            _ => None,
        }
    }

    pub(crate) fn is_typed_cancellation(&self) -> bool {
        match self {
            Self::Application(ObservationApplicationError::Cancelled) => true,
            Self::Transcript(error) => error.is_cancelled(),
            Self::Terminated { error, .. } => error.is_typed_cancellation(),
            _ => false,
        }
    }
}

fn terminal_error_after_progress(
    stats: ClaudeObservationIngestStats,
    error: ClaudeObservationIngestError,
) -> ClaudeObservationIngestError {
    let has_durable_progress = stats.observations_committed > 0
        || stats.observation_duplicates > 0
        || stats.cursor_advances > 0
        || stats.cursor_duplicates > 0
        || stats.records_rejected > 0
        || stats.records_quarantined > 0
        || stats.projections_completed > 0
        || stats.projection_outputs > 0
        || stats.projections_skipped > 0
        || stats.projection_duplicates > 0;
    if has_durable_progress {
        ClaudeObservationIngestError::Terminated {
            stats: Box::new(stats),
            error: Box::new(error),
        }
    } else {
        error
    }
}

enum FrameCaptureOutcome {
    Persisted(CapturedClaudeFrame),
    Rejected(SanitizationReceiptV1),
    Quarantined(SanitizationReceiptV1),
    /// A deterministic refusal that will never succeed. The caller covers past
    /// the frame so the source does not fail every pass.
    Refused(ObservationCoverageReason),
}

struct FrameCaptureContext {
    source: ObservationSourceIdentityV1,
    scope: ObservationScopeV1,
    generation: ObservationSourceGenerationV1,
    file_identity: u64,
    retention_class: RetentionClass,
    cancellation: ObservationCancellation,
}

struct NonDurableSegment {
    covered: ObservationSourceRangeV1,
    reason: ObservationCoverageReason,
    sanitization_receipt: Option<SanitizationReceiptV1>,
    resume_fingerprint: u64,
}

// Index the two scan buffers in place. No per-record allocation or copy
// of parsed payloads is needed to put byte coverage back in source order.
enum ScannedSegment {
    Frames(Range<usize>),
    Skipped(Range<usize>),
}

/// Converts a durable observation cursor into a provider scanner cursor.
pub fn scanner_cursor(cursor: Option<&ObservationSourceCursorV1>) -> StoredCursor {
    cursor.map_or_else(StoredCursor::default, |cursor| StoredCursor {
        position: cursor.byte_offset(),
        mtime: 0,
        file_id: cursor.generation().file_id(),
    })
}

fn cursor_at(
    source: &ObservationSourceIdentityV1,
    scope: &ObservationScopeV1,
    generation: ObservationSourceGenerationV1,
    offset: u64,
    resume_checkpoint: Option<(u64, u64)>,
) -> Result<ObservationSourceCursorV1, ObservationContractError> {
    let cursor = ObservationSourceCursorV1::for_ordering(
        source.clone(),
        scope.clone(),
        generation,
        ObservationOrderingDomainV1::FileBytes,
        offset,
    )?;
    Ok(
        resume_checkpoint.map_or(cursor.clone(), |(file_identity, resume_fingerprint)| {
            cursor.with_resume_checkpoint(file_identity, resume_fingerprint)
        }),
    )
}

fn expected_cursor_for_frame(
    actual: Option<&ObservationSourceCursorV1>,
    source: &ObservationSourceIdentityV1,
    scope: &ObservationScopeV1,
    generation: ObservationSourceGenerationV1,
    frame_start: u64,
) -> Result<Option<ObservationSourceCursorV1>, ObservationContractError> {
    if actual.is_some_and(|cursor| {
        cursor.generation() == generation && cursor.byte_offset() > frame_start
    }) {
        // Commit-before-ACK replay: persistence classifies the immutable
        // observation before cursor CAS, so its original frame-start cursor is
        // the only valid duplicate request.
        return cursor_at(source, scope, generation, frame_start, None).map(Some);
    }
    Ok(actual.cloned())
}

fn cursor_after_receipt(
    actual: Option<ObservationSourceCursorV1>,
    committed: &ObservationSourceCursorV1,
) -> ObservationSourceCursorV1 {
    match actual {
        Some(actual)
            if actual.generation() == committed.generation()
                && actual.byte_offset() > committed.byte_offset() =>
        {
            actual
        }
        _ => committed.clone(),
    }
}

/// Builds the admission request for one framed record, consuming the frame's
/// parsed payload.
fn build_claude_capture_request(
    frame: &mut ClaudeSourceFrame,
    expected_cursor: Option<ObservationSourceCursorV1>,
    context: &FrameCaptureContext,
) -> Result<CaptureObservationRequest, ClaudeObservationIngestError> {
    let parsed_record = frame
        .take_parsed_record()
        .ok_or(ClaudeObservationIngestError::MissingParsedRecord)?;
    let native_record_id = parsed_record
        .value()
        .get("stable_record_id")
        .and_then(serde_json::Value::as_str)
        .ok_or(ClaudeObservationIngestError::InvalidFrameState)
        .and_then(|record_id| {
            ObservationId::new(record_id.to_owned()).map_err(ClaudeObservationIngestError::from)
        })?;
    let identity = ObservationIdentityMaterialV1::for_native_record(
        context.source.clone(),
        context.scope.clone(),
        context.generation,
        *parsed_record.source_range(),
        parsed_record.ordering_domain(),
        native_record_id,
    )?;
    Ok(CaptureObservationRequest::new(
        parsed_record,
        identity,
        expected_cursor,
        context.retention_class.clone(),
        context.cancellation.clone(),
    )?
    .with_resume_checkpoint(context.file_identity, frame.resume_fingerprint))
}

/// A cursor advance collision means the ledger cannot prove this command, not
/// that the source is behind. If the durable cursor already covers the range,
/// the position is applied and catch-up must continue instead of blocking
/// every later source.
async fn already_applied_cursor<A: HostAdmission + ?Sized>(
    admission: &A,
    error: &TranscriptIngestError,
    source: &ObservationSourceIdentityV1,
    scope: &ObservationScopeV1,
    generation: ObservationSourceGenerationV1,
    end: u64,
) -> Option<ObservationSourceCursorV1> {
    if !matches!(
        error,
        TranscriptIngestError::HostAdmission {
            reason: "observation_cursor_advance_collision",
            ..
        }
    ) {
        return None;
    }
    let durable = admission.get_source_cursor(source, scope).await.ok()??;
    (durable.generation() == generation && durable.byte_offset() >= end).then_some(durable)
}

/// Sanitize and commit one already-framed record before any V1 sink.
async fn capture_frame<A: HostAdmission + ?Sized>(
    admission: &A,
    frame: &mut ClaudeSourceFrame,
    expected_cursor: Option<ObservationSourceCursorV1>,
    context: &FrameCaptureContext,
) -> Result<FrameCaptureOutcome, ClaudeObservationIngestError> {
    let request = build_claude_capture_request(frame, expected_cursor, context)?;
    let captured = match admission.capture_observation(request).await {
        Ok(captured) => captured,
        Err(error) => {
            // Same convergence rule as JSONL: a refusal that
            // re-fails identically must cover past the frame. Failing the
            // source leaves history blocked on a record that cannot commit.
            if is_deterministic_content_refusal(&error) && !context.cancellation.is_cancelled() {
                let reason = if error.reason_code == Some("observation_identity_collision") {
                    ObservationCoverageReason::ObservationIdentityCollision
                } else {
                    ObservationCoverageReason::AdmissionRefused
                };
                return Ok(FrameCaptureOutcome::Refused(reason));
            }
            let mapped = host_admission_error("claude", error);
            if let Some(durable) = already_applied_cursor(
                admission,
                &mapped,
                &context.source,
                &context.scope,
                context.generation,
                frame.end_offset,
            )
            .await
            {
                return Ok(FrameCaptureOutcome::Persisted(CapturedClaudeFrame {
                    committed_cursor: durable,
                    exact_duplicate: true,
                }));
            }
            return Err(mapped.into());
        }
    };
    match captured {
        CaptureObservationOutcome::Persisted { outcome, .. }
        | CaptureObservationOutcome::AcceptedForReplay { outcome, .. } => {
            let receipt = outcome.receipt();
            Ok(FrameCaptureOutcome::Persisted(CapturedClaudeFrame {
                committed_cursor: receipt.committed_cursor().clone(),
                exact_duplicate: matches!(
                    *outcome,
                    ObservationPersistOutcome::ExactDuplicate(_)
                        | ObservationPersistOutcome::CoveredDuplicate(_)
                ),
            }))
        }
        CaptureObservationOutcome::Rejected { receipt, .. } => {
            Ok(FrameCaptureOutcome::Rejected(receipt))
        }
        CaptureObservationOutcome::Quarantined { receipt, .. } => {
            Ok(FrameCaptureOutcome::Quarantined(receipt))
        }
    }
}

async fn advance_non_durable_covered_range<A: HostAdmission + ?Sized>(
    admission: &A,
    context: &FrameCaptureContext,
    observation_cursor: &mut Option<ObservationSourceCursorV1>,
    segment: NonDurableSegment,
    stats: &mut ClaudeObservationIngestStats,
) -> Result<(), ClaudeObservationIngestError> {
    let NonDurableSegment {
        covered,
        reason,
        sanitization_receipt,
        resume_fingerprint,
    } = segment;
    if observation_cursor.as_ref().is_some_and(|cursor| {
        cursor.generation() == context.generation && cursor.byte_offset() >= covered.end()
    }) {
        stats.cursor_duplicates = stats.cursor_duplicates.saturating_add(1);
        return Ok(());
    }

    let end = covered.end();
    let advance = match sanitization_receipt {
        Some(receipt) => ObservationCursorAdvance::new_with_sanitization_receipt(
            context.source.clone(),
            context.scope.clone(),
            context.generation,
            observation_cursor.clone(),
            covered,
            reason,
            receipt,
        )?,
        None => ObservationCursorAdvance::new(
            context.source.clone(),
            context.scope.clone(),
            context.generation,
            observation_cursor.clone(),
            covered,
            reason,
        )?,
    }
    .with_resume_checkpoint(context.file_identity, resume_fingerprint);
    let outcome = match admission
        .advance_non_durable_source_cursor(advance, context.cancellation.clone())
        .await
    {
        Ok(outcome) => outcome,
        Err(error) => {
            let mapped = host_admission_error("claude", error);
            if let Some(durable) = already_applied_cursor(
                admission,
                &mapped,
                &context.source,
                &context.scope,
                context.generation,
                end,
            )
            .await
            {
                *observation_cursor = Some(durable);
                stats.cursor_duplicates = stats.cursor_duplicates.saturating_add(1);
                return Ok(());
            }
            return Err(mapped.into());
        }
    };
    *observation_cursor = Some(cursor_at(
        &context.source,
        &context.scope,
        context.generation,
        end,
        Some((context.file_identity, resume_fingerprint)),
    )?);
    match outcome {
        CursorAdvanceOutcome::Committed => {
            stats.cursor_advances = stats.cursor_advances.saturating_add(1);
        }
        CursorAdvanceOutcome::ExactDuplicate => {
            stats.cursor_duplicates = stats.cursor_duplicates.saturating_add(1);
        }
    }
    Ok(())
}

struct PreparedSource {
    capture_context: FrameCaptureContext,
    observation_cursor: Option<ObservationSourceCursorV1>,
    frames: Vec<ClaudeSourceFrame>,
    skipped: Vec<ClaudeSkippedFrame>,
    segments: Vec<ScannedSegment>,
    stats: ClaudeObservationIngestStats,
}

enum SourcePreparation {
    Finished(ClaudeObservationIngestStats),
    Ready(Box<PreparedSource>),
}

fn scan_stats(coverage: ClaudeFrameCoverage, read_through: u64) -> ClaudeObservationIngestStats {
    let start_offset = match coverage {
        ClaudeFrameCoverage::Complete { start_offset, .. }
        | ClaudeFrameCoverage::Deferred { start_offset, .. } => start_offset,
    };
    ClaudeObservationIngestStats {
        deferred_sources: u64::from(matches!(coverage, ClaudeFrameCoverage::Deferred { .. })),
        source_bytes_scanned: read_through.saturating_sub(start_offset),
        ..ClaudeObservationIngestStats::default()
    }
}

fn deferred_source_stats(source_bytes_scanned: u64) -> ClaudeObservationIngestStats {
    ClaudeObservationIngestStats {
        deferred_sources: 1,
        source_bytes_scanned,
        ..ClaudeObservationIngestStats::default()
    }
}

fn scanned_segments(
    frames: &[ClaudeSourceFrame],
    skipped: &mut [ClaudeSkippedFrame],
    coverage: ClaudeFrameCoverage,
) -> Result<Vec<ScannedSegment>, ClaudeObservationIngestError> {
    let (mut position, through) = match coverage {
        ClaudeFrameCoverage::Complete {
            start_offset,
            end_offset,
        } => (start_offset, end_offset),
        ClaudeFrameCoverage::Deferred {
            start_offset,
            covered_through,
            ..
        } => (start_offset, covered_through),
    };
    // Whitespace, malformed records and scope exclusions arrive in separate
    // passes. Only those small range descriptors can arrive out of order.
    skipped.sort_unstable_by_key(|frame| frame.offset);
    // A validated rewrite seeks past an unchanged prefix. Its advance still
    // starts at zero in the new generation, before the first byte re-read.
    if let Some(prefix) = skipped.first()
        && prefix.reason == ClaudeSkippedFrameReason::RetainedPrefix
        && prefix.offset == 0
        && prefix.end_offset == position
    {
        position = 0;
    }
    let mut segments = Vec::new();
    let (mut retained, mut excluded) = (0, 0);
    while retained < frames.len() || excluded < skipped.len() {
        if let Some(frame) = frames
            .get(retained)
            .filter(|frame| frame.offset == position)
        {
            position = frame.end_offset;
            match segments.last_mut() {
                Some(ScannedSegment::Frames(range))
                    if range.len() < CLAUDE_CAPTURE_WINDOW_FRAMES =>
                {
                    range.end += 1
                }
                _ => segments.push(ScannedSegment::Frames(retained..retained + 1)),
            }
            retained += 1;
        } else if let Some(frame) = skipped
            .get(excluded)
            .filter(|frame| frame.offset == position)
        {
            position = frame.end_offset;
            match segments.last_mut() {
                Some(ScannedSegment::Skipped(range))
                    if skipped[range.start].reason == frame.reason =>
                {
                    range.end += 1
                }
                _ => segments.push(ScannedSegment::Skipped(excluded..excluded + 1)),
            }
            excluded += 1;
        } else {
            return Err(ClaudeObservationIngestError::NonContiguousCoverage);
        }
    }
    if position != through {
        return Err(ClaudeObservationIngestError::NonContiguousCoverage);
    }
    Ok(segments)
}

struct SourceProcessingContext<'a, A: ?Sized> {
    admission: &'a A,
    source_adapter: &'a ClaudeSource,
    project_root: &'a Path,
    scope: &'a ObservationScopeV1,
    cancellation: &'a ObservationCancellation,
}

/// Chooses the key a transcript's cursor and observations live under. New
/// transcripts use the path key. A transcript ingested under the stem key
/// keeps it while its physical file still owns the stem cursor; any other
/// file with that stem uses its path key instead of contending for the cursor.
async fn resolve_claude_source<A>(
    context: &SourceProcessingContext<'_, A>,
    identity: &ClaudeSourceScanIdentity,
) -> Result<
    (
        ObservationSourceIdentityV1,
        Option<ObservationSourceCursorV1>,
    ),
    ClaudeObservationIngestError,
>
where
    A: HostAdmission + ?Sized,
{
    let session_id = SessionId::new(identity.session_id.clone())?;
    let path_source = ObservationSourceIdentityV1::for_source(
        session_id.clone(),
        SessionId::new(identity.source_id.clone())?,
    )?;
    let path_cursor = context
        .admission
        .get_source_cursor(&path_source, context.scope)
        .await
        .map_err(|outcome| host_admission_error("claude", outcome))?;
    if path_cursor.is_some() {
        return Ok((path_source, path_cursor));
    }
    let stem_source = ObservationSourceIdentityV1::for_source(
        session_id,
        SessionId::new(identity.stem_source_id.clone())?,
    )?;
    let Some(stem_cursor) = context
        .admission
        .get_source_cursor(&stem_source, context.scope)
        .await
        .map_err(|outcome| host_admission_error("claude", outcome))?
    else {
        return Ok((path_source, None));
    };
    let owns_stem_cursor = match stem_cursor.file_identity() {
        // A cursor without a recorded identity cannot be attributed; it keeps
        // the behavior it had before path keying.
        None => true,
        Some(recorded) => {
            let path = identity.source_path.clone();
            run_blocking_transcript_section("claude", move || jsonl_file_identity(&path))
                .await?
                .is_ok_and(|physical| physical == recorded)
        }
    };
    Ok(if owns_stem_cursor {
        (stem_source, Some(stem_cursor))
    } else {
        (path_source, None)
    })
}

async fn prepare_source<A>(
    context: &SourceProcessingContext<'_, A>,
    path: &Path,
    max_new_bytes: Option<u64>,
) -> Result<SourcePreparation, ClaudeObservationIngestError>
where
    A: HostAdmission + ?Sized,
{
    if context.cancellation.is_cancelled() {
        return Err(ObservationApplicationError::Cancelled.into());
    }
    let identity = {
        run_blocking_transcript_section("claude", {
            let projects_dir = context.source_adapter.projects_dir().to_path_buf();
            let path = path.to_path_buf();
            move || identify_claude_source(&projects_dir, &path)
        })
        .await?
    };
    let Some(identity) = identity else {
        if !is_claude_session_transcript(path) {
            return Ok(SourcePreparation::Finished(
                ClaudeObservationIngestStats::default(),
            ));
        }
        return Err(TranscriptIngestError::InvalidSourceIdentity {
            provider: "claude",
            path: path.to_path_buf(),
        }
        .into());
    };
    let (source, observation_cursor) = resolve_claude_source(context, &identity).await?;
    let previous = scanner_cursor(observation_cursor.as_ref());
    let resume_state = observation_cursor.as_ref().and_then(|cursor| {
        Some(JsonlResumeState {
            generation: cursor.generation().file_id(),
            file_identity: cursor.file_identity()?,
            fingerprint: cursor.resume_fingerprint()?,
        })
    });
    let mut prefix_recovery = JsonlPrefixRecovery::Report;
    let scan = loop {
        let scan = {
            run_blocking_transcript_section("claude", {
                let identity = identity.clone();
                let prefix_recovery = prefix_recovery.clone();
                let cancellation = context.cancellation.clone();
                move || {
                    try_scan_claude_source_frames_with_resume(
                        identity,
                        previous,
                        max_new_bytes,
                        resume_state,
                        prefix_recovery,
                        &cancellation,
                    )
                }
            })
            .await?
        }?;
        // Only `Report` stops at a diverged prefix, and the retry supplies
        // checkpoints, so this runs at most twice.
        if !scan.as_ref().is_some_and(|scan| scan.prefix_diverged) {
            break scan;
        }
        let committed = context
            .admission
            .committed_source_cursors(&source, context.scope)
            .await
            .map_err(|outcome| host_admission_error("claude", outcome))?;
        prefix_recovery = JsonlPrefixRecovery::committed(&committed);
    };
    let Some(mut scan) = scan else {
        return Ok(SourcePreparation::Finished(
            ClaudeObservationIngestStats::default(),
        ));
    };
    let coverage = scan.coverage;
    let stats = scan_stats(coverage, scan.read_through);
    if matches!(
        coverage,
        ClaudeFrameCoverage::Deferred {
            start_offset,
            covered_through,
            ..
        } if start_offset == covered_through
    ) {
        return Ok(SourcePreparation::Finished(deferred_source_stats(
            stats.source_bytes_scanned,
        )));
    }
    if let ClaudeFrameCoverage::Deferred {
        start_offset,
        covered_through,
        ..
    } = coverage
    {
        // Scope filtering historically treated every backlog deferral as an
        // empty scan. A progressive bounded batch is complete through its
        // covered prefix; restore the deferral after filtering for accounting.
        scan.coverage = ClaudeFrameCoverage::Complete {
            start_offset,
            end_offset: covered_through,
        };
    }
    let (scan, retained) = {
        run_blocking_transcript_section("claude", {
            let source_adapter = context.source_adapter.clone();
            let project_root = context.project_root.to_path_buf();
            move || {
                let retained = source_adapter.retain_scoped_frames(&mut scan, &project_root);
                (scan, retained)
            }
        })
        .await?
    };
    let mut scan = scan;
    scan.coverage = coverage;
    if retained.is_none() {
        return Ok(SourcePreparation::Finished(deferred_source_stats(
            stats.source_bytes_scanned,
        )));
    }

    let generation = ObservationSourceGenerationV1::new(scan.file_generation)?;
    if let Some(previous) = observation_cursor
        .as_ref()
        .map(ObservationSourceCursorV1::generation)
        && previous != generation
    {
        let (ClaudeFrameCoverage::Complete { start_offset, .. }
        | ClaudeFrameCoverage::Deferred { start_offset, .. }) = coverage;
        context
            .admission
            .begin_source_rewrite(&source, context.scope, previous, generation, start_offset)
            .await
            .map_err(|outcome| host_admission_error("claude", outcome))?;
    }
    let retention_class = RetentionClass::new(CLAUDE_TRANSCRIPT_RETENTION_CLASS)?;
    let capture_context = FrameCaptureContext {
        source,
        scope: context.scope.clone(),
        generation,
        file_identity: scan.file_identity,
        retention_class,
        cancellation: context.cancellation.clone(),
    };
    let segments = scanned_segments(&scan.frames, &mut scan.skipped_frames, coverage)?;
    Ok(SourcePreparation::Ready(Box::new(PreparedSource {
        capture_context,
        observation_cursor,
        frames: scan.frames,
        skipped: scan.skipped_frames,
        segments,
        stats,
    })))
}

/// Only scanner-classified skips may share an advance. Sanitizer receipts
/// stay bound to the individual observation that produced them.
async fn apply_skipped_run<A: HostAdmission + ?Sized>(
    admission: &A,
    context: &FrameCaptureContext,
    cursor: &mut Option<ObservationSourceCursorV1>,
    run: &[ClaudeSkippedFrame],
    stats: &mut ClaudeObservationIngestStats,
) -> Result<(), ClaudeObservationIngestError> {
    let (Some(first), Some(last)) = (run.first(), run.last()) else {
        return Err(ClaudeObservationIngestError::InvalidFrameState);
    };
    let reason = match first.reason {
        ClaudeSkippedFrameReason::Whitespace => ObservationCoverageReason::BlankFrame,
        ClaudeSkippedFrameReason::OutOfScope => ObservationCoverageReason::OutOfScope,
        ClaudeSkippedFrameReason::RetainedPrefix => ObservationCoverageReason::RetainedPrefix,
        ClaudeSkippedFrameReason::Malformed => ObservationCoverageReason::MalformedFrame,
        ClaudeSkippedFrameReason::Oversized => ObservationCoverageReason::OversizedFrame,
    };
    let mut start = first.offset;
    loop {
        if context.cancellation.is_cancelled() {
            return Err(ObservationApplicationError::Cancelled.into());
        }
        let result = advance_non_durable_covered_range(
            admission,
            context,
            cursor,
            NonDurableSegment {
                covered: ObservationSourceRangeV1::new(start, last.end_offset)?,
                reason,
                sanitization_receipt: None,
                resume_fingerprint: last.resume_fingerprint,
            },
            stats,
        )
        .await;
        let Err(error) = result else { return Ok(()) };
        // A live hook may have won the CAS for a prefix. Resume only at
        // an observed boundary in this exact file and generation.
        if run.len() == 1 || context.cancellation.is_cancelled() {
            return Err(error);
        }
        let Ok(Some(actual)) = admission
            .get_source_cursor(&context.source, &context.scope)
            .await
        else {
            return Err(error);
        };
        let offset = actual.byte_offset();
        if actual.generation() != context.generation
            || actual.file_identity() != Some(context.file_identity)
            || offset <= start
            || offset > last.end_offset
            || !run
                .binary_search_by_key(&offset, |frame| frame.end_offset)
                .is_ok_and(|i| actual.resume_fingerprint() == Some(run[i].resume_fingerprint))
        {
            return Err(error);
        }
        *cursor = Some(actual);
        if offset == last.end_offset {
            stats.cursor_duplicates = stats.cursor_duplicates.saturating_add(1);
            return Ok(());
        }
        start = offset;
    }
}

async fn apply_scalar_frame<A: HostAdmission + ?Sized>(
    admission: &A,
    capture_context: &FrameCaptureContext,
    observation_cursor: &mut Option<ObservationSourceCursorV1>,
    frame: &mut ClaudeSourceFrame,
    stats: &mut ClaudeObservationIngestStats,
) -> Result<(), ClaudeObservationIngestError> {
    let resume_fingerprint = frame.resume_fingerprint;
    let expected = expected_cursor_for_frame(
        observation_cursor.as_ref(),
        &capture_context.source,
        &capture_context.scope,
        capture_context.generation,
        frame.offset,
    )?;
    let range = ObservationSourceRangeV1::new(frame.offset, frame.end_offset)?;
    match capture_frame(admission, frame, expected, capture_context).await? {
        FrameCaptureOutcome::Persisted(captured) => {
            *observation_cursor = Some(cursor_after_receipt(
                observation_cursor.take(),
                &captured.committed_cursor,
            ));
            if captured.exact_duplicate {
                stats.observation_duplicates = stats.observation_duplicates.saturating_add(1);
            } else {
                stats.observations_committed = stats.observations_committed.saturating_add(1);
            }
        }
        FrameCaptureOutcome::Rejected(receipt) => {
            stats.records_rejected = stats.records_rejected.saturating_add(1);
            advance_non_durable_covered_range(
                admission,
                capture_context,
                observation_cursor,
                NonDurableSegment {
                    covered: range,
                    reason: ObservationCoverageReason::SanitizerRejected,
                    sanitization_receipt: Some(receipt),
                    resume_fingerprint,
                },
                stats,
            )
            .await?;
        }
        FrameCaptureOutcome::Refused(reason) => {
            stats.records_rejected = stats.records_rejected.saturating_add(1);
            advance_non_durable_covered_range(
                admission,
                capture_context,
                observation_cursor,
                NonDurableSegment {
                    covered: range,
                    reason,
                    sanitization_receipt: None,
                    resume_fingerprint,
                },
                stats,
            )
            .await?;
        }
        FrameCaptureOutcome::Quarantined(receipt) => {
            stats.records_quarantined = stats.records_quarantined.saturating_add(1);
            advance_non_durable_covered_range(
                admission,
                capture_context,
                observation_cursor,
                NonDurableSegment {
                    covered: range,
                    reason: ObservationCoverageReason::SanitizerQuarantined,
                    sanitization_receipt: Some(receipt),
                    resume_fingerprint,
                },
                stats,
            )
            .await?;
        }
    }
    Ok(())
}

/// Why a windowed capture pass could not finish its source.
enum ClaudeWindowedCaptureFailure {
    /// The admission batch demands per-frame capture (a non-durable record in
    /// the window or a store-level scalar-fallback verdict). Nothing from the
    /// failed window committed; the carried stats cover only committed work.
    ScalarReplay(Box<ClaudeObservationIngestStats>),
    Error(ClaudeObservationIngestError),
}

/// Captures one window of consecutive in-scope frames through the batched
/// admission port: one sanitize fan-out and one store transaction, with the
/// per-frame expected-cursor chain preserved.
async fn capture_frame_window<A: HostAdmission + ?Sized>(
    admission: &A,
    context: &FrameCaptureContext,
    observation_cursor: &mut Option<ObservationSourceCursorV1>,
    frames: &mut [ClaudeSourceFrame],
    stats: &mut ClaudeObservationIngestStats,
) -> Result<(), ClaudeWindowedCaptureFailure> {
    if frames.is_empty() {
        return Ok(());
    }
    let mut requests = Vec::with_capacity(frames.len());
    let mut batch_expected = expected_cursor_for_frame(
        observation_cursor.as_ref(),
        &context.source,
        &context.scope,
        context.generation,
        frames[0].offset,
    )
    .map_err(|error| ClaudeWindowedCaptureFailure::Error(error.into()))?;
    for frame in frames {
        let next_expected = cursor_at(
            &context.source,
            &context.scope,
            context.generation,
            frame.end_offset,
            Some((context.file_identity, frame.resume_fingerprint)),
        )
        .map_err(|error| ClaudeWindowedCaptureFailure::Error(error.into()))?;
        requests.push(
            build_claude_capture_request(frame, batch_expected, context)
                .map_err(ClaudeWindowedCaptureFailure::Error)?,
        );
        batch_expected = Some(next_expected);
    }
    let request_count = requests.len();
    match admission.capture_observations(requests).await {
        Ok(outcomes) => {
            if outcomes.len() != request_count {
                return Err(ClaudeWindowedCaptureFailure::Error(
                    ClaudeObservationIngestError::InvalidFrameState,
                ));
            }
            for outcome in outcomes {
                match outcome {
                    CaptureObservationOutcome::Persisted { outcome, .. }
                    | CaptureObservationOutcome::AcceptedForReplay { outcome, .. } => {
                        let receipt = outcome.receipt();
                        *observation_cursor = Some(cursor_after_receipt(
                            observation_cursor.take(),
                            receipt.committed_cursor(),
                        ));
                        if matches!(
                            *outcome,
                            ObservationPersistOutcome::ExactDuplicate(_)
                                | ObservationPersistOutcome::CoveredDuplicate(_)
                        ) {
                            stats.observation_duplicates =
                                stats.observation_duplicates.saturating_add(1);
                        } else {
                            stats.observations_committed =
                                stats.observations_committed.saturating_add(1);
                        }
                    }
                    // The facade's batched port refuses mixed windows before
                    // persisting, but the trait's default walks frames one at
                    // a time and surfaces non-durable outcomes inline. Either
                    // way the per-frame replay pass owns typed rejected and
                    // quarantined coverage advances.
                    CaptureObservationOutcome::Rejected { .. }
                    | CaptureObservationOutcome::Quarantined { .. } => {
                        return Err(ClaudeWindowedCaptureFailure::ScalarReplay(Box::new(
                            std::mem::take(stats),
                        )));
                    }
                }
            }
            Ok(())
        }
        Err(outcome) => {
            if outcome.recovery.is_some() && !context.cancellation.is_cancelled() {
                return Err(ClaudeWindowedCaptureFailure::ScalarReplay(Box::new(
                    std::mem::take(stats),
                )));
            }
            // A batched advance collision does not say which frame is uncovered.
            // Replay one frame at a time from the durable cursor: frames the
            // cursor already covers stay applied, and only a real miss fails.
            if outcome.reason_code == Some("observation_cursor_advance_collision")
                && !context.cancellation.is_cancelled()
            {
                return Err(ClaudeWindowedCaptureFailure::ScalarReplay(Box::new(
                    std::mem::take(stats),
                )));
            }
            Err(ClaudeWindowedCaptureFailure::Error(
                host_admission_error("claude", outcome).into(),
            ))
        }
    }
}

#[derive(Clone, Copy)]
enum CaptureMode {
    Batched,
    Scalar,
}

async fn apply_prepared_source<A: HostAdmission + ?Sized>(
    prepared: &mut PreparedSource,
    admission: &A,
    mode: CaptureMode,
) -> Result<(), ClaudeWindowedCaptureFailure> {
    let PreparedSource {
        capture_context,
        observation_cursor,
        frames,
        skipped,
        segments,
        stats,
    } = prepared;
    let fail = ClaudeWindowedCaptureFailure::Error;
    for segment in segments {
        if capture_context.cancellation.is_cancelled() {
            return Err(fail(ObservationApplicationError::Cancelled.into()));
        }
        match segment {
            ScannedSegment::Skipped(range) => {
                apply_skipped_run(
                    admission,
                    capture_context,
                    observation_cursor,
                    &skipped[range.clone()],
                    stats,
                )
                .await
                .map_err(fail)?;
            }
            ScannedSegment::Frames(range) => {
                let batch = &mut frames[range.clone()];
                match mode {
                    CaptureMode::Batched => {
                        capture_frame_window(
                            admission,
                            capture_context,
                            observation_cursor,
                            batch,
                            stats,
                        )
                        .await?;
                    }
                    CaptureMode::Scalar => {
                        for frame in batch {
                            if capture_context.cancellation.is_cancelled() {
                                return Err(fail(ObservationApplicationError::Cancelled.into()));
                            }
                            apply_scalar_frame(
                                admission,
                                capture_context,
                                observation_cursor,
                                frame,
                                stats,
                            )
                            .await
                            .map_err(fail)?;
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

/// Re-read only after a refused batch consumed its parsed records. The
/// durable cursor decides where replay starts, even after a concurrent hook.
async fn process_source<A: HostAdmission + ?Sized>(
    context: &SourceProcessingContext<'_, A>,
    path: &Path,
    max_new_bytes: Option<u64>,
) -> Result<(ClaudeObservationIngestStats, Option<u64>), ClaudeObservationIngestError> {
    let mut mode = CaptureMode::Batched;
    let mut prior = ClaudeObservationIngestStats::default();
    loop {
        let mut prepared = match prepare_source(context, path, max_new_bytes).await {
            Ok(SourcePreparation::Finished(stats)) => return Ok((prior.merge(stats), None)),
            Ok(SourcePreparation::Ready(prepared)) => prepared,
            Err(error) => return Err(merge_committed_into_error(prior, error)),
        };
        match apply_prepared_source(&mut prepared, context.admission, mode).await {
            Err(ClaudeWindowedCaptureFailure::ScalarReplay(committed)) => {
                prior = *committed;
                mode = CaptureMode::Scalar;
                continue;
            }
            Err(ClaudeWindowedCaptureFailure::Error(error)) => {
                return Err(terminal_error_after_progress(
                    prior.merge(prepared.stats),
                    error,
                ));
            }
            Ok(()) => {}
        }
        let capture = &prepared.capture_context;
        let stats = prior.merge(prepared.stats);
        if stats.deferred_sources != 0 {
            return Ok((stats, None));
        }
        context
            .admission
            .complete_source_rewrite(&capture.source, context.scope, capture.generation)
            .await
            .map_err(|outcome| {
                merge_committed_into_error(
                    stats.clone(),
                    host_admission_error("claude", outcome).into(),
                )
            })?;
        let position = prepared
            .observation_cursor
            .as_ref()
            .filter(|cursor| cursor.generation() == capture.generation)
            .map(ObservationSourceCursorV1::byte_offset);
        return Ok((stats, position));
    }
}

/// Folds windowed-phase committed stats into a replay failure so terminal
/// errors keep reporting every durable effect of this source pass.
fn merge_committed_into_error(
    committed: ClaudeObservationIngestStats,
    error: ClaudeObservationIngestError,
) -> ClaudeObservationIngestError {
    match error {
        ClaudeObservationIngestError::Terminated { stats, error } => {
            ClaudeObservationIngestError::Terminated {
                stats: Box::new(committed.merge(*stats)),
                error,
            }
        }
        other => terminal_error_after_progress(committed, other),
    }
}

#[tracing::instrument(
    name = "sessions.hosts.claude.drain_projection",
    level = "trace",
    skip_all
)]
pub async fn drain_projection_queue<A: HostAdmission + ?Sized>(
    admission: &A,
    scope: &ObservationScopeV1,
    cancellation: &ObservationCancellation,
) -> Result<ClaudeObservationIngestStats, ClaudeObservationIngestError> {
    if cancellation.is_cancelled() {
        return Err(TranscriptIngestError::Cancelled { provider: "claude" }.into());
    }
    let outcome = admission
        .drain_projection_queue("claude", scope, cancellation, MAX_PROJECTIONS_PER_PASS)
        .await
        .map_err(|outcome| {
            if is_admission_cancellation(&outcome, cancellation) {
                TranscriptIngestError::Cancelled { provider: "claude" }
            } else {
                host_admission_error("claude", outcome)
            }
        })?;
    let projected_session_ids = outcome.session_ids.into_iter().collect::<BTreeSet<_>>();
    let projected_sessions = projected_session_ids
        .iter()
        .fold(0_u64, |count, _| count.saturating_add(1));
    Ok(ClaudeObservationIngestStats {
        transcript: TranscriptIngestStats {
            sessions_upserted: projected_sessions,
            messages_upserted: outcome.projected,
        },
        projections_completed: outcome.projected,
        projection_outputs: outcome.projected_outputs,
        projections_skipped: outcome.skipped,
        projection_duplicates: outcome.exact_duplicates,
        deferred_sources: u64::from(outcome.deferred),
        projected_session_ids,
        ..ClaudeObservationIngestStats::default()
    })
}

fn frontier_store_error(
    operation: &'static str,
    error: impl std::fmt::Debug,
) -> ClaudeObservationIngestError {
    TranscriptIngestError::Store(TranscriptStoreError::Storage {
        operation,
        source: Box::new(std::io::Error::other(format!("{error:?}"))),
    })
    .into()
}

/// Sources this pass will not visit.
///
/// A list longer than the page is the next rotation, not a failed pass. Once
/// the frontier has walked the list once, later pages are refresh, and the
/// unseen tail must not keep history retrying. A truncated discovery still
/// defers: files the walk never returned are not covered by the frontier.
fn claude_rotation_deferred(total: usize, byte_offset: u64, discovery_truncated: bool) -> usize {
    let covered_once = byte_offset >= u64::try_from(total).unwrap_or(u64::MAX);
    let mut deferred = if covered_once {
        0
    } else {
        total.saturating_sub(MAX_CLAUDE_SOURCES_PER_PASS)
    };
    if discovery_truncated {
        deferred = deferred.max(1);
    }
    deferred
}

/// The pass's window of sources, the sources it defers, and whether the
/// listing is longer than one window, so the frontier must keep rotating.
async fn scheduled_source_paths<A: HostAdmission + ?Sized>(
    admission: &A,
    scope: &ObservationScopeV1,
    source: &ClaudeSource,
) -> Result<(Vec<PathBuf>, usize, bool), ClaudeObservationIngestError> {
    let discovery = {
        run_blocking_transcript_section("claude", {
            let source = source.clone();
            move || source.discover_transcript_paths(TranscriptDiscoveryBounds::default_walk())
        })
        .await?
    };
    let discovery_truncated = discovery.is_truncated();
    let mut paths = discovery.paths;
    paths.sort();
    paths.dedup();
    if paths.is_empty() {
        return Ok((paths, 0, false));
    }
    let frontier = admission
        .get_parse_offset(scope, CLAUDE_SOURCE_FRONTIER_KEY)
        .await
        .map_err(|error| frontier_store_error("read Claude source frontier", error))?
        .unwrap_or_default();
    let total = paths.len();
    let start = usize::try_from(frontier.byte_offset).unwrap_or(usize::MAX) % total;
    paths.rotate_left(start);
    let deferred = claude_rotation_deferred(total, frontier.byte_offset, discovery_truncated);
    let rotating = total > MAX_CLAUDE_SOURCES_PER_PASS;
    paths.truncate(MAX_CLAUDE_SOURCES_PER_PASS);
    Ok((paths, deferred, rotating))
}

async fn advance_source_frontier<A: HostAdmission + ?Sized>(
    admission: &A,
    scope: &ObservationScopeV1,
    processed: usize,
) -> Result<(), ClaudeObservationIngestError> {
    if processed == 0 {
        return Ok(());
    }
    let previous = admission
        .get_parse_offset(scope, CLAUDE_SOURCE_FRONTIER_KEY)
        .await
        .map_err(|error| frontier_store_error("read Claude source frontier", error))?
        .unwrap_or_default();
    let processed = u64::try_from(processed).unwrap_or(u64::MAX);
    admission
        .advance_parse_offset(
            scope,
            CLAUDE_SOURCE_FRONTIER_KEY,
            ParseOffset {
                byte_offset: previous.byte_offset.saturating_add(processed),
                mtime: 0,
                file_id: 1,
            },
        )
        .await
        .map_err(|error| frontier_store_error("advance Claude source frontier", error))
}

/// Folds one source failure the sweep did not absorb into the pass summary:
/// failed source count, first reason code, and whether every failure was
/// retryable.
fn note_source_failure(
    summary: &mut Option<(u64, &'static str, bool)>,
    path: &Path,
    error: &ClaudeObservationIngestError,
) {
    let failure = crate::runtime::classify_claude_observation_failure(error);
    let summary = summary.get_or_insert((0, failure.reason_code, failure.retryable));
    summary.0 = summary.0.saturating_add(1);
    summary.2 &= failure.retryable;
    tracing::warn!(
        source = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("unknown"),
        reason_code = failure.reason_code,
        retryable = failure.retryable,
        "Claude observation source ingest failed"
    );
}

/// Ingest one Claude source through caller-prepared project admission authority.
pub async fn ingest_source_with_observations_with_admission<A>(
    source: &ClaudeSource,
    project_root: &Path,
    scope: ObservationScopeV1,
    admission: &A,
    max_new_bytes: Option<u64>,
    cancellation: ObservationCancellation,
) -> Result<ClaudeObservationIngestStats, ClaudeObservationIngestError>
where
    A: HostAdmission + ?Sized,
{
    ingest_source_with_sweep(
        source,
        project_root,
        scope,
        admission,
        max_new_bytes,
        cancellation,
        &mut SourceSweep::new("claude", None),
    )
    .await
}

#[tracing::instrument(
    name = "sessions.hosts.claude.ingest_source",
    level = "trace",
    skip_all
)]
pub(crate) async fn ingest_source_with_sweep<A>(
    source: &ClaudeSource,
    project_root: &Path,
    scope: ObservationScopeV1,
    admission: &A,
    max_new_bytes: Option<u64>,
    cancellation: ObservationCancellation,
    sweep: &mut SourceSweep,
) -> Result<ClaudeObservationIngestStats, ClaudeObservationIngestError>
where
    A: HostAdmission + ?Sized,
{
    if cancellation.is_cancelled() {
        return Err(ObservationApplicationError::Cancelled.into());
    }
    let processing_context = SourceProcessingContext {
        admission,
        source_adapter: source,
        project_root,
        scope: &scope,
        cancellation: &cancellation,
    };
    let (paths, deferred, rotating) = scheduled_source_paths(admission, &scope, source).await?;
    let scheduled_source_count = paths.len();
    let mut stats = ClaudeObservationIngestStats {
        deferred_sources: u64::try_from(deferred).unwrap_or(u64::MAX),
        ..ClaudeObservationIngestStats::default()
    };
    let mut remaining_bytes = max_new_bytes.unwrap_or(CLAUDE_RECOVERY_MAX_NEW_BYTES);
    let mut attempted_sources = 0usize;
    let mut source_failures = None;
    // Stat the bounded discovery window in one blocking dispatch. A warm
    // source needs neither a cursor lookup nor an open of its transcript.
    let ledger = sweep.ledger();
    let scope_witness = source.scope_witness(project_root);
    let candidates = run_blocking_transcript_section("claude", move || {
        paths
            .into_iter()
            .map(|path| {
                let dependencies = ClaudeSource::source_dependencies(&path);
                let observation = SourceClaim::observe_scoped_file_blocking(
                    ledger.as_ref(),
                    &path,
                    Some(scope_witness),
                    dependencies
                        .as_ref()
                        .map_or(&[][..], |paths| paths.as_slice()),
                );
                (path, observation)
            })
            .collect::<Vec<_>>()
    })
    .await?;
    for (path, observation) in candidates {
        if cancellation.is_cancelled() {
            return Err(terminal_error_after_progress(
                stats,
                ObservationApplicationError::Cancelled.into(),
            ));
        }
        if remaining_bytes == 0 {
            stats.deferred_sources = stats.deferred_sources.saturating_add(1);
            continue;
        }
        attempted_sources = attempted_sources.saturating_add(1);
        let claim = match observation {
            Ok(FileSourceObservation::Read(claim)) => claim,
            Ok(FileSourceObservation::Skipped) => continue,
            Ok(FileSourceObservation::Quarantined) => {
                stats.deferred_sources = stats.deferred_sources.saturating_add(1);
                continue;
            }
            Err(error) => {
                note_source_failure(&mut source_failures, &path, &error.into());
                continue;
            }
        };
        let source_budget = remaining_bytes.min(STRICT_JSONL_BATCH_BYTES);
        remaining_bytes = remaining_bytes.saturating_sub(source_budget);
        let (outcome, covered_through) =
            match process_source(&processing_context, &path, Some(source_budget)).await {
                Ok(outcome) => outcome,
                Err(error) => {
                    if let Some(progress) = error.accumulated_stats() {
                        stats = stats.merge(progress.clone());
                    }
                    if error.is_typed_cancellation() {
                        return Err(terminal_error_after_progress(
                            stats,
                            ObservationApplicationError::Cancelled.into(),
                        ));
                    }
                    if let Err(error) = sweep.refused(claim, error) {
                        note_source_failure(&mut source_failures, &path, &error);
                    } else {
                        stats.deferred_sources = stats.deferred_sources.saturating_add(1);
                    }
                    continue;
                }
            };
        if outcome.source_bytes_scanned <= source_budget {
            remaining_bytes =
                remaining_bytes.saturating_add(source_budget - outcome.source_bytes_scanned);
        } else {
            remaining_bytes =
                remaining_bytes.saturating_sub(outcome.source_bytes_scanned - source_budget);
        }
        stats = stats.merge(outcome);
        if let Some(position) = covered_through
            && let Err(error) = claim.admitted(false, position)
        {
            return Err(terminal_error_after_progress(stats, error.into()));
        }
    }
    if (rotating || deferred > 0 || attempted_sources < scheduled_source_count)
        && let Err(error) = advance_source_frontier(admission, &scope, attempted_sources).await
    {
        return Err(terminal_error_after_progress(stats, error));
    }
    let projection_stats = match drain_projection_queue(admission, &scope, &cancellation).await {
        Ok(stats) => stats,
        Err(error) => {
            if error.is_typed_cancellation()
                && let Some((failed_sources, first_reason_code, first_retryable)) = source_failures
            {
                return Err(terminal_error_after_progress(
                    stats,
                    ClaudeObservationIngestError::SourceFailures {
                        failed_sources,
                        first_reason_code,
                        first_retryable,
                    },
                ));
            }
            return Err(terminal_error_after_progress(stats, error));
        }
    };
    if let Some((failed_sources, first_reason_code, first_retryable)) = source_failures {
        return Err(terminal_error_after_progress(
            stats.merge(projection_stats),
            ClaudeObservationIngestError::SourceFailures {
                failed_sources,
                first_reason_code,
                first_retryable,
            },
        ));
    }
    let merged = stats.merge(projection_stats);
    persist_host_provider_coverage(
        admission,
        &scope,
        "claude",
        if merged.deferred_sources == 0 {
            HostProviderCoverage::Complete
        } else {
            HostProviderCoverage::Partial
        },
        merged.deferred_sources,
        None,
    )
    .await?;
    Ok(merged)
}

pub async fn ingest_user_sessions_with_admission<A>(
    profile_root: &Path,
    session_id: Option<String>,
    registered_roots: Vec<PathBuf>,
    admission: &A,
    max_new_bytes: Option<u64>,
    cancellation: ObservationCancellation,
) -> Result<ClaudeObservationIngestStats, ClaudeObservationIngestError>
where
    A: HostAdmission + ?Sized,
{
    ingest_user_sessions_with_sweep(
        profile_root,
        session_id,
        registered_roots,
        admission,
        max_new_bytes,
        cancellation,
        &mut SourceSweep::new("claude", None),
    )
    .await
}

pub(crate) async fn ingest_user_sessions_with_sweep<A>(
    profile_root: &Path,
    session_id: Option<String>,
    registered_roots: Vec<PathBuf>,
    admission: &A,
    max_new_bytes: Option<u64>,
    cancellation: ObservationCancellation,
    sweep: &mut SourceSweep,
) -> Result<ClaudeObservationIngestStats, ClaudeObservationIngestError>
where
    A: HostAdmission + ?Sized,
{
    let Some(source) = ClaudeSource::new() else {
        return Ok(ClaudeObservationIngestStats::default());
    };
    let source = source.for_user_scope(session_id, registered_roots);
    ingest_source_with_sweep(
        &source,
        profile_root,
        ObservationScopeV1::Profile,
        admission,
        max_new_bytes,
        cancellation,
        sweep,
    )
    .await
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
#[path = "claude_observation/tests.rs"]
mod tests;
