use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use tempfile::TempDir;
use tracedecay_domain::{
    ObservationScopeV1, ObservationSourceCursorV1, ObservationSourceIdentityV1, ProjectId,
    SessionId,
};
use tracedecay_host_admission::session_ingest_authority::GlobalDbSessionIngestAuthority;
use tracedecay_project::test_support::host_admission::HostAdmissionTestRuntimeV1;
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_runtime_core::storage::{
    read_repository_identity_marker, write_repository_identity_marker,
};
use tracedecay_sessions::admission::HostAdmissionScope;
use tracedecay_sessions::observation::ObservationCancellation;
use tracedecay_sessions::runtime::hosts::claude::{ClaudeSource, identify_claude_source};
use tracedecay_sessions::runtime::hosts::claude_observation::{
    ClaudeObservationIngestError, ingest_source_with_observations_with_admission,
};
use tracedecay_sessions::runtime::hosts::cursor::try_ingest_cursor_transcript_event_capped_with_admission;
use tracedecay_sessions::runtime::ingest::test_support::{
    IngestPassOutcome, default_ingest_pass_bounds,
    ingest_user_global_sources_for_provider_with_roots_bounded,
};
use tracedecay_sessions::runtime::shared::TranscriptIngestStats;
use tracedecay_sessions::runtime::source::TranscriptIngestError;
use tracedecay_sessions::runtime::{
    SessionMessageSearchResult, SessionProvider, with_transcript_source_profile,
};
use tracedecay_store::ObservationReplayRequest;

use crate::claude::write_claude_transcript;
use crate::cline_like::{vscode_storage_root, write_task};
use crate::support::{init_git_repo, init_project, setup};

const TEST_PROJECT_ID: &str = "tracedecay-transcript-ingest-fixture";
static NEXT_TEST_PROJECT_ID: AtomicU64 = AtomicU64::new(1);

pub(super) fn fixture_project_id() -> ProjectId {
    ProjectId::new(TEST_PROJECT_ID).unwrap()
}

fn test_project_id(project: &Path) -> ProjectId {
    read_repository_identity_marker(project)
        .ok()
        .flatten()
        .and_then(|marker| ProjectId::new(marker.project_id).ok())
        .unwrap_or_else(fixture_project_id)
}

pub(super) fn mark_test_project(project: &Path) -> ProjectId {
    if !project.join(".git").exists() {
        init_git_repo(project);
    }
    let sequence = NEXT_TEST_PROJECT_ID.fetch_add(1, Ordering::Relaxed);
    let project_id = ProjectId::new(format!("{TEST_PROJECT_ID}-{sequence}"))
        .expect("valid unique fixture project id");
    assert!(write_repository_identity_marker(project, project_id.as_str()).unwrap());
    project_id
}

pub(super) struct ProjectSessionTestRuntime {
    runtime: HostAdmissionTestRuntimeV1,
    project_id: ProjectId,
}

impl ProjectSessionTestRuntime {
    pub(super) async fn shutdown(self) -> tracedecay_domain::errors::Result<()> {
        self.runtime.shutdown().await
    }

    pub(super) fn runtime(&self) -> &HostAdmissionTestRuntimeV1 {
        &self.runtime
    }

    /// The transcript source profile of this fixture: its registered profile
    /// with the `setup` home (`<fixture root>/home`) beside it.
    pub(super) fn transcript_source_profile(&self) -> ProfileRoot {
        let profile_root = self.runtime.profile_root_for_test();
        let home = profile_root
            .parent()
            .expect("fixture profile has a fixture root")
            .join("home");
        ProfileRoot::new(profile_root).with_home(home)
    }

    pub(super) fn project_id(&self) -> &ProjectId {
        &self.project_id
    }

    pub(super) async fn get_parse_offset(
        &self,
        path: &str,
    ) -> Option<tracedecay_global_db::ParseOffset> {
        self.runtime
            .project_parse_offset_for_test(path)
            .await
            .unwrap()
    }

    pub(super) async fn session_message_count(&self) -> tracedecay_domain::errors::Result<i64> {
        self.runtime.project_session_message_count_for_test().await
    }

    pub(super) async fn get_session(
        &self,
        provider: &str,
        session_id: &str,
    ) -> Option<tracedecay_sessions::runtime::SessionRecord> {
        self.runtime
            .project_session_for_test(provider, session_id)
            .await
            .unwrap()
    }

    pub(super) async fn get_session_message(
        &self,
        provider: &str,
        message_id: &str,
    ) -> Option<tracedecay_sessions::runtime::SessionMessageRecord> {
        self.runtime
            .project_session_message_for_test(provider, message_id)
            .await
            .unwrap()
    }

    pub(super) async fn search_session_messages(
        &self,
        provider: &str,
        project_key: Option<&str>,
        query: &str,
        limit: usize,
    ) -> Vec<SessionMessageSearchResult> {
        self.runtime
            .search_project_session_messages_for_test(provider, project_key, query, limit)
            .await
            .unwrap()
    }

    pub(super) async fn lcm_load_raw_message(
        &self,
        provider: &str,
        message_id: &str,
    ) -> Option<tracedecay_lcm::LcmRawMessage> {
        self.runtime
            .project_lcm_raw_message_for_test(provider, message_id)
            .await
            .unwrap()
    }

    /// Known provider-usage observations from the canonical accounting
    /// authority, in commit order. Panics when the projection has not
    /// published a watermark: an unpublished authority is not "no usage".
    pub(super) async fn provider_usage_observations(
        &self,
        provider: &str,
    ) -> Vec<tracedecay_domain::ProviderUsageObservationV1> {
        match self
            .runtime
            .project_provider_usage_for_test(Some(provider), None, 100)
            .await
            .unwrap()
        {
            tracedecay_domain::ProviderUsageReadV1::Known { observations, .. } => observations,
            other => panic!("{provider} provider usage read is not Known: {other:?}"),
        }
    }
}

pub(super) async fn open_project_session_db(project: &Path) -> Option<ProjectSessionTestRuntime> {
    let profile_root = project.parent()?.join("tracedecay-test-profile");
    let project_id = read_repository_identity_marker(project)
        .ok()
        .flatten()
        .and_then(|marker| ProjectId::new(marker.project_id).ok())
        .unwrap_or_else(|| mark_test_project(project));
    let runtime = HostAdmissionTestRuntimeV1::project(profile_root, project, project_id.clone())
        .await
        .ok()?;
    Some(ProjectSessionTestRuntime {
        runtime,
        project_id,
    })
}

/// Mounts a second project through `primary`'s daemon registry, the way one
/// production daemon serves many projects. Two independent runtimes on one
/// profile cannot coexist: the profile session-relation graph is
/// single-writer.
pub(super) async fn open_sibling_project_session_db(
    primary: &ProjectSessionTestRuntime,
    project: &Path,
) -> ProjectSessionTestRuntime {
    let project_id = read_repository_identity_marker(project)
        .ok()
        .flatten()
        .and_then(|marker| ProjectId::new(marker.project_id).ok())
        .unwrap_or_else(|| mark_test_project(project));
    let runtime = primary
        .runtime
        .sibling_project(project, project_id.clone())
        .await
        .expect("sibling project mount through the shared daemon registry");
    ProjectSessionTestRuntime {
        runtime,
        project_id,
    }
}

/// Runs the production user-scope pass for one provider against `runtime`'s
/// profile store, with `home` as the transcript source profile's user home and
/// `registered_roots` as the registered projects the user scope excludes.
pub(super) async fn ingest_user_provider(
    runtime: &HostAdmissionTestRuntimeV1,
    home: &Path,
    provider: SessionProvider,
    registered_roots: Vec<PathBuf>,
) -> IngestPassOutcome {
    let outcome = run_user_provider_pass(runtime, home, provider, registered_roots).await;
    assert!(
        outcome.failures.is_empty(),
        "user {provider:?} pass failed: {:?}",
        outcome.failures
    );
    outcome
}

/// One production user-scope pass, whatever it reports. A bounded pass may
/// report backpressure while discovery still has ground to cover.
pub(super) async fn run_user_provider_pass(
    runtime: &HostAdmissionTestRuntimeV1,
    home: &Path,
    provider: SessionProvider,
    registered_roots: Vec<PathBuf>,
) -> IngestPassOutcome {
    let database = runtime
        .registered_database(HostAdmissionScope::Profile)
        .expect("fixture mounts its profile session store");
    let authority =
        GlobalDbSessionIngestAuthority::new(database).with_background_cpu(runtime.background_cpu());
    let shard = &database.binding().shard_id;
    with_transcript_source_profile(
        ProfileRoot::new(runtime.profile_root_for_test()).with_home(home),
        ingest_user_global_sources_for_provider_with_roots_bounded(
            (&shard.brain_id, &shard.profile_id, &authority),
            runtime.profile_root_for_test(),
            Some(provider),
            registered_roots,
            default_ingest_pass_bounds(),
            &ObservationCancellation::default(),
            None,
        ),
    )
    .await
}

/// Runs one Claude source through the production observation pipeline against
/// the registered project authority.
pub(super) async fn try_ingest_claude_source(
    runtime: &ProjectSessionTestRuntime,
    source: &ClaudeSource,
    project_root: &Path,
) -> Result<TranscriptIngestStats, ClaudeObservationIngestError> {
    ingest_source_with_observations_with_admission(
        source,
        project_root,
        ObservationScopeV1::Project {
            project_id: runtime.project_id.clone(),
        },
        &runtime.runtime.facade(),
        None,
        ObservationCancellation::default(),
    )
    .await
    .map(|stats| stats.transcript)
}

/// Committed observation cursor offset for one Claude transcript.
pub(super) async fn claude_observation_cursor(
    runtime: &ProjectSessionTestRuntime,
    transcript: &Path,
) -> Option<u64> {
    let projects_dir = transcript
        .ancestors()
        .find(|ancestor| ancestor.ends_with(".claude/projects"))
        .expect("transcript under .claude/projects");
    let identity = identify_claude_source(projects_dir, transcript).unwrap();
    let source = ObservationSourceIdentityV1::for_source(
        SessionId::new(identity.session_id).unwrap(),
        SessionId::new(identity.source_id).unwrap(),
    )
    .unwrap();
    runtime
        .runtime
        .project_observation_source_cursor_for_test(&source)
        .await
        .ok()
        .flatten()
        .map(|cursor| cursor.byte_offset())
}

async fn ingest_cursor_transcript_event(
    event_json: &str,
    runtime: &ProjectSessionTestRuntime,
    project_id: ProjectId,
) -> tracedecay_sessions::runtime::hosts::cursor::CursorTranscriptIngestStats {
    try_ingest_cursor_transcript_event(event_json, runtime, project_id)
        .await
        .expect("cursor transcript ingest")
}

async fn try_ingest_cursor_transcript_event(
    event_json: &str,
    runtime: &ProjectSessionTestRuntime,
    project_id: ProjectId,
) -> tracedecay_sessions::runtime::source::TranscriptIngestResult<
    tracedecay_sessions::runtime::hosts::cursor::CursorTranscriptIngestStats,
> {
    try_ingest_cursor_transcript_event_capped_with_admission(
        event_json,
        project_id,
        &runtime.runtime.facade(),
        None,
    )
    .await
}

/// Runs the production provider sweep with `home` as the transcript source
/// profile's user home, the way the daemon scopes its ingest passes.
pub(super) async fn ingest_global_sources_for_provider(
    home: &Path,
    runtime: &ProjectSessionTestRuntime,
    project_root: &Path,
    provider: Option<SessionProvider>,
) -> tracedecay_sessions::runtime::shared::TranscriptIngestStats {
    let profile = ProfileRoot::new(runtime.runtime.profile_root_for_test()).with_home(home);
    with_transcript_source_profile(
        profile,
        runtime
            .runtime
            .ingest_project_provider_for_test(project_root, provider),
    )
    .await
    .unwrap()
}

pub(super) async fn set_projection_failure(runtime: &ProjectSessionTestRuntime, enabled: bool) {
    runtime
        .runtime
        .set_project_projection_failure_for_test(enabled)
        .await
        .unwrap();
}

pub(super) async fn observation_source_cursor(
    runtime: &ProjectSessionTestRuntime,
    provider: &str,
    session_id: &str,
    project: &Path,
) -> Option<ObservationSourceCursorV1> {
    // Look up with the same source identity admission wrote. Codex v2 and
    // Cline UI streams must not be reconstructed as a session-only source.
    let source =
        tracedecay_sessions::runtime::native_ingest_source_identity(provider, session_id, None)
            .unwrap();
    let project_id = test_project_id(project);
    let scope = ObservationScopeV1::Project {
        project_id: project_id.clone(),
    };
    assert_eq!(
        scope,
        ObservationScopeV1::Project {
            project_id: test_project_id(project)
        }
    );
    runtime
        .runtime
        .project_observation_source_cursor_for_test(&source)
        .await
        .ok()
        .flatten()
}

/// Committed cursor of one named native stream inside a session, for providers
/// whose task owns several independently appended sources.
pub(super) async fn observation_source_cursor_for_key(
    runtime: &ProjectSessionTestRuntime,
    provider: &str,
    session_id: &str,
    source_key: &str,
) -> Option<ObservationSourceCursorV1> {
    let source = tracedecay_sessions::runtime::native_ingest_source_identity(
        provider,
        session_id,
        Some(source_key),
    )
    .unwrap();
    runtime
        .runtime
        .project_observation_source_cursor_for_test(&source)
        .await
        .ok()
        .flatten()
}

async fn observation_source_cursor_position(
    runtime: &ProjectSessionTestRuntime,
    provider: &str,
    session_id: &str,
    project: &Path,
) -> Option<u64> {
    observation_source_cursor(runtime, provider, session_id, project)
        .await
        .map(|cursor| cursor.position())
}

pub(super) async fn durable_table_count(runtime: &ProjectSessionTestRuntime, table: &str) -> u64 {
    runtime
        .runtime
        .project_observation_table_count_for_test(table)
        .await
        .unwrap()
}

pub(super) async fn assert_secret_absent_from_observation_sinks(
    runtime: &ProjectSessionTestRuntime,
    provider: &str,
    secret: &str,
) {
    let stored = runtime
        .runtime
        .replay_observations(
            HostAdmissionScope::Project,
            ObservationReplayRequest::new(0, 100).unwrap(),
        )
        .await
        .unwrap();
    assert!(
        !stored.is_empty(),
        "{provider}: expected durable observations"
    );
    assert!(
        !format!("{stored:?}").contains(secret),
        "{provider}: secret leaked into durable observation state"
    );
    assert!(
        runtime
            .search_session_messages(provider, None, secret, 10)
            .await
            .is_empty(),
        "{provider}: secret leaked into the visible V1 projection"
    );
}

fn write_codex_rollout_fixture(home: &Path, project: &Path, session: &str) -> PathBuf {
    // Joined per component so the fixture path is spelled exactly as the
    // rollout walker reports it (a `/`-joined tail is not the native spelling
    // on Windows), which is what `transcript_path` is asserted against.
    let dir = home
        .join(".codex")
        .join("sessions")
        .join("2026")
        .join("01")
        .join("01");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("rollout-2026-01-01T00-00-00-{session}.jsonl"));
    let contents = format!(
        "{}\n{}\n{}\n",
        serde_json::json!({
            "timestamp": "2026-01-01T00:00:00.000Z",
            "type": "session_meta",
            "payload": {"id": session, "cwd": project.to_string_lossy(), "model": "gpt-5.5"}
        }),
        serde_json::json!({
            "timestamp": "2026-01-01T00:00:01.000Z",
            "type": "event_msg",
            "payload": crate::common::codex_user_message_payload("Investigate the billing pipeline regression")
        }),
        serde_json::json!({
            "timestamp": "2026-01-01T00:00:02.000Z",
            "type": "event_msg",
            "payload": {
                "type": "agent_message",
                "message": "The billing pipeline regression is fixed."
            }
        }),
    );
    std::fs::write(&path, contents).unwrap();
    path
}

fn assert_no_transcript_adjacent_fallback_writer(
    runtime: &ProjectSessionTestRuntime,
    transcript: &Path,
) {
    let session_db = runtime
        .runtime
        .database_path(HostAdmissionScope::Project)
        .expect("registered project sessions path");
    assert!(
        session_db.exists(),
        "provider ingest must open the project session database"
    );
    assert!(
        !transcript
            .parent()
            .is_some_and(|parent| parent.join("sessions.db").exists()
                || parent.join("tracedecay.db").exists()
                || parent.join(".tracedecay").exists()),
        "provider ingest must not create a transcript-adjacent fallback writer"
    );
    assert_ne!(
        session_db.parent().map(Path::to_path_buf),
        transcript.parent().map(Path::to_path_buf),
        "project session db must remain distinct from the transcript directory"
    );
}

#[tokio::test]
async fn claude_restart_ingests_only_the_appended_suffix() {
    let tmp = TempDir::new().unwrap();
    let (home, project) = setup(&tmp);
    let path = write_claude_transcript(&home, &project, "claude-restart");
    let source = ClaudeSource::with_home(&home);

    let db = open_project_session_db(&project).await.unwrap();
    let first = try_ingest_claude_source(&db, &source, &project)
        .await
        .unwrap();
    assert_eq!(first.messages_upserted, 2);
    let first_offset = claude_observation_cursor(&db, &path).await.unwrap();
    let first_session = db.get_session("claude", "claude-restart").await.unwrap();

    let mut transcript = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    writeln!(
        transcript,
        "{}",
        serde_json::json!({
            "type": "user",
            "cwd": project,
            "sessionId": "claude-restart",
            "uuid": "u3",
            "timestamp": "2026-01-01T00:00:10.000Z",
            "message": {"role": "user", "content": "Verify the billing suffix."}
        })
    )
    .unwrap();
    drop(transcript);
    drop(db);

    let rejected = open_project_session_db(&project).await.unwrap();
    set_projection_failure(&rejected, true).await;
    let failed = try_ingest_claude_source(&rejected, &source, &project).await;
    assert!(
        failed.is_err(),
        "projection failure must surface as an ingest error"
    );
    assert_eq!(rejected.session_message_count().await.unwrap(), 2);
    assert_eq!(
        rejected.get_session("claude", "claude-restart").await,
        Some(first_session)
    );
    assert!(rejected.get_session_message("claude", "u3").await.is_none());
    assert!(
        rejected
            .lcm_load_raw_message("claude", "u3")
            .await
            .is_none()
    );
    set_projection_failure(&rejected, false).await;
    drop(rejected);

    let reopened = open_project_session_db(&project).await.unwrap();
    let suffix = try_ingest_claude_source(&reopened, &source, &project)
        .await
        .unwrap();
    assert_eq!(suffix.messages_upserted, 1);
    let final_offset = claude_observation_cursor(&reopened, &path).await.unwrap();
    assert!(final_offset > first_offset);
    assert_eq!(final_offset, std::fs::metadata(&path).unwrap().len());
    drop(reopened);

    let replay = open_project_session_db(&project).await.unwrap();
    let unchanged = try_ingest_claude_source(&replay, &source, &project)
        .await
        .unwrap();
    assert_eq!(unchanged.sessions_upserted, 0);
    assert_eq!(unchanged.messages_upserted, 0);
    assert_eq!(
        claude_observation_cursor(&replay, &path).await,
        Some(final_offset)
    );
    assert_eq!(replay.session_message_count().await.unwrap(), 3);
}

#[tokio::test]
async fn claude_malformed_complete_frame_is_covered_and_repair_recovers_without_gap_or_duplicate() {
    let tmp = TempDir::new().unwrap();
    let (home, project) = setup(&tmp);
    let path = write_claude_transcript(&home, &project, "claude-malformed-frame");
    let source = ClaudeSource::with_home(&home);
    let valid_prefix = std::fs::read_to_string(&path).unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let initial = try_ingest_claude_source(&db, &source, &project)
        .await
        .unwrap();
    assert_eq!(initial.messages_upserted, 2);
    let prefix_offset = claude_observation_cursor(&db, &path).await.unwrap();
    assert_eq!(prefix_offset, valid_prefix.len() as u64);
    drop(db);

    let suffix = serde_json::json!({
        "type": "user",
        "cwd": project,
        "sessionId": "claude-malformed-frame",
        "uuid": "u4",
        "timestamp": "2026-01-01T00:00:15.000Z",
        "message": {"role": "user", "content": "Valid suffix after malformed frame."}
    });
    std::fs::write(
        &path,
        format!("{valid_prefix}{{\"type\":\"user\",\"cwd\":}}\n{suffix}\n"),
    )
    .unwrap();

    let covered = open_project_session_db(&project).await.unwrap();
    let malformed = try_ingest_claude_source(&covered, &source, &project)
        .await
        .expect("malformed complete frame must be covered, not fail the pass");
    assert_eq!(malformed.messages_upserted, 1);
    assert_eq!(
        claude_observation_cursor(&covered, &path).await,
        Some(std::fs::metadata(&path).unwrap().len())
    );
    assert_eq!(covered.session_message_count().await.unwrap(), 3);
    assert!(covered.get_session_message("claude", "u4").await.is_some());
    drop(covered);

    let repaired = serde_json::json!({
        "type": "user",
        "cwd": project,
        "sessionId": "claude-malformed-frame",
        "uuid": "u3",
        "timestamp": "2026-01-01T00:00:10.000Z",
        "message": {"role": "user", "content": "Recovered malformed frame."}
    });
    std::fs::write(&path, format!("{valid_prefix}{repaired}\n{suffix}\n")).unwrap();

    let retry = open_project_session_db(&project).await.unwrap();
    let recovered = try_ingest_claude_source(&retry, &source, &project)
        .await
        .unwrap();
    assert_eq!(recovered.messages_upserted, 1);
    assert_eq!(retry.session_message_count().await.unwrap(), 4);
    assert!(retry.get_session_message("claude", "u3").await.is_some());
    assert!(retry.get_session_message("claude", "u4").await.is_some());
    let final_offset = claude_observation_cursor(&retry, &path).await.unwrap();
    assert_eq!(final_offset, std::fs::metadata(&path).unwrap().len());
    drop(retry);

    let replay = open_project_session_db(&project).await.unwrap();
    let unchanged = try_ingest_claude_source(&replay, &source, &project)
        .await
        .unwrap();
    assert_eq!(unchanged.sessions_upserted, 0);
    assert_eq!(unchanged.messages_upserted, 0);
    assert_eq!(
        claude_observation_cursor(&replay, &path).await,
        Some(final_offset)
    );
    assert_eq!(replay.session_message_count().await.unwrap(), 4);
    assert!(replay.get_session_message("claude", "u4").await.is_some());
}

#[tokio::test]
async fn claude_restart_defers_a_partial_final_line() {
    let tmp = TempDir::new().unwrap();
    let (home, project) = setup(&tmp);
    let path = write_claude_transcript(&home, &project, "claude-partial");
    let source = ClaudeSource::with_home(&home);
    let complete_len = std::fs::metadata(&path).unwrap().len();
    let partial = serde_json::json!({
        "type": "user",
        "cwd": project,
        "sessionId": "claude-partial",
        "uuid": "u3",
        "timestamp": "2026-01-01T00:00:10.000Z",
        "message": {"role": "user", "content": "Deferred Claude partial line."}
    })
    .to_string();
    std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(partial.as_bytes())
        .unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    let first = try_ingest_claude_source(&db, &source, &project)
        .await
        .unwrap();
    assert_eq!(first.messages_upserted, 2);
    let committed_offset = claude_observation_cursor(&db, &path).await.unwrap();
    assert_eq!(committed_offset, complete_len);
    drop(db);

    let reopened = open_project_session_db(&project).await.unwrap();
    let still_partial = try_ingest_claude_source(&reopened, &source, &project)
        .await
        .unwrap();
    assert_eq!(still_partial.messages_upserted, 0);
    assert_eq!(
        claude_observation_cursor(&reopened, &path).await,
        Some(committed_offset)
    );

    std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"\n")
        .unwrap();
    let completed = try_ingest_claude_source(&reopened, &source, &project)
        .await
        .unwrap();
    assert_eq!(completed.messages_upserted, 1);
    assert_eq!(reopened.session_message_count().await.unwrap(), 3);
    let final_offset = claude_observation_cursor(&reopened, &path).await.unwrap();
    assert_eq!(final_offset, std::fs::metadata(&path).unwrap().len());
    drop(reopened);

    let replay = open_project_session_db(&project).await.unwrap();
    let unchanged = try_ingest_claude_source(&replay, &source, &project)
        .await
        .unwrap();
    assert_eq!(unchanged.sessions_upserted, 0);
    assert_eq!(unchanged.messages_upserted, 0);
    assert_eq!(
        claude_observation_cursor(&replay, &path).await,
        Some(final_offset)
    );
    assert_eq!(replay.session_message_count().await.unwrap(), 3);
    assert!(replay.get_session_message("claude", "u3").await.is_some());
}

#[tokio::test]
async fn cline_snapshot_restart_and_incomplete_rewrite_admit_only_complete_documents() {
    let tmp = TempDir::new().unwrap();
    let (home, project) = setup(&tmp);
    let history_path = write_task(
        &vscode_storage_root(&home, "saoudrizwan.claude-dev"),
        &project,
        "cline-restart",
    );
    let original: Vec<serde_json::Value> =
        serde_json::from_slice(&std::fs::read(&history_path).unwrap()).unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    ingest_global_sources_for_provider(&home, &db, &project, Some(SessionProvider::Cline)).await;
    // user + assistant + the UI sidecar's usage record
    assert_eq!(durable_table_count(&db, "observations").await, 3);
    let durable_count = db.session_message_count().await.unwrap();
    drop(db);

    let reopened = open_project_session_db(&project).await.unwrap();
    ingest_global_sources_for_provider(&home, &reopened, &project, Some(SessionProvider::Cline))
        .await;
    assert_eq!(durable_table_count(&reopened, "observations").await, 3);
    assert_eq!(
        reopened
            .search_session_messages("cline", None, "billing pipeline", 10)
            .await
            .len(),
        2
    );
    drop(reopened);

    std::fs::write(
        &history_path,
        r#"[{"role":"user","content":"Incomplete Cline rewrite."}"#,
    )
    .unwrap();
    let incomplete = open_project_session_db(&project).await.unwrap();
    ingest_global_sources_for_provider(&home, &incomplete, &project, Some(SessionProvider::Cline))
        .await;
    assert_eq!(durable_table_count(&incomplete, "observations").await, 3);
    assert_eq!(
        incomplete.session_message_count().await.unwrap(),
        durable_count
    );
    assert!(
        incomplete
            .search_session_messages("cline", None, "Incomplete Cline rewrite", 10)
            .await
            .is_empty()
    );
    drop(incomplete);

    let mut entries = original.clone();
    entries.push(serde_json::json!({
        "role": "user",
        "content": "Verify the completed Cline rewrite.",
        "ts": 1_800_000_020_i64
    }));
    std::fs::write(&history_path, serde_json::to_vec_pretty(&entries).unwrap()).unwrap();
    let completed = open_project_session_db(&project).await.unwrap();
    ingest_global_sources_for_provider(&home, &completed, &project, Some(SessionProvider::Cline))
        .await;
    assert_eq!(
        completed
            .search_session_messages("cline", None, "completed Cline rewrite", 10)
            .await
            .len(),
        1
    );
    assert_eq!(
        completed
            .search_session_messages("cline", None, "billing pipeline", 10)
            .await
            .len(),
        2
    );
}

#[tokio::test]
async fn cursor_restart_is_idempotent_and_ingests_only_the_appended_suffix() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcript_path = tmp.path().join("cursor-restart.jsonl");
    std::fs::write(
        &transcript_path,
        "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"First restart message.\"}]}}\n",
    )
    .unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-restart",
        "transcript_path": transcript_path,
        "workspace_roots": [project]
    });

    let db = open_project_session_db(&project).await.unwrap();
    let first =
        ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project)).await;
    assert_eq!(first.messages_upserted, 1);
    let first_cursor =
        observation_source_cursor_position(&db, "cursor", "cursor-restart", &project)
            .await
            .expect("cursor observation frontier after first ingest");
    assert_no_transcript_adjacent_fallback_writer(&db, &transcript_path);
    drop(db);

    let reopened = open_project_session_db(&project).await.unwrap();
    let unchanged =
        ingest_cursor_transcript_event(&event.to_string(), &reopened, test_project_id(&project))
            .await;
    assert_eq!(unchanged.sessions_upserted, 0);
    assert_eq!(unchanged.messages_upserted, 0);
    assert_eq!(
        observation_source_cursor_position(&reopened, "cursor", "cursor-restart", &project).await,
        Some(first_cursor)
    );

    let mut transcript = std::fs::OpenOptions::new()
        .append(true)
        .open(&transcript_path)
        .unwrap();
    transcript
        .write_all(
            b"{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Second restart message.\"}]}}\n",
        )
        .unwrap();
    drop(transcript);
    drop(reopened);

    let catchup = open_project_session_db(&project).await.unwrap();
    let suffix =
        ingest_cursor_transcript_event(&event.to_string(), &catchup, test_project_id(&project))
            .await;
    assert_eq!(suffix.messages_upserted, 1);
    let final_cursor =
        observation_source_cursor_position(&catchup, "cursor", "cursor-restart", &project)
            .await
            .expect("cursor observation frontier after suffix");
    assert!(final_cursor > first_cursor);
    assert_eq!(
        catchup
            .search_session_messages("cursor", None, "restart message", 10)
            .await
            .len(),
        2
    );
}

#[tokio::test]
async fn cursor_restart_defers_a_partial_final_line() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcript_path = tmp.path().join("cursor-partial.jsonl");
    let complete = "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Complete partial test line.\"}]}}\n";
    let partial = "{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Deferred partial test line.\"}]}}";
    std::fs::write(&transcript_path, format!("{complete}{partial}")).unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-partial",
        "transcript_path": transcript_path,
        "workspace_roots": [project]
    });

    let db = open_project_session_db(&project).await.unwrap();
    let first =
        ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project)).await;
    assert_eq!(first.messages_upserted, 1);
    let committed_cursor =
        observation_source_cursor_position(&db, "cursor", "cursor-partial", &project)
            .await
            .expect("cursor observation frontier for complete prefix");
    assert_eq!(committed_cursor, complete.len() as u64);
    drop(db);

    let reopened = open_project_session_db(&project).await.unwrap();
    let still_partial =
        ingest_cursor_transcript_event(&event.to_string(), &reopened, test_project_id(&project))
            .await;
    assert_eq!(still_partial.messages_upserted, 0);
    assert_eq!(
        observation_source_cursor_position(&reopened, "cursor", "cursor-partial", &project).await,
        Some(committed_cursor)
    );

    let mut transcript = std::fs::OpenOptions::new()
        .append(true)
        .open(&transcript_path)
        .unwrap();
    transcript.write_all(b"\n").unwrap();
    drop(transcript);

    let completed =
        ingest_cursor_transcript_event(&event.to_string(), &reopened, test_project_id(&project))
            .await;
    assert_eq!(completed.messages_upserted, 1);
    assert_eq!(
        reopened
            .search_session_messages("cursor", None, "partial test line", 10)
            .await
            .len(),
        2
    );
}

#[tokio::test]
async fn claude_incremental_ingest_converges_with_clean_rebuild() {
    let incremental_tmp = TempDir::new().unwrap();
    let (incremental_home, incremental_project) = setup(&incremental_tmp);
    let incremental_path = write_claude_transcript(
        &incremental_home,
        &incremental_project,
        "claude-convergence",
    );
    let incremental_source = ClaudeSource::with_home(&incremental_home);
    let incremental_db = open_project_session_db(&incremental_project).await.unwrap();
    assert_eq!(
        try_ingest_claude_source(&incremental_db, &incremental_source, &incremental_project)
            .await
            .unwrap()
            .messages_upserted,
        2
    );
    let suffix = serde_json::json!({
        "type": "user",
        "cwd": incremental_project,
        "sessionId": "claude-convergence",
        "uuid": "u3",
        "timestamp": "2026-01-01T00:00:10.000Z",
        "message": {"role": "user", "content": "Verify billing convergence."}
    });
    writeln!(
        std::fs::OpenOptions::new()
            .append(true)
            .open(&incremental_path)
            .unwrap(),
        "{suffix}"
    )
    .unwrap();
    assert_eq!(
        try_ingest_claude_source(&incremental_db, &incremental_source, &incremental_project)
            .await
            .unwrap()
            .messages_upserted,
        1
    );
    let mut incremental_messages = incremental_db
        .search_session_messages("claude", None, "billing", 10)
        .await
        .into_iter()
        .map(|hit| (hit.message.message_id, hit.message.role, hit.message.text))
        .collect::<Vec<_>>();
    incremental_messages.sort();
    drop(incremental_db);

    let rebuild_tmp = TempDir::new().unwrap();
    let (rebuild_home, rebuild_project) = setup(&rebuild_tmp);
    let rebuild_path =
        write_claude_transcript(&rebuild_home, &rebuild_project, "claude-convergence");
    let rebuild_suffix = serde_json::json!({
        "type": "user",
        "cwd": rebuild_project,
        "sessionId": "claude-convergence",
        "uuid": "u3",
        "timestamp": "2026-01-01T00:00:10.000Z",
        "message": {"role": "user", "content": "Verify billing convergence."}
    });
    writeln!(
        std::fs::OpenOptions::new()
            .append(true)
            .open(&rebuild_path)
            .unwrap(),
        "{rebuild_suffix}"
    )
    .unwrap();
    let rebuild_source = ClaudeSource::with_home(&rebuild_home);
    let rebuild_db = open_project_session_db(&rebuild_project).await.unwrap();
    assert_eq!(
        try_ingest_claude_source(&rebuild_db, &rebuild_source, &rebuild_project)
            .await
            .unwrap()
            .messages_upserted,
        3
    );

    let mut rebuilt_messages = rebuild_db
        .search_session_messages("claude", None, "billing", 10)
        .await
        .into_iter()
        .map(|hit| (hit.message.message_id, hit.message.role, hit.message.text))
        .collect::<Vec<_>>();
    rebuilt_messages.sort();
    assert_eq!(incremental_messages, rebuilt_messages);
    assert_eq!(incremental_messages.len(), 3);
}

#[tokio::test]
async fn cursor_malformed_frame_is_covered_and_valid_suffix_commits_once() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcript_path = tmp.path().join("cursor-malformed.jsonl");
    let valid = "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Valid prefix before malformed.\"}]}}\n";
    std::fs::write(&transcript_path, valid).unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-malformed",
        "transcript_path": transcript_path,
        "workspace_roots": [project]
    });

    let db = open_project_session_db(&project).await.unwrap();
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project))
            .await
            .messages_upserted,
        1
    );
    let prefix_cursor =
        observation_source_cursor_position(&db, "cursor", "cursor-malformed", &project)
            .await
            .unwrap();

    let suffix = "{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Recovered suffix after malformed.\"}]}}\n";
    std::fs::write(
        &transcript_path,
        format!("{valid}{{\"role\":\"user\",\"message\":}}\n{suffix}"),
    )
    .unwrap();
    let covered =
        try_ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project))
            .await
            .expect("complete malformed frame must be covered");
    assert_eq!(covered.messages_upserted, 1);
    let covered_cursor =
        observation_source_cursor_position(&db, "cursor", "cursor-malformed", &project)
            .await
            .unwrap();
    assert!(covered_cursor > prefix_cursor);
    assert_eq!(
        db.search_session_messages("cursor", None, "Recovered", 10)
            .await
            .len(),
        1
    );

    let late = "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Late frame after covered malformed input.\"}]}}\n";
    std::fs::OpenOptions::new()
        .append(true)
        .open(&transcript_path)
        .unwrap()
        .write_all(late.as_bytes())
        .unwrap();
    let recovered =
        try_ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project))
            .await
            .expect("late append after covered malformed frame must ingest");
    assert_eq!(recovered.messages_upserted, 1);
    assert_eq!(db.session_message_count().await.unwrap(), 3);
    assert_eq!(
        db.search_session_messages("cursor", None, "Recovered suffix", 10)
            .await
            .len(),
        1
    );
    assert_eq!(
        db.search_session_messages("cursor", None, "Late frame", 10)
            .await
            .len(),
        1
    );
    let final_cursor =
        observation_source_cursor_position(&db, "cursor", "cursor-malformed", &project)
            .await
            .unwrap();
    assert!(final_cursor > prefix_cursor);
    assert_eq!(
        final_cursor,
        std::fs::metadata(&transcript_path).unwrap().len()
    );
}

#[tokio::test]
async fn cursor_blank_unsupported_and_oversized_frames_are_covered() {
    const OVERSIZED_CURSOR_FRAME_BYTES: usize = 16 * 1024 * 1024 + 1;

    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcript_path = tmp.path().join("cursor-covered-frames.jsonl");
    let prefix = b"{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Cursor covered-frame prefix.\"}]}}\n";
    let unsupported = b"{\"type\":\"unknown_cursor_record\",\"payload\":{\"opaque\":true}}\n";
    let suffix = b"{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Cursor suffix after covered frames.\"}]}}\n";
    let mut transcript = std::fs::File::create(&transcript_path).unwrap();
    transcript.write_all(prefix).unwrap();
    transcript.write_all(b"\n").unwrap();
    transcript.write_all(unsupported).unwrap();
    transcript
        .write_all(&vec![b'x'; OVERSIZED_CURSOR_FRAME_BYTES])
        .unwrap();
    transcript.write_all(b"\n").unwrap();
    transcript.write_all(suffix).unwrap();
    drop(transcript);

    let event = serde_json::json!({
        "session_id": "cursor-covered-frames",
        "transcript_path": transcript_path,
        "workspace_roots": [project]
    });
    let db = open_project_session_db(&project).await.unwrap();
    let covered =
        try_ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project))
            .await
            .expect("non-durable complete frames must be covered");
    assert_eq!(covered.messages_upserted, 1);
    assert!(covered.source_deferred);
    let mut messages_upserted = covered.messages_upserted;
    let mut deferred = covered.source_deferred;
    let file_len = std::fs::metadata(&transcript_path).unwrap().len();
    for pass in 0..3 {
        if !deferred {
            break;
        }
        let before =
            observation_source_cursor_position(&db, "cursor", "cursor-covered-frames", &project)
                .await;
        let catchup =
            try_ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project))
                .await
                .expect("bounded follow-up pass must make durable progress");
        let after =
            observation_source_cursor_position(&db, "cursor", "cursor-covered-frames", &project)
                .await;
        assert!(
            catchup.bytes_consumed > 0,
            "catch-up pass {pass} made no durable progress: {catchup:?}; \
             cursor {before:?} -> {after:?} of {file_len} bytes"
        );
        messages_upserted += catchup.messages_upserted;
        deferred = catchup.source_deferred;
    }
    assert_eq!(messages_upserted, 2);
    assert!(!deferred, "bounded passes must reach the valid suffix");
    assert_eq!(db.session_message_count().await.unwrap(), 2);
    assert_eq!(
        db.search_session_messages("cursor", None, "suffix", 10)
            .await
            .len(),
        1
    );
    assert_eq!(
        observation_source_cursor_position(&db, "cursor", "cursor-covered-frames", &project,).await,
        Some(std::fs::metadata(&transcript_path).unwrap().len())
    );
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project))
            .await
            .messages_upserted,
        0
    );
}

#[tokio::test]
async fn cursor_truncation_replacement_retires_the_prior_generation() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcript_path = tmp.path().join("cursor-replaced.jsonl");
    std::fs::write(
        &transcript_path,
        "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"orig-cursor-repl-9f3a first generation.\"}]}}\n",
    )
    .unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-replaced",
        "transcript_path": transcript_path,
        "workspace_roots": [project]
    });

    let db = open_project_session_db(&project).await.unwrap();
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project))
            .await
            .messages_upserted,
        1
    );
    assert_eq!(
        db.search_session_messages("cursor", None, "orig-cursor-repl-9f3a", 10)
            .await
            .len(),
        1
    );

    // Truncate/replace the whole file (new head fingerprint / generation).
    std::fs::write(
        &transcript_path,
        "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"repl-cursor-gen-9f3a second generation.\"}]}}\n{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"repl-cursor-catchup-9f3a reply.\"}]}}\n",
    )
    .unwrap();
    let replaced =
        ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project)).await;
    assert_eq!(replaced.messages_upserted, 2);
    assert_eq!(db.session_message_count().await.unwrap(), 2);
    assert!(
        db.search_session_messages("cursor", None, "orig-cursor-repl-9f3a", 10)
            .await
            .is_empty(),
        "the replacement no longer offers the first generation"
    );
    assert_eq!(
        db.search_session_messages("cursor", None, "repl-cursor-gen-9f3a", 10)
            .await
            .len(),
        1
    );
    assert_eq!(
        db.search_session_messages("cursor", None, "repl-cursor-catchup-9f3a", 10)
            .await
            .len(),
        1
    );
    // Exact replay is a durable no-op.
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project))
            .await
            .messages_upserted,
        0
    );
}

#[tokio::test]
async fn cursor_commit_before_projection_ack_retries_without_duplicate() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcript_path = tmp.path().join("cursor-commit-before-ack.jsonl");
    let first_line = "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Committed before projection ack.\"}]}}\n";
    std::fs::write(&transcript_path, first_line).unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-commit-before-ack",
        "transcript_path": transcript_path,
        "workspace_roots": [project]
    });

    // Fail projection on the first durable message write.
    let rejected = open_project_session_db(&project).await.unwrap();
    set_projection_failure(&rejected, true).await;
    let failed = try_ingest_cursor_transcript_event(
        &event.to_string(),
        &rejected,
        test_project_id(&project),
    )
    .await
    .expect_err("projection failure must surface");
    assert!(
        matches!(
            failed,
            TranscriptIngestError::Store(_)
                | TranscriptIngestError::InvalidFrameState { .. }
                | TranscriptIngestError::NonDurableRecord { .. }
                | TranscriptIngestError::HostAdmission { .. }
        ),
        "unexpected Cursor projection failure: {failed:?}"
    );
    assert_eq!(rejected.session_message_count().await.unwrap(), 0);
    // Admission commits the observation, receipt, cursor, and projection queue
    // before the V1 projection acknowledgement fails.
    let committed_cursor = first_line.len() as u64;
    assert_eq!(
        observation_source_cursor_position(
            &rejected,
            "cursor",
            "cursor-commit-before-ack",
            &project,
        )
        .await,
        Some(committed_cursor)
    );
    assert_eq!(durable_table_count(&rejected, "observations").await, 1);
    assert_eq!(
        durable_table_count(&rejected, "sanitization_receipts").await,
        1
    );
    assert_eq!(durable_table_count(&rejected, "projection_queue").await, 1);
    set_projection_failure(&rejected, false).await;
    drop(rejected);

    let retried = open_project_session_db(&project).await.unwrap();
    let recovered =
        try_ingest_cursor_transcript_event(&event.to_string(), &retried, test_project_id(&project))
            .await
            .expect("retry after projection repair");
    assert_eq!(recovered.messages_upserted, 1);
    assert_eq!(
        retried
            .search_session_messages("cursor", None, "Committed before projection", 10)
            .await
            .len(),
        1
    );
    assert_eq!(durable_table_count(&retried, "observations").await, 1);
    assert_eq!(
        durable_table_count(&retried, "sanitization_receipts").await,
        1
    );
    assert_eq!(durable_table_count(&retried, "projection_queue").await, 0);
    assert_eq!(
        observation_source_cursor_position(
            &retried,
            "cursor",
            "cursor-commit-before-ack",
            &project,
        )
        .await,
        Some(committed_cursor)
    );
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &retried, test_project_id(&project))
            .await
            .messages_upserted,
        0
    );
    assert_eq!(durable_table_count(&retried, "observations").await, 1);
    assert_eq!(durable_table_count(&retried, "projection_queue").await, 0);
}

#[tokio::test]
async fn codex_restart_partial_malformed_and_projection_failure() {
    let tmp = TempDir::new().unwrap();
    let (home, project) = setup(&tmp);
    let path = write_codex_rollout_fixture(&home, &project, "codex-restart");

    let db = open_project_session_db(&project).await.unwrap();
    ingest_global_sources_for_provider(&home, &db, &project, Some(SessionProvider::Codex)).await;
    assert_eq!(db.session_message_count().await.unwrap(), 2);
    assert_no_transcript_adjacent_fallback_writer(&db, &path);
    drop(db);

    // Partial final line: nothing past the last complete frame is admitted.
    let prefix = std::fs::read_to_string(&path).unwrap();
    std::fs::write(
        &path,
        format!(
            "{prefix}{{\"timestamp\":\"2026-01-01T00:00:03.000Z\",\"type\":\"event_msg\",\"payload\":{{\"type\":\"item_completed\",\"item\":{{\"type\":\"UserMessage\",\"id\":\"user-item-partial\",\"content\":[{{\"type\":\"text\",\"text\":\"Partial Codex"
        ),
    )
    .unwrap();
    let partial = open_project_session_db(&project).await.unwrap();
    ingest_global_sources_for_provider(&home, &partial, &project, Some(SessionProvider::Codex))
        .await;
    assert_eq!(partial.session_message_count().await.unwrap(), 2);
    assert!(
        partial
            .search_session_messages("codex", None, "Partial Codex", 10)
            .await
            .is_empty()
    );
    drop(partial);

    // Complete the line, then fail projection while the suffix is admitted.
    let suffix = serde_json::json!({
        "timestamp": "2026-01-01T00:00:03.000Z",
        "type": "event_msg",
        "payload": crate::common::codex_user_message_payload("Codex suffix after restart")
    });
    std::fs::write(&path, format!("{prefix}{suffix}\n")).unwrap();
    let rejected = open_project_session_db(&project).await.unwrap();
    set_projection_failure(&rejected, true).await;
    ingest_global_sources_for_provider(&home, &rejected, &project, Some(SessionProvider::Codex))
        .await;
    assert!(
        rejected
            .search_session_messages("codex", None, "Codex suffix after restart", 10)
            .await
            .is_empty()
    );
    set_projection_failure(&rejected, false).await;
    drop(rejected);

    let recovered = open_project_session_db(&project).await.unwrap();
    ingest_global_sources_for_provider(&home, &recovered, &project, Some(SessionProvider::Codex))
        .await;
    assert_eq!(
        recovered
            .search_session_messages("codex", None, "Codex suffix after restart", 10)
            .await
            .len(),
        1
    );
    assert_eq!(recovered.session_message_count().await.unwrap(), 3);

    // A malformed complete frame between valid lines is covered without a
    // durable row and the valid suffix after it is admitted.
    let malformed_suffix = serde_json::json!({
        "timestamp": "2026-01-01T00:00:04.000Z",
        "type": "event_msg",
        "payload": crate::common::codex_user_message_payload("Codex after malformed frame")
    });
    let current = std::fs::read_to_string(&path).unwrap();
    std::fs::write(
        &path,
        format!("{current}{{\"type\":\"event_msg\",malformed}}\n{malformed_suffix}\n"),
    )
    .unwrap();
    ingest_global_sources_for_provider(&home, &recovered, &project, Some(SessionProvider::Codex))
        .await;
    assert_eq!(
        recovered
            .search_session_messages("codex", None, "malformed", 10)
            .await
            .len(),
        1
    );
    ingest_global_sources_for_provider(&home, &recovered, &project, Some(SessionProvider::Codex))
        .await;
    assert_eq!(recovered.session_message_count().await.unwrap(), 4);
}

#[tokio::test]
async fn cline_projection_failure_retries_changed_snapshot_without_duplicate() {
    let tmp = TempDir::new().unwrap();
    let (home, project) = setup(&tmp);
    let history_path = write_task(
        &vscode_storage_root(&home, "saoudrizwan.claude-dev"),
        &project,
        "cline-crash",
    );
    let original: Vec<serde_json::Value> =
        serde_json::from_slice(&std::fs::read(&history_path).unwrap()).unwrap();

    let db = open_project_session_db(&project).await.unwrap();
    ingest_global_sources_for_provider(&home, &db, &project, Some(SessionProvider::Cline)).await;
    let first_count = db.session_message_count().await.unwrap();
    drop(db);

    let mut entries = original;
    entries.push(serde_json::json!({
        "role": "user",
        "content": "Crash before commit suffix for Cline.",
        "ts": 1_800_000_020_i64
    }));
    std::fs::write(&history_path, serde_json::to_vec_pretty(&entries).unwrap()).unwrap();

    let rejected = open_project_session_db(&project).await.unwrap();
    set_projection_failure(&rejected, true).await;
    ingest_global_sources_for_provider(&home, &rejected, &project, Some(SessionProvider::Cline))
        .await;
    assert!(
        rejected
            .search_session_messages("cline", None, "Crash before commit suffix", 10)
            .await
            .is_empty()
    );
    set_projection_failure(&rejected, false).await;
    drop(rejected);

    let recovered = open_project_session_db(&project).await.unwrap();
    ingest_global_sources_for_provider(&home, &recovered, &project, Some(SessionProvider::Cline))
        .await;
    assert_eq!(
        recovered
            .search_session_messages("cline", None, "Crash before commit suffix", 10)
            .await
            .len(),
        1
    );
    assert_eq!(
        recovered.session_message_count().await.unwrap(),
        first_count + 1
    );
    ingest_global_sources_for_provider(&home, &recovered, &project, Some(SessionProvider::Cline))
        .await;
    assert_eq!(
        recovered.session_message_count().await.unwrap(),
        first_count + 1
    );
}

#[tokio::test]
async fn claude_and_codex_jsonl_truncation_replacement_retires_prior_frames() {
    for provider in ["claude", "codex"] {
        let tmp = TempDir::new().unwrap();
        let (home, project) = setup(&tmp);
        let path = match provider {
            "claude" => write_claude_transcript(&home, &project, "claude-trunc-repl"),
            "codex" => write_codex_rollout_fixture(&home, &project, "codex-trunc-repl"),
            _ => unreachable!(),
        };

        let db = open_project_session_db(&project).await.unwrap();
        let first = ingest_jsonl_fixture(provider, &db, &home, &project).await;
        assert!(
            first.messages_upserted >= 2,
            "{provider}: initial ingest must commit provider frames"
        );
        assert_eq!(
            db.search_session_messages(provider, None, "Investigate", 10)
                .await
                .len(),
            1,
            "{provider}"
        );
        drop(db);

        // Truncate/replace the whole JSONL file (new head fingerprint / generation).
        match provider {
            "claude" => {
                let cwd = project.to_string_lossy();
                std::fs::write(
                    &path,
                    format!(
                        "{}\n{}\n",
                        serde_json::json!({
                            "type": "user",
                            "cwd": cwd,
                            "sessionId": "claude-trunc-repl",
                            "uuid": "u-repl-1",
                            "timestamp": "2026-01-02T00:00:00.000Z",
                            "message": {
                                "role": "user",
                                "content": "claude-trunc-repl-9f3a second generation."
                            }
                        }),
                        serde_json::json!({
                            "type": "assistant",
                            "cwd": cwd,
                            "sessionId": "claude-trunc-repl",
                            "uuid": "u-repl-2",
                            "timestamp": "2026-01-02T00:00:05.000Z",
                            "message": {
                                "role": "assistant",
                                "content": [
                                    {
                                        "type": "text",
                                        "text": "claude-trunc-repl-catchup-9f3a reply."
                                    }
                                ]
                            }
                        }),
                    ),
                )
                .unwrap();
            }
            "codex" => {
                std::fs::write(
                    &path,
                    format!(
                        "{}\n{}\n{}\n",
                        serde_json::json!({
                            "timestamp": "2026-01-02T00:00:00.000Z",
                            "type": "session_meta",
                            "payload": {
                                "id": "codex-trunc-repl",
                                "cwd": project.to_string_lossy(),
                                "model": "gpt-5.5"
                            }
                        }),
                        serde_json::json!({
                            "timestamp": "2026-01-02T00:00:01.000Z",
                            "type": "event_msg",
                            "payload": crate::common::codex_user_message_payload("codex-trunc-repl-9f3a second generation.")
                        }),
                        serde_json::json!({
                            "timestamp": "2026-01-02T00:00:02.000Z",
                            "type": "event_msg",
                            "payload": {
                                "type": "agent_message",
                                "message": "codex-trunc-repl-catchup-9f3a reply."
                            }
                        }),
                    ),
                )
                .unwrap();
            }
            _ => unreachable!(),
        }

        let replaced = open_project_session_db(&project).await.unwrap();
        let stats = ingest_jsonl_fixture(provider, &replaced, &home, &project).await;
        assert_eq!(stats.messages_upserted, 2, "{provider}");
        assert_eq!(
            replaced.session_message_count().await.unwrap(),
            2,
            "{provider}: the replacement retires every frame it no longer offers"
        );
        assert!(
            replaced
                .search_session_messages(provider, None, "Investigate", 10)
                .await
                .is_empty(),
            "{provider}"
        );
        assert_eq!(
            replaced
                .search_session_messages(provider, None, &format!("{provider}-trunc-repl-9f3a"), 10)
                .await
                .len(),
            1,
            "{provider}"
        );
        assert_eq!(
            replaced
                .search_session_messages(
                    provider,
                    None,
                    &format!("{provider}-trunc-repl-catchup-9f3a"),
                    10
                )
                .await
                .len(),
            1,
            "{provider}"
        );
        assert_eq!(
            ingest_jsonl_fixture(provider, &replaced, &home, &project)
                .await
                .messages_upserted,
            0,
            "{provider}: exact replay must be a durable no-op"
        );
    }
}

async fn ingest_jsonl_fixture(
    provider: &str,
    runtime: &ProjectSessionTestRuntime,
    home: &Path,
    project: &Path,
) -> TranscriptIngestStats {
    match provider {
        "claude" => try_ingest_claude_source(runtime, &ClaudeSource::with_home(home), project)
            .await
            .unwrap(),
        "codex" => {
            ingest_global_sources_for_provider(home, runtime, project, Some(SessionProvider::Codex))
                .await
        }
        _ => unreachable!(),
    }
}

#[tokio::test]
async fn cursor_jsonl_rotation_rename_rescans_replacement_without_gap() {
    let tmp = TempDir::new().unwrap();
    let project = init_project(&tmp);
    let transcript_path = tmp.path().join("cursor-rotated.jsonl");
    std::fs::write(
        &transcript_path,
        "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"orig-cursor-rot-9f3a first generation.\"}]}}\n",
    )
    .unwrap();
    let event = serde_json::json!({
        "session_id": "cursor-rotated",
        "transcript_path": transcript_path,
        "workspace_roots": [project]
    });

    let db = open_project_session_db(&project).await.unwrap();
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project))
            .await
            .messages_upserted,
        1
    );

    // Rotate: rename the active handle aside, then write a replacement at the
    // same path (new file identity / generation).
    let archived = tmp.path().join("cursor-rotated.archived.jsonl");
    std::fs::rename(&transcript_path, &archived).unwrap();
    std::fs::write(
        &transcript_path,
        "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"rot-cursor-gen-9f3a second generation.\"}]}}\n{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"rot-cursor-catchup-9f3a reply.\"}]}}\n",
    )
    .unwrap();

    let rotated =
        ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project)).await;
    assert_eq!(rotated.messages_upserted, 2);
    assert_eq!(db.session_message_count().await.unwrap(), 2);
    assert!(
        db.search_session_messages("cursor", None, "orig-cursor-rot-9f3a", 10)
            .await
            .is_empty(),
        "the transcript path, not the archived file, is the source of truth"
    );
    assert_eq!(
        db.search_session_messages("cursor", None, "rot-cursor-gen-9f3a", 10)
            .await
            .len(),
        1
    );
    assert_eq!(
        db.search_session_messages("cursor", None, "rot-cursor-catchup-9f3a", 10)
            .await
            .len(),
        1
    );
    assert_eq!(
        ingest_cursor_transcript_event(&event.to_string(), &db, test_project_id(&project))
            .await
            .messages_upserted,
        0
    );
}

#[tokio::test]
async fn claude_observation_commit_before_ack_replays_after_reopen() {
    let tmp = TempDir::new().unwrap();
    let (home, project) = setup(&tmp);
    init_git_repo(&project);
    mark_test_project(&project);
    let path = write_claude_transcript(&home, &project, "claude-commit-before-ack");

    let rejected = open_project_session_db(&project).await.unwrap();
    assert_no_transcript_adjacent_fallback_writer(&rejected, &path);
    set_projection_failure(&rejected, true).await;
    let _ = ingest_global_sources_for_provider(
        &home,
        &rejected,
        &project,
        Some(SessionProvider::Claude),
    )
    .await;
    assert_eq!(rejected.session_message_count().await.unwrap(), 0);
    assert!(
        rejected
            .search_session_messages("claude", None, "billing pipeline regression", 10)
            .await
            .is_empty()
    );
    let observations = durable_table_count(&rejected, "observations").await;
    let receipts = durable_table_count(&rejected, "sanitization_receipts").await;
    let queued = durable_table_count(&rejected, "projection_queue").await;
    assert!(
        observations >= 1,
        "Claude observation commits before projection ack"
    );
    assert!(
        receipts >= 1,
        "Claude sanitization receipts commit with observations"
    );
    assert!(
        queued >= 1,
        "Claude projection work stays queued across the failed ack"
    );
    set_projection_failure(&rejected, false).await;
    drop(rejected);

    let recovered = open_project_session_db(&project).await.unwrap();
    assert_eq!(
        ingest_global_sources_for_provider(
            &home,
            &recovered,
            &project,
            Some(SessionProvider::Claude)
        )
        .await
        .messages_upserted,
        2
    );
    assert_eq!(
        recovered
            .search_session_messages("claude", None, "fixed", 10)
            .await
            .len(),
        1
    );
    assert_eq!(
        durable_table_count(&recovered, "observations").await,
        observations
    );
    assert_eq!(
        durable_table_count(&recovered, "sanitization_receipts").await,
        receipts
    );
    assert_eq!(durable_table_count(&recovered, "projection_queue").await, 0);
    assert_eq!(
        ingest_global_sources_for_provider(
            &home,
            &recovered,
            &project,
            Some(SessionProvider::Claude)
        )
        .await
        .messages_upserted,
        0
    );
}
