//! Blood joins exact resolved sites, cross-file candidates and TypeScript receivers.

use std::collections::HashMap;

use tracedecay_code_extraction::TypeScriptTypeRowV1;
use tracedecay_domain::{RelationEdgeKindV1, SourceSpan, SymbolOccurrenceId};

use super::{ChunkingFailureV1, CodeIndexTypeScriptTypeRowV1, CodeIndexUnresolvedReferenceV1};

#[repr(C)]
struct ReferenceSite {
    caller: u64,
    kind: u64,
    start: u64,
    end: u64,
}

// Blood only interprets the call discriminant. All other kinds compare by equality.
const _: () = assert!(RelationEdgeKindV1::Calls as u64 == 0);

unsafe extern "C" {
    fn td_reference_sites(
        resolved: *const ReferenceSite,
        resolved_len: usize,
        retained: *const ReferenceSite,
        retained_len: usize,
        receivers: *const ReferenceSite,
        receivers_len: usize,
        keep: *mut u8,
        keep_len: usize,
        keep_receivers: *mut u8,
        keep_receivers_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Default)]
pub(super) struct ResolvedSites<'a> {
    callers: HashMap<&'a SymbolOccurrenceId, u64>,
    resolved: Vec<ReferenceSite>,
}

impl<'a> ResolvedSites<'a> {
    fn site(
        &mut self,
        caller: &'a SymbolOccurrenceId,
        kind: RelationEdgeKindV1,
        span: SourceSpan,
    ) -> ReferenceSite {
        let next = self.callers.len() as u64;
        ReferenceSite {
            caller: *self.callers.entry(caller).or_insert(next),
            kind: kind as u64,
            start: span.start_byte,
            end: span.end_byte,
        }
    }

    pub(super) fn record(
        &mut self,
        caller: &'a SymbolOccurrenceId,
        kind: RelationEdgeKindV1,
        span: SourceSpan,
    ) {
        let site = self.site(caller, kind, span);
        self.resolved.push(site);
    }

    fn masks(
        mut self,
        retained: &'a [CodeIndexUnresolvedReferenceV1],
        typescript_types: &'a [CodeIndexTypeScriptTypeRowV1],
    ) -> Result<(Vec<u8>, Vec<u8>), ChunkingFailureV1> {
        let retained = retained
            .iter()
            .map(|row| self.site(&row.from_occurrence, row.kind, row.evidence_span))
            .collect::<Vec<_>>();
        let receivers = typescript_types
            .iter()
            .filter_map(|row| match &row.row {
                TypeScriptTypeRowV1::ReceiverCall { span, .. } => {
                    Some(self.site(&row.occurrence, RelationEdgeKindV1::Calls, *span))
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        drop(self.callers);
        let mut keep = vec![u8::MAX; retained.len()];
        let mut keep_receivers = vec![u8::MAX; receivers.len()];
        // SAFETY: Blood borrows the three initialized arrays synchronously and
        // writes one byte per candidate and receiver to disjoint output slices.
        let (status, trap) = unsafe {
            let status = td_reference_sites(
                self.resolved.as_ptr(),
                self.resolved.len(),
                retained.as_ptr(),
                retained.len(),
                receivers.as_ptr(),
                receivers.len(),
                keep.as_mut_ptr(),
                keep.len(),
                keep_receivers.as_mut_ptr(),
                keep_receivers.len(),
            );
            (status, blood_last_trap_code())
        };
        if trap != 0 {
            return Err(ChunkingFailureV1::Contract(format!(
                "Blood reference site filter trapped ({trap})"
            )));
        }
        if status != 1 {
            return Err(ChunkingFailureV1::Contract(format!(
                "Blood reference site filter refused input (status {status})"
            )));
        }
        if keep.iter().chain(&keep_receivers).any(|&byte| byte > 1) {
            return Err(ChunkingFailureV1::Contract(
                "Blood reference site filter emitted an invalid mask".into(),
            ));
        }
        Ok((keep, keep_receivers))
    }
}

pub(super) fn filter(
    resolved: ResolvedSites<'_>,
    retained: &mut Vec<CodeIndexUnresolvedReferenceV1>,
    typescript_types: &mut Vec<CodeIndexTypeScriptTypeRowV1>,
) -> Result<(), ChunkingFailureV1> {
    let (keep, keep_receivers) = resolved.masks(retained, typescript_types)?;
    let mut keep = keep.into_iter();
    let mut keep_receivers = keep_receivers.into_iter();
    retained.retain(|_| keep.next() == Some(1));
    typescript_types.retain(|row| {
        !matches!(row.row, TypeScriptTypeRowV1::ReceiverCall { .. })
            || keep_receivers.next() == Some(1)
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use tracedecay_code_extraction::{TypeScriptReceiverV1, TypeScriptTypeRowV1};
    use tracedecay_domain::{RelationEdgeKindV1, SourceSpan, SymbolOccurrenceId};

    use super::{
        ChunkingFailureV1, CodeIndexTypeScriptTypeRowV1, CodeIndexUnresolvedReferenceV1,
        ResolvedSites, filter,
    };

    const SPAN: SourceSpan = SourceSpan {
        start_byte: 8,
        end_byte: 12,
    };

    fn candidate(caller: &str, kind: RelationEdgeKindV1) -> CodeIndexUnresolvedReferenceV1 {
        CodeIndexUnresolvedReferenceV1 {
            from_occurrence: SymbolOccurrenceId::new(caller).unwrap(),
            reference_name: "work".into(),
            kind,
            evidence_span: SPAN,
            unmodeled_import: None,
            argument_count: None,
            ambiguous_local: false,
        }
    }

    fn receiver(caller: &str, span: SourceSpan) -> CodeIndexTypeScriptTypeRowV1 {
        CodeIndexTypeScriptTypeRowV1 {
            occurrence: SymbolOccurrenceId::new(caller).unwrap(),
            row: TypeScriptTypeRowV1::ReceiverCall {
                span,
                receiver: TypeScriptReceiverV1::Named {
                    name: "Worker".into(),
                    constructor: false,
                },
            },
        }
    }

    #[test]
    fn only_remaining_calls_keep_receivers_in_type_order() {
        let bound = candidate("sym.bound", RelationEdgeKindV1::Calls);
        let open = candidate("sym.open", RelationEdgeKindV1::Calls);
        let other = candidate("sym.bound", RelationEdgeKindV1::Uses);
        let mut resolved = ResolvedSites::default();
        resolved.record(&bound.from_occurrence, bound.kind, SPAN);
        resolved.record(&bound.from_occurrence, RelationEdgeKindV1::TypeOf, SPAN);
        let mut retained = vec![open.clone(), bound.clone(), other.clone()];
        let method = CodeIndexTypeScriptTypeRowV1 {
            occurrence: bound.from_occurrence.clone(),
            row: TypeScriptTypeRowV1::InstanceMethod,
        };
        let matching = receiver("sym.open", SPAN);
        let mut types = vec![
            receiver("sym.bound", SPAN),
            method.clone(),
            matching.clone(),
            receiver("sym.absent", SPAN),
            matching.clone(),
        ];

        filter(resolved, &mut retained, &mut types).unwrap();

        assert_eq!(retained, [open, other]);
        assert_eq!(types, [method, matching.clone(), matching]);
    }

    #[test]
    fn rejected_receiver_leaves_both_collections_unchanged() {
        let bound = candidate("sym.bound", RelationEdgeKindV1::Calls);
        let mut resolved = ResolvedSites::default();
        resolved.record(&bound.from_occurrence, bound.kind, SPAN);
        let mut retained = vec![bound.clone()];
        let invalid = receiver(
            "sym.bound",
            SourceSpan {
                end_byte: 0,
                ..SPAN
            },
        );
        let mut types = vec![invalid.clone()];

        assert!(matches!(
            filter(resolved, &mut retained, &mut types),
            Err(ChunkingFailureV1::Contract(_))
        ));
        assert_eq!(retained, [bound]);
        assert_eq!(types, [invalid]);
    }
}
