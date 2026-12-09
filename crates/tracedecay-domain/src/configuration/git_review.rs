//! Pure Git review policy values.
//!
//! This module expresses review topology only. It does not inspect branches,
//! create pull requests, invoke Git or GitHub, run checks, or choose a
//! provider route.

use std::collections::BTreeSet;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::research::DomainError;

#[derive(
    Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq, PartialOrd, Ord, Hash,
)]
#[serde(rename_all = "snake_case")]
pub enum ReviewTopologyKindV1 {
    NoReview,
    IndependentReview,
    StandardPullRequests,
    GitHubStackedPullRequests,
}

#[derive(
    Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq, PartialOrd, Ord, Hash,
)]
#[serde(rename_all = "snake_case")]
pub enum GitHubStackedPullRequestPolicyV1 {
    Disabled,
    ProbePrivatePreview,
}

/// The complete Git review policy for one resolved configuration revision.
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ReviewTopologyPolicyV1 {
    pub allowed: BTreeSet<ReviewTopologyKindV1>,
    pub github_stacked_prs: GitHubStackedPullRequestPolicyV1,
}

impl ReviewTopologyPolicyV1 {
    pub fn validate(&self) -> Result<(), DomainError> {
        if self.allowed.is_empty() {
            return Err(DomainError::Empty {
                field: "allowed review topology",
            });
        }
        if self
            .allowed
            .contains(&ReviewTopologyKindV1::GitHubStackedPullRequests)
            && (self.github_stacked_prs != GitHubStackedPullRequestPolicyV1::ProbePrivatePreview
                || !self
                    .allowed
                    .contains(&ReviewTopologyKindV1::StandardPullRequests))
        {
            return Err(DomainError::NonCanonical {
                field: "GitHub stacked pull request policy",
            });
        }
        Ok(())
    }
}

/// Safe default review policy. It permits ordinary local review and standard
/// pull requests, but does not enable private GitHub stack probing.
pub fn safe_git_review_policy_v1() -> ReviewTopologyPolicyV1 {
    ReviewTopologyPolicyV1 {
        allowed: BTreeSet::from([
            ReviewTopologyKindV1::NoReview,
            ReviewTopologyKindV1::IndependentReview,
            ReviewTopologyKindV1::StandardPullRequests,
        ]),
        github_stacked_prs: GitHubStackedPullRequestPolicyV1::Disabled,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_policy_is_valid_and_does_not_enable_stacks() {
        let policy = safe_git_review_policy_v1();
        policy.validate().unwrap();
        assert!(
            !policy
                .allowed
                .contains(&ReviewTopologyKindV1::GitHubStackedPullRequests)
        );
        assert_eq!(
            policy.github_stacked_prs,
            GitHubStackedPullRequestPolicyV1::Disabled
        );
    }

    #[test]
    fn stacked_review_requires_standard_prs_and_private_preview() {
        let mut policy = safe_git_review_policy_v1();
        policy
            .allowed
            .insert(ReviewTopologyKindV1::GitHubStackedPullRequests);
        assert!(policy.validate().is_err());

        policy
            .allowed
            .insert(ReviewTopologyKindV1::StandardPullRequests);
        assert!(policy.validate().is_err());

        policy.github_stacked_prs = GitHubStackedPullRequestPolicyV1::ProbePrivatePreview;
        policy.validate().unwrap();
    }
}
