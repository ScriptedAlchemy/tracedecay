//! Blood admits generation ancestry, selects canonical revision pins and
//! rebuild causes, and merges file plans by logical path. Rust supplies the
//! registry and the domain serializer shared with publication. Capture hints
//! remain evidence only and never enter the invalidation digest.

use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::panic::{AssertUnwindSafe, catch_unwind};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracedecay_domain::{
    ChunkerRevision, CodeGenerationId, CodeGenerationManifestV1, CodeSnapshotFileV1,
    CodeSnapshotV1, ComponentVersion, ContentDigest, ExtractorRevision, FileOccurrenceId,
    GenerationSealV1, GrammarRevision, LanguageId, LanguageRegistryRevision, ManifestDigest,
    ProjectId, RepositoryId, SnapshotFileDispositionV1, UtcMicros, canonical_sha256,
    sha256_hex_suffix,
};

use super::capabilities::expected_seal_digest;
use super::intake::{INTAKE_DIGEST_SEPARATOR, ValidatedCodeSnapshotV1};
use super::languages::LanguageRegistry;
use super::production::{
    CodeIndexExecutionControlV1, CodeIndexInterruptionV1, CodeIndexProductionErrorV1,
    UninterruptibleCodeIndexControlV1, checkpoint,
};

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
    #[error("no language descriptor is registered for {0}")]
    RegistryMiss(LanguageId),
    #[error("the prior snapshot does not match the prior generation manifest")]
    PriorSnapshotMismatch,
    #[error("generation planning interrupted: {0:?}")]
    Interrupted(CodeIndexInterruptionV1),
    #[error("contract violation: {0}")]
    Contract(String),
}

/// Why an incremental plan escalated to a full rebuild (Plan 25: incompatible
/// schema, grammar, or identity changes force a full rebuild with a
/// declared reason).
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

/// What the next generation does with one logical path.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "action", content = "detail", rename_all = "snake_case")]
pub enum FileExtractionActionV1 {
    /// Content identity matched the prior generation: the current file
    /// occurrence reuses the prior extraction evidence by identity digest.
    CarryForward {
        /// The file occurrence in the current snapshot.
        file_occurrence_id: FileOccurrenceId,
        /// The prior file occurrence whose extraction evidence is reused.
        prior_file_occurrence_id: FileOccurrenceId,
        /// The shared content identity digest.
        content_digest: ContentDigest,
    },
    /// The file must be (re-)extracted: new, changed, or previously not
    /// present as extractable source.
    ReExtract { file: CodeSnapshotFileV1 },
    /// The file was extractable in the prior generation and is gone (or no
    /// longer present) in the current snapshot.
    Deleted {
        prior_file_occurrence_id: FileOccurrenceId,
    },
}

/// The planned disposition of one logical path.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FileExtractionPlanV1 {
    pub logical_path: String,
    pub action: FileExtractionActionV1,
}

/// The minimal re-extraction plan from one prior generation to the current
/// snapshot (Plan 25: reparse only changed content or descriptor
/// inputs). Content identity digests are the reuse authority; the capture-
/// declared changed-file set is recorded as evidence only.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct GenerationIncrementPlanV1 {
    pub prior_generation: CodeGenerationId,
    /// Empty when the plan is incremental; non-empty triggers mean every
    /// present file re-extracts (a declared full rebuild).
    pub rebuild_triggers: Vec<RebuildTriggerV1>,
    /// Complete canonical invalidation inputs. Capture hints are deliberately
    /// excluded because they are evidence, not reuse authority.
    pub invalidation_digest: ManifestDigest,
    /// Canonically ordered by logical path.
    pub files: Vec<FileExtractionPlanV1>,
    /// The capture-declared changed logical paths, recorded as evidence.
    /// Digest comparison, not this hint, decides reuse.
    pub capture_changed_files: Vec<String>,
    pub carried_forward: u64,
    pub reextract: u64,
    pub deleted: u64,
}

impl GenerationIncrementPlanV1 {
    /// Whether this plan is a declared full rebuild.
    pub fn is_full_rebuild(&self) -> bool {
        !self.rebuild_triggers.is_empty()
    }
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
pub struct GenerationPlanner<R: LanguageRegistry> {
    project_id: ProjectId,
    repository: RepositoryId,
    registry: R,
    chunker_revision: ChunkerRevision,
    planner: ComponentVersion,
}

impl<R: LanguageRegistry> GenerationPlanner<R> {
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

    /// The repository this planner mints generation identity for.
    pub fn repository(&self) -> &RepositoryId {
        &self.repository
    }

    /// Mint a successor bound to this repository and invalidation digest.
    pub fn next_generation_id(
        &self,
        parent: Option<&CodeGenerationId>,
        invalidation_digest: &ManifestDigest,
    ) -> Result<CodeGenerationId, GenerationPlanningErrorV1> {
        invalidation_digest.validate().map_err(contract)?;
        let discriminator = repository_discriminator(&self.repository)?;
        let sequence = generation_sequence(parent, &discriminator, true, true, true, true, true)?;
        mint(&discriminator, sequence, invalidation_digest)
    }

    /// Plan and seal one immutable generation from one validated snapshot.
    ///
    /// `sealed_at` is an input (never a wall-clock read), so identical inputs
    /// produce an identical manifest and seal. When `parent` is supplied it
    /// must be sealed and minted by this planner's repository chain; the new
    /// manifest records it as `parent_generation`.
    pub fn plan_generation(
        &self,
        snapshot: &ValidatedCodeSnapshotV1,
        parent: Option<&CodeGenerationManifestV1>,
        sealed_at: UtcMicros,
    ) -> Result<CodeGenerationManifestV1, GenerationPlanningErrorV1> {
        self.plan_generation_with_invalidation(snapshot, parent, &BTreeSet::new(), sealed_at)
    }

    /// Plan and seal one immutable generation while binding every inferred and
    /// explicitly declared rebuild cause into its identity and publication
    /// fence.
    #[tracing::instrument(name = "code_index.build.plan_full", level = "trace", skip_all)]
    pub fn plan_generation_with_invalidation(
        &self,
        snapshot: &ValidatedCodeSnapshotV1,
        parent: Option<&CodeGenerationManifestV1>,
        invalidations: &BTreeSet<RebuildTriggerV1>,
        sealed_at: UtcMicros,
    ) -> Result<CodeGenerationManifestV1, GenerationPlanningErrorV1> {
        let inputs = self.inputs(
            snapshot,
            parent,
            None,
            invalidations,
            &UninterruptibleCodeIndexControlV1,
            true,
        )?;
        self.seal(snapshot, parent, inputs, sealed_at)
    }

    /// Production consumes only the sealed manifest and reuse decision.
    /// Both derive from the same pins and invalidation digest.
    #[tracing::instrument(name = "code_index.build.plan_generation", level = "trace", skip_all)]
    pub(crate) fn plan_build(
        &self,
        snapshot: &ValidatedCodeSnapshotV1,
        prior: Option<(&CodeGenerationManifestV1, &CodeSnapshotV1)>,
        invalidations: &BTreeSet<RebuildTriggerV1>,
        sealed_at: UtcMicros,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<(CodeGenerationManifestV1, bool), CodeIndexProductionErrorV1> {
        checkpoint(control)?;
        let parent = prior.map(|(manifest, _)| manifest);
        let inputs = self
            .inputs(
                snapshot,
                parent,
                prior.map(|(_, snapshot)| snapshot),
                invalidations,
                control,
                true,
            )
            .map_err(|error| match error {
                GenerationPlanningErrorV1::Interrupted(reason) => {
                    CodeIndexProductionErrorV1::Interrupted(reason)
                }
                other => CodeIndexProductionErrorV1::Generation(other),
            })?;
        checkpoint(control)?;
        let reuse = parent.is_some() && inputs.reuse;
        let manifest = self
            .seal(snapshot, parent, inputs, sealed_at)
            .map_err(CodeIndexProductionErrorV1::Generation)?;
        Ok((manifest, reuse))
    }

    fn seal(
        &self,
        snapshot: &ValidatedCodeSnapshotV1,
        parent: Option<&CodeGenerationManifestV1>,
        inputs: GenerationInputs,
        sealed_at: UtcMicros,
    ) -> Result<CodeGenerationManifestV1, GenerationPlanningErrorV1> {
        let generation_id = mint(
            &inputs.discriminator,
            inputs.sequence,
            &inputs.invalidation_digest,
        )?;
        let mut manifest = CodeGenerationManifestV1 {
            project_id: self.project_id.clone(),
            generation_id,
            snapshot_digest: snapshot.intake_digest.clone(),
            invalidation_digest: inputs.invalidation_digest,
            registry_revision: inputs.registry_revision,
            grammar_revisions: inputs.grammar,
            extractor_revisions: inputs.extractors,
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
        Ok(manifest)
    }

    /// Plan the minimal re-extraction work from one prior sealed generation
    /// to the current validated snapshot (Plan 25: reuse file and symbol
    /// results only when content, grammar, extractor, and identity
    /// inputs match).
    ///
    /// `changed_files` is the capture-declared changed logical-path set. It is
    /// recorded as evidence; content identity digests alone decide reuse, so a
    /// hinted-but-identical file carries forward and an unhinted-but-changed
    /// file still re-extracts.
    pub fn plan_increment(
        &self,
        prior_manifest: &CodeGenerationManifestV1,
        prior_snapshot: &CodeSnapshotV1,
        current: &ValidatedCodeSnapshotV1,
        changed_files: &BTreeSet<String>,
    ) -> Result<GenerationIncrementPlanV1, GenerationPlanningErrorV1> {
        self.plan_increment_with_invalidation(
            prior_manifest,
            prior_snapshot,
            current,
            changed_files,
            &BTreeSet::new(),
        )
    }

    /// Plan an increment with additional conservative invalidations supplied
    /// by the owning application boundary. Schema/identity revisions and
    /// quarantined corruption are not inferable from a snapshot,
    /// so callers must declare them explicitly. Declared reasons are merged
    /// with descriptor and chunker incompatibilities.
    #[tracing::instrument(name = "code_index.build.plan_increment", level = "trace", skip_all)]
    pub fn plan_increment_with_invalidation(
        &self,
        prior_manifest: &CodeGenerationManifestV1,
        prior_snapshot: &CodeSnapshotV1,
        current: &ValidatedCodeSnapshotV1,
        changed_files: &BTreeSet<String>,
        invalidations: &BTreeSet<RebuildTriggerV1>,
    ) -> Result<GenerationIncrementPlanV1, GenerationPlanningErrorV1> {
        let inputs = self.inputs(
            current,
            Some(prior_manifest),
            Some(prior_snapshot),
            invalidations,
            &UninterruptibleCodeIndexControlV1,
            false,
        )?;
        let mut rows = FileRows {
            prior: &prior_snapshot.files,
            current: &current.snapshot.files,
            files: Vec::new(),
        };
        let mut counts = [0_u64; 3];
        // SAFETY: Blood visits borrowed rows synchronously and writes three counts.
        let status = unsafe {
            td_generation_files(
                rows.prior.len(),
                rows.current.len(),
                !inputs.reuse,
                std::ptr::from_mut(&mut rows) as usize,
                file_row as *const () as usize,
                counts.as_mut_ptr(),
                counts.len(),
            )
        };
        check_export(status)?;
        crate::observe::record_rebuild_state(if inputs.reuse { "increment" } else { "rebuild" });
        Ok(GenerationIncrementPlanV1 {
            prior_generation: prior_manifest.generation_id.clone(),
            rebuild_triggers: inputs.triggers,
            invalidation_digest: inputs.invalidation_digest,
            files: rows.files,
            capture_changed_files: changed_files.iter().cloned().collect(),
            carried_forward: counts[0],
            reextract: counts[1],
            deleted: counts[2],
        })
    }

    fn inputs(
        &self,
        snapshot: &ValidatedCodeSnapshotV1,
        parent: Option<&CodeGenerationManifestV1>,
        prior_snapshot: Option<&CodeSnapshotV1>,
        invalidations: &BTreeSet<RebuildTriggerV1>,
        control: &dyn CodeIndexExecutionControlV1,
        mint: bool,
    ) -> Result<GenerationInputs, GenerationPlanningErrorV1> {
        let discriminator = repository_discriminator(&self.repository)?;
        let sealed = if let Some(parent) = parent {
            parent.validate().map_err(contract)?;
            parent.seal.expected_digest == expected_seal_digest(parent).map_err(contract)?
        } else {
            true
        };
        let snapshot_matches = match (parent, prior_snapshot) {
            (Some(parent), Some(prior)) => {
                parent.snapshot_digest
                    == canonical_sha256(&(INTAKE_DIGEST_SEPARATOR, prior)).map_err(contract)?
            }
            _ => true,
        };
        let sequence = generation_sequence(
            parent.map(|p| &p.generation_id),
            &discriminator,
            snapshot.snapshot.repository == self.repository,
            parent.is_none_or(|p| p.project_id == self.project_id),
            sealed,
            snapshot_matches,
            mint,
        )?;
        let mut rows = RevisionRows {
            files: &snapshot.snapshot.files,
            declared: invalidations.iter().collect(),
            registry: &self.registry,
            parent,
            control,
            grammar: Vec::new(),
            extractors: Vec::new(),
            triggers: Vec::new(),
            failure: None,
        };
        // SAFETY: the snapshot, declarations and sink live through all synchronous
        // callbacks. The borrowed language bytes remain immutable throughout.
        let status = unsafe {
            td_generation_revisions(
                rows.files.len() + rows.declared.len(),
                parent.is_some_and(|p| p.chunker_revision != self.chunker_revision),
                std::ptr::from_mut(&mut rows) as usize,
                language_row as *const () as usize,
                revision_row as *const () as usize,
            )
        };
        let result = check_export(status);
        if let Some(error) = rows.failure {
            return Err(error);
        }
        result?;
        let registry_revision = self.registry.registry_revision();
        let invalidation_digest = canonical_sha256(&GenerationInvalidationDigestInput {
            domain: GENERATION_INVALIDATION_SEPARATOR,
            project_id: &self.project_id,
            repository: &self.repository,
            parent_generation: parent.map(|p| &p.generation_id),
            parent_publication_fence: parent.map(|p| &p.seal.expected_digest),
            snapshot_digest: &snapshot.intake_digest,
            registry_revision: &registry_revision,
            grammar_revisions: &rows.grammar,
            extractor_revisions: &rows.extractors,
            chunker_revision: &self.chunker_revision,
            planner: &self.planner,
            rebuild_triggers: &rows.triggers,
        })
        .map_err(contract)?;
        Ok(GenerationInputs {
            discriminator,
            sequence,
            registry_revision,
            invalidation_digest,
            grammar: rows.grammar,
            extractors: rows.extractors,
            triggers: rows.triggers,
            reuse: status == 1,
        })
    }
}

struct GenerationInputs {
    discriminator: String,
    sequence: u64,
    registry_revision: LanguageRegistryRevision,
    invalidation_digest: ManifestDigest,
    grammar: Vec<(LanguageId, GrammarRevision)>,
    extractors: Vec<(LanguageId, ExtractorRevision)>,
    triggers: Vec<RebuildTriggerV1>,
    reuse: bool,
}

fn contract(error: impl std::fmt::Display) -> GenerationPlanningErrorV1 {
    GenerationPlanningErrorV1::Contract(error.to_string())
}

fn mint(
    discriminator: &str,
    sequence: u64,
    digest: &ManifestDigest,
) -> Result<CodeGenerationId, GenerationPlanningErrorV1> {
    let fingerprint = sha256_hex_suffix(digest.as_str())
        .ok_or_else(|| contract("invalidation digest is not a sha256 manifest digest"))?;
    CodeGenerationId::new(format!(
        "generation.v1.{discriminator}.{sequence:08}.{fingerprint}"
    ))
    .map_err(contract)
}

/// The per-repository discriminator segment of minted generation identity.
fn repository_discriminator(
    repository: &RepositoryId,
) -> Result<String, GenerationPlanningErrorV1> {
    let digest =
        canonical_sha256(&(GENERATION_ID_SEPARATOR, repository.as_str())).map_err(contract)?;
    Ok(digest
        .as_str()
        .trim_start_matches("sha256:")
        .chars()
        .take(8)
        .collect())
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
        mint: bool,
        sequence: *mut u64,
        sequence_len: usize,
    ) -> u32;
    fn td_generation_revisions(
        count: usize,
        chunk_changed: bool,
        context: usize,
        read: usize,
        write: usize,
    ) -> u32;
    fn td_generation_files(
        before: usize,
        after: usize,
        rebuild: bool,
        context: usize,
        callback: usize,
        totals: *mut u64,
        totals_len: usize,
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
    discriminator: &str,
    same_repository: bool,
    same_project: bool,
    sealed: bool,
    snapshot_matches: bool,
    mint: bool,
) -> Result<u64, GenerationPlanningErrorV1> {
    let parent = parent.map_or("", CodeGenerationId::as_str);
    let mut sequence = 0;
    // SAFETY: both immutable strings and the output word live through this call.
    let status = unsafe {
        td_generation_sequence(
            parent.as_ptr(),
            parent.len(),
            discriminator.as_ptr(),
            discriminator.len(),
            same_repository,
            same_project,
            sealed,
            snapshot_matches,
            mint,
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

struct RevisionRows<'a> {
    files: &'a [CodeSnapshotFileV1],
    declared: Vec<&'a RebuildTriggerV1>,
    registry: &'a dyn LanguageRegistry,
    parent: Option<&'a CodeGenerationManifestV1>,
    control: &'a dyn CodeIndexExecutionControlV1,
    grammar: Vec<(LanguageId, GrammarRevision)>,
    extractors: Vec<(LanguageId, ExtractorRevision)>,
    triggers: Vec<RebuildTriggerV1>,
    failure: Option<GenerationPlanningErrorV1>,
}

impl<'a> RevisionRows<'a> {
    fn guard(
        &mut self,
        work: impl FnOnce(&mut Self) -> Result<u32, GenerationPlanningErrorV1>,
    ) -> u32 {
        self.failure = Some(match catch_unwind(AssertUnwindSafe(|| work(self))) {
            Ok(Ok(code)) => return code,
            Ok(Err(error)) => error,
            Err(_) => contract("generation provider panicked"),
        });
        0
    }

    fn source(
        &self,
        input: usize,
    ) -> Result<(u32, Option<&'a LanguageId>), GenerationPlanningErrorV1> {
        if let Some(file) = self.files.get(input) {
            if file.disposition != SnapshotFileDispositionV1::Present {
                return Ok((16, None));
            }
            let language = file
                .language
                .as_ref()
                .ok_or_else(|| contract("present snapshot file without language"))?;
            return Ok((1, Some(language)));
        }
        match self.declared.get(input - self.files.len()).copied() {
            Some(RebuildTriggerV1::GrammarRevision(language)) => Ok((2, Some(language))),
            Some(RebuildTriggerV1::ExtractorRevision(language)) => Ok((4, Some(language))),
            Some(RebuildTriggerV1::ChunkerRevision) => Ok((8, None)),
            None => Err(contract("invalid generation input ordinal")),
        }
    }

    fn write(&mut self, kind: u32, input: usize) -> Result<u32, GenerationPlanningErrorV1> {
        if kind == 8 {
            self.triggers.push(RebuildTriggerV1::ChunkerRevision);
            return Ok(1);
        }
        let language = self
            .source(input)?
            .1
            .ok_or_else(|| contract("missing revision language"))?;
        match kind {
            1 => {
                let descriptor = self
                    .registry
                    .descriptor(language)
                    .ok_or_else(|| GenerationPlanningErrorV1::RegistryMiss(language.clone()))?;
                self.grammar
                    .push((language.clone(), descriptor.grammar_revision.clone()));
                self.extractors
                    .push((language.clone(), descriptor.extractor_revision.clone()));
                // Domain validation guarantees parallel, strictly ordered revision sets.
                let prior = self.parent.and_then(|p| {
                    let i = p
                        .grammar_revisions
                        .binary_search_by(|(key, _)| key.cmp(language))
                        .ok()?;
                    Some((&p.grammar_revisions[i].1, &p.extractor_revisions[i].1))
                });
                if let Some((grammar, extractor)) = prior {
                    return Ok(9
                        | (u32::from(grammar == &descriptor.grammar_revision) << 1)
                        | (u32::from(extractor == &descriptor.extractor_revision) << 2));
                }
            }
            2 => self
                .triggers
                .push(RebuildTriggerV1::GrammarRevision(language.clone())),
            4 => self
                .triggers
                .push(RebuildTriggerV1::ExtractorRevision(language.clone())),
            _ => return Err(contract("unknown generation revision request")),
        }
        Ok(1)
    }
}

unsafe extern "C" fn language_row(
    context: usize,
    input: usize,
    words: *mut u64,
    len: usize,
) -> u32 {
    // SAFETY: Blood serializes callbacks over the borrowed revision provider.
    let rows = unsafe { &mut *(context as *mut RevisionRows<'_>) };
    rows.guard(|rows| {
        if input.is_multiple_of(64) {
            checkpoint(rows.control).map_err(|error| match error {
                CodeIndexProductionErrorV1::Interrupted(reason) => {
                    GenerationPlanningErrorV1::Interrupted(reason)
                }
                other => contract(other),
            })?;
        }
        let (kind, language) = rows.source(input)?;
        if let Some(language) = language {
            if len != 2 || words.is_null() {
                return Err(contract("invalid generation language span"));
            }
            let text = language.as_str();
            // SAFETY: the callback owns this two-word output slice until it returns.
            unsafe {
                words
                    .cast::<[u64; 2]>()
                    .write([text.as_ptr() as u64, text.len() as u64])
            };
        }
        Ok(kind)
    })
}

unsafe extern "C" fn revision_row(context: usize, kind: u32, input: usize) -> u32 {
    // SAFETY: Blood serializes callbacks over the borrowed revision provider.
    let rows = unsafe { &mut *(context as *mut RevisionRows<'_>) };
    rows.guard(|rows| rows.write(kind, input))
}

struct FileRows<'a> {
    prior: &'a [CodeSnapshotFileV1],
    current: &'a [CodeSnapshotFileV1],
    files: Vec<FileExtractionPlanV1>,
}

unsafe extern "C" fn file_row(context: usize, kind: u32, i: usize, j: usize) -> u32 {
    // SAFETY: Blood serializes callbacks over the borrowed file rows.
    let rows = unsafe { &mut *(context as *mut FileRows<'_>) };
    if matches!(kind, 0 | 5 | 6) {
        let left = if kind == 6 { rows.current } else { rows.prior };
        let right = if kind == 5 { rows.prior } else { rows.current };
        let (Some(a), Some(b)) = (left.get(i), right.get(j)) else {
            return 0;
        };
        if a.disposition != SnapshotFileDispositionV1::Present {
            return 4;
        }
        return match a.logical_path.cmp(&b.logical_path) {
            Ordering::Less => 1,
            Ordering::Greater => 2,
            Ordering::Equal if kind == 0 && a.content_digest == b.content_digest => 7,
            Ordering::Equal => 3,
        };
    }
    let prior = rows.prior.get(i);
    let current = rows.current.get(j);
    let (file, action) = match (kind, prior, current) {
        (1, Some(p), _) => (
            p,
            FileExtractionActionV1::Deleted {
                prior_file_occurrence_id: p.file_occurrence_id.clone(),
            },
        ),
        (2 | 4, _, Some(c)) => (c, FileExtractionActionV1::ReExtract { file: c.clone() }),
        (3, Some(p), Some(c)) => (
            c,
            FileExtractionActionV1::CarryForward {
                file_occurrence_id: c.file_occurrence_id.clone(),
                prior_file_occurrence_id: p.file_occurrence_id.clone(),
                content_digest: c.content_digest.clone(),
            },
        ),
        _ => return 0,
    };
    rows.files.push(FileExtractionPlanV1 {
        logical_path: file.logical_path.clone(),
        action,
    });
    1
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
    use crate::languages::StaticLanguageRegistry;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
    use tracedecay_domain::LanguageDescriptorV1;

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

        let genesis = planner
            .plan_generation(&snapshot, None, UtcMicros(3_000))
            .expect("genesis generation");
        let child = planner
            .plan_generation(&snapshot, Some(&genesis), UtcMicros(4_000))
            .expect("child generation");
        let grandchild = planner
            .plan_generation(&snapshot, Some(&child), UtcMicros(5_000))
            .expect("grandchild generation");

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
        let other_planner = GenerationPlanner::new(
            project(),
            id("repository.other"),
            registry(),
            id("chunker.v1"),
        );
        let other_snapshot = validated(CodeSnapshotV1 {
            repository: id("repository.other"),
            ..two_file_snapshot()
        });
        let other_genesis = other_planner
            .plan_generation(&other_snapshot, None, UtcMicros(3_000))
            .expect("other repository genesis");
        assert!(other_genesis.generation_id.as_str().contains(".00000001."));
        assert_ne!(other_genesis.generation_id, genesis.generation_id);

        let foreign_project_planner = GenerationPlanner::new(
            id("project.foreign"),
            repository(),
            registry(),
            id("chunker.v1"),
        );
        let foreign_project_genesis = foreign_project_planner
            .plan_generation(&snapshot, None, UtcMicros(3_000))
            .expect("foreign project genesis");
        assert_ne!(
            foreign_project_genesis.invalidation_digest,
            genesis.invalidation_digest
        );
        assert_ne!(foreign_project_genesis.generation_id, genesis.generation_id);
        assert_eq!(
            foreign_project_planner.plan_generation(&snapshot, Some(&genesis), UtcMicros(4_000)),
            Err(GenerationPlanningErrorV1::ForeignParentIdentity)
        );
    }

    #[test]
    fn seal_is_deterministic_and_resealing_reproduces_the_digest() {
        let snapshot = validated(two_file_snapshot());
        let planner = planner();

        let first = planner
            .plan_generation(&snapshot, None, UtcMicros(3_000))
            .expect("first planning");
        let second = planner
            .plan_generation(&snapshot, None, UtcMicros(3_000))
            .expect("second planning");
        // Identical inputs (including the supplied seal timestamp) produce an
        // identical manifest and seal.
        assert_eq!(first, second);

        // The seal satisfies the published emitter rule, and re-sealing the
        // sealed manifest reproduces the identical digest.
        let expected = expected_seal_digest(&first).expect("seal digest recomputes");
        assert_eq!(first.seal.expected_digest, expected);

        // The seal covers generation inputs: a different parent chain or
        // snapshot produces a different digest.
        let child = planner
            .plan_generation(&snapshot, Some(&first), UtcMicros(3_000))
            .expect("child generation");
        assert_ne!(child.seal.expected_digest, first.seal.expected_digest);
    }

    #[test]
    fn planning_rejects_unsealed_and_foreign_parents() {
        let snapshot = validated(two_file_snapshot());
        let planner = planner();
        let genesis = planner
            .plan_generation(&snapshot, None, UtcMicros(3_000))
            .expect("genesis");

        // Unsealed parent: the seal no longer matches the manifest inputs.
        let mut unsealed = genesis.clone();
        unsealed.seal.expected_digest = manifest_digest('9');
        assert_eq!(
            planner.plan_generation(&snapshot, Some(&unsealed), UtcMicros(4_000)),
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
        foreign.parent_generation = None;
        foreign.seal.expected_digest = expected_seal_digest(&foreign).expect("foreign reseal");
        assert_eq!(
            planner.plan_generation(&snapshot, Some(&foreign), UtcMicros(4_000)),
            Err(GenerationPlanningErrorV1::ForeignParentIdentity)
        );

        // Another repository's minted identity is also foreign here.
        let other_planner = GenerationPlanner::new(
            project(),
            id("repository.other"),
            registry(),
            id("chunker.v1"),
        );
        let other_snapshot = validated(CodeSnapshotV1 {
            repository: id("repository.other"),
            ..two_file_snapshot()
        });
        let other_genesis = other_planner
            .plan_generation(&other_snapshot, None, UtcMicros(3_000))
            .expect("other genesis");
        assert_eq!(
            planner.plan_generation(&snapshot, Some(&other_genesis), UtcMicros(4_000)),
            Err(GenerationPlanningErrorV1::ForeignParentIdentity)
        );
    }

    #[test]
    fn generation_sequence_stays_within_the_domain_width() {
        let planner = planner();
        let digest = manifest_digest('a');
        let first = planner.next_generation_id(None, &digest).unwrap();
        let last = id(&first.as_str().replace(".00000001.", ".99999999."));
        assert!(matches!(
            planner.next_generation_id(Some(&last), &digest),
            Err(GenerationPlanningErrorV1::Contract(_))
        ));
    }

    #[test]
    fn build_seals_the_same_ordered_invalidation_as_the_increment() {
        let planner = planner();
        let current = validated(two_file_snapshot());
        let parent = planner
            .plan_generation(&current, None, UtcMicros(3_000))
            .unwrap();
        let mut bumped = rust_descriptor();
        bumped.grammar_revision = id("grammar.tree-sitter.rust.v2");
        bumped.extractor_revision = id("extractor.rust.v2");
        let changed = GenerationPlanner::new(
            project(),
            repository(),
            StaticLanguageRegistry::try_from_descriptors(vec![bumped]).unwrap(),
            id("chunker.v2"),
        );
        let declared = BTreeSet::from([
            RebuildTriggerV1::GrammarRevision(id("rust")),
            RebuildTriggerV1::ExtractorRevision(id("go")),
            RebuildTriggerV1::ChunkerRevision,
        ]);
        let plan = changed
            .plan_increment_with_invalidation(
                &parent,
                &current.snapshot,
                &current,
                &BTreeSet::new(),
                &declared,
            )
            .unwrap();
        assert_eq!(
            plan.rebuild_triggers,
            [
                RebuildTriggerV1::GrammarRevision(id("rust")),
                RebuildTriggerV1::ExtractorRevision(id("go")),
                RebuildTriggerV1::ExtractorRevision(id("rust")),
                RebuildTriggerV1::ChunkerRevision,
            ]
        );
        let (manifest, reuse) = changed
            .plan_build(
                &current,
                Some((&parent, &current.snapshot)),
                &declared,
                UtcMicros(4_000),
                &UninterruptibleCodeIndexControlV1,
            )
            .unwrap();
        assert!(!reuse);
        assert_eq!(manifest.invalidation_digest, plan.invalidation_digest);
        assert_eq!(manifest.grammar_revisions.len(), 1);
        assert_eq!(manifest.grammar_revisions[0].0, id("rust"));
    }

    #[test]
    fn interruption_during_revision_collection_refuses_the_build() {
        struct Cancel(AtomicUsize);
        impl CodeIndexExecutionControlV1 for Cancel {
            fn is_cancelled(&self) -> bool {
                self.0.fetch_add(1, AtomicOrdering::Relaxed) > 0
            }

            fn is_deadline_exceeded(&self) -> bool {
                false
            }
        }

        let result = planner().plan_build(
            &validated(two_file_snapshot()),
            None,
            &BTreeSet::new(),
            UtcMicros(3_000),
            &Cancel(AtomicUsize::new(0)),
        );
        assert!(matches!(
            result,
            Err(CodeIndexProductionErrorV1::Interrupted(
                CodeIndexInterruptionV1::Cancelled
            ))
        ));
    }

    #[test]
    fn file_plan_merges_present_paths_and_ignores_change_hints() {
        let planner = planner();
        let prior = snapshot(vec![
            present_file("old.a", "a.rs", 'a'),
            present_file("old.c", "c.rs", 'c'),
            present_file("old.d", "d.rs", 'd'),
        ]);
        let manifest = planner
            .plan_generation(&validated(prior.clone()), None, UtcMicros(3_000))
            .unwrap();
        let mut omitted = present_file("new.c", "c.rs", 'c');
        omitted.disposition = SnapshotFileDispositionV1::Ignored;
        let current = validated(snapshot(vec![
            present_file("new.d", "d.rs", 'e'),
            present_file("new.b", "b.rs", 'b'),
            omitted,
            present_file("new.a", "a.rs", 'a'),
        ]));
        let plan = planner
            .plan_increment(
                &manifest,
                &prior,
                &current,
                &BTreeSet::from(["a.rs".into()]),
            )
            .unwrap();
        assert_eq!(plan.capture_changed_files, ["a.rs"]);
        assert_eq!(
            (plan.carried_forward, plan.reextract, plan.deleted),
            (1, 2, 1)
        );
        assert_eq!(
            plan.files
                .iter()
                .map(|row| row.logical_path.as_str())
                .collect::<Vec<_>>(),
            ["a.rs", "b.rs", "c.rs", "d.rs"]
        );
        assert_eq!(
            plan.files[0].action,
            FileExtractionActionV1::CarryForward {
                file_occurrence_id: id("new.a"),
                prior_file_occurrence_id: id("old.a"),
                content_digest: digest('a'),
            }
        );
        assert_eq!(
            plan.files[2].action,
            FileExtractionActionV1::Deleted {
                prior_file_occurrence_id: id("old.c")
            }
        );
        assert_eq!(
            planner.plan_increment(&manifest, &current.snapshot, &current, &BTreeSet::new()),
            Err(GenerationPlanningErrorV1::PriorSnapshotMismatch)
        );
    }

    #[test]
    fn incompatible_inputs_force_a_declared_full_rebuild() {
        let planner = planner();
        let prior_snapshot = two_file_snapshot();
        let prior_validated = validated(prior_snapshot.clone());
        let prior_manifest = planner
            .plan_generation(&prior_validated, None, UtcMicros(3_000))
            .expect("prior generation");
        let current = validated(two_file_snapshot());

        // Chunker revision bump: a declared full rebuild, nothing carried.
        let rechunked =
            GenerationPlanner::new(project(), repository(), registry(), id("chunker.v2"));
        let plan = rechunked
            .plan_increment(&prior_manifest, &prior_snapshot, &current, &BTreeSet::new())
            .expect("rebuild plan");
        assert!(plan.is_full_rebuild());
        assert_eq!(
            plan.rebuild_triggers,
            vec![RebuildTriggerV1::ChunkerRevision]
        );
        assert_eq!(plan.carried_forward, 0);
        assert_eq!(plan.reextract, 2);

        // Grammar revision bump on a present language.
        let mut bumped = rust_descriptor();
        bumped.grammar_revision = id("grammar.tree-sitter.rust.v2");
        let regrammared = GenerationPlanner::new(
            project(),
            repository(),
            StaticLanguageRegistry::try_from_descriptors(vec![bumped])
                .expect("canonical fixture registry"),
            id("chunker.v1"),
        );
        let plan = regrammared
            .plan_increment(&prior_manifest, &prior_snapshot, &current, &BTreeSet::new())
            .expect("rebuild plan");
        assert_eq!(
            plan.rebuild_triggers,
            vec![RebuildTriggerV1::GrammarRevision(id("rust"))]
        );
    }
}
