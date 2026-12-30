//! Typed boundary to Blood's batch symbol-lineage resolver.

use std::collections::HashSet;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use super::{
    GenerationSymbolIndexV1, LineageResolutionErrorV1, LineageSymbolRecordV1,
    SymbolLineageCandidateV1,
};

mod decode;

#[repr(C)]
struct Text {
    address: usize,
    length: usize,
}

unsafe extern "C" {
    fn td_resolve_lineage(
        prior_len: usize,
        current_len: usize,
        incremental: bool,
        context: usize,
        read: unsafe extern "C" fn(usize, bool, usize, usize, *mut Text) -> u32,
        emit: unsafe extern "C" fn(usize, u64, u64, u64, u64, *const u64, usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

fn contract(message: impl Into<String>) -> LineageResolutionErrorV1 {
    LineageResolutionErrorV1::Contract(message.into())
}

struct Sink<'a> {
    prior: &'a GenerationSymbolIndexV1,
    current: &'a GenerationSymbolIndexV1,
    fresh: Option<&'a HashSet<*const LineageSymbolRecordV1>>,
    next: usize,
    rows: Vec<SymbolLineageCandidateV1>,
    error: Option<LineageResolutionErrorV1>,
}

impl<'a> Sink<'a> {
    fn new(
        prior: &'a GenerationSymbolIndexV1,
        current: &'a GenerationSymbolIndexV1,
        fresh: Option<&'a HashSet<*const LineageSymbolRecordV1>>,
    ) -> Self {
        Self {
            prior,
            current,
            fresh,
            next: 0,
            rows: Vec::new(),
            error: None,
        }
    }

    fn is_shared(&self, row: &Arc<LineageSymbolRecordV1>) -> bool {
        self.fresh
            .is_some_and(|fresh| !fresh.contains(&Arc::as_ptr(row)))
    }
}

unsafe extern "C" fn read(
    context: usize,
    current: bool,
    index: usize,
    column: usize,
    field: *mut Text,
) -> u32 {
    if context == 0 || field.is_null() || !field.is_aligned() {
        return 0;
    }
    // SAFETY: Blood reads synchronously before delivery. The indexes retain
    // every string for the entire call and lend no mutable access to a row.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    match catch_unwind(AssertUnwindSafe(|| {
        let generation = if current { sink.current } else { sink.prior };
        let Some(row) = generation.symbols.get(index) else {
            return 0;
        };
        let text = match column {
            0 => row.identity.as_str(),
            1 => row.content_digest.as_str(),
            2 => row.qualified_name.as_str(),
            3 => row.kind.as_str(),
            4 => row.file_identity.as_str(),
            _ => return 0,
        };
        // SAFETY: Blood lends one exclusive, aligned text span for this call.
        unsafe {
            field.write(Text {
                address: text.as_ptr() as usize,
                length: text.len(),
            });
        }
        if column == 0 && current && sink.is_shared(row) {
            2
        } else {
            1
        }
    })) {
        Ok(status) => status,
        Err(_) => {
            sink.error = Some(contract("lineage input provider panicked"));
            0
        }
    }
}

pub(super) fn resolve(
    prior: &GenerationSymbolIndexV1,
    current: &GenerationSymbolIndexV1,
    fresh: Option<&HashSet<*const LineageSymbolRecordV1>>,
) -> Result<Vec<SymbolLineageCandidateV1>, LineageResolutionErrorV1> {
    if prior.generation_id == current.generation_id {
        return Err(LineageResolutionErrorV1::SameGeneration);
    }
    let mut sink = Sink::new(prior, current, fresh);
    // SAFETY: Blood serializes reads and deliveries and retains no pointers.
    let (status, trap) = unsafe {
        let status = td_resolve_lineage(
            prior.symbols.len(),
            current.symbols.len(),
            fresh.is_some(),
            std::ptr::from_mut(&mut sink) as usize,
            read,
            decode::receive,
        );
        (status, blood_last_trap_code())
    };
    sink.finish(status, trap)
}
