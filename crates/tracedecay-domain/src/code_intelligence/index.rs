//! Snapshot and relation contracts shared across the workspace.
//!
//! These are storage-neutral logical records. Generations, extraction and
//! symbol records belong to `tracedecay-code-index`.

use super::identity::{
    CommitId, ContentDigest, FileOccurrenceId, LanguageId, RepositoryId, SourceSpan,
    SymbolOccurrenceId, WorktreeId,
};
use super::language::EdgeAuthorityV1;

/// One repository snapshot, the only legal intake. Carries repository, worktree,
/// source revision and content identity.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeSnapshotV1 {
    pub repository: RepositoryId,
    pub worktree: Option<WorktreeId>,
    pub source_revision: Option<CommitId>,
    pub content_identity: ContentDigest,
    /// Microseconds since 1970.
    pub captured_at: u64,
    pub files: Vec<CodeSnapshotFileV1>,
}

/// One file inside a snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeSnapshotFileV1 {
    pub file_occurrence_id: FileOccurrenceId,
    pub logical_path: String,
    pub language: Option<LanguageId>,
    pub content_digest: ContentDigest,
    pub disposition: SnapshotFileDispositionV1,
}

/// Whether a listed file is indexed. No parser reads an unsupported one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SnapshotFileDispositionV1 {
    Present,
    UnsupportedLanguage,
}

/// One recorded relationship edge with its authority class. Every graph path
/// preserves its weakest edge authority; unresolved dispatch cannot become
/// semantic fact.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanonicalRelationEdgeV1 {
    pub from_occurrence: SymbolOccurrenceId,
    pub to_occurrence: SymbolOccurrenceId,
    pub kind: RelationEdgeKindV1,
    pub authority: EdgeAuthorityV1,
    pub evidence_span: SourceSpan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum RelationEdgeKindV1 {
    Calls,
    Uses,
    TypeOf,
    Contains,
    Implements,
    Extends,
    Annotates,
    Returns,
    Receives,
}

impl RelationEdgeKindV1 {
    /// How answers spell the kind.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Calls => "calls",
            Self::Uses => "uses",
            Self::TypeOf => "type_of",
            Self::Contains => "contains",
            Self::Implements => "implements",
            Self::Extends => "extends",
            Self::Annotates => "annotates",
            Self::Returns => "returns",
            Self::Receives => "receives",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relation_edge_kinds_have_literal_wire_spellings() {
        for (kind, wire) in [
            (RelationEdgeKindV1::Calls, "calls"),
            (RelationEdgeKindV1::Uses, "uses"),
            (RelationEdgeKindV1::TypeOf, "type_of"),
            (RelationEdgeKindV1::Contains, "contains"),
            (RelationEdgeKindV1::Implements, "implements"),
            (RelationEdgeKindV1::Extends, "extends"),
            (RelationEdgeKindV1::Annotates, "annotates"),
            (RelationEdgeKindV1::Returns, "returns"),
            (RelationEdgeKindV1::Receives, "receives"),
        ] {
            assert_eq!(kind.as_str(), wire);
        }
    }
}
