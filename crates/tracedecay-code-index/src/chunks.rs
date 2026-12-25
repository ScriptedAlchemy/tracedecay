//! Deterministic chunker port (Plan 25, "Code-search chunk and projection
//! contract"): build the five-grain chunks and their parent/child hierarchy
//! from one extraction batch.
//!
//! Every eligible source byte is covered by a declared chunk or an
//! explicit unsupported/excluded range. Oversized bodies split on
//! deterministic structural boundaries; if none are available, fixed byte
//! windows with pinned size/overlap are used. Extractor enumeration order
//! and mutable line numbers cannot affect `CodeSearchChunkId`.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::{Arc, OnceLock},
};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracedecay_code_extraction::{
    CallableArityV1, ExtractedCallableArityV1, ExtractedCloneBodyV1, ExtractedGoMethodSetRowV1,
    ExtractedImportEvidenceV1, ExtractedTypeScriptTypeRowV1, ExtractionArtifactV1,
    ImportNamespaceV1, TypeScriptTypeRowV1, is_test_framework_call_signature,
};
use tracedecay_domain::{
    BoundedChunkText, CanonicalRelationEdgeV1, ChunkLogicalIdentityV1, ChunkerRevision,
    CodeGenerationId, CodeSearchChunkAnchorV1, CodeSearchChunkGrainV1, CodeSearchChunkId,
    CodeSearchChunkV1, ComplexityAnalysisV1, ContentDigest, ELIDED_CALL_TEXT, Edge,
    EdgeAuthorityV1, EdgeKind, ExactTechnicalTermKindV1, ExactTechnicalTermV1,
    ExtractionAdmittedChunkV1, FileIdentityDigest, FileOccurrenceId, LanguageDescriptorV1,
    MAX_CHUNK_TEXT_BYTES, Node, NodeKind, RelationEdgeKindV1, RepositoryId, SourceSpan,
    SymbolIdentityDigest, SymbolOccurrenceId, UnresolvedRef, ValidatedCodeFileV1, canonical_sha256,
    classify_technical_token, split_subtokens, technical_tokens,
};

use super::{
    extract::{ExtractedCodeFileV1, ExtractionCancellation},
    intake::BoundCodeFileV1,
    lineage::LineageSymbolRecordV1,
};
use crate::clones::{
    CloneBodyOccurrenceV1, ClonePayloadBuildContextV1, ClonePayloadBuildStatsV1,
    CodeIndexCloneBodyV1,
};
use crate::extract::{ExtractionBatchV1, ParseOutcomeV1};

mod artifacts;

pub use artifacts::{
    CodeFileIndexArtifactsV1, CodeIndexCallableArityV1, CodeIndexEdgeAbstentionReasonV1,
    CodeIndexEdgeAbstentionV1, CodeIndexGoMethodSetRowV1, CodeIndexImportEvidenceV1,
    CodeIndexTypeScriptTypeRowV1, CodeIndexUnresolvedReferenceV1,
};

/// Eligibility of one generation-bound file document for chunk production.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(tag = "eligibility", content = "reason", rename_all = "snake_case")]
pub enum CodeSearchEligibilityV1 {
    Eligible,
    /// Explicitly excluded; every excluded byte range is declared.
    Excluded {
        reason: String,
    },
    /// Partially eligible; unsupported ranges are declared evidence.
    Partial {
        reason: String,
    },
}

/// One generation-bound file manifest, the scheduling/checkpoint unit.
/// Chunks are the projection and receipt unit.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeSearchDocumentV1 {
    pub generation_id: CodeGenerationId,
    pub file_occurrence_id: FileOccurrenceId,
    pub content_digest: ContentDigest,
    pub eligibility: CodeSearchEligibilityV1,
    pub chunk_ids: Vec<CodeSearchChunkId>,
}

/// Chunker failures. Partial coverage is evidence, not an error; errors are
/// reserved for contract violations.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum ChunkingFailureV1 {
    #[error("the descriptor does not match the extraction batch language")]
    DescriptorMismatch,
    #[error("the extraction batch is not generation-consistent with the document")]
    GenerationMismatch,
    #[error("chunking was cancelled")]
    Cancelled,
    #[error("chunk identity inputs are not canonical: {0}")]
    NonCanonicalIdentity(crate::noncanonical::NonCanonicalCauseV1),
    /// A per-chunk unit panicked. Contained here so a later panic cannot
    /// unwind the join and drop an earlier typed failure, and so the panicked
    /// unit is named instead of aborting the sweep.
    #[error("chunk worker unit {index} panicked: {message}")]
    WorkerPanic { index: usize, message: String },
}

/// The chunks produced for one file: the generation-bound document manifest
/// plus its chunks in deterministic order (Plan 25).
///
/// Rows are `Arc`-shared so a published generation's per-file artifacts and
/// its flattened aggregate manifest hold the same allocations instead of two
/// owned copies of the corpus. Serialization is transparent: an `Arc` row
/// writes and reads exactly the bytes of the row itself.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeFileChunksV1 {
    pub document: CodeSearchDocumentV1,
    pub chunks: Vec<Arc<CodeSearchChunkV1>>,
}

/// Opaque capability proving the exact chunk bytes produced by one
/// parser-backed extraction. It has no public constructor.
///
/// ```compile_fail
/// use tracedecay_code_index::chunks::ExactExtractionAuthorityV1;
///
/// let _forged = ExactExtractionAuthorityV1::mint(&[]);
/// ```
#[derive(Clone, Debug)]
pub struct ExactExtractionAuthorityV1 {
    chunk_digests: BTreeMap<CodeSearchChunkId, MintedChunkAuthorityV1>,
}

/// One minted chunk: the row allocation the mint covered, and its canonical
/// digest once some admission has needed one.
///
/// Every production admission presents the very rows the authority was minted
/// from (a file's `artifacts.chunks` next to its `exact_authority`), so
/// re-digesting them proved nothing the mint had not already proved and cost
/// one canonical serialization plus SHA-256 per chunk per pass. A
/// `CodeSearchChunkV1` has no interior mutability and a shared `Arc` cannot be
/// written in place while this reference is live (`Arc::get_mut` refuses,
/// `Arc::make_mut` moves the value to a fresh allocation), so a row that is
/// still this allocation carries the minted bytes and allocation identity
/// alone admits it.
///
/// The digest is therefore what a row the authority did *not* mint, a fresh
/// allocation, a row minted elsewhere, a forgery, is compared against, and
/// only such a row makes the mint pay for one. Minting it up front cost a
/// corpus-scale digest sweep per generation for a comparison most rows never
/// reach. The minted row is held, not weakly referenced, so the digest stays
/// derivable for as long as the authority itself is: it is one more pointer to
/// an allocation the authority's own file artifacts already share.
#[derive(Clone, Debug)]
struct MintedChunkAuthorityV1 {
    minted_row: Arc<CodeSearchChunkV1>,
    digest: OnceLock<String>,
}

impl MintedChunkAuthorityV1 {
    /// The minted row's canonical digest, derived on the first admission that
    /// cannot settle on allocation identity and reused after that.
    fn digest(&self) -> Result<&str, ChunkingFailureV1> {
        if let Some(digest) = self.digest.get() {
            return Ok(digest);
        }
        let digest = canonical_digest(
            EXACT_EXTRACTION_AUTHORITY_SEPARATOR,
            self.minted_row.as_ref(),
        )?;
        Ok(self.digest.get_or_init(|| digest))
    }
}

/// One chunk re-admitted through parser-backed extraction authority.
///
/// ```compile_fail
/// use tracedecay_code_index::chunks::ExtractionAdmittedCodeSearchChunkV1;
///
/// let chunk = todo!();
/// let _forged = ExtractionAdmittedCodeSearchChunkV1 { chunk };
/// ```
#[derive(Clone, Debug)]
pub struct ExtractionAdmittedCodeSearchChunkV1 {
    chunk: Arc<CodeSearchChunkV1>,
}

impl ExtractionAdmittedCodeSearchChunkV1 {
    pub fn chunk(&self) -> &CodeSearchChunkV1 {
        &self.chunk
    }

    /// Consume the authority-bearing wrapper and return its admitted chunk.
    /// A row still shared with its generation is copied out; page-scale
    /// consumers hold a bounded number of rows at once.
    pub fn into_chunk(self) -> CodeSearchChunkV1 {
        Arc::try_unwrap(self.chunk).unwrap_or_else(|shared| (*shared).clone())
    }
}

// SAFETY: values are only created by `ExactExtractionAuthorityV1::admit`,
// after the parser-backed chunk digest has been validated.
unsafe impl ExtractionAdmittedChunkV1 for ExtractionAdmittedCodeSearchChunkV1 {
    fn into_admitted_chunk(self) -> CodeSearchChunkV1 {
        self.into_chunk()
    }
}

/// Run one chunk unit and turn a panic into that unit's typed failure.
///
/// The file fan-out already does this. A chunk panic that unwinds the join
/// drops every earlier `Result` the sweep had collected.
fn contain_chunk_unit<T>(
    index: usize,
    unit: impl FnOnce() -> Result<T, ChunkingFailureV1>,
) -> Result<T, ChunkingFailureV1> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(unit)).unwrap_or_else(|payload| {
        let message = match crate::parallelism::CodeIndexParallelismErrorV1::from_panic_payload(
            index, &*payload,
        ) {
            crate::parallelism::CodeIndexParallelismErrorV1::WorkerPanic { message, .. }
            | crate::parallelism::CodeIndexParallelismErrorV1::PoolBuild { message } => message,
        };
        Err(ChunkingFailureV1::WorkerPanic { index, message })
    })
}

/// Run `operation` over every chunk in input order. The first typed failure or
/// panic is returned without scheduling later units.
fn try_for_each_chunk_ordered<F>(
    chunks: &[Arc<CodeSearchChunkV1>],
    operation: F,
) -> Result<(), ChunkingFailureV1>
where
    F: Fn(&Arc<CodeSearchChunkV1>) -> Result<(), ChunkingFailureV1>,
{
    for (index, chunk) in chunks.iter().enumerate() {
        contain_chunk_unit(index, || operation(chunk))?;
    }
    Ok(())
}

impl ExactExtractionAuthorityV1 {
    /// Bytes this authority's map holds beyond the minted rows it shares with
    /// its file's chunks.
    pub(crate) fn retained_bytes(&self) -> usize {
        let owned = self
            .chunk_digests
            .iter()
            .fold(0_usize, |bytes, (id, minted)| {
                bytes
                    .saturating_add(id.as_str().len())
                    .saturating_add(minted.digest.get().map_or(0, String::capacity))
            });
        crate::production::resident_bytes::btree_bytes(
            self.chunk_digests.len(),
            std::mem::size_of::<(CodeSearchChunkId, MintedChunkAuthorityV1)>(),
        )
        .saturating_add(owned)
    }

    fn mint(chunks: &[Arc<CodeSearchChunkV1>]) -> Self {
        Self {
            chunk_digests: chunks
                .iter()
                .map(|chunk| {
                    (
                        chunk.id.clone(),
                        MintedChunkAuthorityV1 {
                            minted_row: Arc::clone(chunk),
                            digest: OnceLock::new(),
                        },
                    )
                })
                .collect(),
        }
    }

    #[cfg(test)]
    fn digests(&self) -> Result<BTreeMap<CodeSearchChunkId, String>, ChunkingFailureV1> {
        self.chunk_digests
            .iter()
            .map(|(id, minted)| Ok((id.clone(), minted.digest()?.to_owned())))
            .collect()
    }

    /// Reconstruct parser-backed exact admission from a sealed file artifact.
    ///
    /// The durable generation decoder validates the complete extraction,
    /// chunk, manifest, receipt, and capability graph before exposing this
    /// authority. Recomputing digests here avoids persisting forgeable
    /// authority internals; the sealed rows themselves are then admitted by
    /// allocation identity (see [`MintedChunkAuthorityV1`]), so the mint is
    /// the one digest pass a restored file pays.
    ///
    /// ```compile_fail
    /// use tracedecay_code_index::chunks::ExactExtractionAuthorityV1;
    ///
    /// let sealed_chunks = todo!();
    /// let _forged = ExactExtractionAuthorityV1::restore(sealed_chunks);
    /// ```
    pub(crate) fn restore(chunks: &CodeFileChunksV1) -> Result<Self, ChunkingFailureV1> {
        chunks.validate()?;
        Ok(Self::mint(&chunks.chunks))
    }

    fn validate_chunk(&self, chunk: &Arc<CodeSearchChunkV1>) -> Result<(), ChunkingFailureV1> {
        chunk.validate().map_err(|error| {
            ChunkingFailureV1::NonCanonicalIdentity(crate::noncanonical::noncanonical_from_domain(
                error,
            ))
        })?;
        let mismatch = || {
            ChunkingFailureV1::NonCanonicalIdentity(crate::noncanonical::NonCanonicalCauseV1::new(
                crate::noncanonical::NonCanonicalReasonCodeV1::ExactAuthorityMismatch,
            ))
        };
        let minted = self.chunk_digests.get(&chunk.id).ok_or_else(mismatch)?;
        if Arc::ptr_eq(&minted.minted_row, chunk) {
            return Ok(());
        }
        if canonical_digest(EXACT_EXTRACTION_AUTHORITY_SEPARATOR, chunk.as_ref())?
            != minted.digest()?
        {
            return Err(mismatch());
        }
        Ok(())
    }

    pub(crate) fn validate_all(
        &self,
        chunks: &[Arc<CodeSearchChunkV1>],
    ) -> Result<(), ChunkingFailureV1> {
        if chunks.len() != self.chunk_digests.len() {
            return Err(ChunkingFailureV1::NonCanonicalIdentity(
                crate::noncanonical::NonCanonicalCauseV1::new(
                    crate::noncanonical::NonCanonicalReasonCodeV1::ExactAuthoritySetMismatch,
                ),
            ));
        }
        let mut seen = BTreeSet::new();
        let repeated_at = chunks
            .iter()
            .position(|chunk| !seen.insert(&chunk.id))
            .unwrap_or(chunks.len());
        // The sequential sweep stopped at the first repeated identity, so only
        // the chunks ahead of it were ever digest-checked.
        try_for_each_chunk_ordered(&chunks[..repeated_at], |chunk| self.validate_chunk(chunk))?;
        if repeated_at < chunks.len() {
            return Err(ChunkingFailureV1::NonCanonicalIdentity(
                crate::noncanonical::NonCanonicalCauseV1::new(
                    crate::noncanonical::NonCanonicalReasonCodeV1::ExactAuthorityDuplicateIdentity,
                ),
            ));
        }
        Ok(())
    }

    pub fn admit(
        &self,
        chunk: Arc<CodeSearchChunkV1>,
    ) -> Result<ExtractionAdmittedCodeSearchChunkV1, ChunkingFailureV1> {
        self.validate_chunk(&chunk)?;
        Ok(ExtractionAdmittedCodeSearchChunkV1 { chunk })
    }

    pub fn admit_all(
        &self,
        chunks: Vec<Arc<CodeSearchChunkV1>>,
    ) -> Result<Vec<ExtractionAdmittedCodeSearchChunkV1>, ChunkingFailureV1> {
        chunks
            .into_iter()
            .enumerate()
            .map(|(index, chunk)| contain_chunk_unit(index, || self.admit(chunk)))
            .collect()
    }

    /// Rebind an exact authority only after every prior parser-backed chunk
    /// has been verified and the carried chunks preserve logical identity and
    /// content digest. This is the restart/incremental bridge for the
    /// non-demotable exact and lexical lanes.
    pub fn rematerialize_for_generation(
        &self,
        prior: &CodeFileChunksV1,
        current: &CodeFileChunksV1,
    ) -> Result<Self, ChunkingFailureV1> {
        prior.validate()?;
        current.validate()?;
        if prior.chunks.len() != current.chunks.len()
            || prior
                .chunks
                .iter()
                .zip(&current.chunks)
                .any(|(prior, current)| {
                    prior.id != current.id || prior.content_digest != current.content_digest
                })
        {
            return Err(ChunkingFailureV1::NonCanonicalIdentity(
                crate::noncanonical::NonCanonicalCauseV1::new(
                    crate::noncanonical::NonCanonicalReasonCodeV1::ExactAuthorityCarryChanged,
                ),
            ));
        }
        self.validate_all(&prior.chunks)?;
        Ok(Self::mint(&current.chunks))
    }
}

impl CodeFileChunksV1 {
    /// Validate the generation/file binding and canonical document membership
    /// of one chunker result before it can cross the publication boundary.
    pub fn validate(&self) -> Result<(), ChunkingFailureV1> {
        self.document.generation_id.validate().map_err(|error| {
            ChunkingFailureV1::NonCanonicalIdentity(crate::noncanonical::noncanonical_from_domain(
                error,
            ))
        })?;
        self.document
            .file_occurrence_id
            .validate()
            .map_err(|error| {
                ChunkingFailureV1::NonCanonicalIdentity(
                    crate::noncanonical::noncanonical_from_domain(error),
                )
            })?;
        self.document.content_digest.validate().map_err(|error| {
            ChunkingFailureV1::NonCanonicalIdentity(crate::noncanonical::noncanonical_from_domain(
                error,
            ))
        })?;

        if self.document.chunk_ids.len() != self.chunks.len()
            || self
                .document
                .chunk_ids
                .iter()
                .zip(&self.chunks)
                .any(|(document_id, chunk)| document_id != &chunk.id)
        {
            return Err(ChunkingFailureV1::NonCanonicalIdentity(
                crate::noncanonical::NonCanonicalCauseV1::new(
                    crate::noncanonical::NonCanonicalReasonCodeV1::DocumentChunkMembershipMismatch,
                ),
            ));
        }
        try_for_each_chunk_ordered(&self.chunks, |chunk| {
            if chunk.anchor.generation_id != self.document.generation_id
                || chunk.anchor.file_occurrence_id != self.document.file_occurrence_id
            {
                return Err(ChunkingFailureV1::GenerationMismatch);
            }
            chunk.validate().map_err(|error| {
                ChunkingFailureV1::NonCanonicalIdentity(
                    crate::noncanonical::noncanonical_from_domain(error),
                )
            })
        })
    }

    /// Rebind carried-forward chunks to their next generation without
    /// changing logical chunk identity or content evidence.
    pub(crate) fn rematerialize_for_generation(
        &self,
        generation_id: CodeGenerationId,
        file_occurrence_id: FileOccurrenceId,
        occurrences: &BTreeMap<SymbolOccurrenceId, SymbolOccurrenceId>,
    ) -> Result<Self, ChunkingFailureV1> {
        self.validate()?;
        if self.document.generation_id == generation_id
            && self.document.file_occurrence_id == file_occurrence_id
        {
            return Ok(self.clone());
        }

        let mut rematerialized = self.clone();
        rematerialized.document.generation_id = generation_id.clone();
        rematerialized.document.file_occurrence_id = file_occurrence_id.clone();

        for chunk in &mut rematerialized.chunks {
            // Carried rows are shared with the prior generation; rebinding
            // writes into this generation's own copy.
            let chunk = Arc::make_mut(chunk);
            chunk.anchor.generation_id = generation_id.clone();
            chunk.anchor.file_occurrence_id = file_occurrence_id.clone();
            if let Some(prior_occurrence) = chunk.anchor.symbol_occurrence_id.clone() {
                let current_occurrence =
                    occurrences.get(&prior_occurrence).cloned().ok_or_else(|| {
                        ChunkingFailureV1::NonCanonicalIdentity(
                            crate::noncanonical::NonCanonicalCauseV1::new(
                                crate::noncanonical::NonCanonicalReasonCodeV1::CarriedChunkMissingSymbol,
                            ),
                        )
                    })?;
                chunk.anchor.symbol_occurrence_id = Some(current_occurrence.clone());
                for term in &mut chunk.exact_terms {
                    if term.kind() == ExactTechnicalTermKindV1::WholeSymbol {
                        term.rebind_symbol_occurrence(current_occurrence.clone())
                            .map_err(|error| {
                                ChunkingFailureV1::NonCanonicalIdentity(
                                    crate::noncanonical::noncanonical_from_domain(error),
                                )
                            })?;
                    }
                }
            }
        }

        rematerialized.validate()?;
        Ok(rematerialized)
    }
}

pub use super::intake::content_digest;

/// Pinned fallback window size for oversized regions with no usable
/// structural boundary.
pub const FALLBACK_WINDOW_BYTES: u64 = 16 * 1024;

/// Pinned fallback window overlap.
pub const FALLBACK_WINDOW_OVERLAP_BYTES: u64 = 1024;

/// Domain separator for chunk logical identity digests.
pub const CHUNK_IDENTITY_SEPARATOR: &str = "tracedecay.code-search-chunk-id.v1";

/// Domain separator for file logical identity digests.
pub const FILE_IDENTITY_SEPARATOR: &str = "tracedecay.code-file-identity.v1";

/// Domain separator for symbol logical identity digests.
pub const SYMBOL_IDENTITY_SEPARATOR: &str = "tracedecay.code-symbol-identity.v1";

/// Domain separator for symbol occurrence identity digests.
pub const SYMBOL_OCCURRENCE_SEPARATOR: &str = "tracedecay.code-symbol-occurrence.v1";

/// Domain separator for parser-backed exact extraction authority.
pub const EXACT_EXTRACTION_AUTHORITY_SEPARATOR: &str = "tracedecay.exact-extraction-authority.v1";

/// The deterministic five-grain chunker.
///
/// [`Self::index_file_with_authority_from_extraction`] consumes the exact
/// parser rows that produced the extraction evidence, so chunking
/// never re-parses. Batch, descriptor, and file identity are validated before
/// structural work.
///
/// Construct one chunker per generation: generation identity, repository
/// identity and chunker revision are
/// pinned at construction.
pub struct DeterministicCodeChunker {
    generation_id: CodeGenerationId,
    repository: RepositoryId,
    chunker_revision: ChunkerRevision,
}

impl DeterministicCodeChunker {
    /// Create a chunker bound to one generation.
    pub fn new(
        generation_id: CodeGenerationId,
        repository: RepositoryId,
        chunker_revision: ChunkerRevision,
    ) -> Self {
        Self {
            generation_id,
            repository,
            chunker_revision,
        }
    }

    /// The generation this chunker is bound to.
    pub fn generation_id(&self) -> &CodeGenerationId {
        &self.generation_id
    }

    /// Index one file from the parser rows that produced its extraction batch.
    /// The opaque output type prevents callers from pairing a batch with rows
    /// from a different parse.
    #[tracing::instrument(name = "code_index.chunk.index_file", level = "trace", skip_all)]
    pub fn index_file_with_authority_from_extraction(
        &self,
        file: &BoundCodeFileV1,
        extraction: &ExtractedCodeFileV1,
        descriptor: &LanguageDescriptorV1,
        cancellation: &dyn ExtractionCancellation,
    ) -> Result<(CodeFileIndexArtifactsV1, ExactExtractionAuthorityV1), ChunkingFailureV1> {
        let (artifacts, authority, _) = self.index_file_with_authority_from_extraction_reusing(
            file,
            extraction,
            descriptor,
            cancellation,
            None,
        )?;
        Ok((artifacts, authority))
    }

    pub(crate) fn index_file_with_authority_from_extraction_reusing(
        &self,
        file: &BoundCodeFileV1,
        extraction: &ExtractedCodeFileV1,
        descriptor: &LanguageDescriptorV1,
        cancellation: &dyn ExtractionCancellation,
        prior_clone_bodies: Option<&[CodeIndexCloneBodyV1]>,
    ) -> Result<
        (
            CodeFileIndexArtifactsV1,
            ExactExtractionAuthorityV1,
            ClonePayloadBuildStatsV1,
        ),
        ChunkingFailureV1,
    > {
        let mut clone_build = ClonePayloadBuildContextV1::new(prior_clone_bodies);
        let result = self.build_file_artifacts_with_parse(
            file,
            extraction.batch(),
            descriptor,
            extraction.parse_artifact(),
            cancellation,
            &mut clone_build,
        )?;
        let authority = {
            let _span = tracing::trace_span!("code_index.chunk.mint_authority").entered();
            ExactExtractionAuthorityV1::mint(&result.chunks.chunks)
        };
        Ok((result, authority, clone_build.stats()))
    }

    fn file_identity(&self, logical_path: &str) -> Result<FileIdentityDigest, ChunkingFailureV1> {
        code_file_identity(self.repository.as_str(), logical_path)
    }

    fn chunk_id(
        &self,
        file_identity: &FileIdentityDigest,
        symbol_identity: Option<&SymbolIdentityDigest>,
        grain: CodeSearchChunkGrainV1,
        split_path: Vec<u32>,
    ) -> Result<CodeSearchChunkId, ChunkingFailureV1> {
        code_chunk_id(ChunkLogicalIdentityV1 {
            repository: self.repository.clone(),
            file_identity: file_identity.clone(),
            symbol_identity: symbol_identity.cloned(),
            grain,
            split_path,
            chunker_revision: self.chunker_revision.clone(),
        })
    }
}

/// The one authority for the logical chunk identity → chunk id binding.
/// Chunk planning mints ids through it, and sealed segments recompute the
/// ids they omit here so the recipe cannot fork.
pub(crate) fn code_chunk_id(
    identity: ChunkLogicalIdentityV1,
) -> Result<CodeSearchChunkId, ChunkingFailureV1> {
    let digest = canonical_digest(CHUNK_IDENTITY_SEPARATOR, &identity)?;
    CodeSearchChunkId::new(format!("chunk.v1.{digest}")).map_err(|error| {
        ChunkingFailureV1::NonCanonicalIdentity(crate::noncanonical::noncanonical_from_domain(
            error,
        ))
    })
}

/// The one authority for the `(repository, logical path)` → file identity
/// digest binding. Chunk planning mints identities through it, and readers
/// that must map a stored [`FileIdentityDigest`] back to a snapshot file
/// (e.g. generation-bound search display metadata) recompute it here so the
/// recipe cannot fork.
pub fn code_file_identity(
    repository: &str,
    logical_path: &str,
) -> Result<FileIdentityDigest, ChunkingFailureV1> {
    canonical_digest(FILE_IDENTITY_SEPARATOR, &(repository, logical_path)).map(|digest| {
        FileIdentityDigest::new(digest).expect("canonical digest is a valid identity digest")
    })
}

/// Canonical, domain-separated SHA-256 of a serializable payload, returned as
/// the bare `sha256:<hex>` string for identity/digest newtype construction.
fn canonical_digest<T: serde::Serialize>(
    separator: &'static str,
    payload: &T,
) -> Result<String, ChunkingFailureV1> {
    canonical_sha256(&(separator, payload))
        .map(|digest| digest.as_str().to_owned())
        .map_err(|error| {
            ChunkingFailureV1::NonCanonicalIdentity(crate::noncanonical::noncanonical_from_domain(
                error,
            ))
        })
}

pub(crate) fn symbol_occurrence_id(
    file_occurrence_id: &FileOccurrenceId,
    identity: &SymbolIdentityDigest,
) -> Result<SymbolOccurrenceId, ChunkingFailureV1> {
    canonical_digest(
        SYMBOL_OCCURRENCE_SEPARATOR,
        &(file_occurrence_id.as_str(), identity.as_str()),
    )
    .and_then(|digest| {
        SymbolOccurrenceId::new(format!("symbol.v1.{digest}")).map_err(|error| {
            ChunkingFailureV1::NonCanonicalIdentity(crate::noncanonical::noncanonical_from_domain(
                error,
            ))
        })
    })
}

/// Kinds whose nodes never become symbol chunks: imports, preprocessor
/// lines, annotations, and other non-symbol structure. Every other kind is a
/// symbol grain candidate.
fn is_symbol_kind(kind: &NodeKind) -> bool {
    !matches!(
        kind,
        NodeKind::File
            | NodeKind::Use
            | NodeKind::Include
            | NodeKind::PreprocessorDef
            | NodeKind::GenericParam
            | NodeKind::Annotation
            | NodeKind::StructTag
            | NodeKind::Export
            | NodeKind::Decorator
    )
}

/// One extracted symbol reduced to chunk-relevant, identity-stable facts.
struct SymbolRow {
    node_id: String,
    span: SourceSpan,
    name: String,
    qualified_name: String,
    kind: String,
    visibility: String,
    branches: u32,
    loops: u32,
    max_nesting: u32,
    complexity_analysis: ComplexityAnalysisV1,
    line_span: u32,
    start_line: u32,
    signature: Option<String>,
    docstring: Option<String>,
    is_async: bool,
    derives: Vec<String>,
    skip_test_coverage: bool,
    parent: Option<usize>,
    identity: SymbolIdentityDigest,
    occurrence: SymbolOccurrenceId,
    /// The declared parameter list, where the extractor records one.
    arity: Option<CallableArityV1>,
}

/// Attach each extracted parameter list to its symbol row and return them by
/// symbol occurrence, canonically ordered. A row whose node id is not unique
/// gets none.
fn bind_callable_arities(
    extracted: &[ExtractedCallableArityV1],
    symbols: &mut [SymbolRow],
) -> Vec<CodeIndexCallableArityV1> {
    let by_node_id = extracted
        .iter()
        .map(|row| (row.node_id.as_str(), row.arity))
        .collect::<HashMap<_, _>>();
    let mut rows_per_node_id = HashMap::<&str, usize>::new();
    for symbol in symbols.iter() {
        *rows_per_node_id.entry(symbol.node_id.as_str()).or_default() += 1;
    }
    let unique = symbols
        .iter()
        .map(|symbol| rows_per_node_id[symbol.node_id.as_str()] == 1)
        .collect::<Vec<_>>();
    let mut bound = Vec::new();
    for (symbol, unique) in symbols.iter_mut().zip(unique) {
        if let Some(arity) = by_node_id.get(symbol.node_id.as_str()).filter(|_| unique) {
            symbol.arity = Some(*arity);
            bound.push(CodeIndexCallableArityV1 {
                occurrence: symbol.occurrence.clone(),
                arity: *arity,
            });
        }
    }
    bound.sort();
    bound
}

/// Bind each extracted Go method-set row to the unique symbol row with its
/// node id; a row whose node id binds to zero or several symbols is dropped.
fn bind_go_method_sets(
    extracted: &[ExtractedGoMethodSetRowV1],
    symbols: &[SymbolRow],
) -> Vec<CodeIndexGoMethodSetRowV1> {
    let mut by_node_id = HashMap::<&str, Option<&SymbolRow>>::new();
    for symbol in symbols {
        by_node_id
            .entry(symbol.node_id.as_str())
            .and_modify(|unique| *unique = None)
            .or_insert(Some(symbol));
    }
    let mut bound = extracted
        .iter()
        .filter_map(|row| {
            let symbol = (*by_node_id.get(row.node_id.as_str())?)?;
            Some(CodeIndexGoMethodSetRowV1 {
                occurrence: symbol.occurrence.clone(),
                span: symbol.span,
                row: row.row.clone(),
            })
        })
        .collect::<Vec<_>>();
    bound.sort();
    bound
}

fn bind_typescript_types(
    extracted: &[ExtractedTypeScriptTypeRowV1],
    symbols: &[SymbolRow],
) -> Vec<CodeIndexTypeScriptTypeRowV1> {
    let mut by_node_id = HashMap::<&str, Option<&SymbolRow>>::new();
    for symbol in symbols {
        by_node_id
            .entry(&symbol.node_id)
            .and_modify(|row| *row = None)
            .or_insert(Some(symbol));
    }
    let mut bound = extracted
        .iter()
        .filter_map(|row| {
            let symbol = (*by_node_id.get(row.node_id.as_str())?)?;
            if matches!(&row.row, TypeScriptTypeRowV1::ReceiverCall { span, .. }
            if span.start_byte < symbol.span.start_byte || span.end_byte > symbol.span.end_byte)
            {
                return None;
            }
            Some(CodeIndexTypeScriptTypeRowV1 {
                occurrence: symbol.occurrence.clone(),
                row: row.row.clone(),
            })
        })
        .collect::<Vec<_>>();
    bound.sort();
    bound.dedup();
    bound
}

fn bind_clone_bodies(
    extracted: &[ExtractedCloneBodyV1],
    symbols: &[SymbolRow],
    file: &ValidatedCodeFileV1,
    authority: &crate::intake::BoundCodeFileAuthorityV1,
    batch: &ExtractionBatchV1,
    clone_build: &mut ClonePayloadBuildContextV1<'_>,
) -> Result<Vec<CodeIndexCloneBodyV1>, ChunkingFailureV1> {
    let mut occurrences = HashMap::with_capacity(symbols.len());
    for symbol in symbols {
        if occurrences
            .insert(symbol.node_id.as_str(), &symbol.occurrence)
            .is_some()
        {
            return Err(ChunkingFailureV1::NonCanonicalIdentity(
                crate::noncanonical::NonCanonicalCauseV1::new(
                    crate::noncanonical::NonCanonicalReasonCodeV1::DuplicateParserNodeId,
                ),
            ));
        }
    }
    let mut bound = Vec::with_capacity(extracted.len());
    for body in extracted {
        let symbol_occurrence_id = occurrences
            .get(body.symbol_occurrence_id.as_str())
            .ok_or_else(|| {
                ChunkingFailureV1::NonCanonicalIdentity(crate::noncanonical::NonCanonicalCauseV1::new(crate::noncanonical::NonCanonicalReasonCodeV1::CloneBodyNotBoundToIndexedSymbol))
            })?;
        let payload = clone_build.payload(body).map_err(|error| {
            ChunkingFailureV1::NonCanonicalIdentity(crate::noncanonical::noncanonical_detail(
                crate::noncanonical::NonCanonicalReasonCodeV1::CloneBodyPayloadNotCanonical,
                error,
            ))
        })?;
        bound.push(CodeIndexCloneBodyV1 {
            occurrence: CloneBodyOccurrenceV1 {
                project_id: authority.project_id.clone(),
                repository_id: authority.repository_id.clone(),
                worktree_id: None,
                source_generation: batch.generation_id.clone(),
                snapshot_digest: file.snapshot_digest.clone(),
                symbol_occurrence_id: (*symbol_occurrence_id).clone(),
                path: body.logical_path.clone(),
                body_span: body.body_span,
                payload_digest: payload.payload_digest.clone(),
                eligibility: body.eligibility,
            },
            payload,
        });
    }
    Ok(bound)
}

/// Byte offset of one line start for every line in the source.
fn line_offsets(bytes: &[u8]) -> Vec<u64> {
    let mut offsets = vec![0u64];
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'\n' {
            offsets.push(index as u64 + 1);
        }
    }
    offsets
}

/// Convert a tree-sitter row/column to a clamped byte offset.
fn byte_offset(offsets: &[u64], len: u64, row: u32, column: u32) -> u64 {
    let base = offsets.get(row as usize).copied().unwrap_or(len);
    base.saturating_add(u64::from(column)).min(len)
}

/// Snap an offset down to the nearest UTF-8 char boundary.
pub(crate) fn snap_down(source: &str, mut offset: usize) -> usize {
    let len = source.len();
    if offset > len {
        offset = len;
    }
    while offset > 0 && !source.is_char_boundary(offset) {
        offset -= 1;
    }
    offset
}

/// Pinned fallback windows over `[start, end)`. Each window is
/// `(absolute_start, len)`; consecutive windows overlap by
/// `FALLBACK_WINDOW_OVERLAP_BYTES` and the union covers the whole region.
fn fallback_windows(source: &str, start: u64, end: u64) -> Vec<(u64, u64)> {
    debug_assert!(start <= end);
    if end - start <= MAX_CHUNK_TEXT_BYTES as u64 {
        return vec![(start, end - start)];
    }
    let step = FALLBACK_WINDOW_BYTES - FALLBACK_WINDOW_OVERLAP_BYTES;
    let mut windows = Vec::new();
    let mut cursor = start;
    loop {
        let raw_end = (cursor + FALLBACK_WINDOW_BYTES).min(end);
        // Snap to a char boundary, but never produce an empty window: the
        // remainder of the region is always taken by the final window.
        let mut window_end = snap_down(source, raw_end as usize) as u64;
        if window_end <= cursor {
            window_end = raw_end;
        }
        windows.push((cursor, window_end - cursor));
        if window_end >= end {
            break;
        }
        let next = snap_down(source, (cursor + step) as usize) as u64;
        cursor = if next > cursor { next } else { window_end };
    }
    windows
}

/// Encode a fallback window's split path as the pinned window start/size
/// relative to the enclosing region base (Plan 25).
fn window_split_path(base: u64, window: (u64, u64)) -> Vec<u32> {
    vec![
        u32::try_from(window.0 - base).unwrap_or(u32::MAX),
        u32::try_from(window.1).unwrap_or(u32::MAX),
    ]
}

/// Structural split of one oversized body at its member boundaries:
/// deterministic segments `[start, c0), [c0, c1), ..., [cn, end)`.
fn structural_segments(body: SourceSpan, mut member_starts: Vec<u64>) -> Vec<(u64, u64)> {
    member_starts.retain(|start| *start > body.start_byte && *start < body.end_byte);
    member_starts.sort_unstable();
    member_starts.dedup();
    let mut segments = Vec::new();
    let mut cursor = body.start_byte;
    for point in member_starts {
        if point > cursor {
            segments.push((cursor, point - cursor));
            cursor = point;
        }
    }
    if body.end_byte > cursor {
        segments.push((cursor, body.end_byte - cursor));
    }
    segments
}

/// Exact technical terms and language-profiled subtokens for one chunk's
/// source text (Plan 25: whole exact terms and subtokens are distinct
/// fields; this is extraction evidence only).
fn classify_chunk_text(text: &str, base_offset: u64) -> (Vec<ExactTechnicalTermV1>, Vec<String>) {
    let mut terms = Vec::new();
    let mut seen_terms = BTreeSet::new();
    let mut subtokens = Vec::new();
    let mut seen_subtokens = BTreeSet::new();

    for (start, token) in technical_tokens(text) {
        let span = SourceSpan {
            start_byte: base_offset + start as u64,
            end_byte: base_offset + (start + token.len()) as u64,
        };
        for subtoken in split_subtokens(token) {
            if !seen_subtokens.contains(subtoken.as_str()) {
                seen_subtokens.insert(subtoken.clone());
                subtokens.push(subtoken);
            }
        }
        if let Some(kind) = classify_technical_token(token) {
            mint_exact_term(&mut terms, &mut seen_terms, kind, token.as_bytes(), span);
        }
    }
    let mut line_start = 0usize;
    for line in text.split_inclusive('\n') {
        let line_without_newline = line.strip_suffix('\n').unwrap_or(line);
        if !line_has_ascii_error_marker(line_without_newline) {
            line_start += line.len();
            continue;
        }
        let lowercase = line_without_newline.to_ascii_lowercase();
        let marker = [
            (
                "compiler error:",
                ExactTechnicalTermKindV1::CompilerErrorText,
            ),
            ("runtime error:", ExactTechnicalTermKindV1::RuntimeErrorText),
            ("panic:", ExactTechnicalTermKindV1::RuntimeErrorText),
        ]
        .into_iter()
        .find_map(|(marker, kind)| {
            lowercase
                .find(marker)
                .map(|start| (start, marker.len(), kind))
        });
        if let Some((marker_start, marker_len, kind)) = marker {
            let mut start = marker_start + marker_len;
            while line_without_newline[start..]
                .chars()
                .next()
                .is_some_and(char::is_whitespace)
            {
                start += line_without_newline[start..]
                    .chars()
                    .next()
                    .expect("whitespace was present")
                    .len_utf8();
            }
            let end = line_without_newline.trim_end().len();
            if start < end {
                let original = &line_without_newline.as_bytes()[start..end];
                mint_exact_term(
                    &mut terms,
                    &mut seen_terms,
                    kind,
                    original,
                    SourceSpan {
                        start_byte: base_offset + (line_start + start) as u64,
                        end_byte: base_offset + (line_start + end) as u64,
                    },
                );
            }
        }
        line_start += line.len();
    }
    terms.sort_by(|left, right| {
        (
            left.span().start_byte,
            left.span().end_byte,
            left.kind(),
            left.canonical_bytes(),
            left.original_bytes(),
        )
            .cmp(&(
                right.span().start_byte,
                right.span().end_byte,
                right.kind(),
                right.canonical_bytes(),
                right.original_bytes(),
            ))
    });
    (terms, subtokens)
}

fn line_has_ascii_error_marker(line: &str) -> bool {
    const MARKERS: [&[u8]; 3] = [b"compiler error:", b"runtime error:", b"panic:"];
    let bytes = line.as_bytes();
    MARKERS.iter().any(|marker| {
        bytes
            .windows(marker.len())
            .any(|window| window.eq_ignore_ascii_case(marker))
    })
}

/// Mint a whole technical term only after a type-specific recognizer has
/// established its syntax. Subtokens intentionally remain broader evidence.
fn mint_exact_term(
    terms: &mut Vec<ExactTechnicalTermV1>,
    seen_terms: &mut BTreeSet<(ExactTechnicalTermKindV1, Vec<u8>)>,
    kind: ExactTechnicalTermKindV1,
    original_bytes: &[u8],
    span: SourceSpan,
) {
    let term = if matches!(
        kind,
        ExactTechnicalTermKindV1::CompilerErrorText | ExactTechnicalTermKindV1::RuntimeErrorText
    ) {
        ExactTechnicalTermV1::untrusted_contextual_text_candidate(
            kind,
            original_bytes.to_vec(),
            span,
        )
    } else {
        ExactTechnicalTermV1::technical(kind, original_bytes.to_vec(), span)
    };
    if let Ok(term) = term
        && seen_terms.insert((kind, term.canonical_bytes().to_vec()))
    {
        terms.push(term);
    }
}

fn symbol_name_span(source: &str, symbol: &SymbolRow) -> Option<SourceSpan> {
    if symbol.name.is_empty() {
        return None;
    }
    let start = usize::try_from(symbol.span.start_byte).ok()?;
    let end = usize::try_from(symbol.span.end_byte).ok()?;
    let body = source.get(start..end)?;
    let is_identifier = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    body.match_indices(&symbol.name)
        .find_map(|(relative, name)| {
            let before = relative
                .checked_sub(1)
                .and_then(|index| body.as_bytes().get(index))
                .copied();
            let after = body.as_bytes().get(relative + name.len()).copied();
            if before.is_some_and(is_identifier) || after.is_some_and(is_identifier) {
                return None;
            }
            Some(SourceSpan {
                start_byte: symbol.span.start_byte + relative as u64,
                end_byte: symbol.span.start_byte + (relative + name.len()) as u64,
            })
        })
}

/// One not-yet-identified chunk: everything except the id, digest, ordinal,
/// and parent id, which are assigned during canonical materialization.
struct PendingChunk {
    grain: CodeSearchChunkGrainV1,
    symbol: Option<usize>,
    split_path: Vec<u32>,
    span: SourceSpan,
    /// `(symbol index, split path)` identifying the parent chunk.
    parent: Option<(usize, Vec<u32>)>,
}

impl DeterministicCodeChunker {
    #[allow(clippy::too_many_arguments)]
    fn build_file_artifacts_with_parse(
        &self,
        file: &BoundCodeFileV1,
        batch: &ExtractionBatchV1,
        descriptor: &LanguageDescriptorV1,
        parse_artifact: &ExtractionArtifactV1,
        cancellation: &dyn ExtractionCancellation,
        clone_build: &mut ClonePayloadBuildContextV1<'_>,
    ) -> Result<CodeFileIndexArtifactsV1, ChunkingFailureV1> {
        if cancellation.is_cancelled() {
            return Err(ChunkingFailureV1::Cancelled);
        }
        let authority = file.authority();
        let file = file.validated_file();
        if batch.language != descriptor.language
            || batch.descriptor_revision != descriptor.descriptor_revision
            || batch.grammar_revision != descriptor.grammar_revision
            || batch.extractor_revision != descriptor.extractor_revision
        {
            return Err(ChunkingFailureV1::DescriptorMismatch);
        }
        if batch.file_occurrence_id != file.file.file_occurrence_id
            || batch.content_digest != file.file.content_digest
            || batch.generation_id != self.generation_id
            || file.generation_id != self.generation_id
        {
            return Err(ChunkingFailureV1::GenerationMismatch);
        }

        let partial_reason = match &batch.parse_outcome {
            ParseOutcomeV1::Complete => String::new(),
            ParseOutcomeV1::Partial { reason } | ParseOutcomeV1::NotRead { reason } => {
                reason.clone()
            }
        };
        self.build_partial_artifacts(
            file,
            authority,
            batch,
            descriptor,
            parse_artifact,
            cancellation,
            partial_reason,
            clone_build,
        )
    }

    /// Shared complete/partial chunk production. `partial_reason` is empty
    /// for complete parses.
    #[allow(clippy::too_many_arguments)]
    fn build_partial_artifacts(
        &self,
        file: &ValidatedCodeFileV1,
        authority: &crate::intake::BoundCodeFileAuthorityV1,
        batch: &ExtractionBatchV1,
        descriptor: &LanguageDescriptorV1,
        artifact: &ExtractionArtifactV1,
        cancellation: &dyn ExtractionCancellation,
        partial_reason: String,
        clone_build: &mut ClonePayloadBuildContextV1<'_>,
    ) -> Result<CodeFileIndexArtifactsV1, ChunkingFailureV1> {
        let full_source = std::str::from_utf8(&file.source_bytes).map_err(|error| {
            ChunkingFailureV1::NonCanonicalIdentity(
                crate::noncanonical::NonCanonicalCauseV1::new(
                    crate::noncanonical::NonCanonicalReasonCodeV1::SourceBytesNotUtf8,
                )
                .with(
                    crate::noncanonical::NonCanonicalDetailKeyV1::Error,
                    error.to_string(),
                ),
            )
        })?;
        let full_len = full_source.len() as u64;
        let mut parsed_prefix_end = 0;
        for range in &batch.parsed_ranges {
            if range.start_byte > parsed_prefix_end {
                break;
            }
            parsed_prefix_end = parsed_prefix_end.max(range.end_byte.min(full_len));
        }
        for range in batch.error_ranges.iter().chain(&batch.unsupported_ranges) {
            if range.start_byte < parsed_prefix_end {
                parsed_prefix_end = range.start_byte;
            }
        }
        let parsed_prefix_end = usize::try_from(parsed_prefix_end).map_err(|error| {
            ChunkingFailureV1::NonCanonicalIdentity(
                crate::noncanonical::NonCanonicalCauseV1::new(
                    crate::noncanonical::NonCanonicalReasonCodeV1::ParsedPrefixHostFit,
                )
                .with(
                    crate::noncanonical::NonCanonicalDetailKeyV1::Error,
                    error.to_string(),
                ),
            )
        })?;
        if !full_source.is_char_boundary(parsed_prefix_end) {
            return Err(ChunkingFailureV1::NonCanonicalIdentity(
                crate::noncanonical::NonCanonicalCauseV1::new(
                    crate::noncanonical::NonCanonicalReasonCodeV1::ParsedPrefixNotUtf8Boundary,
                ),
            ));
        }
        let source = &full_source[..parsed_prefix_end];
        let result = &artifact.result;
        if cancellation.is_cancelled() {
            return Err(ChunkingFailureV1::Cancelled);
        }

        let len = source.len() as u64;
        let offsets = line_offsets(source.as_bytes());
        let file_identity = self.file_identity(&file.file.logical_path)?;
        let mut symbol_rows = {
            let _span = tracing::trace_span!("code_index.chunk.symbol_rows").entered();
            {
                self.symbol_rows(
                    &file.file.file_occurrence_id,
                    &file_identity,
                    &result.nodes,
                    &result.unresolved_refs,
                    &offsets,
                    len,
                )
            }
        }?;
        let callable_arities = bind_callable_arities(&artifact.callable_arities, &mut symbol_rows);
        let go_method_sets = bind_go_method_sets(&artifact.go_method_sets, &symbol_rows);
        let mut typescript_types = bind_typescript_types(&artifact.typescript_types, &symbol_rows);
        let chunks = {
            let _span = tracing::trace_span!("code_index.chunk.build").entered();
            {
                self.build_chunks(
                    source,
                    len,
                    batch,
                    descriptor,
                    &file_identity,
                    &symbol_rows,
                    cancellation,
                )
            }
        }?;
        let symbols = {
            let _span = tracing::trace_span!("code_index.chunk.lineage").entered();
            {
                self.lineage_symbols(
                    source,
                    &file_identity,
                    &symbol_rows,
                    &published_symbol_spans(chunks.iter()),
                )
            }
        }?;
        let clone_bodies = bind_clone_bodies(
            &artifact.clone_bodies,
            &symbol_rows,
            file,
            authority,
            batch,
            clone_build,
        )?;
        let (mut edges, edge_abstentions) = canonical_relation_edges(&result.edges, &symbol_rows);
        let (same_file_edges, unresolved_references) = resolve_file_references(
            batch.language.as_str(),
            source,
            &offsets,
            &result.unresolved_refs,
            &symbol_rows,
            &artifact.imports,
        );
        let unresolved_calls = unresolved_references
            .iter()
            .filter(|reference| reference.kind == RelationEdgeKindV1::Calls)
            .map(|reference| (&reference.from_occurrence, reference.evidence_span))
            .collect::<BTreeSet<_>>();
        typescript_types.retain(|row| match &row.row {
            TypeScriptTypeRowV1::ReceiverCall { span, .. } => {
                unresolved_calls.contains(&(&row.occurrence, *span))
            }
            _ => true,
        });
        if cancellation.is_cancelled() {
            return Err(ChunkingFailureV1::Cancelled);
        }
        edges.extend(same_file_edges);
        edges.sort_by(|left, right| canonical_edge_key(left).cmp(&canonical_edge_key(right)));

        let eligibility = if matches!(batch.parse_outcome, ParseOutcomeV1::NotRead { .. }) {
            CodeSearchEligibilityV1::Excluded {
                reason: partial_reason,
            }
        } else if partial_reason.is_empty() {
            CodeSearchEligibilityV1::Eligible
        } else {
            CodeSearchEligibilityV1::Partial {
                reason: partial_reason,
            }
        };
        let document = CodeSearchDocumentV1 {
            generation_id: self.generation_id.clone(),
            file_occurrence_id: file.file.file_occurrence_id.clone(),
            content_digest: file.file.content_digest.clone(),
            eligibility,
            chunk_ids: chunks.iter().map(|chunk| chunk.id.clone()).collect(),
        };
        CodeFileIndexArtifactsV1::from_parser_artifact(
            CodeFileChunksV1 {
                document,
                chunks: chunks.into_iter().map(Arc::new).collect(),
            },
            symbols,
            edges,
            edge_abstentions,
            unresolved_references,
            clone_bodies,
            callable_arities,
            go_method_sets,
            typescript_types,
            artifact,
            batch,
        )
    }

    /// Reduce extractor nodes to canonically ordered, identity-stable symbol
    /// rows. Sorting by span and qualified name before assigning same-name
    /// occurrence indices keeps identity independent of extractor enumeration
    /// order; identity payloads never contain line numbers.
    fn symbol_rows(
        &self,
        file_occurrence_id: &FileOccurrenceId,
        file_identity: &FileIdentityDigest,
        nodes: &[Node],
        unresolved_refs: &[UnresolvedRef],
        offsets: &[u64],
        len: u64,
    ) -> Result<Vec<SymbolRow>, ChunkingFailureV1> {
        struct Raw {
            node_id: String,
            kind: String,
            name: String,
            qualified_name: String,
            span: SourceSpan,
            visibility: String,
            branches: u32,
            loops: u32,
            max_nesting: u32,
            complexity_analysis: ComplexityAnalysisV1,
            line_span: u32,
            start_line: u32,
            signature: Option<String>,
            docstring: Option<String>,
            is_async: bool,
            derives: Vec<String>,
            skip_test_coverage: bool,
        }

        let mut derives_by_node_id: HashMap<&str, Vec<String>> = HashMap::new();
        for reference in unresolved_refs
            .iter()
            .filter(|reference| reference.reference_kind == EdgeKind::DerivesMacro)
        {
            derives_by_node_id
                .entry(reference.from_node_id.as_str())
                .or_default()
                .push(reference.reference_name.clone());
        }
        for derives in derives_by_node_id.values_mut() {
            derives.sort();
            derives.dedup();
        }

        let mut raw: Vec<Raw> = nodes
            .iter()
            .filter(|node| is_symbol_kind(&node.kind))
            .map(|node| {
                let start = if node.attrs_start_line < node.start_line {
                    byte_offset(offsets, len, node.attrs_start_line, 0)
                } else {
                    byte_offset(offsets, len, node.start_line, node.start_column)
                };
                let end = byte_offset(offsets, len, node.end_line, node.end_column);
                Raw {
                    node_id: node.id.clone(),
                    kind: node.kind.as_str().to_owned(),
                    name: node.name.clone(),
                    qualified_name: node.qualified_name.clone(),
                    visibility: node.visibility.as_str().to_owned(),
                    branches: node.branches,
                    loops: node.loops,
                    max_nesting: node.max_nesting,
                    complexity_analysis: node.complexity_analysis,
                    line_span: node
                        .end_line
                        .saturating_sub(node.start_line)
                        .saturating_add(1),
                    start_line: node.start_line,
                    signature: node.signature.clone(),
                    docstring: node.docstring.clone(),
                    is_async: node.is_async,
                    derives: derives_by_node_id
                        .get(node.id.as_str())
                        .cloned()
                        .unwrap_or_default(),
                    skip_test_coverage: node
                        .docstring
                        .as_deref()
                        .is_some_and(|doc| doc.contains("skip-test-coverage")),
                    span: SourceSpan {
                        start_byte: start.min(end),
                        end_byte: start.max(end),
                    },
                }
            })
            .filter(|node| !node.span.is_empty())
            .collect();
        // Outer spans first: ascending start, descending end.
        raw.sort_by(|left, right| {
            left.span
                .start_byte
                .cmp(&right.span.start_byte)
                .then(right.span.end_byte.cmp(&left.span.end_byte))
                .then(left.qualified_name.cmp(&right.qualified_name))
                .then(left.kind.cmp(&right.kind))
        });

        let mut rows = Vec::with_capacity(raw.len());
        // Parent = the smallest enclosing span among earlier (outer-or-equal)
        // rows; equal spans resolve to the earliest row. Rows are sorted
        // start-ascending/end-descending, so a containment stack of earlier
        // row indices yields that encloser after popping non-enclosing tops.
        // A row whose span equals its parent's is not pushed, keeping every
        // later equal span resolved to the earliest row.
        let mut enclosing: Vec<usize> = Vec::new();
        let mut occurrence_counts: HashMap<(&str, &str), u32> = HashMap::with_capacity(raw.len());
        for (index, node) in raw.iter().enumerate() {
            while enclosing
                .last()
                .is_some_and(|&candidate| raw[candidate].span.end_byte < node.span.end_byte)
            {
                enclosing.pop();
            }
            let parent = enclosing.last().copied();
            if parent.is_none_or(|parent_index| raw[parent_index].span != node.span) {
                enclosing.push(index);
            }
            let occurrences = occurrence_counts
                .entry((node.qualified_name.as_str(), node.kind.as_str()))
                .or_insert(0);
            let occurrence_index = *occurrences;
            *occurrences += 1;
            let identity = canonical_digest(
                SYMBOL_IDENTITY_SEPARATOR,
                &(
                    file_identity.as_str(),
                    node.qualified_name.as_str(),
                    node.kind.as_str(),
                    occurrence_index,
                ),
            )
            .map(|digest| {
                SymbolIdentityDigest::new(digest)
                    .expect("canonical digest is a valid symbol identity digest")
            })?;
            let occurrence = symbol_occurrence_id(file_occurrence_id, &identity)?;
            rows.push(SymbolRow {
                node_id: node.node_id.clone(),
                span: node.span,
                name: node.name.clone(),
                qualified_name: node.qualified_name.clone(),
                kind: node.kind.clone(),
                visibility: node.visibility.clone(),
                branches: node.branches,
                loops: node.loops,
                max_nesting: node.max_nesting,
                complexity_analysis: node.complexity_analysis,
                line_span: node.line_span,
                start_line: node.start_line,
                signature: node.signature.clone(),
                docstring: node.docstring.clone(),
                is_async: node.is_async,
                derives: node.derives.clone(),
                skip_test_coverage: node.skip_test_coverage,
                parent,
                identity,
                occurrence,
                arity: None,
            });
        }
        Ok(rows)
    }

    fn lineage_symbols(
        &self,
        source: &str,
        file_identity: &FileIdentityDigest,
        rows: &[SymbolRow],
        published_spans: &BTreeMap<SymbolOccurrenceId, SourceSpan>,
    ) -> Result<Vec<LineageSymbolRecordV1>, ChunkingFailureV1> {
        let mut symbols = Vec::with_capacity(rows.len());
        for row in rows {
            let span = published_spans.get(&row.occurrence).ok_or_else(|| {
                ChunkingFailureV1::NonCanonicalIdentity(
                    crate::noncanonical::NonCanonicalCauseV1::new(
                        crate::noncanonical::NonCanonicalReasonCodeV1::SymbolMissingPublishedSpan,
                    )
                    .with(
                        crate::noncanonical::NonCanonicalDetailKeyV1::QualifiedName,
                        row.qualified_name.clone(),
                    ),
                )
            })?;
            let start = usize::try_from(span.start_byte).map_err(|error| {
                ChunkingFailureV1::NonCanonicalIdentity(
                    crate::noncanonical::NonCanonicalCauseV1::new(
                        crate::noncanonical::NonCanonicalReasonCodeV1::SymbolStartHostFit,
                    )
                    .with(
                        crate::noncanonical::NonCanonicalDetailKeyV1::Error,
                        error.to_string(),
                    ),
                )
            })?;
            let end = usize::try_from(span.end_byte).map_err(|error| {
                ChunkingFailureV1::NonCanonicalIdentity(
                    crate::noncanonical::NonCanonicalCauseV1::new(
                        crate::noncanonical::NonCanonicalReasonCodeV1::SymbolEndHostFit,
                    )
                    .with(
                        crate::noncanonical::NonCanonicalDetailKeyV1::Error,
                        error.to_string(),
                    ),
                )
            })?;
            let text = source.get(start..end).ok_or_else(|| {
                ChunkingFailureV1::NonCanonicalIdentity(
                    crate::noncanonical::NonCanonicalCauseV1::new(
                        crate::noncanonical::NonCanonicalReasonCodeV1::SymbolSpanNotUtf8,
                    ),
                )
            })?;
            symbols.push(LineageSymbolRecordV1 {
                occurrence: row.occurrence.clone(),
                identity: row.identity.clone(),
                qualified_name: row.qualified_name.clone(),
                simple_name: row.name.clone(),
                kind: row.kind.clone(),
                visibility: row.visibility.clone(),
                branches: row.branches,
                loops: row.loops,
                max_nesting: row.max_nesting,
                complexity_analysis: row.complexity_analysis,
                line_span: row.line_span,
                start_line: row.start_line,
                signature: row.signature.clone(),
                docstring: row.docstring.clone(),
                is_async: row.is_async,
                derives: row.derives.clone(),
                skip_test_coverage: row.skip_test_coverage,
                file_identity: file_identity.clone(),
                content_digest: content_digest(text.as_bytes()),
            });
        }
        symbols.sort_by(|left, right| left.occurrence.cmp(&right.occurrence));
        Ok(symbols)
    }

    /// Build, identify, and canonically order every chunk for the file.
    #[allow(clippy::too_many_arguments)]
    fn build_chunks(
        &self,
        source: &str,
        len: u64,
        batch: &ExtractionBatchV1,
        descriptor: &LanguageDescriptorV1,
        file_identity: &FileIdentityDigest,
        symbols: &[SymbolRow],
        cancellation: &dyn ExtractionCancellation,
    ) -> Result<Vec<CodeSearchChunkV1>, ChunkingFailureV1> {
        // Per-symbol emission plan: primary grain (body or member), split
        // pieces, and signature span.
        struct Emission {
            grain: CodeSearchChunkGrainV1,
            pieces: Vec<(Vec<u32>, SourceSpan)>,
            signature: Option<SourceSpan>,
        }

        let (pending, emissions) = {
            let _span = tracing::trace_span!("code_index.chunk.plan").entered();
            {
                // Child start-bytes grouped by parent index in one pass; every
                // symbol's members are consumed exactly once in the loop below.
                let mut member_starts_by_parent: Vec<Vec<u64>> = vec![Vec::new(); symbols.len()];
                for symbol in symbols {
                    if let Some(parent_index) = symbol.parent {
                        member_starts_by_parent[parent_index].push(symbol.span.start_byte);
                    }
                }
                let mut emissions = Vec::with_capacity(symbols.len());
                for (index, symbol) in symbols.iter().enumerate() {
                    if index % 64 == 0 && cancellation.is_cancelled() {
                        return Err(ChunkingFailureV1::Cancelled);
                    }
                    let is_member = descriptor.stable_member_spans && symbol.parent.is_some();
                    let grain = if is_member {
                        CodeSearchChunkGrainV1::SymbolMember
                    } else {
                        CodeSearchChunkGrainV1::SymbolBody
                    };
                    let member_starts = std::mem::take(&mut member_starts_by_parent[index]);
                    let mut pieces = Vec::new();
                    if symbol.span.len() > MAX_CHUNK_TEXT_BYTES as u64 {
                        // Oversized bodies split on deterministic structural
                        // boundaries (member starts) when the descriptor identifies
                        // stable member spans; otherwise the pinned fallback windows.
                        let structural =
                            descriptor.stable_member_spans && !member_starts.is_empty();
                        let segments = if structural {
                            structural_segments(symbol.span, member_starts)
                        } else {
                            vec![(symbol.span.start_byte, symbol.span.len())]
                        };
                        for (segment_index, (segment_start, segment_len)) in
                            segments.iter().enumerate()
                        {
                            for window in fallback_windows(
                                source,
                                *segment_start,
                                segment_start + segment_len,
                            ) {
                                let split_path = if structural {
                                    if window.1 < *segment_len {
                                        let mut path = vec![segment_index as u32];
                                        path.extend(window_split_path(*segment_start, window));
                                        path
                                    } else {
                                        vec![segment_index as u32]
                                    }
                                } else {
                                    window_split_path(*segment_start, window)
                                };
                                pieces.push((
                                    split_path,
                                    SourceSpan {
                                        start_byte: window.0,
                                        end_byte: window.0 + window.1,
                                    },
                                ));
                            }
                        }
                    } else {
                        pieces.push((Vec::new(), symbol.span));
                    }
                    let line_end = offsets_line_end(source, symbol.span.start_byte);
                    // A minified declaration puts its whole body on the signature
                    // line. The signature chunk keeps the bounded prefix so one
                    // such file cannot fail the generation's chunk contract.
                    let signature_end = snap_down(
                        source,
                        line_end
                            .min(symbol.span.end_byte)
                            .min(symbol.span.start_byte + MAX_CHUNK_TEXT_BYTES as u64)
                            as usize,
                    ) as u64;
                    let signature =
                        (signature_end > symbol.span.start_byte).then_some(SourceSpan {
                            start_byte: symbol.span.start_byte,
                            end_byte: signature_end,
                        });
                    emissions.push(Emission {
                        grain,
                        pieces,
                        signature,
                    });
                }

                // Pending chunks: signatures, primary grain pieces, preamble, windows.
                let mut pending: Vec<PendingChunk> = Vec::new();
                for (index, symbol) in symbols.iter().enumerate() {
                    let emission = &emissions[index];
                    let parent = symbol.parent.map(|parent_index| {
                        (parent_index, emissions[parent_index].pieces[0].0.clone())
                    });
                    for (split_path, span) in &emission.pieces {
                        pending.push(PendingChunk {
                            grain: emission.grain,
                            symbol: Some(index),
                            split_path: split_path.clone(),
                            span: *span,
                            parent: parent.clone(),
                        });
                    }
                    if let Some(signature) = emission.signature {
                        pending.push(PendingChunk {
                            grain: CodeSearchChunkGrainV1::SymbolSignature,
                            symbol: Some(index),
                            split_path: Vec::new(),
                            span: signature,
                            parent: Some((index, emission.pieces[0].0.clone())),
                        });
                    }
                }

                // Preamble covers everything before the first symbol (imports,
                // module documentation); windows cover otherwise unowned ranges,
                // excluding the batch's explicit error/unsupported evidence.
                let first_symbol_start = symbols
                    .iter()
                    .map(|symbol| symbol.span.start_byte)
                    .min()
                    .unwrap_or(len);
                if first_symbol_start > 0 && !symbols.is_empty() {
                    for window in fallback_windows(source, 0, first_symbol_start) {
                        pending.push(PendingChunk {
                            grain: CodeSearchChunkGrainV1::FilePreamble,
                            symbol: None,
                            split_path: if window.1 < first_symbol_start {
                                window_split_path(0, window)
                            } else {
                                Vec::new()
                            },
                            span: SourceSpan {
                                start_byte: window.0,
                                end_byte: window.0 + window.1,
                            },
                            parent: None,
                        });
                    }
                }

                let mut covered: Vec<(u64, u64)> = symbols
                    .iter()
                    .map(|symbol| (symbol.span.start_byte, symbol.span.end_byte))
                    .collect();
                if !symbols.is_empty() {
                    covered.push((0, first_symbol_start));
                }
                covered.extend(
                    batch
                        .error_ranges
                        .iter()
                        .chain(&batch.unsupported_ranges)
                        .map(|span| (span.start_byte, span.end_byte)),
                );
                covered.sort_unstable();
                let mut cursor = 0u64;
                let mut gap_ordinal = 0u64;
                for (start, end) in covered {
                    if start > cursor {
                        emit_windows(source, cursor, start, gap_ordinal, &mut pending);
                        gap_ordinal += 1;
                    }
                    cursor = cursor.max(end);
                }
                if cursor < len {
                    emit_windows(source, cursor, len, gap_ordinal, &mut pending);
                }
                attribute_whitespace_only_windows(source, &mut pending);
                Ok::<_, ChunkingFailureV1>((pending, emissions))
            }
        }?;

        // Canonical materialization: identify, order, and number.
        {
            let _span = tracing::trace_span!("code_index.chunk.identify").entered();
            {
                let mut chunks = Vec::with_capacity(pending.len());
                for (index, piece) in pending.into_iter().enumerate() {
                    if index % 64 == 0 && cancellation.is_cancelled() {
                        return Err(ChunkingFailureV1::Cancelled);
                    }
                    if piece.span.is_empty() {
                        continue;
                    }
                    let text =
                        &source[piece.span.start_byte as usize..piece.span.end_byte as usize];
                    if text.is_empty() {
                        continue;
                    }
                    let symbol = piece.symbol.map(|index| &symbols[index]);
                    let id = self.chunk_id(
                        file_identity,
                        symbol.map(|symbol| &symbol.identity),
                        piece.grain,
                        piece.split_path.clone(),
                    )?;
                    let parent_chunk_id = piece
                        .parent
                        .map(|(parent_index, parent_split)| {
                            let parent_symbol = &symbols[parent_index];
                            self.chunk_id(
                                file_identity,
                                Some(&parent_symbol.identity),
                                emissions[parent_index].grain,
                                parent_split,
                            )
                        })
                        .transpose()?;
                    let (mut exact_terms, subtokens) =
                        classify_chunk_text(text, piece.span.start_byte);
                    if let Some(symbol) = symbol
                        && let Some(span) = symbol_name_span(source, symbol)
                        && span.start_byte >= piece.span.start_byte
                        && span.end_byte <= piece.span.end_byte
                        && let Ok(term) = ExactTechnicalTermV1::untrusted_whole_symbol_candidate(
                            source.as_bytes()[span.start_byte as usize..span.end_byte as usize]
                                .to_vec(),
                            span,
                            symbol.occurrence.clone(),
                        )
                    {
                        exact_terms.push(term);
                        exact_terms.sort_by(|left, right| {
                            (
                                left.span().start_byte,
                                left.span().end_byte,
                                left.kind(),
                                left.canonical_bytes(),
                                left.original_bytes(),
                            )
                                .cmp(&(
                                    right.span().start_byte,
                                    right.span().end_byte,
                                    right.kind(),
                                    right.canonical_bytes(),
                                    right.original_bytes(),
                                ))
                        });
                    }
                    chunks.push(CodeSearchChunkV1 {
                        id,
                        anchor: CodeSearchChunkAnchorV1 {
                            generation_id: self.generation_id.clone(),
                            file_occurrence_id: batch.file_occurrence_id.clone(),
                            symbol_occurrence_id: symbol.map(|symbol| symbol.occurrence.clone()),
                            parent_chunk_id,
                            source_span: piece.span,
                            grain: piece.grain,
                            ordinal: 0,
                        },
                        content_digest: content_digest(text.as_bytes()),
                        language_descriptor_revision: descriptor.descriptor_revision.clone(),
                        chunker_revision: self.chunker_revision.clone(),
                        exact_terms,
                        subtokens,
                        text: BoundedChunkText::new(text).map_err(|error| {
                            ChunkingFailureV1::NonCanonicalIdentity(
                                crate::noncanonical::noncanonical_from_domain(error),
                            )
                        })?,
                    });
                }

                chunks.sort_by(|left, right| {
                    left.anchor
                        .source_span
                        .start_byte
                        .cmp(&right.anchor.source_span.start_byte)
                        .then(
                            left.anchor
                                .source_span
                                .end_byte
                                .cmp(&right.anchor.source_span.end_byte),
                        )
                        .then(left.anchor.grain.cmp(&right.anchor.grain))
                        .then(left.id.cmp(&right.id))
                });
                for (ordinal, chunk) in chunks.iter_mut().enumerate() {
                    chunk.anchor.ordinal = ordinal as u32;
                }
                Ok(chunks)
            }
        }
    }
}

/// Chunks can repeat a symbol across retrieval grains. Borrow each ID so
/// callers can deduplicate before taking ownership, if they need to.
pub(crate) fn published_symbol_occurrences<'a>(
    chunks: &'a [Arc<CodeSearchChunkV1>],
    symbols: &'a [Arc<LineageSymbolRecordV1>],
) -> impl Iterator<Item = &'a SymbolOccurrenceId> {
    chunks
        .iter()
        .filter_map(|chunk| chunk.anchor.symbol_occurrence_id.as_ref())
        .chain(symbols.iter().map(|symbol| &symbol.occurrence))
}

/// Canonical source span recorded for each published symbol.
///
/// Retrieval grains may expand to absorb adjacent whitespace, so both symbol
/// content identity and graph projection must derive their span from this
/// post-attribution chunk set.
pub(crate) fn published_symbol_spans<'a>(
    chunks: impl IntoIterator<Item = &'a CodeSearchChunkV1>,
) -> BTreeMap<SymbolOccurrenceId, SourceSpan> {
    let mut spans = BTreeMap::<SymbolOccurrenceId, SourceSpan>::new();
    for chunk in chunks {
        let Some(symbol) = &chunk.anchor.symbol_occurrence_id else {
            continue;
        };
        spans
            .entry(symbol.clone())
            .and_modify(|span| {
                span.start_byte = span.start_byte.min(chunk.anchor.source_span.start_byte);
                span.end_byte = span.end_byte.max(chunk.anchor.source_span.end_byte);
            })
            .or_insert(chunk.anchor.source_span);
    }
    spans
}

/// Names too ubiquitous to resolve across files by name alone: standard
/// library types, universal trait methods, and container operations that
/// fabricate false edges when matched outside their defining file. Same-file
/// resolution still binds them (a unique kind-compatible local definition is
/// real evidence); generation sealing never binds them cross-file.
pub(crate) const CROSS_FILE_REFERENCE_BLOCKLIST: &[&str] = &[
    // Rust std types / prelude
    "Result",
    "Option",
    "String",
    "Vec",
    "Box",
    "Arc",
    "Rc",
    "Ok",
    "Err",
    "Some",
    "None",
    // Ubiquitous trait methods
    "fmt",
    "format",
    "display",
    "to_string",
    "clone",
    "clone_from",
    "default",
    "from",
    "into",
    "try_from",
    "try_into",
    "new",
    "build",
    "builder",
    "parse",
    "from_str",
    "eq",
    "ne",
    "cmp",
    "partial_cmp",
    "hash",
    "next",
    "iter",
    "into_iter",
    "drop",
    "deref",
    "deref_mut",
    "as_ref",
    "as_mut",
    "borrow",
    "borrow_mut",
    "read",
    "write",
    "flush",
    "close",
    "len",
    "is_empty",
    "contains",
    "push",
    "pop",
    "insert",
    "remove",
    "get",
    "unwrap",
    "expect",
    "map",
    "and_then",
    "or_else",
    "unwrap_or",
    // Common test/assertion names
    "assert",
    "assert_eq",
    "assert_ne",
    "debug_assert",
    // Common patterns matched across files
    "run",
    "start",
    "stop",
    "init",
    "setup",
    // Stdlib method names that collide with user-defined functions
    "status",
    "modified",
    "output",
    "exists",
    "join",
    "to_owned",
    "collect",
    "filter",
    "find",
    "take",
    "skip",
    "count",
    "sum",
    "max",
    "min",
    "sort",
    "extend",
    "chain",
    "zip",
    "enumerate",
    "flatten",
    "open",
    "create",
    "metadata",
    "canonicalize",
    "spawn",
    "wait",
    "send",
    "recv",
    "lock",
    "try_lock",
];

/// Whether a reference name can never bind cross-file because it is one of
/// the ubiquitous names above.
///
/// A bare name is judged as is. A qualified path (`Type::member`,
/// `krate::module::Type::member`) is judged by the segment that owns the
/// member: `new`, `build`, or `default` behind a project type is a distinct
/// path the resolver validates segment by segment, so the member itself is
/// exempt; behind `Self` or a blocklisted std type it stays out, since those
/// paths never lead to a project symbol. Retention cannot tell `std::fs`
/// from a workspace module, so sealing re-applies the member's verdict when
/// the owner is not attested by the referencing file's imports, crate roots,
/// or modules. The reverse holds for the owner: `status::module` behind the
/// file's own `mod status;` is a project path even though `status` is a
/// blocklisted name, so `path_head_is_project` waives only that owner check.
pub(crate) fn cross_file_reference_name_is_blocklisted(
    reference_name: &str,
    path_head_is_project: bool,
) -> bool {
    let Some((owner_path, member)) = reference_name.rsplit_once("::") else {
        return reference_name.is_empty()
            || CROSS_FILE_REFERENCE_BLOCKLIST.contains(&reference_name);
    };
    let owner = owner_path.rsplit("::").next().unwrap_or(owner_path);
    member.is_empty()
        || owner.is_empty()
        || owner == "Self"
        || (!path_head_is_project && CROSS_FILE_REFERENCE_BLOCKLIST.contains(&owner))
}

/// Whether a qualified Rust path starts at project code the referencing file
/// itself attests: a `crate`/`self`/`super` path or a module the file
/// declares at its root.
fn rust_path_head_is_declared(reference_name: &str, root_modules: &HashSet<&str>) -> bool {
    reference_name.split_once("::").is_some_and(|(head, _)| {
        matches!(head, "crate" | "self" | "super") || root_modules.contains(head)
    })
}

pub(crate) fn rust_ufcs_impl_type_name(owner: &str) -> Option<&str> {
    let body = owner.strip_prefix('<')?.strip_suffix('>')?;
    let mut depth = 0_i32;
    for (index, character) in body.char_indices() {
        match character {
            '<' => depth += 1,
            '>' => depth -= 1,
            _ if depth == 0 && body[index..].starts_with(" as ") => {
                let type_name = body[..index].trim();
                return (!type_name.is_empty()).then_some(type_name);
            }
            _ => {}
        }
    }
    None
}

pub(crate) fn nominal_rust_impl_owner(owner: &str) -> Option<&str> {
    if rust_ufcs_impl_type_name(owner).is_some() {
        return None;
    }
    match owner.find('<') {
        Some(generic_start) if owner.ends_with('>') => Some(&owner[..generic_start]),
        Some(_) => None,
        None => Some(owner),
    }
}

/// Map a Rust UFCS trait-impl method path `<Type as Trait>::method` to the
/// type-path form `Type::method` that call sites write (`WalkEventIter::from`,
/// `Builder::default`). Keeps the intentional `<Type as Trait>` definition
/// name while restoring same-file / seal recall for those calls. `None` when
/// `path` is not a well-formed UFCS trait-impl method.
///
/// A trait impl inside an inline module carries that module path
/// (`inner::<Rows as Wide>::wide`); the alias keeps it, because same-file
/// resolution keys definitions by their whole file-relative name.
pub(crate) fn rust_type_path_alias_for_trait_impl_method(path: &str) -> Option<String> {
    let open = path.find('<')?;
    let (module_prefix, path) = path.split_at(open);
    if !(module_prefix.is_empty() || module_prefix.ends_with("::")) {
        return None;
    }
    let mut depth = 0_i32;
    let mut as_split = None;
    let mut close = None;
    for (index, character) in path.char_indices() {
        match character {
            '<' => depth += 1,
            '>' => {
                depth -= 1;
                if depth == 0 {
                    close = Some(index);
                    break;
                }
            }
            _ => {
                if depth == 1 && as_split.is_none() && path[index..].starts_with(" as ") {
                    as_split = Some(index);
                }
            }
        }
    }
    let as_split = as_split?;
    let close = close?;
    let type_name = path.get(1..as_split)?.trim();
    let trait_name = path.get(as_split + " as ".len()..close)?.trim();
    let method = path.get(close + 1..)?.strip_prefix("::")?;
    if type_name.is_empty()
        || trait_name.is_empty()
        || method.is_empty()
        || method.contains(':')
        || method.contains('<')
    {
        return None;
    }
    Some(format!("{module_prefix}{type_name}::{method}"))
}

/// Whether `qualified_name`'s file-relative path is a UFCS trait-impl method
/// (`file.rs::<Type as Trait>::method`).
pub(crate) fn rust_qualified_name_is_ufcs_trait_impl(qualified_name: &str) -> bool {
    qualified_name
        .split_once("::")
        .is_some_and(|(_, relative)| rust_type_path_alias_for_trait_impl_method(relative).is_some())
}

/// Resolve same-file symbol references (calls and other extractor reference
/// kinds) into relation edges, and retain the references this file cannot
/// bind as typed cross-file candidates. Only an UNAMBIGUOUS kind-compatible
/// name match against this file's own symbol table resolves; ambiguous or
/// unmatched references stay unresolved rather than guessing. Cross-file
/// resolution requires the whole generation's symbol set and runs at sealing.
fn reference_name_suffix_start(candidate: &str, reference_name: &str) -> Option<usize> {
    let prefix = candidate.strip_suffix(reference_name)?;
    (prefix.is_empty() || prefix.ends_with('.') || prefix.ends_with("::")).then_some(prefix.len())
}

fn reference_start(offsets: &[u64], reference: &UnresolvedRef) -> Option<usize> {
    let line_start = *offsets.get(reference.line as usize)?;
    usize::try_from(line_start.checked_add(u64::from(reference.column))?).ok()
}

fn reference_evidence_span(
    source: &str,
    offsets: &[u64],
    references_by_site: &HashMap<(&str, EdgeKind, u32, u32), Vec<&UnresolvedRef>>,
    reference: &UnresolvedRef,
) -> Option<SourceSpan> {
    let site_start = reference_start(offsets, reference)?;
    let raw_source_at_site = source.get(site_start..)?;
    if reference.file_path.ends_with(".swift")
        && reference.reference_kind == EdgeKind::Calls
        && let Some(suffix) = raw_source_at_site.strip_prefix('.')
    {
        let member = suffix.trim_start();
        let start = source.len() - member.len();
        return member
            .starts_with(&reference.reference_name)
            .then(|| SourceSpan {
                start_byte: start as u64,
                end_byte: (start + reference.reference_name.len()) as u64,
            });
    }
    // Typed receiver references name `Type::method`, while the source spells
    // `receiver.method`. Both forms must identify the parser-observed method
    // token so a sealed edge can discharge the same site's limitation.
    let rust_call = matches!(reference.reference_kind, EdgeKind::Calls | EdgeKind::TypeOf)
        && reference.file_path.ends_with(".rs");
    let source_at_site = raw_source_at_site;
    if reference.file_path.ends_with(".py")
        && reference.reference_kind == EdgeKind::Calls
        && let Some((_, member)) = reference.reference_name.rsplit_once("::")
        && !member.is_empty()
        && source_at_site.starts_with(member)
    {
        return Some(SourceSpan {
            start_byte: site_start as u64,
            end_byte: site_start.checked_add(member.len())? as u64,
        });
    }
    if rust_call {
        let token = if source_at_site.starts_with(&reference.reference_name) {
            reference.reference_name.as_str()
        } else if source_at_site
            .strip_prefix("Self")
            .is_some_and(|tail| tail.starts_with([':', '<', '(', ' ', '\t', '\r', '\n', '/']))
        {
            "Self"
        } else {
            reference.reference_name.rsplit(['.', ':']).next()?
        };
        if source_at_site.starts_with(token) {
            return Some(SourceSpan {
                start_byte: u64::try_from(site_start).ok()?,
                end_byte: u64::try_from(site_start.checked_add(token.len())?).ok()?,
            });
        }
    }
    references_by_site
        .get(&(
            reference.from_node_id.as_str(),
            reference.reference_kind,
            reference.line,
            reference.column,
        ))?
        .iter()
        .filter_map(|candidate| {
            let suffix =
                reference_name_suffix_start(&candidate.reference_name, &reference.reference_name)?;
            source_at_site
                .starts_with(&candidate.reference_name)
                .then_some((candidate.reference_name.len(), suffix))
        })
        .min_by_key(|(candidate_len, _)| *candidate_len)
        .and_then(|(_, suffix)| {
            let start = site_start.checked_add(suffix)?;
            let end = start.checked_add(reference.reference_name.len())?;
            Some(SourceSpan {
                start_byte: u64::try_from(start).ok()?,
                end_byte: u64::try_from(end).ok()?,
            })
        })
}

fn resolve_file_references(
    language: &str,
    source: &str,
    offsets: &[u64],
    unresolved: &[UnresolvedRef],
    symbols: &[SymbolRow],
    imports: &[ExtractedImportEvidenceV1],
) -> (
    Vec<CanonicalRelationEdgeV1>,
    Vec<CodeIndexUnresolvedReferenceV1>,
) {
    // A TypeScript import binds one exact module and name, so a ubiquitous
    // name (`format`, `parse`, `get`) imported explicitly is still a real
    // cross-file candidate; only name-only binding needs the blocklist.
    let imported_locals = imports
        .iter()
        .filter(|binding| !binding.is_public)
        .filter_map(|binding| binding.local_name.as_deref())
        .collect::<HashSet<&str>>();
    // A Python import inside a function binds its name for that function, so
    // a same-named module-scope function is not the callee there; the call
    // binds cross-file through the import instead.
    let python_imports = if language == "python" {
        imports
            .iter()
            .filter(|binding| !binding.is_public)
            .filter_map(|binding| Some((binding.local_name.as_deref()?, binding.span)))
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    let typescript = is_typescript_family(language);
    let mut typescript_imports: HashMap<&str, Vec<ImportNamespaceV1>> = HashMap::new();
    if typescript {
        for binding in imports.iter().filter(|binding| !binding.is_public) {
            if let Some(local) = binding.local_name.as_deref() {
                typescript_imports
                    .entry(local)
                    .or_default()
                    .push(binding.namespace);
            }
        }
    }
    let mut by_name: BTreeMap<&str, Vec<&SymbolRow>> = BTreeMap::new();
    let mut by_file_relative_name: BTreeMap<String, Vec<&SymbolRow>> = BTreeMap::new();
    let mut type_path_aliases: Vec<(String, &SymbolRow)> = Vec::new();
    for symbol in symbols {
        by_name
            .entry(symbol.name.as_str())
            .or_default()
            .push(symbol);
        let relative_name = symbol
            .qualified_name
            .split_once("::")
            .map_or(symbol.qualified_name.as_str(), |(_, name)| name);
        by_file_relative_name
            .entry(relative_name.to_owned())
            .or_default()
            .push(symbol);
        // Generic impl declarations retain their written type parameters;
        // invocation paths name the nominal owner instead.
        if language == "rust"
            && symbol.kind == NodeKind::Method.as_str()
            && let Some((owner, method)) = relative_name.rsplit_once("::")
            && let Some(nominal) = nominal_rust_impl_owner(owner)
            && nominal != owner
        {
            by_file_relative_name
                .entry(format!("{nominal}::{method}"))
                .or_default()
                .push(symbol);
        }
        // Dual-index `<Type as Trait>::method` under `Type::method` so
        // type-path calls bind without renaming the definition. Collected
        // first so an inherent `Type::method` already in the map keeps the
        // path and trait-impl aliases do not steal it.
        if let Some(alias) = rust_type_path_alias_for_trait_impl_method(relative_name) {
            type_path_aliases.push((alias.clone(), symbol));
            if let Some((type_name, method)) = alias.rsplit_once("::")
                && let Some(simple) = type_name.rsplit("::").next()
                && simple != type_name
            {
                type_path_aliases.push((format!("{simple}::{method}"), symbol));
            }
        }
    }
    for (alias, symbol) in type_path_aliases {
        let bucket = by_file_relative_name.entry(alias).or_default();
        if bucket.iter().any(|existing| {
            let relative = existing
                .qualified_name
                .split_once("::")
                .map_or(existing.qualified_name.as_str(), |(_, name)| name);
            rust_type_path_alias_for_trait_impl_method(relative).is_none()
        }) {
            continue;
        }
        if bucket
            .iter()
            .any(|existing| existing.node_id == symbol.node_id)
        {
            continue;
        }
        bucket.push(symbol);
    }
    let mut references_by_site: HashMap<(&str, EdgeKind, u32, u32), Vec<&UnresolvedRef>> =
        HashMap::new();
    for reference in unresolved {
        references_by_site
            .entry((
                reference.from_node_id.as_str(),
                reference.reference_kind,
                reference.line,
                reference.column,
            ))
            .or_default()
            .push(reference);
    }
    // A node id normally identifies one symbol row; duplicates abstain rather
    // than anchoring retained evidence to an arbitrary row.
    let mut by_node_id: BTreeMap<&str, Option<&SymbolRow>> = BTreeMap::new();
    for symbol in symbols {
        by_node_id
            .entry(symbol.node_id.as_str())
            .and_modify(|entry| *entry = None)
            .or_insert(Some(symbol));
    }
    // A dotted call used to also emit its method's simple name
    // (`self.rows.push(row)` → `self.rows.push` + `push`) so an in-file method
    // could match. That duplicate binds the enclosing symbol when the names
    // coincide, which is a receiver call, not recursion. Rust extraction no
    // longer emits it; keep the skip so a duplicate cannot invent one.
    let dotted_duplicate_sites = unresolved
        .iter()
        .filter(|reference| reference.reference_name.contains('.'))
        .filter_map(|reference| {
            let simple = reference.reference_name.rsplit('.').next()?;
            (simple != reference.reference_name).then_some((
                reference.from_node_id.as_str(),
                reference.line,
                reference.column,
                simple,
            ))
        })
        .collect::<BTreeSet<_>>();
    let rust_root_modules = if language == "rust" {
        symbols
            .iter()
            .filter(|symbol| symbol.kind == NodeKind::Module.as_str())
            .filter_map(|symbol| symbol.qualified_name.split_once("::"))
            .map(|(_, relative)| relative)
            .filter(|relative| !relative.contains("::"))
            .collect::<HashSet<&str>>()
    } else {
        HashSet::new()
    };
    let mut resolved = Vec::new();
    let mut resolved_sites = BTreeSet::new();
    let mut retained = Vec::new();
    // A receiver call is gap evidence only; one site per caller and callee
    // spelling is all of it, so a minified loop does not retain thousands.
    for reference in unresolved {
        let candidates = if reference.reference_name.contains("::") {
            by_file_relative_name.get(reference.reference_name.as_str())
        } else {
            by_name.get(reference.reference_name.as_str())
        };
        // A TypeScript import is the module-scope binding of its name; a
        // same-named module-scope declaration would be a redeclaration error,
        // so only a declaration nested in a function scope that encloses the
        // reference (a helper inside a `describe` callback) shadows it.
        let shadows_import = typescript
            && !reference.reference_name.contains("::")
            && typescript_imports
                .get(reference.reference_name.as_str())
                .is_some_and(|namespaces| {
                    namespaces
                        .iter()
                        .any(|namespace| match reference.reference_kind {
                            EdgeKind::Calls => *namespace == ImportNamespaceV1::Value,
                            _ => *namespace != ImportNamespaceV1::SideEffect,
                        })
                });
        // These languages reach a method only through a receiver or its type, so
        // `uint64(size)`, `set()` or `drop(guard)` never means a same-named
        // method in this file.
        let excludes_methods = matches!(language, "go" | "php" | "python" | "rust")
            && reference.reference_kind == EdgeKind::Calls
            && !reference.reference_name.contains(['.', ':']);
        let from = by_node_id
            .get(reference.from_node_id.as_str())
            .copied()
            .flatten();
        let from_span = from.map(|from| from.span);
        let hidden_by_function_import = reference.reference_kind == EdgeKind::Calls
            && from.is_some_and(|from| {
                from.kind != NodeKind::File.as_str()
                    && python_imports.iter().any(|(local, span)| {
                        *local == reference.reference_name
                            && from.span.start_byte <= span.start_byte
                            && span.end_byte <= from.span.end_byte
                    })
            });
        let compatible = candidates.map_or_default(|candidates| {
            candidates
                .iter()
                .copied()
                .filter(|target| {
                    (reference_target_kind_is_compatible(reference.reference_kind, &target.kind)
                        // `const decode = Schema.decode(Row)` holds a function,
                        // and a bare call of its name can only mean that value.
                        || typescript
                            && reference.reference_kind == EdgeKind::Calls
                            && is_module_constant(&target.kind, &target.qualified_name))
                        && !hidden_by_function_import
                        && !(excludes_methods
                            && matches!(
                                NodeKind::from_str(&target.kind),
                                Some(
                                    NodeKind::Method
                                        | NodeKind::StructMethod
                                        | NodeKind::AbstractMethod
                                        | NodeKind::Constructor
                                )
                            ))
                        && (language != "rust"
                            || reference.reference_kind != EdgeKind::Calls
                            || target.kind != NodeKind::Struct.as_str()
                            || target.arity.is_some())
                        && (language != "java"
                            || reference
                                .argument_count
                                .zip(target.arity)
                                .is_none_or(|(arguments, arity)| arity.accepts(arguments)))
                        && !(typescript
                            && target.kind == NodeKind::Function.as_str()
                            && target
                                .signature
                                .as_deref()
                                .is_some_and(is_test_framework_call_signature))
                        && (!shadows_import
                            || from_span.is_some_and(|from| {
                                encloses_in_function_scope(symbols, target, from)
                            }))
                })
                .collect::<Vec<_>>()
        });
        // Swift records the last identifier of a member call. A unique free
        // function with that spelling is still no proof of a receiver's method.
        let swift_member = language == "swift"
            && reference.reference_kind == EdgeKind::Calls
            && matches!(compatible.as_slice(), [target] if target.kind == NodeKind::Function.as_str())
            && reference_start(offsets, reference)
                .is_some_and(|start| source.as_bytes().get(start) == Some(&b'.'));
        match compatible.as_slice() {
            // Rust admits one definition per name and scope, so same-named
            // same-kind definitions are `#[cfg]` variants of one identity; the
            // call binds it at every definition site. Other languages'
            // overloads stay ambiguous.
            [first, rest @ ..]
                if (rest.is_empty() && !swift_member)
                    || (language == "rust"
                        && rest.iter().all(|target| {
                            target.qualified_name == first.qualified_name
                                && target.kind == first.kind
                        })) =>
            {
                let Some(Some(from)) = by_node_id.get(reference.from_node_id.as_str()) else {
                    continue;
                };
                let Some(kind) = canonical_relation_kind(&reference.reference_kind) else {
                    continue;
                };
                let site = reference_evidence_span(source, offsets, &references_by_site, reference);
                if let Some(span) = site {
                    resolved_sites.insert((from.occurrence.clone(), kind, span));
                }
                let evidence_span = site.unwrap_or(from.span);
                for target in &compatible {
                    if target.node_id == reference.from_node_id
                        && dotted_duplicate_sites.contains(&(
                            reference.from_node_id.as_str(),
                            reference.line,
                            reference.column,
                            reference.reference_name.as_str(),
                        ))
                    {
                        continue;
                    }
                    resolved.push(CanonicalRelationEdgeV1 {
                        from_occurrence: from.occurrence.clone(),
                        to_occurrence: target.occurrence.clone(),
                        kind,
                        authority: EdgeAuthorityV1::SyntaxExact,
                        evidence_span,
                    });
                }
            }
            // No candidate: the reference is retained for cross-file
            // resolution. Several it cannot choose between: a disclosed
            // caller gap. Java overloads resolve through Java's own rules.
            _ => {
                if let Some(mut candidate) = cross_file_reference_candidate(
                    source,
                    offsets,
                    &references_by_site,
                    reference,
                    &by_node_id,
                    &imported_locals,
                    &rust_root_modules,
                ) {
                    candidate.ambiguous_local = !compatible.is_empty() && language != "java";
                    retained.push(candidate);
                }
            }
        }
    }
    // The parser may describe one invocation both as a receiver expression
    // and as a type-qualified call. A proved edge covers that exact call site;
    // keeping the receiver form would falsely report a missing caller there.
    // Sites whose name was not found in the text have no span to compare.
    retained.retain(|reference| {
        !resolved_sites.contains(&(
            reference.from_occurrence.clone(),
            reference.kind,
            reference.evidence_span,
        ))
    });
    (resolved, retained)
}

/// The retained cross-file form of one reference the file could not bind, or
/// `None` when the reference can never bind cross-file: blocklisted names,
/// relation kinds outside the canonical graph contract, and references whose
/// enclosing symbol is not uniquely identified. Rust and TypeScript receiver
/// calls remain as limitation evidence; Python, Go, Java, and Ruby qualified calls remain for
/// import-module binding at sealing; a dotted name never grants edge
/// authority by itself.
fn cross_file_reference_candidate(
    source: &str,
    offsets: &[u64],
    references_by_site: &HashMap<(&str, EdgeKind, u32, u32), Vec<&UnresolvedRef>>,
    reference: &UnresolvedRef,
    by_node_id: &BTreeMap<&str, Option<&SymbolRow>>,
    imported_locals: &HashSet<&str>,
    rust_root_modules: &HashSet<&str>,
) -> Option<CodeIndexUnresolvedReferenceV1> {
    let rust = reference.file_path.ends_with(".rs");
    let typescript = typescript_family_path(&reference.file_path);
    let module_import = module_import_language_path(&reference.file_path);
    let explicitly_imported = (typescript || module_import)
        && imported_locals.contains(reference.reference_name.as_str());
    // `ns.f()` through an imported module namespace binds at sealing, where
    // the namespace's module is known.
    let imported_member_call = typescript
        && reference.reference_kind == EdgeKind::Calls
        && typescript_member_call_path(&reference.reference_name)
            .is_some_and(|(head, _)| imported_locals.contains(head));
    let computed_member = (typescript && reference.reference_kind == EdgeKind::Calls)
        .then(|| typescript_computed_member(&reference.reference_name))
        .flatten();
    // A call on a local, `this`, global, or computed receiver binds nothing
    // by name, so it stays as limitation evidence.
    let receiver_call = reference.reference_kind == EdgeKind::Calls
        && reference.reference_name.contains('.')
        && (rust
            || computed_member.is_some()
            || (typescript
                && typescript_member_call_path(&reference.reference_name)
                    .is_some_and(|(head, _)| !imported_locals.contains(head))));
    // A qualified call in an import-module language binds at sealing
    // through the file's imports, its package, or its loaded files; one the
    // seal cannot bind remains a disclosed caller gap.
    let module_member_call = module_import
        && reference.reference_kind == EdgeKind::Calls
        && reference.reference_name.contains('.');
    if !receiver_call
        && !imported_member_call
        && !module_member_call
        && (reference.reference_name.contains('.')
            || (!explicitly_imported
                && cross_file_reference_name_is_blocklisted(
                    &reference.reference_name,
                    rust && rust_path_head_is_declared(
                        &reference.reference_name,
                        rust_root_modules,
                    ),
                )))
    {
        return None;
    }
    let kind = canonical_relation_kind(&reference.reference_kind)?;
    let from = (*by_node_id.get(reference.from_node_id.as_str())?)?;
    Some(CodeIndexUnresolvedReferenceV1 {
        from_occurrence: from.occurrence.clone(),
        reference_name: computed_member.map_or_else(
            || reference.reference_name.clone(),
            |member| format!("{TYPESCRIPT_COMPUTED_RECEIVER}{member}"),
        ),
        kind,
        evidence_span: reference_evidence_span(source, offsets, references_by_site, reference)
            .map_or(from.span, |span| match computed_member {
                // An elided receiver has no source spelling to measure from,
                // so the evidence stays the enclosing declaration.
                Some(_) if reference.reference_name.starts_with(ELIDED_CALL_TEXT) => from.span,
                Some(member) => SourceSpan {
                    start_byte: span.end_byte - member.len() as u64,
                    ..span
                },
                None => span,
            }),
        unmodeled_import: reference.unmodeled_import,
        argument_count: reference.argument_count,
        ambiguous_local: false,
    })
}

/// `(local name, member path)` of a TypeScript member call `a.b.c`, whose
/// segments are all plain identifiers; `None` for a bare name or any other
/// callee expression (calls, indexing, optional chaining).
pub(crate) fn typescript_member_call_path(reference_name: &str) -> Option<(&str, &str)> {
    let (head, members) = reference_name.split_once('.')?;
    (typescript_identifier(head) && members.split('.').all(typescript_identifier))
        .then_some((head, members))
}

const TYPESCRIPT_COMPUTED_RECEIVER: &str = "<computed>.";

/// The member a TypeScript call invokes on an expression receiver rather
/// than an identifier path (`[1, 2].map`, `make().run`, `rows[0].save`,
/// `x?.y`). Its gap is retained as `<computed>.member` at the member token,
/// because the receiver text is unbounded.
fn typescript_computed_member(reference_name: &str) -> Option<&str> {
    if typescript_member_call_path(reference_name).is_some() {
        return None;
    }
    let (_, member) = reference_name.rsplit_once('.')?;
    typescript_identifier(member).then_some(member)
}

fn typescript_identifier(segment: &str) -> bool {
    !segment.is_empty()
        && !segment.starts_with(|c: char| c.is_ascii_digit())
        && segment
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '$')
}

/// Whether a path is a TypeScript-family source the TypeScript extractor
/// produced import bindings for.
pub(crate) fn typescript_family_path(path: &str) -> bool {
    path_has_extension(path, &["ts", "tsx", "js", "jsx", "astro", "svelte"])
}

/// The structural compatibility matrix between a reference's edge kind and a
/// candidate target's node kind. Deliberately conservative where the edge
/// kind constrains the target shape: `Implements`/`Extends`/`DerivesMacro`
/// must bind a trait-shaped target, `Calls` a callable one, and `TypeOf` an
/// actual type declaration. Otherwise a same-named value or implementation
/// block can make a valid declaration look ambiguous. Everything else stays
/// permissive.
fn reference_target_kind_is_compatible(reference_kind: EdgeKind, target_kind: &str) -> bool {
    match canonical_relation_kind(&reference_kind) {
        Some(kind) => relation_target_kind_is_compatible(kind, target_kind),
        // `DerivesMacro` has no canonical relation kind (it abstains at
        // canonicalization) but still binds trait-shaped targets only, so the
        // abstention names a plausible endpoint rather than a name collision.
        None => relation_target_kind_is_compatible(RelationEdgeKindV1::Implements, target_kind),
    }
}

/// Whether a path is a Python, Go, Java, or Ruby source, whose calls bind
/// through its imports, package, or loaded files at sealing.
pub(crate) fn module_import_language_path(path: &str) -> bool {
    path_has_extension(path, &["py", "go", "java", "rb"])
}

fn path_has_extension(path: &str, extensions: &[&str]) -> bool {
    path.rsplit('.')
        .next()
        .is_some_and(|extension| extensions.contains(&extension))
}

/// Languages whose files import through TypeScript/JavaScript module syntax.
pub(crate) fn is_typescript_family(language: &str) -> bool {
    matches!(
        language,
        "typescript" | "tsx" | "javascript" | "astro" | "svelte"
    )
}

/// Whether a TypeScript declaration is a constant of the module itself. Its
/// qualified name is the file's path and its own name.
pub(crate) fn is_module_constant(kind: &str, qualified_name: &str) -> bool {
    kind == NodeKind::Const.as_str() && qualified_name.matches("::").count() == 1
}

/// Whether `target` is declared directly in a function-like scope whose span
/// contains the referencing symbol's span.
fn encloses_in_function_scope(symbols: &[SymbolRow], target: &SymbolRow, from: SourceSpan) -> bool {
    target
        .parent
        .and_then(|parent| symbols.get(parent))
        .is_some_and(|scope| {
            matches!(
                NodeKind::from_str(&scope.kind),
                Some(
                    NodeKind::Function
                        | NodeKind::Method
                        | NodeKind::Constructor
                        | NodeKind::ArrowFunction
                )
            ) && scope.span.start_byte <= from.start_byte
                && from.end_byte <= scope.span.end_byte
        })
}

/// [`reference_target_kind_is_compatible`] over the canonical relation kinds,
/// shared with generation sealing's cross-file resolution.
pub(crate) fn relation_target_kind_is_compatible(
    kind: RelationEdgeKindV1,
    target_kind: &str,
) -> bool {
    let Some(target_kind) = NodeKind::from_str(target_kind) else {
        return false;
    };
    match kind {
        RelationEdgeKindV1::Implements | RelationEdgeKindV1::Extends => matches!(
            target_kind,
            NodeKind::Trait
                | NodeKind::Interface
                | NodeKind::InterfaceType
                | NodeKind::Class
                | NodeKind::InnerClass
                | NodeKind::AbstractMethod
                | NodeKind::SealedClass
                | NodeKind::Annotation
                | NodeKind::TypeAlias
        ),
        RelationEdgeKindV1::Calls => matches!(
            target_kind,
            NodeKind::Function
                | NodeKind::Method
                | NodeKind::StructMethod
                | NodeKind::Constructor
                | NodeKind::AbstractMethod
                | NodeKind::ArrowFunction
                | NodeKind::Procedure
                | NodeKind::Macro
                // `new Foo()` names the class. Without this, constructor
                // sites never became Calls edges and callers stayed empty.
                | NodeKind::Class
                | NodeKind::InnerClass
                | NodeKind::SealedClass
                | NodeKind::CaseClass
                | NodeKind::DataClass
                // Rust tuple constructors target the struct; Rust resolution
                // also requires the parser's callable arity evidence.
                | NodeKind::Struct
        ),
        RelationEdgeKindV1::TypeOf => matches!(
            target_kind,
            NodeKind::Struct
                | NodeKind::Enum
                | NodeKind::Trait
                | NodeKind::TypeAlias
                | NodeKind::Class
                | NodeKind::Interface
                | NodeKind::InnerClass
                | NodeKind::Annotation
                | NodeKind::InterfaceType
                | NodeKind::CaseClass
                | NodeKind::GenericParam
                | NodeKind::Union
                | NodeKind::Typedef
                | NodeKind::DataClass
                | NodeKind::SealedClass
                | NodeKind::KotlinObject
                | NodeKind::Mixin
                | NodeKind::Delegate
                | NodeKind::Record
                | NodeKind::PascalRecord
                | NodeKind::ProtoMessage
        ),
        RelationEdgeKindV1::Annotates => matches!(
            target_kind,
            NodeKind::Annotation | NodeKind::Decorator | NodeKind::AnnotationUsage
        ),
        _ => true,
    }
}

fn canonical_relation_edges(
    raw_edges: &[Edge],
    symbols: &[SymbolRow],
) -> (Vec<CanonicalRelationEdgeV1>, Vec<CodeIndexEdgeAbstentionV1>) {
    let mut by_node_id = BTreeMap::new();
    for symbol in symbols {
        match by_node_id.entry(symbol.node_id.as_str()) {
            std::collections::btree_map::Entry::Vacant(entry) => {
                entry.insert(Some(symbol));
            }
            std::collections::btree_map::Entry::Occupied(mut entry) => {
                entry.insert(None);
            }
        }
    }

    let mut edges = Vec::new();
    let mut abstentions = Vec::new();
    for edge in raw_edges {
        let Some(Some(from)) = by_node_id.get(edge.source.as_str()) else {
            abstentions.push(edge_abstention(
                edge,
                CodeIndexEdgeAbstentionReasonV1::MissingSymbolEndpoint,
            ));
            continue;
        };
        let Some(Some(to)) = by_node_id.get(edge.target.as_str()) else {
            abstentions.push(edge_abstention(
                edge,
                CodeIndexEdgeAbstentionReasonV1::MissingSymbolEndpoint,
            ));
            continue;
        };
        let Some(kind) = canonical_relation_kind(&edge.kind) else {
            abstentions.push(edge_abstention(
                edge,
                CodeIndexEdgeAbstentionReasonV1::UnsupportedRelationKind,
            ));
            continue;
        };
        edges.push(CanonicalRelationEdgeV1 {
            from_occurrence: from.occurrence.clone(),
            to_occurrence: to.occurrence.clone(),
            kind,
            authority: EdgeAuthorityV1::SyntaxExact,
            evidence_span: from.span,
        });
    }
    edges.sort_by(|left, right| canonical_edge_key(left).cmp(&canonical_edge_key(right)));
    abstentions.sort();
    (edges, abstentions)
}

fn canonical_relation_kind(kind: &EdgeKind) -> Option<RelationEdgeKindV1> {
    match kind {
        EdgeKind::Contains => Some(RelationEdgeKindV1::Contains),
        EdgeKind::Calls => Some(RelationEdgeKindV1::Calls),
        EdgeKind::Uses => Some(RelationEdgeKindV1::Uses),
        EdgeKind::Implements => Some(RelationEdgeKindV1::Implements),
        EdgeKind::TypeOf => Some(RelationEdgeKindV1::TypeOf),
        EdgeKind::Extends => Some(RelationEdgeKindV1::Extends),
        EdgeKind::Annotates => Some(RelationEdgeKindV1::Annotates),
        EdgeKind::Returns => Some(RelationEdgeKindV1::Returns),
        EdgeKind::Receives => Some(RelationEdgeKindV1::Receives),
        EdgeKind::DerivesMacro => None,
    }
}

fn edge_abstention(
    edge: &Edge,
    reason: CodeIndexEdgeAbstentionReasonV1,
) -> CodeIndexEdgeAbstentionV1 {
    CodeIndexEdgeAbstentionV1 {
        source_node_id: edge.source.clone(),
        target_node_id: edge.target.clone(),
        kind: edge.kind,
        reason,
    }
}

pub(crate) fn canonical_edge_key(
    edge: &CanonicalRelationEdgeV1,
) -> (
    &SymbolOccurrenceId,
    &SymbolOccurrenceId,
    RelationEdgeKindV1,
    u64,
    u64,
) {
    (
        &edge.from_occurrence,
        &edge.to_occurrence,
        edge.kind,
        edge.evidence_span.start_byte,
        edge.evidence_span.end_byte,
    )
}

/// End offset of the line containing `start` (exclusive of the newline).
fn offsets_line_end(source: &str, start: u64) -> u64 {
    let rest = &source[start as usize..];
    start
        + rest
            .find('\n')
            .map_or(rest.len() as u64, |index| index as u64)
}

/// Emit pinned fallback windows over one unowned gap as `FileWindow` chunks.
///
/// The split path is `[gap ordinal, byte offset within the gap, window size]`:
/// gap-relative, never file-absolute, so pure line shifts outside the gap
/// leave the chunk identity unchanged (content digests still track content),
/// while the gap ordinal keeps two unowned regions from minting the same id.
fn emit_windows(
    source: &str,
    start: u64,
    end: u64,
    gap_ordinal: u64,
    pending: &mut Vec<PendingChunk>,
) {
    for window in fallback_windows(source, start, end) {
        let mut split_path = vec![u32::try_from(gap_ordinal).unwrap_or(u32::MAX)];
        split_path.extend(window_split_path(start, window));
        pending.push(PendingChunk {
            grain: CodeSearchChunkGrainV1::FileWindow,
            symbol: None,
            split_path,
            span: SourceSpan {
                start_byte: window.0,
                end_byte: window.0 + window.1,
            },
            parent: None,
        });
    }
}

fn span_is_whitespace_only(source: &str, span: SourceSpan) -> bool {
    if span.is_empty() {
        return false;
    }
    let text = &source[span.start_byte as usize..span.end_byte as usize];
    !text.is_empty() && text.chars().all(char::is_whitespace)
}

/// Fold whitespace-only `FileWindow` pieces into an adjacent retrievable
/// grain so those bytes stay covered without minting an unreachable row.
///
/// The target is the nearest piece by span: the preceding retrievable
/// piece whose `end_byte` equals the window start, otherwise the
/// following retrievable piece whose `start_byte` equals the window end.
/// Any retrievable grain, including [`CodeSearchChunkGrainV1::SymbolBody`],
/// may be the target. Overlapping fallback windows in one whitespace gap
/// are attributed as one contiguous range; a piece that merely overlaps the
/// run without abutting it (possible only inside an oversized unowned
/// region) is not a target. A window is left in place only when no such
/// neighbor exists or folding it would exceed [`MAX_CHUNK_TEXT_BYTES`].
fn attribute_whitespace_only_windows(source: &str, pending: &mut Vec<PendingChunk>) {
    let whitespace_windows: Vec<usize> = pending
        .iter()
        .enumerate()
        .filter(|(_, piece)| {
            piece.grain == CodeSearchChunkGrainV1::FileWindow
                && span_is_whitespace_only(source, piece.span)
        })
        .map(|(index, _)| index)
        .collect();
    if whitespace_windows.is_empty() {
        return;
    }

    let mut ordered = whitespace_windows;
    ordered.sort_by_key(|&index| (pending[index].span.start_byte, pending[index].span.end_byte));

    // Every retrievable piece by the byte it ends and starts at. A file of
    // many small statements has one gap per statement, so each gap must find
    // its neighbours without reading the other pieces.
    let mut gaps = vec![false; pending.len()];
    for &index in &ordered {
        gaps[index] = true;
    }
    let examined = |index: usize| {
        #[cfg(test)]
        tests::PIECES_EXAMINED.with(|count| count.set(count.get() + 1));
        index
    };
    let mut ending_at: HashMap<u64, Vec<usize>> = HashMap::new();
    let mut starting_at: HashMap<u64, Vec<usize>> = HashMap::new();
    for (index, piece) in pending.iter().enumerate() {
        if gaps[examined(index)]
            || piece.span.is_empty()
            || span_is_whitespace_only(source, piece.span)
        {
            continue;
        }
        ending_at
            .entry(piece.span.end_byte)
            .or_default()
            .push(index);
        starting_at
            .entry(piece.span.start_byte)
            .or_default()
            .push(index);
    }

    let mut runs: Vec<(u64, u64, Vec<usize>)> = Vec::new();
    for index in ordered {
        let span = pending[index].span;
        match runs.last_mut() {
            Some((_, run_end, run)) if span.start_byte <= *run_end => {
                *run_end = (*run_end).max(span.end_byte);
                run.push(index);
            }
            _ => runs.push((span.start_byte, span.end_byte, vec![index])),
        }
    }

    let mut drop = vec![false; pending.len()];
    for (start, end, run) in runs {
        // Nearest by span, not pending-vector order: an enclosing parent
        // can appear first and is not the abutting neighbor. Runs are read in
        // source order and never abut, so a piece widened by an earlier run
        // still ends or starts where this one looks for it only if it did so
        // before.
        let preceding = ending_at.get(&start).and_then(|pieces| {
            pieces
                .iter()
                .map(|&index| examined(index))
                .filter(|&index| pending[index].span.end_byte == start)
                .max_by_key(|&index| pending[index].span.start_byte)
        });
        let following = starting_at.get(&end).and_then(|pieces| {
            pieces
                .iter()
                .map(|&index| examined(index))
                .filter(|&index| pending[index].span.start_byte == end)
                .min_by_key(|&index| pending[index].span.end_byte)
        });
        let Some(target) = preceding.or(following) else {
            continue;
        };
        let new_start = pending[target].span.start_byte.min(start);
        let new_end = pending[target].span.end_byte.max(end);
        if new_end.saturating_sub(new_start) > MAX_CHUNK_TEXT_BYTES as u64 {
            continue;
        }
        pending[target].span.start_byte = new_start;
        pending[target].span.end_byte = new_end;
        for index in run {
            drop[index] = true;
        }
    }

    let mut kept = Vec::with_capacity(pending.len());
    for (index, piece) in std::mem::take(pending).into_iter().enumerate() {
        if !drop[index] {
            kept.push(piece);
        }
    }
    *pending = kept;
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    use super::*;

    std::thread_local! {
        /// Pieces read while folding gaps, so a test can count work, not time.
        pub(super) static PIECES_EXAMINED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }
    use tracedecay_domain::{
        BoundedChunkText, ChunkerRevision, CodeGenerationId, CodeIndexWorkerSelectionV1,
        CodeSearchChunkAnchorV1, CodeSearchChunkGrainV1, CodeSearchChunkId, CodeSnapshotFileV1,
        CodeSnapshotV1, ContentDigest, FileOccurrenceId, GrammarRevision,
        LanguageDescriptorRevision, LanguageId, ProjectId, SnapshotFileDispositionV1, SourceSpan,
        SymbolOccurrenceId, UtcMicros, ValidatedCodeFileV1,
    };
    use tracedecay_process_resources::resident_memory::DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1;

    use crate::extract::{
        ExtractionCancellation, LanguageExtractor as CanonicalLanguageExtractor, NeverCancelled,
        TreeSitterExtractor,
    };
    use crate::intake::{CodeIndexIntake, SnapshotCodeIntake};
    use crate::languages::{LanguageRegistry, StaticLanguageRegistry};

    struct AlwaysCancelled;

    impl ExtractionCancellation for AlwaysCancelled {
        fn is_cancelled(&self) -> bool {
            true
        }
    }

    use tracedecay_domain::test_fixtures::id;

    use tracedecay_domain::test_fixtures::repeated_sha256_text as digest;

    fn fixture_function_row(
        source: &str,
        node_id: &str,
        occurrence: &str,
        qualified_name: &str,
        identity_byte: char,
        span: SourceSpan,
    ) -> SymbolRow {
        let start = span.start_byte as usize;
        let end = span.end_byte as usize;
        SymbolRow {
            node_id: node_id.to_owned(),
            span,
            name: qualified_name
                .rsplit("::")
                .next()
                .unwrap_or(qualified_name)
                .to_owned(),
            qualified_name: qualified_name.to_owned(),
            kind: "function".to_owned(),
            visibility: "private".to_owned(),
            branches: 0,
            loops: 0,
            max_nesting: 0,
            complexity_analysis: ComplexityAnalysisV1::Complete,
            line_span: source[start..end].lines().count() as u32,
            start_line: source[..start].matches('\n').count() as u32,
            signature: None,
            docstring: None,
            is_async: false,
            derives: Vec::new(),
            skip_test_coverage: false,
            parent: None,
            identity: id(&digest(identity_byte)),
            occurrence: SymbolOccurrenceId::new(occurrence)
                .expect("valid fixture symbol occurrence"),
            arity: None,
        }
    }

    fn file_chunks() -> CodeFileChunksV1 {
        let generation_id: CodeGenerationId = id("generation.fixture");
        let file_occurrence_id: FileOccurrenceId = id("file.fixture");
        let chunk_id: CodeSearchChunkId = id("chunk.fixture");
        CodeFileChunksV1 {
            document: CodeSearchDocumentV1 {
                generation_id: generation_id.clone(),
                file_occurrence_id: file_occurrence_id.clone(),
                content_digest: id::<ContentDigest>(&digest('a')),
                eligibility: CodeSearchEligibilityV1::Eligible,
                chunk_ids: vec![chunk_id.clone()],
            },
            chunks: vec![Arc::new(CodeSearchChunkV1 {
                id: chunk_id,
                anchor: CodeSearchChunkAnchorV1 {
                    generation_id,
                    file_occurrence_id,
                    symbol_occurrence_id: None,
                    parent_chunk_id: None,
                    source_span: SourceSpan {
                        start_byte: 0,
                        end_byte: 4,
                    },
                    grain: CodeSearchChunkGrainV1::FileWindow,
                    ordinal: 0,
                },
                content_digest: id::<ContentDigest>(&digest('b')),
                language_descriptor_revision: id::<LanguageDescriptorRevision>("descriptor.v1"),
                chunker_revision: id::<ChunkerRevision>("chunker.v1"),
                exact_terms: vec![],
                subtokens: vec!["text".to_owned()],
                text: BoundedChunkText::new("text").unwrap(),
            })],
        }
    }

    #[test]
    fn file_chunks_reject_mixed_generation_or_document_membership() {
        file_chunks().validate().expect("consistent file chunks");

        let mut mixed_generation = file_chunks();
        Arc::make_mut(&mut mixed_generation.chunks[0])
            .anchor
            .generation_id = id("generation.other");
        assert_eq!(
            mixed_generation.validate(),
            Err(ChunkingFailureV1::GenerationMismatch)
        );

        let mut wrong_membership = file_chunks();
        wrong_membership.document.chunk_ids[0] = id("chunk.other");
        assert_eq!(
            wrong_membership.validate(),
            Err(ChunkingFailureV1::NonCanonicalIdentity(
                crate::noncanonical::NonCanonicalCauseV1::new(
                    crate::noncanonical::NonCanonicalReasonCodeV1::DocumentChunkMembershipMismatch,
                )
            ))
        );
    }

    const ADMISSION_STEP_DEADLINE: Duration = Duration::from_secs(10);

    fn wait_until(what: &str, condition: impl Fn() -> bool) {
        let started = Instant::now();
        while !condition() {
            assert!(
                started.elapsed() < ADMISSION_STEP_DEADLINE,
                "{what} did not happen within {ADMISSION_STEP_DEADLINE:?}"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// The caller that already holds one background-CPU unit keeps it for the
    /// ordered chunk sweep. A full-width waiter queued at the FIFO head must
    /// stay queued: handing it the caller's unit is the return path that left
    /// the same parent holding the role on every batch.
    #[test]
    fn ordered_chunk_sweep_does_not_return_the_callers_cpu_unit() {
        // The installed authority is global. Run this scenario alone so its
        // queue counters cannot be advanced by another test's admissions.
        if std::env::var_os("TRACEDECAY_CHUNK_SWEEP_ROLE_CHILD").is_none() {
            let output = std::process::Command::new(std::env::current_exe().expect("test binary"))
                .arg("--exact")
                .arg(std::thread::current().name().expect("named libtest thread"))
                .arg("--nocapture")
                .env("TRACEDECAY_CHUNK_SWEEP_ROLE_CHILD", "1")
                .output()
                .expect("run isolated admission test");
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
            return;
        }
        let installed = crate::parallelism::install_worker_plan(
            CodeIndexWorkerSelectionV1::Automatic {},
            DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1.get(),
        )
        .expect("install the automatic worker plan");
        let authority = installed.background_cpu;
        let width = authority.width().get();
        if width < 2 {
            return;
        }
        // Above the old batch threshold so a reverted join still admits leaves.
        let chunks =
            std::iter::repeat_n(Arc::clone(&file_chunks().chunks[0]), 64).collect::<Vec<_>>();
        let holder_admitted = Arc::new(AtomicBool::new(false));
        let head_queued = Arc::new(AtomicBool::new(false));
        let head_finished = Arc::new(AtomicBool::new(false));

        let holder = {
            let authority = Arc::clone(&authority);
            let holder_admitted = Arc::clone(&holder_admitted);
            let head_queued = Arc::clone(&head_queued);
            let head_finished = Arc::clone(&head_finished);
            std::thread::spawn(move || {
                crate::parallelism::with_background_cpu_permit(|| {
                    holder_admitted.store(true, Ordering::SeqCst);
                    wait_until("full-width head request queued", || {
                        head_queued.load(Ordering::SeqCst)
                    });
                    assert_eq!(authority.active_units(), 1);
                    assert_eq!(authority.waiting_work_units(), width);
                    try_for_each_chunk_ordered(&chunks, |_| Ok(())).expect("ordered chunk sweep");
                    assert!(
                        !head_finished.load(Ordering::SeqCst),
                        "the chunk sweep returned the caller's unit to the FIFO head"
                    );
                    assert_eq!(
                        authority.active_units(),
                        1,
                        "the caller must still hold its unit after the sweep"
                    );
                    assert_eq!(
                        authority.waiting_work_units(),
                        width,
                        "chunk leaves joined the FIFO as their own waiters"
                    );
                });
            })
        };
        wait_until("holder admitted", || holder_admitted.load(Ordering::SeqCst));

        let head = {
            let head_finished = Arc::clone(&head_finished);
            std::thread::spawn(move || {
                crate::parallelism::with_background_cpu_permits(width, || {
                    head_finished.store(true, Ordering::SeqCst);
                });
            })
        };
        wait_until("head request waiting for the full width", || {
            authority.waiting_work_units() >= width
        });
        head_queued.store(true, Ordering::SeqCst);

        let started = Instant::now();
        while !holder.is_finished() {
            assert!(
                started.elapsed() < ADMISSION_STEP_DEADLINE,
                "ordered chunk sweep wedged for {ADMISSION_STEP_DEADLINE:?}: \
                 active_units={} waiting_work_units={}",
                authority.active_units(),
                authority.waiting_work_units()
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        holder.join().expect("holder thread");
        head.join().expect("head thread");
        assert!(head_finished.load(Ordering::SeqCst));
        assert_eq!(authority.active_units(), 0);
        assert_eq!(authority.waiting_work_units(), 0);
    }

    const RUST_SOURCE: &str = "//! Module documentation.\n\nuse std::collections::HashMap;\n\n/// Doc comment.\npub fn alpha(x: u32) -> u32 {\n    x + 1\n}\n\npub struct Holder {\n    map: HashMap<u32, u32>,\n}\n\nimpl Holder {\n    pub fn get(&self, key: u32) -> Option<u32> {\n        self.map.get(&key).copied()\n    }\n}\n\n// A trailing free-floating comment.\n";

    fn chunker() -> DeterministicCodeChunker {
        DeterministicCodeChunker::new(
            id("generation.fixture"),
            id("repo.fixture"),
            id("chunker.v1"),
        )
    }

    fn validated_file(path: &str, bytes: &[u8]) -> BoundCodeFileV1 {
        validated_file_in("rust", path, bytes)
    }

    fn validated_file_in(language: &str, path: &str, bytes: &[u8]) -> BoundCodeFileV1 {
        let file = CodeSnapshotFileV1 {
            file_occurrence_id: id("file.fixture"),
            logical_path: path.to_owned(),
            language: Some(id::<LanguageId>(language)),
            content_digest: content_digest(bytes),
            disposition: SnapshotFileDispositionV1::Present,
        };
        let intake = SnapshotCodeIntake::new(StaticLanguageRegistry::new(), UtcMicros(1_000_000));
        let capability = intake
            .admit(CodeSnapshotV1 {
                repository: id("repo.fixture"),
                worktree: None,
                reference: None,
                source_revision: None,
                content_identity: content_digest(bytes),
                captured_at: UtcMicros(1_000_000),
                files: vec![file.clone()],
                omitted_sources: Vec::new(),
            })
            .expect("snapshot capability");
        intake
            .bind_file(
                &capability,
                &id::<ProjectId>("project.fixture"),
                ValidatedCodeFileV1 {
                    generation_id: id("generation.fixture"),
                    file,
                    snapshot_digest: capability.snapshot().intake_digest.clone(),
                    source_bytes: bytes.to_vec(),
                },
            )
            .expect("bound file")
    }

    fn extract_rust(file: &BoundCodeFileV1) -> ExtractedCodeFileV1 {
        TreeSitterExtractor::new()
            .extract(file, &rust_descriptor(), &NeverCancelled)
            .expect("fixture extraction")
    }

    fn index_rust(
        file: &BoundCodeFileV1,
    ) -> Result<(CodeFileIndexArtifactsV1, ExactExtractionAuthorityV1), ChunkingFailureV1> {
        chunker().index_file_with_authority_from_extraction(
            file,
            &extract_rust(file),
            &rust_descriptor(),
            &NeverCancelled,
        )
    }

    fn rust_descriptor() -> tracedecay_domain::LanguageDescriptorV1 {
        StaticLanguageRegistry::new()
            .descriptor(&id::<LanguageId>("rust"))
            .expect("rust descriptor")
            .clone()
    }

    fn chunk_source(source: &str) -> CodeFileChunksV1 {
        let file = validated_file("src/lib.rs", source.as_bytes());
        index_rust(&file).expect("chunking succeeds").0.chunks
    }

    /// A generation-sized chunk set, built from real extraction rather than
    /// hand-assembled chunks.
    fn wide_chunk_source(symbols: usize) -> String {
        let mut source =
            String::from("//! Module documentation.\n\nuse std::collections::HashMap;\n\n");
        for index in 0..symbols {
            source.push_str(&format!(
                "/// Doc comment for symbol {index}.\npub fn symbol_{index}(value: u32, label: &str) -> u32 {{\n    let mapping: HashMap<u32, &str> = HashMap::new();\n    let _ = mapping.get(&value).unwrap_or(&label);\n    value + {index}\n}}\n\n"
            ));
        }
        source
    }

    fn wide_chunks(symbols: usize) -> CodeFileChunksV1 {
        let chunks = chunk_source(&wide_chunk_source(symbols));
        assert!(
            chunks.chunks.len() > 16,
            "fixture must be a non-trivial generation, got {} chunks",
            chunks.chunks.len()
        );
        chunks
    }

    fn sequential_digest_reference(
        chunks: &[Arc<CodeSearchChunkV1>],
    ) -> BTreeMap<CodeSearchChunkId, String> {
        let mut digests = BTreeMap::new();
        for chunk in chunks {
            digests.insert(
                chunk.id.clone(),
                canonical_digest(EXACT_EXTRACTION_AUTHORITY_SEPARATOR, chunk.as_ref())
                    .expect("reference digest"),
            );
        }
        digests
    }

    /// A row that is not the minted allocation is admitted by digest: an
    /// equal copy passes, a same-id row with different bytes is refused, and
    /// the minted rows keep admitting after every other reference to them
    /// is gone.
    #[test]
    fn admission_falls_back_to_the_digest_for_rows_it_did_not_mint() {
        let chunks = wide_chunks(48);
        let authority = ExactExtractionAuthorityV1::restore(&chunks).expect("sealed authority");

        let copy = Arc::new((*chunks.chunks[5]).clone());
        assert!(!Arc::ptr_eq(&copy, &chunks.chunks[5]));
        authority
            .admit(Arc::clone(&copy))
            .expect("an equal row in a fresh allocation is admitted by digest");

        let mut forged = (*chunks.chunks[5]).clone();
        forged.subtokens.push("forged".to_owned());
        assert!(matches!(
            authority.admit(Arc::new(forged)),
            Err(ChunkingFailureV1::NonCanonicalIdentity(cause))
                if cause.reason_code()
                    == crate::noncanonical::NonCanonicalReasonCodeV1::ExactAuthorityMismatch
        ));

        let mut unknown = (*chunks.chunks[5]).clone();
        unknown.id = id("chunk.v1.unknown");
        assert!(matches!(
            authority.admit(Arc::new(unknown)),
            Err(ChunkingFailureV1::NonCanonicalIdentity(_))
        ));

        let copies = chunks
            .chunks
            .iter()
            .map(|chunk| Arc::new((**chunk).clone()))
            .collect::<Vec<_>>();
        drop(chunks);
        authority
            .validate_all(&copies)
            .expect("digests outlive the minted allocations");
    }

    /// A restored authority admits its own rows on allocation identity alone,
    /// so a generation's worth of rows must come back without deriving one
    /// canonical digest.
    #[test]
    fn minting_derives_no_digest_until_an_admission_needs_one() {
        let chunks = wide_chunks(48);
        let authority = ExactExtractionAuthorityV1::restore(&chunks).expect("sealed authority");
        authority
            .validate_all(&chunks.chunks)
            .expect("the minted rows are admitted");
        assert!(
            authority
                .chunk_digests
                .values()
                .all(|minted| minted.digest.get().is_none()),
            "admitting the minted rows must not derive a digest"
        );

        let copy = Arc::new((*chunks.chunks[7]).clone());
        authority
            .admit(copy)
            .expect("an equal row in a fresh allocation is admitted by digest");
        assert_eq!(
            authority
                .chunk_digests
                .values()
                .filter(|minted| minted.digest.get().is_some())
                .count(),
            1,
            "only the row an admission could not settle by identity is digested"
        );
    }

    /// Digests derived on demand must be byte-identical, in the same
    /// association, to the single-threaded reference sweep.
    #[test]
    fn derived_digests_and_admission_match_the_sequential_reference() {
        let chunks = wide_chunks(48);
        let reference = sequential_digest_reference(&chunks.chunks);

        let authority = ExactExtractionAuthorityV1::restore(&chunks).expect("sealed authority");
        assert_eq!(
            authority.digests().expect("derived digests"),
            reference,
            "a digest derived on demand must equal the one the mint used to compute"
        );

        authority
            .validate_all(&chunks.chunks)
            .expect("ordered validation accepts its own chunks");

        let admitted = authority
            .admit_all(chunks.chunks.clone())
            .expect("ordered admission");
        let readmitted = admitted
            .into_iter()
            .map(ExtractionAdmittedCodeSearchChunkV1::into_chunk)
            .collect::<Vec<_>>();
        let expected = chunks
            .chunks
            .iter()
            .map(|chunk| (**chunk).clone())
            .collect::<Vec<_>>();
        assert_eq!(readmitted, expected, "admission must preserve order");
    }

    /// The ordered sweep reports the lowest-index failure, the same error a
    /// short-circuit over the chunks produces.
    #[test]
    fn ordered_validation_reports_the_lowest_index_failure() {
        let baseline = wide_chunks(48);
        let early = 3usize;
        let late = baseline.chunks.len() - 2;
        assert!(early < late);

        let mut identity_first = baseline.clone();
        let early_id = identity_first.chunks[early].id.clone();
        Arc::make_mut(&mut identity_first.chunks[early])
            .anchor
            .parent_chunk_id = Some(early_id);
        Arc::make_mut(&mut identity_first.chunks[late])
            .anchor
            .generation_id = id("generation.other");
        assert!(matches!(
            identity_first.validate(),
            Err(ChunkingFailureV1::NonCanonicalIdentity(_))
        ));

        let mut generation_first = baseline.clone();
        Arc::make_mut(&mut generation_first.chunks[early])
            .anchor
            .generation_id = id("generation.other");
        let late_id = generation_first.chunks[late].id.clone();
        Arc::make_mut(&mut generation_first.chunks[late])
            .anchor
            .parent_chunk_id = Some(late_id);
        assert_eq!(
            generation_first.validate(),
            Err(ChunkingFailureV1::GenerationMismatch)
        );
    }

    /// A typed failure stops later units, and an earlier panic is returned as
    /// a typed failure rather than unwinding the sweep.
    #[test]
    fn ordered_sweep_keeps_the_earliest_unit() {
        let chunks = wide_chunks(48);
        let early = 3usize;
        let late = chunks.chunks.len() - 1;
        assert!(early < late);

        let kept = try_for_each_chunk_ordered(&chunks.chunks, |chunk| {
            let index = chunks
                .chunks
                .iter()
                .position(|candidate| Arc::ptr_eq(candidate, chunk))
                .expect("chunk index");
            if index == late {
                panic!("later unit");
            }
            if index == early {
                return Err(ChunkingFailureV1::GenerationMismatch);
            }
            Ok(())
        });
        assert_eq!(
            kept,
            Err(ChunkingFailureV1::GenerationMismatch),
            "the earlier typed failure must survive a later panic"
        );

        let panicked = try_for_each_chunk_ordered(&chunks.chunks, |chunk| {
            let index = chunks
                .chunks
                .iter()
                .position(|candidate| Arc::ptr_eq(candidate, chunk))
                .expect("chunk index");
            if index == early {
                panic!("earliest unit");
            }
            if index == late {
                return Err(ChunkingFailureV1::GenerationMismatch);
            }
            Ok(())
        })
        .expect_err("the earliest panic must be a typed failure, not an unwind");
        let rendered = panicked.to_string();
        assert!(
            rendered.contains(&early.to_string()),
            "the panicked unit index must be named, got {rendered}"
        );
        assert!(
            rendered.contains("panicked"),
            "the earliest failure must say the unit panicked, got {rendered}"
        );
        assert!(
            !matches!(panicked, ChunkingFailureV1::GenerationMismatch),
            "a later typed failure must not replace the earlier panic"
        );
    }

    #[test]
    fn five_grains_cover_every_eligible_byte() {
        let result = chunk_source(RUST_SOURCE);
        result.validate().expect("valid chunk set");
        assert_eq!(
            result.document.eligibility,
            CodeSearchEligibilityV1::Eligible
        );

        let grains: BTreeSet<CodeSearchChunkGrainV1> = result
            .chunks
            .iter()
            .map(|chunk| chunk.anchor.grain)
            .collect();
        for grain in [
            CodeSearchChunkGrainV1::SymbolSignature,
            CodeSearchChunkGrainV1::SymbolBody,
            CodeSearchChunkGrainV1::SymbolMember,
            CodeSearchChunkGrainV1::FilePreamble,
            CodeSearchChunkGrainV1::FileWindow,
        ] {
            assert!(grains.contains(&grain), "grain {grain:?} present");
        }

        // Union of chunk spans covers every byte of the file.
        let mut covered = vec![false; RUST_SOURCE.len()];
        for chunk in &result.chunks {
            for covered_byte in &mut covered[chunk.anchor.source_span.start_byte as usize
                ..chunk.anchor.source_span.end_byte as usize]
            {
                *covered_byte = true;
            }
        }
        assert!(covered.iter().all(|covered| *covered), "full byte coverage");

        // Member chunks link to their parent symbol's body chunk; the
        // document manifest lists chunks in canonical order.
        let member = result
            .chunks
            .iter()
            .find(|chunk| chunk.anchor.grain == CodeSearchChunkGrainV1::SymbolMember)
            .expect("member chunk");
        let parent = member
            .anchor
            .parent_chunk_id
            .as_ref()
            .expect("member parent");
        let parent_chunk = result
            .chunks
            .iter()
            .find(|chunk| &chunk.id == parent)
            .expect("parent chunk exists");
        assert_eq!(
            parent_chunk.anchor.grain,
            CodeSearchChunkGrainV1::SymbolBody
        );
        assert!(member.anchor.symbol_occurrence_id.is_some());

        // Ordinals are a canonical permutation.
        let ordinals: BTreeSet<u32> = result.chunks.iter().map(|c| c.anchor.ordinal).collect();
        assert_eq!(ordinals.len(), result.chunks.len());

        // Signature grain carries the symbol's first line.
        assert!(result.chunks.iter().any(|chunk| {
            chunk.anchor.grain == CodeSearchChunkGrainV1::SymbolSignature
                && chunk.text.as_str().contains("fn ")
        }));
    }

    fn whitespace_heavy_functions(count: usize) -> String {
        (0..count)
            .map(|index| format!("pub fn symbol_{index}() {{}}\n\n"))
            .collect()
    }

    fn assert_byte_exact_coverage(source: &str, chunks: &CodeFileChunksV1) {
        let mut covered = vec![false; source.len()];
        for chunk in &chunks.chunks {
            for covered_byte in &mut covered[chunk.anchor.source_span.start_byte as usize
                ..chunk.anchor.source_span.end_byte as usize]
            {
                *covered_byte = true;
            }
        }
        assert!(covered.iter().all(|covered| *covered), "full byte coverage");
    }

    #[test]
    fn whitespace_only_windows_are_attributed_to_neighboring_grains() {
        let source = whitespace_heavy_functions(8);
        let result = chunk_source(&source);
        result.validate().expect("valid chunk set");
        assert_byte_exact_coverage(&source, &result);

        assert!(
            result.chunks.iter().all(|chunk| {
                chunk.anchor.grain != CodeSearchChunkGrainV1::FileWindow
                    || !span_is_whitespace_only(source.as_str(), chunk.anchor.source_span)
            }),
            "whitespace-only FileWindow chunks must not be emitted"
        );

        let alpha_source = "pub fn alpha() {}\n\npub fn beta() {}\n";
        let alpha = chunk_source(alpha_source);
        alpha.validate().expect("valid adjacent-literal fixture");
        assert_byte_exact_coverage(alpha_source, &alpha);
        assert!(alpha.chunks.iter().all(|chunk| {
            chunk.anchor.grain != CodeSearchChunkGrainV1::FileWindow
                || !span_is_whitespace_only(alpha_source, chunk.anchor.source_span)
        }));

        let literal = b"alpha";
        let literal_start = alpha_source.find("alpha").expect("alpha literal") as u64;
        let literal_end = literal_start + literal.len() as u64;
        let folded_start = alpha_source.find("\n\n").expect("folded gap") as u64;
        let folded_end = folded_start + 2;
        let term = alpha
            .chunks
            .iter()
            .flat_map(|chunk| chunk.exact_terms.iter())
            .find(|term| term.original_bytes() == literal)
            .expect("exact term for alpha");
        assert_eq!(
            term.span(),
            SourceSpan {
                start_byte: literal_start,
                end_byte: literal_end,
            }
        );
        assert!(
            term.span().end_byte <= folded_start || term.span().start_byte >= folded_end,
            "exact occurrence must not cross the folded whitespace range"
        );
        for term in alpha
            .chunks
            .iter()
            .flat_map(|chunk| chunk.exact_terms.iter())
        {
            let start = term.span().start_byte as usize;
            let end = term.span().end_byte as usize;
            assert_eq!(
                &alpha_source.as_bytes()[start..end],
                term.original_bytes(),
                "exact term bytes stay on the literal"
            );
            assert!(
                !alpha_source[start..end].chars().all(char::is_whitespace),
                "exact occurrence must not land in a folded whitespace region"
            );
        }
    }

    #[test]
    fn leading_whitespace_window_folds_forward_into_the_next_retrievable_grain() {
        let source = "   hello";
        let mut pending = vec![
            PendingChunk {
                grain: CodeSearchChunkGrainV1::FileWindow,
                symbol: None,
                split_path: vec![0],
                span: SourceSpan {
                    start_byte: 0,
                    end_byte: 3,
                },
                parent: None,
            },
            PendingChunk {
                grain: CodeSearchChunkGrainV1::FileWindow,
                symbol: None,
                split_path: vec![1],
                span: SourceSpan {
                    start_byte: 3,
                    end_byte: 8,
                },
                parent: None,
            },
        ];
        attribute_whitespace_only_windows(source, &mut pending);
        assert_eq!(pending.len(), 1, "the leading whitespace window folds away");
        assert_eq!(
            pending[0].span,
            SourceSpan {
                start_byte: 0,
                end_byte: 8,
            }
        );
        assert_eq!(&source[0..8], "   hello");
        assert_eq!(pending[0].split_path, vec![1]);
    }

    #[test]
    fn all_whitespace_source_retains_whitespace_only_windows() {
        let source = "   \n\n\t  \n";
        let result = chunk_source(source);
        result.validate().expect("valid all-whitespace chunk set");
        assert_byte_exact_coverage(source, &result);
        assert!(
            !result.chunks.is_empty(),
            "an all-whitespace file must keep its FileWindow grains"
        );
        assert!(
            result.chunks.iter().all(|chunk| {
                chunk.anchor.grain == CodeSearchChunkGrainV1::FileWindow
                    && span_is_whitespace_only(source, chunk.anchor.source_span)
            }),
            "all-whitespace FileWindows must be retained when no retrievable neighbor exists"
        );
    }

    #[test]
    fn fold_that_exceeds_max_chunk_text_bytes_retains_the_window() {
        let mut source = "x".repeat(MAX_CHUNK_TEXT_BYTES);
        source.push_str("  ");
        let max = MAX_CHUNK_TEXT_BYTES as u64;
        let mut pending = vec![
            PendingChunk {
                grain: CodeSearchChunkGrainV1::SymbolBody,
                symbol: Some(0),
                split_path: vec![],
                span: SourceSpan {
                    start_byte: 0,
                    end_byte: max,
                },
                parent: None,
            },
            PendingChunk {
                grain: CodeSearchChunkGrainV1::FileWindow,
                symbol: None,
                split_path: vec![0],
                span: SourceSpan {
                    start_byte: max,
                    end_byte: max + 2,
                },
                parent: None,
            },
        ];
        attribute_whitespace_only_windows(&source, &mut pending);
        assert_eq!(
            pending.len(),
            2,
            "a fold that would exceed MAX_CHUNK_TEXT_BYTES must keep the window"
        );
        assert_eq!(
            pending[0].span,
            SourceSpan {
                start_byte: 0,
                end_byte: max,
            },
            "the retrievable target span must stay unchanged"
        );
        assert_eq!(pending[1].grain, CodeSearchChunkGrainV1::FileWindow);
        assert!(span_is_whitespace_only(&source, pending[1].span));
    }

    #[test]
    fn whitespace_window_folds_into_the_abutting_body_not_the_enclosing_parent() {
        let source = "aaaa  bbbb";
        let mut pending = vec![
            PendingChunk {
                grain: CodeSearchChunkGrainV1::SymbolSignature,
                symbol: Some(0),
                split_path: vec![],
                span: SourceSpan {
                    start_byte: 0,
                    end_byte: 10,
                },
                parent: None,
            },
            PendingChunk {
                grain: CodeSearchChunkGrainV1::SymbolBody,
                symbol: Some(1),
                split_path: vec![],
                span: SourceSpan {
                    start_byte: 0,
                    end_byte: 4,
                },
                parent: Some((0, vec![])),
            },
            PendingChunk {
                grain: CodeSearchChunkGrainV1::FileWindow,
                symbol: None,
                split_path: vec![0],
                span: SourceSpan {
                    start_byte: 4,
                    end_byte: 6,
                },
                parent: None,
            },
            PendingChunk {
                grain: CodeSearchChunkGrainV1::SymbolBody,
                symbol: Some(2),
                split_path: vec![],
                span: SourceSpan {
                    start_byte: 6,
                    end_byte: 10,
                },
                parent: Some((0, vec![])),
            },
        ];
        attribute_whitespace_only_windows(source, &mut pending);
        let body = pending
            .iter()
            .find(|piece| {
                piece.grain == CodeSearchChunkGrainV1::SymbolBody && piece.symbol == Some(1)
            })
            .expect("abutting body remains");
        assert_eq!(
            body.span,
            SourceSpan {
                start_byte: 0,
                end_byte: 6,
            },
            "the window must fold into the abutting SymbolBody, not the enclosing parent"
        );
        assert_eq!(
            pending
                .iter()
                .find(|piece| piece.grain == CodeSearchChunkGrainV1::SymbolSignature)
                .expect("parent remains")
                .span
                .end_byte,
            10,
            "the enclosing parent span must stay unchanged"
        );
        assert!(pending.iter().all(|piece| {
            piece.grain != CodeSearchChunkGrainV1::FileWindow
                || !span_is_whitespace_only(source, piece.span)
        }));
    }

    #[test]
    fn minified_single_line_symbol_keeps_its_signature_chunk_within_the_bound() {
        let mut source = String::from("pub fn minified() -> u32 { let mut total = 0;");
        while source.len() <= MAX_CHUNK_TEXT_BYTES + 4096 {
            source.push_str(" total += 1;");
        }
        source.push_str(" total }\n");
        let chunks = chunk_source(&source);
        let signature = chunks
            .chunks
            .iter()
            .find(|chunk| chunk.anchor.grain == CodeSearchChunkGrainV1::SymbolSignature)
            .expect("a one-line symbol still emits a signature chunk");
        assert_eq!(signature.text.as_str().len(), MAX_CHUNK_TEXT_BYTES);
        assert!(
            signature
                .text
                .as_str()
                .starts_with("pub fn minified() -> u32 {")
        );
        assert!(
            chunks
                .chunks
                .iter()
                .all(|chunk| { chunk.text.as_str().len() <= MAX_CHUNK_TEXT_BYTES })
        );
    }

    #[test]
    fn symbol_member_chunks_include_leading_attributes() {
        let result = chunk_source(
            "pub enum DomainError {\n    #[error(\"time interval start must not be after its end\")]\n    InvalidTimeInterval,\n}\n",
        );
        assert!(result.chunks.iter().any(|chunk| {
            chunk.anchor.grain == CodeSearchChunkGrainV1::SymbolMember
                && chunk.text.as_str().contains("InvalidTimeInterval")
                && chunk
                    .text
                    .as_str()
                    .contains("time interval start must not be after its end")
        }));
    }

    #[test]
    fn chunk_identity_ignores_content_and_line_numbers() {
        let baseline = chunk_source(RUST_SOURCE);
        // Same structure, same logical path, edited bodies and shifted
        // lines: chunk ids are unchanged, content digests are not.
        let edited_source = format!("\n\n{RUST_SOURCE}").replacen("x + 1", "x + 2", 1);
        let edited = chunk_source(&edited_source);

        let baseline_ids: BTreeSet<&CodeSearchChunkId> =
            baseline.chunks.iter().map(|chunk| &chunk.id).collect();
        let edited_ids: BTreeSet<&CodeSearchChunkId> =
            edited.chunks.iter().map(|chunk| &chunk.id).collect();
        assert_eq!(baseline_ids, edited_ids, "identity is content/line free");

        let digest_changed = baseline
            .chunks
            .iter()
            .zip(&edited.chunks)
            .any(|(left, right)| left.content_digest != right.content_digest);
        assert!(digest_changed, "content digests track content");
    }

    #[test]
    fn oversized_impl_splits_on_member_boundaries() {
        use std::fmt::Write as _;
        let mut source = String::from("pub struct Big;\n\nimpl Big {\n");
        for index in 0..300 {
            writeln!(source, "    pub fn method_{index}() -> usize {{").unwrap();
            source.push_str("        ");
            source.push_str(&"1 + ".repeat(300));
            source.push_str("1\n    }\n");
        }
        source.push_str("}\n");
        assert!(source.len() > MAX_CHUNK_TEXT_BYTES);

        let result = chunk_source(&source);
        result.validate().expect("valid chunk set");

        // Group body pieces by symbol occurrence; the impl symbol is the one
        // split into multiple pieces.
        let mut by_occurrence: std::collections::BTreeMap<
            &tracedecay_domain::SymbolOccurrenceId,
            Vec<&CodeSearchChunkV1>,
        > = std::collections::BTreeMap::new();
        for chunk in result
            .chunks
            .iter()
            .filter(|chunk| chunk.anchor.grain == CodeSearchChunkGrainV1::SymbolBody)
        {
            by_occurrence
                .entry(
                    chunk
                        .anchor
                        .symbol_occurrence_id
                        .as_ref()
                        .expect("body symbol"),
                )
                .or_default()
                .push(chunk);
        }
        let impl_pieces = by_occurrence
            .values()
            .find(|pieces| pieces.len() > 1)
            .expect("oversized impl split at member boundaries");
        // Structural split: the first piece is the impl header and every
        // later piece starts exactly on a member boundary.
        let first_text = impl_pieces[0].text.as_str();
        assert!(first_text.starts_with("impl Big"));
        for piece in &impl_pieces[1..] {
            let start = piece.anchor.source_span.start_byte as usize;
            assert!(
                source[start..].starts_with("pub fn method_"),
                "piece starts on a member boundary: {:?}",
                &source[start..start + 24]
            );
        }

        // Members are still declared as child chunks of the impl body.
        let members = result
            .chunks
            .iter()
            .filter(|chunk| chunk.anchor.grain == CodeSearchChunkGrainV1::SymbolMember)
            .count();
        assert_eq!(members, 300);

        // Deterministic split across runs.
        let again = chunk_source(&source);
        assert_eq!(result, again);
    }

    #[test]
    fn descriptor_and_generation_mismatch_are_typed_failures() {
        let file = validated_file("src/lib.rs", RUST_SOURCE.as_bytes());
        let extraction = extract_rust(&file);
        let failure = |chunker: DeterministicCodeChunker,
                       file: &BoundCodeFileV1,
                       descriptor: &LanguageDescriptorV1,
                       cancellation: &dyn ExtractionCancellation| {
            chunker
                .index_file_with_authority_from_extraction(
                    file,
                    &extraction,
                    descriptor,
                    cancellation,
                )
                .err()
        };

        // Descriptor mismatch: python descriptor against a rust extraction.
        let python = StaticLanguageRegistry::new()
            .descriptor(&id::<LanguageId>("python"))
            .expect("python descriptor")
            .clone();
        assert_eq!(
            failure(chunker(), &file, &python, &NeverCancelled),
            Some(ChunkingFailureV1::DescriptorMismatch)
        );

        // Generation mismatch: extraction attests a different content digest.
        let edited = validated_file("src/lib.rs", b"pub fn edited() {}\n");
        assert_eq!(
            failure(chunker(), &edited, &rust_descriptor(), &NeverCancelled),
            Some(ChunkingFailureV1::GenerationMismatch)
        );

        // Generation mismatch: extraction belongs to another generation.
        let other_generation = DeterministicCodeChunker::new(
            id("generation.other"),
            id("repo.fixture"),
            id("chunker.v1"),
        );
        assert_eq!(
            failure(other_generation, &file, &rust_descriptor(), &NeverCancelled),
            Some(ChunkingFailureV1::GenerationMismatch)
        );

        // Cancellation is a typed failure.
        assert_eq!(
            failure(chunker(), &file, &rust_descriptor(), &AlwaysCancelled),
            Some(ChunkingFailureV1::Cancelled)
        );
    }

    #[test]
    fn exact_terms_and_subtokens_are_classified() {
        let (terms, subtokens) = classify_chunk_text(
            "std::collections::HashMap src/main.rs --release tracedecay.data.dir E0308 pub fn alpha() {} betaValue",
            0,
        );
        let kinds: BTreeSet<ExactTechnicalTermKindV1> =
            terms.iter().map(ExactTechnicalTermV1::kind).collect();
        assert!(kinds.contains(&ExactTechnicalTermKindV1::QualifiedName));
        assert!(kinds.contains(&ExactTechnicalTermKindV1::Path));
        assert!(kinds.contains(&ExactTechnicalTermKindV1::CliFlag));
        assert!(kinds.contains(&ExactTechnicalTermKindV1::ConfigurationKey));
        assert!(kinds.contains(&ExactTechnicalTermKindV1::CompilerErrorCode));
        assert!(
            !kinds.contains(&ExactTechnicalTermKindV1::WholeSymbol),
            "text tokenization cannot mint symbol authority"
        );

        let error_term = terms
            .iter()
            .find(|term| term.kind() == ExactTechnicalTermKindV1::CompilerErrorCode)
            .expect("error code term");
        assert_eq!(error_term.original_bytes(), b"E0308");
        let flag = terms
            .iter()
            .find(|term| term.kind() == ExactTechnicalTermKindV1::CliFlag)
            .expect("flag term");
        assert_eq!(flag.canonical_bytes(), b"--release");

        // Subtokens split snake/camel/qualified tokens, lowercased.
        for expected in [
            "std",
            "collections",
            "hash",
            "map",
            "src",
            "main",
            "rs",
            "alpha",
            "beta",
            "value",
            "release",
            "e",
            "0308",
        ] {
            assert!(
                subtokens.iter().any(|subtoken| subtoken == expected),
                "subtoken {expected} present in {subtokens:?}"
            );
        }
        // Deterministic.
        let again = classify_chunk_text(
            "std::collections::HashMap src/main.rs --release tracedecay.data.dir E0308 pub fn alpha() {} betaValue",
            0,
        );
        assert_eq!(terms, again.0);
        assert_eq!(subtokens, again.1);
    }

    #[test]
    fn exact_term_minting_rejects_untyped_lookalikes() {
        let (terms, _) = classify_chunk_text(
            "ordinary prose\n\
             A1234 E_NOT_A_CODE deadbeef foo.bar docs/readme\n\
             error: loose prose\n\
             compiler error: typed failure\n\
             ERR_MODULE_NOT_FOUND commit:deadbeef tracedecay.data.dir src/main.rs\n\
             // fn comment_fake() {}\n\
             let source = \"fn string_fake() {}\";\n\
             fn\nnewline_fake\n\
             fn;;;punctuation_fake\n",
            0,
        );

        for rejected in [
            "ordinary",
            "prose",
            "A1234",
            "E_NOT_A_CODE",
            "deadbeef",
            "foo.bar",
            "docs/readme",
            "loose prose",
            "comment_fake",
            "string_fake",
            "newline_fake",
            "punctuation_fake",
        ] {
            assert!(
                terms
                    .iter()
                    .all(|term| term.original_bytes() != rejected.as_bytes()),
                "{rejected:?} must remain subtoken-only evidence"
            );
        }

        for (kind, accepted) in [
            (ExactTechnicalTermKindV1::CompilerErrorText, "typed failure"),
            (
                ExactTechnicalTermKindV1::RuntimeErrorCode,
                "ERR_MODULE_NOT_FOUND",
            ),
            (
                ExactTechnicalTermKindV1::CommitIdentifier,
                "commit:deadbeef",
            ),
            (
                ExactTechnicalTermKindV1::ConfigurationKey,
                "tracedecay.data.dir",
            ),
            (ExactTechnicalTermKindV1::Path, "src/main.rs"),
        ] {
            assert!(
                terms.iter().any(|term| {
                    term.kind() == kind && term.original_bytes() == accepted.as_bytes()
                }),
                "missing typed exact term {kind:?}: {accepted}"
            );
        }
    }

    #[test]
    fn parser_evidence_mints_only_real_whole_symbols() {
        let source = r#"
// fn comment_fake() {}
const TEXT: &str = "fn string_fake() {}";
// fn
// newline_fake
// fn;;;punctuation_fake
pub fn real_symbol() {}
"#;
        let result = chunk_source(source);
        let symbols: BTreeSet<Vec<u8>> = result
            .chunks
            .iter()
            .flat_map(|chunk| {
                chunk
                    .exact_terms
                    .iter()
                    .filter(|term| term.kind() == ExactTechnicalTermKindV1::WholeSymbol)
                    .map(|term| term.original_bytes().to_vec())
            })
            .collect();

        assert!(symbols.contains(b"real_symbol".as_slice()));
        for rejected in [
            b"comment_fake".as_slice(),
            b"string_fake".as_slice(),
            b"newline_fake".as_slice(),
            b"punctuation_fake".as_slice(),
        ] {
            assert!(!symbols.contains(rejected));
        }
    }

    #[test]
    fn canonical_relation_edges_bind_node_ids_sort_and_record_abstentions() {
        let source = "\n".repeat(20) + "abcdefghij";
        let symbols = vec![
            fixture_function_row(
                &source,
                "node.alpha",
                "sym.zeta",
                "crate::alpha",
                'a',
                SourceSpan {
                    start_byte: 20,
                    end_byte: 30,
                },
            ),
            fixture_function_row(
                &source,
                "node.beta",
                "sym.alpha",
                "crate::beta",
                'b',
                SourceSpan {
                    start_byte: 4,
                    end_byte: 9,
                },
            ),
            fixture_function_row(
                &source,
                "node.gamma",
                "sym.middle",
                "crate::gamma",
                'c',
                SourceSpan {
                    start_byte: 10,
                    end_byte: 19,
                },
            ),
        ];
        let raw_edges = vec![
            Edge {
                source: "node.alpha".to_owned(),
                target: "node.beta".to_owned(),
                kind: EdgeKind::Calls,
                line: Some(20),
            },
            Edge {
                source: "node.beta".to_owned(),
                target: "node.gamma".to_owned(),
                kind: EdgeKind::Uses,
                line: Some(4),
            },
            Edge {
                source: "node.alpha".to_owned(),
                target: "node.missing".to_owned(),
                kind: EdgeKind::Calls,
                line: None,
            },
            Edge {
                source: "node.alpha".to_owned(),
                target: "node.beta".to_owned(),
                kind: EdgeKind::Receives,
                line: None,
            },
            Edge {
                source: "node.alpha".to_owned(),
                target: "node.beta".to_owned(),
                kind: EdgeKind::DerivesMacro,
                line: None,
            },
        ];

        let (edges, abstentions) = canonical_relation_edges(&raw_edges, &symbols);

        assert_eq!(edges.len(), 3);
        assert_eq!(edges[0].from_occurrence.as_str(), "sym.alpha");
        assert_eq!(edges[0].to_occurrence.as_str(), "sym.middle");
        assert_eq!(edges[0].kind, RelationEdgeKindV1::Uses);
        assert_eq!(edges[0].authority, EdgeAuthorityV1::SyntaxExact);
        assert_eq!(
            edges[0].evidence_span,
            SourceSpan {
                start_byte: 4,
                end_byte: 9,
            }
        );
        assert_eq!(edges[1].from_occurrence.as_str(), "sym.zeta");
        assert_eq!(edges[1].to_occurrence.as_str(), "sym.alpha");
        assert_eq!(edges[1].kind, RelationEdgeKindV1::Calls);
        assert_eq!(edges[2].from_occurrence.as_str(), "sym.zeta");
        assert_eq!(edges[2].to_occurrence.as_str(), "sym.alpha");
        assert_eq!(edges[2].kind, RelationEdgeKindV1::Receives);

        assert_eq!(abstentions.len(), 2);
        let missing_endpoint = abstentions
            .iter()
            .find(|abstention| abstention.target_node_id == "node.missing")
            .expect("missing endpoint abstention");
        assert!(matches!(
            &missing_endpoint.reason,
            CodeIndexEdgeAbstentionReasonV1::MissingSymbolEndpoint
        ));
        assert_eq!(missing_endpoint.kind, EdgeKind::Calls);
        let unsupported_kind = abstentions
            .iter()
            .find(|abstention| abstention.kind == EdgeKind::DerivesMacro)
            .expect("unsupported kind abstention");
        assert!(matches!(
            &unsupported_kind.reason,
            CodeIndexEdgeAbstentionReasonV1::UnsupportedRelationKind
        ));
    }

    /// Two same-line methods share kind, name, and start line; the parser must
    /// still hand this path distinct endpoints so each `Contains`/`Calls`
    /// relation binds to its own symbol instead of abstaining or cross-binding.
    #[test]
    fn same_line_symbols_bind_relations_to_their_own_occurrence() {
        let compact = "struct A; struct B; fn alpha() {} fn beta() {} impl A { fn run() { alpha(); } } impl B { fn run() { beta(); } }\n";
        let formatted = "struct A;\nstruct B;\nfn alpha() {}\nfn beta() {}\nimpl A {\n    fn run() {\n        alpha();\n    }\n}\nimpl B {\n    fn run() {\n        beta();\n    }\n}\n";

        let index = |source: &str| {
            let file = validated_file("src/lib.rs", source.as_bytes());
            index_rust(&file).expect("indexing succeeds").0
        };
        let relations = |artifacts: &CodeFileIndexArtifactsV1| {
            let name_of = |occurrence: &SymbolOccurrenceId| {
                artifacts
                    .symbols
                    .iter()
                    .find(|symbol| &symbol.occurrence == occurrence)
                    .map(|symbol| symbol.qualified_name.clone())
                    .expect("edge endpoint names an indexed symbol")
            };
            artifacts
                .edges
                .iter()
                .map(|edge| {
                    (
                        edge.kind,
                        name_of(&edge.from_occurrence),
                        name_of(&edge.to_occurrence),
                    )
                })
                .collect::<BTreeSet<_>>()
        };

        let artifacts = index(compact);
        let runs = artifacts
            .symbols
            .iter()
            .filter(|symbol| symbol.kind == "method")
            .map(|symbol| symbol.qualified_name.as_str())
            .collect::<BTreeSet<_>>();
        assert_eq!(
            runs,
            BTreeSet::from(["src/lib.rs::A::run", "src/lib.rs::B::run"])
        );
        let expected = BTreeSet::from([
            (
                RelationEdgeKindV1::Contains,
                "src/lib.rs::A".to_owned(),
                "src/lib.rs::A::run".to_owned(),
            ),
            (
                RelationEdgeKindV1::Contains,
                "src/lib.rs::B".to_owned(),
                "src/lib.rs::B::run".to_owned(),
            ),
            (
                RelationEdgeKindV1::Calls,
                "src/lib.rs::A::run".to_owned(),
                "src/lib.rs::alpha".to_owned(),
            ),
            (
                RelationEdgeKindV1::Calls,
                "src/lib.rs::B::run".to_owned(),
                "src/lib.rs::beta".to_owned(),
            ),
        ]);
        let actual = relations(&artifacts);
        assert!(
            actual.is_superset(&expected),
            "missing relations: {:?}",
            expected.difference(&actual).collect::<Vec<_>>()
        );
        assert!(
            !actual.contains(&(
                RelationEdgeKindV1::Calls,
                "src/lib.rs::A::run".to_owned(),
                "src/lib.rs::beta".to_owned(),
            )),
            "A::run must not be cross-bound to beta"
        );
        // The file node is not a symbol row, so its `Contains` edges always
        // abstain; every symbol-to-symbol edge must bind.
        let symbol_abstentions = artifacts
            .edge_abstentions
            .iter()
            .filter(|abstention| !abstention.source_node_id.starts_with("file:"))
            .collect::<Vec<_>>();
        assert!(
            symbol_abstentions.is_empty(),
            "same-line naming must not produce missing-endpoint abstentions: {symbol_abstentions:?}"
        );

        // Reformatting onto separate lines changes extraction-local ids but
        // neither the relations nor the declared logical symbol identities.
        let reformatted = index(formatted);
        assert_eq!(relations(&reformatted), actual);
        let identities = |artifacts: &CodeFileIndexArtifactsV1| {
            artifacts
                .symbols
                .iter()
                .map(|symbol| (symbol.qualified_name.clone(), symbol.identity.clone()))
                .collect::<BTreeSet<_>>()
        };
        assert_eq!(identities(&reformatted), identities(&artifacts));
    }

    /// The graph-rebuild refresh batch is one no-call function per file.
    /// File-rooted `Contains` edges abstain because the file node is not a
    /// symbol row, and primitive `u32` refs have no import or glob, so the
    /// sealed relation census is empty. A same-file call still binds, so an
    /// empty edge list is that fixture's shape rather than a dead emitter.
    #[test]
    fn no_call_refresh_probe_seals_zero_relation_edges() {
        let index = |source: &str| {
            let file = validated_file("src/refresh_batch/file_0000.rs", source.as_bytes());
            index_rust(&file).expect("indexing succeeds").0
        };

        let probe = "pub fn refresh_probe_0000_000(input: u32) -> u32 { input + 0 }\n";
        let artifacts = index(probe);
        assert_eq!(artifacts.symbols.len(), 1, "{:?}", artifacts.symbols);
        assert!(
            artifacts.edges.is_empty(),
            "no-call probe must not seal relation edges: {:?}",
            artifacts.edges
        );
        assert!(
            artifacts.edge_abstentions.iter().all(|abstention| {
                abstention.reason == CodeIndexEdgeAbstentionReasonV1::MissingSymbolEndpoint
                    && abstention.kind == EdgeKind::Contains
                    && abstention.source_node_id.starts_with("file:")
            }),
            "file Contains must abstain, not vanish: {:?}",
            artifacts.edge_abstentions
        );
        assert!(
            !artifacts.edge_abstentions.is_empty(),
            "the file node still emits a Contains edge that the census drops"
        );
        assert!(
            artifacts
                .unresolved_references
                .iter()
                .all(|reference| reference.reference_name == "u32"
                    && matches!(
                        reference.kind,
                        RelationEdgeKindV1::TypeOf | RelationEdgeKindV1::Returns
                    )),
            "primitive type refs stay unresolved, not edges: {:?}",
            artifacts.unresolved_references
        );

        let calling = "pub fn caller() -> u32 { refresh_probe_0000_000(1) }\n\
                       pub fn refresh_probe_0000_000(input: u32) -> u32 { input + 0 }\n";
        let calling = index(calling);
        assert!(
            calling
                .edges
                .iter()
                .any(|edge| edge.kind == RelationEdgeKindV1::Calls),
            "a same-file call must still seal, so the empty probe is not a dead path: {:?}",
            calling.edges
        );
    }

    /// A body larger than the extractor's traversal budget reaches this path
    /// as an incomplete analysis: the lineage record carries the state and
    /// offers no exact counters, while ordinary bodies stay exact.
    #[test]
    fn incomplete_complexity_walk_reaches_lineage_records_as_unavailable_counters() {
        let mut source = String::from("pub fn huge(mut x: u64) -> u64 {\n");
        // Dense statements keep the file under the extraction byte cap.
        for _ in 0..tracedecay_code_extraction::complexity::TRAVERSAL_BUDGET / 4 {
            source.push_str("x+=1;");
        }
        source.push_str("    if x > 3 { return x; }\n    x\n}\n\npub fn small(x: u64) -> u64 {\n    if x > 3 { return x; }\n    x\n}\n");
        let file = validated_file("src/lib.rs", source.as_bytes());
        let artifacts = index_rust(&file).expect("indexing succeeds").0;
        let record = |name: &str| {
            artifacts
                .symbols
                .iter()
                .find(|symbol| symbol.qualified_name == format!("src/lib.rs::{name}"))
                .unwrap_or_else(|| panic!("{name} lineage record"))
        };

        let huge = record("huge");
        assert_eq!(
            huge.complexity_analysis,
            ComplexityAnalysisV1::TraversalBudgetExhausted
        );
        assert_eq!(
            huge.exact_complexity(),
            None,
            "an incomplete walk must not surface counters as exact"
        );
        let wire = serde_json::to_value(huge).expect("lineage record");
        assert_eq!(
            wire["complexity_analysis"],
            serde_json::json!("traversal_budget_exhausted")
        );

        let small = record("small");
        assert_eq!(small.complexity_analysis, ComplexityAnalysisV1::Complete);
        let exact = small.exact_complexity().expect("complete walk is exact");
        assert_eq!((exact.branches, exact.max_nesting), (1, 2));
        assert!(
            serde_json::to_value(small)
                .expect("lineage record")
                .get("complexity_analysis")
                .is_none(),
            "complete records keep their pinned wire shape"
        );
    }

    #[test]
    fn resolved_calls_keep_each_parser_observed_invocation_span() {
        let source = "pub fn target() {}\npub fn caller() {\n    let _label = \"λ\"; target();\n    target();\n}\n";
        let file = validated_file("src/lib.rs", source.as_bytes());
        let artifacts = index_rust(&file).expect("indexing succeeds").0;
        let occurrence = |name: &str| {
            artifacts
                .symbols
                .iter()
                .find(|symbol| symbol.simple_name == name)
                .unwrap_or_else(|| panic!("{name} symbol"))
                .occurrence
                .clone()
        };
        let caller = occurrence("caller");
        let target = occurrence("target");
        let calls = artifacts
            .edges
            .iter()
            .filter(|edge| {
                edge.from_occurrence == caller
                    && edge.to_occurrence == target
                    && edge.kind == RelationEdgeKindV1::Calls
            })
            .collect::<Vec<_>>();

        assert_eq!(calls.len(), 2);
        assert_eq!(
            calls
                .iter()
                .map(|edge| {
                    &source[edge.evidence_span.start_byte as usize
                        ..edge.evidence_span.end_byte as usize]
                })
                .collect::<Vec<_>>(),
            ["target", "target"]
        );
        assert_ne!(calls[0].evidence_span, calls[1].evidence_span);
    }

    /// Many small declarations leave one gap each. Folding them must read a
    /// fixed number of pieces per gap, however long the file is.
    #[test]
    fn folding_gaps_reads_each_piece_a_fixed_number_of_times() {
        let folded = |declarations: usize| {
            let source = "fn a() {}\n\n".repeat(declarations);
            let mut pending = Vec::new();
            for index in 0..declarations as u64 {
                let start = index * 11;
                for grain in [
                    CodeSearchChunkGrainV1::SymbolBody,
                    CodeSearchChunkGrainV1::FileWindow,
                ] {
                    let gap = grain == CodeSearchChunkGrainV1::FileWindow;
                    pending.push(PendingChunk {
                        grain,
                        symbol: (!gap).then_some(index as usize),
                        split_path: Vec::new(),
                        span: SourceSpan {
                            start_byte: start + if gap { 9 } else { 0 },
                            end_byte: start + if gap { 11 } else { 9 },
                        },
                        parent: None,
                    });
                }
            }
            PIECES_EXAMINED.with(|count| count.set(0));
            attribute_whitespace_only_windows(&source, &mut pending);
            assert_eq!(
                pending.len(),
                declarations,
                "every gap joins its declaration"
            );
            assert!(pending.iter().all(|piece| piece.span.len() == 11));
            PIECES_EXAMINED.with(std::cell::Cell::get)
        };
        // Both pieces of a declaration once, then its two neighbors. The last
        // declaration has none after it.
        for declarations in [400, 4_000] {
            assert_eq!(folded(declarations), 4 * declarations - 1);
        }
    }

    /// The enclosing job owns the time limit. Every stage over a long file has
    /// to ask it, so a stop arrives within a few dozen declarations.
    #[test]
    fn chunking_a_long_file_asks_whether_to_stop_as_it_goes() {
        struct StopAfter(std::cell::Cell<usize>);
        impl ExtractionCancellation for StopAfter {
            fn is_cancelled(&self) -> bool {
                let left = self.0.get();
                self.0.set(left.saturating_sub(1));
                left == 0
            }
        }
        let source = "fn a() {}\n".repeat(3_200);
        let file = validated_file("src/long.rs", source.as_bytes());
        let extraction = extract_rust(&file);
        let polls = |limit: usize| {
            let control = StopAfter(std::cell::Cell::new(limit));
            let result = chunker().index_file_with_authority_from_extraction(
                &file,
                &extraction,
                &rust_descriptor(),
                &control,
            );
            (result.map(|_| ()), limit - control.0.get())
        };
        let (finished, asked) = polls(usize::MAX);
        finished.expect("an admitted file finishes");
        // Planning reads 3,200 declarations and naming their 6,400 chunks.
        assert!(asked >= 3_200 / 64 + 6_400 / 64, "asked {asked} times");
        for limit in [10, 60, asked - 1] {
            assert_eq!(polls(limit).0, Err(ChunkingFailureV1::Cancelled), "{limit}");
        }
    }

    #[test]
    fn bare_receiver_method_call_does_not_invent_a_same_file_caller() {
        let source = concat!(
            "fn prepare(value: i32) {}\n",
            "fn push(value: i32) {}\n",
            "\n",
            "struct Rows;\n",
            "impl Rows {\n",
            "    fn len(&self) -> usize { 0 }\n",
            "    fn measure(&self) -> usize { self.len() }\n",
            "}\n",
            "trait Span {}\n",
            "impl Span for Rows {\n",
            "    fn wide(&self) -> usize { self.len() }\n",
            "}\n",
            "\n",
            "fn caller(items: Vec<i32>, rows: Rows) {\n",
            "    let foreign = make();\n",
            "    foreign.prepare(1);\n",
            "    items.push(1);\n",
            "    prepare(1);\n",
            "    push(1);\n",
            "    rows.len();\n",
            "}\n",
            "fn make() -> Vec<i32> { Vec::new() }\n",
        );
        let file = validated_file("src/lib.rs", source.as_bytes());
        let artifacts = index_rust(&file).expect("indexing succeeds").0;
        let qualified = |occurrence: &SymbolOccurrenceId| {
            artifacts
                .symbols
                .iter()
                .find(|symbol| &symbol.occurrence == occurrence)
                .map_or("<missing>", |symbol| symbol.qualified_name.as_str())
        };
        let mut calls = artifacts
            .edges
            .iter()
            .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
            .map(|edge| {
                (
                    qualified(&edge.from_occurrence).to_owned(),
                    qualified(&edge.to_occurrence).to_owned(),
                )
            })
            .collect::<Vec<_>>();
        calls.sort();

        assert_eq!(
            calls,
            vec![
                (
                    "src/lib.rs::<Rows as Span>::wide".to_owned(),
                    "src/lib.rs::Rows::len".to_owned(),
                ),
                (
                    "src/lib.rs::Rows::measure".to_owned(),
                    "src/lib.rs::Rows::len".to_owned(),
                ),
                (
                    "src/lib.rs::caller".to_owned(),
                    "src/lib.rs::Rows::len".to_owned(),
                ),
                (
                    "src/lib.rs::caller".to_owned(),
                    "src/lib.rs::make".to_owned(),
                ),
                (
                    "src/lib.rs::caller".to_owned(),
                    "src/lib.rs::prepare".to_owned(),
                ),
                (
                    "src/lib.rs::caller".to_owned(),
                    "src/lib.rs::push".to_owned()
                ),
            ],
            "a bare receiver must not add a same-file caller; self and typed \
             bindings still bind: {calls:?}"
        );
    }

    /// Same-file Calls edges for one file, as `(caller, callee)` short names.
    fn index_source(path: &str, language: &str, source: &str) -> CodeFileIndexArtifactsV1 {
        let file = validated_file_in(language, path, source.as_bytes());
        let descriptor = StaticLanguageRegistry::new()
            .descriptor(&id::<LanguageId>(language))
            .expect("descriptor")
            .clone();
        let extraction = TreeSitterExtractor::new()
            .extract(&file, &descriptor, &NeverCancelled)
            .expect("fixture extraction");
        chunker()
            .index_file_with_authority_from_extraction(
                &file,
                &extraction,
                &descriptor,
                &NeverCancelled,
            )
            .expect("indexing succeeds")
            .0
    }

    fn same_file_calls(path: &str, language: &str, source: &str) -> Vec<(String, String)> {
        let artifacts = index_source(path, language, source);
        let name = |occurrence: &SymbolOccurrenceId| {
            artifacts
                .symbols
                .iter()
                .find(|symbol| &symbol.occurrence == occurrence)
                .and_then(|symbol| symbol.qualified_name.rsplit("::").next())
                .unwrap_or("<missing>")
                .to_owned()
        };
        let mut calls = artifacts
            .edges
            .iter()
            .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
            .map(|edge| (name(&edge.from_occurrence), name(&edge.to_occurrence)))
            .collect::<Vec<_>>();
        calls.sort();
        calls
    }

    /// A parameter, local or import that binds a bare name hides the
    /// file-level function of that name, so the call stays unresolved.
    #[test]
    fn go_bare_call_hidden_by_a_local_binding_does_not_bind_the_file_function() {
        let source = concat!(
            "package p\n",
            "\n",
            "func double(n int) int { return n * 2 }\n",
            "\n",
            "func byParam(double func(int) int) int { return double(1) }\n",
            "\n",
            "func byLocal() int {\n",
            "\tdouble := func(n int) int { return n }\n",
            "\treturn double(2)\n",
            "}\n",
            "\n",
            "func byVar() int {\n",
            "\tvar double = func(n int) int { return n }\n",
            "\treturn double(3)\n",
            "}\n",
            "\n",
            "func byRange(fs []func(int) int) {\n",
            "\tfor _, double := range fs {\n",
            "\t\tdouble(4)\n",
            "\t}\n",
            "}\n",
            "\n",
            "func byClosureParam() {\n",
            "\tapply(func(double func(int) int) { double(5) })\n",
            "}\n",
            "\n",
            "type T struct{}\n",
            "\n",
            "func (t T) byMethodParam(double func(int) int) int { return double(6) }\n",
            "\n",
            "func (t T) direct() int { return double(7) }\n",
            "\n",
            "func apply(f func(func(int) int)) {}\n",
            "\n",
            "func plain(other func(int) int) int { return double(other(8)) }\n",
        );
        assert_eq!(
            same_file_calls("p/p.go", "go", source),
            vec![
                ("byClosureParam".to_owned(), "apply".to_owned()),
                ("direct".to_owned(), "double".to_owned()),
                ("plain".to_owned(), "double".to_owned()),
            ],
        );
    }

    #[test]
    fn python_bare_call_hidden_by_a_local_binding_does_not_bind_the_file_function() {
        let source = concat!(
            "def price(x):\n",
            "    return x\n",
            "\n",
            "def by_parameter(price):\n",
            "    return price(1)\n",
            "\n",
            "def by_local_import():\n",
            "    from other import price\n",
            "    return price(2)\n",
            "\n",
            "def by_aliased_import():\n",
            "    from other import cost as price\n",
            "    return price(3)\n",
            "\n",
            "def by_assignment():\n",
            "    price = other.make()\n",
            "    return price(4)\n",
            "\n",
            "def by_loop(fs):\n",
            "    for price in fs:\n",
            "        price(5)\n",
            "\n",
            "def by_lambda():\n",
            "    return lambda price: price(6)\n",
            "\n",
            "class Shop:\n",
            "    def by_method_parameter(self, price):\n",
            "        return price(7)\n",
            "\n",
            "    def direct(self):\n",
            "        return price(8)\n",
            "\n",
            "def plain(other):\n",
            "    return price(other(9))\n",
            "\n",
            "def import_of_another_name():\n",
            "    from other import cost\n",
            "    return price(cost(10))\n",
        );
        assert_eq!(
            same_file_calls("p.py", "python", source),
            vec![
                ("direct".to_owned(), "price".to_owned()),
                ("import_of_another_name".to_owned(), "price".to_owned()),
                ("plain".to_owned(), "price".to_owned()),
            ],
        );
    }

    #[test]
    fn dotted_chain_references_keep_distinct_method_token_spans() {
        let source = "fn nested(builder: &WalkBuilder) { builder.repeat().repeat(); }\n";
        let file = validated_file("src/lib.rs", source.as_bytes());
        let artifacts = index_rust(&file).expect("real Rust extraction").0;
        let receiver_sites = artifacts
            .unresolved_references
            .iter()
            .filter(|reference| reference.reference_name.contains('.'))
            .map(|reference| reference.evidence_span)
            .collect::<BTreeSet<_>>();
        assert_eq!(
            receiver_sites.len(),
            2,
            "inner and outer calls are distinct sites"
        );
        for span in receiver_sites {
            assert_eq!(
                &source[span.start_byte as usize..span.end_byte as usize],
                "repeat"
            );
        }
    }

    #[test]
    fn a_local_constructor_call_does_not_hide_an_imported_one() {
        let source = "import { Imported } from './other';\nclass Local {}\nfunction make() { new Imported(); new Local(); }\n";
        let artifacts = index_source("use.ts", "typescript", source);
        let sites = artifacts
            .unresolved_references
            .iter()
            .map(|reference| {
                let span = reference.evidence_span;
                &source[span.start_byte as usize..span.end_byte as usize]
            })
            .collect::<Vec<_>>();
        assert_eq!(sites, ["Imported"]);
    }

    #[test]
    fn rust_receiver_member_identity_survives_trivia() {
        for source in [
            "fn caller(args: &Args) { args.walk_builder()?.\n build(); }\n",
            "fn caller(args: &Args) { args.walk_builder()?. /* comment */ build(); }\n",
            "fn caller(args: &Args) { args.walk_builder()?. /* decoy.unused */ build::<u8>(); }\n",
        ] {
            let file = validated_file("src/lib.rs", source.as_bytes());
            let artifacts = index_rust(&file).expect("real Rust extraction").0;
            let member = artifacts
                .unresolved_references
                .iter()
                .find(|reference| reference.reference_name.ends_with(".build"))
                .expect("parser-observed member identity");
            assert_eq!(
                &source[member.evidence_span.start_byte as usize
                    ..member.evidence_span.end_byte as usize],
                "build"
            );
        }
    }

    #[test]
    fn trait_bound_method_call_binds_the_trait_callee() {
        let source = concat!(
            "pub trait Processor {\n",
            "    fn process(&self, input: u32) -> u32;\n",
            "    fn via_self(&self, input: u32) -> u32 { self.process(input) }\n",
            "}\n",
            "pub trait Other { fn process(&self, input: u32) -> u32; }\n",
            "pub struct Doubler;\n",
            "impl Doubler { fn kick(&self, input: u32) -> u32 { self.process(input) } }\n",
            "impl Processor for Doubler { fn process(&self, input: u32) -> u32 { input * 2 } }\n",
            "pub fn via_dyn(processor: &dyn Processor, input: u32) -> u32 { processor.process(input) }\n",
            "pub fn via_impl(processor: impl Processor + 'static, input: u32) -> u32 { processor.process(input) }\n",
            "pub fn via_bound<T: Processor>(processor: &T, input: u32) -> u32 { processor.process(input) }\n",
            "pub fn via_where<T>(processor: &T, input: u32) -> u32 where T: Processor { processor.process(input) }\n",
            "pub fn ambiguous<T: Processor + Other>(processor: &T, input: u32) -> u32 { processor.process(input) }\n",
        );
        let file = validated_file("src/lib.rs", source.as_bytes());
        let artifacts = index_rust(&file).expect("indexing succeeds").0;
        let qualified = |occurrence: &SymbolOccurrenceId| {
            artifacts
                .symbols
                .iter()
                .find(|symbol| &symbol.occurrence == occurrence)
                .map_or("<missing>", |symbol| symbol.qualified_name.as_str())
        };
        let mut calls = artifacts
            .edges
            .iter()
            .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
            .map(|edge| {
                (
                    qualified(&edge.from_occurrence).to_owned(),
                    qualified(&edge.to_occurrence).to_owned(),
                )
            })
            .collect::<Vec<_>>();
        calls.sort();

        let trait_method = "src/lib.rs::Processor::process";
        let impl_method = "src/lib.rs::<Doubler as Processor>::process";
        assert_eq!(
            calls,
            vec![
                (
                    "src/lib.rs::Doubler::kick".to_owned(),
                    impl_method.to_owned()
                ),
                (
                    "src/lib.rs::Processor::via_self".to_owned(),
                    trait_method.to_owned()
                ),
                ("src/lib.rs::via_bound".to_owned(), trait_method.to_owned()),
                ("src/lib.rs::via_dyn".to_owned(), trait_method.to_owned()),
                ("src/lib.rs::via_impl".to_owned(), trait_method.to_owned()),
                ("src/lib.rs::via_where".to_owned(), trait_method.to_owned()),
            ],
            "a unique trait bound is the callee; two bounds and a bare method name are not: {calls:?}"
        );
    }

    #[test]
    fn self_call_inside_an_inline_module_binds_the_module_scoped_method() {
        let source = concat!(
            "mod inner {\n",
            "    pub struct Rows;\n",
            "    trait Wide { fn wide(&self) -> usize; }\n",
            "    impl Wide for Rows {\n",
            "        fn wide(&self) -> usize { 1 }\n",
            "    }\n",
            "    impl Rows {\n",
            "        fn len(&self) -> usize { 0 }\n",
            "        fn measure(&self) -> usize { self.len() + self.wide() }\n",
            "    }\n",
            "}\n",
        );
        let file = validated_file("src/lib.rs", source.as_bytes());
        let artifacts = index_rust(&file).expect("indexing succeeds").0;
        let qualified = |occurrence: &SymbolOccurrenceId| {
            artifacts
                .symbols
                .iter()
                .find(|symbol| &symbol.occurrence == occurrence)
                .map_or("<missing>", |symbol| symbol.qualified_name.as_str())
        };
        let mut calls = artifacts
            .edges
            .iter()
            .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
            .map(|edge| {
                (
                    qualified(&edge.from_occurrence).to_owned(),
                    qualified(&edge.to_occurrence).to_owned(),
                )
            })
            .collect::<Vec<_>>();
        calls.sort();

        assert_eq!(
            calls,
            vec![
                (
                    "src/lib.rs::inner::Rows::measure".to_owned(),
                    "src/lib.rs::inner::<Rows as Wide>::wide".to_owned(),
                ),
                (
                    "src/lib.rs::inner::Rows::measure".to_owned(),
                    "src/lib.rs::inner::Rows::len".to_owned(),
                ),
            ],
            "`self` must name the module-scoped receiver type so same-file \
             resolution still binds: {calls:?}"
        );
        let retained_calls = artifacts
            .unresolved_references
            .iter()
            .filter(|reference| reference.kind == RelationEdgeKindV1::Calls)
            .collect::<Vec<_>>();
        assert!(
            retained_calls.is_empty(),
            "a same-file self call must not be retained as cross-file: \
             {retained_calls:?}"
        );
    }

    #[test]
    fn rust_type_path_alias_parses_ufcs_trait_impl_methods() {
        assert_eq!(
            rust_type_path_alias_for_trait_impl_method("<WalkEventIter as From<WalkDir>>::from")
                .as_deref(),
            Some("WalkEventIter::from")
        );
        assert_eq!(
            rust_type_path_alias_for_trait_impl_method("<crate::Builder as crate::First>::build")
                .as_deref(),
            Some("crate::Builder::build")
        );
        assert_eq!(
            rust_type_path_alias_for_trait_impl_method("WalkEventIter::from"),
            None
        );
        assert!(rust_qualified_name_is_ufcs_trait_impl(
            "crates/ignore/src/walk.rs::<WalkEventIter as From<WalkDir>>::from"
        ));
        assert!(!rust_qualified_name_is_ufcs_trait_impl(
            "crates/ignore/src/walk.rs::WalkEventIter::from"
        ));
    }

    #[test]
    fn type_path_call_binds_unique_trait_impl_method() {
        let source = concat!(
            "struct WalkEventIter;\n",
            "struct WalkDir;\n",
            "impl From<WalkDir> for WalkEventIter {\n",
            "    fn from(it: WalkDir) -> WalkEventIter { WalkEventIter }\n",
            "}\n",
            "fn build(wd: WalkDir) {\n",
            "    let _ = WalkEventIter::from(wd);\n",
            "}\n",
        );
        let file = validated_file("src/walk.rs", source.as_bytes());
        let artifacts = index_rust(&file).expect("indexing succeeds").0;
        let from_method = artifacts
            .symbols
            .iter()
            .find(|symbol| {
                symbol.qualified_name == "src/walk.rs::<WalkEventIter as From<WalkDir>>::from"
            })
            .expect("UFCS From::from method");
        let build = artifacts
            .symbols
            .iter()
            .find(|symbol| symbol.qualified_name == "src/walk.rs::build")
            .expect("build function");
        assert!(
            artifacts.edges.iter().any(|edge| {
                edge.from_occurrence == build.occurrence
                    && edge.to_occurrence == from_method.occurrence
                    && edge.kind == RelationEdgeKindV1::Calls
                    && edge.authority == EdgeAuthorityV1::SyntaxExact
            }),
            "WalkEventIter::from must bind to <WalkEventIter as From<WalkDir>>::from"
        );
        assert!(
            !artifacts
                .unresolved_references
                .iter()
                .any(|reference| { reference.reference_name == "WalkEventIter::from" }),
            "type-path call must resolve same-file rather than remain for sealing"
        );
    }

    #[test]
    fn type_path_alias_does_not_steal_inherent_method() {
        let source = concat!(
            "struct Builder;\n",
            "trait First { fn build(&self); }\n",
            "impl Builder {\n",
            "    fn build(&self) {}\n",
            "}\n",
            "impl First for Builder {\n",
            "    fn build(&self) {}\n",
            "}\n",
            "fn assemble() {\n",
            "    Builder::build(&Builder);\n",
            "}\n",
        );
        let file = validated_file("src/lib.rs", source.as_bytes());
        let artifacts = index_rust(&file).expect("indexing succeeds").0;
        let inherent = artifacts
            .symbols
            .iter()
            .find(|symbol| symbol.qualified_name == "src/lib.rs::Builder::build")
            .expect("inherent Builder::build");
        let trait_impl = artifacts
            .symbols
            .iter()
            .find(|symbol| symbol.qualified_name == "src/lib.rs::<Builder as First>::build")
            .expect("trait-impl build");
        let assemble = artifacts
            .symbols
            .iter()
            .find(|symbol| symbol.qualified_name == "src/lib.rs::assemble")
            .expect("assemble");
        assert!(
            artifacts.edges.iter().any(|edge| {
                edge.from_occurrence == assemble.occurrence
                    && edge.to_occurrence == inherent.occurrence
                    && edge.kind == RelationEdgeKindV1::Calls
            }),
            "Builder::build must keep the inherent method when both exist"
        );
        assert!(
            artifacts.edges.iter().all(|edge| {
                edge.from_occurrence != assemble.occurrence
                    || edge.to_occurrence != trait_impl.occurrence
                    || edge.kind != RelationEdgeKindV1::Calls
            }),
            "trait-impl alias must not steal the inherent type-path binding"
        );
    }

    #[test]
    fn field_type_resolves_to_declaration_when_an_impl_has_the_same_name() {
        let source = concat!(
            "pub trait Processor { fn process(&self, value: i32) -> i32; }\n",
            "pub struct Doubler;\n",
            "impl Processor for Doubler {\n",
            "    fn process(&self, value: i32) -> i32 { value * 2 }\n",
            "}\n",
            "pub struct Holder { pub processor: Doubler }\n",
        );
        let file = validated_file("src/lib.rs", source.as_bytes());
        let artifacts = index_rust(&file).expect("indexing succeeds").0;
        let holder_field = artifacts
            .symbols
            .iter()
            .find(|symbol| symbol.simple_name == "processor")
            .expect("Holder::processor field");
        let doubler = artifacts
            .symbols
            .iter()
            .find(|symbol| symbol.simple_name == "Doubler" && symbol.kind == "struct")
            .expect("Doubler struct");
        assert!(
            artifacts
                .symbols
                .iter()
                .any(|symbol| symbol.simple_name == "Doubler" && symbol.kind == "impl"),
            "fixture must reproduce the same-name implementation candidate"
        );

        let type_edges = artifacts
            .edges
            .iter()
            .filter(|edge| {
                edge.from_occurrence == holder_field.occurrence
                    && edge.kind == RelationEdgeKindV1::TypeOf
            })
            .collect::<Vec<_>>();
        assert_eq!(type_edges.len(), 1, "field type must resolve exactly once");
        assert_eq!(type_edges[0].to_occurrence, doubler.occurrence);
        assert_eq!(
            &source[type_edges[0].evidence_span.start_byte as usize
                ..type_edges[0].evidence_span.end_byte as usize],
            "Doubler"
        );
    }

    #[test]
    fn qualified_reference_siblings_keep_their_exact_token_spans() {
        let source = "pub fn caller() { crate::target(); }\n";
        let caller = fixture_function_row(
            source,
            "node.caller",
            "sym.caller",
            "caller",
            'a',
            SourceSpan {
                start_byte: 0,
                end_byte: source.len() as u64,
            },
        );
        let site = source.find("crate::target").unwrap() as u32;
        let references = [
            UnresolvedRef {
                from_node_id: caller.node_id.clone(),
                reference_name: "crate::target".to_owned(),
                reference_kind: EdgeKind::Calls,
                line: 0,
                column: site,
                file_path: "src/lib.rs".to_owned(),
                unmodeled_import: None,
                argument_count: None,
            },
            UnresolvedRef {
                from_node_id: caller.node_id.clone(),
                reference_name: "target".to_owned(),
                reference_kind: EdgeKind::Calls,
                line: 0,
                column: site,
                file_path: "src/lib.rs".to_owned(),
                unmodeled_import: None,
                argument_count: None,
            },
        ];

        let (resolved, retained) = resolve_file_references(
            "rust",
            source,
            &line_offsets(source.as_bytes()),
            &references,
            &[caller],
            &[],
        );

        assert!(resolved.is_empty());
        assert_eq!(retained.len(), 2);
        assert_eq!(
            retained
                .iter()
                .map(|reference| {
                    &source[reference.evidence_span.start_byte as usize
                        ..reference.evidence_span.end_byte as usize]
                })
                .collect::<Vec<_>>(),
            ["crate::target", "target"]
        );
    }

    #[test]
    fn implements_reference_rejects_leaf_symbol_target_but_keeps_trait_target() {
        let source = "pub struct Implementor;\npub enum Token { Default }\npub trait Default {}\nimpl Default for Implementor {}\n";
        let implementor = fixture_function_row(
            source,
            "node.implementor",
            "sym.implementor",
            "Implementor",
            'c',
            SourceSpan {
                start_byte: 0,
                end_byte: 23,
            },
        );
        let mut enum_variant = fixture_function_row(
            source,
            "node.variant.default",
            "sym.variant.default",
            "Token::Default",
            'd',
            SourceSpan {
                start_byte: 42,
                end_byte: 49,
            },
        );
        enum_variant.kind = "enum_variant".to_owned();
        let mut trait_target = fixture_function_row(
            source,
            "node.trait.default",
            "sym.trait.default",
            "Default",
            'e',
            SourceSpan {
                start_byte: 62,
                end_byte: 69,
            },
        );
        trait_target.kind = "trait".to_owned();
        let reference = UnresolvedRef {
            from_node_id: "node.implementor".to_owned(),
            reference_name: "Default".to_owned(),
            reference_kind: EdgeKind::Implements,
            line: 3,
            column: 5,
            file_path: "src/lib.rs".to_owned(),
            unmodeled_import: None,
            argument_count: None,
        };
        let trait_occurrence = trait_target.occurrence.clone();

        let (resolved, retained) = resolve_file_references(
            "rust",
            source,
            &line_offsets(source.as_bytes()),
            &[reference],
            &[implementor, enum_variant, trait_target],
            &[],
        );
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].kind, RelationEdgeKindV1::Implements);
        assert_eq!(resolved[0].to_occurrence, trait_occurrence);
        assert!(
            retained.is_empty(),
            "a same-file-resolved reference must not also be retained: {retained:?}"
        );
    }

    /// #1199: a qualified reference whose namespace is not defined in the file
    /// must stay unresolved even when the file defines a symbol with the same
    /// short name. Extraction runs for real here: the hand-built rows in the
    /// sibling tests cannot show whether the extractor also emits a bare
    /// `Result` duplicate that would bind the local type through `by_name`.
    #[test]
    fn a_foreign_namespace_never_binds_a_local_homonym_through_extraction() {
        let source = concat!(
            "use std::fmt;\n",
            "\n",
            "pub struct Result;\n",
            "\n",
            "pub fn render(f: &mut fmt::Formatter<'_>) -> fmt::Result {\n",
            "    write!(f, \"rendered\")\n",
            "}\n",
        );
        let file = validated_file("src/lib.rs", source.as_bytes());
        let registry = tracedecay_code_extraction::LanguageRegistry::new();
        let extractor = registry
            .extractor_for_file("probe.rs")
            .expect("the Rust extractor is registered");
        let mut artifact = extractor.extract_artifact(&file.file.logical_path, source);
        artifact.result.sanitize();
        artifact.result.canonicalize_order();

        let offsets = line_offsets(source.as_bytes());
        let chunker = chunker();
        let file_identity = chunker
            .file_identity(&file.file.logical_path)
            .expect("fixture path is canonical");
        let symbol_rows = chunker
            .symbol_rows(
                &file.file.file_occurrence_id,
                &file_identity,
                &artifact.result.nodes,
                &artifact.result.unresolved_refs,
                &offsets,
                source.len() as u64,
            )
            .expect("symbol rows");
        let local_result = symbol_rows
            .iter()
            .find(|symbol| symbol.name == "Result")
            .expect("the fixture defines a local Result");

        let (resolved, retained) = resolve_file_references(
            "rust",
            source,
            &offsets,
            &artifact.result.unresolved_refs,
            &symbol_rows,
            &[],
        );

        assert!(
            !resolved
                .iter()
                .any(|edge| edge.to_occurrence == local_result.occurrence),
            "fmt::Result bound the file's own Result: {resolved:?}"
        );
        assert!(
            !retained
                .iter()
                .any(|reference| reference.reference_name == "Result"),
            "a namespace miss must not be retained under its short name: {retained:?}"
        );
    }

    #[test]
    fn qualified_reference_selects_its_namespace_and_bare_name_stays_ambiguous() {
        let source = "namespace left { interface Base {} }\nnamespace right { interface Base {} }\ninterface Child extends right::Base {}\n";
        let mut left = fixture_function_row(
            source,
            "node.left.base",
            "sym.left.base",
            "src/settings.ts::left::Base",
            'a',
            SourceSpan {
                start_byte: 27,
                end_byte: 31,
            },
        );
        left.kind = "interface".to_owned();
        let mut right = fixture_function_row(
            source,
            "node.right.base",
            "sym.right.base",
            "src/settings.ts::right::Base",
            'b',
            SourceSpan {
                start_byte: 65,
                end_byte: 69,
            },
        );
        right.kind = "interface".to_owned();
        let mut child = fixture_function_row(
            source,
            "node.child",
            "sym.child",
            "src/settings.ts::Child",
            'c',
            SourceSpan {
                start_byte: 75,
                end_byte: 113,
            },
        );
        child.kind = "interface".to_owned();
        let reference = UnresolvedRef {
            from_node_id: "node.child".to_owned(),
            reference_name: "right::Base".to_owned(),
            reference_kind: EdgeKind::Extends,
            line: 2,
            column: 24,
            file_path: "src/settings.ts".to_owned(),
            unmodeled_import: None,
            argument_count: None,
        };

        let right_occurrence = right.occurrence.clone();
        let symbols = [child, left, right];
        let (resolved, retained) = resolve_file_references(
            "rust",
            source,
            &line_offsets(source.as_bytes()),
            std::slice::from_ref(&reference),
            &symbols,
            &[],
        );
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].to_occurrence, right_occurrence);
        assert!(retained.is_empty());

        let missing_namespace = UnresolvedRef {
            reference_name: "other::Base".to_owned(),
            ..reference.clone()
        };
        let (resolved, _) = resolve_file_references(
            "rust",
            source,
            &line_offsets(source.as_bytes()),
            &[missing_namespace],
            &symbols[..2],
            &[],
        );
        assert!(
            resolved.is_empty(),
            "an explicit missing namespace must not bind a unique local short name"
        );

        let ambiguous = UnresolvedRef {
            reference_name: "Base".to_owned(),
            ..reference
        };
        let (resolved, retained) = resolve_file_references(
            "rust",
            source,
            &line_offsets(source.as_bytes()),
            &[ambiguous],
            &symbols,
            &[],
        );
        assert!(resolved.is_empty());
        assert_eq!(
            retained
                .iter()
                .map(|reference| reference.reference_name.as_str())
                .collect::<Vec<_>>(),
            ["Base"],
            "an ambiguous bare name stays a retained reference, not a silent drop"
        );
    }

    #[test]
    fn extraction_authority_rejects_matching_occurrence_forgery() {
        let source = "pub fn real_symbol() {\n    // comment_fake\n}\n";
        let file = validated_file("src/lib.rs", source.as_bytes());
        let (result, authority) = index_rust(&file).expect("parser-backed chunks");
        let mut chunk = result
            .chunks
            .chunks
            .into_iter()
            .find(|chunk| {
                chunk.anchor.grain == CodeSearchChunkGrainV1::SymbolBody
                    && chunk.text.as_str().contains("comment_fake")
            })
            .expect("symbol body chunk");
        authority
            .admit(chunk.clone())
            .expect("unchanged parser output is admitted");

        let relative = chunk
            .text
            .as_str()
            .find("comment_fake")
            .expect("forged name bytes");
        let span = SourceSpan {
            start_byte: chunk.anchor.source_span.start_byte + relative as u64,
            end_byte: chunk.anchor.source_span.start_byte
                + (relative + "comment_fake".len()) as u64,
        };
        let forged = Arc::make_mut(&mut chunk);
        forged.exact_terms.push(
            ExactTechnicalTermV1::untrusted_whole_symbol_candidate(
                b"comment_fake".to_vec(),
                span,
                forged
                    .anchor
                    .symbol_occurrence_id
                    .clone()
                    .expect("symbol occurrence"),
            )
            .expect("raw matching-occurrence candidate"),
        );
        forged.exact_terms.sort_by_key(|term| {
            (
                term.span().start_byte,
                term.span().end_byte,
                term.kind(),
                term.canonical_bytes().to_vec(),
                term.original_bytes().to_vec(),
            )
        });
        chunk
            .validate()
            .expect("raw structural validation cannot establish parser authority");
        assert_eq!(
            authority.admit(chunk).err(),
            Some(ChunkingFailureV1::NonCanonicalIdentity(
                crate::noncanonical::NonCanonicalCauseV1::new(
                    crate::noncanonical::NonCanonicalReasonCodeV1::ExactAuthorityMismatch,
                )
            )),
            "opaque authority must reject modified exact evidence"
        );
    }

    #[test]
    fn grammar_revision_in_descriptor_must_match_the_batch() {
        let file = validated_file("src/lib.rs", RUST_SOURCE.as_bytes());
        let mut descriptor = rust_descriptor();
        descriptor.grammar_revision = GrammarRevision::new("grammar.other.v1").expect("valid id");
        assert_eq!(
            chunker()
                .index_file_with_authority_from_extraction(
                    &file,
                    &extract_rust(&file),
                    &descriptor,
                    &NeverCancelled,
                )
                .err(),
            Some(ChunkingFailureV1::DescriptorMismatch)
        );
    }
}
