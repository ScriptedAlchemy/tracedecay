use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use tempfile::TempDir;
use tracedecay_domain::UtcMicros;
use tracedecay_domain::errors::TraceDecayError;
use tracedecay_graph_db::{
    GraphDbError, GraphGenerationId, GraphGenerationManifest, GraphIdempotencyKey, GraphNamespace,
    GraphProjectionId, GraphProjectionIdentity, GraphWatermark, SourceGeneration,
    VerifiedGraphSnapshot,
};
use tracedecay_store::{
    FactReadControl, GraphGenerationIdV1, GraphNamespaceV1, GraphProjectionIdV1,
    GraphProjectionIdentityV1, GraphPublicationIdempotencyKeyV1, GraphPublicationKeyV1,
    GraphPublicationOperationContextV1, GraphPublicationReplayPageRequestV1,
    GraphPublicationRetiredCleanupPageRequestV1, GraphPublicationStoreV1,
    GraphReplayAppendOutcomeV1, ProjectId, RuntimeCancellationIdV1, RuntimeCancellationIdentityV1,
    RuntimeDeadlineIdV1, RuntimeDeadlineV1, RuntimeInterruptionV1, RuntimeRequestControlV1,
    RuntimeRequestProbeV1, StoreShardIdV1, StoreShardScopeV1,
};

use super::DaemonSessionRuntimeRegistryV1;
use super::code_graph::inline_graph_publication_input_digest;
use tracedecay_daemon_identity::profile_identity;
use tracedecay_global_db::{RegisteredGlobalDbLeaseV1, VerifiedGraphRuntimePortV1};
use tracedecay_runtime_core::db::DatabaseAccessMode;

mod concurrency;
mod mount_scope;

struct ContractFixture {
    registry: DaemonSessionRuntimeRegistryV1,
    _database_scope: tracedecay_runtime_core::db::DaemonDatabaseScope,
    root: PathBuf,
    _temp: TempDir,
}

impl ContractFixture {
    async fn new(label: &str) -> Self {
        let temp = TempDir::new().expect("contract fixture root");
        let profile_root = temp.path().join("profile");
        let identity =
            profile_identity::load_or_create(&profile_root).expect("profile identity authority");
        let database_scope =
            tracedecay_runtime_core::db::enter_daemon_database_scope(&profile_root, 29, label)
                .expect("daemon database scope");
        let registry = DaemonSessionRuntimeRegistryV1::open(identity)
            .await
            .expect("daemon session runtime registry");
        Self {
            registry,
            _database_scope: database_scope,
            root: temp.path().to_path_buf(),
            _temp: temp,
        }
    }

    fn project_roots(&self, project_id: &ProjectId) -> Vec<PathBuf> {
        vec![
            self.root.join(format!("{}-primary", project_id.as_str())),
            self.root.join(format!("{}-linked", project_id.as_str())),
        ]
    }

    /// Mounts the project memory database (waiting for its graph runtime to
    /// activate) and then the project sessions database. The registry binds
    /// the activated memory graph to the live session lease during this
    /// mount; no caller-side bind choreography is required.
    async fn mount_project(
        &self,
        project_id: &ProjectId,
    ) -> (
        Arc<tracedecay_runtime_core::db::Database>,
        RegisteredGlobalDbLeaseV1,
    ) {
        let roots = self.project_roots(project_id);
        for root in &roots {
            std::fs::create_dir_all(root).expect("worktree root");
            tracedecay_runtime_core::storage::pin_fixture_repository_identity(
                root,
                project_id.as_str(),
            )
            .expect("project enrollment");
        }
        let project_database = self
            .registry
            .project_memory(project_id.clone(), roots.clone())
            .await
            .expect("project graph database");
        drop(await_mounted_graph_operation(&project_database).await);
        let sessions = self
            .registry
            .project_sessions(project_id.clone(), roots)
            .await
            .expect("project sessions database");
        (project_database, sessions)
    }
}

#[tokio::test]
async fn mounted_project_memory_read_issues_a_read_only_lease() {
    let fixture = ContractFixture::new("mounted-memory-read").await;
    let project_id = project_id("mounted-memory-read");
    let (_database, _sessions) = fixture.mount_project(&project_id).await;
    let read = fixture
        .registry
        .mounted_project_memory(&project_id, DatabaseAccessMode::ReadOnly)
        .expect("read lease");
    assert!(!read.is_writable());
    let write = fixture
        .registry
        .mounted_project_memory(&project_id, DatabaseAccessMode::ReadWrite)
        .expect("write lease");
    assert!(write.is_writable());
}

fn project_id(label: &str) -> ProjectId {
    ProjectId::new(format!("project.graph-port-contract.{label}")).expect("project id")
}

fn projection(label: &str) -> GraphProjectionIdentity {
    GraphProjectionIdentity::new(
        GraphNamespace::new("project").expect("graph namespace"),
        GraphProjectionId::new(format!("projection.{label}")).expect("projection id"),
    )
}

fn manifest(
    projection: &GraphProjectionIdentity,
    generation: &str,
    watermark: &str,
) -> GraphGenerationManifest {
    GraphGenerationManifest::new(
        projection.clone(),
        GraphGenerationId::new(format!("generation.{generation}")).expect("generation id"),
        SourceGeneration::new(format!("source.{generation}")).expect("source generation"),
        GraphWatermark::new(format!("watermark.{watermark}")).expect("graph watermark"),
        Vec::new(),
        Vec::new(),
        Vec::new(),
    )
    .expect("graph generation manifest")
}

fn key(label: &str) -> GraphIdempotencyKey {
    GraphIdempotencyKey::new(format!("publication.{label}")).expect("idempotency key")
}

#[tokio::test]
async fn multi_scope_startup_retains_graph_authorities_without_opening_engines() {
    let fixture = ContractFixture::new("lazy-startup").await;
    fixture
        .registry
        .profile_memory()
        .await
        .expect("profile memory authority");
    fixture
        .registry
        .profile_sessions()
        .await
        .expect("profile session authority");
    fixture
        .registry
        .settle_profile_session_graph()
        .await
        .expect("profile session graph attachment");

    let project_id = project_id("lazy-startup");
    let roots = fixture.project_roots(&project_id);
    for root in &roots {
        std::fs::create_dir_all(root).expect("worktree root");
        tracedecay_runtime_core::storage::pin_fixture_repository_identity(
            root,
            project_id.as_str(),
        )
        .expect("project enrollment");
    }
    let project_memory = fixture
        .registry
        .project_memory(project_id.clone(), roots.clone())
        .await
        .expect("project memory authority");
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while project_memory.memory_graph_runtime().is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("project memory graph authority attachment");
    fixture
        .registry
        .project_sessions(project_id.clone(), roots)
        .await
        .expect("project session authority");
    fixture
        .registry
        .settle_project_session_graph(&project_id)
        .await
        .expect("project session graph attachment");

    assert_eq!(
        fixture
            .registry
            .graph_registry
            .resident_engine_count()
            .expect("resident graph engine census"),
        0,
        "startup must retain lazy relation-graph authorities without replaying Grafeo"
    );
}

fn cancellation(cancelled: bool) -> Arc<AtomicBool> {
    Arc::new(AtomicBool::new(cancelled))
}

fn publish_through_trait(
    port: &dyn VerifiedGraphRuntimePortV1,
    manifest: &GraphGenerationManifest,
    idempotency_key: GraphIdempotencyKey,
    cancelled: bool,
) -> Result<VerifiedGraphSnapshot, GraphDbError> {
    port.publish_verified_manifest(manifest, idempotency_key, cancellation(cancelled))
}

fn reconcile_through_trait(
    port: &dyn VerifiedGraphRuntimePortV1,
    manifest: &GraphGenerationManifest,
    idempotency_key: GraphIdempotencyKey,
) -> Result<VerifiedGraphSnapshot, GraphDbError> {
    port.reconcile_verified_manifest(manifest, idempotency_key)
}

fn snapshot_through_trait(
    port: &dyn VerifiedGraphRuntimePortV1,
    projection: &GraphProjectionIdentity,
) -> Result<Option<VerifiedGraphSnapshot>, GraphDbError> {
    port.verified_snapshot(projection, FactReadControl::new(Arc::new(|| false)))
}

fn mounted_graph_operation(
    database: &tracedecay_runtime_core::db::Database,
) -> tracedecay_runtime_core::db::MemoryGraphRuntimeOperationV1 {
    database
        .issue_memory_graph_runtime_operation()
        .expect("mounted database issues one graph operation")
}

async fn await_mounted_graph_operation(
    database: &tracedecay_runtime_core::db::Database,
) -> tracedecay_runtime_core::db::MemoryGraphRuntimeOperationV1 {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            match database.issue_memory_graph_runtime_operation() {
                Ok(operation) => break operation,
                Err(
                    tracedecay_runtime_core::db::MemoryGraphRuntimeOperationErrorV1::Unbound
                    | tracedecay_runtime_core::db::MemoryGraphRuntimeOperationErrorV1::Unavailable,
                ) => {
                    tokio::task::yield_now().await;
                }
                Err(error) => panic!("memory graph attachment failed: {error:?}"),
            }
        }
    })
    .await
    .expect("memory graph attachment becomes available")
}

fn publish_through_database(
    database: &tracedecay_runtime_core::db::Database,
    manifest: &GraphGenerationManifest,
    idempotency_key: GraphIdempotencyKey,
    cancelled: bool,
) -> Result<VerifiedGraphSnapshot, GraphDbError> {
    let operation = mounted_graph_operation(database);
    publish_through_trait(operation.runtime(), manifest, idempotency_key, cancelled)
}

fn reconcile_through_database(
    database: &tracedecay_runtime_core::db::Database,
    manifest: &GraphGenerationManifest,
    idempotency_key: GraphIdempotencyKey,
) -> Result<VerifiedGraphSnapshot, GraphDbError> {
    let operation = mounted_graph_operation(database);
    reconcile_through_trait(operation.runtime(), manifest, idempotency_key)
}

fn snapshot_through_database(
    database: &tracedecay_runtime_core::db::Database,
    projection: &GraphProjectionIdentity,
) -> Result<Option<VerifiedGraphSnapshot>, GraphDbError> {
    let operation = mounted_graph_operation(database);
    snapshot_through_trait(operation.runtime(), projection)
}

/// Mounting installs the project graph binding: the registry binds the
/// activated memory graph to the live session lease during mount and on late
/// attachment, and daemon composition unconditionally binds the
/// deferred-activation route. Whichever route arrives first wins the single
/// binding cell, so every later rebind of the same runtime, resolved or
/// deferred, must stay an idempotent no-op instead of a conflict, and the
/// installed route must resolve to the mounted runtime rather than
/// merely exist.
#[tokio::test]
async fn mount_installs_the_project_graph_binding_and_rebinds_stay_idempotent() {
    let fixture = ContractFixture::new("binding").await;
    let project_id = project_id("binding");
    let (project_database, sessions) = fixture.mount_project(&project_id).await;

    let resolved = project_database
        .memory_graph_runtime()
        .expect("database-issued weak graph proxy");
    let bound = sessions
        .project_graph_runtime()
        .expect("mount binds the project graph to the live session lease");
    assert_eq!(
        bound.relational_binding(),
        project_database.registered_binding()
    );
    assert_eq!(
        bound.relational_verified_locator(),
        project_database.registered_verified_locator()
    );
    assert!(bound.shares_runtime_with(&resolved));
    // The installed route reaches the activated runtime: a never-published
    // projection answers the typed empty start, not the deferred route's
    // pre-activation unavailability.
    assert!(matches!(
        snapshot_through_trait(bound, &projection("binding")),
        Ok(None)
    ));

    assert!(
        sessions
            .bind_project_graph_runtime(resolved.clone())
            .is_ok(),
        "rebinding the resolved route of the bound runtime is idempotent"
    );
    assert!(
        sessions
            .bind_project_graph_runtime(project_database.deferred_memory_graph_runtime())
            .is_ok(),
        "rebinding the deferred-activation route of the bound runtime is idempotent"
    );

    let first = mounted_graph_operation(&project_database);
    let second = mounted_graph_operation(&project_database);
    for operation in [&first, &second] {
        assert_eq!(
            operation.runtime().relational_binding(),
            project_database.registered_binding()
        );
        assert_eq!(
            operation.runtime().relational_verified_locator(),
            project_database.registered_verified_locator()
        );
    }
    let retained = sessions
        .project_graph_runtime()
        .expect("bound graph proxy remains available");
    assert!(retained.shares_runtime_with(&resolved));
    assert_eq!(retained.relational_binding(), resolved.relational_binding());
    assert_eq!(
        retained.relational_verified_locator(),
        resolved.relational_verified_locator()
    );
}

#[tokio::test]
async fn graph_settlement_binds_sessions_before_background_binder_resumes() {
    let fixture = ContractFixture::new("settlement-binding").await;
    let project_id = project_id("settlement-binding");
    let roots = fixture.project_roots(&project_id);
    for root in &roots {
        std::fs::create_dir_all(root).expect("worktree root");
        tracedecay_runtime_core::storage::pin_fixture_repository_identity(
            root,
            project_id.as_str(),
        )
        .expect("project enrollment");
    }
    // Mount sessions first so the background opener owns the initial bind.
    let sessions = fixture
        .registry
        .project_sessions(project_id.clone(), roots.clone())
        .await
        .expect("project sessions owner");
    let gate = fixture.registry.block_memory_graph_binding_for_test();
    let memory = fixture
        .registry
        .project_memory(project_id.clone(), roots)
        .await
        .expect("project memory owner");
    tokio::time::timeout(std::time::Duration::from_mins(1), gate.wait_until_blocked())
        .await
        .expect("memory opener reaches the post-settlement hold");
    assert!(
        sessions.project_graph_runtime().is_none(),
        "the background binder must remain held"
    );
    fixture
        .registry
        .settle_project_memory_graph(&project_id)
        .await
        .expect("settled graph binds the exact session authority");
    let bound = sessions
        .project_graph_runtime()
        .expect("settlement must publish the exact graph port");
    let resolved = memory.memory_graph_runtime().expect("activated graph port");
    assert!(bound.shares_runtime_with(&resolved));
    gate.release();
}

#[tokio::test]
async fn memory_graph_operations_remain_isolated_by_exact_relational_identity() {
    let fixture = ContractFixture::new("memory-binding").await;
    let first_id = project_id("memory-binding-first");
    let second_id = project_id("memory-binding-second");
    let (first_database, first_sessions) = fixture.mount_project(&first_id).await;
    let (second_database, _) = fixture.mount_project(&second_id).await;
    let first = mounted_graph_operation(&first_database);
    let second = mounted_graph_operation(&second_database);
    assert_ne!(
        first.runtime().relational_binding(),
        second.runtime().relational_binding()
    );
    assert_ne!(
        first.runtime().relational_verified_locator(),
        second.runtime().relational_verified_locator()
    );
    let second_proxy = second_database
        .memory_graph_runtime()
        .expect("second project graph proxy");
    assert!(
        first_sessions
            .bind_project_graph_runtime(second_proxy)
            .is_err(),
        "a second project's proxy cannot bind to this session database"
    );

    let profile_database = fixture
        .registry
        .profile_memory()
        .await
        .expect("profile memory database");
    let profile = await_mounted_graph_operation(&profile_database).await;
    assert_ne!(
        first.runtime().relational_binding(),
        profile.runtime().relational_binding()
    );
    assert_ne!(
        first.runtime().relational_verified_locator(),
        profile.runtime().relational_verified_locator()
    );
    let profile_proxy = profile_database
        .memory_graph_runtime()
        .expect("profile graph proxy");
    assert!(
        first_sessions
            .bind_project_graph_runtime(profile_proxy)
            .is_err(),
        "a profile proxy cannot bind to a project session database"
    );

    let own_proxy = first_database
        .memory_graph_runtime()
        .expect("first project graph proxy");
    assert!(first_sessions.bind_project_graph_runtime(own_proxy).is_ok());
}

#[tokio::test]
async fn read_only_memory_database_rejects_a_writer_graph_runtime() {
    let fixture = ContractFixture::new("read-only-binding").await;
    let project_id = project_id("read-only-binding");
    let (database, _sessions) = fixture.mount_project(&project_id).await;
    let projection = projection("read-only-binding");
    let manifest = manifest(&projection, "read-only-binding", "1");
    let initial = publish_through_database(&database, &manifest, key("read-only-binding"), false)
        .expect("initial writer publication");
    let read_only = fixture
        .registry
        .project_memory_read_only(project_id.clone(), fixture.project_roots(&project_id))
        .await
        .expect("read-only project memory database");

    assert!(!read_only.is_writable());
    assert!(matches!(
        read_only.issue_memory_graph_runtime_operation(),
        Err(tracedecay_runtime_core::db::MemoryGraphRuntimeOperationErrorV1::Unbound)
    ));
    let retained = snapshot_through_database(&database, &projection)
        .expect("verified snapshot after rejected read-only bind")
        .expect("initial verified head");
    assert_eq!(retained.verified_head(), initial.verified_head());
}

#[tokio::test]
async fn read_only_open_does_not_publish_a_project_memory_owner() {
    let temp = TempDir::new().expect("read-only owner isolation root");
    let profile_root = temp.path().join("profile");
    let identity = profile_identity::load_or_create(&profile_root).expect("profile identity");
    let project_id = project_id("ro-open-no-publish");
    let project_root = temp.path().join("served");
    std::fs::create_dir_all(&project_root).expect("project root");
    tracedecay_runtime_core::storage::pin_fixture_repository_identity(
        &project_root,
        project_id.as_str(),
    )
    .expect("project enrollment");

    let seed_scope =
        tracedecay_runtime_core::db::enter_daemon_database_scope(&profile_root, 41, "ro-seed")
            .expect("seed database scope");
    let seed = DaemonSessionRuntimeRegistryV1::open(identity.clone())
        .await
        .expect("seed registry");
    let _seeded = seed
        .project_memory(project_id.clone(), [project_root.clone()])
        .await
        .expect("seed writable memory");
    seed.shutdown_memory_graph_reconciliation_tasks()
        .await
        .expect("join seed graph reconciliation");
    drop((seed, seed_scope));

    let reopen_scope =
        tracedecay_runtime_core::db::enter_daemon_database_scope(&profile_root, 42, "ro-reopen")
            .expect("reopened database scope");
    let reopened = DaemonSessionRuntimeRegistryV1::open(identity.clone())
        .await
        .expect("reopened registry");
    let read_only = reopened
        .project_memory_read_only(project_id.clone(), [project_root.clone()])
        .await
        .expect("cross-project read-only open");
    assert!(!read_only.is_writable());
    assert!(
        !reopened.project_has_ready_memory_owner(&project_id),
        "read-only open must not publish a registry owner"
    );
    assert!(
        reopened
            .mounted_project_memory(&project_id, DatabaseAccessMode::ReadOnly)
            .is_err(),
        "read-only open must not install a mounted memory owner"
    );
    drop((read_only, reopened, reopen_scope));

    let _later_scope =
        tracedecay_runtime_core::db::enter_daemon_database_scope(&profile_root, 43, "ro-later")
            .expect("later database scope");
    let later = DaemonSessionRuntimeRegistryV1::open(identity)
        .await
        .expect("later registry");
    let writable = later
        .project_memory(project_id, [project_root])
        .await
        .expect("subsequent writable mount");
    assert!(
        writable.is_writable(),
        "project_memory must not inherit a read-only owner from a prior read-only open"
    );
}

#[tokio::test]
async fn bound_verified_port_does_not_retain_the_database_facade() {
    let fixture = ContractFixture::new("no-database-cycle").await;
    let project_id = project_id("no-database-cycle");
    let (database, _sessions) = fixture.mount_project(&project_id).await;
    let weak_database = Arc::downgrade(&database);
    {
        let operation = mounted_graph_operation(&database);
        assert!(matches!(
            &operation.runtime().relational_binding().shard_id.scope,
            StoreShardScopeV1::Project {
                project_id: bound_project,
            } if bound_project == &project_id
        ));
    }
    database
        .memory_graph_reconciliation_task_owner()
        .expect("bound graph runtime task owner")
        .shutdown()
        .await
        .expect("join initial reconciliation task");

    drop((database, fixture));

    assert!(weak_database.upgrade().is_none());
}

#[tokio::test]
async fn publish_denies_pre_cancel_without_consuming_the_publication() {
    let fixture = ContractFixture::new("pre-cancel").await;
    let project_id = project_id("pre-cancel");
    let (database, _sessions) = fixture.mount_project(&project_id).await;
    let projection = projection("pre-cancel");
    let manifest = manifest(&projection, "pre-cancel", "1");
    assert!(matches!(
        publish_through_database(&database, &manifest, key("pre-cancel"), true),
        Err(GraphDbError::Cancelled)
    ));
    let published = publish_through_database(&database, &manifest, key("pre-cancel"), false)
        .expect("cancelled attempt must not consume publication");
    assert_eq!(published.generation(), &manifest.generation);
}

#[tokio::test]
async fn exact_publication_replay_returns_the_same_verified_head() {
    let fixture = ContractFixture::new("exact-replay").await;
    let project_id = project_id("exact-replay");
    let (database, _sessions) = fixture.mount_project(&project_id).await;
    let projection = projection("exact-replay");
    let initial_manifest = manifest(&projection, "exact-replay", "1");
    let first = reconcile_through_database(&database, &initial_manifest, key("exact-replay"))
        .expect("initial lifecycle reconciliation");
    let replay = reconcile_through_database(&database, &initial_manifest, key("exact-replay"))
        .expect("exact lifecycle reconciliation replay");
    let changed = manifest(&projection, "exact-replay", "changed");

    assert_eq!(replay.projection(), first.projection());
    assert_eq!(replay.generation(), first.generation());
    assert_eq!(replay.verified_head(), first.verified_head());
    assert!(matches!(
        reconcile_through_database(&database, &changed, key("exact-replay")),
        Err(GraphDbError::Conflict { .. })
    ));
    let retained = snapshot_through_database(&database, &projection)
        .expect("verified snapshot after changed-input conflict")
        .expect("initial verified head remains available");
    assert_eq!(retained.verified_head(), first.verified_head());
}

#[tokio::test]
async fn stale_republication_conflicts_after_a_new_head_wins() {
    let fixture = ContractFixture::new("stale-republication").await;
    let project_id = project_id("stale-republication");
    let (database, _sessions) = fixture.mount_project(&project_id).await;
    let projection = projection("stale-republication");
    let first = manifest(&projection, "stale-first", "1");
    let second = manifest(&projection, "stale-second", "2");
    publish_through_database(&database, &first, key("stale-first"), false)
        .expect("first publication");
    publish_through_database(&database, &second, key("stale-second"), false)
        .expect("new head publication");

    assert!(matches!(
        publish_through_database(&database, &first, key("stale-first"), false),
        Err(GraphDbError::Conflict { .. })
    ));
}

/// A projection that has never published a verified head is a typed empty
/// start (`Ok(None)`), not an unavailability error. Treating it as retryable
/// unavailability wedged fresh projects in an endless ingest retry loop.
#[tokio::test]
async fn never_published_projection_is_a_typed_empty_snapshot() {
    let fixture = ContractFixture::new("missing-projection").await;
    let project_id = project_id("missing-projection");
    let (database, _sessions) = fixture.mount_project(&project_id).await;

    assert!(matches!(
        snapshot_through_database(&database, &projection("never-published")),
        Ok(None)
    ));
}

#[tokio::test]
async fn project_graph_publications_are_isolated_by_project_shard() {
    let fixture = ContractFixture::new("project-isolation").await;
    let first_id = project_id("isolation-first");
    let second_id = project_id("isolation-second");
    let (first_database, _first_sessions) = fixture.mount_project(&first_id).await;
    let (second_database, _second_sessions) = fixture.mount_project(&second_id).await;
    let projection = projection("project-isolation");
    let manifest = manifest(&projection, "project-isolation", "1");

    publish_through_database(&first_database, &manifest, key("project-isolation"), false)
        .expect("first project publication");

    // The second shard never published this projection, so it must observe
    // the typed empty start, never the first shard's head.
    assert!(matches!(
        snapshot_through_database(&second_database, &projection),
        Ok(None)
    ));
}

#[tokio::test]
async fn exact_shard_retirement_leaves_sibling_live_and_remounts_fresh() {
    let fixture = ContractFixture::new("exact-shard-retirement").await;
    let session_sync =
        Arc::new(tracedecay_session_runtime::session_sync::DaemonSessionSyncService::default());
    fixture
        .registry
        .install_session_sync_service(&session_sync)
        .expect("install session sync lifecycle authority");
    let first_id = project_id("retire-first");
    let second_id = project_id("retire-second");
    let (first_database, first_sessions) = fixture.mount_project(&first_id).await;
    let (second_database, _second_sessions) = fixture.mount_project(&second_id).await;
    let first_projection = projection("retire-first");
    let second_projection = projection("retire-second");
    let first_manifest = manifest(&first_projection, "retire-first", "1");
    let second_manifest = manifest(&second_projection, "retire-second", "1");
    let first_shard = first_database.registered_binding().shard_id.clone();
    let first_proxy = first_database
        .memory_graph_runtime()
        .expect("first graph runtime proxy");
    drop(first_database);

    fixture
        .registry
        .retire_memory_graph_reconciliation_task(&first_shard)
        .await
        .expect("retire exact first-shard reconciliation owner");
    assert!(matches!(
        reconcile_through_trait(&first_proxy, &first_manifest, key("retire-first")),
        Err(GraphDbError::Cancelled)
    ));
    reconcile_through_database(&second_database, &second_manifest, key("retire-second"))
        .expect("sibling reconciliation remains live");

    drop(first_sessions);
    fixture
        .registry
        .retire_project_session_relation_graph(&first_id)
        .await
        .expect("retire the session owner bound to the first project memory graph");
    fixture
        .registry
        .retire_project_memory_graph(&first_id)
        .await
        .expect("retire the exact first project memory owner");
    fixture
        .registry
        .drop_project_runtime_caches(&first_id)
        .await;
    let (remounted, remounted_sessions) = fixture.mount_project(&first_id).await;
    let remounted_graph = remounted
        .memory_graph_runtime()
        .expect("remounted memory graph proxy");
    assert!(
        !remounted_graph.shares_runtime_with(&first_proxy),
        "remount must create a fresh memory graph lifecycle"
    );
    assert!(
        remounted_sessions
            .project_graph_runtime()
            .expect("remount binds the fresh graph to its session owner")
            .shares_runtime_with(&remounted_graph),
        "remounted sessions must bind the exact fresh memory graph"
    );
    reconcile_through_database(&remounted, &first_manifest, key("retire-first-remounted"))
        .expect("remounted reconciliation lifecycle is fresh");
}

#[cfg(unix)]
#[tokio::test]
async fn exact_shard_retirement_closes_retained_graph_after_root_is_absent() {
    let fixture = ContractFixture::new("absent-root-retirement").await;
    let project_id = project_id("absent-root-retirement");
    let (database, _sessions) = fixture.mount_project(&project_id).await;
    let shard = database.registered_binding().shard_id.clone();
    let graph_manifest = manifest(
        &projection("absent-root-retirement"),
        "absent-root-retirement",
        "1",
    );

    std::fs::remove_dir_all(&fixture.root).expect("remove exact retained project store root");
    fixture
        .registry
        .retire_memory_graph_reconciliation_task(&shard)
        .await
        .expect("retained graph identity closes after its filesystem root is absent");

    assert!(matches!(
        reconcile_through_database(&database, &graph_manifest, key("absent-root-retirement")),
        Err(GraphDbError::Cancelled)
    ));
}

#[tokio::test]
async fn session_relation_close_refusal_restores_route_and_retry_closes_exact_graph() {
    let fixture = ContractFixture::new("session-relation-close-retry").await;
    let session_sync =
        Arc::new(tracedecay_session_runtime::session_sync::DaemonSessionSyncService::default());
    fixture
        .registry
        .install_session_sync_service(&session_sync)
        .expect("install session sync lifecycle authority");
    let project_id = project_id("session-relation-close-retry");
    let (_project_database, external_old_sessions) = fixture.mount_project(&project_id).await;
    let old_binding = external_old_sessions.binding().clone();

    let refusal = fixture
        .registry
        .retire_project_session_relation_graph(&project_id)
        .await
        .expect_err("external old session facade must refuse Store close");
    match refusal {
        TraceDecayError::Database { operation, message } => {
            assert_eq!(operation, "reserve project session Store retirement");
            assert!(
                message.contains("ClientLeases"),
                "unexpected close refusal: {message}"
            );
        }
        other => panic!("unexpected close refusal: {other:?}"),
    }

    let restored = fixture
        .registry
        .mounted_project_sessions(&project_id)
        .await
        .expect("close refusal restores a mounted ProjectSessions route");
    assert!(
        !external_old_sessions.shares_client_with(&restored),
        "restoration must not reinsert the facade that still leases the old Store client"
    );
    let (replay_binding, replay_path) = fixture
        .registry
        .remote_replay_transaction
        .target_descriptor(&project_id)
        .expect("close refusal restores the replay route");
    assert_eq!(replay_binding, *restored.binding());
    assert_eq!(replay_path, restored.db_path());
    assert_eq!(old_binding.shard_id, replay_binding.shard_id);
    fixture
        .registry
        .settle_project_session_graph_for_serving(&project_id)
        .await
        .expect("a refused close keeps the session relation graph serving");

    drop((external_old_sessions, restored));
    fixture
        .registry
        .retire_project_session_relation_graph(&project_id)
        .await
        .expect("retry closes the exact graph after the external owner drops");
    assert!(
        fixture
            .registry
            .mounted_project_sessions(&project_id)
            .await
            .is_none(),
        "successful retry removes the ProjectSessions route"
    );
    assert!(
        fixture
            .registry
            .remote_replay_transaction
            .target_descriptor(&project_id)
            .is_err(),
        "successful retry removes the replay route"
    );
}

#[tokio::test]
async fn detached_session_graph_store_close_refusal_restores_route_and_retry_closes() {
    let fixture = ContractFixture::new("detached-session-close-retry").await;
    let session_sync =
        Arc::new(tracedecay_session_runtime::session_sync::DaemonSessionSyncService::default());
    fixture
        .registry
        .install_session_sync_service(&session_sync)
        .expect("install session sync lifecycle authority");
    let project_id = project_id("detached-session-close-retry");
    let roots = fixture.project_roots(&project_id);
    for root in &roots {
        std::fs::create_dir_all(root).expect("worktree root");
        tracedecay_runtime_core::storage::pin_fixture_repository_identity(
            root,
            project_id.as_str(),
        )
        .expect("project enrollment");
    }
    let project_database = fixture
        .registry
        .project_memory(project_id.clone(), roots.clone())
        .await
        .expect("project graph database");
    drop(await_mounted_graph_operation(&project_database).await);
    // A closed task admission publishes the session relation graph Detached,
    // the state a failed graph open leaves behind.
    fixture.registry.retained_hook_tasks.begin_shutdown();
    let external_sessions = fixture
        .registry
        .project_sessions(project_id.clone(), roots)
        .await
        .expect("project sessions database");

    let refusal = fixture
        .registry
        .retire_project_session_relation_graph(&project_id)
        .await
        .expect_err("an external session lease must refuse the Store close");
    match refusal {
        TraceDecayError::Database { operation, message } => {
            assert_eq!(
                operation,
                "reserve unattached project session Store retirement"
            );
            assert!(
                message.contains("ClientLeases"),
                "unexpected close refusal: {message}"
            );
        }
        other => panic!("unexpected close refusal: {other:?}"),
    }
    assert!(
        fixture
            .registry
            .remote_replay_transaction
            .target_descriptor(&project_id)
            .is_ok(),
        "close refusal restores the replay route"
    );
    assert!(
        fixture
            .registry
            .mounted_project_sessions(&project_id)
            .await
            .is_some(),
        "close refusal restores the ProjectSessions route"
    );

    drop(external_sessions);
    fixture
        .registry
        .retire_project_session_relation_graph(&project_id)
        .await
        .expect("retry closes the Detached session Store after the external lease drops");
    assert!(
        fixture
            .registry
            .mounted_project_sessions(&project_id)
            .await
            .is_none(),
        "successful retry removes the ProjectSessions route"
    );
}

#[tokio::test]
async fn pending_replacement_drop_fences_recovery_and_isolates_sibling() {
    let fixture = ContractFixture::new("pending-replacement-drop").await;
    let first_id = project_id("pending-replacement-first");
    let second_id = project_id("pending-replacement-second");
    let (first_memory, first_sessions) = fixture.mount_project(&first_id).await;
    let (second_memory, second_sessions) = fixture.mount_project(&second_id).await;
    let first_binding = first_sessions.binding().clone();
    let second_binding = second_sessions.binding().clone();

    fixture
        .registry
        .settle_project_session_graph_for_serving(&second_id)
        .await
        .expect("sibling session graph settles");
    let sibling_graph = second_sessions.session_relation_graph_identity().unwrap();

    let replacement = fixture
        .registry
        .reserve_project_session_replacement(&first_id)
        .await
        .expect("first replacement reservation")
        .expect("first project is ready for replacement");
    drop(replacement);

    let owner_error = fixture
        .registry
        .project_sessions(first_id.clone(), fixture.project_roots(&first_id))
        .await
        .err()
        .expect("recovery fence must reject a new owner lease");
    let (owner_reason, owner_retryable, owner_detail) = owner_error
        .project_route_context()
        .expect("typed owner route refusal");
    assert_eq!(owner_reason, "project_runtime_retiring");
    assert!(owner_retryable);
    assert!(
        owner_detail.contains("Project runtime is unavailable while retirement is terminal"),
        "owner admission must report the recovery fence, got: {owner_detail}"
    );
    assert!(
        owner_detail.contains("prior retirement reservation was abandoned before a terminal proof"),
        "pending reservation drop must retain ReservationAbandoned, got: {owner_detail}"
    );
    assert!(
        fixture
            .registry
            .mounted_project_sessions(&first_id)
            .await
            .is_none(),
        "recovery fence has no serving session lease"
    );

    let second_lease = fixture
        .registry
        .mounted_project_sessions(&second_id)
        .await
        .expect("sibling remains serving");
    assert_eq!(second_lease.binding(), &second_binding);
    assert_eq!(
        second_lease.session_relation_graph_identity().unwrap(),
        sibling_graph
    );

    drop((
        first_sessions,
        second_sessions,
        second_lease,
        first_memory,
        second_memory,
    ));
    fixture.registry.cancel_memory_graph_reconciliation_tasks();
    fixture
        .registry
        .shutdown_memory_graph_reconciliation_tasks()
        .await
        .expect("memory reconciliation workers drain");
    fixture
        .registry
        .shutdown_terminal_tasks()
        .await
        .expect("terminal tasks drain");
    fixture
        .registry
        .close_retained_graph_runtimes_for_shutdown(
            std::time::Instant::now() + std::time::Duration::from_mins(1),
        )
        .await
        .expect("recovery-retained owners close through real shutdown");

    let first_replay = fixture
        .registry
        .remote_replay_transaction
        .target_descriptor(&first_id)
        .expect("pre-native abandonment leaves the exact replay route registered");
    assert_eq!(first_replay.0, first_binding);
    let second_replay = fixture
        .registry
        .remote_replay_transaction
        .target_descriptor(&second_id)
        .expect("sibling replay target survives");
    assert_eq!(second_replay.0, second_binding);
    assert_ne!(first_binding, second_binding);
}

#[tokio::test]
async fn project_and_profile_memory_verified_heads_survive_registry_restart() {
    let temporary = TempDir::new().expect("restart fixture root");
    let profile_root = temporary.path().join("profile");
    let project_id = project_id("verified-restart");
    let project_root = temporary.path().join("project");
    std::fs::create_dir_all(&project_root).expect("project root");
    tracedecay_runtime_core::storage::pin_fixture_repository_identity(
        &project_root,
        project_id.as_str(),
    )
    .expect("project enrollment");
    let identity = profile_identity::load_or_create(&profile_root).expect("profile identity");
    let scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
        &profile_root,
        31,
        "verified graph restart",
    )
    .expect("first database scope");
    let registry = DaemonSessionRuntimeRegistryV1::open(identity.clone())
        .await
        .expect("first registry");
    let project_database = registry
        .project_memory(project_id.clone(), [project_root.clone()])
        .await
        .expect("project memory database");
    drop(await_mounted_graph_operation(&project_database).await);
    let project_projection = projection("verified-restart-project");
    let project_manifest = manifest(&project_projection, "verified-restart-project", "1");
    let project_snapshot = publish_through_database(
        &project_database,
        &project_manifest,
        key("verified-restart-project"),
        false,
    )
    .expect("project publication");
    let project_head = project_snapshot.verified_head().clone();
    drop(project_snapshot);

    let profile_database = registry
        .profile_memory()
        .await
        .expect("profile memory database");
    drop(await_mounted_graph_operation(&profile_database).await);
    let profile_projection = projection("verified-restart-profile");
    let profile_manifest = manifest(&profile_projection, "verified-restart-profile", "1");
    let profile_snapshot = publish_through_database(
        &profile_database,
        &profile_manifest,
        key("verified-restart-profile"),
        false,
    )
    .expect("profile publication");
    let profile_head = profile_snapshot.verified_head().clone();
    drop(profile_snapshot);
    drop((project_database, profile_database, registry, scope));

    let _restarted_scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
        &profile_root,
        32,
        "verified graph restart reopen",
    )
    .expect("restarted database scope");
    let restarted = DaemonSessionRuntimeRegistryV1::open(identity)
        .await
        .expect("restarted registry");
    let restarted_project_database = restarted
        .project_memory(project_id.clone(), [project_root])
        .await
        .expect("restarted project memory database");
    drop(await_mounted_graph_operation(&restarted_project_database).await);
    let recovered_project =
        snapshot_through_database(&restarted_project_database, &project_projection)
            .expect("recover project verified head")
            .expect("project verified head");
    assert_eq!(recovered_project.verified_head(), &project_head);

    let restarted_profile_database = restarted
        .profile_memory()
        .await
        .expect("restarted profile memory database");
    drop(await_mounted_graph_operation(&restarted_profile_database).await);
    let recovered_profile =
        snapshot_through_database(&restarted_profile_database, &profile_projection)
            .expect("recover profile verified head")
            .expect("profile verified head");
    assert_eq!(recovered_profile.verified_head(), &profile_head);
}

struct NeverInterruptedProbe {
    cancellation: RuntimeCancellationIdentityV1,
    deadline: RuntimeDeadlineV1,
}

impl RuntimeRequestProbeV1 for NeverInterruptedProbe {
    fn cancellation_identity(&self) -> &RuntimeCancellationIdentityV1 {
        &self.cancellation
    }

    fn deadline_identity(&self) -> &RuntimeDeadlineV1 {
        &self.deadline
    }

    fn interruption(&self) -> Option<RuntimeInterruptionV1> {
        None
    }

    fn try_begin_commit(&self) -> bool {
        true
    }
}

/// A publish interrupted between the relational journal append and the
/// verified-head CAS leaves an active replay with no head. The next publish of
/// the same publication must resume it to a verified snapshot, answering
/// Conflict instead wedges the projection permanently (every later publish and
/// read fails until the store is deleted).
#[tokio::test]
async fn journaled_publication_without_a_head_resumes_to_a_verified_snapshot() {
    let fixture = ContractFixture::new("resume-journaled").await;
    let project_id = project_id("resume-journaled");
    let (project_database, _sessions) = fixture.mount_project(&project_id).await;
    let projection = projection("resume-journaled");
    let initial_manifest = manifest(&projection, "resume-journaled", "1");

    // Journal the replay exactly as the interrupted publish leaves it: the
    // append committed, the verified-head CAS never ran. The shard is built
    // the same way the retained runtime builds its authority binding so the
    // resumed publish resolves this exact journal row.
    let identity = profile_identity::load_or_create(&fixture.root.join("profile"))
        .expect("profile identity authority");
    let shard_id = StoreShardIdV1::project(
        identity.brain_id().clone(),
        identity.profile_id().clone(),
        project_id.clone(),
    );
    let idempotency_key = key("resume-journaled");
    let publication_key = GraphPublicationKeyV1::new(
        GraphProjectionIdentityV1 {
            shard_id: shard_id.clone(),
            namespace: GraphNamespaceV1::new(initial_manifest.projection.namespace.as_str())
                .expect("relational namespace"),
            projection: GraphProjectionIdV1::new(initial_manifest.projection.projection.as_str())
                .expect("relational projection"),
        },
        GraphGenerationIdV1::new(initial_manifest.generation.as_str())
            .expect("relational generation"),
        GraphPublicationIdempotencyKeyV1::new(idempotency_key.as_str())
            .expect("relational idempotency key"),
    );
    let input_digest = inline_graph_publication_input_digest(&publication_key, &initial_manifest)
        .expect("canonical inline publication digest");
    let replay = initial_manifest
        .relational_replay(shard_id, idempotency_key, input_digest, None, &|| Ok(()))
        .expect("relational replay");
    let cancellation_identity = RuntimeCancellationIdentityV1 {
        cancellation_id: RuntimeCancellationIdV1::new("resume-journaled-cancellation")
            .expect("cancellation id"),
        generation: 1,
    };
    let deadline_identity = RuntimeDeadlineV1 {
        deadline_id: RuntimeDeadlineIdV1::new("resume-journaled-deadline").expect("deadline id"),
    };
    let control = RuntimeRequestControlV1 {
        requested_at: UtcMicros(1),
        deadline: deadline_identity.clone(),
        cancellation: cancellation_identity.clone(),
    };
    let probe = NeverInterruptedProbe {
        cancellation: cancellation_identity,
        deadline: deadline_identity,
    };
    let context = GraphPublicationOperationContextV1::new(&control, &probe)
        .expect("publication operation context");
    let mut storage = project_database
        .graph_publication_storage()
        .expect("graph publication storage");
    assert!(matches!(
        storage
            .append_replay(&replay, &context)
            .expect("journal the replay"),
        GraphReplayAppendOutcomeV1::Appended(_)
    ));
    drop(storage);

    let changed = manifest(&projection, "resume-journaled", "changed");
    assert!(matches!(
        publish_through_database(&project_database, &changed, key("resume-journaled"), false),
        Err(GraphDbError::Conflict { .. })
    ));
    let published = publish_through_database(
        &project_database,
        &initial_manifest,
        key("resume-journaled"),
        false,
    )
    .expect("journaled publication must resume to a verified snapshot");
    assert_eq!(published.generation(), &initial_manifest.generation);
    let snapshot = snapshot_through_database(&project_database, &projection)
        .expect("verified snapshot after the resume")
        .expect("published verified head");
    assert_eq!(snapshot.generation(), &initial_manifest.generation);
}

/// An orphaned pending replay, journaled by a publisher that died before its
/// verified-head CAS and never retried under the same publication key, must
/// not block the projection forever. The relational journal is an ordered
/// log, so a later publication of a NEWER generation completes the
/// predecessor first and then lands its own head. This is the live wedge
/// shape: every reconcile sealed a newer generation, appended a newer
/// sequence, and conflicted on the orphan while sealed artifacts piled up.
#[tokio::test]
async fn orphaned_pending_replay_is_completed_by_the_next_generations_publication() {
    let fixture = ContractFixture::new("complete-orphan").await;
    let project_id = project_id("complete-orphan");
    let (project_database, _sessions) = fixture.mount_project(&project_id).await;
    let projection = projection("complete-orphan");
    let orphan_manifest = manifest(&projection, "orphan", "1");

    let identity = profile_identity::load_or_create(&fixture.root.join("profile"))
        .expect("profile identity authority");
    let shard_id = StoreShardIdV1::project(
        identity.brain_id().clone(),
        identity.profile_id().clone(),
        project_id.clone(),
    );
    let orphan_key = key("complete-orphan-orphan");
    let publication_key = GraphPublicationKeyV1::new(
        GraphProjectionIdentityV1 {
            shard_id: shard_id.clone(),
            namespace: GraphNamespaceV1::new(orphan_manifest.projection.namespace.as_str())
                .expect("relational namespace"),
            projection: GraphProjectionIdV1::new(orphan_manifest.projection.projection.as_str())
                .expect("relational projection"),
        },
        GraphGenerationIdV1::new(orphan_manifest.generation.as_str())
            .expect("relational generation"),
        GraphPublicationIdempotencyKeyV1::new(orphan_key.as_str())
            .expect("relational idempotency key"),
    );
    let input_digest = inline_graph_publication_input_digest(&publication_key, &orphan_manifest)
        .expect("canonical inline publication digest");
    let replay = orphan_manifest
        .relational_replay(shard_id, orphan_key, input_digest, None, &|| Ok(()))
        .expect("relational replay");
    let cancellation_identity = RuntimeCancellationIdentityV1 {
        cancellation_id: RuntimeCancellationIdV1::new("complete-orphan-cancellation")
            .expect("cancellation id"),
        generation: 1,
    };
    let deadline_identity = RuntimeDeadlineV1 {
        deadline_id: RuntimeDeadlineIdV1::new("complete-orphan-deadline").expect("deadline id"),
    };
    let control = RuntimeRequestControlV1 {
        requested_at: UtcMicros(1),
        deadline: deadline_identity.clone(),
        cancellation: cancellation_identity.clone(),
    };
    let probe = NeverInterruptedProbe {
        cancellation: cancellation_identity,
        deadline: deadline_identity,
    };
    let context = GraphPublicationOperationContextV1::new(&control, &probe)
        .expect("publication operation context");
    let mut storage = project_database
        .graph_publication_storage()
        .expect("graph publication storage");
    assert!(matches!(
        storage
            .append_replay(&replay, &context)
            .expect("journal the orphaned replay"),
        GraphReplayAppendOutcomeV1::Appended(_)
    ));
    drop(storage);

    // The successor is a different generation under a different publication
    // key: precisely the shape every post-interruption reconcile produces.
    let successor = manifest(&projection, "successor", "2");
    let published = publish_through_database(
        &project_database,
        &successor,
        key("complete-orphan-successor"),
        false,
    )
    .expect("successor publication completes the orphan and lands its own head");
    assert_eq!(published.generation(), &successor.generation);
    let snapshot = snapshot_through_database(&project_database, &projection)
        .expect("verified snapshot after the completion")
        .expect("published verified head");
    assert_eq!(snapshot.generation(), &successor.generation);
}

/// Every publication of an inline projection supersedes the previous
/// generation, and the publish must reclaim it: its journal row, tombstone and
/// native rows. Retirement used to run on the publish's spent commit grant and
/// failed with an opaque infrastructure error on every publication, so every
/// superseded generation stayed journaled forever.
#[tokio::test]
async fn repeated_publications_leave_exactly_one_live_generation() {
    let fixture = ContractFixture::new("retire-superseded").await;
    let project_id = project_id("retire-superseded");
    let (project_database, _sessions) = fixture.mount_project(&project_id).await;
    let projection = projection("retire-superseded");
    for generation in 1..=4 {
        let published = publish_through_database(
            &project_database,
            &manifest(
                &projection,
                &format!("retire-{generation}"),
                &generation.to_string(),
            ),
            key(&format!("retire-superseded-{generation}")),
            false,
        )
        .expect("publication installs the next head");
        assert_eq!(
            published.generation().as_str(),
            format!("generation.retire-{generation}")
        );
    }

    let identity = profile_identity::load_or_create(&fixture.root.join("profile"))
        .expect("profile identity authority");
    let relational_projection = GraphProjectionIdentityV1 {
        shard_id: StoreShardIdV1::project(
            identity.brain_id().clone(),
            identity.profile_id().clone(),
            project_id.clone(),
        ),
        namespace: GraphNamespaceV1::new(projection.namespace.as_str())
            .expect("relational namespace"),
        projection: GraphProjectionIdV1::new(projection.projection.as_str())
            .expect("relational projection"),
    };
    let cancellation_identity = RuntimeCancellationIdentityV1 {
        cancellation_id: RuntimeCancellationIdV1::new("retire-superseded-cancellation")
            .expect("cancellation id"),
        generation: 1,
    };
    let deadline_identity = RuntimeDeadlineV1 {
        deadline_id: RuntimeDeadlineIdV1::new("retire-superseded-deadline").expect("deadline id"),
    };
    let control = RuntimeRequestControlV1 {
        requested_at: UtcMicros(1),
        deadline: deadline_identity.clone(),
        cancellation: cancellation_identity.clone(),
    };
    let probe = NeverInterruptedProbe {
        cancellation: cancellation_identity,
        deadline: deadline_identity,
    };
    let context = GraphPublicationOperationContextV1::new(&control, &probe)
        .expect("publication operation context");
    let mut storage = project_database
        .graph_publication_storage()
        .expect("graph publication storage");
    let replays = storage
        .replay_page(
            &GraphPublicationReplayPageRequestV1::new(relational_projection.clone(), None, 64)
                .expect("replay page request"),
            &context,
        )
        .expect("replay page");
    assert_eq!(
        replays
            .records
            .iter()
            .map(|record| record.publication.key.generation.as_str())
            .collect::<Vec<_>>(),
        vec!["generation.retire-4"],
        "only the installed head's generation stays journaled"
    );
    let tombstones = storage
        .retired_cleanup_page(
            &GraphPublicationRetiredCleanupPageRequestV1::new(relational_projection, None, 64)
                .expect("retired cleanup page request"),
            &context,
        )
        .expect("retired cleanup page");
    assert_eq!(
        tombstones.records.len(),
        0,
        "retirement finalized every tombstone"
    );
}

#[tokio::test]
async fn registry_drop_cancels_retained_trait_runtime_operations() {
    let fixture = ContractFixture::new("lifecycle-cancellation").await;
    let project_id = project_id("lifecycle-cancellation");
    let (database, _sessions) = fixture.mount_project(&project_id).await;
    let projection = projection("lifecycle-cancellation");
    let manifest = manifest(&projection, "lifecycle-cancellation", "1");
    let operation = mounted_graph_operation(&database);
    let lifecycle_cancelled = Arc::clone(&fixture.registry.graph_lifecycle_cancelled);

    drop(fixture);
    assert!(
        lifecycle_cancelled.load(std::sync::atomic::Ordering::Acquire),
        "registry drop must cancel the shared graph lifecycle"
    );

    let publication = publish_through_trait(
        operation.runtime(),
        &manifest,
        key("lifecycle-cancellation"),
        false,
    );
    assert!(
        matches!(publication, Err(GraphDbError::Cancelled)),
        "unexpected post-drop publication outcome: {publication:?}"
    );
    assert!(matches!(
        reconcile_through_trait(
            operation.runtime(),
            &manifest,
            key("lifecycle-cancellation"),
        ),
        Err(GraphDbError::Cancelled)
    ));
    assert!(matches!(
        snapshot_through_trait(operation.runtime(), &projection),
        Err(GraphDbError::Cancelled)
    ));
}
