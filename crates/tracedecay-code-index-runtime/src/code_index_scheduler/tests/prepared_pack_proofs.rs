//! Physical publication proofs stay with the existing admitted manifest owner.
use std::{
    fmt::Write as _,
    fs::{File, FileTimes},
    num::NonZeroU64,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use tempfile::TempDir;
use tracedecay_code_index::production::{
    CodeIndexAtomicPublicationPort, CodeIndexPreparationPort, CodeIndexPublicationStoreErrorV1,
    CodeIndexPublishedGenerationV1, CodeIndexSealedPublicationV1,
};
use tracedecay_code_index_retention::code_index_generations::acquire_code_generation_store_lock;
use tracedecay_domain::{ManifestDigest, ProjectId, SanitizerRevision, sha256_hex_suffix};
use tracedecay_private_fs::{ChangeClockReading, RewriteWitness};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, ResidentMemoryComponentIdV1, ResidentMemoryPressureV1,
};

use super::{
    ActiveSealedManifestV1, DaemonCodeIndexPreparationStateV1, DaemonCodeIndexPreparationV1,
    DaemonCodeIndexPublicationStoreV1, MAX_PACK_READ_PASS_HANDLES_V1,
    PREPARED_SEGMENT_DIGEST_BYTES, SharedCodeIndexBytePoolV1,
};
use crate::code_index_scheduler::tests::GitFixture;
use crate::code_index_scheduler::{CodeIndexReconcileOutcomeV1, CodeIndexWorktreeSchedulerV1};

fn scheduler(fixture: &GitFixture, root: &Path) -> CodeIndexWorktreeSchedulerV1 {
    CodeIndexWorktreeSchedulerV1::open(
        ProjectId::new("project.code-index-tests").unwrap(),
        fixture.path(),
        root.to_path_buf(),
        Arc::new(SharedCodeIndexBytePoolV1::default()),
    )
    .unwrap()
}

fn publish_source(
    scheduler: &mut CodeIndexWorktreeSchedulerV1,
) -> Arc<CodeIndexPublishedGenerationV1> {
    assert!(matches!(
        scheduler.reconcile_now().unwrap(),
        CodeIndexReconcileOutcomeV1::Published(_)
    ));
    Arc::clone(&scheduler.latest_complete().unwrap().generation)
}

fn active(store: &DaemonCodeIndexPublicationStoreV1) -> ActiveSealedManifestV1 {
    store.load_active_manifest().unwrap().unwrap()
}

fn pack_path(store: &DaemonCodeIndexPublicationStoreV1, digest: &ManifestDigest) -> PathBuf {
    store.segments_root.join(format!(
        "segment-{}.json",
        sha256_hex_suffix(digest.as_str()).unwrap()
    ))
}

fn settle_packs(store: &DaemonCodeIndexPublicationStoreV1) {
    let manifest = active(store);
    let paths = manifest
        .metadata
        .layout
        .pack_identities()
        .iter()
        .map(|pack| pack_path(store, &pack.digest))
        .collect::<Vec<_>>();
    let started = Instant::now();
    loop {
        let clock = ChangeClockReading::now();
        if paths.iter().all(|path| {
            RewriteWitness::NATIVE
                .stamp(&path.symlink_metadata().unwrap(), clock)
                .is_settled()
        }) {
            return;
        }
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "fixture changes must leave their native timestamp quantum"
        );
        std::thread::yield_now();
    }
}

fn stage(
    store: &mut DaemonCodeIndexPublicationStoreV1,
    generation: &CodeIndexPublishedGenerationV1,
) -> (DaemonCodeIndexPreparationV1, CodeIndexSealedPublicationV1) {
    let incumbent = store.load_active_manifest().unwrap();
    let parent = store.load_active(&generation.sealed_scope()).unwrap();
    let operation = store.resident_memory_authority().unwrap().begin_operation();
    let mut preparation = store
        .prepare(
            &generation.sealed_scope(),
            incumbent
                .as_ref()
                .map(|active| &active.metadata.manifest().generation_id),
            &operation,
        )
        .unwrap();
    if let Some(parent) = parent {
        preparation.bind_parent(&parent).unwrap();
    }
    let publication = generation
        .stage_publication(&mut preparation, &operation)
        .unwrap();
    (preparation, publication)
}

struct WarmFixture {
    _git: GitFixture,
    _source_root: TempDir,
    _source: CodeIndexWorktreeSchedulerV1,
    target_root: TempDir,
    target: CodeIndexWorktreeSchedulerV1,
    next: Arc<CodeIndexPublishedGenerationV1>,
    memory: Arc<ProcessResidentMemoryV1>,
}

impl WarmFixture {
    fn new() -> Self {
        Self::with_sources(&[
            ("src/carried.rs", "pub fn carried() -> usize { 0 }\n"),
            ("src/edited.rs", "pub fn edited() -> usize { 0 }\n"),
        ])
    }

    fn with_sources(files: &[(&str, &str)]) -> Self {
        let git = GitFixture::new(files);
        let source_root = TempDir::new().unwrap();
        let mut source = scheduler(&git, source_root.path());
        let parent = publish_source(&mut source);
        let target_root = TempDir::new().unwrap();
        let mut target = scheduler(&git, target_root.path());
        let limit = NonZeroU64::new(64 * 1024 * 1024).unwrap();
        let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
            limit,
            Arc::new(|| None),
        ));
        let memory = Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure));
        target.bind_resident_memory(Arc::clone(&memory));
        let (mut preparation, publication) = stage(&mut target.publication, &parent);
        target
            .publication
            .commit(&mut preparation, &publication)
            .unwrap();
        drop((preparation, publication));
        assert!(
            active(&target.publication)
                .metadata
                .verified_packs
                .is_empty(),
            "fresh writer metadata must not transfer as a settled canonical SHA proof"
        );
        settle_packs(&target.publication);

        git.edit("src/edited.rs", "pub fn edited() -> usize { 1 }\n");
        source.notify_hook_paths([PathBuf::from("src/edited.rs")]);
        let child = publish_source(&mut source);
        let (mut preparation, publication) = stage(&mut target.publication, &child);
        let before = PREPARED_SEGMENT_DIGEST_BYTES.with(std::cell::Cell::get);
        target
            .publication
            .commit(&mut preparation, &publication)
            .unwrap();
        assert!(
            PREPARED_SEGMENT_DIGEST_BYTES.with(std::cell::Cell::get) > before,
            "a cold inherited pack must actually be read by the SHA fallback"
        );
        assert!(
            !active(&target.publication)
                .metadata
                .verified_packs
                .is_empty(),
            "a real settled canonical hash must seed the committed owner"
        );
        drop((preparation, publication));

        git.edit("src/edited.rs", "pub fn edited() -> usize { 2 }\n");
        source.notify_hook_paths([PathBuf::from("src/edited.rs")]);
        let next = publish_source(&mut source);
        Self {
            _git: git,
            _source_root: source_root,
            _source: source,
            target_root,
            target,
            next,
            memory,
        }
    }
}

#[test]
fn successive_one_file_edits_reuse_proven_pack_bytes_and_restart_reauthenticates() {
    let mut unchanged = String::new();
    for index in 0..192 {
        writeln!(
            unchanged,
            "// stable unchanged body padding xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\npub fn unchanged_{index}() -> usize {{ {index} }}"
        )
        .unwrap();
    }
    let git = GitFixture::new(&[
        ("src/large.rs", unchanged.as_str()),
        ("src/edited.rs", "pub fn edited() -> usize { 0 }\n"),
    ]);
    let root = TempDir::new().unwrap();
    let mut live = scheduler(&git, root.path());
    publish_source(&mut live);
    let parent = active(&live.publication);
    let base_pack = parent.metadata.layout.content_packs().packs[0].clone();
    assert!(parent.metadata.verified_packs.is_empty());
    settle_packs(&live.publication);

    git.edit("src/edited.rs", "pub fn edited() -> usize { 1 }\n");
    live.notify_hook_paths([PathBuf::from("src/edited.rs")]);
    let before = PREPARED_SEGMENT_DIGEST_BYTES.with(std::cell::Cell::get);
    publish_source(&mut live);
    let cold_bytes = PREPARED_SEGMENT_DIGEST_BYTES.with(std::cell::Cell::get) - before;
    assert!(
        cold_bytes >= base_pack.size_bytes,
        "the first inherited proof must hash the real base pack"
    );
    let first = active(&live.publication);
    assert!(
        first
            .metadata
            .verified_packs
            .iter()
            .any(|(digest, _)| digest == &base_pack.digest)
    );
    settle_packs(&live.publication);

    git.edit("src/edited.rs", "pub fn edited() -> usize { 2 }\n");
    live.notify_hook_paths([PathBuf::from("src/edited.rs")]);
    let before = PREPARED_SEGMENT_DIGEST_BYTES.with(std::cell::Cell::get);
    publish_source(&mut live);
    let warm_bytes = PREPARED_SEGMENT_DIGEST_BYTES.with(std::cell::Cell::get) - before;
    assert!(
        warm_bytes.saturating_mul(4) < base_pack.size_bytes,
        "the warm SHA pass read {warm_bytes} bytes beside a {}-byte unchanged pack",
        base_pack.size_bytes
    );
    let second = active(&live.publication);
    assert!(
        second
            .metadata
            .layout
            .content_packs()
            .packs
            .iter()
            .any(|pack| pack.digest == base_pack.digest),
        "the measured pass must still carry the large unchanged pack"
    );
    assert!(second.metadata.verified_packs.len() <= MAX_PACK_READ_PASS_HANDLES_V1);
    drop(live);

    let mut reopened = scheduler(&git, root.path());
    assert!(
        active(&reopened.publication)
            .metadata
            .verified_packs
            .is_empty()
    );
    settle_packs(&reopened.publication);
    git.edit("src/edited.rs", "pub fn edited() -> usize { 3 }\n");
    reopened.notify_hook_paths([PathBuf::from("src/edited.rs")]);
    let before = PREPARED_SEGMENT_DIGEST_BYTES.with(std::cell::Cell::get);
    publish_source(&mut reopened);
    assert!(
        PREPARED_SEGMENT_DIGEST_BYTES.with(std::cell::Cell::get) - before >= base_pack.size_bytes,
        "a new store owner must not inherit in-process proofs from a prior owner"
    );
}

#[test]
fn stale_prior_proofs_rehash_repairs_but_bound_parent_replacement_refuses() {
    let mut fixture = WarmFixture::new();
    let store = &mut fixture.target.publication;
    let incumbent = active(store);
    let (digest, original) = &incumbent.metadata.verified_packs[0];
    let path = pack_path(store, digest);
    let bytes = std::fs::read(&path).unwrap();
    let permissions = path.metadata().unwrap().permissions();
    let original_mtime = original.modified().unwrap();
    let pointer = std::fs::read(&store.active_path).unwrap();
    let mut damaged = bytes.clone();
    damaged[0] ^= 1;
    let mut writable = permissions.clone();
    #[allow(clippy::permissions_set_readonly_false)]
    writable.set_readonly(false);
    std::fs::set_permissions(&path, writable.clone()).unwrap();
    std::fs::write(&path, &damaged).unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_times(FileTimes::new().set_modified(original_mtime))
        .unwrap();
    std::fs::set_permissions(&path, permissions.clone()).unwrap();
    assert_eq!(path.metadata().unwrap().modified().unwrap(), original_mtime);
    let (mut preparation, publication) = stage(store, &fixture.next);
    assert!(matches!(
        store.commit(&mut preparation, &publication),
        Err(CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_))
    ));
    preparation.abort().unwrap();
    assert_eq!(std::fs::read(&store.active_path).unwrap(), pointer);
    assert!(Arc::ptr_eq(&active(store).metadata, &incumbent.metadata));

    std::fs::set_permissions(&path, writable).unwrap();
    std::fs::write(&path, &bytes).unwrap();
    std::fs::set_permissions(&path, permissions.clone()).unwrap();
    let (mut preparation, publication) = stage(store, &fixture.next);
    let bound_inode = path.metadata().unwrap().ino();
    let replacement = path.with_extension("replacement");
    std::fs::write(&replacement, &bytes).unwrap();
    std::fs::set_permissions(&replacement, permissions).unwrap();
    std::fs::rename(replacement, &path).unwrap();
    assert_ne!(path.metadata().unwrap().ino(), bound_inode);
    assert!(matches!(
        store.commit(&mut preparation, &publication),
        Err(CodeIndexPublicationStoreErrorV1::CorruptionResetRequired(_))
    ));
    preparation.abort().unwrap();
    assert_eq!(std::fs::read(&store.active_path).unwrap(), pointer);
    assert!(Arc::ptr_eq(&active(store).metadata, &incumbent.metadata));

    // The replacement is valid and predates this new binding. Its stale hint
    // must miss, rather than poison a repaired canonical name indefinitely.
    settle_packs(store);
    let (mut preparation, publication) = stage(store, &fixture.next);
    let before = PREPARED_SEGMENT_DIGEST_BYTES.with(std::cell::Cell::get);
    store.commit(&mut preparation, &publication).unwrap();
    assert!(
        PREPARED_SEGMENT_DIGEST_BYTES.with(std::cell::Cell::get) - before >= bytes.len() as u64
    );
    let repaired = active(store);
    let (_, proof) = repaired
        .metadata
        .verified_packs
        .iter()
        .find(|(proven, _)| proven == digest)
        .expect("the repaired canonical pack earned a fresh settled SHA proof");
    assert!(
        DaemonCodeIndexPublicationStoreV1::same_unix_segment_identity(
            proof,
            &path.symlink_metadata().unwrap(),
        )
    );
    assert_ne!(proof.ino(), original.ino());
}

#[test]
fn contention_cancellation_and_losing_cas_cannot_install_candidate_owners() {
    let mut fixture = WarmFixture::new();
    let store = &mut fixture.target.publication;
    let incumbent = active(store);
    let pointer = std::fs::read(&store.active_path).unwrap();
    let (mut preparation, publication) = stage(store, &fixture.next);
    let writer = acquire_code_generation_store_lock(fixture.target_root.path()).unwrap();
    assert!(matches!(
        store.commit(&mut preparation, &publication),
        Err(CodeIndexPublicationStoreErrorV1::StoreLockContended)
    ));
    assert!(Arc::ptr_eq(&active(store).metadata, &incumbent.metadata));
    drop(writer);
    preparation.abort().unwrap();

    let shutdown = Arc::new(AtomicBool::new(false));
    let during_durability = Arc::clone(&shutdown);
    let mut cancelled = store
        .clone()
        .with_shutdown_signal(Arc::clone(&shutdown))
        .with_segments_dir_sync_observer_for_test(Arc::new(move || {
            during_durability.store(true, Ordering::Release);
        }));
    let (mut preparation, publication) = stage(&mut cancelled, &fixture.next);
    assert!(matches!(
        cancelled.commit(&mut preparation, &publication),
        Err(CodeIndexPublicationStoreErrorV1::CompareAndSwap)
    ));
    assert!(
        shutdown.load(Ordering::Acquire),
        "cancellation followed real durability work"
    );
    assert!(Arc::ptr_eq(&active(store).metadata, &incumbent.metadata));
    assert_eq!(std::fs::read(&store.active_path).unwrap(), pointer);

    let (mut winner, winning_publication) = stage(store, &fixture.next);
    let (mut loser, losing_publication) = stage(store, &fixture.next);
    store.commit(&mut winner, &winning_publication).unwrap();
    let winning_owner = active(store);
    assert!(!Arc::ptr_eq(&winning_owner.metadata, &incumbent.metadata));
    let winning_pointer = std::fs::read(&store.active_path).unwrap();
    assert!(matches!(
        store.commit(&mut loser, &losing_publication),
        Err(CodeIndexPublicationStoreErrorV1::CompareAndSwap)
    ));
    assert!(Arc::ptr_eq(
        &active(store).metadata,
        &winning_owner.metadata
    ));
    assert_eq!(std::fs::read(&store.active_path).unwrap(), winning_pointer);
}

#[test]
fn history_and_handoff_admission_preserve_the_active_owner_and_its_charge() {
    // Real file metadata makes the shared manifest larger than the bounded
    // physical pack owner, independently of that owner's admission formula.
    let paths: Vec<_> = (0..32)
        .map(|index| format!("src/carried_{index}.rs"))
        .collect();
    let mut sources: Vec<_> = paths
        .iter()
        .map(|path| (path.as_str(), "pub fn carried() -> usize { 0 }\n"))
        .collect();
    sources.push(("src/edited.rs", "pub fn edited() -> usize { 0 }\n"));
    let mut fixture = WarmFixture::with_sources(&sources);
    let store = &mut fixture.target.publication;
    let incumbent = active(store);
    let mut history = store.retained_history();
    let (mut retained, publication) = stage(&mut history, &fixture.next);
    history.commit(&mut retained, &publication).unwrap();
    assert!(Arc::ptr_eq(&active(store).metadata, &incumbent.metadata));
    assert_eq!(active(store).state_digest, incumbent.state_digest);
    drop((retained, publication));

    let (mut preparation, publication) = stage(store, &fixture.next);
    {
        let mut state = preparation.state.lock().unwrap();
        let DaemonCodeIndexPreparationStateV1::Open(files) = &mut *state else {
            panic!("the actual candidate must remain open");
        };
        store
            .verify_prepared_segments(files, &publication, ChangeClockReading::now())
            .unwrap();
    }
    let snapshot = fixture.memory.snapshot();
    let blocker = fixture
        .memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("test.publication_handoff.blocker").unwrap(),
            NonZeroU64::new(snapshot.limit_bytes - snapshot.used_bytes).unwrap(),
        )
        .unwrap();
    let pointer = std::fs::read(&store.active_path).unwrap();
    assert!(matches!(
        store.commit(&mut preparation, &publication),
        Err(CodeIndexPublicationStoreErrorV1::ResidentMemoryRefused(_))
    ));
    assert_eq!(fixture.memory.snapshot().used_bytes, snapshot.limit_bytes);
    assert!(Arc::ptr_eq(&active(store).metadata, &incumbent.metadata));
    assert_eq!(std::fs::read(&store.active_path).unwrap(), pointer);
    drop(blocker);

    // Measure the real owner's additional allocation, keeping the prepared
    // manifest charged. The retry gets room for that allocation alone.
    let handoff_bytes = {
        let state = preparation.state.lock().unwrap();
        let DaemonCodeIndexPreparationStateV1::Open(files) = &*state else {
            panic!("the refused candidate must remain open");
        };
        let (owner, candidate) = store
            .committed_preparation_owner(files, &publication)
            .unwrap();
        assert!(Arc::ptr_eq(
            owner.metadata._publication_memory.as_ref().unwrap(),
            &publication.shared_metadata_memory().unwrap()
        ));
        let additional = fixture.memory.snapshot().used_bytes - snapshot.used_bytes;
        drop((owner, candidate));
        assert_eq!(fixture.memory.snapshot().used_bytes, snapshot.used_bytes);
        additional
    };
    let shared_payload_bytes =
        publication.metadata().retained_bytes() + publication.manifest_bytes().len();
    assert!(handoff_bytes > 0);
    assert!(
        handoff_bytes < shared_payload_bytes as u64,
        "new owner bytes must fit without a second charge for the shared payload"
    );
    let headroom = fixture.memory.snapshot();
    let blocker = fixture
        .memory
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("test.publication_handoff.blocker").unwrap(),
            NonZeroU64::new(headroom.limit_bytes - headroom.used_bytes - handoff_bytes).unwrap(),
        )
        .unwrap();
    assert_eq!(
        fixture.memory.snapshot().limit_bytes - fixture.memory.snapshot().used_bytes,
        handoff_bytes,
        "there is no room to charge the shared manifest a second time"
    );
    store.commit(&mut preparation, &publication).unwrap();
    drop(blocker);
    let committed = active(store);
    assert!(!Arc::ptr_eq(&committed.metadata, &incumbent.metadata));
    {
        let state = preparation.state.lock().unwrap();
        let DaemonCodeIndexPreparationStateV1::Committed(packs) = &*state else {
            panic!("the retry must complete the actual publication");
        };
        assert!(Arc::ptr_eq(&packs.metadata, &committed.metadata));
    }
    assert!(!committed.metadata.verified_packs.is_empty());
    assert!(committed.metadata.verified_packs.len() <= MAX_PACK_READ_PASS_HANDLES_V1);
    drop((preparation, publication, incumbent));
    let retained_owner = Arc::clone(&committed.metadata);
    drop(committed);
    let retained_bytes = retained_owner
        ._memory
        .charge
        .as_ref()
        .unwrap()
        .reserved_bytes()
        + retained_owner
            ._publication_memory
            .as_ref()
            .unwrap()
            .reserved_bytes();
    store.reset_corrupt_store().unwrap();
    assert!(store.active_manifest_memo.lock().unwrap().is_none());
    let before_release = fixture.memory.snapshot().used_bytes;
    drop(retained_owner);
    assert_eq!(
        fixture.memory.snapshot().used_bytes,
        before_release - retained_bytes,
        "the shared manifest/proof allocation has one charge through its final owner"
    );
}

#[test]
fn committed_metadata_preserves_the_cold_sanitizer_abstention() {
    let fixture = WarmFixture::new();
    let mut incompatible = DaemonCodeIndexPublicationStoreV1::new(
        fixture.target_root.path(),
        fixture._git.path(),
        SanitizerRevision::new("sanitizer.incompatible-proof-fixture.v1").unwrap(),
    )
    .unwrap();
    incompatible.bind_decode_admission(
        fixture
            .target
            .publication
            .decode_admission
            .lock()
            .unwrap()
            .clone()
            .unwrap(),
    );
    assert!(incompatible.load_active_manifest().unwrap().is_none());
    let (mut preparation, publication) = stage(&mut incompatible, &fixture.next);
    incompatible.commit(&mut preparation, &publication).unwrap();
    assert!(
        incompatible.active_manifest_memo.lock().unwrap().is_none(),
        "a successful commit cannot bypass the active metadata compatibility gate"
    );
    assert!(incompatible.load_active_manifest().unwrap().is_none());
}
