//! Blood admits each owner's worker width and schedules its work on the
//! process-wide task pool. Background CPU permits hold every owner to its own
//! width there, and each unit runs under the owner that started it.

use std::any::Any;
use std::cell::{Cell, RefCell};
use std::fmt;
use std::marker::PhantomData;
use std::num::NonZeroUsize;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::sync::{Arc, Mutex, PoisonError};

use tracedecay_code_extraction::depth::EXTRACTION_STACK_BYTES;
use tracedecay_domain::configuration::{
    CodeIndexWorkerLimitingReasonV1, CodeIndexWorkerSelectionV1, CodeIndexWorkerStatusV1,
};
use tracedecay_domain::research::release_thread_canonical_scratch;
use tracedecay_process_resources::background_cpu::{BackgroundCpuErrorV1, ProcessBackgroundCpuV1};

#[repr(C)]
#[derive(Default)]
struct WorkerAllocation {
    effective_workers: usize,
    available_logical_cpus: usize,
    memory_safe_workers: usize,
}

// Blood targets 64-bit hosts.
unsafe extern "C" {
    fn td_indexing_worker_target(total_cores: usize) -> usize;
    fn td_memory_safe_worker_count(available_bytes: u64) -> usize;
    fn td_worker_reservation_bytes(workers: usize) -> u64;
    fn td_allocate_index_workers(
        exact: bool,
        workers: u16,
        logical_cpus: usize,
        available_bytes: u64,
        allocation: *mut WorkerAllocation,
    ) -> u32;
    fn td_run_index_root(callback: usize, context: usize, stack_bytes: usize) -> u32;
    fn td_run_index_units(
        count: usize,
        lanes: usize,
        run: usize,
        leave: usize,
        context: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// Automatic width for a host with `total_cores`.
#[must_use]
pub fn indexing_worker_target(total_cores: usize) -> usize {
    // SAFETY: the scalar query is total for every input.
    unsafe { td_indexing_worker_target(total_cores) }
}

/// Workers whose scratch fits beside the process headroom.
#[must_use]
pub fn memory_safe_worker_count(available_bytes: u64) -> usize {
    // SAFETY: the scalar query is total for every input.
    unsafe { td_memory_safe_worker_count(available_bytes) }
}

#[must_use]
pub fn worker_reservation_bytes(workers: usize) -> u64 {
    // SAFETY: the scalar query is total for every input.
    unsafe { td_worker_reservation_bytes(workers) }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CodeIndexWorkerPlanErrorV1 {
    InvalidAllocation {
        decision: u32,
        trap: i32,
    },
    NoMemorySafeWorker {
        available_bytes: u64,
    },
    InvalidExactWorkerCount {
        workers: u16,
    },
    ExplicitWidthExceedsLogicalCpus {
        requested_workers: usize,
        available_logical_cpus: usize,
    },
    ExplicitWidthExceedsMemorySafe {
        requested_workers: usize,
        memory_safe_workers: usize,
    },
    BackgroundCpu(BackgroundCpuErrorV1),
}

impl fmt::Display for CodeIndexWorkerPlanErrorV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidAllocation { decision, trap } => write!(
                formatter,
                "invalid code-index worker allocation (decision {decision}, trap {trap})"
            ),
            Self::NoMemorySafeWorker { available_bytes } => write!(
                formatter,
                "code-index worker admission needs {} scratch bytes after non-worker headroom, but only {available_bytes} total bytes are available",
                worker_reservation_bytes(1)
            ),
            Self::InvalidExactWorkerCount { workers } => write!(
                formatter,
                "exact code-index worker count must be positive, got {workers}"
            ),
            Self::ExplicitWidthExceedsLogicalCpus {
                requested_workers,
                available_logical_cpus,
            } => write!(
                formatter,
                "explicit code-index width {requested_workers} exceeds the {available_logical_cpus} available logical CPUs"
            ),
            Self::ExplicitWidthExceedsMemorySafe {
                requested_workers,
                memory_safe_workers,
            } => write!(
                formatter,
                "explicit code-index width {requested_workers} exceeds the memory-safe width {memory_safe_workers}"
            ),
            Self::BackgroundCpu(error) => write!(formatter, "{error}"),
        }
    }
}

impl std::error::Error for CodeIndexWorkerPlanErrorV1 {}

impl From<BackgroundCpuErrorV1> for CodeIndexWorkerPlanErrorV1 {
    fn from(error: BackgroundCpuErrorV1) -> Self {
        Self::BackgroundCpu(error)
    }
}

struct InstalledCodeIndexWorkerRuntimeV1 {
    status: CodeIndexWorkerStatusV1,
    background_cpu: ProcessBackgroundCpuV1,
}

/// One owner's worker runtime: its plan and background CPU authority.
///
/// Work reaches the runtime its caller entered with [`Self::enter`]. Every
/// unit of a fan-out enters the same runtime, so it meters against the owner
/// that started it.
#[derive(Clone)]
pub struct CodeIndexWorkerRuntimeV1(Arc<InstalledCodeIndexWorkerRuntimeV1>);

/// Scope in which [`install`] and the leaf admission helpers on this thread
/// use the entered runtime. Restores the previous scope on drop.
pub struct EnteredCodeIndexWorkerRuntimeV1 {
    previous: Option<Arc<InstalledCodeIndexWorkerRuntimeV1>>,
    _thread_bound: PhantomData<*const ()>,
}

thread_local! {
    static ENTERED_RUNTIME: RefCell<Option<Arc<InstalledCodeIndexWorkerRuntimeV1>>> =
        const { RefCell::new(None) };
    /// Whether this thread is running code-index work on a Blood stack.
    static ON_INDEX_THREAD: Cell<bool> = const { Cell::new(false) };
}

fn enter_runtime(
    runtime: Option<Arc<InstalledCodeIndexWorkerRuntimeV1>>,
) -> EnteredCodeIndexWorkerRuntimeV1 {
    EnteredCodeIndexWorkerRuntimeV1 {
        previous: ENTERED_RUNTIME.with(|slot| slot.replace(runtime)),
        _thread_bound: PhantomData,
    }
}

impl CodeIndexWorkerRuntimeV1 {
    /// Build a runtime for one owner. The width comes from these inputs alone,
    /// so owners that coexist in one process never size from each other.
    pub fn build(
        configured: CodeIndexWorkerSelectionV1,
        available_logical_cpus: usize,
        available_memory_bytes: u64,
    ) -> Result<Self, CodeIndexWorkerPlanErrorV1> {
        let (width, status) =
            worker_plan_from(configured, available_logical_cpus, available_memory_bytes)?;
        Ok(Self(Arc::new(InstalledCodeIndexWorkerRuntimeV1 {
            status,
            background_cpu: ProcessBackgroundCpuV1::new(width)?,
        })))
    }

    #[must_use]
    pub fn status(&self) -> CodeIndexWorkerStatusV1 {
        self.0.status
    }

    /// Route this thread's code-index work to this runtime until the guard
    /// drops.
    #[must_use]
    pub fn enter(&self) -> EnteredCodeIndexWorkerRuntimeV1 {
        enter_runtime(Some(Arc::clone(&self.0)))
    }
}

impl Drop for EnteredCodeIndexWorkerRuntimeV1 {
    fn drop(&mut self) {
        let previous = self.previous.take();
        ENTERED_RUNTIME.with(|slot| *slot.borrow_mut() = previous);
    }
}

/// The runtime this thread's work belongs to.
fn current_runtime() -> Option<Arc<InstalledCodeIndexWorkerRuntimeV1>> {
    ENTERED_RUNTIME.with(|slot| slot.borrow().clone())
}

fn detected_cores() -> usize {
    std::thread::available_parallelism().map_or(1, usize::from)
}

fn saturating_u16(value: usize) -> u16 {
    u16::try_from(value).unwrap_or(u16::MAX)
}

fn worker_plan_from(
    configured: CodeIndexWorkerSelectionV1,
    available_logical_cpus: usize,
    available_memory_bytes: u64,
) -> Result<(NonZeroUsize, CodeIndexWorkerStatusV1), CodeIndexWorkerPlanErrorV1> {
    let (exact, workers) = match configured {
        CodeIndexWorkerSelectionV1::Automatic {} => (false, 0),
        CodeIndexWorkerSelectionV1::Exact { workers } => (true, workers),
    };
    let mut allocation = WorkerAllocation::default();
    // SAFETY: Blood exclusively borrows this initialized C record for the call.
    let (decision, trap) = unsafe {
        let decision = td_allocate_index_workers(
            exact,
            workers,
            available_logical_cpus,
            available_memory_bytes,
            &mut allocation,
        );
        (decision, blood_last_trap_code())
    };
    let invalid = CodeIndexWorkerPlanErrorV1::InvalidAllocation { decision, trap };
    let limiting_reason = match (decision, trap) {
        (1, 0) => CodeIndexWorkerLimitingReasonV1::AutomaticAllCores,
        (2, 0) => CodeIndexWorkerLimitingReasonV1::AutomaticHalfCores,
        (3, 0) => CodeIndexWorkerLimitingReasonV1::ResidentMemory,
        (4, 0) => CodeIndexWorkerLimitingReasonV1::ConfiguredExact,
        (5, 0) => return Err(CodeIndexWorkerPlanErrorV1::InvalidExactWorkerCount { workers }),
        (6, 0) => {
            return Err(CodeIndexWorkerPlanErrorV1::NoMemorySafeWorker {
                available_bytes: available_memory_bytes,
            });
        }
        (7, 0) => {
            return Err(
                CodeIndexWorkerPlanErrorV1::ExplicitWidthExceedsLogicalCpus {
                    requested_workers: usize::from(workers),
                    available_logical_cpus: allocation.available_logical_cpus,
                },
            );
        }
        (8, 0) => {
            return Err(CodeIndexWorkerPlanErrorV1::ExplicitWidthExceedsMemorySafe {
                requested_workers: usize::from(workers),
                memory_safe_workers: allocation.memory_safe_workers,
            });
        }
        _ => return Err(invalid),
    };
    let width = NonZeroUsize::new(allocation.effective_workers).ok_or(invalid)?;
    let status = CodeIndexWorkerStatusV1 {
        configured,
        effective_workers: saturating_u16(width.get()),
        available_logical_cpus: saturating_u16(allocation.available_logical_cpus),
        memory_safe_workers: saturating_u16(allocation.memory_safe_workers),
        limiting_reason,
    };
    Ok((width, status))
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CodeIndexParallelismErrorV1 {
    PoolBuild {
        message: String,
    },
    /// The owner's CPU budget refused a unit or could not take one back.
    Admission(BackgroundCpuErrorV1),
    /// A per-item unit fanned out on the indexing pool panicked. Per-file work
    /// runs over arbitrary user source, so a malformed input must be contained
    /// to its own unit and named, never allowed to unwind out of the pool and
    /// take an entire generation with it.
    WorkerPanic {
        index: usize,
        message: String,
    },
}

impl CodeIndexParallelismErrorV1 {
    /// Recover the panic message from a caught unwind payload, falling back to
    /// a stable label when the payload is not a string.
    #[must_use]
    pub fn from_panic_payload(index: usize, payload: &(dyn std::any::Any + Send)) -> Self {
        Self::WorkerPanic {
            index,
            message: panic_message(payload),
        }
    }
}

pub(crate) fn panic_message(payload: &(dyn Any + Send)) -> String {
    payload
        .downcast_ref::<&'static str>()
        .map(|text| (*text).to_owned())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "non-string panic payload".to_owned())
}

impl fmt::Display for CodeIndexParallelismErrorV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PoolBuild { message } => {
                write!(
                    formatter,
                    "code-index worker pool is unavailable: {message}"
                )
            }
            Self::Admission(error) => write!(formatter, "{error}"),
            Self::WorkerPanic { index, message } => {
                write!(
                    formatter,
                    "code-index worker unit {index} panicked: {message}"
                )
            }
        }
    }
}

impl std::error::Error for CodeIndexParallelismErrorV1 {}

impl From<BackgroundCpuErrorV1> for CodeIndexParallelismErrorV1 {
    fn from(error: BackgroundCpuErrorV1) -> Self {
        Self::Admission(error)
    }
}

#[cfg(any(test, feature = "test-helpers"))]
thread_local! {
    /// Forced worker width. Thread-scoped so one equivalence or batching
    /// test cannot change a sibling test's scheduling policy.
    static FORCED_WORKERS: Cell<usize> = const { Cell::new(0) };
}

#[cfg(test)]
thread_local! {
    /// Forces [`install`] on this thread to return
    /// [`CodeIndexParallelismErrorV1::PoolBuild`]. Thread-scoped so a fault
    /// test cannot leak into sibling tests running in the same process.
    static FORCE_INSTALL_FAILURE: Cell<bool> = const { Cell::new(false) };
}

/// Indexing width callers should fan out to. A width below 2 means "run
/// inline".
#[must_use]
pub fn indexing_workers() -> usize {
    #[cfg(any(test, feature = "test-helpers"))]
    if let forced @ 1.. = FORCED_WORKERS.with(Cell::get) {
        return forced;
    }
    current_runtime().map_or_else(
        || indexing_worker_target(detected_cores()),
        |runtime| runtime.background_cpu.width().get(),
    )
}

/// Force the indexing width for an equivalence test.
///
/// Width is sizing policy, never semantics: the same inputs must produce the
/// same generation bytes at any width. This exists so one test process can
/// build a fixture at width 1 and at full width and compare the sealed
/// digests directly. Production sizing comes from [`indexing_workers`].
#[cfg(any(test, feature = "test-helpers"))]
pub fn force_indexing_workers_for_test(workers: usize) {
    FORCED_WORKERS.with(|forced| forced.set(workers.max(1)));
}

/// Restore production sizing after [`force_indexing_workers_for_test`].
#[cfg(any(test, feature = "test-helpers"))]
pub fn clear_forced_indexing_workers_for_test() {
    FORCED_WORKERS.with(|forced| forced.set(0));
}

/// Force [`install`] to fail so callers can assert operational pool errors stay
/// typed as parallelism failures instead of identity corruption.
#[cfg(test)]
pub(crate) fn force_install_failure_for_test(force: bool) {
    FORCE_INSTALL_FAILURE.with(|flag| flag.set(force));
}

/// Run one active work unit under the entered worker runtime's background CPU
/// authority. Callers outside a runtime run directly.
pub(crate) fn with_background_cpu_permit<R>(
    operation: impl FnOnce() -> R,
) -> Result<R, BackgroundCpuErrorV1> {
    match current_runtime() {
        Some(runtime) => runtime.background_cpu.with_permit(operation),
        None => Ok(operation()),
    }
}

/// Run `operation` on an indexing thread and wait for it.
///
/// The outermost call starts one Blood thread with the stack an extractor
/// needs. Calls made from indexing work already have one and run in place.
/// [`map_ordered`] and [`find_first`] fan out from there.
///
/// This yields the caller's CPU unit for the join only, so the units it waits
/// for can take it.
pub fn install<R, F>(operation: F) -> Result<R, CodeIndexParallelismErrorV1>
where
    F: FnOnce() -> R + Send,
    R: Send,
{
    let _span = tracedecay_domain::telemetry::span("code_index.workers.install");
    #[cfg(test)]
    check_forced_install_failure()?;
    let runtime = current_runtime();
    let join = || {
        if ON_INDEX_THREAD.with(Cell::get) {
            Ok(operation())
        } else {
            run_on_index_thread(operation)
        }
    };
    match &runtime {
        Some(runtime) => runtime.background_cpu.with_yielded_permit(join)?,
        None => join(),
    }
}

/// Marks a thread that Blood lent to code-index work and gives it the owner's
/// runtime. Pool threads serve every owner, so both are undone on drop.
struct IndexThreadScope {
    _entered: EnteredCodeIndexWorkerRuntimeV1,
    nested: bool,
}

impl IndexThreadScope {
    fn enter(runtime: Option<Arc<InstalledCodeIndexWorkerRuntimeV1>>) -> Self {
        Self {
            _entered: enter_runtime(runtime),
            nested: ON_INDEX_THREAD.with(|flag| flag.replace(true)),
        }
    }
}

impl Drop for IndexThreadScope {
    fn drop(&mut self) {
        ON_INDEX_THREAD.with(|flag| flag.set(self.nested));
    }
}

type PanicPayload = Box<dyn Any + Send>;

struct RootOperation<F, R> {
    runtime: Option<Arc<InstalledCodeIndexWorkerRuntimeV1>>,
    operation: Option<F>,
    result: Option<Result<R, PanicPayload>>,
}

unsafe extern "C" fn enter_root<F: FnOnce() -> R, R>(context: usize) -> u32 {
    // SAFETY: run_on_index_thread lends this value to one thread and does not
    // touch it until Blood has joined that thread.
    let root = unsafe { &mut *(context as *mut RootOperation<F, R>) };
    let Some(operation) = root.operation.take() else {
        return 0;
    };
    let _scope = IndexThreadScope::enter(root.runtime.take());
    root.result = Some(catch_unwind(AssertUnwindSafe(operation)));
    1
}

fn run_on_index_thread<R, F>(operation: F) -> Result<R, CodeIndexParallelismErrorV1>
where
    F: FnOnce() -> R + Send,
    R: Send,
{
    let mut root = RootOperation {
        runtime: current_runtime(),
        operation: Some(operation),
        result: None,
    };
    // SAFETY: Blood joins the thread before returning, F and R are Send, and
    // the callback contains every unwind.
    let (status, trap) = unsafe {
        let status = td_run_index_root(
            enter_root::<F, R> as *const () as usize,
            std::ptr::from_mut(&mut root) as usize,
            EXTRACTION_STACK_BYTES,
        );
        (status, blood_last_trap_code())
    };
    match (root.result, status, trap) {
        (Some(Err(payload)), _, _) => resume_unwind(payload),
        (Some(Ok(value)), 1, 0) => Ok(value),
        (None, 2, 0) => Err(CodeIndexParallelismErrorV1::PoolBuild {
            message: "the indexing thread could not start".to_owned(),
        }),
        _ => Err(CodeIndexParallelismErrorV1::PoolBuild {
            message: format!("the indexing thread failed (status {status}, trap {trap})"),
        }),
    }
}

struct Units<'a> {
    runtime: Option<Arc<InstalledCodeIndexWorkerRuntimeV1>>,
    /// Answers whether lanes may keep claiming units.
    run: &'a (dyn Fn(usize) -> bool + Sync),
    panic: Mutex<Option<(usize, PanicPayload)>>,
    refusal: Mutex<Option<(usize, BackgroundCpuErrorV1)>>,
}

unsafe extern "C" fn run_unit(context: usize, index: usize) -> u32 {
    // SAFETY: run_units keeps this shared value alive until every lane joins.
    let units = unsafe { &*(context as *const Units<'_>) };
    let _scope = IndexThreadScope::enter(units.runtime.clone());
    match catch_unwind(AssertUnwindSafe(|| {
        with_background_cpu_permit(|| (units.run)(index))
    })) {
        Ok(Ok(true)) => 1,
        Ok(Ok(false)) => 2,
        Ok(Err(error)) => {
            keep_lowest(&units.refusal, index, error);
            2
        }
        Err(payload) => {
            keep_lowest(&units.panic, index, payload);
            2
        }
    }
}

/// Pool threads outlive the owner, so a lane leaves no hashing buffers behind.
unsafe extern "C" fn leave_lane(_: usize) -> u32 {
    u32::from(catch_unwind(release_thread_canonical_scratch).is_ok())
}

fn keep_lowest<T>(slot: &Mutex<Option<(usize, T)>>, index: usize, value: T) {
    let mut lowest = slot.lock().unwrap_or_else(PoisonError::into_inner);
    if lowest.as_ref().is_none_or(|(held, _)| index < *held) {
        *lowest = Some((index, value));
    }
}

/// Fan `count` units out over the owner's width and join every lane. A panic
/// stops further claims and resumes here, lowest index first. A refused CPU
/// permit also stops them, and fails the fan-out unless a unit panicked.
fn run_units(
    count: usize,
    run: &(dyn Fn(usize) -> bool + Sync),
) -> Result<(), CodeIndexParallelismErrorV1> {
    if count == 0 {
        return Ok(());
    }
    let units = Units {
        runtime: current_runtime(),
        run,
        panic: Mutex::new(None),
        refusal: Mutex::new(None),
    };
    // SAFETY: Units is shared immutably, its closure is Sync, and Blood joins
    // every lane before returning. The callbacks contain every unwind.
    let (status, trap) = unsafe {
        let status = td_run_index_units(
            count,
            indexing_workers().clamp(1, count),
            run_unit as *const () as usize,
            leave_lane as *const () as usize,
            std::ptr::from_ref(&units) as usize,
        );
        (status, blood_last_trap_code())
    };
    let panic = units
        .panic
        .into_inner()
        .unwrap_or_else(PoisonError::into_inner);
    if let Some((_, payload)) = panic {
        resume_unwind(payload);
    }
    let refusal = units
        .refusal
        .into_inner()
        .unwrap_or_else(PoisonError::into_inner);
    if let Some((_, error)) = refusal {
        return Err(error.into());
    }
    if (status, trap) != (1, 0) {
        return Err(CodeIndexParallelismErrorV1::PoolBuild {
            message: format!("an indexing lane failed (status {status}, trap {trap})"),
        });
    }
    Ok(())
}

/// Run every unit and return the results in index order.
///
/// Each unit holds one CPU permit and must not start another fan-out.
pub(crate) fn map_ordered<R: Send>(
    count: usize,
    unit: impl Fn(usize) -> R + Sync,
) -> Result<Vec<R>, CodeIndexParallelismErrorV1> {
    let rows: Vec<Mutex<Option<R>>> = (0..count).map(|_| Mutex::new(None)).collect();
    install(|| {
        run_units(count, &|index| {
            let row = unit(index);
            *rows[index].lock().unwrap_or_else(PoisonError::into_inner) = Some(row);
            true
        })
    })??;
    rows.into_iter()
        .enumerate()
        .map(|(index, row)| {
            row.into_inner()
                .unwrap_or_else(PoisonError::into_inner)
                .ok_or_else(|| CodeIndexParallelismErrorV1::PoolBuild {
                    message: format!("code-index worker unit {index} did not run"),
                })
        })
        .collect()
}

/// Return the lowest-index `Some`, claiming no further units once one exists.
///
/// Each unit holds one CPU permit and must not start another fan-out.
pub(crate) fn find_first<R: Send>(
    count: usize,
    unit: impl Fn(usize) -> Option<R> + Sync,
) -> Result<Option<R>, CodeIndexParallelismErrorV1> {
    let found = Mutex::new(None);
    install(|| {
        run_units(count, &|index| match unit(index) {
            Some(value) => {
                keep_lowest(&found, index, value);
                false
            }
            None => true,
        })
    })??;
    Ok(found
        .into_inner()
        .unwrap_or_else(PoisonError::into_inner)
        .map(|(_, value)| value))
}

#[cfg(test)]
fn check_forced_install_failure() -> Result<(), CodeIndexParallelismErrorV1> {
    if FORCE_INSTALL_FAILURE.with(Cell::get) {
        return Err(CodeIndexParallelismErrorV1::PoolBuild {
            message: "forced code-index worker pool failure for test".to_owned(),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use tracedecay_domain::configuration::CodeIndexWorkerSelectionV1;

    const AMPLE_MEMORY: u64 = 1 << 40;

    fn exact_owner(workers: u16) -> CodeIndexWorkerRuntimeV1 {
        CodeIndexWorkerRuntimeV1::build(
            CodeIndexWorkerSelectionV1::Exact { workers },
            usize::from(workers),
            AMPLE_MEMORY,
        )
        .expect("exact owner")
    }

    /// Two owners share one task pool, and each unit reports its own owner's
    /// width.
    #[test]
    fn two_owners_in_one_process_each_run_under_their_own_plan() {
        let available = 64 * 1024 * 1024 * 1024;
        let one = CodeIndexWorkerRuntimeV1::build(
            CodeIndexWorkerSelectionV1::Exact { workers: 1 },
            2,
            available,
        )
        .expect("one-worker owner");
        let two = CodeIndexWorkerRuntimeV1::build(
            CodeIndexWorkerSelectionV1::Exact { workers: 2 },
            2,
            available,
        )
        .expect("two-worker owner");
        let barrier = std::sync::Barrier::new(2);
        let observed = std::thread::scope(|scope| {
            [&one, &two]
                .map(|owner| {
                    let barrier = &barrier;
                    scope.spawn(move || {
                        let _entered = owner.enter();
                        barrier.wait();
                        let units = map_ordered(16, |_| indexing_workers()).expect("owner units");
                        (indexing_workers(), units)
                    })
                })
                .map(|worker| worker.join().expect("owner thread"))
        });
        assert_eq!(observed, [(1, vec![1; 16]), (2, vec![2; 16])]);
    }

    /// An operator chain one level short of the nesting limit is kept whole,
    /// so an extractor walks all of it. The indexing thread and every lane,
    /// owned or standalone, must give that walk the stack it needs.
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
        assert!(install(extract).expect("standalone thread"));
        let owner = CodeIndexWorkerRuntimeV1::build(
            CodeIndexWorkerSelectionV1::Exact { workers: 2 },
            2,
            64 * 1024 * 1024 * 1024,
        )
        .expect("owner");
        let _entered = owner.enter();
        assert!(install(extract).expect("owner thread"));
        let lanes = map_ordered(8, |_| extract()).expect("owner lanes");
        assert_eq!(lanes, [true; 8]);
    }

    #[test]
    fn automatic_owner_width_follows_its_constructor_not_the_host() {
        let owner = CodeIndexWorkerRuntimeV1::build(
            CodeIndexWorkerSelectionV1::Automatic {},
            2,
            64 * 1024 * 1024 * 1024,
        )
        .expect("automatic owner");
        let _entered = owner.enter();
        let installed = install(indexing_workers).expect("owner thread");
        assert_eq!((indexing_workers(), installed), (2, 2));
    }

    #[test]
    fn nested_installs_stay_on_the_one_indexing_thread() {
        let current = || std::thread::current().id();
        let (outer, inner) =
            install(|| (current(), install(current).expect("nested"))).expect("indexing thread");
        assert_ne!(outer, current());
        assert_eq!(outer, inner);
    }

    /// A width past one scheduler group still covers every unit in order, and
    /// never runs more units at once than the owner admits.
    #[test]
    fn fan_out_keeps_order_and_stays_within_the_exact_width() {
        for workers in [1, 3, 100] {
            let owner = exact_owner(workers);
            let _entered = owner.enter();
            let (active, peak) = (AtomicUsize::new(0), AtomicUsize::new(0));
            let rows = map_ordered(500, |index| {
                peak.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                std::thread::yield_now();
                active.fetch_sub(1, Ordering::SeqCst);
                index
            })
            .expect("units");
            assert_eq!(rows, (0..500).collect::<Vec<_>>());
            assert!(peak.into_inner() <= usize::from(workers));
        }
    }

    #[test]
    fn find_first_returns_the_lowest_hit_and_stops_claiming() {
        let owner = exact_owner(2);
        let _entered = owner.enter();
        let ran = AtomicUsize::new(0);
        let found = find_first(100_000, |index| {
            ran.fetch_add(1, Ordering::SeqCst);
            (index >= 7).then_some(index)
        })
        .expect("units");
        assert_eq!(found, Some(7));
        assert!(ran.into_inner() < 100_000);
        assert_eq!(find_first(10, |_| None::<usize>), Ok(None));
    }

    /// A permit that a panic kept would leave the last fan-out waiting.
    #[test]
    fn a_unit_panic_reaches_the_caller_after_every_permit_returns() {
        for workers in [1, 2] {
            let owner = exact_owner(workers);
            let _entered = owner.enter();
            let panic = catch_unwind(AssertUnwindSafe(|| {
                with_background_cpu_permit(|| {
                    map_ordered(64, |index| {
                        assert!(index < 5, "unit {index}");
                    })
                })
            }))
            .expect_err("the panic is not swallowed");
            assert_eq!(
                panic.downcast_ref::<String>().map(String::as_str),
                Some("unit 5")
            );
            assert_eq!(map_ordered(2, |index| index), Ok(vec![0, 1]));
        }
    }

    #[test]
    fn a_refused_permit_keeps_its_type_through_unit_and_join() {
        let owner = exact_owner(2);
        let _entered = owner.enter();
        let budget = &owner.0.background_cpu;
        let stale = CodeIndexParallelismErrorV1::Admission(BackgroundCpuErrorV1::Stale);
        // The caller yields its unit and cannot get it back after the join.
        assert_eq!(
            with_background_cpu_permit(|| install(|| budget.invalidate())),
            Ok(Err(stale.clone()))
        );
        let ran = AtomicUsize::new(0);
        assert_eq!(
            map_ordered(8, |_| ran.fetch_add(1, Ordering::SeqCst)),
            Err(stale)
        );
        assert_eq!(ran.into_inner(), 0);
    }

    #[test]
    fn automatic_width_uses_small_hosts_and_half_of_large_hosts() {
        assert_eq!(indexing_worker_target(1), 1);
        assert_eq!(indexing_worker_target(4), 4);
        assert_eq!(indexing_worker_target(8), 8);
        assert_eq!(indexing_worker_target(20), 10);
        assert_eq!(indexing_worker_target(128), 64);
    }

    #[test]
    fn exact_width_above_the_automatic_target_preserves_saturated_status() {
        let configured = CodeIndexWorkerSelectionV1::Exact { workers: 9 };
        let (width, status) = worker_plan_from(configured, 16, u64::MAX).expect("exact width");
        assert_eq!(width.get(), 9);
        assert_eq!(
            status,
            CodeIndexWorkerStatusV1 {
                configured,
                effective_workers: 9,
                available_logical_cpus: 16,
                memory_safe_workers: u16::MAX,
                limiting_reason: CodeIndexWorkerLimitingReasonV1::ConfiguredExact,
            }
        );
    }

    #[test]
    fn memory_limited_owner_shares_its_width_with_lanes_and_permits() {
        let owner = CodeIndexWorkerRuntimeV1::build(
            CodeIndexWorkerSelectionV1::Automatic {},
            9,
            768 * 1024 * 1024,
        )
        .expect("two workers fit above the headroom floor");
        assert_eq!(
            owner.status(),
            CodeIndexWorkerStatusV1 {
                configured: CodeIndexWorkerSelectionV1::Automatic {},
                effective_workers: 2,
                available_logical_cpus: 9,
                memory_safe_workers: 2,
                limiting_reason: CodeIndexWorkerLimitingReasonV1::ResidentMemory,
            }
        );
        let _entered = owner.enter();
        assert_eq!(indexing_workers(), 2);
        let installed = install(indexing_workers).expect("owner thread");
        assert_eq!(installed, 2);
    }

    #[test]
    fn no_scratch_space_precedes_cpu_refusal_for_positive_exact_widths() {
        let available_bytes = 640 * 1024 * 1024 - 1;
        assert_eq!(
            worker_plan_from(
                CodeIndexWorkerSelectionV1::Exact { workers: 2 },
                1,
                available_bytes,
            ),
            Err(CodeIndexWorkerPlanErrorV1::NoMemorySafeWorker { available_bytes })
        );
    }

    #[test]
    fn exact_selection_cannot_oversubscribe_logical_cpus() {
        assert_eq!(
            worker_plan_from(
                CodeIndexWorkerSelectionV1::Exact { workers: 17 },
                8,
                4 * 1024 * 1024 * 1024,
            ),
            Err(
                CodeIndexWorkerPlanErrorV1::ExplicitWidthExceedsLogicalCpus {
                    requested_workers: 17,
                    available_logical_cpus: 8,
                }
            )
        );
    }

    #[test]
    fn zero_exact_selection_is_a_typed_refusal() {
        assert_eq!(
            worker_plan_from(
                CodeIndexWorkerSelectionV1::Exact { workers: 0 },
                8,
                1024 * 1024 * 1024,
            ),
            Err(CodeIndexWorkerPlanErrorV1::InvalidExactWorkerCount { workers: 0 })
        );
    }

    #[test]
    fn explicit_width_above_the_resident_budget_is_refused() {
        let error = worker_plan_from(
            CodeIndexWorkerSelectionV1::Exact { workers: 9 },
            128,
            1536 * 1024 * 1024,
        )
        .expect_err("unsafe exact width must be refused");

        assert_eq!(
            error,
            CodeIndexWorkerPlanErrorV1::ExplicitWidthExceedsMemorySafe {
                requested_workers: 9,
                memory_safe_workers: 8,
            }
        );
    }
}
