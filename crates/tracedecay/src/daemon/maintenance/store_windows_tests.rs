use std::sync::Arc;

use tracedecay_domain::{FactOwnerV1, RetrievalAnchorId, UtcMicros};
use tracedecay_global_db::{RegisteredGlobalDb, RegisteredGlobalDbLeaseV1};
use tracedecay_maintenance::tick::{MaintenanceContinuation, MaintenanceTickOutcome};
use tracedecay_process_resources::background_cpu::ProcessBackgroundCpuV1;
use tracedecay_runtime_core::db::append_retrieval_anchor_disposition_on;
use tracedecay_runtime_core::db::engine::params;
use tracedecay_runtime_core::native_runtime;
use tracedecay_store::{
    AnchorDispositionReasonClassV1, AnchorDispositionStateV1, RetrievalAnchorDispositionRecordV1,
};

use super::{BranchStoreGcCadenceV1, MaintenanceCoordinator};

/// Durable evidence plus its real deletion ledger entry. The coordinator's
/// full pass must release these payloads through observation retention.
async fn seed_expired_observation(database: &RegisteredGlobalDb, label: &str) {
    let owner = FactOwnerV1::from(
        database
            .binding()
            .shard_id
            .scope
            .session_scope()
            .expect("mounted session scope"),
    );
    let owner_json = serde_json::to_string(&owner).expect("owner JSON");
    let receipt = format!("receipt.{label}");
    let anchor = RetrievalAnchorId::new(format!("anchor.{label}")).expect("anchor identity");
    let writer = database.writer_connection().expect("fixture writer");
    writer
        .execute(
            "INSERT INTO sanitization_receipts
             (receipt_id, sanitizer_version, payload_digest, receipt_json)
             VALUES (?1, 'fixture.v1', 'digest', '{}')",
            params![receipt.as_str()],
        )
        .await
        .expect("durable receipt");
    writer
        .execute(
            "INSERT INTO observations
             (observation_id, payload_digest, receipt_id, observation_json, committed_cursor_json)
             VALUES (?1, 'digest', ?2, '{\"body\":\"expired observation payload\"}', '{}')",
            params![label, receipt.as_str()],
        )
        .await
        .expect("durable observation");
    writer
        .execute(
            "INSERT INTO retrieval_anchors
             (anchor_id, anchor_json, owner_json, projection_generation)
             VALUES (?1, '{\"target\":\"expired evidence\"}', ?2, 'projection.retention-window')",
            params![anchor.as_str(), owner_json],
        )
        .await
        .expect("durable evidence anchor");
    writer
        .execute(
            "INSERT INTO observation_retrieval_anchors (observation_id, anchor_id)
             VALUES (?1, ?2)",
            params![label, anchor.as_str()],
        )
        .await
        .expect("observation binding");
    let transaction = database
        .begin_write_transaction()
        .await
        .expect("disposition transaction");
    append_retrieval_anchor_disposition_on(
        &transaction,
        &RetrievalAnchorDispositionRecordV1::new(
            format!("disposition.{label}"),
            anchor,
            owner,
            AnchorDispositionStateV1::Deleted,
            None,
            AnchorDispositionReasonClassV1::Retention,
            UtcMicros(1),
        )
        .expect("expired disposition"),
    )
    .await
    .expect("append expired disposition");
    transaction
        .commit()
        .await
        .expect("commit expired disposition");
}

async fn released(database: &RegisteredGlobalDb, label: &str) -> bool {
    let mut rows = database
        .read_connection()
        .query(
            "SELECT json_extract(observation_json, '$.__retention_released') = 'observation'
             FROM observations WHERE observation_id = ?1",
            params![label],
        )
        .await
        .expect("durable observation state");
    rows.next()
        .await
        .expect("observation row")
        .expect("seeded observation remains addressable")
        .get::<Option<i64>>(0)
        .expect("release marker")
        == Some(1)
}

async fn released_count(databases: &[RegisteredGlobalDbLeaseV1], label: &str) -> usize {
    let mut count = 0;
    for database in databases {
        count += usize::from(released(database, label).await);
    }
    count
}

#[test]
fn later_store_windows_run_their_full_pass_once_before_resuming_storage() {
    native_runtime::block_on(async {
        let temporary = tempfile::tempdir().expect("fixture root");
        let root = temporary.path().canonicalize().expect("canonical root");
        let profile_root = root.join("profile");
        let engine = crate::daemon::tests::test_daemon_engine_for_profile(&profile_root);
        let _scope = crate::daemon::tests::enter_test_daemon_database_scope(
            &profile_root,
            "store full-pass windows",
        );
        let administration = &engine.store_administration;
        let profile_database = administration
            .registered_profile_database()
            .await
            .expect("profile registry");
        let mut databases = vec![
            administration
                .registered_profile_session_database()
                .await
                .expect("profile sessions"),
        ];
        for ordinal in 0..8 {
            let project_root = root.join(format!("project-{ordinal}"));
            std::fs::create_dir_all(&project_root).expect("project root");
            let project = profile_database
                .upsert_code_project(
                    &format!("project.retention-window-{ordinal}"),
                    &project_root,
                    None,
                    None,
                    None,
                )
                .await
                .expect("register exact project");
            let layout = tracedecay_runtime_core::storage::profile_sharded_layout(
                &project_root,
                &profile_root,
                &project.project_id,
            )
            .expect("canonical project layout");
            std::fs::create_dir_all(&layout.data_root).expect("project store root");
            tracedecay_runtime_core::storage::write_store_manifest(&layout)
                .expect("registered project manifest");
            databases.push(
                administration
                    .registered_project_session_database(&project_root, &layout)
                    .await
                    .expect("mount registered project sessions"),
            );
        }
        databases.sort_by(|left, right| left.db_path().cmp(right.db_path()));
        assert_eq!(
            administration
                .mounted_registered_session_databases()
                .await
                .len(),
            9
        );
        for database in &databases {
            seed_expired_observation(database, "initial").await;
        }
        // A real terminal backlog sustains the short cadence after the first
        // session window, so the tail and repeated visits use continuations.
        for ordinal in 0..33 {
            let signal_id = format!("signal.window-{ordinal:02}");
            databases[0]
                .append_github_stack_signal(
                    tracedecay_global_db::GitHubStackSignalRecordV1 {
                        project_id: "project.retention-window".to_owned(),
                        signal_id: signal_id.clone(),
                        scope_digest: "sha256:retention-window".to_owned(),
                        repository_id: "repository.retention-window".to_owned(),
                        watermark_id: "watermark.retention-window".to_owned(),
                        observed_at_micros: 100 + ordinal,
                        signal_json: "{\"payload\":\"expired settled delivery\"}".to_owned(),
                    },
                    vec!["actor.retention-window".to_owned()],
                )
                .await
                .expect("terminal signal");
            databases[0]
                .acknowledge_github_stack_host_delivery(
                    "project.retention-window",
                    &signal_id,
                    "actor.retention-window",
                )
                .await
                .expect("settle terminal signal");
        }
        let coordinator = MaintenanceCoordinator {
            background_cpu: Some(Arc::new(ProcessBackgroundCpuV1::new(
                std::num::NonZeroUsize::MIN,
            ))),
            ..MaintenanceCoordinator::default()
        };
        let mut retention = tracedecay_configuration::RetentionConfig::default();
        retention.session_lcm.enabled = false;
        retention.observation.enabled = true;
        retention.compaction = None;
        retention.orphan_store_gc_days = None;
        let tick = |continuation| {
            coordinator.run_tick(
                &profile_root,
                &profile_database,
                administration,
                &engine.invocation.code_index_schedulers,
                &retention,
                BranchStoreGcCadenceV1 { branch_gc_days: 30 },
                continuation,
                MaintenanceTickOutcome::Complete,
            )
        };
        let progress = MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention);
        assert_eq!(tick(None).await, progress);
        assert_eq!(
            released_count(&databases, "initial").await,
            0,
            "the first eight units are registered project inventories"
        );

        let handles = profile_root.join(super::RESPONSE_HANDLES_DIRECTORY);
        std::fs::create_dir_all(&handles).expect("profile cache sentinel");
        std::fs::write(handles.join("rh_000000000000000000000000.json"), b"{}")
            .expect("retired profile cache record");
        assert_eq!(tick(progress.continuation()).await, progress);
        assert_eq!(
            released_count(&databases, "initial").await,
            8,
            "the first session window performs eight full age passes on a continuation"
        );
        seed_expired_observation(&databases[0], "next-journey").await;

        let mut outcome = tick(progress.continuation()).await;
        assert_eq!(
            released_count(&databases, "initial").await,
            9,
            "the later session window must expire its own observations"
        );
        for _ in 0..8 {
            assert!(
                !released(&databases[0], "next-journey").await,
                "a store whose full pass succeeded must resume only bounded storage work"
            );
            assert!(
                handles.exists(),
                "store debt must not repeat profile-wide cleanup"
            );
            if outcome.is_complete() {
                break;
            }
            assert_eq!(outcome, progress);
            outcome = tick(outcome.continuation()).await;
        }
        assert_eq!(
            outcome,
            MaintenanceTickOutcome::Complete,
            "bounded terminal work and all store obligations must converge"
        );

        outcome = tick(outcome.continuation()).await;
        assert!(
            !handles.exists(),
            "a new full tick resumes profile-wide cleanup"
        );
        for _ in 0..8 {
            if outcome.is_complete() {
                break;
            }
            assert_eq!(outcome, progress);
            outcome = tick(outcome.continuation()).await;
        }
        assert_eq!(outcome, MaintenanceTickOutcome::Complete);
        assert!(
            released(&databases[0], "next-journey").await,
            "a new journey renews every store's full pass regardless of its window"
        );
        coordinator.shutdown().await;
        drop((databases, profile_database));
        let shutdown = engine.shutdown_all().await;
        assert!(shutdown.background.unfinished().is_empty(), "{shutdown:?}");
    })
    .expect("native runtime");
}
