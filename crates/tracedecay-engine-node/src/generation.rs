use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::num::NonZeroU64;
use std::sync::Arc;

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::extract::ParseOutcomeV1;
use tracedecay_code_index::production::{
    CodeIndexBuildRequestV1, CodeIndexGenerationScopeV1, CodeIndexProductionConfigV1,
    CodeIndexProductionOwnerV1, CodeIndexPublishedGenerationV1, CodeIndexRepositoryParseIdentityV1,
    MemorySealedPublicationStoreV1,
};
use tracedecay_code_index::test_attribution::GenerationTestJoinDispositionV1;
use tracedecay_code_index::{is_test_file, is_test_marker};
use tracedecay_domain::{
    ChunkerRevision, CommitId, PolicyRevisionId, PrivacyDomainId, ProjectionKeyV1,
    ProjectionKindV1, RelationEdgeKindV1, RepositoryDirtyStateV1, SnapshotFileDispositionV1,
    SymbolOccurrenceId, canonical_sha256,
};
use tracedecay_runtime_core::resident_memory::{
    ProcessResidentMemoryV1, ResidentMemoryComponentIdV1, ResidentMemoryKeyV1,
    ResidentMemoryReservationV1,
};

use crate::capture::{Capture, PreparedFile, SourceFile, SourceWindow, capture};
use crate::facts::{self, Facts};
use crate::selector::SelectorIndex;
use crate::{Control, Scope, native_error, production_error};

const RESULT_LIMIT: usize = 256;
const MAX_TEST_OCCURRENCE_PAIRS: u64 = 256 * 1024;

#[napi(object, object_from_js = false)]
#[derive(Clone)]
pub struct Coverage {
    pub state: String,
    pub scope: String,
    pub relation_semantics: String,
    pub files_listed: u32,
    pub files_indexed: u32,
    pub files_partial: u32,
    pub files_unsupported: u32,
    pub files_withheld: u32,
    pub edge_abstentions: u32,
    pub test_provider_state: String,
    pub test_attribution_limited: bool,
    pub result_limit_reached: bool,
}

#[napi(object, object_from_js = false)]
pub struct Indexed {
    pub generation: String,
    pub head_commit: Option<String>,
    pub source_windows: Vec<SourceWindow>,
    pub partial_paths: Vec<String>,
    pub coverage: Coverage,
}

#[napi(object, object_from_js = false)]
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Entry {
    pub path: String,
    pub name: String,
    pub line: u32,
}

#[napi(object, object_from_js = false)]
pub struct Impact {
    pub generation: String,
    pub path: String,
    pub source_digest: Option<String>,
    pub selection: String,
    pub symbols: Vec<Entry>,
    pub callers: Vec<Entry>,
    pub tests: Vec<Entry>,
    pub coverage: Coverage,
}

pub(crate) struct Generation {
    sealed: CodeIndexPublishedGenerationV1,
    publication: MemorySealedPublicationStoreV1,
    pub(crate) selector: SelectorIndex,
    prepared: BTreeMap<String, PreparedFile>,
    _resident_memory: ResidentMemoryReservationV1,
    coverage: Coverage,
}

pub(crate) fn build_generation(
    scope: &Scope,
    files: Vec<SourceFile>,
    commit: Option<CommitId>,
    previous: Option<&Generation>,
    memory: &Arc<ProcessResidentMemoryV1>,
    control: &Control,
) -> Result<(Generation, Indexed)> {
    let Capture {
        snapshot,
        captured_files,
        source_windows,
        presentation,
        prepared,
    } = capture(
        files,
        previous.map(|generation| &generation.prepared),
        scope.repository.clone(),
        scope.worktree.clone(),
        commit,
        control,
    )?;
    let config = CodeIndexProductionConfigV1 {
        include_submodules: false,
        project_id: scope.project.clone(),
        repository: scope.repository.clone(),
        sanitizer_revision: snapshot.sanitizer_revision.clone(),
        policy_revision: PolicyRevisionId::new("policy.node-source.v1").map_err(native_error)?,
        chunker_revision: ChunkerRevision::new("chunker.node.v1").map_err(native_error)?,
        privacy_domain: PrivacyDomainId::new(scope.repository.as_str()).map_err(native_error)?,
        privacy_key_epoch: 1,
        max_snapshot_age_micros: None,
    };
    let generation_scope = CodeIndexGenerationScopeV1::for_snapshot(&snapshot);
    let operation = memory.begin_operation();
    // Share only the incumbent's immutable packs. Publication happens in an
    // independent slot, so cancellation or a failed decode cannot replace it.
    let store = match previous {
        Some(previous) => previous.publication.fork_active(
            &generation_scope,
            &previous.sealed.manifest().generation_id,
            &operation,
        ),
        None => Ok(MemorySealedPublicationStoreV1::default()),
    }
    .map_err(production_error)?;
    let mut owner = CodeIndexProductionOwnerV1::new(config, store.clone()).map_err(native_error)?;
    let mut build_captured_files = captured_files.clone();
    if let Some(previous) = previous
        && owner
            .active_generation(&generation_scope, &operation)
            .map_err(production_error)?
            .is_some()
    {
        let incumbent_files = previous
            .sealed
            .snapshot()
            .files
            .iter()
            .map(|file| (&file.file_occurrence_id, file))
            .collect::<HashMap<_, _>>();
        let unchanged = snapshot
            .files
            .iter()
            .filter(|file| {
                incumbent_files
                    .get(&file.file_occurrence_id)
                    .is_some_and(|incumbent| *incumbent == *file)
            })
            .map(|file| &file.file_occurrence_id)
            .collect::<HashSet<_>>();
        // Captured bytes request extraction, including during a cold fallback.
        // Omit only identical rows after the canonical compatibility check so
        // the owner carries their sealed artifacts through either build path.
        build_captured_files.retain(|file| !unchanged.contains(&file.file_occurrence_id));
    }
    let request = CodeIndexBuildRequestV1 {
        resident_memory: Arc::clone(memory),
        sealed_at: snapshot.captured_at,
        snapshot,
        captured_files: build_captured_files,
        changed_files: BTreeSet::new(),
        invalidations: BTreeSet::new(),
        ignored_source_admissions: Vec::new(),
        repository_parse_identity: CodeIndexRepositoryParseIdentityV1 {
            include_submodules: false,
            tree: None,
            dirty: RepositoryDirtyStateV1::Dirty,
        },
        target_projection_key: ProjectionKeyV1 {
            kind: ProjectionKindV1::Lexical,
            schema_revision: "lexical.node.v1".to_owned(),
            profile_digest: canonical_sha256(&"lexical.node.v1").map_err(native_error)?,
        },
    };
    let published = owner
        .build_and_publish(request, control)
        .map_err(production_error)?;
    control.checkpoint()?;
    let sealed = store
        .decode(published.manifest_bytes(), &operation)
        .map_err(production_error)?;
    // The successor is self-contained. Retain exactly its current pack roster
    // and manifest, releasing superseded history before the candidate escapes.
    let publication = store
        .fork_active(
            &generation_scope,
            &sealed.manifest().generation_id,
            &operation,
        )
        .map_err(production_error)?;
    drop(published);
    drop(owner);
    drop(store);
    control.checkpoint()?;
    let test_attribution_limited = (potential_test_roots(&sealed, control)?.len() as u64)
        .saturating_mul(sealed.symbols().symbols.len() as u64)
        > MAX_TEST_OCCURRENCE_PAIRS;
    if !test_attribution_limited {
        sealed
            .prepare_test_attribution(control)
            .map_err(production_error)?;
    }
    let selector = SelectorIndex::prepare(
        &sealed,
        &captured_files,
        &presentation,
        &source_windows,
        control,
    )?;
    let resident_bytes = NonZeroU64::new(
        sealed
            .retained_bytes()
            .saturating_add(selector.retained_bytes())
            .saturating_add(
                prepared
                    .values()
                    .map(PreparedFile::retained_source_bytes)
                    .sum(),
            ),
    )
    .ok_or_else(|| native_error("indexed generation reported no resident bytes"))?;
    let resident_memory = memory
        .reserve(
            ResidentMemoryKeyV1 {
                project_id: scope.project.clone(),
                worktree_id: scope.worktree.clone(),
                generation_id: sealed.manifest().generation_id.clone(),
                component: ResidentMemoryComponentIdV1::new("node-decoded-generation")
                    .map_err(native_error)?,
            },
            resident_bytes,
        )
        .map_err(native_error)?;
    let provider = sealed.test_attribution_read();
    let provider_state = serde_json::to_value(provider.provider_state).map_err(native_error)?;
    let test_provider_state = provider_state
        .as_str()
        .ok_or_else(|| native_error("invalid test provider state"))?
        .to_owned();
    let files = &sealed.snapshot().files;
    let coverage = Coverage {
        state: "partial".to_owned(),
        scope: "supplied_files".to_owned(),
        relation_semantics: "static_candidates".to_owned(),
        files_listed: files.len() as u32,
        files_indexed: sealed.analysis_coverage().count() as u32,
        files_partial: sealed.coverage().files_partial as u32,
        files_unsupported: files
            .iter()
            .filter(|file| file.disposition == SnapshotFileDispositionV1::UnsupportedLanguage)
            .count() as u32,
        files_withheld: files
            .iter()
            .filter(|file| file.disposition == SnapshotFileDispositionV1::Ignored)
            .count() as u32,
        edge_abstentions: u32::try_from(sealed.edge_abstentions().len()).map_err(native_error)?,
        test_provider_state,
        test_attribution_limited,
        result_limit_reached: false,
    };
    let indexed = Indexed {
        generation: sealed.manifest().generation_id.to_string(),
        head_commit: sealed
            .snapshot()
            .source_revision
            .as_ref()
            .map(ToString::to_string),
        source_windows,
        partial_paths: sealed
            .analysis_coverage()
            .filter(|(_, batch)| matches!(batch.parse_outcome, ParseOutcomeV1::Partial { .. }))
            .map(|(path, _)| path.to_owned())
            .collect(),
        coverage: coverage.clone(),
    };
    Ok((
        Generation {
            sealed,
            publication,
            selector,
            prepared,
            _resident_memory: resident_memory,
            coverage,
        },
        indexed,
    ))
}

pub(crate) fn potential_test_roots<'a>(
    sealed: &'a CodeIndexPublishedGenerationV1,
    control: &Control,
) -> Result<HashSet<&'a SymbolOccurrenceId>> {
    // Each production test candidate can reach the entire graph. Count the
    // potential roots using the kernel's test markers and test-file predicate.
    let test_files = sealed
        .snapshot()
        .files
        .iter()
        .filter(|file| is_test_file(&file.logical_path))
        .map(|file| &file.file_occurrence_id)
        .collect::<HashSet<_>>();
    let mut roots = HashSet::new();
    for chunk in sealed.chunks().chunks() {
        control.checkpoint()?;
        if test_files.contains(&chunk.anchor.file_occurrence_id)
            && let Some(symbol) = &chunk.anchor.symbol_occurrence_id
        {
            roots.insert(symbol);
        }
    }
    let mut markers = HashSet::new();
    for symbol in &sealed.symbols().symbols {
        control.checkpoint()?;
        if is_test_marker(symbol) {
            markers.insert(&symbol.occurrence);
        }
    }
    for edge in sealed.edges() {
        control.checkpoint()?;
        if edge.kind == RelationEdgeKindV1::Annotates && markers.contains(&edge.from_occurrence) {
            roots.insert(&edge.to_occurrence);
        }
    }
    Ok(roots)
}

impl Generation {
    pub(crate) fn facts(&self, control: &Control, resolve_imports: bool) -> Result<Facts> {
        facts::read(
            &self.sealed,
            &self.prepared,
            control,
            resolve_imports,
            self.coverage.test_attribution_limited,
        )
    }

    pub(crate) fn sealed(&self) -> &CodeIndexPublishedGenerationV1 {
        &self.sealed
    }

    pub(crate) fn impact(
        &self,
        path: &str,
        name: Option<&str>,
        control: &Control,
    ) -> Result<Impact> {
        let files = &self.sealed.snapshot().files;
        let mut result = Impact {
            generation: self.sealed.manifest().generation_id.to_string(),
            path: path.to_owned(),
            source_digest: None,
            selection: "file_not_indexed".to_owned(),
            symbols: Vec::new(),
            callers: Vec::new(),
            tests: Vec::new(),
            coverage: self.coverage.clone(),
        };
        let Some(file) = files.iter().find(|file| {
            file.logical_path == path && file.disposition == SnapshotFileDispositionV1::Present
        }) else {
            return Ok(result);
        };
        result.source_digest = Some(file.content_digest.to_string());

        let paths = files
            .iter()
            .map(|file| (&file.file_occurrence_id, file.logical_path.as_str()))
            .collect::<HashMap<_, _>>();
        let mut by_occurrence = HashMap::new();
        for chunk in self.sealed.chunks().chunks() {
            control.checkpoint()?;
            if let Some(id) = &chunk.anchor.symbol_occurrence_id {
                let path = paths
                    .get(&chunk.anchor.file_occurrence_id)
                    .ok_or_else(|| native_error("sealed chunk references a missing file"))?;
                by_occurrence.insert(id, *path);
            }
        }
        let mut targets = HashSet::new();
        let mut symbols = HashMap::new();
        for symbol in &self.sealed.symbols().symbols {
            control.checkpoint()?;
            if let Some(&symbol_path) = by_occurrence.get(&symbol.occurrence) {
                symbols.insert(&symbol.occurrence, (symbol_path, symbol));
                if path == symbol_path
                    && name.is_none_or(|name| {
                        name == symbol.simple_name || name == symbol.qualified_name
                    })
                {
                    targets.insert(&symbol.occurrence);
                    result.symbols.push(Entry {
                        path: path.to_owned(),
                        name: symbol.simple_name.clone(),
                        line: symbol.start_line.saturating_add(1),
                    });
                }
            }
        }
        result.selection = match (name, targets.len()) {
            (None, _) => "file",
            (Some(_), 0) => "symbol_not_found",
            (Some(_), 1) => "symbol",
            (Some(_), _) => "symbol_ambiguous",
        }
        .to_owned();
        if targets.is_empty() || (name.is_some() && targets.len() > 1) {
            result.coverage.result_limit_reached = limit(&mut result.symbols);
            return Ok(result);
        }
        let entry = |id: &SymbolOccurrenceId| -> Result<Entry> {
            let (path, symbol) = symbols.get(id).ok_or_else(|| {
                native_error("sealed relation references an unavailable symbol anchor")
            })?;
            Ok(Entry {
                path: (*path).to_owned(),
                name: symbol.simple_name.clone(),
                line: symbol.start_line.saturating_add(1),
            })
        };
        let mut callers = HashSet::new();
        for edge in self.sealed.edges() {
            control.checkpoint()?;
            if edge.kind == RelationEdgeKindV1::Calls
                && targets.contains(&edge.to_occurrence)
                && callers.insert(&edge.from_occurrence)
            {
                result.callers.push(entry(&edge.from_occurrence)?);
            }
        }
        let attribution = self.sealed.test_attribution_read();
        if let Some(join) = &attribution.evidence {
            for record in &join.records {
                control.checkpoint()?;
                if matches!(
                    record.disposition,
                    GenerationTestJoinDispositionV1::Current { .. }
                ) {
                    for covered in &record.covered_occurrences {
                        control.checkpoint()?;
                        if targets.contains(&covered.occurrence_id) {
                            result
                                .tests
                                .push(entry(&record.attribution.test_occurrence)?);
                            break;
                        }
                    }
                }
            }
        } else if !self.coverage.test_attribution_limited {
            return Err(native_error("generation test attribution unavailable"));
        }
        result.coverage.result_limit_reached =
            limit(&mut result.symbols) | limit(&mut result.callers) | limit(&mut result.tests);
        Ok(result)
    }
}

fn limit(entries: &mut Vec<Entry>) -> bool {
    entries.sort_unstable();
    entries.dedup();
    let capped = entries.len() > RESULT_LIMIT;
    entries.truncate(RESULT_LIMIT);
    capped
}
