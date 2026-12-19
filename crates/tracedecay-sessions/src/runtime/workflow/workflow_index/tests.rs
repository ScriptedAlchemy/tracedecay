use super::*;

fn test_conn() -> (
    tempfile::TempDir,
    tracedecay_runtime_core::db::engine::TestConnection,
) {
    let directory = tempfile::tempdir().unwrap();
    let connection = tracedecay_runtime_core::db::engine::TestConnection::open(
        &directory.path().join("sessions.db"),
    );
    (directory, connection)
}

struct FailingQueryExecutor;

impl QueryExecutor for FailingQueryExecutor {
    async fn query<P>(
        &self,
        _sql: &str,
        _params: P,
    ) -> tracedecay_runtime_core::db::engine::Result<tracedecay_runtime_core::db::engine::Rows>
    where
        P: tracedecay_runtime_core::db::engine::IntoParams,
    {
        Err(tracedecay_runtime_core::db::engine::Error::Runtime(
            "injected workflow read failure".to_string(),
        ))
    }
}

fn sample_run(run_id: &str, parent: &str) -> WorkflowRun {
    WorkflowRun {
        run_id: run_id.to_string(),
        parent_session_id: parent.to_string(),
        name: Some("triggering-evals".to_string()),
        description: Some("mine + run + score".to_string()),
        phase_json: Some(r#"[{"title":"Mine"},{"title":"Run"}]"#.to_string()),
        status: WorkflowStatus::Completed,
        started_ts: Some(1_700_000_000),
        ended_ts: Some(1_700_000_900),
        result_summary: Some("36 scenarios, 45 runs".to_string()),
        agent_count: 11,
    }
}

#[test]
fn status_from_disk_folds_known_and_unknown() {
    assert_eq!(
        WorkflowStatus::from_disk("completed"),
        WorkflowStatus::Completed
    );
    assert_eq!(WorkflowStatus::from_disk("done"), WorkflowStatus::Completed);
    assert_eq!(
        WorkflowStatus::from_disk("in_progress"),
        WorkflowStatus::Running
    );
    assert_eq!(WorkflowStatus::from_disk("blocked"), WorkflowStatus::Failed);
    assert_eq!(
        WorkflowStatus::from_disk("timed_out"),
        WorkflowStatus::Failed
    );
    assert_eq!(WorkflowStatus::from_disk("banana"), WorkflowStatus::Unknown);
}

#[tokio::test]
async fn queries_are_empty_before_schema_exists() {
    let (_directory, conn) = test_conn();
    // No tables yet: readers must fail-open to empty/None.
    assert!(!tables_present(&conn).await.unwrap());
    assert!(
        runs_for_session(&conn, "sess", 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(run_for_id(&conn, "wf_x").await.unwrap().is_none());
    assert!(agents_for_run(&conn, "wf_x", 10).await.unwrap().is_empty());
}

#[tokio::test]
async fn schema_read_failures_are_not_reported_as_empty_or_absent() {
    let conn = FailingQueryExecutor;

    let injected =
        WorkflowIndexError::Db("SQLite runtime failed: injected workflow read failure".to_owned());
    assert_eq!(
        runs_for_session(&conn, "sess", 10).await,
        Err(injected.clone())
    );
    assert_eq!(run_for_id(&conn, "wf_x").await, Err(injected.clone()));
    assert_eq!(
        agents_for_run(&conn, "wf_x", 10).await,
        Err(injected.clone())
    );
    let scope = vec![("claude".to_owned(), "sess".to_owned())];
    assert_eq!(
        runs_for_git_scope(&conn, Some(&scope), 10).await,
        Err(injected.clone())
    );
    assert_eq!(
        read_ingest_watermark(&conn, INGEST_WATERMARK_KEY).await,
        Err(injected)
    );
}

#[tokio::test]
async fn ingest_watermark_separates_an_absent_key_from_a_failed_read() {
    let (_directory, conn) = test_conn();
    assert!(matches!(
        read_ingest_watermark(&conn, INGEST_WATERMARK_KEY).await,
        Err(WorkflowIndexError::Db(_))
    ));

    ensure_workflow_index_schema(&conn).await.unwrap();
    assert_eq!(
        read_ingest_watermark(&conn, INGEST_WATERMARK_KEY).await,
        Ok(0),
        "an absent key permits the initial import"
    );

    conn.execute(
        "INSERT INTO workflow_index_meta(key, value) VALUES (?1, ?2)",
        params![INGEST_WATERMARK_KEY, 1_783_142_254_i64],
    )
    .await
    .unwrap();
    assert_eq!(
        read_ingest_watermark(&conn, INGEST_WATERMARK_KEY).await,
        Ok(1_783_142_254)
    );
}

#[tokio::test]
async fn upsert_is_idempotent_and_updates_mutable_columns() {
    let (_directory, conn) = test_conn();
    ensure_workflow_index_schema(&conn).await.unwrap();
    assert!(tables_present(&conn).await.unwrap());

    let mut run = sample_run("wf_alpha", "sess-1");
    run.status = WorkflowStatus::Running;
    run.result_summary = None;
    upsert_run(&conn, &run).await.unwrap();

    // Re-ingest the same run once it finished: overwrite, don't duplicate.
    let finished = sample_run("wf_alpha", "sess-1");
    upsert_run(&conn, &finished).await.unwrap();

    let all = runs_for_session(&conn, "sess-1", 10).await.unwrap();
    assert_eq!(all.len(), 1);
    assert_eq!(all[0], finished);
    assert_eq!(all[0].status, WorkflowStatus::Completed);
    assert_eq!(
        all[0].result_summary.as_deref(),
        Some("36 scenarios, 45 runs")
    );

    assert_eq!(run_for_id(&conn, "wf_alpha").await.unwrap(), Some(finished));
    assert!(run_for_id(&conn, "wf_missing").await.unwrap().is_none());
}

#[tokio::test]
async fn empty_run_id_is_rejected() {
    let (_directory, conn) = test_conn();
    ensure_workflow_index_schema(&conn).await.unwrap();
    let mut run = sample_run("   ", "sess");
    run.run_id = "   ".to_string();
    let err = upsert_run(&conn, &run).await.unwrap_err();
    assert!(matches!(err, WorkflowIndexError::InvalidArgument(_)));
}

#[tokio::test]
async fn agents_upsert_and_order_within_run() {
    let (_directory, conn) = test_conn();
    ensure_workflow_index_schema(&conn).await.unwrap();
    upsert_run(&conn, &sample_run("wf_a", "sess"))
        .await
        .unwrap();

    let second = WorkflowAgent {
        run_id: "wf_a".to_string(),
        agent_label: "run:batch2".to_string(),
        agent_id: "a222".to_string(),
        phase: Some("Run".to_string()),
        transcript_path: Some("/tmp/agent-a222.jsonl".to_string()),
        agent_session_id: None,
        status: WorkflowStatus::Completed,
        model: Some("claude-fable-5".to_string()),
        tokens: 4200,
        started_ts: Some(2_000),
        ended_ts: Some(2_500),
    };
    let first = WorkflowAgent {
        agent_label: "mine:claude".to_string(),
        agent_id: "a111".to_string(),
        phase: Some("Mine".to_string()),
        started_ts: Some(1_000),
        ..second.clone()
    };
    upsert_agent(&conn, &second).await.unwrap();
    upsert_agent(&conn, &first).await.unwrap();
    // Idempotent re-ingest of the first agent.
    upsert_agent(&conn, &first).await.unwrap();

    let agents = agents_for_run(&conn, "wf_a", 10).await.unwrap();
    let labels: Vec<&str> = agents.iter().map(|a| a.agent_label.as_str()).collect();
    assert_eq!(labels, vec!["mine:claude", "run:batch2"]);
    assert_eq!(agents[0].tokens, 4200);
    assert_eq!(agents[1].model.as_deref(), Some("claude-fable-5"));
}

#[tokio::test]
async fn runs_for_git_scope_filters_by_resolved_parent_sessions() {
    let (_directory, conn) = test_conn();
    ensure_workflow_index_schema(&conn).await.unwrap();

    // A run owned by sess-branch, another owned by sess-other.
    upsert_run(&conn, &sample_run("wf_on_branch", "sess-branch"))
        .await
        .unwrap();
    upsert_run(&conn, &sample_run("wf_elsewhere", "sess-other"))
        .await
        .unwrap();
    // An orphan run with no resolvable parent must never leak into a
    // git-scoped result.
    upsert_run(&conn, &sample_run("wf_orphan", ""))
        .await
        .unwrap();

    // The Git evidence graph resolved the scope to sess-branch.
    let scope = vec![("claude".to_owned(), "sess-branch".to_owned())];
    let hits = runs_for_git_scope(&conn, Some(&scope), 10).await.unwrap();
    let ids: Vec<&str> = hits.iter().map(|r| r.run_id.as_str()).collect();
    assert_eq!(ids, vec!["wf_on_branch"]);

    // An authoritative empty scope yields nothing.
    assert!(
        runs_for_git_scope(&conn, Some(&[]), 10)
            .await
            .unwrap()
            .is_empty()
    );

    // A resolved session with an empty id must not match the orphan run.
    let empty_parent = vec![("claude".to_owned(), String::new())];
    assert!(
        runs_for_git_scope(&conn, Some(&empty_parent), 10)
            .await
            .unwrap()
            .is_empty()
    );

    // An unavailable graph authority is an error, not an empty result.
    assert!(matches!(
        runs_for_git_scope(&conn, None, 10).await,
        Err(WorkflowIndexError::AuthorityUnavailable { .. })
    ));
}

#[tokio::test]
async fn registered_snapshot_preserves_workflow_query_semantics() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("sessions.db");
    let conn = tracedecay_runtime_core::db::engine::TestConnection::open(&path);
    ensure_workflow_index_schema(&conn).await.unwrap();

    let mut older = sample_run("wf_old", "sess-branch");
    older.started_ts = Some(1_000);
    let mut newer = sample_run("wf_new", "sess-branch");
    newer.started_ts = Some(2_000);
    upsert_run(&conn, &older).await.unwrap();
    upsert_run(&conn, &newer).await.unwrap();
    upsert_agent(
        &conn,
        &WorkflowAgent {
            run_id: "wf_new".to_string(),
            agent_label: "implement".to_string(),
            agent_id: "agent-1".to_string(),
            phase: Some("Build".to_string()),
            transcript_path: None,
            agent_session_id: Some("agent-session".to_string()),
            status: WorkflowStatus::Running,
            model: Some("test-model".to_string()),
            tokens: 41,
            started_ts: Some(2_001),
            ended_ts: None,
        },
    )
    .await
    .unwrap();
    let reader = RegisteredWorkflowIndexSnapshot::from_engine_test_snapshot(
        conn.read_snapshot().await.unwrap(),
    );

    let runs = reader.runs_for_session("sess-branch", 10).await.unwrap();
    assert_eq!(
        runs.iter()
            .map(|run| run.run_id.as_str())
            .collect::<Vec<_>>(),
        vec!["wf_new", "wf_old"]
    );
    assert_eq!(
        reader.run_for_id("wf_new").await.unwrap(),
        Some(newer.clone())
    );
    let agents = reader.agents_for_run("wf_new", 10).await.unwrap();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0].agent_label, "implement");

    let scope = vec![("claude".to_owned(), "sess-branch".to_owned())];
    let scoped = reader.runs_for_git_scope(Some(&scope), 10).await.unwrap();
    assert_eq!(
        scoped
            .iter()
            .map(|run| run.run_id.as_str())
            .collect::<Vec<_>>(),
        vec!["wf_new", "wf_old"]
    );
}

#[tokio::test]
async fn registered_snapshot_isolated_from_later_workflow_writes() {
    let (_directory, conn) = test_conn();
    ensure_workflow_index_schema(&conn).await.unwrap();
    upsert_run(&conn, &sample_run("wf_before_snapshot", "sess-1"))
        .await
        .unwrap();

    let snapshot = RegisteredWorkflowIndexSnapshot::from_engine_test_snapshot(
        conn.read_snapshot().await.unwrap(),
    );
    // A later start keeps the fresh-snapshot ordering assertion meaningful:
    // with equal timestamps the query tie-breaks on `run_id DESC`, which would
    // invert the recency order this test observes.
    let mut later_run = sample_run("wf_after_snapshot", "sess-1");
    later_run.started_ts = Some(1_700_000_001);
    upsert_run(&conn, &later_run).await.unwrap();

    assert_eq!(
        snapshot
            .runs_for_session("sess-1", MAX_WORKFLOW_LIMIT)
            .await
            .unwrap()
            .iter()
            .map(|run| run.run_id.as_str())
            .collect::<Vec<_>>(),
        vec!["wf_before_snapshot"]
    );
    let fresh = RegisteredWorkflowIndexSnapshot::from_engine_test_snapshot(
        conn.read_snapshot().await.unwrap(),
    );
    assert_eq!(
        fresh
            .runs_for_session("sess-1", MAX_WORKFLOW_LIMIT)
            .await
            .unwrap()
            .iter()
            .map(|run| run.run_id.as_str())
            .collect::<Vec<_>>(),
        vec!["wf_after_snapshot", "wf_before_snapshot"]
    );
}
