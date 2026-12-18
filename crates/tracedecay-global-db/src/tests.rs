#[cfg(test)]
use super::{
    AnalyticsEventInsert, ParseOffset, RegisteredGlobalDb, RemoteDeletionCleanupState,
    RemoteDeletionFailureCode, RemoteDeletionPhase, RemoteDeletionTarget, RemoteDeletionTombstone,
    RemoteDeletionTombstoneRecordOutcome, RemoteDeletionTombstoneTransitionOutcome,
    TranscriptPersistenceError,
};

pub mod harness;

pub fn retired_topology_configuration_fixture() -> &'static str {
    include_str!("configuration/store/tests/fixtures/configuration-registry-revision3.sql")
}

#[cfg(test)]
mod hook_route_analytics;
#[cfg(test)]
pub(crate) mod lcm_privacy_rescan;
#[cfg(test)]
mod lcm_schema;
#[cfg(test)]
mod payload_gc_cost;
#[cfg(test)]
mod response_handle_store_cost;
#[cfg(test)]
mod schema_install_cancellation;
#[cfg(test)]
mod session_sync;
#[cfg(test)]
mod source_revival;
#[cfg(test)]
mod source_rewrite;

#[cfg(test)]
use super::registered_analytics::ANALYTICS_INSERT_ROWS_PER_STATEMENT;
#[cfg(test)]
use harness::RegisteredGlobalDbHarness;

#[cfg(test)]
async fn table_exists(db: &RegisteredGlobalDb, table: &str) -> bool {
    let snapshot = db.read_snapshot().await.unwrap();
    let mut rows = snapshot
        .query(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?1",
            tracedecay_runtime_core::db::engine::params![table],
        )
        .await
        .unwrap();
    rows.next().await.unwrap().is_some()
}

#[cfg(test)]
async fn row_count(db: &RegisteredGlobalDb, table: &str) -> i64 {
    let snapshot = db.read_snapshot().await.unwrap();
    let mut rows = snapshot
        .query(&format!("SELECT COUNT(*) FROM {table}"), ())
        .await
        .unwrap();
    rows.next().await.unwrap().unwrap().get::<i64>(0).unwrap()
}

#[tokio::test]
async fn remote_deletion_tombstone_preserves_exact_identity_and_cleanup_state() {
    let harness = RegisteredGlobalDbHarness::open("remote-deletion-state").await;
    let pending = RemoteDeletionTombstone {
        target: RemoteDeletionTarget::Project,
        profile_id: "profile.remote-deletion".to_owned(),
        project_id: Some("proj.remote-deletion".to_owned()),
        tombstone_id: "tombstone.remote-deletion".to_owned(),
        recorded_at_micros: 100,
        cleanup: RemoteDeletionCleanupState::Pending,
    };

    assert_eq!(
        harness
            .registered
            .record_remote_deletion_tombstone(pending.clone())
            .await
            .expect("record deletion tombstone"),
        RemoteDeletionTombstoneRecordOutcome::Recorded(pending.clone())
    );
    assert_eq!(
        harness
            .registered
            .record_remote_deletion_tombstone(RemoteDeletionTombstone {
                recorded_at_micros: 200,
                ..pending.clone()
            })
            .await
            .expect("replay deletion tombstone"),
        RemoteDeletionTombstoneRecordOutcome::Replayed(pending.clone())
    );
    assert_eq!(
        harness
            .registered
            .record_remote_deletion_tombstone(RemoteDeletionTombstone {
                tombstone_id: "tombstone.replacement".to_owned(),
                recorded_at_micros: 300,
                ..pending.clone()
            })
            .await
            .expect("classify replacement tombstone"),
        RemoteDeletionTombstoneRecordOutcome::Conflict {
            existing: pending.clone()
        }
    );

    let settling = RemoteDeletionCleanupState::Settling {
        failure_code: RemoteDeletionFailureCode::RuntimeOwnersSettling,
        phase: RemoteDeletionPhase::CancelRuntimeOwners,
        retryable: true,
    };
    let settled_record = RemoteDeletionTombstone {
        cleanup: settling.clone(),
        ..pending.clone()
    };
    assert_eq!(
        harness
            .registered
            .transition_remote_deletion_tombstone(
                &pending,
                RemoteDeletionCleanupState::Pending,
                settling.clone(),
            )
            .await
            .expect("persist settling state"),
        RemoteDeletionTombstoneTransitionOutcome::Updated(settled_record.clone())
    );
    assert_eq!(
        harness
            .registered
            .transition_remote_deletion_tombstone(
                &pending,
                RemoteDeletionCleanupState::Pending,
                RemoteDeletionCleanupState::Deleted,
            )
            .await
            .expect("reject stale cleanup transition"),
        RemoteDeletionTombstoneTransitionOutcome::StateChanged {
            existing: settled_record.clone()
        }
    );
    let partial = RemoteDeletionCleanupState::Partial {
        failure_code: RemoteDeletionFailureCode::ShardCleanupFailed,
        phase: RemoteDeletionPhase::RemoveShard,
        retryable: true,
    };
    assert!(matches!(
        harness
            .registered
            .transition_remote_deletion_tombstone(&settled_record, settling, partial.clone())
            .await
            .expect("persist partial cleanup state"),
        RemoteDeletionTombstoneTransitionOutcome::Updated(RemoteDeletionTombstone {
            cleanup: RemoteDeletionCleanupState::Partial { .. },
            ..
        })
    ));
    let account = RemoteDeletionTombstone {
        target: RemoteDeletionTarget::Account,
        project_id: None,
        tombstone_id: "tombstone.account".to_owned(),
        ..pending.clone()
    };
    let other = RemoteDeletionTombstone {
        profile_id: "profile.other".to_owned(),
        ..pending.clone()
    };
    for row in [&other, &account] {
        harness
            .registered
            .record_remote_deletion_tombstone(row.clone())
            .await
            .unwrap();
    }
    assert_eq!(
        harness
            .registered
            .remote_deletion_tombstones(&pending.profile_id)
            .await
            .unwrap(),
        [
            account,
            RemoteDeletionTombstone {
                cleanup: partial,
                ..pending
            }
        ]
    );
    assert_eq!(
        harness
            .registered
            .remote_deletion_tombstones(&other.profile_id)
            .await
            .unwrap(),
        [other]
    );
}

#[tokio::test]
async fn deleted_remote_tombstone_can_reopen_for_post_tombstone_reconciliation() {
    let harness = RegisteredGlobalDbHarness::open("remote-deletion-reconciliation").await;
    let pending = RemoteDeletionTombstone {
        target: RemoteDeletionTarget::Account,
        profile_id: "profile_reconciliation".to_owned(),
        project_id: None,
        tombstone_id: "tombstone.reconciliation".to_owned(),
        recorded_at_micros: 1,
        cleanup: RemoteDeletionCleanupState::Pending,
    };
    harness
        .registered
        .record_remote_deletion_tombstone(pending.clone())
        .await
        .expect("record account tombstone");
    let deleted = RemoteDeletionTombstone {
        cleanup: RemoteDeletionCleanupState::Deleted,
        ..pending.clone()
    };
    harness
        .registered
        .transition_remote_deletion_tombstone(
            &pending,
            RemoteDeletionCleanupState::Pending,
            RemoteDeletionCleanupState::Deleted,
        )
        .await
        .expect("complete account deletion");
    let settling = RemoteDeletionCleanupState::Settling {
        failure_code: RemoteDeletionFailureCode::RuntimeOwnersSettling,
        phase: RemoteDeletionPhase::CancelRuntimeOwners,
        retryable: true,
    };

    assert!(matches!(
        harness
            .registered
            .transition_remote_deletion_tombstone(
                &deleted,
                RemoteDeletionCleanupState::Deleted,
                settling,
            )
            .await
            .expect("reopen cleanup after post-tombstone work appears"),
        RemoteDeletionTombstoneTransitionOutcome::Updated(RemoteDeletionTombstone {
            cleanup: RemoteDeletionCleanupState::Settling { .. },
            ..
        })
    ));
}

#[tokio::test]
async fn git_common_dir_aliases_share_one_project_and_store_authority() {
    let harness = RegisteredGlobalDbHarness::open("common-dir-single-authority").await;
    let root = harness.storage_root().join("repository");
    let primary = root.join("primary");
    let linked = root.join("linked");
    let common_dir = root.join("common.git");
    for path in [&primary, &linked, &common_dir] {
        std::fs::create_dir_all(path).unwrap();
    }

    harness
        .registered
        .upsert_code_project(
            "proj_primary",
            &primary,
            Some(&common_dir),
            None,
            Some("main"),
        )
        .await
        .unwrap();
    harness
        .registered
        .upsert_store_instance(super::StoreInstanceUpsert {
            store_id: "store:proj_primary:profile_sharded".to_string(),
            project_id: "proj_primary".to_string(),
            store_kind: "code_project".to_string(),
            storage_mode: "profile_sharded".to_string(),
            store_relpath: "projects/proj_primary".to_string(),
            manifest_relpath: None,
            last_verified_at: None,
            last_write_at: None,
        })
        .await
        .unwrap();

    let resolved = harness
        .registered
        .upsert_code_project(
            "proj_linked",
            &linked,
            Some(&common_dir),
            None,
            Some("feature"),
        )
        .await
        .unwrap();

    assert_eq!(resolved.project_id, "proj_primary");
    assert!(
        harness
            .registered
            .get_code_project("proj_linked")
            .await
            .expect("registry read for a merged-away alias should not fault")
            .is_none()
    );
    let context = harness
        .registered
        .project_registry_context_by_identity(&linked, Some(&common_dir))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(context.project.project_id, "proj_primary");
    assert_eq!(context.stores.len(), 1);

    #[cfg(unix)]
    {
        let common_dir_alias = root.join("common-dir-alias");
        std::os::unix::fs::symlink(&common_dir, &common_dir_alias).unwrap();
        let aliased = harness
            .registered
            .upsert_code_project("proj_symlink", &linked, Some(&common_dir_alias), None, None)
            .await
            .unwrap();
        assert_eq!(aliased.project_id, "proj_primary");
        assert!(
            harness
                .registered
                .get_code_project("proj_symlink")
                .await
                .expect("registry read for a merged-away alias should not fault")
                .is_none()
        );
    }
}

#[tokio::test]
async fn registered_mount_publishes_complete_schema() {
    let harness = RegisteredGlobalDbHarness::open("complete-schema").await;
    let snapshot = harness.registered.read_snapshot().await.unwrap();

    super::schema_contract::validate_authority_schema_contract(&snapshot)
        .await
        .expect("registered runtime must publish the complete authority schema");
    assert!(
        table_exists(&harness.registered, "authorized_scope_sets_v1").await,
        "registered runtime omitted canonical scope-set CAS schema"
    );

    for (table, column) in [
        ("code_projects", "primary_root_platform"),
        ("code_projects", "primary_root_bytes"),
        ("code_projects", "primary_root_last_seen_at"),
        ("parse_offsets", "file_id"),
        ("sessions", "parent_session_id"),
        ("sessions", "is_subagent"),
        ("sessions", "agent_id"),
        ("sessions", "parent_tool_use_id"),
    ] {
        let mut rows = snapshot
            .query(
                "SELECT 1 FROM pragma_table_xinfo(?1) WHERE name = ?2",
                tracedecay_runtime_core::db::engine::params![table, column],
            )
            .await
            .unwrap();
        assert!(
            rows.next().await.unwrap().is_some(),
            "registered schema omitted {table}.{column}"
        );
    }
    let mut rows = snapshot
        .query(
            "SELECT group_concat(name, ',') FROM pragma_index_info('idx_sessions_parent')",
            (),
        )
        .await
        .unwrap();
    assert_eq!(
        rows.next()
            .await
            .unwrap()
            .unwrap()
            .get::<String>(0)
            .unwrap(),
        "provider,parent_session_id",
        "registered schema omitted the subagent parent lookup index"
    );
}

#[tokio::test]
async fn host_discovery_queue_is_durable_ordered_and_idempotent() {
    let harness = RegisteredGlobalDbHarness::open("host-discovery-queue").await;
    let first = std::path::PathBuf::from("/tmp/kimi/session-a/context.jsonl");
    let second = std::path::PathBuf::from("/tmp/kimi/session-b/context.jsonl");

    let last = harness
        .registered
        .enqueue_host_discovery_paths("kimi", vec![first.clone(), second.clone()])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(last.path, second);

    let remounted = harness.remount_profile_database_for_test().await.unwrap();
    let entries = remounted
        .host_discovery_paths_after("kimi", 0, 8)
        .await
        .unwrap();
    assert_eq!(
        entries.iter().map(|entry| &entry.path).collect::<Vec<_>>(),
        vec![&first, &second]
    );
    assert!(entries[0].sequence < entries[1].sequence);

    let duplicate = harness
        .registered
        .enqueue_host_discovery_paths("kimi", vec![first.clone()])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(duplicate.sequence, entries[0].sequence);
    assert_eq!(
        harness
            .registered
            .host_discovery_path("kimi", entries[1].sequence)
            .await
            .unwrap()
            .unwrap()
            .path,
        second
    );
}

#[tokio::test]
async fn registered_schema_validation_rejects_incomplete_authority_schema() {
    let harness = RegisteredGlobalDbHarness::open("reject-incomplete-authority-schema").await;
    harness
        .registered
        .writer_connection()
        .unwrap()
        .execute_batch("DROP INDEX idx_project_aliases_project_id")
        .await
        .unwrap();
    let snapshot = harness.registered.read_snapshot().await.unwrap();

    let error = super::schema_contract::validate_authority_schema_contract(&snapshot)
        .await
        .expect_err("incomplete registered authority schema unexpectedly validated");
    assert!(
        error
            .to_string()
            .contains("table 'project_aliases' is missing required index on (project_id)"),
        "{error}"
    );
}

#[tokio::test]
async fn concurrent_registered_mounts_singleflight_to_one_runtime() {
    let harness = RegisteredGlobalDbHarness::open("concurrent-registered-mounts").await;
    let (first, second, third, fourth) = tokio::join!(
        harness.mount(),
        harness.mount(),
        harness.mount(),
        harness.mount(),
    );
    // Each mount receives its own counted client lease while retaining the
    // exact same registered binding and locator from the one daemon runtime.
    for mounted in [&second, &third, &fourth] {
        assert!(!first.shares_client_with(mounted));
        assert_eq!(first.binding(), mounted.binding());
        assert_eq!(
            first.session_relation_graph_identity().is_ok(),
            mounted.session_relation_graph_identity().is_ok()
        );
    }
}

#[tokio::test]
async fn queued_registered_write_rechecks_authority_when_dequeued() {
    let mut harness = RegisteredGlobalDbHarness::open("queued-authority-loss").await;
    let db = harness.registered.clone();
    let transaction = db.begin_write_transaction().await.unwrap();

    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let queued_db = db.clone();
    let queued = tokio::spawn(async move {
        started_tx.send(()).unwrap();
        queued_db
            .writer_connection()
            .unwrap()
            .execute(
                "CREATE TABLE stale_queued_writer_must_not_persist (value INTEGER)",
                (),
            )
            .await
    });
    started_rx.await.unwrap();
    tokio::task::yield_now().await;
    assert!(
        !queued.is_finished(),
        "write was not queued behind transaction"
    );

    harness.revoke();
    transaction.rollback().await.unwrap();
    let error = queued
        .await
        .unwrap()
        .expect_err("queued write did not recheck authority");
    assert!(error.to_string().contains("active daemon"), "{error}");
    assert!(!table_exists(&db, "stale_queued_writer_must_not_persist").await);
}

/// Drives `task` until `signal` resolves; the task must still be pending.
#[cfg(test)]
async fn drive_until<T>(
    mut task: std::pin::Pin<&mut impl std::future::Future<Output = ()>>,
    signal: impl std::future::Future<Output = T>,
) -> T {
    let mut signal = std::pin::pin!(signal);
    std::future::poll_fn(|context| {
        assert!(
            task.as_mut().poll(context).is_pending(),
            "task finished before its cancellation point"
        );
        signal.as_mut().poll(context)
    })
    .await
}

#[tokio::test]
async fn cancelled_authoritative_transaction_isolated_from_reads_and_cleans_payload() {
    let harness = RegisteredGlobalDbHarness::open("cancelled-authoritative-transaction").await;
    let db = harness.registered.clone();
    let storage_root = harness.storage_root().to_path_buf();
    let (created_tx, created_rx) = tokio::sync::oneshot::channel();
    let task_db = db.clone();
    let task_storage_root = storage_root.clone();
    // Drop the in-flight future at the cancellation point to exercise rollback.
    let mut task = Box::pin(async move {
        let transaction = task_db.begin_write_transaction().await.unwrap();
        transaction
            .execute(
                "INSERT INTO sessions (provider, session_id, project_key, project_path)
                 VALUES ('codex', 'cancelled-transaction', 'project', '/project')",
                (),
            )
            .await
            .unwrap();
        let mut payload_rollback =
            tracedecay_lcm::payload::PayloadFileRollback::begin_cancellation_safe(
                &task_storage_root,
            );
        let payload = tracedecay_lcm::payload::write_external_payload_tracked(
            &task_storage_root,
            tracedecay_lcm::payload::ExternalPayloadWrite {
                provider: "codex",
                session_id: "cancelled-transaction",
                message_id: "cancelled-message",
                kind: "tool_output",
                content: "payload created inside a transaction that will be cancelled",
                metadata_json: None,
            },
            &mut payload_rollback,
        )
        .unwrap();
        created_tx.send(payload.payload_ref).unwrap();
        std::future::pending::<()>().await;
    });

    let payload_ref = drive_until(task.as_mut(), created_rx)
        .await
        .expect("payload creation signal");
    let payload_path = tracedecay_lcm::payload::payload_dir(&storage_root).join(&payload_ref);
    assert!(payload_path.is_file());

    let snapshot = db.read_snapshot().await.unwrap();
    let mut rows = snapshot
        .query(
            "SELECT 1 FROM sessions WHERE provider = ?1 AND session_id = ?2",
            tracedecay_runtime_core::db::engine::params!["codex", "cancelled-transaction"],
        )
        .await
        .expect("retained read must not join the uncommitted transaction");
    assert!(rows.next().await.unwrap().is_none());
    drop(rows);
    drop(snapshot);

    let queued_db = db.clone();
    let queued_write = tokio::spawn(async move {
        queued_db
            .writer_connection()
            .unwrap()
            .execute(
                "INSERT INTO sessions (provider, session_id, project_key, project_path)
                 VALUES ('codex', 'queued-after-cancellation', 'project', '/project')",
                (),
            )
            .await
    });
    let mut queued_write = std::pin::pin!(queued_write);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(25), &mut queued_write)
            .await
            .is_err(),
        "queued writer bypassed the active transaction"
    );

    drop(task);
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(1), &mut queued_write)
            .await
            .expect("queued writer remained blocked after cancellation")
            .expect("queued writer task failed")
            .is_ok()
    );
    assert!(!payload_path.exists());

    let snapshot = db.read_snapshot().await.unwrap();
    let mut rows = snapshot
        .query(
            "SELECT session_id FROM sessions WHERE provider = 'codex' ORDER BY session_id",
            (),
        )
        .await
        .unwrap();
    assert_eq!(
        rows.next()
            .await
            .unwrap()
            .unwrap()
            .get::<String>(0)
            .unwrap(),
        "queued-after-cancellation"
    );
    assert!(rows.next().await.unwrap().is_none());
}

#[tokio::test]
async fn cancelled_lcm_lifecycle_mutation_rolls_back_and_releases_writer() {
    let harness = RegisteredGlobalDbHarness::open("cancelled-lcm-lifecycle").await;
    let db = harness.registered.clone();
    let update = tracedecay_lcm::LcmLifecycleUpdate {
        provider: "cursor".to_string(),
        conversation_id: "cancelled-lifecycle".to_string(),
        current_session_id: "cancelled-lifecycle".to_string(),
        current_frontier_store_id: None,
        last_finalized_session_id: None,
        last_finalized_frontier_store_id: None,
        maintenance_debt: vec![tracedecay_lcm::LcmMaintenanceDebt::RawBacklog {
            from_store_id: 1,
            to_store_id: 2,
        }],
    };
    let (written_tx, written_rx) = tokio::sync::oneshot::channel();
    let task_db = db.clone();
    let task_update = update.clone();
    let mut task = Box::pin(async move {
        let transaction = task_db.begin_write_transaction().await.unwrap();
        tracedecay_lcm::compression::update_lifecycle(&transaction, task_update)
            .await
            .unwrap();
        written_tx.send(()).unwrap();
        std::future::pending::<()>().await;
    });

    drive_until(task.as_mut(), written_rx)
        .await
        .expect("lifecycle write signal");
    let snapshot = db.read_snapshot().await.unwrap();
    assert!(
        tracedecay_lcm::compression::lifecycle_state(&snapshot, "cursor", "cancelled-lifecycle",)
            .await
            .is_err(),
        "retained reader observed uncommitted lifecycle state"
    );
    drop(snapshot);

    drop(task);
    let snapshot = db.read_snapshot().await.unwrap();
    assert!(
        tracedecay_lcm::compression::lifecycle_state(&snapshot, "cursor", "cancelled-lifecycle",)
            .await
            .is_err(),
        "cancellation persisted lifecycle state or maintenance debt"
    );
    drop(snapshot);

    let transaction = db.begin_write_transaction().await.unwrap();
    let state = tracedecay_lcm::compression::update_lifecycle(&transaction, update.clone())
        .await
        .unwrap();
    transaction.commit().await.unwrap();
    assert_eq!(state.provider, update.provider);
    assert_eq!(state.conversation_id, update.conversation_id);
    assert_eq!(state.maintenance_debt, update.maintenance_debt);
}

#[tokio::test]
async fn analytics_batch_ids_preserve_input_order_across_insert_chunks() {
    let harness = RegisteredGlobalDbHarness::open("analytics-batch-id-order").await;
    let db = &harness.registered;
    let event = |session_id: String| AnalyticsEventInsert {
        provider: "codex".to_string(),
        project_id: "project".to_string(),
        session_id: Some(session_id),
        timestamp: 1,
        event_kind: "hook_route".to_string(),
        hook_name: None,
        tool_name: None,
        tool_category: None,
        skill_name: None,
        hint_category: None,
        hint_id: None,
        outcome: None,
        metadata_json: None,
    };

    assert!(
        db.append_analytics_events(&[])
            .await
            .expect("append empty analytics batch")
            .is_empty()
    );

    let single_ids = db
        .append_analytics_events(&[event("single".to_string())])
        .await
        .expect("append single analytics event");
    assert_eq!(single_ids.len(), 1);

    let events = (0..ANALYTICS_INSERT_ROWS_PER_STATEMENT + 3)
        .map(|index| event(format!("batch-{index:03}")))
        .collect::<Vec<_>>();
    let ids = db
        .append_analytics_events(&events)
        .await
        .expect("append analytics batch spanning insert chunks");
    assert_eq!(ids.len(), events.len());

    let snapshot = db.read_snapshot().await.unwrap();
    let mut rows = snapshot
        .query(
            "SELECT id, session_id
             FROM analytics_events
             WHERE id > ?1
             ORDER BY id ASC",
            tracedecay_runtime_core::db::engine::params![single_ids[0]],
        )
        .await
        .unwrap();
    let mut stored = Vec::with_capacity(events.len());
    while let Some(row) = rows.next().await.unwrap() {
        stored.push((row.get::<i64>(0).unwrap(), row.get::<String>(1).unwrap()));
    }

    assert_eq!(stored.len(), events.len());
    for ((stored_id, stored_session_id), (returned_id, event)) in
        stored.iter().zip(ids.iter().zip(&events))
    {
        assert_eq!(stored_id, returned_id);
        assert_eq!(Some(stored_session_id), event.session_id.as_ref());
    }
    assert_eq!(
        row_count(db, "analytics_events").await,
        i64::try_from(events.len() + 1).unwrap()
    );
}

#[tokio::test]
async fn single_analytics_append_commits_in_one_writer_dispatch() {
    let harness = RegisteredGlobalDbHarness::open("analytics-single-dispatch").await;
    let inspection = rusqlite::Connection::open(harness.registered.db_path()).unwrap();
    inspection
        .busy_timeout(std::time::Duration::from_millis(100))
        .unwrap();
    let event = AnalyticsEventInsert {
        provider: "codex".to_string(),
        project_id: "project".to_string(),
        session_id: Some("session".to_string()),
        timestamp: 1,
        event_kind: "mcp_tool_call".to_string(),
        hook_name: None,
        tool_name: Some("tracedecay_work".to_string()),
        tool_category: None,
        skill_name: None,
        hint_category: None,
        hint_id: None,
        outcome: Some("success".to_string()),
        metadata_json: None,
    };

    // One poll hands the INSERT to the writer thread, which autocommits it and
    // only afterwards answers the reply channel. Whether that answer has already
    // arrived when the poll returns is a race with that thread, so the poll's own
    // result is not the contract; abandoning the future before anyone reads the
    // reply is. A single-dispatch autocommit survives that; a transaction-framed
    // append would roll back and never reach the inspection connection below.
    {
        let append = harness.registered.append_analytics_event(&event);
        let mut append = std::pin::pin!(append);
        if let std::task::Poll::Ready(result) = futures_util::poll!(&mut append) {
            result.expect("single analytics append");
        }
    }

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
    loop {
        let count = inspection
            .query_row("SELECT COUNT(*) FROM analytics_events", (), |row| {
                row.get::<_, i64>(0)
            })
            .unwrap();
        if count == 1 {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "single append did not autocommit after its future was abandoned"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    assert_eq!(
        inspection
            .execute(
                "UPDATE analytics_events SET outcome = 'verified' WHERE id = 1",
                (),
            )
            .expect("completed single append must retain no SQLite transaction"),
        1
    );
}

#[tokio::test]
async fn analytics_batch_error_rolls_back_prior_rows_and_releases_writer() {
    let harness = RegisteredGlobalDbHarness::open("analytics-batch-rollback").await;
    let db = &harness.registered;
    db.writer_connection()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_analytics_batch
             BEFORE INSERT ON analytics_events
             WHEN NEW.event_kind = 'force_failure'
             BEGIN
                 SELECT RAISE(ABORT, 'forced analytics failure');
             END;",
        )
        .await
        .unwrap();

    let event = |event_kind: &str| AnalyticsEventInsert {
        provider: "codex".to_string(),
        project_id: "project".to_string(),
        session_id: Some("session".to_string()),
        timestamp: 1,
        event_kind: event_kind.to_string(),
        hook_name: None,
        tool_name: None,
        tool_category: None,
        skill_name: None,
        hint_category: None,
        hint_id: None,
        outcome: None,
        metadata_json: None,
    };
    assert!(
        db.append_analytics_events(&[event("valid"), event("force_failure")])
            .await
            .is_err()
    );
    assert_eq!(row_count(db, "analytics_events").await, 0);

    db.writer_connection()
        .unwrap()
        .execute("DROP TRIGGER fail_analytics_batch", ())
        .await
        .unwrap();
    assert_eq!(
        db.append_analytics_events(&[event("after_failure")])
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn analytics_import_cursor_failure_rolls_back_events() {
    let harness = RegisteredGlobalDbHarness::open("analytics-cursor-rollback").await;
    let db = &harness.registered;
    db.writer_connection()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_analytics_cursor
             BEFORE INSERT ON parse_offsets
             WHEN NEW.file_path = 'hook_analytics:fixture'
             BEGIN
                 SELECT RAISE(ABORT, 'forced cursor failure');
             END;",
        )
        .await
        .unwrap();
    let event = AnalyticsEventInsert {
        provider: "codex".to_string(),
        project_id: "project".to_string(),
        session_id: Some("session".to_string()),
        timestamp: 1,
        event_kind: "hook_route".to_string(),
        hook_name: None,
        tool_name: None,
        tool_category: None,
        skill_name: None,
        hint_category: None,
        hint_id: None,
        outcome: None,
        metadata_json: None,
    };

    assert!(
        db.append_analytics_events_with_cursor(
            &[event],
            "hook_analytics:fixture",
            ParseOffset::default(),
            ParseOffset {
                byte_offset: 42,
                mtime: 7,
                file_id: 0,
            },
        )
        .await
        .is_err()
    );
    assert_eq!(row_count(db, "analytics_events").await, 0);
    assert!(matches!(
        db.get_parse_offset("hook_analytics:fixture").await,
        Ok(None)
    ));
}

#[tokio::test]
async fn analytics_import_cursor_conflict_rolls_back_events() {
    let harness = RegisteredGlobalDbHarness::open("analytics-cursor-conflict").await;
    let db = &harness.registered;
    let claimed = ParseOffset {
        byte_offset: 42,
        mtime: 7,
        file_id: 0,
    };
    db.set_parse_offset("hook_analytics:fixture", claimed)
        .await
        .unwrap();
    let event = AnalyticsEventInsert {
        provider: "codex".to_string(),
        project_id: "project".to_string(),
        session_id: Some("session".to_string()),
        timestamp: 1,
        event_kind: "hook_route".to_string(),
        hook_name: None,
        tool_name: None,
        tool_category: None,
        skill_name: None,
        hint_category: None,
        hint_id: None,
        outcome: None,
        metadata_json: None,
    };

    let error = db
        .append_analytics_events_with_cursor(
            &[event],
            "hook_analytics:fixture",
            ParseOffset::default(),
            ParseOffset {
                byte_offset: 84,
                mtime: 8,
                file_id: 0,
            },
        )
        .await
        .unwrap_err();

    assert!(error.contains("parse offset conflict"), "{error}");
    assert_eq!(row_count(db, "analytics_events").await, 0);
    assert!(matches!(
        db.get_parse_offset("hook_analytics:fixture").await,
        Ok(Some(offset)) if offset == claimed
    ));
}

#[tokio::test]
async fn replace_parse_offset_is_one_exact_compare_and_set() {
    let harness = RegisteredGlobalDbHarness::open("parse-offset-exact-cas").await;
    let db = &harness.registered;
    let key = "cas:exact";
    let first = ParseOffset {
        byte_offset: 10,
        mtime: 5,
        file_id: 7,
    };
    let later = ParseOffset {
        byte_offset: 20,
        mtime: 6,
        file_id: 7,
    };
    // Digest-like halves with the top bit set must round-trip through the
    // signed column unchanged.
    let sentinel = ParseOffset {
        byte_offset: u64::MAX,
        mtime: u64::MAX - 1,
        file_id: 0,
    };

    db.replace_parse_offset_result(key, ParseOffset::default(), first)
        .await
        .expect("an untracked key compares as the default cursor");

    // A compatible-looking successor is still a conflict here: the batch
    // caller owns append retry, this primitive never reinterprets a winner.
    db.set_parse_offset(key, later).await.unwrap();
    let stale = db.replace_parse_offset_result(key, first, sentinel).await;
    assert!(matches!(
        stale,
        Err(TranscriptPersistenceError::Conflict { expected, actual })
            if expected == first && actual == later
    ));
    assert!(matches!(db.get_parse_offset(key).await, Ok(Some(o)) if o == later));

    // The match replaces non-monotonically.
    db.replace_parse_offset_result(key, later, sentinel)
        .await
        .unwrap();
    db.replace_parse_offset_result(key, sentinel, first)
        .await
        .unwrap();
    assert!(matches!(db.get_parse_offset(key).await, Ok(Some(o)) if o == first));
}

#[tokio::test]
async fn parse_offset_pair_conflict_rolls_back_both_authorities() {
    let harness = RegisteredGlobalDbHarness::open("parse-offset-pair-conflict").await;
    let db = &harness.registered;
    let first = ParseOffset {
        byte_offset: 1,
        mtime: 2,
        file_id: 3,
    };
    let second = ParseOffset {
        byte_offset: 4,
        mtime: 5,
        file_id: 6,
    };
    db.set_parse_offset("pair:first", first).await.unwrap();
    db.set_parse_offset("pair:second", second).await.unwrap();

    let result = db
        .replace_parse_offset_pair_result(
            (
                "pair:first",
                first,
                ParseOffset {
                    byte_offset: 7,
                    mtime: 8,
                    file_id: 9,
                },
            ),
            (
                "pair:second",
                ParseOffset::default(),
                ParseOffset {
                    byte_offset: 10,
                    mtime: 11,
                    file_id: 12,
                },
            ),
        )
        .await;

    assert!(matches!(
        result,
        Err(TranscriptPersistenceError::PairConflict { path, .. })
            if path == "pair:second"
    ));
    assert!(matches!(
        db.get_parse_offset("pair:first").await,
        Ok(Some(offset)) if offset == first
    ));
    assert!(matches!(
        db.get_parse_offset("pair:second").await,
        Ok(Some(offset)) if offset == second
    ));
}

#[tokio::test]
async fn parse_offset_pair_rejects_one_key_without_writing() {
    let harness = RegisteredGlobalDbHarness::open("parse-offset-pair-same-key").await;
    let db = &harness.registered;

    let result = db
        .replace_parse_offset_pair_result(
            ("pair:same", ParseOffset::default(), ParseOffset::default()),
            ("pair:same", ParseOffset::default(), ParseOffset::default()),
        )
        .await;

    assert!(result.is_err());
    assert!(matches!(db.get_parse_offset("pair:same").await, Ok(None)));
}

#[tokio::test]
async fn session_lookup_reports_a_broken_store_instead_of_absence() {
    let harness = RegisteredGlobalDbHarness::open("session-lookup-broken-store").await;
    let db = &harness.registered;
    let session = tracedecay_sessions::runtime::SessionRecord {
        provider: "codex".to_owned(),
        session_id: "healthy-session".to_owned(),
        project_key: "/project".to_owned(),
        project_path: "/project".to_owned(),
        title: None,
        started_at: None,
        ended_at: None,
        transcript_path: Some("/project/session.jsonl".to_owned()),
        metadata_json: None,
        parent_session_id: None,
        is_subagent: false,
        agent_id: None,
        parent_tool_use_id: None,
    };
    assert!(db.upsert_session(&session).await);
    let loaded = db
        .get_session("codex", "healthy-session")
        .await
        .expect("healthy store returns the session")
        .expect("healthy session row");
    assert_eq!(loaded.provider, "codex");
    assert_eq!(loaded.session_id, "healthy-session");

    let transaction = db.begin_write_transaction().await.unwrap();
    transaction
        .execute_batch("DROP TABLE sessions")
        .await
        .expect("drop the live sessions table");
    transaction.commit().await.unwrap();

    let error = db
        .get_session("codex", "healthy-session")
        .await
        .expect_err("a broken store must not look like a missing session");
    let TranscriptPersistenceError::Storage { operation, source } = &error else {
        panic!("expected a storage error, got {error}");
    };
    assert_eq!(*operation, "load transcript session");
    let message = source.to_string();
    assert!(
        message.contains("no such table"),
        "sqlite failure must stay visible: {message}"
    );
}

#[tokio::test]
async fn registered_handles_share_one_serialized_writer() {
    let harness = RegisteredGlobalDbHarness::open("shared-registered-writer").await;
    let first = harness.registered.clone();
    let second = harness.registered.clone();
    let savings = harness.registered.clone();

    let transaction = first.begin_write_transaction().await.unwrap();
    let event = AnalyticsEventInsert {
        provider: "daemon_hook".to_string(),
        project_id: "project".to_string(),
        session_id: Some("session".to_string()),
        timestamp: 1,
        event_kind: "hook_route".to_string(),
        hook_name: Some("runtime".to_string()),
        tool_name: None,
        tool_category: None,
        skill_name: None,
        hint_category: None,
        hint_id: None,
        outcome: Some("observed".to_string()),
        metadata_json: None,
    };
    let analytics = second.append_analytics_event(&event);
    let mut analytics = std::pin::pin!(analytics);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(25), &mut analytics)
            .await
            .is_err(),
        "analytics bypassed the active transaction"
    );

    let savings_write = savings.try_record_savings("/project", "tracedecay_runtime", 100, 50, 1);
    let mut savings_write = std::pin::pin!(savings_write);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(25), &mut savings_write)
            .await
            .is_err(),
        "accounting bypassed the active transaction"
    );

    transaction.commit().await.unwrap();
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(1), &mut analytics)
            .await
            .expect("analytics append timed out")
            .is_ok()
    );
    tokio::time::timeout(std::time::Duration::from_secs(1), &mut savings_write)
        .await
        .expect("savings insert timed out")
        .expect("savings insert failed");
    assert_eq!(first.sum_savings(None, 0).await.unwrap().calls, 1);
}

#[tokio::test]
async fn optional_accounting_exposes_database_failures_to_callers() {
    let mut harness = RegisteredGlobalDbHarness::open("accounting-write-errors").await;
    let database = harness.registered.clone();
    harness.revoke();

    let upsert_error = database
        .try_upsert_project_tokens(std::path::Path::new("/project"), 10)
        .await
        .expect_err("revoked authority must be visible to optional token accounting");
    let savings_error = database
        .try_record_savings("/project", "tracedecay_runtime", 10, 5, 1)
        .await
        .expect_err("revoked authority must be visible to optional savings accounting");

    assert!(upsert_error.to_string().contains("active daemon"));
    assert!(savings_error.to_string().contains("active daemon"));
}

#[tokio::test]
async fn concurrent_registered_writes_remain_isolated() {
    let harness = RegisteredGlobalDbHarness::open("concurrent-registered-writes").await;
    let handles = (0..12)
        .map(|_| harness.registered.clone())
        .collect::<Vec<_>>();

    let mut writes = Vec::new();
    for (index, db) in handles.iter().cloned().enumerate() {
        let write = tokio::spawn(async move {
            db.try_record_savings(
                "/shared/project",
                &format!("writer-{index}"),
                10,
                5,
                index as i64,
            )
            .await
            .expect("concurrent savings insert");
        });
        writes.push(write);
    }
    for write in writes {
        write.await.unwrap();
    }

    assert_eq!(handles[0].sum_savings(None, 0).await.unwrap().calls, 12);
}

#[tokio::test]
async fn analytics_query_honors_upper_horizon_and_row_cursor() {
    let harness = RegisteredGlobalDbHarness::open("analytics-query-bounds").await;
    let event = |timestamp: i64| AnalyticsEventInsert {
        provider: "codex".to_string(),
        project_id: "project".to_string(),
        session_id: None,
        timestamp,
        event_kind: "fixture".to_string(),
        hook_name: None,
        tool_name: None,
        tool_category: None,
        skill_name: None,
        hint_category: None,
        hint_id: None,
        outcome: None,
        metadata_json: None,
    };
    for timestamp in [1, 2, 3] {
        harness
            .registered
            .append_analytics_event(&event(timestamp))
            .await
            .expect("append event");
    }
    let bounded = harness
        .registered
        .query_analytics_events(&super::AnalyticsEventQuery {
            project_id: Some("project".to_string()),
            until: Some(3),
            limit: 10,
            ..Default::default()
        })
        .await
        .expect("bounded query");
    assert_eq!(
        bounded
            .iter()
            .map(|event| event.timestamp)
            .collect::<Vec<_>>(),
        vec![1, 2]
    );
    let cursor = bounded.last().expect("cursor row").id;
    let older = harness
        .registered
        .query_analytics_events(&super::AnalyticsEventQuery {
            project_id: Some("project".to_string()),
            before_id: Some(cursor),
            limit: 10,
            ..Default::default()
        })
        .await
        .expect("cursor query");
    assert_eq!(
        older
            .iter()
            .map(|event| event.timestamp)
            .collect::<Vec<_>>(),
        vec![1]
    );
}

#[tokio::test]
async fn queued_registered_writes_preserve_fifo_fairness() {
    let harness = RegisteredGlobalDbHarness::open("registered-writer-fairness").await;
    let db = harness.registered.clone();
    db.writer_connection()
        .unwrap()
        .execute_batch(
            "CREATE TABLE writer_fairness (
                sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                label TEXT NOT NULL UNIQUE
             )",
        )
        .await
        .unwrap();
    let transaction = db.begin_write_transaction().await.unwrap();

    let mut queued = Vec::new();
    for label in ["first", "second", "third"] {
        let queued_db = db.clone();
        let write = tokio::spawn(async move {
            queued_db
                .writer_connection()
                .unwrap()
                .execute(
                    "INSERT INTO writer_fairness(label) VALUES (?1)",
                    tracedecay_runtime_core::db::engine::params![label],
                )
                .await
        });
        queued.push(write);
        tokio::task::yield_now().await;
    }
    assert!(queued.iter().all(|write| !write.is_finished()));

    transaction.commit().await.unwrap();
    for write in queued {
        write.await.unwrap().unwrap();
    }

    let snapshot = db.read_snapshot().await.unwrap();
    let mut rows = snapshot
        .query("SELECT label FROM writer_fairness ORDER BY sequence", ())
        .await
        .unwrap();
    let mut labels = Vec::new();
    while let Some(row) = rows.next().await.unwrap() {
        labels.push(row.get::<String>(0).unwrap());
    }
    assert_eq!(labels, ["first", "second", "third"]);
}

#[tokio::test]
async fn deferred_read_snapshot_observes_old_or_new_never_partial() {
    async fn read_tokens(
        connection: &impl tracedecay_runtime_core::db::engine::QueryExecutor,
        project_key: &str,
    ) -> i64 {
        let mut rows = connection
            .query(
                "SELECT tokens_saved FROM projects WHERE path = ?1",
                tracedecay_runtime_core::db::engine::params![project_key],
            )
            .await
            .unwrap();
        rows.next().await.unwrap().unwrap().get::<i64>(0).unwrap()
    }

    let harness = RegisteredGlobalDbHarness::open("deferred-read-snapshot").await;
    let db = &harness.registered;
    let project = harness.storage_root().join("snapshot-project");
    let project_key = project.to_string_lossy().into_owned();
    db.writer_connection()
        .unwrap()
        .execute(
            "INSERT INTO projects(path, tokens_saved) VALUES (?1, 1)",
            tracedecay_runtime_core::db::engine::params![project_key.as_str()],
        )
        .await
        .unwrap();

    let snapshot = db.read_snapshot().await.unwrap();
    assert_eq!(read_tokens(&snapshot, &project_key).await, 1);

    db.writer_connection()
        .unwrap()
        .execute(
            "UPDATE projects SET tokens_saved = 2 WHERE path = ?1",
            tracedecay_runtime_core::db::engine::params![project_key.as_str()],
        )
        .await
        .unwrap();

    assert_eq!(read_tokens(&snapshot, &project_key).await, 1);
    let fresh = db.read_snapshot().await.unwrap();
    assert_eq!(read_tokens(&fresh, &project_key).await, 2);
}

#[tokio::test]
async fn retained_registered_database_rejects_new_writer_after_scope_drop() {
    let mut harness = RegisteredGlobalDbHarness::open("retained-registered-writer").await;
    let db = harness.registered.clone();
    harness.revoke();

    let error = match db.writer_connection() {
        Ok(_) => panic!("retained database outlived daemon write authority"),
        Err(error) => error,
    };
    assert!(error.to_string().contains("active daemon"), "{error}");
    assert!(!table_exists(&db, "stale_retained_writer").await);
}

#[tokio::test]
async fn issued_registered_writer_rejects_autocommit_after_scope_drop() {
    let mut harness = RegisteredGlobalDbHarness::open("issued-registered-writer").await;
    let db = harness.registered.clone();
    let writer = db.writer_connection().expect("acquire registered writer");
    harness.revoke();

    let error = writer
        .execute(
            "CREATE TABLE stale_daemon_writer_must_not_persist (value INTEGER)",
            (),
        )
        .await
        .expect_err("issued writer outlived daemon write authority");
    assert!(error.to_string().contains("active daemon"), "{error}");
    assert!(
        !table_exists(&db, "stale_daemon_writer_must_not_persist").await,
        "rejected autocommit write persisted"
    );
}

#[tokio::test]
async fn begun_registered_transaction_rolls_back_when_scope_drops_before_commit() {
    let mut harness = RegisteredGlobalDbHarness::open("begun-registered-transaction").await;
    let db = harness.registered.clone();
    let transaction = db.begin_write_transaction().await.unwrap();
    transaction
        .execute(
            "CREATE TABLE stale_daemon_transaction_must_not_persist (value INTEGER)",
            (),
        )
        .await
        .unwrap();
    harness.revoke();

    let error = transaction
        .commit()
        .await
        .expect_err("transaction commit did not recheck authority");
    assert!(error.to_string().contains("active daemon"), "{error}");
    assert!(
        !table_exists(&db, "stale_daemon_transaction_must_not_persist").await,
        "failed commit did not roll back staged writes"
    );
}

#[tokio::test]
async fn copied_transact_handle_cannot_write_after_scope_drop_inside_the_body() {
    use tracedecay_runtime_core::db::engine::Executor as _;
    let mut harness = RegisteredGlobalDbHarness::open("transact-copied-handle").await;
    let db = harness.registered.clone();
    let scope = std::sync::Arc::new(std::sync::Mutex::new(harness.take_scope()));

    let outcome = db
        .transact(async move |transaction| {
            transaction
                .execute(
                    "CREATE TABLE transact_written_before_revoke (value INTEGER)",
                    (),
                )
                .await?;
            let copy = transaction;
            drop(scope.lock().unwrap().take());
            copy.execute(
                "CREATE TABLE transact_written_after_revoke (value INTEGER)",
                (),
            )
            .await?;
            Ok::<_, tracedecay_runtime_core::db::engine::Error>(())
        })
        .await
        .expect("job transport");

    let error = outcome.expect_err("copied handle wrote after the scope ended");
    assert!(error.to_string().contains("active daemon"), "{error}");
    assert!(!table_exists(&db, "transact_written_after_revoke").await);
    assert!(
        !table_exists(&db, "transact_written_before_revoke").await,
        "refused body did not roll back"
    );
}

#[tokio::test]
async fn transact_rolls_back_when_scope_ends_before_commit() {
    use tracedecay_runtime_core::db::engine::Executor as _;
    let mut harness = RegisteredGlobalDbHarness::open("transact-commit-check").await;
    let db = harness.registered.clone();
    let scope = std::sync::Arc::new(std::sync::Mutex::new(harness.take_scope()));

    let error = db
        .transact(async move |transaction| {
            transaction
                .execute(
                    "CREATE TABLE transact_staged_before_commit (value INTEGER)",
                    (),
                )
                .await?;
            drop(scope.lock().unwrap().take());
            Ok::<_, tracedecay_runtime_core::db::engine::Error>(())
        })
        .await
        .expect_err("transact committed after the scope ended");

    assert!(error.to_string().contains("active daemon"), "{error}");
    assert!(
        !table_exists(&db, "transact_staged_before_commit").await,
        "failed commit did not roll back staged writes"
    );
}

#[tokio::test]
async fn transact_or_rollback_keeps_an_early_value_but_never_a_commit() {
    use crate::registered::JobExit;
    use tracedecay_runtime_core::db::engine::Executor as _;
    let harness = RegisteredGlobalDbHarness::open("transact-or-rollback-exits").await;
    let db = harness.registered.clone();

    let replayed = db
        .transact_or_rollback(
            |error| error.to_string(),
            async move |transaction| {
                transaction
                    .execute("CREATE TABLE job_exit_rolled_back (value INTEGER)", ())
                    .await
                    .map_err(|error| error.to_string())?;
                Err::<u32, _>(JobExit::Rollback(7))
            },
        )
        .await;
    assert_eq!(replayed, Ok(7));
    assert!(
        !table_exists(&db, "job_exit_rolled_back").await,
        "an early exit left its writes behind"
    );

    let failed = db
        .transact_or_rollback(
            |error| error.to_string(),
            async move |transaction| {
                transaction
                    .execute("CREATE TABLE job_exit_failed (value INTEGER)", ())
                    .await
                    .map_err(|error| error.to_string())?;
                Err::<u32, _>(JobExit::Fail("body failed".to_owned()))
            },
        )
        .await;
    assert_eq!(failed, Err("body failed".to_owned()));
    assert!(!table_exists(&db, "job_exit_failed").await);
}

#[tokio::test]
async fn transact_or_wraps_a_scope_that_ended_mid_body_and_rolls_back() {
    use tracedecay_runtime_core::db::engine::Executor as _;
    let mut harness = RegisteredGlobalDbHarness::open("transact-or-scope-end").await;
    let db = harness.registered.clone();
    let scope = std::sync::Arc::new(std::sync::Mutex::new(harness.take_scope()));

    let error = db
        .transact_or(
            |error| format!("wrapped: {error}"),
            async move |transaction| {
                transaction
                    .execute("CREATE TABLE transact_or_staged (value INTEGER)", ())
                    .await
                    .map_err(|error| error.to_string())?;
                drop(scope.lock().unwrap().take());
                Ok::<_, String>(())
            },
        )
        .await
        .expect_err("transact_or committed after the scope ended");

    assert!(error.starts_with("wrapped: "), "{error}");
    assert!(error.contains("active daemon"), "{error}");
    assert!(
        !table_exists(&db, "transact_or_staged").await,
        "scope loss did not roll the job back"
    );
}

#[tokio::test]
async fn converted_write_is_refused_without_a_write_scope() {
    let mut harness = RegisteredGlobalDbHarness::open("converted-write-no-scope").await;
    let db = harness.registered.clone();
    harness.revoke();

    let error = db
        .try_record_savings("/project", "tool", 10, 4, 1)
        .await
        .expect_err("a converted write ran without a write scope");

    assert!(error.to_string().contains("active daemon"), "{error}");
    assert_eq!(row_count(&db, "savings_ledger").await, 0);
}

#[tokio::test]
async fn begun_registered_transaction_can_roll_back_after_scope_drop() {
    let mut harness = RegisteredGlobalDbHarness::open("registered-rollback").await;
    let db = harness.registered.clone();
    let transaction = db.begin_write_transaction().await.unwrap();
    transaction
        .execute(
            "CREATE TABLE rolled_back_daemon_transaction (value INTEGER)",
            (),
        )
        .await
        .unwrap();
    harness.revoke();

    transaction
        .rollback()
        .await
        .expect("rollback must remain allowed after authority loss");
    assert!(!table_exists(&db, "rolled_back_daemon_transaction").await);
}

#[cfg(unix)]
#[tokio::test]
async fn registered_runtime_rejects_database_file_replacement() {
    let harness = RegisteredGlobalDbHarness::open("database-file-replacement").await;
    let db_path = harness.registered.db_path().to_path_buf();
    let replaced_path = db_path.with_extension("replaced");
    std::fs::rename(&db_path, &replaced_path).unwrap();
    std::fs::File::create(&db_path).unwrap();

    let error = harness
        .registered
        .writer_connection()
        .unwrap()
        .execute("CREATE TABLE replacement_write (value INTEGER)", ())
        .await
        .expect_err("registered runtime followed a replaced database path");
    assert!(
        error.to_string().contains("identity changed")
            || error.to_string().contains("file identity"),
        "{error}"
    );
    assert_eq!(std::fs::metadata(&db_path).unwrap().len(), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn registered_runtime_does_not_recreate_a_missing_database() {
    let harness = RegisteredGlobalDbHarness::open("missing-database-no-create").await;
    let db_path = harness.registered.db_path().to_path_buf();
    let moved_path = db_path.with_extension("moved");
    std::fs::rename(&db_path, &moved_path).unwrap();
    assert!(!db_path.exists());

    let error = harness
        .registered
        .writer_connection()
        .unwrap()
        .execute("CREATE TABLE forbidden_recreated_store (value INTEGER)", ())
        .await
        .expect_err("registered runtime recreated a missing database");
    assert!(
        error.to_string().contains("identity")
            || error.to_string().contains("verify")
            || error.to_string().contains("database file"),
        "{error}"
    );
    assert!(
        !db_path.exists(),
        "failed write recreated the database path"
    );
}

#[tokio::test]
async fn savings_response_estimates_include_zero_savings_and_keep_scope() {
    let harness = RegisteredGlobalDbHarness::open("savings-response-estimates").await;
    let database = &harness.registered;
    let day = 86_400;
    for (project, tool, before, after, timestamp) in [
        ("/project", "tracedecay_context", 1_000, 100, day),
        ("/project", "tracedecay_hook_runtime", 0, 500, day + 1),
        ("/project", "tracedecay_context", 100, 200, day * 2),
        ("/other", "tracedecay_context", 1_000, 50, day * 2),
    ] {
        database
            .try_record_savings(project, tool, before, after, timestamp)
            .await
            .unwrap();
    }

    let total = database.sum_savings(Some("/project"), 0).await.unwrap();
    assert_eq!(
        (total.saved_tokens, total.response_tokens, total.calls),
        (900, 800, 3)
    );
    let recent = database.sum_savings(None, day * 2).await.unwrap();
    assert_eq!(
        (recent.saved_tokens, recent.response_tokens, recent.calls),
        (950, 250, 2)
    );

    let history = database.savings_history(Some("/project"), 0).await.unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(
        (
            history[0].day,
            history[0].saved_tokens,
            history[0].response_tokens,
            history[0].calls
        ),
        (day * 2, 0, 200, 1)
    );
    assert_eq!(
        (
            history[1].day,
            history[1].saved_tokens,
            history[1].response_tokens,
            history[1].calls
        ),
        (day, 900, 600, 2)
    );
    let filtered = database
        .savings_history(Some("/project"), day * 2)
        .await
        .unwrap();
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].response_tokens, 200);

    let (all, watermark) = database
        .savings_totals_with_watermark(None, 0)
        .await
        .unwrap();
    assert_eq!(
        (all.saved_tokens, all.response_tokens, all.calls),
        (1_850, 850, 4)
    );
    assert_eq!(
        watermark, 4,
        "response totals must not replace the receipt watermark"
    );

    let empty = database.sum_savings(Some("/absent"), 0).await.unwrap();
    assert_eq!(
        (empty.saved_tokens, empty.response_tokens, empty.calls),
        (0, 0, 0)
    );
    assert!(
        database
            .savings_history(Some("/absent"), 0)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn savings_ledger_refuses_unrepresentable_token_counts() {
    let harness = RegisteredGlobalDbHarness::open("savings-ledger-token-encoding").await;
    let database = &harness.registered;
    let out_of_range = i64::MAX as u64 + 1;

    for (before, after) in [
        (out_of_range, 0),
        (0, out_of_range),
        (u64::MAX, 3),
        (3, u64::MAX),
    ] {
        let error = database
            .try_record_savings("/project", "tool", before, after, 1)
            .await
            .expect_err("unrepresentable token count must be refused");
        assert!(
            error.to_string().contains("encode savings ledger"),
            "unexpected refusal: {error}"
        );
    }
    assert_eq!(
        row_count(database, "savings_ledger").await,
        0,
        "a rejected count must not append a corrupted or partial row"
    );

    database
        .try_record_savings("/project", "tool", i64::MAX as u64, 0, 1)
        .await
        .expect("the largest representable count must be accepted");
    let total = database
        .sum_savings(Some("/project"), 0)
        .await
        .expect("read the committed savings row");
    assert_eq!(total.saved_tokens, i64::MAX as u64);
    assert_eq!(total.calls, 1);
}

#[tokio::test]
async fn project_token_projection_rejects_unrepresentable_totals() {
    let harness = RegisteredGlobalDbHarness::open("project-tokens-overflow").await;
    let project = std::path::Path::new("/tmp/tracedecay-project-token-overflow");
    harness
        .registered
        .try_upsert_project_tokens(project, 42)
        .await
        .unwrap();
    assert!(
        harness
            .registered
            .try_upsert_project_tokens(project, u64::MAX)
            .await
            .is_err()
    );
    assert_eq!(
        harness.registered.try_get_project_tokens(project).await,
        Ok(42)
    );
    let absent = std::path::Path::new("/tmp/tracedecay-unrepresentable-project-tokens");
    assert!(
        harness
            .registered
            .try_upsert_project_tokens(absent, u64::MAX)
            .await
            .is_err()
    );
    assert_eq!(
        harness.registered.try_get_project_tokens(absent).await,
        Ok(0)
    );
}

#[tokio::test]
async fn project_tokens_separate_a_genuine_zero_from_a_failed_read() {
    let harness = RegisteredGlobalDbHarness::open("project-tokens-failed-read").await;
    let project = std::path::Path::new("/tmp/tracedecay-project-tokens");
    let unregistered = std::path::Path::new("/tmp/tracedecay-never-registered");
    harness
        .registered
        .try_upsert_project_tokens(project, 4_242)
        .await
        .expect("seed project token total");

    assert_eq!(
        harness.registered.try_get_project_tokens(project).await,
        Ok(4_242)
    );
    assert_eq!(
        harness
            .registered
            .try_get_project_tokens(unregistered)
            .await,
        Ok(0),
        "a project with no registry row has genuinely saved nothing"
    );

    // A stored total that cannot be a token count is a corrupt row, not a zero.
    harness
        .registered
        .writer_connection()
        .unwrap()
        .execute_batch("UPDATE projects SET tokens_saved = -1")
        .await
        .unwrap();
    let error = harness
        .registered
        .try_get_project_tokens(project)
        .await
        .expect_err("a negative stored total must not be reported as a measurement");
    assert!(error.contains("cannot be negative"), "{error}");

    harness
        .registered
        .writer_connection()
        .unwrap()
        .execute_batch("DROP TABLE projects")
        .await
        .unwrap();
    let error = harness
        .registered
        .try_get_project_tokens(project)
        .await
        .expect_err("a failed query must not be reported as a token total");
    assert!(
        error.contains("failed to query project tokens saved"),
        "{error}"
    );
}

#[tokio::test]
async fn project_store_resolution_rejects_conflicting_common_dir_and_marker_identities() {
    let harness = RegisteredGlobalDbHarness::open("project-identity-conflict").await;
    let project = harness.storage_root().join("repo");
    let common_dir = harness.storage_root().join("git-common-dir");
    let common_dir_owner = harness.storage_root().join("common-dir-owner");
    let marker_owner = harness.storage_root().join("marker-owner");
    for path in [&project, &common_dir, &common_dir_owner, &marker_owner] {
        std::fs::create_dir_all(path).unwrap();
    }
    std::fs::create_dir_all(project.join(".git/objects")).unwrap();
    std::fs::create_dir_all(project.join(".git/refs/heads")).unwrap();
    std::fs::write(project.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    std::fs::write(
        project.join(".git/config"),
        "[core]\nrepositoryformatversion = 0\nbare = false\n",
    )
    .unwrap();

    harness
        .registered
        .upsert_code_project(
            "proj_common_dir",
            &common_dir_owner,
            Some(&common_dir),
            None,
            None,
        )
        .await
        .unwrap();
    harness
        .registered
        .upsert_code_project("proj_marker", &marker_owner, None, None, None)
        .await
        .unwrap();
    tracedecay_runtime_core::storage::write_repository_identity_marker(&project, "proj_marker")
        .unwrap();
    assert_eq!(
        harness
            .registered
            .project_ids_by_identity(&project, None)
            .await
            .unwrap(),
        Vec::<String>::new(),
        "a marker naming a project this profile holds no store for is not an identity"
    );
    harness
        .registered
        .upsert_store_instance(super::StoreInstanceUpsert {
            store_id: "store:proj_marker:profile_sharded".to_string(),
            project_id: "proj_marker".to_string(),
            store_kind: "code_project".to_string(),
            storage_mode: "profile_sharded".to_string(),
            store_relpath: "projects/proj_marker".to_string(),
            manifest_relpath: None,
            last_verified_at: None,
            last_write_at: None,
        })
        .await
        .unwrap();

    assert_eq!(
        harness
            .registered
            .project_ids_by_identity(&project, Some(&common_dir))
            .await
            .unwrap(),
        vec!["proj_common_dir".to_owned(), "proj_marker".to_owned()]
    );
    let error = harness
        .registered
        .resolve_project_store_by_identity(&project, Some(&common_dir))
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        tracedecay_domain::errors::TraceDecayError::ProjectRoute {
            reason_code,
            retryable: false,
            ..
        } if reason_code == "project_identity_conflict"
    ));
}
