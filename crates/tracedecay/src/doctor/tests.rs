use super::*;
use tracedecay_daemon_protocol::{
    PROJECT_SERVER_CAPACITY_REASON_CODE, PROJECT_WARMING_REASON_CODE,
};
use tracedecay_runtime_core::git_discovery::REPOSITORY_DISCOVERY_DEFERRED_REASON_CODE;

#[test]
fn capture_health_checks_profile_without_a_project_and_only_the_selected_project() {
    let temp = tempfile::tempdir().unwrap();
    let profile = tracedecay_runtime_core::config::ProfileRoot::new(temp.path());
    let project = tempfile::tempdir().unwrap();
    let profile_ledger = profile
        .data_dir()
        .join(PROFILE_HOOK_ADMISSIONS_DIR)
        .join("codex");
    let check = || {
        let mut dc = DoctorCounters::quiet();
        assert!(check_persisted_state(&mut dc, &profile, project.path()).is_empty());
        dc
    };
    assert_eq!(check().checks, Vec::<agents::DoctorCheckV1>::new());
    assert!(!profile_ledger.exists());
    std::fs::create_dir_all(&profile_ledger).unwrap();
    let path = profile_ledger.join(LOG_FILE);
    std::fs::write(&path, b"foreign!").unwrap();
    let dc = check();
    assert_eq!(doctor_result(&dc, false), DoctorCompletion::Issues(1));
    assert!(dc.checks[0].message.contains(&path.display().to_string()));
    assert!(
        dc.checks[0]
            .message
            .contains("hook_v2_admission_ledger_unavailable")
    );
    assert_eq!(std::fs::read(&path).unwrap(), b"foreign!");
    assert_eq!(std::fs::read_dir(&profile_ledger).unwrap().count(), 1);

    tracedecay_runtime_core::storage::pin_fixture_repository_identity(
        project.path(),
        "proj_capture_health",
    )
    .unwrap();
    let layout =
        tracedecay_runtime_core::storage::resolve_layout(project.path(), profile.data_dir())
            .unwrap();
    let ledger = layout
        .data_root
        .join(PROJECT_HOOK_ADMISSIONS_DIR)
        .join("pi");
    std::fs::create_dir_all(&ledger).unwrap();
    std::fs::write(ledger.join(LOG_FILE), b"foreign!").unwrap();
    let dc = check();
    assert_eq!(doctor_result(&dc, false), DoctorCompletion::Issues(2));
    assert!(dc.checks[1].message.contains(&ledger.display().to_string()));
    let elsewhere = tempfile::tempdir().unwrap();
    let mut other = DoctorCounters::quiet();
    assert!(check_persisted_state(&mut other, &profile, elsewhere.path()).is_empty());
    assert_eq!(doctor_result(&other, false), DoctorCompletion::Issues(1));
}

#[test]
fn capture_health_reports_pre_log_ledgers_missing_from_the_daemon_census() {
    let temp = tempfile::tempdir().unwrap();
    let profile = tracedecay_runtime_core::config::ProfileRoot::new(temp.path());
    let project = tempfile::tempdir().unwrap();
    let codex = profile
        .data_dir()
        .join(PROFILE_HOOK_ADMISSIONS_DIR)
        .join("codex");
    std::fs::create_dir_all(&codex).unwrap();
    std::fs::write(codex.join("admissions.v1.bin"), b"TDL1").unwrap();
    std::fs::write(codex.join("admission-work-completions.v1.json"), b"[]").unwrap();

    let mut dc = DoctorCounters::quiet();
    let ledgers = check_persisted_state(&mut dc, &profile, project.path());
    assert_eq!(ledgers.len(), 1);
    assert_eq!(ledgers[0].root, codex);
    report_unlisted_hook_resets(
        &mut dc,
        &[ResettableStoreV1::ProfileHookAdmissions],
        &ledgers,
    );
    assert_eq!(dc.checks, Vec::<agents::DoctorCheckV1>::new());

    report_unlisted_hook_resets(&mut dc, &[], &ledgers);
    assert_eq!(
        doctor_result(&dc, false),
        DoctorCompletion::PendingOperatorAction
    );
    assert_eq!(dc.checks.len(), 1);
    let message = &dc.checks[0].message;
    assert!(message.contains(&codex.display().to_string()));
    assert!(message.contains("tracedecay doctor"));
    assert!(!message.contains(LOG_FILE));
    assert_eq!(std::fs::read_dir(&codex).unwrap().count(), 2);
}

#[test]
fn offline_capture_health_matches_the_daemon_for_retired_hosts() {
    let temp = tempfile::tempdir().unwrap();
    let profile = tracedecay_runtime_core::config::ProfileRoot::new(temp.path());
    let project = tempfile::tempdir().unwrap();
    let directory = profile.data_dir().join(PROFILE_HOOK_ADMISSIONS_DIR);
    for host in ["retired-host", "codex"] {
        let root = directory.join(host);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("admissions.v1.bin"), b"TDL1").unwrap();
    }
    std::fs::write(directory.join(".DS_Store"), b"unrelated").unwrap();

    let mut dc = DoctorCounters::quiet();
    let offline = check_persisted_state(&mut dc, &profile, project.path());
    let daemon = tracedecay_hooks::hook_admission_reset_required_roots(profile.data_dir());
    assert_eq!(daemon.len(), 2);
    assert_eq!(
        offline
            .into_iter()
            .map(|ledger| ledger.root)
            .collect::<Vec<_>>(),
        daemon
    );
    assert_eq!(dc.checks, Vec::<agents::DoctorCheckV1>::new());
}

#[test]
fn capture_health_only_suppresses_resets_for_the_reported_scope() {
    let temp = tempfile::tempdir().unwrap();
    let profile = tracedecay_runtime_core::config::ProfileRoot::new(temp.path());
    let project = tempfile::tempdir().unwrap();
    let id = "proj_blocked_capture";
    tracedecay_runtime_core::storage::pin_fixture_repository_identity(project.path(), id).unwrap();
    let layout =
        tracedecay_runtime_core::storage::resolve_layout(project.path(), profile.data_dir())
            .unwrap();
    let profile_host = profile
        .data_dir()
        .join(PROFILE_HOOK_ADMISSIONS_DIR)
        .join("codex");
    let project_host = layout
        .data_root
        .join(PROJECT_HOOK_ADMISSIONS_DIR)
        .join("pi");
    for root in [&profile_host, &project_host] {
        std::fs::create_dir_all(root).unwrap();
        std::fs::write(root.join("admissions.v1.bin"), b"TDL1").unwrap();
    }
    let mut dc = DoctorCounters::quiet();
    let ledgers = check_persisted_state(&mut dc, &profile, project.path());
    assert_eq!(ledgers.len(), 2);
    let mut reported = vec![
        ResettableStoreV1::ProfileHookAdmissions,
        ResettableStoreV1::ProjectHookAdmissions {
            project_id: "proj_elsewhere".to_owned(),
        },
    ];
    report_unlisted_hook_resets(&mut dc, &reported, &ledgers);
    assert_eq!(dc.checks.len(), 1);
    let message = &dc.checks[0].message;
    assert!(message.contains(&project_host.display().to_string()));
    assert!(!message.contains(&profile_host.display().to_string()));
    reported.push(ResettableStoreV1::ProjectHookAdmissions {
        project_id: id.to_owned(),
    });
    let mut covered = DoctorCounters::quiet();
    report_unlisted_hook_resets(&mut covered, &reported, &ledgers);
    assert_eq!(covered.checks, Vec::<agents::DoctorCheckV1>::new());
}

#[cfg(unix)]
#[test]
fn capture_health_refuses_a_linked_admission_directory() {
    let temp = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let directory = temp.path().join(PROFILE_HOOK_ADMISSIONS_DIR);
    std::os::unix::fs::symlink(other.path(), &directory).unwrap();
    let mut dc = DoctorCounters::quiet();
    check_hook_admission_logs(&mut dc, &directory, None, &mut Vec::new());
    assert_eq!(doctor_result(&dc, false), DoctorCompletion::Issues(1));
    assert!(
        dc.checks[0]
            .message
            .contains(&directory.display().to_string())
    );
    assert_eq!(std::fs::read_dir(other.path()).unwrap().count(), 0);
}

#[test]
fn domain_symbol_rules_warning_is_silent_without_the_file() {
    let project = tempfile::tempdir().expect("temp project root");
    assert_eq!(domain_symbol_rules_warning(project.path()), None);

    std::fs::create_dir_all(tracedecay_runtime_core::config::get_tracedecay_dir(
        project.path(),
    ))
    .expect("create project marker dir");
    assert_eq!(
        domain_symbol_rules_warning(project.path()),
        None,
        "an empty marker dir is not a rules file"
    );
}

#[test]
fn legacy_pr_artifacts_finding_names_unreadable_ownership() {
    let data_root = tempfile::tempdir().expect("data root");
    assert_eq!(legacy_pr_artifacts_finding(data_root.path()), None);

    let state_path = data_root.path().join("pr-autotrack.json");
    std::fs::write(&state_path, "{not json").expect("write malformed state");
    let failure =
        legacy_pr_artifacts_finding(data_root.path()).expect("malformed state is blocking");
    assert!(failure.contains(&state_path.display().to_string()));
    assert!(failure.contains("Automatic PR tracking is retired"));
    assert!(failure.contains("Preserve the worktrees and refs"));
}

fn storage_runtime_finding(
    state: tracedecay_contracts::doctor::DoctorEvidenceStateV1,
    reference: &str,
) -> tracedecay_contracts::doctor::DoctorFindingV1 {
    use tracedecay_contracts::doctor::{
        DoctorCoverageCompletenessV1, DoctorCoverageStatementV1, DoctorEvidenceRefV1,
        DoctorEvidenceReferenceV1, DoctorFindingFamilyV1, DoctorFindingV1,
    };

    DoctorFindingV1::new(
        DoctorFindingFamilyV1::StorageRuntime,
        state,
        vec![DoctorEvidenceRefV1::new(
            DoctorFindingFamilyV1::StorageRuntime,
            DoctorEvidenceReferenceV1::new(reference).unwrap(),
        )],
        DoctorCoverageStatementV1::new(
            DoctorCoverageCompletenessV1::Complete,
            "canonical storage runtime evidence",
        )
        .unwrap(),
    )
    .unwrap()
}

/// The rendered canonical findings are the only verdict: a degraded storage
/// runtime finding is one issue line, and the exit counts exactly that line.
#[test]
fn a_degraded_canonical_finding_is_the_one_issue_the_exit_counts() {
    use tracedecay_contracts::doctor::DoctorEvidenceStateV1 as State;

    let mut healthy = DoctorCounters::new();
    super::render_doctor_finding(
        &mut healthy,
        &storage_runtime_finding(State::HealthyCompleteCoverage, "runtime.healthy"),
    );
    assert_eq!(
        super::doctor_result(&healthy, false),
        super::DoctorCompletion::Healthy
    );

    let mut degraded = DoctorCounters::new();
    for (state, reference) in [
        (State::HealthyCompleteCoverage, "runtime.healthy"),
        (State::Degraded, "runtime.degraded"),
    ] {
        super::render_doctor_finding(&mut degraded, &storage_runtime_finding(state, reference));
    }
    assert_eq!(
        degraded.checks[1].message,
        "storage_runtime: canonical storage runtime evidence (runtime.degraded)"
    );
    assert_eq!(
        super::doctor_result(&degraded, false),
        super::DoctorCompletion::Issues(1)
    );
}

#[test]
fn denied_canonical_evidence_warns_instead_of_inventing_failure() {
    use tracedecay_contracts::doctor::DoctorEvidenceStateV1 as State;

    let mut counters = DoctorCounters::new();
    super::render_doctor_finding(
        &mut counters,
        &storage_runtime_finding(State::Denied, "runtime.denied"),
    );
    assert_eq!(counters.issues, 0);
    assert_eq!(counters.warnings, 1);
}

#[test]
fn a_live_ingest_refusal_is_reported_informationally_and_never_fails_the_exit() {
    let finding = tracedecay_contracts::doctor::ingest_refusal_finding(
        &tracedecay_contracts::doctor::IngestRefusalCensusReadV1::Observed {
            refusals: vec![tracedecay_contracts::doctor::IngestRefusalV1 {
                provider: "cursor".to_owned(),
                session_id: "445777ad-0c9a-4c0e-bb98-7e8f7fb500ce".to_owned(),
                reason: "observation_identity_collision".to_owned(),
                start: 364_052,
                end: 364_900,
            }],
        },
    )
    .unwrap();

    let mut counters = DoctorCounters::new();
    super::render_doctor_finding(&mut counters, &finding);

    assert_eq!(
        (counters.issues, counters.warnings, counters.pending_actions),
        (0, 0, 0)
    );
    assert_eq!(
        counters.checks[0].message,
        "observability: durable ingest coverage converged past 1 refused source record(s), \
         informational, nothing needs doing: each was skipped by design and re-reading it would \
         refuse it again; cursor session 445777ad-0c9a-4c0e-bb98-7e8f7fb500ce range \
         364052..364900 observation_identity_collision (a different record with the same \
         identity is already retained) (observability.ingest-coverage.refused-informational)"
    );
    assert_eq!(
        super::doctor_result(&counters, false),
        super::DoctorCompletion::Healthy
    );
}

#[test]
fn canonical_doctor_unavailable_states_remain_typed_nonfatal_reads() {
    assert_eq!(
        super::canonical_daemon_doctor_report(&serde_json::json!({})).unwrap(),
        super::CanonicalDoctorReport::Unavailable
    );
    for kind in ["unknown", "unsupported"] {
        let status = serde_json::json!({
            "doctor_report": {
                "kind": kind,
                "table_growth_evidence": []
            }
        });
        assert_eq!(
            super::canonical_daemon_doctor_report(&status).unwrap(),
            super::CanonicalDoctorReport::Unavailable,
            "empty table-growth evidence is unavailable, never a pass"
        );
    }
}

/// Right after a daemon restart the project runtime that owns the report is
/// still mounting; the daemon says so, and Doctor names that state and its
/// wait remedy instead of an unexplained unknown.
#[test]
fn a_mounting_project_runtime_is_the_typed_mounting_state() {
    let status = serde_json::json!({
        "doctor_report": {
            "kind": "unknown",
            "reason": "doctor_report_owner_warming",
            "table_growth_evidence": []
        }
    });
    assert_eq!(
        super::canonical_daemon_doctor_report(&status).unwrap(),
        super::CanonicalDoctorReport::Mounting
    );
}

#[test]
fn canonical_doctor_rejects_unrecognized_wire_state() {
    let error = super::canonical_daemon_doctor_report(&serde_json::json!({
        "doctor_report": {
            "kind": "healthy",
            "table_growth_evidence": []
        }
    }))
    .unwrap_err();
    assert!(error.to_string().contains("unknown typed state"));
}

#[test]
fn canonical_doctor_revalidates_observed_report_wire_contract() {
    let missing = super::canonical_daemon_doctor_report(&serde_json::json!({
        "doctor_report": { "kind": "observed" }
    }))
    .unwrap_err();
    assert!(missing.to_string().contains("omitted its report"));

    let invalid = super::canonical_daemon_doctor_report(&serde_json::json!({
        "doctor_report": {
            "kind": "observed",
            "report": {}
        }
    }))
    .unwrap_err();
    assert!(invalid.to_string().contains("violated its wire contract"));
}

/// A reachable daemon that has not admitted the project yet answers without a
/// `database` block. That is the warming state Doctor keeps polling, distinct
/// from an unreachable owner (an error) and from malformed telemetry (an error).
#[test]
fn daemon_runtime_parser_reports_missing_database_telemetry_as_pending() {
    let pending =
        super::daemon_runtime_status(serde_json::json!({"process": {"pid": 1234}})).unwrap();
    assert!(
        pending.is_none(),
        "absent telemetry is warming, not an error"
    );

    let published = serde_json::json!({
        "process": {"pid": 1234},
        "database": {"quick_check_ok": true},
        "doctor_report": {"kind": "unknown", "table_growth_evidence": []}
    });
    assert_eq!(
        super::daemon_runtime_status(published.clone()).unwrap(),
        Some(published)
    );

    let malformed =
        super::daemon_runtime_status(serde_json::json!({"process": {"pid": 1234}, "database": 7}))
            .unwrap_err();
    assert!(malformed.to_string().contains("was not an object"));
}

#[test]
fn an_owner_reset_refusal_remains_a_pending_operator_action() {
    let project = Path::new("/tmp/doctor-reset-project");
    let detail = tracedecay_contracts::ApplicationProblemDetailV1::ResetRequired {
        authority: "project sessions".to_owned(),
        found_version: Some(1),
        required_version: Some(2),
        reason: "session storage uses a retired schema".to_owned(),
        remedy: "tracedecay reset sessions".to_owned(),
    };
    let error = TraceDecayError::project_route_with_detail(detail.code(), false, detail.clone());
    let mut counters = DoctorCounters::quiet();
    let mut pending_reset = false;
    let findings = classify_daemon_status_or_reset(
        &mut counters,
        Path::new("/tmp/doctor-reset-profile"),
        project,
        &mut pending_reset,
        &error,
    );

    assert!(matches!(
        findings,
        DoctorDaemonFindingsV1::Unread { reason } if reason == "reset_required"
    ));
    assert_eq!(counters.issues, 0);
    assert_eq!(counters.pending_actions, 1);
    assert!(pending_reset);
    assert_eq!(
        doctor_result(&counters, pending_reset),
        DoctorCompletion::PendingOperatorAction,
    );
    assert!(counters.checks[0].message.contains("project sessions"));
    assert!(
        counters.checks[0]
            .message
            .contains("session storage uses a retired schema")
    );
    assert_eq!(error.project_route_typed_detail(), Some(&detail));
}

/// The sole daemon owner is the only authority that can observe storage
/// health, so Doctor losing it is an issue, not a warning: nothing else in the
/// run opened the store, and a zero exit reads as "checked and fine" to every
/// caller and CI gate. `doctor_result` already turns any issue into a non-zero
/// exit, so grading this `fail` is what makes an unavailable daemon fail closed.
#[test]
fn doctor_reports_a_discovery_blocked_daemon_without_recovery_guidance() {
    let path = std::path::Path::new("/Volumes/external/checkout");
    let blocked = tracedecay_domain::errors::TraceDecayError::project_route(
        REPOSITORY_DISCOVERY_DEFERRED_REASON_CODE,
        true,
        format!(
            "repository discovery for '{}' is deferred (DeadlineExceeded); repository discovery blocked on {}; retry after 2000ms",
            path.display(),
            path.display()
        ),
    );
    let message = super::daemon_warming_doctor_message(path, &blocked)
        .expect("discovery-blocked daemon is a warming report");
    assert!(
        message.contains(&format!(
            "daemon is still warming: repository discovery blocked on {}",
            path.display()
        )),
        "{message}"
    );
    assert!(
        !message.contains("daemon closed the connection")
            && !message.contains("Preserve this recovery set")
            && !message.contains("WAL:"),
        "{message}"
    );
    let mut counters = DoctorCounters::new();
    let findings = super::classify_daemon_status_error(
        &mut counters,
        std::path::Path::new("/Volumes/external/profile"),
        path,
        &blocked,
    );
    let super::DoctorDaemonFindingsV1::Unread { reason } = findings else {
        panic!("discovery-blocked warming must stay an unread report: {findings:?}");
    };
    assert_eq!(
        (reason, counters.issues, counters.warnings),
        ("daemon_warming", 0, 1)
    );

    let warming = tracedecay_domain::errors::TraceDecayError::project_route(
        PROJECT_WARMING_REASON_CODE,
        true,
        "TraceDecay profile runtime is warming in the background; retry the same tool shortly",
    );
    let warming_message = super::daemon_warming_doctor_message(path, &warming)
        .expect("profile warming is a warming report");
    assert!(
        warming_message.contains("daemon is still warming: profile runtime is warming"),
        "{warming_message}"
    );
    assert!(
        !warming_message.contains("Preserve this recovery set")
            && !warming_message.contains("WAL:"),
        "{warming_message}"
    );

    let closed = tracedecay_domain::errors::TraceDecayError::Config {
        message: "daemon closed the connection after the tool request was sent but before returning a result; the outcome is unknown and the request was not retried".to_owned(),
    };
    assert!(
        super::daemon_warming_doctor_message(path, &closed).is_none(),
        "a closed connection is not a warming report"
    );
}

#[test]
fn stalled_snapshot_on_successful_status_is_a_typed_doctor_failure() {
    let status = serde_json::json!({
        "project_open": {
            "state": "stalled",
            "reason": "retry_backoff",
            "retry_after_ms": 1000,
            "detail": "observability drain for 'project.capacity' is still settling",
        }
    });
    let mut counters = DoctorCounters::new();
    let mut pending_reset = false;
    let findings = super::render_current_project_daemon_status(
        &mut counters,
        std::path::Path::new("/tmp/profile"),
        std::path::Path::new("/tmp/project.capacity"),
        Some(&Ok(Some(status))),
        &mut pending_reset,
    )
    .expect("a leaked stalled snapshot must stay a doctor finding");
    let super::DoctorDaemonFindingsV1::Unread { reason } = findings else {
        panic!("a leaked stalled snapshot must stay an unread report: {findings:?}");
    };
    assert_eq!(
        (reason, counters.issues, counters.warnings, pending_reset),
        ("project_route_open_backoff", 1, 0, false)
    );
}

/// The daemon fixture calls the actual production probe and finding renderer,
/// keeping the route-to-Doctor assertion inside Doctor's private boundary.
#[cfg(unix)]
pub(crate) async fn assert_stalled_doctor_probe(
    executor: &dyn tracedecay_daemon_protocol::DaemonInvocationExecutor,
    profile_root: &Path,
    project_path: &Path,
    recorded_cause: &str,
) -> u64 {
    let error = daemon_doctor_runtime(
        executor,
        std::time::Instant::now() + std::time::Duration::from_secs(30),
    )
    .await
    .expect_err("a stalled project must answer the Doctor probe with its recorded failure");
    assert_eq!(
        error
            .project_route_context()
            .map(|(reason, retryable, _)| (reason, retryable)),
        Some(("project_route_open_backoff", true)),
    );
    let record = tracedecay_mcp::application_output::tool_result::error_problem_record(&error)
        .expect("Doctor retains the canonical problem record from the daemon refusal");
    let Some(tracedecay_contracts::ApplicationProblemDetailV1::ProjectOpenBackoff {
        retry_after_millis,
        cause,
    }) = &record.detail
    else {
        panic!("Doctor must retain the typed backoff detail: {record:?}");
    };
    let retry_after_millis = *retry_after_millis;
    assert!(cause.contains(recorded_cause));
    assert_eq!(record.retry_after_millis, Some(retry_after_millis));
    assert_eq!(
        record.pre_admission_retry_delay(),
        Some(std::time::Duration::from_millis(retry_after_millis))
    );
    assert_eq!(record.owner_mount_resend_delay(), None);
    let mut counters = DoctorCounters::quiet();
    let mut pending_reset = false;
    let findings = render_current_project_daemon_status(
        &mut counters,
        profile_root,
        project_path,
        Some(&Err(error)),
        &mut pending_reset,
    )
    .expect("render the actual Doctor probe refusal");
    assert!(matches!(
        findings,
        DoctorDaemonFindingsV1::Unread { reason } if reason == "project_route_open_backoff"
    ));
    assert_eq!(
        (counters.issues, counters.warnings, pending_reset),
        (1, 0, false)
    );
    assert_eq!(
        doctor_result(&counters, pending_reset),
        DoctorCompletion::Issues(1)
    );
    assert!(counters.checks.iter().any(|check| {
        check.message.starts_with("Project open stalled:") && check.message.contains(recorded_cause)
    }));
    assert!(counters.checks.iter().all(|check| {
        !check.message.contains("Preserve this recovery set")
            && !check
                .message
                .contains("Canonical Doctor report unavailable")
    }));
    retry_after_millis
}

#[test]
fn stalled_capacity_status_is_a_typed_doctor_failure_not_a_closed_connection() {
    let path = std::path::Path::new("/tmp/project.capacity");
    let capacity = tracedecay_domain::errors::TraceDecayError::project_route(
        PROJECT_SERVER_CAPACITY_REASON_CODE,
        true,
        "daemon project server capacity reached (capacity=8); retiring idle project 'project.capacity' is blocked: ClientLeases { count: 1 } / ProjectSessions",
    );
    let mut counters = DoctorCounters::new();
    let findings = super::classify_daemon_status_error(
        &mut counters,
        std::path::Path::new("/tmp/profile"),
        path,
        &capacity,
    );
    let super::DoctorDaemonFindingsV1::Unread { reason } = findings else {
        panic!("a stalled capacity refusal must stay an unread report: {findings:?}");
    };
    assert_eq!(
        (reason, counters.issues, counters.warnings),
        ("project_server_capacity_reached", 1, 0)
    );
}

/// Exercise the production probe and finding renderer over the daemon
/// fixture's real socket, including the retained problem's retry contract.
#[cfg(unix)]
pub(crate) async fn assert_project_route_doctor_probe(
    executor: &dyn tracedecay_daemon_protocol::DaemonInvocationExecutor,
    profile_root: &Path,
    project_path: &Path,
    expected_reason: &str,
    expected_message: &str,
) {
    let error = daemon_doctor_runtime(
        executor,
        std::time::Instant::now() + std::time::Duration::from_secs(30),
    )
    .await
    .expect_err("the Doctor probe must preserve the project admission refusal");
    assert_eq!(
        error
            .project_route_context()
            .map(|(reason, retryable, _)| (reason, retryable)),
        Some((expected_reason, true)),
    );
    let record = tracedecay_mcp::application_output::tool_result::error_problem_record(&error)
        .expect("Doctor retains the daemon's original problem record");
    assert!(record.pre_admission_retry_delay().is_some());
    assert_eq!(record.owner_mount_resend_delay(), None);
    let mut counters = DoctorCounters::quiet();
    let mut pending_reset = false;
    let findings = render_current_project_daemon_status(
        &mut counters,
        profile_root,
        project_path,
        Some(&Err(error)),
        &mut pending_reset,
    )
    .expect("render the actual Doctor probe refusal");
    let (expected_finding, issues, warnings, completion) = match expected_reason {
        PROJECT_SERVER_CAPACITY_REASON_CODE => (
            PROJECT_SERVER_CAPACITY_REASON_CODE,
            1,
            0,
            DoctorCompletion::Issues(1),
        ),
        REPOSITORY_DISCOVERY_DEFERRED_REASON_CODE => {
            ("daemon_warming", 0, 1, DoctorCompletion::Healthy)
        }
        other => panic!("unexpected project admission fixture: {other}"),
    };
    assert!(matches!(
        findings,
        DoctorDaemonFindingsV1::Unread { reason } if reason == expected_finding
    ));
    assert_eq!(
        (counters.issues, counters.warnings, pending_reset),
        (issues, warnings, false)
    );
    assert_eq!(doctor_result(&counters, pending_reset), completion);
    assert!(
        counters
            .checks
            .iter()
            .any(|check| check.message.contains(expected_message)),
        "Doctor must explain the actual admission refusal: {:?}",
        counters.checks
    );
    assert!(counters.checks.iter().all(|check| {
        !check.message.contains("Preserve this recovery set")
            && !check
                .message
                .contains("Canonical Doctor report unavailable")
    }));
}

#[test]
fn unavailable_canonical_report_is_an_issue_that_fails_the_doctor_exit() {
    let mut counters = DoctorCounters::new();
    super::report_daemon_diagnostics_unavailable(
        &mut counters,
        None,
        &tracedecay_domain::errors::TraceDecayError::Config {
            message: "daemon socket is unavailable".to_string(),
        },
    );

    assert_eq!(counters.issues, 1, "an unobserved store is not a warning");
    assert_eq!(counters.warnings, 0);
    assert_eq!(
        super::doctor_result(&counters, true),
        super::DoctorCompletion::Issues(1)
    );
}

/// A store the daemon serves reset-required is the operator's pending
/// action: with no issue, Doctor completes pending rather than healthy.
#[test]
fn doctor_result_reports_a_pending_reset_without_issues_as_pending() {
    let counters = DoctorCounters::new();
    assert_eq!(
        super::doctor_result(&counters, true),
        super::DoctorCompletion::PendingOperatorAction
    );
}

#[test]
fn doctor_warns_for_intentionally_held_service_states_without_activation_advice() {
    use super::{DaemonServiceDoctorVerdict, daemon_service_doctor_verdict};
    use tracedecay_daemon_control::{DaemonProcessProofV1, DaemonServiceState};

    let unproven = DaemonProcessProofV1::Unproven {
        detail: "not probed".to_owned(),
    };
    for state in [
        DaemonServiceState::StoppedEnabled,
        DaemonServiceState::StoppedDisabled,
        DaemonServiceState::Masked,
    ] {
        assert_eq!(
            daemon_service_doctor_verdict(state, &unproven),
            DaemonServiceDoctorVerdict::Warn,
            "{state:?} may be an intentional hold and must be a Doctor warning"
        );
        let message = state.lifecycle_operator_advice();
        assert!(
            message.contains("intentional") && !message.contains("enable --now"),
            "{state:?} must preserve operator intent without enabling the service, got: {message}"
        );
    }

    let stopped_disabled = DaemonServiceState::StoppedDisabled.lifecycle_operator_advice();
    assert!(
        stopped_disabled.contains("stopped and disabled"),
        "stopped+disabled wording must be exact, got: {stopped_disabled}"
    );
    let stopped = DaemonServiceState::StoppedEnabled.lifecycle_operator_advice();
    assert!(
        stopped.contains("installed but stopped"),
        "stopped wording must be exact, got: {stopped}"
    );
    assert!(
        !stopped.contains("disabled"),
        "enabled-but-stopped must not claim disabled, got: {stopped}"
    );
}

#[test]
fn doctor_warns_on_missing_or_running_disabled_units() {
    use super::{
        DaemonServiceDoctorVerdict, daemon_service_doctor_message, daemon_service_doctor_verdict,
    };
    use tracedecay_daemon_control::{DaemonProcessProofV1, DaemonServiceState};

    let unproven = DaemonProcessProofV1::Unproven {
        detail: "initialize timed out".to_owned(),
    };
    let ready = DaemonProcessProofV1::Ready;
    assert_eq!(
        daemon_service_doctor_verdict(DaemonServiceState::Missing, &unproven),
        DaemonServiceDoctorVerdict::Warn
    );
    assert_eq!(
        daemon_service_doctor_verdict(DaemonServiceState::RunningDisabled, &ready),
        DaemonServiceDoctorVerdict::Warn
    );
    assert_eq!(
        daemon_service_doctor_verdict(DaemonServiceState::RunningEnabled, &ready),
        DaemonServiceDoctorVerdict::Pass
    );
    assert_eq!(
        daemon_service_doctor_verdict(DaemonServiceState::RunningEnabled, &unproven),
        DaemonServiceDoctorVerdict::Warn,
        "an active unit that did not answer initialize must not pass"
    );
    let active_without_process =
        daemon_service_doctor_message(DaemonServiceState::RunningEnabled, &unproven);
    assert!(
        active_without_process.contains("did not answer initialize"),
        "{active_without_process}"
    );
    assert!(
        !active_without_process.contains("enabled, and running"),
        "an unproven unit must not be reported as a running daemon: {active_without_process}"
    );
    let missing = DaemonServiceState::Missing.lifecycle_operator_advice();
    assert!(
        missing.contains("tracedecay daemon install-service"),
        "missing unit must name install-service, got: {missing}"
    );
    assert!(
        missing.contains("only if you want a managed daemon"),
        "missing-unit advice must make installation intentional, got: {missing}"
    );
}

#[test]
fn schema_convergence_severity_tracks_typed_state() {
    for (state, issues, warnings) in [
        (SchemaConvergenceStateV1::Pending, 0, 1),
        (SchemaConvergenceStateV1::Running, 0, 1),
        (SchemaConvergenceStateV1::Degraded, 1, 0),
        (SchemaConvergenceStateV1::Completed, 0, 0),
    ] {
        let status = serde_json::json!({"doctor_report": {"schema_convergences": [{
            "store": "profile-sessions", "stage": "registered_schema", "state": state,
            "started_at_micros": 42, "degraded_row": "observation_id=obs-7"
        }]}});
        let mut counters = DoctorCounters::new();
        render_schema_convergences(&mut counters, &status).unwrap();
        assert_eq!((counters.issues, counters.warnings), (issues, warnings));
    }
    assert!(
        render_schema_convergences(
            &mut DoctorCounters::new(),
            &serde_json::json!({"doctor_report": {"schema_convergences": [{}]}})
        )
        .is_err()
    );
}

#[test]
fn project_open_severity_tracks_typed_state() {
    for (state, reason, issues, warnings) in [
        (
            ProjectOpenStatusStateV1::Completed,
            ProjectOpenStatusReasonV1::Ready,
            0,
            0,
        ),
        (
            ProjectOpenStatusStateV1::Converging,
            ProjectOpenStatusReasonV1::Converging,
            0,
            1,
        ),
        (
            ProjectOpenStatusStateV1::Stalled,
            ProjectOpenStatusReasonV1::UnrepairableVerdict,
            1,
            0,
        ),
    ] {
        let status = serde_json::json!({"project_open": {
            "state": state, "reason": reason, "retry_after_ms": null,
            "detail": "project authority verdict"
        }});
        let mut counters = DoctorCounters::new();
        render_project_open_status(&mut counters, &status).unwrap();
        assert_eq!((counters.issues, counters.warnings), (issues, warnings));
    }
}

#[tokio::test]
async fn network_section_probes_only_the_github_release_lookup() {
    let mut counters = DoctorCounters::quiet();
    let network = DoctorNetworkChecks::start(AdmittedDoctorNetworkProbes {
        fetch_latest_version: || Ok("1.2.3".to_owned()),
    });
    network.report(&mut counters).await.unwrap();
    assert!(
        counters.checks.iter().any(|check| check
            .message
            .contains("GitHub releases API reachable (latest v1.2.3)")),
        "{:?}",
        counters.checks
    );
}
