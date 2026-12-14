use std::hash::BuildHasher;
use std::io::Write;
#[cfg(unix)]
use std::process::Stdio;

use tempfile::TempDir;
use tracedecay_contracts::doctor::IngestRefusalCensusReadV1;
use tracedecay_project::test_support::host_admission::HostAdmissionTestRuntimeV1;
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_sessions::admission::HostAdmissionScope;
use tracedecay_sessions::runtime::hosts::cursor::{
    CursorTranscriptIngestStats, cursor_project_slug,
    try_ingest_cursor_project_sweep_capped as try_ingest_cursor_project_sweep_capped_for_project,
    try_ingest_cursor_transcript_event_capped_with_admission,
    try_ingest_cursor_user_transcript_event_capped_with_admission,
};
use tracedecay_sessions::runtime::source::TranscriptIngestResult;
use tracedecay_sessions::runtime::with_transcript_source_profile;

#[cfg(unix)]
use crate::common::{spawn_tracedecay_daemon_logged, tracedecay_command_with_home};
use crate::restart_atomicity::{
    ProjectSessionTestRuntime, assert_secret_absent_from_observation_sinks, fixture_project_id,
    mark_test_project, open_project_session_db,
};
use crate::support::{
    assert_metadata_path_eq, assert_path_text_eq, init_git_repo, init_project, init_project_at,
};

async fn ingest_cursor_transcript_event(
    event_json: &str,
    db: &ProjectSessionTestRuntime,
) -> CursorTranscriptIngestStats {
    ingest_cursor_transcript_event_capped(event_json, db, None).await
}

async fn ingest_cursor_transcript_event_capped(
    event_json: &str,
    db: &ProjectSessionTestRuntime,
    max_new_bytes: Option<u64>,
) -> CursorTranscriptIngestStats {
    with_transcript_source_profile(
        db.transcript_source_profile(),
        try_ingest_cursor_transcript_event_capped_with_admission(
            event_json,
            db.project_id().clone(),
            &db.runtime().facade(),
            max_new_bytes,
        ),
    )
    .await
    .expect("cursor transcript ingest")
}

async fn try_ingest_cursor_project_sweep_capped<S: BuildHasher>(
    project_root: &std::path::Path,
    db: &ProjectSessionTestRuntime,
    max_new_bytes: Option<u64>,
    skip_session_ids: std::collections::HashSet<String, S>,
) -> TranscriptIngestResult<CursorTranscriptIngestStats> {
    with_transcript_source_profile(
        db.transcript_source_profile(),
        try_ingest_cursor_project_sweep_capped_for_project(
            project_root,
            &db.runtime().facade(),
            db.project_id().clone(),
            max_new_bytes,
            skip_session_ids,
        ),
    )
    .await
}

fn cursor_hook_event(project: &std::path::Path, transcript: &std::path::Path) -> serde_json::Value {
    serde_json::json!({
        "session_id": "parent-session",
        "conversation_id": "conversation-1",
        "transcript_path": transcript,
        "workspace_roots": [project],
        "model": "gpt-5.5"
    })
}

fn write_cursor_parent_with_subagent(tmp: &TempDir) -> (std::path::PathBuf, std::path::PathBuf) {
    let transcripts_dir = tmp.path().join("agent-transcripts");
    std::fs::create_dir_all(&transcripts_dir).unwrap();
    let parent = transcripts_dir.join("parent-session.jsonl");
    std::fs::write(
        &parent,
        r#"{"role":"user","message":{"content":[{"type":"text","text":"Parent asks for orchard transcript research."}]}}
"#,
    )
    .unwrap();

    let subagent_dir = transcripts_dir.join("parent-session").join("subagents");
    std::fs::create_dir_all(&subagent_dir).unwrap();
    let subagent = subagent_dir.join("worker-1.jsonl");
    std::fs::write(
        &subagent,
        r#"{"role":"assistant","message":{"content":[{"type":"text","text":"Worker found orchard transcript evidence."}]}}
"#,
    )
    .unwrap();
    (parent, subagent)
}

#[tokio::test]
async fn projectless_cursor_hook_event_uses_user_session_identity() {
    let tmp = TempDir::new().unwrap();
    let transcript = tmp.path().join("general.jsonl");
    std::fs::write(
        &transcript,
        "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Remember my general preference.\"}]}}\n",
    )
    .unwrap();
    let event = serde_json::json!({
        "session_id": "general-session",
        "transcript_path": transcript,
    });
    let runtime = HostAdmissionTestRuntimeV1::profile(tmp.path().join("profile"))
        .await
        .unwrap();
    let admission = runtime.facade();

    let stats = try_ingest_cursor_user_transcript_event_capped_with_admission(
        &event.to_string(),
        &admission,
        None,
        &[],
    )
    .await
    .unwrap();

    assert_eq!(stats.messages_upserted, 1);
    let session = runtime
        .session_for_test(HostAdmissionScope::Profile, "cursor", "general-session")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(session.project_path, "user");
}

#[tokio::test]
async fn user_cursor_hook_event_rejects_registered_project_transcript_slug() {
    let tmp = TempDir::new().unwrap();
    let registered = tmp.path().join("registered-project");
    let slug = cursor_project_slug(&registered).unwrap();
    let transcript_dir = tmp
        .path()
        .join(".cursor/projects")
        .join(slug)
        .join("agent-transcripts");
    std::fs::create_dir_all(&transcript_dir).unwrap();
    let transcript = transcript_dir.join("project-session.jsonl");
    std::fs::write(
        &transcript,
        "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"registered project secret\"}]}}\n",
    )
    .unwrap();
    let event = serde_json::json!({
        "session_id": "project-session",
        "transcript_path": transcript,
        "workspace_roots": [registered],
    });
    let runtime = HostAdmissionTestRuntimeV1::profile(tmp.path().join("profile"))
        .await
        .unwrap();
    let admission = runtime.facade();

    let stats = try_ingest_cursor_user_transcript_event_capped_with_admission(
        &event.to_string(),
        &admission,
        None,
        &[registered],
    )
    .await
    .unwrap();

    assert_eq!(stats.messages_upserted, 0);
    assert!(
        runtime
            .session_for_test(HostAdmissionScope::Profile, "cursor", "project-session")
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn user_cursor_hook_event_prefers_exact_workspace_over_colliding_slug() {
    let tmp = TempDir::new().unwrap();
    let registered = tmp.path().join("work").join("foo-bar");
    let projectless = tmp.path().join("work").join("foo").join("bar");
    std::fs::create_dir_all(&registered).unwrap();
    std::fs::create_dir_all(&projectless).unwrap();
    assert_eq!(
        cursor_project_slug(&registered),
        cursor_project_slug(&projectless)
    );
    let transcript_dir = tmp
        .path()
        .join(".cursor/projects")
        .join(cursor_project_slug(&projectless).unwrap())
        .join("agent-transcripts");
    std::fs::create_dir_all(&transcript_dir).unwrap();
    let transcript = transcript_dir.join("projectless-session.jsonl");
    std::fs::write(
        &transcript,
        "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"projectless collision preference\"}]}}\n",
    )
    .unwrap();
    let event = serde_json::json!({
        "session_id": "projectless-session",
        "transcript_path": transcript,
        "workspace_roots": [projectless],
    });
    let runtime = HostAdmissionTestRuntimeV1::profile(tmp.path().join("profile"))
        .await
        .unwrap();
    let admission = runtime.facade();

    let stats = try_ingest_cursor_user_transcript_event_capped_with_admission(
        &event.to_string(),
        &admission,
        None,
        &[registered],
    )
    .await
    .unwrap();

    assert_eq!(stats.messages_upserted, 1);
    let session = runtime
        .session_for_test(HostAdmissionScope::Profile, "cursor", "projectless-session")
        .await
        .unwrap()
        .expect("exact projectless workspace should override its colliding slug");
    assert_eq!(session.project_path, "user");
}

#[tokio::test]
async fn user_cursor_hook_event_without_workspace_fails_closed_on_slug_collision() {
    let tmp = TempDir::new().unwrap();
    let registered = tmp.path().join("work").join("foo-bar");
    let colliding = tmp.path().join("work").join("foo").join("bar");
    assert_eq!(
        cursor_project_slug(&registered),
        cursor_project_slug(&colliding)
    );
    let transcript_dir = tmp
        .path()
        .join(".cursor/projects")
        .join(cursor_project_slug(&colliding).unwrap())
        .join("agent-transcripts");
    std::fs::create_dir_all(&transcript_dir).unwrap();
    let transcript = transcript_dir.join("ambiguous-session.jsonl");
    std::fs::write(
        &transcript,
        "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"ambiguous collision\"}]}}\n",
    )
    .unwrap();
    let event = serde_json::json!({
        "session_id": "ambiguous-session",
        "transcript_path": transcript,
    });
    let runtime = HostAdmissionTestRuntimeV1::profile(tmp.path().join("profile"))
        .await
        .unwrap();
    let admission = runtime.facade();

    let stats = try_ingest_cursor_user_transcript_event_capped_with_admission(
        &event.to_string(),
        &admission,
        None,
        &[registered],
    )
    .await
    .unwrap();

    assert_eq!(stats.messages_upserted, 0);
    assert!(
        runtime
            .session_for_test(HostAdmissionScope::Profile, "cursor", "ambiguous-session")
            .await
            .unwrap()
            .is_none()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn cursor_pre_compact_cli_callback_routes_pressure_and_does_not_ingest_transcript() {
    let tmp = TempDir::new().unwrap();
    let home = tmp.path().join("home");
    let profile = home.join(".tracedecay");
    let project = tmp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let project_id = mark_test_project(&project);
    // Since `c24e4a62a` the hook resolves its project root through the
    // initialized-store gate, exactly like production installs: `init` creates
    // the project store, and only then does the daemon mount a project LCM
    // authority. Enrollment alone leaves the route reporting `unavailable`.
    let daemon_log = tmp.path().join("cursor-pre-compact-daemon.log");
    let mut daemon = spawn_tracedecay_daemon_logged(&home, &daemon_log, |_| {});
    crate::common::initialize_tracedecay_cli_project(&home, &project);

    let transcript = tmp.path().join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        r#"{"role":"user","message":{"content":[{"type":"text","text":"First durable decision: publish only authenticated native compaction payloads."}]}}
{"role":"assistant","message":{"content":[{"type":"text","text":"Cursor exposes pressure without native summary content; the daemon-owned store stays empty."}]}}
{"role":"user","message":{"content":[{"type":"text","text":"Fresh tail should remain replayable."}]}}
{"role":"assistant","message":{"content":[{"type":"text","text":"Acknowledged fresh tail."}]}}
"#,
    )
    .unwrap();

    let warmup_event = serde_json::json!({
        "hook_event_name": "preCompact",
        "session_id": "warmup-session",
        "conversation_id": "warmup-conversation",
        "transcript_path": transcript,
        "workspace_roots": [project.clone()],
        "message_count": 4,
        "messages_to_compact": 2,
        "context_tokens": 124000,
        "context_window_size": 128000
    })
    .to_string();
    let warmup_deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    let warmup_outcome = loop {
        let mut hook = tracedecay_command_with_home(&home);
        let mut child = hook
            .arg("hook-cursor-pre-compact")
            .current_dir(&project)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(child.stdin.take().unwrap(), "{warmup_event}").unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "warmup CLI hook failed: {output:?}"
        );
        assert_eq!(output.stdout, b"{}\n");
        let analytics = find_hook_analytics_rows(&profile);
        let row = latest_pre_compact_row(&analytics, "warmup-session")
            .expect("warmup completion telemetry");
        let reason = row["disposition"]["reason_code"].as_str().unwrap_or("");
        if reason == "no_backlog_to_compress" {
            break reason.to_owned();
        }
        let retryable = matches!(
            (
                row["disposition"]["status"].as_str(),
                row["disposition"]["class"].as_str(),
                reason
            ),
            (Some("unavailable"), _, "lcm_daemon_authority_unavailable")
                | (Some("degraded"), Some("timeout"), "hook_timeout")
                | (Some("unavailable"), Some("transport"), _)
        );
        assert!(
            retryable,
            "unexpected warmup preCompact outcome: {row:?}; daemon log: {}",
            std::fs::read_to_string(&daemon_log).unwrap_or_default()
        );
        assert!(
            std::time::Instant::now() < warmup_deadline,
            "daemon never warmed through startup: {analytics:?}; daemon log: {}",
            std::fs::read_to_string(&daemon_log).unwrap_or_default()
        );
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    assert_eq!(warmup_outcome, "no_backlog_to_compress");

    let event = serde_json::json!({
        "hook_event_name": "preCompact",
        "session_id": "cursor-session",
        "conversation_id": "conversation-1",
        "transcript_path": transcript,
        "workspace_roots": [project],
        "message_count": 4,
        "messages_to_compact": 2,
        "context_tokens": 124000,
        "context_window_size": 128000
    });
    let mut hook = tracedecay_command_with_home(&home);
    let mut child = hook
        .arg("hook-cursor-pre-compact")
        .current_dir(&project)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(child.stdin.take().unwrap(), "{}", event).unwrap();
    let output = child.wait_with_output().unwrap();
    let daemon_diagnostics = std::fs::read_to_string(&daemon_log)
        .unwrap_or_else(|error| format!("daemon log unavailable: {error}"));
    assert!(
        output.status.success(),
        "Cursor preCompact CLI callback failed: {}; daemon log: {daemon_diagnostics}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        output.stdout, b"{}\n",
        "Cursor preCompact must preserve the fail-open host acknowledgement"
    );
    assert!(
        output.stderr.is_empty(),
        "Cursor preCompact must stay quiet unless RUST_LOG is explicit: {:?}",
        output.stderr
    );
    // The project shard path is storage-layout derived; search the isolated
    // profile for the bounded length-only telemetry rows instead of assuming
    // the shard's directory name.
    let analytics = find_hook_analytics_rows(&profile);
    let final_outcome = latest_pre_compact_row(&analytics, "cursor-session")
        .expect("final preCompact completion telemetry");
    assert_eq!(
        final_outcome["disposition"]["reason_code"].as_str(),
        Some("no_backlog_to_compress")
    );
    assert!(
        analytics.iter().any(|row| {
            row["event"] == "hook_invoked"
                && row["agent"] == "cursor"
                && row["hook_name"] == "preCompact"
                && row["session_id"] == "cursor-session"
                && row["payload_bytes"].as_u64().is_some_and(|bytes| bytes > 0)
        }),
        "preCompact invocation must retain bounded telemetry: {analytics:?}"
    );
    assert!(
        analytics.iter().any(|row| {
            row["event"] == "hook_completed"
                && row["agent"] == "cursor"
                && row["hook_name"] == "preCompact"
                && row["session_id"] == "cursor-session"
                && row["daemon_call_count"] == 1
        }),
        "preCompact completion must record the one typed daemon call: {analytics:?}"
    );
    assert!(
        analytics.iter().any(|row| {
            row["event"] == "hook_completed"
                && row["agent"] == "cursor"
                && row["hook_name"] == "preCompact"
                && row["session_id"] == "cursor-session"
                && row["disposition"]["status"] == "supported"
                && row["disposition"]["reason_code"] == "no_backlog_to_compress"
        }),
        "the actual CLI callback must observe the daemon pressure effect: {analytics:?}"
    );

    // The daemon is the sole writer authority for its session store. Stop it
    // before mounting the persisted database for post-run assertions.
    daemon.kill_and_wait().unwrap();
    let runtime = HostAdmissionTestRuntimeV1::project(&profile, &project, project_id)
        .await
        .unwrap();
    // Compaction may create a session identity for the pressure event, but it
    // must not persist the transcript the host only attached as path metadata.
    assert_eq!(
        runtime
            .project_session_message_count_for_test()
            .await
            .unwrap(),
        0,
        "pressure-only compaction must not ingest the transcript"
    );
    let lcm_status = runtime
        .lcm_status_for_test("cursor", Some("cursor-session"))
        .await
        .unwrap();
    assert_eq!(lcm_status.raw_message_count, 0);
    assert_eq!(lcm_status.summary_node_count, 0);
}

#[cfg(unix)]
fn find_hook_analytics_rows(profile: &std::path::Path) -> Vec<serde_json::Value> {
    let mut rows = Vec::new();
    let mut stack = vec![profile.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path
                .file_name()
                .is_some_and(|name| name == "hook_analytics.jsonl")
            {
                let contents = std::fs::read_to_string(&path).unwrap_or_default();
                rows.extend(
                    contents
                        .lines()
                        .filter_map(|line| serde_json::from_str(line).ok()),
                );
            }
        }
    }
    rows
}

#[cfg(unix)]
fn latest_pre_compact_row<'a>(
    rows: &'a [serde_json::Value],
    session_id: &str,
) -> Option<&'a serde_json::Value> {
    rows.iter().rev().find(|row| {
        row["event"] == "hook_completed"
            && row["agent"] == "cursor"
            && row["hook_name"] == "preCompact"
            && row["session_id"] == session_id
    })
}

#[tokio::test]
async fn cursor_transcript_ingest_populates_searchable_messages() {
    let tmp = TempDir::new().unwrap();
    let profile = tmp.path().join("profile");
    let project = tmp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    init_git_repo(&project);
    let project_id = mark_test_project(&project);

    let transcript = tmp.path().join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        r#"{"role":"user","message":{"content":[{"type":"text","text":"Please check billing ingestion from Cursor transcripts."}]}}
{"role":"assistant","message":{"content":[{"type":"text","text":"The billing ingestion plan is ready."},{"type":"tool_use","name":"tracedecay_context","input":{"task":"billing ingestion"}}]}}
"#,
    )
    .unwrap();

    let runtime = HostAdmissionTestRuntimeV1::project(&profile, &project, project_id.clone())
        .await
        .unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "conversation_id": "conversation-1",
        "transcript_path": transcript,
        "cwd": project,
        "model": "gpt-5.5"
    });

    let stats = try_ingest_cursor_transcript_event_capped_with_admission(
        &event.to_string(),
        project_id,
        &runtime.facade(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(stats.sessions_upserted, 1);
    assert_eq!(stats.messages_upserted, 2);
    assert!(
        runtime
            .database_path(HostAdmissionScope::Project)
            .unwrap()
            .exists()
    );

    let results = runtime
        .search_project_session_messages_for_test(
            "cursor",
            Some(project.to_string_lossy().as_ref()),
            "billing ingestion",
            10,
        )
        .await
        .unwrap();
    assert_eq!(results.len(), 2);
    assert_eq!(results[0].session.session_id, "cursor-session");
    assert_eq!(
        results[0].session.transcript_path.as_deref(),
        transcript.to_str()
    );
    assert!(
        results
            .iter()
            .any(|hit| hit.message.tool_names.as_deref() == Some("tracedecay_context"))
    );
    let session_metadata: serde_json::Value =
        serde_json::from_str(results[0].session.metadata_json.as_deref().unwrap()).unwrap();
    assert_metadata_path_eq(&session_metadata["cursor_session_cwd"], &project);
    assert_metadata_path_eq(&session_metadata["cursor_session_worktree"], &project);
    assert_eq!(
        session_metadata["cursor_session_location_provenance"].as_str(),
        Some("workspace_root")
    );
    assert!(session_metadata.get("cursor_session_git_branch").is_none());
    let message_metadata: serde_json::Value =
        serde_json::from_str(results[0].message.metadata_json.as_deref().unwrap()).unwrap();
    assert_metadata_path_eq(&message_metadata["cursor_session_cwd"], &project);
    assert_metadata_path_eq(&message_metadata["cursor_session_worktree"], &project);
    assert_eq!(
        message_metadata["cursor_session_location_provenance"].as_str(),
        Some("workspace_root")
    );
    assert!(message_metadata.get("cursor_session_git_branch").is_none());
}

#[tokio::test]
async fn cursor_transcript_ingest_reads_nested_dispatch_tool_input_model() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    init_git_repo(&project);

    // A record that is one dispatch renders as that dispatch, model and all; a
    // record holding text beside dispatches stays one message carrying them.
    let transcript = tmp.path().join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        r#"{"role":"assistant","message":{"content":[{"type":"tool_use","id":"call-a","name":"Subagent","input":{"model":"gpt-5.5-high","prompt":"Review the storage routing."}}]}}
{"role":"assistant","message":{"content":[{"type":"text","text":"Launching the memory reviewer."},{"type":"tool_use","id":"call-b","name":"Subagent","input":{"model":"claude-opus-4-8-thinking-max","prompt":"Review the memory routing."}}]}}
"#,
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [project],
        "cwd": project
    });

    ingest_cursor_transcript_event(&event.to_string(), &db).await;

    let results = db
        .search_session_messages("cursor", None, "routing", 10)
        .await;
    let mut rows = results
        .iter()
        .map(|hit| {
            (
                hit.message.message_id.as_str(),
                hit.message.kind.as_deref(),
                hit.message.model.as_deref(),
            )
        })
        .collect::<Vec<_>>();
    rows.sort_by_key(|row| row.1);
    assert_eq!(
        rows.iter()
            .map(|(_, kind, model)| (*kind, *model))
            .collect::<Vec<_>>(),
        vec![
            (Some("message"), None),
            (Some("tool_dispatch"), Some("gpt-5.5-high")),
        ]
    );
    let dispatch = rows
        .iter()
        .find(|(_, kind, _)| *kind == Some("tool_dispatch"))
        .expect("the dispatch-only observation is searchable");
    assert_eq!(dispatch.0, "cursor-session:tool_dispatch:call-a");
    let mixed = results
        .iter()
        .find(|hit| hit.message.kind.as_deref() == Some("message"))
        .expect("the mixed observation remains one searchable message");
    assert_eq!(mixed.message.tool_names.as_deref(), Some("Subagent"));
    assert!(
        mixed
            .message
            .text
            .contains("Launching the memory reviewer.")
    );
    assert!(mixed.message.text.contains("Review the memory routing."));
    assert!(
        results
            .iter()
            .all(|hit| { hit.message.message_id != "cursor-session:tool_dispatch:call-b" })
    );
    for hit in results
        .iter()
        .filter(|hit| hit.message.kind.as_deref() == Some("tool_dispatch"))
    {
        let metadata: serde_json::Value =
            serde_json::from_str(hit.message.metadata_json.as_deref().unwrap()).unwrap();
        assert_metadata_path_eq(&metadata["cursor_session_cwd"], &project);
        assert_metadata_path_eq(&metadata["cursor_session_worktree"], &project);
        assert_eq!(
            metadata["cursor_session_location_provenance"].as_str(),
            Some("workspace_root")
        );
        assert!(metadata.get("cursor_session_git_branch").is_none());
    }
}

#[tokio::test]
async fn cursor_transcript_ingest_reads_display_model_fields() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);

    let transcript = tmp.path().join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        r#"{"role":"assistant","message":{"modelDisplayName":"gpt-5.5-cursor-display","content":[{"type":"text","text":"Display model field should price correctly."}]}}
"#,
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });

    let stats = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(stats.messages_upserted, 1);

    let results = db
        .search_session_messages("cursor", None, "price correctly", 10)
        .await;
    assert_eq!(results.len(), 1);
    assert_eq!(
        results[0].message.model.as_deref(),
        Some("gpt-5.5-cursor-display")
    );
}

#[tokio::test]
async fn cursor_transcript_ingest_stores_block_text_and_tool_calls_in_raw_lcm() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);

    let transcript = tmp.path().join("cursor-session.jsonl");
    let content = serde_json::json!([
        {"type": "text", "text": "Inspect this image payload."},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,abcd"}}
    ]);
    let tool_calls = serde_json::json!([
        {
            "id": "call-1",
            "type": "function",
            "function": {
                "name": "read_file",
                "arguments": {"path": "src/lib.rs"}
            }
        }
    ]);
    std::fs::write(
        &transcript,
        format!(
            "{}\n",
            serde_json::json!({
                "role": "assistant",
                "message": {
                    "id": "cursor-structured",
                    "role": "assistant",
                    "content": content,
                    "tool_calls": tool_calls
                }
            })
        ),
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });

    let stats = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(stats.messages_upserted, 1);

    let raw = db
        .lcm_load_raw_message("cursor", "cursor-structured")
        .await
        .expect("raw structured message should exist");
    assert_eq!(raw.content, "Inspect this image payload.");

    let metadata: serde_json::Value =
        serde_json::from_str(raw.metadata_json.as_deref().unwrap()).unwrap();
    assert_eq!(metadata["tool_calls"], tool_calls);
}

#[tokio::test]
async fn cursor_text_blocks_are_stored_as_their_text() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);

    let transcript = tmp.path().join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        r#"{"role":"user","message":{"content":[{"type":"text","text":"cursornow alpha: question"},{"type":"text","text":"second block"}]}}
{"role":"assistant","message":{"content":[{"type":"text","text":"cursornow beta: reply"},{"type":"tool_use","id":"call_1","name":"Shell","input":{"command":"echo hi"}}]}}
"#,
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });
    ingest_cursor_transcript_event(&event.to_string(), &db).await;

    let mut texts = db
        .search_session_messages("cursor", None, "cursornow", 10)
        .await
        .into_iter()
        .map(|hit| hit.message.text)
        .collect::<Vec<_>>();
    texts.sort();
    assert_eq!(
        texts,
        vec![
            "cursornow alpha: question\n\nsecond block",
            "cursornow beta: reply"
        ]
    );
}

#[tokio::test]
async fn cursor_tool_use_blocks_populate_tool_event_metadata() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);

    let transcript = tmp.path().join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        r#"{"role":"assistant","message":{"content":[{"type":"text","text":"Running a shell command to list files."},{"type":"tool_use","id":"call_1","name":"Shell","input":{"command":"echo hi"}}]}}
"#,
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });

    let stats = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    // No additional rows beyond the single assistant row: tool events are
    // metadata on the existing row, not separate rows.
    assert_eq!(stats.messages_upserted, 1);

    let results = db
        .search_session_messages("cursor", None, "shell command", 10)
        .await;
    assert_eq!(results.len(), 1);
    let assistant = &results[0];
    assert_eq!(assistant.message.tool_names.as_deref(), Some("Shell"));
    assert_eq!(
        assistant.message.text,
        "Running a shell command to list files."
    );

    let metadata: serde_json::Value =
        serde_json::from_str(assistant.message.metadata_json.as_deref().unwrap()).unwrap();
    let tool_events = metadata["tool_events"]
        .as_array()
        .expect("assistant row should carry tool_events metadata");
    assert_eq!(tool_events.len(), 1);
    assert_eq!(tool_events[0]["type"], "tool_use");
    assert_eq!(tool_events[0]["tool_name"], "Shell");
    assert_eq!(tool_events[0]["call_id"], "call_1");
    assert!(tool_events[0]["input_bytes"].as_u64().unwrap() > 0);
}

/// Cursor's transcript JSONL writes `tool_use` blocks without ids. Those calls
/// are served without one and the row names the gap, instead of every call on
/// the record sharing the capture's record-rooted fallback id; a block that
/// does carry an id keeps it.
#[tokio::test]
async fn cursor_tool_calls_without_host_ids_are_served_without_ids() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);

    let transcript = tmp.path().join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        concat!(
            r#"{"role":"assistant","message":{"content":[{"type":"text","text":"Reading the retry module."},{"type":"tool_use","name":"Read","input":{"path":"lib.rs"}},{"type":"tool_use","name":"Shell","input":{"command":"ls"}}]}}"#,
            "\n",
            r#"{"role":"assistant","message":{"content":[{"type":"text","text":"Listing the workspace."},{"type":"tool_use","id":"call_1","name":"Shell","input":{"command":"ls"}}]}}"#,
            "\n",
        ),
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });
    let stats = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(stats.messages_upserted, 2);

    let metadata = |query: &str| {
        let db = &db;
        let query = query.to_owned();
        async move {
            let results = db.search_session_messages("cursor", None, &query, 10).await;
            assert_eq!(results.len(), 1, "{query}");
            serde_json::from_str::<serde_json::Value>(
                results[0].message.metadata_json.as_deref().unwrap(),
            )
            .unwrap()
        }
    };

    let unrecorded = metadata("retry").await;
    assert_eq!(
        unrecorded["tool_calls"],
        serde_json::json!([
            {"type": "function", "function": {"name": "Read", "arguments": {"path": "lib.rs"}}},
            {"type": "function", "function": {"name": "Shell", "arguments": {"command": "ls"}}},
        ])
    );
    assert_eq!(
        unrecorded["tool_events"],
        serde_json::json!([
            {"type": "tool_use", "tool_name": "Read", "input_bytes": 17},
            {"type": "tool_use", "tool_name": "Shell", "input_bytes": 16},
        ])
    );
    assert_eq!(unrecorded["tool_call_id_coverage"], "host_unrecorded");
    assert_eq!(unrecorded.get("tool_use_id"), None);

    let recorded = metadata("workspace").await;
    assert_eq!(recorded["tool_calls"][0]["id"], "call_1");
    assert_eq!(recorded["tool_events"][0]["call_id"], "call_1");
    assert_eq!(recorded.get("tool_call_id_coverage"), None);
}

#[tokio::test]
async fn cursor_transcript_ingest_retries_after_mid_batch_db_failure() {
    let tmp = TempDir::new().unwrap();
    let profile = tmp.path().join("profile");
    let project = init_project(&tmp);
    let project_id = mark_test_project(&project);
    let transcript = tmp.path().join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        r#"{"role":"user","message":{"content":[{"type":"text","text":"Replay this line after failure."}]}}
"#,
    )
    .unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });
    // Keep the registered authority alive, then deliberately fail its message
    // writes so ingest exercises the exact retained runtime against the damage.
    let broken_db = HostAdmissionTestRuntimeV1::project(&profile, &project, project_id.clone())
        .await
        .unwrap();
    let db_path = broken_db
        .database_path(HostAdmissionScope::Project)
        .unwrap()
        .to_path_buf();
    let broken_conn = rusqlite::Connection::open(&db_path).unwrap();
    broken_conn
        .execute_batch(
            "CREATE TRIGGER fail_cursor_message_write BEFORE INSERT ON lcm_raw_messages
             BEGIN SELECT RAISE(ABORT, 'injected message write failure'); END;",
        )
        .unwrap();

    // The failed pass either surfaces the write failure or admits nothing.
    if let Ok(first) = try_ingest_cursor_transcript_event_capped_with_admission(
        &event.to_string(),
        project_id.clone(),
        &broken_db.facade(),
        None,
    )
    .await
    {
        assert_eq!(first.sessions_upserted, 0);
        assert_eq!(first.messages_upserted, 0);
    }
    drop(broken_db);
    broken_conn
        .execute_batch("DROP TRIGGER fail_cursor_message_write;")
        .unwrap();
    drop(broken_conn);

    // Once the failure clears, the retry ingests the same line because the
    // failed pass did not advance the cursor.
    let repaired_db = HostAdmissionTestRuntimeV1::project(&profile, &project, project_id.clone())
        .await
        .unwrap();
    let second = try_ingest_cursor_transcript_event_capped_with_admission(
        &event.to_string(),
        project_id,
        &repaired_db.facade(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(second.sessions_upserted, 1);
    assert_eq!(second.messages_upserted, 1);

    let hits = repaired_db
        .search_project_session_messages_for_test("cursor", None, "Replay this line", 10)
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
}

#[tokio::test]
async fn cursor_transcript_ingest_uses_cwd_root_in_multi_root_workspace() {
    let tmp = TempDir::new().unwrap();
    let root_a = tmp.path().join("root-a");
    let root_b = tmp.path().join("root-b");
    init_project_at(&root_a);
    init_project_at(&root_b);
    let cwd_b = root_b.join("workspace");
    std::fs::create_dir_all(&cwd_b).unwrap();
    let transcript = root_b.join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        r#"{"role":"user","message":{"content":[{"type":"text","text":"Route this to root B."}]}}
"#,
    )
    .unwrap();

    let db = open_project_session_db(&root_b).await.unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [root_a, root_b],
        "cwd": cwd_b
    });

    let stats = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(stats.messages_upserted, 1);
    let session = db
        .get_session("cursor", "cursor-session")
        .await
        .expect("session should be stored under root B");
    assert_path_text_eq(&session.project_path, &root_b);
    assert_eq!(session.project_key, db.project_id().as_str());
}

#[tokio::test]
async fn cursor_transcript_ingest_cap_defers_large_backlog() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);

    let transcript = tmp.path().join("cursor-session.jsonl");
    let large_text = "x".repeat(2048);
    std::fs::write(
        &transcript,
        format!(
            "{{\"role\":\"user\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{large_text}\"}}]}}}}\n"
        ),
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });

    let capped = ingest_cursor_transcript_event_capped(&event.to_string(), &db, Some(128)).await;
    assert_eq!(capped.messages_upserted, 1);

    let uncapped = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(uncapped.messages_upserted, 0);
}

#[tokio::test]
async fn cursor_subagent_transcript_ingests_as_child_session() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let (parent, _subagent) = write_cursor_parent_with_subagent(&tmp);

    let db = open_project_session_db(&project).await.unwrap();
    let event = cursor_hook_event(&project, &parent);

    let stats = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(stats.sessions_upserted, 2);
    assert_eq!(stats.messages_upserted, 2);

    let child = db
        .get_session("cursor", "worker-1")
        .await
        .expect("subagent session should be stored");
    assert_eq!(child.parent_session_id.as_deref(), Some("parent-session"));
    assert!(child.is_subagent);
    assert_eq!(child.agent_id.as_deref(), Some("worker-1"));

    let results = db
        .search_session_messages("cursor", None, "orchard evidence", 10)
        .await;
    assert!(results.iter().any(|hit| {
        hit.session.session_id == "worker-1"
            && hit.session.parent_session_id.as_deref() == Some("parent-session")
    }));
}

#[tokio::test]
async fn cursor_subagent_child_messages_inherit_parent_dispatch_model() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcripts_dir = tmp.path().join("agent-transcripts");
    std::fs::create_dir_all(&transcripts_dir).unwrap();
    let parent = transcripts_dir.join("parent-session.jsonl");
    std::fs::write(
        &parent,
        r#"{"role":"assistant","message":{"content":[{"type":"tool_use","id":"toolu-worker-1","name":"Subagent","input":{"agent_id":"worker-1","model":"claude-opus-4-8-thinking-max","prompt":"Review child pricing."}}]}}
"#,
    )
    .unwrap();
    let subagent_dir = transcripts_dir.join("parent-session").join("subagents");
    std::fs::create_dir_all(&subagent_dir).unwrap();
    std::fs::write(
        subagent_dir.join("worker-1.jsonl"),
        r#"{"role":"assistant","message":{"content":[{"type":"text","text":"priced child transcript model evidence"}]}}
"#,
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = cursor_hook_event(&project, &parent);

    let stats = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(stats.sessions_upserted, 2);
    assert_eq!(stats.messages_upserted, 2);

    let results = db
        .search_session_messages("cursor", None, "priced child transcript", 10)
        .await;
    let child_hit = results
        .iter()
        .find(|hit| hit.session.session_id == "worker-1")
        .expect("expected child transcript hit");
    assert_eq!(
        child_hit.message.model.as_deref(),
        Some("claude-opus-4-8-thinking-max")
    );
}

#[tokio::test]
async fn cursor_subagent_ingestion_is_incremental_per_file() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let (parent, subagent) = write_cursor_parent_with_subagent(&tmp);

    let db = open_project_session_db(&project).await.unwrap();
    let event = cursor_hook_event(&project, &parent);
    let first = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(first.messages_upserted, 2);

    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&subagent)
        .unwrap();
    file.write_all(
        b"{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Worker appended orchard followup.\"}]}}\n",
    )
    .unwrap();
    drop(file);

    let second = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(second.sessions_upserted, 1);
    assert_eq!(second.messages_upserted, 1);

    let child_hits = db
        .search_session_messages("cursor", None, "orchard", 10)
        .await
        .into_iter()
        .filter(|hit| {
            hit.session.is_subagent
                && hit.session.parent_session_id.as_deref() == Some("parent-session")
        })
        .collect::<Vec<_>>();
    assert_eq!(child_hits.len(), 2);
    assert!(
        child_hits
            .iter()
            .all(|hit| hit.session.session_id == "worker-1")
    );
}

/// Replace `path` the way editors and hosts do: write a sibling temp file and
/// rename it over the original, so the transcript gets a new inode.
fn atomically_replace(path: &std::path::Path, contents: &str) {
    let staged = path.with_extension("jsonl.tmp");
    std::fs::write(&staged, contents).unwrap();
    std::fs::rename(&staged, path).unwrap();
}

#[tokio::test]
async fn cursor_transcript_replaced_by_rename_ingests_only_new_records() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcripts_dir = tmp.path().join("agent-transcripts");
    std::fs::create_dir_all(&transcripts_dir).unwrap();
    let transcript = transcripts_dir.join("parent-session.jsonl");
    let original = concat!(
        r#"{"role":"user","message":{"content":[{"type":"text","text":"Plan the lantern migration."}]}}"#,
        "\n",
        r#"{"role":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}"#,
        "\n",
        r#"{"role":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}"#,
        "\n",
        r#"{"role":"user","message":{"content":[{"type":"text","text":"Now draft the lantern rollout."}]}}"#,
        "\n",
    );
    std::fs::write(&transcript, original).unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = cursor_hook_event(&project, &transcript).to_string();
    let first = ingest_cursor_transcript_event(&event, &db).await;
    assert_eq!(first.messages_upserted, 4);
    assert_eq!(db.session_message_count().await.unwrap(), 4);

    atomically_replace(&transcript, original);
    let identical = ingest_cursor_transcript_event(&event, &db).await;
    assert_eq!(identical.messages_upserted, 0);
    assert_eq!(db.session_message_count().await.unwrap(), 4);

    let appended = format!(
        "{original}{}\n{}\n",
        r#"{"role":"assistant","message":{"content":[{"type":"text","text":"Rollout drafted for the lantern fleet."}]}}"#,
        r#"{"role":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}"#,
    );
    atomically_replace(&transcript, &appended);
    let grown = ingest_cursor_transcript_event(&event, &db).await;
    assert_eq!(grown.messages_upserted, 2);
    assert_eq!(db.session_message_count().await.unwrap(), 6);

    let replayed = ingest_cursor_transcript_event(&event, &db).await;
    assert_eq!(replayed.messages_upserted, 0);
    assert_eq!(db.session_message_count().await.unwrap(), 6);
}

#[tokio::test]
async fn cursor_parent_and_subagent_offsets_do_not_collide() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let (parent, _subagent) = write_cursor_parent_with_subagent(&tmp);

    let db = open_project_session_db(&project).await.unwrap();
    let event = cursor_hook_event(&project, &parent);
    let stats = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(stats.messages_upserted, 2);

    let parent_message = db
        .get_session_message("cursor", "parent-session:0")
        .await
        .expect("parent offset-derived id should exist");
    let child_message = db
        .get_session_message("cursor", "worker-1:0")
        .await
        .expect("subagent offset-derived id should exist");

    assert_eq!(parent_message.session_id, "parent-session");
    assert_eq!(child_message.session_id, "worker-1");
    assert_ne!(parent_message.message_id, child_message.message_id);
}

#[tokio::test]
async fn cursor_transcript_ingest_derives_timestamps_from_timestamp_tags() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);

    // Cursor transcripts carry no structured timestamps; the injected
    // <timestamp> tag in user prompts is the only per-message signal. The
    // assistant line between the two tags must inherit (carry forward) the
    // first tag's timestamp.
    let transcript = tmp.path().join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        r#"{"role":"user","message":{"content":[{"type":"text","text":"<timestamp>Wednesday, Jun 10, 2026, 9:11 AM (UTC+2)</timestamp>\nFirst day question about chronology."}]}}
{"role":"assistant","message":{"content":[{"type":"text","text":"First day answer about chronology."}]}}
{"role":"user","message":{"content":[{"type":"text","text":"<timestamp>Thursday, Jun 11, 2026, 8:00 AM (UTC+2)</timestamp>\nSecond day question about chronology."}]}}
"#,
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });
    let stats = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(stats.messages_upserted, 3);

    let mut hits = db
        .search_session_messages("cursor", None, "chronology", 10)
        .await;
    hits.sort_by_key(|hit| hit.message.ordinal);
    assert_eq!(hits.len(), 3);

    // 2026-06-10T09:11:00+02:00 and 2026-06-11T08:00:00+02:00.
    let day_one = 1_781_075_460;
    let day_two = 1_781_157_600;
    assert_eq!(hits[0].message.timestamp, Some(day_one));
    assert_eq!(hits[1].message.timestamp, Some(day_one));
    assert_eq!(hits[2].message.timestamp, Some(day_two));

    // The session window derives from the first/last message timestamps.
    let session = db.get_session("cursor", "cursor-session").await.unwrap();
    assert_eq!(session.started_at, Some(day_one));
    assert_eq!(session.ended_at, Some(day_two));

    // The LCM raw store (what the dashboard timeline reads) is dated too.
    let raw = db
        .lcm_load_raw_message("cursor", &hits[0].message.message_id)
        .await
        .expect("raw message should exist");
    assert_eq!(raw.timestamp, Some(day_one));

    // Cursor transcripts carry no token counters (verified against real
    // files); ingest must not fabricate a usage object for the savings tab.
    for hit in &hits {
        let metadata: serde_json::Value =
            serde_json::from_str(hit.message.metadata_json.as_deref().unwrap()).unwrap();
        assert!(
            metadata.get("usage").is_none(),
            "cursor rows are usage-free"
        );
    }
}

#[tokio::test]
async fn cursor_transcript_ingest_falls_back_to_file_mtime_without_tags() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);

    let transcript = tmp.path().join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        r#"{"role":"assistant","message":{"content":[{"type":"text","text":"Untagged line about mtime fallback."}]}}
"#,
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });
    let stats = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(stats.messages_upserted, 1);

    let hits = db
        .search_session_messages("cursor", None, "mtime fallback", 10)
        .await;
    assert_eq!(hits.len(), 1);
    let now = i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs(),
    )
    .unwrap();
    let timestamp = hits[0]
        .message
        .timestamp
        .expect("untagged lines must fall back to the transcript mtime");
    assert!(
        (now - timestamp).abs() < 300,
        "mtime fallback should be near now, got {timestamp} vs {now}"
    );
}

/// Writes a parent + subagent transcript pair in the real on-disk layout the
/// catch-up sweep scans: `<home>/.cursor/projects/<slug>/agent-transcripts/
/// <session>/<session>.jsonl` (+ `<session>/subagents/<child>.jsonl`).
fn write_sweep_fixture(
    home: &std::path::Path,
    project: &std::path::Path,
) -> (std::path::PathBuf, std::path::PathBuf) {
    let slug = cursor_project_slug(project).unwrap();
    let session_dir = home
        .join(".cursor")
        .join("projects")
        .join(slug)
        .join("agent-transcripts")
        .join("sweep-session");
    let subagent_dir = session_dir.join("subagents");
    std::fs::create_dir_all(&subagent_dir).unwrap();
    let parent = session_dir.join("sweep-session.jsonl");
    std::fs::write(
        &parent,
        r#"{"role":"user","message":{"content":[{"type":"text","text":"Historic parent message about orchard catchup."}]}}
"#,
    )
    .unwrap();
    let child = subagent_dir.join("sweep-worker.jsonl");
    std::fs::write(
        &child,
        r#"{"role":"assistant","message":{"content":[{"type":"text","text":"Historic worker message about orchard catchup."}]}}
"#,
    )
    .unwrap();
    (parent, child)
}

#[tokio::test]
async fn cursor_sweep_ingests_historical_transcripts() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let home = tmp.path().join("home");
    write_sweep_fixture(&home, &project);

    let db = open_project_session_db(&project).await.unwrap();
    let stats = try_ingest_cursor_project_sweep_capped(
        &project,
        &db,
        None,
        std::collections::HashSet::new(),
    )
    .await
    .unwrap();
    assert_eq!(stats.sessions_upserted, 2);
    assert_eq!(stats.messages_upserted, 2);

    let parent_session = db
        .get_session("cursor", "sweep-session")
        .await
        .expect("swept parent session should be stored");
    assert_path_text_eq(&parent_session.project_path, &project);
    assert!(!parent_session.is_subagent);

    let child_session = db
        .get_session("cursor", "sweep-worker")
        .await
        .expect("swept subagent session should be stored");
    assert_eq!(
        child_session.parent_session_id.as_deref(),
        Some("sweep-session")
    );
    assert!(child_session.is_subagent);

    let hits = db
        .search_session_messages("cursor", None, "orchard catchup", 10)
        .await;
    assert_eq!(hits.len(), 2);
}

#[tokio::test]
async fn cursor_hook_after_sweep_is_noop() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let home = tmp.path().join("home");
    let (parent, _child) = write_sweep_fixture(&home, &project);

    let db = open_project_session_db(&project).await.unwrap();
    let swept = try_ingest_cursor_project_sweep_capped(
        &project,
        &db,
        None,
        std::collections::HashSet::new(),
    )
    .await
    .unwrap();
    assert_eq!(swept.messages_upserted, 2);

    // A live hook firing on a transcript the sweep already ingested resumes
    // from the shared offset and re-ingests nothing.
    let event = serde_json::json!({
        "session_id": "sweep-session",
        "transcript_path": parent,
        "workspace_roots": [project],
        "cwd": project,
    });
    let hook = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(hook.sessions_upserted, 0);
    assert_eq!(hook.messages_upserted, 0);

    let hits = db
        .search_session_messages("cursor", None, "orchard catchup", 10)
        .await;
    assert_eq!(hits.len(), 2);
}

#[tokio::test]
async fn cursor_sweep_picks_up_lines_appended_after_hook_ingest() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let home = tmp.path().join("home");
    let (parent, _child) = write_sweep_fixture(&home, &project);

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": "sweep-session",
        "transcript_path": parent,
        "workspace_roots": [project],
        "cwd": project,
    });
    let hook = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(hook.messages_upserted, 2);

    // Lines appended after the last hook firing (e.g. while hooks were
    // uninstalled) are exactly what the catch-up sweep must reconcile.
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&parent)
        .unwrap();
    file.write_all(
        b"{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Appended orchard catchup line.\"}]}}\n",
    )
    .unwrap();
    drop(file);

    let stats = try_ingest_cursor_project_sweep_capped(
        &project,
        &db,
        None,
        std::collections::HashSet::new(),
    )
    .await
    .unwrap();
    assert_eq!(stats.sessions_upserted, 1);
    assert_eq!(stats.messages_upserted, 1);

    let hits = db
        .search_session_messages("cursor", None, "orchard catchup", 10)
        .await;
    assert_eq!(hits.len(), 3);
}

#[tokio::test]
async fn cursor_sweep_prefers_subagent_copy_over_toplevel_duplicate() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let home = tmp.path().join("home");
    write_sweep_fixture(&home, &project);

    // Cursor also materializes the subagent session as a top-level
    // `<id>/<id>.jsonl` copy whose content drifts from the subagents/ copy
    // (different byte offsets => different derived message ids). The sweep
    // must ingest the session exactly once, from the subagent copy.
    let slug = cursor_project_slug(&project).unwrap();
    let duplicate_dir = home
        .join(".cursor")
        .join("projects")
        .join(slug)
        .join("agent-transcripts")
        .join("sweep-worker");
    std::fs::create_dir_all(&duplicate_dir).unwrap();
    std::fs::write(
        duplicate_dir.join("sweep-worker.jsonl"),
        r#"{"role":"user","message":{"content":[{"type":"text","text":"Drifted preamble line."}]}}
{"role":"assistant","message":{"content":[{"type":"text","text":"Historic worker message about orchard catchup."}]}}
"#,
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let stats = try_ingest_cursor_project_sweep_capped(
        &project,
        &db,
        None,
        std::collections::HashSet::new(),
    )
    .await
    .unwrap();
    assert_eq!(stats.sessions_upserted, 2);
    assert_eq!(stats.messages_upserted, 2);

    // The session keeps its subagent identity instead of being flipped into
    // a parentless top-level session by the duplicate copy.
    let child = db
        .get_session("cursor", "sweep-worker")
        .await
        .expect("subagent session should be stored");
    assert!(child.is_subagent);
    assert_eq!(child.parent_session_id.as_deref(), Some("sweep-session"));

    // Exactly one copy of the worker's message, and nothing from the
    // drifted duplicate.
    let hits = db
        .search_session_messages("cursor", None, "orchard catchup", 10)
        .await;
    let worker_hits = hits
        .iter()
        .filter(|hit| hit.session.session_id == "sweep-worker")
        .count();
    assert_eq!(worker_hits, 1);
    let drifted = db
        .search_session_messages("cursor", None, "Drifted preamble", 10)
        .await;
    assert!(drifted.is_empty());
}

#[tokio::test]
async fn cursor_sweep_skips_toplevel_duplicate_whose_subagent_copy_is_past_the_walk_cap() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let home = tmp.path().join("home");
    let transcripts_dir = home
        .join(".cursor")
        .join("projects")
        .join(cursor_project_slug(&project).unwrap())
        .join("agent-transcripts");
    // More sessions than one sweep page holds, so the first page must stop
    // before the last session in id order.
    for index in 0..4100 {
        let session = format!("filler-{index:04}");
        let dir = transcripts_dir.join(&session);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{session}.jsonl")), b"").unwrap();
    }
    let mut session_order: Vec<String> = std::fs::read_dir(&transcripts_dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    session_order.sort();
    let worker = session_order.first().unwrap().clone();
    let parent = session_order.last().unwrap().clone();

    // The subagent copy repeats one byte-identical line (a repeated tool
    // call), so its second occurrence takes the positional identity. The
    // drifted top-level copy shares those offsets; admitting it under the
    // same native session collides on that positional identity.
    let repeated = r#"{"role":"assistant","message":{"content":[{"type":"tool_use","name":"Shell","input":{"command":"git status"}}]}}"#;
    let between = r#"{"role":"assistant","message":{"content":[{"type":"text","text":"Worker found orchard truncation evidence."}]}}"#;
    let drifted = r#"{"role":"assistant","message":{"content":[{"type":"text","text":"Drifted truncation tail line."}]}}"#;
    let subagent_copy = format!("{repeated}\n{between}\n{repeated}\n");
    let parent_dir = transcripts_dir.join(&parent);
    std::fs::write(
        parent_dir.join(format!("{parent}.jsonl")),
        r#"{"role":"user","message":{"content":[{"type":"text","text":"Parent dispatches orchard truncation worker."}]}}
"#,
    )
    .unwrap();
    std::fs::create_dir_all(parent_dir.join("subagents")).unwrap();
    std::fs::write(
        parent_dir.join("subagents").join(format!("{worker}.jsonl")),
        &subagent_copy,
    )
    .unwrap();
    std::fs::write(
        transcripts_dir
            .join(&worker)
            .join(format!("{worker}.jsonl")),
        format!("{subagent_copy}{drifted}\n"),
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": parent,
        "transcript_path": parent_dir.join(format!("{parent}.jsonl")),
        "workspace_roots": [project],
        "cwd": project,
    });
    let hook = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(hook.messages_upserted, 4);

    // Only a sweep that reaches the parent directory can see this late line.
    std::fs::OpenOptions::new()
        .append(true)
        .open(parent_dir.join(format!("{parent}.jsonl")))
        .unwrap()
        .write_all(
            b"{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Orchard finalpageproof.\"}]}}\n",
        )
        .unwrap();
    let first_page = try_ingest_cursor_project_sweep_capped(
        &project,
        &db,
        None,
        std::collections::HashSet::new(),
    )
    .await
    .unwrap();
    assert!(
        first_page.source_deferred,
        "the fixture must span more than one sweep page"
    );
    assert!(
        db.search_session_messages("cursor", None, "finalpageproof", 10)
            .await
            .is_empty()
    );
    let second_page = try_ingest_cursor_project_sweep_capped(
        &project,
        &db,
        None,
        std::collections::HashSet::new(),
    )
    .await
    .unwrap();
    assert!(
        !second_page.source_deferred,
        "the next pass must finish the lap the first one started"
    );
    assert_eq!(
        db.search_session_messages("cursor", None, "finalpageproof", 10)
            .await
            .len(),
        1
    );

    let census = db
        .runtime()
        .registered_database(HostAdmissionScope::Project)
        .unwrap()
        .observation_refusal_census()
        .await;
    assert_eq!(
        census,
        IngestRefusalCensusReadV1::Observed {
            refusals: Vec::new()
        }
    );
    // The drifted tail line exists only in the top-level copy, so its absence
    // proves that copy was never admitted even though its subagent copy sits on
    // a later sweep page.
    let child = db
        .get_session("cursor", &worker)
        .await
        .expect("subagent session should be stored");
    assert!(child.is_subagent);
    assert_eq!(child.parent_session_id.as_deref(), Some(parent.as_str()));
    assert!(
        db.search_session_messages("cursor", None, "Drifted", 10)
            .await
            .is_empty()
    );
}

#[tokio::test]
async fn cursor_sweep_skips_ambiguous_project_slug() {
    let tmp = TempDir::new().unwrap();
    let home = tmp.path().join("home");
    let project = tmp.path().join("work").join("foo-bar");
    init_project_at(&project);
    // A second *existing* directory that encodes to the same slug as the
    // project ("…-work-foo-bar"): the sweep must skip rather than guess
    // which workspace the slug's transcripts belong to.
    std::fs::create_dir_all(tmp.path().join("work").join("foo").join("bar")).unwrap();
    write_sweep_fixture(&home, &project);

    let db = open_project_session_db(&project).await.unwrap();
    let stats = try_ingest_cursor_project_sweep_capped(
        &project,
        &db,
        None,
        std::collections::HashSet::new(),
    )
    .await
    .unwrap();
    assert_eq!(stats.sessions_upserted, 0);
    assert_eq!(stats.messages_upserted, 0);
    assert!(db.get_session("cursor", "sweep-session").await.is_none());
}

#[tokio::test]
async fn cursor_sweep_ingests_profile_stored_project_without_legacy_local_database() {
    let tmp = TempDir::new().unwrap();
    let profile = tmp.path().join("profile");
    let home = tmp.path().join("home");
    let project = tmp.path().join("unindexed");
    std::fs::create_dir_all(&project).unwrap();
    write_sweep_fixture(&home, &project);

    let runtime = HostAdmissionTestRuntimeV1::project(&profile, &project, fixture_project_id())
        .await
        .unwrap();
    let indexed = with_transcript_source_profile(
        ProfileRoot::new(runtime.profile_root_for_test()).with_home(&home),
        try_ingest_cursor_project_sweep_capped_for_project(
            &project,
            &runtime.facade(),
            fixture_project_id(),
            None,
            std::collections::HashSet::new(),
        ),
    )
    .await
    .unwrap();
    assert_eq!(indexed.sessions_upserted, 2);
    assert_eq!(indexed.messages_upserted, 2);
    assert!(
        !project.join(".tracedecay").exists(),
        "profile-backed ingest must not create working-tree project state"
    );
}

#[tokio::test]
async fn cursor_task_tool_dispatch_prompt_becomes_searchable() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcript = tmp.path().join("cursor-session.jsonl");
    std::fs::write(
        &transcript,
        r#"{"role":"assistant","message":{"content":[{"type":"tool_use","id":"toolu-task-1","name":"Task","input":{"description":"Research TranscriptSource ingestion","prompt":"Find how TranscriptSource handles JSONL offsets","subagent_type":"generalPurpose"}}]}}
"#,
    )
    .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-session",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });

    let stats = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(stats.messages_upserted, 1);

    let results = db
        .search_session_messages("cursor", None, "TranscriptSource offsets", 10)
        .await;
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].message.kind.as_deref(), Some("tool_dispatch"));
    let metadata: serde_json::Value =
        serde_json::from_str(results[0].message.metadata_json.as_deref().unwrap()).unwrap();
    assert_eq!(metadata["source"], "cursor_transcript");
    assert_eq!(metadata["tool_use_id"], "toolu-task-1");
}

#[tokio::test]
async fn cursor_jsonl_secret_is_sanitized_before_observation_and_projection() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcript = tmp.path().join("cursor-secret.jsonl");
    let secret = "sk-proj-cursor-jsonl-canary-1234567890";
    std::fs::write(
        &transcript,
        format!(
            "{{\"role\":\"user\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"Cursor sanitizer safe text: {secret}\"}}]}}}}\n"
        ),
    )
    .unwrap();
    let event = cursor_hook_event(&project, &transcript);
    let db = open_project_session_db(&project).await.unwrap();

    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db)
            .await
            .messages_upserted,
        1
    );
    assert_eq!(
        db.search_session_messages("cursor", None, "Cursor sanitizer safe text", 10)
            .await
            .len(),
        1
    );
    assert_secret_absent_from_observation_sinks(&db, "cursor", secret).await;
}

#[tokio::test]
async fn cursor_duplicate_replay_and_late_append_are_deterministic() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcript = tmp.path().join("cursor-dup.jsonl");
    let first = "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Cursor duplicate identity line.\"}]}}\n";
    std::fs::write(&transcript, first).unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-dup",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });

    let db = open_project_session_db(&project).await.unwrap();
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db)
            .await
            .messages_upserted,
        1
    );

    // Exact duplicate delivery is a durable no-op.
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db)
            .await
            .messages_upserted,
        0
    );
    assert_eq!(
        db.search_session_messages("cursor", None, "Cursor duplicate identity", 10)
            .await
            .len(),
        1
    );
    let messages_before_late_append = db.session_message_count().await.unwrap();

    // Late append after an unrelated line must still catch up once.
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&transcript)
        .unwrap();
    file.write_all(
        b"{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"late-cursor-append-9f3a reply.\"}]}}\n",
    )
    .unwrap();
    drop(file);
    let late = ingest_cursor_transcript_event(&event.to_string(), &db).await;
    assert_eq!(late.messages_upserted, 1);
    assert_eq!(
        db.session_message_count().await.unwrap(),
        messages_before_late_append + 1
    );
    assert_eq!(
        db.search_session_messages("cursor", None, "late-cursor-append-9f3a", 10)
            .await
            .len(),
        1
    );

    // Re-delivering the whole file contents as an exact replay remains a no-op.
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db)
            .await
            .messages_upserted,
        0
    );
}

/// Relocating the transcript path while keeping the same `session_id` and
/// JSONL content must retain the logical session and content-hash native
/// observation identity (path is not part of Cursor JSONL native identity).
#[tokio::test]
async fn cursor_jsonl_path_relocation_keeps_session_and_native_identity() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let first_dir = tmp.path().join("transcripts-a");
    let second_dir = tmp.path().join("transcripts-b");
    std::fs::create_dir_all(&first_dir).unwrap();
    std::fs::create_dir_all(&second_dir).unwrap();
    let first_path = first_dir.join("cursor-reloc.jsonl");
    let second_path = second_dir.join("cursor-reloc.jsonl");
    // Real Cursor JSONL role/message/content shape already used throughout this
    // suite (see cursor_duplicate_replay_and_late_append_are_deterministic).
    let line = "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Cursor path relocation identity line.\"}]}}\n";
    std::fs::write(&first_path, line).unwrap();

    let event = serde_json::json!({
        "session_id": "cursor-reloc",
        "transcript_path": first_path,
        "workspace_roots": [project]
    });
    let db = open_project_session_db(&project).await.unwrap();
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db)
            .await
            .messages_upserted,
        1
    );
    let session = db
        .get_session("cursor", "cursor-reloc")
        .await
        .expect("cursor session after first path");
    assert_eq!(session.session_id, "cursor-reloc");
    let messages_before = db.session_message_count().await.unwrap();
    assert_eq!(
        db.search_session_messages("cursor", None, "Cursor path relocation identity", 10)
            .await
            .len(),
        1
    );

    std::fs::rename(&first_path, &second_path).unwrap();
    let relocated = serde_json::json!({
        "session_id": "cursor-reloc",
        "transcript_path": second_path,
        "workspace_roots": [project]
    });
    assert_eq!(
        ingest_cursor_transcript_event(&relocated.to_string(), &db)
            .await
            .messages_upserted,
        0,
        "relocated identical JSONL content must be a durable no-op"
    );
    let session_after = db
        .get_session("cursor", "cursor-reloc")
        .await
        .expect("cursor session after relocation");
    assert_eq!(session_after.session_id, session.session_id);
    assert_eq!(db.session_message_count().await.unwrap(), messages_before);
    assert_eq!(
        db.search_session_messages("cursor", None, "Cursor path relocation identity", 10)
            .await
            .len(),
        1
    );
}

/// Cursor JSONL fixtures evidence `message.id` (see
/// cursor_transcript_ingest_preserves_structured_content_in_raw_lcm). Replaying
/// the same id with different content through production ingest must fail
/// closed without replacing the authoritative V1 row.
#[tokio::test]
async fn cursor_conflicting_message_id_does_not_overwrite() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcript = tmp.path().join("cursor-conflict.jsonl");
    let original = serde_json::json!({
        "role": "assistant",
        "message": {
            "id": "cursor-structured",
            "role": "assistant",
            "content": [{"type": "text", "text": "Original cursor structured reply."}]
        }
    });
    std::fs::write(&transcript, format!("{original}\n")).unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-conflict",
        "transcript_path": transcript,
        "workspace_roots": [project]
    });

    let db = open_project_session_db(&project).await.unwrap();
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db)
            .await
            .messages_upserted,
        1
    );
    let original_hits = db
        .search_session_messages("cursor", None, "Original", 10)
        .await;
    assert_eq!(original_hits.len(), 1);
    let original_id = original_hits[0].message.message_id.clone();
    let original_text = original_hits[0].message.text.clone();
    assert!(original_text.contains("Original cursor structured reply."));

    let conflicting = serde_json::json!({
        "role": "assistant",
        "message": {
            "id": "cursor-structured",
            "role": "assistant",
            "content": [{"type": "text", "text": "Conflicting cursor overwrite attempt."}]
        }
    });
    writeln!(
        std::fs::OpenOptions::new()
            .append(true)
            .open(&transcript)
            .unwrap(),
        "{conflicting}\n{conflicting}"
    )
    .unwrap();
    let _ = ingest_cursor_transcript_event(&event.to_string(), &db).await;

    assert!(
        db.search_session_messages("cursor", None, "overwrite", 10)
            .await
            .is_empty(),
        "conflicting Cursor content must not replace the authoritative row"
    );
    assert_eq!(
        db.get_session_message("cursor", &original_id)
            .await
            .expect("authoritative structured message")
            .text,
        original_text
    );
    assert_eq!(
        db.get_session("cursor", "cursor-conflict")
            .await
            .expect("session identity")
            .session_id,
        "cursor-conflict"
    );

    drop(db);
    let reopened = open_project_session_db(&project).await.unwrap();
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &reopened)
            .await
            .messages_upserted,
        0
    );
    assert_eq!(
        reopened
            .search_session_messages("cursor", None, "overwrite", 10)
            .await
            .len(),
        0
    );
    assert_eq!(
        reopened
            .get_session_message("cursor", &original_id)
            .await
            .expect("authoritative structured message after reopen")
            .text,
        original_text
    );
}
