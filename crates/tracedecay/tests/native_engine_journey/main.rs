use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tracedecay_code_index::graph_projection::CodeGraphReadinessRequirement;
use tracedecay_code_index::parallelism::install_worker_plan;
use tracedecay_code_index::provider::GenerationTestAttributionJoinReadPort;
use tracedecay_code_index::test_attribution::GenerationTestJoinDispositionV1;
use tracedecay_code_index_runtime::code_index_branch_diff::bounded_diff;
use tracedecay_code_index_runtime::code_index_scheduler::branch_generations::BranchGenerationReadControlV1;
use tracedecay_code_index_runtime::code_index_scheduler::{
    CodeGraphActivationPolicyV1, CodeIndexDemandAdmissionV1, CodeIndexOwnerSignalsV1,
    CodeIndexSchedulerRegistryV1, CodeIndexSourceInputsV1, LatestCompleteCodeIndexV1,
};
use tracedecay_contracts::ResolvedScope;
use tracedecay_daemon_identity::profile_identity;
use tracedecay_daemon_service::logging::{StderrTracingDefault, install_stderr_tracing};
use tracedecay_domain::{
    CodeGenerationId, ProviderEvaluationStateV1, RelationEdgeKindV1, SymbolOccurrenceId,
    TestAttributionEvidenceClassV1,
};
use tracedecay_global_db::registered_enrollment_roots;
use tracedecay_graph_db::NeverCancelled;
use tracedecay_process_resources::resident_memory::{
    DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1, ProcessResidentMemoryV1,
};
use tracedecay_project::config::read_or_initialize_profile_code_index_worker_configuration;
use tracedecay_project::project::{TraceDecay, TraceDecayOpenOptions};
use tracedecay_query::code_search::CodeIndexBranchChangeV1;
use tracedecay_runtime_core::cancellation::CancellationToken;
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_runtime_core::db::{DaemonDatabaseScope, enter_daemon_database_scope};
use tracedecay_runtime_core::git::try_git_program;
use tracedecay_runtime_core::lifecycle_lease::{LifecycleLease, acquire_shared_for_profile};
use tracedecay_runtime_core::native_runtime;
use tracedecay_runtime_core::path_safety::canonical_existing_identity;
use tracedecay_runtime_core::storage::{claim_repository_identity_marker, registered_project_id};
use tracedecay_store_runtime::DaemonSessionRuntimeRegistryV1;

const WAIT_LIMIT: Duration = Duration::from_secs(60);
const CALLEE: &str = "src/callee.rs";
const CALLER: &str = "src/caller.rs";
const REACHING_TEST: &str = "tests/reaching_test.rs";
const UNRELATED_TEST: &str = "tests/unrelated_test.rs";

fn git(root: &Path, args: &[&str]) {
    let output = Command::new(try_git_program().expect("Git executable"))
        .current_dir(root)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", root.join(".git/unused-global-config"))
        .args([
            "-c",
            "user.name=TraceDecay Test",
            "-c",
            "user.email=tracedecay@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .expect("run Git fixture command");
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn seed_checkout(root: &Path) {
    fs::create_dir_all(root.join("src")).expect("source directory");
    fs::create_dir(root.join("tests")).expect("integration test directory");
    for (path, source) in [
        (
            "Cargo.toml",
            "[package]\nname = \"engine_journey\"\nversion = \"0.0.0\"\nedition = \"2024\"\n",
        ),
        ("src/lib.rs", "pub mod callee;\npub mod caller;\n"),
        (CALLEE, "pub fn callee() -> usize { 1 }\n"),
        (
            CALLER,
            "pub fn caller() -> usize { crate::callee::callee() }\n",
        ),
        (
            REACHING_TEST,
            "#[test]\nfn reaches_the_callee() { engine_journey::caller::caller(); }\n",
        ),
        (
            UNRELATED_TEST,
            "#[test]\nfn unrelated_test() { let _ = 42; }\n",
        ),
    ] {
        fs::write(root.join(path), source).expect("write checkout fixture");
    }
    git(root, &["init", "-q", "-b", "main", "--template="]);
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "seed engine journey"]);
}

struct Engine {
    project: TraceDecay,
    stores: Arc<DaemonSessionRuntimeRegistryV1>,
    schedulers: CodeIndexSchedulerRegistryV1,
    _database_scope: DaemonDatabaseScope,
    _lifecycle: LifecycleLease,
}

impl Engine {
    async fn open(root: &Path, profile: &Path, epoch: u64, initialize: bool) -> Self {
        let identity = profile_identity::load_or_create(profile).expect("profile identity");
        let options =
            TraceDecayOpenOptions::for_profile(&ProfileRoot::new(identity.profile_root()));
        let lifecycle =
            acquire_shared_for_profile(identity.profile_root(), "native-engine-journey")
                .expect("shared profile lifecycle lease");
        // Registered stores and their graph writers resolve the role from this scope.
        let database_scope =
            enter_daemon_database_scope(identity.profile_root(), epoch, "native-engine-journey")
                .expect("daemon database authority");
        let stores = Arc::new(
            DaemonSessionRuntimeRegistryV1::open(identity)
                .await
                .expect("registered store runtime"),
        );
        let profile_database = stores.profile_database().await.expect("profile database");
        let layout = if initialize {
            TraceDecay::resolve_first_touch_configuration_layout(
                root,
                &options,
                profile_database.as_ref(),
            )
            .await
        } else {
            TraceDecay::resolve_registered_configuration_layout(
                root,
                &options,
                profile_database.as_ref(),
            )
            .await
        }
        .expect("resolve registered store layout");
        let project_id = registered_project_id(&layout).expect("registered project identity");
        if initialize {
            claim_repository_identity_marker(root, project_id.as_str(), profile)
                .expect("claim repository identity");
        }
        let roots =
            registered_enrollment_roots(profile_database.as_ref(), root, &layout, &project_id)
                .await
                .expect("registered enrollment roots");
        let sessions = stores
            .project_session_store(project_id.clone(), roots)
            .await
            .expect("project configuration store");
        let project = if initialize {
            TraceDecay::init_with_registered_configuration(
                root,
                options,
                layout,
                sessions,
                profile_database,
                Arc::clone(&stores),
            )
            .await
        } else {
            TraceDecay::open_with_registered_configuration(
                root,
                options,
                layout,
                sessions,
                profile_database,
                Arc::clone(&stores),
            )
            .await
        }
        .expect("open registered project");

        let worker_selection = read_or_initialize_profile_code_index_worker_configuration(
            stores.profile_sessions().await.expect("profile sessions"),
            stores.profile_id(),
        )
        .await
        .expect("profile code-index worker configuration")
        .selection;
        let memory_limit = DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1;
        install_worker_plan(worker_selection, memory_limit.get())
            .expect("install code-index workers");
        let schedulers =
            CodeIndexSchedulerRegistryV1::with_resident_memory_and_progress_producer_incarnation(
                1,
                Arc::new(ProcessResidentMemoryV1::new(memory_limit)),
                epoch,
            );
        let configuration = project
            .configuration_runtime()
            .client()
            .current()
            .await
            .expect("runtime configuration");
        assert!(
            schedulers
                .mount_worktree_with_graph_runtime(
                    project_id,
                    root,
                    project.store_layout().data_root.join("code-index-v1"),
                    stores.code_graph_seat_port(),
                    Arc::new(project.db().clone()),
                    CodeGraphActivationPolicyV1::from_enabled(
                        configuration.config().native_graph_activation
                    ),
                    CodeIndexSourceInputsV1 {
                        path_policy: configuration.config().index_paths.clone(),
                        pending_admission: None,
                    },
                )
                .await
                .expect("mount persistent code index")
        );
        Self {
            project,
            stores,
            schedulers,
            _database_scope: database_scope,
            _lifecycle: lifecycle,
        }
    }

    async fn wait_for_graph(
        &self,
        previous: Option<&CodeGenerationId>,
    ) -> LatestCompleteCodeIndexV1 {
        let root = self.project.project_root();
        let mut signals = CodeIndexOwnerSignalsV1::subscribe(&self.schedulers, root).await;
        tokio::time::timeout(WAIT_LIMIT, async {
            loop {
                if let Some(latest) = self.schedulers.latest_complete_ready(root).await
                    && Some(&latest.generation().manifest().generation_id) != previous
                    && latest.interactive_graph_store().is_ok()
                {
                    return latest;
                }
                if let Some(park) = self.schedulers.convergence_park(root).await {
                    panic!("code-index convergence parked: {park:?}");
                }
                signals.changed().await.expect("mounted scheduler signals");
            }
        })
        .await
        .expect("fresh persistent graph generation")
    }

    async fn shutdown(self) {
        let root = self.project.project_root();
        tokio::time::timeout(WAIT_LIMIT, self.schedulers.shutdown())
            .await
            .expect("code-index worker shutdown");
        assert!(self.schedulers.latest_generation_id(root).await.is_none());
        self.project.close();
        self.stores.cancel_store_opens_for_shutdown();
        self.stores.cancel_memory_graph_reconciliation_tasks();
        self.stores
            .shutdown_terminal_tasks()
            .await
            .expect("terminal store tasks join");
        self.stores
            .shutdown_memory_graph_reconciliation_tasks()
            .await
            .expect("memory graph workers join");
        self.stores
            .close_retained_graph_runtimes_for_shutdown(Instant::now() + WAIT_LIMIT)
            .await
            .expect("close retained graph and database runtimes");
    }
}

async fn assert_impact(
    engine: &Engine,
    latest: &LatestCompleteCodeIndexV1,
    callee: &SymbolOccurrenceId,
) {
    let generation = latest.generation();
    let manifest = generation.manifest();
    let snapshot = generation.snapshot();
    let scope = ResolvedScope::new(
        manifest.project_id.clone(),
        snapshot.repository.clone(),
        snapshot.worktree.clone().expect("worktree identity"),
        snapshot.reference.clone(),
    )
    .expect("generation scope");
    let cancellation = CancellationToken::new();
    let state = tokio::time::timeout(
        WAIT_LIMIT,
        engine.schedulers.await_test_attribution_for_scope(
            engine.project.project_root(),
            &scope,
            &manifest.generation_id,
            &cancellation,
        ),
    )
    .await
    .expect("mounted worker prepares attribution");
    assert!(
        matches!(
            state,
            ProviderEvaluationStateV1::Partial
                | ProviderEvaluationStateV1::SupportedCompletedComplete
        ),
        "test attribution: {state:?}"
    );
    let read = engine
        .schedulers
        .read_test_attribution(&manifest.generation_id);
    let join = read
        .evidence
        .as_ref()
        .expect("serving generation test attribution");
    assert_eq!(join.generation_id, manifest.generation_id);
    assert_eq!(join.test_watermark.generation_id, manifest.generation_id);

    let store = latest
        .interactive_graph_store()
        .expect("persistent graph store");
    let _retain = store
        .await_rewarm_and_retain_for(WAIT_LIMIT, CodeGraphReadinessRequirement::Engine)
        .expect("persistent graph engine stays resident");
    let reader = store
        .interactive_reader_with_cancellation(&manifest.generation_id, Arc::new(NeverCancelled))
        .expect("generation-pinned graph reader");
    let callers = reader
        .callers(
            std::slice::from_ref(callee),
            &[RelationEdgeKindV1::Calls],
            32,
            Arc::new(NeverCancelled),
        )
        .expect("callers of changed symbol");
    let [caller] = callers[0].as_slice() else {
        panic!("expected one caller of the changed symbol: {callers:?}");
    };
    assert_eq!(
        caller.neighbor.metadata.as_ref().unwrap().simple_name,
        "caller"
    );
    assert_eq!(
        caller
            .neighbor
            .binding
            .as_ref()
            .unwrap()
            .logical_path
            .as_deref(),
        Some(CALLER)
    );

    let mut tests = join
        .records
        .iter()
        .map(|record| {
            let test = reader
                .symbol_summary(
                    &record.attribution.test_occurrence,
                    Arc::new(NeverCancelled),
                )
                .expect("read test symbol")
                .expect("test attribution names a published symbol");
            assert_eq!(
                record.disposition,
                GenerationTestJoinDispositionV1::Current {
                    evidence_class:
                        TestAttributionEvidenceClassV1::ConservativeDependencyCandidates,
                }
            );
            let covered = &record.attribution.covered_occurrences;
            (
                test.binding.unwrap().logical_path.unwrap(),
                test.metadata.unwrap().simple_name,
                covered.contains(callee),
                covered.contains(&caller.neighbor.occurrence),
            )
        })
        .collect::<Vec<_>>();
    tests.sort();
    assert_eq!(
        tests,
        [
            (
                REACHING_TEST.to_owned(),
                "reaches_the_callee".to_owned(),
                true,
                true
            ),
            (
                UNRELATED_TEST.to_owned(),
                "unrelated_test".to_owned(),
                false,
                false
            ),
        ]
    );
}

#[test]
fn saved_edit_publishes_changed_symbol_and_reaching_test() {
    install_stderr_tracing(StderrTracingDefault::Warn);
    tracedecay::register_runtime_ports().expect("register composition root runtime ports");
    let mut builder = tokio::runtime::Builder::new_multi_thread();
    builder.worker_threads(2);
    let runtime = native_runtime::install(builder).expect("install native execution runtime");
    runtime.block_on(index_saved_edit_and_reopen());
}

async fn index_saved_edit_and_reopen() {
    let scratch = tempfile::tempdir().expect("isolated profile and checkout");
    let root = scratch.path().join("checkout");
    let profile = scratch.path().join("profile");
    seed_checkout(&root);
    let root = canonical_existing_identity(&root).expect("canonical checkout");
    let engine = Engine::open(&root, &profile, 1, true).await;
    let base = engine.wait_for_graph(None).await.generation_handle();

    fs::write(root.join(CALLEE), "pub fn callee() -> usize { 20 }\n").expect("save tracked edit");
    let admission = engine
        .schedulers
        .notify_hook_paths(&root, &[CALLEE.to_owned()])
        .await;
    assert!(
        matches!(admission, CodeIndexDemandAdmissionV1::Queued),
        "save admission: {admission:?}"
    );

    let updated = engine
        .wait_for_graph(Some(&base.manifest().generation_id))
        .await;
    let updated_id = updated.generation().manifest().generation_id.clone();
    assert!(base.snapshot().source_revision.is_some());
    assert!(updated.generation().snapshot().source_revision.is_none());
    let diff = bounded_diff(
        base.as_ref(),
        updated.generation(),
        None,
        None,
        &BranchGenerationReadControlV1 {
            deadline: None,
            cancellation: None,
        },
    )
    .expect("diff sealed code generations");
    let [CodeIndexBranchChangeV1::Changed { head, .. }] = diff.changes.as_slice() else {
        panic!("expected one modified symbol: {diff:?}");
    };
    assert_eq!((head.file.as_str(), head.name.as_str()), (CALLEE, "callee"));
    assert_eq!(diff.head_generation, updated_id.as_str());
    assert_impact(&engine, &updated, &head.symbol_occurrence_id).await;
    drop((base, updated));
    engine.shutdown().await;

    let reopened = Engine::open(&root, &profile, 2, false).await;
    let restored = reopened.wait_for_graph(None).await;
    assert_eq!(restored.generation().manifest().generation_id, updated_id);
    assert_impact(&reopened, &restored, &head.symbol_occurrence_id).await;
    drop(restored);
    reopened.shutdown().await;
}
