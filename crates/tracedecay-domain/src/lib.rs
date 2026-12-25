//! Pure, versioned domain contracts.
//!
//! This crate contains values and validation only. It performs no I/O,
//! persistence, query execution, policy evaluation, host integration, or async work.

pub mod canonical_text;
pub mod code_intelligence;
pub mod configuration;
pub mod research;
pub mod test_fixtures;
pub mod text;

pub use canonical_text::{encode_lowercase_hex, sha256_hex_suffix};
pub use code_intelligence::{
    BoundedChunkText, CanonicalRelationEdgeV1, ChangedCodeChunkSetV1, ChangedCodeChunkV1,
    ChunkLogicalIdentityV1, ChunkerRevision, CodeChunkProjectionReceiptV1, CodeGenerationId,
    CodeGenerationManifestV1, CodeGenerationSourceCommitmentsV1, CodeIndexCapabilityManifestV1,
    CodeSearchChunkAnchorV1, CodeSearchChunkGrainV1, CodeSearchChunkId, CodeSearchChunkV1,
    CodeSnapshotFileV1, CodeSnapshotV1, CodeSourceOmissionReasonV1, ComplexityAnalysisV1,
    ContentDigest, CoverageSummaryV1, ELIDED_CALL_TEXT, Edge, EdgeAuthorityV1, EdgeKind,
    ExactTechnicalTermKindV1, ExactTechnicalTermV1, ExpandoBehaviorV1, ExtractionResult,
    ExtractorRevision, FileIdentityDigest, FileOccurrenceId, GenerationPlannerIdV1,
    GenerationSealV1, GenerationTestAttributionV1, GrammarRevision, LanguageCapabilitySetV1,
    LanguageDescriptorRevision, LanguageDescriptorV1, LanguageId, LanguageRegistryRevision,
    MAX_CALL_NAME_BYTES, MAX_CHUNK_TEXT_BYTES, Node, NodeKind, OmittedCodeSourceV1,
    PROJECTION_PUBLICATION_SEPARATOR, ProjectionBatchReceiptV1, ProjectionBatchRequestV1,
    ProjectionKeyV1, ProjectionKindV1, ProjectionOperationV1, ProjectionOutcomeV1,
    ProjectionReplayReasonV1, ProviderEvaluationStateV1, RelationEdgeKindV1,
    RepositoryDirtyStateV1, SnapshotFileDispositionV1, SourceSpan, SymbolIdentityDigest,
    SymbolOccurrenceId, TestAttributionEvidenceClassV1, UnmodeledImportShapeV1, UnresolvedRef,
    ValidatedCodeFileV1, Visibility, bounded_call_name, classify_technical_token,
    code_reused_partition_arc_share_digest, code_reused_partition_digest,
    code_source_parent_delta_digest, generate_node_id, generate_node_id_at, is_cli_flag_token,
    is_commit_hash, is_commit_identifier_token, is_compiler_error_code_token,
    is_configuration_key_token, is_identifier_token, is_path_shape, is_path_token,
    is_qualified_name_token, is_runtime_error_code_token, is_technical_token_char,
    is_tool_name_token, projection_batch_publication_digest,
    projection_publication_digest_for_receipts, split_subtokens, technical_tokens,
    validate_code_logical_path,
};
pub use configuration::{
    CodeIndexWorkerLimitingReasonV1, CodeIndexWorkerSelectionV1, CodeIndexWorkerStatusV1,
};
pub use research::{
    CommitId, ComponentVersion, DomainError, ManifestDigest, ProjectId, RefId, RepositoryId,
    TreeId, UtcMicros, WorktreeId, canonical_json_bytes, canonical_sha256,
};
pub use text::blank_json_comments;
