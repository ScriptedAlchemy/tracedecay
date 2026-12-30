use std::num::NonZeroU64;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use tracedecay_domain::{ChunkerRevision, LanguageId, UtcMicros};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, ProcessResidentSampleV1, ResidentMemoryPressureV1,
    detected_process_resident_memory_limit_v1,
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
        project_id: worker_id("project.worker"),
        repository: worker_id("repository.worker"),
        chunker_revision: worker_id::<ChunkerRevision>("chunker.v2"),
    }
}

pub(super) fn worker_request(file_occurrence: &str, source: &[u8]) -> CodeIndexBuildRequestV1 {
    let file = CodeSnapshotFileV1 {
        file_occurrence_id: worker_id(file_occurrence),
        logical_path: "src/lib.rs".to_owned(),
        language: Some(worker_id::<LanguageId>("rust")),
        content_digest: ContentDigest::of_bytes(source),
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
            content_identity: ContentDigest::of_bytes(source),
            captured_at: UtcMicros(1_000_000),
            files: vec![file.clone()],
            omitted_sources: Vec::new(),
        },
        captured_files: vec![CodeIndexCapturedFileV1 {
            file_occurrence_id: file.file_occurrence_id,
            source_bytes: Arc::from(source),
        }],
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
    let request = worker_request(
        "file.worker.panic-source",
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

    owner
        .build(request, None, &UninterruptibleCodeIndexControlV1)
        .expect("the owner can retry after a file panic");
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

fn attributed() -> CodeIndexPublishedGenerationV1 {
    let source =
        b"fn target() {}\n#[test]\nfn first() { target(); }\n#[test]\nfn second() { first(); }\n";
    CodeIndexProductionOwnerV1::new(worker_config())
        .unwrap()
        .build(
            worker_request("file.worker.attribution", source),
            None,
            &UninterruptibleCodeIndexControlV1,
        )
        .unwrap()
}

fn root_names(generation: &CodeIndexPublishedGenerationV1, words: &[u64]) -> Vec<String> {
    let symbols = &generation.symbols().symbols;
    let mut names = (0..symbols.len())
        .filter(|&row| words[row / 64] >> (row % 64) & 1 == 1)
        .map(|row| symbols[row].simple_name.clone())
        .collect::<Vec<_>>();
    names.sort();
    names
}

#[test]
fn concurrent_reads_share_one_selection_of_test_roots() {
    let generation = attributed();
    assert_eq!(generation.test_provider_state(), "indexing");
    let before = generation.retained_bytes();
    let start = std::sync::Barrier::new(4);
    let reads = std::thread::scope(|scope| {
        let workers = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    start.wait();
                    generation
                        .prepare_test_attribution(&UninterruptibleCodeIndexControlV1)
                        .unwrap()
                        .root_words()
                })
            })
            .collect::<Vec<_>>();
        workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert!(reads.iter().all(|read| Arc::ptr_eq(&reads[0], read)));
    assert_eq!(root_names(&generation, &reads[0]), ["first", "second"]);
    // The roots are charged once they exist.
    assert_eq!(generation.retained_bytes(), before + 8);
}

/// Answers `false` this many times, then `true`.
struct CancelAfter(AtomicUsize);

impl CodeIndexExecutionControlV1 for CancelAfter {
    fn is_cancelled(&self) -> bool {
        self.0
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |left| {
                left.checked_sub(1)
            })
            .is_err()
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

#[test]
fn a_refused_selection_keeps_nothing_and_can_retry() {
    let generation = attributed();
    let mut cancelled = 0;
    while let Err(error) =
        generation.prepare_test_attribution(&CancelAfter(AtomicUsize::new(cancelled)))
    {
        assert!(matches!(
            error,
            CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::Cancelled)
        ));
        assert_eq!(generation.test_provider_state(), "indexing");
        cancelled += 1;
    }
    assert!(cancelled > 0, "selection never asked whether to stop");
    assert!(generation.test_roots.get().is_some());
}

/// `first` reaches itself and `target`, and `second` reaches all three, so the
/// tests reach five symbols in total.
#[test]
fn roots_over_the_reach_limit_are_unknown_and_not_empty() {
    let generation = attributed();
    let control = &UninterruptibleCodeIndexControlV1;
    let smallest = (0..16)
        .find(|&limit| generation.select_test_roots(limit, control).is_ok())
        .expect("a small generation fits");
    assert_eq!(smallest, 5);
    assert!(matches!(
        generation.select_test_roots(smallest - 1, control),
        Err(CodeIndexProductionErrorV1::TestAttributionLimit)
    ));
    let words = generation.select_test_roots(smallest, control).unwrap();
    assert_eq!(root_names(&generation, &words), ["first", "second"]);
}

#[test]
fn candidate_refusal_preserves_parent_and_releases_construction_memory() {
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let control = &UninterruptibleCodeIndexControlV1;
    let parent = owner
        .build(worker_request("file.held", b"fn first() {}"), None, control)
        .unwrap();
    let mut request = worker_request("file.edited", b"fn second() {}");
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
    struct Switch(AtomicBool);

    impl CodeIndexExecutionControlV1 for Switch {
        fn is_cancelled(&self) -> bool {
            self.0.load(Ordering::Relaxed)
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }
    }

    let owner = CodeIndexProductionOwnerV1::new(worker_config()).expect("production owner");
    let mut request = worker_request("file.worker.cancelled", b"pub fn target() {}\n");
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
