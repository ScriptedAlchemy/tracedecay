use super::*;
use std::time::Instant;
use tokio::time::Duration;
use tracedecay_domain::{ProjectId, RefId, RepositoryId, WorktreeId};

fn feedback_scope() -> FeedbackScopeV1 {
    FeedbackScopeV1 {
        project_id: ProjectId::new("project.advisory-owner").expect("project id"),
        repository_id: RepositoryId::new("repository.advisory-owner").expect("repository id"),
        worktree_id: WorktreeId::new("worktree.advisory-owner").expect("worktree id"),
        branch_ref: "refs/heads/main".to_owned(),
        head_commit_id: CommitId::new("a".repeat(40)).expect("commit id"),
    }
}

#[test]
fn followable_checkout_scope_follows_a_branch_switch_in_the_same_worktree() {
    let project = tempfile::tempdir().expect("project");
    let git = |args: &[&str]| {
        let output =
            std::process::Command::new(tracedecay_runtime_core::git::try_git_program().unwrap())
                .args([
                    "-c",
                    "user.name=TraceDecay",
                    "-c",
                    "user.email=test@tracedecay.dev",
                ])
                .args(args)
                .current_dir(project.path())
                .output()
                .expect("git command");
        assert!(output.status.success(), "{args:?}: {output:?}");
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q", "-b", "main"]);
    git(&["commit", "-q", "--allow-empty", "-m", "main"]);
    let project_id = ProjectId::new("project.scope-follow").expect("project");
    let repository_id = RepositoryId::new("repository.scope-follow").expect("repository");
    let worktree_id = WorktreeId::new("worktree.scope-follow").expect("worktree");
    let resolved = tracedecay_contracts::ResolvedScope::new(
        project_id,
        repository_id,
        worktree_id,
        Some(RefId::new("refs/heads/main").expect("ref")),
    )
    .expect("scope");

    let main = followable_checkout_scope_at(project.path(), &resolved).expect("main scope");
    assert_eq!(main.branch_ref, "refs/heads/main");
    assert_eq!(main.head_commit_id.as_str(), git(&["rev-parse", "HEAD"]));

    git(&["switch", "-q", "-c", "feature"]);
    git(&["commit", "-q", "--allow-empty", "-m", "feature"]);
    let feature = followable_checkout_scope_at(project.path(), &resolved).expect("feature scope");
    assert_eq!(feature.branch_ref, "refs/heads/feature");
    assert_eq!(feature.head_commit_id.as_str(), git(&["rev-parse", "HEAD"]));
}

#[test]
fn hook_notice_registration_is_released_with_the_published_owner() {
    let scope = feedback_scope();
    let resolved = tracedecay_contracts::ResolvedScope::new(
        scope.project_id.clone(),
        scope.repository_id.clone(),
        scope.worktree_id.clone(),
        Some(RefId::new(scope.branch_ref.clone()).expect("ref")),
    )
    .expect("scope");
    let (project, worktree) = tracedecay_agent_hosts::hooks::hook_scope_locators(&resolved);
    let first = AdvisoryHookNoticeQueueV1::new(scope.clone());
    assert!(register_advisory_hook_notice_queue(
        project, worktree, &first
    ));
    let registration = AdvisoryHookNoticeRegistrationV1 {
        hook_project_id: project,
        hook_worktree_id: worktree,
        hook_notices: first,
    };
    let conflicting = AdvisoryHookNoticeQueueV1::new(scope);
    assert!(!register_advisory_hook_notice_queue(
        project,
        worktree,
        &conflicting
    ));

    drop(registration);

    assert!(register_advisory_hook_notice_queue(
        project,
        worktree,
        &conflicting
    ));
    assert!(unregister_advisory_hook_notice_queue(
        project,
        worktree,
        &conflicting
    ));
}

fn hook_binding(
    host: tracedecay_domain::NativeHostIdentityV1,
) -> tracedecay_hooks::HookScopeBindingV1 {
    let capabilities = [
        tracedecay_hooks::HookEventFamily::SessionBoundary,
        tracedecay_hooks::HookEventFamily::PromptBoundary,
        tracedecay_hooks::HookEventFamily::ToolLifecycle,
        tracedecay_hooks::HookEventFamily::SavedEdit,
        tracedecay_hooks::HookEventFamily::TestLifecycle,
    ]
    .into_iter()
    .map(|family| tracedecay_hooks::HookCapabilityV1 {
        family,
        support: tracedecay_hooks::stock_event_support(host, family),
    })
    .collect();
    tracedecay_hooks::HookScopeBindingV1 {
        host,
        project_id: [1; 16],
        repository_id: [2; 16],
        worktree_id: [3; 16],
        worktree_epoch: 1,
        binding_token: [4; 32],
        capabilities,
    }
}

#[test]
fn hook_notice_dispatch_requires_a_live_daemon_binding() {
    let root = tempfile::tempdir().expect("hook config root");
    let published_at = UtcMicros(1_000_000);
    assert!(
        advisory_hook_notice_dispatch(root.path(), [3; 16], published_at).is_none(),
        "an unpublished binding set must stay typed unbound"
    );

    let host = tracedecay_domain::NativeHostIdentityV1::ClaudeCode;
    let expires_at = UtcMicros(published_at.0 + 60_000_000);
    tracedecay_hooks::HookConfigurationPublisherV1::new(
        tracedecay_hooks::HookConfigurationFileWriterV1::new(hook_configuration_path(
            root.path(),
            [3; 16],
            host,
        )),
    )
    .publish(tracedecay_hooks::HookConfigurationSnapshotV1 {
        schema_version: tracedecay_hooks::HOOK_CONFIGURATION_SCHEMA_VERSION,
        revision: 7,
        published_at,
        expires_at,
        binding: hook_binding(host),
    })
    .expect("published hook binding");

    let (kind, rollback) =
        advisory_hook_notice_dispatch(root.path(), [3; 16], UtcMicros(published_at.0 + 1))
            .expect("live binding authorizes hook notice dispatch");
    assert_eq!(kind, HostKindV1::ClaudeCode);
    assert_eq!(rollback.configuration_revision, 7);

    assert!(
        advisory_hook_notice_dispatch(root.path(), [3; 16], expires_at).is_none(),
        "an expired binding is not a live delivery authority"
    );
}

#[test]
fn advisory_deadline_outside_monotonic_horizon_is_typed() {
    let Err(problem) =
        model::advisory_monotonic_deadline_from_remaining(Instant::now(), Duration::MAX)
    else {
        panic!("far-future deadline must not overflow Instant");
    };

    assert!(matches!(
        problem,
        ApplicationProblem::InvalidRequest {
            diagnostic: SafeDiagnostic { ref code, .. },
            ..
        } if code == "feedback.advisory-cycle.deadline"
    ));
}

fn stop_boundary_file(
    path: &str,
    language: Option<&str>,
) -> tracedecay_domain::SanitizedCodeFileV1 {
    use tracedecay_domain::test_fixtures::{id, repeated_sha256_text};
    tracedecay_domain::SanitizedCodeFileV1 {
        file_occurrence_id: id(&format!("file.{path}")),
        logical_path: path.to_owned(),
        language: language.map(id),
        content_digest: id(&repeated_sha256_text('a')),
        disposition: if language.is_some() {
            tracedecay_domain::SnapshotFileDispositionV1::Present
        } else {
            tracedecay_domain::SnapshotFileDispositionV1::UnsupportedLanguage
        },
    }
}

fn stop_boundary_diagnostic(
    path: &str,
    content: char,
    severity: tracedecay_domain::DiagnosticSeverityV1,
) -> tracedecay_domain::GenerationDiagnosticV1 {
    use tracedecay_domain::test_fixtures::{id, repeated_sha256_text};
    let mut diagnostic = tracedecay_domain::GenerationDiagnosticV1 {
        diagnostic_anchor: id(&format!("anchor.{path}.{severity:?}")),
        generation_id: id("generation.fixture"),
        repository: id("repository.advisory-owner"),
        worktree: Some(id("worktree.advisory-owner")),
        reference: None,
        source_revision: None,
        file_occurrence_id: id(&format!("file.{path}")),
        content_digest: id(&repeated_sha256_text(content)),
        span: tracedecay_domain::SourceSpan {
            start_byte: 0,
            end_byte: 1,
        },
        symbol_occurrence_id: None,
        code: "TS2322".to_owned(),
        severity,
        message: "type mismatch".to_owned(),
        message_digest: id(&repeated_sha256_text('0')),
        provenance: tracedecay_domain::DiagnosticProvenanceV1 {
            producer_kind: tracedecay_domain::DiagnosticProducerKindV1::UpstreamCompiler,
            producer: id("producer.tsc"),
            analyzer_revision: id("analyzer.v1"),
            configuration_revision: id("config.v1"),
            sanitization_receipt: None,
        },
        evidence_class: tracedecay_domain::DiagnosticEvidenceClassV1::ProducerReported,
        collected_at: UtcMicros(1_700_000_000_000_000),
        state: tracedecay_domain::DiagnosticRecordStateV1::Current,
    };
    diagnostic.message_digest = diagnostic.compute_message_digest().expect("message digest");
    diagnostic
}

#[test]
fn stop_boundary_runs_over_the_first_analyzable_document_of_a_clean_checkout() {
    let files = [
        stop_boundary_file("src/main.rs", Some("rust")),
        stop_boundary_file(".gitignore", None),
        stop_boundary_file("deploy.conf", None),
        stop_boundary_file("src/lib.rs", Some("rust")),
    ];

    assert_eq!(stop_boundary_document(&files, &[]), Some("src/lib.rs"));
    assert_eq!(stop_boundary_document(&files[1..3], &[]), None);
}

/// Stored diagnostics are read per document, so a stop boundary pinned to the
/// first sorted path never reported a type error in any later file.
#[test]
fn stop_boundary_runs_over_the_document_with_the_most_severe_diagnostic() {
    use tracedecay_domain::DiagnosticSeverityV1::{Error, Warning};
    let files = [
        stop_boundary_file("index.ts", Some("typescript")),
        stop_boundary_file("src/broken.ts", Some("typescript")),
        stop_boundary_file("src/noisy.ts", Some("typescript")),
        stop_boundary_file(".gitignore", None),
    ];

    assert_eq!(
        stop_boundary_document(
            &files,
            &[stop_boundary_diagnostic("src/noisy.ts", 'a', Warning)]
        ),
        Some("src/noisy.ts")
    );
    assert_eq!(
        stop_boundary_document(
            &files,
            &[
                stop_boundary_diagnostic("src/noisy.ts", 'a', Warning),
                stop_boundary_diagnostic("src/broken.ts", 'a', Warning),
                stop_boundary_diagnostic("src/broken.ts", 'a', Error),
            ]
        ),
        Some("src/broken.ts")
    );
    // A diagnostic for other content than the sealed file, or for a file no
    // analyzer supports, cannot form this generation's request.
    assert_eq!(
        stop_boundary_document(
            &files,
            &[
                stop_boundary_diagnostic("src/broken.ts", 'b', Error),
                stop_boundary_diagnostic(".gitignore", 'a', Error),
            ]
        ),
        Some("index.ts")
    );
}

#[test]
fn intent_work_distinguishes_evaluation_refusal_from_unavailable_evidence() {
    use ContextScoutIntentPassOutcomeV1 as Pass;
    use ContextScoutSuppressionV1 as Suppression;
    use HookOrchestrationWorkOutcomeV1::{Completed, RetryableFailure};

    for outcome in [Pass::Disabled, Pass::ProviderUnsupported, Pass::NoCandidate] {
        assert_eq!(intent_pass_work_outcome(&outcome), Completed);
    }
    for outcome in [
        Pass::CodeGenerationUnavailable,
        Pass::AddressUnavailable,
        Pass::WindowUnavailable,
        Pass::WindowEmpty,
        Pass::WindowStale,
        Pass::Cancelled,
        Pass::Unavailable,
    ] {
        assert_eq!(intent_pass_work_outcome(&outcome), RetryableFailure);
    }
    for reason in [
        Suppression::Disabled,
        Suppression::Paused,
        Suppression::QuietOrUnreceptive,
        Suppression::Duplicate,
        Suppression::PendingSibling,
        Suppression::NoEligibleCandidate,
    ] {
        assert_eq!(
            intent_pass_work_outcome(&Pass::Suppressed { reason }),
            Completed
        );
    }
    for reason in [
        Suppression::DirtyOverlay,
        Suppression::Expired,
        Suppression::EvidenceUnavailable,
        Suppression::EvidenceStale,
        Suppression::EvidencePartial,
        Suppression::Cancelled,
        Suppression::ModelOutputInvalid,
    ] {
        assert_eq!(
            intent_pass_work_outcome(&Pass::Suppressed { reason }),
            RetryableFailure
        );
    }
}
