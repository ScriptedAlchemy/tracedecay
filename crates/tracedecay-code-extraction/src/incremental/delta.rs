use std::collections::HashMap;

use tracedecay_domain::{Node, NodeKind};

use super::{ParseError, ParseInputEdit};

#[repr(C)]
struct DeltaNode {
    id: u64,
    parent: u64,
    start_row: u32,
    start_column: u32,
    end_row: u32,
    end_column: u32,
    file: u64,
}

impl DeltaNode {
    fn new(node: &Node, id: u64, parent: u64) -> Self {
        Self {
            id,
            parent,
            start_row: node.start_line,
            start_column: node.start_column,
            end_row: node.end_line,
            end_column: node.end_column,
            file: u64::from(node.kind == NodeKind::File),
        }
    }
}

unsafe extern "C" {
    fn td_extraction_delta(
        previous: *const DeltaNode,
        previous_len: usize,
        delta: *const DeltaNode,
        delta_len: usize,
        edit: *const u64,
        edit_len: usize,
        removed: *mut u8,
        removed_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// Each distinct prior ID has one bit of membership, even when several
/// previous rows share it. New IDs and absent parents have no prior slot.
pub(super) fn superseded_previous_nodes<'a>(
    previous: &'a [Node],
    delta: &[Node],
    edit: ParseInputEdit,
) -> Result<Option<HashMap<&'a str, usize>>, ParseError> {
    let mut slots = HashMap::with_capacity(previous.len());
    let mut prior = Vec::with_capacity(previous.len());
    for node in previous {
        let next = slots.len();
        let id = *slots.entry(node.id.as_str()).or_insert(next);
        prior.push(DeltaNode::new(node, id as u64, u64::MAX));
    }
    let lookup = |id: &str| slots.get(id).map_or(u64::MAX, |&i| i as u64);
    for (row, node) in prior.iter_mut().zip(previous) {
        if let Some(parent) = node.parent_id.as_deref() {
            row.parent = lookup(parent);
        }
    }
    let incoming = delta
        .iter()
        .map(|node| DeltaNode::new(node, lookup(&node.id), u64::MAX))
        .collect::<Vec<_>>();
    let positions = [
        edit.start_position.row as u64,
        edit.start_position.column as u64,
        edit.old_end_position.row as u64,
        edit.old_end_position.column as u64,
        edit.new_end_position.row as u64,
        edit.new_end_position.column as u64,
    ];
    let mut removed = vec![0u8; slots.len()];
    // SAFETY: The repr(C) rows and positions are immutable and disjoint from
    // the one-byte-per-ID output. No buffer outlives this synchronous call.
    let (status, trap) = unsafe {
        let status = td_extraction_delta(
            prior.as_ptr(),
            prior.len(),
            incoming.as_ptr(),
            incoming.len(),
            positions.as_ptr(),
            positions.len(),
            removed.as_mut_ptr(),
            removed.len(),
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Ok(None),
        (2, 0) if removed.iter().all(|&flag| flag <= 1) => {
            slots.retain(|_, slot| removed[*slot] == 1);
            Ok(Some(slots))
        }
        _ => Err(ParseError::ExtractionDeltaFailed { status, trap }),
    }
}
