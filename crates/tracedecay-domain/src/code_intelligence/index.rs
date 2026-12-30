//! Snapshot and relation contracts shared across the workspace.
//!
//! These are storage-neutral logical records. Generations, extraction and
//! symbol records belong to `tracedecay-code-index`.

use serde::{Deserialize, Serialize};

use crate::research::DomainError;
use crate::research::id::{CommitId, RefId, RepositoryId, WorktreeId};
use crate::research::time::UtcMicros;

use super::identity::{
    ContentDigest, FileOccurrenceId, LanguageId, SourceSpan, SymbolOccurrenceId,
};
use super::language::EdgeAuthorityV1;

/// One repository snapshot, the only legal intake. Carries repository, checkout,
/// worktree, ref, source revision, and content identity.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeSnapshotV1 {
    pub repository: RepositoryId,
    pub worktree: Option<WorktreeId>,
    pub reference: Option<RefId>,
    pub source_revision: Option<CommitId>,
    pub content_identity: ContentDigest,
    pub captured_at: UtcMicros,
    pub files: Vec<CodeSnapshotFileV1>,
    /// Sources the capture saw but does not index, ordered by Git path.
    pub omitted_sources: Vec<OmittedCodeSourceV1>,
}

/// One source a snapshot captured but does not index. The raw Git path
/// bytes are kept because an unrepresentable path has no logical path.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct OmittedCodeSourceV1 {
    pub git_path: Vec<u8>,
    pub reason: CodeSourceOmissionReasonV1,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum CodeSourceOmissionReasonV1 {
    /// Not UTF-8, or fails [`validate_code_logical_path`]: no snapshot row
    /// can name it.
    UnrepresentablePath,
}

/// One file inside a snapshot.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeSnapshotFileV1 {
    pub file_occurrence_id: FileOccurrenceId,
    pub logical_path: String,
    pub language: Option<LanguageId>,
    pub content_digest: ContentDigest,
    pub disposition: SnapshotFileDispositionV1,
}

/// Validate the canonical repository-relative logical-path grammar shared by
/// snapshot files and production admission evidence.
pub fn validate_code_logical_path(logical_path: &str) -> Result<(), DomainError> {
    if logical_path.is_empty() {
        return Err(DomainError::Empty {
            field: "snapshot logical path",
        });
    }
    if logical_path.trim() != logical_path
        || logical_path.starts_with('/')
        || logical_path.contains('\\')
        || logical_path.chars().any(char::is_control)
        || logical_path
            .split('/')
            .any(|segment| segment.is_empty() || matches!(segment, "." | ".."))
    {
        return Err(DomainError::NonCanonical {
            field: "snapshot logical path",
        });
    }
    Ok(())
}

/// Explicit handling of deletions, renames, ignored, binary, generated, and
/// unsupported-language files.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotFileDispositionV1 {
    Present,
    Deleted,
    Renamed,
    Ignored,
    Binary,
    Generated,
    UnsupportedLanguage,
}

/// One recorded relationship edge with its authority class. Every graph path
/// preserves its weakest edge authority; unresolved dispatch cannot become
/// semantic fact.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CanonicalRelationEdgeV1 {
    pub from_occurrence: SymbolOccurrenceId,
    pub to_occurrence: SymbolOccurrenceId,
    pub kind: RelationEdgeKindV1,
    pub authority: EdgeAuthorityV1,
    pub evidence_span: SourceSpan,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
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
    /// The `snake_case` serde spelling as a borrowed string, for read models
    /// that carry the kind as text without allocating through `serde_json`.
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
            assert_eq!(
                serde_json::to_value(kind).expect("serialize"),
                serde_json::json!(wire)
            );
            assert_eq!(
                serde_json::from_value::<RelationEdgeKindV1>(serde_json::json!(wire))
                    .expect("deserialize"),
                kind
            );
            assert_eq!(kind.as_str(), wire);
        }
    }

    #[test]
    fn a_logical_path_is_canonical_and_repository_relative() {
        validate_code_logical_path("src/a.rs").expect("canonical path");
        for path in ["./src/a.rs", "/absolute/main.rs"] {
            assert_eq!(
                validate_code_logical_path(path).unwrap_err().to_string(),
                "snapshot logical path is not canonical"
            );
        }
    }
}
