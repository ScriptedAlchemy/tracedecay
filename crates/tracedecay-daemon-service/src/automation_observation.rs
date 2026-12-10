use std::path::Path;

use tracedecay_application::observability::{
    BoundedObservabilityProducerV1, ExecutionOwnerFactInputV1, ObservabilityEmissionOutcomeV1,
    execution_owner_fact_envelope,
};
use tracedecay_automation_runtime::automation::observation::automation_funnel_observation_from_record;
use tracedecay_automation_runtime::automation::run_ledger::AutomationRunLedgerRecord;
use tracedecay_domain::{
    AutomationTerminalV1, CoverageStateV1, ObservabilityPayloadV1, ObservabilityTerminalResultV1,
};

use crate::DaemonInvocationService;
use tracedecay_runtime_core::logging::log_daemon_event;

pub async fn project_run_observation_producer(
    service: &DaemonInvocationService,
    project_path: &Path,
) -> Option<std::sync::Arc<BoundedObservabilityProducerV1>> {
    service.observability_producer(Some(project_path)).await
}

pub fn record_project_run(
    producer: &BoundedObservabilityProducerV1,
    project_path: &Path,
    record: &AutomationRunLedgerRecord,
    surface: &'static str,
) {
    record_run_with_producer(Some(producer), project_path, record, surface);
}

#[tracing::instrument(
    name = "daemon.automation.observation.record",
    level = "trace",
    skip_all
)]
pub fn record_run_with_producer(
    producer: Option<&BoundedObservabilityProducerV1>,
    project_path: &Path,
    record: &AutomationRunLedgerRecord,
    surface: &'static str,
) {
    let Some(producer) = producer else {
        log_daemon_event(
            "automation_observation",
            &[
                ("project", project_path.display().to_string()),
                ("run_id", record.run_id.clone()),
                ("surface", surface.to_owned()),
                ("outcome", "unavailable".to_owned()),
                ("reason", "producer_unmounted".to_owned()),
            ],
        );
        return;
    };
    let (observation, observed_at) = match automation_funnel_observation_from_record(record) {
        Ok(observation) => observation,
        Err(reason) => {
            log_daemon_event(
                "automation_observation",
                &[
                    ("project", project_path.display().to_string()),
                    ("run_id", record.run_id.clone()),
                    ("surface", surface.to_owned()),
                    ("outcome", "unavailable".to_owned()),
                    ("reason", reason.to_owned()),
                ],
            );
            return;
        }
    };
    let owner_ref = format!(
        "automation-run:{}:{}:{}:{}",
        observation.run_ref,
        automation_terminal_name(observation.terminal),
        observed_at.0,
        coverage_name(observation.ledger_coverage)
    );
    let terminal_result = observation
        .terminal
        .is_terminal()
        .then_some(automation_terminal_result(observation.terminal));
    let envelope = match execution_owner_fact_envelope(
        producer.identity(),
        producer.identity().authorized_scope_ref.as_str(),
        ExecutionOwnerFactInputV1 {
            owner_transition_ref: &owner_ref,
            operation: "automation_run_lifecycle",
            event_time: observed_at,
            valid_from: None,
            valid_until: Some(observed_at),
            terminal_result,
            coverage: observation.ledger_coverage,
            payload: ObservabilityPayloadV1::AutomationFunnel(observation),
        },
    ) {
        Ok(envelope) => envelope,
        Err(reason) => {
            log_daemon_event(
                "automation_observation",
                &[
                    ("project", project_path.display().to_string()),
                    ("run_id", record.run_id.clone()),
                    ("surface", surface.to_owned()),
                    ("outcome", "unavailable".to_owned()),
                    ("reason", reason.to_owned()),
                ],
            );
            return;
        }
    };
    let outcome = match producer.try_emit_owner_fact(envelope) {
        Ok(ObservabilityEmissionOutcomeV1::Enqueued) => return,
        Ok(ObservabilityEmissionOutcomeV1::DroppedAtCapacity) => "dropped_at_capacity",
        Err(_) => "unavailable",
    };
    log_daemon_event(
        "automation_observation",
        &[
            ("project", project_path.display().to_string()),
            ("run_id", record.run_id.clone()),
            ("surface", surface.to_owned()),
            ("outcome", outcome.to_owned()),
        ],
    );
}

fn automation_terminal_name(terminal: AutomationTerminalV1) -> &'static str {
    match terminal {
        AutomationTerminalV1::Succeeded => "succeeded",
        AutomationTerminalV1::Failed => "failed",
        AutomationTerminalV1::Skipped => "skipped",
        AutomationTerminalV1::Running => "running",
        AutomationTerminalV1::Queued => "queued",
    }
}

fn automation_terminal_result(terminal: AutomationTerminalV1) -> ObservabilityTerminalResultV1 {
    match terminal {
        AutomationTerminalV1::Succeeded => ObservabilityTerminalResultV1::Succeeded,
        AutomationTerminalV1::Failed => ObservabilityTerminalResultV1::Failed,
        AutomationTerminalV1::Skipped => ObservabilityTerminalResultV1::Abstained,
        AutomationTerminalV1::Running | AutomationTerminalV1::Queued => {
            ObservabilityTerminalResultV1::Unknown
        }
    }
}

fn coverage_name(coverage: CoverageStateV1) -> &'static str {
    match coverage {
        CoverageStateV1::Known => "known",
        CoverageStateV1::Partial => "partial",
        CoverageStateV1::Stale => "stale",
        CoverageStateV1::Unknown => "unknown",
        CoverageStateV1::Sampled => "sampled",
        CoverageStateV1::Capped => "capped",
    }
}

/// A run-ledger observer that records each automation run for `surface`
/// against the project's observability producer.
pub fn automation_run_observer(
    producer: std::sync::Arc<BoundedObservabilityProducerV1>,
    project_root: std::path::PathBuf,
    surface: &'static str,
) -> Box<dyn FnOnce(&AutomationRunLedgerRecord) + Send + 'static> {
    Box::new(move |ledger_record| {
        record_project_run(producer.as_ref(), &project_root, ledger_record, surface);
    })
}
