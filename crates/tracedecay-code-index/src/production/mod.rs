//! Production composition for immutable code-index generation publication.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex, OnceLock, Weak},
};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::num::NonZeroU64;
use thiserror::Error;
use tracedecay_code_extraction::ExtractedSchemaEvidenceV1;
use tracedecay_code_extraction::incremental::{ParseDocumentIdentity, ParseError};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, ChangedCodeChunkSetV1, CodeGenerationManifestV1,
    CodeGenerationSourceCommitmentsV1, CodeIndexCapabilityManifestV1, CodeSnapshotFileV1,
    CodeSnapshotV1, ComponentVersion, ContentDigest, CoverageSummaryV1, ExtractorRevision,
    FileOccurrenceId, GenerationTestAttributionV1, ManifestDigest, ProjectId,
    ProjectionBatchRequestV1, ProjectionKeyV1, ProjectionReplayReasonV1, ProviderEvaluationStateV1,
    RefId, RelationEdgeKindV1, RepositoryId, SnapshotFileDispositionV1, SymbolOccurrenceId,
    TestAttributionEvidenceClassV1, UtcMicros, ValidatedCodeFileV1, WorktreeId, canonical_sha256,
};
use tracedecay_process_resources::resident_memory::{
    ProcessSharedMemoryReservationV1, ResidentMemoryAdmissionFailureV1,
    ResidentMemoryComponentIdV1, ResidentMemoryOperationV1,
};

use super::{
    capabilities::{
        BaseCapabilityEmitter, CapabilityEmissionErrorV1, expected_seal_digest,
        generation_language_revisions_match,
    },
    chunks::{
        ChunkingFailureV1, CodeFileIndexArtifactsV1, CodeIndexEdgeAbstentionV1,
        CodeIndexImportEvidenceV1, CodeIndexUnresolvedReferenceV1, DeterministicCodeChunker,
        ExactExtractionAuthorityV1, content_digest,
    },
    extract::{ExtractionCancellation, TreeSitterExtractor, rebind_extraction_batch},
    generations::{GenerationPlanner, GenerationPlanningErrorV1},
    incremental::{ChunkIncrementErrorV1, GenerationChunkManifestV1},
    intake::{
        AdmittedSnapshotV1, BoundCodeFileAuthorityV1, BoundCodeFileV1, CodeIndexIntake,
        SnapshotCodeIntake,
    },
    languages::{LanguageRegistry, StaticLanguageRegistry},
    lineage::{GenerationSymbolIndexV1, LineageResolutionErrorV1, SymbolLineageResolver},
    projection::{
        ProjectionPublicationErrorV1, ProjectionPublicationHandoffV1, expected_request_digest,
        project_for_publication,
    },
    provider::{
        GenerationProviderCoverageV1, GenerationProviderReadV1,
        GenerationTestAttributionJoinReadPort,
    },
    retained_parse::{RetainedParsePoolStats, SharedRetainedParsePool},
    test_attribution::{
        GenerationTestJoinErrorV1, GenerationTestJoinV1, TestAttributionJoinInputCoverageV1,
        TestAttributionOccurrenceV1,
    },
};

mod go_satisfaction;
mod helpers;
mod module_resolution;
mod records;
mod resolution_view;
mod typescript_receivers;
mod typescript_resolution;
pub use helpers::generation_language_revisions_are_current;
use helpers::*;
pub(crate) use records::Records;
mod ignored_sources;
use ignored_sources::IgnoredSourceRosterV1;
pub use ignored_sources::{
    CodeIndexBuildRequestV1, CodeIndexIgnoredSourceAdmissionV1, CodeIndexRepositoryParseIdentityV1,
};
mod import_evidence;
use import_evidence::{derive_import_evidence, validate_import_evidence};
mod parser_artifacts;
use crate::chunks::CodeSearchEligibilityV1;
use crate::extract::{DeclarationNames, ExtractionBatchV1, ExtractionFailureV1};
use crate::intake::{IntakeRejectionV1, ValidatedCodeSnapshotV1};
use crate::lineage::SymbolLineageCandidateV1;
use parser_artifacts::parse_for_indexing;
mod generation_attribution;
pub use generation_attribution::PublishedGenerationTestAttributionAuthorityV1;
mod generation_statistics;
pub use generation_statistics::CodeIndexGenerationStatisticsV1;
pub(crate) mod resident_bytes;
mod resolution_outputs;

/// Immutable configuration retained by one production index owner.
#[derive(Clone, Debug)]
pub struct CodeIndexProductionConfigV1 {
    pub include_submodules: bool,
    pub project_id: ProjectId,
    pub repository: RepositoryId,
    pub chunker_revision: tracedecay_domain::ChunkerRevision,
    /// When set, intake rejects source snapshots older than this bound.
    pub max_snapshot_age_micros: Option<i64>,
}

impl CodeIndexProductionConfigV1 {
    fn validate(&self) -> Result<(), CodeIndexProductionOpenErrorV1> {
        if self.project_id.validate().is_err()
            || self.repository.validate().is_err()
            || self.chunker_revision.validate().is_err()
        {
            return Err(CodeIndexProductionOpenErrorV1::InvalidConfiguration);
        }
        if self.max_snapshot_age_micros.is_some_and(|age| age < 0) {
            return Err(CodeIndexProductionOpenErrorV1::InvalidSnapshotAge);
        }
        Ok(())
    }
}

/// One owner input that prevents a sealed generation from being reused.
///
/// These reason codes are stable status vocabulary. They deliberately identify
/// the incompatible authority rather than embedding current or prior values,
/// which may include private project configuration.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum CodeIndexGenerationIncompatibilityV1 {
    Project,
    LanguageRevisions,
    SubmodulePolicy,
    ChunkerRevision,
}

impl CodeIndexGenerationIncompatibilityV1 {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::LanguageRevisions => "language_revisions",
            Self::SubmodulePolicy => "submodule_policy",
            Self::ChunkerRevision => "chunker_revision",
        }
    }
}

/// Compatibility witness between one immutable generation and one production
/// owner configuration.
///
/// Every incompatibility retires the generation from incremental reuse. A
/// chunker-only mismatch may keep serving while its replacement builds because
/// its already-sealed bytes belong to the same project. Every other
/// mismatch is a fail-closed serving
/// refusal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeIndexGenerationCompatibilityV1 {
    incompatibilities: BTreeSet<CodeIndexGenerationIncompatibilityV1>,
}

impl CodeIndexGenerationCompatibilityV1 {
    pub fn incompatibilities(&self) -> &BTreeSet<CodeIndexGenerationIncompatibilityV1> {
        &self.incompatibilities
    }

    fn observe_submodule_policy(
        &mut self,
        identity: &CodeIndexRepositoryParseIdentityV1,
        config: &CodeIndexProductionConfigV1,
    ) {
        if identity.include_submodules != config.include_submodules {
            self.incompatibilities
                .insert(CodeIndexGenerationIncompatibilityV1::SubmodulePolicy);
        }
    }

    fn for_metadata(
        manifest: &CodeGenerationManifestV1,
        snapshot: &CodeSnapshotV1,
        config: &CodeIndexProductionConfigV1,
    ) -> Self {
        let mut incompatibilities = BTreeSet::new();
        if manifest.project_id != config.project_id {
            incompatibilities.insert(CodeIndexGenerationIncompatibilityV1::Project);
        }
        if !generation_language_revisions_are_current(manifest, snapshot) {
            incompatibilities.insert(CodeIndexGenerationIncompatibilityV1::LanguageRevisions);
        }
        if manifest.chunker_revision != config.chunker_revision {
            incompatibilities.insert(CodeIndexGenerationIncompatibilityV1::ChunkerRevision);
        }
        Self { incompatibilities }
    }

    pub fn is_reusable(&self) -> bool {
        self.incompatibilities.is_empty()
    }
}

/// One captured byte payload paired with immutable snapshot metadata.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeIndexCapturedFileV1 {
    pub file_occurrence_id: FileOccurrenceId,
    /// Canonical source allocation retained by the snapshot while
    /// production reads it. Domain intake materializes only bounded per-file
    /// `Vec` inputs where its serializable contract requires ownership.
    pub source_bytes: Arc<[u8]>,
}

/// Successful pre-seal capture, parse, or resolution work before a generation seals.
/// These observations never represent durable text or native graph commits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeIndexPresealWorkPhaseV1 {
    Capture,
    ParseEvidence,
    Resolution,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CodeIndexPresealWorkV1 {
    pub phase: CodeIndexPresealWorkPhaseV1,
    pub completed_items: u64,
    /// None when a Git tree visitor has no authenticated source count yet.
    pub total_items: Option<u64>,
}

/// Synchronous checkpoints exposed by one request.
pub trait CodeIndexExecutionControlV1: Sync {
    fn is_cancelled(&self) -> bool;
    fn is_deadline_exceeded(&self) -> bool;

    /// Reports progress to a caller that tracks it. The default ignores it.
    fn observed_preseal_work(&self, _work: CodeIndexPresealWorkV1) {}

    /// Construction has left capture, parsing and resolution for publication.
    /// This ends pre-seal activity without inventing a completed work unit.
    fn finish_preseal_observation(&self) {}
}

/// For synchronous callers without a cancellation source or deadline.
pub struct UninterruptibleCodeIndexControlV1;

impl CodeIndexExecutionControlV1 for UninterruptibleCodeIndexControlV1 {
    fn is_cancelled(&self) -> bool {
        false
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

/// The terminal reason an index run abstained before publication.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeIndexInterruptionV1 {
    Cancelled,
    DeadlineExceeded,
}

struct ExtractionControlBridge<'a> {
    control: &'a dyn CodeIndexExecutionControlV1,
}

impl ExtractionCancellation for ExtractionControlBridge<'_> {
    fn is_cancelled(&self) -> bool {
        self.control.is_cancelled() || self.control.is_deadline_exceeded()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(deny_unknown_fields)]
pub struct CodeIndexGenerationScopeV1 {
    pub repository: RepositoryId,
    pub reference: Option<RefId>,
    pub worktree: Option<WorktreeId>,
}

impl CodeIndexGenerationScopeV1 {
    pub fn for_snapshot(snapshot: &CodeSnapshotV1) -> Self {
        Self {
            repository: snapshot.repository.clone(),
            reference: snapshot.reference.clone(),
            worktree: snapshot.worktree.clone(),
        }
    }
}
#[derive(Debug)]
struct ConstructionMemoryV1 {
    operation: ResidentMemoryOperationV1,
    component: ResidentMemoryComponentIdV1,
    charge: Option<ProcessSharedMemoryReservationV1>,
    charged_bytes: u64,
}

impl ConstructionMemoryV1 {
    fn new(operation: ResidentMemoryOperationV1) -> Result<Self, CodeIndexProductionErrorV1> {
        let component = ResidentMemoryComponentIdV1::new("code_index.construction.v1")
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        Ok(Self {
            operation,
            component,
            charge: None,
            charged_bytes: 0,
        })
    }

    /// Source and destination arrays coexist during the move. Nested values
    /// are transferred once, so only the source array itself is temporary.
    fn seal_rows<T>(
        &mut self,
        retained: &mut usize,
        rows: Vec<T>,
        heap: impl Fn(&T) -> usize,
    ) -> Result<Arc<Records<T>>, CodeIndexProductionErrorV1> {
        let total = retained
            .saturating_add(resident_bytes::record_storage::<T>(rows.len()))
            .saturating_add(resident_bytes::vec_bytes(&rows, 0, heap));
        let source = rows.capacity().saturating_mul(size_of::<T>());
        self.resize(total.saturating_add(source) as u64)?;
        let table = Records::seal(rows.len(), rows.into_iter(), |_| {})?;
        self.resize(total as u64)?;
        *retained = total;
        Ok(table)
    }

    fn resize(&mut self, bytes: u64) -> Result<(), CodeIndexProductionErrorV1> {
        if bytes > self.charged_bytes {
            let additional = NonZeroU64::new(bytes - self.charged_bytes).ok_or_else(|| {
                CodeIndexProductionErrorV1::Contract("construction charge overflowed".to_owned())
            })?;
            let retained_bytes = self.charged_bytes;
            let refused = |error: ResidentMemoryAdmissionFailureV1| {
                tracing::trace!(prior_charged_bytes = retained_bytes, attempted_bytes = bytes,
                    additional_bytes = additional.get(), %error,
                    "construction admission refused");
                CodeIndexProductionErrorV1::ResidentMemoryRefused(error.to_string())
            };
            match self.charge.as_mut() {
                Some(charge) => charge.try_grow(additional).map_err(refused)?,
                None => {
                    self.charge = Some(
                        self.operation
                            .reserve_process_shared(self.component, additional)
                            .map_err(refused)?,
                    )
                }
            }
        } else if bytes == 0 {
            drop(self.charge.take());
        } else if let Some(charge) = self.charge.as_mut() {
            charge
                .shrink_to(bytes)
                .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        } else {
            return Err(CodeIndexProductionErrorV1::Contract(
                "construction charge ownership is inconsistent".to_owned(),
            ));
        }
        self.charged_bytes = bytes;
        Ok(())
    }
}

/// A canonical hash keeps its per-thread scratch until explicitly released.
/// Pair its real lifetime with the construction reservation on every exit.
struct ConstructionCanonicalScratchV1;

fn canonical_scratch_workspace_bytes() -> usize {
    // Canonical SHA's sink and the eight-slot object-buffer pool coexist
    // with the separately measured DTO ObjectWriter allocations.
    64_usize
        .saturating_mul(1024)
        .saturating_add(8_usize.saturating_mul(std::mem::size_of::<(
            String,
            Vec<(std::borrow::Cow<'static, str>, std::ops::Range<usize>)>,
        )>()))
}

impl Drop for ConstructionCanonicalScratchV1 {
    fn drop(&mut self) {
        tracedecay_domain::research::release_thread_canonical_scratch();
    }
}

impl ConstructionMemoryV1 {
    fn canonical<T>(
        &mut self,
        base: usize,
        objects: usize,
        work: impl FnOnce() -> Result<T, CodeIndexProductionErrorV1>,
    ) -> Result<T, CodeIndexProductionErrorV1> {
        tracedecay_domain::research::release_thread_canonical_scratch();
        self.resize(
            base.saturating_add(objects)
                .saturating_add(canonical_scratch_workspace_bytes()) as u64,
        )?;
        let _scratch = ConstructionCanonicalScratchV1;
        work()
    }
}

fn changed_set_hash_workspace(
    changes: &ChangedCodeChunkSetV1,
) -> Result<usize, CodeIndexProductionErrorV1> {
    let row = changes
        .added_or_changed
        .iter()
        .chain(&changes.deleted)
        .try_fold(0_usize, |largest, row| {
            encoded_json_rows_length(row).map(|bytes| largest.max(bytes))
        })?;
    // The changed-set and both digest DTOs stream their checked, ordered
    // fields. Only one changed-row object is buffered at a time.
    let domains = encoded_json_rows_length(&(
        "tracedecay.changed-code-chunk-set.v1",
        "tracedecay.code-source-parent-delta.v1",
        &changes.from_generation,
    ))?;
    Ok(canonical_object_workspace_bytes(domains, 8)
        .saturating_add(canonical_object_workspace_bytes(row, 3))
        .saturating_add(resident_bytes::btree_bytes(
            changes
                .added_or_changed
                .len()
                .saturating_add(changes.deleted.len()),
            std::mem::size_of::<&tracedecay_domain::CodeSearchChunkId>(),
        )))
}

fn manifest_hash_workspace(
    manifest: &CodeGenerationManifestV1,
) -> Result<usize, CodeIndexProductionErrorV1> {
    Ok(
        canonical_object_workspace_bytes(encoded_json_rows_length(manifest)?, 16).saturating_add(
            canonical_object_workspace_bytes(
                encoded_json_rows_length(&manifest.source_commitments)?,
                3,
            ),
        ),
    )
}

fn emit_capability(
    memory: &mut ConstructionMemoryV1,
    base: usize,
    intake: &SnapshotCodeIntake<StaticLanguageRegistry>,
    manifest: &CodeGenerationManifestV1,
    coverage: CoverageSummaryV1,
) -> Result<CodeIndexCapabilityManifestV1, CodeIndexProductionErrorV1> {
    // Intake already owns the exact snapshot-scoped registry. Rebuilding the
    // complete compiled registry here would allocate unrelated descriptors.
    let handles = manifest
        .grammar_revisions
        .len()
        .saturating_mul(std::mem::size_of::<&tracedecay_domain::LanguageDescriptorV1>());
    memory.resize(base.saturating_add(handles) as u64)?;
    let descriptors = intake.registry().descriptors();
    let workspace = resident_bytes::capability_construction_workspace(&descriptors, manifest);
    let length = encoded_json_rows_length(&(
        manifest,
        &descriptors,
        crate::capabilities::BASE_EXACT_TERM_KINDS,
        crate::capabilities::BASE_EDGE_AUTHORITY_CLASSES,
        tracedecay_domain::CodeSearchChunkGrainV1::ORDER,
    ))?;
    let descriptor_json = descriptors
        .iter()
        .try_fold(0_usize, |largest, descriptor| {
            encoded_json_rows_length(descriptor).map(|bytes| largest.max(bytes))
        })?;
    let hash_workspace = canonical_object_workspace_bytes(length, 13)
        .saturating_add(canonical_object_workspace_bytes(descriptor_json, 12))
        .saturating_add(canonical_object_workspace_bytes(
            encoded_json_rows_length(&coverage)?,
            8,
        ));
    memory.canonical(
        base.saturating_add(handles).saturating_add(workspace),
        hash_workspace,
        || {
            let registry = StaticLanguageRegistry::try_from_descriptors(
                descriptors
                    .iter()
                    .map(|descriptor| (**descriptor).clone())
                    .collect(),
            )
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
            BaseCapabilityEmitter::new(registry, coverage)
                .emit(manifest)
                .map_err(CodeIndexProductionErrorV1::Capability)
        },
    )
}

struct EncodedRowsLengthV1(usize);

impl std::io::Write for EncodedRowsLengthV1 {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 = self
            .0
            .checked_add(bytes.len())
            .ok_or_else(|| std::io::Error::other("sealed row length overflowed"))?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Count the existing serde representation without allocating a JSON buffer.
pub(super) fn encoded_json_rows_length<T: Serialize + ?Sized>(
    value: &T,
) -> Result<usize, CodeIndexProductionErrorV1> {
    let mut length = EncodedRowsLengthV1(0);
    serde_json::to_writer(&mut length, value).map_err(|error| {
        CodeIndexProductionErrorV1::Contract(format!("sealed row length counting failed: {error}"))
    })?;
    Ok(length.0)
}

/// Workspace of one canonical `ObjectWriter`, beyond its caller's sink.
/// Its String starts at `fields * 32`; geometric growth can hold the old
/// allocation beside a new allocation of at most twice the required length.
/// Entries are `(Cow<str>, Range<usize>)`; reserve/growth and stable key sorting
/// can additionally overlap their old/new vector and half-length sort scratch.
/// Callers sum the simultaneously buffered known DTO objects, not all rows.
pub(super) fn canonical_object_workspace_bytes(json_bytes: usize, fields: usize) -> usize {
    let values = json_bytes.max(fields.saturating_mul(32)).max(8);
    let entries = fields.max(4);
    values
        .saturating_add(values.saturating_mul(2))
        .saturating_add(
            entries
                .saturating_mul(3)
                .saturating_add(entries.div_ceil(2))
                .saturating_mul(std::mem::size_of::<(
                    std::borrow::Cow<'static, str>,
                    std::ops::Range<usize>,
                )>()),
        )
}
pub(super) fn checkpoint(
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), CodeIndexProductionErrorV1> {
    if control.is_cancelled() {
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::Cancelled,
        ))
    } else if control.is_deadline_exceeded() {
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::DeadlineExceeded,
        ))
    } else {
        Ok(())
    }
}
/// One file's declarations, from [`CodeIndexProductionOwnerV1::outline`].
#[derive(Clone, Debug)]
pub struct CodeIndexFileOutlineV1 {
    pub path: String,
    pub symbols: Vec<(
        Arc<crate::lineage::LineageSymbolRecordV1>,
        tracedecay_domain::SourceSpan,
    )>,
    /// `(annotation, declaration)` pairs within the file.
    pub annotated: Vec<(SymbolOccurrenceId, SymbolOccurrenceId)>,
    pub parse_outcome: crate::extract::ParseOutcomeV1,
}

#[derive(Clone, Debug)]
struct FileGenerationArtifactsV1 {
    authority: BoundCodeFileAuthorityV1,
    extraction: ExtractionBatchV1,
    artifacts: CodeFileIndexArtifactsV1,
    exact_authority: ExactExtractionAuthorityV1,
}

impl AsRef<FileGenerationArtifactsV1> for FileGenerationArtifactsV1 {
    fn as_ref(&self) -> &FileGenerationArtifactsV1 {
        self
    }
}

const PHYSICAL_CODE_ARTIFACT_REUSE_DIGEST_DOMAIN: &str =
    "tracedecay.physical-code-artifact-reuse.v1";
const MAX_PHYSICAL_CODE_ARTIFACTS: usize = 1_024;
/// What all tests of one generation may reach together. Every reached occurrence is copied, hashed
/// and retained once per test, which costs about 450 bytes at the peak. Roots times symbols does not
/// predict that cost: 4,000 tests of one function reach 8,001 occurrences, and 1,000 tests that
/// each call the next reach 500,501. The largest of 107 samples from three repositories reached 12,801.
const MAX_RETAINED_TEST_OCCURRENCES: usize = 128 * 1024;

/// Return discovery hints in source order without resolving or publishing a graph.
pub fn discover_declarations(
    files: &[(&str, &str)],
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<Vec<Option<DeclarationNames>>, CodeIndexProductionErrorV1> {
    let extractor = TreeSitterExtractor::new();
    collect_bounded_ordered(files, |(path, source)| {
        checkpoint(control)?;
        Ok(extractor.declaration_names(path, source))
    })
}

/// Fan `operation` across every file at once on the reserved-width indexing
/// pool (see [`crate::parallelism`]), preserving input order in the output.
///
/// There is no batch barrier: a batched fan-out re-synchronized every
/// `workers` files, so one slow file stalled a whole batch and the pipeline
/// never reached machine width. Files are independent, so the whole slice is
/// one parallel map.
///
/// Failure semantics are the sequential ones: the returned error is always
/// the lowest-index failure, independent of completion order. Unlike the
/// batched form this does not abandon later files after a failure, the
/// tradeoff for having no barrier. Cancellation still short-circuits, because
/// every per-file closure checkpoints the execution control first and
/// returns immediately once the reconcile is cancelled.
///
/// Per-unit work parses arbitrary user source, so a panic in one unit is
/// contained here and converted into that unit's typed
/// [`crate::parallelism::CodeIndexParallelismErrorV1::WorkerPanic`]. Letting
/// it unwind out of the pool would abort the whole fan-out, so one malformed
/// file would take down every other file's work in the same generation.
fn collect_bounded_ordered<T, R, E, F>(items: &[T], operation: F) -> Result<Vec<R>, E>
where
    T: Sync,
    R: Send,
    E: From<crate::parallelism::CodeIndexParallelismErrorV1> + Send,
    F: Fn(&T) -> Result<R, E> + Sync,
{
    // Always enter the indexing pool, even when the width is 1. File-level
    // leaves are the pool actors. Chunk sweeps stay on the calling leaf so
    // they do not become a second admission class.
    crate::parallelism::install(|| {
        let run = |(index, item): (usize, &T)| -> Result<R, E> {
            crate::parallelism::with_background_cpu_permit(|| {
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| operation(item)))
                    .unwrap_or_else(|payload| {
                        Err(E::from(
                            crate::parallelism::CodeIndexParallelismErrorV1::from_panic_payload(
                                index, &*payload,
                            ),
                        ))
                    })
            })
        };
        if items.len() < 2 || crate::parallelism::indexing_workers() < 2 {
            return items.iter().enumerate().map(&run).collect();
        }
        // Collecting every unit's result before short-circuiting keeps the
        // reported failure the lowest-index one, panic or not.
        let results: Vec<Result<R, E>> = items
            .par_iter()
            .enumerate()
            .map(&run)
            .collect::<Vec<Result<R, E>>>();
        results.into_iter().collect()
    })
    .map_err(E::from)?
}

/// Attach the captured source identity to a contained per-file panic. The
/// parallel collector's index is local to its current window, so it cannot
/// identify the failing input once that window has been dropped.
fn collect_source_files_bounded_ordered<T, R, F>(
    items: &[T],
    source: impl Fn(&T) -> (&str, &ContentDigest) + Sync,
    operation: F,
) -> Result<Vec<R>, CodeIndexProductionErrorV1>
where
    T: Sync,
    R: Send,
    F: Fn(&T) -> Result<R, CodeIndexProductionErrorV1> + Sync,
{
    let identify = |item: &T, error: CodeIndexProductionErrorV1| match error {
        error @ (CodeIndexProductionErrorV1::Parallelism(
            crate::parallelism::CodeIndexParallelismErrorV1::WorkerPanic { .. },
        )
        | CodeIndexProductionErrorV1::Chunk(ChunkingFailureV1::WorkerPanic { .. })) => {
            let (logical_path, content_digest) = source(item);
            CodeIndexProductionErrorV1::SourceFilePanicked {
                logical_path: logical_path.to_owned(),
                content_digest: content_digest.clone(),
                source: Box::new(error),
            }
        }
        error => error,
    };
    // A chunk sweep can already have contained the panic. Attribute that
    // typed failure while its owning file is still in scope; its chunk index
    // must never be interpreted as an index into the file window.
    collect_bounded_ordered(items, |item| {
        operation(item).map_err(|error| identify(item, error))
    })
    .map_err(|error| match &error {
        CodeIndexProductionErrorV1::Parallelism(
            crate::parallelism::CodeIndexParallelismErrorV1::WorkerPanic { index, .. },
        ) => match items.get(*index) {
            Some(item) => identify(item, error),
            None => CodeIndexProductionErrorV1::Contract(format!(
                "panicking source worker index {index} is outside its input window"
            )),
        },
        _ => error,
    })
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PhysicalCodeArtifactPoolStatsV1 {
    pub inserted: u64,
    pub reused: u64,
    /// Artifact allocations still owned by a published or staged generation.
    /// The physical pool indexes these allocations weakly and never extends
    /// their lifetime.
    pub resident: u64,
}

#[derive(Default)]
struct PhysicalCodeArtifactPoolStateV1 {
    artifacts: BTreeMap<ManifestDigest, Weak<FileGenerationArtifactsV1>>,
    insertion_order: VecDeque<ManifestDigest>,
    inserted: u64,
    reused: u64,
}

/// Registry-scoped physical parse/chunk artifact pool. The key binds every
/// input that can change extraction or chunking; generation-local artifacts
/// are rematerialized before they leave the pool.
#[derive(Clone, Default)]
pub struct SharedPhysicalCodeArtifactPoolV1 {
    state: Arc<Mutex<PhysicalCodeArtifactPoolStateV1>>,
}

fn upgrade_weak_under_lock<S, T>(
    state: &Mutex<S>,
    select: impl FnOnce(&S) -> Option<Weak<T>>,
) -> Option<Arc<T>> {
    let state = state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    select(&state).and_then(|value| value.upgrade())
}

impl SharedPhysicalCodeArtifactPoolV1 {
    fn reuse(
        &self,
        key: &ManifestDigest,
        file: &BoundCodeFileV1,
        extractor_revision: &ExtractorRevision,
    ) -> Option<Arc<FileGenerationArtifactsV1>> {
        crate::observe::measure_hot_loop!("code_index.artifact_pool.reuse", {
            let artifact =
                upgrade_weak_under_lock(&self.state, |state| state.artifacts.get(key).cloned())?;
            let rebound = Arc::new(
                artifact
                    .rematerialize_for_file(file, extractor_revision)
                    .ok()?,
            );
            {
                let mut state = self
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                state.reused = state.reused.saturating_add(1);
            }
            Some(rebound)
        })
    }

    /// Record one generation-owned artifact under its physical reuse key.
    /// The pool retains only a weak index entry, so indexing a cold generation
    /// never deep-clones or pins the parsed/chunked payload.
    fn insert(&self, key: ManifestDigest, artifact: &Arc<FileGenerationArtifactsV1>) {
        crate::observe::measure_hot_loop!("code_index.artifact_pool.insert", {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(retained) = state.artifacts.get_mut(&key) {
                *retained = Arc::downgrade(artifact);
                return;
            }
            while state.artifacts.len() >= MAX_PHYSICAL_CODE_ARTIFACTS {
                let Some(evicted) = state.insertion_order.pop_front() else {
                    break;
                };
                state.artifacts.remove(&evicted);
            }
            state.insertion_order.push_back(key.clone());
            state.artifacts.insert(key, Arc::downgrade(artifact));
            state.inserted = state.inserted.saturating_add(1);
        })
    }

    /// Drop the index entries whose artifact no generation owns any more. A
    /// `Weak` keeps its allocation, so a dead entry still pins the artifact's
    /// header, and it can never be reused.
    pub fn release_dead_entries(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state
            .artifacts
            .retain(|_, artifact| artifact.strong_count() > 0);
        let PhysicalCodeArtifactPoolStateV1 {
            artifacts,
            insertion_order,
            ..
        } = &mut *state;
        insertion_order.retain(|key| artifacts.contains_key(key));
    }

    pub fn stats(&self) -> PhysicalCodeArtifactPoolStatsV1 {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        PhysicalCodeArtifactPoolStatsV1 {
            inserted: state.inserted,
            reused: state.reused,
            resident: u64::try_from(
                state
                    .artifacts
                    .values()
                    .filter(|artifact| artifact.strong_count() > 0)
                    .count(),
            )
            .unwrap_or(u64::MAX),
        }
    }
}

impl FileGenerationArtifactsV1 {
    fn rematerialize_for_file(
        &self,
        file: &BoundCodeFileV1,
        extractor_revision: &ExtractorRevision,
    ) -> Result<Self, ChunkingFailureV1> {
        crate::observe::measure_hot_loop!("code_index.artifact_pool.rematerialize", {
            let target = file.validated_file();
            if &self.extraction.extractor_revision != extractor_revision {
                return Err(ChunkingFailureV1::GenerationMismatch);
            }
            let artifacts = self.artifacts.rematerialize_for_generation(
                target.generation_id.clone(),
                target.file.file_occurrence_id.clone(),
            )?;
            let exact_authority = self
                .exact_authority
                .rematerialize_for_generation(&self.artifacts.chunks, &artifacts.chunks)?;
            let extraction = rebind_extraction_batch(&self.authority, &self.extraction, file)
                .map_err(|_| ChunkingFailureV1::GenerationMismatch)?;
            Ok(Self {
                authority: file.authority().clone(),
                extraction,
                artifacts,
                exact_authority,
            })
        })
    }
}

/// The complete, immutable output of one production index generation.
///
/// All fields are private so callers can inspect evidence but cannot assemble
/// a generation that bypasses intake, parser-backed exact admission, receipt
/// verification, or atomic publication.
#[derive(Clone, Debug)]
pub struct CodeIndexPublishedGenerationV1 {
    manifest: CodeGenerationManifestV1,
    snapshot: CodeSnapshotV1,
    repository_parse_identity: CodeIndexRepositoryParseIdentityV1,
    ignored_source_roster: IgnoredSourceRosterV1,
    files: Arc<Records<Arc<FileGenerationArtifactsV1>>>,
    chunks: GenerationChunkManifestV1,
    symbols: GenerationSymbolIndexV1,
    lineage: Arc<Records<SymbolLineageCandidateV1>>,
    imports: Arc<Records<CodeIndexImportEvidenceV1>>,
    edges: Arc<Records<CanonicalRelationEdgeV1>>,
    /// Canonical unresolved-reference limitations derived while sealing:
    /// `Calls` rows are call sites without an edge, `Implements` rows are Go
    /// interfaces whose implementors the seal could not decide.
    unresolved_calls: Arc<Records<CodeIndexUnresolvedReferenceV1>>,
    edge_abstentions: Arc<Records<CodeIndexEdgeAbstentionV1>>,
    statistics: CodeIndexGenerationStatisticsV1,
    coverage: CoverageSummaryV1,
    capability: CodeIndexCapabilityManifestV1,
    projection: ProjectionPublicationHandoffV1,
    /// Amortized test-attribution join. The traversal and its evidence digest
    /// are a pure function of the immutable generation. Only success is cached.
    attribution: Arc<OnceLock<PublishedGenerationTestAttributionAuthorityV1>>,
    /// Serialize fallible cold construction without blocking cached reads or
    /// resident accounting behind it. Failures leave the memo uninitialized.
    attribution_build: Arc<Mutex<ProviderEvaluationStateV1>>,
    retained_bytes: OnceLock<u64>,
}

pub struct ResolvedImport<'a> {
    pub path: Option<&'a str>,
    pub symbol: Option<SymbolOccurrenceId>,
}

impl CodeIndexPublishedGenerationV1 {
    pub fn manifest(&self) -> &CodeGenerationManifestV1 {
        &self.manifest
    }

    pub fn snapshot(&self) -> &CodeSnapshotV1 {
        &self.snapshot
    }

    /// The exact generation scope this generation was sealed under:
    /// repository, sealed branch label, and worktree.
    pub fn sealed_scope(&self) -> CodeIndexGenerationScopeV1 {
        CodeIndexGenerationScopeV1::for_snapshot(&self.snapshot)
    }

    pub fn chunks(&self) -> &GenerationChunkManifestV1 {
        &self.chunks
    }

    pub fn symbols(&self) -> &GenerationSymbolIndexV1 {
        &self.symbols
    }

    pub fn lineage(&self) -> &[SymbolLineageCandidateV1] {
        &self.lineage
    }

    pub fn imports(&self) -> &[CodeIndexImportEvidenceV1] {
        &self.imports
    }

    /// Resolve TypeScript-family and Python imports using the same module authority
    /// as call resolution. Match order is the order of the sealed import rows.
    pub fn import_targets<'a>(
        &'a self,
        control: &'a dyn CodeIndexExecutionControlV1,
    ) -> Result<
        impl Iterator<Item = Result<Option<ResolvedImport<'a>>, CodeIndexProductionErrorV1>>,
        CodeIndexProductionErrorV1,
    > {
        use resolution_view::ResolutionFileV1;
        use typescript_resolution::{
            ImportBindingOutcomeV1, ModuleTargetV1, TypeScriptModuleIndexV1,
        };

        checkpoint(control)?;
        let modules = TypeScriptModuleIndexV1::new(&self.files)?;
        let names = resolution_view::FileSymbolsByNameV1::new(&self.files)?;
        let files = self
            .files
            .iter()
            .enumerate()
            .map(|(index, file)| (file.logical_path(), (index, file.language())))
            .collect::<HashMap<_, _>>();
        let language = |row: &CodeIndexImportEvidenceV1| {
            files.get(row.logical_path.as_str()).map(|(_, name)| *name)
        };
        let rust = self
            .imports
            .iter()
            .any(|row| language(row) == Some("rust"))
            .then(|| RustFileIndexV1::new(&self.files))
            .transpose()?;
        let python = self
            .imports
            .iter()
            .any(|row| language(row) == Some("python"))
            .then(|| module_resolution::ModuleImportIndexV1::new(&self.files))
            .transpose()?;
        Ok(self.imports.iter().map(move |binding| {
            checkpoint(control)?;
            let importer = files.get(binding.logical_path.as_str());
            if let Some(rust) = &rust
                && let Some(&(index, "rust")) = importer
            {
                // Most Rust imports name other crates, which are not indexed. Say
                // nothing about those.
                let target = rust_import_target(&self.files, rust, &names, index, binding)?;
                return Ok(target.map(|(index, symbol)| ResolvedImport {
                    path: Some(self.files[index].authority.logical_path.as_str()),
                    symbol: Some(symbol),
                }));
            }
            if let Some(index) = &python
                && matches!(importer, Some((_, "python")))
            {
                return index.python_import_target(binding).map(Some);
            }
            if !importer.is_some_and(|(_, language)| crate::chunks::is_typescript_family(language))
            {
                return Ok(None);
            }
            let ModuleTargetV1::File(index) =
                modules.resolve_specifier(&binding.logical_path, &binding.module_specifier)
            else {
                return Ok(Some(ResolvedImport {
                    path: None,
                    symbol: None,
                }));
            };
            let path = self.files[index].authority.logical_path.as_str();
            let symbol = match modules.resolve_import_binding(
                &self.files,
                &names,
                binding,
                RelationEdgeKindV1::Uses,
            )? {
                ImportBindingOutcomeV1::Bound(_, row) => Some(row.occurrence.clone()),
                _ => None,
            };
            Ok(Some(ResolvedImport {
                path: Some(path),
                symbol,
            }))
        }))
    }

    pub fn schema_evidence(&self) -> impl Iterator<Item = &ExtractedSchemaEvidenceV1> {
        self.files
            .iter()
            .filter_map(|file| file.artifacts.schema_evidence.as_ref())
    }

    pub fn unresolved_references(
        &self,
    ) -> impl Iterator<Item = (&str, &CodeIndexUnresolvedReferenceV1)> {
        self.files.iter().flat_map(|file| {
            file.artifacts
                .unresolved_references
                .iter()
                .map(|reference| (file.authority.logical_path.as_str(), reference))
        })
    }

    /// Call sites the seal could not bind, and interfaces whose implementors it
    /// could not decide.
    #[cfg(feature = "test-helpers")]
    pub fn unresolved_calls(&self) -> &[CodeIndexUnresolvedReferenceV1] {
        &self.unresolved_calls
    }

    /// Call sites whose import binding names project code the seal could not
    /// bind; see [`helpers::unresolved_import_calls`].
    pub fn unresolved_import_calls(
        &self,
    ) -> Result<Vec<CodeIndexUnresolvedReferenceV1>, CodeIndexProductionErrorV1> {
        unresolved_import_calls(
            &self.files,
            &resolution_view::FileSymbolsByNameV1::new(&self.files)?,
            None,
        )
    }

    pub fn analysis_coverage(&self) -> impl Iterator<Item = (&str, &ExtractionBatchV1)> {
        self.files
            .iter()
            .map(|file| (file.authority.logical_path.as_str(), &file.extraction))
    }

    pub fn edges(&self) -> &[CanonicalRelationEdgeV1] {
        &self.edges
    }

    pub fn edge_abstentions(&self) -> &[CodeIndexEdgeAbstentionV1] {
        &self.edge_abstentions
    }

    pub fn coverage(&self) -> &CoverageSummaryV1 {
        &self.coverage
    }

    pub fn capability(&self) -> &CodeIndexCapabilityManifestV1 {
        &self.capability
    }

    pub fn projection(&self) -> &ProjectionPublicationHandoffV1 {
        &self.projection
    }

    /// Compare every owner-controlled generation input against this immutable
    /// seal and return one canonical compatibility witness.
    #[tracing::instrument(
        name = "code_index.generation.compatibility",
        level = "trace",
        skip_all
    )]
    pub fn compatibility_with(
        &self,
        config: &CodeIndexProductionConfigV1,
    ) -> CodeIndexGenerationCompatibilityV1 {
        let mut compatibility = CodeIndexGenerationCompatibilityV1::for_metadata(
            &self.manifest,
            &self.snapshot,
            config,
        );
        compatibility.observe_submodule_policy(self.repository_parse_identity(), config);
        compatibility
    }

    /// Bytes held by this generation, including the test
    /// attribution once built. The index is measured from the lengths of its
    /// own allocations (every chunk's text, terms, subtokens and identifiers,
    /// every symbol, edge and per-file record). Containers count their element
    /// slots. The estimate excludes allocator headers and spare capacity, so
    /// it provides a lower bound on resident memory.
    #[must_use]
    pub fn retained_bytes(&self) -> u64 {
        let retained = *self
            .retained_bytes
            .get_or_init(|| u64::try_from(self.measure_resident_bytes()).unwrap_or(u64::MAX));
        let attribution = self.attribution.get().map_or(
            0,
            PublishedGenerationTestAttributionAuthorityV1::retained_bytes,
        );
        retained.saturating_add(attribution)
    }

    /// Read the immutable authority without joining cold construction. The
    /// mounted worker owns preparation; a warming or failed generation never
    /// masquerades as a completed empty join.
    pub fn test_attribution_read(&self) -> Arc<GenerationProviderReadV1<GenerationTestJoinV1>> {
        if let Some(attribution) = self.attribution.get() {
            return Arc::clone(&attribution.read);
        }
        let provider_state = match self.attribution_build.try_lock() {
            Ok(state) => *state,
            Err(std::sync::TryLockError::WouldBlock) => ProviderEvaluationStateV1::Indexing,
            Err(std::sync::TryLockError::Poisoned(_)) => ProviderEvaluationStateV1::Failed,
        };
        Arc::new(GenerationProviderReadV1 {
            provider_state,
            coverage: GenerationProviderCoverageV1::Unavailable,
            evidence: None,
        })
    }

    /// Prepare once under the generation owner, retaining failures as typed
    /// read states. An explicit subsequent preparation may retry a failure.
    pub fn prepare_test_attribution(
        &self,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<PublishedGenerationTestAttributionAuthorityV1, CodeIndexProductionErrorV1> {
        if let Some(attribution) = self.attribution.get() {
            return Ok(attribution.clone());
        }
        let mut state = self.attribution_build.lock().map_err(|error| {
            CodeIndexProductionErrorV1::Contract(format!(
                "test attribution construction lock is poisoned: {error}"
            ))
        })?;
        if let Some(attribution) = self.attribution.get() {
            return Ok(attribution.clone());
        }
        let unprepared = *state;
        *state = ProviderEvaluationStateV1::Indexing;
        match self.build_test_attribution_authority(control) {
            Ok(authority) => {
                let _ = self.attribution.set(authority.clone());
                Ok(authority)
            }
            Err(error) => {
                *state = match &error {
                    CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::Cancelled) => {
                        ProviderEvaluationStateV1::Cancelled
                    }
                    CodeIndexProductionErrorV1::Interrupted(
                        CodeIndexInterruptionV1::DeadlineExceeded,
                    ) => ProviderEvaluationStateV1::TimedOut,
                    CodeIndexProductionErrorV1::TestAttributionLimit => unprepared,
                    _ => ProviderEvaluationStateV1::Failed,
                };
                Err(error)
            }
        }
    }

    #[tracing::instrument(name = "code_index.test_attribution.build", level = "trace", skip_all)]
    fn build_test_attribution_authority(
        &self,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<PublishedGenerationTestAttributionAuthorityV1, CodeIndexProductionErrorV1> {
        checkpoint(control)?;
        let indexing = tracing::trace_span!("code_index.test_attribution.index").entered();
        let mut file_by_occurrence = HashMap::new();
        for file in &self.snapshot.files {
            file_by_occurrence.insert(
                file.file_occurrence_id.clone(),
                (file.logical_path.as_str(), file.content_digest.clone()),
            );
        }

        let mut occurrence_files: HashMap<
            SymbolOccurrenceId,
            (FileOccurrenceId, tracedecay_domain::ContentDigest),
        > = HashMap::new();
        for chunk in self.chunks.chunks() {
            checkpoint(control)?;
            let Some(occurrence) = &chunk.anchor.symbol_occurrence_id else {
                continue;
            };
            let Some((_, content_digest)) =
                file_by_occurrence.get(&chunk.anchor.file_occurrence_id)
            else {
                return Err(CodeIndexProductionErrorV1::Contract(
                    "test attribution chunk refers to a missing snapshot file".to_owned(),
                ));
            };
            match occurrence_files.entry(occurrence.clone()) {
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert((
                        chunk.anchor.file_occurrence_id.clone(),
                        content_digest.clone(),
                    ));
                }
                std::collections::hash_map::Entry::Occupied(entry)
                    if entry.get().0 != chunk.anchor.file_occurrence_id =>
                {
                    return Err(CodeIndexProductionErrorV1::Contract(
                        "test attribution occurrence crosses snapshot files".to_owned(),
                    ));
                }
                std::collections::hash_map::Entry::Occupied(_) => {}
            }
        }

        let mut occurrence_files = occurrence_files.into_iter().collect::<Vec<_>>();
        occurrence_files.sort_unstable_by(|left, right| left.0.cmp(&right.0));

        let callable_occurrences = self
            .symbols
            .symbols
            .iter()
            .filter(|symbol| {
                matches!(
                    symbol.kind.as_str(),
                    "function"
                        | "method"
                        | "struct_method"
                        | "abstract_method"
                        | "constructor"
                        | "arrow_function"
                        | "procedure"
                )
            })
            .map(|symbol| &symbol.occurrence)
            .collect::<HashSet<_>>();
        let test_markers = self
            .symbols
            .symbols
            .iter()
            .filter(|symbol| crate::is_test_marker(symbol))
            .map(|symbol| &symbol.occurrence)
            .collect::<HashSet<_>>();
        let annotated_test_occurrences = self
            .edges
            .iter()
            .filter(|edge| {
                edge.kind == RelationEdgeKindV1::Annotates
                    && test_markers.contains(&edge.from_occurrence)
            })
            .map(|edge| &edge.to_occurrence)
            .collect::<HashSet<_>>();
        let test_occurrences = occurrence_files
            .iter()
            .enumerate()
            .filter_map(|(index, (occurrence, (file, _)))| {
                callable_occurrences.contains(occurrence).then_some(())?;
                (annotated_test_occurrences.contains(occurrence)
                    || file_by_occurrence
                        .get(file)
                        .is_some_and(|(path, _)| crate::is_test_file(path)))
                .then(|| (occurrence.clone(), index))
            })
            .collect::<Vec<_>>();
        // Canonical indices preserve occurrence ordering while keeping string
        // cloning and tree lookups out of each test's transitive traversal.
        let occurrences_by_index = occurrence_files
            .iter()
            .map(|(occurrence, _)| occurrence)
            .collect::<Vec<_>>();
        let occurrence_indices = occurrences_by_index
            .iter()
            .enumerate()
            .map(|(index, occurrence)| (*occurrence, index))
            .collect::<HashMap<_, _>>();
        let mut outgoing = vec![Vec::new(); occurrences_by_index.len()];
        for edge in self.edges() {
            checkpoint(control)?;
            if let (Some(&from), Some(&to)) = (
                occurrence_indices.get(&edge.from_occurrence),
                occurrence_indices.get(&edge.to_occurrence),
            ) {
                outgoing[from].push(to);
            }
        }
        for destinations in &mut outgoing {
            destinations.sort_unstable();
            destinations.dedup();
        }

        let attribution_revision =
            ComponentVersion::new("code-index.test-attribution.conservative.v1")
                .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        drop(indexing);
        let traversal = tracing::trace_span!("code_index.test_attribution.traverse").entered();
        let mut attributions = Vec::with_capacity(test_occurrences.len());
        let mut visited = vec![usize::MAX; occurrences_by_index.len()];
        let mut covered = Vec::new();
        let mut retained = 0;
        for (visit, (test_occurrence, test_index)) in test_occurrences.into_iter().enumerate() {
            checkpoint(control)?;
            covered.clear();
            covered.push(test_index);
            visited[test_index] = visit;
            let mut cursor = 0;
            while cursor < covered.len() {
                checkpoint(control)?;
                for &destination in &outgoing[covered[cursor]] {
                    if visited[destination] != visit {
                        visited[destination] = visit;
                        covered.push(destination);
                    }
                }
                cursor += 1;
                if retained + covered.len() > MAX_RETAINED_TEST_OCCURRENCES {
                    return Err(CodeIndexProductionErrorV1::TestAttributionLimit);
                }
            }
            retained += covered.len();
            covered.sort_unstable();
            attributions.push(GenerationTestAttributionV1 {
                generation_id: self.manifest.generation_id.clone(),
                source_revision: self.snapshot.source_revision.clone(),
                test_occurrence,
                covered_occurrences: covered
                    .iter()
                    .map(|&index| occurrences_by_index[index].clone())
                    .collect(),
                evidence_class: TestAttributionEvidenceClassV1::ConservativeDependencyCandidates,
                attribution_revision: attribution_revision.clone(),
            });
        }

        drop(traversal);
        let occurrences = occurrence_files
            .into_iter()
            .map(|(occurrence_id, (file_occurrence_id, content_digest))| {
                TestAttributionOccurrenceV1 {
                    occurrence_id,
                    file_occurrence_id,
                    content_digest,
                }
            })
            .collect::<Vec<_>>();
        let unknown = self.edge_abstentions.len() as u64
            + self.coverage.files_partial
            + self.coverage.files_unsupported
            + self.coverage.ranges_unsupported;
        let input_coverage = if unknown == 0 {
            TestAttributionJoinInputCoverageV1::Complete
        } else {
            TestAttributionJoinInputCoverageV1::Partial {
                reason: "canonical graph or source coverage is incomplete".to_owned(),
            }
        };
        let eligible = attributions.len() as u64;
        checkpoint(control)?;
        let joining = tracing::trace_span!("code_index.test_attribution.join").entered();
        let snapshot = ValidatedCodeSnapshotV1 {
            snapshot: self.snapshot.clone(),
            intake_digest: self.manifest.snapshot_digest.clone(),
            validated_at: self.manifest.seal.sealed_at,
        };
        let join = GenerationTestJoinV1::produce(
            &self.manifest,
            &snapshot,
            attributions,
            &occurrences,
            attribution_revision,
            input_coverage,
            &|| control.is_cancelled() || control.is_deadline_exceeded(),
        )
        .map_err(|error| match error {
            GenerationTestJoinErrorV1::Interrupted => interruption_error(control),
            other => CodeIndexProductionErrorV1::Contract(other.to_string()),
        })?;
        drop(joining);
        checkpoint(control)?;
        let (provider_state, coverage) = if unknown == 0 {
            (
                ProviderEvaluationStateV1::SupportedCompletedComplete,
                GenerationProviderCoverageV1::Complete {
                    examined: eligible,
                    eligible,
                    excluded: 0,
                },
            )
        } else {
            (
                ProviderEvaluationStateV1::Partial,
                GenerationProviderCoverageV1::Partial {
                    examined: eligible.saturating_add(unknown),
                    eligible,
                    excluded: 0,
                    unknown,
                    capped: false,
                },
            )
        };
        let read = GenerationProviderReadV1::new(provider_state, coverage, Some(join))
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        let measuring =
            tracing::trace_span!("code_index.test_attribution.retained_bytes").entered();
        let retained_bytes = read
            .evidence
            .as_ref()
            .map_or(0, GenerationTestJoinV1::retained_bytes);
        drop(measuring);
        checkpoint(control)?;
        Ok(PublishedGenerationTestAttributionAuthorityV1 {
            generation_id: self.manifest.generation_id.clone(),
            read: Arc::new(read),
            retained_bytes,
        })
    }

    fn validate(&self) -> Result<(), CodeIndexProductionErrorV1> {
        self.manifest
            .validate()
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        let commitments = self
            .manifest
            .source_commitments
            .as_ref()
            .ok_or_else(missing_source_commitments)?;
        let expected_seal = expected_seal_digest(&self.manifest)
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        if expected_seal != self.manifest.seal.expected_digest {
            return Err(CodeIndexProductionErrorV1::Contract(
                "code generation manifest seal does not authenticate its source commitments"
                    .to_owned(),
            ));
        }
        if commitments.incremental_manifest_digest
            != self.projection.request().changes.manifest_digest
        {
            return Err(CodeIndexProductionErrorV1::Contract(
                "code generation incremental source commitment does not match its projection"
                    .to_owned(),
            ));
        }
        let full_source = self
            .chunks
            .chunks()
            .iter()
            .map(|chunk| (chunk.id.clone(), chunk.content_digest.clone()))
            .collect::<Vec<_>>();
        // Check the complete current corpus against the parent commitment
        // before releasing the candidate to the engine.
        self.projection
            .request()
            .changes
            .validate_reused_complement_for_restore(
                commitments.parent_full_replay_digest.as_ref(),
                &full_source,
            )
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        {
            commitments
                .validate_for_changes(&self.projection.request().changes)
                .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        }
        self.ignored_source_roster
            .validate(&self.snapshot, &self.repository_parse_identity)?;
        if self.chunks.generation_id() != &self.manifest.generation_id
            || self.symbols.generation_id != self.manifest.generation_id
            || self.capability.generation_id != self.manifest.generation_id
            || self.projection.source_generation() != &self.manifest.generation_id
            || self.capability.source_coverage != self.coverage
        {
            return Err(CodeIndexProductionErrorV1::Contract(
                "published generation mixes immutable generation evidence".to_owned(),
            ));
        }
        self.capability
            .validate()
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;

        let files = &self.files[..];
        if files.windows(2).any(|pair| {
            pair[0].artifacts.chunks.document.file_occurrence_id
                >= pair[1].artifacts.chunks.document.file_occurrence_id
        }) {
            return Err(CodeIndexProductionErrorV1::Contract(
                "published file occurrences are not strictly ordered".to_owned(),
            ));
        }
        let occurrences_by_id = self
            .snapshot
            .files
            .iter()
            .map(|candidate| (&candidate.file_occurrence_id, candidate))
            .collect::<HashMap<_, _>>();
        {
            let _span = tracing::trace_span!("code_index.collect.validate_files").entered();
            collect_source_files_bounded_ordered(
                files,
                |file| (&file.authority.logical_path, &file.authority.content_digest),
                |file| {
                    {
                        file.artifacts
                            .validate()
                            .map_err(CodeIndexProductionErrorV1::Chunk)?;
                    }
                    let occurrence = occurrences_by_id
                        .get(&file.artifacts.chunks.document.file_occurrence_id)
                        .copied();
                    if file.authority.project_id != self.manifest.project_id {
                        return Err(CodeIndexProductionErrorV1::Contract(
                        "published file authority project does not match the generation manifest"
                            .to_owned(),
                    ));
                    }
                    if file.authority.repository_id != self.snapshot.repository
                        || occurrence.is_none_or(|occurrence| {
                            occurrence.logical_path != file.authority.logical_path
                                || occurrence.content_digest != file.authority.content_digest
                        })
                        || file
                            .artifacts
                            .schema_evidence
                            .as_ref()
                            .is_some_and(|evidence| {
                                evidence.logical_path != file.authority.logical_path
                            })
                        || file.extraction.content_digest != file.authority.content_digest
                        || file.extraction.file_occurrence_id
                            != file.artifacts.chunks.document.file_occurrence_id
                        || file.artifacts.chunks.document.generation_id
                            != file.extraction.generation_id
                    {
                        return Err(CodeIndexProductionErrorV1::Contract(
                    "extraction authority does not match its published project, repository, scope, path, or content"
                        .to_owned(),
                ));
                    }
                    file.exact_authority
                        .validate_all(&file.artifacts.chunks.chunks)
                        .map_err(CodeIndexProductionErrorV1::Chunk)?;
                    Ok(())
                },
            )
        }?;
        {
            let _span = tracing::trace_span!("code_index.collect.validate_aggregates").entered();
            {
                let file_refs = files.iter().map(Arc::as_ref).collect::<Vec<_>>();
                validate_import_evidence(&file_refs, &self.imports)?;
                let mut file_chunk_count = 0usize;
                let mut file_symbol_count = 0usize;
                for file in files {
                    file_chunk_count += file.artifacts.chunks.chunks.len();
                    file_symbol_count += file.artifacts.symbols.len();
                }
                if file_chunk_count != self.chunks.chunks().len()
                    || file_symbol_count != self.symbols.symbols.len()
                {
                    return Err(CodeIndexProductionErrorV1::Contract(
                        "published generation does not match file artifacts".to_owned(),
                    ));
                }
                let chunk_ptrs = self
                    .chunks
                    .chunks()
                    .iter()
                    .map(Arc::as_ptr)
                    .collect::<HashSet<_>>();
                for file in files {
                    for chunk in &file.artifacts.chunks.chunks {
                        if !chunk_ptrs.contains(&Arc::as_ptr(chunk)) {
                            return Err(CodeIndexProductionErrorV1::Contract(
                                "published generation does not match file artifacts".to_owned(),
                            ));
                        }
                    }
                }
                let symbol_ptrs = self
                    .symbols
                    .symbols
                    .iter()
                    .map(Arc::as_ptr)
                    .collect::<HashSet<_>>();
                for file in files {
                    for symbol in &file.artifacts.symbols {
                        if !symbol_ptrs.contains(&Arc::as_ptr(symbol)) {
                            return Err(CodeIndexProductionErrorV1::Contract(
                                "published generation does not match file artifacts".to_owned(),
                            ));
                        }
                    }
                }
                // Resolution already derived the edges from these files.
                // Check the independent file evidence against the aggregate.
                let mut edge_abstentions = files
                    .iter()
                    .flat_map(|file| file.artifacts.edge_abstentions.iter())
                    .collect::<Vec<_>>();
                edge_abstentions.sort();
                let abstentions_match = edge_abstentions.len() == self.edge_abstentions.len()
                    && edge_abstentions
                        .iter()
                        .zip(self.edge_abstentions())
                        .all(|(left, right)| *left == right);
                if !abstentions_match {
                    return Err(CodeIndexProductionErrorV1::Contract(
                        "published graph evidence does not match file artifacts".to_owned(),
                    ));
                }
                Ok::<_, CodeIndexProductionErrorV1>(())
            }
        }
    }
}

/// Construction failure for a production owner.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum CodeIndexProductionOpenErrorV1 {
    #[error("code-index production configuration is invalid")]
    InvalidConfiguration,
    #[error("maximum snapshot age cannot be negative")]
    InvalidSnapshotAge,
}

/// Input evidence that cannot be associated with exactly one
/// present snapshot file.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum CodeIndexInputErrorV1 {
    #[error("the snapshot has no present source files with a supported language")]
    NoExtractableFiles,
    #[error("captured source repeats a file occurrence")]
    DuplicateCapturedFile,
    #[error("a present snapshot file has no captured bytes")]
    MissingCapturedFile,
    #[error("captured source is absent from the present snapshot files")]
    UnexpectedCapturedFile,
    #[error("captured source does not match its declared content digest")]
    ContentDigestMismatch,
}

/// A typed failure that leaves the previously active generation untouched.
#[derive(Debug, Error)]
pub enum CodeIndexProductionErrorV1 {
    #[error("code indexing was interrupted: {0:?}")]
    Interrupted(CodeIndexInterruptionV1),
    #[error("captured source input is invalid: {0}")]
    Input(#[from] CodeIndexInputErrorV1),
    #[error("intake rejected the snapshot: {0:?}")]
    Intake(IntakeRejectionV1),
    #[error("generation planning failed: {0}")]
    Generation(GenerationPlanningErrorV1),
    #[error("language extraction failed: {0:?}")]
    Extraction(ExtractionFailureV1),
    #[error("retained Tree-sitter parsing failed: {0}")]
    RetainedParse(#[from] ParseError),
    #[error("chunking failed: {0}")]
    Chunk(ChunkingFailureV1),
    #[error("incremental materialization failed: {0}")]
    Increment(ChunkIncrementErrorV1),
    #[error("lineage construction failed: {0}")]
    Lineage(LineageResolutionErrorV1),
    #[error("capability emission failed: {0}")]
    Capability(CapabilityEmissionErrorV1),
    #[error("projection receipt verification failed: {0}")]
    Projection(ProjectionPublicationErrorV1),

    #[error("building the generation exceeds the resident-memory budget: {0}")]
    ResidentMemoryRefused(String),
    /// The tests of this generation reach too much in total to retain. The
    /// caller must report reachability as unknown, never as empty.
    #[error("test attribution exceeds its retained occurrence limit")]
    TestAttributionLimit,
    #[error("code-index contract failed: {0}")]
    Contract(String),
    #[error("code-index parallel worker runtime failed: {0}")]
    Parallelism(#[from] crate::parallelism::CodeIndexParallelismErrorV1),
    #[error("code-index source file {logical_path:?} ({content_digest}) panicked: {source}")]
    SourceFilePanicked {
        logical_path: String,
        content_digest: ContentDigest,
        source: Box<CodeIndexProductionErrorV1>,
    },
}

/// Every sealed manifest carries the source commitments its seal
/// authenticates; only the planner holds a manifest without them.
pub(crate) fn missing_source_commitments() -> CodeIndexProductionErrorV1 {
    CodeIndexProductionErrorV1::Contract(
        "sealed code generation manifest carries no source commitments".to_owned(),
    )
}

pub struct CodeIndexProductionOwnerV1 {
    config: CodeIndexProductionConfigV1,
    physical_artifacts: SharedPhysicalCodeArtifactPoolV1,
    retained_parses: SharedRetainedParsePool,
}

impl CodeIndexProductionOwnerV1 {
    pub fn new(
        config: CodeIndexProductionConfigV1,
    ) -> Result<Self, CodeIndexProductionOpenErrorV1> {
        config.validate()?;
        Ok(Self {
            config,
            physical_artifacts: SharedPhysicalCodeArtifactPoolV1::default(),
            retained_parses: SharedRetainedParsePool::default(),
        })
    }

    pub fn with_physical_artifact_pool(
        mut self,
        physical_artifacts: SharedPhysicalCodeArtifactPoolV1,
    ) -> Self {
        self.physical_artifacts = physical_artifacts;
        self
    }

    pub fn with_retained_parse_pool(mut self, retained_parses: SharedRetainedParsePool) -> Self {
        self.retained_parses = retained_parses;
        self
    }

    pub fn retained_parse_stats(&self) -> RetainedParsePoolStats {
        self.retained_parses.stats()
    }

    pub fn physical_artifact_pool_stats(&self) -> PhysicalCodeArtifactPoolStatsV1 {
        self.physical_artifacts.stats()
    }

    pub fn can_reuse(
        &self,
        prior: &CodeIndexPublishedGenerationV1,
        scope: &CodeIndexGenerationScopeV1,
    ) -> bool {
        prior.sealed_scope() == *scope && prior.compatibility_with(&self.config).is_reusable()
    }

    /// Build an isolated candidate. The engine publishes it only after selector
    /// construction, memory admission and the final cancellation check succeed.
    #[tracing::instrument(name = "code_index.build", level = "trace", skip_all)]
    pub fn build(
        &self,
        request: CodeIndexBuildRequestV1,
        previous: Option<&CodeIndexPublishedGenerationV1>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<CodeIndexPublishedGenerationV1, CodeIndexProductionErrorV1> {
        let operation = request.resident_memory.begin_operation();
        crate::observe::record_generation_state("building");
        crate::observe::record_rebuild_state("unknown");
        checkpoint(control)?;
        if request.repository_parse_identity.include_submodules != self.config.include_submodules {
            return Err(CodeIndexProductionErrorV1::Contract(
                "snapshot submodule policy differs from owner".to_owned(),
            ));
        }
        let ignored_source_roster = IgnoredSourceRosterV1::admit(
            &request.snapshot,
            &request.repository_parse_identity,
            &request.ignored_source_admissions,
        )?;
        let scope = CodeIndexGenerationScopeV1::for_snapshot(&request.snapshot);

        let parent = previous.filter(|prior| self.can_reuse(prior, &scope));
        checkpoint(control)?;

        let intake = self.intake_at(request.sealed_at, registry_for_snapshot(&request.snapshot)?);
        let capability = intake
            .admit(request.snapshot)
            .map_err(CodeIndexProductionErrorV1::Intake)?;
        let validated = capability.snapshot();
        let captured_files = captured_files(&validated.snapshot, request.captured_files)?;

        checkpoint(control)?;

        let planner = GenerationPlanner::new(
            self.config.project_id.clone(),
            self.config.repository.clone(),
            registry_for_snapshot(&validated.snapshot)?,
            self.config.chunker_revision.clone(),
        );
        let (manifest, increment) = match parent.as_ref() {
            Some(parent) => {
                let plan = planner
                    .plan_increment_with_invalidation(
                        parent.manifest(),
                        parent.snapshot(),
                        validated,
                        &request.changed_files,
                        &request.invalidations,
                    )
                    .map_err(CodeIndexProductionErrorV1::Generation)?;
                let triggers = plan
                    .rebuild_triggers
                    .iter()
                    .cloned()
                    .collect::<BTreeSet<_>>();
                let manifest = planner
                    .plan_generation_with_invalidation(
                        validated,
                        Some(parent.manifest()),
                        &triggers,
                        request.sealed_at,
                    )
                    .map_err(CodeIndexProductionErrorV1::Generation)?;
                if manifest.invalidation_digest != plan.invalidation_digest {
                    return Err(CodeIndexProductionErrorV1::Contract(
                        "increment plan and generation seal disagree".to_owned(),
                    ));
                }
                (manifest, Some(plan))
            }
            None => (
                planner
                    .plan_generation_with_invalidation(
                        validated,
                        None,
                        &request.invalidations,
                        request.sealed_at,
                    )
                    .map_err(CodeIndexProductionErrorV1::Generation)?,
                None,
            ),
        };
        checkpoint(control)?;

        crate::observe::record_generation_state(if parent.is_some() {
            "resume"
        } else {
            "initial"
        });

        let reusable = parent.filter(|_| {
            increment
                .as_ref()
                .is_some_and(|plan| !plan.is_full_rebuild())
        });
        let incremental = reusable.filter(|prior| {
            prior.projection.target_projection_key() == &request.target_projection_key
        });
        crate::observe::record_rebuild_state(if incremental.is_some() {
            "increment"
        } else {
            "full"
        });
        self.materialize(
            &intake,
            &capability,
            manifest,
            request.repository_parse_identity,
            ignored_source_roster,
            reusable,
            incremental,
            captured_files,
            request.target_projection_key,
            operation,
            control,
        )
    }
    /// The declarations of every file in the request, with the identities a
    /// sealed generation gives them. No file is resolved against another and
    /// nothing is published, which takes most of the time of a build.
    pub fn outline(
        &self,
        request: CodeIndexBuildRequestV1,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Vec<CodeIndexFileOutlineV1>, CodeIndexProductionErrorV1> {
        checkpoint(control)?;
        let registry = registry_for_snapshot(&request.snapshot)?;
        let intake = self.intake_at(request.sealed_at, registry);
        let capability = intake
            .admit(request.snapshot)
            .map_err(CodeIndexProductionErrorV1::Intake)?;
        let snapshot = &capability.snapshot().snapshot;
        let captured_files = captured_files(snapshot, request.captured_files)?;
        let manifest = GenerationPlanner::new(
            self.config.project_id.clone(),
            self.config.repository.clone(),
            registry_for_snapshot(snapshot)?,
            self.config.chunker_revision.clone(),
        )
        .plan_generation_with_invalidation(
            capability.snapshot(),
            None,
            &request.invalidations,
            request.sealed_at,
        )
        .map_err(CodeIndexProductionErrorV1::Generation)?;
        let extractor = TreeSitterExtractor::new();
        let chunker = DeterministicCodeChunker::new(
            manifest.generation_id.clone(),
            self.config.repository.clone(),
            self.config.chunker_revision.clone(),
        );
        let present = snapshot
            .files
            .iter()
            .filter(|file| file.disposition == SnapshotFileDispositionV1::Present)
            .collect::<Vec<_>>();
        let (config, physical_artifacts, retained_parses) = (
            &self.config,
            &self.physical_artifacts,
            &self.retained_parses,
        );
        collect_source_files_bounded_ordered(
            &present,
            |file| (&file.logical_path, &file.content_digest),
            |file| {
                let (_, artifact) = extract_file(
                    config,
                    physical_artifacts,
                    retained_parses,
                    false,
                    &intake,
                    &capability,
                    &manifest,
                    &extractor,
                    &chunker,
                    &request.repository_parse_identity,
                    file,
                    &captured_files,
                    control,
                )?;
                let mut spans =
                    BTreeMap::<&SymbolOccurrenceId, tracedecay_domain::SourceSpan>::new();
                for chunk in &artifact.artifacts.chunks.chunks {
                    if let Some(id) = &chunk.anchor.symbol_occurrence_id {
                        let own = chunk.anchor.source_span;
                        let span = spans.entry(id).or_insert(own);
                        span.start_byte = span.start_byte.min(own.start_byte);
                        span.end_byte = span.end_byte.max(own.end_byte);
                    }
                }
                Ok::<_, CodeIndexProductionErrorV1>(CodeIndexFileOutlineV1 {
                    path: file.logical_path.clone(),
                    symbols: artifact
                        .artifacts
                        .symbols
                        .iter()
                        .filter_map(|symbol| {
                            Some((Arc::clone(symbol), *spans.get(&symbol.occurrence)?))
                        })
                        .collect(),
                    annotated: artifact
                        .artifacts
                        .edges
                        .iter()
                        .filter(|edge| edge.kind == RelationEdgeKindV1::Annotates)
                        .map(|edge| (edge.from_occurrence.clone(), edge.to_occurrence.clone()))
                        .collect(),
                    parse_outcome: artifact.extraction.parse_outcome.clone(),
                })
            },
        )
    }

    fn intake_at(
        &self,
        reference_time: UtcMicros,
        registry: StaticLanguageRegistry,
    ) -> SnapshotCodeIntake<StaticLanguageRegistry> {
        let intake = SnapshotCodeIntake::new(registry, reference_time);
        match self.config.max_snapshot_age_micros {
            Some(max_age) => intake.with_max_snapshot_age_micros(max_age),
            None => intake,
        }
    }

    #[allow(clippy::too_many_arguments)]
    #[tracing::instrument(name = "code_index.build.materialize", level = "trace", skip_all)]
    fn materialize(
        &self,
        intake: &SnapshotCodeIntake<StaticLanguageRegistry>,
        capability: &AdmittedSnapshotV1,
        mut manifest: CodeGenerationManifestV1,
        repository_parse_identity: CodeIndexRepositoryParseIdentityV1,
        ignored_source_roster: IgnoredSourceRosterV1,
        parent: Option<&CodeIndexPublishedGenerationV1>,
        incremental: Option<&CodeIndexPublishedGenerationV1>,
        mut captured_files: BTreeMap<FileOccurrenceId, CodeIndexCapturedFileV1>,
        target_projection_key: ProjectionKeyV1,
        operation: ResidentMemoryOperationV1,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<CodeIndexPublishedGenerationV1, CodeIndexProductionErrorV1> {
        let extractor = TreeSitterExtractor::new();
        let chunker = DeterministicCodeChunker::new(
            manifest.generation_id.clone(),
            self.config.repository.clone(),
            self.config.chunker_revision.clone(),
        );
        let snapshot = &capability.snapshot().snapshot;
        let mut memory = ConstructionMemoryV1::new(operation)?;
        let present_count = snapshot
            .files
            .iter()
            .filter(|file| file.disposition == SnapshotFileDispositionV1::Present)
            .count();

        let previous = parent
            .into_iter()
            .flat_map(|p| p.files.iter())
            .map(|file| (&file.authority.logical_path, file))
            .collect::<HashMap<_, _>>();
        let mut shared_files = 0_u64;
        let mut retained = resident_bytes::snapshot_heap_bytes(snapshot).saturating_add(
            resident_bytes::record_storage::<Arc<FileGenerationArtifactsV1>>(present_count),
        );
        memory.resize(retained as u64)?;
        let present = snapshot
            .files
            .iter()
            .filter(|f| f.disposition == SnapshotFileDispositionV1::Present)
            .collect::<Vec<_>>();
        let width = crate::parallelism::indexing_workers().max(1);
        let mut windows = present.chunks(width);
        let mut pending = Vec::new().into_iter();
        let files = Records::try_seal(
            present_count,
            |index| {
                if pending.len() == 0 {
                    let window = windows.next().ok_or_else(|| {
                        CodeIndexProductionErrorV1::Contract("missing extraction window".into())
                    })?;
                    checkpoint(control)?;
                    pending = collect_source_files_bounded_ordered(
                        window,
                        |file| (&file.logical_path, &file.content_digest),
                        |file| {
                            // A shared file keeps its extraction provenance. Serving identity
                            // belongs to the new aggregate, including its graph and lineage.
                            if let Some(carried) = previous.get(&file.logical_path).filter(|p| {
                                p.authority.content_digest == file.content_digest
                                    && p.extraction.file_occurrence_id == file.file_occurrence_id
                                    && Some(&p.extraction.language) == file.language.as_ref()
                            }) {
                                return Ok((None, Arc::clone(carried)));
                            }
                            let (key, artifact) = extract_file(
                                &self.config,
                                &self.physical_artifacts,
                                &self.retained_parses,
                                incremental.is_some(),
                                intake,
                                capability,
                                &manifest,
                                &extractor,
                                &chunker,
                                &repository_parse_identity,
                                file,
                                &captured_files,
                                control,
                            )?;
                            Ok((Some(key), artifact))
                        },
                    )?
                    .into_iter();
                }
                let (key, artifact) = pending.next().ok_or_else(|| {
                    CodeIndexProductionErrorV1::Contract("missing extraction artifact".into())
                })?;
                checkpoint(control)?;
                retained = retained.saturating_add(resident_bytes::artifact_bytes(&artifact));
                memory.resize(retained as u64)?;
                if let Some(key) = key {
                    self.physical_artifacts.insert(key, &artifact);
                } else {
                    shared_files += 1;
                }
                captured_files.remove(&artifact.extraction.file_occurrence_id);
                control.observed_preseal_work(CodeIndexPresealWorkV1 {
                    phase: CodeIndexPresealWorkPhaseV1::ParseEvidence,
                    completed_items: (index + 1) as u64,
                    total_items: Some(present_count as u64),
                });
                Ok(artifact)
            },
            |files| {
                files.sort_unstable_by(|a, b| {
                    a.extraction
                        .file_occurrence_id
                        .cmp(&b.extraction.file_occurrence_id)
                })
            },
        )?;
        drop(pending);
        drop(previous);
        drop(captured_files);
        #[cfg(any(test, feature = "test-helpers"))]
        hold_after_cold_extraction_for_test(control)?;
        checkpoint(control)?;
        let coverage = coverage_summary(snapshot, &files);
        let mut completed = 0;
        let resolved = resolve_cross_file_references_charged(
            &files,
            &mut |bytes| memory.resize((retained as u64).saturating_add(bytes)),
            &mut || {
                checkpoint(control)?;
                completed += 1;
                control.observed_preseal_work(CodeIndexPresealWorkV1 {
                    phase: CodeIndexPresealWorkPhaseV1::Resolution,
                    completed_items: completed,
                    total_items: Some(present_count as u64),
                });
                Ok(())
            },
        )?;
        checkpoint(control)?;
        let RelationTables {
            edges,
            abstentions: edge_abstentions,
        } = edge_evidence(&files, resolved.edges)?;
        retained = retained
            .saturating_add(resident_bytes::record_bytes(
                &edges,
                resident_bytes::edge_heap_bytes,
            ))
            .saturating_add(resident_bytes::record_bytes(
                &edge_abstentions,
                resident_bytes::abstention_heap_bytes,
            ));
        let mut unresolved_calls =
            resolution_outputs::unresolved_calls_for_edges_charged(&files, &edges, &mut |bytes| {
                memory.resize((retained as u64).saturating_add(bytes))
            })?;
        unresolved_calls.extend(resolved.gaps);
        unresolved_calls.sort();
        unresolved_calls.dedup();
        let unresolved_calls = memory.seal_rows(
            &mut retained,
            unresolved_calls,
            resident_bytes::unresolved_heap_bytes,
        )?;
        let chunk_count = files
            .iter()
            .map(|file| file.artifacts.chunks.chunks.len())
            .sum();
        let symbol_count = files.iter().map(|file| file.artifacts.symbols.len()).sum();
        retained = retained
            .saturating_add(resident_bytes::record_storage::<
                Arc<tracedecay_domain::CodeSearchChunkV1>,
            >(chunk_count))
            .saturating_add(resident_bytes::record_storage::<
                Arc<crate::lineage::LineageSymbolRecordV1>,
            >(symbol_count));
        memory.resize(retained as u64)?;
        let chunks = GenerationChunkManifestV1::from_files(
            manifest.generation_id.clone(),
            &files
                .iter()
                .map(|f| &f.artifacts.chunks)
                .collect::<Vec<_>>(),
        )
        .map_err(CodeIndexProductionErrorV1::Increment)?;
        let symbols = GenerationSymbolIndexV1::from_rows(
            manifest.generation_id.clone(),
            symbol_count,
            files
                .iter()
                .flat_map(|f| f.artifacts.symbols.iter().cloned()),
        )
        .map_err(CodeIndexProductionErrorV1::Lineage)?;
        checkpoint(control)?;
        let prior_digest = incremental
            .map(|p| {
                p.manifest
                    .source_commitments
                    .as_ref()
                    .map(|s| &s.full_replay_digest)
                    .ok_or_else(missing_source_commitments)
            })
            .transpose()?;
        let changes = crate::incremental::plan_shared_increment(
            incremental.zip(prior_digest).map(|(p, d)| (&p.chunks, d)),
            shared_files,
            &chunks,
        )
        .map_err(CodeIndexProductionErrorV1::Increment)?;
        manifest.source_commitments =
            Some(
                memory.canonical(retained, changed_set_hash_workspace(&changes)?, || {
                    CodeGenerationSourceCommitmentsV1::from_changed_chunks(prior_digest, &changes)
                        .map_err(|e| CodeIndexProductionErrorV1::Contract(e.to_string()))
                })?,
            );
        manifest.seal.expected_digest =
            memory.canonical(retained, manifest_hash_workspace(&manifest)?, || {
                expected_seal_digest(&manifest)
                    .map_err(|e| CodeIndexProductionErrorV1::Contract(e.to_string()))
            })?;
        let capability = emit_capability(&mut memory, retained, intake, &manifest, coverage)?;
        let projection = project_for_publication(projection_request(
            incremental.map(|p| p.projection.request().target_projection_key.clone()),
            target_projection_key,
            changes,
        )?)
        .map_err(CodeIndexProductionErrorV1::Projection)?;
        let lineage = match incremental {
            Some(prior) => SymbolLineageResolver::new()
                .resolve(&prior.symbols, &symbols)
                .map_err(CodeIndexProductionErrorV1::Lineage)?,
            None => Vec::new(),
        };
        let lineage =
            memory.seal_rows(&mut retained, lineage, resident_bytes::lineage_heap_bytes)?;
        let statistics = CodeIndexGenerationStatisticsV1::from_generation_parts(
            &files,
            symbols.symbols.len(),
            edges.len(),
            resolved.ambiguous_name_drops,
        )?;
        let imports = derive_import_evidence(&files)?;
        let generation = CodeIndexPublishedGenerationV1 {
            manifest,
            snapshot: snapshot.clone(),
            repository_parse_identity,
            ignored_source_roster,
            files,
            chunks,
            symbols,
            lineage,
            imports,
            edges,
            unresolved_calls,
            edge_abstentions,
            statistics,
            coverage,
            capability,
            projection,
            attribution: Arc::new(OnceLock::new()),
            attribution_build: Arc::new(Mutex::new(ProviderEvaluationStateV1::Indexing)),
            retained_bytes: OnceLock::new(),
        };
        memory.resize(generation.retained_bytes())?;
        checkpoint(control)?;
        generation.validate()?;
        control.finish_preseal_observation();
        checkpoint(control)?;
        Ok(generation)
    }
}
/// Park a cold build after it extracted every present file and before it
/// assembles and publishes the generation, while the file
/// `TRACEDECAY_TEST_HOLD_AFTER_COLD_EXTRACTION` names exists and the build is
/// not cancelled. Records `<hold>.entered` on arrival. Builds that run before
/// the test creates the file pass straight through.
///
/// Compiled only under `test-helpers`, so a default or `production` build
/// does not read the variable.
#[cfg(any(test, feature = "test-helpers"))]
fn hold_after_cold_extraction_for_test(
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), CodeIndexProductionErrorV1> {
    let Some(hold) = std::env::var_os("TRACEDECAY_TEST_HOLD_AFTER_COLD_EXTRACTION") else {
        return Ok(());
    };
    let hold = std::path::PathBuf::from(hold);
    if !hold.exists() {
        return Ok(());
    }
    let entered = std::path::PathBuf::from(format!("{}.entered", hold.display()));
    std::fs::write(&entered, b"cold-extraction").map_err(|error| {
        CodeIndexProductionErrorV1::Contract(format!(
            "could not record the test hold at {}: {error}",
            entered.display()
        ))
    })?;
    while hold.exists() && !control.is_cancelled() {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    Ok(())
}

fn interruption_error(control: &dyn CodeIndexExecutionControlV1) -> CodeIndexProductionErrorV1 {
    if control.is_deadline_exceeded() {
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::DeadlineExceeded)
    } else {
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::Cancelled)
    }
}

/// Extract one file's generation artifacts, returning the physical reuse
/// key alongside them: callers record artifacts into the pool in canonical
/// snapshot order after the parallel sweep, and the key binds the same
/// inputs either way, so recomputing it per recording was pure waste.
#[allow(clippy::too_many_arguments)]
fn extract_file(
    config: &CodeIndexProductionConfigV1,
    physical_artifacts: &SharedPhysicalCodeArtifactPoolV1,
    retained_parses: &SharedRetainedParsePool,
    retain_parse: bool,
    intake: &SnapshotCodeIntake<StaticLanguageRegistry>,
    capability: &AdmittedSnapshotV1,
    manifest: &CodeGenerationManifestV1,
    extractor: &TreeSitterExtractor,
    chunker: &DeterministicCodeChunker,
    repository_parse_identity: &CodeIndexRepositoryParseIdentityV1,
    file: &CodeSnapshotFileV1,
    captured_files: &BTreeMap<FileOccurrenceId, CodeIndexCapturedFileV1>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(ManifestDigest, Arc<FileGenerationArtifactsV1>), CodeIndexProductionErrorV1> {
    crate::observe::measure_hot_loop!("code_index.materialize.file", {
        checkpoint(control)?;
        let captured = captured_files
            .get(&file.file_occurrence_id)
            .ok_or(CodeIndexInputErrorV1::MissingCapturedFile)?;
        let bound = intake
            .bind_file(
                capability,
                &config.project_id,
                ValidatedCodeFileV1 {
                    generation_id: manifest.generation_id.clone(),
                    file: file.clone(),
                    snapshot_digest: capability.snapshot().intake_digest.clone(),
                    source_bytes: captured.source_bytes.to_vec(),
                },
            )
            .map_err(CodeIndexProductionErrorV1::Intake)?;
        let language = file.language.as_ref().ok_or_else(|| {
            CodeIndexProductionErrorV1::Contract(
                "present snapshot file has no declared language".to_owned(),
            )
        })?;
        let descriptor = intake.registry().descriptor(language).ok_or_else(|| {
            CodeIndexProductionErrorV1::Contract(
                "validated snapshot language has no descriptor".to_owned(),
            )
        })?;
        let physical_reuse_key = physical_reuse_key(config, file, descriptor)?;
        if let Some(reused) =
            physical_artifacts.reuse(&physical_reuse_key, &bound, &descriptor.extractor_revision)
        {
            checkpoint(control)?;
            return Ok((physical_reuse_key, reused));
        }
        let snapshot = &capability.snapshot().snapshot;
        let parser = extractor
            .resolve_parser(bound.validated_file(), descriptor)
            .ok_or_else(|| {
                CodeIndexProductionErrorV1::Extraction(ExtractionFailureV1::GrammarUnavailable {
                    language: descriptor.language.clone(),
                })
            })?;
        if crate::languages::canonical_language_id(parser.language_name())
            != descriptor.language.as_str()
        {
            return Err(CodeIndexProductionErrorV1::Extraction(
                ExtractionFailureV1::IncompatibleDescriptor {
                    detail: format!(
                        "descriptor {} resolved to a {} parser",
                        descriptor.language,
                        parser.language_name()
                    ),
                },
            ));
        }
        let cancellation = ExtractionControlBridge { control };
        let extraction = match parse_for_indexing(
            retained_parses,
            retain_parse,
            ParseDocumentIdentity::Repository {
                project_id: config.project_id.clone(),
                repository_id: snapshot.repository.clone(),
                worktree_id: snapshot.worktree.clone(),
                reference: snapshot.reference.clone(),
                commit: snapshot.source_revision.clone(),
                tree: repository_parse_identity.tree.clone(),
                dirty: repository_parse_identity.dirty,
                logical_path: file.logical_path.clone(),
            },
            file,
            captured,
            parser,
            &descriptor.extractor_revision,
            control,
        ) {
            Ok((parse_artifacts, parsed_len)) => {
                checkpoint(control)?;
                extractor
                    .extract_preparsed(
                        &bound,
                        descriptor,
                        parse_artifacts,
                        parsed_len,
                        &cancellation,
                    )
                    .map_err(|error| match error {
                        ExtractionFailureV1::Cancelled | ExtractionFailureV1::TimedOut => {
                            interruption_error(control)
                        }
                        error => CodeIndexProductionErrorV1::Extraction(error),
                    })?
            }
            // A parse quantum is scheduling state, never evidence that the
            // source is unsupported. Only the enclosing operation can stop
            // admitted continuation, and it must not publish partial identity.
            Err(error @ CodeIndexProductionErrorV1::RetainedParse(ParseError::TimedOut { .. })) => {
                checkpoint(control)?;
                return Err(error);
            }
            Err(error) => return Err(error),
        };
        checkpoint(control)?;
        let (artifacts, exact_authority) = chunker
            .index_file_with_authority_from_extraction(
                &bound,
                &extraction,
                descriptor,
                &cancellation,
            )
            .map_err(|error| match error {
                ChunkingFailureV1::Cancelled => interruption_error(control),
                error => CodeIndexProductionErrorV1::Chunk(error),
            })?;
        checkpoint(control)?;
        let (authority, extraction, _) = extraction.into_parts();
        let artifact = Arc::new(FileGenerationArtifactsV1 {
            authority,
            extraction,
            artifacts,
            exact_authority,
        });
        Ok((physical_reuse_key, artifact))
    })
}

fn physical_reuse_key(
    config: &CodeIndexProductionConfigV1,
    file: &CodeSnapshotFileV1,
    descriptor: &tracedecay_domain::LanguageDescriptorV1,
) -> Result<ManifestDigest, CodeIndexProductionErrorV1> {
    crate::observe::measure_hot_loop!("code_index.materialize.reuse_key", {
        canonical_sha256(&(
            PHYSICAL_CODE_ARTIFACT_REUSE_DIGEST_DOMAIN,
            &config.project_id,
            &config.repository,
            // The file occurrence id is worktree-local identity and must
            // stay out of the byte-reuse key: linked worktrees share
            // physical parse/chunk artifacts for identical content, and
            // `rematerialize_for_file` rebinds the shared artifact onto
            // each worktree's own occurrence after a hit.
            &file.logical_path,
            &file.content_digest,
            descriptor,
            &config.chunker_revision,
        ))
        .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))
    })
}

#[cfg(test)]
mod differential_tests;
#[cfg(test)]
mod increment_tests;
#[cfg(test)]
mod worker_tests;
