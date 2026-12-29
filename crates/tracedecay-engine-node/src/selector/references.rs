//! Borrow unresolved rows from the sealed generation. Blood retains the
//! addresses only until it has emitted the ordered subset for this query.
use std::panic::{AssertUnwindSafe, catch_unwind};

use napi::Result;
use tracedecay_code_index::chunks::CodeIndexUnresolvedReferenceV1 as Row;

use super::{GenerationIndex, Render, Selection};
use crate::traversal::Node;
use crate::{blood, facts, native_error};

unsafe extern "C" {
    fn td_references(
        storage: *mut u64,
        len: usize,
        context: usize,
        reader: usize,
        valid: usize,
        order: usize,
        writer: usize,
    ) -> bool;
}

type Stream<'a> = dyn Iterator<Item = (usize, Result<(&'a Row, Option<usize>)>)> + 'a;

struct Evidence<'a, 'r> {
    index: &'a GenerationIndex,
    rows: &'r mut Stream<'a>,
    result: &'r mut Selection,
    error: Option<napi::Error>,
}

impl Render<'_, '_> {
    pub(super) fn references(&mut self, id: usize, members: bool) -> Result<()> {
        self.member_calls(id, members)?;
        let mut rows = self.index.unbound(self.control).enumerate();
        let mut evidence = Evidence {
            index: self.index,
            rows: &mut rows,
            result: self.result,
            error: None,
        };
        // SAFETY: all callbacks are serial. The immutable index outlives
        // both the iterator and every borrowed record sent through Blood.
        let ok = blood::checked(unsafe {
            td_references(
                self.storage.as_mut_ptr(),
                self.storage.len(),
                std::ptr::from_mut(&mut evidence) as usize,
                read as *const () as usize,
                eligible as *const () as usize,
                compare as *const () as usize,
                emit as *const () as usize,
            )
        })?;
        if let Some(error) = evidence.error {
            return Err(error);
        }
        if !ok {
            return Err(native_error("Blood rejected reference evidence"));
        }
        Ok(())
    }
}

unsafe extern "C" fn read(context: usize, buffer: *mut [usize; 3], len: usize) -> u32 {
    if len != 3 || buffer.is_null() {
        return 0;
    }
    // SAFETY: the caller lends three output words and the exclusive iterator.
    let provider = unsafe { &mut *(context as *mut Evidence<'_, '_>) };
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        for (ordinal, item) in &mut provider.rows {
            let (row, source) = item?;
            let Some(source) = source else { continue };
            unsafe { buffer.write([std::ptr::from_ref(row) as usize, source << 1, ordinal]) };
            return Ok(1);
        }
        Ok(2)
    }));
    match outcome {
        Ok(Ok(status)) => status,
        Ok(Err(error)) => {
            provider.error = Some(error);
            0
        }
        Err(_) => 0,
    }
}

unsafe extern "C" fn eligible(context: usize, row: *const Row, source: usize) -> u32 {
    // SAFETY: Blood returns an unchanged row address supplied by read.
    let (provider, row) = unsafe { (&*(context as *const Evidence<'_, '_>), &*row) };
    if row.reference_name.encode_utf16().count() <= 512
        && provider
            .index
            .selectable(source)
            .is_some_and(|anchor| anchor.has_site(row.evidence_span))
    {
        1
    } else {
        2
    }
}

unsafe extern "C" fn compare(
    context: usize,
    a: *const Row,
    first: usize,
    b: *const Row,
    second: usize,
) -> u32 {
    // SAFETY: both records belong to the same pinned generation.
    let (provider, a, b) = unsafe { (&*(context as *const Evidence<'_, '_>), &*a, &*b) };
    let place = |id| provider.index.place(Node::Symbol(id));
    match (place(first), a.evidence_span, &a.reference_name, first).cmp(&(
        place(second),
        b.evidence_span,
        &b.reference_name,
        second,
    )) {
        std::cmp::Ordering::Less => 1,
        std::cmp::Ordering::Equal => 2,
        std::cmp::Ordering::Greater => 3,
    }
}

unsafe extern "C" fn emit(context: usize, row: *const Row, action: u32) -> u32 {
    // SAFETY: the row belongs to the generation, disjoint from the response.
    let (provider, row) = unsafe { (&mut *(context as *mut Evidence<'_, '_>), &*row) };
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        let result = &mut provider.result;
        match action {
            1 => result.unresolved.push(facts::reference(row)),
            2 => result.unresolved_truncated = true,
            3 => result
                .member_calls
                .as_mut()?
                .incomplete_sources
                .push(row.from_occurrence.to_string()),
            4 => (),
            _ => return None,
        }
        Some(())
    }));
    u32::from(matches!(outcome, Ok(Some(()))))
}
