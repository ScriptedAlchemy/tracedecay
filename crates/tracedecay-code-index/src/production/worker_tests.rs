use std::sync::atomic::{AtomicUsize, Ordering};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, ProcessResidentSampleV1, ResidentMemoryPressureV1,
    detected_process_resident_memory_limit_v1,
};

use tracedecay_domain::{
    ChunkerRevision, ExtractorRevision, LanguageId, ProjectionKeyV1, ProjectionKindV1,
};

use super::*;

pub(super) fn worker_id<T>(value: &str) -> T
where
    T: TryFrom<String>,
    <T as TryFrom<String>>::Error: std::fmt::Debug,
{
    T::try_from(value.to_owned()).expect("valid fixture identity")
}

pub(super) fn worker_config() -> CodeIndexProductionConfigV1 {
    CodeIndexProductionConfigV1 {
        include_submodules: false,
        project_id: worker_id("project.worker"),
        repository: worker_id("repository.worker"),
        chunker_revision: worker_id::<ChunkerRevision>("chunker.v2"),
        max_snapshot_age_micros: None,
    }
}

pub(super) fn worker_request_with_source(
    file_occurrence: &str,
    sealed_at: i64,
    source: &[u8],
) -> CodeIndexBuildRequestV1 {
    let file = CodeSnapshotFileV1 {
        file_occurrence_id: worker_id(file_occurrence),
        logical_path: "src/lib.rs".to_owned(),
        language: Some(worker_id::<LanguageId>("rust")),
        content_digest: content_digest(source),
        disposition: SnapshotFileDispositionV1::Present,
    };
    CodeIndexBuildRequestV1 {
        resident_memory: std::sync::Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
        snapshot: CodeSnapshotV1 {
            repository: worker_id("repository.worker"),
            worktree: None,
            reference: None,
            source_revision: None,
            content_identity: content_digest(source),
            captured_at: UtcMicros(1_000_000),
            files: vec![file.clone()],
            omitted_sources: Vec::new(),
        },
        captured_files: vec![CodeIndexCapturedFileV1 {
            file_occurrence_id: file.file_occurrence_id,
            source_bytes: Arc::from(source),
        }],
        changed_files: BTreeSet::new(),
        invalidations: BTreeSet::new(),
        ignored_source_admissions: Vec::new(),
        repository_parse_identity: CodeIndexRepositoryParseIdentityV1 {
            include_submodules: false,
            tree: None,
            dirty: tracedecay_domain::RepositoryDirtyStateV1::Dirty,
        },
        target_projection_key: ProjectionKeyV1 {
            kind: ProjectionKindV1::Lexical,
            schema_revision: "lexical.v1".to_owned(),
            profile_digest: worker_id(&format!("sha256:{}", "a".repeat(64))),
        },
        sealed_at: UtcMicros(sealed_at),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum WorkerTestError {
    Mapping(usize),
    Parallelism(crate::parallelism::CodeIndexParallelismErrorV1),
}

impl From<crate::parallelism::CodeIndexParallelismErrorV1> for WorkerTestError {
    fn from(error: crate::parallelism::CodeIndexParallelismErrorV1) -> Self {
        Self::Parallelism(error)
    }
}

/// Fail at the real file worker's first checkpoint, leaving caller-thread
/// planning and admission intact.
pub(super) struct PanicOnFileWorker(std::thread::ThreadId);

impl PanicOnFileWorker {
    pub(super) fn new() -> Self {
        Self(std::thread::current().id())
    }
}

impl CodeIndexExecutionControlV1 for PanicOnFileWorker {
    fn is_cancelled(&self) -> bool {
        assert_eq!(
            std::thread::current().id(),
            self.0,
            "injected source file panic"
        );
        false
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

#[test]
fn cold_file_panic_identifies_the_source_and_does_not_publish() {
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).expect("production owner");
    let request = worker_request_with_source(
        "file.worker.panic-source",
        1_100_000,
        "pub fn target() {} // È\n".as_bytes(),
    );
    let expected = request.snapshot.files[0].clone();
    let error = owner
        .build(request.clone(), None, &PanicOnFileWorker::new())
        .expect_err("the file checkpoint panics");
    let rendered = error.to_string();
    let CodeIndexProductionErrorV1::SourceFilePanicked {
        logical_path,
        content_digest,
        source,
    } = error
    else {
        panic!("the failing source must be identified: {rendered}");
    };
    assert_eq!(logical_path, expected.logical_path);
    assert_eq!(content_digest, expected.content_digest);
    assert!(source.to_string().contains("injected source file panic"));
    assert!(rendered.contains(&logical_path));
    assert!(rendered.contains(content_digest.as_str()));

    let published = owner
        .build(request, None, &UninterruptibleCodeIndexControlV1)
        .expect("the owner can retry after a file panic");
    published
        .validate(0, &UninterruptibleCodeIndexControlV1, |_| Ok(()))
        .unwrap();
}

#[test]
fn contained_chunk_panic_keeps_its_own_index_and_owning_file() {
    let first = worker_request_with_source("file.first", 1_100_000, b"pub fn first() {}\n")
        .snapshot
        .files
        .remove(0);
    let mut second = worker_request_with_source("file.second", 1_100_000, b"pub fn second() {}\n")
        .snapshot
        .files
        .remove(0);
    second.logical_path = "src/second.rs".to_owned();
    let files = [first, second];
    let error = collect_source_files_bounded_ordered(
        &files,
        |file| (&file.logical_path, &file.content_digest),
        |file| {
            if file.logical_path == "src/second.rs" {
                // This is the production result of contain_chunk_unit. The
                // chunk index deliberately exceeds the file-window length.
                Err(CodeIndexProductionErrorV1::Chunk(
                    ChunkingFailureV1::WorkerPanic {
                        index: 64,
                        message: "contained chunk panic".to_owned(),
                    },
                ))
            } else {
                Ok(())
            }
        },
    )
    .expect_err("the contained chunk failure must stay a failure");
    let CodeIndexProductionErrorV1::SourceFilePanicked {
        logical_path,
        content_digest,
        source,
    } = error
    else {
        panic!("a contained chunk panic must name its source file");
    };
    assert_eq!(logical_path, "src/second.rs");
    assert_eq!(content_digest, files[1].content_digest);
    assert!(matches!(
        *source,
        CodeIndexProductionErrorV1::Chunk(ChunkingFailureV1::WorkerPanic { index: 64, .. })
    ));
}

fn construction_ledger(limit: u64) -> Arc<ProcessResidentMemoryV1> {
    let limit = NonZeroU64::new(limit).expect("nonzero test budget");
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
    Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure))
}

#[test]
fn canonical_construction_admission_precedes_hashing_and_releases_its_guards() {
    let mut request =
        worker_request_with_source("file.worker.hash-admission", 1_100_000, b"fn target() {}\n");
    request.resident_memory = construction_ledger(64 * 1024 * 1024);
    let workspace = manifest_hash_workspace(&{
        let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
        owner
            .build(request.clone(), None, &UninterruptibleCodeIndexControlV1)
            .unwrap()
            .manifest()
            .clone()
    })
    .unwrap();
    let ledger = construction_ledger(1024);
    let mut memory = ConstructionMemoryV1::new(ledger.begin_operation()).unwrap();
    let entered = std::cell::Cell::new(false);
    let denied: Result<ManifestDigest, _> = memory.canonical(0, workspace, || {
        entered.set(true);
        canonical_sha256(&request.snapshot)
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))
    });
    assert!(matches!(
        denied,
        Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(_))
    ));
    assert!(
        !entered.get(),
        "a refused preflight must never enter canonical serialization"
    );
    drop(memory);
    assert_eq!(ledger.snapshot().used_bytes, 0);

    let ledger = construction_ledger(16 * 1024 * 1024);
    let mut memory = ConstructionMemoryV1::new(ledger.begin_operation()).unwrap();
    let expected = canonical_sha256(&request.snapshot).unwrap();
    let actual = memory
        .canonical(0, workspace, || {
            canonical_sha256(&request.snapshot)
                .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))
        })
        .unwrap();
    assert_eq!(
        actual, expected,
        "admission must preserve the canonical hash bytes"
    );
    assert!(ledger.snapshot().used_bytes >= memory.charged_bytes);
    drop(memory);
    assert_eq!(ledger.snapshot().used_bytes, 0);
}

#[test]
fn fresh_generation_resolves_seal_references_once() {
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).expect("production owner");
    super::helpers::take_seal_reference_resolutions();

    owner
        .build(
            worker_request_with_source(
                "file.worker.resolve-once",
                1_100_000,
                b"pub fn caller() { target(); }\npub fn target() {}\n",
            ),
            None,
            &UninterruptibleCodeIndexControlV1,
        )
        .expect("fresh generation");

    assert_eq!(super::helpers::take_seal_reference_resolutions(), 1);
}
fn retained_worker_artifact(
    request: &CodeIndexBuildRequestV1,
    pool: &SharedPhysicalCodeArtifactPoolV1,
) -> (ManifestDigest, Arc<FileGenerationArtifactsV1>) {
    let config = worker_config();
    let intake = SnapshotCodeIntake::new(
        registry_for_snapshot(
            &StaticLanguageRegistry::try_new().unwrap(),
            &request.snapshot,
            &UninterruptibleCodeIndexControlV1,
        )
        .unwrap(),
        request.sealed_at,
    );
    let capability = intake
        .admit(request.snapshot.clone())
        .expect("artifact intake");
    let planner = GenerationPlanner::new(
        config.project_id.clone(),
        config.repository.clone(),
        intake.registry(),
        config.chunker_revision.clone(),
    );
    let (manifest, _) = planner
        .plan_admitted(
            &capability,
            None,
            &request.invalidations,
            request.sealed_at,
            &UninterruptibleCodeIndexControlV1,
        )
        .expect("artifact generation plan");
    let chunker = DeterministicCodeChunker::new(
        manifest.generation_id.clone(),
        config.repository.clone(),
        config.chunker_revision.clone(),
    );
    let captured = request
        .captured_files
        .iter()
        .cloned()
        .map(|file| (file.file_occurrence_id.clone(), file))
        .collect();
    let (key, artifact) = extract_file(
        &config,
        pool,
        &SharedRetainedParsePool::default(),
        false,
        &intake,
        &capability,
        &manifest,
        &TreeSitterExtractor::new(),
        &chunker,
        &request.repository_parse_identity,
        &request.snapshot.files[0],
        &captured,
        &request.resident_memory.begin_operation(),
        &UninterruptibleCodeIndexControlV1,
    )
    .expect("canonical retained file extraction");
    pool.insert(key.clone(), &artifact);
    (key, artifact)
}

#[test]
fn held_physical_artifacts_rebind_without_pinning_the_corpus() {
    let source = b"pub fn transform(input: u32) -> u32 {\n    let doubled = input * 2;\n    let shifted = doubled + 3;\n    shifted * shifted + doubled\n}\n";
    let pool = SharedPhysicalCodeArtifactPoolV1::default();
    let seed_request = worker_request_with_source("file.worker.shared", 1_100_000, source);
    let (key, held) = retained_worker_artifact(&seed_request, &pool);
    assert_eq!(pool.stats().resident, 1);
    assert_eq!(pool.stats().inserted, 1);
    assert_eq!(pool.stats().reused, 0);

    let request = worker_request_with_source("file.worker.shared", 1_200_000, source);
    let borrowed = std::thread::scope(|scope| {
        scope
            .spawn(|| retained_worker_artifact(&request, &pool).1)
            .join()
            .expect("artifact borrower")
    });
    assert_eq!(pool.stats().reused, 1);
    assert_eq!(pool.stats().resident, 1);
    let (_, cold) =
        retained_worker_artifact(&request, &SharedPhysicalCodeArtifactPoolV1::default());
    assert_eq!(borrowed.authority, cold.authority);
    assert_eq!(borrowed.extraction, cold.extraction);
    assert_eq!(
        borrowed.artifacts, cold.artifacts,
        "cache reuse preserves every file artifact"
    );
    borrowed
        .exact_authority
        .validate_all(&borrowed.artifacts.chunks.chunks)
        .expect("borrowed chunks retain parser-backed exact authority");
    cold.exact_authority
        .validate_all(&cold.artifacts.chunks.chunks)
        .expect("cold comparison chunks retain parser-backed exact authority");

    let foreign_id = worker_id::<FileOccurrenceId>("file.worker.foreign");
    let foreign_request = worker_request_with_source(foreign_id.as_str(), 1_200_000, source);
    let (_, foreign) = retained_worker_artifact(&foreign_request, &pool);
    assert_eq!(pool.stats().reused, 2);
    assert_eq!(
        pool.stats().inserted,
        1,
        "occurrence identity is outside the physical key"
    );
    assert_eq!(foreign.extraction.file_occurrence_id, foreign_id);
    assert!(!foreign.artifacts.chunks.chunks.is_empty());
    assert!(
        foreign
            .artifacts
            .chunks
            .chunks
            .iter()
            .all(|chunk| chunk.anchor.file_occurrence_id == foreign_id)
    );
    let (_, foreign_cold) = retained_worker_artifact(
        &foreign_request,
        &SharedPhysicalCodeArtifactPoolV1::default(),
    );
    assert_eq!(foreign.artifacts, foreign_cold.artifacts);
    foreign
        .exact_authority
        .validate_all(&foreign.artifacts.chunks.chunks)
        .expect("foreign chunks have their own exact authority");
    assert!(
        foreign
            .exact_authority
            .validate_all(&held.artifacts.chunks.chunks)
            .is_err(),
        "foreign exact authority cannot admit the source occurrence's chunks"
    );

    let changed_request = worker_request_with_source(
        "file.worker.changed",
        1_300_000,
        b"pub fn changed() -> u32 { 9 }\n",
    );
    let (_, changed) = retained_worker_artifact(&changed_request, &pool);
    assert_eq!(
        changed.authority.content_digest,
        changed_request.snapshot.files[0].content_digest
    );
    assert_ne!(
        changed.authority.content_digest,
        held.authority.content_digest
    );
    assert_eq!(
        pool.stats().reused,
        2,
        "different source bytes cannot hit the old artifact"
    );
    assert_eq!(pool.stats().inserted, 2);
    let mut offpath_request = worker_request_with_source("file.worker.offpath", 1_300_000, source);
    offpath_request.snapshot.files[0].logical_path = "src/other.rs".to_owned();
    let (_, offpath) = retained_worker_artifact(&offpath_request, &pool);
    assert_eq!(offpath.authority.logical_path, "src/other.rs");
    assert_eq!(
        pool.stats().reused,
        2,
        "identical bytes at another path cannot alias the artifact"
    );
    assert_eq!(pool.stats().inserted, 3);

    // Retain a real source artifact while a complete production build borrows
    // it; compare that build with an independent cold build of the same input.
    pool.insert(key, &held);
    let owner = CodeIndexProductionOwnerV1::new(worker_config())
        .expect("borrowing owner")
        .with_physical_artifact_pool(pool.clone());
    let reused = owner
        .build(request, None, &UninterruptibleCodeIndexControlV1)
        .expect("production build borrows held artifact");
    assert_eq!(pool.stats().reused, 3);
    assert_eq!(owner.retained_parse_stats().full_extractions, 0);
    let cold = CodeIndexProductionOwnerV1::new(worker_config())
        .expect("cold owner")
        .build(
            worker_request_with_source("file.worker.shared", 1_200_000, source),
            None,
            &UninterruptibleCodeIndexControlV1,
        )
        .expect("independent cold build");

    assert_eq!(reused.manifest(), cold.manifest());
    assert_eq!(reused.chunks().chunks(), cold.chunks().chunks());
    assert_eq!(reused.edges(), cold.edges());
    drop(reused);

    drop((held, borrowed, foreign, changed, offpath));
    assert_eq!(
        pool.stats().resident,
        0,
        "the weak pool never extends an artifact's lifetime"
    );
    pool.release_dead_entries();
    assert_eq!(pool.stats().resident, 0);
}

#[test]
fn language_reuse_distinguishes_a_missing_grammar_from_invalid_snapshot_metadata() {
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let request = worker_request_with_source("file.worker.language", 1_100_000, b"fn main() {}");
    let generation = owner
        .build(request, None, &UninterruptibleCodeIndexControlV1)
        .unwrap();
    let manifest = generation.manifest();
    let mut snapshot = generation.snapshot().clone();
    let registry = StaticLanguageRegistry::try_new().unwrap();
    let current = |snapshot: &CodeSnapshotV1| {
        generation_language_revisions_are_current(
            &registry,
            manifest,
            snapshot,
            &UninterruptibleCodeIndexControlV1,
        )
    };
    assert!(current(&snapshot).unwrap());

    snapshot.files[0].language = Some(worker_id("unavailable"));
    assert!(!current(&snapshot).unwrap());

    snapshot.files[0].language = None;
    assert!(matches!(
        current(&snapshot),
        Err(CodeIndexProductionErrorV1::Contract(_))
    ));
}

#[test]
fn physical_artifact_reuse_rejects_a_stale_extractor_revision() {
    let source = b"mod inner { pub fn value() {} }\npub use inner::*;\n";
    let pool = SharedPhysicalCodeArtifactPoolV1::default();
    let seed = CodeIndexProductionOwnerV1::new(worker_config())
        .expect("seed production owner")
        .with_physical_artifact_pool(pool.clone());
    let generation = seed
        .build(
            worker_request_with_source("file.worker.pool", 1_100_000, source),
            None,
            &UninterruptibleCodeIndexControlV1,
        )
        .expect("seed generation");
    let mut stale = generation.files[0].as_ref().clone();
    stale.extraction.extractor_revision =
        ExtractorRevision::new("extractor.rust.v3").expect("historical extractor revision");
    stale.extraction.parser_import_rows_digest =
        canonical_sha256(&"historical import row schema").expect("historical row digest");
    stale.artifacts.imports.clear();
    let stale = Arc::new(stale);

    let request = worker_request_with_source("file.worker.pool", 1_200_000, source);
    let language = request.snapshot.files[0]
        .language
        .as_ref()
        .expect("Rust language");
    let registry = StaticLanguageRegistry::try_new().unwrap();
    let descriptor = registry
        .descriptor(language)
        .expect("compiled Rust descriptor");
    let reuse_key = physical_reuse_key(&worker_config(), &request.snapshot.files[0], descriptor)
        .expect("physical reuse key");
    pool.insert(reuse_key, &stale);

    let upgraded = CodeIndexProductionOwnerV1::new(worker_config())
        .expect("upgraded production owner")
        .with_physical_artifact_pool(pool);
    let rebuilt = upgraded
        .build(request, None, &UninterruptibleCodeIndexControlV1)
        .expect("stale pooled artifact is re-extracted");

    assert_eq!(
        rebuilt.files[0].extraction.extractor_revision.as_str(),
        "extractor.rust.v24"
    );
    assert!(
        rebuilt.files[0]
            .artifacts
            .imports
            .iter()
            .any(|row| row.is_public && row.is_glob),
        "replacement import evidence must have the v4 public-glob shape"
    );
}

#[test]
fn parallel_collection_returns_the_lowest_index_failure() {
    let visited = AtomicUsize::new(0);
    let items = (0..256_usize).collect::<Vec<_>>();

    let error = collect_bounded_ordered(&items, |item| {
        visited.fetch_add(1, Ordering::Relaxed);
        if *item == 2 || *item == 200 {
            Err(WorkerTestError::Mapping(*item))
        } else {
            Ok(*item)
        }
    })
    .expect_err("the mapping fails");

    assert_eq!(
        error,
        WorkerTestError::Mapping(2),
        "the reported failure must be the sequential one, not the first to finish"
    );
    assert!(visited.load(Ordering::Relaxed) > 0);
}

/// One malformed source file must not take the whole generation down with it.
/// A panicking per-file unit is contained and reported as that unit's typed
/// failure; every other file still runs to completion.
#[test]
fn parallel_collection_contains_a_panicking_unit_without_poisoning_the_rest() {
    let completed = AtomicUsize::new(0);
    let items = (0..256_usize).collect::<Vec<_>>();

    let previous_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let outcome = collect_bounded_ordered(&items, |item| {
        if *item == 200 {
            panic!("synthetic per-file panic");
        }
        completed.fetch_add(1, Ordering::Relaxed);
        Ok::<_, WorkerTestError>(*item)
    });
    std::panic::set_hook(previous_hook);

    let error = outcome.expect_err("a panicking unit must surface as a failure");
    assert_eq!(
        error,
        WorkerTestError::Parallelism(
            crate::parallelism::CodeIndexParallelismErrorV1::WorkerPanic {
                index: 200,
                message: "synthetic per-file panic".to_owned(),
            }
        ),
        "the panic must be reported as that unit's typed failure"
    );
    assert_eq!(
        completed.load(Ordering::Relaxed),
        items.len() - 1,
        "every non-panicking unit must still complete"
    );
}

/// A panic in a later unit must not mask an ordinary failure in an earlier
/// one: reported failure stays the lowest-index one, panic or not.
#[test]
fn parallel_collection_reports_the_lowest_index_failure_across_panics() {
    let items = (0..256_usize).collect::<Vec<_>>();

    let previous_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let error = collect_bounded_ordered(&items, |item| {
        assert_ne!(*item, 200, "synthetic per-file panic");
        if *item == 2 {
            Err(WorkerTestError::Mapping(*item))
        } else {
            Ok(*item)
        }
    })
    .expect_err("the mapping fails");
    std::panic::set_hook(previous_hook);

    assert_eq!(error, WorkerTestError::Mapping(2));
}

#[test]
fn concurrent_attribution_reads_share_success_without_blocking_cached_reads() {
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let published = owner.build(
        worker_request_with_source(
            "file.worker.attribution", 1_100_000,
            b"fn target() {}\n#[test] fn first() { target(); }\n#[test] fn second() { target(); }\n",
        ),
        None, &UninterruptibleCodeIndexControlV1,
    ).unwrap();
    let generation = Arc::new(published);
    let cloned_generation = (*generation).clone();
    assert_eq!(
        cloned_generation.test_attribution_read().provider_state,
        ProviderEvaluationStateV1::Indexing
    );
    let start = std::sync::Barrier::new(4);
    let reads = std::thread::scope(|scope| {
        let workers = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    start.wait();
                    generation
                        .prepare_test_attribution(&UninterruptibleCodeIndexControlV1)
                        .unwrap()
                        .read_test_attribution(&generation.manifest().generation_id)
                })
            })
            .collect::<Vec<_>>();
        workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert!(reads.iter().all(|read| Arc::ptr_eq(&reads[0], read)));
    let _building = generation.attribution_build.lock().unwrap();
    assert!(generation.retained_bytes() > 0);
    let cached = generation
        .prepare_test_attribution(&UninterruptibleCodeIndexControlV1)
        .unwrap()
        .read_test_attribution(&generation.manifest().generation_id);
    assert!(Arc::ptr_eq(&reads[0], &cached));
    assert!(Arc::ptr_eq(
        &cached,
        &cloned_generation.test_attribution_read()
    ));
    assert_eq!(
        cloned_generation.manifest().generation_id,
        generation.manifest().generation_id
    );
}

#[test]
fn failed_attribution_build_can_retry_and_resident_accounting_never_waits_for_it() {
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let published = owner
        .build(
            worker_request_with_source(
                "file.worker.attribution-retry",
                1_100_000,
                b"fn target() {}\n#[test] fn test() { target(); }\n",
            ),
            None,
            &UninterruptibleCodeIndexControlV1,
        )
        .unwrap();
    let mut generation = (*Arc::new(published)).clone();
    let files = std::mem::take(&mut generation.snapshot.files);
    assert!(
        generation
            .prepare_test_attribution(&UninterruptibleCodeIndexControlV1)
            .is_err()
    );
    assert!(generation.attribution.get().is_none());
    assert_eq!(
        generation.test_attribution_read().provider_state,
        ProviderEvaluationStateV1::Failed
    );
    {
        let _building = generation.attribution_build.lock().unwrap();
        assert!(generation.retained_bytes() > 0);
        let warming = generation.test_attribution_read();
        assert_eq!(warming.provider_state, ProviderEvaluationStateV1::Indexing);
        assert!(warming.evidence.is_none());
    }
    generation.snapshot.files = files;
    assert!(
        generation
            .prepare_test_attribution(&UninterruptibleCodeIndexControlV1)
            .is_ok()
    );
    assert!(generation.attribution.get().is_some());
}

#[test]
fn attribution_preparation_checks_cancellation_and_can_retry() {
    struct CancelAfterChecks(std::sync::atomic::AtomicUsize);
    impl CodeIndexExecutionControlV1 for CancelAfterChecks {
        fn is_cancelled(&self) -> bool {
            self.0.fetch_add(1, std::sync::atomic::Ordering::Relaxed) >= 8
        }
        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let published = owner.build(worker_request_with_source(
        "file.worker.attribution-cancel", 1_100_000,
        b"fn target() {}\n#[test] fn first() { target(); }\n#[test] fn second() { first(); }\n",
    ), None, &UninterruptibleCodeIndexControlV1).unwrap();
    let generation = Arc::new(published);
    let control = CancelAfterChecks(std::sync::atomic::AtomicUsize::new(0));
    assert!(matches!(
        generation.prepare_test_attribution(&control),
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::Cancelled
        ))
    ));
    let cancelled = generation.test_attribution_read();
    assert_eq!(
        cancelled.provider_state,
        ProviderEvaluationStateV1::Cancelled
    );
    assert!(cancelled.evidence.is_none());
    assert!(generation.attribution.get().is_none());
    generation
        .prepare_test_attribution(&UninterruptibleCodeIndexControlV1)
        .unwrap();
    assert!(generation.test_attribution_read().evidence.is_some());
}

#[test]
fn published_validation_keeps_refusals_typed_and_restores_its_charge() {
    struct CancelWhileCharged(std::sync::atomic::AtomicBool);
    impl CodeIndexExecutionControlV1 for CancelWhileCharged {
        fn is_cancelled(&self) -> bool {
            self.0.load(Ordering::Relaxed)
        }
        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let control = &UninterruptibleCodeIndexControlV1;
    let parent = owner
        .build(
            worker_request_with_source("file.before", 1_100_000, b"pub fn keep() {}\n"),
            None,
            control,
        )
        .unwrap();
    let next = owner
        .build(
            worker_request_with_source(
                "file.after",
                1_200_000,
                b"pub fn keep() {}\npub fn added() {}\n",
            ),
            Some(&parent),
            control,
        )
        .unwrap();
    assert!(
        next.projection.request().changes.reused_count > 0,
        "an edited file that keeps a function lists reused pairs"
    );

    let mut charges = Vec::new();
    next.validate(64, control, |bytes| {
        charges.push(bytes);
        Ok(())
    })
    .unwrap();
    assert!(charges.len() == 2 && charges[0] > 64 && charges[1] == 64);

    let cancelling = CancelWhileCharged(std::sync::atomic::AtomicBool::new(false));
    let mut interrupted_charges = Vec::new();
    let interrupted = next.validate(64, &cancelling, |bytes| {
        interrupted_charges.push(bytes);
        cancelling.0.store(bytes > 64, Ordering::Relaxed);
        Ok(())
    });
    assert!(matches!(
        interrupted,
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::Cancelled
        ))
    ));
    assert_eq!(interrupted_charges, charges);

    assert!(matches!(
        next.validate(64, control, |_| {
            Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(
                "test validation limit".to_owned(),
            ))
        }),
        Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(_))
    ));
}

#[test]
fn candidate_refusal_preserves_parent_and_releases_construction_memory() {
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let control = &UninterruptibleCodeIndexControlV1;
    let parent = owner
        .build(
            worker_request_with_source("file.held", 1100000, b"fn first() {}"),
            None,
            control,
        )
        .unwrap();
    let mut request = worker_request_with_source("file.edited", 1200000, b"fn second() {}");
    let ledger = construction_ledger(1024);
    request.resident_memory = ledger.clone();
    assert!(matches!(
        owner.build(request.clone(), Some(&parent), control),
        Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(_))
    ));
    assert_eq!(ledger.snapshot().used_bytes, 0);
    assert_eq!(parent.symbols.symbols[0].simple_name, "first");
    request.resident_memory = construction_ledger(64 * 1024 * 1024);
    let next = owner.build(request, Some(&parent), control).unwrap();
    assert_eq!(next.symbols.symbols[0].simple_name, "second");
}

#[test]
fn a_cancelled_plan_reports_the_interruption_before_hashing_captures() {
    struct Switch(std::sync::atomic::AtomicBool);

    impl CodeIndexExecutionControlV1 for Switch {
        fn is_cancelled(&self) -> bool {
            self.0.load(Ordering::Relaxed)
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let owner = CodeIndexProductionOwnerV1::new(worker_config()).expect("production owner");
    let mut request =
        worker_request_with_source("file.worker.cancelled", 1_100_000, b"pub fn target() {}\n");
    request.captured_files[0].source_bytes = Arc::from(&b"pub fn other() {}\n"[..]);
    let control = Switch(false.into());
    let materialize = |cancelled| {
        control.0.store(false, Ordering::Relaxed);
        let plan = owner
            .prepare_build(request.clone(), None, &control)
            .expect("the plan does not read captures");
        control.0.store(cancelled, Ordering::Relaxed);
        plan.materialize().map(|_| ())
    };
    assert!(matches!(
        materialize(true),
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::Cancelled
        ))
    ));
    assert!(matches!(
        materialize(false),
        Err(CodeIndexProductionErrorV1::Input(
            CodeIndexInputErrorV1::ContentDigestMismatch
        ))
    ));
}
