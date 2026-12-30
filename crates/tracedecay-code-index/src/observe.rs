//! Sampled hot-loop spans and state events for the code-index kernel.
//!
//! Timing is file-operation granularity: per-node work is never measured.
//! Sampling keeps a generation of thousands of files from flooding the log.

use tracedecay_domain::telemetry;

/// Measure one fixed-rate sample from a hot file loop.
macro_rules! measure_hot_loop {
    ($label:literal, $work:expr) => {{
        let _span = tracedecay_domain::telemetry::sampled($label);
        $work
    }};
}

pub(crate) use measure_hot_loop;

#[inline]
pub(crate) fn record_generation_state(state: &'static str) {
    telemetry::trace(
        "code_index_generation_state",
        format_args!("value={state:?}"),
    );
}

#[inline]
pub(crate) fn record_rebuild_state(state: &'static str) {
    telemetry::trace("code_index_rebuild_state", format_args!("value={state:?}"));
}
