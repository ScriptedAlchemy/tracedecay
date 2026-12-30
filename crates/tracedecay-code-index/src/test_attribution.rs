//! Generation-exact joins for Plan 25/Plan 05 test-attribution evidence.
//!
//! This module validates immutable generation, source-revision, test-map, and
//! occurrence/content watermarks. It does not discover tests, execute them,
//! traverse the graph, or rank candidates. The owning attribution evidence
//! class is preserved verbatim, and stale/unknown evidence can never be
//! upgraded to proof of execution or correctness.
//!
//! Blood orders the evidence and decides each disposition and the occurrence
//! it rests on. Rust validates identities, observes how they compare, hashes
//! the canonical evidence and builds the typed records.

use std::borrow::Borrow;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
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

impl TestAttributionWatermarkV1 {
    pub fn recompute_evidence_digest(
        &self,
        attributions: &[GenerationTestAttributionV1],
        occurrences: &[TestAttributionOccurrenceV1],
    ) -> Result<ManifestDigest, GenerationTestJoinErrorV1> {
        let attributions = canonical_attributions(attributions.iter().collect(), &|| false)?;
        let occurrences = canonical_occurrences(occurrences, &|| false)?;
        self.digest_canonical(&attributions, &occurrences)
    }

    fn digest_canonical(
        &self,
        attributions: &[&GenerationTestAttributionV1],
        occurrences: &[&TestAttributionOccurrenceV1],
    ) -> Result<ManifestDigest, GenerationTestJoinErrorV1> {
        canonical_sha256(&TestAttributionEvidenceDigestInput {
            domain: TEST_ATTRIBUTION_EVIDENCE_SEPARATOR,
            generation_id: &self.generation_id,
            snapshot_digest: &self.snapshot_digest,
            content_identity: &self.content_identity,
            source_revision: &self.source_revision,
            attribution_revision: &self.attribution_revision,
            coverage: &self.coverage,
            attributions: CheckedSlice {
                items: attributions,
                interrupted: &|| false,
            },
            occurrences: CheckedSlice {
                items: occurrences,
                interrupted: &|| false,
            },
        })
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))
    }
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
            bytes
                .saturating_add(size_of::<GenerationTestJoinRecordV1>())
                .saturating_add(record.attribution.test_occurrence.as_str().len())
                .saturating_add(record.test_occurrence.as_ref().map_or(0, occurrence_bytes))
                .saturating_add(covered_ids)
                .saturating_add(covered_shared)
        });
        u64::try_from(bytes).unwrap_or(u64::MAX)
    }

    /// Join canonical test-attribution records to one exact code generation.
    pub fn join(
        generation: &CodeGenerationManifestV1,
        snapshot: &ValidatedCodeSnapshotV1,
        attributions: &[GenerationTestAttributionV1],
        occurrences: &[TestAttributionOccurrenceV1],
        watermark: &TestAttributionWatermarkV1,
    ) -> Result<Self, GenerationTestJoinErrorV1> {
        validate_generation_snapshot(generation, snapshot)?;
        validate_watermark(generation, snapshot, watermark)?;
        let occurrences = canonical_occurrences(occurrences, &|| false)?;
        let attributions = canonical_attributions(attributions.to_vec(), &|| false)?;
        if watermark.digest_canonical(&attributions.iter().collect::<Vec<_>>(), &occurrences)?
            != watermark.evidence_digest
        {
            return Err(GenerationTestJoinErrorV1::StaleAttributionWatermark);
        }
        Self::join_canonical(
            generation,
            snapshot,
            attributions,
            &occurrences,
            watermark,
            &|| false,
        )
    }

    /// Mint evidence from the owning producer without immediately rehashing
    /// its complete relation set as though it came from another authority.
    pub(crate) fn produce(
        generation: &CodeGenerationManifestV1,
        snapshot: &ValidatedCodeSnapshotV1,
        attributions: Vec<GenerationTestAttributionV1>,
        occurrences: &[TestAttributionOccurrenceV1],
        attribution_revision: ComponentVersion,
        coverage: TestAttributionJoinInputCoverageV1,
        interrupted: &dyn Fn() -> bool,
    ) -> Result<Self, GenerationTestJoinErrorV1> {
        checkpoint(interrupted)?;
        validate_generation_snapshot(generation, snapshot)?;
        let occurrences = canonical_occurrences(occurrences, interrupted)?;
        let attributions = canonical_attributions(attributions, interrupted)?;
        checkpoint(interrupted)?;
        let digest = tracing::trace_span!("code_index.test_attribution.digest").entered();
        let evidence_digest = canonical_sha256(&TestAttributionEvidenceDigestInput {
            domain: TEST_ATTRIBUTION_EVIDENCE_SEPARATOR,
            generation_id: &generation.generation_id,
            snapshot_digest: &generation.snapshot_digest,
            content_identity: &snapshot.snapshot.content_identity,
            source_revision: &snapshot.snapshot.source_revision,
            attribution_revision: &attribution_revision,
            coverage: &coverage,
            attributions: CheckedSlice {
                items: &attributions.iter().collect::<Vec<_>>(),
                interrupted,
            },
            occurrences: CheckedSlice {
                items: &occurrences,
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
            attribution_revision,
            evidence_digest,
            coverage,
        };
        validate_watermark(generation, snapshot, &watermark)?;
        Self::join_canonical(
            generation,
            snapshot,
            attributions,
            &occurrences,
            &watermark,
            interrupted,
        )
    }

    fn join_canonical(
        generation: &CodeGenerationManifestV1,
        snapshot: &ValidatedCodeSnapshotV1,
        attributions: Vec<GenerationTestAttributionV1>,
        occurrences: &[&TestAttributionOccurrenceV1],
        watermark: &TestAttributionWatermarkV1,
        interrupted: &dyn Fn() -> bool,
    ) -> Result<Self, GenerationTestJoinErrorV1> {
        let sealed: HashMap<&FileOccurrenceId, &ContentDigest> = snapshot
            .snapshot
            .files
            .iter()
            .map(|file| (&file.file_occurrence_id, &file.content_digest))
            .collect();
        let mut rows = HashMap::with_capacity(occurrences.len());
        let mut evidence = Vec::with_capacity(occurrences.len());
        let mut shared = Vec::with_capacity(occurrences.len());
        for (row, &occurrence) in occurrences.iter().enumerate() {
            if row.is_multiple_of(CHECK_INTERVAL) {
                checkpoint(interrupted)?;
            }
            rows.insert(&occurrence.occurrence_id, row);
            evidence.push(match sealed.get(&occurrence.file_occurrence_id) {
                None => 0,
                Some(&content) if *content != occurrence.content_digest => 1,
                Some(_) => 2,
            });
            shared.push(Arc::new(occurrence.clone()));
        }

        let total: usize = attributions
            .iter()
            .map(|attribution| attribution.covered_occurrences.len())
            .sum();
        let mut covered = Vec::with_capacity(total);
        let mut handles = Vec::with_capacity(attributions.len());
        let mut claims = Vec::with_capacity(attributions.len());
        for attribution in &attributions {
            checkpoint(interrupted)?;
            handles.push(bind_covered(
                &attribution.covered_occurrences,
                &rows,
                &shared,
                &mut covered,
                interrupted,
            )?);
            let other_generation = attribution.generation_id != generation.generation_id;
            let other_source = attribution.source_revision != snapshot.snapshot.source_revision;
            let other_revision = attribution.attribution_revision != watermark.attribution_revision;
            claims.push(Claim {
                drift: u64::from(other_generation)
                    | (u64::from(other_source) << 1)
                    | (u64::from(other_revision) << 2),
                class: attribution.evidence_class as u64,
                test: rows
                    .get(&attribution.test_occurrence)
                    .map_or(NONE, |&row| row as u64),
                end: covered.len() as u64,
            });
        }
        let verdicts = judge(&evidence, &claims, &covered, interrupted)?;

        let mut reasons = match &watermark.coverage {
            TestAttributionJoinInputCoverageV1::Complete => Vec::new(),
            TestAttributionJoinInputCoverageV1::Partial { reason } => {
                vec![GenerationTestJoinPartialReasonV1::InputPartial {
                    reason: reason.clone(),
                }]
            }
        };
        let mut records = Vec::with_capacity(attributions.len());
        for ((attribution, covered_occurrences), verdict) in
            attributions.into_iter().zip(handles).zip(verdicts)
        {
            checkpoint(interrupted)?;
            let subject = match verdict.subject.checked_sub(1) {
                None => &attribution.test_occurrence,
                Some(position) => usize::try_from(position)
                    .ok()
                    .and_then(|position| attribution.covered_occurrences.get(position))
                    .ok_or_else(invalid_answer)?,
            };
            let disposition = match verdict.disposition {
                0 => GenerationTestJoinDispositionV1::Current {
                    evidence_class: attribution.evidence_class,
                },
                1 => {
                    reasons.push(GenerationTestJoinPartialReasonV1::StaleGeneration {
                        test_occurrence: subject.clone(),
                    });
                    GenerationTestJoinDispositionV1::StaleGeneration {
                        record_generation: attribution.generation_id.clone(),
                    }
                }
                2 => {
                    reasons.push(GenerationTestJoinPartialReasonV1::StaleSourceRevision {
                        test_occurrence: subject.clone(),
                    });
                    GenerationTestJoinDispositionV1::StaleSourceRevision {
                        expected: snapshot.snapshot.source_revision.clone(),
                        observed: attribution.source_revision.clone(),
                    }
                }
                3 => {
                    reasons.push(
                        GenerationTestJoinPartialReasonV1::AttributionRevisionMismatch {
                            test_occurrence: subject.clone(),
                        },
                    );
                    GenerationTestJoinDispositionV1::AttributionRevisionMismatch {
                        expected: watermark.attribution_revision.clone(),
                        observed: attribution.attribution_revision.clone(),
                    }
                }
                4 => {
                    reasons.push(GenerationTestJoinPartialReasonV1::MissingOccurrence {
                        occurrence_id: subject.clone(),
                    });
                    GenerationTestJoinDispositionV1::MissingOccurrence {
                        occurrence_id: subject.clone(),
                    }
                }
                5 => {
                    let observed = rows
                        .get(subject)
                        .map(|&row| occurrences[row])
                        .ok_or_else(invalid_answer)?;
                    let &expected = sealed
                        .get(&observed.file_occurrence_id)
                        .ok_or_else(invalid_answer)?;
                    reasons.push(GenerationTestJoinPartialReasonV1::StaleContent {
                        occurrence_id: subject.clone(),
                    });
                    GenerationTestJoinDispositionV1::StaleContent {
                        occurrence_id: subject.clone(),
                        expected: expected.clone(),
                        observed: observed.content_digest.clone(),
                    }
                }
                6 => {
                    reasons.push(GenerationTestJoinPartialReasonV1::StaleEvidence {
                        test_occurrence: subject.clone(),
                    });
                    GenerationTestJoinDispositionV1::StaleEvidence
                }
                7 => {
                    reasons.push(GenerationTestJoinPartialReasonV1::UnknownUnsupported {
                        test_occurrence: subject.clone(),
                    });
                    GenerationTestJoinDispositionV1::UnknownUnsupported
                }
                _ => return Err(invalid_answer()),
            };
            let test_occurrence = rows
                .get(&attribution.test_occurrence)
                .map(|&row| occurrences[row].clone());
            records.push(GenerationTestJoinRecordV1 {
                attribution,
                test_occurrence,
                covered_occurrences,
                disposition,
            });
        }

        order_rows(&mut reasons, Ord::cmp, interrupted)?;
        reasons.dedup();
        let coverage = if reasons.is_empty() {
            GenerationTestJoinCoverageV1::Complete
        } else {
            GenerationTestJoinCoverageV1::Partial { reasons }
        };
        checkpoint(interrupted)?;
        Ok(Self {
            generation_id: generation.generation_id.clone(),
            code_snapshot_digest: generation.snapshot_digest.clone(),
            code_content_identity: snapshot.snapshot.content_identity.clone(),
            test_watermark: watermark.clone(),
            records,
            coverage,
        })
    }
}

/// Blood's marker for an absent row or repeat.
const NONE: u64 = u64::MAX;

/// Rows handled between interruption checks.
const CHECK_INTERVAL: usize = 1024;

/// Share the resident occurrence behind each covered identity and append its
/// row for Blood, or [`NONE`] when the generation lacks it.
fn bind_covered(
    ids: &[SymbolOccurrenceId],
    rows: &HashMap<&SymbolOccurrenceId, usize>,
    shared: &[Arc<TestAttributionOccurrenceV1>],
    covered: &mut Vec<u64>,
    interrupted: &dyn Fn() -> bool,
) -> Result<Vec<Arc<TestAttributionOccurrenceV1>>, GenerationTestJoinErrorV1> {
    let mut handles = Vec::with_capacity(ids.len());
    for batch in ids.chunks(CHECK_INTERVAL) {
        checkpoint(interrupted)?;
        for id in batch {
            let row = rows.get(id).copied();
            covered.push(row.map_or(NONE, |row| row as u64));
            handles.extend(row.map(|row| Arc::clone(&shared[row])));
        }
    }
    Ok(handles)
}

/// `drift` sets bits 1, 2 and 4 for another generation, source revision and
/// attribution revision. Covered rows run from the previous claim's `end`.
#[repr(C)]
struct Claim {
    drift: u64,
    class: u64,
    test: u64,
    end: u64,
}

/// `subject` is 0 for the test and otherwise a one-based covered position.
#[repr(C)]
#[derive(Clone, Copy)]
struct Verdict {
    disposition: u64,
    subject: u64,
}

unsafe extern "C" {
    fn td_order_attribution(
        count: u64,
        context: usize,
        compare: usize,
        swap: usize,
        repeated: *mut u64,
        repeated_len: usize,
    ) -> u32;
    fn td_judge_attribution(
        evidence: *const u8,
        evidence_len: usize,
        claims: *const Claim,
        claims_len: usize,
        covered: *const u64,
        covered_len: usize,
        verdicts: *mut Verdict,
        verdicts_len: usize,
        context: usize,
        check: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

fn invalid_answer() -> GenerationTestJoinErrorV1 {
    GenerationTestJoinErrorV1::Contract("test attribution join returned an invalid row".to_owned())
}

/// Cancellation and the first callback failure for one synchronous call.
struct Host<'a> {
    interrupted: &'a dyn Fn() -> bool,
    steps: usize,
    failure: Option<GenerationTestJoinErrorV1>,
}

impl<'a> Host<'a> {
    fn new(interrupted: &'a dyn Fn() -> bool) -> Self {
        Self {
            interrupted,
            steps: 0,
            failure: None,
        }
    }

    /// Answer zero, which Blood refuses, once the call has failed. Unwinding
    /// must not cross Blood frames.
    fn guard(
        &mut self,
        answer: impl FnOnce(&mut Self) -> Result<u32, GenerationTestJoinErrorV1>,
    ) -> u32 {
        if self.failure.is_some() {
            return 0;
        }
        let answered = catch_unwind(AssertUnwindSafe(|| answer(&mut *self))).unwrap_or_else(|_| {
            Err(GenerationTestJoinErrorV1::Contract(
                "test attribution callback panicked".to_owned(),
            ))
        });
        answered.unwrap_or_else(|error| {
            self.failure = Some(error);
            0
        })
    }

    /// Check for interruption at bounded intervals of ordering steps.
    fn step(&mut self) -> Result<(), GenerationTestJoinErrorV1> {
        let due = self.steps.is_multiple_of(CHECK_INTERVAL);
        self.steps = self.steps.wrapping_add(1);
        if due {
            checkpoint(self.interrupted)
        } else {
            Ok(())
        }
    }

    fn finish(
        self,
        operation: &str,
        status: u32,
        trap: i32,
    ) -> Result<(), GenerationTestJoinErrorV1> {
        if let Some(error) = self.failure {
            return Err(error);
        }
        if status != 1 || trap != 0 {
            return Err(GenerationTestJoinErrorV1::Contract(format!(
                "test attribution {operation} refused (status {status}, trap {trap})"
            )));
        }
        Ok(())
    }
}

struct Rows<'a, T> {
    rows: &'a mut [T],
    order: fn(&T, &T) -> Ordering,
    host: Host<'a>,
}

unsafe extern "C" fn compare_rows<T>(context: usize, i: usize, j: usize) -> u32 {
    // SAFETY: Blood serializes callbacks over the context `order_rows` lends.
    let Rows { rows, order, host } = unsafe { &mut *(context as *mut Rows<'_, T>) };
    host.guard(|host| {
        host.step()?;
        let (Some(left), Some(right)) = (rows.get(i), rows.get(j)) else {
            return Err(invalid_answer());
        };
        Ok(match order(left, right) {
            Ordering::Less => 1,
            Ordering::Greater => 2,
            Ordering::Equal => 3,
        })
    })
}

unsafe extern "C" fn swap_rows<T>(context: usize, i: usize, j: usize) -> u32 {
    // SAFETY: as for `compare_rows`, after the comparisons have finished.
    let Rows { rows, host, .. } = unsafe { &mut *(context as *mut Rows<'_, T>) };
    host.guard(|host| {
        host.step()?;
        if i >= rows.len() || j >= rows.len() {
            return Err(invalid_answer());
        }
        rows.swap(i, j);
        Ok(1)
    })
}

/// Sort rows in place and return the earliest arrival whose key repeats. The
/// rows are partly permuted after an error and must be discarded.
fn order_rows<T>(
    rows: &mut [T],
    order: fn(&T, &T) -> Ordering,
    interrupted: &dyn Fn() -> bool,
) -> Result<Option<usize>, GenerationTestJoinErrorV1> {
    const { assert!(size_of::<usize>() == size_of::<u64>()) };
    let count = rows.len();
    if count < 2 {
        return Ok(None);
    }
    let mut repeated = [NONE];
    let mut context = Rows {
        rows,
        order,
        host: Host::new(interrupted),
    };
    // SAFETY: the context and the output word outlive this synchronous call,
    // and the callbacks match the exported signatures.
    let (status, trap) = unsafe {
        let status = td_order_attribution(
            count as u64,
            std::ptr::from_mut(&mut context) as usize,
            compare_rows::<T> as *const () as usize,
            swap_rows::<T> as *const () as usize,
            repeated.as_mut_ptr(),
            repeated.len(),
        );
        (status, blood_last_trap_code())
    };
    context.host.finish("ordering", status, trap)?;
    match repeated {
        [NONE] => Ok(None),
        [row] => usize::try_from(row)
            .ok()
            .filter(|&row| row < count)
            .map(Some)
            .ok_or_else(invalid_answer),
    }
}

unsafe extern "C" fn check_host(context: usize) -> u32 {
    // SAFETY: Blood serializes callbacks over the host `judge` lends.
    let host = unsafe { &mut *(context as *mut Host<'_>) };
    host.guard(|host| checkpoint(host.interrupted).map(|()| 1))
}

/// Judge every claim. `evidence` holds, per occurrence row, 0 when the snapshot
/// lacks its file, 1 when the content differs and 2 when it is current.
fn judge(
    evidence: &[u8],
    claims: &[Claim],
    covered: &[u64],
    interrupted: &dyn Fn() -> bool,
) -> Result<Vec<Verdict>, GenerationTestJoinErrorV1> {
    let unanswered = Verdict {
        disposition: NONE,
        subject: 0,
    };
    let mut verdicts = vec![unanswered; claims.len()];
    let mut host = Host::new(interrupted);
    // SAFETY: the slices and the host outlive this synchronous call, and the
    // rows match Blood's repr(C) layouts.
    let (status, trap) = unsafe {
        let status = td_judge_attribution(
            evidence.as_ptr(),
            evidence.len(),
            claims.as_ptr(),
            claims.len(),
            covered.as_ptr(),
            covered.len(),
            verdicts.as_mut_ptr(),
            verdicts.len(),
            std::ptr::from_mut(&mut host) as usize,
            check_host as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    host.finish("judgement", status, trap)?;
    Ok(verdicts)
}

fn canonical_attributions<T: Borrow<GenerationTestAttributionV1>>(
    mut canonical: Vec<T>,
    interrupted: &dyn Fn() -> bool,
) -> Result<Vec<T>, GenerationTestJoinErrorV1> {
    for attribution in &canonical {
        validate_attribution(attribution.borrow())?;
    }
    order_rows(
        &mut canonical,
        |a, b| canonical_key(a.borrow()).cmp(&canonical_key(b.borrow())),
        interrupted,
    )?;
    Ok(canonical)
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

/// Validate and order the occurrence evidence. The first defect in arrival
/// order wins, so a repeat ahead of an invalid row is the one reported.
fn canonical_occurrences<'a>(
    occurrences: &'a [TestAttributionOccurrenceV1],
    interrupted: &dyn Fn() -> bool,
) -> Result<Vec<&'a TestAttributionOccurrenceV1>, GenerationTestJoinErrorV1> {
    let mut canonical = Vec::with_capacity(occurrences.len());
    let mut invalid = Ok(());
    for occurrence in occurrences {
        invalid = validate_occurrence(occurrence);
        if invalid.is_err() {
            break;
        }
        canonical.push(occurrence);
    }
    let repeated = order_rows(
        &mut canonical,
        |left, right| left.occurrence_id.cmp(&right.occurrence_id),
        interrupted,
    )?;
    if let Some(row) = repeated {
        return Err(GenerationTestJoinErrorV1::DuplicateOccurrence(
            occurrences[row].occurrence_id.clone(),
        ));
    }
    invalid.map(|()| canonical)
}

fn validate_occurrence(
    occurrence: &TestAttributionOccurrenceV1,
) -> Result<(), GenerationTestJoinErrorV1> {
    occurrence
        .occurrence_id
        .validate()
        .and_then(|()| occurrence.file_occurrence_id.validate())
        .and_then(|()| occurrence.content_digest.validate())
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))
}

fn validate_attribution(
    attribution: &GenerationTestAttributionV1,
) -> Result<(), GenerationTestJoinErrorV1> {
    attribution
        .generation_id
        .validate()
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
    if let Some(source_revision) = &attribution.source_revision {
        source_revision
            .validate()
            .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
    }
    attribution
        .test_occurrence
        .validate()
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
    attribution
        .attribution_revision
        .validate()
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
    for occurrence in &attribution.covered_occurrences {
        occurrence
            .validate()
            .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
    }
    if attribution
        .covered_occurrences
        .windows(2)
        .any(|pair| pair[0] >= pair[1])
    {
        return Err(GenerationTestJoinErrorV1::Contract(
            "covered occurrence identities must be sorted and unique".to_owned(),
        ));
    }
    Ok(())
}

fn validate_generation_snapshot(
    generation: &CodeGenerationManifestV1,
    snapshot: &ValidatedCodeSnapshotV1,
) -> Result<(), GenerationTestJoinErrorV1> {
    snapshot
        .snapshot
        .validate()
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
    if generation.snapshot_digest != snapshot.intake_digest {
        return Err(GenerationTestJoinErrorV1::StaleGenerationWatermark);
    }
    generation
        .validate()
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
    let seal = expected_seal_digest(generation)
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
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
    watermark
        .generation_id
        .validate()
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
    watermark
        .snapshot_digest
        .validate()
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
    watermark
        .content_identity
        .validate()
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
    watermark
        .attribution_revision
        .validate()
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
    watermark
        .evidence_digest
        .validate()
        .map_err(|error| GenerationTestJoinErrorV1::Contract(error.to_string()))?;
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

    #[test]
    fn row_ordering_reports_the_earliest_repeat_and_stops_when_interrupted() {
        let never = || false;
        let mut rows = [30, 10, 20, 10, 30];
        assert_eq!(order_rows(&mut rows, i32::cmp, &never), Ok(Some(3)));
        assert_eq!(rows, [10, 10, 20, 30, 30]);
        let mut unique = [2, 1];
        assert_eq!(order_rows(&mut unique, i32::cmp, &never), Ok(None));
        assert_eq!(unique, [1, 2]);

        let checks = Cell::new(0);
        let interrupted = || {
            checks.set(checks.get() + 1);
            checks.get() > 1
        };
        let mut long = (0..4096).rev().collect::<Vec<i32>>();
        assert_eq!(
            order_rows(&mut long, i32::cmp, &interrupted),
            Err(GenerationTestJoinErrorV1::Interrupted)
        );
        assert_eq!(checks.get(), 2, "an interrupted order asks no further");
    }

    #[test]
    fn covered_binding_shares_handles_and_stops_within_one_batch_of_cancellation() {
        let file = FileOccurrenceId::new("file.source").unwrap();
        let content = ContentDigest::new(format!("sha256:{}", "a".repeat(64))).unwrap();
        let occurrences = (0..CHECK_INTERVAL * 4)
            .map(|index| {
                let id = format!("symbol.{index:05}");
                Arc::new(TestAttributionOccurrenceV1 {
                    occurrence_id: SymbolOccurrenceId::new(id).unwrap(),
                    file_occurrence_id: file.clone(),
                    content_digest: content.clone(),
                })
            })
            .collect::<Vec<_>>();
        let ids = occurrences
            .iter()
            .map(|occurrence| occurrence.occurrence_id.clone())
            .collect::<Vec<_>>();
        // The last identity has no evidence.
        let shared = &occurrences[..ids.len() - 1];
        let rows = shared
            .iter()
            .enumerate()
            .map(|(row, occurrence)| (&occurrence.occurrence_id, row))
            .collect::<HashMap<_, _>>();

        let mut covered = Vec::new();
        let handles = bind_covered(&ids, &rows, shared, &mut covered, &|| false).unwrap();
        assert_eq!(handles.len(), shared.len());
        assert!(
            handles
                .iter()
                .zip(shared)
                .all(|(handle, resident)| Arc::ptr_eq(handle, resident))
        );
        assert_eq!(covered.len(), ids.len());
        assert_eq!(covered[shared.len() - 1], shared.len() as u64 - 1);
        assert_eq!(covered[shared.len()], NONE);

        // Cancellation arrives while the second batch is being bound.
        let checks = Cell::new(0);
        let interrupted = || {
            checks.set(checks.get() + 1);
            checks.get() > 2
        };
        covered.clear();
        assert_eq!(
            bind_covered(&ids, &rows, shared, &mut covered, &interrupted),
            Err(GenerationTestJoinErrorV1::Interrupted)
        );
        assert_eq!(covered.len(), CHECK_INTERVAL * 2);
        let held = |count| shared.iter().all(|row| Arc::strong_count(row) == count);
        assert!(held(2), "a cancelled bind releases its partial handles");
        drop(handles);
        assert!(held(1));
    }

    #[test]
    fn a_panicking_comparison_is_a_typed_failure() {
        let previous_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let result = order_rows(&mut [1, 2], |_, _| panic!("comparison"), &|| false);
        std::panic::set_hook(previous_hook);
        assert!(matches!(
            result,
            Err(GenerationTestJoinErrorV1::Contract(_))
        ));
    }
}
