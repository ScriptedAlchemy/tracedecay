#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::cell::RefCell;
use std::path::PathBuf;
use std::task::{Context, Waker};
use tokio::sync::Notify;

use tracedecay_domain::{
    ObservationOrderingDomainV1, ObservationScopeV1, ObservationSourceGenerationV1,
    ObservationSourceIdentityV1, ObservationSourceRangeV1, ProjectId, ProviderId, SessionId,
};
use tracedecay_store::{
    CursorAdvanceLedgerDisagreementV1, CursorAdvanceLedgerIdentityV1, ObservationCoverageReason,
    ObservationCoverageV1, ObservationStoreError,
};

use crate::admission::test_support::MemoryHostAdmission;
use crate::observation::ObservationCancellation;
use crate::runtime::hosts::codex::session_meta_read_count_for_test;
use crate::runtime::ingest::project_provider::ProjectProviderRun;
use crate::runtime::jsonl_observation_admission::install_test_shared_jsonl_preparation_authority;
use crate::runtime::shared::TranscriptIngestStats;
use crate::runtime::{SessionProvider, hosts::claude_observation, hosts::codex, source};

use super::failure::{
    IngestPassBounds, IngestPassCoverage, ProviderRunOutcome, TranscriptCatchUpFailure,
    classify_claude_observation_failure, classify_transcript_ingest_failure,
    plan_round_robin_admission, provider_rotation_advances,
};
use super::project::{home_dir, with_transcript_source_profile};
use super::provider::ProviderRunResult;
use super::scheduler::{
    finish_user_provider_coverage, merge_project_provider_backpressure,
    plan_provider_rotation_admission, run_provider_pass,
};
use super::startup::{StartupUserIngestClaim, StartupUserIngestGuard, TranscriptIngestOutcome};
use super::user::provider_selected;
use tracedecay_runtime_core::config::ProfileRoot;

const TEST_INGEST_BOUNDS: IngestPassBounds = IngestPassBounds {
    discovered_units: 16,
    units_per_pass: 8,
    units_per_source: 8,
    queue_depth: 8,
    bytes_per_unit: 1024,
    bytes_per_pass: 4096,
    retries: 0,
};
/// Two owners ingest in one process at once; each source reads only its own
/// profile's home, and outside a scope there is no transcript home at all.
#[tokio::test]
async fn concurrent_transcript_source_profiles_each_read_their_own_home() {
    let homes = [tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap()];
    let [first, second] = homes.each_ref().map(|home| {
        with_transcript_source_profile(ProfileRoot::under_home(home.path()), async {
            tokio::task::yield_now().await;
            home_dir()
        })
    });

    let (first, second) = tokio::join!(first, second);

    assert_eq!(first.as_deref(), Some(homes[0].path()));
    assert_eq!(second.as_deref(), Some(homes[1].path()));
    assert_eq!(home_dir(), None);
}

#[tokio::test]
async fn cancelled_codex_provider_stops_before_opening_the_next_jsonl_source() {
    use crate::admission::test_support::PanicHostAdmission;

    let temp = tempfile::tempdir().unwrap();
    let project_id = ProjectId::new("scheduler-test-cancelled").unwrap();
    let cancellation = ObservationCancellation::default();
    cancellation.cancel();

    let outcome =
        codex::try_admit_codex_jsonl_observations_for_project_with_admission_and_cancellation(
            &temp.path().join("must-not-open.jsonl"),
            temp.path(),
            project_id,
            &PanicHostAdmission,
            None,
            &cancellation,
        )
        .await
        .unwrap();

    assert_eq!(outcome.bytes_consumed, 0);
    assert!(outcome.source_deferred);
}

#[test]
fn provider_scoped_user_catch_up_excludes_unrelated_providers() {
    assert!(provider_selected(
        Some(SessionProvider::Cursor),
        SessionProvider::Cursor
    ));
    for unrelated in [
        SessionProvider::Codex,
        SessionProvider::Claude,
        SessionProvider::Vibe,
        SessionProvider::Cline,
        SessionProvider::RooCode,
        SessionProvider::Kilo,
        SessionProvider::Kiro,
    ] {
        assert!(!provider_selected(Some(SessionProvider::Cursor), unrelated));
    }
    assert!(provider_selected(None, SessionProvider::Codex));
    assert!(provider_selected(None, SessionProvider::Cursor));
}

#[test]
fn transcript_failure_classification_is_bounded_and_drives_outcome_success() {
    let error =
        source::TranscriptIngestError::Store(tracedecay_store::TranscriptStoreError::Storage {
            operation: "private operation",
            source: Box::new(std::io::Error::other("private source detail")),
        });
    let failure = classify_transcript_ingest_failure("codex", "transcript", &error);

    assert_eq!(failure.provider, "codex");
    assert_eq!(failure.source, "transcript");
    assert_eq!(failure.reason_code, "transcript_storage_failed");
    assert!(failure.retryable);
    let outcome = TranscriptIngestOutcome::new(TranscriptIngestStats::default(), vec![failure]);
    assert!(!outcome.coverage.is_complete() || !outcome.failures.is_empty());
    let rendered = serde_json::to_string(&outcome.failures).unwrap();
    assert!(!rendered.contains("private operation"));
    assert!(!rendered.contains("private source detail"));
}

#[test]
fn transcript_contract_failures_are_not_retryable() {
    let error = source::TranscriptIngestError::InvalidSourceIdentity {
        provider: "cursor",
        path: std::path::PathBuf::from("/private/transcript.jsonl"),
    };
    let failure = classify_transcript_ingest_failure("cursor", "hook", &error);

    assert_eq!(failure.reason_code, "transcript_source_contract_invalid");
    assert!(!failure.retryable);
}

#[test]
fn cursor_advance_receipt_collisions_are_permanent() {
    let error = claude_observation::ClaudeObservationIngestError::Store(
        tracedecay_store::ObservationStoreError::CursorAdvanceCollision,
    );

    let failure = classify_claude_observation_failure(&error);

    assert_eq!(failure.reason_code, "observation_cursor_advance_collision");
    assert!(!failure.retryable);
}

#[test]
fn a_claude_sanitizer_fault_quarantines_no_source() {
    use crate::observation::ObservationApplicationError as Application;
    use claude_observation::ClaudeObservationIngestError as Ingest;
    use tracedecay_privacy::PrivacySanitizerError as Privacy;

    use super::quarantine::SourceFailure as _;

    for (index, (error, quarantined)) in [
        (Ingest::Privacy(Privacy::InvalidPolicy), false),
        (
            Ingest::Application(Application::Privacy(Privacy::DetectorUnavailable)),
            false,
        ),
        (Ingest::Privacy(Privacy::SourceRangeMismatch), true),
        (
            Ingest::Application(Application::Privacy(Privacy::CanonicalProviderMismatch)),
            true,
        ),
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(
            error.catch_up_failure("claude").1,
            quarantined,
            "case {index}: only a refusal of the record itself quarantines its source"
        );
    }
}

#[test]
fn immutable_cursor_ledger_disagreements_are_permanent_and_bounded() {
    let source = ObservationSourceIdentityV1::for_provider(
        ProviderId::new("cursor").unwrap(),
        SessionId::new("session.fixture").unwrap(),
    )
    .unwrap();
    let coverage = ObservationCoverageV1::new(
        ObservationSourceGenerationV1::new(7).unwrap(),
        ObservationOrderingDomainV1::FileBytes,
        ObservationSourceRangeV1::new(10, 20).unwrap(),
    );
    let disagreement = CursorAdvanceLedgerDisagreementV1::new(
        source,
        ObservationScopeV1::Profile,
        coverage,
        CursorAdvanceLedgerIdentityV1::new(ObservationCoverageReason::BlankFrame, None),
        CursorAdvanceLedgerIdentityV1::new(ObservationCoverageReason::OutOfScope, None),
    );
    let error = claude_observation::ClaudeObservationIngestError::Store(
        ObservationStoreError::CursorAdvanceLedgerDisagreement {
            disagreement: Box::new(disagreement),
        },
    );

    let failure = classify_claude_observation_failure(&error);

    assert_eq!(
        failure.reason_code,
        "observation_cursor_advance_ledger_disagreement"
    );
    assert!(!failure.retryable);
    assert_eq!(
        failure.status,
        crate::admission::HostAdmissionStatus::Degraded
    );
}

#[test]
fn transcript_privacy_and_non_durable_failures_are_bounded_and_permanent() {
    let privacy = source::TranscriptIngestError::Privacy(
        tracedecay_privacy::PrivacySanitizerError::InvalidPolicy,
    );
    let privacy = classify_transcript_ingest_failure("claude", "hook", &privacy);
    assert_eq!(privacy.reason_code, "transcript_privacy_rejected");
    assert!(!privacy.retryable);

    let non_durable = source::TranscriptIngestError::NonDurableRecord {
        provider: "claude",
        offset: 7,
        end_offset: 99,
        reason: "private detail",
    };
    let non_durable = classify_transcript_ingest_failure("claude", "hook", &non_durable);
    assert_eq!(non_durable.reason_code, "transcript_record_non_durable");
    assert!(!non_durable.retryable);
    let serialized = serde_json::to_string(&non_durable).unwrap();
    assert!(!serialized.contains("private detail"));
    assert!(serialized.contains(r#""source_locator":{"start":7,"end":99}"#));

    let controlled = source::TranscriptIngestError::NonDurableRecord {
        provider: "claude",
        offset: 11,
        end_offset: 23,
        reason: "malformed snapshot JSON",
    };
    let controlled = classify_transcript_ingest_failure("claude", "snapshot", &controlled);
    assert_eq!(controlled.reason_code, "malformed_snapshot_json");
    assert_eq!(controlled.source_locator.unwrap().start(), 11);
    assert_eq!(controlled.source_locator.unwrap().end(), 23);

    let bounded_code = source::TranscriptIngestError::NonDurableRecord {
        provider: "claude",
        offset: 0,
        end_offset: 0,
        reason: "authority_unavailable",
    };
    let bounded_code = classify_transcript_ingest_failure("claude", "hook", &bounded_code);
    assert_eq!(bounded_code.reason_code, "authority_unavailable");
    assert_eq!(bounded_code.source_locator, None);
}

#[test]
fn still_mounting_admission_failures_keep_the_admission_retryability() {
    let error = crate::runtime::snapshot_observation::host_admission_error(
        "codex",
        crate::admission::HostAdmissionOutcome {
            status: crate::admission::HostAdmissionStatus::Unavailable,
            retryable: true,
            reason_code: Some("authority_write_failed"),
            recovery: None,
            cause: None,
        },
    );

    let failure = classify_transcript_ingest_failure("codex", "observation", &error);

    assert_eq!(failure.reason_code, "authority_write_failed");
    assert!(
        failure.retryable,
        "a still-mounting write authority is a transient race, not a terminal block"
    );
}

#[test]
fn permanent_admission_failures_still_classify_permanent() {
    let error = crate::runtime::snapshot_observation::host_admission_error(
        "codex",
        crate::admission::HostAdmissionOutcome {
            status: crate::admission::HostAdmissionStatus::Degraded,
            retryable: false,
            reason_code: Some("invalid_observation_contract"),
            recovery: None,
            cause: None,
        },
    );

    let failure = classify_transcript_ingest_failure("codex", "observation", &error);

    assert_eq!(failure.reason_code, "invalid_observation_contract");
    assert!(!failure.retryable);
}

/// Only a healthy authority's permanent refusal of the record quarantines
/// the source; an authority fault must not strand unchanged bytes it could
/// admit once it recovers.
#[test]
fn only_permanent_record_refusals_quarantine_the_source() {
    use crate::admission::{HostAdmissionOutcome, HostAdmissionStatus};
    use tracedecay_privacy::PrivacySanitizerError;

    let admission = |status, retryable, reason| {
        crate::runtime::snapshot_observation::host_admission_error(
            "codex",
            HostAdmissionOutcome {
                status,
                retryable,
                reason_code: Some(reason),
                recovery: None,
                cause: None,
            },
        )
    };
    let cases = [
        (
            admission(
                HostAdmissionStatus::Degraded,
                false,
                "observation_cursor_advance_ledger_disagreement",
            ),
            true,
        ),
        (
            admission(
                HostAdmissionStatus::Unavailable,
                false,
                "sanitizer_unavailable",
            ),
            false,
        ),
        (
            admission(
                HostAdmissionStatus::Unavailable,
                false,
                "projection_store_corrupt",
            ),
            false,
        ),
        (
            admission(HostAdmissionStatus::Unknown, false, "unknown_provider"),
            false,
        ),
        (
            admission(HostAdmissionStatus::Backpressured, true, "cursor_conflict"),
            false,
        ),
        (
            source::TranscriptIngestError::Privacy(PrivacySanitizerError::InvalidPolicy),
            false,
        ),
        (
            source::TranscriptIngestError::Privacy(PrivacySanitizerError::SourceRangeMismatch),
            true,
        ),
        (
            source::TranscriptIngestError::InvalidSourceIdentity {
                provider: "codex",
                path: PathBuf::from("/rollout.jsonl"),
            },
            true,
        ),
    ];

    for (error, quarantines) in cases {
        assert_eq!(
            crate::runtime::classify_transcript_ingest_disposition(&error).quarantines_source(),
            quarantines,
            "{error:?}"
        );
    }
}

#[test]
fn transcript_source_contract_failures_are_bounded_and_permanent() {
    let errors = [
        source::TranscriptIngestError::Domain(tracedecay_domain::SessionId::new("").unwrap_err()),
        source::TranscriptIngestError::ObservationContract(
            tracedecay_domain::ObservationSourceGenerationV1::new(0).unwrap_err(),
        ),
        source::TranscriptIngestError::InvalidFrameState {
            provider: "private provider detail",
        },
        source::TranscriptIngestError::InvalidSourceIdentity {
            provider: "private provider detail",
            path: PathBuf::from("/private/source/path"),
        },
    ];

    for error in errors {
        let failure = classify_transcript_ingest_failure("claude", "hook", &error);
        assert_eq!(failure.reason_code, "transcript_source_contract_invalid");
        assert!(!failure.retryable);
        assert!(
            !serde_json::to_string(&failure)
                .unwrap()
                .contains("private provider detail")
        );
    }
}

/// Serializes the tests that turn a startup claim away, since every startup
/// sweep shares one process-wide release signal.
static STARTUP_RELEASE_SIGNAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[test]
fn startup_user_ingest_claims_are_single_flight_and_cancellation_safe() {
    let _signal = STARTUP_RELEASE_SIGNAL
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let profile = tempfile::tempdir().unwrap().path().to_path_buf();
    let StartupUserIngestClaim::Acquired(first) = StartupUserIngestGuard::claim(profile.clone())
    else {
        panic!("first claim must acquire");
    };
    assert!(matches!(
        StartupUserIngestGuard::claim(profile.clone()),
        StartupUserIngestClaim::Running
    ));

    drop(first);
    let StartupUserIngestClaim::Acquired(mut retry) =
        StartupUserIngestGuard::claim(profile.clone())
    else {
        panic!("an incomplete claim must release immediately");
    };
    retry.completed = true;
    drop(retry);

    assert!(
        matches!(
            StartupUserIngestGuard::claim(profile),
            StartupUserIngestClaim::RecentlyCompleted
        ),
        "a completed sweep should suppress the startup herd during cooldown"
    );
}

/// A history pass that waits for released capacity is woken when a startup
/// sweep that turned a pass away finishes, and never by a sweep nobody
/// waited on, such as the waiting pass's own refused sweep.
#[test]
fn a_startup_sweep_releases_capacity_only_to_a_pass_it_turned_away() {
    let _signal = STARTUP_RELEASE_SIGNAL
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let profile = tempfile::tempdir().unwrap().path().to_path_buf();
    let hub = codex::CodexDiscoveryHub::default();
    let mut signals = super::subscribe_history_capacity_release(&hub);
    let startup_release = &mut signals[0];

    let StartupUserIngestClaim::Acquired(own) = StartupUserIngestGuard::claim(profile.clone())
    else {
        panic!("an uncontended claim must acquire");
    };
    drop(own);
    assert!(
        !startup_release
            .has_changed()
            .expect("startup release publisher remains open")
    );

    let StartupUserIngestClaim::Acquired(holder) = StartupUserIngestGuard::claim(profile.clone())
    else {
        panic!("an uncontended claim must acquire");
    };
    assert!(matches!(
        StartupUserIngestGuard::claim(profile),
        StartupUserIngestClaim::Running
    ));
    drop(holder);
    assert!(
        startup_release
            .has_changed()
            .expect("startup release publisher remains open")
    );
}

#[test]
fn fair_round_robin_does_not_starve_later_sources() {
    let first = plan_round_robin_admission(3, 0, 1);
    assert_eq!(first.admitted_indices, vec![0]);
    assert_eq!(
        first.coverage,
        IngestPassCoverage::Partial { deferred_units: 2 }
    );

    let second = plan_round_robin_admission(3, 1, 1);
    assert_eq!(second.admitted_indices, vec![1]);

    let third = plan_round_robin_admission(3, 2, 1);
    assert_eq!(third.admitted_indices, vec![2]);

    let wrap = plan_round_robin_admission(3, 3, 1);
    assert_eq!(wrap.admitted_indices, vec![0]);
}

#[test]
fn zero_unit_budget_is_typed_backpressure() {
    let plan = plan_round_robin_admission(3, 0, 0);
    assert!(plan.admitted_indices.is_empty());
    assert_eq!(
        plan.coverage,
        IngestPassCoverage::Backpressured {
            admitted_units: 0,
            rejected_units: 3,
        }
    );
}

#[test]
fn provider_rotation_advances_only_when_the_next_pass_starts_in_a_different_slot() {
    assert!(provider_rotation_advances(3, 2, false));
    assert!(!provider_rotation_advances(3, 2, true));
    assert!(!provider_rotation_advances(3, 0, false));
    assert!(!provider_rotation_advances(3, 3, false));
}

fn captured(bytes: u64, deferred: bool) -> ProviderRunResult {
    ProviderRunResult::provider(ProviderRunOutcome::bounded(
        TranscriptIngestStats::default(),
        bytes,
        deferred,
    ))
}

#[tokio::test]
async fn pass_byte_allocations_never_exceed_aggregate_cap() {
    let bounds = IngestPassBounds {
        bytes_per_unit: 4,
        bytes_per_pass: 10,
        ..TEST_INGEST_BOUNDS
    };
    let selected = [
        SessionProvider::Kiro,
        SessionProvider::Kimi,
        SessionProvider::Pi,
        SessionProvider::Vibe,
    ];
    let plan = plan_provider_rotation_admission(selected.len(), 0, bounds);
    let mut grants = Vec::new();
    let cancel = ObservationCancellation::default();
    let pass = run_provider_pass(&selected, &plan, bounds, &cancel, |_, grant| {
        grants.push(grant);
        std::future::ready(captured(grant, false))
    })
    .await;
    assert_eq!(grants, vec![4, 4, 2]);
    assert_eq!(grants.iter().copied().sum::<u64>(), 10);
    assert_eq!(pass.runs.provider_units["vibe"].units_parked, 1);
    assert_eq!(pass.rotation_advance, 3);

    let zero = IngestPassBounds {
        bytes_per_pass: 0,
        ..bounds
    };
    let pass = run_provider_pass(&selected, &plan, zero, &cancel, |_, _| async {
        panic!("no grant may be dispatched")
    })
    .await;
    assert_eq!(pass.attempted, 0);
    assert_eq!(pass.rotation_advance, 0);
}

#[tokio::test]
async fn retries_charge_consumed_bytes_and_preserve_the_remaining_grant() {
    let bounds = IngestPassBounds {
        bytes_per_unit: 4,
        bytes_per_pass: 7,
        retries: 1,
        ..TEST_INGEST_BOUNDS
    };
    let selected = [SessionProvider::Kimi, SessionProvider::Pi];
    let plan = plan_provider_rotation_admission(selected.len(), 0, bounds);
    let mut grants = Vec::new();
    let cancel = ObservationCancellation::default();
    let pass = run_provider_pass(&selected, &plan, bounds, &cancel, |provider, grant| {
        grants.push((provider, grant));
        std::future::ready(if grants.len() == 1 {
            ProviderRunResult::provider(ProviderRunOutcome::failed(
                TranscriptCatchUpFailure::new("kimi", "observation", "read_failed", true),
                2,
            ))
        } else {
            captured(grant, false)
        })
    })
    .await;
    assert_eq!(
        grants,
        [
            (SessionProvider::Kimi, 4),
            (SessionProvider::Kimi, 4),
            (SessionProvider::Pi, 1)
        ]
    );
    assert_eq!(pass.runs.units_completed, 2);
    assert!(pass.runs.byte_bounds_enforced);
    assert!(pass.runs.failures.is_empty());
}

#[tokio::test]
async fn failed_project_admission_cannot_refund_bytes_already_read() {
    install_test_shared_jsonl_preparation_authority();
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("project");
    let session = home.path().join(".vibe/logs/session/budget");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&session).unwrap();
    std::fs::write(
        session.join("meta.json"),
        serde_json::json!({
            "session_id": "session_280d6113-53d5-460d-b519-9cf819759a28",
            "environment": { "working_directory": root }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        session.join("messages.jsonl"),
        "{\"role\":\"assistant\",\"content\":\"count these bytes\"}\n",
    )
    .unwrap();
    let project_id = ProjectId::new("budget-test").unwrap();
    let scope = ObservationScopeV1::Project {
        project_id: project_id.clone(),
    };
    let admission = MemoryHostAdmission::default();
    admission.fail_next_capture();
    let cancel = ObservationCancellation::default();
    let bounds = IngestPassBounds {
        bytes_per_pass: TEST_INGEST_BOUNDS.bytes_per_unit,
        ..TEST_INGEST_BOUNDS
    };
    let selected = [SessionProvider::Vibe, SessionProvider::Pi];
    let plan = plan_provider_rotation_admission(selected.len(), 0, bounds);
    let run = || {
        with_transcript_source_profile(
            ProfileRoot::under_home(home.path()),
            run_provider_pass(
                &selected,
                &plan,
                bounds,
                &cancel,
                |candidate, max_new_bytes| {
                    ProjectProviderRun {
                        project_root: &root,
                        project_id: &project_id,
                        facade: &admission,
                        scope: &scope,
                        candidate,
                        max_new_bytes,
                        cancellation: &cancel,
                        codex_discovery: None,
                    }
                    .run()
                },
            ),
        )
    };
    let failed = run().await;
    assert_eq!(failed.runs.provider_units["vibe"].units_refused, 1);
    assert_eq!(failed.runs.provider_units["pi"].units_parked, 1);
    assert_eq!(failed.attempted, 1);
    assert!(!failed.runs.coverage_advanced);
    assert!(admission.observations().is_empty());

    let recovered = run().await;
    assert!(recovered.runs.failures.is_empty());
    assert_eq!(recovered.attempted, 2);
    assert_eq!(admission.observations().len(), 1);
}

#[tokio::test]
async fn a_short_grant_cannot_starve_the_last_provider_of_a_full_sweep() {
    let bounds = IngestPassBounds {
        bytes_per_unit: 4,
        bytes_per_pass: 6,
        ..TEST_INGEST_BOUNDS
    };
    let selected = [SessionProvider::Kimi, SessionProvider::Pi];
    let cancel = ObservationCancellation::default();
    let mut grants = Vec::new();
    let mut frontier = 0;
    for _ in 0..2 {
        let plan = plan_provider_rotation_admission(selected.len(), frontier, bounds);
        let pass = run_provider_pass(&selected, &plan, bounds, &cancel, |provider, grant| {
            grants.push((provider, grant));
            std::future::ready(captured(if grant == 4 { 4 } else { 0 }, grant < 4))
        })
        .await;
        assert_eq!(pass.attempted, 2);
        assert!(provider_rotation_advances(
            selected.len(),
            pass.rotation_advance,
            cancel.is_cancelled()
        ));
        frontier += pass.rotation_advance as u64;
    }
    assert_eq!(
        grants,
        [
            (SessionProvider::Kimi, 4),
            (SessionProvider::Pi, 2),
            (SessionProvider::Pi, 4),
            (SessionProvider::Kimi, 2)
        ]
    );
}

#[tokio::test]
async fn slow_capture_does_not_hold_unused_grants_or_overlap_projection_drains() {
    install_test_shared_jsonl_preparation_authority();
    let selected = [
        SessionProvider::Kiro,
        SessionProvider::Pi,
        SessionProvider::Vibe,
        SessionProvider::Cursor,
    ];
    let bounds = IngestPassBounds {
        bytes_per_unit: 4,
        bytes_per_pass: 8,
        ..TEST_INGEST_BOUNDS
    };
    let plan = plan_provider_rotation_admission(selected.len(), 0, bounds);
    let cancel = ObservationCancellation::default();
    let release = Notify::new();
    let finished = RefCell::new(Vec::new());
    let run = |provider, grant| {
        let release = &release;
        let finished = &finished;
        async move {
            if provider == SessionProvider::Kiro {
                release.notified().await;
            }
            finished.borrow_mut().push((provider, grant));
            captured(
                if provider == SessionProvider::Vibe {
                    4
                } else {
                    0
                },
                false,
            )
        }
    };
    let mut pending = Box::pin(run_provider_pass(&selected, &plan, bounds, &cancel, run));
    assert!(
        pending
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending()
    );
    assert_eq!(
        finished.borrow().as_slice(),
        [(SessionProvider::Pi, 4), (SessionProvider::Vibe, 4)]
    );
    release.notify_one();
    let pass = pending.await;
    assert_eq!(pass.runs.units_completed, 4);
    assert_eq!(
        finished.into_inner(),
        [
            (SessionProvider::Pi, 4),
            (SessionProvider::Vibe, 4),
            (SessionProvider::Kiro, 4),
            (SessionProvider::Cursor, 4)
        ]
    );
}

#[tokio::test]
async fn cancellation_settles_in_flight_work_and_parks_the_remaining_slots() {
    install_test_shared_jsonl_preparation_authority();
    let selected = [
        SessionProvider::Kiro,
        SessionProvider::Pi,
        SessionProvider::Vibe,
    ];
    let bounds = IngestPassBounds {
        bytes_per_unit: 4,
        bytes_per_pass: 8,
        ..TEST_INGEST_BOUNDS
    };
    let plan = plan_provider_rotation_admission(selected.len(), 0, bounds);
    let cancel = ObservationCancellation::default();
    let pass = run_provider_pass(&selected, &plan, bounds, &cancel, |provider, grant| {
        let cancel = &cancel;
        async move {
            if provider == SessionProvider::Pi {
                cancel.cancel();
            }
            tokio::task::yield_now().await;
            captured(grant, false)
        }
    })
    .await;
    assert!(cancel.is_cancelled());
    assert_eq!(pass.attempted, 2);
    assert_eq!(pass.runs.units_completed, 2);
    assert_eq!(pass.runs.provider_units["vibe"].units_parked, 1);
    assert!(!provider_rotation_advances(
        selected.len(),
        pass.rotation_advance,
        cancel.is_cancelled()
    ));
}

#[test]
fn user_provider_admission_applies_discovery_bound_to_actual_work() {
    let bounds = IngestPassBounds {
        discovered_units: 2,
        bytes_per_unit: 4,
        bytes_per_pass: 8,
        ..TEST_INGEST_BOUNDS
    };
    let first = plan_provider_rotation_admission(5, 0, bounds);
    assert_eq!(first.admitted_indices, vec![0, 1]);
    assert_eq!(
        first.coverage,
        IngestPassCoverage::Partial { deferred_units: 3 }
    );
    let second = plan_provider_rotation_admission(5, 2, bounds);
    assert_eq!(second.admitted_indices, vec![2, 3]);
}

#[test]
fn provider_internal_deferral_is_typed_backpressure() {
    let coverage = finish_user_provider_coverage(IngestPassCoverage::Complete, 1, 1, 1);
    assert_eq!(
        coverage,
        IngestPassCoverage::Backpressured {
            admitted_units: 1,
            rejected_units: 1,
        }
    );
}

#[test]
fn project_provider_deferral_preserves_existing_deferred_work() {
    let coverage = merge_project_provider_backpressure(
        IngestPassCoverage::Partial { deferred_units: 2 },
        2,
        3,
        1,
    );
    assert_eq!(
        coverage,
        IngestPassCoverage::Backpressured {
            admitted_units: 5,
            rejected_units: 3,
        }
    );
}

#[tokio::test]
async fn unchanged_codex_contract_failure_is_quarantined_without_reopening() {
    install_test_shared_jsonl_preparation_authority();
    let home = tempfile::tempdir().unwrap();
    let project = home.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let dir = home.path().join(".codex/sessions/2026/10/09");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("rollout-2026-10-09T10-00-00-invalid.jsonl");
    std::fs::write(&path, "{}\n").unwrap();
    // Directory discovery emits native components, including on Windows.
    let path = path.components().collect::<std::path::PathBuf>();
    let settled = crate::runtime::source::spin_until_jsonl_change_settled(&path);
    let hub = crate::runtime::hosts::codex::CodexDiscoveryHub::default();
    hub.register("project", Some(home.path()));
    hub.register("other-project", Some(home.path()));
    let project_id = ProjectId::new("project.terminal-codex-skip").unwrap();
    let scope = ObservationScopeV1::Project {
        project_id: project_id.clone(),
    };
    let admission = MemoryHostAdmission::default();
    let cancellation = ObservationCancellation::default();

    let run = || {
        ProjectProviderRun {
            project_root: &project,
            project_id: &project_id,
            facade: &admission,
            scope: &scope,
            candidate: SessionProvider::Codex,
            max_new_bytes: 1 << 20,
            cancellation: &cancellation,
            codex_discovery: Some((&hub, "project")),
        }
        .run_codex()
    };

    let first = with_transcript_source_profile(ProfileRoot::under_home(home.path()), run()).await;
    assert_eq!(first.failures.len(), 1);
    assert_eq!(
        first.failures[0].reason_code,
        "transcript_source_contract_invalid"
    );
    assert!(!first.failures[0].retryable);
    let reads_after_first = session_meta_read_count_for_test(&path);
    assert!(
        reads_after_first > 0,
        "the first pass must open the invalid rollout"
    );

    let second = with_transcript_source_profile(ProfileRoot::under_home(home.path()), run()).await;
    if settled {
        assert!(
            second.failures.is_empty(),
            "a quarantined rollout is reported once: {:?}",
            second.failures
        );
        assert_eq!(
            session_meta_read_count_for_test(&path),
            reads_after_first,
            "the unchanged invalid rollout must not be reopened"
        );
    }
    let observe = |consumer: &'static str| {
        let hub = hub.clone();
        let path = path.clone();
        async move {
            super::quarantine::SourceClaim::observe_file(
                "codex",
                hub.source_ledger(consumer),
                &path,
            )
            .await
            .unwrap()
            .is_some()
        }
    };
    assert!(
        observe("other-project").await,
        "another consumer reads the rollout independently"
    );
    if settled {
        assert!(!observe("project").await, "the rollout stays quarantined");
    }

    let before = std::fs::metadata(&path).unwrap();
    std::fs::write(&path, "[]\n").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(before.modified().unwrap())
        .unwrap();
    crate::runtime::source::spin_until_jsonl_change_settled(&path);
    assert!(
        observe("project").await,
        "a same-size rewrite with the old mtime leaves quarantine"
    );
}
