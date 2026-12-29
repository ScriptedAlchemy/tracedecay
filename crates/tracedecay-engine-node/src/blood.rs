//! Blood owns generation storage and frees the index, lease, and prepared-row
//! allocations behind it. Rust borrows the active payload only during
//! synchronous provider calls.
use std::marker::PhantomData;
use std::ops::Range;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::rc::Rc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use napi::Result;

use crate::capture::PreparedFile;
use crate::generation::{Generation, destroy_index};
use crate::{Control, Providers, cancelled, native_error, timed_out};

// malloc on the supported 64-bit targets provides 16-byte alignment.
// The Blood header precedes the provider suffix by 16 bytes. A grant
// transfers exclusive access between the Node thread and a worker.
const _: () = assert!(align_of::<Providers>() <= 16 && size_of::<Providers>() > 0);
const _: () = assert!(align_of::<Generation>() <= 16 && size_of::<Generation>() > 0);
const _: fn() = || {
    fn require_send<T: Send>() {}
    require_send::<Generation>();
    require_send::<Providers>();
};

unsafe extern "C" fn drop_providers(address: u64) {
    // SAFETY: Blood has detached the closed engine after the last grant.
    unsafe { std::ptr::drop_in_place(address as *mut Providers) };
}

unsafe extern "C" fn destroy(index: usize, lease: usize, rows: usize, count: usize) {
    // SAFETY: Blood calls this once after detaching the generation. Each
    // nonzero pointer names a live initialized value or row slice; Blood
    // frees the allocations and drops the report separately.
    unsafe {
        if index != 0 {
            destroy_index(index, lease);
        }
        if rows != 0 {
            std::ptr::drop_in_place(std::ptr::slice_from_raw_parts_mut(
                rows as *mut PreparedFile,
                count,
            ));
        }
    }
}

pub struct Job {
    engine: usize,
    control: Control,
}

#[repr(u32)]
pub(crate) enum Operation {
    Read = 1,
    Index = 2,
    Discover = 3,
}

unsafe extern "C" {
    fn td_sample(engine: usize, begin: bool, destroy: u64) -> u32;
    fn td_execute(
        engine: usize,
        operation: u32,
        available: u32,
        context: u64,
        run: u64,
        cell: usize,
        load: usize,
        cas: usize,
        clock: usize,
        control: usize,
        size: usize,
        destroy: u64,
    ) -> u32;
    fn td_job_expired(elapsed: u64) -> bool;
    fn td_control_open() -> usize;
    fn td_control_close(address: usize);
    fn td_control_checkpoint(address: usize, elapsed: u64, load: usize) -> u32;
    fn td_control_is_cancelled(address: usize, load: usize) -> u32;
    fn blood_last_trap_code() -> i32;
}

// Blood lends the initialized byte for exactly one atomic operation. Its
// owning Control stays live through the synchronous call, including on abort.
unsafe extern "C" fn load_byte(address: usize) -> u32 {
    // SAFETY: the cell is allocated by td_control_open and only accessed atomically.
    let cell = unsafe { AtomicU8::from_ptr(address as *mut u8) };
    u32::from(cell.load(Ordering::Acquire))
}

unsafe extern "C" fn exchange_byte(address: usize, expected: u32, desired: u32) -> u32 {
    // SAFETY: same lifetime and alignment as load_byte.
    let cell = unsafe { AtomicU8::from_ptr(address as *mut u8) };
    u32::from(
        cell.compare_exchange(
            expected as u8,
            desired as u8,
            Ordering::AcqRel,
            Ordering::Acquire,
        )
        .is_ok(),
    )
}

unsafe extern "C" {
    fn td_open_engine(bytes: u64, grant: *mut u64, grant_len: usize) -> u32;
    fn td_admit_job(handle: u64, sample: bool, grant: *mut u64, grant_len: usize) -> u32;
    fn td_signal_job(
        handle: u64,
        action: u32,
        load: u64,
        cas: u64,
        destroy: u64,
        drop_providers: u64,
    ) -> u32;
    fn td_retire_job(handle: u64, destroy: u64, drop_providers: u64);
}

const SIGNAL_CANCEL: u32 = 0;
const SIGNAL_CLOSE: u32 = 1;
const SIGNAL_FINALIZE: u32 = 2;

pub(super) struct EngineHandle {
    handle: u64,
    _js_thread: PhantomData<Rc<()>>,
}

impl EngineHandle {
    pub(super) fn open(providers: Providers) -> Result<Self> {
        let provider_bytes = u64::try_from(size_of::<Providers>())
            .map_err(|_| native_error("Blood provider size exceeds u64"))?;
        let mut grant = [0u64; 2];
        // SAFETY: Blood writes two grant words and an uninitialized provider
        // suffix that this handle initializes before any admission.
        let status =
            checked(unsafe { td_open_engine(provider_bytes, grant.as_mut_ptr(), grant.len()) })?;
        if status == 0 {
            return Err(native_error("cannot allocate Blood engine"));
        }
        if status != 1 {
            return Err(native_error("invalid Blood engine admission"));
        }
        let [handle, provider_address] = grant;
        if handle == 0 || provider_address == 0 {
            return Err(native_error("invalid Blood engine grant"));
        }
        // SAFETY: Blood granted the uniquely owned, uninitialized provider slot.
        unsafe { (provider_address as *mut Providers).write(providers) };
        Ok(Self {
            handle,
            _js_thread: PhantomData,
        })
    }

    fn admit(&self, sample: bool) -> Result<[usize; 2]> {
        let mut grant = [0u64; 2];
        // SAFETY: the JS thread serializes lifecycle transitions, and Blood
        // grants engine/control addresses only for this admission.
        let status =
            checked(unsafe { td_admit_job(self.handle, sample, grant.as_mut_ptr(), grant.len()) })?;
        match status {
            1 => {
                let engine = usize::try_from(grant[0])
                    .map_err(|_| native_error("Blood engine grant exceeds host index"))?;
                let cell = usize::try_from(grant[1])
                    .map_err(|_| native_error("Blood job grant exceeds host index"))?;
                if engine == 0 || (cell == 0) != sample {
                    return Err(native_error("invalid Blood job grant"));
                }
                Ok([engine, cell])
            }
            2 => Err(native_error("code engine already has an in-flight job")),
            3 => Err(napi::Error::new(
                napi::Status::Closing,
                "code engine is closed",
            )),
            4 => Err(native_error("cannot allocate Blood job control")),
            _ => Err(native_error("invalid Blood job admission")),
        }
    }

    pub(super) fn sample(&self, begin: bool) -> Result<()> {
        let [engine, _] = self.admit(true)?;
        // SAFETY: admission reserves this idle sample until it finishes.
        match checked(unsafe { td_sample(engine, begin, destroy as *const () as u64) })? {
            1 => Ok(()),
            0 if begin => Err(native_error("expected a retained generation")),
            0 => Err(native_error("no active sample")),
            _ => Err(native_error("invalid Blood sample transition")),
        }
    }

    pub(super) fn begin(&self) -> Result<Job> {
        let [engine, address] = self.admit(false)?;
        Ok(Job {
            engine,
            control: Control {
                cell: JobCell::from_engine(address, self.handle),
                started: std::time::Instant::now(),
                fault: OnceLock::new(),
            },
        })
    }

    pub(super) fn signal(&self, closing: bool) -> Result<bool> {
        let action = if closing { SIGNAL_CLOSE } else { SIGNAL_CANCEL };
        // SAFETY: the JS thread serializes signals and retirement, and Blood
        // retains the function pointers only for this synchronous transition.
        match checked(unsafe {
            td_signal_job(
                self.handle,
                action,
                load_byte as *const () as u64,
                exchange_byte as *const () as u64,
                destroy as *const () as u64,
                drop_providers as *const () as u64,
            )
        })? {
            1 => Ok(true),
            2 => Ok(false),
            _ => Err(native_error("invalid Blood job signal")),
        }
    }
}

impl Drop for EngineHandle {
    fn drop(&mut self) {
        // SAFETY: this JS-thread finalizer releases the lifecycle owner. Blood
        // frees it now or when the final outstanding job retires.
        unsafe {
            td_signal_job(
                self.handle,
                SIGNAL_FINALIZE,
                load_byte as *const () as u64,
                exchange_byte as *const () as u64,
                destroy as *const () as u64,
                drop_providers as *const () as u64,
            )
        };
    }
}

#[repr(C)]
#[derive(Default)]
pub(crate) struct RefreshDirectory {
    head: usize,
}

unsafe extern "C" {
    fn td_register_refresh(directory: *mut RefreshDirectory, ticket: u64, cell: usize) -> bool;
    fn td_retire_refresh(directory: *mut RefreshDirectory, cell: usize);
    fn td_cancel_refresh(
        directory: *mut RefreshDirectory,
        ticket: u64,
        load: usize,
        cas: usize,
    ) -> u32;
}

impl RefreshDirectory {
    pub(crate) fn cancel(&mut self, ticket: u32) -> Result<()> {
        // SAFETY: the directory lock excludes retirement until the CAS returns.
        match checked(unsafe {
            td_cancel_refresh(
                self,
                ticket.into(),
                load_byte as *const () as usize,
                exchange_byte as *const () as usize,
            )
        })? {
            1 | 2 => Ok(()),
            _ => Err(native_error("invalid Blood refresh signal")),
        }
    }
}

/// Keep the registered cell alive through the last worker access. Dropping
/// a task that never reached compute must also withdraw its registration.
pub struct RefreshControl {
    cell: JobCell,
    directory: Option<Arc<Mutex<RefreshDirectory>>>,
}

impl RefreshControl {
    pub(crate) fn register(directory: Arc<Mutex<RefreshDirectory>>, ticket: u32) -> Result<Self> {
        let cell = JobCell::new()?;
        {
            let mut entries = directory.lock().map_err(native_error)?;
            // SAFETY: the guard below removes this cell before its destructor runs.
            if !checked(unsafe { td_register_refresh(&mut *entries, ticket.into(), cell.0) })? {
                return Err(native_error("cannot allocate Blood refresh ticket"));
            }
        }
        Ok(Self {
            cell,
            directory: Some(directory),
        })
    }

    pub(crate) fn cell(&self) -> &JobCell {
        &self.cell
    }

    pub(crate) fn finish(&mut self) -> Result<()> {
        let Some(directory) = &self.directory else {
            return Ok(());
        };
        let mut entries = directory.lock().map_err(native_error)?;
        // SAFETY: the directory is exclusively borrowed and this cell is live.
        checked(unsafe { td_retire_refresh(&mut *entries, self.cell.0) })?;
        drop(entries);
        self.directory = None;
        Ok(())
    }
}

impl Drop for RefreshControl {
    fn drop(&mut self) {
        let Some(directory) = &self.directory else {
            return;
        };
        let mut entries = directory
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // SAFETY: removal by cell identity is idempotent, including after replacement.
        unsafe { td_retire_refresh(&mut *entries, self.cell.0) }
    }
}

pub(crate) struct JobCell(usize, Option<u64>);

impl JobCell {
    pub(crate) fn new() -> Result<Self> {
        // SAFETY: the returned allocation is unique and owned by this handle.
        let address = checked(unsafe { td_control_open() })?;
        if address == 0 {
            return Err(native_error("cannot allocate Blood job control"));
        }
        Ok(Self(address, None))
    }

    fn from_engine(address: usize, lifecycle: u64) -> Self {
        Self(address, Some(lifecycle))
    }

    pub(crate) fn checkpoint(&self, elapsed: u64) -> Result<u32> {
        // SAFETY: the loader borrows this cell only during this call.
        checked(unsafe { td_control_checkpoint(self.0, elapsed, load_byte as *const () as usize) })
    }

    pub(crate) fn is_cancelled(&self) -> Result<bool> {
        // SAFETY: the loader borrows this cell only during this call.
        match checked(unsafe { td_control_is_cancelled(self.0, load_byte as *const () as usize) })?
        {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(native_error("invalid Blood cancellation state")),
        }
    }
}

impl Drop for JobCell {
    fn drop(&mut self) {
        if let Some(lifecycle) = self.1 {
            // SAFETY: the pending bridge drops this engine cell on the JS
            // thread after every worker borrow has ended.
            unsafe {
                td_retire_job(
                    lifecycle,
                    destroy as *const () as u64,
                    drop_providers as *const () as u64,
                )
            }
        } else {
            // SAFETY: the last word refresh handle is gone.
            unsafe { td_control_close(self.0) }
        }
    }
}

pub(crate) fn checked<T>(value: T) -> Result<T> {
    // SAFETY: read immediately on the worker that called the export. Zero
    // may also be a valid score, so the return value alone is insufficient.
    match unsafe { blood_last_trap_code() } {
        0 => Ok(value),
        code => Err(native_error(format!("Blood engine trapped ({code})"))),
    }
}

struct Invocation<'a, F, T> {
    control: &'a Control,
    work: Option<F>,
    result: Option<Result<T>>,
}

unsafe extern "C" fn invoke<F, T>(
    context: u64,
    providers: u64,
    source: u64,
    destination: u64,
    workers: u32,
) -> u32
where
    F: FnOnce(
        &mut Providers,
        Option<&Generation>,
        u32,
        &Control,
    ) -> Result<(T, Option<Generation>)>,
{
    // SAFETY: dispatch pins this invocation on the calling stack for both callbacks.
    let invocation = unsafe { &mut *(context as *mut Invocation<'_, F, T>) };
    let Some(work) = invocation.work.take() else {
        return 0;
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        invocation.control.checkpoint()?;
        // SAFETY: Blood loans only the immutable active generation, or null.
        // A fresh destination is disjoint and is never read before success.
        let previous = unsafe { (source as *const Generation).as_ref() };
        // SAFETY: only this admitted job can access the initialized suffix.
        let providers = unsafe { &mut *(providers as *mut Providers) };
        let (value, candidate) = work(providers, previous, workers, invocation.control)?;
        match (destination, candidate) {
            (0, None) => {}
            (0, Some(_)) | (_, None) => {
                return Err(native_error("inconsistent generation allocation"));
            }
            (address, Some(next)) => {
                // SAFETY: dispatch specifies the exact size and alignment above.
                unsafe { (address as *mut Generation).write(next) };
            }
        }
        Ok(value)
    }))
    .unwrap_or_else(|_| Err(native_error("native engine provider panicked")));
    let success = result.is_ok();
    invocation.result = Some(result);
    u32::from(success)
}

unsafe extern "C" fn clock(context: usize) -> u64 {
    // SAFETY: the control is live through synchronous settlement.
    let control = unsafe { &*(context as *const Control) };
    if control.fault.get().is_some() {
        u64::MAX
    } else {
        control.elapsed_ms()
    }
}

impl Control {
    pub(super) fn deadline_reached(&self) -> Result<bool> {
        // SAFETY: the clock observation is passed by value.
        checked(unsafe { td_job_expired(self.elapsed_ms()) })
    }
}

impl Job {
    pub(super) fn execute<F, T>(&mut self, operation: Operation, work: F) -> Result<T>
    where
        F: FnOnce(
            &mut Providers,
            Option<&Generation>,
            u32,
            &Control,
        ) -> Result<(T, Option<Generation>)>,
    {
        let mut invocation = Invocation {
            control: &self.control,
            work: Some(work),
            result: None::<Result<T>>,
        };
        let available = match operation {
            Operation::Discover => std::thread::available_parallelism()
                .map_err(native_error)?
                .get(),
            Operation::Read | Operation::Index => 1,
        };
        // SAFETY: engine is disjoint from the callback data. Both callbacks are
        // synchronous and never retain their arguments or unwind through Blood.
        let status = checked(unsafe {
            td_execute(
                self.engine,
                operation as u32,
                available as u32,
                std::ptr::from_mut(&mut invocation) as u64,
                invoke::<F, T> as *const () as u64,
                self.control.cell.0,
                load_byte as *const () as usize,
                exchange_byte as *const () as usize,
                clock as *const () as usize,
                std::ptr::from_ref(&self.control) as usize,
                size_of::<Generation>(),
                destroy as *const () as u64,
            )
        })?;
        self.control.check_fault()?;
        match (status, invocation.result) {
            (1, Some(Ok(value))) => Ok(value),
            (2, _) => Err(cancelled()),
            (3, _) => Err(timed_out()),
            (4, Some(Err(error))) => Err(error),
            (5, None) => Err(native_error("code engine has no indexed generation")),
            (6, None) => Err(native_error("Blood could not allocate generation storage")),
            _ => Err(native_error("inconsistent Blood transaction result")),
        }
    }
}

unsafe extern "C" {
    fn td_readers(
        files: usize,
        available: usize,
        context: u64,
        admit: u64,
        run: u64,
        checked: *mut usize,
        len: usize,
    ) -> u32;
}

struct Readers<'a> {
    admit: &'a (dyn Fn() -> Result<bool> + Sync),
    run: &'a (dyn Fn(usize, Range<usize>) -> Result<()> + Sync),
    error: OnceLock<napi::Error>,
}

impl Readers<'_> {
    fn call(&self, work: impl FnOnce() -> Result<bool>) -> u32 {
        if self.error.get().is_some() {
            return 0;
        }
        match catch_unwind(AssertUnwindSafe(work))
            .unwrap_or_else(|_| Err(native_error("checkout provider panicked")))
        {
            Ok(true) => 1,
            Ok(false) => 2,
            Err(error) => {
                self.error.get_or_init(|| error);
                0
            }
        }
    }
}

unsafe extern "C" fn admit_read(context: u64) -> u32 {
    // SAFETY: Blood joins all tasks before the shared callback scope ends.
    let readers = unsafe { &*(context as *const Readers<'_>) };
    readers.call(readers.admit)
}

unsafe extern "C" fn read_range(context: u64, lane: usize, start: usize, end: usize) -> u32 {
    // SAFETY: the only shared state is accessed through Sync providers.
    let readers = unsafe { &*(context as *const Readers<'_>) };
    readers.call(|| (readers.run)(lane, start..end).map(|()| true))
}

/// Blood owns admission, work assignment and joining. A failed read discards the result.
pub(crate) fn readers(
    files: usize,
    admit: impl Fn() -> Result<bool> + Sync,
    run: impl Fn(usize, Range<usize>) -> Result<()> + Sync,
) -> Result<usize> {
    let readers = Readers {
        admit: &admit,
        run: &run,
        error: OnceLock::new(),
    };
    let available = std::thread::available_parallelism().map_err(native_error)?;
    let mut completed = 0;
    // SAFETY: the callbacks borrow readers only until all Blood tasks join.
    // The completed count is written once by the caller after that join.
    let status = checked(unsafe {
        td_readers(
            files,
            available.get(),
            std::ptr::from_ref(&readers) as u64,
            admit_read as *const () as u64,
            read_range as *const () as u64,
            &mut completed,
            1,
        )
    })?;
    if let Some(error) = readers.error.into_inner() {
        return Err(error);
    }
    if status != 1 || completed != files {
        return Err(native_error("incomplete Blood checkout read"));
    }
    Ok(completed)
}

// Blood owns the immutable words. The handle is moved with its generation
// and never cloned or shared outside that generation's lifetime.
pub(crate) struct OrdinalSet {
    address: usize,
    words: usize,
}

pub(crate) unsafe extern "C" fn check_control(context: u64) -> u32 {
    // SAFETY: the synchronous join borrows control until it returns.
    let control = unsafe { &*(context as *const Control) };
    u32::from(control.checkpoint().is_ok())
}

unsafe extern "C" {
    fn td_ordinals(
        symbols: usize,
        ids: *const usize,
        len: usize,
        result: *mut usize,
        size: usize,
    ) -> u32;
    fn td_limited_roots(
        flags: *const u8,
        symbols: usize,
        edges: *const crate::declarations::RelationInput,
        edge_count: usize,
        control: u64,
        check: u64,
        result: *mut usize,
        len: usize,
    ) -> u32;
    fn td_release_ordinals(bits: *mut u64);
}

impl OrdinalSet {
    pub(crate) fn new(symbols: usize, ids: &[usize]) -> Result<Self> {
        let mut result = [0; 2];
        // SAFETY: both disjoint slices live until the export returns.
        let status = checked(unsafe {
            td_ordinals(
                symbols,
                ids.as_ptr(),
                ids.len(),
                result.as_mut_ptr(),
                result.len(),
            )
        })?;
        Self::from_result(symbols, status, result)
    }

    pub(crate) fn limited(
        flags: &[u8],
        edges: &[crate::declarations::RelationInput],
        control: &Control,
    ) -> Result<Self> {
        let mut result = [0; 2];
        // SAFETY: Blood borrows flags, edges, and control only for this
        // synchronous call.
        let status = checked(unsafe {
            td_limited_roots(
                flags.as_ptr(),
                flags.len(),
                edges.as_ptr(),
                edges.len(),
                std::ptr::from_ref(control) as u64,
                check_control as *const () as u64,
                result.as_mut_ptr(),
                result.len(),
            )
        })?;
        if status == 0 {
            control.checkpoint()?;
        }
        Self::from_result(flags.len(), status, result)
    }

    fn from_result(symbols: usize, status: u32, result: [usize; 2]) -> Result<Self> {
        match status {
            1 if result[0] != 0 && result[1] == symbols.div_ceil(64).max(1) => Ok(Self {
                address: result[0],
                words: result[1],
            }),
            2 => Err(native_error("ordinal exceeds generation table")),
            3 => Err(native_error("cannot allocate generation bitmap")),
            _ => Err(native_error("invalid Blood generation bitmap")),
        }
    }

    pub(crate) fn words(&self) -> &[u64] {
        // SAFETY: Blood initialized every word and never writes after publication.
        unsafe { std::slice::from_raw_parts(self.address as *const u64, self.words) }
    }

    pub(crate) fn contains(&self, id: usize) -> bool {
        self.words()[id / 64] & (1 << (id % 64)) != 0
    }
}

impl Drop for OrdinalSet {
    fn drop(&mut self) {
        // SAFETY: the generation's last borrow ended before its destructor.
        unsafe { td_release_ordinals(self.address as *mut u64) }
    }
}
