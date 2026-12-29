//! Deterministic chunk-manifest increment planning (Plan 25, "Code-search
//! chunk and projection contract").
//!
//! This module compares immutable generation chunk manifests by typed chunk
//! identity and content digest. It emits the ordered added/changed, deleted,
//! and reused partitions consumed by projection sinks. File occurrence IDs,
//! source order, and capture hints do not decide reuse. Every input chunk must
//! belong to exactly one declared generation, so mixed snapshots are rejected
//! before a change manifest can cross the projection boundary.

mod native;

use std::sync::Arc;

use rayon::prelude::*;
use thiserror::Error;
use tracedecay_domain::{
    ChangedCodeChunkSetV1, CodeGenerationId, CodeSearchChunkId, CodeSearchChunkV1,
    FileOccurrenceId, ManifestDigest,
};

use super::chunks::{ChunkingFailureV1, CodeFileChunksV1};
use super::generations::placeholder_digest;
use crate::production::CodeIndexProductionErrorV1::Increment;
use crate::production::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, Records,
    UninterruptibleCodeIndexControlV1, checkpoint,
};

/// Chunk-manifest construction and comparison failures.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum ChunkIncrementErrorV1 {
    #[error("chunk table failure: {0}")]
    Table(String),
    #[error("a document or chunk belongs to a different generation")]
    MixedGeneration,
    #[error("the prior and current chunk manifests name the same generation")]
    SameGeneration,
    #[error("chunk {0} occurs more than once in a generation manifest")]
    DuplicateChunk(CodeSearchChunkId),
    #[error("file occurrence {0} occurs more than once in generation evidence")]
    DuplicateFileOccurrence(FileOccurrenceId),
    #[error("a chunk manifest is not canonical: {0}")]
    NonCanonical(crate::noncanonical::NonCanonicalCauseV1),
    #[error("code-index parallel worker runtime failed: {0}")]
    Parallelism(#[from] crate::parallelism::CodeIndexParallelismErrorV1),
}

/// The canonical chunks produced for one immutable code generation.
///
/// Construction validates each document/chunk binding, rejects duplicate
/// file occurrences and chunk identities, and orders chunks by typed identity.
/// Carried files may retain their original extraction generation.
/// The fields stay private so downstream diffing can rely on those invariants.
/// Rows are `Arc`-shared with the per-file artifacts they were flattened
/// from, so the aggregate orders pointers instead of copying the corpus.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GenerationChunkManifestV1 {
    generation_id: CodeGenerationId,
    chunks: Arc<Records<Arc<CodeSearchChunkV1>>>,
}

impl GenerationChunkManifestV1 {
    pub fn new(
        generation_id: CodeGenerationId,
        files: Vec<CodeFileChunksV1>,
    ) -> Result<Self, ChunkIncrementErrorV1> {
        Self::from_files_charged(
            generation_id,
            &files.iter().collect::<Vec<_>>(),
            0,
            &UninterruptibleCodeIndexControlV1,
            |_| Ok(()),
        )
        .map_err(|error| match error {
            CodeIndexProductionErrorV1::Increment(error) => error,
            CodeIndexProductionErrorV1::Parallelism(error) => error.into(),
            other => ChunkIncrementErrorV1::Table(other.to_string()),
        })
    }

    /// Hold the exact Blood ordering scratch against the construction budget.
    pub(crate) fn from_files_charged(
        generation_id: CodeGenerationId,
        files: &[&CodeFileChunksV1],
        base: u64,
        control: &dyn CodeIndexExecutionControlV1,
        mut resize: impl FnMut(u64) -> Result<(), CodeIndexProductionErrorV1> + Send,
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        checkpoint(control)?;
        validate_generation(&generation_id).map_err(Increment)?;
        validate_files(files).map_err(Increment)?;

        let mut charge = |bytes| resize(base.saturating_add(bytes));
        if let Some(repeat) = native::first_repeated_file(files, &mut charge, control)? {
            return Err(Increment(ChunkIncrementErrorV1::DuplicateFileOccurrence(
                files[repeat].document.file_occurrence_id.clone(),
            )));
        }
        let capacity = files.iter().map(|file| file.chunks.len()).sum();
        let mut repeated = Ok(None);
        let chunks = crate::parallelism::install(|| {
            Records::seal(
                capacity,
                files.iter().flat_map(|file| file.chunks.iter().cloned()),
                |rows| repeated = native::order_chunks(rows, &mut charge, control),
            )
        })
        .map_err(|error| Increment(error.into()))?
        .map_err(|error| Increment(ChunkIncrementErrorV1::Table(error.to_string())))?;
        if let Some(position) = repeated? {
            return Err(Increment(ChunkIncrementErrorV1::DuplicateChunk(
                chunks[position].id.clone(),
            )));
        }
        checkpoint(control)?;
        Ok(Self {
            generation_id,
            chunks,
        })
    }

    /// The generation all chunks are anchored to.
    pub fn generation_id(&self) -> &CodeGenerationId {
        &self.generation_id
    }

    /// Chunks in canonical typed-identity order.
    pub fn chunks(&self) -> &[Arc<CodeSearchChunkV1>] {
        &self.chunks
    }

    /// Look up one chunk by typed identity.
    pub fn chunk(&self, chunk_id: &CodeSearchChunkId) -> Option<&CodeSearchChunkV1> {
        self.chunks
            .binary_search_by(|chunk| chunk.id.cmp(chunk_id))
            .ok()
            .map(|index| self.chunks[index].as_ref())
    }
}

fn validate_generation(generation_id: &CodeGenerationId) -> Result<(), ChunkIncrementErrorV1> {
    generation_id.validate().map_err(|error| {
        ChunkIncrementErrorV1::NonCanonical(crate::noncanonical::noncanonical_from_domain(error))
    })
}

fn validate_files(files: &[&CodeFileChunksV1]) -> Result<(), ChunkIncrementErrorV1> {
    // Per-file validation is independent work and dominates a corpus-sized
    // aggregate, so it fans out over the indexing pool instead of running as
    // one serial loop; the first failure in file order is still the one
    // reported. Each file holds one background CPU unit for its whole
    // validation. The ordered chunk sweep stays on that caller, so it does not
    // take the process budget lock once per chunk or join the FIFO as its own
    // waiters.
    let validated = crate::parallelism::install(|| {
        files
            .par_iter()
            .map(|file| {
                crate::parallelism::with_background_cpu_permit(|| {
                    file.validate().map_err(map_chunking_error)
                })
            })
            .collect::<Vec<_>>()
    })?;
    validated.into_iter().collect::<Result<(), _>>()
}

/// Compare a prior and current generation's canonical chunks.
///
/// `None` means an initial projection and classifies every current chunk as
/// added. Otherwise equal typed IDs and digests are reused, equal IDs with
/// different digests are updated, current-only IDs are added, and prior-only
/// IDs are deleted. The returned domain manifest is fully validated and its
/// digest is sealed before return.
#[tracing::instrument(
    name = "code_index.build.plan_chunk_increment",
    level = "trace",
    skip_all
)]
pub fn plan_chunk_increment(
    prior: Option<&GenerationChunkManifestV1>,
    current: &GenerationChunkManifestV1,
) -> Result<ChangedCodeChunkSetV1, ChunkIncrementErrorV1> {
    plan_increment(prior, current, None)
}

/// A published parent already authenticates the reused partition. Keep its
/// complement compact even when an edit leaves nearly every chunk unchanged.
pub(crate) fn plan_shared_increment(
    prior: Option<(&GenerationChunkManifestV1, &ManifestDigest)>,
    shared_files: u64,
    current: &GenerationChunkManifestV1,
) -> Result<ChangedCodeChunkSetV1, ChunkIncrementErrorV1> {
    plan_increment(
        prior.map(|(chunks, _)| chunks),
        current,
        prior.map(|(_, digest)| (digest, shared_files)),
    )
}

fn plan_increment(
    prior: Option<&GenerationChunkManifestV1>,
    current: &GenerationChunkManifestV1,
    sharing: Option<(&ManifestDigest, u64)>,
) -> Result<ChangedCodeChunkSetV1, ChunkIncrementErrorV1> {
    let lineage = match prior {
        None => native::Lineage::Initial,
        Some(prior) if prior.generation_id == current.generation_id => {
            native::Lineage::SameGeneration
        }
        Some(_) => native::Lineage::Successor,
    };
    let prior_chunks = prior.map_or(&[][..], GenerationChunkManifestV1::chunks);
    let shared_files = sharing.map_or(0, |(_, files)| files);
    let plan = native::plan(lineage, prior_chunks.len(), shared_files)?;
    if plan == native::Plan::Stale {
        return Err(ChunkIncrementErrorV1::SameGeneration);
    }
    let shared = plan == native::Plan::Shared;
    let mut rows = native::Partition {
        prior: prior_chunks,
        current: current.chunks(),
        added_or_changed: Vec::new(),
        deleted: Vec::new(),
        reused_pairs: Vec::new(),
    };
    let reused = native::partition(shared, &mut rows)?;
    let native::Partition {
        added_or_changed,
        deleted,
        reused_pairs,
        ..
    } = rows;
    let sealed = if shared {
        let (Some(parent), Some((digest, shared_files))) = (prior, sharing) else {
            return Err(ChunkIncrementErrorV1::Table(
                "shared partition has no published parent".to_owned(),
            ));
        };
        ChangedCodeChunkSetV1::seal_arc_shared_reused_partition(
            digest,
            &parent.generation_id,
            &current.generation_id,
            reused,
            shared_files,
        )
    } else {
        ChangedCodeChunkSetV1::seal_reused_partition(&reused_pairs)
    };
    let (reused_count, reused_digest) = sealed.map_err(|error| {
        ChunkIncrementErrorV1::NonCanonical(crate::noncanonical::noncanonical_from_domain(error))
    })?;
    let mut changes = ChangedCodeChunkSetV1 {
        from_generation: prior.map(|manifest| manifest.generation_id.clone()),
        to_generation: current.generation_id.clone(),
        manifest_digest: placeholder_digest(),
        added_or_changed,
        deleted,
        reused_count,
        reused_digest,
    };
    changes.seal().map_err(|error| {
        ChunkIncrementErrorV1::NonCanonical(crate::noncanonical::noncanonical_from_domain(error))
    })?;
    Ok(changes)
}

fn map_chunking_error(error: ChunkingFailureV1) -> ChunkIncrementErrorV1 {
    match error {
        ChunkingFailureV1::GenerationMismatch => ChunkIncrementErrorV1::MixedGeneration,
        ChunkingFailureV1::NonCanonicalIdentity(cause) => {
            ChunkIncrementErrorV1::NonCanonical(cause)
        }
        other => ChunkIncrementErrorV1::NonCanonical(
            crate::noncanonical::NonCanonicalCauseV1::new(
                crate::noncanonical::NonCanonicalReasonCodeV1::IdentityValidation,
            )
            .with(
                crate::noncanonical::NonCanonicalDetailKeyV1::Detail,
                other.to_string(),
            ),
        ),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    use super::{ChunkIncrementErrorV1, GenerationChunkManifestV1, plan_chunk_increment};
    use crate::chunks::{
        CodeFileChunksV1, CodeSearchDocumentV1, CodeSearchEligibilityV1, content_digest,
    };
    use crate::parallelism::{
        CodeIndexParallelismErrorV1, CodeIndexWorkerRuntimeV1, force_install_failure_for_test,
    };
    use crate::production::{
        CodeIndexExecutionControlV1, CodeIndexInterruptionV1, CodeIndexProductionErrorV1,
        UninterruptibleCodeIndexControlV1,
    };
    use tracedecay_domain::configuration::CodeIndexWorkerSelectionV1;
    use tracedecay_domain::test_fixtures::id;
    use tracedecay_domain::{
        BoundedChunkText, ChunkerRevision, CodeGenerationId, CodeSearchChunkAnchorV1,
        CodeSearchChunkGrainV1, CodeSearchChunkId, CodeSearchChunkV1, ContentDigest,
        FileOccurrenceId, LanguageDescriptorRevision, SourceSpan,
    };

    fn empty_file(generation: &CodeGenerationId, occurrence: &str) -> CodeFileChunksV1 {
        CodeFileChunksV1 {
            document: CodeSearchDocumentV1 {
                generation_id: generation.clone(),
                file_occurrence_id: FileOccurrenceId::new(occurrence).expect("occurrence"),
                content_digest: ContentDigest::of_bytes(b""),
                eligibility: CodeSearchEligibilityV1::Eligible,
                chunk_ids: Vec::new(),
            },
            chunks: Vec::new(),
        }
    }

    fn chunk_file(
        generation: &CodeGenerationId,
        occurrence: &str,
        chunk_ids: [&str; 2],
    ) -> CodeFileChunksV1 {
        let file_occurrence_id = id::<FileOccurrenceId>(occurrence);
        let chunks = chunk_ids
            .into_iter()
            .enumerate()
            .map(|(ordinal, chunk_id)| {
                let text = format!("fn chunk_{ordinal}() {{}}");
                let start_byte = ordinal as u64 * 32;
                Arc::new(CodeSearchChunkV1 {
                    id: id::<CodeSearchChunkId>(chunk_id),
                    anchor: CodeSearchChunkAnchorV1 {
                        generation_id: generation.clone(),
                        file_occurrence_id: file_occurrence_id.clone(),
                        symbol_occurrence_id: None,
                        parent_chunk_id: None,
                        source_span: SourceSpan {
                            start_byte,
                            end_byte: start_byte + text.len() as u64,
                        },
                        grain: CodeSearchChunkGrainV1::FileWindow,
                        ordinal: ordinal as u32,
                    },
                    content_digest: content_digest(text.as_bytes()),
                    language_descriptor_revision: id::<LanguageDescriptorRevision>(
                        "descriptor.rust.v1",
                    ),
                    chunker_revision: id::<ChunkerRevision>("chunker.v1"),
                    exact_terms: vec![],
                    subtokens: vec![],
                    text: BoundedChunkText::new(text).expect("bounded fixture text"),
                })
            })
            .collect::<Vec<_>>();
        CodeFileChunksV1 {
            document: CodeSearchDocumentV1 {
                generation_id: generation.clone(),
                file_occurrence_id,
                content_digest: content_digest(b"ordering fixture"),
                eligibility: CodeSearchEligibilityV1::Eligible,
                chunk_ids: chunks.iter().map(|chunk| chunk.id.clone()).collect(),
            },
            chunks,
        }
    }

    struct InterruptWhileCharged {
        armed: AtomicBool,
        reason: CodeIndexInterruptionV1,
    }

    impl CodeIndexExecutionControlV1 for InterruptWhileCharged {
        fn is_cancelled(&self) -> bool {
            self.reason == CodeIndexInterruptionV1::Cancelled && self.armed.load(Ordering::Acquire)
        }

        fn is_deadline_exceeded(&self) -> bool {
            self.reason == CodeIndexInterruptionV1::DeadlineExceeded
                && self.armed.load(Ordering::Acquire)
        }
    }

    #[test]
    fn a_generation_never_increments_over_itself() {
        let generation = CodeGenerationId::new("generation.stale").expect("generation");
        let manifest = GenerationChunkManifestV1::new(generation, vec![]).expect("manifest");
        assert_eq!(
            plan_chunk_increment(Some(&manifest), &manifest),
            Err(ChunkIncrementErrorV1::SameGeneration)
        );
    }

    #[test]
    fn pool_failure_remains_a_typed_parallelism_error() {
        struct ClearForce;
        impl Drop for ClearForce {
            fn drop(&mut self) {
                force_install_failure_for_test(false);
            }
        }
        let _clear = ClearForce;
        force_install_failure_for_test(true);
        let generation = CodeGenerationId::new("generation.pool-failure").expect("generation");
        assert!(matches!(
            GenerationChunkManifestV1::new(generation, vec![]),
            Err(ChunkIncrementErrorV1::Parallelism(
                CodeIndexParallelismErrorV1::PoolBuild { .. }
            ))
        ));
    }

    #[test]
    fn charged_manifest_bills_blood_scratch_for_its_exact_lifetime() {
        let generation = CodeGenerationId::new("generation.charged").expect("generation");
        let first = empty_file(&generation, "file.charged.first");
        let second = empty_file(&generation, "file.charged.second");
        let files = [&first, &second];
        let mut charges = Vec::new();
        let manifest = GenerationChunkManifestV1::from_files_charged(
            generation.clone(),
            &files,
            64,
            &UninterruptibleCodeIndexControlV1,
            |bytes| {
                charges.push(bytes);
                Ok(())
            },
        )
        .expect("charged manifest");
        assert!(manifest.chunks().is_empty());
        assert_eq!(
            charges,
            [64 + 16, 64],
            "one two-row Blood order table is held and released"
        );

        let refused = GenerationChunkManifestV1::from_files_charged(
            generation,
            &files,
            64,
            &UninterruptibleCodeIndexControlV1,
            |bytes| {
                if bytes > 64 {
                    Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(
                        "test construction limit".to_owned(),
                    ))
                } else {
                    Ok(())
                }
            },
        )
        .expect_err("scratch admission must refuse");
        assert!(matches!(
            refused,
            CodeIndexProductionErrorV1::ResidentMemoryRefused(_)
        ));
    }

    #[test]
    fn late_charged_manifest_refusal_preserves_the_error_and_retries_cleanly() {
        let generation =
            CodeGenerationId::new("generation.late-charged-refusal").expect("generation");
        let first = empty_file(&generation, "file.late.first");
        let second = empty_file(&generation, "file.late.second");
        let files = [&first, &second];
        let mut charges = Vec::new();

        let refused = GenerationChunkManifestV1::from_files_charged(
            generation.clone(),
            &files,
            64,
            &UninterruptibleCodeIndexControlV1,
            |bytes| {
                charges.push(bytes);
                if bytes == 64 {
                    Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(
                        "late construction limit".to_owned(),
                    ))
                } else {
                    Ok(())
                }
            },
        )
        .expect_err("late scratch release must refuse");

        assert_eq!(charges, [64 + 16, 64]);
        match refused {
            CodeIndexProductionErrorV1::ResidentMemoryRefused(message) => {
                assert_eq!(message, "late construction limit");
            }
            other => panic!("expected the original resident-memory refusal, got {other:?}"),
        }

        let retried = GenerationChunkManifestV1::from_files_charged(
            generation.clone(),
            &files,
            64,
            &UninterruptibleCodeIndexControlV1,
            |_| Ok(()),
        )
        .expect("identical manifest retries cleanly");
        let expected =
            GenerationChunkManifestV1::new(generation, vec![first, second]).expect("manifest");
        assert_eq!(retried, expected);
        assert!(retried.chunks().is_empty());
    }

    #[test]
    fn interruption_during_each_ordering_step_releases_scratch_and_allows_retry() {
        let runtime = CodeIndexWorkerRuntimeV1::build(
            CodeIndexWorkerSelectionV1::Exact { workers: 2 },
            2,
            1 << 40,
        )
        .expect("two-worker runtime");
        let _entered = runtime.enter();
        let generation =
            CodeGenerationId::new("generation.ordering-cancellation").expect("generation");
        let first = chunk_file(
            &generation,
            "file.ordering.first",
            ["chunk.v1.ordering.z", "chunk.v1.ordering.a"],
        );
        let second = chunk_file(
            &generation,
            "file.ordering.second",
            ["chunk.v1.ordering.y", "chunk.v1.ordering.b"],
        );
        let files = [&first, &second];
        let base = 64;
        let charges = [base + 16, base, base + 32, base, base + 64, base];
        for (index, reason) in [
            (0, CodeIndexInterruptionV1::Cancelled),
            (2, CodeIndexInterruptionV1::DeadlineExceeded),
            (4, CodeIndexInterruptionV1::Cancelled),
        ] {
            let control = InterruptWhileCharged {
                armed: AtomicBool::new(false),
                reason,
            };
            let mut observed = Vec::new();
            let refused = GenerationChunkManifestV1::from_files_charged(
                generation.clone(),
                &files,
                base,
                &control,
                |bytes| {
                    observed.push(bytes);
                    // Release disarms the probe. A check after ordering would miss it.
                    control
                        .armed
                        .store(bytes == charges[index], Ordering::Release);
                    Ok(())
                },
            )
            .expect_err("interrupt before publication");
            assert!(
                matches!(refused, CodeIndexProductionErrorV1::Interrupted(actual) if actual == reason)
            );
            assert_eq!(observed, charges[..index + 2]);
        }

        let mut retry_charges = Vec::new();
        let retried = GenerationChunkManifestV1::from_files_charged(
            generation,
            &files,
            base,
            &UninterruptibleCodeIndexControlV1,
            |bytes| {
                retry_charges.push(bytes);
                Ok(())
            },
        )
        .expect("identical manifest retries cleanly");

        assert_eq!(retry_charges, charges);
        assert_eq!(retried.chunks().len(), 4);
        assert!(
            retried
                .chunks()
                .windows(2)
                .all(|pair| pair[0].id <= pair[1].id),
            "retry publishes a complete sorted manifest"
        );
    }
}
