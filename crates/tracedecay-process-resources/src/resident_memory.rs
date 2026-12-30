//! Process-wide admission for structurally measured resident allocations.
//!
//! Blood owns the limits, the pressure latch and the ledger arithmetic. Rust
//! samples the process, names the owners and serializes each transition.

use std::collections::BTreeMap;
use std::fmt;
use std::num::NonZeroU64;
use std::path::{Component, Path};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

#[cfg(target_os = "macos")]
use mach2::{
    kern_return::KERN_SUCCESS,
    mach_types::task_name_t,
    message::mach_msg_type_number_t,
    task::task_info,
    task_info::{TASK_VM_INFO, task_vm_info},
    traps::mach_task_self,
};
use sysinfo::{MemoryRefreshKind, RefreshKind, System};
use tracedecay_domain::{CodeGenerationId, ProjectId, WorktreeId};

#[cfg(target_os = "linux")]
mod linux;

unsafe extern "C" {
    fn td_resident_open(host: *const HostMemoryV1, pressure: *mut PressureCellV1);
    fn td_resident_publish(
        pressure: *mut PressureCellV1,
        unreclaimable: u64,
        swapped: u64,
        room: u64,
    );
    fn td_resident_admit(
        ledger: *mut LedgerTotalsV1,
        charges: *mut LedgerChargeV1,
        charges_len: usize,
        slot: usize,
        pressure: *const PressureCellV1,
        request: *mut LedgerRequestV1,
    ) -> u32;
    fn td_resident_settle(
        ledger: *mut LedgerTotalsV1,
        charges: *mut LedgerChargeV1,
        charges_len: usize,
        slot: usize,
        reserved: u64,
        measured: u64,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// Zero marks a figure that is unobserved or has no finite limit.
#[repr(C)]
struct HostMemoryV1 {
    physical_bytes: u64,
    hard_bytes: u64,
    reclaim_bytes: u64,
    configured_bytes: u64,
    fallback_bytes: u64,
}

/// A zero limit marks a cell that Blood could not open or update. Admission
/// against it fails instead of trusting the reservations alone.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct PressureCellV1 {
    limit_bytes: u64,
    high_watermark_bytes: u64,
    low_watermark_bytes: u64,
    observed_bytes: u64,
    status: u64,
}

#[repr(C)]
#[derive(Default)]
struct LedgerTotalsV1 {
    used_bytes: u64,
    limit_bytes: u64,
}

#[repr(C)]
struct LedgerChargeV1 {
    operation: u64,
    bytes: u64,
}

#[repr(C)]
struct LedgerRequestV1 {
    held_bytes: u64,
    requested_bytes: u64,
    floor_bytes: u64,
}

/// Conservative fallback when the host cannot report physical memory.
///
/// Production normally derives the authority from the machine. This fallback
/// is not a project-size ceiling: the authority governs concurrently live
/// resident allocations, while project data must remain paged or durable.
pub const DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1: NonZeroU64 =
    NonZeroU64::MIN.saturating_add(6 * 1024 * 1024 * 1024 - 1);

/// Environment override for the process resident-memory admission limit, in
/// bytes. Unset, unparseable, or zero values fall back to the RAM-derived
/// authority. The code-index worker pool derives its reservation from this
/// same limit, so raising it can both admit and widen indexing, up to the
/// hard cgroup ceiling (`memory.max`, or `memory.high` when max is unlimited).
pub const PROCESS_RESIDENT_MEMORY_LIMIT_ENV_V1: &str = "TRACEDECAY_RESIDENT_MEMORY_LIMIT_BYTES";

const PROC_SELF_CGROUP_V1: &str = "/proc/self/cgroup";
const CGROUP_V2_ROOT_V1: &str = "/sys/fs/cgroup";

/// Read the operator override for the resident-allocation authority.
///
/// Unset, unparseable, and zero values yield `None` so the caller keeps the
/// RAM-derived authority.
#[must_use]
fn process_resident_memory_limit_override_v1() -> Option<NonZeroU64> {
    std::env::var(PROCESS_RESIDENT_MEMORY_LIMIT_ENV_V1)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .and_then(NonZeroU64::new)
}

fn cgroup_v2_process_directory_v1(
    proc_self_cgroup: &Path,
    cgroup_root: &Path,
) -> Option<std::path::PathBuf> {
    let membership = std::fs::read_to_string(proc_self_cgroup).ok()?;
    cgroup_v2_directory_from_membership_v1(&membership, cgroup_root)
}

fn cgroup_v2_directory_from_membership_v1(
    membership: &str,
    cgroup_root: &Path,
) -> Option<std::path::PathBuf> {
    let relative = membership.lines().find_map(|line| {
        let mut fields = line.splitn(3, ':');
        let hierarchy = fields.next()?;
        let controllers = fields.next()?;
        let path = fields.next()?;
        if hierarchy != "0" || !controllers.is_empty() {
            return None;
        }
        Path::new(path)
            .strip_prefix("/")
            .ok()
            .map(Path::to_path_buf)
    })?;
    if relative
        .components()
        .any(|component| !matches!(component, Component::Normal(_) | Component::CurDir))
    {
        return None;
    }
    Some(cgroup_root.join(relative))
}

fn finite_cgroup_memory_value_v1(path: &Path) -> Option<u64> {
    cgroup_memory_value_v1(&std::fs::read_to_string(path).ok()?).flatten()
}

/// A valid unlimited control is distinct from a malformed or unavailable one.
fn cgroup_memory_value_v1(value: &str) -> Option<Option<u64>> {
    let value = value.trim();
    if value == "max" {
        return Some(None);
    }
    value.parse::<u64>().ok().map(|value| Some(value.max(1)))
}

/// The two cgroup-v2 memory controls on this process, walked to the mount root.
///
/// `memory.max` is the kernel kill line. `memory.high` is the reclaim line
/// underneath it. They stay separate so each is used for what it is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CgroupMemoryCeilingV1 {
    max_bytes: Option<u64>,
    high_bytes: Option<u64>,
}

fn tighten(bound: Option<u64>, limit: u64) -> u64 {
    bound.map_or(limit, |current| current.min(limit))
}

fn cgroup_v2_memory_ceiling_v1(
    proc_self_cgroup: &Path,
    cgroup_root: &Path,
) -> Option<CgroupMemoryCeilingV1> {
    let mut directory = cgroup_v2_process_directory_v1(proc_self_cgroup, cgroup_root)?;
    let mut max_bytes = None;
    let mut high_bytes = None;
    loop {
        if let Some(limit) = finite_cgroup_memory_value_v1(&directory.join("memory.max")) {
            max_bytes = Some(tighten(max_bytes, limit));
        }
        if let Some(limit) = finite_cgroup_memory_value_v1(&directory.join("memory.high")) {
            high_bytes = Some(tighten(high_bytes, limit));
        }
        if directory == cgroup_root {
            break;
        }
        let parent = directory.parent()?;
        if !parent.starts_with(cgroup_root) {
            return None;
        }
        directory = parent.to_path_buf();
    }
    Some(CgroupMemoryCeilingV1 {
        max_bytes,
        high_bytes,
    })
}

/// Admission ceiling and pressure lines for one host and one cgroup reading.
fn resident_memory_authority_v1(
    total_memory_bytes: u64,
    cgroup: Option<CgroupMemoryCeilingV1>,
    override_limit: Option<NonZeroU64>,
) -> PressureCellV1 {
    let host = HostMemoryV1 {
        physical_bytes: total_memory_bytes,
        hard_bytes: cgroup.and_then(|ceiling| ceiling.max_bytes).unwrap_or(0),
        reclaim_bytes: cgroup.and_then(|ceiling| ceiling.high_bytes).unwrap_or(0),
        configured_bytes: override_limit.map_or(0, NonZeroU64::get),
        fallback_bytes: DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1.get(),
    };
    let mut pressure = PressureCellV1::default();
    // SAFETY: Blood borrows both local records for this call only.
    let trap = unsafe {
        td_resident_open(&host, &mut pressure);
        blood_last_trap_code()
    };
    if trap != 0 {
        tracedecay_domain::telemetry::error(
            "resident_memory",
            format_args!("resident-memory limits could not be derived (trap {trap})"),
        );
        return PressureCellV1::default();
    }
    pressure
}

/// Size the shared resident-allocation authority for this process.
///
/// The automatic authority is the lower of the host reserve and this
/// process's hard cgroup ceiling (`memory.max`, or `memory.high` when max is
/// unlimited). A finite `memory.high` below that ceiling is the pressure
/// watermark, not a further discount of the ceiling.
/// [`PROCESS_RESIDENT_MEMORY_LIMIT_ENV_V1`] can lower or raise the automatic
/// authority, but the hard cgroup ceiling remains an upper bound. The
/// resulting authority throttles simultaneous scratch ownership; it never
/// limits repository bytes on disk.
#[must_use]
pub fn detected_process_resident_memory_limit_v1() -> NonZeroU64 {
    NonZeroU64::new(read_resident_memory_authority_v1().limit_bytes)
        .unwrap_or(DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1)
}

/// Physical RAM of this host, or `None` when the platform does not report it.
#[must_use]
fn physical_memory_bytes_v1() -> Option<u64> {
    let system = System::new_with_specifics(
        RefreshKind::nothing().with_memory(MemoryRefreshKind::nothing().with_ram()),
    );
    Some(system.total_memory()).filter(|bytes| *bytes != 0)
}

fn read_resident_memory_authority_v1() -> PressureCellV1 {
    let total_memory_bytes = physical_memory_bytes_v1().unwrap_or(0);
    let proc_self_cgroup = Path::new(PROC_SELF_CGROUP_V1);
    let cgroup_root = Path::new(CGROUP_V2_ROOT_V1);
    resident_memory_authority_v1(
        total_memory_bytes,
        cgroup_v2_memory_ceiling_v1(proc_self_cgroup, cgroup_root),
        process_resident_memory_limit_override_v1(),
    )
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

#[cfg(target_os = "linux")]
fn status_kib_field_bytes(status: &str, field: &str) -> Option<u64> {
    status
        .lines()
        .find_map(|line| line.strip_prefix(field)?.strip_prefix(':'))?
        .split_whitespace()
        .next()?
        .parse::<u64>()
        .ok()?
        .checked_mul(1_024)
}

#[cfg(target_os = "linux")]
fn process_resident_sample_from_status_v1(status: &str) -> Option<ProcessResidentSampleV1> {
    let anon = status_kib_field_bytes(status, "RssAnon")?;
    let shmem = status_kib_field_bytes(status, "RssShmem")?;
    Some(ProcessResidentSampleV1 {
        resident_bytes: status_kib_field_bytes(status, "VmRSS")?,
        unreclaimable_bytes: anon.checked_add(shmem)?,
        swapped_bytes: status_kib_field_bytes(status, "VmSwap")?,
        cgroup_headroom_bytes: None,
    })
}

#[cfg(target_os = "linux")]
fn memory_stat_field_bytes(stat: &str, field: &str) -> Option<u64> {
    stat.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        if parts.next()? != field {
            return None;
        }
        parts.next()?.parse::<u64>().ok()
    })
}

/// The smallest remaining committed capacity across all finite ancestors.
/// A larger ancestor can have less room than a smaller child because it also
/// contains peers. Inactive file pages are reclaimable; swapped heap is not.
#[cfg(target_os = "linux")]
fn cgroup_headroom_bytes_v1(
    proc_self_cgroup: &Path,
    cgroup_root: &Path,
    inputs: &mut linux::KernelInputReadPassV1,
) -> Option<u64> {
    let mut directory = inputs.read(proc_self_cgroup, |membership| {
        cgroup_v2_directory_from_membership_v1(membership, cgroup_root)
    })?;
    let mut headroom = None;
    loop {
        if let Some(limit) = inputs
            .read(&directory.join("memory.max"), cgroup_memory_value_v1)
            .flatten()
        {
            let current = inputs.read(&directory.join("memory.current"), |value| {
                value.trim().parse::<u64>().ok()
            })?;
            let inactive_file = inputs
                .read(&directory.join("memory.stat"), |stat| {
                    memory_stat_field_bytes(stat, "inactive_file")
                })
                .unwrap_or(0);
            let swapped = inputs
                .read(&directory.join("memory.swap.current"), |value| {
                    value.trim().parse::<u64>().ok()
                })
                .unwrap_or(0);
            let committed = current
                .saturating_sub(inactive_file)
                .saturating_add(swapped);
            headroom = Some(tighten(headroom, limit.saturating_sub(committed)));
        }
        if directory == cgroup_root {
            break;
        }
        let parent = directory.parent()?;
        if !parent.starts_with(cgroup_root) {
            return None;
        }
        directory = parent.to_path_buf();
    }
    headroom
}

/// Sample this process's resident set directly from the kernel.
///
/// The one `/proc/self/status` parser in the workspace. Every admission
/// re-measure reads it through
/// [`ResidentMemoryPressureV1::sample_and_publish`]. Returns `None`
/// where the kernel surface is unavailable (hosts without a process-memory
/// counter), which callers must treat as unobserved, never as zero.
///
/// Windows reads the same contract through `GetProcessMemoryInfo`:
/// `WorkingSetSize` is every resident page (`resident_bytes`), and
/// `PrivateUsage` is the private commit charge: resident and paged-out
/// private pages together. That is the kernel figure a memory kill line
/// would count. It fills `unreclaimable_bytes` so admission compares
/// the same quantity `/proc` reports as `RssAnon + RssShmem + VmSwap`.
///
/// macOS reads `TASK_VM_INFO`: `resident_size` is every resident page, and
/// `phys_footprint` is the jetsam charge (Activity Monitor's physical
/// footprint). Without this sample the pressure cell stays unobserved.
#[must_use]
fn sampled_process_resident_v1() -> Option<ProcessResidentSampleV1> {
    #[cfg(target_os = "linux")]
    {
        linux::sampled_process_resident_v1()
    }
    #[cfg(target_os = "windows")]
    {
        process_resident_sample_from_counters_v1()
    }
    #[cfg(target_os = "macos")]
    {
        process_resident_sample_from_task_v1()
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        None
    }
}

/// Maps a macOS `TASK_VM_INFO` reading onto [`ProcessResidentSampleV1`].
///
/// `phys_footprint` is the admission charge: jetsam and memory-pressure
/// kills use it, not `resident_size`. A zero footprint falls back to
/// `internal` (anonymous), then `resident_size`. All-zero is unobserved.
#[cfg(any(test, target_os = "macos"))]
pub(crate) fn process_resident_sample_from_macos_vm_info_v1(
    resident_size: u64,
    phys_footprint: u64,
    internal: u64,
) -> Option<ProcessResidentSampleV1> {
    let unreclaimable_bytes = if phys_footprint > 0 {
        phys_footprint
    } else if internal > 0 {
        internal
    } else {
        resident_size
    };
    if unreclaimable_bytes == 0 && resident_size == 0 {
        return None;
    }
    Some(ProcessResidentSampleV1 {
        resident_bytes: resident_size.max(unreclaimable_bytes),
        unreclaimable_bytes,
        swapped_bytes: 0,
        cgroup_headroom_bytes: None,
    })
}

#[cfg(target_os = "macos")]
fn process_resident_sample_from_task_v1() -> Option<ProcessResidentSampleV1> {
    let mut info = task_vm_info::default();
    let mut count: mach_msg_type_number_t = (std::mem::size_of::<task_vm_info>()
        / std::mem::size_of::<i32>())
    .try_into()
    .ok()?;
    let required_count = (std::mem::offset_of!(task_vm_info, phys_footprint)
        + std::mem::size_of::<u64>())
        / std::mem::size_of::<i32>();
    // SAFETY: the initialized buffer has room for `count` integer fields,
    // and the queried task port belongs to this process.
    let status = unsafe {
        task_info(
            mach_task_self() as task_name_t,
            TASK_VM_INFO,
            (&raw mut info).cast(),
            &raw mut count,
        )
    };
    if status != KERN_SUCCESS || (count as usize) < required_count {
        return None;
    }
    process_resident_sample_from_macos_vm_info_v1(
        info.resident_size,
        info.phys_footprint,
        info.internal,
    )
}

/// The Windows kernel's per-process memory counters, mapped onto the
/// `/proc/self/status` shape. `PagefileUsage` is left out: it reports the
/// pagefile-backed commit the working set is charged, which `PrivateUsage`
/// already covers.
#[cfg(target_os = "windows")]
fn process_resident_sample_from_counters_v1() -> Option<ProcessResidentSampleV1> {
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    let mut counters = PROCESS_MEMORY_COUNTERS_EX {
        cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
        ..unsafe { std::mem::zeroed() }
    };
    // SAFETY: `counters` is a live `PROCESS_MEMORY_COUNTERS_EX` of the size
    // declared in `cb`, and `GetCurrentProcess` is a pseudohandle that never
    // needs closing.
    let ok = unsafe {
        GetProcessMemoryInfo(
            GetCurrentProcess(),
            std::ptr::from_mut(&mut counters).cast(),
            counters.cb,
        )
    };
    if ok == 0 {
        return None;
    }
    Some(ProcessResidentSampleV1 {
        resident_bytes: counters.WorkingSetSize as u64,
        unreclaimable_bytes: counters.PrivateUsage as u64,
        swapped_bytes: 0,
        cgroup_headroom_bytes: None,
    })
}

/// Unreclaimable bytes, for growth measurement. Admission also counts swap
/// and shared cgroup pressure.
#[must_use]
fn sampled_process_resident_bytes_v1() -> Option<u64> {
    sampled_process_resident_v1().map(|sample| sample.unreclaimable_bytes)
}

/// Where a pressure cell reads the process's resident set.
pub type ProcessResidentSamplerV1 = dyn Fn() -> Option<ProcessResidentSampleV1> + Send + Sync;

/// Admission pressure from the last process sample and shared cgroup headroom.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResidentMemoryPressureStateV1 {
    /// No sample has been published yet, so admission has nothing measured to
    /// consult and falls back to the reservation ceiling alone. An abstention,
    /// never a claim that the process is small.
    Unobserved,
    /// Measured admission pressure is below the watermarks, or between them
    /// with the latch clear.
    Nominal {
        observed_bytes: u64,
        limit_bytes: u64,
        high_watermark_bytes: u64,
    },
    /// Measured admission pressure reached the high watermark and has not yet
    /// fallen back to the low watermark.
    OverBudget {
        observed_bytes: u64,
        limit_bytes: u64,
        high_watermark_bytes: u64,
        low_watermark_bytes: u64,
    },
}

impl ResidentMemoryPressureStateV1 {
    #[must_use]
    pub const fn is_over_budget(self) -> bool {
        matches!(self, Self::OverBudget { .. })
    }

    /// Last sampled admission pressure, or `None` before the first sample.
    #[must_use]
    pub const fn observed_bytes(self) -> Option<u64> {
        match self {
            Self::Unobserved => None,
            Self::Nominal { observed_bytes, .. } | Self::OverBudget { observed_bytes, .. } => {
                Some(observed_bytes)
            }
        }
    }
}

/// The measured side of the memory accounting loop.
///
/// One dedicated reader samples the process (`/proc/self/status` on Linux)
/// and its shared cgroup room. Admission re-measures through the same sampler;
/// there is no second parser or publisher.
pub struct ResidentMemoryPressureV1 {
    /// Watermarks, the last measurement and its latch, updated together. A
    /// failed sample leaves them standing.
    cell: Mutex<PressureCellV1>,
    sampler: Arc<ProcessResidentSamplerV1>,
}

impl fmt::Debug for ResidentMemoryPressureV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ResidentMemoryPressureV1")
            .field("cell", &*self.lock_cell())
            .finish_non_exhaustive()
    }
}

impl ResidentMemoryPressureV1 {
    /// A cell that reads the process through `sampler` instead of the kernel.
    #[must_use]
    pub fn with_sampler(limit_bytes: NonZeroU64, sampler: Arc<ProcessResidentSamplerV1>) -> Self {
        Self::with_authority(
            resident_memory_authority_v1(0, None, Some(limit_bytes)),
            sampler,
        )
    }

    fn with_authority(cell: PressureCellV1, sampler: Arc<ProcessResidentSamplerV1>) -> Self {
        Self {
            cell: Mutex::new(cell),
            sampler,
        }
    }

    fn lock_cell(&self) -> MutexGuard<'_, PressureCellV1> {
        self.cell.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Read the process and publish its admission bytes. `None` when the
    /// process cannot be read, which leaves the last observation standing.
    pub fn sample_and_publish(
        &self,
    ) -> Option<(ProcessResidentSampleV1, ResidentMemoryPressureStateV1)> {
        let sample = (self.sampler)()?;
        Some((sample, self.publish_sample(sample)))
    }

    fn publish_sample(&self, sample: ProcessResidentSampleV1) -> ResidentMemoryPressureStateV1 {
        let mut cell = self.lock_cell();
        // SAFETY: the lock grants exclusive access to the cell for this call.
        let trap = unsafe {
            td_resident_publish(
                &mut *cell,
                sample.unreclaimable_bytes,
                sample.swapped_bytes,
                sample.cgroup_headroom_bytes.unwrap_or(u64::MAX),
            );
            blood_last_trap_code()
        };
        if trap != 0 {
            tracedecay_domain::telemetry::error(
                "resident_memory",
                format_args!("resident-memory pressure could not be published (trap {trap})"),
            );
            *cell = PressureCellV1::default();
        }
        cell.state()
    }

    #[must_use]
    pub fn state(&self) -> ResidentMemoryPressureStateV1 {
        self.lock_cell().state()
    }
}

impl PressureCellV1 {
    fn state(self) -> ResidentMemoryPressureStateV1 {
        match self.status {
            1 => ResidentMemoryPressureStateV1::Nominal {
                observed_bytes: self.observed_bytes,
                limit_bytes: self.limit_bytes,
                high_watermark_bytes: self.high_watermark_bytes,
            },
            2 => ResidentMemoryPressureStateV1::OverBudget {
                observed_bytes: self.observed_bytes,
                limit_bytes: self.limit_bytes,
                high_watermark_bytes: self.high_watermark_bytes,
                low_watermark_bytes: self.low_watermark_bytes,
            },
            _ => ResidentMemoryPressureStateV1::Unobserved,
        }
    }
}

static PROCESS_RESIDENT_MEMORY_PRESSURE_V1: OnceLock<Arc<ResidentMemoryPressureV1>> =
    OnceLock::new();

/// The one measured-RSS cell for this process.
///
/// RSS is a process fact, not a per-authority one: every authority in the
/// process shares the same kernel accounting, so the cell is a process
/// singleton rather than an `Arc` threaded through the store runtime. Tests
/// build isolated cells and pass them to
/// [`ProcessResidentMemoryV1::with_pressure`] instead of touching this.
#[must_use]
fn process_resident_memory_pressure_v1() -> &'static Arc<ResidentMemoryPressureV1> {
    PROCESS_RESIDENT_MEMORY_PRESSURE_V1.get_or_init(|| {
        Arc::new(ResidentMemoryPressureV1::with_authority(
            read_resident_memory_authority_v1(),
            Arc::new(sampled_process_resident_v1),
        ))
    })
}

/// Bytes of RSS returned by one allocator trim.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProcessAllocatorTrimV1 {
    /// Whether the allocator reported releasing anything.
    pub trimmed: bool,
    /// Measured RSS before the trim, when the kernel surface reports it.
    pub before_bytes: Option<u64>,
    /// Measured RSS after the trim, when the kernel surface reports it.
    pub after_bytes: Option<u64>,
}

/// Return freed-but-retained allocator pages to the kernel.
///
/// Allocators keep freed pages for reuse: glibc inside its per-thread arenas
/// (indexing a 68 MB source tree on four cores measured 8.5 GB of arena
/// system memory with 3.5 GB live, and one `malloc_trim(0)` returned 3.9 GB).
/// Measured RSS is what admission trusts, so those pages refuse real work
/// until the allocator is asked for them. Other allocators are left alone.
#[must_use]
pub fn release_process_allocator_memory_v1() -> ProcessAllocatorTrimV1 {
    let before_bytes = sampled_process_resident_bytes_v1();
    let trimmed = glibc_trim();
    let after_bytes = sampled_process_resident_bytes_v1();

    ProcessAllocatorTrimV1 {
        trimmed,
        before_bytes,
        after_bytes,
    }
}

fn glibc_trim() -> bool {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        // SAFETY: `malloc_trim` is a process-wide, thread-safe glibc
        // maintenance call that takes no pointers and invalidates no live
        // allocation; it only advises the kernel about pages the allocator
        // no longer uses.
        unsafe { libc::malloc_trim(0) == 1 }
    }
    #[cfg(not(all(target_os = "linux", target_env = "gnu")))]
    {
        false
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResidentMemoryChargeV1 {
    pub key: ResidentMemoryKeyV1,
    pub bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResidentMemorySnapshotV1 {
    pub used_bytes: u64,
    pub limit_bytes: u64,
    pub charges: Vec<ResidentMemoryChargeV1>,
    pub process_shared_charges: Vec<ProcessSharedMemoryChargeV1>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProcessSharedMemoryChargeV1 {
    pub component: ResidentMemoryComponentIdV1,
    pub bytes: u64,
}

impl ResidentMemorySnapshotV1 {
    pub fn charge_for(&self, key: &ResidentMemoryKeyV1) -> u64 {
        self.charges
            .iter()
            .find(|charge| charge.key == *key)
            .map_or(0, |charge| charge.bytes)
    }

    pub fn process_shared_charge_for(&self, component: ResidentMemoryComponentIdV1) -> u64 {
        self.process_shared_charges
            .iter()
            .find(|charge| charge.component == component)
            .map_or(0, |charge| charge.bytes)
    }
}

/// Who holds a charge. Regions of one operation share its number, which is
/// process-local and never part of a persisted owner or wire DTO.
#[derive(Clone, Debug, PartialEq, Eq)]
enum ResidentMemoryOwnerV1 {
    Keyed(ResidentMemoryKeyV1),
    ProcessShared {
        component: ResidentMemoryComponentIdV1,
        operation: u64,
    },
}

/// Owner and charge rows share positions. Only an owner with live bytes keeps
/// its row.
#[derive(Default)]
struct ResidentMemoryLedgerV1 {
    totals: LedgerTotalsV1,
    owners: Vec<ResidentMemoryOwnerV1>,
    charges: Vec<LedgerChargeV1>,
}

impl ResidentMemoryLedgerV1 {
    fn slot(&self, owner: &ResidentMemoryOwnerV1) -> usize {
        self.owners
            .iter()
            .position(|held| held == owner)
            .unwrap_or(self.owners.len())
    }

    fn retire_empty(&mut self, slot: usize) {
        if self.charges.get(slot).is_some_and(|row| row.bytes == 0) {
            self.owners.swap_remove(slot);
            self.charges.swap_remove(slot);
        }
    }
}

/// Related construction regions admitted against one combined total.
#[derive(Clone, Debug)]
pub struct ResidentMemoryOperationV1 {
    authority: Arc<ProcessResidentMemoryV1>,
    operation: u64,
}

impl ResidentMemoryOperationV1 {
    /// Reserve another region against the live operation plus this request,
    /// under the same lock that admits or refuses it.
    pub fn reserve_process_shared(
        &self,
        component: ResidentMemoryComponentIdV1,
        requested_bytes: NonZeroU64,
    ) -> Result<ProcessSharedMemoryReservationV1, ResidentMemoryAdmissionFailureV1> {
        self.authority.pressure.sample_and_publish();
        let owner = ResidentMemoryOwnerV1::ProcessShared {
            component,
            operation: self.operation,
        };
        ResidentMemoryLeaseV1::admit(&self.authority, owner, requested_bytes)
            .map(ProcessSharedMemoryReservationV1)
    }
}

/// The single process ceiling. Callers share one pointer-identical `Arc`.
pub struct ProcessResidentMemoryV1 {
    limit_bytes: NonZeroU64,
    ledger: Mutex<ResidentMemoryLedgerV1>,
    /// The last operation number issued. Zero marks a keyed charge.
    operations: AtomicU64,
    /// Measured RSS this admission consults before trusting its own model.
    pressure: Arc<ResidentMemoryPressureV1>,
}

impl fmt::Debug for ProcessResidentMemoryV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProcessResidentMemoryV1")
            .field("used_bytes", &self.lock_ledger().totals.used_bytes)
            .field("limit_bytes", &self.limit_bytes)
            .finish_non_exhaustive()
    }
}

impl ProcessResidentMemoryV1 {
    /// Attribute related construction regions to one allocation, independently
    /// of any project or generation label. Clones retain this exact identity.
    #[must_use]
    pub fn begin_operation(self: &Arc<Self>) -> ResidentMemoryOperationV1 {
        ResidentMemoryOperationV1 {
            authority: Arc::clone(self),
            operation: self.operations.fetch_add(1, Ordering::Relaxed) + 1,
        }
    }

    /// Production constructor: binds the one process-wide measured-RSS cell.
    pub fn new(limit_bytes: NonZeroU64) -> Self {
        Self::with_pressure(
            limit_bytes,
            Arc::clone(process_resident_memory_pressure_v1()),
        )
    }

    /// Bind an explicit measured-RSS cell instead of the process singleton.
    ///
    /// Production always uses [`Self::new`], whose cell samples the process.
    /// Tests use this to inject a fake RSS series without a `/proc` read and
    /// without leaking pressure between cases.
    pub fn with_pressure(limit_bytes: NonZeroU64, pressure: Arc<ResidentMemoryPressureV1>) -> Self {
        Self {
            limit_bytes,
            ledger: Mutex::new(ResidentMemoryLedgerV1 {
                totals: LedgerTotalsV1 {
                    used_bytes: 0,
                    limit_bytes: limit_bytes.get(),
                },
                ..ResidentMemoryLedgerV1::default()
            }),
            operations: AtomicU64::new(0),
            pressure,
        }
    }

    #[must_use]
    pub const fn limit_bytes(&self) -> u64 {
        self.limit_bytes.get()
    }

    pub fn reserve(
        self: &Arc<Self>,
        key: ResidentMemoryKeyV1,
        requested_bytes: NonZeroU64,
    ) -> Result<ResidentMemoryReservationV1, ResidentMemoryAdmissionFailureV1> {
        let _span = tracedecay_domain::telemetry::span("runtime_core.resident.reserve");
        ResidentMemoryLeaseV1::admit(self, ResidentMemoryOwnerV1::Keyed(key), requested_bytes)
            .map(|lease| ResidentMemoryReservationV1 { _lease: lease })
    }

    pub fn snapshot(&self) -> ResidentMemorySnapshotV1 {
        let ledger = self.lock_ledger();
        let mut charges = Vec::new();
        let mut shared = BTreeMap::<ResidentMemoryComponentIdV1, u64>::new();
        for (owner, row) in ledger.owners.iter().zip(&ledger.charges) {
            match owner {
                ResidentMemoryOwnerV1::Keyed(key) => charges.push(ResidentMemoryChargeV1 {
                    key: key.clone(),
                    bytes: row.bytes,
                }),
                ResidentMemoryOwnerV1::ProcessShared { component, .. } => {
                    *shared.entry(*component).or_default() += row.bytes;
                }
            }
        }
        charges.sort_by(|left, right| left.key.cmp(&right.key));
        ResidentMemorySnapshotV1 {
            used_bytes: ledger.totals.used_bytes,
            limit_bytes: self.limit_bytes.get(),
            charges,
            process_shared_charges: shared
                .into_iter()
                .map(|(component, bytes)| ProcessSharedMemoryChargeV1 { component, bytes })
                .collect(),
        }
    }

    fn lock_ledger(&self) -> MutexGuard<'_, ResidentMemoryLedgerV1> {
        self.ledger.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// One owner's reservation, released on drop. Pressure refuses new growth and
/// never revokes, shrinks or releases a live lease.
#[derive(Debug)]
struct ResidentMemoryLeaseV1 {
    authority: Arc<ProcessResidentMemoryV1>,
    owner: ResidentMemoryOwnerV1,
    reserved_bytes: u64,
}

impl ResidentMemoryLeaseV1 {
    fn admit(
        authority: &Arc<ProcessResidentMemoryV1>,
        owner: ResidentMemoryOwnerV1,
        requested: NonZeroU64,
    ) -> Result<Self, ResidentMemoryAdmissionFailureV1> {
        let mut lease = Self {
            authority: Arc::clone(authority),
            owner,
            reserved_bytes: 0,
        };
        lease.grow(requested)?;
        Ok(lease)
    }

    fn grow(&mut self, additional: NonZeroU64) -> Result<(), ResidentMemoryAdmissionFailureV1> {
        let mut guard = self.authority.lock_ledger();
        let ledger = &mut *guard;
        let pressure = *self.authority.pressure.lock_cell();
        let slot = ledger.slot(&self.owner);
        if slot == ledger.owners.len() {
            ledger.owners.push(self.owner.clone());
            ledger.charges.push(LedgerChargeV1 {
                operation: match self.owner {
                    ResidentMemoryOwnerV1::Keyed(_) => 0,
                    ResidentMemoryOwnerV1::ProcessShared { operation, .. } => operation,
                },
                bytes: 0,
            });
        }
        let mut request = LedgerRequestV1 {
            held_bytes: self.reserved_bytes,
            requested_bytes: additional.get(),
            floor_bytes: 0,
        };
        // SAFETY: the ledger lock grants exclusive access to the totals and
        // rows. The other records are disjoint locals.
        let (status, trap) = unsafe {
            let status = td_resident_admit(
                &mut ledger.totals,
                ledger.charges.as_mut_ptr(),
                ledger.charges.len(),
                slot,
                &pressure,
                &mut request,
            );
            (status, blood_last_trap_code())
        };
        ledger.retire_empty(slot);
        match (status, trap) {
            (1, 0) => {
                self.reserved_bytes = request.held_bytes;
                Ok(())
            }
            (2, 0) => Err(ResidentMemoryAdmissionFailureV1::ReservationCeiling {
                used_bytes: ledger.totals.used_bytes,
                requested_bytes: request.requested_bytes,
                limit_bytes: ledger.totals.limit_bytes,
            }),
            (3, 0) => Err(ResidentMemoryAdmissionFailureV1::ObservedOverBudget {
                observed_bytes: pressure.observed_bytes,
                limit_bytes: pressure.limit_bytes,
                high_watermark_bytes: pressure.high_watermark_bytes,
                requested_bytes: request.requested_bytes,
                floor_bytes: request.floor_bytes,
            }),
            _ => Err(ResidentMemoryAdmissionFailureV1::LedgerFailed { status, trap }),
        }
    }

    fn settle(&mut self, measured_bytes: u64) -> Result<(), ResidentMemoryAdjustmentFailureV1> {
        let mut guard = self.authority.lock_ledger();
        let ledger = &mut *guard;
        let slot = ledger.slot(&self.owner);
        // SAFETY: the ledger lock grants exclusive access to the totals and
        // rows for this call.
        let (status, trap) = unsafe {
            let status = td_resident_settle(
                &mut ledger.totals,
                ledger.charges.as_mut_ptr(),
                ledger.charges.len(),
                slot,
                self.reserved_bytes,
                measured_bytes,
            );
            (status, blood_last_trap_code())
        };
        match (status, trap) {
            (1, 0) => {
                ledger.retire_empty(slot);
                self.reserved_bytes = measured_bytes;
                Ok(())
            }
            (2, 0) => Err(ResidentMemoryAdjustmentFailureV1::Growth {
                reserved_bytes: self.reserved_bytes,
                measured_bytes,
            }),
            _ => Err(ResidentMemoryAdjustmentFailureV1::LedgerFailed { status, trap }),
        }
    }
}

impl Drop for ResidentMemoryLeaseV1 {
    fn drop(&mut self) {
        if self.reserved_bytes == 0 {
            return;
        }
        if let Err(error) = self.settle(0) {
            tracedecay_domain::telemetry::error(
                "resident_memory",
                format_args!("resident-memory release left its charge standing ({error})"),
            );
        }
    }
}

#[derive(Debug)]
pub struct ResidentMemoryReservationV1 {
    _lease: ResidentMemoryLeaseV1,
}

#[derive(Debug)]
pub struct ProcessSharedMemoryReservationV1(ResidentMemoryLeaseV1);

impl ProcessSharedMemoryReservationV1 {
    pub const fn reserved_bytes(&self) -> u64 {
        self.0.reserved_bytes
    }

    /// Admit growth on this exact component and operation, retaining one guard
    /// for the whole region. A refusal leaves the existing reservation intact.
    pub fn try_grow(
        &mut self,
        additional: NonZeroU64,
    ) -> Result<(), ResidentMemoryAdmissionFailureV1> {
        self.0.authority.pressure.sample_and_publish();
        self.0.grow(additional)
    }

    pub fn shrink_to(
        &mut self,
        measured_bytes: u64,
    ) -> Result<(), ResidentMemoryAdjustmentFailureV1> {
        self.0.settle(measured_bytes)
    }
}

#[cfg(test)]
mod tests;
