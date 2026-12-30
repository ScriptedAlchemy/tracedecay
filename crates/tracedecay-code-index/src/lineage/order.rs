//! Typed boundary to Blood's canonical symbol ordering.

use std::cmp::Ordering;
use std::panic::{AssertUnwindSafe, catch_unwind};

use super::{GenerationSymbolV1, SymbolOrderErrorV1};

unsafe extern "C" {
    fn td_order_symbols(count: usize, context: usize, compare: usize, swap: usize) -> u32;
    fn blood_last_trap_code() -> i32;
}

struct Rows<'a>(&'a mut [GenerationSymbolV1]);

unsafe extern "C" fn compare(context: usize, i: usize, j: usize) -> u32 {
    catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: Blood serializes calls over the context borrowed by
        // `order_symbols`, and does not retain the pointer.
        let rows = unsafe { &*(context as *const Rows<'_>) };
        let (Some(left), Some(right)) = (rows.0.get(i), rows.0.get(j)) else {
            return 0;
        };
        match left.occurrence.cmp(&right.occurrence) {
            Ordering::Less => 1,
            Ordering::Greater => 2,
            Ordering::Equal => 3,
        }
    }))
    .unwrap_or(0)
}

unsafe extern "C" fn swap_rows(context: usize, i: usize, j: usize) -> u32 {
    // SAFETY: Blood has completed comparisons and serializes swaps over the
    // context borrowed by `order_symbols`.
    let rows = unsafe { &mut *(context as *mut Rows<'_>) };
    if i >= rows.0.len() || j >= rows.0.len() {
        return 0;
    }
    rows.0.swap(i, j);
    1
}

pub(super) fn order_symbols(rows: &mut [GenerationSymbolV1]) -> Result<(), SymbolOrderErrorV1> {
    let count = rows.len();
    let mut context = Rows(rows);
    // SAFETY: the context and row slice outlive this synchronous call. Blood
    // retains no pointers and reports traps through the thread-local accessor.
    let (status, trap) = unsafe {
        let status = td_order_symbols(
            count,
            std::ptr::from_mut(&mut context) as usize,
            compare as *const () as usize,
            swap_rows as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Ok(()),
        (2, 0) => Err(SymbolOrderErrorV1::DuplicateOccurrence),
        _ => Err(SymbolOrderErrorV1::Contract(format!(
            "Blood symbol ordering failed (status {status}, trap {trap})"
        ))),
    }
}
