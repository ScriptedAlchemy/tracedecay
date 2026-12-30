//! Blood admits generation ancestry, mints identities, selects canonical
//! revision pins and rebuild causes, and decides whether the parent's files
//! may be reused. Rust supplies the registry and the domain serializer shared
//! with publication. Capture hints never enter the invalidation digest.

use std::borrow::Borrow;
use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracedecay_domain::{
    ChunkerRevision, CodeGenerationId, CodeGenerationManifestV1, CodeSnapshotV1, ComponentVersion,
    ExtractorRevision, GenerationSealV1, GrammarRevision, LanguageDescriptorV1, LanguageId,
    LanguageRegistryRevision, ManifestDigest, ProjectId, RepositoryId, SnapshotFileDispositionV1,
    UtcMicros, canonical_sha256,
};

use super::capabilities::expected_seal_digest;
use super::intake::{AdmittedSnapshotV1, INTAKE_DIGEST_SEPARATOR, ValidatedCodeSnapshotV1};
use super::languages::{LanguageRegistry, LanguageRegistryError, StaticLanguageRegistry};
use super::production::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, checkpoint};
use crate::ReportText;

/// Identity of this deterministic generation planner, recorded on every seal.
pub const GENERATION_PLANNER_ID: &str = "code-index-generation-planner.v1";

/// Domain separator for per-repository generation-identity discriminators.
pub const GENERATION_ID_SEPARATOR: &str = "tracedecay.code-generation-id.v1";

/// Domain separator for immutable generation invalidation inputs.
pub const GENERATION_INVALIDATION_SEPARATOR: &str = "tracedecay.code-generation-invalidation.v1";

/// Generation-planning failures.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum GenerationPlanningErrorV1 {
    #[error("the parent generation manifest is not sealed")]
    UnsealedParent,
    #[error("the parent generation identity is foreign to this repository planner")]
    ForeignParentIdentity,
    #[error("the prior snapshot does not match the prior generation manifest")]
    PriorSnapshotMismatch,
    #[error("contract violation: {0}")]
    Contract(String),
}

/// Why a generation extracts every present file again instead of reusing its
/// parent.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(tag = "trigger", content = "detail", rename_all = "snake_case")]
pub enum RebuildTriggerV1 {
    /// A present language's grammar revision changed.
    GrammarRevision(LanguageId),
    /// A present language's extractor revision changed.
    ExtractorRevision(LanguageId),
    /// The chunker revision changed.
    ChunkerRevision,
}

#[derive(Serialize)]
struct GenerationInvalidationDigestInput<'a> {
    domain: &'static str,
    project_id: &'a ProjectId,
    repository: &'a RepositoryId,
    parent_generation: Option<&'a CodeGenerationId>,
    parent_publication_fence: Option<&'a ManifestDigest>,
    snapshot_digest: &'a ManifestDigest,
    registry_revision: &'a LanguageRegistryRevision,
    grammar_revisions: &'a [(LanguageId, GrammarRevision)],
    extractor_revisions: &'a [(LanguageId, ExtractorRevision)],
    chunker_revision: &'a ChunkerRevision,
    planner: &'a ComponentVersion,
    rebuild_triggers: &'a [RebuildTriggerV1],
}

/// The deterministic generation planner. One planner is bound to one
/// repository, one language registry, and one pinned chunker
/// configuration; generation identity is monotonic within that binding.
pub struct GenerationPlanner<R: Borrow<StaticLanguageRegistry>> {
    project_id: ProjectId,
    repository: RepositoryId,
    registry: R,
    chunker_revision: ChunkerRevision,
    planner: ComponentVersion,
}

impl<R: Borrow<StaticLanguageRegistry>> GenerationPlanner<R> {
    /// Create a planner for one repository with a pinned chunker.
    pub fn new(
        project_id: ProjectId,
        repository: RepositoryId,
        registry: R,
        chunker_revision: ChunkerRevision,
    ) -> Self {
        Self {
            project_id,
            repository,
            registry,
            chunker_revision,
            planner: ComponentVersion::new(GENERATION_PLANNER_ID)
                .expect("generation planner identity is canonical"),
        }
    }

    /// Pin only the languages present in this snapshot, even when the
    /// planner has the entire compiled registry.
    pub fn plan_build(
        &self,
        snapshot: &ValidatedCodeSnapshotV1,
        prior: Option<(&CodeGenerationManifestV1, &CodeSnapshotV1, bool)>,
        invalidations: &BTreeSet<RebuildTriggerV1>,
        sealed_at: UtcMicros,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<(CodeGenerationManifestV1, GenerationReuse), CodeIndexProductionErrorV1> {
        let registry = registry_for_snapshot(self.registry.borrow(), &snapshot.snapshot, control)?;
        self.plan_selected(
            &registry,
            snapshot,
            prior,
            invalidations,
            sealed_at,
            control,
        )
    }

    /// Production already selected the registry for this admission.
    pub(crate) fn plan_admitted(
        &self,
        capability: &AdmittedSnapshotV1,
        prior: Option<(&CodeGenerationManifestV1, &CodeSnapshotV1, bool)>,
        invalidations: &BTreeSet<RebuildTriggerV1>,
        sealed_at: UtcMicros,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<(CodeGenerationManifestV1, GenerationReuse), CodeIndexProductionErrorV1> {
        self.plan_selected(
            self.registry.borrow(),
            capability.snapshot(),
            prior,
            invalidations,
            sealed_at,
            control,
        )
    }

    fn plan_selected(
        &self,
        registry: &StaticLanguageRegistry,
        snapshot: &ValidatedCodeSnapshotV1,
        prior: Option<(&CodeGenerationManifestV1, &CodeSnapshotV1, bool)>,
        invalidations: &BTreeSet<RebuildTriggerV1>,
        sealed_at: UtcMicros,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<(CodeGenerationManifestV1, GenerationReuse), CodeIndexProductionErrorV1> {
        let _span = tracedecay_domain::telemetry::span("code_index.build.plan_generation");
        checkpoint(control)?;
        let parent = prior.map(|(manifest, _, _)| manifest);
        let repository_digest =
            canonical_sha256(&(GENERATION_ID_SEPARATOR, self.repository.as_str()))
                .map_err(contract)?;
        let sealed = if let Some(parent) = parent {
            parent.validate().map_err(contract)?;
            parent.seal.expected_digest == expected_seal_digest(parent).map_err(contract)?
        } else {
            true
        };
        let snapshot_matches = match prior {
            Some((parent, prior, _)) => {
                parent.snapshot_digest
                    == canonical_sha256(&(INTAKE_DIGEST_SEPARATOR, prior)).map_err(contract)?
            }
            None => true,
        };
        let sequence = generation_sequence(
            parent.map(|p| &p.generation_id),
            &repository_digest,
            snapshot.snapshot.repository == self.repository,
            parent.is_none_or(|p| p.project_id == self.project_id),
            sealed,
            snapshot_matches,
        )?;
        checkpoint(control)?;
        let descriptors = registry.descriptors();
        let pins = descriptors
            .iter()
            .map(|d| RevisionPin::from(*d))
            .collect::<Vec<_>>();
        let previous = parent
            .into_iter()
            .flat_map(|p| p.grammar_revisions.iter().zip(&p.extractor_revisions))
            .map(|((language, grammar), (_, extractor))| RevisionPin {
                language: ReportText::from(language.as_str()),
                grammar: ReportText::from(grammar.as_str()),
                extractor: ReportText::from(extractor.as_str()),
            })
            .collect::<Vec<_>>();
        let mut declared = [Vec::new(), Vec::new()];
        let mut chunk = parent.is_some_and(|p| p.chunker_revision != self.chunker_revision);
        for (i, cause) in invalidations.iter().enumerate() {
            if i.is_multiple_of(64) {
                checkpoint(control)?;
            }
            match cause {
                RebuildTriggerV1::GrammarRevision(id) => declared[0].push(id),
                RebuildTriggerV1::ExtractorRevision(id) => declared[1].push(id),
                RebuildTriggerV1::ChunkerRevision => chunk = true,
            }
        }
        let [grammar, extractor] = declared.each_ref().map(|ids| {
            ids.iter()
                .map(|id| ReportText::from(id.as_str()))
                .collect::<Vec<_>>()
        });
        let mut causes = vec![[0usize; 2]; 2 * pins.len() + grammar.len() + extractor.len() + 1];
        let mut count = 0;
        // SAFETY: the registry, manifest and declarations own all spans through this call.
        let status = unsafe {
            td_generation_revisions(
                pins.as_ptr(),
                pins.len(),
                previous.as_ptr(),
                previous.len(),
                grammar.as_ptr(),
                grammar.len(),
                extractor.as_ptr(),
                extractor.len(),
                parent.is_some(),
                chunk,
                prior.is_some_and(|(_, _, same)| same),
                causes.as_mut_ptr(),
                causes.len(),
                &mut count,
                1,
            )
        };
        check_export(status)?;
        let reuse = match status {
            1 => GenerationReuse::None,
            2 => GenerationReuse::Files,
            3 => GenerationReuse::Incremental,
            _ => return Err(contract("unknown generation reuse decision").into()),
        };
        checkpoint(control)?;
        let mut triggers = Vec::with_capacity(count.min(causes.len()));
        for &[kind, ordinal] in causes
            .get(..count)
            .ok_or_else(|| contract("invalid generation cause count"))?
        {
            let trigger = match kind {
                1 | 2 => {
                    let language = if ordinal < descriptors.len() {
                        &descriptors[ordinal].language
                    } else {
                        *declared[kind - 1]
                            .get(ordinal - descriptors.len())
                            .ok_or_else(|| contract("invalid cause ordinal"))?
                    };
                    if kind == 1 {
                        RebuildTriggerV1::GrammarRevision(language.clone())
                    } else {
                        RebuildTriggerV1::ExtractorRevision(language.clone())
                    }
                }
                3 => RebuildTriggerV1::ChunkerRevision,
                _ => return Err(contract("unknown generation cause").into()),
            };
            triggers.push(trigger);
        }
        let grammar_revisions = descriptors
            .iter()
            .map(|d| (d.language.clone(), d.grammar_revision.clone()))
            .collect::<Vec<_>>();
        let extractor_revisions = descriptors
            .iter()
            .map(|d| (d.language.clone(), d.extractor_revision.clone()))
            .collect::<Vec<_>>();
        let registry_revision = registry.registry_revision();
        let invalidation_digest = canonical_sha256(&GenerationInvalidationDigestInput {
            domain: GENERATION_INVALIDATION_SEPARATOR,
            project_id: &self.project_id,
            repository: &self.repository,
            parent_generation: parent.map(|p| &p.generation_id),
            parent_publication_fence: parent.map(|p| &p.seal.expected_digest),
            snapshot_digest: &snapshot.intake_digest,
            registry_revision: &registry_revision,
            grammar_revisions: &grammar_revisions,
            extractor_revisions: &extractor_revisions,
            chunker_revision: &self.chunker_revision,
            planner: &self.planner,
            rebuild_triggers: &triggers,
        })
        .map_err(contract)?;
        checkpoint(control)?;
        let mut manifest = CodeGenerationManifestV1 {
            project_id: self.project_id.clone(),
            generation_id: mint(&repository_digest, sequence, &invalidation_digest)?,
            snapshot_digest: snapshot.intake_digest.clone(),
            invalidation_digest,
            registry_revision,
            grammar_revisions,
            extractor_revisions,
            chunker_revision: self.chunker_revision.clone(),
            parent_generation: parent.map(|p| p.generation_id.clone()),
            source_commitments: None,
            seal: GenerationSealV1 {
                expected_digest: placeholder_digest(),
                sealed_at,
                planner: self.planner.clone(),
            },
        };
        manifest.seal.expected_digest = expected_seal_digest(&manifest).map_err(contract)?;
        manifest.validate().map_err(contract)?;
        Ok((manifest, reuse))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GenerationReuse {
    None,
    Files,
    Incremental,
}

#[repr(C)]
struct RevisionPin {
    language: ReportText,
    grammar: ReportText,
    extractor: ReportText,
}

impl From<&LanguageDescriptorV1> for RevisionPin {
    fn from(row: &LanguageDescriptorV1) -> Self {
        Self {
            language: ReportText::from(row.language.as_str()),
            grammar: ReportText::from(row.grammar_revision.as_str()),
            extractor: ReportText::from(row.extractor_revision.as_str()),
        }
    }
}

pub(crate) fn registry_for_snapshot(
    available: &StaticLanguageRegistry,
    snapshot: &CodeSnapshotV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<StaticLanguageRegistry, CodeIndexProductionErrorV1> {
    let descriptors = snapshot_descriptors(available, snapshot, control)?.ok_or_else(|| {
        CodeIndexProductionErrorV1::Contract(
            "present snapshot language has no compiled descriptor".to_owned(),
        )
    })?;
    StaticLanguageRegistry::try_from_descriptors(descriptors.into_iter().cloned().collect())
        .map_err(LanguageRegistryError::from)
        .map_err(Into::into)
}

const LANGUAGE_BATCH_SIZE: usize = 64;

pub(crate) fn snapshot_descriptors<'a>(
    registry: &'a StaticLanguageRegistry,
    snapshot: &CodeSnapshotV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<Option<Vec<&'a LanguageDescriptorV1>>, CodeIndexProductionErrorV1> {
    let descriptors = registry.descriptors();
    let pins = descriptors
        .iter()
        .map(|d| RevisionPin::from(*d))
        .collect::<Vec<_>>();
    let mut present = vec![0; pins.len()];
    let mut names = Vec::with_capacity(LANGUAGE_BATCH_SIZE);
    for files in snapshot.files.chunks(LANGUAGE_BATCH_SIZE) {
        checkpoint(control)?;
        names.clear();
        for file in files {
            if file.disposition == SnapshotFileDispositionV1::Present {
                let language = file.language.as_ref().ok_or_else(|| {
                    CodeIndexProductionErrorV1::Contract(
                        "present snapshot file has no declared language".to_owned(),
                    )
                })?;
                names.push(ReportText::from(language.as_str()));
            }
        }
        // SAFETY: the immutable descriptors and names outlive this synchronous call.
        let status = unsafe {
            td_generation_languages(
                pins.as_ptr(),
                pins.len(),
                names.as_ptr(),
                names.len(),
                present.as_mut_ptr(),
                present.len(),
            )
        };
        check_export(status)?;
        match status {
            1 => {}
            2 => return Ok(None),
            _ => return Err(contract("invalid language selection").into()),
        }
    }
    let selected = descriptors
        .into_iter()
        .zip(present)
        .filter_map(|(d, flag)| (flag == 1).then_some(d))
        .collect::<Vec<_>>();
    if selected.is_empty() {
        return Err(super::production::CodeIndexInputErrorV1::NoExtractableFiles.into());
    }
    Ok(Some(selected))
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
    check_export(status)?;
    CodeGenerationId::new(std::str::from_utf8(&identity).map_err(contract)?).map_err(contract)
}

unsafe extern "C" {
    fn td_generation_sequence(
        parent: *const u8,
        parent_len: usize,
        repository: *const u8,
        repository_len: usize,
        same_repository: bool,
        same_project: bool,
        sealed: bool,
        snapshot_matches: bool,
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
        descriptors: *const RevisionPin,
        count: usize,
        names: *const ReportText,
        files: usize,
        present: *mut u8,
        present_len: usize,
    ) -> u32;
    fn td_generation_revisions(
        descriptors: *const RevisionPin,
        count: usize,
        prior: *const RevisionPin,
        prior_len: usize,
        grammar: *const ReportText,
        grammar_len: usize,
        extractor: *const ReportText,
        extractor_len: usize,
        parent: bool,
        chunk: bool,
        same_projection: bool,
        causes: *mut [usize; 2],
        capacity: usize,
        used: *mut usize,
        used_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

fn check_export(status: u32) -> Result<(), GenerationPlanningErrorV1> {
    // SAFETY: reads the current thread's trap from the immediately preceding call.
    let trap = unsafe { blood_last_trap_code() };
    if status == 0 || trap != 0 {
        return Err(contract(format!(
            "generation planning refused (trap {trap})"
        )));
    }
    Ok(())
}

fn generation_sequence(
    parent: Option<&CodeGenerationId>,
    repository: &ManifestDigest,
    same_repository: bool,
    same_project: bool,
    sealed: bool,
    snapshot_matches: bool,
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
            same_repository,
            same_project,
            sealed,
            snapshot_matches,
            &mut sequence,
            1,
        )
    };
    check_export(status)?;
    match status {
        1 => Ok(sequence),
        2 => Err(contract(
            "snapshot repository does not match the planner repository",
        )),
        3 => Err(GenerationPlanningErrorV1::ForeignParentIdentity),
        4 => Err(GenerationPlanningErrorV1::UnsealedParent),
        5 => Err(GenerationPlanningErrorV1::PriorSnapshotMismatch),
        6 => Err(contract("generation sequence overflow")),
        _ => Err(contract("unknown generation sequence decision")),
    }
}

/// Canonical zero digest substituted until the caller computes the real digest.
/// Callers exclude this placeholder from that computation, so it never
/// influences the result.
pub(crate) fn placeholder_digest() -> ManifestDigest {
    ManifestDigest::new(format!("sha256:{}", "0".repeat(64)))
        .expect("a zeroed sha256 digest is canonical")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::production::{CodeIndexInterruptionV1, UninterruptibleCodeIndexControlV1};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tracedecay_domain::{CodeSnapshotFileV1, ContentDigest, DomainError};

    fn digest(byte: char) -> ContentDigest {
        ContentDigest::new(format!("sha256:{}", byte.to_string().repeat(64))).expect("valid digest")
    }

    fn manifest_digest(byte: char) -> ManifestDigest {
        ManifestDigest::new(format!("sha256:{}", byte.to_string().repeat(64)))
            .expect("valid digest")
    }

    use tracedecay_domain::test_fixtures::id;

    fn repository() -> RepositoryId {
        id("repository.fixture")
    }

    fn project() -> ProjectId {
        id("project.fixture")
    }

    fn rust_descriptor() -> LanguageDescriptorV1 {
        LanguageDescriptorV1 {
            language: id("rust"),
            descriptor_revision: id("descriptor.rust.v1"),
            grammar_revision: id("grammar.tree-sitter.rust.v1"),
            extractor_revision: id("extractor.rust.v1"),
            aliases: vec!["rs".to_owned(), "rust".to_owned()],
            extensions: vec!["rs".to_owned()],
            root_markers: vec!["Cargo.toml".to_owned()],
            expando: tracedecay_domain::ExpandoBehaviorV1::MarkGenerated,
            stable_member_spans: true,
            capabilities: tracedecay_domain::LanguageCapabilitySetV1::default(),
        }
    }

    fn registry() -> StaticLanguageRegistry {
        StaticLanguageRegistry::try_from_descriptors(vec![rust_descriptor()])
            .expect("canonical fixture registry")
    }

    fn present_file(occurrence: &str, path: &str, content: char) -> CodeSnapshotFileV1 {
        CodeSnapshotFileV1 {
            file_occurrence_id: id(occurrence),
            logical_path: path.to_owned(),
            language: Some(id("rust")),
            content_digest: digest(content),
            disposition: SnapshotFileDispositionV1::Present,
        }
    }

    fn snapshot(files: Vec<CodeSnapshotFileV1>) -> CodeSnapshotV1 {
        CodeSnapshotV1 {
            repository: repository(),
            worktree: None,
            reference: None,
            source_revision: None,
            content_identity: digest('f'),
            captured_at: UtcMicros(1_000),
            files,
            omitted_sources: Vec::new(),
        }
    }

    fn validated(snapshot: CodeSnapshotV1) -> ValidatedCodeSnapshotV1 {
        let intake_digest =
            canonical_sha256(&(INTAKE_DIGEST_SEPARATOR, &snapshot)).expect("intake digest");
        ValidatedCodeSnapshotV1 {
            snapshot,
            intake_digest,
            validated_at: UtcMicros(2_000),
        }
    }

    fn planner() -> GenerationPlanner<StaticLanguageRegistry> {
        GenerationPlanner::new(project(), repository(), registry(), id("chunker.v1"))
    }

    type Prior<'a> = (&'a CodeGenerationManifestV1, &'a ValidatedCodeSnapshotV1);

    /// Plan as production does, keeping the typed planning refusal.
    fn plan(
        planner: &GenerationPlanner<StaticLanguageRegistry>,
        snapshot: &ValidatedCodeSnapshotV1,
        prior: Option<Prior<'_>>,
        invalidations: &[RebuildTriggerV1],
    ) -> Result<(CodeGenerationManifestV1, bool), GenerationPlanningErrorV1> {
        planner
            .plan_build(
                snapshot,
                prior.map(|(manifest, prior)| (manifest, &prior.snapshot, true)),
                &invalidations.iter().cloned().collect(),
                UtcMicros(3_000),
                &UninterruptibleCodeIndexControlV1,
            )
            .map(|(manifest, reuse)| (manifest, reuse == GenerationReuse::Incremental))
            .map_err(|error| match error {
                CodeIndexProductionErrorV1::Generation(error) => error,
                other => panic!("planning failed outside the planner: {other}"),
            })
    }

    /// The canonical digest that binds exactly these ordered causes.
    fn digest_with_causes(
        manifest: &CodeGenerationManifestV1,
        parent: &CodeGenerationManifestV1,
        causes: &[RebuildTriggerV1],
    ) -> ManifestDigest {
        canonical_sha256(&GenerationInvalidationDigestInput {
            domain: GENERATION_INVALIDATION_SEPARATOR,
            project_id: &manifest.project_id,
            repository: &repository(),
            parent_generation: Some(&parent.generation_id),
            parent_publication_fence: Some(&parent.seal.expected_digest),
            snapshot_digest: &manifest.snapshot_digest,
            registry_revision: &manifest.registry_revision,
            grammar_revisions: &manifest.grammar_revisions,
            extractor_revisions: &manifest.extractor_revisions,
            chunker_revision: &manifest.chunker_revision,
            planner: &manifest.seal.planner,
            rebuild_triggers: causes,
        })
        .expect("canonical invalidation inputs")
    }

    fn resealed(mut manifest: CodeGenerationManifestV1) -> CodeGenerationManifestV1 {
        manifest.seal.expected_digest = expected_seal_digest(&manifest).expect("reseal");
        manifest
    }

    fn two_file_snapshot() -> CodeSnapshotV1 {
        snapshot(vec![
            present_file("file.a", "src/a.rs", 'a'),
            present_file("file.b", "src/b.rs", 'b'),
        ])
    }

    #[test]
    fn generation_identity_is_monotonic_per_repository() {
        let snapshot = validated(two_file_snapshot());
        let planner = planner();
        let (genesis, reuse) = plan(&planner, &snapshot, None, &[]).expect("genesis");
        assert!(!reuse, "a generation without a parent has nothing to reuse");
        let (child, reuse) =
            plan(&planner, &snapshot, Some((&genesis, &snapshot)), &[]).expect("child");
        assert!(reuse);
        let (grandchild, _) =
            plan(&planner, &snapshot, Some((&child, &snapshot)), &[]).expect("grandchild");

        assert!(genesis.generation_id.as_str().contains(".00000001."));
        assert!(child.generation_id.as_str().contains(".00000002."));
        assert!(grandchild.generation_id.as_str().contains(".00000003."));
        // Zero-padded sequences keep lexicographic order aligned with the
        // monotonic sequence.
        assert!(genesis.generation_id < child.generation_id);
        assert!(child.generation_id < grandchild.generation_id);
        assert_eq!(
            child.parent_generation.as_ref(),
            Some(&genesis.generation_id)
        );
        assert_eq!(
            grandchild.parent_generation.as_ref(),
            Some(&child.generation_id)
        );

        // A different repository has its own discriminator and its own
        // monotonic sequence starting at one.
        let other = GenerationPlanner::new(
            project(),
            id("repository.other"),
            registry(),
            id("chunker.v1"),
        );
        let other_snapshot = validated(CodeSnapshotV1 {
            repository: id("repository.other"),
            ..two_file_snapshot()
        });
        let (other_genesis, _) = plan(&other, &other_snapshot, None, &[]).expect("other genesis");
        assert!(other_genesis.generation_id.as_str().contains(".00000001."));
        assert_ne!(
            other_genesis.generation_id.as_str()[..22],
            genesis.generation_id.as_str()[..22]
        );
        assert_eq!(
            plan(
                &planner,
                &snapshot,
                Some((&other_genesis, &other_snapshot)),
                &[]
            ),
            Err(GenerationPlanningErrorV1::ForeignParentIdentity)
        );
        assert!(matches!(
            plan(&planner, &other_snapshot, None, &[]),
            Err(GenerationPlanningErrorV1::Contract(_))
        ));

        let foreign_project = GenerationPlanner::new(
            id("project.foreign"),
            repository(),
            registry(),
            id("chunker.v1"),
        );
        let (foreign_genesis, _) =
            plan(&foreign_project, &snapshot, None, &[]).expect("foreign project genesis");
        assert_ne!(
            foreign_genesis.invalidation_digest,
            genesis.invalidation_digest
        );
        assert_ne!(foreign_genesis.generation_id, genesis.generation_id);
        assert_eq!(
            plan(
                &foreign_project,
                &snapshot,
                Some((&genesis, &snapshot)),
                &[]
            ),
            Err(GenerationPlanningErrorV1::ForeignParentIdentity)
        );
    }

    #[test]
    fn planning_rejects_unsealed_foreign_and_mismatched_parents() {
        let snapshot = validated(two_file_snapshot());
        let planner = planner();
        let (genesis, _) = plan(&planner, &snapshot, None, &[]).expect("genesis");
        let successor = |parent: &CodeGenerationManifestV1| {
            plan(&planner, &snapshot, Some((parent, &snapshot)), &[])
        };

        // Unsealed parent: the seal no longer matches the manifest inputs.
        let mut unsealed = genesis.clone();
        unsealed.seal.expected_digest = manifest_digest('9');
        assert_eq!(
            successor(&unsealed),
            Err(GenerationPlanningErrorV1::UnsealedParent)
        );

        // Foreign parent: an identity this planner never minted.
        let mut foreign = genesis.clone();
        let fingerprint = genesis
            .generation_id
            .as_str()
            .rsplit('.')
            .next()
            .expect("minted fingerprint");
        foreign.generation_id = id(&format!("generation.v1.00000002.00000001.{fingerprint}"));
        assert_eq!(
            successor(&resealed(foreign)),
            Err(GenerationPlanningErrorV1::ForeignParentIdentity)
        );

        // The parent was sealed over another snapshot.
        let other = validated(snapshot_of_one_file());
        assert_eq!(
            plan(&planner, &snapshot, Some((&genesis, &other)), &[]),
            Err(GenerationPlanningErrorV1::PriorSnapshotMismatch)
        );
    }

    fn snapshot_of_one_file() -> CodeSnapshotV1 {
        snapshot(vec![present_file("file.a", "src/a.rs", 'a')])
    }

    #[test]
    fn resealing_cannot_hide_a_generation_fingerprint_mismatch() {
        let planner = planner();
        let snapshot = validated(snapshot_of_one_file());
        let (mut tampered, _) = plan(&planner, &snapshot, None, &[]).expect("generation");
        let mut identity = tampered.generation_id.as_str().to_owned();
        let replacement = if identity.ends_with('0') { '1' } else { '0' };
        identity.pop();
        identity.push(replacement);
        tampered.generation_id = id(&identity);
        let tampered = resealed(tampered);

        assert_eq!(tampered.validate(), Err(DomainError::DigestMismatch));
        assert_eq!(
            plan(&planner, &snapshot, Some((&tampered, &snapshot)), &[]),
            Err(GenerationPlanningErrorV1::Contract(
                "manifest digest does not match its canonical domain-separated payload".to_owned(),
            ))
        );
    }

    #[test]
    fn generation_sequence_stays_within_the_domain_width() {
        let planner = planner();
        let snapshot = validated(two_file_snapshot());
        let (genesis, _) = plan(&planner, &snapshot, None, &[]).expect("genesis");
        let at = |sequence: &str| {
            let mut parent = genesis.clone();
            parent.generation_id = id(&genesis
                .generation_id
                .as_str()
                .replace(".00000001.", sequence));
            resealed(parent)
        };
        let (last, _) = plan(
            &planner,
            &snapshot,
            Some((&at(".99999998."), &snapshot)),
            &[],
        )
        .expect("the last sequence is usable");
        assert!(last.generation_id.as_str().contains(".99999999."));
        assert_eq!(
            plan(
                &planner,
                &snapshot,
                Some((&at(".99999999."), &snapshot)),
                &[]
            ),
            Err(GenerationPlanningErrorV1::Contract(
                "generation sequence overflow".to_owned()
            ))
        );
    }

    #[test]
    fn incompatible_and_declared_causes_are_sealed_in_canonical_order() {
        let current = validated(two_file_snapshot());
        let (parent, _) = plan(&planner(), &current, None, &[]).expect("parent");
        let grammar = || RebuildTriggerV1::GrammarRevision(id("rust"));
        let extractor = |language| RebuildTriggerV1::ExtractorRevision(id(language));
        let chunker = || RebuildTriggerV1::ChunkerRevision;
        let mut regrammared = rust_descriptor();
        regrammared.grammar_revision = id("grammar.tree-sitter.rust.v2");
        let mut upgraded = regrammared.clone();
        upgraded.extractor_revision = id("extractor.rust.v2");

        for (descriptor, chunker_revision, declared, causes) in [
            (rust_descriptor(), "chunker.v1", vec![], vec![]),
            (rust_descriptor(), "chunker.v2", vec![], vec![chunker()]),
            (
                rust_descriptor(),
                "chunker.v1",
                vec![chunker()],
                vec![chunker()],
            ),
            (regrammared, "chunker.v1", vec![], vec![grammar()]),
            (
                upgraded,
                "chunker.v2",
                vec![grammar(), extractor("go"), chunker()],
                vec![grammar(), extractor("go"), extractor("rust"), chunker()],
            ),
        ] {
            let planner = GenerationPlanner::new(
                project(),
                repository(),
                StaticLanguageRegistry::try_from_descriptors(vec![descriptor]).unwrap(),
                id(chunker_revision),
            );
            let (manifest, reuse) =
                plan(&planner, &current, Some((&parent, &current)), &declared).expect("successor");
            assert_eq!(reuse, causes.is_empty(), "{causes:?}");
            assert_eq!(
                manifest.invalidation_digest,
                digest_with_causes(&manifest, &parent, &causes),
                "{causes:?}"
            );
            // A declared language absent from the snapshot gets no pin.
            assert_eq!(manifest.grammar_revisions.len(), 1);
            assert_eq!(manifest.grammar_revisions[0].0, id("rust"));
        }
    }

    #[test]
    fn retained_call_graph_revisions_reextract_unchanged_sources() {
        let current_registry = StaticLanguageRegistry::try_new().unwrap();
        // Canonical language order.
        let previous_revisions = [
            ("astro", 10),
            ("rust", 19),
            ("svelte", 10),
            ("typescript", 14),
        ];
        let descriptors = previous_revisions
            .iter()
            .map(|(language, _)| {
                current_registry
                    .descriptor(&id::<LanguageId>(language))
                    .expect("compiled language")
                    .clone()
            })
            .collect::<Vec<_>>();
        let previous_descriptors = descriptors
            .iter()
            .cloned()
            .zip(previous_revisions)
            .map(|(mut descriptor, (language, revision))| {
                descriptor.extractor_revision = id(&format!("extractor.{language}.v{revision}"));
                descriptor
            })
            .collect();
        let current_registry = StaticLanguageRegistry::try_from_descriptors(descriptors).unwrap();
        let previous = GenerationPlanner::new(
            project(),
            repository(),
            StaticLanguageRegistry::try_from_descriptors(previous_descriptors)
                .expect("previous published descriptors"),
            id("chunker.daemon.v4"),
        );
        let current = GenerationPlanner::new(
            project(),
            repository(),
            current_registry,
            id("chunker.daemon.v6"),
        );
        let unchanged = validated(snapshot(
            previous_revisions
                .iter()
                .map(|(language, _)| {
                    let mut source =
                        present_file(&format!("file.{language}"), &format!("src/{language}"), 'a');
                    source.language = Some(id(language));
                    source
                })
                .collect(),
        ));
        let (prior, _) = plan(&previous, &unchanged, None, &[]).expect("previous generation");
        let (manifest, reuse) = plan(&current, &unchanged, Some((&prior, &unchanged)), &[])
            .expect("normal upgrade without source changes");

        assert!(!reuse);
        let mut causes = previous_revisions
            .iter()
            .map(|(language, _)| RebuildTriggerV1::ExtractorRevision(id(language)))
            .collect::<Vec<_>>();
        causes.push(RebuildTriggerV1::ChunkerRevision);
        assert_eq!(
            manifest.invalidation_digest,
            digest_with_causes(&manifest, &prior, &causes)
        );
    }

    #[test]
    fn a_full_registry_seals_only_the_present_language() {
        let available = StaticLanguageRegistry::try_new().unwrap();
        let rust = available.descriptor(&id("rust")).unwrap().clone();
        let selected = StaticLanguageRegistry::try_from_descriptors(vec![rust.clone()]).unwrap();
        let snapshot = validated(two_file_snapshot());
        let seal = |registry| {
            let planner =
                GenerationPlanner::new(project(), repository(), registry, id("chunker.v1"));
            plan(&planner, &snapshot, None, &[]).unwrap().0
        };
        let manifest = seal(available);
        assert_eq!(
            manifest.grammar_revisions,
            vec![(id("rust"), rust.grammar_revision)]
        );
        assert_eq!(
            manifest.extractor_revisions,
            vec![(id("rust"), rust.extractor_revision)]
        );
        assert_eq!(manifest, seal(selected));
    }

    #[test]
    fn cancellation_precedes_a_missing_descriptor_in_the_second_batch() {
        struct Cancel(AtomicUsize);
        impl CodeIndexExecutionControlV1 for Cancel {
            fn is_cancelled(&self) -> bool {
                self.0.fetch_add(1, Ordering::Relaxed) > 0
            }

            fn is_deadline_exceeded(&self) -> bool {
                false
            }
        }

        let available = StaticLanguageRegistry::try_new().unwrap();
        let go = available.descriptor(&id("go")).unwrap().clone();
        let planner = GenerationPlanner::new(
            project(),
            repository(),
            StaticLanguageRegistry::try_from_descriptors(vec![go]).unwrap(),
            id("chunker.v1"),
        );
        let attempt = |prefix: usize| {
            let mut files = (0..prefix)
                .map(|i| CodeSnapshotFileV1 {
                    language: Some(id("go")),
                    ..present_file(&format!("file.{i:02}"), &format!("src/{i:02}.go"), 'b')
                })
                .collect::<Vec<_>>();
            files.push(present_file("file.rust", "src/lib.rs", 'a'));
            planner.plan_build(
                &validated(snapshot(files)),
                None,
                &BTreeSet::new(),
                UtcMicros(3_000),
                &Cancel(AtomicUsize::new(0)),
            )
        };
        assert!(matches!(
            attempt(0),
            Err(CodeIndexProductionErrorV1::Contract(_))
        ));
        assert!(matches!(
            attempt(LANGUAGE_BATCH_SIZE),
            Err(CodeIndexProductionErrorV1::Interrupted(
                CodeIndexInterruptionV1::Cancelled
            ))
        ));
    }
}
