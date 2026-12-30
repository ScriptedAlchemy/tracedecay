//! File-operation spans for language parse and extract.
//!
//! Spans stay at one file per measurement. Individual AST nodes are never
//! timed.

use tracedecay_domain::telemetry;

/// Time one file parse.
#[inline]
pub(crate) fn measure_parse_file<T>(f: impl FnOnce() -> T) -> T {
    let _span = telemetry::span("code_extraction.parse_file");
    f()
}

/// Time one file extract.
#[inline]
pub(crate) fn measure_extract_file<T>(f: impl FnOnce() -> T) -> T {
    let _span = telemetry::span("code_extraction.traverse_file");
    f()
}

/// Time grammar acquisition and language-specific source prep (masking).
#[inline]
pub(crate) fn measure_language<T>(f: impl FnOnce() -> T) -> T {
    let _span = telemetry::span("code_extraction.language");
    f()
}

/// Time one file-level AST walk. Per-node visitors stay unmeasured.
#[inline]
pub(crate) fn measure_query<T>(f: impl FnOnce() -> T) -> T {
    let _span = telemetry::span("code_extraction.query");
    f()
}
