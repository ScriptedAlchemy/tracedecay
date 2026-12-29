//! Typed materialization of Blood's error-marker classification.

use std::{
    collections::BTreeSet,
    panic::{AssertUnwindSafe, catch_unwind},
};

use tracedecay_domain::{ExactTechnicalTermKindV1, ExactTechnicalTermV1, SourceSpan};

use super::{ChunkingFailureV1, mint_exact_term};

unsafe extern "C" {
    fn td_error_terms(text: *const u8, text_len: usize, context: usize, emit: usize) -> u32;
    fn blood_last_trap_code() -> i32;
}

const COMPILER_ERROR_KIND: u32 = 1;
const RUNTIME_ERROR_KIND: u32 = 2;

struct Sink<'a> {
    text: &'a str,
    base_offset: u64,
    terms: &'a mut Vec<ExactTechnicalTermV1>,
    seen_terms: &'a mut BTreeSet<(ExactTechnicalTermKindV1, Vec<u8>)>,
    failure: Option<ChunkingFailureV1>,
}

impl Sink<'_> {
    fn accept(&mut self, kind: u32, start: u64, end: u64) -> Result<(), ChunkingFailureV1> {
        let kind = match kind {
            COMPILER_ERROR_KIND => ExactTechnicalTermKindV1::CompilerErrorText,
            RUNTIME_ERROR_KIND => ExactTechnicalTermKindV1::RuntimeErrorText,
            _ => return Err(contract("error-term classifier emitted an unknown kind")),
        };
        let start = usize::try_from(start)
            .map_err(|_| contract("error-term classifier emitted a non-host start offset"))?;
        let end = usize::try_from(end)
            .map_err(|_| contract("error-term classifier emitted a non-host end offset"))?;
        let raw = self
            .text
            .get(start..end)
            .ok_or_else(|| contract("error-term classifier emitted an invalid text span"))?;
        if raw.is_empty() {
            return Err(contract("error-term classifier emitted an empty message"));
        }
        let start = self
            .base_offset
            .checked_add(start as u64)
            .ok_or_else(|| contract("error-term absolute start offset overflowed"))?;
        let end = self
            .base_offset
            .checked_add(end as u64)
            .ok_or_else(|| contract("error-term absolute end offset overflowed"))?;
        mint_exact_term(
            self.terms,
            self.seen_terms,
            kind,
            raw.as_bytes(),
            SourceSpan {
                start_byte: start,
                end_byte: end,
            },
        );
        Ok(())
    }
}

unsafe extern "C" fn emit(context: usize, kind: u32, start: u64, end: u64) -> u32 {
    // SAFETY: Blood serializes callbacks over the sink borrowed by mint_terms.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    match catch_unwind(AssertUnwindSafe(|| sink.accept(kind, start, end))) {
        Ok(Ok(())) => return 1,
        Ok(Err(error)) => sink.failure = Some(error),
        Err(_) => sink.failure = Some(contract("error-term classifier callback panicked")),
    }
    0
}

fn contract(message: impl Into<String>) -> ChunkingFailureV1 {
    ChunkingFailureV1::Contract(message.into())
}

/// Lend one chunk to Blood and mint every emitted contextual error term.
pub(super) fn mint_terms(
    text: &str,
    base_offset: u64,
    terms: &mut Vec<ExactTechnicalTermV1>,
    seen_terms: &mut BTreeSet<(ExactTechnicalTermKindV1, Vec<u8>)>,
) -> Result<(), ChunkingFailureV1> {
    let mut sink = Sink {
        text,
        base_offset,
        terms,
        seen_terms,
        failure: None,
    };
    let context = &mut sink as *mut Sink<'_> as usize;
    let emit = emit as *const () as usize;
    // SAFETY: `text` and `sink` remain live until Blood returns. Blood retains
    // neither pointer nor callback after the call.
    let (status, trap) = unsafe {
        let status = td_error_terms(text.as_ptr(), text.len(), context, emit);
        (status, blood_last_trap_code())
    };
    if let Some(error) = sink.failure {
        return Err(error);
    }
    if trap != 0 {
        return Err(contract(format!(
            "Blood error-term classifier trapped ({trap})"
        )));
    }
    match status {
        1 => Ok(()),
        0 => Err(contract("Blood error-term classifier refused input")),
        status => Err(contract(format!(
            "Blood error-term classifier returned unknown status {status}"
        ))),
    }
}
