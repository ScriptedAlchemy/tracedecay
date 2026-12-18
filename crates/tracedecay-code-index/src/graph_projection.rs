//! Durable code-graph projection over the opaque graph database boundary.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;
#[cfg(any(feature = "test-helpers", feature = "eval-helpers"))]
use std::sync::RwLock;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracedecay_contracts::CancellationSignal;
use tracedecay_domain::{
    CanonicalRelationEdgeV1, CodeGenerationId, CodeSearchChunkId, CodeSearchChunkV1,
    EdgeAuthorityV1, FileOccurrenceId, LanguageDescriptorRevision, RelationEdgeKindV1,
    RepositoryId, SourceFreshness, SourceSpan, SymbolOccurrenceId, canonical_sha256,
};
use tracedecay_graph_db::{
    GraphCancellation, GraphConflictContextV1, GraphDbError, GraphEntity, GraphEntityId,
    GraphEntityRef, GraphGenerationId, GraphGenerationManifest, GraphGenerationManifestIdentity,
    GraphIdempotencyKey, GraphLabel, GraphNamespace, GraphProjectionId, GraphProjectionIdentity,
    GraphProjectorRevision, GraphProperty, GraphPropertyName, GraphRelation, GraphRelationId,
    GraphRelationKind, GraphServingEnginePin, GraphWatermark, MAX_VERIFIED_GENERATION_RELATIONS,
    NeverCancelled, SourceGeneration, VerifiedGraphSnapshot,
};
use tracedecay_runtime_core::resident_memory::ProcessResidentMemoryV1;

mod builder;
mod interactive;
mod layered;
mod reader;
mod schema;
mod traversal;
mod warm_clock;

pub use self::builder::build_sealed_code_graph_rows;
pub(crate) use self::builder::{
    CodeGraphRowSampleV1, CodeGraphSampleFileV1, code_graph_symbol_bindings,
    emit_persisted_code_graph_page, sample_code_graph_rows, unresolved_call_limitations,
};
use self::builder::{ProductionCodeGraphInputs, build_projection};
use self::interactive::{CatalogResidency, InteractiveCatalogCache};
pub use self::interactive::{
    CodeGraphCatalogReleaseV1, CodeGraphCensusV1, CodeGraphDegreeRankingV1,
    CodeGraphEdgeKindCountsV1, CodeGraphFileDependenciesV1, CodeGraphFileSymbolCountV1,
    CodeGraphImpactBatchV1, CodeGraphImpactedSymbolV1, CodeGraphInteractiveReader,
    CodeGraphPathSearchV1, CodeGraphRankedNeighborsV1, CodeGraphRankedSymbolV1,
    CodeGraphReadCostMeter, CodeGraphRelationKeyV1, CodeGraphRelationKeysV1,
    CodeGraphSemanticEdgeV1, CodeGraphSymbolDegreesV1, CodeGraphSymbolPageV1,
    CodeGraphSymbolPredicate, CodeGraphSymbolRefV1, CodeGraphSymbolSearchPageV1,
    CodeGraphSymbolSummaryV1, CodeGraphUnresolvedCallSitesV1, InteractiveCatalogReaderLeaseV1,
    UnresolvedCallerGapsV1,
};
pub use self::layered::{
    CodeGraphLayeredBuildV1, CodeGraphLayeredDeclineV1, CodeGraphLayeredReportV1,
    build_layered_code_graph_rows,
};
use self::schema::{
    SYMBOL_LABEL, SYMBOL_RECORD_PROPERTY, deserialize_property, has_label, record_property,
    serialize, stable_identity,
};
use self::traversal::{FrontierPath, admit_frontier_path, best_frontier_path, compare_paths};
use self::warm_clock::{WarmClock, WarmOwner};
use crate::chunks::CodeIndexUnresolvedReferenceV1;
use crate::lineage::LineageSymbolRecordV1;

#[cfg(any(feature = "test-helpers", feature = "eval-helpers"))]
const CODE_NAMESPACE: &str = "code-graph";
const CODE_PROJECTION: &str = "code-generation";
const CURRENT_GENERATION_ENTITY: &str = "code-current-generation";
const CURRENT_GENERATION_PROPERTY: &str = "current-generation";
const PROJECTION_NODE_COUNT_PROPERTY: &str = "projection-node-count";
const EDGE_RECORD_PROPERTY: &str = "edge-record";
const FILE_SYMBOL_EDGE_KIND: &str = "CodeFileContainsSymbol";
/// Starts per adjacency fan-out batch; the store bounds one batch's starts.
const ADJACENCY_SEED_CHUNK: usize = 4_096;
/// Names the shape of the rows this projector emits for one sealed code
/// generation; the graph generation id is derived from it, so a revision
/// bump seals a new graph generation from the same code generation rather
/// than mixing row shapes under one identity. v6 stopped projecting one
/// `CodeChunk` entity and one `CodeChunkDescribesSymbol` relation per chunk
/// and stores record payloads as JSON strings instead of byte properties.
/// v7 carries unresolved receiver-call limitations on each source symbol. v8
/// widens those limitations to bare TypeScript calls whose import the seal
/// could not bind to project code. v9 names each source relation for its edge
/// kind, so adjacency filters kinds without decoding the edge. v10 stores each
/// code edge as one relation from its source symbol to its target symbol that
/// carries the edge record, instead of an edge entity between two relations,
/// and stores every record as compact text (`schema::compact_record`). v11
/// names a symbol record's occurrence once, through its metadata when present.
/// v12 stores oversized records as bounded DEFLATE bytes, preserving every field.
/// v13 projects callable values separately from invocation edges.
/// v14 records whether source redaction could have hidden uses.
pub const CODE_GRAPH_PROJECTOR_REVISION: &str = "code-graph-projector.v14";

/// Resident graph data a read actually needs before opening its reader.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CodeGraphReadinessRequirement {
    /// Occurrence-seeded point reads do not consult the interactive catalog.
    Engine,
    /// Name, file, and census reads need the engine and interactive catalog.
    Catalog,
}

/// Every semantic edge kind, at its [`relation_edge_kind_index`].
const RELATION_EDGE_KINDS: [RelationEdgeKindV1; 10] = [
    RelationEdgeKindV1::Calls,
    RelationEdgeKindV1::Uses,
    RelationEdgeKindV1::TypeOf,
    RelationEdgeKindV1::Contains,
    RelationEdgeKindV1::Implements,
    RelationEdgeKindV1::Extends,
    RelationEdgeKindV1::Annotates,
    RelationEdgeKindV1::Returns,
    RelationEdgeKindV1::Receives,
    RelationEdgeKindV1::ValueUse,
];

/// Adding an edge kind fails this exhaustive match until the kind is listed
/// in [`RELATION_EDGE_KINDS`] at the index given here.
const fn relation_edge_kind_index(kind: RelationEdgeKindV1) -> usize {
    match kind {
        RelationEdgeKindV1::Calls => 0,
        RelationEdgeKindV1::Uses => 1,
        RelationEdgeKindV1::TypeOf => 2,
        RelationEdgeKindV1::Contains => 3,
        RelationEdgeKindV1::Implements => 4,
        RelationEdgeKindV1::Extends => 5,
        RelationEdgeKindV1::Annotates => 6,
        RelationEdgeKindV1::Returns => 7,
        RelationEdgeKindV1::Receives => 8,
        RelationEdgeKindV1::ValueUse => 9,
    }
}

const _: () = {
    let mut index = 0;
    while index < RELATION_EDGE_KINDS.len() {
        assert!(relation_edge_kind_index(RELATION_EDGE_KINDS[index]) == index);
        index += 1;
    }
};

/// The relation kind of a code edge row, from its source symbol to its
/// target symbol: one per edge kind, so a fan-out names the kinds it admits.
fn code_edge_kind(kind: RelationEdgeKindV1) -> &'static str {
    match kind {
        RelationEdgeKindV1::Calls => "CodeEdge.calls",
        RelationEdgeKindV1::Uses => "CodeEdge.uses",
        RelationEdgeKindV1::TypeOf => "CodeEdge.type_of",
        RelationEdgeKindV1::Contains => "CodeEdge.contains",
        RelationEdgeKindV1::Implements => "CodeEdge.implements",
        RelationEdgeKindV1::Extends => "CodeEdge.extends",
        RelationEdgeKindV1::Annotates => "CodeEdge.annotates",
        RelationEdgeKindV1::Returns => "CodeEdge.returns",
        RelationEdgeKindV1::Receives => "CodeEdge.receives",
        RelationEdgeKindV1::ValueUse => "CodeEdge.value_use",
    }
}

/// The edge kind a code edge relation kind names, or `None` for any other
/// relation.
fn code_edge_kind_edge(relation_kind: &str) -> Option<RelationEdgeKindV1> {
    RELATION_EDGE_KINDS
        .into_iter()
        .find(|kind| code_edge_kind(*kind) == relation_kind)
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum CodeGraphProjectionError {
    #[error("code graph contract violation: {0}")]
    Contract(String),
    #[error("code graph generation does not match")]
    GenerationMismatch,
    #[error("code graph operation cancelled")]
    Cancelled,
    #[error("code graph {budget} budget exhausted (limit {limit})")]
    BudgetExhausted { budget: String, limit: u64 },
    #[error("code graph operation deadline exceeded")]
    DeadlineExceeded,
    #[error("code graph database conflict {context}")]
    Conflict { context: GraphConflictContextV1 },
    #[error(
        "code graph projection `{namespace}/{projection}` is quarantined after recovery mismatch: {message}"
    )]
    ProjectionMismatch {
        namespace: String,
        projection: String,
        message: String,
    },
    #[error(
        "code graph generation `{namespace}/{projection}/{generation}` is quarantined after recovery mismatch: {message}"
    )]
    RecoveredGenerationMismatch {
        namespace: String,
        projection: String,
        generation: String,
        message: String,
    },
    #[error("code graph database reset required: {0}")]
    ResetRequired(String),
    #[error("code graph database is corrupt: {0}")]
    Corrupt(String),
    #[error("code graph database is unavailable: {0}")]
    Unavailable(String),
    #[error("code graph database durability is uncertain: {0}")]
    DurabilityUncertain(String),
    #[error("code graph database is closed")]
    Closed,
}

/// Why a sealed generation's graph rows could not be built: its segments did
/// not decode into a readable generation, or the rows it decoded did not
/// project.
#[derive(Debug, Error)]
pub enum SealedCodeGraphRowsError {
    #[error(transparent)]
    Source(#[from] crate::production::CodeIndexProductionErrorV1),
    #[error(transparent)]
    Projection(#[from] CodeGraphProjectionError),
}

impl From<GraphDbError> for SealedCodeGraphRowsError {
    fn from(error: GraphDbError) -> Self {
        Self::Projection(error.into())
    }
}

impl From<GraphDbError> for CodeGraphProjectionError {
    fn from(error: GraphDbError) -> Self {
        match error {
            GraphDbError::Cancelled => Self::Cancelled,
            GraphDbError::InvalidRequest { message } => Self::Contract(message),
            GraphDbError::Conflict { context } => Self::Conflict { context },
            GraphDbError::BudgetExhausted { kind, limit } => Self::BudgetExhausted {
                budget: kind.as_str().to_owned(),
                limit,
            },
            GraphDbError::DeadlineExceeded => Self::DeadlineExceeded,
            GraphDbError::ProjectionMismatch {
                namespace,
                projection,
                message,
            } => Self::ProjectionMismatch {
                namespace,
                projection,
                message,
            },
            GraphDbError::GenerationMismatch {
                namespace,
                projection,
                generation,
                message,
            } => Self::RecoveredGenerationMismatch {
                namespace,
                projection,
                generation,
                message,
            },
            GraphDbError::ResetRequired { message } => Self::ResetRequired(message),
            error @ GraphDbError::FormatSuperseded { .. } => Self::ResetRequired(error.to_string()),
            GraphDbError::Corrupt { message } => Self::Corrupt(message),
            GraphDbError::Unavailable { message }
            | GraphDbError::SealedStoreImmutable { message } => Self::Unavailable(message),
            error @ (GraphDbError::SealedRevisionIncompatible { .. }
            | GraphDbError::SealSuperseded) => Self::Unavailable(error.to_string()),
            GraphDbError::DurabilityUncertain { message } => Self::DurabilityUncertain(message),
            GraphDbError::Closed => Self::Closed,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct CodeGraphSymbolBindingV1 {
    /// Redaction may have removed references from this file. Positive
    /// relationships remain usable, but absent uses are inconclusive.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub source_redacted: bool,
    pub file: FileOccurrenceId,
    pub logical_path: Option<String>,
    pub source_span: Option<SourceSpan>,
    pub chunk: Option<CodeSearchChunkId>,
    pub language_descriptor_revision: LanguageDescriptorRevision,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(try_from = "StoredSymbolRecordV1", into = "StoredSymbolRecordV1")]
struct SymbolRecordV1 {
    occurrence: SymbolOccurrenceId,
    binding: Option<CodeGraphSymbolBindingV1>,
    metadata: Option<LineageSymbolRecordV1>,
    unresolved_calls: Vec<CodeIndexUnresolvedReferenceV1>,
}

/// A stored symbol record names its occurrence once: metadata carries it
/// when present, and the top-level field only spells it otherwise.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredSymbolRecordV1 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    occurrence: Option<SymbolOccurrenceId>,
    binding: Option<CodeGraphSymbolBindingV1>,
    metadata: Option<LineageSymbolRecordV1>,
    unresolved_calls: Vec<CodeIndexUnresolvedReferenceV1>,
}

impl From<SymbolRecordV1> for StoredSymbolRecordV1 {
    fn from(record: SymbolRecordV1) -> Self {
        Self {
            occurrence: record.metadata.is_none().then_some(record.occurrence),
            binding: record.binding,
            metadata: record.metadata,
            unresolved_calls: record.unresolved_calls,
        }
    }
}

impl TryFrom<StoredSymbolRecordV1> for SymbolRecordV1 {
    type Error = &'static str;

    fn try_from(stored: StoredSymbolRecordV1) -> Result<Self, Self::Error> {
        let occurrence = match (stored.occurrence, &stored.metadata) {
            (Some(occurrence), None) => occurrence,
            (None, Some(metadata)) => metadata.occurrence.clone(),
            (Some(_), Some(_)) => return Err("symbol record names its occurrence twice"),
            (None, None) => return Err("symbol record names no occurrence"),
        };
        Ok(Self {
            occurrence,
            binding: stored.binding,
            metadata: stored.metadata,
            unresolved_calls: stored.unresolved_calls,
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphPathCandidateV1 {
    pub target: SymbolOccurrenceId,
    pub binding: CodeGraphSymbolBindingV1,
    pub path: Vec<CanonicalRelationEdgeV1>,
    pub weakest_authority: EdgeAuthorityV1,
    pub score_micros: u64,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct CodeGraphTraversalCoverageV1 {
    pub examined: u64,
    pub eligible: u64,
    pub excluded: u64,
    pub unknown: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeGraphTraversalBatchV1 {
    pub candidates: Vec<CodeGraphPathCandidateV1>,
    pub coverage: CodeGraphTraversalCoverageV1,
}

#[derive(Clone)]
pub struct CodeGraphProjectionStore {
    snapshot: Arc<VerifiedGraphSnapshot>,
    projection: GraphProjectionIdentity,
    generation: CodeGenerationId,
    /// Generation-pinned name/kind catalog state and its single build gate.
    /// The state lock is never held across the projection scan, so
    /// occurrence-seeded reads remain independent while catalog warming runs.
    interactive_catalog: Arc<InteractiveCatalogCache>,
    /// Keeps this generation's graph engine resident once
    /// [`Self::warm_serving_engine`] opened it, until
    /// [`Self::release_serving_engine`] gives it back.
    serving_engine: Arc<Mutex<Option<GraphServingEnginePin>>>,
    /// Set once the engine was released; the next read that finds it cold
    /// re-warms it in the background instead of waiting on activation, which
    /// already ran for this generation.
    released: Arc<AtomicBool>,
    /// Why the last background re-warm failed, answered to readers until a
    /// later re-warm succeeds.
    rewarm_failure: Arc<Mutex<Option<String>>>,
    /// Measured warm-ups of the engine and catalog, and the signal their
    /// re-warms settle on.
    warm_clock: Arc<WarmClock>,
}

/// A read's budget ran out while a released engine or catalog was still
/// warming again; `retry_after` is the measured warm-up it still needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CodeGraphRewarmPendingV1 {
    pub retry_after: Duration,
}

/// Whether the resident state an activated store's reads need is in place.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CodeGraphServingWarmthV1 {
    Warm,
    /// Reads answer the typed warming state for this reason until the
    /// engine or catalog is resident again.
    Warming(String),
    /// Catalog reads fail with this error for the store's lifetime.
    Failed(String),
}

/// Outcome of [`CodeGraphProjectionStore::release_serving_engine`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeGraphEngineReleaseV1 {
    /// The engine was closed; it had reported `bytes` while resident.
    Released { bytes: Option<u64> },
    /// A reader holds the engine; it stays pinned and serving.
    Busy,
    /// No engine was pinned.
    NotPinned,
}

impl fmt::Debug for CodeGraphProjectionStore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CodeGraphProjectionStore")
            .finish_non_exhaustive()
    }
}

impl CodeGraphProjectionStore {
    pub fn from_verified_snapshot(
        snapshot: VerifiedGraphSnapshot,
        generation: CodeGenerationId,
    ) -> Result<Self, CodeGraphProjectionError> {
        Self::open(snapshot, generation, None)
    }

    /// A store whose interactive catalog builds reserve what they hold from
    /// `memory` while they run, and stop with a typed resident-memory
    /// refusal instead of growing past it.
    pub fn from_verified_snapshot_charged(
        snapshot: VerifiedGraphSnapshot,
        generation: CodeGenerationId,
        memory: Arc<ProcessResidentMemoryV1>,
    ) -> Result<Self, CodeGraphProjectionError> {
        Self::open(snapshot, generation, Some(memory))
    }

    fn open(
        snapshot: VerifiedGraphSnapshot,
        generation: CodeGenerationId,
        memory: Option<Arc<ProcessResidentMemoryV1>>,
    ) -> Result<Self, CodeGraphProjectionError> {
        let projection = snapshot.projection().clone();
        let expected = code_graph_generation_id(
            &generation,
            &GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())?,
        )?;
        if snapshot.generation() != &expected {
            return Err(CodeGraphProjectionError::GenerationMismatch);
        }
        let warm_clock = Arc::new(WarmClock::default());
        Ok(Self {
            snapshot: Arc::new(snapshot),
            projection,
            generation,
            interactive_catalog: Arc::new(InteractiveCatalogCache::new(
                Arc::clone(&warm_clock),
                memory,
            )),
            serving_engine: Arc::new(Mutex::new(None)),
            released: Arc::new(AtomicBool::new(false)),
            rewarm_failure: Arc::new(Mutex::new(None)),
            warm_clock,
        })
    }

    /// Opens this generation's graph engine once and keeps it resident until
    /// it is released. Corpus-sized on a cold engine, so background
    /// activation calls it before the store serves; readers never pay it.
    #[tracing::instrument(
        name = "code_graph.store.warm_serving_engine",
        level = "trace",
        skip_all
    )]
    pub fn warm_serving_engine(&self) -> Result<(), CodeGraphProjectionError> {
        let mut pin = self
            .serving_engine
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if pin.is_none() {
            self.warm_clock.begin(WarmOwner::Engine);
            let pinned = self.snapshot.pin_serving_engine();
            self.warm_clock.settle(WarmOwner::Engine, pinned.is_ok());
            *pin = Some(pinned?);
        }
        Ok(())
    }

    /// Bytes the pinned engine reports holding, or `None` when none is pinned.
    pub fn serving_engine_bytes(&self) -> Result<Option<u64>, CodeGraphProjectionError> {
        let pinned = self
            .serving_engine
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .is_some();
        if !pinned {
            return Ok(None);
        }
        Ok(self.snapshot.resident_serving_engine_bytes()?)
    }

    /// Bytes the interactive catalog holds, or `None` when none is ready.
    pub fn interactive_catalog_bytes(&self) -> Option<u64> {
        self.interactive_catalog.ready_bytes()
    }

    /// Drop a ready interactive catalog; the next catalog read rebuilds it
    /// from the durable projection in the background.
    pub fn release_interactive_catalog(&self) -> CodeGraphCatalogReleaseV1 {
        self.interactive_catalog.release()
    }

    /// Run `release` once, when the last live graph reader on this store
    /// drops, on the thread that drops it. `false` when no reader is live.
    pub fn park_release_after_reads_drain(&self, release: Arc<dyn Fn() + Send + Sync>) -> bool {
        self.interactive_catalog
            .park_release_after_reads_drain(release)
    }

    /// What a graph read would find right now: warm, or the warming state it
    /// would answer because the engine or the catalog is not resident.
    pub fn serving_warmth(&self) -> Result<CodeGraphServingWarmthV1, CodeGraphProjectionError> {
        if self.snapshot.serving_engine_resident()? {
            return self.interactive_catalog.warmth();
        }
        if !self.released.load(AtomicOrdering::Acquire) {
            return Ok(CodeGraphServingWarmthV1::Warming(
                "code graph engine is warming in the background".to_owned(),
            ));
        }
        let failure = self
            .rewarm_failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        Ok(CodeGraphServingWarmthV1::Warming(
            match (failure, self.warm_clock.engine_rewarming()) {
                (_, true) => "code graph engine is re-warming in the background".to_owned(),
                (Some(failure), false) => {
                    format!(
                        "code graph engine re-warm failed; the next graph read retries it: {failure}"
                    )
                }
                (None, false) => {
                    "code graph engine was released for memory; the next graph read re-warms it"
                        .to_owned()
                }
            },
        ))
    }

    /// Unpin the engine and close it if no reader holds it. The durable
    /// graph and its verified head stay; the next read re-warms the engine in
    /// the background and answers the typed warming state meanwhile.
    pub fn release_serving_engine(
        &self,
    ) -> Result<CodeGraphEngineReleaseV1, CodeGraphProjectionError> {
        let mut slot = self
            .serving_engine
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if slot.is_some() && self.interactive_catalog.engine_held() {
            return Ok(CodeGraphEngineReleaseV1::Busy);
        }
        let Some(pin) = slot.take() else {
            return Ok(CodeGraphEngineReleaseV1::NotPinned);
        };
        let bytes = self.snapshot.resident_serving_engine_bytes()?;
        drop(pin);
        if self.snapshot.release_serving_engine_when_idle()? {
            self.released.store(true, AtomicOrdering::Release);
            return Ok(CodeGraphEngineReleaseV1::Released { bytes });
        }
        // Still open under a reader, so re-pinning costs no open.
        *slot = Some(self.snapshot.pin_serving_engine()?);
        Ok(CodeGraphEngineReleaseV1::Busy)
    }

    /// Readers are latency bounded: a cold engine is warmed in background
    /// activation, so a read that arrives first gets the typed warming
    /// answer instead of waiting on the open.
    fn require_resident_engine(&self) -> Result<(), CodeGraphProjectionError> {
        if self.snapshot.serving_engine_resident()? {
            return Ok(());
        }
        if !self.released.load(AtomicOrdering::Acquire) {
            return Err(CodeGraphProjectionError::Unavailable(
                "code graph engine is warming in the background".to_owned(),
            ));
        }
        let failure = self
            .rewarm_failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        self.rewarm_in_background();
        Err(CodeGraphProjectionError::Unavailable(match failure {
            Some(failure) => format!("code graph engine re-warm failed and is retrying: {failure}"),
            None => "code graph engine was released and is re-warming in the background".to_owned(),
        }))
    }

    fn rewarm_in_background(&self) {
        if !self.warm_clock.begin_engine_rewarm() {
            return;
        }
        let store = self.clone();
        let spawned = std::thread::Builder::new()
            .name("code-graph-rewarm".to_owned())
            .spawn(move || {
                let failure = store
                    .warm_serving_engine()
                    .err()
                    .map(|error| error.to_string());
                if failure.is_none() {
                    store.released.store(false, AtomicOrdering::Release);
                    // A catalog released beside the engine re-warms now, not
                    // on the read after the engine is back.
                    if let Ok(reader) = store.interactive_reader_with_cancellation(
                        &store.generation,
                        Arc::new(NeverCancelled),
                    ) {
                        reader.rewarm_released_catalog();
                    }
                }
                *store
                    .rewarm_failure
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner) = failure;
                store.warm_clock.end_engine_rewarm();
            });
        if let Err(error) = spawned {
            *self
                .rewarm_failure
                .lock()
                .unwrap_or_else(PoisonError::into_inner) = Some(error.to_string());
            self.warm_clock.end_engine_rewarm();
        }
    }

    /// Starts a released engine's background re-warm and runs `while_held`
    /// once the engine is back, while the re-warm is held before it records
    /// its outcome and stops re-warming.
    #[cfg(feature = "test-helpers")]
    pub fn with_rewarm_held_before_completion_for_test<R>(
        &self,
        while_held: impl FnOnce() -> R,
    ) -> R {
        let completion = self
            .rewarm_failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        self.rewarm_in_background();
        let deadline = Instant::now() + Duration::from_secs(30);
        while self.released.load(AtomicOrdering::Acquire) {
            assert!(
                Instant::now() < deadline,
                "the held re-warm never brought the engine back"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        let held = while_held();
        drop(completion);
        held
    }

    /// Waits up to `budget` for a released engine or catalog to warm again,
    /// starting its re-warm, so a read admitted during a re-warm that
    /// finishes within its budget is served instead of refused. Returns at
    /// once when nothing released is warming; the reader then answers the
    /// store's state as before.
    pub fn await_rewarm(&self, budget: Duration) -> Result<(), CodeGraphRewarmPendingV1> {
        self.await_rewarm_for(budget, CodeGraphReadinessRequirement::Catalog)
    }

    /// Retain only data already resident at admission. Optional enrichment
    /// must not start or join a re-warm, or contend with an engine transition.
    pub fn try_retain_resident_for(
        &self,
        requirement: CodeGraphReadinessRequirement,
    ) -> Result<Arc<InteractiveCatalogReaderLeaseV1>, CodeGraphProjectionError> {
        let retain = {
            let slot = self.serving_engine.try_lock().map_err(|error| {
                CodeGraphProjectionError::Unavailable(match error {
                    std::sync::TryLockError::WouldBlock => {
                        "code graph engine residency is changing".to_owned()
                    }
                    std::sync::TryLockError::Poisoned(_) => {
                        "code graph engine residency lock is poisoned".to_owned()
                    }
                })
            })?;
            if slot.is_none() {
                return Err(CodeGraphProjectionError::Unavailable(
                    "code graph engine is not resident; optional enrichment uses resident data only. An explicit graph read can warm it".to_owned(),
                ));
            }
            InteractiveCatalogReaderLeaseV1::admit(
                &self.interactive_catalog,
                requirement == CodeGraphReadinessRequirement::Catalog,
            )
        };
        // Drop the engine slot lock before a refusal can drop the lease: the
        // final lease may run the canonical park-release callback.
        if requirement == CodeGraphReadinessRequirement::Catalog {
            self.interactive_catalog.require_resident()?;
        }
        Ok(retain)
    }

    /// Every read holds the engine, and Catalog reads the catalog, before
    /// waiting, so a park release cannot close what the wait saw resident
    /// before the reader opens on it.
    pub fn await_rewarm_and_retain_for(
        &self,
        budget: Duration,
        requirement: CodeGraphReadinessRequirement,
    ) -> Result<Arc<InteractiveCatalogReaderLeaseV1>, CodeGraphRewarmPendingV1> {
        let retain = {
            // `release_serving_engine` checks for holds under this lock, so a
            // release either sees this hold or closed the engine before the
            // wait below looks at it.
            let _slot = self
                .serving_engine
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            InteractiveCatalogReaderLeaseV1::admit(
                &self.interactive_catalog,
                requirement == CodeGraphReadinessRequirement::Catalog,
            )
        };
        self.await_rewarm_for(budget, requirement)?;
        Ok(retain)
    }

    /// Observe the first catalog warm without starting another build.
    /// The background publisher owns the build and signals its settlement
    /// through the same clock as graph reads.
    pub fn await_initial_catalog_warm(
        &self,
        budget: Duration,
    ) -> Result<CodeGraphServingWarmthV1, CodeGraphProjectionError> {
        let started = Instant::now();
        loop {
            let epoch = self.warm_clock.epoch();
            let warmth = self.interactive_catalog.warmth()?;
            let remaining = budget.saturating_sub(started.elapsed());
            if remaining.is_zero()
                || !matches!(warmth, CodeGraphServingWarmthV1::Warming(_))
                || self.interactive_catalog_has_completed_a_warm()
            {
                return Ok(warmth);
            }
            self.warm_clock.wait_past(epoch, remaining);
        }
    }

    /// Waits only for the resident data required by this read.
    pub fn await_rewarm_for(
        &self,
        budget: Duration,
        requirement: CodeGraphReadinessRequirement,
    ) -> Result<(), CodeGraphRewarmPendingV1> {
        let started = Instant::now();
        let mut woke = false;
        loop {
            let epoch = self.warm_clock.epoch();
            let Some(pending) = self.rewarm_in_flight(woke, requirement) else {
                return Ok(());
            };
            let left = budget.saturating_sub(started.elapsed());
            if left.is_zero() {
                return Err(pending);
            }
            self.warm_clock.wait_past(epoch, left);
            woke = true;
        }
    }

    /// The re-warm a read would wait on, started if needed, with the
    /// measured warm-up it still needs; `None` when no released owner is
    /// warming. An engine still cold after a settled warm failed it, which
    /// the reader answers.
    fn rewarm_in_flight(
        &self,
        woke: bool,
        requirement: CodeGraphReadinessRequirement,
    ) -> Option<CodeGraphRewarmPendingV1> {
        let engine = match self.snapshot.serving_engine_resident() {
            Ok(true) => None,
            Ok(false) if woke || !self.released.load(AtomicOrdering::Acquire) => return None,
            Ok(false) => {
                self.rewarm_in_background();
                Some(self.warm_clock.remaining(WarmOwner::Engine))
            }
            Err(_) => return None,
        };
        if requirement == CodeGraphReadinessRequirement::Engine {
            return engine.map(|remaining| CodeGraphRewarmPendingV1 {
                retry_after: remaining.max(Duration::from_millis(1)),
            });
        }
        let catalog = match (self.interactive_catalog.residency(), engine) {
            (CatalogResidency::Resident | CatalogResidency::Unreleased, None) => return None,
            (CatalogResidency::Resident | CatalogResidency::Unreleased, Some(_)) => Duration::ZERO,
            // The engine re-warm starts a released catalog's once it is
            // back, and the same restart covers a background-marked warm
            // whose runner never took the build (a release took the engine
            // it opened its reader on): the read waiting here is what
            // would otherwise find `warming` forever.
            (CatalogResidency::Released | CatalogResidency::OrphanedWarm, None) => {
                self.interactive_reader_with_cancellation(
                    &self.generation,
                    Arc::new(NeverCancelled),
                )
                .ok()?
                .rewarm_released_catalog();
                self.warm_clock.remaining(WarmOwner::Catalog)
            }
            (
                CatalogResidency::Released
                | CatalogResidency::OrphanedWarm
                | CatalogResidency::Rewarming,
                _,
            ) => self.warm_clock.remaining(WarmOwner::Catalog),
        };
        let engine = engine.unwrap_or_default();
        Some(CodeGraphRewarmPendingV1 {
            // A warm running past its last measurement still needs time.
            retry_after: (engine + catalog).max(Duration::from_millis(1)),
        })
    }

    pub fn evidence_reader(
        &self,
        generation: &CodeGenerationId,
        repository_id: Option<RepositoryId>,
        freshness: SourceFreshness,
        cancellation: &CancellationSignal,
    ) -> Result<CodeGraphEvidenceReader, CodeGraphProjectionError> {
        self.evidence_reader_with_cancellation(
            generation,
            repository_id,
            freshness,
            application_cancellation(cancellation),
        )
    }

    pub fn evidence_reader_with_cancellation(
        &self,
        generation: &CodeGenerationId,
        repository_id: Option<RepositoryId>,
        freshness: SourceFreshness,
        cancellation: Arc<dyn GraphCancellation>,
    ) -> Result<CodeGraphEvidenceReader, CodeGraphProjectionError> {
        if generation != &self.generation {
            return Err(CodeGraphProjectionError::GenerationMismatch);
        }
        generation
            .validate()
            .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
        validate_reader_metadata(repository_id.as_ref(), &freshness)?;
        self.require_resident_engine()?;
        let snapshot = Arc::clone(&self.snapshot);
        let current =
            read_current_generation(&snapshot, &self.projection, Arc::clone(&cancellation))?;
        if current.generation != *generation {
            return Err(CodeGraphProjectionError::GenerationMismatch);
        }
        Ok(CodeGraphEvidenceReader {
            generation: generation.clone(),
            repository_id,
            freshness,
            projection: self.projection.clone(),
            snapshot,
            projection_node_count: current.projection_node_count,
            cancellation,
        })
    }

    /// The published generation this store is pinned to.
    pub fn generation(&self) -> &CodeGenerationId {
        &self.generation
    }

    pub fn interactive_reader(
        &self,
        generation: &CodeGenerationId,
        cancellation: &CancellationSignal,
    ) -> Result<CodeGraphInteractiveReader, CodeGraphProjectionError> {
        self.interactive_reader_with_cancellation(
            generation,
            application_cancellation(cancellation),
        )
    }

    pub fn interactive_reader_with_cancellation(
        &self,
        generation: &CodeGenerationId,
        cancellation: Arc<dyn GraphCancellation>,
    ) -> Result<CodeGraphInteractiveReader, CodeGraphProjectionError> {
        if generation != &self.generation {
            return Err(CodeGraphProjectionError::GenerationMismatch);
        }
        generation
            .validate()
            .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
        self.require_resident_engine()?;
        let snapshot = Arc::clone(&self.snapshot);
        let current =
            read_current_generation(&snapshot, &self.projection, Arc::clone(&cancellation))?;
        if current.generation != *generation {
            return Err(CodeGraphProjectionError::GenerationMismatch);
        }
        Ok(CodeGraphInteractiveReader::assemble(
            generation.clone(),
            self.projection.clone(),
            snapshot,
            current.projection_node_count,
            cancellation,
            Arc::clone(&self.interactive_catalog),
        ))
    }
}

/// Mutable in-memory publisher reserved for hermetic tests and evaluations.
/// Persistent daemon publication never uses this type.
#[derive(Clone)]
#[cfg(any(feature = "test-helpers", feature = "eval-helpers"))]
struct InMemoryCodeGraphProjectionBuilder {
    snapshot: Arc<RwLock<Option<Arc<VerifiedGraphSnapshot>>>>,
    projection: GraphProjectionIdentity,
}

#[cfg(any(feature = "test-helpers", feature = "eval-helpers"))]
impl InMemoryCodeGraphProjectionBuilder {
    pub fn memory(cancellation: &CancellationSignal) -> Result<Self, CodeGraphProjectionError> {
        if cancellation.is_cancelled() {
            return Err(CodeGraphProjectionError::Cancelled);
        }
        Ok(Self {
            snapshot: Arc::new(RwLock::new(None)),
            projection: code_graph_projection_identity(default_namespace()?)?,
        })
    }

    #[cfg(feature = "test-helpers")]
    pub fn publish_code_graph(
        &self,
        generation: &CodeGenerationId,
        edges: &[CanonicalRelationEdgeV1],
        chunks: &[Arc<CodeSearchChunkV1>],
        cancellation: &CancellationSignal,
    ) -> Result<GraphWatermark, CodeGraphProjectionError> {
        self.publish_with_cancellation(
            generation,
            edges,
            chunks,
            application_cancellation(cancellation),
        )
    }

    pub fn publish_with_cancellation(
        &self,
        generation: &CodeGenerationId,
        edges: &[CanonicalRelationEdgeV1],
        chunks: &[Arc<CodeSearchChunkV1>],
        cancellation: Arc<dyn GraphCancellation>,
    ) -> Result<GraphWatermark, CodeGraphProjectionError> {
        if cancellation.is_cancelled() {
            return Err(CodeGraphProjectionError::Cancelled);
        }
        let revision = GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())?;
        let manifest = build_code_graph_manifest(
            self.projection.clone(),
            generation,
            edges,
            chunks,
            &revision,
            Arc::clone(&cancellation),
        )?;
        let watermark = manifest.watermark.clone();
        let snapshot = VerifiedGraphSnapshot::memory(manifest, cancellation)?;
        *self.snapshot.write().map_err(|_| {
            CodeGraphProjectionError::Unavailable(
                "code graph verified snapshot lock is poisoned".to_owned(),
            )
        })? = Some(Arc::new(snapshot));
        Ok(watermark)
    }

    /// Publishes a hermetic generation that also carries its file snapshot and
    /// symbol index, so the interactive reader can resolve qualified names and
    /// kinds. [`Self::publish_with_cancellation`] publishes edges and chunks
    /// alone, which leaves every symbol without metadata and therefore
    /// unresolvable by name, the shape integration fixtures need.
    #[cfg(feature = "test-helpers")]
    pub fn publish_indexed_with_cancellation(
        &self,
        generation: &CodeGenerationId,
        edges: &[CanonicalRelationEdgeV1],
        chunks: &[Arc<CodeSearchChunkV1>],
        files: &[tracedecay_domain::SanitizedCodeFileV1],
        symbols: &crate::lineage::GenerationSymbolIndexV1,
        cancellation: Arc<dyn GraphCancellation>,
    ) -> Result<GraphWatermark, CodeGraphProjectionError> {
        if cancellation.is_cancelled() {
            return Err(CodeGraphProjectionError::Cancelled);
        }
        if symbols.generation_id != *generation {
            return Err(CodeGraphProjectionError::GenerationMismatch);
        }
        let revision = GraphProjectorRevision::try_from(CODE_GRAPH_PROJECTOR_REVISION.to_owned())?;
        let check = {
            let cancellation = Arc::clone(&cancellation);
            move || {
                if cancellation.is_cancelled() {
                    Err(GraphDbError::Cancelled)
                } else {
                    Ok(())
                }
            }
        };
        let manifest = build_code_graph_manifest_inputs_checked(
            self.projection.clone(),
            generation,
            edges,
            chunks,
            Some(ProductionCodeGraphInputs {
                files,
                symbols,
                imports: &[],
                unresolved_calls: &[],
            }),
            &revision,
            &check,
        )?;
        let watermark = manifest.watermark.clone();
        let snapshot = VerifiedGraphSnapshot::memory(manifest, cancellation)?;
        *self.snapshot.write().map_err(|_| {
            CodeGraphProjectionError::Unavailable(
                "code graph verified snapshot lock is poisoned".to_owned(),
            )
        })? = Some(Arc::new(snapshot));
        Ok(watermark)
    }

    #[cfg(feature = "test-helpers")]
    pub fn verified_store(
        &self,
        generation: &CodeGenerationId,
    ) -> Result<CodeGraphProjectionStore, CodeGraphProjectionError> {
        let snapshot = self
            .snapshot
            .read()
            .map_err(|_| {
                CodeGraphProjectionError::Unavailable(
                    "code graph verified snapshot lock is poisoned".to_owned(),
                )
            })?
            .clone()
            .ok_or_else(|| {
                CodeGraphProjectionError::Unavailable(
                    "code graph generation is not published".to_owned(),
                )
            })?;
        CodeGraphProjectionStore::from_verified_snapshot(
            snapshot.as_ref().clone(),
            generation.clone(),
        )
    }

    #[cfg(feature = "test-helpers")]
    pub fn evidence_reader(
        &self,
        generation: &CodeGenerationId,
        repository_id: Option<RepositoryId>,
        freshness: SourceFreshness,
        cancellation: &CancellationSignal,
    ) -> Result<CodeGraphEvidenceReader, CodeGraphProjectionError> {
        self.verified_store(generation)?.evidence_reader(
            generation,
            repository_id,
            freshness,
            cancellation,
        )
    }
}

#[derive(Clone)]
#[cfg(feature = "test-helpers")]
pub struct HermeticCodeGraphProjectionStore {
    inner: InMemoryCodeGraphProjectionBuilder,
}

#[cfg(feature = "test-helpers")]
impl HermeticCodeGraphProjectionStore {
    pub fn memory(cancellation: &CancellationSignal) -> Result<Self, CodeGraphProjectionError> {
        InMemoryCodeGraphProjectionBuilder::memory(cancellation).map(|inner| Self { inner })
    }

    pub fn publish_code_graph(
        &self,
        generation: &CodeGenerationId,
        edges: &[CanonicalRelationEdgeV1],
        chunks: &[Arc<CodeSearchChunkV1>],
        cancellation: &CancellationSignal,
    ) -> Result<GraphWatermark, CodeGraphProjectionError> {
        self.inner
            .publish_code_graph(generation, edges, chunks, cancellation)
    }

    pub fn publish_with_cancellation(
        &self,
        generation: &CodeGenerationId,
        edges: &[CanonicalRelationEdgeV1],
        chunks: &[Arc<CodeSearchChunkV1>],
        cancellation: Arc<dyn GraphCancellation>,
    ) -> Result<GraphWatermark, CodeGraphProjectionError> {
        self.inner
            .publish_with_cancellation(generation, edges, chunks, cancellation)
    }

    /// Publishes a hermetic generation carrying its file snapshot and symbol
    /// index, so interactive reads can resolve symbols by qualified name and
    /// kind the way an activated production generation does.
    pub fn publish_indexed_with_cancellation(
        &self,
        generation: &CodeGenerationId,
        edges: &[CanonicalRelationEdgeV1],
        chunks: &[Arc<CodeSearchChunkV1>],
        files: &[tracedecay_domain::SanitizedCodeFileV1],
        symbols: &crate::lineage::GenerationSymbolIndexV1,
        cancellation: Arc<dyn GraphCancellation>,
    ) -> Result<GraphWatermark, CodeGraphProjectionError> {
        self.inner.publish_indexed_with_cancellation(
            generation,
            edges,
            chunks,
            files,
            symbols,
            cancellation,
        )
    }

    pub fn verified_store(
        &self,
        generation: &CodeGenerationId,
    ) -> Result<CodeGraphProjectionStore, CodeGraphProjectionError> {
        self.inner.verified_store(generation)
    }

    pub fn evidence_reader(
        &self,
        generation: &CodeGenerationId,
        repository_id: Option<RepositoryId>,
        freshness: SourceFreshness,
        cancellation: &CancellationSignal,
    ) -> Result<CodeGraphEvidenceReader, CodeGraphProjectionError> {
        self.inner
            .evidence_reader(generation, repository_id, freshness, cancellation)
    }
}

#[derive(Clone)]
pub struct CodeGraphEvidenceReader {
    generation: CodeGenerationId,
    repository_id: Option<RepositoryId>,
    freshness: SourceFreshness,
    projection: GraphProjectionIdentity,
    snapshot: Arc<VerifiedGraphSnapshot>,
    projection_node_count: usize,
    cancellation: Arc<dyn GraphCancellation>,
}

impl fmt::Debug for CodeGraphEvidenceReader {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CodeGraphEvidenceReader")
            .field("generation", &self.generation)
            .field("repository_id", &self.repository_id)
            .field("freshness", &self.freshness)
            .field("projection_node_count", &self.projection_node_count)
            .finish_non_exhaustive()
    }
}

pub fn code_graph_generation_id(
    generation: &CodeGenerationId,
    projector_revision: &GraphProjectorRevision,
) -> Result<GraphGenerationId, CodeGraphProjectionError> {
    generation
        .validate()
        .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
    let digest = canonical_sha256(&(
        "tracedecay.code-graph-generation.v1",
        generation,
        projector_revision,
    ))
    .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
    GraphGenerationId::new(format!("code-graph:{}", digest.as_str())).map_err(Into::into)
}

/// The identity half of the graph generation one sealed code generation
/// publishes: everything that names it and binds it to its (empty)
/// dependency closure, derived without a single row.
pub fn code_graph_manifest_identity(
    projection: GraphProjectionIdentity,
    generation: &CodeGenerationId,
    projector_revision: &GraphProjectorRevision,
) -> Result<GraphGenerationManifestIdentity, CodeGraphProjectionError> {
    Ok(GraphGenerationManifestIdentity::new(
        projection,
        code_graph_generation_id(generation, projector_revision)?,
        source_generation(generation)?,
        GraphWatermark::new(stable_identity("watermark", generation.as_str()))?,
        Vec::new(),
    ))
}

pub fn code_graph_idempotency_key(
    generation: &CodeGenerationId,
    projector_revision: &GraphProjectorRevision,
) -> Result<GraphIdempotencyKey, CodeGraphProjectionError> {
    let graph_generation = code_graph_generation_id(generation, projector_revision)?;
    GraphIdempotencyKey::new(format!("publish:{}", graph_generation.as_str())).map_err(Into::into)
}

pub fn code_graph_projection_identity(
    namespace: GraphNamespace,
) -> Result<GraphProjectionIdentity, CodeGraphProjectionError> {
    Ok(GraphProjectionIdentity::new(namespace, projection()?))
}

pub fn build_code_graph_manifest(
    projection: GraphProjectionIdentity,
    generation: &CodeGenerationId,
    edges: &[CanonicalRelationEdgeV1],
    chunks: &[Arc<CodeSearchChunkV1>],
    projector_revision: &GraphProjectorRevision,
    cancellation: Arc<dyn GraphCancellation>,
) -> Result<GraphGenerationManifest, CodeGraphProjectionError> {
    let check = || {
        if cancellation.is_cancelled() {
            Err(GraphDbError::Cancelled)
        } else {
            Ok(())
        }
    };
    build_code_graph_manifest_checked(
        projection,
        generation,
        edges,
        chunks,
        projector_revision,
        &check,
    )
}

/// A file or import record in the stored form the projector writes, for
/// fixtures that place hand-chosen rows in a manifest.
#[cfg(feature = "test-helpers")]
pub fn code_graph_record_property(
    record: &impl Serialize,
) -> Result<GraphProperty, CodeGraphProjectionError> {
    record_property(serialize(record)?)
}

/// A symbol record in the stored form the projector writes, for fixtures
/// that place hand-chosen symbol rows in a manifest.
#[cfg(feature = "test-helpers")]
pub fn code_graph_symbol_record_property(
    occurrence: SymbolOccurrenceId,
    binding: Option<CodeGraphSymbolBindingV1>,
    metadata: Option<LineageSymbolRecordV1>,
    unresolved_calls: Vec<CodeIndexUnresolvedReferenceV1>,
) -> Result<GraphProperty, CodeGraphProjectionError> {
    let record = SymbolRecordV1 {
        occurrence,
        binding,
        metadata,
        unresolved_calls,
    };
    validate_symbol_record(&record)?;
    record_property(serialize(&record)?)
}

pub fn build_code_graph_manifest_checked(
    projection: GraphProjectionIdentity,
    generation: &CodeGenerationId,
    edges: &[CanonicalRelationEdgeV1],
    chunks: &[Arc<CodeSearchChunkV1>],
    projector_revision: &GraphProjectorRevision,
    check: &dyn Fn() -> Result<(), GraphDbError>,
) -> Result<GraphGenerationManifest, CodeGraphProjectionError> {
    build_code_graph_manifest_inputs_checked(
        projection,
        generation,
        edges,
        chunks,
        None,
        projector_revision,
        check,
    )
}

fn build_code_graph_manifest_inputs_checked(
    projection: GraphProjectionIdentity,
    generation: &CodeGenerationId,
    edges: &[CanonicalRelationEdgeV1],
    chunks: &[Arc<CodeSearchChunkV1>],
    production: Option<ProductionCodeGraphInputs<'_>>,
    projector_revision: &GraphProjectorRevision,
    check: &dyn Fn() -> Result<(), GraphDbError>,
) -> Result<GraphGenerationManifest, CodeGraphProjectionError> {
    check()?;
    if projection.projection != self::projection()? {
        return Err(CodeGraphProjectionError::Contract(
            "code graph projection identity uses a foreign projector".to_owned(),
        ));
    }
    let built = {
        let _span = tracing::trace_span!("code_index.seal.collect").entered();
        {
            let _span = tracing::trace_span!("code_index.graph.build_projection").entered();
            build_projection(&projection, generation, edges, chunks, production, check)
        }
    }?;
    {
        let _span = tracing::trace_span!("code_index.graph.seal_manifest").entered();
        {
            GraphGenerationManifest::new_checked(
                projection,
                code_graph_generation_id(generation, projector_revision)?,
                source_generation(generation)?,
                built.watermark,
                vec![],
                built.entities,
                built.relations,
                check,
            )
        }
    }
    .map_err(Into::into)
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct CurrentGenerationV1 {
    generation: CodeGenerationId,
    projection_node_count: usize,
}

#[tracing::instrument(
    name = "code_graph.projection.read_current_generation",
    level = "trace",
    skip_all
)]
fn read_current_generation(
    snapshot: &VerifiedGraphSnapshot,
    projection: &GraphProjectionIdentity,
    cancellation: Arc<dyn GraphCancellation>,
) -> Result<CurrentGenerationV1, CodeGraphProjectionError> {
    let identity = GraphEntityId::new(CURRENT_GENERATION_ENTITY)?;
    let entity = snapshot
        .entity(
            &GraphEntityRef::new(projection.clone(), identity),
            cancellation,
        )?
        .ok_or_else(|| {
            CodeGraphProjectionError::Unavailable(
                "code graph generation is not published".to_owned(),
            )
        })?;
    let generation = property_string(&entity, CURRENT_GENERATION_PROPERTY)?;
    let projection_node_count = property_string(&entity, PROJECTION_NODE_COUNT_PROPERTY)?
        .parse::<usize>()
        .map_err(|error| {
            CodeGraphProjectionError::Corrupt(format!(
                "code graph projection node count is invalid: {error}"
            ))
        })?;
    if projection_node_count == 0 {
        return Err(CodeGraphProjectionError::Corrupt(
            "code graph projection node count is zero".to_owned(),
        ));
    }
    Ok(CurrentGenerationV1 {
        generation: CodeGenerationId::new(generation)
            .map_err(|error| CodeGraphProjectionError::Corrupt(error.to_string()))?,
        projection_node_count,
    })
}

fn current_generation_entity(
    generation: &CodeGenerationId,
    projection_node_count: usize,
) -> Result<GraphEntity, CodeGraphProjectionError> {
    GraphEntity::new(
        GraphEntityId::new(CURRENT_GENERATION_ENTITY)?,
        BTreeSet::new(),
        BTreeMap::from([
            (
                GraphPropertyName::new(CURRENT_GENERATION_PROPERTY)?,
                GraphProperty::String(generation.as_str().to_owned()),
            ),
            (
                GraphPropertyName::new(PROJECTION_NODE_COUNT_PROPERTY)?,
                GraphProperty::String(projection_node_count.to_string()),
            ),
        ]),
    )
    .map_err(Into::into)
}

/// `identity` must be the [`symbol_entity_id`] of `record.occurrence`; the
/// builder derives each occurrence's identity once and reuses it here and in
/// every relation that names the symbol.
fn symbol_entity(
    identity: GraphEntityId,
    record: SymbolRecordV1,
) -> Result<GraphEntity, CodeGraphProjectionError> {
    validate_symbol_record(&record)?;
    GraphEntity::new(
        identity,
        BTreeSet::from([GraphLabel::new(SYMBOL_LABEL)?]),
        BTreeMap::from([(
            GraphPropertyName::new(SYMBOL_RECORD_PROPERTY)?,
            record_property(serialize(&record)?)?,
        )]),
    )
    .map_err(Into::into)
}

fn symbol_entity_id(
    occurrence: &SymbolOccurrenceId,
) -> Result<GraphEntityId, CodeGraphProjectionError> {
    GraphEntityId::new(stable_identity("symbol", occurrence.as_str())).map_err(Into::into)
}

fn edge_relation_id(
    edge: &CanonicalRelationEdgeV1,
) -> Result<GraphRelationId, CodeGraphProjectionError> {
    GraphRelationId::new(stable_identity("edge", &hex::encode(serialize(edge)?)))
        .map_err(Into::into)
}

/// The validated edge record a code edge relation row carries: its identity,
/// kind, and both endpoints must be the ones its payload derives.
fn edge_record(
    relation: &GraphRelation,
) -> Result<CanonicalRelationEdgeV1, CodeGraphProjectionError> {
    let edge: CanonicalRelationEdgeV1 =
        deserialize_property(&relation.properties, EDGE_RECORD_PROPERTY)?;
    validate_edge(&edge)?;
    if edge_relation_id(&edge)? != relation.identity
        || code_edge_kind(edge.kind) != relation.kind.as_str()
        || symbol_entity_id(&edge.from_occurrence)? != relation.from
        || symbol_entity_id(&edge.to_occurrence)? != relation.to
    {
        return Err(CodeGraphProjectionError::Corrupt(
            "code graph edge row does not match its payload".to_owned(),
        ));
    }
    Ok(edge)
}

#[cfg(any(feature = "test-helpers", feature = "eval-helpers"))]
fn default_namespace() -> Result<GraphNamespace, CodeGraphProjectionError> {
    GraphNamespace::new(CODE_NAMESPACE).map_err(Into::into)
}

fn projection() -> Result<GraphProjectionId, CodeGraphProjectionError> {
    GraphProjectionId::new(CODE_PROJECTION).map_err(Into::into)
}

fn source_generation(
    generation: &CodeGenerationId,
) -> Result<SourceGeneration, CodeGraphProjectionError> {
    SourceGeneration::new(stable_identity("generation", generation.as_str())).map_err(Into::into)
}

fn property_string(entity: &GraphEntity, name: &str) -> Result<String, CodeGraphProjectionError> {
    let property = entity
        .properties
        .get(&GraphPropertyName::new(name)?)
        .ok_or_else(|| {
            CodeGraphProjectionError::Corrupt(format!("code graph entity is missing {name}"))
        })?;
    let GraphProperty::String(value) = property else {
        return Err(CodeGraphProjectionError::Corrupt(format!(
            "code graph entity {name} has the wrong type"
        )));
    };
    Ok(value.clone())
}

fn validate_reader_metadata(
    repository_id: Option<&RepositoryId>,
    freshness: &SourceFreshness,
) -> Result<(), CodeGraphProjectionError> {
    if let Some(repository_id) = repository_id {
        repository_id
            .validate()
            .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
    }
    freshness
        .source_namespace
        .validate()
        .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
    freshness
        .source_instance
        .validate()
        .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
    freshness
        .policy_revision
        .validate()
        .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))
}

fn validate_symbol_record(record: &SymbolRecordV1) -> Result<(), CodeGraphProjectionError> {
    record
        .occurrence
        .validate()
        .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
    if let Some(binding) = &record.binding {
        binding
            .file
            .validate()
            .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
        if let Some(chunk) = &binding.chunk {
            chunk
                .validate()
                .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
        }
        binding
            .language_descriptor_revision
            .validate()
            .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
    }
    if let Some(metadata) = &record.metadata {
        builder::validate_symbol_metadata(metadata, &record.occurrence)?;
    }
    for reference in &record.unresolved_calls {
        reference
            .validate()
            .map_err(|error| CodeGraphProjectionError::Corrupt(error.to_string()))?;
        if reference.from_occurrence != record.occurrence
            || !matches!(
                reference.kind,
                RelationEdgeKindV1::Calls | RelationEdgeKindV1::Implements
            )
        {
            return Err(CodeGraphProjectionError::Corrupt(
                "unresolved call does not belong to its source symbol".to_owned(),
            ));
        }
    }
    if record
        .unresolved_calls
        .windows(2)
        .any(|pair| pair[0] >= pair[1])
    {
        return Err(CodeGraphProjectionError::Corrupt(
            "unresolved receiver calls are not canonically ordered".to_owned(),
        ));
    }
    Ok(())
}

fn validate_edge(edge: &CanonicalRelationEdgeV1) -> Result<(), CodeGraphProjectionError> {
    edge.from_occurrence
        .validate()
        .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
    edge.to_occurrence
        .validate()
        .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))?;
    edge.evidence_span
        .validate()
        .map_err(|error| CodeGraphProjectionError::Contract(error.to_string()))
}

fn compare_edges(left: &CanonicalRelationEdgeV1, right: &CanonicalRelationEdgeV1) -> Ordering {
    (
        &left.from_occurrence,
        &left.to_occurrence,
        left.kind,
        left.authority,
        left.evidence_span.start_byte,
        left.evidence_span.end_byte,
    )
        .cmp(&(
            &right.from_occurrence,
            &right.to_occurrence,
            right.kind,
            right.authority,
            right.evidence_span.start_byte,
            right.evidence_span.end_byte,
        ))
}

/// Loads and revalidates one symbol record by occurrence. `Ok(None)` means the
/// occurrence has no entity in this generation; every payload mismatch is a
/// typed corruption, never a silent miss.
fn load_symbol_record(
    snapshot: &VerifiedGraphSnapshot,
    projection: &GraphProjectionIdentity,
    occurrence: &SymbolOccurrenceId,
    cancellation: Arc<dyn GraphCancellation>,
) -> Result<Option<SymbolRecordV1>, CodeGraphProjectionError> {
    let record = load_symbol_entity_record(
        snapshot,
        projection,
        &symbol_entity_id(occurrence)?,
        cancellation,
    )?;
    if record
        .as_ref()
        .is_some_and(|record| record.occurrence != *occurrence)
    {
        return Err(CodeGraphProjectionError::Corrupt(
            "code graph symbol identity does not match its payload".to_owned(),
        ));
    }
    Ok(record)
}

/// Loads the symbol record stored under one symbol entity identity.
fn load_symbol_entity_record(
    snapshot: &VerifiedGraphSnapshot,
    projection: &GraphProjectionIdentity,
    identity: &GraphEntityId,
    cancellation: Arc<dyn GraphCancellation>,
) -> Result<Option<SymbolRecordV1>, CodeGraphProjectionError> {
    let reference = GraphEntityRef::new(projection.clone(), identity.clone());
    let Some(entity) = snapshot.entity(&reference, cancellation)? else {
        return Ok(None);
    };
    if !has_label(&entity, SYMBOL_LABEL) {
        return Err(CodeGraphProjectionError::Corrupt(
            "code graph symbol identity has the wrong label".to_owned(),
        ));
    }
    let record: SymbolRecordV1 = deserialize_property(&entity.properties, SYMBOL_RECORD_PROPERTY)?;
    validate_symbol_record(&record)?;
    if symbol_entity_id(&record.occurrence)? != *identity {
        return Err(CodeGraphProjectionError::Corrupt(
            "code graph symbol identity does not match its payload".to_owned(),
        ));
    }
    Ok(Some(record))
}

/// A read is cancelled when either the store lifecycle or the individual
/// request asks for it.
struct CodeGraphReadCancellation {
    lifecycle: Arc<dyn GraphCancellation>,
    request: Arc<dyn GraphCancellation>,
}

impl GraphCancellation for CodeGraphReadCancellation {
    fn is_cancelled(&self) -> bool {
        self.lifecycle.is_cancelled() || self.request.is_cancelled()
    }
}

#[derive(Clone, Debug)]
struct ApplicationCancellation(CancellationSignal);

impl GraphCancellation for ApplicationCancellation {
    fn is_cancelled(&self) -> bool {
        self.0.is_cancelled()
    }
}

fn application_cancellation(cancellation: &CancellationSignal) -> Arc<dyn GraphCancellation> {
    Arc::new(ApplicationCancellation(cancellation.clone()))
}
