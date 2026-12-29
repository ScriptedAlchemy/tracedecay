use tracedecay_domain::{CodeSearchChunkGrainV1, MAX_CHUNK_TEXT_BYTES, SourceSpan};

use super::{ChunkingFailureV1, PendingChunk, span_is_whitespace_only};

unsafe extern "C" {
    fn td_fold_windows(
        rows: *mut u64,
        rows_len: usize,
        examined: *mut u64,
        examined_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// Blood widens abutting neighbors without changing their identity paths.
/// Rust supplies Unicode whitespace classification and validates the returned spans.
pub(super) fn attribute_whitespace_only_windows(
    source: &str,
    pending: &mut Vec<PendingChunk>,
) -> Result<(), ChunkingFailureV1> {
    let contract = |message: &str| ChunkingFailureV1::Contract(message.to_owned());
    let source_len = u64::try_from(source.len())
        .map_err(|_| contract("chunk fold source length exceeds u64"))?;
    let valid_span = |span: SourceSpan| {
        span.start_byte <= span.end_byte
            && span.end_byte <= source_len
            && source.is_char_boundary(span.start_byte as usize)
            && source.is_char_boundary(span.end_byte as usize)
    };

    // Only inspect file windows until a real gap is present. Most files need
    // no attribution, and must not pay for classifying every source span.
    let mut has_whitespace_window = false;
    for piece in pending.iter() {
        if piece.grain != CodeSearchChunkGrainV1::FileWindow {
            continue;
        }
        if !valid_span(piece.span) {
            return Err(contract(
                "chunk planner emitted an invalid whitespace window span",
            ));
        }
        if span_is_whitespace_only(source, piece.span) {
            has_whitespace_window = true;
            break;
        }
    }
    if !has_whitespace_window {
        return Ok(());
    }

    let mut rows = Vec::<[u64; 3]>::new();
    rows.try_reserve_exact(pending.len())
        .map_err(|_| contract("chunk fold row storage is unavailable"))?;
    let mut input_kinds = Vec::<u8>::new();
    input_kinds
        .try_reserve_exact(pending.len())
        .map_err(|_| contract("chunk fold kind storage is unavailable"))?;

    for piece in pending.iter() {
        if !valid_span(piece.span) {
            return Err(contract("chunk planner emitted an invalid source span"));
        }
        let whitespace = span_is_whitespace_only(source, piece.span);
        let kind = if whitespace {
            if piece.grain == CodeSearchChunkGrainV1::FileWindow {
                1
            } else {
                2
            }
        } else if piece.span.is_empty() {
            // Empty pieces are not retrievable neighbors, just like
            // whitespace-only non-window pieces.
            2
        } else {
            0
        };
        input_kinds.push(kind);
        rows.push([piece.span.start_byte, piece.span.end_byte, u64::from(kind)]);
    }

    let mut examined = [0_u64];
    // SAFETY: Blood borrows both mutable slices for this synchronous call,
    // writes only within their lengths, and retains neither pointer.
    let (status, trap) = unsafe {
        let rows = rows.as_flattened_mut();
        let status = td_fold_windows(
            rows.as_mut_ptr(),
            rows.len(),
            examined.as_mut_ptr(),
            examined.len(),
        );
        (status, blood_last_trap_code())
    };
    if trap != 0 {
        return Err(contract("Blood chunk window folder trapped"));
    }
    if status != 1 {
        return Err(contract("Blood chunk window folder refused input"));
    }
    #[cfg(test)]
    let examined = usize::try_from(examined[0])
        .map_err(|_| contract("Blood chunk window folder returned an oversized count"))?;
    #[cfg(test)]
    super::tests::PIECES_EXAMINED.with(|count| count.set(examined));

    for (index, row) in rows.iter().enumerate() {
        let kind = row[2];
        if kind > 3 {
            return Err(contract(
                "Blood chunk window folder returned an invalid row kind",
            ));
        }
        if kind == 3 {
            if input_kinds[index] != 1 {
                return Err(contract(
                    "Blood chunk window folder dropped a non-window piece",
                ));
            }
            continue;
        }
        if kind != u64::from(input_kinds[index]) {
            return Err(contract(
                "Blood chunk window folder changed a retained row kind",
            ));
        }
        let original = pending[index].span;
        if row[0] > original.start_byte
            || row[1] < original.end_byte
            || row[1].saturating_sub(row[0]) > MAX_CHUNK_TEXT_BYTES as u64
            || !valid_span(SourceSpan {
                start_byte: row[0],
                end_byte: row[1],
            })
        {
            return Err(contract(
                "Blood chunk window folder returned an invalid source span",
            ));
        }
    }

    let mut index = 0;
    pending.retain_mut(|piece| {
        let row = rows[index];
        index += 1;
        if row[2] == 3 {
            return false;
        }
        piece.span = SourceSpan {
            start_byte: row[0],
            end_byte: row[1],
        };
        true
    });
    Ok(())
}
