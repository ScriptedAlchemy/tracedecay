//! Lend a file's declarations to Blood, which decides the source each one shows.

use std::panic::{AssertUnwindSafe, catch_unwind};

use tracedecay_domain::SourceSpan;

use super::{ChunkingFailureV1, SymbolRow};
use crate::ReportText;
use crate::lineage::LineageSymbolRecordV1;
use crate::production::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, checkpoint};

#[repr(C)]
struct SpanSymbol {
    start: u64,
    end: u64,
    parent: usize,
    occurrence: ReportText,
}

unsafe extern "C" {
    fn td_symbol_spans(
        source: *const u8,
        source_len: usize,
        lines: *const u64,
        lines_len: usize,
        symbols: *const SpanSymbol,
        symbols_len: usize,
        stable_members: bool,
        context: usize,
        check: usize,
        published: *mut SourceSpan,
        published_words: usize,
        order: *mut usize,
        order_len: usize,
    ) -> u32;
    fn td_line_start_count(source: *const u8, len: usize, output: *mut u64, words: usize) -> u32;
    fn td_line_starts(source: *const u8, len: usize, output: *mut u64, output_len: usize) -> u32;
    fn blood_last_trap_code() -> i32;
}

// Blood writes each span as its start and end words.
const _: () = assert!(
    size_of::<SourceSpan>() == 16
        && std::mem::offset_of!(SourceSpan, start_byte) == 0
        && std::mem::offset_of!(SourceSpan, end_byte) == 8
);

fn refused(operation: &str, status: u32, trap: i32) -> ChunkingFailureV1 {
    ChunkingFailureV1::Contract(format!(
        "Blood {operation} failed (status {status}, trap {trap})"
    ))
}

/// The byte where each line starts.
pub(super) fn line_offsets(source: &str) -> Result<Vec<u64>, ChunkingFailureV1> {
    let mut count = 0;
    // SAFETY: Blood borrows the source and writes one word during this call.
    let (status, trap) = unsafe {
        let status = td_line_start_count(source.as_ptr(), source.len(), &mut count, 1);
        (status, blood_last_trap_code())
    };
    let count = usize::try_from(count)
        .ok()
        .filter(|&count| (status, trap) == (1, 0) && count > 0 && count <= source.len() + 1)
        .ok_or_else(|| refused("line start count", status, trap))?;
    let mut offsets = vec![0; count];
    // SAFETY: both slices remain live and disjoint for this call.
    let (status, trap) = unsafe {
        let status = td_line_starts(
            source.as_ptr(),
            source.len(),
            offsets.as_mut_ptr(),
            offsets.len(),
        );
        (status, blood_last_trap_code())
    };
    if (status, trap) != (1, 0) {
        return Err(refused("line starts", status, trap));
    }
    Ok(offsets)
}

struct Host<'a> {
    control: &'a dyn CodeIndexExecutionControlV1,
    failure: Option<CodeIndexProductionErrorV1>,
}

unsafe extern "C" fn check(context: usize) -> u32 {
    // SAFETY: Blood serializes these calls over the live host.
    let host = unsafe { &mut *(context as *mut Host<'_>) };
    host.failure = catch_unwind(AssertUnwindSafe(|| checkpoint(host.control)))
        .unwrap_or_else(|_| Err(ChunkingFailureV1::Contract("span check panicked".into()).into()))
        .err();
    u32::from(host.failure.is_none())
}

/// The file's symbols with their published spans, ordered by occurrence.
pub(super) fn published_symbols(
    source: &str,
    lines: &[u64],
    rows: &[SymbolRow],
    stable_members: bool,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<Vec<LineageSymbolRecordV1>, CodeIndexProductionErrorV1> {
    let symbols = rows
        .iter()
        .map(|row| SpanSymbol {
            start: row.span.start_byte,
            end: row.span.end_byte,
            parent: row.parent.unwrap_or(usize::MAX),
            occurrence: row.occurrence.as_str().into(),
        })
        .collect::<Vec<_>>();
    let mut published = vec![
        SourceSpan {
            start_byte: 0,
            end_byte: 0
        };
        rows.len()
    ];
    let mut order = vec![usize::MAX; rows.len()];
    let mut host = Host {
        control,
        failure: None,
    };
    // SAFETY: every slice and the borrowed text outlive this synchronous call,
    // the outputs are disjoint, and Blood retains no pointer.
    let (status, trap) = unsafe {
        let status = td_symbol_spans(
            source.as_ptr(),
            source.len(),
            lines.as_ptr(),
            lines.len(),
            symbols.as_ptr(),
            symbols.len(),
            stable_members,
            std::ptr::from_mut(&mut host) as usize,
            check as *const () as usize,
            published.as_mut_ptr(),
            2 * published.len(),
            order.as_mut_ptr(),
            order.len(),
        );
        (status, blood_last_trap_code())
    };
    if let Some(error) = host.failure {
        return Err(error);
    }
    if (status, trap) != (1, 0) {
        return Err(refused("symbol spans", status, trap).into());
    }
    order
        .into_iter()
        .map(|index| {
            let (row, span) = rows.get(index).zip(published.get(index).copied())?;
            source
                .get(span.start_byte as usize..span.end_byte as usize)
                .filter(|text| !text.is_empty())?;
            Some(row.record(span))
        })
        .collect::<Option<_>>()
        .ok_or_else(|| ChunkingFailureV1::Contract("invalid Blood symbol spans".into()).into())
}
