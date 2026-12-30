use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tracedecay_domain::configuration::CodeIndexWorkerSelectionV1;

use super::super::increment_tests::request;
use super::super::worker_tests::{PanicOnFileWorker, worker_config, worker_request};
use super::super::{
    CodeIndexBuildRequestV1, CodeIndexInterruptionV1, CodeIndexProductionOwnerV1,
    UninterruptibleCodeIndexControlV1,
};
use super::{
    CodeIndexExecutionControlV1, CodeIndexPresealWorkPhaseV1, CodeIndexPresealWorkV1, Error,
};
use crate::parallelism::{CodeIndexParallelismErrorV1, CodeIndexWorkerRuntimeV1};

/// Paths and occurrences sort in opposite directions.
fn two_files() -> CodeIndexBuildRequestV1 {
    let mut request = worker_request("file.z", b"pub fn first() { second(); }\n");
    let mut other = worker_request("file.a", b"pub fn second() {}\n");
    other.snapshot.files[0].logical_path = "src/second.rs".to_owned();
    request.snapshot.files.append(&mut other.snapshot.files);
    request.captured_files.append(&mut other.captured_files);
    request
}

/// Cancel once the first file has been admitted into the table.
struct CancelAfterFirstFile(AtomicBool);

impl CodeIndexExecutionControlV1 for CancelAfterFirstFile {
    fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }

    fn observed_preseal_work(&self, work: CodeIndexPresealWorkV1) {
        assert_eq!(work.phase, CodeIndexPresealWorkPhaseV1::ParseEvidence);
        assert_eq!((work.completed_items, work.total_items), (1, Some(2)));
        self.0.store(true, Ordering::Relaxed);
    }
}

#[test]
fn cancelled_fill_drops_its_prefix_and_charge_and_can_retry() {
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let request = two_files();
    let memory = request.resident_memory.clone();
    let error = owner
        .build(
            request.clone(),
            None,
            &CancelAfterFirstFile(AtomicBool::new(false)),
        )
        .expect_err("a cancelled fill cannot publish");
    assert!(matches!(
        error,
        Error::Interrupted(CodeIndexInterruptionV1::Cancelled)
    ));
    assert_eq!(memory.snapshot().used_bytes, 0);

    let generation = owner
        .build(request, None, &UninterruptibleCodeIndexControlV1)
        .unwrap();
    let occurrences = generation
        .files
        .iter()
        .map(|file| file.file_occurrence_id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(occurrences, ["file.a", "file.z"]);
}

#[test]
fn mixed_window_panic_preserves_source_position_and_releases_the_shared_handle() {
    let runtime = CodeIndexWorkerRuntimeV1::build(
        CodeIndexWorkerSelectionV1::Exact { workers: 2 },
        2,
        1 << 40,
    )
    .unwrap();
    let _entered = runtime.enter();
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let shared = ("a.rs", "rust", "pub fn same() {}");
    let parent = owner
        .build(request(&[shared]), None, &UninterruptibleCodeIndexControlV1)
        .unwrap();
    let mut child = request(&[shared, ("b.rs", "rust", "pub fn new() {}")]);
    child.captured_files.remove(0);
    let memory = child.resident_memory.clone();
    let refs = Arc::strong_count(&parent.files[0]);
    let error = owner
        .build(child, Some(&parent), &PanicOnFileWorker::new())
        .unwrap_err();
    let Error::SourceFilePanicked {
        logical_path,
        source,
        ..
    } = error
    else {
        panic!("the fresh file must own the worker failure");
    };
    assert_eq!(logical_path, "b.rs");
    assert!(matches!(
        *source,
        Error::Parallelism(CodeIndexParallelismErrorV1::WorkerPanic { index: 1, .. })
    ));
    assert_eq!(Arc::strong_count(&parent.files[0]), refs);
    assert_eq!(memory.snapshot().used_bytes, 0);
}

#[test]
fn a_step_panic_reaches_the_caller_after_the_table_is_released() {
    struct PanicAfterFirstFile;
    impl CodeIndexExecutionControlV1 for PanicAfterFirstFile {
        fn is_cancelled(&self) -> bool {
            false
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }

        fn observed_preseal_work(&self, _: CodeIndexPresealWorkV1) {
            panic!("observer stopped");
        }
    }
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let request = two_files();
    let memory = request.resident_memory.clone();
    let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        owner.build(request, None, &PanicAfterFirstFile)
    }))
    .expect_err("the panic is not swallowed");
    assert_eq!(panic.downcast_ref::<&str>(), Some(&"observer stopped"));
    assert_eq!(memory.snapshot().used_bytes, 0);
}
