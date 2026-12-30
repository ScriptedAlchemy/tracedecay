//! Capture binding, relation tables and cross-file resolution.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use tracedecay_domain::{
    CanonicalRelationEdgeV1, CodeSnapshotV1, EdgeAuthorityV1, FileOccurrenceId,
    SnapshotFileDispositionV1, SymbolOccurrenceId,
};

use super::binding_facts::is_module_import_language;
use super::cross_bindings::CrossBindings;
use super::module_resolution::{BindingIndex, Group};
use super::records::Records;
use super::resident_bytes::{edge_endpoint_heap_bytes, edge_heap_bytes, vec_bytes};
use super::resolution_view::{ResolutionMemoryChangeV1, reserve_resolution_vec};
use super::{
    CodeIndexCapturedFileV1, CodeIndexExecutionControlV1, CodeIndexInputErrorV1,
    CodeIndexProductionErrorV1, checkpoint,
};
use crate::chunks::{
    CodeIndexEdgeAbstentionV1, IndexedFileV1, content_digest, is_typescript_family,
};
use crate::stored::{CrossEdge, FileRow, StoredEdge};

/// Bind each capture to its admitted file. An interrupted build stops before
/// hashing the next one.
pub(super) fn captured_files(
    snapshot: &CodeSnapshotV1,
    captured: Vec<CodeIndexCapturedFileV1>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<BTreeMap<FileOccurrenceId, CodeIndexCapturedFileV1>, CodeIndexProductionErrorV1> {
    let present = snapshot
        .files
        .iter()
        .filter(|file| file.disposition == SnapshotFileDispositionV1::Present)
        .map(|file| (file.file_occurrence_id.clone(), file))
        .collect::<BTreeMap<_, _>>();
    let mut captured_files = BTreeMap::new();
    for captured in captured {
        checkpoint(control)?;
        let Some(file) = present.get(&captured.file_occurrence_id) else {
            return Err(CodeIndexInputErrorV1::UnexpectedCapturedFile.into());
        };
        if content_digest(&captured.source_bytes) != file.content_digest {
            return Err(CodeIndexInputErrorV1::ContentDigestMismatch.into());
        }
        if captured_files
            .insert(captured.file_occurrence_id.clone(), captured)
            .is_some()
        {
            return Err(CodeIndexInputErrorV1::DuplicateCapturedFile.into());
        }
    }
    Ok(captured_files)
}

pub(super) fn edge_order(
    left: &CanonicalRelationEdgeV1,
    right: &CanonicalRelationEdgeV1,
) -> std::cmp::Ordering {
    (
        &left.from_occurrence,
        &left.to_occurrence,
        left.kind,
        left.evidence_span.start_byte,
        left.evidence_span.end_byte,
    )
        .cmp(&(
            &right.from_occurrence,
            &right.to_occurrence,
            right.kind,
            right.evidence_span.start_byte,
            right.evidence_span.end_byte,
        ))
}

pub(super) struct RelationTables {
    pub(super) edges: Arc<Records<CanonicalRelationEdgeV1>>,
    pub(super) abstentions: Arc<Records<CodeIndexEdgeAbstentionV1>>,
}

/// Name the ends of each cross-file relation by their row in a file.
pub(super) fn cross_edges(
    files: &[Arc<IndexedFileV1>],
    edges: &[CanonicalRelationEdgeV1],
) -> Result<Vec<CrossEdge>, CodeIndexProductionErrorV1> {
    if edges.is_empty() {
        return Ok(Vec::new());
    }
    let count = files.iter().map(|file| file.symbols.len()).sum();
    let mut rows = HashMap::with_capacity(count);
    for (index, file) in files.iter().enumerate() {
        for (row, symbol) in file.symbols.iter().enumerate() {
            rows.insert(&symbol.occurrence, FileRow::new(index, row));
        }
    }
    let ends = |edge: &CanonicalRelationEdgeV1| {
        let from = rows.get(&edge.from_occurrence)?;
        let to = rows.get(&edge.to_occurrence)?;
        Some(CrossEdge::new(
            *from,
            *to,
            edge.kind,
            edge.authority,
            edge.evidence_span,
        ))
    };
    edges
        .iter()
        .map(ends)
        .collect::<Option<_>>()
        .ok_or_else(|| {
            CodeIndexProductionErrorV1::Contract("a relation names an unknown symbol".to_owned())
        })
}

/// The relation tables in the order Blood sealed.
pub(super) fn edge_evidence(
    files: &[Arc<IndexedFileV1>],
    order: &[FileRow],
    sealed: &[StoredEdge],
) -> Result<RelationTables, CodeIndexProductionErrorV1> {
    let abstention_count = files
        .iter()
        .fold(0usize, |n, f| n.saturating_add(f.edge_abstentions.len()));
    let occurrence = |symbol: usize| {
        let at = order[symbol];
        files[at.file()].symbols[at.row()].occurrence.clone()
    };
    let edges = Records::seal(
        sealed.len(),
        sealed.iter().map(|edge| {
            let [from_occurrence, to_occurrence] = edge.ends().map(occurrence);
            CanonicalRelationEdgeV1 {
                from_occurrence,
                to_occurrence,
                kind: edge.kind(),
                authority: edge.authority(),
                evidence_span: edge.span(),
            }
        }),
        |_| {},
    )?;
    let abstentions = Records::seal(
        abstention_count,
        files
            .iter()
            .flat_map(|file| file.edge_abstentions.iter().cloned()),
        |rows| rows.sort(),
    )?;
    Ok(RelationTables { edges, abstentions })
}

/// Resolution admits
/// every retained output before growing or cloning it. The callback receives
/// cumulative live bytes in addition to the caller's retained files.
pub(super) fn resolve_cross_file_references_charged(
    files: &[Arc<IndexedFileV1>],
    control: &dyn CodeIndexExecutionControlV1,
    retain_output: &mut dyn FnMut(u64) -> Result<(), CodeIndexProductionErrorV1>,
    observe_file: &mut dyn FnMut() -> Result<(), CodeIndexProductionErrorV1>,
) -> Result<Vec<CanonicalRelationEdgeV1>, CodeIndexProductionErrorV1> {
    let mut retained = 0_usize;
    let mut charge = |bytes: ResolutionMemoryChangeV1| {
        bytes.apply_with(&mut retained, |retained| {
            retain_output(u64::try_from(retained).map_err(|_| {
                CodeIndexProductionErrorV1::Contract(
                    "resolution output charge exceeds u64".to_owned(),
                )
            })?)
        })
    };
    let modules = ResolutionModulesV1::new_charged(files, &mut charge, control)?;
    let cross = CrossBindings::resolve(files, false, &mut charge, control)?;
    let index_bytes = retained;
    let mut edges = Vec::new();
    for index in 0..files.len() {
        let output_bytes = vec_bytes(&edges, edges.capacity(), edge_heap_bytes);
        let mut file_bytes = 0_usize;
        let file_edges = resolve_one_file_cross_file_references(
            files,
            &modules,
            &cross,
            index,
            &mut |bytes: ResolutionMemoryChangeV1| {
                bytes.apply_with(&mut file_bytes, |file_bytes| {
                    retain_output(
                        u64::try_from(
                            index_bytes
                                .saturating_add(output_bytes)
                                .saturating_add(file_bytes),
                        )
                        .map_err(|_| {
                            CodeIndexProductionErrorV1::Contract(
                                "resolution output charge exceeds u64".to_owned(),
                            )
                        })?,
                    )
                })
            },
        )?;
        let mut cumulative = index_bytes
            .saturating_add(output_bytes)
            .saturating_add(file_bytes);
        let mut reserve = |bytes: ResolutionMemoryChangeV1| {
            bytes.apply_with(&mut cumulative, |cumulative| {
                retain_output(u64::try_from(cumulative).map_err(|_| {
                    CodeIndexProductionErrorV1::Contract(
                        "resolution output charge exceeds u64".to_owned(),
                    )
                })?)
            })
        };
        reserve_resolution_vec(&mut edges, file_edges.len(), &mut reserve)?;
        edges.extend(file_edges);
        // A real file's cross-reference decisions and their admitted output
        // are complete.
        observe_file()?;
    }
    if files.iter().any(|file| !file.go_method_sets.is_empty()) {
        let mut cumulative =
            index_bytes.saturating_add(vec_bytes(&edges, edges.capacity(), edge_heap_bytes));
        let mut charge = |bytes: ResolutionMemoryChangeV1| {
            bytes.apply_with(&mut cumulative, |cumulative| {
                retain_output(u64::try_from(cumulative).map_err(|_| {
                    CodeIndexProductionErrorV1::Contract(
                        "resolution output charge exceeds u64".to_owned(),
                    )
                })?)
            })
        };
        let satisfaction = super::go_satisfaction::go_satisfaction_charged(
            files,
            &modules.modules,
            &mut charge,
            control,
        )?;
        reserve_resolution_vec(&mut edges, satisfaction.len(), &mut charge)?;
        edges.extend(satisfaction);
    }
    let sort_bytes = index_bytes
        .saturating_add(vec_bytes(&edges, edges.capacity(), edge_heap_bytes))
        .saturating_add(
            edges
                .len()
                .div_ceil(2)
                .saturating_mul(std::mem::size_of::<CanonicalRelationEdgeV1>()),
        );
    retain_output(u64::try_from(sort_bytes).map_err(|_| {
        CodeIndexProductionErrorV1::Contract("resolution sort charge exceeds u64".to_owned())
    })?)?;
    edges.sort_by(edge_order);
    edges.dedup();
    drop(modules);
    drop(cross);
    retain_output(
        u64::try_from(vec_bytes(&edges, edges.capacity(), edge_heap_bytes)).map_err(|_| {
            CodeIndexProductionErrorV1::Contract("resolution output charge exceeds u64".to_owned())
        })?,
    )?;
    Ok(edges)
}

struct ResolutionModulesV1 {
    typescript: BindingIndex,
    modules: BindingIndex,
}

impl ResolutionModulesV1 {
    fn new_charged(
        files: &[Arc<IndexedFileV1>],
        charge: &mut dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), CodeIndexProductionErrorV1>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        Ok(Self {
            typescript: BindingIndex::references(files, Group::TypeScript, charge, control)?,
            modules: BindingIndex::references(files, Group::Modules, charge, control)?,
        })
    }
}

/// Resolve one file's retained unresolved references against the whole staged
/// file set.
fn resolve_one_file_cross_file_references(
    files: &[Arc<IndexedFileV1>],
    modules: &ResolutionModulesV1,
    cross: &CrossBindings,
    index: usize,
    charge: &mut dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), CodeIndexProductionErrorV1>,
) -> Result<Vec<CanonicalRelationEdgeV1>, CodeIndexProductionErrorV1> {
    let language = files[index].language.as_str();
    let mut edges = Vec::new();
    for (ordinal, reference) in files[index].unresolved_references.iter().enumerate() {
        if reference.ambiguous_local {
            continue;
        }
        let mut bind = |target: SymbolOccurrenceId| -> Result<(), CodeIndexProductionErrorV1> {
            reserve_resolution_vec(&mut edges, 1, charge)?;
            charge(ResolutionMemoryChangeV1::Retain(edge_endpoint_heap_bytes(
                &reference.from_occurrence,
                &target,
            )))?;
            edges.push(CanonicalRelationEdgeV1 {
                from_occurrence: reference.from_occurrence.clone(),
                to_occurrence: target,
                kind: reference.kind,
                authority: EdgeAuthorityV1::NameResolved,
                evidence_span: reference.evidence_span,
            });
            Ok(())
        };
        if is_module_import_language(language) {
            if let Some(id) = modules
                .modules
                .reference(index, ordinal)?
                .occurrence(files)?
            {
                bind(id)?;
            }
            continue;
        }
        if is_typescript_family(language) {
            let answer = modules.typescript.reference(index, ordinal)?;
            if answer.is_receiver() || !reference.reference_name.contains("::") {
                if (answer.is_receiver() || answer.file as usize != index)
                    && let Some(id) = answer.occurrence(files)?
                {
                    bind(id)?;
                }
                continue;
            }
        }
        // A name with several candidates binds none of them.
        for (target, symbol) in cross.targets(index, ordinal).flatten() {
            bind(files[target].symbols[symbol].occurrence.clone())?;
        }
    }
    Ok(edges)
}
