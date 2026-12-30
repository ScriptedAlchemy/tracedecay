//! Rust work on Blood's indexing thread and task pool. Blood decides the width.

use std::any::Any;
use std::cell::Cell;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::sync::{Mutex, PoisonError};

use thiserror::Error;
use tracedecay_domain::research::release_thread_canonical_scratch;

// Blood targets 64-bit hosts.
unsafe extern "C" {
    fn td_indexing_worker_target(total_cores: usize) -> usize;
    fn td_index_width(
        workers: usize,
        logical_cpus: usize,
        available_bytes: u64,
        text: *mut u8,
        text_len: usize,
    ) -> i64;
    fn td_run_index_root(callback: usize, context: usize) -> bool;
    fn td_run_index_units(count: usize, workers: usize, run: usize, context: usize) -> bool;
    fn blood_last_trap_code() -> i32;
}

/// Automatic width for a host with `total_cores`.
#[must_use]
pub fn indexing_worker_target(total_cores: usize) -> usize {
    // SAFETY: the scalar query is total for every input.
    unsafe { td_indexing_worker_target(total_cores) }
}

/// The width of one job, or Blood's refusal. `None` asks for the automatic
/// width.
pub fn index_width(
    exact: Option<usize>,
    logical_cpus: usize,
    available_bytes: u64,
) -> Result<usize, String> {
    let mut text = [0; 256];
    // SAFETY: Blood borrows the buffer exclusively for this call.
    let (answer, trap) = unsafe {
        let answer = td_index_width(
            exact.unwrap_or(0),
            logical_cpus,
            available_bytes,
            text.as_mut_ptr(),
            text.len(),
        );
        (answer, blood_last_trap_code())
    };
    if answer > 0 {
        return Ok(answer as usize);
    }
    match text.get(..answer.unsigned_abs() as usize) {
        Some(refusal) if !refusal.is_empty() => Err(String::from_utf8_lossy(refusal).into_owned()),
        _ => Err(format!("invalid code-index width (trap {trap})")),
    }
}

#[derive(Clone, Debug, Eq, Error, PartialEq)]
pub enum CodeIndexParallelismErrorV1 {
    #[error("code-index worker pool is unavailable: {message}")]
    PoolBuild { message: String },
    /// A per-item unit fanned out on the indexing pool panicked. Per-file work
    /// runs over arbitrary user source, so a malformed input must be contained
    /// to its own unit and named, never allowed to unwind out of the pool and
    /// take an entire generation with it.
    #[error("code-index worker unit {index} panicked: {message}")]
    WorkerPanic { index: usize, message: String },
}

impl CodeIndexParallelismErrorV1 {
    /// Recover the panic message from a caught unwind payload, falling back to
    /// a stable label when the payload is not a string.
    #[must_use]
    pub fn from_panic_payload(index: usize, payload: &(dyn Any + Send)) -> Self {
        let message = payload
            .downcast_ref::<&'static str>()
            .map(|text| (*text).to_owned())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "non-string panic payload".to_owned());
        Self::WorkerPanic { index, message }
    }
}

thread_local! {
    /// The width of this thread's job. Zero is the host's automatic width.
    static WIDTH: Cell<usize> = const { Cell::new(0) };
    static ON_INDEX_THREAD: Cell<bool> = const { Cell::new(false) };
}

/// Indexing width callers should fan out to.
#[must_use]
pub fn indexing_workers() -> usize {
    match WIDTH.with(Cell::get) {
        0 => indexing_worker_target(std::thread::available_parallelism().map_or(1, usize::from)),
        width => width,
    }
}

/// Force the indexing width for an equivalence test.
///
/// Width is sizing policy, never semantics: the same inputs must produce the
/// same generation bytes at any width. This exists so one test process can
/// build a fixture at width 1 and at full width and compare the sealed
/// digests directly. Production sizing comes from [`install`].
#[cfg(any(test, feature = "test-helpers"))]
pub fn force_indexing_workers_for_test(workers: usize) {
    WIDTH.with(|width| width.set(workers.max(1)));
}

/// Restore production sizing after [`force_indexing_workers_for_test`].
#[cfg(any(test, feature = "test-helpers"))]
pub fn clear_forced_indexing_workers_for_test() {
    WIDTH.with(|width| width.set(0));
}

struct RootOperation<F, R> {
    workers: usize,
    operation: Option<F>,
    result: Option<std::thread::Result<R>>,
}

unsafe extern "C" fn enter_root<F: FnOnce() -> R, R>(context: usize) {
    // SAFETY: install lends this value to one thread and does not touch it
    // until Blood has joined that thread.
    let root = unsafe { &mut *(context as *mut RootOperation<F, R>) };
    // The thread ends with this job, so nothing has to be restored.
    WIDTH.with(|width| width.set(root.workers));
    ON_INDEX_THREAD.with(|flag| flag.set(true));
    root.result = root
        .operation
        .take()
        .map(|operation| catch_unwind(AssertUnwindSafe(operation)));
}

/// Run `operation` on an indexing thread at the given width and wait for it.
///
/// The outermost call starts one Blood thread with the stack an extractor
/// needs. A call from that thread runs in place and keeps its width.
pub fn install<R, F>(workers: usize, operation: F) -> Result<R, CodeIndexParallelismErrorV1>
where
    F: FnOnce() -> R + Send,
    R: Send,
{
    let _span = tracedecay_domain::telemetry::span("code_index.workers.install");
    if ON_INDEX_THREAD.with(Cell::get) {
        return Ok(operation());
    }
    let mut root = RootOperation {
        workers,
        operation: Some(operation),
        result: None,
    };
    // SAFETY: Blood joins the thread before returning, F and R are Send, and
    // the callback contains every unwind.
    let (started, trap) = unsafe {
        let started = td_run_index_root(
            enter_root::<F, R> as *const () as usize,
            std::ptr::from_mut(&mut root) as usize,
        );
        (started, blood_last_trap_code())
    };
    match root.result {
        Some(Err(payload)) => resume_unwind(payload),
        Some(Ok(value)) if started => Ok(value),
        _ if trap == 0 => Err(CodeIndexParallelismErrorV1::PoolBuild {
            message: "the indexing thread could not start".to_owned(),
        }),
        _ => Err(CodeIndexParallelismErrorV1::PoolBuild {
            message: format!("the indexing thread failed (trap {trap})"),
        }),
    }
}

type Unit<'a> = &'a (dyn Fn(usize) + Sync);

unsafe extern "C" fn run_unit(context: usize, index: usize) {
    // SAFETY: map_ordered keeps this shared closure alive until every lane
    // joins. The closure contains its own unwinds.
    let unit = unsafe { &*(context as *const Unit<'_>) };
    unit(index);
    // Pool threads outlive the job, so a unit leaves no hashing buffers there.
    if !ON_INDEX_THREAD.with(Cell::get) {
        release_thread_canonical_scratch();
    }
}

/// Run every unit and return the results in index order. A panic resumes here
/// once every unit has run, lowest index first.
pub(crate) fn map_ordered<R: Send>(
    count: usize,
    unit: impl Fn(usize) -> R + Sync,
) -> Result<Vec<R>, CodeIndexParallelismErrorV1> {
    let rows: Vec<Mutex<Option<std::thread::Result<R>>>> =
        (0..count).map(|_| Mutex::new(None)).collect();
    let run: Unit<'_> = &|index| {
        let row = catch_unwind(AssertUnwindSafe(|| unit(index)));
        *rows[index].lock().unwrap_or_else(PoisonError::into_inner) = Some(row);
    };
    let (complete, trap) = install(indexing_workers(), || {
        // SAFETY: the closure is Sync and Blood joins every lane before it
        // returns.
        unsafe {
            let complete = td_run_index_units(
                count,
                indexing_workers(),
                run_unit as *const () as usize,
                std::ptr::from_ref(&run) as usize,
            );
            (complete, blood_last_trap_code())
        }
    })?;
    if !complete {
        return Err(CodeIndexParallelismErrorV1::PoolBuild {
            message: format!("an indexing lane failed (trap {trap})"),
        });
    }
    rows.into_iter()
        .enumerate()
        .map(
            |(index, row)| match row.into_inner().unwrap_or_else(PoisonError::into_inner) {
                Some(Ok(row)) => Ok(row),
                Some(Err(payload)) => resume_unwind(payload),
                None => Err(CodeIndexParallelismErrorV1::PoolBuild {
                    message: format!("code-index worker unit {index} did not run"),
                }),
            },
        )
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An operator chain one level short of the nesting limit is kept whole,
    /// so an extractor walks all of it. The indexing thread and every lane
    /// must give that walk the stack it needs.
    #[test]
    fn every_indexing_thread_extracts_a_chain_just_below_the_nesting_limit() {
        use tracedecay_code_extraction::LanguageRegistry;
        use tracedecay_code_extraction::depth::MAX_TREE_DEPTH;
        // At the top of a file the chain is recovered syntax, which an
        // extractor walks more deeply than a function body.
        let source = format!("fn after() {{}}\n1{}\n", " + 1".repeat(MAX_TREE_DEPTH - 10));
        let extract = || {
            let registry = LanguageRegistry::new();
            let extractor = registry.extractor_for_file("deep.rs").expect("rust");
            let names = extractor
                .extract_artifact("deep.rs", &source)
                .result
                .nodes
                .into_iter()
                .map(|node| node.name)
                .collect::<Vec<_>>();
            names.iter().any(|found| found == "after")
        };
        assert!(install(1, extract).expect("indexing thread"));
        let lanes = install(2, || map_ordered(8, |_| extract())).expect("indexing thread");
        assert_eq!(lanes, Ok(vec![true; 8]));
    }

    #[test]
    fn nested_installs_stay_on_the_one_indexing_thread() {
        let current = || (std::thread::current().id(), indexing_workers());
        let (outer, inner) =
            install(3, || (current(), install(5, current).expect("nested"))).expect("thread");
        assert_ne!(outer.0, current().0);
        assert_eq!((outer.1, inner), (3, outer));
    }

    /// The lowest panic wins at any width, and the next fan-out still works.
    #[test]
    fn a_unit_panic_reaches_the_caller_after_every_unit_ran() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        for workers in [1, 2] {
            let ran = AtomicUsize::new(0);
            let panic = catch_unwind(AssertUnwindSafe(|| {
                install(workers, || {
                    map_ordered(64, |index| {
                        ran.fetch_add(1, Ordering::SeqCst);
                        assert!(index < 5, "unit {index}");
                    })
                })
            }))
            .expect_err("the panic is not swallowed");
            assert_eq!(
                panic.downcast_ref::<String>().map(String::as_str),
                Some("unit 5")
            );
            assert_eq!(ran.into_inner(), 64);
            let next = install(workers, || map_ordered(2, |index| index)).expect("thread");
            assert_eq!(next, Ok(vec![0, 1]));
        }
    }

    #[test]
    fn a_width_refusal_keeps_its_text() {
        assert_eq!(index_width(None, 2, 1 << 40), Ok(2));
        assert_eq!(index_width(Some(1), 1, 1 << 40), Ok(1));
        assert_eq!(
            index_width(Some(17), 8, 1 << 40),
            Err("explicit code-index width 17 exceeds the 8 available logical CPUs".to_owned())
        );
    }
}
