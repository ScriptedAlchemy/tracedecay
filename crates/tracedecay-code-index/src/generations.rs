//! Generation identity. Blood advances the parent's sequence, selects the
//! languages a snapshot needs and mints the identity. Rust hashes its inputs.

use serde::Serialize;
use thiserror::Error;
use tracedecay_domain::{
    ChunkerRevision, CodeGenerationId, CodeSnapshotV1, ExtractorRevision, GrammarRevision,
    LanguageDescriptorV1, LanguageId, LanguageRegistryRevision, ManifestDigest, ProjectId,
    RepositoryId, SnapshotFileDispositionV1, canonical_sha256,
};

use super::intake::AdmittedSnapshotV1;
use super::languages::{LanguageRegistry, LanguageRegistryError, StaticLanguageRegistry};
use super::production::{
    CodeIndexExecutionControlV1, CodeIndexInputErrorV1, CodeIndexProductionConfigV1,
    CodeIndexProductionErrorV1, checkpoint,
};
use crate::ReportText;

const GENERATION_PLANNER_ID: &str = "code-index-generation-planner.v1";
const GENERATION_ID_SEPARATOR: &str = "tracedecay.code-generation-id.v1";
const GENERATION_INVALIDATION_SEPARATOR: &str = "tracedecay.code-generation-invalidation.v1";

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
#[derive(Serialize)]
struct GenerationInvalidationDigestInput<'a> {
    domain: &'static str,
    project_id: &'a ProjectId,
    repository: &'a RepositoryId,
    parent_generation: Option<&'a CodeGenerationId>,
    // The hashed bytes of a first build contain these two empty fields.
    parent_publication_fence: (),
    snapshot_digest: &'a ManifestDigest,
    registry_revision: &'a LanguageRegistryRevision,
    grammar_revisions: &'a [(&'a LanguageId, &'a GrammarRevision)],
    extractor_revisions: &'a [(&'a LanguageId, &'a ExtractorRevision)],
    chunker_revision: &'a ChunkerRevision,
    planner: &'static str,
    rebuild_triggers: [(); 0],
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
    let repository = canonical_sha256(&(GENERATION_ID_SEPARATOR, config.repository.as_str()))
        .map_err(contract)?;
    let sequence = generation_sequence(parent, &repository)?;
    let descriptors = registry.descriptors();
    let grammar_revisions = descriptors
        .iter()
        .map(|d| (&d.language, &d.grammar_revision))
        .collect::<Vec<_>>();
    let extractor_revisions = descriptors
        .iter()
        .map(|d| (&d.language, &d.extractor_revision))
        .collect::<Vec<_>>();
    let invalidation = canonical_sha256(&GenerationInvalidationDigestInput {
        domain: GENERATION_INVALIDATION_SEPARATOR,
        project_id: &config.project_id,
        repository: &config.repository,
        parent_generation: parent,
        parent_publication_fence: (),
        snapshot_digest: snapshot.digest(),
        registry_revision: &registry.registry_revision(),
        grammar_revisions: &grammar_revisions,
        extractor_revisions: &extractor_revisions,
        chunker_revision: &config.chunker_revision,
        planner: GENERATION_PLANNER_ID,
        rebuild_triggers: [],
    })
    .map_err(contract)?;
    checkpoint(control)?;
    Ok(mint(&repository, sequence, &invalidation)?)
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
        .map(|d| ReportText::from(d.language.as_str()))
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
                names.push(ReportText::from(language.as_str()));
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

fn mint(
    repository: &ManifestDigest,
    sequence: u64,
    invalidation: &ManifestDigest,
) -> Result<CodeGenerationId, GenerationPlanningErrorV1> {
    let (repository, invalidation) = (repository.as_str(), invalidation.as_str());
    let mut identity = [0_u8; 96];
    // SAFETY: both immutable strings and the output array live through this call.
    let status = unsafe {
        td_generation_identity(
            repository.as_ptr(),
            repository.len(),
            sequence,
            invalidation.as_ptr(),
            invalidation.len(),
            identity.as_mut_ptr(),
            identity.len(),
        )
    };
    check_export(status, 1)?;
    CodeGenerationId::new(std::str::from_utf8(&identity).map_err(contract)?).map_err(contract)
}

unsafe extern "C" {
    fn td_generation_sequence(
        parent: *const u8,
        parent_len: usize,
        repository: *const u8,
        repository_len: usize,
        sequence: *mut u64,
        sequence_len: usize,
    ) -> u32;
    fn td_generation_identity(
        repository: *const u8,
        repository_len: usize,
        sequence: u64,
        invalidation: *const u8,
        invalidation_len: usize,
        identity: *mut u8,
        identity_len: usize,
    ) -> u32;
    fn td_generation_languages(
        registry: *const ReportText,
        count: usize,
        names: *const ReportText,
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

fn generation_sequence(
    parent: Option<&CodeGenerationId>,
    repository: &ManifestDigest,
) -> Result<u64, GenerationPlanningErrorV1> {
    let parent = parent.map_or("", CodeGenerationId::as_str);
    let repository = repository.as_str();
    let mut sequence = 0;
    // SAFETY: both immutable strings and the output word live through this call.
    let status = unsafe {
        td_generation_sequence(
            parent.as_ptr(),
            parent.len(),
            repository.as_ptr(),
            repository.len(),
            &mut sequence,
            1,
        )
    };
    check_export(status, 3)?;
    match status {
        1 => Ok(sequence),
        2 => Err(GenerationPlanningErrorV1::ForeignParentIdentity),
        _ => Err(contract("generation sequence overflow")),
    }
}

#[cfg(test)]
mod tests;
