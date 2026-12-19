//! Root adapter for workflow-index storage.

use std::borrow::Borrow;
#[cfg(any(test, feature = "test-helpers"))]
use std::path::Path;

use tracedecay_domain::ProjectId;
use tracedecay_store::StoreShardScopeV1;

use crate::RegisteredGlobalDb;
use tracedecay_runtime_core::db::engine::{Executor as _, params};
#[cfg(any(test, feature = "test-helpers"))]
use tracedecay_sessions::runtime::source::TranscriptIngestResult;
use tracedecay_sessions::runtime::workflow_index::{
    INGEST_WATERMARK_KEY, RegisteredWorkflowIndexSnapshot, WorkflowAgent, WorkflowIndexError,
    WorkflowIngestSink, WorkflowRun, read_ingest_watermark, upsert_agent, upsert_run,
};
#[cfg(any(test, feature = "test-helpers"))]
use tracedecay_sessions::runtime::workflow_ingest::{
    WorkflowIngestStats, ingest_workflow_runs_with_sink,
};
use tracedecay_sessions::runtime::workflow_state::{WorkflowStateItem, list_unfinished};

/// Borrowed adapter over an already-open project-sessions database.
/// The holder `D` is generic so callers that own a
/// [`crate::RegisteredGlobalDbLeaseV1`]
/// can build a lifetime-free (`'static`) adapter. A borrowed adapter makes the
/// trait impls below apply only "for some specific lifetime", which turns any
/// `Send` proof over a future holding one across an await into a higher-ranked
/// obligation the compiler cannot discharge.
pub struct GlobalDbWorkflowStore<D> {
    db: D,
}

impl<D> GlobalDbWorkflowStore<D>
where
    D: Borrow<RegisteredGlobalDb> + Send + Sync,
{
    pub const fn new(db: D) -> Self {
        Self { db }
    }

    fn db(&self) -> &RegisteredGlobalDb {
        self.db.borrow()
    }

    #[tracing::instrument(name = "global_db.workflow.index_snapshot", level = "trace", skip_all)]
    pub async fn open_workflow_index_snapshot(
        &self,
    ) -> Result<RegisteredWorkflowIndexSnapshot, WorkflowIndexError> {
        if !matches!(
            &self.db().binding().shard_id.scope,
            StoreShardScopeV1::ProjectSessions { .. }
        ) {
            return Err(WorkflowIndexError::InvalidArgument(
                "workflow index requires ProjectSessions authority".to_string(),
            ));
        }
        let snapshot = self
            .db()
            .read_snapshot()
            .await
            .map_err(|error| WorkflowIndexError::Db(error.to_string()))?;
        Ok(RegisteredWorkflowIndexSnapshot::from_snapshot(snapshot))
    }

    /// Ingest sweep against an explicit Claude `projects` directory, so callers
    /// that already resolved (or must isolate) that root do not re-derive it
    /// from the operator's real home.
    #[cfg(any(test, feature = "test-helpers"))]
    pub async fn ingest_workflow_runs_from(
        &self,
        project_id: &ProjectId,
        project_root: &Path,
        projects_dir: &Path,
    ) -> TranscriptIngestResult<WorkflowIngestStats> {
        ingest_workflow_runs_with_sink(self, project_id, project_root, projects_dir).await
    }

    /// Unfinished-run evidence listing, read at one pinned generation.
    #[tracing::instrument(name = "global_db.workflow.list_unfinished", level = "trace", skip_all)]
    pub async fn list_unfinished_workflows(
        &self,
        limit: usize,
    ) -> Result<Vec<WorkflowStateItem>, String> {
        let snapshot = self
            .db()
            .read_snapshot()
            .await
            .map_err(|error| error.to_string())?;
        list_unfinished(&snapshot, limit).await
    }
}

impl<D> WorkflowIngestSink for GlobalDbWorkflowStore<D>
where
    D: Borrow<RegisteredGlobalDb> + Send + Sync,
{
    fn matches_project_sessions_authority(&self, project_id: &ProjectId) -> bool {
        matches!(
            &self.db().binding().shard_id.scope,
            StoreShardScopeV1::ProjectSessions {
                project_id: authority_project_id,
            } if authority_project_id == project_id
        )
    }

    #[tracing::instrument(name = "global_db.workflow.read_watermark", level = "trace", skip_all)]
    async fn read_ingest_watermark(&self) -> Result<i64, WorkflowIndexError> {
        let snapshot = self.db().read_snapshot().await.map_err(|error| {
            tracing::warn!(%error, "workflow ingest reader unavailable");
            WorkflowIndexError::AuthorityUnavailable {
                authority: WORKFLOW_READER,
            }
        })?;
        read_ingest_watermark(&snapshot, INGEST_WATERMARK_KEY).await
    }

    #[tracing::instrument(name = "global_db.workflow.bump_watermark", level = "trace", skip_all)]
    async fn bump_ingest_watermark(&self, value: i64) -> Result<(), WorkflowIndexError> {
        self.db()
            .transact_or(writer_unavailable, async move |transaction| {
                transaction
                    .execute(
                        "INSERT INTO workflow_index_meta(key, value)
                         VALUES (?1, ?2)
                         ON CONFLICT(key) DO UPDATE SET
                             value = MAX(value, excluded.value),
                             updated_at = unixepoch()",
                        params![INGEST_WATERMARK_KEY, value],
                    )
                    .await?;
                Ok(())
            })
            .await
    }

    #[tracing::instrument(name = "global_db.workflow.upsert_run", level = "trace", skip_all)]
    async fn upsert_workflow_run(
        &self,
        run: &WorkflowRun,
        agents: &[WorkflowAgent],
    ) -> Result<(), WorkflowIndexError> {
        let run = run.clone();
        let agents = agents.to_vec();
        self.db()
            .transact_or(writer_unavailable, async move |transaction| {
                upsert_run(&transaction, &run).await?;
                for agent in &agents {
                    upsert_agent(&transaction, agent).await?;
                }
                Ok(())
            })
            .await
    }
}

const WORKFLOW_READER: &str = "workflow_sessions_reader";
const WORKFLOW_WRITER: &str = "workflow_sessions_writer";

/// A refused or failed write job, as opposed to an error raised inside the job
/// body. The sweep stops on this instead of offering the next run.
fn writer_unavailable(error: tracedecay_domain::errors::TraceDecayError) -> WorkflowIndexError {
    tracing::warn!(%error, "workflow ingest writer unavailable");
    WorkflowIndexError::AuthorityUnavailable {
        authority: WORKFLOW_WRITER,
    }
}
