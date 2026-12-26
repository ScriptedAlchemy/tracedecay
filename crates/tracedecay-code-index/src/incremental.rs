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
    CodeSearchChunkV1, FileOccurrenceId, ManifestDigest,
};

use super::chunks::{ChunkingFailureV1, CodeFileChunksV1};
use super::generations::placeholder_digest;

/// Chunk-manifest construction and comparison failures.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum ChunkIncrementErrorV1 {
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
    chunks: Vec<Arc<CodeSearchChunkV1>>,
}

impl GenerationChunkManifestV1 {
    pub fn new(
        generation_id: CodeGenerationId,
        files: Vec<CodeFileChunksV1>,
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
        let mut chunks = Vec::with_capacity(capacity);
        let mut file_occurrences = BTreeSet::new();
        for file in files {
            let occurrence = file.document.file_occurrence_id;
            if !file_occurrences.insert(occurrence.clone()) {
                return Err(ChunkIncrementErrorV1::DuplicateFileOccurrence(occurrence));
            }
            chunks.extend(file.chunks);
        }
        crate::parallelism::install(|| chunks.par_sort_by(|left, right| left.id.cmp(&right.id)))?;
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

fn plan_increment(
    prior: Option<&GenerationChunkManifestV1>,
    current: &GenerationChunkManifestV1,
    sharing: Option<(&ManifestDigest, u64)>,
) -> Result<ChangedCodeChunkSetV1, ChunkIncrementErrorV1> {
    if prior.is_some_and(|prior| prior.generation_id == current.generation_id) {
        return Err(ChunkIncrementErrorV1::SameGeneration);
    }

    // Manifests already enforce sorted, unique chunk IDs. Merge those rows
    // directly instead of allocating and ordering a second copy of both keys.
    let mut previous = prior
        .into_iter()
        .flat_map(|manifest| &manifest.chunks)
        .peekable();
    let mut added_or_changed = Vec::new();
    let mut reused_pairs = Vec::new();

    let mut reused = 0_u64;
    let mut deleted = Vec::new();
    for chunk in &current.chunks {
        while let Some(removed) = previous.next_if(|prior| prior.id < chunk.id) {
            deleted.push(ChangedCodeChunkV1 {
                chunk_id: removed.id.clone(),
                prior_digest: Some(removed.content_digest.clone()),
                current_digest: None,
            });
        }
        let prior_digest = previous
            .next_if(|prior| prior.id == chunk.id)
            .map(|prior| &prior.content_digest);
        if prior_digest == Some(&chunk.content_digest) {
            reused += 1;
            if sharing.is_some() {
                continue;
            }
            reused_pairs.push((chunk.id.clone(), chunk.content_digest.clone()));
        } else {
            added_or_changed.push(ChangedCodeChunkV1 {
                chunk_id: chunk.id.clone(),
                prior_digest: prior_digest.cloned(),
                current_digest: Some(chunk.content_digest.clone()),
            });
        }
    }
    deleted.extend(previous.map(|removed| ChangedCodeChunkV1 {
        chunk_id: removed.id.clone(),
        prior_digest: Some(removed.content_digest.clone()),
        current_digest: None,
    }));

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
