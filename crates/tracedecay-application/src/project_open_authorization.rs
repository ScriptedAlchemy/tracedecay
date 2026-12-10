//! Project-open source access and capability-grant authorization.

use std::collections::BTreeSet;
use std::path::Path;
use std::time::Duration;

use tracedecay_contracts::{ApplicationContractError, CapabilityGrantSnapshot, ResolvedScope};
use tracedecay_domain::configuration::{
    ACCESS_RULES_SETTING_KEY, AuthorityRef, CapabilityResolutionContextV1, ConfigurationValueV1,
    SettingKey, resolve_restrictive_capabilities,
};
use tracedecay_domain::{ActorId, CapabilityId as DomainCapabilityId, UtcMicros};
use tracedecay_tool_catalog::CapabilityId;

use crate::source_authorization::{ProjectSourceAccessSnapshot, ProjectSourceAccessSnapshotPort};

pub const GRANT_HORIZON: Duration = Duration::from_hours(24);

/// The grant expiry of one request observed at `observed_at` under a mounted
/// project-open owner. Project open snapshots its access once and nothing
/// renews it, so the owner's authority lasts as long as it is mounted and the
/// expiry is measured from each request. One fixed at project open refused
/// every request from one horizon after the project opened.
pub fn mounted_grant_expires_at(observed_at: UtcMicros) -> UtcMicros {
    UtcMicros(
        observed_at
            .0
            .saturating_add(i64::try_from(GRANT_HORIZON.as_micros()).unwrap_or(i64::MAX)),
    )
}

/// `grant`, minted by a mounted owner, bounded to one request observed at
/// `observed_at`.
pub fn mounted_grant_at(
    grant: &CapabilityGrantSnapshot,
    observed_at: UtcMicros,
) -> CapabilityGrantSnapshot {
    CapabilityGrantSnapshot {
        expires_at: mounted_grant_expires_at(observed_at),
        ..grant.clone()
    }
}

#[derive(Clone)]
pub struct ProjectOpenSourceAccessAuthorityV1 {
    requester: ActorId,
    granted_capabilities: BTreeSet<CapabilityId>,
    grant_horizon: Duration,
}

impl ProjectOpenSourceAccessAuthorityV1 {
    pub fn new(
        requester: ActorId,
        granted_capabilities: BTreeSet<CapabilityId>,
        grant_horizon: Duration,
    ) -> Self {
        Self {
            requester,
            granted_capabilities,
            grant_horizon,
        }
    }
}

impl ProjectSourceAccessSnapshotPort for ProjectOpenSourceAccessAuthorityV1 {
    fn source_access_at(
        &self,
        scope: &ResolvedScope,
        _project_root: &Path,
        configuration: &tracedecay_configuration::config::PinnedRuntimeConfiguration,
        observed_at: UtcMicros,
    ) -> Result<ProjectSourceAccessSnapshot, ApplicationContractError> {
        let grant_expires_at = UtcMicros(
            observed_at
                .0
                .saturating_add(i64::try_from(self.grant_horizon.as_micros()).unwrap_or(i64::MAX)),
        );
        project_open_source_access_at(
            scope,
            configuration,
            self.requester.clone(),
            self.granted_capabilities.clone(),
            observed_at,
            grant_expires_at,
        )
    }
}

fn project_open_source_access_at(
    scope: &ResolvedScope,
    configuration: &tracedecay_configuration::config::PinnedRuntimeConfiguration,
    requester: ActorId,
    granted_capabilities: BTreeSet<CapabilityId>,
    observed_at: UtcMicros,
    grant_expires_at: UtcMicros,
) -> Result<ProjectSourceAccessSnapshot, ApplicationContractError> {
    if configuration.target().project_id != scope.project_id {
        return Err(ApplicationContractError::Inconsistent {
            field: "project-open configuration project",
        });
    }
    if grant_expires_at <= observed_at {
        return Err(ApplicationContractError::Inconsistent {
            field: "project-open source access grant",
        });
    }
    configuration
        .snapshot()
        .validate()
        .map_err(|_| ApplicationContractError::Inconsistent {
            field: "project-open configuration snapshot",
        })?;
    let expected_binding =
        tracedecay_configuration::config::scope_control::daemon_owned_project_source_binding(
            &scope.project_id,
        )
        .map_err(|_| ApplicationContractError::Inconsistent {
            field: "project-open source binding",
        })?;
    let bindings_key = SettingKey::new(
        tracedecay_domain::configuration::SOURCE_BINDINGS_SETTING_KEY,
    )
    .map_err(|_| ApplicationContractError::Inconsistent {
        field: "project-open source bindings key",
    })?;
    let Some(ConfigurationValueV1::SourceBindings(bindings)) =
        configuration.snapshot().effective_values.get(&bindings_key)
    else {
        return Err(ApplicationContractError::Inconsistent {
            field: "project-open source bindings",
        });
    };
    let authority = AuthorityRef::Project(scope.project_id.clone());
    let configured_bindings = bindings
        .iter()
        .filter(|candidate| {
            candidate.source_kind == expected_binding.source_kind
                && candidate.authority == authority
        })
        .collect::<Vec<_>>();
    let [binding] = configured_bindings.as_slice() else {
        return Err(ApplicationContractError::Inconsistent {
            field: "project-open source binding authority",
        });
    };
    if binding.source_locator_digest != expected_binding.source_locator_digest {
        return Err(ApplicationContractError::Inconsistent {
            field: "project-open source binding authority",
        });
    }
    let access_rules_key = SettingKey::new(ACCESS_RULES_SETTING_KEY).map_err(|_| {
        ApplicationContractError::Inconsistent {
            field: "project-open access rules key",
        }
    })?;
    let Some(ConfigurationValueV1::AccessRules(access_rules)) = configuration
        .snapshot()
        .effective_values
        .get(&access_rules_key)
    else {
        return Err(ApplicationContractError::Inconsistent {
            field: "project-open access rules",
        });
    };
    let granted_capabilities = granted_capabilities
        .into_iter()
        .map(|capability| DomainCapabilityId::new(capability.as_str().to_owned()))
        .collect::<Result<BTreeSet<_>, _>>()
        .map_err(|_| ApplicationContractError::Inconsistent {
            field: "project-open granted capabilities",
        })?;
    let resolution = resolve_restrictive_capabilities(
        granted_capabilities,
        access_rules,
        &CapabilityResolutionContextV1 {
            actor: requester.clone(),
            operation: None,
            source_kind: binding.source_kind,
            authority,
            evaluated_at: observed_at,
        },
    )
    .map_err(|_| ApplicationContractError::Inconsistent {
        field: "project-open capability resolution",
    })?;
    let effective_capabilities = resolution
        .effective
        .into_iter()
        .map(|capability| CapabilityId::new(capability.as_str().to_owned()))
        .collect::<Result<BTreeSet<_>, _>>()
        .map_err(|_| ApplicationContractError::Inconsistent {
            field: "project-open effective capabilities",
        })?;
    Ok(ProjectSourceAccessSnapshot {
        scope: scope.clone(),
        requester,
        binding: (**binding).clone(),
        configuration_revision: configuration.revision_id().clone(),
        configuration_digest: configuration.snapshot().effective_behavior_digest.clone(),
        configuration_provenance_digest: configuration
            .snapshot()
            .resolution_provenance_digest
            .clone(),
        effective_capabilities,
        grant_expires_at,
    })
}
