//! Blood owns the two generation allocations in the engine record. Rust
//! borrows the active payload only during synchronous provider calls.
use std::ops::Range;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use napi::Result;

use crate::generation::Generation;
use crate::{Control, cancelled, native_error, timed_out};

// malloc on the supported 64-bit targets provides 16-byte alignment.
// Engine can move between worker threads under the host mutex.
const _: () = assert!(align_of::<Generation>() <= 16 && size_of::<Generation>() > 0);
const _: fn() = || {
    fn require_send<T: Send>() {}
    require_send::<Generation>();
};

#[repr(C)]
#[derive(Default)]
pub(crate) struct Engine {
    storage: [u64; 2],
}

unsafe extern "C" fn destroy(address: u64) {
    // SAFETY: Blood calls this once for each initialized allocation, after
    // removing it from the engine and before freeing its storage.
    unsafe { std::ptr::drop_in_place(address as *mut Generation) };
}

impl Drop for Engine {
    fn drop(&mut self) {
        // SAFETY: the last engine owner has exclusive access to both generations.
        unsafe { td_close(self, destroy as *const () as u64) };
    }
}

impl Engine {
    pub(crate) fn sample(&mut self, begin: bool) -> Result<()> {
        // SAFETY: no provider borrows survive the preceding transaction.
        match checked(unsafe { td_sample(self, begin, destroy as *const () as u64) })? {
            1 => Ok(()),
            0 if begin => Err(native_error("expected a retained generation")),
            0 => Err(native_error("no active sample")),
            _ => Err(native_error("invalid Blood sample transition")),
        }
    }
}

#[repr(u32)]
pub(crate) enum Operation {
    Read = 1,
    Index = 2,
    Discover = 3,
}

unsafe extern "C" {
    fn td_sample(engine: *mut Engine, begin: bool, destroy: u64) -> u32;
    fn td_close(engine: *mut Engine, destroy: u64);
    fn td_execute(
        engine: *mut Engine,
        operation: u32,
        available: u32,
        context: u64,
        run: u64,
        finish: u64,
        size: usize,
        destroy: u64,
    ) -> u32;
    pub(crate) fn td_settle(flags: u32) -> u32;
    fn td_control_open() -> usize;
    fn td_control_close(address: usize);
    fn td_control_cancel(address: usize, load: usize, cas: usize) -> u32;
    fn td_control_claim(address: usize, load: usize, cas: usize) -> u32;
    fn td_control_checkpoint(address: usize, expired: bool, load: usize) -> u32;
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

#[repr(C)]
#[derive(Default)]
pub(super) struct Gate {
    storage: [u64; 2],
}

unsafe extern "C" {
    fn td_admit_job(gate: *mut Gate, sample: bool) -> u32;
    fn td_job_address(gate: *mut Gate) -> usize;
    fn td_signal_job(gate: *mut Gate, closing: bool, load: usize, cas: usize) -> u32;
    fn td_retire_job(gate: *mut Gate);
}

impl Gate {
    fn admit(&mut self, sample: bool) -> Result<()> {
        // SAFETY: all accesses to this record hold the lifecycle mutex.
        match checked(unsafe { td_admit_job(self, sample) })? {
            1 => Ok(()),
            2 => Err(native_error("code engine already has an in-flight job")),
            3 => Err(napi::Error::new(
                napi::Status::Closing,
                "code engine is closed",
            )),
            4 => Err(native_error("cannot allocate Blood job control")),
            _ => Err(native_error("invalid Blood job admission")),
        }
    }

    pub(super) fn check_idle(&mut self) -> Result<()> {
        self.admit(true)
    }

    pub(super) fn begin(&mut self, owner: Arc<Mutex<crate::Lifecycle>>) -> Result<JobCell> {
        self.admit(false)?;
        // SAFETY: admission installed a live cell. Only JobCell::drop retires it.
        let address = checked(unsafe { td_job_address(self) })?;
        Ok(JobCell(address, Some(owner)))
    }

    pub(super) fn signal(&mut self, closing: bool) -> Result<bool> {
        // SAFETY: the mutex excludes retirement until both callbacks return.
        match checked(unsafe {
            td_signal_job(
                self,
                closing,
                load_byte as *const () as usize,
                exchange_byte as *const () as usize,
            )
        })? {
            1 => Ok(true),
            2 => Ok(false),
            _ => Err(native_error("invalid Blood job signal")),
        }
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
pub(crate) struct RefreshControl {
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

pub(crate) struct JobCell(usize, Option<Arc<Mutex<crate::Lifecycle>>>);

impl JobCell {
    pub(crate) fn new() -> Result<Self> {
        // SAFETY: the returned allocation is unique and owned by this handle.
        let address = checked(unsafe { td_control_open() })?;
        if address == 0 {
            return Err(native_error("cannot allocate Blood job control"));
        }
        Ok(Self(address, None))
    }

    fn transition(&self, apply: unsafe extern "C" fn(usize, usize, usize) -> u32) -> Result<bool> {
        // SAFETY: both callbacks are synchronous and operate on this live cell only.
        match checked(unsafe {
            apply(
                self.0,
                load_byte as *const () as usize,
                exchange_byte as *const () as usize,
            )
        })? {
            1 => Ok(true),
            2 => Ok(false),
            _ => Err(native_error("invalid Blood job transition")),
        }
    }

    pub(crate) fn cancel(&self) -> Result<bool> {
        self.transition(td_control_cancel)
    }
    pub(crate) fn claim(&self) -> Result<bool> {
        self.transition(td_control_claim)
    }

    pub(crate) fn checkpoint(&self, expired: bool) -> Result<u32> {
        // SAFETY: the loader borrows this cell only during this call.
        checked(unsafe { td_control_checkpoint(self.0, expired, load_byte as *const () as usize) })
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
        if let Some(owner) = &self.1 {
            let mut lifecycle = owner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            // SAFETY: the worker has joined and the lock excludes host signals.
            unsafe { td_retire_job(&mut lifecycle.gate) }
        } else {
            // SAFETY: the last ranking or word refresh handle is gone.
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
    claim_error: Option<napi::Error>,
}

unsafe extern "C" fn invoke<F, T>(context: u64, source: u64, destination: u64, workers: u32) -> u32
where
    F: FnOnce(Option<&Generation>, u32) -> Result<(T, Option<Generation>)>,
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
        let (value, candidate) = work(previous, workers)?;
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

unsafe extern "C" fn claim<F, T>(context: u64) -> u32 {
    // SAFETY: dispatch supplies the same live invocation, after invoke returns.
    let invocation = unsafe { &mut *(context as *mut Invocation<'_, F, T>) };
    match invocation.control.claim() {
        Ok(flags) => flags,
        Err(error) => {
            invocation.claim_error = Some(error);
            0
        }
    }
}

pub(crate) fn dispatch<F, T>(
    engine: &mut Engine,
    control: &Control,
    operation: Operation,
    work: F,
) -> Result<T>
where
    F: FnOnce(Option<&Generation>, u32) -> Result<(T, Option<Generation>)>,
{
    let mut invocation = Invocation {
        control,
        work: Some(work),
        result: None::<Result<T>>,
        claim_error: None,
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
            engine,
            operation as u32,
            available as u32,
            std::ptr::from_mut(&mut invocation) as u64,
            invoke::<F, T> as *const () as u64,
            claim::<F, T> as *const () as u64,
            size_of::<Generation>(),
            destroy as *const () as u64,
        )
    })?;
    if let Some(error) = invocation.claim_error {
        return Err(error);
    }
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

unsafe extern "C" {
    fn td_readers(
        files: usize,
        available: usize,
        words: bool,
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

/// Blood owns admission, work assignment and joining. Only a soft budget
/// stop may return a partial prefix. Hard failures discard the whole result.
pub(crate) fn readers(
    files: usize,
    words: bool,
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
            words,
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
    if status != 1 || completed > files || (!words && completed != files) {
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

pub(crate) enum Member {
    Followed,
    SameName,
    Other,
}

unsafe extern "C" fn classify_member<F: Fn(usize) -> Member>(provider: u64, member: usize) -> u32 {
    // SAFETY: the synchronous walk borrows its caller's classifier.
    let classify = unsafe { &*(provider as *const F) };
    match catch_unwind(AssertUnwindSafe(|| classify(member))) {
        Ok(Member::Followed) => 1,
        Ok(Member::SameName) => 2,
        Ok(Member::Other) => 3,
        Err(_) => 0,
    }
}

pub(crate) unsafe extern "C" fn check_control(context: u64) -> u32 {
    // SAFETY: the synchronous join borrows control until it returns.
    let control = unsafe { &*(context as *const Control) };
    u32::from(control.checkpoint().is_ok())
}

unsafe extern "C" {
    fn td_inherited(
        symbols: usize,
        pairs: *const u64,
        pairs_len: usize,
        classes: *const u8,
        classes_len: usize,
        provider: u64,
        classify: u64,
        context: u64,
        check: u64,
        result: *mut usize,
        result_len: usize,
    ) -> u32;
    fn td_ordinals(
        symbols: usize,
        ids: *const usize,
        len: usize,
        result: *mut usize,
        size: usize,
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

    pub(crate) fn inherited<F: Fn(usize) -> Member>(
        symbols: usize,
        pairs: &[u64],
        classes: &[u8],
        classify: F,
        control: &Control,
    ) -> Result<Self> {
        let mut result = [0; 2];
        // SAFETY: the synchronous walk borrows all three inputs and the control.
        let status = checked(unsafe {
            td_inherited(
                symbols,
                pairs.as_ptr(),
                pairs.len(),
                classes.as_ptr(),
                classes.len(),
                &classify as *const F as u64,
                classify_member::<F> as *const () as u64,
                control as *const Control as u64,
                check_control as *const () as u64,
                result.as_mut_ptr(),
                result.len(),
            )
        })?;
        if status == 0 {
            control.checkpoint()?;
        }
        Self::from_result(symbols, status, result)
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
