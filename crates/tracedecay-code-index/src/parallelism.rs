//! Code-index worker policy: each owner's Rayon pool and CPU authority.
//!
//! Automatic sizing races small machines at full width and reserves half of a
//! larger host for serving. A conservative per-worker resident budget then
//! caps that CPU target. Exact profile or environment selections are never
//! silently narrowed: an unsafe count is a typed startup refusal.

use std::cell::RefCell;
use std::fmt;
use std::marker::PhantomData;
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use tracedecay_code_extraction::depth::EXTRACTION_STACK_BYTES;
use tracedecay_domain::configuration::{
    CodeIndexWorkerLimitingReasonV1, CodeIndexWorkerSelectionV1, CodeIndexWorkerStatusV1,
};
use tracedecay_domain::process_heap::collect_calling_thread_allocator_v1;
use tracedecay_process_resources::background_cpu::ProcessBackgroundCpuV1;

/// Operator override for the indexing width. It has higher precedence than
/// the profile setting and must be a positive `u16`.
const INDEXING_WORKERS_ENV: &str = "TRACEDECAY_INDEX_WORKERS";

/// Conservative V1 scratch-RSS admission per active parser/artifact worker.
///
/// One worker may simultaneously build a tree-sitter syntax tree, extraction
/// rows, chunks, and graph edges. The scheduler reserves `effective_workers *
/// this value` around every production build. Source snapshot retention is
/// measured and charged separately, so `memory_safe_workers` truthfully
/// describes this modeled worker scratch only. Measured profiling may revise
/// this versioned budget, but configuration must never choose it merely to
/// reach a preferred width on one host.
pub const INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1: u64 = 128 * 1024 * 1024;

/// Memory deliberately left outside worker scratch admission for retained
/// source snapshots and the process's other canonical resident components.
/// The larger of this floor and 25% of currently available authority is held
/// back before `memory_safe_workers` is derived.
const INDEX_NON_WORKER_MEMORY_HEADROOM_BYTES_V1: u64 = 512 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct CodeIndexWorkerPlanV1 {
    configured: CodeIndexWorkerSelectionV1,
    environment_override_workers: Option<u16>,
    requested_workers: usize,
    effective_workers: usize,
    available_logical_cpus: usize,
    memory_safe_workers: usize,
    memory_headroom_bytes: u64,
    limiting_reason: CodeIndexWorkerLimitingReasonV1,
    reservation_bytes: u64,
}

impl CodeIndexWorkerPlanV1 {
    fn status(self) -> CodeIndexWorkerStatusV1 {
        CodeIndexWorkerStatusV1 {
            configured: self.configured,
            environment_override_workers: self.environment_override_workers,
            effective_workers: saturating_u16(self.effective_workers),
            available_logical_cpus: saturating_u16(self.available_logical_cpus),
            memory_safe_workers: saturating_u16(self.memory_safe_workers),
            limiting_reason: self.limiting_reason,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CodeIndexWorkerPlanErrorV1 {
    MalformedEnvironment {
        value: String,
    },
    NonUnicodeEnvironment,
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
}

impl fmt::Display for CodeIndexWorkerPlanErrorV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MalformedEnvironment { value } => write!(
                formatter,
                "{INDEXING_WORKERS_ENV} must be a positive integer no greater than {}, got {value:?}",
                u16::MAX
            ),
            Self::NonUnicodeEnvironment => {
                write!(formatter, "{INDEXING_WORKERS_ENV} must be valid Unicode")
            }
            Self::NoMemorySafeWorker { available_bytes } => write!(
                formatter,
                "code-index worker admission needs {INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1} scratch bytes after non-worker headroom, but only {available_bytes} total bytes are available"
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
        }
    }
}

impl std::error::Error for CodeIndexWorkerPlanErrorV1 {}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CodeIndexWorkerPlanInstallErrorV1 {
    Invalid(CodeIndexWorkerPlanErrorV1),
    PoolBuild {
        message: String,
    },
    ConflictingPlan {
        existing: CodeIndexWorkerStatusV1,
        requested: CodeIndexWorkerStatusV1,
    },
}

impl fmt::Display for CodeIndexWorkerPlanInstallErrorV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(error) => error.fmt(formatter),
            Self::PoolBuild { message } => {
                write!(
                    formatter,
                    "code-index worker pool could not start: {message}"
                )
            }
            Self::ConflictingPlan {
                existing,
                requested,
            } => write!(
                formatter,
                "code-index worker plan is already installed as {existing:?}, not requested {requested:?}"
            ),
        }
    }
}

impl std::error::Error for CodeIndexWorkerPlanInstallErrorV1 {}

impl From<CodeIndexWorkerPlanErrorV1> for CodeIndexWorkerPlanInstallErrorV1 {
    fn from(error: CodeIndexWorkerPlanErrorV1) -> Self {
        Self::Invalid(error)
    }
}

/// Background CPU admission shares the indexing pool's width. Live checkout
/// search gets a separate pool so a verification sweep cannot starve grep.
/// Hosts that supply captured files only need the indexing pool.
struct InstalledCodeIndexWorkerRuntimeV1 {
    plan: CodeIndexWorkerPlanV1,
    indexing: WorkerPoolV1,
    #[cfg(feature = "live-source")]
    interactive: WorkerPoolV1,
    background_cpu: Arc<ProcessBackgroundCpuV1>,
}

/// Each pool tracks its own fan-outs and pending allocator collections.
struct WorkerPoolV1 {
    threads: rayon::ThreadPool,
    running: AtomicUsize,
    collect_pending: AtomicBool,
}

struct RunningFanOutV1<'pool>(&'pool WorkerPoolV1);

impl<'pool> RunningFanOutV1<'pool> {
    fn new(pool: &'pool WorkerPoolV1) -> Self {
        pool.running.fetch_add(1, Ordering::AcqRel);
        Self(pool)
    }
}

impl Drop for RunningFanOutV1<'_> {
    fn drop(&mut self) {
        self.0.collect_pending.store(true, Ordering::Release);
        self.0.running.fetch_sub(1, Ordering::AcqRel);
    }
}

impl WorkerPoolV1 {
    /// Queue collection behind whatever the workers run next, without waiting.
    fn collect_idle_heaps(&self) -> bool {
        if self.running.load(Ordering::Acquire) != 0
            || !self.collect_pending.swap(false, Ordering::AcqRel)
        {
            return false;
        }
        self.threads
            .spawn_broadcast(|_| collect_calling_thread_allocator_v1());
        true
    }
}

impl InstalledCodeIndexWorkerRuntimeV1 {
    fn pools(&self) -> impl Iterator<Item = &WorkerPoolV1> {
        [
            &self.indexing,
            #[cfg(feature = "live-source")]
            &self.interactive,
        ]
        .into_iter()
    }

    fn installed_plan(&self) -> InstalledCodeIndexWorkerPlanV1 {
        InstalledCodeIndexWorkerPlanV1 {
            status: self.plan.status(),
            background_cpu: Arc::clone(&self.background_cpu),
        }
    }

    /// Run a fan-out on the pool.
    ///
    /// This is the pool boundary: the caller is not a leaf waiting on stolen
    /// children. Yielding here moves the caller's units to the leaves for the
    /// join. A leaf that already holds a permit must not start another join.
    fn install<R, F>(&self, operation: F) -> R
    where
        F: FnOnce() -> R + Send,
        R: Send,
    {
        let _running = RunningFanOutV1::new(&self.indexing);
        self.background_cpu
            .with_yielded_permits(|| self.indexing.threads.install(operation))
    }

    /// Foreground source scans take no background CPU units.
    #[cfg(feature = "live-source")]
    fn install_interactive<R, F>(&self, operation: F) -> R
    where
        F: FnOnce() -> R + Send,
        R: Send,
    {
        let _running = RunningFanOutV1::new(&self.interactive);
        self.interactive.threads.install(operation)
    }

    fn collect_worker_heaps_when_idle(&self) {
        for pool in self.pools() {
            pool.collect_pending.store(true, Ordering::Release);
        }
    }

    /// Each pool's workers return their allocator pages once it has gone idle
    /// after a fan-out. Workers allocate a build's rows and scratch (source
    /// buffers on the interactive pool); other threads free most of it after
    /// the build, and those frees reach the kernel only when the owning worker
    /// collects its heap. Measured on a 36-worker daemon settled after a cold
    /// index: 233 MB of anonymous RSS held that way, 6.5 MB per worker.
    fn collect_idle_worker_heaps(&self) -> bool {
        let mut queued = false;
        for pool in self.pools() {
            queued |= pool.collect_idle_heaps();
        }
        queued
    }

    /// Run one admitted work unit of `requested_units` on the calling thread.
    fn with_permits<R>(&self, requested_units: usize, operation: impl FnOnce() -> R) -> R {
        self.background_cpu.with_permits(requested_units, operation)
    }
}

/// Receipt of [`install_worker_plan`]: the configuration status projection
/// and the process background CPU authority the plan installed. The
/// composition root injects `background_cpu` into session preparation and
/// host admission; index and semantic fan-outs on the indexing pool reach
/// the same authority through this module's leaf admission helpers.
/// Live source scans use a separate pool.
#[derive(Clone, Debug)]
pub struct InstalledCodeIndexWorkerPlanV1 {
    pub status: CodeIndexWorkerStatusV1,
    pub background_cpu: Arc<ProcessBackgroundCpuV1>,
}

/// The composition root's plan. A process that runs one owner (the daemon)
/// installs it once; owners that coexist in one process (in-process test
/// schedulers) enter their own [`CodeIndexWorkerRuntimeV1`] instead, so one
/// owner's plan never meters another owner's work.
static WORKER_RUNTIME: OnceLock<CodeIndexWorkerRuntimeV1> = OnceLock::new();
static WORKER_RUNTIME_INSTALL: Mutex<()> = Mutex::new(());

/// One owner's worker runtime: its plan, pool, and background CPU authority.
///
/// Work reaches the runtime its caller entered with [`Self::enter`]; the
/// runtime's pool threads carry it for every job they run, so fan-outs meter
/// against the owner that started them.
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
    static POOL_RUNTIME: RefCell<Option<Arc<OnceLock<Weak<InstalledCodeIndexWorkerRuntimeV1>>>>> =
        const { RefCell::new(None) };
}

impl CodeIndexWorkerRuntimeV1 {
    /// Build a runtime for one owner without touching the process plan.
    ///
    /// The width comes from these inputs alone: neither the host's core count
    /// nor the operator environment override reaches an owner built here, so
    /// in-process owners that coexist (test schedulers) never size from the
    /// machine they happen to run on.
    pub fn build(
        configured: CodeIndexWorkerSelectionV1,
        available_logical_cpus: usize,
        available_memory_bytes: u64,
    ) -> Result<Self, CodeIndexWorkerPlanInstallErrorV1> {
        let plan = worker_plan_from(
            configured,
            available_logical_cpus,
            available_memory_bytes,
            None,
        )?;
        Self::from_plan(plan)
    }

    fn from_plan(plan: CodeIndexWorkerPlanV1) -> Result<Self, CodeIndexWorkerPlanInstallErrorV1> {
        let owner = Arc::new(OnceLock::<Weak<InstalledCodeIndexWorkerRuntimeV1>>::new());
        let build_pool = |name: &'static str| {
            let owner = Arc::clone(&owner);
            rayon::ThreadPoolBuilder::new()
                .num_threads(plan.effective_workers)
                .stack_size(EXTRACTION_STACK_BYTES)
                .thread_name(move |index| format!("{name}-{index}"))
                .start_handler(move |_| {
                    POOL_RUNTIME.with(|slot| *slot.borrow_mut() = Some(Arc::clone(&owner)));
                })
                .build()
                .map(|threads| WorkerPoolV1 {
                    threads,
                    running: AtomicUsize::new(0),
                    collect_pending: AtomicBool::new(false),
                })
                .map_err(|error| CodeIndexWorkerPlanInstallErrorV1::PoolBuild {
                    message: error.to_string(),
                })
        };
        let runtime = Arc::new(InstalledCodeIndexWorkerRuntimeV1 {
            plan,
            indexing: build_pool("tracedecay-index")?,
            #[cfg(feature = "live-source")]
            interactive: build_pool("tracedecay-source-scan")?,
            background_cpu: Arc::new(ProcessBackgroundCpuV1::new(
                NonZeroUsize::new(plan.effective_workers).unwrap_or(NonZeroUsize::MIN),
            )),
        });
        owner.set(Arc::downgrade(&runtime)).map_err(|_| {
            CodeIndexWorkerPlanInstallErrorV1::PoolBuild {
                message: "worker pool owner was bound twice".to_owned(),
            }
        })?;
        Ok(Self(runtime))
    }

    #[must_use]
    pub fn status(&self) -> CodeIndexWorkerStatusV1 {
        self.0.plan.status()
    }

    #[must_use]
    pub fn background_cpu(&self) -> Arc<ProcessBackgroundCpuV1> {
        Arc::clone(&self.0.background_cpu)
    }

    /// Route this thread's code-index work to this runtime until the guard
    /// drops.
    #[must_use]
    pub fn enter(&self) -> EnteredCodeIndexWorkerRuntimeV1 {
        let previous = ENTERED_RUNTIME.with(|slot| slot.borrow_mut().replace(Arc::clone(&self.0)));
        EnteredCodeIndexWorkerRuntimeV1 {
            previous,
            _thread_bound: PhantomData,
        }
    }
}

impl Drop for EnteredCodeIndexWorkerRuntimeV1 {
    fn drop(&mut self) {
        let previous = self.previous.take();
        ENTERED_RUNTIME.with(|slot| *slot.borrow_mut() = previous);
    }
}

/// The runtime this thread's work belongs to: the entered owner, the owner
/// of the pool thread running it, or the composition root's plan.
fn current_runtime() -> Option<Arc<InstalledCodeIndexWorkerRuntimeV1>> {
    ENTERED_RUNTIME
        .with(|slot| slot.borrow().clone())
        .or_else(|| {
            POOL_RUNTIME.with(|slot| {
                slot.borrow()
                    .as_ref()
                    .and_then(|owner| owner.get())
                    .and_then(Weak::upgrade)
            })
        })
        .or_else(|| WORKER_RUNTIME.get().map(|runtime| Arc::clone(&runtime.0)))
}

/// Automatic CPU target: use every logical CPU through eight, then floor half.
#[must_use]
pub fn indexing_worker_target(total_cores: usize) -> usize {
    let total = total_cores.max(1);
    if total <= 8 { total } else { total / 2 }
}

/// Worker width that still leaves the typed non-worker headroom on this
/// remaining authority. Source snapshots and other canonical resident
/// components are charged separately while a worker reservation is held, so
/// callers must not treat `available / INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1`
/// as an affordable width.
#[must_use]
pub fn memory_safe_worker_count(available_bytes: u64) -> usize {
    usize::try_from(
        worker_memory_budget_bytes(available_bytes) / INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1,
    )
    .unwrap_or(usize::MAX)
}

#[must_use]
fn worker_memory_headroom_bytes(available_bytes: u64) -> u64 {
    INDEX_NON_WORKER_MEMORY_HEADROOM_BYTES_V1
        .max(available_bytes / 4)
        .min(available_bytes)
}

#[must_use]
fn worker_memory_budget_bytes(available_bytes: u64) -> u64 {
    available_bytes.saturating_sub(worker_memory_headroom_bytes(available_bytes))
}

#[must_use]
pub fn worker_reservation_bytes(workers: usize) -> u64 {
    u64::try_from(workers)
        .unwrap_or(u64::MAX)
        .saturating_mul(INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1)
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
    environment_override: Option<&str>,
) -> Result<CodeIndexWorkerPlanV1, CodeIndexWorkerPlanErrorV1> {
    let environment_override_workers = parse_environment_override(environment_override)?;
    let available_logical_cpus = available_logical_cpus.max(1);
    let (requested_workers, explicit, mut limiting_reason) =
        if let Some(workers) = environment_override_workers {
            (
                usize::from(workers),
                true,
                CodeIndexWorkerLimitingReasonV1::EnvironmentOverride,
            )
        } else {
            match configured {
                CodeIndexWorkerSelectionV1::Automatic {} => (
                    indexing_worker_target(available_logical_cpus),
                    false,
                    if available_logical_cpus <= 8 {
                        CodeIndexWorkerLimitingReasonV1::AutomaticAllCores
                    } else {
                        CodeIndexWorkerLimitingReasonV1::AutomaticHalfCores
                    },
                ),
                CodeIndexWorkerSelectionV1::Exact { workers } if workers > 0 => (
                    usize::from(workers),
                    true,
                    CodeIndexWorkerLimitingReasonV1::ConfiguredExact,
                ),
                CodeIndexWorkerSelectionV1::Exact { workers } => {
                    return Err(CodeIndexWorkerPlanErrorV1::InvalidExactWorkerCount { workers });
                }
            }
        };
    let memory_safe_workers = memory_safe_worker_count(available_memory_bytes);
    if memory_safe_workers == 0 {
        return Err(CodeIndexWorkerPlanErrorV1::NoMemorySafeWorker {
            available_bytes: available_memory_bytes,
        });
    }
    if explicit && requested_workers > available_logical_cpus {
        return Err(
            CodeIndexWorkerPlanErrorV1::ExplicitWidthExceedsLogicalCpus {
                requested_workers,
                available_logical_cpus,
            },
        );
    }
    if explicit && requested_workers > memory_safe_workers {
        return Err(CodeIndexWorkerPlanErrorV1::ExplicitWidthExceedsMemorySafe {
            requested_workers,
            memory_safe_workers,
        });
    }
    let effective_workers = requested_workers.min(memory_safe_workers);
    if effective_workers < requested_workers {
        limiting_reason = CodeIndexWorkerLimitingReasonV1::ResidentMemory;
    }
    Ok(CodeIndexWorkerPlanV1 {
        configured,
        environment_override_workers,
        requested_workers,
        effective_workers,
        available_logical_cpus,
        memory_safe_workers,
        memory_headroom_bytes: worker_memory_headroom_bytes(available_memory_bytes),
        limiting_reason,
        reservation_bytes: worker_reservation_bytes(effective_workers),
    })
}

fn parse_environment_override(
    environment_override: Option<&str>,
) -> Result<Option<u16>, CodeIndexWorkerPlanErrorV1> {
    environment_override
        .map(|raw| {
            raw.trim()
                .parse::<u16>()
                .ok()
                .filter(|workers| *workers > 0)
                .ok_or_else(|| CodeIndexWorkerPlanErrorV1::MalformedEnvironment {
                    value: raw.to_owned(),
                })
        })
        .transpose()
}

fn environment_override_value() -> Result<Option<String>, CodeIndexWorkerPlanErrorV1> {
    match std::env::var(INDEXING_WORKERS_ENV) {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => {
            Err(CodeIndexWorkerPlanErrorV1::NonUnicodeEnvironment)
        }
    }
}

fn compare_installed_plan(
    existing: &CodeIndexWorkerPlanV1,
    requested: &CodeIndexWorkerPlanV1,
) -> Result<(), CodeIndexWorkerPlanInstallErrorV1> {
    if existing == requested {
        Ok(())
    } else {
        Err(CodeIndexWorkerPlanInstallErrorV1::ConflictingPlan {
            existing: existing.status(),
            requested: requested.status(),
        })
    }
}

/// Install the process-resident plan before the first code-index build.
/// Repeating the byte-identical plan is idempotent and returns the same
/// installed authority; a second owner asking for a different process-wide
/// pool is refused.
pub fn install_worker_plan(
    configured: CodeIndexWorkerSelectionV1,
    available_memory_bytes: u64,
) -> Result<InstalledCodeIndexWorkerPlanV1, CodeIndexWorkerPlanInstallErrorV1> {
    // Planning and pool construction are one initialization transaction. This
    // prevents concurrent registrars from constructing duplicate large pools
    // from different instantaneous memory snapshots before the OnceLock wins.
    let _installation = WORKER_RUNTIME_INSTALL
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let environment_override = environment_override_value()?;
    let environment_override_workers = parse_environment_override(environment_override.as_deref())?;
    if let Some(installed) = WORKER_RUNTIME.get()
        && installed.0.plan.configured == configured
        && installed.0.plan.environment_override_workers == environment_override_workers
    {
        return Ok(installed.0.installed_plan());
    }
    let requested = worker_plan_from(
        configured,
        detected_cores(),
        available_memory_bytes,
        environment_override.as_deref(),
    )?;
    if let Some(existing) = WORKER_RUNTIME.get() {
        compare_installed_plan(&existing.0.plan, &requested)?;
        return Ok(existing.0.installed_plan());
    }
    let runtime = CodeIndexWorkerRuntimeV1::from_plan(requested)?;
    let installed = runtime.0.installed_plan();
    WORKER_RUNTIME
        .set(runtime)
        .map_err(|_| CodeIndexWorkerPlanInstallErrorV1::PoolBuild {
            message: "worker runtime installation did not settle".to_owned(),
        })?;
    Ok(installed)
}

/// Run `operation` once on every thread of the process's installed pools and
/// wait for all of them, so per-thread state (the thread's allocator heap) is
/// released on the thread that owns it before the caller measures. A process
/// without an installed plan has no pools and runs nothing.
pub fn run_on_every_installed_worker(operation: fn()) {
    if let Some(runtime) = WORKER_RUNTIME.get() {
        for pool in runtime.0.pools() {
            pool.threads.broadcast(|_| operation());
        }
    }
}

/// Have the installed pools' workers collect their heaps again once they are
/// idle. A fan-out's rows outlive it: the build that ran it and the serving
/// swap that retires the generation it replaced free them on other threads
/// after the fan-out's own collection, and those pages reach the kernel only
/// when the worker that owns them collects.
pub fn collect_installed_worker_heaps_when_idle() {
    if let Some(runtime) = WORKER_RUNTIME.get() {
        runtime.0.collect_worker_heaps_when_idle();
    }
}

/// Queue an allocator collection on every worker of the installed pools when
/// one is idle and has a collection pending: a fan-out finished, or
/// [`collect_installed_worker_heaps_when_idle`] asked. Returns whether a
/// collection was queued.
pub fn collect_idle_installed_worker_heaps() -> bool {
    WORKER_RUNTIME
        .get()
        .is_some_and(|runtime| runtime.0.collect_idle_worker_heaps())
}

/// Canonical runtime status for configuration/dashboard projection.
#[must_use]
pub fn installed_worker_status() -> Option<CodeIndexWorkerStatusV1> {
    current_runtime().map(|runtime| runtime.plan.status())
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CodeIndexParallelismErrorV1 {
    PoolBuild {
        message: String,
    },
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
        let message = payload
            .downcast_ref::<&'static str>()
            .map(|text| (*text).to_owned())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "non-string panic payload".to_owned());
        Self::WorkerPanic { index, message }
    }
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

#[cfg(any(test, feature = "test-helpers"))]
thread_local! {
    /// Forced worker width. Thread-scoped so one equivalence or batching
    /// test cannot change a sibling test's scheduling policy.
    static FORCED_WORKERS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
thread_local! {
    /// Forces [`install`] on this thread to return
    /// [`CodeIndexParallelismErrorV1::PoolBuild`]. Thread-scoped so a fault
    /// test cannot leak into sibling tests running in the same process.
    static FORCE_INSTALL_FAILURE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Indexing width callers should fan out to. A width below 2 means "run
/// inline".
#[must_use]
pub fn indexing_workers() -> usize {
    #[cfg(any(test, feature = "test-helpers"))]
    if let forced @ 1.. = FORCED_WORKERS.with(std::cell::Cell::get) {
        return forced;
    }
    current_runtime().map_or_else(
        || indexing_worker_target(detected_cores()),
        |runtime| runtime.plan.effective_workers,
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

/// Run one active work unit under the installed worker runtime's background
/// CPU authority. Standalone callers without an installed daemon plan run
/// directly.
pub fn with_background_cpu_permits<R>(requested_units: usize, operation: impl FnOnce() -> R) -> R {
    match current_runtime() {
        Some(runtime) => runtime.with_permits(requested_units, operation),
        None => operation(),
    }
}

/// One-unit convenience for ordinary index/session preparation work.
pub fn with_background_cpu_permit<R>(operation: impl FnOnce() -> R) -> R {
    with_background_cpu_permits(1, operation)
}

/// Request-bound leaf work relinquishes its queued demand on cancellation.
pub fn with_background_cpu_permit_cancellable<R>(
    is_cancelled: impl Fn() -> bool,
    operation: impl FnOnce() -> R,
) -> Option<R> {
    match current_runtime() {
        Some(runtime) => runtime
            .background_cpu
            .with_permit_cancellable(is_cancelled, operation),
        None if is_cancelled() => None,
        None => Some(operation()),
    }
}

/// Run `operation` on the configured indexing pool.
///
/// CPU admission happens inside each active parallel work unit through
/// [`with_background_cpu_permit`] or [`with_background_cpu_permits`], allowing
/// indexing, semantic inference, and session preparation to share idle width.
/// [`install`] yields the caller's units for this join only. A leaf that
/// already holds a permit must not start another pool join: returning that
/// unit around a nested join is what assigned the same parent the CPU role on
/// every batch, and the wrap was dropped by merge more than once.
/// A standalone caller without registration shares one process-wide automatic
/// pool. Building one all-core pool per request oversubscribes concurrent
/// tests and profiling harnesses, which can turn bounded parser work into
/// false timeout/unsupported-document results.
pub fn install<R, F>(operation: F) -> Result<R, CodeIndexParallelismErrorV1>
where
    F: FnOnce() -> R + Send,
    R: Send,
{
    let _span = tracing::trace_span!("code_index.workers.install").entered();
    #[cfg(test)]
    check_forced_install_failure()?;
    match current_runtime() {
        Some(runtime) => Ok(runtime.install(operation)),
        None => Ok(standalone_pool()?.install(operation)),
    }
}

/// Run foreground grep independently of indexing and background CPU admission,
/// even when no owner has been installed.
#[cfg(feature = "live-source")]
pub fn install_interactive<R, F>(operation: F) -> Result<R, CodeIndexParallelismErrorV1>
where
    F: FnOnce() -> R + Send,
    R: Send,
{
    let _span = tracing::trace_span!("code_index.workers.install_interactive").entered();
    #[cfg(test)]
    check_forced_install_failure()?;
    match current_runtime() {
        Some(runtime) => Ok(runtime.install_interactive(operation)),
        None => Ok(standalone_interactive_pool()?.install(operation)),
    }
}

#[cfg(test)]
fn check_forced_install_failure() -> Result<(), CodeIndexParallelismErrorV1> {
    if FORCE_INSTALL_FAILURE.with(std::cell::Cell::get) {
        return Err(CodeIndexParallelismErrorV1::PoolBuild {
            message: "forced code-index worker pool failure for test".to_owned(),
        });
    }
    Ok(())
}

#[tracing::instrument(name = "code_index.workers.standalone_pool", level = "trace", skip_all)]
fn standalone_pool() -> Result<&'static rayon::ThreadPool, CodeIndexParallelismErrorV1> {
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    static INSTALL: Mutex<()> = Mutex::new(());
    standalone_pool_in(&POOL, &INSTALL, "tracedecay-index-standalone")
}

#[cfg(feature = "live-source")]
#[tracing::instrument(
    name = "code_index.workers.standalone_interactive_pool",
    level = "trace",
    skip_all
)]
fn standalone_interactive_pool() -> Result<&'static rayon::ThreadPool, CodeIndexParallelismErrorV1>
{
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    static INSTALL: Mutex<()> = Mutex::new(());
    standalone_pool_in(&POOL, &INSTALL, "tracedecay-source-scan-standalone")
}

fn standalone_pool_in(
    slot: &'static OnceLock<rayon::ThreadPool>,
    installation: &'static Mutex<()>,
    thread_name: &'static str,
) -> Result<&'static rayon::ThreadPool, CodeIndexParallelismErrorV1> {
    if let Some(pool) = slot.get() {
        return Ok(pool);
    }
    let _installation =
        installation
            .lock()
            .map_err(|_| CodeIndexParallelismErrorV1::PoolBuild {
                message: "standalone code-index worker pool installation lock is poisoned"
                    .to_owned(),
            })?;
    if let Some(pool) = slot.get() {
        return Ok(pool);
    }
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(indexing_worker_target(detected_cores()))
        .stack_size(EXTRACTION_STACK_BYTES)
        .thread_name(move |index| format!("{thread_name}-{index}"))
        .build()
        .map_err(|error| CodeIndexParallelismErrorV1::PoolBuild {
            message: error.to_string(),
        })?;
    slot.set(pool)
        .map_err(|_| CodeIndexParallelismErrorV1::PoolBuild {
            message: "standalone code-index worker pool installation raced".to_owned(),
        })?;
    slot.get()
        .ok_or_else(|| CodeIndexParallelismErrorV1::PoolBuild {
            message: "standalone code-index worker pool installation did not settle".to_owned(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracedecay_domain::configuration::CodeIndexWorkerSelectionV1;
    use tracedecay_domain::process_heap::{
        ProcessAllocatorReleaseV1, install_process_allocator_release_v1,
    };

    /// Two owners in one process run concurrently, each under its own plan:
    /// its width, its pool, and the width its pool's leaves report.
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
                        let pooled = install(|| (rayon::current_num_threads(), indexing_workers()))
                            .expect("owner pool");
                        (indexing_workers(), pooled)
                    })
                })
                .map(|worker| worker.join().expect("owner thread"))
        });
        assert_eq!(observed, [(1, (1, 1)), (2, (2, 2))]);
    }

    /// An operator chain one level short of the nesting limit is kept whole,
    /// so an extractor walks all of it. Every indexing pool, owned or
    /// standalone, must give that walk the stack it needs.
    #[test]
    fn every_indexing_pool_extracts_a_chain_just_below_the_nesting_limit() {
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
        assert!(install(extract).expect("standalone pool"));
        let owner = CodeIndexWorkerRuntimeV1::build(
            CodeIndexWorkerSelectionV1::Exact { workers: 2 },
            2,
            64 * 1024 * 1024 * 1024,
        )
        .expect("owner");
        let _entered = owner.enter();
        assert!(install(extract).expect("owner pool"));
    }

    static COLLECTED_ON_INDEXING_WORKERS: AtomicUsize = AtomicUsize::new(0);
    static COLLECTED_ON_INTERACTIVE_WORKERS: AtomicUsize = AtomicUsize::new(0);

    fn count_worker_collect() {
        if rayon::current_thread_index().is_none() {
            return;
        }
        match std::thread::current().name() {
            Some(name) if name.starts_with("tracedecay-source-scan") => {
                COLLECTED_ON_INTERACTIVE_WORKERS.fetch_add(1, Ordering::SeqCst);
            }
            _ => {
                COLLECTED_ON_INDEXING_WORKERS.fetch_add(1, Ordering::SeqCst);
            }
        }
    }

    fn wait_for_collects(counter: &AtomicUsize, expected: usize) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while counter.load(Ordering::SeqCst) < expected && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert_eq!(counter.load(Ordering::SeqCst), expected);
    }

    fn release_nothing() {}

    /// A pool's workers return their allocator heaps once per idle period:
    /// not while a fan-out on it runs, once on every one of its workers after
    /// it ends, and not again until another fan-out ran or a release of what
    /// one built asked for it. Each pool collects under its own activity, so
    /// work on one pool neither blocks nor fakes a collection on the other.
    #[test]
    fn an_idle_pool_collects_every_worker_heap_once_after_a_fan_out() {
        install_process_allocator_release_v1(ProcessAllocatorReleaseV1 {
            release: release_nothing,
            collect_calling_thread: count_worker_collect,
        })
        .expect("the only allocator release installed in this binary");
        let owner = CodeIndexWorkerRuntimeV1::build(
            CodeIndexWorkerSelectionV1::Exact { workers: 2 },
            2,
            64 * 1024 * 1024 * 1024,
        )
        .expect("two-worker owner");
        let runtime = &owner.0;
        let workers: usize = runtime
            .pools()
            .map(|pool| pool.threads.current_num_threads())
            .sum();
        let scan_workers = if cfg!(feature = "live-source") { 2 } else { 0 };
        assert_eq!(workers, 2 + scan_workers);
        assert!(!runtime.collect_idle_worker_heaps());

        let (started, started_rx) = std::sync::mpsc::channel();
        let (finish, finish_rx) = std::sync::mpsc::channel::<()>();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                runtime.install(move || {
                    started.send(()).expect("test waits for the fan-out");
                    finish_rx.recv().expect("test ends the fan-out");
                });
            });
            started_rx.recv().expect("fan-out started");
            assert!(!runtime.collect_idle_worker_heaps());
            finish.send(()).expect("fan-out waits for the test");
        });
        assert_eq!(COLLECTED_ON_INDEXING_WORKERS.load(Ordering::SeqCst), 0);

        assert!(runtime.collect_idle_worker_heaps());
        wait_for_collects(&COLLECTED_ON_INDEXING_WORKERS, 2);
        assert_eq!(COLLECTED_ON_INTERACTIVE_WORKERS.load(Ordering::SeqCst), 0);
        assert!(!runtime.collect_idle_worker_heaps());

        #[cfg(feature = "live-source")]
        {
            let (started, started_rx) = std::sync::mpsc::channel();
            let (finish, finish_rx) = std::sync::mpsc::channel::<()>();
            std::thread::scope(|scope| {
                scope.spawn(move || {
                    runtime.install_interactive(move || {
                        started.send(()).expect("test waits for the fan-out");
                        finish_rx.recv().expect("test ends the fan-out");
                    });
                });
                started_rx.recv().expect("fan-out started");
                assert!(!runtime.collect_idle_worker_heaps());
                finish.send(()).expect("fan-out waits for the test");
            });

            assert!(runtime.collect_idle_worker_heaps());
            wait_for_collects(&COLLECTED_ON_INTERACTIVE_WORKERS, 2);
            assert_eq!(COLLECTED_ON_INDEXING_WORKERS.load(Ordering::SeqCst), 2);
            assert!(!runtime.collect_idle_worker_heaps());
        }

        runtime.collect_worker_heaps_when_idle();
        assert!(runtime.collect_idle_worker_heaps());
        wait_for_collects(&COLLECTED_ON_INDEXING_WORKERS, 4);
        wait_for_collects(&COLLECTED_ON_INTERACTIVE_WORKERS, 2 * scan_workers);
        assert!(!runtime.collect_idle_worker_heaps());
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
        let pooled =
            install(|| (rayon::current_num_threads(), indexing_workers())).expect("owner pool");
        assert_eq!((indexing_workers(), pooled), (2, (2, 2)));
    }

    #[test]
    fn install_runs_the_caller_on_an_admitted_rayon_worker() {
        let on_worker =
            install(|| rayon::current_thread_index().is_some()).expect("code-index worker pool");
        assert!(
            on_worker,
            "direct-seal encode only parallelizes when the caller is already a rayon worker"
        );
    }

    /// Without an entered or installed owner, a foreground scan gets its own
    /// process-wide pool: while every standalone indexing worker is parked
    /// the scan's units still run instead of queueing behind them.
    #[cfg(feature = "live-source")]
    #[test]
    fn standalone_interactive_install_runs_while_the_standalone_indexing_pool_is_held() {
        let width = standalone_pool()
            .expect("standalone indexing pool")
            .current_num_threads();
        let released = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let (held, held_rx) = std::sync::mpsc::channel();
        for _ in 0..width {
            let held = held.clone();
            let released = Arc::clone(&released);
            standalone_pool()
                .expect("standalone indexing pool")
                .spawn(move || {
                    held.send(()).expect("test counts the held workers");
                    let (lock, wake) = &*released;
                    let mut done = lock.lock().expect("release lock");
                    while !*done {
                        done = wake.wait(done).expect("release wait");
                    }
                });
        }
        for _ in 0..width {
            held_rx
                .recv_timeout(std::time::Duration::from_secs(10))
                .expect("every standalone indexing worker held");
        }

        let (settled, settled_rx) = std::sync::mpsc::channel();
        let scanner = std::thread::spawn(move || {
            settled
                .send(install_interactive(|| {
                    rayon::scope(|scope| {
                        for _ in 0..width {
                            scope.spawn(|_| {
                                assert!(
                                    std::thread::current().name().is_some_and(
                                        |name| name.starts_with("tracedecay-source-scan")
                                    ),
                                    "interactive units run on source-scan workers"
                                );
                            });
                        }
                    });
                }))
                .expect("test waits for the scan");
        });
        let outcome = settled_rx.recv_timeout(std::time::Duration::from_secs(5));
        {
            let (lock, wake) = &*released;
            *lock.lock().expect("release lock") = true;
            wake.notify_all();
        }
        scanner.join().expect("scanner");
        outcome
            .expect("interactive scan must settle while the standalone indexing pool is held")
            .expect("interactive install");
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
    fn exact_selection_cannot_oversubscribe_logical_cpus() {
        assert_eq!(
            worker_plan_from(
                CodeIndexWorkerSelectionV1::Exact { workers: 17 },
                8,
                32 * INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1,
                None,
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
                8 * INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1,
                None,
            ),
            Err(CodeIndexWorkerPlanErrorV1::InvalidExactWorkerCount { workers: 0 })
        );
    }

    #[test]
    fn malformed_environment_override_is_a_typed_refusal() {
        assert!(matches!(
            worker_plan_from(
                CodeIndexWorkerSelectionV1::Automatic {},
                8,
                8 * INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1,
                Some("many"),
            ),
            Err(CodeIndexWorkerPlanErrorV1::MalformedEnvironment { .. })
        ));
        assert!(matches!(
            worker_plan_from(
                CodeIndexWorkerSelectionV1::Automatic {},
                8,
                8 * INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1,
                Some("0"),
            ),
            Err(CodeIndexWorkerPlanErrorV1::MalformedEnvironment { .. })
        ));
    }

    #[test]
    fn explicit_width_above_the_resident_budget_is_refused() {
        let error = worker_plan_from(
            CodeIndexWorkerSelectionV1::Exact { workers: 9 },
            128,
            12 * INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1,
            None,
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

    #[test]
    fn plan_identity_accepts_repetition_and_refuses_conflict() {
        let plan = worker_plan_from(
            CodeIndexWorkerSelectionV1::Automatic {},
            20,
            20 * INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1,
            None,
        )
        .expect("automatic plan");

        assert_eq!(compare_installed_plan(&plan, &plan), Ok(()));
        let conflicting = worker_plan_from(
            CodeIndexWorkerSelectionV1::Exact { workers: 4 },
            20,
            20 * INDEX_WORKER_RESIDENT_BUDGET_BYTES_V1,
            None,
        )
        .expect("exact plan");
        assert!(matches!(
            compare_installed_plan(&plan, &conflicting),
            Err(CodeIndexWorkerPlanInstallErrorV1::ConflictingPlan { .. })
        ));
    }
}
