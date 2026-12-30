//! Rust guards over Blood's memory ledger. Blood owns the ledger, samples the
//! process and writes every refusal.

use std::num::NonZeroU64;
use std::sync::{Arc, OnceLock};

use thiserror::Error;
use tracedecay_domain::telemetry;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct Operation {
    ledger: u64,
    id: u64,
}

// The entries that take `text` write a refusal there and return its length.
unsafe extern "C" {
    fn td_memory_process() -> u64;
    fn td_memory_open(limit: u64) -> u64;
    fn td_memory_close(ledger: u64) -> bool;
    fn td_memory_limit(ledger: u64) -> u64;
    fn td_memory_used(ledger: u64) -> u64;
    fn td_memory_begin(ledger: u64, operation: &mut Operation) -> u64;
    fn td_memory_end(operation: u64) -> bool;
    fn td_memory_reserve(
        operation: &Operation,
        lease: &mut u64,
        text: *mut u8,
        text_len: usize,
    ) -> u64;
    fn td_memory_retain(
        ledger: u64,
        bytes: u64,
        lease: &mut u64,
        text: *mut u8,
        text_len: usize,
    ) -> u64;
    fn td_memory_resize(lease: u64, bytes: u64, text: *mut u8, text_len: usize) -> u64;
    fn td_memory_release(lease: u64) -> bool;
    fn td_memory_trim();
    fn blood_last_trap_code() -> i32;
}

/// Return the pages this process freed. Only glibc keeps them.
pub fn release_process_allocator_memory_v1() {
    // SAFETY: the call takes no arguments.
    unsafe { td_memory_trim() }
}

/// Blood's refusal. No charge changed.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
#[error("{0}")]
pub struct ResidentMemoryRefusedV1(String);

fn admitted(call: impl FnOnce(*mut u8, usize) -> u64) -> Result<(), ResidentMemoryRefusedV1> {
    let mut text = [0; 256];
    let length = call(text.as_mut_ptr(), text.len());
    // SAFETY: this is the first Blood call on this thread after `call`.
    let trap = unsafe { blood_last_trap_code() };
    match (length, trap) {
        (0, 0) => Ok(()),
        (length, 0) => Err(ResidentMemoryRefusedV1(
            String::from_utf8_lossy(&text[..text.len().min(length as usize)]).into_owned(),
        )),
        _ => Err(ResidentMemoryRefusedV1(format!(
            "resident-memory ledger failed: status=0 trap={trap}"
        ))),
    }
}

fn report_drop(action: &str, done: bool) {
    if !done {
        telemetry::error("resident_memory", format_args!("{action} failed"));
    }
}

/// One memory ledger. The process's own is static and never closes.
#[derive(Debug)]
pub struct ProcessResidentMemoryV1(u64);

impl ProcessResidentMemoryV1 {
    /// The ledger that every engine of this process charges.
    pub fn process() -> &'static Arc<Self> {
        static PROCESS: OnceLock<Arc<ProcessResidentMemoryV1>> = OnceLock::new();
        // SAFETY: scalar call. Handle zero refuses every request.
        PROCESS.get_or_init(|| Arc::new(Self(unsafe { td_memory_process() })))
    }

    /// A ledger apart from the process's.
    pub fn new(limit: NonZeroU64) -> Self {
        // SAFETY: scalar call. Handle zero refuses every request.
        Self(unsafe { td_memory_open(limit.get()) })
    }

    pub fn limit_bytes(&self) -> u64 {
        // SAFETY: self keeps the ledger open.
        unsafe { td_memory_limit(self.0) }
    }

    pub fn used_bytes(&self) -> u64 {
        // SAFETY: self keeps the ledger open.
        unsafe { td_memory_used(self.0) }
    }

    pub fn begin_operation(self: &Arc<Self>) -> ResidentMemoryOperationV1 {
        let mut operation = Operation::default();
        // SAFETY: Blood writes the flat record during the call.
        let handle = unsafe { td_memory_begin(self.0, &mut operation) };
        ResidentMemoryOperationV1(Arc::new(OpenOperation {
            handle,
            operation,
            _ledger: Arc::clone(self),
        }))
    }

    /// Charge a published generation until the reservation drops.
    pub fn retain(
        self: &Arc<Self>,
        bytes: NonZeroU64,
    ) -> Result<ResidentMemoryReservationV1, ResidentMemoryRefusedV1> {
        let _span = telemetry::span("runtime_core.resident.reserve");
        let mut lease = 0;
        // SAFETY: the lease and the text are exclusive for this call.
        admitted(|text, len| unsafe {
            td_memory_retain(self.0, bytes.get(), &mut lease, text, len)
        })?;
        Ok(ResidentMemoryReservationV1(lease))
    }
}

impl Drop for ProcessResidentMemoryV1 {
    fn drop(&mut self) {
        // SAFETY: the last owner retires the handle. Blood reservations keep
        // the storage they still need.
        report_drop("close", unsafe { td_memory_close(self.0) });
    }
}

#[derive(Debug)]
struct OpenOperation {
    handle: u64,
    operation: Operation,
    _ledger: Arc<ProcessResidentMemoryV1>,
}

impl Drop for OpenOperation {
    fn drop(&mut self) {
        // SAFETY: this guard uniquely owns the operation.
        report_drop("end", unsafe { td_memory_end(self.handle) });
    }
}

#[derive(Clone, Debug)]
pub struct ResidentMemoryOperationV1(Arc<OpenOperation>);

impl ResidentMemoryOperationV1 {
    /// A reservation that holds nothing until it is resized.
    pub fn reserve(&self) -> Result<ResidentMemoryReservationV1, ResidentMemoryRefusedV1> {
        let mut lease = 0;
        // SAFETY: the lease and the text are exclusive for this call.
        admitted(|text, len| unsafe {
            td_memory_reserve(&self.0.operation, &mut lease, text, len)
        })?;
        Ok(ResidentMemoryReservationV1(lease))
    }
}

#[derive(Debug)]
pub struct ResidentMemoryReservationV1(u64);

impl ResidentMemoryReservationV1 {
    /// State the complete size. Only growth can be refused.
    pub fn resize(&mut self, bytes: u64) -> Result<(), ResidentMemoryRefusedV1> {
        // SAFETY: the lease is exclusive and the text outlives the call.
        admitted(|text, len| unsafe { td_memory_resize(self.0, bytes, text, len) })
    }
}

impl Drop for ResidentMemoryReservationV1 {
    fn drop(&mut self) {
        // SAFETY: this guard uniquely owns the reservation.
        report_drop("release", unsafe { td_memory_release(self.0) });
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
        let unwind = catch_unwind(AssertUnwindSafe(|| {
            let mut lease = operation.reserve().unwrap();
            lease.resize(16).unwrap();
            assert_eq!(
                lease.resize(17).unwrap_err().to_string(),
                "resident-memory admission denied: used=16 requested=1 limit=16"
            );
            assert_eq!(ledger.used_bytes(), 16);
            panic!("release during unwind");
        }));
        assert_eq!(
            unwind.unwrap_err().downcast_ref::<&str>(),
            Some(&"release during unwind")
        );
        assert_eq!(ledger.used_bytes(), 0);
    }

    #[test]
    fn the_process_has_one_ledger_and_samples_its_own_memory() {
        let first = ProcessResidentMemoryV1::process();
        let second = std::thread::spawn(ProcessResidentMemoryV1::process);
        assert!(Arc::ptr_eq(first, second.join().unwrap()));
        assert!(first.limit_bytes() > 0);
        let operation = first.begin_operation();
        let mut lease = operation.reserve().unwrap();
        lease.resize(1).unwrap();
        assert_eq!(first.used_bytes(), 1);
        // The floor exempts small work, so this needs a measured refusal.
        let error = lease.resize(first.limit_bytes()).unwrap_err().to_string();
        assert!(error.starts_with("resident-memory admission"), "{error}");
        lease.resize(0).unwrap();
        assert_eq!(first.used_bytes(), 0);
    }
}
