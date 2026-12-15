#![allow(clippy::expect_used)]

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tracedecay_code_index_retention::code_index_generations::fixture::{
    write_generation_store_fixture, write_generation_store_fixture_range,
};
use tracedecay_code_index_retention::code_index_generations::{
    SCOPE_ROOT_RECORD_FILE, acquire_code_generation_store_lock,
    code_generation_graph_replay_release_page, code_index_store_root, record_scope_root,
};
use tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1;
use tracedecay_global_db::tests::harness::RegisteredGlobalDbTestRuntime;
use tracedecay_process_resources::resident_memory::{
    DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1, ProcessResidentMemoryV1,
};
use tracedecay_runtime_core::cancellation::CancellationToken;
use tracedecay_runtime_core::storage::profile_sharded_data_root;

use super::{
    CodeGenerationRetentionOutcomeV1, RegisteredProjectStoreV1,
    run_registered_code_generation_retention,
};
use crate::generation::run_registered_project_generation_maintenance;
use crate::telemetry::StoreTelemetrySamplingRegistry;
use crate::tick::{MaintenanceTickOutcome, StoreMaintenanceContinuations, select_store_window};

/// A scheduler registry with nothing mounted, through the production
/// constructor.
pub(crate) fn unmounted_scheduler_registry() -> CodeIndexSchedulerRegistryV1 {
    CodeIndexSchedulerRegistryV1::with_resident_memory_and_progress_producer_incarnation(
        1,
        Arc::new(ProcessResidentMemoryV1::new(
            DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1,
        )),
        1,
    )
}

fn generation_file_count(store_root: &Path) -> usize {
    std::fs::read_dir(store_root.join("code-generations-v1"))
        .expect("list generations")
        .count()
}

/// The unmounted primary scope is collected while the linked worktree's scope,
/// which a mounted graph owns, is left to that graph's own pass. The retired
/// generations wait in the release queue for the next mount.
#[tokio::test]
async fn registered_pass_collects_unmounted_scopes_and_leaves_mounted_ones() {
    let temp = tempfile::TempDir::new().expect("temp root");
    let profile_root = temp.path().join("profile");
    let checkout = temp.path().join("checkout");
    let linked = temp.path().join("linked");
    std::fs::create_dir_all(&checkout).expect("checkout");
    std::fs::create_dir_all(&linked).expect("linked worktree");
    let checkout = checkout.canonicalize().expect("canonical checkout");
    let linked = linked.canonicalize().expect("canonical linked worktree");
    let runtime = RegisteredGlobalDbTestRuntime::profile(&profile_root)
        .await
        .expect("profile database");
    let profile_database = runtime.profile_database_arc();
    let data_root = profile_sharded_data_root(&profile_root, "proj_registered");
    let primary = code_index_store_root(&data_root, &checkout);
    let mounted = code_index_store_root(&data_root, &linked);
    write_generation_store_fixture(&primary, 6);
    write_generation_store_fixture(&mounted, 4);
    record_scope_root(&mounted, &linked).expect("record linked scope root");
    let store = RegisteredProjectStoreV1 {
        data_root,
        canonical_root: checkout,
    };
    let schedulers = unmounted_scheduler_registry();
    let observations = StoreTelemetrySamplingRegistry::default();
    let mounted_store_roots = BTreeSet::from([mounted.clone()]);

    let first = run_registered_code_generation_retention(
        &store,
        &mounted_store_roots,
        &schedulers,
        &profile_database,
        &observations,
        &CancellationToken::new(),
    )
    .await;

    assert_eq!(first, CodeGenerationRetentionOutcomeV1::MoreWork);
    assert_eq!(generation_file_count(&primary), 1);
    assert_eq!(generation_file_count(&mounted), 4);
    assert_eq!(
        code_generation_graph_replay_release_page(&primary, None)
            .expect("release queue")
            .releases
            .len(),
        5
    );

    let second = run_registered_code_generation_retention(
        &store,
        &mounted_store_roots,
        &schedulers,
        &profile_database,
        &observations,
        &CancellationToken::new(),
    )
    .await;
    assert_eq!(second, CodeGenerationRetentionOutcomeV1::Complete);

    let mut unmounted_everywhere = CodeGenerationRetentionOutcomeV1::MoreWork;
    for _ in 0..4 {
        unmounted_everywhere = run_registered_code_generation_retention(
            &store,
            &BTreeSet::new(),
            &schedulers,
            &profile_database,
            &observations,
            &CancellationToken::new(),
        )
        .await;
        if unmounted_everywhere == CodeGenerationRetentionOutcomeV1::Complete {
            break;
        }
    }
    assert_eq!(
        unmounted_everywhere,
        CodeGenerationRetentionOutcomeV1::Complete
    );
    assert_eq!(generation_file_count(&mounted), 1);
}

struct ScopeWindowsFixture {
    store: RegisteredProjectStoreV1,
    /// Store-root order, which is independent of checkout-name order.
    scopes: Vec<(PathBuf, PathBuf)>,
    profile_database: tracedecay_global_db::RegisteredGlobalDbLeaseV1,
    schedulers: CodeIndexSchedulerRegistryV1,
    observations: StoreTelemetrySamplingRegistry,
    _runtime: RegisteredGlobalDbTestRuntime,
    temp: tempfile::TempDir,
}

impl ScopeWindowsFixture {
    async fn new() -> Self {
        let temp = tempfile::tempdir().expect("scope windows fixture");
        let profile_root = temp.path().join("profile");
        let runtime = RegisteredGlobalDbTestRuntime::profile(&profile_root)
            .await
            .expect("registered profile authority");
        let data_root = profile_sharded_data_root(&profile_root, "proj_scope_windows");
        let mut scopes = (0..5)
            .map(|index| {
                let checkout = temp.path().join(format!("checkout-{index}"));
                std::fs::create_dir_all(&checkout).expect("checkout");
                let checkout = checkout.canonicalize().expect("canonical checkout");
                (code_index_store_root(&data_root, &checkout), checkout)
            })
            .collect::<Vec<_>>();
        scopes.sort_by(|left, right| left.0.cmp(&right.0));
        Self {
            store: RegisteredProjectStoreV1 {
                data_root,
                canonical_root: scopes[1].1.clone(),
            },
            scopes,
            profile_database: runtime.profile_database_arc(),
            schedulers: unmounted_scheduler_registry(),
            observations: StoreTelemetrySamplingRegistry::default(),
            _runtime: runtime,
            temp,
        }
    }

    fn seed(&self, index: usize) {
        let (scope, checkout) = &self.scopes[index];
        write_generation_store_fixture(scope, 4);
        record_scope_root(scope, checkout).expect("record exact scope root");
    }

    fn counts(&self) -> Vec<Option<usize>> {
        self.scopes
            .iter()
            .map(|(scope, _)| scope.is_dir().then(|| generation_file_count(scope)))
            .collect()
    }

    async fn run(
        &self,
        mounted: &BTreeSet<PathBuf>,
        cancellation: &CancellationToken,
    ) -> CodeGenerationRetentionOutcomeV1 {
        let before = self.counts();
        let outcome = run_registered_code_generation_retention(
            &self.store,
            mounted,
            &self.schedulers,
            &self.profile_database,
            &self.observations,
            cancellation,
        )
        .await;
        let after = self.counts();
        assert!(
            before
                .iter()
                .zip(&after)
                .filter(|(before, after)| before != after)
                .count()
                <= 1,
            "one admitted store unit changed multiple scopes: {before:?} -> {after:?}"
        );
        outcome
    }
}

/// Real collection under a contended generation-store lock, with scopes
/// joining, leaving, and changing mount ownership between admitted units.
#[tokio::test]
async fn registered_scope_windows_bound_work_and_resume_changed_inventory() {
    let fixture = ScopeWindowsFixture::new().await;
    for index in 1..5 {
        fixture.seed(index);
    }
    let cancellation = CancellationToken::new();
    let mut mounted = BTreeSet::from([fixture.scopes[4].0.clone()]);
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::MoreWork
    );
    assert_eq!(fixture.counts(), [None, Some(1), Some(4), Some(4), Some(4)]);

    let publisher = acquire_code_generation_store_lock(&fixture.scopes[2].0)
        .expect("hold the next scope's publication lock");
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::Failed
    );
    assert_eq!(fixture.counts(), [None, Some(1), Some(4), Some(4), Some(4)]);
    // A new scope sorts before the retained cursor. Another scope retires
    // before its turn, and the formerly mounted scope becomes eligible.
    fixture.seed(0);
    std::fs::remove_dir_all(&fixture.scopes[3].0).expect("retire an unvisited fixture scope");
    mounted = BTreeSet::from([fixture.scopes[1].0.clone()]);
    fixture
        .observations
        .retain_project_maintenance_state(&BTreeSet::new());
    fixture
        .observations
        .retain_text_artifact_scan_projects(&BTreeSet::from([fixture.store.data_root.clone()]));
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::Failed,
        "a healthy sibling must preserve the failed scope's retry"
    );
    assert_eq!(fixture.counts(), [Some(4), Some(1), Some(4), None, Some(1)]);
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert_eq!(
        fixture.run(&mounted, &cancelled).await,
        CodeGenerationRetentionOutcomeV1::Failed
    );
    assert_eq!(fixture.counts(), [Some(4), Some(1), Some(4), None, Some(1)]);
    drop(publisher);

    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::Failed
    );
    assert_eq!(
        fixture.counts(),
        [Some(1), Some(1), Some(4), None, Some(1)],
        "the new scope before the cursor must receive a turn after wrap"
    );
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::MoreWork
    );
    assert_eq!(fixture.counts(), [Some(1), Some(1), Some(1), None, Some(1)]);

    let mut outcome = CodeGenerationRetentionOutcomeV1::MoreWork;
    for _ in 0..3 {
        outcome = fixture.run(&mounted, &cancellation).await;
        if outcome == CodeGenerationRetentionOutcomeV1::Complete {
            break;
        }
    }
    assert_eq!(
        outcome,
        CodeGenerationRetentionOutcomeV1::Complete,
        "settled scopes must stop the continuation after bounded cleanup"
    );
    for _ in 0..3 {
        assert_eq!(
            fixture.run(&mounted, &cancellation).await,
            CodeGenerationRetentionOutcomeV1::Complete,
            "another project's continuation must not manufacture a new pending sweep"
        );
    }
    fixture
        .observations
        .finish_registered_scope_retention_journey();
    for expected in [
        CodeGenerationRetentionOutcomeV1::MoreWork,
        CodeGenerationRetentionOutcomeV1::MoreWork,
        CodeGenerationRetentionOutcomeV1::Complete,
    ] {
        assert_eq!(
            fixture.run(&mounted, &cancellation).await,
            expected,
            "the next full journey must visit all three eligible scopes"
        );
    }
    for index in [0, 1, 2, 4] {
        assert_eq!(
            code_generation_graph_replay_release_page(&fixture.scopes[index].0, None)
                .expect("durable release queue")
                .releases
                .len(),
            3,
            "each collected scope preserves every retired graph generation"
        );
    }
}

/// Only root evidence read at the selected scope's turn can authorize its
/// collection. Bad records and vanished checkouts leave generations intact.
#[tokio::test]
async fn registered_scope_windows_revalidate_selected_root_evidence() {
    let fixture = ScopeWindowsFixture::new().await;
    fixture.seed(0);
    fixture.seed(2);
    let mounted = BTreeSet::new();
    let cancellation = CancellationToken::new();
    fixture.run(&mounted, &cancellation).await;
    assert_eq!(fixture.counts(), [Some(1), None, Some(4), None, None]);

    let (scope, checkout) = &fixture.scopes[2];
    record_scope_root(scope, &fixture.scopes[4].1).expect("write a mismatched root record");
    fixture.run(&mounted, &cancellation).await;
    assert_eq!(
        generation_file_count(scope),
        4,
        "a foreign root record cannot authorize collection"
    );
    fixture.run(&mounted, &cancellation).await;

    std::fs::remove_file(scope.join(SCOPE_ROOT_RECORD_FILE)).expect("remove root evidence");
    fixture.run(&mounted, &cancellation).await;
    assert_eq!(
        generation_file_count(scope),
        4,
        "an unproved secondary scope must remain untouched"
    );
    fixture.run(&mounted, &cancellation).await;

    record_scope_root(scope, checkout).expect("restore exact root record");
    std::fs::remove_dir(checkout).expect("remove the empty checkout");
    fixture.run(&mounted, &cancellation).await;
    assert_eq!(
        generation_file_count(scope),
        4,
        "a vanished checkout belongs to stranded-scope reconciliation"
    );
    fixture.run(&mounted, &cancellation).await;

    std::fs::create_dir(checkout).expect("restore checkout");
    fixture.run(&mounted, &cancellation).await;
    assert_eq!(
        generation_file_count(scope),
        1,
        "later turns must re-read valid root evidence and collect normally"
    );
    assert_eq!(
        code_generation_graph_replay_release_page(scope, None)
            .expect("retired generations retain replay authority")
            .releases
            .len(),
        3
    );
}

/// A blocked sibling keeps the traversal alive, but must not turn a prior
/// Complete outcome into a permanent cache of the healthy scope's contents.
#[tokio::test]
async fn registered_scope_windows_revisit_new_work_while_a_sibling_is_busy() {
    let fixture = ScopeWindowsFixture::new().await;
    fixture.seed(0);
    fixture.seed(1);
    let mounted = BTreeSet::new();
    let cancellation = CancellationToken::new();
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::MoreWork
    );
    let publisher = acquire_code_generation_store_lock(&fixture.scopes[1].0)
        .expect("hold the sibling's publication lock");
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::Failed
    );
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::Failed
    );
    assert_eq!(fixture.counts(), [Some(1), Some(4), None, None, None]);

    // Scope 0 has finished both collection and its cleanup continuation.
    // Publish new identities without resurrecting its retired generation files.
    {
        let _publication = acquire_code_generation_store_lock(&fixture.scopes[0].0)
            .expect("publish into the healthy scope");
        write_generation_store_fixture_range(&fixture.scopes[0].0, 4..6);
    }
    assert_eq!(fixture.counts(), [Some(3), Some(4), None, None, None]);
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::Failed
    );
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::Failed
    );
    assert_eq!(
        fixture.counts(),
        [Some(1), Some(4), None, None, None],
        "the healthy scope must collect new publications before the sibling's lock is released"
    );
    assert_eq!(
        code_generation_graph_replay_release_page(&fixture.scopes[0].0, None)
            .expect("all five retired generations remain replayable")
            .releases
            .len(),
        5
    );

    drop(publisher);
    let mut outcome = CodeGenerationRetentionOutcomeV1::MoreWork;
    for _ in 0..3 {
        outcome = fixture.run(&mounted, &cancellation).await;
        if outcome == CodeGenerationRetentionOutcomeV1::Complete {
            break;
        }
    }
    assert_eq!(outcome, CodeGenerationRetentionOutcomeV1::Complete);
    assert_eq!(fixture.counts(), [Some(1), Some(1), None, None, None]);
}

#[tokio::test]
async fn registered_scope_windows_release_progress_with_its_registry_owner() {
    let fixture = ScopeWindowsFixture::new().await;
    fixture.seed(0);
    fixture.seed(1);
    let mounted = BTreeSet::new();
    let cancellation = CancellationToken::new();
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::MoreWork
    );

    fixture
        .observations
        .retain_text_artifact_scan_projects(&BTreeSet::new());
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::MoreWork
    );
    assert_eq!(
        fixture.counts(),
        [Some(1), Some(4), None, None, None],
        "a retired registry cursor must restart from current scope authority"
    );

    let shared_owner = fixture.observations.clone();
    shared_owner.release_retained_handles_for_shutdown();
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::MoreWork
    );
    assert_eq!(
        fixture.counts(),
        [Some(1), Some(4), None, None, None],
        "shutdown must release the retained traversal even through registry clones"
    );
    assert_eq!(
        fixture.run(&mounted, &cancellation).await,
        CodeGenerationRetentionOutcomeV1::MoreWork
    );
    assert_eq!(fixture.counts(), [Some(1), Some(1), None, None, None]);
}

/// A first failed scope has never emitted Continue. The next outer window
/// contains only settled projects, but must preserve that failure and the
/// inner cursor so the failed project's healthy sibling still gets its turn.
#[tokio::test]
async fn registered_scope_first_failure_survives_another_project_window() {
    let fixture = ScopeWindowsFixture::new().await;
    fixture.seed(0);
    fixture.seed(1);
    let publisher = acquire_code_generation_store_lock(&fixture.scopes[0].0)
        .expect("hold the first scope's publication lock");
    let mut stores = vec![fixture.store.clone()];
    let mut keys = vec!["r:proj_scope_windows".to_owned()];
    for index in 1..16 {
        let project_id = format!("proj_zsettled_{index:02}");
        let data_root =
            profile_sharded_data_root(&fixture.temp.path().join("profile"), &project_id);
        let checkout = fixture.temp.path().join(format!("settled-{index}"));
        std::fs::create_dir_all(&data_root).expect("registered project shard");
        std::fs::create_dir_all(&checkout).expect("settled project root");
        stores.push(RegisteredProjectStoreV1 {
            data_root,
            canonical_root: checkout
                .canonicalize()
                .expect("canonical settled project root"),
        });
        keys.push(format!("r:{project_id}"));
    }
    let cancellation = CancellationToken::new();
    let mut pending = StoreMaintenanceContinuations::default();
    let mut cursor: Option<String> = None;
    for turn in 0..3 {
        pending.retain_stores(&keys);
        pending.seed_stores(&keys);
        let (window, next) = select_store_window(&keys, cursor.as_deref(), 8);
        assert_eq!(
            window.contains(&0),
            turn != 1,
            "the middle outer window must exclude the failed project"
        );
        let mut outcome = MaintenanceTickOutcome::Complete;
        for index in window {
            let unit = run_registered_project_generation_maintenance(
                &stores[index],
                &BTreeSet::new(),
                &fixture.schedulers,
                &fixture.profile_database,
                &fixture.observations,
                &cancellation,
            )
            .await;
            pending.record_full_pass(&keys[index], unit);
            outcome = outcome.combine(unit);
        }
        outcome = pending.combine(outcome);
        if outcome.is_complete() {
            pending.finish_journey();
            fixture
                .observations
                .finish_registered_scope_retention_journey();
        }
        assert_eq!(
            outcome,
            MaintenanceTickOutcome::Retry,
            "an unrelated settled window must keep the failed project's full retry"
        );
        cursor = next;
    }
    assert_eq!(
        fixture.counts(),
        [Some(4), Some(1), None, None, None],
        "the retained cursor must reach the healthy scope while its sibling remains locked"
    );
    drop(publisher);
}
