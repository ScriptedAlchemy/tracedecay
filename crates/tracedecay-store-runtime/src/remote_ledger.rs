//! Operator reads of a project's replayed-observation ledger that need no
//! Remote Brain listener, enrollment credential or query policy.
//!
//! The registered project runtime that replay commits into answers each read
//! from one committed snapshot, so an exact read or an export page never
//! observes a replay half applied. Observation bodies are returned inline.

use serde::{Deserialize, Serialize};
use tracedecay_domain::{CanonicalObservationIdV1, ProjectId};

/// Most observations one ledger page returns.
pub const MAX_REMOTE_LEDGER_PAGE_OBSERVATIONS: u16 = 200;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteLedgerSelectionV1 {
    /// One observation by its canonical identity.
    Exact {
        observation_id: CanonicalObservationIdV1,
    },
    /// Observations committed after `after_sequence`, in commit order.
    After { after_sequence: u64, limit: u16 },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteLedgerReadRequestV1 {
    pub project_id: ProjectId,
    pub selection: RemoteLedgerSelectionV1,
}

impl RemoteLedgerReadRequestV1 {
    pub fn validate(&self) -> Result<(), RemoteLedgerReadErrorV1> {
        match self.selection {
            RemoteLedgerSelectionV1::Exact { .. } => Ok(()),
            RemoteLedgerSelectionV1::After { limit, .. }
                if limit > 0 && limit <= MAX_REMOTE_LEDGER_PAGE_OBSERVATIONS =>
            {
                Ok(())
            }
            RemoteLedgerSelectionV1::After { .. } => Err(RemoteLedgerReadErrorV1::InvalidRequest),
        }
    }
}

/// The replay provenance row a remote frame committed with its observation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteLedgerEventV1 {
    pub event_id: String,
    pub frame_digest: String,
    pub enrollment_id: String,
    pub enrollment_revision: u64,
    pub node_id: String,
    pub policy_revision: u64,
    pub capture_sequence: u64,
    pub previous_event_id: Option<String>,
    pub writer_fence_json: String,
    pub captured_at: i64,
    pub idempotency_key: String,
    pub command_digest: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteLedgerObservationV1 {
    pub sequence: u64,
    pub observation_id: CanonicalObservationIdV1,
    pub payload_digest: String,
    pub receipt_id: String,
    /// The stored observation JSON, with any content-addressed body inlined.
    /// It decodes as `DurableObservationV1` with this row's identity.
    pub observation_json: String,
    pub committed_cursor_json: String,
    /// The stored sanitization receipt row the observation references.
    pub receipt_json: Option<String>,
    /// Replay provenance; `None` for an observation committed locally.
    pub remote_event: Option<RemoteLedgerEventV1>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteLedgerWriterFenceV1 {
    pub authority_key: String,
    pub writer_fence_json: String,
    pub frontier_sequence: u64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteLedgerPageV1 {
    pub project_id: ProjectId,
    /// Highest committed observation sequence in the read snapshot.
    pub high_sequence: u64,
    pub observations: Vec<RemoteLedgerObservationV1>,
    /// Every installed writer fence, read in the same snapshot.
    pub writer_fences: Vec<RemoteLedgerWriterFenceV1>,
    /// The sequence to resume after, or `None` once the ledger is exhausted.
    pub next_after_sequence: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteLedgerReadErrorV1 {
    #[error("remote ledger request is invalid")]
    InvalidRequest,
    #[error("the project's session store is not mounted on this daemon yet")]
    ProjectNotMounted,
    #[error("the project's replayed-observation ledger is corrupt")]
    Corruption,
    #[error("the project's replayed-observation ledger is unavailable")]
    Unavailable,
}

const LEDGER_OBSERVATION_COLUMNS: &str = "SELECT observation.sequence, observation.observation_id,
        observation.payload_digest, observation.receipt_id, observation.observation_json,
        observation.committed_cursor_json, receipt.receipt_json,
        event.event_id, event.frame_digest, event.enrollment_id, event.enrollment_revision,
        event.node_id, event.policy_revision, event.capture_sequence, event.previous_event_id,
        event.writer_fence_json, event.captured_at, event.idempotency_key, event.command_digest
     FROM observations AS observation
     LEFT JOIN sanitization_receipts AS receipt
       ON receipt.receipt_id = observation.receipt_id
     LEFT JOIN remote_observation_events AS event
       ON event.observation_id = observation.observation_id";

type EngineRow = tracedecay_runtime_core::db::engine::Row;

impl crate::remote_replay_transaction::DaemonRemoteReplayTransactionAuthorityV1 {
    /// One page or exact read of the project's committed observations with
    /// their receipts, replay provenance and installed writer fences, all
    /// from one committed snapshot of the store replay commits into.
    #[tracing::instrument(name = "daemon.remote.ledger_read", level = "trace", skip_all)]
    pub async fn read_remote_ledger(
        &self,
        request: &RemoteLedgerReadRequestV1,
    ) -> Result<RemoteLedgerPageV1, RemoteLedgerReadErrorV1> {
        request.validate()?;
        let lease = self
            .registered_ledger_lease(&request.project_id)
            .map_err(|error| {
                tracing::warn!(%error, "remote ledger target is unavailable");
                RemoteLedgerReadErrorV1::Unavailable
            })?
            .ok_or(RemoteLedgerReadErrorV1::ProjectNotMounted)?;
        let snapshot = lease
            .read_connection()
            .read_snapshot()
            .await
            .map_err(unavailable)?;

        let mut high = snapshot
            .query("SELECT COALESCE(MAX(sequence), 0) FROM observations", ())
            .await
            .map_err(unavailable)?;
        let high_sequence = match high.next().await.map_err(unavailable)? {
            Some(row) => row.get::<u64>(0).map_err(corrupt)?,
            None => return Err(RemoteLedgerReadErrorV1::Corruption),
        };

        let (mut rows, limit) = match &request.selection {
            RemoteLedgerSelectionV1::Exact { observation_id } => (
                snapshot
                    .query(
                        &format!(
                            "{LEDGER_OBSERVATION_COLUMNS}
                             WHERE observation.observation_id = ?1"
                        ),
                        (observation_id.as_str(),),
                    )
                    .await
                    .map_err(unavailable)?,
                None,
            ),
            RemoteLedgerSelectionV1::After {
                after_sequence,
                limit,
            } => (
                snapshot
                    .query(
                        &format!(
                            "{LEDGER_OBSERVATION_COLUMNS}
                             WHERE observation.sequence > ?1
                             ORDER BY observation.sequence LIMIT ?2"
                        ),
                        (
                            i64::try_from(*after_sequence)
                                .map_err(|_| RemoteLedgerReadErrorV1::InvalidRequest)?,
                            i64::from(*limit),
                        ),
                    )
                    .await
                    .map_err(unavailable)?,
                Some(usize::from(*limit)),
            ),
        };
        let mut observations = Vec::new();
        while let Some(row) = rows.next().await.map_err(unavailable)? {
            let mut observation = decode_observation(&row)?;
            hydrate_observation(&snapshot, &mut observation).await?;
            observations.push(observation);
        }
        if let RemoteLedgerSelectionV1::Exact { observation_id } = &request.selection
            && (observations.len() > 1
                || observations
                    .first()
                    .is_some_and(|row| &row.observation_id != observation_id))
        {
            return Err(RemoteLedgerReadErrorV1::Corruption);
        }

        let mut fence_rows = snapshot
            .query(
                "SELECT authority_key, writer_fence_json, frontier_sequence, updated_at
                 FROM remote_writer_fences ORDER BY authority_key",
                (),
            )
            .await
            .map_err(unavailable)?;
        let mut writer_fences = Vec::new();
        while let Some(row) = fence_rows.next().await.map_err(unavailable)? {
            writer_fences.push(RemoteLedgerWriterFenceV1 {
                authority_key: row.get(0).map_err(corrupt)?,
                writer_fence_json: row.get(1).map_err(corrupt)?,
                frontier_sequence: row.get(2).map_err(corrupt)?,
                updated_at: row.get(3).map_err(corrupt)?,
            });
        }
        snapshot.commit().await.map_err(unavailable)?;
        drop(lease);

        let next_after_sequence = match limit {
            Some(limit) if observations.len() == limit => {
                observations.last().map(|row| row.sequence)
            }
            _ => None,
        };
        Ok(RemoteLedgerPageV1 {
            project_id: request.project_id.clone(),
            high_sequence,
            observations,
            writer_fences,
            next_after_sequence,
        })
    }
}

fn decode_observation(
    row: &EngineRow,
) -> Result<RemoteLedgerObservationV1, RemoteLedgerReadErrorV1> {
    let observation_id = CanonicalObservationIdV1::new(row.get::<String>(1).map_err(corrupt)?)
        .map_err(|_| RemoteLedgerReadErrorV1::Corruption)?;
    let remote_event = match row.get::<Option<String>>(7).map_err(corrupt)? {
        None => None,
        Some(event_id) => Some(RemoteLedgerEventV1 {
            event_id,
            frame_digest: row.get(8).map_err(corrupt)?,
            enrollment_id: row.get(9).map_err(corrupt)?,
            enrollment_revision: row.get(10).map_err(corrupt)?,
            node_id: row.get(11).map_err(corrupt)?,
            policy_revision: row.get(12).map_err(corrupt)?,
            capture_sequence: row.get(13).map_err(corrupt)?,
            previous_event_id: row.get(14).map_err(corrupt)?,
            writer_fence_json: row.get(15).map_err(corrupt)?,
            captured_at: row.get(16).map_err(corrupt)?,
            idempotency_key: row.get(17).map_err(corrupt)?,
            command_digest: row.get(18).map_err(corrupt)?,
        }),
    };
    Ok(RemoteLedgerObservationV1 {
        sequence: row.get(0).map_err(corrupt)?,
        observation_id,
        payload_digest: row.get(2).map_err(corrupt)?,
        receipt_id: row.get(3).map_err(corrupt)?,
        observation_json: row.get(4).map_err(corrupt)?,
        committed_cursor_json: row.get(5).map_err(corrupt)?,
        receipt_json: row.get(6).map_err(corrupt)?,
        remote_event,
    })
}

/// Replaces a stored observation whose large strings live in the
/// content-addressed body table with its full JSON, read from the same
/// snapshot. Each body is verified by its declared size and content hash, and
/// the hydrated observation must keep the row's identity.
async fn hydrate_observation(
    snapshot: &tracedecay_runtime_core::db::DatabaseEngineReadSnapshot,
    observation: &mut RemoteLedgerObservationV1,
) -> Result<(), RemoteLedgerReadErrorV1> {
    let references = tracedecay_store::collect_body_refs(&observation.observation_json)
        .map_err(|_| RemoteLedgerReadErrorV1::Corruption)?;
    // Even fully inline observations can carry an empty body-reference map.
    // The canonical parser removes that storage field and validates the row.
    let mut bodies = std::collections::BTreeMap::new();
    for content_hash in references {
        let mut rows = snapshot
            .query(
                tracedecay_store::LOAD_CANONICAL_BODY_SQL,
                (content_hash.as_str(),),
            )
            .await
            .map_err(unavailable)?;
        let Some(row) = rows.next().await.map_err(unavailable)? else {
            return Err(RemoteLedgerReadErrorV1::Corruption);
        };
        let encoding: String = row.get(0).map_err(corrupt)?;
        let blob: Vec<u8> = row.get(1).map_err(corrupt)?;
        let uncompressed_bytes: i64 = row.get(2).map_err(corrupt)?;
        let bytes =
            tracedecay_store::unpack_body(&content_hash, &encoding, &blob, uncompressed_bytes)
                .map_err(|_| RemoteLedgerReadErrorV1::Corruption)?;
        bodies.insert(content_hash, bytes);
    }
    let hydrated = tracedecay_store::parse_stored_observation(
        &observation.observation_json,
        |hash| -> Result<Vec<u8>, tracedecay_store::CanonicalBodyError> {
            bodies
                .get(hash)
                .cloned()
                .ok_or_else(|| tracedecay_store::CanonicalBodyError::Missing {
                    content_hash: hash.to_owned(),
                })
        },
    )
    .map_err(|_| RemoteLedgerReadErrorV1::Corruption)?;
    if hydrated.observation_id() != &observation.observation_id {
        return Err(RemoteLedgerReadErrorV1::Corruption);
    }
    observation.observation_json =
        serde_json::to_string(&hydrated).map_err(|_| RemoteLedgerReadErrorV1::Corruption)?;
    Ok(())
}

fn unavailable(error: tracedecay_runtime_core::db::engine::Error) -> RemoteLedgerReadErrorV1 {
    tracing::warn!(%error, "remote ledger read is unavailable");
    RemoteLedgerReadErrorV1::Unavailable
}

fn corrupt(error: tracedecay_runtime_core::db::engine::Error) -> RemoteLedgerReadErrorV1 {
    tracing::warn!(%error, "remote ledger row does not decode");
    RemoteLedgerReadErrorV1::Corruption
}
