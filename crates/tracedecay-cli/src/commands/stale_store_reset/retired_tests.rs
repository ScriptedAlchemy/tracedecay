use std::path::Path;

use rusqlite::Connection;
use tracedecay_domain::errors::{
    RETIRED_TOPOLOGY_AUTHORITY, ResettableStoreV1, StoreResetRequiredV1, TraceDecayError,
};
use tracedecay_global_db::tests::retired_topology_configuration_fixture;
use tracedecay_runtime_core::lifecycle_lease::acquire_exclusive_for_profile;
use tracedecay_runtime_core::storage::profile_sharded_data_root;

use super::tests::retired_orchestration_store;
use super::{OPERATION, reset_stores, resettable_targets};

const PROJECT: &str = "proj_f383180bc1195137";
const PROFILE_ROWS: &str = include_str!("fixtures/beta134-profile.sql");
const PROJECT_ROWS: &str = include_str!("fixtures/beta134-project.sql");

fn topology(store: ResettableStoreV1) -> StoreResetRequiredV1 {
    StoreResetRequiredV1 {
        store: store.label(),
        authority: RETIRED_TOPOLOGY_AUTHORITY.to_owned(),
        ..retired_orchestration_store()
    }
}

fn reset(root: &Path, stores: &[StoreResetRequiredV1]) -> Result<(), TraceDecayError> {
    let targets = resettable_targets(stores)?;
    let lease = acquire_exclusive_for_profile(root, OPERATION)?;
    reset_stores(root, &targets, stores, &lease)
}

fn seed_database(path: &Path, rows: &str) {
    let db = Connection::open(path).unwrap();
    let definitions = retired_topology_configuration_fixture()
        .lines()
        .filter(|line| {
            !line.starts_with("INSERT INTO ")
                || line.starts_with("INSERT INTO configuration_format")
        })
        .collect::<Vec<_>>()
        .join("\n");
    db.execute_batch(&definitions).unwrap();
    db.execute_batch(rows).unwrap();
    db.execute_batch(
        "CREATE TABLE sessions (transcript TEXT);
         INSERT INTO sessions VALUES ('preserved transcript');",
    )
    .unwrap();
}

fn assert_reset(path: &Path) {
    let db = Connection::open(path).unwrap();
    let (history, revisions, final_policy, retired_policy): (String, i64, bool, bool) = db
        .query_row(
            "SELECT transcript, (SELECT count(*) FROM configuration_revisions),
           EXISTS(SELECT 1 FROM sqlite_schema WHERE name = 'configuration_git_review_policies'),
           EXISTS(SELECT 1 FROM sqlite_schema WHERE name = 'configuration_topology_policies')
         FROM sessions",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        (history.as_str(), revisions, final_policy, retired_policy),
        ("preserved transcript", 0, true, false)
    );
}

#[test]
fn prior_work_wipe_allows_generated_defaults_after_multiple_daemon_starts() {
    let root = tempfile::tempdir().unwrap();
    let profile = root.path().join("user-sessions.db");
    let directory = profile_sharded_data_root(root.path(), PROJECT);
    std::fs::create_dir_all(&directory).unwrap();
    let project = directory.join("sessions.db");
    seed_database(&profile, PROFILE_ROWS);
    seed_database(&project, PROJECT_ROWS);
    let stores = [
        topology(ResettableStoreV1::ProfileSessions),
        topology(ResettableStoreV1::ProjectSessions {
            project_id: PROJECT.to_owned(),
        }),
    ];

    reset(root.path(), &stores).unwrap();
    assert_reset(&profile);
    assert_reset(&project);
}

#[test]
fn failed_activation_blocks_removal_of_the_configuration_history() {
    let root = tempfile::tempdir().unwrap();
    let directory = profile_sharded_data_root(root.path(), PROJECT);
    std::fs::create_dir_all(&directory).unwrap();
    let project = directory.join("sessions.db");
    seed_database(&project, PROJECT_ROWS);
    let db = Connection::open(&project).unwrap();
    db.execute_batch(
        "INSERT INTO configuration_component_activation_events VALUES
        (4, 'configuration.runtime-cache', 'configuration.initial.canonical.v1', NULL, NULL,
         1, 'activation.failed', 123);",
    )
    .unwrap();
    drop(db);
    let stores = [topology(ResettableStoreV1::ProjectSessions {
        project_id: PROJECT.to_owned(),
    })];
    let error = reset(root.path(), &stores).unwrap_err();
    assert!(error.to_string().contains("cannot be verified"), "{error}");
    let db = Connection::open(project).unwrap();
    let count: i64 = db
        .query_row(
            "SELECT count(*) FROM configuration_component_activation_events",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 4);
}

#[test]
fn configuration_refusal_never_schedules_a_whole_store_wipe() {
    let stores = [StoreResetRequiredV1 {
        authority: "configuration".to_owned(),
        ..retired_orchestration_store()
    }];
    let error = resettable_targets(&stores).unwrap_err();
    assert!(error.to_string().contains("Nothing was wiped"), "{error}");
}

#[test]
fn customized_configuration_blocks_the_reset_of_every_retired_store() {
    let root = tempfile::tempdir().unwrap();
    let authority = root.path().join("global.db");
    let db = Connection::open(&authority).unwrap();
    db.execute_batch(
        "CREATE TABLE work_attempts_v1 (id INTEGER PRIMARY KEY);
         INSERT INTO work_attempts_v1 VALUES (7);",
    )
    .unwrap();
    drop(db);
    let database = root.path().join("user-sessions.db");
    seed_database(&database, PROFILE_ROWS);
    let db = Connection::open(&database).unwrap();
    db.execute_batch(
        "INSERT INTO configuration_revisions VALUES
         ('configuration.user-change', 'configuration.profile.initial.v1', 'snapshot.changed',
          'behavior.changed', 'provenance.changed', 'actor.operator', 'direct_mutation', 2);",
    )
    .unwrap();
    drop(db);
    let stores = [
        retired_orchestration_store(),
        topology(ResettableStoreV1::ProfileSessions),
    ];
    let error = reset(root.path(), &stores).unwrap_err();
    assert!(error.to_string().contains("cannot be verified"), "{error}");
    let db = Connection::open(database).unwrap();
    let count: i64 = db
        .query_row("SELECT count(*) FROM configuration_revisions", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(count, 2);
    let db = Connection::open(authority).unwrap();
    let attempt: i64 = db
        .query_row("SELECT id FROM work_attempts_v1", [], |row| row.get(0))
        .unwrap();
    assert_eq!(attempt, 7);
}

#[test]
fn a_retained_reference_rolls_back_staged_catalog_changes_across_stores() {
    let root = tempfile::tempdir().unwrap();
    let authority = root.path().join("global.db");
    let db = Connection::open(&authority).unwrap();
    db.execute_batch(
        "CREATE TABLE work_attempts_v1 (id INTEGER PRIMARY KEY);
                      INSERT INTO work_attempts_v1 VALUES (9);",
    )
    .unwrap();
    drop(db);
    let database = root.path().join("user-sessions.db");
    seed_database(&database, PROFILE_ROWS);
    let db = Connection::open(&database).unwrap();
    db.execute_batch(
        "CREATE TABLE retained(revision TEXT REFERENCES configuration_revisions(revision_id) ON DELETE CASCADE);
         INSERT INTO retained SELECT revision_id FROM configuration_revisions;",
    ).unwrap();
    drop(db);
    let stores = [
        retired_orchestration_store(),
        topology(ResettableStoreV1::ProfileSessions),
    ];
    let error = reset(root.path(), &stores).unwrap_err();
    assert!(
        error.to_string().contains("foreign key check failed"),
        "{error}"
    );
    let db = Connection::open(database).unwrap();
    let revision: String = db
        .query_row(
            "SELECT revision FROM retained JOIN configuration_revisions ON revision = revision_id",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(revision, "configuration.profile.initial.v1");
    let db = Connection::open(authority).unwrap();
    let attempt: i64 = db
        .query_row("SELECT id FROM work_attempts_v1", [], |row| row.get(0))
        .unwrap();
    assert_eq!(attempt, 9);
}
