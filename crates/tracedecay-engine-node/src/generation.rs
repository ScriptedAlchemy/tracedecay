use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroU64;
use std::sync::Arc;

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::extract::ParseOutcomeV1;
use tracedecay_code_index::production::{
    CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexGenerationScopeV1,
    CodeIndexProductionConfigV1, CodeIndexProductionErrorV1, CodeIndexProductionOwnerV1,
    CodeIndexRepositoryParseIdentityV1, MemorySealedPublicationStoreV1,
};
use tracedecay_code_index::{is_test_file, is_test_marker};
use tracedecay_domain::{
    ChunkerRevision, CodeSnapshotV1, CommitId, ProjectionKeyV1, ProjectionKindV1,
    RepositoryDirtyStateV1, SnapshotFileDispositionV1, canonical_sha256,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, ResidentMemoryComponentIdV1, ResidentMemoryKeyV1,
    ResidentMemoryReservationV1,
};

use crate::accounts::{Account, account};
use crate::capture::{Capture, PreparedFile, SourceFile, capture};
use crate::facts::{self, Facts, Syntax};
use crate::selector::{GenerationIndex, Query, Reached, Selection, Summary};
use crate::traversal::{Direction, Follow, Graph, Node};
use crate::{Control, Scope, native_error, production_error};

const RESULT_LIMIT: usize = 256;

#[napi(object, object_from_js = false)]
#[derive(Clone)]
pub struct NotRead {
    pub path: String,
    pub reason: String,
}

#[napi(object, object_from_js = false)]
#[derive(Clone)]
pub struct Coverage {
    pub not_read: Vec<NotRead>,
    pub state: String,
    pub scope: String,
    pub relation_semantics: String,
    pub files_listed: u32,
    pub files_indexed: u32,
    pub files_partial: u32,
    pub files_unsupported: u32,
    pub edge_abstentions: u32,
    pub test_provider_state: String,
    pub test_attribution_limited: bool,
    pub result_limit_reached: bool,
}

#[napi(object, object_from_js = false)]
pub struct Indexed {
    pub generation: String,
    pub head_commit: Option<String>,
    pub partial_paths: Vec<String>,
    pub coverage: Coverage,
}

#[napi(object, object_from_js = false)]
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

struct Sealed {
    publication: MemorySealedPublicationStoreV1,
    index: GenerationIndex,
    _resident_memory: ResidentMemoryReservationV1,
}

pub(crate) struct Generation {
    id: String,
    // Absent when no source could be read. A seal needs at least one language,
    // but the caller still needs the reason each file was left out.
    sealed: Option<Sealed>,
    prepared: BTreeMap<String, PreparedFile>,
    coverage: Coverage,
}

/// Replace the previous generation with one that has only omissions.
fn unread_generation(
    snapshot: &CodeSnapshotV1,
    prepared: BTreeMap<String, PreparedFile>,
    not_read: Vec<NotRead>,
) -> Result<(Generation, Indexed)> {
    let omissions = not_read
        .iter()
        .map(|row| (&row.path, &row.reason))
        .collect::<Vec<_>>();
    let id = canonical_sha256(&(
        "node.unread-generation.v1",
        &snapshot.content_identity,
        omissions,
    ))
    .map_err(native_error)?
    .to_string();
    // Only unsupported files can be captured when nothing was readable.
    let unsupported = snapshot.files.len();
    let coverage = Coverage {
        state: "partial".to_owned(),
        scope: "supplied_files".to_owned(),
        relation_semantics: "static_candidates".to_owned(),
        files_listed: (unsupported + not_read.len()) as u32,
        files_indexed: 0,
        not_read,
        files_partial: 0,
        files_unsupported: unsupported as u32,
        edge_abstentions: 0,
        test_provider_state: "unavailable".to_owned(),
        test_attribution_limited: false,
        result_limit_reached: false,
    };
    let indexed = Indexed {
        generation: id.clone(),
        head_commit: snapshot.source_revision.as_ref().map(ToString::to_string),
        partial_paths: Vec::new(),
        coverage: coverage.clone(),
    };
    Ok((
        Generation {
            id,
            sealed: None,
            prepared,
            coverage,
        },
        indexed,
    ))
}

fn production_config(scope: &Scope) -> Result<CodeIndexProductionConfigV1> {
    Ok(CodeIndexProductionConfigV1 {
        include_submodules: false,
        project_id: scope.project.clone(),
        repository: scope.repository.clone(),
        chunker_revision: ChunkerRevision::new("chunker.node.v1").map_err(native_error)?,
        max_snapshot_age_micros: None,
    })
}

fn build_request(
    snapshot: CodeSnapshotV1,
    captured_files: Vec<CodeIndexCapturedFileV1>,
    memory: &Arc<ProcessResidentMemoryV1>,
) -> Result<CodeIndexBuildRequestV1> {
    Ok(CodeIndexBuildRequestV1 {
        resident_memory: Arc::clone(memory),
        sealed_at: snapshot.captured_at,
        snapshot,
        captured_files,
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
    })
}

/// The declarations of `files` with the identities an index gives them, but no
/// relations. A search shows nothing else, and this takes a fraction of a build.
#[napi(object, object_from_js = false)]
pub struct Outline {
    pub files: Vec<facts::File>,
    pub symbols: Vec<facts::Symbol>,
    pub coverage: Coverage,
    pub partial_paths: Vec<String>,
}

pub(crate) fn outline(
    scope: &Scope,
    files: Vec<SourceFile>,
    commit: Option<CommitId>,
    memory: &Arc<ProcessResidentMemoryV1>,
    control: &Control,
) -> Result<Outline> {
    let Capture {
        snapshot,
        mut prepared,
        mut not_read,
    } = capture(
        files,
        None,
        scope.repository.clone(),
        scope.worktree.clone(),
        commit,
        control,
    )?;
    let captured = prepared
        .values_mut()
        .filter_map(|row| row.captured.take())
        .collect::<Vec<_>>();
    let rows = snapshot
        .files
        .iter()
        .map(|row| (row.logical_path.clone(), row.clone()))
        .collect::<BTreeMap<_, _>>();
    let listed = rows.len() + not_read.len();
    let outlines = if captured.is_empty() {
        Vec::new()
    } else {
        CodeIndexProductionOwnerV1::new(
            production_config(scope)?,
            MemorySealedPublicationStoreV1::default(),
        )
        .map_err(native_error)?
        .without_clone_bodies()
        .outline(build_request(snapshot, captured, memory)?, control)
        .map_err(production_error)?
    };
    let (mut files, mut symbols, mut partial_paths) = (Vec::new(), Vec::new(), Vec::new());
    for outline in outlines {
        control.checkpoint()?;
        match outline.parse_outcome {
            ParseOutcomeV1::NotRead { reason } => {
                not_read.push(NotRead {
                    path: outline.path,
                    reason,
                });
                continue;
            }
            ParseOutcomeV1::Partial { .. } => partial_paths.push(outline.path.clone()),
            _ => {}
        }
        let row = rows
            .get(&outline.path)
            .ok_or_else(|| native_error("outlined a file that was not supplied"))?;
        files.push(facts::file(row)?);
        let test_file = is_test_file(&outline.path);
        let markers = outline
            .symbols
            .iter()
            .filter(|(symbol, _)| is_test_marker(symbol))
            .map(|(symbol, _)| &symbol.occurrence)
            .collect::<BTreeSet<_>>();
        let tests = outline
            .annotated
            .iter()
            .filter(|(marker, _)| markers.contains(marker))
            .map(|(_, declaration)| declaration)
            .collect::<BTreeSet<_>>();
        for (symbol, span) in &outline.symbols {
            let test = test_file || tests.contains(&symbol.occurrence);
            symbols.push(facts::symbol(symbol, &outline.path, *span, test));
        }
    }
    let unsupported = rows
        .values()
        .filter(|row| row.disposition == SnapshotFileDispositionV1::UnsupportedLanguage)
        .count();
    let coverage = Coverage {
        state: "partial".to_owned(),
        scope: "supplied_files".to_owned(),
        relation_semantics: "static_candidates".to_owned(),
        files_listed: listed as u32,
        files_indexed: files.len() as u32,
        not_read,
        files_partial: partial_paths.len() as u32,
        files_unsupported: unsupported as u32,
        edge_abstentions: 0,
        test_provider_state: "unavailable".to_owned(),
        test_attribution_limited: false,
        result_limit_reached: false,
    };
    Ok(Outline {
        files,
        symbols,
        coverage,
        partial_paths,
    })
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
        prepared,
        mut not_read,
    } = capture(
        files,
        previous.map(|generation| &generation.prepared),
        scope.repository.clone(),
        scope.worktree.clone(),
        commit,
        control,
    )?;
    if !prepared.values().any(|row| row.captured.is_some()) {
        return unread_generation(&snapshot, prepared, not_read);
    }
    let config = production_config(scope)?;
    let generation_scope = CodeIndexGenerationScopeV1::for_snapshot(&snapshot);
    let operation = memory.begin_operation();
    // Share only the incumbent's immutable packs. Publication happens in an
    // independent slot, so cancellation or a failed decode cannot replace it.
    let store = match previous.and_then(|generation| generation.sealed.as_ref()) {
        Some(previous) => previous.publication.fork_active(
            &generation_scope,
            &previous.index.sealed.manifest().generation_id,
            &operation,
        ),
        None => Ok(MemorySealedPublicationStoreV1::default()),
    }
    .map_err(production_error)?;
    let mut owner = CodeIndexProductionOwnerV1::new(config, store.clone())
        .map_err(native_error)?
        .without_clone_bodies();
    // Captured bytes request extraction, even during a cold fallback. Reuse only
    // rows matched against the decoded seal after the owner's compatibility check.
    let incumbent = if let Some(previous) = previous
        && owner
            .active_generation(&generation_scope, &operation)
            .map_err(production_error)?
            .is_some()
    {
        Some(&previous.prepared)
    } else {
        None
    };
    let captured_files = prepared
        .iter()
        .filter_map(|(path, row)| {
            let prior = incumbent.and_then(|files| files.get(path));
            if prior.is_some_and(|prior| prior.file == row.file) {
                None
            } else {
                row.captured.clone()
            }
        })
        .collect();
    let request = build_request(snapshot, captured_files, memory)?;
    let published = owner
        .build_and_publish(request, control)
        .map_err(production_error)?;
    control.checkpoint()?;
    let sealed = store
        .decode(published.manifest_bytes(), &operation, control)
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
    let mut index = GenerationIndex::prepare(sealed, &prepared, control)?;
    match index.sealed.prepare_test_attribution(control) {
        Ok(_) => index.limited_test_roots = None,
        // Keep the conservative candidates in place of the full attribution.
        Err(CodeIndexProductionErrorV1::TestAttributionLimit) => {}
        Err(error) => return Err(production_error(error)),
    }
    let test_attribution_limited = index.limited_test_roots.is_some();
    let resident_bytes = NonZeroU64::new(
        index.retained_bytes().saturating_add(
            prepared
                .values()
                .map(PreparedFile::retained_source_bytes)
                .sum(),
        ),
    )
    .ok_or_else(|| native_error("indexed generation reported no resident bytes"))?;
    let sealed = &index.sealed;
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
    let listed = files.len() + not_read.len();
    not_read.extend(sealed.analysis_coverage().filter_map(
        |(path, batch)| match &batch.parse_outcome {
            ParseOutcomeV1::NotRead { reason } => Some(NotRead {
                path: path.to_owned(),
                reason: reason.clone(),
            }),
            _ => None,
        },
    ));
    let coverage = Coverage {
        state: "partial".to_owned(),
        scope: "supplied_files".to_owned(),
        relation_semantics: "static_candidates".to_owned(),
        files_listed: listed as u32,
        files_indexed: index.indexed_count(),
        not_read,
        files_partial: sealed.coverage().files_partial as u32,
        files_unsupported: files
            .iter()
            .filter(|file| file.disposition == SnapshotFileDispositionV1::UnsupportedLanguage)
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
        partial_paths: sealed
            .analysis_coverage()
            .filter(|(_, batch)| matches!(batch.parse_outcome, ParseOutcomeV1::Partial { .. }))
            .map(|(path, _)| path.to_owned())
            .collect(),
        coverage: coverage.clone(),
    };
    Ok((
        Generation {
            id: indexed.generation.clone(),
            sealed: Some(Sealed {
                index,
                publication,
                _resident_memory: resident_memory,
            }),
            prepared,
            coverage,
        },
        indexed,
    ))
}

impl Generation {
    pub(crate) fn facts(&self, control: &Control, resolve_imports: bool) -> Result<Facts> {
        match &self.sealed {
            Some(sealed) => facts::read(&sealed.index, &self.prepared, control, resolve_imports),
            None => Ok(Facts::default()),
        }
    }

    pub(crate) fn syntax(&self, path: &str, control: &Control) -> Result<Syntax> {
        facts::syntax(
            self.sealed
                .as_ref()
                .filter(|sealed| sealed.index.admitted(path))
                .and_then(|_| self.prepared.get(path)),
            control,
        )
    }

    pub(crate) fn select(&self, query: &Query, control: &Control) -> Result<Selection> {
        match &self.sealed {
            Some(sealed) => sealed.index.select(&self.prepared, query, control),
            None => Ok(Selection::empty(Summary::default(), query.operation)),
        }
    }

    pub(crate) fn reached(&self, query: &Query, control: &Control) -> Result<Vec<Reached>> {
        match &self.sealed {
            Some(sealed) => Ok(sealed
                .index
                .reached(query, control)?
                .0
                .into_iter()
                .map(|(_, row)| row)
                .collect()),
            None => Ok(Vec::new()),
        }
    }

    pub(crate) fn account(
        &self,
        query: &Query,
        sources: Vec<(String, String)>,
        root: &str,
        others: &[String],
        control: &Control,
    ) -> Result<Account> {
        match &self.sealed {
            Some(sealed) => account(
                &sealed.index,
                &self.prepared,
                query,
                sources,
                root,
                others,
                control,
            ),
            None => Ok(Account {
                truncated: true,
                ..Account::default()
            }),
        }
    }

    pub(crate) fn impact(
        &self,
        path: &str,
        name: Option<&str>,
        control: &Control,
    ) -> Result<Impact> {
        let mut result = Impact {
            generation: self.id.clone(),
            path: path.to_owned(),
            source_digest: None,
            selection: "file_not_indexed".to_owned(),
            symbols: Vec::new(),
            callers: Vec::new(),
            tests: Vec::new(),
            coverage: self.coverage.clone(),
        };
        let Some(Sealed { index, .. }) = &self.sealed else {
            return Ok(result);
        };
        let sealed = &index.sealed;
        let Some(file) = self
            .prepared
            .get(path)
            .map(|row| &row.file)
            .filter(|_| index.admitted(path))
        else {
            return Ok(result);
        };
        result.source_digest = Some(file.content_digest.to_string());

        let symbols = &sealed.symbols().symbols;
        let entry = |ordinal: usize| {
            let (path, _) = index.location(ordinal)?;
            let row = &symbols[ordinal];
            Some((
                path,
                row.simple_name.as_str(),
                row.start_line.saturating_add(1),
            ))
        };
        let related = |node: Node| match node {
            Node::Symbol(ordinal) => entry(ordinal).ok_or_else(|| {
                native_error("sealed relation references an unavailable symbol anchor")
            }),
            Node::File(_) => Err(native_error("a call names a file instead of a symbol")),
        };
        // Only bound the display rows. All matching occurrences still participate
        // in ambiguity checks, incoming calls and test attribution.
        let mut keep = |rows: &mut BTreeSet<_>, row| {
            rows.insert(row);
            if rows.len() > RESULT_LIMIT {
                rows.pop_last();
                result.coverage.result_limit_reached = true;
            }
        };
        let mut selected = BTreeSet::new();
        let mut targets = Vec::new();
        for ordinal in 0..symbols.len() {
            control.checkpoint()?;
            if index.declares(ordinal, Some(path), name)
                && let Some(row) = entry(ordinal)
            {
                targets.push(Node::Symbol(ordinal));
                keep(&mut selected, row);
            }
        }
        result.symbols = entries(selected);
        result.selection = match (name, targets.len()) {
            (None, _) => "file",
            (Some(_), 0) => "symbol_not_found",
            (Some(_), 1) => "symbol",
            (Some(_), _) => "symbol_ambiguous",
        }
        .to_owned();
        if targets.is_empty() || (name.is_some() && targets.len() > 1) {
            return Ok(result);
        }
        let mut calls = Graph::collect(
            index,
            Direction::Incoming,
            Follow::Calls,
            None,
            |_| true,
            control,
        )?;
        let known = index.tests(control)?;
        let walk = calls.walk(
            targets.iter().copied(),
            Follow::Calls,
            u32::MAX,
            usize::MAX,
            None,
            control,
        )?;
        let mut callers = BTreeSet::new();
        for &target in &targets {
            for &edge in calls.at(target) {
                keep(&mut callers, related(calls.edge(edge).source)?);
            }
        }
        result.callers = entries(callers);
        let mut tests = BTreeSet::new();
        for &node in &walk.visited {
            if matches!(node, Node::Symbol(ordinal) if known.contains(&ordinal)) {
                keep(&mut tests, related(node)?);
            }
        }
        result.tests = entries(tests);
        Ok(result)
    }
}

fn entries(rows: BTreeSet<(&str, &str, u32)>) -> Vec<Entry> {
    rows.into_iter()
        .map(|(path, name, line)| Entry {
            path: path.to_owned(),
            name: name.to_owned(),
            line,
        })
        .collect()
}
