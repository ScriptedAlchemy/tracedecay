//! Calls that run Rust providers on Blood's schedule.
use std::ops::Range;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::OnceLock;

use crate::{Control, Error, Result, native_error};

unsafe extern "C" {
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
    error: OnceLock<Error>,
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

pub(crate) unsafe extern "C" fn check_control(context: u64) -> u32 {
    // SAFETY: the synchronous join borrows control until it returns.
    let control = unsafe { &*(context as *const Control) };
    u32::from(control.checkpoint().is_ok())
}
