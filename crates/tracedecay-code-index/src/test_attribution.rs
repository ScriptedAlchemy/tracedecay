//! Generation-exact joins for test-attribution evidence.
//!
//! This module validates immutable generation, source-revision, test-map, and
//! occurrence/content watermarks. It does not discover tests, execute them,
//! traverse the graph, or rank candidates. The owning attribution evidence
//! class is preserved verbatim, and stale/unknown evidence can never be
//! upgraded to proof of execution or correctness.
//!
//! Blood supplies canonical evidence directly from the sealed generation.

use std::collections::HashSet;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use serde::ser::SerializeSeq;
use serde::{Deserialize, Serialize, Serializer};
use thiserror::Error;
use tracedecay_domain::{
    CodeGenerationId, CodeGenerationManifestV1, CommitId, ComponentVersion, ContentDigest,
    FileOccurrenceId, GenerationTestAttributionV1, ManifestDigest, SymbolOccurrenceId,
    TestAttributionEvidenceClassV1, canonical_sha256,
};

use super::capabilities::expected_seal_digest;
use crate::ReportText;
use crate::intake::ValidatedCodeSnapshotV1;

const TEST_ATTRIBUTION_EVIDENCE_SEPARATOR: &str = "tracedecay.test-attribution-evidence.v1";

/// Completeness reported by the test-attribution producer.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "coverage", rename_all = "snake_case")]
pub enum TestAttributionJoinInputCoverageV1 {
    Complete,
    Partial { reason: String },
}

/// Independent test-map watermark retained beside the code-generation
/// watermark.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct TestAttributionWatermarkV1 {
    pub generation_id: CodeGenerationId,
    pub snapshot_digest: ManifestDigest,
    pub content_identity: ContentDigest,
    pub source_revision: Option<CommitId>,
    pub attribution_revision: ComponentVersion,
    pub evidence_digest: ManifestDigest,
    pub coverage: TestAttributionJoinInputCoverageV1,
}

#[derive(Serialize)]
struct TestAttributionEvidenceDigestInput<'a> {
    domain: &'static str,
    generation_id: &'a CodeGenerationId,
    snapshot_digest: &'a ManifestDigest,
    content_identity: &'a ContentDigest,
    source_revision: &'a Option<CommitId>,
    attribution_revision: &'a ComponentVersion,
    coverage: &'a TestAttributionJoinInputCoverageV1,
    attributions: CheckedSlice<'a, &'a GenerationTestAttributionV1>,
    occurrences: CheckedSlice<'a, &'a TestAttributionOccurrenceV1>,
}

/// Preserve ordinary slice serialization while checking the owning operation
/// between records. Canonical ordering and hashing stay with canonical_sha256.
struct CheckedSlice<'a, T> {
    items: &'a [T],
    interrupted: &'a dyn Fn() -> bool,
}

impl<T: Serialize> Serialize for CheckedSlice<'_, T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut sequence = serializer.serialize_seq(Some(self.items.len()))?;
        for item in self.items {
            if (self.interrupted)() {
                return Err(serde::ser::Error::custom("test attribution interrupted"));
            }
            sequence.serialize_element(item)?;
        }
        sequence.end()
    }
}

fn checkpoint(interrupted: &dyn Fn() -> bool) -> Result<(), GenerationTestJoinErrorV1> {
    if interrupted() {
        Err(GenerationTestJoinErrorV1::Interrupted)
    } else {
        Ok(())
    }
}

/// New evidence is sealed once. A supplied seal must match those same bytes.
pub enum TestAttributionSealV1<'a> {
    Issue {
        revision: ComponentVersion,
        coverage: TestAttributionJoinInputCoverageV1,
    },
    Verify(&'a TestAttributionWatermarkV1),
}

/// Exact generation-local symbol occurrence/content binding supplied by the
/// canonical graph/test-map authority.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct TestAttributionOccurrenceV1 {
    pub occurrence_id: SymbolOccurrenceId,
    pub file_occurrence_id: FileOccurrenceId,
    pub content_digest: ContentDigest,
}

/// Why the joined attribution set is not complete current evidence.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GenerationTestJoinPartialReasonV1 {
    InputPartial { reason: String },
    StaleGeneration { test_occurrence: SymbolOccurrenceId },
    StaleSourceRevision { test_occurrence: SymbolOccurrenceId },
    AttributionRevisionMismatch { test_occurrence: SymbolOccurrenceId },
    MissingOccurrence { occurrence_id: SymbolOccurrenceId },
    StaleContent { occurrence_id: SymbolOccurrenceId },
    StaleEvidence { test_occurrence: SymbolOccurrenceId },
    UnknownUnsupported { test_occurrence: SymbolOccurrenceId },
}

/// Overall test-attribution join coverage.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "coverage", rename_all = "snake_case")]
pub enum GenerationTestJoinCoverageV1 {
    Complete,
    Partial {
        reasons: Vec<GenerationTestJoinPartialReasonV1>,
    },
}

/// Typed disposition of one attribution record.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "disposition", rename_all = "snake_case")]
pub enum GenerationTestJoinDispositionV1 {
    Current {
        evidence_class: TestAttributionEvidenceClassV1,
    },
    StaleEvidence,
    UnknownUnsupported,
    StaleGeneration {
        record_generation: CodeGenerationId,
    },
    StaleSourceRevision {
        expected: Option<CommitId>,
        observed: Option<CommitId>,
    },
    AttributionRevisionMismatch {
        expected: ComponentVersion,
        observed: ComponentVersion,
    },
    MissingOccurrence {
        occurrence_id: SymbolOccurrenceId,
    },
    StaleContent {
        occurrence_id: SymbolOccurrenceId,
        expected: ContentDigest,
        observed: ContentDigest,
    },
}

/// Ordinals address the occurrence table in its original order. A missing
/// identity has no ordinal and cannot contribute current evidence.
pub struct TestAttributionClaimV1 {
    pub attribution: GenerationTestAttributionV1,
    pub test_row: Option<usize>,
    pub covered_rows: Vec<usize>,
}

/// One owning attribution record plus resolved exact occurrence evidence.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct GenerationTestJoinRecordV1 {
    pub attribution: GenerationTestAttributionV1,
    pub test_occurrence: Option<TestAttributionOccurrenceV1>,
    /// Shared with every other record covering the same occurrence: a test
    /// covers its whole transitive closure, so owning each occurrence per
    /// record made the join quadratic in resident strings.
    pub covered_occurrences: Vec<Arc<TestAttributionOccurrenceV1>>,
    pub disposition: GenerationTestJoinDispositionV1,
}

/// Deterministic generation-aware test-attribution join.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct GenerationTestJoinV1 {
    pub generation_id: CodeGenerationId,
    pub code_snapshot_digest: ManifestDigest,
    pub code_content_identity: ContentDigest,
    pub test_watermark: TestAttributionWatermarkV1,
    pub records: Vec<GenerationTestJoinRecordV1>,
    pub coverage: GenerationTestJoinCoverageV1,
}

/// Failures of the join contract. Per-record drift remains a typed successful
/// result.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum GenerationTestJoinErrorV1 {
    #[error("test attribution preparation was interrupted")]
    Interrupted,
    #[error("the code generation does not seal the supplied snapshot")]
    StaleGenerationWatermark,
    #[error("the test-attribution watermark is stale")]
    StaleAttributionWatermark,
    #[error("duplicate occurrence evidence for {0}")]
    DuplicateOccurrence(SymbolOccurrenceId),
    #[error("invalid generation or attribution evidence: {0}")]
    Contract(String),
}

impl GenerationTestJoinV1 {
    /// Bytes this join holds: record slots, each record's attribution
    /// identifiers and covered-occurrence handles, and the shared occurrence
    /// copies once each.
    #[must_use]
    pub fn retained_bytes(&self) -> u64 {
        use std::mem::size_of;
        let occurrence_bytes = |occurrence: &TestAttributionOccurrenceV1| {
            size_of::<TestAttributionOccurrenceV1>()
                .saturating_add(occurrence.occurrence_id.as_str().len())
                .saturating_add(occurrence.file_occurrence_id.as_str().len())
                .saturating_add(occurrence.content_digest.as_str().len())
        };
        let mut shared = HashSet::new();
        let bytes = self.records.iter().fold(0_usize, |bytes, record| {
            let covered_ids =
                record
                    .attribution
                    .covered_occurrences
                    .iter()
                    .fold(0_usize, |bytes, id| {
                        bytes
                            .saturating_add(size_of::<SymbolOccurrenceId>())
                            .saturating_add(id.as_str().len())
                    });
            let covered_shared =
                record
                    .covered_occurrences
                    .iter()
                    .fold(0_usize, |bytes, covered| {
                        let first = shared.insert(Arc::as_ptr(covered));
                        bytes
                            .saturating_add(size_of::<Arc<TestAttributionOccurrenceV1>>())
                            .saturating_add(if first { occurrence_bytes(covered) } else { 0 })
                    });
            let claim = &record.attribution;
            let source = claim
                .source_revision
                .as_ref()
                .map_or(0, |id| id.as_str().len());
            bytes
                .saturating_add(size_of::<GenerationTestJoinRecordV1>())
                .saturating_add(claim.generation_id.as_str().len())
                .saturating_add(source)
                .saturating_add(claim.attribution_revision.as_str().len())
                .saturating_add(claim.test_occurrence.as_str().len())
                .saturating_add(record.test_occurrence.as_ref().map_or(0, occurrence_bytes))
                .saturating_add(covered_ids)
                .saturating_add(covered_shared)
        });
        u64::try_from(bytes).unwrap_or(u64::MAX)
    }

    /// Seal the generation's bound evidence without rejoining the graph by name.
    pub fn produce(
        generation: &CodeGenerationManifestV1,
        snapshot: &ValidatedCodeSnapshotV1,
        mut claims: Vec<TestAttributionClaimV1>,
        occurrences: &[Arc<TestAttributionOccurrenceV1>],
        seal: TestAttributionSealV1<'_>,
        interrupted: &dyn Fn() -> bool,
    ) -> Result<Self, GenerationTestJoinErrorV1> {
        checkpoint(interrupted)?;
        validate_generation_snapshot(generation, snapshot)?;
        let (attribution_revision, coverage) = match &seal {
            TestAttributionSealV1::Issue { revision, coverage } => (revision, coverage),
            TestAttributionSealV1::Verify(mark) => {
                validate_watermark(generation, snapshot, mark)?;
                (&mark.attribution_revision, &mark.coverage)
            }
        };
        let mut bindings = Vec::with_capacity(occurrences.len());
        for batch in occurrences.chunks(CHECK_INTERVAL) {
            checkpoint(interrupted)?;
            for occurrence in batch {
                validate_occurrence(occurrence)?;
                bindings.push(occurrence.as_ref());
            }
        }
        if !bindings.is_sorted_by(|a, b| a.occurrence_id < b.occurrence_id) {
            let mut seen = HashSet::new();
            for row in &bindings {
                if !seen.insert(&row.occurrence_id) {
                    return Err(GenerationTestJoinErrorV1::DuplicateOccurrence(
                        row.occurrence_id.clone(),
                    ));
                }
            }
            bindings.sort_unstable();
        }
        if !claims
            .is_sorted_by(|a, b| canonical_key(&a.attribution) <= canonical_key(&b.attribution))
        {
            claims
                .sort_by(|a, b| canonical_key(&a.attribution).cmp(&canonical_key(&b.attribution)));
        }
        let verdicts = join_attribution(
            generation,
            snapshot,
            attribution_revision,
            &claims,
            occurrences,
            &bindings,
            interrupted,
        )?;
        let mut reasons = Vec::new();
        let mut records = Vec::with_capacity(claims.len());
        for (claim, verdict) in claims.into_iter().zip(verdicts) {
            checkpoint(interrupted)?;
            let (disposition, reason) = verdict
                .decode(
                    &claim.attribution,
                    snapshot,
                    attribution_revision,
                    occurrences,
                )
                .ok_or_else(|| contract("invalid attribution verdict"))?;
            reasons.extend(reason);
            let mut covered_occurrences = Vec::with_capacity(claim.covered_rows.len());
            for batch in claim.covered_rows.chunks(CHECK_INTERVAL) {
                checkpoint(interrupted)?;
                covered_occurrences.extend(batch.iter().map(|&row| Arc::clone(&occurrences[row])));
            }
            records.push(GenerationTestJoinRecordV1 {
                attribution: claim.attribution,
                test_occurrence: claim.test_row.map(|row| occurrences[row].as_ref().clone()),
                covered_occurrences,
                disposition,
            });
        }
        let attributions = records
            .iter()
            .map(|record| &record.attribution)
            .collect::<Vec<_>>();
        checkpoint(interrupted)?;
        let digest = tracedecay_domain::telemetry::span("code_index.test_attribution.digest");
        let evidence_digest = canonical_sha256(&TestAttributionEvidenceDigestInput {
            domain: TEST_ATTRIBUTION_EVIDENCE_SEPARATOR,
            generation_id: &generation.generation_id,
            snapshot_digest: &generation.snapshot_digest,
            content_identity: &snapshot.snapshot.content_identity,
            source_revision: &snapshot.snapshot.source_revision,
            attribution_revision,
            coverage,
            attributions: CheckedSlice {
                items: &attributions,
                interrupted,
            },
            occurrences: CheckedSlice {
                items: &bindings,
                interrupted,
            },
        })
        .map_err(|error| {
            if interrupted() {
                GenerationTestJoinErrorV1::Interrupted
            } else {
                GenerationTestJoinErrorV1::Contract(error.to_string())
            }
        })?;
        drop(digest);
        let watermark = TestAttributionWatermarkV1 {
            generation_id: generation.generation_id.clone(),
            snapshot_digest: generation.snapshot_digest.clone(),
            content_identity: snapshot.snapshot.content_identity.clone(),
            source_revision: snapshot.snapshot.source_revision.clone(),
            attribution_revision: attribution_revision.clone(),
            evidence_digest,
            coverage: coverage.clone(),
        };
        if let TestAttributionSealV1::Verify(expected) = seal
            && expected != &watermark
        {
            return Err(GenerationTestJoinErrorV1::StaleAttributionWatermark);
        }
        validate_watermark(generation, snapshot, &watermark)?;
        checkpoint(interrupted)?;
        Ok(Self::from_records(watermark, records, reasons))
    }

    fn from_records(
        watermark: TestAttributionWatermarkV1,
        records: Vec<GenerationTestJoinRecordV1>,
        mut reasons: Vec<GenerationTestJoinPartialReasonV1>,
    ) -> Self {
        if let TestAttributionJoinInputCoverageV1::Partial { reason } = &watermark.coverage {
            reasons.push(GenerationTestJoinPartialReasonV1::InputPartial {
                reason: reason.clone(),
            });
        }
        reasons.sort_unstable();
        reasons.dedup();
        Self {
            generation_id: watermark.generation_id.clone(),
            code_snapshot_digest: watermark.snapshot_digest.clone(),
            code_content_identity: watermark.content_identity.clone(),
            test_watermark: watermark,
            records,
            coverage: if reasons.is_empty() {
                GenerationTestJoinCoverageV1::Complete
            } else {
                GenerationTestJoinCoverageV1::Partial { reasons }
            },
        }
    }
}

const CHECK_INTERVAL: usize = 1024;

#[repr(C)]
struct JoinContent {
    file: ReportText,
    digest: ReportText,
}

#[repr(C)]
struct JoinClaim {
    generation: ReportText,
    source: ReportText,
    revision: ReportText,
    class: u64,
    end: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct JoinVerdict {
    disposition: u64,
    subject: usize,
    row: usize,
    home: usize,
}

unsafe extern "C" {
    fn td_join_attribution(
        files: *const JoinContent,
        file_count: usize,
        occurrences: *const JoinContent,
        occurrence_count: usize,
        expected: *const ReportText,
        expected_count: usize,
        claims: *const JoinClaim,
        claim_count: usize,
        rows: *const usize,
        row_count: usize,
        verdicts: *mut JoinVerdict,
        verdict_count: usize,
        context: usize,
        check: unsafe extern "C" fn(usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

unsafe extern "C" fn check_join(context: usize) -> u32 {
    // SAFETY: the synchronous join borrows this reference for the call.
    let interrupted = unsafe { *(context as *const &dyn Fn() -> bool) };
    match catch_unwind(AssertUnwindSafe(interrupted)) {
        Ok(false) => 1,
        Ok(true) => 2,
        Err(_) => 0,
    }
}

fn join_attribution(
    generation: &CodeGenerationManifestV1,
    snapshot: &ValidatedCodeSnapshotV1,
    revision: &ComponentVersion,
    claims: &[TestAttributionClaimV1],
    occurrences: &[Arc<TestAttributionOccurrenceV1>],
    bindings: &[&TestAttributionOccurrenceV1],
    interrupted: &dyn Fn() -> bool,
) -> Result<Vec<JoinVerdict>, GenerationTestJoinErrorV1> {
    if claims.is_empty() {
        return Ok(Vec::new());
    }
    let mut files = Vec::with_capacity(snapshot.snapshot.files.len());
    for batch in snapshot.snapshot.files.chunks(CHECK_INTERVAL) {
        checkpoint(interrupted)?;
        files.extend(batch.iter().map(|file| JoinContent {
            file: file.file_occurrence_id.as_str().into(),
            digest: file.content_digest.as_str().into(),
        }));
    }
    let mut content = Vec::with_capacity(occurrences.len());
    for batch in occurrences.chunks(CHECK_INTERVAL) {
        checkpoint(interrupted)?;
        content.extend(batch.iter().map(|row| JoinContent {
            file: row.file_occurrence_id.as_str().into(),
            digest: row.content_digest.as_str().into(),
        }));
    }
    let expected = [
        ReportText::from(generation.generation_id.as_str()),
        snapshot
            .snapshot
            .source_revision
            .as_ref()
            .map_or("", CommitId::as_str)
            .into(),
        revision.as_str().into(),
    ];
    let mut inputs = Vec::with_capacity(claims.len());
    let mut rows = Vec::new();
    for claim in claims {
        checkpoint(interrupted)?;
        inputs.push(claim.append_ordinals(occurrences, bindings, &mut rows, interrupted)?);
    }
    let mut verdicts = vec![
        JoinVerdict {
            disposition: u64::MAX,
            subject: 0,
            row: 0,
            home: 0,
        };
        claims.len()
    ];
    const { assert!(size_of::<usize>() == size_of::<u64>()) };
    // SAFETY: all slices and their borrowed text outlive this synchronous call.
    // Blood writes only the verdict slice and retains no callback or pointer.
    let (status, trap) = unsafe {
        let status = td_join_attribution(
            files.as_ptr(),
            files.len(),
            content.as_ptr(),
            content.len(),
            expected.as_ptr(),
            expected.len(),
            inputs.as_ptr(),
            inputs.len(),
            rows.as_ptr(),
            rows.len(),
            verdicts.as_mut_ptr(),
            verdicts.len(),
            std::ptr::from_ref(&interrupted) as usize,
            check_join,
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Ok(verdicts),
        (2, 0) => Err(GenerationTestJoinErrorV1::Interrupted),
        _ => Err(contract(format!(
            "test attribution join refused (status {status}, trap {trap})"
        ))),
    }
}

impl JoinVerdict {
    fn decode(
        self,
        attribution: &GenerationTestAttributionV1,
        snapshot: &ValidatedCodeSnapshotV1,
        revision: &ComponentVersion,
        occurrences: &[Arc<TestAttributionOccurrenceV1>],
    ) -> Option<(
        GenerationTestJoinDispositionV1,
        Option<GenerationTestJoinPartialReasonV1>,
    )> {
        use GenerationTestJoinDispositionV1 as Disposition;
        use GenerationTestJoinPartialReasonV1 as Reason;
        let subject = match self.subject.checked_sub(1) {
            None => &attribution.test_occurrence,
            Some(position) => attribution.covered_occurrences.get(position)?,
        };
        Some(match self.disposition {
            0 => (
                Disposition::Current {
                    evidence_class: attribution.evidence_class,
                },
                None,
            ),
            1 => (
                Disposition::StaleGeneration {
                    record_generation: attribution.generation_id.clone(),
                },
                Some(Reason::StaleGeneration {
                    test_occurrence: subject.clone(),
                }),
            ),
            2 => (
                Disposition::StaleSourceRevision {
                    expected: snapshot.snapshot.source_revision.clone(),
                    observed: attribution.source_revision.clone(),
                },
                Some(Reason::StaleSourceRevision {
                    test_occurrence: subject.clone(),
                }),
            ),
            3 => (
                Disposition::AttributionRevisionMismatch {
                    expected: revision.clone(),
                    observed: attribution.attribution_revision.clone(),
                },
                Some(Reason::AttributionRevisionMismatch {
                    test_occurrence: subject.clone(),
                }),
            ),
            4 => (
                Disposition::MissingOccurrence {
                    occurrence_id: subject.clone(),
                },
                Some(Reason::MissingOccurrence {
                    occurrence_id: subject.clone(),
                }),
            ),
            5 => (
                Disposition::StaleContent {
                    occurrence_id: subject.clone(),
                    expected: snapshot
                        .snapshot
                        .files
                        .get(self.home)?
                        .content_digest
                        .clone(),
                    observed: occurrences.get(self.row)?.content_digest.clone(),
                },
                Some(Reason::StaleContent {
                    occurrence_id: subject.clone(),
                }),
            ),
            6 => (
                Disposition::StaleEvidence,
                Some(Reason::StaleEvidence {
                    test_occurrence: subject.clone(),
                }),
            ),
            7 => (
                Disposition::UnknownUnsupported,
                Some(Reason::UnknownUnsupported {
                    test_occurrence: subject.clone(),
                }),
            ),
            _ => return None,
        })
    }
}

fn canonical_key(attribution: &GenerationTestAttributionV1) -> impl Ord {
    (
        &attribution.generation_id,
        &attribution.source_revision,
        &attribution.test_occurrence,
        &attribution.covered_occurrences,
        attribution.evidence_class,
        &attribution.attribution_revision,
    )
}

fn contract(error: impl std::fmt::Display) -> GenerationTestJoinErrorV1 {
    GenerationTestJoinErrorV1::Contract(error.to_string())
}

fn validate_occurrence(
    occurrence: &TestAttributionOccurrenceV1,
) -> Result<(), GenerationTestJoinErrorV1> {
    occurrence
        .occurrence_id
        .validate()
        .and_then(|()| occurrence.file_occurrence_id.validate())
        .and_then(|()| occurrence.content_digest.validate())
        .map_err(contract)
}

impl TestAttributionClaimV1 {
    fn append_ordinals(
        &self,
        occurrences: &[Arc<TestAttributionOccurrenceV1>],
        bindings: &[&TestAttributionOccurrenceV1],
        rows: &mut Vec<usize>,
        interrupted: &dyn Fn() -> bool,
    ) -> Result<JoinClaim, GenerationTestJoinErrorV1> {
        let claim = &self.attribution;
        claim.generation_id.validate().map_err(contract)?;
        if let Some(source) = &claim.source_revision {
            source.validate().map_err(contract)?;
        }
        claim.test_occurrence.validate().map_err(contract)?;
        claim.attribution_revision.validate().map_err(contract)?;
        // Only absent ordinals need a lookup. A known identity cannot be
        // omitted because the watermark seals identities, not row numbers.
        let missing = |id: &SymbolOccurrenceId| {
            if bindings
                .binary_search_by(|r| r.occurrence_id.cmp(id))
                .is_ok()
            {
                Err(contract("missing attribution ordinal for known occurrence"))
            } else {
                Ok(usize::MAX)
            }
        };
        let matches = |row: usize, id: &SymbolOccurrenceId| {
            occurrences.get(row).is_some_and(|r| r.occurrence_id == *id)
        };
        rows.push(match self.test_row {
            Some(row) if matches(row, &claim.test_occurrence) => row,
            Some(_) => return Err(contract("invalid test attribution ordinal")),
            None => missing(&claim.test_occurrence)?,
        });
        let mut covered = self.covered_rows.iter().copied().peekable();
        let mut previous = None;
        for batch in claim.covered_occurrences.chunks(CHECK_INTERVAL) {
            checkpoint(interrupted)?;
            for id in batch {
                id.validate().map_err(contract)?;
                if previous.is_some_and(|prior| prior >= id) {
                    return Err(contract(
                        "covered occurrence identities must be sorted and unique",
                    ));
                }
                previous = Some(id);
                rows.push(match covered.next_if(|&row| matches(row, id)) {
                    Some(row) => row,
                    None => missing(id)?,
                });
            }
        }
        if covered.next().is_some() {
            return Err(contract("invalid covered attribution ordinal"));
        }
        Ok(JoinClaim {
            generation: claim.generation_id.as_str().into(),
            source: claim
                .source_revision
                .as_ref()
                .map_or("", CommitId::as_str)
                .into(),
            revision: claim.attribution_revision.as_str().into(),
            class: claim.evidence_class as u64,
            end: rows.len(),
        })
    }
}

fn validate_generation_snapshot(
    generation: &CodeGenerationManifestV1,
    snapshot: &ValidatedCodeSnapshotV1,
) -> Result<(), GenerationTestJoinErrorV1> {
    snapshot.snapshot.validate().map_err(contract)?;
    if generation.snapshot_digest != snapshot.intake_digest {
        return Err(GenerationTestJoinErrorV1::StaleGenerationWatermark);
    }
    generation.validate().map_err(contract)?;
    let seal = expected_seal_digest(generation).map_err(contract)?;
    if seal != generation.seal.expected_digest {
        return Err(GenerationTestJoinErrorV1::StaleGenerationWatermark);
    }
    Ok(())
}

fn validate_watermark(
    generation: &CodeGenerationManifestV1,
    snapshot: &ValidatedCodeSnapshotV1,
    watermark: &TestAttributionWatermarkV1,
) -> Result<(), GenerationTestJoinErrorV1> {
    watermark.generation_id.validate().map_err(contract)?;
    watermark.snapshot_digest.validate().map_err(contract)?;
    watermark.content_identity.validate().map_err(contract)?;
    watermark
        .attribution_revision
        .validate()
        .map_err(contract)?;
    watermark.evidence_digest.validate().map_err(contract)?;
    if watermark.generation_id != generation.generation_id
        || watermark.snapshot_digest != generation.snapshot_digest
        || watermark.content_identity != snapshot.snapshot.content_identity
        || watermark.source_revision != snapshot.snapshot.source_revision
    {
        return Err(GenerationTestJoinErrorV1::StaleAttributionWatermark);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn attribution_digest_slice_keeps_canonical_bytes_and_interrupts_between_records() {
        struct Record<'a> {
            value: u64,
            visited: &'a Cell<usize>,
            stop: &'a Cell<bool>,
        }
        impl Serialize for Record<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                self.visited.set(self.visited.get() + 1);
                let result = self.value.serialize(serializer);
                self.stop.set(true);
                result
            }
        }
        let values = [3_u64, 7, 11];
        let checked = CheckedSlice {
            items: &values,
            interrupted: &|| false,
        };
        assert_eq!(
            canonical_sha256(&checked).unwrap(),
            canonical_sha256(&values).unwrap()
        );
        let visited = Cell::new(0);
        let stop = Cell::new(false);
        let records = values.map(|value| Record {
            value,
            visited: &visited,
            stop: &stop,
        });
        let interrupted = || stop.get();
        assert!(
            canonical_sha256(&CheckedSlice {
                items: &records,
                interrupted: &interrupted
            })
            .is_err()
        );
        assert_eq!(
            visited.get(),
            1,
            "cancellation stops inside serialization, before the next record"
        );
    }
}
