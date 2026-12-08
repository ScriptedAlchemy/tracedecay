use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::Duration;

use tempfile::TempDir;
use tracedecay_domain::{CodeGenerationId, RepositoryId, UtcMicros};
use tracedecay_graph_db::{
    GraphCancellation, GraphDbError, GraphEntity, GraphEntityId, GraphEntityRef,
    GraphGenerationDependency, GraphGenerationId, GraphGenerationManifest, GraphGenerationRelation,
    GraphIdempotencyKey, GraphNamespace, GraphProjectionId, GraphProjectionIdentity,
    GraphProjectionReadRequest, GraphProjectionTelemetryRequest, GraphProjectorRevision,
    GraphProperty, GraphPropertyName, GraphRelationId, GraphRelationKind, GraphRelationRef,
    GraphReplayCollectionOutcome, GraphWatermark, SealedCodeGenerationReplay,
    SealedGraphStateDigest, SealedStagingRelease, SealedStagingRetentionReason, SourceGeneration,
    graph_stable_identity, take_graph_db_hydration_counters, take_graph_db_verification_counters,
};
use tracedecay_store::{
    GraphPendingReplayDiscardOutcomeV1, GraphPendingReplayDiscardV1, GraphProjectionIdentityV1,
    GraphPublicationInputDigestV1, GraphPublicationKeyV1, GraphPublicationOperationContextV1,
    GraphPublicationProjectionPageRequestV1, GraphPublicationProjectionPageV1,
    GraphPublicationReplayLookupV1, GraphPublicationReplayPageRequestV1,
    GraphPublicationReplayPageV1, GraphPublicationReplayRecordV1,
    GraphPublicationReplayRetirementV1, GraphPublicationReplayTombstoneV1,
    GraphPublicationReplayV1, GraphPublicationRetiredCleanupPageRequestV1,
    GraphPublicationRetiredCleanupPageV1, GraphPublicationSequenceV1, GraphPublicationStoreErrorV1,
    GraphPublicationStoreResultV1, GraphPublicationStoreV1, GraphReplayAppendOutcomeV1,
    GraphReplayRetirementOutcomeV1, GraphRetiredReplayCleanupFinalizeOutcomeV1,
    GraphVerifiedHeadCasOutcomeV1, GraphVerifiedHeadCompareAndSwapV1, GraphVerifiedHeadV1,
    RuntimeCancellationIdV1, RuntimeCancellationIdentityV1, RuntimeDeadlineIdV1, RuntimeDeadlineV1,
    RuntimeInterruptionV1, RuntimeRequestControlV1, RuntimeRequestProbeV1, StoreShardIdV1,
};

#[path = "verified_generation_contract/code_graph_layout.rs"]
mod code_graph_layout;
#[path = "verified_generation_contract/layered_store.rs"]
mod layered_store;
#[path = "verified_generation_contract/metadata_replay.rs"]
mod metadata_replay;
#[path = "verified_generation_contract/replay_decode.rs"]
mod replay_decode;
#[path = "verified_generation_contract/sealed_store.rs"]
mod sealed_store;
#[path = "verified_generation_contract/staging_footprint.rs"]
mod staging_footprint;
use crate::support;
#[path = "verified_generation_contract/verify_once.rs"]
mod verify_once;

use support::{RegisteredGraph, TestCancellation, owner_registration, registration};

struct Probe {
    cancellation: RuntimeCancellationIdentityV1,
    deadline: RuntimeDeadlineV1,
    interruption: Arc<AtomicU8>,
    polls: Arc<AtomicUsize>,
    commit_started: AtomicBool,
}

impl RuntimeRequestProbeV1 for Probe {
    fn cancellation_identity(&self) -> &RuntimeCancellationIdentityV1 {
        &self.cancellation
    }

    fn deadline_identity(&self) -> &RuntimeDeadlineV1 {
        &self.deadline
    }

    fn interruption(&self) -> Option<RuntimeInterruptionV1> {
        self.polls.fetch_add(1, Ordering::SeqCst);
        match self.interruption.load(Ordering::SeqCst) {
            0 => None,
            1 => Some(RuntimeInterruptionV1::Cancelled),
            2 => Some(RuntimeInterruptionV1::DeadlineExceeded),
            _ => unreachable!("test interruption state is closed"),
        }
    }

    fn try_begin_commit(&self) -> bool {
        self.interruption().is_none()
            && self
                .commit_started
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
    }
}

struct AtomicTestCancellation(Arc<AtomicU8>);

impl GraphCancellation for AtomicTestCancellation {
    fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst) != 0
    }
}

/// Parks the polling operation at one exact cancellation probe so a test can
/// hold the registry entry in its in-flight state deterministically.
#[derive(Debug)]
struct GateOnPoll {
    polls: AtomicUsize,
    gate_on: usize,
    entered: Arc<Barrier>,
    release: Arc<Barrier>,
}

impl GraphCancellation for GateOnPoll {
    fn is_cancelled(&self) -> bool {
        if self.polls.fetch_add(1, Ordering::SeqCst) + 1 == self.gate_on {
            self.entered.wait();
            self.release.wait();
        }
        false
    }
}

fn control_and_probe() -> (RuntimeRequestControlV1, Probe) {
    let cancellation = RuntimeCancellationIdentityV1 {
        cancellation_id: RuntimeCancellationIdV1::new("generation-test-cancellation").unwrap(),
        generation: 1,
    };
    let deadline = RuntimeDeadlineV1 {
        deadline_id: RuntimeDeadlineIdV1::new("generation-test-deadline").unwrap(),
    };
    (
        RuntimeRequestControlV1 {
            requested_at: UtcMicros(1),
            deadline: deadline.clone(),
            cancellation: cancellation.clone(),
        },
        Probe {
            cancellation,
            deadline,
            interruption: Arc::new(AtomicU8::new(0)),
            polls: Arc::new(AtomicUsize::new(0)),
            commit_started: AtomicBool::new(false),
        },
    )
}

/// The shared `registration` helper carries a 30s deadline, which a
/// production-width publication legitimately outruns on a loaded host.
/// Measurement harnesses use this; deadline contracts stay on the default.
fn unhurried_registration(
    binding: tracedecay_store::StoreRuntimeBindingV1,
    root: &std::path::Path,
) -> tracedecay_graph_db::GraphDbRegistration {
    let mut registration = registration(binding, root);
    registration.deadline = std::time::Instant::now() + std::time::Duration::from_secs(3_600);
    registration
}

#[derive(Default)]
struct RelationalAuthority {
    next_sequence: u64,
    records: BTreeMap<GraphPublicationKeyV1, GraphPublicationReplayRecordV1>,
    retired: BTreeMap<GraphPublicationKeyV1, GraphPublicationReplayTombstoneV1>,
    pending: BTreeMap<GraphProjectionIdentityV1, GraphPublicationReplayRecordV1>,
    heads: BTreeMap<GraphProjectionIdentityV1, GraphVerifiedHeadV1>,
    cancel_after_cas: Option<Arc<AtomicU8>>,
    cancel_after_retire: Option<Arc<AtomicU8>>,
    cas_reports_own_head_as_conflict: bool,
    cas_calls: usize,
    read_calls: usize,
    head_retirement_calls: usize,
}

impl RelationalAuthority {
    fn stage(&mut self, publication: GraphPublicationReplayV1) -> GraphPublicationReplayRecordV1 {
        self.next_sequence += 1;
        let record = GraphPublicationReplayRecordV1::new(
            GraphPublicationSequenceV1::new(self.next_sequence).unwrap(),
            publication,
        )
        .unwrap();
        self.records
            .insert(record.publication.key.clone(), record.clone());
        self.pending
            .insert(record.publication.key.projection.clone(), record.clone());
        record
    }
}

impl GraphPublicationStoreV1 for RelationalAuthority {
    fn append_replay(
        &mut self,
        publication: &GraphPublicationReplayV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<GraphReplayAppendOutcomeV1> {
        if let Some(record) = self.records.get(&publication.key) {
            return Ok(GraphReplayAppendOutcomeV1::ExactReplay(record.clone()));
        }
        Ok(GraphReplayAppendOutcomeV1::Appended(
            self.stage(publication.clone()),
        ))
    }

    fn pending_replay(
        &mut self,
        projection: &GraphProjectionIdentityV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<Option<GraphPublicationReplayRecordV1>> {
        self.read_calls += 1;
        Ok(self.pending.get(projection).cloned())
    }

    fn replay(
        &mut self,
        key: &GraphPublicationKeyV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<GraphPublicationReplayLookupV1> {
        self.read_calls += 1;
        Ok(if let Some(record) = self.records.get(key) {
            GraphPublicationReplayLookupV1::Active(record.clone())
        } else if let Some(tombstone) = self.retired.get(key) {
            GraphPublicationReplayLookupV1::Retired(tombstone.clone())
        } else {
            GraphPublicationReplayLookupV1::Missing
        })
    }

    fn projection_page(
        &mut self,
        request: &GraphPublicationProjectionPageRequestV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<GraphPublicationProjectionPageV1> {
        let mut projections = self
            .records
            .keys()
            .chain(self.retired.keys())
            .map(|key| key.projection.clone())
            .filter(|projection| {
                projection.shard_id == request.shard_id
                    && request
                        .after
                        .as_ref()
                        .is_none_or(|after| projection > after)
            })
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let has_more = projections.len() > usize::from(request.max_records);
        projections.truncate(usize::from(request.max_records));
        let continuation = has_more.then(|| projections.last().unwrap().clone());
        GraphPublicationProjectionPageV1::new(projections, continuation)
            .map_err(GraphPublicationStoreErrorV1::InvalidRequest)
    }

    fn retire_replay(
        &mut self,
        request: &GraphPublicationReplayRetirementV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<GraphReplayRetirementOutcomeV1> {
        if let Some(tombstone) = self.retired.get(&request.key) {
            return Ok(if tombstone.retirement() == *request {
                GraphReplayRetirementOutcomeV1::ExactReplay(tombstone.clone())
            } else {
                GraphReplayRetirementOutcomeV1::Conflict
            });
        }
        if let Some(head) = self.heads.get(&request.key.projection)
            && head.key == request.key
        {
            return Ok(GraphReplayRetirementOutcomeV1::CurrentVerifiedHead { head: head.clone() });
        }
        if let Some(pending) = self.pending.get(&request.key.projection)
            && pending.publication.key == request.key
        {
            return Ok(GraphReplayRetirementOutcomeV1::PendingReplay {
                pending: pending.clone(),
            });
        }
        let Some(record) = self.records.get(&request.key).cloned() else {
            return Ok(GraphReplayRetirementOutcomeV1::Missing);
        };
        if record.publication.input_digest != request.input_digest
            || record.publication.dependency_generation_closure_digest
                != request.dependency_generation_closure_digest
            || record.publication.direct_dependency_generations
                != request.direct_dependency_generations
            || record.publication.expected_prior_head != request.expected_prior_head
            || record.publication.expected_recovered_digest != request.expected_recovered_digest
            || record.publication.canonical_replay_source_digest
                != request.canonical_replay_source_digest
        {
            return Ok(GraphReplayRetirementOutcomeV1::Conflict);
        }
        let tombstone = GraphPublicationReplayTombstoneV1::new(
            record.sequence,
            request.clone(),
            Some(record.publication.canonical_replay_source.clone()),
        )
        .map_err(GraphPublicationStoreErrorV1::InvalidRequest)?;
        self.records.remove(&request.key);
        self.retired.insert(request.key.clone(), tombstone.clone());
        if let Some(interruption) = &self.cancel_after_retire {
            interruption.store(1, Ordering::SeqCst);
        }
        Ok(GraphReplayRetirementOutcomeV1::Retired(tombstone))
    }

    fn retire_verified_head_replay(
        &mut self,
        request: &GraphPublicationReplayRetirementV1,
        expected_head: &GraphVerifiedHeadV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<GraphReplayRetirementOutcomeV1> {
        self.head_retirement_calls += 1;
        if let Some(tombstone) = self.retired.get(&request.key) {
            return Ok(if tombstone.retirement() == *request {
                GraphReplayRetirementOutcomeV1::ExactReplay(tombstone.clone())
            } else {
                GraphReplayRetirementOutcomeV1::Conflict
            });
        }
        let Some(record) = self.records.get(&request.key).cloned() else {
            return Ok(GraphReplayRetirementOutcomeV1::Missing);
        };
        if record.publication.input_digest != request.input_digest
            || record.publication.dependency_generation_closure_digest
                != request.dependency_generation_closure_digest
            || record.publication.direct_dependency_generations
                != request.direct_dependency_generations
            || record.publication.expected_prior_head != request.expected_prior_head
            || record.publication.expected_recovered_digest != request.expected_recovered_digest
            || record.publication.canonical_replay_source_digest
                != request.canonical_replay_source_digest
        {
            return Ok(GraphReplayRetirementOutcomeV1::Conflict);
        }
        let Some(head) = self.heads.get(&request.key.projection) else {
            return Ok(GraphReplayRetirementOutcomeV1::Conflict);
        };
        if head != expected_head || head.sequence != record.sequence {
            return Ok(GraphReplayRetirementOutcomeV1::Conflict);
        }
        if let Some(pending) = self.pending.get(&request.key.projection) {
            return Ok(GraphReplayRetirementOutcomeV1::PendingReplay {
                pending: pending.clone(),
            });
        }
        let tombstone = GraphPublicationReplayTombstoneV1::new(
            record.sequence,
            request.clone(),
            Some(record.publication.canonical_replay_source.clone()),
        )
        .map_err(GraphPublicationStoreErrorV1::InvalidRequest)?;
        self.heads.remove(&request.key.projection);
        self.records.remove(&request.key);
        self.retired.insert(request.key.clone(), tombstone.clone());
        if let Some(interruption) = &self.cancel_after_retire {
            interruption.store(1, Ordering::SeqCst);
        }
        Ok(GraphReplayRetirementOutcomeV1::Retired(tombstone))
    }

    fn discard_pending_replay(
        &mut self,
        request: &GraphPendingReplayDiscardV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<GraphPendingReplayDiscardOutcomeV1> {
        let Some(record) = self.records.get(&request.key).cloned() else {
            return Ok(GraphPendingReplayDiscardOutcomeV1::Missing);
        };
        if record.sequence != request.sequence {
            return Ok(GraphPendingReplayDiscardOutcomeV1::SequenceMismatch { actual: record });
        }
        if let Some(head) = self.heads.get(&request.key.projection) {
            if head.sequence == record.sequence {
                return Ok(GraphPendingReplayDiscardOutcomeV1::CurrentVerifiedHead {
                    head: head.clone(),
                });
            }
            if record.sequence < head.sequence {
                return Ok(GraphPendingReplayDiscardOutcomeV1::Superseded { head: head.clone() });
            }
        }
        self.records.remove(&request.key);
        if self
            .pending
            .get(&request.key.projection)
            .is_some_and(|pending| pending.publication.key == request.key)
        {
            self.pending.remove(&request.key.projection);
        }
        Ok(GraphPendingReplayDiscardOutcomeV1::Discarded(record))
    }

    fn replay_page(
        &mut self,
        request: &GraphPublicationReplayPageRequestV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<GraphPublicationReplayPageV1> {
        self.read_calls += 1;
        let mut records = self
            .records
            .values()
            .filter(|record| {
                record.publication.key.projection == request.projection
                    && request
                        .after
                        .as_ref()
                        .is_none_or(|after| record.sequence > after.sequence)
            })
            .cloned()
            .collect::<Vec<_>>();
        records.sort_by_key(|record| record.sequence);
        // Deliberately force one-record pages so every multi-generation GC
        // exercises bounded continuation rather than an accidental full scan.
        let page_size = usize::from(request.max_records).min(1);
        let has_more = records.len() > page_size;
        records.truncate(page_size);
        let continuation = has_more.then(|| {
            tracedecay_store::GraphPublicationReplayCursorV1::new(
                request.projection.clone(),
                records
                    .last()
                    .expect("a non-empty bounded page has a cursor")
                    .sequence,
            )
            .unwrap()
        });
        GraphPublicationReplayPageV1::new(records, continuation)
            .map_err(GraphPublicationStoreErrorV1::InvalidRequest)
    }

    fn retired_cleanup_page(
        &mut self,
        request: &GraphPublicationRetiredCleanupPageRequestV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<GraphPublicationRetiredCleanupPageV1> {
        let mut records = self
            .retired
            .values()
            .filter(|record| {
                record.key.projection == request.projection
                    && record.canonical_replay_source.is_some()
                    && request
                        .after
                        .as_ref()
                        .is_none_or(|after| record.sequence > after.sequence)
            })
            .cloned()
            .collect::<Vec<_>>();
        records.sort_by_key(|record| record.sequence);
        let has_more = records.len() > usize::from(request.max_records);
        records.truncate(usize::from(request.max_records));
        let continuation = has_more.then(|| {
            tracedecay_store::GraphPublicationReplayCursorV1::new(
                request.projection.clone(),
                records.last().expect("bounded page has a record").sequence,
            )
            .unwrap()
        });
        GraphPublicationRetiredCleanupPageV1::new(records, continuation)
            .map_err(GraphPublicationStoreErrorV1::InvalidRequest)
    }

    fn finalize_retired_replay_cleanup(
        &mut self,
        request: &GraphPublicationReplayRetirementV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<GraphRetiredReplayCleanupFinalizeOutcomeV1> {
        let Some(tombstone) = self.retired.get_mut(&request.key) else {
            return Ok(GraphRetiredReplayCleanupFinalizeOutcomeV1::Missing);
        };
        if tombstone.retirement() != *request {
            return Ok(GraphRetiredReplayCleanupFinalizeOutcomeV1::Conflict);
        }
        if tombstone.canonical_replay_source.is_none() {
            return Ok(GraphRetiredReplayCleanupFinalizeOutcomeV1::ExactReplay(
                tombstone.clone(),
            ));
        }
        tombstone.canonical_replay_source = None;
        Ok(GraphRetiredReplayCleanupFinalizeOutcomeV1::Finalized(
            tombstone.clone(),
        ))
    }

    fn verified_head(
        &mut self,
        projection: &GraphProjectionIdentityV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<Option<GraphVerifiedHeadV1>> {
        self.read_calls += 1;
        Ok(self.heads.get(projection).cloned())
    }

    fn compare_and_swap_verified_head(
        &mut self,
        request: &GraphVerifiedHeadCompareAndSwapV1,
        _context: &GraphPublicationOperationContextV1,
    ) -> GraphPublicationStoreResultV1<GraphVerifiedHeadCasOutcomeV1> {
        self.cas_calls += 1;
        let record = self
            .records
            .get(&request.publication_key)
            .cloned()
            .ok_or_else(|| {
                GraphPublicationStoreErrorV1::Infrastructure("unstaged test publication".to_owned())
            })?;
        if self.heads.get(&request.publication_key.projection)
            != request.expected_prior_head.as_ref()
        {
            return Ok(GraphVerifiedHeadCasOutcomeV1::Conflict {
                actual: self.heads.get(&request.publication_key.projection).cloned(),
            });
        }
        let head =
            GraphVerifiedHeadV1::from_replay(&record, request.recovered_digest.clone()).unwrap();
        self.heads
            .insert(request.publication_key.projection.clone(), head.clone());
        self.pending.remove(&request.publication_key.projection);
        if let Some(interruption) = &self.cancel_after_cas {
            interruption.store(1, Ordering::SeqCst);
        }
        if self.cas_reports_own_head_as_conflict {
            return Ok(GraphVerifiedHeadCasOutcomeV1::Conflict { actual: Some(head) });
        }
        Ok(GraphVerifiedHeadCasOutcomeV1::Advanced(head))
    }
}

fn digest(byte: char) -> GraphPublicationInputDigestV1 {
    GraphPublicationInputDigestV1::new(format!("sha256:{}", byte.to_string().repeat(64))).unwrap()
}

fn projection(namespace: &str, projection: &str) -> GraphProjectionIdentity {
    GraphProjectionIdentity::new(
        GraphNamespace::new(namespace).unwrap(),
        GraphProjectionId::new(projection).unwrap(),
    )
}

fn entity(identity: &str, marker: &str) -> GraphEntity {
    GraphEntity::new(
        GraphEntityId::new(identity).unwrap(),
        BTreeSet::new(),
        BTreeMap::from([(
            GraphPropertyName::new("marker").unwrap(),
            GraphProperty::String(marker.to_owned()),
        )]),
    )
    .unwrap()
}

fn manifest(
    projection: GraphProjectionIdentity,
    generation: &str,
    marker: &str,
    dependencies: Vec<GraphGenerationDependency>,
    relations: Vec<GraphGenerationRelation>,
) -> GraphGenerationManifest {
    GraphGenerationManifest::new(
        projection,
        GraphGenerationId::new(generation).unwrap(),
        SourceGeneration::new(format!("source:{generation}")).unwrap(),
        GraphWatermark::new(format!("watermark:{generation}")).unwrap(),
        dependencies,
        vec![entity("entity:shared", marker)],
        relations,
    )
    .unwrap()
}

fn populated_manifest(
    projection: GraphProjectionIdentity,
    generation: &str,
    marker: &str,
) -> GraphGenerationManifest {
    let entities = ["one", "two", "three"]
        .into_iter()
        .map(|suffix| entity(&format!("entity:{suffix}"), marker))
        .collect::<Vec<_>>();
    let relations = [("one", "two"), ("two", "three")]
        .into_iter()
        .map(|(from, to)| {
            GraphGenerationRelation::new(
                GraphRelationId::new(format!("relation:{from}:{to}")).unwrap(),
                GraphEntityRef::new(
                    projection.clone(),
                    GraphEntityId::new(format!("entity:{from}")).unwrap(),
                ),
                GraphEntityRef::new(
                    projection.clone(),
                    GraphEntityId::new(format!("entity:{to}")).unwrap(),
                ),
                GraphRelationKind::new("next").unwrap(),
                BTreeMap::new(),
            )
            .unwrap()
        })
        .collect::<Vec<_>>();
    GraphGenerationManifest::new(
        projection,
        GraphGenerationId::new(generation).unwrap(),
        SourceGeneration::new(format!("source:{generation}")).unwrap(),
        GraphWatermark::new(format!("watermark:{generation}")).unwrap(),
        Vec::new(),
        entities,
        relations,
    )
    .unwrap()
}

fn stage_manifest(
    authority: &mut RelationalAuthority,
    binding: &tracedecay_store::StoreRuntimeBindingV1,
    manifest: &GraphGenerationManifest,
    idempotency: &str,
    expected: Option<GraphVerifiedHeadV1>,
    input: char,
) -> GraphPublicationReplayRecordV1 {
    authority.stage(
        manifest
            .relational_replay(
                binding.shard_id.clone(),
                GraphIdempotencyKey::new(idempotency).unwrap(),
                digest(input),
                expected,
                &|| Ok(()),
            )
            .unwrap(),
    )
}

/// A generation with no rows still owns its projection. The live daemon
/// published an empty memory graph (a project with zero facts): the page loop
/// wrote nothing, the post-stage verification reported the generation
/// missing, and the projection was quarantined by its own publication. Both
/// the publish and a recover from a reopened container must succeed.
#[test]
fn empty_generation_publishes_and_recovers_its_projection() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("namespace:empty-memory", "memory");
    let published = GraphGenerationManifest::new(
        identity.clone(),
        GraphGenerationId::new("empty-g1").unwrap(),
        SourceGeneration::new("source:empty-g1").unwrap(),
        GraphWatermark::new("watermark:empty-g1").unwrap(),
        Vec::new(),
        Vec::new(),
        Vec::new(),
    )
    .unwrap();
    let record = stage_manifest(
        &mut authority,
        &registered.binding,
        &published,
        "publish:empty-g1",
        None,
        'e',
    );
    let commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key,
            None,
        )
        .expect("an empty generation must publish its projection marker");
    assert_eq!(commit.snapshot.generation(), &published.generation);

    // The commit's snapshot leases the engine; release it before reopening
    // the container from a fresh registry, as a restarted daemon would.
    drop(commit);
    registered
        .close()
        .expect("close the registered graph before reopening it");
    drop(registered);
    let reopened = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let recovered = reopened
        .registry
        .recover_verified_snapshot(
            registration(reopened.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key.projection,
        )
        .expect("an empty generation must recover from its projection marker after reopen");
    assert_eq!(recovered.generation(), &published.generation);
    assert_eq!(recovered.projection(), &identity);
}

/// A no-change recover of an already-installed verified head must not decode
/// the journaled replay or re-hydrate the generation. Idle daemon polls take
/// this path; re-reading the full replay/native generation is the 334MiB
/// grafeo / graph.db rchar burst while the process should be idle.
#[test]
fn no_change_recover_does_not_reread_full_generation() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("namespace:idle-poll", "code");
    let published = manifest(identity.clone(), "idle-g1", "idle", vec![], vec![]);
    let record = stage_manifest(
        &mut authority,
        &registered.binding,
        &published,
        "publish:idle-g1",
        None,
        'c',
    );
    let commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key,
            None,
        )
        .unwrap();
    assert_eq!(commit.snapshot.generation(), &published.generation);
    let first = take_graph_db_hydration_counters();
    assert!(
        first.replay_rows >= 1,
        "first publish must decode replay so counters are live: {first:?}"
    );
    assert!(
        first.generation_bytes > 0,
        "first publish must record replay payload bytes: {first:?}"
    );

    let recovered = registered
        .registry
        .recover_verified_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key.projection,
        )
        .unwrap();
    assert_eq!(recovered.generation(), &published.generation);
    assert_eq!(recovered.projection(), &identity);
    let poll = take_graph_db_hydration_counters();
    assert_eq!(
        poll.replay_rows, 0,
        "no-change recover must not decode replay rows: {poll:?}"
    );
    assert_eq!(
        poll.generation_bytes, 0,
        "no-change recover must not re-read generation bytes: {poll:?}"
    );
    assert!(
        !matches!(
            poll.hydration_source,
            Some("replay" | "inline" | "sealed" | "recovered")
        ),
        "no-change recover must not re-hydrate: {poll:?}"
    );
}

/// Sealed code generations journal only their replay source; the projection
/// manifest is rebuilt from the sealed artifact and supplied by the
/// publication owner. The supplied manifest must bind through the journaled
/// identity digests and publish. Refusing every sealed supplied manifest as
/// `Conflict` failed each code-graph publication immediately after its own
/// journal append, so no sealed generation could ever become the verified
/// head and code-index activation looped on `code graph database conflict`.
#[test]
fn sealed_code_generation_publishes_with_its_supplied_manifest() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("code-shard:sealed-supplied", "code-generation");
    let sealed_manifest = manifest(
        identity.clone(),
        "code-graph:sealed-supplied",
        "sealed",
        vec![],
        vec![],
    );
    let sealed_source = SealedCodeGenerationReplay {
        repository: RepositoryId::new("repository.sealed-supplied").unwrap(),
        generation: CodeGenerationId::new("code-generation.sealed-supplied").unwrap(),
        sealed_state_digest: SealedGraphStateDigest::try_from(format!("sha256:{}", "7".repeat(64)))
            .unwrap(),
        projector_revision: GraphProjectorRevision::try_from(
            "projector.sealed-supplied".to_owned(),
        )
        .unwrap(),
    };
    // The journal row is exactly what the code-index publisher appends: the
    // sealed replay source rides in the payload while the identity digests
    // pin the projection manifest built from the sealed artifact.
    let record = authority.stage(
        sealed_manifest
            .relational_sealed_replay(
                registered.binding.shard_id.clone(),
                GraphIdempotencyKey::new("publish:code-graph:sealed-supplied").unwrap(),
                digest('1'),
                None,
                sealed_source,
                &|| Ok(()),
            )
            .unwrap(),
    );

    // A foreign manifest for the same journaled sealed replay stays refused:
    // different projected content cannot pass the journaled recovered digest.
    let foreign = manifest(
        identity.clone(),
        "code-graph:sealed-supplied",
        "foreign-content",
        vec![],
        vec![],
    );
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert_eq!(
        registered
            .registry
            .publish_verified(
                registration(registered.binding.clone(), temp.path()),
                &mut authority,
                &context,
                &record.publication.key,
                Some(Arc::new(foreign).into()),
            )
            .unwrap_err(),
        GraphDbError::conflict("replay.validate_publication_manifest_identity")
    );

    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key,
            Some(Arc::new(sealed_manifest.clone()).into()),
        )
        .expect("the exact supplied sealed projection manifest must publish");
    assert_eq!(commit.head.key, record.publication.key);
    let snapshot = registered
        .registry
        .verified_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &identity,
        )
        .unwrap();
    assert_eq!(snapshot.generation(), &sealed_manifest.generation);
}

/// A publication interrupted between its journal append and the verified
/// head CAS leaves an orphan pending replay its dead publisher can never
/// complete. Discarding the exact observed row reopens the journal position
/// so a fresh publication of the same generation lands, instead of every
/// later attempt refusing with the same deterministic Conflict forever
/// (issue #765). The compare-and-swap shape refuses stale evidence.
#[test]
fn interrupted_publication_discard_reopens_the_generation_for_republish() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("namespace:interrupted-discard", "code");
    let g1 = manifest(identity.clone(), "interrupted-g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:interrupted-g1",
        None,
        '1',
    );
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let g1_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    // g2 journaled by a publisher that died mid-activation: the replay row
    // exists but the verified head never advanced past g1.
    let g2 = manifest(identity.clone(), "interrupted-g2", "g2", vec![], vec![]);
    let g2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:interrupted-g2",
        Some(g1_commit.head.clone()),
        '2',
    );
    // Stale evidence refuses: a discard naming a sequence the journal does
    // not hold returns the actual row and deletes nothing.
    let stale = GraphPublicationReplayRecordV1::new(
        GraphPublicationSequenceV1::new(g2_record.sequence.get() + 7).unwrap(),
        g2_record.publication.clone(),
    )
    .unwrap();
    match registered
        .registry
        .discard_interrupted_publication(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &stale,
        )
        .unwrap()
    {
        GraphPendingReplayDiscardOutcomeV1::SequenceMismatch { actual } => {
            assert_eq!(actual, g2_record);
        }
        outcome => panic!("unexpected stale discard outcome: {outcome:?}"),
    }
    assert!(matches!(
        authority
            .replay(&g2_record.publication.key, &context)
            .unwrap(),
        GraphPublicationReplayLookupV1::Active(_)
    ));
    // The exact observed row discards; the journal position is open again.
    match registered
        .registry
        .discard_interrupted_publication(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g2_record,
        )
        .unwrap()
    {
        GraphPendingReplayDiscardOutcomeV1::Discarded(discarded) => {
            assert_eq!(discarded, g2_record);
        }
        outcome => panic!("unexpected discard outcome: {outcome:?}"),
    }
    assert!(matches!(
        authority
            .replay(&g2_record.publication.key, &context)
            .unwrap(),
        GraphPublicationReplayLookupV1::Missing
    ));
    // The next attempt publishes the same generation fresh where the orphan
    // wedged every predecessor completion before.
    let fresh_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:interrupted-g2-fresh",
        Some(g1_commit.head),
        '3',
    );
    let fresh_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &fresh_record.publication.key,
            None,
        )
        .expect("a fresh publication must land after the orphan discard");
    assert_eq!(fresh_commit.snapshot.generation(), &g2.generation);
    let snapshot = registered
        .registry
        .verified_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &identity,
        )
        .unwrap();
    assert_eq!(snapshot.generation(), &g2.generation);
}

#[test]
fn retired_replay_survives_native_delete_failure_until_restart_cleanup_finalizes() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("retirement", "restart");
    let sealed_generation = CodeGenerationId::new("code-generation.retired").unwrap();
    let sealed_digest =
        SealedGraphStateDigest::try_from(format!("sha256:{}", "9".repeat(64))).unwrap();
    let wrong_sealed_digest =
        SealedGraphStateDigest::try_from(format!("sha256:{}", "8".repeat(64))).unwrap();

    let g1 = manifest(identity.clone(), "retired-g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:retired-g1",
        None,
        '1',
    );
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let g1_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    let g1_head = g1_commit.head.clone();
    drop(g1_commit);

    let sealed_publication = g1
        .relational_sealed_replay(
            registered.binding.shard_id.clone(),
            GraphIdempotencyKey::new("publish:retired-g1").unwrap(),
            digest('1'),
            None,
            SealedCodeGenerationReplay {
                repository: RepositoryId::new("repository.retirement").unwrap(),
                generation: sealed_generation.clone(),
                sealed_state_digest: sealed_digest.clone(),
                projector_revision: GraphProjectorRevision::try_from(
                    "projector.retirement".to_owned(),
                )
                .unwrap(),
            },
            &|| Ok(()),
        )
        .unwrap();
    authority.records.insert(
        g1_record.publication.key.clone(),
        GraphPublicationReplayRecordV1::new(g1_record.sequence, sealed_publication).unwrap(),
    );

    let g2 = manifest(identity, "retained-g2", "g2", vec![], vec![]);
    let g2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:retained-g2",
        Some(g1_head),
        '2',
    );
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let g2_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g2_record.publication.key,
            None,
        )
        .unwrap();
    drop(g2_commit);

    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert!(matches!(
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &sealed_generation,
            &wrong_sealed_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Err(GraphDbError::Conflict { .. })
    ));

    let cancellation = Arc::new(AtomicU8::new(0));
    authority.cancel_after_retire = Some(Arc::clone(&cancellation));
    let mut cancelled_registration = registration(registered.binding.clone(), temp.path());
    cancelled_registration.cancellation =
        Arc::new(AtomicTestCancellation(Arc::clone(&cancellation)));
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert_eq!(
        registered.registry.retire_one_code_generation_replay(
            cancelled_registration,
            &mut authority,
            &context,
            &sealed_generation,
            &sealed_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Err(GraphDbError::Cancelled)
    );
    let tombstone = authority
        .retired
        .get(&g1_record.publication.key)
        .expect("retirement committed before native deletion failed");
    assert!(tombstone.canonical_replay_source.is_some());

    cancellation.store(0, Ordering::SeqCst);
    authority.cancel_after_retire = None;
    assert!(registered.close().unwrap());
    drop(registered);
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert!(matches!(
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &sealed_generation,
            &wrong_sealed_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Err(GraphDbError::Conflict { .. })
    ));
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert!(matches!(
        registered.registry.verified_generation_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
        ),
        Err(GraphDbError::Conflict { .. })
    ));

    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert_eq!(
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &sealed_generation,
            &sealed_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Ok(GraphReplayCollectionOutcome::Absent)
    );
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert!(
        registered
            .registry
            .finalize_one_code_generation_replay_cleanup(
                registration(registered.binding.clone(), temp.path()),
                &mut authority,
                &context,
                &sealed_generation,
                &sealed_digest,
            )
            .unwrap()
    );
    assert!(
        authority
            .retired
            .get(&g1_record.publication.key)
            .expect("retired identity remains durable")
            .canonical_replay_source
            .is_none()
    );
}

#[test]
fn deleted_code_generation_head_projection_retires_and_frees_native_rows() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let mut authority = RelationalAuthority::default();
    let g1_projection = projection("retirement-head", "g1");
    let g2_projection = projection("retirement-head", "g2");
    let g3_projection = projection("retirement-head", "g3");
    let g1 = populated_manifest(g1_projection.clone(), "graph-g1", "g1");
    let g2 = populated_manifest(g2_projection.clone(), "graph-g2", "g2");
    let g3 = populated_manifest(g3_projection.clone(), "graph-g3", "g3");
    let g1_generation = CodeGenerationId::new("code-generation.g1").unwrap();
    let g2_generation = CodeGenerationId::new("code-generation.g2").unwrap();
    let g3_generation = CodeGenerationId::new("code-generation.g3").unwrap();
    let g1_digest = SealedGraphStateDigest::try_from(format!("sha256:{}", "1".repeat(64))).unwrap();
    let g2_digest = SealedGraphStateDigest::try_from(format!("sha256:{}", "2".repeat(64))).unwrap();
    let g3_digest = SealedGraphStateDigest::try_from(format!("sha256:{}", "3".repeat(64))).unwrap();

    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:head-g1",
        None,
        '1',
    );
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let g1_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    let g1_head = g1_commit.head.clone();
    drop(g1_commit);
    let g1_sealed = g1
        .relational_sealed_replay(
            registered.binding.shard_id.clone(),
            GraphIdempotencyKey::new("publish:head-g1").unwrap(),
            digest('1'),
            None,
            SealedCodeGenerationReplay {
                repository: RepositoryId::new("repository.retirement-head").unwrap(),
                generation: g1_generation.clone(),
                sealed_state_digest: g1_digest.clone(),
                projector_revision: GraphProjectorRevision::try_from(
                    "projector.retirement-head".to_owned(),
                )
                .unwrap(),
            },
            &|| Ok(()),
        )
        .unwrap();
    authority.records.insert(
        g1_record.publication.key.clone(),
        GraphPublicationReplayRecordV1::new(g1_record.sequence, g1_sealed).unwrap(),
    );

    let g2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:head-g2",
        None,
        '2',
    );
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let g2_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g2_record.publication.key,
            None,
        )
        .unwrap();
    let g2_head = g2_commit.head.clone();
    drop(g2_commit);
    let g2_sealed = g2
        .relational_sealed_replay(
            registered.binding.shard_id.clone(),
            GraphIdempotencyKey::new("publish:head-g2").unwrap(),
            digest('2'),
            None,
            SealedCodeGenerationReplay {
                repository: RepositoryId::new("repository.retirement-head").unwrap(),
                generation: g2_generation.clone(),
                sealed_state_digest: g2_digest.clone(),
                projector_revision: GraphProjectorRevision::try_from(
                    "projector.retirement-head".to_owned(),
                )
                .unwrap(),
            },
            &|| Ok(()),
        )
        .unwrap();
    authority.records.insert(
        g2_record.publication.key.clone(),
        GraphPublicationReplayRecordV1::new(g2_record.sequence, g2_sealed).unwrap(),
    );

    let g3_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g3,
        "publish:head-g3",
        None,
        '3',
    );
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let g3_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g3_record.publication.key,
            None,
        )
        .unwrap();
    let g3_head = g3_commit.head.clone();
    drop(g3_commit);
    let g3_sealed = g3
        .relational_sealed_replay(
            registered.binding.shard_id.clone(),
            GraphIdempotencyKey::new("publish:head-g3").unwrap(),
            digest('3'),
            None,
            SealedCodeGenerationReplay {
                repository: RepositoryId::new("repository.retirement-head").unwrap(),
                generation: g3_generation.clone(),
                sealed_state_digest: g3_digest.clone(),
                projector_revision: GraphProjectorRevision::try_from(
                    "projector.retirement-head".to_owned(),
                )
                .unwrap(),
            },
            &|| Ok(()),
        )
        .unwrap();
    authority.records.insert(
        g3_record.publication.key.clone(),
        GraphPublicationReplayRecordV1::new(g3_record.sequence, g3_sealed).unwrap(),
    );

    let wrong_digest =
        SealedGraphStateDigest::try_from(format!("sha256:{}", "9".repeat(64))).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert!(matches!(
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_generation,
            &wrong_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Err(GraphDbError::Conflict { .. })
    ));
    assert_eq!(
        authority.heads.get(&g1_record.publication.key.projection),
        Some(&g1_head)
    );

    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert!(matches!(
        registered
            .registry
            .retire_one_code_generation_replay(
                registration(registered.binding.clone(), temp.path()),
                &mut authority,
                &context,
                &g1_generation,
                &g1_digest,
                &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
            )
            .unwrap(),
        GraphReplayCollectionOutcome::Retired(_)
    ));
    assert!(
        !authority
            .heads
            .contains_key(&g1_record.publication.key.projection)
    );
    assert!(authority.retired.contains_key(&g1_record.publication.key));
    assert!(matches!(
        registered.registry.verified_generation_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
        ),
        Err(GraphDbError::Conflict { .. })
    ));
    for (identity, marker) in [(&g2_projection, "g2"), (&g3_projection, "g3")] {
        let snapshot = registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                identity,
            )
            .unwrap();
        let actual = snapshot
            .entity(
                &GraphEntityRef::new(identity.clone(), GraphEntityId::new("entity:one").unwrap()),
                Arc::new(TestCancellation),
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            actual
                .properties
                .get(&GraphPropertyName::new("marker").unwrap()),
            Some(&GraphProperty::String(marker.to_owned()))
        );
    }

    let g2_snapshot = registered
        .registry
        .verified_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &g2_projection,
        )
        .unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert_eq!(
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g2_generation,
            &g2_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Ok(GraphReplayCollectionOutcome::Retained)
    );
    assert_eq!(
        authority.heads.get(&g2_record.publication.key.projection),
        Some(&g2_head)
    );
    drop(g2_snapshot);
    assert!(matches!(
        registered
            .registry
            .retire_one_code_generation_replay(
                registration(registered.binding.clone(), temp.path()),
                &mut authority,
                &context,
                &g2_generation,
                &g2_digest,
                &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
            )
            .unwrap(),
        GraphReplayCollectionOutcome::Retired(_)
    ));

    let g3_pending_manifest =
        populated_manifest(g3_projection.clone(), "graph-g3-pending", "g3-pending");
    stage_manifest(
        &mut authority,
        &registered.binding,
        &g3_pending_manifest,
        "publish:head-g3-pending",
        Some(g3_head.clone()),
        '4',
    );
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert_eq!(
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g3_generation,
            &g3_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Ok(GraphReplayCollectionOutcome::Retained)
    );
    assert_eq!(
        authority.heads.get(&g3_record.publication.key.projection),
        Some(&g3_head)
    );

    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    assert!(
        registered
            .registry
            .finalize_one_code_generation_replay_cleanup(
                registration(registered.binding.clone(), temp.path()),
                &mut authority,
                &context,
                &g1_generation,
                &g1_digest,
            )
            .unwrap()
    );
    assert_eq!(
        registered.registry.retire_one_code_generation_replay(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_generation,
            &g1_digest,
            &tracedecay_graph_db::LiveCodeShardsV1::Unknown,
        ),
        Ok(GraphReplayCollectionOutcome::Absent)
    );
}

#[test]
fn verified_generations_keep_old_reads_dependencies_and_leases_stable() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let shared_name_a = projection("namespace:a", "same-name");
    let shared_name_b = projection("namespace:b", "same-name");

    let b_relation = GraphGenerationRelation::new(
        GraphRelationId::new("relation:cross").unwrap(),
        GraphEntityRef::new(
            shared_name_b.clone(),
            GraphEntityId::new("entity:shared").unwrap(),
        ),
        GraphEntityRef::new(
            shared_name_b.clone(),
            GraphEntityId::new("entity:shared").unwrap(),
        ),
        GraphRelationKind::new("self").unwrap(),
        BTreeMap::new(),
    )
    .unwrap();
    let b1 = manifest(shared_name_b.clone(), "b1", "b1", vec![], vec![b_relation]);
    let b1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &b1,
        "publish:b1",
        None,
        'a',
    );
    let b1_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &b1_record.publication.key,
            None,
        )
        .unwrap();

    let dependency = GraphGenerationDependency::new(
        shared_name_b.clone(),
        GraphGenerationId::new("b1").unwrap(),
        GraphIdempotencyKey::new("publish:b1").unwrap(),
    );
    let relation = GraphGenerationRelation::new(
        GraphRelationId::new("relation:cross").unwrap(),
        GraphEntityRef::new(
            shared_name_a.clone(),
            GraphEntityId::new("entity:shared").unwrap(),
        ),
        GraphEntityRef::new(
            shared_name_b.clone(),
            GraphEntityId::new("entity:shared").unwrap(),
        ),
        GraphRelationKind::new("depends").unwrap(),
        BTreeMap::new(),
    )
    .unwrap();
    let a1 = manifest(
        shared_name_a.clone(),
        "a1",
        "a1",
        vec![dependency],
        vec![relation],
    );
    let a1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &a1,
        "publish:a1",
        None,
        'b',
    );
    let a1_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &a1_record.publication.key,
            None,
        )
        .unwrap();
    let a1_snapshot = registered
        .registry
        .verified_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &shared_name_a,
        )
        .unwrap();
    let cross = a1_snapshot
        .relation(
            &GraphRelationRef::new(
                shared_name_a.clone(),
                GraphRelationId::new("relation:cross").unwrap(),
            ),
            Arc::new(TestCancellation),
        )
        .unwrap()
        .unwrap();
    assert_eq!(cross.from.projection, shared_name_a);
    assert_eq!(cross.to.projection, shared_name_b);
    let dependency_relation = a1_snapshot
        .relation(
            &GraphRelationRef::new(
                shared_name_b.clone(),
                GraphRelationId::new("relation:cross").unwrap(),
            ),
            Arc::new(TestCancellation),
        )
        .unwrap()
        .unwrap();
    assert_eq!(
        dependency_relation.kind,
        GraphRelationKind::new("self").unwrap()
    );

    let b2 = manifest(shared_name_b.clone(), "b2", "b2", vec![], vec![]);
    let b2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &b2,
        "publish:b2",
        Some(b1_commit.head.clone()),
        'c',
    );
    authority.cancel_after_cas = Some(Arc::clone(&probe.interruption));
    registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &b2_record.publication.key,
            None,
        )
        .unwrap();
    assert_eq!(authority.cas_calls, 3);
    assert_eq!(
        a1_snapshot
            .entity(
                &GraphEntityRef::new(
                    shared_name_b.clone(),
                    GraphEntityId::new("entity:shared").unwrap(),
                ),
                Arc::new(TestCancellation),
            )
            .unwrap()
            .unwrap()
            .properties
            .get(&GraphPropertyName::new("marker").unwrap()),
        Some(&GraphProperty::String("b1".to_owned()))
    );
    probe.interruption.store(0, Ordering::SeqCst);
    authority.cancel_after_cas = None;

    let a2 = manifest(shared_name_a.clone(), "a2", "a2", vec![], vec![]);
    let a2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &a2,
        "publish:a2",
        Some(a1_commit.head),
        'f',
    );
    registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &a2_record.publication.key,
            None,
        )
        .unwrap();
    drop(a1_snapshot);
}

#[test]
fn restart_reverification_installs_once_and_steady_reads_need_no_authority() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("restart", "work");
    let g1 = manifest(identity.clone(), "g1", "g1", vec![], vec![]);
    let record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:g1",
        None,
        'd',
    );
    let first = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key,
            None,
        )
        .unwrap();
    let first_head = first.head.clone();
    drop(first);
    let g2 = manifest(identity.clone(), "g2", "g2", vec![], vec![]);
    let g2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:g2",
        Some(first_head),
        'e',
    );
    registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g2_record.publication.key,
            None,
        )
        .unwrap();
    assert!(registered.close().unwrap());
    registered.mount().unwrap();
    registered
        .registry
        .recover_verified_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g2_record.publication.key.projection,
        )
        .unwrap();
    let reads_after_recovery = authority.read_calls;
    let snapshot = registered
        .registry
        .verified_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &identity,
        )
        .unwrap();
    assert_eq!(
        snapshot.generation(),
        &GraphGenerationId::new("g2").unwrap()
    );
    assert_eq!(authority.read_calls, reads_after_recovery);
    assert!(probe.polls.load(Ordering::SeqCst) > 2);
    let historical = registered
        .registry
        .verified_generation_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key,
        )
        .unwrap();
    assert_eq!(
        historical.generation(),
        &GraphGenerationId::new("g1").unwrap()
    );
    assert_eq!(
        historical
            .entity(
                &GraphEntityRef::new(
                    identity.clone(),
                    GraphEntityId::new("entity:shared").unwrap(),
                ),
                Arc::new(TestCancellation),
            )
            .unwrap()
            .unwrap()
            .properties
            .get(&GraphPropertyName::new("marker").unwrap()),
        Some(&GraphProperty::String("g1".to_owned()))
    );
    assert_eq!(
        registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                &identity,
            )
            .unwrap()
            .generation(),
        &GraphGenerationId::new("g2").unwrap()
    );
    drop(historical);
}

#[test]
fn cancelled_restart_recovery_preserves_the_head_and_retries_exactly() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("restart-cancel", "work");
    let generation = manifest(identity.clone(), "g1", "g1", vec![], vec![]);
    let record = stage_manifest(
        &mut authority,
        &registered.binding,
        &generation,
        "publish:g1",
        None,
        'd',
    );
    let published = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key,
            None,
        )
        .unwrap();
    let expected_head = published.head.clone();
    drop(published);
    assert!(registered.close().unwrap());
    registered.mount().unwrap();

    // Registration admits the lease at the first probe; recovery checks it at
    // the second, reads the durable head, then checks again before loading it.
    let entered = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));
    let mut gated = registration(registered.binding.clone(), temp.path());
    gated.cancellation = Arc::new(GateOnPoll {
        polls: AtomicUsize::new(0),
        gate_on: 3,
        entered: Arc::clone(&entered),
        release: Arc::clone(&release),
    });
    let reads_before = authority.read_calls;
    let cas_before = authority.cas_calls;
    let interrupted = Arc::clone(&probe.interruption);
    let recovery = {
        let registry = registered.registry.clone();
        let projection = record.publication.key.projection.clone();
        thread::spawn(move || {
            let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
            let outcome =
                registry.recover_verified_snapshot(gated, &mut authority, &context, &projection);
            (authority, outcome)
        })
    };
    entered.wait();
    interrupted.store(1, Ordering::SeqCst);
    release.wait();
    let (mut authority, outcome) = recovery.join().unwrap();
    assert_eq!(outcome.unwrap_err(), GraphDbError::Cancelled);
    assert!(
        authority.read_calls > reads_before,
        "recovery must read the durable head before cancellation"
    );
    assert_eq!(authority.cas_calls, cas_before);
    assert_eq!(
        authority.heads.get(&record.publication.key.projection),
        Some(&expected_head)
    );
    assert_eq!(
        authority.records.get(&record.publication.key),
        Some(&record)
    );
    assert!(
        registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                &identity,
            )
            .is_err(),
        "cancelled recovery must not install a partial serving generation"
    );

    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let recovered = registered
        .registry
        .recover_verified_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key.projection,
        )
        .unwrap();
    assert_eq!(recovered.verified_head(), &expected_head);
    drop(recovered);
    let reads_after = authority.read_calls;
    let snapshot = registered
        .registry
        .verified_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &identity,
        )
        .unwrap();
    assert_eq!(snapshot.verified_head(), &expected_head);
    assert_eq!(authority.read_calls, reads_after);
    assert_eq!(authority.cas_calls, cas_before);
}

/// A publisher that crashed after the verified-head CAS retries the same
/// first publication on restart: the head has already moved to its own
/// journaled publication, and the retry must seat that publication instead
/// of answering `Conflict` forever (observed live as `retained_seat_failed`
/// looping on `code graph database conflict`).
#[test]
fn first_publish_retry_seats_its_own_publication_already_at_the_head() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("own-head", "work");
    let g1 = manifest(identity.clone(), "g1", "g1", vec![], vec![]);
    let record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:g1",
        None,
        'a',
    );
    let first = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key,
            None,
        )
        .unwrap();
    let first_head = first.head.clone();
    drop(first);

    // Restart: the completed CAS is durable, the in-process installation is
    // gone, and the retry arrives with the same journaled expected prior.
    assert!(registered.close().unwrap());
    registered.mount().unwrap();
    let retried = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key,
            None,
        )
        .expect("a first publication already at the verified head must seat");
    assert_eq!(retried.head, first_head);
    assert_eq!(
        registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                &identity,
            )
            .unwrap()
            .generation(),
        &GraphGenerationId::new("g1").unwrap()
    );
}

/// A journaled publication superseded by the producer's own later
/// publication must still seat as historical evidence on retry instead of
/// looping `Conflict`: the retained-seat pass replays the older journaled
/// generation while reconcile has already advanced the head past it.
#[test]
fn superseded_journaled_publication_seats_historically_on_retry() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("superseded", "work");
    let g1 = manifest(identity.clone(), "g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:g1",
        None,
        'a',
    );
    let g1_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    let g1_head = g1_commit.head.clone();
    drop(g1_commit);
    let g2 = manifest(identity.clone(), "g2", "g2", vec![], vec![]);
    let g2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:g2",
        Some(g1_head.clone()),
        'b',
    );
    registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g2_record.publication.key,
            None,
        )
        .unwrap();

    // Restart, then retry the superseded publication: its expected prior
    // (`None`) no longer matches the advanced head, but the journaled replay
    // is this producer's own history and must seat, not conflict.
    assert!(registered.close().unwrap());
    registered.mount().unwrap();
    let historical = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .expect("a superseded journaled publication must seat historically");
    assert_eq!(historical.head, g1_head);
    assert_eq!(
        historical.snapshot.generation(),
        &GraphGenerationId::new("g1").unwrap()
    );
    // The historical seat must not displace the advanced verified head.
    assert_eq!(
        registered
            .registry
            .recover_verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                &mut authority,
                &context,
                &g2_record.publication.key.projection,
            )
            .unwrap()
            .generation(),
        &GraphGenerationId::new("g2").unwrap()
    );
}

/// The complete Plan 39/25 live-activation conflict in one journey: the
/// producer's publish retry arrives while the graph runtime is mid-close
/// (`Closing`) and its journaled expected prior head has been superseded by
/// the producer's own publication (the durable CAS already advanced). The
/// attach must wait out the close and remount, and the publish must
/// recompute the recovered generation digest from actual rows, match the
/// journaled expectation, and seat the verified head that serves reads,
/// never loop `Conflict` or leave the projection without an installed head.
#[test]
fn recovered_digest_seats_under_closing_and_superseded_head_conflict() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("seat-journey", "work");
    let g1 = manifest(identity.clone(), "g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:g1",
        None,
        'a',
    );
    let g1_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    let g1_head = g1_commit.head.clone();
    drop(g1_commit);
    let g2 = manifest(identity.clone(), "g2", "g2", vec![], vec![]);
    let g2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:g2",
        Some(g1_head.clone()),
        'b',
    );
    let g2_commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g2_record.publication.key,
            None,
        )
        .unwrap();
    let g2_head = g2_commit.head.clone();
    drop(g2_commit);

    // Park a close mid-flight so the registry entry is `Closing` when the
    // seat retry arrives. `close` probes its cancellation once before
    // reserving and once while `Closing`; the gate parks the second probe.
    let entered = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));
    let mut gated = registration(registered.binding.clone(), temp.path());
    gated.cancellation = Arc::new(GateOnPoll {
        polls: AtomicUsize::new(0),
        gate_on: 2,
        entered: Arc::clone(&entered),
        release: Arc::clone(&release),
    });
    let closer = {
        let registry = registered.registry.clone();
        thread::spawn(move || registry.close(&gated))
    };
    entered.wait();

    // The seat retry: attach while the close is in flight, then publish the
    // journaled g2 whose expected prior (g1's head) was superseded by g2's
    // own durable publication.
    let seat = {
        let registry = registered.registry.clone();
        let binding = registered.binding.clone();
        let root = temp.path().to_path_buf();
        thread::spawn(move || {
            let attachment = registry
                .resolve_owner_attachment(owner_registration(registration(binding.clone(), &root)))
                .expect("the seat attach must wait for the in-flight close and remount");
            drop(attachment);
            let (control, probe) = control_and_probe();
            let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
            let commit = registry.publish_verified(
                registration(binding, &root),
                &mut authority,
                &context,
                &g2_record.publication.key,
                None,
            );
            (authority, g2_record, commit)
        })
    };
    // Let the seat retry observe the in-flight close before releasing it.
    thread::sleep(Duration::from_millis(50));
    release.wait();
    assert!(closer.join().unwrap().unwrap());
    let (mut authority, g2_record, commit) = seat.join().unwrap();
    let commit =
        commit.expect("the producer's own superseded-head publication must seat, not conflict");

    // The recovered digest was recomputed from actual rows after the remount
    // and matches the journaled expectation bound at publication time.
    assert_eq!(
        commit.recovered_digest,
        g2_record.publication.expected_recovered_digest
    );
    assert_eq!(commit.head, g2_head);
    assert_eq!(
        commit.head.recovered_digest,
        g2_record.publication.expected_recovered_digest
    );
    // The seat installed the verified head: reads serve g2's actual rows
    // without any further recovery.
    let snapshot = registered
        .registry
        .verified_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &identity,
        )
        .expect("the seated head must serve installed reads");
    assert_eq!(
        snapshot.generation(),
        &GraphGenerationId::new("g2").unwrap()
    );
    assert_eq!(
        snapshot
            .entity(
                &GraphEntityRef::new(
                    identity.clone(),
                    GraphEntityId::new("entity:shared").unwrap(),
                ),
                Arc::new(TestCancellation),
            )
            .unwrap()
            .unwrap()
            .properties
            .get(&GraphPropertyName::new("marker").unwrap()),
        Some(&GraphProperty::String("g2".to_owned()))
    );
    // The superseded g1 retry still seats as historical evidence with its own
    // matching recovered digest and never displaces the installed head.
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let historical = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .expect("the superseded publication must seat historically");
    assert_eq!(
        historical.recovered_digest,
        g1_record.publication.expected_recovered_digest
    );
    assert_eq!(historical.head, g1_head);
    assert_eq!(
        registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                &identity,
            )
            .unwrap()
            .generation(),
        &GraphGenerationId::new("g2").unwrap()
    );
}

#[test]
fn cancellation_before_relational_cas_keeps_the_prior_head_current() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("cancel", "work");
    let g1 = manifest(identity.clone(), "g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:g1",
        None,
        'e',
    );
    let first = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    let calls_after_g1 = authority.cas_calls;
    let exact = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    assert_eq!(exact.head, first.head);
    assert_eq!(authority.cas_calls, calls_after_g1);

    let g2 = manifest(identity.clone(), "g2", "g2", vec![], vec![]);
    let g2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:g2",
        Some(first.head),
        'f',
    );
    probe.interruption.store(1, Ordering::SeqCst);
    assert_eq!(
        registered
            .registry
            .publish_verified(
                registration(registered.binding.clone(), temp.path()),
                &mut authority,
                &context,
                &g2_record.publication.key,
                None,
            )
            .unwrap_err(),
        tracedecay_graph_db::GraphDbError::Cancelled
    );
    assert_eq!(authority.cas_calls, calls_after_g1);
    assert_eq!(
        registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                &identity,
            )
            .unwrap()
            .generation(),
        &GraphGenerationId::new("g1").unwrap()
    );
}

/// Cancellation mid-publication is typed and leaves no serveable partial
/// generation. The retry adopts the journaled replay and converges to that
/// exact head, the production interrupt-then-retry journey.
#[test]
fn interrupted_publish_retry_converges_to_the_journaled_head() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("resume", "work");
    let g1 = manifest(identity.clone(), "g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:g1",
        None,
        'e',
    );
    let first = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    let g1_head = first.head.clone();
    let calls_after_g1 = authority.cas_calls;

    let g2 = manifest(identity.clone(), "g2", "g2", vec![], vec![]);
    let g2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:g2",
        Some(g1_head.clone()),
        'f',
    );
    probe.interruption.store(1, Ordering::SeqCst);
    assert_eq!(
        registered
            .registry
            .publish_verified(
                registration(registered.binding.clone(), temp.path()),
                &mut authority,
                &context,
                &g2_record.publication.key,
                None,
            )
            .unwrap_err(),
        tracedecay_graph_db::GraphDbError::Cancelled
    );
    assert_eq!(authority.cas_calls, calls_after_g1);
    assert_eq!(
        registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                &identity,
            )
            .unwrap()
            .generation(),
        &GraphGenerationId::new("g1").unwrap(),
        "a cancelled publication must not expose a partial generation"
    );

    probe.interruption.store(0, Ordering::SeqCst);
    let retried = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g2_record.publication.key,
            None,
        )
        .expect("an interrupted publication must resume from its journaled replay");
    assert_eq!(retried.head.key, g2_record.publication.key);
    assert_eq!(retried.head.sequence.get(), g2_record.sequence.get());
    assert_eq!(
        registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                &identity,
            )
            .unwrap()
            .generation(),
        &GraphGenerationId::new("g2").unwrap()
    );
}

/// A remount can reconstruct the incumbent head with a drifted digest field.
/// Linearization is the publication key: retry must seat that head instead of
/// looping expected-prior-head Conflict.
#[test]
fn own_head_field_drift_on_retry_seats_the_linearized_publication() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("drift", "work");
    let g1 = manifest(identity.clone(), "g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:g1",
        None,
        'a',
    );
    let first = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    let first_head = first.head.clone();
    drop(first);

    let projection_key = g1_record.publication.key.projection.clone();
    let drifted = authority
        .heads
        .get_mut(&projection_key)
        .expect("incumbent head");
    drifted.input_digest = digest('b');
    assert_ne!(drifted, &first_head);

    let retried = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .expect("a linearized own head must seat across digest-field drift");
    assert_eq!(retried.head.key, first_head.key);
    assert_eq!(
        registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                &identity,
            )
            .unwrap()
            .generation(),
        &GraphGenerationId::new("g1").unwrap()
    );
}

/// A foreign marker at or behind the journaled sequence is preserved: recovery
/// may not clear a marker it did not adopt under its own lease.
#[test]
fn foreign_prior_head_is_preserved_as_conflict() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("foreign", "work");
    let g1 = manifest(identity.clone(), "g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:g1",
        None,
        'a',
    );
    let first = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    let g1_head = first.head.clone();

    let g2 = manifest(identity.clone(), "g2", "g2", vec![], vec![]);
    let g2_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g2,
        "publish:g2",
        Some(g1_head.clone()),
        'b',
    );
    let mut foreign = g1_head.clone();
    foreign.key.generation = tracedecay_store::GraphGenerationIdV1::new("foreign-g").unwrap();
    authority
        .heads
        .insert(foreign.key.projection.clone(), foreign.clone());

    let error = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g2_record.publication.key,
            None,
        )
        .unwrap_err();
    let tracedecay_graph_db::GraphDbError::Conflict { context } = error else {
        panic!("a foreign prior head must remain a typed conflict");
    };
    assert_eq!(context.site, "publication.prepare.expected_prior_head");
    assert!(context.expected.is_some());
    assert!(context.actual.is_some());
    assert_eq!(
        authority.heads.get(&foreign.key.projection),
        Some(&foreign),
        "a foreign marker must survive the rejected publication"
    );
    assert_eq!(
        registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                &identity,
            )
            .unwrap()
            .generation(),
        &GraphGenerationId::new("g1").unwrap()
    );
}

/// When the relational CAS reports Conflict but the live head is this
/// publication, completion seats that head instead of looping Conflict.
#[test]
fn cas_conflict_naming_this_publication_seats_the_incumbent_head() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority {
        cas_reports_own_head_as_conflict: true,
        ..RelationalAuthority::default()
    };
    let identity = projection("cas-own", "work");
    let g1 = manifest(identity.clone(), "g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:g1",
        None,
        'a',
    );
    let commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .expect("CAS Conflict that names this publication must seat");
    assert_eq!(commit.head.key, g1_record.publication.key);
    assert_eq!(
        registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), temp.path()),
                &identity,
            )
            .unwrap()
            .generation(),
        &GraphGenerationId::new("g1").unwrap()
    );
}

/// Work-topology publications carry labeled entities with byte-record
/// properties; the verified head must advance for that manifest shape exactly
/// as it does for the plain string-property manifests above.
#[test]
fn labeled_byte_record_entities_reach_a_verified_head() {
    let temp = TempDir::new().unwrap();
    let registered = RegisteredGraph::new_mounted(temp.path()).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection(
        &format!("work-topology:sha256:{}", "2b".repeat(32)),
        "work-topology",
    );
    let task_record = serde_json::json!({
        "task_id": "task.repro",
        "title": "repro",
        "dependencies": [],
    });
    let task = GraphEntity::new(
        GraphEntityId::new(format!("task:{}", "03".repeat(32))).unwrap(),
        BTreeSet::from([tracedecay_graph_db::GraphLabel::new("WorkTask").unwrap()]),
        BTreeMap::from([
            (
                GraphPropertyName::new("task-id").unwrap(),
                GraphProperty::String("task.repro".to_owned()),
            ),
            (
                GraphPropertyName::new("task-record").unwrap(),
                GraphProperty::Bytes(serde_json::to_vec(&task_record).unwrap()),
            ),
        ]),
    )
    .unwrap();
    let generation = format!("work-topology:sha256:{}", "c4".repeat(32));
    let manifest = GraphGenerationManifest::new(
        identity.clone(),
        GraphGenerationId::new(&generation).unwrap(),
        SourceGeneration::new(format!("sha256:{}", "f6".repeat(32))).unwrap(),
        GraphWatermark::new(format!("sha256:{}", "f6".repeat(32))).unwrap(),
        vec![],
        vec![task],
        vec![],
    )
    .unwrap();
    let record = stage_manifest(
        &mut authority,
        &registered.binding,
        &manifest,
        &format!("publish:{generation}"),
        None,
        'a',
    );
    let commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), temp.path()),
            &mut authority,
            &context,
            &record.publication.key,
            None,
        )
        .unwrap();
    assert_eq!(commit.head.key, record.publication.key);
    let snapshot = registered
        .registry
        .verified_snapshot(
            registration(registered.binding.clone(), temp.path()),
            &identity,
        )
        .unwrap();
    assert_eq!(
        snapshot.generation(),
        &GraphGenerationId::new(&generation).unwrap()
    );
}

/// A registration may spell the database file through a symlinked ancestor
/// (macOS reaches `/var` and `/tmp` through `/private/...`). The registry
/// collapses every spelling to the file's one canonical name, while still
/// refusing a store directory that is itself a symlink, so an operation
/// whose lease carries the aliased spelling must publish rather than be
/// refused as a foreign database.
#[cfg(unix)]
#[test]
fn registration_spelled_through_symlinked_ancestor_publishes() {
    let temp = TempDir::new().unwrap();
    let real = temp.path().join("real");
    std::fs::create_dir_all(real.join("store")).unwrap();
    let alias = temp.path().join("alias");
    std::os::unix::fs::symlink(&real, &alias).unwrap();
    let aliased_store = alias.join("store");
    let registered = RegisteredGraph::new_mounted(&aliased_store).unwrap();
    let (control, probe) = control_and_probe();
    let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
    let mut authority = RelationalAuthority::default();
    let identity = projection("alias", "work");
    let g1 = manifest(identity.clone(), "g1", "g1", vec![], vec![]);
    let g1_record = stage_manifest(
        &mut authority,
        &registered.binding,
        &g1,
        "publish:g1",
        None,
        'e',
    );
    let commit = registered
        .registry
        .publish_verified(
            registration(registered.binding.clone(), &aliased_store),
            &mut authority,
            &context,
            &g1_record.publication.key,
            None,
        )
        .unwrap();
    assert_eq!(commit.head.key, g1_record.publication.key);
    assert_eq!(
        registered
            .registry
            .verified_snapshot(
                registration(registered.binding.clone(), &aliased_store),
                &identity,
            )
            .unwrap()
            .generation(),
        &GraphGenerationId::new("g1").unwrap()
    );
}
