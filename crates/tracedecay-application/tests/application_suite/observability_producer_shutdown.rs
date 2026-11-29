use std::collections::BTreeSet;
use std::sync::{Arc, Barrier};
use std::time::Duration;

use tracedecay_application::observability::{
    BoundedObservabilityProducerV1, ObservabilityEmissionOutcomeV1,
    ObservabilityOwnerEmissionOutcomeV1, ObservabilityProducerDeadlinesV1,
    ObservabilityProducerIdentityV1, RegisteredAggregateShareExporterV1,
    RegisteredObservabilityPortV1, provider_latency_read_model,
};
use tracedecay_contracts::{
    AggregateShareExportRequestV1, ObservabilityAggregateExportApplicationV1,
    ObservabilityHorizonV1, ObservabilityQueryPort, ObservabilityQueryV1, ObservabilityRecordPort,
    now_micros,
};
use tracedecay_domain::{
    AnalyticsModeV1, CoverageStateV1, ObservabilityEnvelopeV1, ObservabilityPayloadV1,
    ObservabilityRetentionClassV1, ObservabilityTerminalResultV1, RetrievalQueryObservedV1,
    TelemetryDropObservedV1,
};
use tracedecay_session_memory::provider_usage::{
    AggregatedProviderUsageCountersV1, ProviderUsageAggregateV1, ProviderUsageCoverageV1,
};

const HANG_GUARD: Duration = Duration::from_secs(10);
/// A held writer exhausts this persistence deadline well inside the shutdown
/// budget, which the receipts written after its release still need.
const BLOCKED_WRITER_DEADLINES: ObservabilityProducerDeadlinesV1 =
    ObservabilityProducerDeadlinesV1 {
        persistence: Duration::from_millis(500),
        shutdown: Duration::from_secs(5),
    };

fn identity(scope: &str, boot: &str) -> ObservabilityProducerIdentityV1 {
    ObservabilityProducerIdentityV1 {
        authorized_scope_ref: scope.to_owned(),
        process_boot_id: boot.to_owned(),
        producer_revision: "producer.v1".to_owned(),
        configuration_revision: "configuration.v1".to_owned(),
        policy_revision: "policy.v1".to_owned(),
    }
}

fn envelope(scope: &str) -> ObservabilityEnvelopeV1 {
    let payload = ObservabilityPayloadV1::RetrievalQuery(RetrievalQueryObservedV1 {
        query_family: "exact_technical".to_owned(),
        enabled_lanes: vec!["exact_literal".to_owned()],
        candidate_budget: 10,
        context_budget: 10,
        token_budget: 100,
        answered: true,
        source_coverage: CoverageStateV1::Known,
        lane_coverage: CoverageStateV1::Known,
    });
    ObservabilityEnvelopeV1 {
        event_id: "event:active".to_owned(),
        event_kind: payload.event_kind().to_owned(),
        schema_revision: 1,
        idempotency_key: "idempotency:active".to_owned(),
        trace_id: "trace:active".to_owned(),
        scope_ref: scope.to_owned(),
        capability: "retrieval".to_owned(),
        operation: "query".to_owned(),
        event_time_micros: 1,
        observation_time_micros: 1,
        valid_from_micros: None,
        valid_until_micros: None,
        quantity: Some(1.0),
        unit: Some("events".to_owned()),
        terminal_result: Some(ObservabilityTerminalResultV1::Succeeded),
        producer_revision: "caller.v1".to_owned(),
        configuration_revision: "caller.v1".to_owned(),
        policy_revision: "caller.v1".to_owned(),
        watermark: "caller:1".to_owned(),
        coverage: CoverageStateV1::Known,
        sampling_probability: None,
        retention_class: ObservabilityRetentionClassV1::OptionalLocalDetail30d,
        emitted_count: 1,
        delayed_count: 0,
        dropped_count: 0,
        process_boot_id: "boot:caller".to_owned(),
        producer_sequence: 1,
        payload,
    }
}

fn drop_receipt(
    scope: &str,
    boot: &str,
    sequence: u64,
    lower_bound: u64,
    clean: bool,
    event_time_micros: i64,
) -> ObservabilityEnvelopeV1 {
    let payload = ObservabilityPayloadV1::TelemetryDrop(TelemetryDropObservedV1 {
        first_missing_sequence: sequence,
        last_missing_sequence: sequence,
        proved_drop_lower_bound: lower_bound.min(1),
        clean_shutdown_observed: clean,
    });
    let envelope = ObservabilityEnvelopeV1 {
        event_id: format!("{boot}:drop:{sequence}"),
        event_kind: payload.event_kind().to_owned(),
        schema_revision: 1,
        idempotency_key: format!("{boot}:drop:{sequence}"),
        trace_id: boot.to_owned(),
        scope_ref: scope.to_owned(),
        capability: "observability".to_owned(),
        operation: "drop".to_owned(),
        event_time_micros,
        observation_time_micros: event_time_micros,
        valid_from_micros: None,
        valid_until_micros: None,
        quantity: Some(lower_bound as f64),
        unit: Some("events".to_owned()),
        terminal_result: Some(if lower_bound > 0 {
            ObservabilityTerminalResultV1::Partial
        } else if clean {
            ObservabilityTerminalResultV1::Succeeded
        } else {
            ObservabilityTerminalResultV1::Unknown
        }),
        producer_revision: "producer.v1".to_owned(),
        configuration_revision: "configuration.v1".to_owned(),
        policy_revision: "policy.v1".to_owned(),
        watermark: format!("{boot}:{sequence}"),
        coverage: if lower_bound > 0 {
            CoverageStateV1::Partial
        } else if clean {
            CoverageStateV1::Known
        } else {
            CoverageStateV1::Unknown
        },
        sampling_probability: None,
        retention_class: ObservabilityRetentionClassV1::LocalRollup395d,
        emitted_count: 1,
        delayed_count: 0,
        dropped_count: lower_bound,
        process_boot_id: boot.to_owned(),
        producer_sequence: sequence,
        payload,
    };
    envelope.validate().expect("valid drop receipt fixture");
    envelope
}

async fn runtime() -> (
    tempfile::TempDir,
    tracedecay_global_db::tests::harness::RegisteredGlobalDbTestRuntime,
) {
    let root = tempfile::tempdir().expect("test root");
    let project = root.path().join("project");
    std::fs::create_dir_all(&project).expect("project");
    let project_id = tracedecay_domain::ProjectId::new("project.observability.shutdown")
        .expect("project identifier");
    let runtime = tracedecay_global_db::tests::harness::RegisteredGlobalDbTestRuntime::project(
        root.path().join("profile"),
        &project,
        project_id,
    )
    .await
    .expect("registered runtime");
    (root, runtime)
}

#[tokio::test]
async fn clean_shutdown_persists_zero_drop_terminal_without_relabeling_cancel() {
    let (_project, runtime) = runtime().await;
    let db = runtime.project_database_arc().expect("project database");
    let scope = "project.observability.shutdown";

    let idle =
        BoundedObservabilityProducerV1::start(db.clone(), identity(scope, "boot:clean-idle"), 4)
            .expect("idle producer");
    let idle_summary = idle.shutdown().await.expect("idle clean shutdown");
    assert_eq!(idle_summary.persisted, 1);
    assert_eq!(idle_summary.dropped, 0);
    assert!(!idle_summary.cancelled);
    assert!(
        db.claim_observability_rollup_dirty_day(scope, "shutdown:rollup-check", 30)
            .await
            .expect("inspect terminal day")
            .is_none(),
        "shutdown maintenance must include its final terminal carrier",
    );

    let active =
        BoundedObservabilityProducerV1::start(db.clone(), identity(scope, "boot:clean-active"), 4)
            .expect("active producer");
    assert_eq!(
        active
            .try_emit(envelope(scope))
            .expect("active observation"),
        ObservabilityEmissionOutcomeV1::Enqueued
    );
    let active_summary = active.shutdown().await.expect("active clean shutdown");
    assert_eq!(active_summary.persisted, 2);
    assert_eq!(active_summary.dropped, 0);
    assert!(!active_summary.cancelled);

    let cancelled =
        BoundedObservabilityProducerV1::start(db.clone(), identity(scope, "boot:cancelled"), 4)
            .expect("cancelled producer");
    let cancelled_summary = cancelled.cancel().await.expect("cancel producer");
    assert_eq!(cancelled_summary.persisted, 0);
    assert_eq!(cancelled_summary.dropped, 0);
    assert!(cancelled_summary.cancelled);

    let page = RegisteredObservabilityPortV1::new(&db)
        .query(ObservabilityQueryV1 {
            authorized_scope_ref: scope.to_owned(),
            event_kinds: Vec::new(),
            horizon: ObservabilityHorizonV1 {
                since_micros: 0,
                until_micros: i64::MAX,
            },
            after_watermark: None,
            limit: 8,
        })
        .await
        .expect("terminal receipt query");
    assert_eq!(page.events.len(), 3);
    assert!(
        page.events
            .iter()
            .all(|event| event.process_boot_id != "boot:cancelled"),
        "cancellation must not fabricate a clean terminal"
    );

    let terminal_for = |boot: &str| {
        page.events
            .iter()
            .find(|event| {
                event.process_boot_id == boot
                    && matches!(&event.payload, ObservabilityPayloadV1::TelemetryDrop(_))
            })
            .unwrap_or_else(|| panic!("missing terminal for {boot}"))
    };
    let idle_terminal = terminal_for("boot:clean-idle");
    assert_eq!(idle_terminal.producer_sequence, 1);
    assert_eq!(idle_terminal.watermark, "boot:clean-idle:1");
    assert_eq!(idle_terminal.dropped_count, 0);
    assert_eq!(idle_terminal.coverage, CoverageStateV1::Known);
    assert_eq!(
        idle_terminal.terminal_result,
        Some(ObservabilityTerminalResultV1::Succeeded)
    );
    let ObservabilityPayloadV1::TelemetryDrop(idle_drop) = &idle_terminal.payload else {
        unreachable!()
    };
    assert_eq!(idle_drop.first_missing_sequence, 1);
    assert_eq!(idle_drop.last_missing_sequence, 1);
    assert_eq!(idle_drop.proved_drop_lower_bound, 0);
    assert!(idle_drop.clean_shutdown_observed);

    let active_observation = page
        .events
        .iter()
        .find(|event| event.process_boot_id == "boot:clean-active" && event.operation == "query")
        .expect("active observation");
    assert_eq!(active_observation.producer_sequence, 1);
    let active_terminal = terminal_for("boot:clean-active");
    assert_eq!(active_terminal.producer_sequence, 2);
    assert_eq!(active_terminal.watermark, "boot:clean-active:2");
    let ObservabilityPayloadV1::TelemetryDrop(active_drop) = &active_terminal.payload else {
        unreachable!()
    };
    assert_eq!(active_drop.first_missing_sequence, 2);
    assert_eq!(active_drop.last_missing_sequence, 2);
    assert_eq!(active_drop.proved_drop_lower_bound, 0);
    assert!(active_drop.clean_shutdown_observed);

    let horizon = ObservabilityHorizonV1 {
        since_micros: 0,
        until_micros: now_micros().0,
    };
    let latency = provider_latency_read_model(
        Some(&db),
        Some(scope),
        &horizon,
        &ProviderUsageAggregateV1 {
            coverage: ProviderUsageCoverageV1::Complete,
            observations_seen: 0,
            totals: AggregatedProviderUsageCountersV1::unknown(),
            deltas: Vec::new(),
            issues: Vec::new(),
            upper_observation_sequence: None,
        },
    )
    .await;
    assert_eq!(latency.len(), 1);
    assert_eq!(
        latency[0].queue.p50.unavailable_reason.as_deref(),
        Some("provider_operation_resources_not_recorded")
    );

    let packet = ObservabilityAggregateExportApplicationV1::new(
        RegisteredAggregateShareExporterV1::new(&db),
    )
    .export(AggregateShareExportRequestV1 {
        mode: AnalyticsModeV1::AggregateShare,
        authorized_scope_ref: scope.to_owned(),
        horizon,
        max_cells: 16,
    })
    .await
    .expect("clean terminal aggregate export");
    assert!(packet.cells.is_empty());
    assert_eq!(packet.suppressed_cell_count, 2);
    assert_eq!(packet.capped_cell_count, 0);
}

#[tokio::test]
async fn persistence_failure_cannot_be_rewritten_as_a_clean_terminal() {
    let (_project, runtime) = runtime().await;
    let db = runtime.project_database_arc().expect("project database");
    let scope = "project.observability.shutdown";
    let blocker = db
        .begin_write_transaction()
        .await
        .expect("hold registered writer");
    let producer = BoundedObservabilityProducerV1::start_with_deadlines(
        db.clone(),
        identity(scope, "boot:persistence-failed"),
        1,
        BLOCKED_WRITER_DEADLINES,
    )
    .expect("producer");
    assert_eq!(
        producer
            .try_emit(envelope(scope))
            .expect("queued observation"),
        ObservabilityEmissionOutcomeV1::Enqueued
    );
    // The held writer parks the worker on each write for a whole persistence
    // deadline, so it frees the single slot at most once per deadline. A test
    // thread descheduled that long between offers sees the slot drained, so
    // offers continue until one overflows. They stop at that first drop,
    // which leaves its range pending for the shutdown receipts.
    let dropped = (2..=64).find(|offer| {
        let mut offered = envelope(scope);
        offered.event_id = format!("event:persistence-failed:{offer}");
        offered.idempotency_key = format!("idempotency:persistence-failed:{offer}");
        offered.trace_id = format!("trace:persistence-failed:{offer}");
        producer.try_emit(offered).expect("offered observation")
            == ObservabilityEmissionOutcomeV1::DroppedAtCapacity
    });
    assert!(dropped.is_some(), "the single slot must overflow");
    // A startup rollup pass may wait one deadline before the worker takes the
    // first observation, whose write then waits another.
    tokio::time::sleep(producer.persistence_deadline() * 3).await;
    blocker.commit().await.expect("release registered writer");

    let error = producer
        .shutdown()
        .await
        .expect_err("lost observation keeps shutdown typed as failed");
    assert!(
        error
            .to_string()
            .contains("observability_persistence_deadline"),
        "unexpected shutdown error: {error}"
    );

    let page = RegisteredObservabilityPortV1::new(&db)
        .query(ObservabilityQueryV1 {
            authorized_scope_ref: scope.to_owned(),
            event_kinds: vec!["telemetry.drop.observed.v1".to_owned()],
            horizon: ObservabilityHorizonV1 {
                since_micros: 0,
                until_micros: i64::MAX,
            },
            after_watermark: None,
            limit: 2,
        })
        .await
        .expect("failed terminal query");
    assert_eq!(page.events.len(), 2);
    let positive = page
        .events
        .iter()
        .find(|event| event.dropped_count > 0)
        .expect("positive drop receipt");
    let ObservabilityPayloadV1::TelemetryDrop(positive_drop) = &positive.payload else {
        panic!("positive receipt used the wrong payload")
    };
    assert!(!positive_drop.clean_shutdown_observed);
    assert_eq!(positive_drop.proved_drop_lower_bound, 1);
    assert_eq!(positive.coverage, CoverageStateV1::Partial);
    assert_eq!(
        positive.terminal_result,
        Some(ObservabilityTerminalResultV1::Partial)
    );
    let terminal = page
        .events
        .iter()
        .find(|event| event.dropped_count == 0)
        .expect("nonclean zero terminal");
    let ObservabilityPayloadV1::TelemetryDrop(terminal_drop) = &terminal.payload else {
        panic!("failed terminal used the wrong payload")
    };
    assert!(!terminal_drop.clean_shutdown_observed);
    assert_eq!(terminal_drop.proved_drop_lower_bound, 0);
    assert_eq!(terminal.coverage, CoverageStateV1::Unknown);
    assert_eq!(
        terminal.terminal_result,
        Some(ObservabilityTerminalResultV1::Unknown)
    );
    assert_eq!(terminal.dropped_count, 0);

    let latency = provider_latency_read_model(
        Some(&db),
        Some(scope),
        &ObservabilityHorizonV1 {
            since_micros: 0,
            until_micros: now_micros().0,
        },
        &ProviderUsageAggregateV1 {
            coverage: ProviderUsageCoverageV1::Complete,
            observations_seen: 0,
            totals: AggregatedProviderUsageCountersV1::unknown(),
            deltas: Vec::new(),
            issues: Vec::new(),
            upper_observation_sequence: None,
        },
    )
    .await;
    assert_eq!(latency.len(), 1);
    assert_eq!(
        latency[0].queue.p50.coverage.state,
        CoverageStateV1::Unknown
    );
}

#[tokio::test]
async fn failed_flush_shutdown_leaves_rollup_maintenance_to_the_next_producer() {
    let (_project, runtime) = runtime().await;
    let db = runtime.project_database_arc().expect("project database");
    let scope = "project.observability.shutdown";
    let blocker = db
        .begin_write_transaction()
        .await
        .expect("hold registered writer");
    let producer = BoundedObservabilityProducerV1::start_with_deadlines(
        db.clone(),
        identity(scope, "boot:failed-flush-maintenance"),
        1,
        BLOCKED_WRITER_DEADLINES,
    )
    .expect("producer");
    assert_eq!(
        producer
            .try_emit(envelope(scope))
            .expect("queued observation"),
        ObservabilityEmissionOutcomeV1::Enqueued
    );
    // A startup rollup pass may wait one deadline before the worker takes the
    // observation, whose write then waits another.
    tokio::time::sleep(producer.persistence_deadline() * 3).await;
    blocker.commit().await.expect("release registered writer");

    let error = producer
        .shutdown()
        .await
        .expect_err("lost observation keeps shutdown typed as failed");
    assert!(
        error
            .to_string()
            .contains("observability_persistence_deadline"),
        "unexpected shutdown error: {error}"
    );
    assert!(
        producer.shutdown_settled(),
        "the durable terminal settles the writer"
    );
    assert!(
        db.claim_observability_rollup_dirty_day(scope, "shutdown:rollup-check", 30)
            .await
            .expect("inspect terminal day")
            .is_some(),
        "a failed flush spends no shutdown budget on optional rollup maintenance",
    );
}

#[tokio::test]
async fn shutdown_preempts_rollup_maintenance_waiting_on_the_writer() {
    let (_project, runtime) = runtime().await;
    let db = runtime.project_database_arc().expect("project database");
    let scope = "project.observability.shutdown";
    let blocker = db
        .begin_write_transaction()
        .await
        .expect("hold registered writer");
    // The first idle rollup tick is due at start, so the worker begins its
    // frontier write on the held writer, where a deadline longer than the
    // test can never elapse.
    let producer = Arc::new(
        BoundedObservabilityProducerV1::start_with_deadlines(
            db.clone(),
            identity(scope, "boot:preempted-maintenance"),
            1,
            ObservabilityProducerDeadlinesV1 {
                persistence: Duration::from_secs(30),
                shutdown: Duration::from_secs(60),
            },
        )
        .expect("producer"),
    );
    // The writer lane exposes no waiter count, so give the native worker a
    // moment to reach the frontier write. A cancel that lands first only
    // makes this run vacuous; it cannot fail it.
    tokio::time::sleep(Duration::from_millis(50)).await;

    let cancel = tokio::spawn({
        let producer = Arc::clone(&producer);
        async move { producer.cancel().await }
    });
    // Cancellation writes nothing while the queue is empty, so the worker
    // joins at once, unless maintenance still holds it.
    let joined = tokio::time::timeout(HANG_GUARD, async {
        while !producer.shutdown_joined() {
            tokio::task::yield_now().await;
        }
    })
    .await;
    assert!(
        joined.is_ok(),
        "shutdown must not wait for optional maintenance on a held writer"
    );

    blocker.commit().await.expect("release registered writer");
    let summary = cancel
        .await
        .expect("cancel task")
        .expect("the writer fence settles the preempted write");
    assert!(summary.cancelled);
    assert!(producer.shutdown_settled());
}

#[tokio::test]
async fn carried_positive_drop_then_clean_terminal_remains_partial() {
    let (_project, runtime) = runtime().await;
    let db = runtime.project_database_arc().expect("project database");
    let scope = "project.observability.shutdown";
    let port = RegisteredObservabilityPortV1::new(&db);
    port.record(drop_receipt(scope, "boot:carried", 2, 1, false, 1))
        .await
        .expect("positive carried receipt");
    port.record(drop_receipt(scope, "boot:carried", 3, 0, true, 2))
        .await
        .expect("clean terminal");

    let latency = provider_latency_read_model(
        Some(&db),
        Some(scope),
        &ObservabilityHorizonV1 {
            since_micros: 0,
            until_micros: now_micros().0,
        },
        &ProviderUsageAggregateV1 {
            coverage: ProviderUsageCoverageV1::Complete,
            observations_seen: 0,
            totals: AggregatedProviderUsageCountersV1::unknown(),
            deltas: Vec::new(),
            issues: Vec::new(),
            upper_observation_sequence: None,
        },
    )
    .await;
    assert_eq!(latency.len(), 1);
    assert_eq!(
        latency[0].queue.p50.unavailable_reason.as_deref(),
        Some("incomplete_operation_resource_coverage")
    );
    assert_eq!(
        latency[0].queue.p50.coverage.state,
        CoverageStateV1::Partial
    );
}

#[tokio::test]
async fn unclean_zero_terminal_degrades_aggregate_without_fabricating_a_drop_cell() {
    let (_project, runtime) = runtime().await;
    let db = runtime.project_database_arc().expect("project database");
    let scope = "project.observability.shutdown";
    let port = RegisteredObservabilityPortV1::new(&db);
    let day_micros = 86_400_000_000_i64;
    for day in 0..100_i64 {
        let mut event = envelope(scope);
        event.event_id = format!("event:aggregate:{day}");
        event.idempotency_key = format!("idempotency:aggregate:{day}");
        event.trace_id = format!("trace:aggregate:{day}");
        event.event_time_micros = day.saturating_mul(day_micros).saturating_add(1);
        event.observation_time_micros = event.event_time_micros;
        event.producer_sequence = u64::try_from(day + 1).expect("positive sequence");
        port.record(event).await.expect("aggregate contribution");
    }
    port.record(drop_receipt(
        scope,
        "boot:aggregate-unclean",
        1,
        0,
        false,
        99_i64.saturating_mul(day_micros).saturating_add(2),
    ))
    .await
    .expect("unclean terminal");

    let packet = ObservabilityAggregateExportApplicationV1::new(
        RegisteredAggregateShareExporterV1::new(&db),
    )
    .export(AggregateShareExportRequestV1 {
        mode: AnalyticsModeV1::AggregateShare,
        authorized_scope_ref: scope.to_owned(),
        horizon: ObservabilityHorizonV1 {
            since_micros: 0,
            until_micros: 100_i64.saturating_mul(day_micros),
        },
        max_cells: 16,
    })
    .await
    .expect("aggregate export");

    assert_eq!(packet.cells.len(), 2);
    assert!(packet.cells.iter().all(|cell| {
        cell.metric != tracedecay_contracts::AggregateShareMetricV1::TelemetryDropsLowerBound
            && cell.coverage == CoverageStateV1::Unknown
            && cell.value.is_none()
    }));
}

#[tokio::test]
async fn shutdown_waits_for_durable_owner_admission_before_terminal() {
    let (_project, runtime) = runtime().await;
    let db = runtime.project_database_arc().expect("project database");
    let scope = "project.observability.shutdown";
    let blocker = db
        .begin_write_transaction()
        .await
        .expect("hold registered writer");
    let producer = Arc::new(
        BoundedObservabilityProducerV1::start(
            db.clone(),
            identity(scope, "boot:durable-owner-stop"),
            4,
        )
        .expect("producer"),
    );
    let owner_admission = {
        let producer = Arc::clone(&producer);
        tokio::spawn(async move { producer.emit_owner_fact(envelope(scope)).await })
    };
    tokio::time::sleep(Duration::from_millis(25)).await;
    assert!(
        !owner_admission.is_finished(),
        "registered writer must hold durable owner admission"
    );
    let shutdown = {
        let producer = Arc::clone(&producer);
        tokio::spawn(async move { producer.shutdown().await })
    };
    tokio::time::sleep(Duration::from_millis(25)).await;
    blocker.commit().await.expect("release registered writer");

    assert_eq!(
        owner_admission
            .await
            .expect("owner task")
            .expect("owner admission"),
        ObservabilityOwnerEmissionOutcomeV1::Enqueued
    );
    shutdown.await.expect("shutdown task").expect("shutdown");

    let page = RegisteredObservabilityPortV1::new(&db)
        .query(ObservabilityQueryV1 {
            authorized_scope_ref: scope.to_owned(),
            event_kinds: Vec::new(),
            horizon: ObservabilityHorizonV1 {
                since_micros: 0,
                until_micros: i64::MAX,
            },
            after_watermark: None,
            limit: 4,
        })
        .await
        .expect("owner and terminal query");
    assert_eq!(page.events.len(), 2);
    let owner = page
        .events
        .iter()
        .find(|event| matches!(event.payload, ObservabilityPayloadV1::RetrievalQuery(_)))
        .expect("owner delivery");
    let terminal = page
        .events
        .iter()
        .find(|event| matches!(event.payload, ObservabilityPayloadV1::TelemetryDrop(_)))
        .expect("terminal");
    assert_eq!(owner.producer_sequence, 1);
    assert_eq!(terminal.producer_sequence, 2);
}

#[tokio::test]
async fn clean_shutdown_with_pending_drop_remains_partial() {
    let (_project, runtime) = runtime().await;
    let db = runtime.project_database_arc().expect("project database");
    let scope = "project.observability.shutdown";
    let blocker = db
        .begin_write_transaction()
        .await
        .expect("hold registered writer");
    let producer =
        BoundedObservabilityProducerV1::start(db.clone(), identity(scope, "boot:pending-drop"), 1)
            .expect("producer");
    let mut dropped = 0_u64;
    for index in 0..256_u64 {
        let mut event = envelope(scope);
        event.event_id = format!("event:pending-drop:{index}");
        event.idempotency_key = format!("idempotency:pending-drop:{index}");
        event.trace_id = format!("trace:pending-drop:{index}");
        dropped = dropped.saturating_add(u64::from(
            producer.try_emit(event).expect("bounded observation")
                == ObservabilityEmissionOutcomeV1::DroppedAtCapacity,
        ));
    }
    assert!(dropped > 0);
    blocker.commit().await.expect("release registered writer");
    let summary = producer.shutdown().await.expect("clean shutdown");
    assert_eq!(summary.dropped, dropped);

    let page = RegisteredObservabilityPortV1::new(&db)
        .query(ObservabilityQueryV1 {
            authorized_scope_ref: scope.to_owned(),
            event_kinds: vec!["telemetry.drop.observed.v1".to_owned()],
            horizon: ObservabilityHorizonV1 {
                since_micros: 0,
                until_micros: i64::MAX,
            },
            after_watermark: None,
            limit: 16,
        })
        .await
        .expect("drop terminal query");
    // The native worker can free the slot between offers, so a later offer
    // may carry earlier drops in its own range. The worker parks on the held
    // writer before the loop ends, so the tail drops reach the terminal.
    let ranges: Vec<_> = page
        .events
        .iter()
        .map(|event| {
            let ObservabilityPayloadV1::TelemetryDrop(drop) = &event.payload else {
                unreachable!()
            };
            (event, drop)
        })
        .collect();
    assert_eq!(
        ranges
            .iter()
            .map(|(_, drop)| drop.proved_drop_lower_bound)
            .sum::<u64>(),
        dropped
    );
    let [(terminal, drop)] = ranges
        .iter()
        .filter(|(_, drop)| drop.clean_shutdown_observed)
        .collect::<Vec<_>>()[..]
    else {
        panic!("exactly one clean terminal drop carrier is required");
    };
    assert!(drop.proved_drop_lower_bound > 0);
    assert_eq!(terminal.dropped_count, drop.proved_drop_lower_bound);
    assert_eq!(terminal.coverage, CoverageStateV1::Partial);
    assert_eq!(
        terminal.terminal_result,
        Some(ObservabilityTerminalResultV1::Partial)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shutdown_terminal_linearizes_after_concurrent_admission() {
    let (_project, runtime) = runtime().await;
    let db = runtime.project_database_arc().expect("project database");
    let scope = "project.observability.shutdown";
    let producer = Arc::new(
        BoundedObservabilityProducerV1::start(
            db.clone(),
            identity(scope, "boot:concurrent-stop"),
            4,
        )
        .expect("producer"),
    );
    let mut admitted_before = envelope(scope);
    admitted_before.event_id = "event:concurrent:before".to_owned();
    admitted_before.idempotency_key = "idempotency:concurrent:before".to_owned();
    admitted_before.trace_id = "trace:concurrent:before".to_owned();
    assert_eq!(
        producer
            .try_emit(admitted_before)
            .expect("pre-shutdown admission"),
        ObservabilityEmissionOutcomeV1::Enqueued
    );

    // Release one admission at the shutdown boundary. Either side may win,
    // but a successful admission must be included before the terminal.
    let boundary = Arc::new(Barrier::new(4));
    let crossing = {
        let producer = Arc::clone(&producer);
        let boundary = Arc::clone(&boundary);
        std::thread::spawn(move || {
            let mut event = envelope(scope);
            event.event_id = "event:concurrent:crossing".to_owned();
            event.idempotency_key = "idempotency:concurrent:crossing".to_owned();
            event.trace_id = "trace:concurrent:crossing".to_owned();
            boundary.wait();
            producer.try_emit(event)
        })
    };
    let after_stopping = {
        let producer = Arc::clone(&producer);
        let boundary = Arc::clone(&boundary);
        std::thread::spawn(move || {
            let mut probe = envelope("project.observability.shutdown.probe");
            probe.event_id = "event:concurrent:probe".to_owned();
            probe.idempotency_key = "idempotency:concurrent:probe".to_owned();
            probe.trace_id = "trace:concurrent:probe".to_owned();
            boundary.wait();
            loop {
                match producer.try_emit(probe.clone()) {
                    Err("observability_producer_binding") => std::thread::yield_now(),
                    Err("observability_producer_closed") => break,
                    other => panic!("unexpected lifecycle probe outcome: {other:?}"),
                }
            }

            let mut event = envelope(scope);
            event.event_id = "event:concurrent:late".to_owned();
            event.idempotency_key = "idempotency:concurrent:late".to_owned();
            event.trace_id = "trace:concurrent:late".to_owned();
            producer.try_emit(event)
        })
    };
    let shutdown = {
        let producer = Arc::clone(&producer);
        let boundary = Arc::clone(&boundary);
        tokio::spawn(async move {
            tokio::task::spawn_blocking(move || boundary.wait())
                .await
                .expect("shutdown boundary waiter");
            producer.shutdown().await
        })
    };
    boundary.wait();

    // Join native contenders off the async workers. The binding-only probe in
    // `after_stopping` observes the lifecycle transition without touching the
    // database, then immediately attempts the required post-boundary emit.
    let (crossing, after_stopping) = tokio::task::spawn_blocking(move || {
        (
            crossing.join().expect("crossing emitter thread"),
            after_stopping.join().expect("late emitter thread"),
        )
    })
    .await
    .expect("admission contenders");
    assert_eq!(after_stopping, Err("observability_producer_closed"));
    let crossing_admitted = match crossing {
        Ok(ObservabilityEmissionOutcomeV1::Enqueued) => 1_u64,
        Err("observability_producer_closed") => 0_u64,
        other => panic!("unexpected crossing admission outcome: {other:?}"),
    };
    let summary = shutdown
        .await
        .expect("shutdown task")
        .expect("concurrent shutdown");
    let admitted = 1_u64.saturating_add(crossing_admitted);
    assert_eq!(summary.persisted, admitted.saturating_add(1));
    assert_eq!(summary.dropped, 0);

    let page = RegisteredObservabilityPortV1::new(&db)
        .query(ObservabilityQueryV1 {
            authorized_scope_ref: scope.to_owned(),
            event_kinds: vec!["telemetry.drop.observed.v1".to_owned()],
            horizon: ObservabilityHorizonV1 {
                since_micros: 0,
                until_micros: i64::MAX,
            },
            after_watermark: None,
            limit: 2,
        })
        .await
        .expect("terminal query");
    assert_eq!(page.events.len(), 1);
    let terminal = &page.events[0];
    let ObservabilityPayloadV1::TelemetryDrop(drop) = &terminal.payload else {
        unreachable!()
    };
    assert!(drop.clean_shutdown_observed);
    assert_eq!(drop.proved_drop_lower_bound, 0);
    assert_eq!(terminal.producer_sequence, admitted.saturating_add(1));
}

fn owner_envelope(scope: &str, id: u64) -> ObservabilityEnvelopeV1 {
    let mut event = envelope(scope);
    event.event_id = format!("event:owner:{id}");
    event.idempotency_key = format!("idempotency:owner:{id}");
    event.trace_id = format!("trace:owner:{id}");
    let observed_at = i64::try_from(id).expect("owner id") + 1;
    event.event_time_micros = observed_at;
    event.observation_time_micros = observed_at;
    event
}

#[tokio::test]
async fn shutdown_drains_every_offered_owner_fact() {
    let _trace = tracedecay_runtime_core::logging::FormattedTracingCapture::start_with_stderr();
    tracing::trace!(
        runtime_workers = ?tokio::runtime::Handle::try_current()
            .ok()
            .map(|runtime| runtime.metrics().num_workers()),
        available_parallelism = ?std::thread::available_parallelism()
            .ok()
            .map(std::num::NonZeroUsize::get),
        "observability shutdown fixture runtime capacity"
    );
    const OWNERS: u64 = 512;
    let (_project, runtime) = runtime().await;
    let db = runtime.project_database_arc().expect("project database");
    let scope = "project.observability.shutdown";
    let boot = "boot:owner-drain";
    let producer = BoundedObservabilityProducerV1::start(db.clone(), identity(scope, boot), 1_024)
        .expect("producer");
    for id in 0..OWNERS {
        assert_eq!(
            producer
                .try_emit_owner_fact(owner_envelope(scope, id))
                .expect("offer owner fact"),
            ObservabilityEmissionOutcomeV1::Enqueued
        );
    }

    let summary = producer.shutdown().await.expect("owner drain shutdown");
    assert!(!summary.cancelled);
    assert_eq!(summary.dropped, 0);

    let page = RegisteredObservabilityPortV1::new(&db)
        .query(ObservabilityQueryV1 {
            authorized_scope_ref: scope.to_owned(),
            event_kinds: vec!["retrieval.query.completed.v1".to_owned()],
            horizon: ObservabilityHorizonV1 {
                since_micros: 0,
                until_micros: i64::MAX,
            },
            after_watermark: None,
            limit: 1_000,
        })
        .await
        .expect("owner drain query");
    let mut delivered = BTreeSet::new();
    for event in &page.events {
        assert_eq!(event.process_boot_id, boot);
        assert!(
            delivered.insert(event.idempotency_key.clone()),
            "owner fact delivered more than once: {}",
            event.idempotency_key
        );
    }
    for id in 0..OWNERS {
        let key = format!("idempotency:owner:{id}");
        assert!(
            delivered.contains(&key),
            "shutdown dropped owner fact {key}"
        );
    }

    let replay_boot = "boot:owner-drain-replay";
    let replay =
        BoundedObservabilityProducerV1::start(db.clone(), identity(scope, replay_boot), 1_024)
            .expect("replay producer");
    for id in 0..OWNERS {
        assert_eq!(
            replay
                .try_emit_owner_fact(owner_envelope(scope, id))
                .expect("offer owner replay"),
            ObservabilityEmissionOutcomeV1::Enqueued
        );
    }
    let fresh_id = OWNERS;
    assert_eq!(
        replay
            .try_emit_owner_fact(owner_envelope(scope, fresh_id))
            .expect("offer fact after replay"),
        ObservabilityEmissionOutcomeV1::Enqueued
    );
    replay.shutdown().await.expect("replay shutdown");

    let replayed = RegisteredObservabilityPortV1::new(&db)
        .query(ObservabilityQueryV1 {
            authorized_scope_ref: scope.to_owned(),
            event_kinds: vec!["retrieval.query.completed.v1".to_owned()],
            horizon: ObservabilityHorizonV1 {
                since_micros: 0,
                until_micros: i64::MAX,
            },
            after_watermark: None,
            limit: 1_000,
        })
        .await
        .expect("replay query");
    let original = replayed
        .events
        .iter()
        .find(|event| event.idempotency_key == "idempotency:owner:0")
        .expect("original owner fact");
    assert_eq!(original.process_boot_id, boot);
    let fresh = replayed
        .events
        .iter()
        .find(|event| event.idempotency_key == format!("idempotency:owner:{fresh_id}"))
        .expect("fact offered after replay");
    assert_eq!(fresh.process_boot_id, replay_boot);
    assert_eq!(
        fresh.producer_sequence, 1,
        "replaying settled owner facts must not allocate producer sequences"
    );
}

#[tokio::test]
async fn conflicting_owner_settlement_preserves_siblings_without_a_recovery_claim() {
    let (_project, runtime) = runtime().await;
    let db = runtime.project_database_arc().expect("project database");
    let scope = "project.observability.shutdown";
    let owner = owner_envelope(scope, 7);
    db.append_observability_event(&tracedecay_global_db::AnalyticsEventInsert {
        provider: "tracedecay-observability".to_owned(),
        project_id: scope.to_owned(),
        session_id: None,
        timestamp: owner.event_time_micros.div_euclid(1_000_000),
        event_kind: owner.event_kind.clone(),
        hook_name: None,
        tool_name: None,
        tool_category: None,
        skill_name: None,
        hint_category: None,
        hint_id: Some(owner.idempotency_key.clone()),
        outcome: Some("succeeded".to_owned()),
        metadata_json: Some("{\"canonical\":false}".to_owned()),
    })
    .await
    .expect("conflicting analytics fact");

    let producer = BoundedObservabilityProducerV1::start(
        db.clone(),
        identity(scope, "boot:owner-conflict"),
        4,
    )
    .expect("producer");
    // The current-thread runtime keeps these offers in one worker batch.
    for offered in [
        owner_envelope(scope, 6),
        owner.clone(),
        owner_envelope(scope, 8),
    ] {
        assert_eq!(
            producer
                .try_emit_owner_fact(offered)
                .expect("offer owner fact"),
            ObservabilityEmissionOutcomeV1::Enqueued
        );
    }
    let failed = producer
        .shutdown()
        .await
        .expect_err("a conflicting owner fact stays a typed failure");
    assert!(
        failed.to_string().contains("idempotency conflict"),
        "unexpected shutdown error: {failed}"
    );

    for id in [6, 8] {
        let sibling = owner_envelope(scope, id);
        let stored = db
            .read_observability_event(scope, &sibling.idempotency_key)
            .await
            .expect("sibling lookup")
            .expect("an independent valid owner fact must survive a rejected sibling");
        let delivery: ObservabilityEnvelopeV1 =
            serde_json::from_str(stored.metadata_json.as_deref().expect("sibling delivery"))
                .expect("decode sibling");
        assert_eq!(delivery.idempotency_key, sibling.idempotency_key);
    }

    let restarted = BoundedObservabilityProducerV1::start(
        db.clone(),
        identity(scope, "boot:owner-conflict-restart"),
        4,
    )
    .expect("restarted producer");
    restarted
        .shutdown()
        .await
        .expect("a rejected owner settlement must not leave a claim that recovery tries to settle");

    let stored = db
        .read_observability_event(scope, &owner.idempotency_key)
        .await
        .expect("read stored owner fact")
        .expect("the conflicting fact remains stored");
    assert_eq!(
        stored.metadata_json.as_deref(),
        Some("{\"canonical\":false}"),
        "recovery must not replace the stored fact with a producer delivery"
    );
}
