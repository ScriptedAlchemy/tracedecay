//! Pure, versioned domain contracts.
//!
//! The typed IDs and records that the native crates still share, and the host
//! of Blood's process telemetry. Blood owns every rule and digest behind them.

mod canonical_text;
pub mod code_intelligence;
pub mod telemetry;
pub mod test_fixtures;

pub use canonical_text::{DomainError, validate_code_logical_path};
pub use code_intelligence::{
    CanonicalRelationEdgeV1, ChunkerRevision, CodeGenerationId, CodeSnapshotFileV1, CodeSnapshotV1,
    CommitId, ContentDigest, Edge, EdgeAuthorityV1, EdgeKind, ExtractionResult, ExtractorRevision,
    FileOccurrenceId, GrammarRevision, LanguageDescriptorV1, LanguageId, LanguageRegistryRevision,
    ManifestDigest, Node, NodeKind, ProjectId, RelationEdgeKindV1, RepositoryId,
    SnapshotFileDispositionV1, SourceSpan, SymbolIdentityDigest, SymbolOccurrenceId,
    UnmodeledImportShapeV1, UnresolvedRef, Visibility, WorktreeId, generate_node_id,
};
