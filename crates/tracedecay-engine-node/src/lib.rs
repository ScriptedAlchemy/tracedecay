//! The engine jobs that Rust still runs. The Node host in engine/node reads the
//! arguments and Blood owns the engine, the job and its settlement. Blood calls
//! one entry for each method, and an entry leaves one tape behind. A Blood
//! export with the same name replaces an entry.
use std::ffi::c_void;
use std::fmt::Display;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, OnceLock};
use std::{ptr, slice, str};

use tracedecay_code_index::blood::Text;
use tracedecay_code_index::parallelism::{index_width, install};
use tracedecay_code_index::production::{
    CodeIndexExecutionControlV1, CodeIndexInterruptionV1, CodeIndexProductionErrorV1,
};
use tracedecay_domain::{CommitId, ProjectId, RepositoryId, WorktreeId, telemetry};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

mod accounts;
mod blood;
mod capture;
mod declarations;
mod facts;
mod generation;
mod selector;
mod tape;

use accounts::HostedSource;
use capture::Inputs;
use generation::{Generation, build_generation, destroy_index, outline};
use selector::{LineRange, Operation, Query, Selector};
use tape::Answer;

static RESIDENT_MEMORY: OnceLock<Arc<ProcessResidentMemoryV1>> = OnceLock::new();

/// Why a job is refused. The code is the `code` of the JavaScript error.
#[derive(Debug)]
pub(crate) struct Error {
    code: &'static str,
    reason: String,
}

pub(crate) type Result<T> = std::result::Result<T, Error>;

fn invalid_input(reason: impl Display) -> Error {
    Error {
        code: "InvalidArg",
        reason: reason.to_string(),
    }
}

fn native_error(reason: impl Display) -> Error {
    Error {
        code: "GenericFailure",
        reason: reason.to_string(),
    }
}

fn cancelled() -> Error {
    Error {
        code: "Cancelled",
        reason: "code engine job was cancelled".to_owned(),
    }
}

fn timed_out() -> Error {
    native_error("code engine job exceeded its 30 second work budget")
}

fn production_error(error: CodeIndexProductionErrorV1) -> Error {
    match error {
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::Cancelled) => cancelled(),
        CodeIndexProductionErrorV1::Interrupted(CodeIndexInterruptionV1::DeadlineExceeded) => {
            timed_out()
        }
        other => native_error(other),
    }
}

/// A text that the host lends for one job. Zero is an absent argument.
#[repr(C)]
struct Lent {
    address: usize,
    length: usize,
}

impl Lent {
    fn bytes(&self) -> Option<&[u8]> {
        // SAFETY: the host keeps every text of a request until the job retires.
        (self.address != 0)
            .then(|| unsafe { slice::from_raw_parts(self.address as *const u8, self.length) })
    }

    fn text(&self) -> Result<Option<&str>> {
        self.bytes()
            .map(|bytes| str::from_utf8(bytes).map_err(native_error))
            .transpose()
    }

    fn required(&self) -> Result<&str> {
        self.text()?
            .ok_or_else(|| native_error("missing engine argument"))
    }
}

#[repr(C)]
struct RequestSelector {
    path: Lent,
    name: Lent,
    line: u32,
    has_line: bool,
}

impl RequestSelector {
    fn open(&self) -> Result<Selector<'_>> {
        Ok(Selector {
            path: self.path.text()?,
            name: self.name.text()?,
            line: self.has_line.then_some(self.line),
        })
    }
}

/// `EngineRequest` in engine/blood/requests.blood.
#[repr(C)]
struct Request {
    files: u64,
    commit: Lent,
    source: RequestSelector,
    target: RequestSelector,
    ranges: *const LineRange,
    range_count: usize,
    exact: Lent,
    suffix: Lent,
    root: Lent,
    others: *const Text,
    other_count: usize,
    hosted: *const HostedSource,
    hosted_count: usize,
    operation: u32,
    limit: u32,
    depth: u32,
    has_target: bool,
    has_ranges: bool,
    has_member: bool,
    has_hosted: bool,
    resolve: bool,
}

/// # Safety
/// A nonempty list must be initialized and live for the returned borrow.
unsafe fn lent_rows<'a, T>(rows: *const T, count: usize) -> &'a [T] {
    if count == 0 {
        &[]
    } else {
        // SAFETY: guaranteed by the caller.
        unsafe { slice::from_raw_parts(rows, count) }
    }
}

impl Request {
    fn files(&self) -> Inputs {
        Inputs(self.files)
    }

    fn commit(&self) -> Result<Option<CommitId>> {
        self.commit
            .text()?
            .map(|id| CommitId::new(id).map_err(invalid_input))
            .transpose()
    }

    fn query(&self) -> Result<Query<'_>> {
        Ok(Query {
            operation: Operation::from_code(self.operation)
                .ok_or_else(|| native_error("unknown project-code selection"))?,
            selector: self.source.open()?,
            to: self.has_target.then(|| self.target.open()).transpose()?,
            // SAFETY: the host keeps every row of a request until the job retires.
            ranges: self
                .has_ranges
                .then(|| unsafe { lent_rows(self.ranges, self.range_count) }),
            member: if self.has_member {
                Some((self.exact.required()?, self.suffix.required()?))
            } else {
                None
            },
            limit: self.limit,
            depth: self.depth,
        })
    }

    fn others(&self) -> &[Text] {
        // SAFETY: the host keeps every row of a request until the job retires.
        unsafe { lent_rows(self.others, self.other_count) }
    }

    fn hosted(&self) -> Option<&[HostedSource]> {
        // SAFETY: as in `others`.
        self.has_hosted
            .then(|| unsafe { lent_rows(self.hosted, self.hosted_count) })
    }
}

/// `EngineScope` in engine/blood/engine.blood.
#[repr(C)]
struct EngineScope {
    project: Lent,
    repository: Lent,
    worktree: Lent,
}

pub(crate) struct Scope {
    project: ProjectId,
    repository: RepositoryId,
    worktree: WorktreeId,
}

/// `JobGrant` in engine/blood/engine.blood.
#[repr(C)]
#[derive(Clone, Copy)]
struct Grant {
    scope: usize,
    source: usize,
    destination: usize,
    control: u64,
    load: u64,
    telemetry: u64,
    workers: u32,
}

// The layouts that Blood and the C host use on the supported 64-bit targets.
const _: () = assert!(
    size_of::<Request>() == 224
        && size_of::<EngineScope>() == 48
        && size_of::<Grant>() == 56
        && size_of::<Generation>() == 32
);
// A grant moves exclusive access between the JavaScript thread and a worker.
const _: fn() = || {
    fn require_send<T: Send>() {}
    require_send::<Generation>();
};

unsafe extern "C" {
    fn td_job_checkpoint(control: u64, load: u64) -> u32;
    fn td_job_expired(control: u64) -> bool;
    fn td_control_is_cancelled(control: u64, load: u64) -> u32;
    fn td_node_register(env: *mut c_void, exports: *mut c_void) -> *mut c_void;
}

/// The control cell of one job, which Blood reads to stop it.
#[derive(Clone, Copy)]
pub(crate) struct JobCell {
    address: u64,
    load: u64,
}

impl JobCell {
    pub(crate) fn address(&self) -> usize {
        self.address as usize
    }
}

pub(crate) struct Control {
    pub(crate) cell: JobCell,
    // Extraction probes cannot return errors directly.
    fault: OnceLock<String>,
}

impl Control {
    fn check_fault(&self) -> Result<()> {
        match self.fault.get() {
            Some(reason) => Err(native_error(reason)),
            None => Ok(()),
        }
    }

    pub(crate) fn checkpoint(&self) -> Result<()> {
        self.check_fault()?;
        // SAFETY: the job outlives its entry, which holds this control.
        let JobCell { address, load } = self.cell;
        match blood::checked(unsafe { td_job_checkpoint(address, load) })? {
            1 => Ok(()),
            2 => Err(cancelled()),
            3 => Err(timed_out()),
            _ => Err(native_error("invalid Blood job state")),
        }
    }

    fn probe(&self, answer: Result<bool>) -> bool {
        answer.unwrap_or_else(|error| {
            self.fault.get_or_init(|| error.reason);
            true
        })
    }
}

impl CodeIndexExecutionControlV1 for Control {
    fn job(&self) -> usize {
        self.cell.address()
    }

    fn is_cancelled(&self) -> bool {
        let JobCell { address, load } = self.cell;
        // SAFETY: the job outlives its entry, which holds this control.
        let state = blood::checked(unsafe { td_control_is_cancelled(address, load) });
        self.probe(state.and_then(|state| match state {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(native_error("invalid Blood cancellation state")),
        }))
    }

    fn is_deadline_exceeded(&self) -> bool {
        // SAFETY: Blood reads only the immutable start time of this live job.
        self.probe(blood::checked(unsafe { td_job_expired(self.cell.address) }))
    }
}

fn resident_memory() -> &'static Arc<ProcessResidentMemoryV1> {
    RESIDENT_MEMORY.get_or_init(|| {
        Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        ))
    })
}

/// One admitted job, for as long as its entry runs.
struct Job<'a> {
    request: &'a Request,
    grant: Grant,
    control: Control,
}

impl Job<'_> {
    fn scope(&self) -> Result<Scope> {
        // SAFETY: the engine keeps its scope until this job has retired.
        let scope = unsafe { &*(self.grant.scope as *const EngineScope) };
        Ok(Scope {
            project: ProjectId::new(scope.project.required()?).map_err(native_error)?,
            repository: RepositoryId::new(scope.repository.required()?).map_err(native_error)?,
            worktree: WorktreeId::new(scope.worktree.required()?).map_err(native_error)?,
        })
    }

    fn previous(&self) -> Option<&Generation> {
        // SAFETY: Blood lends the immutable active generation, or null. Fresh
        // storage is disjoint from it and is never read before success.
        unsafe { (self.grant.source as *const Generation).as_ref() }
    }

    fn generation(&self) -> Result<&Generation> {
        self.previous()
            .ok_or_else(|| native_error("missing Blood read generation"))
    }

    /// The lanes of this job. An index has an exact width.
    fn width(&self, exact: Option<usize>) -> Result<usize> {
        let limit = resident_memory().limit_bytes();
        index_width(exact, self.grant.workers as usize, limit).map_err(native_error)
    }
}

/// Store the answer or the failure of `work`. Neither an error nor a panic may
/// unwind through Blood.
///
/// # Safety
/// `answer` must be a writable slot.
unsafe fn settle(answer: *mut u64, work: impl FnOnce() -> Result<Answer>) -> bool {
    let result = catch_unwind(AssertUnwindSafe(work))
        .unwrap_or_else(|_| Err(native_error("native engine provider panicked")));
    let (tape, done) = match result {
        Ok(value) => (value.into_raw(), true),
        Err(error) => (error.publish(), false),
    };
    // SAFETY: guaranteed by the caller.
    unsafe { *answer = tape };
    done
}

macro_rules! entry {
    ($name:ident, |$job:ident| $work:expr) => {
        #[unsafe(no_mangle)]
        unsafe extern "C" fn $name(
            grant: *const Grant,
            request: *const Request,
            answer: *mut u64,
        ) -> bool {
            // SAFETY: the host lends all three until this entry returns.
            unsafe {
                settle(answer, || {
                    let grant = *grant;
                    let $job = Job {
                        request: &*request,
                        grant,
                        control: Control {
                            cell: JobCell {
                                address: grant.control,
                                load: grant.load,
                            },
                            fault: OnceLock::new(),
                        },
                    };
                    let value = $work?;
                    // All probes have joined. A faulty one must refuse the
                    // answer before Blood can claim completion.
                    $job.control.check_fault()?;
                    Ok(value)
                })
            }
        }
    };
}

fn index(job: &Job<'_>) -> Result<Answer> {
    let Grant {
        workers,
        destination,
        ..
    } = job.grant;
    let width = job.width(Some(workers as usize))?;
    let (scope, files, commit) = (job.scope()?, job.request.files(), job.request.commit()?);
    let (previous, control) = (job.previous(), &job.control);
    let (next, indexed) = install(width, || {
        build_generation(&scope, files, commit, previous, resident_memory(), control)
    })
    .map_err(native_error)??;
    control.check_fault()?;
    if destination == 0 {
        return Err(native_error("inconsistent generation allocation"));
    }
    // SAFETY: Blood granted storage of this exact size, and nothing after this
    // write can refuse the job.
    unsafe { ptr::write(destination as *mut Generation, next) };
    Ok(indexed)
}

fn outline_files(job: &Job<'_>) -> Result<Answer> {
    let (scope, files, commit) = (job.scope()?, job.request.files(), job.request.commit()?);
    let control = &job.control;
    install(job.width(None)?, || {
        outline(&scope, files, commit, resident_memory(), control)
    })
    .map_err(native_error)?
}

fn declaration_names(job: &Job<'_>) -> Result<Answer> {
    let (files, control) = (job.request.files(), &job.control);
    install(job.width(None)?, || capture::discover(files, control)).map_err(native_error)?
}

fn account(job: &Job<'_>) -> Result<Answer> {
    let request = job.request;
    job.generation()?.account(
        &request.query()?,
        &request.files().into_texts()?,
        request.root.required()?,
        request.others(),
        request.hosted(),
        &job.control,
    )
}

entry!(td_job_index, |job| index(&job));
entry!(td_job_outline, |job| outline_files(&job));
entry!(td_job_names, |job| declaration_names(&job));
entry!(td_job_account, |job| account(&job));
entry!(td_job_impact, |job| {
    let Selector { path, name, .. } = job.request.source.open()?;
    job.generation()?
        .impact(path.unwrap_or_default(), name, &job.control)
});
entry!(td_job_facts, |job| job
    .generation()?
    .facts(&job.control, job.request.resolve));
entry!(td_job_syntax, |job| job
    .generation()?
    .syntax(job.request.source.path.required()?, &job.control));
entry!(td_job_select, |job| job
    .generation()?
    .select(&job.request.query()?, &job.control));
entry!(td_job_reached, |job| job
    .generation()?
    .reached(&job.request.query()?, &job.control));

/// The processors this process may use, with Linux affinity and CPU quota,
/// or 0 when they cannot be counted.
#[unsafe(no_mangle)]
extern "C" fn td_available_processors() -> u32 {
    std::thread::available_parallelism()
        .map_or(0, |count| u32::try_from(count.get()).unwrap_or(u32::MAX))
}

/// The handle that Rust spans use, so that Blood spans add to the same totals.
#[unsafe(no_mangle)]
extern "C" fn td_telemetry() -> u64 {
    telemetry::handle()
}

/// Destroys a detached index and its charge. Blood frees both allocations.
#[unsafe(no_mangle)]
unsafe extern "C" fn td_drop_generation(index: usize, lease: usize) {
    // SAFETY: Blood calls this once for a generation that no job borrows.
    unsafe { destroy_index(index, lease) }
}

/// The symbol Node looks up. Only the root crate can export it while Rust links
/// the addon.
#[unsafe(no_mangle)]
unsafe extern "C" fn napi_register_module_v1(
    env: *mut c_void,
    exports: *mut c_void,
) -> *mut c_void {
    // SAFETY: both handles belong to this registration call.
    unsafe { td_node_register(env, exports) }
}
