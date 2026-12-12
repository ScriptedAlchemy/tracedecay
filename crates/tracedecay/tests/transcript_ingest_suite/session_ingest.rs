use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use tracedecay_domain::{BrainId, ProjectId};
use tracedecay_global_db::RegisteredGlobalDbLeaseV1;

use tracedecay_host_admission::session_ingest_authority::GlobalDbSessionIngestAuthority;
use tracedecay_project::test_support::host_admission::HostAdmissionTestRuntimeV1;
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_sessions::admission::HostAdmissionScope;
use tracedecay_sessions::observation::ObservationCancellation;
use tracedecay_sessions::runtime::ingest::test_support::{
    IngestPassBounds, PROJECT_INGEST_PROVIDER_FRONTIER_KEY, USER_INGEST_PROVIDER_FRONTIER_KEY,
    ingest_project_sources_for_provider_bounded,
    ingest_user_global_sources_for_provider_with_roots_bounded,
};
use tracedecay_sessions::runtime::ingest::{
    IngestPassCoverage, ingest_project_sources_for_provider,
    ingest_user_global_sources_for_startup_with_db_and_codex_state, registered_project_roots_from,
};
use tracedecay_sessions::runtime::{TranscriptIngestOutcome, with_transcript_source_profile};
use tracedecay_sessions::{SessionProvider, TranscriptIngestStats};
use tracedecay_store_runtime::DaemonSessionRuntimeRegistryV1;

static INGEST_TEST_NONCE: AtomicU64 = AtomicU64::new(1);

const TEST_INGEST_BOUNDS: IngestPassBounds = IngestPassBounds {
    discovered_units: 16,
    units_per_pass: 8,
    units_per_source: 8,
    queue_depth: 8,
    bytes_per_unit: 1024,
    bytes_per_pass: 4096,
    retries: 0,
};

struct IngestTestRuntime {
    database: RegisteredGlobalDbLeaseV1,
    _registry: DaemonSessionRuntimeRegistryV1,
    _scope: tracedecay_runtime_core::db::DaemonDatabaseScope,
    /// Owned only by runtimes with a throwaway profile; restart-shaped tests
    /// keep the profile root alive in the test body and reopen it.
    _profile: Option<tempfile::TempDir>,
    /// Project runs only: a project sessions store carries its verified graph
    /// runtime once its project-memory owner is mounted, and Git evidence
    /// convergence, which every project catch-up pass finalizes through,
    /// refuses to publish without one. Holding the memory database keeps that
    /// owner mounted for the whole pass, the way the daemon does.
    _memory: Option<std::sync::Arc<tracedecay_runtime_core::db::Database>>,
}

impl IngestTestRuntime {
    /// Observation capture refuses to run without the process background-CPU
    /// authority that daemon startup installs; the fixture injects the same
    /// one the production daemon composes.
    fn authority(&self) -> GlobalDbSessionIngestAuthority<RegisteredGlobalDbLeaseV1> {
        let background_cpu =
            tracedecay_project::test_support::host_admission::ensure_process_background_cpu_authority()
                .expect("install fixture worker plan authority");
        GlobalDbSessionIngestAuthority::new(self.database.clone())
            .with_background_cpu(background_cpu)
    }
}

async fn open_registry(
    purpose: &str,
) -> (
    tempfile::TempDir,
    tracedecay_runtime_core::db::DaemonDatabaseScope,
    DaemonSessionRuntimeRegistryV1,
) {
    let profile = tempfile::tempdir().unwrap();
    let (_, scope, registry) = open_registry_at(&profile.path().join("profile"), purpose).await;
    (profile, scope, registry)
}

async fn open_registry_at(
    profile_root: &Path,
    purpose: &str,
) -> (
    tracedecay_daemon_identity::profile_identity::LocalProfileIdentityAuthorityV1,
    tracedecay_runtime_core::db::DaemonDatabaseScope,
    DaemonSessionRuntimeRegistryV1,
) {
    let identity =
        tracedecay_daemon_identity::profile_identity::load_or_create(profile_root).unwrap();
    let nonce = INGEST_TEST_NONCE.fetch_add(1, Ordering::Relaxed);
    let scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
        identity.profile_root(),
        nonce,
        &format!("{purpose}-{nonce}"),
    )
    .unwrap();
    let registry = DaemonSessionRuntimeRegistryV1::open(identity.clone())
        .await
        .unwrap();
    (identity, scope, registry)
}

/// Closes a registry the way daemon shutdown does. A bare drop leaves the
/// session relation-graph open task holding the store registry, and that task
/// closes the store writer on a native worker after the drop returns. A reopen
/// then races the old writer's shutdown checkpoint for the write lock.
async fn close_registry(registry: DaemonSessionRuntimeRegistryV1) {
    registry.shutdown_terminal_tasks().await.unwrap();
    registry
        .close_retained_graph_runtimes_for_shutdown(
            std::time::Instant::now() + std::time::Duration::from_mins(1),
        )
        .await
        .unwrap();
}

async fn profile_test_runtime() -> IngestTestRuntime {
    let (profile, scope, registry) = open_registry("sessions-ingest-profile-test").await;
    let database = registry.profile_sessions().await.unwrap();
    IngestTestRuntime {
        database,
        _registry: registry,
        _scope: scope,
        _profile: Some(profile),
        _memory: None,
    }
}

async fn project_test_runtime(project_root: &Path, project_id: ProjectId) -> IngestTestRuntime {
    let (profile, scope, registry) = open_registry("sessions-ingest-project-test").await;
    tracedecay_runtime_core::storage::pin_fixture_repository_identity(
        project_root,
        project_id.as_str(),
    )
    .unwrap();
    let memory = registry
        .project_memory(project_id.clone(), [project_root.to_path_buf()])
        .await
        .unwrap();
    let database = registry
        .project_sessions(project_id, [project_root.to_path_buf()])
        .await
        .unwrap();
    IngestTestRuntime {
        database,
        _registry: registry,
        _scope: scope,
        _profile: Some(profile),
        _memory: Some(memory),
    }
}

fn scheduler_test_project_id() -> ProjectId {
    ProjectId::new(format!(
        "scheduler-test-{}",
        INGEST_TEST_NONCE.fetch_add(1, Ordering::Relaxed)
    ))
    .unwrap()
}

#[tokio::test]
async fn missing_project_identity_fails_before_ingest_writes() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = profile_test_runtime().await;
    let authority = runtime.authority();

    let shard = &runtime.database.binding().shard_id;

    let outcome = ingest_project_sources_for_provider(
        &shard.brain_id,
        &shard.profile_id,
        &authority,
        temp.path(),
        None,
        None,
        true,
    )
    .await;

    assert_eq!(outcome.failures.len(), 1);
    assert_eq!(outcome.failures[0].reason_code, "project_identity_missing");
    assert_eq!(outcome.stats, TranscriptIngestStats::default());
}

#[tokio::test]
async fn mismatched_project_id_fails_before_provider_catch_up() {
    let temp = tempfile::tempdir().unwrap();
    let project = temp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let mounted_project_id = scheduler_test_project_id();
    let requested_project_id = scheduler_test_project_id();
    let runtime = project_test_runtime(&project, mounted_project_id.clone()).await;
    let authority = runtime.authority();
    let shard = &runtime.database.binding().shard_id;

    let outcome = ingest_project_sources_for_provider(
        &shard.brain_id,
        &shard.profile_id,
        &authority,
        &project,
        Some(requested_project_id),
        None,
        true,
    )
    .await;

    assert_eq!(outcome.failures.len(), 1);
    assert_eq!(
        outcome.failures[0].reason_code,
        "project_sessions_authority_mismatch"
    );
    assert_eq!(outcome.stats, TranscriptIngestStats::default());
    assert_eq!(
        runtime.database.binding().shard_id.scope,
        tracedecay_store::StoreShardScopeV1::ProjectSessions {
            project_id: mounted_project_id
        }
    );
}

#[tokio::test]
async fn foreign_brain_profile_session_authority_fails_before_store_mutation() {
    let source_root = tempfile::tempdir().unwrap();
    let rollout_dir = source_root.path().join(".codex/sessions/2026/08/22");
    std::fs::create_dir_all(&rollout_dir).unwrap();
    let rollout = format!(
        "{}\n{}\n",
        serde_json::json!({
            "timestamp": "2026-08-22T00:00:00.000Z",
            "type": "session_meta",
            "payload": {
                "id": "foreign-profile-session",
                "cwd": source_root.path(),
                "model": "gpt-5.6",
            },
        }),
        serde_json::json!({
            "timestamp": "2026-08-22T00:00:01.000Z",
            "type": "event_msg",
            "payload": crate::common::codex_user_message_payload("must not persist"),
        }),
    );
    std::fs::write(
        rollout_dir.join("rollout-foreign-profile-session.jsonl"),
        rollout,
    )
    .unwrap();
    let runtime = profile_test_runtime().await;
    let authority = runtime.authority();
    let shard = &runtime.database.binding().shard_id;
    let foreign_brain = BrainId::new("brain.foreign-profile-session").unwrap();
    let before_frontier = runtime
        .database
        .get_parse_offset(USER_INGEST_PROVIDER_FRONTIER_KEY)
        .await
        .unwrap();
    let before_messages = runtime.database.session_message_count().await.unwrap();

    let outcome = ingest_user_global_sources_for_provider_with_roots_bounded(
        (&foreign_brain, &shard.profile_id, &authority),
        source_root.path(),
        Some(SessionProvider::Codex),
        Vec::new(),
        TEST_INGEST_BOUNDS,
        &ObservationCancellation::default(),
    )
    .await;

    assert_eq!(outcome.failures.len(), 1);
    assert_eq!(
        outcome.failures[0].reason_code,
        "profile_sessions_authority_mismatch"
    );
    assert!(!outcome.failures[0].retryable);
    assert_eq!(outcome.stats, TranscriptIngestStats::default());
    assert!(!outcome.scheduling_state_written);
    assert_eq!(outcome.units_admitted, 0);
    assert_eq!(
        runtime
            .database
            .get_parse_offset(USER_INGEST_PROVIDER_FRONTIER_KEY)
            .await
            .unwrap(),
        before_frontier,
        "foreign identity must not advance the user-ingest frontier"
    );
    assert_eq!(
        runtime.database.session_message_count().await.unwrap(),
        before_messages,
        "foreign identity must not persist transcript messages"
    );
}

#[tokio::test]
async fn distinct_profile_roots_publish_distinct_production_session_identities() {
    let temporary = tempfile::tempdir().unwrap();
    let first_root = temporary.path().join("first-profile");
    let second_root = temporary.path().join("second-profile");

    let (first_identity, first_scope, first_registry) =
        open_registry_at(&first_root, "distinct-profile-first").await;
    let first_database = first_registry.profile_sessions().await.unwrap();
    let first_shard = first_database.binding().shard_id.clone();
    assert_eq!(&first_shard.brain_id, first_identity.brain_id());
    assert_eq!(&first_shard.profile_id, first_identity.profile_id());
    drop(first_database);
    drop(first_registry);
    drop(first_scope);

    let (second_identity, second_scope, second_registry) =
        open_registry_at(&second_root, "distinct-profile-second").await;
    let second_database = second_registry.profile_sessions().await.unwrap();
    let second_shard = second_database.binding().shard_id.clone();
    assert_eq!(&second_shard.brain_id, second_identity.brain_id());
    assert_eq!(&second_shard.profile_id, second_identity.profile_id());

    assert_ne!(first_identity.brain_id(), second_identity.brain_id());
    assert_ne!(first_identity.profile_id(), second_identity.profile_id());
    assert_ne!(first_shard, second_shard);
    drop((second_database, second_registry, second_scope));
}

#[tokio::test]
async fn one_profile_root_reopens_with_its_persisted_session_identity() {
    let temporary = tempfile::tempdir().unwrap();
    let profile_root = temporary.path().join("stable-profile");

    let (first_identity, first_scope, first_registry) =
        open_registry_at(&profile_root, "stable-profile-first").await;
    let first_database = first_registry.profile_sessions().await.unwrap();
    let first_shard = first_database.binding().shard_id.clone();
    drop(first_database);
    close_registry(first_registry).await;
    drop(first_scope);

    let (second_identity, second_scope, second_registry) =
        open_registry_at(&profile_root, "stable-profile-second").await;
    let second_database = second_registry.profile_sessions().await.unwrap();

    assert_eq!(first_identity, second_identity);
    assert_eq!(first_shard, second_database.binding().shard_id);
    drop((second_database, second_registry, second_scope));
}

#[tokio::test]
async fn cancelled_user_pass_reports_partial_coverage() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = profile_test_runtime().await;
    let authority = runtime.authority();
    let shard = &runtime.database.binding().shard_id;
    let cancellation = ObservationCancellation::default();
    cancellation.cancel();

    let outcome = ingest_user_global_sources_for_provider_with_roots_bounded(
        (&shard.brain_id, &shard.profile_id, &authority),
        temp.path(),
        None,
        Vec::new(),
        TEST_INGEST_BOUNDS,
        &cancellation,
    )
    .await;

    assert_eq!(outcome.units_admitted, 0);
    assert_eq!(
        outcome.coverage,
        IngestPassCoverage::Partial { deferred_units: 12 }
    );
    assert!(
        outcome
            .failures
            .iter()
            .any(|failure| failure.reason_code == "ingest_pass_cancelled")
    );
}

#[tokio::test]
async fn cancelled_startup_user_ingest_stops_before_registry_reads() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = profile_test_runtime().await;
    let authority = runtime.authority();
    let shard = &runtime.database.binding().shard_id;
    let cancellation = ObservationCancellation::default();
    cancellation.cancel();

    let codex_discovery = tracedecay_sessions::runtime::hosts::codex::CodexDiscoveryHub::default();
    let outcome = ingest_user_global_sources_for_startup_with_db_and_codex_state(
        &shard.brain_id,
        &shard.profile_id,
        &authority,
        &authority,
        temp.path(),
        &cancellation,
        (&codex_discovery, "session-ingest-test"),
    )
    .await;

    assert_eq!(outcome.stats, TranscriptIngestStats::default());
    assert!(
        outcome
            .failures
            .iter()
            .any(|failure| failure.reason_code == "ingest_pass_cancelled")
    );
}

/// The registry decides which projects user scope excludes. A session-store
/// authority in that slot is the wrong shard, so the startup sweep must refuse
/// before it reads a single root rather than sweep against an unverified set.
#[tokio::test]
async fn startup_user_ingest_refuses_a_registry_that_is_not_the_profile_authority() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = profile_test_runtime().await;
    let authority = runtime.authority();
    let shard = &runtime.database.binding().shard_id;
    assert_eq!(
        shard.scope,
        tracedecay_store::StoreShardScopeV1::ProfileSessions,
        "the fixture must hand over the wrong shard on purpose"
    );
    let codex_discovery = tracedecay_sessions::runtime::hosts::codex::CodexDiscoveryHub::default();

    let outcome = ingest_user_global_sources_for_startup_with_db_and_codex_state(
        &shard.brain_id,
        &shard.profile_id,
        &authority,
        &authority,
        temp.path(),
        &ObservationCancellation::default(),
        (&codex_discovery, "session-ingest-registry-mismatch"),
    )
    .await;

    assert_eq!(outcome.stats, TranscriptIngestStats::default());
    assert_eq!(outcome.failures.len(), 1, "{:?}", outcome.failures);
    assert_eq!(
        outcome.failures[0].reason_code,
        "project_registry_authority_mismatch"
    );
    assert!(!outcome.failures[0].retryable);
    assert!(!outcome.scheduling_state_written);
    assert_eq!(outcome.units_admitted, 0);
    assert_eq!(
        runtime
            .database
            .get_parse_offset(USER_INGEST_PROVIDER_FRONTIER_KEY)
            .await
            .unwrap(),
        None,
        "a refused registry must not advance the user-ingest frontier"
    );

    // Only a completed pass arms the startup cooldown. A refusal is not a
    // completion, so the next call must run and be refused again rather than
    // return the empty outcome a cooldown would hand back.
    let again = ingest_user_global_sources_for_startup_with_db_and_codex_state(
        &shard.brain_id,
        &shard.profile_id,
        &authority,
        &authority,
        temp.path(),
        &ObservationCancellation::default(),
        (&codex_discovery, "session-ingest-registry-mismatch-again"),
    )
    .await;
    assert_eq!(again.failures.len(), 1, "{:?}", again.failures);
    assert_eq!(
        again.failures[0].reason_code,
        "project_registry_authority_mismatch"
    );
}

/// The daemon hands the startup sweep the profile's own `Profile`-scoped
/// registry beside its `ProfileSessions` store. That pairing is the supported
/// one and must run the pass instead of tripping the registry check.
#[tokio::test]
async fn startup_user_ingest_accepts_the_profile_scoped_registry() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = HostAdmissionTestRuntimeV1::profile(temp.path().join("profile"))
        .await
        .unwrap();
    let registry = GlobalDbSessionIngestAuthority::new(runtime.profile_database_lease().clone())
        .with_background_cpu(runtime.background_cpu());
    let sessions = GlobalDbSessionIngestAuthority::new(
        runtime
            .registered_database_lease(HostAdmissionScope::Profile)
            .unwrap()
            .clone(),
    )
    .with_background_cpu(runtime.background_cpu());
    assert_eq!(
        registry.shard_id().scope,
        tracedecay_store::StoreShardScopeV1::Profile
    );
    let codex_discovery = tracedecay_sessions::runtime::hosts::codex::CodexDiscoveryHub::default();

    let outcome = ingest_user_global_sources_for_startup_with_db_and_codex_state(
        registry.shard_id().brain_id(),
        registry.shard_id().profile_id(),
        &sessions,
        &registry,
        runtime.profile_root_for_test(),
        &ObservationCancellation::default(),
        (&codex_discovery, "session-ingest-registry-matches"),
    )
    .await;

    assert!(
        outcome.failures.is_empty(),
        "the profile-scoped registry must pass validation and the pass must run: {:?}",
        outcome.failures
    );
    assert_eq!(
        outcome.coverage,
        IngestPassCoverage::Complete,
        "an empty profile is swept to completion"
    );
    assert!(
        !outcome.provider_units.is_empty(),
        "the pass must reach its providers: {:?}",
        outcome.provider_units
    );

    // A completed pass arms the per-profile cooldown, so an immediate second
    // call is turned away as recently completed instead of sweeping again.
    let again = ingest_user_global_sources_for_startup_with_db_and_codex_state(
        registry.shard_id().brain_id(),
        registry.shard_id().profile_id(),
        &sessions,
        &registry,
        runtime.profile_root_for_test(),
        &ObservationCancellation::default(),
        (&codex_discovery, "session-ingest-registry-matches-again"),
    )
    .await;
    assert_eq!(again.coverage, IngestPassCoverage::Complete);
    assert!(again.failures.is_empty(), "{:?}", again.failures);
    assert!(
        again.provider_units.is_empty(),
        "a cooldown turn-away must not run any provider: {:?}",
        again.provider_units
    );
}

/// Validation precedes cooldown success on one profile. A refused registry
/// must neither arm the cooldown nor poison the profile, so the very next
/// call with the profile's own registry still runs and completes.
#[tokio::test]
async fn startup_user_ingest_refusal_does_not_count_as_cooldown_success() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = HostAdmissionTestRuntimeV1::profile(temp.path().join("profile"))
        .await
        .unwrap();
    let registry = GlobalDbSessionIngestAuthority::new(runtime.profile_database_lease().clone())
        .with_background_cpu(runtime.background_cpu());
    let sessions = GlobalDbSessionIngestAuthority::new(
        runtime
            .registered_database_lease(HostAdmissionScope::Profile)
            .unwrap()
            .clone(),
    )
    .with_background_cpu(runtime.background_cpu());
    let codex_discovery = tracedecay_sessions::runtime::hosts::codex::CodexDiscoveryHub::default();
    let profile_root = runtime.profile_root_for_test();

    let refused = ingest_user_global_sources_for_startup_with_db_and_codex_state(
        registry.shard_id().brain_id(),
        registry.shard_id().profile_id(),
        &sessions,
        // The session store in the registry slot is the wrong shard.
        &sessions,
        profile_root,
        &ObservationCancellation::default(),
        (&codex_discovery, "session-ingest-refusal-then-accept"),
    )
    .await;
    assert_eq!(
        refused.failures.len(),
        1,
        "the wrong registry must be refused: {:?}",
        refused.failures
    );
    assert_eq!(
        refused.failures[0].reason_code,
        "project_registry_authority_mismatch"
    );

    let accepted = ingest_user_global_sources_for_startup_with_db_and_codex_state(
        registry.shard_id().brain_id(),
        registry.shard_id().profile_id(),
        &sessions,
        &registry,
        profile_root,
        &ObservationCancellation::default(),
        (&codex_discovery, "session-ingest-refusal-then-accept"),
    )
    .await;
    assert!(
        accepted.failures.is_empty(),
        "a refusal must not arm the cooldown: the valid pass must run: {:?}",
        accepted.failures
    );
    assert_eq!(accepted.coverage, IngestPassCoverage::Complete);
    assert!(
        !accepted.provider_units.is_empty(),
        "the valid pass must reach its providers: {:?}",
        accepted.provider_units
    );
}

#[tokio::test]
async fn registered_project_roots_include_modern_registry_aliases() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().join("repo");
    let worktree = temp.path().join("repo-worktree");
    std::fs::create_dir_all(&canonical).unwrap();
    std::fs::create_dir_all(&worktree).unwrap();
    let canonical = tracedecay_runtime_core::path_safety::canonical_root_identity(&canonical);
    let worktree = tracedecay_runtime_core::path_safety::canonical_root_identity(&worktree);
    let runtime = profile_test_runtime().await;
    runtime
        .database
        .upsert_code_project("project-1", &canonical, None, None, None)
        .await
        .unwrap();
    runtime
        .database
        .upsert_project_alias(&worktree, "project-1")
        .await
        .unwrap();
    let authority = runtime.authority();
    let roots = registered_project_roots_from(&authority).await.unwrap();

    assert!(
        roots.contains(&canonical),
        "missing {canonical:?} from {roots:?}"
    );
    assert!(
        roots.contains(&worktree),
        "missing {worktree:?} from {roots:?}"
    );
}

/// One provider per bounded pass, so the rotation frontier is observable
/// after every pass. Byte caps stay wide: these tests pin scheduling, not
/// byte-budget truncation inside a provider.
const ROTATION_TEST_BOUNDS: IngestPassBounds = IngestPassBounds {
    discovered_units: 16,
    units_per_pass: 1,
    units_per_source: 8,
    queue_depth: 8,
    bytes_per_unit: 1 << 20,
    bytes_per_pass: 1 << 20,
    retries: 0,
};

/// Wide enough to admit every project catch-up provider in one pass.
const FULL_SWEEP_TEST_BOUNDS: IngestPassBounds = IngestPassBounds {
    discovered_units: 16,
    units_per_pass: 16,
    units_per_source: 16,
    queue_depth: 16,
    bytes_per_unit: 1 << 20,
    bytes_per_pass: 16 << 20,
    retries: 0,
};

/// Codex rollout whose `session_meta.cwd` binds it to `project`.
fn write_codex_rollout_fixture(home: &Path, project: &Path, session: &str) -> PathBuf {
    let dir = home.join(".codex/sessions/2026/01/01");
    std::fs::create_dir_all(&dir).unwrap();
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
            "payload": crate::common::codex_user_message_payload("Investigate the rotation backlog")
        }),
        serde_json::json!({
            "timestamp": "2026-01-01T00:00:02.000Z",
            "type": "event_msg",
            "payload": {"type": "agent_message", "message": "The rotation backlog is covered."}
        }),
    );
    let path = dir.join(format!("rollout-2026-01-01T00-00-00-{session}.jsonl"));
    std::fs::write(&path, contents).unwrap();
    path
}

/// The codex scope matcher resolves rollout membership through the cwd's
/// git worktree, and post-ingest commit attribution scans `git log`, so
/// rotation fixtures are real repositories with one commit.
fn init_fixture_git_repo(project: &Path) {
    let run = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(project)
            .output()
            .expect("git fixture command");
        assert!(output.status.success(), "git {args:?} failed: {output:?}");
    };
    run(&["init", "-q"]);
    run(&[
        "-c",
        "user.name=TraceDecay Tests",
        "-c",
        "user.email=tests@example.invalid",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "rotation fixture",
    ]);
}

/// Claude Code transcript whose recorded `cwd` binds it to `project`.
fn write_claude_transcript_fixture(home: &Path, project: &Path, session: &str) {
    let dir = home.join(".claude/projects/-rotation-fixture");
    std::fs::create_dir_all(&dir).unwrap();
    let cwd = project.to_string_lossy();
    let contents = format!(
        "{}\n{}\n",
        serde_json::json!({
            "type": "user",
            "cwd": cwd,
            "sessionId": session,
            "uuid": "u1",
            "timestamp": "2026-01-01T00:00:00.000Z",
            "message": {"role": "user", "content": "Catch up the claude rotation slot"}
        }),
        serde_json::json!({
            "type": "assistant",
            "cwd": cwd,
            "sessionId": session,
            "uuid": "u2",
            "timestamp": "2026-01-01T00:00:05.000Z",
            "message": {
                "role": "assistant",
                "content": [{"type": "text", "text": "The claude rotation slot is covered."}]
            }
        }),
    );
    std::fs::write(dir.join(format!("{session}.jsonl")), contents).unwrap();
}

async fn run_bounded_project_pass(
    runtime: &IngestTestRuntime,
    project: &Path,
    home: &Path,
    project_id: &ProjectId,
    provider: Option<SessionProvider>,
    bounds: IngestPassBounds,
) -> TranscriptIngestOutcome {
    let authority = runtime.authority();
    let shard = runtime.database.binding().shard_id.clone();
    let cancellation = ObservationCancellation::default();
    let pass = ingest_project_sources_for_provider_bounded(
        (&shard.brain_id, &shard.profile_id, &authority),
        project,
        Some(project_id.clone()),
        provider,
        true,
        bounds,
        &cancellation,
    );
    with_transcript_source_profile(ProfileRoot::under_home(home), pass).await
}

async fn project_rotation_frontier(runtime: &IngestTestRuntime) -> Option<u64> {
    runtime
        .database
        .get_parse_offset(PROJECT_INGEST_PROVIDER_FRONTIER_KEY)
        .await
        .unwrap()
        .map(|offset| offset.byte_offset)
}

/// One bounded catch-up pass covers exactly the rotation window and persists
/// the frontier, so backlog progress is durable per pass instead of only at
/// the end of the whole sweep.
#[tokio::test]
async fn bounded_project_catch_up_pass_persists_the_rotation_frontier() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let project = temp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    init_fixture_git_repo(&project);
    let project_id = scheduler_test_project_id();
    write_codex_rollout_fixture(&home, &project, "codex-rotation-bounded");
    write_claude_transcript_fixture(&home, &project, "claude-rotation-bounded");
    let runtime = project_test_runtime(&project, project_id.clone()).await;

    let outcome = run_bounded_project_pass(
        &runtime,
        &project,
        &home,
        &project_id,
        None,
        ROTATION_TEST_BOUNDS,
    )
    .await;

    assert_eq!(
        outcome.stats.messages_upserted, 2,
        "the first bounded pass covers only the codex slot; coverage {:?} failures {:?}",
        outcome.coverage, outcome.failures,
    );
    assert!(
        outcome.has_deferred_work(),
        "a bounded pass over a multi-provider backlog reports deferred work"
    );
    assert!(outcome.scheduling_state_written);
    assert_eq!(
        outcome.provider_units.into_iter().collect::<Vec<_>>(),
        vec![(
            "codex",
            tracedecay_sessions::ProviderPassUnits {
                units_projected: 1,
                ..Default::default()
            }
        )],
        "the pass reports the dispositions of the one provider it admitted"
    );
    assert_eq!(project_rotation_frontier(&runtime).await, Some(1));
    assert_eq!(runtime.database.session_message_count().await.unwrap(), 2);
}

#[tokio::test]
async fn a_blocked_full_provider_sweep_does_not_schedule_itself_again() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let project = temp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    init_fixture_git_repo(&project);
    let project_id = scheduler_test_project_id();
    let path = write_codex_rollout_fixture(&home, &project, "codex-blocked-sweep");
    let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
    let len = file.metadata().unwrap().len();
    file.set_len(len - 1).unwrap();
    drop(file);
    let runtime = project_test_runtime(&project, project_id.clone()).await;
    let run = || {
        run_bounded_project_pass(
            &runtime,
            &project,
            &home,
            &project_id,
            None,
            FULL_SWEEP_TEST_BOUNDS,
        )
    };
    let first = run().await;
    assert_eq!(first.stats.messages_upserted, 1);
    assert!(first.made_progress());

    for _ in 0..2 {
        let pass = run().await;
        assert!(pass.has_deferred_work(), "{:?}", pass.coverage);
        assert!(!pass.scheduling_state_written);
        assert!(!pass.made_progress(), "{:?}", pass.stats);
        assert_eq!(project_rotation_frontier(&runtime).await, None);
    }

    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    file.write_all(b"\n").unwrap();
    let resumed = run().await;
    assert_eq!(resumed.stats.messages_upserted, 1);
    assert!(resumed.made_progress());
    assert_eq!(runtime.database.session_message_count().await.unwrap(), 2);
}

/// Kill the "daemon" (drop every store handle) between bounded passes: the
/// reopened runtime resumes the rotation from the durable frontier instead of
/// restarting at the first provider, and no already-ingested content is
/// duplicated.
#[tokio::test]
async fn project_catch_up_resumes_from_the_persisted_frontier_after_restart() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let profile_root = temp.path().join("profile");
    let project = temp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    init_fixture_git_repo(&project);
    let project_id = scheduler_test_project_id();
    tracedecay_runtime_core::storage::pin_fixture_repository_identity(
        &project,
        project_id.as_str(),
    )
    .unwrap();
    write_codex_rollout_fixture(&home, &project, "codex-rotation-restart");
    write_claude_transcript_fixture(&home, &project, "claude-rotation-restart");

    let reopen = || async {
        let (_, scope, registry) = open_registry_at(&profile_root, "rotation-restart").await;
        let memory = registry
            .project_memory(project_id.clone(), [project.clone()])
            .await
            .unwrap();
        let database = registry
            .project_sessions(project_id.clone(), [project.clone()])
            .await
            .unwrap();
        IngestTestRuntime {
            database,
            _registry: registry,
            _scope: scope,
            _profile: None,
            _memory: Some(memory),
        }
    };

    {
        let runtime = reopen().await;
        let first = run_bounded_project_pass(
            &runtime,
            &project,
            &home,
            &project_id,
            None,
            ROTATION_TEST_BOUNDS,
        )
        .await;
        assert_eq!(
            first.stats.messages_upserted, 2,
            "codex slot ingested; coverage {:?} failures {:?}",
            first.coverage, first.failures,
        );
        assert_eq!(project_rotation_frontier(&runtime).await, Some(1));
    }

    let runtime = reopen().await;
    assert_eq!(
        project_rotation_frontier(&runtime).await,
        Some(1),
        "the rotation frontier survives the restart"
    );
    let resumed = run_bounded_project_pass(
        &runtime,
        &project,
        &home,
        &project_id,
        None,
        ROTATION_TEST_BOUNDS,
    )
    .await;
    assert_eq!(
        resumed.stats.messages_upserted, 0,
        "the resumed pass starts after codex instead of re-ingesting it"
    );
    assert_eq!(project_rotation_frontier(&runtime).await, Some(2));
    assert_eq!(runtime.database.session_message_count().await.unwrap(), 2);

    // Drive the remaining rotation slots; the claude slot lands exactly once.
    let mut messages = runtime.database.session_message_count().await.unwrap();
    for _ in 0..12 {
        if messages >= 4 {
            break;
        }
        let outcome = run_bounded_project_pass(
            &runtime,
            &project,
            &home,
            &project_id,
            None,
            ROTATION_TEST_BOUNDS,
        )
        .await;
        assert!(outcome.stats.messages_upserted <= 2);
        messages = runtime.database.session_message_count().await.unwrap();
    }
    assert_eq!(
        messages, 4,
        "the claude slot must be reached by the bounded rotation"
    );

    // A full sweep replay after the rotation converged is a durable no-op.
    let replay = run_bounded_project_pass(
        &runtime,
        &project,
        &home,
        &project_id,
        None,
        FULL_SWEEP_TEST_BOUNDS,
    )
    .await;
    assert_eq!(replay.stats.messages_upserted, 0);
    assert_eq!(runtime.database.session_message_count().await.unwrap(), 4);
}

/// Hook-driven single-provider calls run directly: they never read or write
/// the sweep's rotation frontier.
#[tokio::test]
async fn single_provider_project_calls_bypass_rotation_state() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let project = temp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let project_id = scheduler_test_project_id();
    let runtime = project_test_runtime(&project, project_id.clone()).await;

    let outcome = run_bounded_project_pass(
        &runtime,
        &project,
        &home,
        &project_id,
        Some(SessionProvider::Vibe),
        ROTATION_TEST_BOUNDS,
    )
    .await;

    assert!(!outcome.scheduling_state_written);
    assert_eq!(
        project_rotation_frontier(&runtime).await,
        None,
        "single-provider calls leave no rotation state behind"
    );
}

// macOS filesystems reject invalid UTF-8 path components with EILSEQ.
#[cfg(all(unix, not(target_os = "macos")))]
#[tokio::test]
async fn registered_project_roots_preserve_non_unicode_current_root() {
    use std::os::unix::ffi::OsStringExt;

    let temp = tempfile::tempdir().unwrap();
    let root = temp
        .path()
        .join(std::ffi::OsString::from_vec(b"repo-\xff".to_vec()));
    std::fs::create_dir_all(&root).unwrap();
    let root = std::fs::canonicalize(root).unwrap();
    let runtime = profile_test_runtime().await;
    runtime
        .database
        .upsert_code_project("project-native", &root, None, None, None)
        .await
        .unwrap();
    let authority = runtime.authority();
    let roots = registered_project_roots_from(&authority).await.unwrap();

    assert!(roots.contains(&root));
}
