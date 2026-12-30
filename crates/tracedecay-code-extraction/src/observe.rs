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

/// Time file-level graph emit / canonicalize. Not a per-token emit.
#[inline]
pub(crate) fn measure_emit<T>(f: impl FnOnce() -> T) -> T {
    let _span = telemetry::span("code_extraction.emit");
    f()
}

/// Time the one-time grammar table construction (every enabled tier's
/// tree-sitter `Language` conversion). This serial cost is paid once per
/// process by whichever worker first touches the table; without its own
/// span it hides inside one outlier `code_extraction.language` sample.
#[inline]
pub(crate) fn measure_grammar_table_init<T>(f: impl FnOnce() -> T) -> T {
    let _span = telemetry::span("code_extraction.grammar_table_init");
    f()
}

/// Time the post-parse changed-range collection and extraction-range
/// expansion (bounded tree walks that scope incremental re-extraction).
/// Runs once per edit batch, never per node.
#[inline]
pub(crate) fn measure_change_ranges<T>(f: impl FnOnce() -> T) -> T {
    let _span = telemetry::span("code_extraction.change_ranges");
    f()
}
