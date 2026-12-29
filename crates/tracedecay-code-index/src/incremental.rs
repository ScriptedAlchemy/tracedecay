//! Deterministic chunk-manifest increment planning (Plan 25, "Code-search
//! chunk and projection contract").
//!
//! This module compares immutable generation chunk manifests by typed chunk
//! identity and content digest. It emits the ordered added/changed, deleted,
//! and reused partitions consumed by projection sinks. File occurrence IDs,
//! source order, and capture hints do not decide reuse. Every input chunk must
//! belong to exactly one declared generation, so mixed snapshots are rejected
//! before a change manifest can cross the projection boundary.

use std::collections::BTreeSet;
use std::sync::Arc;

use rayon::prelude::*;
use thiserror::Error;
use tracedecay_domain::{
    ChangedCodeChunkSetV1, ChangedCodeChunkV1, CodeGenerationId, CodeSearchChunkId,
    CodeSearchChunkV1, ContentDigest, FileOccurrenceId, ManifestDigest,
};

use super::chunks::{ChunkingFailureV1, CodeFileChunksV1};
use super::generations::placeholder_digest;
use crate::production::Records;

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
        Self::from_files(generation_id, &files.iter().collect::<Vec<_>>())
    }

    pub(crate) fn from_files(
        generation_id: CodeGenerationId,
        files: &[&CodeFileChunksV1],
    ) -> Result<Self, ChunkIncrementErrorV1> {
        generation_id.validate().map_err(|error| {
            ChunkIncrementErrorV1::NonCanonical(crate::noncanonical::noncanonical_from_domain(
                error,
            ))
        })?;

        // Per-file validation is independent work and dominates a
        // corpus-sized aggregate, so it fans out over the indexing pool
        // instead of running as one serial loop; the first failure in file
        // order is still the one reported. Each file holds one background
        // CPU unit for its whole validation. The ordered chunk sweep stays
        // on that caller, so it does not take the process budget lock once
        // per chunk or join the FIFO as its own waiters.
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
        validated.into_iter().collect::<Result<(), _>>()?;

        let capacity = files.iter().map(|file| file.chunks.len()).sum();
        let mut file_occurrences = BTreeSet::new();
        for file in files {
            let occurrence = &file.document.file_occurrence_id;
            if !file_occurrences.insert(occurrence) {
                return Err(ChunkIncrementErrorV1::DuplicateFileOccurrence(
                    occurrence.clone(),
                ));
            }
        }
        let chunks = crate::parallelism::install(|| {
            Records::seal(
                capacity,
                files.iter().flat_map(|file| file.chunks.iter().cloned()),
                |rows| rows.par_sort_unstable_by(|left, right| left.id.cmp(&right.id)),
            )
        })?
        .map_err(|error| ChunkIncrementErrorV1::Table(error.to_string()))?;
        if let Some(pair) = chunks.windows(2).find(|pair| pair[0].id == pair[1].id) {
            return Err(ChunkIncrementErrorV1::DuplicateChunk(pair[0].id.clone()));
        }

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
        prior
            .filter(|_| shared_files > 0)
            .map(|(_, digest)| (digest, shared_files)),
    )
}

unsafe extern "C" {
    fn td_merge_chunks(
        before: usize,
        after: usize,
        shared: bool,
        context: usize,
        compare: usize,
        writer: usize,
    ) -> u64;
    fn blood_last_trap_code() -> i32;
}

struct Partition<'a> {
    prior: &'a [Arc<CodeSearchChunkV1>],
    current: &'a [Arc<CodeSearchChunkV1>],
    added_or_changed: Vec<ChangedCodeChunkV1>,
    deleted: Vec<ChangedCodeChunkV1>,
    reused_pairs: Vec<(CodeSearchChunkId, ContentDigest)>,
}

unsafe extern "C" fn compare_keys(context: usize, i: usize, j: usize) -> u32 {
    // SAFETY: the merge serializes access to its borrowed provider.
    let rows = unsafe { &*(context as *const Partition<'_>) };
    let (Some(a), Some(b)) = (rows.prior.get(i), rows.current.get(j)) else {
        return 0;
    };
    // Low bits identify the smaller key (both bits for equal keys).
    match a.id.cmp(&b.id) {
        std::cmp::Ordering::Less => 1,
        std::cmp::Ordering::Greater => 2,
        std::cmp::Ordering::Equal => 3 | (u32::from(a.content_digest == b.content_digest) << 2),
    }
}

unsafe extern "C" fn write_row(context: usize, kind: u32, i: usize, j: usize) -> u32 {
    // SAFETY: no other callback is active during this write.
    let rows = unsafe { &mut *(context as *mut Partition<'_>) };
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        match kind {
            1 => {
                let old = rows.prior.get(i)?;
                rows.deleted.push(ChangedCodeChunkV1 {
                    chunk_id: old.id.clone(),
                    prior_digest: Some(old.content_digest.clone()),
                    current_digest: None,
                });
            }
            2 | 4 => {
                let new = rows.current.get(j)?;
                rows.added_or_changed.push(ChangedCodeChunkV1 {
                    chunk_id: new.id.clone(),
                    prior_digest: if kind == 4 {
                        Some(rows.prior.get(i)?.content_digest.clone())
                    } else {
                        None
                    },
                    current_digest: Some(new.content_digest.clone()),
                });
            }
            3 => {
                let new = rows.current.get(j)?;
                rows.reused_pairs
                    .push((new.id.clone(), new.content_digest.clone()));
            }
            _ => return None,
        }
        Some(())
    }));
    u32::from(matches!(result, Ok(Some(()))))
}

fn plan_increment(
    prior: Option<&GenerationChunkManifestV1>,
    current: &GenerationChunkManifestV1,
    sharing: Option<(&ManifestDigest, u64)>,
) -> Result<ChangedCodeChunkSetV1, ChunkIncrementErrorV1> {
    if prior.is_some_and(|prior| prior.generation_id == current.generation_id) {
        return Err(ChunkIncrementErrorV1::SameGeneration);
    }

    let mut rows = Partition {
        prior: prior.map_or(&[], GenerationChunkManifestV1::chunks),
        current: current.chunks(),
        added_or_changed: Vec::new(),
        deleted: Vec::new(),
        reused_pairs: Vec::new(),
    };
    // SAFETY: Blood borrows the two sorted manifests synchronously. The
    // provider writes only to the domain output and retains no row pointers.
    let (reused, trap) = unsafe {
        let count = td_merge_chunks(
            rows.prior.len(),
            rows.current.len(),
            sharing.is_some(),
            &mut rows as *mut Partition<'_> as usize,
            compare_keys as *const () as usize,
            write_row as *const () as usize,
        );
        (count, blood_last_trap_code())
    };
    if trap != 0 || reused == u64::MAX {
        return Err(ChunkIncrementErrorV1::Table(format!(
            "chunk merge refused (trap {trap})"
        )));
    }
    let Partition {
        added_or_changed,
        deleted,
        reused_pairs,
        ..
    } = rows;
    let (reused_count, reused_digest) = match (prior, sharing) {
        (Some(parent), Some((digest, shared_files))) => {
            ChangedCodeChunkSetV1::seal_arc_shared_reused_partition(
                digest,
                &parent.generation_id,
                &current.generation_id,
                reused,
                shared_files,
            )
        }
        _ => ChangedCodeChunkSetV1::seal_reused_partition(&reused_pairs),
    }
    .map_err(|error| {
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
    use super::{ChunkIncrementErrorV1, GenerationChunkManifestV1};
    use crate::parallelism::{CodeIndexParallelismErrorV1, force_install_failure_for_test};
    use tracedecay_domain::CodeGenerationId;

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
}
