//! Pure, versioned domain contracts.
//!
//! This crate contains values, validation and the process telemetry shared by
//! every native crate. Apart from telemetry's stderr log it performs no I/O,
//! persistence, query execution, policy evaluation, host integration, or async work.

pub mod canonical_text;
pub mod code_intelligence;
pub mod configuration;
pub mod research;
pub mod telemetry;
pub mod test_fixtures;
pub mod text;

pub use canonical_text::{encode_lowercase_hex, sha256_hex_suffix};
pub use code_intelligence::{
    CanonicalRelationEdgeV1, ChunkerRevision, CodeGenerationId, CodeSnapshotFileV1, CodeSnapshotV1,
    CodeSourceOmissionReasonV1, ContentDigest, ELIDED_CALL_TEXT, Edge, EdgeAuthorityV1, EdgeKind,
    ExpandoBehaviorV1, ExtractionResult, ExtractorRevision, FileIdentityDigest, FileOccurrenceId,
    GrammarRevision, LanguageCapabilitySetV1, LanguageDescriptorRevision, LanguageDescriptorV1,
    LanguageId, LanguageRegistryRevision, MAX_CALL_NAME_BYTES, Node, NodeKind, OmittedCodeSourceV1,
    RelationEdgeKindV1, SnapshotFileDispositionV1, SourceSpan, SymbolIdentityDigest,
    SymbolOccurrenceId, UnmodeledImportShapeV1, UnresolvedRef, Visibility, bounded_call_name,
    generate_node_id, generate_node_id_at, validate_code_logical_path,
};
pub use configuration::{
    CodeIndexWorkerLimitingReasonV1, CodeIndexWorkerSelectionV1, CodeIndexWorkerStatusV1,
};
pub use research::{
    CommitId, DomainError, ManifestDigest, ProjectId, RefId, RepositoryId, UtcMicros, WorktreeId,
    canonical_json_bytes, canonical_sha256,
};
pub use text::{NativeScanErrorV1, blank_json_comments};
