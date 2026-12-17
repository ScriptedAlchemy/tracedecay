use super::*;
use std::time::Duration;
use tracedecay_contracts::retrieval::HookRuntimeSurfaceRequestV1;
use tracedecay_runtime_core::config::ProfileRoot;

fn enroll_project(project_root: &Path, profile_root: &Path, project_id: &str) -> PathBuf {
    tracedecay_runtime_core::storage::pin_fixture_repository_identity(project_root, project_id)
        .unwrap();
    let layout =
        tracedecay_runtime_core::storage::resolve_layout(project_root, profile_root).unwrap();
    std::fs::create_dir_all(&layout.data_root).unwrap();
    layout.data_root
}

fn read_analytics_rows(path: &Path) -> Vec<Value> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

fn record_stop(profile: &ProfileRoot, event: &str, parsed: &Value) {
    drop(record_hook_invoked_parsed(
        &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
        None,
        HostIntegrationIdV1::Claude,
        "Stop",
        event,
        parsed,
    ));
}

#[test]
fn hook_analytics_do_not_recreate_stores_during_profile_maintenance() {
    let home = tempfile::tempdir().unwrap();
    let checkout = tempfile::tempdir().unwrap();
    let profile = ProfileRoot::under_home(home.path());
    let store = enroll_project(checkout.path(), profile.data_dir(), "proj_hook_maintenance");
    let lease = tracedecay_runtime_core::lifecycle_lease::acquire_exclusive_for_profile(
        profile.data_dir(),
        "wipe",
    )
    .unwrap();
    std::fs::remove_dir_all(&store).unwrap();

    for root in [None, Some(checkout.path())] {
        record_hook_analytics(
            profile.data_dir(),
            root,
            "hook_invoked",
            serde_json::json!({}),
        );
    }
    assert!(!store.exists());
    assert!(!profile.data_dir().join(HOOK_ANALYTICS_FILENAME).exists());

    drop(lease);
    // Even after maintenance, the shared marker must not recreate the shard.
    record_hook_analytics(
        profile.data_dir(),
        Some(checkout.path()),
        "hook_invoked",
        serde_json::json!({}),
    );
    assert!(!store.exists());
    assert_eq!(
        read_analytics_rows(&profile.data_dir().join(HOOK_ANALYTICS_FILENAME)).len(),
        1
    );
}

#[test]
fn unbound_hook_analytics_do_not_create_a_missing_profile() {
    let home = tempfile::tempdir().unwrap();
    let profile_root = home.path().join(".tracedecay");
    let event = r#"{"hook_event_name":"Stop","session_id":"s1"}"#;
    let parsed = serde_json::from_str(event).unwrap();
    record_stop(&ProfileRoot::new(&profile_root), event, &parsed);
    assert!(
        !profile_root.exists(),
        "unbound hook analytics created a missing profile"
    );

    let present = tempfile::tempdir().unwrap();
    let present_root = present.path().join(".tracedecay");
    std::fs::create_dir(&present_root).unwrap();
    record_stop(&ProfileRoot::new(&present_root), event, &parsed);
    let rows = read_analytics_rows(&present_root.join("hook_analytics.jsonl"));
    assert_eq!(
        rows.len(),
        2,
        "an existing profile records invoke and completion"
    );
    let invoked = rows
        .iter()
        .find(|row| row["event"] == "hook_invoked")
        .expect("hook_invoked row");
    let mut invoked_fields = invoked
        .as_object()
        .cloned()
        .expect("hook_invoked row is an object");
    let recorded_at = invoked_fields
        .remove("ts_unix_ms")
        .and_then(|value| value.as_u64())
        .expect("hook_invoked carries a unix millisecond timestamp");
    assert!(recorded_at >= 1_700_000_000_000);
    assert_eq!(
        Value::Object(invoked_fields),
        serde_json::json!({
            "event": "hook_invoked",
            "schema_version": 1,
            "coverage": "host_measured",
            "agent": "claude",
            "hook_name": "Stop",
            "session_id": "s1",
            "prompt_category": null,
            "payload_bytes": event.len() as u64,
        })
    );
    let completed = rows
        .iter()
        .find(|row| row["event"] == "hook_completed")
        .expect("hook_completed row");
    assert!(
        completed["ts_unix_ms"]
            .as_u64()
            .expect("completed timestamp")
            >= recorded_at
    );
    assert_eq!(completed["agent"], "claude");
    assert_eq!(completed["hook_name"], "Stop");
    assert_eq!(completed["session_id"], "s1");
    assert_eq!(completed["payload_bytes"], event.len() as u64);
    assert_eq!(completed["disposition"]["status"], "unknown");
    assert_eq!(completed["disposition"]["retryable"], false);
    assert_eq!(
        completed["disposition"]["reason_code"],
        "disposition_absent"
    );
    assert_eq!(completed["disposition"]["class"], "unknown");
}

#[test]
fn disposition_classifier_distinguishes_outcomes() {
    assert_eq!(
        HookDispositionTelemetry::timeout("hook_timeout").class,
        HookDispositionClass::Timeout
    );
    assert_eq!(
        HookDispositionTelemetry::daemon_unavailable().class,
        HookDispositionClass::Transport
    );
    assert_eq!(
        HookDispositionTelemetry::from_parts(
            HostAdmissionStatus::Backpressured,
            Some(false),
            Some("hook_cancelled".to_owned()),
        )
        .class,
        HookDispositionClass::Cancellation
    );
    assert_eq!(
        HookDispositionTelemetry::unknown("unknown_provider").class,
        HookDispositionClass::Unknown
    );
    let typed_success = HookDispositionTelemetry::from_daemon_wire(&serde_json::json!({
        "status": "supported",
        "retryable": false
    }))
    .expect("typed success");
    assert_eq!(typed_success.status, HostAdmissionStatus::Supported);
    let untrusted = HookDispositionTelemetry::from_daemon_wire(&serde_json::json!({
        "status": "degraded",
        "retryable": false,
        "reason_code": "private reasoning content"
    }))
    .unwrap();
    assert_eq!(untrusted.reason_code.as_deref(), Some("unclassified"));
}

#[test]
fn native_dispatch_dispositions_remain_distinct_in_telemetry() {
    let accepted = disposition_from_native_dispatch(HookTransportDispositionV1::Accepted);
    let spooled = disposition_from_native_dispatch(HookTransportDispositionV1::AcceptedForReplay);
    let catchup = disposition_from_native_dispatch(HookTransportDispositionV1::CatchupRequired);

    assert_eq!(accepted.status, HostAdmissionStatus::Supported);
    assert_eq!(accepted.reason_code.as_deref(), Some("hook_v2_accepted"));
    assert_eq!(spooled.status, HostAdmissionStatus::AcceptedForReplay);
    assert_eq!(spooled.reason_code.as_deref(), Some("hook_v2_spooled"));
    assert_eq!(catchup.status, HostAdmissionStatus::Degraded);
    assert_eq!(spooled.retryable, Some(true), "the spool replays it");
    assert_eq!(
        catchup.retryable,
        Some(false),
        "nothing replays a dropped event"
    );
    assert_eq!(
        catchup.reason_code.as_deref(),
        Some("hook_v2_catchup_required")
    );
}

/// A hook subprocess never has a published snapshot, nothing in the hook
/// path opens a store or contacts the daemon before the span is built, so
/// treating absence as "timings off" suppressed `hook_completed` for every
/// real hook while `hook_invoked` kept being written. Absence must behave
/// like the invocation half; only an authority that says off turns it off.
#[test]
fn timing_span_defaults_to_recording_without_a_registered_authority() {
    let project = tempfile::tempdir().unwrap();
    let project_root = project.path().canonicalize().unwrap();
    let profile_home = tempfile::tempdir().unwrap();
    let profile = ProfileRoot::under_home(profile_home.path());
    let span = HookTimingSpan::new(
        &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
        Some(&project_root),
        HostIntegrationIdV1::Claude,
        "missingConfiguration",
        None,
        None,
    );
    assert!(
        span.enabled,
        "no published snapshot must not silence the completion half of the span"
    );
}

#[test]
fn payload_bytes_are_length_only_and_omit_forbidden_content() {
    let secret_prompt = "benchmark-secret-prompt-text";
    let secret_tool = "benchmark-secret-tool-payload";
    let secret_cred = "benchmark-secret-credential";
    let secret_path = "/home/private/secret-project";
    let secret_reason = "benchmark-secret-reasoning";
    let secret_command = "benchmark-secret-command";
    let event = format!(
        r#"{{"hook_event_name":"Stop","session_id":"s1","cwd":"{secret_path}","command":"{secret_command}","prompt_text":"{secret_prompt}","tool_payload":"{secret_tool}","credentials":"{secret_cred}","private_path":"{secret_path}","reasoning_text":"{secret_reason}"}}"#
    );
    let measured = measure_host_event_payload_bytes(&event).unwrap();
    assert_eq!(measured, event.len() as u64);

    let project = tempfile::Builder::new()
        .prefix("benchmark-secret-project-path-")
        .tempdir()
        .unwrap();
    let profile_dir = tempfile::tempdir().unwrap();
    let project_root = project.path().canonicalize().unwrap();
    let profile_root = profile_dir.path().canonicalize().unwrap();
    let profile = ProfileRoot::new(&profile_root);
    let data_root = enroll_project(&project_root, &profile_root, "proj_hook_privacy");

    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Claude,
            "Stop",
            &event,
        );
        span.note_timeout_budget(Duration::from_millis(750));
        span.note_timed_out(false);
        span.note_completed_daemon_call(
            Some(34),
            12,
            &Ok(serde_json::json!({
                "admission": { "status": "supported", "retryable": false }
            })),
        );
        std::thread::sleep(Duration::from_millis(2));
    }

    let rows = read_analytics_rows(&data_root.join(HOOK_ANALYTICS_FILENAME));
    let completed = rows
        .iter()
        .find(|row| row["event"] == "hook_completed")
        .expect("hook_completed");
    let analytics_jsonl = std::fs::read_to_string(data_root.join(HOOK_ANALYTICS_FILENAME)).unwrap();
    assert_eq!(completed["payload_bytes"], measured);
    assert_eq!(completed["daemon_rtt_us"], 12);
    assert_eq!(completed["daemon_ipc_payload_bytes"], 34);
    assert_eq!(completed["timeout"]["budget_ms"], 750);
    assert_eq!(completed["timeout"]["timed_out"], false);
    assert_eq!(completed["disposition"]["class"], "application");
    assert!(completed["hook_wall_time_us"].as_u64().unwrap() >= 1_000);
    assert_eq!(completed["coverage"], "host_measured");
    assert_eq!(
        completed["schema_version"],
        HOST_HOOK_TELEMETRY_SCHEMA_VERSION
    );
    for forbidden in [
        secret_prompt,
        secret_tool,
        secret_cred,
        secret_path,
        secret_reason,
        secret_command,
        "prompt_text",
        "tool_payload",
        "credentials",
        "private_path",
        "reasoning_text",
        "benchmark-secret-",
    ] {
        assert!(
            !analytics_jsonl.contains(forbidden),
            "analytics leaked forbidden content `{forbidden}`: {analytics_jsonl}"
        );
    }
    // The session the payload names is attribution, not content: both rows
    // carry it so analytics can join a hook to its session.
    for row in analytics_jsonl.lines() {
        let row: Value = serde_json::from_str(row).unwrap();
        assert_eq!(row["session_id"], "s1", "{row}");
    }
    for forbidden_field in ["project_root", "event_cwd", "command", "tool_name"] {
        assert!(
            !analytics_jsonl.contains(&format!("\"{forbidden_field}\"")),
            "telemetry persisted forbidden field `{forbidden_field}`: {analytics_jsonl}"
        );
    }
}

#[test]
fn profile_hook_records_unavailable_separately_from_rejection_and_acceptance() {
    crate::hooks::block_on_hook_test_runtime(async {
        let event = r#"{"hook_event_name":"SessionStart","session_id":"session-123"}"#;
        for (response, reason) in [
            (
                serde_json::json!({"action":"hook_v2_profile_admit","status":"unavailable"}),
                "hook_v2_profile_admission_unavailable",
            ),
            (
                serde_json::json!({"action":"hook_v2_profile_admit","status":"rejected","disposition":"catchup_required"}),
                "hook_v2_catchup_required",
            ),
            (
                serde_json::json!({"action":"hook_v2_profile_admit","status":"accepted","disposition":"accepted"}),
                "hook_v2_accepted",
            ),
        ] {
            let profile = tempfile::tempdir().unwrap();
            let runtime =
                crate::ports::hook_runtime::crate_test_runtime(ProfileRoot::new(profile.path()));
            let _guard = crate::hooks::TestDaemonHookActionGuard::install([response]);
            let span = record_hook_invoked(
                &runtime,
                None,
                HostIntegrationIdV1::Codex,
                "SessionStart",
                event,
            );
            let outcome = crate::hooks::dispatch::dispatch_for_scope(
                &runtime,
                NativeHostIdentityV1::Codex,
                event,
                None,
                Some(&span),
                Instant::now(),
            )
            .await;
            let _ = outcome.into_recorded_guidance(&span);
            drop(span);
            let rows = read_analytics_rows(&profile.path().join(HOOK_ANALYTICS_FILENAME));
            let completed = rows
                .iter()
                .find(|row| row["event"] == "hook_completed")
                .unwrap();
            assert_eq!(completed["disposition"]["reason_code"], reason);
            assert_eq!(completed["disposition"]["retryable"], false);
        }
    });
}

#[test]
fn capture_health_records_native_admission_timeouts_through_the_read_model() {
    let profile = tempfile::tempdir().unwrap();
    let runtime = crate::ports::hook_runtime::crate_test_runtime(ProfileRoot::new(profile.path()));
    let span = crate::hooks::record_native_capture_invoked(
        &runtime,
        None,
        NativeHostIdentityV1::Codex,
        Some("SessionStart"),
        r#"{"session_id":"capture-timeout"}"#,
    );
    span.note_capture_outcome(
        &tracedecay_hooks::NativeHookCaptureOutcomeV1::AdmissionTimedOut,
        None,
    );
    drop(span);
    let rows = read_analytics_rows(&profile.path().join(HOOK_ANALYTICS_FILENAME));
    let (completed, folded) = rows
        .iter()
        .find_map(HookCompletedTelemetry::from_row)
        .unwrap();
    assert!(!folded);
    assert_eq!(completed.timeout.timed_out, Some(true));
    assert_eq!(completed.disposition.class, HookDispositionClass::Timeout);
    assert_eq!(
        completed.disposition.reason_code.as_deref(),
        Some("native_capture_admission_timed_out")
    );
}

#[test]
fn capture_health_reports_store_refusals_without_persisting_their_details() {
    let reset = TraceDecayError::reset_required("private authority", "private reason");
    let detail = tracedecay_contracts::ApplicationProblemDetailV1::from_reset_required(
        &reset,
        "private remedy",
    )
    .unwrap();
    let routed = TraceDecayError::project_route_with_detail(detail.code(), false, detail);
    for (prior, error) in [
        (HookTransportDispositionV1::Accepted, reset),
        (HookTransportDispositionV1::CatchupRequired, routed),
    ] {
        let profile = tempfile::tempdir().unwrap();
        let runtime =
            crate::ports::hook_runtime::crate_test_runtime(ProfileRoot::new(profile.path()));
        let span = record_hook_invoked(
            &runtime,
            None,
            HostIntegrationIdV1::Codex,
            "SessionStart",
            "{}",
        );
        span.note_native_dispatch_disposition(prior);
        span.note_daemon_result(&Err(error));
        span.note_native_dispatch_disposition(HookTransportDispositionV1::CatchupRequired);
        drop(span);
        let rows = read_analytics_rows(&profile.path().join(HOOK_ANALYTICS_FILENAME));
        let row = rows
            .iter()
            .find(|row| row["event"] == "hook_completed")
            .unwrap();
        assert_eq!(row["disposition"]["reason_code"], "store_reset_required");
        assert_eq!(row["disposition"]["retryable"], false);
        assert!(!row.to_string().contains("private"));
    }
}

#[test]
fn daemon_hook_action_records_completed_rtt_and_wire_length() {
    crate::hooks::block_on_hook_test_runtime(async {
        let project = tempfile::tempdir().unwrap();
        let profile_dir = tempfile::tempdir().unwrap();
        let project_root = project.path().canonicalize().unwrap();
        let profile_root = profile_dir.path().canonicalize().unwrap();
        let profile = ProfileRoot::new(&profile_root);
        let data_root = enroll_project(&project_root, &profile_root, "proj_hook_daemon_boundary");

        {
            let _guard = crate::hooks::TestDaemonHookActionGuard::install([serde_json::json!({
                "admission": { "status": "committed", "retryable": false },
                "reset": true,
            })]);
            let span = record_hook_invoked(
                &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
                Some(&project_root),
                HostIntegrationIdV1::Cursor,
                "daemonBoundary",
                r#"{"hook_event_name":"daemonBoundary"}"#,
            );
            let result = crate::hooks::daemon_hook_action(
                &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
                Some(&project_root),
                HookRuntimeSurfaceRequestV1::ResetCounter {},
                Some(&span),
            )
            .await;
            assert!(result.is_ok());
        }

        let rows = read_analytics_rows(&data_root.join(HOOK_ANALYTICS_FILENAME));
        let completed = rows
            .iter()
            .find(|row| row["event"] == "hook_completed" && row["hook_name"] == "daemonBoundary")
            .expect("daemon boundary completed row");
        assert!(completed["daemon_rtt_us"].as_u64().is_some());
        assert_eq!(completed["daemon_call_count"], 1);
        assert!(completed["daemon_ipc_payload_bytes"].as_u64().unwrap() > 0);
        assert_eq!(completed["disposition"]["status"], "committed");
        assert_eq!(completed["disposition"]["class"], "application");
    });
}

#[test]
fn one_way_notification_does_not_claim_round_trip_time() {
    let project = tempfile::tempdir().unwrap();
    let profile_dir = tempfile::tempdir().unwrap();
    let project_root = project.path().canonicalize().unwrap();
    let profile_root = profile_dir.path().canonicalize().unwrap();
    let profile = ProfileRoot::new(&profile_root);
    let data_root = enroll_project(
        &project_root,
        &profile_root,
        "proj_hook_notification_boundary",
    );

    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Cursor,
            "notificationBoundary",
            r#"{"hook_event_name":"notificationBoundary"}"#,
        );
        span.note_completed_daemon_notification(Some(37));
    }

    let rows = read_analytics_rows(&data_root.join(HOOK_ANALYTICS_FILENAME));
    let completed = rows
        .iter()
        .find(|row| row["event"] == "hook_completed" && row["hook_name"] == "notificationBoundary")
        .expect("notification boundary completed row");
    assert!(completed["daemon_rtt_us"].is_null());
    assert_eq!(completed["daemon_call_count"], 0);
    assert_eq!(completed["daemon_ipc_payload_bytes"], 37);
    assert_eq!(completed["disposition"]["status"], "unknown");
    assert_eq!(
        completed["disposition"]["reason_code"],
        "notify_outcome_unavailable"
    );
}

#[test]
fn hook_disposition_aggregation_preserves_failures_and_sticky_timeout() {
    let project = tempfile::tempdir().unwrap();
    let profile_dir = tempfile::tempdir().unwrap();
    let project_root = project.path().canonicalize().unwrap();
    let profile_root = profile_dir.path().canonicalize().unwrap();
    let profile = ProfileRoot::new(&profile_root);
    let data_root = enroll_project(&project_root, &profile_root, "proj_hook_aggregation");
    let success = Ok(serde_json::json!({
        "admission": { "status": "supported", "retryable": false }
    }));
    let failure = Ok(serde_json::json!({
        "admission": {
            "status": "unavailable",
            "retryable": true,
            "reason_code": "daemon_unavailable"
        }
    }));
    let backpressure = Ok(serde_json::json!({
        "admission": {
            "status": "backpressured",
            "retryable": true,
            "reason_code": "spool_overflow"
        }
    }));

    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Claude,
            "failureThenSuccess",
            "{}",
        );
        span.note_completed_daemon_call(Some(100), 10, &failure);
        span.note_completed_daemon_call(Some(200), 20, &success);
    }
    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Codex,
            "successThenFailure",
            "{}",
        );
        span.note_completed_daemon_call(Some(200), 20, &success);
        span.note_completed_daemon_call(Some(100), 10, &failure);
    }
    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Kiro,
            "backpressureThenSuccess",
            "{}",
        );
        span.note_native_dispatch_disposition(HookTransportDispositionV1::Accepted);
        span.note_completed_daemon_call(None, 1, &backpressure);
        span.note_completed_daemon_call(None, 1, &success);
    }
    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Cursor,
            "stickyTimeout",
            "{}",
        );
        span.note_timed_out(true);
        span.note_timed_out(false);
        span.note_daemon_result(&success);
    }

    let rows = read_analytics_rows(&data_root.join(HOOK_ANALYTICS_FILENAME));
    for hook_name in ["failureThenSuccess", "successThenFailure"] {
        let row = rows
            .iter()
            .find(|row| row["event"] == "hook_completed" && row["hook_name"] == hook_name)
            .unwrap_or_else(|| panic!("missing completed row for {hook_name}"));
        assert_eq!(row["disposition"]["status"], "unavailable");
        assert_eq!(row["disposition"]["class"], "transport");
        assert_eq!(row["daemon_call_count"], 2);
        assert_eq!(row["daemon_rtt_us"], 30);
        assert_eq!(row["daemon_ipc_payload_bytes"], 300);
    }
    let backpressure_row = rows
        .iter()
        .find(|row| {
            row["event"] == "hook_completed" && row["hook_name"] == "backpressureThenSuccess"
        })
        .expect("backpressure completed row");
    assert_eq!(backpressure_row["disposition"]["status"], "backpressured");
    assert_eq!(backpressure_row["daemon_call_count"], 2);

    let timeout_row = rows
        .iter()
        .find(|row| row["event"] == "hook_completed" && row["hook_name"] == "stickyTimeout")
        .expect("sticky timeout completed row");
    assert_eq!(timeout_row["timeout"]["timed_out"], true);
    assert_eq!(timeout_row["disposition"]["class"], "timeout");
}

#[test]
fn hook_disposition_order_permutations_unknown_typed_timeout_cancel() {
    let project = tempfile::tempdir().unwrap();
    let profile_dir = tempfile::tempdir().unwrap();
    let project_root = project.path().canonicalize().unwrap();
    let profile_root = profile_dir.path().canonicalize().unwrap();
    let profile = ProfileRoot::new(&profile_root);
    let data_root = enroll_project(&project_root, &profile_root, "proj_hook_unknown_order");
    let success = Ok(serde_json::json!({
        "admission": { "status": "supported", "retryable": false }
    }));
    let failure = Ok(serde_json::json!({
        "admission": {
            "status": "unavailable",
            "retryable": true,
            "reason_code": "daemon_unavailable"
        }
    }));
    let cancelled = Ok(serde_json::json!({
        "admission": {
            "status": "backpressured",
            "retryable": true,
            "reason_code": "hook_cancelled"
        }
    }));

    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Claude,
            "unknownThenSuccess",
            "{}",
        );
        span.note_completed_daemon_notification(Some(1));
        span.note_completed_daemon_call(Some(10), 1, &success);
    }
    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Codex,
            "unknownThenFailure",
            "{}",
        );
        span.note_completed_daemon_notification(Some(1));
        span.note_completed_daemon_call(Some(10), 1, &failure);
    }
    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Kiro,
            "successThenUnknown",
            "{}",
        );
        span.note_completed_daemon_call(Some(10), 1, &success);
        span.note_completed_daemon_notification(Some(1));
    }
    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Cursor,
            "failureThenUnknown",
            "{}",
        );
        span.note_completed_daemon_call(Some(10), 1, &failure);
        span.note_completed_daemon_notification(Some(1));
    }
    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Claude,
            "unknownThenTimeout",
            "{}",
        );
        span.note_completed_daemon_notification(Some(1));
        span.note_timed_out(true);
    }
    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Codex,
            "timeoutThenUnknown",
            "{}",
        );
        span.note_timed_out(true);
        span.note_completed_daemon_notification(Some(1));
    }
    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Kiro,
            "unknownThenCancel",
            "{}",
        );
        span.note_completed_daemon_notification(Some(1));
        span.note_completed_daemon_call(Some(10), 1, &cancelled);
    }
    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Cursor,
            "cancelThenUnknown",
            "{}",
        );
        span.note_completed_daemon_call(Some(10), 1, &cancelled);
        span.note_completed_daemon_notification(Some(1));
    }

    let rows = read_analytics_rows(&data_root.join(HOOK_ANALYTICS_FILENAME));
    let row = |name: &str| {
        rows.iter()
            .find(|row| row["event"] == "hook_completed" && row["hook_name"] == name)
            .unwrap_or_else(|| panic!("missing completed row for {name}"))
    };

    assert_eq!(
        row("unknownThenSuccess")["disposition"]["status"],
        "supported"
    );
    assert_eq!(
        row("unknownThenSuccess")["disposition"]["class"],
        "application"
    );
    assert_eq!(
        row("unknownThenFailure")["disposition"]["status"],
        "unavailable"
    );
    assert_eq!(
        row("unknownThenFailure")["disposition"]["class"],
        "transport"
    );
    assert_eq!(
        row("successThenUnknown")["disposition"]["status"],
        "supported"
    );
    assert_eq!(
        row("successThenUnknown")["disposition"]["class"],
        "application"
    );
    assert_eq!(
        row("failureThenUnknown")["disposition"]["status"],
        "unavailable"
    );
    assert_eq!(
        row("failureThenUnknown")["disposition"]["class"],
        "transport"
    );
    assert_eq!(row("unknownThenTimeout")["disposition"]["class"], "timeout");
    assert_eq!(row("timeoutThenUnknown")["disposition"]["class"], "timeout");
    assert_eq!(
        row("unknownThenCancel")["disposition"]["class"],
        "cancellation"
    );
    assert_eq!(
        row("unknownThenCancel")["disposition"]["reason_code"],
        "hook_cancelled"
    );
    assert_eq!(
        row("cancelThenUnknown")["disposition"]["class"],
        "cancellation"
    );
    assert_eq!(
        row("cancelThenUnknown")["disposition"]["reason_code"],
        "hook_cancelled"
    );
}

#[test]
fn concurrent_spans_keep_rtt_payload_and_disposition_isolated() {
    crate::hooks::block_on_hook_test_runtime(async {
        let project = tempfile::tempdir().unwrap();
        let profile_dir = tempfile::tempdir().unwrap();
        let project_root = project.path().canonicalize().unwrap();
        let profile_root = profile_dir.path().canonicalize().unwrap();
        let profile = ProfileRoot::new(&profile_root);
        let data_root = enroll_project(&project_root, &profile_root, "proj_hook_concurrent");
        let first = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Cursor,
            "firstHook",
            r#"{"hook_event_name":"firstHook"}"#,
        );
        let second = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Kiro,
            "secondHook",
            r#"{"hook_event_name":"secondHook"}"#,
        );
        let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let first_barrier = std::sync::Arc::clone(&barrier);
        let first_task = tokio::spawn(async move {
            first_barrier.wait().await;
            tokio::task::yield_now().await;
            first.note_completed_daemon_call(
                Some(101),
                11,
                &Ok(serde_json::json!({
                    "admission": { "status": "supported", "retryable": false }
                })),
            );
        });
        let second_task = tokio::spawn(async move {
            barrier.wait().await;
            second.note_completed_daemon_call(
                Some(202),
                22,
                &Ok(serde_json::json!({
                    "admission": {
                        "status": "unavailable",
                        "retryable": true,
                        "reason_code": "daemon_unavailable"
                    }
                })),
            );
        });
        first_task.await.unwrap();
        second_task.await.unwrap();

        let rows = read_analytics_rows(&data_root.join(HOOK_ANALYTICS_FILENAME));
        let first_row = rows
            .iter()
            .find(|row| row["event"] == "hook_completed" && row["hook_name"] == "firstHook")
            .expect("first completed row");
        let second_row = rows
            .iter()
            .find(|row| row["event"] == "hook_completed" && row["hook_name"] == "secondHook")
            .expect("second completed row");
        assert_eq!(first_row["daemon_rtt_us"], 11);
        assert_eq!(first_row["daemon_ipc_payload_bytes"], 101);
        assert_eq!(first_row["disposition"]["class"], "application");
        assert_eq!(second_row["daemon_rtt_us"], 22);
        assert_eq!(second_row["daemon_ipc_payload_bytes"], 202);
        assert_eq!(second_row["disposition"]["class"], "transport");
    });
}

#[test]
fn untyped_ok_daemon_output_emits_unknown_not_default_success() {
    let project = tempfile::tempdir().unwrap();
    let profile_dir = tempfile::tempdir().unwrap();
    let project_root = project.path().canonicalize().unwrap();
    let profile_root = profile_dir.path().canonicalize().unwrap();
    let profile = ProfileRoot::new(&profile_root);
    let data_root = enroll_project(&project_root, &profile_root, "proj_untyped_ok_disposition");

    {
        let span = record_hook_invoked(
            &crate::ports::hook_runtime::crate_test_runtime(profile.clone()),
            Some(&project_root),
            HostIntegrationIdV1::Claude,
            "untypedOk",
            "{}",
        );
        span.note_daemon_result(&Ok(serde_json::json!({"result": {}})));
    }

    let rows = read_analytics_rows(&data_root.join(HOOK_ANALYTICS_FILENAME));
    let completed = rows
        .iter()
        .find(|row| row["event"] == "hook_completed")
        .expect("hook_completed row");
    assert_eq!(completed["disposition"]["status"], "unknown");
    assert_eq!(completed["disposition"]["class"], "unknown");
    assert_eq!(
        completed["disposition"]["reason_code"],
        "disposition_absent"
    );
    assert_ne!(completed["disposition"]["status"], "supported");
}

struct CompletedSample<'a> {
    agent: &'a str,
    hook_name: &'a str,
    wall_us: Option<u64>,
    rtt_us: Option<u64>,
    payload_bytes: Option<u64>,
    daemon_ipc_bytes: Option<u64>,
    timed_out: Option<bool>,
    budget_ms: Option<u64>,
    disposition: Option<Value>,
}

fn sample_completed(sample: CompletedSample<'_>) -> Value {
    let CompletedSample {
        agent,
        hook_name,
        wall_us,
        rtt_us,
        payload_bytes,
        daemon_ipc_bytes,
        timed_out,
        budget_ms,
        disposition,
    } = sample;
    let mut row = serde_json::json!({
        "event": "hook_completed",
        "agent": agent,
        "hook_name": hook_name,
        "schema_version": 1,
    });
    if let Some(wall) = wall_us {
        row["hook_wall_time_us"] = Value::from(wall);
    }
    match rtt_us {
        Some(rtt) => row["daemon_rtt_us"] = Value::from(rtt),
        None => row["daemon_rtt_us"] = Value::Null,
    }
    match payload_bytes {
        Some(bytes) => row["payload_bytes"] = Value::from(bytes),
        None => row["payload_bytes"] = Value::Null,
    }
    match daemon_ipc_bytes {
        Some(bytes) => row["daemon_ipc_payload_bytes"] = Value::from(bytes),
        None => row["daemon_ipc_payload_bytes"] = Value::Null,
    }
    row["timeout"] = serde_json::json!({
        "budget_ms": budget_ms,
        "timed_out": timed_out,
    });
    if let Some(disposition) = disposition {
        row["disposition"] = disposition;
    }
    row
}

#[test]
fn readiness_aggregation_distinguishes_null_from_zero_and_rejects_default_success() {
    let rows = vec![
        sample_completed(CompletedSample {
            agent: "claude",
            hook_name: "PostToolUse",
            wall_us: Some(0),
            rtt_us: Some(0),
            payload_bytes: Some(0),
            daemon_ipc_bytes: Some(0),
            timed_out: Some(false),
            budget_ms: Some(50),
            disposition: Some(serde_json::json!({
                "status": "supported",
                "retryable": false,
                "class": "application"
            })),
        }),
        sample_completed(CompletedSample {
            agent: "claude",
            hook_name: "PostToolUse",
            wall_us: Some(12_000),
            rtt_us: None,
            payload_bytes: None,
            daemon_ipc_bytes: None,
            timed_out: None,
            budget_ms: None,
            disposition: None,
        }),
        serde_json::json!({"event": "hook_invoked", "agent": "claude"}),
    ];
    let aggregate = aggregate_hook_completed_readiness(&rows);
    assert_eq!(aggregate.collection_status, MetricAvailability::Measured);
    assert_eq!(aggregate.input_rows_received, 3);
    assert_eq!(aggregate.input_rows_processed, 3);
    assert_eq!(aggregate.input_rows_dropped_at_cap, 0);
    assert_eq!(aggregate.events_considered, 2);
    assert_eq!(aggregate.events_skipped_non_completed, 1);

    let wall = &aggregate.hook_wall_time_distribution[0].summary;
    assert_eq!(wall.availability, MetricAvailability::Measured);
    assert_eq!(wall.present_count, 2);
    assert_eq!(wall.absent_count, 0);
    assert_eq!(wall.min, Some(0));
    assert_eq!(wall.max, Some(12_000));

    let rtt = &aggregate.host_ipc_rtt_distribution[0].summary;
    assert_eq!(rtt.present_count, 1);
    assert_eq!(rtt.absent_count, 1);
    assert_eq!(rtt.min, Some(0));
    assert_ne!(rtt.availability, MetricAvailability::Unavailable);

    let payload = &aggregate.payload_bytes_distribution[0];
    assert_eq!(payload.host_event_payload_bytes.present_count, 1);
    assert_eq!(payload.host_event_payload_bytes.absent_count, 1);
    assert_eq!(payload.host_event_payload_bytes.min, Some(0));
    assert_eq!(payload.daemon_ipc_payload_bytes.present_count, 1);
    assert_eq!(payload.daemon_ipc_payload_bytes.absent_count, 1);

    let timeout = &aggregate.timeout_outcomes_by_host[0];
    assert_eq!(timeout.timed_out_true, 0);
    assert_eq!(timeout.timed_out_false, 1);
    assert_eq!(timeout.timed_out_unavailable, 1);
    assert_eq!(timeout.budget_ms_present, 1);
    assert_eq!(timeout.budget_ms_absent, 1);

    assert!(
        aggregate
            .disposition_counts_by_host
            .iter()
            .any(|row| row.class == HookDispositionClass::Unknown
                && row.status == HostAdmissionStatus::Unknown
                && row.retryable.is_none()
                && row.count == 1)
    );
    assert!(
        aggregate
            .disposition_counts_by_host
            .iter()
            .any(|row| row.class == HookDispositionClass::Application
                && row.status == HostAdmissionStatus::Supported
                && row.retryable == Some(false)
                && row.count == 1)
    );
    assert!(
        !aggregate
            .disposition_counts_by_host
            .iter()
            .any(|row| row.class == HookDispositionClass::Unknown
                && row.status == HostAdmissionStatus::Supported)
    );
}

#[test]
fn readiness_aggregation_preserves_sticky_failure_dispositions_and_timeouts() {
    let rows = vec![
        sample_completed(CompletedSample {
            agent: "codex",
            hook_name: "sessionStart",
            wall_us: Some(5_000),
            rtt_us: Some(900),
            payload_bytes: Some(128),
            daemon_ipc_bytes: Some(64),
            timed_out: Some(true),
            budget_ms: Some(10),
            disposition: Some(serde_json::json!({
                "status": "degraded",
                "retryable": true,
                "reason_code": "hook_timeout",
                "class": "timeout"
            })),
        }),
        sample_completed(CompletedSample {
            agent: "codex",
            hook_name: "sessionStart",
            wall_us: Some(4_000),
            rtt_us: Some(800),
            payload_bytes: Some(100),
            daemon_ipc_bytes: Some(50),
            timed_out: Some(false),
            budget_ms: Some(10),
            disposition: Some(serde_json::json!({
                "status": "unavailable",
                "retryable": true,
                "reason_code": "daemon_unavailable",
                "class": "transport"
            })),
        }),
    ];
    let aggregate = aggregate_hook_completed_readiness(&rows);
    let timeout = &aggregate.timeout_outcomes_by_host[0];
    assert_eq!(timeout.timed_out_true, 1);
    assert_eq!(timeout.timed_out_false, 1);
    assert_eq!(timeout.timed_out_unavailable, 0);
    assert!(
        aggregate
            .disposition_counts_by_host
            .iter()
            .any(|row| row.class == HookDispositionClass::Timeout
                && row.status == HostAdmissionStatus::Degraded
                && row.retryable == Some(true))
    );
    assert!(aggregate.disposition_counts_by_host.iter().any(|row| {
        row.class == HookDispositionClass::Transport
            && row.status == HostAdmissionStatus::Unavailable
            && row.retryable == Some(true)
    }));
    assert!(
        !aggregate
            .disposition_counts_by_host
            .iter()
            .any(|row| row.class == HookDispositionClass::Application
                && row.status == HostAdmissionStatus::Supported)
    );
}

#[test]
fn readiness_aggregation_is_bounded_and_privacy_safe() {
    const EXCESS_ROWS: usize = 123;
    let mut rows = Vec::with_capacity(MAX_READINESS_INPUT_ROWS + EXCESS_ROWS);
    for index in 0..(MAX_READINESS_INPUT_ROWS + EXCESS_ROWS) {
        let agent = match index % 7 {
            0 => "claude".to_string(),
            1 => "codex".to_string(),
            2 => "cursor".to_string(),
            3 => "hermes".to_string(),
            4 => "kiro".to_string(),
            _ => format!("untrusted_host_{index}"),
        };
        let (class, status) = if index % 2 == 0 {
            ("application".to_string(), "supported".to_string())
        } else {
            (
                format!("untrusted_class_{index}"),
                format!("untrusted_status_{index}"),
            )
        };
        rows.push(sample_completed(CompletedSample {
            agent: &agent,
            hook_name: &format!("hook{index}"),
            wall_us: Some(1_000),
            rtt_us: Some(100),
            payload_bytes: Some(32),
            daemon_ipc_bytes: Some(16),
            timed_out: Some(false),
            budget_ms: Some(20),
            disposition: Some(serde_json::json!({
                "status": status,
                "retryable": index % 3 == 0,
                "class": class,
                "reason_code": format!("reason_{index}")
            })),
        }));
    }
    // Put sensitive values inside the retained newest suffix so this remains
    // a real privacy assertion after the oldest prefix is dropped.
    rows[EXCESS_ROWS]["session_id"] = Value::from("sess-leak");
    rows[EXCESS_ROWS]["event_cwd"] = Value::from("/private/path/secret");
    rows[EXCESS_ROWS]["command"] = Value::from("cat /etc/passwd");
    rows[EXCESS_ROWS]["prompt"] = Value::from("user secret prompt text");
    rows[EXCESS_ROWS]["hook_name"] = Value::from("privateHookName");
    rows[EXCESS_ROWS]["disposition"]["reason_code"] = Value::from("private-reason");

    let aggregate = aggregate_hook_completed_readiness(&rows);
    assert_eq!(
        aggregate.input_rows_received,
        (MAX_READINESS_INPUT_ROWS + EXCESS_ROWS) as u64
    );
    assert_eq!(
        aggregate.input_rows_processed,
        MAX_READINESS_INPUT_ROWS as u64
    );
    assert_eq!(aggregate.input_rows_dropped_at_cap, EXCESS_ROWS as u64);
    assert_eq!(aggregate.events_considered, MAX_READINESS_INPUT_ROWS as u64);
    assert!(aggregate.rows_folded_to_other_host > 0);
    assert!(aggregate.disposition_values_folded_to_unknown > 0);
    assert!(aggregate.hook_wall_time_distribution.len() <= READINESS_HOST_BUCKETS);
    assert!(aggregate.host_ipc_rtt_distribution.len() <= READINESS_HOST_BUCKETS);
    assert!(aggregate.payload_bytes_distribution.len() <= READINESS_HOST_BUCKETS);
    assert!(aggregate.timeout_outcomes_by_host.len() <= READINESS_HOST_BUCKETS);
    assert!(aggregate.disposition_counts_by_host.len() <= MAX_DISPOSITION_SERIES);
    assert_eq!(
        aggregate
            .disposition_counts_by_host
            .iter()
            .map(|row| row.count)
            .sum::<u64>(),
        MAX_READINESS_INPUT_ROWS as u64
    );
    assert_eq!(
        aggregate.hook_wall_time_distribution[0]
            .summary
            .buckets
            .len(),
        LATENCY_BUCKET_UPPER_US.len()
    );
    assert!(
        aggregate
            .unavailable_metrics
            .iter()
            .any(
                |metric| metric.metric == "daemon_processing_duration_distribution"
                    && metric.status == MetricAvailability::Unavailable
            )
    );

    let encoded = serde_json::to_string(&aggregate).unwrap();
    for forbidden in [
        "sess-leak",
        "/private/path",
        "cat /etc/passwd",
        "user secret prompt",
        "reasoning_text",
        "privateHookName",
        "private-reason",
        "untrusted_host_",
        "untrusted_class_",
        "untrusted_status_",
        "hook_name",
        "reason_code",
    ] {
        assert!(
            !encoded.contains(forbidden),
            "aggregate leaked forbidden content: {forbidden}"
        );
    }
}

#[test]
fn readiness_aggregation_consumes_newest_bounded_suffix() {
    const EXCESS_ROWS: usize = 250;
    let total = MAX_READINESS_INPUT_ROWS + EXCESS_ROWS;
    let mut rows = Vec::with_capacity(total);
    for index in 0..total {
        // Ascending chronological order: oldest prefix carries wall=1, newest
        // suffix carries wall=50_000. Cap must keep the newest window.
        let wall = if index < EXCESS_ROWS { 1 } else { 50_000 };
        let mut row = sample_completed(CompletedSample {
            agent: "claude",
            hook_name: &format!("hook{index}"),
            wall_us: Some(wall),
            rtt_us: Some(100),
            payload_bytes: Some(32),
            daemon_ipc_bytes: Some(16),
            timed_out: Some(false),
            budget_ms: Some(20),
            disposition: Some(serde_json::json!({
                "status": "supported",
                "retryable": false,
                "class": "application",
                "reason_code": "ok"
            })),
        });
        row["ts_unix_ms"] = Value::from(index as i64);
        row["session_id"] = Value::from(format!("sess-{index:05}"));
        rows.push(row);
    }

    let first = aggregate_hook_completed_readiness(&rows);
    assert_eq!(first.input_rows_received, total as u64);
    assert_eq!(first.input_rows_processed, MAX_READINESS_INPUT_ROWS as u64);
    assert_eq!(first.input_rows_dropped_at_cap, EXCESS_ROWS as u64);
    assert_eq!(
        first.hook_wall_time_distribution[0].summary.min,
        Some(50_000)
    );
    assert_eq!(
        first.hook_wall_time_distribution[0].summary.max,
        Some(50_000)
    );

    // Append another newest completed event; metrics must advance with the
    // sliding newest window (oldest of the prior window drops out).
    let mut advanced = rows;
    let mut newer = sample_completed(CompletedSample {
        agent: "claude",
        hook_name: "hook-newest",
        wall_us: Some(75_000),
        rtt_us: Some(100),
        payload_bytes: Some(32),
        daemon_ipc_bytes: Some(16),
        timed_out: Some(false),
        budget_ms: Some(20),
        disposition: Some(serde_json::json!({
            "status": "supported",
            "retryable": false,
            "class": "application",
            "reason_code": "ok"
        })),
    });
    newer["ts_unix_ms"] = Value::from(total as i64);
    newer["session_id"] = Value::from("sess-newest");
    advanced.push(newer);

    let second = aggregate_hook_completed_readiness(&advanced);
    assert_eq!(second.input_rows_dropped_at_cap, (EXCESS_ROWS + 1) as u64);
    assert_eq!(
        second.hook_wall_time_distribution[0].summary.max,
        Some(75_000)
    );
    assert_eq!(
        second.hook_wall_time_distribution[0].summary.min,
        Some(50_000)
    );
}

#[test]
fn readiness_aggregation_tie_order_is_stable_under_cap() {
    const EXCESS_ROWS: usize = 17;
    let total = MAX_READINESS_INPUT_ROWS + EXCESS_ROWS;
    let mut rows = Vec::with_capacity(total);
    for index in 0..total {
        // Identical timestamps: secondary keys (session_id) decide which
        // rows fall outside the newest bounded suffix.
        let mut row = sample_completed(CompletedSample {
            agent: "claude",
            hook_name: "postToolUse",
            wall_us: Some(1_000 + index as u64),
            rtt_us: Some(100),
            payload_bytes: Some(32),
            daemon_ipc_bytes: Some(16),
            timed_out: Some(false),
            budget_ms: Some(20),
            disposition: Some(serde_json::json!({
                "status": "supported",
                "retryable": false,
                "class": "application",
                "reason_code": "ok"
            })),
        });
        row["ts_unix_ms"] = Value::from(1_700_000_000_000_i64);
        row["session_id"] = Value::from(format!("sess-{index:05}"));
        rows.push(row);
    }
    // Shuffle then restore deterministic ascending order via the production
    // comparator keys (ts, session_id, hook_name, agent).
    rows.reverse();
    rows.sort_by(|left, right| {
        let key = |row: &Value| {
            (
                row.get("ts_unix_ms")
                    .and_then(Value::as_i64)
                    .unwrap_or_default(),
                row.get("session_id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                row.get("hook_name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                row.get("agent")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            )
        };
        key(left).cmp(&key(right))
    });

    let first = aggregate_hook_completed_readiness(&rows);
    let second = aggregate_hook_completed_readiness(&rows);
    assert_eq!(first, second);
    // Newest suffix starts at session sess-00017 (drops sess-00000..00016).
    assert_eq!(
        first.hook_wall_time_distribution[0].summary.min,
        Some(1_000 + EXCESS_ROWS as u64)
    );
    assert_eq!(
        first.hook_wall_time_distribution[0].summary.max,
        Some(1_000 + (total as u64 - 1))
    );
}

/// The canonical readiness aggregate must report measured rows without ever
/// echoing attacker-controlled dimensions back into the dashboard projection.
#[test]
fn readiness_aggregate_bounds_untrusted_hook_dimensions() {
    let rows = vec![serde_json::json!({
        "event": "hook_completed",
        "agent": "untrusted-host",
        "hook_name": "privateHookName",
        "hook_wall_time_us": 0,
        "daemon_rtt_us": null,
        "payload_bytes": 0,
        "daemon_ipc_payload_bytes": null,
        "timeout": {"budget_ms": null, "timed_out": null},
        "disposition": {
            "class": "untrusted-class",
            "status": "untrusted-status",
            "retryable": null,
            "reason_code": "private-reason"
        }
    })];
    let readiness = serde_json::to_value(aggregate_hook_completed_readiness(&rows))
        .expect("readiness aggregate encodes");

    assert_eq!(readiness["collection_status"], "measured");
    assert_eq!(readiness["events_considered"], 1);
    // An unrecognised host folds into the bounded `other` bucket rather than
    // opening an unbounded series keyed by attacker-chosen text.
    assert_eq!(readiness["hook_wall_time_distribution"][0]["host"], "other");
    assert_eq!(
        readiness["hook_wall_time_distribution"][0]["summary"]["min"],
        0
    );
    // A present-but-zero sample is measured; an absent one stays honest.
    assert_eq!(
        readiness["host_ipc_rtt_distribution"][0]["summary"]["availability"],
        "no_samples"
    );
    // An unrecognised disposition class is `unknown`, never echoed verbatim.
    assert_eq!(
        readiness["disposition_counts_by_host"][0]["class"],
        "unknown"
    );

    let encoded = serde_json::to_string(&readiness).expect("readiness encodes");
    for forbidden in [
        "untrusted-host",
        "privateHookName",
        "private-reason",
        "hook_name",
        "reason_code",
    ] {
        assert!(
            !encoded.contains(forbidden),
            "readiness must not leak {forbidden}: {encoded}"
        );
    }
}

/// The readiness fold is only reachable through the application port, and the
/// port is only answerable once a composition mounts it. Mounting is
/// process-global, so this test proves the mounted composition answers real
/// `hook_completed` rows, and that a second mount is satisfied rather than a
/// conflict.
#[test]
fn installing_the_projection_answers_readiness_through_the_application_port() {
    super::install_hook_readiness_projection().unwrap();
    // A second composition in the same process must not fail or replace it.
    super::install_hook_readiness_projection().unwrap();

    let rows = vec![sample_completed(CompletedSample {
        agent: "claude",
        hook_name: "PostToolUse",
        wall_us: Some(12_000),
        rtt_us: Some(900),
        payload_bytes: Some(1_024),
        daemon_ipc_bytes: Some(2_048),
        timed_out: Some(false),
        budget_ms: Some(50),
        disposition: Some(serde_json::json!({
            "status": "supported",
            "retryable": false,
            "class": "application"
        })),
    })];
    let readiness =
        tracedecay_application::analytics_bridge::aggregate_hook_completed_readiness(&rows);

    assert_eq!(
        readiness["collection_status"], "measured",
        "the mounted projection must fold real completed rows, not report itself unmounted"
    );
    assert_eq!(readiness["events_considered"], 1);
    assert_eq!(readiness["events_skipped_non_completed"], 0);
    assert!(
        readiness["unavailable_metrics"]
            .as_array()
            .is_some_and(|metrics| metrics
                .iter()
                .all(|metric| metric["metric"] != "hook_readiness")),
        "the unmounted-projection blocker must be gone once mounted: {readiness}"
    );
}

/// Two owners in one process, each with its own profile, record hook analytics
/// for the same checkout at the same time. Each owner's rows land only in its
/// own profile's store for that checkout.
#[test]
fn two_owner_profiles_record_hook_analytics_into_their_own_stores() {
    const ROWS_PER_OWNER: usize = 25;
    let checkout = tempfile::tempdir().unwrap();
    let owners: Vec<(tempfile::TempDir, ProfileRoot, PathBuf, &str)> = ["owner-a", "owner-b"]
        .into_iter()
        .map(|hook_name| {
            let home = tempfile::tempdir().unwrap();
            let profile = ProfileRoot::under_home(home.path());
            let data_root =
                enroll_project(checkout.path(), profile.data_dir(), "proj_two_owner_hooks");
            (home, profile, data_root, hook_name)
        })
        .collect();
    assert_ne!(owners[0].2, owners[1].2);

    let start = std::sync::Barrier::new(owners.len());
    std::thread::scope(|scope| {
        for (_, profile, _, hook_name) in &owners {
            let start = &start;
            let checkout = checkout.path();
            scope.spawn(move || {
                let runtime = crate::ports::hook_runtime::crate_test_runtime(profile.clone());
                start.wait();
                for _ in 0..ROWS_PER_OWNER {
                    drop(record_native_hook_invoked_parsed(
                        &runtime,
                        Some(checkout),
                        NativeHostIdentityV1::FactoryDroid,
                        hook_name,
                        r#"{"hook_event_name":"Stop"}"#,
                        &serde_json::json!({"hook_event_name": "Stop"}),
                    ));
                }
            });
        }
    });

    for (_, profile, data_root, hook_name) in &owners {
        assert!(data_root.starts_with(profile.data_dir()));
        let rows = read_analytics_rows(&data_root.join(HOOK_ANALYTICS_FILENAME));
        let foreign: Vec<&Value> = rows
            .iter()
            .filter(|row| row["hook_name"] != *hook_name)
            .collect();
        assert_eq!(foreign, Vec::<&Value>::new());
        let invoked = rows
            .iter()
            .filter(|row| row["event"] == "hook_invoked")
            .count();
        assert_eq!(invoked, ROWS_PER_OWNER);
        assert!(!profile.data_dir().join(HOOK_ANALYTICS_FILENAME).exists());
    }
}
