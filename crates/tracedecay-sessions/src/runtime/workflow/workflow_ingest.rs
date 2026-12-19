//! Workflow-run ingest sweep.
//!
//! Scans Claude Code `wf_*` runs, keeps runs whose parent transcript belongs to
//! `project_root`, and upserts bounded run/agent summaries into `sessions.db`.

use std::collections::HashSet;
use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;
use tracedecay_capture::parse_rfc3339_timestamp;
use tracedecay_domain::ProjectId;
use tracedecay_store::TranscriptStoreError;

use crate::admission::DEFAULT_MAX_RECORDS;
use crate::runtime::shared::ProjectRootMatcher;
use crate::runtime::snapshot_observation::{
    MAX_SNAPSHOT_METADATA_BYTES, read_snapshot_text_bounded,
};
use crate::runtime::source::{
    MAX_JSONL_RECORD_BYTES, RawJsonlFrame, RawJsonlFrameReader, TranscriptDiscoveryBounds,
    TranscriptIngestError, TranscriptIngestResult, collect_files_with_ext_bounded, path_byte_len,
    run_blocking_transcript_section,
};
use crate::runtime::workflow_index::{
    WorkflowAgent, WorkflowIndexError, WorkflowIngestSink, WorkflowRun, WorkflowStatus,
};

const RESULT_SUMMARY_CAP: usize = 600;
const MAX_WORKFLOW_RUNS: usize = DEFAULT_MAX_RECORDS;
const MAX_WORKFLOW_AGENTS: usize = DEFAULT_MAX_RECORDS;
const MAX_WORKFLOW_JOURNAL_EVENTS: usize = DEFAULT_MAX_RECORDS;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct WorkflowIngestStats {
    pub runs_ingested: u64,
    pub agents_ingested: u64,
}

impl WorkflowIngestStats {
    #[must_use]
    pub fn merge(self, other: Self) -> Self {
        Self {
            runs_ingested: self.runs_ingested.saturating_add(other.runs_ingested),
            agents_ingested: self.agents_ingested.saturating_add(other.agents_ingested),
        }
    }
}

struct DiscoveredRun {
    run_id: String,
    parent_session_id: String,
    meta_path: Option<PathBuf>,
    agents_dir: PathBuf,
}

struct PreparedRun {
    workflow_run: WorkflowRun,
    agents: Vec<WorkflowAgent>,
}

/// Malformed individual runs are isolated. Authority, store availability, and
/// worker failures are returned so callers cannot claim a complete sweep.
///
/// The registered-database entry points live on the root store adapter, which
/// implements [`WorkflowIngestSink`]; this sweep sees only that port.
#[tracing::instrument(name = "sessions.workflow_ingest.sweep", level = "trace", skip_all)]
pub async fn ingest_workflow_runs_with_sink<S: WorkflowIngestSink>(
    sink: &S,
    project_id: &ProjectId,
    project_root: &Path,
    projects_dir: &Path,
) -> TranscriptIngestResult<WorkflowIngestStats> {
    ingest_workflow_runs_with_sink_and_discover(
        sink,
        project_id,
        project_root,
        projects_dir,
        discover_runs,
    )
    .await
}

async fn ingest_workflow_runs_with_sink_and_discover<S, D>(
    sink: &S,
    project_id: &ProjectId,
    project_root: &Path,
    projects_dir: &Path,
    discover: D,
) -> TranscriptIngestResult<WorkflowIngestStats>
where
    S: WorkflowIngestSink,
    D: FnOnce(&Path) -> Vec<DiscoveredRun> + Send + 'static,
{
    if !sink.matches_project_sessions_authority(project_id) {
        tracing::warn!(
            %project_id,
            reason_code = "project_sessions_authority_mismatch",
            "workflow ingest rejected non-matching session authority"
        );
        return Err(TranscriptIngestError::HostAdmission {
            provider: "claude",
            reason: "project_sessions_authority_mismatch",
            retryable: false,
            status: crate::admission::HostAdmissionStatus::Unavailable,
            detail: None,
        });
    }
    let watermark = match sink.read_ingest_watermark().await {
        Ok(watermark) => watermark,
        Err(WorkflowIndexError::AuthorityUnavailable { authority }) => {
            return Err(TranscriptIngestError::BackgroundResourceUnavailable {
                provider: "claude",
                resource: authority,
            });
        }
        Err(error) => return Err(storage_error("read workflow ingest watermark", error).into()),
    };

    let mut stats = WorkflowIngestStats::default();
    let mut max_mtime = watermark;

    let pending = {
        let project_root = project_root.to_path_buf();
        let projects_dir = projects_dir.to_path_buf();
        run_blocking_transcript_section("claude", move || {
            let runs: Vec<_> = discover(&projects_dir)
                .into_iter()
                .filter_map(|run| {
                    let modified = newest_mtime(&run);
                    (modified == 0 || modified > watermark).then_some((run, modified))
                })
                .collect();
            (!runs.is_empty()).then(|| (Arc::new(ProjectRootMatcher::new(&project_root)), runs))
        })
        .await?
    };
    let Some((project_matcher, runs)) = pending else {
        return Ok(stats);
    };
    let mut first_write_error = None;
    for (run, modified) in runs {
        let project_matcher = Arc::clone(&project_matcher);
        let prepared = run_blocking_transcript_section("claude", move || {
            prepare_discovered_run(run, &project_matcher)
        })
        .await?;
        let Some(prepared) = prepared else {
            continue;
        };
        match persist_prepared_run(sink, &prepared).await {
            Ok(run_stats) => {
                stats = stats.merge(run_stats);
                max_mtime = max_mtime.max(modified);
            }
            Err(WorkflowIndexError::InvalidArgument(_)) => {
                tracing::warn!(reason_code = "workflow_run_invalid", "invalid workflow run");
            }
            // A failure inside one run's transaction does not implicate the
            // writer, so the remaining runs are still offered.
            Err(error @ WorkflowIndexError::Db(_)) => {
                first_write_error
                    .get_or_insert_with(|| storage_error("persist workflow run", error));
            }
            // The transaction itself was refused or failed. Another run would
            // reach the same writer, so stop and let the next sweep replay.
            Err(error) => return Err(storage_error("persist workflow run", error).into()),
        }
    }
    if let Some(error) = first_write_error {
        return Err(error.into());
    }

    // Only a successful sweep may retire the runs sharing this timestamp.
    if max_mtime > watermark {
        sink.bump_ingest_watermark(max_mtime)
            .await
            .map_err(|error| storage_error("advance workflow ingest watermark", error))?;
    }

    Ok(stats)
}

fn storage_error(operation: &'static str, error: WorkflowIndexError) -> TranscriptStoreError {
    TranscriptStoreError::Storage {
        operation,
        source: Box::new(error),
    }
}

fn prepare_discovered_run(
    run: DiscoveredRun,
    project_matcher: &ProjectRootMatcher,
) -> Option<PreparedRun> {
    // Scope to this project by the owning session's recorded cwd. A run whose
    // parent thread began in another project is skipped without touching the
    // DB, the same per-session cwd filter ClaudeSource uses. This filter also
    // gates the watermark: discovery walks every project on the machine, but
    // the watermark is persisted per-store, so only in-scope runs may advance
    // it. Letting an out-of-project run raise this store's watermark could push
    // it past a still-changing target run and strand that run.
    if !run_belongs_to_project(&run, project_matcher) {
        return None;
    }

    let (mut workflow_run, mut agents) = match run.meta_path.as_deref().and_then(read_run_meta) {
        // Finished (or at least meta-written) run: authoritative roster from
        // `workflowProgress[]`.
        Some(meta) => parse_run_from_meta(&run.run_id, &run.parent_session_id, &meta),
        // In-progress / orphan dir with no meta json yet: synthesize a Running
        // run and derive the roster from journal.jsonl + present agent files.
        None => parse_run_from_dir(&run.run_id, &run.parent_session_id, &run.agents_dir),
    };

    for agent in &mut agents {
        enrich_agent_from_transcript(agent, &run.agents_dir);
    }
    if workflow_run.agent_count == 0 {
        workflow_run.agent_count = i64::try_from(agents.len()).unwrap_or(i64::MAX);
    }

    Some(PreparedRun {
        workflow_run,
        agents,
    })
}

/// Discover every workflow run under `projects_dir` by walking
/// `<slug>/<session_id>/subagents/workflows/<run_id>/`.
#[tracing::instrument(name = "sessions.workflow_ingest.discover", level = "trace", skip_all)]
fn discover_runs(projects_dir: &Path) -> Vec<DiscoveredRun> {
    let bounds = TranscriptDiscoveryBounds::from_discovered_units(MAX_WORKFLOW_RUNS);
    let mut runs = Vec::new();
    let mut discovery_bytes = 0u64;
    let Ok(slugs) = std::fs::read_dir(projects_dir) else {
        return runs;
    };
    for slug in slugs.flatten() {
        let slug_path = slug.path();
        if !slug_path.is_dir() {
            continue;
        }
        let Ok(sessions) = std::fs::read_dir(&slug_path) else {
            continue;
        };
        for session in sessions.flatten() {
            let session_path = session.path();
            if !session_path.is_dir() {
                continue;
            }
            let Some(session_name) = session_path.file_name() else {
                continue;
            };
            if path_byte_len(Path::new(session_name)) > bounds.max_path_bytes {
                continue;
            }
            let Some(session_id) = session_name.to_str().map(str::to_string) else {
                continue;
            };
            let workflows_dir = session_path.join("subagents").join("workflows");
            let Ok(run_dirs) = std::fs::read_dir(&workflows_dir) else {
                continue;
            };
            for run in run_dirs.flatten() {
                if runs.len() >= bounds.max_files {
                    return runs;
                }
                let agents_dir = run.path();
                if !agents_dir.is_dir() {
                    continue;
                }
                let Some(run_name) = agents_dir.file_name() else {
                    continue;
                };
                if path_byte_len(Path::new(run_name)) > bounds.max_path_bytes {
                    continue;
                }
                let Some(run_id) = run_name.to_str().map(str::to_string) else {
                    continue;
                };
                let meta_path = session_path
                    .join("workflows")
                    .join(format!("{run_id}.json"));
                let path_bytes = path_byte_len(&agents_dir)
                    .saturating_add(path_byte_len(&meta_path))
                    .saturating_add(session_id.len())
                    .saturating_add(run_id.len());
                if path_bytes > bounds.max_path_bytes {
                    continue;
                }
                let path_charge = u64::try_from(path_bytes).unwrap_or(u64::MAX);
                if discovery_bytes.saturating_add(path_charge) > bounds.max_discovery_bytes {
                    return runs;
                }
                discovery_bytes = discovery_bytes.saturating_add(path_charge);
                runs.push(DiscoveredRun {
                    run_id,
                    parent_session_id: session_id.clone(),
                    meta_path: meta_path.is_file().then_some(meta_path),
                    agents_dir,
                });
            }
        }
    }
    runs
}

/// Newest mtime (unix seconds) across a run's meta json and its agent-transcript
/// directory, for the incremental watermark. `0` when neither can be stat'd.
fn newest_mtime(run: &DiscoveredRun) -> i64 {
    let mut newest = 0;
    if let Some(meta) = run.meta_path.as_ref() {
        newest = newest.max(file_mtime(meta));
    }
    newest = newest.max(file_mtime(&run.agents_dir));
    newest
}

fn file_mtime(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |dur| i64::try_from(dur.as_secs()).unwrap_or(0))
}

/// Decide whether a run's owning session began inside the project described by
/// `project_matcher`, from the `cwd` recorded in the parent transcript
/// (preferred) or any agent transcript.
fn run_belongs_to_project(run: &DiscoveredRun, project_matcher: &ProjectRootMatcher) -> bool {
    let Some(cwd) = run_cwd(run) else {
        // No resolvable cwd: refuse rather than mis-attribute a run to a
        // project it may not belong to. ClaudeSource makes the same choice.
        return false;
    };
    project_matcher.contains(&cwd)
}

/// The owning session's working directory, probed from the parent transcript
/// (`<session_id>.jsonl`, two levels above `subagents/workflows/`) or, failing
/// that, an agent transcript in the run dir.
#[tracing::instrument(
    name = "sessions.workflow_ingest.resolve_cwd",
    level = "trace",
    skip_all
)]
fn run_cwd(run: &DiscoveredRun) -> Option<PathBuf> {
    // Parent transcript sits at <slug>/<session_id>.jsonl. agents_dir is
    // <slug>/<session_id>/subagents/workflows/<run_id>; `ancestors()` yields
    // nth(0)=<run_id> dir, nth(1)=workflows, nth(2)=subagents,
    // The parent transcript is that session dir's sibling with a `.jsonl` suffix
    // appended (not `with_extension`, which would
    // mangle a session id that happens to contain a dot).
    let parent_transcript = run.agents_dir.ancestors().nth(3).and_then(|session_dir| {
        let name = session_dir.file_name()?.to_str()?;
        Some(session_dir.with_file_name(format!("{name}.jsonl")))
    });
    if let Some(cwd) = parent_transcript
        .as_deref()
        .and_then(crate::runtime::hosts::claude::transcript_cwd)
    {
        return Some(cwd);
    }
    // Fall back to the first agent transcript that records a cwd.
    for path in agent_transcripts(&run.agents_dir) {
        if let Some(cwd) = crate::runtime::hosts::claude::transcript_cwd(&path) {
            return Some(cwd);
        }
    }
    None
}

/// Absolute paths to the `agent-<id>.jsonl` transcripts in a run directory,
/// excluding the sibling `.meta.json` files and `journal.jsonl`.
#[tracing::instrument(
    name = "sessions.workflow_ingest.agent_transcripts",
    level = "trace",
    skip_all
)]
fn agent_transcripts(agents_dir: &Path) -> Vec<PathBuf> {
    let bounds = TranscriptDiscoveryBounds::from_discovered_units(MAX_WORKFLOW_AGENTS);
    let mut paths: Vec<PathBuf> = collect_files_with_ext_bounded(agents_dir, "jsonl", 0, bounds)
        .paths
        .into_iter()
        .filter(|path| {
            let is_jsonl = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"));
            let named_agent = path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("agent-"));
            is_jsonl && named_agent
        })
        .collect();
    paths.sort();
    paths
}

/// Upsert one prepared run plus every agent row.
#[tracing::instrument(
    name = "sessions.workflow_ingest.persist_run",
    level = "trace",
    skip_all
)]
async fn persist_prepared_run<S: WorkflowIngestSink>(
    sink: &S,
    prepared: &PreparedRun,
) -> Result<WorkflowIngestStats, WorkflowIndexError> {
    sink.upsert_workflow_run(&prepared.workflow_run, &prepared.agents)
        .await?;
    Ok(WorkflowIngestStats {
        runs_ingested: 1,
        agents_ingested: prepared.agents.len() as u64,
    })
}

/// Read and JSON-parse a `workflows/<run_id>.json` file, or `None` when it is
/// missing or malformed (fail-open, the run is then treated as dir-only).
#[tracing::instrument(name = "sessions.workflow_ingest.read_meta", level = "trace", skip_all)]
fn read_run_meta(path: &Path) -> Option<Value> {
    let text = read_snapshot_text_bounded("claude-workflow", path, MAX_SNAPSHOT_METADATA_BYTES)
        .ok()
        .flatten()?;
    serde_json::from_str(&text).ok()
}

// Pure parsing (unit-tested; no disk access below this line).

/// Build a [`WorkflowRun`] and its agent roster from a parsed run-meta JSON
/// (`workflows/<run_id>.json`).
#[tracing::instrument(
    name = "sessions.workflow_ingest.parse_meta",
    level = "trace",
    skip_all
)]
fn parse_run_from_meta(
    run_id: &str,
    parent_session_id: &str,
    meta: &Value,
) -> (WorkflowRun, Vec<WorkflowAgent>) {
    let run_id = meta
        .get("runId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .unwrap_or(run_id)
        .to_string();

    let name = string_field(meta, "workflowName");
    let description = string_field(meta, "summary").or_else(|| string_field(meta, "description"));
    let phase_json = meta
        .get("phases")
        .filter(|phases| phases.is_array())
        .and_then(|phases| serde_json::to_string(phases).ok());
    let status = meta
        .get("status")
        .and_then(Value::as_str)
        .map_or(WorkflowStatus::Unknown, WorkflowStatus::from_disk);
    let started_ts = run_start_ts(meta);
    let ended_ts = run_end_ts(meta, started_ts);
    let result_summary = run_result_summary(meta);
    let default_model = string_field(meta, "defaultModel");

    let agents = parse_roster(&run_id, meta, default_model.as_deref());
    let agent_count = meta
        .get("agentCount")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| i64::try_from(agents.len()).unwrap_or(i64::MAX));

    (
        WorkflowRun {
            run_id,
            parent_session_id: parent_session_id.to_string(),
            name,
            description,
            phase_json,
            status,
            started_ts,
            ended_ts,
            result_summary,
            agent_count,
        },
        agents,
    )
}

/// Synthesize a Running [`WorkflowRun`] for a dir-only (in-progress / orphan)
/// run and build its roster from `journal.jsonl` plus the agent files present.
#[tracing::instrument(name = "sessions.workflow_ingest.parse_dir", level = "trace", skip_all)]
fn parse_run_from_dir(
    run_id: &str,
    parent_session_id: &str,
    agents_dir: &Path,
) -> (WorkflowRun, Vec<WorkflowAgent>) {
    let journal = read_journal(agents_dir);
    let agent_ids = roster_agent_ids(agents_dir, &journal);
    let agents: Vec<WorkflowAgent> = agent_ids
        .into_iter()
        .map(|agent_id| WorkflowAgent {
            run_id: run_id.to_string(),
            // No progress row means no human label; the agent id is the stable
            // fallback so drill-down still has a handle.
            agent_label: agent_id.clone(),
            status: journal_agent_status(&journal, &agent_id),
            agent_id,
            phase: None,
            transcript_path: None,
            agent_session_id: None,
            model: None,
            tokens: 0,
            started_ts: None,
            ended_ts: None,
        })
        .collect();

    (
        WorkflowRun {
            run_id: run_id.to_string(),
            parent_session_id: parent_session_id.to_string(),
            name: None,
            description: None,
            phase_json: None,
            status: WorkflowStatus::Running,
            started_ts: None,
            ended_ts: None,
            result_summary: None,
            agent_count: i64::try_from(agents.len()).unwrap_or(i64::MAX),
        },
        agents,
    )
}

/// Extract the agent roster from a run meta's `workflowProgress[]`, keeping only
/// `type == "workflow_agent"` entries (the array also holds `workflow_phase`
/// rows). `default_model` backfills an agent that recorded no `model`.
fn parse_roster(run_id: &str, meta: &Value, default_model: Option<&str>) -> Vec<WorkflowAgent> {
    let Some(progress) = meta.get("workflowProgress").and_then(Value::as_array) else {
        return Vec::new();
    };
    progress
        .iter()
        .filter(|entry| entry.get("type").and_then(Value::as_str) == Some("workflow_agent"))
        .map(|entry| {
            let agent_id = string_field(entry, "agentId").unwrap_or_default();
            let label = string_field(entry, "label")
                .filter(|label| !label.is_empty())
                .unwrap_or_else(|| {
                    if agent_id.is_empty() {
                        "agent".to_string()
                    } else {
                        agent_id.clone()
                    }
                });
            let status = entry
                .get("state")
                .and_then(Value::as_str)
                .map_or(WorkflowStatus::Unknown, WorkflowStatus::from_disk);
            WorkflowAgent {
                run_id: run_id.to_string(),
                agent_label: label,
                agent_id,
                phase: string_field(entry, "phaseTitle"),
                transcript_path: None,
                agent_session_id: None,
                status,
                model: string_field(entry, "model").or_else(|| default_model.map(str::to_string)),
                tokens: 0,
                started_ts: ms_field_to_secs(entry, "startedAt"),
                ended_ts: ms_field_to_secs(entry, "lastProgressAt"),
            }
        })
        .collect()
}

/// Run start time in unix seconds: `startTime` is a millisecond epoch; fall back
/// to the ISO-8601 `timestamp`.
fn run_start_ts(meta: &Value) -> Option<i64> {
    ms_field_to_secs(meta, "startTime").or_else(|| {
        meta.get("timestamp")
            .and_then(Value::as_str)
            .and_then(parse_rfc3339_timestamp)
    })
}

/// Run end time in unix seconds: `started_ts + durationMs/1000` when a duration
/// is recorded, else unknown.
fn run_end_ts(meta: &Value, started_ts: Option<i64>) -> Option<i64> {
    let started = started_ts?;
    let duration_ms = meta.get("durationMs").and_then(Value::as_i64)?;
    Some(started.saturating_add(duration_ms / 1000))
}

/// Prefer the run's dedicated `summary` string; otherwise render `result` (a
/// string or a JSON blob) to a truncated one-line slice, never the whole thing.
fn run_result_summary(meta: &Value) -> Option<String> {
    if let Some(summary) = string_field(meta, "summary") {
        return Some(crate::runtime::shared::one_line_truncated(
            &summary,
            RESULT_SUMMARY_CAP,
        ));
    }
    let result = meta.get("result")?;
    let text = match result {
        Value::Null => return None,
        Value::String(text) => text.clone(),
        other => serde_json::to_string(other).ok()?,
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(crate::runtime::shared::one_line_truncated(
        trimmed,
        RESULT_SUMMARY_CAP,
    ))
}

fn string_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// Read a millisecond-epoch numeric field and convert it to unix seconds.
fn ms_field_to_secs(value: &Value, key: &str) -> Option<i64> {
    value.get(key).and_then(Value::as_i64).map(|ms| ms / 1000)
}

// Agent transcript + journal parsing.

/// Fill in an agent's transcript-derived fields from
/// `agent-<agentId>.jsonl` when that file exists: absolute `transcript_path`,
/// summed `tokens`, `agent_session_id`, and start/end timestamps. A missing or
/// unreadable transcript leaves the roster-derived values untouched.
fn enrich_agent_from_transcript(agent: &mut WorkflowAgent, agents_dir: &Path) {
    if agent.agent_id.is_empty() {
        return;
    }
    let path = agents_dir.join(format!("agent-{}.jsonl", agent.agent_id));
    if !path.is_file() {
        return;
    }
    agent.transcript_path = Some(path.to_string_lossy().to_string());
    let summary = summarize_transcript_file(&path);
    if summary.tokens > 0 {
        agent.tokens = summary.tokens;
    }
    if agent.agent_session_id.is_none() {
        agent.agent_session_id = summary.session_id;
    }
    if agent.started_ts.is_none() {
        agent.started_ts = summary.first_ts;
    }
    if summary.last_ts.is_some() {
        agent.ended_ts = summary.last_ts;
    }
}

/// Aggregates extracted from one agent transcript.
#[derive(Debug, Default, PartialEq, Eq)]
struct TranscriptSummary {
    /// Sum of `input_tokens + output_tokens` across assistant `usage` objects.
    tokens: i64,
    session_id: Option<String>,
    first_ts: Option<i64>,
    last_ts: Option<i64>,
}

#[tracing::instrument(
    name = "sessions.workflow_ingest.summarize_transcript",
    level = "trace",
    skip_all
)]
fn summarize_transcript_file(path: &Path) -> TranscriptSummary {
    let Ok(file) = File::open(path) else {
        return TranscriptSummary::default();
    };
    let mut frames = RawJsonlFrameReader::new(BufReader::new(file), MAX_JSONL_RECORD_BYTES);
    let mut summary = TranscriptSummary::default();
    loop {
        match frames.next_frame() {
            Ok(RawJsonlFrame::Eof) | Err(_) => break,
            Ok(RawJsonlFrame::Complete { .. } | RawJsonlFrame::Partial { .. }) => {
                if let Ok(value) = serde_json::from_slice::<Value>(frames.record()) {
                    update_transcript_summary(&mut summary, &value);
                }
            }
            Ok(RawJsonlFrame::Oversized { .. } | RawJsonlFrame::BudgetExhausted { .. }) => {}
        }
    }
    summary
}

fn update_transcript_summary(summary: &mut TranscriptSummary, value: &Value) {
    if summary.session_id.is_none() {
        summary.session_id = string_field(value, "sessionId");
    }
    if let Some(ts) = value
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_timestamp)
    {
        if summary.first_ts.is_none() {
            summary.first_ts = Some(ts);
        }
        summary.last_ts = Some(ts);
    }
    summary.tokens = summary.tokens.saturating_add(line_usage_tokens(value));
}

/// Input+output tokens from a transcript line's `message.usage`, or `0` when the
/// line carries no usage (user turns, tool results, meta lines).
fn line_usage_tokens(value: &Value) -> i64 {
    let usage = value
        .get("message")
        .and_then(|message| message.get("usage"))
        .or_else(|| value.get("usage"));
    let Some(usage) = usage else {
        return 0;
    };
    let input = usage
        .get("input_tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let output = usage
        .get("output_tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    input.saturating_add(output)
}

/// One `journal.jsonl` event: a `started` / `result` (terminal) marker keyed by
/// `agentId`.
struct JournalEvent {
    event_type: String,
    agent_id: String,
}

/// Parse `journal.jsonl` into its events, skipping malformed lines. Absent
/// journal yields an empty list.
#[tracing::instrument(
    name = "sessions.workflow_ingest.read_journal",
    level = "trace",
    skip_all
)]
fn read_journal(agents_dir: &Path) -> Vec<JournalEvent> {
    let path = agents_dir.join("journal.jsonl");
    let Ok(file) = File::open(&path) else {
        return Vec::new();
    };
    let mut frames = RawJsonlFrameReader::new(BufReader::new(file), MAX_JSONL_RECORD_BYTES);
    let mut events = Vec::new();
    while events.len() < MAX_WORKFLOW_JOURNAL_EVENTS {
        match frames.next_frame() {
            Ok(RawJsonlFrame::Eof) | Err(_) => break,
            Ok(RawJsonlFrame::Complete { .. } | RawJsonlFrame::Partial { .. }) => {
                if let Ok(value) = serde_json::from_slice::<Value>(frames.record())
                    && let Some(event) = journal_event(&value)
                {
                    events.push(event);
                }
            }
            Ok(RawJsonlFrame::Oversized { .. } | RawJsonlFrame::BudgetExhausted { .. }) => {}
        }
    }
    events
}

fn journal_event(value: &Value) -> Option<JournalEvent> {
    let event_type = value.get("type").and_then(Value::as_str)?.to_string();
    let agent_id = value.get("agentId").and_then(Value::as_str)?.to_string();
    if agent_id.is_empty() {
        return None;
    }
    Some(JournalEvent {
        event_type,
        agent_id,
    })
}

/// The set of agent ids for a dir-only run: the union of journal-`started`
/// agents and `agent-<id>.jsonl` files present, so an agent that appears in
/// either source is captured.
fn roster_agent_ids(agents_dir: &Path, journal: &[JournalEvent]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let from_files = agent_transcripts(agents_dir)
        .into_iter()
        .filter_map(|path| {
            path.file_stem()
                .and_then(|s| s.to_str())
                .and_then(|s| s.strip_prefix("agent-"))
                .filter(|id| !id.is_empty())
                .map(str::to_string)
        });
    let from_journal = journal
        .iter()
        .map(|event| event.agent_id.clone())
        .filter(|id| !id.is_empty());
    for id in from_files.chain(from_journal) {
        if seen.insert(id.clone()) {
            ids.push(id);
        }
    }
    ids
}

/// Status of one agent in a dir-only run, inferred from its journal events: a
/// terminal `result` reads as Completed, otherwise Running.
fn journal_agent_status(journal: &[JournalEvent], agent_id: &str) -> WorkflowStatus {
    let mut seen = false;
    for event in journal.iter().filter(|event| event.agent_id == agent_id) {
        seen = true;
        match event.event_type.as_str() {
            "result" | "done" | "completed" => return WorkflowStatus::Completed,
            "error" | "failed" | "blocked" | "interrupted" => return WorkflowStatus::Failed,
            _ => {}
        }
    }
    if seen {
        WorkflowStatus::Running
    } else {
        WorkflowStatus::Unknown
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests;
