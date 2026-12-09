//! Immutable configuration projections shared by the repository writer and
//! the global-db writer.
//!
//! Both drivers execute the statements produced here so a revision's
//! projection rows cannot drift between writers.

use serde::Serialize;
use tracedecay_domain::configuration::{
    ACCESS_RULES_SETTING_KEY, AuthorityRef, ConfigurationSnapshotV1, ConfigurationValueV1,
    GIT_REVIEW_POLICY_SETTING_KEY, RuleEffect, SOURCE_BINDINGS_SETTING_KEY, SettingKey,
    SourceKindV1,
};
use tracedecay_domain::{CapabilityId, ConfigurationRevisionId, DomainError, canonical_sha256};

use crate::exact_sql::{ExactSqlStatement, ExactSqlValue, optional_text, text};

const SOURCE_BINDINGS_PROJECTION_SQL: &str = "INSERT INTO configuration_source_bindings (
    revision_id, binding_id, source_kind, locator_digest,
    authority_kind, project_id, user_profile_id, provenance_digest
 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)";

const ACCESS_RULES_PROJECTION_SQL: &str = "INSERT INTO configuration_access_rules (
    revision_id, rule_id, subject_kind, subject_id, actor_kind, actor_id,
    operation_kind, source_kind, authority_kind, project_id, user_profile_id,
    capability_encoding, effect, expires_at
 ) VALUES (?1, ?2, 'scope_access_subject_v1', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)";

const GIT_REVIEW_POLICY_PROJECTION_SQL: &str = "INSERT INTO configuration_git_review_policies (
    revision_id, allowed_topologies_json, github_stacked_prs_kind, sealed_policy_value
 ) VALUES (?1, ?2, ?3, ?4)";

fn statement(sql: &str, params: Vec<ExactSqlValue>) -> ExactSqlStatement {
    ExactSqlStatement {
        sql: sql.to_owned(),
        params,
    }
}

fn projection_encoding<T: Serialize>(value: &T) -> Result<String, DomainError> {
    match serde_json::to_value(value).map_err(|error| {
        DomainError::CanonicalSerialization(format!("encode configuration projection: {error}"))
    })? {
        serde_json::Value::String(value) => Ok(value),
        value => serde_json::to_string(&value).map_err(|error| {
            DomainError::CanonicalSerialization(format!(
                "encode structured configuration projection: {error}"
            ))
        }),
    }
}

fn authority_projection(
    authority: &AuthorityRef,
) -> (&'static str, Option<String>, Option<String>) {
    match authority {
        AuthorityRef::Project(project_id) => {
            ("project", Some(project_id.as_str().to_owned()), None)
        }
        AuthorityRef::ProjectlessHermes(user_profile_id) => (
            "projectless_hermes",
            None,
            Some(user_profile_id.as_str().to_owned()),
        ),
    }
}

fn source_kind_projection(source_kind: SourceKindV1) -> &'static str {
    match source_kind {
        SourceKindV1::Claude => "claude",
        SourceKindV1::Codex => "codex",
        SourceKindV1::Cursor => "cursor",
        SourceKindV1::GitHub => "github",
        SourceKindV1::Hermes => "hermes",
        SourceKindV1::Kiro => "kiro",
    }
}

fn rule_effect_projection(effect: RuleEffect) -> &'static str {
    match effect {
        RuleEffect::Allow => "allow",
        RuleEffect::Deny => "deny",
    }
}

/// The projection statements one revision commits, in apply order.
///
/// The repository writer executes these with rusqlite params and the
/// global-db writer with engine params; both end up with byte-identical rows.
pub fn configuration_projection_statements(
    revision_id: &ConfigurationRevisionId,
    snapshot: &ConfigurationSnapshotV1,
) -> Result<Vec<ExactSqlStatement>, DomainError> {
    let mut statements = Vec::new();
    let source_bindings_key = SettingKey::new(SOURCE_BINDINGS_SETTING_KEY)?;
    if let Some(ConfigurationValueV1::SourceBindings(bindings)) =
        snapshot.effective_values.get(&source_bindings_key)
    {
        let candidates = snapshot
            .provenance
            .get(&source_bindings_key)
            .cloned()
            .unwrap_or_default();
        for binding in bindings {
            binding.validate()?;
            let (authority_kind, project_id, user_profile_id) =
                authority_projection(&binding.authority);
            let provenance_digest = canonical_sha256(&(
                "tracedecay.configuration.source-binding-projection.v1",
                binding,
                &candidates,
            ))?;
            statements.push(statement(
                SOURCE_BINDINGS_PROJECTION_SQL,
                vec![
                    text(revision_id.as_str()),
                    text(binding.binding_id.as_str()),
                    text(source_kind_projection(binding.source_kind)),
                    text(binding.source_locator_digest.as_str()),
                    text(authority_kind),
                    optional_text(project_id),
                    optional_text(user_profile_id),
                    text(provenance_digest.as_str()),
                ],
            ));
        }
    }

    let access_rules_key = SettingKey::new(ACCESS_RULES_SETTING_KEY)?;
    if let Some(ConfigurationValueV1::AccessRules(rules)) =
        snapshot.effective_values.get(&access_rules_key)
    {
        for rule in rules {
            rule.validate()?;
            let (authority_kind, project_id, user_profile_id) =
                authority_projection(&rule.authority);
            let subject_id = canonical_sha256(&(
                "tracedecay.configuration.access-rule-subject.v1",
                &rule.subject,
            ))?;
            let actor_id = rule
                .subject
                .actor
                .as_ref()
                .map(|actor| actor.as_str().to_owned());
            let actor_kind = actor_id.as_ref().map(|_| "actor");
            let operation_kind = rule
                .subject
                .operation
                .map(|operation| projection_encoding(&operation))
                .transpose()?;
            let source_kind = rule
                .subject
                .source_kind
                .map(source_kind_projection)
                .map(str::to_owned);
            let capabilities = rule
                .capabilities
                .iter()
                .map(CapabilityId::as_str)
                .collect::<Vec<_>>()
                .join(",");
            statements.push(statement(
                ACCESS_RULES_PROJECTION_SQL,
                vec![
                    text(revision_id.as_str()),
                    text(rule.rule_id.as_str()),
                    text(subject_id.as_str()),
                    optional_text(actor_kind.map(str::to_owned)),
                    optional_text(actor_id),
                    optional_text(operation_kind),
                    optional_text(source_kind),
                    text(authority_kind),
                    optional_text(project_id),
                    optional_text(user_profile_id),
                    text(capabilities),
                    text(rule_effect_projection(rule.effect)),
                    rule.expires_at
                        .map_or(ExactSqlValue::Null, |value| ExactSqlValue::Integer(value.0)),
                ],
            ));
        }
    }

    let git_review_key = SettingKey::new(GIT_REVIEW_POLICY_SETTING_KEY)?;
    if let Some(ConfigurationValueV1::GitReviewPolicy(policy)) =
        snapshot.effective_values.get(&git_review_key)
    {
        policy.validate()?;
        let allowed_topologies = projection_encoding(&policy.allowed)?;
        let github_stacked_prs_kind = projection_encoding(&policy.github_stacked_prs)?;
        let sealed_policy = serde_json::to_vec(policy).map_err(|error| {
            DomainError::CanonicalSerialization(format!("encode Git review policy: {error}"))
        })?;
        statements.push(statement(
            GIT_REVIEW_POLICY_PROJECTION_SQL,
            vec![
                text(revision_id.as_str()),
                text(allowed_topologies),
                text(github_stacked_prs_kind),
                ExactSqlValue::Blob(sealed_policy),
            ],
        ));
    }
    Ok(statements)
}
