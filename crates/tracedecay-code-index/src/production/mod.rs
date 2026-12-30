//! Production composition for immutable code-index generation publication.

use std::collections::BTreeMap;
use std::num::NonZeroU64;
use std::sync::{Arc, OnceLock};

use thiserror::Error;
use tracedecay_code_extraction::incremental::ParseError;
use tracedecay_domain::{
    CanonicalRelationEdgeV1, ChunkerRevision, CodeGenerationId, CodeSnapshotFileV1, CodeSnapshotV1,
    ContentDigest, FileOccurrenceId, ProjectId, RelationEdgeKindV1, RepositoryId,
    SnapshotFileDispositionV1, SourceSpan, SymbolOccurrenceId,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, ProcessSharedMemoryReservationV1, ResidentMemoryAdmissionFailureV1,
    ResidentMemoryComponentIdV1, ResidentMemoryOperationV1,
};

use super::{
    chunks::{
        ChunkingFailureV1, CodeIndexEdgeAbstentionV1, CodeIndexImportEvidenceV1,
        CodeIndexUnresolvedReferenceV1, IndexedFileV1, index_file, is_typescript_family,
    },
    extract::{DeclarationNames, ExtractionFailureV1, ParseOutcomeV1, TreeSitterExtractor},
    generations::{GenerationPlanningErrorV1, plan_generation, registry_for_snapshot},
    intake::{AdmittedSnapshotV1, IntakeRejectionV1},
    languages::{LanguageRegistry, LanguageRegistryError, StaticLanguageRegistry},
    lineage::{GenerationSymbolIndexV1, LineageSymbolRecordV1, SymbolOrderErrorV1},
};

mod binding_facts;
mod cross_bindings;
mod go_satisfaction;
mod helpers;
mod materialization;
mod module_facts;
mod module_resolution;
mod parser_artifacts;
mod records;
pub(crate) mod resident_bytes;
mod resolution_view;
mod test_roots;

use cross_bindings::CrossBindings;
use helpers::captured_files;
use materialization::Materialization;
use module_resolution::{BindingIndex, Group};
pub(crate) use parser_artifacts::parse_for_indexing;
pub(crate) use records::Records;
pub use test_roots::PublishedTestRootsV1;

/// Immutable configuration retained by one production index owner.
#[derive(Clone, Debug)]
pub struct CodeIndexProductionConfigV1 {
    pub project_id: ProjectId,
    pub repository: RepositoryId,
    pub chunker_revision: ChunkerRevision,
}

impl CodeIndexProductionConfigV1 {
    fn validate(&self) -> Result<(), CodeIndexProductionOpenErrorV1> {
        if self.project_id.validate().is_err()
            || self.repository.validate().is_err()
            || self.chunker_revision.validate().is_err()
        {
            return Err(CodeIndexProductionOpenErrorV1::InvalidConfiguration);
        }
        Ok(())
    }
}

/// Inputs for one complete immutable code-index generation.
#[derive(Clone, Debug)]
pub struct CodeIndexBuildRequestV1 {
    /// The invoking process's memory ledger and pressure authority.
    pub resident_memory: Arc<ProcessResidentMemoryV1>,
    pub snapshot: CodeSnapshotV1,
    pub captured_files: Vec<CodeIndexCapturedFileV1>,
}

/// One captured byte payload paired with immutable snapshot metadata.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeIndexCapturedFileV1 {
    pub file_occurrence_id: FileOccurrenceId,
    /// Canonical source allocation retained by the snapshot while
    /// production reads it.
    pub source_bytes: Arc<[u8]>,
}

/// Successful pre-seal capture, parse, or resolution work before a generation seals.
/// These observations never represent durable text or native graph commits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeIndexPresealWorkPhaseV1 {
    Capture,
    ParseEvidence,
    Resolution,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CodeIndexPresealWorkV1 {
    pub phase: CodeIndexPresealWorkPhaseV1,
    pub completed_items: u64,
    /// None when a Git tree visitor has no authenticated source count yet.
    pub total_items: Option<u64>,
}

/// Synchronous checkpoints exposed by one request.
pub trait CodeIndexExecutionControlV1: Sync {
    fn is_cancelled(&self) -> bool;
    fn is_deadline_exceeded(&self) -> bool;

    /// The address of the job's control cell, for Blood code that checks it
    /// without asking this host. Zero is a caller whose work nothing stops.
    fn job(&self) -> usize {
        0
    }

    /// Reports progress to a caller that tracks it. The default ignores it.
    fn observed_preseal_work(&self, _work: CodeIndexPresealWorkV1) {}

    /// Construction has left capture, parsing and resolution for publication.
    /// This ends pre-seal activity without inventing a completed work unit.
    fn finish_preseal_observation(&self) {}
}

/// For synchronous callers without a cancellation source or deadline.
pub struct UninterruptibleCodeIndexControlV1;

impl CodeIndexExecutionControlV1 for UninterruptibleCodeIndexControlV1 {
    fn is_cancelled(&self) -> bool {
        false
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

/// The terminal reason an index run abstained before publication.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeIndexInterruptionV1 {
    Cancelled,
    DeadlineExceeded,
}

#[derive(Debug)]
pub(super) struct ConstructionMemoryV1 {
    operation: ResidentMemoryOperationV1,
    component: ResidentMemoryComponentIdV1,
    charge: Option<ProcessSharedMemoryReservationV1>,
    charged_bytes: u64,
}

impl ConstructionMemoryV1 {
    pub(super) fn new(
        operation: ResidentMemoryOperationV1,
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        let component = ResidentMemoryComponentIdV1::new("code_index.construction.v1")
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        Ok(Self {
            operation,
            component,
            charge: None,
            charged_bytes: 0,
        })
    }

    pub(super) fn resize(&mut self, bytes: u64) -> Result<(), CodeIndexProductionErrorV1> {
        if bytes > self.charged_bytes {
            let additional = NonZeroU64::new(bytes - self.charged_bytes).ok_or_else(|| {
                CodeIndexProductionErrorV1::Contract("construction charge overflowed".to_owned())
            })?;
            let retained_bytes = self.charged_bytes;
            let refused = |error: ResidentMemoryAdmissionFailureV1| {
                tracedecay_domain::telemetry::trace(
                    "code_index.construction_refused",
                    format_args!(
                        "prior_charged_bytes={retained_bytes} attempted_bytes={bytes} additional_bytes={} error={error}",
                        additional.get()
                    ),
                );
                CodeIndexProductionErrorV1::ResidentMemoryRefused(error.to_string())
            };
            match self.charge.as_mut() {
                Some(charge) => charge.try_grow(additional).map_err(refused)?,
                None => {
                    self.charge = Some(
                        self.operation
                            .reserve_process_shared(self.component, additional)
                            .map_err(refused)?,
                    )
                }
            }
        } else if bytes == 0 {
            drop(self.charge.take());
        } else if let Some(charge) = self.charge.as_mut() {
            charge
                .shrink_to(bytes)
                .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        } else {
            return Err(CodeIndexProductionErrorV1::Contract(
                "construction charge ownership is inconsistent".to_owned(),
            ));
        }
        self.charged_bytes = bytes;
        Ok(())
    }
}

/// Hashing a snapshot leaves scratch as large as its rows on this thread.
struct CanonicalScratch;

impl Drop for CanonicalScratch {
    fn drop(&mut self) {
        tracedecay_domain::research::release_thread_canonical_scratch();
    }
}

pub(super) fn checkpoint(
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), CodeIndexProductionErrorV1> {
    if control.is_cancelled() {
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::Cancelled,
        ))
    } else if control.is_deadline_exceeded() {
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::DeadlineExceeded,
        ))
    } else {
        Ok(())
    }
}

/// One file's declarations, from [`CodeIndexProductionOwnerV1::outline`].
#[derive(Clone, Debug)]
pub struct CodeIndexFileOutlineV1 {
    pub path: String,
    pub symbols: Vec<(Arc<LineageSymbolRecordV1>, SourceSpan)>,
    /// `(annotation, declaration)` pairs within the file.
    pub annotated: Vec<(SymbolOccurrenceId, SymbolOccurrenceId)>,
    pub parse_outcome: ParseOutcomeV1,
}

/// Return discovery hints in source order without resolving or publishing a graph.
pub fn discover_declarations(
    files: &[(&str, &str)],
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<Vec<Option<DeclarationNames>>, CodeIndexProductionErrorV1> {
    let extractor = TreeSitterExtractor::new();
    collect_bounded_ordered(files, |(path, source)| {
        checkpoint(control)?;
        Ok(extractor.declaration_names(path, source))
    })
}

/// Each file owns a CPU permit. Finish all claimed work, including files
/// after a contained parser panic, then report the first error in input order.
fn collect_bounded_ordered<T, R, E, F>(items: &[T], operation: F) -> Result<Vec<R>, E>
where
    T: Sync,
    R: Send,
    E: From<crate::parallelism::CodeIndexParallelismErrorV1> + Send,
    F: Fn(&T) -> Result<R, E> + Sync,
{
    crate::parallelism::map_ordered(items.len(), |index| {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| operation(&items[index])))
            .unwrap_or_else(|payload| {
                Err(E::from(
                    crate::parallelism::CodeIndexParallelismErrorV1::from_panic_payload(
                        index, &*payload,
                    ),
                ))
            })
    })?
    .into_iter()
    .collect()
}

/// Attach the captured source identity to a contained per-file panic. The
/// parallel collector's index is local to its current window, so it cannot
/// identify the failing input once that window has been dropped.
fn collect_source_files_bounded_ordered<T, R, F>(
    items: &[T],
    source: impl Fn(&T) -> (&str, &ContentDigest) + Sync,
    operation: F,
) -> Result<Vec<R>, CodeIndexProductionErrorV1>
where
    T: Sync,
    R: Send,
    F: Fn(&T) -> Result<R, CodeIndexProductionErrorV1> + Sync,
{
    let identify = |item: &T, error: CodeIndexProductionErrorV1| match error {
        error @ CodeIndexProductionErrorV1::Parallelism(
            crate::parallelism::CodeIndexParallelismErrorV1::WorkerPanic { .. },
        ) => {
            let (logical_path, content_digest) = source(item);
            CodeIndexProductionErrorV1::SourceFilePanicked {
                logical_path: logical_path.to_owned(),
                content_digest: content_digest.clone(),
                source: Box::new(error),
            }
        }
        error => error,
    };
    collect_bounded_ordered(items, operation).map_err(|error| match &error {
        CodeIndexProductionErrorV1::Parallelism(
            crate::parallelism::CodeIndexParallelismErrorV1::WorkerPanic { index, .. },
        ) => match items.get(*index) {
            Some(item) => identify(item, error),
            None => CodeIndexProductionErrorV1::Contract(format!(
                "panicking source worker index {index} is outside its input window"
            )),
        },
        _ => error,
    })
}

/// The complete, immutable output of one production index generation.
///
/// All fields are private so callers can inspect evidence but cannot assemble
/// a generation that bypasses intake or parsing.
#[derive(Clone, Debug)]
pub struct CodeIndexPublishedGenerationV1 {
    generation_id: CodeGenerationId,
    project_id: ProjectId,
    snapshot: CodeSnapshotV1,
    /// Ordered by file occurrence.
    files: Arc<Records<Arc<IndexedFileV1>>>,
    symbols: GenerationSymbolIndexV1,
    imports: Arc<Records<CodeIndexImportEvidenceV1>>,
    edges: Arc<Records<CanonicalRelationEdgeV1>>,
    edge_abstentions: Arc<Records<CodeIndexEdgeAbstentionV1>>,
    /// Selected on first use. Only success is kept.
    test_roots: OnceLock<PublishedTestRootsV1>,
    retained_bytes: OnceLock<u64>,
}

pub struct ResolvedImport<'a> {
    pub path: Option<&'a str>,
    pub symbol: Option<SymbolOccurrenceId>,
}

/// The import rows of every file in path order, with each row's file and the
/// row's ordinal in it.
fn ordered_imports(
    files: &[Arc<IndexedFileV1>],
) -> impl Iterator<Item = (usize, usize, &CodeIndexImportEvidenceV1)> {
    let mut files = files.iter().enumerate().collect::<Vec<_>>();
    files.sort_by_key(|(_, file)| &file.logical_path);
    files.into_iter().flat_map(|(index, file)| {
        let rows = file.imports.iter().enumerate();
        rows.map(move |(ordinal, row)| (index, ordinal, row))
    })
}

impl CodeIndexPublishedGenerationV1 {
    pub fn generation_id(&self) -> &CodeGenerationId {
        &self.generation_id
    }

    pub fn snapshot(&self) -> &CodeSnapshotV1 {
        &self.snapshot
    }

    pub fn symbols(&self) -> &GenerationSymbolIndexV1 {
        &self.symbols
    }

    /// The file occurrence and source span of every symbol, in symbol order.
    pub fn symbol_spans(&self) -> impl Iterator<Item = (&FileOccurrenceId, SourceSpan)> {
        self.symbols
            .symbols
            .iter()
            .map(|row| (&self.files[row.file].file_occurrence_id, row.span))
    }

    pub fn imports(&self) -> &[CodeIndexImportEvidenceV1] {
        &self.imports
    }

    /// Resolve TypeScript-family, Rust and Python imports using the same module authority
    /// as call resolution. Match order is the order of the sealed import rows.
    pub fn import_targets<'a>(
        &'a self,
        control: &'a dyn CodeIndexExecutionControlV1,
    ) -> Result<
        impl Iterator<Item = Result<Option<ResolvedImport<'a>>, CodeIndexProductionErrorV1>>,
        CodeIndexProductionErrorV1,
    > {
        checkpoint(control)?;
        let typescript = BindingIndex::imports(&self.files, Group::TypeScript, control)?;
        let rust = CrossBindings::resolve(&self.files, true, &mut |_| Ok(()), control)?;
        let python = BindingIndex::imports(&self.files, Group::Modules, control)?;
        Ok(
            ordered_imports(&self.files).map(move |(index, ordinal, _)| {
                checkpoint(control)?;
                let language = self.files[index].language.as_str();
                if language == "rust" {
                    let Some((target, symbol)) = rust.targets(index, ordinal).next().flatten()
                    else {
                        return Ok(None);
                    };
                    let file = &self.files[target];
                    return Ok(Some(ResolvedImport {
                        path: Some(&file.logical_path),
                        symbol: Some(file.symbols[symbol].occurrence.clone()),
                    }));
                }
                let answer = match language {
                    "python" => python.import(index, ordinal)?,
                    language if is_typescript_family(language) => {
                        typescript.import(index, ordinal)?
                    }
                    _ => return Ok(None),
                };
                let path = self
                    .files
                    .get(answer.target as usize)
                    .map(|file| file.logical_path.as_str());
                let symbol = answer.occurrence(&self.files)?;
                Ok(Some(ResolvedImport { path, symbol }))
            }),
        )
    }

    pub fn unresolved_references(
        &self,
    ) -> impl Iterator<Item = (&str, &CodeIndexUnresolvedReferenceV1)> {
        self.files.iter().flat_map(|file| {
            let rows = file.unresolved_references.iter();
            rows.map(|reference| (file.logical_path.as_str(), reference))
        })
    }

    pub fn analysis_coverage(&self) -> impl Iterator<Item = (&str, &IndexedFileV1)> {
        self.files
            .iter()
            .map(|file| (file.logical_path.as_str(), file.as_ref()))
    }

    pub fn edges(&self) -> &[CanonicalRelationEdgeV1] {
        &self.edges
    }

    pub fn edge_abstentions(&self) -> &[CodeIndexEdgeAbstentionV1] {
        &self.edge_abstentions
    }

    /// Bytes held by this generation, including its test roots once selected.
    /// Measured from the lengths of its own allocations, without allocator
    /// headers and spare capacity, so it is a lower bound on resident memory.
    #[must_use]
    pub fn retained_bytes(&self) -> u64 {
        let retained = *self
            .retained_bytes
            .get_or_init(|| u64::try_from(self.measure_resident_bytes()).unwrap_or(u64::MAX));
        let roots = self
            .test_roots
            .get()
            .map_or(0, |roots| size_of_val(roots.root_words().as_ref()));
        retained.saturating_add(roots as u64)
    }
}

/// Construction failure for a production owner.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum CodeIndexProductionOpenErrorV1 {
    #[error("code-index production configuration is invalid")]
    InvalidConfiguration,
}

/// Input evidence that cannot be associated with exactly one
/// present snapshot file.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum CodeIndexInputErrorV1 {
    #[error("the snapshot has no present source files with a supported language")]
    NoExtractableFiles,
    #[error("captured source repeats a file occurrence")]
    DuplicateCapturedFile,
    #[error("a present snapshot file has no captured bytes")]
    MissingCapturedFile,
    #[error("captured source is absent from the present snapshot files")]
    UnexpectedCapturedFile,
    #[error("captured source does not match its declared content digest")]
    ContentDigestMismatch,
}

/// A typed failure that leaves the previously active generation untouched.
#[derive(Debug, Error)]
pub enum CodeIndexProductionErrorV1 {
    #[error("code indexing was interrupted: {0:?}")]
    Interrupted(CodeIndexInterruptionV1),
    #[error("captured source input is invalid: {0}")]
    Input(#[from] CodeIndexInputErrorV1),
    #[error("intake rejected the snapshot: {0:?}")]
    Intake(IntakeRejectionV1),
    #[error("generation planning failed: {0}")]
    Generation(#[from] GenerationPlanningErrorV1),
    #[error("language registry construction failed: {0}")]
    LanguageRegistry(#[from] LanguageRegistryError),
    #[error("language extraction failed: {0:?}")]
    Extraction(ExtractionFailureV1),
    #[error("Tree-sitter parsing failed: {0}")]
    Parse(#[from] ParseError),
    #[error("file indexing failed: {0}")]
    Chunk(#[from] ChunkingFailureV1),
    #[error("symbol ordering failed: {0}")]
    Symbols(#[from] SymbolOrderErrorV1),
    #[error("building the generation exceeds the resident-memory budget: {0}")]
    ResidentMemoryRefused(String),
    /// The tests of this generation reach too much in total to retain. The
    /// caller must report reachability as unknown, never as empty.
    #[error("test attribution exceeds its retained occurrence limit")]
    TestAttributionLimit,
    #[error("code-index contract failed: {0}")]
    Contract(String),
    #[error("code-index parallel worker runtime failed: {0}")]
    Parallelism(#[from] crate::parallelism::CodeIndexParallelismErrorV1),
    #[error("code-index source file {logical_path:?} ({content_digest}) panicked: {source}")]
    SourceFilePanicked {
        logical_path: String,
        content_digest: ContentDigest,
        source: Box<CodeIndexProductionErrorV1>,
    },
}

pub struct CodeIndexProductionOwnerV1 {
    config: CodeIndexProductionConfigV1,
}

/// A single-use plan bound to the parent, admitted snapshot and operation.
/// Source capture may omit unchanged files only when this plan permits it.
pub struct CodeIndexBuildPlanV1<'a> {
    _span: Option<tracedecay_domain::telemetry::Span>,
    config: &'a CodeIndexProductionConfigV1,
    control: &'a dyn CodeIndexExecutionControlV1,
    operation: ResidentMemoryOperationV1,
    registry: StaticLanguageRegistry,
    snapshot: CodeSnapshotV1,
    generation_id: CodeGenerationId,
    parent: Option<&'a CodeIndexPublishedGenerationV1>,
    pub captured_files: Vec<CodeIndexCapturedFileV1>,
}

impl CodeIndexBuildPlanV1<'_> {
    pub fn reuses_files(&self) -> bool {
        self.parent.is_some()
    }

    pub fn materialize(self) -> Result<CodeIndexPublishedGenerationV1, CodeIndexProductionErrorV1> {
        let captured_files = captured_files(&self.snapshot, self.captured_files, self.control)?;
        checkpoint(self.control)?;
        Materialization {
            config: self.config,
            registry: &self.registry,
            snapshot: self.snapshot,
            generation_id: self.generation_id,
            parent: self.parent,
            captured_files,
            control: self.control,
        }
        .run(self.operation)
    }
}

impl CodeIndexProductionOwnerV1 {
    pub fn new(
        config: CodeIndexProductionConfigV1,
    ) -> Result<Self, CodeIndexProductionOpenErrorV1> {
        config.validate()?;
        Ok(Self { config })
    }

    /// Build an isolated candidate. The engine publishes it only after selector
    /// construction, memory admission and the final cancellation check succeed.
    pub fn build(
        &self,
        request: CodeIndexBuildRequestV1,
        previous: Option<&CodeIndexPublishedGenerationV1>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<CodeIndexPublishedGenerationV1, CodeIndexProductionErrorV1> {
        self.prepare_build(request, previous, control)?
            .materialize()
    }

    /// Admit the snapshot and plan its generation. `previous` becomes the
    /// parent, whose unchanged files are shared, only within the same project
    /// and checkout.
    pub fn prepare_build<'a>(
        &'a self,
        request: CodeIndexBuildRequestV1,
        previous: Option<&'a CodeIndexPublishedGenerationV1>,
        control: &'a dyn CodeIndexExecutionControlV1,
    ) -> Result<CodeIndexBuildPlanV1<'a>, CodeIndexProductionErrorV1> {
        let _span = tracedecay_domain::telemetry::span("code_index.build");
        let _scratch = CanonicalScratch;
        let operation = request.resident_memory.begin_operation();
        checkpoint(control)?;
        let parent = previous.filter(|prior| {
            let (old, new) = (&prior.snapshot, &request.snapshot);
            prior.project_id == self.config.project_id
                && old.repository == new.repository
                && old.reference == new.reference
                && old.worktree == new.worktree
        });
        let state = if parent.is_some() {
            "resume"
        } else {
            "initial"
        };
        crate::observe::record_generation_state(state);
        let (registry, snapshot) = admit(request.snapshot, control)?;
        let generation_id = plan_generation(
            &self.config,
            &registry,
            &snapshot,
            parent.map(CodeIndexPublishedGenerationV1::generation_id),
            control,
        )?;
        checkpoint(control)?;
        Ok(CodeIndexBuildPlanV1 {
            _span,
            config: &self.config,
            control,
            operation,
            registry,
            snapshot: snapshot.into_snapshot(),
            generation_id,
            parent,
            captured_files: request.captured_files,
        })
    }

    /// The declarations of every file in the request, with the identities a
    /// sealed generation gives them. No file is resolved against another and
    /// nothing is published, which takes most of the time of a build.
    pub fn outline(
        &self,
        request: CodeIndexBuildRequestV1,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Vec<CodeIndexFileOutlineV1>, CodeIndexProductionErrorV1> {
        let _scratch = CanonicalScratch;
        checkpoint(control)?;
        let (registry, snapshot) = admit(request.snapshot, control)?;
        let snapshot = snapshot.snapshot();
        let captured_files = captured_files(snapshot, request.captured_files, control)?;
        let extractor = TreeSitterExtractor::new();
        let present = snapshot
            .files
            .iter()
            .filter(|file| file.disposition == SnapshotFileDispositionV1::Present)
            .collect::<Vec<_>>();
        let operation = request.resident_memory.begin_operation();
        collect_source_files_bounded_ordered(
            &present,
            |file| (&file.logical_path, &file.content_digest),
            |file| {
                let file = extract_file(
                    &self.config,
                    &registry,
                    &extractor,
                    file,
                    &captured_files,
                    &operation,
                    control,
                )?;
                let annotates =
                    |edge: &&CanonicalRelationEdgeV1| edge.kind == RelationEdgeKindV1::Annotates;
                Ok(CodeIndexFileOutlineV1 {
                    symbols: file
                        .symbols
                        .iter()
                        .map(|symbol| (Arc::clone(symbol), symbol.span))
                        .collect(),
                    annotated: file
                        .edges
                        .iter()
                        .filter(annotates)
                        .map(|edge| (edge.from_occurrence.clone(), edge.to_occurrence.clone()))
                        .collect(),
                    path: file.logical_path,
                    parse_outcome: file.parse_outcome,
                })
            },
        )
    }
}

fn admit(
    snapshot: CodeSnapshotV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(StaticLanguageRegistry, AdmittedSnapshotV1), CodeIndexProductionErrorV1> {
    let registry = registry_for_snapshot(&StaticLanguageRegistry::try_new()?, &snapshot, control)?;
    let snapshot = AdmittedSnapshotV1::admit(snapshot, &registry)
        .map_err(CodeIndexProductionErrorV1::Intake)?;
    checkpoint(control)?;
    Ok((registry, snapshot))
}

fn extract_file(
    config: &CodeIndexProductionConfigV1,
    registry: &StaticLanguageRegistry,
    extractor: &TreeSitterExtractor,
    file: &CodeSnapshotFileV1,
    captured_files: &BTreeMap<FileOccurrenceId, CodeIndexCapturedFileV1>,
    operation: &ResidentMemoryOperationV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<IndexedFileV1, CodeIndexProductionErrorV1> {
    crate::observe::measure_hot_loop!("code_index.materialize.file", {
        checkpoint(control)?;
        let captured = captured_files
            .get(&file.file_occurrence_id)
            .ok_or(CodeIndexInputErrorV1::MissingCapturedFile)?;
        let source = std::str::from_utf8(&captured.source_bytes)
            .map_err(|_| CodeIndexProductionErrorV1::Intake(IntakeRejectionV1::InvalidSnapshot))?;
        let descriptor = file
            .language
            .as_ref()
            .and_then(|language| registry.descriptor(language))
            .ok_or_else(|| {
                CodeIndexProductionErrorV1::Contract(
                    "admitted snapshot language has no descriptor".to_owned(),
                )
            })?;
        let extraction =
            parse_for_indexing(extractor, file, source, descriptor, operation, control)?;
        index_file(
            &config.repository,
            file,
            source,
            extraction,
            descriptor,
            control,
        )
    })
}

#[cfg(test)]
mod differential_tests;
#[cfg(test)]
mod increment_tests;
#[cfg(test)]
mod worker_tests;
