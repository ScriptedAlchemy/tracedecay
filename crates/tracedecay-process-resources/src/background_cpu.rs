//! The indexing owner keeps one Blood semaphore open for its joined work.

use std::num::NonZeroUsize;

use thiserror::Error;
use tracedecay_domain::telemetry;

const OK: u32 = 1;
const STALLED: u32 = 2;
const STALE: u32 = 4;

// Blood targets 64-bit hosts.
unsafe extern "C" {
    fn td_cpu_open(width: usize) -> u64;
    fn td_cpu_close(handle: u64) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// Why the budget could not admit work or take a unit back.
#[derive(Clone, Debug, Eq, Error, PartialEq)]
pub enum BackgroundCpuErrorV1 {
    #[error("the background CPU budget could not open (trap {trap})")]
    Open { trap: i32 },
    #[error("the background CPU budget or permit is no longer open")]
    Stale,
    #[error("the background CPU budget is held by an update that never finished")]
    Stalled,
    #[error("background CPU admission failed (status {status}, trap {trap})")]
    Native { status: u32, trap: i32 },
}

/// One process-wide background CPU budget shared across subsystems.
#[derive(Debug)]
pub struct ProcessBackgroundCpuV1 {
    width: NonZeroUsize,
    budget: u64,
}

impl Drop for ProcessBackgroundCpuV1 {
    fn drop(&mut self) {
        self.invalidate();
    }
}

/// Drops cannot return an error, so they log the capacity they lost.
fn report(operation: &str, error: &BackgroundCpuErrorV1) {
    telemetry::error(
        "process_resources.background_cpu",
        format_args!("{operation} failed: {error}"),
    );
}

impl ProcessBackgroundCpuV1 {
    /// Construct an authority with `width` concurrently admitted CPU units.
    ///
    /// Production composition constructs exactly one at the effective worker
    /// width and injects it; nothing here registers it process-wide.
    pub fn new(width: NonZeroUsize) -> Result<Self, BackgroundCpuErrorV1> {
        // SAFETY: the call takes a scalar, and its trap code is read on this
        // thread before any other Blood call.
        let (budget, trap) = unsafe { (td_cpu_open(width.get()), blood_last_trap_code()) };
        if budget == 0 || trap != 0 {
            return Err(BackgroundCpuErrorV1::Open { trap });
        }
        Ok(Self { width, budget })
    }

    #[must_use]
    pub const fn width(&self) -> NonZeroUsize {
        self.width
    }

    pub fn handle(&self) -> u64 {
        self.budget
    }

    pub fn refusal(status: u32) -> BackgroundCpuErrorV1 {
        match status {
            STALLED => BackgroundCpuErrorV1::Stalled,
            STALE => BackgroundCpuErrorV1::Stale,
            _ => BackgroundCpuErrorV1::Native { status, trap: 0 },
        }
    }

    /// Refuse all further admission. Waiters return [`BackgroundCpuErrorV1::Stale`]
    /// within about a second, and permits already held can still be returned.
    pub fn invalidate(&self) {
        // SAFETY: Blood validates the handle, and the trap code is read on
        // this thread before any other Blood call.
        let (status, trap) = unsafe { (td_cpu_close(self.budget), blood_last_trap_code()) };
        if trap != 0 || !matches!(status, OK | STALE) {
            report("close", &BackgroundCpuErrorV1::Native { status, trap });
        }
    }
}
