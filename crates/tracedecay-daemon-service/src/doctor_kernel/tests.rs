//! Daemon-owned Doctor signal-mapper and composition tests.
//!
//! Read mappers and [`DaemonRuntimeHealthSignalV1`] live in
//! `tracedecay-contracts::doctor`. Composition from resolved kernel reads is
//! owned here at the composition root.

use tracedecay_agent_hosts::agents::host_bundle::{
    HostBundleComponentDoctorResultV1, HostBundleComponentDoctorStateV1, HostBundleDoctorReportV1,
    HostBundleRegistrationStateV1, HostComponentV1, HostKindV1,
};
use tracedecay_contracts::ConfigurationAuthorityReadV1;
use tracedecay_contracts::doctor::{
    DoctorCoverageCompletenessV1, HostComponentDriftV1, HostConformanceV1, HostIntegrationReadV1,
    IngestRefusalV1, LanguageServerAnalyzerStateV1, LanguageServerReadV1, LanguageServerStateV1,
    ObservabilityReadV1, ObservabilityStateV1, host_integration_finding,
};
use tracedecay_graph_db::GraphDbCorruptionCensusV1;
use tracedecay_runtime_core::db::{Database, DatabaseAuthority, TestDatabaseRuntimeMode};
use tracedecay_rusqlite_runtime::repository::GRAPH_PUBLICATION_SCHEMA_V1;

use super::*;

#[tokio::test]
async fn sealed_journal_liveness_and_retirement_preserve_projection_identity() {
    tracedecay_global_db::register_registered_schema_installer();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("graph.db");
    let authority =
        DatabaseAuthority::acquire_test(&path, "doctor sealed journal fixture").unwrap();
    let (database, _) =
        Database::publish_test_runtime(&path, &authority, TestDatabaseRuntimeMode::Initialize)
            .await
            .unwrap();
    database
        .execute_write_batch(
            "install graph publication schema",
            GRAPH_PUBLICATION_SCHEMA_V1,
        )
        .await
        .unwrap();
    let shard = serde_json::to_string(&database.registered_binding().shard_id).unwrap();
    let mut foreign = database.registered_binding().shard_id.clone();
    foreign.profile_id = tracedecay_domain::UserProfileId::new("profile.foreign").unwrap();
    let foreign = serde_json::to_string(&foreign).unwrap();
    let digest = format!("sha256:{}", "0".repeat(64));
    for (sequence, owner, namespace, projection, generation) in [
        (1_i64, &shard, "project", "code", "generation:shared"),
        (2, &shard, "project", "sessions", "generation:shared"),
        (3, &shard, "project", "sessions", "generation:current"),
        (4, &shard, "other-project", "code", "generation:shared"),
        (5, &shard, "other-project", "code", "generation:current"),
        (6, &foreign, "project", "sessions", "generation:shared"),
    ] {
        database
            .execute_write(
                "publish graph journal fixture",
                "INSERT INTO graph_publication_replay_v1
                 (sequence, shard_id, namespace, projection, generation, idempotency_key,
                  input_digest, dependency_generation_closure_digest, direct_dependency_bytes,
                  expected_recovered_digest, canonical_replay_source_digest, canonical_replay_source)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, 2, ?7, ?7, X'7b7d')",
                (sequence, owner.as_str(), namespace, projection, generation,
                 format!("publication:{sequence}"), digest.as_str()),
            )
            .await
            .unwrap();
    }
    for sequence in [1_i64, 3, 5, 6] {
        database
            .execute_write(
                "install graph journal head",
                "INSERT INTO graph_verified_heads_v1
                 (shard_id, namespace, projection, replay_sequence, recovered_digest)
                 SELECT shard_id, namespace, projection, sequence, expected_recovered_digest
                 FROM graph_publication_replay_v1 WHERE sequence = ?1",
                (sequence,),
            )
            .await
            .unwrap();
    }
    database
        .execute_write(
            "retain exact graph dependency",
            "INSERT INTO graph_publication_replay_dependencies_v1
             (owner_replay_sequence, ordinal, dependency_replay_sequence,
              shard_id, namespace, projection, generation)
             SELECT 3, 0, sequence, shard_id, namespace, projection, generation
             FROM graph_publication_replay_v1 WHERE sequence = 1",
            (),
        )
        .await
        .unwrap();
    let identity = |namespace: &str, projection: &str, generation: &str| {
        (
            GraphProjectionIdentity::new(
                GraphNamespace::new(namespace).unwrap(),
                GraphProjectionId::new(projection).unwrap(),
            ),
            GraphGenerationId::new(generation).unwrap(),
        )
    };
    let mut expected = BTreeSet::from([
        identity("project", "code", "generation:shared"),
        identity("project", "sessions", "generation:current"),
        identity("other-project", "code", "generation:current"),
    ]);
    assert_eq!(
        live_sealed_generations(&database).await,
        Some(expected.clone())
    );
    assert_eq!(deferred_native_retirements(&database).await, Some(2));

    database
        .execute_write(
            "retain one superseded projection as a dependency",
            "INSERT INTO graph_publication_replay_dependencies_v1
             (owner_replay_sequence, ordinal, dependency_replay_sequence,
              shard_id, namespace, projection, generation)
             SELECT 3, 1, sequence, shard_id, namespace, projection, generation
             FROM graph_publication_replay_v1 WHERE sequence = 4",
            (),
        )
        .await
        .unwrap();
    expected.insert(identity("other-project", "code", "generation:shared"));
    assert_eq!(live_sealed_generations(&database).await, Some(expected));
    assert_eq!(deferred_native_retirements(&database).await, Some(1));
    assert_eq!(
        database
            .query_scalar_i64(
                "preserved replays",
                "SELECT COUNT(*) FROM graph_publication_replay_v1"
            )
            .await
            .unwrap(),
        6,
    );
}

#[test]
fn configuration_read_from_pin_absent_on_cold_cache() {
    let missing: Result<tracedecay_configuration::config::PinnedRuntimeConfiguration, &str> =
        Err("cold cache");
    assert_eq!(
        configuration_read_from_pin(&missing),
        ConfigurationAuthorityReadV1::Absent
    );
}

#[test]
fn graph_corruption_names_the_retained_stores_and_operator_repair() {
    let profile = Path::new("profile");
    let read = graph_corruption_read(
        Ok(GraphDbCorruptionCensusV1 {
            total: 2,
            sampled_paths: vec![
                profile.join("projects/proj_first/tracedecay.grafeo"),
                profile.join("projects/proj_second/sessions.grafeo"),
            ],
        }),
        profile,
    );
    let DoctorStorageFamilyReadV1::Corrupt { detail } = read else {
        panic!("retained corruption must be a typed corrupt storage read");
    };
    assert!(detail.contains("2 graph containers"));
    assert!(detail.contains("0 paths omitted"));
    assert!(detail.contains("proj_first"));
    assert!(detail.contains("proj_second"));
    assert!(detail.contains("move the medium"));
    assert!(detail.contains("canonical replay authorities"));
    assert!(!detail.contains("profile/"));
}

#[test]
fn graph_corruption_absence_and_unavailable_authority_are_distinct() {
    let profile = Path::new("profile");
    assert_eq!(
        graph_corruption_read(Ok(GraphDbCorruptionCensusV1::default()), profile),
        DoctorStorageFamilyReadV1::Absent,
    );
    assert!(matches!(
        graph_corruption_read(
            Err(tracedecay_graph_db::GraphDbError::unavailable("registry lock is poisoned")),
            profile,
        ),
        DoctorStorageFamilyReadV1::Unavailable { detail }
            if detail.contains("registry lock is poisoned"),
    ));
}

#[tokio::test]
async fn graph_corruption_report_preserves_counts_and_repair_with_long_paths() {
    use tracedecay_contracts::ResolvedScope;
    use tracedecay_contracts::doctor::{DoctorEvidenceStateV1, DoctorFindingFamilyV1};
    use tracedecay_domain::{ProjectId, RepositoryId, WorktreeId};

    struct StorageRead(DoctorStorageFamilyReadV1);
    impl StorageDoctorPort for StorageRead {
        fn storage_findings<'a>(
            &'a self,
            _context: &'a RequestContext,
        ) -> DoctorSourceFuture<'a, DoctorStorageFamilyReadV1> {
            Box::pin(async move { self.0.clone() })
        }
    }

    let context = doctor_report_request_context(
        ResolvedScope::new(
            ProjectId::new("project.corruption-report").unwrap(),
            RepositoryId::new("repository.corruption-report").unwrap(),
            WorktreeId::new("worktree.corruption-report").unwrap(),
            None,
        )
        .unwrap(),
    )
    .unwrap();
    let profile = Path::new("profile");
    let long_path = profile.join(format!("projects/proj_{}/graph.grafeo", "界".repeat(100)));
    let short_paths = (0..3)
        .map(|index| profile.join(format!("projects/proj_{index}/graph.grafeo")))
        .collect::<Vec<_>>();
    for (census, omitted) in [
        (
            GraphDbCorruptionCensusV1 {
                total: 7,
                sampled_paths: std::iter::once(long_path.clone())
                    .chain(short_paths)
                    .collect(),
            },
            4,
        ),
        (
            GraphDbCorruptionCensusV1 {
                total: 1,
                sampled_paths: vec![long_path],
            },
            1,
        ),
    ] {
        let total = census.total;
        let read = graph_corruption_read(Ok(census), profile);
        let DoctorStorageFamilyReadV1::Corrupt { detail } = &read else {
            panic!("retained corruption must remain a corrupt read");
        };
        assert!(detail.len() <= 320);
        assert!(detail.contains(&format!("{total} graph containers")));
        assert!(detail.contains(&format!("{omitted} paths omitted")));
        assert!(detail.contains("move the medium or rebuild from canonical replay authorities"));
        if total == 7 {
            for index in 0..3 {
                assert!(detail.contains(&format!("projects/proj_{index}/graph.grafeo")));
            }
        }
        let source = StorageRead(read.clone());
        let report = DoctorReportComposerV1::new()
            .with_storage(&source)
            .compose(&context)
            .await
            .unwrap();
        let finding = report
            .findings()
            .find(|finding| finding.family() == DoctorFindingFamilyV1::Storage)
            .unwrap();
        assert_eq!(finding.state(), DoctorEvidenceStateV1::Degraded);
        assert!(finding.coverage().statement().ends_with(detail.as_str()));
        assert!(!report.is_healthy_complete());
    }
}

async fn audit_verdict(database: &tracedecay_runtime_core::db::Database) -> Option<bool> {
    tracedecay_global_db::schema_stages::audit_observation_authority(
        database,
        tracedecay_global_db::schema_stages::OBSERVATION_AUTHORITY_AUDIT_BUDGET,
    )
    .await
    .verdict()
}

/// The daemon-side Doctor reader must observe the exhaustive
/// observation-authority invariant pass itself. Without a producer the signal
/// is permanently not-run, which downgrades every `StorageRuntime` finding to
/// partial coverage and makes Doctor report unavailable audit data for a
/// perfectly healthy store.
#[tokio::test]
async fn observation_authority_audit_observes_the_real_invariant_pass() {
    let directory = tempfile::TempDir::new().expect("authority audit fixture root");
    let uninitialized_path = directory.path().join("uninitialized.db");
    let database_path = directory.path().join("registry.db");
    tracedecay_global_db::register_registered_schema_installer();
    let uninitialized_authority = tracedecay_runtime_core::db::DatabaseAuthority::acquire_test(
        &uninitialized_path,
        "doctor uninitialized authority audit fixture",
    )
    .expect("doctor authority audit database authority");
    let (uninitialized, _) = tracedecay_runtime_core::db::Database::publish_test_runtime(
        &uninitialized_path,
        &uninitialized_authority,
        tracedecay_runtime_core::db::TestDatabaseRuntimeMode::Initialize,
    )
    .await
    .expect("open uninitialized doctor audit fixture");

    assert!(
        audit_verdict(&uninitialized).await == Some(false),
        "a store without the registered authority schema must fail the audit it ran"
    );
    drop(uninitialized);

    let authority = tracedecay_runtime_core::db::DatabaseAuthority::acquire_test(
        &database_path,
        "doctor registered authority audit fixture",
    )
    .expect("doctor registered audit database authority");
    let (database, _) = tracedecay_runtime_core::db::Database::publish_registered_test_runtime(
        &database_path,
        &authority,
        tracedecay_runtime_core::db::TestDatabaseRuntimeMode::Initialize,
        tracedecay_runtime_core::db::TestDatabaseRuntimeScope::ProfileSessions,
    )
    .await
    .expect("install the registered authority schema");

    assert!(
        audit_verdict(&database).await == Some(true),
        "a converged registered authority must report a passing audit rather than \
         unavailable audit data"
    );
}

#[test]
fn receipt_and_checked_in_host_evidence_feed_canonical_host_truth() {
    let checked_in = HostBundleDoctorReportV1::default();
    assert_eq!(
        host_integration_read_from_report(&checked_in),
        HostIntegrationReadV1::Absent
    );

    // A beta.66 profile: one Codex artifact's bytes moved while its
    // registration and every other component stay current.
    let component =
        |host, component, state, repair_action: &str| HostBundleComponentDoctorResultV1 {
            receipt_path: std::path::PathBuf::from("receipt.fixture.json"),
            host: Some(host),
            component: Some(component),
            state,
            registration: Some(HostBundleRegistrationStateV1::Current),
            artifacts: Vec::new(),
            repair_action: repair_action.to_owned(),
        };
    let mut drifted = checked_in;
    drifted.components = vec![
        component(
            HostKindV1::ClaudeCode,
            HostComponentV1::Core,
            HostBundleComponentDoctorStateV1::Current,
            "none",
        ),
        component(
            HostKindV1::Codex,
            HostComponentV1::ContextMcp,
            HostBundleComponentDoctorStateV1::Drifted,
            "run `tracedecay reinstall --component context-mcp` (refreshes tracedecay-owned files)",
        ),
    ];
    let read = host_integration_read_from_report(&drifted);
    assert_eq!(
        read,
        HostIntegrationReadV1::Observed {
            conformance: HostConformanceV1::Drifted(vec![HostComponentDriftV1 {
                component: "codex/context-mcp".to_owned(),
                remedy: "run `tracedecay reinstall --component context-mcp` (refreshes \
                         tracedecay-owned files)"
                    .to_owned(),
            }]),
            coverage: DoctorCoverageCompletenessV1::Complete,
        }
    );
    let finding = host_integration_finding(&read).unwrap();
    assert_eq!(
        finding.coverage().statement(),
        "codex/context-mcp has drifted from its installed shape; run `tracedecay reinstall \
         --component context-mcp` (refreshes tracedecay-owned files)",
        "a drift finding names the drifted component and its remedy"
    );
}

fn engine_status(
    language: &str,
    command: &str,
    state: tracedecay_lsp::analyzer::broker::EngineState,
    install: &str,
    active: bool,
) -> tracedecay_lsp::analyzer::broker::ResolvedEngineStatus {
    tracedecay_lsp::analyzer::broker::ResolvedEngineStatus {
        status: tracedecay_lsp::analyzer::broker::EngineStatus {
            language: language.to_owned(),
            language_id: language.to_owned(),
            command: command.to_owned(),
            default_command: command.to_owned(),
            args: Vec::new(),
            enabled: true,
            state,
            install_options: vec![tracedecay_lsp::analyzer::adapters::LspInstallOption {
                label: "npm".to_owned(),
                command: install.to_owned(),
                notes: None,
            }],
            last_error: None,
            last_diagnostic_update: None,
        },
        active,
        executable_found: state != tracedecay_lsp::analyzer::broker::EngineState::Unavailable,
    }
}

/// The Doctor read is the broker's own view: the aggregate grades only
/// project-active analyzers, and a degraded finding names the exact
/// executable and its install step instead of "at least one analyzer".
#[test]
fn language_server_engine_statuses_name_the_missing_active_analyzer() {
    use tracedecay_lsp::analyzer::broker::EngineState;

    assert_eq!(
        language_server_read_from_engine_statuses([]),
        LanguageServerReadV1::Absent {
            analyzers: Vec::new()
        }
    );
    // Only inactive languages: nothing is graded, but the daemon's view of
    // the inactive analyzer is still carried for `lsp servers`.
    let inactive_only = language_server_read_from_engine_statuses([engine_status(
        "go",
        "gopls",
        EngineState::Unavailable,
        "go install gopls",
        false,
    )]);
    assert!(matches!(
        &inactive_only,
        LanguageServerReadV1::Absent { analyzers }
            if analyzers.len() == 1
                && analyzers[0].state == LanguageServerAnalyzerStateV1::Inactive
                && !analyzers[0].executable_found
    ));

    let read = language_server_read_from_engine_statuses([
        engine_status(
            "rust",
            "rust-analyzer",
            EngineState::Ready,
            "rustup component add rust-analyzer",
            true,
        ),
        engine_status(
            "typescript",
            "typescript-language-server",
            EngineState::Unavailable,
            "npm install -g typescript typescript-language-server",
            true,
        ),
        // A disabled override outlives the language leaving the project; it
        // must not grade the project as degraded.
        engine_status(
            "go",
            "gopls",
            EngineState::Disabled,
            "go install gopls",
            false,
        ),
    ]);
    let LanguageServerReadV1::Observed {
        state,
        coverage,
        analyzers,
    } = &read
    else {
        panic!("active analyzers must be observed: {read:?}");
    };
    assert_eq!(*state, LanguageServerStateV1::Unavailable);
    assert_eq!(*coverage, DoctorCoverageCompletenessV1::Complete);
    assert_eq!(
        analyzers
            .iter()
            .map(|analyzer| (analyzer.language.as_str(), analyzer.state))
            .collect::<Vec<_>>(),
        vec![
            ("rust", LanguageServerAnalyzerStateV1::Ready),
            ("typescript", LanguageServerAnalyzerStateV1::Unavailable),
            ("go", LanguageServerAnalyzerStateV1::Inactive),
        ]
    );

    let finding = tracedecay_contracts::doctor::language_server_finding(&read).expect("finding");
    let statement = finding.coverage().statement();
    assert!(
        statement.contains("typescript (typescript-language-server; install: npm install -g typescript typescript-language-server)"),
        "{statement}"
    );
    assert!(!statement.contains("gopls"), "{statement}");
    assert!(!statement.contains("rust-analyzer"), "{statement}");
}

#[test]
fn empty_observation_projection_is_absent() {
    let model =
        tracedecay_application::feedback::observations::FeedbackObservationReadModelV1::project(&[])
            .expect("empty projection");
    assert_eq!(
        observability_read_from_model(Ok(model)),
        ObservabilityReadV1::Absent
    );
}

#[test]
fn retained_or_unreported_observation_history_is_not_absent() {
    let model =
        tracedecay_application::feedback::observations::FeedbackObservationReadModelV1::project_with_accounting(
            &[],
            1,
            0,
        )
        .expect("retained projection");
    assert_eq!(
        observability_read_from_model(Ok(model)),
        ObservabilityReadV1::Observed {
            state: ObservabilityStateV1::Current,
            total_count: 0,
            last_observed_at_micros: None,
            coverage: DoctorCoverageCompletenessV1::Partial,
        }
    );

    let unknown =
        tracedecay_application::feedback::observations::FeedbackObservationReadModelV1::project_with_accounting(
            &[],
            0,
            1,
        )
        .expect("unknown projection");
    assert_eq!(
        observability_read_from_model(Ok(unknown)),
        ObservabilityReadV1::Observed {
            state: ObservabilityStateV1::Current,
            total_count: 0,
            last_observed_at_micros: None,
            coverage: DoctorCoverageCompletenessV1::Unknown,
        }
    );

    let mut active =
        tracedecay_application::feedback::observations::FeedbackObservationReadModelV1::project(&[])
            .expect("active empty projection");
    active.coverage = tracedecay_contracts::feedback::observations::FeedbackCoverageV1::Known;
    active.watermark.producer_boot_id =
        Some(tracedecay_domain::canonical_sha256(&"active-observation-boot").unwrap());
    assert_eq!(
        observability_read_from_model(Ok(active)),
        ObservabilityReadV1::Observed {
            state: ObservabilityStateV1::Current,
            total_count: 0,
            last_observed_at_micros: None,
            coverage: DoctorCoverageCompletenessV1::Complete,
        }
    );
}
#[tokio::test]
async fn composed_report_carries_real_states_and_enumerates_coverage() {
    use std::collections::BTreeSet;

    use tracedecay_contracts::doctor::{
        AdvisoryFeedbackReadV1, CodeIndexMountReadV1, CodeIndexMountStateV1,
        ConfigurationAuthorityReadV1, ConfigurationDriftV1, DoctorCoverageCompletenessV1,
        DoctorCoverageStatementV1, DoctorEvidenceRefV1, DoctorEvidenceReferenceV1,
        DoctorEvidenceStateV1, DoctorFamilyConsultationV1, DoctorFamilyCoverageV1,
        DoctorFamilyUnavailableReasonV1, DoctorFindingFamilyV1, DoctorFindingV1,
        DoctorKernelInputsV1, DoctorStorageFamilyReadV1, DoctorStorageFindingKindV1,
        DoctorStorageFindingV1, OperationalAuditReadV1, ProfileAuthorityReadV1,
        RemoteOperationalReadV1,
    };
    use tracedecay_contracts::{
        CancellationContext, CapabilityGrantId, CapabilityGrantSnapshot, Deadline, DisclosureClass,
        RequestContext, RequestId, ResolvedScope,
    };
    use tracedecay_domain::{
        ActorId, ManifestDigest, ProjectId, RepositoryId, UtcMicros, WorktreeId,
    };
    use tracedecay_tool_catalog::{CapabilityId, UseCaseId};

    let actor = ActorId::new("actor.doctor-kernel-compose-test").unwrap();
    let scope = ResolvedScope::new(
        ProjectId::new("project.doctor-kernel-compose-test").unwrap(),
        RepositoryId::new("repository.doctor-kernel-compose-test").unwrap(),
        WorktreeId::new("worktree.doctor-kernel-compose-test").unwrap(),
        None,
    )
    .unwrap();
    let capability = CapabilityId::new("capability.doctor-kernel-compose-test").unwrap();
    let use_case = UseCaseId::new("use-case.doctor-kernel-compose-test").unwrap();
    let grant = CapabilityGrantSnapshot::new(
        CapabilityGrantId::new("grant.doctor-kernel-compose-test").unwrap(),
        1,
        ManifestDigest::new(format!("sha256:{}", "11".repeat(32))).unwrap(),
        actor.clone(),
        UtcMicros(1),
        UtcMicros(10_000),
        scope.clone(),
        BTreeSet::from([capability]),
        BTreeSet::from([use_case]),
        DisclosureClass::Evidence,
    )
    .unwrap();
    let ctx = RequestContext::new(
        actor,
        scope,
        grant,
        RequestId::new("request.doctor-kernel-compose-test").unwrap(),
        Deadline::new(UtcMicros(9_000)).unwrap(),
        CancellationContext::active("cancel.doctor-kernel-compose-test").unwrap(),
    )
    .unwrap();

    let orphan_evidence = DoctorEvidenceRefV1::new(
        DoctorFindingFamilyV1::Storage,
        DoctorEvidenceReferenceV1::new("storage.orphan_store.fixture.age-42d").unwrap(),
    );
    let orphan_coverage = DoctorCoverageStatementV1::new(
        DoctorCoverageCompletenessV1::Complete,
        "orphan store identity no longer resolves",
    )
    .unwrap();
    let orphan_finding = DoctorFindingV1::new(
        DoctorFindingFamilyV1::Storage,
        DoctorEvidenceStateV1::Degraded,
        vec![orphan_evidence],
        orphan_coverage,
    )
    .unwrap();
    let orphan_storage =
        DoctorStorageFindingV1::new(DoctorStorageFindingKindV1::OrphanStore, orphan_finding)
            .unwrap();

    let inputs = DoctorKernelInputsV1 {
        configuration: ConfigurationAuthorityReadV1::Resolved {
            drift: ConfigurationDriftV1::InSync,
            coverage: DoctorCoverageCompletenessV1::Complete,
        },
        runtime: runtime_health_read(&DaemonRuntimeHealthSignalV1 {
            serving: true,
            startup_converged: false,
            ..DaemonRuntimeHealthSignalV1::default()
        }),
        operational_audit: OperationalAuditReadV1 {
            remote: RemoteOperationalReadV1::Unconfigured,
            profile_authority: ProfileAuthorityReadV1::Unavailable,
        },
        host: HostIntegrationReadV1::Denied,
        advisory_feedback: AdvisoryFeedbackReadV1::Absent,
        github_source: GitHubSourceReadV1::Absent,
        language_server: LanguageServerReadV1::Observed {
            state: LanguageServerStateV1::Ready,
            coverage: DoctorCoverageCompletenessV1::Complete,
            analyzers: Vec::new(),
        },
        code_index: CodeIndexMountReadV1::Observed {
            state: CodeIndexMountStateV1::Mounted,
            coverage: DoctorCoverageCompletenessV1::Complete,
        },
        observability: ObservabilityReadV1::Observed {
            state: ObservabilityStateV1::Current,
            total_count: 7,
            last_observed_at_micros: Some(42),
            coverage: DoctorCoverageCompletenessV1::Partial,
        },
        ingest_refusals: IngestRefusalCensusReadV1::Observed {
            refusals: vec![IngestRefusalV1 {
                provider: "cursor".to_owned(),
                session_id: "cursor-session".to_owned(),
                reason: "admission_refused".to_owned(),
                start: 0,
                end: 160,
            }],
        },
        storage: merge_storage_reads(
            storage_family_read(vec![orphan_storage]),
            DoctorStorageFamilyReadV1::Unknown,
        ),
    };

    let report = compose_doctor_report(&ctx, &inputs).await.expect("report");

    assert_eq!(report.coverage().families().len(), 8);

    let family_state = |family: DoctorFindingFamilyV1| {
        report
            .findings()
            .find(|finding| finding.family() == family)
            .map(DoctorFindingV1::state)
    };
    assert_eq!(
        family_state(DoctorFindingFamilyV1::Configuration),
        Some(DoctorEvidenceStateV1::HealthyCompleteCoverage)
    );
    assert_eq!(
        family_state(DoctorFindingFamilyV1::StorageRuntime),
        Some(DoctorEvidenceStateV1::Degraded)
    );
    assert_eq!(
        family_state(DoctorFindingFamilyV1::Advisory),
        Some(DoctorEvidenceStateV1::Denied)
    );
    assert_eq!(
        family_state(DoctorFindingFamilyV1::CodeIndex),
        Some(DoctorEvidenceStateV1::HealthyCompleteCoverage)
    );
    assert_eq!(
        family_state(DoctorFindingFamilyV1::Storage),
        Some(DoctorEvidenceStateV1::Degraded)
    );
    assert_eq!(
        family_state(DoctorFindingFamilyV1::LanguageServer),
        Some(DoctorEvidenceStateV1::HealthyCompleteCoverage)
    );
    assert_eq!(
        family_state(DoctorFindingFamilyV1::Observability),
        Some(DoctorEvidenceStateV1::Partial)
    );
    assert_eq!(
        family_state(DoctorFindingFamilyV1::Memory),
        Some(DoctorEvidenceStateV1::HealthyCompleteCoverage),
        "an unsampled daemon with no over-budget verdict reports memory healthy"
    );

    assert!(!report.is_healthy_complete());
    assert_ne!(
        report.coverage().completeness(),
        DoctorCoverageCompletenessV1::Complete
    );

    let consultation = |family: DoctorFindingFamilyV1| {
        report
            .coverage()
            .families()
            .iter()
            .find(|record| record.family() == family)
            .map(DoctorFamilyCoverageV1::consultation)
    };
    assert_eq!(
        consultation(DoctorFindingFamilyV1::LanguageServer),
        Some(DoctorFamilyConsultationV1::Consulted)
    );
    assert_eq!(
        consultation(DoctorFindingFamilyV1::Observability),
        Some(DoctorFamilyConsultationV1::Consulted)
    );
    assert_eq!(
        consultation(DoctorFindingFamilyV1::Memory),
        Some(DoctorFamilyConsultationV1::Consulted)
    );
    assert_eq!(
        consultation(DoctorFindingFamilyV1::Advisory),
        Some(DoctorFamilyConsultationV1::Unavailable {
            reason: DoctorFamilyUnavailableReasonV1::Denied,
        })
    );
    assert_eq!(
        consultation(DoctorFindingFamilyV1::Configuration),
        Some(DoctorFamilyConsultationV1::Consulted)
    );
    assert_eq!(
        consultation(DoctorFindingFamilyV1::Storage),
        Some(DoctorFamilyConsultationV1::Unavailable {
            reason: DoctorFamilyUnavailableReasonV1::Unknown,
        })
    );
}

#[test]
fn verifying_seated_generation_reads_stale_like_status() {
    use tracedecay_contracts::doctor::CodeIndexMountStateV1;

    assert_eq!(
        code_index_mount_state(Some(CodeIndexStalenessStateV1::Verifying)),
        CodeIndexMountStateV1::Stale
    );
    assert_eq!(
        code_index_mount_state(Some(CodeIndexStalenessStateV1::Indexing)),
        CodeIndexMountStateV1::Indexing
    );
}

#[test]
fn live_graph_container_bytes_sums_every_wal_segment() {
    let temporary = tempfile::tempdir().unwrap();
    let container = temporary.path().join("tracedecay.grafeo");
    std::fs::write(&container, vec![0_u8; 1_000]).unwrap();
    let wal = temporary.path().join("tracedecay.grafeo.wal");
    std::fs::create_dir(&wal).unwrap();
    std::fs::write(wal.join("wal_00000001.log"), vec![0_u8; 200]).unwrap();
    std::fs::write(wal.join("wal_00000002.log"), vec![0_u8; 30]).unwrap();

    assert_eq!(live_graph_container_bytes(&container), 1_230);
}

#[test]
fn a_footprint_budget_is_not_reported_as_an_unmounted_store() {
    use tracedecay_contracts::doctor::DoctorEvidenceStateV1;

    let mut retention = tracedecay_configuration::RetentionConfig::default();
    retention
        .store_soft_budgets_bytes
        .insert("projects/proj_a".to_owned(), 1);
    assert_eq!(
        soft_budget_findings(
            std::collections::BTreeMap::new(),
            &retention,
            &BTreeSet::from(["projects/proj_a"]),
        ),
        DoctorStorageFamilyReadV1::Absent,
        "the footprint owns this key"
    );

    retention
        .store_soft_budgets_bytes
        .insert("sessions.db".to_owned(), 1);
    let DoctorStorageFamilyReadV1::Observed { findings } = soft_budget_findings(
        std::collections::BTreeMap::new(),
        &retention,
        &BTreeSet::from(["projects/proj_a"]),
    ) else {
        panic!("an unmounted store budget is still reported");
    };
    assert_eq!(findings.len(), 1);
    assert_eq!(
        findings[0].finding().state(),
        DoctorEvidenceStateV1::Unknown
    );
}

/// #4097: a WAL whose checkpoint fence expired is a typed Doctor finding that
/// names the process still holding its read slot.
#[test]
fn an_expired_wal_checkpoint_fence_is_a_finding_naming_its_holder() {
    use tracedecay_runtime_core::shard_runtime::registry::{
        CheckpointBlocker, CheckpointBlockers, CheckpointPressure, CheckpointWal,
        PhysicalWriterRuntimeSnapshot,
    };
    use tracedecay_runtime_core::shard_runtime::telemetry::{
        RuntimeTelemetryProjection, ShardRuntimeHealth, ShardRuntimeTelemetry,
    };

    let admission = tracedecay_store::AdmissionConfigV1::default();
    let shard = |pressure| ShardRuntimeTelemetry {
        binding: serde_json::from_value(serde_json::json!({
            "shard_id": {
                "brain_id": "brain.doctor-wal",
                "profile_id": "profile.doctor-wal",
                "scope": { "kind": "project", "project_id": "project.doctor-wal" }
            },
            "incarnation": 1,
            "authority_epoch": 1
        }))
        .unwrap(),
        state: tracedecay_store::RuntimeMaintenanceStateV1::Ready,
        queue_budget: admission.per_shard_queue.clone(),
        global_queue_budget_bytes: admission.global_queue_max_bytes,
        queued_operations: 0,
        queued_bytes: 0,
        writer_present: true,
        physical_reader_handles: 0,
        general_reader_waiters: 0,
        health_reader_waiters: 0,
        client_leases: 0,
        writer_busy_events: 0,
        writer: Some(PhysicalWriterRuntimeSnapshot {
            checkpoint_pressure: pressure,
            ..PhysicalWriterRuntimeSnapshot::default()
        }),
        wal_bytes: None,
        wal_budget: admission.wal.clone(),
        memory_estimate_bytes: None,
        health: ShardRuntimeHealth::Unknown,
        pinned_profile: false,
        idle_for_ms: 0,
        eviction_eligible: false,
        eviction_blocker_count: 0,
    };
    let wal = CheckpointWal {
        frames: 1,
        bytes: 300_000_000,
    };
    let projection = RuntimeTelemetryProjection {
        per_shard_queue_budget: admission.per_shard_queue.clone(),
        global_queue_budget_bytes: admission.global_queue_max_bytes,
        wal_budget: admission.wal.clone(),
        shards: vec![
            shard(CheckpointPressure::FenceExpired {
                wal,
                holders: CheckpointBlockers {
                    blockers: vec![CheckpointBlocker::ForeignConnection {
                        pid: 4242,
                        process: "sqlite3".to_owned(),
                    }],
                    omitted: 0,
                },
            }),
            shard(CheckpointPressure::BlockGeneral {
                wal,
                blockers: CheckpointBlockers::default(),
            }),
            shard(CheckpointPressure::Open),
        ],
        aggregate:
            tracedecay_runtime_core::shard_runtime::telemetry::RuntimeTelemetryAggregate::default(),
    };

    let DoctorStorageFamilyReadV1::Observed { findings } = wal_checkpoint_pinned_read(&projection)
    else {
        panic!("an expired fence must be reported");
    };
    let [finding] = findings.as_slice() else {
        panic!(
            "only the expired fence is a finding, not the fence still inside its limit: {findings:?}"
        );
    };
    assert_eq!(
        finding.kind(),
        tracedecay_contracts::doctor::DoctorStorageFindingKindV1::WalCheckpointPinned
    );
    assert_eq!(
        finding.finding().state(),
        tracedecay_contracts::doctor::DoctorEvidenceStateV1::Degraded
    );
    let evidence = format!("{:?}", finding.finding());
    assert!(
        evidence.contains("process:sqlite3[4242]") && evidence.contains("wal_bytes=300000000"),
        "the finding names the holder and the WAL size: {evidence}"
    );
    assert_eq!(
        wal_checkpoint_pinned_read(&RuntimeTelemetryProjection {
            shards: Vec::new(),
            ..projection
        }),
        DoctorStorageFamilyReadV1::Absent
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn retention_census_protects_graph_predecessor_and_draining_owner_root() {
    use std::process::Command;
    use std::time::Duration;

    use tracedecay_code_index_retention::code_index_generations::fixture::write_generation_store_fixture;
    use tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1;
    use tracedecay_domain::ProjectId;
    use tracedecay_global_db::tests::harness::RegisteredGlobalDbTestRuntime;
    use tracedecay_runtime_core::path_safety::canonical_existing_identity;

    tracedecay_global_db::register_registered_schema_installer();

    let run_git = |root: &Path, args: &[&str]| {
        let status =
            Command::new(tracedecay_runtime_core::git::try_git_program().expect("git program"))
                .current_dir(root)
                .args(tracedecay_runtime_core::path_safety::plain_git_args(args))
                .status()
                .expect("run git fixture");
        assert!(status.success(), "git {args:?} failed");
    };
    let initialize_git = |root: &Path| {
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/lib.rs"), "pub fn value() -> usize { 1 }\n").unwrap();
        run_git(root, &["init", "-q", "-b", "main"]);
        run_git(root, &["config", "user.name", "TraceDecay Test"]);
        run_git(root, &["config", "user.email", "trace@example.invalid"]);
        run_git(root, &["add", "."]);
        run_git(root, &["commit", "-qm", "initial"]);
    };

    let temp = tempfile::tempdir().unwrap();
    let profile_root = temp.path().join("profile");
    let project_root = temp.path().join("project");
    let draining_project_root = temp.path().join("draining-project");
    initialize_git(&project_root);
    initialize_git(&draining_project_root);
    let project_root = canonical_existing_identity(&project_root).unwrap();
    let draining_project_root = canonical_existing_identity(&draining_project_root).unwrap();

    let runtime = RegisteredGlobalDbTestRuntime::profile(&profile_root)
        .await
        .unwrap();
    let profile_database = runtime.profile_database_arc();
    let schedulers = CodeIndexSchedulerRegistryV1::with_background_reconcile_permits(2, 1);
    let admission = schedulers
        .background_reconcile_admission()
        .acquire_owned()
        .await
        .unwrap();
    schedulers
        .mount_worktree(
            ProjectId::new("project.doctor-retention").unwrap(),
            &project_root,
            temp.path().join("code-index"),
        )
        .await
        .unwrap();
    schedulers
        .mount_worktree(
            ProjectId::new("project.doctor-draining-retention").unwrap(),
            &draining_project_root,
            temp.path().join("code-index"),
        )
        .await
        .unwrap();

    let generations = write_generation_store_fixture(
        &tracedecay_code_index_runtime::code_index_scheduler::scoped_code_index_store_root(
            &temp.path().join("code-index"),
            &project_root,
        ),
        2,
    );
    let predecessor = generations[0].id.clone();
    schedulers
        .set_seated_graph_generation_for_test(&project_root, predecessor)
        .await
        .expect("seat graph predecessor");

    let code_index_store_root =
        tracedecay_code_index_runtime::code_index_scheduler::scoped_code_index_store_root(
            &temp.path().join("code-index"),
            &project_root,
        );
    let graph_path = temp.path().join("project.graph.db");
    let authority =
        DatabaseAuthority::acquire_test(&graph_path, "doctor retention graph fixture").unwrap();
    let (graph, _) = Database::publish_test_runtime(
        &graph_path,
        &authority,
        TestDatabaseRuntimeMode::Initialize,
    )
    .await
    .unwrap();
    graph
        .execute_write_batch(
            "install graph publication schema",
            GRAPH_PUBLICATION_SCHEMA_V1,
        )
        .await
        .unwrap();

    let read = collect_code_generation_retention_findings(
        &schedulers,
        &profile_database,
        &code_index_store_root,
        &project_root,
        &graph,
    )
    .await;
    let finding = match read {
        DoctorStorageFamilyReadV1::Observed { findings } => findings.into_iter().next().unwrap(),
        DoctorStorageFamilyReadV1::ObservedIncomplete { findings, .. } => {
            findings.into_iter().next().unwrap()
        }
        other => panic!("retention census must remain observed: {other:?}"),
    };
    let detail = format!("{:?}", finding.finding().evidence());
    assert!(
        finding.finding().evidence()[0]
            .reference()
            .as_str()
            .contains("collectable-0.")
            && finding.finding().evidence()[0]
                .reference()
                .as_str()
                .contains("collectable-bytes-0b"),
        "the graph-only predecessor must not be collectable: {detail}"
    );
    assert!(
        finding.finding().coverage().completeness() == DoctorCoverageCompletenessV1::Complete,
        "metadata census must retain its true coverage: {detail}"
    );

    std::fs::remove_dir_all(&draining_project_root).unwrap();
    let scope_store = code_index_store_root.parent().unwrap();
    let draining_scope = scope_store.join(
        tracedecay_code_index_retention::code_index_generations::code_index_scope_hash(
            &draining_project_root,
        ),
    );
    std::fs::create_dir_all(draining_scope.join("code-generations-v1")).unwrap();
    std::fs::write(
        draining_scope.join("code-generations-v1/fixture"),
        b"draining",
    )
    .unwrap();
    let retired = schedulers
        .retire_project_roots_with_deadline(
            &BTreeSet::from([draining_project_root.clone()]),
            Duration::from_millis(1),
        )
        .await;
    assert!(
        !retired,
        "the blocked owner remains draining for this assertion"
    );
    assert_eq!(schedulers.retiring.lock().await.len(), 1);

    let read = collect_code_generation_retention_findings(
        &schedulers,
        &profile_database,
        &code_index_store_root,
        &project_root,
        &graph,
    )
    .await;
    let finding = match read {
        DoctorStorageFamilyReadV1::Observed { findings } => findings.into_iter().next().unwrap(),
        DoctorStorageFamilyReadV1::ObservedIncomplete { findings, .. } => {
            findings.into_iter().next().unwrap()
        }
        other => panic!("draining owner census must remain observed: {other:?}"),
    };
    let detail = format!("{:?}", finding.finding().evidence());
    assert!(
        finding.finding().evidence()[0]
            .reference()
            .as_str()
            .contains("stranded-scopes-0.")
            && finding.finding().evidence()[0]
                .reference()
                .as_str()
                .contains("stranded-scope-bytes-0b"),
        "the still-draining owner root must stay live: {detail}"
    );
    drop(admission);
    tokio::time::timeout(Duration::from_secs(5), schedulers.shutdown())
        .await
        .expect("scheduler owners shut down after releasing the test permit");
}
