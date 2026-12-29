//! Typed materialization of Blood's chunk-emission plan.
//!
//! Blood owns member grouping, structural splits, fallback windows, preamble
//! and gap placement, and signatures. Rust only lends the canonical inputs,
//! validates the emitted pieces, and binds parent IDs during materialization.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

use tracedecay_domain::{CodeSearchChunkGrainV1, SourceSpan};

use super::{ChunkingFailureV1, PendingChunk, SymbolRow};
use crate::extract::ExtractionCancellation;

unsafe extern "C" {
    fn td_plan_chunks(
        source: *const u8,
        source_len: usize,
        lines: *const u64,
        lines_len: usize,
        spans: *const u64,
        spans_len: usize,
        parents: *const u64,
        parents_len: usize,
        stable_member_spans: bool,
        context: usize,
        check: usize,
        emit: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

const GRAIN_SIGNATURE: u32 = 1;
const GRAIN_BODY: u32 = 2;
const GRAIN_MEMBER: u32 = 3;
const GRAIN_PREAMBLE: u32 = 4;
const GRAIN_WINDOW: u32 = 5;

struct Sink<'a> {
    source: &'a str,
    symbol_count: usize,
    control: &'a dyn ExtractionCancellation,
    pending: Vec<PendingChunk>,
    failure: Option<ChunkingFailureV1>,
}

impl Sink<'_> {
    /// Unwinding must not cross Blood frames. Keep the first typed failure
    /// and tell Blood to stop.
    fn guard(&mut self, run: impl FnOnce(&mut Self) -> Result<(), ChunkingFailureV1>) -> u32 {
        let outcome = catch_unwind(AssertUnwindSafe(|| run(&mut *self))).unwrap_or_else(|_| {
            Err(ChunkingFailureV1::Contract(
                "chunk planning callback panicked".into(),
            ))
        });
        match outcome {
            Ok(()) => 1,
            Err(error) => {
                self.failure.get_or_insert(error);
                0
            }
        }
    }

    fn accept(
        &mut self,
        grain_code: u32,
        symbol_ordinal: u64,
        split_path: *const u32,
        split_path_len: usize,
        start: u64,
        end: u64,
    ) -> Result<(), ChunkingFailureV1> {
        if self.pending.len().is_multiple_of(64) && self.control.is_cancelled() {
            return Err(ChunkingFailureV1::Cancelled);
        }
        let grain = match grain_code {
            GRAIN_SIGNATURE => CodeSearchChunkGrainV1::SymbolSignature,
            GRAIN_BODY => CodeSearchChunkGrainV1::SymbolBody,
            GRAIN_MEMBER => CodeSearchChunkGrainV1::SymbolMember,
            GRAIN_PREAMBLE => CodeSearchChunkGrainV1::FilePreamble,
            GRAIN_WINDOW => CodeSearchChunkGrainV1::FileWindow,
            _ => return Err(contract("chunk planner emitted an unknown grain")),
        };
        let symbol = if symbol_ordinal == u64::MAX {
            None
        } else {
            let index = usize::try_from(symbol_ordinal)
                .map_err(|_| contract("chunk planner emitted a non-host symbol ordinal"))?;
            if index >= self.symbol_count {
                return Err(contract("chunk planner emitted an unknown symbol ordinal"));
            }
            Some(index)
        };
        let expected_symbol = matches!(
            grain,
            CodeSearchChunkGrainV1::SymbolSignature
                | CodeSearchChunkGrainV1::SymbolBody
                | CodeSearchChunkGrainV1::SymbolMember
        );
        if expected_symbol != symbol.is_some() {
            return Err(contract(
                "chunk planner emitted inconsistent grain and symbol ordinal",
            ));
        }
        if start >= end
            || end > self.source.len() as u64
            || !self.source.is_char_boundary(start as usize)
            || !self.source.is_char_boundary(end as usize)
        {
            return Err(contract(
                "chunk planner emitted an invalid UTF-8 source span",
            ));
        }
        if split_path_len > 3
            || (split_path_len > 0 && (split_path.is_null() || !split_path.is_aligned()))
        {
            return Err(contract("chunk planner emitted an invalid split path"));
        }
        // SAFETY: Blood lends at most three initialized u32 path words for the
        // duration of this synchronous callback.
        let split_path = if split_path_len == 0 {
            Vec::new()
        } else {
            unsafe { slice::from_raw_parts(split_path, split_path_len) }.to_vec()
        };

        self.pending.push(PendingChunk {
            grain,
            symbol,
            split_path,
            span: SourceSpan {
                start_byte: start,
                end_byte: end,
            },
        });
        Ok(())
    }
}

fn contract(message: impl Into<String>) -> ChunkingFailureV1 {
    ChunkingFailureV1::Contract(message.into())
}

unsafe extern "C" fn check(context: usize) -> u32 {
    // SAFETY: Blood serializes callbacks over the sink borrowed by `plan`.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    sink.guard(|sink| {
        if sink.control.is_cancelled() {
            Err(ChunkingFailureV1::Cancelled)
        } else {
            Ok(())
        }
    })
}

unsafe extern "C" fn emit(
    context: usize,
    grain: u32,
    symbol: u64,
    split_path: *const u32,
    split_path_len: usize,
    start: u64,
    end: u64,
) -> u32 {
    // SAFETY: Blood serializes callbacks over the sink borrowed by `plan`.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    sink.guard(|sink| sink.accept(grain, symbol, split_path, split_path_len, start, end))
}

/// Lend canonical inputs to Blood and materialize the emitted pieces.
pub(super) fn plan(
    source: &str,
    lines: &[u64],
    symbols: &[SymbolRow],
    stable_member_spans: bool,
    cancellation: &dyn ExtractionCancellation,
) -> Result<Vec<PendingChunk>, ChunkingFailureV1> {
    let mut spans = Vec::with_capacity(symbols.len().saturating_mul(2));
    let mut parents = Vec::with_capacity(symbols.len());
    for (index, symbol) in symbols.iter().enumerate() {
        if index.is_multiple_of(64) && cancellation.is_cancelled() {
            return Err(ChunkingFailureV1::Cancelled);
        }
        spans.push(symbol.span.start_byte);
        spans.push(symbol.span.end_byte);
        parents.push(symbol.parent.map_or(u64::MAX, |parent| parent as u64));
    }
    let mut sink = Sink {
        source,
        symbol_count: symbols.len(),
        control: cancellation,
        pending: Vec::with_capacity(symbols.len()),
        failure: None,
    };
    // SAFETY: the parsed prefix, line table, spans and parents outlive this
    // synchronous call. Blood retains no pointers, and both callbacks match
    // the exported signatures.
    let (status, trap) = unsafe {
        let status = td_plan_chunks(
            source.as_ptr(),
            source.len(),
            lines.as_ptr(),
            lines.len(),
            spans.as_ptr(),
            spans.len(),
            parents.as_ptr(),
            parents.len(),
            stable_member_spans,
            &mut sink as *mut Sink<'_> as usize,
            check as *const () as usize,
            emit as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    if let Some(error) = sink.failure {
        return Err(error);
    }
    if trap != 0 {
        return Err(contract(format!("Blood chunk planner trapped ({trap})")));
    }
    match status {
        1 => {}
        2 => return Err(ChunkingFailureV1::Cancelled),
        status => {
            return Err(contract(format!(
                "Blood chunk planner refused input (status {status})"
            )));
        }
    }

    Ok(sink.pending)
}
