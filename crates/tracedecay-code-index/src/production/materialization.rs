//! Typed providers for the Blood generation transaction.
//!
//! Blood plans extraction, owns the file table, accumulates the construction
//! charge and orders every step. These callbacks only extract sources, derive
//! domain records and reserve the bytes they are told to reserve.

use std::any::Any;
use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::sync::{Arc, OnceLock};
use std::{ptr, slice};

use tracedecay_domain::{
    CodeGenerationId, CodeSnapshotV1, FileOccurrenceId, SnapshotFileDispositionV1,
};
use tracedecay_process_resources::resident_memory::ResidentMemoryOperationV1;

use super::helpers::{
    RelationTables, cross_edges, edge_evidence, resolve_cross_file_references_charged,
};
use super::records::{Records, destroy};
use super::{
    CodeIndexCapturedFileV1, CodeIndexExecutionControlV1, CodeIndexPresealWorkPhaseV1,
    CodeIndexPresealWorkV1, CodeIndexProductionConfigV1, CodeIndexProductionErrorV1 as Error,
    CodeIndexPublishedGenerationV1, ConstructionMemoryV1, checkpoint,
    collect_source_files_bounded_ordered, extract_file, resident_bytes,
};
use crate::blood::Text;
use crate::chunks::IndexedFileV1;
use crate::extract::TreeSitterExtractor;
use crate::languages::StaticLanguageRegistry;
use crate::lineage::{GenerationSymbolIndexV1, GenerationSymbolV1};
use crate::parallelism::CodeIndexParallelismErrorV1;
use crate::stored::{FileRow, StoredGeneration, order_symbols};

type FileHandle = Arc<IndexedFileV1>;

// Blood reorders the file table as opaque machine words and charges the symbol
// table by row.
const _: () = assert!(size_of::<FileHandle>() == 8 && align_of::<FileHandle>() == 8);
const _: () = assert!(size_of::<GenerationSymbolV1>() == 16);

#[repr(C)]
struct Source {
    path: Text,
    occurrence: Text,
    content: Text,
    language: Text,
    present: bool,
}

#[repr(C)]
struct Job {
    source: usize,
    offset: usize,
}

#[repr(C)]
struct Limits {
    workers: usize,
    snapshot: usize,
    header: usize,
}

#[repr(C)]
struct Ledger {
    files: usize,
    count: usize,
    retained: u64,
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
}

#[repr(C)]
#[derive(Default)]
struct Cost {
    retained: usize,
    symbols: usize,
}

#[repr(C)]
struct Provider {
    context: usize,
    check: usize,
    charge: usize,
    plan_charge: usize,
    identities: usize,
    extract: usize,
    share: usize,
    measure: usize,
    commit: usize,
    destroy: usize,
    settle: usize,
    index: usize,
    relate: usize,
    assemble: usize,
    weigh: usize,
    finish: usize,
}

unsafe extern "C" {
    fn td_build_generation(
        count: usize,
        parent_count: usize,
        limits: &Limits,
        provider: &Provider,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// One admitted build, before any of its files has been extracted.
pub(super) struct Materialization<'a> {
    pub(super) config: &'a CodeIndexProductionConfigV1,
    pub(super) registry: &'a StaticLanguageRegistry,
    pub(super) snapshot: CodeSnapshotV1,
    pub(super) generation_id: CodeGenerationId,
    /// The generation whose unchanged files are shared.
    pub(super) parent: Option<&'a CodeIndexPublishedGenerationV1>,
    pub(super) captured_files: BTreeMap<FileOccurrenceId, CodeIndexCapturedFileV1>,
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
    /// The sealed symbol order, until the relations are sealed too.
    order: Vec<FileRow>,
    stored: Option<StoredGeneration>,
    relations: Option<RelationTables>,
    symbols: Option<GenerationSymbolIndexV1>,
    input: Materialization<'a>,
    extractor: TreeSitterExtractor,
    memory: ConstructionMemoryV1,
    // The plan coexists with the generation's independently resized ledger.
    plan_memory: ConstructionMemoryV1,
    failure: Option<Failure>,
}

fn staged<T>(value: Option<T>) -> Result<T, Error> {
    value.ok_or_else(|| Error::Contract("generation step ran before its input".to_owned()))
}

fn unplanned() -> Error {
    Error::Contract("extraction plan names an unknown file".to_owned())
}

impl Builder<'_> {
    /// Collect the entire fresh batch before writing any of its slots.
    fn extract(&mut self, jobs: &[Job], slots: usize) -> Result<(), Error> {
        let Materialization {
            config,
            registry,
            snapshot,
            captured_files,
            control,
            ..
        } = &self.input;
        let extractor = &self.extractor;
        let files = jobs
            .iter()
            .map(|job| snapshot.files.get(job.source).ok_or_else(unplanned))
            .collect::<Result<Vec<_>, Error>>()?;
        let operation = &self.memory.operation;
        let extracted = collect_source_files_bounded_ordered(
            &files,
            |file| (&file.logical_path, &file.content_digest),
            |file| {
                extract_file(
                    config,
                    registry,
                    extractor,
                    file,
                    captured_files,
                    operation,
                    *control,
                )
            },
        )
        .map_err(|mut error| {
            // The worker index is local to the fresh batch. Preserve the
            // snapshot window ordinal.
            if let Error::SourceFilePanicked { source, .. } = &mut error
                && let Error::Parallelism(CodeIndexParallelismErrorV1::WorkerPanic {
                    index, ..
                }) = source.as_mut()
                && let Some(job) = jobs.get(*index)
            {
                *index = job.offset;
            }
            error
        })?;
        for (job, file) in jobs.iter().zip(extracted) {
            // SAFETY: every fresh job owns one distinct uninitialized slot.
            unsafe {
                (slots as *mut FileHandle)
                    .add(job.offset)
                    .write(Arc::new(file))
            };
        }
        Ok(())
    }

    /// Release the source bytes an admitted file came from.
    fn commit(&mut self, file: &FileHandle, completed: u64, total: u64) -> Result<(), Error> {
        self.input.captured_files.remove(&file.file_occurrence_id);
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
        self.input.captured_files = BTreeMap::new();
        Ok(Cost::default())
    }

    fn relate(&mut self, ledger: &Ledger) -> Result<Cost, Error> {
        let files = ledger.files();
        let held = resident_bytes::order_bytes(self.order.len());
        let held = ledger.retained.saturating_add(held as u64);
        let (memory, control) = (&mut self.memory, self.input.control);
        let mut completed = 0;
        let resolved = resolve_cross_file_references_charged(
            files,
            control,
            &mut |bytes| memory.resize(held.saturating_add(bytes)),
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
        )?;
        checkpoint(control)?;
        let sealing = resident_bytes::sealing_bytes(files, &resolved)?;
        self.memory.resize(held.saturating_add(sealing as u64))?;
        let cross = cross_edges(files, &resolved)?;
        drop(resolved);
        let order = std::mem::take(&mut self.order);
        let id = self.input.generation_id.as_str();
        let stored = StoredGeneration::seal(id, files, &order, &cross)?;
        drop(cross);
        let tables = stored.read(|sealed| edge_evidence(files, &order, sealed.edges))??;
        let retained = resident_bytes::record_bytes(&tables.edges, resident_bytes::edge_heap_bytes)
            .saturating_add(resident_bytes::record_bytes(
                &tables.abstentions,
                resident_bytes::abstention_heap_bytes,
            ))
            .saturating_add(stored.bytes());
        self.stored = Some(stored);
        self.relations = Some(tables);
        Ok(Cost {
            retained,
            ..Cost::default()
        })
    }

    fn index(&mut self, ledger: &Ledger) -> Result<Cost, Error> {
        let ordering = resident_bytes::ordering_bytes(ledger.symbols);
        self.memory
            .resize(ledger.retained.saturating_add(ordering as u64))?;
        self.order = order_symbols(ledger.files(), ledger.symbols)?;
        let symbols = GenerationSymbolIndexV1::sealed(ledger.files(), &self.order)?;
        self.symbols = Some(symbols);
        Ok(Cost::default())
    }

    /// Success transfers the file table. Every step that can fail or unwind
    /// comes before the adoption, so a refusal leaves the table with Blood.
    fn assemble(&mut self, ledger: &Ledger) -> Result<Cost, Error> {
        let RelationTables { edges, abstentions } = staged(self.relations.take())?;
        let symbols = staged(self.symbols.take())?;
        let stored = staged(self.stored.take())?;
        let imports = stored.read(|sealed| {
            let rows = sealed.imports.iter();
            let rows = rows.map(|at| ledger.files()[at.file()].imports[at.row()].clone());
            Records::seal(sealed.imports.len(), rows, |_| {})
        })??;
        let generation_id = self.input.generation_id.clone();
        let project_id = self.input.config.project_id.clone();
        let snapshot = self.input.snapshot.clone();
        // SAFETY: Blood filled `count` handles and gives them up when this step
        // succeeds. Nothing after the adoption can fail.
        let files = unsafe { Records::adopt(ledger.files, ledger.count) };
        self.generation = Some(CodeIndexPublishedGenerationV1 {
            generation_id,
            project_id,
            snapshot,
            files,
            symbols,
            imports,
            edges,
            edge_abstentions: abstentions,
            stored: Arc::new(stored),
            test_roots: OnceLock::new(),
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

    fn finish(&mut self, _: &Ledger) -> Result<Cost, Error> {
        self.input.control.finish_preseal_observation();
        Ok(Cost::default())
    }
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
    // Releasing scratch can itself fail after a provider refused.
    builder.failure.get_or_insert(failure);
    0
}

unsafe extern "C" fn check(context: usize) -> u32 {
    guarded(context, |builder| checkpoint(builder.input.control))
}

unsafe extern "C" fn charge(context: usize, bytes: u64) -> u32 {
    guarded(context, |builder| builder.memory.resize(bytes))
}

unsafe extern "C" fn plan_charge(context: usize, bytes: u64) -> u32 {
    guarded(context, |builder| builder.plan_memory.resize(bytes))
}

unsafe extern "C" fn identities(
    context: usize,
    parent: bool,
    first: usize,
    output: *mut Source,
    count: usize,
) -> u32 {
    guarded(context, |builder| {
        // SAFETY: Blood lends one exclusive, initialized batch. All text
        // borrows the immutable parent or snapshot until the build returns.
        let output = unsafe { slice::from_raw_parts_mut(output, count) };
        let end = first.checked_add(count).ok_or_else(unplanned)?;
        if parent {
            let files = builder
                .input
                .parent
                .and_then(|prior| prior.files.get(first..end))
                .ok_or_else(unplanned)?;
            for (slot, file) in output.iter_mut().zip(files) {
                *slot = Source {
                    path: file.logical_path.as_str().into(),
                    occurrence: file.file_occurrence_id.as_str().into(),
                    content: file.content_digest.as_str().into(),
                    language: file.language.as_str().into(),
                    present: true,
                };
            }
        } else {
            let snapshot = &builder.input.snapshot;
            let files = snapshot.files.get(first..end).ok_or_else(unplanned)?;
            for (slot, file) in output.iter_mut().zip(files) {
                *slot = Source {
                    path: file.logical_path.as_str().into(),
                    occurrence: file.file_occurrence_id.as_str().into(),
                    content: file.content_digest.as_str().into(),
                    language: file.language.as_ref().map_or("", |id| id.as_str()).into(),
                    present: file.disposition == SnapshotFileDispositionV1::Present,
                };
            }
        }
        Ok(())
    })
}

unsafe extern "C" fn extract(context: usize, jobs: *const Job, len: usize, slots: usize) -> u32 {
    // SAFETY: Blood lends a nonempty batch of fresh jobs for this call.
    let jobs = unsafe { slice::from_raw_parts(jobs, len) };
    guarded(context, |builder| builder.extract(jobs, slots))
}

unsafe extern "C" fn share(context: usize, parent: usize, slot: usize) -> u32 {
    guarded(context, |builder| {
        let file = builder
            .input
            .parent
            .and_then(|prior| prior.files.get(parent))
            .ok_or_else(unplanned)?;
        // SAFETY: Blood supplies one uninitialized slot outside the fresh batch.
        unsafe { (slot as *mut FileHandle).write(Arc::clone(file)) };
        Ok(())
    })
}

unsafe extern "C" fn measure(context: usize, slot: usize, cost: *mut Cost, _: usize) -> u32 {
    // SAFETY: the slot was filled by `extract` and the cost row is exclusive.
    let (file, cost) = unsafe { (&*(slot as *const FileHandle), &mut *cost) };
    guarded(context, |_| {
        cost.retained = resident_bytes::artifact_bytes(file);
        cost.symbols = file.symbols.len();
        Ok(())
    })
}

unsafe extern "C" fn commit(context: usize, slot: usize, completed: u64, total: u64) -> u32 {
    // SAFETY: the slot was filled by `extract` and stays in place here.
    let file = unsafe { &*(slot as *const FileHandle) };
    guarded(context, |builder| builder.commit(file, completed, total))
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
    pub(super) fn run(
        self,
        operation: ResidentMemoryOperationV1,
    ) -> Result<CodeIndexPublishedGenerationV1, Error> {
        let _span = tracedecay_domain::telemetry::span("code_index.build.materialize");
        let memory = ConstructionMemoryV1::new(operation.clone())?;
        let plan_memory = ConstructionMemoryV1::new(operation)?;
        let count = self.snapshot.files.len();
        let parent_count = self.parent.map_or(0, |parent| parent.files.len());
        let limits = Limits {
            workers: crate::parallelism::indexing_workers().max(1),
            snapshot: resident_bytes::snapshot_heap_bytes(&self.snapshot),
            header: resident_bytes::record_storage::<FileHandle>(0),
        };
        let mut builder = Builder {
            generation: None,
            order: Vec::new(),
            stored: None,
            relations: None,
            symbols: None,
            extractor: TreeSitterExtractor::new(),
            input: self,
            memory,
            plan_memory,
            failure: None,
        };
        let provider = Provider {
            context: ptr::from_mut(&mut builder) as usize,
            check: check as *const () as usize,
            charge: charge as *const () as usize,
            plan_charge: plan_charge as *const () as usize,
            identities: identities as *const () as usize,
            extract: extract as *const () as usize,
            share: share as *const () as usize,
            measure: measure as *const () as usize,
            commit: commit as *const () as usize,
            destroy: destroy::<FileHandle> as *const () as usize,
            settle: stage!(settle),
            index: stage!(index),
            relate: stage!(relate),
            assemble: stage!(assemble),
            weigh: stage!(weigh),
            finish: stage!(finish),
        };
        // SAFETY: the layouts match the Blood declarations, every callback is
        // synchronous, and the borrowed snapshot and parent text stays live
        // and immutable for the entire call.
        let (status, trap) = unsafe {
            let status = td_build_generation(count, parent_count, &limits, &provider);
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
mod tests;
