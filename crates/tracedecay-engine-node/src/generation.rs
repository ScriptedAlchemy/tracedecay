use std::sync::Arc;

mod assembly;
use assembly::Sealed;
pub(crate) use assembly::destroy_index;

use tracedecay_code_index::extract::ParseOutcomeV1;
use tracedecay_code_index::production::{
    CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexProductionConfigV1,
    CodeIndexProductionOwnerV1,
};
use tracedecay_domain::{ChunkerRevision, CodeSnapshotV1, CommitId};
use tracedecay_process_resources::resident_memory::ProcessResidentMemoryV1;

use crate::answers::{self, Report};
use crate::capture::{Capture, Inputs, Roster, capture};
use crate::tape::Answer;
use crate::{Control, Result, Scope, native_error, production_error};

#[repr(C)]
pub(crate) struct Generation {
    prepared: Roster,
    sealed: Sealed,
    report: Report,
}

/// Replace the previous generation with one that has only omissions.
fn unread_generation(snapshot: &CodeSnapshotV1, prepared: Roster) -> Result<(Generation, Answer)> {
    let report = Report::unread(&prepared)?;
    let commit = snapshot.source_revision.as_ref().map(CommitId::as_str);
    let indexed = report.indexed(commit)?;
    let sealed = Sealed::empty();
    Ok((
        Generation {
            prepared,
            sealed,
            report,
        },
        indexed,
    ))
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

/// The declarations of `files` with the identities an index gives them, but no
/// relations. A search shows nothing else, and this takes a fraction of a build.
pub(crate) fn outline(
    scope: &Scope,
    files: Inputs,
    commit: Option<CommitId>,
    memory: &Arc<ProcessResidentMemoryV1>,
    control: &Control,
) -> Result<Answer> {
    let Capture { snapshot, prepared } = capture(
        files,
        None,
        scope.repository.clone(),
        scope.worktree.clone(),
        commit,
        control,
    )?;
    let readable = snapshot
        .files
        .iter()
        .map(|file| u8::from(file.language.is_some()))
        .collect::<Vec<_>>();
    let captured = assembly::extraction_inputs(&prepared, &readable)?;
    let outlined = if captured.is_empty() {
        Vec::new()
    } else {
        CodeIndexProductionOwnerV1::new(production_config(scope)?)
            .map_err(native_error)?
            .outline(build_request(snapshot, captured, memory), control)
            .map_err(production_error)?
    };
    control.checkpoint()?;
    let handles = outlined
        .iter()
        .map(|file| file.handle())
        .collect::<Vec<_>>();
    answers::outline(&handles, &prepared)
}

pub(crate) fn build_generation(
    scope: &Scope,
    files: Inputs,
    commit: Option<CommitId>,
    previous: Option<&Generation>,
    memory: &Arc<ProcessResidentMemoryV1>,
    control: &Control,
) -> Result<(Generation, Answer)> {
    let Capture { snapshot, prepared } = capture(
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
    if !prepared.readable()? {
        return unread_generation(&snapshot, prepared);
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
    let sealed = assembly::build(plan, &prepared, memory, control)?;
    let index = sealed
        .as_index()
        .ok_or_else(|| native_error("missing sealed index"))?;
    let report = Report::of(index, &prepared)?;
    let revision = &index.sealed.snapshot().source_revision;
    let indexed = report.indexed(revision.as_ref().map(CommitId::as_str))?;
    Ok((
        Generation {
            prepared,
            sealed,
            report,
        },
        indexed,
    ))
}

impl Generation {
    pub(crate) fn syntax(&self, path: &str, control: &Control) -> Result<Answer> {
        // A file that extraction could not read is no part of the index.
        let indexed = self.sealed.as_index().and_then(|index| {
            let read = index.sealed.analysis_coverage().any(|(other, file)| {
                other == path && !matches!(file.parse_outcome, ParseOutcomeV1::NotRead { .. })
            });
            let files = &index.sealed.snapshot().files;
            files
                .binary_search_by(|file| file.logical_path.as_str().cmp(path))
                .ok()
                .filter(|_| read)
        });
        self.prepared.syntax(indexed, control)
    }
}
