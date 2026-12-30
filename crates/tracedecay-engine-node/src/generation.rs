use std::collections::HashMap;
mod assembly;
mod impact;
mod render;
mod report;
use assembly::Sealed;
pub(crate) use assembly::destroy_index;
use render::Rendered;
use report::{Report, Row};
use std::sync::Arc;

use tracedecay_code_index::extract::ParseOutcomeV1;
use tracedecay_code_index::is_test_marker;
use tracedecay_code_index::production::{
    CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexFileOutlineV1,
    CodeIndexProductionConfigV1, CodeIndexProductionOwnerV1,
};
use tracedecay_domain::{
    ChunkerRevision, CodeSnapshotV1, CommitId, SymbolOccurrenceId, canonical_sha256,
};
use tracedecay_process_resources::resident_memory::ProcessResidentMemoryV1;

use crate::accounts::{Account, CheckoutSource, account};
use crate::capture::{Capture, Roster, SourceFile, capture};
use crate::facts;
use crate::selector::{Operation, Query};
use crate::tape::{Answer, Rows, Shape, Tape, Vacant, flag, number, record};
use crate::{Control, Result, Scope, blood, native_error, production_error};

pub(crate) struct NotRead {
    pub path: String,
    pub reason: String,
}

pub(crate) struct Coverage {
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

impl Coverage {
    fn cells(&self, tape: &mut Tape) -> Vec<u64> {
        let mut not_read = Rows::default();
        for row in &self.not_read {
            let cells = [tape.text(&row.path), tape.text(&row.reason)];
            not_read.push(&record(Shape::NotRead, &cells));
        }
        let cells = [
            tape.list(&not_read),
            tape.text(&self.state),
            tape.text(&self.scope),
            tape.text(&self.relation_semantics),
            number(self.files_listed),
            number(self.files_indexed),
            number(self.files_partial),
            number(self.files_unsupported),
            number(self.edge_abstentions),
            tape.text(&self.test_provider_state),
            flag(self.test_attribution_limited),
            flag(self.result_limit_reached),
        ];
        record(Shape::Coverage, &cells)
    }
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
    head_commit: Option<&str>,
) -> Result<(Generation, Answer)> {
    let Rendered {
        generation,
        partial_paths,
        coverage,
    } = report.render()?;
    let mut tape = Tape::default();
    let indexed = [
        vec![tape.text(&generation), tape.texts(&partial_paths)],
        coverage.cells(&mut tape),
        vec![tape.optional(head_commit)],
    ]
    .concat();
    let answer = tape.publish(&record(Shape::Indexed, &indexed))?;
    Ok((
        Generation {
            prepared,
            sealed,
            report,
        },
        answer,
    ))
}

/// Replace the previous generation with one that has only omissions.
fn unread_generation(
    snapshot: &CodeSnapshotV1,
    prepared: Roster,
    not_read: &[NotRead],
) -> Result<(Generation, Answer)> {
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
    let head_commit = snapshot.source_revision.as_ref().map(CommitId::as_str);
    publish(prepared, Sealed::empty(), report, head_commit)
}

fn production_config(scope: &Scope) -> Result<CodeIndexProductionConfigV1> {
    Ok(CodeIndexProductionConfigV1 {
        project_id: scope.project.clone(),
        repository: scope.repository.clone(),
        chunker_revision: ChunkerRevision::new("chunker.node.v1").map_err(native_error)?,
    })
}

fn build_request(
    snapshot: CodeSnapshotV1,
    captured_files: Vec<CodeIndexCapturedFileV1>,
    memory: &Arc<ProcessResidentMemoryV1>,
) -> CodeIndexBuildRequestV1 {
    CodeIndexBuildRequestV1 {
        resident_memory: Arc::clone(memory),
        snapshot,
        captured_files,
    }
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

/// The declarations of `files` with the identities an index gives them, but no
/// relations. A search shows nothing else, and this takes a fraction of a build.
pub(crate) fn outline(
    scope: &Scope,
    files: Vec<SourceFile>,
    commit: Option<CommitId>,
    memory: &Arc<ProcessResidentMemoryV1>,
    control: &Control,
) -> Result<Answer> {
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
            .outline(build_request(snapshot, captured, memory), control)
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
    let mut tape = Tape::default();
    let (mut files, mut symbols) = (Rows::default(), Rows::default());
    for outline in outlines {
        control.checkpoint()?;
        if matches!(outline.parse_outcome, ParseOutcomeV1::NotRead { .. }) {
            continue;
        }
        let row = prepared
            .get(&outline.path)
            .map(|row| &row.file)
            .ok_or_else(|| native_error("outlined a file that was not supplied"))?;
        files.push(&facts::file(&mut tape, row)?);
        let tests = outline_tests(&outline)?;
        for ((symbol, span), test) in outline.symbols.iter().zip(tests) {
            let row = facts::symbol(&mut tape, symbol, &outline.path, *span, test == 1);
            symbols.push(&row);
        }
    }
    let outlined = [
        vec![tape.list(&files), tape.list(&symbols)],
        coverage.cells(&mut tape),
        vec![tape.texts(&partial_paths)],
    ]
    .concat();
    tape.publish(&record(Shape::Outline, &outlined))
}

pub(crate) fn build_generation(
    scope: &Scope,
    files: Vec<SourceFile>,
    commit: Option<CommitId>,
    previous: Option<&Generation>,
    memory: &Arc<ProcessResidentMemoryV1>,
    control: &Control,
) -> Result<(Generation, Answer)> {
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
    let owner = CodeIndexProductionOwnerV1::new(config).map_err(native_error)?;
    control.checkpoint()?;
    if !prepared.readable() {
        return unread_generation(&snapshot, prepared, &not_read);
    }
    let plan = owner
        .prepare_build(
            build_request(snapshot, Vec::new(), memory),
            previous
                .and_then(|prior| prior.sealed.as_index())
                .map(|index| &index.sealed),
            control,
        )
        .map_err(production_error)?;
    let assembled = assembly::build(plan, &mut prepared, scope, memory, control)?;
    let index = assembled
        .as_index()
        .ok_or_else(|| native_error("missing sealed index"))?;
    let sealed = &index.sealed;
    // The seal analyzes every present file, so these rows cover the roster.
    let rows = not_read
        .iter()
        .map(Row::omitted)
        .chain(sealed.snapshot().files.iter().filter_map(Row::unsupported))
        .chain(
            sealed
                .analysis_coverage()
                .map(|(path, file)| Row::analyzed(path, &file.parse_outcome)),
        )
        .collect::<Vec<_>>();
    let report = Report::new(
        sealed.generation_id().as_str(),
        sealed.test_provider_state(),
        u32::try_from(sealed.edge_abstentions().len()).map_err(native_error)?,
        index.tests.limited(),
        &rows,
    )?;
    let head_commit = sealed
        .snapshot()
        .source_revision
        .as_ref()
        .map(|commit| commit.as_str().to_owned());
    publish(prepared, assembled, report, head_commit.as_deref())
}

impl Generation {
    pub(crate) fn facts(&self, control: &Control, resolve_imports: bool) -> Result<Answer> {
        match self.sealed.as_index() {
            Some(index) => facts::read(index, &self.prepared, control, resolve_imports),
            None => Answer::vacant(Vacant::Facts),
        }
    }

    pub(crate) fn syntax(&self, path: &str, control: &Control) -> Result<Answer> {
        facts::syntax(
            self.sealed
                .as_index()
                .filter(|index| index.admitted(path))
                .and_then(|_| self.prepared.get(path)),
            control,
        )
    }

    pub(crate) fn select(&self, query: &Query, control: &Control) -> Result<Answer> {
        match self.sealed.as_index() {
            Some(index) => index.select(&self.prepared, query, control),
            // Only a census is complete without an index.
            None if query.operation == Operation::Status => Answer::vacant(Vacant::Census),
            None => Answer::vacant(Vacant::Selection),
        }
    }

    pub(crate) fn reached(&self, query: &Query, control: &Control) -> Result<Answer> {
        match self.sealed.as_index() {
            Some(index) => index.reached(query, control),
            None => Answer::vacant(Vacant::Reached),
        }
    }

    pub(crate) fn account(
        &self,
        query: &Query,
        sources: Vec<(String, String)>,
        root: &str,
        others: &[String],
        hosted: Option<&[CheckoutSource]>,
        control: &Control,
    ) -> Result<Answer> {
        let account = match self.sealed.as_index() {
            Some(index) => account(
                index,
                &self.prepared,
                query,
                sources,
                root,
                others,
                hosted,
                control,
            )?,
            None => Account {
                truncated: true,
                ..Account::default()
            },
        };
        account.publish()
    }
}
