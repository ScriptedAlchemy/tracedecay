//! Typed ownership at the Blood ledger boundary. The addon holds one authority
//! for the process. Each issued handle owns one linear Blood reservation.

use std::num::NonZeroU64;
use std::sync::Arc;
use tracedecay_domain::{CodeGenerationId, ProjectId, WorktreeId, telemetry};

#[repr(C)]
#[derive(Default)]
struct Decision {
    lease: u64,
    used: u64,
    requested: u64,
    limit: u64,
    high: u64,
    floor: u64,
}

unsafe extern "C" {
    fn td_physical_memory() -> u64;
    fn td_process_counters(values: *mut u64, count: usize) -> u32;
    fn td_trim_allocator();
    fn td_memory_trim(callback: usize);
    fn td_memory_limit(physical: u64) -> u64;
    fn td_memory_open(limit: u64, physical: u64, isolated: u64) -> u64;
    fn td_memory_close(handle: u64) -> u32;
    fn td_memory_begin(handle: u64) -> u64;
    fn td_memory_used(handle: u64) -> u64;
    fn td_memory_retain(
        handle: u64,
        project: *const u8,
        project_len: usize,
        worktree: *const u8,
        worktree_len: usize,
        generation: *const u8,
        generation_len: usize,
        bytes: u64,
        out: *mut Decision,
    ) -> u32;
    fn td_memory_grow(
        handle: u64,
        operation: u64,
        lease: u64,
        bytes: u64,
        callback: usize,
        supplied: *const u64,
        len: usize,
        out: *mut Decision,
    ) -> u32;
    fn td_memory_shrink(lease: u64, measured: u64, prior: *mut u64, len: usize) -> u32;
    fn td_memory_release(lease: u64) -> u32;
    fn blood_last_trap_code() -> i32;
}

pub const DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1: NonZeroU64 =
    NonZeroU64::MIN.saturating_add(6 * 1024 * 1024 * 1024 - 1);

pub fn detected_process_resident_memory_limit_v1() -> NonZeroU64 {
    // SAFETY: scalar system query. Failed detection must not widen admission.
    let limit = unsafe { td_memory_limit(td_physical_memory()) };
    NonZeroU64::new(limit).unwrap_or(NonZeroU64::MIN)
}

pub fn release_process_allocator_memory_v1() -> bool {
    // SAFETY: the linked platform callback takes no arguments or borrowed data.
    unsafe {
        td_memory_trim(td_trim_allocator as *const () as usize);
        blood_last_trap_code() == 0
    }
}

/// One kernel reading of this process's resident set, split by whether the
/// kernel can take the pages back without swapping.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProcessResidentSampleV1 {
    /// Every resident page (`VmRSS`), clean file-backed mappings included.
    pub resident_bytes: u64,
    /// Anonymous and shared-memory pages (`RssAnon + RssShmem`).
    pub unreclaimable_bytes: u64,
    /// Anonymous pages the kernel moved to swap (`VmSwap`).
    pub swapped_bytes: u64,
    /// Remaining committed capacity across every finite ancestor `memory.max`.
    /// Committed bytes include swap and exclude reclaimable inactive file pages.
    /// `None` means no finite cgroup ceiling was observed.
    pub cgroup_headroom_bytes: Option<u64>,
}

type Sampler = dyn Fn() -> Option<ProcessResidentSampleV1> + Send + Sync;

pub struct ResidentMemoryPressureV1 {
    limit: NonZeroU64,
    sampler: Arc<Sampler>,
}

impl ResidentMemoryPressureV1 {
    pub fn with_sampler(limit: NonZeroU64, sampler: Arc<Sampler>) -> Self {
        Self { limit, sampler }
    }
}

/// Stable component label inside one exact generation identity.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ResidentMemoryComponentIdV1(&'static str);

impl ResidentMemoryComponentIdV1 {
    pub fn new(value: &'static str) -> Result<Self, ResidentMemoryComponentIdErrorV1> {
        if value.is_empty()
            || value.len() > 128
            || value.trim() != value
            || value.chars().any(char::is_control)
        {
            return Err(ResidentMemoryComponentIdErrorV1);
        }
        Ok(Self(value))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("resident-memory component id must be canonical and at most 128 bytes")]
pub struct ResidentMemoryComponentIdErrorV1;

/// Exact owner of retained process memory.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ResidentMemoryKeyV1 {
    pub project_id: ProjectId,
    pub worktree_id: WorktreeId,
    pub generation_id: CodeGenerationId,
    pub component: ResidentMemoryComponentIdV1,
}

/// Typed refusal after one bounded reclaim pass.
///
/// Two distinct refusals, never collapsed into one: the modeled reservations
/// are full, or measured admission pressure is over budget while the model
/// still claims room. Both name the exact bytes that produced them so callers
/// need not guess, and neither is ever a silent stall.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ResidentMemoryAdmissionFailureV1 {
    /// Admitted reservations plus this request exceed the configured limit.
    #[error(
        "resident-memory admission denied: used={used_bytes} requested={requested_bytes} limit={limit_bytes}"
    )]
    ReservationCeiling {
        used_bytes: u64,
        requested_bytes: u64,
        limit_bytes: u64,
    },
    /// Measured admission pressure reached the high watermark. Process
    /// allocations or shared cgroup pressure take precedence over reservations.
    #[error(
        "resident-memory admission over budget: observed_admission={observed_bytes} configured_limit={limit_bytes} high_watermark={high_watermark_bytes} requested={requested_bytes} floor={floor_bytes}"
    )]
    ObservedOverBudget {
        observed_bytes: u64,
        limit_bytes: u64,
        high_watermark_bytes: u64,
        requested_bytes: u64,
        floor_bytes: u64,
    },
    /// Blood could not decide. No charge changed.
    #[error("resident-memory ledger failed: status={status} trap={trap}")]
    LedgerFailed { status: u32, trap: i32 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ResidentMemoryAdjustmentFailureV1 {
    #[error(
        "resident-memory reservation cannot grow after allocation: reserved={reserved_bytes} measured={measured_bytes}"
    )]
    Growth {
        reserved_bytes: u64,
        measured_bytes: u64,
    },
    #[error("resident-memory ledger failed: status={status} trap={trap}")]
    LedgerFailed { status: u32, trap: i32 },
}

impl Decision {
    fn check(&self, status: u32) -> Result<(), ResidentMemoryAdmissionFailureV1> {
        // SAFETY: this is the first Blood call on this thread after admission.
        let trap = unsafe { blood_last_trap_code() };
        match (status, trap) {
            (1, 0) => Ok(()),
            (2, 0) => Err(ResidentMemoryAdmissionFailureV1::ReservationCeiling {
                used_bytes: self.used,
                requested_bytes: self.requested,
                limit_bytes: self.limit,
            }),
            (3, 0) => Err(ResidentMemoryAdmissionFailureV1::ObservedOverBudget {
                observed_bytes: self.used,
                limit_bytes: self.limit,
                high_watermark_bytes: self.high,
                requested_bytes: self.requested,
                floor_bytes: self.floor,
            }),
            _ => Err(ResidentMemoryAdmissionFailureV1::LedgerFailed { status, trap }),
        }
    }
}

pub struct ResidentMemorySnapshotV1 {
    pub used_bytes: u64,
}

pub struct ProcessResidentMemoryV1 {
    handle: u64,
    limit: NonZeroU64,
    pressure: Option<Arc<ResidentMemoryPressureV1>>,
}

impl std::fmt::Debug for ProcessResidentMemoryV1 {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProcessResidentMemoryV1")
            .field("limit", &self.limit)
            .finish_non_exhaustive()
    }
}

impl ProcessResidentMemoryV1 {
    pub fn new(limit: NonZeroU64) -> Self {
        // SAFETY: scalar inputs only. An invalid handle refuses every request.
        let handle = unsafe { td_memory_open(limit.get(), td_physical_memory(), 0) };
        Self {
            handle,
            limit,
            pressure: None,
        }
    }

    pub fn with_pressure(limit: NonZeroU64, pressure: Arc<ResidentMemoryPressureV1>) -> Self {
        // SAFETY: isolated authority, with a pressure limit independent of the ledger ceiling.
        let handle = unsafe { td_memory_open(limit.get(), 0, pressure.limit.get()) };
        Self {
            handle,
            limit,
            pressure: Some(pressure),
        }
    }

    pub const fn limit_bytes(&self) -> u64 {
        self.limit.get()
    }

    pub fn snapshot(&self) -> ResidentMemorySnapshotV1 {
        // SAFETY: self keeps the ledger open throughout the read.
        ResidentMemorySnapshotV1 {
            used_bytes: unsafe { td_memory_used(self.handle) },
        }
    }

    pub fn begin_operation(self: &Arc<Self>) -> ResidentMemoryOperationV1 {
        // SAFETY: the operation keeps the authority alive.
        ResidentMemoryOperationV1 {
            authority: self.clone(),
            operation: unsafe { td_memory_begin(self.handle) },
        }
    }

    pub fn reserve(
        self: &Arc<Self>,
        key: ResidentMemoryKeyV1,
        requested: NonZeroU64,
    ) -> Result<ResidentMemoryReservationV1, ResidentMemoryAdmissionFailureV1> {
        let _span = telemetry::span("runtime_core.resident.reserve");
        let mut out = Decision::default();
        let project = key.project_id.as_str();
        let worktree = key.worktree_id.as_str();
        let generation = key.generation_id.as_str();
        // SAFETY: Blood copies the three borrowed strings before returning.
        let status = unsafe {
            td_memory_retain(
                self.handle,
                project.as_ptr(),
                project.len(),
                worktree.as_ptr(),
                worktree.len(),
                generation.as_ptr(),
                generation.len(),
                requested.get(),
                &mut out,
            )
        };
        out.check(status)?;
        Ok(ResidentMemoryReservationV1(out.lease))
    }
}

fn report_drop(action: &str, status: u32) {
    // SAFETY: read the current thread's trap before any further Blood call.
    let trap = unsafe { blood_last_trap_code() };
    if (status, trap) != (1, 0) {
        telemetry::error(
            "resident_memory",
            format_args!("{action} failed: status={status} trap={trap}"),
        );
    }
}

impl Drop for ProcessResidentMemoryV1 {
    fn drop(&mut self) {
        // SAFETY: the last Rust owner retires the handle. Blood leases hold their own references.
        report_drop("close", unsafe { td_memory_close(self.handle) });
    }
}

#[derive(Debug)]
pub struct ResidentMemoryReservationV1(u64);

impl Drop for ResidentMemoryReservationV1 {
    fn drop(&mut self) {
        // SAFETY: this guard uniquely owns the linear reservation.
        report_drop("release", unsafe { td_memory_release(self.0) });
    }
}

#[derive(Clone, Debug)]
pub struct ResidentMemoryOperationV1 {
    authority: Arc<ProcessResidentMemoryV1>,
    operation: u64,
}

impl ResidentMemoryOperationV1 {
    fn grow(
        &self,
        lease: u64,
        bytes: NonZeroU64,
    ) -> Result<Decision, ResidentMemoryAdmissionFailureV1> {
        let mut out = Decision::default();
        let mut callback = td_process_counters as *const () as usize;
        let supplied = self.authority.pressure.as_ref().and_then(|pressure| {
            callback = 0;
            (pressure.sampler)().map(|s| {
                [
                    s.unreclaimable_bytes,
                    s.swapped_bytes,
                    s.cgroup_headroom_bytes.unwrap_or(u64::MAX),
                ]
            })
        });
        let sample = supplied
            .as_ref()
            .map_or(&[][..], |values| values.as_slice());
        // SAFETY: the platform callback is static and both slices live through the synchronous call.
        let status = unsafe {
            td_memory_grow(
                self.authority.handle,
                self.operation,
                lease,
                bytes.get(),
                callback,
                sample.as_ptr(),
                sample.len(),
                &mut out,
            )
        };
        out.check(status)?;
        Ok(out)
    }

    pub fn reserve_process_shared(
        &self,
        _component: ResidentMemoryComponentIdV1,
        requested: NonZeroU64,
    ) -> Result<ProcessSharedMemoryReservationV1, ResidentMemoryAdmissionFailureV1> {
        let out = self.grow(0, requested)?;
        Ok(ProcessSharedMemoryReservationV1 {
            lease: ResidentMemoryReservationV1(out.lease),
            operation: self.clone(),
        })
    }
}

#[derive(Debug)]
pub struct ProcessSharedMemoryReservationV1 {
    lease: ResidentMemoryReservationV1,
    operation: ResidentMemoryOperationV1,
}

impl ProcessSharedMemoryReservationV1 {
    pub fn try_grow(
        &mut self,
        additional: NonZeroU64,
    ) -> Result<(), ResidentMemoryAdmissionFailureV1> {
        self.operation.grow(self.lease.0, additional).map(|_| ())
    }

    pub fn shrink_to(
        &mut self,
        measured_bytes: u64,
    ) -> Result<(), ResidentMemoryAdjustmentFailureV1> {
        let mut reserved_bytes = 0;
        // SAFETY: exclusive lease and one initialized output word.
        let (status, trap) = unsafe {
            (
                td_memory_shrink(self.lease.0, measured_bytes, &mut reserved_bytes, 1),
                blood_last_trap_code(),
            )
        };
        match (status, trap) {
            (1, 0) => Ok(()),
            (2, 0) => Err(ResidentMemoryAdjustmentFailureV1::Growth {
                reserved_bytes,
                measured_bytes,
            }),
            _ => Err(ResidentMemoryAdjustmentFailureV1::LedgerFailed { status, trap }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::panic::{AssertUnwindSafe, catch_unwind};

    #[test]
    fn unwind_releases_the_live_charge_after_refused_growth() {
        let limit = NonZeroU64::new(16).unwrap();
        let ledger = Arc::new(ProcessResidentMemoryV1::new(limit));
        let operation = ledger.begin_operation();
        let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
        let unwind = catch_unwind(AssertUnwindSafe(|| {
            let mut lease = operation.reserve_process_shared(component, limit).unwrap();
            let error = lease.try_grow(NonZeroU64::MIN).unwrap_err();
            assert_eq!(
                error.to_string(),
                "resident-memory admission denied: used=16 requested=1 limit=16"
            );
            assert_eq!(ledger.snapshot().used_bytes, 16);
            panic!("release during unwind");
        }));
        assert_eq!(
            unwind.unwrap_err().downcast_ref::<&str>(),
            Some(&"release during unwind")
        );
        assert_eq!(ledger.snapshot().used_bytes, 0);
    }
}
