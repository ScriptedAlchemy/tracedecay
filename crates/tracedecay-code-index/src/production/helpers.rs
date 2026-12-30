use super::resolution_view::ResolutionMemoryChangeV1;
use super::*;

use std::collections::{BTreeMap, BTreeSet, HashSet};
use tracedecay_domain::{CodeSourceOmissionReasonV1, EdgeAuthorityV1, RelationEdgeKindV1};

use crate::chunks::is_typescript_family;
use crate::production::binding_facts::is_module_import_language;
use crate::production::resolution_view::{ResolutionFileV1, SymbolNames, reserve_resolution_vec};

/// Pin one descriptor registry to the languages this generation can actually
/// index. The same registry instance shape is used by intake, generation
/// sealing, and capability emission, so capability pins cannot disagree with
/// the generation's language revision set.
pub(crate) fn registry_for_snapshot(
    snapshot: &CodeSnapshotV1,
) -> Result<StaticLanguageRegistry, CodeIndexProductionErrorV1> {
    compiled_snapshot_registry(snapshot)?.ok_or_else(|| {
        CodeIndexProductionErrorV1::Contract(
            "present snapshot language has no compiled descriptor".to_owned(),
        )
    })
}

// A prior snapshot may name a grammar absent from this build. That makes
// the generation stale. Failure to construct the registry aborts the build.
fn compiled_snapshot_registry(
    snapshot: &CodeSnapshotV1,
) -> Result<Option<StaticLanguageRegistry>, CodeIndexProductionErrorV1> {
    let available = StaticLanguageRegistry::try_new()?;
    let mut languages = BTreeSet::new();
    for file in &snapshot.files {
        if file.disposition == SnapshotFileDispositionV1::Present {
            let language = file.language.clone().ok_or_else(|| {
                CodeIndexProductionErrorV1::Contract(
                    "present snapshot file has no declared language".to_owned(),
                )
            })?;
            languages.insert(language);
        }
    }
    if languages.is_empty() {
        return Err(CodeIndexInputErrorV1::NoExtractableFiles.into());
    }
    let mut descriptors = Vec::with_capacity(languages.len());
    for language in languages {
        let Some(descriptor) = available.descriptor(&language) else {
            return Ok(None);
        };
        descriptors.push(descriptor.clone());
    }
    let registry = StaticLanguageRegistry::try_from_descriptors(descriptors)
        .map_err(LanguageRegistryError::from)?;
    Ok(Some(registry))
}

/// Whether a generation's language pins match the currently compiled
/// descriptors for every present file in its authenticated snapshot.
pub fn generation_language_revisions_are_current(
    manifest: &CodeGenerationManifestV1,
    snapshot: &CodeSnapshotV1,
) -> Result<bool, CodeIndexProductionErrorV1> {
    let Some(registry) = compiled_snapshot_registry(snapshot)? else {
        return Ok(false);
    };
    generation_language_revisions_match(manifest, &registry)
        .map_err(CodeIndexProductionErrorV1::Capability)
}

pub(crate) fn captured_files(
    snapshot: &CodeSnapshotV1,
    captured: Vec<CodeIndexCapturedFileV1>,
) -> Result<BTreeMap<FileOccurrenceId, CodeIndexCapturedFileV1>, CodeIndexInputErrorV1> {
    let present = snapshot
        .files
        .iter()
        .filter(|file| file.disposition == SnapshotFileDispositionV1::Present)
        .map(|file| (file.file_occurrence_id.clone(), file))
        .collect::<BTreeMap<_, _>>();
    let mut captured_files = BTreeMap::new();
    for captured in captured {
        let Some(file) = present.get(&captured.file_occurrence_id) else {
            return Err(CodeIndexInputErrorV1::UnexpectedCapturedFile);
        };
        if content_digest(&captured.source_bytes) != file.content_digest {
            return Err(CodeIndexInputErrorV1::ContentDigestMismatch);
        }
        if captured_files
            .insert(captured.file_occurrence_id.clone(), captured)
            .is_some()
        {
            return Err(CodeIndexInputErrorV1::DuplicateCapturedFile);
        }
    }
    Ok(captured_files)
}

pub(crate) fn coverage_summary(
    snapshot: &CodeSnapshotV1,
    files: &[Arc<FileGenerationArtifactsV1>],
) -> CoverageSummaryV1 {
    let mut coverage = snapshot_coverage(snapshot);
    for file in files {
        coverage = add_coverage(coverage, file_coverage(file));
    }
    coverage
}

/// What one file's extraction contributes to its generation's coverage.
pub(crate) fn file_coverage(file: &FileGenerationArtifactsV1) -> CoverageSummaryV1 {
    let mut coverage = CoverageSummaryV1 {
        ranges_unsupported: u64::try_from(
            file.extraction.error_ranges.len() + file.extraction.unsupported_ranges.len(),
        )
        .unwrap_or(u64::MAX),
        ..CoverageSummaryV1::default()
    };
    match &file.artifacts.chunks.document.eligibility {
        CodeSearchEligibilityV1::Eligible => {}
        CodeSearchEligibilityV1::Excluded { .. } => coverage.files_excluded += 1,
        CodeSearchEligibilityV1::Partial { .. } => coverage.files_partial += 1,
    }
    coverage
}

pub(super) fn add_coverage(left: CoverageSummaryV1, right: CoverageSummaryV1) -> CoverageSummaryV1 {
    CoverageSummaryV1 {
        files_eligible: left.files_eligible.saturating_add(right.files_eligible),
        files_excluded: left.files_excluded.saturating_add(right.files_excluded),
        files_partial: left.files_partial.saturating_add(right.files_partial),
        files_unsupported: left
            .files_unsupported
            .saturating_add(right.files_unsupported),
        ranges_excluded: left.ranges_excluded.saturating_add(right.ranges_excluded),
        ranges_unsupported: left
            .ranges_unsupported
            .saturating_add(right.ranges_unsupported),
    }
}
/// What a snapshot's rows contribute to coverage, before any file extracts.
fn snapshot_coverage(snapshot: &CodeSnapshotV1) -> CoverageSummaryV1 {
    let mut coverage = CoverageSummaryV1::default();
    for file in &snapshot.files {
        match &file.disposition {
            SnapshotFileDispositionV1::Present => coverage.files_eligible += 1,
            SnapshotFileDispositionV1::Ignored | SnapshotFileDispositionV1::Generated => {
                coverage.files_excluded += 1;
                coverage.ranges_excluded += 1;
            }
            SnapshotFileDispositionV1::Binary | SnapshotFileDispositionV1::UnsupportedLanguage => {
                coverage.files_unsupported += 1;
                coverage.ranges_unsupported += 1;
            }
            SnapshotFileDispositionV1::Deleted | SnapshotFileDispositionV1::Renamed => {}
        }
    }
    // Withheld sources already count through their `Ignored` row.
    coverage.files_unsupported += snapshot
        .omitted_sources
        .iter()
        .filter(|source| source.reason == CodeSourceOmissionReasonV1::UnrepresentablePath)
        .count() as u64;
    coverage
}

/// The projection request a generation seals for `changes`: an initial
/// replay of every chunk when the generation has no projected parent, and a
/// source edit over the parent's projection otherwise. A successor whose
/// projection key moved replays whole, so it is built without a parent.
pub(crate) fn projection_request(
    previous_projection_key: Option<ProjectionKeyV1>,
    target_projection_key: ProjectionKeyV1,
    changes: tracedecay_domain::ChangedCodeChunkSetV1,
) -> Result<ProjectionBatchRequestV1, CodeIndexProductionErrorV1> {
    let replay_reason = match &previous_projection_key {
        None => ProjectionReplayReasonV1::InitialProjection,
        Some(previous) if *previous == target_projection_key => {
            ProjectionReplayReasonV1::SourceEdit
        }
        Some(_) => {
            return Err(CodeIndexProductionErrorV1::Contract(
                "a source edit cannot change its projection key".to_owned(),
            ));
        }
    };
    let mut request = ProjectionBatchRequestV1 {
        request_digest: changes.manifest_digest.clone(),
        changes,
        previous_projection_key,
        target_projection_key,
        replay_reason,
    };
    request.request_digest = expected_request_digest(&request)
        .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
    Ok(request)
}

pub(crate) fn edge_order(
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

pub(super) fn edge_evidence<T: ResolutionFileV1>(
    files: &[T],
    cross_file: Vec<CanonicalRelationEdgeV1>,
) -> Result<RelationTables, CodeIndexProductionErrorV1> {
    let facts = files
        .iter()
        .map(ResolutionFileV1::binding)
        .collect::<Result<Vec<_>, _>>()?;
    let edge_count = facts
        .iter()
        .fold(cross_file.len(), |n, f| n.saturating_add(f.edges().len()));
    let abstention_count = facts
        .iter()
        .fold(0usize, |n, f| n.saturating_add(f.edge_abstentions().len()));
    let edges = Records::seal(
        edge_count,
        facts
            .iter()
            .flat_map(|file| file.edges().iter().cloned())
            .chain(cross_file),
        |rows| rows.sort_by(edge_order),
    )?;
    let abstentions = Records::seal(
        abstention_count,
        facts
            .iter()
            .flat_map(|file| file.edge_abstentions().iter().cloned()),
        |rows| rows.sort(),
    )?;
    Ok(RelationTables { edges, abstentions })
}

pub(super) fn resolution_hash_capacity(entries: usize) -> usize {
    if entries == 0 {
        0
    } else if entries < 4 {
        3
    } else {
        let buckets = entries
            .saturating_mul(8)
            .div_ceil(7)
            .checked_next_power_of_two()
            .unwrap_or(usize::MAX);
        buckets.saturating_sub(buckets / 8)
    }
}

/// Resolution admits
/// every retained output before growing or cloning it. The callback receives
/// cumulative live bytes in addition to the caller's retained files.
pub(super) fn resolve_cross_file_references_charged<T: ResolutionFileV1>(
    files: &[T],
    control: &dyn CodeIndexExecutionControlV1,
    retain_output: &mut dyn FnMut(u64) -> Result<(), CodeIndexProductionErrorV1>,
    observe_file: &mut dyn FnMut() -> Result<(), CodeIndexProductionErrorV1>,
) -> Result<CrossFileResolutionV1, CodeIndexProductionErrorV1> {
    #[cfg(test)]
    SEAL_REFERENCE_RESOLUTIONS.with(|resolutions| resolutions.set(resolutions.get() + 1));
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
    let mut gaps = Vec::new();
    let mut ambiguous_name_drops = 0_u64;
    for index in 0..files.len() {
        let output_bytes = super::resident_bytes::vec_bytes(
            &edges,
            edges.capacity(),
            super::resident_bytes::edge_heap_bytes,
        )
        .saturating_add(super::resident_bytes::vec_bytes(
            &gaps,
            gaps.capacity(),
            super::resident_bytes::unresolved_heap_bytes,
        ));
        let mut file_bytes = 0_usize;
        let (file_edges, file_gaps, drops) = resolve_one_file_cross_file_references(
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
        ambiguous_name_drops = ambiguous_name_drops.saturating_add(drops);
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
        reserve_resolution_vec(&mut gaps, file_gaps.len(), &mut reserve)?;
        edges.extend(file_edges);
        gaps.extend(file_gaps);
        // A real file's cross-reference decisions and their admitted output
        // are complete.
        observe_file()?;
    }
    let mut has_go = false;
    for file in files {
        if !file.binding()?.go_method_sets().is_empty() {
            has_go = true;
            break;
        }
    }
    if has_go {
        let mut cumulative = index_bytes
            .saturating_add(super::resident_bytes::vec_bytes(
                &edges,
                edges.capacity(),
                super::resident_bytes::edge_heap_bytes,
            ))
            .saturating_add(super::resident_bytes::vec_bytes(
                &gaps,
                gaps.capacity(),
                super::resident_bytes::unresolved_heap_bytes,
            ));
        let mut charge = |bytes: ResolutionMemoryChangeV1| {
            bytes.apply_with(&mut cumulative, |cumulative| {
                retain_output(u64::try_from(cumulative).map_err(|_| {
                    CodeIndexProductionErrorV1::Contract(
                        "resolution output charge exceeds u64".to_owned(),
                    )
                })?)
            })
        };
        let satisfaction =
            super::go_satisfaction::go_satisfaction_charged(files, &modules.modules, &mut charge)?;
        reserve_resolution_vec(&mut edges, satisfaction.edges.len(), &mut charge)?;
        reserve_resolution_vec(&mut gaps, satisfaction.gaps.len(), &mut charge)?;
        edges.extend(satisfaction.edges);
        gaps.extend(satisfaction.gaps);
    }
    let sort_bytes = index_bytes
        .saturating_add(super::resident_bytes::vec_bytes(
            &edges,
            edges.capacity(),
            super::resident_bytes::edge_heap_bytes,
        ))
        .saturating_add(super::resident_bytes::vec_bytes(
            &gaps,
            gaps.capacity(),
            super::resident_bytes::unresolved_heap_bytes,
        ))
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
        u64::try_from(
            super::resident_bytes::vec_bytes(
                &edges,
                edges.capacity(),
                super::resident_bytes::edge_heap_bytes,
            )
            .saturating_add(super::resident_bytes::vec_bytes(
                &gaps,
                gaps.capacity(),
                super::resident_bytes::unresolved_heap_bytes,
            )),
        )
        .map_err(|_| {
            CodeIndexProductionErrorV1::Contract("resolution output charge exceeds u64".to_owned())
        })?,
    )?;
    Ok(CrossFileResolutionV1 {
        edges,
        gaps,
        ambiguous_name_drops,
    })
}

/// The retained references a resolution pass decides: per file index, the
/// indices of its references to decide, ascending.
pub(crate) type ReferenceSelectionV1 = [(usize, Vec<usize>)];

/// A resolution: the cross-file edges, and the references the seal cannot
/// decide, each a disclosed gap: calls with more than one candidate, and, for
/// a whole-set pass, one row per interface whose implementors it cannot
/// decide.
pub(crate) struct CrossFileResolutionV1 {
    pub(crate) edges: Vec<CanonicalRelationEdgeV1>,
    pub(crate) gaps: Vec<CodeIndexUnresolvedReferenceV1>,
    pub(crate) ambiguous_name_drops: u64,
}

/// Preserve original file and reference ordinals across sparse selections.
fn selected_references<'f, T>(
    files: &'f [T],
    selection: Option<&ReferenceSelectionV1>,
) -> Result<Vec<(usize, usize, &'f CodeIndexUnresolvedReferenceV1)>, CodeIndexProductionErrorV1>
where
    T: ResolutionFileV1,
{
    let mut selected = Vec::new();
    match selection {
        None => {
            for (index, file) in files.iter().enumerate() {
                selected.extend(
                    file.binding()?
                        .unresolved_references()
                        .iter()
                        .enumerate()
                        .map(|(ordinal, reference)| (index, ordinal, reference)),
                );
            }
        }
        Some(selection) => {
            for (index, picks) in selection {
                let references = files[*index].binding()?.unresolved_references();
                selected.extend(picks.iter().map(|&pick| (*index, pick, &references[pick])));
            }
        }
    }
    Ok(selected)
}

pub(crate) struct ResolutionModulesV1 {
    typescript: BindingIndex,
    modules: BindingIndex,
}

impl ResolutionModulesV1 {
    pub(super) fn new_charged<T: ResolutionFileV1>(
        files: &[T],
        charge: &mut dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), CodeIndexProductionErrorV1>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        Ok(Self {
            typescript: BindingIndex::references(files, Group::TypeScript, charge, control)?,
            modules: BindingIndex::references(files, Group::Modules, charge, control)?,
        })
    }
}

/// Retained call sites whose import binding names project code the seal
/// could not bind. TypeScript-family: a relative, aliased, or
/// workspace-package specifier that reaches no indexed file, or a module that
/// does not define the imported name (a default import, an `export { x }` of
/// a name the module neither declares nor imports from project code).
/// Other languages report their gaps directly with each call decision.
/// These are the sites `callers` and `file_dependents` must disclose as gaps;
/// an import of an external dependency is not one of them.
/// `selection`, when given, limits the sites decided to its references.
pub(crate) fn unresolved_import_calls<T>(
    files: &[T],
    by_simple_name: &SymbolNames<'_>,
    selection: Option<&ReferenceSelectionV1>,
) -> Result<Vec<CodeIndexUnresolvedReferenceV1>, CodeIndexProductionErrorV1>
where
    T: ResolutionFileV1,
{
    let modules = ResolutionModulesV1::new_charged(
        files,
        &mut |_| Ok(()),
        &UninterruptibleCodeIndexControlV1,
    )?;
    unresolved_import_calls_with_modules(
        files,
        by_simple_name,
        &modules,
        selection,
        &mut |_| Ok(()),
    )
}

pub(super) fn unresolved_import_calls_with_modules<T: ResolutionFileV1>(
    files: &[T],
    by_simple_name: &SymbolNames<'_>,
    modules: &ResolutionModulesV1,
    selection: Option<&ReferenceSelectionV1>,
    charge: &mut dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), CodeIndexProductionErrorV1>,
) -> Result<Vec<CodeIndexUnresolvedReferenceV1>, CodeIndexProductionErrorV1> {
    let selected = selected_references(files, selection)?;
    let mut unresolved = Vec::new();
    for &(index, ordinal, reference) in &selected {
        if is_module_import_language(files[index].language())
            && modules.modules.reference(index, ordinal)?.missing_import()
        {
            reserve_resolution_vec(&mut unresolved, 1, charge)?;
            charge(ResolutionMemoryChangeV1::Retain(
                super::resident_bytes::unresolved_heap_bytes(reference),
            ))?;
            unresolved.push(reference.clone());
        }
    }
    let mut receiver_gaps = HashSet::new();
    for (index, ordinal, reference) in selected {
        if !is_typescript_family(files[index].language())
            || reference.kind != RelationEdgeKindV1::Calls
            || reference.reference_name.contains("::")
        {
            continue;
        }
        let answer = modules.typescript.reference(index, ordinal)?;
        // A missing import is always a gap. An unproven receiver is disclosed
        // once per caller and member when the project contains that name.
        let missing = if answer.possible_receiver_gap()
            && let Some((_, member)) = reference.reference_name.rsplit_once('.')
            && by_simple_name.contains(member)
        {
            receiver_gaps.insert((&reference.from_occurrence, member))
        } else {
            answer.missing_import()
        };
        if missing {
            reserve_resolution_vec(&mut unresolved, 1, charge)?;
            charge(ResolutionMemoryChangeV1::Retain(
                super::resident_bytes::unresolved_heap_bytes(reference),
            ))?;
            unresolved.push(reference.clone());
        }
    }
    Ok(unresolved)
}

/// Resolve one file's retained unresolved references against the whole staged
/// file set: the edges they bind, and the calls left ambiguous.
///
fn resolve_one_file_cross_file_references<T>(
    files: &[T],
    modules: &ResolutionModulesV1,
    cross: &CrossBindings,
    index: usize,
    charge: &mut dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), CodeIndexProductionErrorV1>,
) -> Result<
    (
        Vec<CanonicalRelationEdgeV1>,
        Vec<CodeIndexUnresolvedReferenceV1>,
        u64,
    ),
    CodeIndexProductionErrorV1,
>
where
    T: ResolutionFileV1,
{
    let language = files[index].language();
    let mut edges = Vec::new();
    let mut gaps = Vec::new();
    let mut ambiguous_name_drops = 0u64;
    for (ordinal, reference) in files[index]
        .binding()?
        .unresolved_references()
        .iter()
        .enumerate()
    {
        let mut bind=|target: tracedecay_domain::SymbolOccurrenceId| -> Result<(), CodeIndexProductionErrorV1>{
            reserve_resolution_vec(&mut edges,1,charge)?;
            charge(ResolutionMemoryChangeV1::Retain(super::resident_bytes::edge_endpoint_heap_bytes(&reference.from_occurrence,&target)))?;
            edges.push(CanonicalRelationEdgeV1 {
                from_occurrence: reference.from_occurrence.clone(),
                to_occurrence:target,
                kind:reference.kind,
                authority:EdgeAuthorityV1::NameResolved,
                evidence_span:reference.evidence_span,
            });
            Ok(())
        };
        let mut ambiguous = reference.ambiguous_local;
        if !ambiguous {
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
            for hit in cross.targets(index, ordinal) {
                match hit {
                    Some((target, symbol)) => bind(
                        files[target].binding()?.symbols()[symbol]
                            .occurrence
                            .clone(),
                    )?,
                    None => {
                        ambiguous_name_drops = ambiguous_name_drops.saturating_add(1);
                        ambiguous = true;
                    }
                }
            }
        }
        if ambiguous && reference.kind == RelationEdgeKindV1::Calls {
            reserve_resolution_vec(&mut gaps, 1, charge)?;
            charge(ResolutionMemoryChangeV1::Retain(
                super::resident_bytes::unresolved_heap_bytes(reference),
            ))?;
            gaps.push(reference.clone());
        }
    }
    Ok((edges, gaps, ambiguous_name_drops))
}

#[cfg(test)]
thread_local! {
    static SEAL_REFERENCE_RESOLUTIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(super) fn take_seal_reference_resolutions() -> usize {
    SEAL_REFERENCE_RESOLUTIONS.with(|resolutions| resolutions.replace(0))
}
