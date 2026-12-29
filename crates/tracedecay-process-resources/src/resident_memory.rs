//! Process-wide admission for structurally measured resident allocations.

use std::collections::BTreeMap;
use std::fmt;
use std::num::NonZeroU64;
use std::path::{Component, Path};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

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

/// Hard service ceiling: `memory.max` when it is finite, otherwise `memory.high`.
///
/// A lone `memory.high` is the ceiling because the operator left no band above
/// the reclaim line. When both are finite, high is pressure, not a tighter max.
fn cgroup_service_ceiling_bytes(ceiling: CgroupMemoryCeilingV1) -> Option<u64> {
    ceiling.max_bytes.or(ceiling.high_bytes)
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

struct ResidentMemoryAuthorityV1 {
    limit_bytes: NonZeroU64,
    /// `memory.high` when it sits strictly below the hard admission ceiling.
    reclaim_watermark_bytes: Option<u64>,
}

/// Admission ceiling for one host and one cgroup reading.
///
/// Host reserve (one quarter of physical RAM) and the cgroup service ceiling
/// are alternative protections, not stacked discounts. The reserve applies
/// when the process can otherwise spend the machine. A finite cgroup already
/// reserved the rest of the machine, so the hard ceiling is
/// `min(host allowance, memory.max)`, or `memory.high` only when max is
/// unlimited. `memory.high` below that ceiling is the reclaim watermark, not
/// a second cut. An explicit override replaces the host reserve and is still
/// capped by the hard ceiling.
fn resident_memory_authority_v1(
    total_memory_bytes: u64,
    cgroup: Option<CgroupMemoryCeilingV1>,
    override_limit: Option<NonZeroU64>,
) -> ResidentMemoryAuthorityV1 {
    let cgroup = cgroup.unwrap_or(CgroupMemoryCeilingV1 {
        max_bytes: None,
        high_bytes: None,
    });
    let service_ceiling = cgroup_service_ceiling_bytes(cgroup);
    let preferred_limit = override_limit
        .map(NonZeroU64::get)
        .or_else(|| (total_memory_bytes != 0).then(|| total_memory_bytes - total_memory_bytes / 4));
    let limit_bytes = service_ceiling
        .map(|ceiling| tighten(preferred_limit, ceiling))
        .or(preferred_limit)
        .and_then(NonZeroU64::new)
        .unwrap_or(DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1);
    let reclaim_watermark_bytes = cgroup.high_bytes.filter(|high| *high < limit_bytes.get());
    ResidentMemoryAuthorityV1 {
        limit_bytes,
        reclaim_watermark_bytes,
    }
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
    read_resident_memory_authority_v1().limit_bytes
}

/// Physical RAM of this host, or `None` when the platform does not report it.
#[must_use]
fn physical_memory_bytes_v1() -> Option<u64> {
    let system = System::new_with_specifics(
        RefreshKind::nothing().with_memory(MemoryRefreshKind::nothing().with_ram()),
    );
    Some(system.total_memory()).filter(|bytes| *bytes != 0)
}

fn read_resident_memory_authority_v1() -> ResidentMemoryAuthorityV1 {
    let total_memory_bytes = physical_memory_bytes_v1().unwrap_or(0);
    let proc_self_cgroup = Path::new(PROC_SELF_CGROUP_V1);
    let cgroup_root = Path::new(CGROUP_V2_ROOT_V1);
    resident_memory_authority_v1(
        total_memory_bytes,
        cgroup_v2_memory_ceiling_v1(proc_self_cgroup, cgroup_root),
        process_resident_memory_limit_override_v1(),
    )
}

/// Fraction of the configured limit, in permille, at or above which *measured*
/// process RSS is treated as over budget.
///
/// Reservations model what `TraceDecay` knows it is about to allocate. They do
/// not see decoded generations or publish transients, so a process can sit far inside its reservation ceiling
/// while real RSS runs several times past the configured limit. This watermark
/// is where the admission decision stops trusting the model and starts
/// trusting the measurement.
pub const RESIDENT_MEMORY_PRESSURE_HIGH_WATERMARK_PERMILLE_V1: u64 = 900;

/// Fraction of the configured limit, in permille, at or below which measured
/// RSS clears the over-budget latch.
///
/// Strictly below the high watermark so a process hovering at the boundary
/// does not alternate admit/refuse on consecutive samples. Between the two
/// watermarks the previous verdict stands.
pub const RESIDENT_MEMORY_PRESSURE_LOW_WATERMARK_PERMILLE_V1: u64 = 750;

/// Largest request still admitted while measured RSS is over budget.
///
/// Over-budget is a refusal of *growth*, not a process-wide stop: small
/// bookkeeping reservations still complete so the process can keep serving,
/// retiring, and releasing. Anything larger than this floor is exactly the
/// class of admission that turned a 16GiB configured limit into a 42GiB
/// resident process, so it waits for pressure to fall.
pub const RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1: u64 = 8 * 1024 * 1024;

/// Resolve one watermark in bytes from a permille fraction of the limit.
#[must_use]
fn resident_memory_watermark_bytes_v1(limit_bytes: NonZeroU64, permille: u64) -> u64 {
    let scaled = u128::from(limit_bytes.get()) * u128::from(permille) / 1_000;
    u64::try_from(scaled).unwrap_or(u64::MAX)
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

impl ProcessResidentSampleV1 {
    /// Occupancy against a process budget, constrained by shared cgroup room.
    /// Peers consume shared capacity without spending this process's budget.
    /// Swapped anonymous pages remain live process allocations.
    #[must_use]
    pub fn admission_bytes(self, limit_bytes: u64) -> u64 {
        self.unreclaimable_bytes
            .saturating_add(self.swapped_bytes)
            .max(
                self.cgroup_headroom_bytes
                    .map_or(0, |room| limit_bytes.saturating_sub(room)),
            )
    }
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
/// would count. It fills `unreclaimable_bytes` so `admission_bytes` compares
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

/// Unreclaimable bytes, for growth measurement. Admission publishes
/// [`ProcessResidentSampleV1::admission_bytes`] instead.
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
    limit_bytes: NonZeroU64,
    high_watermark_bytes: u64,
    low_watermark_bytes: u64,
    /// The last kernel measurement. A failed sample leaves it standing.
    observation: Mutex<Option<ProcessResidentSampleV1>>,
    over_budget: AtomicBool,
    sampler: Arc<ProcessResidentSamplerV1>,
}

impl fmt::Debug for ResidentMemoryPressureV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ResidentMemoryPressureV1")
            .field("limit_bytes", &self.limit_bytes)
            .field("high_watermark_bytes", &self.high_watermark_bytes)
            .field("low_watermark_bytes", &self.low_watermark_bytes)
            .field("state", &self.state())
            .finish_non_exhaustive()
    }
}

impl ResidentMemoryPressureV1 {
    /// A cell that reads the process through `sampler` instead of the kernel.
    #[must_use]
    pub fn with_sampler(limit_bytes: NonZeroU64, sampler: Arc<ProcessResidentSamplerV1>) -> Self {
        Self::with_reclaim_line(limit_bytes, None, sampler)
    }

    /// `reclaim_watermark_bytes` is a cgroup `memory.high` that sits strictly
    /// below `limit_bytes`. It replaces the percentage high watermark so the
    /// operator's band down to `memory.max` is not discounted again. Absent,
    /// zero, or not strictly below the ceiling, the percentage watermarks stand.
    fn with_reclaim_line(
        limit_bytes: NonZeroU64,
        reclaim_watermark_bytes: Option<u64>,
        sampler: Arc<ProcessResidentSamplerV1>,
    ) -> Self {
        let percentage_high = resident_memory_watermark_bytes_v1(
            limit_bytes,
            RESIDENT_MEMORY_PRESSURE_HIGH_WATERMARK_PERMILLE_V1,
        );
        let percentage_low = resident_memory_watermark_bytes_v1(
            limit_bytes,
            RESIDENT_MEMORY_PRESSURE_LOW_WATERMARK_PERMILLE_V1,
        )
        .min(percentage_high);
        let (high_watermark_bytes, low_watermark_bytes) = match reclaim_watermark_bytes {
            Some(reclaim) if reclaim > 0 && reclaim < limit_bytes.get() => {
                let low = u64::try_from(
                    u128::from(reclaim)
                        * u128::from(RESIDENT_MEMORY_PRESSURE_LOW_WATERMARK_PERMILLE_V1)
                        / u128::from(RESIDENT_MEMORY_PRESSURE_HIGH_WATERMARK_PERMILLE_V1),
                )
                .unwrap_or(u64::MAX)
                .min(reclaim);
                (reclaim, low)
            }
            _ => (percentage_high, percentage_low),
        };
        Self {
            limit_bytes,
            high_watermark_bytes,
            low_watermark_bytes,
            observation: Mutex::new(None),
            over_budget: AtomicBool::new(false),
            sampler,
        }
    }

    /// Read the process and publish its admission bytes. `None` when the
    /// process cannot be read, which leaves the last observation standing.
    pub fn sample_and_publish(
        &self,
    ) -> Option<(ProcessResidentSampleV1, ResidentMemoryPressureStateV1)> {
        let sample = (self.sampler)()?;
        Some((sample, self.publish_sample(sample)))
    }

    #[must_use]
    pub const fn limit_bytes(&self) -> u64 {
        self.limit_bytes.get()
    }

    #[must_use]
    pub const fn high_watermark_bytes(&self) -> u64 {
        self.high_watermark_bytes
    }

    fn publish_sample(&self, sample: ProcessResidentSampleV1) -> ResidentMemoryPressureStateV1 {
        self.publish_observation(sample);
        self.state()
    }

    fn publish_observation(&self, sample: ProcessResidentSampleV1) {
        let observed_bytes = sample.admission_bytes(self.limit_bytes());
        *self
            .observation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(sample);
        if observed_bytes >= self.high_watermark_bytes {
            self.over_budget.store(true, Ordering::Release);
        } else if observed_bytes <= self.low_watermark_bytes {
            self.over_budget.store(false, Ordering::Release);
        }
    }

    #[must_use]
    pub fn state(&self) -> ResidentMemoryPressureStateV1 {
        let observation = *self
            .observation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(observed_bytes) =
            observation.map(|sample| sample.admission_bytes(self.limit_bytes()))
        else {
            return ResidentMemoryPressureStateV1::Unobserved;
        };
        if self.over_budget.load(Ordering::Acquire) {
            return ResidentMemoryPressureStateV1::OverBudget {
                observed_bytes,
                limit_bytes: self.limit_bytes.get(),
                high_watermark_bytes: self.high_watermark_bytes,
                low_watermark_bytes: self.low_watermark_bytes,
            };
        }
        ResidentMemoryPressureStateV1::Nominal {
            observed_bytes,
            limit_bytes: self.limit_bytes.get(),
            high_watermark_bytes: self.high_watermark_bytes,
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
        let authority = read_resident_memory_authority_v1();
        Arc::new(ResidentMemoryPressureV1::with_reclaim_line(
            authority.limit_bytes,
            authority.reclaim_watermark_bytes,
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
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error(
    "resident-memory reservation cannot grow after allocation: reserved={reserved_bytes} measured={measured_bytes}"
)]
pub struct ResidentMemoryAdjustmentFailureV1 {
    pub reserved_bytes: u64,
    pub measured_bytes: u64,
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

#[derive(Default)]
struct ResidentMemoryStateV1 {
    used_bytes: u64,
    charges: BTreeMap<ResidentMemoryKeyV1, u64>,
    process_shared_charges: BTreeMap<
        (
            ResidentMemoryComponentIdV1,
            ResidentMemoryOperationIdentityV1,
        ),
        u64,
    >,
}

#[derive(Clone)]
struct ResidentMemoryOperationIdentityV1(Arc<()>);

impl PartialEq for ResidentMemoryOperationIdentityV1 {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for ResidentMemoryOperationIdentityV1 {}

impl PartialOrd for ResidentMemoryOperationIdentityV1 {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for ResidentMemoryOperationIdentityV1 {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        Arc::as_ptr(&self.0).cmp(&Arc::as_ptr(&other.0))
    }
}

/// Related construction regions sharing one exact allocation identity.
/// The identity is process-local and never part of a persisted owner or wire DTO.
#[derive(Clone)]
pub struct ResidentMemoryOperationV1 {
    authority: Arc<ProcessResidentMemoryV1>,
    identity: ResidentMemoryOperationIdentityV1,
}

impl fmt::Debug for ResidentMemoryOperationV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ResidentMemoryOperationV1")
            .field("authority", &self.authority)
            .finish_non_exhaustive()
    }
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
        self.authority
            .reserve_for_operation(component, requested_bytes, &self.identity)
    }
}

/// The single process ceiling. Callers share one pointer-identical `Arc`.
pub struct ProcessResidentMemoryV1 {
    limit_bytes: NonZeroU64,
    state: Mutex<ResidentMemoryStateV1>,
    /// Measured RSS this admission consults before trusting its own model.
    pressure: Arc<ResidentMemoryPressureV1>,
}

impl fmt::Debug for ProcessResidentMemoryV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let snapshot = self.snapshot();
        formatter
            .debug_struct("ProcessResidentMemoryV1")
            .field("used_bytes", &snapshot.used_bytes)
            .field("limit_bytes", &snapshot.limit_bytes)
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
            identity: ResidentMemoryOperationIdentityV1(Arc::new(())),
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
    /// Production always uses [`Self::new`], whose cell samples the process. Tests use this to inject a fake RSS series
    /// without a `/proc` read and without leaking pressure between cases.
    pub fn with_pressure(limit_bytes: NonZeroU64, pressure: Arc<ResidentMemoryPressureV1>) -> Self {
        Self {
            limit_bytes,
            state: Mutex::new(ResidentMemoryStateV1::default()),
            pressure,
        }
    }

    #[must_use]
    pub const fn limit_bytes(&self) -> u64 {
        self.limit_bytes.get()
    }

    #[tracing::instrument(name = "runtime_core.resident.reserve", level = "trace", skip_all)]
    pub fn reserve(
        self: &Arc<Self>,
        key: ResidentMemoryKeyV1,
        requested_bytes: NonZeroU64,
    ) -> Result<ResidentMemoryReservationV1, ResidentMemoryAdmissionFailureV1> {
        if let Some(failure) = self.observed_over_budget_refusal(requested_bytes, requested_bytes) {
            return Err(failure);
        }
        if let Some(reservation) = self.try_reserve(&key, requested_bytes) {
            return Ok(reservation);
        }

        Err(self.admission_failure(requested_bytes))
    }

    /// Admission is decided on the whole live operation, so growing it a byte
    /// at a time cannot stay below the pressure floor.
    fn reserve_for_operation(
        self: &Arc<Self>,
        component: ResidentMemoryComponentIdV1,
        requested_bytes: NonZeroU64,
        operation: &ResidentMemoryOperationIdentityV1,
    ) -> Result<ProcessSharedMemoryReservationV1, ResidentMemoryAdmissionFailureV1> {
        let mut state = self.lock_state();
        // Bounded by `used_bytes`, so the sum cannot overflow.
        let live_bytes = state
            .process_shared_charges
            .iter()
            .filter(|((_, identity), _)| identity == operation)
            .map(|(_, bytes)| *bytes)
            .sum::<u64>();
        // An operation total past `u64` also overflows the ledger check below.
        if let Some(failure) = requested_bytes
            .checked_add(live_bytes)
            .and_then(|total| self.observed_over_budget_refusal(total, requested_bytes))
        {
            return Err(failure);
        }
        state.used_bytes = state
            .used_bytes
            .checked_add(requested_bytes.get())
            .filter(|next_used| *next_used <= self.limit_bytes.get())
            .ok_or_else(|| self.admission_failure_from_used(state.used_bytes, requested_bytes))?;
        *state
            .process_shared_charges
            .entry((component, operation.clone()))
            .or_default() += requested_bytes.get();
        Ok(ProcessSharedMemoryReservationV1 {
            authority: Arc::clone(self),
            component,
            operation: operation.clone(),
            reserved_bytes: requested_bytes.get(),
        })
    }

    pub fn snapshot(&self) -> ResidentMemorySnapshotV1 {
        let state = self.lock_state();
        let mut shared = BTreeMap::<ResidentMemoryComponentIdV1, u64>::new();
        for ((component, _), bytes) in &state.process_shared_charges {
            *shared.entry(*component).or_default() += *bytes;
        }
        ResidentMemorySnapshotV1 {
            used_bytes: state.used_bytes,
            limit_bytes: self.limit_bytes.get(),
            charges: state
                .charges
                .iter()
                .map(|(key, bytes)| ResidentMemoryChargeV1 {
                    key: key.clone(),
                    bytes: *bytes,
                })
                .collect(),
            process_shared_charges: shared
                .into_iter()
                .map(|(component, bytes)| ProcessSharedMemoryChargeV1 { component, bytes })
                .collect(),
        }
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, ResidentMemoryStateV1> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn try_reserve(
        self: &Arc<Self>,
        key: &ResidentMemoryKeyV1,
        requested_bytes: NonZeroU64,
    ) -> Option<ResidentMemoryReservationV1> {
        let mut state = self.lock_state();
        let next_used = state.used_bytes.checked_add(requested_bytes.get())?;
        if next_used > self.limit_bytes.get() {
            return None;
        }
        state.used_bytes = next_used;
        *state.charges.entry(key.clone()).or_default() += requested_bytes.get();
        Some(ResidentMemoryReservationV1 {
            authority: Arc::clone(self),
            key: key.clone(),
            reserved_bytes: requested_bytes.get(),
        })
    }

    /// Refuse growth that exceeds measured RSS headroom or its pressure latch.
    ///
    /// Only *new* admissions are refused. Nothing already reserved is revoked,
    /// shrunk, or released by this path: the reservation guards outlive
    /// pressure exactly as before. Nominal RSS must leave room under the hard
    /// limit for the additional allocation: live operation bytes are already
    /// represented by RSS. The full request controls floor eligibility and
    /// names the refused work; an existing pressure latch still clears when a
    /// later sample falls to the low watermark.
    fn observed_over_budget_refusal(
        &self,
        requested_bytes: NonZeroU64,
        additional_bytes: NonZeroU64,
    ) -> Option<ResidentMemoryAdmissionFailureV1> {
        let pressure = self.pressure.state();
        let observed_bytes = pressure.observed_bytes()?;
        let high_watermark_bytes = self.pressure.high_watermark_bytes();
        if requested_bytes.get() <= RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1
            || (!pressure.is_over_budget()
                && additional_bytes.get()
                    <= self.pressure.limit_bytes().saturating_sub(observed_bytes))
        {
            return None;
        }
        Some(ResidentMemoryAdmissionFailureV1::ObservedOverBudget {
            observed_bytes,
            limit_bytes: self.pressure.limit_bytes(),
            high_watermark_bytes,
            requested_bytes: requested_bytes.get(),
            floor_bytes: RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1,
        })
    }

    fn admission_failure(&self, requested_bytes: NonZeroU64) -> ResidentMemoryAdmissionFailureV1 {
        self.admission_failure_from_used(self.lock_state().used_bytes, requested_bytes)
    }

    fn admission_failure_from_used(
        &self,
        used_bytes: u64,
        requested_bytes: NonZeroU64,
    ) -> ResidentMemoryAdmissionFailureV1 {
        ResidentMemoryAdmissionFailureV1::ReservationCeiling {
            used_bytes,
            requested_bytes: requested_bytes.get(),
            limit_bytes: self.limit_bytes.get(),
        }
    }

    fn release(&self, key: &ResidentMemoryKeyV1, reserved_bytes: u64) {
        if reserved_bytes == 0 {
            return;
        }
        let mut state = self.lock_state();
        state.used_bytes -= reserved_bytes;
        if let Some(charge) = state.charges.get_mut(key) {
            *charge -= reserved_bytes;
            if *charge == 0 {
                state.charges.remove(key);
            }
        }
    }

    fn shrink_process_shared(
        &self,
        component: ResidentMemoryComponentIdV1,
        operation: &ResidentMemoryOperationIdentityV1,
        reserved_bytes: u64,
        measured_bytes: u64,
    ) -> Result<(), ResidentMemoryAdjustmentFailureV1> {
        if measured_bytes > reserved_bytes {
            return Err(ResidentMemoryAdjustmentFailureV1 {
                reserved_bytes,
                measured_bytes,
            });
        }
        let released_bytes = reserved_bytes - measured_bytes;
        if released_bytes == 0 {
            return Ok(());
        }
        let mut state = self.lock_state();
        state.used_bytes -= released_bytes;
        let key = (component, operation.clone());
        if let Some(charge) = state.process_shared_charges.get_mut(&key) {
            *charge -= released_bytes;
            if *charge == 0 {
                state.process_shared_charges.remove(&key);
            }
        }
        Ok(())
    }

    fn release_process_shared(
        &self,
        component: ResidentMemoryComponentIdV1,
        operation: &ResidentMemoryOperationIdentityV1,
        reserved_bytes: u64,
    ) {
        if reserved_bytes == 0 {
            return;
        }
        let mut state = self.lock_state();
        state.used_bytes -= reserved_bytes;
        let key = (component, operation.clone());
        if let Some(charge) = state.process_shared_charges.get_mut(&key) {
            *charge -= reserved_bytes;
            if *charge == 0 {
                state.process_shared_charges.remove(&key);
            }
        }
    }
}

pub struct ResidentMemoryReservationV1 {
    authority: Arc<ProcessResidentMemoryV1>,
    key: ResidentMemoryKeyV1,
    reserved_bytes: u64,
}

impl fmt::Debug for ResidentMemoryReservationV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ResidentMemoryReservationV1")
            .field("key", &self.key)
            .field("reserved_bytes", &self.reserved_bytes)
            .finish_non_exhaustive()
    }
}

impl Drop for ResidentMemoryReservationV1 {
    fn drop(&mut self) {
        self.authority.release(&self.key, self.reserved_bytes);
    }
}

pub struct ProcessSharedMemoryReservationV1 {
    authority: Arc<ProcessResidentMemoryV1>,
    component: ResidentMemoryComponentIdV1,
    operation: ResidentMemoryOperationIdentityV1,
    reserved_bytes: u64,
}

impl ProcessSharedMemoryReservationV1 {
    pub const fn reserved_bytes(&self) -> u64 {
        self.reserved_bytes
    }

    /// Admit growth on this exact component and operation, retaining one guard
    /// for the whole region. Coalescing ownership never releases ledger bytes;
    /// a refusal leaves the existing reservation intact.
    pub fn try_grow(
        &mut self,
        additional: NonZeroU64,
    ) -> Result<(), ResidentMemoryAdmissionFailureV1> {
        self.authority.pressure.sample_and_publish();
        let mut growth =
            self.authority
                .reserve_for_operation(self.component, additional, &self.operation)?;
        // Successful canonical admission bounds both guards by used_bytes,
        // so their total fits u64. Keep overflow typed if that invariant fails.
        let reserved_bytes = self
            .reserved_bytes
            .checked_add(growth.reserved_bytes)
            .ok_or_else(|| self.authority.admission_failure(additional))?;
        self.reserved_bytes = reserved_bytes;
        growth.reserved_bytes = 0;
        Ok(())
    }

    pub fn shrink_to(
        &mut self,
        measured_bytes: u64,
    ) -> Result<(), ResidentMemoryAdjustmentFailureV1> {
        self.authority.shrink_process_shared(
            self.component,
            &self.operation,
            self.reserved_bytes,
            measured_bytes,
        )?;
        self.reserved_bytes = measured_bytes;
        Ok(())
    }
}

impl fmt::Debug for ProcessSharedMemoryReservationV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProcessSharedMemoryReservationV1")
            .field("component", &self.component)
            .field("reserved_bytes", &self.reserved_bytes)
            .finish_non_exhaustive()
    }
}

impl Drop for ProcessSharedMemoryReservationV1 {
    fn drop(&mut self) {
        self.authority
            .release_process_shared(self.component, &self.operation, self.reserved_bytes);
    }
}

#[cfg(test)]
mod tests;
