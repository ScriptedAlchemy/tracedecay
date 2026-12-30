//! Process telemetry shared by the native crates.
//!
//! `TRACEDECAY_SPAN_TIMINGS=1` logs span closes and trace events to stderr.
//! Errors are always logged. Blood owns the switch, the sampler, the clock, the
//! totals and the log lines. Names must be literals so callers cannot create
//! path- or generation-shaped cardinality.

use std::fmt::Arguments;
use std::io::Write as _;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

#[repr(C)]
#[derive(Default)]
struct SpanTotals {
    closed: u64,
    busy: u64,
    longest: u64,
}

unsafe extern "C" {
    fn td_telemetry_open(
        setting: *const u8,
        setting_len: usize,
        handle: *mut u64,
        handle_len: usize,
    ) -> u32;
    fn td_telemetry_sample(handle: u64) -> u32;
    fn td_telemetry_now() -> u64;
    fn td_telemetry_close(
        handle: u64,
        name: *const u8,
        name_len: usize,
        nanos: u64,
        totals: *mut SpanTotals,
    ) -> u32;
    fn td_telemetry_report(
        name: *const u8,
        name_len: usize,
        nanos: u64,
        totals: *const SpanTotals,
        sampled: bool,
    ) -> u32;
    fn td_telemetry_event(
        failed: bool,
        name: *const u8,
        name_len: usize,
        message: *const u8,
        message_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// The Blood handle admits one caller at a time. `None` leaves timings off.
static TELEMETRY: LazyLock<Option<Mutex<u64>>> = LazyLock::new(open);

fn open() -> Option<Mutex<u64>> {
    let setting = std::env::var_os("TRACEDECAY_SPAN_TIMINGS").unwrap_or_default();
    let setting = setting.as_encoded_bytes();
    let mut handle = 0;
    // SAFETY: the setting and the output word both outlive the call.
    let (status, trap) = unsafe {
        let status = td_telemetry_open(setting.as_ptr(), setting.len(), &mut handle, 1);
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Some(Mutex::new(handle)),
        (2, 0) => None,
        _ => {
            report_refusal("telemetry", format_args!("span timings stay off"), trap);
            None
        }
    }
}

fn enter(telemetry: &Mutex<u64>) -> MutexGuard<'_, u64> {
    telemetry.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Blood could not log this, so Rust writes it. A closed stderr leaves nowhere
/// to report and must not fail the caller.
fn report_refusal(name: &str, message: Arguments<'_>, trap: i32) {
    let _ = writeln!(
        std::io::stderr().lock(),
        "ERROR {name}: {message} (telemetry refused, trap {trap})"
    );
}

/// An open span. Dropping it records the close, including on early return and
/// unwind.
#[must_use = "dropping the span closes it"]
pub struct Span {
    telemetry: &'static Mutex<u64>,
    name: &'static str,
    sampled: bool,
    started: u64,
}

impl Span {
    fn start(telemetry: &'static Mutex<u64>, name: &'static str, sampled: bool) -> Self {
        Self {
            telemetry,
            name,
            sampled,
            // SAFETY: the call takes no arguments and only reads the clock.
            started: unsafe { td_telemetry_now() },
        }
    }
}

impl Drop for Span {
    fn drop(&mut self) {
        // SAFETY: the call takes no arguments and only reads the clock.
        let nanos = unsafe { td_telemetry_now() }.saturating_sub(self.started);
        let mut totals = SpanTotals::default();
        let (status, trap) = {
            let handle = enter(self.telemetry);
            // SAFETY: the lock serializes the handle. The name and the
            // exclusive totals outlive the call.
            unsafe {
                let status = td_telemetry_close(
                    *handle,
                    self.name.as_ptr(),
                    self.name.len(),
                    nanos,
                    &mut totals,
                );
                (status, blood_last_trap_code())
            }
        };
        if (status, trap) != (1, 0) {
            report_refusal(self.name, format_args!("span close not recorded"), trap);
            return;
        }
        // SAFETY: the name and the totals outlive the call.
        let (status, trap) = unsafe {
            let status = td_telemetry_report(
                self.name.as_ptr(),
                self.name.len(),
                nanos,
                &totals,
                self.sampled,
            );
            (status, blood_last_trap_code())
        };
        if (status, trap) != (1, 0) {
            report_refusal(self.name, format_args!("span close not logged"), trap);
        }
    }
}

/// Open a span that closes when the guard drops. With timings off this takes no
/// lock and reads no clock.
#[inline]
#[must_use = "dropping the span closes it"]
pub fn span(name: &'static str) -> Option<Span> {
    TELEMETRY
        .as_ref()
        .map(|telemetry| Span::start(telemetry, name, false))
}

/// Open a span if Blood picks this pass of a hot loop.
#[inline]
#[must_use = "dropping the span closes it"]
pub fn sampled(name: &'static str) -> Option<Span> {
    let telemetry = TELEMETRY.as_ref()?;
    let (decision, trap) = {
        let handle = enter(telemetry);
        // SAFETY: the lock serializes the handle.
        unsafe {
            let decision = td_telemetry_sample(*handle);
            (decision, blood_last_trap_code())
        }
    };
    match (decision, trap) {
        (1, 0) => Some(Span::start(telemetry, name, true)),
        (2, 0) => None,
        _ => {
            report_refusal(name, format_args!("hot loop not sampled"), trap);
            None
        }
    }
}

fn event(failed: bool, name: &'static str, value: Arguments<'_>) {
    let message = value.to_string();
    // SAFETY: the name and the message outlive the call.
    let (status, trap) = unsafe {
        let status = td_telemetry_event(
            failed,
            name.as_ptr(),
            name.len(),
            message.as_ptr(),
            message.len(),
        );
        (status, blood_last_trap_code())
    };
    if (status, trap) != (1, 0) {
        report_refusal(name, format_args!("{message}"), trap);
    }
}

/// Log a trace event. The value is formatted only while timings are on.
#[inline]
pub fn trace(name: &'static str, value: Arguments<'_>) {
    if TELEMETRY.is_some() {
        event(false, name, value);
    }
}

/// Log an error whether or not timings are on.
pub fn error(name: &'static str, value: Arguments<'_>) {
    event(true, name, value);
}
