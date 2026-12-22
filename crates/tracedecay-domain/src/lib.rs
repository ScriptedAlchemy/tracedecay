//! Pure, versioned domain contracts.
//!
//! This crate contains values and validation only. It performs no I/O,
//! persistence, query execution, policy evaluation, host integration, or async work.

pub mod canonical_text;
pub mod code_intelligence;
pub mod configuration;
pub mod observation;
pub mod process_heap;
pub mod research;
pub mod test_fixtures;
pub mod text;

pub use canonical_text::{
    encode_lowercase_hex, nonnegative_sha256_prefix, sha256_hex_suffix, sha256_prefix16,
};
pub use code_intelligence::{
    BoundedSanitizedText, CanonicalRelationEdgeV1, ChangedCodeChunkSetV1, ChangedCodeChunkV1,
    ChunkLogicalIdentityV1, ChunkerRevision, CodeChunkProjectionReceiptV1, CodeGenerationId,
    CodeGenerationManifestV1, CodeGenerationSourceCommitmentsV1, CodeIndexCapabilityManifestV1,
    CodeSearchChunkAnchorV1, CodeSearchChunkGrainV1, CodeSearchChunkId, CodeSearchChunkV1,
    CodeSourceOmissionReasonV1, ComplexityAnalysisV1, ContentDigest, CoverageSummaryV1, Edge,
    EdgeAuthorityV1, EdgeKind, EphemeralSanitizedQueryViewV1, ExactTechnicalTermKindV1,
    ExactTechnicalTermV1, ExpandoBehaviorV1, ExtractionAdmittedChunkV1, ExtractionResult,
    ExtractorRevision, FileIdentityDigest, FileOccurrenceId, GenerationPlannerIdV1,
    GenerationSealV1, GenerationTestAttributionV1, GrammarRevision, GraphStats,
    LanguageCapabilitySetV1, LanguageDescriptorRevision, LanguageDescriptorV1, LanguageId,
    LanguageRegistryRevision, MAX_CHUNK_TEXT_BYTES, MAX_EPHEMERAL_QUERY_VIEW_BYTES, Node, NodeKind,
    OmittedCodeSourceV1, PROJECTION_PUBLICATION_SEPARATOR, PolicyRevisionId,
    ProjectionBatchReceiptV1, ProjectionBatchRequestV1, ProjectionKeyV1, ProjectionKindV1,
    ProjectionOperationV1, ProjectionOutcomeV1, ProjectionReplayReasonV1,
    ProviderEvaluationStateV1, QueryNormalizationRevision, RelationEdgeKindV1,
    RepositoryDirtyStateV1, SanitizedCodeFileV1, SanitizedCodeSnapshotV1, SanitizerRevision,
    SensitivityDecision, SensitivityLevelV1, SnapshotFileDispositionV1, SourceSpan,
    SymbolIdentityDigest, SymbolOccurrenceId, TestAttributionEvidenceClassV1,
    UnmodeledImportShapeV1, UnresolvedRef, ValidatedCodeFileV1, Visibility,
    classify_technical_token, code_reused_partition_arc_share_digest, code_reused_partition_digest,
    code_source_parent_delta_digest, generate_node_id, generate_node_id_at, is_cli_flag_token,
    is_commit_hash, is_commit_identifier_token, is_compiler_error_code_token,
    is_configuration_key_token, is_identifier_token, is_path_shape, is_path_token,
    is_qualified_name_token, is_runtime_error_code_token, is_technical_token_char,
    is_tool_name_token, path_matches_scope, projection_batch_publication_digest,
    projection_publication_digest_for_receipts, repository_path_matches_scope, split_subtokens,
    technical_tokens, validate_code_logical_path,
};
pub use configuration::{
    CodeIndexWorkerLimitingReasonV1, CodeIndexWorkerSelectionV1, CodeIndexWorkerStatusV1,
    UserProfileId,
};
pub use observation::{
    CANONICAL_OBSERVATION_ENVELOPE_VERSION_V1, CanonicalBoundaryKindV1,
    CanonicalClaudeSanitizationReceiptMaterialV1, CanonicalGitEvidenceKindV1,
    CanonicalMessageRoleV1, CanonicalObservationEnvelopeV1, CanonicalObservationEvidenceV1,
    CanonicalObservationFactV1, CanonicalObservationIdV1, CanonicalObservationRelationsV1,
    CanonicalReasoningVisibilityV1, CanonicalUnknownStateV1, CanonicalWorkflowEvidenceKindV1,
    CanonicalWorkflowSemanticKindV1, ClineTranscriptStream, DurableObservationV1,
    MAX_CANONICAL_OBSERVATION_FACTS_V1, MAX_OBSERVATION_RECORD_BYTES,
    MAX_OBSERVATION_STRUCTURE_DEPTH, MAX_OBSERVATION_STRUCTURE_VALUES,
    ObservationCollisionOutcomeV1, ObservationContractError, ObservationIdentityMaterialV1,
    ObservationOrderingDomainV1, ObservationPositionalOccurrenceV1, ObservationScopeV1,
    ObservationSourceCursorV1, ObservationSourceGenerationV1, ObservationSourceIdentityV1,
    ObservationSourceRangeV1, PayloadDigestV1, PayloadReferenceV1,
    ProviderUsageContractDimensionV1, ProviderUsageCounterSemanticsV1, ProviderUsageCountersV1,
    ProviderUsageCursorV1, ProviderUsageModelV1, ProviderUsageObservationV1, ProviderUsageReadV1,
    ProviderUsageScopeV1, SanitizationReceiptV1, SanitizerDispositionV1, SensitivityV1,
    classify_observation_collision, cline_task_native_observation_id, codex_rollout_siblings,
    is_codex_rollout_source, is_replayed_occurrence, tool_result_output_cut_state,
    tool_result_visible_text,
};
pub use research::{
    AccessPolicyDigest, AuthorityEpoch, BrainId, BrainNodeId, CommitId, ComponentVersion,
    DataVersionDigest, DomainError, EntityId, LocatorDigest, LogSafeText, ManifestDigest,
    ManifestDigestHasher, NonEmptyUniqueVec, ObservationId, PrivacyDomainId, ProjectId, ProviderId,
    RefId, RegistryManifestDigest, RepositoryId, RetentionClass, RetrievalAnchorId,
    SanitizationProofV1, SanitizationReceiptId, SanitizationReceiptRefV1,
    SanitizationReceiptResolverV1, SanitizedTextRefV1, SanitizedTextV1, SessionId, ShardId,
    ThreadId, TreeId, UtcMicros, WorktreeId, canonical_json_bytes, canonical_json_bytes_and_sha256,
    canonical_json_value, canonical_sha256, decode_with_canonical_digest,
};
pub use text::{
    blank_json_comments, collapse_whitespace, fold_control_characters, forward_slash_path,
    forward_slash_text, utf8_prefix_at_or_before,
};
