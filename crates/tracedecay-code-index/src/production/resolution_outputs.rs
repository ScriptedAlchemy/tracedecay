//! Canonical call limitations derived while a generation seals.

use std::collections::{BTreeMap, HashMap};
use std::mem::size_of;
use std::panic::{AssertUnwindSafe, catch_unwind};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, EdgeAuthorityV1, RelationEdgeKindV1, SourceSpan, SymbolOccurrenceId,
};

use crate::chunks::{
    ChunkingFailureV1, CodeIndexUnresolvedReferenceV1, module_import_language_path,
    typescript_family_path,
};

use super::resolution_view::{FileSymbolsByNameV1, ResolutionFileV1, ResolutionMemoryChangeV1};
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, checkpoint};

const CALL_REFERENCE_CALL: u64 = 1;
const CALL_REFERENCE_CANDIDATE: u64 = 2;
const CALL_REFERENCE_RECEIVER: u64 = 4;
const CALL_REFERENCE_UNMODELED_IMPORT: u64 = 8;
const CALL_REFERENCE_EXCLUDED: u64 = 16;

const CALL_EDGE_CALL: u64 = 1;
const CALL_EDGE_NAME_RESOLVED: u64 = 2;

/// Blood stores one member and one flag word per dense call site.
const CALL_SITE_STATE_BYTES: usize = size_of::<[u64; 2]>();

#[repr(C)]
#[derive(Clone, Copy)]
struct CallReferenceRow {
    site: u64,
    member: u64,
    evidence_len: u64,
    member_len: u64,
    import_len: u64,
    flags: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CallEdgeRow {
    site: u64,
    flags: u64,
}

const _: () = assert!(size_of::<CallReferenceRow>() == 48);
const _: () = assert!(size_of::<CallEdgeRow>() == 16);

unsafe extern "C" {
    fn td_call_limitations(
        references: *const CallReferenceRow,
        references_len: usize,
        edges: *const CallEdgeRow,
        edges_len: usize,
        site_count: u64,
        member_count: u64,
        context: usize,
        emit: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

struct PreparedCalls {
    references: Vec<CallReferenceRow>,
    edges: Vec<CallEdgeRow>,
    sites: usize,
    members: usize,
}

struct CallSink<'a> {
    references: &'a [(&'a str, &'a CodeIndexUnresolvedReferenceV1)],
    output: Vec<CodeIndexUnresolvedReferenceV1>,
    failure: Option<ChunkingFailureV1>,
}

impl CallSink<'_> {
    /// Unwinding must not cross Blood frames. Keep the first typed failure
    /// and tell Blood to stop.
    fn guard(&mut self, run: impl FnOnce(&mut Self) -> Result<(), ChunkingFailureV1>) -> u32 {
        let outcome = catch_unwind(AssertUnwindSafe(|| run(&mut *self))).unwrap_or_else(|_| {
            Err(ChunkingFailureV1::Contract(
                "call limitation callback panicked".into(),
            ))
        });
        match outcome {
            Ok(()) => 1,
            Err(error) => {
                self.failure.get_or_insert(error);
                0
            }
        }
    }

    fn accept(&mut self, ordinal: u64) -> Result<(), ChunkingFailureV1> {
        let index = usize::try_from(ordinal)
            .map_err(|_| contract("Blood emitted a non-host call ordinal"))?;
        let Some((_, reference)) = self.references.get(index) else {
            return Err(contract("Blood emitted an unknown call ordinal"));
        };
        self.output.push((*reference).clone());
        Ok(())
    }
}

fn contract(message: impl Into<String>) -> ChunkingFailureV1 {
    ChunkingFailureV1::Contract(message.into())
}

unsafe extern "C" fn emit(context: usize, ordinal: u64) -> u32 {
    // SAFETY: Blood serializes callbacks over the sink borrowed by `finish`.
    let sink = unsafe { &mut *(context as *mut CallSink<'_>) };
    sink.guard(|sink| sink.accept(ordinal))
}

fn intern<K: Ord>(map: &mut BTreeMap<K, u64>, key: K) -> u64 {
    let next = map.len() as u64;
    *map.entry(key).or_insert(next)
}

// One call can introduce at most one new site and one new member. The two
// maps drop before Blood allocates the site table and emits any output.
fn call_workspace_bytes(
    references: &[(&str, &CodeIndexUnresolvedReferenceV1)],
    imports: usize,
    edge_count: usize,
) -> usize {
    let calls = references
        .iter()
        .filter(|(_, row)| row.kind == RelationEdgeKindV1::Calls)
        .count();
    let maps = super::resident_bytes::btree_bytes(
        calls,
        size_of::<((&SymbolOccurrenceId, SourceSpan), u64)>(),
    )
    .saturating_add(super::resident_bytes::btree_bytes(
        calls,
        size_of::<(&str, u64)>(),
    ));
    let reduction = calls
        .saturating_mul(CALL_SITE_STATE_BYTES)
        .saturating_add(
            calls
                .saturating_add(imports)
                .saturating_mul(size_of::<CodeIndexUnresolvedReferenceV1>()),
        )
        .saturating_add(
            references
                .iter()
                .filter(|(_, row)| row.kind == RelationEdgeKindV1::Calls)
                .map(|(_, row)| super::resident_bytes::unresolved_heap_bytes(row))
                .fold(0, usize::saturating_add),
        );
    references
        .len()
        .saturating_mul(size_of::<CallReferenceRow>())
        .saturating_add(edge_count.saturating_mul(size_of::<CallEdgeRow>()))
        .saturating_add(maps.max(reduction))
}

fn prepare_call_limitations<'a>(
    references: &[(&str, &CodeIndexUnresolvedReferenceV1)],
    edges: impl ExactSizeIterator<Item = &'a CanonicalRelationEdgeV1>,
) -> PreparedCalls {
    let mut sites = BTreeMap::<(&SymbolOccurrenceId, SourceSpan), u64>::new();
    let mut members = BTreeMap::<&str, u64>::new();
    let mut rows = Vec::with_capacity(references.len());
    for &(path, reference) in references {
        if reference.kind != RelationEdgeKindV1::Calls {
            rows.push(CallReferenceRow {
                site: u64::MAX,
                member: u64::MAX,
                evidence_len: 0,
                member_len: 0,
                import_len: 0,
                flags: 0,
            });
            continue;
        }
        let key = (&reference.from_occurrence, reference.evidence_span);
        let site = intern(&mut sites, key);
        let name = reference.reference_name.as_str();
        let (member, member_len, kind) = match name.rsplit_once('.') {
            Some((_, member)) => (
                intern(&mut members, member),
                member.len(),
                CALL_REFERENCE_RECEIVER,
            ),
            None => match name.rsplit_once("::") {
                Some((owner, member)) if !owner.is_empty() && !member.is_empty() => (
                    intern(&mut members, member),
                    member.len(),
                    CALL_REFERENCE_CANDIDATE,
                ),
                _ => (u64::MAX, 0, CALL_REFERENCE_CANDIDATE),
            },
        };
        let mut flags = CALL_REFERENCE_CALL | kind;
        if reference.unmodeled_import.is_some() {
            flags |= CALL_REFERENCE_UNMODELED_IMPORT;
        }
        if typescript_family_path(path) || module_import_language_path(path) {
            flags |= CALL_REFERENCE_EXCLUDED;
        }
        rows.push(CallReferenceRow {
            site,
            member,
            evidence_len: reference.evidence_span.len(),
            member_len: member_len as u64,
            import_len: name
                .rsplit_once("::")
                .map_or(name, |(_, token)| token)
                .len() as u64,
            flags,
        });
    }
    let edge_count = edges.len();
    let mut edge_rows = Vec::with_capacity(edge_count);
    for edge in edges {
        let call = edge.kind == RelationEdgeKindV1::Calls;
        edge_rows.push(CallEdgeRow {
            site: if call {
                sites
                    .get(&(&edge.from_occurrence, edge.evidence_span))
                    .copied()
                    .unwrap_or(u64::MAX)
            } else {
                u64::MAX
            },
            flags: if call {
                CALL_EDGE_CALL
                    | if edge.authority == EdgeAuthorityV1::NameResolved {
                        CALL_EDGE_NAME_RESOLVED
                    } else {
                        0
                    }
            } else {
                0
            },
        });
    }
    PreparedCalls {
        references: rows,
        edges: edge_rows,
        sites: sites.len(),
        members: members.len(),
    }
}

impl PreparedCalls {
    fn finish<'a>(
        &self,
        references: &'a [(&'a str, &'a CodeIndexUnresolvedReferenceV1)],
        import_unresolved: Vec<CodeIndexUnresolvedReferenceV1>,
    ) -> Result<Vec<CodeIndexUnresolvedReferenceV1>, ChunkingFailureV1> {
        let mut sink = CallSink {
            references,
            output: import_unresolved,
            failure: None,
        };
        let calls = self
            .references
            .iter()
            .filter(|row| row.flags & CALL_REFERENCE_CALL != 0)
            .count();
        sink.output
            .try_reserve_exact(calls)
            .map_err(|_| contract("call limitation output allocation failed"))?;
        let site_count =
            u64::try_from(self.sites).map_err(|_| contract("call site count exceeds u64"))?;
        let member_count =
            u64::try_from(self.members).map_err(|_| contract("call member count exceeds u64"))?;
        // SAFETY: both dense row tables outlive this synchronous call, Blood
        // retains no pointers, and the callback matches the exported ABI.
        let (status, trap) = unsafe {
            let status = td_call_limitations(
                self.references.as_ptr(),
                self.references.len(),
                self.edges.as_ptr(),
                self.edges.len(),
                site_count,
                member_count,
                &mut sink as *mut CallSink<'_> as usize,
                emit as *const () as usize,
            );
            (status, blood_last_trap_code())
        };
        if let Some(error) = sink.failure {
            return Err(error);
        }
        if trap != 0 {
            return Err(contract(format!(
                "Blood call limitation planner trapped ({trap})"
            )));
        }
        if status != 1 {
            return Err(contract(format!(
                "Blood call limitation planner refused input (status {status})"
            )));
        }
        Ok(sink.output)
    }
}

fn needs_call_sites(references: &[(&str, &CodeIndexUnresolvedReferenceV1)]) -> bool {
    references.iter().any(|(path, row)| {
        row.kind == RelationEdgeKindV1::Calls
            && (row.unmodeled_import.is_some() || row.reference_name.contains('.'))
            && !typescript_family_path(path)
            && !module_import_language_path(path)
    })
}

fn unresolved_call_limitations<'a>(
    references: &[(&str, &CodeIndexUnresolvedReferenceV1)],
    edges: impl ExactSizeIterator<Item = &'a CanonicalRelationEdgeV1>,
    import_unresolved: Vec<CodeIndexUnresolvedReferenceV1>,
) -> Result<Vec<CodeIndexUnresolvedReferenceV1>, ChunkingFailureV1> {
    for &(_, reference) in references {
        reference.validate()?;
    }
    let mut output = if needs_call_sites(references) {
        prepare_call_limitations(references, edges).finish(references, import_unresolved)?
    } else {
        import_unresolved
    };
    output.sort_unstable();
    output.dedup();
    Ok(output)
}

/// Caller gaps are derived per file, so their borrowed site tables and owned
/// projection rows cannot grow with the whole corpus at once.
pub(super) fn unresolved_calls_for_edges_charged<T: ResolutionFileV1>(
    files: &[T],
    edges: &[CanonicalRelationEdgeV1],
    mut calls: Vec<CodeIndexUnresolvedReferenceV1>,
    control: &dyn CodeIndexExecutionControlV1,
    retain: &mut dyn FnMut(u64) -> Result<(), CodeIndexProductionErrorV1>,
) -> Result<Vec<CodeIndexUnresolvedReferenceV1>, CodeIndexProductionErrorV1> {
    let mut call_heaps =
        super::resident_bytes::vec_bytes(&calls, 0, super::resident_bytes::unresolved_heap_bytes);
    let initial = call_heaps.saturating_add(
        calls
            .capacity()
            .saturating_mul(size_of::<CodeIndexUnresolvedReferenceV1>()),
    );
    let mut index_bytes = 0_usize;
    let mut charge = |bytes: ResolutionMemoryChangeV1| {
        bytes.apply_with(&mut index_bytes, |index_bytes| {
            retain(
                u64::try_from(index_bytes.saturating_add(initial)).map_err(|_| {
                    CodeIndexProductionErrorV1::Contract("call index charge exceeds u64".to_owned())
                })?,
            )
        })
    };
    let by_name = FileSymbolsByNameV1::new_charged(files, &mut charge)?;
    let mut modules =
        super::helpers::ResolutionModulesV1::new_charged(files, &mut charge, control)?;
    let mut rows = 0_usize;
    let mut check_row = || -> Result<(), CodeIndexProductionErrorV1> {
        if rows.is_multiple_of(64) {
            checkpoint(control)?;
        }
        rows += 1;
        Ok(())
    };
    let mut owners = HashMap::new();
    for (index, file) in files.iter().enumerate() {
        check_row()?;
        for symbol in file.binding()?.symbols() {
            check_row()?;
            super::resolution_view::reserve_resolution_map(&mut owners, &mut charge)?;
            owners.insert(&symbol.occurrence, index);
        }
    }
    charge(ResolutionMemoryChangeV1::Retain(
        files
            .len()
            .saturating_mul(size_of::<Vec<&CanonicalRelationEdgeV1>>()),
    ))?;
    let mut routed = (0..files.len()).map(|_| Vec::new()).collect::<Vec<_>>();
    for edge in edges {
        check_row()?;
        if let Some(index) = owners.get(&edge.from_occurrence) {
            super::resolution_view::reserve_resolution_vec(&mut routed[*index], 1, &mut charge)?;
            routed[*index].push(edge);
        }
    }
    for (index, file) in files.iter().enumerate() {
        check_row()?;
        let facts = file.binding()?;
        let base = index_bytes.saturating_add(call_heaps).saturating_add(
            calls
                .capacity()
                .saturating_mul(size_of::<CodeIndexUnresolvedReferenceV1>()),
        );
        let selected_bytes = facts.unresolved_references().len().saturating_mul(
            size_of::<(usize, usize, &CodeIndexUnresolvedReferenceV1)>()
                + size_of::<(&str, &CodeIndexUnresolvedReferenceV1)>()
                + size_of::<usize>(),
        );
        let mut current = base.saturating_add(selected_bytes);
        retain(u64::try_from(current).map_err(|_| {
            CodeIndexProductionErrorV1::Contract("call workspace exceeds u64".to_owned())
        })?)?;
        let selection = vec![(
            index,
            (0..facts.unresolved_references().len()).collect::<Vec<_>>(),
        )];
        let imports = super::helpers::unresolved_import_calls_with_modules(
            files,
            &by_name,
            &modules,
            Some(&selection),
            &mut |bytes: ResolutionMemoryChangeV1| {
                bytes.apply_with(&mut current, |current| {
                    retain(u64::try_from(current).map_err(|_| {
                        CodeIndexProductionErrorV1::Contract(
                            "call workspace exceeds u64".to_owned(),
                        )
                    })?)
                })
            },
        )?;
        let references = facts
            .unresolved_references()
            .iter()
            .map(|reference| (file.logical_path(), reference))
            .collect::<Vec<_>>();
        if needs_call_sites(&references) {
            current = current.saturating_add(call_workspace_bytes(
                &references,
                imports.len(),
                routed[index].len(),
            ));
            retain(u64::try_from(current).map_err(|_| {
                CodeIndexProductionErrorV1::Contract("call workspace exceeds u64".to_owned())
            })?)?;
        }
        let result =
            unresolved_call_limitations(&references, routed[index].iter().copied(), imports)
                .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        super::resolution_view::reserve_resolution_vec(
            &mut calls,
            result.len(),
            &mut |bytes: ResolutionMemoryChangeV1| {
                bytes.apply_with(&mut current, |current| {
                    retain(u64::try_from(current).map_err(|_| {
                        CodeIndexProductionErrorV1::Contract(
                            "call workspace exceeds u64".to_owned(),
                        )
                    })?)
                })
            },
        )?;
        call_heaps = call_heaps.saturating_add(super::resident_bytes::vec_bytes(
            &result,
            0,
            super::resident_bytes::unresolved_heap_bytes,
        ));
        calls.extend(result);
        modules.release_file_memo(index);
    }
    drop(owners);
    drop(routed);
    drop(modules);
    drop(by_name);
    calls.sort_unstable();
    calls.dedup();
    retain(
        u64::try_from(super::resident_bytes::vec_bytes(
            &calls,
            calls.capacity(),
            super::resident_bytes::unresolved_heap_bytes,
        ))
        .map_err(|_| CodeIndexProductionErrorV1::Contract("call outputs exceed u64".to_owned()))?,
    )?;
    Ok(calls)
}

#[cfg(test)]
mod tests {
    use super::{CodeIndexUnresolvedReferenceV1, unresolved_call_limitations};
    use tracedecay_domain::test_fixtures::id;
    use tracedecay_domain::{
        CanonicalRelationEdgeV1, EdgeAuthorityV1, RelationEdgeKindV1, SourceSpan,
        UnmodeledImportShapeV1,
    };

    #[test]
    fn only_a_unique_qualified_name_and_exact_edge_prove_a_receiver_call() {
        let receiver = CodeIndexUnresolvedReferenceV1 {
            from_occurrence: id("caller"),
            reference_name: "store.get".into(),
            kind: RelationEdgeKindV1::Calls,
            evidence_span: SourceSpan {
                start_byte: 5,
                end_byte: 8,
            },
            unmodeled_import: None,
            argument_count: None,
            ambiguous_local: false,
        };
        let candidate = CodeIndexUnresolvedReferenceV1 {
            reference_name: "Store::get".into(),
            unmodeled_import: Some(UnmodeledImportShapeV1::BlockGlob),
            ..receiver.clone()
        };
        let edge = CanonicalRelationEdgeV1 {
            from_occurrence: receiver.from_occurrence.clone(),
            to_occurrence: id("target"),
            kind: RelationEdgeKindV1::Calls,
            authority: EdgeAuthorityV1::NameResolved,
            evidence_span: receiver.evidence_span,
        };
        let pair = [("src/lib.rs", &receiver), ("src/lib.rs", &candidate)];
        let resolve = |refs: &[(&str, &CodeIndexUnresolvedReferenceV1)],
                       edge: &CanonicalRelationEdgeV1| {
            unresolved_call_limitations(refs, std::iter::once(edge), Vec::new()).unwrap()
        };
        assert!(resolve(&pair, &edge).is_empty());
        let syntax = CanonicalRelationEdgeV1 {
            authority: EdgeAuthorityV1::SyntaxExact,
            ..edge.clone()
        };
        assert_eq!(resolve(&pair, &syntax), std::slice::from_ref(&receiver));
        let bare = CodeIndexUnresolvedReferenceV1 {
            reference_name: "get".into(),
            ..receiver.clone()
        };
        assert_eq!(
            resolve(&[pair[1], ("src/lib.rs", &bare), pair[0]], &edge),
            std::slice::from_ref(&receiver)
        );
        let other = CanonicalRelationEdgeV1 {
            from_occurrence: id("other"),
            ..edge
        };
        let mut expected = vec![receiver.clone(), candidate.clone()];
        expected.sort();
        assert_eq!(resolve(&pair, &other), expected);
        let invalid = CodeIndexUnresolvedReferenceV1 {
            reference_name: String::new(),
            ..receiver
        };
        assert!(
            unresolved_call_limitations(
                &[("src/lib.ts", &invalid)],
                std::iter::empty(),
                Vec::new()
            )
            .is_err()
        );
    }
}
