//! Resolve the one complete Git review policy from a pinned configuration
//! snapshot.

use thiserror::Error;
use tracedecay_domain::DomainError;
use tracedecay_domain::configuration::{
    ConfigurationSnapshotV1, ConfigurationValueV1, GIT_REVIEW_POLICY_SETTING_KEY,
    ReviewTopologyPolicyV1, SettingKey,
};

#[derive(Debug, Error)]
pub enum GitReviewConfigurationError {
    #[error("git review setting key is invalid: {0}")]
    Domain(#[from] DomainError),
    #[error("git review policy is absent from the resolved configuration snapshot")]
    MissingGitReviewPolicy,
    #[error("resolved git review setting has an unexpected typed value")]
    WrongGitReviewValue,
}

/// Resolve the complete Git review policy from a pinned snapshot. Missing,
/// mistyped, invalid, or unsupported inputs fail closed.
pub fn resolved_git_review_policy(
    snapshot: &ConfigurationSnapshotV1,
) -> Result<&ReviewTopologyPolicyV1, GitReviewConfigurationError> {
    snapshot.validate()?;
    let key = SettingKey::new(GIT_REVIEW_POLICY_SETTING_KEY)?;
    match snapshot.effective_values.get(&key) {
        Some(ConfigurationValueV1::GitReviewPolicy(policy)) => {
            policy.validate()?;
            Ok(policy)
        }
        Some(_) => Err(GitReviewConfigurationError::WrongGitReviewValue),
        None => Err(GitReviewConfigurationError::MissingGitReviewPolicy),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use tracedecay_domain::configuration::{
        ConfigurationLayerIdV1, ConfigurationSnapshotV1, ConfigurationValueV1,
        GIT_REVIEW_POLICY_SETTING_KEY, GitHubStackedPullRequestPolicyV1, ReviewTopologyKindV1,
        ReviewTopologyPolicyV1, SettingKey, safe_git_review_policy_v1,
    };
    use tracedecay_domain::{ManifestDigest, ProjectId, UserProfileId};
    use tracedecay_global_db::configuration::registry::ConfigurationRegistry;
    use tracedecay_global_db::configuration::resolver::{
        ConfigurationLayerV1, resolve_configuration,
    };

    use super::*;
    use tracedecay_domain::test_fixtures::id;

    fn git_review_key() -> SettingKey {
        SettingKey::new(GIT_REVIEW_POLICY_SETTING_KEY).unwrap()
    }

    fn project_layer(policy: ReviewTopologyPolicyV1) -> ConfigurationLayerV1 {
        ConfigurationLayerV1 {
            layer: ConfigurationLayerIdV1::Project {
                project_id: id::<ProjectId>("project.fixture"),
            },
            revision_id: id("revision.project.1"),
            entries: BTreeMap::from([(
                git_review_key(),
                ConfigurationValueV1::GitReviewPolicy(Box::new(policy)),
            )]),
        }
    }

    #[test]
    fn project_layer_override_wins_with_its_own_digest() {
        let registry = ConfigurationRegistry::core().unwrap();
        let mut replacement = safe_git_review_policy_v1();
        replacement
            .allowed
            .insert(ReviewTopologyKindV1::GitHubStackedPullRequests);
        replacement
            .allowed
            .insert(ReviewTopologyKindV1::StandardPullRequests);
        replacement.github_stacked_prs = GitHubStackedPullRequestPolicyV1::ProbePrivatePreview;
        replacement.validate().unwrap();

        let resolution =
            resolve_configuration(&registry, &[project_layer(replacement.clone())]).unwrap();
        let resolved = resolved_git_review_policy(&resolution.snapshot).unwrap();
        assert_eq!(*resolved, replacement);
        assert_ne!(*resolved, safe_git_review_policy_v1());
        assert_ne!(
            resolution.snapshot.effective_behavior_digest,
            resolve_configuration(&registry, &[])
                .unwrap()
                .snapshot
                .effective_behavior_digest
        );
    }

    #[test]
    fn user_profile_layer_cannot_override_project_scoped_git_review() {
        let registry = ConfigurationRegistry::core().unwrap();
        let layer = ConfigurationLayerV1 {
            layer: ConfigurationLayerIdV1::UserProfile {
                profile_id: id::<UserProfileId>("profile.fixture"),
            },
            revision_id: id("revision.profile.1"),
            entries: BTreeMap::from([(
                git_review_key(),
                ConfigurationValueV1::GitReviewPolicy(Box::new(safe_git_review_policy_v1())),
            )]),
        };
        assert_eq!(
            resolve_configuration(&registry, &[layer])
                .unwrap_err()
                .to_string(),
            "setting git.review_policy.v1 cannot be placed in UserProfile { profile_id: UserProfileId(\"profile.fixture\") }"
        );
    }

    #[test]
    fn wrong_value_kind_and_missing_policy_fail_closed() {
        let registry = ConfigurationRegistry::core().unwrap();
        let layer = ConfigurationLayerV1 {
            layer: ConfigurationLayerIdV1::Project {
                project_id: id::<ProjectId>("project.fixture"),
            },
            revision_id: id("revision.project.1"),
            entries: BTreeMap::from([(
                git_review_key(),
                ConfigurationValueV1::Text("permissive".to_owned()),
            )]),
        };
        assert!(
            resolve_configuration(&registry, &[layer])
                .unwrap_err()
                .to_string()
                .contains("expected GitReviewPolicy, got Text")
        );

        let empty = ConfigurationSnapshotV1::new(BTreeMap::new(), BTreeMap::new()).unwrap();
        assert!(matches!(
            resolved_git_review_policy(&empty),
            Err(GitReviewConfigurationError::MissingGitReviewPolicy)
        ));
    }

    #[test]
    fn tampered_snapshot_identity_fails_before_value_read() {
        let registry = ConfigurationRegistry::core().unwrap();
        let mut snapshot = resolve_configuration(&registry, &[]).unwrap().snapshot;
        snapshot.effective_behavior_digest =
            ManifestDigest::new(format!("sha256:{}", "0".repeat(64))).unwrap();
        assert!(matches!(
            resolved_git_review_policy(&snapshot),
            Err(GitReviewConfigurationError::Domain(_))
        ));
    }
}
