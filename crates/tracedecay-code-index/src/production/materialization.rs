//! Typed providers for the Blood generation transaction.
//!
//! Blood plans extraction, owns the file table, accumulates the construction
//! charge and orders every step. These callbacks only extract sources, derive
//! domain records and reserve the bytes they are told to reserve.

use std::any::Any;
use std::collections::{BTreeMap, HashMap};
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::sync::{Arc, Mutex, OnceLock};
use std::{cmp, ptr, slice, vec};

use tracedecay_domain::{
    CodeGenerationManifestV1, CodeGenerationSourceCommitmentsV1, CodeIndexCapabilityManifestV1,
    CoverageSummaryV1, FileOccurrenceId, ManifestDigest, ProjectionKeyV1,
    ProviderEvaluationStateV1, SnapshotFileDispositionV1,
};
use tracedecay_process_resources::resident_memory::ResidentMemoryOperationV1;

use super::helpers::{
    CrossFileResolutionV1, RelationTables, coverage_summary, edge_evidence, projection_request,
    resolve_cross_file_references_charged,
};
use super::ignored_sources::{CodeIndexRepositoryParseIdentityV1, IgnoredSourceRosterV1};
use super::import_evidence::derive_import_evidence;
use super::records::{Records, destroy};
use super::resolution_outputs::unresolved_calls_for_edges_charged;
use super::{
    CodeIndexCapturedFileV1, CodeIndexExecutionControlV1, CodeIndexGenerationStatisticsV1,
    CodeIndexPresealWorkPhaseV1, CodeIndexPresealWorkV1, CodeIndexProductionErrorV1 as Error,
    CodeIndexProductionOwnerV1, CodeIndexPublishedGenerationV1, ConstructionMemoryV1,
    FileGenerationArtifactsV1, changed_set_hash_workspace, checkpoint,
    collect_source_files_bounded_ordered, emit_capability, extract_file, manifest_hash_workspace,
    missing_source_commitments, resident_bytes,
};
use crate::capabilities::expected_seal_digest;
use crate::chunks::{CodeIndexUnresolvedReferenceV1, DeterministicCodeChunker};
use crate::extract::TreeSitterExtractor;
use crate::incremental::{GenerationChunkManifestV1, plan_shared_increment};
use crate::intake::{AdmittedSnapshotV1, SnapshotCodeIntake};
use crate::languages::StaticLanguageRegistry;
use crate::lineage::{GenerationSymbolIndexV1, SymbolLineageCandidateV1, SymbolLineageResolver};
use crate::projection::{ProjectionPublicationHandoffV1, project_for_publication};

type FileHandle = Arc<FileGenerationArtifactsV1>;

// Blood stores and reorders the table as opaque machine words.
const _: () = assert!(size_of::<FileHandle>() == 8 && align_of::<FileHandle>() == 8);

#[repr(C)]
struct Source {
    parent: usize,
    present: bool,
    content: bool,
    occurrence: bool,
    language: bool,
}

#[repr(C)]
struct Row {
    source: usize,
    parent: usize,
}

#[repr(C)]
struct Limits {
    workers: usize,
    snapshot: usize,
    header: usize,
    incremental: bool,
}

#[repr(C)]
struct Ledger {
    files: usize,
    count: usize,
    retained: u64,
    shared: u64,
    chunks: usize,
    symbols: usize,
}

impl Ledger {
    fn files(&self) -> &[FileHandle] {
        if self.count == 0 {
            return &[];
        }
        // SAFETY: Blood lends a ledger only while its complete table is live.
        unsafe { slice::from_raw_parts(self.files as *const FileHandle, self.count) }
    }

    fn base(&self) -> usize {
        usize::try_from(self.retained).unwrap_or(usize::MAX)
    }
}

#[repr(C)]
#[derive(Default)]
struct Cost {
    retained: usize,
    temporary: usize,
    chunks: usize,
    symbols: usize,
}

impl Cost {
    fn table<T>(rows: &Vec<T>, heap: impl Fn(&T) -> usize) -> Self {
        Self {
            retained: resident_bytes::record_storage::<T>(rows.len())
                .saturating_add(resident_bytes::vec_bytes(rows, 0, heap)),
            temporary: rows.capacity().saturating_mul(size_of::<T>()),
            ..Self::default()
        }
    }
}

#[repr(C)]
struct Provider {
    context: usize,
    check: usize,
    charge: usize,
    extract: usize,
    measure: usize,
    commit: usize,
    compare: usize,
    destroy: usize,
    settle: usize,
    resolve: usize,
    relate: usize,
    derive_calls: usize,
    seal_calls: usize,
    index: usize,
    seal_manifest: usize,
    derive_lineage: usize,
    seal_lineage: usize,
    assemble: usize,
    weigh: usize,
    validate: usize,
    finish: usize,
}

unsafe extern "C" {
    fn td_build_generation(
        sources: *const Source,
        count: usize,
        limits: &Limits,
        provider: &Provider,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// One admitted build, before any of its files has been extracted.
pub(super) struct Materialization<'a> {
    pub(super) owner: &'a CodeIndexProductionOwnerV1,
    pub(super) intake: &'a SnapshotCodeIntake<StaticLanguageRegistry>,
    pub(super) capability: &'a AdmittedSnapshotV1,
    pub(super) manifest: CodeGenerationManifestV1,
    pub(super) repository_parse_identity: CodeIndexRepositoryParseIdentityV1,
    pub(super) ignored_source_roster: IgnoredSourceRosterV1,
    /// The generation whose unchanged files may be shared.
    pub(super) parent: Option<&'a CodeIndexPublishedGenerationV1>,
    /// The same parent when its projection can also be extended.
    pub(super) incremental: Option<&'a CodeIndexPublishedGenerationV1>,
    pub(super) captured_files: BTreeMap<FileOccurrenceId, CodeIndexCapturedFileV1>,
    pub(super) target_projection_key: ProjectionKeyV1,
    pub(super) control: &'a dyn CodeIndexExecutionControlV1,
}

enum Failure {
    Refused(Error),
    Panicked(Box<dyn Any + Send>),
}

/// Values a later step consumes. Fields drop in order, so the construction
/// charge covers every record until that record is gone.
struct Builder<'a> {
    generation: Option<CodeIndexPublishedGenerationV1>,
    keys: vec::IntoIter<Option<ManifestDigest>>,
    coverage: CoverageSummaryV1,
    resolved: Option<CrossFileResolutionV1>,
    relations: Option<RelationTables>,
    call_rows: Vec<CodeIndexUnresolvedReferenceV1>,
    calls: Option<Arc<Records<CodeIndexUnresolvedReferenceV1>>>,
    chunks: Option<GenerationChunkManifestV1>,
    symbols: Option<GenerationSymbolIndexV1>,
    sealed: Option<(
        CodeIndexCapabilityManifestV1,
        ProjectionPublicationHandoffV1,
    )>,
    lineage_rows: Vec<SymbolLineageCandidateV1>,
    lineage: Option<Arc<Records<SymbolLineageCandidateV1>>>,
    input: Materialization<'a>,
    extractor: TreeSitterExtractor,
    chunker: DeterministicCodeChunker,
    memory: ConstructionMemoryV1,
    failure: Option<Failure>,
}

fn staged<T>(value: Option<T>) -> Result<T, Error> {
    value.ok_or_else(|| Error::Contract("generation step ran before its input".to_owned()))
}

fn unplanned() -> Error {
    Error::Contract("extraction plan names an unknown file".to_owned())
}

impl Builder<'_> {
    /// Fill one window. Every row succeeds or no slot is written.
    fn extract(&mut self, rows: &[Row], slots: usize) -> Result<(), Error> {
        let Materialization {
            owner,
            intake,
            capability,
            manifest,
            repository_parse_identity,
            parent,
            incremental,
            captured_files,
            control,
            ..
        } = &self.input;
        let (extractor, chunker) = (&self.extractor, &self.chunker);
        let (retain_parse, control) = (incremental.is_some(), *control);
        let snapshot = &capability.snapshot().snapshot;
        let window = rows
            .iter()
            .map(|row| {
                let file = snapshot.files.get(row.source).ok_or_else(unplanned)?;
                let shared = match row.parent.checked_sub(1) {
                    Some(slot) => Some(
                        parent
                            .and_then(|parent| parent.files.get(slot))
                            .ok_or_else(unplanned)?,
                    ),
                    None => None,
                };
                Ok((file, shared))
            })
            .collect::<Result<Vec<_>, Error>>()?;
        let extracted = collect_source_files_bounded_ordered(
            &window,
            |(file, _)| (&file.logical_path, &file.content_digest),
            |(file, shared)| {
                // A shared file keeps its extraction provenance. Serving identity
                // belongs to the new aggregate, including its graph and lineage.
                if let Some(shared) = shared {
                    return Ok((None, Arc::clone(shared)));
                }
                let (key, artifact) = extract_file(
                    &owner.config,
                    &owner.physical_artifacts,
                    &owner.retained_parses,
                    retain_parse,
                    intake,
                    capability,
                    manifest,
                    extractor,
                    chunker,
                    repository_parse_identity,
                    file,
                    captured_files,
                    control,
                )?;
                Ok((Some(key), artifact))
            },
        )?;
        let (keys, artifacts): (Vec<_>, Vec<_>) = extracted.into_iter().unzip();
        self.keys = keys.into_iter();
        for (offset, artifact) in artifacts.into_iter().enumerate() {
            // SAFETY: Blood reserved one uninitialized slot for each window row.
            unsafe { (slots as *mut FileHandle).add(offset).write(artifact) };
        }
        Ok(())
    }

    /// Record an admitted file and release the source bytes it came from.
    fn commit(
        &mut self,
        file: &FileHandle,
        fresh: bool,
        completed: u64,
        total: u64,
    ) -> Result<(), Error> {
        let key = self.keys.next().flatten();
        if fresh != key.is_some() {
            return Err(unplanned());
        }
        if let Some(key) = key {
            self.input.owner.physical_artifacts.insert(key, file);
        }
        self.input
            .captured_files
            .remove(&file.extraction.file_occurrence_id);
        self.input
            .control
            .observed_preseal_work(CodeIndexPresealWorkV1 {
                phase: CodeIndexPresealWorkPhaseV1::ParseEvidence,
                completed_items: completed,
                total_items: Some(total),
            });
        Ok(())
    }

    fn settle(&mut self, _: &Ledger) -> Result<Cost, Error> {
        self.keys = Vec::new().into_iter();
        self.input.captured_files = BTreeMap::new();
        #[cfg(any(test, feature = "test-helpers"))]
        super::hold_after_cold_extraction_for_test(self.input.control)?;
        Ok(Cost::default())
    }

    fn resolve(&mut self, ledger: &Ledger) -> Result<Cost, Error> {
        let files = ledger.files();
        self.coverage = coverage_summary(&self.input.capability.snapshot().snapshot, files);
        let (memory, control) = (&mut self.memory, self.input.control);
        let mut completed = 0;
        self.resolved = Some(resolve_cross_file_references_charged(
            files,
            control,
            &mut |bytes| memory.resize(ledger.retained.saturating_add(bytes)),
            &mut || {
                checkpoint(control)?;
                completed += 1;
                control.observed_preseal_work(CodeIndexPresealWorkV1 {
                    phase: CodeIndexPresealWorkPhaseV1::Resolution,
                    completed_items: completed,
                    total_items: Some(ledger.count as u64),
                });
                Ok(())
            },
        )?);
        Ok(Cost::default())
    }

    fn relate(&mut self, ledger: &Ledger) -> Result<Cost, Error> {
        let resolved = staged(self.resolved.as_mut())?;
        let tables = edge_evidence(ledger.files(), std::mem::take(&mut resolved.edges))?;
        let retained = resident_bytes::record_bytes(&tables.edges, resident_bytes::edge_heap_bytes)
            .saturating_add(resident_bytes::record_bytes(
                &tables.abstentions,
                resident_bytes::abstention_heap_bytes,
            ));
        self.relations = Some(tables);
        Ok(Cost {
            retained,
            ..Cost::default()
        })
    }

    fn derive_calls(&mut self, ledger: &Ledger) -> Result<Cost, Error> {
        let edges = &staged(self.relations.as_ref())?.edges;
        let memory = &mut self.memory;
        let gaps = std::mem::take(&mut staged(self.resolved.as_mut())?.gaps);
        let rows = unresolved_calls_for_edges_charged(
            ledger.files(),
            edges,
            gaps,
            self.input.control,
            &mut |bytes| memory.resize(ledger.retained.saturating_add(bytes)),
        )?;
        let cost = Cost::table(&rows, resident_bytes::unresolved_heap_bytes);
        self.call_rows = rows;
        Ok(cost)
    }

    fn seal_calls(&mut self, _: &Ledger) -> Result<Cost, Error> {
        self.calls = Some(seal(std::mem::take(&mut self.call_rows))?);
        Ok(Cost::default())
    }

    fn index(&mut self, ledger: &Ledger) -> Result<Cost, Error> {
        let files = ledger.files();
        let generation_id = self.input.manifest.generation_id.clone();
        let refs_bytes = files
            .len()
            .checked_mul(std::mem::size_of::<&crate::chunks::CodeFileChunksV1>())
            .and_then(|bytes| u64::try_from(bytes).ok())
            .ok_or_else(|| Error::Contract("file reference scratch size overflowed".to_owned()))?;
        let base = ledger.retained;
        let refs_base = base.saturating_add(refs_bytes);
        self.memory.resize(refs_base)?;
        let file_refs = files
            .iter()
            .map(|file| &file.artifacts.chunks)
            .collect::<Vec<_>>();
        let memory = &mut self.memory;
        let chunks = GenerationChunkManifestV1::from_files_charged(
            generation_id.clone(),
            &file_refs,
            refs_base,
            self.input.control,
            |bytes| memory.resize(bytes),
        );
        drop(file_refs);
        let released = memory.resize(base);
        let chunks = match (chunks, released) {
            (Err(error), _) => return Err(error),
            (Ok(_), Err(error)) => return Err(error),
            (Ok(chunks), Ok(())) => chunks,
        };
        self.chunks = Some(chunks);
        let symbols_scratch = if ledger.symbols >= 2 {
            ledger
                .symbols
                .checked_mul(std::mem::size_of::<u64>())
                .and_then(|bytes| u64::try_from(bytes).ok())
                .ok_or_else(|| {
                    Error::Contract("symbol ordering scratch size overflowed".to_owned())
                })?
        } else {
            0
        };
        let symbols_base = base.saturating_add(symbols_scratch);
        self.memory.resize(symbols_base)?;
        let symbols = GenerationSymbolIndexV1::from_rows(
            generation_id,
            ledger.symbols,
            files
                .iter()
                .flat_map(|file| file.artifacts.symbols.iter().cloned()),
        )
        .map_err(Error::Lineage);
        let released = self.memory.resize(base);
        let symbols = match (symbols, released) {
            (Err(error), _) => return Err(error),
            (Ok(_), Err(error)) => return Err(error),
            (Ok(symbols), Ok(())) => symbols,
        };
        self.symbols = Some(symbols);
        Ok(Cost::default())
    }

    fn seal_manifest(&mut self, ledger: &Ledger) -> Result<Cost, Error> {
        let base = ledger.base();
        let incremental = self.input.incremental;
        let prior_digest = incremental
            .map(|prior| {
                prior
                    .manifest
                    .source_commitments
                    .as_ref()
                    .map(|commitments| &commitments.full_replay_digest)
                    .ok_or_else(missing_source_commitments)
            })
            .transpose()?;
        let changes = plan_shared_increment(
            incremental
                .zip(prior_digest)
                .map(|(prior, digest)| (&prior.chunks, digest)),
            ledger.shared,
            staged(self.chunks.as_ref())?,
        )
        .map_err(Error::Increment)?;
        let (memory, manifest) = (&mut self.memory, &mut self.input.manifest);
        manifest.source_commitments =
            Some(
                memory.canonical(base, changed_set_hash_workspace(&changes)?, || {
                    CodeGenerationSourceCommitmentsV1::from_changed_chunks(prior_digest, &changes)
                        .map_err(|error| Error::Contract(error.to_string()))
                })?,
            );
        manifest.seal.expected_digest =
            memory.canonical(base, manifest_hash_workspace(manifest)?, || {
                expected_seal_digest(manifest).map_err(|error| Error::Contract(error.to_string()))
            })?;
        let capability = emit_capability(memory, base, self.input.intake, manifest, self.coverage)?;
        let projection = project_for_publication(projection_request(
            incremental.map(|prior| prior.projection.request().target_projection_key.clone()),
            self.input.target_projection_key.clone(),
            changes,
        )?)
        .map_err(Error::Projection)?;
        self.sealed = Some((capability, projection));
        Ok(Cost::default())
    }

    fn derive_lineage(&mut self, _: &Ledger) -> Result<Cost, Error> {
        let prior = staged(self.input.incremental)?;
        self.lineage_rows = SymbolLineageResolver::new()
            .resolve(&prior.symbols, staged(self.symbols.as_ref())?)
            .map_err(Error::Lineage)?;
        Ok(Cost::table(
            &self.lineage_rows,
            resident_bytes::lineage_heap_bytes,
        ))
    }

    fn seal_lineage(&mut self, _: &Ledger) -> Result<Cost, Error> {
        self.lineage = Some(seal(std::mem::take(&mut self.lineage_rows))?);
        Ok(Cost::default())
    }

    /// Success transfers the file table. Every step that can fail or unwind
    /// comes before the adoption, so a refusal leaves the table with Blood.
    fn assemble(&mut self, ledger: &Ledger) -> Result<Cost, Error> {
        let RelationTables { edges, abstentions } = staged(self.relations.take())?;
        let symbols = staged(self.symbols.take())?;
        let statistics = CodeIndexGenerationStatisticsV1::from_generation_parts(
            ledger.files(),
            symbols.symbols.len(),
            edges.len(),
            staged(self.resolved.take())?.ambiguous_name_drops,
        )?;
        let imports = derive_import_evidence(ledger.files())?;
        let chunks = staged(self.chunks.take())?;
        let lineage = staged(self.lineage.take())?;
        let unresolved_calls = staged(self.calls.take())?;
        let (capability, projection) = staged(self.sealed.take())?;
        let manifest = self.input.manifest.clone();
        let snapshot = self.input.capability.snapshot().snapshot.clone();
        let repository_parse_identity = self.input.repository_parse_identity.clone();
        let ignored_source_roster = self.input.ignored_source_roster.clone();
        let attribution = Arc::new(OnceLock::new());
        let attribution_build = Arc::new(Mutex::new(ProviderEvaluationStateV1::Indexing));
        // SAFETY: Blood filled `count` handles and gives them up when this step
        // succeeds. Nothing after the adoption can fail.
        let files = unsafe { Records::adopt(ledger.files, ledger.count) };
        self.generation = Some(CodeIndexPublishedGenerationV1 {
            manifest,
            snapshot,
            repository_parse_identity,
            ignored_source_roster,
            files,
            chunks,
            symbols,
            lineage,
            imports,
            edges,
            unresolved_calls,
            edge_abstentions: abstentions,
            statistics,
            coverage: self.coverage,
            capability,
            projection,
            attribution,
            attribution_build,
            retained_bytes: OnceLock::new(),
        });
        Ok(Cost::default())
    }

    fn weigh(&mut self, _: &Ledger) -> Result<Cost, Error> {
        let bytes = staged(self.generation.as_ref())?.retained_bytes();
        Ok(Cost {
            retained: usize::try_from(bytes).unwrap_or(usize::MAX),
            ..Cost::default()
        })
    }

    fn validate(&mut self, _: &Ledger) -> Result<Cost, Error> {
        staged(self.generation.as_ref())?.validate()?;
        Ok(Cost::default())
    }

    fn finish(&mut self, _: &Ledger) -> Result<Cost, Error> {
        self.input.control.finish_preseal_observation();
        Ok(Cost::default())
    }
}

fn seal<T>(rows: Vec<T>) -> Result<Arc<Records<T>>, Error> {
    Records::seal(rows.len(), rows.into_iter(), |_| {})
}

/// Keep the first cause outside Blood, which only learns that a step refused.
/// A panic must not cross the C frames, so it resumes once cleanup is done.
fn guarded(context: usize, step: impl FnOnce(&mut Builder<'_>) -> Result<(), Error>) -> u32 {
    // SAFETY: Blood runs one synchronous callback at a time and the builder
    // outlives the transaction that carries its address.
    let builder = unsafe { &mut *(context as *mut Builder<'_>) };
    let failure = match catch_unwind(AssertUnwindSafe(|| step(&mut *builder))) {
        Ok(Ok(())) => return 1,
        Ok(Err(error)) => Failure::Refused(error),
        Err(payload) => Failure::Panicked(payload),
    };
    builder.failure = Some(failure);
    0
}

unsafe extern "C" fn check(context: usize) -> u32 {
    guarded(context, |builder| checkpoint(builder.input.control))
}

unsafe extern "C" fn charge(context: usize, bytes: u64) -> u32 {
    guarded(context, |builder| builder.memory.resize(bytes))
}

unsafe extern "C" fn extract(context: usize, rows: *const Row, len: usize, slots: usize) -> u32 {
    // SAFETY: Blood lends a nonempty window of its plan for this call.
    let rows = unsafe { slice::from_raw_parts(rows, len) };
    guarded(context, |builder| builder.extract(rows, slots))
}

unsafe extern "C" fn measure(context: usize, slot: usize, cost: *mut Cost, _: usize) -> u32 {
    // SAFETY: the slot was filled by `extract` and the cost row is exclusive.
    let (file, cost) = unsafe { (&*(slot as *const FileHandle), &mut *cost) };
    guarded(context, |_| {
        cost.retained = resident_bytes::artifact_bytes(file);
        cost.chunks = file.artifacts.chunks.chunks.len();
        cost.symbols = file.artifacts.symbols.len();
        Ok(())
    })
}

unsafe extern "C" fn commit(
    context: usize,
    slot: usize,
    fresh: bool,
    completed: u64,
    total: u64,
) -> u32 {
    // SAFETY: the slot was filled by `extract` and stays in place here.
    let file = unsafe { &*(slot as *const FileHandle) };
    guarded(context, |builder| {
        builder.commit(file, fresh, completed, total)
    })
}

unsafe extern "C" fn compare(left: usize, right: usize) -> u32 {
    // SAFETY: Blood compares filled slots and moves none until sorting ends.
    let (left, right) = unsafe {
        (
            &*(left as *const FileHandle),
            &*(right as *const FileHandle),
        )
    };
    match left
        .extraction
        .file_occurrence_id
        .cmp(&right.extraction.file_occurrence_id)
    {
        cmp::Ordering::Less => 1,
        cmp::Ordering::Equal => 2,
        cmp::Ordering::Greater => 3,
    }
}

macro_rules! stage {
    ($step:ident) => {{
        unsafe extern "C" fn enter(
            context: usize,
            ledger: *const Ledger,
            _: usize,
            cost: *mut Cost,
            _: usize,
        ) -> u32 {
            // SAFETY: Blood lends one ledger and one exclusive cost row.
            let (ledger, cost) = unsafe { (&*ledger, &mut *cost) };
            guarded(context, |builder| {
                *cost = builder.$step(ledger)?;
                Ok(())
            })
        }
        enter as *const () as usize
    }};
}

impl Materialization<'_> {
    /// Observe each snapshot file against the parent. Blood selects from these
    /// facts, so an unchanged path alone never implies reuse.
    fn sources(&self) -> Vec<Source> {
        let parents = self
            .parent
            .into_iter()
            .flat_map(|parent| parent.files.iter())
            .enumerate()
            .map(|(index, file)| (&file.authority.logical_path, (index + 1, file)))
            .collect::<HashMap<_, _>>();
        self.capability
            .snapshot()
            .snapshot
            .files
            .iter()
            .map(|file| {
                let prior = parents.get(&file.logical_path);
                Source {
                    parent: prior.map_or(0, |(slot, _)| *slot),
                    present: file.disposition == SnapshotFileDispositionV1::Present,
                    content: prior.is_some_and(|(_, prior)| {
                        prior.authority.content_digest == file.content_digest
                    }),
                    occurrence: prior.is_some_and(|(_, prior)| {
                        prior.extraction.file_occurrence_id == file.file_occurrence_id
                    }),
                    language: prior.is_some_and(|(_, prior)| {
                        Some(&prior.extraction.language) == file.language.as_ref()
                    }),
                }
            })
            .collect()
    }

    #[tracing::instrument(name = "code_index.build.materialize", level = "trace", skip_all)]
    pub(super) fn run(
        self,
        operation: ResidentMemoryOperationV1,
    ) -> Result<CodeIndexPublishedGenerationV1, Error> {
        let memory = ConstructionMemoryV1::new(operation)?;
        let sources = self.sources();
        let limits = Limits {
            workers: crate::parallelism::indexing_workers().max(1),
            snapshot: resident_bytes::snapshot_heap_bytes(&self.capability.snapshot().snapshot),
            header: resident_bytes::record_storage::<FileHandle>(0),
            incremental: self.incremental.is_some(),
        };
        let mut builder = Builder {
            generation: None,
            keys: Vec::new().into_iter(),
            coverage: CoverageSummaryV1::default(),
            resolved: None,
            relations: None,
            call_rows: Vec::new(),
            calls: None,
            chunks: None,
            symbols: None,
            sealed: None,
            lineage_rows: Vec::new(),
            lineage: None,
            extractor: TreeSitterExtractor::new(),
            chunker: DeterministicCodeChunker::new(
                self.manifest.generation_id.clone(),
                self.owner.config.repository.clone(),
                self.owner.config.chunker_revision.clone(),
            ),
            input: self,
            memory,
            failure: None,
        };
        let provider = Provider {
            context: ptr::from_mut(&mut builder) as usize,
            check: check as *const () as usize,
            charge: charge as *const () as usize,
            extract: extract as *const () as usize,
            measure: measure as *const () as usize,
            commit: commit as *const () as usize,
            compare: compare as *const () as usize,
            destroy: destroy::<FileHandle> as *const () as usize,
            settle: stage!(settle),
            resolve: stage!(resolve),
            relate: stage!(relate),
            derive_calls: stage!(derive_calls),
            seal_calls: stage!(seal_calls),
            index: stage!(index),
            seal_manifest: stage!(seal_manifest),
            derive_lineage: stage!(derive_lineage),
            seal_lineage: stage!(seal_lineage),
            assemble: stage!(assemble),
            weigh: stage!(weigh),
            validate: stage!(validate),
            finish: stage!(finish),
        };
        // SAFETY: the layouts match the Blood declarations, every callback is
        // synchronous, and the builder is not touched until the call returns.
        let (status, trap) = unsafe {
            let status = td_build_generation(sources.as_ptr(), sources.len(), &limits, &provider);
            (status, blood_last_trap_code())
        };
        match builder.failure.take() {
            Some(Failure::Refused(error)) => return Err(error),
            Some(Failure::Panicked(payload)) => {
                drop(builder);
                resume_unwind(payload)
            }
            None => {}
        }
        if trap != 0 {
            return Err(Error::Contract(format!(
                "Blood generation build trapped ({trap})"
            )));
        }
        match status {
            1 => staged(builder.generation.take()),
            2 => Err(Error::ResidentMemoryRefused(
                "cannot allocate sealed records".into(),
            )),
            3 => Err(Error::Contract("incomplete sealed records".into())),
            _ => Err(Error::Contract("invalid generation build".into())),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::super::worker_tests::{worker_config, worker_request_with_source};
    use super::super::{
        CodeIndexBuildRequestV1, CodeIndexInterruptionV1, SharedPhysicalCodeArtifactPoolV1,
        UninterruptibleCodeIndexControlV1,
    };
    use super::{
        CodeIndexExecutionControlV1, CodeIndexPresealWorkPhaseV1, CodeIndexPresealWorkV1,
        CodeIndexProductionOwnerV1, Error,
    };

    /// Paths and occurrences sort in opposite directions.
    fn two_files(sealed_at: i64) -> CodeIndexBuildRequestV1 {
        let mut request =
            worker_request_with_source("file.z", sealed_at, b"pub fn first() { second(); }\n");
        let mut other = worker_request_with_source("file.a", sealed_at, b"pub fn second() {}\n");
        other.snapshot.files[0].logical_path = "src/second.rs".to_owned();
        request.snapshot.files.append(&mut other.snapshot.files);
        request.captured_files.append(&mut other.captured_files);
        request
    }

    /// Cancel once the first file has been admitted into the table.
    struct CancelAfterFirstFile(AtomicBool);

    impl CodeIndexExecutionControlV1 for CancelAfterFirstFile {
        fn is_cancelled(&self) -> bool {
            self.0.load(Ordering::Relaxed)
        }

        fn is_deadline_exceeded(&self) -> bool {
            false
        }

        fn observed_preseal_work(&self, work: CodeIndexPresealWorkV1) {
            assert_eq!(work.phase, CodeIndexPresealWorkPhaseV1::ParseEvidence);
            assert_eq!((work.completed_items, work.total_items), (1, Some(2)));
            self.0.store(true, Ordering::Relaxed);
        }
    }

    #[test]
    fn cancelled_fill_drops_its_prefix_and_charge_and_can_retry() {
        let pool = SharedPhysicalCodeArtifactPoolV1::default();
        let owner = CodeIndexProductionOwnerV1::new(worker_config())
            .unwrap()
            .with_physical_artifact_pool(pool.clone());
        let request = two_files(1_100_000);
        let memory = request.resident_memory.clone();
        let error = owner
            .build(
                request.clone(),
                None,
                &CancelAfterFirstFile(AtomicBool::new(false)),
            )
            .expect_err("a cancelled fill cannot publish");
        assert!(matches!(
            error,
            Error::Interrupted(CodeIndexInterruptionV1::Cancelled)
        ));
        assert_eq!(pool.stats().inserted, 1);
        assert_eq!(pool.stats().resident, 0, "the filled prefix was destroyed");
        assert_eq!(memory.snapshot().used_bytes, 0);

        let generation = owner
            .build(request, None, &UninterruptibleCodeIndexControlV1)
            .unwrap();
        let occurrences = generation
            .files
            .iter()
            .map(|file| file.extraction.file_occurrence_id.as_str())
            .collect::<Vec<_>>();
        assert_eq!(occurrences, ["file.a", "file.z"]);
    }

    #[test]
    fn a_step_panic_reaches_the_caller_after_the_table_is_released() {
        struct PanicAfterFirstFile;
        impl CodeIndexExecutionControlV1 for PanicAfterFirstFile {
            fn is_cancelled(&self) -> bool {
                false
            }

            fn is_deadline_exceeded(&self) -> bool {
                false
            }

            fn observed_preseal_work(&self, _: CodeIndexPresealWorkV1) {
                panic!("observer stopped");
            }
        }
        let pool = SharedPhysicalCodeArtifactPoolV1::default();
        let owner = CodeIndexProductionOwnerV1::new(worker_config())
            .unwrap()
            .with_physical_artifact_pool(pool.clone());
        let request = two_files(1_100_000);
        let memory = request.resident_memory.clone();
        let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            owner.build(request, None, &PanicAfterFirstFile)
        }))
        .expect_err("the panic is not swallowed");
        assert_eq!(panic.downcast_ref::<&str>(), Some(&"observer stopped"));
        assert_eq!(pool.stats().resident, 0);
        assert_eq!(memory.snapshot().used_bytes, 0);
    }
}
