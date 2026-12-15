use std::fmt::Write as _;
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use tempfile::TempDir;
use tracedecay_code_index::graph_projection::{
    CODE_GRAPH_PROJECTOR_REVISION, CodeGraphProjectionStore, CodeGraphReadinessRequirement,
    build_code_graph_manifest, code_graph_idempotency_key, code_graph_projection_identity,
};
use tracedecay_code_index::parallelism::CodeIndexWorkerRuntimeV1;
use tracedecay_contracts::CancellationSignal;
use tracedecay_contracts::code_index_freshness::{
    CodeGraphServingReadinessV1, CodeIndexBuildBlockedReasonV1, CodeIndexStalenessStateV1,
};
use tracedecay_domain::configuration::CodeIndexWorkerSelectionV1;
use tracedecay_domain::{CodeGenerationId, ProjectId, WorktreeId};
use tracedecay_graph_db::{
    GraphDbOwnerRegistrationV1, GraphDbRegistration, GraphDbRegistry, GraphDbRegistryConfig,
    GraphNamespace, GraphProjectorRevision, NeverCancelled,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, ProcessResidentSampleV1, ProcessSharedMemoryReservationV1,
    ResidentHoldingV1, ResidentMemoryComponentIdV1, ResidentMemoryKeyV1, ResidentMemoryPressureV1,
    ResidentMemoryReservationV1, ResidentOwnerBytesV1, ResidentOwnerKindV1,
    ResidentOwnerReleaseCauseV1, ResidentOwnerReleaseV1, ResidentOwnerSampleV1,
    ResidentOwnerScopeV1, ResidentOwnerV1, ResidentOwnersReportV1, ResidentOwnersV1,
};
use tracedecay_runtime_core::db::{
    Database, DatabaseAuthority, TestDatabaseRuntimeMode, TestDatabaseRuntimeScope,
};
use tracedecay_runtime_core::path_safety::canonical_existing_identity;
use tracedecay_runtime_core::shard_runtime::registry::{
    LifecycleShardRuntimePublisher, ResolvedStoreLocator, StoreRuntimeKey, StoreRuntimeOpenMode,
    StoreRuntimeRegistry, StoreRuntimeRegistryFailure, StoreRuntimeRegistryFuture,
    StoreRuntimeResolver,
};
use tracedecay_store::{
    GraphPublicationInputDigestV1, GraphPublicationOperationContextV1, GraphPublicationStoreV1,
    RuntimeCancellationIdV1, RuntimeCancellationIdentityV1, RuntimeDeadlineIdV1, RuntimeDeadlineV1,
    RuntimeInterruptionV1, RuntimeRequestControlV1, RuntimeRequestProbeV1, VerifiedStoreLocatorV1,
    canonical_store_locator_digest,
};

use super::super::{
    CodeIndexCadenceTelemetryV1, CodeIndexCadenceTriggerV1, CodeIndexWorkerPhaseV1,
};

use super::reconcile::assert_exact_and_lexical_retrieval;

use super::{
    ALPHA_LIB_V1, CodeIndexSchedulerRegistryV1, GitFixture, SERVING_SEAT_FAILURE_CEILING,
    core_search_request, git, install_verified_graph_store_on_text,
    install_warming_graph_store_on_text, mounted_core_query_worktree_at,
    mounted_core_query_worktree_in, mounted_text_query_worktree_at, ranked_symbol_names,
    ranks_symbol, test_project_id, wait_for_generation_change, wait_for_live_complete_generation,
    wait_for_queryable_text_generation, wait_for_settled_owner, wait_for_worker_phase,
    wait_until_serving_seat, with_untouched_fillers,
};

const IDLE_WINDOW: Duration = Duration::from_mins(10);

fn decoded_kinds(report: &ResidentOwnersReportV1) -> Vec<ResidentOwnerKindV1> {
    report
        .owners
        .iter()
        .filter(|row| row.kind == ResidentOwnerKindV1::DecodedGeneration)
        .map(|row| row.kind)
        .collect()
}

fn graph_copy_kinds(report: &ResidentOwnersReportV1) -> Vec<ResidentOwnerKindV1> {
    report
        .owners
        .iter()
        .filter(|row| {
            matches!(
                row.kind,
                ResidentOwnerKindV1::GraphCatalog | ResidentOwnerKindV1::GraphEngine
            )
        })
        .map(|row| row.kind)
        .collect()
}

fn search_anchors(search: &super::super::query_runtime::ExecutedQuerySearchV1) -> Vec<String> {
    search
        .authorized
        .fallback
        .ordered_candidates
        .iter()
        .map(|ranked| ranked.candidate.anchor_id.as_str().to_owned())
        .collect()
}

fn rows(report: &ResidentOwnersReportV1) -> Vec<(ResidentOwnerKindV1, String, bool)> {
    report
        .owners
        .iter()
        .flat_map(|row| {
            row.holders
                .iter()
                .map(|holder| (row.kind, holder.holding.as_str().to_owned(), row.protected))
        })
        .collect()
}

async fn wait_for_no_decoded_generation(owners: &ResidentOwnersV1, awaited: &str) {
    let deadline = Instant::now() + SERVING_SEAT_FAILURE_CEILING;
    loop {
        let report = owners.report(Instant::now());
        if decoded_kinds(&report).is_empty() {
            return;
        }
        assert!(Instant::now() <= deadline, "{awaited}: {report:?}");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn reseat(
    registry: &CodeIndexSchedulerRegistryV1,
    root: &Path,
    seated: &super::super::LatestCompleteCodeIndexV1,
) {
    let mounted = registry.mounted.lock().await;
    *mounted
        .get(root)
        .expect("mounted worktree")
        .serving_generation
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(seated.clone());
}

/// Issue #3328: after the worker parks, the seated decode is a third copy of
/// the generation the text artifact and catalog already serve. Drop it
/// without waiting out the idle window; search must keep the same answers
/// and must not re-pin the decode.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_parked_worktree_releases_its_decode_and_search_still_answers() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn park_release_target() -> u32 { 7 }\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, scope) = mounted_text_query_worktree_at(
        CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners)),
        fixture.path(),
        store.path().to_path_buf(),
    )
    .await;

    wait_for_no_decoded_generation(&owners, "a parked worktree must not keep a seated decode")
        .await;

    let without_decode = registry
        .execute_query_search(&scope, core_search_request("park_release_target"))
        .await
        .expect("search serves from the text seat after the decode is released");
    assert!(!without_decode.served_stale);
    assert_eq!(
        decoded_kinds(&owners.report(Instant::now())),
        [],
        "search must not re-pin the seated decode"
    );

    assert!(
        registry.request_complete_generation(fixture.path()).await,
        "complete-generation demand reaches the mounted worktree"
    );
    let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let without_decode_names = ranked_symbol_names(&without_decode, &seated);
    assert!(
        ranks_symbol(&without_decode_names, "park_release_target"),
        "search must still rank park_release_target after park: {without_decode_names:?}"
    );
    let with_decode = registry
        .execute_query_search(&scope, core_search_request("park_release_target"))
        .await
        .expect("search still answers after a demanded decode");
    assert_eq!(
        search_anchors(&with_decode),
        search_anchors(&without_decode)
    );

    registry.shutdown().await;
}

/// Park drops catalog and engine after activation; status reports the typed
/// warming state until the next graph read reseats the store (#3328).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_parked_worktree_releases_catalog_and_engine_and_reports_warming() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn park_graph_target() -> u32 { 7 }\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, scope) = mounted_text_query_worktree_at(
        CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners)),
        fixture.path(),
        store.path().to_path_buf(),
    )
    .await;
    let root = canonical_existing_identity(fixture.path()).expect("canonical root");
    assert!(registry.request_complete_generation(fixture.path()).await);
    let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    install_verified_graph_store_on_text(&text, &seated);
    text.interactive_graph_store()
        .expect("installed graph store")
        .warm_serving_engine()
        .expect("pin the serving engine so park has something to release");
    drop(seated);

    // The worker may still be in the complete-generation pass and replace
    // this store with one whose catalog is still warming. Wait until both
    // copies are resident on the serving text, then park.
    let deadline = Instant::now() + SERVING_SEAT_FAILURE_CEILING;
    loop {
        let current = registry
            .latest_text_serving_for_root(&root)
            .await
            .expect("serving text");
        let catalog_ready = current
            .interactive_graph_store()
            .ok()
            .and_then(|store| store.interactive_catalog_bytes())
            .is_some();
        if !catalog_ready
            && let Some(latest) = registry
                .latest_complete_serving_for_test(fixture.path())
                .await
        {
            install_verified_graph_store_on_text(&current, &latest);
            let _ = current
                .interactive_graph_store()
                .ok()
                .and_then(|store| store.warm_serving_engine().ok());
        }
        let warm = owners.report(Instant::now());
        let kinds = graph_copy_kinds(&warm);
        if kinds.contains(&ResidentOwnerKindV1::GraphCatalog)
            && kinds.contains(&ResidentOwnerKindV1::GraphEngine)
            && current.code_graph_serving_readiness() == CodeGraphServingReadinessV1::Ready
        {
            break;
        }
        assert!(
            Instant::now() <= deadline,
            "catalog and engine must become resident before park: {warm:?}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    loop {
        registry
            .release_decode_when_parked_for_test(fixture.path())
            .await;
        let parked = owners.report(Instant::now());
        let current = registry
            .latest_text_serving_for_root(&root)
            .await
            .expect("serving text");
        let released = current
            .interactive_graph_store()
            .is_ok_and(|store| store.interactive_catalog_bytes().is_none());
        let catalog_gone = !graph_copy_kinds(&parked).contains(&ResidentOwnerKindV1::GraphCatalog);
        if catalog_gone && released {
            assert!(
                matches!(
                    current.code_graph_serving_readiness(),
                    CodeGraphServingReadinessV1::Warming { .. }
                ),
                "a memory release reports warming until a read reseats the store"
            );
            break;
        }
        assert!(
            Instant::now() <= deadline,
            "a parked worktree must not keep the catalog: {parked:?}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let search = registry
        .execute_query_search(&scope, core_search_request("park_graph_target"))
        .await
        .expect("search serves from text after catalog and engine are released");
    let anchors = search_anchors(&search);
    assert_ne!(
        anchors,
        Vec::<String>::new(),
        "search must still rank the parked generation: {anchors:?}"
    );
    assert!(
        !graph_copy_kinds(&owners.report(Instant::now()))
            .contains(&ResidentOwnerKindV1::GraphCatalog),
        "search must not re-pin the catalog"
    );

    registry.shutdown().await;
}

struct ParkGraphLocation(PathBuf);

impl StoreRuntimeResolver for ParkGraphLocation {
    fn resolve<'a>(
        &'a self,
        key: &'a StoreRuntimeKey,
        _mode: StoreRuntimeOpenMode,
        _authority: Option<&'a DatabaseAuthority>,
    ) -> StoreRuntimeRegistryFuture<'a, Result<ResolvedStoreLocator, StoreRuntimeRegistryFailure>>
    {
        self.resolve_graph(key)
    }

    fn resolve_graph<'a>(
        &'a self,
        key: &'a StoreRuntimeKey,
    ) -> StoreRuntimeRegistryFuture<'a, Result<ResolvedStoreLocator, StoreRuntimeRegistryFailure>>
    {
        let locator = VerifiedStoreLocatorV1::new(
            key.shard_id().clone(),
            key.incarnation(),
            canonical_store_locator_digest(&self.0).expect("graph path digest"),
        );
        let location = ResolvedStoreLocator::new(locator, self.0.clone());
        Box::pin(async move { Ok(location) })
    }
}

struct ParkGraphPublicationProbe<'a> {
    control: &'a RuntimeRequestControlV1,
    committed: AtomicBool,
}

impl RuntimeRequestProbeV1 for ParkGraphPublicationProbe<'_> {
    fn cancellation_identity(&self) -> &RuntimeCancellationIdentityV1 {
        &self.control.cancellation
    }

    fn deadline_identity(&self) -> &RuntimeDeadlineV1 {
        &self.control.deadline
    }

    fn interruption(&self) -> Option<RuntimeInterruptionV1> {
        None
    }

    fn try_begin_commit(&self) -> bool {
        !self.committed.swap(true, Ordering::AcqRel)
    }
}

async fn install_releasable_park_graph(
    text: &super::super::LatestCodeTextGenerationV1,
    latest: &super::super::LatestCompleteCodeIndexV1,
    scratch: &Path,
) -> Arc<CodeGraphProjectionStore> {
    crate::register_test_schema_installer();
    let relational = scratch.join("project.db");
    let authority = DatabaseAuthority::acquire_test(&relational, "park graph fixture")
        .expect("fixture authority");
    let (database, _) = Database::publish_registered_test_runtime(
        &relational,
        &authority,
        TestDatabaseRuntimeMode::Initialize,
        TestDatabaseRuntimeScope::Project {
            project_id: test_project_id(),
        },
    )
    .await
    .expect("project database");
    let binding = database.registered_binding();
    let key = StoreRuntimeKey::new(binding.shard_id.clone(), binding.incarnation);
    let store_registry = StoreRuntimeRegistry::new(
        tokio::runtime::Handle::current(),
        Arc::new(ParkGraphLocation(scratch.join("graph.grafeo"))),
        Arc::new(LifecycleShardRuntimePublisher),
    )
    .expect("store registry");
    let graph_lease = store_registry
        .retain_graph_store(key.clone())
        .await
        .expect("retained graph store");
    let (attachment, _) = store_registry
        .attach_graph_store_owner(key)
        .await
        .expect("graph store owner");
    let registration = || GraphDbRegistration {
        authority_lease: graph_lease.clone(),
        cancellation: Arc::new(NeverCancelled),
        lifecycle_cancellation: Arc::new(NeverCancelled),
        deadline: Instant::now() + SERVING_SEAT_FAILURE_CEILING,
    };
    let graphs = GraphDbRegistry::new(GraphDbRegistryConfig { max_open: 1 }).expect("graphs");
    let owner = graphs
        .resolve_lazy_owner_attachment(GraphDbOwnerRegistrationV1 {
            operation: registration(),
            authority_attachment: Box::new(attachment),
        })
        .expect("lazy graph owner");

    let generation = latest.generation().manifest().generation_id.clone();
    let projection = code_graph_projection_identity(GraphNamespace::new("code-graph").unwrap())
        .expect("graph projection");
    let revision = GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())
        .expect("projector revision");
    let manifest = Arc::new(
        build_code_graph_manifest(
            projection,
            &generation,
            latest.generation().edges(),
            latest.generation().chunks().chunks(),
            &revision,
            Arc::new(NeverCancelled),
        )
        .expect("graph manifest"),
    );
    let replay = manifest
        .relational_replay(
            binding.shard_id.clone(),
            code_graph_idempotency_key(&generation, &revision).expect("publication key"),
            GraphPublicationInputDigestV1::new(format!("sha256:{}", "a".repeat(64))).unwrap(),
            None,
            &|| Ok(()),
        )
        .expect("graph replay");
    let mut authority = database
        .graph_publication_storage()
        .expect("publication storage");
    let control = RuntimeRequestControlV1 {
        requested_at: tracedecay_contracts::clock::now_micros(),
        deadline: RuntimeDeadlineV1 {
            deadline_id: RuntimeDeadlineIdV1::new("deadline.park-graph").unwrap(),
        },
        cancellation: RuntimeCancellationIdentityV1 {
            cancellation_id: RuntimeCancellationIdV1::new("cancel.park-graph").unwrap(),
            generation: 1,
        },
    };
    let probe = || ParkGraphPublicationProbe {
        control: &control,
        committed: AtomicBool::new(false),
    };
    authority
        .append_replay(
            &replay,
            &GraphPublicationOperationContextV1::new(&control, &probe()).unwrap(),
        )
        .expect("journal graph replay");
    let lease = owner.issue_lease().expect("publication lease");
    let commit = graphs
        .publish_verified_with_lease(
            &lease,
            &mut authority,
            &GraphPublicationOperationContextV1::new(&control, &probe()).unwrap(),
            &replay.key,
        )
        .expect("publish verified graph");
    let graph = Arc::new(
        CodeGraphProjectionStore::from_verified_snapshot(commit.snapshot, generation.clone())
            .expect("graph store"),
    );
    graph.warm_serving_engine().expect("warm engine");
    let evidence = graph
        .evidence_reader_with_cancellation(
            &generation,
            Some(latest.generation().snapshot().repository.clone()),
            latest.source_freshness().expect("source freshness"),
            Arc::new(NeverCancelled),
        )
        .expect("graph evidence reader");
    text.install_graph_serving(
        evidence,
        Some(Arc::clone(&graph)),
        super::super::CodeGraphServingAuthorityV1::Memory,
    )
    .expect("seat releasable graph");
    graph
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_parked_worktree_releases_the_remaining_graph_owner_when_a_reader_drains() {
    for held in [
        ResidentOwnerKindV1::GraphEngine,
        ResidentOwnerKindV1::GraphCatalog,
    ] {
        let fixture = GitFixture::new(ALPHA_LIB_V1);
        let store = TempDir::new().expect("store root");
        let scratch = TempDir::new().expect("graph fixture root");
        let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
        let (registry, _) = mounted_core_query_worktree_in(
            CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners)),
            &fixture,
            &store,
        )
        .await;
        let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
        let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
        wait_for_settled_owner(&registry, fixture.path()).await;
        wait_for_worker_phase(&registry, fixture.path(), CodeIndexWorkerPhaseV1::Parked).await;
        let graph = install_releasable_park_graph(&text, &latest, scratch.path()).await;
        assert!(matches!(
            text.code_graph_serving_readiness(),
            CodeGraphServingReadinessV1::Warming { .. }
        ));
        registry
            .release_decode_when_parked_for_test(fixture.path())
            .await;
        assert!(graph.serving_engine_bytes().unwrap().is_some());

        let engine_reader = (held == ResidentOwnerKindV1::GraphEngine).then(|| {
            graph
                .try_retain_resident_for(CodeGraphReadinessRequirement::Engine)
                .expect("engine-only reader admitted during first catalog warm")
        });
        graph
            .warm_interactive_catalog_with_cancellation(None, Arc::new(NeverCancelled))
            .expect("finish first catalog warm");
        let catalog_reader = (held == ResidentOwnerKindV1::GraphCatalog).then(|| {
            graph
                .interactive_reader(
                    graph.generation(),
                    &CancellationSignal::active("cancel.test.park-catalog-reader").unwrap(),
                )
                .expect("catalog reader admitted")
        });
        assert_eq!(
            text.code_graph_serving_readiness(),
            CodeGraphServingReadinessV1::Ready
        );
        let mut headroom = owners.subscribe_headroom();
        text.note_catalog_warm_settled();
        tokio::time::timeout(SERVING_SEAT_FAILURE_CEILING, headroom.changed())
            .await
            .expect("first catalog warm retries park release")
            .expect("partial park release reports headroom");
        assert_eq!(graph_copy_kinds(&owners.report(Instant::now())), [held]);

        drop(engine_reader);
        drop(catalog_reader);
        tokio::time::timeout(SERVING_SEAT_FAILURE_CEILING, headroom.changed())
            .await
            .unwrap_or_else(|_| panic!("{held:?} stayed resident after its reader drained"))
            .expect("park release reports headroom");
        assert_eq!(graph_copy_kinds(&owners.report(Instant::now())), []);

        let reader = graph
            .await_rewarm_and_retain_for(
                SERVING_SEAT_FAILURE_CEILING,
                CodeGraphReadinessRequirement::Catalog,
            )
            .expect("next graph read reseats both graph owners");
        drop(reader);
        assert_eq!(
            text.code_graph_serving_readiness(),
            CodeGraphServingReadinessV1::Ready
        );
        registry
            .release_decode_when_parked_for_test(fixture.path())
            .await;
        assert_eq!(
            text.code_graph_serving_readiness(),
            CodeGraphServingReadinessV1::Ready
        );
        registry.shutdown().await;
    }
}

/// Park during the first catalog warm must not leave catalog/engine resident
/// after that warm settles. The background scan does not post a cadence
/// wake, so park-release retries from the settle signal (#3328).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_parked_worktree_releases_graph_owners_after_the_first_catalog_warm() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn park_first_warm_target() -> u32 { 3 }\n",
    )]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, _scope) = mounted_text_query_worktree_at(
        CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners)),
        fixture.path(),
        store.path().to_path_buf(),
    )
    .await;
    let root = canonical_existing_identity(fixture.path()).expect("canonical root");
    assert!(registry.request_complete_generation(fixture.path()).await);
    let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    install_warming_graph_store_on_text(&text, &seated);
    drop(seated);

    let deadline = Instant::now() + SERVING_SEAT_FAILURE_CEILING;
    let warming = loop {
        let current = registry
            .latest_text_serving_for_root(&root)
            .await
            .expect("serving text");
        if let Some(latest) = registry
            .latest_complete_serving_for_test(fixture.path())
            .await
        {
            install_warming_graph_store_on_text(&current, &latest);
        }
        wait_for_worker_phase(&registry, fixture.path(), CodeIndexWorkerPhaseV1::Parked).await;
        registry
            .release_decode_when_parked_for_test(fixture.path())
            .await;
        let current = registry
            .latest_text_serving_for_root(&root)
            .await
            .expect("serving text");
        let first_warm = current.interactive_graph_store().is_ok_and(|store| {
            !store.interactive_catalog_has_completed_a_warm()
                && store.serving_engine_bytes().ok().flatten().is_some()
        });
        if first_warm
            && matches!(
                current.code_graph_serving_readiness(),
                CodeGraphServingReadinessV1::Warming { .. }
            )
        {
            break current;
        }
        assert!(
            Instant::now() <= deadline,
            "first catalog warm must still be in progress after park: {:?}",
            owners.report(Instant::now())
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    };

    assert!(
        graph_copy_kinds(&owners.report(Instant::now()))
            .contains(&ResidentOwnerKindV1::GraphEngine),
        "the first catalog warm still needs the engine it opened a reader on"
    );

    warming
        .interactive_graph_store()
        .expect("warming graph store")
        .warm_interactive_catalog_with_cancellation(
            None,
            Arc::new(tracedecay_graph_db::NeverCancelled),
        )
        .expect("finish the first catalog warm");
    warming.note_catalog_warm_settled();

    let current = registry
        .latest_text_serving_for_root(&root)
        .await
        .expect("serving text");
    assert!(
        current
            .interactive_graph_store()
            .is_ok_and(|store| store.interactive_catalog_bytes().is_none()),
        "the first catalog warm must retry park-release without a cadence wake"
    );
    assert!(
        !graph_copy_kinds(&owners.report(Instant::now()))
            .contains(&ResidentOwnerKindV1::GraphCatalog),
        "the catalog owner must leave after the first warm settles"
    );
    assert!(
        matches!(
            current.code_graph_serving_readiness(),
            CodeGraphServingReadinessV1::Warming { .. }
        ),
        "after the first warm, park-release reports warming until a read reseats"
    );

    registry.shutdown().await;
}

/// The parked release frees the seat only because the text owner serves in
/// its place. While the installed text owner cannot serve — its lexical
/// projection is still warming or it latched a failure — the seated decode
/// is the only servable generation: taking it turns serve-old into
/// `GenerationUnavailable`. The release must keep the seat, and it must
/// advance the registry-wide seat counter only when a seat was really
/// written.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_parked_worktree_keeps_its_decode_while_the_text_owner_warms() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn park_gate_target() -> u32 { 7 }\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, scope) = mounted_text_query_worktree_at(
        CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners)),
        fixture.path(),
        store.path().to_path_buf(),
    )
    .await;
    let root = canonical_existing_identity(fixture.path()).expect("canonical root");
    let ready_text = registry
        .latest_text_serving_for_root(&root)
        .await
        .expect("mounted text owner is query-ready");

    // Seat a real decode, then let the idle release clear the complete-read
    // latch so the parked release is the code under test again.
    assert!(registry.request_complete_generation(fixture.path()).await);
    let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let generation_id = seated.generation().manifest().generation_id.clone();
    wait_for_settled_owner(&registry, fixture.path()).await;
    owners.release_idle(Instant::now() + IDLE_WINDOW);

    let mut seats = registry.subscribe_serving_seats();
    async fn install_text(
        registry: &CodeIndexSchedulerRegistryV1,
        root: &Path,
        text: super::super::LatestCodeTextGenerationV1,
    ) {
        let mounted = registry.mounted.lock().await;
        *mounted
            .get(root)
            .expect("mounted worktree")
            .text_generation
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(text);
    }
    async fn seat_is_occupied(registry: &CodeIndexSchedulerRegistryV1, root: &Path) -> bool {
        let mounted = registry.mounted.lock().await;
        mounted
            .get(root)
            .expect("mounted worktree")
            .serving_generation
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
    }
    // A ready text owner lets the take proceed and publishes the seat write
    // on the registry-wide counter every subscriber watches.
    reseat(&registry, &root, &seated).await;
    seats.borrow_and_update();
    registry
        .release_decode_when_parked_for_test(fixture.path())
        .await;
    assert!(
        !seat_is_occupied(&registry, &root).await,
        "a query-ready text owner leaves the decode spare on park"
    );
    assert!(
        seats.has_changed().expect("seats channel open"),
        "the seat counter must publish the take"
    );

    // A text owner whose projection is still warming cannot serve yet; the
    // seat stays and no counter advance claims a write happened.
    let warming_text = {
        let mounted = registry.mounted.lock().await;
        mounted
            .get(&root)
            .expect("mounted worktree")
            .historical_generation_owner
            .published_text_generation(&generation_id)
            .expect("read retained generation metadata")
            .expect("retained text owner")
    };
    assert!(!warming_text.query_owners_are_ready());
    reseat(&registry, &root, &seated).await;
    install_text(&registry, &root, warming_text).await;
    seats.borrow_and_update();
    registry
        .release_decode_when_parked_for_test(fixture.path())
        .await;
    assert!(
        seat_is_occupied(&registry, &root).await,
        "the seat is the only servable generation while text warms"
    );
    assert!(
        !seats.has_changed().expect("seats channel open"),
        "no seat write means no counter advance"
    );
    let stale = registry
        .execute_query_search(&scope, core_search_request("park_gate_target"))
        .await
        .expect("the kept seat still answers search");
    assert!(
        !search_anchors(&stale).is_empty(),
        "serve-old must keep ranking the seated generation"
    );

    // Once the text owner can serve again the same park releases the seat.
    // The search's complete-generation demand may still be latched; give it
    // back through the idle release and seat again so the parked take is
    // the code under test.
    install_text(&registry, &root, ready_text).await;
    owners.release_idle(Instant::now() + IDLE_WINDOW);
    reseat(&registry, &root, &seated).await;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        registry
            .release_decode_when_parked_for_test(fixture.path())
            .await;
        if !seat_is_occupied(&registry, &root).await {
            break;
        }
        assert!(
            Instant::now() <= deadline,
            "a ready text owner frees the seat"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    registry.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_parked_worktree_releases_its_decode_once_a_running_pass_settles() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn park_pass_target() -> u32 { 7 }\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, scope) = mounted_text_query_worktree_at(
        CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners)),
        fixture.path(),
        store.path().to_path_buf(),
    )
    .await;
    let root = canonical_existing_identity(fixture.path()).expect("canonical root");
    assert!(registry.request_complete_generation(fixture.path()).await);
    let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
    wait_for_settled_owner(&registry, fixture.path()).await;
    owners.release_idle(Instant::now() + IDLE_WINDOW);

    let pass = registry
        .hold_reconcile_pass_for_test(fixture.path())
        .await
        .expect("mounted worktree");
    reseat(&registry, &root, &seated).await;
    registry
        .release_decode_when_parked_for_test(fixture.path())
        .await;
    let while_held = registry
        .execute_query_search(&scope, core_search_request("park_pass_target"))
        .await
        .expect("search still answers while the pass holds the decode");
    assert!(!while_held.served_stale);
    let while_held_names = ranked_symbol_names(&while_held, &seated);
    assert!(
        ranks_symbol(&while_held_names, "park_pass_target"),
        "a running pass keeps park_pass_target searchable: {while_held_names:?}"
    );
    assert!(
        !decoded_kinds(&owners.report(Instant::now())).is_empty(),
        "a running pass keeps the seated decode"
    );

    drop(pass);
    wait_for_no_decoded_generation(
        &owners,
        "a settled pass frees the parked decode without a wake",
    )
    .await;

    let after = registry
        .execute_query_search(&scope, core_search_request("park_pass_target"))
        .await
        .expect("search still answers after the pass settles");
    assert!(!after.served_stale);
    assert_eq!(search_anchors(&after), search_anchors(&while_held));
    assert_eq!(
        decoded_kinds(&owners.report(Instant::now())),
        [],
        "search must not re-pin the seated decode"
    );

    registry.shutdown().await;
}

/// Issue #3328: while the successor's own graph activation is still
/// pending, the held predecessor is the only servable graph
/// `graph_predecessor` answers stale reads from. A resident-owners release
/// takes the predecessor's catalog and engine bytes but must keep the
/// servable hold until the successor's activation settles.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_resident_release_keeps_the_predecessor_while_its_graph_is_pending() {
    let fixture = GitFixture::new(ALPHA_LIB_V1);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let registry = CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners));
    let root = fixture.path();
    registry
        .mount_worktree(test_project_id(), root, store.path().to_path_buf())
        .await
        .expect("mount worktree");
    assert!(registry.request_complete_generation(root).await);
    let first_seat = wait_for_live_complete_generation(&registry, root).await;
    let first = first_seat
        .generation
        .manifest()
        .generation_id
        .as_str()
        .to_owned();
    let worktree_id = first_seat
        .generation
        .snapshot()
        .worktree
        .clone()
        .expect("worktree identity");
    let first_text = wait_for_queryable_text_generation(&registry, root).await;
    install_verified_graph_store_on_text(&first_text, &first_seat);
    drop(first_seat);

    // The second publication inherits the warm graph as its predecessor;
    // keep its own activation failing so its readiness stays Pending.
    super::super::graph_activation::set_injected_activation_failures(&worktree_id, usize::MAX);
    fixture.edit("src/lib.rs", "pub fn changed_after_the_warm_graph() {}\n");
    assert!(matches!(
        registry.notify_path(root, root.join("src/lib.rs")).await,
        super::super::CodeIndexDemandAdmissionV1::Queued
    ));
    let first_id = first.clone();
    let registry_ref = &registry;
    let second_text =
        wait_until_serving_seat(registry_ref, root, SERVING_SEAT_FAILURE_CEILING, || {
            let first_id = first_id.clone();
            async move {
                registry_ref
                    .latest_text_serving_for_root(root)
                    .await
                    .filter(|text| text.metadata().manifest().generation_id.as_str() != first_id)
            }
        })
        .await;
    let held = || {
        second_text
            .held_graph_predecessor()
            .map(|held| held.metadata().manifest().generation_id.as_str().to_owned())
    };
    assert_eq!(
        held(),
        Some(first.clone()),
        "the successor holds the warm graph as its predecessor"
    );
    assert_eq!(
        second_text.code_graph_serving_readiness(),
        CodeGraphServingReadinessV1::Pending,
        "the injected failure keeps the successor's graph pending"
    );

    wait_for_queryable_text_generation(&registry, root).await;
    owners.release_idle(Instant::now() + IDLE_WINDOW);
    assert_eq!(
        held(),
        Some(first.clone()),
        "the release must keep the only servable graph"
    );
    assert!(
        second_text
            .graph_predecessor(true)
            .is_some_and(|served| served.metadata().manifest().generation_id.as_str() == first),
        "the retained predecessor still serves stale graph reads"
    );

    // Once activation settles the same release drops the hold: the
    // successor's own graph serves now and the predecessor is spare.
    super::super::graph_activation::set_injected_activation_failures(&worktree_id, 0);
    let deadline = Instant::now() + SERVING_SEAT_FAILURE_CEILING;
    while second_text.code_graph_serving_readiness() != CodeGraphServingReadinessV1::Ready {
        assert!(
            Instant::now() <= deadline,
            "clearing the failure must let activation reach ready"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    owners.release_idle(Instant::now() + IDLE_WINDOW);
    assert_eq!(held(), None, "a ready successor frees the predecessor");

    registry.shutdown().await;
}

/// Issue #3328: a parked release leaves the outgoing graph `warming` while
/// its catalog and engine are away — a read re-warms them, so the outgoing
/// is still the graph `hold_outgoing_graph` must keep for the successor,
/// not pass down to a colder predecessor.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_released_for_memory_predecessor_is_still_the_held_graph() {
    let fixture = GitFixture::new(ALPHA_LIB_V1);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let registry = CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners));
    let root = fixture.path();
    registry
        .mount_worktree(test_project_id(), root, store.path().to_path_buf())
        .await
        .expect("mount worktree");
    assert!(registry.request_complete_generation(root).await);
    let first_seat = wait_for_live_complete_generation(&registry, root).await;
    let first = first_seat
        .generation
        .manifest()
        .generation_id
        .as_str()
        .to_owned();
    let worktree_id = first_seat
        .generation
        .snapshot()
        .worktree
        .clone()
        .expect("worktree identity");
    let first_text = wait_for_queryable_text_generation(&registry, root).await;
    install_verified_graph_store_on_text(&first_text, &first_seat);
    drop(first_seat);

    // The parked release reports the outgoing `warming`: its catalog and
    // engine are away until a read re-warms them, and it is still the only
    // servable graph the successor can hold.
    let graph_store = first_text
        .interactive_graph_store()
        .expect("interactive graph store");
    graph_store.release_interactive_catalog();
    graph_store
        .release_serving_engine()
        .expect("release the serving engine");
    assert!(matches!(
        first_text.code_graph_serving_readiness(),
        CodeGraphServingReadinessV1::Warming { .. }
    ));

    super::super::graph_activation::set_injected_activation_failures(&worktree_id, usize::MAX);
    fixture.edit(
        "src/lib.rs",
        "pub fn changed_after_the_released_graph() {}\n",
    );
    assert!(matches!(
        registry.notify_path(root, root.join("src/lib.rs")).await,
        super::super::CodeIndexDemandAdmissionV1::Queued
    ));
    let first_id = first.clone();
    let registry_ref = &registry;
    let second_text =
        wait_until_serving_seat(registry_ref, root, SERVING_SEAT_FAILURE_CEILING, || {
            let first_id = first_id.clone();
            async move {
                registry_ref
                    .latest_text_serving_for_root(root)
                    .await
                    .filter(|text| text.metadata().manifest().generation_id.as_str() != first_id)
            }
        })
        .await;
    let held = || {
        second_text
            .held_graph_predecessor()
            .map(|held| held.metadata().manifest().generation_id.as_str().to_owned())
    };
    assert_eq!(
        held(),
        Some(first.clone()),
        "a released-for-memory outgoing still serves and must be held"
    );
    assert!(
        second_text
            .graph_predecessor(true)
            .is_some_and(|served| served.metadata().manifest().generation_id.as_str() == first),
        "the retained predecessor still serves stale graph reads"
    );

    registry.shutdown().await;
}

/// Eight enrolled worktrees is the daemon project-server cap. After they
/// park, none of them may keep a whole decoded generation just because
/// enrollment seated one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn eight_parked_worktrees_keep_no_decoded_generations() {
    let fixtures = (0..8)
        .map(|ordinal| {
            let source = format!("pub fn symbol_{ordinal}() -> u32 {{ {ordinal} }}\n");
            GitFixture::new(&[("src/lib.rs", source.as_str())])
        })
        .collect::<Vec<_>>();
    let stores = (0..8)
        .map(|_| TempDir::new().expect("store root"))
        .collect::<Vec<_>>();
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let mut registry =
        CodeIndexSchedulerRegistryV1::new(8).with_resident_owners(Arc::clone(&owners));
    let mut scopes = Vec::new();
    for (fixture, store) in fixtures.iter().zip(&stores) {
        let (next, scope) =
            mounted_text_query_worktree_at(registry, fixture.path(), store.path().to_path_buf())
                .await;
        registry = next;
        scopes.push(scope);
    }

    wait_for_no_decoded_generation(
        &owners,
        "eight parked worktrees must not retain eight seated decodes",
    )
    .await;

    let mut found = Vec::new();
    for (ordinal, (fixture, scope)) in fixtures.iter().zip(&scopes).enumerate() {
        let search = registry
            .execute_query_search(scope, core_search_request(&format!("symbol_{ordinal}")))
            .await
            .expect("each parked worktree still answers search");
        assert!(!search.served_stale, "{}", fixture.path().display());
        let text = registry
            .latest_text_serving_for_root(fixture.path())
            .await
            .expect("parked text owner");
        assert_eq!(
            search.generation.as_str(),
            text.metadata().manifest().generation_id.as_str(),
            "parked search must serve this worktree's text generation"
        );
        found.push(search);
    }
    assert_eq!(
        decoded_kinds(&owners.report(Instant::now())),
        [],
        "search across the eight worktrees must not re-pin their decodes"
    );
    for (ordinal, (fixture, search)) in fixtures.iter().zip(&found).enumerate() {
        assert!(
            registry.request_complete_generation(fixture.path()).await,
            "complete-generation demand reaches parked worktree {ordinal}"
        );
        let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
        let names = ranked_symbol_names(search, &seated);
        assert!(
            ranks_symbol(&names, &format!("symbol_{ordinal}")),
            "symbol_{ordinal} must remain searchable after park: {names:?}"
        );
    }

    registry.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_idle_worktree_gives_back_its_decode_and_search_still_answers_fresh() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, scope) = mounted_core_query_worktree_in(
        CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners)),
        &fixture,
        &store,
    )
    .await;
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    assert!(text.query_owners_are_ready());
    wait_for_settled_owner(&registry, fixture.path()).await;
    wait_for_worker_phase(&registry, fixture.path(), CodeIndexWorkerPhaseV1::Parked).await;
    // Park drops the publish-time seat. A complete read is what renews it.
    assert!(registry.request_complete_generation(fixture.path()).await);
    let generation = {
        let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
        seated
            .generation()
            .manifest()
            .generation_id
            .as_str()
            .to_owned()
    };
    let fresh = registry
        .execute_query_search(&scope, core_search_request("main"))
        .await
        .expect("the seated generation answers");
    assert!(!fresh.served_stale);
    assert_eq!(fresh.generation.as_str(), generation);

    let used = owners.report(Instant::now());
    assert_eq!(
        rows(&used),
        [(
            ResidentOwnerKindV1::DecodedGeneration,
            generation.clone(),
            true
        )],
        "a worktree that just served a complete read holds one protected decode"
    );
    assert_eq!(used.unmeasured_owners, 0);
    let decoded_bytes = used.measured_bytes;
    assert_ne!(decoded_bytes, 0, "the decode reports the bytes it holds");

    let mut receipts = registry.subscribe_cadence_receipts();
    receipts.borrow_and_update();
    let later = Instant::now() + IDLE_WINDOW;
    let released = owners.release_idle(later);
    assert_eq!(
        released
            .iter()
            .map(|release| (release.kind, release.cause, release.bytes.measured()))
            .collect::<Vec<_>>(),
        [(
            ResidentOwnerKindV1::DecodedGeneration,
            ResidentOwnerReleaseCauseV1::Idle,
            Some(decoded_bytes)
        )]
    );
    let idle = owners.report(later);
    assert_eq!(rows(&idle), []);
    assert_eq!(idle.measured_bytes, 0);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        !receipts.has_changed().unwrap(),
        "a worktree with no refused work is not woken, so nothing re-decodes"
    );
    assert_eq!(owners.report(later).measured_bytes, 0);

    let staleness = registry
        .dashboard_freshness_read(fixture.path())
        .await
        .expect("freshness reads")
        .expect("mounted worktree")
        .staleness_state;
    assert_eq!(
        staleness,
        Some(CodeIndexStalenessStateV1::Fresh),
        "status keeps reporting the released generation as the fresh seat"
    );
    let after = registry
        .execute_query_search(&scope, core_search_request("main"))
        .await
        .expect("search keeps serving after the decode is released");
    assert!(
        !after.served_stale,
        "the released worktree still answers current"
    );
    assert_eq!(after.generation.as_str(), generation);
    assert_eq!(
        after.authorized.fallback.ordered_candidates,
        fresh.authorized.fallback.ordered_candidates
    );

    registry.shutdown().await;
}

/// The decode a complete read demands can seat between that read's miss and
/// its look at the slot. The read serves that seat instead of refusing it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_complete_read_serves_the_seat_its_demand_lands_after_its_miss() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, scope) = mounted_core_query_worktree_in(
        CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners)),
        &fixture,
        &store,
    )
    .await;
    wait_for_settled_owner(&registry, fixture.path()).await;
    assert_eq!(owners.release_idle(Instant::now() + IDLE_WINDOW).len(), 1);
    assert!(
        registry
            .latest_complete_serving_for_test(fixture.path())
            .await
            .is_none(),
        "only the text owner stays seated"
    );

    let root = canonical_existing_identity(fixture.path()).expect("canonical fixture");
    let (missed, release_probe) = registry.pause_next_complete_seat_probe_miss(root);
    let read = tokio::spawn({
        let registry = registry.clone();
        let scope = scope.clone();
        async move {
            registry
                .latest_complete_fresh_for_scope_awaiting_seat(
                    &scope,
                    std::time::Instant::now() + SERVING_SEAT_FAILURE_CEILING,
                )
                .await
        }
    });
    missed
        .await
        .expect("the read misses before the decode seats");
    let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
    release_probe.send(()).expect("the probe waits at its gate");

    let served = read.await.expect("read task").expect(
        "a seat that landed after the miss serves the read instead of ending it unavailable",
    );
    assert_eq!(
        served.generation.manifest().generation_id,
        seated.generation.manifest().generation_id
    );

    registry.shutdown().await;
}

/// A module with documented items, a struct with methods, cross-module calls
/// and a clone-sized body, so a decode holds every kind of page record.
fn linked_module(ordinal: usize) -> (String, String) {
    let next = (ordinal + 1) % 24;
    (
        format!("src/module_{ordinal:02}.rs"),
        format!(
            "//! Module {ordinal}.\nuse crate::module_{next:02}::transform_{next};\n\n\
             /// Transform the input for module {ordinal}.\n\
             pub fn transform_{ordinal}(input: &str, limit: usize) -> usize {{\n    \
             let mut total = 0;\n    for (index, part) in input.trim().split(',').enumerate() {{\n        \
             if index >= limit {{ break; }}\n        total += part.len() * {ordinal};\n    }}\n    total\n}}\n\n\
             pub fn describe_{ordinal}(value: u64) -> String {{\n    let label = format!(\"{{value}}-{ordinal}\");\n    \
             transform_{next}(&label, 3);\n    label.to_uppercase()\n}}\n\n\
             pub struct Holder{ordinal} {{\n    values: Vec<u32>,\n}}\n\n\
             impl Holder{ordinal} {{\n    pub fn total(&self) -> u32 {{\n        self.values.iter().sum()\n    }}\n}}\n"
        ),
    )
}

/// Linked worktrees sealing identical content serve one decode between them.
/// Each seals its own generation, yet the inventory reports a single
/// `decoded_generation` row naming both worktrees, holding the content once
/// plus each worktree's own evidence, and the idle window gives all of it
/// back, down to the disk-backed state a restart leaves.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn linked_worktrees_on_identical_content_hold_one_decoded_generation() {
    let modules = (0..24).map(linked_module).collect::<Vec<_>>();
    let files = modules
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&files);
    let linked_parent = TempDir::new().expect("linked worktree parent");
    let linked = linked_parent.path().join("linked");
    git(
        fixture.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "linked",
            linked.to_str().expect("linked worktree path"),
            "main",
        ],
    );
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, primary) = mounted_core_query_worktree_at(
        CodeIndexSchedulerRegistryV1::new(2).with_resident_owners(Arc::clone(&owners)),
        fixture.path(),
        store.path().join("primary"),
    )
    .await;
    registry
        .execute_query_search(&primary, core_search_request("transform_3"))
        .await
        .expect("the primary worktree answers");
    assert!(registry.request_complete_generation(fixture.path()).await);
    wait_for_live_complete_generation(&registry, fixture.path()).await;
    let alone = owners.report(Instant::now());

    let (registry, secondary) =
        mounted_core_query_worktree_at(registry, &linked, store.path().join("linked")).await;
    registry
        .execute_query_search(&secondary, core_search_request("transform_3"))
        .await
        .expect("the linked worktree answers");
    assert!(registry.request_complete_generation(&linked).await);
    wait_for_live_complete_generation(&registry, &linked).await;
    // A seat wait returns from inside the pass that seated, and a demand that
    // landed mid-pass queues a follow-up pass. A running pass keeps its decode
    // busy, so an idle release would skip it.
    for root in [fixture.path(), linked.as_path()] {
        wait_for_worker_phase(&registry, root, CodeIndexWorkerPhaseV1::Parked).await;
        wait_for_settled_owner(&registry, root).await;
    }
    let both = owners.report(Instant::now());

    let decoded = |report: &ResidentOwnersReportV1| {
        report
            .owners
            .iter()
            .filter(|row| row.kind == ResidentOwnerKindV1::DecodedGeneration)
            .map(|row| {
                (
                    row.holders
                        .iter()
                        .map(|holder| holder.worktree_id.clone())
                        .collect::<Vec<_>>(),
                    row.content_digest.is_some(),
                    row.bytes.measured(),
                )
            })
            .collect::<Vec<_>>()
    };
    let mut worktrees = vec![primary.worktree_id.clone(), secondary.worktree_id.clone()];
    worktrees.sort();
    let alone_decoded = decoded(&alone);
    let [(alone_worktrees, true, Some(alone_bytes))] = alone_decoded.as_slice() else {
        panic!("one decoded owner must serve the primary worktree: {alone_decoded:?}");
    };
    assert_eq!(alone_worktrees, &vec![primary.worktree_id.clone()]);
    assert_eq!(alone.measured_bytes, *alone_bytes);

    let both_decoded = decoded(&both);
    let [(both_worktrees, true, Some(both_bytes))] = both_decoded.as_slice() else {
        panic!("one content-addressed decode must serve both worktrees: {both_decoded:?}");
    };
    assert_eq!(
        both_worktrees, &worktrees,
        "one decode row must name both worktrees"
    );
    assert_eq!(both.measured_bytes, *both_bytes);
    assert!(
        both_bytes > alone_bytes,
        "the second owner still contributes its own manifest evidence"
    );
    assert!(
        *both_bytes < alone_bytes.saturating_mul(2),
        "identical content must not retain two full decodes"
    );

    let later = Instant::now() + IDLE_WINDOW;
    let released = owners.release_idle(later);
    assert_eq!(
        released
            .iter()
            .map(|release| (release.kind, release.cause))
            .collect::<Vec<_>>(),
        [
            (
                ResidentOwnerKindV1::DecodedGeneration,
                ResidentOwnerReleaseCauseV1::Idle
            ),
            (
                ResidentOwnerKindV1::DecodedGeneration,
                ResidentOwnerReleaseCauseV1::Idle
            ),
        ]
    );
    assert_eq!(
        released
            .iter()
            .map(|release| release.bytes.measured().unwrap_or(0))
            .sum::<u64>(),
        *both_bytes,
        "the two releases give back exactly what the shared row held"
    );
    let idle = owners.report(later);
    assert_eq!(decoded(&idle), []);
    assert_eq!(idle.measured_bytes, 0);

    registry.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn generation_swaps_keep_retained_bytes_flat() {
    const FIRST: &str = "fn main() { first(); }\nfn first() {}\n";
    const SECOND: &str = "fn main() { second(); }\nfn second() {}\n";
    let fixture = GitFixture::new(&[("src/main.rs", FIRST)]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, _) = mounted_core_query_worktree_in(
        CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners)),
        &fixture,
        &store,
    )
    .await;
    let mut generation = wait_for_live_complete_generation(&registry, fixture.path())
        .await
        .generation()
        .manifest()
        .generation_id
        .clone();
    let decode_rows = |report: &ResidentOwnersReportV1| {
        report
            .owners
            .iter()
            .filter(|row| row.kind == ResidentOwnerKindV1::DecodedGeneration)
            .count()
    };
    let mut retained = vec![owners.report(Instant::now()).measured_bytes];
    let mut row_counts = vec![decode_rows(&owners.report(Instant::now()))];
    for swap in 1..=6 {
        let content = if swap % 2 == 0 { FIRST } else { SECOND };
        fixture.edit("src/main.rs", content);
        git(fixture.path(), &["commit", "-qam", &format!("swap {swap}")]);
        assert!(matches!(
            registry
                .notify_path(fixture.path(), fixture.path().join("src/main.rs"))
                .await,
            super::super::CodeIndexDemandAdmissionV1::Queued
        ));
        generation = wait_for_generation_change(&registry, fixture.path(), &generation).await;
        let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
        assert_eq!(seated.generation().manifest().generation_id, generation);
        let report = owners.report(Instant::now());
        retained.push(report.measured_bytes);
        row_counts.push(decode_rows(&report));
    }

    assert_eq!(
        row_counts,
        [1, 1, 1, 1, 1, 1, 1],
        "one decode per worktree, never a pile"
    );
    assert_eq!(
        [retained[4], retained[6]],
        [retained[2]; 2],
        "each return to the first tree retains exactly what the previous return did"
    );
    assert_eq!([retained[5]], [retained[3]]);

    registry.shutdown().await;
}

/// An increment keeps the documents it re-extracted for the next edit's
/// incremental reparse. The inventory reports them as the worktree's own
/// holding and its idle window gives them back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_increment_reports_its_retained_parses_and_the_idle_window_releases_them() {
    let fixture = GitFixture::new(&with_untouched_fillers(&[
        ("src/main.rs", "fn main() { first(); }\nfn first() {}\n"),
        ("src/lib.rs", "pub fn untouched() {}\n"),
    ]));
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, _) = mounted_core_query_worktree_in(
        CodeIndexSchedulerRegistryV1::new(1).with_resident_owners(Arc::clone(&owners)),
        &fixture,
        &store,
    )
    .await;
    let cold = wait_for_live_complete_generation(&registry, fixture.path())
        .await
        .generation()
        .manifest()
        .generation_id
        .clone();
    let retained_parses = |report: &ResidentOwnersReportV1| {
        report
            .owners
            .iter()
            .filter(|row| row.kind == ResidentOwnerKindV1::RetainedParses)
            .map(|row| {
                (
                    row.holders.len(),
                    row.holders[0].holding.clone(),
                    row.protected,
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(
        retained_parses(&owners.report(Instant::now())),
        [],
        "a full build retains no parse"
    );

    fixture.edit("src/main.rs", "fn main() { second(); }\nfn second() {}\n");
    git(fixture.path(), &["commit", "-qam", "edit"]);
    assert!(matches!(
        registry
            .notify_path(fixture.path(), fixture.path().join("src/main.rs"))
            .await,
        super::super::CodeIndexDemandAdmissionV1::Queued
    ));
    wait_for_generation_change(&registry, fixture.path(), &cold).await;
    assert_eq!(
        retained_parses(&owners.report(Instant::now())),
        [(1, ResidentHoldingV1::Worktree, false)],
        "the re-extracted file is retained by the worktree and pressure may shed it"
    );

    let released = owners.release_idle(Instant::now() + IDLE_WINDOW);
    assert!(
        released.iter().any(
            |release| release.kind == ResidentOwnerKindV1::RetainedParses
                && release.cause == ResidentOwnerReleaseCauseV1::Idle
        ),
        "{released:?}"
    );
    assert_eq!(retained_parses(&owners.report(Instant::now())), []);

    registry.shutdown().await;
}

/// A pass lets go of the sources it captured once its build is sealed, and
/// the shared byte pool then frees them instead of keeping each one
/// allocated behind a dead weak entry.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_settled_index_keeps_no_captured_source_allocated() {
    let fixture = GitFixture::new(&[
        ("src/main.rs", "fn main() { helper(); }\n"),
        ("src/helper.rs", "pub fn helper() {}\n"),
        ("src/other.rs", "pub fn other() {}\n"),
    ]);
    let store = TempDir::new().expect("store root");
    let (registry, _) =
        mounted_core_query_worktree_in(CodeIndexSchedulerRegistryV1::new(1), &fixture, &store)
            .await;
    wait_for_settled_owner(&registry, fixture.path()).await;

    let stats = registry.byte_pool_stats();
    assert_eq!(
        (stats.source_allocations, stats.live_sources),
        (0, 0),
        "{stats:?}"
    );

    registry.shutdown().await;
}

/// The receipts retained now, the mark [`next_receipt_trigger`] reads past.
fn receipt_mark(receipts: &mut tokio::sync::watch::Receiver<CodeIndexCadenceTelemetryV1>) -> usize {
    receipts.borrow_and_update().receipts().len()
}

/// The trigger of the first receipt recorded after `mark`. The pass that
/// answers an action can owe a follow-up whose receipt lands before this
/// reader runs, so the latest receipt need not be the action's.
async fn next_receipt_trigger(
    receipts: &mut tokio::sync::watch::Receiver<CodeIndexCadenceTelemetryV1>,
    mark: usize,
) -> CodeIndexCadenceTriggerV1 {
    tokio::time::timeout(Duration::from_mins(1), async {
        loop {
            if let Some(receipt) = receipts.borrow_and_update().receipts().nth(mark) {
                return receipt.trigger;
            }
            receipts
                .changed()
                .await
                .expect("the cadence channel stays open while the registry lives");
        }
    })
    .await
    .expect("a pass records its receipt")
}

/// Mount a worktree whose first text build the resident-memory authority
/// refuses: the ledger leaves 1 GiB below the watermark, under the builder's
/// 1.5 GiB floor, until the returned reservation drops.
async fn mount_with_refused_text_build(
    fixture: &GitFixture,
    store: &TempDir,
    owners: &Arc<ResidentOwnersV1>,
) -> (
    CodeIndexSchedulerRegistryV1,
    ProcessSharedMemoryReservationV1,
    tokio::sync::watch::Receiver<CodeIndexCadenceTelemetryV1>,
) {
    const GIB: u64 = 1024 * 1024 * 1024;
    let limit = NonZeroU64::new(16 * GIB).unwrap();
    let pressure = Arc::new(ResidentMemoryPressureV1::new(limit));
    let high_watermark = pressure.high_watermark_bytes();
    let resident_memory = Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure));
    let blocker = resident_memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("test-held-memory").unwrap(),
            NonZeroU64::new(high_watermark - GIB).unwrap(),
        )
        .expect("the blocker fits the ledger");
    let registry = CodeIndexSchedulerRegistryV1::with_resident_memory(1, resident_memory)
        .with_resident_owners(Arc::clone(owners));
    let mut receipts = registry.subscribe_cadence_receipts();
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    tokio::time::sleep(Duration::from_secs(1)).await;
    wait_for_worker_phase(&registry, fixture.path(), CodeIndexWorkerPhaseV1::Parked).await;
    receipts.borrow_and_update();
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(
        !receipts.has_changed().unwrap(),
        "a refused build parks the worker instead of spinning continuations"
    );
    assert!(
        registry
            .latest_text_serving_for_root(fixture.path())
            .await
            .is_none(),
        "the refused build left no queryable text owner"
    );
    (registry, blocker, receipts)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_text_build_refused_for_memory_retries_when_memory_is_given_back() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, blocker, mut receipts) =
        mount_with_refused_text_build(&fixture, &store, &owners).await;

    let mark = receipt_mark(&mut receipts);
    drop(blocker);
    owners.note_headroom();

    assert_eq!(
        next_receipt_trigger(&mut receipts, mark).await,
        CodeIndexCadenceTriggerV1::MemoryHeadroom
    );
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    assert!(text.query_owners_are_ready());

    registry.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_text_build_retries_when_a_reservation_it_waited_on_drops() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, blocker, mut receipts) =
        mount_with_refused_text_build(&fixture, &store, &owners).await;

    let mark = receipt_mark(&mut receipts);
    drop(blocker);

    assert_eq!(
        next_receipt_trigger(&mut receipts, mark).await,
        CodeIndexCadenceTriggerV1::MemoryHeadroom
    );
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    assert!(
        text.query_owners_are_ready(),
        "the dropped reservation, not an owner release, woke the refused build"
    );

    registry.shutdown().await;
}

async fn owner_passes_started(registry: &CodeIndexSchedulerRegistryV1, root: &Path) -> u64 {
    registry
        .subscribe_owner_activity(root)
        .await
        .expect("mounted worktree activity")
        .passes()
        .started
}

/// Mount with an already planned executor while admission is held, so the
/// standing charges exercise build admission rather than runtime planning.
async fn mount_cold_build_with_workers(
    registry: &CodeIndexSchedulerRegistryV1,
    fixture: &GitFixture,
    store: &TempDir,
    workers: u16,
) {
    let admission = registry.background_reconcile_admission();
    let permits = u32::try_from(admission.available_permits()).expect("admission permit count");
    assert!(permits > 0, "the fresh registry has background admission");
    let _held = admission
        .acquire_many(permits)
        .await
        .expect("hold all background admission");
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount scheduler");
    let runtime = CodeIndexWorkerRuntimeV1::build(
        CodeIndexWorkerSelectionV1::Exact { workers },
        usize::from(workers),
        registry.resident_memory.snapshot().limit_bytes,
    )
    .expect("plan the owned executor before admitting the build");
    let mounted = registry.mounted.lock().await;
    mounted
        .get(fixture.path())
        .expect("mounted worktree")
        .scheduler
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .bind_worker_runtime(runtime);
}

async fn wait_for_cold_build_memory_park(registry: &CodeIndexSchedulerRegistryV1, root: &Path) {
    super::wait_for_owner(
        registry,
        root,
        SERVING_SEAT_FAILURE_CEILING,
        "a cold build parked for resident memory",
        || async {
            registry
                .dashboard_freshness(root)
                .await
                .and_then(|freshness| freshness.parked)
                .and_then(|parked| parked.blocked_reason)
                .filter(|reason| *reason == CodeIndexBuildBlockedReasonV1::ResidentMemory)
        },
    )
    .await;
    wait_for_worker_phase(registry, root, CodeIndexWorkerPhaseV1::Parked).await;
    // The source arrival stays pending while memory gates reconstruction.
    // Quiescence means the pass finished, not that its unpaid arrival vanished.
    super::wait_for_quiescent_owner_pass(registry, root).await;
}

async fn assert_cold_build_stays_parked(registry: &CodeIndexSchedulerRegistryV1, root: &Path) {
    let refused = owner_passes_started(registry, root).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        owner_passes_started(registry, root).await,
        refused,
        "a memory-parked build must stay quiescent until its full requirement fits"
    );
    assert_eq!(
        registry
            .dashboard_freshness(root)
            .await
            .and_then(|freshness| freshness.parked)
            .and_then(|parked| parked.blocked_reason),
        Some(CodeIndexBuildBlockedReasonV1::ResidentMemory)
    );
    assert!(
        registry.latest_text_serving_for_root(root).await.is_none(),
        "a refused cold build must not publish a serving text owner"
    );
    assert!(
        registry.latest_generation_id(root).await.is_none(),
        "a refused cold build must not publish a durable generation"
    );
}

fn cold_build_worker_bytes(memory: &ProcessResidentMemoryV1) -> u64 {
    let component = ResidentMemoryComponentIdV1::new(
        super::super::reconcile::CODE_INDEX_WORKER_RESIDENT_COMPONENT_V1,
    )
    .unwrap();
    memory
        .snapshot()
        .charges
        .iter()
        .filter(|charge| charge.key.component == component)
        .map(|charge| charge.bytes)
        .sum()
}

/// Real retained construction outgrows the room beside one installed worker.
/// Its release cannot admit reconstruction, even through an unrelated wake.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cold_build_refused_during_construction_stays_parked_until_reconstruction_fits() {
    const MIB: u64 = 1024 * 1024;
    const GIB: u64 = 1024 * MIB;
    let files = (0..160)
        .map(|file| {
            let mut source = String::new();
            for function in 0..80 {
                writeln!(
                    source,
                    "pub fn charged_{file:03}_{function:03}() -> u32 {{ {function} }}"
                )
                .expect("write fixture source");
            }
            (format!("src/charged_{file:03}.rs"), source)
        })
        .collect::<Vec<_>>();
    let borrowed = files
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&borrowed);
    let store = TempDir::new().expect("store root");
    let limit = NonZeroU64::new(16 * GIB).unwrap();
    let ledger = Arc::new(OnceLock::<Weak<ProcessResidentMemoryV1>>::new());
    let construction_peak = Arc::new(AtomicU64::new(0));
    let worker_peak = Arc::new(AtomicU64::new(0));
    let construction = ResidentMemoryComponentIdV1::new("code_index.construction.v1").unwrap();
    let sampler = {
        let ledger = Arc::clone(&ledger);
        let construction_peak = Arc::clone(&construction_peak);
        let worker_peak = Arc::clone(&worker_peak);
        Arc::new(move || {
            if let Some(memory) = ledger.get().and_then(Weak::upgrade) {
                construction_peak.fetch_max(
                    memory.snapshot().process_shared_charge_for(construction),
                    Ordering::AcqRel,
                );
                worker_peak.fetch_max(cold_build_worker_bytes(&memory), Ordering::AcqRel);
            }
            // Observe real ledger charges without supplying an RSS estimate.
            None
        })
    };
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(limit, sampler));
    let memory = Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::clone(&pressure),
    ));
    ledger.set(Arc::downgrade(&memory)).unwrap();
    let mut standing = memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("test-standing-memory").unwrap(),
            NonZeroU64::new(limit.get() - 130 * MIB).unwrap(),
        )
        .expect("standing charge leaves 130 MiB");
    let foreign = memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("test-unrelated-byte").unwrap(),
            NonZeroU64::MIN,
        )
        .expect("unrelated byte fits");
    let registry = CodeIndexSchedulerRegistryV1::with_resident_memory(1, Arc::clone(&memory))
        .with_resident_owners(Arc::new(ResidentOwnersV1::new(IDLE_WINDOW)));
    mount_cold_build_with_workers(&registry, &fixture, &store, 1).await;
    wait_for_cold_build_memory_park(&registry, fixture.path()).await;
    assert_eq!(worker_peak.load(Ordering::Acquire), 128 * MIB);
    assert!(
        construction_peak.load(Ordering::Acquire) > 0,
        "the actual builder must acquire construction bytes before refusing growth"
    );
    assert_eq!(memory.snapshot().process_shared_charge_for(construction), 0);
    assert_eq!(cold_build_worker_bytes(&memory), 0);
    assert_eq!(memory.snapshot().used_bytes, standing.reserved_bytes() + 1);
    assert_cold_build_stays_parked(&registry, fixture.path()).await;

    let mut headroom = pressure.subscribe_headroom();
    drop(headroom.borrow_and_update());
    memory.wait_for_headroom(1, limit.get());
    drop(foreign);
    assert!(
        headroom
            .has_changed()
            .expect("headroom publisher remains open")
    );
    assert_cold_build_stays_parked(&registry, fixture.path()).await;

    // Leave room for the 1.5 GiB text build below the 14.4 GiB watermark.
    standing
        .shrink_to(12 * GIB)
        .expect("release external standing memory");
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    assert_exact_and_lexical_retrieval(&text, "charged_159_079");
    registry.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_cold_build_recovers_from_a_stale_starting_measurement() {
    const GIB: u64 = 1024 * 1024 * 1024;
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn stale_sample_target() {}\n")]);
    let store = TempDir::new().expect("store root");
    let limit = NonZeroU64::new(16 * GIB).unwrap();
    let outside = Arc::new(AtomicU64::new(8 * GIB));
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(limit, {
        let outside = Arc::clone(&outside);
        Arc::new(move || {
            let bytes = outside.load(Ordering::Acquire);
            Some(ProcessResidentSampleV1 {
                resident_bytes: bytes,
                unreclaimable_bytes: bytes,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        })
    }));
    let memory = Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::clone(&pressure),
    ));
    pressure.sample_and_publish();
    outside.store(15 * GIB, Ordering::Release);
    let registry = CodeIndexSchedulerRegistryV1::with_resident_memory(1, Arc::clone(&memory))
        .with_resident_owners(Arc::new(ResidentOwnersV1::new(IDLE_WINDOW)));
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount scheduler");
    wait_for_cold_build_memory_park(&registry, fixture.path()).await;
    assert!(
        pressure.state().is_over_budget(),
        "fresh admission must read 15 GiB"
    );
    assert_eq!(memory.snapshot().used_bytes, 0);
    assert_cold_build_stays_parked(&registry, fixture.path()).await;

    outside.store(11 * GIB, Ordering::Release);
    pressure.sample_and_publish();
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    assert_exact_and_lexical_retrieval(&text, "stale_sample_target");
    registry.shutdown().await;
}

/// External occupancy starts only after A's worker reservation exists, and
/// persists after A unwinds. Tracked occupancy belongs to another worktree;
/// untracked occupancy has its own atomic lifetime outside the ledger.
async fn cold_build_recovers_after_external_burst(tracked: bool) {
    const GIB: u64 = 1024 * 1024 * 1024;
    const MIB: u64 = 1024 * 1024;
    const BURST: u64 = 4 * GIB + GIB / 2;
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn external_burst_target() {}\n")]);
    let store = TempDir::new().expect("store root");
    let limit = NonZeroU64::new(16 * GIB).unwrap();
    let ledger = Arc::new(OnceLock::<Weak<ProcessResidentMemoryV1>>::new());
    let triggered = Arc::new(AtomicBool::new(false));
    let burst = Arc::new(AtomicU64::new(0));
    let foreign = Arc::new(Mutex::new(None::<ResidentMemoryReservationV1>));
    let worker_peak = Arc::new(AtomicU64::new(0));
    let foreign_key = ResidentMemoryKeyV1 {
        project_id: test_project_id(),
        worktree_id: WorktreeId::new("worktree.other").unwrap(),
        generation_id: CodeGenerationId::new("generation.v1.other").unwrap(),
        component: ResidentMemoryComponentIdV1::new("test-overlapping-build").unwrap(),
    };
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(limit, {
        let ledger = Arc::clone(&ledger);
        let triggered = Arc::clone(&triggered);
        let burst = Arc::clone(&burst);
        let foreign = Arc::clone(&foreign);
        let worker_peak = Arc::clone(&worker_peak);
        let foreign_key = foreign_key.clone();
        Arc::new(move || {
            let workers = ledger.get().and_then(Weak::upgrade).map_or(0, |memory| {
                let workers = cold_build_worker_bytes(&memory);
                worker_peak.fetch_max(workers, Ordering::AcqRel);
                if workers > 0 && !triggered.swap(true, Ordering::AcqRel) {
                    if tracked {
                        *foreign.lock().expect("foreign reservation") = Some(
                            memory
                                .reserve(foreign_key.clone(), NonZeroU64::new(BURST).unwrap())
                                .expect("foreign worktree reserves its own burst"),
                        );
                    }
                    burst.store(BURST, Ordering::Release);
                }
                workers
            });
            let bytes = 10 * GIB + burst.load(Ordering::Acquire) + workers;
            Some(ProcessResidentSampleV1 {
                resident_bytes: bytes,
                unreclaimable_bytes: bytes,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        })
    }));
    let memory = Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::clone(&pressure),
    ));
    ledger.set(Arc::downgrade(&memory)).unwrap();
    pressure.sample_and_publish();
    let registry = CodeIndexSchedulerRegistryV1::with_resident_memory(1, Arc::clone(&memory))
        .with_resident_owners(Arc::new(ResidentOwnersV1::new(IDLE_WINDOW)));
    mount_cold_build_with_workers(&registry, &fixture, &store, 2).await;
    wait_for_cold_build_memory_park(&registry, fixture.path()).await;
    assert!(triggered.load(Ordering::Acquire));
    assert_eq!(worker_peak.load(Ordering::Acquire), 256 * MIB);
    assert_eq!(cold_build_worker_bytes(&memory), 0);
    assert_eq!(burst.load(Ordering::Acquire), BURST);
    assert_eq!(
        memory.snapshot().charge_for(&foreign_key),
        if tracked { BURST } else { 0 }
    );
    assert!(pressure.sample_and_publish().unwrap().1.is_over_budget());
    assert_cold_build_stays_parked(&registry, fixture.path()).await;

    burst.store(0, Ordering::Release);
    drop(foreign.lock().expect("foreign reservation").take());
    assert!(!pressure.sample_and_publish().unwrap().1.is_over_budget());
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    assert_exact_and_lexical_retrieval(&text, "external_burst_target");
    registry.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_cold_build_recovers_when_an_overlapping_worktree_releases() {
    cold_build_recovers_after_external_burst(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_cold_build_recovers_when_untracked_external_memory_releases() {
    cold_build_recovers_after_external_burst(false).await;
}

/// A successor refused inside its predecessor's projection keeps its complete
/// reconstruction requirement after that already-admitted projection finishes.
/// The sealed predecessor stays authoritative until external memory releases.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_nested_successor_memory_refusal_survives_predecessor_projection_completion() {
    const MIB: u64 = 1024 * 1024;
    const GIB: u64 = 1024 * MIB;
    let fixture = GitFixture::new(ALPHA_LIB_V1);
    let store = TempDir::new().expect("store root");
    let limit = NonZeroU64::new(16 * GIB).unwrap();
    let ledger = Arc::new(OnceLock::<Weak<ProcessResidentMemoryV1>>::new());
    let pool = Arc::new(OnceLock::<Weak<super::SharedCodeIndexBytePoolV1>>::new());
    let clone_baseline = Arc::new(AtomicU64::new(0));
    let external_bytes = Arc::new(AtomicU64::new(1));
    let observing = Arc::new(AtomicBool::new(false));
    let construction_baseline = Arc::new(AtomicU64::new(0));
    let construction_peak = Arc::new(AtomicU64::new(0));
    let worker_peak = Arc::new(AtomicU64::new(0));
    let construction_seen = Arc::new(tokio::sync::Notify::new());
    let construction = ResidentMemoryComponentIdV1::new("code_index.construction.v1").unwrap();
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(limit, {
        let ledger = Arc::clone(&ledger);
        let pool = Arc::clone(&pool);
        let clone_baseline = Arc::clone(&clone_baseline);
        let external_bytes = Arc::clone(&external_bytes);
        let observing = Arc::clone(&observing);
        let construction_baseline = Arc::clone(&construction_baseline);
        let construction_peak = Arc::clone(&construction_peak);
        let worker_peak = Arc::clone(&worker_peak);
        let construction_seen = Arc::clone(&construction_seen);
        Arc::new(move || {
            if observing.load(Ordering::Acquire)
                && let Some(memory) = ledger.get().and_then(Weak::upgrade)
            {
                let bytes = memory.snapshot().process_shared_charge_for(construction);
                let baseline = construction_baseline.load(Ordering::Acquire);
                if bytes > baseline {
                    construction_peak.fetch_max(bytes - baseline, Ordering::AcqRel);
                    if let Some(pool) = pool.get().and_then(Weak::upgrade) {
                        let stats = pool.physical_artifacts.stats();
                        if stats.clone_payloads_computed + stats.clone_payloads_reused
                            > clone_baseline.load(Ordering::Acquire)
                        {
                            external_bytes.store(limit.get(), Ordering::Release);
                            construction_seen.notify_one();
                        }
                    }
                }
                worker_peak.fetch_max(cold_build_worker_bytes(&memory), Ordering::AcqRel);
            }
            let bytes = external_bytes.load(Ordering::Acquire);
            Some(ProcessResidentSampleV1 {
                resident_bytes: bytes,
                unreclaimable_bytes: bytes,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        })
    }));
    let memory = Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::clone(&pressure),
    ));
    ledger.set(Arc::downgrade(&memory)).unwrap();
    let registry = CodeIndexSchedulerRegistryV1::with_resident_memory(1, Arc::clone(&memory))
        .with_resident_owners(Arc::new(ResidentOwnersV1::new(IDLE_WINDOW)));
    pool.set(Arc::downgrade(&registry.byte_pool)).unwrap();
    let root = canonical_existing_identity(fixture.path()).expect("canonical fixture");
    let (projection_started, release_projection) =
        registry.pause_next_opened_published_text_projection(root);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount predecessor");
    tokio::time::timeout(SERVING_SEAT_FAILURE_CEILING, projection_started)
        .await
        .expect("predecessor reaches its text projection")
        .expect("predecessor projection gate stays armed");
    assert!(
        registry
            .query_ready_diagnostics_identity(fixture.path(), None)
            .await
            .is_none()
    );
    let clone_work = || {
        let stats = registry.byte_pool.physical_artifacts.stats();
        stats.clone_payloads_computed + stats.clone_payloads_reused
    };
    let before_successor = clone_work();
    clone_baseline.store(before_successor, Ordering::Release);
    let scheduler = registry
        .scheduler_handle(fixture.path())
        .await
        .expect("scheduler");
    let (worker_bytes, predecessor) = {
        let scheduler = scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let predecessor = scheduler
            .publication
            .read_publication_pointer()
            .expect("predecessor sealed identity")
            .expect("predecessor is sealed before projection");
        let _workers = scheduler
            .ensure_worker_plan()
            .expect("installed worker plan");
        (
            tracedecay_code_index::parallelism::worker_reservation_bytes(
                tracedecay_code_index::parallelism::indexing_workers(),
            ),
            CodeGenerationId::new(predecessor.generation_id).unwrap(),
        )
    };
    let baseline = memory.snapshot().process_shared_charge_for(construction);
    construction_baseline.store(baseline, Ordering::Release);
    let mut standing = memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("test-standing-memory").unwrap(),
            NonZeroU64::new(limit.get() - memory.snapshot().used_bytes - worker_bytes - 2 * MIB)
                .unwrap(),
        )
        .expect("standing charge fits beside the small sealed predecessor");
    let foreign = memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("test-unrelated-byte").unwrap(),
            NonZeroU64::MIN,
        )
        .expect("unrelated byte fits");
    observing.store(true, Ordering::Release);
    for file in 0..160 {
        let mut source = String::new();
        for function in 0..80 {
            writeln!(
                source,
                "pub fn nested_{file:03}_{function:03}() -> u32 {{ {function} }}"
            )
            .expect("write fixture source");
        }
        fixture.edit(&format!("src/nested_{file:03}.rs"), &source);
    }
    fixture.commit_all("add successor sources while predecessor projection is held");
    assert!(matches!(
        registry.notify_hook_overflow(fixture.path()).await,
        super::super::CodeIndexDemandAdmissionV1::Queued
    ));
    tokio::time::timeout(SERVING_SEAT_FAILURE_CEILING, construction_seen.notified())
        .await
        .expect("the nested successor acquires real construction bytes");
    // This lock follows the actual nested build, whose fresh production owner
    // shares the physical pool but does not share the scheduler's parse pool.
    let scheduler = registry
        .scheduler_handle(fixture.path())
        .await
        .expect("scheduler");
    let observed_scheduler = Arc::clone(&scheduler);
    let observed_memory = Arc::clone(&memory);
    let observed_predecessor = predecessor.clone();
    let worker_wake = tokio::time::timeout(
        SERVING_SEAT_FAILURE_CEILING,
        tokio::task::spawn_blocking(move || {
            let scheduler = observed_scheduler
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            assert_eq!(cold_build_worker_bytes(&observed_memory), 0);
            assert_eq!(
                observed_memory
                    .snapshot()
                    .process_shared_charge_for(construction),
                baseline,
                "the refused successor releases its construction"
            );
            assert_eq!(
                scheduler
                    .publication
                    .read_publication_pointer()
                    .expect("durable pointer")
                    .expect("sealed predecessor")
                    .generation_id,
                observed_predecessor.as_str(),
                "nested refusal must leave the predecessor published"
            );
            Arc::clone(&scheduler.wake)
        }),
    )
    .await
    .expect("nested build unwinds")
    .expect("observe nested build completion");
    assert_eq!(worker_peak.load(Ordering::Acquire), worker_bytes);
    assert!(construction_peak.load(Ordering::Acquire) > 0);
    let refused_work = clone_work();
    assert!(
        refused_work > before_successor,
        "the nested successor performs real artifact work"
    );

    let assert_incumbent = || {
        let scheduler = scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert_eq!(
            scheduler
                .publication
                .read_publication_pointer()
                .expect("durable pointer")
                .expect("sealed predecessor remains published")
                .generation_id,
            predecessor.as_str(),
            "the refused successor cannot replace the sealed incumbent"
        );
    };
    let mut headroom = pressure.subscribe_headroom();
    drop(headroom.borrow_and_update());
    memory.wait_for_headroom(1, limit.get());
    drop(foreign);
    assert!(
        !headroom
            .has_changed()
            .expect("headroom publisher remains open"),
        "an unrelated byte release cannot clear the external pressure refusal"
    );
    // Deliver and bank plain worker wakes without advancing the source epoch.
    worker_wake.notify_one();
    worker_wake.notify_one();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        clone_work(),
        refused_work,
        "banked wakes must not reconstruct inside projection"
    );
    assert!(
        registry
            .latest_text_serving_for_root(fixture.path())
            .await
            .is_none()
    );
    assert_incumbent();

    release_projection
        .send(())
        .expect("finish predecessor projection attempt");
    wait_for_cold_build_memory_park(&registry, fixture.path()).await;
    assert_incumbent();
    let retained = registry
        .retained_text_owner_for_root(fixture.path())
        .await
        .expect("the sealed predecessor retains its text owner");
    assert_eq!(retained.metadata().manifest().generation_id, predecessor);
    assert_eq!(
        retained
            .metadata()
            .snapshot()
            .files
            .iter()
            .map(|file| file.logical_path.as_str())
            .collect::<Vec<_>>(),
        ["src/lib.rs"],
        "the retained owner still describes the exact predecessor"
    );
    assert!(retained.query_owners_are_ready());
    retained
        .production_query_owners()
        .expect("the admitted predecessor completes");
    assert_eq!(
        registry
            .latest_text_serving_for_root(fixture.path())
            .await
            .expect("predecessor remains ready")
            .metadata()
            .manifest()
            .generation_id,
        predecessor,
    );
    assert_eq!(
        registry
            .dashboard_freshness(fixture.path())
            .await
            .and_then(|freshness| freshness.parked)
            .and_then(|parked| parked.blocked_reason),
        Some(CodeIndexBuildBlockedReasonV1::ResidentMemory),
        "predecessor completion preserves the successor memory refusal"
    );
    assert_eq!(
        clone_work(),
        refused_work,
        "finishing the predecessor must preserve the successor gate"
    );
    let foreign = memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("test-unrelated-byte").unwrap(),
            NonZeroU64::MIN,
        )
        .expect("another unrelated byte fits");
    memory.wait_for_headroom(1, limit.get());
    drop(foreign);
    worker_wake.notify_one();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        clone_work(),
        refused_work,
        "a parked successor still requires its complete demand"
    );
    assert_incumbent();
    assert!(retained.query_owners_are_ready());
    assert_eq!(
        registry
            .latest_text_serving_for_root(fixture.path())
            .await
            .expect("predecessor remains ready")
            .metadata()
            .manifest()
            .generation_id,
        predecessor,
    );

    observing.store(false, Ordering::Release);
    external_bytes.store(12 * GIB, Ordering::Release);
    pressure.sample_and_publish();
    // Leave room for the 1.5 GiB text build below the 14.4 GiB watermark.
    standing
        .shrink_to(12 * GIB)
        .expect("release external standing memory");
    let successor =
        super::wait_for_queryable_text_generation_change(&registry, fixture.path(), &predecessor)
            .await;
    assert!(
        clone_work() > refused_work,
        "external release admits actual successor work"
    );
    assert_exact_and_lexical_retrieval(&successor, "nested_159_079");
    registry.shutdown().await;
}

/// A worktree serving its first generation whose refresh after a commit the
/// ledger refuses, still refused well after the reconcile's bounded capacity
/// retries (well under a second in tests) would have been spent. Returns the
/// first generation.
async fn refresh_refused_for_memory(
    registry: &CodeIndexSchedulerRegistryV1,
    fixture: &GitFixture,
) -> CodeGenerationId {
    let first = wait_for_live_complete_generation(registry, fixture.path())
        .await
        .generation()
        .manifest()
        .generation_id
        .clone();
    fixture.edit("src/main.rs", "fn main() { second(); }\nfn second() {}\n");
    git(fixture.path(), &["commit", "-qam", "refresh"]);
    assert!(matches!(
        registry
            .notify_path(fixture.path(), fixture.path().join("src/main.rs"))
            .await,
        super::super::CodeIndexDemandAdmissionV1::Queued
    ));
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(
        registry.latest_generation_id(fixture.path()).await,
        Some(first.clone()),
        "the refresh stays refused while the ledger is held"
    );
    first
}

/// The ledger with all but 1 MiB of its room taken by `held`.
fn ledger_leaving_one_mib(
    resident_memory: &Arc<ProcessResidentMemoryV1>,
    held: &'static str,
) -> ProcessSharedMemoryReservationV1 {
    let limit = resident_memory.snapshot().limit_bytes;
    let occupied = resident_memory
        .snapshot()
        .used_bytes
        .max(resident_memory.pressure().measure_admission_bytes());
    resident_memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new(held).unwrap(),
            NonZeroU64::new(limit - occupied - 1024 * 1024).unwrap(),
        )
        .expect("the held memory fits the ledger")
}

/// A 16 GiB authority reading a fixed process size, so a held ledger refuses
/// a refresh however much memory the tests beside it hold.
fn fixed_reading_authority() -> Arc<ProcessResidentMemoryV1> {
    let limit = NonZeroU64::new(16 * 1024 * 1024 * 1024).unwrap();
    let process = ProcessResidentSampleV1 {
        resident_bytes: 256 * 1024 * 1024,
        unreclaimable_bytes: 256 * 1024 * 1024,
        swapped_bytes: 0,
        cgroup_headroom_bytes: None,
    };
    Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::new(ResidentMemoryPressureV1::with_sampler(
            limit,
            Arc::new(move || Some(process)),
        )),
    ))
}

/// Issue #2707: the refresh stopped retrying and the idle release that later
/// gave its memory back never woke it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refresh_refused_for_memory_publishes_when_an_idle_owner_releases_it() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let resident_memory = fixed_reading_authority();
    let (registry, _) = mounted_core_query_worktree_in(
        CodeIndexSchedulerRegistryV1::with_resident_memory(1, Arc::clone(&resident_memory))
            .with_resident_owners(Arc::clone(&owners)),
        &fixture,
        &store,
    )
    .await;
    // The mount's last pass releases its own reservations as it finishes.
    wait_for_settled_owner(&registry, fixture.path()).await;
    // Another worktree's serving decode: pressure cannot shed it, only its
    // idle window ending gives it back.
    let held = ledger_leaving_one_mib(&resident_memory, "test-other-worktree-decode");
    let held = Arc::new(HeldMemoryOwner {
        bytes: held.reserved_bytes(),
        held: std::sync::Mutex::new(Some(held)),
        last_used: Instant::now(),
        serving: true,
    });
    let held_owner: Arc<dyn ResidentOwnerV1> = Arc::clone(&held) as Arc<dyn ResidentOwnerV1>;
    let other = WorktreeId::new("worktree.other").unwrap();
    let _registration = owners
        .register(
            ResidentOwnerScopeV1 {
                project_id: ProjectId::new("project.other").unwrap(),
                worktree_id: other.clone(),
            },
            ResidentOwnerKindV1::DecodedGeneration,
            Arc::downgrade(&held_owner),
        )
        .unwrap();
    let first = refresh_refused_for_memory(&registry, &fixture).await;

    let released = owners.release_idle(Instant::now() + IDLE_WINDOW);
    assert_eq!(
        released
            .iter()
            .filter(|release| release.scope.worktree_id == other)
            .map(|release| (release.kind, release.cause))
            .collect::<Vec<_>>(),
        [(
            ResidentOwnerKindV1::DecodedGeneration,
            ResidentOwnerReleaseCauseV1::Idle
        )],
        "the other worktree's decode outlived the refusal and went idle"
    );

    let second = tokio::time::timeout(
        Duration::from_secs(30),
        wait_for_generation_change(&registry, fixture.path(), &first),
    )
    .await
    .expect("the idle release is the refused refresh's retry");
    let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
    assert_eq!(seated.generation().manifest().generation_id, second);

    registry.shutdown().await;
}

/// A reservation dropping with no owner released, as when another
/// worktree's build finishes, is the retry of a refresh the ledger refused.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refresh_refused_by_the_ledger_publishes_when_the_blocking_reservation_drops() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let resident_memory = fixed_reading_authority();
    let (registry, _) = mounted_core_query_worktree_in(
        CodeIndexSchedulerRegistryV1::with_resident_memory(1, Arc::clone(&resident_memory))
            .with_resident_owners(Arc::clone(&owners)),
        &fixture,
        &store,
    )
    .await;
    wait_for_settled_owner(&registry, fixture.path()).await;
    let blocker = ledger_leaving_one_mib(&resident_memory, "test-other-worktree-build");
    let first = refresh_refused_for_memory(&registry, &fixture).await;

    drop(blocker);

    let second = tokio::time::timeout(
        Duration::from_secs(30),
        wait_for_generation_change(&registry, fixture.path(), &first),
    )
    .await
    .expect("the dropped reservation is the refused refresh's retry");
    let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
    assert_eq!(seated.generation().manifest().generation_id, second);

    registry.shutdown().await;
}

/// Issue #2907: a refresh refused for memory reads as one typed blocked
/// state, the deferred advisory mount's "is a generation there" check (run on
/// every worker transition) neither renews the decode's residency lease nor
/// starts a pass, and the release the refusal waits on publishes the refresh.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_refresh_waits_for_a_release_without_passive_reads_holding_its_decode() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let resident_memory = fixed_reading_authority();
    let (registry, scope) = mounted_core_query_worktree_in(
        CodeIndexSchedulerRegistryV1::with_resident_memory(1, Arc::clone(&resident_memory))
            .with_resident_owners(Arc::clone(&owners)),
        &fixture,
        &store,
    )
    .await;
    wait_for_settled_owner(&registry, fixture.path()).await;
    let blocker = ledger_leaving_one_mib(&resident_memory, "test-other-worktree-build");
    let mut receipts = registry.subscribe_cadence_receipts();
    let first = refresh_refused_for_memory(&registry, &fixture).await;
    let blocked_reason = || async {
        registry
            .dashboard_freshness(fixture.path())
            .await
            .expect("mounted worktree freshness")
            .parked
            .and_then(|parked| parked.blocked_reason)
    };
    let Ok(blocked) = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Some(reason) = blocked_reason().await {
                return reason;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    else {
        panic!(
            "the refused refresh never read as a typed blocked state: {:?}",
            registry.dashboard_freshness(fixture.path()).await
        );
    };
    assert_eq!(
        blocked,
        tracedecay_contracts::code_index_freshness::CodeIndexBuildBlockedReasonV1::ResidentMemory
    );
    wait_for_worker_phase(&registry, fixture.path(), CodeIndexWorkerPhaseV1::Parked).await;

    receipts.borrow_and_update();
    let refused_at = Instant::now();
    for _ in 0..20 {
        assert!(
            registry
                .latest_feedback_generation_for_scope(fixture.path(), &scope)
                .await
                .is_none(),
            "the stale served generation is not current feedback evidence"
        );
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        !receipts.has_changed().unwrap(),
        "a passive check cannot help a refresh waiting for memory, so no pass runs"
    );
    let idle_released = owners
        .release_idle(refused_at + IDLE_WINDOW)
        .into_iter()
        .filter(|release| release.scope.worktree_id == scope.worktree_id)
        .map(|release| release.kind)
        .collect::<Vec<_>>();
    assert!(
        idle_released.contains(&ResidentOwnerKindV1::DecodedGeneration),
        "the feedback checks renewed the decode's lease: released {idle_released:?}"
    );

    drop(blocker);
    let second = tokio::time::timeout(
        Duration::from_secs(30),
        wait_for_generation_change(&registry, fixture.path(), &first),
    )
    .await
    .expect("the dropped reservation is the refused refresh's retry");
    assert_eq!(
        wait_for_live_complete_generation(&registry, fixture.path())
            .await
            .generation()
            .manifest()
            .generation_id,
        second
    );
    assert_eq!(blocked_reason().await, None);

    registry.shutdown().await;
}

/// A read holding the serving graph through a refresh's memory refusal keeps
/// both the refusal's yield and the park release from freeing it. The read
/// ending is what frees that graph, so it must retry the refresh.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refresh_refused_while_a_read_holds_the_graph_retries_when_the_read_ends() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let resident_memory = fixed_reading_authority();
    let (registry, _) = mounted_core_query_worktree_in(
        CodeIndexSchedulerRegistryV1::with_resident_memory(1, Arc::clone(&resident_memory))
            .with_resident_owners(Arc::clone(&owners)),
        &fixture,
        &store,
    )
    .await;
    wait_for_settled_owner(&registry, fixture.path()).await;
    let seated = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    install_verified_graph_store_on_text(&text, &seated);
    drop(seated);
    let graph_store = text
        .interactive_graph_store()
        .expect("installed graph store");
    graph_store
        .warm_serving_engine()
        .expect("pin the serving engine");
    let deadline = Instant::now() + SERVING_SEAT_FAILURE_CEILING;
    while text.code_graph_serving_readiness() != CodeGraphServingReadinessV1::Ready {
        assert!(
            Instant::now() <= deadline,
            "the installed graph must report ready"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let reader = graph_store
        .interactive_reader(
            &text.metadata().manifest().generation_id,
            &tracedecay_contracts::CancellationSignal::active("cancel.test.graph-reader")
                .expect("graph cancellation"),
        )
        .expect("an open graph read");
    let blocker = ledger_leaving_one_mib(&resident_memory, "test-other-worktree-build");
    refresh_refused_for_memory(&registry, &fixture).await;
    let refused_passes = || async {
        registry
            .dashboard_freshness(fixture.path())
            .await
            .expect("mounted worktree freshness")
            .parked
            .filter(|parked| {
                parked.blocked_reason == Some(CodeIndexBuildBlockedReasonV1::ResidentMemory)
            })
            .map(|parked| parked.observed_passes)
    };
    let deadline = Instant::now() + Duration::from_secs(30);
    let before = loop {
        if let Some(passes) = refused_passes().await {
            break passes;
        }
        assert!(
            Instant::now() <= deadline,
            "the refresh parks on resident memory"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    };
    // The worker gives back what it can before it reads as parked.
    wait_for_worker_phase(&registry, fixture.path(), CodeIndexWorkerPhaseV1::Parked).await;

    // A read can end off the runtime (a catalog re-warm thread holds the
    // last lease) and while a pass runs.
    let pass = registry
        .hold_reconcile_pass_for_test(fixture.path())
        .await
        .expect("mounted worktree");
    std::thread::spawn(move || drop(reader))
        .join()
        .expect("ending a graph read off the runtime must not panic");
    drop(pass);

    let deadline = Instant::now() + Duration::from_secs(30);
    while refused_passes().await == Some(before) {
        assert!(
            Instant::now() <= deadline,
            "the graph the ended read freed is the refused refresh's retry"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    drop(blocker);
    registry.shutdown().await;
}

/// A mounted worktree whose native graph activation is refused for resident
/// memory until the returned guard drops, read once the refusal is parked and
/// the worker has gone idle on it.
struct RefusedGraphV1 {
    fixture: GitFixture,
    _store: TempDir,
    registry: CodeIndexSchedulerRegistryV1,
    worktree_id: WorktreeId,
}

impl RefusedGraphV1 {
    async fn mount(owners: &Arc<ResidentOwnersV1>) -> Self {
        let fixture = GitFixture::new(ALPHA_LIB_V1);
        let store = TempDir::new().expect("store root");
        let mut scheduler = super::scheduler(
            &fixture,
            super::super::scoped_code_index_store_root(
                store.path(),
                &canonical_existing_identity(fixture.path()).expect("canonical fixture"),
            ),
            Arc::new(super::SharedCodeIndexBytePoolV1::default()),
        );
        super::published(scheduler.reconcile_now().expect("seed generation"));
        let worktree_id = scheduler
            .latest_complete()
            .expect("seeded generation")
            .generation
            .snapshot()
            .worktree
            .clone()
            .expect("worktree id");
        drop(scheduler);
        super::super::graph_activation::set_injected_resident_memory_refusal(&worktree_id, true);
        let registry = CodeIndexSchedulerRegistryV1::with_background_reconcile_permits(1, 1)
            .with_resident_owners(Arc::clone(owners));
        registry
            .mount_worktree(
                test_project_id(),
                fixture.path(),
                store.path().to_path_buf(),
            )
            .await
            .expect("mount retained generation");
        let refused = Self {
            fixture,
            _store: store,
            registry,
            worktree_id,
        };
        refused.wait_until_parked().await;
        refused
    }

    async fn wait_until_parked(&self) {
        super::wait_for_owner(
            &self.registry,
            self.fixture.path(),
            SERVING_SEAT_FAILURE_CEILING,
            "a parked resident-memory graph refusal",
            || async {
                let freshness = self
                    .registry
                    .dashboard_freshness(self.fixture.path())
                    .await?;
                let parked = matches!(
                    freshness.code_graph_serving,
                    Some(CodeGraphServingReadinessV1::Refused { .. })
                ) && freshness.staleness_state
                    == Some(CodeIndexStalenessStateV1::Parked);
                parked.then_some(())
            },
        )
        .await;
        wait_for_worker_phase(
            &self.registry,
            self.fixture.path(),
            CodeIndexWorkerPhaseV1::Parked,
        )
        .await;
    }

    fn activation_attempts(&self) -> usize {
        super::super::graph_activation::injected_activation_attempt_count(&self.worktree_id)
    }

    async fn shutdown(self) {
        super::super::graph_activation::set_injected_resident_memory_refusal(
            &self.worktree_id,
            false,
        );
        self.registry.shutdown().await;
    }
}

/// Issue #3588: the decode a refused graph's worktree gives back when it
/// parks is exactly what a retry decodes again, so that release must not
/// retry the graph. Before the fix each park release woke the next refused
/// activation, 10 to 25 a second.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_graph_refused_for_memory_is_not_retried_by_its_own_park_release() {
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let refused = RefusedGraphV1::mount(&owners).await;
    let attempts = refused.activation_attempts();

    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(
        refused.activation_attempts(),
        attempts,
        "no other owner gave memory back, yet the refused graph activated again"
    );
    let freshness = refused
        .registry
        .dashboard_freshness(refused.fixture.path())
        .await
        .expect("mounted worktree freshness");
    assert!(
        matches!(
            freshness.code_graph_serving,
            Some(CodeGraphServingReadinessV1::Refused { .. })
        ),
        "the refusal stays refused while memory stays short: {:?}",
        freshness.code_graph_serving
    );

    refused.shutdown().await;
}

/// Issue #3588: memory another owner gives back still retries the refused
/// graph, even though the worktree's own park releases no longer do.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn another_owners_release_retries_a_graph_refused_for_memory() {
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let refused = RefusedGraphV1::mount(&owners).await;
    let attempts = refused.activation_attempts();

    owners.note_headroom();
    super::wait_for_owner(
        &refused.registry,
        refused.fixture.path(),
        SERVING_SEAT_FAILURE_CEILING,
        "the refused graph's retry after another owner's release",
        || async { (refused.activation_attempts() > attempts).then_some(()) },
    )
    .await;
    refused.wait_until_parked().await;

    refused.shutdown().await;
}

/// Retained state another worktree holds, modelled as a ledger reservation so
/// releasing it gives the build real headroom. A `serving` holding is
/// protected from pressure inside its idle window.
struct HeldMemoryOwner {
    held: std::sync::Mutex<Option<ProcessSharedMemoryReservationV1>>,
    bytes: u64,
    last_used: Instant,
    serving: bool,
}

impl ResidentOwnerV1 for HeldMemoryOwner {
    fn sample(&self) -> Option<ResidentOwnerSampleV1> {
        self.held
            .lock()
            .unwrap()
            .is_some()
            .then(|| ResidentOwnerSampleV1 {
                holding: ResidentHoldingV1::Generation(
                    CodeGenerationId::new("generation.v1.superseded").unwrap(),
                ),
                bytes: ResidentOwnerBytesV1::Measured(self.bytes),
                last_used: self.last_used,
                serving: self.serving,
                shared: None,
            })
    }

    fn release(&self) -> ResidentOwnerReleaseV1 {
        match self.held.lock().unwrap().take() {
            Some(_) => ResidentOwnerReleaseV1::Released {
                bytes: ResidentOwnerBytesV1::Measured(self.bytes),
            },
            None => ResidentOwnerReleaseV1::Empty,
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_text_build_sheds_retained_state_before_it_refuses() {
    const GIB: u64 = 1024 * 1024 * 1024;
    let limit = NonZeroU64::new(16 * GIB).unwrap();
    let pressure = Arc::new(ResidentMemoryPressureV1::new(limit));
    let held_bytes = pressure.high_watermark_bytes() - GIB;
    let resident_memory = Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure));
    let held = Arc::new(HeldMemoryOwner {
        held: std::sync::Mutex::new(Some(
            resident_memory
                .reserve_process_shared(
                    ResidentMemoryComponentIdV1::new("test-superseded-decode").unwrap(),
                    NonZeroU64::new(held_bytes).unwrap(),
                )
                .expect("the held state fits the ledger"),
        )),
        bytes: held_bytes,
        last_used: Instant::now(),
        serving: false,
    });
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let held_owner: Arc<dyn ResidentOwnerV1> = Arc::clone(&held) as Arc<dyn ResidentOwnerV1>;
    let _registration = owners
        .register(
            ResidentOwnerScopeV1 {
                project_id: ProjectId::new("project.other").unwrap(),
                worktree_id: WorktreeId::new("worktree.other").unwrap(),
            },
            ResidentOwnerKindV1::SupersededGeneration,
            Arc::downgrade(&held_owner),
        )
        .unwrap();
    assert_eq!(owners.report(Instant::now()).measured_bytes, held_bytes);
    let registry = CodeIndexSchedulerRegistryV1::with_resident_memory(1, resident_memory)
        .with_resident_owners(Arc::clone(&owners));
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");

    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    assert!(
        text.query_owners_are_ready(),
        "the build shed the superseded decode and finished instead of refusing"
    );
    assert!(held.held.lock().unwrap().is_none());
    assert_eq!(
        owners
            .report(Instant::now())
            .owners
            .iter()
            .filter(|row| row.kind == ResidentOwnerKindV1::SupersededGeneration)
            .count(),
        0
    );

    registry.shutdown().await;
}

#[tokio::test]
async fn readers_of_a_build_waiting_for_memory_do_not_spin_the_worker() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let owners = Arc::new(ResidentOwnersV1::new(IDLE_WINDOW));
    let (registry, blocker, mut receipts) =
        mount_with_refused_text_build(&fixture, &store, &owners).await;

    let mark = receipt_mark(&mut receipts);
    // The first complete-generation demand is new work and wakes one pass,
    // which finds the build still waiting for memory.
    assert!(
        registry
            .latest_complete_ready(fixture.path())
            .await
            .is_none()
    );
    assert_eq!(
        next_receipt_trigger(&mut receipts, mark).await,
        CodeIndexCadenceTriggerV1::QueryAdmission
    );
    wait_for_worker_phase(&registry, fixture.path(), CodeIndexWorkerPhaseV1::Parked).await;
    receipts.borrow_and_update();
    for _ in 0..20 {
        assert!(
            registry
                .latest_complete_ready(fixture.path())
                .await
                .is_none(),
            "no complete generation serves while its text build waits for memory"
        );
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        !receipts.has_changed().unwrap(),
        "a reader's wake cannot help a build parked on memory, so no pass runs"
    );

    let mark = receipt_mark(&mut receipts);
    drop(blocker);
    owners.note_headroom();
    assert_eq!(
        next_receipt_trigger(&mut receipts, mark).await,
        CodeIndexCadenceTriggerV1::MemoryHeadroom
    );
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    assert!(text.query_owners_are_ready());

    registry.shutdown().await;
}
