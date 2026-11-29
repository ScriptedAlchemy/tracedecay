//! Durable workflow authority over the canonical registered SQL channel.

use std::time::Duration;

use tracedecay_contracts::{
    TaskHandoffAuthorityError, TaskHandoffAuthorityPort, TaskHandoffConsumeOutcome,
    TaskHandoffGrant, TaskHandoffScope, WorkHandoffFrontierV1, WorkflowDefinitionAuthorityError,
    WorkflowDefinitionAuthorityPort, WorkflowDefinitionDisposition,
    WorkflowDefinitionLifecycleCommand, WorkflowDefinitionTransitionOutcome,
    WorkflowEffectAuthorityErrorV1, WorkflowEffectAuthorityPortV1, WorkflowEffectIdentityV1,
    WorkflowEffectJournalRecordV1, WorkflowEffectJournalStateV1, WorkflowEffectOutcomeV1,
    WorkflowEffectPreparedV1, WorkflowEffectProblemV1, WorkflowEffectTerminalV1,
};
use tracedecay_domain::{
    ManifestDigest, UtcMicros, WorkflowDefinition, WorkflowDefinitionId, canonical_sha256,
};

use crate::exact_sql::{
    ExactSqlError, ExactSqlHandle, ExactSqlRows, ExactSqlStatement, ExactSqlValue,
    integer_column as sql_integer, text_column as sql_text,
};
use crate::repository::RetainedExactSqlCapability;
use crate::work::RegisteredWorkQuery;
mod census;
mod disposition;
mod effect_holder;
mod effect_mutation;
pub(crate) mod run_journal;
mod schema;

pub use schema::{
    WORKFLOW_SCHEMA_DEFINITION_DIGEST_V1, WORKFLOW_SCHEMA_IDENTITY_V1, WORKFLOW_SCHEMA_VERSION_V1,
    WORKFLOW_TABLE_CONTRACTS_V1, WorkflowColumnContractV1, WorkflowTableContractV1,
    install_workflow_schema,
};

const WORKFLOW_EFFECT_SELECT: &str = "SELECT identity_digest, state, terminal_payload,
        identity_payload, identity_payload_digest,
        terminal_payload_digest, operation,
        prepared_payload, prepared_payload_digest
 FROM workflow_effect_journal
 WHERE idempotency_key = ?1";

/// Workflow effect/source journals and handoffs on the registered writer.
///
/// Workflow definition topology is owned by the registered graph adapter. The
/// SQL authority retains only immutable source payloads needed to make effect
/// retries deterministic.
#[derive(Clone)]
pub struct WorkflowSqliteAuthority {
    retained: RetainedExactSqlCapability,
}

impl WorkflowSqliteAuthority {
    pub async fn from_retained_exact_sql(
        retained: RetainedExactSqlCapability,
    ) -> Result<Self, WorkflowSqliteAuthorityBuildError> {
        let authority = Self { retained };
        authority
            .read(|authority| {
                // One admission observes one schema generation on one
                // registered reader. Keeping the snapshot local also leaves
                // subsequent attachments responsible for revalidation.
                let snapshot = authority
                    .handle()
                    .begin_read_snapshot(Duration::from_secs(5))
                    .map_err(|_| WorkflowSqliteAuthorityBuildError::Unavailable)?;
                require_workflow_schema(&snapshot)
            })
            .await
            .map_err(|_| WorkflowSqliteAuthorityBuildError::Unavailable)??;
        Ok(authority)
    }

    pub(crate) fn handle(&self) -> &ExactSqlHandle {
        self.retained.handle()
    }

    /// Runs `job` over the Workflow (and Work) ports of storage scoped to one
    /// writer transaction; see [`crate::work::WorkSqliteStorage::transact`].
    pub async fn transact<R, E, F>(&self, job: F) -> Result<Result<R, E>, ExactSqlError>
    where
        F: Fn(crate::work_run_control::WorkSqliteJobStorage<'_>) -> Result<R, E>
            + Send
            + Sync
            + 'static,
        R: Send + 'static,
        E: Send + 'static,
    {
        crate::work::WorkSqliteStorage::from_retained_exact_sql(self.retained.clone())
            .transact(job)
            .await
    }

    /// Runs the synchronous Workflow read `read` on the blocking pool, so the
    /// awaiting task parks no runtime thread.
    pub async fn read<R>(
        &self,
        read: impl FnOnce(&Self) -> R + Send + 'static,
    ) -> Result<R, ExactSqlError>
    where
        R: Send + 'static,
    {
        let authority = self.clone();
        crate::native_runtime::spawn_blocking(move || read(&authority))
            .await
            .map_err(ExactSqlError::ReaderUnavailable)
    }

    /// Whether any effect is still before-effect or in-flight in
    /// `worktree_id`. A read failure stays unavailable to cleanup callers.
    pub fn has_pending_effects(
        &self,
        worktree_id: &tracedecay_domain::WorktreeId,
    ) -> Result<bool, WorkflowEffectAuthorityErrorV1> {
        effect_holder::has_pending_effects(self.handle(), worktree_id)
    }

    pub fn load_definition_source(
        &self,
        definition_id: &tracedecay_domain::WorkflowDefinitionId,
        definition_version: u64,
    ) -> Result<Option<WorkflowDefinition>, WorkflowSqliteAuthorityBuildError> {
        let version = i64::try_from(definition_version)
            .map_err(|_| WorkflowSqliteAuthorityBuildError::Unavailable)?;
        let rows = self
            .handle()
            .query(
                ExactSqlStatement::new(
                    "SELECT payload, payload_digest
                     FROM workflow_definition_source_journal
                     WHERE definition_id = ?1 AND definition_version = ?2"
                        .to_owned(),
                    vec![
                        ExactSqlValue::Text(definition_id.as_str().to_owned()),
                        ExactSqlValue::Integer(version),
                    ],
                )
                .map_err(|_| WorkflowSqliteAuthorityBuildError::Unavailable)?,
                Duration::from_secs(5),
            )
            .map_err(|_| WorkflowSqliteAuthorityBuildError::Unavailable)?;
        let Some(row) = rows.rows.first() else {
            return Ok(None);
        };
        let Some(ExactSqlValue::Text(payload)) = row.values.first() else {
            return Err(WorkflowSqliteAuthorityBuildError::ResetRequired);
        };
        let Some(ExactSqlValue::Text(stored_digest)) = row.values.get(1) else {
            return Err(WorkflowSqliteAuthorityBuildError::ResetRequired);
        };
        let definition: WorkflowDefinition =
            tracedecay_domain::decode_with_canonical_digest(payload, stored_digest)
                .ok_or(WorkflowSqliteAuthorityBuildError::ResetRequired)?;
        if definition.definition_id() != definition_id
            || definition.definition_version() != definition_version
        {
            return Err(WorkflowSqliteAuthorityBuildError::ResetRequired);
        }
        Ok(Some(definition))
    }
}

impl WorkflowDefinitionAuthorityPort for WorkflowSqliteAuthority {
    fn insert(
        &self,
        definition: &WorkflowDefinition,
    ) -> Result<(), WorkflowDefinitionAuthorityError> {
        let version = version_i64(definition.definition_version())
            .map_err(|_| definition_authority_unavailable())?;
        let payload =
            serde_json::to_string(definition).map_err(|_| definition_authority_unavailable())?;
        let digest =
            canonical_sha256(definition).map_err(|_| definition_authority_unavailable())?;
        let transaction = self
            .handle()
            .begin_immediate()
            .map_err(|_| definition_authority_unavailable())?;
        let existing = query_tx(
            &transaction,
            "SELECT payload_digest FROM workflow_definition_source_journal
             WHERE definition_id = ?1 AND definition_version = ?2",
            vec![
                ExactSqlValue::Text(definition.definition_id().as_str().to_owned()),
                ExactSqlValue::Integer(version),
            ],
        )
        .map_err(|_| definition_authority_unavailable())?;
        if let Some(row) = existing.rows.first() {
            let outcome = if sql_text(&row.values, 0) == Some(digest.as_str()) {
                WorkflowDefinitionAuthorityError::AlreadyExists
            } else {
                WorkflowDefinitionAuthorityError::Conflict
            };
            let _ = transaction.rollback();
            return Err(outcome);
        }
        execute_tx(
            &transaction,
            "INSERT INTO workflow_definition_source_journal (
                 definition_id, definition_version, payload, payload_digest
             ) VALUES (?1, ?2, ?3, ?4)",
            vec![
                ExactSqlValue::Text(definition.definition_id().as_str().to_owned()),
                ExactSqlValue::Integer(version),
                ExactSqlValue::Text(payload),
                ExactSqlValue::Text(digest.as_str().to_owned()),
            ],
        )
        .map_err(|_| definition_authority_unavailable())?;
        disposition::seed_candidate_disposition(
            &transaction,
            definition.definition_id(),
            definition.definition_version(),
            UtcMicros(0),
        )
        .map_err(|_| definition_authority_unavailable())?;
        transaction
            .commit()
            .map(|_| ())
            .map_err(|_| definition_authority_unavailable())
    }

    fn load(
        &self,
        definition_id: &WorkflowDefinitionId,
        definition_version: u64,
    ) -> Result<Option<WorkflowDefinition>, WorkflowDefinitionAuthorityError> {
        self.load_definition_source(definition_id, definition_version)
            .map_err(|_| definition_authority_unavailable())
    }

    fn list(
        &self,
        definition_id: Option<&WorkflowDefinitionId>,
    ) -> Result<Vec<WorkflowDefinition>, WorkflowDefinitionAuthorityError> {
        let (sql, values) = match definition_id {
            Some(definition_id) => (
                "SELECT payload, payload_digest
                 FROM workflow_definition_source_journal
                 WHERE definition_id = ?1
                 ORDER BY definition_id, definition_version",
                vec![ExactSqlValue::Text(definition_id.as_str().to_owned())],
            ),
            None => (
                "SELECT payload, payload_digest
                 FROM workflow_definition_source_journal
                 ORDER BY definition_id, definition_version",
                Vec::new(),
            ),
        };
        let rows = self
            .handle()
            .query(
                ExactSqlStatement::new(sql.to_owned(), values)
                    .map_err(|_| definition_authority_unavailable())?,
                Duration::from_secs(5),
            )
            .map_err(|_| definition_authority_unavailable())?;
        rows.rows.iter().map(decode_definition_source_row).collect()
    }

    fn load_disposition(
        &self,
        definition_id: &WorkflowDefinitionId,
        definition_version: u64,
    ) -> Result<Option<WorkflowDefinitionDisposition>, WorkflowDefinitionAuthorityError> {
        disposition::load_disposition_tx(self.handle(), definition_id, definition_version)
            .map_err(|_| definition_authority_unavailable())
    }

    #[tracing::instrument(
        name = "rusqlite_runtime.workflow.transition",
        level = "trace",
        skip_all
    )]
    fn transition(
        &self,
        command: &WorkflowDefinitionLifecycleCommand,
    ) -> Result<WorkflowDefinitionTransitionOutcome, WorkflowDefinitionAuthorityError> {
        let transaction = self
            .handle()
            .begin_immediate()
            .map_err(|_| definition_authority_unavailable())?;
        let outcome = match disposition::apply_lifecycle_transition(&transaction, command) {
            Ok(outcome) => outcome,
            Err(_) => {
                let _ = transaction.rollback();
                return Err(definition_authority_unavailable());
            }
        };
        transaction
            .commit()
            .map_err(|_| definition_authority_unavailable())?;
        Ok(outcome)
    }
}

fn decode_definition_source_row(
    row: &crate::exact_sql::ExactSqlRow,
) -> Result<WorkflowDefinition, WorkflowDefinitionAuthorityError> {
    let Some(ExactSqlValue::Text(payload)) = row.values.first() else {
        return Err(definition_authority_unavailable());
    };
    let Some(ExactSqlValue::Text(stored_digest)) = row.values.get(1) else {
        return Err(definition_authority_unavailable());
    };
    tracedecay_domain::decode_with_canonical_digest(payload, stored_digest)
        .ok_or_else(definition_authority_unavailable)
}

fn definition_authority_unavailable() -> WorkflowDefinitionAuthorityError {
    WorkflowDefinitionAuthorityError::Unavailable(
        "workflow definition source journal is unavailable".to_owned(),
    )
}

/// Construction failure for the durable workflow authority.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkflowSqliteAuthorityBuildError {
    ResetRequired,
    Unavailable,
}

pub(crate) fn require_workflow_schema(
    source: &impl RegisteredWorkQuery,
) -> Result<(), WorkflowSqliteAuthorityBuildError> {
    let table_parameters = WORKFLOW_TABLE_CONTRACTS_V1
        .iter()
        .enumerate()
        .map(|(index, _)| format!("?{}", index + 1))
        .collect::<Vec<_>>()
        .join(", ");
    let table_names = WORKFLOW_TABLE_CONTRACTS_V1
        .iter()
        .map(|table| ExactSqlValue::Text(table.name.to_owned()))
        .collect::<Vec<_>>();
    let rows = source
        .work_query(
            ExactSqlStatement::new(
                format!(
                    "SELECT name, sql FROM sqlite_master
                     WHERE type = 'table'
                       AND name IN ({table_parameters})
                     ORDER BY name"
                ),
                table_names.clone(),
            )
            .map_err(|_| WorkflowSqliteAuthorityBuildError::Unavailable)?,
        )
        .map_err(|_| WorkflowSqliteAuthorityBuildError::Unavailable)?;
    let actual = rows
        .rows
        .iter()
        .filter_map(|row| match row.values.first() {
            Some(ExactSqlValue::Text(name)) => match row.values.get(1) {
                Some(ExactSqlValue::Text(sql)) => Some((name.as_str(), sql.as_str())),
                _ => None,
            },
            _ => None,
        })
        .collect::<Vec<_>>();
    if actual
        != WORKFLOW_TABLE_CONTRACTS_V1
            .iter()
            .map(|table| (table.name, table.sql))
            .collect::<Vec<_>>()
    {
        return Err(WorkflowSqliteAuthorityBuildError::ResetRequired);
    }
    let schema = source
        .work_query(
            ExactSqlStatement::new(
                "SELECT singleton, schema_version, definition_digest FROM workflow_schema
                 ORDER BY singleton"
                    .to_owned(),
                Vec::new(),
            )
            .map_err(|_| WorkflowSqliteAuthorityBuildError::Unavailable)?,
        )
        .map_err(|_| WorkflowSqliteAuthorityBuildError::Unavailable)?;
    let valid_schema = schema.rows.len() == 1
        && schema.rows.first().is_some_and(|row| {
            matches!(row.values.first(), Some(ExactSqlValue::Integer(1)))
                && matches!(
                    row.values.get(1),
                    Some(ExactSqlValue::Integer(WORKFLOW_SCHEMA_VERSION_V1))
                )
                && matches!(
                    row.values.get(2),
                    Some(ExactSqlValue::Text(digest))
                        if digest == WORKFLOW_SCHEMA_DEFINITION_DIGEST_V1
                )
        });
    if !valid_schema {
        return Err(WorkflowSqliteAuthorityBuildError::ResetRequired);
    }
    // Read every owned table's ordered columns together, using the same
    // canonical contracts as the definition check. Recovery and run-control
    // reads need full validation without a round trip per table.
    let columns = source
        .work_query(
            ExactSqlStatement::new(
                format!(
                    "SELECT tables.name, columns.name, columns.type,
                            columns.\"notnull\", columns.pk
                     FROM sqlite_master AS tables
                     JOIN pragma_table_info(tables.name) AS columns
                     WHERE tables.type = 'table' AND tables.name IN ({table_parameters})
                     ORDER BY tables.name, columns.cid"
                ),
                table_names,
            )
            .map_err(|_| WorkflowSqliteAuthorityBuildError::Unavailable)?,
        )
        .map_err(|_| WorkflowSqliteAuthorityBuildError::Unavailable)?;
    let actual_columns = columns.rows.iter().map(|row| match row.values.as_slice() {
        [
            ExactSqlValue::Text(table),
            ExactSqlValue::Text(name),
            ExactSqlValue::Text(sql_type),
            ExactSqlValue::Integer(not_null),
            ExactSqlValue::Integer(primary_key),
        ] => Some((
            table.as_str(),
            name.as_str(),
            sql_type.as_str(),
            *not_null,
            *primary_key,
        )),
        _ => None,
    });
    let expected_columns = WORKFLOW_TABLE_CONTRACTS_V1.iter().flat_map(|table| {
        table.columns.iter().map(move |column| {
            (
                table.name,
                column.name,
                column.sql_type,
                column.not_null,
                column.primary_key,
            )
        })
    });
    if actual_columns.eq(expected_columns.map(Some)) {
        Ok(())
    } else {
        Err(WorkflowSqliteAuthorityBuildError::ResetRequired)
    }
}

fn handoff_unavailable(error: ExactSqlError) -> TaskHandoffAuthorityError {
    TaskHandoffAuthorityError::Unavailable(format!(
        "workflow handoff authority unavailable: {error}"
    ))
}

fn handoff_codec_unavailable() -> TaskHandoffAuthorityError {
    TaskHandoffAuthorityError::Unavailable("workflow handoff authority unavailable".to_owned())
}

fn workflow_effect_unavailable(error: ExactSqlError) -> WorkflowEffectAuthorityErrorV1 {
    WorkflowEffectAuthorityErrorV1::Unavailable(format!(
        "registered workflow effect storage unavailable: {error}"
    ))
}

fn workflow_effect_codec_unavailable() -> WorkflowEffectAuthorityErrorV1 {
    WorkflowEffectAuthorityErrorV1::Unavailable(
        "registered workflow effect receipt unavailable".to_owned(),
    )
}

pub(crate) fn statement(
    sql: &str,
    params: Vec<ExactSqlValue>,
) -> Result<ExactSqlStatement, ExactSqlError> {
    ExactSqlStatement::new(sql.to_owned(), params)
}

fn version_i64(version: u64) -> Result<i64, ()> {
    i64::try_from(version).map_err(|_| ())
}

fn definition_digest(definition: &WorkflowDefinition) -> Result<ManifestDigest, ()> {
    canonical_sha256(definition).map_err(|_| ())
}

fn encode_definition(definition: &WorkflowDefinition) -> Result<String, ()> {
    serde_json::to_string(definition).map_err(|_| ())
}

fn encode_json<T: serde::Serialize>(value: &T) -> Result<String, ()> {
    crate::exact_sql::encode_json(value, |_| ())
}

fn decode_json<T: serde::de::DeserializeOwned>(payload: &str) -> Result<T, ()> {
    crate::exact_sql::decode_json(payload, |_| ())
}

pub(crate) fn query_tx(
    transaction: &impl crate::work::RegisteredWorkQuery,
    sql: &str,
    params: Vec<ExactSqlValue>,
) -> Result<ExactSqlRows, ExactSqlError> {
    transaction.work_query(statement(sql, params)?)
}

pub(crate) fn execute_tx(
    transaction: &impl crate::work::RegisteredWorkWrite,
    sql: &str,
    params: Vec<ExactSqlValue>,
) -> Result<(), ExactSqlError> {
    transaction
        .work_execute(statement(sql, params)?)
        .map(|_| ())
}

fn execute_tx_changed(
    transaction: &impl crate::work::RegisteredWorkWrite,
    sql: &str,
    params: Vec<ExactSqlValue>,
) -> Result<usize, ExactSqlError> {
    transaction
        .work_execute(statement(sql, params)?)
        .map(|result| result.changed_rows)
}

impl TaskHandoffAuthorityPort for WorkflowSqliteAuthority {
    #[tracing::instrument(
        name = "rusqlite_runtime.workflow.handoff_issue",
        level = "trace",
        skip_all
    )]
    fn issue(&self, grant: &TaskHandoffGrant) -> Result<(), TaskHandoffAuthorityError> {
        let scope_payload = encode_json(grant.scope()).map_err(|_| handoff_codec_unavailable())?;
        let frontier_payload =
            encode_json(grant.frontier()).map_err(|_| handoff_codec_unavailable())?;
        let transaction = self
            .handle()
            .begin_immediate()
            .map_err(handoff_unavailable)?;
        let existing = query_tx(
            &transaction,
            "SELECT 1 FROM workflow_handoffs WHERE token_digest = ?1",
            vec![ExactSqlValue::Text(
                grant.token_digest().as_str().to_owned(),
            )],
        )
        .map_err(handoff_unavailable)?;
        if !existing.rows.is_empty() {
            let _ = transaction.rollback();
            return Err(TaskHandoffAuthorityError::Conflict);
        }
        execute_tx(
            &transaction,
            "INSERT INTO workflow_handoffs (
                 token_digest, scope_payload, issued_at, expires_at, consumed,
                 frontier_payload, frontier_digest
             ) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6)",
            vec![
                ExactSqlValue::Text(grant.token_digest().as_str().to_owned()),
                ExactSqlValue::Text(scope_payload),
                ExactSqlValue::Integer(grant.issued_at().0),
                ExactSqlValue::Integer(grant.expires_at().0),
                ExactSqlValue::Text(frontier_payload),
                ExactSqlValue::Text(grant.frontier_digest().as_str().to_owned()),
            ],
        )
        .map_err(handoff_unavailable)?;
        transaction
            .commit()
            .map(|_| ())
            .map_err(handoff_unavailable)
    }

    #[tracing::instrument(
        name = "rusqlite_runtime.workflow.handoff_consume",
        level = "trace",
        skip_all
    )]
    fn consume(
        &self,
        token_digest: &ManifestDigest,
        expected_scope: &TaskHandoffScope,
        consumed_at: UtcMicros,
    ) -> Result<TaskHandoffConsumeOutcome, TaskHandoffAuthorityError> {
        let transaction = self
            .handle()
            .begin_immediate()
            .map_err(handoff_unavailable)?;
        let rows = query_tx(
            &transaction,
            "SELECT scope_payload, expires_at, consumed, frontier_payload FROM workflow_handoffs
             WHERE token_digest = ?1",
            vec![ExactSqlValue::Text(token_digest.as_str().to_owned())],
        )
        .map_err(handoff_unavailable)?;
        let Some(row) = rows.rows.first() else {
            let _ = transaction.rollback();
            return Ok(TaskHandoffConsumeOutcome::Missing);
        };
        let scope_payload = sql_text(&row.values, 0).ok_or_else(handoff_codec_unavailable)?;
        let scope: TaskHandoffScope =
            decode_json(scope_payload).map_err(|_| handoff_codec_unavailable())?;
        if &scope != expected_scope {
            let _ = transaction.rollback();
            return Ok(TaskHandoffConsumeOutcome::ScopeMismatch);
        }
        let expires_at = sql_integer(&row.values, 1).ok_or_else(handoff_codec_unavailable)?;
        if consumed_at.0 >= expires_at {
            let _ = transaction.rollback();
            return Ok(TaskHandoffConsumeOutcome::Expired);
        }
        let consumed = sql_integer(&row.values, 2).ok_or_else(handoff_codec_unavailable)?;
        if consumed != 0 {
            let _ = transaction.rollback();
            return Ok(TaskHandoffConsumeOutcome::Replay);
        }
        let frontier_payload = sql_text(&row.values, 3).ok_or_else(handoff_codec_unavailable)?;
        let frontier: WorkHandoffFrontierV1 =
            decode_json(frontier_payload).map_err(|_| handoff_codec_unavailable())?;
        execute_tx(
            &transaction,
            "UPDATE workflow_handoffs SET consumed = 1 WHERE token_digest = ?1 AND consumed = 0",
            vec![ExactSqlValue::Text(token_digest.as_str().to_owned())],
        )
        .map_err(handoff_unavailable)?;
        transaction
            .commit()
            .map(|_| TaskHandoffConsumeOutcome::Consumed {
                frontier: Box::new(frontier),
            })
            .map_err(handoff_unavailable)
    }
}

impl WorkflowEffectAuthorityPortV1 for crate::work_run_control::WorkSqliteJobStorage<'_> {
    fn has_pending_effects(
        &self,
        worktree_id: &tracedecay_domain::WorktreeId,
    ) -> Result<bool, WorkflowEffectAuthorityErrorV1> {
        effect_holder::has_pending_effects(self.transaction, worktree_id)
    }

    #[tracing::instrument(
        name = "rusqlite_runtime.workflow.reserve_effect",
        level = "trace",
        skip_all
    )]
    fn reserve_effect(
        &self,
        identity: &WorkflowEffectIdentityV1,
        prepared: &WorkflowEffectPreparedV1,
    ) -> Result<WorkflowEffectJournalRecordV1, WorkflowEffectAuthorityErrorV1> {
        let transaction = self.transaction;
        if prepared.input_digest() != identity.input_digest()
            || prepared
                .operation()
                .is_some_and(|operation| operation != identity.operation())
        {
            return Err(WorkflowEffectAuthorityErrorV1::IdentityConflict);
        }
        let identity_digest = identity
            .identity_digest()
            .map_err(|_| workflow_effect_codec_unavailable())?;
        let identity_payload =
            encode_json(identity).map_err(|_| workflow_effect_codec_unavailable())?;
        let identity_payload_digest = identity
            .payload_digest()
            .map_err(|_| workflow_effect_codec_unavailable())?;
        let prepared_payload =
            encode_json(prepared).map_err(|_| workflow_effect_codec_unavailable())?;
        let prepared_payload_digest = prepared
            .payload_digest()
            .map_err(|_| workflow_effect_codec_unavailable())?;
        let existing = query_tx(
            transaction,
            WORKFLOW_EFFECT_SELECT,
            vec![ExactSqlValue::Text(
                identity.idempotency_key().as_str().to_owned(),
            )],
        )
        .map_err(workflow_effect_unavailable)?;
        if let Some(row) = existing.rows.first() {
            let persisted_digest =
                sql_text(&row.values, 0).ok_or_else(workflow_effect_codec_unavailable)?;
            if persisted_digest != identity_digest.as_str() {
                return Err(WorkflowEffectAuthorityErrorV1::IdentityConflict);
            }
            let persisted_identity = decode_workflow_effect_identity(&row.values)?;
            if persisted_identity
                .identity_digest()
                .map_err(|_| workflow_effect_codec_unavailable())?
                != identity_digest
            {
                return Err(WorkflowEffectAuthorityErrorV1::IdentityConflict);
            }
            let persisted_prepared = decode_workflow_effect_preparation(&row.values)?;
            if persisted_prepared.input_digest() != persisted_identity.input_digest()
                || persisted_prepared
                    .operation()
                    .is_some_and(|operation| operation != persisted_identity.operation())
            {
                return Err(WorkflowEffectAuthorityErrorV1::IdentityConflict);
            }
            let record = decode_workflow_effect_record(&row.values)?;
            if let Some(terminal) = record.terminal() {
                terminal
                    .identity()
                    .validate()
                    .map_err(|_| workflow_effect_codec_unavailable())?;
                if terminal
                    .identity()
                    .identity_digest()
                    .map_err(|_| workflow_effect_codec_unavailable())?
                    != identity_digest
                {
                    return Err(WorkflowEffectAuthorityErrorV1::IdentityConflict);
                }
            }
            return Ok(record);
        }
        execute_tx(
            transaction,
            "INSERT INTO workflow_effect_journal (
                 idempotency_key, identity_digest, identity_payload,
                 identity_payload_digest, prepared_payload,
                 prepared_payload_digest, operation, state, terminal_payload,
                 terminal_payload_digest, created_at, updated_at
             ) VALUES (
                 ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                 'before_effect', NULL, NULL, ?8, ?8
             )",
            vec![
                ExactSqlValue::Text(identity.idempotency_key().as_str().to_owned()),
                ExactSqlValue::Text(identity_digest.as_str().to_owned()),
                ExactSqlValue::Text(identity_payload),
                ExactSqlValue::Text(identity_payload_digest.as_str().to_owned()),
                ExactSqlValue::Text(prepared_payload),
                ExactSqlValue::Text(prepared_payload_digest.as_str().to_owned()),
                ExactSqlValue::Text(identity.operation().as_str().to_owned()),
                ExactSqlValue::Integer(identity.started_at().0),
            ],
        )
        .map_err(workflow_effect_unavailable)?;
        Ok(WorkflowEffectJournalRecordV1::before_effect())
    }

    fn execute_effect(
        &self,
        identity: &WorkflowEffectIdentityV1,
        prepared: &WorkflowEffectPreparedV1,
        ended_at: UtcMicros,
    ) -> Result<WorkflowEffectJournalRecordV1, WorkflowEffectAuthorityErrorV1> {
        let transaction = self.transaction;
        let reserved = self.reserve_effect(identity, prepared)?;
        if reserved.terminal().is_some() {
            return reconcile_workflow_effect(transaction, identity, reserved);
        }
        let identity_digest = identity
            .identity_digest()
            .map_err(|_| workflow_effect_codec_unavailable())?;
        let current = query_tx(
            transaction,
            WORKFLOW_EFFECT_SELECT,
            vec![ExactSqlValue::Text(
                identity.idempotency_key().as_str().to_owned(),
            )],
        )
        .map_err(workflow_effect_unavailable)?;
        let row = current
            .rows
            .first()
            .ok_or_else(workflow_effect_codec_unavailable)?;
        if sql_text(&row.values, 0) != Some(identity_digest.as_str()) {
            return Err(WorkflowEffectAuthorityErrorV1::IdentityConflict);
        }
        let persisted_identity = decode_workflow_effect_identity(&row.values)?;
        if persisted_identity
            .identity_digest()
            .map_err(|_| workflow_effect_codec_unavailable())?
            != identity_digest
        {
            return Err(WorkflowEffectAuthorityErrorV1::IdentityConflict);
        }
        let persisted_prepared = decode_workflow_effect_preparation(&row.values)?;
        if persisted_prepared.input_digest() != persisted_identity.input_digest()
            || persisted_prepared
                .operation()
                .is_some_and(|operation| operation != persisted_identity.operation())
        {
            return Err(WorkflowEffectAuthorityErrorV1::IdentityConflict);
        }
        let current_record = decode_workflow_effect_record(&row.values)?;
        if current_record.terminal().is_some() {
            return reconcile_workflow_effect(transaction, identity, current_record);
        }
        let claimed = execute_tx_changed(
            transaction,
            "UPDATE workflow_effect_journal
             SET state = 'in_flight', updated_at = ?2
             WHERE idempotency_key = ?1
               AND state IN ('before_effect', 'in_flight')
               AND terminal_payload IS NULL",
            vec![
                ExactSqlValue::Text(identity.idempotency_key().as_str().to_owned()),
                ExactSqlValue::Integer(ended_at.0),
            ],
        )
        .map_err(workflow_effect_unavailable)?;
        if claimed != 1 {
            return Err(WorkflowEffectAuthorityErrorV1::InvalidTransition);
        }
        let outcome = if persisted_identity.deadline().is_elapsed_at(ended_at) {
            WorkflowEffectOutcomeV1::Problem(WorkflowEffectProblemV1::TimedOut)
        } else {
            effect_mutation::apply_workflow_effect(transaction, &persisted_prepared, ended_at)?
        };
        let terminal = WorkflowEffectTerminalV1::new(persisted_identity, ended_at, outcome)?;
        let terminal_payload =
            encode_json(&terminal).map_err(|_| workflow_effect_codec_unavailable())?;
        let terminal_payload_digest =
            canonical_sha256(&("tracedecay.runtime.workflow-effect-terminal.v1", &terminal))
                .map_err(|_| workflow_effect_codec_unavailable())?;
        let committed = execute_tx_changed(
            transaction,
            "UPDATE workflow_effect_journal
             SET state = 'committed', terminal_payload = ?2,
                 terminal_payload_digest = ?3, updated_at = ?4
             WHERE idempotency_key = ?1
               AND state = 'in_flight'
               AND terminal_payload IS NULL",
            vec![
                ExactSqlValue::Text(identity.idempotency_key().as_str().to_owned()),
                ExactSqlValue::Text(terminal_payload),
                ExactSqlValue::Text(terminal_payload_digest.as_str().to_owned()),
                ExactSqlValue::Integer(ended_at.0),
            ],
        )
        .map_err(workflow_effect_unavailable)?;
        if committed != 1 {
            return Err(WorkflowEffectAuthorityErrorV1::InvalidTransition);
        }
        reconcile_workflow_effect(
            transaction,
            identity,
            WorkflowEffectJournalRecordV1::with_terminal(
                WorkflowEffectJournalStateV1::Committed,
                terminal,
            )?,
        )
    }
}

fn decode_workflow_effect_state(
    value: &str,
) -> Result<WorkflowEffectJournalStateV1, WorkflowEffectAuthorityErrorV1> {
    match value {
        "before_effect" => Ok(WorkflowEffectJournalStateV1::BeforeEffect),
        "in_flight" => Ok(WorkflowEffectJournalStateV1::InFlight),
        "committed" => Ok(WorkflowEffectJournalStateV1::Committed),
        "reconciled" => Ok(WorkflowEffectJournalStateV1::Reconciled),
        _ => Err(workflow_effect_codec_unavailable()),
    }
}

fn decode_workflow_effect_record(
    values: &[ExactSqlValue],
) -> Result<WorkflowEffectJournalRecordV1, WorkflowEffectAuthorityErrorV1> {
    let state = decode_workflow_effect_state(
        sql_text(values, 1).ok_or_else(workflow_effect_codec_unavailable)?,
    )?;
    match values.get(2) {
        Some(ExactSqlValue::Text(payload)) => {
            let expected_digest =
                sql_text(values, 5).ok_or_else(workflow_effect_codec_unavailable)?;
            let terminal: WorkflowEffectTerminalV1 =
                decode_json(payload).map_err(|_| WorkflowEffectAuthorityErrorV1::ResetRequired)?;
            terminal
                .validate()
                .map_err(|_| workflow_effect_codec_unavailable())?;
            if canonical_sha256(&("tracedecay.runtime.workflow-effect-terminal.v1", &terminal))
                .map_err(|_| workflow_effect_codec_unavailable())?
                .as_str()
                != expected_digest
            {
                return Err(workflow_effect_codec_unavailable());
            }
            WorkflowEffectJournalRecordV1::with_terminal(state, terminal)
        }
        Some(ExactSqlValue::Null)
            if matches!(
                state,
                WorkflowEffectJournalStateV1::BeforeEffect | WorkflowEffectJournalStateV1::InFlight
            ) && matches!(values.get(5), Some(ExactSqlValue::Null)) =>
        {
            WorkflowEffectJournalRecordV1::pending(state)
        }
        _ => Err(workflow_effect_codec_unavailable()),
    }
}

fn decode_workflow_effect_identity(
    values: &[ExactSqlValue],
) -> Result<WorkflowEffectIdentityV1, WorkflowEffectAuthorityErrorV1> {
    let payload = sql_text(values, 3).ok_or_else(workflow_effect_codec_unavailable)?;
    let expected_digest = sql_text(values, 4).ok_or_else(workflow_effect_codec_unavailable)?;
    let identity: WorkflowEffectIdentityV1 =
        decode_json(payload).map_err(|_| WorkflowEffectAuthorityErrorV1::ResetRequired)?;
    identity
        .validate()
        .map_err(|_| workflow_effect_codec_unavailable())?;
    if identity
        .payload_digest()
        .map_err(|_| workflow_effect_codec_unavailable())?
        .as_str()
        != expected_digest
    {
        return Err(workflow_effect_codec_unavailable());
    }
    if sql_text(values, 6) != Some(identity.operation().as_str()) {
        return Err(workflow_effect_codec_unavailable());
    }
    Ok(identity)
}

fn decode_workflow_effect_preparation(
    values: &[ExactSqlValue],
) -> Result<WorkflowEffectPreparedV1, WorkflowEffectAuthorityErrorV1> {
    let payload = sql_text(values, 7).ok_or_else(workflow_effect_codec_unavailable)?;
    let expected_digest = sql_text(values, 8).ok_or_else(workflow_effect_codec_unavailable)?;
    let prepared: WorkflowEffectPreparedV1 =
        decode_json(payload).map_err(|_| WorkflowEffectAuthorityErrorV1::ResetRequired)?;
    if prepared
        .payload_digest()
        .map_err(|_| workflow_effect_codec_unavailable())?
        .as_str()
        != expected_digest
    {
        return Err(workflow_effect_codec_unavailable());
    }
    Ok(prepared)
}

fn reconcile_workflow_effect(
    transaction: &impl crate::work::RegisteredWorkWrite,
    identity: &WorkflowEffectIdentityV1,
    record: WorkflowEffectJournalRecordV1,
) -> Result<WorkflowEffectJournalRecordV1, WorkflowEffectAuthorityErrorV1> {
    if record.state() == WorkflowEffectJournalStateV1::Reconciled {
        return Ok(record);
    }
    if record.state() != WorkflowEffectJournalStateV1::Committed {
        return Err(WorkflowEffectAuthorityErrorV1::InvalidTransition);
    }
    let terminal = record
        .terminal()
        .cloned()
        .ok_or(WorkflowEffectAuthorityErrorV1::InvalidTransition)?;
    let changed = execute_tx_changed(
        transaction,
        "UPDATE workflow_effect_journal
         SET state = 'reconciled', updated_at = ?2
         WHERE idempotency_key = ?1 AND state = 'committed'",
        vec![
            ExactSqlValue::Text(identity.idempotency_key().as_str().to_owned()),
            ExactSqlValue::Integer(terminal.ended_at().0),
        ],
    )
    .map_err(workflow_effect_unavailable)?;
    if changed == 0 {
        let current = query_tx(
            transaction,
            WORKFLOW_EFFECT_SELECT,
            vec![ExactSqlValue::Text(
                identity.idempotency_key().as_str().to_owned(),
            )],
        )
        .map_err(workflow_effect_unavailable)?;
        let row = current
            .rows
            .first()
            .ok_or_else(workflow_effect_codec_unavailable)?;
        let identity_digest = identity
            .identity_digest()
            .map_err(|_| workflow_effect_codec_unavailable())?;
        let persisted_identity = decode_workflow_effect_identity(&row.values)?;
        if sql_text(&row.values, 0) != Some(identity_digest.as_str())
            || persisted_identity
                .identity_digest()
                .map_err(|_| workflow_effect_codec_unavailable())?
                != identity_digest
        {
            return Err(WorkflowEffectAuthorityErrorV1::IdentityConflict);
        }
        let persisted_prepared = decode_workflow_effect_preparation(&row.values)?;
        if persisted_prepared.input_digest() != persisted_identity.input_digest()
            || persisted_prepared
                .operation()
                .is_some_and(|operation| operation != persisted_identity.operation())
        {
            return Err(WorkflowEffectAuthorityErrorV1::IdentityConflict);
        }
        let current_record = decode_workflow_effect_record(&row.values)?;
        if current_record.state() != WorkflowEffectJournalStateV1::Reconciled
            || current_record.terminal() != Some(&terminal)
        {
            return Err(WorkflowEffectAuthorityErrorV1::InvalidTransition);
        }
        return Ok(current_record);
    }
    if changed != 1 {
        return Err(WorkflowEffectAuthorityErrorV1::InvalidTransition);
    }
    WorkflowEffectJournalRecordV1::with_terminal(WorkflowEffectJournalStateV1::Reconciled, terminal)
}
