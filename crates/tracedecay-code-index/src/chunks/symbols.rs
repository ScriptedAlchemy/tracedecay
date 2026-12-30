//! Read the ordered declarations and their canonical identifiers from Blood.
use tracedecay_domain::{
    CodeSnapshotFileV1, Node, SourceSpan, SymbolIdentityDigest, SymbolOccurrenceId,
};

use super::{ChunkingFailureV1, SymbolRow};

// Each output row holds a tagged SHA-256 and its symbol.v1. occurrence.
const IDENTITY_BYTES: usize = 71;
const ROW_BYTES: usize = IDENTITY_BYTES + 81;

#[repr(C)]
struct SymbolInput {
    qualified: usize,
    kind: usize,
    attributes: u32,
    line: u32,
    column: u32,
    last: u32,
    last_column: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct PlannedSymbol {
    original: usize,
    parent: usize,
    occurrence: u64,
    start: u64,
    end: u64,
}

unsafe extern "C" {
    fn td_plan_symbols(
        length: u64,
        offsets: *const u64,
        offsets_len: usize,
        text: *const u8,
        text_len: usize,
        nodes: *const SymbolInput,
        nodes_len: usize,
        repository: *const u8,
        repository_len: usize,
        path: *const u8,
        path_len: usize,
        occurrence: *const u8,
        occurrence_len: usize,
        plan: *mut PlannedSymbol,
        plan_len: usize,
        ids: *mut u8,
        ids_len: usize,
    ) -> usize;
    fn blood_last_trap_code() -> i32;
}

fn invalid() -> ChunkingFailureV1 {
    ChunkingFailureV1::Contract("invalid Blood declaration plan".into())
}

pub(super) fn symbol_rows(
    repository: &str,
    file: &CodeSnapshotFileV1,
    nodes: &[Node],
    offsets: &[u64],
    len: u64,
) -> Result<Vec<SymbolRow>, ChunkingFailureV1> {
    let mut text = Vec::new();
    let mut word = |s: &str| {
        text.extend_from_slice(s.as_bytes());
        text.len()
    };
    let inputs: Vec<_> = nodes
        .iter()
        .map(|n| SymbolInput {
            qualified: word(&n.qualified_name),
            kind: word(n.kind.as_str()),
            attributes: n.attrs_start_line,
            line: n.start_line,
            column: n.start_column,
            last: n.end_line,
            last_column: n.end_column,
        })
        .collect();
    let mut ids = vec![0u8; nodes.len() * ROW_BYTES];
    let occurrence = file.file_occurrence_id.as_str();
    let mut plan = vec![PlannedSymbol::default(); nodes.len()];
    // SAFETY: All slices are live for this synchronous call, with independent
    // output storage bounded by the declaration count.
    let (count, trap) = unsafe {
        let count = td_plan_symbols(
            len,
            offsets.as_ptr(),
            offsets.len(),
            text.as_ptr(),
            text.len(),
            inputs.as_ptr(),
            inputs.len(),
            repository.as_ptr(),
            repository.len(),
            file.logical_path.as_ptr(),
            file.logical_path.len(),
            occurrence.as_ptr(),
            occurrence.len(),
            plan.as_mut_ptr(),
            plan.len(),
            ids.as_mut_ptr(),
            ids.len(),
        );
        (count, blood_last_trap_code())
    };
    drop((text, inputs));
    if trap != 0 || count > plan.len() {
        return Err(ChunkingFailureV1::Contract(format!(
            "Blood declaration planning failed (count {count}, trap {trap})"
        )));
    }
    let mut available: Vec<_> = nodes.iter().map(Some).collect();
    let mut rows = Vec::<SymbolRow>::with_capacity(count);
    for (row, bytes) in plan[..count].iter().zip(ids.as_chunks::<ROW_BYTES>().0) {
        let node = available
            .get_mut(row.original)
            .and_then(Option::take)
            .ok_or_else(invalid)?;
        let parent = (row.parent != usize::MAX).then_some(row.parent);
        if row.start >= row.end
            || row.end > len
            || parent.is_some_and(|p| {
                rows.get(p)
                    .is_none_or(|r| r.span.start_byte > row.start || r.span.end_byte < row.end)
            })
        {
            return Err(invalid());
        }
        let (logical, physical) = bytes.split_at(IDENTITY_BYTES);
        let identity =
            SymbolIdentityDigest::new(std::str::from_utf8(logical).map_err(|_| invalid())?)?;
        let occurrence =
            SymbolOccurrenceId::new(std::str::from_utf8(physical).map_err(|_| invalid())?)?;
        rows.push(SymbolRow {
            node_id: node.id.clone(),
            span: SourceSpan {
                start_byte: row.start,
                end_byte: row.end,
            },
            name: node.name.clone(),
            qualified_name: node.qualified_name.clone(),
            kind: node.kind.as_str().to_owned(),
            visibility: node.visibility.as_str().to_owned(),
            line_span: node
                .end_line
                .saturating_sub(node.start_line)
                .saturating_add(1),
            start_line: node.start_line,
            signature: node.signature.clone(),
            is_async: node.is_async,
            parent,
            identity,
            occurrence,
        });
    }
    Ok(rows)
}
