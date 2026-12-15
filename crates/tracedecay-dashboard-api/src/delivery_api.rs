//! Reusable read projections for Delivery and Loom.
//!
//! `GET /api/delivery/overview` combines bounded Git reads with the
//! daemon-owned Delivery authority. Provider sources retain independent typed
//! states, and head-bound evidence is stale-wrapped without discarding rows.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;

use axum::Json;
use axum::extract::State;
use futures_util::stream::{self, StreamExt};
use schemars::JsonSchema;
use serde::Serialize;
use tracedecay_application::advisory::{GitHubReleaseV1, ProjectGitHubReleasePageV1};
use tracedecay_application::delivery::{
    MAX_PROJECT_DELIVERY_CI_CHECKS_V1, MAX_PROJECT_DELIVERY_PULL_REQUESTS_V1,
    MAX_PROJECT_DELIVERY_RELEASES_V1, MAX_PROJECT_DELIVERY_REVIEW_ITEMS_V1,
    ProjectDeliveryAttentionEvidenceV1, ProjectDeliveryAttentionItemV1,
    ProjectDeliveryAttentionSourceV1, ProjectDeliveryAttentionStateV1,
    ProjectDeliveryCiAnnotationLevelV1, ProjectDeliveryCiAnnotationV1, ProjectDeliveryCiCheckV1,
    ProjectDeliveryCiConclusionV1, ProjectDeliveryCiSourceV1, ProjectDeliveryCiStatusV1,
    ProjectDeliveryCiTimelineV1, ProjectDeliveryFailureLocalizationSourceV1,
    ProjectDeliveryGitHubOperationSnapshotV1, ProjectDeliveryGitHubSourceV1,
    ProjectDeliveryGitHubTimelineV1, ProjectDeliveryInboxAggregationV1,
    ProjectDeliveryInboxCoverageV1, ProjectDeliveryInboxPullRequestStateV1,
    ProjectDeliveryInboxSourceV1, ProjectDeliveryIndexedHeadV1, ProjectDeliveryMembershipBasisV1,
    ProjectDeliveryProviderMountGateV1, ProjectDeliveryProviderStateV1,
    ProjectDeliveryProximityAttentionSourceV1, ProjectDeliveryProximityRelationV1,
    ProjectDeliveryPullRequestIdentityV1, ProjectDeliveryPullRequestOperationV1,
    ProjectDeliveryPullRequestStateV1, ProjectDeliveryPullRequestV1, ProjectDeliveryReadKindV1,
    ProjectDeliveryReadOutcomeV1, ProjectDeliveryReadRequestV1, ProjectDeliveryRegistrySourceV1,
    ProjectDeliveryReleaseSourceV1, ProjectDeliveryReviewBodyPreviewV1,
    ProjectDeliveryReviewItemV1, ProjectDeliveryReviewObservationKindV1,
    ProjectDeliveryReviewObservationV1, ProjectDeliverySnapshotV1,
    aggregate_project_delivery_inbox_v1,
};
use tracedecay_application::git_query::{GitQueryBounds, GitStatusSummaryV1};
use tracedecay_contracts::code_index_freshness::CodeIndexWorktreeFreshnessV1;
use tracedecay_contracts::git::GitReadRequestV1;
use tracedecay_domain::feedback::{
    CiFailureKindV1, GitHubReviewAuthorClassV1, GitHubReviewCoverageV1,
    GitHubReviewIngressProviderOutcomeV1, GitHubReviewLifecycleV1, GitHubReviewQuarantineReasonV1,
    GitHubReviewRateLimitCheckpointV1, GitHubReviewReadOperationV1, GitHubReviewStateV1,
};
use tracedecay_domain::git::{GitHeadStateV1, GitHistoryV1, GitOperationStateV1};
use tracedecay_domain::{
    CodeGenerationId, CommitId, ProjectId, RepositoryId, UtcMicros, WorktreeId,
};

use crate::application::git_reads::{
    GitReadAuthorityV1, GitReadOutcomeV1, GitReadResultV1, execute_git_read,
};

use super::delivery_agent_usage::{DeliveryAgentUsageV1, agent_usage_projection};
use super::read_model::{
    DashboardCoverageV1, DashboardDomainStateV1, DashboardEnvelopeV1, DashboardFreshnessV1,
    DashboardLegalActionKindV1, DashboardLegalActionRefV1, DashboardVersionV1,
    DashboardWatermarkV1, scope_from_state,
};
use super::{DashboardHttpRequestControlV1, DashboardState, RequestControl};

const DELIVERY_SOURCE_COUNT: u64 = 9;
const MAX_DELIVERY_INBOX_PROJECTS_V1: usize = 64;
const MAX_DELIVERY_INBOX_PULL_REQUESTS_V1: usize = 64;
const DELIVERY_AUTHORITY: &str = "daemon-owned ProjectDeliveryReadPortV1 authority";
const CI_LOCALIZATION_AUTHORITY: &str =
    "retained CI localization state and exact-evidence authority";

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum DeliveryProjectionV1<T> {
    Ready {
        value: T,
    },
    Partial {
        value: T,
    },
    Stale {
        value: T,
    },
    RateLimited {
        value: Option<T>,
        checkpoint: Option<DeliveryRateLimitCheckpointV1>,
        retry_at_micros: Option<i64>,
    },
    Failed {
        value: T,
    },
    Denied {
        value: Option<T>,
    },
    NotPublished {
        required_authority: String,
        reason: String,
    },
    EmptyMeasured {
        value: T,
    },
    Unavailable {
        required_authority: String,
        reason: String,
        value: Option<T>,
    },
}

impl<T> DeliveryProjectionV1<T> {
    fn ready(value: T) -> Self {
        Self::Ready { value }
    }

    pub(super) fn unavailable(authority: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::Unavailable {
            required_authority: authority.into(),
            reason: reason.into(),
            value: None,
        }
    }

    fn is_observed(&self) -> bool {
        matches!(
            self,
            Self::Ready { .. } | Self::Stale { .. } | Self::EmptyMeasured { .. }
        )
    }

    fn is_stale(&self) -> bool {
        matches!(self, Self::Stale { .. })
    }

    fn omission(&self, source: &str) -> Option<String> {
        let state = match self {
            Self::Ready { .. } | Self::EmptyMeasured { .. } => return None,
            Self::Partial { .. } => "partial",
            Self::Stale { .. } => return None,
            Self::RateLimited { .. } => "rate limited",
            Self::Failed { .. } => "failed",
            Self::Denied { .. } => "denied",
            Self::NotPublished { .. } => "not published",
            Self::Unavailable { .. } => "unavailable",
        };
        Some(format!("{source} is {state}"))
    }
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryRateLimitCheckpointV1 {
    pub limit: u32,
    pub remaining: u32,
    pub reset_at_micros: i64,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum DeliveryGitHeadV1 {
    Attached { branch: String, commit: String },
    Detached { commit: String },
    Unborn { branch: String },
}

impl From<GitHeadStateV1> for DeliveryGitHeadV1 {
    fn from(head: GitHeadStateV1) -> Self {
        match head {
            GitHeadStateV1::Attached { branch, commit } => Self::Attached {
                branch,
                commit: commit.as_str().to_owned(),
            },
            GitHeadStateV1::Detached { commit } => Self::Detached {
                commit: commit.as_str().to_owned(),
            },
            GitHeadStateV1::Unborn { branch } => Self::Unborn { branch },
        }
    }
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryGitStatusV1 {
    pub repository: String,
    pub head: DeliveryGitHeadV1,
    pub operation: String,
    pub staged: u32,
    pub unstaged: u32,
    pub conflicted: u32,
    pub untracked: u32,
    pub ignored: u32,
    pub changed_paths: Vec<String>,
    pub schema_version: String,
}

impl From<GitStatusSummaryV1> for DeliveryGitStatusV1 {
    fn from(status: GitStatusSummaryV1) -> Self {
        let operation = match status.operation {
            GitOperationStateV1::None => "none",
            GitOperationStateV1::Merge => "merge",
            GitOperationStateV1::Rebase => "rebase",
            GitOperationStateV1::CherryPick => "cherry_pick",
            GitOperationStateV1::Revert => "revert",
            GitOperationStateV1::Bisect => "bisect",
            GitOperationStateV1::Sequencer => "sequencer",
            GitOperationStateV1::Unknown => "unknown",
        };
        Self {
            repository: status.repository.to_string(),
            head: status.head.into(),
            operation: operation.to_owned(),
            staged: status.staged,
            unstaged: status.unstaged,
            conflicted: status.conflicted,
            untracked: status.untracked,
            ignored: status.ignored,
            changed_paths: status.changed_paths,
            schema_version: status.schema_version,
        }
    }
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryCommitTimelineV1 {
    pub items: Vec<DeliveryCommitV1>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryCommitV1 {
    pub commit: String,
    pub subject: String,
    pub author_name: String,
    pub author_email: String,
    pub author_at_micros: i64,
    pub committer_at_micros: i64,
}

impl From<GitHistoryV1> for DeliveryCommitTimelineV1 {
    fn from(history: GitHistoryV1) -> Self {
        Self {
            items: history
                .commits
                .into_iter()
                .map(|commit| DeliveryCommitV1 {
                    commit: commit.commit.as_str().to_owned(),
                    subject: commit.subject,
                    author_name: commit.author.name,
                    author_email: commit.author.email,
                    author_at_micros: commit.author.at.0,
                    committer_at_micros: commit.committer.at.0,
                })
                .collect(),
            truncated: history.truncated,
        }
    }
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryGenerationFreshnessV1 {
    pub comparison: DeliveryGenerationComparisonV1,
    pub head_commit: String,
    pub indexed_commit: String,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryGenerationComparisonV1 {
    Current,
    Mismatch,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryPullRequestTimelineV1 {
    pub retained_head_commit: String,
    pub expected_head_commit: String,
    pub items: Vec<DeliveryPullRequestV1>,
    /// Retained pull requests known to the source read, shown or not.
    pub total_retained: u64,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryPullRequestV1 {
    pub id: String,
    pub label: String,
    pub provider: String,
    /// The provider's internal id. Display names a pull request by its
    /// identity `number`.
    pub pull_request_id: String,
    /// Retained PR identity from the allowlisted `RestGetPullRequest` read;
    /// absent when no identity generation is retained yet.
    pub identity: Option<DeliveryPullRequestIdentityV1>,
    pub operations: Vec<DeliveryPullRequestOperationV1>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryPullRequestIdentityV1 {
    /// The pull request's number in its repository (`#741`).
    pub number: u64,
    pub title: String,
    pub state: DeliveryPullRequestStateV1,
    pub draft: bool,
    pub additions: u64,
    pub deletions: u64,
    pub changed_files: u64,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryPullRequestStateV1 {
    Open,
    Closed,
    Merged,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryPullRequestOperationV1 {
    pub operation: DeliveryGitHubReadOperationV1,
    pub latest_attempt: Option<DeliveryGitHubOperationSnapshotV1>,
    pub last_complete: Option<DeliveryGitHubOperationSnapshotV1>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryGitHubOperationSnapshotV1 {
    pub provider_base_commit_id: String,
    pub provider_head_commit_id: String,
    pub merge_base_commit_id: String,
    pub outcome: DeliveryGitHubOutcomeV1,
    pub coverage: DeliveryGitHubCoverageV1,
    /// Comments the read observed but withheld from ingest, each with why.
    pub quarantined: Vec<DeliveryGitHubQuarantinedCommentV1>,
    pub fetched_at_micros: i64,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryGitHubQuarantinedCommentV1 {
    pub comment_id: String,
    pub reason: DeliveryGitHubQuarantineReasonV1,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryGitHubQuarantineReasonV1 {
    PrivacySanitizer,
    BodyOutOfBounds,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryReviewTimelineV1 {
    pub retained_head_commit: String,
    pub expected_head_commit: String,
    pub items: Vec<DeliveryReviewItemV1>,
    /// Retained review items enumerated by the source read, shown or not.
    pub total_retained: u64,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryReviewItemV1 {
    pub id: String,
    pub label: String,
    pub provider: String,
    pub pull_request_id: String,
    pub comment_id: String,
    pub observations: Vec<DeliveryReviewObservationV1>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryReviewObservationV1 {
    pub operation: DeliveryGitHubReadOperationV1,
    pub kind: DeliveryReviewObservationKindV1,
    pub version_digest: String,
    pub repository_id: String,
    pub review_id: Option<String>,
    pub thread_id: Option<String>,
    pub reply_to_comment_id: Option<String>,
    /// Provider-observed repository-relative path of the review thread.
    pub path: String,
    /// Current-diff line; absent when the thread is outdated on the provider.
    pub line: Option<u64>,
    /// Line on the original reviewed commit.
    pub original_line: Option<u64>,
    pub author_class: DeliveryReviewAuthorClassV1,
    pub review_state: DeliveryReviewStateV1,
    pub lifecycle: DeliveryReviewLifecycleV1,
    pub provider_outcome: DeliveryGitHubOutcomeV1,
    /// Bounded sanitized preview hydrated through the canonical body
    /// authority; `None` is the typed not-expanded state. The retained body
    /// anchor and digest stay server-private and never cross this wire.
    pub body_preview: Option<DeliveryReviewBodyPreviewV1>,
    pub observed_at_micros: i64,
    pub source_url: Option<String>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryReviewBodyPreviewV1 {
    pub text: String,
    pub truncated: bool,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryReviewObservationKindV1 {
    LatestAttempt,
    LastComplete,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryCiTimelineV1 {
    pub retained_head_commit: String,
    pub expected_head_commit: String,
    pub items: Vec<DeliveryCiCheckV1>,
    /// Retained checks in the source inventory, shown or not.
    pub total_retained: u64,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryCiCheckV1 {
    pub id: String,
    pub label: String,
    pub observation_id: String,
    pub run: DeliveryCiRunIdentityV1,
    pub workflow_path: String,
    pub workflow_status: DeliveryCiStatusV1,
    pub workflow_conclusion: Option<DeliveryCiConclusionV1>,
    pub job_status: DeliveryCiStatusV1,
    pub job_conclusion: Option<DeliveryCiConclusionV1>,
    pub check_status: DeliveryCiStatusV1,
    pub check_conclusion: Option<DeliveryCiConclusionV1>,
    pub failed_step: Option<String>,
    /// Bounded retained annotation summaries beside the provider's total
    /// `annotation_count`.
    pub annotations: Vec<DeliveryCiAnnotationV1>,
    pub annotation_count: u64,
    pub provider_head_commit: String,
    pub failure_kind: DeliveryCiFailureKindV1,
    pub observed_at_micros: i64,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryCiAnnotationV1 {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub level: DeliveryCiAnnotationLevelV1,
    pub title: Option<String>,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryCiAnnotationLevelV1 {
    Notice,
    Warning,
    Failure,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryCiRunIdentityV1 {
    pub workflow_id: String,
    pub job_id: String,
    pub check_suite_id: String,
    pub check_run_id: String,
    pub run_id: String,
    pub attempt_id: String,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryFailureLocalizationTimelineV1 {
    pub items: Vec<DeliveryFailureLocalizationV1>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryFailureLocalizationV1 {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryReleaseTimelineV1 {
    pub items: Vec<DeliveryReleaseV1>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryReleaseV1 {
    pub id: String,
    pub label: String,
    pub release_id: u64,
    pub tag: String,
    pub name: Option<String>,
    pub source_url: String,
    pub draft: bool,
    pub prerelease: bool,
    pub created_at_micros: i64,
    pub published_at_micros: Option<i64>,
    pub assets: Vec<DeliveryReleaseAssetV1>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryReleaseAssetV1 {
    pub asset_id: u64,
    pub name: String,
    pub label: Option<String>,
    pub content_type: String,
    pub size_bytes: u64,
    pub download_count: u64,
    pub download_url: String,
    pub digest: Option<String>,
    pub created_at_micros: i64,
    pub updated_at_micros: i64,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryGitHubReadOperationV1 {
    PullRequest,
    Reviews,
    ReviewComments,
    ReviewThreads,
    ConversationComments,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryGitHubOutcomeV1 {
    Complete,
    Partial,
    Unavailable,
    Denied,
    RateLimited,
    Stale,
    Failed,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryGitHubCoverageV1 {
    Complete,
    Partial,
    Unavailable,
    Denied,
    Stale,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryReviewAuthorClassV1 {
    Bot,
    Maintainer,
    OtherObservedRole,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryReviewStateV1 {
    Approved,
    ChangesRequested,
    Commented,
    Dismissed,
    Pending,
    Unknown,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryReviewLifecycleV1 {
    Current,
    Outdated,
    Resolved,
    Edited,
    Deleted,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryCiStatusV1 {
    Pending,
    Queued,
    InProgress,
    Completed,
    Failed,
    Waiting,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryCiConclusionV1 {
    ActionRequired,
    Cancelled,
    Failure,
    Neutral,
    Skipped,
    Success,
    TimedOut,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryCiFailureKindV1 {
    TestFailure,
    CompileFailure,
    LintFailure,
    InfrastructureFailure,
    Unknown,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryOverviewV1 {
    pub changes: DeliveryProjectionV1<DeliveryGitStatusV1>,
    pub commits: DeliveryProjectionV1<DeliveryCommitTimelineV1>,
    pub pull_requests: DeliveryProjectionV1<DeliveryPullRequestTimelineV1>,
    pub review_comments: DeliveryProjectionV1<DeliveryReviewTimelineV1>,
    pub ci_checks: DeliveryProjectionV1<DeliveryCiTimelineV1>,
    pub failure_localization: DeliveryProjectionV1<DeliveryFailureLocalizationTimelineV1>,
    pub releases: DeliveryProjectionV1<DeliveryReleaseTimelineV1>,
    pub generation_freshness: DeliveryProjectionV1<DeliveryGenerationFreshnessV1>,
    pub agent_usage: DeliveryProjectionV1<DeliveryAgentUsageV1>,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryRegistryStateV1 {
    Ready,
    Partial,
    Unavailable,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryInboxCoverageV1 {
    Complete,
    Partial,
    Stale,
    Denied,
    Unavailable,
    Unsupported,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryProviderStateV1 {
    Ready,
    Partial,
    Stale,
    RateLimited,
    Failed,
    Denied,
    NotPublished,
    NotConfigured,
    Unavailable,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryInboxPullRequestStateV1 {
    Current,
    Partial,
    Stale,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryAttentionSourceV1 {
    CiFailure,
    UnresolvedReview,
    NewReviewComment,
    Contradiction,
    UnsafePattern,
    TestRisk,
    UnreviewedChangedCode,
    WeakEvidence,
    EvidenceGap,
    OverlappingEdit,
    ConfirmedConflict,
    DivergentSharedImplementation,
    StaleProviderState,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryAttentionStateV1 {
    Active,
    Clear,
    Unavailable,
    Denied,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryProximityRelationV1 {
    CodeNeighborhoodCandidate,
    SharedCodeCandidate,
    OverlappingEdit,
    ConfirmedConflict,
}

impl From<ProjectDeliveryProximityRelationV1> for DeliveryProximityRelationV1 {
    fn from(relation: ProjectDeliveryProximityRelationV1) -> Self {
        match relation {
            ProjectDeliveryProximityRelationV1::CodeNeighborhoodCandidate => {
                Self::CodeNeighborhoodCandidate
            }
            ProjectDeliveryProximityRelationV1::SharedCodeCandidate => Self::SharedCodeCandidate,
            ProjectDeliveryProximityRelationV1::OverlappingEdit => Self::OverlappingEdit,
            ProjectDeliveryProximityRelationV1::ConfirmedConflict => Self::ConfirmedConflict,
        }
    }
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DeliveryAttentionEvidenceV1 {
    ProviderOperation {
        operation: DeliveryGitHubReadOperationV1,
        fetched_at_micros: i64,
    },
    ReviewComment {
        comment_id: String,
        path: String,
    },
    CiFailure {
        failure_anchor: String,
    },
    IndexedGeneration {
        generation: String,
    },
    ProximityEncounter {
        encounter_id: String,
        relation: DeliveryProximityRelationV1,
    },
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryAttentionItemV1 {
    pub id: String,
    pub project_id: String,
    pub pull_request_id: String,
    pub source: DeliveryAttentionSourceV1,
    pub state: DeliveryAttentionStateV1,
    pub evidence: Vec<DeliveryAttentionEvidenceV1>,
    pub coverage: DeliveryInboxCoverageV1,
    pub observed_at_micros: Option<i64>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DeliveryMembershipBasisV1 {
    SharedWorkObjective {
        work_item_id: String,
    },
    SessionGitRelation {
        session_id: String,
        commit_id: String,
    },
    ExplicitHandoff {
        handoff_id: String,
    },
    SharedAgent {
        agent_id: String,
    },
    BranchPullRequestReference {
        branch_ref: String,
        head_commit_id: String,
    },
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryMembershipEdgeV1 {
    pub id: String,
    pub project_id: String,
    pub pull_request_id: String,
    pub basis: DeliveryMembershipBasisV1,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliverySharedCodeRefKindV1 {
    SharedCode,
    Compare,
}

#[derive(Clone, Copy, Debug, Serialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliverySharedCodeRefStateV1 {
    RequiresSelection,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliverySharedCodeRefV1 {
    pub kind: DeliverySharedCodeRefKindV1,
    pub state: DeliverySharedCodeRefStateV1,
    pub href: String,
    pub source_generation: String,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryInboxProjectV1 {
    pub project_id: String,
    pub label: String,
    pub project_root: String,
    pub git_common_dir: String,
    pub repository_id: String,
    pub worktree_id: String,
    pub branch_ref: String,
    pub indexed_head_commit_id: String,
    pub indexed_generation: String,
    pub provider_state: DeliveryProviderStateV1,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryInboxPullRequestV1 {
    pub id: String,
    pub project_id: String,
    pub repository_id: String,
    pub worktree_id: String,
    pub branch_ref: String,
    pub indexed_head_commit_id: String,
    pub indexed_generation: String,
    pub state: DeliveryInboxPullRequestStateV1,
    pub pull_request: DeliveryPullRequestV1,
    pub attention: Vec<DeliveryAttentionItemV1>,
    pub shared_code: Vec<DeliverySharedCodeRefV1>,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct DeliveryInboxV1 {
    pub registry_state: DeliveryRegistryStateV1,
    pub projects: Vec<DeliveryInboxProjectV1>,
    pub pull_requests: Vec<DeliveryInboxPullRequestV1>,
    pub membership_edges: Vec<DeliveryMembershipEdgeV1>,
    pub omitted_projects: u64,
    pub excluded_pull_requests: u64,
}

pub type DashboardDeliveryReadFutureV1<'a> =
    Pin<Box<dyn Future<Output = ProjectDeliveryReadOutcomeV1> + Send + 'a>>;

#[derive(Clone, Debug)]
pub struct DashboardDeliveryProjectV1 {
    pub project_id: String,
    pub project_root: PathBuf,
}

/// The daemon adapter owns application admission and re-resolves each exact
/// registered project's live head. HTTP supplies the registered target and an
/// observed head only as bounded consistency inputs; it never constructs a
/// `RequestContext`.
///
/// Proximity is a read on this same port. Inbox HTTP must not thread a second
/// authority for a join the delivery adapter already owns.
pub trait DashboardDeliveryReadPortV1: Send + Sync {
    fn read(
        &self,
        control: DashboardHttpRequestControlV1,
        project: DashboardDeliveryProjectV1,
        request: ProjectDeliveryReadRequestV1,
    ) -> DashboardDeliveryReadFutureV1<'_>;

    /// Canonical proximity folded into Delivery's join input.
    ///
    /// The default is `Unsupported`: a port that does not read proximity must
    /// not invent Clear. Production adapters override this and keep denied,
    /// unavailable, and partial coverage distinct.
    fn read_proximity_attention(
        &self,
        _control: DashboardHttpRequestControlV1,
        _project: DashboardDeliveryProjectV1,
    ) -> DashboardProximityAttentionReadFutureV1<'_> {
        Box::pin(async { ProjectDeliveryProximityAttentionSourceV1::Unsupported })
    }
}

pub type DashboardProximityAttentionReadFutureV1<'a> =
    Pin<Box<dyn Future<Output = ProjectDeliveryProximityAttentionSourceV1> + Send + 'a>>;

#[tracing::instrument(name = "dashboard_api.delivery.overview", level = "trace", skip_all)]
pub async fn overview(
    State(state): State<DashboardState>,
    RequestControl(control): RequestControl,
) -> Json<DashboardEnvelopeV1<DeliveryOverviewV1>> {
    let (changes, commits) = read_git_projections(&state).await;
    let indexed_commit = match &state.code_index_freshness_reader {
        Some(reader) => match reader(state.project_root.clone()).await {
            Ok(Some(freshness)) => freshness.source_revision,
            _ => None,
        },
        None => None,
    };
    let generation_freshness = {
        let _span = tracing::trace_span!("dashboard_api.freshness.projection").entered();
        generation_projection(&changes, indexed_commit)
    };
    let live_head = live_head_commit(&changes).and_then(|head| CommitId::new(head).ok());

    let delivery = match (
        state.delivery_read_authority.as_ref(),
        live_head,
        state.project_id.as_ref(),
    ) {
        (Some(authority), Some(expected_head_commit_id), Some(project_id)) => {
            authority
                .read(
                    control,
                    DashboardDeliveryProjectV1 {
                        project_id: project_id.clone(),
                        project_root: state.project_root.clone(),
                    },
                    ProjectDeliveryReadRequestV1 {
                        kind: ProjectDeliveryReadKindV1::Overview,
                        expected_head_commit_id,
                        max_pull_requests: MAX_PROJECT_DELIVERY_PULL_REQUESTS_V1,
                        max_review_items: MAX_PROJECT_DELIVERY_REVIEW_ITEMS_V1,
                        max_ci_checks: MAX_PROJECT_DELIVERY_CI_CHECKS_V1,
                        max_releases: MAX_PROJECT_DELIVERY_RELEASES_V1,
                    },
                )
                .await
        }
        _ => ProjectDeliveryReadOutcomeV1::Unavailable,
    };
    let delivery_denied = matches!(&delivery, ProjectDeliveryReadOutcomeV1::Denied);
    let projections = delivery_projections(delivery);
    let agent_usage = agent_usage_projection(&state, &changes).await;
    let payload = DeliveryOverviewV1 {
        changes,
        commits,
        pull_requests: projections.pull_requests,
        review_comments: projections.review_comments,
        ci_checks: projections.ci_checks,
        failure_localization: projections.failure_localization,
        releases: projections.releases,
        generation_freshness,
        agent_usage,
    };

    let scope = scope_from_state(&state);
    let mut envelope = if delivery_denied {
        DashboardEnvelopeV1::denied(scope, payload)
    } else {
        let sources: [(&str, &dyn ProjectionState); DELIVERY_SOURCE_COUNT as usize] = [
            ("changes", &payload.changes),
            ("commits", &payload.commits),
            ("pull requests", &payload.pull_requests),
            ("review comments", &payload.review_comments),
            ("CI checks", &payload.ci_checks),
            ("failure localization", &payload.failure_localization),
            ("releases", &payload.releases),
            ("generation freshness", &payload.generation_freshness),
            ("agent usage", &payload.agent_usage),
        ];
        let (coverage, domain_state, freshness) = delivery_envelope_axes(&sources);
        DashboardEnvelopeV1::new(scope, domain_state, coverage, freshness, payload)
    }
    .with_legal_actions(vec![DashboardLegalActionRefV1::new(
        DashboardLegalActionKindV1::Refresh,
        "use-case.dashboard.delivery.refresh",
    )]);

    let generation_version = match &envelope.payload.generation_freshness {
        DeliveryProjectionV1::Ready { value } => {
            Some((value.head_commit.clone(), value.indexed_commit.clone()))
        }
        _ => None,
    };
    if let Some((head_commit, indexed_commit)) = generation_version {
        envelope = envelope
            .with_version(DashboardVersionV1 {
                entity_version: Some(head_commit.clone()),
                graph_version: Some(indexed_commit),
            })
            .with_source_watermark(DashboardWatermarkV1 {
                source: "git_head".to_owned(),
                watermark: head_commit,
            });
    }
    Json(envelope)
}

#[tracing::instrument(name = "dashboard_api.delivery.inbox", level = "trace", skip_all)]
pub async fn inbox(
    State(state): State<DashboardState>,
    RequestControl(control): RequestControl,
) -> Json<DashboardEnvelopeV1<DeliveryInboxV1>> {
    let unavailable = || DeliveryInboxV1 {
        registry_state: DeliveryRegistryStateV1::Unavailable,
        projects: Vec::new(),
        pull_requests: Vec::new(),
        membership_edges: Vec::new(),
        omitted_projects: 0,
        excluded_pull_requests: 0,
    };
    let Some(registry) = state.savings_db.as_ref() else {
        return Json(DashboardEnvelopeV1::unavailable(
            scope_from_state(&state),
            unavailable(),
            "project_registry_not_mounted",
        ));
    };
    let mut registered = match registry
        .list_code_projects(MAX_DELIVERY_INBOX_PROJECTS_V1.saturating_add(1))
        .await
    {
        Ok(registered) => registered,
        Err(error) => {
            return Json(DashboardEnvelopeV1::unavailable(
                scope_from_state(&state),
                unavailable(),
                error.to_string(),
            ));
        }
    };
    let registry_truncated = registered.len() > MAX_DELIVERY_INBOX_PROJECTS_V1;
    registered.truncate(MAX_DELIVERY_INBOX_PROJECTS_V1);
    let reads = stream::iter(registered.into_iter().map(|project| {
        let state = state.clone();
        let control = control.clone();
        async move {
            let project_id = ProjectId::new(project.project_id.clone())
                .map_err(|error| format!("registered project identity is invalid: {error}"))?;
            let label = Path::new(&project.display_root)
                .file_name()
                .and_then(|name| name.to_str())
                .map_or_else(|| project.display_root.clone(), str::to_owned);
            let project_root = PathBuf::from(&project.canonical_root);
            let freshness = match state.code_index_freshness_reader.as_ref() {
                Some(reader) => reader(project_root.clone()).await,
                None => Ok(None),
            };
            let project_root_for_proximity = project_root.clone();
            let indexed = match freshness.as_ref() {
                Ok(Some(freshness)) => indexed_delivery_head(freshness.clone()),
                _ => None,
            };
            let delivery_read = async {
                match (state.delivery_read_authority.as_ref(), indexed.as_ref()) {
                    (Some(authority), Some(indexed)) => {
                        authority
                            .read(
                                control.clone(),
                                DashboardDeliveryProjectV1 {
                                    project_id: project.project_id.clone(),
                                    project_root: project_root.clone(),
                                },
                                ProjectDeliveryReadRequestV1 {
                                    kind: ProjectDeliveryReadKindV1::Inbox,
                                    expected_head_commit_id: indexed.head_commit_id.clone(),
                                    max_pull_requests: MAX_PROJECT_DELIVERY_PULL_REQUESTS_V1,
                                    max_review_items: MAX_PROJECT_DELIVERY_REVIEW_ITEMS_V1,
                                    max_ci_checks: MAX_PROJECT_DELIVERY_CI_CHECKS_V1,
                                    max_releases: 1,
                                },
                            )
                            .await
                    }
                    _ => ProjectDeliveryReadOutcomeV1::Unavailable,
                }
            };
            let proximity_read = async {
                match (
                    state.delivery_read_authority.as_ref(),
                    &freshness,
                    indexed.as_ref(),
                ) {
                    (Some(authority), Ok(Some(_)), Some(_)) => {
                        authority
                            .read_proximity_attention(
                                control.clone(),
                                DashboardDeliveryProjectV1 {
                                    project_id: project.project_id.clone(),
                                    project_root: project_root_for_proximity,
                                },
                            )
                            .await
                    }
                    // No proximity authority and a successful read: the feature
                    // is not mounted. A failed or missing index is unavailable,
                    // not an invented unsupported claim.
                    (None, Ok(_), _) | (Some(_), Ok(_), None) => {
                        ProjectDeliveryProximityAttentionSourceV1::Unsupported
                    }
                    _ => ProjectDeliveryProximityAttentionSourceV1::Unavailable,
                }
            };
            let (delivery, proximity) = tokio::join!(delivery_read, proximity_read);
            Ok::<_, String>(ProjectDeliveryInboxSourceV1 {
                registry: ProjectDeliveryRegistrySourceV1 {
                    project_id,
                    label,
                    project_root: project.display_root,
                    git_common_dir: project.git_common_dir,
                    repository_id: indexed
                        .as_ref()
                        .map(|indexed| indexed.repository_id.clone()),
                    worktree_id: indexed.as_ref().map(|indexed| indexed.worktree_id.clone()),
                    branch_ref: indexed.as_ref().map(|indexed| indexed.branch_ref.clone()),
                },
                indexed,
                delivery,
                memberships: Vec::new(),
                proximity,
            })
        }
    }))
    .buffer_unordered(MAX_DELIVERY_INBOX_PROJECTS_V1)
    .collect::<Vec<_>>()
    .await;
    let mut sources = Vec::with_capacity(reads.len());
    for read in reads {
        match read {
            Ok(source) => sources.push(source),
            Err(error) => {
                return Json(DashboardEnvelopeV1::unavailable(
                    scope_from_state(&state),
                    unavailable(),
                    error,
                ));
            }
        }
    }
    let mut aggregation =
        aggregate_project_delivery_inbox_v1(sources, MAX_DELIVERY_INBOX_PULL_REQUESTS_V1);
    if registry_truncated {
        aggregation.coverage = ProjectDeliveryInboxCoverageV1::Partial;
        aggregation.omitted_projects = aggregation.omitted_projects.saturating_add(1);
    }
    let payload = map_delivery_inbox(
        aggregation,
        if registry_truncated {
            DeliveryRegistryStateV1::Partial
        } else {
            DeliveryRegistryStateV1::Ready
        },
    );
    let scope = scope_from_state(&state);
    let coverage = if payload.omitted_projects == 0 {
        DashboardCoverageV1::complete(payload.projects.len() as u64, "registered projects")
    } else {
        DashboardCoverageV1::partial(
            payload
                .projects
                .len()
                .saturating_add(payload.omitted_projects as usize) as u64,
            payload.projects.len() as u64,
            "registered projects",
            vec!["delivery inbox omitted unindexed or unmounted projects".to_owned()],
        )
    };
    let all_providers_denied = !payload.projects.is_empty()
        && payload
            .projects
            .iter()
            .all(|project| project.provider_state == DeliveryProviderStateV1::Denied);
    let envelope = if all_providers_denied && payload.pull_requests.is_empty() {
        DashboardEnvelopeV1::new(
            scope,
            DashboardDomainStateV1::Denied,
            coverage,
            DashboardFreshnessV1::unknown(),
            payload,
        )
    } else if payload.registry_state == DeliveryRegistryStateV1::Ready
        && payload.omitted_projects == 0
        && payload.pull_requests.is_empty()
    {
        DashboardEnvelopeV1::complete_zero_findings(scope, coverage, payload)
    } else if payload.registry_state == DeliveryRegistryStateV1::Partial
        || payload.omitted_projects > 0
    {
        DashboardEnvelopeV1::new(
            scope,
            DashboardDomainStateV1::Partial,
            coverage,
            DashboardFreshnessV1::unknown(),
            payload,
        )
    } else {
        DashboardEnvelopeV1::ready(scope, coverage, payload)
    }
    .with_legal_actions(vec![DashboardLegalActionRefV1::new(
        DashboardLegalActionKindV1::Refresh,
        "use-case.dashboard.delivery.inbox.refresh",
    )]);
    Json(envelope)
}

fn indexed_delivery_head(
    freshness: CodeIndexWorktreeFreshnessV1,
) -> Option<ProjectDeliveryIndexedHeadV1> {
    Some(ProjectDeliveryIndexedHeadV1 {
        repository_id: RepositoryId::new(freshness.repository_id?).ok()?,
        worktree_id: WorktreeId::new(freshness.worktree_id?).ok()?,
        branch_ref: freshness.source_reference?,
        head_commit_id: CommitId::new(freshness.source_revision?).ok()?,
        generation: CodeGenerationId::new(freshness.latest_generation_id?).ok()?,
        coverage: if !freshness.coverage.covers_indexable_sources() {
            ProjectDeliveryInboxCoverageV1::Partial
        } else if freshness.staleness_state
            == Some(tracedecay_contracts::code_index_freshness::CodeIndexStalenessStateV1::Fresh)
        {
            ProjectDeliveryInboxCoverageV1::Complete
        } else {
            ProjectDeliveryInboxCoverageV1::Stale
        },
        observed_at: UtcMicros(
            freshness
                .sealed_at_micros
                .or(freshness.last_reconcile_micros)?,
        ),
    })
}

fn map_delivery_inbox(
    aggregation: ProjectDeliveryInboxAggregationV1,
    registry_state: DeliveryRegistryStateV1,
) -> DeliveryInboxV1 {
    let projects = aggregation
        .projects
        .into_iter()
        .map(|project| DeliveryInboxProjectV1 {
            project_id: project.project_id.as_str().to_owned(),
            label: project.label,
            project_root: project.project_root,
            git_common_dir: project.git_common_dir,
            repository_id: project.repository_id.as_str().to_owned(),
            worktree_id: project.worktree_id.as_str().to_owned(),
            branch_ref: project.branch_ref,
            indexed_head_commit_id: project.indexed_head_commit_id.as_str().to_owned(),
            indexed_generation: project.indexed_generation.as_str().to_owned(),
            provider_state: map_provider_state(project.provider_state),
        })
        .collect();
    let pull_requests = aggregation
        .pull_requests
        .into_iter()
        .map(|pull_request| {
            let project_id = pull_request.project_id.as_str().to_owned();
            let pull_request_id = pull_request
                .pull_request
                .pull_request_id
                .as_str()
                .to_owned();
            let indexed_generation = pull_request.indexed_generation.as_str().to_owned();
            let indexed_head_commit_id = pull_request.indexed_head_commit_id.as_str().to_owned();
            let shared_code = code_navigation_refs(
                &pull_request.branch_ref,
                &indexed_head_commit_id,
                indexed_generation.clone(),
            );
            DeliveryInboxPullRequestV1 {
                id: format!(
                    "{project_id}:{}:{pull_request_id}",
                    pull_request.pull_request.provider
                ),
                project_id: project_id.clone(),
                repository_id: pull_request.repository_id.as_str().to_owned(),
                worktree_id: pull_request.worktree_id.as_str().to_owned(),
                branch_ref: pull_request.branch_ref,
                indexed_head_commit_id,
                indexed_generation,
                state: map_inbox_pull_request_state(pull_request.state),
                attention: pull_request
                    .attention
                    .into_iter()
                    .map(|item| {
                        map_attention_item(item, project_id.as_str(), pull_request_id.as_str())
                    })
                    .collect(),
                shared_code,
                pull_request: map_pull_request(pull_request.pull_request),
            }
        })
        .collect();
    let membership_edges = aggregation
        .memberships
        .into_iter()
        .enumerate()
        .map(|(index, edge)| {
            let project_id = edge.project_id.as_str().to_owned();
            let pull_request_id = edge.pull_request_id.as_str().to_owned();
            let basis = map_membership_basis(edge.basis);
            DeliveryMembershipEdgeV1 {
                id: format!(
                    "{project_id}:{pull_request_id}:{}:{index}",
                    membership_basis_name(&basis),
                ),
                project_id,
                pull_request_id,
                basis,
            }
        })
        .collect();
    DeliveryInboxV1 {
        registry_state,
        projects,
        pull_requests,
        membership_edges,
        omitted_projects: aggregation.omitted_projects as u64,
        excluded_pull_requests: aggregation.excluded_pull_requests as u64,
    }
}

fn map_provider_state(state: ProjectDeliveryProviderStateV1) -> DeliveryProviderStateV1 {
    match state {
        ProjectDeliveryProviderStateV1::Ready => DeliveryProviderStateV1::Ready,
        ProjectDeliveryProviderStateV1::Partial => DeliveryProviderStateV1::Partial,
        ProjectDeliveryProviderStateV1::Stale => DeliveryProviderStateV1::Stale,
        ProjectDeliveryProviderStateV1::RateLimited => DeliveryProviderStateV1::RateLimited,
        ProjectDeliveryProviderStateV1::Failed => DeliveryProviderStateV1::Failed,
        ProjectDeliveryProviderStateV1::Denied => DeliveryProviderStateV1::Denied,
        ProjectDeliveryProviderStateV1::NotPublished => DeliveryProviderStateV1::NotPublished,
        ProjectDeliveryProviderStateV1::NotConfigured => DeliveryProviderStateV1::NotConfigured,
        ProjectDeliveryProviderStateV1::Unavailable => DeliveryProviderStateV1::Unavailable,
    }
}

/// Next steps, not completed Code readings.
///
/// `RequiresSelection` means this row does not name a symbol or a base
/// revision. Shared Code must link to `/code`, where selection starts, not
/// `/code?view=shared-code`, which blocks with no symbol. Compare carries the
/// indexed head so the operator only names the base.
fn code_navigation_refs(
    branch_ref: &str,
    indexed_head_commit_id: &str,
    indexed_generation: String,
) -> Vec<DeliverySharedCodeRefV1> {
    let branch = branch_ref.strip_prefix("refs/heads/").unwrap_or(branch_ref);
    let compare_href = format!(
        "/code?view=compare&head={}&head_revision={}",
        encode_query_component(branch),
        encode_query_component(indexed_head_commit_id),
    );
    vec![
        DeliverySharedCodeRefV1 {
            kind: DeliverySharedCodeRefKindV1::SharedCode,
            state: DeliverySharedCodeRefStateV1::RequiresSelection,
            href: "/code".to_owned(),
            source_generation: indexed_generation.clone(),
        },
        DeliverySharedCodeRefV1 {
            kind: DeliverySharedCodeRefKindV1::Compare,
            state: DeliverySharedCodeRefStateV1::RequiresSelection,
            href: compare_href,
            source_generation: indexed_generation,
        },
    ]
}

/// Match `URLSearchParams` application/x-www-form-urlencoded encoding so a
/// client that follows this href and the dashboard that builds the same
/// params agree on slashes in branch names.
fn encode_query_component(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                encoded.push(byte as char);
            }
            b' ' => encoded.push('+'),
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

fn map_inbox_pull_request_state(
    state: ProjectDeliveryInboxPullRequestStateV1,
) -> DeliveryInboxPullRequestStateV1 {
    match state {
        ProjectDeliveryInboxPullRequestStateV1::Current => DeliveryInboxPullRequestStateV1::Current,
        ProjectDeliveryInboxPullRequestStateV1::Partial => DeliveryInboxPullRequestStateV1::Partial,
        ProjectDeliveryInboxPullRequestStateV1::Stale => DeliveryInboxPullRequestStateV1::Stale,
    }
}

fn map_attention_item(
    item: ProjectDeliveryAttentionItemV1,
    project_id: &str,
    pull_request_id: &str,
) -> DeliveryAttentionItemV1 {
    let source = map_attention_source(item.source);
    DeliveryAttentionItemV1 {
        id: format!(
            "{project_id}:{pull_request_id}:{}",
            attention_source_name(source)
        ),
        project_id: project_id.to_owned(),
        pull_request_id: pull_request_id.to_owned(),
        source,
        state: match item.state {
            ProjectDeliveryAttentionStateV1::Active => DeliveryAttentionStateV1::Active,
            ProjectDeliveryAttentionStateV1::Clear => DeliveryAttentionStateV1::Clear,
            ProjectDeliveryAttentionStateV1::Unavailable => DeliveryAttentionStateV1::Unavailable,
            ProjectDeliveryAttentionStateV1::Denied => DeliveryAttentionStateV1::Denied,
        },
        evidence: item
            .evidence
            .into_iter()
            .map(|evidence| match evidence {
                ProjectDeliveryAttentionEvidenceV1::ProviderOperation {
                    operation,
                    fetched_at,
                } => DeliveryAttentionEvidenceV1::ProviderOperation {
                    operation: map_github_operation(operation),
                    fetched_at_micros: fetched_at.0,
                },
                ProjectDeliveryAttentionEvidenceV1::ReviewComment { comment_id, path } => {
                    DeliveryAttentionEvidenceV1::ReviewComment {
                        comment_id: comment_id.as_str().to_owned(),
                        path,
                    }
                }
                ProjectDeliveryAttentionEvidenceV1::CiFailure { failure_anchor } => {
                    DeliveryAttentionEvidenceV1::CiFailure {
                        failure_anchor: failure_anchor.as_str().to_owned(),
                    }
                }
                ProjectDeliveryAttentionEvidenceV1::IndexedGeneration { generation } => {
                    DeliveryAttentionEvidenceV1::IndexedGeneration {
                        generation: generation.as_str().to_owned(),
                    }
                }
                ProjectDeliveryAttentionEvidenceV1::ProximityEncounter {
                    encounter_id,
                    relation,
                } => DeliveryAttentionEvidenceV1::ProximityEncounter {
                    encounter_id: encounter_id.to_string(),
                    relation: DeliveryProximityRelationV1::from(relation),
                },
            })
            .collect(),
        coverage: map_inbox_coverage(item.coverage),
        observed_at_micros: item.observed_at.map(|observed| observed.0),
    }
}

fn map_attention_source(source: ProjectDeliveryAttentionSourceV1) -> DeliveryAttentionSourceV1 {
    match source {
        ProjectDeliveryAttentionSourceV1::CiFailure => DeliveryAttentionSourceV1::CiFailure,
        ProjectDeliveryAttentionSourceV1::UnresolvedReview => {
            DeliveryAttentionSourceV1::UnresolvedReview
        }
        ProjectDeliveryAttentionSourceV1::NewReviewComment => {
            DeliveryAttentionSourceV1::NewReviewComment
        }
        ProjectDeliveryAttentionSourceV1::Contradiction => DeliveryAttentionSourceV1::Contradiction,
        ProjectDeliveryAttentionSourceV1::UnsafePattern => DeliveryAttentionSourceV1::UnsafePattern,
        ProjectDeliveryAttentionSourceV1::TestRisk => DeliveryAttentionSourceV1::TestRisk,
        ProjectDeliveryAttentionSourceV1::UnreviewedChangedCode => {
            DeliveryAttentionSourceV1::UnreviewedChangedCode
        }
        ProjectDeliveryAttentionSourceV1::WeakEvidence => DeliveryAttentionSourceV1::WeakEvidence,
        ProjectDeliveryAttentionSourceV1::EvidenceGap => DeliveryAttentionSourceV1::EvidenceGap,
        ProjectDeliveryAttentionSourceV1::OverlappingEdit => {
            DeliveryAttentionSourceV1::OverlappingEdit
        }
        ProjectDeliveryAttentionSourceV1::ConfirmedConflict => {
            DeliveryAttentionSourceV1::ConfirmedConflict
        }
        ProjectDeliveryAttentionSourceV1::DivergentSharedImplementation => {
            DeliveryAttentionSourceV1::DivergentSharedImplementation
        }
        ProjectDeliveryAttentionSourceV1::StaleProviderState => {
            DeliveryAttentionSourceV1::StaleProviderState
        }
    }
}

fn attention_source_name(source: DeliveryAttentionSourceV1) -> &'static str {
    match source {
        DeliveryAttentionSourceV1::CiFailure => "ci_failure",
        DeliveryAttentionSourceV1::UnresolvedReview => "unresolved_review",
        DeliveryAttentionSourceV1::NewReviewComment => "new_review_comment",
        DeliveryAttentionSourceV1::Contradiction => "contradiction",
        DeliveryAttentionSourceV1::UnsafePattern => "unsafe_pattern",
        DeliveryAttentionSourceV1::TestRisk => "test_risk",
        DeliveryAttentionSourceV1::UnreviewedChangedCode => "unreviewed_changed_code",
        DeliveryAttentionSourceV1::WeakEvidence => "weak_evidence",
        DeliveryAttentionSourceV1::EvidenceGap => "evidence_gap",
        DeliveryAttentionSourceV1::OverlappingEdit => "overlapping_edit",
        DeliveryAttentionSourceV1::ConfirmedConflict => "confirmed_conflict",
        DeliveryAttentionSourceV1::DivergentSharedImplementation => {
            "divergent_shared_implementation"
        }
        DeliveryAttentionSourceV1::StaleProviderState => "stale_provider_state",
    }
}

fn map_inbox_coverage(coverage: ProjectDeliveryInboxCoverageV1) -> DeliveryInboxCoverageV1 {
    match coverage {
        ProjectDeliveryInboxCoverageV1::Complete => DeliveryInboxCoverageV1::Complete,
        ProjectDeliveryInboxCoverageV1::Partial => DeliveryInboxCoverageV1::Partial,
        ProjectDeliveryInboxCoverageV1::Stale => DeliveryInboxCoverageV1::Stale,
        ProjectDeliveryInboxCoverageV1::Denied => DeliveryInboxCoverageV1::Denied,
        ProjectDeliveryInboxCoverageV1::Unavailable => DeliveryInboxCoverageV1::Unavailable,
        ProjectDeliveryInboxCoverageV1::Unsupported => DeliveryInboxCoverageV1::Unsupported,
    }
}

fn map_membership_basis(basis: ProjectDeliveryMembershipBasisV1) -> DeliveryMembershipBasisV1 {
    match basis {
        ProjectDeliveryMembershipBasisV1::SharedWorkObjective { work_item_id } => {
            DeliveryMembershipBasisV1::SharedWorkObjective { work_item_id }
        }
        ProjectDeliveryMembershipBasisV1::SessionGitRelation {
            session_id,
            commit_id,
        } => DeliveryMembershipBasisV1::SessionGitRelation {
            session_id,
            commit_id: commit_id.as_str().to_owned(),
        },
        ProjectDeliveryMembershipBasisV1::ExplicitHandoff { handoff_id } => {
            DeliveryMembershipBasisV1::ExplicitHandoff { handoff_id }
        }
        ProjectDeliveryMembershipBasisV1::SharedAgent { agent_id } => {
            DeliveryMembershipBasisV1::SharedAgent { agent_id }
        }
        ProjectDeliveryMembershipBasisV1::BranchPullRequestReference {
            branch_ref,
            head_commit_id,
        } => DeliveryMembershipBasisV1::BranchPullRequestReference {
            branch_ref,
            head_commit_id: head_commit_id.as_str().to_owned(),
        },
    }
}

fn membership_basis_name(basis: &DeliveryMembershipBasisV1) -> &'static str {
    match basis {
        DeliveryMembershipBasisV1::SharedWorkObjective { .. } => "shared_work_objective",
        DeliveryMembershipBasisV1::SessionGitRelation { .. } => "session_git_relation",
        DeliveryMembershipBasisV1::ExplicitHandoff { .. } => "explicit_handoff",
        DeliveryMembershipBasisV1::SharedAgent { .. } => "shared_agent",
        DeliveryMembershipBasisV1::BranchPullRequestReference { .. } => {
            "branch_pull_request_reference"
        }
    }
}

trait ProjectionState {
    fn is_observed(&self) -> bool;
    fn is_stale(&self) -> bool;
    fn omission(&self, source: &str) -> Option<String>;
}

impl<T> ProjectionState for DeliveryProjectionV1<T> {
    fn is_observed(&self) -> bool {
        DeliveryProjectionV1::is_observed(self)
    }

    fn is_stale(&self) -> bool {
        DeliveryProjectionV1::is_stale(self)
    }

    fn omission(&self, source: &str) -> Option<String> {
        DeliveryProjectionV1::omission(self, source)
    }
}

fn delivery_envelope_axes(
    sources: &[(&str, &dyn ProjectionState)],
) -> (
    DashboardCoverageV1,
    DashboardDomainStateV1,
    DashboardFreshnessV1,
) {
    let examined = sources
        .iter()
        .filter(|(_, source)| source.is_observed())
        .count() as u64;
    let omissions = sources
        .iter()
        .filter_map(|(name, source)| source.omission(name))
        .collect::<Vec<_>>();
    let any_stale = sources.iter().any(|(_, source)| source.is_stale());
    let coverage = if examined == DELIVERY_SOURCE_COUNT {
        DashboardCoverageV1::complete(DELIVERY_SOURCE_COUNT, "delivery sources")
    } else {
        DashboardCoverageV1::partial(
            DELIVERY_SOURCE_COUNT,
            examined,
            "delivery sources",
            omissions,
        )
    };
    let domain_state = if any_stale {
        DashboardDomainStateV1::Stale
    } else if examined == DELIVERY_SOURCE_COUNT {
        DashboardDomainStateV1::Ready
    } else {
        DashboardDomainStateV1::Partial
    };
    let freshness = if any_stale {
        DashboardFreshnessV1::stale_now()
    } else {
        DashboardFreshnessV1::unknown()
    };
    (coverage, domain_state, freshness)
}

struct DeliverySourceProjections {
    pull_requests: DeliveryProjectionV1<DeliveryPullRequestTimelineV1>,
    review_comments: DeliveryProjectionV1<DeliveryReviewTimelineV1>,
    ci_checks: DeliveryProjectionV1<DeliveryCiTimelineV1>,
    failure_localization: DeliveryProjectionV1<DeliveryFailureLocalizationTimelineV1>,
    releases: DeliveryProjectionV1<DeliveryReleaseTimelineV1>,
}

fn delivery_projections(outcome: ProjectDeliveryReadOutcomeV1) -> DeliverySourceProjections {
    match outcome {
        ProjectDeliveryReadOutcomeV1::Ready { snapshot } => snapshot_projections(*snapshot),
        ProjectDeliveryReadOutcomeV1::Denied => DeliverySourceProjections {
            pull_requests: DeliveryProjectionV1::Denied { value: None },
            review_comments: DeliveryProjectionV1::Denied { value: None },
            ci_checks: DeliveryProjectionV1::Denied { value: None },
            failure_localization: DeliveryProjectionV1::unavailable(
                CI_LOCALIZATION_AUTHORITY,
                "the Delivery read was denied before localization authority could be inspected",
            ),
            releases: DeliveryProjectionV1::Denied { value: None },
        },
        ProjectDeliveryReadOutcomeV1::NotMounted { gate } => {
            unavailable_delivery_sources(provider_mount_gate_reason(gate))
        }
        ProjectDeliveryReadOutcomeV1::Unavailable => unavailable_delivery_sources(
            "the daemon-owned Delivery read authority is not mounted or unavailable",
        ),
    }
}

/// The exact project-open gate, rendered so a reader can tell an
/// unmountable provider apart from a broken one.
fn provider_mount_gate_reason(gate: ProjectDeliveryProviderMountGateV1) -> &'static str {
    match gate {
        ProjectDeliveryProviderMountGateV1::NoGitRemote => {
            "the admitted checkout has no recognizable GitHub remote, so no provider read can be mounted"
        }
        ProjectDeliveryProviderMountGateV1::GitHubAccessRefused => {
            "the configured GitHub credential was refused for this repository (missing, rejected, or write-capable), so provider reads stay unmounted"
        }
        ProjectDeliveryProviderMountGateV1::GitHubSourceAccessUnavailable => {
            "the project's GitHub source-access configuration authority could not be opened"
        }
    }
}

fn unavailable_delivery_sources(reason: &str) -> DeliverySourceProjections {
    DeliverySourceProjections {
        pull_requests: DeliveryProjectionV1::unavailable(DELIVERY_AUTHORITY, reason),
        review_comments: DeliveryProjectionV1::unavailable(DELIVERY_AUTHORITY, reason),
        ci_checks: DeliveryProjectionV1::unavailable(DELIVERY_AUTHORITY, reason),
        failure_localization: DeliveryProjectionV1::unavailable(CI_LOCALIZATION_AUTHORITY, reason),
        releases: DeliveryProjectionV1::unavailable(DELIVERY_AUTHORITY, reason),
    }
}

fn snapshot_projections(snapshot: ProjectDeliverySnapshotV1) -> DeliverySourceProjections {
    let retained_head = snapshot.scope.head_commit_id.as_str().to_owned();
    let expected_head = snapshot.expected_head_commit_id.as_str().to_owned();
    let head_mismatch = retained_head != expected_head;
    let (pull_requests, review_comments) = github_projections(
        snapshot.github_reviews,
        &retained_head,
        &expected_head,
        head_mismatch,
    );
    let ci_checks = ci_projection(
        snapshot.ci_checks,
        &retained_head,
        &expected_head,
        head_mismatch,
    );
    let failure_localization = match snapshot.failure_localization {
        ProjectDeliveryFailureLocalizationSourceV1::NotConfigured => {
            DeliveryProjectionV1::unavailable(
                CI_LOCALIZATION_AUTHORITY,
                "retained CI records do not include localization state, coverage, or exact graph evidence",
            )
        }
    };
    DeliverySourceProjections {
        pull_requests,
        review_comments,
        ci_checks,
        failure_localization,
        releases: release_projection(snapshot.releases),
    }
}

fn github_projections(
    source: ProjectDeliveryGitHubSourceV1,
    retained_head: &str,
    expected_head: &str,
    head_mismatch: bool,
) -> (
    DeliveryProjectionV1<DeliveryPullRequestTimelineV1>,
    DeliveryProjectionV1<DeliveryReviewTimelineV1>,
) {
    let map = |timeline| map_github_timeline(timeline, retained_head, expected_head);
    match source {
        ProjectDeliveryGitHubSourceV1::Ready { timeline } => {
            let (pull_requests, reviews) = map(timeline);
            if head_mismatch {
                (
                    DeliveryProjectionV1::Stale {
                        value: pull_requests,
                    },
                    DeliveryProjectionV1::Stale { value: reviews },
                )
            } else {
                (
                    DeliveryProjectionV1::Ready {
                        value: pull_requests,
                    },
                    DeliveryProjectionV1::Ready { value: reviews },
                )
            }
        }
        ProjectDeliveryGitHubSourceV1::Partial { timeline } => {
            let (pull_requests, reviews) = map(timeline);
            (
                DeliveryProjectionV1::Partial {
                    value: pull_requests,
                },
                DeliveryProjectionV1::Partial { value: reviews },
            )
        }
        ProjectDeliveryGitHubSourceV1::Stale { timeline } => {
            let (pull_requests, reviews) = map(timeline);
            (
                DeliveryProjectionV1::Stale {
                    value: pull_requests,
                },
                DeliveryProjectionV1::Stale { value: reviews },
            )
        }
        ProjectDeliveryGitHubSourceV1::RateLimited {
            timeline,
            checkpoint,
        } => {
            let (pull_requests, reviews) = map(timeline);
            let checkpoint = checkpoint.map(rate_limit_checkpoint);
            (
                DeliveryProjectionV1::RateLimited {
                    value: Some(pull_requests),
                    retry_at_micros: checkpoint.as_ref().map(|value| value.reset_at_micros),
                    checkpoint: checkpoint.clone(),
                },
                DeliveryProjectionV1::RateLimited {
                    value: Some(reviews),
                    retry_at_micros: checkpoint.as_ref().map(|value| value.reset_at_micros),
                    checkpoint,
                },
            )
        }
        ProjectDeliveryGitHubSourceV1::Failed { timeline } => {
            let (pull_requests, reviews) = map(timeline);
            (
                DeliveryProjectionV1::Failed {
                    value: pull_requests,
                },
                DeliveryProjectionV1::Failed { value: reviews },
            )
        }
        ProjectDeliveryGitHubSourceV1::Denied { timeline } => {
            let (pull_requests, reviews) = map(timeline);
            (
                DeliveryProjectionV1::Denied {
                    value: Some(pull_requests),
                },
                DeliveryProjectionV1::Denied {
                    value: Some(reviews),
                },
            )
        }
        ProjectDeliveryGitHubSourceV1::NotPublished => (
            DeliveryProjectionV1::NotPublished {
                required_authority: DELIVERY_AUTHORITY.to_owned(),
                reason: "no exact-scope GitHub review generation has been published".to_owned(),
            },
            DeliveryProjectionV1::NotPublished {
                required_authority: DELIVERY_AUTHORITY.to_owned(),
                reason: "no exact-scope GitHub review generation has been published".to_owned(),
            },
        ),
        ProjectDeliveryGitHubSourceV1::Unavailable { timeline } => {
            let (pull_requests, reviews) = map(timeline);
            (
                DeliveryProjectionV1::Unavailable {
                    required_authority: DELIVERY_AUTHORITY.to_owned(),
                    reason: "the exact-scope GitHub review source is unavailable".to_owned(),
                    value: Some(pull_requests),
                },
                DeliveryProjectionV1::Unavailable {
                    required_authority: DELIVERY_AUTHORITY.to_owned(),
                    reason: "the exact-scope GitHub review source is unavailable".to_owned(),
                    value: Some(reviews),
                },
            )
        }
    }
}

fn map_github_timeline(
    timeline: ProjectDeliveryGitHubTimelineV1,
    retained_head: &str,
    expected_head: &str,
) -> (DeliveryPullRequestTimelineV1, DeliveryReviewTimelineV1) {
    (
        DeliveryPullRequestTimelineV1 {
            retained_head_commit: retained_head.to_owned(),
            expected_head_commit: expected_head.to_owned(),
            items: timeline
                .pull_requests
                .into_iter()
                .map(map_pull_request)
                .collect(),
            total_retained: timeline.pull_requests_total as u64,
            truncated: timeline.pull_requests_truncated,
        },
        DeliveryReviewTimelineV1 {
            retained_head_commit: retained_head.to_owned(),
            expected_head_commit: expected_head.to_owned(),
            items: timeline
                .review_items
                .into_iter()
                .map(map_review_item)
                .collect(),
            total_retained: timeline.review_items_total as u64,
            truncated: timeline.review_items_truncated,
        },
    )
}

fn map_pull_request(item: ProjectDeliveryPullRequestV1) -> DeliveryPullRequestV1 {
    let provider = item.provider.as_str().to_owned();
    let pull_request_id = item.pull_request_id.as_str().to_owned();
    DeliveryPullRequestV1 {
        id: format!("{provider}:{pull_request_id}"),
        label: match item.identity.as_ref() {
            Some(identity) => format!("Pull request #{}, {}", identity.number, identity.title),
            None => "Pull request, number not served".to_owned(),
        },
        provider,
        pull_request_id,
        identity: item.identity.map(map_pull_request_identity),
        operations: item
            .operations
            .into_iter()
            .map(map_pull_request_operation)
            .collect(),
    }
}

fn map_pull_request_identity(
    identity: ProjectDeliveryPullRequestIdentityV1,
) -> DeliveryPullRequestIdentityV1 {
    DeliveryPullRequestIdentityV1 {
        number: identity.number,
        title: identity.title,
        state: match identity.state {
            ProjectDeliveryPullRequestStateV1::Open => DeliveryPullRequestStateV1::Open,
            ProjectDeliveryPullRequestStateV1::Closed => DeliveryPullRequestStateV1::Closed,
            ProjectDeliveryPullRequestStateV1::Merged => DeliveryPullRequestStateV1::Merged,
        },
        draft: identity.draft,
        additions: identity.additions,
        deletions: identity.deletions,
        changed_files: identity.changed_files,
    }
}

fn map_pull_request_operation(
    operation: ProjectDeliveryPullRequestOperationV1,
) -> DeliveryPullRequestOperationV1 {
    DeliveryPullRequestOperationV1 {
        operation: map_github_operation(operation.operation),
        latest_attempt: operation.latest_attempt.map(map_github_snapshot),
        last_complete: operation.last_complete.map(map_github_snapshot),
    }
}

fn map_github_snapshot(
    snapshot: ProjectDeliveryGitHubOperationSnapshotV1,
) -> DeliveryGitHubOperationSnapshotV1 {
    DeliveryGitHubOperationSnapshotV1 {
        provider_base_commit_id: snapshot.provider_base_commit_id.as_str().to_owned(),
        provider_head_commit_id: snapshot.provider_head_commit_id.as_str().to_owned(),
        merge_base_commit_id: snapshot.merge_base_commit_id.as_str().to_owned(),
        outcome: map_github_outcome(snapshot.outcome),
        coverage: map_github_coverage(snapshot.coverage),
        quarantined: snapshot
            .quarantined
            .into_iter()
            .map(|item| DeliveryGitHubQuarantinedCommentV1 {
                comment_id: item.comment_id.as_str().to_owned(),
                reason: match item.reason {
                    GitHubReviewQuarantineReasonV1::PrivacySanitizer => {
                        DeliveryGitHubQuarantineReasonV1::PrivacySanitizer
                    }
                    GitHubReviewQuarantineReasonV1::BodyOutOfBounds => {
                        DeliveryGitHubQuarantineReasonV1::BodyOutOfBounds
                    }
                },
            })
            .collect(),
        fetched_at_micros: snapshot.fetched_at.0,
    }
}

fn map_review_item(item: ProjectDeliveryReviewItemV1) -> DeliveryReviewItemV1 {
    let provider = item.provider.as_str().to_owned();
    let pull_request_id = item.pull_request_id.as_str().to_owned();
    let comment_id = item.comment_id.as_str().to_owned();
    DeliveryReviewItemV1 {
        id: format!("{provider}:{pull_request_id}:{comment_id}"),
        label: format!("Review comment {comment_id}"),
        provider,
        pull_request_id,
        comment_id,
        observations: item
            .observations
            .into_iter()
            .map(map_review_observation)
            .collect(),
    }
}

fn map_review_observation(
    observation: ProjectDeliveryReviewObservationV1,
) -> DeliveryReviewObservationV1 {
    let item = observation.item;
    DeliveryReviewObservationV1 {
        operation: map_github_operation(observation.operation),
        kind: match observation.kind {
            ProjectDeliveryReviewObservationKindV1::LatestAttempt => {
                DeliveryReviewObservationKindV1::LatestAttempt
            }
            ProjectDeliveryReviewObservationKindV1::LastComplete => {
                DeliveryReviewObservationKindV1::LastComplete
            }
        },
        version_digest: item.version_digest.to_string(),
        repository_id: item.repository_id.as_str().to_owned(),
        review_id: item.review_id.map(|value| value.as_str().to_owned()),
        thread_id: item.thread_id.map(|value| value.as_str().to_owned()),
        reply_to_comment_id: item
            .reply_to_comment_id
            .map(|value| value.as_str().to_owned()),
        path: item.path,
        line: item.line,
        original_line: item.original_line,
        author_class: map_review_author_class(item.author_class),
        review_state: map_review_state(item.review_state),
        lifecycle: map_review_lifecycle(item.lifecycle),
        provider_outcome: map_github_outcome(item.provider_outcome),
        body_preview: observation.body_preview.map(map_review_body_preview),
        observed_at_micros: item.observed_at.0,
        source_url: item.safe_url,
    }
}

fn map_review_body_preview(
    preview: ProjectDeliveryReviewBodyPreviewV1,
) -> DeliveryReviewBodyPreviewV1 {
    DeliveryReviewBodyPreviewV1 {
        text: preview.text,
        truncated: preview.truncated,
    }
}

fn ci_projection(
    source: ProjectDeliveryCiSourceV1,
    retained_head: &str,
    expected_head: &str,
    head_mismatch: bool,
) -> DeliveryProjectionV1<DeliveryCiTimelineV1> {
    let map = |timeline| map_ci_timeline(timeline, retained_head, expected_head);
    match source {
        ProjectDeliveryCiSourceV1::Ready { timeline } => {
            let value = map(timeline);
            if head_mismatch {
                DeliveryProjectionV1::Stale { value }
            } else {
                DeliveryProjectionV1::Ready { value }
            }
        }
        ProjectDeliveryCiSourceV1::Denied { timeline } => DeliveryProjectionV1::Denied {
            value: Some(map(timeline)),
        },
        ProjectDeliveryCiSourceV1::NotPublished => DeliveryProjectionV1::NotPublished {
            required_authority: DELIVERY_AUTHORITY.to_owned(),
            reason: "no exact-scope retained CI generation has been published".to_owned(),
        },
        ProjectDeliveryCiSourceV1::Unavailable { timeline } => DeliveryProjectionV1::Unavailable {
            required_authority: DELIVERY_AUTHORITY.to_owned(),
            reason: "the exact-scope retained CI source is unavailable".to_owned(),
            value: Some(map(timeline)),
        },
    }
}

fn map_ci_timeline(
    timeline: ProjectDeliveryCiTimelineV1,
    retained_head: &str,
    expected_head: &str,
) -> DeliveryCiTimelineV1 {
    DeliveryCiTimelineV1 {
        retained_head_commit: retained_head.to_owned(),
        expected_head_commit: expected_head.to_owned(),
        items: timeline.checks.into_iter().map(map_ci_check).collect(),
        total_retained: timeline.total_retained as u64,
        truncated: timeline.truncated,
    }
}

fn map_ci_check(check: ProjectDeliveryCiCheckV1) -> DeliveryCiCheckV1 {
    let run = check.run;
    let id = format!(
        "{}:{}:{}:{}:{}:{}",
        run.workflow_id,
        run.job_id,
        run.check_suite_id,
        run.check_run_id,
        run.run_id,
        run.attempt_id
    );
    let label = check
        .failed_step
        .clone()
        .unwrap_or_else(|| check.workflow_path.clone());
    DeliveryCiCheckV1 {
        id,
        label,
        observation_id: check.observation_id.as_str().to_owned(),
        run: DeliveryCiRunIdentityV1 {
            workflow_id: run.workflow_id,
            job_id: run.job_id,
            check_suite_id: run.check_suite_id,
            check_run_id: run.check_run_id,
            run_id: run.run_id,
            attempt_id: run.attempt_id,
        },
        workflow_path: check.workflow_path,
        workflow_status: map_ci_status(check.workflow_status),
        workflow_conclusion: check.workflow_conclusion.map(map_ci_conclusion),
        job_status: map_ci_status(check.job_status),
        job_conclusion: check.job_conclusion.map(map_ci_conclusion),
        check_status: map_ci_status(check.check_status),
        check_conclusion: check.check_conclusion.map(map_ci_conclusion),
        failed_step: check.failed_step,
        annotations: check
            .annotations
            .into_iter()
            .map(map_ci_annotation)
            .collect(),
        annotation_count: check.annotation_count,
        provider_head_commit: check.provider_head_sha,
        failure_kind: map_ci_failure_kind(check.failure_kind),
        observed_at_micros: check.observed_at.0,
    }
}

fn map_ci_annotation(annotation: ProjectDeliveryCiAnnotationV1) -> DeliveryCiAnnotationV1 {
    DeliveryCiAnnotationV1 {
        path: annotation.path,
        start_line: annotation.start_line,
        end_line: annotation.end_line,
        level: match annotation.level {
            ProjectDeliveryCiAnnotationLevelV1::Notice => DeliveryCiAnnotationLevelV1::Notice,
            ProjectDeliveryCiAnnotationLevelV1::Warning => DeliveryCiAnnotationLevelV1::Warning,
            ProjectDeliveryCiAnnotationLevelV1::Failure => DeliveryCiAnnotationLevelV1::Failure,
        },
        title: annotation.title,
    }
}

fn release_projection(
    source: ProjectDeliveryReleaseSourceV1,
) -> DeliveryProjectionV1<DeliveryReleaseTimelineV1> {
    match source {
        ProjectDeliveryReleaseSourceV1::Ready { page } => DeliveryProjectionV1::Ready {
            value: map_release_page(page),
        },
        ProjectDeliveryReleaseSourceV1::EmptyMeasured { page } => {
            DeliveryProjectionV1::EmptyMeasured {
                value: map_release_page(page),
            }
        }
        ProjectDeliveryReleaseSourceV1::RateLimited {
            checkpoint,
            retry_at,
        } => DeliveryProjectionV1::RateLimited {
            value: None,
            checkpoint: checkpoint.map(rate_limit_checkpoint),
            retry_at_micros: retry_at.map(|value| value.0),
        },
        ProjectDeliveryReleaseSourceV1::Denied => DeliveryProjectionV1::Denied { value: None },
        ProjectDeliveryReleaseSourceV1::Unavailable => DeliveryProjectionV1::unavailable(
            DELIVERY_AUTHORITY,
            "the exact-project GitHub release source is unavailable",
        ),
    }
}

fn map_release_page(page: ProjectGitHubReleasePageV1) -> DeliveryReleaseTimelineV1 {
    DeliveryReleaseTimelineV1 {
        items: page.releases.into_iter().map(map_release).collect(),
        truncated: page.truncated,
    }
}

fn map_release(release: GitHubReleaseV1) -> DeliveryReleaseV1 {
    let tag = release.tag.as_str().to_owned();
    DeliveryReleaseV1 {
        id: release.release_id.to_string(),
        label: release.name.clone().unwrap_or_else(|| tag.clone()),
        release_id: release.release_id,
        tag,
        name: release.name,
        source_url: release.html_url,
        draft: release.draft,
        prerelease: release.prerelease,
        created_at_micros: release.created_at.0,
        published_at_micros: release.published_at.map(|value| value.0),
        assets: release
            .assets
            .into_iter()
            .map(|asset| DeliveryReleaseAssetV1 {
                asset_id: asset.asset_id,
                name: asset.name,
                label: asset.label,
                content_type: asset.content_type,
                size_bytes: asset.size_bytes,
                download_count: asset.download_count,
                download_url: asset.download_url,
                digest: asset.digest.map(|value| value.to_string()),
                created_at_micros: asset.created_at.0,
                updated_at_micros: asset.updated_at.0,
            })
            .collect(),
    }
}

fn rate_limit_checkpoint(
    checkpoint: GitHubReviewRateLimitCheckpointV1,
) -> DeliveryRateLimitCheckpointV1 {
    DeliveryRateLimitCheckpointV1 {
        limit: checkpoint.limit,
        remaining: checkpoint.remaining,
        reset_at_micros: checkpoint.reset_at.0,
    }
}

fn map_github_operation(operation: GitHubReviewReadOperationV1) -> DeliveryGitHubReadOperationV1 {
    match operation {
        GitHubReviewReadOperationV1::RestGetPullRequest => {
            DeliveryGitHubReadOperationV1::PullRequest
        }
        GitHubReviewReadOperationV1::RestListPullRequestReviews => {
            DeliveryGitHubReadOperationV1::Reviews
        }
        GitHubReviewReadOperationV1::RestListPullRequestReviewComments => {
            DeliveryGitHubReadOperationV1::ReviewComments
        }
        GitHubReviewReadOperationV1::GraphQlQueryPullRequestReviewThreads => {
            DeliveryGitHubReadOperationV1::ReviewThreads
        }
        GitHubReviewReadOperationV1::RestListPullRequestConversationComments => {
            DeliveryGitHubReadOperationV1::ConversationComments
        }
    }
}

fn map_github_outcome(outcome: GitHubReviewIngressProviderOutcomeV1) -> DeliveryGitHubOutcomeV1 {
    match outcome {
        GitHubReviewIngressProviderOutcomeV1::Complete => DeliveryGitHubOutcomeV1::Complete,
        GitHubReviewIngressProviderOutcomeV1::Partial => DeliveryGitHubOutcomeV1::Partial,
        GitHubReviewIngressProviderOutcomeV1::Unavailable => DeliveryGitHubOutcomeV1::Unavailable,
        GitHubReviewIngressProviderOutcomeV1::Denied => DeliveryGitHubOutcomeV1::Denied,
        GitHubReviewIngressProviderOutcomeV1::RateLimited => DeliveryGitHubOutcomeV1::RateLimited,
        GitHubReviewIngressProviderOutcomeV1::Stale => DeliveryGitHubOutcomeV1::Stale,
        GitHubReviewIngressProviderOutcomeV1::Failed => DeliveryGitHubOutcomeV1::Failed,
    }
}

fn map_github_coverage(coverage: GitHubReviewCoverageV1) -> DeliveryGitHubCoverageV1 {
    match coverage {
        GitHubReviewCoverageV1::Complete => DeliveryGitHubCoverageV1::Complete,
        GitHubReviewCoverageV1::Partial => DeliveryGitHubCoverageV1::Partial,
        GitHubReviewCoverageV1::Unavailable => DeliveryGitHubCoverageV1::Unavailable,
        GitHubReviewCoverageV1::Denied => DeliveryGitHubCoverageV1::Denied,
        GitHubReviewCoverageV1::Stale => DeliveryGitHubCoverageV1::Stale,
    }
}

fn map_review_author_class(author: GitHubReviewAuthorClassV1) -> DeliveryReviewAuthorClassV1 {
    match author {
        GitHubReviewAuthorClassV1::Bot => DeliveryReviewAuthorClassV1::Bot,
        GitHubReviewAuthorClassV1::Maintainer => DeliveryReviewAuthorClassV1::Maintainer,
        GitHubReviewAuthorClassV1::OtherObservedRole => {
            DeliveryReviewAuthorClassV1::OtherObservedRole
        }
    }
}

fn map_review_state(state: GitHubReviewStateV1) -> DeliveryReviewStateV1 {
    match state {
        GitHubReviewStateV1::Approved => DeliveryReviewStateV1::Approved,
        GitHubReviewStateV1::ChangesRequested => DeliveryReviewStateV1::ChangesRequested,
        GitHubReviewStateV1::Commented => DeliveryReviewStateV1::Commented,
        GitHubReviewStateV1::Dismissed => DeliveryReviewStateV1::Dismissed,
        GitHubReviewStateV1::Pending => DeliveryReviewStateV1::Pending,
        GitHubReviewStateV1::Unknown => DeliveryReviewStateV1::Unknown,
    }
}

fn map_review_lifecycle(lifecycle: GitHubReviewLifecycleV1) -> DeliveryReviewLifecycleV1 {
    match lifecycle {
        GitHubReviewLifecycleV1::Current => DeliveryReviewLifecycleV1::Current,
        GitHubReviewLifecycleV1::Outdated => DeliveryReviewLifecycleV1::Outdated,
        GitHubReviewLifecycleV1::Resolved => DeliveryReviewLifecycleV1::Resolved,
        GitHubReviewLifecycleV1::Edited => DeliveryReviewLifecycleV1::Edited,
        GitHubReviewLifecycleV1::Deleted => DeliveryReviewLifecycleV1::Deleted,
    }
}

fn map_ci_status(status: ProjectDeliveryCiStatusV1) -> DeliveryCiStatusV1 {
    match status {
        ProjectDeliveryCiStatusV1::Pending => DeliveryCiStatusV1::Pending,
        ProjectDeliveryCiStatusV1::Queued => DeliveryCiStatusV1::Queued,
        ProjectDeliveryCiStatusV1::InProgress => DeliveryCiStatusV1::InProgress,
        ProjectDeliveryCiStatusV1::Completed => DeliveryCiStatusV1::Completed,
        ProjectDeliveryCiStatusV1::Failed => DeliveryCiStatusV1::Failed,
        ProjectDeliveryCiStatusV1::Waiting => DeliveryCiStatusV1::Waiting,
    }
}

fn map_ci_conclusion(conclusion: ProjectDeliveryCiConclusionV1) -> DeliveryCiConclusionV1 {
    match conclusion {
        ProjectDeliveryCiConclusionV1::ActionRequired => DeliveryCiConclusionV1::ActionRequired,
        ProjectDeliveryCiConclusionV1::Cancelled => DeliveryCiConclusionV1::Cancelled,
        ProjectDeliveryCiConclusionV1::Failure => DeliveryCiConclusionV1::Failure,
        ProjectDeliveryCiConclusionV1::Neutral => DeliveryCiConclusionV1::Neutral,
        ProjectDeliveryCiConclusionV1::Skipped => DeliveryCiConclusionV1::Skipped,
        ProjectDeliveryCiConclusionV1::Success => DeliveryCiConclusionV1::Success,
        ProjectDeliveryCiConclusionV1::TimedOut => DeliveryCiConclusionV1::TimedOut,
    }
}

fn map_ci_failure_kind(kind: CiFailureKindV1) -> DeliveryCiFailureKindV1 {
    match kind {
        CiFailureKindV1::TestFailure => DeliveryCiFailureKindV1::TestFailure,
        CiFailureKindV1::CompileFailure => DeliveryCiFailureKindV1::CompileFailure,
        CiFailureKindV1::LintFailure => DeliveryCiFailureKindV1::LintFailure,
        CiFailureKindV1::InfrastructureFailure => DeliveryCiFailureKindV1::InfrastructureFailure,
        CiFailureKindV1::Unknown => DeliveryCiFailureKindV1::Unknown,
    }
}

fn live_head_commit(changes: &DeliveryProjectionV1<DeliveryGitStatusV1>) -> Option<String> {
    let DeliveryProjectionV1::Ready { value } = changes else {
        return None;
    };
    match &value.head {
        DeliveryGitHeadV1::Attached { commit, .. } | DeliveryGitHeadV1::Detached { commit } => {
            Some(commit.clone())
        }
        DeliveryGitHeadV1::Unborn { .. } => None,
    }
}

async fn read_git_projections(
    state: &DashboardState,
) -> (
    DeliveryProjectionV1<DeliveryGitStatusV1>,
    DeliveryProjectionV1<DeliveryCommitTimelineV1>,
) {
    let Some(scope) = state.resolved_scope.clone() else {
        let reason = "the active dashboard state has no exact resolved project scope";
        return (
            DeliveryProjectionV1::unavailable("resolved Git scope", reason),
            DeliveryProjectionV1::unavailable("resolved Git scope", reason),
        );
    };
    let root = state.project_root.clone();
    tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
        let authority = GitReadAuthorityV1::new(root, scope.clone());
        let bounds = GitQueryBounds {
            max_entries: 100,
            ..GitQueryBounds::default()
        };
        let status = execute_git_read(Some(&authority), &scope, &GitReadRequestV1::Status, &bounds);
        let history = execute_git_read(
            Some(&authority),
            &scope,
            &GitReadRequestV1::History {
                max_count: 50,
                path: None,
                follow: false,
                first_parent: false,
            },
            &bounds,
        );
        (status_projection(status), history_projection(history))
    })
    .await
    .unwrap_or_else(|_| {
        (
            DeliveryProjectionV1::unavailable(
                "GitReadAuthorityV1",
                "the bounded Git status task did not complete",
            ),
            DeliveryProjectionV1::unavailable(
                "GitReadAuthorityV1",
                "the bounded Git history task did not complete",
            ),
        )
    })
}

fn status_projection(outcome: GitReadOutcomeV1) -> DeliveryProjectionV1<DeliveryGitStatusV1> {
    match outcome {
        GitReadOutcomeV1::Complete {
            result: GitReadResultV1::Status(result),
            ..
        } => DeliveryProjectionV1::ready(result.value.into()),
        GitReadOutcomeV1::Complete { .. } => DeliveryProjectionV1::unavailable(
            "GitReadAuthorityV1 status",
            "the Git authority returned a different result variant",
        ),
        GitReadOutcomeV1::Unavailable { reason } => DeliveryProjectionV1::unavailable(
            "GitReadAuthorityV1 status",
            format!("bounded Git status unavailable: {reason:?}"),
        ),
    }
}

fn history_projection(outcome: GitReadOutcomeV1) -> DeliveryProjectionV1<DeliveryCommitTimelineV1> {
    match outcome {
        GitReadOutcomeV1::Complete {
            result: GitReadResultV1::History(result),
            ..
        } => DeliveryProjectionV1::ready(result.value.into()),
        GitReadOutcomeV1::Complete { .. } => DeliveryProjectionV1::unavailable(
            "GitReadAuthorityV1 history",
            "the Git authority returned a different result variant",
        ),
        GitReadOutcomeV1::Unavailable { reason } => DeliveryProjectionV1::unavailable(
            "GitReadAuthorityV1 history",
            format!("bounded Git history unavailable: {reason:?}"),
        ),
    }
}

fn generation_projection(
    changes: &DeliveryProjectionV1<DeliveryGitStatusV1>,
    indexed_commit: Option<String>,
) -> DeliveryProjectionV1<DeliveryGenerationFreshnessV1> {
    let Some(indexed_commit) = indexed_commit else {
        return DeliveryProjectionV1::unavailable(
            "daemon code-index generation freshness authority",
            "no complete indexed generation identity is retained",
        );
    };
    let Some(head_commit) = live_head_commit(changes) else {
        return DeliveryProjectionV1::unavailable(
            "GitReadAuthorityV1 status",
            "HEAD cannot be compared because no live Git commit is available",
        );
    };
    let comparison = if head_commit == indexed_commit {
        DeliveryGenerationComparisonV1::Current
    } else {
        DeliveryGenerationComparisonV1::Mismatch
    };
    DeliveryProjectionV1::ready(DeliveryGenerationFreshnessV1 {
        comparison,
        head_commit,
        indexed_commit,
    })
}

#[cfg(test)]
mod tests {
    use crate::read_model::{DashboardCoverageCompletenessV1, DashboardFreshnessStateV1};
    use tracedecay_contracts::code_index_freshness::{
        CodeIndexFreshnessCoverageV1, CodeIndexStalenessStateV1,
    };
    use tracedecay_domain::feedback::FeedbackScopeV1;
    use tracedecay_domain::feedback::github_review::GitHubPullRequestIdV1;
    use tracedecay_domain::{ProjectId, ProviderId, RepositoryId, WorktreeId};

    use super::*;

    #[test]
    fn code_navigation_refs_start_selection_instead_of_opening_blocked_views() {
        let refs = code_navigation_refs(
            "refs/heads/feature/delivery",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "generation.alpha.1".to_owned(),
        );
        let shared = refs
            .iter()
            .find(|item| item.kind == DeliverySharedCodeRefKindV1::SharedCode)
            .expect("shared code ref");
        let compare = refs
            .iter()
            .find(|item| item.kind == DeliverySharedCodeRefKindV1::Compare)
            .expect("compare ref");
        assert_eq!(
            shared.state,
            DeliverySharedCodeRefStateV1::RequiresSelection
        );
        assert_eq!(shared.href, "/code");
        assert!(!shared.href.contains("view=shared-code"));
        assert_eq!(
            compare.href,
            "/code?view=compare&head=feature%2Fdelivery&head_revision=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        );
        assert_ne!(compare.href, "/code?view=compare");
    }

    #[test]
    fn pull_request_label_names_the_repository_number_not_the_provider_id() {
        let pull_request = |identity| ProjectDeliveryPullRequestV1 {
            provider: ProviderId::new("github").unwrap(),
            pull_request_id: GitHubPullRequestIdV1::new("4596824491").unwrap(),
            identity,
            operations: Vec::new(),
        };
        let identified =
            map_pull_request(pull_request(Some(ProjectDeliveryPullRequestIdentityV1 {
                number: 741,
                title: "Fix kv docs".to_owned(),
                description: None,
                observed_base_commit_id: CommitId::new("commit.delivery.base").unwrap(),
                observed_head_commit_id: CommitId::new("commit.delivery.head").unwrap(),
                observed_at: tracedecay_domain::UtcMicros(1),
                state: ProjectDeliveryPullRequestStateV1::Open,
                draft: false,
                additions: 1,
                deletions: 1,
                changed_files: 1,
            })));
        assert_eq!(identified.label, "Pull request #741, Fix kv docs");
        assert_eq!(
            identified.identity.map(|identity| identity.number),
            Some(741)
        );
        assert_eq!(identified.pull_request_id, "4596824491");
        assert_eq!(
            map_pull_request(pull_request(None)).label,
            "Pull request, number not served"
        );
    }

    fn snapshot(retained_head: &str, expected_head: &str) -> ProjectDeliverySnapshotV1 {
        ProjectDeliverySnapshotV1 {
            scope: FeedbackScopeV1 {
                project_id: ProjectId::new("project.delivery-api").unwrap(),
                repository_id: RepositoryId::new("repository.delivery-api").unwrap(),
                worktree_id: WorktreeId::new("worktree.delivery-api").unwrap(),
                branch_ref: "refs/heads/main".to_owned(),
                head_commit_id: CommitId::new(retained_head).unwrap(),
            },
            expected_head_commit_id: CommitId::new(expected_head).unwrap(),
            github_reviews: ProjectDeliveryGitHubSourceV1::Ready {
                timeline: ProjectDeliveryGitHubTimelineV1 {
                    pull_requests: Vec::new(),
                    review_items: Vec::new(),
                    pull_requests_total: 0,
                    review_items_total: 0,
                    pull_requests_truncated: false,
                    review_items_truncated: false,
                },
            },
            ci_checks: ProjectDeliveryCiSourceV1::Ready {
                timeline: ProjectDeliveryCiTimelineV1 {
                    checks: Vec::new(),
                    total_retained: 0,
                    truncated: false,
                },
            },
            failure_localization: ProjectDeliveryFailureLocalizationSourceV1::NotConfigured,
            releases: ProjectDeliveryReleaseSourceV1::Unavailable,
        }
    }

    #[test]
    fn live_head_mismatch_stale_wraps_only_head_bound_sources() {
        let projections = snapshot_projections(snapshot("commit.retained", "commit.live"));

        assert!(matches!(
            projections.pull_requests,
            DeliveryProjectionV1::Stale { .. }
        ));
        assert!(matches!(
            projections.review_comments,
            DeliveryProjectionV1::Stale { .. }
        ));
        assert!(matches!(
            projections.ci_checks,
            DeliveryProjectionV1::Stale { .. }
        ));
        assert!(matches!(
            projections.releases,
            DeliveryProjectionV1::Unavailable { .. }
        ));
    }

    #[test]
    fn stale_source_is_observed_for_coverage_but_stale_for_freshness() {
        let ready = DeliveryProjectionV1::Ready { value: () };
        let stale = DeliveryProjectionV1::Stale { value: () };
        let sources: [(&str, &dyn ProjectionState); DELIVERY_SOURCE_COUNT as usize] = [
            ("one", &ready),
            ("two", &ready),
            ("three", &ready),
            ("four", &ready),
            ("five", &ready),
            ("six", &ready),
            ("seven", &ready),
            ("eight", &ready),
            ("nine", &stale),
        ];

        let (coverage, domain_state, freshness) = delivery_envelope_axes(&sources);

        assert_eq!(
            coverage.completeness,
            DashboardCoverageCompletenessV1::Complete
        );
        assert_eq!(coverage.examined, Some(DELIVERY_SOURCE_COUNT));
        assert_eq!(coverage.omitted, Some(0));
        assert!(coverage.omission_reasons.is_empty());
        assert_eq!(domain_state, DashboardDomainStateV1::Stale);
        assert_eq!(freshness.state, DashboardFreshnessStateV1::Stale);
    }

    #[test]
    fn provider_mount_gate_serves_an_actionable_reason_distinct_from_broken() {
        let gated = delivery_projections(ProjectDeliveryReadOutcomeV1::NotMounted {
            gate: ProjectDeliveryProviderMountGateV1::NoGitRemote,
        });
        let DeliveryProjectionV1::Unavailable { reason, .. } = gated.pull_requests else {
            panic!("a gated mount must project as typed unavailable");
        };
        assert!(
            reason.contains("no recognizable GitHub remote"),
            "the gate must name why no provider read mounted: {reason}"
        );

        let generic = delivery_projections(ProjectDeliveryReadOutcomeV1::Unavailable);
        let DeliveryProjectionV1::Unavailable {
            reason: generic_reason,
            ..
        } = generic.pull_requests
        else {
            panic!("an unmounted authority must project as typed unavailable");
        };
        assert_ne!(
            reason, generic_reason,
            "a missing remote must be distinguishable from a broken authority"
        );

        let refused = delivery_projections(ProjectDeliveryReadOutcomeV1::NotMounted {
            gate: ProjectDeliveryProviderMountGateV1::GitHubAccessRefused,
        });
        let DeliveryProjectionV1::Unavailable {
            reason: refused_reason,
            ..
        } = refused.review_comments
        else {
            panic!("a refused credential must project as typed unavailable");
        };
        assert!(refused_reason.contains("refused"));
    }

    /// Sources no generation can index are a property of the tree, so a fresh
    /// head that omits them still covers the delivery inbox completely.
    #[test]
    fn indexed_head_with_omitted_sources_is_complete_while_partial_reads_are_not() {
        let head = |coverage| {
            indexed_delivery_head(CodeIndexWorktreeFreshnessV1 {
                worktree_root: "/project".to_owned(),
                repository_id: Some("repository.delivery-api".to_owned()),
                worktree_id: Some("worktree.delivery-api".to_owned()),
                source_reference: Some("refs/heads/main".to_owned()),
                source_revision: Some("a".repeat(40)),
                latest_generation_id: Some("generation.alpha.1".to_owned()),
                sealed_at_micros: Some(1),
                staleness_state: Some(CodeIndexStalenessStateV1::Fresh),
                coverage,
                ..Default::default()
            })
            .expect("indexed head")
            .coverage
        };
        assert_eq!(
            head(CodeIndexFreshnessCoverageV1::PartialOmittedSources),
            ProjectDeliveryInboxCoverageV1::Complete
        );
        assert_eq!(
            head(CodeIndexFreshnessCoverageV1::PartialHookHintOverflow),
            ProjectDeliveryInboxCoverageV1::Partial
        );
    }

    #[tokio::test]
    async fn inbox_without_a_registry_is_typed_unavailable() {
        let (_project, state) =
            crate::events_api::dashboard_state_fixture("project.delivery-inbox-unavailable").await;

        let Json(envelope) = inbox(
            State(state),
            RequestControl(DashboardHttpRequestControlV1::test_fixture(
                "delivery-inbox-test",
            )),
        )
        .await;

        assert_eq!(envelope.domain_state, DashboardDomainStateV1::Unknown);
        assert_eq!(
            envelope.coverage.completeness,
            DashboardCoverageCompletenessV1::Unknown
        );
        assert!(envelope.payload.projects.is_empty());
        assert!(envelope.payload.pull_requests.is_empty());
        assert_eq!(
            envelope.payload.registry_state,
            DeliveryRegistryStateV1::Unavailable
        );
    }
}
