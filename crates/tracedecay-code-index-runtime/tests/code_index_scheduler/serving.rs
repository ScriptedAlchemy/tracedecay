use std::{
    collections::BTreeSet,
    fmt::Write as _,
    num::NonZeroU64,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tracedecay_code_index_retention::code_index_generations::{
    DurablePublicationPointerV1, acquire_code_generation_store_lock,
    code_text_artifact_staging_root, code_text_artifacts_root,
};
use tracedecay_contracts::{
    CallableCodeOperationKind, CallableCodeQueryPort, CodeQueryScope, CodeRelationRequest,
    CodeSymbolSearchRequest, CoverageCompleteness, ExactOccurrenceRequest, OpaqueCursor,
    PageRequest, PhraseSearchRequest, QualifiedNameRequest, ResolvedScope, ResultProjection,
    RetrievalOrder, RetrievalPortContext, RetrievalPortOutcome, RetrievalRequestMeta,
    SourceMetadataRequest, callable_code_operation,
    code_index_freshness::{
        CodeGraphServingReadinessV1, CodeIndexBuildBlockedReasonV1, CodeIndexBuildPhaseV1,
    },
    retrieval::{
        CodeFacetDimension, CodeFacetRequest, CodeHierarchyRequest, CodeImpactRequest,
        CodeImplementationsRequest, CodeNavigationRequest, CodeTimelineRequest,
        ImplementationSelector, ModuleApiRequest,
    },
};
use tracedecay_domain::{
    AuthorizationRevision, CodeGenerationId, ComponentRevision, EphemeralSanitizedQueryViewV1,
    ExactAdmissionRuleRevision, FreshnessVectorDigest, ManifestDigest, PrincipalId,
    PrivacyDomainId, ProjectId, ProviderEvaluationStateV1, PublicRetrieverStatus,
    QueryNormalizationRevision, RelationEdgeKindV1, RetrievalBudget, RetrievalRequest,
    RetrievalScope, RetrievalSnapshot, RetrieverKind, RetrieverOutcome, SanitizerRevision,
    ScoreDomainId, SingleRootScopeV1, TemporalModeV1, UtcMicros, VectorWatermark, WorktreeId,
    encode_lowercase_hex, sha256_hex_suffix,
};
use tracedecay_process_resources::resident_memory::{
    DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1, ProcessResidentMemoryV1, ProcessResidentSampleV1,
    RESIDENT_MEMORY_PRESSURE_HIGH_WATERMARK_PERMILLE_V1, ResidentMemoryAdmissionFailureV1,
    ResidentMemoryComponentIdV1, ResidentMemoryKeyV1, ResidentMemoryPressureV1,
    resident_memory_watermark_bytes_v1,
};
use tracedecay_query::retrieval::{
    RetrievalPortError,
    exact::{CentralExactAdmissionAuthorityV1, ExactAdmissionAuthority, ExactLaneRequest},
    lexical::{
        CODE_LEXICAL_ARTIFACT_BUILD_MEMORY_BUDGET_BYTES_V1,
        CODE_LEXICAL_ARTIFACT_FORMAT_REVISION_V1,
        CODE_LEXICAL_ARTIFACT_QUERY_CACHE_BUDGET_BYTES_V1, CodeLexicalArtifactBuilderV1,
        CodeLexicalArtifactErrorV1, CodeLexicalArtifactFinalizationStepV1,
        CodeLexicalArtifactReaderV1, CodeLexicalArtifactRestoreWitnessV1, LexicalLaneRequest,
        LexicalRouteKindV1, LexicalRoutingV1,
    },
};

use tracedecay_session_temporal_store::SessionTemporalAccess;

use super::super::memory_tests::ledger_memory;
use super::{
    ALPHA_LIB_V1, CALLER_PAGE, CALLER_STAR, GitFixture, OwnerSignals, ReadyRetrievalControlV1,
    SERVING_SEAT_FAILURE_CEILING, active_text_artifact_path, application_context,
    build_progress_snapshot, callee_fanout_sources, caller_star_sources, callers_page_meta,
    core_search_request, decode_hex, git, install_verified_graph_store,
    install_verified_graph_store_on_text, mount_core_query_authority, mount_query_authority,
    mounted_core_query_worktree, mounted_core_query_worktree_with_one_permit,
    moved_reference_scope, progress_snapshot_for_generation, published, query_authority,
    query_meta, quiesced_background_reconcile_admission, ranked_symbol_names, ranks_symbol,
    rewrite_active_text_artifact_format_revision, routed_core_search_request, scheduler,
    settle_text_projection, settled_owners_with_idle_admission, test_project_id,
    wait_for_dashboard_ready, wait_for_live_complete_generation,
    wait_for_queryable_text_generation, wait_for_queryable_text_generation_change,
    wait_for_settled_owner, wait_for_worker_phase, with_untouched_fillers, write,
};
use crate::code_index_scheduler::{
    CodeIndexBuildProgressStateV1, CodeIndexCadenceOutcomeV1, CodeIndexCommittedProgressSampleV1,
    CodeIndexReconcileAdmissionV1, CodeIndexSchedulerRegistryV1, CodeIndexWorkerPhaseV1,
    SharedCodeIndexBytePoolV1,
};
use tracedecay_code_index::production::{
    CodeIndexExecutionControlV1, UninterruptibleCodeIndexControlV1, VerifiedSealedLexicalPageReadV1,
};
use tracedecay_code_index::provider::GenerationTestAttributionJoinReadPort;
use tracedecay_runtime_core::path_safety::canonical_existing_identity;

/// A content key for publications whose adoption the test does not exercise.
fn test_content_key() -> ManifestDigest {
    ManifestDigest::new(format!("sha256:{}", "c".repeat(64))).expect("content key")
}

#[test]
fn text_artifact_source_batches_scale_with_build_memory() {
    assert_eq!(
        super::super::text_artifact_source_batch_limits(
            CODE_LEXICAL_ARTIFACT_BUILD_MEMORY_BUDGET_BYTES_V1
        ),
        (64, 64 * 1024 * 1024, 128)
    );
    assert_eq!(
        super::super::text_artifact_source_batch_limits(
            8 * CODE_LEXICAL_ARTIFACT_BUILD_MEMORY_BUDGET_BYTES_V1
        ),
        (512, 512 * 1024 * 1024, 1024)
    );
}

/// Foreground query admission never performs the O(store) text projection.
/// Only the scheduler-owned builder may advance it, one bounded document
/// window at a time, until the immutable owners become visible atomically.
#[test]
fn foreground_query_owner_read_stays_warming_until_background_projection_finishes() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn caller() { callee(); }\npub fn callee() {}\n",
    )]);
    let store = TempDir::new().expect("store root");
    let bytes = Arc::new(SharedCodeIndexBytePoolV1::default());
    let mut scheduler = scheduler(&fixture, store.path().to_path_buf(), bytes);
    published(scheduler.reconcile_now().expect("publish"));
    let latest = scheduler.latest_complete().expect("latest generation");
    let budget = RetrievalBudget {
        max_candidates_per_lane: 1,
        max_fused_candidates: 1,
        max_hydrated_results: 1,
        max_hydration_bytes: 1,
        deadline_micros: None,
    };
    let refusal = latest.production_query_owners_with_budget(&budget);
    match refusal {
        Err(tracedecay_query::retrieval::RetrievalPortError::AuthorityUnavailable(_)) => {}
        Err(error) => {
            panic!("a cold foreground read must report typed warming: {error:?}")
        }
        Ok(_) => panic!("a cold foreground read must not build serving owners"),
    }
    assert!(
        matches!(
            &*latest.text_projection_build.lock_slot(),
            super::super::CodeTextProjectionSlotV1::Idle
        ),
        "foreground observation must not initialize the background builder"
    );
    while !latest
        .advance_text_serving(1)
        .expect("bounded background text projection")
    {}
    assert!(latest.query_owners_are_ready());
    assert!(
        matches!(
            &*latest.text_projection_build.lock_slot(),
            super::super::CodeTextProjectionSlotV1::Idle
        ),
        "completed projection must release its partial builder state"
    );
}

/// The production text-serving journey with a durable store: build the `SQLite`
/// lexical artifact in bounded page windows, publish it durably (pointer names
/// the content-addressed artifact file), then reopen the durable head after a
/// simulated restart in a single bounded pass, no rebuild, and serve exact
/// and lexical queries from it. Missing or corrupt acceleration witnesses fall
/// back to full verification and are regenerated for the next restart.
#[test]
fn production_text_serving_builds_publishes_and_reopens_the_artifact_head() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn caller() { callee(); }\npub fn callee() {}\n",
    )]);
    let store = TempDir::new().expect("store root");
    let completed_before_restart = {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("publish"));
        let latest = scheduler.latest_complete().expect("latest generation");
        let mut passes = 0_usize;
        while !latest
            .advance_text_serving(64)
            .expect("advance durable text-artifact build")
        {
            passes += 1;
            assert!(
                passes < 10_000,
                "the bounded artifact build never completed"
            );
        }
        assert!(
            latest
                .production_query_owners()
                .expect("artifact-backed owners")
                .is_artifact_backed(),
            "a durable store must serve text queries from the published artifact"
        );
        let progress = build_progress_snapshot(&scheduler);
        assert_eq!(
            progress.phase,
            tracedecay_contracts::code_index_freshness::CodeIndexBuildPhaseV1::Ready
        );
        progress
    };

    // The durable pointer must name the published content-addressed artifact.
    let pointer: serde_json::Value = serde_json::from_slice(
        &std::fs::read(store.path().join("active-code-generation-v1.json"))
            .expect("read durable pointer"),
    )
    .expect("parse durable pointer");
    let active_generation = pointer["generation_id"]
        .as_str()
        .expect("active generation id")
        .to_owned();
    let entry = pointer["generation_index"]
        .as_array()
        .expect("durable generation index")
        .iter()
        .find(|entry| entry["generation_id"] == active_generation.as_str())
        .expect("active generation index entry");
    let artifact_file = entry["text_artifact"]["artifact_file"]
        .as_str()
        .expect("attached text artifact descriptor");
    let generation_file = pointer["generation_file"]
        .as_str()
        .expect("sealed generation file");
    let generation_manifest: serde_json::Value = serde_json::from_slice(
        &std::fs::read(
            store
                .path()
                .join("code-generations-v1")
                .join(generation_file),
        )
        .expect("read sealed generation manifest"),
    )
    .expect("parse sealed generation manifest");
    assert!(
        generation_manifest["generation"]["manifest"]["source_commitments"].is_object(),
        "sealed generation must retain source commitments: {generation_manifest}"
    );
    assert!(
        artifact_file.starts_with("text-artifact-") && artifact_file.ends_with(".bin"),
        "the durable descriptor must use the content-addressed artifact naming rule"
    );
    let artifact_path = store
        .path()
        .join("code-text-artifacts-v1")
        .join(artifact_file);
    assert!(
        std::fs::metadata(&artifact_path)
            .expect("published artifact file")
            .len()
            > 0,
        "the published artifact file must exist and be non-empty"
    );
    let witness_path = store
        .path()
        .join("code-text-artifact-restore-witnesses-v1")
        .join(artifact_file.replace(".bin", ".json"));
    assert_eq!(
        witness_path.is_file(),
        cfg!(unix),
        "the fully verified publication open persists its bounded restart witness \
         only where native file state proves the artifact unchanged"
    );

    // Simulated restart: a fresh scheduler over the same store must reopen
    // the durable head in ONE bounded pass instead of rebuilding.
    let scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    scheduler
        .publication
        .load_active_shared()
        .expect("durable generation remains readable after clone CAS")
        .expect("active generation remains published");
    let latest = scheduler.latest_complete().expect("restored generation");
    let pointer: DurablePublicationPointerV1 = serde_json::from_slice(
        &std::fs::read(store.path().join("active-code-generation-v1.json"))
            .expect("read restart publication pointer"),
    )
    .expect("parse restart publication pointer");
    let descriptor = pointer
        .generation_index
        .iter()
        .find(|entry| entry.generation_id == active_generation)
        .and_then(|entry| entry.text_artifact.as_ref())
        .expect("restart artifact descriptor");
    if cfg!(unix) {
        let witness = CodeLexicalArtifactRestoreWitnessV1::decode(
            &std::fs::read(&witness_path).expect("read bounded restore witness"),
        )
        .expect("decode bounded restore witness");
        let mut authentication_progress = Vec::new();
        let directly_restored =
            CodeLexicalArtifactReaderV1::restore_content_addressed_with_progress(
                &artifact_path,
                &descriptor.artifact_digest,
                descriptor.artifact_size_bytes,
                &witness,
                &latest
                    .text_projection_metadata()
                    .expect("restart projection metadata"),
                &UninterruptibleCodeIndexControlV1,
                |completed, total| authentication_progress.push((completed, total)),
            )
            .expect("bounded content-addressed restore");
        assert_eq!(
            authentication_progress,
            (0..=6).map(|completed| (completed, 6)).collect::<Vec<_>>(),
            "bounded restore must publish every fixed authentication boundary"
        );
        assert_eq!(
            directly_restored.metadata().generation,
            latest.metadata().manifest().generation_id
        );
    }
    assert!(
        latest
            .advance_text_serving(1)
            .expect("durable-head reopen pass"),
        "a published durable head must reopen without a rebuild"
    );
    let owners = latest
        .production_query_owners()
        .expect("reopened artifact owners");
    assert!(
        owners.is_artifact_backed(),
        "the reopened owners must serve from the durable artifact"
    );
    let completed_after_restart = build_progress_snapshot(&scheduler);
    assert_eq!(
        completed_after_restart.phase,
        tracedecay_contracts::code_index_freshness::CodeIndexBuildPhaseV1::Ready
    );
    assert_eq!(
        completed_after_restart.generation_id,
        completed_before_restart.generation_id
    );
    assert_eq!(
        completed_after_restart.sealed_source_digest,
        completed_before_restart.sealed_source_digest
    );
    assert_eq!(
        completed_after_restart.committed_pages,
        completed_before_restart.committed_pages
    );
    assert_eq!(
        completed_after_restart.committed_chunks,
        completed_before_restart.committed_chunks
    );
    assert_eq!(
        completed_after_restart.committed_imports,
        completed_before_restart.committed_imports
    );
    assert_eq!(
        completed_after_restart.committed_payload_bytes,
        completed_before_restart.committed_payload_bytes
    );
    assert_eq!(
        completed_after_restart.completed_files,
        completed_before_restart.completed_files
    );
    assert_eq!(
        completed_after_restart.total_files,
        completed_before_restart.total_files
    );
    assert_eq!(
        completed_after_restart.completed_lexical_units,
        completed_before_restart.completed_lexical_units
    );
    assert_eq!(
        completed_after_restart.total_lexical_units,
        completed_before_restart.total_lexical_units
    );
    assert_eq!(
        completed_after_restart.completed_files,
        completed_after_restart.total_files
    );
    assert_eq!(
        completed_after_restart.completed_lexical_units,
        completed_after_restart.total_lexical_units
    );
    assert_eq!(completed_after_restart.files_per_second, None);
    assert_eq!(completed_after_restart.lexical_units_per_second, None);
    assert_eq!(completed_after_restart.estimated_remaining_seconds, None);

    let generation = latest.generation().manifest().generation_id.clone();
    let base = RetrievalRequest {
        principal: PrincipalId::new("principal.artifact-head").expect("principal"),
        scope: RetrievalScope {
            privacy_domain: latest.generation().manifest().privacy_domain.clone(),
            root: SingleRootScopeV1 {
                repository: latest.generation().snapshot().repository.clone(),
                worktree: latest.generation().snapshot().worktree.clone(),
                reference: latest.generation().snapshot().reference.clone(),
            },
        },
        temporal_mode: TemporalModeV1::Current,
        snapshot: RetrievalSnapshot {
            watermarks: VectorWatermark::default(),
            freshness_digest: FreshnessVectorDigest::new(format!("sha256:{}", "f".repeat(64)))
                .expect("freshness digest"),
            authorization_revision: AuthorizationRevision::new("authorization.artifact-head.v1")
                .expect("authorization revision"),
            captured_at: UtcMicros(1),
        },
        profile_id: "profile.artifact-head.v1"
            .to_owned()
            .try_into()
            .expect("profile"),
        budget: RetrievalBudget {
            max_candidates_per_lane: 8,
            max_fused_candidates: 8,
            max_hydrated_results: 8,
            max_hydration_bytes: 65_536,
            deadline_micros: None,
        },
    };
    let query_view = EphemeralSanitizedQueryViewV1::sanitize(
        "callee",
        SanitizerRevision::new("sanitizer.artifact-head.v1").expect("sanitizer"),
        QueryNormalizationRevision::new("normalization.artifact-head.v1").expect("normalization"),
    )
    .expect("query view");
    let authority = CentralExactAdmissionAuthorityV1::new(
        ExactAdmissionRuleRevision::new(tracedecay_query::retrieval::QUERY_EXACT_RULE_REVISION_V1)
            .expect("exact rule revision"),
    );
    let exact = owners
        .retrieve_exact(&ExactLaneRequest {
            control: &ReadyRetrievalControlV1,
            literals: authority.parse_literals(&query_view, &base),
            path_prefix: None,
            generation: generation.clone(),
            budget: base.budget,
            base: base.clone(),
            query_view: &query_view,
        })
        .expect("exact retrieval over the reopened artifact");
    let RetrieverOutcome::Complete(exact_batch) = exact else {
        panic!("the reopened artifact must complete the exact retrieval");
    };
    assert!(
        !exact_batch.candidates.is_empty(),
        "the exact lane must return results from the reopened artifact"
    );
    let lexical = owners
        .retrieve_lexical(&LexicalLaneRequest {
            query_view: &query_view,
            generation,
            whole_terms: std::borrow::Cow::Owned(vec!["callee".to_owned()]),
            explicit_terms: std::borrow::Cow::Owned(Vec::new()),
            subtokens: std::borrow::Cow::Owned(vec!["callee".to_owned()]),
            phrases: std::borrow::Cow::Owned(Vec::new()),
            proximities: std::borrow::Cow::Owned(Vec::new()),
            field_filters: std::borrow::Cow::Owned(Vec::new()),
            path_prefix: None,
            fuzzy_budget: 0,
            lexical_profile_revision: ComponentRevision::new(
                tracedecay_query::retrieval::QUERY_LEXICAL_PROFILE_REVISION_V1,
            )
            .expect("lexical profile revision"),
            score_domain: ScoreDomainId::new(
                tracedecay_query::retrieval::QUERY_LEXICAL_SCORE_DOMAIN_V1,
            )
            .expect("lexical score domain"),
            budget: base.budget,
            base,
            control: &ReadyRetrievalControlV1,
        })
        .expect("lexical retrieval over the reopened artifact");
    let RetrieverOutcome::Complete(lexical_batch) = lexical else {
        panic!("the reopened artifact must complete the lexical retrieval");
    };
    assert!(
        !lexical_batch.candidates.is_empty(),
        "the lexical lane must return results from the reopened artifact"
    );

    drop(owners);
    drop(latest);
    drop(scheduler);
    // Witness files persist only where the platform proves file state, so the
    // damaged-witness cases exist only there; other hosts always take the
    // full-decode path this loop exercises as its fallback.
    #[cfg(unix)]
    for damaged_witness in [None, Some(b"not-a-restore-witness".as_slice())] {
        match damaged_witness {
            None => std::fs::remove_file(&witness_path).expect("remove restore witness"),
            Some(bytes) => std::fs::write(&witness_path, bytes).expect("corrupt restore witness"),
        }
        let fallback_scheduler = super::scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        let fallback_latest = fallback_scheduler
            .latest_complete()
            .expect("generation with an unusable restore witness");
        assert!(
            fallback_latest
                .advance_text_serving(1)
                .expect("fully verify the artifact after witness refusal"),
            "witness refusal must not rebuild an intact artifact"
        );
        assert!(
            fallback_latest
                .production_query_owners()
                .expect("owners after full-verification fallback")
                .is_artifact_backed()
        );
        CodeLexicalArtifactRestoreWitnessV1::decode(
            &std::fs::read(&witness_path).expect("read regenerated restore witness"),
        )
        .expect("full verification must replace the unusable restore witness");
    }
}

#[test]
fn retained_text_generation_reaches_query_owners_without_full_sealed_decode() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn caller() { callee(); }\npub fn callee() {}\n",
    )]);
    let store = TempDir::new().expect("store root");
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("seed generation"));
    }

    let mut reopened = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    assert_eq!(reopened.sealed_decode_count(), 0);
    let text = reopened
        .servable_retained_text_generation()
        .expect("publication store")
        .expect("active durable text generation");
    let binding = text
        .publication_binding
        .clone()
        .expect("retained generation binding");
    let mut retained_history_update = reopened
        .publication
        .read_publication_pointer()
        .expect("read active pointer")
        .expect("active pointer");
    retained_history_update.generation_index.clear();
    retained_history_update.generation_index_truncated = true;
    retained_history_update.generation_index_digest = String::new();
    assert!(
        binding.matches(Some(&retained_history_update)),
        "retention-history changes must not supersede the same active seal"
    );
    let scan = build_progress_snapshot(&reopened);
    assert_eq!(
        scan.phase,
        tracedecay_contracts::code_index_freshness::CodeIndexBuildPhaseV1::SourceScan
    );
    assert!(scan.total_lexical_units > 0);
    assert_eq!(scan.completed_lexical_units, scan.total_lexical_units);
    assert_eq!(
        reopened.sealed_decode_count(),
        0,
        "binding authenticated text metadata must not decode the full generation"
    );
    while !text
        .advance_text_serving(64)
        .expect("advance retained text generation")
    {}
    assert!(text.query_owners_are_ready());
    assert_eq!(
        reopened.sealed_decode_count(),
        0,
        "exact and lexical owners must not require the full generation"
    );
    assert!(
        text.advance_text_serving(1)
            .expect("attached text descriptor preserves the active seal"),
        "a text-head pointer update must not retire its own ready owner"
    );

    fixture.edit(
        "src/lib.rs",
        "pub fn caller() { replacement(); }\npub fn replacement() {}\n",
    );
    published(
        reopened
            .reconcile_now()
            .expect("publish superseding generation"),
    );
    assert!(matches!(
        text.advance_text_serving(1),
        Err(tracedecay_query::retrieval::RetrievalPortError::Cancelled)
    ));
}

#[test]
fn same_process_text_restore_releases_the_decoded_generation_before_projection() {
    let fixture = GitFixture::new(&with_untouched_fillers(ALPHA_LIB_V1));
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("seed generation"));
    assert!(scheduler.latest_complete_already_decoded().is_none());
    assert_eq!(scheduler.sealed_decode_count(), 0);
    drop(
        scheduler
            .latest_complete()
            .expect("explicit complete-generation consumer"),
    );
    assert!(scheduler.latest_complete_already_decoded().is_some());
    assert_eq!(scheduler.sealed_decode_count(), 1);
    assert!(
        scheduler
            .active_generation_encoded_bytes()
            .load(std::sync::atomic::Ordering::Acquire)
            > 0,
        "seal records encoded bytes for the installed generation"
    );

    let text = scheduler
        .servable_retained_text_generation()
        .expect("publication store")
        .expect("same-process text restore");
    assert!(
        scheduler.latest_complete_already_decoded().is_none(),
        "pre-seat text projection must drop the build-phase generation before pages start"
    );
    assert_eq!(
        scheduler
            .active_generation_encoded_bytes()
            .load(std::sync::atomic::Ordering::Acquire),
        0,
        "release must clear retained encoded-byte accounting"
    );
    assert_eq!(
        scheduler.sealed_decode_count(),
        1,
        "text restore must not replace the released pin with a sealed-byte decode"
    );
    while !text
        .advance_text_serving(64)
        .expect("advance same-process text projection")
    {}
    assert!(text.query_owners_are_ready());
    assert!(
        scheduler.latest_complete_already_decoded().is_none(),
        "ready exact and lexical owners must not re-pin the decoded generation"
    );
    assert_eq!(scheduler.sealed_decode_count(), 1);

    fixture.edit("src/lib.rs", "pub fn alpha() -> u32 { 2 }\n");
    published(
        scheduler
            .reconcile_now()
            .expect("one-file incremental seal"),
    );
    assert!(
        scheduler.latest_complete_already_decoded().is_none(),
        "a successor sealed over its parent holds no decoded generation"
    );
    assert_eq!(
        scheduler.sealed_decode_count(),
        1,
        "the next increment seals over its released parent without decoding it"
    );
    let incremental_text = scheduler
        .servable_retained_text_generation()
        .expect("publication store")
        .expect("incremental text restore");
    assert_eq!(
        scheduler
            .active_generation_encoded_bytes()
            .load(std::sync::atomic::Ordering::Acquire),
        0,
        "incremental release must clear retained encoded-byte accounting"
    );
    assert!(
        scheduler.latest_complete_already_decoded().is_none(),
        "incremental text restore must release the successor before projection"
    );
    while !incremental_text
        .advance_text_serving(64)
        .expect("advance incremental text projection")
    {}
    assert!(incremental_text.query_owners_are_ready());
}

#[test]
fn poisoned_decoded_cache_release_is_a_typed_publication_failure() {
    let fixture = GitFixture::new(ALPHA_LIB_V1);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("seed generation"));
    scheduler.poison_decoded_publication_cache_for_test();
    match scheduler.servable_retained_text_generation() {
        Err(error) => {
            assert!(error.to_string().contains("poisoned"), "{error}");
        }
        Ok(None) => panic!("poisoned release returned ordinary absence"),
        Ok(Some(_)) => panic!("poisoned release returned a servable generation"),
    }
}

#[test]
fn text_artifact_publication_serializes_pointer_attachment_with_retention() {
    use std::sync::{Condvar, Mutex, mpsc};
    use std::thread;

    use tracedecay_code_index_retention::code_index_generations::{
        CodeGenerationRetentionModeV1, execute_code_generation_retention,
        plan_code_generation_retention,
    };

    struct PauseAfterExistingArtifactRead {
        checkpoints: std::sync::atomic::AtomicUsize,
        state: Mutex<(bool, bool)>,
        ready: Condvar,
    }

    impl PauseAfterExistingArtifactRead {
        fn wait_until_paused(&self) {
            let mut state = self.state.lock().expect("publication pause state");
            while !state.0 {
                state = self.ready.wait(state).expect("wait for publication pause");
            }
        }

        fn resume(&self) {
            let mut state = self.state.lock().expect("publication pause state");
            state.1 = true;
            self.ready.notify_all();
        }
    }

    impl CodeIndexExecutionControlV1 for PauseAfterExistingArtifactRead {
        fn is_cancelled(&self) -> bool {
            // Publication checkpoints once before the store lock and once
            // while taking the project's shared segment lock; then one short
            // staging file and one short existing artifact each checkpoint
            // before open and after their single bounded read. The sixth
            // checkpoint is therefore after the destination's bytes were
            // verified but before publication can attach its descriptor.
            if self
                .checkpoints
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
                == 5
            {
                let mut state = self.state.lock().expect("publication pause state");
                state.0 = true;
                self.ready.notify_all();
                while !state.1 {
                    state = self.ready.wait(state).expect("wait to resume publication");
                }
            }
            false
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_artifact() {}\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    let latest = scheduler.latest_complete().expect("latest generation");
    let artifact_store = latest.text_artifact_store.clone();
    let generation = latest.generation().clone();
    let sealed_identity = artifact_store
        .sealed_identity(&generation.manifest().generation_id)
        .expect("sealed generation identity");
    let sealed_hex =
        sha256_hex_suffix(sealed_identity.digest.as_str()).expect("sealed SHA-256 digest");
    // Staging stays with the scope that builds it; the completed artifact is
    // the project's, beside its shared generation segments. A store root that
    // is not a scope hash is a project of its own, so both live under it.
    let ensure_private_root =
        |path: &Path| match tracedecay_private_fs::create_private_directory(path) {
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            result => result.expect("create private root"),
        };
    let staging_root = code_text_artifact_staging_root(store.path());
    assert_eq!(
        staging_root,
        store.path().join("code-text-artifact-staging-v1")
    );
    ensure_private_root(&staging_root);
    let artifacts_root = code_text_artifacts_root(store.path());
    assert_eq!(artifacts_root, store.path().join("code-text-artifacts-v1"));
    ensure_private_root(&artifacts_root);
    let staging = staging_root.join(format!(".text-artifact-{sealed_hex}.staging"));
    let artifact_bytes = b"already content-addressed artifact";
    let mut staging_file =
        tracedecay_private_fs::create_private_file(&staging).expect("create private staging file");
    std::io::Write::write_all(&mut staging_file, artifact_bytes).expect("write staging artifact");
    drop(staging_file);
    let artifact_hex = encode_lowercase_hex(&Sha256::digest(artifact_bytes));
    let artifact_file = format!("text-artifact-{artifact_hex}.bin");
    let artifact_path = artifacts_root.join(&artifact_file);
    let mut artifact_file_handle = tracedecay_private_fs::create_private_file(&artifact_path)
        .expect("create private orphan artifact");
    std::io::Write::write_all(&mut artifact_file_handle, artifact_bytes)
        .expect("write orphan artifact");
    drop(artifact_file_handle);

    let control = Arc::new(PauseAfterExistingArtifactRead {
        checkpoints: std::sync::atomic::AtomicUsize::new(0),
        state: Mutex::new((false, false)),
        ready: Condvar::new(),
    });
    let publish_control = Arc::clone(&control);
    let publisher = thread::spawn(move || {
        artifact_store.publish(
            &staging,
            &generation.manifest().generation_id,
            &sealed_identity,
            &test_content_key(),
            publish_control.as_ref(),
        )
    });
    control.wait_until_paused();

    let plan = plan_code_generation_retention(store.path(), &BTreeSet::new())
        .expect("plan the orphan artifact observed before attachment");
    let retention_root = store.path().to_path_buf();
    let (retention_done_tx, retention_done_rx) = mpsc::sync_channel(1);
    let retention = thread::spawn(move || {
        let result = execute_code_generation_retention(
            &retention_root,
            plan,
            CodeGenerationRetentionModeV1::Apply,
            UtcMicros(73),
            None,
        );
        retention_done_tx
            .send(result)
            .expect("report retention completion");
    });

    // Publication holds the canonical lock through pointer attachment.
    // Retention must settle as typed busy instead of blocking or unlinking the
    // destination from its stale plan.
    let early_retention = retention_done_rx.recv_timeout(Duration::from_secs(2));
    control.resume();
    let descriptor = publisher
        .join()
        .expect("publication thread")
        .expect("publish text artifact");
    let retention_result = match early_retention {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => retention_done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("retention completes after publication releases the store lock"),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            panic!("retention thread disconnected before reporting its outcome")
        }
    };
    retention.join().expect("retention thread");

    assert_eq!(descriptor.artifact_file, artifact_file);
    assert!(
        artifact_path.is_file(),
        "a successful descriptor must always retain its content-addressed bytes"
    );
    assert!(
        retention_result.is_err(),
        "the stale orphan plan must be rejected after pointer attachment"
    );
}

/// A held slot lock is not projection work: concurrent probes and a no-op
/// advance over ready owners take it too. Reading the contention as work
/// stamped a phantom continuation that kept freshness `verifying`.
#[test]
fn a_held_idle_projection_slot_is_not_text_projection_work() {
    let fixture = GitFixture::new(ALPHA_LIB_V1);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    let latest = scheduler.latest_complete().expect("latest generation");
    while !latest.query_owners_are_ready() {
        latest.advance_text_serving(1).expect("advance text build");
    }
    assert!(!latest.text_projection_needs_work());

    let held_slot = latest.text_projection_build.lock_slot();
    assert!(
        !latest.text_projection_needs_work(),
        "another holder of an idle slot is not projection work"
    );
    drop(held_slot);
}

/// The artifact seals its clone index with its lexical rows, so the owners
/// that serve search serve clone lookups at once: no work is left behind
/// the first seal, and the clone status is ready (stale only when the source
/// moved on).
#[test]
fn clone_index_is_ready_when_the_artifact_first_seals() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn alpha() { one(); two(); three(); four(); five(); six(); seven(); eight(); nine(); ten(); }\npub fn beta() { one(); two(); three(); four(); five(); six(); seven(); eight(); nine(); ten(); }\n",
    )]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    let latest = scheduler.latest_complete().expect("latest generation");
    assert!(matches!(
        latest.clone_index_status(false, None),
        tracedecay_contracts::code_index_freshness::CodeCloneIndexStatusV1::Unavailable { .. }
    ));
    while !latest.query_owners_are_ready() {
        latest.advance_text_serving(1).expect("advance text build");
    }
    assert!(
        !latest.text_projection_needs_work(),
        "the first seal must leave no clone work behind"
    );
    let status = latest.clone_index_status(false, None);
    let tracedecay_contracts::code_index_freshness::CodeCloneIndexStatusV1::Ready { observation } =
        status
    else {
        panic!("clone data must be available when the artifact first seals, got {status:?}");
    };
    assert_eq!(
        (
            observation.coverage.source_bodies,
            observation.coverage.eligible_source_bodies,
            observation.coverage.conservative_normalized_bodies,
        ),
        (Some(2), Some(2), Some(2)),
        "conservative exact postings cover both eligible bodies at the first seal"
    );
    assert!(observation.resources.peak_scratch_memory_bytes.is_some());
    let artifact_path = active_text_artifact_path(store.path());
    let revision: u32 = rusqlite::Connection::open(&artifact_path)
        .expect("open sealed artifact")
        .query_row(
            "SELECT format_revision FROM artifact_state WHERE singleton = 1",
            [],
            |row| row.get(0),
        )
        .expect("read sealed revision");
    assert_eq!(
        observation.artifact_format_revision,
        Some(revision),
        "clone readiness reports the revision the first seal wrote"
    );
    let metadata = latest
        .text_projection_metadata()
        .expect("projection metadata");
    let control = UninterruptibleCodeIndexControlV1;
    CodeLexicalArtifactBuilderV1::open_or_resume_with_memory_budget_and_control(
        &artifact_path,
        metadata.clone(),
        CODE_LEXICAL_ARTIFACT_BUILD_MEMORY_BUDGET_BYTES_V1,
        &control,
    )
    .expect("the current artifact revision opens");
    let previous = i64::from(CODE_LEXICAL_ARTIFACT_FORMAT_REVISION_V1) - 1;
    {
        let connection = rusqlite::Connection::open(&artifact_path).expect("open sealed artifact");
        assert_eq!(
            connection
                .execute(
                    "UPDATE artifact_state SET format_revision = ?1 WHERE singleton = 1",
                    [previous],
                )
                .expect("write the previous format revision"),
            1
        );
    }
    let opened = CodeLexicalArtifactBuilderV1::open_or_resume_with_memory_budget_and_control(
        &artifact_path,
        metadata,
        CODE_LEXICAL_ARTIFACT_BUILD_MEMORY_BUDGET_BYTES_V1,
        &control,
    );
    let Err(error) = opened else {
        panic!("the previous artifact revision is refused");
    };
    assert!(
        matches!(
            error,
            CodeLexicalArtifactErrorV1::Incompatible(ref message)
                if message == &format!("format revision {previous} is unsupported")
        ),
        "previous revision reached the wrong rejection: {error}"
    );
    let staging = std::fs::read_dir(code_text_artifact_staging_root(store.path()))
        .expect("artifacts root")
        .map(|entry| entry.expect("artifact entry").file_name())
        .filter(|name| name.to_string_lossy().ends_with(".staging"))
        .collect::<Vec<_>>();
    assert!(
        staging.is_empty(),
        "no second build follows the seal: {staging:?}"
    );
    assert!(matches!(
        latest.clone_index_status(true, None),
        tracedecay_contracts::code_index_freshness::CodeCloneIndexStatusV1::Stale { .. }
    ));
}

// Holding the text projection slot across the await is the scenario, not an
// oversight: the read under test must answer without joining a slice that
// owns the slot. The guard is released before shutdown.
#[allow(clippy::await_holding_lock)]
#[tokio::test]
async fn dashboard_freshness_does_not_join_a_text_projection_slice() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn alpha() { one(); two(); three(); four(); five(); six(); seven(); eight(); nine(); ten(); }\n",
    )]);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount worktree");
    let latest = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    while !latest.query_owners_are_ready() {
        latest.advance_text_serving(1).expect("advance text build");
    }
    // Clone readiness reports stale while the seating pass is still verifying
    // source, so start from the settled owner this test is about.
    wait_for_settled_owner(&registry, fixture.path()).await;

    // The slot stays held for the whole read, so a read that joined the slice
    // would never complete. The ceiling is a failure bound for that hang, not
    // a latency bound: a loaded host takes more than 100 ms to schedule a read
    // that completes in 2 ms (#4238).
    let held_slot = latest.text_projection_build.lock_slot();
    let freshness = tokio::time::timeout(
        SERVING_SEAT_FAILURE_CEILING,
        registry.dashboard_freshness(fixture.path()),
    )
    .await
    .expect("dashboard freshness must not wait for the text projection slice")
    .expect("mounted dashboard freshness");
    assert!(matches!(
        freshness.clone_index,
        Some(tracedecay_contracts::code_index_freshness::CodeCloneIndexStatusV1::Ready { .. })
    ));

    drop(held_slot);
    registry.shutdown().await;
}

/// The clone census is a property of the sealed artifact: the seal computes
/// it once and binds it into the receipt. Status therefore reports it on the
/// first read after the owners install, and a restarted registry that
/// reopens the retained artifact reports the same census without computing
/// it again.
#[tokio::test]
async fn dashboard_freshness_reports_the_sealed_clone_census_across_a_restart() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn alpha() { one(); two(); three(); four(); five(); six(); seven(); eight(); nine(); ten(); }\npub fn beta() { one(); two(); three(); four(); five(); six(); seven(); eight(); nine(); ten(); }\n",
    )]);
    let store = TempDir::new().expect("store root");
    let mut reported = Vec::new();
    for incarnation in 0..2 {
        let registry = CodeIndexSchedulerRegistryV1::new(1);
        registry
            .mount_worktree(
                test_project_id(),
                fixture.path(),
                store.path().to_path_buf(),
            )
            .await
            .expect("mount worktree");
        let latest = wait_for_queryable_text_generation(&registry, fixture.path()).await;
        while !latest.query_owners_are_ready() {
            latest.advance_text_serving(1).expect("advance text owners");
        }
        // Clone readiness reports stale while the seating pass still verifies
        // source; the census claim is about the settled owner's first read.
        wait_for_settled_owner(&registry, fixture.path()).await;
        let freshness = registry
            .dashboard_freshness(fixture.path())
            .await
            .expect("mounted dashboard freshness");
        let Some(tracedecay_contracts::code_index_freshness::CodeCloneIndexStatusV1::Ready {
            observation,
        }) = freshness.clone_index.clone()
        else {
            panic!(
                "incarnation {incarnation}: the sealed census must be ready on the first status read, got {freshness:?}"
            );
        };
        reported.push((
            observation.coverage.source_bodies,
            observation.coverage.eligible_source_bodies,
            observation.coverage.unique_payloads,
            observation.coverage.conservative_normalized_bodies,
        ));
        registry.shutdown().await;
    }
    assert_eq!(
        reported,
        vec![
            (Some(2), Some(2), Some(1), Some(2)),
            (Some(2), Some(2), Some(1), Some(2)),
        ]
    );
}

#[tokio::test]
async fn a_proven_seat_serves_admission_without_asking_the_worker() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn alpha() { one(); two(); three(); four(); five(); six(); seven(); eight(); nine(); ten(); }\n",
    )]);
    let retained_store = TempDir::new().expect("retained store root");
    let mut scheduler = scheduler(
        &fixture,
        retained_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    let latest = scheduler.latest_complete().expect("latest generation");
    while !latest.query_owners_are_ready() {
        latest.advance_text_serving(1).expect("advance text build");
    }

    let registry_store = TempDir::new().expect("registry store root");
    let (registry, scope) =
        mounted_core_query_worktree_with_one_permit(&fixture, &registry_store).await;
    // Settle the registry's own worker first so the pending-wake slot this
    // test reads belongs to the query alone.
    settle_text_projection(&registry, fixture.path()).await;
    let admission = quiesced_background_reconcile_admission(&registry, fixture.path()).await;
    {
        let mounted = registry.mounted.lock().await;
        let worktree = mounted
            .get(&canonical_existing_identity(fixture.path()).expect("canonical root"))
            .expect("mounted worktree");
        // Generation identity binds the capture instant (`captured_at` is in
        // the intake digest), so the crafted owner and the registry's own
        // capture of the same checkout never share an id. Seat the crafted
        // owner too: a text owner that is not the seated generation is a state
        // the daemon never produces.
        *worktree
            .serving_generation
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(latest.clone());
        *worktree
            .text_generation
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some(latest.text_generation_handle());
        let serving_generation = worktree
            .serving_generation
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .expect("the injected text owner has a serving seat")
            .generation()
            .manifest()
            .generation_id
            .clone();
        assert_eq!(
            serving_generation,
            latest.metadata().manifest().generation_id,
            "the test must search the seated generation"
        );
    }

    // Bind the seat's source proof, the state a settled mount reaches. The
    // read below then has nothing left to verify.
    let source_freshness = registry
        .source_freshness_for_root(fixture.path())
        .await
        .expect("mounted source fence");
    let witness = source_freshness
        .source_currency_witness_for(
            &latest.metadata().manifest().generation_id,
            &latest.metadata().snapshot().content_identity,
        )
        .expect("the seated owner's snapshot is the one the fence proved");
    *registry
        .serving_source_witness_for_root(fixture.path())
        .await
        .expect("mounted serving witness")
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(witness);
    // Not cleared: the slot is the only place an outstanding worker tail is
    // visible, and wiping it here would hide the very state this test reads.
    assert_eq!(
        registry.pending_wake_micros_for_scope(&scope).await,
        Some(0),
        "the fixture must reach the search with nothing outstanding"
    );

    let executed = registry
        .execute_query_search(&scope, core_search_request("alpha"))
        .await
        .expect("the seated owners are admissible");
    assert!(
        ranks_symbol(&ranked_symbol_names(&executed, &latest), "alpha"),
        "the query must return the alpha symbol"
    );
    assert_eq!(
        registry.pending_wake_micros_for_scope(&scope).await,
        Some(0),
        "a search whose owners are ready under a current proof must ask the \
         worker for nothing: the pending-wake slot is what the freshness \
         ladder reports as `verifying`"
    );

    drop(admission);
    registry.shutdown().await;
}

#[cfg(unix)]
#[test]
fn text_artifact_builder_creates_an_owner_private_artifacts_root() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn private_artifact() {}\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    let latest = scheduler.latest_complete().expect("latest generation");

    let _ = latest
        .advance_text_serving(1)
        .expect("start text-artifact build");

    let mode = std::fs::symlink_metadata(code_text_artifact_staging_root(store.path()))
        .expect("artifacts-root metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o700, "the artifact namespace must be owner-private");
}

#[cfg(unix)]
#[test]
fn text_artifact_publish_rejects_a_permissive_artifacts_root() {
    use std::os::unix::fs::PermissionsExt;

    struct NeverCancelled;

    impl CodeIndexExecutionControlV1 for NeverCancelled {
        fn is_cancelled(&self) -> bool {
            false
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn private_publish() {}\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    let latest = scheduler.latest_complete().expect("latest generation");
    let artifact_store = latest.text_artifact_store.clone();
    let generation = latest.generation();
    let sealed_identity = artifact_store
        .sealed_identity(&generation.manifest().generation_id)
        .expect("sealed generation identity");
    let artifacts_root = store.path().join("code-text-artifacts-v1");
    std::fs::create_dir(&artifacts_root).expect("create artifacts root");
    std::fs::set_permissions(&artifacts_root, std::fs::Permissions::from_mode(0o755))
        .expect("make artifacts root permissive");
    let staging = artifacts_root.join("artifact.staging");
    std::fs::write(&staging, b"private artifact bytes").expect("write staging artifact");

    assert!(
        matches!(
            artifact_store.publish(
                &staging,
                &generation.manifest().generation_id,
                &sealed_identity,
                &test_content_key(),
                &NeverCancelled,
            ),
            Err(tracedecay_query::retrieval::RetrievalPortError::Contract(_))
        ),
        "publication must fail closed instead of accepting a permissive artifact namespace"
    );
    assert!(staging.is_file(), "refusal must preserve staging evidence");
}

#[test]
fn text_artifact_publish_refuses_a_busy_generation_store_and_retries() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retry_publish() {}\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    let latest = scheduler.latest_complete().expect("latest generation");
    let artifact_store = latest.text_artifact_store.clone();
    let generation_id = latest.generation().manifest().generation_id.clone();
    let sealed_identity = artifact_store
        .sealed_identity(&generation_id)
        .expect("sealed generation identity");
    let artifacts_root = store.path().join("code-text-artifacts-v1");
    tracedecay_private_fs::create_private_directory(&artifacts_root)
        .expect("create private artifacts root");
    let staging = artifacts_root.join("busy-publish.staging");
    let mut staging_file =
        tracedecay_private_fs::create_private_file(&staging).expect("create staging artifact");
    std::io::Write::write_all(&mut staging_file, b"busy publication")
        .expect("write staging artifact");
    drop(staging_file);

    let lock = acquire_code_generation_store_lock(store.path()).expect("hold generation store");
    let publish_store = artifact_store.clone();
    let publish_generation = generation_id.clone();
    let publish_identity = sealed_identity.clone();
    let publish_staging = staging.clone();
    let (sent, received) = mpsc::sync_channel(1);
    let blocked = thread::spawn(move || {
        sent.send(publish_store.publish(
            &publish_staging,
            &publish_generation,
            &publish_identity,
            &test_content_key(),
            &UninterruptibleCodeIndexControlV1,
        ))
        .expect("return publication outcome");
    });
    assert!(matches!(
        received
            .recv_timeout(SERVING_SEAT_FAILURE_CEILING)
            .expect("busy publication must settle without waiting"),
        Err(RetrievalPortError::AuthorityUnavailable(_))
    ));
    drop(lock);
    blocked.join().expect("publication attempt exits");

    artifact_store
        .publish(
            &staging,
            &generation_id,
            &sealed_identity,
            &test_content_key(),
            &UninterruptibleCodeIndexControlV1,
        )
        .expect("publication retries after the store owner releases");
}

#[cfg(unix)]
#[test]
fn text_artifact_publish_rejects_a_symlink_artifacts_root() {
    use std::os::unix::fs::symlink;

    struct NeverCancelled;

    impl CodeIndexExecutionControlV1 for NeverCancelled {
        fn is_cancelled(&self) -> bool {
            false
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn symlink_publish() {}\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    let latest = scheduler.latest_complete().expect("latest generation");
    let artifact_store = latest.text_artifact_store.clone();
    let generation = latest.generation();
    let sealed_identity = artifact_store
        .sealed_identity(&generation.manifest().generation_id)
        .expect("sealed generation identity");
    let foreign_root = TempDir::new().expect("foreign artifact root");
    let artifacts_root = store.path().join("code-text-artifacts-v1");
    symlink(foreign_root.path(), &artifacts_root).expect("create artifact-root symlink");
    let staging = artifacts_root.join("artifact.staging");
    std::fs::write(&staging, b"foreign artifact bytes").expect("write foreign staging artifact");

    assert!(
        matches!(
            artifact_store.publish(
                &staging,
                &generation.manifest().generation_id,
                &sealed_identity,
                &test_content_key(),
                &NeverCancelled,
            ),
            Err(tracedecay_query::retrieval::RetrievalPortError::Contract(_))
        ),
        "publication must not traverse a symlink artifact namespace"
    );
    assert!(
        staging.is_file(),
        "refusal must preserve foreign staging bytes"
    );
}

#[test]
fn missing_durable_text_artifact_is_withdrawn_and_rebuilt() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn rebuilt() {}\n")]);
    let store = TempDir::new().expect("store root");
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("publish"));
        let latest = scheduler.latest_complete().expect("latest generation");
        while !latest
            .advance_text_serving(64)
            .expect("build initial text artifact")
        {}
    }
    let artifact_path = active_text_artifact_path(store.path());
    std::fs::remove_file(&artifact_path).expect("remove derived artifact");

    let scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let latest = scheduler.latest_complete().expect("restored generation");
    while !latest
        .advance_text_serving(64)
        .expect("withdraw and rebuild missing artifact")
    {}

    assert!(latest.query_owners_are_ready());
    assert!(
        !latest
            .text_projection_failed
            .load(std::sync::atomic::Ordering::Acquire)
    );
    assert!(active_text_artifact_path(store.path()).is_file());
}

#[test]
fn cold_owner_warmup_seats_every_query_owner_in_one_build() {
    let fixture = GitFixture::new(&[
        ("src/lib.rs", "pub fn cold_activation() {}\n"),
        ("src/second.rs", "pub fn second_unit() -> usize { 2 }\n"),
        ("src/third.rs", "pub fn third_unit() -> usize { 3 }\n"),
    ]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    let latest = scheduler.latest_complete().expect("latest generation");

    assert!(
        !latest.query_owners_are_ready(),
        "a freshly published generation must start cold"
    );
    latest
        .production_query_owners()
        .expect("cold owner warmup must drive the artifact build to completion");
    assert!(
        latest.query_owners_are_ready(),
        "owner warmup must leave the text serving owners installed"
    );
    assert!(
        !latest.text_projection_needs_work(),
        "owner warmup leaves no clone work behind"
    );
}

/// `query_owners_are_ready` is the sole exact/lexical bit for the published
/// seat gate and the full graph-replay skip, both directions.
///
/// Owners-ready must admit seat/replay; owners absent must refuse both.
#[test]
fn query_owners_ready_admits_seat_and_replay_both_directions() {
    use super::super::registry::GraphSeatGateV1;

    let fixture = GitFixture::new(&[
        ("src/lib.rs", "pub fn cold_activation() {}\n"),
        ("src/second.rs", "pub fn second_unit() -> usize { 2 }\n"),
        ("src/third.rs", "pub fn third_unit() -> usize { 3 }\n"),
    ]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    let latest = scheduler.latest_complete().expect("latest generation");

    // Direction: lexical-incomplete → owners not ready → seat denies, replay waits.
    assert!(
        !latest.query_owners_are_ready(),
        "a freshly published generation has no exact/lexical owners yet"
    );
    assert_eq!(
        GraphSeatGateV1::decide(true, false, true, true, latest.query_owners_are_ready()),
        GraphSeatGateV1::PublishedTextOwnerUnavailable,
        "published seat gate must refuse while exact/lexical owners are absent"
    );
    assert!(
        !latest.query_owners_are_ready(),
        "full graph replay skip uses the same owners-ready bit and must wait"
    );

    latest
        .production_query_owners()
        .expect("cold owner warmup must install exact/lexical owners");

    // Direction: owners-ready → seat admits, replay admits.
    assert!(latest.query_owners_are_ready(), "query owners ready");
    assert_eq!(
        GraphSeatGateV1::decide(true, false, true, true, latest.query_owners_are_ready()),
        GraphSeatGateV1::Prepare,
        "published seat gate admits on owners-ready"
    );
}

#[test]
fn corrupt_durable_text_artifact_is_quarantined_and_rebuilt() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn repaired() {}\n")]);
    let store = TempDir::new().expect("store root");
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("publish"));
        let latest = scheduler.latest_complete().expect("latest generation");
        while !latest
            .advance_text_serving(64)
            .expect("build initial text artifact")
        {}
    }
    let artifact_path = active_text_artifact_path(store.path());
    let artifact_len = usize::try_from(
        std::fs::metadata(&artifact_path)
            .expect("artifact metadata")
            .len(),
    )
    .expect("artifact length fits usize");
    std::fs::write(&artifact_path, vec![0xa5; artifact_len])
        .expect("corrupt derived artifact bytes");

    let scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let latest = scheduler.latest_complete().expect("restored generation");
    while !latest
        .advance_text_serving(64)
        .expect("withdraw and rebuild corrupt artifact")
    {}

    assert!(latest.query_owners_are_ready());
    let repaired =
        std::fs::read(active_text_artifact_path(store.path())).expect("repaired artifact bytes");
    assert_ne!(repaired, vec![0xa5; artifact_len]);
}

#[test]
fn incompatible_published_text_artifact_is_withdrawn_and_rebuilt() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn migrated() {}\n")]);
    let store = TempDir::new().expect("store root");
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("publish"));
        let latest = scheduler.latest_complete().expect("latest generation");
        while !latest
            .advance_text_serving(64)
            .expect("build current-format text artifact")
        {}
    }
    let incompatible_path = rewrite_active_text_artifact_format_revision(
        store.path(),
        u64::from(CODE_LEXICAL_ARTIFACT_FORMAT_REVISION_V1 - 1),
    );

    let scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let latest = scheduler.latest_complete().expect("restored generation");
    let mut passes = 0_usize;
    while !latest
        .advance_text_serving(64)
        .expect("withdraw incompatible head and rebuild")
    {
        passes += 1;
        assert!(
            passes < 10_000,
            "incompatible artifact rebuild did not converge"
        );
    }

    assert!(latest.query_owners_are_ready());
    assert_ne!(active_text_artifact_path(store.path()), incompatible_path);
    assert!(
        incompatible_path.is_file(),
        "an incompatible immutable artifact remains bounded orphan evidence for retention"
    );
}

#[test]
fn published_text_artifact_with_stale_search_revision_is_rebuilt() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn migrated() {}\n")]);
    let store = TempDir::new().expect("store root");
    let control = UninterruptibleCodeIndexControlV1;
    let previous_path = {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("publish generation"));
        let latest = scheduler.latest_complete().expect("latest generation");
        let generation_id = latest.metadata.manifest().generation_id.clone();
        let sealed_identity = latest
            .text_artifact_store
            .sealed_identity(&generation_id)
            .expect("sealed identity");
        let mut source = latest
            .take_preopened_source_or_open(&sealed_identity, &control)
            .expect("verified source");
        let mut metadata = latest.text_projection_metadata().expect("current metadata");
        // Pre-qualified-name artifacts must be withdrawn before serving even
        // when the source generation itself has not changed.
        metadata.lexical_retriever_revision =
            ComponentRevision::new("retriever.lexical.daemon.v1").expect("previous revision");
        assert_ne!(
            metadata.lexical_retriever_revision.as_str(),
            tracedecay_query::retrieval::QUERY_LEXICAL_RETRIEVER_REVISION_V1,
            "the fixture must build an artifact under a revision the scheduler no longer serves"
        );
        let root = store.path().join("code-text-artifacts-v1");
        tracedecay_private_fs::create_private_directory(&root).expect("private artifacts root");
        let staging = root.join(".previous-search.staging");
        let mut builder = CodeLexicalArtifactBuilderV1::create(&staging, metadata.clone())
            .expect("previous-revision artifact builder");
        let mut read_pass = source
            .begin_read_pass(&control)
            .expect("verified source read pass");
        let source_receipt = loop {
            match source
                .next_page(&control, read_pass.as_mut())
                .expect("verified page")
            {
                VerifiedSealedLexicalPageReadV1::Page(page) => {
                    builder.append_page(&page, &control).expect("append page");
                }
                VerifiedSealedLexicalPageReadV1::Complete(receipt) => break receipt,
            }
        };
        drop(read_pass);
        let verified = loop {
            match builder
                .advance_finalization(&source_receipt, 4_096, &control)
                .expect("finalize previous-revision artifact")
            {
                CodeLexicalArtifactFinalizationStepV1::Pending { .. } => {}
                CodeLexicalArtifactFinalizationStepV1::Ready(receipt) => break receipt,
            }
        };
        drop(builder);
        // This is a valid artifact with stale search semantics, not corrupt
        // bytes or an unsupported container format.
        CodeLexicalArtifactReaderV1::open_with_control(
            &staging,
            &verified,
            &metadata,
            CODE_LEXICAL_ARTIFACT_QUERY_CACHE_BUDGET_BYTES_V1,
            &control,
        )
        .expect("historical metadata remains readable");
        latest
            .text_artifact_store
            .publish(
                &staging,
                &generation_id,
                &sealed_identity,
                &test_content_key(),
                &control,
            )
            .expect("publish previous-revision artifact");
        active_text_artifact_path(store.path())
    };
    let scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let latest = scheduler.latest_complete().expect("restored generation");
    assert!(
        !latest
            .advance_text_serving(1)
            .expect("reject stale search revision"),
        "an incompatible search artifact must rebuild before serving"
    );
    let mut passes = 0;
    while !latest
        .advance_text_serving(64)
        .expect("rebuild current search fields")
    {
        passes += 1;
        assert!(passes < 10_000, "search-revision rebuild did not converge");
    }
    assert!(latest.query_owners_are_ready());
    assert_ne!(active_text_artifact_path(store.path()), previous_path);
    assert!(
        previous_path.is_file(),
        "retention owns the superseded artifact"
    );
}

/// A projection whose final source page fills exactly on its last file's last
/// record is convergeable, and the durable text lane must converge it.
///
/// A completed source mints one terminal read that emits no record and only
/// normalizes the exhausted file position, so its live cursor sits one file
/// rollover past the last durably accepted page exactly when that page filled
/// on a file boundary. Holding the builder's durable progress against that
/// normalized cursor, instead of against the completion receipt, reports a
/// deterministic contract violation, which parks the text projection as
/// unconvergeable and leaves the complete serving seat permanently empty.
#[test]
fn page_aligned_final_source_page_converges_the_text_projection() {
    // A whole-page multiple of symbols in one file keeps the last page filling
    // on the file's last record for any per-symbol chunk count.
    let source = (0..super::super::TEXT_ARTIFACT_PAGE_CHUNKS_V1 * 2).fold(
        String::new(),
        |mut source, index| {
            writeln!(&mut source, "fn a{index}() {{}}").expect("write page-aligned source fixture");
            source
        },
    );
    let fixture = GitFixture::new(&[("src/lib.rs", source.as_str())]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish"));
    let latest = scheduler.latest_complete().expect("latest generation");
    let mut passes = 0_usize;
    while !latest
        .advance_text_serving(64)
        .expect("a page-aligned projection converges")
    {
        passes += 1;
        assert!(
            passes < 10_000,
            "page-aligned text projection did not converge"
        );
    }
    assert!(latest.query_owners_are_ready());
    let progress = build_progress_snapshot(&scheduler);
    // Clone-body lanes mint their own pages after chunk pages. Chunk packing
    // must still land on the page-record bound; clone-body pages may add
    // additional page ordinals beyond the chunk-only count.
    let page_chunks = super::super::TEXT_ARTIFACT_PAGE_CHUNKS_V1 as u64;
    assert_eq!(
        progress.committed_chunks % page_chunks,
        0,
        "chunk pages must remain record-full so the final chunk page ends on a chunk boundary"
    );
    assert!(
        progress.committed_pages * page_chunks >= progress.committed_chunks,
        "clone-body pages may follow chunk pages but must not shrink chunk packing"
    );
    assert_eq!(
        progress.committed_imports, 0,
        "an import record would commit a partial page and break the alignment"
    );
}

#[test]
fn incompatible_partial_text_artifact_is_discarded_and_rebuilt() {
    let source = (0..256).fold(String::new(), |mut source, index| {
        writeln!(
            &mut source,
            "pub fn staged_{index}() -> usize {{ {index} }}"
        )
        .expect("write staged source fixture");
        source
    });
    let fixture = GitFixture::new(&[("src/lib.rs", source.as_str())]);
    let store = TempDir::new().expect("store root");
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("publish"));
        let latest = scheduler.latest_complete().expect("latest generation");
        assert!(
            !latest
                .advance_text_serving(1)
                .expect("start bounded text artifact build"),
            "one page must leave resumable staging state"
        );
    }
    let artifacts_root = code_text_artifact_staging_root(store.path());
    let staging_path = std::fs::read_dir(&artifacts_root)
        .expect("read artifacts root")
        .map(|entry| entry.expect("artifact entry").path())
        .find(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(".staging"))
        })
        .expect("partial staging database");
    {
        let connection =
            rusqlite::Connection::open(&staging_path).expect("open partial staging database");
        assert_eq!(
            connection
                .execute(
                    "UPDATE artifact_state SET format_revision = ?1",
                    [i64::from(CODE_LEXICAL_ARTIFACT_FORMAT_REVISION_V1 - 1)],
                )
                .expect("rewrite staging format revision"),
            1
        );
    }

    let scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let latest = scheduler.latest_complete().expect("restored generation");
    let mut passes = 0_usize;
    while !latest
        .advance_text_serving(64)
        .expect("discard incompatible staging and rebuild")
    {
        passes += 1;
        assert!(
            passes < 10_000,
            "incompatible staging rebuild did not converge"
        );
    }

    assert!(latest.query_owners_are_ready());
    assert!(active_text_artifact_path(store.path()).is_file());
}

#[test]
fn invalid_partial_text_artifact_cursor_is_discarded_and_rebuilt() {
    let mut source = "import { readFileSync } from 'node:fs';\n".to_owned();
    for index in 0..256 {
        writeln!(
            &mut source,
            "export function staleCursor{index}(): number {{ return {index}; }}"
        )
        .expect("write staged source fixture");
    }
    let fixture = GitFixture::new(&[("src/lib.ts", source.as_str())]);
    let store = TempDir::new().expect("store root");
    let (generation_id, snapshot) = {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("publish"));
        let latest = scheduler.latest_complete().expect("latest generation");
        assert!(
            !latest
                .advance_text_serving(1)
                .expect("start bounded text artifact build"),
            "one page must leave resumable staging state"
        );
        (
            latest.metadata().manifest().generation_id.clone(),
            latest.metadata().snapshot().clone(),
        )
    };
    let artifacts_root = code_text_artifact_staging_root(store.path());
    let staging_path = std::fs::read_dir(&artifacts_root)
        .expect("read artifacts root")
        .map(|entry| entry.expect("artifact entry").path())
        .find(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(".staging"))
        })
        .expect("partial staging database");
    {
        let connection =
            rusqlite::Connection::open(&staging_path).expect("open partial staging database");
        let cursor_bytes: Vec<u8> = connection
            .query_row(
                "SELECT next_cursor FROM source_page_cursors ORDER BY page_ordinal DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .expect("read persisted cursor");
        let mut cursor: Vec<serde_json::Value> =
            serde_json::from_slice(&cursor_bytes).expect("decode persisted cursor");
        assert_eq!(
            cursor[1].as_u64(),
            Some(0),
            "cursor must remain in its file"
        );
        assert!(
            cursor[3].as_u64().is_some_and(|ordinal| ordinal > 0),
            "first page must advance within the file's chunks"
        );
        // Rewind the chunk ordinal while leaving a non-zero import ordinal so
        // restore_cursor_classified refuses the authenticated-but-impossible
        // mid-file position (chunk < count && import != 0).
        // Persisted layout: [3]=next_chunk_ordinal, [8]=next_import_ordinal.
        cursor[3] = serde_json::Value::from(0_u64);
        cursor[8] = serde_json::Value::from(1_u64);

        let text = |index: usize| {
            cursor[index]
                .as_str()
                .expect("cursor digest field")
                .as_bytes()
        };
        let number = |index: usize| cursor[index].as_u64().expect("cursor numeric field");
        let mut hasher = Sha256::new();
        hasher.update(b"tracedecay.sealed-lexical-cursor.v1\0");
        hasher.update(
            u64::try_from(text(0).len())
                .expect("digest length")
                .to_le_bytes(),
        );
        hasher.update(text(0));
        // Integrity order matches VerifiedSealedLexicalCursorV1::integrity_digest:
        // file_ord, file_off, chunk_ord, import_ord, clone_ord, page_ord,
        // emitted_chunks, emitted_payload, emitted_imports, emitted_import_bytes,
        // emitted_clones, emitted_clone_bytes.
        for index in [1, 2, 3, 8, 4, 5, 6, 7, 9, 10, 11, 12] {
            hasher.update(number(index).to_le_bytes());
        }
        for index in [13, 14] {
            hasher.update(
                u64::try_from(text(index).len())
                    .expect("digest length")
                    .to_le_bytes(),
            );
            hasher.update(text(index));
        }
        cursor[15] = serde_json::Value::from(format!(
            "sha256:{}",
            encode_lowercase_hex(&hasher.finalize())
        ));
        let cursor_bytes = serde_json::to_vec(&cursor).expect("encode invalid persisted cursor");
        connection
            .execute_batch("DROP TRIGGER immutable_source_page_cursors_update")
            .expect("open immutable page fixture for corruption");
        assert_eq!(
            connection
                .execute(
                    "UPDATE source_page_cursors SET next_cursor = ?1 WHERE page_ordinal = \
                     (SELECT MAX(page_ordinal) FROM source_page_cursors)",
                    [cursor_bytes],
                )
                .expect("rewrite persisted cursor"),
            1
        );
        connection
            .execute_batch(
                "CREATE TRIGGER immutable_source_page_cursors_update BEFORE UPDATE ON source_page_cursors \
                 BEGIN SELECT RAISE(ABORT, 'immutable lexical source page cursors'); END",
            )
            .expect("restore immutable page contract");
    }

    let scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let latest = scheduler.latest_complete().expect("restored generation");
    assert_eq!(latest.metadata().manifest().generation_id, generation_id);
    assert_eq!(latest.metadata().snapshot(), &snapshot);
    let mut passes = 0_usize;
    while !latest
        .advance_text_serving(64)
        .expect("discard invalid cursor and rebuild")
    {
        passes += 1;
        assert!(passes < 10_000, "invalid cursor rebuild did not converge");
    }

    assert!(latest.query_owners_are_ready());
    assert!(active_text_artifact_path(store.path()).is_file());
    assert!(
        !staging_path.exists(),
        "invalid resumable staging state must not survive repair"
    );
}

#[test]
fn reader_reservation_refusal_precedes_missing_artifact_access() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn reserved_first() {}\n")]);
    let store = TempDir::new().expect("store root");
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("publish"));
        let latest = scheduler.latest_complete().expect("latest generation");
        while !latest
            .advance_text_serving(64)
            .expect("build initial text artifact")
        {}
    }
    let artifact_path = active_text_artifact_path(store.path());
    std::fs::remove_file(&artifact_path).expect("remove derived artifact");

    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    scheduler.bind_resident_memory(ledger_memory(
        std::num::NonZeroU64::new(1024 * 1024).expect("tight memory limit"),
    ));
    let latest = scheduler.latest_complete().expect("restored generation");
    assert!(
        matches!(
            latest.advance_text_serving(1),
            Err(tracedecay_query::retrieval::RetrievalPortError::ResidentMemoryRefused(_))
        ),
        "the reservation gate must win before the missing path is inspected"
    );
    assert!(
        !artifact_path.exists(),
        "reservation refusal must not touch or recreate the missing path"
    );
    assert!(latest.text_projection_needs_work());
}

#[test]
fn overlapping_text_builds_share_one_admission_watermark_headroom() {
    let limit = NonZeroU64::new(1_000).expect("nonzero process ceiling");
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::new(ResidentMemoryPressureV1::with_sampler(
            limit,
            Arc::new(|| None),
        )),
    ));
    let key = ResidentMemoryKeyV1 {
        project_id: ProjectId::new("project.overlapping-text-builds").expect("project"),
        worktree_id: WorktreeId::new("worktree.overlapping-text-builds").expect("worktree"),
        generation_id: CodeGenerationId::new("generation.overlapping-text-builds")
            .expect("generation"),
        component: ResidentMemoryComponentIdV1::new("code-text-artifact-build").expect("component"),
    };
    let requested = NonZeroU64::new(300).expect("nonzero build request");
    let builds = [(); 3].map(|()| {
        authority
            .reserve_up_to(
                key.clone(),
                requested,
                authority.admission_watermark_bytes(),
            )
            .expect("each build fits beneath the shared 900-byte watermark")
    });

    assert_eq!(
        authority.snapshot().used_bytes,
        900,
        "the retained ledger owns the three build ceilings, not three margins"
    );
    assert!(matches!(
        authority.reserve_up_to(
            key,
            NonZeroU64::new(100).expect("remaining hard-limit room"),
            authority.admission_watermark_bytes(),
        ),
        Err(ResidentMemoryAdmissionFailureV1::ReservationCeiling {
            used_bytes: 900,
            requested_bytes: 100,
            limit_bytes: 900,
        })
    ));
    drop(builds);
    assert_eq!(authority.snapshot().used_bytes, 0);
}

#[test]
fn retained_text_admission_reports_its_block_and_recovers_after_headroom_release() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn reserved_until_release() {}\n")]);
    let store = TempDir::new().expect("store root");
    let limit = NonZeroU64::new(4 * 1024 * 1024 * 1024).expect("test process limit");
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(|| {
            Some(ProcessResidentSampleV1 {
                resident_bytes: 0,
                unreclaimable_bytes: 0,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        }),
    ));
    let memory = Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::clone(&pressure),
    ));
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        scheduler.bind_resident_memory(Arc::clone(&memory));
        published(scheduler.reconcile_now().expect("seal source generation"));
    }
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    scheduler.bind_resident_memory(Arc::clone(&memory));
    let text = scheduler
        .servable_retained_text_generation()
        .expect("publication store")
        .expect("retained sealed text generation");
    let scanned = build_progress_snapshot(&scheduler);
    assert_eq!(scanned.phase, CodeIndexBuildPhaseV1::SourceScan);
    assert_eq!(scanned.blocked_reason, None);
    let build_floor = u64::try_from(CODE_LEXICAL_ARTIFACT_BUILD_MEMORY_BUDGET_BYTES_V1)
        .expect("build floor fits u64");
    let held_bytes = memory.admission_watermark_bytes() - build_floor + 1;
    let competing = memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("held-text-headroom").expect("component"),
            NonZeroU64::new(held_bytes).expect("competing reservation"),
        )
        .expect("hold actual ledger headroom");
    let mut headroom = pressure.subscribe_headroom();

    for claimed_path in [true, false] {
        let refused = if claimed_path {
            text.advance_artifact_text_serving(1, &text.text_execution_control())
        } else {
            text.advance_text_serving(1)
        };
        assert!(matches!(
            refused,
            Err(RetrievalPortError::ResidentMemoryRefused(_))
        ));
        let blocked = build_progress_snapshot(&scheduler);
        assert_eq!(blocked.generation_id, scanned.generation_id);
        assert_eq!(blocked.phase, CodeIndexBuildPhaseV1::SourceScan);
        assert_eq!(blocked.committed_pages, 0);
        assert_eq!(
            blocked.blocked_reason,
            Some(CodeIndexBuildBlockedReasonV1::ResidentMemory)
        );
        assert!(text.text_projection_needs_work());
        assert_eq!(memory.snapshot().used_bytes, held_bytes);
    }

    drop(headroom.borrow_and_update());
    drop(competing);
    assert!(
        headroom
            .has_changed()
            .expect("headroom publisher remains open")
    );
    assert_eq!(memory.snapshot().used_bytes, 0);
    text.production_query_owners()
        .expect("same owner builds after headroom is released");
    let ready = build_progress_snapshot(&scheduler);
    assert_eq!(ready.generation_id, scanned.generation_id);
    assert_eq!(ready.phase, CodeIndexBuildPhaseV1::Ready);
    assert!(ready.committed_pages > 0);
    assert_eq!(ready.blocked_reason, None);
    assert!(text.query_owners_are_ready());
    assert!(active_text_artifact_path(store.path()).is_file());
}

#[test]
fn ready_publication_clears_a_finalization_refusal_without_another_pending_boundary() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn ready_after_refusal() {}\n")]);
    let store = TempDir::new().expect("store root");
    let limit = NonZeroU64::new(4 * 1024 * 1024 * 1024).expect("test process limit");
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(|| {
            Some(ProcessResidentSampleV1 {
                resident_bytes: 0,
                unreclaimable_bytes: 0,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        }),
    ));
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    scheduler.bind_resident_memory(Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit, pressure,
    )));
    published(scheduler.reconcile_now().expect("seal source generation"));
    let _workers = scheduler
        .ensure_worker_plan()
        .expect("fixture worker runtime");
    let text = scheduler.latest_complete().expect("text generation");
    let control = text.text_execution_control();
    assert!(
        !text
            .advance_text_serving(0)
            .expect("initialize pending text progress")
    );
    let finalization_deadline = Instant::now() + SERVING_SEAT_FAILURE_CEILING;
    while !matches!(
        build_progress_snapshot(&scheduler).phase,
        CodeIndexBuildPhaseV1::IndexBuild | CodeIndexBuildPhaseV1::Verification
    ) {
        assert!(
            Instant::now() < finalization_deadline,
            "text build did not reach finalization"
        );
        assert!(
            !text.advance_text_serving(1).expect("begin finalization"),
            "the bounded build must expose a pending finalization boundary"
        );
    }
    {
        let mut slot = text.text_projection_build.lock_slot();
        let super::super::CodeTextProjectionSlotV1::Building(build) = &mut *slot else {
            panic!("resumable text builder");
        };
        while !matches!(
            build
                .builder
                .advance_started_finalization(1_000, &control)
                .expect("finish the durable artifact before publication"),
            CodeLexicalArtifactFinalizationStepV1::Ready(_)
        ) {
            assert!(
                Instant::now() < finalization_deadline,
                "durable finalization did not finish"
            );
        }
    }
    text.publish_text_progress_phase(CodeIndexBuildPhaseV1::Verification, 0, 0);
    let before = build_progress_snapshot(&scheduler);
    let progress = scheduler.build_progress_slot();
    assert!(
        progress
            .write()
            .expect("progress authority")
            .block_owned_text(
                &text.metadata().manifest().generation_id,
                text.text_progress_owner_epoch,
                CodeIndexBuildBlockedReasonV1::ResidentMemory,
                Some(before.progress_epoch),
            )
    );

    // A resumed finalization can go directly from its prior refusal to
    // installing query owners. No intervening Pending snapshot clears it.
    assert!(
        text.advance_artifact_text_serving(1, &control)
            .expect("publish the finalized artifact")
    );
    let ready = build_progress_snapshot(&scheduler);
    assert!(text.query_owners_are_ready());
    assert_eq!(ready.phase, CodeIndexBuildPhaseV1::Ready);
    assert_eq!(ready.blocked_reason, None);
    assert_eq!(ready.committed_pages, before.committed_pages);
}

#[test]
fn concurrent_text_admission_refusal_cannot_block_a_ready_owner() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn concurrent_text_owner() {}\n")]);
    let store = TempDir::new().expect("store root");
    let limit = NonZeroU64::new(4 * 1024 * 1024 * 1024).expect("process limit");
    let (sampling, sampled) = mpsc::channel();
    let (resume, resumed) = mpsc::channel();
    let resumed = Mutex::new(resumed);
    let paused = AtomicBool::new(false);
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(move || {
            let refused = thread::current().name() == Some("refused-text-advance");
            if refused && !paused.swap(true, Ordering::AcqRel) {
                sampling.send(()).expect("announce refused sample");
                resumed
                    .lock()
                    .expect("sample resume receiver")
                    .recv_timeout(SERVING_SEAT_FAILURE_CEILING)
                    .expect("resume refused sample");
            }
            Some(ProcessResidentSampleV1 {
                resident_bytes: 0,
                unreclaimable_bytes: 0,
                swapped_bytes: 0,
                cgroup_headroom_bytes: refused.then_some(0),
            })
        }),
    ));
    let memory = Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure));
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    scheduler.bind_resident_memory(memory);
    published(scheduler.reconcile_now().expect("seal source generation"));
    let text = scheduler.latest_complete().expect("text generation");
    thread::scope(|scope| {
        let refused_text = text.clone();
        let refused = thread::Builder::new()
            .name("refused-text-advance".to_owned())
            .spawn_scoped(scope, move || refused_text.advance_text_serving(1))
            .expect("spawn refused advance");
        sampled
            .recv_timeout(SERVING_SEAT_FAILURE_CEILING)
            .expect("first advance reaches memory admission");
        let ready_text = text.clone();
        let (starting, started) = mpsc::channel();
        let ready = scope.spawn(move || {
            starting.send(()).expect("announce concurrent advance");
            ready_text.production_query_owners()
        });
        started
            .recv_timeout(SERVING_SEAT_FAILURE_CEILING)
            .expect("second advance starts while the first is admitted");
        resume.send(()).expect("release refused sample");
        assert!(matches!(
            refused.join().expect("refused advance joins"),
            Err(RetrievalPortError::ResidentMemoryRefused(_))
        ));
        ready
            .join()
            .expect("ready advance joins")
            .expect("concurrent owner serves after the refusal");
    });
    let ready = build_progress_snapshot(&scheduler);
    assert!(text.query_owners_are_ready());
    assert_eq!(ready.phase, CodeIndexBuildPhaseV1::Ready);
    assert_eq!(ready.blocked_reason, None);
}

#[test]
fn text_build_budget_shrinks_to_available_headroom_without_dropping_below_its_floor() {
    const GIB: u64 = 1024 * 1024 * 1024;
    const MIB: u64 = 1024 * 1024;
    let preferred = 26 * GIB / 8;
    let minimum = 1536 * MIB;

    assert_eq!(
        super::super::text_artifact_admitted_build_budget(preferred, minimum, 2 * GIB),
        Ok(2 * GIB),
        "a replacement build must use the supported smaller budget instead of deadlocking behind the stale graph"
    );
    assert_eq!(
        super::super::text_artifact_admitted_build_budget(preferred, minimum, 8 * GIB),
        Ok(preferred),
    );
    assert_eq!(
        super::super::text_artifact_admitted_build_budget(preferred, minimum, GIB),
        Err(
            tracedecay_query::retrieval::RetrievalPortError::ResidentMemoryRefused(format!(
                "text-artifact build needs at least {minimum} bytes; {GIB} bytes are available below the resident-memory watermark"
            ))
        ),
        "less than the builder's supported floor must remain a typed capacity refusal"
    );
}

/// The artifact build and reader ceilings must reserve through the process
/// resident-memory authority: an authority too small for the advertised
/// build ceiling refuses the build as a typed unavailability, and a serving
/// artifact holds its measured reader charge until its owners are dropped.
#[test]
fn text_artifact_ceilings_reserve_through_process_resident_memory() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn reserved() {}\n")]);
    let store = TempDir::new().expect("store root");

    // An authority below the advertised build ceiling refuses the build.
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("publish"));
        let tight = ledger_memory(std::num::NonZeroU64::new(1024 * 1024).expect("tight limit"));
        scheduler.bind_resident_memory(Arc::clone(&tight));
        let latest = scheduler.latest_complete().expect("latest generation");
        let denied = latest.advance_text_serving(usize::MAX);
        assert!(
            matches!(
                denied,
                Err(tracedecay_query::retrieval::RetrievalPortError::ResidentMemoryRefused(_))
            ),
            "an unreservable build ceiling must refuse as a typed memory refusal: {denied:?}"
        );
        assert_eq!(
            tight.snapshot().used_bytes,
            0,
            "a denied reservation must not leak a charge"
        );
    }

    // The empty ledger leaves the measured live set to decide: a build fits
    // when the live set leaves its floor below the admission watermark, and
    // is refused once the live set grows past that.
    let build_floor = u64::try_from(CODE_LEXICAL_ARTIFACT_BUILD_MEMORY_BUDGET_BYTES_V1)
        .expect("build floor fits u64");
    let measured_limit = NonZeroU64::new(4 * 1024 * 1024 * 1024).expect("measured test limit");
    let watermark = resident_memory_watermark_bytes_v1(
        measured_limit,
        RESIDENT_MEMORY_PRESSURE_HIGH_WATERMARK_PERMILLE_V1,
    );
    let fitting_live = watermark - build_floor;
    for (live_bytes, cgroup_headroom, admitted) in [
        (fitting_live, None, true),
        (fitting_live + 1, None, false),
        // Shared cgroup room must cover the actual build, not a second copy
        // of the band above the process admission watermark.
        (0, Some(build_floor), true),
        (0, Some(build_floor - 1), false),
    ] {
        let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
            measured_limit,
            Arc::new(move || {
                Some(ProcessResidentSampleV1 {
                    resident_bytes: live_bytes,
                    unreclaimable_bytes: live_bytes,
                    swapped_bytes: 0,
                    cgroup_headroom_bytes: cgroup_headroom,
                })
            }),
        ));
        let measured = Arc::new(ProcessResidentMemoryV1::with_pressure(
            measured_limit,
            pressure,
        ));
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        scheduler.bind_resident_memory(Arc::clone(&measured));
        let latest = scheduler
            .latest_complete()
            .expect("measured latest generation");
        // Open the build and its reservation without consuming source pages,
        // so every case tests admission of the same unpublished artifact.
        let advanced = latest.advance_text_serving(0);
        if admitted {
            assert!(
                advanced.is_ok(),
                "{live_bytes} B live with cgroup room {cgroup_headroom:?} admits the build floor: {advanced:?}"
            );
        } else {
            assert!(
                matches!(
                    advanced,
                    Err(tracedecay_query::retrieval::RetrievalPortError::ResidentMemoryRefused(_))
                ),
                "{live_bytes} B live with cgroup room {cgroup_headroom:?} leaves less than the build floor: {advanced:?}"
            );
            assert_eq!(
                measured.snapshot().used_bytes,
                0,
                "a measured-baseline refusal must not leak a charge"
            );
        }
    }

    // An adequate authority admits the build and holds the reader charge
    // for as long as the artifact owners serve.
    let adequate = ledger_memory(DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1);
    {
        // A fresh scheduler restores the durable generation; the unchanged
        // fixture needs no republish.
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        scheduler.bind_resident_memory(Arc::clone(&adequate));
        let latest = scheduler
            .latest_complete()
            .expect("fresh latest generation");
        while !latest
            .advance_text_serving(64)
            .expect("advance artifact build under an adequate authority")
        {}
        let snapshot = adequate.snapshot();
        let reader_budget = u64::try_from(CODE_LEXICAL_ARTIFACT_QUERY_CACHE_BUDGET_BYTES_V1)
            .expect("reader budget fits u64");
        assert!(
            snapshot.charges.iter().any(|charge| {
                charge.key.component.as_str() == "code-text-artifact-reader"
                    && charge.bytes == reader_budget
            }),
            "serving artifact owners hold exactly the reader budget, not the larger publication \
             charge they take over: {snapshot:?}"
        );
        assert!(
            !snapshot
                .charges
                .iter()
                .any(|charge| charge.key.component.as_str() == "code-text-artifact-build"),
            "the build ceiling must be released once the artifact serves: {snapshot:?}"
        );
    }
    assert_eq!(
        adequate.snapshot().used_bytes,
        0,
        "dropping the serving owners must release every artifact charge"
    );
}

#[test]
fn oversized_activation_hint_is_clamped_to_bounded_text_work() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn bounded_activation() {}\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    let latest = scheduler.latest_complete().expect("latest generation");

    assert!(
        latest.text_projection_needs_work(),
        "typed warming must preserve the resumable artifact build"
    );
    let mut passes = 0_usize;
    while !latest
        .advance_text_serving(usize::MAX)
        .expect("oversized hints must remain bounded and resumable")
    {
        passes += 1;
        assert!(
            passes < 10_000,
            "bounded artifact activation did not converge"
        );
    }
    assert!(latest.query_owners_are_ready());
}

#[test]
fn text_artifact_hash_honors_cancellation_between_bounded_reads() {
    struct CancelAfterFirstRead {
        checkpoints: std::sync::atomic::AtomicUsize,
    }

    impl CodeIndexExecutionControlV1 for CancelAfterFirstRead {
        fn is_cancelled(&self) -> bool {
            self.checkpoints
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
                >= 1
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let directory = TempDir::new().expect("hash fixture root");
    let staging = directory.path().join("artifact.staging");
    let mut staging_file =
        tracedecay_private_fs::create_private_file(&staging).expect("create hash fixture");
    std::io::Write::write_all(&mut staging_file, &vec![7_u8; 3 * 64 * 1024])
        .expect("write hash fixture");
    drop(staging_file);
    let control = CancelAfterFirstRead {
        checkpoints: std::sync::atomic::AtomicUsize::new(0),
    };

    assert_eq!(
        super::super::sha256_private_file_and_size(&staging, &control).map(|(digest, _)| digest),
        Err(tracedecay_query::retrieval::RetrievalPortError::Cancelled)
    );
    assert!(
        staging.is_file(),
        "cancelled publication hashing must preserve resumable staging bytes"
    );
}

#[test]
fn text_artifact_hash_rejects_non_regular_staging_paths() {
    struct NeverCancelled;

    impl CodeIndexExecutionControlV1 for NeverCancelled {
        fn is_cancelled(&self) -> bool {
            false
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let directory = TempDir::new().expect("hash fixture root");
    let staging_directory = directory.path().join("artifact.staging");
    std::fs::create_dir(&staging_directory).expect("create non-regular staging path");

    assert!(
        matches!(
            super::super::sha256_private_file_and_size(&staging_directory, &NeverCancelled),
            Err(tracedecay_query::retrieval::RetrievalPortError::Contract(_))
        ),
        "publication hashing must reject a non-regular staging path as unsafe input"
    );
}

#[cfg(unix)]
#[test]
fn text_artifact_hash_rejects_symlink_staging_paths() {
    use std::os::unix::fs::symlink;

    struct NeverCancelled;

    impl CodeIndexExecutionControlV1 for NeverCancelled {
        fn is_cancelled(&self) -> bool {
            false
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let directory = TempDir::new().expect("hash fixture root");
    let target = directory.path().join("artifact-target.bin");
    let staging = directory.path().join("artifact.staging");
    std::fs::write(&target, b"artifact bytes").expect("write symlink target");
    symlink(&target, &staging).expect("create staging symlink");

    assert!(
        matches!(
            super::super::sha256_private_file_and_size(&staging, &NeverCancelled),
            Err(tracedecay_query::retrieval::RetrievalPortError::Contract(_))
        ),
        "publication hashing must not follow a staging symlink"
    );
    assert!(
        target.is_file(),
        "refusing the symlink preserves its target"
    );
}

#[test]
fn text_artifact_hash_rejects_a_named_file_replaced_during_hashing() {
    struct ReplaceAfterFirstRead {
        checkpoints: std::sync::atomic::AtomicUsize,
        path: PathBuf,
        replacement: PathBuf,
    }

    impl CodeIndexExecutionControlV1 for ReplaceAfterFirstRead {
        fn is_cancelled(&self) -> bool {
            if self
                .checkpoints
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
                == 1
            {
                std::fs::rename(&self.replacement, &self.path)
                    .expect("atomically replace the named staging file");
            }
            false
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let directory = TempDir::new().expect("hash fixture root");
    let staging = directory.path().join("artifact.staging");
    let replacement = directory.path().join("replacement.bin");
    let mut staging_file =
        tracedecay_private_fs::create_private_file(&staging).expect("create staging file");
    std::io::Write::write_all(&mut staging_file, &vec![7_u8; 2 * 64 * 1024])
        .expect("write original staging file");
    drop(staging_file);
    let mut replacement_file =
        tracedecay_private_fs::create_private_file(&replacement).expect("create replacement file");
    std::io::Write::write_all(&mut replacement_file, &vec![9_u8; 2 * 64 * 1024])
        .expect("write replacement file");
    drop(replacement_file);
    let control = ReplaceAfterFirstRead {
        checkpoints: std::sync::atomic::AtomicUsize::new(0),
        path: staging.clone(),
        replacement,
    };

    assert!(
        matches!(
            super::super::sha256_private_file_and_size(&staging, &control),
            Err(tracedecay_query::retrieval::RetrievalPortError::Contract(_))
        ),
        "the hashed handle must still be the regular file named by the staging path"
    );
}

#[test]
fn text_artifact_subdivision_yields_without_advancing_and_stops_at_one_chunk() {
    struct SubdivisionControl {
        cancelled: bool,
    }
    impl CodeIndexExecutionControlV1 for SubdivisionControl {
        fn is_cancelled(&self) -> bool {
            self.cancelled
        }
        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }
    let source = (0..256).fold(String::new(), |mut source, ordinal| {
        let _ = writeln!(
            source,
            "pub fn subdivision_{ordinal}() -> usize {{ {ordinal} }}"
        );
        source
    });
    let fixture = GitFixture::new(&[("src/lib.rs", source.as_str())]);
    let store = TempDir::new().unwrap();
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().unwrap());
    let latest = scheduler.latest_complete().unwrap();
    assert!(!latest.advance_text_serving(1).unwrap());
    let before = {
        let mut slot = latest.text_projection_build.lock_slot();
        let super::super::CodeTextProjectionSlotV1::Building(build) = &mut *slot else {
            panic!("partial text build");
        };
        let progress = build
            .builder
            .progress(&UninterruptibleCodeIndexControlV1)
            .unwrap();
        assert!(progress.next_page_ordinal > 0);
        build.builder =
            CodeLexicalArtifactBuilderV1::open_or_resume_with_memory_budget_and_control(
                &build.staging_path,
                latest.text_projection_metadata().unwrap(),
                build.builder.fixed_ledger_charge_bytes() + 1,
                &SubdivisionControl { cancelled: false },
            )
            .unwrap();
        progress
    };
    let mut retries = 0;
    loop {
        match latest.advance_text_serving(1) {
            Ok(false) => {
                retries += 1;
                assert!(
                    retries <= 16,
                    "subdivision must terminate within the initial page bound"
                );
                assert_eq!(
                    latest
                        .advance_artifact_text_serving(1, &SubdivisionControl { cancelled: true }),
                    Err(tracedecay_query::retrieval::RetrievalPortError::Cancelled)
                );
            }
            Err(tracedecay_query::retrieval::RetrievalPortError::Contract(detail))
                if detail.contains("page batch exceeds") =>
            {
                break;
            }
            other => panic!("unexpected projection outcome: {other:?}"),
        }
        let slot = latest.text_projection_build.lock_slot();
        let super::super::CodeTextProjectionSlotV1::Building(build) = &*slot else {
            panic!("refusal keeps resumable build");
        };
        assert_eq!(
            build
                .builder
                .progress(&UninterruptibleCodeIndexControlV1)
                .unwrap(),
            before
        );
        assert_eq!(Some(build.source.cursor()), before.next_cursor.as_ref());
    }
    assert!(
        retries > 0,
        "oversized page must subdivide before terminal refusal"
    );
    let slot = latest.text_projection_build.lock_slot();
    let super::super::CodeTextProjectionSlotV1::Building(build) = &*slot else {
        panic!("indivisible refusal keeps durable prefix");
    };
    assert_eq!(
        build
            .builder
            .progress(&UninterruptibleCodeIndexControlV1)
            .unwrap(),
        before
    );
    assert_eq!(Some(build.source.cursor()), before.next_cursor.as_ref());
}

#[test]
fn source_window_and_builder_share_one_memory_reservation() {
    let ceiling =
        tracedecay_query::retrieval::lexical::CODE_LEXICAL_ARTIFACT_BUILD_MEMORY_BUDGET_BYTES_V1;
    assert_eq!(
        super::super::text_artifact_builder_budget(ceiling, ceiling - 1),
        Ok(1),
        "the source window must be subtracted from the builder's authority"
    );
    assert_eq!(
        super::super::text_artifact_builder_budget(ceiling, ceiling),
        Err(tracedecay_query::retrieval::RetrievalPortError::Contract(
            format!(
                "text-artifact source window needs {ceiling} bytes, exhausting its \
                 {ceiling}-byte build reservation"
            )
        )),
        "a source consuming the reservation must refuse with the reproducible sizing evidence"
    );
}

#[test]
fn failed_background_text_task_is_terminal_typed_unavailable() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn indexed() {}\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish"));
    let latest = scheduler.latest_complete().expect("latest generation");

    latest.mark_text_serving_failed();

    assert!(
        !latest.text_projection_needs_work(),
        "a failed task must not arm an unbounded self-wake loop"
    );
    match latest.production_query_owners_with_budget(&RetrievalBudget {
        max_candidates_per_lane: 1,
        max_fused_candidates: 1,
        max_hydrated_results: 1,
        max_hydration_bytes: 1,
        deadline_micros: None,
    }) {
        Err(tracedecay_query::retrieval::RetrievalPortError::AuthorityUnavailable(reason)) => {
            assert!(reason.contains("projection failed"));
        }
        Err(error) => panic!("failed projection returned the wrong typed state: {error:?}"),
        Ok(_) => panic!("failed projection must not fabricate serving owners"),
    }
}

#[test]
fn concurrent_background_wakes_share_one_generation_owned_text_builder() {
    let sources = (0..8)
        .map(|ordinal| {
            (
                format!("src/file_{ordinal}.rs"),
                format!("pub fn symbol_{ordinal}() -> usize {{ {ordinal} }}\n"),
            )
        })
        .collect::<Vec<_>>();
    let borrowed = sources
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&borrowed);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish"));
    let first = scheduler.latest_complete().expect("first latest handle");
    let second = scheduler.latest_complete().expect("second latest handle");
    assert!(Arc::ptr_eq(
        &first.text_projection_build,
        &second.text_projection_build
    ));

    let first_wake = std::thread::spawn(move || first.advance_text_serving(1));
    let second_wake = std::thread::spawn(move || second.advance_text_serving(1));
    assert!(first_wake.join().expect("first wake joined").is_ok());
    assert!(second_wake.join().expect("second wake joined").is_ok());

    let latest = scheduler.latest_complete().expect("latest generation");
    // The durable-artifact journey may complete within two bounded page
    // windows; until it does, both wakes must have fed one shared partial
    // build rather than each starting their own.
    assert!(
        latest.query_owners_are_ready()
            || matches!(
                &*latest.text_projection_build.lock_slot(),
                super::super::CodeTextProjectionSlotV1::Building(_)
            ),
        "bounded concurrent wakes must retain one shared partial projection"
    );
    while !latest
        .advance_text_serving(1)
        .expect("finish shared text projection")
    {}
    assert!(latest.query_owners_are_ready());
}

#[test]
fn text_progress_rate_and_eta_require_two_monotonic_committed_samples() {
    let mut state = CodeIndexBuildProgressStateV1::new();
    let first = Instant::now();
    state.observe_committed(CodeIndexCommittedProgressSampleV1 {
        observed_at: first,
        completed_files: 20,
        completed_lexical_units: 4_000_000,
        clone_peak_scratch_memory_bytes: None,
    });
    assert_eq!(state.rates_and_eta(29_000_000), (None, None, None));

    state.observe_committed(CodeIndexCommittedProgressSampleV1 {
        observed_at: first + Duration::from_secs(2),
        completed_files: 21,
        completed_lexical_units: 14_000_000,
        clone_peak_scratch_memory_bytes: None,
    });
    let (files_per_second, lexical_units_per_second, eta_seconds) = state.rates_and_eta(29_000_000);
    assert_eq!(files_per_second, Some(0.5));
    assert_eq!(lexical_units_per_second, Some(5_000_000.0));
    assert_eq!(
        eta_seconds,
        Some(3),
        "ETA must use the multi-page lexical span, not uneven completed-file boundaries"
    );
}

#[test]
fn progress_timestamp_never_regresses_within_one_owner() {
    let generation = CodeGenerationId::new("generation.progress-clock").unwrap();
    let mut slot = super::super::CodeIndexBuildProgressSlotStateV1::default();
    let owner = slot.replace_generation(generation.clone());

    let mut first = progress_snapshot_for_generation(&generation, 1);
    first.last_progress_micros = 500;
    assert!(slot.publish(&generation, owner, first));
    let first_epoch = slot.snapshot().unwrap().progress_epoch;

    // This later producer committed more pages but assembled its snapshot
    // before the earlier publisher took the slot lock.
    let mut delayed = progress_snapshot_for_generation(&generation, 2);
    delayed.last_progress_micros = 400;
    assert!(slot.publish(&generation, owner, delayed));
    let current = slot.snapshot().unwrap();
    assert_eq!(current.committed_pages, 2);
    assert!(current.progress_epoch > first_epoch);
    assert_eq!(
        current.last_progress_micros, 500,
        "last observed progress cannot move backwards within one owner"
    );

    let mut later = progress_snapshot_for_generation(&generation, 3);
    later.last_progress_micros = 600;
    assert!(slot.publish(&generation, owner, later));
    assert_eq!(slot.snapshot().unwrap().last_progress_micros, 600);

    // Ownership replacement is a new observation sequence, even when the
    // generation identity is reused. It must not inherit the old timestamp.
    let replacement_owner = slot.replace_generation(generation.clone());
    let mut replacement = progress_snapshot_for_generation(&generation, 1);
    replacement.last_progress_micros = 42;
    assert!(slot.publish(&generation, replacement_owner, replacement));
    assert_eq!(slot.snapshot().unwrap().last_progress_micros, 42);
}

#[test]
fn unchanged_progress_resampling_cannot_renew_the_work_clock() {
    let generation = CodeGenerationId::new("generation.idle-report").expect("generation");
    let mut slot = super::super::CodeIndexBuildProgressSlotStateV1::default();
    let owner = slot.replace_generation(generation.clone());

    let mut first = progress_snapshot_for_generation(&generation, 3);
    first.last_progress_micros = 100;
    assert!(slot.publish(&generation, owner, first));
    let accepted = slot.snapshot().expect("initial committed progress");

    // Retrying an already committed cursor may resample duration, throughput,
    // and latency. None proves new work or should revive a stalled generation.
    let mut idle = accepted.as_ref().clone();
    idle.elapsed_micros += 1_000;
    idle.last_progress_micros = 10_000;
    idle.last_commit_latency_micros = Some(99);
    idle.files_per_second = Some(12.0);
    idle.lexical_units_per_second = Some(21.0);
    idle.estimated_remaining_seconds = Some(5);
    assert!(!slot.publish(&generation, owner, idle));
    assert_eq!(
        slot.snapshot().expect("idle must not publish").as_ref(),
        accepted.as_ref(),
        "elapsed time or a new estimate must not refresh a frozen progress epoch"
    );

    // Authenticated scan work, a phase transition, a durable commit, and a
    // new refusal are each independently observable progress/state boundaries.
    let mut scanned = accepted.as_ref().clone();
    scanned.completed_lexical_units += 1;
    scanned.last_progress_micros = 200;
    assert!(slot.publish(&generation, owner, scanned));
    let scan = slot.snapshot().expect("source scan");
    assert!(scan.progress_epoch > accepted.progress_epoch);
    assert_eq!(scan.last_progress_micros, 200);

    let mut phase = scan.as_ref().clone();
    phase.phase = CodeIndexBuildPhaseV1::IndexBuild;
    phase.last_progress_micros = 300;
    assert!(slot.publish(&generation, owner, phase));
    let phase = slot.snapshot().expect("new phase");
    assert!(phase.progress_epoch > scan.progress_epoch);

    let mut committed = phase.as_ref().clone();
    committed.committed_pages += 1;
    committed.committed_chunks += 1;
    committed.committed_payload_bytes += 1;
    committed.completed_files += 1;
    committed.completed_lexical_units += 1;
    committed.last_progress_micros = 400;
    assert!(slot.publish(&generation, owner, committed));
    let committed = slot.snapshot().expect("new committed page");
    assert!(committed.progress_epoch > phase.progress_epoch);

    let mut refused = committed.as_ref().clone();
    refused.blocked_reason = Some(CodeIndexBuildBlockedReasonV1::ResidentMemory);
    refused.last_progress_micros = 500;
    assert!(slot.publish(&generation, owner, refused));
    let blocked = slot.snapshot().expect("new refusal");
    assert!(blocked.progress_epoch > committed.progress_epoch);

    let mut repeated = blocked.as_ref().clone();
    repeated.last_progress_micros = 600;
    assert!(!slot.publish(&generation, owner, repeated));
    assert_eq!(
        slot.snapshot().expect("same refusal").as_ref(),
        blocked.as_ref()
    );

    let mut recovered = blocked.as_ref().clone();
    recovered.phase = CodeIndexBuildPhaseV1::Ready;
    recovered.blocked_reason = None;
    recovered.last_progress_micros = 700;
    assert!(slot.publish(&generation, owner, recovered));
    let ready = slot.snapshot().expect("recovered ready");
    assert!(ready.progress_epoch > blocked.progress_epoch);
    assert_eq!(ready.blocked_reason, None);
}

#[test]
fn delayed_progress_cannot_undo_committed_boundaries_or_ready() {
    let generation = CodeGenerationId::new("generation.stale-progress").expect("generation");
    let mut slot = super::super::CodeIndexBuildProgressSlotStateV1::default();
    let owner = slot.replace_generation(generation.clone());

    let mut committed = progress_snapshot_for_generation(&generation, 6);
    committed.committed_imports = 3;
    committed.last_progress_micros = 600;
    assert!(slot.publish(&generation, owner, committed));
    let accepted = slot.snapshot().expect("accepted committed progress");

    for counter in ["pages", "chunks", "imports", "payload"] {
        let mut delayed = accepted.as_ref().clone();
        delayed.last_progress_micros = 700;
        match counter {
            "pages" => delayed.committed_pages -= 1,
            "chunks" => delayed.committed_chunks -= 1,
            "imports" => delayed.committed_imports -= 1,
            "payload" => delayed.committed_payload_bytes -= 1,
            _ => unreachable!(),
        }
        assert!(
            !slot.publish(&generation, owner, delayed),
            "delayed {counter} cannot overwrite committed progress"
        );
        assert_eq!(
            slot.snapshot()
                .expect("progress after stale report")
                .as_ref(),
            accepted.as_ref(),
            "refusing stale {counter} must preserve the epoch and last progress time"
        );
    }

    let mut wrong_generation = accepted.as_ref().clone();
    wrong_generation.generation_id = "generation.foreign".to_owned();
    assert!(!slot.publish(&generation, owner, wrong_generation));
    assert_eq!(
        slot.snapshot()
            .expect("correct generation still owns progress")
            .as_ref(),
        accepted.as_ref()
    );

    let mut ready = progress_snapshot_for_generation(&generation, 7);
    ready.committed_imports = 3;
    ready.phase = CodeIndexBuildPhaseV1::Ready;
    ready.last_progress_micros = 650;
    assert!(slot.publish(&generation, owner, ready));
    let settled = slot.snapshot().expect("ready progress");

    let mut late_build = settled.as_ref().clone();
    late_build.phase = CodeIndexBuildPhaseV1::BulkCommit;
    late_build.last_progress_micros = 700;
    assert!(!slot.publish(&generation, owner, late_build));
    assert_eq!(
        slot.snapshot().expect("ready progress remains").as_ref(),
        settled.as_ref(),
        "a delayed build phase must not withdraw ready"
    );

    // A remounted owner starts a new committed sequence even when its
    // generation identity is the same. The old owner must stay fenced off.
    let replacement_owner = slot.replace_generation(generation.clone());
    let fresh = progress_snapshot_for_generation(&generation, 1);
    assert!(slot.publish(&generation, replacement_owner, fresh));
    assert_eq!(slot.snapshot().expect("new owner").committed_pages, 1);
    assert!(!slot.publish(
        &generation,
        owner,
        progress_snapshot_for_generation(&generation, 99)
    ));
}

#[test]
fn a_new_staging_attempt_can_truthfully_restart_committed_progress() {
    let generation = CodeGenerationId::new("generation.staging-retry").expect("generation");
    let mut slot = super::super::CodeIndexBuildProgressSlotStateV1::default();
    let owner = slot.replace_generation(generation.clone());

    let mut old = progress_snapshot_for_generation(&generation, 12);
    old.last_progress_micros = 500;
    assert!(slot.publish(&generation, owner, old));
    let old_epoch = slot
        .snapshot()
        .expect("first staging attempt")
        .progress_epoch;

    // Missing/incompatible SQLite staging is a verified new build attempt,
    // not a delayed report from an older commit boundary. Without resetting
    // the slot, rejecting counter regressions would leave status frozen.
    assert!(slot.begin_staging_attempt(&generation, owner));
    let mut restarted = progress_snapshot_for_generation(&generation, 0);
    // A wall-clock adjustment or delayed sample must not rewind the
    // timestamp even though a verified new staging attempt reset its counts.
    restarted.last_progress_micros = 400;
    restarted.phase = CodeIndexBuildPhaseV1::SourceScan;
    assert!(slot.publish(&generation, owner, restarted));
    let restarted = slot.snapshot().expect("new staging attempt");
    assert_eq!(restarted.committed_pages, 0);
    assert_eq!(restarted.phase, CodeIndexBuildPhaseV1::SourceScan);
    assert_eq!(
        restarted.last_progress_micros, 500,
        "staging restart must not rewind the same owner's last progress timestamp"
    );
    assert!(
        restarted.progress_epoch > old_epoch,
        "a new verified staging attempt must produce a newer report epoch"
    );

    let mut resumed = progress_snapshot_for_generation(&generation, 2);
    resumed.last_progress_micros = 700;
    assert!(slot.publish(&generation, owner, resumed));
    assert_eq!(slot.snapshot().expect("resumed commits").committed_pages, 2);

    let foreign = CodeGenerationId::new("generation.foreign-stage").expect("foreign");
    assert!(!slot.begin_staging_attempt(&foreign, owner));
    assert!(!slot.begin_staging_attempt(&generation, owner + 1));
    assert_eq!(
        slot.snapshot().expect("unchanged latest").committed_pages,
        2
    );
}

#[test]
fn staging_restart_cannot_rebind_the_progress_source_or_incarnation() {
    let generation = CodeGenerationId::new("generation.report-identity").expect("generation");
    let mut slot = super::super::CodeIndexBuildProgressSlotStateV1::default();
    let owner = slot.replace_generation(generation.clone());
    assert!(slot.publish(
        &generation,
        owner,
        progress_snapshot_for_generation(&generation, 4),
    ));
    let accepted = slot.snapshot().expect("first committed report");

    // All three publication identities must be checked independently, not
    // merely against the generation name in the supplied owner token.
    for field in ["daemon", "producer", "digest"] {
        let mut foreign = progress_snapshot_for_generation(&generation, 5);
        match field {
            "daemon" => foreign.daemon_incarnation += 1,
            "producer" => foreign.producer_incarnation += 1,
            "digest" => foreign.sealed_source_digest = format!("sha256:{}", "b".repeat(64)),
            _ => unreachable!(),
        }
        assert!(
            !slot.publish(&generation, owner, foreign),
            "foreign {field} must not replace a committed report"
        );
        assert_eq!(
            slot.snapshot()
                .expect("unchanged committed report")
                .as_ref(),
            accepted.as_ref()
        );
    }

    assert!(slot.begin_staging_attempt(&generation, owner));
    assert!(
        slot.snapshot().is_none(),
        "verified restart clears old counters"
    );
    for field in ["daemon", "producer", "digest"] {
        let mut foreign = progress_snapshot_for_generation(&generation, 0);
        match field {
            "daemon" => foreign.daemon_incarnation += 1,
            "producer" => foreign.producer_incarnation += 1,
            "digest" => foreign.sealed_source_digest = format!("sha256:{}", "b".repeat(64)),
            _ => unreachable!(),
        }
        assert!(
            !slot.publish(&generation, owner, foreign),
            "staging reset must retain the {field} identity fence"
        );
        assert!(
            slot.snapshot().is_none(),
            "foreign report must not seize restart"
        );
    }

    // A real retry may still reset counters while preserving the identity.
    assert!(slot.publish(
        &generation,
        owner,
        progress_snapshot_for_generation(&generation, 0),
    ));
    let resumed = slot.snapshot().expect("verified restart");
    assert_eq!(resumed.committed_pages, 0);
    assert!(resumed.progress_epoch > accepted.progress_epoch);

    // Replacing the scheduler owner permits a genuinely new incarnation.
    let next_owner = slot.replace_generation(generation.clone());
    let mut replaced = progress_snapshot_for_generation(&generation, 1);
    replaced.producer_incarnation += 1;
    assert!(slot.publish(&generation, next_owner, replaced));
    assert_eq!(
        slot.snapshot()
            .expect("replacement owner")
            .producer_incarnation,
        2
    );
}

#[test]
fn retrying_an_unchanged_phase_does_not_fabricate_status_progress() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn caller() { callee(); }\npub fn callee() {}\n",
    )]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish"));
    let latest = scheduler.latest_complete().expect("latest generation");
    assert!(
        !latest
            .advance_text_serving(0)
            .expect("open text projection"),
        "a zero-work admission must leave the projection pending"
    );
    let before = build_progress_snapshot(&scheduler);
    assert_ne!(before.phase, CodeIndexBuildPhaseV1::Ready);

    latest.text.publish_text_progress_phase(
        before.phase,
        before.current_batch_pages,
        before.current_batch_payload_bytes,
    );
    let repeated = build_progress_snapshot(&scheduler);
    assert_eq!(
        repeated.progress_epoch, before.progress_epoch,
        "a retry reporting no new phase or batch boundary must not feign progress"
    );
    assert_eq!(repeated.last_progress_micros, before.last_progress_micros);
    assert_eq!(repeated.committed_pages, before.committed_pages);

    let next_phase = if before.phase == CodeIndexBuildPhaseV1::Verification {
        CodeIndexBuildPhaseV1::GraphPublication
    } else {
        CodeIndexBuildPhaseV1::Verification
    };
    latest.text.publish_text_progress_phase(
        next_phase,
        before.current_batch_pages,
        before.current_batch_payload_bytes,
    );
    let transitioned = build_progress_snapshot(&scheduler);
    assert_eq!(transitioned.phase, next_phase);
    assert!(transitioned.progress_epoch > before.progress_epoch);
    latest.text.publish_text_progress_phase(
        next_phase,
        before.current_batch_pages,
        before.current_batch_payload_bytes,
    );
    let unchanged = build_progress_snapshot(&scheduler);
    assert_eq!(unchanged.progress_epoch, transitioned.progress_epoch);
    assert_eq!(
        unchanged.last_progress_micros,
        transitioned.last_progress_micros
    );

    let mut advances = 0;
    while !latest
        .advance_text_serving(8)
        .expect("resume durable text build")
    {
        advances += 1;
        assert!(advances < 1_000, "text build failed to finish");
    }
    let ready = build_progress_snapshot(&scheduler);
    assert_eq!(ready.phase, CodeIndexBuildPhaseV1::Ready);
    assert!(ready.progress_epoch > transitioned.progress_epoch);

    // Ready is the one idempotent-looking phase that may still be a real
    // state change: success must clear a previously published refusal.
    scheduler
        .build_progress_slot()
        .write()
        .expect("progress slot")
        .block_current(CodeIndexBuildBlockedReasonV1::ResidentMemory);
    let blocked = build_progress_snapshot(&scheduler);
    assert_eq!(
        blocked.blocked_reason,
        Some(CodeIndexBuildBlockedReasonV1::ResidentMemory)
    );
    latest.text.publish_text_progress_phase(
        CodeIndexBuildPhaseV1::Ready,
        blocked.current_batch_pages,
        blocked.current_batch_payload_bytes,
    );
    let cleared = build_progress_snapshot(&scheduler);
    assert_eq!(cleared.blocked_reason, None);
    assert!(cleared.progress_epoch > blocked.progress_epoch);
}

#[test]
fn repeated_blocked_reason_is_not_reported_as_new_progress() {
    let generation = CodeGenerationId::new("generation.blocked-report").expect("generation");
    let mut slot = super::super::CodeIndexBuildProgressSlotStateV1::default();
    let owner = slot.replace_generation(generation.clone());
    assert!(slot.publish(
        &generation,
        owner,
        progress_snapshot_for_generation(&generation, 2)
    ));
    slot.block_current(CodeIndexBuildBlockedReasonV1::ResidentMemory);
    let first = slot.snapshot().expect("first refusal");
    assert_eq!(
        first.blocked_reason,
        Some(CodeIndexBuildBlockedReasonV1::ResidentMemory)
    );

    slot.block_current(CodeIndexBuildBlockedReasonV1::ResidentMemory);
    assert!(!slot.block_owned_text(
        &generation,
        owner,
        CodeIndexBuildBlockedReasonV1::ResidentMemory,
        Some(first.progress_epoch)
    ));
    assert_eq!(
        slot.snapshot().expect("repeated refusal").progress_epoch,
        first.progress_epoch,
        "retries without a new refusal or committed work must not inflate the observation epoch"
    );

    let mut committed = progress_snapshot_for_generation(&generation, 3);
    committed.last_progress_micros = first.last_progress_micros + 1;
    assert!(slot.publish(&generation, owner, committed));
    assert_eq!(
        slot.snapshot().expect("committed progress").blocked_reason,
        None,
        "durable progress clears the previous blocked verdict"
    );
}

#[test]
fn progress_owner_epoch_rejects_original_a_after_a_b_a_replacement() {
    let generation_a = CodeGenerationId::new("generation.progress-a").expect("generation A");
    let generation_b = CodeGenerationId::new("generation.progress-b").expect("generation B");
    let mut slot = super::super::CodeIndexBuildProgressSlotStateV1::default();

    let original_a_owner = slot.replace_generation(generation_a.clone());
    assert!(slot.publish(
        &generation_a,
        original_a_owner,
        progress_snapshot_for_generation(&generation_a, 1),
    ));

    let generation_b_owner = slot.replace_generation(generation_b.clone());
    assert!(slot.publish(
        &generation_b,
        generation_b_owner,
        progress_snapshot_for_generation(&generation_b, 2),
    ));

    let replacement_a_owner = slot.replace_generation(generation_a.clone());
    assert_ne!(replacement_a_owner, original_a_owner);
    assert!(slot.publish(
        &generation_a,
        replacement_a_owner,
        progress_snapshot_for_generation(&generation_a, 3),
    ));
    let replacement_a = slot.snapshot().expect("replacement A snapshot");

    assert!(!slot.publish(
        &generation_a,
        original_a_owner,
        progress_snapshot_for_generation(&generation_a, 99),
    ));
    let after_stale_original = slot.snapshot().expect("current A snapshot");
    assert_eq!(after_stale_original.generation_id, generation_a.as_str());
    assert_eq!(after_stale_original.committed_pages, 3);
    assert_eq!(
        after_stale_original.progress_epoch, replacement_a.progress_epoch,
        "matching generation identity must not let the original A owner replace the newer A epoch"
    );
    assert!(!slot.block_owned_text(
        &generation_a,
        original_a_owner,
        CodeIndexBuildBlockedReasonV1::ResidentMemory,
        Some(after_stale_original.progress_epoch),
    ));
    assert_eq!(
        slot.snapshot().expect("replacement owner").blocked_reason,
        None
    );
}

#[test]
fn delayed_memory_refusal_cannot_replace_newer_pending_or_ready_progress() {
    for phase in [
        CodeIndexBuildPhaseV1::BulkCommit,
        CodeIndexBuildPhaseV1::Ready,
    ] {
        let generation =
            CodeGenerationId::new("generation.progress-refusal").expect("generation identity");
        let mut state = super::super::CodeIndexBuildProgressSlotStateV1::default();
        let owner = state.replace_generation(generation.clone());
        assert!(state.publish(
            &generation,
            owner,
            progress_snapshot_for_generation(&generation, 1),
        ));
        let slot = Arc::new(RwLock::new(state));
        let (observed_tx, observed_rx) = mpsc::sync_channel(1);
        let (resume_tx, resume_rx) = mpsc::sync_channel(1);
        let delayed_slot = Arc::clone(&slot);
        let delayed_generation = generation.clone();
        let delayed = thread::spawn(move || {
            let observed_epoch = delayed_slot
                .read()
                .expect("observe pending progress")
                .snapshot()
                .expect("pending snapshot")
                .progress_epoch;
            observed_tx.send(()).expect("admission began");
            resume_rx
                .recv_timeout(SERVING_SEAT_FAILURE_CEILING)
                .expect("admission refused after concurrent progress");
            delayed_slot
                .write()
                .expect("publish refusal")
                .block_owned_text(
                    &delayed_generation,
                    owner,
                    CodeIndexBuildBlockedReasonV1::ResidentMemory,
                    Some(observed_epoch),
                )
        });
        observed_rx
            .recv_timeout(SERVING_SEAT_FAILURE_CEILING)
            .expect("worker observed its admission epoch");
        let newer = {
            let mut current = slot.write().expect("publish concurrent progress");
            let mut next = progress_snapshot_for_generation(&generation, 2);
            next.phase = phase;
            assert!(current.publish(&generation, owner, next));
            current.snapshot().expect("newer progress")
        };
        resume_tx.send(()).expect("release delayed refusal");
        assert!(!delayed.join().expect("delayed worker"));

        let mut current = slot.write().expect("read surviving progress");
        let after = current.snapshot().expect("current progress");
        assert_eq!(after.progress_epoch, newer.progress_epoch);
        assert_eq!(after.phase, phase);
        assert_eq!(after.committed_pages, 2);
        assert_eq!(after.blocked_reason, None);
        let accepts_current_refusal = current.block_owned_text(
            &generation,
            owner,
            CodeIndexBuildBlockedReasonV1::ResidentMemory,
            Some(after.progress_epoch),
        );
        assert_eq!(
            accepts_current_refusal,
            phase != CodeIndexBuildPhaseV1::Ready
        );
        assert_eq!(
            current
                .snapshot()
                .expect("current refusal verdict")
                .blocked_reason,
            (phase != CodeIndexBuildPhaseV1::Ready)
                .then_some(CodeIndexBuildBlockedReasonV1::ResidentMemory),
            "an unchanged pending owner must still report its genuine wait"
        );
    }
}

#[test]
fn dashboard_progress_advances_only_after_durable_batch_commit() {
    struct CancelAfterPreparation {
        progress: super::super::CodeIndexBuildProgressSlotV1,
        observed_bulk_commit: std::sync::atomic::AtomicBool,
    }

    impl CodeIndexExecutionControlV1 for CancelAfterPreparation {
        fn is_cancelled(&self) -> bool {
            let cancel = self
                .progress
                .read()
                .expect("cancellation progress slot")
                .snapshot()
                .is_some_and(|snapshot| {
                    snapshot.phase
                        == tracedecay_contracts::code_index_freshness::CodeIndexBuildPhaseV1::BulkCommit
                });
            if cancel {
                self.observed_bulk_commit
                    .store(true, std::sync::atomic::Ordering::Release);
            }
            cancel
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let mut source = String::new();
    for ordinal in 0..600 {
        writeln!(
            source,
            "pub fn cancellation_symbol_{ordinal}() -> usize {{ {ordinal} }}"
        )
        .expect("write cancellation fixture");
    }
    let fixture = GitFixture::new(&[("src/lib.rs", source.as_str())]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish"));
    let latest = scheduler.latest_complete().expect("latest generation");
    assert!(
        !latest
            .advance_text_serving(1)
            .expect("start bounded text build")
    );
    let progress_before = {
        let slot = latest.text_projection_build.lock_slot();
        let super::super::CodeTextProjectionSlotV1::Building(build) = &*slot else {
            panic!("partial build");
        };
        build
            .builder
            .progress(&UninterruptibleCodeIndexControlV1)
            .expect("durable progress")
    };
    let dashboard_before = build_progress_snapshot(&scheduler);
    assert_eq!(
        dashboard_before.committed_pages,
        progress_before.next_page_ordinal
    );
    assert_eq!(dashboard_before.committed_pages, 1);
    assert!(
        dashboard_before.completed_files < dashboard_before.total_files,
        "the fixture must retain more authenticated source work after its first page"
    );

    let control = CancelAfterPreparation {
        progress: scheduler.build_progress_slot(),
        observed_bulk_commit: std::sync::atomic::AtomicBool::new(false),
    };
    let cancellation = latest.advance_artifact_text_serving(1, &control);
    assert_eq!(
        cancellation,
        Err(tracedecay_query::retrieval::RetrievalPortError::Cancelled)
    );
    assert!(
        control
            .observed_bulk_commit
            .load(std::sync::atomic::Ordering::Acquire),
        "cancellation must occur after preparation publishes the bulk-commit boundary"
    );
    let progress_after = {
        let slot = latest.text_projection_build.lock_slot();
        let super::super::CodeTextProjectionSlotV1::Building(build) = &*slot else {
            panic!("cancelled build remains resumable");
        };
        build
            .builder
            .progress(&UninterruptibleCodeIndexControlV1)
            .expect("durable progress after cancellation")
    };
    assert_eq!(progress_after, progress_before);
    let dashboard_after = build_progress_snapshot(&scheduler);
    assert_eq!(
        dashboard_after.phase,
        tracedecay_contracts::code_index_freshness::CodeIndexBuildPhaseV1::BulkCommit
    );
    assert_eq!(dashboard_after.current_batch_pages, 1);
    assert_eq!(
        dashboard_after.committed_pages, dashboard_before.committed_pages,
        "a prepared but cancelled batch must not publish staged pages as committed"
    );
    assert_eq!(
        dashboard_after.completed_lexical_units, dashboard_before.completed_lexical_units,
        "a cancelled batch must retain the prior exact sealed-source boundary"
    );
    assert!(latest.text_projection_needs_work());

    while !latest
        .advance_text_serving(8)
        .expect("resume durable text build")
    {}
    assert!(latest.query_owners_are_ready());
    let dashboard_ready = build_progress_snapshot(&scheduler);
    assert_eq!(
        dashboard_ready.phase,
        tracedecay_contracts::code_index_freshness::CodeIndexBuildPhaseV1::Ready
    );
    assert!(dashboard_ready.progress_epoch > dashboard_after.progress_epoch);
}

#[test]
fn reopen_reconstructs_exact_committed_progress_without_fabricating_rate() {
    let sources = (0..12)
        .map(|ordinal| {
            (
                format!("src/reopen_{ordinal}.rs"),
                format!("pub fn reopen_symbol_{ordinal}() -> usize {{ {ordinal} }}\n"),
            )
        })
        .collect::<Vec<_>>();
    let borrowed = sources
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&borrowed);
    let store = TempDir::new().expect("store root");
    let bytes = Arc::new(SharedCodeIndexBytePoolV1::default());
    let committed = {
        let mut scheduler = scheduler(&fixture, store.path().to_path_buf(), Arc::clone(&bytes));
        published(scheduler.reconcile_now().expect("publish generation"));
        let latest = scheduler.latest_complete().expect("latest generation");
        assert!(
            !latest
                .advance_text_serving(1)
                .expect("commit one bounded source batch")
        );
        let progress = build_progress_snapshot(&scheduler);
        assert!(progress.committed_pages > 0);
        assert_eq!(progress.files_per_second, None);
        assert_eq!(progress.lexical_units_per_second, None);
        assert_eq!(progress.estimated_remaining_seconds, None);
        progress
    };

    let reopened = scheduler(&fixture, store.path().to_path_buf(), bytes);
    let latest = reopened.latest_complete().expect("reopened generation");
    assert!(
        !latest
            .advance_text_serving(0)
            .expect("reconstruct durable cursor snapshot")
    );
    let reconstructed = build_progress_snapshot(&reopened);
    assert_eq!(reconstructed.generation_id, committed.generation_id);
    assert_eq!(reconstructed.committed_pages, committed.committed_pages);
    assert_eq!(reconstructed.committed_chunks, committed.committed_chunks);
    assert_eq!(reconstructed.committed_imports, committed.committed_imports);
    assert_eq!(
        reconstructed.committed_payload_bytes,
        committed.committed_payload_bytes
    );
    assert_eq!(reconstructed.completed_files, committed.completed_files);
    assert_eq!(
        reconstructed.completed_lexical_units,
        committed.completed_lexical_units
    );
    assert_eq!(reconstructed.files_per_second, None);
    assert_eq!(reconstructed.lexical_units_per_second, None);
    assert_eq!(reconstructed.estimated_remaining_seconds, None);
}

#[test]
fn generation_replacement_drops_incomplete_text_projection_state() {
    let fixture = GitFixture::new(&[
        ("src/first.rs", "pub fn first() {}\n"),
        ("src/second.rs", "pub fn second() {}\n"),
        ("src/third.rs", "pub fn third() {}\n"),
    ]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish first generation"));
    let original = scheduler.latest_complete().expect("original generation");
    let original_control = original.text_execution_control();
    assert!(
        !original
            .advance_text_serving(1)
            .expect("start original text projection")
    );
    let original_progress = build_progress_snapshot(&scheduler);
    let original_state = Arc::downgrade(&original.text_projection_build);
    let original_generation = original.generation().manifest().generation_id.clone();

    fixture.edit("src/first.rs", "pub fn first_replaced() {}\n");
    published(
        scheduler
            .reconcile_now()
            .expect("publish replacement generation"),
    );
    let replacement = scheduler.latest_complete().expect("replacement generation");
    assert_ne!(
        replacement.generation().manifest().generation_id,
        original_generation
    );
    let superseded_result = original.advance_artifact_text_serving(1, &original_control);
    assert_eq!(
        superseded_result,
        Err(tracedecay_query::retrieval::RetrievalPortError::Cancelled),
        "a replacement serving generation must retire the prior text owner"
    );
    assert!(!Arc::ptr_eq(
        &original.text_projection_build,
        &replacement.text_projection_build
    ));
    assert!(
        scheduler
            .build_progress_slot()
            .read()
            .expect("replacement progress slot")
            .snapshot()
            .is_none(),
        "generation replacement clears the superseded snapshot before new work begins"
    );
    assert!(
        !replacement
            .advance_text_serving(0)
            .expect("publish replacement progress baseline")
    );
    let replacement_progress = build_progress_snapshot(&scheduler);
    assert_eq!(
        replacement_progress.generation_id,
        replacement.generation().manifest().generation_id.as_str()
    );
    assert!(replacement_progress.progress_epoch > original_progress.progress_epoch);
    original.publish_text_progress_phase(
        tracedecay_contracts::code_index_freshness::CodeIndexBuildPhaseV1::BulkCommit,
        99,
        99,
    );
    let progress_after_stale_publish = build_progress_snapshot(&scheduler);
    assert_eq!(
        progress_after_stale_publish.generation_id,
        replacement_progress.generation_id
    );
    assert_eq!(
        progress_after_stale_publish.progress_epoch, replacement_progress.progress_epoch,
        "the old generation/owner epoch must not replace a newer generation snapshot"
    );
    assert_ne!(progress_after_stale_publish.current_batch_pages, 99);
    drop(original);
    assert!(
        original_state.upgrade().is_none(),
        "generation replacement must drop the abandoned partial projection"
    );
    assert!(
        matches!(
            &*replacement.text_projection_build.lock_slot(),
            super::super::CodeTextProjectionSlotV1::Building(_)
        ),
        "publishing the replacement baseline initializes only its independent projection state"
    );
}

/// The generation record index must answer every point lookup exactly as the
/// linear `.iter().find(..)` scans it replaced, including misses, and must be
/// built once per generation rather than once per query.
#[test]
fn generation_record_index_matches_linear_scan_lookups() {
    use std::fmt::Write as _;

    let mut sources = Vec::new();
    for file in 0..24 {
        let mut body = String::new();
        for symbol in 0..6 {
            write!(
                body,
                "pub fn caller_{file}_{symbol}() {{ callee_{file}_{symbol}(); }}\n\
                 pub fn callee_{file}_{symbol}() {{}}\n"
            )
            .expect("write to a string never fails");
        }
        sources.push((format!("src/module_{file}.rs"), body));
    }
    let files = sources
        .iter()
        .map(|(path, body)| (path.as_str(), body.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&files);
    let store = TempDir::new().expect("store root");
    let bytes = Arc::new(SharedCodeIndexBytePoolV1::default());
    let mut scheduler = scheduler(&fixture, store.path().to_path_buf(), bytes);
    published(scheduler.reconcile_now().expect("publish"));
    let latest = scheduler.latest_complete().expect("latest generation");

    let generation = latest.generation();
    let snapshot_files = &generation.snapshot().files;
    let chunks = generation.chunks().chunks();
    let symbols = &generation.symbols().symbols;
    let edges = generation.edges();
    assert!(
        !snapshot_files.is_empty() && !chunks.is_empty() && !symbols.is_empty(),
        "fixture must publish files, chunks, and symbols to compare"
    );

    let index = latest.record_index();

    for file in snapshot_files {
        let expected = snapshot_files
            .iter()
            .position(|candidate| candidate.file_occurrence_id == file.file_occurrence_id);
        assert_eq!(
            index.file_position(&file.file_occurrence_id),
            expected,
            "indexed file lookup must match the linear scan"
        );
    }

    for chunk in chunks {
        let expected = chunks.iter().position(|candidate| candidate.id == chunk.id);
        assert_eq!(
            index.chunk_position(&chunk.id),
            expected,
            "indexed chunk lookup must match the linear scan"
        );
    }

    for record in symbols {
        let expected = symbols
            .iter()
            .position(|candidate| candidate.occurrence == record.occurrence);
        assert_eq!(
            index.symbol_position(&record.occurrence),
            expected,
            "indexed symbol lookup must match the linear scan"
        );
    }

    let facet_rows = index.kind_facet_rows();
    let expected_facet_rows = symbols
        .iter()
        .enumerate()
        .filter_map(|(symbol_position, symbol)| {
            let chunk = chunks.iter().find(|candidate| {
                candidate.anchor.symbol_occurrence_id.as_ref() == Some(&symbol.occurrence)
            })?;
            let file_position = snapshot_files.iter().position(|candidate| {
                candidate.file_occurrence_id == chunk.anchor.file_occurrence_id
            })?;
            Some((symbol_position, file_position))
        })
        .collect::<Vec<_>>();
    assert_eq!(
        facet_rows, expected_facet_rows,
        "indexed facet rows must match the resolvable linear symbol/file joins"
    );

    for selector in symbols
        .iter()
        .take(12)
        .map(|symbol| symbol.qualified_name.as_str())
    {
        let expected = symbols
            .iter()
            .enumerate()
            .filter(|(_, symbol)| symbol.qualified_name == selector)
            .map(|(position, _)| position)
            .collect::<Vec<_>>();
        assert_eq!(
            index.qualified_name_positions(symbols, selector),
            expected,
            "indexed qualified-name lookup must match the linear scan"
        );
    }

    for selector in symbols
        .iter()
        .take(12)
        .map(|symbol| symbol.qualified_name.rsplit("::").next().expect("segment"))
    {
        let expected = symbols
            .iter()
            .enumerate()
            .filter(|(_, symbol)| symbol.qualified_name.rsplit("::").next() == Some(selector))
            .map(|(position, _)| position)
            .collect::<Vec<_>>();
        assert_eq!(
            index.last_segment_positions(symbols, selector),
            expected,
            "indexed last-segment lookup must match the linear scan"
        );
    }

    for chunk in chunks {
        let Some(symbol) = chunk.anchor.symbol_occurrence_id.as_ref() else {
            continue;
        };
        let file = &chunk.anchor.file_occurrence_id;
        let expected_by_symbol = chunks
            .iter()
            .position(|candidate| candidate.anchor.symbol_occurrence_id.as_ref() == Some(symbol));
        assert_eq!(
            index.chunk_position_for_symbol(symbol),
            expected_by_symbol,
            "indexed symbol-anchored chunk lookup must match the linear scan"
        );
        let expected_by_pair = chunks.iter().position(|candidate| {
            &candidate.anchor.file_occurrence_id == file
                && candidate.anchor.symbol_occurrence_id.as_ref() == Some(symbol)
        });
        assert_eq!(
            index.chunk_position_for_file_symbol(file, symbol),
            expected_by_pair,
            "indexed file+symbol chunk lookup must match the linear scan"
        );
    }

    let incident_symbols = edges
        .iter()
        .flat_map(|edge| [edge.from_occurrence.clone(), edge.to_occurrence.clone()])
        .collect::<BTreeSet<_>>();
    for symbol in &incident_symbols {
        for reverse in [false, true] {
            let expected = edges
                .iter()
                .enumerate()
                .filter(|(_, edge)| {
                    if reverse {
                        &edge.to_occurrence == symbol
                    } else {
                        &edge.from_occurrence == symbol
                    }
                })
                .map(|(position, _)| position)
                .collect::<Vec<_>>();
            assert_eq!(
                index.incident_edge_positions(symbol, reverse),
                expected.as_slice(),
                "indexed adjacency must match the linear edge scan in order"
            );
        }
    }

    let missing_file = tracedecay_domain::FileOccurrenceId::new("absent-file-occurrence")
        .expect("valid file occurrence id");
    let missing_chunk =
        tracedecay_domain::CodeSearchChunkId::new("absent-chunk").expect("valid chunk id");
    let missing_symbol = tracedecay_domain::SymbolOccurrenceId::new("absent-symbol-occurrence")
        .expect("valid symbol occurrence id");
    assert_eq!(index.file_position(&missing_file), None);
    assert_eq!(index.chunk_position(&missing_chunk), None);
    assert_eq!(index.symbol_position(&missing_symbol), None);
    assert_eq!(index.chunk_position_for_symbol(&missing_symbol), None);
    assert_eq!(
        index.chunk_position_for_file_symbol(&missing_file, &missing_symbol),
        None
    );
    assert_eq!(
        index.incident_edge_positions(&missing_symbol, false).len(),
        0
    );
    assert_eq!(
        index.incident_edge_positions(&missing_symbol, true).len(),
        0
    );

    let same_generation = scheduler.latest_complete().expect("same latest generation");
    assert!(
        Arc::ptr_eq(&latest.record_index, &same_generation.record_index),
        "repeated queries must reuse the generation-bound record index"
    );
    assert!(
        same_generation.record_index.get().is_some(),
        "the shared record index must stay built across queries"
    );
}

#[tokio::test]
async fn core_query_profile_composes_live_code_index_lanes() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let snapshot = latest.generation.snapshot();
    let scope = ResolvedScope::new(
        test_project_id(),
        snapshot.repository.clone(),
        snapshot.worktree.clone().expect("worktree id"),
        snapshot.reference.clone(),
    )
    .expect("resolved scope");
    let authority = query_authority(latest.generation.manifest().privacy_domain.clone());
    registry
        .mount_query_authority(fixture.path(), &scope, authority)
        .await
        .expect("mount core query authority");

    let request = super::super::query_runtime::QuerySearchExecutionRequestV1::new(
        "main",
        super::super::query_runtime::QuerySearchExecutionPolicyV1 {
            principal: PrincipalId::new("principal.core-query.fixture").expect("principal"),
            authorization_revision: AuthorizationRevision::new("authorization.core-query.fixture")
                .expect("authorization revision"),
            sanitizer_revision: SanitizerRevision::new(
                tracedecay_query::retrieval::QUERY_SANITIZER_REVISION_V1,
            )
            .expect("sanitizer revision"),
            normalization_revision: QueryNormalizationRevision::new(
                tracedecay_query::retrieval::QUERY_NORMALIZATION_REVISION_V1,
            )
            .expect("normalization revision"),
            exact_rule_revision: ExactAdmissionRuleRevision::new(
                tracedecay_query::retrieval::QUERY_EXACT_RULE_REVISION_V1,
            )
            .expect("exact rules revision"),
            lexical_profile_revision: ComponentRevision::new(
                tracedecay_query::retrieval::QUERY_LEXICAL_PROFILE_REVISION_V1,
            )
            .expect("lexical profile revision"),
            lexical_score_domain: ScoreDomainId::new(
                tracedecay_query::retrieval::QUERY_LEXICAL_SCORE_DOMAIN_V1,
            )
            .expect("lexical score domain"),
            fuzzy_budget: tracedecay_query::retrieval::lexical::MAX_FUZZY_TERM_EXPANSIONS_V1,
            graph_edge_kinds: vec![RelationEdgeKindV1::Calls],
            graph_max_depth: 1,
            page_size: 10,
            cursor: None,
            lexical_routing: LexicalRoutingV1::default(),
        },
    );
    let executed = registry
        .execute_query_search(&scope, request)
        .await
        .expect("core query composes live lanes");
    assert!(
        !executed.authorized.fallback.ordered_candidates.is_empty(),
        "live main symbol is returned"
    );
    assert!(
        !executed.served_stale,
        "a ready generation serves the fresh path and is never marked stale"
    );
    assert_eq!(
        executed.lexical_routes.routes,
        vec![LexicalRouteKindV1::Query],
        "a plain query runs exactly the query route"
    );
    assert!(executed.lexical_routes.matches_by_anchor.is_empty());
    registry.shutdown().await;
}

/// A lexical anchor is its own ranked route: a symbol the natural-language
/// query never reaches enters the composed page with evidence naming the
/// anchor, and the query-only page is unchanged.
#[tokio::test]
async fn lexical_anchor_route_ranks_the_anchored_symbol_with_named_evidence() {
    // The file path must not repeat the query term: path postings would
    // otherwise reach every symbol in the file and blur the anchor's effect.
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn allocate_inventory() {}\n\npub fn reserve_stock() {}\n\npub fn ship_order() {}\n",
    )]);
    let store = TempDir::new().expect("store root");
    let (registry, scope) = mounted_core_query_worktree(&fixture, &store).await;
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;

    // Whole query terms match whole indexed tokens and query subtokens match
    // the subtoken field, so this multi-token query reaches
    // `allocate_inventory` (whole term + subtokens) and nothing in
    // `reserve_stock`'s vocabulary.
    let query = "allocate_inventory callers";
    let query_only = registry
        .execute_query_search(&scope, core_search_request(query))
        .await
        .expect("query-only search composes");
    let query_only_names = ranked_symbol_names(&query_only, &latest);
    assert!(
        ranks_symbol(&query_only_names, "allocate_inventory"),
        "the natural-language query reaches allocate_inventory: {query_only_names:?}"
    );
    assert!(
        !ranks_symbol(&query_only_names, "reserve_stock"),
        "the natural-language query alone never reaches reserve_stock: {query_only_names:?}"
    );

    let routing =
        LexicalRoutingV1::new(vec!["reserve_stock".to_owned()], false).expect("one valid anchor");
    let anchored = registry
        .execute_query_search(&scope, routed_core_search_request(query, routing))
        .await
        .expect("anchored search composes");
    let anchored_names = ranked_symbol_names(&anchored, &latest);
    assert!(
        ranks_symbol(&anchored_names, "reserve_stock"),
        "the anchor route adds reserve_stock to the composed page: {anchored_names:?}"
    );
    assert!(
        ranks_symbol(&anchored_names, "allocate_inventory"),
        "the query route still contributes: {anchored_names:?}"
    );
    assert_eq!(anchored.lexical_routes.routes.len(), 2);
    let anchor_kind = anchored.lexical_routes.routes[1].clone();
    assert!(
        matches!(&anchor_kind, LexicalRouteKindV1::Anchor { anchor } if anchor.as_str() == "reserve_stock"),
        "{anchor_kind:?}"
    );
    let reserve = anchored
        .authorized
        .fallback
        .ordered_candidates
        .iter()
        .zip(&anchored_names)
        .find(|(_, name)| {
            name.as_deref()
                .is_some_and(|name| name.ends_with("reserve_stock"))
        })
        .map(|(ranked, _)| ranked)
        .expect("reserve_stock is ranked");
    let matches = anchored
        .lexical_routes
        .matches_by_anchor
        .get(&reserve.candidate.anchor_id)
        .expect("the anchored candidate carries route evidence");
    assert!(
        matches
            .iter()
            .any(|route_match| route_match.route == anchor_kind
                && route_match
                    .matched_terms
                    .iter()
                    .any(|term| term == "reserve_stock")),
        "the evidence names the anchor that ranked the hit: {matches:?}"
    );
    registry.shutdown().await;
}

/// `prefer_symbol` adds a deterministic symbol-name route built from the
/// query's identifier-shaped tokens; a query with no such token adds nothing.
#[tokio::test]
async fn preferred_symbol_route_is_derived_from_query_identifiers() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn allocate_inventory() {}\n\npub fn reserve_stock() {}\n",
    )]);
    let store = TempDir::new().expect("store root");
    let (registry, scope) = mounted_core_query_worktree(&fixture, &store).await;
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;

    let routing = LexicalRoutingV1::new(Vec::new(), true).expect("prefer_symbol routing");
    let preferred = registry
        .execute_query_search(
            &scope,
            routed_core_search_request("explain the function reserve_stock", routing.clone()),
        )
        .await
        .expect("preferred-symbol search composes");
    assert_eq!(
        preferred.lexical_routes.routes,
        vec![
            LexicalRouteKindV1::Query,
            LexicalRouteKindV1::PreferredSymbol {
                tokens: vec!["reserve_stock".to_owned()],
            },
        ],
        "stoplisted query words never become symbol tokens"
    );
    let names = ranked_symbol_names(&preferred, &latest);
    let reserve = preferred
        .authorized
        .fallback
        .ordered_candidates
        .iter()
        .zip(&names)
        .find(|(_, name)| {
            name.as_deref()
                .is_some_and(|name| name.ends_with("reserve_stock"))
        })
        .map(|(ranked, _)| ranked)
        .expect("reserve_stock is ranked");
    let matches = preferred
        .lexical_routes
        .matches_by_anchor
        .get(&reserve.candidate.anchor_id)
        .expect("the symbol-name hit carries route evidence");
    assert!(
        matches.iter().any(|route_match| matches!(
            route_match.route,
            LexicalRouteKindV1::PreferredSymbol { .. }
        )),
        "{matches:?}"
    );

    let no_identifiers = registry
        .execute_query_search(
            &scope,
            routed_core_search_request("what is the type of a", routing),
        )
        .await
        .expect("a query without identifiers still composes");
    assert_eq!(
        no_identifiers.lexical_routes.routes,
        vec![LexicalRouteKindV1::Query],
        "no identifier-shaped token means no preferred-symbol route"
    );
    registry.shutdown().await;
}

#[tokio::test]
async fn query_authority_lookup_preserves_real_mount_identity_isolation() {
    let primary = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let linked_root = TempDir::new().expect("linked worktree root");
    let linked = linked_root.path().join("linked");
    let linked_arg = linked.to_str().expect("linked worktree path");
    git(
        primary.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "linked-query",
            linked_arg,
            "main",
        ],
    );
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(2);
    for root in [primary.path(), linked.as_path()] {
        registry
            .mount_worktree(test_project_id(), root, store.path().to_path_buf())
            .await
            .expect("mount real sibling worktree");
    }

    let scope_for = |root: &Path| {
        let identity = super::super::identity::IndexingIdentityV1::resolve(root)
            .expect("mounted worktree identity");
        ResolvedScope::new(
            test_project_id(),
            identity.repository_id().clone(),
            identity.worktree_id().clone(),
            identity.head_ref().cloned(),
        )
        .expect("resolved scope")
    };
    let primary_scope = scope_for(primary.path());
    let linked_scope = scope_for(&linked);
    assert_eq!(primary_scope.repository_id, linked_scope.repository_id);
    assert_ne!(primary_scope.worktree_id, linked_scope.worktree_id);

    registry
        .mount_query_authority(
            &linked,
            &linked_scope,
            query_authority(
                PrivacyDomainId::new("privacy.query-authority-linked")
                    .expect("linked privacy domain"),
            ),
        )
        .await
        .expect("mount linked query authority");
    assert!(!registry.has_query_authority_for_scope(&primary_scope).await);
    assert!(registry.has_query_authority_for_scope(&linked_scope).await);

    registry
        .mount_query_authority(
            primary.path(),
            &primary_scope,
            query_authority(
                PrivacyDomainId::new("privacy.query-authority-primary")
                    .expect("primary privacy domain"),
            ),
        )
        .await
        .expect("mount primary query authority");
    assert!(registry.has_query_authority_for_scope(&primary_scope).await);
    assert!(registry.has_query_authority_for_scope(&linked_scope).await);

    registry.shutdown().await;
}

/// The defect this covers: during any generation rebuild search used to
/// collapse into `GenerationUnavailable` for the whole window while
/// callers/grep/context kept serving. Holding the scheduler mutex reproduces
/// exactly that window, the background worker owns the scheduler, while the
/// last complete generation stays in `serving_generation`. A seat whose
/// currency witness still re-proves against the unchanged checkout is
/// current; once the checkout drifts under the held mutex the witness
/// disproves and the fallback serves the same complete generation reported
/// stale.
///
/// The ready gate itself no longer abstains for this window. Decoupling
/// freshness from publication work moved readiness onto the per-worktree
/// source-freshness state, so the gate reads it without the scheduler and an
/// unchanged checkout stays ready while a rebuild owns the mutex, which is
/// the point of the decoupling, and what the witnessed assertion below
/// already required of the query path.
// Holding the scheduler guard across the awaits is the scenario, not an
// oversight: it is how this test occupies the rebuild window that the fallback
// exists to serve through. The guard is released before shutdown.
#[allow(clippy::await_holding_lock)]
#[tokio::test]
async fn search_serves_the_last_complete_generation_while_the_scheduler_rebuilds() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let (registry, scope) = mounted_core_query_worktree(&fixture, &store).await;

    // Baseline: the ready path, byte-for-byte, before anything is degraded.
    let fresh = registry
        .execute_query_search(&scope, core_search_request("main"))
        .await
        .expect("ready generation serves the fresh path");
    assert!(!fresh.served_stale);
    let fresh_generation = fresh.generation.clone();
    let fresh_candidates = fresh.authorized.fallback.ordered_candidates.clone();
    assert!(!fresh_candidates.is_empty(), "live main symbol is returned");

    // Enter the rebuild window: the scheduler is owned elsewhere, so the ready
    // gate cannot admit a current generation.
    let scheduler = {
        let mounted = registry.mounted.lock().await;
        Arc::clone(
            &mounted
                .get(&canonical_existing_identity(fixture.path()).expect("canonical root"))
                .expect("mounted worktree")
                .scheduler,
        )
    };
    let held = scheduler
        .lock()
        .expect("hold the scheduler as a rebuild would");
    assert!(
        registry
            .latest_complete_ready_for_scope(&scope)
            .await
            .is_some(),
        "the ready gate reads source freshness without the scheduler, so a rebuild \
         window over an unchanged checkout does not make it abstain"
    );
    assert!(
        registry
            .latest_complete_serving_for_scope(&scope)
            .await
            .is_some(),
        "the last complete generation is still held and needs no re-read"
    );

    // An unchanged checkout re-proves the seat's currency witness without the
    // scheduler, so the rebuild window alone does not degrade the answer.
    let witnessed = registry
        .execute_query_search(&scope, core_search_request("main"))
        .await
        .expect("search keeps serving through the rebuild instead of failing");
    assert!(
        !witnessed.served_stale,
        "a seat re-proven current against the unchanged checkout is current"
    );

    // Drift the checkout while the rebuild still owns the scheduler: the
    // witness disproves, the ready gate abstains, and the fallback serves the
    // last complete generation reported stale.
    //
    // The drift is Git-mediated because that is what the decoupled freshness
    // authority observes without the scheduler. A bare worktree write is the
    // documented tier-2 case: it is proven only by the periodic
    // stat-signature ladder, and until that ladder runs the bounded-staleness
    // contract deliberately keeps serving the preceding generation as
    // current. Using it here would assert against that contract rather than
    // against this test's subject, which is what search reports once the seat
    // *is* disproved mid-rebuild.
    std::fs::write(
        fixture.path().join("src/main.rs"),
        "fn main() { drifted(); }\n",
    )
    .expect("drift the checkout under the held scheduler");
    git(fixture.path(), &["add", "src/main.rs"]);
    git(fixture.path(), &["commit", "-qm", "drift under rebuild"]);
    let stale = registry
        .execute_query_search(&scope, core_search_request("main"))
        .await
        .expect("search keeps serving through the rebuild instead of failing");
    assert!(
        stale.served_stale,
        "a fallback answer past the disproved witness must be reported stale, never as current"
    );
    assert_eq!(
        stale.generation, fresh_generation,
        "the stale answer names the complete generation that actually answered"
    );
    assert_eq!(
        stale.authorized.fallback.ordered_candidates, fresh_candidates,
        "serving stale changes only the coverage marker, not ranking identity"
    );

    // The coverage marker the executor derives from this flag.
    let coverage =
        tracedecay_query::code_search::CodeIndexSearchCoverageV1::stale(stale.generation.as_str());
    assert!(coverage.any_servable(), "a stale answer is still servable");
    assert!(
        coverage.is_degraded(),
        "a stale answer says recall is partial"
    );
    assert_eq!(
        coverage.exact,
        tracedecay_query::code_search::CodeIndexLaneStatusV1::Stale {
            generation: fresh_generation.as_str().to_owned(),
        }
    );

    drop(held);
    registry.shutdown().await;
}

/// The resolution-order defect: asking the graph-ready gate first made every
/// query queue on the single-flight decode of the generation being activated,
/// so a query with a current text owner still paid an O(store) sweep. Optional
/// graph enrichment must neither block nor mark that text owner stale.
///
/// This occupies the decode barrier exactly as activation of a new generation
/// does, pinned slot empty, one decode in flight, and deliberately leaves the
/// scheduler mutex FREE, so the ready gate is admitted and would park inside it.
#[tokio::test]
async fn search_never_awaits_an_in_flight_decode_while_a_generation_is_servable() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let (registry, scope) = mounted_core_query_worktree(&fixture, &store).await;

    // Baseline: the ready path admits, byte-for-byte, before anything degrades.
    let fresh = registry
        .execute_query_search(&scope, core_search_request("main"))
        .await
        .expect("ready generation serves the fresh path");
    assert!(!fresh.served_stale);
    let fresh_generation = fresh.generation.clone();
    let fresh_candidates = fresh.authorized.fallback.ordered_candidates.clone();
    assert!(!fresh_candidates.is_empty(), "live main symbol is returned");

    let scheduler = {
        let mounted = registry.mounted.lock().await;
        Arc::clone(
            &mounted
                .get(&canonical_existing_identity(fixture.path()).expect("canonical root"))
                .expect("mounted worktree")
                .scheduler,
        )
    };
    let (held_decode, decodes_before) = {
        let scheduler = scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        (
            scheduler.hold_active_decode(),
            scheduler.sealed_decode_count(),
        )
    };
    assert!(
        registry
            .latest_complete_serving_for_scope(&scope)
            .await
            .is_some(),
        "the last complete generation is still held and needs no decode"
    );

    let current = tokio::time::timeout(
        Duration::from_secs(30),
        registry.execute_query_search(&scope, core_search_request("main")),
    )
    .await
    .expect("a servable generation must never queue on the decode barrier")
    .expect("search serves through the activation window");
    assert!(
        !current.served_stale,
        "a current text authority must stay fresh while optional graph decode is in flight"
    );
    assert_eq!(
        current.generation, fresh_generation,
        "the current answer names the complete generation that actually answered"
    );
    assert_eq!(
        current.authorized.fallback.ordered_candidates, fresh_candidates,
        "optional graph decode cannot change exact and lexical ranking identity"
    );
    assert_eq!(
        scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sealed_decode_count(),
        decodes_before,
        "the serving path must not enter the sealed decode at all"
    );

    drop(held_decode);
    registry.shutdown().await;
}

/// The cold-restore window: a sealed active generation is on disk and the
/// freshness fences pass, but the serving slot is empty because activation has
/// not seated anything yet. The typed refusal is already determined, the
/// activation gate can only ever admit the seated slot, so search resolution
/// must deliver that verdict without joining (or starting) the single-flight
/// O(store) decode. Before the reorder, a cold `search` against a rebuilding
/// generation parked on that decode for 76 s before returning the refusal the
/// daemon already knew; the same refusal is sub-second once delivered
/// decode-free.
#[tokio::test]
async fn search_refusal_with_nothing_servable_never_joins_the_decode() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let (registry, scope) = mounted_core_query_worktree(&fixture, &store).await;

    // Baseline: the mounted worktree serves before the window opens.
    registry
        .execute_query_search(&scope, core_search_request("main"))
        .await
        .expect("ready generation serves the fresh path");

    // Enter the window: nothing seated, and the active-generation decode is
    // owned by an in-flight activation that has not completed.
    registry.clear_serving_generation_for_scope(&scope).await;
    let scheduler = {
        let mounted = registry.mounted.lock().await;
        Arc::clone(
            &mounted
                .get(&canonical_existing_identity(fixture.path()).expect("canonical root"))
                .expect("mounted worktree")
                .scheduler,
        )
    };
    let held_decode = scheduler
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .hold_active_decode();

    let refusal = match tokio::time::timeout(
        Duration::from_secs(5),
        registry.execute_query_search(&scope, core_search_request("main")),
    )
    .await
    .expect("a refusal the scheduler already knows must not wait on the decode")
    {
        Err(refusal) => refusal,
        Ok(_) => panic!("nothing servable stays a typed refusal"),
    };
    assert!(
        matches!(
            refusal,
            super::super::query_runtime::QuerySearchExecutionErrorV1::GenerationUnavailable
                | super::super::query_runtime::QuerySearchExecutionErrorV1::GenerationUnverified
        ),
        "the verdict itself is unchanged: {refusal:?}"
    );
    assert_eq!(
        held_decode.waiter_count(),
        0,
        "the refusal path must not park on the publication decode flight"
    );

    drop(held_decode);
    registry.shutdown().await;
}

/// A seated graph generation is already the decoded serving authority. Root
/// graph/status reads must not ask the publication decoder cache to prove that
/// fact again: the cache may be temporarily claimed by unrelated activation
/// work while the immutable serving handle remains fully usable.
#[tokio::test]
async fn root_graph_ready_does_not_depend_on_the_publication_decode_cache() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let (registry, scope) = mounted_core_query_worktree_with_one_permit(&fixture, &store).await;
    registry.request_complete_generation(fixture.path()).await;
    // Graph preparation can outlive its reconcile-pass guard. Drain the
    // worker through its parked phase before fencing new background passes,
    // so every decode waiter below belongs to a readiness call.
    settled_owners_with_idle_admission(&registry, &[fixture.path()]).await;
    let admission = registry
        .background_reconcile_admission()
        .acquire_owned()
        .await
        .expect("hold the settled background owner at its dequeue point");
    let serving = registry
        .latest_complete_serving_for_scope(&scope)
        .await
        .expect("mounted graph generation serves");
    serving
        .production_graph_serving()
        .expect("the serving generation has activated its graph lane");
    let generation_id = serving.generation().manifest().generation_id.clone();

    let scheduler = {
        let mounted = registry.mounted.lock().await;
        Arc::clone(
            &mounted
                .get(&canonical_existing_identity(fixture.path()).expect("canonical root"))
                .expect("mounted worktree")
                .scheduler,
        )
    };
    let held_decode = scheduler
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .hold_active_decode();

    let parked_owner = held_decode.waiter_count();
    assert_eq!(parked_owner, 0, "the settled owner has no decode waiter");

    let ready = tokio::time::timeout(
        Duration::from_secs(30),
        registry.latest_complete_ready_decoded_for_root_scope(fixture.path(), &scope),
    )
    .await
    .expect("root graph readiness must not wait for the decode cache")
    .expect("the seated graph generation remains ready");
    assert_eq!(
        ready.generation().manifest().generation_id,
        generation_id,
        "the exact seated generation remains authoritative"
    );
    assert_eq!(
        held_decode.waiter_count(),
        parked_owner,
        "root graph readiness must not join the publication decode flight"
    );

    let scope_ready = tokio::time::timeout(
        Duration::from_secs(30),
        registry.latest_complete_ready_decoded_for_scope(&scope),
    )
    .await
    .expect("scope query readiness must not wait for the decode cache")
    .expect("the seated graph generation remains ready for scoped queries");
    assert_eq!(
        scope_ready.generation().manifest().generation_id,
        generation_id,
        "scoped query admission must trust the exact seated generation"
    );
    assert_eq!(
        held_decode.waiter_count(),
        parked_owner,
        "scope query readiness must not join the publication decode flight"
    );

    drop(held_decode);
    drop(admission);
    registry.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mounted_map_contention_cannot_hide_query_authority() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let (registry, scope) = mounted_core_query_worktree(&fixture, &store).await;
    let held = registry.mounted.lock().await;
    let lookup_registry = registry.clone();
    let lookup_scope = scope.clone();
    let lookup = tokio::spawn(async move {
        lookup_registry
            .query_authority_for_scope(&lookup_scope)
            .await
    });
    tokio::time::sleep(Duration::from_millis(25)).await;
    assert!(
        !lookup.is_finished(),
        "map contention waits for the micro-held map authority instead of fabricating unavailability"
    );

    drop(held);
    assert!(
        lookup
            .await
            .expect("query-authority lookup joins")
            .is_some(),
        "the mounted query authority remains visible after map contention"
    );
    registry.shutdown().await;
}

/// Fail-closed: the fallback serves a *retained complete* generation, never a
/// missing one. With no mounted worktree neither resolver can produce one, and
/// the typed fail-fast is preserved rather than degraded into an empty answer.
#[tokio::test]
async fn search_fails_fast_when_no_complete_generation_exists() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    // The mounted registry only lends this test a real scope; the queries
    // below run against an empty registry, so a text-current seat is all the
    // scope derivation needs and graph seating is not awaited.
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    let snapshot = text.metadata().snapshot();
    let scope = ResolvedScope::new(
        test_project_id(),
        snapshot.repository.clone(),
        snapshot.worktree.clone().expect("worktree id"),
        snapshot.reference.clone(),
    )
    .expect("resolved scope");

    let empty = CodeIndexSchedulerRegistryV1::new(1);
    assert!(
        empty
            .latest_complete_serving_for_scope(&scope)
            .await
            .is_none(),
        "an unmounted scope has no retained generation to serve"
    );
    // `ExecutedQuerySearchV1` intentionally omits `Debug` (it carries the
    // sanitized query), so assert on the error arm directly.
    match empty
        .execute_query_search(&scope, core_search_request("main"))
        .await
    {
        Err(super::super::query_runtime::QuerySearchExecutionErrorV1::GenerationUnavailable) => {}
        Err(other) => panic!("expected the typed fail-fast, got {other:?}"),
        Ok(_) => panic!("absent generations must not be degraded into a stale answer"),
    }

    empty.shutdown().await;
    registry.shutdown().await;
}

/// The live outage this covers: a scope's branch label moves, a restored
/// generation was sealed before a `git switch`, or a retained route scope
/// pinned the label that was live at project open, while the worktree the
/// daemon is serving stays byte-identical. The label is not checkout
/// identity: the ready ladder has already verified the generation against
/// the live worktree, so the exact worktree's own graph must keep serving as
/// current instead of degrading to stale (queries) or `Unavailable` (graph
/// reads and the runtime census, which have no stale arm and were orphaned
/// until the route reopened).
#[tokio::test]
async fn moved_reference_label_still_serves_the_exact_worktree_as_current() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let (registry, scope) = mounted_core_query_worktree(&fixture, &store).await;

    // Baseline under the sealed reference: the ready path, byte-for-byte.
    let fresh = registry
        .execute_query_search(&scope, core_search_request("main"))
        .await
        .expect("ready generation serves the fresh path");
    assert!(!fresh.served_stale);
    let fresh_generation = fresh.generation.clone();
    let fresh_candidates = fresh.authorized.fallback.ordered_candidates.clone();
    assert!(!fresh_candidates.is_empty(), "live main symbol is returned");

    // The scope's label moves. Nothing about the worktree changes, and the
    // daemon mounts the authority for the *new* scope exactly as project open
    // does.
    let moved = moved_reference_scope(&scope);
    let latest = registry
        .latest_complete_fresh(fixture.path())
        .await
        .expect("retained generation");
    mount_core_query_authority(&registry, fixture.path(), &moved, &latest).await;

    let ready = registry
        .latest_complete_ready_for_scope(&moved)
        .await
        .expect("a moved label must not orphan the exact worktree's ready generation");
    assert_eq!(
        ready.generation.manifest().generation_id,
        fresh_generation,
        "the ready gate serves the generation verified against this worktree"
    );
    // Attribution is generation-bound, not scope-bound: the served generation
    // still names its own sealed reference, so the answer is attributed to the
    // revision that produced it rather than to the scope that asked.
    assert_ne!(
        ready.generation.snapshot().reference,
        moved.reference,
        "the served generation keeps its own sealed reference"
    );

    let answered = registry
        .execute_query_search(&moved, core_search_request("main"))
        .await
        .expect("search survives a moved reference label instead of failing");
    assert!(
        !answered.served_stale,
        "a byte-identical worktree is current regardless of the label the scope carries"
    );
    assert_eq!(
        answered.generation, fresh_generation,
        "the answer names the complete generation that actually answered"
    );
    assert_eq!(
        answered.authorized.fallback.ordered_candidates, fresh_candidates,
        "the label move changes nothing about ranking identity"
    );

    // The grep/context/callers ladder survives the same move.
    let ladder = registry
        .latest_complete_fresh_for_scope(&moved)
        .await
        .expect("the callable-code ladder also serves through a moved reference");
    assert_eq!(ladder.generation.manifest().generation_id, fresh_generation);

    // The root-scope ready gate behind graph reads and the runtime census,
    // the arms with no stale fallback, must not be orphaned either. Seating
    // races the publication event, so the gate is polled bounded.
    let mut signals = OwnerSignals::subscribe(&registry, fixture.path()).await;
    let decoded = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(decoded) = registry
                .latest_complete_ready_decoded_for_root_scope(fixture.path(), &moved)
                .await
            {
                break decoded;
            }
            signals.changed().await;
        }
    })
    .await
    .expect("graph reads and the census survive a moved reference label");
    assert_eq!(
        decoded.generation.manifest().generation_id,
        fresh_generation
    );

    registry.shutdown().await;
}

/// The second half of the outage: search resolves its generation without ever
/// running the freshness ladder, so when both arms came up empty nothing
/// requested the reconcile that would remedy it, the typed failure repeated
/// forever. Search must now ask for its own remedy, exactly once per due
/// window, and must still never reconcile inline or park.
// Holding the scheduler guard across the awaits is the scenario: it is how this
// test occupies the window where neither arm can resolve. Released before
// shutdown.
#[allow(clippy::await_holding_lock)]
#[tokio::test]
async fn search_requests_one_background_reconcile_when_nothing_is_servable() {
    let fixture = GitFixture::new(&[("src/main.rs", "fn main() {}\n")]);
    let store = TempDir::new().expect("store root");
    let (registry, scope) = mounted_core_query_worktree_with_one_permit(&fixture, &store).await;

    // Occupy the single background-reconcile permit so the worker parks at its
    // dequeue point and the pending wake stays observable for the whole test.
    let admission = registry
        .background_reconcile_admission()
        .acquire_owned()
        .await
        .expect("background reconcile admission");

    let scheduler = {
        let mounted = registry.mounted.lock().await;
        Arc::clone(
            &mounted
                .get(&canonical_existing_identity(fixture.path()).expect("canonical root"))
                .expect("mounted worktree")
                .scheduler,
        )
    };
    // Nothing retained and the scheduler owned elsewhere: both arms come up
    // empty, which is the exact None/None admission that used to be silent.
    registry.clear_serving_generation_for_scope(&scope).await;
    let held = scheduler
        .lock()
        .expect("hold the scheduler as a rebuild would");
    registry.clear_pending_wake_for_scope(&scope).await;

    match registry
        .execute_query_search(&scope, core_search_request("main"))
        .await
    {
        Err(super::super::query_runtime::QuerySearchExecutionErrorV1::GenerationUnverified) => {}
        Err(other) => panic!("expected the typed unverified state, got {other:?}"),
        Ok(_) => panic!("absent generations must not be degraded into an answer"),
    }
    let stamped = registry
        .pending_wake_micros_for_scope(&scope)
        .await
        .expect("mounted worktree");
    assert_ne!(
        stamped, 0,
        "a search that resolved to nothing must request the rebuild that remedies it"
    );

    // Repeated failing searches inside the same due window must not storm the
    // worker: the outstanding wake already is the remedy they would ask for.
    for _ in 0..4 {
        let _ = registry
            .execute_query_search(&scope, core_search_request("main"))
            .await;
        assert!(
            matches!(
                registry.request_query_background_reconcile(&scope).await,
                CodeIndexReconcileAdmissionV1::Unavailable
            ),
            "an outstanding wake must debounce every further admission"
        );
        assert_eq!(
            registry
                .pending_wake_micros_for_scope(&scope)
                .await
                .expect("mounted worktree"),
            stamped,
            "the pending arrival must keep the first admission's instant"
        );
    }

    // A fresh due window (the worker claimed the wake) admits exactly one more.
    registry.clear_pending_wake_for_scope(&scope).await;
    assert!(
        matches!(
            registry.request_query_background_reconcile(&scope).await,
            CodeIndexReconcileAdmissionV1::Accepted
        ),
        "a new due window admits one request"
    );
    assert!(
        matches!(
            registry.request_query_background_reconcile(&scope).await,
            CodeIndexReconcileAdmissionV1::Unavailable
        ),
        "and only one"
    );

    drop(held);
    // Release the worker before shutdown: it is parked on this permit, and
    // `shutdown` joins its task.
    drop(admission);
    registry.shutdown().await;
}

#[test]
fn layout_scan_progress_publish_does_not_wait_for_status_reader() {
    let generation = CodeGenerationId::new("generation.progress-scan").expect("generation");
    let slot = Arc::new(std::sync::RwLock::new(
        super::super::CodeIndexBuildProgressSlotStateV1::default(),
    ));
    let owner = slot
        .write()
        .expect("progress owner")
        .replace_generation(generation.clone());
    let status_reader = slot.read().expect("status progress reader");

    let started = Instant::now();
    let published = super::super::try_publish_build_progress(
        &slot,
        &generation,
        owner,
        progress_snapshot_for_generation(&generation, 1),
    );
    assert!(
        started.elapsed() < Duration::from_millis(100),
        "observational progress must not block the authenticated layout scan"
    );
    assert!(!published, "a busy observational slot must skip the sample");
    drop(status_reader);

    assert!(super::super::try_publish_build_progress(
        &slot,
        &generation,
        owner,
        progress_snapshot_for_generation(&generation, 2),
    ));
    assert_eq!(
        slot.read()
            .expect("published progress")
            .snapshot()
            .expect("progress snapshot")
            .committed_pages,
        2
    );
}

#[tokio::test]
async fn callable_application_operations_consume_exact_lexical_and_graph_owners() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub trait Processor { fn process(&self, input: u32) -> u32; }\n\
         pub struct Doubler;\n\
         impl Processor for Doubler {\n\
             fn process(&self, input: u32) -> u32 { input * 2 }\n\
         }\n\
         pub struct Tripler;\n\
         impl Processor for Tripler {\n\
             fn process(&self, input: u32) -> u32 { input * 3 }\n\
         }\n\
         pub fn via_trait(processor: &Doubler, input: u32) -> u32 {\n\
             Processor::process(processor, input)\n\
         }\n\
         pub fn caller() { callee(); }\n\
         pub fn callee() {}\n",
    )]);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let generation = latest.generation.manifest().generation_id.clone();
    let cancellation =
        tracedecay_contracts::CancellationSignal::active("cancel.callable-graph-projection")
            .expect("graph cancellation");
    let publisher =
        tracedecay_code_index::graph_projection::HermeticCodeGraphProjectionStore::memory(
            &cancellation,
        )
        .expect("graph publisher");
    publisher
        .publish_indexed_with_cancellation(
            &generation,
            latest.generation.edges(),
            latest.generation.chunks().chunks(),
            &latest.generation.snapshot().files,
            latest.generation.symbols(),
            Arc::new(tracedecay_graph_db::NeverCancelled),
        )
        .expect("publish indexed graph");
    let graph_store = Arc::new(
        publisher
            .verified_store(&generation)
            .expect("verified graph"),
    );
    graph_store
        .warm_interactive_catalog_with_cancellation(
            None,
            Arc::new(tracedecay_graph_db::NeverCancelled),
        )
        .expect("warm graph catalog");
    let graph_reader = graph_store
        .evidence_reader_with_cancellation(
            &generation,
            Some(latest.generation.snapshot().repository.clone()),
            latest.source_freshness().expect("source freshness"),
            Arc::new(tracedecay_graph_db::NeverCancelled),
        )
        .expect("graph reader");
    latest
        .install_graph_serving(
            graph_reader,
            Some(graph_store),
            super::super::CodeGraphServingAuthorityV1::Memory,
        )
        .expect("install interactive graph serving");
    assert_eq!(latest.generation.manifest().generation_id, generation);
    let repository = latest.generation.snapshot().repository.clone();
    let worktree = latest
        .generation
        .snapshot()
        .worktree
        .clone()
        .expect("worktree identity");
    let scope = CodeQueryScope::new(generation.clone(), None).expect("query scope");

    let exact_operation =
        callable_code_operation(CallableCodeOperationKind::ExactOccurrence).expect("operation");
    let exact_context = application_context(&exact_operation, repository.clone(), worktree.clone());
    mount_query_authority(
        &registry,
        fixture.path(),
        &exact_context,
        latest.generation.manifest().privacy_domain.clone(),
    )
    .await;
    let exact_request =
        ExactOccurrenceRequest::new("caller", None, scope.clone(), query_meta()).expect("exact");
    let exact = registry
        .exact_occurrence(
            RetrievalPortContext {
                request: &exact_context,
                operation: &exact_operation,
            },
            &exact_request,
        )
        .await;
    let exact_repeat = registry
        .exact_occurrence(
            RetrievalPortContext {
                request: &exact_context,
                operation: &exact_operation,
            },
            &exact_request,
        )
        .await;
    assert!(
        exact.evidence().finished_at > latest.generation.manifest().seal.sealed_at,
        "query completion time must not reuse the generation seal time"
    );
    assert_eq!(
        serde_json::to_vec(&exact.evidence().payload).expect("serialize exact payload"),
        serde_json::to_vec(&exact_repeat.evidence().payload)
            .expect("serialize repeated exact payload"),
        "same generation and request produce byte-stable production query payload"
    );
    match exact {
        RetrievalPortOutcome::Partial(evidence) => {
            let page = evidence.payload.expect("exact page");
            assert_eq!(page.generation, generation);
            assert!(
                !page.items.is_empty(),
                "exact operation must return production lane evidence"
            );
        }
        outcome => panic!("expected definition-only exact operation, got {outcome:?}"),
    }

    let lexical_operation =
        callable_code_operation(CallableCodeOperationKind::PhraseSearch).expect("operation");
    let lexical_context =
        application_context(&lexical_operation, repository.clone(), worktree.clone());
    let query = EphemeralSanitizedQueryViewV1::sanitize(
        "callee",
        SanitizerRevision::new("sanitizer.query.fixture").expect("sanitizer"),
        QueryNormalizationRevision::new("normalization.query.fixture").expect("normalization"),
    )
    .expect("query");
    let lexical_request = PhraseSearchRequest::new(
        query,
        vec!["callee".to_owned()],
        Vec::new(),
        0,
        scope.clone(),
        query_meta(),
    )
    .expect("lexical");
    let lexical = registry
        .phrase_search(
            RetrievalPortContext {
                request: &lexical_context,
                operation: &lexical_operation,
            },
            &lexical_request,
        )
        .await;
    match lexical {
        RetrievalPortOutcome::Completed(evidence) => {
            let page = evidence.payload.expect("lexical page");
            assert_eq!(page.generation, generation);
            assert!(
                !page.items.is_empty(),
                "lexical operation must return production lane evidence"
            );
        }
        outcome => panic!("expected completed lexical operation, got {outcome:?}"),
    }

    let caller = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("caller"))
        .expect("caller symbol")
        .occurrence
        .as_str()
        .to_owned();
    let graph_operation =
        callable_code_operation(CallableCodeOperationKind::Callees).expect("operation");
    let graph_context = application_context(&graph_operation, repository.clone(), worktree.clone());
    let graph_request = CodeRelationRequest {
        node_id: caller,
        maximum_depth: 2,
        resolve_trait_dispatch: false,
        scope: scope.clone(),
        meta: query_meta(),
    };
    let graph = registry
        .callees(
            RetrievalPortContext {
                request: &graph_context,
                operation: &graph_operation,
            },
            &graph_request,
        )
        .await;
    match graph {
        RetrievalPortOutcome::Completed(evidence) => {
            let page = evidence.payload.expect("graph page");
            assert_eq!(page.generation, generation);
            assert_eq!(page.items.len(), 1);
            let callee = &page.items[0];
            assert_eq!(callee.edge_kind, "calls");
            assert_eq!(callee.symbol.name, "callee");
            assert_eq!(callee.symbol.file, "src/lib.rs");
            assert_eq!(callee.symbol.line, 14);
            assert_eq!(callee.symbol.end_line, 14);
        }
        outcome => panic!("expected completed graph operation, got {outcome:?}"),
    }

    let via_trait = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("via_trait"))
        .expect("trait caller symbol")
        .occurrence
        .as_str()
        .to_owned();
    let trait_method = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| {
            // Trait-impl methods are owned by `<Type as Trait>`, so a
            // `contains("Processor")` probe also matches every impl of the
            // trait. Only the declaration itself is owned by the trait.
            record.simple_name == "process"
                && record.qualified_name.ends_with("::Processor::process")
                && record.kind == "method"
        })
        .expect("trait method symbol")
        .occurrence
        .as_str()
        .to_owned();
    let implementation_method = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| {
            record.simple_name == "process"
                && record.qualified_name.contains("Doubler")
                && record.kind == "method"
        })
        .expect("implementation method symbol")
        .occurrence
        .as_str()
        .to_owned();
    let second_implementation_method = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| {
            record.simple_name == "process"
                && record.qualified_name.contains("Tripler")
                && record.kind == "method"
        })
        .expect("second implementation method symbol")
        .occurrence
        .as_str()
        .to_owned();
    let direct_dispatch_request = CodeRelationRequest {
        node_id: via_trait.clone(),
        maximum_depth: 1,
        resolve_trait_dispatch: false,
        scope: scope.clone(),
        meta: query_meta(),
    };
    let direct_dispatch = registry
        .callees(
            RetrievalPortContext {
                request: &graph_context,
                operation: &graph_operation,
            },
            &direct_dispatch_request,
        )
        .await;
    let RetrievalPortOutcome::Completed(direct_dispatch) = direct_dispatch else {
        panic!("expected completed direct trait call");
    };
    let direct_dispatch = direct_dispatch.payload.expect("direct trait call page");
    assert!(
        direct_dispatch
            .items
            .iter()
            .any(|record| record.symbol.node_id == trait_method)
    );
    assert!(
        direct_dispatch
            .items
            .iter()
            .all(|record| record.symbol.node_id != implementation_method)
    );

    let mut resolved_meta = query_meta();
    resolved_meta.page = PageRequest::first(1).expect("dispatch page size");
    let resolved_dispatch_request = CodeRelationRequest {
        node_id: via_trait.clone(),
        maximum_depth: 1,
        resolve_trait_dispatch: true,
        scope: scope.clone(),
        meta: resolved_meta,
    };
    let resolved_dispatch = registry
        .callees(
            RetrievalPortContext {
                request: &graph_context,
                operation: &graph_operation,
            },
            &resolved_dispatch_request,
        )
        .await;
    let RetrievalPortOutcome::Completed(resolved_dispatch) = resolved_dispatch else {
        panic!("expected completed resolved trait call");
    };
    let resolved_dispatch = resolved_dispatch.payload.expect("resolved trait call page");
    assert_eq!(resolved_dispatch.total, Some(3));
    assert_eq!(resolved_dispatch.items.len(), 1);
    assert_eq!(resolved_dispatch.items[0].symbol.node_id, trait_method);
    assert!(!resolved_dispatch.items[0].dispatch_via_trait);
    let cursor = resolved_dispatch
        .next_cursor
        .expect("resolved dispatch continuation");
    let mut continuation_meta = query_meta();
    continuation_meta.page = PageRequest::new(1, Some(cursor)).expect("dispatch continuation");
    let continuation_request = CodeRelationRequest {
        node_id: via_trait,
        maximum_depth: 1,
        resolve_trait_dispatch: true,
        scope: scope.clone(),
        meta: continuation_meta,
    };
    let continuation = registry
        .callees(
            RetrievalPortContext {
                request: &graph_context,
                operation: &graph_operation,
            },
            &continuation_request,
        )
        .await;
    let RetrievalPortOutcome::Completed(continuation) = continuation else {
        panic!("expected completed resolved trait continuation");
    };
    let continuation = continuation
        .payload
        .expect("resolved trait continuation page");
    assert_eq!(continuation.items.len(), 1);
    let second_cursor = continuation
        .next_cursor
        .clone()
        .expect("second resolved dispatch continuation");
    let mut second_continuation_meta = query_meta();
    second_continuation_meta.page =
        PageRequest::new(1, Some(second_cursor)).expect("second dispatch continuation");
    let second_continuation_request = CodeRelationRequest {
        node_id: continuation_request.node_id.clone(),
        maximum_depth: 1,
        resolve_trait_dispatch: true,
        scope: scope.clone(),
        meta: second_continuation_meta,
    };
    let second_continuation = registry
        .callees(
            RetrievalPortContext {
                request: &graph_context,
                operation: &graph_operation,
            },
            &second_continuation_request,
        )
        .await;
    let RetrievalPortOutcome::Completed(second_continuation) = second_continuation else {
        panic!("expected second completed resolved trait continuation");
    };
    let second_continuation = second_continuation
        .payload
        .expect("second resolved trait continuation page");
    assert_eq!(second_continuation.items.len(), 1);
    assert_eq!(
        continuation
            .items
            .iter()
            .chain(&second_continuation.items)
            .map(|item| item.symbol.node_id.as_str())
            .collect::<BTreeSet<_>>(),
        BTreeSet::from([
            implementation_method.as_str(),
            second_implementation_method.as_str(),
        ])
    );
    assert!(
        continuation
            .items
            .iter()
            .chain(&second_continuation.items)
            .all(|implementation| {
                implementation.dispatch_via_trait
                    && implementation.dispatch_from.as_deref() == Some(trait_method.as_str())
                    && implementation.depth == Some(1)
            })
    );
    assert!(second_continuation.next_cursor.is_none());

    let qualified_name = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("callee"))
        .expect("callee symbol")
        .qualified_name
        .clone();
    let qualified_operation =
        callable_code_operation(CallableCodeOperationKind::QualifiedName).expect("operation");
    let qualified_context =
        application_context(&qualified_operation, repository.clone(), worktree.clone());
    let qualified_request = QualifiedNameRequest {
        qualified_name,
        scope: graph_request.scope.clone(),
        meta: query_meta(),
    };
    let qualified = registry
        .qualified_name(
            RetrievalPortContext {
                request: &qualified_context,
                operation: &qualified_operation,
            },
            &qualified_request,
        )
        .await;
    assert_eq!(
        qualified
            .evidence()
            .payload
            .as_ref()
            .expect("qualified page")
            .items
            .len(),
        1
    );

    let file = latest.generation.snapshot().files[0]
        .file_occurrence_id
        .clone();
    let metadata_operation =
        callable_code_operation(CallableCodeOperationKind::SourceMetadata).expect("operation");
    let metadata_context = application_context(&metadata_operation, repository, worktree);
    let metadata_request =
        SourceMetadataRequest::new(vec![file], graph_request.scope.clone(), query_meta())
            .expect("metadata request");
    let metadata = registry
        .source_metadata(
            RetrievalPortContext {
                request: &metadata_context,
                operation: &metadata_operation,
            },
            &metadata_request,
        )
        .await;
    let metadata_page = metadata.evidence().payload.as_ref().expect("metadata page");
    assert_eq!(metadata_page.items[0].path, "src/lib.rs");
    assert_eq!(metadata_page.items[0].language.as_deref(), Some("rust"));

    let facets_operation =
        callable_code_operation(CallableCodeOperationKind::Facets).expect("operation");
    let facets_context = application_context(
        &facets_operation,
        latest.generation.snapshot().repository.clone(),
        latest
            .generation
            .snapshot()
            .worktree
            .clone()
            .expect("worktree"),
    );
    let facets = registry
        .facets(
            RetrievalPortContext {
                request: &facets_context,
                operation: &facets_operation,
            },
            &CodeFacetRequest {
                dimension: CodeFacetDimension::Kind,
                scope: graph_request.scope.clone(),
                meta: query_meta(),
            },
        )
        .await;
    assert_ne!(
        facets
            .evidence()
            .payload
            .as_ref()
            .expect("facet page")
            .items
            .len(),
        0
    );

    let timeline_operation =
        callable_code_operation(CallableCodeOperationKind::Timeline).expect("operation");
    let timeline_context = application_context(
        &timeline_operation,
        latest.generation.snapshot().repository.clone(),
        latest
            .generation
            .snapshot()
            .worktree
            .clone()
            .expect("worktree"),
    );
    let timeline = registry
        .timeline(
            RetrievalPortContext {
                request: &timeline_context,
                operation: &timeline_operation,
            },
            &CodeTimelineRequest {
                scope: graph_request.scope.clone(),
                meta: query_meta(),
            },
        )
        .await;
    assert_eq!(
        timeline
            .evidence()
            .payload
            .as_ref()
            .expect("timeline page")
            .items
            .len(),
        1
    );

    let callee = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("callee"))
        .expect("callee")
        .occurrence
        .as_str()
        .to_owned();
    let processor = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("Processor"))
        .expect("processor trait")
        .occurrence
        .as_str()
        .to_owned();
    let doubler = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("Doubler"))
        .expect("doubler type")
        .occurrence
        .as_str()
        .to_owned();
    let references_operation =
        callable_code_operation(CallableCodeOperationKind::References).expect("operation");
    let references_context = application_context(
        &references_operation,
        latest.generation.snapshot().repository.clone(),
        latest
            .generation
            .snapshot()
            .worktree
            .clone()
            .expect("worktree"),
    );
    let references = registry
        .references(
            RetrievalPortContext {
                request: &references_context,
                operation: &references_operation,
            },
            &CodeNavigationRequest {
                node_id: callee.clone(),
                scope: graph_request.scope.clone(),
                meta: query_meta(),
            },
        )
        .await;
    assert_ne!(
        references
            .evidence()
            .payload
            .as_ref()
            .expect("references page")
            .items
            .len(),
        0
    );

    let warming_text = {
        let mounted = registry.mounted.lock().await;
        mounted
            .get(&canonical_existing_identity(fixture.path()).expect("canonical root"))
            .expect("mounted worktree")
            .historical_generation_owner
            .published_text_generation(&generation)
            .expect("read retained generation metadata")
            .expect("partitioned retained generation")
    };
    install_verified_graph_store_on_text(&warming_text, &latest);
    assert!(
        !warming_text.query_owners_are_ready(),
        "the callable graph check must use an owner whose lexical projection is still warming"
    );

    let cold_repository = latest.generation.snapshot().repository.clone();
    let cold_worktree = latest
        .generation
        .snapshot()
        .worktree
        .clone()
        .expect("worktree identity");
    let scheduler = {
        let mounted = registry.mounted.lock().await;
        let worktree = mounted
            .get(&canonical_existing_identity(fixture.path()).expect("canonical root"))
            .expect("mounted worktree");
        *worktree
            .serving_generation
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        *worktree
            .text_generation
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(warming_text);
        assert!(
            worktree
                .text_generation
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_some(),
            "the verified graph remains seated on its lightweight generation owner"
        );
        Arc::clone(&worktree.scheduler)
    };
    drop(latest);
    let decodes_before = scheduler
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .sealed_decode_count();
    let held_decode = scheduler
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .hold_active_decode();
    let cursor_profile = TempDir::new().expect("cursor profile");
    let cursor_runtime =
        tracedecay_global_db::tests::harness::RegisteredGlobalDbTestRuntime::profile(
            cursor_profile.path(),
        )
        .await
        .expect("cursor key runtime");
    let cursor_keys = SessionTemporalAccess::new(cursor_runtime.profile_database())
        .load_session_cursor_key_provider_result()
        .await
        .expect("cursor keys");
    tokio::time::timeout(
        Duration::from_secs(2),
        super::super::query_runtime::mount_core_query_authority_on_project_open(
            &registry,
            fixture.path(),
            graph_context.scope(),
            &cursor_keys,
        ),
    )
    .await
    .expect("core query authority mount must not wait on lexical decode")
    .expect("mount core query authority from retained metadata");
    macro_rules! assert_graph_only_query {
        ($kind:expr, $method:ident, $request:expr) => {{
            let operation = callable_code_operation($kind).expect("operation");
            let context =
                application_context(&operation, cold_repository.clone(), cold_worktree.clone());
            let outcome = tokio::time::timeout(
                Duration::from_secs(2),
                registry.$method(
                    RetrievalPortContext {
                        request: &context,
                        operation: &operation,
                    },
                    &$request,
                ),
            )
            .await
            .expect("graph-only query must not wait on the lexical decode");
            assert!(
                matches!(outcome, RetrievalPortOutcome::Completed(_)),
                "{} must serve from the retained verified graph: {outcome:?}",
                $kind.as_str(),
            );
            assert_eq!(
                scheduler
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .sealed_decode_count(),
                decodes_before,
                "{} must not decode the sealed lexical generation",
                $kind.as_str(),
            );
        }};
    }
    assert_graph_only_query!(
        CallableCodeOperationKind::Implementations,
        implementations,
        CodeImplementationsRequest {
            selector: ImplementationSelector::Trait {
                name: "Processor".to_owned(),
            },
            scope: graph_request.scope.clone(),
            meta: query_meta(),
        }
    );
    assert_graph_only_query!(
        CallableCodeOperationKind::TypeHierarchy,
        type_hierarchy,
        CodeHierarchyRequest {
            node_id: doubler.clone(),
            maximum_depth: 2,
            scope: graph_request.scope.clone(),
            meta: query_meta(),
        }
    );
    assert_graph_only_query!(
        CallableCodeOperationKind::Callers,
        callers,
        CodeRelationRequest {
            node_id: callee.clone(),
            maximum_depth: 2,
            resolve_trait_dispatch: false,
            scope: graph_request.scope.clone(),
            meta: query_meta(),
        }
    );
    assert_graph_only_query!(
        CallableCodeOperationKind::Impact,
        impact,
        CodeImpactRequest {
            node_id: callee.clone(),
            maximum_depth: 2,
            scope: graph_request.scope.clone(),
            meta: query_meta(),
        }
    );
    assert_graph_only_query!(
        CallableCodeOperationKind::Declaration,
        declaration,
        CodeNavigationRequest {
            node_id: processor,
            scope: graph_request.scope.clone(),
            meta: query_meta(),
        }
    );
    assert_graph_only_query!(
        CallableCodeOperationKind::TypeDefinition,
        type_definition,
        CodeNavigationRequest {
            node_id: doubler,
            scope: graph_request.scope.clone(),
            meta: query_meta(),
        }
    );
    assert_graph_only_query!(
        CallableCodeOperationKind::References,
        references,
        CodeNavigationRequest {
            node_id: callee.clone(),
            scope: graph_request.scope.clone(),
            meta: query_meta(),
        }
    );
    assert_graph_only_query!(
        CallableCodeOperationKind::ModuleApi,
        module_api,
        ModuleApiRequest {
            path: "src/lib.rs".to_owned(),
            scope: graph_request.scope.clone(),
            meta: query_meta(),
        }
    );
    let graph = registry
        .callees(
            RetrievalPortContext {
                request: &graph_context,
                operation: &graph_operation,
            },
            &graph_request,
        )
        .await;
    assert!(
        matches!(graph, RetrievalPortOutcome::Completed(_)),
        "a generation-pinned graph query must use the retained verified graph: {graph:?}"
    );
    assert_eq!(
        scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sealed_decode_count(),
        decodes_before,
        "graph-only query admission must not decode the sealed lexical generation"
    );

    drop(held_decode);
    registry.shutdown().await;
}

/// Issue #3328: a released catalog and engine re-warm in the background.
/// A `code_callers` admitted before the re-warm finishes must wait for it
/// inside the request budget instead of refusing the cold store
/// `Unavailable`, as project graph reads already do.
#[tokio::test]
async fn a_callers_request_after_park_waits_for_the_graph_to_rewarm() {
    let sources = caller_star_sources();
    let files = sources
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&files);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    install_verified_graph_store(&latest);
    let generation = latest.generation.manifest().generation_id.clone();
    let repository = latest.generation.snapshot().repository.clone();
    let worktree = latest
        .generation
        .snapshot()
        .worktree
        .clone()
        .expect("worktree identity");
    let scope = CodeQueryScope::new(generation.clone(), None).expect("query scope");
    let hub = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("hub"))
        .expect("hub symbol");
    let operation = callable_code_operation(CallableCodeOperationKind::Callers).expect("operation");
    let context = application_context(&operation, repository, worktree);
    mount_query_authority(
        &registry,
        fixture.path(),
        &context,
        latest.generation.manifest().privacy_domain.clone(),
    )
    .await;
    wait_for_queryable_text_generation(&registry, fixture.path()).await;
    wait_for_settled_owner(&registry, fixture.path()).await;

    // The parked release drops the catalog and engine through these same
    // store calls; release them directly so the request meets a cold store.
    let graph_store = latest
        .text_generation_handle()
        .interactive_graph_store()
        .expect("interactive graph store");
    graph_store.release_interactive_catalog();
    graph_store
        .release_serving_engine()
        .expect("release the serving engine");
    assert!(
        graph_store
            .await_rewarm_for(
                Duration::ZERO,
                tracedecay_code_index::graph_projection::CodeGraphReadinessRequirement::Catalog
            )
            .is_err(),
        "the store must be released for this test to exercise the re-warm wait"
    );

    let outcome = registry
        .callers(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &CodeRelationRequest {
                node_id: hub.occurrence.as_str().to_owned(),
                maximum_depth: 1,
                resolve_trait_dispatch: false,
                scope,
                meta: callers_page_meta(CALLER_PAGE, None),
            },
        )
        .await;
    let page = match outcome {
        RetrievalPortOutcome::Completed(evidence) => evidence.payload.expect("callers page"),
        other => panic!("the first callable after park must wait out the re-warm: {other:?}"),
    };
    assert!(
        !page.items.is_empty(),
        "callers still answers the hub's callers"
    );

    registry.shutdown().await;
}

/// Wake the worker for one pass over unchanged source and return once it has
/// parked again, with the outcome of that pass.
async fn park_after_one_pass(
    registry: &CodeIndexSchedulerRegistryV1,
    root: &Path,
) -> CodeIndexCadenceOutcomeV1 {
    let mut receipts = registry.subscribe_cadence_receipts();
    let mark = receipts.borrow_and_update().receipts().len();
    assert!(registry.note_worker_wake_for_test(root).await);
    let outcome = tokio::time::timeout(SERVING_SEAT_FAILURE_CEILING, async {
        loop {
            if let Some(receipt) = receipts.borrow_and_update().receipts().nth(mark) {
                return receipt.outcome.clone();
            }
            receipts.changed().await.expect("cadence channel open");
        }
    })
    .await
    .expect("the woken pass records its receipt");
    wait_for_settled_owner(registry, root).await;
    wait_for_worker_phase(registry, root, CodeIndexWorkerPhaseV1::Parked).await;
    outcome
}

async fn code_graph_serving(
    registry: &CodeIndexSchedulerRegistryV1,
    root: &Path,
) -> Option<CodeGraphServingReadinessV1> {
    registry
        .dashboard_freshness(root)
        .await
        .expect("mounted worktree freshness")
        .code_graph_serving
}

/// Issue #3328 gives an activated graph's catalog and engine back when the
/// worker parks. A graph read then reseats them, and a later park after a
/// pass that changed nothing must keep that graph: taking it back on every
/// park made each next graph read re-decode the whole catalog and time out.
#[tokio::test]
async fn a_park_after_a_noop_pass_keeps_the_graph_a_read_reseated() {
    let sources = caller_star_sources();
    let files = sources
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&files);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let generation = latest.generation.manifest().generation_id.clone();
    let repository = latest.generation.snapshot().repository.clone();
    let worktree = latest
        .generation
        .snapshot()
        .worktree
        .clone()
        .expect("worktree identity");
    let hub = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("hub"))
        .expect("hub symbol")
        .occurrence
        .as_str()
        .to_owned();
    let operation = callable_code_operation(CallableCodeOperationKind::Callers).expect("operation");
    let context = application_context(&operation, repository, worktree);
    mount_query_authority(
        &registry,
        fixture.path(),
        &context,
        latest.generation.manifest().privacy_domain.clone(),
    )
    .await;
    wait_for_queryable_text_generation(&registry, fixture.path()).await;
    wait_for_settled_owner(&registry, fixture.path()).await;
    let activate = || {
        install_verified_graph_store(&latest);
        latest
            .text_generation_handle()
            .interactive_graph_store()
            .expect("interactive graph store")
            .warm_serving_engine()
            .expect("activation pins the serving engine");
    };
    let callers = || async {
        let outcome = registry
            .callers(
                RetrievalPortContext {
                    request: &context,
                    operation: &operation,
                },
                &CodeRelationRequest {
                    node_id: hub.clone(),
                    maximum_depth: 1,
                    resolve_trait_dispatch: false,
                    scope: CodeQueryScope::new(generation.clone(), None).expect("query scope"),
                    meta: callers_page_meta(CALLER_PAGE, None),
                },
            )
            .await;
        match outcome {
            RetrievalPortOutcome::Completed(evidence) => {
                assert!(
                    !evidence.payload.expect("callers page").items.is_empty(),
                    "callers answers the hub's callers"
                );
            }
            other => panic!("callers must serve the graph: {other:?}"),
        }
    };

    activate();
    assert_eq!(
        code_graph_serving(&registry, fixture.path()).await,
        Some(CodeGraphServingReadinessV1::Ready)
    );
    park_after_one_pass(&registry, fixture.path()).await;
    assert!(
        matches!(
            code_graph_serving(&registry, fixture.path()).await,
            Some(CodeGraphServingReadinessV1::Warming { .. })
        ),
        "the first park after an activation gives its catalog and engine back"
    );

    callers().await;
    latest
        .text_generation_handle()
        .interactive_graph_store()
        .expect("interactive graph store")
        .await_rewarm_for(
            SERVING_SEAT_FAILURE_CEILING,
            tracedecay_code_index::graph_projection::CodeGraphReadinessRequirement::Catalog,
        )
        .expect("the read reseats the released graph");
    assert_eq!(
        code_graph_serving(&registry, fixture.path()).await,
        Some(CodeGraphServingReadinessV1::Ready)
    );

    for _ in 0..2 {
        assert!(
            matches!(
                park_after_one_pass(&registry, fixture.path()).await,
                CodeIndexCadenceOutcomeV1::Noop { .. }
            ),
            "unchanged source reconciles to a noop"
        );
        assert_eq!(
            code_graph_serving(&registry, fixture.path()).await,
            Some(CodeGraphServingReadinessV1::Ready),
            "a park after a noop pass keeps the graph a read reseated"
        );
        callers().await;
    }

    activate();
    park_after_one_pass(&registry, fixture.path()).await;
    assert!(
        matches!(
            code_graph_serving(&registry, fixture.path()).await,
            Some(CodeGraphServingReadinessV1::Warming { .. })
        ),
        "a newly activated graph still goes back on the next park"
    );

    registry.shutdown().await;
}

/// A relation page reports the true relation count, not the fusion lane's
/// 32-candidate budget, and its cursor walks the whole set while each page
/// hydrates only its own slice.
#[tokio::test]
async fn callers_page_reports_the_true_relation_count_and_hydrates_only_the_requested_slice() {
    let sources = caller_star_sources();
    let files = sources
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&files);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    install_verified_graph_store(&latest);
    let generation = latest.generation.manifest().generation_id.clone();
    let repository = latest.generation.snapshot().repository.clone();
    let worktree = latest
        .generation
        .snapshot()
        .worktree
        .clone()
        .expect("worktree identity");
    let scope = CodeQueryScope::new(generation.clone(), None).expect("query scope");
    let hub = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("hub"))
        .expect("hub symbol");
    let operation = callable_code_operation(CallableCodeOperationKind::Callers).expect("operation");
    let context = application_context(&operation, repository, worktree);
    mount_query_authority(
        &registry,
        fixture.path(),
        &context,
        latest.generation.manifest().privacy_domain.clone(),
    )
    .await;
    let request = CodeRelationRequest {
        node_id: hub.occurrence.as_str().to_owned(),
        maximum_depth: 1,
        resolve_trait_dispatch: false,
        scope: scope.clone(),
        meta: callers_page_meta(CALLER_PAGE, None),
    };
    let first = registry
        .callers(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &request,
        )
        .await;
    let (first_page, first_cost) = match first {
        RetrievalPortOutcome::Completed(evidence) => {
            assert_eq!(
                evidence.coverage.completeness,
                CoverageCompleteness::Complete
            );
            assert_eq!(evidence.coverage.eligible, Some(CALLER_STAR as u64));
            assert!(evidence.omissions.is_empty(), "{:?}", evidence.omissions);
            (evidence.payload.expect("first callers page"), evidence.cost)
        }
        other => panic!("expected a complete callers page, got {other:?}"),
    };
    assert_eq!(first_page.items.len(), CALLER_PAGE as usize);
    assert_eq!(first_page.total, Some(CALLER_STAR as u64));
    assert_eq!(
        first_cost.map(|cost| cost.total_point_reads()),
        Some(1 + u64::from(CALLER_PAGE)),
        "page 1 reads the seed and its returned slice only"
    );

    let cursor = first_page.next_cursor.clone().expect("page 2 cursor");
    let second_request = CodeRelationRequest {
        node_id: hub.occurrence.as_str().to_owned(),
        maximum_depth: 1,
        resolve_trait_dispatch: false,
        scope: scope.clone(),
        meta: callers_page_meta(CALLER_PAGE, Some(cursor)),
    };
    let second = registry
        .callers(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &second_request,
        )
        .await;
    let (second_page, second_cost) = match second {
        RetrievalPortOutcome::Completed(evidence) => (
            evidence.payload.expect("second callers page"),
            evidence.cost,
        ),
        other => panic!("expected a complete callers continuation, got {other:?}"),
    };
    assert_eq!(second_page.total, Some(CALLER_STAR as u64));
    assert_eq!(second_page.items.len(), CALLER_PAGE as usize);
    assert!(
        second_page
            .items
            .iter()
            .all(|item| !first_page.items.contains(item)),
        "page 2 must return a disjoint slice"
    );
    assert_eq!(
        second_cost.map(|cost| cost.total_point_reads()),
        Some(1 + u64::from(CALLER_PAGE)),
        "page 2 reads the seed and its returned slice only"
    );

    const WALK_PAGE: u32 = 200;
    let mut collected = Vec::new();
    let mut cursor = None;
    loop {
        let page_request = CodeRelationRequest {
            node_id: hub.occurrence.as_str().to_owned(),
            maximum_depth: 1,
            resolve_trait_dispatch: false,
            scope: scope.clone(),
            meta: callers_page_meta(WALK_PAGE, cursor.take()),
        };
        let page = match registry
            .callers(
                RetrievalPortContext {
                    request: &context,
                    operation: &operation,
                },
                &page_request,
            )
            .await
        {
            RetrievalPortOutcome::Completed(evidence) => evidence.payload.expect("callers page"),
            other => panic!("expected a complete callers page, got {other:?}"),
        };
        assert_eq!(page.total, Some(CALLER_STAR as u64));
        assert_eq!(page.items.len(), WALK_PAGE as usize);
        collected.extend(page.items);
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(
        collected.len(),
        CALLER_STAR,
        "the cursor walks every relation, not a lane budget's prefix"
    );
    let identities = collected
        .iter()
        .map(|record| record.symbol.node_id.as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        identities.len(),
        collected.len(),
        "each relation is served once"
    );
    registry.shutdown().await;
}

/// The depth-1 `kind` neighbors, by simple name, of each named symbol in one
/// indexed fixture.
async fn direct_relation_names(
    files: &[(&str, &str)],
    kind: CallableCodeOperationKind,
    symbols: &[&str],
) -> Vec<BTreeSet<String>> {
    let fixture = GitFixture::new(files);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    install_verified_graph_store(&latest);
    let generation = latest.generation.manifest().generation_id.clone();
    let repository = latest.generation.snapshot().repository.clone();
    let worktree = latest
        .generation
        .snapshot()
        .worktree
        .clone()
        .expect("worktree identity");
    let scope = CodeQueryScope::new(generation, None).expect("query scope");
    let operation = callable_code_operation(kind).expect("operation");
    let context = application_context(&operation, repository, worktree);
    mount_query_authority(
        &registry,
        fixture.path(),
        &context,
        latest.generation.manifest().privacy_domain.clone(),
    )
    .await;
    let port = RetrievalPortContext {
        request: &context,
        operation: &operation,
    };
    let mut neighbors = Vec::new();
    for name in symbols {
        let symbol = latest
            .generation
            .symbols()
            .symbols
            .iter()
            .find(|record| record.simple_name == *name)
            .unwrap_or_else(|| panic!("missing symbol {name}"));
        let request = CodeRelationRequest {
            node_id: symbol.occurrence.as_str().to_owned(),
            maximum_depth: 1,
            resolve_trait_dispatch: false,
            scope: scope.clone(),
            meta: callers_page_meta(CALLER_PAGE, None),
        };
        let outcome = match kind {
            CallableCodeOperationKind::Callers => registry.callers(port, &request).await,
            CallableCodeOperationKind::Callees => registry.callees(port, &request).await,
            other => panic!("{other:?} is not a call relation"),
        };
        let RetrievalPortOutcome::Completed(evidence) = outcome else {
            panic!("expected a complete relation page for {name}, got {outcome:?}");
        };
        neighbors.push(
            evidence
                .payload
                .expect("relation page")
                .items
                .into_iter()
                .map(|record| record.symbol.name)
                .collect(),
        );
    }
    registry.shutdown().await;
    neighbors
}

const RUST_RECURSION: &[(&str, &str)] = &[(
    "src/lib.rs",
    "pub fn fact(n: u64) -> u64 {\n    if n <= 1 { 1 } else { n * fact(n - 1) }\n}\n\npub fn run() -> u64 {\n    fact(5)\n}\n",
)];

/// A directly recursive function is its own caller and callee, as every
/// language server's call hierarchy reports it.
#[tokio::test]
async fn direct_recursion_is_reported_by_callers_and_callees() {
    assert_eq!(
        direct_relation_names(
            RUST_RECURSION,
            CallableCodeOperationKind::Callers,
            &["fact"]
        )
        .await,
        [BTreeSet::from(["fact".to_owned(), "run".to_owned()])]
    );
    assert_eq!(
        direct_relation_names(
            RUST_RECURSION,
            CallableCodeOperationKind::Callees,
            &["fact"]
        )
        .await,
        [BTreeSet::from(["fact".to_owned()])]
    );
}

/// `code_callees` shares the compact-key page with `code_callers`: 104 callees
/// answer as a ten-row first page with `total: 104`, a minted cursor, and
/// complete coverage, and the cursors walk all 104 exactly once. The fusion
/// lane's 32-candidate budget used to answer this as `total: 32` without a
/// continuation.
#[tokio::test]
async fn callees_page_reports_the_true_relation_count_and_walks_every_relation() {
    const RELATIONS: usize = 104;
    let sources = callee_fanout_sources(RELATIONS);
    let files = sources
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&files);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    install_verified_graph_store(&latest);
    let generation = latest.generation.manifest().generation_id.clone();
    let repository = latest.generation.snapshot().repository.clone();
    let worktree = latest
        .generation
        .snapshot()
        .worktree
        .clone()
        .expect("worktree identity");
    let scope = CodeQueryScope::new(generation.clone(), None).expect("query scope");
    let fanout = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("fanout"))
        .expect("fanout symbol");
    let operation = callable_code_operation(CallableCodeOperationKind::Callees).expect("operation");
    let context = application_context(&operation, repository, worktree);
    mount_query_authority(
        &registry,
        fixture.path(),
        &context,
        latest.generation.manifest().privacy_domain.clone(),
    )
    .await;
    let page_request = |cursor: Option<OpaqueCursor>| CodeRelationRequest {
        node_id: fanout.occurrence.as_str().to_owned(),
        maximum_depth: 1,
        resolve_trait_dispatch: false,
        scope: scope.clone(),
        meta: callers_page_meta(CALLER_PAGE, cursor),
    };
    let mut cursor = None;
    let mut walked = Vec::new();
    let mut pages = 0;
    loop {
        let outcome = registry
            .callees(
                RetrievalPortContext {
                    request: &context,
                    operation: &operation,
                },
                &page_request(cursor.take()),
            )
            .await;
        let RetrievalPortOutcome::Completed(evidence) = outcome else {
            panic!("expected a complete callees page, got {outcome:?}");
        };
        assert_eq!(
            evidence.coverage.completeness,
            CoverageCompleteness::Complete
        );
        assert_eq!(evidence.coverage.eligible, Some(RELATIONS as u64));
        assert!(evidence.omissions.is_empty(), "{:?}", evidence.omissions);
        let cost = evidence.cost;
        let page = evidence.payload.expect("callees page");
        assert_eq!(page.total, Some(RELATIONS as u64));
        pages += 1;
        if pages == 1 {
            assert_eq!(page.items.len(), CALLER_PAGE as usize);
            assert!(page.next_cursor.is_some(), "page 1 must mint a cursor");
        }
        assert_eq!(
            cost.map(|cost| cost.total_point_reads()),
            Some(1 + page.items.len() as u64),
            "each page reads the seed and its own rows"
        );
        walked.extend(page.items);
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(pages, RELATIONS.div_ceil(CALLER_PAGE as usize));
    assert_eq!(walked.len(), RELATIONS);
    let identities = walked
        .iter()
        .map(|record| record.symbol.node_id.as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(identities.len(), RELATIONS, "each callee is served once");
    assert!(
        walked
            .iter()
            .all(|record| record.edge_kind == "calls" && !record.dispatch_via_trait)
    );
    registry.shutdown().await;
}

/// A graph cursor pins its generation, so the mounted scope must hold that
/// generation's serving owner for exactly the cursor's authenticated
/// lifetime: present until the page's `expires_at`, absent once it lapses.
/// Without the hold nothing keeps the generation's graph replay retained
/// between two pages (issue #1244).
#[tokio::test]
async fn graph_cursor_holds_its_generation_until_the_cursor_expires() {
    let sources = caller_star_sources();
    let files = sources
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&files);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    install_verified_graph_store(&latest);
    let generation = latest.generation.manifest().generation_id.clone();
    let repository = latest.generation.snapshot().repository.clone();
    let worktree = latest
        .generation
        .snapshot()
        .worktree
        .clone()
        .expect("worktree identity");
    let hub = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("hub"))
        .expect("hub symbol");
    let operation = callable_code_operation(CallableCodeOperationKind::Callers).expect("operation");
    let context = application_context(&operation, repository, worktree);
    mount_query_authority(
        &registry,
        fixture.path(),
        &context,
        latest.generation.manifest().privacy_domain.clone(),
    )
    .await;
    let retention = registry
        .graph_cursor_retention_for_scope(context.scope())
        .await
        .expect("mounted scope retention");
    assert_eq!(
        retention.held_until(&generation),
        None,
        "nothing pins the generation before a cursor exists"
    );

    let request = CodeRelationRequest {
        node_id: hub.occurrence.as_str().to_owned(),
        maximum_depth: 1,
        resolve_trait_dispatch: false,
        scope: CodeQueryScope::new(generation.clone(), None).expect("query scope"),
        meta: callers_page_meta(CALLER_PAGE, None),
    };
    let first = registry
        .callers(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &request,
        )
        .await;
    let (page, expires_at) = match first {
        RetrievalPortOutcome::Completed(evidence) => {
            let expires_at = evidence.page.expires_at.expect("minted cursor expiry");
            (evidence.payload.expect("first callers page"), expires_at)
        }
        other => panic!("expected a complete callers page, got {other:?}"),
    };
    assert!(page.next_cursor.is_some(), "page 1 must mint a cursor");
    assert_eq!(
        retention.held_until(&generation),
        Some(expires_at),
        "the minted cursor must hold its generation for the cursor lifetime"
    );
    assert!(
        retention
            .held(&generation, UtcMicros(expires_at.0 - 1))
            .is_some_and(|held| held.metadata().manifest().generation_id == generation),
        "an unexpired cursor resolves the held generation owner"
    );
    assert!(
        retention.held(&generation, expires_at).is_none(),
        "the hold lapses with the cursor"
    );
    assert_eq!(retention.held_until(&generation), None);
    registry.shutdown().await;
}

// ---------------------------------------------------------------------------
// Worktree-aware incremental indexing: identity, gix classification, the
// hook-driven + lazy-reconcile freshness ladder.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn unpinned_query_resolves_exact_admitted_worktree_scope() {
    let left = GitFixture::new(&[("src/lib.rs", "pub fn left_only() {}\n")]);
    let right = GitFixture::new(&[("src/lib.rs", "pub fn right_only() {}\n")]);
    let (first, target, target_literal) = if canonical_existing_identity(left.path())
        .expect("left root")
        < canonical_existing_identity(right.path()).expect("right root")
    {
        (&left, &right, "right_only")
    } else {
        (&right, &left, "left_only")
    };
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(2);
    registry
        .mount_worktree(
            ProjectId::new("project.unpinned.first").expect("valid project"),
            first.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount first worktree");
    registry
        .mount_worktree(test_project_id(), target.path(), store.path().to_path_buf())
        .await
        .expect("mount target worktree");
    // Unpinned exact queries resolve through the text owner, so the target
    // must be text-current; neither worktree's graph seat is exercised here.
    wait_for_queryable_text_generation(&registry, first.path()).await;
    let target_latest = wait_for_queryable_text_generation(&registry, target.path()).await;
    let target_generation = target_latest.metadata().manifest().generation_id.clone();
    let repository = target_latest.metadata().snapshot().repository.clone();
    let worktree = target_latest
        .metadata()
        .snapshot()
        .worktree
        .clone()
        .expect("target worktree identity");
    let operation =
        callable_code_operation(CallableCodeOperationKind::ExactOccurrence).expect("operation");
    let context = application_context(&operation, repository, worktree);
    mount_query_authority(
        &registry,
        target.path(),
        &context,
        target_latest.metadata().manifest().privacy_domain.clone(),
    )
    .await;
    let scope = CodeQueryScope::new(super::super::queries::unpinned_latest_generation(), None)
        .expect("scope");
    let request = ExactOccurrenceRequest::new(target_literal, None, scope, query_meta())
        .expect("exact request");

    let outcome = registry
        .exact_occurrence(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &request,
        )
        .await;
    let served = match outcome {
        RetrievalPortOutcome::Partial(evidence) => {
            let page = evidence.payload.expect("exact page");
            assert!(!page.items.is_empty(), "target-only symbol is returned");
            page.generation
        }
        other => panic!("expected definition-only scoped query, got {other:?}"),
    };
    assert_eq!(served, target_generation);
    registry.shutdown().await;
}

/// A hook hint on unchanged source lapses a settled worktree's source proof
/// until the worker re-verifies it. An unpinned graph read in that window
/// waits for the renewal instead of answering unavailable with no generation.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unpinned_callees_wait_for_the_source_proof_a_hook_hint_lapsed() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn caller() { callee(); }\npub fn callee() {}\n",
    )]);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::with_background_reconcile_permits(1, 1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount worktree");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    install_verified_graph_store_on_text(&text, &latest);
    {
        let mounted = registry.mounted.lock().await;
        let worktree = mounted
            .get(&canonical_existing_identity(fixture.path()).expect("canonical root"))
            .expect("mounted worktree");
        *worktree
            .text_generation
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(text);
    }
    settled_owners_with_idle_admission(&registry, &[fixture.path()]).await;
    let generation = latest.generation.manifest().generation_id.clone();
    let caller = latest
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|record| record.qualified_name.ends_with("caller"))
        .expect("caller symbol")
        .occurrence
        .as_str()
        .to_owned();
    let operation = callable_code_operation(CallableCodeOperationKind::Callees).expect("operation");
    let context = application_context(
        &operation,
        latest.generation.snapshot().repository.clone(),
        latest
            .generation
            .snapshot()
            .worktree
            .clone()
            .expect("worktree identity"),
    );
    mount_query_authority(
        &registry,
        fixture.path(),
        &context,
        latest.generation.manifest().privacy_domain.clone(),
    )
    .await;
    let request = CodeRelationRequest {
        node_id: caller,
        maximum_depth: 1,
        resolve_trait_dispatch: false,
        scope: CodeQueryScope::new(super::super::queries::unpinned_latest_generation(), None)
            .expect("scope"),
        meta: query_meta(),
    };
    let served = async || match registry
        .callees(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &request,
        )
        .await
    {
        RetrievalPortOutcome::Completed(evidence) => evidence.payload.expect("page").generation,
        other => panic!("expected completed callees, got {other:?}"),
    };
    assert_eq!(served().await, generation);

    let admission = registry
        .background_reconcile_admission()
        .acquire_owned()
        .await
        .expect("hold the worker before the hint");
    assert!(matches!(
        registry
            .notify_hook_paths(fixture.path(), &["src/lib.rs".to_owned()])
            .await,
        super::super::CodeIndexDemandAdmissionV1::Queued
    ));
    let release = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        drop(admission);
    });
    assert_eq!(served().await, generation);
    release.await.expect("admission release joins");
    registry.shutdown().await;
}

#[tokio::test]
async fn unpinned_cursor_continues_on_its_immutable_generation() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "mod a { pub fn shared() {} }\nmod b { pub fn shared() {} }\nmod c { pub fn shared() {} }\n",
    )]);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount worktree");
    let initial = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let operation =
        callable_code_operation(CallableCodeOperationKind::ExactOccurrence).expect("operation");
    let context = application_context(
        &operation,
        initial.generation.snapshot().repository.clone(),
        initial
            .generation
            .snapshot()
            .worktree
            .clone()
            .expect("worktree identity"),
    );
    mount_query_authority(
        &registry,
        fixture.path(),
        &context,
        initial.generation.manifest().privacy_domain.clone(),
    )
    .await;
    let scope = CodeQueryScope::new(super::super::queries::unpinned_latest_generation(), None)
        .expect("scope");
    let first_request = ExactOccurrenceRequest::new(
        "shared",
        None,
        scope.clone(),
        RetrievalRequestMeta::current(
            PageRequest::first(1).expect("first page"),
            ResultProjection::Evidence,
            RetrievalOrder::Relevance,
        ),
    )
    .expect("first request");
    let first = registry
        .exact_occurrence(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &first_request,
        )
        .await;
    let first_page = match first {
        RetrievalPortOutcome::Partial(evidence) => evidence.payload.expect("first page"),
        other => panic!("expected first page, got {other:?}"),
    };
    let cursor = first_page.next_cursor.clone().expect("continuation cursor");
    let original_generation = first_page.generation.clone();

    // The envelope prefix names the cursor wire revision and is bumped whenever
    // that contract changes (it is `ccq3.` today). Take it from the cursor the
    // production path just minted rather than pinning a literal here: this test
    // is about expiry tampering, not about which revision is current.
    let (prefix, encoded) = cursor
        .as_str()
        .split_once('.')
        .expect("callable cursor revision prefix");
    let mut tampered: serde_json::Value =
        serde_json::from_slice(&decode_hex(encoded)).expect("cursor JSON");
    tampered["payload"]["expires_at"] = serde_json::json!(0);
    let tampered = OpaqueCursor::new(format!(
        "{prefix}.{}",
        encode_lowercase_hex(&serde_json::to_vec(&tampered).expect("tampered cursor JSON"))
    ))
    .expect("tampered cursor");
    let tampered_request = ExactOccurrenceRequest::new(
        "shared",
        None,
        scope.clone(),
        RetrievalRequestMeta::current(
            PageRequest::new(1, Some(tampered)).expect("tampered continuation page"),
            ResultProjection::Evidence,
            RetrievalOrder::Relevance,
        ),
    )
    .expect("tampered continuation request");
    let tampered_outcome = registry
        .exact_occurrence(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &tampered_request,
        )
        .await;
    let RetrievalPortOutcome::Refused(_, refusal) = tampered_outcome else {
        panic!("tampered cursor must be refused as an invalid request");
    };
    assert_eq!(
        refusal
            .diagnostic()
            .map(|diagnostic| diagnostic.code.as_str()),
        Some("cursor.invalid"),
        "MAC verification must precede expiry and other binding diagnostics"
    );

    fixture.edit(
        "src/lib.rs",
        "mod a { pub fn shared() {} }\nmod b { pub fn shared() {} }\nmod c { pub fn shared() {} }\npub fn unrelated() {}\n",
    );
    git(fixture.path(), &["commit", "-qam", "refresh"]);
    // Serve-old-first: the freshness ladder answers from the retained
    // generation and only *requests* the rebuild, so the new generation
    // arrives from the background worker rather than from this call.
    let _requested = registry
        .latest_complete_fresh(fixture.path())
        .await
        .expect("retained generation stays servable while the rebuild runs");
    // The cursor's immutability is tested against a *text-current* successor:
    // an unpinned exact query now resolves the new generation while the
    // continuation must stay on the one the cursor was minted for. Graph
    // seating of that successor is irrelevant to exact serving.
    let refreshed =
        wait_for_queryable_text_generation_change(&registry, fixture.path(), &original_generation)
            .await
            .metadata()
            .manifest()
            .generation_id
            .clone();
    assert_ne!(refreshed, original_generation);

    let continuation_request = ExactOccurrenceRequest::new(
        "shared",
        None,
        scope,
        RetrievalRequestMeta::current(
            PageRequest::new(1, Some(cursor)).expect("continuation page"),
            ResultProjection::Evidence,
            RetrievalOrder::Relevance,
        ),
    )
    .expect("continuation request");
    let continuation = registry
        .exact_occurrence(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &continuation_request,
        )
        .await;
    let continuation_page = match continuation {
        RetrievalPortOutcome::Partial(evidence) => evidence.payload.expect("continuation page"),
        other => panic!("expected continuation page, got {other:?}"),
    };
    assert_eq!(continuation_page.generation, original_generation);
    assert_eq!(continuation_page.items.len(), 1);
    registry.shutdown().await;
}

#[tokio::test]
async fn pinned_generation_from_another_worktree_is_unavailable() {
    let owner = GitFixture::new(&[("src/lib.rs", "pub fn owner_only() {}\n")]);
    let requester = GitFixture::new(&[("src/lib.rs", "pub fn requester_only() {}\n")]);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(2);
    registry
        .mount_worktree(
            ProjectId::new("project.pinned.owner").expect("valid project"),
            owner.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount owner worktree");
    registry
        .mount_worktree(
            test_project_id(),
            requester.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount requester worktree");
    let owner_generation = wait_for_live_complete_generation(&registry, owner.path())
        .await
        .generation
        .manifest()
        .generation_id
        .clone();
    let requester_latest = wait_for_live_complete_generation(&registry, requester.path()).await;
    let operation =
        callable_code_operation(CallableCodeOperationKind::ExactOccurrence).expect("operation");
    let context = application_context(
        &operation,
        requester_latest.generation.snapshot().repository.clone(),
        requester_latest
            .generation
            .snapshot()
            .worktree
            .clone()
            .expect("requester worktree identity"),
    );
    let scope = CodeQueryScope::new(owner_generation, None).expect("scope");
    let request =
        ExactOccurrenceRequest::new("owner_only", None, scope, query_meta()).expect("request");

    assert!(matches!(
        registry
            .exact_occurrence(
                RetrievalPortContext {
                    request: &context,
                    operation: &operation,
                },
                &request,
            )
            .await,
        RetrievalPortOutcome::Unavailable(_)
    ));
    registry.shutdown().await;
}

#[tokio::test]
async fn symbol_search_is_generation_bound_and_uses_mounted_authority() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() {}\n")]);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount worktree");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let generation = latest.generation.manifest().generation_id.clone();
    let operation =
        callable_code_operation(CallableCodeOperationKind::SymbolSearch).expect("operation");
    let context = application_context(
        &operation,
        latest.generation.snapshot().repository.clone(),
        latest
            .generation
            .snapshot()
            .worktree
            .clone()
            .expect("worktree identity"),
    );
    mount_query_authority(
        &registry,
        fixture.path(),
        &context,
        latest.generation.manifest().privacy_domain.clone(),
    )
    .await;
    let query = EphemeralSanitizedQueryViewV1::sanitize(
        "alpha",
        SanitizerRevision::new("sanitizer.query.fixture").expect("sanitizer"),
        QueryNormalizationRevision::new("normalization.query.fixture").expect("normalization"),
    )
    .expect("query");
    let request = CodeSymbolSearchRequest {
        query,
        scope: CodeQueryScope::new(generation.clone(), None).expect("scope"),
        meta: query_meta(),
    };

    let outcome = registry
        .symbol_search(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &request,
        )
        .await;
    let RetrievalPortOutcome::Completed(evidence) = outcome else {
        panic!("mounted symbol-search authority must complete, got {outcome:?}");
    };
    let page = evidence.payload.expect("symbol-search page");
    assert_eq!(page.generation, generation);
    assert!(
        page.items.iter().any(|symbol| symbol.name == "alpha"),
        "implemented symbol search must return the indexed symbol"
    );
    registry.shutdown().await;
}

/// A query that pins no explicit generation (the reserved unpinned sentinel)
/// resolves its serving generation through the three-tier freshness ladder. An
/// out-of-band git commit after indexing is caught by the tier-1 `.git`
/// metadata check at query admission, so the unpinned query serves the freshly
/// reconciled latest generation rather than the stale one indexed at mount.
#[tokio::test]
async fn unpinned_query_serves_freshness_resolved_latest_generation() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    // Exact/lexical unpinned resolution reads the text owner. Waiting on the
    // post-graph publication bus (or `latest_complete_fresh`, which abstains
    // while only text is seated) races optional graph seating.
    let initial_text = wait_for_queryable_text_generation(&registry, fixture.path()).await;
    let initial = initial_text.metadata().manifest().generation_id.clone();
    let snapshot = initial_text.metadata().snapshot();
    let repository = snapshot.repository.clone();
    let worktree = snapshot.worktree.clone().expect("worktree identity");
    let resolved = ResolvedScope::new(
        test_project_id(),
        repository.clone(),
        worktree.clone(),
        snapshot.reference.clone(),
    )
    .expect("resolved scope");

    // Another process commits a change. Nothing notifies the scheduler, and no
    // filesystem watcher exists, so the seated text owner still reports `initial`
    // until a freshness check runs at query admission.
    fixture.edit("src/lib.rs", "pub fn alpha() -> u32 { 2 }\n");
    git(fixture.path(), &["commit", "-qam", "external"]);
    assert_eq!(
        registry
            .latest_text_serving_for_root(fixture.path())
            .await
            .map(|text| text.metadata().manifest().generation_id.clone()),
        Some(initial.clone()),
        "an out-of-band commit is not reflected until the freshness ladder runs"
    );

    // The unpinned query's ladder checks inline and hands the rebuild to the
    // background worker. Join the text-owner receipt that exact resolution
    // actually serves, not the later graph-bearing serving swap.
    let _ = registry.latest_text_fresh_for_scope(&resolved).await;
    let next = wait_for_queryable_text_generation_change(&registry, fixture.path(), &initial).await;
    let expected = next.metadata().manifest().generation_id.clone();

    let operation =
        callable_code_operation(CallableCodeOperationKind::ExactOccurrence).expect("operation");
    let context = application_context(&operation, repository, worktree);
    mount_query_authority(
        &registry,
        fixture.path(),
        &context,
        next.metadata().manifest().privacy_domain.clone(),
    )
    .await;
    let scope = CodeQueryScope::new(super::super::queries::unpinned_latest_generation(), None)
        .expect("scope");
    let request =
        ExactOccurrenceRequest::new("alpha", None, scope, query_meta()).expect("exact request");
    let outcome = registry
        .exact_occurrence(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &request,
        )
        .await;

    let served = match outcome {
        RetrievalPortOutcome::Partial(evidence) => evidence.payload.expect("exact page").generation,
        other => panic!("expected a definition-only unpinned query, got {other:?}"),
    };
    assert_ne!(
        served, initial,
        "the unpinned query serves the freshness-resolved latest generation, not the stale one"
    );
    assert_eq!(
        served, expected,
        "query admission reconciled the out-of-band commit into the served text generation"
    );

    registry.shutdown().await;
}

/// An explicit caller-pinned generation is served generation-bound and
/// read-only: the freshness ladder is bypassed, so an out-of-band commit after
/// indexing never mutates the served generation and never triggers a reconcile.
#[tokio::test]
async fn pinned_query_bypasses_freshness_resolution() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount daemon-owned scheduler");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let initial = latest.generation.manifest().generation_id.clone();
    assert_eq!(latest.generation.manifest().generation_id, initial);
    let repository = latest.generation.snapshot().repository.clone();
    let worktree = latest
        .generation
        .snapshot()
        .worktree
        .clone()
        .expect("worktree identity");

    // The same out-of-band commit as the unpinned case: it would be caught by
    // the tier-1 metadata check *if* the freshness ladder ran.
    fixture.edit("src/lib.rs", "pub fn alpha() -> u32 { 2 }\n");
    git(fixture.path(), &["commit", "-qam", "external"]);

    // The caller pins the exact generation indexed at mount.
    let operation =
        callable_code_operation(CallableCodeOperationKind::ExactOccurrence).expect("operation");
    let context = application_context(&operation, repository, worktree);
    mount_query_authority(
        &registry,
        fixture.path(),
        &context,
        latest.generation.manifest().privacy_domain.clone(),
    )
    .await;
    let scope = CodeQueryScope::new(initial.clone(), None).expect("scope");
    let request =
        ExactOccurrenceRequest::new("alpha", None, scope, query_meta()).expect("exact request");
    let outcome = registry
        .exact_occurrence(
            RetrievalPortContext {
                request: &context,
                operation: &operation,
            },
            &request,
        )
        .await;

    let served = match outcome {
        RetrievalPortOutcome::Partial(evidence) => evidence.payload.expect("exact page").generation,
        other => panic!("expected a definition-only pinned query, got {other:?}"),
    };
    assert_eq!(
        served, initial,
        "a pinned query serves exactly the requested generation, bypassing freshness"
    );
    assert_eq!(
        registry.latest_generation_id(fixture.path()).await,
        Some(initial),
        "the pinned read never triggers a reconcile of the out-of-band commit"
    );

    registry.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn generation_read_callers_install_exact_affected_test_attribution() {
    let fixture = GitFixture::new(&[(
        "tests/production.rs",
        "fn helper() {}\n#[test]\nfn verifies_helper() { helper(); }\n",
    )]);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .expect("mount fixture");
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;
    let generation_id = latest.generation().manifest().generation_id.clone();
    let mut readiness = registry
        .subscribe_serving_generation_changes(fixture.path())
        .await
        .expect("mounted readiness channel");
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            registry
                .latest_complete_fresh(fixture.path())
                .await
                .expect("seated graph stays available");
            let read = registry.read_test_attribution(&generation_id);
            if read.evidence.is_some() {
                break;
            }
            assert_eq!(read.provider_state, ProviderEvaluationStateV1::Indexing);
            readiness
                .changed()
                .await
                .expect("same-generation readiness notification");
        }
    })
    .await
    .expect("mounted worker prepares attribution");
    assert_eq!(
        registry.latest_generation_id(fixture.path()).await,
        Some(generation_id.clone())
    );
    let snapshot = latest.generation().snapshot();
    let scope = ResolvedScope::new(
        test_project_id(),
        snapshot.repository.clone(),
        snapshot.worktree.clone().expect("worktree id"),
        snapshot.reference.clone(),
    )
    .expect("resolved scope");
    let occurrence = |name: &str| {
        latest
            .generation()
            .symbols()
            .symbols
            .iter()
            .find(|symbol| symbol.simple_name == name)
            .unwrap_or_else(|| panic!("fixture symbol {name}"))
            .occurrence
            .clone()
    };
    let helper = occurrence("helper");
    let test = occurrence("verifies_helper");

    let assert_attribution = || {
        let read = registry.read_test_attribution(&generation_id);
        assert_eq!(
            read.provider_state,
            ProviderEvaluationStateV1::Partial,
            "the real graph reports its honest partial attribution coverage"
        );
        let join = read
            .evidence
            .as_ref()
            .expect("generation attribution evidence");
        let record = join
            .records
            .iter()
            .find(|record| record.attribution.test_occurrence == test)
            .expect("exact test attribution");
        assert!(record.attribution.covered_occurrences.contains(&helper));
        assert_eq!(
            record
                .test_occurrence
                .as_ref()
                .map(|occurrence| &occurrence.occurrence_id),
            Some(&test)
        );
    };

    registry.remove_test_attribution_authority(fixture.path());
    assert_eq!(
        registry
            .read_test_attribution(&generation_id)
            .provider_state,
        ProviderEvaluationStateV1::Unavailable,
        "an uninstalled generation stays typed unavailable"
    );
    let fresh = registry
        .latest_complete_fresh(fixture.path())
        .await
        .expect("fresh caller resolves generation");
    assert_eq!(fresh.generation().manifest().generation_id, generation_id);
    assert_attribution();

    registry.remove_test_attribution_authority(fixture.path());
    let ready = registry
        .latest_complete_ready_for_scope(&scope)
        .await
        .expect("ready caller resolves generation");
    assert_eq!(ready.generation().manifest().generation_id, generation_id);
    assert_attribution();

    registry.remove_test_attribution_authority(fixture.path());
    let decoded = registry
        .latest_complete_ready_decoded_for_root_scope(fixture.path(), &scope)
        .await
        .expect("ready-decoded caller resolves generation");
    assert_eq!(decoded.generation().manifest().generation_id, generation_id);
    assert_attribution();

    registry.shutdown().await;
}

/// A graph-off cold mount must keep the authenticated lightweight text owner
/// authoritative when an overflow reconcile arrives between bounded text
/// slices. Rebinding the same sealed generation through the full-generation
/// cache clears the live progress slot, invalidates the surviving owner's
/// epoch, and decodes gigabytes that graph-off serving never needs.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn graph_off_overflow_preserves_text_owner_progress_without_full_decode() {
    let sources = (0..512)
        .map(|index| {
            (
                format!("src/file_{index:04}.rs"),
                format!("pub fn alpha_{index:04}() -> usize {{ {index} }}\n"),
            )
        })
        .collect::<Vec<_>>();
    let source_refs = sources
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&source_refs);
    let store = TempDir::new().expect("store root");
    let scoped_store = super::super::scoped_code_index_store_root(
        store.path(),
        &canonical_existing_identity(fixture.path()).expect("canonical fixture"),
    );
    let (scope, privacy_domain) = {
        let mut scheduler = scheduler(
            &fixture,
            scoped_store.clone(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("seed retained generation"));
        let latest = scheduler.latest_complete().expect("seeded generation");
        let snapshot = latest.generation.snapshot();
        (
            ResolvedScope::new(
                test_project_id(),
                snapshot.repository.clone(),
                snapshot.worktree.clone().expect("worktree id"),
                snapshot.reference.clone(),
            )
            .expect("resolved scope"),
            latest.generation.manifest().privacy_domain.clone(),
        )
    };
    let freshness_witness = scoped_store.join("freshness_witness.v1");
    assert!(
        freshness_witness.is_file(),
        "seeding the preserved profile persists its restore witness"
    );
    std::fs::remove_file(freshness_witness)
        .expect("remove restore witness to reproduce a cold preserved-profile mount");

    let registry = CodeIndexSchedulerRegistryV1::with_background_reconcile_permits(1, 1);
    let status_poll_admission = registry
        .background_reconcile_admission()
        .acquire_owned()
        .await
        .expect("hold text projection while establishing its first committed slice");
    registry
        .mount_worktree_with_graph_policy(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
            super::super::CodeGraphActivationPolicyV1::RefusedByConfiguration,
        )
        .await
        .expect("mount graph-off scheduler");
    registry
        .mount_query_authority(fixture.path(), &scope, query_authority(privacy_domain))
        .await
        .expect("mount query authority");
    let (scheduler, text_generation) = {
        let mounted = registry.mounted.lock().await;
        let worktree = mounted
            .get(&canonical_existing_identity(fixture.path()).expect("canonical root"))
            .expect("mounted worktree");
        (
            Arc::clone(&worktree.scheduler),
            Arc::clone(&worktree.text_generation),
        )
    };
    // Establish the real retained owner and advance one bounded page while
    // background admission is held. Polling a running worker can miss every
    // intermediate slice when a fast build finishes between observations.
    let text = scheduler
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .servable_retained_text_generation()
        .expect("restore retained text owner")
        .expect("retained text owner is servable");
    assert!(
        !text.advance_text_serving(1).expect("commit one text page"),
        "the fixture must retain work after its first bounded page"
    );
    *text_generation
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(text);
    let (owner_epoch_before_overflow, progress_before_overflow) = {
        let scheduler = scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let progress = scheduler.build_progress_slot();
        let progress = progress
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let snapshot = progress.snapshot().expect("committed text progress");
        assert!(snapshot.committed_pages > 0);
        assert_ne!(
            snapshot.phase,
            tracedecay_contracts::code_index_freshness::CodeIndexBuildPhaseV1::Ready
        );
        (progress.owner_epoch, snapshot)
    };
    let (last_reconciled_before_status_polls, original_staleness_threshold) = {
        let mut scheduler = scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let original_staleness_threshold = scheduler.policy.staleness_threshold;
        scheduler.policy.staleness_threshold = Duration::ZERO;
        (
            scheduler.last_reconciled_at_micros(),
            original_staleness_threshold,
        )
    };
    for _ in 0..8 {
        assert!(
            !registry.has_current_ready_decoded_for_root_scope(fixture.path(), &scope),
            "graph-off status census has no fully decoded generation"
        );
    }
    {
        let scheduler = scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert_eq!(
            scheduler.pending_hint_count(),
            Some(0),
            "stat-equal status polling must not fabricate an overflow reconcile"
        );
        assert_eq!(
            scheduler.last_reconciled_at_micros(),
            last_reconciled_before_status_polls,
            "stat-equal status polling must not run a capture pass"
        );
        assert_eq!(
            scheduler.sealed_decode_count(),
            0,
            "graph-off status polling must not decode the full generation"
        );
        let progress = scheduler.build_progress_slot();
        let progress = progress
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert_eq!(progress.owner_epoch, owner_epoch_before_overflow);
        let progress = progress
            .snapshot()
            .expect("status polling preserves live text progress");
        assert_eq!(
            progress.daemon_incarnation,
            progress_before_overflow.daemon_incarnation
        );
        assert_eq!(
            progress.producer_incarnation,
            progress_before_overflow.producer_incarnation
        );
        assert!(progress.progress_epoch >= progress_before_overflow.progress_epoch);
        assert!(progress.committed_pages >= progress_before_overflow.committed_pages);
    }
    scheduler
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .policy
        .staleness_threshold = original_staleness_threshold;
    drop(status_poll_admission);
    let last_reconciled_before_overflow = scheduler
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .last_reconciled_at_micros();
    assert!(
        matches!(
            registry.notify_hook_overflow(fixture.path()).await,
            super::super::CodeIndexDemandAdmissionV1::Queued
        ),
        "mounted graph-off worktree accepts the overflow reconcile"
    );

    let mut signals = OwnerSignals::subscribe(&registry, fixture.path()).await;
    let query_deadline = std::time::Instant::now() + SERVING_SEAT_FAILURE_CEILING;
    let executed = loop {
        match registry
            .execute_query_search(&scope, core_search_request("alpha_0000"))
            .await
        {
            Ok(executed) => break executed,
            Err(error) => {
                assert!(
                    std::time::Instant::now() <= query_deadline,
                    "graph-off text projection never became queryable: {error}"
                );
                signals.changed_before(query_deadline).await;
            }
        }
    };
    assert!(
        executed.served_stale,
        "an explicit overflow keeps the currently served text generation stale until reconcile settles"
    );
    let mut signals = OwnerSignals::subscribe(&registry, fixture.path()).await;
    let overflow_deadline = std::time::Instant::now() + SERVING_SEAT_FAILURE_CEILING;
    let dashboard = loop {
        let overflow_settled = {
            let scheduler = scheduler
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            scheduler.pending_hint_count() == Some(0)
                && scheduler.last_reconciled_at_micros() != last_reconciled_before_overflow
        };
        if overflow_settled
            && !registry
                .reconcile_in_progress_for_test(fixture.path())
                .await
            && let Some(freshness) = registry.dashboard_freshness(fixture.path()).await
            && freshness.staleness_state
                == Some(
                    tracedecay_contracts::code_index_freshness::CodeIndexStalenessStateV1::Fresh,
                )
        {
            // A completed owner pass can have another queued wake. Capture the
            // settled public snapshot instead of racing a later status read.
            break freshness;
        }
        assert!(
            std::time::Instant::now() <= overflow_deadline,
            "graph-off overflow did not settle through a real no-op reconcile"
        );
        signals.changed_before(overflow_deadline).await;
    };
    let (owner_epoch_after_overflow, progress_after_overflow, decode_count) = {
        let scheduler = scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let decode_count = scheduler.sealed_decode_count();
        let progress = scheduler.build_progress_slot();
        let progress = progress
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        (
            progress.owner_epoch,
            progress
                .snapshot()
                .expect("ready text progress remains visible"),
            decode_count,
        )
    };
    assert_eq!(owner_epoch_after_overflow, owner_epoch_before_overflow);
    assert_eq!(
        progress_after_overflow.generation_id,
        progress_before_overflow.generation_id
    );
    assert_eq!(
        progress_after_overflow.daemon_incarnation,
        progress_before_overflow.daemon_incarnation
    );
    assert_eq!(
        progress_after_overflow.producer_incarnation,
        progress_before_overflow.producer_incarnation
    );
    assert!(progress_after_overflow.progress_epoch > progress_before_overflow.progress_epoch);
    assert!(progress_after_overflow.committed_pages >= progress_before_overflow.committed_pages);
    assert_eq!(
        progress_after_overflow.phase,
        tracedecay_contracts::code_index_freshness::CodeIndexBuildPhaseV1::Ready
    );
    assert_eq!(
        decode_count, 0,
        "graph-off text serving must not decode the full generation"
    );
    let artifact_names = std::fs::read_dir(code_text_artifacts_root(&scoped_store))
        .expect("read text artifact root")
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    let pointer: serde_json::Value = serde_json::from_slice(
        &std::fs::read(scoped_store.join("active-code-generation-v1.json"))
            .expect("read active publication pointer"),
    )
    .expect("decode active publication pointer");
    let active_artifact = pointer["generation_index"]
        .as_array()
        .expect("generation index")
        .iter()
        .find(|entry| entry["generation_id"] == pointer["generation_id"])
        .and_then(|entry| entry.get("text_artifact"))
        .filter(|value| !value.is_null())
        .and_then(|artifact| artifact["artifact_file"].as_str())
        .expect("active generation owns one durable text artifact");
    assert!(
        artifact_names.iter().any(|name| name == active_artifact),
        "the attached text artifact must exist on disk"
    );
    assert_eq!(
        artifact_names
            .iter()
            .filter(|name| name.starts_with(".text-artifact-") && name.ends_with(".staging"))
            .count(),
        0,
        "ready text serving leaves no abandoned staging owner"
    );
    assert_eq!(
        executed
            .authorized
            .fallback
            .public_fallback_lane_coverage
            .get(&RetrieverKind::ExactLiteral),
        Some(&PublicRetrieverStatus::Complete)
    );
    assert_eq!(
        executed
            .authorized
            .fallback
            .public_fallback_lane_coverage
            .get(&RetrieverKind::Lexical),
        Some(&PublicRetrieverStatus::Complete)
    );
    assert_eq!(
        executed
            .authorized
            .fallback
            .public_fallback_lane_coverage
            .get(&RetrieverKind::Graph),
        Some(&PublicRetrieverStatus::Unavailable)
    );

    assert_eq!(
        dashboard.staleness_state,
        Some(tracedecay_contracts::code_index_freshness::CodeIndexStalenessStateV1::Fresh)
    );
    assert_eq!(
        dashboard.coverage,
        tracedecay_contracts::code_index_freshness::CodeIndexFreshnessCoverageV1::Complete
    );
    assert_eq!(
        dashboard
            .progress
            .as_ref()
            .expect("ready progress stays observable")
            .phase,
        tracedecay_contracts::code_index_freshness::CodeIndexBuildPhaseV1::Ready
    );
    let current = registry
        .execute_query_search(&scope, core_search_request("alpha_0000"))
        .await
        .expect("settled graph-off text query");
    assert!(
        !current.served_stale,
        "a reconciled graph-off text owner must report current exact and lexical coverage"
    );
    assert_eq!(
        scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sealed_decode_count(),
        0,
        "a graph-off text query must not decode the sealed generation"
    );
    let text = registry
        .latest_text_serving_for_scope(&scope)
        .await
        .expect("ready graph-off text owner");
    let candidate = current
        .authorized
        .fallback
        .ordered_candidates
        .first()
        .expect("artifact-backed ranked candidate");
    let (display, _) = crate::code_index_executor::code_index_text_search_display_binding(
        &text,
        current.sanitized.request(),
        candidate,
    )
    .expect("artifact-backed result display");
    assert_eq!(display.name, "alpha_0000");
    assert_eq!(display.kind, "function");
    assert_eq!(display.path, "src/file_0000.rs");
    assert_eq!(
        scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sealed_decode_count(),
        0,
        "artifact-backed display hydration must not decode the sealed generation"
    );

    let query_scope = CodeQueryScope::new(executed.generation.clone(), None).expect("query scope");
    let exact_operation =
        callable_code_operation(CallableCodeOperationKind::ExactOccurrence).expect("operation");
    let exact_context = application_context(
        &exact_operation,
        scope.repository_id.clone(),
        scope.worktree_id.clone(),
    );
    let exact_request =
        ExactOccurrenceRequest::new("alpha_0000", None, query_scope.clone(), query_meta())
            .expect("exact request");
    let exact = registry
        .exact_occurrence(
            RetrievalPortContext {
                request: &exact_context,
                operation: &exact_operation,
            },
            &exact_request,
        )
        .await;
    let exact_page = match exact {
        RetrievalPortOutcome::Partial(evidence) => evidence.payload.expect("exact payload"),
        outcome => panic!("ready graph-off exact owner was unavailable: {outcome:?}"),
    };
    assert_eq!(exact_page.generation, executed.generation);
    assert!(
        exact_page
            .items
            .iter()
            .any(|record| record.occurrence.path == "src/file_0000.rs"),
        "artifact-backed exact hydration returns the canonical source path"
    );

    let phrase_operation =
        callable_code_operation(CallableCodeOperationKind::PhraseSearch).expect("operation");
    let phrase_context = application_context(
        &phrase_operation,
        scope.repository_id.clone(),
        scope.worktree_id.clone(),
    );
    let query = EphemeralSanitizedQueryViewV1::sanitize(
        "alpha_0000",
        SanitizerRevision::new("sanitizer.query.fixture").expect("sanitizer"),
        QueryNormalizationRevision::new("normalization.query.fixture").expect("normalization"),
    )
    .expect("query");
    let phrase_request = PhraseSearchRequest::new(
        query,
        vec!["alpha_0000".to_owned()],
        Vec::new(),
        0,
        query_scope,
        query_meta(),
    )
    .expect("phrase request");
    let phrase = registry
        .phrase_search(
            RetrievalPortContext {
                request: &phrase_context,
                operation: &phrase_operation,
            },
            &phrase_request,
        )
        .await;
    let phrase_page = match phrase {
        RetrievalPortOutcome::Completed(evidence) => evidence.payload.expect("phrase payload"),
        outcome => panic!("ready graph-off phrase owner was unavailable: {outcome:?}"),
    };
    assert_eq!(phrase_page.generation, executed.generation);
    assert!(
        phrase_page
            .items
            .iter()
            .any(|record| record.occurrence.path == "src/file_0000.rs"),
        "artifact-backed lexical hydration returns the canonical source path"
    );
    registry.shutdown().await;
}

/// A graph-off worktree never seats a decoded generation, so its text owner is
/// the only thing status reads the committed generation from.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn status_keeps_the_committed_generation_through_a_refresh() {
    let fixture = GitFixture::new(ALPHA_LIB_V1);
    let store = TempDir::new().expect("store root");
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    registry
        .mount_worktree_with_graph_policy(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
            super::super::CodeGraphActivationPolicyV1::RefusedByConfiguration,
        )
        .await
        .expect("mount graph-off scheduler");
    wait_for_dashboard_ready(&registry, fixture.path()).await;
    let committed = registry
        .dashboard_freshness(fixture.path())
        .await
        .expect("mounted dashboard freshness")
        .latest_generation_id
        .expect("a ready worktree advertises its generation");

    write(
        fixture.path(),
        "src/lib.rs",
        "pub fn alpha() -> u32 { 2 }\n",
    );
    assert!(matches!(
        registry
            .notify_hook_paths(fixture.path(), &["src/lib.rs".to_owned()])
            .await,
        super::super::CodeIndexDemandAdmissionV1::Queued
    ));
    let deadline = Instant::now() + SERVING_SEAT_FAILURE_CEILING;
    let mut advertised = Vec::new();
    loop {
        let freshness = registry
            .dashboard_freshness(fixture.path())
            .await
            .expect("mounted dashboard freshness");
        let latest = freshness.latest_generation_id.clone();
        if advertised.last() != Some(&latest) {
            advertised.push(latest.clone());
        }
        if latest.as_ref().is_some_and(|latest| *latest != committed)
            && freshness.staleness_state
                == Some(
                    tracedecay_contracts::code_index_freshness::CodeIndexStalenessStateV1::Fresh,
                )
        {
            break;
        }
        assert!(
            Instant::now() <= deadline,
            "the refresh never settled: {advertised:?}"
        );
        tokio::task::yield_now().await;
    }
    assert_eq!(advertised.len(), 2, "status advertised {advertised:?}");
    assert_eq!(advertised[0].as_deref(), Some(committed.as_str()));
}

/// A name-shaped query takes the symbol-name route without `prefer_symbol`
/// and reports the decision: qualified spellings the strict query cannot
/// match still rank their definition first, while a prose query keeps the
/// strict query alone and ranks exactly as with the route suppressed.
#[tokio::test]
async fn name_shaped_queries_take_the_symbol_name_route_by_query_shape() {
    use tracedecay_query::retrieval::lexical::{
        LexicalQueryRouteV1, LexicalRouteDeciderV1, LexicalRouteDecisionV1,
    };
    let fixture = GitFixture::new(&[
        (
            "src/users.ts",
            "export function getUserById(id: number): number {\n  return id;\n}\n",
        ),
        (
            "src/session.ts",
            "import { getUserById } from './users';\n\
             /** Session lookup: loads the current user for each request. */\n\
             export function loadSessionUser(session: number): number {\n  \
             return getUserById(session);\n}\n",
        ),
    ]);
    let store = TempDir::new().expect("store root");
    let (registry, scope) = mounted_core_query_worktree(&fixture, &store).await;
    let latest = wait_for_live_complete_generation(&registry, fixture.path()).await;

    for (query, margin_micros) in [
        ("UserStore::getUserById", 500_000),
        ("users.getUserById", 500_000),
        ("getUserById handler", 0),
    ] {
        let routed = registry
            .execute_query_search(
                &scope,
                routed_core_search_request(query, LexicalRoutingV1::default()),
            )
            .await
            .expect("name-shaped search composes");
        assert_eq!(
            ranked_symbol_names(&routed, &latest).first(),
            Some(&Some("src/users.ts::getUserById".to_owned())),
            "{query} ranks its definition first"
        );
        assert_eq!(
            routed.lexical_routes.decision,
            LexicalRouteDecisionV1 {
                route: LexicalQueryRouteV1::Name,
                margin_micros,
                decided_by: LexicalRouteDeciderV1::QueryShape,
            },
            "{query}"
        );
    }

    let prose = "session lookup for each request";
    let routed = registry
        .execute_query_search(
            &scope,
            routed_core_search_request(prose, LexicalRoutingV1::default()),
        )
        .await
        .expect("prose search composes");
    let suppressed = registry
        .execute_query_search(
            &scope,
            routed_core_search_request(
                prose,
                LexicalRoutingV1::new(Vec::new(), false).expect("routing"),
            ),
        )
        .await
        .expect("prose search composes");
    assert_eq!(
        routed.lexical_routes.decision,
        LexicalRouteDecisionV1 {
            route: LexicalQueryRouteV1::Prose,
            margin_micros: -500_000,
            decided_by: LexicalRouteDeciderV1::QueryShape,
        }
    );
    assert_eq!(
        routed.lexical_routes.routes,
        vec![LexicalRouteKindV1::Query]
    );
    let prose_ranking = ranked_symbol_names(&routed, &latest);
    assert_eq!(
        prose_ranking.first(),
        Some(&Some("src/session.ts::loadSessionUser".to_owned()))
    );
    assert_eq!(prose_ranking, ranked_symbol_names(&suppressed, &latest));
    registry.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn retained_attribution_demand_wakes_same_generation_without_foreground_decode() {
    let fixture = GitFixture::new(&[(
        "tests/production.rs",
        "fn helper() {}\n#[test] fn verifies_helper() { helper(); }\n",
    )]);
    let store = TempDir::new().unwrap();
    let first = CodeIndexSchedulerRegistryV1::new(1);
    first
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .unwrap();
    let latest = wait_for_live_complete_generation(&first, fixture.path()).await;
    let generation = latest.generation().manifest().generation_id.clone();
    let snapshot = latest.generation().snapshot();
    let scope = ResolvedScope::new(
        test_project_id(),
        snapshot.repository.clone(),
        snapshot.worktree.clone().unwrap(),
        snapshot.reference.clone(),
    )
    .unwrap();
    first.shutdown().await;
    drop(latest);

    let registry = CodeIndexSchedulerRegistryV1::new(1);
    let root = canonical_existing_identity(fixture.path()).unwrap();
    let (recovered, release) = registry.pause_next_retained_graph_recovery(
        root.clone(),
        super::super::registry::RetainedGraphRecoveryPauseV1::BeforeSuccessor,
    );
    registry
        .mount_worktree(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
        )
        .await
        .unwrap();
    tokio::time::timeout(SERVING_SEAT_FAILURE_CEILING, recovered)
        .await
        .unwrap()
        .unwrap();
    assert!(
        registry
            .latest_complete_serving_for_scope(&scope)
            .await
            .is_none()
    );
    assert_eq!(
        registry.latest_generation_id(&root).await,
        Some(generation.clone())
    );
    // Foreground demand is a read and wake, never a join of the held worker.
    assert!(
        tokio::time::timeout(
            Duration::from_secs(1),
            registry.latest_complete_fresh_for_scope(&scope)
        )
        .await
        .unwrap()
        .is_none()
    );
    assert_eq!(
        registry.read_test_attribution(&generation).provider_state,
        ProviderEvaluationStateV1::Unavailable
    );
    let cancellation = tracedecay_runtime_core::cancellation::CancellationToken::new();
    cancellation.cancel();
    assert_eq!(
        registry
            .await_test_attribution_for_scope(&root, &scope, &generation, &cancellation)
            .await,
        ProviderEvaluationStateV1::Cancelled
    );
    release.send(()).unwrap();
    let active = tracedecay_runtime_core::cancellation::CancellationToken::new();
    let ready = tokio::time::timeout(
        SERVING_SEAT_FAILURE_CEILING,
        registry.await_test_attribution_for_scope(&root, &scope, &generation, &active),
    )
    .await
    .unwrap();
    assert_eq!(ready, ProviderEvaluationStateV1::Partial);
    let read = registry.read_test_attribution(&generation);
    assert!(
        read.evidence
            .as_ref()
            .is_some_and(|join| !join.records.is_empty())
    );
    assert_eq!(
        registry.latest_generation_id(&root).await,
        Some(generation.clone())
    );
    let foreign = CodeGenerationId::new("generation.foreign-attribution").unwrap();
    assert_eq!(
        registry
            .await_test_attribution_for_scope(&root, &scope, &foreign, &active)
            .await,
        ProviderEvaluationStateV1::Stale
    );
    assert_eq!(
        registry.read_test_attribution(&foreign).provider_state,
        ProviderEvaluationStateV1::Unavailable
    );
    registry.shutdown().await;
}
