//! Public interactive graph results and the generation-pinned lookup catalog.

use std::borrow::Borrow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::mem::size_of;
use std::sync::Arc;

use serde::{Serialize, Serializer};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, FileOccurrenceId, RelationEdgeKindV1, SanitizedCodeFileV1,
    SymbolOccurrenceId, UnmodeledImportShapeV1,
};
use tracedecay_graph_db::{GraphEntityId, GraphGenerationId, GraphRelationId};

use super::super::{CodeGraphProjectionError, CodeGraphSymbolBindingV1, symbol_entity_id};
use crate::chunks::{CodeIndexImportEvidenceV1, CodeIndexUnresolvedReferenceV1};
use crate::lineage::LineageSymbolRecordV1;
use crate::production::resident_bytes::{
    ARC_HEADER_BYTES, btree_bytes, hash_table_bytes, hash_table_capacity, import_heap_bytes, opt,
    snapshot_file_heap_bytes, symbol_heap_bytes, unresolved_heap_bytes, vec_bytes,
};

/// One symbol as the interactive surface knows it. `metadata` is present for
/// every symbol published from production inputs; in-memory retrieval-only
/// publications truthfully carry `None` because no name/kind metadata was
/// published for them.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphSymbolSummaryV1 {
    pub occurrence: SymbolOccurrenceId,
    pub binding: Option<CodeGraphSymbolBindingV1>,
    pub metadata: Option<LineageSymbolRecordV1>,
}

/// A symbol's identity in the graph, as a relation key names it before any
/// read decodes the symbol.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct CodeGraphSymbolRefV1(pub(in crate::graph_projection) GraphEntityId);

impl CodeGraphSymbolRefV1 {
    pub fn for_occurrence(
        occurrence: &SymbolOccurrenceId,
    ) -> Result<Self, CodeGraphProjectionError> {
        occurrence
            .validate()
            .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
        symbol_entity_id(occurrence).map(Self)
    }

    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }
}

impl Serialize for CodeGraphSymbolRefV1 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

/// One relation a key walk reached: the far symbol and the edge's kind.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphRelationKeyV1 {
    pub neighbor: CodeGraphSymbolRefV1,
    pub kind: RelationEdgeKindV1,
}

/// Relation keys per seed of one walk step; `truncated` when the step's edge
/// fan-out reached its limit, so relations past it were not read.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphRelationKeysV1 {
    pub per_seed: Vec<Vec<CodeGraphRelationKeyV1>>,
    pub truncated: bool,
}

/// One semantic edge incident to a requested seed, with the far endpoint
/// hydrated.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphSemanticEdgeV1 {
    pub edge: CanonicalRelationEdgeV1,
    pub neighbor: CodeGraphSymbolSummaryV1,
}

/// One page of the generation's symbols in canonical occurrence order.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphSymbolPageV1 {
    pub symbols: Vec<CodeGraphSymbolSummaryV1>,
    pub has_more: bool,
}

/// True per-kind totals of the semantic edges incident to one symbol. Counts
/// are bounded by the symbol's actual degree, never by a truncation budget.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct CodeGraphEdgeKindCountsV1 {
    pub outgoing: BTreeMap<RelationEdgeKindV1, u64>,
    pub incoming: BTreeMap<RelationEdgeKindV1, u64>,
}

/// True semantic in/out degree of one symbol occurrence.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphSymbolDegreesV1 {
    pub occurrence: SymbolOccurrenceId,
    pub outgoing: u64,
    pub incoming: u64,
}

/// One ranked symbol with its true semantic in/out degree.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphRankedSymbolV1 {
    pub summary: CodeGraphSymbolSummaryV1,
    pub outgoing: u64,
    pub incoming: u64,
}

/// A seed set's neighbors, ranked before the cut. `total` counts every
/// distinct neighbor the walk found; `walk_truncated` means a direction
/// stopped at its row limit, so more neighbors may exist.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphRankedNeighborsV1 {
    pub neighbors: Vec<CodeGraphSymbolSummaryV1>,
    pub total: usize,
    pub walk_truncated: bool,
}

/// The most-connected symbols of one generation, ranked over every symbol
/// of the generation; `symbol_count` is that census size.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphDegreeRankingV1 {
    pub ranked: Vec<CodeGraphRankedSymbolV1>,
    pub symbol_count: usize,
}

/// Symbol count of one logical file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphFileSymbolCountV1 {
    pub logical_path: String,
    pub symbols: u64,
}

/// Generation-wide aggregates, derived once while the catalog is built, so
/// reading them never walks the census.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphCensusV1 {
    pub symbols: u64,
    pub semantic_edges: u64,
    pub files: u64,
    pub symbols_by_kind: BTreeMap<String, u64>,
    pub files_by_language: BTreeMap<String, u64>,
    /// Most symbol-dense files first, ties by path.
    pub largest_files: Vec<CodeGraphFileSymbolCountV1>,
}

/// File-level `calls`/`uses` dependencies of one generation, folded once
/// while the catalog is built from every such edge whose endpoints are
/// bound to two different files.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct CodeGraphFileDependenciesV1 {
    /// Every file's logical path to the logical paths it depends on.
    pub adjacency: Arc<HashMap<String, HashSet<String>>>,
    /// The `calls`/`uses` edges of the generation the adjacency folds.
    pub dependency_edges: u64,
}

/// One window of a symbol name search. `total` is the exact match count
/// when the scan reached the end of the generation, and `None` when it
/// stopped one match past the window (`has_more`). `indexed_symbols` is
/// the generation's whole symbol population — before any `admit` filter —
/// so a completed scan can report what it examined instead of claiming
/// the index was empty.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphSymbolSearchPageV1 {
    pub symbols: Vec<CodeGraphSymbolSummaryV1>,
    pub has_more: bool,
    pub total: Option<u64>,
    pub indexed_symbols: u64,
}

/// One symbol reached by a reverse-reachability (impact) expansion.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphImpactedSymbolV1 {
    pub summary: CodeGraphSymbolSummaryV1,
    pub depth: u32,
}

/// Impact expansion result. `complete` is `false` exactly when the
/// `max_symbols` ceiling stopped the expansion before the frontier drained,
/// so a truncated closure can never be mistaken for the full one.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphImpactBatchV1 {
    pub impacted: Vec<CodeGraphImpactedSymbolV1>,
    pub complete: bool,
}

/// Path search result. `path: None` with `complete: true` is a definitive
/// no-path verdict within the requested depth; `complete: false` means the
/// depth ceiling stopped the search while unexplored frontier remained.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphPathSearchV1 {
    pub path: Option<Vec<CanonicalRelationEdgeV1>>,
    pub complete: bool,
}

/// Unresolved call sites that can name a queried callee, by kind of gap.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct UnresolvedCallerGapsV1 {
    /// A receiver or import call whose exact target the seal could not bind.
    pub exact_target_unavailable: bool,
    /// Calls under `use` shapes the extractor could not model.
    pub unmodeled_imports: BTreeSet<UnmodeledImportShapeV1>,
}

/// A bounded read of one symbol's retained unresolved call evidence.
/// `has_more` concerns retained evidence records, including non-call
/// limitations, and never claims completeness of runtime calls.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphUnresolvedCallSitesV1 {
    pub references: Vec<CodeIndexUnresolvedReferenceV1>,
    pub has_more: bool,
}

impl UnresolvedCallerGapsV1 {
    pub fn is_empty(&self) -> bool {
        !self.exact_target_unavailable && self.unmodeled_imports.is_empty()
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct CatalogSymbol {
    pub(super) binding: Option<CodeGraphSymbolBindingV1>,
    pub(super) metadata: Option<LineageSymbolRecordV1>,
    pub(super) unresolved_calls: Vec<CodeIndexUnresolvedReferenceV1>,
    /// Semantic degree: `CodeEdge.<kind>` rows leaving the symbol and rows
    /// reaching it, the same counts
    /// [`super::CodeGraphInteractiveReader::degrees`] reads from adjacency.
    pub(super) outgoing: u64,
    pub(super) incoming: u64,
}

impl CatalogSymbol {
    /// The symbol's call sites the seal could not bind. The rest of
    /// `unresolved_calls` are interfaces whose implementors it could not
    /// decide.
    pub(super) fn unresolved_call_sites(
        &self,
    ) -> impl Iterator<Item = &CodeIndexUnresolvedReferenceV1> {
        self.unresolved_calls
            .iter()
            .filter(|reference| reference.kind == RelationEdgeKindV1::Calls)
    }

    /// The unbound call sites whose callee name is `name`: calls that may
    /// reach a symbol so named although no edge records it.
    pub(super) fn unresolved_calls_naming<'a>(
        &'a self,
        name: &'a str,
    ) -> impl Iterator<Item = &'a CodeIndexUnresolvedReferenceV1> {
        self.unresolved_call_sites()
            .filter(move |call| unresolved_callee_name(&call.reference_name) == name)
    }
}

/// A map frozen from the `BTreeMap` it was built in: its entries sorted by
/// key in one exactly sized allocation. It answers the same lookups and
/// ordered walks without B-tree nodes, so the catalog knows its own bytes.
#[derive(PartialEq)]
pub(in crate::graph_projection) struct SortedMap<K, V>(Box<[(K, V)]>);

impl<K: Ord, V> SortedMap<K, V> {
    pub(in crate::graph_projection) fn get<Q>(&self, key: &Q) -> Option<&V>
    where
        K: Borrow<Q>,
        Q: Ord + ?Sized,
    {
        self.0
            .binary_search_by(|(entry, _)| entry.borrow().cmp(key))
            .ok()
            .map(|index| &self.0[index].1)
    }

    pub(in crate::graph_projection) fn iter(&self) -> impl Iterator<Item = (&K, &V)> {
        self.0.iter().map(|(key, value)| (key, value))
    }

    /// Entries whose key sorts after `key`.
    pub(in crate::graph_projection) fn after(&self, key: &K) -> impl Iterator<Item = (&K, &V)> {
        let start = self.0.partition_point(|(entry, _)| entry <= key);
        self.0[start..].iter().map(|(key, value)| (key, value))
    }

    pub(super) fn starting_at<Q>(&self, key: &Q) -> impl Iterator<Item = (&K, &V)>
    where
        K: Borrow<Q>,
        Q: Ord + ?Sized,
    {
        let start = self.0.partition_point(|(entry, _)| entry.borrow() < key);
        self.0[start..].iter().map(|(key, value)| (key, value))
    }

    pub(in crate::graph_projection) fn values(&self) -> impl Iterator<Item = &V> {
        self.0.iter().map(|(_, value)| value)
    }

    pub(in crate::graph_projection) fn keys(&self) -> impl Iterator<Item = &K> {
        self.0.iter().map(|(key, _)| key)
    }

    pub(in crate::graph_projection) fn len(&self) -> usize {
        self.0.len()
    }

    /// The `index`th entry in this map's frozen key order.
    pub(in crate::graph_projection) fn get_index(&self, index: usize) -> Option<(&K, &V)> {
        self.0.get(index).map(|(key, value)| (key, value))
    }

    /// This map with `edits` applied: `Some` replaces or inserts the entry,
    /// `None` removes it. Untouched entries are cloned in order, so the
    /// result is one exactly sized sorted allocation like the original.
    pub(super) fn edited(&self, edits: BTreeMap<K, Option<V>>) -> Self
    where
        K: Clone,
        V: Clone,
    {
        let length = edits.iter().fold(self.0.len(), |length, (key, value)| {
            match (self.get(key).is_some(), value.is_some()) {
                (true, false) => length.saturating_sub(1),
                (false, true) => length.saturating_add(1),
                _ => length,
            }
        });
        let mut merged = Vec::with_capacity(length);
        let mut edits = edits.into_iter().peekable();
        for (key, value) in &self.0 {
            while let Some((edit_key, _)) = edits.peek()
                && edit_key < key
            {
                if let Some((edit_key, Some(edit_value))) = edits.next() {
                    merged.push((edit_key, edit_value));
                }
            }
            match edits.peek() {
                Some((edit_key, _)) if edit_key == key => {
                    if let Some((edit_key, Some(edit_value))) = edits.next() {
                        merged.push((edit_key, edit_value));
                    }
                }
                _ => merged.push((key.clone(), value.clone())),
            }
        }
        merged.extend(edits.filter_map(|(key, value)| value.map(|value| (key, value))));
        Self(merged.into_boxed_slice())
    }

    /// The entry slice plus what each key and value owns.
    fn bytes(&self, heap: impl Fn(&K, &V) -> usize) -> usize {
        self.0.iter().fold(
            self.0.len().saturating_mul(size_of::<(K, V)>()),
            |bytes, (key, value)| bytes.saturating_add(heap(key, value)),
        )
    }
}

impl<K, V> From<BTreeMap<K, V>> for SortedMap<K, V> {
    fn from(map: BTreeMap<K, V>) -> Self {
        let mut entries = Vec::with_capacity(map.len());
        entries.extend(map);
        Self(entries.into_boxed_slice())
    }
}

/// Symbol ids of one lookup key, ascending and distinct, frozen to their
/// exact count. Ascending occurrence order is the contract every list
/// keeps, whether a scan or a carry produced it.
pub(super) type SymbolIds = Box<[SymbolOccurrenceId]>;

pub(super) fn frozen_ids(mut ids: Vec<SymbolOccurrenceId>) -> SymbolIds {
    ids.sort_unstable();
    ids.dedup();
    ids.into_boxed_slice()
}

fn freeze_ids<K: Ord>(map: BTreeMap<K, Vec<SymbolOccurrenceId>>) -> SortedMap<K, SymbolIds> {
    let mut entries = Vec::with_capacity(map.len());
    entries.extend(map.into_iter().map(|(key, ids)| (key, frozen_ids(ids))));
    SortedMap(entries.into_boxed_slice())
}

/// What one delta entity contributes to the catalog, by the key the catalog
/// files it under; `Other` rows (the generation marker) contribute nothing.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum DeltaEntityV1 {
    File(FileOccurrenceId),
    Symbol(SymbolOccurrenceId),
    Import(CodeIndexImportEvidenceV1),
    Other,
}

/// What one delta relation contributes to the catalog: a code edge's
/// degrees and file dependency, or an import's file link.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum DeltaRelationV1 {
    Edge {
        kind: RelationEdgeKindV1,
        from: SymbolOccurrenceId,
        to: SymbolOccurrenceId,
    },
    ImportLink {
        import: GraphEntityId,
    },
    Other,
}

/// What a layered generation's catalog serves differently from its sealed
/// base's: the base rows it hides, and what each row of its delta
/// contributes. A successor over the same base reverses those
/// contributions from here, so it never reads this generation's rows,
/// which retention retires once the successor publishes.
#[derive(PartialEq)]
pub(super) struct CatalogLayerV1 {
    pub(super) base_generation: GraphGenerationId,
    /// Ascending.
    pub(super) hidden_entities: Box<[GraphEntityId]>,
    /// Ascending.
    pub(super) hidden_relations: Box<[GraphRelationId]>,
    pub(super) delta_entities: SortedMap<GraphEntityId, DeltaEntityV1>,
    pub(super) delta_relations: SortedMap<GraphRelationId, DeltaRelationV1>,
}

impl CatalogLayerV1 {
    pub(super) fn hides_entity(&self, identity: &GraphEntityId) -> bool {
        self.hidden_entities.binary_search(identity).is_ok()
    }

    pub(super) fn hides_relation(&self, identity: &GraphRelationId) -> bool {
        self.hidden_relations.binary_search(identity).is_ok()
    }

    fn retained_bytes(&self) -> usize {
        let import_bytes = |import: &CodeIndexImportEvidenceV1| import_heap_bytes(import);
        self.hidden_entities
            .iter()
            .fold(
                self.hidden_entities.len() * size_of::<GraphEntityId>(),
                |bytes, id| bytes + id.as_str().len(),
            )
            .saturating_add(self.hidden_relations.iter().fold(
                self.hidden_relations.len() * size_of::<GraphRelationId>(),
                |bytes, id| bytes + id.as_str().len(),
            ))
            .saturating_add(self.delta_entities.bytes(|id, entity| {
                id.as_str().len()
                    + match entity {
                        DeltaEntityV1::File(file) => file.as_str().len(),
                        DeltaEntityV1::Symbol(occurrence) => occurrence.as_str().len(),
                        DeltaEntityV1::Import(import) => import_bytes(import),
                        DeltaEntityV1::Other => 0,
                    }
            }))
            .saturating_add(self.delta_relations.bytes(|id, relation| {
                id.as_str().len()
                    + match relation {
                        DeltaRelationV1::Edge { from, to, .. } => {
                            from.as_str().len() + to.as_str().len()
                        }
                        DeltaRelationV1::ImportLink { import } => import.as_str().len(),
                        DeltaRelationV1::Other => 0,
                    }
            }))
    }
}

/// Generation-pinned catalog of every file, symbol, and import entity in one
/// published graph. It is derived from the verified snapshot and remains a
/// lookup cache rather than a second projection authority.
pub(in crate::graph_projection) struct InteractiveCatalog {
    /// The graph generation the catalog describes.
    pub(super) generation: GraphGenerationId,
    /// How the generation layers over its sealed base; `None` for a cold
    /// generation.
    pub(super) layer: Option<CatalogLayerV1>,
    pub(super) symbols: SortedMap<SymbolOccurrenceId, CatalogSymbol>,
    /// Positions in [`Self::symbols`]' frozen slice, ordered the way search
    /// serves hits: logical path, then start line, then occurrence id.
    /// Search walks this and stops one match past the window, so a first
    /// page does not collect or sort the rest of the generation.
    pub(super) source_order: Box<[usize]>,
    pub(super) by_qualified_name: SortedMap<String, SymbolIds>,
    /// Keyed by the lowercased trailing segment of the qualified name (split
    /// on `::`, then `.`); the projection does not carry a separate simple
    /// name, so this derivation is the documented lookup semantic.
    pub(super) by_simple_name: SortedMap<String, SymbolIds>,
    pub(super) by_file: SortedMap<FileOccurrenceId, SymbolIds>,
    /// Logical path (as published on each file entity's `SanitizedCodeFileV1`
    /// payload) to the file occurrence it names.
    pub(super) by_logical_path: SortedMap<String, FileOccurrenceId>,
    pub(super) files: SortedMap<FileOccurrenceId, SanitizedCodeFileV1>,
    pub(super) imports: Vec<CodeIndexImportEvidenceV1>,
    pub(super) unresolved_call_sources: SortedMap<String, SymbolIds>,
    /// Graph identity of each symbol that makes an unresolved call, so a
    /// relation walk's keys find their gaps without reading an entity.
    pub(super) unresolved_sources_by_entity: SortedMap<GraphEntityId, SymbolOccurrenceId>,
    pub(super) symbols_by_kind: SortedMap<String, u64>,
    pub(super) files_by_language: SortedMap<String, u64>,
    /// Symbols bound to each logical path; `largest_files` ranks it.
    pub(super) symbols_by_logical_path: SortedMap<String, u64>,
    pub(super) largest_files: Vec<CodeGraphFileSymbolCountV1>,
    pub(super) semantic_edges: u64,
    /// `calls`/`uses` edges between each ordered pair of distinct bound
    /// files; `file_dependencies.adjacency` is its key set. Counted, so a
    /// carry that drops one edge keeps the pair while another edge holds it.
    pub(super) dependency_edge_counts: SortedMap<(String, String), u64>,
    pub(super) file_dependencies: CodeGraphFileDependenciesV1,
}

#[cfg(any(test, feature = "test-helpers"))]
impl InteractiveCatalog {
    /// The lookups, censuses, and dependencies on which `self` and `other`
    /// differ, by name; empty when the two serve exactly the same answers.
    pub(in crate::graph_projection) fn differences(&self, other: &Self) -> Vec<&'static str> {
        let mut differences = Vec::new();
        let mut compare = |name: &'static str, same: bool| {
            if !same {
                differences.push(name);
            }
        };
        compare("generation", self.generation == other.generation);
        compare("layer", self.layer == other.layer);
        compare("symbols", self.symbols == other.symbols);
        compare("source_order", self.source_order == other.source_order);
        compare(
            "by_qualified_name",
            self.by_qualified_name == other.by_qualified_name,
        );
        compare(
            "by_simple_name",
            self.by_simple_name == other.by_simple_name,
        );
        compare("by_file", self.by_file == other.by_file);
        compare(
            "by_logical_path",
            self.by_logical_path == other.by_logical_path,
        );
        compare("files", self.files == other.files);
        compare("imports", self.imports == other.imports);
        compare(
            "unresolved_call_sources",
            self.unresolved_call_sources == other.unresolved_call_sources,
        );
        compare(
            "unresolved_sources_by_entity",
            self.unresolved_sources_by_entity == other.unresolved_sources_by_entity,
        );
        compare(
            "symbols_by_kind",
            self.symbols_by_kind == other.symbols_by_kind,
        );
        compare(
            "files_by_language",
            self.files_by_language == other.files_by_language,
        );
        compare(
            "symbols_by_logical_path",
            self.symbols_by_logical_path == other.symbols_by_logical_path,
        );
        compare("largest_files", self.largest_files == other.largest_files);
        compare(
            "semantic_edges",
            self.semantic_edges == other.semantic_edges,
        );
        compare(
            "dependency_edge_counts",
            self.dependency_edge_counts == other.dependency_edge_counts,
        );
        compare(
            "file_dependencies",
            self.file_dependencies == other.file_dependencies,
        );
        differences
    }
}

/// The ranking `CodeGraphCensusV1::largest_files` serves: most symbol-dense
/// files first, ties by path.
pub(super) fn rank_largest_files(
    symbols_by_logical_path: &SortedMap<String, u64>,
) -> Vec<CodeGraphFileSymbolCountV1> {
    let mut largest_files = Vec::with_capacity(symbols_by_logical_path.len());
    largest_files.extend(
        symbols_by_logical_path
            .iter()
            .map(|(logical_path, symbols)| CodeGraphFileSymbolCountV1 {
                logical_path: logical_path.clone(),
                symbols: *symbols,
            }),
    );
    largest_files.sort_by(|left, right| {
        right
            .symbols
            .cmp(&left.symbols)
            .then_with(|| left.logical_path.cmp(&right.logical_path))
    });
    largest_files
}

/// The adjacency consumers read, folded from the counted pairs.
pub(super) fn fold_file_dependencies(
    dependency_edge_counts: &SortedMap<(String, String), u64>,
    files: &SortedMap<FileOccurrenceId, SanitizedCodeFileV1>,
    dependency_edges: u64,
) -> CodeGraphFileDependenciesV1 {
    let mut adjacency: HashMap<String, HashSet<String>> = files
        .values()
        .map(|file| (file.logical_path.clone(), HashSet::new()))
        .collect();
    for ((source, target), _) in dependency_edge_counts.iter() {
        adjacency
            .entry(source.clone())
            .or_default()
            .insert(target.clone());
    }
    CodeGraphFileDependenciesV1 {
        adjacency: Arc::new(adjacency),
        dependency_edges,
    }
}

pub(super) fn aggregate_allocation_bytes<'a>(
    files: impl Iterator<Item = &'a SanitizedCodeFileV1>,
    paths: impl Iterator<Item = &'a String>,
    dependencies: impl Iterator<Item = &'a (String, String)>,
) -> Result<usize, CodeGraphProjectionError> {
    let table = |entries| {
        hash_table_capacity::<(String, HashSet<String>)>(entries)
            .map(hash_table_bytes::<(String, HashSet<String>)>)
            .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))
    };
    let mut bytes = ARC_HEADER_BYTES + size_of::<HashMap<String, HashSet<String>>>();
    let mut file_count = 0_usize;
    let mut languages = 0_usize;
    for file in files {
        file_count = file_count.saturating_add(1);
        bytes = bytes.saturating_add(file.logical_path.len());
        if let Some(language) = &file.language {
            languages = languages.saturating_add(1);
            bytes = bytes.saturating_add(language.as_str().len());
        }
    }
    bytes = bytes
        .saturating_add(btree_bytes(languages, size_of::<(String, u64)>()))
        .saturating_add(languages.saturating_mul(size_of::<(String, u64)>()));
    let mut ranked = 0_usize;
    for path in paths {
        ranked = ranked.saturating_add(1);
        bytes = bytes.saturating_add(path.len());
    }
    bytes =
        bytes.saturating_add(ranked.saturating_mul(2 * size_of::<CodeGraphFileSymbolCountV1>()));
    let set = |entries| {
        hash_table_capacity::<String>(entries)
            .map(hash_table_bytes::<String>)
            .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))
    };
    let mut sources = 0_usize;
    let mut previous = None;
    let mut targets = 0_usize;
    for (source, target) in dependencies {
        if previous != Some(source) {
            bytes = bytes.saturating_add(set(targets)?.saturating_mul(2));
            targets = 0;
            sources = sources.saturating_add(1);
            bytes = bytes.saturating_add(source.len());
            previous = Some(source);
        }
        targets = targets.saturating_add(1);
        bytes = bytes
            .saturating_add(target.len())
            .saturating_add(source.len());
    }
    bytes = bytes.saturating_add(set(targets)?.saturating_mul(2));
    Ok(bytes.saturating_add(table(file_count.saturating_add(sources))?.saturating_mul(2)))
}

/// The catalog while a scan fills it: ordered maps that take one entry at a
/// time, frozen into an [`InteractiveCatalog`] once every entity is recorded.
pub(super) struct CatalogBuilder {
    pub(super) symbols: BTreeMap<SymbolOccurrenceId, CatalogSymbol>,
    by_qualified_name: BTreeMap<String, Vec<SymbolOccurrenceId>>,
    by_simple_name: BTreeMap<String, Vec<SymbolOccurrenceId>>,
    by_file: BTreeMap<FileOccurrenceId, Vec<SymbolOccurrenceId>>,
    /// Two distinct file occurrences claiming the same logical path in one
    /// generation is a corrupt projection, refused while the catalog is
    /// built rather than resolved by picking a winner.
    by_logical_path: BTreeMap<String, FileOccurrenceId>,
    pub(super) files: BTreeMap<FileOccurrenceId, SanitizedCodeFileV1>,
    unresolved_call_sources: BTreeMap<String, Vec<SymbolOccurrenceId>>,
    unresolved_sources_by_entity: BTreeMap<GraphEntityId, SymbolOccurrenceId>,
    symbols_by_kind: BTreeMap<String, u64>,
    pub(super) symbols_by_logical_path: BTreeMap<String, u64>,
    /// Heap the entries hold beyond their inline slots: strings, records,
    /// and list slots, including the initial four-slot `Vec` allocation.
    heap: usize,
}

impl CatalogBuilder {
    pub(super) fn new() -> Self {
        Self {
            symbols: BTreeMap::new(),
            by_qualified_name: BTreeMap::new(),
            by_simple_name: BTreeMap::new(),
            by_file: BTreeMap::new(),
            by_logical_path: BTreeMap::new(),
            files: BTreeMap::new(),
            unresolved_call_sources: BTreeMap::new(),
            unresolved_sources_by_entity: BTreeMap::new(),
            symbols_by_kind: BTreeMap::new(),
            symbols_by_logical_path: BTreeMap::new(),
            heap: 0,
        }
    }

    /// An upper bound on what the builder holds: every map's B-tree nodes
    /// and the heap its entries own.
    pub(super) fn held_bytes(&self) -> usize {
        fn tree<K, V>(map: &BTreeMap<K, V>) -> usize {
            btree_bytes(map.len(), size_of::<(K, V)>())
        }
        self.heap
            .saturating_add(tree(&self.symbols))
            .saturating_add(tree(&self.by_qualified_name))
            .saturating_add(tree(&self.by_simple_name))
            .saturating_add(tree(&self.by_file))
            .saturating_add(tree(&self.by_logical_path))
            .saturating_add(tree(&self.files))
            .saturating_add(tree(&self.unresolved_call_sources))
            .saturating_add(tree(&self.unresolved_sources_by_entity))
            .saturating_add(tree(&self.symbols_by_kind))
            .saturating_add(tree(&self.symbols_by_logical_path))
    }

    /// The sorted arrays [`Self::finish`] freezes the maps into, which it
    /// allocates while their trees are still live.
    pub(super) fn frozen_bytes(&self) -> usize {
        fn array<K, V>(map: &BTreeMap<K, V>) -> usize {
            map.len().saturating_mul(size_of::<(K, V)>())
        }
        array(&self.symbols)
            .saturating_add(array(&self.by_qualified_name))
            .saturating_add(array(&self.by_simple_name))
            .saturating_add(array(&self.by_file))
            .saturating_add(array(&self.by_logical_path))
            .saturating_add(array(&self.files))
            .saturating_add(array(&self.unresolved_call_sources))
            .saturating_add(array(&self.unresolved_sources_by_entity))
            .saturating_add(array(&self.symbols_by_kind))
            .saturating_add(array(&self.symbols_by_logical_path))
            .saturating_add(self.symbols.len().saturating_mul(size_of::<usize>()))
            .saturating_add(
                self.by_qualified_name
                    .values()
                    .chain(self.by_simple_name.values())
                    .chain(self.by_file.values())
                    .chain(self.unresolved_call_sources.values())
                    .map(|ids| ids.len().saturating_mul(size_of::<SymbolOccurrenceId>()))
                    .fold(0_usize, usize::saturating_add),
            )
    }

    /// Records a file and its logical path, refusing a duplicate file or a
    /// path two file occurrences claim.
    pub(super) fn insert_file(
        &mut self,
        record: SanitizedCodeFileV1,
    ) -> Result<(), CodeGraphProjectionError> {
        let id = record.file_occurrence_id.as_str().len();
        let path = record.logical_path.len();
        let previous = self.by_logical_path.insert(
            record.logical_path.clone(),
            record.file_occurrence_id.clone(),
        );
        if let Some(existing) = previous
            && existing != record.file_occurrence_id
        {
            return Err(CodeGraphProjectionError::Corrupt(format!(
                "code graph logical path `{}` is claimed by more than one file occurrence",
                record.logical_path
            )));
        }
        let heap = snapshot_file_heap_bytes(&record);
        if self
            .files
            .insert(record.file_occurrence_id.clone(), record)
            .is_some()
        {
            return Err(CodeGraphProjectionError::Corrupt(
                "code graph contains a duplicate file entity".to_owned(),
            ));
        }
        self.heap = self
            .heap
            .saturating_add(heap)
            .saturating_add(path)
            .saturating_add(id.saturating_mul(2));
        Ok(())
    }

    /// Records which symbol of `entity` makes unresolved calls.
    pub(super) fn insert_unresolved_source(
        &mut self,
        entity: GraphEntityId,
        occurrence: SymbolOccurrenceId,
    ) {
        self.heap = self
            .heap
            .saturating_add(entity.as_str().len())
            .saturating_add(occurrence.as_str().len());
        self.unresolved_sources_by_entity.insert(entity, occurrence);
    }

    /// The logical path a `calls`/`uses` endpoint is bound to.
    pub(super) fn bound_logical_path(&self, occurrence: &SymbolOccurrenceId) -> Option<&str> {
        self.symbols
            .get(occurrence)?
            .binding
            .as_ref()?
            .logical_path
            .as_deref()
    }

    /// Derives the generation-wide aggregates once every file and symbol,
    /// with its degrees, is recorded, and freezes every map.
    /// `dependency_edges` are the `calls`/`uses` edges' endpoints.
    pub(super) fn finish(
        self,
        generation: GraphGenerationId,
        layer: Option<CatalogLayerV1>,
        imports: Vec<CodeIndexImportEvidenceV1>,
        dependency_edge_counts: BTreeMap<(String, String), u64>,
        dependency_edges: u64,
    ) -> InteractiveCatalog {
        let mut files_by_language = BTreeMap::new();
        for file in self.files.values() {
            if let Some(language) = &file.language {
                *files_by_language
                    .entry(language.as_str().to_owned())
                    .or_default() += 1;
            }
        }
        let semantic_edges = self.symbols.values().map(|symbol| symbol.outgoing).sum();
        let files: SortedMap<_, _> = self.files.into();
        let symbols: SortedMap<_, _> = self.symbols.into();
        let source_order = source_order_indices(&symbols);
        let symbols_by_logical_path: SortedMap<_, _> = self.symbols_by_logical_path.into();
        let dependency_edge_counts: SortedMap<_, _> = dependency_edge_counts.into();
        let file_dependencies =
            fold_file_dependencies(&dependency_edge_counts, &files, dependency_edges);
        InteractiveCatalog {
            generation,
            layer,
            symbols,
            source_order,
            by_qualified_name: freeze_ids(self.by_qualified_name),
            by_simple_name: freeze_ids(self.by_simple_name),
            by_file: freeze_ids(self.by_file),
            by_logical_path: self.by_logical_path.into(),
            files,
            imports,
            unresolved_call_sources: freeze_ids(self.unresolved_call_sources),
            unresolved_sources_by_entity: self.unresolved_sources_by_entity.into(),
            symbols_by_kind: self.symbols_by_kind.into(),
            files_by_language: files_by_language.into(),
            largest_files: rank_largest_files(&symbols_by_logical_path),
            symbols_by_logical_path,
            semantic_edges,
            dependency_edge_counts,
            file_dependencies,
        }
    }

    pub(super) fn insert(&mut self, occurrence: SymbolOccurrenceId, record: CatalogSymbol) {
        // Four slots per member cover the initial allocation and later doubling.
        let slot = occurrence
            .as_str()
            .len()
            .saturating_add(4 * size_of::<SymbolOccurrenceId>());
        let mut heap = occurrence
            .as_str()
            .len()
            .saturating_add(record.binding.as_ref().map_or(0, binding_heap_bytes))
            .saturating_add(record.metadata.as_ref().map_or(0, symbol_heap_bytes))
            .saturating_add(vec_bytes(
                &record.unresolved_calls,
                record.unresolved_calls.capacity(),
                unresolved_heap_bytes,
            ));
        for reference in record.unresolved_call_sites() {
            let callee = unresolved_callee_name(&reference.reference_name);
            if !self.unresolved_call_sources.contains_key(callee) {
                heap = heap.saturating_add(callee.len());
            }
            let sources = self
                .unresolved_call_sources
                .entry(callee.to_owned())
                .or_default();
            if sources.last() != Some(&occurrence) {
                sources.push(occurrence.clone());
                heap = heap.saturating_add(slot);
            }
        }
        if let Some(metadata) = &record.metadata {
            if !self.symbols_by_kind.contains_key(&metadata.kind) {
                heap = heap.saturating_add(metadata.kind.len());
            }
            *self
                .symbols_by_kind
                .entry(metadata.kind.clone())
                .or_default() += 1;
            if !self
                .by_qualified_name
                .contains_key(&metadata.qualified_name)
            {
                heap = heap.saturating_add(metadata.qualified_name.len());
            }
            self.by_qualified_name
                .entry(metadata.qualified_name.clone())
                .or_default()
                .push(occurrence.clone());
            let simple_name = derived_simple_name(&metadata.qualified_name);
            if !self.by_simple_name.contains_key(&simple_name) {
                heap = heap.saturating_add(simple_name.len());
            }
            self.by_simple_name
                .entry(simple_name)
                .or_default()
                .push(occurrence.clone());
            heap = heap.saturating_add(slot.saturating_mul(2));
        }
        if let Some(binding) = &record.binding {
            if let Some(path) = &binding.logical_path {
                if !self.symbols_by_logical_path.contains_key(path) {
                    heap = heap.saturating_add(path.len());
                }
                *self
                    .symbols_by_logical_path
                    .entry(path.clone())
                    .or_default() += 1;
            }
            if !self.by_file.contains_key(&binding.file) {
                heap = heap.saturating_add(binding.file.as_str().len());
            }
            self.by_file
                .entry(binding.file.clone())
                .or_default()
                .push(occurrence.clone());
            heap = heap.saturating_add(slot);
        }
        self.symbols.insert(occurrence, record);
        self.heap = self.heap.saturating_add(heap);
    }
}

impl InteractiveCatalog {
    /// Bytes the catalog holds: every entry slice and the strings, lists,
    /// and records each entry owns, and the shared dependency adjacency.
    pub(in crate::graph_projection) fn retained_bytes(&self) -> u64 {
        let id = |id: &SymbolOccurrenceId| id.as_str().len();
        let ids = |ids: &SymbolIds| {
            ids.iter().fold(
                ids.len().saturating_mul(size_of::<SymbolOccurrenceId>()),
                |bytes, occurrence| bytes.saturating_add(id(occurrence)),
            )
        };
        let symbol = |occurrence: &SymbolOccurrenceId, symbol: &CatalogSymbol| {
            id(occurrence)
                .saturating_add(symbol.binding.as_ref().map_or(0, binding_heap_bytes))
                .saturating_add(symbol.metadata.as_ref().map_or(0, symbol_heap_bytes))
                .saturating_add(vec_bytes(
                    &symbol.unresolved_calls,
                    symbol.unresolved_calls.capacity(),
                    unresolved_heap_bytes,
                ))
        };
        let named_ids = |name: &String, list: &SymbolIds| name.capacity().saturating_add(ids(list));
        let counted = |name: &String, _: &u64| name.capacity();
        let adjacency = &self.file_dependencies.adjacency;
        let adjacency_bytes = adjacency.iter().fold(
            ARC_HEADER_BYTES
                .saturating_add(size_of::<HashMap<String, HashSet<String>>>())
                .saturating_add(hash_table_bytes::<(String, HashSet<String>)>(
                    adjacency.capacity(),
                )),
            |bytes, (path, dependencies)| {
                dependencies.iter().fold(
                    bytes
                        .saturating_add(path.capacity())
                        .saturating_add(hash_table_bytes::<String>(dependencies.capacity())),
                    |bytes, dependency| bytes.saturating_add(dependency.capacity()),
                )
            },
        );
        let bytes = ARC_HEADER_BYTES
            .saturating_add(size_of::<Self>())
            .saturating_add(self.generation.as_str().len())
            .saturating_add(
                self.layer
                    .as_ref()
                    .map_or(0, CatalogLayerV1::retained_bytes),
            )
            .saturating_add(self.symbols.bytes(symbol))
            .saturating_add(self.source_order.len().saturating_mul(size_of::<usize>()))
            .saturating_add(self.by_qualified_name.bytes(named_ids))
            .saturating_add(self.by_simple_name.bytes(named_ids))
            .saturating_add(self.unresolved_call_sources.bytes(named_ids))
            .saturating_add(
                self.unresolved_sources_by_entity
                    .bytes(|entity, occurrence| {
                        entity.as_str().len().saturating_add(id(occurrence))
                    }),
            )
            .saturating_add(
                self.by_file
                    .bytes(|file, list| file.as_str().len().saturating_add(ids(list))),
            )
            .saturating_add(
                self.by_logical_path
                    .bytes(|path, file| path.capacity().saturating_add(file.as_str().len())),
            )
            .saturating_add(self.files.bytes(|id, file| {
                id.as_str()
                    .len()
                    .saturating_add(snapshot_file_heap_bytes(file))
            }))
            .saturating_add(vec_bytes(
                &self.imports,
                self.imports.capacity(),
                import_heap_bytes,
            ))
            .saturating_add(self.symbols_by_kind.bytes(counted))
            .saturating_add(self.files_by_language.bytes(counted))
            .saturating_add(self.symbols_by_logical_path.bytes(counted))
            .saturating_add(
                self.dependency_edge_counts
                    .bytes(|(source, target), _| source.capacity() + target.capacity()),
            )
            .saturating_add(vec_bytes(
                &self.largest_files,
                self.largest_files.capacity(),
                |file| file.logical_path.capacity(),
            ))
            .saturating_add(adjacency_bytes);
        u64::try_from(bytes).unwrap_or(u64::MAX)
    }

    pub(super) fn symbol_summary(
        occurrence: &SymbolOccurrenceId,
        record: &CatalogSymbol,
    ) -> CodeGraphSymbolSummaryV1 {
        CodeGraphSymbolSummaryV1 {
            occurrence: occurrence.clone(),
            binding: record.binding.clone(),
            metadata: record.metadata.clone(),
        }
    }

    pub(super) fn summary(
        &self,
        occurrence: &SymbolOccurrenceId,
    ) -> Option<CodeGraphSymbolSummaryV1> {
        self.symbols
            .get(occurrence)
            .map(|record| Self::symbol_summary(occurrence, record))
    }

    /// The logical path a `calls`/`uses` endpoint is bound to.
    pub(super) fn bound_logical_path(&self, occurrence: &SymbolOccurrenceId) -> Option<&str> {
        self.symbols
            .get(occurrence)?
            .binding
            .as_ref()?
            .logical_path
            .as_deref()
    }
}

pub(super) fn binding_heap_bytes(binding: &CodeGraphSymbolBindingV1) -> usize {
    binding
        .file
        .as_str()
        .len()
        .saturating_add(binding.logical_path.as_ref().map_or(0, String::capacity))
        .saturating_add(opt(binding.chunk.as_ref().map(|chunk| chunk.as_str())))
        .saturating_add(binding.language_descriptor_revision.as_str().len())
}

/// Search ranking key: logical path, then start line.
pub(super) fn source_key(symbol: &CatalogSymbol) -> (Option<&str>, Option<u32>) {
    (
        symbol
            .binding
            .as_ref()
            .and_then(|binding| binding.logical_path.as_deref()),
        symbol.metadata.as_ref().map(|metadata| metadata.start_line),
    )
}

/// Positions in `symbols` in the order [`super::CodeGraphInteractiveReader::search_symbols`]
/// serves hits.
pub(super) fn source_order_indices(
    symbols: &SortedMap<SymbolOccurrenceId, CatalogSymbol>,
) -> Box<[usize]> {
    let mut order: Vec<usize> = (0..symbols.len()).collect();
    order.sort_unstable_by(|&left, &right| {
        match (symbols.get_index(left), symbols.get_index(right)) {
            (Some((left_id, left_symbol)), Some((right_id, right_symbol))) => {
                source_key(left_symbol)
                    .cmp(&source_key(right_symbol))
                    .then_with(|| left_id.cmp(right_id))
            }
            _ => left.cmp(&right),
        }
    });
    order.into_boxed_slice()
}

/// Lowercased trailing path segment of a qualified name.
pub(super) fn derived_simple_name(qualified_name: &str) -> String {
    let tail = qualified_name.rsplit("::").next().unwrap_or(qualified_name);
    let tail = tail.rsplit('.').next().unwrap_or(tail);
    tail.to_lowercase()
}

/// The callee name an unresolved call could bind: the member of a dotted
/// receiver call (without turbofish), otherwise the last path segment.
pub(super) fn unresolved_callee_name(reference_name: &str) -> &str {
    match reference_name.rsplit_once('.') {
        Some((_, member)) => member.split("::").next().unwrap_or(member),
        None => reference_name.rsplit("::").next().unwrap_or(reference_name),
    }
}
