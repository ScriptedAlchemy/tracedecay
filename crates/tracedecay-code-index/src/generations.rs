//! Generation identity. Blood hashes the inputs, advances the parent's sequence,
//! mints the identity and selects the languages a snapshot needs.

use thiserror::Error;
use tracedecay_domain::{
    CodeGenerationId, CodeSnapshotV1, LanguageDescriptorV1, SnapshotFileDispositionV1,
};

use super::intake::AdmittedSnapshotV1;
use super::languages::{LanguageRegistry, LanguageRegistryError, StaticLanguageRegistry};
use super::production::{
    CodeIndexExecutionControlV1, CodeIndexInputErrorV1, CodeIndexProductionConfigV1,
    CodeIndexProductionErrorV1, checkpoint,
};
use crate::blood::Text;

/// Generation-planning failures.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum GenerationPlanningErrorV1 {
    #[error("the parent generation identity is foreign to this repository planner")]
    ForeignParentIdentity,
    #[error("contract violation: {0}")]
    Contract(String),
}

/// Everything a generation identity commits to. A parent's own identity
/// already commits to its snapshot and revisions.
#[repr(C)]
struct Scope {
    project: Text,
    repository: Text,
    parent: Text,
    snapshot: Text,
    registry: Text,
    chunker: Text,
}

#[repr(C)]
struct Language {
    language: Text,
    grammar: Text,
    extractor: Text,
}

/// The identity of the generation built from `snapshot` after `parent`.
pub(crate) fn plan_generation(
    config: &CodeIndexProductionConfigV1,
    registry: &StaticLanguageRegistry,
    snapshot: &AdmittedSnapshotV1,
    parent: Option<&CodeGenerationId>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<CodeGenerationId, CodeIndexProductionErrorV1> {
    let _span = tracedecay_domain::telemetry::span("code_index.build.plan_generation");
    checkpoint(control)?;
    let revision = registry.registry_revision();
    let scope = Scope {
        project: config.project_id.as_str().into(),
        repository: config.repository.as_str().into(),
        parent: parent.map(CodeGenerationId::as_str).into(),
        snapshot: snapshot.digest().as_str().into(),
        registry: revision.as_str().into(),
        chunker: config.chunker_revision.as_str().into(),
    };
    let languages = registry
        .descriptors()
        .iter()
        .map(|descriptor| Language {
            language: descriptor.language.as_str().into(),
            grammar: descriptor.grammar_revision.as_str().into(),
            extractor: descriptor.extractor_revision.as_str().into(),
        })
        .collect::<Vec<_>>();
    let mut identity = [0_u8; 96];
    // SAFETY: every text outlives this synchronous call, and the output is an
    // exclusive array of the length Blood checks.
    let status = unsafe {
        td_plan_generation(
            &scope,
            languages.as_ptr(),
            languages.len(),
            identity.as_mut_ptr(),
            identity.len(),
        )
    };
    check_export(status, 3)?;
    match status {
        2 => return Err(GenerationPlanningErrorV1::ForeignParentIdentity.into()),
        3 => return Err(contract("generation sequence overflow").into()),
        _ => {}
    }
    checkpoint(control)?;
    let identity = std::str::from_utf8(&identity).map_err(contract)?;
    Ok(CodeGenerationId::new(identity).map_err(contract)?)
}

const LANGUAGE_BATCH_SIZE: usize = 64;

/// The compiled descriptors of the languages present in the snapshot.
pub(crate) fn registry_for_snapshot(
    available: &StaticLanguageRegistry,
    snapshot: &CodeSnapshotV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<StaticLanguageRegistry, CodeIndexProductionErrorV1> {
    let missing =
        |what: &str| CodeIndexProductionErrorV1::Contract(format!("present snapshot {what}"));
    let descriptors = available.descriptors();
    let languages = descriptors
        .iter()
        .map(|d| Text::from(d.language.as_str()))
        .collect::<Vec<_>>();
    let mut present = vec![0; languages.len()];
    let mut names = Vec::with_capacity(LANGUAGE_BATCH_SIZE);
    for files in snapshot.files.chunks(LANGUAGE_BATCH_SIZE) {
        checkpoint(control)?;
        names.clear();
        for file in files {
            if file.disposition == SnapshotFileDispositionV1::Present {
                let language = file
                    .language
                    .as_ref()
                    .ok_or_else(|| missing("file has no declared language"))?;
                names.push(Text::from(language.as_str()));
            }
        }
        // SAFETY: the immutable descriptors and names outlive this synchronous call.
        let status = unsafe {
            td_generation_languages(
                languages.as_ptr(),
                languages.len(),
                names.as_ptr(),
                names.len(),
                present.as_mut_ptr(),
                present.len(),
            )
        };
        check_export(status, 2)?;
        if status == 2 {
            return Err(missing("language has no compiled descriptor"));
        }
    }
    let selected = descriptors
        .into_iter()
        .zip(present)
        .filter(|(_, flag)| *flag == 1)
        .map(|(descriptor, _)| descriptor.clone())
        .collect::<Vec<LanguageDescriptorV1>>();
    if selected.is_empty() {
        return Err(CodeIndexInputErrorV1::NoExtractableFiles.into());
    }
    StaticLanguageRegistry::try_from_descriptors(selected)
        .map_err(LanguageRegistryError::from)
        .map_err(Into::into)
}

fn contract(error: impl std::fmt::Display) -> GenerationPlanningErrorV1 {
    GenerationPlanningErrorV1::Contract(error.to_string())
}

unsafe extern "C" {
    fn td_plan_generation(
        scope: &Scope,
        languages: *const Language,
        count: usize,
        identity: *mut u8,
        identity_len: usize,
    ) -> u32;
    fn td_generation_languages(
        registry: *const Text,
        count: usize,
        names: *const Text,
        files: usize,
        present: *mut u8,
        present_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// Accept statuses up to `last` from the export that just returned.
fn check_export(status: u32, last: u32) -> Result<(), GenerationPlanningErrorV1> {
    // SAFETY: reads the current thread's trap from the immediately preceding call.
    let trap = unsafe { blood_last_trap_code() };
    if status == 0 || status > last || trap != 0 {
        return Err(contract(format!(
            "generation planning refused (status {status}, trap {trap})"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests;
