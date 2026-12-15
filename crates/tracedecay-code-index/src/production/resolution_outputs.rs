//! Canonical call limitations derived while a generation seals.

use std::collections::{BTreeMap, HashMap};
use std::mem::size_of;
use tracedecay_domain::{
    CanonicalRelationEdgeV1, EdgeAuthorityV1, RelationEdgeKindV1, SourceSpan, SymbolOccurrenceId,
};

use crate::chunks::{
    ChunkingFailureV1, CodeIndexUnresolvedReferenceV1, module_import_language_path,
    typescript_family_path,
};

use super::CodeIndexProductionErrorV1;
use super::resolution_view::{FileSymbolsByNameV1, ResolutionFileV1, ResolutionMemoryChangeV1};

/// A receiver needs a unique qualified candidate and a name-resolved edge.
/// An unmodeled import only needs a bound call at its exact token.
#[derive(Default)]
struct CallSite<'a> {
    has_candidate: bool,
    member: Option<&'a str>,
    bound: bool,
    name_resolved: bool,
}

/// At most one site per reference and one replacement output vector.
/// Imported rows already own their heaps.
pub(super) fn call_workspace_bytes(
    references: &[(&str, &CodeIndexUnresolvedReferenceV1)],
    imports: usize,
) -> usize {
    super::resident_bytes::btree_bytes(
        references.len(),
        size_of::<((&SymbolOccurrenceId, SourceSpan), CallSite<'_>)>(),
    )
    .saturating_add(
        references
            .len()
            .saturating_add(imports)
            .saturating_mul(size_of::<CodeIndexUnresolvedReferenceV1>()),
    )
    .saturating_add(
        references
            .iter()
            .map(|(_, reference)| super::resident_bytes::unresolved_heap_bytes(reference))
            .fold(0, usize::saturating_add),
    )
}

pub(crate) fn unresolved_call_limitations<'a>(
    references: &[(&str, &CodeIndexUnresolvedReferenceV1)],
    edges: impl Iterator<Item = &'a CanonicalRelationEdgeV1>,
    import_unresolved: Vec<CodeIndexUnresolvedReferenceV1>,
) -> Result<Vec<CodeIndexUnresolvedReferenceV1>, ChunkingFailureV1> {
    let mut sites = BTreeMap::<_, CallSite<'_>>::new();
    for &(_, reference) in references {
        reference.validate()?;
        if reference.kind != RelationEdgeKindV1::Calls {
            continue;
        }
        let site = sites
            .entry((&reference.from_occurrence, reference.evidence_span))
            .or_default();
        if !reference.reference_name.contains('.') {
            // Even a bare name competes with a qualified candidate at this site.
            site.member = match reference.reference_name.rsplit_once("::") {
                Some((owner, member))
                    if !site.has_candidate && !owner.is_empty() && !member.is_empty() =>
                {
                    Some(member)
                }
                _ => None,
            };
            site.has_candidate = true;
        }
    }
    for edge in edges {
        if edge.kind == RelationEdgeKindV1::Calls
            && let Some(site) = sites.get_mut(&(&edge.from_occurrence, edge.evidence_span))
        {
            site.bound = true;
            site.name_resolved |= edge.authority == EdgeAuthorityV1::NameResolved;
        }
    }
    let mut unresolved = import_unresolved;
    let imports = unresolved.len();
    for &(path, reference) in references {
        // Module resolvers supply their own limitations through import_unresolved.
        if reference.kind != RelationEdgeKindV1::Calls
            || typescript_family_path(path)
            || module_import_language_path(path)
        {
            continue;
        }
        let site = sites.get(&(&reference.from_occurrence, reference.evidence_span));
        // An enclosing-symbol fallback is not exact call-site proof.
        let exact = |token: &str| reference.evidence_span.len() == token.len() as u64;
        let receiver_gap = reference
            .reference_name
            .rsplit_once('.')
            .is_some_and(|(_, member)| {
                !exact(member)
                    || !site.is_some_and(|site| site.name_resolved && site.member == Some(member))
            });
        let import_gap = reference.unmodeled_import.is_some()
            && !(site.is_some_and(|site| site.bound)
                && reference
                    .reference_name
                    .rsplit("::")
                    .next()
                    .is_some_and(exact));
        if receiver_gap || import_gap {
            // Reuse the imported rows. Grow at most once, only on the first gap.
            if unresolved.len() == imports {
                unresolved.reserve_exact(references.len());
            }
            unresolved.push(reference.clone());
        }
    }
    unresolved.sort_unstable();
    unresolved.dedup();
    Ok(unresolved)
}

/// Caller gaps are derived per file, so their borrowed site tables and owned
/// projection rows cannot grow with the whole corpus at once.
pub(super) fn unresolved_calls_for_edges_charged<T: ResolutionFileV1>(
    files: &[T],
    edges: &[CanonicalRelationEdgeV1],
    retain: &mut dyn FnMut(u64) -> Result<(), CodeIndexProductionErrorV1>,
) -> Result<Vec<CodeIndexUnresolvedReferenceV1>, CodeIndexProductionErrorV1> {
    let mut index_bytes = 0_usize;
    let mut charge = |bytes: ResolutionMemoryChangeV1| {
        bytes.apply_with(&mut index_bytes, |index_bytes| {
            retain(u64::try_from(index_bytes).map_err(|_| {
                CodeIndexProductionErrorV1::Contract("call index charge exceeds u64".to_owned())
            })?)
        })
    };
    let by_name = FileSymbolsByNameV1::new_charged(files, &mut charge)?;
    let mut modules = super::helpers::ResolutionModulesV1::new_charged(files, &mut charge)?;
    let mut owners = HashMap::new();
    for (index, file) in files.iter().enumerate() {
        for symbol in file.binding()?.symbols() {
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
        if let Some(index) = owners.get(&edge.from_occurrence) {
            super::resolution_view::reserve_resolution_vec(&mut routed[*index], 1, &mut charge)?;
            routed[*index].push(edge);
        }
    }
    let mut calls = Vec::new();
    for (index, file) in files.iter().enumerate() {
        let facts = file.binding()?;
        let base = index_bytes.saturating_add(super::resident_bytes::vec_bytes(
            &calls,
            calls.capacity(),
            super::resident_bytes::unresolved_heap_bytes,
        ));
        let selected_bytes = facts.unresolved_references().len().saturating_mul(
            size_of::<(usize, &CodeIndexUnresolvedReferenceV1)>()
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
        current = current.saturating_add(call_workspace_bytes(&references, imports.len()));
        retain(u64::try_from(current).map_err(|_| {
            CodeIndexProductionErrorV1::Contract("call workspace exceeds u64".to_owned())
        })?)?;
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
        calls.extend(result);
        modules.release_file_memo(index);
    }
    drop(modules);
    drop(by_name);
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
