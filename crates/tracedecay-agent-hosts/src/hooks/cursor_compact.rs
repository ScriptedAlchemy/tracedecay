//! Cursor `preCompact` machinery.
//!
//! Cursor's compaction event exposes pressure metadata but not Cursor's own
//! generated summary text. The hook delegates pressure admission to the daemon,
//! which reports native summary content as unavailable without ingesting the
//! transcript. It never substitutes `cursor-agent` output.

use std::time::Duration;

use serde_json::Value;
use tracedecay_contracts::retrieval::HookRuntimeSurfaceRequestV1;
use tracedecay_domain::{HostIntegrationIdV1, NativeHostIdentityV1};
use tracedecay_lcm::LcmRelationProjectionStatus;
use tracedecay_sessions::admission::{HostAdmissionStatus, HostAdmissionTelemetryDisposition};

use crate::ports::hook_runtime::HookRuntimeV1;

use super::{read_hook_event, record_hook_invoked_parsed};

/// A hook only waits for the daemon's typed pressure acknowledgement; the
/// daemon owns any eventual transcript capture and compaction work. The budget
/// covers one handshake plus one hook-runtime round trip, matching the
/// hot-ingest acknowledgement scale used by the sibling Cursor hooks.
const CURSOR_PRE_COMPACT_BUDGET: Duration = Duration::from_millis(1_500);

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct CursorPreCompactOutcome {
    pub status: String,
    pub reason: String,
    pub summary_nodes_created: usize,
    pub summary_node_ids: Vec<String>,
    #[serde(default)]
    pub relation_projection_status: LcmRelationProjectionStatus,
}

impl CursorPreCompactOutcome {
    fn skipped(reason: impl Into<String>) -> Self {
        Self {
            status: "skipped".to_string(),
            reason: reason.into(),
            summary_nodes_created: 0,
            summary_node_ids: Vec::new(),
            relation_projection_status: LcmRelationProjectionStatus::NotApplicable,
        }
    }

    fn error(reason: impl Into<String>) -> Self {
        Self {
            status: "error".to_string(),
            reason: reason.into(),
            summary_nodes_created: 0,
            summary_node_ids: Vec::new(),
            relation_projection_status: LcmRelationProjectionStatus::NotApplicable,
        }
    }
}

pub async fn cursor_pre_compact_via_daemon(
    runtime: &HookRuntimeV1,
    event_json: &str,
) -> CursorPreCompactOutcome {
    cursor_pre_compact_via_daemon_with_telemetry(runtime, event_json, None).await
}

/// Shipped CLI entry point for Cursor `preCompact`.
///
/// The host owns the process boundary and expects the fail-open `{}` acknowledgement.
/// Pressure dispatch remains bounded and telemetry-bearing; a missing root or daemon
/// failure must not turn the host hook into a user-visible failure.
#[tracing::instrument(name = "hosts.hooks.cursor.pre_compact", level = "trace", skip_all)]
pub async fn hook_cursor_pre_compact(runtime: &HookRuntimeV1) -> i32 {
    let event = read_hook_event!(runtime, NativeHostIdentityV1::CursorDesktop, "preCompact");
    let parsed = serde_json::from_str::<Value>(&event).unwrap_or(Value::Null);
    let root = super::cursor::cursor_project_root_from_parsed_event(&runtime.profile, &parsed);
    let telemetry = record_hook_invoked_parsed(
        runtime,
        root.as_deref(),
        HostIntegrationIdV1::Cursor,
        "preCompact",
        &event,
        &parsed,
    );
    let outcome =
        cursor_pre_compact_via_daemon_with_telemetry(runtime, &event, Some(&telemetry)).await;
    note_outcome_telemetry(&telemetry, &outcome);
    if !super::write_hook_output(
        &runtime.profile,
        root.as_deref(),
        NativeHostIdentityV1::CursorDesktop,
        &event,
        &serde_json::json!({}).to_string(),
    )
    .await
    {
        return 1;
    }
    0
}

fn note_outcome_telemetry(
    telemetry: &super::analytics::HookTimingSpan,
    outcome: &CursorPreCompactOutcome,
) {
    let disposition = match (outcome.status.as_str(), outcome.reason.as_str()) {
        ("ok", reason) => HostAdmissionTelemetryDisposition::from_parts(
            HostAdmissionStatus::Supported,
            Some(false),
            Some(reason.to_owned()),
        ),
        ("skipped", reason) => HostAdmissionTelemetryDisposition::from_parts(
            HostAdmissionStatus::NotApplicable,
            Some(false),
            Some(reason.to_owned()),
        ),
        ("unavailable", reason) => HostAdmissionTelemetryDisposition::from_parts(
            HostAdmissionStatus::Unavailable,
            Some(true),
            Some(reason.to_owned()),
        ),
        ("error", "timed out") => HostAdmissionTelemetryDisposition::timeout("hook_timeout"),
        _ => return,
    };
    telemetry.note_disposition(disposition);
}

#[tracing::instrument(
    name = "agent_hosts.hooks.cursor.compact_via_daemon",
    level = "trace",
    skip_all
)]
pub(super) async fn cursor_pre_compact_via_daemon_with_telemetry(
    runtime: &HookRuntimeV1,
    event_json: &str,
    telemetry: Option<&super::analytics::HookTimingSpan>,
) -> CursorPreCompactOutcome {
    if let Some(telemetry) = telemetry {
        telemetry.note_timeout_budget(CURSOR_PRE_COMPACT_BUDGET);
    }
    if let Ok(outcome) = tokio::time::timeout(
        CURSOR_PRE_COMPACT_BUDGET,
        cursor_pre_compact_via_daemon_inner(runtime, event_json, telemetry),
    )
    .await
    {
        if let Some(telemetry) = telemetry {
            telemetry.note_timed_out(false);
        }
        outcome
    } else {
        if let Some(telemetry) = telemetry {
            telemetry.note_timed_out(true);
        }
        CursorPreCompactOutcome::error("timed out")
    }
}

async fn cursor_pre_compact_via_daemon_inner(
    runtime: &HookRuntimeV1,
    event_json: &str,
    telemetry: Option<&super::analytics::HookTimingSpan>,
) -> CursorPreCompactOutcome {
    let root = serde_json::from_str::<serde_json::Value>(event_json)
        .ok()
        .as_ref()
        .and_then(|parsed| {
            super::cursor::cursor_project_root_from_parsed_event(&runtime.profile, parsed)
        });
    let Some(root) = root else {
        return CursorPreCompactOutcome::skipped("no project root");
    };
    let result = match super::daemon_hook_action(
        runtime,
        Some(&root),
        HookRuntimeSurfaceRequestV1::CursorCompact {
            event_json: event_json.to_owned(),
        },
        telemetry,
    )
    .await
    {
        Ok(result) => result,
        Err(error) => {
            return CursorPreCompactOutcome::error(format!(
                "daemon compaction call failed: {error}"
            ));
        }
    };
    serde_json::from_value(result).unwrap_or_else(|error| {
        CursorPreCompactOutcome::error(format!("invalid daemon compaction response: {error}"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracedecay_runtime_core::config::ProfileRoot;

    #[tokio::test]
    async fn native_compaction_routes_once_to_daemon_within_hook_budget() {
        let project = tempfile::tempdir().unwrap();
        let project_root = project.path().canonicalize().unwrap();
        tracedecay_runtime_core::storage::pin_fixture_repository_identity(
            &project_root,
            "proj_cursor_compaction",
        )
        .unwrap();
        let daemon = crate::hooks::TestDaemonHookActionGuard::install([serde_json::json!({
            "status": "scheduled",
            "reason": "accepted",
            "summary_nodes_created": 0,
            "summary_node_ids": [],
        })]);
        let event_json = serde_json::json!({
            "hook_event_name": "preCompact",
            "conversation_id": "cursor-compact-session",
            "generation_id": "cursor-compact-generation",
            "workspace_roots": [project_root],
        })
        .to_string();

        let started = std::time::Instant::now();
        let profile_home = tempfile::tempdir().unwrap();
        let runtime = crate::ports::hook_runtime::crate_test_runtime(ProfileRoot::under_home(
            profile_home.path(),
        ));
        let outcome = cursor_pre_compact_via_daemon(&runtime, &event_json).await;

        assert!(
            started.elapsed() < Duration::from_millis(100),
            "native compaction exceeded the hook budget"
        );
        assert_eq!(outcome.status, "scheduled");
        assert_eq!(
            daemon.calls(),
            [(
                Some(project_root),
                serde_json::json!({
                    "action": "cursor_compact",
                    "event_json": event_json,
                    "format": "json",
                }),
            )]
        );
    }
}
