//! Mandatory daemon journey over production startup authorities.

use std::collections::BTreeSet;
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tracedecay_agent_hosts::agents::context_scout::{
    ContextScoutDecisionV1, ContextScoutEvidenceEnvelopeExt, ContextScoutLimitsExt,
    ContextScoutSelectionInputV1, select_deterministic_context_scout,
};
use tracedecay_agent_hosts::agents::host_bundle::{
    HostKindV1, HostRegistrationRouteV1, stock_host_registration_evidence,
};
use tracedecay_contracts::context_scout::{
    ContextScoutAddressV1, ContextScoutCandidateV1, ContextScoutCategoryV1,
    ContextScoutDeliveryWindowV1, ContextScoutEvidenceEnvelopeV1, ContextScoutEvidenceSourceKindV1,
    ContextScoutEvidenceSourceReceiptV1, ContextScoutLimitsV1, ContextScoutRedactionReceiptV1,
};
use tracedecay_contracts::{
    AuthorityReceipt, CoverageCompleteness, CoverageDomainState, DisclosureClass, EvidenceCoverage,
    EvidenceDomain, FreshnessState, PolicyDecisionRef, ResolvedScope, RetrieverContributionState,
    TemporalState, feedback_surface_catalog_contribution,
};
use tracedecay_domain::NativeHostIdentityV1;
use tracedecay_domain::feedback::{FeedbackContentIdentityV1, FeedbackScopeV1};
use tracedecay_domain::{
    CodeGenerationId, ComponentVersion, RefId, RetrievalAnchorId, TemporalModeV1, UtcMicros,
};
use tracedecay_hooks::{
    HookConfigurationFileReaderV1, HookConfigurationReadOutcomeV1, HookConfigurationSubscriberV1,
    HookEventFamily, HookSpoolConfigV1, HookSpoolV1, NativeEnvelopeMaterialV1,
    decode_bound_native_hook_event, decode_native_hook_event, hook_configuration_path,
};
use tracedecay_project::project::TraceDecay;
use tracedecay_tool_catalog::BindingSurface;

use crate::common;

use tracedecay_domain::test_fixtures::id;

use tracedecay_domain::test_fixtures::digest;

fn scout_evidence(now: UtcMicros) -> ContextScoutEvidenceEnvelopeV1 {
    let scope = ResolvedScope::new(
        id("project.scout.acceptance"),
        id("repository.scout.acceptance"),
        id("worktree.scout.acceptance"),
        Some(id::<RefId>("refs/heads/main")),
    )
    .unwrap();
    let generation = id::<CodeGenerationId>("generation.scout.acceptance");
    ContextScoutEvidenceEnvelopeV1::claim(
        FeedbackScopeV1 {
            project_id: scope.project_id.clone(),
            repository_id: scope.repository_id.clone(),
            worktree_id: scope.worktree_id.clone(),
            branch_ref: "refs/heads/main".to_owned(),
            head_commit_id: id("commit.scout.acceptance"),
        },
        scope.clone(),
        FeedbackContentIdentityV1::SavedContent {
            generation_digest: digest('c'),
            file_digest: digest('d'),
        },
        generation.clone(),
        AuthorityReceipt {
            grant_id: id("grant.scout.acceptance"),
            grant_revision: 1,
            grant_digest: digest('a'),
            authorized_scope_digest: scope.scope_digest.clone(),
            disclosure: DisclosureClass::Evidence,
            policy: PolicyDecisionRef::new(
                "policy.scout.acceptance",
                1,
                digest('b'),
                ComponentVersion::new("policy.scout.acceptance.v1").unwrap(),
            )
            .unwrap(),
            revalidated_at: UtcMicros(now.0 - 1),
        },
        ContextScoutRedactionReceiptV1::MetadataOnly {
            disclosure: DisclosureClass::Evidence,
        },
        vec![ContextScoutEvidenceSourceReceiptV1 {
            source: ContextScoutEvidenceSourceKindV1::Code,
            contribution_state: RetrieverContributionState::Completed,
            temporal: TemporalState {
                requested_mode: TemporalModeV1::Current,
                requested_at: UtcMicros(now.0 - 1),
                resolved_at: now,
                source_generation: Some(generation),
                watermark_digest: Some(digest('e')),
                freshness: FreshnessState::Current,
                code_graph_freshness: None,
            },
            coverage: EvidenceCoverage {
                requested_domains: vec![EvidenceDomain::Diagnostic],
                visited: Some(1),
                eligible: Some(1),
                returned: 1,
                completeness: CoverageCompleteness::Complete,
                domains: vec![CoverageDomainState {
                    domain: EvidenceDomain::Diagnostic,
                    completeness: CoverageCompleteness::Complete,
                }],
            },
            anchors: vec![id::<RetrievalAnchorId>("anchor.scout.acceptance")],
        }],
        now,
    )
    .unwrap()
}

#[tokio::test]
async fn authentic_callback_to_all_delivery_surfaces() {
    let (environment, project) = common::IsolatedHome::new();
    std::fs::create_dir_all(project.join("src")).unwrap();
    std::fs::write(
        project.join("src/lib.rs"),
        "pub fn advisory_callback() {}\n",
    )
    .unwrap();
    TraceDecay::init_with_options(&project, environment.open_options())
        .await
        .expect("production project initialization");
    let project_runtime = TraceDecay::open_with_options(&project, environment.open_options())
        .await
        .expect("production project-open startup");

    let callback = include_bytes!(
        "../../../../crates/tracedecay-hooks/fixtures/host_events/claude/post_tool_use_write.json"
    );
    let decoded = decode_native_hook_event(NativeHostIdentityV1::ClaudeCode, callback)
        .expect("authentic callback");

    let layout = project_runtime.store_layout();
    let worktree_id = tracedecay_agent_hosts::hooks::hook_worktree_id_for_layout(
        &tracedecay::hook_runtime(tracedecay_runtime_core::config::ProfileRoot::new(
            project_runtime
                .profile_root()
                .expect("production project profile root"),
        )),
        layout,
    )
    .expect("production worktree identity");
    let subscriber = HookConfigurationSubscriberV1::new(HookConfigurationFileReaderV1::new(
        hook_configuration_path(
            &layout.data_root,
            worktree_id,
            NativeHostIdentityV1::ClaudeCode,
        ),
    ));
    let now = UtcMicros(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_micros()
            .try_into()
            .expect("microsecond clock"),
    );
    let HookConfigurationReadOutcomeV1::Bound(configuration) =
        subscriber.load_current(NativeHostIdentityV1::ClaudeCode, now)
    else {
        panic!("project-open must publish the Hook V2 binding");
    };
    let envelope = decode_bound_native_hook_event(
        NativeHostIdentityV1::ClaudeCode,
        callback,
        &configuration.binding,
        NativeEnvelopeMaterialV1 {
            event_id: [1; 16],
            protected_session_id: [2; 32],
            observed_at: now,
            tool_id: (decoded.family() == HookEventFamily::ToolLifecycle).then_some([3; 16]),
            effect_receipt_id: Some([4; 16]),
            file_id: (decoded.family() == HookEventFamily::SavedEdit).then_some([5; 16]),
            changed_range_count: 1,
        },
    )
    .expect("authentic callback binds to project-open Hook V2 scope");
    assert_eq!(envelope.event.family(), decoded.family());

    let spool_root = layout.data_root.join("advisory-hook-replay");
    let (mut spool, _) = HookSpoolV1::open(
        &spool_root,
        HookSpoolConfigV1::stock(NativeHostIdentityV1::ClaudeCode),
        now,
    )
    .expect("Hook V2 replay spool");
    let appended = spool
        .append(envelope, &configuration.binding, now)
        .expect("admitted callback persists for replay");
    let replay = spool
        .claim_replay_batches(UtcMicros(now.0 + 1), 1)
        .expect("Hook V2 replay claim");
    assert_eq!(replay.len(), 1);
    assert_eq!(replay[0].records[0].sequence, appended.sequence);

    let scout = select_deterministic_context_scout(
        &ContextScoutSelectionInputV1 {
            address: ContextScoutAddressV1 {
                profile_id: [1; 16],
                provider_id: [2; 16],
                protected_session_id: [3; 32],
                thread_id: [4; 16],
                turn_id: [5; 16],
                agent_id: [6; 16],
                logical_message_id: [7; 16],
                project_id: [8; 16],
            },
            input_watermark: [9; 32],
            configuration_revision: [10; 32],
            envelope_id: [11; 16],
            now,
            delivery_window: ContextScoutDeliveryWindowV1::Immediate,
            delivered_dedupe_keys: BTreeSet::new(),
            candidates: vec![ContextScoutCandidateV1 {
                dedupe_key: [12; 32],
                category: ContextScoutCategoryV1::Coordination,
                relevance_score: 10_000,
                suggestion_text: "Another active agent edited this file.".to_owned(),
                evidence: scout_evidence(now).into(),
                expires_at: UtcMicros(now.0 + 1_000_000),
            }],
        },
        ContextScoutLimitsV1::bounded_defaults(),
    )
    .expect("Scout production selector");
    assert!(matches!(scout, ContextScoutDecisionV1::Ready { .. }));

    let feedback = feedback_surface_catalog_contribution().expect("feedback surface catalog");
    let surfaces = feedback
        .bindings()
        .iter()
        .map(|binding| binding.surface())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        surfaces,
        BTreeSet::from([
            BindingSurface::Http,
            BindingSurface::Mcp,
            BindingSurface::Cli,
            BindingSurface::Dashboard,
        ]),
        "LSP feedback is an internal delivery projection, not a callable catalog binding"
    );

    let registrations = stock_host_registration_evidence(HostKindV1::ClaudeCode)
        .into_iter()
        .map(|evidence| evidence.route)
        .collect::<Vec<_>>();
    assert!(registrations.contains(&HostRegistrationRouteV1::Hook));
    assert!(registrations.contains(&HostRegistrationRouteV1::ClaudeConfiguredLanguageLsp));
    assert!(registrations.contains(&HostRegistrationRouteV1::Mcp));
    assert!(registrations.contains(&HostRegistrationRouteV1::Cli));
    let callable = BTreeSet::from([
        BindingSurface::Cli,
        BindingSurface::Mcp,
        BindingSurface::Http,
    ]);
    let mut dashboard_routed = callable.clone();
    dashboard_routed.insert(BindingSurface::Dashboard);
    for (operation, expected) in [
        ("feedback_diagnostics", &callable),
        ("feedback_get", &dashboard_routed),
        ("feedback_expand", &dashboard_routed),
        ("feedback_list", &dashboard_routed),
    ] {
        let bindings = feedback
            .bindings()
            .iter()
            .filter(|binding| binding.operation().as_str() == operation)
            .map(|binding| binding.surface())
            .collect::<BTreeSet<_>>();
        assert_eq!(
            &bindings, expected,
            "{operation} must bind exactly the surfaces that mount it"
        );
    }
}

#[tokio::test]
async fn exact_search_is_ready_within_the_startup_deadline() {
    const STARTUP_DEADLINE: Duration = Duration::from_secs(5);

    let (environment, project) = common::IsolatedHome::new();
    std::fs::create_dir_all(project.join("src")).unwrap();
    std::fs::write(
        project.join("src/lib.rs"),
        "pub fn exact_startup_probe() -> &'static str { \"exact\" }\n",
    )
    .unwrap();
    let git = std::process::Command::new(common::git_program())
        .args(["init", "--quiet", "--initial-branch=main"])
        .current_dir(&project)
        .output()
        .expect("initialize Git worktree");
    assert!(
        git.status.success(),
        "git init failed: {}",
        String::from_utf8_lossy(&git.stderr)
    );
    let _daemon = common::spawn_tracedecay_daemon(environment.home());
    let initialized = common::tracedecay_command_with_home(environment.home())
        .arg("init")
        .current_dir(&project)
        .stdin(Stdio::null())
        .output()
        .expect("initialize production project");
    assert!(
        initialized.status.success(),
        "project initialization failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&initialized.stdout),
        String::from_utf8_lossy(&initialized.stderr)
    );

    let deadline = std::time::Instant::now() + STARTUP_DEADLINE;
    loop {
        let output = common::tracedecay_command_with_home(environment.home())
            .args([
                "tool",
                "search",
                "--args",
                r#"{"query":"exact_startup_probe","limit":8}"#,
            ])
            .current_dir(&project)
            .stdin(Stdio::null())
            .output()
            .expect("run exact search through daemon");
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        if output.status.success() && stdout.contains("exact_startup_probe") {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "exact search did not become ready before the startup deadline:\nstdout:\n{stdout}\nstderr:\n{stderr}"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
}
