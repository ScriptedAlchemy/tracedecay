use std::collections::{BTreeSet, HashMap};

use futures_util::future::try_join_all;
use tracedecay_domain::DurableObservationV1;
use tracedecay_privacy::sanitize_lcm_payload_text;
use tracedecay_store::{
    ObservationProjection, ProjectionSkipReason, ProjectionStoreError,
    SESSION_MESSAGE_PROJECTOR_VERSION, SessionMessageProjection, WorkflowFactProjection,
};

use crate::observation_projection::state::canonical_message_location;
use crate::observation_projection::{ProjectionOutputAuthority, ProjectionRowsBatch};

use tracedecay_runtime_core::db::engine::{Executor, QueryExecutor, params};

use super::projection_repair::{
    AdmittedRendering, ProjectionRepairLedger, admit_provenance_row, disagreement,
};
use super::rows::{audit_read_error, authority_violation, decode_authority_observation};
use super::{AUDIT_PAGE_ROWS, OBSERVATION_AUDIT_PAGE_ROWS, projection_checkpoint};
const AUDIT_NAME: &str = "observation-authority";

// Storage locations were added without changing immutable output digests.
const AUDIT_VERSION: i64 = 3;
pub(super) const MAX_BOUNDED_AUDIT_PASSES: i64 = 64;
const DETAILED_AUDIT_CONCURRENCY: usize = 32;
const OBSERVATION_READS_PER_PROJECTION_PAGE: i64 = 2;
const PROJECTION_PAGE_ROWS: i64 =
    OBSERVATION_READS_PER_PROJECTION_PAGE * OBSERVATION_AUDIT_PAGE_ROWS;

#[derive(Clone, Copy, Default)]
pub(super) struct AuditCheckpoint {
    pub(super) receipt_rowid: i64,
    pub(super) observation_sequence: i64,
    pub(super) source_cursor_rowid: i64,
    pub(super) source_advance_rowid: i64,
    pub(super) provenance_rowid: i64,
    pub(super) disposition_rowid: i64,
    pub(super) alias_rowid: i64,
    pub(super) projection_checkpoint: i64,
    pub(super) bounded_passes_since_exhaustive: i64,
}

pub(super) struct AuditProgress {
    pub(super) checkpoint: AuditCheckpoint,
    pub(super) receipts_audited: i64,
    pub(super) observations_audited: i64,
    pub(super) provenance_audited: i64,
    pub(super) dispositions_audited: i64,
    pub(super) aliases_audited: i64,
}

pub(super) async fn ensure_audit_checkpoint_schema(
    conn: &impl Executor,
) -> tracedecay_domain::errors::Result<()> {
    validate_existing_audit_checkpoint_baseline(conn).await?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS authority_audit_checkpoints (
            audit_name TEXT PRIMARY KEY,
            audit_version INTEGER NOT NULL,
            receipt_rowid INTEGER NOT NULL,
            observation_sequence INTEGER NOT NULL,
            source_cursor_rowid INTEGER NOT NULL DEFAULT 0,
            source_advance_rowid INTEGER NOT NULL DEFAULT 0,
            provenance_rowid INTEGER NOT NULL,
            disposition_rowid INTEGER NOT NULL,
            alias_rowid INTEGER NOT NULL,
            projection_checkpoint INTEGER NOT NULL,
            last_receipts_audited INTEGER NOT NULL,
            last_observations_audited INTEGER NOT NULL,
            last_provenance_audited INTEGER NOT NULL,
            last_dispositions_audited INTEGER NOT NULL,
            last_aliases_audited INTEGER NOT NULL,
            bounded_passes_since_exhaustive INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS authority_foreign_key_audit_progress (
            audit_name TEXT PRIMARY KEY,
            last_table TEXT NOT NULL
        );",
    )
    .await
    .map_err(audit_read_error)?;
    let mut rows = conn
        .query(
            "SELECT 1 FROM pragma_table_xinfo('authority_audit_checkpoints')
             WHERE name = 'bounded_passes_since_exhaustive'",
            (),
        )
        .await
        .map_err(audit_read_error)?;
    let has_bounded_passes = rows.next().await.map_err(audit_read_error)?.is_some();
    drop(rows);
    if !has_bounded_passes {
        conn.execute(
            "ALTER TABLE authority_audit_checkpoints
             ADD COLUMN bounded_passes_since_exhaustive INTEGER NOT NULL DEFAULT 0",
            (),
        )
        .await
        .map_err(audit_read_error)?;
    }
    let mut rows = conn
        .query(
            "SELECT name FROM pragma_table_xinfo('authority_audit_checkpoints')
             WHERE name IN ('source_cursor_rowid', 'source_advance_rowid')",
            (),
        )
        .await
        .map_err(audit_read_error)?;
    let mut has_source_cursor_rowid = false;
    let mut has_source_advance_rowid = false;
    while let Some(row) = rows.next().await.map_err(audit_read_error)? {
        match row.get::<String>(0).map_err(audit_read_error)?.as_str() {
            "source_cursor_rowid" => has_source_cursor_rowid = true,
            "source_advance_rowid" => has_source_advance_rowid = true,
            _ => {}
        }
    }
    drop(rows);
    if !has_source_cursor_rowid {
        conn.execute(
            "ALTER TABLE authority_audit_checkpoints
             ADD COLUMN source_cursor_rowid INTEGER NOT NULL DEFAULT 0",
            (),
        )
        .await
        .map_err(audit_read_error)?;
    }
    if !has_source_advance_rowid {
        conn.execute(
            "ALTER TABLE authority_audit_checkpoints
             ADD COLUMN source_advance_rowid INTEGER NOT NULL DEFAULT 0",
            (),
        )
        .await
        .map_err(audit_read_error)?;
    }
    Ok(())
}

async fn validate_existing_audit_checkpoint_baseline(
    conn: &impl QueryExecutor,
) -> tracedecay_domain::errors::Result<()> {
    let mut rows = conn
        .query(
            "SELECT COUNT(*) FROM sqlite_schema
             WHERE type = 'table' AND name = 'authority_audit_checkpoints'",
            (),
        )
        .await
        .map_err(audit_read_error)?;
    let exists = rows
        .next()
        .await
        .map_err(audit_read_error)?
        .ok_or_else(|| authority_violation("audit checkpoint catalog query returned no row"))?
        .get::<i64>(0)
        .map_err(audit_read_error)?
        != 0;
    drop(rows);
    if !exists {
        return Ok(());
    }

    const REQUIRED_BASELINE_COLUMNS: i64 = 13;
    let mut rows = conn
        .query(
            "SELECT COUNT(*) FROM pragma_table_xinfo('authority_audit_checkpoints')
             WHERE name IN (
                'audit_name', 'audit_version', 'receipt_rowid',
                'observation_sequence', 'provenance_rowid', 'disposition_rowid',
                'alias_rowid', 'projection_checkpoint', 'last_receipts_audited',
                'last_observations_audited', 'last_provenance_audited',
                'last_dispositions_audited', 'last_aliases_audited'
             )",
            (),
        )
        .await
        .map_err(audit_read_error)?;
    let found = rows
        .next()
        .await
        .map_err(audit_read_error)?
        .ok_or_else(|| authority_violation("audit checkpoint shape query returned no row"))?
        .get::<i64>(0)
        .map_err(audit_read_error)?;
    if found != REQUIRED_BASELINE_COLUMNS {
        return Err(authority_violation(
            "authority audit checkpoint table is missing required baseline columns",
        ));
    }
    Ok(())
}

pub(super) async fn read_audit_checkpoint(
    conn: &impl QueryExecutor,
) -> tracedecay_domain::errors::Result<Option<AuditCheckpoint>> {
    let mut rows = conn
        .query(
            "SELECT receipt_rowid, observation_sequence,
                    source_cursor_rowid, source_advance_rowid,
                    provenance_rowid, disposition_rowid, alias_rowid, projection_checkpoint,
                    bounded_passes_since_exhaustive
             FROM authority_audit_checkpoints
             WHERE audit_name = ?1 AND audit_version = ?2",
            params![AUDIT_NAME, AUDIT_VERSION],
        )
        .await
        .map_err(audit_read_error)?;
    let Some(row) = rows.next().await.map_err(audit_read_error)? else {
        return Ok(None);
    };
    Ok(Some(AuditCheckpoint {
        receipt_rowid: row.get(0).map_err(audit_read_error)?,
        observation_sequence: row.get(1).map_err(audit_read_error)?,
        source_cursor_rowid: row.get(2).map_err(audit_read_error)?,
        source_advance_rowid: row.get(3).map_err(audit_read_error)?,
        provenance_rowid: row.get(4).map_err(audit_read_error)?,
        disposition_rowid: row.get(5).map_err(audit_read_error)?,
        alias_rowid: row.get(6).map_err(audit_read_error)?,
        projection_checkpoint: row.get(7).map_err(audit_read_error)?,
        bounded_passes_since_exhaustive: row.get(8).map_err(audit_read_error)?,
    }))
}

pub(super) async fn audit_checkpoint_is_plausible(
    conn: &impl QueryExecutor,
    checkpoint: AuditCheckpoint,
) -> tracedecay_domain::errors::Result<bool> {
    if checkpoint.receipt_rowid < 0
        || checkpoint.observation_sequence < 0
        || checkpoint.source_cursor_rowid < 0
        || checkpoint.source_advance_rowid < 0
        || checkpoint.provenance_rowid < 0
        || checkpoint.disposition_rowid < 0
        || checkpoint.alias_rowid < 0
        || checkpoint.projection_checkpoint < 0
        || !(-1..MAX_BOUNDED_AUDIT_PASSES).contains(&checkpoint.bounded_passes_since_exhaustive)
    {
        return Ok(false);
    }
    let mut rows = conn
        .query(
            "SELECT
                COALESCE((SELECT MAX(rowid) FROM sanitization_receipts), 0),
                COALESCE((SELECT MAX(sequence) FROM observations), 0),
                COALESCE((SELECT MAX(rowid) FROM source_cursors), 0),
                COALESCE((SELECT MAX(rowid) FROM source_cursor_advances), 0),
                COALESCE((SELECT MAX(rowid) FROM observation_projection_provenance), 0),
                COALESCE((SELECT MAX(rowid) FROM observation_projection_dispositions), 0),
                COALESCE((SELECT MAX(rowid) FROM observation_projection_aliases), 0),
                COALESCE((
                    SELECT last_sequence FROM observation_projection_checkpoints
                    WHERE projector_version = ?1
                ), 0)",
            params![SESSION_MESSAGE_PROJECTOR_VERSION],
        )
        .await
        .map_err(audit_read_error)?;
    let row = rows
        .next()
        .await
        .map_err(audit_read_error)?
        .ok_or_else(|| authority_violation("audit checkpoint frontier query returned no row"))?;
    let frontiers = AuditCheckpoint {
        receipt_rowid: row.get(0).map_err(audit_read_error)?,
        observation_sequence: row.get(1).map_err(audit_read_error)?,
        source_cursor_rowid: row.get(2).map_err(audit_read_error)?,
        source_advance_rowid: row.get(3).map_err(audit_read_error)?,
        provenance_rowid: row.get(4).map_err(audit_read_error)?,
        disposition_rowid: row.get(5).map_err(audit_read_error)?,
        alias_rowid: row.get(6).map_err(audit_read_error)?,
        projection_checkpoint: row.get(7).map_err(audit_read_error)?,
        ..AuditCheckpoint::default()
    };
    Ok(checkpoint.receipt_rowid <= frontiers.receipt_rowid
        && checkpoint.observation_sequence <= frontiers.observation_sequence
        && checkpoint.source_cursor_rowid <= frontiers.source_cursor_rowid
        && checkpoint.source_advance_rowid <= frontiers.source_advance_rowid
        && checkpoint.provenance_rowid <= frontiers.provenance_rowid
        && checkpoint.disposition_rowid <= frontiers.disposition_rowid
        && checkpoint.alias_rowid <= frontiers.alias_rowid
        && checkpoint.projection_checkpoint <= frontiers.projection_checkpoint)
}

#[derive(Clone, Copy)]
struct ProjectionAuthorityState {
    provenance_rows: i64,
    disposition_rows: i64,
    alias_rows: i64,
    workflow_rows: i64,
    queued: bool,
}

impl ProjectionAuthorityState {
    async fn load(
        conn: &impl QueryExecutor,
        observation_id: &str,
    ) -> tracedecay_domain::errors::Result<Self> {
        let mut rows = conn
            .query(
                "SELECT
                    (SELECT COUNT(*) FROM observation_projection_provenance
                     WHERE projector_version = ?1 AND observation_id = ?2),
                    (SELECT COUNT(*) FROM observation_projection_dispositions
                     WHERE projector_version = ?1 AND observation_id = ?2),
                    (SELECT COUNT(*) FROM observation_projection_aliases
                     WHERE projector_version = ?1 AND observation_id = ?2),
                    (SELECT COUNT(*) FROM observation_workflow_facts
                     WHERE projector_version = ?1 AND observation_id = ?2),
                    EXISTS(
                        SELECT 1 FROM projection_queue
                        WHERE observation_id = ?2
                    )",
                params![SESSION_MESSAGE_PROJECTOR_VERSION, observation_id],
            )
            .await
            .map_err(audit_read_error)?;
        let row = rows
            .next()
            .await
            .map_err(audit_read_error)?
            .ok_or_else(|| {
                authority_violation("projection authority count query returned no row")
            })?;
        Ok(Self {
            provenance_rows: row.get(0).map_err(audit_read_error)?,
            disposition_rows: row.get(1).map_err(audit_read_error)?,
            alias_rows: row.get(2).map_err(audit_read_error)?,
            workflow_rows: row.get(3).map_err(audit_read_error)?,
            queued: row.get::<i64>(4).map_err(audit_read_error)? != 0,
        })
    }

    fn is_pending_message(self) -> bool {
        self.provenance_rows == 0
            && self.disposition_rows == 0
            && self.workflow_rows == 0
            && self.queued
    }

    fn is_message(self) -> bool {
        self.provenance_rows == 1 && self.disposition_rows == 0
    }

    fn is_pending_skip(self) -> bool {
        self.provenance_rows == 0
            && self.disposition_rows == 0
            && self.alias_rows == 0
            && self.workflow_rows == 0
            && self.queued
    }

    fn is_skip(self) -> bool {
        self.provenance_rows == 0
            && self.disposition_rows == 1
            && self.alias_rows == 0
            && self.workflow_rows == 0
    }
}

struct ProjectionAliasRow {
    provider: String,
    message_id: String,
}

impl ProjectionAliasRow {
    async fn load(
        conn: &impl QueryExecutor,
        observation_id: &str,
    ) -> tracedecay_domain::errors::Result<Self> {
        let mut rows = conn
            .query(
                "SELECT output_provider, output_message_id
                 FROM observation_projection_aliases
                 WHERE projector_version = ?1 AND observation_id = ?2",
                params![SESSION_MESSAGE_PROJECTOR_VERSION, observation_id],
            )
            .await
            .map_err(audit_read_error)?;
        let row = rows
            .next()
            .await
            .map_err(audit_read_error)?
            .ok_or_else(|| authority_violation("projection alias disappeared"))?;
        Ok(Self {
            provider: row.get(0).map_err(audit_read_error)?,
            message_id: row.get(1).map_err(audit_read_error)?,
        })
    }
}

pub(super) struct ProjectionProvenanceRow {
    pub(super) retrieval_anchor_id: String,
    pub(super) receipt_id: String,
    pub(super) output_provider: String,
    pub(super) output_message_id: String,
    pub(super) output_digest: String,
    pub(super) message_created: i64,
}

/// Observation ids carried by one batched provenance statement.
const PROVENANCE_ROW_BATCH_KEYS: usize = 128;

impl ProjectionProvenanceRow {
    /// Every provenance row this projector holds for a page's observations,
    /// keyed by `(observation_id, output_ordinal)`.
    ///
    /// An observation/ordinal with no row is simply absent, which each caller
    /// reads as the same "projection provenance disappeared" outcome the
    /// per-row `Ok(None)` produced.
    #[tracing::instrument(
        name = "global_db.observation_audit.batch.provenance",
        level = "trace",
        skip_all
    )]
    async fn load_batch(
        conn: &impl QueryExecutor,
        observation_ids: &BTreeSet<String>,
    ) -> tracedecay_domain::errors::Result<HashMap<(String, i64), Self>> {
        let mut rows_by_key = HashMap::new();
        if observation_ids.is_empty() {
            return Ok(rows_by_key);
        }
        let requested_keys = observation_ids.iter().collect::<Vec<_>>();
        for chunk in requested_keys.chunks(PROVENANCE_ROW_BATCH_KEYS) {
            let requested = serde_json::to_string(&chunk)
                .map_err(|error| authority_violation(error.to_string()))?;
            let mut rows = conn
                .query(
                    "SELECT provenance.observation_id, provenance.output_ordinal,
                            provenance.retrieval_anchor_id, provenance.receipt_id,
                            provenance.output_provider, provenance.output_message_id,
                            provenance.output_digest, provenance.message_created
                     FROM json_each(?2) AS requested
                     CROSS JOIN observation_projection_provenance AS provenance
                     WHERE provenance.projector_version = ?1
                       AND provenance.observation_id = requested.value",
                    params![SESSION_MESSAGE_PROJECTOR_VERSION, requested.as_str()],
                )
                .await
                .map_err(audit_read_error)?;
            while let Some(row) = rows.next().await.map_err(audit_read_error)? {
                let observation_id = row.get::<String>(0).map_err(audit_read_error)?;
                let output_ordinal = row.get::<i64>(1).map_err(audit_read_error)?;
                rows_by_key.insert(
                    (observation_id, output_ordinal),
                    Self {
                        retrieval_anchor_id: row.get(2).map_err(audit_read_error)?,
                        receipt_id: row.get(3).map_err(audit_read_error)?,
                        output_provider: row.get(4).map_err(audit_read_error)?,
                        output_message_id: row.get(5).map_err(audit_read_error)?,
                        output_digest: row.get(6).map_err(audit_read_error)?,
                        message_created: row.get(7).map_err(audit_read_error)?,
                    },
                );
            }
        }
        Ok(rows_by_key)
    }
}

struct ProjectionDispositionRow {
    receipt_id: String,
    reason: String,
}

impl ProjectionDispositionRow {
    async fn load(
        conn: &impl QueryExecutor,
        observation_id: &str,
    ) -> tracedecay_domain::errors::Result<Self> {
        let mut rows = conn
            .query(
                "SELECT receipt_id, reason FROM observation_projection_dispositions
                 WHERE projector_version = ?1 AND observation_id = ?2",
                params![SESSION_MESSAGE_PROJECTOR_VERSION, observation_id],
            )
            .await
            .map_err(audit_read_error)?;
        let row = rows
            .next()
            .await
            .map_err(audit_read_error)?
            .ok_or_else(|| authority_violation("projection disposition disappeared"))?;
        Ok(Self {
            receipt_id: row.get(0).map_err(audit_read_error)?,
            reason: row.get(1).map_err(audit_read_error)?,
        })
    }
}

struct ProjectionOutputOwnership {
    creator_count: i64,
}

/// Requested output keys carried by one batched ownership statement.
const OUTPUT_OWNERSHIP_BATCH_KEYS: usize = 256;

impl ProjectionOutputOwnership {
    /// Creation-owner counts for a whole chunk of audited outputs.
    ///
    /// An output with no provenance rows never appears in the grouped result;
    /// [`ProjectionOutputOwnership::resolved`] reads that absence as zero
    /// creators, which is exactly what the per-output
    /// `COALESCE(SUM(message_created), 0)` returned for the same key. The
    /// aggregate deliberately keeps spanning every projector version, so a
    /// second projector that also claims creation is still caught.
    #[tracing::instrument(
        name = "global_db.observation_audit.batch.ownership",
        level = "trace",
        skip_all
    )]
    async fn load_batch(
        conn: &impl QueryExecutor,
        outputs: &BTreeSet<(String, String)>,
    ) -> tracedecay_domain::errors::Result<HashMap<(String, String), i64>> {
        let mut counts = HashMap::with_capacity(outputs.len());
        if outputs.is_empty() {
            return Ok(counts);
        }
        let requested_keys = outputs.iter().collect::<Vec<_>>();
        for chunk in requested_keys.chunks(OUTPUT_OWNERSHIP_BATCH_KEYS) {
            let requested = serde_json::to_string(
                &chunk
                    .iter()
                    .map(|(provider, message_id)| {
                        serde_json::json!({ "provider": provider, "message_id": message_id })
                    })
                    .collect::<Vec<_>>(),
            )
            .map_err(|error| authority_violation(error.to_string()))?;
            let mut rows = conn
                .query(
                    "SELECT provenance.output_provider, provenance.output_message_id,
                            COALESCE(SUM(provenance.message_created), 0)
                     FROM observation_projection_provenance AS provenance
                     JOIN json_each(?1) AS requested
                       ON provenance.output_provider =
                            json_extract(requested.value, '$.provider')
                      AND provenance.output_message_id =
                            json_extract(requested.value, '$.message_id')
                     GROUP BY provenance.output_provider, provenance.output_message_id",
                    params![requested.as_str()],
                )
                .await
                .map_err(audit_read_error)?;
            while let Some(row) = rows.next().await.map_err(audit_read_error)? {
                let provider = row.get::<String>(0).map_err(audit_read_error)?;
                let message_id = row.get::<String>(1).map_err(audit_read_error)?;
                let creator_count = row.get::<i64>(2).map_err(audit_read_error)?;
                counts.insert((provider, message_id), creator_count);
            }
        }
        Ok(counts)
    }

    fn resolved(counts: &HashMap<(String, String), i64>, provider: &str, message_id: &str) -> Self {
        let creator_count = counts
            .get(&(provider.to_owned(), message_id.to_owned()))
            .copied()
            .unwrap_or(0);
        Self { creator_count }
    }

    fn validate(self) -> tracedecay_domain::errors::Result<()> {
        if self.creator_count > 1 {
            return Err(authority_violation(
                "projection output has multiple creation owners",
            ));
        }
        Ok(())
    }
}

/// One chunk's stored projection authority, resolved once for every output the
/// chunk's derivations name.
///
/// The audit is a read-only convergence check over a page it has already
/// scanned: the authority every row would have read for itself, row by row, is
/// the same authority read here in one batched statement per table. What stays
/// strictly per observation is the *derivation* each row is audited against,
/// only the stored side it is compared to is shared.
///
/// `ProjectionAuthorityState` deliberately stays a per-observation read. It
/// carries the `queued` flag that decides whether an observation is audited at
/// all, so reading it earlier than the row it gates would widen exactly the
/// window in which a concurrent drain turns a completed projection back into a
/// skipped "still pending" one. The reads batched here only supply evidence a
/// row is *compared against*, never whether the comparison happens.
struct ResolvedOutputAuthority<'a> {
    authorities: HashMap<(String, String), ProjectionOutputAuthority>,
    creators: HashMap<(String, String), i64>,
    provenance: HashMap<(String, i64), ProjectionProvenanceRow>,
    projection_rows: ProjectionRowsBatch,
    /// Released renderings this page found. Held here because every row that
    /// can produce one already reads its stored authority through this struct.
    released: &'a ProjectionRepairLedger,
}

impl ResolvedOutputAuthority<'_> {
    fn provenance_row(
        &self,
        observation_id: &str,
        output_ordinal: i64,
    ) -> Option<&ProjectionProvenanceRow> {
        self.provenance
            .get(&(observation_id.to_owned(), output_ordinal))
    }

    /// The canonical owner an output resolved to, or the same typed
    /// provenance-collision failure the single-output read raised when the
    /// output has no resolvable owner.
    fn authority(
        &self,
        provider: &str,
        message_id: &str,
    ) -> tracedecay_domain::errors::Result<&ProjectionOutputAuthority> {
        self.authorities
            .get(&(provider.to_owned(), message_id.to_owned()))
            .ok_or_else(|| {
                authority_violation(format!(
                    "projection output rows disagree with deterministic output: {}",
                    ProjectionStoreError::ProvenanceCollision
                ))
            })
    }

    fn ownership(&self, provider: &str, message_id: &str) -> ProjectionOutputOwnership {
        ProjectionOutputOwnership::resolved(&self.creators, provider, message_id)
    }
}

fn validate_alias_binding(
    alias: &ProjectionAliasRow,
    unaliased: &ObservationProjection,
    projection: &SessionMessageProjection,
) -> tracedecay_domain::errors::Result<()> {
    let unaliased_projection = unaliased.message().ok_or_else(|| {
        authority_violation("projection alias is ineligible without a message output")
    })?;
    let message = projection.message();
    let unaliased_message = unaliased_projection.message();
    let mapped_suffix = format!("/{}", unaliased_message.message_id);
    if alias.provider != message.provider
        || alias.message_id != message.message_id
        || alias.provider != unaliased_message.provider
        || alias.message_id == unaliased_message.message_id
        || !alias.message_id.starts_with("consolidated/")
        || !alias.message_id.ends_with(&mapped_suffix)
    {
        return Err(authority_violation(
            "projection alias is not an eligible consolidation output binding",
        ));
    }
    Ok(())
}

async fn validate_message_projection_row(
    conn: &impl crate::observation_projection::SendProjectionDerive,
    observation_id: &str,
    effect: &ObservationProjection,
    resolved: &ResolvedOutputAuthority<'_>,
    projection: &SessionMessageProjection,
) -> tracedecay_domain::errors::Result<bool> {
    let message = projection.message();
    let Some(provenance) =
        resolved.provenance_row(observation_id, i64::from(projection.output_ordinal()))
    else {
        return Ok(false);
    };
    let own_rendering = admit_provenance_row(
        provenance,
        projection,
        resolved
            .projection_rows
            .message(&message.provider, &message.message_id),
    )?;
    resolved
        .ownership(&message.provider, &message.message_id)
        .validate()?;
    let authority = resolved.authority(&message.provider, &message.message_id)?;
    let observation_owns_output = authority.canonical_observation_id == observation_id;
    let other_owner;
    let (owner_projection, owner_provenance, owner_rendering) = if observation_owns_output {
        (projection, provenance, own_rendering)
    } else {
        if own_rendering == AdmittedRendering::Prior {
            return Err(disagreement("output_digest", provenance, projection));
        }
        other_owner = crate::observation_projection::resolve_output_projection(
            conn,
            authority,
            Some((observation_id, effect)),
            projection,
        )
        .await
        .map_err(|error| {
            authority_violation(format!(
                "projection output rows disagree with deterministic output: {error}"
            ))
        })?;
        let Some(owner) = resolved.provenance_row(
            &authority.canonical_observation_id,
            i64::from(other_owner.output_ordinal()),
        ) else {
            return Ok(false);
        };
        let output = other_owner.message();
        let rendering = admit_provenance_row(
            owner,
            &other_owner,
            resolved
                .projection_rows
                .message(&output.provider, &output.message_id),
        )?;
        (&other_owner, owner, rendering)
    };
    let owner_message = owner_projection.message();
    if owner_rendering == AdmittedRendering::Prior {
        // The owner's rows and digest are one prior binary's rendering. The
        // write step re-renders both from the durable observation, or retires
        // the output when this binary's sanitizer quarantines it; their
        // comparison against this binary's rendering is moot until then.
        tracing::info!(
            projector = owner_projection.provenance().projector_version(),
            observation = authority.canonical_observation_id.as_str(),
            output_ordinal = owner_projection.output_ordinal(),
            output_provider = owner_message.provider.as_str(),
            output_message_id = owner_message.message_id.as_str(),
            "projection output holds a prior rendering; converging it to this binary's"
        );
        resolved.released.record(owner_projection);
        return Ok(true);
    }
    // Convergence supersedes an existing output row, and reinserts a
    // vanished one only where provenance still names this observation as
    // its creator. A surviving body that disagrees with the deterministic
    // output stays a hard failure. Session repair is only the uniquely
    // owned current output whose session row is absent.
    let output_row_present = resolved
        .projection_rows
        .message(&owner_message.provider, &owner_message.message_id)
        .is_some();
    match verify_owner_output_rows(conn, resolved, owner_projection).await {
        Ok(()) => {
            // Message equality is not the whole output. The row's hash and
            // storage kind are not compared by the message record, so a
            // matching message can still sit on stale storage columns.
            // A compatible protected body retains its own rendering;
            // backfill only its missing storage location below.
            let stored_matches = match resolved
                .projection_rows
                .message(&owner_message.provider, &owner_message.message_id)
            {
                Some(stored) => {
                    crate::observation_projection::stored_row_matches(stored, owner_message)
                        .map_err(|error| {
                            authority_violation(format!(
                                "projection output rows disagree with deterministic output: \
                                 {error}"
                            ))
                        })?
                }
                None => false,
            };
            // Once normalized, a location remains historical identity even
            // when the provider's original symlink is moved or removed.
            if resolved
                .projection_rows
                .storage_columns(&owner_message.provider, &owner_message.message_id)
                .is_some_and(|raw| raw.location_path.is_none())
                && let Some(location) =
                    canonical_message_location(owner_message).map_err(|error| {
                        authority_violation(format!("invalid projected message location: {error}"))
                    })?
            {
                resolved
                    .released
                    .record_location(owner_projection, location);
            }
            if stored_matches
                && owned_storage_columns_need_rewrite(owner_projection, &resolved.projection_rows)?
            {
                resolved.released.record(owner_projection);
            }
        }
        Err(ProjectionStoreError::OutputCollision {
            provider,
            message_id,
        }) if !output_row_present
            && owner_provenance.message_created == 1
            && provider == owner_message.provider
            && message_id == owner_message.message_id
            && owner_provenance.output_provider == provider
            && owner_provenance.output_message_id == message_id =>
        {
            // Provenance still says this observation created the row, and
            // the row is gone. That is an interrupted write, not a retired
            // output. Restore it from the immutable projection.
            resolved.released.record(owner_projection);
        }
        Err(ProjectionStoreError::SessionOutputCollision {
            provider,
            session_id,
            field: "row_missing",
        }) if !output_row_present
            && owner_provenance.message_created == 1
            && provider == owner_projection.session().provider
            && session_id == owner_projection.session().session_id
            && owner_provenance.output_provider == owner_message.provider
            && owner_provenance.output_message_id == owner_message.message_id =>
        {
            // The message batch is how sessions are loaded. A creator whose
            // message row is gone therefore looks like a missing session
            // even when the session row is still there. Restore both from
            // the immutable projection.
            resolved.released.record(owner_projection);
        }
        Err(ProjectionStoreError::SessionOutputCollision {
            provider,
            session_id,
            field: "row_missing",
        }) if output_row_present
            && provider == owner_projection.session().provider
            && session_id == owner_projection.session().session_id =>
        {
            // The uniquely owned current output has no session row. The
            // immutable owner projection is the exact insert authority;
            // defer it to the write transaction's convergence ledger.
            // Conflicting session fields remain hard errors.
            resolved.released.record(owner_projection);
        }
        Err(error) => {
            return Err(authority_violation(format!(
                "projection output rows disagree with deterministic output: {error}"
            )));
        }
    }

    Ok(true)
}

/// Compares one output's stored session and message rows against the owner
/// projection this binary derives, using the page's batched rows.
async fn verify_owner_output_rows(
    conn: &impl QueryExecutor,
    resolved: &ResolvedOutputAuthority<'_>,
    owner: &SessionMessageProjection,
) -> std::result::Result<(), ProjectionStoreError> {
    let session = owner.session();
    let message = owner.message();
    let session_row = crate::observation_projection::load_verified_session(
        conn,
        &resolved.projection_rows,
        &session.provider,
        &session.session_id,
    )
    .await?;
    crate::observation_projection::verify_projection_rows_from_records(
        conn,
        owner,
        session_row.as_deref(),
        resolved
            .projection_rows
            .message(&message.provider, &message.message_id),
    )
    .await
}

/// Whether the storage columns of a message row that already matches this
/// projection are not the ones a fresh projection write would store.
///
/// A body stored by the retired Hermes provider is not rewritten by the
/// projector. A sanitizer quarantine is itself the
/// current rendering, so the caller records the projection for the same
/// converge path a fresh capture uses. A sanitizer fault stays a typed refusal.
fn owned_storage_columns_need_rewrite(
    projection: &SessionMessageProjection,
    rows: &ProjectionRowsBatch,
) -> tracedecay_domain::errors::Result<bool> {
    let message = projection.message();
    if message.provider == "hermes" {
        return Ok(false);
    }
    let expected = match sanitize_lcm_payload_text(&message.text) {
        Ok(sanitized) => sanitized.sanitized_text().to_owned(),
        Err(error) if error.is_quarantine_verdict() => return Ok(true),
        Err(error) => {
            return Err(authority_violation(format!(
                "projection message sanitizer failed: {error}"
            )));
        }
    };
    let Some(raw) = rows.storage_columns(&message.provider, &message.message_id) else {
        return Ok(true);
    };
    // The derived columns are pure functions of the same sanitized body, so a
    // twin whose content matches can still carry a hash that fails hydration
    // with `PayloadIntegrityMismatch` or retrieval text the projector never
    // wrote. Compare what a fresh write stores, not content alone. A body
    // large enough for `session_canonical_bodies` stores NULL content plus the
    // bounded snippet placeholder that drives both derived columns.
    let (expected_snippet, expected_index) = if expected.len()
        >= tracedecay_store::INLINE_BODY_BYTES
    {
        let placeholder = tracedecay_lcm::retrieval_content::derived_text_for_snippet(&expected);
        (placeholder.clone(), placeholder)
    } else {
        (
            tracedecay_lcm::retrieval_content::derived_text_for_snippet(&expected),
            tracedecay_lcm::retrieval_content::derived_text_for_index(&expected),
        )
    };
    Ok(raw.storage_kind != "inline"
        || raw.session_id != message.session_id
        || raw.content != expected
        || raw.content_hash != tracedecay_lcm::retrieval_content::projected_content_hash(&expected)
        || raw.snippet_text != expected_snippet
        || raw.index_text != expected_index)
}

#[allow(clippy::too_many_arguments)]
async fn validate_message_projection(
    conn: &impl crate::observation_projection::SendProjectionDerive,
    state: ProjectionAuthorityState,
    observation: &DurableObservationV1,
    effect: &ObservationProjection,
    resolved: &ResolvedOutputAuthority<'_>,
    projection: &SessionMessageProjection,
) -> tracedecay_domain::errors::Result<()> {
    let observation_id = observation.observation_id().as_str();
    if state.alias_rows > 1 {
        return Err(authority_violation(
            "projection authority must contain exactly one message outcome",
        ));
    }
    if state.alias_rows == 1 {
        let alias = ProjectionAliasRow::load(conn, observation_id).await?;
        validate_alias_binding(
            &alias,
            &derive_unaliased_projection(observation)?,
            projection,
        )?;
    }
    if state.is_pending_message() {
        return Ok(());
    }
    if !state.is_message() {
        return Err(authority_violation(
            "projection authority must contain exactly one message outcome",
        ));
    }
    if !validate_message_projection_row(conn, observation_id, effect, resolved, projection).await? {
        return Err(authority_violation("projection provenance disappeared"));
    }
    Ok(())
}

async fn validate_skipped_projection(
    conn: &impl QueryExecutor,
    observation: &DurableObservationV1,
    state: ProjectionAuthorityState,
    reason: ProjectionSkipReason,
) -> tracedecay_domain::errors::Result<()> {
    let observation_id = observation.observation_id().as_str();
    if state.is_pending_skip() {
        return Ok(());
    }
    if !state.is_skip() {
        return Err(authority_violation(
            "projection authority must contain exactly one skip outcome without an alias",
        ));
    }
    let disposition = ProjectionDispositionRow::load(conn, observation_id).await?;
    validate_skipped_projection_row(observation, &disposition, reason)
}

fn validate_skipped_projection_row(
    observation: &DurableObservationV1,
    disposition: &ProjectionDispositionRow,
    reason: ProjectionSkipReason,
) -> tracedecay_domain::errors::Result<()> {
    if disposition.receipt_id != observation.receipt().receipt().receipt_id().as_str()
        || disposition.reason != reason.as_str()
    {
        return Err(authority_violation(
            "projection disposition disagrees with deterministic skip reason",
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn validate_composite_projection(
    conn: &impl crate::observation_projection::SendProjectionDerive,
    state: ProjectionAuthorityState,
    observation: &DurableObservationV1,
    effect: &ObservationProjection,
    resolved: &ResolvedOutputAuthority<'_>,
    message: Option<&SessionMessageProjection>,
    workflow_facts: &[WorkflowFactProjection],
) -> tracedecay_domain::errors::Result<()> {
    if workflow_facts.is_empty() {
        return Err(authority_violation(
            "composite projection has no additional output",
        ));
    }
    let observation_id = observation.observation_id().as_str();
    if state.alias_rows > 1 || (message.is_none() && state.alias_rows != 0) {
        return Err(authority_violation(
            "composite projection has invalid alias authority",
        ));
    }
    if state.alias_rows == 1 {
        let projection = message.ok_or_else(|| {
            authority_violation("projection alias is ineligible without a message output")
        })?;
        let alias = ProjectionAliasRow::load(conn, observation_id).await?;
        validate_alias_binding(
            &alias,
            &derive_unaliased_projection(observation)?,
            projection,
        )?;
    }
    let expected_message_rows = i64::from(message.is_some());
    if state.queued {
        if state.disposition_rows != 0
            || state.workflow_rows != 0
            || state.provenance_rows > expected_message_rows
        {
            return Err(authority_violation(
                "pending composite projection contains invalid partial output",
            ));
        }
        let mut validated_rows = 0_i64;
        if let Some(projection) = message {
            validated_rows += i64::from(
                validate_message_projection_row(conn, observation_id, effect, resolved, projection)
                    .await?,
            );
        }
        if validated_rows != state.provenance_rows {
            return Err(authority_violation(
                "pending composite projection contains unexpected message authority",
            ));
        }
        return Ok(());
    }
    if state.disposition_rows != 0 || state.provenance_rows != expected_message_rows {
        return Err(authority_violation(
            "composite projection has incomplete message authority",
        ));
    }
    if let Some(projection) = message
        && !validate_message_projection_row(conn, observation_id, effect, resolved, projection)
            .await?
    {
        return Err(authority_violation("projection provenance disappeared"));
    }
    let expected_workflow_rows = i64::try_from(workflow_facts.len())
        .map_err(|_| authority_violation("workflow projection count overflow"))?;
    if state.workflow_rows != expected_workflow_rows {
        return Err(authority_violation(
            "workflow projection authority has incomplete output",
        ));
    }
    crate::observation_projection::verify_workflow_effects(conn, workflow_facts)
        .await
        .map_err(|error| {
            authority_violation(format!(
                "workflow projection rows disagree with deterministic output: {error}"
            ))
        })
}

/// Derives one observation's projection effect.
///
/// Derivation is disposition-aware, so an observation that converged to a
/// durable output-collision skip re-derives as `Skipped(OutputCollision)` and
/// audits through the `Skipped` arm natively.
async fn derive_projection_effect(
    conn: &impl crate::observation_projection::SendProjectionDerive,
    observation: &DurableObservationV1,
) -> tracedecay_domain::errors::Result<ObservationProjection> {
    crate::observation_projection::derive_projection_with_alias(conn, observation)
        .await
        .map_err(|error| authority_violation(format!("invalid projection authority: {error}")))
}

struct ProjectionCheck {
    observation: DurableObservationV1,
    state: ProjectionAuthorityState,
    effect: ObservationProjection,
}

/// Reads the stored authority for every output a page's derivations name, in
/// one batched statement per authority table.
#[tracing::instrument(
    name = "global_db.observation_audit.batch.authority",
    level = "trace",
    skip_all
)]
async fn resolve_output_authority<'a>(
    conn: &impl QueryExecutor,
    checks: &[ProjectionCheck],
    released: &'a ProjectionRepairLedger,
) -> tracedecay_domain::errors::Result<ResolvedOutputAuthority<'a>> {
    let outputs = checks
        .iter()
        .filter_map(|item| item.effect.message())
        .map(|projection| {
            let message = projection.message();
            (message.provider.clone(), message.message_id.clone())
        })
        .collect::<BTreeSet<_>>();
    let authorities = crate::observation_projection::read_output_authorities(conn, &outputs)
        .await
        .map_err(|error| {
            authority_violation(format!(
                "projection output rows disagree with deterministic output: {error}"
            ))
        })?;
    let mut observation_ids = checks
        .iter()
        .map(|item| item.observation.observation_id().as_str().to_owned())
        .collect::<BTreeSet<_>>();
    observation_ids.extend(
        authorities
            .values()
            .map(|authority| authority.canonical_observation_id.clone()),
    );
    Ok(ResolvedOutputAuthority {
        authorities,
        creators: ProjectionOutputOwnership::load_batch(conn, &outputs).await?,
        provenance: ProjectionProvenanceRow::load_batch(conn, &observation_ids).await?,
        projection_rows: crate::observation_projection::read_projection_rows_batch(conn, &outputs)
            .await
            .map_err(|error| {
                authority_violation(format!(
                    "projection output rows disagree with deterministic output: {error}"
                ))
            })?,
        released,
    })
}

async fn validate_projection_effects(
    conn: &impl crate::observation_projection::SendProjectionDerive,
    checks: &[ProjectionCheck],
    released: &ProjectionRepairLedger,
) -> tracedecay_domain::errors::Result<()> {
    if checks.is_empty() {
        return Ok(());
    }
    let resolved = resolve_output_authority(conn, checks, released).await?;
    for group in checks.chunks(DETAILED_AUDIT_CONCURRENCY) {
        try_join_all(
            group
                .iter()
                .map(|check| validate_projection_effect(conn, check, &resolved)),
        )
        .await?;
    }
    Ok(())
}

async fn validate_projection_effect(
    conn: &impl crate::observation_projection::SendProjectionDerive,
    check: &ProjectionCheck,
    resolved: &ResolvedOutputAuthority<'_>,
) -> tracedecay_domain::errors::Result<()> {
    let ProjectionCheck {
        observation,
        state,
        effect,
    } = check;
    let state = *state;
    match effect {
        ObservationProjection::Message(projection) => {
            if state.workflow_rows != 0 {
                return Err(authority_violation(
                    "message projection contains unexpected workflow output",
                ));
            }
            validate_message_projection(conn, state, observation, effect, resolved, projection)
                .await
        }
        ObservationProjection::Composite {
            message,
            workflow_facts,
        } => {
            validate_composite_projection(
                conn,
                state,
                observation,
                effect,
                resolved,
                message.as_deref(),
                workflow_facts,
            )
            .await
        }
        ObservationProjection::Skipped(reason) => {
            validate_skipped_projection(conn, observation, state, *reason).await
        }
    }
}

fn derive_unaliased_projection(
    observation: &DurableObservationV1,
) -> tracedecay_domain::errors::Result<ObservationProjection> {
    crate::observation_projection::derive_projection(observation)
        .map_err(|error| authority_violation(format!("invalid projection authority: {error}")))
}

async fn observation_by_id(
    conn: &impl QueryExecutor,
    observation_id: &str,
) -> tracedecay_domain::errors::Result<DurableObservationV1> {
    let mut rows = conn
        .query(
            "SELECT observation_json FROM observations WHERE observation_id = ?1",
            params![observation_id],
        )
        .await
        .map_err(audit_read_error)?;
    let json = rows
        .next()
        .await
        .map_err(audit_read_error)?
        .ok_or_else(|| {
            authority_violation("projection authority references a missing observation")
        })?
        .get::<String>(0)
        .map_err(audit_read_error)?;
    decode_authority_observation(conn, &json).await
}

async fn count_suffix_rows(
    conn: &impl QueryExecutor,
    table: &str,
    after_rowid: i64,
) -> tracedecay_domain::errors::Result<(i64, i64)> {
    // `+projector_version` keeps the planner on the rowid range: an index led
    // by projector_version would scan every row of the version, the store.
    let query = format!(
        "SELECT COALESCE(MAX(rowid), ?1), COUNT(*) FROM {table}
         WHERE rowid > ?1 AND +projector_version = ?2"
    );
    let mut rows = conn
        .query(
            &query,
            params![after_rowid, SESSION_MESSAGE_PROJECTOR_VERSION],
        )
        .await
        .map_err(audit_read_error)?;
    let row = rows
        .next()
        .await
        .map_err(audit_read_error)?
        .ok_or_else(|| authority_violation("projection suffix count returned no row"))?;
    Ok((
        row.get(0).map_err(audit_read_error)?,
        row.get(1).map_err(audit_read_error)?,
    ))
}

/// Pages one projection-authority table's rowid suffix, collecting the
/// observation ids it references.
async fn collect_projection_suffix_ids(
    conn: &impl QueryExecutor,
    table: &str,
    after_rowid: i64,
    through_observation_sequence: i64,
    observation_ids: &mut BTreeSet<String>,
) -> tracedecay_domain::errors::Result<()> {
    let query = format!(
        "SELECT projection.rowid, projection.observation_id
         FROM {table} AS projection
         JOIN observations AS observation
           ON observation.observation_id = projection.observation_id
         WHERE projection.rowid > ?1
           AND +projection.projector_version = ?2
           AND observation.sequence <= ?3
         ORDER BY projection.rowid LIMIT ?4"
    );
    let mut scan_cursor = after_rowid;
    loop {
        let mut rows = conn
            .query(
                &query,
                params![
                    scan_cursor,
                    SESSION_MESSAGE_PROJECTOR_VERSION,
                    through_observation_sequence,
                    AUDIT_PAGE_ROWS
                ],
            )
            .await
            .map_err(audit_read_error)?;
        let mut page_rows = 0_i64;
        while let Some(row) = rows.next().await.map_err(audit_read_error)? {
            page_rows += 1;
            scan_cursor = row.get::<i64>(0).map_err(audit_read_error)?;
            observation_ids.insert(row.get::<String>(1).map_err(audit_read_error)?);
        }
        drop(rows);
        if page_rows < AUDIT_PAGE_ROWS {
            return Ok(());
        }
    }
}

async fn audit_projection_page(
    conn: &impl crate::observation_projection::SendProjectionDerive,
    mut scan_cursor: i64,
    through: i64,
    released: &ProjectionRepairLedger,
) -> tracedecay_domain::errors::Result<i64> {
    let mut checks = Vec::new();
    let mut remaining = PROJECTION_PAGE_ROWS;
    while scan_cursor < through && remaining > 0 {
        let mut rows = conn
            .query(
                "SELECT observation.sequence, observation.observation_json,
                        observation.receipt_id,
                        (SELECT COUNT(*) FROM observation_projection_provenance
                         WHERE projector_version = ?1
                           AND observation_id = observation.observation_id),
                        (SELECT COUNT(*) FROM observation_projection_dispositions
                         WHERE projector_version = ?1
                           AND observation_id = observation.observation_id),
                        (SELECT COUNT(*) FROM observation_projection_aliases
                         WHERE projector_version = ?1
                           AND observation_id = observation.observation_id),
                        (SELECT COUNT(*) FROM observation_workflow_facts
                         WHERE projector_version = ?1
                           AND observation_id = observation.observation_id),
                        EXISTS(
                            SELECT 1 FROM projection_queue
                            WHERE observation_id = observation.observation_id
                        ),
                        disposition.receipt_id, disposition.reason
                 FROM observations AS observation
                 LEFT JOIN observation_projection_dispositions AS disposition
                   ON disposition.projector_version = ?1
                  AND disposition.observation_id = observation.observation_id
                 WHERE observation.sequence > ?2 AND observation.sequence <= ?3
                 ORDER BY observation.sequence LIMIT ?4",
                params![
                    SESSION_MESSAGE_PROJECTOR_VERSION,
                    scan_cursor,
                    through,
                    OBSERVATION_AUDIT_PAGE_ROWS
                ],
            )
            .await
            .map_err(audit_read_error)?;
        let mut read = 0;
        while let Some(row) = rows.next().await.map_err(audit_read_error)? {
            read += 1;
            scan_cursor = row.get::<i64>(0).map_err(audit_read_error)?;
            let observation_receipt_id = row.get::<String>(2).map_err(audit_read_error)?;
            let state = ProjectionAuthorityState {
                provenance_rows: row.get(3).map_err(audit_read_error)?,
                disposition_rows: row.get(4).map_err(audit_read_error)?,
                alias_rows: row.get(5).map_err(audit_read_error)?,
                workflow_rows: row.get(6).map_err(audit_read_error)?,
                queued: row.get::<i64>(7).map_err(audit_read_error)? != 0,
            };
            let disposition = match (
                row.get::<Option<String>>(8).map_err(audit_read_error)?,
                row.get::<Option<String>>(9).map_err(audit_read_error)?,
            ) {
                (Some(receipt_id), Some(reason)) => {
                    Some(ProjectionDispositionRow { receipt_id, reason })
                }
                (None, None) => None,
                _ => {
                    return Err(authority_violation(
                        "projection disposition contains incomplete authority",
                    ));
                }
            };
            let stored_rejection = disposition
                .as_ref()
                .and_then(|disposition| ProjectionSkipReason::from_durable_str(&disposition.reason))
                .is_some_and(|reason| {
                    matches!(
                        reason,
                        ProjectionSkipReason::OutputCollision
                            | ProjectionSkipReason::InvalidContract
                            | ProjectionSkipReason::SanitizationRefused
                            | ProjectionSkipReason::SourceRecordRetired
                    )
                });
            if stored_rejection {
                if !state.is_skip() {
                    return Err(authority_violation(
                        "projection authority must contain exactly one deterministic skip outcome",
                    ));
                }
                let disposition = disposition
                    .as_ref()
                    .ok_or_else(|| authority_violation("projection disposition disappeared"))?;
                if disposition.receipt_id != observation_receipt_id {
                    return Err(authority_violation(
                        "projection disposition disagrees with observation receipt",
                    ));
                }
                continue;
            }
            let observation = decode_authority_observation(
                conn,
                &row.get::<String>(1).map_err(audit_read_error)?,
            )
            .await?;
            let effect = derive_unaliased_projection(&observation)?;
            if let ObservationProjection::Skipped(reason) = effect {
                if !state.is_skip() {
                    return Err(authority_violation(
                        "projection authority must contain exactly one skip outcome without an alias",
                    ));
                }
                let disposition = disposition
                    .as_ref()
                    .ok_or_else(|| authority_violation("projection disposition disappeared"))?;
                validate_skipped_projection_row(&observation, disposition, reason)?;
                continue;
            }
            let can_reuse_unaliased_message = state.alias_rows == 0
                && state.disposition_rows == 0
                && matches!(effect, ObservationProjection::Message(_));
            let effect = if can_reuse_unaliased_message {
                effect
            } else {
                derive_projection_effect(conn, &observation).await?
            };
            checks.push(ProjectionCheck {
                observation,
                state,
                effect,
            });
        }
        if read < OBSERVATION_AUDIT_PAGE_ROWS {
            scan_cursor = through;
            break;
        }
        remaining -= read;
    }
    validate_projection_effects(conn, &checks, released).await?;
    Ok(scan_cursor)
}

async fn finish_projection_audit(
    conn: &impl QueryExecutor,
    checkpoint: AuditCheckpoint,
) -> tracedecay_domain::errors::Result<(AuditCheckpoint, i64, i64, i64)> {
    let (provenance_rowid, provenance_audited) = count_suffix_rows(
        conn,
        "observation_projection_provenance",
        checkpoint.provenance_rowid,
    )
    .await?;
    let (disposition_rowid, dispositions_audited) = count_suffix_rows(
        conn,
        "observation_projection_dispositions",
        checkpoint.disposition_rowid,
    )
    .await?;
    let (alias_rowid, aliases_audited) = count_suffix_rows(
        conn,
        "observation_projection_aliases",
        checkpoint.alias_rowid,
    )
    .await?;
    Ok((
        AuditCheckpoint {
            provenance_rowid,
            disposition_rowid,
            alias_rowid,
            ..checkpoint
        },
        provenance_audited,
        dispositions_audited,
        aliases_audited,
    ))
}

async fn audit_appends_behind_projection_cursor(
    conn: &impl crate::observation_projection::SendProjectionDerive,
    checkpoint: AuditCheckpoint,
    coverage_start: i64,
    released: &ProjectionRepairLedger,
) -> tracedecay_domain::errors::Result<()> {
    let mut observation_ids = BTreeSet::new();
    collect_projection_suffix_ids(
        conn,
        "observation_projection_provenance",
        checkpoint.provenance_rowid,
        coverage_start,
        &mut observation_ids,
    )
    .await?;
    collect_projection_suffix_ids(
        conn,
        "observation_projection_dispositions",
        checkpoint.disposition_rowid,
        coverage_start,
        &mut observation_ids,
    )
    .await?;
    collect_projection_suffix_ids(
        conn,
        "observation_projection_aliases",
        checkpoint.alias_rowid,
        coverage_start,
        &mut observation_ids,
    )
    .await?;
    let mut checks = Vec::new();
    for id in observation_ids {
        let observation = observation_by_id(conn, &id).await?;
        let state = ProjectionAuthorityState::load(conn, &id).await?;
        let effect = derive_projection_effect(conn, &observation).await?;
        checks.push(ProjectionCheck {
            observation,
            state,
            effect,
        });
        if checks.len() == DETAILED_AUDIT_CONCURRENCY {
            validate_projection_effects(conn, &checks, released).await?;
            checks.clear();
        }
    }
    validate_projection_effects(conn, &checks, released).await
}

pub(super) async fn validate_projection_authority_suffix(
    conn: &impl crate::observation_projection::SendProjectionDerive,
    mut checkpoint: AuditCheckpoint,
    released: &ProjectionRepairLedger,
) -> tracedecay_domain::errors::Result<(AuditCheckpoint, i64, i64, i64)> {
    let through = projection_checkpoint(conn).await?;
    let start = checkpoint.resume_sequence_or_origin(through);
    let mut cursor = start;
    while cursor < through {
        cursor = audit_projection_page(conn, cursor, through, released).await?;
    }
    if start > 0 {
        audit_appends_behind_projection_cursor(conn, checkpoint, start, released).await?;
    }
    checkpoint.projection_checkpoint = through;
    finish_projection_audit(conn, checkpoint).await
}

impl AuditCheckpoint {
    fn resume_sequence_or_origin(self, through: i64) -> i64 {
        if self.projection_checkpoint > through {
            0
        } else {
            self.projection_checkpoint
        }
    }
}

pub(super) enum ProjectionPage {
    More(AuditCheckpoint),
    Complete(AuditCheckpoint, i64, i64, i64),
}

pub(super) async fn validate_projection_authority_chunk(
    conn: &impl crate::observation_projection::SendProjectionDerive,
    mut checkpoint: AuditCheckpoint,
    released: &ProjectionRepairLedger,
) -> tracedecay_domain::errors::Result<ProjectionPage> {
    let through = projection_checkpoint(conn).await?;
    let start = checkpoint.resume_sequence_or_origin(through);
    checkpoint.projection_checkpoint =
        audit_projection_page(conn, start, through, released).await?;
    if checkpoint.projection_checkpoint < through {
        if start == 0 {
            let mut rows = conn
                .query(
                    "SELECT
                    COALESCE((SELECT MAX(rowid) FROM observation_projection_provenance), 0),
                    COALESCE((SELECT MAX(rowid) FROM observation_projection_dispositions), 0),
                    COALESCE((SELECT MAX(rowid) FROM observation_projection_aliases), 0)",
                    (),
                )
                .await
                .map_err(audit_read_error)?;
            let projection_rowid_snapshot = rows
                .next()
                .await
                .map_err(audit_read_error)?
                .ok_or_else(|| authority_violation("projection audit frontier returned no row"))?;
            checkpoint.provenance_rowid =
                projection_rowid_snapshot.get(0).map_err(audit_read_error)?;
            checkpoint.disposition_rowid =
                projection_rowid_snapshot.get(1).map_err(audit_read_error)?;
            checkpoint.alias_rowid = projection_rowid_snapshot.get(2).map_err(audit_read_error)?;
        }
        return Ok(ProjectionPage::More(checkpoint));
    }
    if start > 0 {
        audit_appends_behind_projection_cursor(conn, checkpoint, start, released).await?;
    }
    let whole_projection = AuditCheckpoint {
        provenance_rowid: 0,
        disposition_rowid: 0,
        alias_rowid: 0,
        ..checkpoint
    };
    let (checkpoint, provenance, dispositions, aliases) =
        finish_projection_audit(conn, whole_projection).await?;
    Ok(ProjectionPage::Complete(
        checkpoint,
        provenance,
        dispositions,
        aliases,
    ))
}

pub(super) async fn write_audit_checkpoint(
    conn: &impl Executor,
    progress: AuditProgress,
) -> tracedecay_domain::errors::Result<()> {
    let checkpoint = progress.checkpoint;
    conn.execute(
        "INSERT INTO authority_audit_checkpoints (
            audit_name, audit_version, receipt_rowid, observation_sequence,
            source_cursor_rowid, source_advance_rowid,
            provenance_rowid, disposition_rowid, alias_rowid, projection_checkpoint,
            last_receipts_audited, last_observations_audited,
            last_provenance_audited, last_dispositions_audited, last_aliases_audited,
            bounded_passes_since_exhaustive
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
            ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16
         )
         ON CONFLICT(audit_name) DO UPDATE SET
            audit_version = excluded.audit_version,
            receipt_rowid = excluded.receipt_rowid,
            observation_sequence = excluded.observation_sequence,
            source_cursor_rowid = excluded.source_cursor_rowid,
            source_advance_rowid = excluded.source_advance_rowid,
            provenance_rowid = excluded.provenance_rowid,
            disposition_rowid = excluded.disposition_rowid,
            alias_rowid = excluded.alias_rowid,
            projection_checkpoint = excluded.projection_checkpoint,
            last_receipts_audited = excluded.last_receipts_audited,
            last_observations_audited = excluded.last_observations_audited,
            last_provenance_audited = excluded.last_provenance_audited,
            last_dispositions_audited = excluded.last_dispositions_audited,
            last_aliases_audited = excluded.last_aliases_audited,
            bounded_passes_since_exhaustive = excluded.bounded_passes_since_exhaustive",
        params![
            AUDIT_NAME,
            AUDIT_VERSION,
            checkpoint.receipt_rowid,
            checkpoint.observation_sequence,
            checkpoint.source_cursor_rowid,
            checkpoint.source_advance_rowid,
            checkpoint.provenance_rowid,
            checkpoint.disposition_rowid,
            checkpoint.alias_rowid,
            checkpoint.projection_checkpoint,
            progress.receipts_audited,
            progress.observations_audited,
            progress.provenance_audited,
            progress.dispositions_audited,
            progress.aliases_audited,
            checkpoint.bounded_passes_since_exhaustive
        ],
    )
    .await
    .map(|_| ())
    .map_err(audit_read_error)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use serde_json::Value;
    use tempfile::TempDir;
    use tracedecay_domain::{
        CanonicalMessageRoleV1, CanonicalObservationEnvelopeV1, CanonicalObservationEvidenceV1,
        CanonicalObservationFactV1, CanonicalObservationRelationsV1, ComponentVersion,
        DurableObservationV1, ObservationId, ObservationIdentityMaterialV1,
        ObservationOrderingDomainV1, ObservationScopeV1, ObservationSourceCursorV1,
        ObservationSourceGenerationV1, ObservationSourceIdentityV1, ObservationSourceRangeV1,
        PayloadReferenceV1, ProjectionGenerationId, ProviderId, RetentionClass,
        SanitizationReceiptId, SanitizationReceiptRefV1, SanitizationReceiptV1,
        SanitizerDispositionV1, SensitivityV1, SessionId, UtcMicros,
    };
    use tracedecay_store::{
        AnchoredObservationWrite, ObservationPersistOutcome, ObservationProjection,
        ObservationProjectionStore, ObservationStore, ObservationWrite, ProjectionSkipReason,
        SESSION_MESSAGE_PROJECTOR_VERSION, build_observation_resolution_authorization_v1,
        build_observation_retrieval_anchor,
    };

    use super::{
        AuditCheckpoint, BTreeSet, HashMap, ProjectionOutputOwnership, ProjectionRepairLedger,
        ResolvedOutputAuthority, ensure_audit_checkpoint_schema,
        validate_projection_authority_suffix,
    };
    use crate::tests::harness::{
        RegisteredGlobalDbTestFixture, open_registered_test_fixture, seed_projected_messages,
        writer_telemetry,
    };
    use tracedecay_runtime_core::db::TestDatabaseRuntimeScope;
    use tracedecay_runtime_core::db::engine::{
        Executor, IntoParams, QueryExecutor, Result as EngineResult, Rows, TestConnection, params,
    };

    struct CountingQuery<'a> {
        inner: &'a RegisteredGlobalDbTestFixture,
        queries: AtomicUsize,
    }

    impl QueryExecutor for CountingQuery<'_> {
        async fn query<P>(&self, sql: &str, params: P) -> EngineResult<Rows>
        where
            P: IntoParams,
        {
            self.queries.fetch_add(1, Ordering::Relaxed);
            self.inner.query(sql, params).await
        }
    }

    impl Executor for CountingQuery<'_> {
        async fn execute<P>(&self, sql: &str, params: P) -> EngineResult<u64>
        where
            P: IntoParams,
        {
            self.inner.execute(sql, params).await
        }

        async fn execute_statements(
            &self,
            statements: Vec<tracedecay_runtime_core::db::engine::WriteStatement>,
        ) -> EngineResult<Vec<u64>> {
            self.inner.execute_statements(statements).await
        }

        async fn execute_batch(&self, sql: &str) -> EngineResult<()> {
            self.inner.execute_batch(sql).await
        }
    }

    crate::observation_projection::impl_send_projection_derive!(CountingQuery<'_>);

    #[tokio::test]
    async fn audit_checkpoint_schema_tracks_source_cursor_progress() {
        let directory = TempDir::new().unwrap();
        let connection = TestConnection::open(&directory.path().join("sessions.db"));
        connection
            .execute_batch(
                "CREATE TABLE authority_audit_checkpoints (
                    audit_name TEXT PRIMARY KEY,
                    audit_version INTEGER NOT NULL,
                    receipt_rowid INTEGER NOT NULL,
                    observation_sequence INTEGER NOT NULL,
                    provenance_rowid INTEGER NOT NULL,
                    disposition_rowid INTEGER NOT NULL,
                    alias_rowid INTEGER NOT NULL,
                    projection_checkpoint INTEGER NOT NULL,
                    last_receipts_audited INTEGER NOT NULL,
                    last_observations_audited INTEGER NOT NULL,
                    last_provenance_audited INTEGER NOT NULL,
                    last_dispositions_audited INTEGER NOT NULL,
                    last_aliases_audited INTEGER NOT NULL,
                    bounded_passes_since_exhaustive INTEGER NOT NULL DEFAULT 0
                );",
            )
            .await
            .unwrap();
        ensure_audit_checkpoint_schema(&connection).await.unwrap();

        let mut rows = connection
            .query(
                "SELECT name FROM pragma_table_xinfo('authority_audit_checkpoints')
                 WHERE name IN ('source_cursor_rowid', 'source_advance_rowid')
                 ORDER BY name",
                (),
            )
            .await
            .unwrap();
        let mut columns = Vec::new();
        while let Some(row) = rows.next().await.unwrap() {
            columns.push(row.get::<String>(0).unwrap());
        }

        assert_eq!(
            columns,
            ["source_advance_rowid", "source_cursor_rowid"],
            "source authority scans need durable seek positions"
        );
    }

    #[tokio::test]
    async fn observation_point_reads_have_covering_indexes() {
        let directory = TempDir::new().unwrap();
        let connection = open_registered_test_fixture(
            &directory.path().join("sessions.db"),
            TestDatabaseRuntimeScope::ProfileSessions,
        )
        .await
        .unwrap();

        let mut rows = connection
            .query(
                "SELECT name FROM sqlite_master
                 WHERE type = 'index'
                   AND name IN (
                       'idx_observations_valid_session_sequence',
                       'idx_observations_identity_receipt',
                       'idx_projection_dispositions_observation_receipt'
                   )
                 ORDER BY name",
                (),
            )
            .await
            .unwrap();
        let mut indexes = Vec::new();
        while let Some(row) = rows.next().await.unwrap() {
            indexes.push(row.get::<String>(0).unwrap());
        }

        assert_eq!(
            indexes,
            [
                "idx_observations_identity_receipt",
                "idx_observations_valid_session_sequence",
                "idx_projection_dispositions_observation_receipt"
            ]
        );
        let mut rows = connection
            .query(
                "EXPLAIN QUERY PLAN
                 SELECT observation_json
                 FROM observations
                 WHERE json_valid(observation_json)
                   AND json_extract(observation_json, '$.__retention_released') IS NULL
                   AND json_extract(
                        observation_json,
                        '$.identity.source.session_id'
                   ) = ?1
                 ORDER BY sequence DESC
                 LIMIT ?2",
                tracedecay_runtime_core::db::engine::params!["session.missing", 65_i64],
            )
            .await
            .unwrap();
        let mut plan = Vec::new();
        while let Some(row) = rows.next().await.unwrap() {
            plan.push(row.get::<String>(3).unwrap());
        }
        assert!(
            plan.iter()
                .any(|detail| detail.contains("idx_observations_valid_session_sequence")),
            "lifecycle admission must seek by session instead of scanning observations: {plan:?}"
        );
    }

    fn skipped_observation(index: usize) -> DurableObservationV1 {
        let record_id = format!("record.audit-page-{index}");
        let session_id = format!("audit-page-{index}");
        let mut fixture: Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/provider_normalization/codex/session_meta.expected_envelope.json"
        ))
        .unwrap();
        fixture["stable_record_id"] = Value::String(record_id.clone());
        fixture["relations"]["session_id"] = Value::String(session_id.clone());
        fixture["relations"]["thread_id"] = Value::String(session_id);
        let envelope: CanonicalObservationEnvelopeV1 = serde_json::from_value(fixture).unwrap();
        let source = ObservationSourceIdentityV1::for_provider(
            envelope.provider().clone(),
            envelope.relations().session_id().clone(),
        )
        .unwrap();
        let payload = serde_json::to_value(envelope).unwrap();
        let receipt = SanitizationReceiptV1::new(
            SanitizationReceiptRefV1::new(
                SanitizationReceiptId::new(format!("receipt.audit-page-{index}")).unwrap(),
                ComponentVersion::new("sanitizer.audit-page.v1").unwrap(),
            )
            .unwrap(),
            SanitizerDispositionV1::Accepted,
            SensitivityV1::NonSensitive,
            Some(PayloadReferenceV1::for_payload(&payload).unwrap()),
        )
        .unwrap();
        DurableObservationV1::new(
            ObservationIdentityMaterialV1::for_native_record(
                source,
                ObservationScopeV1::Profile,
                ObservationSourceGenerationV1::new(1).unwrap(),
                ObservationSourceRangeV1::new(0, 1).unwrap(),
                ObservationOrderingDomainV1::FileBytes,
                ObservationId::new(record_id).unwrap(),
            )
            .unwrap(),
            receipt,
            RetentionClass::new("retention.audit-page").unwrap(),
            payload,
        )
        .unwrap()
    }

    #[tokio::test]
    async fn projection_audit_batches_common_skip_rows() {
        const OBSERVATIONS: usize = 128;

        let directory = TempDir::new().unwrap();
        let connection = open_registered_test_fixture(
            &directory.path().join("sessions.db"),
            TestDatabaseRuntimeScope::ProfileSessions,
        )
        .await
        .unwrap();
        for index in 0..OBSERVATIONS {
            let observation = skipped_observation(index);
            let receipt = observation.receipt();
            let effect = crate::observation_projection::derive_projection(&observation).unwrap();
            let ObservationProjection::Skipped(reason) = effect else {
                panic!("session metadata fixture must project as a skip");
            };
            connection
                .execute(
                    "INSERT INTO sanitization_receipts (
                        receipt_id, sanitizer_version, payload_digest, receipt_json
                     ) VALUES (?1, ?2, ?3, ?4)",
                    params![
                        receipt.receipt().receipt_id().as_str(),
                        receipt.receipt().sanitizer_version().as_str(),
                        observation.payload_reference().digest().as_str(),
                        serde_json::to_string(receipt).unwrap()
                    ],
                )
                .await
                .unwrap();
            connection
                .execute(
                    "INSERT INTO observations (
                        observation_id, payload_digest, receipt_id,
                        observation_json, committed_cursor_json
                     ) VALUES (?1, ?2, ?3, ?4, '{}')",
                    params![
                        observation.observation_id().as_str(),
                        observation.payload_reference().digest().as_str(),
                        receipt.receipt().receipt_id().as_str(),
                        serde_json::to_string(&observation).unwrap()
                    ],
                )
                .await
                .unwrap();
            connection
                .execute(
                    "INSERT INTO observation_projection_dispositions (
                        projector_version, observation_id, receipt_id, reason
                     ) VALUES (?1, ?2, ?3, ?4)",
                    params![
                        SESSION_MESSAGE_PROJECTOR_VERSION,
                        observation.observation_id().as_str(),
                        receipt.receipt().receipt_id().as_str(),
                        reason.as_str()
                    ],
                )
                .await
                .unwrap();
        }
        connection
            .execute(
                "INSERT INTO observation_projection_checkpoints (
                    projector_version, last_sequence
                 ) VALUES (?1, ?2)",
                params![
                    SESSION_MESSAGE_PROJECTOR_VERSION,
                    i64::try_from(OBSERVATIONS).unwrap()
                ],
            )
            .await
            .unwrap();

        let counting = CountingQuery {
            inner: &connection,
            queries: AtomicUsize::new(0),
        };
        let (_, _, dispositions, _) = validate_projection_authority_suffix(
            &counting,
            AuditCheckpoint::default(),
            &ProjectionRepairLedger::default(),
        )
        .await
        .unwrap();
        assert_eq!(dispositions, i64::try_from(OBSERVATIONS).unwrap());
        assert!(
            counting.queries.load(Ordering::Relaxed) < OBSERVATIONS / 2,
            "projection audit issued {} queries for {OBSERVATIONS} common skip rows",
            counting.queries.load(Ordering::Relaxed)
        );
    }

    /// Seeds one retained observation row (and the receipt it references) so the
    /// batched authority resolver has real `observations` rows to order and
    /// decode. The observation's own projection outcome is irrelevant here: the
    /// resolver only selects and decodes the owner row.
    async fn seed_authority_observation(
        conn: &RegisteredGlobalDbTestFixture,
        index: usize,
    ) -> DurableObservationV1 {
        let observation = skipped_observation(index);
        let cursor = ObservationSourceCursorV1::for_ordering(
            observation.source().clone(),
            observation.scope().clone(),
            observation.identity().generation(),
            observation.identity().ordering_domain(),
            observation.identity().position().end(),
        )
        .unwrap();
        let generation = ProjectionGenerationId::new("projection.audit-test").unwrap();
        let authorization =
            build_observation_resolution_authorization_v1(&observation, "audit-test").unwrap();
        let anchor = build_observation_retrieval_anchor(
            &observation,
            generation.clone(),
            UtcMicros(1),
            authorization,
        )
        .unwrap();
        let write = ObservationWrite::new(observation.clone(), None, cursor).unwrap();
        conn.database()
            .observation_store()
            .persist_observation(AnchoredObservationWrite::new(write, anchor, generation).unwrap())
            .await
            .unwrap();
        observation
    }

    #[tokio::test]
    async fn projection_audit_accepts_metadata_retired_before_projection() {
        let directory = TempDir::new().unwrap();
        let connection = open_registered_test_fixture(
            &directory.path().join("sessions.db"),
            TestDatabaseRuntimeScope::ProfileSessions,
        )
        .await
        .unwrap();
        let observation = seed_authority_observation(&connection, 0).await;
        let registered = connection.database();
        let previous = observation.identity().generation();
        let generation = ObservationSourceGenerationV1::new(2).unwrap();
        registered
            .record_observation_source_presence(
                observation.source(),
                observation.scope(),
                &[crate::ObservationSourcePresenceV1 {
                    observation_id: observation.observation_id().clone(),
                    generation: previous,
                    start_offset: observation.identity().position().start(),
                }],
            )
            .await
            .unwrap();
        registered
            .begin_observation_source_rewrite(
                observation.source(),
                observation.scope(),
                previous,
                generation,
                0,
            )
            .await
            .unwrap();
        assert_eq!(
            registered
                .complete_observation_source_rewrite(
                    observation.source(),
                    observation.scope(),
                    generation,
                )
                .await
                .unwrap(),
            1
        );
        registered
            .observation_store()
            .project_observation(observation.observation_id())
            .await
            .unwrap();
        let (_, _, dispositions, _) = validate_projection_authority_suffix(
            &connection,
            AuditCheckpoint::default(),
            &ProjectionRepairLedger::default(),
        )
        .await
        .unwrap();
        assert_eq!(dispositions, 1);

        let foreign_observation = seed_authority_observation(&connection, 1).await;
        let error = connection
            .execute(
                "UPDATE observation_projection_dispositions
                 SET receipt_id = ?1 WHERE observation_id = ?2",
                params![
                    foreign_observation
                        .receipt()
                        .receipt()
                        .receipt_id()
                        .as_str(),
                    observation.observation_id().as_str()
                ],
            )
            .await
            .expect_err("a foreign receipt must not replace retirement authority");
        assert!(
            error
                .to_string()
                .contains("projection disposition receipt mismatch")
        );

        connection
            .execute(
                "UPDATE observation_projection_dispositions
                 SET receipt_id = ?1, reason = 'unknown_reason' WHERE observation_id = ?2",
                params![
                    observation.receipt().receipt().receipt_id().as_str(),
                    observation.observation_id().as_str()
                ],
            )
            .await
            .unwrap();
        let error = validate_projection_authority_suffix(
            &connection,
            AuditCheckpoint::default(),
            &ProjectionRepairLedger::default(),
        )
        .await
        .err()
        .expect("an unknown disposition must fail the audit");
        assert!(error.to_string().contains("deterministic skip reason"));
    }

    #[allow(clippy::too_many_arguments)]
    async fn seed_provenance(
        conn: &impl Executor,
        projector_version: &str,
        observation: &DurableObservationV1,
        output_ordinal: i64,
        output_provider: &str,
        output_message_id: &str,
        message_created: i64,
    ) {
        conn.execute(
            "INSERT INTO observation_projection_provenance (
                projector_version, observation_id, output_ordinal, receipt_id,
                output_provider, output_message_id, output_digest, message_created,
                retrieval_anchor_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                projector_version,
                observation.observation_id().as_str(),
                output_ordinal,
                observation.receipt().receipt().receipt_id().as_str(),
                output_provider,
                output_message_id,
                "sha256:0000000000000000000000000000000000000000000000000000000000000000",
                message_created,
                tracedecay_domain::derive_exact_observation_anchor_id(
                    observation.scope(),
                    observation.observation_id(),
                )
                .unwrap()
                .as_str(),
            ],
        )
        .await
        .unwrap();
    }

    const AUDIT_PROVIDER: &str = "codex";

    /// The batched resolver must reproduce the projector's ownership ordering
    /// exactly: an output the projector created resolves to its *newest* owner,
    /// an output it only adopted resolves to its *oldest*, and a requested key
    /// with no provenance resolves to nothing at all (the absence every caller
    /// turns into a typed provenance collision).
    #[tokio::test]
    async fn batched_output_authority_reproduces_projector_ownership_ordering() {
        let directory = TempDir::new().unwrap();
        let connection = open_registered_test_fixture(
            &directory.path().join("sessions.db"),
            TestDatabaseRuntimeScope::ProfileSessions,
        )
        .await
        .unwrap();

        let first = seed_authority_observation(&connection, 0).await;
        let second = seed_authority_observation(&connection, 1).await;
        let third = seed_authority_observation(&connection, 2).await;

        // "created" is owned by the projector (one row carries message_created),
        // so the newest observation wins.
        seed_provenance(
            &connection,
            SESSION_MESSAGE_PROJECTOR_VERSION,
            &first,
            0,
            AUDIT_PROVIDER,
            "created",
            1,
        )
        .await;
        seed_provenance(
            &connection,
            SESSION_MESSAGE_PROJECTOR_VERSION,
            &third,
            0,
            AUDIT_PROVIDER,
            "created",
            0,
        )
        .await;
        // "adopted" was never created by this projector, so the oldest wins.
        seed_provenance(
            &connection,
            SESSION_MESSAGE_PROJECTOR_VERSION,
            &second,
            0,
            AUDIT_PROVIDER,
            "adopted",
            0,
        )
        .await;
        seed_provenance(
            &connection,
            SESSION_MESSAGE_PROJECTOR_VERSION,
            &third,
            1,
            AUDIT_PROVIDER,
            "adopted",
            0,
        )
        .await;
        // A different projector's rows must never leak into this projector's
        // resolution.
        seed_provenance(
            &connection,
            "session-message.other",
            &first,
            0,
            AUDIT_PROVIDER,
            "foreign",
            1,
        )
        .await;

        let requested = BTreeSet::from([
            (AUDIT_PROVIDER.to_owned(), "created".to_owned()),
            (AUDIT_PROVIDER.to_owned(), "adopted".to_owned()),
            (AUDIT_PROVIDER.to_owned(), "foreign".to_owned()),
            (AUDIT_PROVIDER.to_owned(), "never-projected".to_owned()),
        ]);
        let resolved =
            crate::observation_projection::read_output_authorities(&connection, &requested)
                .await
                .unwrap();

        assert_eq!(
            resolved
                .get(&(AUDIT_PROVIDER.to_owned(), "created".to_owned()))
                .map(|authority| authority.canonical_observation_id.as_str()),
            Some(third.observation_id().as_str()),
            "a projector-owned output resolves to its newest owner"
        );
        assert_eq!(
            resolved
                .get(&(AUDIT_PROVIDER.to_owned(), "adopted".to_owned()))
                .map(|authority| authority.canonical_observation_id.as_str()),
            Some(second.observation_id().as_str()),
            "an adopted output resolves to its oldest owner"
        );
        assert!(
            !resolved.contains_key(&(AUDIT_PROVIDER.to_owned(), "foreign".to_owned())),
            "another projector's provenance must not resolve this projector's authority"
        );
        assert!(
            !resolved.contains_key(&(AUDIT_PROVIDER.to_owned(), "never-projected".to_owned())),
            "an output with no provenance must resolve to nothing"
        );
        // The decoded owner is the retained observation itself, not a
        // re-derivation of it.
        assert_eq!(
            resolved
                .get(&(AUDIT_PROVIDER.to_owned(), "adopted".to_owned()))
                .map(|authority| authority.canonical.observation_id().as_str()),
            Some(second.observation_id().as_str())
        );
    }

    /// Every requested key must be answered, including across the chunk
    /// boundary the batched statement pages at.
    #[tokio::test]
    async fn batched_output_authority_answers_every_key_across_chunks() {
        const OUTPUTS: usize = 300;

        let directory = TempDir::new().unwrap();
        let connection = open_registered_test_fixture(
            &directory.path().join("sessions.db"),
            TestDatabaseRuntimeScope::ProfileSessions,
        )
        .await
        .unwrap();

        let mut expected = Vec::with_capacity(OUTPUTS);
        let mut requested = BTreeSet::new();
        for index in 0..OUTPUTS {
            let observation = seed_authority_observation(&connection, index).await;
            let output = format!("output-{index:04}");
            seed_provenance(
                &connection,
                SESSION_MESSAGE_PROJECTOR_VERSION,
                &observation,
                0,
                AUDIT_PROVIDER,
                &output,
                1,
            )
            .await;
            requested.insert((AUDIT_PROVIDER.to_owned(), output));
            expected.push(observation.observation_id().as_str().to_owned());
        }

        let resolved =
            crate::observation_projection::read_output_authorities(&connection, &requested)
                .await
                .unwrap();

        assert_eq!(resolved.len(), OUTPUTS);
        for (index, observation_id) in expected.iter().enumerate() {
            let key = (AUDIT_PROVIDER.to_owned(), format!("output-{index:04}"));
            assert_eq!(
                resolved
                    .get(&key)
                    .map(|authority| authority.canonical_observation_id.as_str()),
                Some(observation_id.as_str()),
                "chunked authority resolution dropped {key:?}"
            );
        }
    }

    /// Counts the read round trips one read-only audit pass spends.
    struct CountingSnapshot<'a, T> {
        inner: &'a T,
        queries: AtomicUsize,
        statements: std::sync::Mutex<Vec<String>>,
    }

    impl<'a, T> CountingSnapshot<'a, T> {
        fn new(inner: &'a T) -> Self {
            Self {
                inner,
                queries: AtomicUsize::new(0),
                statements: std::sync::Mutex::new(Vec::new()),
            }
        }

        /// How many statements carrying `needle` were issued.
        fn issued(&self, needle: &str) -> usize {
            self.statements
                .lock()
                .unwrap()
                .iter()
                .filter(|sql| sql.contains(needle))
                .count()
        }

        fn statement_containing(&self, needle: &str) -> String {
            self.statements
                .lock()
                .unwrap()
                .iter()
                .find(|sql| sql.contains(needle))
                .cloned()
                .unwrap_or_else(|| panic!("no captured statement contained {needle:?}"))
        }
    }

    impl<T: QueryExecutor> QueryExecutor for CountingSnapshot<'_, T> {
        async fn query<P>(&self, sql: &str, params: P) -> EngineResult<Rows>
        where
            P: IntoParams,
        {
            self.queries.fetch_add(1, Ordering::Relaxed);
            self.statements.lock().unwrap().push(sql.to_owned());
            self.inner.query(sql, params).await
        }
    }

    crate::observation_projection::impl_send_projection_derive!(
        CountingSnapshot<'_, tracedecay_runtime_core::db::DatabaseEngineReadSnapshot>
    );

    const CURSOR_COLLISION_MESSAGE_ID: &str = "fixture-session:0:generation:5552477573209801791";

    async fn seed_projected_cursor_message(
        runtime: &crate::tests::harness::HostAdmissionTestRuntimeV1,
        text: &str,
    ) -> DurableObservationV1 {
        let provider = ProviderId::new("cursor").unwrap();
        let session_id = SessionId::new("fixture-session").unwrap();
        let record = ObservationId::new("cursor.native.fixture-collision").unwrap();
        let range = ObservationSourceRangeV1::new(0, 100).unwrap();
        let relations = CanonicalObservationRelationsV1::new(session_id.clone())
            .with_message_id(ObservationId::new(CURSOR_COLLISION_MESSAGE_ID).unwrap());
        let envelope = CanonicalObservationEnvelopeV1::new(
            provider.clone(),
            "message",
            record.clone(),
            relations,
            vec![
                CanonicalObservationFactV1::Session {
                    project_path: None,
                    location_path: None,
                    transcript_path: Some("/fixture/cursor/session.jsonl".to_owned()),
                    title: None,
                    started_at: None,
                    ended_at: None,
                    source: Some("cursor_transcript".to_owned()),
                    native_source: Some("cursor".to_owned()),
                    profile: None,
                    location_provenance: None,
                },
                CanonicalObservationFactV1::Message {
                    role: CanonicalMessageRoleV1::User,
                    content: serde_json::json!({ "text": text }),
                    model: None,
                    timestamp: Some(1_750_000_000),
                },
            ],
            CanonicalObservationEvidenceV1::new(ObservationOrderingDomainV1::FileBytes, range),
        )
        .unwrap();
        let payload = serde_json::to_value(envelope).unwrap();
        let receipt = SanitizationReceiptV1::new(
            SanitizationReceiptRefV1::new(
                SanitizationReceiptId::new("receipt.cursor-fixture-collision").unwrap(),
                ComponentVersion::new("sanitizer.cursor-fixture.v1").unwrap(),
            )
            .unwrap(),
            SanitizerDispositionV1::Accepted,
            SensitivityV1::NonSensitive,
            Some(PayloadReferenceV1::for_payload(&payload).unwrap()),
        )
        .unwrap();
        let source =
            ObservationSourceIdentityV1::for_provider(provider, session_id.clone()).unwrap();
        let generation = ObservationSourceGenerationV1::new(5_552_477_573_209_801_791).unwrap();
        let observation = DurableObservationV1::new(
            ObservationIdentityMaterialV1::for_native_record(
                source,
                ObservationScopeV1::Profile,
                generation,
                range,
                ObservationOrderingDomainV1::FileBytes,
                record,
            )
            .unwrap(),
            receipt,
            RetentionClass::new("retention.cursor-fixture").unwrap(),
            payload,
        )
        .unwrap();
        let next_cursor = ObservationSourceCursorV1::for_ordering(
            observation.source().clone(),
            observation.scope().clone(),
            generation,
            observation.identity().ordering_domain(),
            range.end(),
        )
        .unwrap();
        let write = ObservationWrite::new(observation.clone(), None, next_cursor).unwrap();
        let projection_generation =
            ProjectionGenerationId::new("projection.cursor-fixture.v1").unwrap();
        let authorization =
            build_observation_resolution_authorization_v1(write.observation(), "cursor-fixture")
                .unwrap();
        let anchor = build_observation_retrieval_anchor(
            write.observation(),
            projection_generation.clone(),
            UtcMicros(1),
            authorization,
        )
        .unwrap();
        let anchored = AnchoredObservationWrite::new(write, anchor, projection_generation).unwrap();
        let store = runtime
            .observation_store(crate::tests::harness::HostAdmissionScope::Profile)
            .unwrap();
        assert!(matches!(
            store.persist_observation(anchored).await.unwrap(),
            ObservationPersistOutcome::Committed(_)
        ));
        store
            .project_observation(observation.observation_id())
            .await
            .unwrap();
        observation
    }

    #[tokio::test]
    async fn projection_audit_preserves_receipt_bound_cursor_collision() {
        let directory = TempDir::new().unwrap();
        let runtime = crate::tests::harness::HostAdmissionTestRuntimeV1::profile(directory.path())
            .await
            .unwrap();
        let original = [
            "fixture credential api_key=sk-cursor-collision-",
            "1234567890abcdef",
        ]
        .concat();
        let protected =
            tracedecay_privacy::sanitize_lcm_payload_text(&original).expect("sanitize fixture");
        assert_ne!(protected.sanitized_text(), original);
        let observation = seed_projected_cursor_message(&runtime, &original).await;
        let projection = crate::observation_projection::derive_projection(&observation)
            .unwrap()
            .message()
            .unwrap()
            .clone();
        assert_eq!(projection.message().message_id, CURSOR_COLLISION_MESSAGE_ID);

        let database = runtime
            .registered_database(crate::tests::harness::HostAdmissionScope::Profile)
            .expect("registered profile database");
        let legacy_metadata = serde_json::json!({
            "ingest_protection": {
                "sanitization_receipt":
                    crate::tests::lcm_privacy_rescan::legacy_receipt(&original)
            }
        })
        .to_string();
        let transaction = database.begin_write_transaction().await.unwrap();
        transaction
            .execute(
                "UPDATE lcm_raw_messages
                 SET content = ?3, content_hash = ?4, storage_kind = 'inline',
                     payload_ref = NULL, placeholder_text = NULL, metadata_json = ?5
                 WHERE provider = ?1 AND message_id = ?2",
                params![
                    "cursor",
                    CURSOR_COLLISION_MESSAGE_ID,
                    original.as_str(),
                    tracedecay_lcm::retrieval_content::projected_content_hash(&original),
                    legacy_metadata
                ],
            )
            .await
            .unwrap();
        transaction.commit().await.unwrap();
        database
            .lcm_privacy_rescan_raw_messages()
            .await
            .expect("privacy rescan");

        let stored_before = database
            .get_session_message("cursor", CURSOR_COLLISION_MESSAGE_ID)
            .await
            .expect("read receipt-bound stored message")
            .expect("receipt-bound stored message");
        assert_eq!(stored_before.text, protected.sanitized_text());
        assert_ne!(stored_before, *projection.message());

        super::super::ensure_authority_invariants(database.runtime_database(), true, false)
            .await
            .expect("receipt-bound protected row must not degrade convergence");

        let stored_after = database
            .get_session_message("cursor", CURSOR_COLLISION_MESSAGE_ID)
            .await
            .expect("read preserved stored message")
            .expect("preserved stored message");
        assert_eq!(
            stored_after, stored_before,
            "convergence must not overwrite the colliding stored evidence"
        );
        let snapshot = database.read_snapshot().await.unwrap();
        let mut rows = snapshot
            .query(
                "SELECT output_digest, message_created
                 FROM observation_projection_provenance
                 WHERE projector_version = ?1 AND observation_id = ?2",
                params![
                    SESSION_MESSAGE_PROJECTOR_VERSION,
                    observation.observation_id().as_str()
                ],
            )
            .await
            .unwrap();
        let row = rows
            .next()
            .await
            .unwrap()
            .expect("preserved deterministic provenance");
        assert_eq!(
            row.get::<String>(0).unwrap(),
            crate::observation_projection::stored_output_digest(&projection)
                .unwrap()
                .as_str()
        );
        assert_eq!(row.get::<i64>(1).unwrap(), 1);
        assert!(rows.next().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn projection_audit_restores_a_created_cursor_message_whose_row_is_gone() {
        let directory = TempDir::new().unwrap();
        let runtime = crate::tests::harness::HostAdmissionTestRuntimeV1::profile(directory.path())
            .await
            .unwrap();
        seed_projected_cursor_message(&runtime, "restored cursor message").await;
        let database = runtime
            .registered_database(crate::tests::harness::HostAdmissionScope::Profile)
            .expect("registered profile database");
        let transaction = database.begin_write_transaction().await.unwrap();
        let deleted = transaction
            .execute(
                "DELETE FROM lcm_raw_messages WHERE provider = ?1 AND message_id = ?2",
                params!["cursor", CURSOR_COLLISION_MESSAGE_ID],
            )
            .await
            .unwrap();
        assert_eq!(deleted, 1);
        transaction.commit().await.unwrap();

        super::super::ensure_authority_invariants(database.runtime_database(), true, false)
            .await
            .expect("a created message with surviving provenance must be restored");

        let restored = database
            .get_session_message("cursor", CURSOR_COLLISION_MESSAGE_ID)
            .await
            .expect("read restored message")
            .expect("restored message row");
        assert_eq!(restored.text, "restored cursor message");
    }

    /// The audit's message path must stay correct while resolving each chunk's
    /// output authority once instead of per projected message. The per-row
    /// baseline this replaced issued two authority reads, one ownership read
    /// and a full owner re-derivation (two more reads) for every message on top
    /// of the rest; the batched path must land well under that.
    #[tokio::test]
    async fn projection_audit_batches_message_output_authority() {
        const OBSERVATIONS: usize = 24;

        let directory = TempDir::new().unwrap();
        let runtime = crate::tests::harness::HostAdmissionTestRuntimeV1::profile(directory.path())
            .await
            .unwrap();
        let observations = seed_projected_messages(&runtime, 0..OBSERVATIONS).await;

        let database = runtime
            .registered_database(crate::tests::harness::HostAdmissionScope::Profile)
            .expect("registered profile database");
        let snapshot = database.read_snapshot().await.unwrap();
        let counting = CountingSnapshot::new(&snapshot);
        validate_projection_authority_suffix(
            &counting,
            AuditCheckpoint::default(),
            &ProjectionRepairLedger::default(),
        )
        .await
        .expect("a batched audit of well-formed projections must converge");

        // Each batched authority read is issued once for the whole page, not
        // once per projected message.
        assert_eq!(
            counting.issued("MAX(provenance.message_created) AS projector_owned"),
            1,
            "output ownership must resolve once per page"
        );
        assert_eq!(
            counting.issued("COALESCE(SUM(provenance.message_created), 0)"),
            1,
            "creation-owner counting must resolve once per page"
        );
        assert_eq!(
            counting.issued("SELECT provenance.observation_id, provenance.output_ordinal"),
            1,
            "provenance rows must be read once per page"
        );
        assert_eq!(
            counting.issued(
                "SELECT retrieval_anchor_id, receipt_id, output_provider, output_message_id",
            ),
            0,
            "canonical-owner provenance must reuse the page authority instead of reading per output"
        );
        assert_eq!(
            counting.issued("FROM sessions WHERE provider = ?1 AND session_id = ?2"),
            0,
            "projected sessions must reuse the page authority instead of reading per output"
        );
        assert_eq!(
            counting.issued("FROM lcm_raw_messages WHERE provider = ?1 AND message_id = ?2"),
            0,
            "projected messages must reuse the page authority instead of reading per output"
        );

        let authority_sql =
            counting.statement_containing("MAX(provenance.message_created) AS projector_owned");
        let requested = serde_json::to_string(&[serde_json::json!({
            "provider": "codex",
            "message_id": "message.record.audit-batch-0"
        })])
        .unwrap();
        let mut rows = snapshot
            .query(
                &format!("EXPLAIN QUERY PLAN {authority_sql}"),
                params![SESSION_MESSAGE_PROJECTOR_VERSION, requested],
            )
            .await
            .unwrap();
        let mut plan = Vec::new();
        while let Some(row) = rows.next().await.unwrap() {
            plan.push(row.get::<String>(3).unwrap());
        }
        assert!(
            plan.iter().any(|detail| {
                detail.contains("idx_observation_projection_provenance_output")
                    && detail.contains(
                        "projector_version=? AND output_provider=? AND output_message_id=?",
                    )
            }),
            "authority lookup must seek each requested output through the exact index: {plan:?}"
        );
        assert!(
            !plan.iter().any(|detail| {
                detail.contains("idx_observation_projection_provenance_output")
                    && detail.ends_with("(projector_version=?)")
            }),
            "authority lookup regressed to a projector-wide provenance scan: {plan:?}"
        );

        let provenance_sql = counting
            .statement_containing("SELECT provenance.observation_id, provenance.output_ordinal");
        let requested = serde_json::to_string(&["observation.audit-batch-0"]).unwrap();
        let mut rows = snapshot
            .query(
                &format!("EXPLAIN QUERY PLAN {provenance_sql}"),
                params![SESSION_MESSAGE_PROJECTOR_VERSION, requested],
            )
            .await
            .unwrap();
        let mut plan = Vec::new();
        while let Some(row) = rows.next().await.unwrap() {
            plan.push(row.get::<String>(3).unwrap());
        }
        assert!(
            plan.iter().any(|detail| {
                detail.contains("observation_projection_provenance")
                    && detail.contains("projector_version=? AND observation_id=?")
            }),
            "provenance lookup must seek each requested observation: {plan:?}"
        );
        assert!(
            !plan.iter().any(|detail| {
                detail.contains("observation_projection_provenance")
                    && detail.ends_with("(projector_version=?)")
            }),
            "provenance lookup regressed to a projector-wide scan: {plan:?}"
        );
        // The per-row baseline this replaced spent fifteen reads on every
        // projected message; the batched path must stay comfortably under ten.
        let queries = counting.queries.load(Ordering::Relaxed);
        assert!(
            queries < OBSERVATIONS * 10,
            "projection audit issued {queries} queries for {OBSERVATIONS} projected messages"
        );

        let effect = crate::observation_projection::derive_projection(&observations[0].0).unwrap();
        let projection = effect.message().expect("seeded message projection");
        let message = projection.message();
        let requested = BTreeSet::from([(message.provider.clone(), message.message_id.clone())]);
        let authority =
            crate::observation_projection::read_output_authorities(&snapshot, &requested)
                .await
                .unwrap();
        let authority = authority
            .get(&(message.provider.clone(), message.message_id.clone()))
            .expect("seeded output authority");
        let verification = CountingSnapshot::new(&snapshot);
        let owner_projection = crate::observation_projection::resolve_output_projection(
            &verification,
            authority,
            None,
            projection,
        )
        .await
        .unwrap();
        crate::observation_projection::verify_projection_rows(&verification, &owner_projection)
            .await
            .unwrap();
        assert_eq!(
            verification.issued("SELECT reason FROM observation_projection_dispositions"),
            0,
            "an unaliased retained message must not re-query its disposition"
        );
        assert_eq!(
            verification.issued("FROM observation_projection_aliases"),
            0,
            "an unaliased retained message must not re-query its alias"
        );
    }

    fn writer_vm_steps(database: &crate::RegisteredGlobalDb) -> u64 {
        writer_telemetry(database).sqlite_vm.vm_steps
    }

    fn exhaustive_audit_start() -> AuditCheckpoint {
        AuditCheckpoint {
            bounded_passes_since_exhaustive: super::super::INCOMPLETE_EXHAUSTIVE_PASS,
            ..AuditCheckpoint::default()
        }
    }

    /// Runs one exhaustive audit page in its own bulk write transaction, as the
    /// production audit does, and returns the SQLite VM steps it executed.
    async fn exhaustive_page_with_vm_steps(
        database: &crate::RegisteredGlobalDb,
        checkpoint: AuditCheckpoint,
    ) -> (super::ProjectionPage, u64) {
        let before = writer_vm_steps(database);
        let transaction = database
            .runtime_database()
            .begin_bulk_write_transaction("measure exhaustive projection audit")
            .await
            .unwrap();
        let page = super::validate_projection_authority_chunk(
            &transaction,
            checkpoint,
            &ProjectionRepairLedger::default(),
        )
        .await
        .unwrap();
        transaction.commit().await.unwrap();
        (page, writer_vm_steps(database) - before)
    }

    /// Runs the incremental suffix audit from `checkpoint` and returns the
    /// checkpoint it publishes, the suffix counts it reports, and its VM steps.
    async fn incremental_check_with_vm_steps(
        database: &crate::RegisteredGlobalDb,
        checkpoint: AuditCheckpoint,
    ) -> (AuditCheckpoint, [i64; 3], u64) {
        let before = writer_vm_steps(database);
        let transaction = database
            .runtime_database()
            .begin_bulk_write_transaction("measure incremental projection audit")
            .await
            .unwrap();
        let (checkpoint, provenance, dispositions, aliases) = validate_projection_authority_suffix(
            &transaction,
            checkpoint,
            &ProjectionRepairLedger::default(),
        )
        .await
        .unwrap();
        transaction.commit().await.unwrap();
        (
            checkpoint,
            [provenance, dispositions, aliases],
            writer_vm_steps(database) - before,
        )
    }

    #[tokio::test]
    async fn exhaustive_projection_page_work_is_independent_of_remaining_history() {
        async fn first_page_steps(database: &crate::RegisteredGlobalDb) -> u64 {
            let (page, steps) =
                exhaustive_page_with_vm_steps(database, exhaustive_audit_start()).await;
            let super::ProjectionPage::More(partial) = page else {
                panic!("expected another page")
            };
            assert_eq!(partial.projection_checkpoint, super::PROJECTION_PAGE_ROWS);
            assert!(partial.provenance_rowid > partial.projection_checkpoint);
            assert_eq!(partial.bounded_passes_since_exhaustive, -1);
            steps
        }

        let directory = TempDir::new().unwrap();
        let runtime = crate::tests::harness::HostAdmissionTestRuntimeV1::profile(directory.path())
            .await
            .unwrap();
        let database = runtime
            .registered_database(crate::tests::harness::HostAdmissionScope::Profile)
            .unwrap();
        seed_projected_messages(&runtime, 0..192).await;
        let base = first_page_steps(database).await;
        for batch in 1..8 {
            seed_projected_messages(&runtime, batch * 192..(batch + 1) * 192).await;
        }
        let grown = first_page_steps(database).await;
        eprintln!("exhaustive projection first page VM steps: base={base} grown={grown}");
        assert!(
            base > 0 && grown * 100 <= base * 102,
            "the same page must not re-scan the rest of an 8x larger store: base={base} grown={grown}"
        );
    }

    /// One exhaustive audit and the incremental check that follows it.
    struct ExhaustiveAuditWork {
        first_page: u64,
        /// The final page publishes whole-table totals, so it is the one page
        /// whose work may follow the store rather than the page.
        final_page: u64,
        totals: [i64; 3],
        trusted: AuditCheckpoint,
        /// The next check starts at the trusted frontier; with nothing
        /// appended its work and its suffix counts must not follow the store.
        unchanged_check: u64,
        unchanged_suffix: [i64; 3],
    }

    async fn measure_exhaustive_audit(database: &crate::RegisteredGlobalDb) -> ExhaustiveAuditWork {
        let mut checkpoint = exhaustive_audit_start();
        let mut first_page = None;
        let (trusted, totals, final_page) = loop {
            let (page, steps) = exhaustive_page_with_vm_steps(database, checkpoint).await;
            match page {
                super::ProjectionPage::More(next) => {
                    first_page.get_or_insert(steps);
                    checkpoint = next;
                }
                super::ProjectionPage::Complete(next, provenance, dispositions, aliases) => {
                    break (next, [provenance, dispositions, aliases], steps);
                }
            }
        };
        let (_, unchanged_suffix, unchanged_check) =
            incremental_check_with_vm_steps(database, trusted).await;
        ExhaustiveAuditWork {
            first_page: first_page.expect("the store spans more than one audit page"),
            final_page,
            totals,
            trusted,
            unchanged_check,
            unchanged_suffix,
        }
    }

    /// The first page is flat on a larger store; the final page and the next
    /// unchanged incremental check are measured apart so a regression in either
    /// is not hidden by it. The final page reports whole-table totals and the
    /// incremental check reports only the rows past its checkpoint.
    #[tokio::test]
    async fn exhaustive_projection_final_page_and_next_incremental_check_are_measured_apart() {
        const PAGE: usize = 192;
        const GROWTH: usize = 8;
        const LATE: usize = 4;

        let directory = TempDir::new().unwrap();
        let runtime = crate::tests::harness::HostAdmissionTestRuntimeV1::profile(directory.path())
            .await
            .unwrap();
        let database = runtime
            .registered_database(crate::tests::harness::HostAdmissionScope::Profile)
            .unwrap();
        seed_projected_messages(&runtime, 0..PAGE).await;
        let base = measure_exhaustive_audit(database).await;
        for batch in 1..GROWTH {
            seed_projected_messages(&runtime, batch * PAGE..(batch + 1) * PAGE).await;
        }
        let grown = measure_exhaustive_audit(database).await;
        eprintln!(
            "exhaustive projection audit VM steps: \
             base(first={} final={} unchanged_check={} totals={:?} unchanged_suffix={:?}) \
             grown(first={} final={} unchanged_check={} totals={:?} unchanged_suffix={:?})",
            base.first_page,
            base.final_page,
            base.unchanged_check,
            base.totals,
            base.unchanged_suffix,
            grown.first_page,
            grown.final_page,
            grown.unchanged_check,
            grown.totals,
            grown.unchanged_suffix,
        );

        let stored = |rows: usize| [i64::try_from(rows).unwrap(), 0, 0];
        assert_eq!(base.totals, stored(PAGE), "the final page counts the store");
        assert_eq!(
            grown.totals,
            stored(GROWTH * PAGE),
            "the final page counts the store"
        );
        assert_eq!(
            [base.unchanged_suffix, grown.unchanged_suffix],
            [[0; 3]; 2],
            "an unchanged store has no rows past the trusted frontier"
        );
        assert!(
            base.unchanged_check > 0 && grown.unchanged_check * 100 <= base.unchanged_check * 102,
            "an unchanged incremental check must not walk the store it already trusted: \
             base={} grown={}",
            base.unchanged_check,
            grown.unchanged_check
        );
        let growth = u64::try_from(GROWTH).unwrap();
        assert!(
            base.final_page > 0 && grown.final_page <= base.final_page * growth,
            "publishing totals may walk the store once but no more: base={} grown={}",
            base.final_page,
            grown.final_page
        );

        // A checkpoint ahead of the observations rewinds to the origin and
        // re-audits them instead of trusting a frontier that no longer exists.
        let (rewound, _, _) = incremental_check_with_vm_steps(
            database,
            AuditCheckpoint {
                projection_checkpoint: grown.trusted.projection_checkpoint + 1_000,
                ..grown.trusted
            },
        )
        .await;
        assert_eq!(
            rewound.projection_checkpoint,
            grown.trusted.projection_checkpoint
        );

        // Rows committed after the trusted frontier are the suffix; the totals
        // already published do not count again.
        seed_projected_messages(&runtime, GROWTH * PAGE..GROWTH * PAGE + LATE).await;
        let (late, late_suffix, _) = incremental_check_with_vm_steps(database, grown.trusted).await;
        assert_eq!(late_suffix, stored(LATE));
        assert!(late.projection_checkpoint > grown.trusted.projection_checkpoint);
        assert!(late.provenance_rowid > grown.trusted.provenance_rowid);
    }

    #[tokio::test]
    async fn exhaustive_projection_resume_checks_late_rows_and_publishes_final_totals() {
        let directory = TempDir::new().unwrap();
        let runtime = crate::tests::harness::HostAdmissionTestRuntimeV1::profile(directory.path())
            .await
            .unwrap();
        let database = runtime
            .registered_database(crate::tests::harness::HostAdmissionScope::Profile)
            .unwrap();
        let seeded = seed_projected_messages(&runtime, 0..120).await;
        let first = database.begin_write_transaction().await.unwrap();
        let initial = AuditCheckpoint {
            bounded_passes_since_exhaustive: super::super::INCOMPLETE_EXHAUSTIVE_PASS,
            ..AuditCheckpoint::default()
        };
        let super::ProjectionPage::More(partial) = super::validate_projection_authority_chunk(
            &first,
            initial,
            &ProjectionRepairLedger::default(),
        )
        .await
        .unwrap() else {
            panic!("expected a partial audit")
        };
        super::write_audit_checkpoint(
            &first,
            super::AuditProgress {
                checkpoint: partial,
                receipts_audited: 0,
                observations_audited: 0,
                provenance_audited: 0,
                dispositions_audited: 0,
                aliases_audited: 0,
            },
        )
        .await
        .unwrap();
        first.commit().await.unwrap();

        seed_projected_messages(&runtime, 120..125).await;
        let concurrent = database.begin_write_transaction().await.unwrap();
        let resume = super::read_audit_checkpoint(&concurrent)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(resume.projection_checkpoint, super::PROJECTION_PAGE_ROWS);
        assert_eq!(resume.bounded_passes_since_exhaustive, -1);
        concurrent
            .execute(
                "INSERT INTO observation_projection_dispositions (
                projector_version, observation_id, receipt_id, reason
             ) VALUES (?1, ?2, ?3, ?4)",
                params![
                    SESSION_MESSAGE_PROJECTOR_VERSION,
                    seeded[0].0.observation_id().as_str(),
                    seeded[0].0.receipt().receipt().receipt_id().as_str(),
                    ProjectionSkipReason::OutputCollision.as_str()
                ],
            )
            .await
            .unwrap();
        let error = super::validate_projection_authority_chunk(
            &concurrent,
            resume,
            &ProjectionRepairLedger::default(),
        )
        .await
        .err()
        .expect("an overlapping message and skip must fail");
        assert!(
            error.to_string().contains("exactly one skip outcome"),
            "{error}"
        );
        concurrent.rollback().await.unwrap();

        super::super::ensure_authority_invariants(database.runtime_database(), false, false)
            .await
            .unwrap();
        let final_read = database.begin_write_transaction().await.unwrap();
        let trusted = super::read_audit_checkpoint(&final_read)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(trusted.projection_checkpoint, 125);
        assert_eq!(trusted.provenance_rowid, 125);
        assert_eq!(trusted.bounded_passes_since_exhaustive, 0);
        let mut rows = final_read
            .query(
                "SELECT last_provenance_audited, last_dispositions_audited, last_aliases_audited
             FROM authority_audit_checkpoints WHERE audit_name = ?1",
                params![super::AUDIT_NAME],
            )
            .await
            .unwrap();
        let row = rows.next().await.unwrap().unwrap();
        assert_eq!(
            [
                row.get::<i64>(0).unwrap(),
                row.get(1).unwrap(),
                row.get(2).unwrap()
            ],
            [125, 0, 0]
        );
        final_read.commit().await.unwrap();
    }

    /// Runs the resumed (non-exhaustive) authority audit and returns the
    /// SQLite VM steps it executed; the audit runs inside the writer's stepped
    /// transactions.
    async fn resumed_audit_vm_steps(database: &crate::RegisteredGlobalDb) -> u64 {
        let vm_steps = || writer_telemetry(database).sqlite_vm.vm_steps;
        let before = vm_steps();
        super::super::ensure_authority_invariants(database.runtime_database(), false, false)
            .await
            .expect("well-formed projections must pass the resumed audit");
        vm_steps() - before
    }

    /// A resumed audit validates the observations committed since its
    /// checkpoint. Its work must follow those observations: re-reading the
    /// store for each one makes a streamed window cost O(new × store).
    #[tokio::test]
    async fn resumed_authority_audit_work_follows_new_observations_not_the_store() {
        const BASE: usize = 48;
        const GROWN: usize = 8 * BASE;
        const STREAMED: usize = 16;

        let directory = TempDir::new().unwrap();
        let runtime = crate::tests::harness::HostAdmissionTestRuntimeV1::profile(directory.path())
            .await
            .unwrap();
        let database = runtime
            .registered_database(crate::tests::harness::HostAdmissionScope::Profile)
            .expect("registered profile database");

        seed_projected_messages(&runtime, 0..BASE).await;
        resumed_audit_vm_steps(database).await;
        seed_projected_messages(&runtime, BASE..BASE + STREAMED).await;
        let base_steps = resumed_audit_vm_steps(database).await;

        seed_projected_messages(&runtime, BASE + STREAMED..GROWN + STREAMED).await;
        resumed_audit_vm_steps(database).await;
        seed_projected_messages(&runtime, GROWN + STREAMED..GROWN + 2 * STREAMED).await;
        let grown_steps = resumed_audit_vm_steps(database).await;

        eprintln!("resumed authority audit VM steps: base={base_steps} grown={grown_steps}");
        assert!(
            grown_steps * 10 <= base_steps * 12,
            "auditing {STREAMED} new observations on an 8x larger store must stay within \
             1.2x of the base store's audit work: base={base_steps} grown={grown_steps}"
        );
    }

    /// A projection row appended for an observation the previous pass already
    /// audited sits behind the observation checkpoint but past the projection
    /// rowid checkpoints. The resumed audit must still reach it when the same
    /// pass also validates newly committed observations.
    #[tokio::test]
    async fn resumed_authority_audit_detects_a_projection_row_planted_behind_its_checkpoint() {
        let directory = TempDir::new().unwrap();
        let runtime = crate::tests::harness::HostAdmissionTestRuntimeV1::profile(directory.path())
            .await
            .unwrap();
        let database = runtime
            .registered_database(crate::tests::harness::HostAdmissionScope::Profile)
            .expect("registered profile database");
        let audited = seed_projected_messages(&runtime, 0..8).await;
        resumed_audit_vm_steps(database).await;

        let transaction = database.begin_write_transaction().await.unwrap();
        transaction
            .execute(
                "INSERT INTO observation_projection_dispositions (
                    projector_version, observation_id, receipt_id, reason
                 ) VALUES (?1, ?2, ?3, ?4)",
                params![
                    SESSION_MESSAGE_PROJECTOR_VERSION,
                    audited[0].0.observation_id().as_str(),
                    audited[0].0.receipt().receipt().receipt_id().as_str(),
                    ProjectionSkipReason::OutputCollision.as_str()
                ],
            )
            .await
            .unwrap();
        transaction.commit().await.unwrap();
        seed_projected_messages(&runtime, 8..12).await;

        let error =
            super::super::ensure_authority_invariants(database.runtime_database(), false, false)
                .await
                .expect_err("a planted disposition on a projected message must fail the audit");
        assert_eq!(
            error.project_open_failure_kind(),
            Some(
                tracedecay_domain::errors::ProjectOpenFailureKind::AuthorityVerdict {
                    migration_pending: false,
                }
            ),
            "a planted row is a verdict about the stored data: {error:?}"
        );
        assert_eq!(
            error.to_string(),
            "projection authority must contain exactly one skip outcome without an alias"
        );
    }

    /// Batched creation-owner counting keeps the "one creator per output"
    /// invariant, including the cross-projector case a single projector-scoped
    /// query would miss, and reads an unknown output as zero creators.
    #[tokio::test]
    async fn batched_output_ownership_still_rejects_multiple_creators() {
        let directory = TempDir::new().unwrap();
        let connection = open_registered_test_fixture(
            &directory.path().join("sessions.db"),
            TestDatabaseRuntimeScope::ProfileSessions,
        )
        .await
        .unwrap();

        let first = seed_authority_observation(&connection, 0).await;
        let second = seed_authority_observation(&connection, 1).await;
        seed_provenance(
            &connection,
            SESSION_MESSAGE_PROJECTOR_VERSION,
            &first,
            0,
            AUDIT_PROVIDER,
            "contested",
            1,
        )
        .await;
        seed_provenance(
            &connection,
            "session-message.other",
            &second,
            0,
            AUDIT_PROVIDER,
            "contested",
            1,
        )
        .await;
        seed_provenance(
            &connection,
            SESSION_MESSAGE_PROJECTOR_VERSION,
            &first,
            1,
            AUDIT_PROVIDER,
            "single",
            1,
        )
        .await;

        let requested = BTreeSet::from([
            (AUDIT_PROVIDER.to_owned(), "contested".to_owned()),
            (AUDIT_PROVIDER.to_owned(), "single".to_owned()),
        ]);
        let creators = ProjectionOutputOwnership::load_batch(&connection, &requested)
            .await
            .unwrap();
        let resolved = ResolvedOutputAuthority {
            authorities: crate::observation_projection::read_output_authorities(
                &connection,
                &requested,
            )
            .await
            .unwrap(),
            creators,
            provenance: HashMap::new(),
            projection_rows: crate::observation_projection::read_projection_rows_batch(
                &connection,
                &requested,
            )
            .await
            .unwrap(),
            released: &ProjectionRepairLedger::default(),
        };

        let contested = resolved
            .ownership(AUDIT_PROVIDER, "contested")
            .validate()
            .unwrap_err();
        assert!(
            contested.to_string().contains("multiple creation owners"),
            "{contested}"
        );
        resolved
            .ownership(AUDIT_PROVIDER, "single")
            .validate()
            .unwrap();
        // An output nobody projected reads as zero creators, exactly what the
        // per-output `COALESCE(SUM(...), 0)` returned.
        resolved
            .ownership(AUDIT_PROVIDER, "never-projected")
            .validate()
            .unwrap();
        // ... but it has no resolvable owner, so the audit still raises the
        // typed provenance collision the single-output read raised.
        let missing = resolved
            .authority(AUDIT_PROVIDER, "never-projected")
            .unwrap_err();
        assert!(
            missing
                .to_string()
                .contains("projection output rows disagree with deterministic output"),
            "{missing}"
        );
    }
}
