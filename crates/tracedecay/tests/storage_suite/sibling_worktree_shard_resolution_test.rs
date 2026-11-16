use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;

use tracedecay_global_db::StoreInstanceUpsert;
use tracedecay_project::test_support::host_admission::HostAdmissionTestRuntimeV1;
use tracedecay_runtime_core::path_safety::canonical_root_identity;
use tracedecay_runtime_core::storage::{
    profile_sharded_data_root, write_repository_identity_marker,
};
use tracedecay_runtime_core::worktree::git_common_dir;

use crate::common::fixture::{GitFixture, git_run};
use crate::common::{
    DaemonProcess, IsolatedHome, initialize_tracedecay_cli_project, spawn_tracedecay_daemon_logged,
    stop_managed_daemon, tracedecay_command_with_home,
};

struct Repository {
    main: PathBuf,
    wt1: PathBuf,
    wt2: PathBuf,
    detached: PathBuf,
}

fn repository_with_three_worktrees(scratch: &Path) -> Repository {
    let root = canonical_root_identity(scratch);
    let main = GitFixture::primary(root.join("main"));
    let wt1 = main.linked_worktree(&root.join("wt1"), "one");
    let wt2 = main.linked_worktree(&root.join("wt2"), "two");
    let detached = root.join("detached");
    git_run(
        main.root(),
        &["worktree", "add", "--detach", detached.to_str().unwrap()],
    );
    Repository {
        main: main.root().to_path_buf(),
        wt1,
        wt2,
        detached,
    }
}

fn shared_common_dir(repository: &Repository) -> PathBuf {
    git_common_dir(&repository.detached).expect("detached is a linked worktree")
}

fn shared_common_dir_text(repository: &Repository) -> String {
    canonical_root_identity(&shared_common_dir(repository))
        .to_str()
        .expect("fixture paths are UTF-8")
        .to_owned()
}

async fn create_profile_registry(profile_root: &Path) {
    let registry = HostAdmissionTestRuntimeV1::profile(profile_root)
        .await
        .unwrap_or_else(|error| panic!("open profile registry: {error}"));
    registry.checkpoint_profile_database_for_test().await;
}

fn store_instance(project_id: &str) -> StoreInstanceUpsert {
    StoreInstanceUpsert {
        store_id: format!("store:{project_id}:profile_sharded"),
        project_id: project_id.to_string(),
        store_kind: "code_project".to_string(),
        storage_mode: "profile_sharded".to_string(),
        store_relpath: format!("projects/{project_id}"),
        manifest_relpath: None,
        last_verified_at: None,
        last_write_at: None,
    }
}

async fn register_primary_authority(
    profile_root: &Path,
    project_id: &str,
    repository: &Repository,
    common_dir: &Path,
) {
    let registry = HostAdmissionTestRuntimeV1::profile(profile_root)
        .await
        .unwrap_or_else(|error| panic!("open profile registry: {error}"));
    let recorded = registry
        .upsert_code_project(
            project_id,
            &repository.main,
            Some(common_dir),
            None,
            Some("main"),
        )
        .await
        .unwrap_or_else(|error| panic!("register primary authority {project_id}: {error}"));
    assert_eq!(recorded.project_id, project_id);
    registry
        .upsert_store_instance(store_instance(project_id))
        .await
        .unwrap_or_else(|error| panic!("register primary store {project_id}: {error}"));
    registry.checkpoint_profile_database_for_test().await;
}

async fn insert_sibling_shard_rows(
    profile_root: &Path,
    project_id: &str,
    worktree: &Path,
    common_dir: &str,
    branch: &str,
) {
    let root = canonical_root_identity(worktree);
    let root_text = root.to_str().expect("fixture paths are UTF-8");
    let connection = rusqlite::Connection::open(profile_root.join("global.db"))
        .unwrap_or_else(|error| panic!("open registry for shard insert: {error}"));
    connection
        .execute(
            "INSERT INTO code_projects
                (project_id, canonical_root, display_root, primary_root_platform,
                 primary_root_bytes, primary_root_last_seen_at, git_common_dir,
                 git_remote_url, default_branch, created_at, last_seen_at)
             VALUES (?1, ?2, ?2, 'unix-bytes', ?3, 1, ?4, NULL, ?5, 1, 1)",
            rusqlite::params![
                project_id,
                root_text,
                root_text.as_bytes(),
                common_dir,
                branch
            ],
        )
        .unwrap_or_else(|error| panic!("insert code project {project_id}: {error}"));
    connection
        .execute(
            "INSERT INTO project_aliases (alias_path, project_id, last_seen_at)
             VALUES (?1, ?2, 1)",
            rusqlite::params![root_text, project_id],
        )
        .unwrap_or_else(|error| panic!("insert alias for {project_id}: {error}"));
    drop(connection);

    let registry = HostAdmissionTestRuntimeV1::profile(profile_root)
        .await
        .unwrap_or_else(|error| panic!("open profile registry: {error}"));
    registry
        .upsert_store_instance(store_instance(project_id))
        .await
        .unwrap_or_else(|error| panic!("insert store for {project_id}: {error}"));
    registry.checkpoint_profile_database_for_test().await;
}

fn registry_read(profile_root: &Path) -> rusqlite::Connection {
    rusqlite::Connection::open_with_flags(
        profile_root.join("global.db"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap_or_else(|error| panic!("open registry read-only: {error}"))
}

fn registered_project_ids(profile_root: &Path) -> BTreeSet<String> {
    let connection = registry_read(profile_root);
    let mut statement = connection
        .prepare("SELECT project_id FROM code_projects")
        .unwrap_or_else(|error| panic!("prepare project id query: {error}"));
    statement
        .query_map([], |row| row.get(0))
        .unwrap_or_else(|error| panic!("query project ids: {error}"))
        .collect::<rusqlite::Result<_>>()
        .unwrap_or_else(|error| panic!("read project ids: {error}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CodeProjectRow {
    project_id: String,
    canonical_root: String,
    display_root: String,
    primary_root_platform: Option<String>,
    primary_root_bytes: Option<Vec<u8>>,
    primary_root_last_seen_at: Option<i64>,
    git_common_dir: Option<String>,
    git_remote_url: Option<String>,
    default_branch: Option<String>,
    created_at: i64,
    last_seen_at: i64,
}

impl CodeProjectRow {
    fn without_last_seen(&self) -> Self {
        Self {
            primary_root_last_seen_at: None,
            last_seen_at: 0,
            ..self.clone()
        }
    }
}

fn code_project_rows(profile_root: &Path) -> BTreeMap<String, CodeProjectRow> {
    let connection = registry_read(profile_root);
    let mut statement = connection
        .prepare(
            "SELECT project_id, canonical_root, display_root, primary_root_platform,
                    primary_root_bytes, primary_root_last_seen_at, git_common_dir,
                    git_remote_url, default_branch, created_at, last_seen_at
             FROM code_projects
             ORDER BY project_id",
        )
        .unwrap_or_else(|error| panic!("prepare code project query: {error}"));
    statement
        .query_map([], |row| {
            let project_id = row.get::<_, String>(0)?;
            Ok((
                project_id,
                CodeProjectRow {
                    project_id: row.get(0)?,
                    canonical_root: row.get(1)?,
                    display_root: row.get(2)?,
                    primary_root_platform: row.get(3)?,
                    primary_root_bytes: row.get(4)?,
                    primary_root_last_seen_at: row.get(5)?,
                    git_common_dir: row.get(6)?,
                    git_remote_url: row.get(7)?,
                    default_branch: row.get(8)?,
                    created_at: row.get(9)?,
                    last_seen_at: row.get(10)?,
                },
            ))
        })
        .unwrap_or_else(|error| panic!("query code projects: {error}"))
        .collect::<rusqlite::Result<_>>()
        .unwrap_or_else(|error| panic!("read code projects: {error}"))
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct AliasRow {
    alias_path: String,
    project_id: String,
    last_seen_at: i64,
}

fn alias_rows(profile_root: &Path) -> BTreeSet<AliasRow> {
    let connection = registry_read(profile_root);
    let mut statement = connection
        .prepare(
            "SELECT alias_path, project_id, last_seen_at
             FROM project_aliases
             ORDER BY alias_path",
        )
        .unwrap_or_else(|error| panic!("prepare alias query: {error}"));
    statement
        .query_map([], |row| {
            Ok(AliasRow {
                alias_path: row.get(0)?,
                project_id: row.get(1)?,
                last_seen_at: row.get(2)?,
            })
        })
        .unwrap_or_else(|error| panic!("query aliases: {error}"))
        .collect::<rusqlite::Result<_>>()
        .unwrap_or_else(|error| panic!("read aliases: {error}"))
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct StoreRow {
    store_id: String,
    project_id: String,
    store_kind: String,
    storage_mode: String,
    store_relpath: String,
    manifest_relpath: Option<String>,
    created_at: i64,
    last_verified_at: Option<i64>,
    last_write_at: Option<i64>,
}

fn store_rows(profile_root: &Path) -> BTreeSet<StoreRow> {
    let connection = registry_read(profile_root);
    let mut statement = connection
        .prepare(
            "SELECT store_id, project_id, store_kind, storage_mode, store_relpath,
                    manifest_relpath, created_at, last_verified_at, last_write_at
             FROM store_instances
             ORDER BY store_id",
        )
        .unwrap_or_else(|error| panic!("prepare store query: {error}"));
    statement
        .query_map([], |row| {
            Ok(StoreRow {
                store_id: row.get(0)?,
                project_id: row.get(1)?,
                store_kind: row.get(2)?,
                storage_mode: row.get(3)?,
                store_relpath: row.get(4)?,
                manifest_relpath: row.get(5)?,
                created_at: row.get(6)?,
                last_verified_at: row.get(7)?,
                last_write_at: row.get(8)?,
            })
        })
        .unwrap_or_else(|error| panic!("query stores: {error}"))
        .collect::<rusqlite::Result<_>>()
        .unwrap_or_else(|error| panic!("read stores: {error}"))
}

#[tokio::test]
async fn sibling_worktree_shards_yield_to_the_primary_authority() {
    let (environment, _) = IsolatedHome::new();
    let profile_root = environment.profile_root().to_path_buf();
    let repository = repository_with_three_worktrees(&environment.scratch().join("repo"));
    let common_dir = shared_common_dir(&repository);
    let common_dir_text = shared_common_dir_text(&repository);

    create_profile_registry(&profile_root).await;
    register_primary_authority(&profile_root, "proj_a", &repository, &common_dir).await;
    insert_sibling_shard_rows(
        &profile_root,
        "proj_b",
        &repository.wt1,
        &common_dir_text,
        "one",
    )
    .await;
    insert_sibling_shard_rows(
        &profile_root,
        "proj_c",
        &repository.wt2,
        &common_dir_text,
        "two",
    )
    .await;

    let projects_before = code_project_rows(&profile_root);
    let aliases_before = alias_rows(&profile_root);
    let stores_before = store_rows(&profile_root);

    let registry = HostAdmissionTestRuntimeV1::profile(&profile_root)
        .await
        .unwrap();
    let claimed = registry
        .upsert_code_project(
            "proj_a",
            &repository.main,
            Some(&common_dir),
            None,
            Some("main"),
        )
        .await
        .expect("sibling shards must not claim the primary checkout");
    registry.checkpoint_profile_database_for_test().await;
    drop(registry);

    assert_eq!(claimed.project_id, "proj_a");
    assert_eq!(
        registered_project_ids(&profile_root),
        BTreeSet::from([
            "proj_a".to_owned(),
            "proj_b".to_owned(),
            "proj_c".to_owned()
        ]),
        "no project row may be added or removed"
    );
    let projects_after = code_project_rows(&profile_root);
    for project_id in ["proj_a", "proj_b", "proj_c"] {
        let before = &projects_before[project_id];
        let after = &projects_after[project_id];
        assert_eq!(
            after.without_last_seen(),
            before.without_last_seen(),
            "{project_id} identity columns changed"
        );
        if project_id != "proj_a" {
            assert_eq!(after, before, "sibling project row {project_id} changed");
        }
    }
    let aliases_after = alias_rows(&profile_root);
    for before in &aliases_before {
        let after = aliases_after
            .iter()
            .find(|row| row.alias_path == before.alias_path)
            .unwrap_or_else(|| panic!("alias disappeared: {before:?}\nafter: {aliases_after:?}"));
        assert_eq!(
            after.project_id, before.project_id,
            "existing alias was retargeted: before {before:?} after {after:?}"
        );
    }
    let stores_after = store_rows(&profile_root);
    for before in &stores_before {
        let after = stores_after
            .iter()
            .find(|row| row.store_id == before.store_id)
            .unwrap_or_else(|| panic!("store disappeared: {before:?}\nafter: {stores_after:?}"));
        assert_eq!(after.store_id, before.store_id);
        assert_eq!(after.project_id, before.project_id);
        assert_eq!(after.store_relpath, before.store_relpath);
        if before.project_id != "proj_a" {
            assert_eq!(after, before, "sibling store changed");
        }
    }
}

#[tokio::test]
async fn sole_worktree_registered_authority_still_claims_a_new_worktree() {
    let (environment, _) = IsolatedHome::new();
    let profile_root = environment.profile_root().to_path_buf();
    let repository = repository_with_three_worktrees(&environment.scratch().join("repo"));
    let common_dir = shared_common_dir(&repository);

    create_profile_registry(&profile_root).await;
    let common_dir_text = shared_common_dir_text(&repository);
    insert_sibling_shard_rows(
        &profile_root,
        "proj_b",
        &repository.wt1,
        &common_dir_text,
        "one",
    )
    .await;

    let registry = HostAdmissionTestRuntimeV1::profile(&profile_root)
        .await
        .unwrap();
    let claimed = registry
        .upsert_code_project(
            "proj_new",
            &repository.detached,
            Some(&common_dir),
            None,
            None,
        )
        .await
        .expect("the sole authority claims the new worktree");
    registry.checkpoint_profile_database_for_test().await;
    drop(registry);

    assert_eq!(claimed.project_id, "proj_b");
    assert_eq!(
        registered_project_ids(&profile_root),
        BTreeSet::from(["proj_b".to_owned()]),
        "no new project row may appear"
    );
}

#[tokio::test]
async fn two_sibling_worktree_authorities_still_refuse_a_new_checkout() {
    let (environment, _) = IsolatedHome::new();
    let profile_root = environment.profile_root().to_path_buf();
    let repository = repository_with_three_worktrees(&environment.scratch().join("repo"));
    let common_dir = shared_common_dir(&repository);
    let common_dir_text = shared_common_dir_text(&repository);

    create_profile_registry(&profile_root).await;
    insert_sibling_shard_rows(
        &profile_root,
        "proj_b",
        &repository.wt1,
        &common_dir_text,
        "one",
    )
    .await;
    insert_sibling_shard_rows(
        &profile_root,
        "proj_c",
        &repository.wt2,
        &common_dir_text,
        "two",
    )
    .await;
    let aliases_before = alias_rows(&profile_root);

    let registry = HostAdmissionTestRuntimeV1::profile(&profile_root)
        .await
        .unwrap();
    let error = registry
        .upsert_code_project("proj_new", &repository.main, Some(&common_dir), None, None)
        .await
        .expect_err("two sibling authorities must not silently pick a winner");
    registry.checkpoint_profile_database_for_test().await;
    drop(registry);

    let (authority, reason) = error
        .reset_required_context()
        .unwrap_or_else(|| panic!("a genuine conflict is a reset refusal, got {error:?}"));
    assert_eq!(authority, tracedecay_global_db::PROJECT_REGISTRY_AUTHORITY);
    let claimed_root = canonical_root_identity(&repository.main);
    let expected = format!(
        "conflicting project authorities [proj_b, proj_c] already claim '{}'",
        claimed_root.display()
    );
    assert!(
        reason.starts_with(&expected),
        "the refusal must name every authority and the claimed root: {reason}"
    );
    assert_eq!(
        registered_project_ids(&profile_root),
        BTreeSet::from(["proj_b".to_owned(), "proj_c".to_owned()]),
        "a refused open must not register a project row"
    );
    assert_eq!(
        alias_rows(&profile_root),
        aliases_before,
        "a refused open must not publish an alias"
    );
}

#[tokio::test]
async fn sibling_named_by_the_common_dir_alias_still_conflicts_with_the_primary() {
    let (environment, _) = IsolatedHome::new();
    let profile_root = environment.profile_root().to_path_buf();
    let repository = repository_with_three_worktrees(&environment.scratch().join("repo"));
    let common_dir = shared_common_dir(&repository);
    let common_dir_text = shared_common_dir_text(&repository);

    create_profile_registry(&profile_root).await;
    register_primary_authority(&profile_root, "proj_a", &repository, &common_dir).await;
    insert_sibling_shard_rows(
        &profile_root,
        "proj_b",
        &repository.wt1,
        &common_dir_text,
        "one",
    )
    .await;
    let connection = rusqlite::Connection::open(profile_root.join("global.db"))
        .unwrap_or_else(|error| panic!("open registry for alias update: {error}"));
    let repointed = connection
        .execute(
            "UPDATE project_aliases SET project_id = ?2 WHERE alias_path = ?1",
            rusqlite::params![format!("git-common-dir:{common_dir_text}"), "proj_b"],
        )
        .unwrap_or_else(|error| panic!("repoint common-dir alias: {error}"));
    assert_eq!(repointed, 1, "the primary registered the common-dir alias");
    drop(connection);
    let aliases_before = alias_rows(&profile_root);

    let registry = HostAdmissionTestRuntimeV1::profile(&profile_root)
        .await
        .unwrap();
    let error = registry
        .upsert_code_project(
            "proj_a",
            &repository.main,
            Some(&common_dir),
            None,
            Some("main"),
        )
        .await
        .expect_err("a sibling named by the common-dir alias is an independent authority");
    registry.checkpoint_profile_database_for_test().await;
    drop(registry);

    let (authority, reason) = error
        .reset_required_context()
        .unwrap_or_else(|| panic!("a genuine conflict is a reset refusal, got {error:?}"));
    assert_eq!(authority, tracedecay_global_db::PROJECT_REGISTRY_AUTHORITY);
    let claimed_root = canonical_root_identity(&repository.main);
    let expected = format!(
        "conflicting project authorities [proj_a, proj_b] already claim '{}'",
        claimed_root.display()
    );
    assert!(
        reason.starts_with(&expected),
        "the refusal must name every authority and the claimed root: {reason}"
    );
    assert_eq!(
        registered_project_ids(&profile_root),
        BTreeSet::from(["proj_a".to_owned(), "proj_b".to_owned()]),
        "a refused open must not register a project row"
    );
    assert_eq!(
        alias_rows(&profile_root),
        aliases_before,
        "a refused open must not publish an alias"
    );
}

fn run_tracedecay(home: &Path, cwd: &Path, args: &[&str]) -> Output {
    tracedecay_command_with_home(home)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
        .unwrap_or_else(|error| panic!("run tracedecay {args:?}: {error}"))
}

fn registered_context_project_id(home: &Path, checkout: &Path) -> String {
    let checkout_arg = checkout.to_str().expect("fixture paths are UTF-8");
    let context = run_tracedecay(
        home,
        checkout,
        &["projects", "context", checkout_arg, "--json"],
    );
    assert!(
        context.status.success(),
        "projects context failed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&context.stdout),
        String::from_utf8_lossy(&context.stderr)
    );
    let context: serde_json::Value =
        serde_json::from_slice(&context.stdout).expect("projects context prints JSON");
    context["project"]["project_id"]
        .as_str()
        .unwrap_or_else(|| panic!("projects context names a project: {context}"))
        .to_owned()
}

fn stop_daemon(daemon: &mut DaemonProcess) {
    let signal = unsafe { libc::kill(daemon.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(signal, 0, "send SIGTERM to daemon");
    let exit = daemon
        .wait_for_exit(Duration::from_secs(60))
        .expect("wait for daemon shutdown")
        .expect("daemon must exit after SIGTERM");
    assert!(exit.success(), "daemon did not stop cleanly: {exit}");
}

#[tokio::test]
async fn new_worktree_under_a_foreign_marker_serves_the_registered_project() {
    let (environment, _) = IsolatedHome::new();
    let home = environment.home();
    let profile_root = environment.profile_root().to_path_buf();
    let repository = repository_with_three_worktrees(&environment.scratch().join("repo"));

    initialize_tracedecay_cli_project(home, &repository.main);
    let primary = registered_context_project_id(home, &repository.main);
    stop_managed_daemon(home);

    let common_dir_text = shared_common_dir_text(&repository);
    insert_sibling_shard_rows(
        &profile_root,
        "proj_b",
        &repository.wt1,
        &common_dir_text,
        "one",
    )
    .await;
    insert_sibling_shard_rows(
        &profile_root,
        "proj_c",
        &repository.wt2,
        &common_dir_text,
        "two",
    )
    .await;
    write_repository_identity_marker(&repository.main, "proj_other")
        .expect("write another profile's repository identity marker");

    let daemon_log = environment.scratch().join("detached-daemon.log");
    let mut daemon = spawn_tracedecay_daemon_logged(home, &daemon_log, |_| {});
    let init = run_tracedecay(home, &repository.detached, &["init"]);
    let read_log = || {
        std::fs::read_to_string(&daemon_log)
            .unwrap_or_else(|error| panic!("read {}: {error}", daemon_log.display()))
    };
    assert!(
        init.status.success(),
        "init from a new worktree failed\nstdout:\n{}\nstderr:\n{}\ndaemon log:\n{}",
        String::from_utf8_lossy(&init.stdout),
        String::from_utf8_lossy(&init.stderr),
        read_log()
    );
    assert_eq!(
        registered_context_project_id(home, &repository.detached),
        primary,
        "the new worktree serves the registered primary project"
    );
    stop_daemon(&mut daemon);

    let log = read_log();
    assert!(
        !log.contains("event=project_server_warmup outcome=error"),
        "the open must warm a registered graph and hook source: {log}"
    );
    assert_eq!(
        registered_project_ids(&profile_root),
        BTreeSet::from([primary, "proj_b".to_owned(), "proj_c".to_owned()]),
        "the open registers no project for the foreign marker"
    );
    assert!(
        !profile_sharded_data_root(&profile_root, "proj_other").exists(),
        "the open must not materialize a shard for the foreign marker"
    );
}
