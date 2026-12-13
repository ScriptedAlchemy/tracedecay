use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use serde_json::json;
use tempfile::{TempDir, tempdir};
use tracedecay_domain::{
    Confidence, FactCategoryV1, FactId, FactIdentityMaterialV1, FactIdentitySourceV1, FactOwnerV1,
    PayloadAccessState, ProjectId, ProvenanceId, UtcMicros,
};
use tracedecay_store::{
    FactReadControl, FactStore, FactStoreError, FactWriteControl,
    ProjectMemoryDashboardFactDetailQueryV1, ProjectMemoryDashboardMemoryOverviewQueryV1,
    ProjectMemoryDashboardOplogQueryV1, ProjectMemoryDashboardVectorPointsQueryV1,
    ProjectMemoryFactAddMaterialV1, ProjectMemoryFactFeedbackHistoryQueryV1, ProjectMemoryFactIdV1,
    ProjectMemoryFactProjectionV1, ProjectMemoryFactRemoveCommandV1, ProjectMemoryFactStore,
    ProjectMemoryFactSupersedeCommandV1, ProjectMemoryFactSupersedeOutcomeV1,
};

use crate::fact_store::DatabaseFactStore;
use crate::fact_store::crud::{initial_batch, sanitize_payload};
use crate::fact_store::primitives::payload_access_label;
use tracedecay_privacy::{MemoryFactSanitizationV1, sanitize_memory_fact_payload};
use tracedecay_runtime_core::db::engine::params;
use tracedecay_runtime_core::db::{Database, DatabaseAuthority, TestDatabaseRuntimeMode};

async fn database(label: &str) -> (TempDir, Database) {
    let directory = tempdir().expect("create dashboard read-control fixture directory");
    let path = directory.path().join(format!("{label}.db"));
    let authority = DatabaseAuthority::acquire_test(&path, "dashboard read-control authority")
        .expect("acquire dashboard read-control authority");
    tracedecay_global_db::register_registered_schema_installer();
    let (database, _) =
        Database::publish_test_runtime(&path, &authority, TestDatabaseRuntimeMode::Initialize)
            .await
            .expect("publish dashboard read-control runtime");
    (directory, database)
}

fn write_control() -> FactWriteControl {
    FactWriteControl::new(Arc::new(|| false), Arc::new(|| true))
}

fn interrupt_on_check(cancel_at: usize) -> (Arc<AtomicUsize>, FactReadControl) {
    let checks = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&checks);
    let control = FactReadControl::new(Arc::new(move || {
        observed.fetch_add(1, Ordering::AcqRel) + 1 >= cancel_at
    }));
    (checks, control)
}

async fn seed_fact(database: &Database) {
    let sanitized = sanitize_payload(
        "dashboard cancellation uses canonical on-read FHRR",
        FactCategoryV1::Project,
        &["dashboard".to_owned()],
        &["FHRR".to_owned()],
        &json!({"fixture": "dashboard-read-control"}),
        None,
    )
    .expect("sanitize dashboard fixture payload")
    .expect("dashboard fixture payload remains durable");
    let batch = initial_batch(
        &FactOwnerV1::Profile,
        &ProvenanceId::new("dashboard.read-control.seed".to_owned())
            .expect("dashboard fixture operation id"),
        sanitized.payload,
        sanitized.access,
        Confidence::new(0.8).expect("dashboard fixture confidence"),
        None,
        UtcMicros(1_000_000),
    )
    .expect("dashboard fixture batch");
    DatabaseFactStore::new(database)
        .commit_fact(batch, &write_control())
        .await
        .expect("commit dashboard fixture fact");
}

/// Commits one fact through the production add path so its sanitizer receipt,
/// lineage, current projection, and payload row are all canonical.
async fn add_fact(
    store: &DatabaseFactStore<'_>,
    owner: FactOwnerV1,
    operation_id: &str,
    content: &str,
    entities: &[&str],
) -> ProjectMemoryFactIdV1 {
    // The canonical payload sorts labels before hashing, and the sanitizer
    // receipt is computed over that same wire, so both must see one order.
    let mut entities = entities
        .iter()
        .map(|entity| (*entity).to_owned())
        .collect::<Vec<_>>();
    entities.sort_unstable();
    let material = json!({
        "content": content,
        "category": "project",
        "tags": ["entity-count-parity"],
        "entities": entities,
        "metadata": {"fixture": operation_id},
    });
    let receipt = match sanitize_memory_fact_payload(material.clone())
        .expect("sanitize entity-count parity fixture")
    {
        MemoryFactSanitizationV1::Durable { payload, receipt } => {
            assert_eq!(payload, material);
            receipt
        }
        MemoryFactSanitizationV1::Quarantined => {
            panic!("entity-count parity fixture must remain durable")
        }
    };
    let command = ProjectMemoryFactAddMaterialV1::new(
        owner,
        content.to_owned(),
        FactCategoryV1::Project,
        None,
        vec!["entity-count-parity".to_owned()],
        entities,
        json!({"fixture": operation_id}),
        receipt,
        None,
        Confidence::new(0.8).expect("entity-count parity fixture trust"),
        None,
    )
    .and_then(|material| {
        material.into_command(
            ProvenanceId::new(operation_id.to_owned()).expect("entity-count parity operation id"),
        )
    })
    .expect("entity-count parity add command");
    let outcome = store
        .add_project_memory_fact(command, &write_control())
        .await
        .expect("commit entity-count parity fact");
    // A semantic near-duplicate or possible-conflict classification still
    // commits the fact. Only a normalized duplicate is a no-write outcome,
    // and that would silently shrink the fixture and make every expected
    // total meaningless. A committed add always carries a commit receipt.
    assert!(
        outcome.commit_receipt().is_some(),
        "fixture content was suppressed as a normalized duplicate"
    );
    ProjectMemoryFactIdV1::new(
        outcome.fact().owner().clone(),
        outcome.fact().fact_id().clone(),
    )
    .expect("entity-count parity fact target")
}

async fn overview_entity_count(store: &DatabaseFactStore<'_>, owner: &FactOwnerV1) -> (u64, u64) {
    let overview = store
        .dashboard_project_memory_overview(
            ProjectMemoryDashboardMemoryOverviewQueryV1::new(owner.clone(), 8, 8)
                .expect("entity-count parity overview query"),
            &FactReadControl::new(Arc::new(|| false)),
        )
        .await
        .expect("entity-count parity overview");
    (overview.fact_count, overview.entity_count)
}

async fn status_counts(store: &DatabaseFactStore<'_>, owner: &FactOwnerV1) -> (u64, u64) {
    let status = store
        .project_memory_status(owner.clone(), &FactReadControl::new(Arc::new(|| false)))
        .await
        .expect("entity-count parity status");
    (status.fact_count(), status.entity_count())
}

/// Both surfaces must report the same totals after every mutation. The
/// expected values are stated per step so a shared regression cannot hide
/// behind the parity assertion.
async fn assert_parity(
    store: &DatabaseFactStore<'_>,
    owner: &FactOwnerV1,
    expected: (u64, u64),
    context: &str,
) {
    let overview = overview_entity_count(store, owner).await;
    let status = status_counts(store, owner).await;
    assert_eq!(overview, expected, "dashboard overview at {context}");
    assert_eq!(status, expected, "memory status at {context}");
}

#[tokio::test]
async fn dashboard_and_status_report_the_same_normalized_distinct_entity_count() {
    let (_directory, database) = database("entity-count-parity").await;
    let store = DatabaseFactStore::new(&database);
    let owner = FactOwnerV1::Profile;
    assert_parity(&store, &owner, (0, 0), "an empty store").await;

    // "Billing" and "billing" are two distinct canonical labels that the
    // count must fold into one entity; "Cache" stays distinct.
    add_fact(
        &store,
        owner.clone(),
        "operation.entity-count-parity.billing",
        "Billing holds are released by finance",
        &["Billing", "billing", "Cache"],
    )
    .await;
    assert_parity(&store, &owner, (1, 2), "one fact with case-folded entities").await;

    // A second fact repeats an existing entity in another case and adds one.
    add_fact(
        &store,
        owner.clone(),
        "operation.entity-count-parity.routing",
        "Routing prefers the regional gateway",
        &["CACHE", "Routing"],
    )
    .await;
    assert_parity(&store, &owner, (2, 3), "two facts sharing an entity").await;
}

#[tokio::test]
async fn entity_counts_stay_inside_their_owner() {
    let (_directory, database) = database("entity-count-owner-isolation").await;
    let store = DatabaseFactStore::new(&database);
    let profile = FactOwnerV1::Profile;
    let project = FactOwnerV1::Project {
        project_id: ProjectId::new("project.entity-count-parity").expect("parity project id"),
    };
    let other_project = FactOwnerV1::Project {
        project_id: ProjectId::new("project.entity-count-other").expect("other parity project id"),
    };

    add_fact(
        &store,
        profile.clone(),
        "operation.entity-count-parity.profile",
        "The profile prefers terse status lines",
        &["Voice"],
    )
    .await;
    add_fact(
        &store,
        project.clone(),
        "operation.entity-count-parity.project",
        "The project deploys through the regional gateway",
        &["Gateway", "Voice"],
    )
    .await;

    assert_parity(&store, &profile, (1, 1), "the profile owner").await;
    assert_parity(&store, &project, (1, 2), "the project owner").await;
    assert_parity(&store, &other_project, (0, 0), "an unowned project").await;
}

#[tokio::test]
async fn entity_counts_exclude_facts_that_are_not_eligible_or_have_no_active_assertion() {
    let (_directory, database) = database("entity-count-exclusions").await;
    let store = DatabaseFactStore::new(&database);
    let owner = FactOwnerV1::Profile;
    let control = write_control();
    let eligible = add_fact(
        &store,
        owner.clone(),
        "operation.entity-count-exclusions.eligible",
        "Aardvarks forage during moonlit hours",
        &["Eligible"],
    )
    .await;
    let removed = add_fact(
        &store,
        owner.clone(),
        "operation.entity-count-exclusions.removed",
        "Brambling finches migrate across frozen tundra",
        &["Removed"],
    )
    .await;
    let superseded = add_fact(
        &store,
        owner.clone(),
        "operation.entity-count-exclusions.superseded",
        "Capybaras lounge beside steaming geysers",
        &["Superseded"],
    )
    .await;
    let successor = add_fact(
        &store,
        owner.clone(),
        "operation.entity-count-exclusions.successor",
        "Dachshunds tunnel beneath ancient oaks",
        &["Successor"],
    )
    .await;
    let hidden_states = [
        ("redacted", PayloadAccessState::Redacted),
        ("quarantined", PayloadAccessState::Quarantined),
        ("retention_expired", PayloadAccessState::RetentionExpired),
        ("unavailable", PayloadAccessState::Unavailable),
        ("ambiguous", PayloadAccessState::Ambiguous),
    ];
    let mut hidden = Vec::with_capacity(hidden_states.len());
    for (label, state) in hidden_states {
        let target = add_fact(
            &store,
            owner.clone(),
            &format!("operation.entity-count-exclusions.{label}"),
            &format!("{label} pangolin {label} quokka {label}"),
            &[label],
        )
        .await;
        hidden.push((label, state, target));
    }
    assert_parity(&store, &owner, (9, 9), "nine eligible facts").await;

    // A production removal is a terminal payload-access transition.
    store
        .remove_project_memory_fact(
            ProjectMemoryFactRemoveCommandV1::new(
                removed.clone(),
                ProvenanceId::new("operation.entity-count-exclusions.remove".to_owned())
                    .expect("entity-count exclusion remove operation"),
                None,
                None,
            )
            .expect("entity-count exclusion remove command"),
            &control,
        )
        .await
        .expect("remove entity-count exclusion fact");
    assert_parity(&store, &owner, (8, 8), "after a removal").await;

    // A production supersession clears the active assertion while the fact
    // and its payload row both remain.
    let outcome = store
        .supersede_project_memory_fact(
            ProjectMemoryFactSupersedeCommandV1::new(
                superseded.clone(),
                successor.clone(),
                ProvenanceId::new("operation.entity-count-exclusions.supersede".to_owned())
                    .expect("entity-count exclusion supersede operation"),
                None,
                None,
            )
            .expect("entity-count exclusion supersede command"),
            &control,
        )
        .await
        .expect("supersede entity-count exclusion fact");
    assert!(matches!(
        outcome,
        ProjectMemoryFactSupersedeOutcomeV1::Superseded { .. }
    ));
    assert_parity(&store, &owner, (7, 7), "after a supersession").await;

    // The superseded fact is the case only the active-assertion predicate can
    // exclude: prove its payload row survives and its access stays eligible,
    // so the count above cannot have dropped for any other reason.
    let snapshot = database
        .begin_memory_read_transaction("verify superseded entity-count exclusion")
        .await
        .expect("begin superseded exclusion verification");
    let mut rows = snapshot
        .query(
            "SELECT current_facts.payload_access, current_facts.active_assertion_id,
                    COUNT(payloads.assertion_id)
             FROM memory_v2_current_facts AS current_facts
             LEFT JOIN memory_v2_assertion_payloads AS payloads
               ON payloads.fact_id = current_facts.fact_id
              AND payloads.owner_kind = current_facts.owner_kind
              AND payloads.project_id = current_facts.project_id
             WHERE current_facts.fact_id = ?1 AND current_facts.owner_kind = ?2
               AND current_facts.project_id = ?3
             GROUP BY current_facts.fact_id",
            params![superseded.fact_id().as_str(), "profile", "",],
        )
        .await
        .expect("read superseded exclusion state");
    let row = rows
        .next()
        .await
        .expect("read superseded exclusion row")
        .expect("superseded fact keeps its current projection");
    assert_eq!(
        row.get::<String>(0).expect("superseded payload access"),
        "eligible"
    );
    assert_eq!(
        row.get::<Option<String>>(1).expect("superseded assertion"),
        None
    );
    assert!(row.get::<i64>(2).expect("surviving payload rows") >= 1);
    drop(rows);
    snapshot
        .commit()
        .await
        .expect("finish superseded exclusion verification");

    // The remaining non-eligible states have no single production command;
    // install them the way the payload-access fixtures do, in one isolated
    // transaction, then prove each one leaves both totals.
    let transaction = database
        .begin_memory_write_transaction("install entity-count exclusion states")
        .await
        .expect("begin entity-count exclusion transaction");
    for (label, state, target) in &hidden {
        assert_eq!(
            transaction
                .execute(
                    "UPDATE memory_v2_current_facts SET payload_access = ?1 WHERE fact_id = ?2",
                    params![payload_access_label(*state), target.fact_id().as_str()],
                )
                .await
                .unwrap_or_else(|error| panic!("set {label} payload state: {error}")),
            1
        );
    }
    transaction
        .commit()
        .await
        .expect("commit entity-count exclusion states");
    assert_parity(&store, &owner, (2, 2), "after five hidden payload states").await;

    // The list retains typed unavailable rows. Only available facts contribute to the totals.
    let overview = store
        .dashboard_project_memory_overview(
            ProjectMemoryDashboardMemoryOverviewQueryV1::new(owner.clone(), 8, 8)
                .expect("entity-count exclusion overview query"),
            &FactReadControl::new(Arc::new(|| false)),
        )
        .await
        .expect("entity-count exclusion overview");
    assert_eq!(overview.facts.len(), 2 + hidden.len());
    for target in [&eligible, &successor] {
        assert!(overview.facts.iter().any(|summary| matches!(
            &summary.fact,
            ProjectMemoryFactProjectionV1::Available(fact) if fact.fact_id() == target.fact_id()
        )));
    }
    for (label, state, target) in hidden {
        assert!(
            overview.facts.iter().any(|summary| matches!(
                &summary.fact,
                ProjectMemoryFactProjectionV1::Unavailable(fact)
                    if fact.fact_id() == target.fact_id() && fact.payload_access() == state
            )),
            "expected a typed {label} projection"
        );
    }
}

#[tokio::test]
async fn entity_count_reads_observe_a_live_cancellation() {
    let (_directory, database) = database("entity-count-cancellation").await;
    let store = DatabaseFactStore::new(&database);
    let owner = FactOwnerV1::Profile;
    add_fact(
        &store,
        owner.clone(),
        "operation.entity-count-cancellation",
        "Cancellation interrupts the shared entity count",
        &["Cancelled"],
    )
    .await;

    // The status path is fixed: 1 = status entry, 2 = status-count entry,
    // 3 = after the status-count SQL, 4 = shared entity-count entry,
    // 5 = after the entity-count SQL. Checks 4 and 5 land inside the shared
    // helper, so both must surface the typed cancellation.
    for cancel_at in [4, 5] {
        let (checks, control) = interrupt_on_check(cancel_at);
        assert!(
            matches!(
                store.project_memory_status(owner.clone(), &control).await,
                Err(FactStoreError::ReadCancelled)
            ),
            "status cancellation at check {cancel_at} must stay typed"
        );
        assert_eq!(checks.load(Ordering::Acquire), cancel_at);
    }

    // The overview runs the same shared helper. Cancelling on every check
    // index it can reach proves no index reports a total instead of the
    // cancellation, without pinning the unrelated projection-loop shape.
    let uncancelled_checks = {
        let (checks, control) = interrupt_on_check(usize::MAX);
        store
            .dashboard_project_memory_overview(
                ProjectMemoryDashboardMemoryOverviewQueryV1::new(owner.clone(), 8, 8)
                    .expect("entity-count cancellation overview query"),
                &control,
            )
            .await
            .expect("uncancelled entity-count overview");
        checks.load(Ordering::Acquire)
    };
    // The overview consults the control before and after every query, so a
    // total this small means it stopped observing cancellation altogether.
    assert!(
        uncancelled_checks >= 4,
        "overview must consult its read control, saw {uncancelled_checks} checks"
    );
    for cancel_at in 1..=uncancelled_checks {
        let (checks, control) = interrupt_on_check(cancel_at);
        let result = store
            .dashboard_project_memory_overview(
                ProjectMemoryDashboardMemoryOverviewQueryV1::new(owner.clone(), 8, 8)
                    .expect("entity-count cancellation overview query"),
                &control,
            )
            .await;
        assert!(
            matches!(result, Err(FactStoreError::ReadCancelled)),
            "overview cancellation at check {cancel_at} must stay typed"
        );
        assert_eq!(checks.load(Ordering::Acquire), cancel_at);
    }
}

#[tokio::test]
async fn vector_snapshot_uses_the_canonical_store_revision() {
    let (_directory, database) = database("vector-store-revision").await;
    let store = DatabaseFactStore::new(&database);
    let read_control = FactReadControl::new(Arc::new(|| false));

    let initial = store
        .dashboard_project_memory_store_revision(FactOwnerV1::Profile, &read_control)
        .await
        .expect("initial store revision");
    seed_fact(&database).await;
    let current = store
        .dashboard_project_memory_store_revision(FactOwnerV1::Profile, &read_control)
        .await
        .expect("current store revision");
    assert!(current > initial);

    let snapshot = store
        .dashboard_project_memory_vector_snapshot(
            ProjectMemoryDashboardVectorPointsQueryV1::new(FactOwnerV1::Profile, None, 8)
                .expect("dashboard vector query"),
            &read_control,
        )
        .await
        .expect("vector snapshot");
    assert_eq!(snapshot.store_revision(), current);
    assert_eq!(snapshot.points().len(), 1);
}

#[tokio::test]
async fn overview_observes_live_cancellation_between_sql_and_projection_stages() {
    let (_directory, database) = database("overview-cancellation").await;
    let (checks, read_control) = interrupt_on_check(4);
    let query = ProjectMemoryDashboardMemoryOverviewQueryV1::new(FactOwnerV1::Profile, 8, 8)
        .expect("dashboard overview query");

    let result = DatabaseFactStore::new(&database)
        .dashboard_project_memory_overview(query, &read_control)
        .await;

    assert!(matches!(result, Err(FactStoreError::ReadCancelled)));
    assert!(checks.load(Ordering::Acquire) >= 4);
}

#[tokio::test]
async fn vector_points_observe_cancellation_after_per_fact_encoding() {
    let (_directory, database) = database("vector-cancellation").await;
    seed_fact(&database).await;
    let (checks, read_control) = interrupt_on_check(6);
    let query = ProjectMemoryDashboardVectorPointsQueryV1::new(FactOwnerV1::Profile, None, 8)
        .expect("dashboard vector query");

    let result = DatabaseFactStore::new(&database)
        .dashboard_project_memory_vector_snapshot(query, &read_control)
        .await;

    assert!(matches!(result, Err(FactStoreError::ReadCancelled)));
    assert!(checks.load(Ordering::Acquire) >= 6);
}

#[tokio::test]
async fn status_detail_feedback_and_oplog_observe_live_read_control() {
    let (_directory, database) = database("remaining-dashboard-cancellation").await;
    let store = DatabaseFactStore::new(&database);
    let target = ProjectMemoryFactIdV1::new(
        FactOwnerV1::Profile,
        FactId::derive(
            &FactIdentityMaterialV1::new(
                FactOwnerV1::Profile,
                FactIdentitySourceV1::Application {
                    operation_id: ProvenanceId::new("dashboard.read-control.missing".to_owned())
                        .expect("dashboard fixture operation id"),
                },
            )
            .expect("dashboard fixture identity material"),
        )
        .expect("dashboard fixture fact id"),
    )
    .expect("dashboard fixture fact target");

    let (_, status_control) = interrupt_on_check(2);
    assert!(matches!(
        store
            .project_memory_status(FactOwnerV1::Profile, &status_control)
            .await,
        Err(FactStoreError::ReadCancelled)
    ));

    let (_, detail_control) = interrupt_on_check(2);
    assert!(matches!(
        store
            .dashboard_project_memory_fact_detail(
                ProjectMemoryDashboardFactDetailQueryV1::new(target.clone())
                    .expect("dashboard detail query"),
                &detail_control,
            )
            .await,
        Err(FactStoreError::ReadCancelled)
    ));

    let (_, feedback_control) = interrupt_on_check(2);
    assert!(matches!(
        store
            .project_memory_fact_feedback_history(
                ProjectMemoryFactFeedbackHistoryQueryV1::new(target, None, 8)
                    .expect("dashboard feedback query"),
                &feedback_control,
            )
            .await,
        Err(FactStoreError::ReadCancelled)
    ));

    let (_, oplog_control) = interrupt_on_check(2);
    assert!(matches!(
        store
            .dashboard_project_memory_oplog(
                ProjectMemoryDashboardOplogQueryV1::new(FactOwnerV1::Profile, 8)
                    .expect("dashboard oplog query"),
                &oplog_control,
            )
            .await,
        Err(FactStoreError::ReadCancelled)
    ));
}
