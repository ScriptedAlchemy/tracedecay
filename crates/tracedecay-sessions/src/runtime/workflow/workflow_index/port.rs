//! Narrow ports for workflow-index reads and workflow-run ingest writes.
//!
//! The global database adapter owns the transaction boundary for each run.

use std::future::Future;

use super::WorkflowIndexError;
use crate::{WorkflowAgent, WorkflowRun};

/// Authoritative sink one workflow-ingest sweep upserts through.
///
/// The sweep needs an authority check, a watermark it can advance, and a
/// run/agent upsert; it needs nothing about the registered database that backs
/// them.
pub trait WorkflowIngestSink: Send + Sync {
    /// Whether the bound authority is the registered `ProjectSessions` shard
    /// for `project_id`. A mismatch aborts the sweep instead of writing.
    fn matches_project_sessions_authority(&self, project_id: &tracedecay_domain::ProjectId)
    -> bool;

    /// Reads the ingest watermark. A store with no watermark yet reports
    /// `Ok(0)`. An unopenable reader is
    /// [`WorkflowIndexError::AuthorityUnavailable`]; a failed read is
    /// [`WorkflowIndexError::Db`].
    fn read_ingest_watermark(&self)
    -> impl Future<Output = Result<i64, WorkflowIndexError>> + Send;

    /// Advances the ingest watermark. A failed write is surfaced so the sweep
    /// cannot report completion it did not persist.
    fn bump_ingest_watermark(
        &self,
        value: i64,
    ) -> impl Future<Output = Result<(), WorkflowIndexError>> + Send;

    /// Upserts one workflow run together with its full agent roster inside a
    /// single write transaction. A refused or failed transaction is
    /// [`WorkflowIndexError::AuthorityUnavailable`] so the sweep stops instead
    /// of offering the next run to the same writer. A failure inside the
    /// transaction body is [`WorkflowIndexError::Db`] and is isolated to that
    /// run.
    fn upsert_workflow_run(
        &self,
        run: &WorkflowRun,
        agents: &[WorkflowAgent],
    ) -> impl Future<Output = Result<(), WorkflowIndexError>> + Send;
}
