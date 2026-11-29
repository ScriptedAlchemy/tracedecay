#[cfg(any(test, feature = "test-transport"))]
use super::super::production_harness::ProductionProjectCompositionHarnessV1;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tempfile::TempDir;
use tracedecay_code_index::graph_projection::{
    CODE_GRAPH_PROJECTOR_REVISION, CodeGraphReadinessRequirement, code_graph_generation_id,
};
use tracedecay_contracts::doctor::DoctorStorageFamilyReadV1;
use tracedecay_contracts::storage::compaction::CompactionThresholdConfig;
use tracedecay_domain::{CodeGenerationId, canonical_text::sha256_hex};
use tracedecay_graph_db::{GraphProjectorRevision, NeverCancelled};

use crate::daemon::maintenance::project_store_maintenance_lease;
use crate::test_support::git::git;
use tracedecay_code_index_retention::code_index_generations::{
    CodeGenerationRetentionErrorV1, MAX_CODE_GENERATION_RETENTION_BATCH_V1,
    code_generation_segments_root, code_text_artifacts_root,
    prepare_next_code_generation_retention_cancellable,
};
use tracedecay_maintenance::tick::{MaintenanceContinuation, MaintenanceTickOutcome};
use tracedecay_runtime_core::path_safety::canonical_existing_identity;

fn sealed_generation_directories(root: &Path) -> BTreeSet<PathBuf> {
    std::fs::read_dir(root)
        .expect("sealed graph root")
        .map(|entry| entry.expect("sealed graph entry"))
        .filter(|entry| entry.file_type().expect("sealed entry kind").is_dir())
        .filter(|entry| {
            entry.file_name().to_str().is_some_and(|name| {
                name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        })
        .map(|entry| entry.path())
        .collect()
}

fn initialize_git_project(root: &Path) {
    git(root, &["init", "-q", "-b", "main"]);
    git(root, &["config", "user.name", "TraceDecay Test"]);
    git(
        root,
        &["config", "user.email", "tracedecay@example.invalid"],
    );
    std::fs::create_dir_all(root.join("src")).expect("source directory");
    std::fs::write(
        root.join("src/lib.rs"),
        "pub fn retained() -> usize { 0 }\n",
    )
    .expect("initial source");
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "initial"]);
}

async fn wait_for_changed_generation(
    schedulers: &tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1,
    project_root: &Path,
    prior: &CodeGenerationId,
) -> CodeGenerationId {
    // Background reindexing has no deadline; the published generation id is
    // the readiness signal.
    loop {
        if let Some(current) = schedulers.latest_generation_id(project_root).await
            && &current != prior
        {
            return current;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn publish_code_edit(
    schedulers: &tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1,
    project_root: &Path,
    prior: &CodeGenerationId,
    revision: usize,
) -> CodeGenerationId {
    std::fs::write(
        project_root.join("src/lib.rs"),
        format!("pub fn retained() -> usize {{ {revision} }}\n"),
    )
    .expect("edit source");
    assert!(
        matches!(
            schedulers
                .notify_hook_paths(project_root, &["src/lib.rs".to_owned()])
                .await,
            tracedecay_code_index_runtime::code_index_scheduler::CodeIndexDemandAdmissionV1::Queued
        ),
        "mounted scheduler accepts the exact worktree hint"
    );
    wait_for_changed_generation(schedulers, project_root, prior).await
}

/// Code-generation retention on a mounted production route: superseded sealed
/// generations are collectable once the serving head moves past them, the
/// maintenance cadence collects them, and the Doctor census reads the same
/// store through the retained daemon-service signature.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mounted_code_generation_retention_continues_capped_segment_reclamation() {
    let compaction = CompactionThresholdConfig::default();
    let isolation = TempDir::new().expect("isolated production composition");
    let project_root = isolation.path().join("project");
    std::fs::create_dir_all(&project_root).expect("project root");
    initialize_git_project(&project_root);

    let harness =
        ProductionProjectCompositionHarnessV1::open(isolation.path(), [project_root.clone()])
            .await
            .expect("mounted production composition");
    let resources = harness.resources.as_ref().expect("live harness resources");
    let schedulers = &resources.invocation.code_index_schedulers;
    let graph = harness
        .server(&project_root)
        .expect("project server")
        .cg_snapshot()
        .await;
    // The scheduler hashes the canonical project root. A non-canonical
    // `project_root()` names a store that is never created, and
    // `latest_generation_id` still answers because it canonicalizes itself.
    let canonical_root =
        canonical_existing_identity(graph.project_root()).expect("canonical project root");
    let first_source = schedulers
        .latest_generation_id(&canonical_root)
        .await
        .expect("initial sealed code generation");

    let mut latest = first_source.clone();
    for revision in 1..=4 {
        latest = publish_code_edit(schedulers, &canonical_root, &latest, revision).await;
    }
    assert_ne!(latest, first_source);
    let code_store_root =
        tracedecay_code_index_runtime::code_index_scheduler::scoped_code_index_store_root(
            &graph.store_layout().data_root.join("code-index-v1"),
            &canonical_root,
        );
    let graph_replay_pool_root = graph.db().database_path().with_extension("graph-replay");
    // Text seating moves `latest_generation_id` before the superseded sealed
    // file is collectable, so the first plan the planner returns is not yet
    // the answer. A lock holder publishes no seat, which is why the tick
    // stays the floor of the wait.
    let mut serving_seats = schedulers.subscribe_serving_seats();
    let plan = tokio::time::timeout(Duration::from_mins(2), async {
        loop {
            match prepare_next_code_generation_retention_cancellable(
                &code_store_root,
                &BTreeSet::new(),
                &|| false,
                Some(&graph_replay_pool_root),
            ) {
                Ok(plan)
                    if plan
                        .collectable_generations
                        .iter()
                        .any(|generation| generation.generation_id == first_source) =>
                {
                    return plan;
                }
                Ok(_) => {}
                Err(
                    CodeGenerationRetentionErrorV1::GenerationStoreBusy
                    | CodeGenerationRetentionErrorV1::GraphReplayPoolBusy,
                ) => {}
                Err(error) => panic!("code generation retention plan: {error:?}"),
            }
            tokio::select! {
                changed = serving_seats.changed() => changed
                    .expect("the seating channel stays open while the registry lives"),
                () = tokio::time::sleep(Duration::from_millis(25)) => {}
            }
        }
    })
    .await
    .expect("superseded source became collectable after the serving seat moved");
    let first_candidate = plan
        .collectable_generations
        .iter()
        .find(|generation| generation.generation_id == first_source)
        .unwrap_or_else(|| {
            panic!(
                "superseded source is collectable: first_source={first_source} \
                 active={:?} collectable={:?} superseded={:?}",
                plan.active_generation_id,
                plan.collectable_generations
                    .iter()
                    .map(|generation| generation.generation_id.as_str())
                    .collect::<Vec<_>>(),
                plan.superseded_generations
                    .iter()
                    .map(|generation| generation.generation_id.as_str())
                    .collect::<Vec<_>>(),
            )
        });
    let first_source_file = code_store_root
        .join("code-generations-v1")
        .join(&first_candidate.generation_file);
    assert!(first_source_file.is_file());

    let observations = resources.store_administration.store_telemetry_sampling();
    let cancellation = tracedecay_runtime_core::cancellation::CancellationToken::new();
    let findings_before =
        tracedecay_daemon_service::doctor_kernel::collect_code_generation_retention_findings(
            schedulers,
            graph.profile_database().as_ref(),
            &code_store_root,
            &canonical_root,
            graph.db(),
        )
        .await;
    assert!(
        matches!(
            findings_before,
            DoctorStorageFamilyReadV1::Observed { .. }
                | DoctorStorageFamilyReadV1::ObservedIncomplete { .. }
        ),
        "the mounted store is censused before retention runs: {findings_before:?}"
    );

    let outcome = tokio::time::timeout(Duration::from_mins(1), async {
        loop {
            let outcome = tracedecay_maintenance::generation::run_project_generation_maintenance(
                &project_store_maintenance_lease(graph.as_ref()),
                schedulers,
                &observations,
                &cancellation,
                Some(&compaction),
                None,
            )
            .await;
            if outcome.is_complete() {
                return outcome;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("generation maintenance converges");
    assert!(outcome.is_complete());
    assert!(
        !first_source_file.exists(),
        "the superseded sealed generation is collected once the serving head moved past it"
    );
    let serving = schedulers
        .latest_generation_id(&canonical_root)
        .await
        .expect("serving code generation survives retention");
    assert_eq!(serving, latest);

    let segment_root = code_generation_segments_root(&code_store_root);
    let orphan_segments = (0..=MAX_CODE_GENERATION_RETENTION_BATCH_V1)
        .map(|index| {
            let bytes = format!("unreferenced production segment {index}");
            let path = segment_root.join(format!("segment-{}.json", sha256_hex(bytes.as_bytes())));
            std::fs::write(&path, bytes).expect("write unreferenced segment");
            path
        })
        .collect::<Vec<_>>();
    // The mounted scheduler can still move the active generation or hold the
    // generation store; such a pass defers as `Retry` before it sweeps.
    let outcome = loop {
        let outcome = tracedecay_maintenance::generation::run_project_generation_maintenance(
            &project_store_maintenance_lease(graph.as_ref()),
            schedulers,
            &observations,
            &cancellation,
            Some(&compaction),
            None,
        )
        .await;
        if outcome != MaintenanceTickOutcome::Retry {
            break outcome;
        }
        assert!(
            orphan_segments.iter().all(|path| path.exists()),
            "a deferred pass must not sweep segments"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(
        outcome,
        MaintenanceTickOutcome::Continue(MaintenanceContinuation::StoreRetention),
        "a capped segment-only pass must keep the production maintenance cadence short"
    );
    assert_eq!(
        orphan_segments.iter().filter(|path| path.exists()).count(),
        1,
        "one bounded maintenance pass must reclaim exactly one segment batch"
    );

    let findings_after =
        tracedecay_daemon_service::doctor_kernel::collect_code_generation_retention_findings(
            schedulers,
            graph.profile_database().as_ref(),
            &code_store_root,
            &canonical_root,
            graph.db(),
        )
        .await;
    assert!(
        matches!(
            findings_after,
            DoctorStorageFamilyReadV1::Observed { .. }
                | DoctorStorageFamilyReadV1::ObservedIncomplete { .. }
        ),
        "the Doctor census still reads the retained store: {findings_after:?}"
    );

    drop(graph);
    harness.shutdown().await;
}

/// Mounted retention isolates unsafe unreferenced artifacts, preserves a live
/// reader, and converges physical sealed storage after the reader releases.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mounted_retention_preserves_a_reader_then_reclaims_its_sealed_generation() {
    let isolation = TempDir::new().expect("isolated production composition");
    let project_root = isolation.path().join("project");
    std::fs::create_dir_all(&project_root).expect("project root");
    initialize_git_project(&project_root);
    let harness =
        ProductionProjectCompositionHarnessV1::open(isolation.path(), [project_root.clone()])
            .await
            .expect("mounted production composition");
    let resources = harness.resources.as_ref().expect("live harness resources");
    let schedulers = &resources.invocation.code_index_schedulers;
    let graph = harness
        .server(&project_root)
        .expect("project server")
        .cg_snapshot()
        .await;
    let canonical_root =
        canonical_existing_identity(graph.project_root()).expect("canonical project root");
    let target = graph.configuration_runtime().configuration_target();
    let scope = tracedecay_code_index_runtime::resolved_scope_for_project(
        &canonical_root,
        &target.project_id,
    )
    .expect("mounted code-index scope");
    let serving = schedulers
        .latest_text_serving_for_scope(&scope)
        .await
        .expect("text owner");
    let store = serving
        .interactive_graph_store()
        .expect("published graph store");
    let first = store.generation().clone();
    let admission = store
        .await_rewarm_and_retain_for(
            Duration::from_secs(5),
            CodeGraphReadinessRequirement::Catalog,
        )
        .expect("admit the graph reader");
    let reader = store
        .interactive_reader_with_cancellation(&first, Arc::new(NeverCancelled))
        .expect("retain the first published graph");
    // Only the reader may keep the old snapshot alive across publication.
    drop(admission);
    drop(store);
    drop(serving);

    let graph_generation = code_graph_generation_id(
        &first,
        &GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())
            .expect("projector revision"),
    )
    .expect("canonical graph generation");
    let sealed_root = graph.db().database_path().with_extension("sealed");
    let first_directory = std::fs::read_dir(&sealed_root)
        .expect("sealed graph store")
        .map(|entry| entry.expect("sealed store entry").path())
        .find(|path| {
            let receipt_path = path.join("sealed.json");
            if !receipt_path.is_file() {
                return false;
            }
            let receipt: serde_json::Value = serde_json::from_slice(
                &std::fs::read(receipt_path).expect("sealed generation receipt"),
            )
            .expect("valid sealed generation receipt");
            receipt["generation"].as_str() == Some(graph_generation.as_str())
        })
        .expect("the reader's exact sealed generation exists");

    let mut latest = first.clone();
    let mut published_graphs = BTreeSet::from([graph_generation.as_str().to_owned()]);
    let intermediate_readers = tokio::time::timeout(Duration::from_mins(1), async {
        let mut readers = Vec::new();
        for revision in 1..=4 {
            latest = publish_code_edit(schedulers, &canonical_root, &latest, revision).await;
            // Source publication precedes the native graph. Admit each exact
            // graph before editing again so successors cannot be coalesced.
            let store = loop {
                if let Some(serving) = schedulers.latest_text_serving_for_scope(&scope).await
                    && let Ok(store) = serving.interactive_graph_store()
                    && store.generation() == &latest
                    && store.interactive_catalog_has_completed_a_warm()
                {
                    break store;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            };
            let admission = store
                .await_rewarm_and_retain_for(
                    Duration::from_secs(5),
                    CodeGraphReadinessRequirement::Catalog,
                )
                .expect("retain each materialized graph");
            readers.push(
                store
                    .interactive_reader_with_cancellation(&latest, Arc::new(NeverCancelled))
                    .expect("retain each exact generation through the physical census"),
            );
            drop(admission);
            published_graphs.insert(
                code_graph_generation_id(
                    &latest,
                    &GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())
                        .expect("projector revision"),
                )
                .expect("materialized graph generation")
                .as_str()
                .to_owned(),
            );
        }
        readers
    })
    .await
    .expect("five exact native graph publications materialize");
    assert_eq!(published_graphs.len(), 5);
    let materialized = sealed_generation_directories(&sealed_root);
    let physical_graphs = materialized
        .iter()
        .map(|path| {
            let receipt: serde_json::Value = serde_json::from_slice(
                &std::fs::read(path.join("sealed.json")).expect("materialized sealed receipt"),
            )
            .expect("materialized sealed receipt JSON");
            receipt["generation"]
                .as_str()
                .expect("sealed generation identity")
                .to_owned()
        })
        .collect::<BTreeSet<_>>();
    assert!(
        published_graphs.is_subset(&physical_graphs),
        "all five admitted generations must physically exist before retention: {physical_graphs:?}"
    );
    // Keep only the first reader across maintenance. The latest graph remains
    // pinned by its production serving owner.
    drop(intermediate_readers);

    let code_store_root =
        tracedecay_code_index_runtime::code_index_scheduler::scoped_code_index_store_root(
            &graph.store_layout().data_root.join("code-index-v1"),
            &canonical_root,
        );
    let artifact_root = code_text_artifacts_root(&code_store_root);
    std::fs::create_dir_all(&artifact_root).expect("shared text artifact root");
    let corrupt_bytes = b"unreferenced bytes with the wrong content address";
    let corrupt_artifact = artifact_root.join(format!(
        "text-artifact-{}.bin",
        sha256_hex(b"different artifact contents")
    ));
    std::fs::write(&corrupt_artifact, corrupt_bytes).expect("corrupt unreferenced artifact");
    let unknown_artifact = artifact_root.join("unrecognized-artifact.bin");
    let unknown_bytes = b"unknown bytes must not authorize deletion";
    std::fs::write(&unknown_artifact, unknown_bytes).expect("unknown artifact");
    let orphan_bytes = b"verified independent unreferenced artifact";
    let orphan_artifact =
        artifact_root.join(format!("text-artifact-{}.bin", sha256_hex(orphan_bytes)));
    std::fs::write(&orphan_artifact, orphan_bytes).expect("verified orphan artifact");

    let observations = resources.store_administration.store_telemetry_sampling();
    let cancellation = tracedecay_runtime_core::cancellation::CancellationToken::new();
    let lease = project_store_maintenance_lease(graph.as_ref());
    // Drive the same generation pass the daemon schedules while the reader
    // still holds generation one, after five distinct publications.
    tokio::time::timeout(Duration::from_mins(1), async {
        let mut completed = 0;
        while completed < 2 {
            let outcome = tracedecay_maintenance::generation::run_project_generation_maintenance(
                &lease,
                schedulers,
                &observations,
                &cancellation,
                None,
                None,
            )
            .await;
            assert!(
                first_directory.is_dir(),
                "retention deleted a reader-held sealed graph: {outcome:?}"
            );
            if outcome.succeeded() {
                completed += 1;
            } else {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    })
    .await
    .expect("maintenance completes passes while preserving the held reader");
    assert_eq!(reader.generation(), &first);
    assert_eq!(
        reader
            .resolve_simple_name("retained", Some("function"), 10, Arc::new(NeverCancelled))
            .expect("the superseded reader still serves")
            .len(),
        1,
    );

    drop(reader);
    let (retained, latest_store) = tokio::time::timeout(Duration::from_mins(1), async {
        loop {
            let outcome = tracedecay_maintenance::generation::run_project_generation_maintenance(
                &lease,
                schedulers,
                &observations,
                &cancellation,
                None,
                None,
            )
            .await;
            let retained = sealed_generation_directories(&sealed_root);
            if outcome.is_complete()
                && !first_directory.exists()
                && (1..=2).contains(&retained.len())
                && !orphan_artifact.exists()
                && let Some(serving) = schedulers.latest_text_serving_for_scope(&scope).await
                && let Ok(store) = serving.interactive_graph_store()
                && store.generation() == &latest
            {
                return (retained, store);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("retention converges to the live sealed graph and at most one previous generation");
    assert!(
        !retained.contains(&first_directory),
        "the released reader must not leave its old sealed generation behind"
    );
    assert_eq!(
        std::fs::read(&corrupt_artifact).expect("unsafe artifact is preserved"),
        corrupt_bytes
    );
    assert_eq!(
        std::fs::read(&unknown_artifact).expect("unknown artifact is preserved"),
        unknown_bytes
    );
    let latest_graph_generation = code_graph_generation_id(
        &latest,
        &GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())
            .expect("projector revision"),
    )
    .expect("latest graph generation");
    assert!(
        retained.iter().any(|path| {
            let receipt: serde_json::Value = serde_json::from_slice(
                &std::fs::read(path.join("sealed.json")).expect("retained sealed receipt"),
            )
            .expect("retained sealed receipt JSON");
            receipt["generation"].as_str() == Some(latest_graph_generation.as_str())
        }),
        "the surviving physical artifacts must include the exact latest graph"
    );
    let latest_admission = latest_store
        .await_rewarm_and_retain_for(
            Duration::from_secs(5),
            CodeGraphReadinessRequirement::Catalog,
        )
        .expect("read the live graph after collection");
    let latest_reader = latest_store
        .interactive_reader_with_cancellation(&latest, Arc::new(NeverCancelled))
        .expect("admit the exact latest generation");
    assert_eq!(
        latest_reader
            .resolve_simple_name("retained", Some("function"), 10, Arc::new(NeverCancelled))
            .expect("the surviving generation still serves")
            .len(),
        1
    );
    assert_eq!(
        schedulers.latest_generation_id(&canonical_root).await,
        Some(latest)
    );
    drop(latest_reader);
    drop(latest_admission);
    drop(latest_store);
    drop(lease);
    drop(graph);
    harness.shutdown().await;
}
