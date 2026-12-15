use std::collections::BTreeMap;
use std::path::Path;

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tracedecay_domain::configuration::SOURCE_BINDINGS_SETTING_KEY;
use tracedecay_domain::errors::{ResettableStoreV1, Result, TraceDecayError};
use tracedecay_domain::{ProjectId, canonical_sha256};

use super::{ProjectBinding, reset_error};

const BETA_134_RETIRED_CATALOG: &str =
    "01e5c8c5aded5a7fbafa705a7cbc75298710a2a724e82716022551aa3616ed70";
const BETA_134_PROJECT_DEFAULTS: &str =
    "487fef8110e661c83420d1cc8fa53ecf96c19d9e7d48a279cc5140af20aad87e";
const BETA_134_PROFILE_DEFAULTS: &str =
    "6fe4dc4518db51e546eeab298ab1dc3074e4d494d6414e7ff9235a30704b990d";
const BETA_134_PROJECT_POLICY: &str =
    "e47c328b9f02f2775a2c80d6061a5d11b06c2c1246772f40c5b3c7ba05cca3c4";

pub(super) fn generated_tables(
    database: &Connection,
    target: &ResettableStoreV1,
    path: &Path,
    project_binding: ProjectBinding,
) -> Result<Vec<String>> {
    let sql_error = |error| reset_error(path, error);
    let mut statement = database
        .prepare(
            "SELECT type, name, tbl_name, coalesce(sql, '')
             FROM sqlite_schema
             WHERE name LIKE 'configuration_%' OR name LIKE 'idx_configuration_%'
                OR tbl_name LIKE 'configuration_%'
             ORDER BY type, name",
        )
        .map_err(sql_error)?;
    let catalog = statement
        .query_map([], |row| {
            Ok([row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?])
        })
        .map_err(sql_error)?
        .collect::<rusqlite::Result<Vec<[String; 4]>>>()
        .map_err(sql_error)?;
    if !catalog.iter().any(|[_, name, table, _]| {
        name.starts_with("configuration_topology_") || table.starts_with("configuration_topology_")
    }) {
        return Ok(Vec::new());
    }

    let tables = catalog
        .iter()
        .filter(|[kind, ..]| kind == "table")
        .map(|[_, name, ..]| name.clone())
        .collect::<Vec<_>>();
    if nul_framed_sha256(catalog.iter().flatten()) != BETA_134_RETIRED_CATALOG
        || !generated_configuration(database, target, &tables, path, project_binding)?
    {
        return Err(TraceDecayError::Config {
            message: format!(
                "retired topology configuration in '{}' contains customizations or cannot be verified as generated defaults. Nothing was wiped. Keep the profile intact and run `tracedecay doctor` to review the refused stores.",
                path.display()
            ),
        });
    }
    Ok(tables)
}

fn nul_framed_sha256(fields: impl IntoIterator<Item = impl AsRef<str>>) -> String {
    let mut hash = Sha256::new();
    for field in fields {
        hash.update(field.as_ref().as_bytes());
        hash.update([0]);
    }
    hex::encode(hash.finalize())
}

fn has_rows(database: &Connection, table: &str) -> rusqlite::Result<bool> {
    database
        .prepare(&format!("SELECT 1 FROM main.\"{table}\" LIMIT 1"))?
        .exists([])
}

fn generated_configuration(
    database: &Connection,
    target: &ResettableStoreV1,
    tables: &[String],
    path: &Path,
    project_binding: ProjectBinding,
) -> Result<bool> {
    let sql_error = |error| reset_error(path, error);
    let format_matches = database.query_row(
        "SELECT count(*) = 1 AND count(CASE WHEN singleton = 1 AND format_revision = 1 THEN 1 END) = 1
         FROM configuration_format",
        [],
        |row| row.get::<_, bool>(0),
    ).map_err(sql_error)?;
    if !format_matches {
        return Ok(false);
    }
    let initialized = has_rows(database, "configuration_revisions").map_err(sql_error)?;
    let (expected_revision, defaults, project_id) = match (initialized, target) {
        (false, _) => ("", "", None),
        (true, ResettableStoreV1::ProfileSessions) => (
            "configuration.profile.initial.v1",
            BETA_134_PROFILE_DEFAULTS,
            None,
        ),
        (true, ResettableStoreV1::ProjectSessions { project_id }) => (
            "configuration.initial.canonical.v1",
            BETA_134_PROJECT_DEFAULTS,
            Some(project_id.as_str()),
        ),
        _ => return Ok(false),
    };

    for table in tables {
        let covered = table == "configuration_format"
            || (initialized
                && matches!(
                    table.as_str(),
                    "configuration_revisions" | "configuration_entries"
                ))
            || (project_id.is_some()
                && matches!(
                    table.as_str(),
                    "configuration_topology_policies"
                        | "configuration_topology_protected_refs"
                        | "configuration_source_bindings"
                        | "configuration_component_activation_events"
                ));
        if !covered && has_rows(database, table).map_err(sql_error)? {
            return Ok(false);
        }
    }
    if !initialized {
        return Ok(true);
    }

    let revision = database
        .query_row(
            "SELECT snapshot_id, effective_behavior_digest, resolution_provenance_digest
         FROM configuration_revisions
         WHERE revision_id = ?1 AND parent_revision_id IS NULL
           AND actor_id = 'actor.configuration-initialization'
           AND operation_kind = 'canonical_initialization'
           AND typeof(created_at) = 'integer' AND created_at > 0
           AND (SELECT count(*) FROM configuration_revisions) = 1",
            [expected_revision],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
        .map_err(sql_error)?;
    let Some((snapshot, behavior, provenance)) = revision else {
        return Ok(false);
    };

    let expected_rows = if project_id.is_some() { 32 } else { 8 };
    let entry_count: i64 = database
        .query_row("SELECT count(*) FROM configuration_entries", [], |row| {
            row.get(0)
        })
        .map_err(sql_error)?;
    if entry_count != expected_rows {
        return Ok(false);
    }
    let mut entries = database
        .prepare(
            "SELECT key, layer_kind, layer_id, schema_revision, typed_value,
                json_array(key, layer_kind, layer_id, schema_revision, typed_value)
         FROM configuration_entries WHERE revision_id = ?1 ORDER BY key",
        )
        .map_err(sql_error)?;
    let mut rows = entries.query([expected_revision]).map_err(sql_error)?;
    let mut default_rows = Vec::new();
    let mut values = BTreeMap::new();
    let mut candidates = BTreeMap::new();
    let mut row_count = 0;
    while let Some(row) = rows.next().map_err(sql_error)? {
        row_count += 1;
        let key: String = row.get(0).map_err(sql_error)?;
        let payload: String = row.get(4).map_err(sql_error)?;
        let Ok(entry) = serde_json::from_str::<Value>(&payload) else {
            return Ok(false);
        };
        if let Some(project_id) = project_id.filter(|_| key == SOURCE_BINDINGS_SETTING_KEY) {
            let layer_kind: String = row.get(1).map_err(sql_error)?;
            let layer_id: Option<String> = row.get(2).map_err(sql_error)?;
            let schema_revision: i64 = row.get(3).map_err(sql_error)?;
            if layer_kind != "project"
                || layer_id.as_deref() != Some(project_id)
                || schema_revision != 1
                || !generated_project_binding(
                    database,
                    expected_revision,
                    project_id,
                    &entry,
                    path,
                    project_binding,
                )?
            {
                return Ok(false);
            }
        } else {
            default_rows.push(row.get::<_, String>(5).map_err(sql_error)?);
        }
        if values.insert(key.clone(), entry["value"].clone()).is_some() {
            return Ok(false);
        }
        candidates.insert(key, entry["provenance"].clone());
    }
    if row_count != expected_rows || nul_framed_sha256(&default_rows) != defaults {
        return Ok(false);
    }

    let expected_behavior = canonical_sha256(&("tracedecay.configuration.behavior.v1", values))
        .map_err(|error| reset_error(path, error))?;
    let expected_provenance =
        canonical_sha256(&("tracedecay.configuration.provenance.v1", candidates))
            .map_err(|error| reset_error(path, error))?;
    const SNAPSHOT_DOMAIN: &str = "tracedecay.configuration.snapshot.v1";
    let expected_snapshot =
        canonical_sha256(&(SNAPSHOT_DOMAIN, &expected_behavior, &expected_provenance))
            .map_err(|error| reset_error(path, error))?;
    let Some(body) = expected_snapshot.as_str().strip_prefix("sha256:") else {
        return Ok(false);
    };
    if snapshot != format!("{SNAPSHOT_DOMAIN}.{body}")
        || behavior != expected_behavior.as_str()
        || provenance != expected_provenance.as_str()
    {
        return Ok(false);
    }
    if project_id.is_some() {
        return generated_policy(database, expected_revision).map_err(sql_error);
    }
    Ok(true)
}

fn generated_project_binding(
    database: &Connection,
    revision: &str,
    project_id: &str,
    entry: &Value,
    path: &Path,
    project_binding: ProjectBinding,
) -> Result<bool> {
    let project = ProjectId::new(project_id).map_err(|error| reset_error(path, error))?;
    let binding = project_binding(&project).map_err(|error| reset_error(path, error))?;
    let provenance = json!([
        {
            "layer": {"kind": "default"},
            "revision_id": "configuration.registry.default.v1",
            "disposition": "overridden",
            "safe_reason": "higher_precedence_layer",
        },
        {
            "layer": {"kind": "project", "project_id": project_id},
            "revision_id": revision,
            "disposition": "winning",
            "safe_reason": "highest_valid_precedence",
        }
    ]);
    if *entry
        != json!({
            "schema_version": 1,
            "value": {"kind": "source_bindings", "value": [&binding]},
            "provenance": &provenance,
        })
    {
        return Ok(false);
    }
    let projection = canonical_sha256(&(
        "tracedecay.configuration.source-binding-projection.v1",
        &binding,
        provenance,
    ))
    .map_err(|error| reset_error(path, error))?;
    database
        .query_row(
            "SELECT count(*) = 1 AND count(CASE
            WHEN revision_id = ?1 AND binding_id = ?2 AND source_kind = 'cursor'
             AND locator_digest = ?3 AND authority_kind = 'project'
             AND project_id = ?4 AND user_profile_id IS NULL AND provenance_digest = ?5
            THEN 1 END) = 1
         FROM configuration_source_bindings",
            params![
                revision,
                binding.binding_id.as_str(),
                binding.source_locator_digest.as_str(),
                project_id,
                projection.as_str()
            ],
            |row| row.get(0),
        )
        .map_err(|error| reset_error(path, error))
}

fn generated_policy(database: &Connection, revision: &str) -> rusqlite::Result<bool> {
    let policy = database
        .query_row(
            "SELECT json_array(schema_version, topology_policy_digest, placement_kind,
                           default_cross_merge_mode, allow_cross_repository, cleanliness_kind,
                           review_kind, require_fresh_preflight, maximum_preflight_age_seconds,
                           history_rewrite_kind, escalation_kind, automatic_gc_kind,
                           notification_level, hex(sealed_policy_value))
         FROM configuration_topology_policies
         WHERE revision_id = ?1 AND typeof(sealed_policy_value) = 'blob'
           AND (SELECT count(*) FROM configuration_topology_policies) = 1",
            [revision],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(policy) = policy else {
        return Ok(false);
    };
    let refs_count: i64 = database.query_row(
        "SELECT count(*) FROM configuration_topology_protected_refs",
        [],
        |row| row.get(0),
    )?;
    if refs_count != 5 {
        return Ok(false);
    }
    let mut statement = database.prepare(
        "SELECT json_array(rule_ordinal, selector_kind, selector_digest, disposition)
         FROM configuration_topology_protected_refs WHERE revision_id = ?1
         ORDER BY rule_ordinal",
    )?;
    let refs = statement
        .query_map([revision], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if nul_framed_sha256(std::iter::once(&policy).chain(&refs)) != BETA_134_PROJECT_POLICY {
        return Ok(false);
    }
    database.query_row(
        "SELECT count(*) = count(CASE
            WHEN event_id > 0 AND component = 'configuration.runtime-cache'
             AND desired_revision_id = ?1 AND observed_revision_id = ?1 AND last_working_revision_id = ?1
             AND restart_required = 0 AND activation_error_code IS NULL
             AND typeof(occurred_at) = 'integer' AND occurred_at > 0 THEN 1 END)
         FROM configuration_component_activation_events",
        [revision], |row| row.get(0),
    )
}
