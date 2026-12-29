//! Blood-owned parsed-prefix and line-start planning.

use tracedecay_domain::SourceSpan;

use super::ChunkingFailureV1;

unsafe extern "C" {
    fn td_parsed_prefix_end(
        source_len: u64,
        parsed: *const u64,
        parsed_len: usize,
        stopped: *const u64,
        stopped_len: usize,
        output: *mut u64,
        output_len: usize,
    ) -> u32;
    fn td_line_start_count(
        source: *const u8,
        source_len: usize,
        output: *mut u64,
        output_len: usize,
    ) -> u32;
    fn td_line_starts(
        source: *const u8,
        source_len: usize,
        output: *mut u64,
        output_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

fn contract(message: impl Into<String>) -> ChunkingFailureV1 {
    ChunkingFailureV1::Contract(message.into())
}

fn checked(operation: &str, status: u32, trap: i32) -> Result<(), ChunkingFailureV1> {
    if trap != 0 {
        return Err(contract(format!("Blood {operation} trapped ({trap})")));
    }
    if status != 1 {
        return Err(contract(format!(
            "Blood {operation} refused input (status {status})"
        )));
    }
    Ok(())
}

fn reserve_pairs(range_count: usize, operation: &str) -> Result<Vec<u64>, ChunkingFailureV1> {
    let words = range_count
        .checked_mul(2)
        .ok_or_else(|| contract(format!("{operation} range count overflowed")))?;
    let mut output = Vec::new();
    output
        .try_reserve_exact(words)
        .map_err(|error| contract(format!("{operation} range allocation was refused: {error}")))?;
    Ok(output)
}

pub(super) fn parsed_prefix_end(
    source_len: u64,
    parsed_ranges: &[SourceSpan],
    error_ranges: &[SourceSpan],
    unsupported_ranges: &[SourceSpan],
) -> Result<u64, ChunkingFailureV1> {
    let mut parsed = reserve_pairs(parsed_ranges.len(), "parsed prefix")?;
    for range in parsed_ranges {
        parsed.extend([range.start_byte, range.end_byte]);
    }
    let stopped_count = error_ranges
        .len()
        .checked_add(unsupported_ranges.len())
        .ok_or_else(|| contract("parsed prefix stopped range count overflowed"))?;
    let mut stopped = reserve_pairs(stopped_count, "parsed prefix")?;
    for range in error_ranges.iter().chain(unsupported_ranges) {
        stopped.extend([range.start_byte, range.end_byte]);
    }

    let mut end = 0u64;
    // SAFETY: all slices remain live and disjoint for this synchronous call.
    let status = unsafe {
        td_parsed_prefix_end(
            source_len,
            parsed.as_ptr(),
            parsed.len(),
            stopped.as_ptr(),
            stopped.len(),
            &mut end,
            1,
        )
    };
    // SAFETY: reads the trap status for the export that just returned.
    let trap = unsafe { blood_last_trap_code() };
    checked("parsed prefix", status, trap)?;
    Ok(end)
}

pub(super) fn line_offsets(bytes: &[u8]) -> Result<Vec<u64>, ChunkingFailureV1> {
    let mut count = 0u64;
    // SAFETY: both inputs remain live for this synchronous call.
    let status = unsafe { td_line_start_count(bytes.as_ptr(), bytes.len(), &mut count, 1) };
    // SAFETY: reads the trap status for the export that just returned.
    let trap = unsafe { blood_last_trap_code() };
    checked("line start count", status, trap)?;

    let count = usize::try_from(count).map_err(|error| {
        contract(format!(
            "Blood line start count exceeded host usize: {error}"
        ))
    })?;
    let maximum = bytes
        .len()
        .checked_add(1)
        .ok_or_else(|| contract("Blood line start count bound overflowed"))?;
    if count == 0 || count > maximum {
        return Err(contract(format!(
            "Blood line start count {count} exceeded source bound {maximum}"
        )));
    }

    let mut offsets = Vec::new();
    offsets
        .try_reserve_exact(count)
        .map_err(|error| contract(format!("Blood line start allocation was refused: {error}")))?;
    offsets.resize(count, 0);
    // SAFETY: both slices remain live for this synchronous call.
    let status = unsafe {
        td_line_starts(
            bytes.as_ptr(),
            bytes.len(),
            offsets.as_mut_ptr(),
            offsets.len(),
        )
    };
    // SAFETY: reads the trap status for the export that just returned.
    let trap = unsafe { blood_last_trap_code() };
    checked("line starts", status, trap)?;
    Ok(offsets)
}
