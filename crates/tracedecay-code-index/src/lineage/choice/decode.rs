//! Bind one Blood decision at a time to the canonical occurrence IDs.

use std::panic::{AssertUnwindSafe, catch_unwind};

use super::{
    GenerationSymbolIndexV1, LineageResolutionErrorV1, SymbolLineageCandidateV1, contract,
};
use crate::lineage::{
    ABSTAIN_AMBIGUOUS_CONTENT_MATCH, ABSTAIN_AMBIGUOUS_NAME_GROUP,
    ABSTAIN_CANDIDATE_COUNT_MISMATCH, ABSTAIN_CONTENT_ONLY_MATCH, LineageAbstentionV1,
    LineageConfidenceKindV1 as Confidence, LineageKindV1 as Kind, LineageMethodV1 as Method,
    evidence,
};

pub(super) struct Sink<'a> {
    prior: &'a GenerationSymbolIndexV1,
    current: &'a GenerationSymbolIndexV1,
    shared: &'a [u8],
    next: usize,
    rows: Vec<SymbolLineageCandidateV1>,
    error: Option<LineageResolutionErrorV1>,
}

impl<'a> Sink<'a> {
    pub(super) fn new(
        prior: &'a GenerationSymbolIndexV1,
        current: &'a GenerationSymbolIndexV1,
        shared: &'a [u8],
    ) -> Self {
        Self {
            prior,
            current,
            shared,
            next: 0,
            rows: Vec::new(),
            error: None,
        }
    }

    pub(super) fn finish(
        self,
        status: u32,
        trap: i32,
    ) -> Result<Vec<SymbolLineageCandidateV1>, LineageResolutionErrorV1> {
        if let Some(error) = self.error {
            return Err(error);
        }
        if status != 1 || trap != 0 || self.next != self.current.symbols.len() {
            return Err(contract(format!(
                "Blood lineage resolution failed at row {} (status {status}, trap {trap})",
                self.next
            )));
        }
        Ok(self.rows)
    }

    fn append(
        &mut self,
        status: u64,
        selected: u64,
        count: u64,
        others: &[u64],
    ) -> Result<(), LineageResolutionErrorV1> {
        let symbol = self
            .current
            .symbols
            .get(self.next)
            .ok_or_else(|| contract("extra lineage row"))?;
        if (status == 11) != (self.shared.get(self.next) == Some(&1))
            || (status == 11 && selected != u64::MAX)
        {
            return Err(contract("inconsistent shared lineage row"));
        }
        let n = others.len() as u64 + 1;
        let mut reason = None;
        let (kind, method, confidence) = match status {
            1 if selected == u64::MAX && count == 0 && others.is_empty() => return Ok(()),
            2 | 11 if n == 1 && count == 1 => (
                Kind::Unchanged,
                Method::ExactIdentityTuple,
                Confidence::Exact,
            ),
            3 if n == 1 && count == 1 => (
                Kind::StructuralContinuity,
                Method::ExactIdentityTuple,
                Confidence::Exact,
            ),
            4 if n == 1 && count == 1 => {
                (Kind::Moved, Method::ContentDigestMatch, Confidence::Exact)
            }
            5 if n == 1 && count == 1 => {
                (Kind::Renamed, Method::ContentDigestMatch, Confidence::Exact)
            }
            12 if n > 1 && count == n => (
                Kind::Moved,
                Method::ContentDigestMatch,
                Confidence::Structural,
            ),
            13 if n > 1 && count == n => (
                Kind::Renamed,
                Method::ContentDigestMatch,
                Confidence::Structural,
            ),
            9 if n == 1 && count == 1 => (
                Kind::StructuralContinuity,
                Method::QualifiedStructureMatch,
                Confidence::Structural,
            ),
            6..=8 | 10 => {
                reason = Some(match status {
                    6 if count == n && n > 1 => ABSTAIN_AMBIGUOUS_CONTENT_MATCH,
                    7 if count == n => ABSTAIN_CONTENT_ONLY_MATCH,
                    8 if count >= n
                        && count > 1
                        && count <= n.max(self.current.symbols.len() as u64) =>
                    {
                        ABSTAIN_CANDIDATE_COUNT_MISMATCH
                    }
                    10 if count == n && n > 1 => ABSTAIN_AMBIGUOUS_NAME_GROUP,
                    _ => return Err(contract("invalid lineage abstention count")),
                });
                (
                    Kind::StructuralContinuity,
                    Method::DeclaredAbstention,
                    Confidence::Abstained,
                )
            }
            _ => return Err(contract("invalid Blood lineage decision")),
        };
        let ancestor = if status == 11 {
            symbol
        } else {
            self.prior
                .symbols
                .get(selected as usize)
                .ok_or_else(|| contract("unknown lineage ancestor"))?
        };
        let mut alternatives = Vec::with_capacity(others.len());
        let mut last = reason.map(|_| selected);
        for &index in others {
            if index == selected || last.is_some_and(|prior| prior >= index) {
                return Err(contract("unordered or repeated lineage alternative"));
            }
            let row = self
                .prior
                .symbols
                .get(index as usize)
                .ok_or_else(|| contract("unknown lineage alternative"))?;
            alternatives.push(row.occurrence.clone());
            last = Some(index);
        }
        let count =
            u32::try_from(count).map_err(|_| contract("lineage candidate count exceeds u32"))?;
        let evidence = evidence(
            &self.prior.generation_id,
            &self.current.generation_id,
            symbol,
            reason.is_none().then_some(ancestor.as_ref()),
            kind,
            method,
        )?;
        self.rows.push(SymbolLineageCandidateV1 {
            prior_occurrence: ancestor.occurrence.clone(),
            current_occurrence: symbol.occurrence.clone(),
            kind,
            method,
            evidence,
            confidence,
            alternatives,
            abstention: reason.map(|reason| LineageAbstentionV1 {
                reason: reason.to_owned(),
                candidate_count: count,
            }),
        });
        Ok(())
    }
}

pub(super) unsafe extern "C" fn receive(
    context: usize,
    current: u64,
    status: u64,
    selected: u64,
    count: u64,
    others: *const u64,
    len: usize,
) -> u32 {
    // SAFETY: Blood returns the unique sink passed by resolve, synchronously.
    let Some(sink) = (unsafe { (context as *mut Sink<'_>).as_mut() }) else {
        return 0;
    };
    if sink.error.is_some() {
        return 0;
    }
    if current != sink.next as u64
        || len > sink.prior.symbols.len()
        || (len != 0 && (others.is_null() || !others.is_aligned()))
    {
        sink.error = Some(contract("invalid lineage delivery"));
        return 0;
    }
    // SAFETY: The ordinals borrow Blood's live scratch only for this call.
    let alternatives = if len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(others, len) }
    };
    match catch_unwind(AssertUnwindSafe(|| {
        sink.append(status, selected, count, alternatives)
    })) {
        Ok(Ok(())) => {
            sink.next += 1;
            return 1;
        }
        Ok(Err(error)) => sink.error = Some(error),
        Err(_) => sink.error = Some(contract("lineage evidence construction panicked")),
    }
    0
}

#[cfg(test)]
mod tests {
    use super::{LineageResolutionErrorV1, Sink, receive};
    use crate::lineage::tests::move_and_rename_indexes;

    fn deliver(
        sink: &mut Sink<'_>,
        row: u64,
        status: u64,
        selected: u64,
        count: u64,
        others: &[u64],
    ) -> u32 {
        // SAFETY: The sink is exclusively borrowed and the slice lives through the callback.
        unsafe {
            receive(
                std::ptr::from_mut(sink) as usize,
                row,
                status,
                selected,
                count,
                others.as_ptr(),
                others.len(),
            )
        }
    }

    #[test]
    fn malformed_decision_refuses_retries_and_discards_the_prefix() {
        let (prior, current) = move_and_rename_indexes();
        let none: &[u64] = &[];
        let alternative: &[u64] = &[0];
        for (status, selected, count, others) in [
            (11, u64::MAX, 1, none),
            (4, 1, 2, alternative),
            (5, 1, 2, alternative),
            (5, 1, 1, alternative),
            (12, 1, 1, none),
            (13, 1, 1, none),
            (13, 1, 2, none),
            (13, 1, 3, alternative),
        ] {
            let mut sink = Sink::new(&prior, &current, &[]);
            assert_eq!(deliver(&mut sink, 0, 4, 0, 1, &[]), 1);
            assert_eq!(deliver(&mut sink, 1, status, selected, count, others), 0);
            assert_eq!(deliver(&mut sink, 1, 5, 1, 1, &[]), 0);
            assert!(matches!(
                sink.finish(1, 0),
                Err(LineageResolutionErrorV1::Contract(_))
            ));
        }
    }

    #[test]
    fn trap_discards_even_a_complete_delivery() {
        let (prior, current) = move_and_rename_indexes();
        let mut sink = Sink::new(&prior, &current, &[]);
        assert_eq!(deliver(&mut sink, 0, 4, 0, 1, &[]), 1);
        assert_eq!(deliver(&mut sink, 1, 5, 1, 1, &[]), 1);
        assert!(matches!(
            sink.finish(1, 1),
            Err(LineageResolutionErrorV1::Contract(_))
        ));
    }
}
