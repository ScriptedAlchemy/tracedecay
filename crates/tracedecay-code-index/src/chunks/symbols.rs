//! Typed boundary for Blood's symbol ordering, parent, and occurrence plan.

use tracedecay_domain::SourceSpan;

use super::ChunkingFailureV1;

unsafe extern "C" {
    fn td_plan_symbols(rows: *const u64, rows_len: usize, plan: *mut u64, plan_len: usize) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct SymbolPlanRow {
    pub(super) original_index: usize,
    pub(super) parent: Option<usize>,
    pub(super) occurrence_index: u32,
}

fn contract(message: impl Into<String>) -> ChunkingFailureV1 {
    ChunkingFailureV1::Contract(message.into())
}

pub(super) fn plan<T>(
    nodes: &[T],
    span: impl Fn(&T) -> SourceSpan,
    name: impl Fn(&T) -> &str,
    kind: impl Fn(&T) -> &str,
) -> Result<Vec<SymbolPlanRow>, ChunkingFailureV1> {
    let count = nodes.len();
    let mut rows = nodes
        .iter()
        .map(|node| {
            let span = span(node);
            [span.start_byte, span.end_byte, 0]
        })
        .collect::<Vec<_>>();
    let mut order = (0..count).collect::<Vec<_>>();
    // Rank the borrowed (name, kind) pair once so Blood compares one dense
    // lexicographic rank instead of two string-derived columns.
    order.sort_unstable_by(|&left, &right| {
        (name(&nodes[left]), kind(&nodes[left])).cmp(&(name(&nodes[right]), kind(&nodes[right])))
    });
    let mut pair_rank = 0_u64;
    let mut previous = None;
    for &index in &order {
        let current = (name(&nodes[index]), kind(&nodes[index]));
        if previous.is_some_and(|previous| previous != current) {
            pair_rank += 1;
        }
        rows[index][2] = pair_rank;
        previous = Some(current);
    }
    drop(order);
    let rows = rows.as_flattened();
    let mut output = vec![[0u64; 3]; count];
    // SAFETY: both slices are initialized and outlive this synchronous call.
    // Blood retains no pointers, writes at most three words per row, and reports
    // traps through the thread-local status accessor.
    let (status, trap) = unsafe {
        let output = output.as_flattened_mut();
        let status = td_plan_symbols(rows.as_ptr(), rows.len(), output.as_mut_ptr(), output.len());
        (status, blood_last_trap_code())
    };
    if trap != 0 {
        return Err(contract(format!("Blood symbol planner trapped ({trap})")));
    }
    if status != 1 {
        return Err(contract(format!(
            "Blood symbol planner refused input (status {status})"
        )));
    }

    let mut planned = Vec::<SymbolPlanRow>::with_capacity(count);
    for (sorted_index, words) in output.iter().enumerate() {
        let original_index = usize::try_from(words[0])
            .map_err(|_| contract("Blood symbol planner emitted a non-host original index"))?;
        if original_index >= count {
            return Err(contract(
                "Blood symbol planner emitted a non-permutation original index",
            ));
        }
        let parent = match words[1] {
            u64::MAX => None,
            value => {
                let parent = usize::try_from(value).map_err(|_| {
                    contract("Blood symbol planner emitted a non-host parent index")
                })?;
                if parent >= sorted_index {
                    return Err(contract(
                        "Blood symbol planner emitted a non-prior parent index",
                    ));
                }
                let outer = span(&nodes[planned[parent].original_index]);
                let inner = span(&nodes[original_index]);
                if outer.start_byte > inner.start_byte || outer.end_byte < inner.end_byte {
                    return Err(contract(
                        "Blood symbol planner emitted a non-enclosing parent",
                    ));
                }
                Some(parent)
            }
        };
        let occurrence_index = u32::try_from(words[2])
            .map_err(|_| contract("Blood symbol planner emitted an occurrence index above u32"))?;
        planned.push(SymbolPlanRow {
            original_index,
            parent,
            occurrence_index,
        });
    }
    // The caller consumes each original row with Option::take, rejecting repeats.
    Ok(planned)
}
