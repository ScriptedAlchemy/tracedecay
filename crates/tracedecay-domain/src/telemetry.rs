//! Process telemetry shared by the native crates.
//!
//! `TRACEDECAY_SPAN_TIMINGS=1` logs span closes to stderr. Blood owns the
//! switch, the clock, the totals and the log lines. Names must be literals so
//! callers cannot create path- or generation-shaped cardinality.

use std::fmt::Arguments;
use std::io::Write as _;
use std::sync::LazyLock;

unsafe extern "C" {
    fn td_telemetry_open(
        setting: *const u8,
        setting_len: usize,
        handle: *mut u64,
        handle_len: usize,
    ) -> u32;
    fn td_telemetry_now() -> u64;
    fn td_telemetry_close(
        handle: u64,
        name: *const u8,
        name_len: usize,
        started: u64,
        sampled: bool,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// Blood shares a process-wide handle. `None` leaves timings off.
static TELEMETRY: LazyLock<Option<u64>> = LazyLock::new(open);

/// The shared handle for spans that Blood starts itself, or 0 without timings.
pub fn handle() -> u64 {
    TELEMETRY.unwrap_or_default()
}

fn open() -> Option<u64> {
    let setting = std::env::var_os("TRACEDECAY_SPAN_TIMINGS").unwrap_or_default();
    let setting = setting.as_encoded_bytes();
    let mut handle = 0;
    // SAFETY: the setting and the output word both outlive the call.
    let (status, trap) = unsafe {
        let status = td_telemetry_open(setting.as_ptr(), setting.len(), &mut handle, 1);
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Some(handle),
        (2, 0) => None,
        _ => {
            report_refusal("telemetry", format_args!("span timings stay off"), trap);
            None
        }
    }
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
    telemetry: u64,
    name: &'static str,
    started: u64,
}

impl Span {
    fn start(telemetry: u64, name: &'static str) -> Self {
        Self {
            telemetry,
            name,
            // SAFETY: the call takes no arguments and only reads the clock.
            started: unsafe { td_telemetry_now() },
        }
    }
}

impl Drop for Span {
    fn drop(&mut self) {
        // SAFETY: the name and shared handle are valid for the process lifetime.
        let (status, trap) = unsafe {
            let status = td_telemetry_close(
                self.telemetry,
                self.name.as_ptr(),
                self.name.len(),
                self.started,
                false,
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
    TELEMETRY.map(|telemetry| Span::start(telemetry, name))
}
