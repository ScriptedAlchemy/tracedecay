//! Calls are synchronous. No pointers or Rust borrows survive an export.
use napi::Result;

use crate::native_error;

unsafe extern "C" {
    pub(crate) fn td_relations(view_kind: u32) -> u32;
    pub(crate) fn td_plan(compatible: bool, files: *mut u8, len: usize) -> u32;
    pub(crate) fn td_sample(occupancy: u32, begin: bool) -> u32;
    pub(crate) fn td_settle(flags: u32) -> u32;
    pub(crate) fn td_permit(outstanding: u64, candidates: u32) -> u32;
    fn blood_last_trap_code() -> i32;
    pub(crate) fn td_rank(
        fts: f64,
        jaccard: f64,
        cosine: f64,
        trust: f64,
        updated: f64,
        now: f64,
        count: u64,
        result: *mut f64,
        len: usize,
    ) -> u32;
    pub(crate) fn td_walk(
        seeds: *const u64,
        len: usize,
        depth: u32,
        budget: u64,
        stop: u64,
        context: u64,
        pull: u64,
        emit: u64,
    ) -> u32;
}

pub(crate) fn checked<T>(value: T) -> Result<T> {
    // SAFETY: read immediately on the worker that called the export. Zero
    // may also be a valid score, so the return value alone is insufficient.
    match unsafe { blood_last_trap_code() } {
        0 => Ok(value),
        code => Err(native_error(format!("Blood engine trapped ({code})"))),
    }
}
