//! Typed materialization of Blood's chunk plan.
//!
//! Blood owns member grouping, structural splits, fallback windows, preamble
//! and gap placement, signatures, whitespace folding, parent binding, symbol
//! spans and canonical order. Rust lends the canonical inputs, validates the
//! planned pieces and mints the typed identities.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

use tracedecay_domain::{CodeSearchChunkGrainV1, CodeSearchChunkId, SourceSpan};

use super::{ChunkingFailureV1, PendingChunk, SymbolRow};
use crate::extract::ExtractionCancellation;

#[repr(C)]
struct PlannedPiece {
    symbol: u64,
    start: u64,
    end: u64,
    parent: u64,
    grain: u32,
    split_len: u32,
    split: [u32; 3],
}

#[repr(C)]
struct ChunkPlace {
    start: u64,
    end: u64,
    grain: u64,
    id: *const u8,
    id_len: usize,
}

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
        published: *mut u64,
        published_len: usize,
        context: usize,
        check: usize,
        emit: usize,
    ) -> u32;
    fn td_order_chunks(
        places: *const ChunkPlace,
        places_len: usize,
        order: *mut usize,
        order_len: usize,
        context: usize,
        check: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// Blood's grain codes, in canonical grain order.
const GRAINS: [(u32, CodeSearchChunkGrainV1); 5] = [
    (1, CodeSearchChunkGrainV1::SymbolSignature),
    (2, CodeSearchChunkGrainV1::SymbolBody),
    (3, CodeSearchChunkGrainV1::SymbolMember),
    (4, CodeSearchChunkGrainV1::FilePreamble),
    (5, CodeSearchChunkGrainV1::FileWindow),
];

/// The pieces of one file and the span each symbol publishes, by symbol row.
pub(super) struct ChunkPlan {
    pub(super) pieces: Vec<PendingChunk>,
    pub(super) published: Vec<SourceSpan>,
}

/// The job's cancellation as one Blood call sees it.
struct Poll<'a> {
    control: &'a dyn ExtractionCancellation,
    failure: Option<ChunkingFailureV1>,
}

impl<'a> Poll<'a> {
    fn new(control: &'a dyn ExtractionCancellation) -> Self {
        Self {
            control,
            failure: None,
        }
    }

    /// Unwinding must not cross Blood frames. Keep the first typed failure
    /// and tell Blood to stop.
    fn guard(
        &mut self,
        run: impl FnOnce(&dyn ExtractionCancellation) -> Result<(), ChunkingFailureV1>,
    ) -> u32 {
        let control = self.control;
        let outcome = catch_unwind(AssertUnwindSafe(|| run(control))).unwrap_or_else(|_| {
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

    fn check(&mut self) -> u32 {
        self.guard(|control| {
            if control.is_cancelled() {
                Err(ChunkingFailureV1::Cancelled)
            } else {
                Ok(())
            }
        })
    }

    /// The callback's own failure outranks the status Blood reports for it.
    fn finish(self, operation: &str, status: u32, trap: i32) -> Result<(), ChunkingFailureV1> {
        if let Some(error) = self.failure {
            return Err(error);
        }
        if trap != 0 {
            return Err(contract(format!("Blood {operation} trapped ({trap})")));
        }
        match status {
            1 => Ok(()),
            2 => Err(ChunkingFailureV1::Cancelled),
            status => Err(contract(format!(
                "Blood {operation} refused input (status {status})"
            ))),
        }
    }
}

struct Pieces<'a> {
    source: &'a str,
    symbol_count: usize,
    pending: Vec<PendingChunk>,
}

struct Sink<'a> {
    poll: Poll<'a>,
    pieces: Pieces<'a>,
}

impl Pieces<'_> {
    fn accept(
        &mut self,
        rows: &[PlannedPiece],
        control: &dyn ExtractionCancellation,
    ) -> Result<(), ChunkingFailureV1> {
        self.pending
            .try_reserve_exact(rows.len())
            .map_err(|error| contract(format!("chunk plan allocation was refused: {error}")))?;
        for (index, row) in rows.iter().enumerate() {
            if index.is_multiple_of(64) && control.is_cancelled() {
                return Err(ChunkingFailureV1::Cancelled);
            }
            let piece = self.piece(rows, row)?;
            self.pending.push(piece);
        }
        Ok(())
    }

    fn piece(
        &self,
        rows: &[PlannedPiece],
        row: &PlannedPiece,
    ) -> Result<PendingChunk, ChunkingFailureV1> {
        let grain = grain(row.grain)?;
        let symbol = ordinal(row.symbol, self.symbol_count)
            .ok_or_else(|| contract("chunk planner emitted an unknown symbol ordinal"))?;
        if is_symbol_grain(grain) != symbol.is_some() {
            return Err(contract(
                "chunk planner emitted inconsistent grain and symbol ordinal",
            ));
        }
        let parent = ordinal(row.parent, rows.len())
            .ok_or_else(|| contract("chunk planner emitted an unknown parent piece"))?;
        let parent_allowed = match parent {
            Some(parent) => {
                symbol.is_some()
                    && matches!(
                        self::grain(rows[parent].grain)?,
                        CodeSearchChunkGrainV1::SymbolBody | CodeSearchChunkGrainV1::SymbolMember
                    )
            }
            None => grain != CodeSearchChunkGrainV1::SymbolSignature,
        };
        if !parent_allowed {
            return Err(contract("chunk planner emitted an invalid parent piece"));
        }
        if row.start >= row.end
            || row.end > self.source.len() as u64
            || !self.source.is_char_boundary(row.start as usize)
            || !self.source.is_char_boundary(row.end as usize)
        {
            return Err(contract(
                "chunk planner emitted an invalid UTF-8 source span",
            ));
        }
        let split_path = row
            .split
            .get(..row.split_len as usize)
            .ok_or_else(|| contract("chunk planner emitted an invalid split path"))?
            .to_vec();
        Ok(PendingChunk {
            grain,
            symbol,
            parent,
            split_path,
            span: SourceSpan {
                start_byte: row.start,
                end_byte: row.end,
            },
        })
    }
}

fn contract(message: impl Into<String>) -> ChunkingFailureV1 {
    ChunkingFailureV1::Contract(message.into())
}

fn grain(code: u32) -> Result<CodeSearchChunkGrainV1, ChunkingFailureV1> {
    GRAINS
        .iter()
        .find_map(|(known, grain)| (*known == code).then_some(*grain))
        .ok_or_else(|| contract("chunk planner emitted an unknown grain"))
}

fn is_symbol_grain(grain: CodeSearchChunkGrainV1) -> bool {
    matches!(
        grain,
        CodeSearchChunkGrainV1::SymbolSignature
            | CodeSearchChunkGrainV1::SymbolBody
            | CodeSearchChunkGrainV1::SymbolMember
    )
}

/// `Some(None)` is an absent ordinal; `None` is one outside `count`.
fn ordinal(value: u64, count: usize) -> Option<Option<usize>> {
    if value == u64::MAX {
        return Some(None);
    }
    usize::try_from(value)
        .ok()
        .filter(|value| *value < count)
        .map(Some)
}

unsafe extern "C" fn check_plan(context: usize) -> u32 {
    // SAFETY: Blood serializes callbacks over the sink borrowed by `plan`.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    sink.poll.check()
}

unsafe extern "C" fn check_order(context: usize) -> u32 {
    // SAFETY: Blood serializes callbacks over the poll borrowed by
    // `canonical_order`.
    let poll = unsafe { &mut *(context as *mut Poll<'_>) };
    poll.check()
}

unsafe extern "C" fn emit(context: usize, rows: *const PlannedPiece, rows_len: usize) -> u32 {
    // SAFETY: Blood serializes callbacks over the sink borrowed by `plan`.
    let Sink { poll, pieces } = unsafe { &mut *(context as *mut Sink<'_>) };
    poll.guard(|control| {
        if rows_len == 0 {
            return Ok(());
        }
        if rows.is_null() || !rows.is_aligned() {
            return Err(contract("chunk planner emitted an invalid piece table"));
        }
        // SAFETY: Blood lends `rows_len` initialized rows for the duration of
        // this synchronous callback.
        pieces.accept(unsafe { slice::from_raw_parts(rows, rows_len) }, control)
    })
}

/// Lend canonical inputs to Blood and materialize the planned pieces.
pub(super) fn plan(
    source: &str,
    lines: &[u64],
    symbols: &[SymbolRow],
    stable_member_spans: bool,
    cancellation: &dyn ExtractionCancellation,
) -> Result<ChunkPlan, ChunkingFailureV1> {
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
    let mut published = vec![0_u64; spans.len()];
    let mut sink = Sink {
        poll: Poll::new(cancellation),
        pieces: Pieces {
            source,
            symbol_count: symbols.len(),
            pending: Vec::new(),
        },
    };
    // SAFETY: the parsed prefix, line table, spans, parents and the disjoint
    // published-span output outlive this synchronous call. Blood retains no
    // pointers, and both callbacks match the exported signatures.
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
            published.as_mut_ptr(),
            published.len(),
            &mut sink as *mut Sink<'_> as usize,
            check_plan as *const () as usize,
            emit as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    sink.poll.finish("chunk planner", status, trap)?;

    Ok(ChunkPlan {
        pieces: sink.pieces.pending,
        published: published
            .as_chunks::<2>()
            .0
            .iter()
            .map(|span| SourceSpan {
                start_byte: span[0],
                end_byte: span[1],
            })
            .collect(),
    })
}

/// The canonical position of every piece once its ID is minted: each entry
/// names the planned piece that belongs there.
pub(super) fn canonical_order(
    pieces: &[PendingChunk],
    ids: &[CodeSearchChunkId],
    cancellation: &dyn ExtractionCancellation,
) -> Result<Vec<usize>, ChunkingFailureV1> {
    if pieces.len() != ids.len() {
        return Err(contract("chunk ordering needs one ID for each piece"));
    }
    let places = pieces
        .iter()
        .zip(ids)
        .enumerate()
        .map(|(index, (piece, id))| {
            if index.is_multiple_of(1024) && cancellation.is_cancelled() {
                return Err(ChunkingFailureV1::Cancelled);
            }
            let grain = GRAINS
                .iter()
                .find_map(|(code, grain)| (*grain == piece.grain).then_some(*code))
                .ok_or_else(|| contract("chunk ordering met an unknown grain"))?;
            let id = id.as_str();
            Ok(ChunkPlace {
                start: piece.span.start_byte,
                end: piece.span.end_byte,
                grain: u64::from(grain),
                id: id.as_ptr(),
                id_len: id.len(),
            })
        })
        .collect::<Result<Vec<_>, ChunkingFailureV1>>()?;
    let mut order = vec![usize::MAX; places.len()];
    let mut poll = Poll::new(cancellation);
    // SAFETY: the rows, the ID text they borrow, the output and the poll
    // outlive this synchronous call. Blood retains no pointers, and the
    // callback matches the exported signature.
    let (status, trap) = unsafe {
        let status = td_order_chunks(
            places.as_ptr(),
            places.len(),
            order.as_mut_ptr(),
            order.len(),
            &mut poll as *mut Poll<'_> as usize,
            check_order as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    poll.finish("chunk ordering", status, trap)?;
    Ok(order)
}
