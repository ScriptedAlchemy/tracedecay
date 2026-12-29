//! Typed boundary to Blood's canonical symbol ordering.

use std::cmp::Ordering;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use super::{LineageResolutionErrorV1, LineageSymbolRecordV1};

unsafe extern "C" {
    fn td_order_symbols(
        count: u64,
        context: usize,
        compare_occurrence: usize,
        compare_identity: usize,
        swap: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

struct Rows<'a> {
    rows: &'a mut [Arc<LineageSymbolRecordV1>],
}

fn contract(message: impl Into<String>) -> LineageResolutionErrorV1 {
    LineageResolutionErrorV1::Contract(message.into())
}

fn order_code(ordering: Ordering) -> u32 {
    match ordering {
        Ordering::Less => 1,
        Ordering::Greater => 2,
        Ordering::Equal => 3,
    }
}

unsafe extern "C" fn compare<const IDENTITY: bool>(context: usize, i: usize, j: usize) -> u32 {
    let result = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: Blood serializes calls over the context borrowed by
        // `order_symbols`, and does not retain the pointer.
        let rows = unsafe { &*(context as *const Rows<'_>) };
        let (Some(left), Some(right)) = (rows.rows.get(i), rows.rows.get(j)) else {
            return 0;
        };
        order_code(if IDENTITY {
            left.identity.cmp(&right.identity)
        } else {
            left.occurrence.cmp(&right.occurrence)
        })
    }));
    result.unwrap_or(0)
}

unsafe extern "C" fn swap_rows(context: usize, i: usize, j: usize) -> u32 {
    let result = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: Blood has completed comparisons and serializes swaps over
        // the context borrowed by `order_symbols`.
        let rows = unsafe { &mut *(context as *mut Rows<'_>) };
        if i >= rows.rows.len() || j >= rows.rows.len() {
            return 0;
        }
        rows.rows.swap(i, j);
        1
    }));
    result.unwrap_or(0)
}

pub(super) fn order_symbols(
    rows: &mut [Arc<LineageSymbolRecordV1>],
) -> Result<(), LineageResolutionErrorV1> {
    let count =
        u64::try_from(rows.len()).map_err(|_| contract("lineage symbol count exceeds u64"))?;
    let mut context = Rows { rows };
    // SAFETY: the context and row slice outlive this synchronous call. Blood
    // retains no pointers and reports traps through the thread-local accessor.
    let (status, trap) = unsafe {
        let status = td_order_symbols(
            count,
            std::ptr::from_mut(&mut context) as usize,
            compare::<false> as *const () as usize,
            compare::<true> as *const () as usize,
            swap_rows as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    if trap != 0 {
        return Err(contract(format!("Blood symbol ordering trapped ({trap})")));
    }
    match status {
        1 => Ok(()),
        2 => Err(LineageResolutionErrorV1::DuplicateOccurrence),
        3 => Err(LineageResolutionErrorV1::DuplicateIdentity),
        0 => Err(contract("Blood symbol ordering refused input")),
        status => Err(contract(format!(
            "Blood symbol ordering returned unknown status {status}"
        ))),
    }
}
