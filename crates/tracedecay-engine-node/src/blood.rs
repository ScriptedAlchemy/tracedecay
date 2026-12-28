//! Calls are synchronous. No pointers or Rust borrows survive an export.
use std::panic::{AssertUnwindSafe, catch_unwind};

use napi::Result;

use crate::{Control, cancelled, native_error, timed_out};

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub(crate) struct Engine {
    active: u32,
    retained: u32,
}

impl Engine {
    pub(crate) fn holds(self, slot: u32) -> bool {
        slot == self.active || slot == self.retained
    }

    pub(crate) fn sample(&mut self, begin: bool) -> Result<()> {
        let mut next = *self;
        // SAFETY: the transition only borrows this local candidate state.
        match checked(unsafe { td_sample(&mut next, begin) })? {
            1 => {
                *self = next;
                Ok(())
            }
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
    pub(crate) fn td_plan(compatible: bool, files: *mut u8, len: usize) -> u32;
    fn td_sample(engine: *mut Engine, begin: bool) -> u32;
    fn td_execute(
        engine: *mut Engine,
        operation: u32,
        available: u32,
        context: u64,
        run: u64,
        finish: u64,
    ) -> u32;
    pub(crate) fn td_settle(flags: u32) -> u32;
    pub(crate) fn td_permit(outstanding: u64, candidates: u32) -> u32;
    fn blood_last_trap_code() -> i32;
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

unsafe extern "C" fn invoke<F, T>(context: u64, source: u32, destination: u32, workers: u32) -> u32
where
    F: FnOnce(u32, u32, u32) -> Result<T>,
{
    // SAFETY: dispatch pins this invocation on the calling stack for both callbacks.
    let invocation = unsafe { &mut *(context as *mut Invocation<'_, F, T>) };
    let Some(work) = invocation.work.take() else {
        return 0;
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        invocation.control.checkpoint()?;
        work(source, destination, workers)
    }))
    .unwrap_or_else(|_| Err(native_error("native engine provider panicked")));
    let success = result.is_ok();
    invocation.result = Some(result);
    u32::from(success)
}

unsafe extern "C" fn claim<F, T>(context: u64) -> u32 {
    // SAFETY: dispatch supplies the same live invocation, after invoke returns.
    let invocation = unsafe { &*(context as *const Invocation<'_, F, T>) };
    invocation.control.claim()
}

pub(crate) fn dispatch<F, T>(
    engine: &mut Engine,
    control: &Control,
    operation: Operation,
    work: F,
) -> Result<T>
where
    F: FnOnce(u32, u32, u32) -> Result<T>,
{
    let mut invocation = Invocation {
        control,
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
            engine,
            operation as u32,
            available as u32,
            std::ptr::from_mut(&mut invocation) as u64,
            invoke::<F, T> as *const () as u64,
            claim::<F, T> as *const () as u64,
        )
    })?;
    match (status, invocation.result) {
        (1, Some(Ok(value))) => Ok(value),
        (2, _) => Err(cancelled()),
        (3, _) => Err(timed_out()),
        (4, Some(Err(error))) => Err(error),
        (5, None) => Err(native_error("code engine has no indexed generation")),
        _ => Err(native_error("inconsistent Blood transaction result")),
    }
}
