use std::collections::{BTreeSet, HashMap};
mod assembly;
mod impact;
mod render;
mod report;
use assembly::Sealed;
pub(crate) use assembly::destroy_index;
use render::Rendered;
use report::{Report, Row};
use std::sync::Arc;

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::extract::ParseOutcomeV1;
use tracedecay_code_index::is_test_marker;
use tracedecay_code_index::production::{
    CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexFileOutlineV1,
    CodeIndexGenerationScopeV1, CodeIndexProductionConfigV1, CodeIndexProductionOwnerV1,
    CodeIndexRepositoryParseIdentityV1,
};
use tracedecay_domain::{
    ChunkerRevision, CodeSnapshotV1, CommitId, ProjectionKeyV1, ProjectionKindV1,
    RepositoryDirtyStateV1, SymbolOccurrenceId, canonical_sha256,
};
use tracedecay_process_resources::resident_memory::ProcessResidentMemoryV1;

use crate::accounts::{Account, account};
use crate::capture::{Capture, Roster, SourceFile, capture};
use crate::facts::{self, Facts, Syntax};
use crate::selector::{Query, Reached, Selection, Summary};
use crate::{Control, Scope, blood, native_error, production_error};

#[napi(object, object_from_js = false)]
pub struct NotRead {
    pub path: String,
    pub reason: String,
}

#[napi(object, object_from_js = false)]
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

#[repr(C)]
pub(crate) struct Generation {
    prepared: Roster,
    sealed: Sealed,
    report: Report,
}

/// Pair a generation with the answer its own report gives.
fn publish(
    prepared: Roster,
    sealed: Sealed,
    report: Report,
    head_commit: Option<String>,
) -> Result<(Generation, Indexed)> {
    let Rendered {
        generation,
        partial_paths,
        coverage,
    } = report.render()?;
    Ok((
        Generation {
            prepared,
            sealed,
            report,
        },
        Indexed {
            generation,
            head_commit,
            partial_paths,
            coverage,
        },
    ))
}

/// Replace the previous generation with one that has only omissions.
fn unread_generation(
    snapshot: &CodeSnapshotV1,
    prepared: Roster,
    not_read: &[NotRead],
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
    let rows = not_read
        .iter()
        .map(Row::omitted)
        .chain(snapshot.files.iter().filter_map(Row::unsupported))
        .collect::<Vec<_>>();
    let report = Report::new(&id, "unavailable", 0, false, &rows)?;
    let head_commit = snapshot.source_revision.as_ref().map(ToString::to_string);
    publish(prepared, Sealed::empty(), report, head_commit)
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

#[repr(C)]
struct Annotation {
    marker: u32,
    declaration: u32,
}

unsafe extern "C" {
    fn td_outline_tests(
        path: *const u8,
        path_len: usize,
        annotations: *const Annotation,
        annotations_len: usize,
        flags: *mut u8,
        flags_len: usize,
    ) -> bool;
}

/// One flag per symbol. Blood sets it to 1 for a test.
fn outline_tests(outline: &CodeIndexFileOutlineV1) -> Result<Vec<u8>> {
    let mut flags = vec![0; outline.symbols.len()];
    let mut annotations = Vec::new();
    // Markers only matter to an annotation, and most files have none.
    if !outline.annotated.is_empty() {
        let mut ordinals: HashMap<&SymbolOccurrenceId, u32> =
            HashMap::with_capacity(outline.symbols.len());
        for (((symbol, _), flag), ordinal) in outline.symbols.iter().zip(&mut flags).zip(0..) {
            *flag = u8::from(is_test_marker(symbol));
            ordinals.insert(&symbol.occurrence, ordinal);
        }
        // An annotation or declaration without a source span is not in the outline.
        annotations.extend(
            outline
                .annotated
                .iter()
                .filter_map(|(marker, declaration)| {
                    Some(Annotation {
                        marker: *ordinals.get(marker)?,
                        declaration: *ordinals.get(declaration)?,
                    })
                }),
        );
    }
    // SAFETY: the flags are disjoint from both inputs, and Blood retains none.
    let marked = blood::checked(unsafe {
        td_outline_tests(
            outline.path.as_ptr(),
            outline.path.len(),
            annotations.as_ptr(),
            annotations.len(),
            flags.as_mut_ptr(),
            flags.len(),
        )
    })?;
    if !marked {
        return Err(native_error("invalid Blood outline annotations"));
    }
    Ok(flags)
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
        not_read,
    } = capture(
        files,
        None,
        scope.repository.clone(),
        scope.worktree.clone(),
        commit,
        control,
    )?;
    let captured = prepared.take_sources();
    let outlines = if captured.is_empty() {
        Vec::new()
    } else {
        CodeIndexProductionOwnerV1::new(production_config(scope)?)
            .map_err(native_error)?
            .outline(build_request(snapshot, captured, memory)?, control)
            .map_err(production_error)?
    };
    let rows = not_read
        .iter()
        .map(Row::omitted)
        .chain(
            prepared
                .rows()
                .iter()
                .filter_map(|row| Row::unsupported(&row.file)),
        )
        .chain(
            outlines
                .iter()
                .map(|outline| Row::analyzed(&outline.path, &outline.parse_outcome)),
        )
        .collect::<Vec<_>>();
    let (coverage, partial_paths) = render::outline(&rows)?;
    drop(rows);
    let (mut files, mut symbols) = (Vec::new(), Vec::new());
    for outline in outlines {
        control.checkpoint()?;
        if matches!(outline.parse_outcome, ParseOutcomeV1::NotRead { .. }) {
            continue;
        }
        let row = prepared
            .get(&outline.path)
            .map(|row| &row.file)
            .ok_or_else(|| native_error("outlined a file that was not supplied"))?;
        files.push(facts::file(row)?);
        let tests = outline_tests(&outline)?;
        for ((symbol, span), test) in outline.symbols.iter().zip(tests) {
            symbols.push(facts::symbol(symbol, &outline.path, *span, test == 1));
        }
    }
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
        not_read,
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
    let previous_index = match previous.and_then(|prior| prior.sealed.as_index()) {
        Some(index)
            if owner
                .can_reuse(&index.sealed, &generation_scope)
                .map_err(production_error)? =>
        {
            Some(index)
        }
        _ => None,
    };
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
                &not_read,
            );
        }
        Some(value) => value,
    };
    let index = assembled
        .as_index()
        .ok_or_else(|| native_error("missing sealed index"))?;
    let sealed = &index.sealed;
    let provider_state = serde_json::to_value(sealed.test_attribution_read().provider_state)
        .map_err(native_error)?;
    let provider = provider_state
        .as_str()
        .ok_or_else(|| native_error("invalid test provider state"))?;
    // The seal analyzes every present file, so these rows cover the roster.
    let rows = not_read
        .iter()
        .map(Row::omitted)
        .chain(sealed.snapshot().files.iter().filter_map(Row::unsupported))
        .chain(
            sealed
                .analysis_coverage()
                .map(|(path, batch)| Row::analyzed(path, &batch.parse_outcome)),
        )
        .collect::<Vec<_>>();
    let report = Report::new(
        sealed.manifest().generation_id.as_str(),
        provider,
        u32::try_from(sealed.edge_abstentions().len()).map_err(native_error)?,
        index.tests.limited(),
        &rows,
    )?;
    let head_commit = sealed
        .snapshot()
        .source_revision
        .as_ref()
        .map(ToString::to_string);
    publish(prepared, assembled, report, head_commit)
}

impl Generation {
    pub(crate) fn facts(&self, control: &Control, resolve_imports: bool) -> Result<Facts> {
        match self.sealed.as_index() {
            Some(index) => facts::read(index, &self.prepared, control, resolve_imports),
            None => Ok(Facts::default()),
        }
    }

    pub(crate) fn syntax(&self, path: &str, control: &Control) -> Result<Syntax> {
        facts::syntax(
            self.sealed
                .as_index()
                .filter(|index| index.admitted(path))
                .and_then(|_| self.prepared.get(path)),
            control,
        )
    }

    pub(crate) fn select(&self, query: &Query, control: &Control) -> Result<Selection> {
        match self.sealed.as_index() {
            Some(index) => index.select(&self.prepared, query, control),
            None => Ok(Selection::empty(Summary::default(), query.operation)),
        }
    }

    pub(crate) fn reached(&self, query: &Query, control: &Control) -> Result<Vec<Reached>> {
        match self.sealed.as_index() {
            Some(index) => index.reached(query, control),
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
        match self.sealed.as_index() {
            Some(index) => account(
                index,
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
}
