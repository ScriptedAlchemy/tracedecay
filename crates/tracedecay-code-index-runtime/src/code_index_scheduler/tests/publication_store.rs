#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;

use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write as _,
    fs::File,
    io::{Read, Seek, SeekFrom},
    num::NonZeroU64,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tracedecay_application::code_index::DaemonCodeIndexControlV1;
use tracedecay_code_index_retention::code_index_generations::{
    CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1, CodeGenerationRetentionErrorV1,
    CodeGenerationRetentionModeV1, DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
    DurableGenerationCardinalityV1, DurableGenerationIndexEntryV1, DurablePublicationPointerV1,
    DurableSealedCodeGenerationIdentityV1, MAX_CODE_GENERATION_RETENTION_BATCH_V1,
    StoreLockAdmissionV1, acquire_code_generation_store_lock, code_generation_segments_root,
    code_text_artifact_staging_root, code_text_artifacts_root, durable_generation_index_digest,
    execute_code_generation_retention_with_admission, execute_scope_root_retention,
    plan_scope_root_retention_with_liveness_proof,
    prepare_next_code_generation_retention_cancellable, run_code_generation_retention,
    scope_root_liveness_proof, try_acquire_code_generation_store_read_lock,
    withdraw_verified_text_artifact_under_lock,
};
use tracedecay_domain::{
    AuthorizationRevision, CodeGenerationId, ComponentRevision, EphemeralSanitizedQueryViewV1,
    FreshnessVectorDigest, ManifestDigest, PrincipalId, QueryNormalizationRevision,
    RetrievalBudget, RetrievalRequest, RetrievalScope, RetrievalSnapshot, RetrieverOutcome,
    SanitizerRevision, ScoreDomainId, SingleRootScopeV1, TemporalModeV1, UtcMicros,
    VectorWatermark, encode_lowercase_hex, sha256_hex_suffix,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, ProcessResidentSampleV1,
    RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1, ResidentMemoryComponentIdV1,
    ResidentMemoryPressureV1,
};
use tracedecay_query::retrieval::lexical::LexicalLaneRequest;
use tracedecay_query::retrieval::ports::RetrievalPortError;

use super::super::PendingHintsV1;
use super::super::publication_store::{
    ActiveGenerationDecodeChargeV1, UnpublishedCodeIndexPublicationV1,
};
use super::{
    EIGHT_DAYS_SECS, GitFixture, RETAINED_REVISION_0, atomic_replace_fixture_pointer,
    execute_proof_bound_scope_retention, persist_fixture_pointer, published,
    remove_historical_pointer_entries, replace_scheduler_chunker_revision, retention_generations,
    scheduler, seeded_scope, test_project_id, unix_now_secs, with_untouched_fillers,
};
use crate::code_index_scheduler::{
    CodeIndexReconcileOutcomeV1, CodeIndexSchedulerErrorV1, CodeIndexSchedulerRegistryV1,
    CodeIndexWorktreeSchedulerV1, SharedCodeIndexBytePoolV1, scoped_code_index_store_root,
};
use tracedecay_code_index::production::{
    CodeGraphBuildBoundV1, CodeIndexAtomicPublicationPort, CodeIndexExecutionControlV1,
    CodeIndexInterruptionV1, CodeIndexPreparationPort, CodeIndexProductionErrorV1,
    CodeIndexPublicationStoreErrorV1, CodeIndexPublishedGenerationV1,
    DAEMON_CODE_INDEX_CHUNKER_REVISION, MAX_SEALED_GENERATION_CONTENT_PACKS_V1,
    MemorySealedPublicationStoreV1, SEALED_GENERATION_FORMAT_REVISION_V1,
    SealedGenerationContentRosterV1, SealedGenerationPackLayoutV1,
    SealedGenerationSegmentIdentityV1, SealedGenerationSegmentPublicationV1,
    SealedGenerationSegmentReadV1, SharedDecodedContentPoolV1, UninterruptibleCodeIndexControlV1,
    VerifiedSealedLexicalPageReadV1,
};

struct PublicationFixture {
    store: super::super::DaemonCodeIndexPublicationStoreV1,
    _scheduler: CodeIndexWorktreeSchedulerV1,
}

impl std::ops::Deref for PublicationFixture {
    type Target = super::super::DaemonCodeIndexPublicationStoreV1;
    fn deref(&self) -> &Self::Target {
        &self.store
    }
}

impl std::ops::DerefMut for PublicationFixture {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.store
    }
}

fn opened_publication(fixture: &GitFixture, store: &Path) -> PublicationFixture {
    let scheduler = CodeIndexWorktreeSchedulerV1::open(
        test_project_id(),
        fixture.path(),
        store.to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    )
    .expect("open a publication owner with the canonical process authority");
    PublicationFixture {
        store: scheduler.publication.clone(),
        _scheduler: scheduler,
    }
}

/// Re-publication stages an already validated decoded generation through the
/// same target writer; failures retain the port's exact typed refusal.
fn publish_generation(
    target: &mut super::super::DaemonCodeIndexPublicationStoreV1,
    generation: &Arc<CodeIndexPublishedGenerationV1>,
    expected: Option<&CodeGenerationId>,
) -> Result<Arc<[u8]>, CodeIndexPublicationStoreErrorV1> {
    let operation = target.resident_memory_authority()?.begin_operation();
    let mut preparation = target.prepare(&generation.sealed_scope(), expected, &operation)?;
    let publication = match generation.stage_publication(&mut preparation, &operation) {
        Ok(publication) => publication,
        Err(error) => {
            preparation.abort()?;
            return Err(match error {
                CodeIndexProductionErrorV1::Publication(error) => error,
                error => CodeIndexPublicationStoreErrorV1::Unavailable(error.to_string()),
            });
        }
    };
    let result = target.commit(&mut preparation, &publication);
    if result.is_err() {
        preparation.abort()?;
    }
    result
}

#[cfg(windows)]
#[test]
fn relative_windows_store_root_publishes_reads_and_restores() {
    const CHILD_ENV: &str = "TRACEDECAY_RELATIVE_WINDOWS_STORE_CHILD";
    const COMPLETED: &str = "relative-store-completed";
    if std::env::var_os(CHILD_ENV).is_none() {
        // Use the existing test-executable child pattern so this fixture owns
        // its cwd without mutating the process shared by parallel tests.
        let directory = TempDir::new().expect("isolated relative-store cwd");
        let test_path = concat!(
            module_path!(),
            "::relative_windows_store_root_publishes_reads_and_restores"
        );
        let (_, test_path) = test_path.split_once("::").expect("test module has a crate");
        let output =
            std::process::Command::new(std::env::current_exe().expect("current test executable"))
                .args(["--exact", test_path, "--nocapture"])
                .env(CHILD_ENV, "1")
                .current_dir(directory.path())
                .output()
                .expect("run the relative-store production journey");
        assert!(
            output.status.success(),
            "relative-store child failed:\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
        assert_eq!(
            std::fs::read(directory.path().join(COMPLETED))
                .expect("the exact child must execute, not pass with zero selected tests"),
            b"published, read, restored",
        );
        return;
    }

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let relative_store = PathBuf::from("relative-store").join("nested");
    assert!(!relative_store.is_absolute());
    let mut producer = scheduler(
        &fixture,
        relative_store.clone(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let owned_store_root = producer
        .publication
        .generations_root
        .parent()
        .expect("publication store root");
    assert!(owned_store_root.is_absolute());
    assert_eq!(
        owned_store_root.canonicalize().expect("owned store root"),
        relative_store
            .canonicalize()
            .expect("the caller's actual store"),
    );
    assert_eq!(
        producer.publication.generations_root,
        owned_store_root.join("code-generations-v1"),
    );
    let evidence = published(
        producer
            .reconcile_now()
            .expect("publish under a relative root"),
    );
    let latest = producer
        .latest_complete()
        .expect("the published generation serves");
    let scope = latest.generation.sealed_scope();
    let sealed = producer
        .publication
        .load_active(&scope)
        .expect("load the actual sealed carrier")
        .expect("the relative-root generation is active");
    let manifest = sealed.manifest_bytes().to_vec();
    drop(sealed);
    let packs = CodeIndexPublishedGenerationV1::partitioned_pack_identities(&manifest)
        .expect("the authentic physical pack roster");
    assert_eq!(packs.len(), 2);
    let expected_packs = packs
        .into_iter()
        .map(|pack| {
            let suffix = sha256_hex_suffix(pack.digest.as_str()).expect("physical pack digest");
            let path = code_generation_segments_root(&relative_store)
                .join(format!("segment-{suffix}.json"));
            let bytes = std::fs::read(path).expect("pack at the caller's actual store");
            assert_eq!(u64::try_from(bytes.len()).unwrap(), pack.size_bytes);
            (pack, bytes)
        })
        .collect::<Vec<_>>();
    let assert_pack_reads = |publication: &super::super::DaemonCodeIndexPublicationStoreV1| {
        let sealed = publication
            .load_active(&scope)
            .expect("load the sealed carrier")
            .expect("the generation remains active");
        assert_eq!(sealed.manifest_bytes(), manifest.as_slice());
        let read = sealed
            .begin_read_pass()
            .expect("open the immutable pack pass");
        let mut bytes = Vec::new();
        for (pack, expected) in &expected_packs {
            read(
                SealedGenerationSegmentReadV1::Whole {
                    digest: &pack.digest,
                    size_bytes: pack.size_bytes,
                },
                &mut bytes,
            )
            .expect("read both real physical roles");
            assert_eq!(&bytes, expected);
        }
    };
    assert_pack_reads(&producer.publication);
    drop(latest);
    drop(producer);

    let reopened = scheduler(
        &fixture,
        PathBuf::from("./relative-store/./nested"),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    assert!(
        reopened
            .publication
            .generations_root
            .parent()
            .expect("reopened publication store root")
            .is_absolute()
    );
    assert_eq!(reopened.sealed_decode_count(), 0);
    let restored = reopened
        .publication
        .load_active_shared()
        .expect("restore through the cold production decoder")
        .expect("the real publication survives reopen");
    assert_eq!(restored.manifest().generation_id, evidence.generation_id);
    assert_eq!(reopened.sealed_decode_count(), 1);
    assert_pack_reads(&reopened.publication);
    std::fs::write(COMPLETED, b"published, read, restored")
        .expect("record completion of the real child journey");
}

#[test]
fn manifest_metadata_and_lazy_source_admission_remain_payload_free() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let store = TempDir::new().expect("publication store");
    let mut producer = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(producer.reconcile_now().expect("publish the real fixture"));
    let pointer = producer
        .publication
        .read_publication_pointer()
        .expect("publication pointer")
        .expect("published generation");
    let entry = pointer
        .generation_index
        .iter()
        .find(|entry| entry.generation_id == pointer.generation_id)
        .expect("active generation is indexed");
    let identity = DurableSealedCodeGenerationIdentityV1 {
        locator: entry.generation_file.clone(),
        digest: ManifestDigest::new(entry.state_digest.clone()).expect("manifest identity"),
        size_bytes: entry.size_bytes,
    };
    drop(producer);
    let bytes = std::fs::read(
        store
            .path()
            .join("code-generations-v1")
            .join(&identity.locator),
    )
    .expect("published manifest");
    let packs = CodeIndexPublishedGenerationV1::partitioned_pack_identities(&bytes)
        .expect("canonical physical pack roster");
    assert_eq!(packs.len(), 2);
    for pack in packs {
        let suffix = sha256_hex_suffix(pack.digest.as_str()).expect("physical pack identity");
        let path =
            code_generation_segments_root(store.path()).join(format!("segment-{suffix}.json"));
        std::fs::rename(&path, path.with_extension("hidden")).expect("hide the payload pack");
    }
    let mut cold = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let limit = NonZeroU64::new(64 * 1024 * 1024).expect("memory limit");
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(|| None),
    ));
    let memory = Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure));
    cold.bind_resident_memory(Arc::clone(&memory));
    let standing = memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("other-build").expect("component"),
            NonZeroU64::new(limit.get() - 1).expect("standing charge"),
        )
        .expect("the standing charge fits");
    assert!(matches!(
        cold.publication.partitioned_text_metadata(&identity),
        Err(CodeIndexPublicationStoreErrorV1::ResidentMemoryRefused(_))
    ));
    assert_eq!(memory.snapshot().used_bytes, standing.reserved_bytes());
    drop(standing);
    let metadata = cold
        .publication
        .partitioned_text_metadata(&identity)
        .expect("metadata admission after capacity returns")
        .expect("the current format provides metadata without payloads");
    assert_eq!(
        metadata.manifest().generation_id.as_str(),
        pointer.generation_id
    );
    // The new raw input, canonical DTO and pack map are scoped to this call;
    // its existing compact metadata result does not retain those allocations.
    assert_eq!(memory.snapshot().used_bytes, 0);

    let text = cold
        .historical_generation_owner()
        .published_text_generation(&metadata.manifest().generation_id)
        .expect("bind the retained text authority without payloads")
        .expect("the published generation remains indexed");
    let standing = memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("other-build").expect("component"),
            NonZeroU64::new(limit.get() - 1).expect("standing charge"),
        )
        .expect("the standing charge fits");
    assert!(matches!(
        text.text_artifact_store
            .open_sealed_source(&identity, &UninterruptibleCodeIndexControlV1),
        Err(RetrievalPortError::ResidentMemoryRefused(_))
    ));
    assert_eq!(memory.snapshot().used_bytes, standing.reserved_bytes());
    drop(standing);
    // The parked reader owns the canonical factory as well as its pack map.
    // Measure that factory's actual admission without opening either payload.
    let factory = cold
        .publication
        .retained_pack_read_factory(identity.clone())
        .expect("admit the retained reader factory without payloads");
    let factory_bytes = memory.snapshot().used_bytes;
    assert!(factory_bytes > 0);
    drop(factory);
    assert_eq!(memory.snapshot().used_bytes, 0);
    let source = text
        .text_artifact_store
        .open_sealed_source(&identity, &UninterruptibleCodeIndexControlV1)
        .expect("a lazy source admits its map without opening either payload pack");
    let map_bytes = source.admitted_pack_layout_bytes() as u64;
    assert!(map_bytes > 0);
    let source_bytes = map_bytes + factory_bytes;
    assert_eq!(memory.snapshot().used_bytes, source_bytes);
    drop(text);
    drop(cold);
    assert_eq!(
        memory.snapshot().used_bytes,
        source_bytes,
        "the parked source retains its map and factory admissions"
    );
    drop(source);
    assert_eq!(memory.snapshot().used_bytes, 0);
}

#[test]
fn a_prepared_publication_retries_without_a_construction_worker_reservation() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let source_store = TempDir::new().expect("source store");
    let mut source = scheduler(
        &fixture,
        source_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(source.reconcile_now().expect("source publication"));
    let generation = source.latest_complete().expect("decode source").generation;
    let target_store = TempDir::new().expect("target store");
    let mut target = scheduler(
        &fixture,
        target_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    // Production mount binds the process authority before preparing any build.
    let limit = NonZeroU64::new(64 * 1024 * 1024).expect("limit");
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(|| None),
    ));
    let memory = Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure));
    target.bind_resident_memory(Arc::clone(&memory));
    let operation = target
        .publication
        .resident_memory_authority()
        .expect("canonical resident authority")
        .begin_operation();
    let mut preparation = target
        .publication
        .prepare(&generation.sealed_scope(), None, &operation)
        .expect("prepare target");
    let publication = generation
        .stage_publication(&mut preparation, &operation)
        .expect("stage target");
    let exact_manifest = Arc::clone(publication.manifest_bytes());
    target
        .publication
        .restore_unpublished(UnpublishedCodeIndexPublicationV1 {
            preparation,
            publication,
        });

    let standing_bytes = limit.get()
        - memory.snapshot().used_bytes
        - RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1
        + 1;
    let standing = memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("other-build").expect("component"),
            NonZeroU64::new(standing_bytes).expect("standing charge"),
        )
        .expect("standing charge fits");
    assert!(
        limit.get() - memory.snapshot().used_bytes
            < RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1,
        "available admission is smaller than a construction worker request",
    );
    let retried = target
        .republish_unpublished_retained_generation()
        .expect("prepared retry needs only source verification and commit admission")
        .expect("prepared publication remains current");
    published(retried);
    assert_eq!(
        target
            .publication
            .load_active_manifest()
            .expect("active manifest")
            .expect("prepared generation is durable")
            .manifest_bytes
            .as_ref(),
        exact_manifest.as_ref(),
    );
    assert!(
        memory.snapshot().used_bytes > standing.reserved_bytes(),
        "the active manifest owner retains its admitted metadata and pack map"
    );
    drop(target);
    assert_eq!(memory.snapshot().used_bytes, standing.reserved_bytes());
}

#[test]
fn a_superseded_prepared_publication_returns_to_authoritative_reconcile() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let source_store = TempDir::new().expect("source store");
    let mut source = scheduler(
        &fixture,
        source_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(source.reconcile_now().expect("source publication"));
    let generation = source
        .latest_complete()
        .expect("source generation")
        .generation;
    let target_store = TempDir::new().expect("target store");
    let mut target = scheduler(
        &fixture,
        target_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let operation = target
        .publication
        .resident_memory_authority()
        .expect("canonical resident authority")
        .begin_operation();
    let mut preparation = target
        .publication
        .prepare(&generation.sealed_scope(), None, &operation)
        .expect("prepare empty slot");
    let publication = generation
        .stage_publication(&mut preparation, &operation)
        .expect("stage publication");
    target
        .publication
        .restore_unpublished(UnpublishedCodeIndexPublicationV1 {
            preparation,
            publication,
        });
    publish_generation(&mut target.publication.clone(), &generation, None)
        .expect("another publisher wins the slot");
    assert!(
        target
            .republish_unpublished_retained_generation()
            .expect("stale prepared CAS returns to authoritative reconcile")
            .is_none()
    );
    assert!(target.publication.take_unpublished().is_none());
    assert!(matches!(
        target
            .reconcile_now()
            .expect("adopt the winning publication"),
        CodeIndexReconcileOutcomeV1::Noop(_)
    ));
    assert_eq!(
        target
            .latest_complete()
            .expect("winning generation")
            .generation
            .manifest()
            .generation_id,
        generation.manifest().generation_id
    );
}

#[test]
fn selected_graph_build_bound_reserves_transient_memory_and_retries_after_release() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(
        scheduler
            .reconcile_now()
            .expect("publish cached generation"),
    );
    let decoder = scheduler.active_generation_decoder().expect("decoder");
    let cached = decoder
        .load_active_shared()
        .expect("load generation")
        .expect("published generation");
    assert_eq!(
        decoder.active_generation_charge().expect("decode charge"),
        ActiveGenerationDecodeChargeV1::Decoded,
        "the fixture really has a decoded generation in the active cache"
    );
    let bound = CodeGraphBuildBoundV1 {
        store_bytes: cached.retained_bytes(),
        ..CodeGraphBuildBoundV1::default()
    };
    let bytes = bound.peak_bytes();
    assert!(bytes > 0);
    let limit = NonZeroU64::new(bytes * 4).expect("memory limit");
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
    let memory = Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure));
    scheduler.bind_resident_memory(Arc::clone(&memory));
    let other_owner = memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("other-build").expect("component"),
            NonZeroU64::new(bytes * 3).expect("other owner's bytes"),
        )
        .expect("other owner fits");
    assert!(
        matches!(
            decoder.admit_sealed_graph_build_bound(bound),
            Err(CodeIndexPublicationStoreErrorV1::ResidentMemoryRefused(_))
        ),
        "the selected graph build still respects another owner's reservation"
    );
    assert_eq!(
        memory.snapshot().used_bytes,
        bytes * 3,
        "refusal leaks no charge"
    );
    drop(other_owner);
    let admitted = decoder
        .admit_sealed_graph_build_bound(bound)
        .expect("released headroom admits the graph build")
        .expect("the selected graph build owns a reservation");
    assert_eq!(memory.snapshot().used_bytes, bytes);
    drop(admitted);
    assert_eq!(memory.snapshot().used_bytes, 0);
}

struct CancelledCodeIndexControlV1;

impl CodeIndexExecutionControlV1 for CancelledCodeIndexControlV1 {
    fn is_cancelled(&self) -> bool {
        true
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

struct ExpiredCodeIndexControlV1;

impl CodeIndexExecutionControlV1 for ExpiredCodeIndexControlV1 {
    fn is_cancelled(&self) -> bool {
        false
    }

    fn is_deadline_exceeded(&self) -> bool {
        true
    }
}

#[test]
fn partitioned_reclamation_is_bounded_and_preserves_retained_segments() {
    let unchanged = (0..256).fold(String::new(), |mut source, index| {
        writeln!(
            source,
            "// stable unchanged body padding xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
        )
        .expect("write generated fixture padding");
        writeln!(source, "pub fn unchanged_{index}() -> usize {{ {index} }}")
            .expect("write generated fixture source");
        source
    });
    let fixture = GitFixture::new(&[
        ("src/large.rs", unchanged.as_str()),
        ("src/edited.rs", "pub fn edited() -> usize { 1 }\n"),
    ]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );

    published(
        scheduler
            .reconcile_now()
            .expect("publish first segmented generation"),
    );
    let first_encoded_segment_bytes = scheduler
        .publication
        .seal_encoded_segment_bytes
        .load(std::sync::atomic::Ordering::Relaxed);
    let pointer_path = store.path().join("active-code-generation-v1.json");
    let first_pointer: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&pointer_path).expect("read first pointer"))
            .expect("decode first pointer");
    let first_manifest_path = store.path().join("code-generations-v1").join(
        first_pointer["generation_file"]
            .as_str()
            .expect("first generation manifest"),
    );
    let first_manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&first_manifest_path).expect("read first manifest"))
            .expect("decode first manifest");
    assert_eq!(
        first_manifest["generation"]["format_revision"],
        SEALED_GENERATION_FORMAT_REVISION_V1
    );
    let first_segments = first_manifest["generation"]["file_segments"]
        .as_array()
        .expect("first generation file segments");
    assert_eq!(first_segments.len(), 2);

    fixture.edit("src/edited.rs", "pub fn edited() -> usize { 2 }\n");
    scheduler.notify_hook_paths([PathBuf::from("src/edited.rs")]);
    published(
        scheduler
            .reconcile_now()
            .expect("publish one-line-edit generation"),
    );
    let second_encoded_segment_bytes = scheduler
        .publication
        .seal_encoded_segment_bytes
        .load(std::sync::atomic::Ordering::Relaxed);
    assert!(
        second_encoded_segment_bytes.saturating_mul(4) < first_encoded_segment_bytes,
        "one-file increment encoded {second_encoded_segment_bytes} segment bytes after the cold generation encoded {first_encoded_segment_bytes}"
    );
    let second_pointer: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&pointer_path).expect("read second pointer"))
            .expect("decode second pointer");
    let second_manifest_path = store.path().join("code-generations-v1").join(
        second_pointer["generation_file"]
            .as_str()
            .expect("second generation manifest"),
    );
    let second_manifest: serde_json::Value = serde_json::from_slice(
        &std::fs::read(&second_manifest_path).expect("read second manifest"),
    )
    .expect("decode second manifest");
    let second_segments = second_manifest["generation"]["file_segments"]
        .as_array()
        .expect("second generation file segments");
    assert_eq!(second_segments.len(), 2);

    let segment_digest = |segments: &[serde_json::Value], file_key: u64| {
        segments
            .iter()
            .find(|segment| segment["file_key"].as_u64() == Some(file_key))
            .and_then(|segment| segment["segment_digest"].as_str())
            .expect("segment descriptor")
            .to_owned()
    };
    let file_key = |manifest: &serde_json::Value, logical_path: &str| {
        manifest["generation"]["snapshot"]["files"]
            .as_array()
            .expect("snapshot files")
            .iter()
            .position(|file| file["logical_path"].as_str() == Some(logical_path))
            .and_then(|key| u64::try_from(key).ok())
            .expect("snapshot file key")
    };
    let large_key = file_key(&first_manifest, "src/large.rs");
    let edited_key = file_key(&first_manifest, "src/edited.rs");
    let shared_segment = segment_digest(first_segments, large_key);
    let retired_edited_segment = segment_digest(first_segments, edited_key);
    let second_shared_segment = segment_digest(second_segments, large_key);
    assert_eq!(
        shared_segment, second_shared_segment,
        "the unchanged large file must reuse the exact segment content address"
    );
    assert_ne!(
        retired_edited_segment,
        segment_digest(second_segments, edited_key),
        "the one-line edit must publish exactly one replacement segment"
    );

    let segment_root = store.path().join("code-generation-segments-v1");
    let component_sizes = |path: &Path| {
        CodeIndexPublishedGenerationV1::partitioned_pack_identities(
            &std::fs::read(path).expect("read canonical pack manifest"),
        )
        .expect("authenticated physical pack roster")
        .into_iter()
        .map(|identity| (identity.digest.as_str().to_owned(), identity.size_bytes))
        .collect::<BTreeMap<_, _>>()
    };
    let first_components = component_sizes(&first_manifest_path);
    let second_components = component_sizes(&second_manifest_path);
    assert_eq!(first_components.len(), 2);
    assert_eq!(second_components.len(), 3);
    let first_content_pack = first_manifest["generation"]["content_packs"]["packs"][0]["digest"]
        .as_str()
        .expect("first content pack digest")
        .to_owned();
    assert!(
        second_components.contains_key(&first_content_pack),
        "the successor must inherit its parent's content pack by reference"
    );
    let second_new_pack_bytes = second_components
        .iter()
        .filter(|(digest, _)| !first_components.contains_key(*digest))
        .map(|(_, size)| *size)
        .sum::<u64>();
    assert!(
        second_new_pack_bytes.saturating_mul(8) < first_components[&first_content_pack],
        "the successor's new packs must hold only the edited bytes, not the generation"
    );
    let first_evidence_pack = first_manifest["generation"]["generation_evidence"]["segment_digest"]
        .as_str()
        .expect("first evidence pack digest")
        .to_owned();
    let second_evidence_pack =
        second_manifest["generation"]["generation_evidence"]["segment_digest"]
            .as_str()
            .expect("second evidence pack digest")
            .to_owned();
    assert_ne!(first_evidence_pack, second_evidence_pack);
    let second_generation_growth = std::fs::metadata(&second_manifest_path)
        .expect("second manifest metadata")
        .len()
        .saturating_add(second_new_pack_bytes);
    let full_second_bytes = std::fs::metadata(&second_manifest_path)
        .expect("second manifest metadata")
        .len()
        .saturating_add(second_components.values().sum::<u64>());
    assert!(
        second_generation_growth.saturating_mul(4) < full_second_bytes,
        "a one-file successor must grow the store by its changed bytes alone"
    );
    let segment_sizes = std::fs::read_dir(&segment_root)
        .expect("list content-addressed segments")
        .map(|entry| {
            entry
                .expect("segment entry")
                .metadata()
                .expect("segment metadata")
                .len()
        })
        .collect::<Vec<_>>();
    assert_eq!(
        segment_sizes.len(),
        first_components
            .keys()
            .chain(second_components.keys())
            .collect::<BTreeSet<_>>()
            .len(),
        "the segment directory holds only the two roles from each retained generation"
    );
    let first_generation_segment_bytes = first_segments
        .iter()
        .map(|segment| {
            segment["segment_size_bytes"]
                .as_u64()
                .expect("segment size")
        })
        .sum::<u64>();
    let second_generation_new_bytes = second_segments
        .iter()
        .find(|segment| segment["file_key"].as_u64() == Some(edited_key))
        .and_then(|segment| segment["segment_size_bytes"].as_u64())
        .expect("edited segment size");
    assert_eq!(
        first_encoded_segment_bytes, first_generation_segment_bytes,
        "cold seal counts every encoded file segment byte"
    );
    assert_eq!(
        second_encoded_segment_bytes, second_generation_new_bytes,
        "incremental seal counts only the edited file segment bytes"
    );
    assert!(
        second_generation_new_bytes.saturating_mul(8) < first_generation_segment_bytes,
        "one-line edit encoded {second_generation_new_bytes} logical file bytes from a \
         {first_generation_segment_bytes}-byte first generation"
    );

    let segment_path = |digest: &str| {
        segment_root.join(format!(
            "segment-{}.json",
            sha256_hex_suffix(digest).expect("tagged segment digest")
        ))
    };
    let retained_segment_bytes = first_components
        .keys()
        .chain(second_components.keys())
        .map(|digest| {
            (
                digest.clone(),
                std::fs::read(segment_path(digest)).expect("read retained segment"),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let orphan_paths = (0..=(MAX_CODE_GENERATION_RETENTION_BATCH_V1 * 2))
        .map(|index| {
            let bytes = format!("unreferenced segment {index}");
            let digest = encode_lowercase_hex(&Sha256::digest(bytes.as_bytes()));
            let path = segment_root.join(format!("segment-{digest}.json"));
            std::fs::write(&path, bytes).expect("write unreferenced segment");
            path
        })
        .collect::<Vec<_>>();
    let first_generation = CodeGenerationId::new(
        first_pointer["generation_id"]
            .as_str()
            .expect("first generation id"),
    )
    .expect("valid first generation id");
    let second_generation = CodeGenerationId::new(
        second_pointer["generation_id"]
            .as_str()
            .expect("second generation id"),
    )
    .expect("valid second generation id");
    let retained_generations = BTreeSet::from([first_generation.clone()]);
    let interrupted_plan = prepare_next_code_generation_retention_cancellable(
        store.path(),
        &retained_generations,
        &|| false,
        None,
    )
    .expect("plan interrupted segment sweep");
    let error = execute_code_generation_retention_with_admission(
        store.path(),
        interrupted_plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(8_000_000),
        None,
        StoreLockAdmissionV1::TryOnce,
        &|| orphan_paths.iter().any(|path| !path.exists()),
    )
    .expect_err("interrupt segment sweep after its first unlink");
    assert!(
        matches!(error, CodeGenerationRetentionErrorV1::Cancelled),
        "the interrupted sweep must preserve cancellation: {error}"
    );
    assert_eq!(
        orphan_paths.iter().filter(|path| !path.exists()).count(),
        1,
        "the injected interruption must land between segment unlinks"
    );

    drop(scheduler);
    let reopened = opened_publication(&fixture, store.path());
    for generation in [&first_generation, &second_generation] {
        assert!(
            reopened
                .load_generation(generation)
                .expect("load retained generation after interrupted sweep")
                .is_some(),
            "retained generation {generation} must remain restart-readable"
        );
    }
    drop(reopened);
    for (digest, expected) in &retained_segment_bytes {
        assert_eq!(
            std::fs::read(segment_path(digest)).expect("read retained segment after interruption"),
            *expected,
            "retained segment {digest} must remain byte-identical after interruption"
        );
    }

    let mut completed_sweeps = 0;
    while orphan_paths.iter().any(|path| path.exists()) {
        assert!(completed_sweeps < 3, "segment reclamation must converge");
        let before = orphan_paths.iter().filter(|path| path.exists()).count();
        let report = run_code_generation_retention(
            store.path(),
            &retained_generations,
            CodeGenerationRetentionModeV1::Apply,
            UtcMicros(8_100_000 + completed_sweeps),
            None,
        )
        .expect("resume bounded segment reclamation");
        assert!(
            report.deleted_generations.is_empty(),
            "the retained superseded generation must not be collected"
        );
        let after = orphan_paths.iter().filter(|path| path.exists()).count();
        assert!(
            before - after <= MAX_CODE_GENERATION_RETENTION_BATCH_V1,
            "one maintenance unit reclaimed more than its segment batch"
        );
        completed_sweeps += 1;
    }
    assert_eq!(
        completed_sweeps, 2,
        "the interrupted sweep must resume as two bounded maintenance units"
    );

    let report = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(9_000_000),
        None,
    )
    .expect("collect retired partitioned generation");
    assert_eq!(report.deleted_generations.len(), 1);
    for (digest, expected) in retained_segment_bytes {
        let path = segment_path(&digest);
        if second_components.contains_key(&digest) {
            assert_eq!(
                std::fs::read(path).expect("read active retained segment"),
                expected,
                "active segment {digest} must remain byte-identical"
            );
        } else {
            assert!(
                !path.exists(),
                "segment {digest} referenced only by the retired generation must be reclaimed"
            );
        }
    }
    assert_eq!(
        std::fs::read_dir(&segment_root)
            .expect("read reclaimed segment directory")
            .count(),
        second_components.len(),
        "only segments referenced by the active manifest may remain, including the inherited pack"
    );
}

#[test]
fn lazy_lexical_source_cancels_when_retention_retires_its_unread_segments() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn before_retirement() -> usize { 1 }\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish first generation"));
    let latest = scheduler.latest_complete().expect("first generation");
    let generation_id = latest.generation.manifest().generation_id.clone();
    let text_store = &latest.text.text_artifact_store;
    let identity = text_store
        .sealed_identity(&generation_id)
        .expect("retained seal identity");
    let mut source = text_store
        .open_sealed_source(&identity, &UninterruptibleCodeIndexControlV1)
        .expect("open lazy source without retaining every file");
    let initial_cursor = source.cursor().clone();
    let lock = acquire_code_generation_store_lock(store.path()).expect("hold publication lock");
    assert!(matches!(
        source.begin_read_pass(&CancelledCodeIndexControlV1),
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::Cancelled
        ))
    ));
    assert_eq!(source.cursor(), &initial_cursor);
    assert!(matches!(
        source.begin_read_pass(&ExpiredCodeIndexControlV1),
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::DeadlineExceeded
        ))
    ));
    assert_eq!(source.cursor(), &initial_cursor);
    let (sent, received) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        let result = source
            .begin_read_pass(&UninterruptibleCodeIndexControlV1)
            .and_then(|mut pass| {
                source.next_page(&UninterruptibleCodeIndexControlV1, pass.as_mut())
            });
        sent.send((source, result)).expect("return lexical source");
    });
    // An immutable segment read holds the store as a shared reader: while a
    // publication or retention writer owns the exclusive lock the reader
    // waits (bounded by that hold) instead of failing typed and abandoning
    // the projection pass; once the writer releases, the same page is served
    // from the unchanged cursor.
    let held = received.recv_timeout(Duration::from_millis(500));
    assert!(
        matches!(held, Err(std::sync::mpsc::RecvTimeoutError::Timeout)),
        "an exclusive publication hold must park the lexical reader, not fail it"
    );
    drop(lock);
    reader.join().expect("lexical reader exits");
    let (mut source, result) = received
        .recv_timeout(Duration::from_secs(2))
        .expect("the lexical reader resumes once the publication hold is released");
    assert!(matches!(
        result.expect("read after publication unlock"),
        VerifiedSealedLexicalPageReadV1::Page(_)
    ));
    assert_ne!(source.cursor(), &initial_cursor);
    source
        .rewind()
        .expect("rewind before retiring unread source");

    fixture.edit("src/lib.rs", "pub fn after_retirement() -> usize { 2 }\n");
    published(scheduler.reconcile_now().expect("publish successor"));
    remove_historical_pointer_entries(store.path());
    let report = tracedecay_code_index_retention::code_index_generations::run_code_generation_retention(
        store.path(), &BTreeSet::new(),
        tracedecay_code_index_retention::code_index_generations::CodeGenerationRetentionModeV1::Apply,
        UtcMicros(9_000_000), None,
    ).expect("collect retired generation");
    assert_eq!(report.deleted_generations.len(), 1);
    assert!(
        matches!(
            source.begin_read_pass(&UninterruptibleCodeIndexControlV1),
            Err(CodeIndexProductionErrorV1::Interrupted(
                CodeIndexInterruptionV1::Cancelled
            ))
        ),
        "retired lazy sources cancel before reading collected segment paths"
    );
    assert_eq!(source.cursor(), &initial_cursor);

    let latest = scheduler.latest_complete().expect("successor generation");
    let text_store = &latest.text.text_artifact_store;
    let identity = text_store
        .sealed_identity(&latest.generation.manifest().generation_id)
        .expect("successor seal identity");
    let corrupt_source = text_store
        .open_sealed_source(&identity, &UninterruptibleCodeIndexControlV1)
        .expect("open source before pointer corruption");
    let cursor = corrupt_source.cursor().clone();
    std::fs::write(
        store.path().join("active-code-generation-v1.json"),
        b"corrupt",
    )
    .expect("corrupt hermetic publication pointer");
    let error = corrupt_source
        .begin_read_pass(&UninterruptibleCodeIndexControlV1)
        .err()
        .expect("corrupt publication pointer must refuse source read");
    assert!(
        matches!(
            super::super::map_sealed_page_source_error(error),
            RetrievalPortError::Contract(_)
        ),
        "corrupt authority is terminal, never transient store contention"
    );
    assert_eq!(corrupt_source.cursor(), &cursor);
}

#[test]
fn generation_decode_shares_store_and_refuses_exclusive_writer_contention() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn ready() -> usize { 1 }\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("publish generation"));
    drop(scheduler);

    let open_cold = |root: &Path| opened_publication(&fixture, root);

    // `new` takes the exclusive store lock while it records the scope root, so
    // the store must be open before either probe hold or this test deadlocks.
    let publication = open_cold(store.path());
    let shared = try_acquire_code_generation_store_read_lock(store.path())
        .expect("shared hold")
        .expect("shared hold not contended");
    let (sent, received) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        sent.send(publication.load_active_shared())
            .expect("return shared decode");
    });
    let decoded = received
        .recv_timeout(Duration::from_secs(5))
        .expect("a shared generation decode must finish while another shared hold is still taken");
    assert!(
        decoded.expect("shared decode").is_some(),
        "published generation must decode under a shared store hold"
    );
    drop(shared);
    reader.join().expect("shared reader exits");

    let publication = open_cold(store.path());
    let exclusive = acquire_code_generation_store_lock(store.path()).expect("exclusive hold");
    let refused = publication
        .load_active_shared()
        .expect_err("an exclusive writer refuses the shared decode");
    assert_eq!(
        refused,
        CodeIndexPublicationStoreErrorV1::StoreLockContended
    );
    let refusal =
        CodeIndexSchedulerErrorV1::Production(CodeIndexProductionErrorV1::Publication(refused));
    assert!(
        refusal.is_transient_capacity_failure() && !refusal.reproduces_on_unchanged_input(),
        "a decode refused by a held store writer must be retried by the worker, not parked \
         as a failure the unchanged input reproduces: {refusal}"
    );
    drop(exclusive);
    assert!(
        publication
            .load_active_shared()
            .expect("decode after unlock")
            .is_some()
    );
}

/// 1,600 functions named `{prefix}_{index}` whose bodies apply `operator`.
/// A clean generation's evidence is implied by its own symbols and chunks
/// and fits one page; a successor that changes every body keeps one whole
/// lineage row per function, which spans several.
fn evidence_fixture_source(prefix: &str, operator: char) -> String {
    (0..1_600).fold(String::new(), |mut source, index| {
        writeln!(
            source,
            "pub fn {prefix}_{index}(value: usize) -> usize {{ value {operator} {index} }}"
        )
        .expect("write generated fixture source");
        source
    })
}

/// Publish the fixture, then a successor that changes every function body.
fn publish_multi_page_evidence(
    fixture: &GitFixture,
    scheduler: &mut CodeIndexWorktreeSchedulerV1,
    prefix: &str,
) {
    published(
        scheduler
            .reconcile_now()
            .expect("publish the clean generation"),
    );
    fixture.edit("src/evidence.rs", &evidence_fixture_source(prefix, '*'));
    fixture.commit_all("change every evidence body");
    published(
        scheduler
            .reconcile_now()
            .expect("publish multi-page generation"),
    );
}

#[test]
fn multi_page_evidence_uses_one_durable_pack_and_survives_restart() {
    let source = evidence_fixture_source("evidence", '+');
    let fixture = GitFixture::new(&with_untouched_fillers(&[(
        "src/evidence.rs",
        source.as_str(),
    )]));
    let store = TempDir::new().expect("store root");
    let (generation_id, evidence_pack_path) = {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        publish_multi_page_evidence(&fixture, &mut scheduler, "evidence");
        let latest = scheduler
            .latest_complete()
            .expect("multi-page generation decodes");
        let generation_id = latest.generation.manifest().generation_id.clone();
        let pointer: serde_json::Value = serde_json::from_slice(
            &std::fs::read(store.path().join("active-code-generation-v1.json"))
                .expect("read active pointer"),
        )
        .expect("decode active pointer");
        let manifest: serde_json::Value = serde_json::from_slice(
            &std::fs::read(
                store.path().join("code-generations-v1").join(
                    pointer["generation_file"]
                        .as_str()
                        .expect("generation manifest path"),
                ),
            )
            .expect("read partitioned manifest"),
        )
        .expect("decode partitioned manifest");
        let pages = manifest["generation"]["generation_evidence"]["pages"]
            .as_array()
            .expect("evidence page descriptors");
        assert!(pages.len() > 1, "the production fixture must span pages");
        let segments_root = store.path().join("code-generation-segments-v1");
        let mut descriptors = manifest["generation"]["content_packs"]["packs"]
            .as_array()
            .expect("content pack roster")
            .iter()
            .map(|pack| &pack["digest"])
            .collect::<Vec<_>>();
        descriptors.push(&manifest["generation"]["generation_evidence"]["segment_digest"]);
        for descriptor in descriptors {
            let digest = sha256_hex_suffix(descriptor.as_str().expect("pack digest"))
                .expect("tagged pack digest");
            assert!(
                segments_root
                    .join(format!("segment-{digest}.json"))
                    .is_file(),
                "both fixed payload roles are durable objects"
            );
        }
        for page in pages {
            let page_digest = sha256_hex_suffix(page["page_digest"].as_str().expect("page digest"))
                .expect("tagged page digest");
            assert!(
                !segments_root
                    .join(format!("segment-{page_digest}.json"))
                    .exists(),
                "an evidence page must not receive its own durable transaction"
            );
        }
        assert_eq!(
            scheduler
                .publication
                .seal_evidence_page_count
                .load(std::sync::atomic::Ordering::Relaxed),
            pages.len() as u64,
            "the scale counter must report every streamed page"
        );
        assert_eq!(
            scheduler
                .publication
                .seal_evidence_durable_transaction_count
                .load(std::sync::atomic::Ordering::Relaxed),
            1,
            "all evidence pages must use one fsync/rename transaction"
        );
        let evidence_digest = sha256_hex_suffix(
            manifest["generation"]["generation_evidence"]["segment_digest"]
                .as_str()
                .expect("evidence pack digest"),
        )
        .expect("tagged evidence pack digest");
        (
            generation_id,
            store
                .path()
                .join("code-generation-segments-v1")
                .join(format!("segment-{evidence_digest}.json")),
        )
    };

    let reopened = opened_publication(&fixture, store.path());
    assert!(
        reopened
            .load_generation(&generation_id)
            .expect("decode multi-page evidence after restart")
            .is_some(),
        "the one-pack generation must remain restart-readable"
    );
    drop(reopened);

    let evidence_len = std::fs::metadata(&evidence_pack_path)
        .expect("evidence pack metadata")
        .len();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&evidence_pack_path)
        .expect("open evidence pack for truncation")
        .set_len(evidence_len - 1)
        .expect("truncate one evidence byte");
    let corrupted = opened_publication(&fixture, store.path());
    assert!(
        corrupted.load_generation(&generation_id).is_err(),
        "a pack missing any page byte must fail closed after restart"
    );
}

#[test]
fn failed_and_crashed_evidence_pack_temporaries_are_removed() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn fixture() {}\n")]);
    let store = TempDir::new().expect("store root");
    let segments_root = store.path().join("code-generation-segments-v1");
    std::fs::create_dir_all(&segments_root).expect("create segment root");
    let temporary_path = segments_root.join(".evidence-pack-publication.injected.tmp");
    {
        let mut pack = super::super::TemporaryPayloadPackV1::create(temporary_path.clone())
            .expect("create temporary evidence pack");
        for ordinal in 0..3 {
            let bytes = format!("page-{ordinal}");
            let digest = ManifestDigest::from_sha256_bytes(&Sha256::digest(bytes.as_bytes()))
                .expect("page digest");
            pack.append_page(ordinal, &digest, bytes.as_bytes())
                .expect("append page before injected failure");
        }
    }
    assert!(
        !temporary_path.exists(),
        "a failure after N pages must remove the incomplete pack"
    );

    let scope = store
        .path()
        .file_name()
        .and_then(|name| name.to_str())
        .expect("store scope name");
    let orphan_path = segments_root.join(format!(".evidence-pack-publication.{scope}.4242.tmp"));
    std::fs::write(&orphan_path, b"crash orphan").expect("write crash orphan");
    // Linked worktrees share this directory; a sibling's pack may be in flight.
    let sibling_path = segments_root.join(".evidence-pack-publication.sibling.4242.tmp");
    std::fs::write(&sibling_path, b"sibling in flight").expect("write sibling pack");
    // A seal killed before its segment flush leaves each segment it wrote
    // under a temporary name.
    let orphan_segment_path = segments_root.join(format!(
        ".segment-publication.{scope}.4242.{}.tmp",
        "a".repeat(64)
    ));
    std::fs::write(&orphan_segment_path, b"unflushed segment").expect("write segment orphan");
    let sibling_segment_path = segments_root.join(format!(
        ".segment-publication.sibling.4242.{}.tmp",
        "a".repeat(64)
    ));
    std::fs::write(&sibling_segment_path, b"sibling segment").expect("write sibling segment");
    let _reopened = super::super::DaemonCodeIndexPublicationStoreV1::new(
        store.path(),
        fixture.path(),
        SanitizerRevision::new(tracedecay_privacy::CODE_SOURCE_SANITIZER_VERSION_V1)
            .expect("sanitizer revision"),
    )
    .expect("restart publication store");
    assert!(
        !orphan_path.exists(),
        "restart must durably clean an abandoned evidence pack"
    );
    assert!(
        sibling_path.exists(),
        "restart must not remove another worktree scope's evidence pack"
    );
    assert!(
        !orphan_segment_path.exists(),
        "restart must clean a killed seal's unflushed segment"
    );
    assert!(
        sibling_segment_path.exists(),
        "restart must not remove another worktree scope's segment in flight"
    );
}

#[test]
fn concurrent_publication_during_sealing_rebases_without_a_source_epoch_change() {
    for retained_text_only in [false, true] {
        let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
        let target_store = TempDir::new().expect("target store");
        let mut target = scheduler(
            &fixture,
            target_store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(target.reconcile_now().expect("initial publication"));
        let initial = target
            .latest_complete()
            .expect("initial generation")
            .generation;
        let incumbent = initial.manifest().generation_id.clone();
        let metadata = target
            .publication
            .load_active_manifest()
            .expect("active metadata")
            .expect("initial publication metadata")
            .metadata;
        fixture.edit("src/lib.rs", "pub fn alpha() -> u32 { 2 }\n");
        let source_store = TempDir::new().expect("source store");
        let mut source = scheduler(
            &fixture,
            source_store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(source.reconcile_now().expect("source publication"));
        let generation = source
            .latest_complete()
            .expect("source generation")
            .generation;
        let expected_generation = generation.manifest().generation_id.clone();
        let epoch = target.epoch.load(std::sync::atomic::Ordering::Acquire);
        let installed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let observed = Arc::clone(&installed);
        let competing = target.publication.clone();
        target.publication = target
            .publication
            .clone()
            .with_seal_segment_observer_for_test(Arc::new(move || {
                if !observed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    publish_generation(&mut competing.clone(), &generation, Some(&incumbent))
                        .expect("concurrent publication replaces the incumbent");
                }
            }));

        if retained_text_only {
            assert!(
                target
                    .reconcile_retained_text_generation_with(&metadata, true)
                    .expect("a moved retained publication returns to authoritative reconcile")
                    .is_none()
            );
        }
        let outcome = target
            .reconcile_now()
            .expect("a moved publication must reconcile against the new incumbent");
        assert!(installed.load(std::sync::atomic::Ordering::Acquire));
        assert_eq!(
            target.epoch.load(std::sync::atomic::Ordering::Acquire),
            epoch
        );
        assert!(matches!(outcome, CodeIndexReconcileOutcomeV1::Noop(_)));
        assert_eq!(
            target
                .latest_complete()
                .expect("concurrent generation remains readable")
                .generation
                .manifest()
                .generation_id,
            expected_generation
        );
    }
}

#[test]
fn source_supersession_during_sealing_retries_the_reconcile() {
    let fixture = GitFixture::new(&[
        ("src/first.rs", "pub fn first() {}\n"),
        ("src/second.rs", "pub fn second() {}\n"),
    ]);
    let store = TempDir::new().expect("publication store");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let epoch = Arc::clone(&scheduler.epoch);
    let superseded = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let observed = Arc::clone(&superseded);
    scheduler.publication = scheduler
        .publication
        .clone()
        .with_segments_dir_sync_observer_for_test(Arc::new(move || {
            if !observed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                DaemonCodeIndexControlV1::advance(&epoch);
            }
        }));

    published(scheduler.reconcile_now().expect("superseded seal retries"));
    assert!(superseded.load(std::sync::atomic::Ordering::Acquire));
    let active = scheduler.latest_complete().expect("successor is readable");
    assert_eq!(active.generation.snapshot().files.len(), 2);
}

#[test]
fn retired_fence_cancels_a_generation_seal_between_segments() {
    // One logical segment per file: shutdown is signalled after the first staged
    // segment, exactly where a TERM lands on a large worktree's first build.
    let sources = (0..8)
        .map(|file| {
            (
                format!("src/module_{file}.rs"),
                format!("pub fn sealed_{file}() -> u32 {{ {file} }}\n"),
            )
        })
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(
        &sources
            .iter()
            .map(|(path, source)| (path.as_str(), source.as_str()))
            .collect::<Vec<_>>(),
    );
    let source_store = TempDir::new().expect("source store root");
    let generation = {
        let mut scheduler = scheduler(
            &fixture,
            source_store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(
            scheduler
                .reconcile_now()
                .expect("build multi-file generation"),
        );
        Arc::clone(
            &scheduler
                .latest_complete()
                .expect("multi-file generation decodes")
                .generation,
        )
    };
    assert!(
        generation.snapshot().files.len() >= 8,
        "fixture must seal one segment per file"
    );

    let target_store = TempDir::new().expect("target publication store root");
    let shutting_down = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let published_segments = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let observer_segments = Arc::clone(&published_segments);
    let observer_shutting_down = Arc::clone(&shutting_down);
    let publication_owner = opened_publication(&fixture, target_store.path());
    let mut publication = publication_owner
        .store
        .clone()
        .with_shutdown_signal(Arc::clone(&shutting_down))
        .with_seal_segment_observer_for_test(Arc::new(move || {
            observer_segments.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            observer_shutting_down.store(true, std::sync::atomic::Ordering::Release);
        }));

    let error = publish_generation(&mut publication, &generation, None)
        .expect_err("shutdown signalled mid-seal must stop the publication");
    assert!(
        matches!(error, CodeIndexPublicationStoreErrorV1::CompareAndSwap),
        "a cancelled seal is the same typed outcome as a retired fence: {error}"
    );
    assert_eq!(
        published_segments.load(std::sync::atomic::Ordering::Acquire),
        1,
        "the seal must stop at the first checkpoint after shutdown was signalled"
    );
    assert!(
        !target_store
            .path()
            .join("active-code-generation-v1.json")
            .exists(),
        "a cancelled seal must not publish a pointer"
    );
    let generations_root = target_store.path().join("code-generations-v1");
    let leftover = std::fs::read_dir(&generations_root)
        .map_or(0, |entries| entries.filter_map(Result::ok).count());
    assert_eq!(
        leftover, 0,
        "a cancelled seal must leave no manifest behind"
    );
    let segments = std::fs::read_dir(code_generation_segments_root(target_store.path()))
        .expect("read target segments")
        .map(|entry| {
            entry
                .expect("segment entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect::<Vec<_>>();
    assert_eq!(
        segments,
        Vec::<String>::new(),
        "a cancelled seal must neither name nor strand the segment it wrote"
    );
}

#[test]
fn publishing_many_logical_segments_syncs_the_pack_directory_once() {
    // Eight logical files seal into the same two physical roles. The shared
    // directory is synced once after both packs are named, regardless of the
    // number of logical extents inside the content pack.
    let sources = (0..8)
        .map(|file| {
            (
                format!("src/module_{file}.rs"),
                format!("pub fn sealed_{file}() -> u32 {{ {file} }}\n"),
            )
        })
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(
        &sources
            .iter()
            .map(|(path, source)| (path.as_str(), source.as_str()))
            .collect::<Vec<_>>(),
    );
    let source_store = TempDir::new().expect("source store root");
    let generation = {
        let mut scheduler = scheduler(
            &fixture,
            source_store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(
            scheduler
                .reconcile_now()
                .expect("build multi-file generation"),
        );
        Arc::clone(
            &scheduler
                .latest_complete()
                .expect("multi-file generation decodes")
                .generation,
        )
    };
    assert!(
        generation.snapshot().files.len() >= 8,
        "fixture must seal one segment per file"
    );

    let target_store = TempDir::new().expect("target publication store root");
    let published_segments = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let segment_observer = Arc::clone(&published_segments);
    let directory_syncs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let sync_observer = Arc::clone(&directory_syncs);
    let publication_owner = opened_publication(&fixture, target_store.path());
    let mut publication = publication_owner
        .store
        .clone()
        .with_seal_segment_observer_for_test(Arc::new(move || {
            segment_observer.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        }))
        .with_segments_dir_sync_observer_for_test(Arc::new(move || {
            sync_observer.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        }));

    publish_generation(&mut publication, &generation, None)
        .expect("publish a fresh multi-segment generation");

    let segment_count = published_segments.load(std::sync::atomic::Ordering::Acquire);
    assert!(
        segment_count >= 8,
        "expected at least 8 staged logical file segments, saw {segment_count}"
    );
    assert_eq!(
        segment_files(&code_generation_segments_root(target_store.path())).len(),
        2,
        "the complete logical roster occupies exactly two durable payload files"
    );
    assert_eq!(
        directory_syncs.load(std::sync::atomic::Ordering::Acquire),
        1,
        "one publish writing {segment_count} new segments must sync the segments \
         directory exactly once, not once per segment"
    );
}

#[test]
fn evidence_pack_failure_after_pages_never_publishes_manifest_or_pointer() {
    let source = evidence_fixture_source("failed_evidence", '+');
    let fixture = GitFixture::new(&with_untouched_fillers(&[(
        "src/evidence.rs",
        source.as_str(),
    )]));
    let source_store = TempDir::new().expect("source store root");
    let generation = {
        let mut scheduler = scheduler(
            &fixture,
            source_store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        publish_multi_page_evidence(&fixture, &mut scheduler, "failed_evidence");
        Arc::clone(
            &scheduler
                .latest_complete()
                .expect("multi-page generation decodes")
                .generation,
        )
    };
    let source_pointer: serde_json::Value = serde_json::from_slice(
        &std::fs::read(source_store.path().join("active-code-generation-v1.json"))
            .expect("read source pointer"),
    )
    .expect("decode source pointer");
    let source_generation_file = source_pointer["generation_file"]
        .as_str()
        .expect("source generation manifest path")
        .to_owned();
    let source_manifest: serde_json::Value = serde_json::from_slice(
        &std::fs::read(
            source_store
                .path()
                .join("code-generations-v1")
                .join(&source_generation_file),
        )
        .expect("read source manifest"),
    )
    .expect("decode source manifest");
    let evidence = &source_manifest["generation"]["generation_evidence"];
    let evidence_page_count = evidence["pages"]
        .as_array()
        .expect("evidence page descriptors")
        .len();
    assert!(
        evidence_page_count > 1,
        "the failure fixture must append multiple pages before commit"
    );
    let evidence_digest = sha256_hex_suffix(
        evidence["segment_digest"]
            .as_str()
            .expect("evidence pack digest"),
    )
    .expect("tagged evidence pack digest");
    let source_pack = source_store
        .path()
        .join("code-generation-segments-v1")
        .join(format!("segment-{evidence_digest}.json"));

    let failed_store = TempDir::new().expect("failed publication store root");
    let mut publication = opened_publication(&fixture, failed_store.path());
    let segments_root = failed_store.path().join("code-generation-segments-v1");
    let colliding_pack = segments_root.join(format!("segment-{evidence_digest}.json"));
    std::fs::write(&colliding_pack, b"wrong immutable evidence pack")
        .expect("seed corrupt immutable evidence target");

    let error = publish_generation(&mut publication, &generation, None)
        .expect_err("a conflicting aggregate pack must fail publication");
    assert!(
        error
            .to_string()
            .contains("existing sealed evidence pack does not match its content address"),
        "the real pack commit must reject the conflicting aggregate: {error}"
    );
    assert_eq!(
        publication
            .seal_evidence_page_count
            .load(std::sync::atomic::Ordering::Relaxed),
        evidence_page_count as u64,
        "publication must fail only after every evidence page was appended"
    );
    assert_eq!(
        publication
            .seal_evidence_durable_transaction_count
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "a rejected pack must not claim a completed durability transaction"
    );
    assert!(
        !failed_store
            .path()
            .join("active-code-generation-v1.json")
            .exists(),
        "a failed aggregate commit must not publish a pointer"
    );
    assert_eq!(
        std::fs::read_dir(failed_store.path().join("code-generations-v1"))
            .expect("read failed generation directory")
            .count(),
        0,
        "a failed aggregate commit must not publish a manifest or leave its temporary"
    );
    assert!(
        std::fs::read_dir(&segments_root)
            .expect("read failed segment directory")
            .all(|entry| {
                !entry
                    .expect("failed segment directory entry")
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".evidence-pack-publication.")
            }),
        "a failed aggregate commit must remove its incomplete evidence temporary"
    );

    std::fs::remove_file(&colliding_pack).expect("remove injected collision");
    // Re-staging this generation writes its own manifest, whose state digest
    // names its immutable path. Learn that path from a scratch publication so
    // the collision lands on the exact file the real commit will address.
    let scratch_store = TempDir::new().expect("scratch publication store root");
    let restaged_manifest_file = {
        let mut scratch = opened_publication(&fixture, scratch_store.path());
        publish_generation(&mut scratch, &generation, None).expect("scratch re-publication");
        let pointer: serde_json::Value = serde_json::from_slice(
            &std::fs::read(scratch_store.path().join("active-code-generation-v1.json"))
                .expect("read scratch pointer"),
        )
        .expect("decode scratch pointer");
        pointer["generation_file"]
            .as_str()
            .expect("scratch generation manifest path")
            .to_owned()
    };
    let colliding_manifest = failed_store
        .path()
        .join("code-generations-v1")
        .join(&restaged_manifest_file);
    std::fs::write(&colliding_manifest, b"wrong immutable generation manifest")
        .expect("seed corrupt immutable generation target");
    let error = publish_generation(&mut publication, &generation, None)
        .expect_err("a post-pack manifest collision must fail publication");
    assert!(
        error
            .to_string()
            .contains("immutable code-generation path contains different bytes"),
        "the real manifest commit must reject the conflicting generation: {error}"
    );
    assert_eq!(
        publication
            .seal_evidence_durable_transaction_count
            .load(std::sync::atomic::Ordering::Relaxed),
        1,
        "the failure must occur after the final evidence-pack durability transaction"
    );
    assert!(
        colliding_pack.exists(),
        "canonical packs remain available to peer preparations until ordinary retention"
    );
    assert!(
        !failed_store
            .path()
            .join("active-code-generation-v1.json")
            .exists(),
        "a post-pack manifest failure must not publish a pointer"
    );
    std::fs::remove_file(colliding_manifest).expect("remove injected manifest collision");

    assert_eq!(
        std::fs::read(&colliding_pack).expect("retained canonical pack"),
        std::fs::read(&source_pack).expect("source canonical pack"),
        "failed manifest publication retains the exact canonical pack"
    );
    drop(publication);
    let _reopened = super::super::DaemonCodeIndexPublicationStoreV1::new(
        failed_store.path(),
        fixture.path(),
        SanitizerRevision::new(tracedecay_privacy::CODE_SOURCE_SANITIZER_VERSION_V1)
            .expect("sanitizer revision"),
    )
    .expect("reopen after committed-pack crash");
    assert!(
        colliding_pack.exists(),
        "publication-store construction lacks graph replay liveness and must not sweep final packs"
    );

    let graph_replay_pool = failed_store.path().join("graph-replay-pool");
    tracedecay_private_fs::create_private_directory(&graph_replay_pool)
        .expect("create graph replay pool");
    let report = tracedecay_code_index_retention::code_index_generations::run_code_generation_retention(
        failed_store.path(),
        &BTreeSet::new(),
        tracedecay_code_index_retention::code_index_generations::CodeGenerationRetentionModeV1::Apply,
        UtcMicros(8_100_000),
        Some(&graph_replay_pool),
    )
    .expect("maintenance sweeps committed-pack crash debris");
    assert_eq!(report.deleted_generations.len(), 0);
    assert!(
        !colliding_pack.exists(),
        "canonical locked maintenance must remove a final pack with no durable manifest"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn ordinary_retention_waits_for_active_pack_reads_and_leaves_no_idle_payload_handles() {
    let fixture = GitFixture::new(&[(
        "src/lib.rs",
        "pub fn retained_before_collection() -> usize { 1 }\n",
    )]);
    let store = TempDir::new().expect("isolated generation store");
    let generation_ids = retention_generations(&fixture, store.path(), 2);
    assert_eq!(generation_ids.len(), 2);

    let pointer: DurablePublicationPointerV1 = serde_json::from_slice(
        &std::fs::read(store.path().join("active-code-generation-v1.json"))
            .expect("read the published generation index"),
    )
    .expect("decode the published generation index");
    let old = pointer
        .generation_index
        .iter()
        .find(|entry| entry.generation_id == generation_ids[0].as_str())
        .expect("old generation remains indexed");
    let active = pointer
        .generation_index
        .iter()
        .find(|entry| entry.generation_id == generation_ids[1].as_str())
        .expect("successor generation remains indexed");
    let manifest_of = |generation_file: &str| {
        std::fs::read(
            store
                .path()
                .join("code-generations-v1")
                .join(generation_file),
        )
        .expect("read exact generation manifest")
    };
    let old_manifest = manifest_of(&old.generation_file);
    let old_packs = CodeIndexPublishedGenerationV1::partitioned_pack_identities(&old_manifest)
        .expect("old physical pack identities");
    let active_packs = CodeIndexPublishedGenerationV1::partitioned_pack_identities(&manifest_of(
        &active.generation_file,
    ))
    .expect("active physical pack identities");
    let active_digests = active_packs
        .iter()
        .map(|identity| identity.digest.as_str())
        .collect::<BTreeSet<_>>();
    let retired_pack = old_packs
        .iter()
        .find(|identity| !active_digests.contains(identity.digest.as_str()))
        .expect("the source edit replaces at least one nonempty pack");
    let suffix = sha256_hex_suffix(retired_pack.digest.as_str()).expect("pack digest suffix");
    let path = code_generation_segments_root(store.path()).join(format!("segment-{suffix}.json"));
    let expected = std::fs::read(&path).expect("read live old pack");
    assert!(
        !expected.is_empty(),
        "the retired pack contains actual bytes"
    );
    // Retention unlinks this pack while sibling tests open files on the same
    // filesystem. The pin keeps the inode allocated, so its number cannot be
    // reused by an unrelated descriptor; the census counts every other holder.
    let pin = std::fs::File::open(&path).expect("pin the retired pack inode");
    let pin_entry = std::os::fd::AsRawFd::as_raw_fd(&pin).to_string();
    let inode = pin.metadata().expect("original pack inode");
    let holders = || {
        std::fs::read_dir("/proc/self/fd")
            .expect("inspect actual process descriptor table")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_str() != Some(pin_entry.as_str()))
            .filter_map(|entry| std::fs::metadata(entry.path()).ok())
            .filter(|metadata| metadata.dev() == inode.dev() && metadata.ino() == inode.ino())
            .count()
    };

    let publication = opened_publication(&fixture, store.path());
    let identity = DurableSealedCodeGenerationIdentityV1 {
        locator: old.generation_file.clone(),
        digest: ManifestDigest::new(old.state_digest.clone()).expect("generation digest"),
        size_bytes: old.size_bytes,
    };
    let layout = SealedGenerationPackLayoutV1::open(&old_manifest).expect("authenticated layout");
    let factory = publication
        .retained_pack_read_factory(identity)
        .expect("operation factory");
    assert_eq!(holders(), 0, "an idle factory owns no payload handle");
    let mut reader = factory(&UninterruptibleCodeIndexControlV1, &layout)
        .expect("open a retained historical read pass");
    let mut received = vec![0x55, 0xaa];
    reader(
        SealedGenerationSegmentReadV1::Whole {
            digest: &retired_pack.digest,
            size_bytes: retired_pack.size_bytes,
        },
        &mut received,
        &UninterruptibleCodeIndexControlV1,
    )
    .expect("read the historical pack under the operation lease");
    assert_eq!(received, expected);
    assert_eq!(holders(), 1, "the active pass pins its exact payload inode");

    let plan =
        tracedecay_code_index_retention::code_index_generations::plan_code_generation_retention(
            store.path(),
            &BTreeSet::new(),
        )
        .expect("independently verify retention liveness and digests");
    assert!(
        plan.collectable_generations
            .iter()
            .any(|item| item.generation_id == generation_ids[0])
    );
    assert!(
        matches!(
            execute_code_generation_retention_with_admission(
                store.path(),
                plan.clone(),
                CodeGenerationRetentionModeV1::Apply,
                UtcMicros(100_000_000),
                None,
                StoreLockAdmissionV1::TryOnce,
                &|| false,
            ),
            Err(CodeGenerationRetentionErrorV1::GenerationStoreBusy)
        ),
        "exclusive retirement must refuse while an active pass owns the shared lease"
    );
    assert!(path.exists(), "the active pass fences unlink");
    drop(reader);
    assert_eq!(
        holders(),
        0,
        "ending the operation closes every payload handle"
    );
    let report = execute_code_generation_retention_with_admission(
        store.path(),
        plan,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(100_000_000),
        None,
        StoreLockAdmissionV1::TryOnce,
        &|| false,
    )
    .expect("apply the real normal retention transaction");
    assert!(
        report
            .deleted_generations
            .iter()
            .any(|item| item.generation_id == generation_ids[0])
    );
    assert!(!path.exists(), "the old-only pack pathname is reclaimed");
    assert_eq!(holders(), 0, "idle owners must not hold the deleted inode");
    assert!(
        publication
            .load_generation(&generation_ids[1])
            .expect("read live generation")
            .is_some()
    );
    assert!(
        factory(&UninterruptibleCodeIndexControlV1, &layout).is_err(),
        "a collected generation cannot reopen through an escaped idle factory"
    );
    assert_eq!(holders(), 0);
}

/// Membership of the durable `generation_index` is a referential-integrity
/// check, not a liveness mark: a published store keeps the active generation
/// and the vector-readable sources, and everything older is collectable while
/// the pointer still names it.
#[test]
fn code_generation_retention_keeps_only_the_active_and_marked_generations() {
    use tracedecay_code_index_retention::code_index_generations::{
        CodeGenerationRetentionModeV1, run_code_generation_retention,
    };

    const MARKED_SUPERSEDED: usize = 2;

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_revision() -> usize { 0 }\n")]);
    let store = TempDir::new().expect("store root");
    let generations = retention_generations(&fixture, store.path(), 5);
    let (collected, reserved) = generations.split_at(generations.len() - MARKED_SUPERSEDED - 1);
    let vector_readable_sources = reserved[..MARKED_SUPERSEDED]
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>();

    let report = run_code_generation_retention(
        store.path(),
        &vector_readable_sources,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(49),
        None,
    )
    .expect("apply retention");

    assert_eq!(
        report
            .deleted_generations
            .iter()
            .map(|generation| generation.generation_id.as_str())
            .collect::<BTreeSet<_>>(),
        collected
            .iter()
            .map(CodeGenerationId::as_str)
            .collect::<BTreeSet<_>>(),
        "everything older than the active generation and the marked sources is collectable"
    );
    let reserved = reserved
        .iter()
        .map(CodeGenerationId::as_str)
        .collect::<BTreeSet<_>>();
    let reopened = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    for generation in &generations {
        assert_eq!(
            reopened
                .publication
                .load_generation(generation)
                .expect("read retained generation")
                .is_some(),
            reserved.contains(generation.as_str()),
            "only the active generation and the marked sources survive collection"
        );
    }
}

#[test]
fn a_one_file_successor_writes_only_its_changed_bytes_and_inherits_the_rest() {
    let unchanged = (0..192).fold(String::new(), |mut source, index| {
        writeln!(
            source,
            "// stable unchanged body padding xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
        )
        .expect("write generated fixture padding");
        writeln!(source, "pub fn unchanged_{index}() -> usize {{ {index} }}")
            .expect("write generated fixture source");
        source
    });
    let fixture = GitFixture::new(&[
        ("src/large.rs", unchanged.as_str()),
        ("src/edited.rs", "pub fn edited() -> usize { 1 }\n"),
    ]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let manifest_path = |generation: &CodeGenerationId| -> PathBuf {
        let pointer: serde_json::Value = serde_json::from_slice(
            &std::fs::read(store.path().join("active-code-generation-v1.json"))
                .expect("read active pointer"),
        )
        .expect("decode active pointer");
        assert_eq!(
            pointer["generation_id"].as_str(),
            Some(generation.as_str()),
            "the active pointer must name the generation under test"
        );
        store
            .path()
            .join("code-generations-v1")
            .join(pointer["generation_file"].as_str().expect("manifest file"))
    };
    let layout = |generation: &CodeGenerationId| {
        SealedGenerationPackLayoutV1::open(
            &std::fs::read(manifest_path(generation)).expect("read manifest"),
        )
        .expect("parse the canonical pack layout")
    };
    let parent = published(
        scheduler
            .reconcile_now()
            .expect("publish the parent generation"),
    )
    .generation_id;
    assert_eq!(
        layout(&parent).content_packs().packs.len(),
        1,
        "a cold generation writes exactly one content pack"
    );
    let parent_pack = layout(&parent).content_packs().packs[0].clone();

    fixture.edit("src/edited.rs", "pub fn edited() -> usize { 2 }\n");
    scheduler.notify_hook_paths([PathBuf::from("src/edited.rs")]);
    let successor = published(
        scheduler
            .reconcile_now()
            .expect("publish the one-file successor"),
    )
    .generation_id;
    assert_ne!(parent, successor, "the edit must publish a new generation");
    let successor_layout = layout(&successor);
    let roster = successor_layout.content_packs();
    assert_eq!(
        roster.packs.len(),
        2,
        "the successor addresses its parent's pack and one new pack"
    );
    let inherited = roster
        .packs
        .iter()
        .find(|pack| pack.digest == parent_pack.digest)
        .expect("the successor inherits its parent's content pack");
    assert_eq!(
        inherited.size_bytes, parent_pack.size_bytes,
        "an inherited pack keeps its parent's physical identity"
    );
    let written = roster
        .packs
        .iter()
        .find(|pack| pack.digest != parent_pack.digest)
        .expect("the successor writes one new pack");
    assert!(
        written.size_bytes.saturating_mul(4) < parent_pack.size_bytes,
        "the new pack holds only the changed bytes and pages ({} bytes) beside a {}-byte parent",
        written.size_bytes,
        parent_pack.size_bytes
    );

    // Every carried file still resolves, through the successor's own
    // authenticated map, into the inherited parent pack at the parent's
    // address; only the edited file resolves into the new pack.
    let manifest: serde_json::Value = serde_json::from_slice(
        &std::fs::read(manifest_path(&successor)).expect("read successor manifest"),
    )
    .expect("decode successor manifest");
    let segments = manifest["generation"]["file_segments"]
        .as_array()
        .expect("successor file segments");
    assert_eq!(segments.len(), 2);
    let mut resolved_into_parent = 0;
    let mut resolved_into_new = 0;
    for segment in segments {
        let digest = ManifestDigest::new(
            segment["segment_digest"]
                .as_str()
                .expect("segment digest")
                .to_owned(),
        )
        .expect("segment digest identity");
        let size_bytes = segment["segment_size_bytes"]
            .as_u64()
            .expect("segment size");
        let resolved = successor_layout
            .resolve(SealedGenerationSegmentReadV1::Whole {
                digest: &digest,
                size_bytes,
            })
            .expect("resolve the logical segment through the successor");
        let SealedGenerationSegmentReadV1::Range {
            digest: physical, ..
        } = resolved
        else {
            panic!("a content extent must resolve into a physical pack range")
        };
        if physical == &parent_pack.digest {
            resolved_into_parent += 1;
        } else {
            assert_eq!(
                physical, &written.digest,
                "a non-inherited extent must resolve into the new pack"
            );
            resolved_into_new += 1;
        }
    }
    assert_eq!(
        (resolved_into_parent, resolved_into_new),
        (1, 1),
        "the unchanged file resolves into the inherited pack and the edit into the new pack"
    );
}

#[test]
fn retention_reclaims_a_superseded_pack_only_once_no_live_successor_needs_it() {
    let fixture = GitFixture::new(&[
        ("src/carried.rs", "pub fn carried() -> usize { 0 }\n"),
        ("src/edited.rs", "pub fn edited() -> usize { 0 }\n"),
    ]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    // Read the active generation's pack roster straight from its canonical
    // manifest, the same bytes a restart decodes.
    let active_roster = || {
        let pointer: serde_json::Value = serde_json::from_slice(
            &std::fs::read(store.path().join("active-code-generation-v1.json"))
                .expect("read active pointer"),
        )
        .expect("decode active pointer");
        let manifest = std::fs::read(
            store
                .path()
                .join("code-generations-v1")
                .join(pointer["generation_file"].as_str().expect("manifest file")),
        )
        .expect("read active manifest");
        SealedGenerationPackLayoutV1::open(&manifest)
            .expect("parse the canonical pack layout")
            .content_packs()
            .packs
            .iter()
            .map(|pack| pack.digest.clone())
            .collect::<BTreeSet<_>>()
    };
    published(
        scheduler
            .reconcile_now()
            .expect("publish the parent generation"),
    );
    let parent_roster = active_roster();
    assert_eq!(parent_roster.len(), 1, "a cold generation writes one pack");
    let parent_pack = parent_roster
        .iter()
        .next()
        .cloned()
        .expect("the parent's single pack");
    let segment_root = store.path().join("code-generation-segments-v1");
    let pack_path = |digest: &ManifestDigest| {
        segment_root.join(format!(
            "segment-{}.json",
            sha256_hex_suffix(digest.as_str()).expect("tagged pack digest")
        ))
    };
    assert!(pack_path(&parent_pack).exists());

    fixture.edit("src/edited.rs", "pub fn edited() -> usize { 1 }\n");
    scheduler.notify_hook_paths([PathBuf::from("src/edited.rs")]);
    let successor = published(
        scheduler
            .reconcile_now()
            .expect("publish the one-file successor"),
    )
    .generation_id;
    let successor_roster = active_roster();
    assert!(
        successor_roster.contains(&parent_pack),
        "the live successor still needs its parent's pack: {successor_roster:?}"
    );

    // The parent is superseded, but its pack is still addressed by the live
    // successor: the manifest may retire while the pack must survive.
    let report = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(10_000),
        None,
    )
    .expect("apply retention over the superseded parent");
    assert_eq!(report.deleted_generations.len(), 1);
    assert!(
        pack_path(&parent_pack).exists(),
        "a pack addressed by the live successor must not be reclaimed"
    );
    assert!(
        scheduler
            .publication
            .load_generation(&successor)
            .expect("reload the live successor")
            .is_some(),
        "the live successor must remain readable after its parent retired"
    );

    // A chunker revision change is a rebuild trigger, so the next generation
    // is built cold: every extent is written into one new pack and nothing
    // is inherited. Once it is the only live generation the parent's pack has
    // no remaining reader and is swept.
    replace_scheduler_chunker_revision(
        &mut scheduler,
        &format!("{DAEMON_CODE_INDEX_CHUNKER_REVISION}-release-parent-pack"),
    );
    let released = published(
        scheduler
            .reconcile_now()
            .expect("publish the cold rebuild that releases the parent's pack"),
    )
    .generation_id;
    let released_roster = active_roster();
    assert_eq!(
        released_roster.len(),
        1,
        "a cold rebuild writes one pack and inherits none: {released_roster:?}"
    );
    assert!(
        !released_roster.contains(&parent_pack),
        "the cold rebuild must not address the parent's pack"
    );
    let report = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(20_000),
        None,
    )
    .expect("apply retention after the successor was superseded");
    assert!(
        !report.deleted_generations.is_empty(),
        "every superseded generation must be collectable once the parent's pack was released"
    );
    assert!(
        !pack_path(&parent_pack).exists(),
        "a pack no live generation addresses must be reclaimed"
    );
    assert!(
        scheduler
            .publication
            .load_generation(&released)
            .expect("reload the live cold rebuild")
            .is_some(),
        "the live cold rebuild must remain readable"
    );
}

fn mirror_compaction_generation(
    scheduler: &mut CodeIndexWorktreeSchedulerV1,
    memory: &mut MemorySealedPublicationStoreV1,
) {
    let generation = Arc::clone(
        &scheduler
            .latest_complete()
            .expect("decode the actual publication")
            .generation,
    );
    let scope = generation.sealed_scope();
    let parent = memory.load_active(&scope).expect("in-memory parent");
    let expected = parent.as_ref().map(|parent| {
        parent
            .metadata()
            .expect("in-memory parent metadata")
            .manifest()
            .generation_id
            .clone()
    });
    let operation = scheduler
        .publication
        .resident_memory_authority()
        .expect("shared production memory authority")
        .begin_operation();
    let mut preparation = memory
        .prepare(&scope, expected.as_ref(), &operation)
        .expect("in-memory preparation");
    if let Some(parent) = parent {
        preparation
            .bind_parent(&parent)
            .expect("bind in-memory parent");
    }
    let publication = generation
        .stage_publication(&mut preparation, &operation)
        .expect("stage the actual generation through the in-memory writer");
    memory
        .commit(&mut preparation, &publication)
        .expect("commit the in-memory generation");
    let durable = scheduler
        .publication
        .load_active(&scope)
        .expect("durable active generation")
        .expect("published durable generation");
    assert_eq!(
        publication.manifest_bytes().as_ref(),
        durable.manifest_bytes(),
        "the production stores must emit the same canonical pack layout and logical bytes"
    );
}

fn finalize_minimum_copy_compaction(
    preparation: &mut impl CodeIndexPreparationPort,
    required: &[SealedGenerationSegmentIdentityV1],
    changed: &[u8],
    parent: &SealedGenerationContentRosterV1,
    folded: &ManifestDigest,
    expected_bytes: &[u8],
) -> SealedGenerationContentRosterV1 {
    let changed_digest =
        ManifestDigest::from_sha256_bytes(&Sha256::digest(changed)).expect("changed digest");
    preparation
        .write_segment(SealedGenerationSegmentPublicationV1::File {
            digest: &changed_digest,
            bytes: changed,
        })
        .expect("stage the changed segment through the production writer");
    let empty = ManifestDigest::from_sha256_bytes(&Sha256::digest([])).expect("empty digest");
    preparation
        .write_segment(
            SealedGenerationSegmentPublicationV1::GenerationEvidenceCommit {
                segment_digest: &empty,
                segment_size_bytes: 0,
                page_count: 0,
            },
        )
        .expect("seal the empty evidence role");
    let roster = preparation
        .finalize_content_pack(required)
        .expect("compact through the production finalizer");
    roster
        .validate(required)
        .expect("complete exact logical roster");
    assert_eq!(roster.packs.len(), MAX_SEALED_GENERATION_CONTENT_PACKS_V1);
    for pack in &parent.packs {
        let retained = roster
            .packs
            .iter()
            .find(|current| current.digest == pack.digest);
        if &pack.digest == folded {
            assert!(
                retained.is_none(),
                "the cheapest live extent must be folded"
            );
        } else {
            assert_eq!(
                retained,
                Some(pack),
                "every other physical pack must retain its exact parent identity and extents"
            );
        }
    }
    let written = roster
        .packs
        .iter()
        .find(|pack| !parent.packs.iter().any(|prior| prior.digest == pack.digest))
        .expect("the successor writes a new content pack");
    assert_eq!(
        written.extents.len(),
        2,
        "copy only the live and changed extents"
    );
    assert_eq!(written.size_bytes, expected_bytes.len() as u64);
    assert_eq!(
        written.digest,
        ManifestDigest::from_sha256_bytes(&Sha256::digest(expected_bytes))
            .expect("expected copied bytes digest")
    );
    let mut actual = Vec::new();
    preparation.pack_reader()(
        SealedGenerationSegmentReadV1::Whole {
            digest: &written.digest,
            size_bytes: written.size_bytes,
        },
        &mut actual,
    )
    .expect("read the actual newly written physical pack");
    assert_eq!(
        actual, expected_bytes,
        "compaction must preserve byte-exact extents"
    );
    roster
}

fn assert_compaction_copies_only_the_cheapest_live_extent(
    scheduler: &mut CodeIndexWorktreeSchedulerV1,
    memory: &mut MemorySealedPublicationStoreV1,
    parent: &SealedGenerationPackLayoutV1,
) {
    // Retain all extents in the digest-first pack, but only one small extent
    // in a larger, higher-digest pack. Both digest-first and physical-size
    // policies therefore copy more bytes than this actual successor needs.
    let packs = &parent.content_packs().packs;
    assert_eq!(packs.len(), MAX_SEALED_GENERATION_CONTENT_PACKS_V1);
    let (folded_index, folded) = packs
        .iter()
        .enumerate()
        .skip(1)
        .max_by_key(|(_, pack)| pack.size_bytes)
        .expect("a higher-digest inherited pack");
    let kept = folded
        .extents
        .iter()
        .filter(|extent| extent.size_bytes > 0)
        .min_by_key(|extent| (extent.size_bytes, &extent.digest))
        .expect("a real nonempty inherited extent");
    assert!(
        packs
            .iter()
            .enumerate()
            .any(|(index, pack)| index != folded_index && pack.size_bytes < folded.size_bytes),
        "physical-size order must disagree with the least live-byte cost"
    );
    assert!(
        packs
            .iter()
            .enumerate()
            .filter(|(index, _)| *index != folded_index)
            .all(|(_, pack)| pack.size_bytes > kept.size_bytes),
        "the selected live extent must cost less than every other inherited pack"
    );
    assert!(
        kept.size_bytes.saturating_mul(4) < packs[0].size_bytes,
        "the low-digest control must require substantial unchanged source reads"
    );
    let changed = b"new changed logical source for bounded compaction";
    let changed_digest =
        ManifestDigest::from_sha256_bytes(&Sha256::digest(changed)).expect("changed digest");
    assert!(parent.content_packs().locate(&changed_digest).is_none());
    let mut required = packs
        .iter()
        .enumerate()
        .flat_map(|(index, pack)| {
            pack.extents
                .iter()
                .filter(move |extent| index != folded_index || extent.digest == kept.digest)
        })
        .map(|extent| SealedGenerationSegmentIdentityV1 {
            digest: extent.digest.clone(),
            size_bytes: extent.size_bytes,
        })
        .collect::<Vec<_>>();
    required.push(SealedGenerationSegmentIdentityV1 {
        digest: changed_digest.clone(),
        size_bytes: changed.len() as u64,
    });
    required.sort_unstable_by(|left, right| left.digest.cmp(&right.digest));

    let generation = Arc::clone(
        &scheduler
            .latest_complete()
            .expect("decode the current parent")
            .generation,
    );
    let scope = generation.sealed_scope();
    let durable_parent = scheduler
        .publication
        .load_active(&scope)
        .expect("load the durable parent")
        .expect("durable parent exists");
    let mut kept_bytes = Vec::new();
    {
        let reader = durable_parent
            .begin_read_pass()
            .expect("pin real parent packs");
        parent
            .read(
                SealedGenerationSegmentReadV1::Whole {
                    digest: &kept.digest,
                    size_bytes: kept.size_bytes,
                },
                &mut kept_bytes,
                reader.as_ref(),
            )
            .expect("read the exact inherited extent");
    }
    assert_eq!(
        ManifestDigest::from_sha256_bytes(&Sha256::digest(&kept_bytes)).unwrap(),
        kept.digest
    );
    let expected_bytes = if kept.digest < changed_digest {
        [kept_bytes.as_slice(), changed.as_slice()].concat()
    } else {
        [changed.as_slice(), kept_bytes.as_slice()].concat()
    };
    let operation = scheduler
        .publication
        .resident_memory_authority()
        .expect("shared process memory authority")
        .begin_operation();
    let mut durable_preparation = scheduler
        .publication
        .prepare(
            &scope,
            Some(&generation.manifest().generation_id),
            &operation,
        )
        .expect("prepare real durable successor");
    durable_preparation
        .bind_parent(&durable_parent)
        .expect("bind the exact durable parent");
    let before = scheduler
        .publication
        .seal_existing_segment_bytes_read
        .load(std::sync::atomic::Ordering::Relaxed);
    let durable_roster = finalize_minimum_copy_compaction(
        &mut durable_preparation,
        &required,
        changed,
        parent.content_packs(),
        &folded.digest,
        &expected_bytes,
    );
    let copied = scheduler
        .publication
        .seal_existing_segment_bytes_read
        .load(std::sync::atomic::Ordering::Relaxed)
        - before;
    assert_eq!(
        copied, kept.size_bytes,
        "the actual inherited range reads must copy only the cheapest live bytes"
    );

    let memory_parent = memory
        .load_active(&scope)
        .expect("load the in-memory parent")
        .expect("in-memory parent exists");
    let mut memory_preparation = memory
        .prepare(
            &scope,
            Some(&generation.manifest().generation_id),
            &operation,
        )
        .expect("prepare real in-memory successor");
    memory_preparation
        .bind_parent(&memory_parent)
        .expect("bind the exact in-memory parent");
    let before = packs
        .iter()
        .map(|pack| memory.segment_reads(&pack.digest))
        .collect::<Vec<_>>();
    let memory_roster = finalize_minimum_copy_compaction(
        &mut memory_preparation,
        &required,
        changed,
        parent.content_packs(),
        &folded.digest,
        &expected_bytes,
    );
    assert_eq!(memory_roster, durable_roster);
    for (index, pack) in packs.iter().enumerate() {
        assert_eq!(
            memory.segment_reads(&pack.digest) - before[index],
            u64::from(index == folded_index),
            "in-memory assembly reads only the selected parent extent"
        );
    }
    durable_preparation
        .abort()
        .expect("discard the measured candidate");
    memory_preparation
        .abort()
        .expect("discard the in-memory candidate");
    assert_eq!(
        scheduler
            .publication
            .load_active(&scope)
            .unwrap()
            .unwrap()
            .manifest_bytes(),
        durable_parent.manifest_bytes(),
        "a measured, aborted candidate cannot replace the active publication"
    );
    assert_eq!(
        memory
            .load_active(&scope)
            .unwrap()
            .unwrap()
            .manifest_bytes(),
        memory_parent.manifest_bytes()
    );
}

#[test]
fn bounded_pack_compaction_copies_live_bytes_and_reclaims_obsolete_extents() {
    // Each newly written pack keeps three independently addressable files.
    // At the bound, every pack keeps one live file after deletion and edit.
    // Whichever pack has the lowest copy cost must lose its obsolete extents.
    let files = (0..MAX_SEALED_GENERATION_CONTENT_PACKS_V1 * 3)
        .map(|index| {
            (
                format!("src/item_{index:02}.rs"),
                format!("pub fn item_{index}() -> usize {{ 0 }}\n"),
            )
        })
        .collect::<Vec<_>>();
    let fixture_files = files
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let fixture = GitFixture::new(&fixture_files);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let mut memory = MemorySealedPublicationStoreV1::default();
    let active_manifest = || {
        let pointer = active_pointer(store.path());
        std::fs::read(
            store
                .path()
                .join("code-generations-v1")
                .join(pointer.generation_file),
        )
        .expect("active manifest")
    };
    published(
        scheduler
            .reconcile_now()
            .expect("publish the cold generation"),
    );
    mirror_compaction_generation(&mut scheduler, &mut memory);
    for batch in 0..MAX_SEALED_GENERATION_CONTENT_PACKS_V1 - 1 {
        let values = (0..(batch + 1) * 16)
            .map(|value| value.to_string())
            .collect::<Vec<_>>()
            .join(", ");
        let mut changed = Vec::new();
        for (index, (path, _)) in files.iter().enumerate().skip(batch * 3).take(3) {
            fixture.edit(
                path,
                &format!("pub fn item_{index}() -> usize {{ [{values}][0] }}\n"),
            );
            changed.push(PathBuf::from(path));
        }
        scheduler.notify_hook_paths(changed);
        published(
            scheduler
                .reconcile_now()
                .expect("publish disjoint file edits"),
        );
        mirror_compaction_generation(&mut scheduler, &mut memory);
        let layout = SealedGenerationPackLayoutV1::open(&active_manifest())
            .expect("canonical intermediate pack layout");
        assert_eq!(
            layout.content_packs().packs.len(),
            batch + 2,
            "each disjoint edit retains the earlier live packs and adds one"
        );
    }

    let parent_bytes = active_manifest();
    let parent_layout =
        SealedGenerationPackLayoutV1::open(&parent_bytes).expect("canonical parent layout");
    assert_compaction_copies_only_the_cheapest_live_extent(
        &mut scheduler,
        &mut memory,
        &parent_layout,
    );
    drop(memory);
    let parent_manifest: serde_json::Value =
        serde_json::from_slice(&parent_bytes).expect("parent manifest JSON");
    let parent_files = parent_manifest["generation"]["snapshot"]["files"]
        .as_array()
        .expect("parent snapshot files");
    let mut candidates = BTreeMap::<ManifestDigest, Vec<(String, ManifestDigest, u64)>>::new();
    for segment in parent_manifest["generation"]["file_segments"]
        .as_array()
        .expect("parent file segments")
    {
        let digest = ManifestDigest::new(segment["segment_digest"].as_str().expect("file digest"))
            .expect("file digest identity");
        let size_bytes = segment["segment_size_bytes"].as_u64().expect("file size");
        let resolved = parent_layout
            .resolve(SealedGenerationSegmentReadV1::Whole {
                digest: &digest,
                size_bytes,
            })
            .expect("current file resolves through its parent");
        let SealedGenerationSegmentReadV1::Range {
            digest: physical, ..
        } = resolved
        else {
            panic!("a file segment must resolve into a physical pack");
        };
        let key = usize::try_from(segment["file_key"].as_u64().expect("file key"))
            .expect("file key fits usize");
        candidates.entry(physical.clone()).or_default().push((
            parent_files[key]["logical_path"]
                .as_str()
                .expect("logical path")
                .to_owned(),
            digest,
            size_bytes,
        ));
    }
    assert_eq!(candidates.len(), parent_layout.content_packs().packs.len());
    let mut changed = Vec::new();
    for (index, files) in candidates.values().enumerate() {
        assert!(
            files.len() >= 3,
            "every compaction candidate must retain a live file after deletion and edit"
        );
        let (deleted_path, _, _) = &files[0];
        let (edited_path, _, _) = &files[1];
        fixture.remove(deleted_path);
        fixture.edit(
            edited_path,
            &format!("pub fn compacted_edit_{index}() -> usize {{ 2 }}\n"),
        );
        changed.extend([PathBuf::from(deleted_path), PathBuf::from(edited_path)]);
    }
    scheduler.notify_hook_paths(changed);
    let compacted = published(
        scheduler
            .reconcile_now()
            .expect("publish the bounded compaction with deletion and edit"),
    )
    .generation_id;
    let compacted_bytes = active_manifest();
    let compacted_layout =
        SealedGenerationPackLayoutV1::open(&compacted_bytes).expect("canonical compacted layout");
    assert_eq!(
        compacted_layout.content_packs().packs.len(),
        MAX_SEALED_GENERATION_CONTENT_PACKS_V1
    );
    let folded = parent_layout
        .content_packs()
        .packs
        .iter()
        .filter(|pack| {
            !compacted_layout
                .content_packs()
                .packs
                .iter()
                .any(|current| current.digest == pack.digest)
        })
        .collect::<Vec<_>>();
    assert_eq!(
        folded.len(),
        1,
        "the overflowing successor folds exactly one pack"
    );
    let folded = folded[0];
    let files = candidates
        .get(&folded.digest)
        .expect("folded pack file roster");
    let (deleted_path, deleted_digest, deleted_size) = &files[0];
    let (edited_path, edited_digest, edited_size) = &files[1];
    let (carried_path, carried_digest, carried_size) = &files[2];
    for (digest, size_bytes) in [
        (deleted_digest, *deleted_size),
        (edited_digest, *edited_size),
    ] {
        assert!(
            compacted_layout.content_packs().locate(digest).is_none(),
            "compaction must not copy obsolete extent {digest} into its new pack"
        );
        assert!(
            compacted_layout
                .resolve(SealedGenerationSegmentReadV1::Whole { digest, size_bytes })
                .is_err(),
            "an obsolete extent must no longer be addressable after compaction"
        );
    }
    assert!(
        compacted_layout
            .resolve(SealedGenerationSegmentReadV1::Whole {
                digest: carried_digest,
                size_bytes: *carried_size,
            })
            .is_ok(),
        "the carried file must survive compaction of its physical pack"
    );
    let compacted_manifest: serde_json::Value =
        serde_json::from_slice(&compacted_bytes).expect("compacted manifest JSON");
    let current_paths = compacted_manifest["generation"]["snapshot"]["files"]
        .as_array()
        .expect("compacted snapshot files")
        .iter()
        .map(|file| file["logical_path"].as_str().expect("logical path"))
        .collect::<BTreeSet<_>>();
    assert!(!current_paths.contains(deleted_path.as_str()));
    assert!(current_paths.contains(edited_path.as_str()));
    assert!(current_paths.contains(carried_path.as_str()));

    let folded_path = store
        .path()
        .join("code-generation-segments-v1")
        .join(format!(
            "segment-{}.json",
            sha256_hex_suffix(folded.digest.as_str()).expect("physical pack digest")
        ));
    assert!(
        folded_path.is_file(),
        "superseded manifests still retain the old pack"
    );
    drop(scheduler);
    let report = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(20_000),
        None,
    )
    .expect("collect the superseded generations and folded pack");
    assert_ne!(report.deleted_generations.len(), 0);
    assert!(!folded_path.exists(), "the folded pack is no longer live");
    let reopened = opened_publication(&fixture, store.path());
    assert!(
        reopened
            .load_generation(&compacted)
            .expect("cold read verifies all compacted and inherited packs")
            .is_some(),
        "the compacted generation survives a cold reopen after retention"
    );
}

// Unix permits the same-length rewrite after binding that must invalidate an
// inode witness. Windows' retained immutable handles prevent that rewrite.
#[cfg(unix)]
#[test]
fn inherited_pack_corruption_before_binding_or_commit_cannot_publish() {
    #[derive(Clone, Copy, Debug)]
    enum CorruptionPoint {
        BeforeBinding,
        AfterBinding,
        AfterAuthentication,
    }

    let fixture = GitFixture::new(&[
        ("src/carried.rs", "pub fn carried() -> usize { 0 }\n"),
        ("src/edited.rs", "pub fn edited() -> usize { 0 }\n"),
    ]);
    let source_root = TempDir::new().expect("source store");
    let mut source = scheduler(
        &fixture,
        source_root.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(source.reconcile_now().expect("publish source parent"));
    let parent = source
        .latest_complete()
        .expect("decoded source parent")
        .generation;
    let target_root = TempDir::new().expect("target store");
    let mut target = opened_publication(&fixture, target_root.path());
    publish_generation(&mut target, &parent, None).expect("publish target parent");
    let sealed_parent = target
        .load_active(&parent.sealed_scope())
        .expect("load target parent metadata")
        .expect("target parent is active");
    let layout = SealedGenerationPackLayoutV1::open(sealed_parent.manifest_bytes())
        .expect("canonical parent layout");
    let pack = &layout.content_packs().packs[0];
    let pack_path = code_generation_segments_root(target_root.path()).join(format!(
        "segment-{}.json",
        sha256_hex_suffix(pack.digest.as_str()).expect("parent pack digest")
    ));
    let original_bytes = std::fs::read(&pack_path).expect("parent pack bytes");
    assert_ne!(original_bytes.len(), 0);
    let original_permissions = std::fs::metadata(&pack_path)
        .expect("parent metadata")
        .permissions();
    let mut writable_permissions = original_permissions.clone();
    #[allow(clippy::permissions_set_readonly_false)]
    writable_permissions.set_readonly(false);
    let mut corrupted_bytes = original_bytes.clone();
    corrupted_bytes[0] ^= 1;
    let corrupt_parent = || {
        std::fs::set_permissions(&pack_path, writable_permissions.clone())
            .expect("make fixture pack writable");
        std::fs::write(&pack_path, &corrupted_bytes).expect("corrupt the inherited pack");
        std::fs::set_permissions(&pack_path, original_permissions.clone())
            .expect("restore immutable fixture permissions");
    };
    let parent_pointer = std::fs::read(target_root.path().join("active-code-generation-v1.json"))
        .expect("exact parent pointer");

    fixture.edit("src/edited.rs", "pub fn edited() -> usize { 1 }\n");
    source.notify_hook_paths([PathBuf::from("src/edited.rs")]);
    published(source.reconcile_now().expect("publish source child"));
    let child = source
        .latest_complete()
        .expect("decoded source child")
        .generation;
    assert_eq!(
        child.manifest().parent_generation.as_ref(),
        Some(&parent.manifest().generation_id)
    );
    for point in [
        CorruptionPoint::BeforeBinding,
        CorruptionPoint::AfterBinding,
        CorruptionPoint::AfterAuthentication,
    ] {
        let operation = target
            .resident_memory_authority()
            .expect("canonical process authority")
            .begin_operation();
        let mut preparation = target
            .prepare(
                &child.sealed_scope(),
                Some(&parent.manifest().generation_id),
                &operation,
            )
            .expect("prepare the actual successor");
        if matches!(point, CorruptionPoint::BeforeBinding) {
            corrupt_parent();
        }
        preparation
            .bind_parent(&sealed_parent)
            .expect("bind the parent carrier");
        let publication = child
            .stage_publication(&mut preparation, &operation)
            .expect("stage the successor before final physical authentication");
        assert!(
            publication
                .pack_layout()
                .content_packs()
                .packs
                .iter()
                .any(|inherited| inherited.digest == pack.digest),
            "the child must reference the corruptible parent pack"
        );
        if matches!(point, CorruptionPoint::AfterAuthentication) {
            let writer =
                acquire_code_generation_store_lock(target_root.path()).expect("hold writer");
            assert!(matches!(
                target.commit(&mut preparation, &publication),
                Err(CodeIndexPublicationStoreErrorV1::StoreLockContended)
            ));
            drop(writer);
        }
        if !matches!(point, CorruptionPoint::BeforeBinding) {
            corrupt_parent();
        }
        let error = target
            .commit(&mut preparation, &publication)
            .expect_err("an observed inode is not proof that its bytes match the parent digest");
        assert!(
            matches!(
                error,
                CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_)
            ),
            "corruption at {point:?} must retain its typed refusal: {error:?}"
        );
        preparation.abort().expect("abort the refused successor");
        assert_eq!(
            std::fs::read(target_root.path().join("active-code-generation-v1.json"))
                .expect("parent pointer survives refusal"),
            parent_pointer,
            "corruption at {point:?} must not publish the child"
        );
        std::fs::set_permissions(&pack_path, writable_permissions.clone())
            .expect("repair fixture permissions");
        std::fs::write(&pack_path, &original_bytes).expect("repair fixture bytes");
        std::fs::set_permissions(&pack_path, original_permissions.clone())
            .expect("restore immutable fixture permissions");
    }
}

#[test]
fn sealed_replay_binding_resolves_an_exact_superseded_generation() {
    let fixture = GitFixture::new(RETAINED_REVISION_0);
    let store = TempDir::new().expect("store root");
    let generations = retention_generations(&fixture, store.path(), 2);
    let scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let pointer = scheduler
        .publication
        .read_publication_pointer()
        .expect("read publication pointer")
        .expect("published generation pointer");
    let superseded = &generations[0];
    assert_ne!(pointer.generation_id, superseded.as_str());
    let entry = pointer
        .generation_index
        .iter()
        .find(|entry| entry.generation_id == superseded.as_str())
        .expect("superseded generation remains pointer-addressable");

    let binding = scheduler
        .publication
        .sealed_replay_binding(superseded)
        .expect("bind the exact superseded sealed replay");

    assert_eq!(
        binding.sealed_state_digest.as_str(),
        entry.state_digest,
        "the replay binding must retain the requested generation's sealed identity",
    );

    let unknown = CodeGenerationId::new("generation.not-retained").expect("unknown generation");
    assert!(matches!(
        scheduler.publication.sealed_replay_binding(&unknown),
        Err(CodeIndexPublicationStoreErrorV1::Unavailable(message))
            if message.contains(unknown.as_str())
                && message.contains("not retained in the publication index")
    ));
}

/// The durable index bounds the pointer's own history, and a collection pass
/// bounds its batch; neither bound is the other's. One pass takes its whole
/// batch from the oldest end no matter which of those generations the index
/// still names, and every collected id leaves the index with them.
#[test]
fn one_bounded_pass_collects_clean_and_dirty_superseded_generations() {
    use tracedecay_code_index_retention::code_index_generations::{
        CodeGenerationRetentionModeV1, DurablePublicationPointerV1,
        MAX_CODE_GENERATION_RETENTION_BATCH_V1, MAX_DURABLE_GENERATION_INDEX_BYTES_V1,
        MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1, run_code_generation_retention,
    };

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_revision() -> usize { 0 }\n")]);
    let store = TempDir::new().expect("store root");
    let generations = retention_generations(
        &fixture,
        store.path(),
        MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1 + 3,
    );
    let pointer: DurablePublicationPointerV1 = serde_json::from_slice(
        &std::fs::read(store.path().join("active-code-generation-v1.json"))
            .expect("read bounded publication pointer"),
    )
    .expect("decode bounded publication pointer");

    assert!(pointer.generation_index_truncated);
    assert_eq!(
        pointer.generation_index.len(),
        MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1
    );
    assert!(
        pointer
            .generation_index
            .iter()
            .map(|entry| entry.size_bytes)
            .sum::<u64>()
            <= MAX_DURABLE_GENERATION_INDEX_BYTES_V1
    );
    assert!(
        pointer
            .generation_index
            .iter()
            .any(|entry| entry.source_reference.is_none()),
        "dirty snapshots must consume the same retained-history budget"
    );

    let report = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(50),
        None,
    )
    .expect("collect superseded generations in one bounded pass");
    let collected = report
        .deleted_generations
        .iter()
        .map(|generation| generation.generation_id.as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(collected.len(), MAX_CODE_GENERATION_RETENTION_BATCH_V1);

    let reopened = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let retained = generations
        .iter()
        .map(CodeGenerationId::as_str)
        .filter(|generation| !collected.contains(generation))
        .collect::<BTreeSet<_>>();
    for generation in &generations {
        assert_eq!(
            reopened
                .publication
                .load_generation(generation)
                .expect("read bounded generation")
                .is_some(),
            retained.contains(generation.as_str()),
            "one bounded pass collects its whole batch and nothing else"
        );
    }
    assert_eq!(
        std::fs::read_dir(store.path().join("code-generations-v1"))
            .expect("list retained generations")
            .count(),
        retained.len()
    );
    let rewritten: DurablePublicationPointerV1 = serde_json::from_slice(
        &std::fs::read(store.path().join("active-code-generation-v1.json"))
            .expect("read rewritten publication pointer"),
    )
    .expect("decode rewritten publication pointer");
    assert!(
        rewritten
            .generation_index
            .iter()
            .all(|entry| retained.contains(entry.generation_id.as_str())),
        "the durable index may never name a generation this pass unlinked"
    );
}

#[test]
fn code_generation_retention_dry_run_reports_without_deleting() {
    use tracedecay_code_index_retention::code_index_generations::{
        CodeGenerationRetentionModeV1, run_code_generation_retention,
    };

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_revision() -> usize { 0 }\n")]);
    let store = TempDir::new().expect("store root");
    let generations = retention_generations(&fixture, store.path(), 5);
    remove_historical_pointer_entries(store.path());

    let report = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::DryRun,
        UtcMicros(50),
        None,
    )
    .expect("plan retention");

    assert_eq!(report.plan.superseded_generations.len(), 4);
    assert_eq!(report.plan.collectable_generations.len(), 4);
    assert_eq!(
        report
            .plan
            .collectable_generations
            .iter()
            .map(|generation| generation.generation_id.clone())
            .collect::<BTreeSet<_>>(),
        generations[..4].iter().cloned().collect()
    );
    println!(
        "dry_run superseded_count={} superseded_bytes={} collectable_count={} collectable_bytes={} deleted_count={}",
        report.plan.superseded_generations.len(),
        report.plan.superseded_generation_bytes(),
        report.plan.collectable_generations.len(),
        report.plan.collectable_generation_bytes(),
        report.deleted_generations.len(),
    );
    assert_eq!(report.deleted_generations.len(), 0);
    assert!(report.receipt.is_none());
    assert!(
        store
            .path()
            .join("code-generations-v1")
            .join(&report.plan.collectable_generations[0].generation_file)
            .is_file()
    );
}

#[test]
fn code_generation_retention_never_sweeps_retained_readable_source() {
    use tracedecay_code_index_retention::code_index_generations::{
        CodeGenerationRetentionModeV1, run_code_generation_retention,
    };

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_revision() -> usize { 0 }\n")]);
    let store = TempDir::new().expect("store root");
    let generations = retention_generations(&fixture, store.path(), 6);
    remove_historical_pointer_entries(store.path());
    let retained_readable = BTreeSet::from([generations[0].clone()]);

    let report = run_code_generation_retention(
        store.path(),
        &retained_readable,
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(60),
        None,
    )
    .expect("apply retention");

    let retained_generation = report
        .plan
        .superseded_generations
        .iter()
        .find(|generation| generation.generation_id == generations[0])
        .expect("retained-readable generation was inventoried");
    assert!(
        store
            .path()
            .join("code-generations-v1")
            .join(&retained_generation.generation_file)
            .is_file(),
        "a generation named by retained_readable_sources must survive the sweep"
    );
    assert!(
        report
            .deleted_generations
            .iter()
            .all(|generation| generation.generation_id != generations[0])
    );
    assert_eq!(report.deleted_generations.len(), 4);
    assert_eq!(
        report
            .deleted_generations
            .iter()
            .map(|generation| generation.generation_id.clone())
            .collect::<BTreeSet<_>>(),
        generations[1..generations.len() - 1]
            .iter()
            .cloned()
            .collect()
    );
}

#[test]
fn code_generation_retention_emits_durable_reclaim_receipt() {
    use tracedecay_code_index_retention::code_index_generations::{
        CodeGenerationRetentionModeV1, run_code_generation_retention,
    };

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_revision() -> usize { 0 }\n")]);
    let store = TempDir::new().expect("store root");
    retention_generations(&fixture, store.path(), 5);
    remove_historical_pointer_entries(store.path());

    let report = run_code_generation_retention(
        store.path(),
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(70),
        None,
    )
    .expect("apply retention");

    let receipt = report.receipt.expect("applied reclaim receipt");
    assert_eq!(receipt.deleted_generations.len(), 4);
    assert_eq!(
        receipt.reclaimed_bytes,
        receipt
            .deleted_generations
            .iter()
            .map(|generation| generation.size_bytes)
            .sum::<u64>()
    );
    assert!(
        store
            .path()
            .join("code-generation-retention-receipts-v1")
            .join(format!("receipt-{}.json", receipt.receipt_digest))
            .is_file()
    );
    let remaining_generation_files = std::fs::read_dir(store.path().join("code-generations-v1"))
        .expect("generation directory")
        .filter(|entry| {
            entry
                .as_ref()
                .is_ok_and(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        })
        .count();
    assert_eq!(
        remaining_generation_files, 1,
        "only the active generation survives the reclaim"
    );
}

// --- Code-index scope-root reconciliation ----------------------------------
//
// Generation retention above operates inside one
// `code-index-v1/<sha256(canonical_project_root)>/` scope. These tests cover the
// pass that reconciles the *scopes themselves* against the live project roots,
// which is the only thing that can reach a scope whose root no longer exists.

#[test]
fn stranded_code_index_scope_is_collected_while_its_live_sibling_is_untouched() {
    use tracedecay_code_index_retention::code_index_generations::{
        CodeGenerationRetentionModeV1, DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
    };

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_revision() -> usize { 0 }\n")]);
    let code_index = TempDir::new().expect("code-index root");
    let live_root = fixture.path().to_path_buf();
    let deleted_worktree = fixture.path().join(".claude/worktrees/agent-deadbeef");

    let live_scope = seeded_scope(&fixture, code_index.path(), &live_root, 2);
    let stranded_scope = seeded_scope(&fixture, code_index.path(), &deleted_worktree, 2);
    let live_roots = BTreeSet::from([live_root]);

    let report = execute_proof_bound_scope_retention(
        code_index.path(),
        &live_roots,
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        CodeGenerationRetentionModeV1::Apply,
        unix_now_secs() + EIGHT_DAYS_SECS,
        UtcMicros(90),
    )
    .expect("reconcile code-index scope roots");

    assert_eq!(report.collected_scopes.len(), 1);
    assert_eq!(report.plan.live_scope_count, 1);
    assert!(
        !stranded_scope.exists(),
        "a scope whose canonical project root is gone must be collected"
    );
    assert!(
        live_scope.join("active-code-generation-v1.json").is_file(),
        "reconciliation must never touch a scope a live root names"
    );
    let receipt = report.receipt.expect("durable reconciliation receipt");
    assert!(receipt.reclaimed_bytes > 0);
    assert_eq!(
        receipt.reclaimed_bytes,
        report.plan.collectable_scope_bytes()
    );
    assert!(
        code_index
            .path()
            .join("code-index-scope-retention-receipts-v1")
            .join(format!("receipt-{}.json", receipt.receipt_digest))
            .is_file(),
        "collection must leave a durable receipt outside the collected scope"
    );
}

#[test]
fn code_index_scope_matching_a_live_worktree_is_never_collected() {
    use tracedecay_code_index_retention::code_index_generations::{
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS, ScopeRootAuthorityReceiptV1,
        ScopeRootLivenessProofV1, code_index_scope_hash,
        plan_scope_root_retention_with_liveness_proof,
    };

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_revision() -> usize { 0 }\n")]);
    let code_index = TempDir::new().expect("code-index root");
    let primary = fixture.path().to_path_buf();
    let linked_worktree = fixture.path().join(".claude/worktrees/agent-live");

    seeded_scope(&fixture, code_index.path(), &primary, 1);
    seeded_scope(&fixture, code_index.path(), &linked_worktree, 1);
    let live_roots = BTreeSet::from([primary, linked_worktree]);

    let proof = ScopeRootLivenessProofV1::new(
        live_roots
            .iter()
            .map(|root| code_index_scope_hash(root))
            .collect(),
        ScopeRootAuthorityReceiptV1 {
            revision: "git-fixture".to_owned(),
            terminal_count: 2,
            digest: format!("sha256:{}", "3".repeat(64)),
        },
    )
    .expect("valid liveness proof");
    let plan = plan_scope_root_retention_with_liveness_proof(
        code_index.path(),
        proof,
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        unix_now_secs() + EIGHT_DAYS_SECS,
    )
    .expect("plan scope reconciliation");

    assert_eq!(plan.live_scope_count, 2);
    assert_eq!(
        plan.stranded_scope_count(),
        0,
        "a linked worktree is a live canonical root, not a stranded scope"
    );
    assert_eq!(plan.stranded_scope_bytes(), 0);
}

#[test]
fn code_index_scope_with_a_pending_generation_journal_is_refused() {
    use tracedecay_code_index_retention::code_index_generations::{
        CodeGenerationRetentionModeV1, DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        StrandedScopeRefusalV1,
    };

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_revision() -> usize { 0 }\n")]);
    let code_index = TempDir::new().expect("code-index root");
    let live_root = fixture.path().to_path_buf();
    let deleted_worktree = fixture.path().join(".claude/worktrees/agent-interrupted");

    seeded_scope(&fixture, code_index.path(), &live_root, 1);
    let stranded_scope = seeded_scope(&fixture, code_index.path(), &deleted_worktree, 2);
    // An unfinished generation-retention journal inside the scope. Recovering it
    // belongs to that scope's own owner; collecting the scope would destroy the
    // evidence recovery needs.
    std::fs::write(
        stranded_scope.join(".code-generation-retention-transaction-v1.json"),
        b"{}",
    )
    .expect("seed pending generation journal");
    let live_roots = BTreeSet::from([live_root]);

    let report = execute_proof_bound_scope_retention(
        code_index.path(),
        &live_roots,
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        CodeGenerationRetentionModeV1::Apply,
        unix_now_secs() + EIGHT_DAYS_SECS,
        UtcMicros(91),
    )
    .expect("reconcile code-index scope roots");

    assert_eq!(report.collected_scopes.len(), 0);
    assert!(report.receipt.is_none());
    assert_eq!(report.plan.collectable_scopes.len(), 0);
    assert_eq!(report.plan.refused_scopes.len(), 1);
    assert_eq!(
        report.plan.refused_scopes[0].refusal,
        StrandedScopeRefusalV1::PendingGenerationRetention
    );
    assert!(
        stranded_scope
            .join("active-code-generation-v1.json")
            .is_file(),
        "a scope mid-transaction must survive reconciliation untouched"
    );
    assert!(
        report.plan.stranded_scope_bytes() > 0,
        "a refused scope is still unreachable storage and must be reported"
    );
}

#[test]
fn freshly_stranded_code_index_scope_is_retained_until_the_age_gate_passes() {
    use tracedecay_code_index_retention::code_index_generations::{
        CodeGenerationRetentionModeV1, DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
    };

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_revision() -> usize { 0 }\n")]);
    let code_index = TempDir::new().expect("code-index root");
    let live_root = fixture.path().to_path_buf();
    let just_removed = fixture.path().join(".claude/worktrees/agent-just-removed");

    seeded_scope(&fixture, code_index.path(), &live_root, 1);
    let stranded_scope = seeded_scope(&fixture, code_index.path(), &just_removed, 1);
    let live_roots = BTreeSet::from([live_root]);

    let report = execute_proof_bound_scope_retention(
        code_index.path(),
        &live_roots,
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        CodeGenerationRetentionModeV1::Apply,
        unix_now_secs(),
        UtcMicros(92),
    )
    .expect("reconcile code-index scope roots");

    assert_eq!(report.collected_scopes.len(), 0);
    assert_eq!(report.plan.retained_immature_scopes.len(), 1);
    assert!(
        stranded_scope.exists(),
        "a scope stranded moments ago may still belong to a worktree being moved"
    );
    assert_eq!(
        report.plan.stranded_scope_count(),
        1,
        "immaturity delays collection; it never hides the bytes"
    );
}

#[test]
fn scope_reconciliation_refuses_to_collect_without_a_proven_live_root_set() {
    use tracedecay_code_index_retention::code_index_generations::{
        CodeGenerationRetentionModeV1, DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        ScopeRootAuthorityReceiptV1, ScopeRootLivenessProofV1,
    };

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_revision() -> usize { 0 }\n")]);
    let code_index = TempDir::new().expect("code-index root");
    let scope = seeded_scope(&fixture, code_index.path(), fixture.path(), 2);
    let unproven = BTreeSet::new();

    // "The registry could not be read" and "this profile has no live roots" are
    // indistinguishable at this layer, and one of those readings deletes the
    // whole store. The planner refuses rather than choosing.
    let proof = ScopeRootLivenessProofV1::new(
        BTreeSet::new(),
        ScopeRootAuthorityReceiptV1 {
            revision: "git-fixture".to_owned(),
            terminal_count: 0,
            digest: format!("sha256:{}", "4".repeat(64)),
        },
    );
    let applied = execute_proof_bound_scope_retention(
        code_index.path(),
        &unproven,
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        CodeGenerationRetentionModeV1::Apply,
        unix_now_secs() + EIGHT_DAYS_SECS,
        UtcMicros(93),
    );

    assert!(proof.is_err());
    assert!(applied.is_err());
    assert!(
        scope.join("active-code-generation-v1.json").is_file(),
        "an empty live-root set must never mean every scope is stranded"
    );
}

/// The retention census must stay reachable on stores whose generations are
/// individually larger than any byte budget worth calling cheap. Directory
/// entries are what the census costs; bytes are not.
#[test]
fn oversized_generations_still_produce_a_complete_retention_finding() {
    use tracedecay_code_index_retention::code_index_generations::{
        GenerationDigestVerificationV1, plan_code_generation_retention_with_verification,
    };
    use tracedecay_contracts::doctor::DoctorCoverageCompletenessV1;
    use tracedecay_contracts::storage::{
        CodeGenerationRetentionRecordV1, StorageByteSizeV1, StoreKeyV1,
        code_generation_retention_finding,
    };

    const ONE_GIB: u64 = 1024 * 1024 * 1024;

    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn retained_revision() -> usize { 0 }\n")]);
    let store = TempDir::new().expect("store root");
    retention_generations(&fixture, store.path(), 4);
    // Sparse growth: the manifest prefix each generation is read through is
    // untouched, only the on-disk size a byte budget would have measured.
    for entry in std::fs::read_dir(store.path().join("code-generations-v1"))
        .expect("list sealed generations")
    {
        let entry = entry.expect("sealed generation entry");
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(entry.path())
            .expect("open sealed generation");
        file.set_len(ONE_GIB).expect("grow sealed generation");
    }
    let pointer_path = store.path().join("active-code-generation-v1.json");
    let mut pointer: tracedecay_code_index_retention::code_index_generations::DurablePublicationPointerV1 =
        serde_json::from_slice(&std::fs::read(&pointer_path).expect("read publication pointer"))
            .expect("decode publication pointer");
    // The pointer's index is a referential-integrity check the census still
    // validates, so each entry's recorded size must match its sparsely grown
    // file even though membership no longer holds a generation live.
    for entry in &mut pointer.generation_index {
        entry.size_bytes = ONE_GIB;
    }
    pointer.generation_index_digest =
        tracedecay_code_index_retention::code_index_generations::durable_generation_index_digest(
            &pointer.generation_index,
            pointer.generation_index_truncated,
        )
        .expect("digest sparse publication index");
    std::fs::write(
        pointer_path,
        serde_json::to_vec(&pointer).expect("encode sparse publication pointer"),
    )
    .expect("write sparse publication pointer");

    let plan = plan_code_generation_retention_with_verification(
        store.path(),
        &BTreeSet::new(),
        GenerationDigestVerificationV1::MetadataOnly,
    )
    .expect("metadata-only census must not depend on re-hashing gigabytes");

    assert_eq!(plan.superseded_generations.len(), 3);
    assert_eq!(plan.collectable_generations.len(), 3);
    assert!(
        plan.superseded_generation_bytes() >= 3 * ONE_GIB,
        "the census must report the real footprint, not a budgeted subset"
    );
    assert!(
        plan.collectable_generation_bytes() >= 3 * ONE_GIB,
        "the backlog the finding reports is the real footprint too"
    );

    let record = CodeGenerationRetentionRecordV1 {
        store: StoreKeyV1::new("code-index-v1").expect("valid store key"),
        superseded_generation_count: plan.superseded_generations.len() as u64,
        superseded_generation_bytes: StorageByteSizeV1(plan.superseded_generation_bytes()),
        collectable_generation_count: plan.collectable_generations.len() as u64,
        collectable_generation_bytes: StorageByteSizeV1(plan.collectable_generation_bytes()),
        stranded_scope_count: 0,
        stranded_scope_bytes: StorageByteSizeV1(0),
        superseded_sealed_generation_count: 0,
        superseded_sealed_generation_bytes: StorageByteSizeV1::ZERO,
        abandoned_sealed_staging_count: 0,
        abandoned_sealed_staging_bytes: StorageByteSizeV1::ZERO,
        sealed_head_generation_bytes: StorageByteSizeV1::ZERO,
        live_graph_container_bytes: StorageByteSizeV1::ZERO,
        deferred_native_retirement_count: 0,
    };
    let finding =
        code_generation_retention_finding(&record, DoctorCoverageCompletenessV1::Complete)
            .expect("the retention finding must be producible at this size");

    assert!(
        finding.finding().coverage().is_complete(),
        "a byte budget must not downgrade coverage the census actually achieved"
    );
    // Complete coverage of a real backlog, not health: pointer membership no
    // longer holds these three superseded generations live, so the finding a
    // complete census produces at this size is the backlog itself.
    assert_eq!(
        finding.finding().state(),
        tracedecay_contracts::doctor::DoctorEvidenceStateV1::Stale
    );
}

#[test]
fn restart_rejects_corrupt_sealed_generation() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let store = TempDir::new().expect("store root");
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("initial publish"));
    }
    let pointer: DurablePublicationPointerV1 = serde_json::from_slice(
        &std::fs::read(store.path().join("active-code-generation-v1.json"))
            .expect("read active pointer"),
    )
    .expect("decode active pointer");
    let generation_path = store
        .path()
        .join("code-generations-v1")
        .join(pointer.generation_file);
    let mut bytes = std::fs::read(&generation_path).expect("read sealed generation");
    let middle = bytes.len() / 2;
    bytes[middle] ^= 0x01;
    std::fs::write(&generation_path, bytes).expect("corrupt sealed generation");

    let mut reopened = CodeIndexWorktreeSchedulerV1::open(
        test_project_id(),
        fixture.path(),
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    )
    .expect("foreground open defers sealed validation");
    assert_eq!(
        reopened.sealed_decode_count(),
        0,
        "foreground open must not inspect corrupt sealed bytes"
    );
    assert!(
        reopened.activate_or_reconcile().is_err(),
        "retained activation must reject corrupt sealed state"
    );
    assert!(
        reopened.latest_complete_already_decoded().is_none(),
        "corrupt sealed state never becomes serving state"
    );
}

#[derive(Debug, PartialEq, Eq)]
enum RestartDecodeStatusV1 {
    Abstained,
    Decoded,
}

#[derive(Debug, PartialEq, Eq)]
enum RestartIdentityStatusV1 {
    NotReached,
    Matched,
    Mismatched,
}

#[derive(Debug, PartialEq, Eq)]
struct RestartDecodeCensusV1 {
    partitioned: RestartDecodeStatusV1,
    sanitizer: RestartIdentityStatusV1,
    pointer: RestartIdentityStatusV1,
}

fn restart_decode_census(
    store: &Path,
    pointer: &DurablePublicationPointerV1,
) -> RestartDecodeCensusV1 {
    let generation_path = store
        .join("code-generations-v1")
        .join(&pointer.generation_file);
    let generation_bytes = std::fs::read(&generation_path).expect("read generation manifest");
    let segments = code_generation_segments_root(store);
    let partitioned = CodeIndexPublishedGenerationV1::decode_partitioned_sealed(
        &generation_bytes,
        &SharedDecodedContentPoolV1::default(),
        |request, buffer| {
            let (digest, size, offset, length) = match request {
                SealedGenerationSegmentReadV1::Whole { digest, size_bytes } => {
                    (digest, size_bytes, 0, size_bytes)
                }
                SealedGenerationSegmentReadV1::Range {
                    digest,
                    size_bytes,
                    offset,
                    length,
                } => (digest, size_bytes, offset, length),
            };
            let digest = sha256_hex_suffix(digest.as_str()).ok_or_else(|| {
                CodeIndexProductionErrorV1::Contract(
                    "restart census segment digest is not canonical".to_owned(),
                )
            })?;
            let path = segments.join(format!("segment-{digest}.json"));
            let mut file = File::open(path).map_err(|error| {
                CodeIndexProductionErrorV1::Contract(format!(
                    "restart census segment open failed: {error}"
                ))
            })?;
            if file
                .metadata()
                .map_err(|error| {
                    CodeIndexProductionErrorV1::Contract(format!(
                        "restart census segment metadata failed: {error}"
                    ))
                })?
                .len()
                != size
            {
                return Err(CodeIndexProductionErrorV1::Contract(
                    "restart census segment size does not match its manifest".to_owned(),
                ));
            }
            let length = usize::try_from(length).map_err(|error| {
                CodeIndexProductionErrorV1::Contract(format!(
                    "restart census segment length is invalid: {error}"
                ))
            })?;
            buffer.resize(length, 0);
            file.seek(SeekFrom::Start(offset))
                .and_then(|_| file.read_exact(buffer))
                .map_err(|error| {
                    CodeIndexProductionErrorV1::Contract(format!(
                        "restart census segment read failed: {error}"
                    ))
                })
        },
        // This diagnostic census isolates codec and durable identity checks.
        &mut |_| Ok(()),
    );
    let generation = match partitioned {
        Ok(generation) => generation,
        Err(CodeIndexProductionErrorV1::SupersededSealedGenerationRevision(_)) => {
            return RestartDecodeCensusV1 {
                partitioned: RestartDecodeStatusV1::Abstained,
                sanitizer: RestartIdentityStatusV1::NotReached,
                pointer: RestartIdentityStatusV1::NotReached,
            };
        }
        Err(error) => panic!("partitioned restart census failed: {error}"),
    };
    let sanitizer = if generation.manifest().sanitizer_revision.as_str()
        == tracedecay_privacy::CODE_SOURCE_SANITIZER_VERSION_V1
    {
        RestartIdentityStatusV1::Matched
    } else {
        RestartIdentityStatusV1::Mismatched
    };
    let pointer_matches = generation.manifest().generation_id.as_str() == pointer.generation_id
        && generation.snapshot().content_identity.as_str() == pointer.snapshot_content_identity
        && generation.projection().publication_digest().as_str() == pointer.publication_digest
        && generation.manifest().seal.sealed_at.0 == pointer.sealed_at_micros;
    RestartDecodeCensusV1 {
        partitioned: RestartDecodeStatusV1::Decoded,
        sanitizer,
        pointer: if pointer_matches {
            RestartIdentityStatusV1::Matched
        } else {
            RestartIdentityStatusV1::Mismatched
        },
    }
}

#[test]
fn restart_decode_census_reaches_partitioned_decode_and_matches_durable_identity() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let store = TempDir::new().expect("store root");
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("initial publish"));
    }
    let pointer: DurablePublicationPointerV1 = serde_json::from_slice(
        &std::fs::read(store.path().join("active-code-generation-v1.json"))
            .expect("read active pointer"),
    )
    .expect("decode active pointer");

    assert_eq!(
        restart_decode_census(store.path(), &pointer),
        RestartDecodeCensusV1 {
            partitioned: RestartDecodeStatusV1::Decoded,
            sanitizer: RestartIdentityStatusV1::Matched,
            pointer: RestartIdentityStatusV1::Matched,
        },
        "shared premise: a current partitioned generation must decode and reach exact sanitizer and pointer checks"
    );
}

/// A restart activates the retained generation from its authenticated
/// manifest alone; the segment digests are proven when a reader first
/// decodes them, so a corrupt segment never becomes serving state.
#[test]
fn restart_never_serves_a_corrupt_partitioned_file_segment() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let store = TempDir::new().expect("store root");
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("initial publish"));
    }
    let pointer: DurablePublicationPointerV1 = serde_json::from_slice(
        &std::fs::read(store.path().join("active-code-generation-v1.json"))
            .expect("read active pointer"),
    )
    .expect("decode active pointer");
    let manifest: serde_json::Value = serde_json::from_slice(
        &std::fs::read(
            store
                .path()
                .join("code-generations-v1")
                .join(pointer.generation_file),
        )
        .expect("read generation manifest"),
    )
    .expect("decode generation manifest");
    let logical_digest = manifest["generation"]["file_segments"][0]["segment_digest"]
        .as_str()
        .expect("file segment digest");
    let (pack, extent) = manifest["generation"]["content_packs"]["packs"]
        .as_array()
        .expect("content pack roster")
        .iter()
        .find_map(|pack| {
            pack["extents"]
                .as_array()
                .expect("content extent roster")
                .iter()
                .find(|extent| extent["digest"].as_str() == Some(logical_digest))
                .map(|extent| (pack, extent))
        })
        .expect("the file is covered by the canonical roster");
    let offset =
        usize::try_from(extent["offset"].as_u64().expect("extent offset")).expect("offset");
    let length =
        usize::try_from(extent["size_bytes"].as_u64().expect("extent length")).expect("length");
    assert!(length > 0);
    let segment_digest = pack["digest"]
        .as_str()
        .and_then(sha256_hex_suffix)
        .expect("content pack digest");
    let segment_path = store
        .path()
        .join("code-generation-segments-v1")
        .join(format!("segment-{segment_digest}.json"));
    let mut bytes = std::fs::read(&segment_path).expect("read content pack");
    bytes[offset + length / 2] ^= 0x01;
    std::fs::write(&segment_path, bytes).expect("corrupt file segment");

    let mut reopened = CodeIndexWorktreeSchedulerV1::open(
        test_project_id(),
        fixture.path(),
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    )
    .expect("foreground open defers segment validation");
    reopened
        .activate_or_reconcile()
        .expect("retained activation reads only the sealed manifest");
    let decode = reopened.publication.load_active_shared();
    assert!(
        matches!(
            decode,
            Err(CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_))
        ),
        "the first decode must refuse the corrupt file segment: {decode:?}"
    );
    assert!(
        reopened.latest_complete().is_none(),
        "a generation with a corrupt segment never becomes serving state"
    );
}

#[test]
fn durable_publication_writes_partitioned_manifest_and_reuses_immutable_targets() {
    let fixture =
        GitFixture::new(&[("src/lib.rs", "pub fn streamed_publication() -> u32 { 1 }\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("initial publish"));
    let latest = scheduler
        .latest_complete()
        .expect("published generation decodes");
    let pointer_path = store.path().join("active-code-generation-v1.json");
    let pointer: DurablePublicationPointerV1 =
        serde_json::from_slice(&std::fs::read(&pointer_path).expect("read active pointer"))
            .expect("decode active pointer");
    let generation_path = store
        .path()
        .join("code-generations-v1")
        .join(&pointer.generation_file);
    let canonical = std::fs::read(&generation_path).expect("read generation manifest");
    let manifest: serde_json::Value =
        serde_json::from_slice(&canonical).expect("decode generation manifest");
    assert_eq!(
        manifest["generation"]["format_revision"], SEALED_GENERATION_FORMAT_REVISION_V1,
        "durable publication must emit the partitioned format"
    );
    assert_eq!(
        manifest["generation"]["file_segments"]
            .as_array()
            .expect("partitioned file segments")
            .len(),
        1
    );
    let segment_count = std::fs::read_dir(store.path().join("code-generation-segments-v1"))
        .expect("read segment directory")
        .count();

    let active_generation = latest.generation.manifest().generation_id.clone();
    let mut reopened = opened_publication(&fixture, store.path());
    publish_generation(&mut reopened, &latest.generation, Some(&active_generation))
        .expect("identical immutable generation republishes");
    assert_eq!(
        reopened
            .seal_evidence_durable_transaction_count
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "an identical evidence pack retry must not repeat a durability transaction"
    );

    assert_eq!(
        std::fs::read(&generation_path).expect("read republished generation"),
        canonical,
        "an existing content-addressed manifest must remain byte exact"
    );
    assert_eq!(
        std::fs::read_dir(store.path().join("code-generation-segments-v1"))
            .expect("read segment directory")
            .count(),
        segment_count,
        "identical republication must not duplicate content-addressed segments"
    );
    assert!(
        std::fs::read_dir(store.path().join("code-generations-v1"))
            .expect("read generation directory")
            .all(|entry| {
                !entry
                    .expect("generation directory entry")
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".generation-publication.")
            }),
        "successful publication must not retain a streamed temporary file"
    );
}

#[test]
fn restart_rejects_pointer_generation_mismatch() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let store = TempDir::new().expect("store root");
    {
        let mut scheduler = scheduler(
            &fixture,
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("initial publish"));
    }
    let pointer_path = store.path().join("active-code-generation-v1.json");
    let mut pointer: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&pointer_path).expect("read active pointer"))
            .expect("decode active pointer");
    pointer["generation_id"] = serde_json::Value::String("generation.mismatched".to_owned());
    std::fs::write(
        &pointer_path,
        serde_json::to_vec(&pointer).expect("encode mismatched pointer"),
    )
    .expect("write mismatched pointer");

    let mut reopened = CodeIndexWorktreeSchedulerV1::open(
        test_project_id(),
        fixture.path(),
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    )
    .expect("foreground open defers sealed validation");
    assert!(
        reopened.activate_or_reconcile().is_err(),
        "pointer/generation mismatch must fail retained activation"
    );
    assert!(
        reopened.latest_complete_already_decoded().is_none(),
        "a mismatched pointer never becomes serving state"
    );
}

fn rewrite_active_generation_as_previous_revision(
    store: &Path,
    keeps_census: bool,
) -> DurablePublicationPointerV1 {
    let pointer_path = store.join("active-code-generation-v1.json");
    let mut pointer: DurablePublicationPointerV1 =
        serde_json::from_slice(&std::fs::read(&pointer_path).expect("read active pointer"))
            .expect("decode active pointer");
    let generations = store.join("code-generations-v1");
    let superseded = generations.join(&pointer.generation_file);
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&superseded).expect("read generation manifest"))
            .expect("decode generation manifest");
    let payload = manifest["generation"]
        .as_object_mut()
        .expect("generation payload");
    payload.insert(
        "format_revision".to_owned(),
        serde_json::json!(SEALED_GENERATION_FORMAT_REVISION_V1 - 1),
    );
    if !keeps_census {
        payload
            .remove("statistics")
            .expect("a published manifest carries a census to remove");
    }
    manifest["state_digest"] = serde_json::json!(format!(
        "sha256:{}",
        encode_lowercase_hex(&Sha256::digest(
            serde_json::to_vec(&manifest["generation"]).expect("retired payload bytes")
        ))
    ));

    let bytes = serde_json::to_vec(&manifest).expect("retired manifest bytes");
    let file_digest = format!("sha256:{}", encode_lowercase_hex(&Sha256::digest(&bytes)));
    let generation_file = format!(
        "generation-{}.json",
        file_digest
            .strip_prefix("sha256:")
            .expect("prefixed file digest")
    );
    std::fs::write(generations.join(&generation_file), &bytes).expect("write retired manifest");
    std::fs::remove_file(&superseded).expect("remove superseded manifest");

    for entry in &mut pointer.generation_index {
        if entry.generation_id == pointer.generation_id {
            entry.generation_file = generation_file.clone();
            entry.state_digest = file_digest.clone();
            entry.size_bytes = bytes.len() as u64;
        }
    }
    pointer.generation_file = generation_file;
    pointer.state_digest = file_digest;
    write_repaired_pointer(&pointer_path, &mut pointer);
    pointer
}

fn write_repaired_pointer(pointer_path: &Path, pointer: &mut DurablePublicationPointerV1) {
    pointer.generation_index_digest = durable_generation_index_digest(
        &pointer.generation_index,
        pointer.generation_index_truncated,
    )
    .expect("generation index digest");
    atomic_replace_fixture_pointer(
        pointer_path,
        &serde_json::to_vec(pointer).expect("encode pointer"),
    );
}

#[test]
fn retired_sealed_manifest_revision_is_rebuilt_and_logged() {
    for keeps_census in [true, false] {
        let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
        let store = TempDir::new().expect("store root");
        let retired_generation_id = {
            let mut scheduler = scheduler(
                &fixture,
                store.path().to_path_buf(),
                Arc::new(SharedCodeIndexBytePoolV1::default()),
            );
            published(scheduler.reconcile_now().expect("initial publish"));
            scheduler
                .latest_complete()
                .expect("published generation decodes")
                .generation
                .manifest()
                .generation_id
                .clone()
        };
        rewrite_active_generation_as_previous_revision(store.path(), keeps_census);

        let mut reopened = CodeIndexWorktreeSchedulerV1::open(
            test_project_id(),
            fixture.path(),
            store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        )
        .expect("foreground open defers sealed validation");
        let (outcome, log) = tracedecay_runtime_core::logging::capture_formatted_tracing(|| {
            reopened.activate_or_reconcile()
        });
        published(outcome.expect("a retired revision must rebuild, not fail activation"));
        let previous = SEALED_GENERATION_FORMAT_REVISION_V1 - 1;
        assert!(
            log.contains(&format!("sealed_format_revision={previous}")),
            "the rebuild must name the retired revision it refused (census={keeps_census}): {log}"
        );

        let rebuilt = reopened
            .latest_complete()
            .expect("the rebuilt generation serves");
        assert_ne!(
            rebuilt.generation.manifest().generation_id,
            retired_generation_id,
            "a retired generation is replaced, never re-served"
        );
        drop(rebuilt);

        let pointer: DurablePublicationPointerV1 = serde_json::from_slice(
            &std::fs::read(store.path().join("active-code-generation-v1.json"))
                .expect("read active pointer"),
        )
        .expect("decode active pointer");
        let manifest: serde_json::Value = serde_json::from_slice(
            &std::fs::read(
                store
                    .path()
                    .join("code-generations-v1")
                    .join(&pointer.generation_file),
            )
            .expect("read rebuilt manifest"),
        )
        .expect("decode rebuilt manifest");
        assert_eq!(
            manifest["generation"]["format_revision"],
            serde_json::json!(
                tracedecay_code_index::production::SEALED_GENERATION_FORMAT_REVISION_V1
            ),
            "the rebuild must converge on the revision this build writes"
        );
        assert!(
            manifest["generation"]["statistics"].is_object(),
            "the current revision carries its census as a required field"
        );
    }
}

#[test]
fn publication_over_an_undecodable_active_generation_refuses_a_moved_pointer() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let store = TempDir::new().expect("store root");
    let mut scheduler = scheduler(
        &fixture,
        store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(scheduler.reconcile_now().expect("initial publish"));
    let seeded = scheduler
        .latest_complete()
        .expect("published generation decodes")
        .generation;
    drop(scheduler);
    let observed = rewrite_active_generation_as_previous_revision(store.path(), true);

    let publication = opened_publication(&fixture, store.path());

    let pointer_path = store.path().join("active-code-generation-v1.json");
    type PointerMutation = fn(&mut DurablePublicationPointerV1);
    let mutations: [(&str, PointerMutation); 3] = [
        ("generation id", |pointer| {
            let moved = "generation.v1.moved-under-the-writer".to_owned();
            for entry in &mut pointer.generation_index {
                if entry.generation_id == pointer.generation_id {
                    entry.generation_id = moved.clone();
                }
            }
            pointer.generation_id = moved;
        }),
        ("state digest", |pointer| {
            let moved = format!("sha256:{}", "5".repeat(64));
            for entry in &mut pointer.generation_index {
                if entry.state_digest == pointer.state_digest {
                    entry.state_digest = moved.clone();
                }
            }
            pointer.state_digest = moved;
        }),
        ("generation file", |pointer| {
            let moved = format!("generation-{}.json", "6".repeat(64));
            for entry in &mut pointer.generation_index {
                if entry.generation_file == pointer.generation_file {
                    entry.generation_file = moved.clone();
                }
            }
            pointer.generation_file = moved;
        }),
    ];
    for (term, mutate) in mutations {
        let mut moved = observed.clone();
        mutate(&mut moved);
        assert_ne!(moved, observed, "the {term} mutation must move the pointer");
        write_repaired_pointer(&pointer_path, &mut moved);

        let mut refusing = publication.for_undecoded_active_rebuild(&observed);
        let error = publish_generation(&mut refusing, &seeded, None)
            .expect_err("a pointer that moved under the writer must refuse the publication");
        assert!(
            matches!(error, CodeIndexPublicationStoreErrorV1::CompareAndSwap),
            "a moved {term} reached the wrong refusal: {error}"
        );
        assert_eq!(
            serde_json::from_slice::<DurablePublicationPointerV1>(
                &std::fs::read(&pointer_path).expect("read active pointer")
            )
            .expect("decode active pointer"),
            moved,
            "a refused publication must leave the {term} it did not expect untouched"
        );
    }

    let mut restored = observed.clone();
    write_repaired_pointer(&pointer_path, &mut restored);
    let mut admitting = publication.for_undecoded_active_rebuild(&observed);
    publish_generation(&mut admitting, &seeded, None)
        .expect("the observed identity still admits the rebuild");
}

fn same_length_publication_pointer(
    generation_id: &str,
    digest_byte: u8,
) -> DurablePublicationPointerV1 {
    let digest = format!("sha256:{}", hex_byte(digest_byte));
    let entry = DurableGenerationIndexEntryV1 {
        generation_id: generation_id.to_owned(),
        snapshot_content_identity: digest.clone(),
        sealed_at_micros: 1,
        size_bytes: 1,
        segment_bytes: 0,
        generation_file: format!("generation-{}.json", hex_byte(digest_byte)),
        state_digest: digest.clone(),
        source_reference: None,
        source_revision: None,
        source_tree: None,
        cardinality: DurableGenerationCardinalityV1 {
            file_count: 0,
            chunk_count: 0,
            symbol_count: 0,
        },
        text_artifact: None,
    };
    let generation_index = vec![entry];
    DurablePublicationPointerV1 {
        generation_id: generation_id.to_owned(),
        snapshot_content_identity: digest.clone(),
        publication_digest: digest.clone(),
        sealed_at_micros: 1,
        generation_file: generation_index[0].generation_file.clone(),
        state_digest: digest,
        generation_index_truncated: false,
        generation_index_digest: durable_generation_index_digest(&generation_index, false)
            .expect("index digest"),
        generation_index,
    }
}

fn hex_byte(byte: u8) -> String {
    format!("{byte:02x}{}", "ab".repeat(31))
}

#[test]
fn publication_pointer_memo_follows_bytes_when_size_and_mtime_stay_put() {
    let store = TempDir::new().expect("store root");
    let project = TempDir::new().expect("project root");
    let publication = super::super::DaemonCodeIndexPublicationStoreV1::new(
        store.path(),
        project.path(),
        SanitizerRevision::new(tracedecay_privacy::CODE_SOURCE_SANITIZER_VERSION_V1)
            .expect("sanitizer revision"),
    )
    .expect("open publication store");
    let pointer_path = store.path().join("active-code-generation-v1.json");
    let first = same_length_publication_pointer("generation.memo-aaaa", 0x11);
    let second = same_length_publication_pointer("generation.memo-bbbb", 0x22);
    let first_bytes = serde_json::to_vec(&first).expect("encode first pointer");
    let second_bytes = serde_json::to_vec(&second).expect("encode second pointer");
    assert_eq!(
        first_bytes.len(),
        second_bytes.len(),
        "the replacement must not be distinguishable by size"
    );
    assert_ne!(first_bytes, second_bytes);
    std::fs::write(&pointer_path, &first_bytes).expect("write first pointer");
    let loaded = publication
        .read_publication_pointer()
        .expect("read first pointer")
        .expect("first pointer exists");
    assert_eq!(loaded.generation_id, first.generation_id);

    let mtime = std::fs::metadata(&pointer_path)
        .expect("pointer metadata")
        .modified()
        .expect("pointer mtime");
    // A legitimate publisher swaps a fresh inode, even when the new pointer
    // has exactly the old length and mtime. A same-inode overwrite is denied
    // separately below as corruption, not treated as a valid publication.
    let mut staged =
        tempfile::NamedTempFile::new_in(store.path()).expect("stage next publication pointer");
    std::io::Write::write_all(staged.as_file_mut(), &second_bytes)
        .expect("write next pointer bytes");
    staged
        .as_file()
        .set_modified(mtime)
        .expect("preserve prior pointer mtime");
    staged.as_file().sync_all().expect("sync next pointer");
    persist_fixture_pointer(staged, &pointer_path);
    let replaced = std::fs::metadata(&pointer_path).expect("replaced metadata");
    assert_eq!(replaced.len(), first_bytes.len() as u64);
    assert_eq!(replaced.modified().ok(), Some(mtime));

    let reread = publication
        .read_publication_pointer()
        .expect("reread pointer by content")
        .expect("replaced pointer exists");
    assert_eq!(
        reread.generation_id, second.generation_id,
        "equal size and mtime must not reuse the previous pointer"
    );

    // A second valid publisher may install a different inode holding the
    // same exact bytes. The first reader call must not surface a stale-memo
    // CAS or require an extra caller retry just to discover that publication.
    let mut repeated = tempfile::NamedTempFile::new_in(store.path())
        .expect("stage identical pointer on a fresh inode");
    std::io::Write::write_all(repeated.as_file_mut(), &second_bytes)
        .expect("write identical pointer bytes");
    repeated
        .as_file()
        .sync_all()
        .expect("sync repeated pointer");
    persist_fixture_pointer(repeated, &pointer_path);
    assert_eq!(
        publication
            .read_publication_pointer()
            .expect("load stable republished pointer in one call")
            .expect("republished pointer exists")
            .generation_id,
        second.generation_id
    );
    assert_eq!(
        publication
            .read_publication_pointer()
            .expect("cached republished pointer still authentic")
            .expect("cached pointer exists")
            .generation_id,
        second.generation_id
    );
    assert_eq!(
        std::fs::read(&pointer_path).expect("read actual repeated pointer bytes"),
        second_bytes
    );
}

#[cfg(unix)]
#[test]
fn pointer_memo_refuses_in_place_rewrite_even_when_size_and_mtime_match() {
    let store = TempDir::new().expect("isolated store");
    let project = TempDir::new().expect("isolated project");
    let publication = super::super::DaemonCodeIndexPublicationStoreV1::new(
        store.path(),
        project.path(),
        SanitizerRevision::new(tracedecay_privacy::CODE_SOURCE_SANITIZER_VERSION_V1)
            .expect("sanitizer revision"),
    )
    .expect("open publication store");
    let pointer_path = store.path().join("active-code-generation-v1.json");
    let first = same_length_publication_pointer("generation.inplace-a", 0x41);
    let second = same_length_publication_pointer("generation.inplace-b", 0x42);
    let first_bytes = serde_json::to_vec(&first).expect("encode original pointer");
    let second_bytes = serde_json::to_vec(&second).expect("encode mutated pointer");
    assert_eq!(
        first_bytes.len(),
        second_bytes.len(),
        "size cannot reveal mutation"
    );

    std::fs::write(&pointer_path, &first_bytes).expect("seed original pointer");
    assert_eq!(
        publication
            .read_publication_pointer()
            .expect("load original pointer")
            .expect("original pointer exists")
            .generation_id,
        first.generation_id
    );
    let before = std::fs::metadata(&pointer_path).expect("original metadata");
    std::fs::write(&pointer_path, &second_bytes).expect("mutate the pinned inode");
    let file = File::options()
        .write(true)
        .open(&pointer_path)
        .expect("open mutated pointer");
    file.set_modified(before.modified().expect("original mtime"))
        .expect("restore mtime");
    drop(file);
    let after = std::fs::metadata(&pointer_path).expect("mutated metadata");
    assert_eq!((before.dev(), before.ino()), (after.dev(), after.ino()));
    assert_eq!(before.len(), after.len());
    assert_eq!(before.modified().ok(), after.modified().ok());

    assert!(
        matches!(
            publication.read_publication_pointer(),
            Err(CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_))
        ),
        "a pinned pointer must refuse an in-place rewrite even when stat hints match"
    );
    assert_eq!(
        std::fs::read(&pointer_path).expect("inspect refused pointer"),
        second_bytes,
        "refusal must never overwrite foreign bytes"
    );

    atomic_replace_fixture_pointer(&pointer_path, &second_bytes);
    assert_eq!(
        publication
            .read_publication_pointer()
            .expect("read after real atomic replacement")
            .expect("replacement pointer exists")
            .generation_id,
        second.generation_id,
        "a fresh published inode must be readable after an in-place refusal"
    );
}

#[cfg(unix)]
#[test]
fn pointer_commit_refuses_existing_and_dangling_symlink_slots() {
    use std::os::unix::fs::symlink;

    for target_exists in [true, false] {
        let store = TempDir::new().expect("isolated publication store");
        let project = TempDir::new().expect("isolated project");
        let publication = super::super::DaemonCodeIndexPublicationStoreV1::new(
            store.path(),
            project.path(),
            SanitizerRevision::new(tracedecay_privacy::CODE_SOURCE_SANITIZER_VERSION_V1)
                .expect("sanitizer revision"),
        )
        .expect("open publication store");
        let pointer_path = store.path().join("active-code-generation-v1.json");
        let foreign_path = store.path().join("foreign-pointer.json");
        let observed = same_length_publication_pointer("generation.symlink-observed", 0x35);
        let replacement = same_length_publication_pointer("generation.symlink-replacement", 0x36);
        let observed_bytes = serde_json::to_vec(&observed).expect("encode observed pointer");
        let replacement_bytes =
            serde_json::to_vec(&replacement).expect("encode replacement pointer");
        if target_exists {
            std::fs::write(&foreign_path, &observed_bytes).expect("write foreign pointer");
        }
        symlink(&foreign_path, &pointer_path).expect("install symlinked pointer slot");
        let lock = acquire_code_generation_store_lock(store.path()).expect("exclusive store lock");
        let error = publication
            .commit_observed_pointer(
                &lock,
                target_exists.then_some(observed_bytes.as_slice()),
                &replacement,
                &replacement_bytes,
            )
            .expect_err("a symlink must never acquire pointer publication authority");
        assert!(
            matches!(
                error,
                CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_)
            ),
            "a symlinked pointer slot must be reset-required corruption: {error}"
        );
        assert_eq!(
            std::fs::read_link(&pointer_path).expect("link remains in place"),
            foreign_path,
            "refusal must not replace the symlink"
        );
        if target_exists {
            assert_eq!(
                std::fs::read(&foreign_path).expect("foreign pointer still exists"),
                observed_bytes,
                "refusal must not change the foreign pointer"
            );
        } else {
            assert!(
                !foreign_path.exists(),
                "refusal must not create the dangling symlink target"
            );
        }

        // The same exact-byte CAS must still work after the invalid entry
        // is replaced by an ordinary file under the existing store lock.
        std::fs::remove_file(&pointer_path).expect("remove symlink");
        std::fs::write(&pointer_path, &observed_bytes).expect("restore regular pointer");
        publication
            .commit_observed_pointer(
                &lock,
                Some(observed_bytes.as_slice()),
                &replacement,
                &replacement_bytes,
            )
            .expect("ordinary pointer slot preserves CAS publication");
        assert_eq!(
            std::fs::read(&pointer_path).expect("read published pointer"),
            replacement_bytes,
            "the successful publication must persist exact bytes"
        );
    }
}

#[cfg(windows)]
#[test]
fn pointer_commit_replaces_a_live_memo_and_preserves_its_old_reader() {
    const FILE_ATTRIBUTE_TEMPORARY: u32 = 0x100;

    let store = TempDir::new().expect("store root");
    let project = TempDir::new().expect("project root");
    let publication = super::super::DaemonCodeIndexPublicationStoreV1::new(
        store.path(),
        project.path(),
        SanitizerRevision::new(tracedecay_privacy::CODE_SOURCE_SANITIZER_VERSION_V1)
            .expect("sanitizer revision"),
    )
    .expect("open publication store");
    let pointer_path = store.path().join("active-code-generation-v1.json");
    let first = same_length_publication_pointer("generation.memo-aaaa", 0x41);
    let second = same_length_publication_pointer("generation.memo-bbbb", 0x42);
    let first_bytes = serde_json::to_vec(&first).expect("encode first pointer");
    let second_bytes = serde_json::to_vec(&second).expect("encode second pointer");
    let store_lock = acquire_code_generation_store_lock(store.path()).expect("store lock");

    publication
        .commit_observed_pointer(&store_lock, None, &first, &first_bytes)
        .expect("publish first pointer");
    assert_eq!(
        publication
            .read_publication_pointer()
            .expect("authenticate the first publication")
            .expect("first pointer exists")
            .generation_id,
        first.generation_id
    );
    let mut old_reader = File::open(&pointer_path).expect("retain the first published inode");
    publication
        .commit_observed_pointer(&store_lock, Some(&first_bytes), &second, &second_bytes)
        .expect("replace the pointer while its memo and reader remain live");
    assert_eq!(
        std::fs::metadata(&pointer_path)
            .expect("published pointer attributes")
            .file_attributes()
            & FILE_ATTRIBUTE_TEMPORARY,
        0,
        "publication must clear the temporary-file attribute"
    );

    let mut retained_bytes = Vec::new();
    old_reader
        .read_to_end(&mut retained_bytes)
        .expect("read the retained old inode");
    assert_eq!(retained_bytes, first_bytes);
    assert_eq!(
        std::fs::read(&pointer_path).expect("read the current published inode"),
        second_bytes
    );
    for _ in 0..2 {
        assert_eq!(
            publication
                .read_publication_pointer()
                .expect("authenticate the replacement memo")
                .expect("replacement pointer exists")
                .generation_id,
            second.generation_id
        );
    }

    let error = publication
        .commit_observed_pointer(&store_lock, Some(&first_bytes), &first, &first_bytes)
        .expect_err("the retired observation must not replace its successor");
    assert!(matches!(
        error,
        CodeIndexPublicationStoreErrorV1::CompareAndSwap
    ));
    assert_eq!(
        std::fs::read(&pointer_path).expect("current pointer survives stale CAS"),
        second_bytes
    );
    for entry in std::fs::read_dir(store.path()).expect("inspect publication staging") {
        let name = entry.expect("store entry").file_name();
        assert!(
            !name
                .to_string_lossy()
                .starts_with(".active-code-generation-"),
            "successful publication must consume its temporary name"
        );
    }
}

#[test]
fn stale_pointer_commit_does_not_replace_a_changed_active_pointer() {
    let store = TempDir::new().expect("store root");
    let project = TempDir::new().expect("project root");
    let publication = super::super::DaemonCodeIndexPublicationStoreV1::new(
        store.path(),
        project.path(),
        SanitizerRevision::new(tracedecay_privacy::CODE_SOURCE_SANITIZER_VERSION_V1)
            .expect("sanitizer revision"),
    )
    .expect("open publication store");
    let pointer_path = store.path().join("active-code-generation-v1.json");
    let observed = same_length_publication_pointer("generation.observed", 0x31);
    let observed_bytes = serde_json::to_vec(&observed).expect("encode observed pointer");
    let replacement = same_length_publication_pointer("generation.replacement", 0x32);
    let replacement_bytes = serde_json::to_vec(&replacement).expect("encode replacement pointer");
    std::fs::write(&pointer_path, &observed_bytes).expect("write observed pointer");
    let store_lock = acquire_code_generation_store_lock(store.path()).expect("store lock");

    publication
        .commit_observed_pointer(
            &store_lock,
            Some(&observed_bytes),
            &replacement,
            &replacement_bytes,
        )
        .expect("matching observation publishes");
    assert_eq!(
        std::fs::read(&pointer_path).expect("published pointer"),
        replacement_bytes
    );

    std::fs::write(&pointer_path, b"{").expect("truncate active pointer");
    let error = publication
        .commit_observed_pointer(
            &store_lock,
            Some(&replacement_bytes),
            &observed,
            &observed_bytes,
        )
        .expect_err("a stale observation must not publish");
    assert!(
        matches!(
            error,
            CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_)
        ),
        "corrupt pointer is a closed publication failure, not a rewrite: {error:?}"
    );
    assert_eq!(
        std::fs::read(&pointer_path).expect("faulted pointer remains"),
        b"{",
        "the truncated pointer must still be the file"
    );
}

struct ActiveSegmentDigests {
    files: BTreeSet<String>,
    content: Vec<String>,
    evidence: String,
}

fn active_segment_digests_by_kind(scope: &Path) -> ActiveSegmentDigests {
    let pointer: DurablePublicationPointerV1 = serde_json::from_slice(
        &std::fs::read(scope.join("active-code-generation-v1.json")).expect("active pointer"),
    )
    .expect("decode active pointer");
    let manifest = std::fs::read(
        scope
            .join("code-generations-v1")
            .join(&pointer.generation_file),
    )
    .expect("active manifest");
    let manifest: serde_json::Value =
        serde_json::from_slice(&manifest).expect("decode active manifest");
    let digest = |value: &serde_json::Value| {
        sha256_hex_suffix(value.as_str().expect("sha256 digest"))
            .expect("sha256 digest")
            .to_owned()
    };
    ActiveSegmentDigests {
        files: manifest["generation"]["file_segments"]
            .as_array()
            .expect("active file segments")
            .iter()
            .map(|segment| digest(&segment["segment_digest"]))
            .collect(),
        content: manifest["generation"]["content_packs"]["packs"]
            .as_array()
            .expect("content pack roster")
            .iter()
            .map(|pack| digest(&pack["digest"]))
            .collect(),
        evidence: digest(&manifest["generation"]["generation_evidence"]["segment_digest"]),
    }
}

/// Every physical payload role named by one scope's active manifest.
fn active_segment_digests(scope: &Path) -> Vec<String> {
    let packs = active_segment_digests_by_kind(scope);
    let mut all = packs.content;
    all.push(packs.evidence);
    all
}

fn segment_files(segments_root: &Path) -> BTreeSet<String> {
    std::fs::read_dir(segments_root)
        .expect("read shared segments")
        .map(|entry| {
            entry
                .expect("segment entry")
                .file_name()
                .into_string()
                .expect("UTF-8 segment name")
        })
        .filter_map(|name| {
            name.strip_prefix("segment-")
                .and_then(|name| name.strip_suffix(".json"))
                .map(str::to_owned)
        })
        .collect()
}

/// A primary checkout and a linked worktree of it, mounted as two scopes of
/// one project's `code-index-v1/`, both published at the same tree.
struct LinkedWorktreeScopesV1 {
    _first: GitFixture,
    _linked_root: TempDir,
    linked: PathBuf,
    _store: TempDir,
    code_index_root: PathBuf,
    first_scope: PathBuf,
    linked_scope: PathBuf,
}

fn publish_linked_worktree_scopes(files: &[(&str, &str)]) -> LinkedWorktreeScopesV1 {
    let first = GitFixture::new(files);
    let linked_root = TempDir::new_in(super::canonical_temp_root()).expect("linked root");
    let linked = linked_root.path().join("linked");
    super::git(
        first.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "linked",
            linked.to_str().expect("linked path"),
            "main",
        ],
    );
    let store = TempDir::new().expect("project store");
    let code_index_root = store.path().join("code-index-v1");
    std::fs::create_dir_all(&code_index_root).expect("project code-index root");
    let first_scope = scoped_code_index_store_root(&code_index_root, first.path());
    let linked_scope = scoped_code_index_store_root(&code_index_root, &linked);
    let registry = CodeIndexSchedulerRegistryV1::new(2);
    for (root, scope) in [
        (first.path(), &first_scope),
        (linked.as_path(), &linked_scope),
    ] {
        let mut scheduler = registry
            .open_worktree(test_project_id(), root, scope.clone())
            .expect("open worktree scheduler");
        published(scheduler.reconcile_now().expect("publish worktree"));
    }
    LinkedWorktreeScopesV1 {
        _first: first,
        _linked_root: linked_root,
        linked,
        _store: store,
        code_index_root,
        first_scope,
        linked_scope,
    }
}

/// Remove the linked worktree through Git and collect whatever scope the
/// production liveness proof no longer names, as scope reconciliation does.
fn remove_linked_worktree_and_collect_stranded_scopes(scopes: &LinkedWorktreeScopesV1) {
    super::git(
        scopes._first.path(),
        &[
            "worktree",
            "remove",
            "--force",
            scopes.linked.to_str().expect("linked path"),
        ],
    );
    let now = unix_now_secs();
    let proof = scope_root_liveness_proof(scopes._first.path(), &BTreeSet::new())
        .expect("liveness proof over the remaining worktrees");
    let plan = plan_scope_root_retention_with_liveness_proof(
        &scopes.code_index_root,
        proof.clone(),
        DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS,
        now,
    )
    .expect("plan scope collection");
    let report = execute_scope_root_retention(
        &scopes.code_index_root,
        plan,
        &proof,
        CodeGenerationRetentionModeV1::Apply,
        now,
        UtcMicros(now * 1_000_000),
    )
    .expect("collect the removed worktree's scope");
    assert_eq!(
        report
            .collected_scopes
            .iter()
            .map(|scope| scope.scope_hash.as_str())
            .collect::<Vec<_>>(),
        vec![
            scopes
                .linked_scope
                .file_name()
                .and_then(|name| name.to_str())
                .expect("scope hash")
        ],
        "only the removed worktree's scope is stranded, and without waiting out the age gate"
    );
}

#[test]
fn linked_worktrees_keep_logical_file_identity_with_two_pack_roles_per_generation() {
    // Several bodies per file: in memory they sort by worktree-specific
    // symbol occurrences, so the segment must not persist that order.
    let scopes = publish_linked_worktree_scopes(&[
        (
            "src/lib.rs",
            "pub fn alpha(value: u32) -> u32 { value + 1 }\n\
             pub fn beta(value: u32) -> u32 { value * 2 }\n\
             pub fn gamma(value: u32) -> u32 { value - 3 }\n\
             pub fn delta(value: u32) -> u32 { value / 4 }\n\
             pub fn epsilon(value: u32) -> u32 { value % 5 }\n\
             pub fn zeta(value: u32) -> u32 { value ^ 6 }\n\
             pub fn eta(value: u32) -> u32 { value | 7 }\n\
             pub fn theta(value: u32) -> u32 { value & 8 }\n",
        ),
        (
            "src/other.rs",
            "pub fn other(value: u32) -> u32 { value + 1 }\n",
        ),
    ]);
    let segments_root = scopes.code_index_root.join("code-generation-segments-v1");
    assert_eq!(
        code_generation_segments_root(&scopes.first_scope),
        segments_root
    );
    assert_eq!(
        code_generation_segments_root(&scopes.linked_scope),
        segments_root
    );
    for scope in [&scopes.first_scope, &scopes.linked_scope] {
        assert!(
            !scope.join("code-generation-segments-v1").exists(),
            "a worktree scope holds no segments of its own"
        );
    }

    let first = active_segment_digests_by_kind(&scopes.first_scope);
    let linked = active_segment_digests_by_kind(&scopes.linked_scope);
    assert_eq!(
        first.files, linked.files,
        "identical files seal to identical, worktree-independent segments"
    );
    assert!(
        !first.files.is_empty(),
        "the fixture must publish shared file segments"
    );
    assert_ne!(first.evidence, linked.evidence);
    let mut expected = BTreeSet::from([first.evidence, linked.evidence]);
    expected.extend(first.content);
    expected.extend(linked.content);
    assert_eq!(
        segment_files(&segments_root),
        expected,
        "each generation owns two self-contained roles; only whole identical packs deduplicate"
    );
}

#[test]
fn retiring_one_worktree_keeps_the_segments_its_sibling_still_names() {
    let scopes =
        publish_linked_worktree_scopes(&[("src/lib.rs", "pub fn shared() -> u32 { 7 }\n")]);
    // The linked worktree also seals a file the primary checkout does not.
    super::write(
        &scopes.linked,
        "src/only_linked.rs",
        "pub fn only_linked() {}\n",
    );
    super::git(&scopes.linked, &["add", "-A"]);
    super::git(&scopes.linked, &["commit", "-qm", "linked-only file"]);
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    let mut linked_scheduler = registry
        .open_worktree(
            test_project_id(),
            &scopes.linked,
            scopes.linked_scope.clone(),
        )
        .expect("reopen linked scheduler");
    linked_scheduler.notify_path(scopes.linked.join("src/only_linked.rs"));
    published(
        linked_scheduler
            .reconcile_now()
            .expect("publish linked-only file"),
    );
    drop(linked_scheduler);

    let segments_root = code_generation_segments_root(&scopes.first_scope);
    let first = active_segment_digests(&scopes.first_scope);
    let linked = active_segment_digests(&scopes.linked_scope);
    let retain = |scope: &Path| {
        run_code_generation_retention(
            scope,
            &BTreeSet::new(),
            CodeGenerationRetentionModeV1::Apply,
            UtcMicros(unix_now_secs() * 1_000_000),
            None,
        )
        .expect("retention over shared segments")
    };
    // The linked scope's superseded generation retires, and a sweep from
    // the primary scope must still mark everything the linked manifest names.
    retain(&scopes.linked_scope);
    retain(&scopes.first_scope);
    let present = segment_files(&segments_root);
    for digest in first.iter().chain(&linked) {
        assert!(
            present.contains(digest),
            "a sweep from one scope must keep what a sibling scope names"
        );
    }

    // Collecting the linked scope strands only what it alone named.
    remove_linked_worktree_and_collect_stranded_scopes(&scopes);
    assert!(!scopes.linked_scope.exists());
    retain(&scopes.first_scope);
    let present = segment_files(&segments_root);
    for digest in &first {
        assert!(
            present.contains(digest),
            "the primary scope keeps its segments"
        );
    }
    let linked_only = linked
        .iter()
        .filter(|digest| !first.contains(digest))
        .collect::<Vec<_>>();
    assert!(
        linked_only.len() >= 2,
        "the linked scope named its own content and evidence packs"
    );
    for digest in linked_only {
        assert!(
            !present.contains(digest),
            "a segment only the collected scope named is swept"
        );
    }
}

/// Serve one scope's text artifact to completion and return the descriptor
/// its active generation names.
fn serve_scope_text(
    worktree: &Path,
    scope: &Path,
) -> tracedecay_code_index_retention::code_index_generations::DurableCodeTextArtifactDescriptorV1 {
    serve_scope_text_with_hits(worktree, scope, "alpha").0
}

/// [`serve_scope_text`], plus the route-independent identity of every
/// lexical hit the served artifact returns for `term`.
fn serve_scope_text_with_hits(
    worktree: &Path,
    scope: &Path,
    term: &str,
) -> (
    tracedecay_code_index_retention::code_index_generations::DurableCodeTextArtifactDescriptorV1,
    Vec<String>,
) {
    let registry = CodeIndexSchedulerRegistryV1::new(1);
    let mut scheduler = registry
        .open_worktree(test_project_id(), worktree, scope.to_path_buf())
        .expect("open worktree scheduler");
    scheduler
        .reconcile_now()
        .expect("adopt published generation");
    let latest = scheduler.latest_complete().expect("published generation");
    let mut passes = 0_usize;
    while !latest
        .advance_text_serving(64)
        .expect("advance text-artifact build")
    {
        passes += 1;
        assert!(passes < 10_000, "the text-artifact build never completed");
    }
    let generation = latest.generation().manifest().generation_id.clone();
    let owners = latest.production_query_owners().expect("text query owners");
    let base = RetrievalRequest {
        principal: PrincipalId::new("principal.shared-artifact").expect("principal"),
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
            authorization_revision: AuthorizationRevision::new("authorization.shared.v1")
                .expect("authorization revision"),
            captured_at: UtcMicros(1),
        },
        profile_id: "profile.shared-artifact.v1"
            .to_owned()
            .try_into()
            .expect("profile"),
        budget: RetrievalBudget {
            max_candidates_per_lane: 16,
            max_fused_candidates: 16,
            max_hydrated_results: 16,
            max_hydration_bytes: 65_536,
            deadline_micros: None,
        },
    };
    let query_view = EphemeralSanitizedQueryViewV1::sanitize(
        term,
        SanitizerRevision::new("sanitizer.shared-artifact.v1").expect("sanitizer"),
        QueryNormalizationRevision::new("normalization.shared-artifact.v1").expect("normalization"),
    )
    .expect("query view");
    let RetrieverOutcome::Complete(batch) = owners
        .retrieve_lexical(&LexicalLaneRequest {
            query_view: &query_view,
            generation,
            whole_terms: std::borrow::Cow::Owned(vec![term.to_owned()]),
            explicit_terms: std::borrow::Cow::Owned(Vec::new()),
            subtokens: std::borrow::Cow::Owned(vec![term.to_owned()]),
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
            control: &super::ReadyRetrievalControlV1,
        })
        .expect("lexical retrieval")
    else {
        panic!("the served artifact must complete the lexical retrieval");
    };
    let mut hits = batch
        .evidence_by_occurrence
        .values()
        .map(|evidence| {
            format!(
                "{} {:?} {:?} {:?} {:?}",
                evidence.binding.occurrence.file,
                evidence.binding.occurrence.symbol,
                evidence.binding.occurrence.chunk,
                evidence.field_scores_micros,
                evidence.matched_whole_terms,
            )
        })
        .collect::<Vec<_>>();
    hits.sort();
    (active_text_descriptor(scope), hits)
}

fn active_pointer(scope: &Path) -> DurablePublicationPointerV1 {
    serde_json::from_slice(
        &std::fs::read(scope.join("active-code-generation-v1.json")).expect("read pointer"),
    )
    .expect("decode pointer")
}

fn active_text_descriptor(
    scope: &Path,
) -> tracedecay_code_index_retention::code_index_generations::DurableCodeTextArtifactDescriptorV1 {
    let pointer = active_pointer(scope);
    pointer
        .generation_index
        .iter()
        .find(|entry| entry.generation_id == pointer.generation_id)
        .and_then(|entry| entry.text_artifact.clone())
        .expect("active generation names a text artifact")
}

fn completed_text_artifacts(root: &Path) -> BTreeSet<String> {
    std::fs::read_dir(root)
        .expect("read text artifact root")
        .map(|entry| {
            entry
                .expect("artifact entry")
                .file_name()
                .into_string()
                .expect("utf-8")
        })
        .filter(|name| name.starts_with("text-artifact-") && name.ends_with(".bin"))
        .collect()
}

/// The content metadata an artifact stores, which lists its logical paths.
fn artifact_content_metadata(path: &Path) -> String {
    let metadata: Vec<u8> = rusqlite::Connection::open(path)
        .expect("open artifact")
        .query_row(
            "SELECT metadata FROM artifact_state WHERE singleton = 1",
            [],
            |row| row.get(0),
        )
        .expect("read artifact metadata");
    String::from_utf8(metadata).expect("utf-8 metadata")
}

const CLONE_FIXTURE_SOURCE: &str = "pub fn alpha(value: u32) -> u32 { let a = value + 1; let b = a * 2; let c = b - 3; let d = c / 4; a + b + c + d }\n\
     pub fn beta(input: u32) -> u32 { let a = input + 1; let b = a * 2; let c = b - 3; let d = c / 4; a + b + c + d }\n";

#[test]
fn linked_worktrees_that_index_identical_trees_share_one_text_artifact() {
    let scopes = publish_linked_worktree_scopes(&[
        ("src/lib.rs", CLONE_FIXTURE_SOURCE),
        (
            "src/other.rs",
            "pub fn other(value: u32) -> u32 { value + 1 }\n",
        ),
    ]);
    let (first, first_hits) =
        serve_scope_text_with_hits(scopes._first.path(), &scopes.first_scope, "alpha");
    assert!(
        code_text_artifact_staging_root(&scopes.first_scope).is_dir(),
        "the first worktree builds the artifact"
    );
    let (linked, linked_hits) =
        serve_scope_text_with_hits(&scopes.linked, &scopes.linked_scope, "alpha");
    assert!(
        !code_text_artifact_staging_root(&scopes.linked_scope).exists(),
        "a worktree sealing content a sibling already published adopts it without building"
    );
    assert_eq!(first.content_key, linked.content_key);
    assert_ne!(first_hits.len(), 0);
    assert_eq!(
        first_hits, linked_hits,
        "the adopted artifact serves identical results"
    );
    let shared_root = code_text_artifacts_root(&scopes.first_scope);
    assert_eq!(
        shared_root,
        scopes.code_index_root.join("code-text-artifacts-v1")
    );
    assert_eq!(code_text_artifacts_root(&scopes.linked_scope), shared_root);
    assert_ne!(
        first.generation_id, linked.generation_id,
        "each worktree seals its own generation"
    );
    assert_eq!(
        (
            &first.artifact_file,
            &first.artifact_digest,
            first.artifact_size_bytes
        ),
        (
            &linked.artifact_file,
            &linked.artifact_digest,
            linked.artifact_size_bytes
        ),
        "identical trees seal byte-identical text artifacts"
    );
    assert_eq!(
        completed_text_artifacts(&shared_root),
        BTreeSet::from([first.artifact_file.clone()]),
        "the project stores the shared artifact exactly once"
    );
    for scope in [&scopes.first_scope, &scopes.linked_scope] {
        assert!(
            !scope.join("code-text-artifacts-v1").exists(),
            "a worktree scope holds no completed artifact of its own"
        );
    }
}

#[test]
fn a_file_that_diverges_in_one_worktree_is_never_served_to_its_sibling() {
    let scopes = publish_linked_worktree_scopes(&[("src/lib.rs", CLONE_FIXTURE_SOURCE)]);
    super::write(
        &scopes.linked,
        "src/only_linked.rs",
        "pub fn only_linked() -> u32 { 7 }\n",
    );
    super::git(&scopes.linked, &["add", "-A"]);
    super::git(&scopes.linked, &["commit", "-qm", "linked-only file"]);
    {
        let registry = CodeIndexSchedulerRegistryV1::new(1);
        let mut linked_scheduler = registry
            .open_worktree(
                test_project_id(),
                &scopes.linked,
                scopes.linked_scope.clone(),
            )
            .expect("reopen linked scheduler");
        linked_scheduler.notify_path(scopes.linked.join("src/only_linked.rs"));
        published(
            linked_scheduler
                .reconcile_now()
                .expect("publish linked-only file"),
        );
    }
    let first = serve_scope_text(scopes._first.path(), &scopes.first_scope);
    let linked = serve_scope_text(&scopes.linked, &scopes.linked_scope);
    assert_ne!(first.content_key, linked.content_key);
    assert!(
        code_text_artifact_staging_root(&scopes.linked_scope).is_dir(),
        "one differing file forces the worktree to build its own artifact"
    );
    assert_ne!(
        first.artifact_digest, linked.artifact_digest,
        "diverged trees seal different artifacts"
    );
    let shared_root = code_text_artifacts_root(&scopes.first_scope);
    assert!(
        artifact_content_metadata(&shared_root.join(&linked.artifact_file))
            .contains("src/only_linked.rs")
    );
    assert!(
        !artifact_content_metadata(&shared_root.join(&first.artifact_file))
            .contains("src/only_linked.rs"),
        "the primary worktree's artifact carries none of its sibling's divergent file"
    );
}

#[test]
fn a_shared_artifact_that_fails_verification_is_rebuilt_not_adopted() {
    let scopes = publish_linked_worktree_scopes(&[("src/lib.rs", CLONE_FIXTURE_SOURCE)]);
    let first = serve_scope_text(scopes._first.path(), &scopes.first_scope);
    // The shared file keeps its name and size but no longer holds the bytes
    // its content address names.
    let shared = code_text_artifacts_root(&scopes.first_scope).join(&first.artifact_file);
    let mut bytes = std::fs::read(&shared).expect("read shared artifact");
    let last = bytes.len() - 1;
    bytes[last] ^= 0xff;
    std::fs::write(&shared, &bytes).expect("damage shared artifact");
    let linked = serve_scope_text(&scopes.linked, &scopes.linked_scope);
    assert!(
        code_text_artifact_staging_root(&scopes.linked_scope).is_dir(),
        "a key match that fails verification builds instead of adopting"
    );
    assert_eq!(linked.content_key, first.content_key);
    assert_eq!(linked.artifact_file, first.artifact_file);
    assert_eq!(
        Some(encode_lowercase_hex(&Sha256::digest(
            std::fs::read(&shared).expect("read rebuilt artifact")
        )))
        .as_deref(),
        sha256_hex_suffix(first.artifact_digest.as_str()),
        "the rebuild restores the bytes the content address names"
    );
}

#[test]
fn retiring_one_worktree_keeps_the_text_artifact_its_sibling_references() {
    let scopes = publish_linked_worktree_scopes(&[("src/lib.rs", CLONE_FIXTURE_SOURCE)]);
    let first = serve_scope_text(scopes._first.path(), &scopes.first_scope);
    let linked = serve_scope_text(&scopes.linked, &scopes.linked_scope);
    assert_eq!(first.artifact_file, linked.artifact_file);
    let shared = code_text_artifacts_root(&scopes.first_scope).join(&first.artifact_file);
    let retain = |scope: &Path| {
        run_code_generation_retention(
            scope,
            &BTreeSet::new(),
            CodeGenerationRetentionModeV1::Apply,
            UtcMicros(unix_now_secs() * 1_000_000),
            None,
        )
        .expect("retention over shared text artifacts")
    };
    let withdraw = |scope: &Path| {
        let lock = acquire_code_generation_store_lock(scope).expect("scope store lock");
        let pointer = active_pointer(scope);
        let descriptor = active_text_descriptor(scope);
        withdraw_verified_text_artifact_under_lock(&lock, &pointer, &descriptor)
            .expect("withdraw text artifact");
    };
    // A scope that stops naming the shared artifact must not collect it
    // while its sibling still does.
    withdraw(&scopes.first_scope);
    retain(&scopes.first_scope);
    assert!(
        shared.exists(),
        "retention from one scope keeps an artifact a sibling scope names"
    );
    // Removing the linked worktree collects its scope and leaves the artifact
    // unnamed.
    remove_linked_worktree_and_collect_stranded_scopes(&scopes);
    assert!(!scopes.linked_scope.exists());
    assert!(
        shared.exists(),
        "collecting a scope leaves shared files to retention"
    );
    retain(&scopes.first_scope);
    assert!(!shared.exists(), "an artifact no scope names is collected");
}

#[test]
fn a_sweep_never_collects_segments_a_publication_has_not_yet_named() {
    let fixture = GitFixture::new(&[
        ("src/a.rs", "pub fn a() -> u32 { 1 }\n"),
        ("src/b.rs", "pub fn b() -> u32 { 2 }\n"),
        ("src/c.rs", "pub fn c() -> u32 { 3 }\n"),
    ]);
    let source_store = TempDir::new().expect("source store root");
    let generation = {
        let mut scheduler = scheduler(
            &fixture,
            source_store.path().to_path_buf(),
            Arc::new(SharedCodeIndexBytePoolV1::default()),
        );
        published(scheduler.reconcile_now().expect("build generation"));
        Arc::clone(
            &scheduler
                .latest_complete()
                .expect("generation decodes")
                .generation,
        )
    };
    let project_store = TempDir::new().expect("project store");
    let code_index_root = project_store.path().join("code-index-v1");
    let target_scope = scoped_code_index_store_root(&code_index_root, fixture.path());
    // A sibling worktree scope of the same project whose maintenance pass
    // runs while the target publication is between segments and manifest.
    let sibling_scope = code_index_root.join("a".repeat(64));
    std::fs::create_dir_all(sibling_scope.join("code-generations-v1")).expect("sibling scope");
    std::fs::create_dir_all(&target_scope).expect("target scope");
    let sweeps = Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed_sweeps = Arc::clone(&sweeps);
    let observed_sibling = sibling_scope.clone();
    let publication_owner = opened_publication(&fixture, &target_scope);
    let mut publication = publication_owner
        .store
        .clone()
        .with_seal_segment_observer_for_test(Arc::new(move || {
            let outcome = run_code_generation_retention(
                &observed_sibling,
                &BTreeSet::new(),
                CodeGenerationRetentionModeV1::Apply,
                UtcMicros(1),
                None,
            )
            .map(|_| ());
            observed_sweeps
                .lock()
                .expect("sweep observations")
                .push(outcome);
        }));

    publish_generation(&mut publication, &generation, None)
        .expect("publish while sibling sweeps run");

    let sweeps = sweeps.lock().expect("sweep observations");
    assert_eq!(
        sweeps.len(),
        3,
        "one sibling sweep per written file segment"
    );
    assert!(
        sweeps.iter().all(|sweep| matches!(
            sweep,
            Err(CodeGenerationRetentionErrorV1::GenerationStoreBusy)
        )),
        "a sweep that saw unnamed segments must wait out the publication: {sweeps:?}"
    );
    let segments_root = code_generation_segments_root(&target_scope);
    let present = segment_files(&segments_root);
    for digest in active_segment_digests(&target_scope) {
        assert!(present.contains(&digest), "every named segment survived");
    }
    // With the manifest durable the same sweep runs and keeps everything.
    run_code_generation_retention(
        &sibling_scope,
        &BTreeSet::new(),
        CodeGenerationRetentionModeV1::Apply,
        UtcMicros(1),
        None,
    )
    .expect("sweep after publication");
    assert_eq!(segment_files(&segments_root), present);
}

#[test]
fn a_manifest_cannot_activate_another_preparations_private_segments() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let source_store = TempDir::new().expect("source store");
    let mut source = scheduler(
        &fixture,
        source_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(source.reconcile_now().expect("source publication"));
    let generation = source
        .latest_complete()
        .expect("decode canonical source")
        .generation;
    let target_store = TempDir::new().expect("target store");
    let mut target = scheduler(
        &fixture,
        target_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let scope = generation.sealed_scope();
    let operation = target
        .publication
        .resident_memory_authority()
        .expect("canonical resident authority")
        .begin_operation();
    let mut staged = target
        .publication
        .prepare(&scope, None, &operation)
        .expect("prepare A");
    let publication = generation
        .stage_publication(&mut staged, &operation)
        .expect("stage A");
    let reader = staged.segment_reader();
    let identities = CodeIndexPublishedGenerationV1::partitioned_segment_identities(
        publication.manifest_bytes(),
    )
    .expect("canonical segment identities");
    assert_ne!(identities, Vec::new());
    let identity = &identities[0];
    let mut before = Vec::new();
    reader(
        SealedGenerationSegmentReadV1::Whole {
            digest: &identity.digest,
            size_bytes: identity.size_bytes,
        },
        &mut before,
    )
    .expect("A reads its staged bytes");
    let physical_packs =
        CodeIndexPublishedGenerationV1::partitioned_pack_identities(publication.manifest_bytes())
            .expect("canonical physical pack identities");
    assert_eq!(physical_packs.len(), 2);
    let physical_reader = staged.pack_reader();
    let mut physical_before = Vec::new();
    for pack in &physical_packs {
        let mut bytes = Vec::new();
        physical_reader(
            SealedGenerationSegmentReadV1::Whole {
                digest: &pack.digest,
                size_bytes: pack.size_bytes,
            },
            &mut bytes,
        )
        .expect("pin A's physical packs before publication");
        assert_eq!(bytes.len() as u64, pack.size_bytes);
        physical_before.push(bytes);
    }
    let incumbent = target
        .publication
        .read_publication_pointer()
        .expect("incumbent");
    assert!(incumbent.is_none());
    let mut empty = target
        .publication
        .prepare(&scope, None, &operation)
        .expect("prepare B");
    assert!(
        target.publication.commit(&mut empty, &publication).is_err(),
        "B owns none of A's private files"
    );
    empty.abort().expect("abort B");
    assert_eq!(
        target
            .publication
            .read_publication_pointer()
            .expect("unchanged incumbent"),
        incumbent
    );
    let collision_index =
        usize::from(physical_packs[0].digest.as_str() < physical_packs[1].digest.as_str());
    let canonical = |index: usize| {
        code_generation_segments_root(target_store.path()).join(format!(
            "segment-{}.json",
            sha256_hex_suffix(physical_packs[index].digest.as_str()).expect("pack digest suffix"),
        ))
    };
    // The first canonical name publishes before the second refuses this
    // collision. Readers must then combine canonical and still-private packs.
    let collision = canonical(collision_index);
    let foreign_bytes = b"foreign immutable pack fixture";
    std::fs::write(&collision, foreign_bytes).expect("inject the second-name collision");
    let refusal = target
        .publication
        .commit(&mut staged, &publication)
        .expect_err("A must refuse a foreign immutable name");
    assert!(matches!(
        refusal,
        CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_)
    ));
    assert_eq!(
        std::fs::read(canonical(1 - collision_index)).expect("first pack was published"),
        physical_before[1 - collision_index],
    );
    assert_eq!(
        std::fs::read(&collision).expect("foreign name"),
        foreign_bytes
    );
    assert_eq!(
        target
            .publication
            .read_publication_pointer()
            .expect("no partially published pointer"),
        incumbent,
    );
    let mut physical_after_refusal = Vec::new();
    for (pack, expected) in physical_packs.iter().zip(&physical_before) {
        physical_reader(
            SealedGenerationSegmentReadV1::Whole {
                digest: &pack.digest,
                size_bytes: pack.size_bytes,
            },
            &mut physical_after_refusal,
        )
        .expect("read canonical and still-private packs after refusal");
        assert_eq!(&physical_after_refusal, expected);
    }
    std::fs::remove_file(&collision).expect("remove only the injected foreign fixture");
    target
        .publication
        .commit(&mut staged, &publication)
        .expect("A retries its remaining exact segments");
    drop(staged);
    let mut after = Vec::new();
    reader(
        SealedGenerationSegmentReadV1::Whole {
            digest: &identity.digest,
            size_bytes: identity.size_bytes,
        },
        &mut after,
    )
    .expect("committed reader survives preparation drop");
    assert_eq!(after, before);
    for (pack, expected) in physical_packs.iter().zip(&physical_before) {
        physical_reader(
            SealedGenerationSegmentReadV1::Whole {
                digest: &pack.digest,
                size_bytes: pack.size_bytes,
            },
            &mut after,
        )
        .expect("physical reader follows the committed immutable names");
        assert_eq!(&after, expected);
    }
    let decoded = target
        .publication
        .load_active_shared()
        .expect("verify durable generation")
        .expect("published generation");
    assert_eq!(
        decoded.manifest().generation_id,
        generation.manifest().generation_id
    );
}

#[test]
fn escaped_staged_readers_refuse_after_abort_or_uncommitted_drop() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let source_store = TempDir::new().expect("source store");
    let mut source = scheduler(
        &fixture,
        source_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(source.reconcile_now().expect("source publication"));
    let generation = source
        .latest_complete()
        .expect("decode canonical source")
        .generation;
    let target_store = TempDir::new().expect("target store");
    let mut target = scheduler(
        &fixture,
        target_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    for explicit_abort in [true, false] {
        let operation = target
            .publication
            .resident_memory_authority()
            .expect("canonical resident authority")
            .begin_operation();
        let mut preparation = target
            .publication
            .prepare(&generation.sealed_scope(), None, &operation)
            .expect("prepare");
        let publication = generation
            .stage_publication(&mut preparation, &operation)
            .expect("stage");
        let identities = CodeIndexPublishedGenerationV1::partitioned_segment_identities(
            publication.manifest_bytes(),
        )
        .expect("segment identities");
        let identity = &identities[0];
        let reader = preparation.segment_reader();
        let mut whole = Vec::new();
        reader(
            SealedGenerationSegmentReadV1::Whole {
                digest: &identity.digest,
                size_bytes: identity.size_bytes,
            },
            &mut whole,
        )
        .expect("whole staged segment");
        assert!(whole.len() > 2);
        let mut range = Vec::new();
        reader(
            SealedGenerationSegmentReadV1::Range {
                digest: &identity.digest,
                size_bytes: identity.size_bytes,
                offset: 1,
                length: 2,
            },
            &mut range,
        )
        .expect("staged range");
        assert_eq!(range, whole[1..3]);
        let physical_packs = CodeIndexPublishedGenerationV1::partitioned_pack_identities(
            publication.manifest_bytes(),
        )
        .expect("physical pack identities");
        assert_eq!(physical_packs.len(), 2);
        let physical_reader = preparation.pack_reader();
        let mut physical_bytes = Vec::new();
        for pack in &physical_packs {
            physical_reader(
                SealedGenerationSegmentReadV1::Whole {
                    digest: &pack.digest,
                    size_bytes: pack.size_bytes,
                },
                &mut physical_bytes,
            )
            .expect("pin both physical packs before abort or drop");
            assert_eq!(physical_bytes.len() as u64, pack.size_bytes);
        }
        if explicit_abort {
            preparation.abort().expect("abort");
        } else {
            drop(preparation);
        }
        assert!(
            reader(
                SealedGenerationSegmentReadV1::Whole {
                    digest: &identity.digest,
                    size_bytes: identity.size_bytes
                },
                &mut whole
            )
            .is_err()
        );
        let pack = &physical_packs[0];
        assert!(
            physical_reader(
                SealedGenerationSegmentReadV1::Whole {
                    digest: &pack.digest,
                    size_bytes: pack.size_bytes,
                },
                &mut physical_bytes,
            )
            .is_err(),
            "an escaped physical reader cannot reopen an aborted preparation"
        );
        assert_eq!(physical_bytes, [] as [u8; 0]);
        assert!(
            std::fs::read_dir(code_generation_segments_root(target_store.path()))
                .expect("segments root")
                .all(|entry| !entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .starts_with(CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1))
        );
    }
}

#[test]
fn staged_segment_content_and_extent_are_authenticated_at_commit() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let source_store = TempDir::new().expect("source store");
    let mut source = scheduler(
        &fixture,
        source_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(source.reconcile_now().expect("source publication"));
    let generation = source
        .latest_complete()
        .expect("decode canonical source")
        .generation;
    let target_store = TempDir::new().expect("target store");
    let mut target = scheduler(
        &fixture,
        target_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    for truncate in [false, true] {
        let operation = target
            .publication
            .resident_memory_authority()
            .expect("canonical resident authority")
            .begin_operation();
        let mut preparation = target
            .publication
            .prepare(&generation.sealed_scope(), None, &operation)
            .expect("prepare");
        let publication = generation
            .stage_publication(&mut preparation, &operation)
            .expect("stage");
        let identities = CodeIndexPublishedGenerationV1::partitioned_pack_identities(
            publication.manifest_bytes(),
        )
        .expect("segment identities");
        let identity = &identities[0];
        let directory = std::fs::read_dir(code_generation_segments_root(target_store.path()))
            .expect("segments root")
            .map(|entry| entry.expect("entry").path())
            .find(|path| {
                path.file_name()
                    .expect("name")
                    .to_string_lossy()
                    .starts_with(CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1)
            })
            .expect("owned staging directory");
        let path = directory.join(format!(
            "segment-{}.json",
            sha256_hex_suffix(identity.digest.as_str()).expect("digest")
        ));
        let mut bytes = std::fs::read(&path).expect("staged bytes");
        if truncate {
            bytes.pop();
        } else {
            bytes[0] ^= 1;
        }
        std::fs::write(&path, bytes).expect("corrupt staging");
        let result = target.publication.commit(&mut preparation, &publication);
        assert!(
            matches!(
                result,
                Err(CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_))
            ),
            "truncate={truncate} commit outcome {:?}",
            result.as_ref().map(|_| "published")
        );
        preparation.abort().expect("remove corrupt staging");
        assert!(
            target
                .publication
                .read_publication_pointer()
                .expect("unchanged pointer")
                .is_none()
        );
    }
}

#[test]
fn resident_refusal_at_final_commit_retains_the_exact_publication_for_a_fresh_control() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let source_store = TempDir::new().expect("source store");
    let mut source = scheduler(
        &fixture,
        source_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(source.reconcile_now().expect("source publication"));
    let generation = source.latest_complete().expect("decode source").generation;
    let target_store = TempDir::new().expect("target store");
    let target = scheduler(
        &fixture,
        target_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let observed = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let sampled = Arc::clone(&observed);
    let limit = NonZeroU64::new(1024 * 1024).expect("resident limit");
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(move || {
            let bytes = sampled.load(std::sync::atomic::Ordering::Acquire);
            Some(ProcessResidentSampleV1 {
                resident_bytes: bytes,
                unreclaimable_bytes: bytes,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        }),
    ));
    let epoch = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let shutdown = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let control = DaemonCodeIndexControlV1::new(Arc::clone(&epoch), Arc::clone(&shutdown))
        .with_resident_memory(Arc::clone(&pressure));
    let hints = Arc::new(std::sync::Mutex::new(PendingHintsV1::default()));
    let (paused_tx, paused) = std::sync::mpsc::sync_channel(1);
    let (resume, resume_rx) = std::sync::mpsc::sync_channel(1);
    let resume_rx = std::sync::Mutex::new(resume_rx);
    let mut attempt = target
        .publication
        .clone()
        .with_reconcile_publication_fence(Arc::clone(&hints), control.clone())
        .with_segments_dir_sync_observer_for_test(Arc::new(move || {
            paused_tx.send(()).expect("report final commit pause");
            resume_rx
                .lock()
                .expect("resume receiver")
                .recv()
                .expect("resume commit");
        }));
    let operation = attempt
        .resident_memory_authority()
        .expect("canonical resident authority")
        .begin_operation();
    let mut preparation = attempt
        .prepare(&generation.sealed_scope(), None, &operation)
        .expect("prepare");
    let publication = generation
        .stage_publication(&mut preparation, &operation)
        .expect("stage publication");
    let exact_manifest = Arc::clone(publication.manifest_bytes());
    let identity = CodeIndexPublishedGenerationV1::partitioned_segment_identities(&exact_manifest)
        .expect("segment identities")
        .into_iter()
        .next()
        .expect("segment");
    let reader = preparation.segment_reader();
    let encoded_bytes = attempt
        .seal_encoded_segment_bytes
        .load(std::sync::atomic::Ordering::Acquire);
    assert!(
        encoded_bytes > 0,
        "the retry owns already encoded segment files"
    );
    let worker = std::thread::spawn(move || {
        let result = attempt.commit(&mut preparation, &publication);
        (
            result,
            UnpublishedCodeIndexPublicationV1 {
                preparation,
                publication,
            },
        )
    });
    paused
        .recv_timeout(Duration::from_secs(10))
        .expect("commit paused after segment durability");
    observed.store(limit.get(), std::sync::atomic::Ordering::Release);
    pressure.publish_observed_resident_bytes(limit.get());
    resume.send(()).expect("release final commit");
    let (result, pending) = worker.join().expect("commit worker");
    assert!(matches!(
        result,
        Err(CodeIndexPublicationStoreErrorV1::ResidentMemoryRefused(_))
    ));
    assert!(control.refused_by_resident_memory());
    assert!(
        target
            .publication
            .read_publication_pointer()
            .expect("incumbent")
            .is_none()
    );
    let mut bytes = Vec::new();
    reader(
        SealedGenerationSegmentReadV1::Whole {
            digest: &identity.digest,
            size_bytes: identity.size_bytes,
        },
        &mut bytes,
    )
    .expect("memory refusal keeps preparation readable");
    target.publication.restore_unpublished(pending);
    let mut pending = target
        .publication
        .take_unpublished()
        .expect("owned retry pair retained");
    assert!(Arc::ptr_eq(
        pending.publication.manifest_bytes(),
        &exact_manifest
    ));
    observed.store(0, std::sync::atomic::Ordering::Release);
    pressure.publish_observed_resident_bytes(0);
    assert!(
        control.is_cancelled(),
        "the refused control remains latched"
    );
    let fresh_control =
        DaemonCodeIndexControlV1::new(epoch, shutdown).with_resident_memory(pressure);
    let mut refreshed = target
        .publication
        .clone()
        .with_reconcile_publication_fence(hints, fresh_control);
    let committed = refreshed
        .commit(&mut pending.preparation, &pending.publication)
        .expect("fresh feasible control resumes the exact prepared publication");
    assert!(Arc::ptr_eq(&committed, &exact_manifest));
    assert_eq!(
        refreshed
            .seal_encoded_segment_bytes
            .load(std::sync::atomic::Ordering::Acquire),
        encoded_bytes
    );
    drop(pending);
    let mut committed_bytes = Vec::new();
    reader(
        SealedGenerationSegmentReadV1::Whole {
            digest: &identity.digest,
            size_bytes: identity.size_bytes,
        },
        &mut committed_bytes,
    )
    .expect("committed reader survives preparation drop");
    assert_eq!(committed_bytes, bytes);
    assert_eq!(
        refreshed
            .load_active_shared()
            .expect("decode committed generation")
            .expect("active generation")
            .manifest()
            .generation_id,
        generation.manifest().generation_id
    );
}

#[test]
fn source_supersession_at_final_commit_aborts_the_preparation() {
    let fixture = GitFixture::new(&[("src/lib.rs", "pub fn alpha() -> u32 { 1 }\n")]);
    let source_store = TempDir::new().expect("source store");
    let mut source = scheduler(
        &fixture,
        source_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    published(source.reconcile_now().expect("source publication"));
    let generation = source.latest_complete().expect("decode source").generation;
    let target_store = TempDir::new().expect("target store");
    let target = scheduler(
        &fixture,
        target_store.path().to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    );
    let epoch = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let control = DaemonCodeIndexControlV1::new(
        Arc::clone(&epoch),
        Arc::new(std::sync::atomic::AtomicBool::new(false)),
    );
    let mut attempt = target
        .publication
        .clone()
        .with_reconcile_publication_fence(
            Arc::new(std::sync::Mutex::new(PendingHintsV1::default())),
            control,
        )
        .with_segments_dir_sync_observer_for_test(Arc::new(move || {
            DaemonCodeIndexControlV1::advance(&epoch);
        }));
    let operation = attempt
        .resident_memory_authority()
        .expect("canonical resident authority")
        .begin_operation();
    let mut preparation = attempt
        .prepare(&generation.sealed_scope(), None, &operation)
        .expect("prepare");
    let publication = generation
        .stage_publication(&mut preparation, &operation)
        .expect("stage publication");
    let identity = CodeIndexPublishedGenerationV1::partitioned_segment_identities(
        publication.manifest_bytes(),
    )
    .expect("segment identities")
    .into_iter()
    .next()
    .expect("segment");
    let reader = preparation.segment_reader();
    assert!(matches!(
        attempt.commit(&mut preparation, &publication),
        Err(CodeIndexPublicationStoreErrorV1::CompareAndSwap)
    ));
    assert!(
        attempt
            .read_publication_pointer()
            .expect("incumbent")
            .is_none()
    );
    assert!(
        reader(
            SealedGenerationSegmentReadV1::Whole {
                digest: &identity.digest,
                size_bytes: identity.size_bytes,
            },
            &mut Vec::new()
        )
        .is_err()
    );
    assert!(
        std::fs::read_dir(code_generation_segments_root(target_store.path()))
            .expect("segments root")
            .all(|entry| !entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .starts_with(CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1))
    );
}
