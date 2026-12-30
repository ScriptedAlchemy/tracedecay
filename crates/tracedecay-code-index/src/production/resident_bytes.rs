//! Count file allocations and their shared chunk and symbol records once per
//! generation. Both generations are charged during replacement, even where
//! they share records, so dropping either one leaves the other fully covered.
//!
//! Rust reads lengths, capacities and type layouts from its typed records.
//! Blood totals them in batches and owns the hash table and tree policies.

use std::sync::Arc;

use tracedecay_code_extraction::{
    ExtractedSchemaFactV1, GoMethodSetRowV1, GoMethodSignatureV1, GoTypeTokenV1, GoTypeV1,
    ImportReexportScopeV1, TypeScriptReceiverV1, TypeScriptTypeRowV1,
};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, ChangedCodeChunkV1, CodeGenerationManifestV1,
    CodeIndexCapabilityManifestV1, CodeSearchChunkGrainV1, CodeSearchChunkV1, CodeSnapshotFileV1,
    CodeSnapshotV1, LanguageDescriptorRevision, LanguageDescriptorV1, LanguageId, ProjectionKeyV1,
    SourceSpan, SymbolOccurrenceId, telemetry,
};

use super::{
    CodeIndexProductionErrorV1, CodeIndexPublishedGenerationV1, FileGenerationArtifactsV1, Records,
};
use crate::capabilities::{
    BASE_EDGE_AUTHORITY_CLASSES, BASE_EXACT_TERM_KINDS, CHUNK_SCHEMA_REVISION_V1,
};
use crate::chunks::{
    CodeIndexEdgeAbstentionV1, CodeIndexGoMethodSetRowV1, CodeIndexImportEvidenceV1,
    CodeIndexTypeScriptTypeRowV1, CodeIndexUnresolvedReferenceV1, CodeSearchEligibilityV1,
};
use crate::lineage::{LineageSymbolRecordV1, SymbolLineageCandidateV1};
use crate::projection::ProjectionPublicationHandoffV1;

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

#[repr(C)]
struct LanguageFootprint {
    language: usize,
    revision: usize,
    pins: usize,
    aliases: usize,
    alias_bytes: usize,
    extensions: usize,
    extension_bytes: usize,
    roots: usize,
    root_bytes: usize,
}

#[repr(C)]
struct CapabilityLayout {
    lookup: TableEntry,
    descriptor: usize,
    identifiers: usize,
    string: usize,
    emitted: usize,
    manifest: usize,
}

// Blood targets 64-bit hosts and borrows struct parameters through pointers.
unsafe extern "C" {
    fn td_btree_bytes(entries: usize, entry_bytes: usize) -> usize;
    fn td_hash_table_bytes(capacity: usize, entry: &TableEntry) -> usize;
    fn td_hash_table_capacity(requested: usize, entry: &TableEntry) -> usize;
    fn td_owned_bytes(total: usize, blocks: *const OwnedBlock, blocks_len: usize) -> usize;
    fn td_capability_workspace(
        count: usize,
        layout: &CapabilityLayout,
        context: usize,
        read: usize,
    ) -> usize;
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

    fn strings(&mut self, values: &Vec<String>) {
        self.list(values, |footprint, value| {
            footprint.bytes([value.capacity()]);
        });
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

/// Allocation bound for the workspace's word-aligned BTreeMap/Set entries.
pub(crate) fn btree_bytes(entries: usize, entry_bytes: usize) -> usize {
    charged("tree footprint", || {
        // SAFETY: the query takes scalars and retains nothing.
        unsafe { td_btree_bytes(entries, entry_bytes) }
    })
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

fn chunk(footprint: &mut Footprint, chunk: &CodeSearchChunkV1) {
    let anchor = &chunk.anchor;
    footprint.shared::<CodeSearchChunkV1>();
    footprint.bytes([
        chunk.id.as_str().len(),
        anchor.generation_id.as_str().len(),
        anchor.file_occurrence_id.as_str().len(),
        opt(anchor.symbol_occurrence_id.as_ref().map(|id| id.as_str())),
        opt(anchor.parent_chunk_id.as_ref().map(|id| id.as_str())),
        chunk.content_digest.as_str().len(),
        chunk.language_descriptor_revision.as_str().len(),
        chunk.chunker_revision.as_str().len(),
        ARC_HEADER_BYTES,
        chunk.text.as_str().len(),
    ]);
    footprint.list(&chunk.exact_terms, |footprint, term| {
        footprint.bytes([
            term.original_bytes().len(),
            term.canonical_bytes().len(),
            opt(term.symbol_occurrence_id().map(|id| id.as_str())),
        ]);
    });
    footprint.strings(&chunk.subtokens);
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
        opt(symbol.docstring.as_deref()),
        symbol.file_identity.as_str().len(),
        symbol.content_digest.as_str().len(),
    ]);
    footprint.strings(&symbol.derives);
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
        import.file_occurrence_id.as_str().len(),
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

fn lineage(footprint: &mut Footprint, candidate: &SymbolLineageCandidateV1) {
    let evidence = &candidate.evidence;
    footprint.bytes([
        candidate.prior_occurrence.as_str().len(),
        candidate.current_occurrence.as_str().len(),
        evidence.prior_generation.as_str().len(),
        evidence.current_generation.as_str().len(),
        opt(evidence.prior_digest.as_ref().map(|id| id.as_str())),
        opt(evidence.current_digest.as_ref().map(|id| id.as_str())),
        evidence.evidence_digest.as_str().len(),
        candidate
            .abstention
            .as_ref()
            .map_or(0, |abstention| abstention.reason.capacity()),
    ]);
    footprint.list(&candidate.alternatives, |footprint, id| {
        footprint.bytes([id.as_str().len()]);
    });
}

pub(super) fn lineage_heap_bytes(candidate: &SymbolLineageCandidateV1) -> usize {
    measure(|footprint| lineage(footprint, candidate))
}

fn projection_key(footprint: &mut Footprint, key: &ProjectionKeyV1) {
    footprint.bytes([
        key.schema_revision.capacity(),
        key.profile_digest.as_str().len(),
    ]);
}

fn changed_chunk(footprint: &mut Footprint, change: &ChangedCodeChunkV1) {
    footprint.bytes([
        change.chunk_id.as_str().len(),
        opt(change.prior_digest.as_ref().map(|id| id.as_str())),
        opt(change.current_digest.as_ref().map(|id| id.as_str())),
    ]);
}

unsafe extern "C" fn read_language(
    context: usize,
    index: usize,
    row: *mut LanguageFootprint,
    _: usize,
) -> u32 {
    // SAFETY: Blood returns the borrowed descriptor list and lends one
    // exclusive initialized row for this synchronous call.
    let (descriptors, row) = unsafe { (&*(context as *const &[&LanguageDescriptorV1]), &mut *row) };
    let Some(descriptor) = descriptors.get(index) else {
        return 0;
    };
    let text = |values: &[String]| values.iter().map(String::len).sum::<usize>();
    *row = LanguageFootprint {
        language: descriptor.language.as_str().len(),
        revision: descriptor.descriptor_revision.as_str().len(),
        pins: descriptor.grammar_revision.as_str().len()
            + descriptor.extractor_revision.as_str().len(),
        aliases: descriptor.aliases.len(),
        alias_bytes: text(&descriptor.aliases),
        extensions: descriptor.extensions.len(),
        extension_bytes: text(&descriptor.extensions),
        roots: descriptor.root_markers.len(),
        root_bytes: text(&descriptor.root_markers),
    };
    1
}

/// Workspace for cloning the already pinned intake registry, validating its
/// three lookup rosters, and emitting a capability. All variable terms come
/// from those descriptors; no complete compiled registry is reconstructed.
/// A failed read or a trap yields the maximum, which no reservation admits.
pub(super) fn capability_construction_workspace(
    descriptors: &[&LanguageDescriptorV1],
    manifest: &CodeGenerationManifestV1,
) -> usize {
    let layout = CapabilityLayout {
        lookup: TableEntry::of::<(String, usize)>(),
        descriptor: size_of::<LanguageDescriptorV1>(),
        identifiers: size_of::<LanguageId>() + size_of::<LanguageDescriptorRevision>(),
        string: size_of::<String>(),
        emitted: size_of_val(BASE_EXACT_TERM_KINDS)
            + size_of_val(BASE_EDGE_AUTHORITY_CLASSES)
            + size_of_val(&CodeSearchChunkGrainV1::ORDER)
            + CHUNK_SCHEMA_REVISION_V1.len(),
        manifest: manifest.generation_id.as_str().len() + manifest.chunker_revision.as_str().len(),
    };
    charged("capability workspace", || {
        // SAFETY: Blood borrows the layout, and the callback `descriptors`,
        // only during this call.
        unsafe {
            td_capability_workspace(
                descriptors.len(),
                &layout,
                std::ptr::from_ref(&descriptors) as usize,
                read_language as *const () as usize,
            )
        }
    })
}

fn capability(footprint: &mut Footprint, capability: &CodeIndexCapabilityManifestV1) {
    footprint.bytes([
        capability.generation_id.as_str().len(),
        capability.chunk_schema_revision.capacity(),
        capability.chunker_revision.as_str().len(),
        capability.manifest_digest.as_str().len(),
    ]);
    footprint.list(
        &capability.language_descriptor_revisions,
        |footprint, id| {
            footprint.bytes([id.as_str().len()]);
        },
    );
    footprint.slots(&capability.available_grains);
    footprint.slots(&capability.exact_term_kinds);
    footprint.list(&capability.supported_languages, |footprint, id| {
        footprint.bytes([id.as_str().len()]);
    });
    footprint.slots(&capability.edge_authority_classes);
}

fn projection(footprint: &mut Footprint, projection: &ProjectionPublicationHandoffV1) {
    let request = projection.request();
    let changes = &request.changes;
    footprint.list(&changes.added_or_changed, changed_chunk);
    footprint.list(&changes.deleted, changed_chunk);
    projection_key(footprint, &request.target_projection_key);
    if let Some(key) = &request.previous_projection_key {
        projection_key(footprint, key);
    }
    footprint.bytes([
        request.request_digest.as_str().len(),
        opt(changes.from_generation.as_ref().map(|id| id.as_str())),
        changes.to_generation.as_str().len(),
        changes.manifest_digest.as_str().len(),
        changes.reused_digest.as_str().len(),
        projection.publication_digest().as_str().len(),
        ARC_HEADER_BYTES,
        projection.shared_value_size(),
    ]);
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

fn manifest(footprint: &mut Footprint, manifest: &CodeGenerationManifestV1) {
    footprint.bytes([
        manifest.project_id.as_str().len(),
        manifest.generation_id.as_str().len(),
        manifest.snapshot_digest.as_str().len(),
        manifest.invalidation_digest.as_str().len(),
        manifest.registry_revision.as_str().len(),
        manifest.chunker_revision.as_str().len(),
        opt(manifest.parent_generation.as_ref().map(|id| id.as_str())),
        manifest.seal.expected_digest.as_str().len(),
        manifest.seal.planner.as_str().len(),
    ]);
    if let Some(sources) = &manifest.source_commitments {
        footprint.bytes([
            sources.incremental_manifest_digest.as_str().len(),
            sources.full_replay_digest.as_str().len(),
            opt(sources
                .parent_full_replay_digest
                .as_ref()
                .map(|id| id.as_str())),
        ]);
    }
    footprint.list(
        &manifest.grammar_revisions,
        |footprint, (language, revision)| {
            footprint.bytes([language.as_str().len(), revision.as_str().len()]);
        },
    );
    footprint.list(
        &manifest.extractor_revisions,
        |footprint, (language, revision)| {
            footprint.bytes([language.as_str().len(), revision.as_str().len()]);
        },
    );
}

/// One file page, excluding the chunk and symbol records it shares with the
/// generation-wide index.
fn file_page(footprint: &mut Footprint, file: &FileGenerationArtifactsV1) {
    let authority = &file.authority;
    let extraction = &file.extraction;
    let artifacts = &file.artifacts;
    let document = &artifacts.chunks.document;
    footprint.shared::<FileGenerationArtifactsV1>();
    footprint.bytes([
        authority.project_id.as_str().len(),
        authority.repository_id.as_str().len(),
        authority.logical_path.capacity(),
        authority.content_digest.as_str().len(),
        extraction.generation_id.as_str().len(),
        extraction.file_occurrence_id.as_str().len(),
        extraction.language.as_str().len(),
        extraction.descriptor_revision.as_str().len(),
        extraction.grammar_revision.as_str().len(),
        extraction.extractor_revision.as_str().len(),
        extraction.content_digest.as_str().len(),
        extraction.parser_import_rows_digest.as_str().len(),
        extraction.rows_digest.as_str().len(),
        document.generation_id.as_str().len(),
        document.file_occurrence_id.as_str().len(),
        document.content_digest.as_str().len(),
        match &document.eligibility {
            CodeSearchEligibilityV1::Eligible => 0,
            CodeSearchEligibilityV1::Excluded { reason }
            | CodeSearchEligibilityV1::Partial { reason } => reason.capacity(),
        },
        file.exact_authority.retained_bytes(),
    ]);
    for ranges in [
        extraction.parsed_ranges.capacity(),
        extraction.error_ranges.capacity(),
        extraction.unsupported_ranges.capacity(),
    ] {
        footprint.block(ranges, size_of::<SourceSpan>());
    }
    footprint.list(&document.chunk_ids, |footprint, id| {
        footprint.bytes([id.as_str().len()]);
    });
    footprint.slots(&artifacts.chunks.chunks);
    footprint.slots(&artifacts.symbols);
    footprint.list(&artifacts.edges, |footprint, edge| {
        footprint.bytes([edge_heap_bytes(edge)]);
    });
    footprint.list(&artifacts.edge_abstentions, |footprint, abstention| {
        footprint.bytes([abstention_heap_bytes(abstention)]);
    });
    footprint.list(&artifacts.imports, import);
    if let Some(evidence) = &artifacts.schema_evidence {
        footprint.bytes([evidence.logical_path.capacity()]);
        footprint.block(
            evidence.facts.capacity(),
            size_of::<ExtractedSchemaFactV1>(),
        );
    }
    footprint.list(&artifacts.unresolved_references, |footprint, reference| {
        footprint.bytes([unresolved_heap_bytes(reference)]);
    });
    footprint.list(&artifacts.callable_arities, |footprint, row| {
        footprint.bytes([row.occurrence.as_str().len()]);
    });
    footprint.list(&artifacts.go_method_sets, go_method_set);
    footprint.list(&artifacts.typescript_types, typescript_type);
}

pub(super) fn artifact_bytes(file: &FileGenerationArtifactsV1) -> usize {
    measure(|footprint| {
        file_page(footprint, file);
        for row in &file.artifacts.chunks.chunks {
            chunk(footprint, row);
        }
        for row in &file.artifacts.symbols {
            symbol(footprint, row);
        }
    })
}

impl CodeIndexPublishedGenerationV1 {
    pub(super) fn measure_resident_bytes(&self) -> usize {
        measure(|footprint| {
            footprint.bytes([size_of::<Self>()]);
            footprint.table::<Arc<CodeSearchChunkV1>>(self.chunks.chunks().len());
            for row in self.chunks.chunks() {
                chunk(footprint, row);
            }
            footprint.table::<Arc<LineageSymbolRecordV1>>(self.symbols.symbols.len());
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
            footprint.records(&self.lineage, lineage);
            projection(footprint, &self.projection);
            snapshot(footprint, &self.snapshot);
            manifest(footprint, &self.manifest);
            capability(footprint, &self.capability);
        })
    }
}
