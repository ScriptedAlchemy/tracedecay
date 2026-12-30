//! Count file allocations and their shared symbol records once per
//! generation. Both generations are charged during replacement, even where
//! they share records, so dropping either one leaves the other fully covered.
//!
//! Rust reads lengths, capacities and type layouts from its typed records.
//! Blood totals them in batches and owns the hash table and tree policies.

use std::sync::Arc;

use tracedecay_code_extraction::{
    GoMethodSetRowV1, GoMethodSignatureV1, GoTypeTokenV1, GoTypeV1, ImportReexportScopeV1,
    TypeScriptReceiverV1, TypeScriptTypeRowV1,
};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, CodeSnapshotFileV1, CodeSnapshotV1, SymbolOccurrenceId, telemetry,
};

use super::{CodeIndexProductionErrorV1, CodeIndexPublishedGenerationV1, Records};
use crate::chunks::{
    CodeIndexEdgeAbstentionV1, CodeIndexGoMethodSetRowV1, CodeIndexImportEvidenceV1,
    CodeIndexTypeScriptTypeRowV1, CodeIndexUnresolvedReferenceV1, IndexedFileV1,
};
use crate::extract::ParseOutcomeV1;
use crate::lineage::{GenerationSymbolV1, LineageSymbolRecordV1};
use crate::stored::{CrossEdge, FileRow, StoredEdge, StoredFile, StoredGeneration};

/// An `Arc` allocation: two reference counts before the value.
const ARC_HEADER_BYTES: usize = 2 * size_of::<usize>();

/// Control bytes a SwissTable probes per group: SSE2 groups on x86, NEON
/// groups on aarch64, one machine word otherwise.
const SWISS_GROUP_WIDTH: usize = if cfg!(all(
    any(target_arch = "x86", target_arch = "x86_64"),
    target_feature = "sse2"
)) {
    16
} else if cfg!(all(target_arch = "aarch64", target_feature = "neon")) {
    8
} else {
    size_of::<usize>()
};

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct OwnedBlock {
    count: usize,
    stride: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct TableEntry {
    size: usize,
    align: usize,
    group: usize,
}

impl TableEntry {
    const fn of<T>() -> Self {
        Self {
            size: size_of::<T>(),
            align: align_of::<T>(),
            group: SWISS_GROUP_WIDTH,
        }
    }
}

// Blood targets 64-bit hosts and borrows struct parameters through pointers.
unsafe extern "C" {
    fn td_hash_table_bytes(capacity: usize, entry: &TableEntry) -> usize;
    fn td_hash_table_capacity(requested: usize, entry: &TableEntry) -> usize;
    fn td_owned_bytes(total: usize, blocks: *const OwnedBlock, blocks_len: usize) -> usize;
    fn blood_last_trap_code() -> i32;
}

/// A trapped export returns zero, which would admit the work it failed to
/// measure. Charge the maximum instead, which no reservation admits.
fn charged(operation: &'static str, query: impl FnOnce() -> usize) -> usize {
    let bytes = query();
    // SAFETY: reads the trap status for the export that just returned.
    let trap = unsafe { blood_last_trap_code() };
    if trap == 0 {
        return bytes;
    }
    telemetry::error(
        "code_index.footprint",
        format_args!("{operation} trapped, so its charge is saturated (trap {trap})"),
    );
    usize::MAX
}

/// Allocations read from typed records, totaled by Blood a batch at a time.
struct Footprint {
    total: usize,
    used: usize,
    blocks: [OwnedBlock; 64],
}

fn measure(read: impl FnOnce(&mut Footprint)) -> usize {
    let mut footprint = Footprint {
        total: 0,
        used: 0,
        blocks: [OwnedBlock::default(); 64],
    };
    read(&mut footprint);
    footprint.settle();
    footprint.total
}

impl Footprint {
    fn settle(&mut self) {
        self.total = charged("record footprint", || {
            // SAFETY: Blood borrows the initialized prefix for this call only.
            unsafe { td_owned_bytes(self.total, self.blocks.as_ptr(), self.used) }
        });
        self.used = 0;
    }

    fn block(&mut self, count: usize, stride: usize) {
        if self.used == self.blocks.len() {
            self.settle();
        }
        self.blocks[self.used] = OwnedBlock { count, stride };
        self.used += 1;
    }

    fn bytes<const N: usize>(&mut self, lengths: [usize; N]) {
        for length in lengths {
            self.block(length, 1);
        }
    }

    /// An `Arc` allocation with its inline value.
    fn shared<T>(&mut self) {
        self.bytes([ARC_HEADER_BYTES, size_of::<T>()]);
    }

    fn slots<T>(&mut self, values: &Vec<T>) {
        self.block(values.capacity(), size_of::<T>());
    }

    fn list<T>(&mut self, values: &Vec<T>, heap: impl Fn(&mut Self, &T)) {
        self.slots(values);
        for value in values {
            heap(self, value);
        }
    }

    fn table<T>(&mut self, count: usize) {
        self.shared::<Records<T>>();
        self.block(count, size_of::<T>());
    }

    fn records<T>(&mut self, rows: &Records<T>, heap: impl Fn(&mut Self, &T)) {
        self.table::<T>(rows.len());
        for row in rows.iter() {
            heap(self, row);
        }
    }
}

pub(crate) fn vec_bytes<T>(values: &[T], capacity: usize, heap: impl Fn(&T) -> usize) -> usize {
    measure(|footprint| {
        footprint.block(capacity, size_of::<T>());
        for value in values {
            footprint.bytes([heap(value)]);
        }
    })
}

pub(super) fn record_bytes<T>(rows: &Records<T>, heap: impl Fn(&T) -> usize) -> usize {
    measure(|footprint| footprint.records(rows, |footprint, row| footprint.bytes([heap(row)])))
}

pub(super) fn record_storage<T>(count: usize) -> usize {
    measure(|footprint| footprint.table::<T>(count))
}

fn opt(value: Option<&str>) -> usize {
    value.map_or(0, str::len)
}

/// The pinned SwissTable capacity class, including its entry-size-dependent
/// minimum allocation. Callers reserve this class before asking std to grow.
pub(crate) fn hash_table_capacity<T>(
    requested: usize,
) -> Result<usize, CodeIndexProductionErrorV1> {
    if requested == 0 {
        return Ok(0);
    }
    // SAFETY: Blood borrows the entry layout for this call only. The trap
    // status is read for the export that just returned.
    let (capacity, trap) = unsafe {
        let capacity = td_hash_table_capacity(requested, &TableEntry::of::<T>());
        (capacity, blood_last_trap_code())
    };
    match (capacity, trap) {
        (0, 0) => Err(CodeIndexProductionErrorV1::Contract(
            "resolution hash table exceeds the address space".to_owned(),
        )),
        (capacity, 0) => Ok(capacity),
        (_, trap) => Err(CodeIndexProductionErrorV1::Contract(format!(
            "resolution hash capacity failed (trap {trap})"
        ))),
    }
}

/// The table a std `HashMap<K, V>` or `HashSet<T>` (with `T = (K, V)` or the
/// element) of the given `capacity()` allocates.
pub(crate) fn hash_table_bytes<T>(capacity: usize) -> usize {
    charged("hash table footprint", || {
        // SAFETY: Blood borrows the entry layout for this call only.
        unsafe { td_hash_table_bytes(capacity, &TableEntry::of::<T>()) }
    })
}

fn symbol(footprint: &mut Footprint, symbol: &LineageSymbolRecordV1) {
    footprint.shared::<LineageSymbolRecordV1>();
    footprint.bytes([
        symbol.occurrence.as_str().len(),
        symbol.identity.as_str().len(),
        symbol.qualified_name.capacity(),
        symbol.simple_name.capacity(),
        symbol.kind.capacity(),
        symbol.visibility.capacity(),
        opt(symbol.signature.as_deref()),
    ]);
}

// Resolution charges these records one at a time. Two live strings cannot
// overflow an address space, so their sum stays in Rust.
pub(super) fn edge_heap_bytes(edge: &CanonicalRelationEdgeV1) -> usize {
    edge_endpoint_heap_bytes(&edge.from_occurrence, &edge.to_occurrence)
}

pub(super) fn edge_endpoint_heap_bytes(
    from: &SymbolOccurrenceId,
    to: &SymbolOccurrenceId,
) -> usize {
    from.as_str().len() + to.as_str().len()
}

pub(super) fn abstention_heap_bytes(abstention: &CodeIndexEdgeAbstentionV1) -> usize {
    abstention.source_node_id.capacity() + abstention.target_node_id.capacity()
}

fn unresolved_heap_bytes(reference: &CodeIndexUnresolvedReferenceV1) -> usize {
    reference.from_occurrence.as_str().len() + reference.reference_name.capacity()
}

fn import(footprint: &mut Footprint, import: &CodeIndexImportEvidenceV1) {
    footprint.bytes([
        import.logical_path.capacity(),
        import.module_specifier.capacity(),
        opt(import.imported_name.as_deref()),
        opt(import.local_name.as_deref()),
        match &import.reexport_scope {
            Some(ImportReexportScopeV1::Module(module)) => module.capacity(),
            _ => 0,
        },
    ]);
}

fn go_type(footprint: &mut Footprint, ty: &GoTypeV1) {
    footprint.list(ty, |footprint, token| match token {
        GoTypeTokenV1::Text(text) | GoTypeTokenV1::Local(text) => {
            footprint.bytes([text.capacity()]);
        }
        GoTypeTokenV1::Qualified { package, name } => {
            footprint.bytes([package.capacity(), name.capacity()]);
        }
    });
}

fn go_signature(footprint: &mut Footprint, method: &GoMethodSignatureV1) {
    footprint.bytes([method.name.capacity()]);
    footprint.list(&method.params, go_type);
    footprint.list(&method.results, go_type);
}

fn go_method_set(footprint: &mut Footprint, row: &CodeIndexGoMethodSetRowV1) {
    footprint.bytes([row.occurrence.as_str().len()]);
    match &row.row {
        GoMethodSetRowV1::Receiver {
            type_name, method, ..
        } => {
            footprint.bytes([type_name.capacity()]);
            go_signature(footprint, method);
        }
        GoMethodSetRowV1::InterfaceMethod { method } => go_signature(footprint, method),
        GoMethodSetRowV1::Embeds { embedded } | GoMethodSetRowV1::Promotes { embedded } => {
            go_type(footprint, embedded);
        }
        GoMethodSetRowV1::Field { name } => footprint.bytes([name.capacity()]),
        GoMethodSetRowV1::GenericInterface
        | GoMethodSetRowV1::EmptyInterface
        | GoMethodSetRowV1::NamedType => {}
    }
}

fn typescript_type(footprint: &mut Footprint, row: &CodeIndexTypeScriptTypeRowV1) {
    footprint.bytes([row.occurrence.as_str().len()]);
    match &row.row {
        TypeScriptTypeRowV1::InstanceMethod => {}
        TypeScriptTypeRowV1::CallableReturn { name, .. } => footprint.bytes([name.capacity()]),
        TypeScriptTypeRowV1::ReceiverCall { receiver, .. } => match receiver {
            TypeScriptReceiverV1::Named { name, .. }
            | TypeScriptReceiverV1::AwaitedFactory { name } => footprint.bytes([name.capacity()]),
            TypeScriptReceiverV1::ModuleExport {
                module_specifier,
                imported_name,
            } => footprint.bytes([module_specifier.capacity(), imported_name.capacity()]),
        },
    }
}

fn snapshot_file(footprint: &mut Footprint, file: &CodeSnapshotFileV1) {
    footprint.bytes([
        file.file_occurrence_id.as_str().len(),
        file.logical_path.capacity(),
        opt(file.language.as_ref().map(|language| language.as_str())),
        file.content_digest.as_str().len(),
    ]);
}

fn snapshot(footprint: &mut Footprint, snapshot: &CodeSnapshotV1) {
    footprint.bytes([
        snapshot.repository.as_str().len(),
        opt(snapshot.worktree.as_ref().map(|id| id.as_str())),
        opt(snapshot.reference.as_ref().map(|id| id.as_str())),
        opt(snapshot.source_revision.as_ref().map(|id| id.as_str())),
        snapshot.content_identity.as_str().len(),
    ]);
    footprint.list(&snapshot.files, snapshot_file);
    footprint.list(&snapshot.omitted_sources, |footprint, source| {
        footprint.bytes([source.git_path.capacity()]);
    });
}

pub(super) fn snapshot_heap_bytes(value: &CodeSnapshotV1) -> usize {
    measure(|footprint| snapshot(footprint, value))
}

/// The sealed symbol order, which waits for the relations.
pub(super) fn order_bytes(symbols: usize) -> usize {
    measure(|footprint| footprint.block(symbols, size_of::<FileRow>()))
}

/// Ordering holds a sort key and two rows for each symbol.
pub(super) fn ordering_bytes(symbols: usize) -> usize {
    const KEY_BYTES: usize = size_of::<u64>() + size_of::<FileRow>();
    measure(|footprint| footprint.block(symbols, KEY_BYTES + 2 * size_of::<FileRow>()))
}

/// What sealing holds beside the files and the symbol order: the resolved
/// relations, a table that finds their ends, and the sealed tables with the
/// ordinals Blood sorts and translates them by.
pub(super) fn sealing_bytes(
    files: &[Arc<IndexedFileV1>],
    resolved: &Vec<CanonicalRelationEdgeV1>,
) -> Result<usize, CodeIndexProductionErrorV1> {
    let count = |rows: fn(&IndexedFileV1) -> usize| files.iter().map(|file| rows(file)).sum();
    let symbols = count(|file| file.symbols.len());
    let edges = count(|file| file.edges.len()) + resolved.len();
    let ends = if resolved.is_empty() { 0 } else { symbols };
    let ends = hash_table_bytes::<(&SymbolOccurrenceId, FileRow)>(hash_table_capacity::<(
        &SymbolOccurrenceId,
        FileRow,
    )>(ends)?);
    Ok(measure(|footprint| {
        footprint.list(resolved, |footprint, edge| {
            footprint.bytes([edge_heap_bytes(edge)]);
        });
        footprint.bytes([ends]);
        footprint.block(resolved.len(), size_of::<CrossEdge>());
        footprint.block(symbols, size_of::<FileRow>() + size_of::<u32>());
        footprint.block(edges, size_of::<StoredEdge>() + size_of::<u32>());
        footprint.block(count(|file| file.imports.len()), 2 * size_of::<FileRow>());
        footprint.block(3 * files.len(), size_of::<u64>());
    }))
}

/// One file page, excluding the symbol records it shares with the
/// generation-wide index.
fn file_page(footprint: &mut Footprint, file: &IndexedFileV1) {
    footprint.shared::<IndexedFileV1>();
    footprint.shared::<StoredFile>();
    footprint.bytes([file.stored.bytes()]);
    footprint.bytes([
        file.logical_path.capacity(),
        file.file_occurrence_id.as_str().len(),
        file.content_digest.as_str().len(),
        file.language.as_str().len(),
        match &file.parse_outcome {
            ParseOutcomeV1::Complete => 0,
            ParseOutcomeV1::Partial { reason } | ParseOutcomeV1::NotRead { reason } => {
                reason.capacity()
            }
        },
    ]);
    footprint.slots(&file.symbols);
    footprint.list(&file.edges, |footprint, edge| {
        footprint.bytes([edge_heap_bytes(edge)]);
    });
    footprint.list(&file.edge_abstentions, |footprint, abstention| {
        footprint.bytes([abstention_heap_bytes(abstention)]);
    });
    footprint.list(&file.imports, import);
    footprint.list(&file.unresolved_references, |footprint, reference| {
        footprint.bytes([unresolved_heap_bytes(reference)]);
    });
    footprint.list(&file.callable_arities, |footprint, row| {
        footprint.bytes([row.occurrence.as_str().len()]);
    });
    footprint.list(&file.go_method_sets, go_method_set);
    footprint.list(&file.typescript_types, typescript_type);
}

pub(super) fn artifact_bytes(file: &IndexedFileV1) -> usize {
    measure(|footprint| {
        file_page(footprint, file);
        for row in &file.symbols {
            symbol(footprint, row);
        }
    })
}

impl CodeIndexPublishedGenerationV1 {
    pub(super) fn measure_resident_bytes(&self) -> usize {
        measure(|footprint| {
            footprint.bytes([
                size_of::<Self>(),
                self.generation_id.as_str().len(),
                self.project_id.as_str().len(),
            ]);
            footprint.shared::<StoredGeneration>();
            footprint.bytes([self.stored.bytes()]);
            footprint.table::<GenerationSymbolV1>(self.symbols.symbols.len());
            for row in self.symbols.symbols.iter() {
                symbol(footprint, row);
            }
            footprint.records(&self.files, |footprint, file| file_page(footprint, file));
            footprint.records(&self.edges, |footprint, edge| {
                footprint.bytes([edge_heap_bytes(edge)]);
            });
            footprint.records(&self.edge_abstentions, |footprint, abstention| {
                footprint.bytes([abstention_heap_bytes(abstention)]);
            });
            footprint.records(&self.imports, import);
            snapshot(footprint, &self.snapshot);
        })
    }
}
