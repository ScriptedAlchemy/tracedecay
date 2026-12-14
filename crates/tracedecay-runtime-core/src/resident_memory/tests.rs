use std::cell::Cell;
use std::fs;
use std::num::NonZeroU64;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use tracedecay_domain::process_heap::{
    ProcessAllocatorReleaseV1, collect_calling_thread_allocator_v1, collect_idle_thread_heap_v1,
    install_process_allocator_release_v1, request_idle_thread_collection_v1,
};
use tracedecay_domain::{CodeGenerationId, ProjectId, WorktreeId};

use super::{
    CgroupMemoryCeilingV1, DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1, ProcessResidentMemoryV1,
    ProcessResidentSampleV1, RESIDENT_MEMORY_CHECKPOINT_SAMPLE_INTERVAL_V1,
    RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1, ResidentMemoryAdmissionFailureV1,
    ResidentMemoryComponentIdV1, ResidentMemoryKeyV1, ResidentMemoryPressureStateV1,
    ResidentMemoryPressureV1, cgroup_service_ceiling_bytes, cgroup_v2_memory_ceiling_v1,
    install_pressure_reclaimer_once, process_admission_reservations_v1,
    register_process_allocator_pressure_reclaimer_v1, resident_memory_authority_v1,
};

fn bytes(value: u64) -> NonZeroU64 {
    NonZeroU64::new(value).expect("test byte count is non-zero")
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
fn shared_guard_growth_coalesces_ownership_without_releasing_headroom() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let mut outside = authority
        .reserve_process_shared(component, bytes(20))
        .unwrap();
    let operation = authority.begin_operation();
    let mut owned = operation
        .reserve_process_shared(component, bytes(40))
        .unwrap();
    let related = operation
        .clone()
        .reserve_process_shared(component, bytes(10))
        .unwrap();
    let foreign_operation = authority.begin_operation();
    let foreign = foreign_operation
        .reserve_process_shared(component, bytes(5))
        .unwrap();

    // Releasing a temporary growth guard would satisfy this waiter. Correct
    // coalescing keeps those admitted bytes charged continuously.
    authority.wait_for_headroom(20, 99);
    let epoch = authority.pressure.subscribe_headroom();
    let before = *epoch.borrow();
    owned.try_grow(bytes(10)).unwrap();
    assert_eq!(*epoch.borrow(), before, "coalescing emits no headroom wake");
    assert_eq!(owned.reserved_bytes(), 50);
    let grown = authority.snapshot();
    assert_eq!(grown.used_bytes, 85);
    assert_eq!(grown.process_shared_charges.len(), 1);
    assert_eq!(grown.process_shared_charge_for(component), 85);
    assert_eq!(
        operation
            .witnessed_reconstruction_requirement(100)
            .unwrap()
            .unwrap()
            .required_bytes(),
        60,
        "growth witnesses all related regions, excluding foreign and legacy guards"
    );

    assert!(owned.try_grow(bytes(20)).is_err());
    assert_eq!(owned.reserved_bytes(), 50);
    assert_eq!(
        authority.snapshot(),
        grown,
        "refusal preserves the existing charge"
    );
    let demand = operation
        .witnessed_reconstruction_requirement(100)
        .unwrap()
        .unwrap();
    assert_eq!(demand.required_bytes(), 80);
    owned.shrink_to(30).unwrap();
    assert_eq!(authority.snapshot().used_bytes, 65);
    drop(owned);
    assert_eq!(authority.snapshot().used_bytes, 35);
    drop(related);
    assert_eq!(authority.snapshot().used_bytes, 25);
    assert!(!demand.can_retry());
    drop(foreign);
    assert!(demand.can_retry());
    outside.try_grow(bytes(5)).unwrap();
    assert_eq!(outside.reserved_bytes(), 25);
    assert_eq!(
        authority.snapshot().process_shared_charge_for(component),
        25
    );
    drop(outside);
    assert_eq!(authority.snapshot().used_bytes, 0);
    assert_eq!(authority.snapshot().process_shared_charges, Vec::new());
}

#[test]
fn shared_guard_split_preserves_admission_and_operation_until_final_drop() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let operation = authority.begin_operation();
    let mut construction = operation
        .reserve_process_shared(component, bytes(80))
        .unwrap();
    let neighbor = authority
        .reserve_process_shared(component, bytes(20))
        .unwrap();
    authority.wait_for_headroom(1, 99);
    let epoch = authority.pressure.subscribe_headroom();
    let before_epoch = *epoch.borrow();
    let before = authority.snapshot();
    let metadata = Arc::new(construction.split_off(bytes(30)).unwrap());
    assert_eq!(construction.reserved_bytes(), 50);
    assert_eq!(metadata.reserved_bytes(), 30);
    assert_eq!(authority.snapshot(), before);
    assert_eq!(*epoch.borrow(), before_epoch, "splitting emits no headroom");
    assert_eq!(
        operation
            .witnessed_reconstruction_requirement(100)
            .unwrap()
            .unwrap()
            .required_bytes(),
        80,
        "both regions retain their operation attribution"
    );
    assert!(construction.split_off(bytes(51)).is_err());
    assert_eq!(construction.reserved_bytes(), 50);
    assert_eq!(authority.snapshot(), before);
    assert!(construction.try_grow(bytes(1)).is_err());

    let retained = Arc::clone(&metadata);
    drop(construction);
    assert_eq!(authority.snapshot().used_bytes, 50);
    drop(metadata);
    assert_eq!(authority.snapshot().used_bytes, 50);
    drop(retained);
    assert_eq!(authority.snapshot().used_bytes, 20);
    drop(neighbor);
    assert_eq!(authority.snapshot().used_bytes, 0);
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
    let demand = operation
        .witnessed_reconstruction_requirement(authority.limit_bytes())
        .unwrap()
        .unwrap();
    assert_eq!(demand.required_bytes(), u128::from(420 * MIB) + 1);
    assert_eq!(demand.ceiling, 900 * MIB);
    owned.shrink_to(400 * MIB).unwrap();
    assert_eq!(authority.snapshot().used_bytes, 400 * MIB);
    drop(owned);
    assert_eq!(authority.snapshot().used_bytes, 0);
    assert_eq!(authority.snapshot().process_shared_charges, Vec::new());
    sampled.store(200 * MIB, Ordering::Release);
    assert!(demand.can_retry());
}

#[test]
fn shared_guard_tiny_growth_samples_pressure_and_retains_the_full_refusal_witness() {
    let unit = RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1;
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
    let demand = operation
        .witnessed_reconstruction_requirement(100 * unit)
        .unwrap()
        .unwrap();
    assert_eq!(demand.required_bytes(), u128::from(70 * unit) + 1);
    assert_eq!(demand.ceiling, 90 * unit);
    assert_eq!(
        authority.lock_state().waiting_requests.get(&(90 * unit)),
        Some(&(70 * unit + 1))
    );
    drop(owned);
    sampled.store(0, Ordering::Release);
    assert!(demand.can_retry());
    assert_eq!(authority.snapshot().process_shared_charges, Vec::new());
}

#[test]
fn reconstruction_waits_for_its_whole_owned_request_after_unwind() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let outside = authority
        .reserve_process_shared(component, bytes(20))
        .unwrap();
    let operation = authority.begin_operation();
    let owned = operation
        .reserve_process_shared(component, bytes(70))
        .unwrap();
    assert!(
        operation
            .reserve_process_shared(component, bytes(20))
            .is_err()
    );
    assert_eq!(authority.lock_state().waiting_requests.get(&100), Some(&90));
    let demand = operation
        .witnessed_reconstruction_requirement(100)
        .unwrap()
        .unwrap();
    assert_eq!(demand.required_bytes(), 90);
    drop(owned);
    assert!(!demand.can_retry());
    assert_eq!(authority.snapshot().used_bytes, 20);
    drop(outside);
    assert!(demand.can_retry());
    let epoch = authority.pressure.subscribe_headroom();
    let before = *epoch.borrow();
    for _ in 0..8 {
        assert!(demand.can_retry());
    }
    assert_eq!(
        *epoch.borrow(),
        before,
        "ready checks cannot wake themselves"
    );
    assert!(authority.lock_state().waiting_requests.is_empty());
    assert!(authority.lock_state().process_shared_charges.is_empty());
}

#[test]
fn reconstruction_includes_exact_discarded_worker_and_source_reservations() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let outside = authority
        .reserve_process_shared(component, bytes(15))
        .unwrap();
    let worker = authority
        .reserve(key("p", "w", "g", "worker"), bytes(6))
        .unwrap();
    let source = authority
        .reserve(key("p", "w", "g", "source"), bytes(4))
        .unwrap();
    let operation = authority.begin_operation();
    let owned = operation
        .reserve_process_shared(component, bytes(60))
        .unwrap();
    assert!(
        operation
            .reserve_process_shared(component, bytes(20))
            .is_err()
    );
    let construction = operation
        .witnessed_reconstruction_requirement(100)
        .unwrap()
        .unwrap();
    assert_eq!(construction.required_bytes(), 80);
    let demand = construction
        .including_discarded_reservations([&worker, &source])
        .unwrap();
    assert_eq!(demand.required_bytes(), 90);
    drop((worker, source, owned));
    assert!(
        !demand.can_retry(),
        "85 bytes cannot reconstruct the 90-byte operation"
    );
    drop(outside);
    assert!(demand.can_retry());
}

#[test]
fn discarded_reservations_require_exact_authority_and_distinct_guards() {
    let authority = operation_authority(100);
    let foreign = operation_authority(100);
    let operation = authority.begin_operation();
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let _owned = operation
        .reserve_process_shared(component, bytes(10))
        .unwrap();
    let demand = operation
        .witnessed_reconstruction_requirement(100)
        .unwrap()
        .unwrap();
    let worker = authority
        .reserve(key("p", "w", "g", "worker"), bytes(5))
        .unwrap();
    let foreign_worker = foreign
        .reserve(key("p", "w", "g", "worker"), bytes(5))
        .unwrap();
    assert!(matches!(
        demand
            .clone()
            .including_discarded_reservations([&foreign_worker]),
        Err(super::ResidentMemoryReconstructionDemandFailureV1::AuthorityMismatch)
    ));
    assert!(matches!(
        demand.including_discarded_reservations([&worker, &worker]),
        Err(super::ResidentMemoryReconstructionDemandFailureV1::DuplicateReservation)
    ));
}

#[test]
fn concurrent_operations_share_component_reporting_without_sharing_identity() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let first = authority.begin_operation();
    let second = authority.begin_operation();
    let related = first.clone();
    assert!(Arc::ptr_eq(first.authority(), &authority));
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
    assert_eq!(
        first
            .witnessed_reconstruction_requirement(100)
            .unwrap()
            .unwrap()
            .required_bytes(),
        55
    );
    assert_eq!(
        second_guard
            .0
            .witnessed_reconstruction_requirement(100)
            .unwrap()
            .unwrap()
            .required_bytes(),
        50
    );
    related_guard.shrink_to(5).unwrap();
    drop(first_guard);
    assert_eq!(
        authority.snapshot().process_shared_charge_for(component),
        55
    );
    drop(second_guard);
    assert_eq!(authority.snapshot().process_shared_charge_for(component), 5);
    drop(related_guard);
    assert!(authority.lock_state().process_shared_charges.is_empty());
}

#[test]
fn checkpoint_witness_survives_guard_drop_and_uses_its_narrower_ceiling() {
    let authority = operation_authority(100);
    let operation = authority.begin_operation();
    assert!(
        operation
            .witnessed_reconstruction_requirement(100)
            .unwrap()
            .is_none()
    );
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let mut guard = operation
        .reserve_process_shared(component, bytes(70))
        .unwrap();
    guard.shrink_to(10).unwrap();
    drop(guard);
    let demand = operation
        .witnessed_reconstruction_requirement(authority.limit_bytes())
        .unwrap()
        .unwrap();
    assert_eq!(demand.required_bytes(), 70);
    let outside = authority
        .reserve_process_shared(component, bytes(25))
        .unwrap();
    assert!(
        demand.can_retry(),
        "ledger refusal keeps the hard-limit ceiling"
    );
    let checkpoint = demand.below_ceiling(authority.admission_watermark_bytes());
    assert_eq!(checkpoint.ceiling, 90);
    assert!(!checkpoint.can_retry());
    assert_eq!(checkpoint.clone().below_ceiling(100).ceiling, 90);
    drop(outside);
    assert!(checkpoint.can_retry());
}

#[test]
fn unrelated_waiter_and_latch_wakes_do_not_admit_a_reconstruction() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let outside = authority
        .reserve_process_shared(component, bytes(20))
        .unwrap();
    let operation = authority.begin_operation();
    let owned = operation
        .reserve_process_shared(component, bytes(70))
        .unwrap();
    assert!(
        operation
            .reserve_process_shared(component, bytes(20))
            .is_err()
    );
    let demand = operation
        .witnessed_reconstruction_requirement(100)
        .unwrap()
        .unwrap();
    drop(owned);
    assert!(!demand.can_retry());
    let epoch = authority.pressure.subscribe_headroom();
    let before = *epoch.borrow();
    authority.wait_for_headroom(1, 100);
    authority.pressure.publish_observed_resident_bytes(0);
    assert!(*epoch.borrow() > before);
    assert!(!demand.can_retry());
    authority.pressure.publish_observed_resident_bytes(95);
    let before = *epoch.borrow();
    authority.pressure.publish_observed_resident_bytes(0);
    assert!(*epoch.borrow() > before);
    assert!(!demand.can_retry());
    assert_eq!(authority.lock_state().waiting_requests.get(&100), Some(&90));
    drop(outside);
    assert!(demand.can_retry());
}

#[test]
fn reconstruction_registration_observes_releases_on_either_side_of_arming() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let outside = authority
        .reserve_process_shared(component, bytes(20))
        .unwrap();
    let operation = authority.begin_operation();
    let owned = operation
        .reserve_process_shared(component, bytes(70))
        .unwrap();
    assert!(
        operation
            .reserve_process_shared(component, bytes(20))
            .is_err()
    );
    let demand = operation
        .witnessed_reconstruction_requirement(100)
        .unwrap()
        .unwrap();
    drop(owned);
    assert!(!demand.can_retry());
    let epoch = authority.pressure.subscribe_headroom();
    let before = *epoch.borrow();
    drop(outside);
    assert!(
        *epoch.borrow() > before,
        "a release after arming wakes the waiter"
    );
    // Hold the settler lock so the concurrent checker cannot register before
    // the release. Its locked headroom read must see the newly available room.
    let outside = authority
        .reserve_process_shared(component, bytes(20))
        .unwrap();
    let waiting = authority.pressure.waiting.lock().unwrap();
    let (started, received) = std::sync::mpsc::channel();
    let checker = std::thread::spawn(move || {
        started.send(()).unwrap();
        demand.can_retry()
    });
    received.recv().unwrap();
    drop(outside);
    drop(waiting);
    assert!(checker.join().unwrap());
    assert!(authority.lock_state().waiting_requests.is_empty());
}

#[test]
fn dropped_operations_leave_no_attributed_charges_or_growing_waiters() {
    let authority = operation_authority(100);
    let component = ResidentMemoryComponentIdV1::new("construction").unwrap();
    let outside = authority
        .reserve_process_shared(component, bytes(20))
        .unwrap();
    for _ in 0..32 {
        let operation = authority.begin_operation();
        let identity = Arc::downgrade(&operation.identity.0);
        let guard = operation
            .reserve_process_shared(component, bytes(70))
            .unwrap();
        assert!(
            operation
                .reserve_process_shared(component, bytes(20))
                .is_err()
        );
        let demand = operation
            .witnessed_reconstruction_requirement(100)
            .unwrap()
            .unwrap();
        assert!(!demand.can_retry());
        drop((operation, guard, demand));
        assert!(
            identity.upgrade().is_none(),
            "cancellation releases the exact operation identity"
        );
        assert_eq!(authority.snapshot().used_bytes, 20);
        assert_eq!(authority.lock_state().process_shared_charges.len(), 1);
        assert_eq!(authority.lock_state().waiting_requests.len(), 1);
    }
    drop(outside);
    assert!(authority.lock_state().process_shared_charges.is_empty());
    assert!(authority.lock_state().waiting_requests.is_empty());
    let waiting = authority.pressure.waiting.lock().unwrap();
    assert!(
        waiting.len() <= 1,
        "only the canonical authority may be retained weakly"
    );
}

#[test]
fn observed_growth_refuses_tiny_large_operation_growth_and_preserves_independent_small_admissions()
{
    let unit = RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1;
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
    assert_eq!(
        authority.lock_state().waiting_requests.get(&(90 * unit)),
        Some(&(12 * unit))
    );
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
    assert_eq!(
        authority.lock_state().waiting_requests.get(&(90 * unit)),
        Some(&(10 * unit + 1))
    );
    let independent = authority.begin_operation();
    let small = independent
        .reserve_process_shared(component, bytes(unit))
        .unwrap();
    let legacy = authority
        .reserve_process_shared(component, bytes(unit))
        .unwrap();
    assert_eq!(small.reserved_bytes(), unit);
    assert_eq!(legacy.reserved_bytes(), unit);
    assert_eq!(
        operation
            .witnessed_reconstruction_requirement(100 * unit)
            .unwrap()
            .unwrap()
            .required_bytes(),
        u128::from(12 * unit)
    );
    drop((owned, small, legacy));
}

#[test]
fn growth_sampling_retains_pressure_constraint_before_any_control_checkpoint() {
    let unit = RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1;
    let sampled = Arc::new(AtomicU64::new(10 * unit));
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
        .reserve_process_shared(component, bytes(85 * unit))
        .unwrap();
    owned.shrink_to(70 * unit).unwrap();
    sampled.store(91 * unit, Ordering::Release);
    assert!(!pressure.state().is_over_budget());
    let refusal = operation
        .reserve_process_shared(component, bytes(10 * unit))
        .unwrap_err();
    assert!(matches!(
        refusal,
        ResidentMemoryAdmissionFailureV1::ObservedOverBudget {
            high_watermark_bytes, ..
        } if high_watermark_bytes == 90 * unit
    ));
    assert!(pressure.state().is_over_budget());
    assert_eq!(
        authority.lock_state().waiting_requests.get(&(90 * unit)),
        Some(&(80 * unit))
    );

    drop(owned);
    // No execution control or caller-supplied watermark participates: the
    // operation must retain the constraint its own reserve just witnessed.
    let demand = operation
        .witnessed_reconstruction_requirement(authority.limit_bytes())
        .unwrap()
        .unwrap();
    assert_eq!(demand.required_bytes(), u128::from(85 * unit));
    assert_eq!(demand.ceiling, 95 * unit, "85@100 conjoined with 80@90");
    sampled.store(12 * unit, Ordering::Release);
    assert!(
        authority
            .headroom_below(authority.limit_bytes())
            .available_bytes
            >= 85 * unit,
        "the historical hard-limit requirement alone would authorize replay"
    );
    assert!(!demand.can_retry());
    assert!(
        !pressure.state().is_over_budget(),
        "latch clearing is insufficient"
    );

    let epoch = pressure.subscribe_headroom();
    let before = *epoch.borrow();
    authority.wait_for_headroom(unit, authority.limit_bytes());
    pressure.sample_and_publish();
    assert!(
        *epoch.borrow() > before,
        "an unrelated request became feasible"
    );
    assert!(!demand.can_retry());
    let before = *epoch.borrow();
    sampled.store(10 * unit, Ordering::Release);
    pressure.sample_and_publish();
    assert!(
        *epoch.borrow() > before,
        "the actual reconstruction now fits"
    );
    assert!(demand.can_retry());
    assert!(
        85 * unit > 90 * unit - sampled.load(Ordering::Acquire),
        "max(bytes) at min(ceiling) would incorrectly keep this request parked"
    );
    assert!(authority.lock_state().waiting_requests.is_empty());
}

#[test]
fn an_overflowing_reconstruction_requirement_stays_unretryable() {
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
    let demand = operation
        .witnessed_reconstruction_requirement(u64::MAX)
        .unwrap()
        .unwrap();
    assert_eq!(demand.required_bytes(), u128::from(u64::MAX) + 1);
    drop(guard);
    assert!(!demand.can_retry());
    assert!(authority.lock_state().waiting_requests.is_empty());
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
    cgroup_v2_memory_ceiling_v1(proc_self_cgroup, cgroup_root)
        .and_then(cgroup_service_ceiling_bytes)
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
        resident_memory_authority_v1(0, Some(hard_ceiling(ceiling)), None)
            .limit_bytes
            .get(),
        ceiling
    );
    assert_eq!(
        resident_memory_authority_v1(0, None, None).limit_bytes,
        DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1
    );
    assert_eq!(
        resident_memory_authority_v1(1, None, None).limit_bytes,
        bytes(1)
    );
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
        capped.limit_bytes.get(),
        30 * gib,
        "an override is capped by memory.max, not by the reclaim line"
    );
    assert_eq!(capped.reclaim_watermark_bytes, Some(26 * gib));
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
        only_high.limit_bytes.get(),
        26 * gib,
        "a lone memory.high is the service ceiling and is not quartered again"
    );
    assert_eq!(only_high.reclaim_watermark_bytes, None);

    let small_host = resident_memory_authority_v1(16 * gib, Some(hard_ceiling(30 * gib)), None);
    assert_eq!(
        small_host.limit_bytes.get(),
        12 * gib,
        "a larger cgroup must not erase the physical-host reserve"
    );
    assert_eq!(small_host.reclaim_watermark_bytes, None);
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
    assert_eq!(authority.limit_bytes.get(), 30 * gib);
    assert_eq!(authority.reclaim_watermark_bytes, Some(24 * gib));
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
    let pressure = Arc::new(ResidentMemoryPressureV1::with_reclaim_line(
        detected.limit_bytes,
        detected.reclaim_watermark_bytes,
        Arc::new(|| None),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        detected.limit_bytes,
        Arc::clone(&pressure),
    ));

    assert_eq!(detected.limit_bytes.get(), 30 * gib);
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
        .get()
        .saturating_sub(pressure.high_watermark_bytes());
    let available_for_growth = detected
        .limit_bytes
        .get()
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
    let pressure = Arc::new(ResidentMemoryPressureV1::with_reclaim_line(
        detected.limit_bytes,
        detected.reclaim_watermark_bytes,
        Arc::new(|| None),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        detected.limit_bytes,
        Arc::clone(&pressure),
    ));

    assert_eq!(detected.limit_bytes.get(), 128 * mib);
    assert_eq!(pressure.high_watermark_bytes(), 96 * mib);
    assert!(pressure.high_watermark_bytes() < detected.limit_bytes.get());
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
    let authority = Arc::new(ProcessResidentMemoryV1::new(bytes(100)));
    let keyed = key("project-a", "worktree-a", "generation-a", "code-index");
    let shared = ResidentMemoryComponentIdV1::new("sessions.codex.prepared-pages").unwrap();
    let _keyed_reservation = authority
        .reserve(keyed.clone(), bytes(60))
        .expect("keyed reservation");
    let _shared_reservation = authority
        .reserve_process_shared(shared, bytes(40))
        .expect("process-shared reservation fills the common ceiling");

    let error = authority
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
    let authority = Arc::new(ProcessResidentMemoryV1::new(bytes(100)));
    let component = ResidentMemoryComponentIdV1::new("sessions.codex.prepared-pages").unwrap();
    let mut reservation = authority
        .reserve_process_shared(component, bytes(80))
        .expect("process-shared reservation");
    assert_eq!(
        authority.snapshot().process_shared_charge_for(component),
        80
    );
    assert!(
        authority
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
    let authority = Arc::new(ProcessResidentMemoryV1::new(bytes(100)));
    let component = ResidentMemoryComponentIdV1::new("sessions.codex.prepared-pages").unwrap();
    let mut first = authority
        .reserve_process_shared(component, bytes(30))
        .expect("first process-shared reservation");
    let second = authority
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
fn process_reservations_sum_every_production_ledger_until_released() {
    const COMPONENT: &str = "process-reservation-sum-fixture";
    let reserved = |component: &str| {
        process_admission_reservations_v1()
            .components
            .iter()
            .find(|(id, _)| id.as_str() == component)
            .map_or(0, |(_, bytes)| *bytes)
    };
    let first = Arc::new(ProcessResidentMemoryV1::new(bytes(1_000)));
    let second = Arc::new(ProcessResidentMemoryV1::new(bytes(1_000)));
    let detached = Arc::new(ProcessResidentMemoryV1::with_pressure(
        bytes(1_000),
        Arc::new(ResidentMemoryPressureV1::with_sampler(
            bytes(1_000),
            Arc::new(|| None),
        )),
    ));
    let one = first
        .reserve(
            key("project-a", "worktree-a", "generation-a", COMPONENT),
            bytes(5),
        )
        .expect("first ledger admits");
    let two = second
        .reserve(
            key("project-b", "worktree-b", "generation-b", COMPONENT),
            bytes(3),
        )
        .expect("second ledger admits");
    let _unregistered = detached
        .reserve(
            key("project-c", "worktree-c", "generation-c", COMPONENT),
            bytes(7),
        )
        .expect("fixture ledger admits");

    assert_eq!(
        reserved(COMPONENT),
        8,
        "both production ledgers count and a fixture-bound ledger does not"
    );
    assert!(process_admission_reservations_v1().reserved_bytes >= 8);

    drop(one);
    assert_eq!(
        reserved(COMPONENT),
        3,
        "a released reservation leaves the sum"
    );
    drop(two);
    drop(second);
    assert_eq!(reserved(COMPONENT), 0);

    let component = ResidentMemoryComponentIdV1::new(COMPONENT).unwrap();
    let first_operation = first.begin_operation();
    let second_operation = first.begin_operation();
    let mut first_charge = first_operation
        .reserve_process_shared(component, bytes(7))
        .unwrap();
    let second_charge = second_operation
        .reserve_process_shared(component, bytes(11))
        .unwrap();
    assert_eq!(reserved(COMPONENT), 18);
    first_charge.try_grow(bytes(3)).unwrap();
    assert_eq!(reserved(COMPONENT), 21);
    drop(first_charge);
    assert_eq!(reserved(COMPONENT), 11);
    drop(second_charge);
    assert_eq!(reserved(COMPONENT), 0);
}

#[test]
fn cached_process_sample_preserves_raw_rss_without_resampling() {
    let next_sample = Arc::new(Mutex::new(None::<ProcessResidentSampleV1>));
    let reads = Arc::new(AtomicU64::new(0));
    let pressure = ResidentMemoryPressureV1::with_sampler(bytes(10_000), {
        let next_sample = Arc::clone(&next_sample);
        let reads = Arc::clone(&reads);
        Arc::new(move || {
            reads.fetch_add(1, Ordering::SeqCst);
            *next_sample.lock().expect("sample lock")
        })
    });
    assert_eq!(pressure.last_sample(), None);
    assert_eq!(reads.load(Ordering::SeqCst), 0);
    assert!(pressure.sample_and_publish().is_none());
    assert_eq!(pressure.last_sample(), None);

    let sample = ProcessResidentSampleV1 {
        resident_bytes: 1_200,
        unreclaimable_bytes: 700,
        swapped_bytes: 300,
        cgroup_headroom_bytes: Some(6_000),
    };
    *next_sample.lock().expect("sample lock") = Some(sample);
    pressure.sample_and_publish().expect("successful sample");
    let sampled_reads = reads.load(Ordering::SeqCst);
    assert_eq!(pressure.last_sample(), Some(sample));
    assert_eq!(
        pressure
            .last_sample()
            .expect("cached sample")
            .resident_bytes,
        1_200
    );
    assert_eq!(pressure.state().observed_bytes(), Some(4_000));
    assert_eq!(
        reads.load(Ordering::SeqCst),
        sampled_reads,
        "cached accounting must not resample or run pressure reclaimers"
    );

    *next_sample.lock().expect("sample lock") = None;
    assert!(pressure.sample_and_publish().is_none());
    assert_eq!(reads.load(Ordering::SeqCst), sampled_reads + 1);
    assert_eq!(
        pressure.last_sample(),
        Some(sample),
        "a failed sample preserves the last good reading"
    );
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
fn additional_reservations_share_identity_but_charge_and_release_independently() {
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        bytes(100),
        Arc::new(ResidentMemoryPressureV1::with_sampler(
            bytes(100),
            Arc::new(|| {
                Some(ProcessResidentSampleV1 {
                    resident_bytes: 0,
                    unreclaimable_bytes: 0,
                    swapped_bytes: 0,
                    cgroup_headroom_bytes: None,
                })
            }),
        )),
    ));
    let owner = key("project-a", "worktree-a", "generation-a", "reader");
    let baseline = authority
        .reserve(owner.clone(), bytes(60))
        .expect("baseline");
    let additional = baseline
        .reserve_additional(bytes(40))
        .expect("overlap charge");
    assert_eq!(authority.snapshot().charge_for(&owner), 100);
    assert!(baseline.reserve_additional(bytes(1)).is_err());
    drop(additional);
    assert_eq!(authority.snapshot().charge_for(&owner), 60);
    let next = baseline
        .reserve_additional(bytes(40))
        .expect("released capacity reused");
    drop(baseline);
    assert_eq!(authority.snapshot().charge_for(&owner), 40);
    drop(next);
    assert_eq!(authority.snapshot().used_bytes, 0);
}

#[test]
fn transfer_keeps_retained_bytes_when_a_new_admission_cannot() {
    let authority = Arc::new(ProcessResidentMemoryV1::new(bytes(100)));
    let build = key(
        "project-a",
        "worktree-a",
        "generation-a",
        "code-text-artifact-build",
    );
    let reader = key(
        "project-a",
        "worktree-a",
        "generation-a",
        "code-text-artifact-reader",
    );
    let mut held = authority
        .reserve(build.clone(), bytes(80))
        .expect("build reservation");
    let _neighbor = authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "graph"),
            bytes(20),
        )
        .expect("neighbor fills the ceiling");
    let denied = authority
        .reserve(reader.clone(), bytes(30))
        .expect_err("a fresh reader admission does not fit beside the held build charge");
    assert!(matches!(
        denied,
        ResidentMemoryAdmissionFailureV1::ReservationCeiling { .. }
    ));

    held.transfer_component(reader.component, 30)
        .expect("the held charge moves without a new admission");
    assert_eq!(held.key(), &reader);
    assert_eq!(held.reserved_bytes(), 30);
    let snapshot = authority.snapshot();
    assert_eq!(snapshot.used_bytes, 50);
    assert_eq!(snapshot.charge_for(&build), 0);
    assert_eq!(snapshot.charge_for(&reader), 30);

    let grown = held.transfer_component(reader.component, 40);
    assert!(grown.is_err(), "a transfer cannot grow the held charge");
    assert_eq!(held.reserved_bytes(), 30);
    assert_eq!(authority.snapshot().charge_for(&reader), 30);

    drop(held);
    assert_eq!(authority.snapshot().used_bytes, 20);
    assert_eq!(authority.snapshot().charge_for(&reader), 0);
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
fn reservation_can_only_adjust_down_to_measured_retained_bytes() {
    let authority = Arc::new(ProcessResidentMemoryV1::new(bytes(100)));
    let mut reservation = authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "canonical"),
            bytes(80),
        )
        .expect("conservative reservation");

    reservation
        .shrink_to(55)
        .expect("measured retained bytes fit the reservation");
    assert_eq!(reservation.reserved_bytes(), 55);
    assert_eq!(authority.snapshot().used_bytes, 55);

    let error = reservation
        .shrink_to(56)
        .expect_err("a reservation cannot grow after allocation");
    assert_eq!(error.reserved_bytes, 55);
    assert_eq!(error.measured_bytes, 56);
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
    let pressure = Arc::new(ResidentMemoryPressureV1::new(limit));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::clone(&pressure),
    ));
    (authority, pressure)
}

/// Comfortably above the admission floor, so refusal is about pressure rather
/// than about the request being small enough to always let through.
fn growth_request() -> NonZeroU64 {
    bytes(RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1 * 2)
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
    let observed = pressure.limit_bytes() - requested.get() + 1;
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
fn a_refused_request_is_announced_once_a_release_makes_it_fit() {
    let (authority, pressure) = pressure_authority();
    let mut headroom = pressure.subscribe_headroom();
    let requested = bytes(PRESSURE_TEST_LIMIT_BYTES / 4);
    let quarter = ResidentMemoryComponentIdV1::new("test.quarter").unwrap();
    let held = [(); 4].map(|()| {
        authority
            .reserve_process_shared(quarter, requested)
            .expect("four quarters fill the ledger")
    });
    let [first, second, third, fourth] = held;
    drop(first);
    assert!(
        !headroom
            .has_changed()
            .expect("headroom publisher remains open"),
        "a release with nothing refused announces nothing"
    );
    let refill = authority
        .reserve_process_shared(quarter, requested)
        .expect("the freed quarter is admitted");
    authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "canonical"),
            requested,
        )
        .expect_err("a full ledger refuses");
    assert!(
        !headroom
            .has_changed()
            .expect("headroom publisher remains open")
    );

    let mut shrinking = second;
    shrinking.shrink_to(requested.get() - 1).unwrap();
    assert!(
        !headroom
            .has_changed()
            .expect("headroom publisher remains open"),
        "one byte back does not fit the refused quarter"
    );
    drop(third);
    assert!(
        headroom
            .has_changed()
            .expect("headroom publisher remains open"),
        "the quarter the refused request needs is back"
    );
    assert_eq!(*headroom.borrow_and_update(), 1);
    drop(fourth);
    assert!(
        !headroom
            .has_changed()
            .expect("headroom publisher remains open"),
        "the waiter was satisfied; later releases wait for a new refusal"
    );

    let observed = pressure.limit_bytes() - requested.get() + 1;
    pressure.publish_observed_resident_bytes(observed);
    authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "canonical"),
            requested,
        )
        .expect_err("measured RSS leaves no room for the quarter");
    pressure.publish_observed_resident_bytes(observed);
    assert!(
        !headroom
            .has_changed()
            .expect("headroom publisher remains open")
    );
    pressure.publish_observed_resident_bytes(observed - 1);
    assert!(
        headroom
            .has_changed()
            .expect("headroom publisher remains open"),
        "a sample that fits the refused quarter announces it"
    );
    drop((refill, shrinking));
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
            floor_bytes: RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1,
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
            bytes(RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1),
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
    assert_eq!(reservation.reserved_bytes(), growth_request().get());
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

#[test]
fn reaching_the_high_watermark_runs_pressure_reclaimers_with_the_measurement() {
    let (_authority, pressure) = pressure_authority();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let callback_seen = Arc::clone(&seen);
    let _registration = pressure
        .register_pressure_reclaimer(
            10,
            Arc::new(move |request| {
                callback_seen.lock().expect("call log").push(request);
                4096
            }),
        )
        .expect("pressure reclaimer registration");

    // Below the watermark nothing is released.
    pressure.publish_observed_resident_bytes(pressure.low_watermark_bytes());
    assert!(seen.lock().expect("call log").is_empty());

    let observed = pressure.high_watermark_bytes() + 8192;
    pressure.publish_observed_resident_bytes(observed);
    let calls = seen.lock().expect("call log").clone();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].observed_bytes, observed);
    assert_eq!(calls[0].limit_bytes, PRESSURE_TEST_LIMIT_BYTES);
    assert_eq!(calls[0].excess_bytes, 8192);
}

#[test]
fn post_reclaim_observation_replaces_pressure_state_without_reentering_reclaimers() {
    let limit = bytes(PRESSURE_TEST_LIMIT_BYTES);
    let after_reclaim = 1;
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(move || {
            Some(ProcessResidentSampleV1 {
                resident_bytes: after_reclaim,
                unreclaimable_bytes: after_reclaim,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        }),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::clone(&pressure),
    ));
    let calls = Arc::new(Mutex::new(0_u64));
    let callback_calls = Arc::clone(&calls);
    let callback_pressure = Arc::downgrade(&pressure);
    let _registration = pressure
        .register_pressure_reclaimer(
            10,
            Arc::new(move |_| {
                *callback_calls.lock().expect("call count") += 1;
                callback_pressure
                    .upgrade()
                    .expect("pressure authority remains live")
                    .sample_for_checkpoint();
                4096
            }),
        )
        .expect("pressure reclaimer registration");

    let state = pressure.publish_observed_resident_bytes(pressure.high_watermark_bytes());

    assert_eq!(*calls.lock().expect("call count"), 1);
    assert_eq!(
        state,
        ResidentMemoryPressureStateV1::Nominal {
            observed_bytes: after_reclaim,
            limit_bytes: PRESSURE_TEST_LIMIT_BYTES,
            high_watermark_bytes: pressure.high_watermark_bytes(),
        },
        "admission must consume the observation measured after reclaim"
    );
    authority
        .reserve(
            key("project-a", "worktree-a", "generation-a", "canonical"),
            growth_request(),
        )
        .expect("post-reclaim nominal RSS must immediately re-admit growth");
}

#[test]
fn dropped_pressure_reclaimer_registration_is_not_called() {
    let (_authority, pressure) = pressure_authority();
    let calls = Arc::new(Mutex::new(0_u64));
    let callback_calls = Arc::clone(&calls);
    let registration = pressure
        .register_pressure_reclaimer(
            10,
            Arc::new(move |_| {
                *callback_calls.lock().expect("call count") += 1;
                0
            }),
        )
        .expect("pressure reclaimer registration");
    drop(registration);

    pressure.publish_observed_resident_bytes(pressure.high_watermark_bytes());
    assert_eq!(*calls.lock().expect("call count"), 0);
}

#[test]
fn allocator_trim_reclaimer_runs_under_pressure_and_reports_only_measured_release() {
    let order = Arc::new(Mutex::new(Vec::new()));
    let sample_order = Arc::clone(&order);
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        bytes(PRESSURE_TEST_LIMIT_BYTES),
        Arc::new(move || {
            sample_order.lock().expect("order").push("resample");
            None
        }),
    ));
    let state_order = Arc::clone(&order);
    let _state = pressure
        .register_pressure_reclaimer(
            10,
            Arc::new(move |_| {
                state_order.lock().expect("order").push("state");
                0
            }),
        )
        .expect("state reclaimer registration");
    let _trim = register_process_allocator_pressure_reclaimer_v1(&pressure)
        .expect("allocator trim registration");

    // Below the high watermark the trim never runs: freed pages are only
    // returned once measured RSS threatens admission.
    pressure.publish_observed_resident_bytes(pressure.low_watermark_bytes());
    assert!(order.lock().expect("order").is_empty());

    pressure.publish_observed_resident_bytes(pressure.high_watermark_bytes());
    assert_eq!(
        order.lock().expect("order").as_slice(),
        ["state", "resample"]
    );

    let trim = super::release_process_allocator_memory_v1();
    // A trim can only claim bytes the kernel surface measured on both sides.
    match (trim.before_bytes, trim.after_bytes) {
        (Some(before), Some(after)) => {
            assert_eq!(trim.released_bytes(), before.saturating_sub(after));
        }
        _ => assert_eq!(trim.released_bytes(), 0),
    }
}

#[test]
fn allocator_trim_readmits_growth_when_memory_recovers_inside_checkpoint_throttle() {
    let limit = bytes(PRESSURE_TEST_LIMIT_BYTES);
    let measured = Arc::new(AtomicU64::new(PRESSURE_TEST_LIMIT_BYTES));
    let sampled = Arc::clone(&measured);
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(move || {
            let observed = sampled.load(Ordering::Acquire);
            Some(ProcessResidentSampleV1 {
                resident_bytes: observed,
                unreclaimable_bytes: observed,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        }),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::clone(&pressure),
    ));
    let _trim = register_process_allocator_pressure_reclaimer_v1(&pressure)
        .expect("allocator trim registration");
    let owner = key("project-a", "worktree-a", "generation-a", "canonical");

    pressure.sample_for_checkpoint();
    let refused = authority
        .reserve(owner.clone(), growth_request())
        .expect_err("a process at its limit refuses growth");
    assert!(refused.is_observed_over_budget());

    measured.store(64 * 1024 * 1024, Ordering::Release);
    pressure.publish_observed_resident_bytes(PRESSURE_TEST_LIMIT_BYTES);

    let _admitted = authority
        .reserve(owner, growth_request())
        .expect("growth is admitted once the trim measures recovered memory");
    assert_eq!(authority.snapshot().used_bytes, 16 * 1024 * 1024);
}

#[test]
fn process_pressure_reclaimer_installation_retains_one_registration() {
    let (_authority, pressure) = pressure_authority();
    let registration = OnceLock::new();
    let calls = Arc::new(AtomicU64::new(0));
    let register = || {
        let calls = Arc::clone(&calls);
        pressure.register_pressure_reclaimer(
            10,
            Arc::new(move |_| {
                calls.fetch_add(1, Ordering::Relaxed);
                0
            }),
        )
    };

    assert_eq!(
        install_pressure_reclaimer_once(&registration, register),
        Ok(true)
    );
    assert_eq!(
        install_pressure_reclaimer_once(&registration, register),
        Ok(false)
    );
    pressure.publish_observed_resident_bytes(pressure.high_watermark_bytes());
    assert_eq!(calls.load(Ordering::Relaxed), 1);
}

#[test]
fn process_pressure_reclaimer_installation_preserves_registration_failure() {
    let pressure = Arc::new(ResidentMemoryPressureV1::new(bytes(
        PRESSURE_TEST_LIMIT_BYTES,
    )));
    pressure.lock_state().next_sequence = u64::MAX;
    let registration = OnceLock::new();

    let register = || register_process_allocator_pressure_reclaimer_v1(&pressure);
    let failure = install_pressure_reclaimer_once(&registration, register)
        .expect_err("sequence exhaustion must not report an installed reclaimer");

    assert_eq!(failure, super::ResidentMemoryPressureRegistrationFailureV1);
    pressure.lock_state().next_sequence = 0;
    assert_eq!(
        install_pressure_reclaimer_once(&registration, register)
            .expect_err("a stored registration failure must remain truthful"),
        failure
    );
}

#[test]
fn psi_some_avg10_reads_the_memory_stall_share() {
    let pressure = "some avg10=12.50 avg60=3.10 avg300=0.80 total=123456\n\
                    full avg10=4.00 avg60=1.00 avg300=0.20 total=45678\n";
    assert_eq!(super::psi_some_avg10_v1(pressure), Some(12.5));
    assert_eq!(
        super::psi_some_avg10_v1("full avg10=4.00 avg60=1.00\n"),
        None
    );
}

thread_local! {
    static INSTALLED_RELEASES: Cell<usize> = const { Cell::new(0) };
    static INSTALLED_THREAD_COLLECTS: Cell<usize> = const { Cell::new(0) };
}

fn count_installed_release() {
    INSTALLED_RELEASES.with(|count| count.set(count.get() + 1));
}

fn count_installed_thread_collect() {
    INSTALLED_THREAD_COLLECTS.with(|count| count.set(count.get() + 1));
}

const COUNTING_RELEASE: ProcessAllocatorReleaseV1 = ProcessAllocatorReleaseV1 {
    release: count_installed_release,
    collect_calling_thread: count_installed_thread_collect,
};

/// The allocator the composition root installed is released: glibc's
/// `malloc_trim` alone returns nothing from mimalloc's pages. The process
/// release and the calling-thread collection each run their own installed
/// call. Installation happens once; a second is refused.
#[test]
fn allocator_release_runs_the_installed_allocator_release() {
    install_process_allocator_release_v1(COUNTING_RELEASE).expect("first installation");
    let (releases, collects) = (
        INSTALLED_RELEASES.with(Cell::get),
        INSTALLED_THREAD_COLLECTS.with(Cell::get),
    );
    let trim = super::release_process_allocator_memory_v1();
    assert_eq!(INSTALLED_RELEASES.with(Cell::get), releases + 1);
    assert_eq!(INSTALLED_THREAD_COLLECTS.with(Cell::get), collects);
    assert!(trim.trimmed);
    collect_calling_thread_allocator_v1();
    assert_eq!(INSTALLED_RELEASES.with(Cell::get), releases + 1);
    assert_eq!(INSTALLED_THREAD_COLLECTS.with(Cell::get), collects + 1);
    assert_eq!(
        install_process_allocator_release_v1(COUNTING_RELEASE),
        Err("the process allocator release is already installed".to_owned())
    );

    // An idle long-lived thread collects once per sampler request: never
    // before one, once after it, and not again until the next request.
    collect_idle_thread_heap_v1();
    assert_eq!(INSTALLED_THREAD_COLLECTS.with(Cell::get), collects + 1);
    request_idle_thread_collection_v1();
    collect_idle_thread_heap_v1();
    collect_idle_thread_heap_v1();
    assert_eq!(INSTALLED_THREAD_COLLECTS.with(Cell::get), collects + 2);
    request_idle_thread_collection_v1();
    collect_idle_thread_heap_v1();
    assert_eq!(INSTALLED_THREAD_COLLECTS.with(Cell::get), collects + 3);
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
        sample.map(|sample| sample.admission_bytes(u64::MAX)),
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
        sample.admission_bytes(u64::MAX),
        5_200 * 1024 * 1024,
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
    assert_eq!(internal_only.admission_bytes(u64::MAX), 5);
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

#[test]
fn sized_reservations_charge_only_the_measured_cgroup_headroom() {
    const MIB: u64 = 1024 * 1024;
    let limit = bytes(800 * MIB);
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(|| {
            Some(ProcessResidentSampleV1 {
                resident_bytes: 100 * MIB,
                unreclaimable_bytes: 100 * MIB,
                swapped_bytes: 0,
                cgroup_headroom_bytes: Some(200 * MIB),
            })
        }),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure));
    let watermark = authority.admission_watermark_bytes();
    let headroom = authority.headroom_below(watermark);
    assert_eq!(headroom.available_bytes, 200 * MIB);
    let owner = key("project-a", "worktree-a", "generation-a", "text-build");
    let held = authority
        .reserve_up_to(owner, bytes(headroom.available_bytes + 1), watermark)
        .expect("the actual allocation fits without charging the 80 MiB watermark band");
    assert_eq!(held.reserved_bytes(), 200 * MIB);
    assert_eq!(authority.snapshot().used_bytes, 200 * MIB);
    drop(held);
    assert_eq!(authority.snapshot().used_bytes, 0);
}

#[test]
fn narrowed_budgets_and_waiters_share_cgroup_capacity_without_charging_peers() {
    const MIB: u64 = 1024 * 1024;
    let room = Arc::new(AtomicU64::new(560 * MIB));
    let sampled = Arc::clone(&room);
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        bytes(800 * MIB),
        Arc::new(move || {
            Some(ProcessResidentSampleV1 {
                resident_bytes: 10 * MIB,
                unreclaimable_bytes: 10 * MIB,
                swapped_bytes: 0,
                cgroup_headroom_bytes: Some(sampled.load(Ordering::SeqCst)),
            })
        }),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        bytes(80 * MIB),
        Arc::clone(&pressure),
    ));
    assert_eq!(authority.headroom_below(80 * MIB).available_bytes, 70 * MIB);

    room.store(10 * MIB, Ordering::SeqCst);
    assert_eq!(authority.headroom_below(80 * MIB).available_bytes, 0);
    let epoch = pressure.subscribe_headroom();
    let before = *epoch.borrow();
    authority.wait_for_headroom(16 * MIB, 80 * MIB);
    authority.wait_for_headroom(40 * MIB, 100 * MIB);
    room.store(20 * MIB, Ordering::SeqCst);
    pressure.sample_and_publish();
    // The shared process latch remains raised until its low watermark clears.
    assert_eq!(*epoch.borrow(), before);
    room.store(200 * MIB, Ordering::SeqCst);
    pressure.sample_and_publish();
    assert!(*epoch.borrow() > before);
    assert_eq!(authority.headroom_below(80 * MIB).available_bytes, 70 * MIB);

    // With a nominal process latch, a request still waits for its own room.
    room.store(100 * MIB, Ordering::SeqCst);
    pressure.sample_and_publish();
    let before = *epoch.borrow();
    authority.wait_for_headroom(200 * MIB, 400 * MIB);
    authority.wait_for_headroom(160 * MIB, 400 * MIB);
    authority.wait_for_headroom(240 * MIB, 400 * MIB);
    authority.wait_for_headroom(200 * MIB, 300 * MIB);
    pressure.sample_and_publish();
    assert_eq!(*epoch.borrow(), before);
    room.store(180 * MIB, Ordering::SeqCst);
    pressure.sample_and_publish();
    assert!(
        *epoch.borrow() > before,
        "the satisfiable request wakes the common epoch"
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
            floor_bytes: super::RESIDENT_MEMORY_PRESSURE_ADMISSION_FLOOR_BYTES_V1,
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

/// A checkpoint polled from a per-row loop reads the process at most once per
/// interval: a sealed graph build that sampled `/proc` and the cgroup files on
/// every row spent its whole budget in those reads (#2505). Once the interval
/// has passed, the next checkpoint reads a fresh sample and sees the growth.
#[test]
fn checkpoints_read_the_process_once_per_interval_and_then_see_growth() {
    let limit = bytes(1024 * 1024 * 1024);
    let reads = Arc::new(AtomicU64::new(0));
    let observed = Arc::new(AtomicU64::new(1));
    let (counted, bytes_now) = (Arc::clone(&reads), Arc::clone(&observed));
    let pressure = ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(move || {
            counted.fetch_add(1, Ordering::AcqRel);
            let resident = bytes_now.load(Ordering::Acquire);
            Some(ProcessResidentSampleV1 {
                resident_bytes: resident,
                unreclaimable_bytes: resident,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        }),
    );

    let started = Instant::now();
    for _ in 0..200_000 {
        assert!(!pressure.sample_for_checkpoint().is_over_budget());
    }
    let elapsed = started.elapsed();
    let reads_taken = reads.load(Ordering::Acquire);
    let ceiling =
        1 + elapsed.as_micros() / RESIDENT_MEMORY_CHECKPOINT_SAMPLE_INTERVAL_V1.as_micros();
    assert!(
        u128::from(reads_taken) <= ceiling,
        "200000 checkpoints in {elapsed:?} read the process {reads_taken} times; at most {ceiling} fit the interval"
    );

    observed.store(limit.get(), Ordering::Release);
    std::thread::sleep(RESIDENT_MEMORY_CHECKPOINT_SAMPLE_INTERVAL_V1);
    assert!(
        pressure.sample_for_checkpoint().is_over_budget(),
        "a checkpoint past the interval must read the grown process"
    );
    assert_eq!(reads.load(Ordering::Acquire), reads_taken + 1);
}

/// Every admission sizes from one view: the ceiling less the larger of the
/// ledger and the measured process, and nothing while the pressure latch
/// holds, so a width planned from it is one admission accepts.
#[test]
fn headroom_is_the_ceiling_less_the_larger_of_ledger_and_measurement() {
    const MIB: u64 = 1024 * 1024;
    let measured = Arc::new(AtomicU64::new(300 * MIB));
    let sampled = Arc::clone(&measured);
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        bytes(1000 * MIB),
        Arc::new(ResidentMemoryPressureV1::with_sampler(
            bytes(1000 * MIB),
            Arc::new(move || {
                let observed = sampled.load(Ordering::SeqCst);
                Some(ProcessResidentSampleV1 {
                    resident_bytes: observed,
                    unreclaimable_bytes: observed,
                    swapped_bytes: 0,
                    cgroup_headroom_bytes: None,
                })
            }),
        )),
    ));
    let owner = key("project-a", "worktree-a", "generation-a", "reader");
    let charged = authority
        .reserve(owner.clone(), bytes(100 * MIB))
        .expect("charged owner");

    let headroom = authority.headroom_below(u64::MAX);
    assert_eq!(
        (
            headroom.used_bytes,
            headroom.observed_bytes,
            headroom.available_bytes
        ),
        (100 * MIB, 300 * MIB, 700 * MIB),
        "state no owner charges counts through the measurement"
    );
    assert_eq!(
        authority.headroom_below(500 * MIB).available_bytes,
        200 * MIB
    );
    assert!(
        authority.reserve(owner.clone(), bytes(701 * MIB)).is_err(),
        "admission refuses past the same view"
    );

    let in_flight = authority
        .reserve(owner, bytes(300 * MIB))
        .expect("in-flight work");
    assert_eq!(
        authority.headroom_below(u64::MAX).available_bytes,
        600 * MIB,
        "a ledger above the measurement counts in full"
    );

    measured.store(990 * MIB, Ordering::SeqCst);
    assert_eq!(authority.headroom_below(u64::MAX).available_bytes, 0);
    measured.store(800 * MIB, Ordering::SeqCst);
    assert_eq!(
        authority.headroom_below(u64::MAX).available_bytes,
        0,
        "the latch holds until the low watermark"
    );
    drop((charged, in_flight));
}

#[test]
fn allocator_reclaim_preserves_cgroup_pressure_until_sample_recovers() {
    let limit = bytes(1024 * 1024 * 1024 * 1024);
    let sample = Arc::new(Mutex::new(ProcessResidentSampleV1 {
        resident_bytes: 1,
        unreclaimable_bytes: 1,
        swapped_bytes: 0,
        cgroup_headroom_bytes: Some(0),
    }));
    let sampled = Arc::clone(&sample);
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        limit,
        Arc::new(move || Some(*sampled.lock().expect("sample"))),
    ));
    let _reclaimer = register_process_allocator_pressure_reclaimer_v1(&pressure)
        .expect("register allocator reclaimer");
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        limit,
        Arc::clone(&pressure),
    ));

    assert_eq!(pressure.measure_admission_bytes(), limit.get());
    assert!(matches!(
        pressure.state(),
        ResidentMemoryPressureStateV1::OverBudget { .. }
    ));
    assert!(matches!(
        authority.reserve(
            key("project", "worktree", "generation", "graph"),
            growth_request()
        ),
        Err(ResidentMemoryAdmissionFailureV1::ObservedOverBudget { .. })
    ));

    sample.lock().expect("sample").cgroup_headroom_bytes = Some(limit.get() - 1);
    assert_eq!(pressure.measure_admission_bytes(), 1);
    assert!(matches!(
        pressure.state(),
        ResidentMemoryPressureStateV1::Nominal { .. }
    ));
    assert!(
        authority
            .reserve(
                key("project", "worktree", "generation", "graph"),
                growth_request()
            )
            .is_ok()
    );
}

#[test]
fn sized_admission_remeasures_and_charges_the_supported_smaller_budget() {
    const MIB: u64 = 1024 * 1024;
    let measured = Arc::new(AtomicU64::new(300 * MIB));
    let sampled = Arc::clone(&measured);
    let reads = Arc::new(AtomicU64::new(0));
    let sampled_reads = Arc::clone(&reads);
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        bytes(1000 * MIB),
        Arc::new(move || {
            sampled_reads.fetch_add(1, Ordering::SeqCst);
            let observed = sampled.load(Ordering::SeqCst);
            Some(ProcessResidentSampleV1 {
                resident_bytes: observed,
                unreclaimable_bytes: observed,
                swapped_bytes: 0,
                cgroup_headroom_bytes: None,
            })
        }),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        bytes(1000 * MIB),
        Arc::clone(&pressure),
    ));
    let watermark = authority.admission_watermark_bytes();
    assert_eq!(watermark, 900 * MIB);
    assert_eq!(
        authority.headroom_below(watermark).available_bytes,
        600 * MIB
    );
    measured.store(700 * MIB, Ordering::SeqCst);
    let before = reads.load(Ordering::SeqCst);
    let reservation = authority
        .reserve_up_to(
            key("project-a", "worktree-a", "generation-a", "text-build"),
            bytes(600 * MIB),
            watermark,
        )
        .expect("the smaller build fits despite growth since planning");
    assert_eq!(reads.load(Ordering::SeqCst), before + 1);
    assert_eq!(reservation.reserved_bytes(), 200 * MIB);
    assert_eq!(authority.snapshot().used_bytes, 200 * MIB);
    drop(reservation);
    assert_eq!(authority.snapshot().used_bytes, 0);

    measured.store(950 * MIB, Ordering::SeqCst);
    let refused = authority
        .reserve_up_to(
            key("project-a", "worktree-a", "generation-b", "text-build"),
            bytes(600 * MIB),
            watermark,
        )
        .expect_err("sizing must still refuse measured pressure");
    assert!(refused.is_observed_over_budget());
    assert_eq!(authority.snapshot().used_bytes, 0);
}

#[test]
fn sized_admissions_share_the_watermark_without_charging_its_margin() {
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        bytes(1000),
        Arc::new(|| None),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(
        bytes(1000),
        pressure,
    ));
    let watermark = authority.admission_watermark_bytes();
    let owner = key("project-a", "worktree-a", "generation-a", "text-build");
    let mut reservations = (0..3)
        .map(|_| {
            authority
                .reserve_up_to(owner.clone(), bytes(300), watermark)
                .unwrap()
        })
        .collect::<Vec<_>>();
    assert_eq!(authority.snapshot().used_bytes, 900);
    let refused = authority
        .reserve_up_to(owner.clone(), bytes(300), watermark)
        .unwrap_err();
    assert_eq!(
        refused,
        ResidentMemoryAdmissionFailureV1::ReservationCeiling {
            used_bytes: 900,
            requested_bytes: 300,
            limit_bytes: 900,
        }
    );
    drop(reservations.pop());
    let maximum = authority
        .reserve_up_to(owner, bytes(u64::MAX), watermark)
        .expect("bounded sizing cannot overflow while reserving available bytes");
    assert_eq!(maximum.reserved_bytes(), 300);
    assert_eq!(authority.snapshot().used_bytes, 900);
    drop((reservations, maximum));
    assert_eq!(authority.snapshot().used_bytes, 0);
}

#[test]
fn merged_reconstruction_requirements_preserve_each_admission_ceiling() {
    let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
        bytes(100),
        Arc::new(|| None),
    ));
    let authority = Arc::new(ProcessResidentMemoryV1::with_pressure(bytes(100), pressure));
    let operation = authority.begin_operation();
    let component = ResidentMemoryComponentIdV1::new("merged-construction").unwrap();
    let held = operation
        .reserve_process_shared(component, bytes(80))
        .unwrap();
    let first = operation
        .witnessed_reconstruction_requirement(90)
        .unwrap()
        .unwrap();
    let extra = operation
        .reserve_process_shared(component, bytes(10))
        .unwrap();
    let second = operation
        .witnessed_reconstruction_requirement(100)
        .unwrap()
        .unwrap();
    drop((held, extra));
    let merged = first.merge(second).unwrap();
    let outside = authority
        .reserve(
            key("project", "worktree", "generation", "outside"),
            bytes(10),
        )
        .unwrap();
    assert_eq!(merged.required_bytes(), 90);
    assert!(
        merged.can_retry(),
        "both original requirements fit beside ten bytes"
    );
    let more = authority
        .reserve(
            key("project", "worktree", "generation", "outside"),
            bytes(1),
        )
        .unwrap();
    assert!(!merged.can_retry());
    drop(more);
    assert!(merged.can_retry());
    drop(outside);
}
