//! Blood's trap state, and the checkpoint that Blood calls back while it works.
use crate::{Control, Result, native_error};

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

pub(crate) unsafe extern "C" fn check_control(context: u64) -> u32 {
    // SAFETY: the synchronous join borrows control until it returns.
    let control = unsafe { &*(context as *const Control) };
    u32::from(control.checkpoint().is_ok())
}
