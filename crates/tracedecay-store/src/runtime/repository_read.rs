//! Closed, repository-specific read operations and results admitted by the
//! runtime read port.
//!
//! These enums mirror [`RepositoryWritePayloadV1`](crate::RepositoryWritePayloadV1):
//! store-owned, driver-neutral, and typed over validated store/domain DTOs.
//! There is intentionally no query string, untyped JSON value, byte blob, or
//! generic command variant. Adding a repository read therefore requires adding
//! a typed store projection first.
//!
//! The concrete SQLite executors that answer these operations live in the
//! concrete runtime crate; this module owns only the contract.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use tracedecay_domain::{
    CanonicalObservationIdV1, CodeGenerationId, ConfigurationRevisionId, DurableObservationV1,
    FactLineageEventV1, FactOwnerV1, FileOccurrenceId, GenerationDiagnosticV1, NativeAlias,
    ObservationScopeV1, ObservationSourceCursorV1, ObservationSourceIdentityV1,
    ProjectionGenerationId, RepositoryId, RetrievalAnchorId, RetrievalAnchorRecord,
    SourceBindingIdentityV1, SourceBindingOwnerV1, SourceNativeObjectIdV1, UtcMicros,
};

use crate::{
    ConfigurationRevisionRecordV1, FactCurrentQuery, FactLineageQuery,
    RepositoryProvenanceAttachmentV1, RetrievalAnchorDerivativeV1,
    RetrievalAnchorDispositionRecordV1, RetrievalAnchorTombstoneV1, SourceAcquisitionQueueStateV1,
    SourceCommitReceiptSummaryV1, SourcePendingProjectionV1, SourceStoreStateV1,
    StorageRuntimeContractErrorV1, StoreRuntimeBindingV1, StoreShardIdV1, StoreShardScopeV1,
    StoredFactV1,
};

/// One repository read operation dispatched across the owned read families.
///
/// This enum mirrors the closed family shape of
/// [`RepositoryWritePayloadV1`](crate::RepositoryWritePayloadV1), while only
/// the repository attachment's owned projections are admitted here.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RepositoryReadOperationV1 {
    Profile(ProfileReadOperationV1),
    Project(ProjectReadOperationV1),
    ExternalSource(ExternalSourceReadOperationV1),
}

impl RepositoryReadOperationV1 {
    pub(crate) fn validate_for_binding(
        &self,
        binding: &StoreRuntimeBindingV1,
    ) -> Result<(), StorageRuntimeContractErrorV1> {
        let valid = match self {
            Self::Profile(_) => matches!(&binding.shard_id.scope, StoreShardScopeV1::Profile),
            Self::Project(ProjectReadOperationV1::Fact(operation)) => {
                fact_owner_matches_shard(fact_read_owner(operation), &binding.shard_id)
            }
            Self::Project(ProjectReadOperationV1::Observation(operation)) => {
                observation_read_matches_shard(operation, &binding.shard_id)
            }
            Self::Project(ProjectReadOperationV1::Diagnostics(_)) => {
                matches!(&binding.shard_id.scope, StoreShardScopeV1::Project { .. })
            }
            Self::ExternalSource(operation) => {
                external_source_read_matches_shard(operation, &binding.shard_id)
            }
            Self::Project(ProjectReadOperationV1::RetrievalAnchor(operation)) => {
                retrieval_owner_matches_shard(retrieval_read_owner(operation), &binding.shard_id)
            }
        };
        if valid {
            Ok(())
        } else {
            Err(StorageRuntimeContractErrorV1::OperationScopeMismatch {
                operation: "repository read",
                shard_family: shard_family(&binding.shard_id.scope),
            })
        }
    }
}

fn fact_read_owner(operation: &FactReadOperationV1) -> &tracedecay_domain::FactOwnerV1 {
    match operation {
        FactReadOperationV1::Current(query) => query.owner(),
        FactReadOperationV1::Lineage(query) => query.owner(),
    }
}

fn fact_owner_matches_shard(
    owner: &tracedecay_domain::FactOwnerV1,
    shard: &StoreShardIdV1,
) -> bool {
    match owner {
        tracedecay_domain::FactOwnerV1::Project { project_id } => matches!(
            &shard.scope,
            StoreShardScopeV1::Project {
                project_id: shard_project,
            } if shard_project == project_id
        ),
        tracedecay_domain::FactOwnerV1::Profile => {
            matches!(&shard.scope, StoreShardScopeV1::ProfileMemory)
        }
    }
}

fn observation_read_matches_shard(
    operation: &ObservationReadOperationV1,
    shard: &StoreShardIdV1,
) -> bool {
    match operation {
        ObservationReadOperationV1::SourceCursor { scope, .. }
        | ObservationReadOperationV1::CommittedSourceCursors { scope, .. }
        | ObservationReadOperationV1::RetrievalAnchorByAlias { scope, .. } => {
            match (scope, &shard.scope) {
                (ObservationScopeV1::Profile, StoreShardScopeV1::ProfileSessions) => true,
                (
                    ObservationScopeV1::Project { project_id },
                    StoreShardScopeV1::ProjectSessions {
                        project_id: shard_project,
                    },
                ) => project_id == shard_project,
                _ => false,
            }
        }
        ObservationReadOperationV1::Observation { .. }
        | ObservationReadOperationV1::Replay { .. }
        | ObservationReadOperationV1::NextQueuedProjection { .. }
        | ObservationReadOperationV1::ProjectionCheckpoint
        | ObservationReadOperationV1::ProjectionRebuildProgress => matches!(
            &shard.scope,
            StoreShardScopeV1::ProfileSessions | StoreShardScopeV1::ProjectSessions { .. }
        ),
    }
}

fn external_source_read_matches_shard(
    operation: &ExternalSourceReadOperationV1,
    shard: &StoreShardIdV1,
) -> bool {
    let binding = match operation {
        ExternalSourceReadOperationV1::State { binding, .. }
        | ExternalSourceReadOperationV1::CommitReceipt { binding, .. }
        | ExternalSourceReadOperationV1::AcquisitionState { binding } => binding,
        ExternalSourceReadOperationV1::NextPendingProjection {
            binding: Some(binding),
        } => binding,
        ExternalSourceReadOperationV1::NextPendingProjection { binding: None }
        | ExternalSourceReadOperationV1::NextReadyAcquisition { .. }
        | ExternalSourceReadOperationV1::AcquisitionPendingCount => return true,
    };
    binding.validate().is_ok()
        && match (&binding.owner, &shard.scope) {
            (
                SourceBindingOwnerV1::Project(project_id),
                StoreShardScopeV1::Project {
                    project_id: shard_project,
                }
                | StoreShardScopeV1::ProjectSessions {
                    project_id: shard_project,
                },
            ) => project_id == shard_project,
            (
                SourceBindingOwnerV1::Profile(profile_id),
                StoreShardScopeV1::Profile | StoreShardScopeV1::ProfileSessions,
            ) => profile_id == &shard.profile_id,
            _ => false,
        }
}

fn retrieval_read_owner(operation: &RetrievalAnchorReadOperationV1) -> &FactOwnerV1 {
    match operation {
        RetrievalAnchorReadOperationV1::AnchorById { owner, .. }
        | RetrievalAnchorReadOperationV1::CurrentDisposition { owner, .. }
        | RetrievalAnchorReadOperationV1::Derivatives { owner, .. }
        | RetrievalAnchorReadOperationV1::Tombstone { owner, .. } => owner,
    }
}

fn retrieval_owner_matches_shard(owner: &FactOwnerV1, shard: &StoreShardIdV1) -> bool {
    match owner {
        FactOwnerV1::Project { project_id } => {
            matches!(
                &shard.scope,
                StoreShardScopeV1::Project {
                    project_id: shard_project,
                } | StoreShardScopeV1::ProjectSessions {
                    project_id: shard_project,
                } if shard_project == project_id
            )
        }
        FactOwnerV1::Profile => matches!(&shard.scope, StoreShardScopeV1::ProfileSessions),
    }
}

fn shard_family(scope: &StoreShardScopeV1) -> &'static str {
    match scope {
        StoreShardScopeV1::Profile => "profile",
        StoreShardScopeV1::ProfileMemory => "profile_memory",
        StoreShardScopeV1::ProfileSessions => "profile_sessions",
        StoreShardScopeV1::RemoteNode { .. } => "remote_node",
        StoreShardScopeV1::Project { .. } => "project",
        StoreShardScopeV1::ProjectSessions { .. } => "project_sessions",
        StoreShardScopeV1::Code { .. } => "code",
    }
}

/// One repository read result, mirroring [`RepositoryReadOperationV1`].
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RepositoryReadResultV1 {
    Profile(ProfileReadResultV1),
    Project(Box<ProjectReadResultV1>),
    ExternalSource(ExternalSourceReadResultV1),
}

/// Profile-family (configuration) read operations.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProfileReadOperationV1 {
    CurrentConfiguration,
    ConfigurationRevision(ConfigurationRevisionId),
}

/// Profile-family (configuration) read results.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProfileReadResultV1 {
    ConfigurationRevision(Option<Box<ConfigurationRevisionRecordV1>>),
}

/// Project-family read operations across facts, observations, and diagnostics.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProjectReadOperationV1 {
    Fact(FactReadOperationV1),
    Observation(ObservationReadOperationV1),
    Diagnostics(DiagnosticReadOperationV1),
    RetrievalAnchor(RetrievalAnchorReadOperationV1),
}

/// Project-family read results across facts, observations, and diagnostics.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
// Boxing the large variant is wire-transparent but would change this public
// store-protocol API and ripple through construction/match sites.
#[allow(clippy::large_enum_variant)]
pub enum ProjectReadResultV1 {
    Fact(FactReadResultV1),
    Observation(ObservationReadResultV1),
    Diagnostics(DiagnosticReadResultV1),
    RetrievalAnchor(RetrievalAnchorReadResultV1),
}

/// Exact owner-bound external source state. The binding identity contains no
/// raw provider locator or mutable path.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExternalSourceReadOperationV1 {
    /// The binding's state holding only `objects`; see
    /// [`crate::SourceObjectCoverageV1`].
    State {
        binding: SourceBindingIdentityV1,
        objects: BTreeSet<SourceNativeObjectIdV1>,
    },
    CommitReceipt {
        binding: SourceBindingIdentityV1,
        idempotency_key: tracedecay_domain::ManifestDigest,
    },
    NextPendingProjection {
        binding: Option<SourceBindingIdentityV1>,
    },
    AcquisitionState {
        binding: SourceBindingIdentityV1,
    },
    NextReadyAcquisition {
        now: UtcMicros,
    },
    AcquisitionPendingCount,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExternalSourceReadResultV1 {
    State(Option<Box<SourceStoreStateV1>>),
    CommitReceipt(Option<Box<SourceCommitReceiptSummaryV1>>),
    PendingProjection(Option<Box<SourcePendingProjectionV1>>),
    AcquisitionState(Option<Box<SourceAcquisitionQueueStateV1>>),
    AcquisitionPendingCount(u64),
}

/// Retrieval-anchor authority reads. Application authorization must run before
/// any result is disclosed to a caller.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RetrievalAnchorReadOperationV1 {
    AnchorById {
        anchor_id: RetrievalAnchorId,
        owner: FactOwnerV1,
    },
    CurrentDisposition {
        anchor_id: RetrievalAnchorId,
        owner: FactOwnerV1,
    },
    Derivatives {
        anchor_id: RetrievalAnchorId,
        owner: FactOwnerV1,
    },
    Tombstone {
        anchor_id: RetrievalAnchorId,
        owner: FactOwnerV1,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
// Boxing the large variant is wire-transparent but would change this public
// store-protocol API and ripple through construction/match sites.
#[allow(clippy::large_enum_variant)]
pub enum RetrievalAnchorReadResultV1 {
    Anchor(Option<RetrievalAnchorRecord>),
    CurrentDisposition(Option<RetrievalAnchorDispositionRecordV1>),
    Derivatives(Vec<RetrievalAnchorDerivativeV1>),
    Tombstone(Option<RetrievalAnchorTombstoneV1>),
}

/// Fact-family read operations.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FactReadOperationV1 {
    Current(FactCurrentQuery),
    Lineage(FactLineageQuery),
}

/// Fact-family read results.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FactReadResultV1 {
    Current(Box<Option<StoredFactV1>>),
    Lineage(Vec<FactLineageEventV1>),
}

/// Observation-family read operations.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ObservationReadOperationV1 {
    SourceCursor {
        source: ObservationSourceIdentityV1,
        scope: ObservationScopeV1,
    },
    /// Every cursor this source's observations committed, across generations.
    CommittedSourceCursors {
        source: ObservationSourceIdentityV1,
        scope: ObservationScopeV1,
    },
    Observation {
        observation_id: CanonicalObservationIdV1,
    },
    RetrievalAnchorByAlias {
        scope: ObservationScopeV1,
        alias: NativeAlias,
    },
    Replay {
        after_sequence: u64,
        limit: u16,
    },
    NextQueuedProjection {
        now_micros: i64,
    },
    ProjectionCheckpoint,
    ProjectionRebuildProgress,
}

/// One stored observation row projected with its commit sequence and cursor.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoredObservationRowV1 {
    pub sequence: u64,
    pub observation: DurableObservationV1,
    pub committed_cursor: ObservationSourceCursorV1,
    pub retrieval_anchor: RetrievalAnchorRecord,
    pub projection_generation: ProjectionGenerationId,
    pub repository_provenance: RepositoryProvenanceAttachmentV1,
    pub projection_queued: bool,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProjectionRebuildStateV1 {
    Aliasing,
    Building,
    Ready,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ProjectionRebuildProgressV1 {
    pub generation: ProjectionGenerationId,
    pub frontier_sequence: u64,
    pub aliases_staged_through: u64,
    pub staged_through: u64,
    pub projected_rows: u64,
    pub skipped_observations: u64,
    pub state: ProjectionRebuildStateV1,
}

/// Observation-family read results.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ObservationReadResultV1 {
    SourceCursor(Option<ObservationSourceCursorV1>),
    CommittedSourceCursors(Vec<ObservationSourceCursorV1>),
    Observation(Box<Option<StoredObservationRowV1>>),
    RetrievalAnchorByAlias(Option<RetrievalAnchorId>),
    Replay(Vec<StoredObservationRowV1>),
    NextQueuedProjection(Option<CanonicalObservationIdV1>),
    ProjectionCheckpoint(u64),
    ProjectionRebuildProgress(Option<ProjectionRebuildProgressV1>),
}

/// Diagnostic-family read operations.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticReadOperationV1 {
    CurrentGeneration,
    Generation(CodeGenerationId),
    Publication {
        generation_id: CodeGenerationId,
        publication_revision: u64,
    },
    CurrentForFile {
        generation_id: CodeGenerationId,
        file_occurrence_id: FileOccurrenceId,
    },
    ByAnchor(RetrievalAnchorId),
}

/// Diagnostic-family read results.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticReadResultV1 {
    CurrentGeneration(Option<CodeGenerationId>),
    Records(Vec<GenerationDiagnosticV1>),
    Record(Box<Option<GenerationDiagnosticV1>>),
}

#[cfg(test)]
mod tests {
    use tracedecay_domain::{
        BrainId, FactOwnerV1, ProjectId, RetrievalAnchorId, SessionId, UserProfileId,
    };

    use super::*;
    use crate::{StoreAuthorityEpochV1, StoreIncarnationV1};

    fn binding(profile: &str, scope: StoreShardScopeV1) -> StoreRuntimeBindingV1 {
        StoreRuntimeBindingV1::new(
            StoreShardIdV1::new(
                BrainId::new("brain.fixture").unwrap(),
                UserProfileId::new(profile).unwrap(),
                scope,
            ),
            StoreIncarnationV1::new(1).unwrap(),
            StoreAuthorityEpochV1::new(1).unwrap(),
        )
    }

    fn project(value: &str) -> ProjectId {
        ProjectId::new(value).unwrap()
    }

    #[test]
    fn repository_reads_require_exact_family_profile_and_project_binding() {
        let project_a = project("project.a");
        let project_b = project("project.b");
        let project_sessions_a = binding(
            "profile.a",
            StoreShardScopeV1::ProjectSessions {
                project_id: project_a.clone(),
            },
        );
        let project_sessions_b = binding(
            "profile.a",
            StoreShardScopeV1::ProjectSessions {
                project_id: project_b.clone(),
            },
        );
        let project_a_binding = binding(
            "profile.a",
            StoreShardScopeV1::Project {
                project_id: project_a.clone(),
            },
        );
        let profile_sessions_a = binding("profile.a", StoreShardScopeV1::ProfileSessions);
        let profile_memory_a = binding("profile.a", StoreShardScopeV1::ProfileMemory);

        let source_cursor = RepositoryReadOperationV1::Project(
            ProjectReadOperationV1::Observation(ObservationReadOperationV1::SourceCursor {
                source: ObservationSourceIdentityV1::new(
                    SessionId::new("session.fixture").unwrap(),
                )
                .unwrap(),
                scope: ObservationScopeV1::Project {
                    project_id: project_a.clone(),
                },
            }),
        );
        assert!(
            source_cursor
                .validate_for_binding(&project_sessions_a)
                .is_ok()
        );
        assert!(
            source_cursor
                .validate_for_binding(&project_sessions_b)
                .is_err()
        );
        assert!(
            source_cursor
                .validate_for_binding(&project_a_binding)
                .is_err()
        );

        let retrieval = RepositoryReadOperationV1::Project(
            ProjectReadOperationV1::RetrievalAnchor(RetrievalAnchorReadOperationV1::AnchorById {
                anchor_id: RetrievalAnchorId::new("retrieval.fixture").unwrap(),
                owner: FactOwnerV1::Project {
                    project_id: project_a.clone(),
                },
            }),
        );
        assert!(retrieval.validate_for_binding(&project_a_binding).is_ok());
        assert!(retrieval.validate_for_binding(&project_sessions_a).is_ok());
        assert!(retrieval.validate_for_binding(&project_sessions_b).is_err());

        assert!(fact_owner_matches_shard(
            &FactOwnerV1::Project {
                project_id: project_a,
            },
            &project_a_binding.shard_id,
        ));
        assert!(!fact_owner_matches_shard(
            &FactOwnerV1::Project {
                project_id: project_b,
            },
            &project_a_binding.shard_id,
        ));
        assert!(!fact_owner_matches_shard(
            &FactOwnerV1::Profile,
            &profile_sessions_a.shard_id,
        ));
        assert!(fact_owner_matches_shard(
            &FactOwnerV1::Profile,
            &profile_memory_a.shard_id,
        ));
    }
}
