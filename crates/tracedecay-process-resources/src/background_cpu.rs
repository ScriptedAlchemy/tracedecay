//! Process-wide admission for background CPU work.
//!
//! The authority counts active CPU units rather than owning an executor, so
//! its consumers keep their own executors while sharing one hard ceiling.
//!
//! A Blood semaphore owns the units and parks waiters in no particular order.
//! Rust records the permits the current thread holds, by budget, and returns
//! each one when its scope ends, including during unwind.
//!
//! There is no process-global instance. The composition root that sizes the
//! process budget constructs the one production authority and hands the
//! `Arc` to every consumer; tests construct isolated authorities the same way.

use std::cell::RefCell;
use std::num::NonZeroUsize;

use thiserror::Error;
use tracedecay_domain::telemetry;

const OK: u32 = 1;
const STALLED: u32 = 2;
const NO_PERMIT: u32 = 3;
const STALE: u32 = 4;

// Blood targets 64-bit hosts.
unsafe extern "C" {
    fn td_cpu_open(width: usize) -> u64;
    fn td_cpu_close(handle: u64) -> u32;
    fn td_cpu_acquire(handle: u64, permit: *mut u64, permit_len: usize) -> u32;
    fn td_cpu_release(permit: u64) -> u32;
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
    #[error("a background CPU permit could not be recorded")]
    NoPermit,
    #[error("background CPU admission failed (status {status}, trap {trap})")]
    Native { status: u32, trap: i32 },
}

fn settled(status: u32, trap: i32) -> Result<(), BackgroundCpuErrorV1> {
    match (status, trap) {
        (OK, 0) => Ok(()),
        (STALLED, 0) => Err(BackgroundCpuErrorV1::Stalled),
        (NO_PERMIT, 0) => Err(BackgroundCpuErrorV1::NoPermit),
        (STALE, 0) => Err(BackgroundCpuErrorV1::Stale),
        _ => Err(BackgroundCpuErrorV1::Native { status, trap }),
    }
}

struct HeldPermitV1 {
    budget: u64,
    permit: u64,
}

thread_local! {
    /// This thread's permits, at most one per budget.
    static HELD_PERMITS: RefCell<Vec<HeldPermitV1>> = const { RefCell::new(Vec::new()) };
}

fn holds(budget: u64) -> bool {
    HELD_PERMITS.with_borrow(|held| held.iter().any(|entry| entry.budget == budget))
}

fn take_held(budget: u64) -> Option<u64> {
    HELD_PERMITS.with_borrow_mut(|held| {
        let index = held.iter().position(|entry| entry.budget == budget)?;
        Some(held.swap_remove(index).permit)
    })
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

/// Returns the unit held for one operation. A yield that could not resume
/// leaves nothing to return.
struct HeldUnitV1<'a>(&'a ProcessBackgroundCpuV1);

impl Drop for HeldUnitV1<'_> {
    fn drop(&mut self) {
        if let Err(error) = self.0.give_back() {
            report("release", &error);
        }
    }
}

/// A unit lent to other work until the caller resumes.
struct YieldedUnitV1<'a> {
    authority: &'a ProcessBackgroundCpuV1,
    resumed: bool,
}

impl YieldedUnitV1<'_> {
    fn resume(&mut self) -> Result<(), BackgroundCpuErrorV1> {
        if !std::mem::replace(&mut self.resumed, true) {
            self.authority.acquire()?;
        }
        Ok(())
    }
}

impl Drop for YieldedUnitV1<'_> {
    fn drop(&mut self) {
        if let Err(error) = self.resume() {
            report("resume", &error);
        }
    }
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

    /// Run one active work unit under the process budget, waiting while it is
    /// full. Nested work on the same thread reuses the unit it already holds of
    /// this budget instead of waiting on itself. A unit of another budget stays
    /// held and does not count towards this one.
    ///
    /// An error before admission means that `operation` did not run. A unit
    /// that cannot be returned is also an error, and discards the result.
    pub fn with_permit<R>(&self, operation: impl FnOnce() -> R) -> Result<R, BackgroundCpuErrorV1> {
        if holds(self.budget) {
            return Ok(operation());
        }
        self.acquire()?;
        let _unit = HeldUnitV1(self);
        let result = operation();
        self.give_back()?;
        Ok(result)
    }

    /// Yield the caller's active unit of this budget for a pool-boundary join.
    ///
    /// Production callers use this only at the indexing-pool boundary, where
    /// the caller is not a leaf waiting on stolen children. Nested leaves
    /// must not return their unit here: that hands it to another waiter and
    /// reassigns the same parent the role on resume. The unit is reacquired
    /// before the caller resumes, including during unwind.
    pub fn with_yielded_permit<R>(
        &self,
        operation: impl FnOnce() -> R,
    ) -> Result<R, BackgroundCpuErrorV1> {
        if !holds(self.budget) {
            return Ok(operation());
        }
        self.give_back()?;
        let mut unit = YieldedUnitV1 {
            authority: self,
            resumed: false,
        };
        let result = operation();
        unit.resume()?;
        Ok(result)
    }

    /// Refuse all further admission. Waiters return [`BackgroundCpuErrorV1::Stale`]
    /// within about a second, and permits already held can still be returned.
    pub fn invalidate(&self) {
        // SAFETY: Blood validates the handle, and the trap code is read on
        // this thread before any other Blood call.
        let (status, trap) = unsafe { (td_cpu_close(self.budget), blood_last_trap_code()) };
        match settled(status, trap) {
            Ok(()) | Err(BackgroundCpuErrorV1::Stale) => {}
            Err(error) => report("close", &error),
        }
    }

    /// Record one unit for this thread, waiting while the budget is full.
    fn acquire(&self) -> Result<(), BackgroundCpuErrorV1> {
        let mut permit = 0;
        // SAFETY: Blood borrows one initialized word for this call and
        // validates the handle. The trap code is read as in invalidate.
        let (status, trap) = unsafe {
            (
                td_cpu_acquire(self.budget, &mut permit, 1),
                blood_last_trap_code(),
            )
        };
        let admission = settled(status, trap);
        if let Err(BackgroundCpuErrorV1::Native { .. }) = admission {
            // The trap may have kept a unit, and nobody would return it.
            self.invalidate();
        }
        admission?;
        HELD_PERMITS.with_borrow_mut(|held| {
            held.push(HeldPermitV1 {
                budget: self.budget,
                permit,
            });
        });
        Ok(())
    }

    /// Return this thread's unit, if it still holds one. A permit that Blood
    /// cannot take back is lost capacity, so the budget closes rather than
    /// leaving others to wait for it.
    fn give_back(&self) -> Result<(), BackgroundCpuErrorV1> {
        let Some(permit) = take_held(self.budget) else {
            return Ok(());
        };
        // SAFETY: as in invalidate, for the permit's handle.
        let (status, trap) = unsafe { (td_cpu_release(permit), blood_last_trap_code()) };
        let returned = settled(status, trap);
        if returned.is_err() {
            self.invalidate();
        }
        returned
    }
}

#[cfg(test)]
mod tests {
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::sync::Barrier;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Duration;

    use super::*;

    fn authority(width: usize) -> ProcessBackgroundCpuV1 {
        ProcessBackgroundCpuV1::new(NonZeroUsize::new(width).expect("nonzero width"))
            .expect("background CPU budget")
    }

    /// A unit that was not returned leaves this waiting on a one-unit budget.
    fn admits_another_thread(authority: &ProcessBackgroundCpuV1) -> bool {
        std::thread::scope(|scope| {
            scope
                .spawn(|| authority.with_permit(|| true))
                .join()
                .expect("other thread")
        })
        .expect("other thread's unit")
    }

    #[test]
    fn concurrent_callers_never_exceed_the_width_and_all_finish() {
        let authority = authority(4);
        let (active, maximum) = (AtomicUsize::new(0), AtomicUsize::new(0));
        let start = Barrier::new(16);
        std::thread::scope(|scope| {
            for _ in 0..16 {
                scope.spawn(|| {
                    start.wait();
                    authority
                        .with_permit(|| {
                            let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                            maximum.fetch_max(current, Ordering::SeqCst);
                            std::thread::sleep(Duration::from_millis(5));
                            active.fetch_sub(1, Ordering::SeqCst);
                        })
                        .expect("background unit");
                });
            }
        });
        assert!(maximum.into_inner() <= 4);
        assert_eq!(active.into_inner(), 0);
    }

    #[test]
    fn nested_work_reuses_its_parents_unit() {
        let authority = authority(1);
        assert_eq!(
            authority.with_permit(|| authority.with_permit(|| 7)),
            Ok(Ok(7))
        );
        assert!(admits_another_thread(&authority));
    }

    #[test]
    fn yielded_unit_serves_other_work_and_returns_to_the_caller() {
        let authority = authority(1);
        let held = authority.with_permit(|| {
            let yielded = authority.with_yielded_permit(|| admits_another_thread(&authority));
            (yielded, holds(authority.budget))
        });
        assert_eq!(held, Ok((Ok(true), true)));
        assert!(!holds(authority.budget));
        assert!(admits_another_thread(&authority));
    }

    #[test]
    fn a_panic_returns_the_unit_from_held_and_yielded_scopes() {
        let authority = authority(1);
        let held = catch_unwind(AssertUnwindSafe(|| {
            authority.with_permit(|| panic!("injected background panic"))
        }));
        assert!(held.is_err());
        assert!(admits_another_thread(&authority));

        let yielded = catch_unwind(AssertUnwindSafe(|| {
            authority
                .with_permit(|| authority.with_yielded_permit(|| panic!("injected join panic")))
        }));
        assert!(yielded.is_err());
        assert!(!holds(authority.budget));
        assert!(admits_another_thread(&authority));
    }

    #[test]
    fn nested_owners_each_hold_their_own_unit() {
        let (outer, inner) = (authority(1), authority(1));
        let held = Barrier::new(2);
        let finished = AtomicBool::new(false);
        std::thread::scope(|scope| {
            let contender = scope.spawn(|| {
                held.wait();
                inner.with_permit(|| finished.load(Ordering::SeqCst))
            });
            let nested = outer.with_permit(|| {
                inner.with_permit(|| {
                    held.wait();
                    std::thread::sleep(Duration::from_millis(50));
                    // Waiting for the outer unit here would never end.
                    let reused = outer.with_permit(|| 7);
                    finished.store(true, Ordering::SeqCst);
                    reused
                })
            });
            assert_eq!(nested, Ok(Ok(Ok(7))));
            assert_eq!(
                contender.join().expect("contender thread"),
                Ok(true),
                "nested work ran outside the inner owner's ceiling"
            );
        });
        assert!(admits_another_thread(&outer));
        assert!(admits_another_thread(&inner));
    }

    #[test]
    fn yielding_one_owner_keeps_the_other_owners_unit() {
        let (outer, inner) = (authority(1), authority(1));
        let kept = outer.with_permit(|| {
            inner.with_permit(|| {
                let yielded = inner.with_yielded_permit(|| holds(outer.budget));
                (yielded, holds(inner.budget), holds(outer.budget))
            })
        });
        assert_eq!(kept, Ok(Ok((Ok(true), true, true))));
        assert!(admits_another_thread(&outer));
        assert!(admits_another_thread(&inner));
    }

    #[test]
    fn invalidation_ends_a_wait_and_the_held_unit_still_returns() {
        let authority = authority(1);
        std::thread::scope(|scope| {
            let waited = authority.with_permit(|| {
                let waiter = scope.spawn(|| authority.with_permit(|| ()));
                std::thread::sleep(Duration::from_millis(50));
                authority.invalidate();
                waiter.join().expect("waiting thread")
            });
            assert_eq!(waited, Ok(Err(BackgroundCpuErrorV1::Stale)));
        });
        assert!(!holds(authority.budget));
    }

    #[test]
    fn a_unit_that_cannot_be_returned_closes_the_budget() {
        let authority = authority(1);
        let outcome = authority.with_permit(|| {
            HELD_PERMITS.with_borrow_mut(|held| held[0].permit = 0);
        });
        assert_eq!(outcome, Err(BackgroundCpuErrorV1::Stale));
        // The unit is gone, so waiting for it would never end.
        assert_eq!(
            authority.with_permit(|| ()),
            Err(BackgroundCpuErrorV1::Stale)
        );
    }

    #[test]
    fn a_budget_that_closes_during_a_yield_is_a_typed_failure() {
        let authority = authority(1);
        let outcome =
            authority.with_permit(|| authority.with_yielded_permit(|| authority.invalidate()));
        // The outer scope could not resume, so it returns nothing.
        assert_eq!(outcome, Ok(Err(BackgroundCpuErrorV1::Stale)));
        let ran = AtomicBool::new(false);
        assert_eq!(
            authority.with_permit(|| ran.store(true, Ordering::SeqCst)),
            Err(BackgroundCpuErrorV1::Stale)
        );
        assert!(!ran.into_inner());
    }
}
