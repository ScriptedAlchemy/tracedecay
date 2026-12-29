use std::collections::BTreeSet;
mod assembly;
use assembly::Sealed;
use std::sync::Arc;

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::extract::ParseOutcomeV1;
use tracedecay_code_index::production::{
    CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexGenerationScopeV1,
    CodeIndexProductionConfigV1, CodeIndexProductionOwnerV1, CodeIndexRepositoryParseIdentityV1,
};
use tracedecay_code_index::{is_test_file, is_test_marker};
use tracedecay_domain::{
    ChunkerRevision, CodeSnapshotV1, CommitId, ProjectionKeyV1, ProjectionKindV1,
    RepositoryDirtyStateV1, SnapshotFileDispositionV1, canonical_sha256,
};
use tracedecay_process_resources::resident_memory::ProcessResidentMemoryV1;

use crate::accounts::{Account, account};
use crate::capture::{Capture, Roster, SourceFile, capture};
use crate::facts::{self, Facts, Syntax};
use crate::selector::{GenerationIndex, Query, Reached, Selection, Selector, Summary};
use crate::traversal::{Direction, Follow, Graph, GraphScope, Node, Report};
use crate::{Control, Scope, blood, native_error, production_error};

unsafe extern "C" {
    fn td_impact_rows(
        rows: *mut usize,
        limit: usize,
        context: usize,
        reader: usize,
        compare: usize,
    ) -> usize;
    fn td_impact_plan(named: bool, count: u64) -> u32;
}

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

pub(crate) struct Generation {
    id: String,
    // Absent when no source could be read. A seal needs at least one language,
    // but the caller still needs the reason each file was left out.
    sealed: Option<Sealed>,
    prepared: Roster,
    coverage: Coverage,
}

/// Replace the previous generation with one that has only omissions.
fn unread_generation(
    snapshot: &CodeSnapshotV1,
    prepared: Roster,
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
    let captured = prepared.take_sources();
    let listed = prepared.len() + not_read.len();
    let outlines = if captured.is_empty() {
        Vec::new()
    } else {
        CodeIndexProductionOwnerV1::new(production_config(scope)?)
            .map_err(native_error)?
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
        let row = prepared
            .get(&outline.path)
            .map(|row| &row.file)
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
    let unsupported = prepared
        .rows()
        .iter()
        .filter(|row| row.file.disposition == SnapshotFileDispositionV1::UnsupportedLanguage)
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
        mut prepared,
        mut not_read,
    } = capture(
        files,
        previous.map(|generation| &generation.prepared),
        scope.repository.clone(),
        scope.worktree.clone(),
        commit,
        control,
    )?;
    let config = production_config(scope)?;
    let generation_scope = CodeIndexGenerationScopeV1::for_snapshot(&snapshot);
    let owner = CodeIndexProductionOwnerV1::new(config).map_err(native_error)?;
    let previous_index = previous
        .and_then(|prior| prior.sealed.as_ref())
        .map(Sealed::index)
        .filter(|index| owner.can_reuse(&index.sealed, &generation_scope));
    control.checkpoint()?;
    let mut snapshot = Some(snapshot);
    let assembled = match assembly::build(
        &owner,
        previous_index,
        &mut snapshot,
        &mut prepared,
        scope,
        memory,
        control,
    )? {
        None => {
            return unread_generation(
                snapshot
                    .as_ref()
                    .ok_or_else(|| native_error("missing unread snapshot"))?,
                prepared,
                not_read,
            );
        }
        Some(value) => value,
    };
    let index = assembled.index();
    let test_attribution_limited = index.tests.limited();
    let sealed = &index.sealed;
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
    // Occurrence IDs include repository identity. Report paths in the same
    // order across hosts, even when they index the same files independently.
    let mut partial_paths: Vec<_> = sealed
        .analysis_coverage()
        .filter(|(_, batch)| matches!(batch.parse_outcome, ParseOutcomeV1::Partial { .. }))
        .map(|(path, _)| path.to_owned())
        .collect();
    partial_paths.sort_unstable();
    let indexed = Indexed {
        generation: sealed.manifest().generation_id.to_string(),
        head_commit: sealed
            .snapshot()
            .source_revision
            .as_ref()
            .map(ToString::to_string),
        partial_paths,
        coverage: coverage.clone(),
    };
    Ok((
        Generation {
            id: indexed.generation.clone(),
            sealed: Some(assembled),
            prepared,
            coverage,
        },
        indexed,
    ))
}

impl Generation {
    pub(crate) fn facts(&self, control: &Control, resolve_imports: bool) -> Result<Facts> {
        match &self.sealed {
            Some(sealed) => facts::read(sealed.index(), &self.prepared, control, resolve_imports),
            None => Ok(Facts::default()),
        }
    }

    pub(crate) fn syntax(&self, path: &str, control: &Control) -> Result<Syntax> {
        facts::syntax(
            self.sealed
                .as_ref()
                .filter(|sealed| sealed.index().admitted(path))
                .and_then(|_| self.prepared.get(path)),
            control,
        )
    }

    pub(crate) fn select(&self, query: &Query, control: &Control) -> Result<Selection> {
        match &self.sealed {
            Some(sealed) => sealed.index().select(&self.prepared, query, control),
            None => Ok(Selection::empty(Summary::default(), query.operation)),
        }
    }

    pub(crate) fn reached(&self, query: &Query, control: &Control) -> Result<Vec<Reached>> {
        match &self.sealed {
            Some(sealed) => sealed.index().reached(query, control),
            None => Ok(Vec::new()),
        }
    }

    pub(crate) fn account(
        &self,
        query: &Query,
        sources: Vec<(String, String)>,
        root: &str,
        others: &[String],
        hosted: Option<&[crate::words::CheckoutSource]>,
        control: &Control,
    ) -> Result<Account> {
        match &self.sealed {
            Some(sealed) => account(
                sealed.index(),
                &self.prepared,
                query,
                sources,
                root,
                others,
                hosted,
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
        let Some(index) = self.sealed.as_ref().map(Sealed::index) else {
            return Ok(result);
        };
        let Some(file) = self
            .prepared
            .get(path)
            .map(|row| &row.file)
            .filter(|_| index.admitted(path))
        else {
            return Ok(result);
        };
        result.source_digest = Some(file.content_digest.to_string());

        // The display cap never restricts ambiguity checks or traversal seeds.
        let selector = Selector {
            path: Some(path.to_owned()),
            name: name.map(str::to_owned),
            line: None,
        };
        index.with_candidates(&selector, None, usize::MAX, control, |ids, _| {
            let targets = ids.iter().map(|&id| Node::Symbol(id as usize));
            let limited = &mut result.coverage.result_limit_reached;
            result.symbols = entries(index, targets.clone(), control, limited)?;
            // SAFETY: Only scalar values cross the ABI.
            let plan =
                blood::checked(unsafe { td_impact_plan(name.is_some(), targets.len() as u64) })?;
            let (selection, walk) = match plan {
                1 => ("file", false),
                2 => ("file", true),
                3 => ("symbol_not_found", false),
                4 => ("symbol", true),
                5 => ("symbol_ambiguous", false),
                _ => return Err(native_error("invalid Blood impact plan")),
            };
            result.selection = selection.to_owned();
            if !walk {
                return Ok(result);
            }
            let calls = Graph::collect(
                index,
                Direction::Incoming,
                Follow::Calls,
                None,
                GraphScope::Published,
                control,
            )?;
            calls.with_rows(control, |rows| {
                result.tests = rows.with_walk(
                    targets.clone(),
                    u32::MAX,
                    usize::MAX,
                    Report::Impact(index.tests.routes()),
                    control,
                    |walk| {
                        entries(
                            index,
                            walk.visited().map(|(node, _)| node),
                            control,
                            limited,
                        )
                    },
                )?;
                let callers = targets
                    .flat_map(|target| rows.at(target))
                    .map(|edge| calls.edge(edge).source);
                result.callers = entries(index, callers, control, limited)?;
                Ok(())
            })?;
            Ok(result)
        })
    }
}

struct Display<'a> {
    index: &'a GenerationIndex,
    nodes: &'a mut dyn Iterator<Item = Node>,
    control: &'a Control,
    error: Option<napi::Error>,
}

impl Display<'_> {
    fn key(&self, id: usize) -> Option<(&str, &str, u32)> {
        let ordinal = id.checked_sub(1)?;
        let (path, _) = self.index.location(ordinal)?;
        let row = self.index.sealed.symbols().symbols.get(ordinal)?;
        Some((
            path,
            row.simple_name.as_str(),
            row.start_line.saturating_add(1),
        ))
    }

    fn next(&mut self) -> Result<usize> {
        let Some(node) = self.nodes.next() else {
            return Ok(0);
        };
        self.control.checkpoint()?;
        let Node::Symbol(ordinal) = node else {
            return Err(native_error("a call names a file instead of a symbol"));
        };
        let id = ordinal
            .checked_add(1)
            .ok_or_else(|| native_error("invalid symbol ordinal"))?;
        if self.key(id).is_none() {
            return Err(native_error(
                "sealed relation references an unavailable symbol anchor",
            ));
        }
        Ok(id)
    }
}

unsafe extern "C" fn read_display(context: usize) -> usize {
    // SAFETY: the provider is exclusive for this synchronous call.
    let display = unsafe { &mut *(context as *mut Display<'_>) };
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| display.next())) {
        Ok(Ok(id)) => id,
        Ok(Err(error)) => {
            display.error = Some(error);
            usize::MAX
        }
        Err(_) => usize::MAX,
    }
}

unsafe extern "C" fn compare_display(context: usize, a: usize, b: usize) -> u32 {
    // SAFETY: no iterator callback is active during comparison.
    let display = unsafe { &*(context as *const Display<'_>) };
    let (Some(left), Some(right)) = (display.key(a), display.key(b)) else {
        return 0;
    };
    match left.cmp(&right) {
        std::cmp::Ordering::Less => 1,
        std::cmp::Ordering::Equal => 2,
        std::cmp::Ordering::Greater => 3,
    }
}

fn entries(
    index: &GenerationIndex,
    mut nodes: impl Iterator<Item = Node>,
    control: &Control,
    limited: &mut bool,
) -> Result<Vec<Entry>> {
    let mut display = Display {
        index,
        nodes: &mut nodes,
        control,
        error: None,
    };
    let mut rows = [0; RESULT_LIMIT];
    // SAFETY: Blood lends only one-based IDs back to the provider and retains
    // neither the output slice nor the iterator after returning.
    let count = blood::checked(unsafe {
        td_impact_rows(
            rows.as_mut_ptr(),
            rows.len(),
            &mut display as *mut Display<'_> as usize,
            read_display as *const () as usize,
            compare_display as *const () as usize,
        )
    })?;
    if let Some(error) = display.error {
        return Err(error);
    }
    if count > RESULT_LIMIT + 1 {
        return Err(native_error("invalid Blood impact rows"));
    }
    *limited |= count > RESULT_LIMIT;
    rows.into_iter()
        .take(count)
        .map(|id| {
            let (path, name, line) = display
                .key(id)
                .ok_or_else(|| native_error("invalid Blood impact ordinal"))?;
            Ok(Entry {
                path: path.to_owned(),
                name: name.to_owned(),
                line,
            })
        })
        .collect()
}
