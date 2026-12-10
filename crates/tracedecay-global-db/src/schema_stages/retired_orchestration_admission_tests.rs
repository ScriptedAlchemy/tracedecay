use std::fs;

use tempfile::TempDir;
use tracedecay_domain::ProjectId;
use tracedecay_domain::errors::TraceDecayError;
use tracedecay_runtime_core::db::TestDatabaseRuntimeScope;
use tracedecay_runtime_core::db::engine::TestConnection;

use crate::{
    RegisteredGlobalDbLeaseV1, RegisteredGlobalDbOwnerV1,
    schema_stages::RETIRED_ORCHESTRATION_TABLES,
    tests::harness::open_registered_test_database_fixture,
};
use tracedecay_store::ObservationProjectionStore;

const OLD_ORCHESTRATION_SHAPE: &str = r#"
CREATE TABLE work_attempts_v1 (
    attempt_payload TEXT NOT NULL
);
CREATE TABLE work_run_controls_v1 (
    control_payload TEXT NOT NULL
);
CREATE TABLE workflow_schema (
    singleton INTEGER PRIMARY KEY,
    schema_version INTEGER NOT NULL,
    definition_digest TEXT NOT NULL
);
INSERT INTO workflow_schema VALUES (1, 1, 'sha256:old-workflow');
CREATE TABLE workflow_run_journal (
    run_id TEXT PRIMARY KEY,
    journal_payload TEXT NOT NULL
);
CREATE TABLE handoff_open_grants_v1 (
    token_digest TEXT PRIMARY KEY,
    grant_payload TEXT NOT NULL
);
CREATE TABLE retired_orchestration_canary (
    value TEXT NOT NULL
);
INSERT INTO retired_orchestration_canary VALUES ('preserve-operator-data');
"#;

async fn open_project_sessions(
    path: &std::path::Path,
) -> (RegisteredGlobalDbLeaseV1, RegisteredGlobalDbOwnerV1) {
    open_registered_test_database_fixture(
        path,
        TestDatabaseRuntimeScope::ProjectSessions {
            project_id: ProjectId::new("project.retired-orchestration").expect("project id"),
        },
    )
    .await
    .expect("registered project sessions fixture opens through production admission")
}

async fn create_fresh_project_sessions(path: &std::path::Path) {
    crate::register_registered_schema_installer();
    fs::create_dir_all(path.parent().expect("database parent")).expect("create database parent");
    let (lease, owner) = open_project_sessions(path).await;
    assert!(owner.reset_required().is_none());
    drop((lease, owner));
}

fn reset_context(error: TraceDecayError) -> (String, String) {
    let TraceDecayError::ResetRequired { authority, reason } = error else {
        panic!("expected typed reset refusal, got {error:?}");
    };
    (authority, reason)
}

#[tokio::test]
async fn fresh_registered_store_has_no_retired_orchestration_tables() {
    let directory = TempDir::new().expect("temporary database directory");
    let path = directory.path().join("project/sessions.db");
    create_fresh_project_sessions(&path).await;

    let connection = TestConnection::open(&path);
    let mut rows = connection
        .query("SELECT name FROM sqlite_master WHERE type = 'table'", ())
        .await
        .expect("query tables");
    let mut tables = Vec::new();
    while let Some(row) = rows.next().await.expect("read table row") {
        tables.push(row.get::<String>(0).expect("table name"));
    }
    for retired in RETIRED_ORCHESTRATION_TABLES {
        assert!(
            !tables.iter().any(|name| name == retired),
            "the final schema must not install retired table `{retired}`"
        );
    }
}

#[tokio::test]
async fn old_orchestration_shape_is_typed_reset_and_preserved_without_drop_or_migration() {
    let directory = TempDir::new().expect("temporary database directory");
    let path = directory.path().join("project/sessions.db");
    create_fresh_project_sessions(&path).await;

    {
        let connection = rusqlite::Connection::open(&path).expect("open old-shape database");
        connection
            .execute_batch(OLD_ORCHESTRATION_SHAPE)
            .expect("create representative retired orchestration shape");
    }
    let before_bytes = fs::read(&path).expect("read old database bytes");

    let (lease, owner) = open_project_sessions(&path).await;
    let refusal = owner
        .reset_required()
        .expect("old orchestration shape must be held in typed reset state");
    let (authority, reason) = reset_context(refusal);
    assert_eq!(authority, "retired Work orchestration");
    assert!(reason.contains("work_attempts_v1"), "{reason}");
    assert!(reason.contains("workflow_schema"), "{reason}");
    assert!(reason.contains("handoff_open_grants_v1"), "{reason}");
    assert!(reason.contains("TraceDecay doctor"), "{reason}");
    assert!(reason.contains("explicit store reset guidance"), "{reason}");
    assert!(
        !reason.contains("--yes"),
        "automatic refusal must not prescribe a destructive --yes command: {reason}"
    );

    assert_eq!(
        fs::read(&path).expect("read refused database bytes"),
        before_bytes,
        "typed admission must not migrate, drop, or rewrite the old database"
    );

    let connection = rusqlite::Connection::open(&path).expect("reopen preserved database");
    let canary: String = connection
        .query_row(
            "SELECT value FROM retired_orchestration_canary",
            [],
            |row| row.get(0),
        )
        .expect("canary row must remain");
    assert_eq!(canary, "preserve-operator-data");
    let work_rows: i64 = connection
        .query_row("SELECT COUNT(*) FROM work_attempts_v1", [], |row| {
            row.get(0)
        })
        .expect("old Work table must remain");
    assert_eq!(work_rows, 0);

    let write_error = match lease.begin_write_transaction().await {
        Ok(_) => panic!("all registered writes must be refused for an incompatible old shape"),
        Err(error) => error,
    };
    let (write_authority, _) = reset_context(write_error);
    assert_eq!(write_authority, "retired Work orchestration");

    let writer_error = match lease.writer_connection() {
        Ok(_) => panic!("the direct writer connection must also be refused"),
        Err(error) => error,
    };
    let (writer_authority, _) = reset_context(writer_error);
    assert_eq!(writer_authority, "retired Work orchestration");

    let observation_store = lease.observation_store();
    let observation_id =
        tracedecay_domain::CanonicalObservationIdV1::new(format!("sha256:{}", "a".repeat(64)))
            .expect("valid observation id");
    let projection_error = observation_store
        .project_observation(&observation_id)
        .await
        .expect_err("observation projection must not bypass the retired-shape refusal");
    let detail = projection_error.durable_detail();
    assert!(
        detail.contains("retired Work orchestration"),
        "projection error must preserve the typed reset cause: {detail}"
    );
    assert!(detail.contains("work_attempts_v1"), "{detail}");
    drop((lease, owner));

    let connection = rusqlite::Connection::open(&path).expect("reopen after refused writes");
    let project_count: i64 = connection
        .query_row("SELECT COUNT(*) FROM projects", [], |row| row.get(0))
        .expect("canonical project table remains readable");
    assert_eq!(
        project_count, 0,
        "the refused write must not create canonical state"
    );
}

#[tokio::test]
async fn retained_historical_workflow_index_tables_are_not_treated_as_removed_orchestration() {
    let directory = TempDir::new().expect("temporary database directory");
    let path = directory.path().join("project/sessions.db");
    create_fresh_project_sessions(&path).await;
    {
        let connection = rusqlite::Connection::open(&path).expect("open historical index database");
        connection
            .execute_batch(
                "INSERT INTO workflow_runs (
                    run_id, parent_session_id, status, agent_count
                 ) VALUES ('run.history', 'session.history', 'completed', 1);
                INSERT INTO workflow_agents (
                    run_id, agent_label, agent_id, phase, status
                 ) VALUES ('run.history', 'agent.history', 'agent.history', 'completed', 'completed');",
            )
            .expect("insert retained historical workflow rows");
    }

    let (lease, owner) = open_project_sessions(&path).await;
    assert!(
        owner.reset_required().is_none(),
        "historical workflow_runs/workflow_agents remain admissible"
    );
    drop((lease, owner));

    let connection = rusqlite::Connection::open(&path).expect("reopen historical database");
    let runs: i64 = connection
        .query_row("SELECT COUNT(*) FROM workflow_runs", [], |row| row.get(0))
        .expect("historical runs remain");
    let agents: i64 = connection
        .query_row("SELECT COUNT(*) FROM workflow_agents", [], |row| row.get(0))
        .expect("historical agents remain");
    assert_eq!((runs, agents), (1, 1));
}

#[tokio::test]
async fn exact_retired_catalog_does_not_match_unrelated_work_named_tables() {
    let directory = TempDir::new().expect("temporary database directory");
    let path = directory.path().join("project/sessions.db");
    create_fresh_project_sessions(&path).await;
    {
        let connection = rusqlite::Connection::open(&path).expect("open unrelated table database");
        connection
            .execute_batch(
                "CREATE TABLE workspace_notes (id TEXT PRIMARY KEY);
                 CREATE TABLE workflow_history_archive (id TEXT PRIMARY KEY);
                 INSERT INTO workspace_notes VALUES ('keep');
                 INSERT INTO workflow_history_archive VALUES ('keep');",
            )
            .expect("create unrelated Work-prefixed tables");
    }

    let (lease, owner) = open_project_sessions(&path).await;
    assert!(
        owner.reset_required().is_none(),
        "unrelated Work-prefixed tables must not trigger retired-catalog refusal"
    );
    let transaction = lease
        .begin_write_transaction()
        .await
        .expect("canonical writes remain admitted");
    transaction
        .execute(
            "INSERT INTO projects (path, tokens_saved) VALUES (?1, 0)",
            ["project.unrelated"],
        )
        .await
        .expect("canonical write succeeds");
    transaction.commit().await.expect("commit canonical write");
    drop((lease, owner));

    let connection = rusqlite::Connection::open(&path).expect("reopen unrelated tables");
    let notes: i64 = connection
        .query_row("SELECT COUNT(*) FROM workspace_notes", [], |row| row.get(0))
        .expect("unrelated table remains");
    let archive: i64 = connection
        .query_row("SELECT COUNT(*) FROM workflow_history_archive", [], |row| {
            row.get(0)
        })
        .expect("unrelated workflow-prefixed table remains");
    let projects: i64 = connection
        .query_row("SELECT COUNT(*) FROM projects", [], |row| row.get(0))
        .expect("canonical project write persists");
    assert_eq!((notes, archive, projects), (1, 1, 1));
}
