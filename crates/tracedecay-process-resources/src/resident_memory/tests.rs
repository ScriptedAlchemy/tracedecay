use std::fs;
use std::num::NonZeroU64;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tracedecay_domain::{CodeGenerationId, ProjectId, WorktreeId};

use super::{
    CgroupMemoryCeilingV1, DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1, ProcessResidentMemoryV1,
    ProcessResidentSampleV1, ResidentMemoryAdjustmentFailureV1, ResidentMemoryAdmissionFailureV1,
    ResidentMemoryComponentIdV1, ResidentMemoryKeyV1, ResidentMemoryPressureV1,
    cgroup_v2_memory_ceiling_v1, resident_memory_authority_v1,
};

/// Requests up to this size are admitted while the process is over budget.
const ADMISSION_FLOOR_BYTES: u64 = 8 * 1024 * 1024;

fn bytes(value: u64) -> NonZeroU64 {
    NonZeroU64::new(value).expect("test byte count is non-zero")
}

impl ResidentMemoryPressureV1 {
    fn publish_observed_resident_bytes(
        &self,
        observed_bytes: u64,
    ) -> super::ResidentMemoryPressureStateV1 {
        self.publish_sample(ProcessResidentSampleV1 {
            resident_bytes: observed_bytes,
            unreclaimable_bytes: observed_bytes,
            swapped_bytes: 0,
            cgroup_headroom_bytes: None,
        })
    }

    fn high_watermark_bytes(&self) -> u64 {
        self.lock_cell().high_watermark_bytes
    }

    fn low_watermark_bytes(&self) -> u64 {
        self.lock_cell().low_watermark_bytes
    }
}

/// The admission charge of one sample against an otherwise idle budget.
fn admission_bytes(sample: ProcessResidentSampleV1, limit: u64) -> Option<u64> {
    ResidentMemoryPressureV1::with_sampler(bytes(limit), Arc::new(|| None))
        .publish_sample(sample)
        .observed_bytes()
}

impl ResidentMemoryAdmissionFailureV1 {
    fn requested_bytes(&self) -> u64 {
        match self {
            Self::ReservationCeiling {
                requested_bytes, ..
            }
            | Self::ObservedOverBudget {
                requested_bytes, ..
            } => *requested_bytes,
            Self::LedgerFailed { .. } => panic!("{self}"),
        }
    }

    fn is_observed_over_budget(&self) -> bool {
        matches!(self, Self::ObservedOverBudget { .. })
    }
}

fn operation_authority(limit: u64) -> Arc<ProcessResidentMemoryV1> {
    Arc::new(ProcessResidentMemoryV1::with_pressure(
        bytes(limit),
        Arc::new(ResidentMemoryPressureV1::with_sampler(
            bytes(limit),
            Arc::new(|| None),
        )),
    ))
}

#[test]
fn shared_guard_growth_is_atomic_and_isolated_from_other_operations() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let operation = authority.begin_operation();
    let mut owned = operation
        .reserve_process_shared(component, bytes(40))
        .unwrap();
    let related = operation
        .clone()
        .reserve_process_shared(component, bytes(10))
        .unwrap();
    let foreign = authority
        .begin_operation()
        .reserve_process_shared(component, bytes(25))
        .unwrap();

    owned.try_grow(bytes(10)).unwrap();
    assert_eq!(owned.reserved_bytes(), 50);
    let grown = authority.snapshot();
    assert_eq!(grown.used_bytes, 85);
    assert_eq!(grown.process_shared_charges.len(), 1);
    assert_eq!(grown.process_shared_charge_for(component), 85);

    assert!(owned.try_grow(bytes(20)).is_err());
    assert_eq!(owned.reserved_bytes(), 50);
    assert_eq!(
        authority.snapshot(),
        grown,
        "refusal preserves the existing charge"
    );
    owned.shrink_to(30).unwrap();
    assert_eq!(authority.snapshot().used_bytes, 65);
    assert_eq!(
        owned.shrink_to(31),
        Err(ResidentMemoryAdjustmentFailureV1::Growth {
            reserved_bytes: 30,
            measured_bytes: 31,
        })
    );
    drop(owned);
    assert_eq!(authority.snapshot().used_bytes, 35);
    drop(related);
    assert_eq!(authority.snapshot().used_bytes, 25);
    drop(foreign);
    assert_eq!(authority.snapshot().used_bytes, 0);
    assert_eq!(authority.snapshot().process_shared_charges, Vec::new());
}

#[test]
fn operation_growth_checks_nominal_rss_headroom_only_for_additional_bytes() {
    const MIB: u64 = 1024 * 1024;
    let sampled = Arc::new(AtomicU64::new(200 * MIB));
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(bytes(1000 * MIB), {
        let sampled = Arc::clone(&sampled);
        Arc::new(move || {
            let observed = sampled.load(Ordering::Acquire);
            Some(ProcessResidentSampleV1 {
                resident_bytes: observed,
                unreclaimable_bytes: observed,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        })
    }));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        bytes(1000 * MIB),
        Arc::clone(&pressure),
    ));
    let operation = authority.begin_operation();
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let mut owned = operation
        .reserve_process_shared(component, bytes(400 * MIB))
        .unwrap();
    // RSS now includes this region's 400 MiB beside the original 200 MiB.
    sampled.store(600 * MIB, Ordering::Release);
    owned.try_grow(bytes(20 * MIB)).unwrap();
    assert_eq!(owned.reserved_bytes(), 420 * MIB);
    assert_eq!(authority.snapshot().used_bytes, 420 * MIB);
    assert_eq!(
        authority.snapshot().process_shared_charge_for(component),
        420 * MIB
    );
    sampled.store(620 * MIB, Ordering::Release);
    assert!(!pressure.sample_and_publish().unwrap().1.is_over_budget());

    // An actual latch crossing still refuses a tiny increment on this large
    // operation, even though that increment alone is below the admission floor.
    sampled.store(950 * MIB, Ordering::Release);
    assert!(!pressure.state().is_over_budget());
    let before = authority.snapshot();
    let refusal = owned.try_grow(bytes(1)).unwrap_err();
    assert!(refusal.is_observed_over_budget());
    assert_eq!(refusal.requested_bytes(), 420 * MIB + 1);
    assert_eq!(owned.reserved_bytes(), 420 * MIB);
    assert_eq!(authority.snapshot(), before);
    owned.shrink_to(400 * MIB).unwrap();
    assert_eq!(authority.snapshot().used_bytes, 400 * MIB);
    drop(owned);
    assert_eq!(authority.snapshot().used_bytes, 0);
    assert_eq!(authority.snapshot().process_shared_charges, Vec::new());
}

#[test]
fn shared_guard_tiny_growth_samples_pressure_and_names_the_whole_operation() {
    let unit = ADMISSION_FLOOR_BYTES;
    let sampled = Arc::new(AtomicU64::new(0));
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(bytes(100 * unit), {
        let sampled = Arc::clone(&sampled);
        Arc::new(move || {
            let observed = sampled.load(Ordering::Acquire);
            Some(ProcessResidentSampleV1 {
                resident_bytes: observed,
                unreclaimable_bytes: observed,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        })
    }));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        bytes(100 * unit),
        Arc::clone(&pressure),
    ));
    let operation = authority.begin_operation();
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let mut owned = operation
        .reserve_process_shared(component, bytes(70 * unit))
        .unwrap();
    sampled.store(95 * unit, Ordering::Release);
    assert!(!pressure.state().is_over_budget());
    let refusal = owned.try_grow(bytes(1)).unwrap_err();
    assert!(refusal.is_observed_over_budget());
    assert_eq!(refusal.requested_bytes(), 70 * unit + 1);
    assert_eq!(owned.reserved_bytes(), 70 * unit);
    assert_eq!(authority.snapshot().used_bytes, 70 * unit);
    drop(owned);
    assert_eq!(authority.snapshot().process_shared_charges, Vec::new());

    assert!(pressure.state().is_over_budget());
    sampled.store(0, Ordering::Release);
    let readmitted = operation
        .reserve_process_shared(component, bytes(70 * unit))
        .expect("a reservation measures again before it trusts the latch");
    assert_eq!(readmitted.reserved_bytes(), 70 * unit);
}

#[test]
fn concurrent_operations_share_component_reporting_without_sharing_identity() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let first = authority.begin_operation();
    let second = authority.begin_operation();
    let related = first.clone();
    let first_guard = first.reserve_process_shared(component, bytes(20)).unwrap();
    let mut related_guard = related
        .reserve_process_shared(component, bytes(10))
        .unwrap();
    let second_guard = std::thread::spawn(move || {
        let guard = second.reserve_process_shared(component, bytes(50)).unwrap();
        (second, guard)
    })
    .join()
    .unwrap();
    assert_eq!(authority.snapshot().process_shared_charges.len(), 1);
    assert_eq!(
        authority.snapshot().process_shared_charge_for(component),
        80
    );
    assert!(first.reserve_process_shared(component, bytes(25)).is_err());
    related_guard.shrink_to(5).unwrap();
    drop(first_guard);
    assert_eq!(
        authority.snapshot().process_shared_charge_for(component),
        55
    );
    drop(second_guard);
    assert_eq!(authority.snapshot().process_shared_charge_for(component), 5);
    drop(related_guard);
    assert!(authority.lock_ledger().charges.is_empty());
}

#[test]
fn dropped_operations_leave_no_attributed_charges() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let outside = authority
        .begin_operation()
        .reserve_process_shared(component, bytes(20))
        .unwrap();
    for _ in 0..32 {
        let operation = authority.begin_operation();
        let guard = operation
            .reserve_process_shared(component, bytes(70))
            .unwrap();
        assert!(
            operation
                .reserve_process_shared(component, bytes(20))
                .is_err()
        );
        drop((operation, guard));
        assert_eq!(authority.snapshot().used_bytes, 20);
        assert_eq!(authority.lock_ledger().charges.len(), 1);
    }
    drop(outside);
    assert!(authority.lock_ledger().charges.is_empty());
}

#[test]
fn observed_growth_refuses_tiny_large_operation_growth_and_preserves_independent_small_admissions()
{
    let unit = ADMISSION_FLOOR_BYTES;
    let authority = operation_authority(100 * unit);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let operation = authority.begin_operation();
    let owned = operation
        .reserve_process_shared(component, bytes(10 * unit))
        .unwrap();
    authority
        .pressure
        .publish_observed_resident_bytes(95 * unit);
    let error = operation
        .reserve_process_shared(component, bytes(2 * unit))
        .unwrap_err();
    assert!(error.is_observed_over_budget());
    assert_eq!(error.requested_bytes(), 12 * unit);
    let before = authority.snapshot();
    let tiny = operation
        .reserve_process_shared(component, bytes(1))
        .unwrap_err();
    assert!(tiny.is_observed_over_budget());
    assert_eq!(tiny.requested_bytes(), 10 * unit + 1);
    assert_eq!(
        authority.snapshot(),
        before,
        "tiny growth cannot bypass the operation floor"
    );
    let independent = authority.begin_operation();
    let small = independent
        .reserve_process_shared(component, bytes(unit))
        .unwrap();
    assert_eq!(small.reserved_bytes(), unit);
    drop((owned, small));
}

#[test]
fn an_operation_total_past_u64_is_refused_at_the_ledger_ceiling() {
    let authority = operation_authority(u64::MAX);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let operation = authority.begin_operation();
    let mut guard = operation
        .reserve_process_shared(component, bytes(u64::MAX))
        .unwrap();
    assert!(
        operation
            .reserve_process_shared(component, bytes(1))
            .is_err()
    );
    assert_eq!(
        guard.try_grow(bytes(1)).unwrap_err(),
        ResidentMemoryAdmissionFailureV1::ReservationCeiling {
            used_bytes: u64::MAX,
            requested_bytes: 1,
            limit_bytes: u64::MAX,
        }
    );
    assert_eq!(guard.reserved_bytes(), u64::MAX);
    drop(guard);
    assert_eq!(authority.snapshot().used_bytes, 0);
}

fn cgroup_fixture(
    cgroup_membership: Option<&str>,
    memory_max: Option<&str>,
    memory_high: Option<&str>,
) -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
    let directory = tempfile::tempdir().expect("cgroup fixture root");
    let proc_self_cgroup = directory.path().join("proc-self-cgroup");
    let cgroup_root = directory.path().join("sys-fs-cgroup");
    fs::create_dir_all(&cgroup_root).expect("cgroup mount fixture");
    if let Some(membership) = cgroup_membership {
        fs::write(&proc_self_cgroup, membership).expect("process cgroup membership fixture");
    }
    let process_cgroup = cgroup_root.join("trace.slice/daemon.scope");
    fs::create_dir_all(&process_cgroup).expect("process cgroup fixture");
    if let Some(limit) = memory_max {
        fs::write(process_cgroup.join("memory.max"), limit).expect("memory.max fixture");
    }
    if let Some(limit) = memory_high {
        fs::write(process_cgroup.join("memory.high"), limit).expect("memory.high fixture");
    }
    (directory, proc_self_cgroup, cgroup_root)
}

fn service_ceiling_bytes(
    proc_self_cgroup: &std::path::Path,
    cgroup_root: &std::path::Path,
) -> Option<u64> {
    let ceiling = cgroup_v2_memory_ceiling_v1(proc_self_cgroup, cgroup_root);
    // Without a host size or an override, only a finite ceiling displaces the
    // default.
    Some(resident_memory_authority_v1(0, ceiling, None).limit_bytes)
        .filter(|limit| *limit != DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1.get())
}

#[test]
fn absent_cgroup_membership_keeps_host_memory_capacity() {
    let (_directory, proc_self_cgroup, cgroup_root) = cgroup_fixture(None, None, None);
    assert_eq!(service_ceiling_bytes(&proc_self_cgroup, &cgroup_root), None);
}

#[test]
fn absent_cgroup_memory_files_keep_host_memory_capacity() {
    let (_directory, proc_self_cgroup, cgroup_root) =
        cgroup_fixture(Some("0::/trace.slice/daemon.scope\n"), None, None);
    assert_eq!(service_ceiling_bytes(&proc_self_cgroup, &cgroup_root), None);
}

#[test]
fn cgroup_v1_only_membership_does_not_invent_a_v2_ceiling() {
    let (_directory, proc_self_cgroup, cgroup_root) = cgroup_fixture(
        Some("12:memory:/trace.slice/daemon.scope\n"),
        Some("32212254720\n"),
        Some("max\n"),
    );

    assert_eq!(service_ceiling_bytes(&proc_self_cgroup, &cgroup_root), None);
}

#[test]
fn hybrid_membership_uses_the_unified_v2_memory_ceiling() {
    let gib = 1024 * 1024 * 1024;
    let (_directory, proc_self_cgroup, cgroup_root) = cgroup_fixture(
        Some("12:memory:/legacy.slice\n0::/trace.slice/daemon.scope\n"),
        Some("32212254720\n"),
        Some("max\n"),
    );

    assert_eq!(
        service_ceiling_bytes(&proc_self_cgroup, &cgroup_root),
        Some(30 * gib)
    );
}

#[test]
fn root_v2_membership_reads_the_mount_root_ceiling() {
    let gib = 1024 * 1024 * 1024;
    let directory = tempfile::tempdir().expect("cgroup fixture root");
    let proc_self_cgroup = directory.path().join("proc-self-cgroup");
    let cgroup_root = directory.path().join("sys-fs-cgroup");
    fs::create_dir_all(&cgroup_root).expect("cgroup mount fixture");
    fs::write(&proc_self_cgroup, "0::/\n").expect("root process cgroup membership fixture");
    fs::write(cgroup_root.join("memory.max"), "32212254720\n").expect("root memory.max fixture");
    fs::write(cgroup_root.join("memory.high"), "max\n").expect("root memory.high fixture");

    assert_eq!(
        service_ceiling_bytes(&proc_self_cgroup, &cgroup_root),
        Some(30 * gib)
    );
}

fn hard_ceiling(max_bytes: u64) -> CgroupMemoryCeilingV1 {
    CgroupMemoryCeilingV1 {
        max_bytes: Some(max_bytes),
        high_bytes: None,
    }
}

#[test]
fn missing_host_size_uses_the_hard_ceiling_or_default() {
    let ceiling = DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1.get() * 2;
    assert_eq!(
        resident_memory_authority_v1(0, Some(hard_ceiling(ceiling)), None).limit_bytes,
        ceiling
    );
    assert_eq!(
        resident_memory_authority_v1(0, None, None).limit_bytes,
        DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1.get()
    );
    assert_eq!(resident_memory_authority_v1(1, None, None).limit_bytes, 1);
}

#[test]
fn configured_override_cannot_exceed_the_cgroup_ceiling() {
    let gib = 1024 * 1024 * 1024;
    let capped = resident_memory_authority_v1(
        88 * gib,
        Some(CgroupMemoryCeilingV1 {
            max_bytes: Some(30 * gib),
            high_bytes: Some(26 * gib),
        }),
        Some(bytes(64 * gib)),
    );

    assert_eq!(
        capped.limit_bytes,
        30 * gib,
        "an override is capped by memory.max, not by the reclaim line"
    );
    assert_eq!(capped.high_watermark_bytes, 26 * gib);
}

#[test]
fn cgroup_service_allowance_is_not_discounted_twice() {
    let gib = 1024 * 1024 * 1024;
    let only_high = resident_memory_authority_v1(
        128 * gib,
        Some(CgroupMemoryCeilingV1 {
            max_bytes: None,
            high_bytes: Some(26 * gib),
        }),
        None,
    );
    assert_eq!(
        only_high.limit_bytes,
        26 * gib,
        "a lone memory.high is the service ceiling and is not quartered again"
    );
    assert_eq!(
        only_high.high_watermark_bytes,
        26 * gib * 9 / 10,
        "a reclaim line at the ceiling leaves the percentage watermark"
    );

    let small_host = resident_memory_authority_v1(16 * gib, Some(hard_ceiling(30 * gib)), None);
    assert_eq!(
        small_host.limit_bytes,
        12 * gib,
        "a larger cgroup must not erase the physical-host reserve"
    );
    assert_eq!(small_host.high_watermark_bytes, 12 * gib * 9 / 10);
}

#[test]
fn unlimited_cgroup_memory_files_keep_host_memory_capacity() {
    let (_directory, proc_self_cgroup, cgroup_root) = cgroup_fixture(
        Some("0::/trace.slice/daemon.scope\n"),
        Some("max\n"),
        Some("max\n"),
    );
    assert_eq!(service_ceiling_bytes(&proc_self_cgroup, &cgroup_root), None);
}

#[test]
fn memory_high_does_not_replace_memory_max_as_the_hard_capacity() {
    let gib = 1024 * 1024 * 1024;
    let (_directory, proc_self_cgroup, cgroup_root) = cgroup_fixture(
        Some("0::/trace.slice/daemon.scope\n"),
        Some("32212254720\n"),
        Some("25769803776\n"),
    );
    assert_eq!(
        service_ceiling_bytes(&proc_self_cgroup, &cgroup_root),
        Some(30 * gib),
        "memory.max is the kernel kill line"
    );
    let ceiling = cgroup_v2_memory_ceiling_v1(&proc_self_cgroup, &cgroup_root).expect("cgroup");
    let authority = resident_memory_authority_v1(88 * gib, Some(ceiling), None);
    assert_eq!(authority.limit_bytes, 30 * gib);
    assert_eq!(authority.high_watermark_bytes, 24 * gib);
}

#[test]
fn finite_ancestor_limit_bounds_an_unlimited_process_cgroup() {
    let gib = 1024 * 1024 * 1024;
    let (directory, proc_self_cgroup, cgroup_root) = cgroup_fixture(
        Some("0::/trace.slice/daemon.scope\n"),
        Some("max\n"),
        Some("max\n"),
    );
    fs::write(cgroup_root.join("trace.slice/memory.max"), "32212254720\n")
        .expect("ancestor memory.max fixture");
    fs::write(cgroup_root.join("trace.slice/memory.high"), "max\n")
        .expect("ancestor memory.high fixture");

    assert_eq!(
        service_ceiling_bytes(&proc_self_cgroup, &cgroup_root),
        Some(30 * gib)
    );
    drop(directory);
}

/// The slice owns `memory.max` and the service owns `memory.high`.
///
/// On a 128 GiB host those are 30 GiB and 26 GiB. RSS at 24 GiB is still under
/// the reclaim line, so the authority admits growth instead of latching at a
/// percentage of a ceiling the operator never set.
#[test]
fn slice_max_and_service_high_keep_the_reclaim_band_usable() {
    let gib = 1024 * 1024 * 1024;
    let (directory, proc_self_cgroup, cgroup_root) = cgroup_fixture(
        Some("0::/trace.slice/daemon.scope\n"),
        Some("max\n"),
        Some(&format!("{}\n", 26 * gib)),
    );
    fs::write(
        cgroup_root.join("trace.slice/memory.max"),
        format!("{}\n", 30 * gib),
    )
    .expect("ancestor memory.max fixture");
    fs::write(cgroup_root.join("trace.slice/memory.high"), "max\n")
        .expect("ancestor memory.high fixture");

    let ceiling = cgroup_v2_memory_ceiling_v1(&proc_self_cgroup, &cgroup_root).expect("cgroup");
    let detected = resident_memory_authority_v1(128 * gib, Some(ceiling), None);
    let pressure = Arc::new(ResidentMemoryPressureV1::with_authority(
        detected,
        Arc::new(|| None),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        bytes(detected.limit_bytes),
        Arc::clone(&pressure),
    ));

    assert_eq!(detected.limit_bytes, 30 * gib);
    assert_eq!(pressure.high_watermark_bytes(), 26 * gib);
    assert_eq!(
        pressure.low_watermark_bytes(),
        23_264_406_186,
        "hysteresis stays at 750/900 of memory.high, not 75% of memory.max"
    );
    assert!(
        !pressure
            .publish_observed_resident_bytes(22 * gib)
            .is_over_budget()
    );
    assert!(
        !pressure
            .publish_observed_resident_bytes(24 * gib)
            .is_over_budget(),
        "rss under memory.high is not over budget"
    );
    authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "text-build"),
            bytes(3 * gib),
        )
        .expect("the process authority admits a 3 GiB reservation at 24 GiB RSS");

    // Text-artifact admission spends the band down to the reclaim line, never
    // down to memory.max: `text_artifact_admitted_build_budget` subtracts the
    // same watermark headroom it charges, so its growth budget reduces to
    // `high_watermark - observed`. At 24 GiB observed that is 2 GiB, clearing
    // the 1536 MiB builder floor. The 90%-of-26 GiB watermark left 0 and
    // deadlocked the replacement build.
    let headroom = detected
        .limit_bytes
        .saturating_sub(pressure.high_watermark_bytes());
    let available_for_growth = detected
        .limit_bytes
        .saturating_sub(24 * gib)
        .saturating_sub(headroom);
    assert_eq!(available_for_growth, 2 * gib);
    assert!(available_for_growth >= 1536 * 1024 * 1024);

    assert!(
        pressure
            .publish_observed_resident_bytes(26 * gib)
            .is_over_budget()
    );
    drop(directory);
}

#[test]
fn low_effective_cgroup_ceiling_engages_measured_pressure_before_the_cap() {
    let mib = 1024 * 1024;
    let (_directory, proc_self_cgroup, cgroup_root) = cgroup_fixture(
        Some("0::/trace.slice/daemon.scope\n"),
        Some("134217728\n"),
        Some("100663296\n"),
    );
    let ceiling = cgroup_v2_memory_ceiling_v1(&proc_self_cgroup, &cgroup_root).expect("cgroup");
    let detected = resident_memory_authority_v1(8 * 1024 * mib, Some(ceiling), None);
    let pressure = Arc::new(ResidentMemoryPressureV1::with_authority(
        detected,
        Arc::new(|| None),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        bytes(detected.limit_bytes),
        Arc::clone(&pressure),
    ));

    assert_eq!(detected.limit_bytes, 128 * mib);
    assert_eq!(pressure.high_watermark_bytes(), 96 * mib);
    assert!(pressure.high_watermark_bytes() < detected.limit_bytes);
    assert!(
        !pressure
            .publish_observed_resident_bytes(95 * mib)
            .is_over_budget(),
        "rss below memory.high is still under the hard ceiling"
    );
    assert!(
        pressure
            .publish_observed_resident_bytes(pressure.high_watermark_bytes())
            .is_over_budget()
    );
    assert!(
        authority
            .reserve(
                key("project-a", "worktree-a", "generation-a", "canonical"),
                growth_request(),
            )
            .expect_err("cgroup-bounded pressure must refuse growth")
            .is_observed_over_budget()
    );
}

#[test]
fn keyed_and_process_shared_reservations_compete_for_one_ceiling() {
    let authority = operation_authority(100);
    let keyed = key("project-a", "worktree-a", "generation-a", "code-index");
    let shared = ResidentMemoryComponentIdV1::new("sessions.codex.prepared-pages").unwrap();
    let _keyed_reservation = authority
        .reserve(keyed.clone(), bytes(60))
        .expect("keyed reservation");
    let _shared_reservation = authority
        .begin_operation()
        .reserve_process_shared(shared, bytes(40))
        .expect("process-shared reservation fills the common ceiling");

    let error = authority
        .begin_operation()
        .reserve_process_shared(shared, bytes(1))
        .expect_err("neither ownership kind can overcommit the process ceiling");
    assert_eq!(
        error,
        ResidentMemoryAdmissionFailureV1::ReservationCeiling {
            used_bytes: 100,
            requested_bytes: 1,
            limit_bytes: 100,
        }
    );
    let snapshot = authority.snapshot();
    assert_eq!(snapshot.used_bytes, 100);
    assert_eq!(snapshot.charge_for(&keyed), 60);
    assert_eq!(snapshot.process_shared_charge_for(shared), 40);
}

#[test]
fn process_shared_reservation_uses_same_ceiling_and_releases_exactly() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("sessions.codex.prepared-pages").unwrap();
    let mut reservation = authority
        .begin_operation()
        .reserve_process_shared(component, bytes(80))
        .expect("process-shared reservation");
    assert_eq!(
        authority.snapshot().process_shared_charge_for(component),
        80
    );
    assert!(
        authority
            .begin_operation()
            .reserve_process_shared(component, bytes(30))
            .is_err()
    );

    reservation.shrink_to(40).unwrap();
    assert_eq!(
        authority.snapshot().process_shared_charge_for(component),
        40
    );
    drop(reservation);
    assert_eq!(authority.snapshot().used_bytes, 0);
}

#[test]
fn same_component_process_shared_reservations_shrink_and_release_independently() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("sessions.codex.prepared-pages").unwrap();
    let mut first = authority
        .begin_operation()
        .reserve_process_shared(component, bytes(30))
        .expect("first process-shared reservation");
    let second = authority
        .begin_operation()
        .reserve_process_shared(component, bytes(50))
        .expect("second process-shared reservation");
    assert_eq!(
        authority.snapshot().process_shared_charge_for(component),
        80
    );

    first.shrink_to(10).expect("first reservation shrinks");
    let after_shrink = authority.snapshot();
    assert_eq!(after_shrink.used_bytes, 60);
    assert_eq!(after_shrink.process_shared_charge_for(component), 60);

    drop(second);
    let after_second_drop = authority.snapshot();
    assert_eq!(after_second_drop.used_bytes, 10);
    assert_eq!(after_second_drop.process_shared_charge_for(component), 10);

    drop(first);
    let released = authority.snapshot();
    assert_eq!(released.used_bytes, 0);
    assert_eq!(released.process_shared_charge_for(component), 0);
    assert_eq!(released.process_shared_charges.len(), 0);
}

fn key(
    project: &str,
    worktree: &str,
    generation: &str,
    component: &'static str,
) -> ResidentMemoryKeyV1 {
    ResidentMemoryKeyV1 {
        project_id: ProjectId::new(project).expect("valid project id"),
        worktree_id: WorktreeId::new(worktree).expect("valid worktree id"),
        generation_id: CodeGenerationId::new(generation).expect("valid generation id"),
        component: ResidentMemoryComponentIdV1::new(component).expect("valid component id"),
    }
}

#[test]
fn a_failed_sample_leaves_the_last_observation_standing() {
    let next_sample = Arc::new(Mutex::new(None::<ProcessResidentSampleV1>));
    let pressure = ResidentMemoryPressureV1::with_sampler(bytes(10_000), {
        let next_sample = Arc::clone(&next_sample);
        Arc::new(move || *next_sample.lock().expect("sample lock"))
    });
    assert!(pressure.sample_and_publish().is_none());
    assert_eq!(pressure.state().observed_bytes(), None);

    *next_sample.lock().expect("sample lock") = Some(ProcessResidentSampleV1 {
        resident_bytes: 1_200,
        unreclaimable_bytes: 700,
        swapped_bytes: 300,
        cgroup_headroom_bytes: Some(6_000),
    });
    pressure.sample_and_publish().expect("successful sample");
    assert_eq!(pressure.state().observed_bytes(), Some(4_000));

    *next_sample.lock().expect("sample lock") = None;
    assert!(pressure.sample_and_publish().is_none());
    assert_eq!(pressure.state().observed_bytes(), Some(4_000));
}

#[test]
fn reservation_tracks_exact_identity_and_releases_on_drop() {
    let authority = Arc::new(ProcessResidentMemoryV1::new(bytes(100)));
    let canonical = key("project-a", "worktree-a", "generation-a", "canonical");
    let lexical = key("project-a", "worktree-a", "generation-a", "lexical");

    let canonical_reservation = authority
        .reserve(canonical.clone(), bytes(60))
        .expect("canonical reservation");
    let lexical_reservation = authority
        .reserve(lexical.clone(), bytes(30))
        .expect("lexical reservation");

    let snapshot = authority.snapshot();
    assert_eq!(snapshot.used_bytes, 90);
    assert_eq!(snapshot.charge_for(&canonical), 60);
    assert_eq!(snapshot.charge_for(&lexical), 30);

    drop(canonical_reservation);
    assert_eq!(authority.snapshot().charge_for(&canonical), 0);
    assert_eq!(authority.snapshot().used_bytes, 30);

    drop(lexical_reservation);
    assert_eq!(authority.snapshot().used_bytes, 0);
}

#[test]
fn rejection_reports_final_used_requested_and_limit_bytes() {
    let authority = Arc::new(ProcessResidentMemoryV1::new(bytes(100)));
    let _held = authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "canonical"),
            bytes(80),
        )
        .expect("initial reservation");

    let error = authority
        .reserve(
            key("project-b", "worktree-b", "generation-b", "canonical"),
            bytes(30),
        )
        .expect_err("reservation exceeds the process ceiling");

    assert_eq!(
        error,
        ResidentMemoryAdmissionFailureV1::ReservationCeiling {
            used_bytes: 80,
            requested_bytes: 30,
            limit_bytes: 100,
        }
    );
}

#[test]
fn concurrent_reservations_never_overcommit_the_process_ceiling() {
    let authority = Arc::new(ProcessResidentMemoryV1::new(bytes(80)));
    let barrier = Arc::new(std::sync::Barrier::new(9));
    let mut tasks = Vec::new();
    for index in 0..8 {
        let authority = Arc::clone(&authority);
        let barrier = Arc::clone(&barrier);
        tasks.push(std::thread::spawn(move || {
            let reservation = authority
                .reserve(
                    key(
                        "project-a",
                        "worktree-a",
                        "generation-a",
                        Box::leak(format!("component-{index}").into_boxed_str()),
                    ),
                    bytes(10),
                )
                .expect("reservation within ceiling");
            barrier.wait();
            barrier.wait();
            reservation
        }));
    }

    barrier.wait();
    assert_eq!(authority.snapshot().used_bytes, 80);
    barrier.wait();
    for task in tasks {
        drop(task.join().expect("reservation task"));
    }
    assert_eq!(authority.snapshot().used_bytes, 0);
}

/// A one-gigabyte authority whose measured-RSS cell is fed by the test rather
/// than by `/proc`. Production wires the same cell to the daemon's existing
/// `VmRSS` sampler; nothing here reads the filesystem.
const PRESSURE_TEST_LIMIT_BYTES: u64 = 1024 * 1024 * 1024;

fn pressure_authority() -> (Arc<ProcessResidentMemoryV1>, Arc<ResidentMemoryPressureV1>) {
    let limit = bytes(PRESSURE_TEST_LIMIT_BYTES);
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(|| None),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::clone(&pressure),
    ));
    (authority, pressure)
}

/// Comfortably above the admission floor, so refusal is about pressure rather
/// than about the request being small enough to always let through.
fn growth_request() -> NonZeroU64 {
    bytes(ADMISSION_FLOOR_BYTES * 2)
}

#[test]
fn unobserved_rss_leaves_admission_on_the_reservation_ceiling_alone() {
    let (authority, _pressure) = pressure_authority();
    authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "canonical"),
            growth_request(),
        )
        .expect("no measured sample means no measured refusal");
}

#[test]
fn nominal_rss_refuses_growth_that_would_cross_the_limit() {
    let (authority, pressure) = pressure_authority();
    let requested = bytes(PRESSURE_TEST_LIMIT_BYTES / 4);
    let observed = PRESSURE_TEST_LIMIT_BYTES - requested.get() + 1;
    assert!(
        !pressure
            .publish_observed_resident_bytes(observed)
            .is_over_budget()
    );

    let failure = authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "canonical"),
            requested,
        )
        .expect_err("growth must fit measured headroom before allocation");
    assert!(failure.is_observed_over_budget());
    let failure = authority
        .begin_operation()
        .reserve_process_shared(
            ResidentMemoryComponentIdV1::new("sessions.codex.prepared-pages").unwrap(),
            requested,
        )
        .expect_err("shared growth must fit the same measured headroom");
    assert!(failure.is_observed_over_budget());
    assert_eq!(authority.snapshot().used_bytes, 0);

    pressure.publish_observed_resident_bytes(observed - 1);
    authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "canonical"),
            requested,
        )
        .expect("growth that fits the headroom can proceed");
}

#[test]
fn measured_rss_above_the_high_watermark_refuses_growth_with_a_typed_state() {
    let (authority, pressure) = pressure_authority();
    let observed = pressure.high_watermark_bytes() + 1;
    assert!(
        pressure
            .publish_observed_resident_bytes(observed)
            .is_over_budget()
    );

    let failure = authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "canonical"),
            growth_request(),
        )
        .expect_err("measured RSS over the high watermark refuses new growth");

    assert_eq!(
        failure,
        ResidentMemoryAdmissionFailureV1::ObservedOverBudget {
            observed_bytes: observed,
            limit_bytes: PRESSURE_TEST_LIMIT_BYTES,
            high_watermark_bytes: pressure.high_watermark_bytes(),
            requested_bytes: growth_request().get(),
            floor_bytes: ADMISSION_FLOOR_BYTES,
        }
    );
    assert!(failure.is_observed_over_budget());
    // The refusal names observed and configured bytes rather than stalling.
    let rendered = failure.to_string();
    assert!(rendered.contains(&observed.to_string()), "{rendered}");
    assert!(
        rendered.contains(&PRESSURE_TEST_LIMIT_BYTES.to_string()),
        "{rendered}"
    );
    // Reservations were never charged, so nothing leaked into the model.
    assert_eq!(authority.snapshot().used_bytes, 0);
}

#[test]
fn process_shared_admission_refuses_under_the_same_measured_pressure() {
    let (authority, pressure) = pressure_authority();
    let component = ResidentMemoryComponentIdV1::new("sessions.codex.prepared-pages").unwrap();
    pressure.publish_observed_resident_bytes(pressure.high_watermark_bytes());

    let failure = authority
        .begin_operation()
        .reserve_process_shared(component, growth_request())
        .expect_err("process-shared growth is refused under measured pressure");
    assert!(failure.is_observed_over_budget());
}

#[test]
fn admissions_at_or_below_the_floor_survive_measured_pressure() {
    let (authority, pressure) = pressure_authority();
    pressure.publish_observed_resident_bytes(pressure.high_watermark_bytes());

    authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "canonical"),
            bytes(ADMISSION_FLOOR_BYTES),
        )
        .expect("floor-sized admissions keep the daemon serving under pressure");
}

#[test]
fn already_admitted_reservations_are_never_revoked_by_measured_pressure() {
    let (authority, pressure) = pressure_authority();
    let held = key("project-a", "worktree-a", "generation-a", "canonical");
    let reservation = authority
        .reserve(held.clone(), growth_request())
        .expect("admitted before pressure");

    pressure.publish_observed_resident_bytes(pressure.high_watermark_bytes() + 4096);

    assert_eq!(
        authority.snapshot().charge_for(&held),
        growth_request().get(),
        "pressure refuses new growth; it does not revoke live work"
    );
    drop(reservation);
    assert_eq!(authority.snapshot().used_bytes, 0);
}

#[test]
fn measured_pressure_holds_between_watermarks_then_clears_at_the_low_watermark() {
    let (authority, pressure) = pressure_authority();
    let request = key("project-a", "worktree-a", "generation-a", "canonical");

    pressure.publish_observed_resident_bytes(pressure.high_watermark_bytes());
    assert!(
        authority
            .reserve(request.clone(), growth_request())
            .is_err(),
        "at the high watermark admission refuses"
    );

    // Hysteresis: between the watermarks the previous verdict stands, so a
    // sample that merely dips below high does not resume admitting.
    let between = u64::midpoint(
        pressure.low_watermark_bytes(),
        pressure.high_watermark_bytes(),
    );
    assert!(between > pressure.low_watermark_bytes());
    assert!(between < pressure.high_watermark_bytes());
    for _ in 0..4 {
        assert!(
            pressure
                .publish_observed_resident_bytes(between)
                .is_over_budget(),
            "state must not flap between the watermarks"
        );
        assert!(
            authority
                .reserve(request.clone(), growth_request())
                .is_err(),
            "admission must not flap between the watermarks"
        );
    }

    // Falling to the low watermark clears the latch and re-admits.
    assert!(
        !pressure
            .publish_observed_resident_bytes(pressure.low_watermark_bytes())
            .is_over_budget()
    );
    let readmitted = authority
        .reserve(request.clone(), growth_request())
        .expect("admission is retryable once measured pressure falls");
    drop(readmitted);

    // Climbing back through the middle does not re-latch either.
    for _ in 0..4 {
        assert!(
            !pressure
                .publish_observed_resident_bytes(between)
                .is_over_budget(),
            "a cleared latch must not re-arm between the watermarks"
        );
        authority
            .reserve(request.clone(), growth_request())
            .expect("still admitting between the watermarks after clearing");
    }
}

#[cfg(target_os = "linux")]
#[test]
fn process_status_splits_clean_file_pages_from_unreclaimable_bytes() {
    let status = "Name:\ttracedecay\nVmHWM:\t 6553600 kB\nVmRSS:\t 3355444 kB\n\
                  RssAnon:\t 2528172 kB\nRssFile:\t  807272 kB\nRssShmem:\t   20000 kB\n\
                  VmSwap:\t  491520 kB\n";
    let sample = super::process_resident_sample_from_status_v1(status);
    assert_eq!(
        sample,
        Some(super::ProcessResidentSampleV1 {
            resident_bytes: 3_355_444 * 1024,
            unreclaimable_bytes: 2_548_172 * 1024,
            swapped_bytes: 491_520 * 1024,
            cgroup_headroom_bytes: None,
        })
    );
    assert_eq!(
        sample.and_then(|sample| admission_bytes(sample, u64::MAX)),
        Some((2_548_172 + 491_520) * 1024),
        "swapped anonymous pages are the daemon's heap and count toward admission"
    );
    assert_eq!(
        super::process_resident_sample_from_status_v1("VmRSS:\t 1024 kB\n"),
        None,
        "a kernel without split RSS counters is unobserved, not zero"
    );
}

#[cfg(target_os = "macos")]
#[test]
fn macos_task_sampler_reads_current_process_memory() {
    let sample = super::process_resident_sample_from_task_v1().expect("current task sample");
    assert!(sample.resident_bytes > 0);
    assert!(sample.unreclaimable_bytes > 0);
    assert!(sample.resident_bytes >= sample.unreclaimable_bytes);
}

#[test]
fn macos_phys_footprint_is_the_admission_charge() {
    let sample = super::process_resident_sample_from_macos_vm_info_v1(
        6_400 * 1024 * 1024,
        5_200 * 1024 * 1024,
        45 * 1024 * 1024,
    )
    .expect("a populated TASK_VM_INFO reading is observed");
    assert_eq!(sample.resident_bytes, 6_400 * 1024 * 1024);
    assert_eq!(sample.unreclaimable_bytes, 5_200 * 1024 * 1024);
    assert_eq!(
        admission_bytes(sample, u64::MAX),
        Some(5_200 * 1024 * 1024),
        "jetsam charges phys_footprint, not the larger resident_size"
    );
    assert_eq!(
        super::process_resident_sample_from_macos_vm_info_v1(0, 0, 0),
        None,
        "an empty TASK_VM_INFO reading is unobserved, not zero"
    );
    let internal_only = super::process_resident_sample_from_macos_vm_info_v1(8, 0, 5)
        .expect("internal is the fallback when footprint is missing");
    assert_eq!(internal_only.unreclaimable_bytes, 5);
    assert_eq!(admission_bytes(internal_only, u64::MAX), Some(5));
}

#[cfg(target_os = "linux")]
#[test]
fn cgroup_headroom_bytes_refuse_growth_that_unreclaimable_bytes_would_admit() {
    let limit_bytes = 100 * 1024 * 1024;
    let limit = bytes(limit_bytes);
    let decide = |memory_max: &str, inactive_file: u64| {
        let (_directory, proc_self_cgroup, cgroup_root) = cgroup_fixture(
            Some("0::/trace.slice/daemon.scope\n"),
            Some(memory_max),
            None,
        );
        let cgroup = cgroup_root.join("trace.slice/daemon.scope");
        fs::write(cgroup.join("memory.current"), format!("{limit_bytes}\n")).expect("current");
        fs::write(
            cgroup.join("memory.stat"),
            format!("inactive_file {inactive_file}\n"),
        )
        .expect("stat");
        let committed = super::cgroup_headroom_bytes_v1(
            &proc_self_cgroup,
            &cgroup_root,
            &mut super::linux::KernelInputReadPassV1::default(),
        );
        let sample = Arc::new(Mutex::new(super::ProcessResidentSampleV1 {
            resident_bytes: 10,
            unreclaimable_bytes: 10,
            swapped_bytes: 0,
            cgroup_headroom_bytes: committed,
        }));
        let sampled = Arc::clone(&sample);
        let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
            limit,
            Arc::new(move || Some(*sampled.lock().expect("sample"))),
        ));
        pressure.sample_and_publish();
        Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure)).reserve(
            key(
                "project-a",
                "worktree-a",
                "generation-a",
                "sealed-graph-build",
            ),
            bytes(16 * 1024 * 1024),
        )
    };

    assert!(
        matches!(
            decide(&format!("{limit_bytes}\n"), 0),
            Err(ResidentMemoryAdmissionFailureV1::ObservedOverBudget { .. })
        ),
        "committed bytes at a finite memory.max refuse growth while anonymous bytes are small"
    );
    assert!(
        decide(&format!("{limit_bytes}\n"), limit_bytes).is_ok(),
        "inactive file cache is not a reason to refuse the same growth"
    );
    assert!(
        decide("max\n", 0).is_ok(),
        "an unlimited cgroup does not treat memory.current as a kill line"
    );
    assert!(
        decide(&format!("{}\n", 10 * limit_bytes), 0).is_ok(),
        "a larger shared cgroup with room does not spend the daemon's smaller process budget"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn cgroup_headroom_respects_a_larger_but_fuller_ancestor() {
    const MIB: u64 = 1024 * 1024;
    let (_directory, membership, root) = cgroup_fixture(
        Some("0::/trace.slice/daemon.scope\n"),
        Some(&format!("{}\n", 400 * MIB)),
        None,
    );
    let leaf = root.join("trace.slice/daemon.scope");
    let parent = root.join("trace.slice");
    fs::write(leaf.join("memory.current"), (20 * MIB).to_string()).unwrap();
    fs::write(parent.join("memory.max"), (1000 * MIB).to_string()).unwrap();
    fs::write(parent.join("memory.current"), (990 * MIB).to_string()).unwrap();
    assert_eq!(
        super::cgroup_headroom_bytes_v1(
            &membership,
            &root,
            &mut super::linux::KernelInputReadPassV1::default(),
        ),
        Some(10 * MIB)
    );
    fs::write(parent.join("memory.current"), (900 * MIB).to_string()).unwrap();
    assert_eq!(
        super::cgroup_headroom_bytes_v1(
            &membership,
            &root,
            &mut super::linux::KernelInputReadPassV1::default(),
        ),
        Some(100 * MIB)
    );
}

/// A daemon the kernel swaps under its cgroup ceiling has small resident
/// counters and large live heap. Both the process sample and the cgroup's
/// committed figure count those pages, so admission is refused.
#[cfg(target_os = "linux")]
#[test]
fn admission_counts_swapped_anonymous_pages() {
    let limit_bytes = 100 * 1024 * 1024;
    let limit = bytes(limit_bytes);
    let admit = |sample: super::ProcessResidentSampleV1| {
        let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
            limit,
            Arc::new(move || Some(sample)),
        ));
        pressure.sample_and_publish();
        Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure)).reserve(
            key(
                "project-a",
                "worktree-a",
                "generation-a",
                "code-index-worker",
            ),
            bytes(32 * 1024 * 1024),
        )
    };
    let resident = 40 * 1024 * 1024;
    let status = format!(
        "VmRSS:\t {} kB\nRssAnon:\t {} kB\nRssFile:\t 0 kB\nRssShmem:\t 0 kB\nVmSwap:\t {} kB\n",
        resident / 1024,
        resident / 1024,
        resident / 1024,
    );
    let swapped = super::process_resident_sample_from_status_v1(&status).expect("status sample");
    assert_eq!(
        admit(swapped).err(),
        Some(ResidentMemoryAdmissionFailureV1::ObservedOverBudget {
            observed_bytes: 80 * 1024 * 1024,
            limit_bytes,
            high_watermark_bytes: 90 * 1024 * 1024,
            requested_bytes: 32 * 1024 * 1024,
            floor_bytes: ADMISSION_FLOOR_BYTES,
        })
    );
    assert!(
        admit(super::ProcessResidentSampleV1 {
            swapped_bytes: 0,
            ..swapped
        })
        .is_ok(),
        "the same resident set without swap leaves room for the request"
    );

    let (_directory, proc_self_cgroup, cgroup_root) = cgroup_fixture(
        Some("0::/trace.slice/daemon.scope\n"),
        Some(&format!("{limit_bytes}\n")),
        None,
    );
    let cgroup = cgroup_root.join("trace.slice/daemon.scope");
    fs::write(cgroup.join("memory.current"), format!("{resident}\n")).expect("current");
    fs::write(cgroup.join("memory.stat"), "inactive_file 0\n").expect("stat");
    fs::write(cgroup.join("memory.swap.current"), format!("{resident}\n")).expect("swap");
    assert_eq!(
        super::cgroup_headroom_bytes_v1(
            &proc_self_cgroup,
            &cgroup_root,
            &mut super::linux::KernelInputReadPassV1::default(),
        ),
        Some(limit_bytes - 2 * resident),
        "the cgroup's swapped pages are committed to it"
    );
}
