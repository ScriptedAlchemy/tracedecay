//! Snapshot and relation contracts shared across the workspace.
//!
//! These are storage-neutral logical records. Generations, extraction and
//! symbol records belong to `tracedecay-code-index`.

use std::collections::BTreeSet;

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

impl CodeSnapshotV1 {
    pub fn validate(&self) -> Result<(), DomainError> {
        self.repository.validate()?;
        if let Some(worktree) = &self.worktree {
            worktree.validate()?;
        }
        if let Some(reference) = &self.reference {
            reference.validate()?;
        }
        if let Some(source_revision) = &self.source_revision {
            source_revision.validate()?;
        }
        self.content_identity.validate()?;

        let mut occurrence_ids = BTreeSet::new();
        let mut logical_paths = BTreeSet::new();
        for file in &self.files {
            file.validate()?;
            if !occurrence_ids.insert(&file.file_occurrence_id) {
                return Err(DomainError::DuplicateId {
                    field: "snapshot file occurrence",
                });
            }
            if !logical_paths.insert(&file.logical_path) {
                return Err(DomainError::DuplicateId {
                    field: "snapshot logical path",
                });
            }
        }
        if self.files.windows(2).any(|files| {
            (&files[0].logical_path, &files[0].file_occurrence_id)
                >= (&files[1].logical_path, &files[1].file_occurrence_id)
        }) {
            return Err(DomainError::NonCanonical {
                field: "snapshot file order",
            });
        }
        if self
            .omitted_sources
            .windows(2)
            .any(|sources| sources[0].git_path >= sources[1].git_path)
        {
            return Err(DomainError::NonCanonical {
                field: "snapshot omitted source order",
            });
        }
        for source in &self.omitted_sources {
            let logical_path = std::str::from_utf8(&source.git_path).ok();
            let representable =
                logical_path.is_some_and(|path| validate_code_logical_path(path).is_ok());
            let consistent = match &source.reason {
                CodeSourceOmissionReasonV1::UnrepresentablePath => !representable,
            };
            if !consistent {
                return Err(DomainError::NonCanonical {
                    field: "snapshot omitted source reason",
                });
            }
        }
        Ok(())
    }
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

impl CodeSnapshotFileV1 {
    pub fn validate(&self) -> Result<(), DomainError> {
        self.file_occurrence_id.validate()?;
        self.content_digest.validate()?;
        if let Some(language) = &self.language {
            language.validate()?;
        }
        validate_code_logical_path(&self.logical_path)?;
        if self.disposition == SnapshotFileDispositionV1::Present && self.language.is_none() {
            return Err(DomainError::UnknownReference {
                field: "present snapshot file language",
            });
        }
        Ok(())
    }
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

    use crate::test_fixtures::id;

    use crate::test_fixtures::repeated_sha256_text as digest;

    fn snapshot() -> CodeSnapshotV1 {
        CodeSnapshotV1 {
            repository: id("repository.fixture"),
            worktree: Some(id("worktree.fixture")),
            reference: Some(id("ref.main")),
            source_revision: Some(id("commit.abc123")),
            content_identity: id(&digest('a')),
            captured_at: UtcMicros(10),
            files: vec![
                CodeSnapshotFileV1 {
                    file_occurrence_id: id("file.a"),
                    logical_path: "src/a.rs".to_owned(),
                    language: Some(id("rust")),
                    content_digest: id(&digest('b')),
                    disposition: SnapshotFileDispositionV1::Present,
                },
                CodeSnapshotFileV1 {
                    file_occurrence_id: id("file.b"),
                    logical_path: "src/b.rs".to_owned(),
                    language: Some(id("rust")),
                    content_digest: id(&digest('c')),
                    disposition: SnapshotFileDispositionV1::Present,
                },
            ],
            omitted_sources: Vec::new(),
        }
    }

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
    fn snapshot_requires_canonical_files_and_paths() {
        snapshot().validate().expect("canonical snapshot");

        let mut reordered_files = snapshot();
        reordered_files.files.reverse();
        assert_eq!(
            reordered_files.validate().unwrap_err().to_string(),
            "snapshot file order is not canonical"
        );

        let mut noncanonical_path = snapshot();
        noncanonical_path.files[0].logical_path = "./src/a.rs".to_owned();
        assert_eq!(
            noncanonical_path.validate().unwrap_err().to_string(),
            "snapshot logical path is not canonical"
        );
    }

    fn snapshot_with_omitted_sources() -> CodeSnapshotV1 {
        let mut snapshot = snapshot();
        snapshot.omitted_sources = vec![
            OmittedCodeSourceV1 {
                git_path: b"src/odd\\name.rs".to_vec(),
                reason: CodeSourceOmissionReasonV1::UnrepresentablePath,
            },
            OmittedCodeSourceV1 {
                git_path: b"src/\xff.rs".to_vec(),
                reason: CodeSourceOmissionReasonV1::UnrepresentablePath,
            },
        ];
        snapshot
    }

    #[test]
    fn omitted_sources_must_be_ordered_and_carry_a_reason_their_path_supports() {
        snapshot_with_omitted_sources()
            .validate()
            .expect("canonical omitted sources");

        let mut duplicate = snapshot_with_omitted_sources();
        duplicate
            .omitted_sources
            .push(duplicate.omitted_sources[1].clone());
        assert_eq!(
            duplicate.validate().unwrap_err().to_string(),
            "snapshot omitted source order is not canonical"
        );

        let mut representable = snapshot_with_omitted_sources();
        representable.omitted_sources[0].git_path = b"src/odd_name.rs".to_vec();
        assert_eq!(
            representable.validate().unwrap_err().to_string(),
            "snapshot omitted source reason is not canonical",
            "a path a row could name is not unrepresentable"
        );
    }
}
