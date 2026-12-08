use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use tracedecay_store::runtime::{
    GraphPendingReplayDiscardOutcomeV1, GraphPendingReplayDiscardV1, GraphProjectionIdentityV1,
    GraphPublicationKeyV1, GraphPublicationOperationContextV1,
    GraphPublicationProjectionPageRequestV1, GraphPublicationReplayLookupV1,
    GraphPublicationReplayPageRequestV1, GraphPublicationReplayRecordV1,
    GraphPublicationReplayRetirementV1, GraphPublicationReplayTombstoneV1,
    GraphPublicationRetiredCleanupPageRequestV1, GraphPublicationStoreV1,
    GraphRecoveredGenerationDigestV1, GraphReplayRetirementOutcomeV1,
    GraphRetiredReplayCleanupFinalizeOutcomeV1, GraphVerifiedHeadCasOutcomeV1,
    GraphVerifiedHeadCompareAndSwapV1, GraphVerifiedHeadV1,
    MAX_GRAPH_PUBLICATION_PROJECTION_PAGE_RECORDS_V1, MAX_GRAPH_REPLAY_PAGE_RECORDS_V1,
};

use super::code_graph_namespace::is_code_graph_shard_namespace;
use super::path::canonical_graph_database_file;
use super::publication_support::{
    RegisteredGraphDbOperationV1, check_all, clear_retiring_fence, collect_closure,
    dependency_key_for_binding, locator_from_dependency, locator_from_dependency_in_binding,
    locator_from_key, require_active_replay_evidence, require_head_replay,
    require_projection_binding, retain_lease_closure, validate_exact_dependency_closure,
    validate_replay_cursor,
};
use super::{GraphDbRegistration, GraphDbRegistry, check_registration_request};
use crate::generation::{metadata_manifest_from_source, validate_supplied_rows_binding};
use crate::generation_runtime::{GenerationContentsDeletion, GenerationStageOutcome};
use crate::lease::{
    GenerationLocator, VerifiedGenerationLease, VerifiedGraphSnapshot, generation_lease,
};
use crate::{
    GraphCommit, GraphDb, GraphDbError, GraphDbLeaseV1, GraphGenerationManifestIdentity,
    GraphGenerationReplaySource, GraphGenerationRowSpill, GraphGenerationRows, GraphNamespace,
    GraphProjectionId, GraphProjectionIdentity, GraphReplayCollectionOutcome, SealedStagingRelease,
    SealedStagingRetentionReason, SupersededReplayRetirement, VerifiedGraphCommit,
};

/// A publication whose durable generation proof completed but whose
/// relational verified-head CAS has not yet run.
///
/// This is the boundary that lets a serving gate cover only the atomic swap:
/// everything in here, native staging, the sealed-store build, and the
/// recovered-digest proof, reads the immutable staged generation and writes
/// derived artifacts, so it runs without any publication gate held. The CAS
/// and the read-side lease install in
/// [`GraphDbRegistry::complete_verified_publication`] are the only phases a
/// caller needs to serialize against readers of the freshly published head.
///
/// The retained lease pins the exact mounted database instance the proof ran
/// on; completion re-validates that the lease still names the current
/// registry owner, so a store that was retired and remounted between the two
/// phases answers a typed conflict instead of installing an instance-foreign
/// proof.
pub struct ProvenGraphPublicationV1 {
    database: GraphDbLeaseV1,
    identity: GraphGenerationManifestIdentity,
    dependencies: BTreeMap<GraphProjectionIdentity, Arc<VerifiedGenerationLease>>,
    commit: GraphCommit,
    recovered_digest: GraphRecoveredGenerationDigestV1,
    replay: GraphPublicationReplayRecordV1,
}

/// Outcome of [`GraphDbRegistry::prepare_verified_publication`].
pub enum GraphPublicationPreparationV1 {
    /// The publication was already durably linearized (an idempotent replay
    /// or a historical head); the snapshot is ready and no CAS is pending.
    Settled(Box<VerifiedGraphCommit>),
    /// The durable proof completed; the relational CAS and read-side install
    /// remain, through [`GraphDbRegistry::complete_verified_publication`].
    Proven(Box<ProvenGraphPublicationV1>),
}

/// Fences selected by one superseded-retirement pass whose work has not
/// started. An open failure or an earlier candidate's failure must release
/// these reservations so the next pass can select them again.
///
/// Taking the next candidate transfers its fence to the existing per-item
/// retirement path. This guard never clears that candidate again: another
/// pass may already have reserved it after a per-item refusal released it.
struct SupersededRetirementBatchV1<'a> {
    database: &'a GraphDb,
    reservation: Arc<()>,
    pending: std::vec::IntoIter<(GenerationLocator, GraphPublicationReplayRecordV1)>,
}

impl SupersededRetirementBatchV1<'_> {
    fn is_empty(&self) -> bool {
        self.pending.len() == 0
    }

    fn next(&mut self) -> Option<(GenerationLocator, GraphPublicationReplayRecordV1)> {
        self.pending.next()
    }

    /// An ordinary completion must observe a poisoned generation-state lock
    /// as a typed error, even if the batch was fully consumed.
    fn release_pending(&mut self) -> Result<(), GraphDbError> {
        let mut state = self.database.wait_verified_generations_write()?;
        for (locator, _) in self.pending.as_slice() {
            if state
                .retiring
                .get(locator)
                .is_some_and(|reservation| Arc::ptr_eq(reservation, &self.reservation))
            {
                state.retiring.remove(locator);
            }
        }
        drop(state);
        self.pending = Vec::new().into_iter();
        Ok(())
    }
}

impl Drop for SupersededRetirementBatchV1<'_> {
    fn drop(&mut self) {
        if self.is_empty() {
            return;
        }
        // An early return or unwind still releases healthy reservations.
        // A poisoned state must stay poisoned rather than being edited through
        // an unchecked guard; subsequent graph operations fail closed.
        if let Err(error) = self.release_pending() {
            tracing::warn!(%error, "abandoned graph retirement fences could not be released");
        }
    }
}

impl GraphDbRegistry {
    /// Recovers a dependency-free verified code graph directly from its
    /// sealed derived store and the exact relational head/replay authority.
    ///
    /// This path never resolves or registers the shared mutable staging
    /// database. Any absent, foreign, corrupt, dependency-bearing, or
    /// non-code replay fails closed so the caller can take the ordinary
    /// staging recovery path explicitly.
    #[tracing::instrument(
        name = "graph_db.generation.recover.direct_sealed",
        level = "trace",
        skip_all
    )]
    pub fn recover_verified_sealed_snapshot(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        projection: &GraphProjectionIdentityV1,
    ) -> Result<VerifiedGraphSnapshot, GraphDbError> {
        check_all(&registration, context, "generation.recover.direct_sealed")?;
        require_projection_binding(&registration, projection)?;
        let head = authority
            .verified_head(projection, context)
            .map_err(GraphDbError::from)?
            .ok_or_else(|| {
                GraphDbError::unavailable("graph projection has no relational verified head")
            })?;
        let replay = authority
            .replay(&head.key, context)
            .map_err(GraphDbError::from)?;
        let replay = require_active_replay_evidence(
            replay,
            "verified graph head has no durable active replay",
        )?;
        require_head_replay(&head, &replay)?;
        if !replay.publication.direct_dependency_generations.is_empty() {
            return Err(GraphDbError::unavailable(
                "dependency-bearing graph generation requires staging recovery",
            ));
        }
        let source = crate::generation::checked_decode_replay_source(
            &replay.publication.canonical_replay_source,
            &|| check_all(&registration, context, "generation.recover.direct_sealed"),
        )?;
        let GraphGenerationReplaySource::SealedCodeGeneration(source) = source else {
            return Err(GraphDbError::unavailable(
                "graph replay has no sealed code-generation source",
            ));
        };
        source
            .repository
            .validate()
            .map_err(|error| GraphDbError::invalid(error.to_string()))?;
        source
            .generation
            .validate()
            .map_err(|error| GraphDbError::invalid(error.to_string()))?;

        let locator = locator_from_key(&head.key)?;
        let database_path = canonical_graph_database_file(registration.canonical_path())?;
        let crate::sealed_store::DirectSealedGenerationV1 {
            lease: database,
            identity,
            layered,
        } = crate::sealed_store::open_direct_sealed_generation(
            &database_path,
            locator.projection,
            locator.generation,
            &head.recovered_digest,
            Arc::clone(&registration.authority_lease),
            &|| check_all(&registration, context, "generation.recover.direct_sealed"),
        )?
        .ok_or_else(|| GraphDbError::unavailable("sealed generation store is absent"))?;
        if identity.dependency_closure_digest(&|| {
            check_all(&registration, context, "generation.recover.direct_sealed")
        })? != head.dependency_generation_closure_digest
        {
            return Err(GraphDbError::Corrupt {
                message: "sealed generation dependency closure does not match its verified head"
                    .to_owned(),
            });
        }
        check_all(&registration, context, "generation.recover.direct_sealed")?;
        let lease = generation_lease(&identity, head, BTreeMap::new());
        self.track_direct_sealed_reader(&lease)?;
        Ok(VerifiedGraphSnapshot::new_direct_sealed(
            database, lease, layered,
        ))
    }

    pub fn release_sealed_generation_staging_rows(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        projection: &GraphProjectionIdentityV1,
    ) -> Result<SealedStagingRelease, GraphDbError> {
        check_all(&registration, context, "generation.release_sealed_staging")?;
        require_projection_binding(&registration, projection)?;
        let database = self.resolve(registration.clone())?;
        // This bounded maintenance entrypoint is also the retry clock for an
        // installed sealed reader whose prior non-blocking hibernation pass
        // met an active operation. Identity and receipt stay installed; only
        // idle native engines are released.
        database.reap_idle_sealed_generation_engines(None);
        let relational_head = authority
            .verified_head(projection, context)
            .map_err(GraphDbError::from)?;
        let Some(head) = &relational_head else {
            return Ok(SealedStagingRelease::Retained(
                SealedStagingRetentionReason::NoVerifiedLease,
            ));
        };
        let replay = authority
            .replay(&head.key, context)
            .map_err(GraphDbError::from)?;
        let replay = require_active_replay_evidence(
            replay,
            "verified graph head has no durable active replay",
        )?;
        require_head_replay(head, &replay)?;
        let key = replay.publication.key;
        let direct_dependencies = replay.publication.direct_dependency_generations;
        let canonical_replay_source = replay.publication.canonical_replay_source;
        let relational_recovered_digest = head.recovered_digest.clone();
        if !direct_dependencies.is_empty() {
            return Ok(SealedStagingRelease::Retained(
                SealedStagingRetentionReason::DependencyBearing,
            ));
        }
        let source =
            crate::generation::checked_decode_replay_source(&canonical_replay_source, &|| {
                check_all(&registration, context, "generation.release_sealed_staging")
            })?;
        if !matches!(source, GraphGenerationReplaySource::SealedCodeGeneration(_)) {
            return Ok(SealedStagingRelease::Retained(
                SealedStagingRetentionReason::NoSealedCodeGenerationReplay,
            ));
        }
        let locator = locator_from_key(&key)?;
        // Relational publication evidence (the verified head) is the
        // authority for which sealed artifact may stand in for the staging
        // rows. Release authorizes from that evidence plus the on-disk receipt or a
        // seated reader already in this process. It does not recover or prove
        // the sealed generation; that work belongs to activation.
        if database.installed_verified_generation(&locator)?.is_none()
            && database.staging_generation_commit(&locator)?.is_none()
            && database.sealed_generation_reader(&locator).is_none()
        {
            // No staging commit means there are no rows for this sweep:
            // the generation was sealed straight from its manifest, or a
            // prior release already removed them.
            return Ok(SealedStagingRelease::AlreadyReleased);
        }
        database.release_sealed_generation_staging_rows_with(
            &locator,
            relational_recovered_digest.as_str(),
            &|| check_all(&registration, context, "generation.release_sealed_staging"),
        )
    }

    /// Retire one replay after its sealed code generation has been deleted.
    ///
    /// A matching per-generation projection head is reclaimable because the
    /// deleted code index generation can no longer republish it; so is a
    /// code-shard head whose shard `live_code_shards` proves no live scope
    /// publishes into. Pending
    /// publication, dependency, live-snapshot, known-generation, direct-sealed
    /// reader, and concurrent-retirement guards still retain the native rows.
    #[tracing::instrument(name = "graph_db.replay_pool.retire", level = "trace", skip_all)]
    pub fn retire_one_code_generation_replay(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        generation: &tracedecay_domain::CodeGenerationId,
        sealed_state_digest: &crate::SealedGraphStateDigest,
        live_code_shards: &super::LiveCodeShardsV1,
    ) -> Result<GraphReplayCollectionOutcome, GraphDbError> {
        check_all(&registration, context, "generation.publication")?;
        let database = self.resolve(registration.clone())?;
        let mut projections = Vec::new();
        let mut after = None;
        loop {
            let request = GraphPublicationProjectionPageRequestV1::new(
                registration.binding().shard_id.clone(),
                after.clone(),
                MAX_GRAPH_PUBLICATION_PROJECTION_PAGE_RECORDS_V1,
            )
            .map_err(|error| GraphDbError::invalid(error.to_string()))?;
            let page = authority
                .projection_page(&request, context)
                .map_err(GraphDbError::from)?;
            for projection in &page.projections {
                require_projection_binding(&registration, projection)?;
            }
            projections.extend(page.projections);
            let Some(continuation) = page.continuation else {
                break;
            };
            if after
                .as_ref()
                .is_some_and(|previous| continuation <= *previous)
            {
                return Err(GraphDbError::Corrupt {
                    message: "relational graph projection cursor did not advance".to_owned(),
                });
            }
            after = Some(continuation);
        }

        let mut retained = BTreeSet::new();
        let mut heads = BTreeMap::new();
        let mut candidates = Vec::new();
        let mut retired_cleanup = Vec::new();
        let mut sealed_digest_mismatch = false;
        for projection in projections {
            if let Some(head) = authority
                .verified_head(&projection, context)
                .map_err(GraphDbError::from)?
            {
                heads.insert(locator_from_key(&head.key)?, head);
            }
            if let Some(pending) = authority
                .pending_replay(&projection, context)
                .map_err(GraphDbError::from)?
            {
                retained.insert(locator_from_key(&pending.publication.key)?);
            }
            let mut replay_after = None;
            loop {
                let request = GraphPublicationReplayPageRequestV1::new(
                    projection.clone(),
                    replay_after.clone(),
                    MAX_GRAPH_REPLAY_PAGE_RECORDS_V1,
                )
                .map_err(|error| GraphDbError::invalid(error.to_string()))?;
                let page = authority
                    .replay_page(&request, context)
                    .map_err(GraphDbError::from)?;
                for replay in page.records {
                    if replay.publication.key.projection != projection {
                        return Err(GraphDbError::Corrupt {
                            message: "relational graph replay page escaped its projection"
                                .to_owned(),
                        });
                    }
                    let owner = locator_from_key(&replay.publication.key)?;
                    for dependency in &replay.publication.direct_dependency_generations {
                        retained.insert(locator_from_dependency(&registration, dependency)?);
                    }
                    let source = crate::generation::checked_decode_replay_source(
                        &replay.publication.canonical_replay_source,
                        &|| check_all(&registration, context, "generation.publication"),
                    )?;
                    if let GraphGenerationReplaySource::SealedCodeGeneration(sealed) = &source
                        && &sealed.generation == generation
                    {
                        if &sealed.sealed_state_digest == sealed_state_digest {
                            candidates.push((owner, replay, source));
                        } else {
                            sealed_digest_mismatch = true;
                        }
                    }
                }
                let Some(continuation) = page.continuation else {
                    break;
                };
                validate_replay_cursor(
                    &projection,
                    replay_after.as_ref(),
                    &continuation,
                    "relational graph replay",
                )?;
                replay_after = Some(continuation);
            }
            let mut cleanup_after = None;
            loop {
                let request = GraphPublicationRetiredCleanupPageRequestV1::new(
                    projection.clone(),
                    cleanup_after.clone(),
                    MAX_GRAPH_REPLAY_PAGE_RECORDS_V1,
                )
                .map_err(|error| GraphDbError::invalid(error.to_string()))?;
                let page = authority
                    .retired_cleanup_page(&request, context)
                    .map_err(GraphDbError::from)?;
                for tombstone in page.records {
                    if tombstone.key.projection != projection {
                        return Err(GraphDbError::Corrupt {
                            message: "retired graph cleanup page escaped its projection".to_owned(),
                        });
                    }
                    let source_payload =
                        tombstone.canonical_replay_source.as_ref().ok_or_else(|| {
                            GraphDbError::Corrupt {
                                message: "retired graph cleanup lost its replay source".to_owned(),
                            }
                        })?;
                    let source =
                        crate::generation::checked_decode_replay_source(source_payload, &|| {
                            check_all(&registration, context, "generation.publication")
                        })?;
                    if let GraphGenerationReplaySource::SealedCodeGeneration(sealed) = &source
                        && &sealed.generation == generation
                    {
                        if &sealed.sealed_state_digest == sealed_state_digest {
                            retired_cleanup.push((locator_from_key(&tombstone.key)?, tombstone));
                        } else {
                            sealed_digest_mismatch = true;
                        }
                    }
                }
                let Some(continuation) = page.continuation else {
                    break;
                };
                validate_replay_cursor(
                    &projection,
                    cleanup_after.as_ref(),
                    &continuation,
                    "retired graph cleanup",
                )?;
                cleanup_after = Some(continuation);
            }
        }
        if sealed_digest_mismatch {
            tracing::warn!(
                event = "graph_replay_retire_digest_mismatch",
                generation = generation.as_str(),
                "a journaled replay for this code generation carries a different sealed \
                 digest; retirement conflicts"
            );
            return Err(GraphDbError::conflict(
                "publication.retire_one_code_generation_replay",
            ));
        }
        let candidate_locators = candidates
            .iter()
            .map(|(locator, _, _)| locator.clone())
            .collect::<BTreeSet<_>>();
        // Every verified head is serving authority. A code-shard head stays
        // authority even while its generation is deleted, because one shared
        // projection serves every generation of the scope until a successor
        // publish supersedes it. Only a shard no live scope can publish into
        // will never see that successor, so there, as in per-generation
        // namespaces, a deleted generation's head is disposable.
        retained.extend(
            heads
                .keys()
                .filter(|locator| {
                    let namespace = &locator.projection.namespace;
                    !candidate_locators.contains(*locator)
                        || (is_code_graph_shard_namespace(namespace)
                            && live_code_shards.may_publish_into(namespace))
                })
                .cloned(),
        );
        if candidates.is_empty() {
            for (locator, _) in retired_cleanup {
                if matches!(
                    database.delete_generation_contents(&locator, &|| {
                        check_registration_request(&registration, "publication.retired_cleanup")
                    })?,
                    GenerationContentsDeletion::RetentionPending
                ) {
                    tracing::info!(
                        event = "graph_replay_retirement_pending",
                        generation = generation.as_str(),
                        "retired cleanup deferred until the staging engine is already open"
                    );
                    return Ok(GraphReplayCollectionOutcome::RetentionPending);
                }
            }
            return Ok(GraphReplayCollectionOutcome::Absent);
        }
        let selected = {
            let mut state = database.wait_verified_generations_write()?;
            for head in state.heads.values() {
                if candidate_locators.contains(&head.locator) && Arc::strong_count(head) == 1 {
                    // Once the code index deletes a per-generation head, the
                    // registry's installed pointer is not reader liveness.
                    // Its dependency closure remains protected; any snapshot
                    // clone raises the count and retains the whole lease.
                    for dependency in head.dependencies.values() {
                        retain_lease_closure(dependency, &mut retained);
                    }
                } else {
                    retain_lease_closure(head, &mut retained);
                }
            }
            for (locator, weak) in &state.known {
                let installed_candidate_without_reader = candidate_locators.contains(locator)
                    && weak.strong_count() == 1
                    && state.heads.values().any(|head| head.locator == *locator);
                if !installed_candidate_without_reader && weak.upgrade().is_some() {
                    retained.insert(locator.clone());
                }
            }
            // Direct-sealed readers bypass this database's generation state
            // entirely; their liveness is tracked on the registry.
            retained.extend(self.live_direct_sealed_locators()?);
            let selected = candidates.into_iter().find(|(locator, _, _)| {
                !retained.contains(locator) && !state.retiring.contains_key(locator)
            });
            if let Some((locator, _, _)) = &selected {
                state.retiring.insert(locator.clone(), Arc::new(()));
            }
            selected
        };
        let Some((locator, replay, source)) = selected else {
            tracing::debug!(
                event = "graph_replay_retirement_retained",
                generation = generation.as_str(),
                "every replay for this code generation is still referenced; nothing retires"
            );
            return Ok(GraphReplayCollectionOutcome::Retained);
        };
        tracing::debug!(
            event = "graph_replay_retirement_selected",
            generation = generation.as_str(),
            graph_generation = %locator.generation,
            replay_sequence = replay.sequence.get(),
            "unreferenced sealed code-generation replay selected for retirement"
        );
        let retirement = match GraphPublicationReplayRetirementV1::new(
            replay.publication.key.clone(),
            replay.publication.input_digest.clone(),
            replay
                .publication
                .dependency_generation_closure_digest
                .clone(),
            replay.publication.direct_dependency_generations.clone(),
            replay.publication.expected_prior_head.clone(),
            replay.publication.expected_recovered_digest.clone(),
            replay.publication.canonical_replay_source_digest.clone(),
        ) {
            Ok(retirement) => retirement,
            Err(error) => {
                clear_retiring_fence(&database, &locator)?;
                return Err(GraphDbError::invalid(error.to_string()));
            }
        };
        let selected_head = heads.get(&locator);
        let retirement_outcome = match selected_head {
            Some(head) => authority.retire_verified_head_replay(&retirement, head, context),
            None => authority.retire_replay(&retirement, context),
        };
        let retirement_outcome = match retirement_outcome {
            Ok(outcome) => outcome,
            Err(error) => {
                clear_retiring_fence(&database, &locator)?;
                return Err(GraphDbError::from(error));
            }
        };
        match retirement_outcome {
            GraphReplayRetirementOutcomeV1::Retired(_)
            | GraphReplayRetirementOutcomeV1::ExactReplay(_) => {
                if selected_head.is_some() {
                    tracing::info!(
                        event = "graph_replay_head_retired",
                        generation = generation.as_str(),
                        graph_generation = %locator.generation,
                        replay_sequence = replay.sequence.get(),
                        "verified per-generation graph replay head retired"
                    );
                }
                // Retirement is the linearization point. A failure after it
                // may leak derived bytes, but cannot destroy the source of an
                // active relational replay. A hibernated engine must not be
                // opened here: keep the queue entry and finish native delete
                // on a later tick that already holds the engine open.
                let deletion = match database.delete_generation_contents(&locator, &|| {
                    check_registration_request(&registration, "publication.replay_retirement")
                }) {
                    Ok(deletion) => deletion,
                    Err(error) => {
                        clear_retiring_fence(&database, &locator)?;
                        return Err(error);
                    }
                };
                if matches!(deletion, GenerationContentsDeletion::RetentionPending) {
                    clear_retiring_fence(&database, &locator)?;
                    tracing::info!(
                        event = "graph_replay_retirement_pending",
                        generation = generation.as_str(),
                        graph_generation = %locator.generation,
                        "native row delete deferred until the staging engine is already open"
                    );
                    return Ok(GraphReplayCollectionOutcome::RetentionPending);
                }
                Ok(GraphReplayCollectionOutcome::Retired(Box::new(source)))
            }
            GraphReplayRetirementOutcomeV1::CurrentVerifiedHead { .. }
            | GraphReplayRetirementOutcomeV1::PendingReplay { .. } => {
                clear_retiring_fence(&database, &locator)?;
                Ok(GraphReplayCollectionOutcome::Retained)
            }
            GraphReplayRetirementOutcomeV1::Conflict => {
                clear_retiring_fence(&database, &locator)?;
                tracing::warn!(
                    event = "graph_replay_retirement_conflict",
                    generation = generation.as_str(),
                    graph_generation = %locator.generation,
                    replay_sequence = replay.sequence.get(),
                    "relational replay retirement conflicted with a concurrent authority change"
                );
                Err(GraphDbError::conflict(
                    "publication.retire_one_code_generation_replay",
                ))
            }
            GraphReplayRetirementOutcomeV1::Missing => {
                clear_retiring_fence(&database, &locator)?;
                Err(GraphDbError::Corrupt {
                    message: "graph replay disappeared during exact retirement".to_owned(),
                })
            }
        }
    }

    /// Discard one interrupted publication: the journaled pending replay row
    /// a dead publisher can never complete, plus whatever partial native
    /// generation contents its interrupted staging left behind. The target
    /// is named by the exact observed record (compare-and-swap shaped), so a
    /// row that completed, was superseded, or was re-journaled since the
    /// diagnosis is refused with its evidence instead of deleted. On
    /// `Discarded` the journal position is open again and a fresh replay for
    /// the same generation can be journaled and published (issue #765).
    #[tracing::instrument(
        name = "graph_db.generation.discard_interrupted",
        level = "trace",
        skip_all
    )]
    pub fn discard_interrupted_publication(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        pending: &GraphPublicationReplayRecordV1,
    ) -> Result<GraphPendingReplayDiscardOutcomeV1, GraphDbError> {
        let operation = self.registered_operation(registration.clone())?;
        operation.check(self, context)?;
        require_projection_binding(&registration, &pending.publication.key.projection)?;
        let database = operation.database().clone();
        let locator = locator_from_key(&pending.publication.key)?;
        // Fence the generation against concurrent recover/open while its
        // journal row and stored rows are removed, and refuse while anything
        // live still retains it: a retained pending generation means an
        // in-flight publisher on this instance still holds its proof lease.
        {
            let mut state = database.wait_verified_generations_write()?;
            if state.retains(&locator) || state.retiring.contains_key(&locator) {
                return Err(GraphDbError::conflict(
                    "publication.discard_interrupted.generation_retained",
                ));
            }
            state.retiring.insert(locator.clone(), Arc::new(()));
        }
        let request = GraphPendingReplayDiscardV1 {
            key: pending.publication.key.clone(),
            sequence: pending.sequence,
        };
        let outcome = match authority.discard_pending_replay(&request, context) {
            Ok(outcome) => outcome,
            Err(error) => {
                clear_retiring_fence(&database, &locator)?;
                return Err(GraphDbError::from(error));
            }
        };
        if matches!(outcome, GraphPendingReplayDiscardOutcomeV1::Discarded(_)) {
            // The journal discard is the linearization point. A failure here
            // may leak partial staged rows, but the reopened journal position
            // means the next publication of this generation restages them.
            let deletion = match database.delete_generation_contents(&locator, &|| {
                check_registration_request(&registration, "publication.interrupted_discard")
            }) {
                Ok(deletion) => deletion,
                Err(error) => {
                    clear_retiring_fence(&database, &locator)?;
                    return Err(error);
                }
            };
            if matches!(deletion, GenerationContentsDeletion::RetentionPending) {
                tracing::info!(
                    event = "graph_interrupted_publication_cleanup_pending",
                    generation = %locator.generation,
                    reason = "staging_engine_hibernated",
                    "interrupted publication rows remain for a later open cleanup"
                );
            }
        }
        clear_retiring_fence(&database, &locator)?;
        Ok(outcome)
    }

    #[tracing::instrument(name = "graph_db.replay_pool.finalize", level = "trace", skip_all)]
    pub fn finalize_one_code_generation_replay_cleanup(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        generation: &tracedecay_domain::CodeGenerationId,
        sealed_state_digest: &crate::SealedGraphStateDigest,
    ) -> Result<bool, GraphDbError> {
        check_all(&registration, context, "generation.publication")?;
        let mut projection_after = None;
        loop {
            let request = GraphPublicationProjectionPageRequestV1::new(
                registration.binding().shard_id.clone(),
                projection_after.clone(),
                MAX_GRAPH_PUBLICATION_PROJECTION_PAGE_RECORDS_V1,
            )
            .map_err(|error| GraphDbError::invalid(error.to_string()))?;
            let page = authority
                .projection_page(&request, context)
                .map_err(GraphDbError::from)?;
            for projection in page.projections {
                require_projection_binding(&registration, &projection)?;
                let mut cleanup_after = None;
                loop {
                    let request = GraphPublicationRetiredCleanupPageRequestV1::new(
                        projection.clone(),
                        cleanup_after.clone(),
                        MAX_GRAPH_REPLAY_PAGE_RECORDS_V1,
                    )
                    .map_err(|error| GraphDbError::invalid(error.to_string()))?;
                    let cleanup = authority
                        .retired_cleanup_page(&request, context)
                        .map_err(GraphDbError::from)?;
                    for tombstone in cleanup.records {
                        if tombstone.key.projection != projection {
                            return Err(GraphDbError::Corrupt {
                                message: "retired graph cleanup page escaped its projection"
                                    .to_owned(),
                            });
                        }
                        let payload =
                            tombstone.canonical_replay_source.as_ref().ok_or_else(|| {
                                GraphDbError::Corrupt {
                                    message: "retired graph cleanup lost its replay source"
                                        .to_owned(),
                                }
                            })?;
                        let source =
                            crate::generation::checked_decode_replay_source(payload, &|| {
                                check_all(&registration, context, "generation.publication")
                            })?;
                        if let GraphGenerationReplaySource::SealedCodeGeneration(source) = source
                            && &source.generation == generation
                        {
                            if &source.sealed_state_digest != sealed_state_digest {
                                tracing::warn!(
                                    event = "graph_replay_cleanup_digest_mismatch",
                                    generation = generation.as_str(),
                                    "retired cleanup for this code generation carries a \
                                     different sealed digest; finalization conflicts"
                                );
                                return Err(GraphDbError::conflict(
                                    "publication.finalize_one_code_generation_replay_cleanup",
                                ));
                            }
                            return match authority
                                .finalize_retired_replay_cleanup(&tombstone.retirement(), context)
                                .map_err(GraphDbError::from)?
                            {
                                GraphRetiredReplayCleanupFinalizeOutcomeV1::Finalized(_)
                                | GraphRetiredReplayCleanupFinalizeOutcomeV1::ExactReplay(_) => {
                                    Ok(true)
                                }
                                GraphRetiredReplayCleanupFinalizeOutcomeV1::Conflict => {
                                    tracing::warn!(
                                        event = "graph_replay_cleanup_finalize_conflict",
                                        generation = generation.as_str(),
                                        "retired replay cleanup finalization conflicted"
                                    );
                                    Err(GraphDbError::conflict(
                                        "publication.finalize_one_code_generation_replay_cleanup",
                                    ))
                                }
                                GraphRetiredReplayCleanupFinalizeOutcomeV1::Missing => {
                                    Err(GraphDbError::Corrupt {
                                        message:
                                            "retired graph cleanup disappeared before finalization"
                                                .to_owned(),
                                    })
                                }
                            };
                        }
                    }
                    let Some(continuation) = cleanup.continuation else {
                        break;
                    };
                    validate_replay_cursor(
                        &projection,
                        cleanup_after.as_ref(),
                        &continuation,
                        "retired graph cleanup",
                    )?;
                    cleanup_after = Some(continuation);
                }
            }
            let Some(continuation) = page.continuation else {
                return Ok(false);
            };
            require_projection_binding(&registration, &continuation)?;
            if projection_after
                .as_ref()
                .is_some_and(|previous| continuation <= *previous)
            {
                return Err(GraphDbError::Corrupt {
                    message: "relational graph projection cursor did not advance".to_owned(),
                });
            }
            projection_after = Some(continuation);
        }
    }

    /// Retires every superseded replay of one projection now that a newer
    /// verified head is installed.
    ///
    /// Publishing generation N+1 supersedes N through the verified-head
    /// compare-and-swap, but N's journal row, native staging rows, and sealed
    /// artifact stayed on disk until code-index retention happened to delete
    /// the code generation naming them, and projections with no code-index
    /// owner (session git evidence, memory relations) never retired at all.
    /// This is the ordinary reclaim: every active replay of `projection`
    /// other than the head that is not pending, not a dependency of any
    /// active replay, and not retained by a live reader is tombstoned, its
    /// generation contents deleted, and its cleanup finalized. Retained
    /// replays are counted and revisited by the next pass; a tombstone left
    /// by an earlier interrupted retirement finishes here too.
    ///
    /// A sealed code generation retired here is still on disk in the code
    /// index; its later retention pass finds the replay absent and unlinks the
    /// replay-pool copy, the same order it already handles.
    #[tracing::instrument(
        name = "graph_db.replay_pool.retire_superseded",
        level = "trace",
        skip_all
    )]
    pub fn retire_superseded_projection_replays(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        projection: &GraphProjectionIdentityV1,
    ) -> Result<SupersededReplayRetirement, GraphDbError> {
        let operation = self.registered_operation(registration)?;
        self.retire_superseded_projection_replays_inner(&operation, authority, context, projection)
    }

    /// [`Self::retire_superseded_projection_replays`] through an
    /// already-issued, registry-validated graph lease.
    pub fn retire_superseded_projection_replays_with_lease(
        &self,
        database: &GraphDbLeaseV1,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        projection: &GraphProjectionIdentityV1,
    ) -> Result<SupersededReplayRetirement, GraphDbError> {
        let operation = self.registered_operation_with_lease(database)?;
        self.retire_superseded_projection_replays_inner(&operation, authority, context, projection)
    }

    /// Reclaims sealed code generations the journal no longer names, returning
    /// how many artifacts left the disk.
    ///
    /// Ordinary retirement is driven by a journaled replay or tombstone, so a
    /// sealed artifact whose journal record is gone (a relational reset, or a
    /// record lost by an earlier build) is never revisited and holds its bytes
    /// forever. This census retains every generation that is a verified head,
    /// a pending or active replay, a dependency of either, or a retired replay
    /// still awaiting cleanup, plus everything the process holds in memory,
    /// and removes the rest. The caller must exclude publication to this
    /// shard for the duration: the journal-then-seal order is what makes an
    /// unnamed artifact unreachable rather than not-yet-journaled.
    #[tracing::instrument(
        name = "graph_db.sealed_store.reclaim_unjournaled",
        level = "trace",
        skip_all
    )]
    pub fn reclaim_unjournaled_sealed_generations(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
    ) -> Result<usize, GraphDbError> {
        let operation = self.registered_operation(registration)?;
        operation.check(self, context)?;
        let database = operation.database().clone();
        let mut retained = BTreeSet::new();
        let mut projection_after = None;
        loop {
            let request = GraphPublicationProjectionPageRequestV1::new(
                operation.binding().shard_id.clone(),
                projection_after.clone(),
                MAX_GRAPH_PUBLICATION_PROJECTION_PAGE_RECORDS_V1,
            )
            .map_err(|error| GraphDbError::invalid(error.to_string()))?;
            let page = authority
                .projection_page(&request, context)
                .map_err(GraphDbError::from)?;
            for projection in page.projections {
                operation.require_projection_binding(&projection)?;
                if let Some(head) = authority
                    .verified_head(&projection, context)
                    .map_err(GraphDbError::from)?
                {
                    retained.insert(locator_from_key(&head.key)?);
                }
                if let Some(pending) = authority
                    .pending_replay(&projection, context)
                    .map_err(GraphDbError::from)?
                {
                    retained.insert(locator_from_key(&pending.publication.key)?);
                    for dependency in &pending.publication.direct_dependency_generations {
                        retained.insert(locator_from_dependency_in_binding(
                            operation.binding(),
                            dependency,
                        )?);
                    }
                }
                let mut replay_after = None;
                loop {
                    let request = GraphPublicationReplayPageRequestV1::new(
                        projection.clone(),
                        replay_after.clone(),
                        MAX_GRAPH_REPLAY_PAGE_RECORDS_V1,
                    )
                    .map_err(|error| GraphDbError::invalid(error.to_string()))?;
                    let page = authority
                        .replay_page(&request, context)
                        .map_err(GraphDbError::from)?;
                    for replay in page.records {
                        if replay.publication.key.projection != projection {
                            return Err(GraphDbError::Corrupt {
                                message: "relational graph replay page escaped its projection"
                                    .to_owned(),
                            });
                        }
                        retained.insert(locator_from_key(&replay.publication.key)?);
                        for dependency in &replay.publication.direct_dependency_generations {
                            retained.insert(locator_from_dependency_in_binding(
                                operation.binding(),
                                dependency,
                            )?);
                        }
                    }
                    let Some(continuation) = page.continuation else {
                        break;
                    };
                    validate_replay_cursor(
                        &projection,
                        replay_after.as_ref(),
                        &continuation,
                        "relational graph replay",
                    )?;
                    replay_after = Some(continuation);
                }
                let mut cleanup_after = None;
                loop {
                    let request = GraphPublicationRetiredCleanupPageRequestV1::new(
                        projection.clone(),
                        cleanup_after.clone(),
                        MAX_GRAPH_REPLAY_PAGE_RECORDS_V1,
                    )
                    .map_err(|error| GraphDbError::invalid(error.to_string()))?;
                    let page = authority
                        .retired_cleanup_page(&request, context)
                        .map_err(GraphDbError::from)?;
                    for tombstone in page.records {
                        if tombstone.key.projection != projection {
                            return Err(GraphDbError::Corrupt {
                                message: "retired graph cleanup page escaped its projection"
                                    .to_owned(),
                            });
                        }
                        retained.insert(locator_from_key(&tombstone.key)?);
                    }
                    let Some(continuation) = page.continuation else {
                        break;
                    };
                    validate_replay_cursor(
                        &projection,
                        cleanup_after.as_ref(),
                        &continuation,
                        "retired graph cleanup",
                    )?;
                    cleanup_after = Some(continuation);
                }
            }
            let Some(continuation) = page.continuation else {
                break;
            };
            operation.require_projection_binding(&continuation)?;
            if projection_after
                .as_ref()
                .is_some_and(|previous| continuation <= *previous)
            {
                return Err(GraphDbError::Corrupt {
                    message: "relational graph projection cursor did not advance".to_owned(),
                });
            }
            projection_after = Some(continuation);
        }
        retained.extend(self.live_direct_sealed_locators()?);
        operation.check(self, context)?;
        let reclaimed = database.retire_unjournaled_sealed_generations(retained)?;
        if reclaimed > 0 {
            tracing::info!(
                event = "graph_unjournaled_sealed_generations_reclaimed",
                reclaimed,
                "reclaimed sealed generations no journal record names"
            );
        }
        Ok(reclaimed)
    }

    fn retire_superseded_projection_replays_inner(
        &self,
        operation: &RegisteredGraphDbOperationV1,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        projection: &GraphProjectionIdentityV1,
    ) -> Result<SupersededReplayRetirement, GraphDbError> {
        operation.check(self, context)?;
        operation.require_projection_binding(projection)?;
        let database = operation.database().clone();
        let Some(head) = authority
            .verified_head(projection, context)
            .map_err(GraphDbError::from)?
        else {
            // No head means nothing is superseded, so nothing new may be
            // retired. A tombstone retired before the head went away is
            // already linearized, though, and this sweep is its only
            // finalizer: skipping it would strand its sealed artifact.
            return self.finish_headless_retired_tombstones(
                &database, operation, authority, context, projection,
            );
        };
        let head_locator = locator_from_key(&head.key)?;

        // Census the whole shard: a superseded generation of this projection
        // may still be a dependency of another projection's active replay.
        let mut retained = BTreeSet::new();
        let mut candidates = Vec::new();
        let mut stale_tombstones = Vec::new();
        let mut projection_after = None;
        loop {
            let request = GraphPublicationProjectionPageRequestV1::new(
                operation.binding().shard_id.clone(),
                projection_after.clone(),
                MAX_GRAPH_PUBLICATION_PROJECTION_PAGE_RECORDS_V1,
            )
            .map_err(|error| GraphDbError::invalid(error.to_string()))?;
            let page = authority
                .projection_page(&request, context)
                .map_err(GraphDbError::from)?;
            for census_projection in page.projections {
                operation.require_projection_binding(&census_projection)?;
                if let Some(installed) = authority
                    .verified_head(&census_projection, context)
                    .map_err(GraphDbError::from)?
                {
                    retained.insert(locator_from_key(&installed.key)?);
                }
                if let Some(pending) = authority
                    .pending_replay(&census_projection, context)
                    .map_err(GraphDbError::from)?
                {
                    retained.insert(locator_from_key(&pending.publication.key)?);
                }
                let is_target = census_projection == *projection;
                let mut replay_after = None;
                loop {
                    let request = GraphPublicationReplayPageRequestV1::new(
                        census_projection.clone(),
                        replay_after.clone(),
                        MAX_GRAPH_REPLAY_PAGE_RECORDS_V1,
                    )
                    .map_err(|error| GraphDbError::invalid(error.to_string()))?;
                    let page = authority
                        .replay_page(&request, context)
                        .map_err(GraphDbError::from)?;
                    for replay in page.records {
                        if replay.publication.key.projection != census_projection {
                            return Err(GraphDbError::Corrupt {
                                message: "relational graph replay page escaped its projection"
                                    .to_owned(),
                            });
                        }
                        for dependency in &replay.publication.direct_dependency_generations {
                            retained.insert(locator_from_dependency_in_binding(
                                operation.binding(),
                                dependency,
                            )?);
                        }
                        if is_target {
                            let owner = locator_from_key(&replay.publication.key)?;
                            if owner != head_locator {
                                candidates.push((owner, replay));
                            }
                        }
                    }
                    let Some(continuation) = page.continuation else {
                        break;
                    };
                    validate_replay_cursor(
                        &census_projection,
                        replay_after.as_ref(),
                        &continuation,
                        "relational graph replay",
                    )?;
                    replay_after = Some(continuation);
                }
                if !is_target {
                    continue;
                }
                let mut cleanup_after = None;
                loop {
                    let request = GraphPublicationRetiredCleanupPageRequestV1::new(
                        census_projection.clone(),
                        cleanup_after.clone(),
                        MAX_GRAPH_REPLAY_PAGE_RECORDS_V1,
                    )
                    .map_err(|error| GraphDbError::invalid(error.to_string()))?;
                    let page = authority
                        .retired_cleanup_page(&request, context)
                        .map_err(GraphDbError::from)?;
                    for tombstone in page.records {
                        if tombstone.key.projection != census_projection {
                            return Err(GraphDbError::Corrupt {
                                message: "retired graph cleanup page escaped its projection"
                                    .to_owned(),
                            });
                        }
                        stale_tombstones.push((locator_from_key(&tombstone.key)?, tombstone));
                    }
                    let Some(continuation) = page.continuation else {
                        break;
                    };
                    validate_replay_cursor(
                        &census_projection,
                        cleanup_after.as_ref(),
                        &continuation,
                        "retired graph cleanup",
                    )?;
                    cleanup_after = Some(continuation);
                }
            }
            let Some(continuation) = page.continuation else {
                break;
            };
            operation.require_projection_binding(&continuation)?;
            if projection_after
                .as_ref()
                .is_some_and(|previous| continuation <= *previous)
            {
                return Err(GraphDbError::Corrupt {
                    message: "relational graph projection cursor did not advance".to_owned(),
                });
            }
            projection_after = Some(continuation);
        }

        let mut receipt = SupersededReplayRetirement::default();
        let reservation = Arc::new(());
        // Liveness is decided under the generation-state lock, and every
        // selected candidate is fenced there so a concurrent recover or open
        // cannot seat it while its rows disappear.
        let selected = {
            let mut state = database.wait_verified_generations_write()?;
            for lease in state.heads.values() {
                retain_lease_closure(lease, &mut retained);
            }
            for (locator, weak) in &state.known {
                if weak.upgrade().is_some() {
                    retained.insert(locator.clone());
                }
            }
            retained.extend(self.live_direct_sealed_locators()?);
            candidates.sort_by_key(|(_, replay)| replay.sequence);
            let mut selected = Vec::with_capacity(candidates.len());
            for (locator, replay) in candidates {
                if retained.contains(&locator) || state.retiring.contains_key(&locator) {
                    receipt.retained += 1;
                    continue;
                }
                state
                    .retiring
                    .insert(locator.clone(), Arc::clone(&reservation));
                selected.push((locator, replay));
            }
            selected
        };
        let mut selected = SupersededRetirementBatchV1 {
            database: &database,
            reservation,
            pending: selected.into_iter(),
        };
        // Same policy as the staging-row release sweep: a hibernated engine
        // used to defer every native delete to "a later tick that already
        // holds the engine open", and on a project nobody publishes to again
        // that tick never comes. Deleting the rows is exactly the work that
        // makes the next open cheaper, so when there is work it is worth one
        // open now, and the engine goes straight back to hibernation after.
        // A clean projection never opens anything.
        let opened_for_retirement = (!selected.is_empty()
            || stale_tombstones
                .iter()
                .any(|(locator, _)| *locator != head_locator))
            && !database.native_engine_open()?;
        if opened_for_retirement {
            database.ensure_opened()?;
        }
        let receipt = self.finish_superseded_retirement(
            &database,
            operation,
            authority,
            context,
            projection,
            &head,
            &head_locator,
            &mut selected,
            stale_tombstones,
            receipt,
        );
        // Release unvisited fences before hibernation can retire the native
        // generation state. The current item already settled its own fence.
        // On the success path a poisoned lock must be returned as a typed
        // failure, not silently recovered in the batch destructor. Preserve
        // the original retirement error when both operations fail.
        let cleanup = selected.release_pending();
        drop(selected);
        if opened_for_retirement && let Err(error) = database.hibernate_if_lazy() {
            tracing::warn!(
                %error,
                namespace = projection.namespace.as_str(),
                projection = projection.projection.as_str(),
                "staging engine opened for superseded retirement could not hibernate again"
            );
        }
        match (receipt, cleanup) {
            (Err(error), _) => Err(error),
            (Ok(_), Err(error)) => Err(error),
            (Ok(receipt), Ok(())) => Ok(receipt),
        }
    }

    /// Finalizes the durable retirement tombstones of a projection that has
    /// no verified head (its head was itself retired, or never installed).
    /// Only tombstones that already exist are finished; no replay record is
    /// newly retired, so a headless projection never authorizes deleting a
    /// generation the journal has not already decided to drop.
    fn finish_headless_retired_tombstones(
        &self,
        database: &GraphDb,
        operation: &RegisteredGraphDbOperationV1,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        projection: &GraphProjectionIdentityV1,
    ) -> Result<SupersededReplayRetirement, GraphDbError> {
        let mut tombstones = Vec::new();
        let mut cleanup_after = None;
        loop {
            let request = GraphPublicationRetiredCleanupPageRequestV1::new(
                projection.clone(),
                cleanup_after.clone(),
                MAX_GRAPH_REPLAY_PAGE_RECORDS_V1,
            )
            .map_err(|error| GraphDbError::invalid(error.to_string()))?;
            let page = authority
                .retired_cleanup_page(&request, context)
                .map_err(GraphDbError::from)?;
            for tombstone in page.records {
                if tombstone.key.projection != *projection {
                    return Err(GraphDbError::Corrupt {
                        message: "retired graph cleanup page escaped its projection".to_owned(),
                    });
                }
                tombstones.push((locator_from_key(&tombstone.key)?, tombstone));
            }
            let Some(continuation) = page.continuation else {
                break;
            };
            validate_replay_cursor(
                projection,
                cleanup_after.as_ref(),
                &continuation,
                "retired graph cleanup",
            )?;
            cleanup_after = Some(continuation);
        }
        let mut receipt = SupersededReplayRetirement::default();
        if tombstones.is_empty() {
            return Ok(receipt);
        }
        let opened_for_retirement = !database.native_engine_open()?;
        if opened_for_retirement {
            database.ensure_opened()?;
        }
        let mut finished = Ok(());
        for (locator, tombstone) in tombstones {
            finished = Self::finish_retired_replay(
                database,
                &|| operation.check(self, context),
                authority,
                context,
                &locator,
                &tombstone.retirement(),
                &mut receipt,
            );
            if finished.is_err() {
                break;
            }
        }
        if opened_for_retirement && let Err(error) = database.hibernate_if_lazy() {
            tracing::warn!(
                %error,
                namespace = projection.namespace.as_str(),
                projection = projection.projection.as_str(),
                "staging engine opened for headless tombstone cleanup could not hibernate again"
            );
        }
        finished.map(|()| receipt)
    }

    /// Runs the retirements the census selected, with the engine already in
    /// whatever state the caller decided on.
    #[allow(clippy::too_many_arguments)]
    fn finish_superseded_retirement(
        &self,
        database: &GraphDb,
        operation: &RegisteredGraphDbOperationV1,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        projection: &GraphProjectionIdentityV1,
        head: &GraphVerifiedHeadV1,
        head_locator: &GenerationLocator,
        selected: &mut SupersededRetirementBatchV1<'_>,
        stale_tombstones: Vec<(GenerationLocator, GraphPublicationReplayTombstoneV1)>,
        mut receipt: SupersededReplayRetirement,
    ) -> Result<SupersededReplayRetirement, GraphDbError> {
        while let Some((locator, replay)) = selected.next() {
            let retirement = match GraphPublicationReplayRetirementV1::new(
                replay.publication.key.clone(),
                replay.publication.input_digest.clone(),
                replay
                    .publication
                    .dependency_generation_closure_digest
                    .clone(),
                replay.publication.direct_dependency_generations.clone(),
                replay.publication.expected_prior_head.clone(),
                replay.publication.expected_recovered_digest.clone(),
                replay.publication.canonical_replay_source_digest.clone(),
            ) {
                Ok(retirement) => retirement,
                Err(error) => {
                    clear_retiring_fence(database, &locator)?;
                    return Err(GraphDbError::invalid(error.to_string()));
                }
            };
            // Every retirement step is its own durable commit.
            let outcome = match authority.retire_replay(&retirement, &context.next_commit()) {
                Ok(outcome) => outcome,
                Err(error) => {
                    clear_retiring_fence(database, &locator)?;
                    return Err(GraphDbError::from(error));
                }
            };
            match outcome {
                GraphReplayRetirementOutcomeV1::Retired(_)
                | GraphReplayRetirementOutcomeV1::ExactReplay(_) => {
                    tracing::info!(
                        event = "graph_superseded_replay_retired",
                        namespace = projection.namespace.as_str(),
                        projection = projection.projection.as_str(),
                        graph_generation = %locator.generation,
                        replay_sequence = replay.sequence.get(),
                        head_generation = head.key.generation.as_str(),
                        "superseded graph replay retired behind the installed head"
                    );
                    Self::finish_retired_replay(
                        database,
                        &|| operation.check(self, context),
                        authority,
                        context,
                        &locator,
                        &retirement,
                        &mut receipt,
                    )?;
                }
                GraphReplayRetirementOutcomeV1::CurrentVerifiedHead { .. }
                | GraphReplayRetirementOutcomeV1::PendingReplay { .. } => {
                    clear_retiring_fence(database, &locator)?;
                    receipt.retained += 1;
                }
                GraphReplayRetirementOutcomeV1::Conflict => {
                    clear_retiring_fence(database, &locator)?;
                    tracing::warn!(
                        event = "graph_superseded_replay_retirement_conflict",
                        namespace = projection.namespace.as_str(),
                        projection = projection.projection.as_str(),
                        graph_generation = %locator.generation,
                        "superseded replay retirement conflicted with a concurrent authority \
                         change; the next pass revisits it"
                    );
                    receipt.retained += 1;
                }
                GraphReplayRetirementOutcomeV1::Missing => {
                    clear_retiring_fence(database, &locator)?;
                    return Err(GraphDbError::Corrupt {
                        message: "graph replay disappeared during superseded retirement".to_owned(),
                    });
                }
            }
        }
        for (locator, tombstone) in stale_tombstones {
            if locator == *head_locator {
                continue;
            }
            Self::finish_retired_replay(
                database,
                &|| operation.check(self, context),
                authority,
                context,
                &locator,
                &tombstone.retirement(),
                &mut receipt,
            )?;
        }
        Ok(receipt)
    }

    /// Completes one relational retirement: delete the generation's native
    /// rows and sealed artifact, then finalize the tombstone so the journal
    /// row and its replay payload go too. Retirement was the linearization
    /// point; a failure here leaks derived bytes the next pass reclaims but
    /// never the source of an active replay.
    fn finish_retired_replay(
        database: &GraphDb,
        check: &dyn Fn() -> Result<(), GraphDbError>,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        locator: &GenerationLocator,
        retirement: &GraphPublicationReplayRetirementV1,
        receipt: &mut SupersededReplayRetirement,
    ) -> Result<(), GraphDbError> {
        let deletion = match database.delete_generation_contents(locator, check) {
            Ok(deletion) => deletion,
            Err(error) => {
                clear_retiring_fence(database, locator)?;
                return Err(error);
            }
        };
        if matches!(deletion, GenerationContentsDeletion::RetentionPending) {
            clear_retiring_fence(database, locator)?;
            receipt.pending += 1;
            return Ok(());
        }
        match authority
            .finalize_retired_replay_cleanup(retirement, &context.next_commit())
            .map_err(GraphDbError::from)?
        {
            GraphRetiredReplayCleanupFinalizeOutcomeV1::Finalized(_)
            | GraphRetiredReplayCleanupFinalizeOutcomeV1::ExactReplay(_) => {
                receipt.retired += 1;
            }
            GraphRetiredReplayCleanupFinalizeOutcomeV1::Conflict => {
                tracing::warn!(
                    event = "graph_superseded_replay_cleanup_conflict",
                    graph_generation = %locator.generation,
                    "superseded replay cleanup finalization conflicted; the tombstone stays \
                     for the next pass"
                );
                receipt.pending += 1;
            }
            GraphRetiredReplayCleanupFinalizeOutcomeV1::Missing => {
                // A concurrent code-generation reconcile finalized the same
                // tombstone between our retirement and this finalize.
                receipt.retired += 1;
            }
        }
        Ok(())
    }

    /// Publishes the journaled replay behind `publication_key` through the
    /// one crash-safe first-publish protocol: apply the graph batch as
    /// unverified projection work, close and reopen the database file,
    /// recompute the recovered generation digest from actual rows, and only
    /// then advance the relational verified head by compare-and-swap. A
    /// successful WAL sync during the apply is not a publication receipt;
    /// nothing is served until the recovered digest matches.
    ///
    /// A supplied manifest carries the native rows already in the caller's
    /// hands (a sealed code generation's projection, or a manifest whose
    /// canonical source is metadata-only) so first publication
    /// does not re-read and re-project the canonical replay source. It is
    /// validated against the journaled replay binding before any row is
    /// applied; a foreign manifest for the same journaled replay conflicts.
    /// Without one, the manifest is reconstructed from the journaled
    /// canonical replay source.
    pub fn publish_verified(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        publication_key: &GraphPublicationKeyV1,
        supplied_rows: Option<GraphGenerationRows>,
    ) -> Result<VerifiedGraphCommit, GraphDbError> {
        let operation = self.registered_operation(registration)?;
        self.publish_verified_inner(
            &operation,
            authority,
            context,
            publication_key,
            supplied_rows,
        )
    }

    /// Runs the gateless phase of one verified publication, replay
    /// resolution, native staging, the sealed-store build, and the durable
    /// recovered-digest proof, without advancing the relational verified
    /// head or installing a read-side lease.
    ///
    /// A publication that turns out to be already durably linearized
    /// (an idempotent replay of the current head, or superseded history)
    /// settles here with its snapshot; otherwise the returned proof completes
    /// through [`Self::complete_verified_publication`], which is the only
    /// phase a publication gate needs to cover.
    pub fn prepare_verified_publication(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        publication_key: &GraphPublicationKeyV1,
        supplied_rows: Option<GraphGenerationRows>,
    ) -> Result<GraphPublicationPreparationV1, GraphDbError> {
        let operation = self.registered_operation(registration)?;
        self.prepare_verified_publication_inner(
            &operation,
            authority,
            context,
            publication_key,
            supplied_rows,
        )
    }

    /// Completes a prepared publication: the relational verified-head
    /// compare-and-swap and the read-side lease install.
    ///
    /// The proof's retained lease must still name the current registry owner
    /// of the same mounted instance; a store retired and remounted between
    /// the phases answers a typed conflict, and the caller re-prepares.
    pub fn complete_verified_publication(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        proven: ProvenGraphPublicationV1,
    ) -> Result<VerifiedGraphCommit, GraphDbError> {
        let operation = self.registered_operation(registration)?;
        self.complete_verified_publication_inner(&operation, authority, context, proven)
    }

    /// A row spill for one generation of `projection`, under the registered
    /// store's scratch root. A batch producer fills it and hands the finished
    /// generation to [`Self::prepare_verified_publication`].
    pub fn generation_row_spill(
        &self,
        registration: GraphDbRegistration,
        projection: GraphProjectionIdentity,
    ) -> Result<GraphGenerationRowSpill, GraphDbError> {
        let operation = self.registered_operation(registration)?;
        operation.database().generation_row_spill(projection)
    }

    /// The sealed cold base a refresh replacing `generation` may layer over:
    /// that generation's proven sealed store, installed or on disk, when it
    /// records its row sum, or a layered store's base; otherwise why not.
    pub fn sealed_generation_base(
        &self,
        registration: GraphDbRegistration,
        projection: GraphProjectionIdentity,
        generation: crate::GraphGenerationId,
        check: &dyn Fn() -> Result<(), GraphDbError>,
    ) -> Result<Result<crate::GraphSealedBaseV1, crate::GraphSealedBaseAbsenceV1>, GraphDbError>
    {
        let operation = self.registered_operation(registration)?;
        operation.database().sealed_generation_base(
            &crate::lease::GenerationLocator::new(projection, generation),
            check,
        )
    }

    /// A row spill for a delta over `base`, which it pins until it seals.
    pub fn layered_row_spill(
        &self,
        registration: GraphDbRegistration,
        projection: GraphProjectionIdentity,
        base: crate::GraphSealedBaseV1,
    ) -> Result<crate::GraphLayeredRowSpill, GraphDbError> {
        let operation = self.registered_operation(registration)?;
        operation.database().layered_row_spill(projection, base)
    }

    /// The sealed cold bases other scopes of this store serve for the same
    /// projector, which a scope with no parent graph may layer over.
    pub fn sibling_sealed_bases(
        &self,
        registration: GraphDbRegistration,
        projection: &GraphProjectionIdentity,
        check: &dyn Fn() -> Result<(), GraphDbError>,
    ) -> Result<Vec<crate::GraphSiblingSealedBaseV1>, GraphDbError> {
        let operation = self.registered_operation(registration)?;
        operation.database().sibling_sealed_bases(projection, check)
    }

    /// A row spill for a delta over a sibling scope's base, which it pins
    /// until it seals.
    pub fn sibling_layered_row_spill(
        &self,
        registration: GraphDbRegistration,
        projection: GraphProjectionIdentity,
        sibling: crate::GraphSiblingSealedBaseV1,
    ) -> Result<crate::GraphLayeredRowSpill, GraphDbError> {
        let operation = self.registered_operation(registration)?;
        operation
            .database()
            .sibling_layered_row_spill(projection, sibling)
    }

    /// Publishes through an already-issued, registry-validated graph lease.
    ///
    /// The caller retains the exact operation lease through the publication;
    /// this does not reconstruct a Store registration or mint a second graph
    /// client token.
    pub fn publish_verified_with_lease(
        &self,
        database: &GraphDbLeaseV1,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        publication_key: &GraphPublicationKeyV1,
    ) -> Result<VerifiedGraphCommit, GraphDbError> {
        let operation = self.registered_operation_with_lease(database)?;
        self.publish_verified_inner(&operation, authority, context, publication_key, None)
    }

    #[tracing::instrument(name = "graph_db.generation.publish", level = "trace", skip_all)]
    fn publish_verified_inner(
        &self,
        operation: &RegisteredGraphDbOperationV1,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        publication_key: &GraphPublicationKeyV1,
        supplied_rows: Option<GraphGenerationRows>,
    ) -> Result<VerifiedGraphCommit, GraphDbError> {
        match self.prepare_verified_publication_inner(
            operation,
            authority,
            context,
            publication_key,
            supplied_rows,
        )? {
            GraphPublicationPreparationV1::Settled(commit) => Ok(*commit),
            GraphPublicationPreparationV1::Proven(proven) => {
                self.complete_verified_publication_inner(operation, authority, context, *proven)
            }
        }
    }

    /// The gateless phase of one verified publication: replay resolution,
    /// native staging, the sealed-store build, and the durable
    /// recovered-digest proof. Nothing here advances the relational verified
    /// head or installs a read-side lease, so a caller that serializes
    /// publication against readers holds its gate only across
    /// [`Self::complete_verified_publication`].
    #[tracing::instrument(
        name = "graph_db.generation.publish.prepare",
        level = "trace",
        skip_all
    )]
    fn prepare_verified_publication_inner(
        &self,
        operation: &RegisteredGraphDbOperationV1,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        publication_key: &GraphPublicationKeyV1,
        supplied_rows: Option<GraphGenerationRows>,
    ) -> Result<GraphPublicationPreparationV1, GraphDbError> {
        operation.check(self, context)?;
        operation.require_publication_binding(publication_key)?;
        let database = operation.database().clone();
        database.record_memory_checkpoint(crate::observe::GrafeoMemoryPhase::PublishStart);
        let check = || operation.check(self, context);
        let native_work = |work| context.observe_native_work(work);
        let replay = authority
            .replay(publication_key, context)
            .map_err(GraphDbError::from)?;
        let replay = match replay {
            GraphPublicationReplayLookupV1::Active(replay) => replay,
            GraphPublicationReplayLookupV1::Retired(tombstone) => {
                tracing::warn!(
                    event = "graph_publication_replay_retired_conflict",
                    generation = tombstone.key.generation.as_str(),
                    retired_sequence = tombstone.sequence.get(),
                    "the journaled replay for this publication key is retired; \
                     publication conflicts before any journal write"
                );
                return Err(GraphDbError::conflict("publication.prepare.replay_retired"));
            }
            GraphPublicationReplayLookupV1::Missing => {
                return Err(GraphDbError::invalid(
                    "verified graph publication has no durable active replay record",
                ));
            }
        };
        let source = crate::generation::checked_decode_replay_source(
            &replay.publication.canonical_replay_source,
            &check,
        )?;
        // A code generation hydrated from its durable sealed replay can be
        // sealed straight from that manifest: the journal (and the code
        // generation it names) is the recovery source for every failure
        // boundary of the build, so no staging copy is ever needed. Inline
        // and supplied manifests keep the staging proof, their rows have no
        // durable home other than the staging database.
        let direct_seal_source =
            matches!(source, GraphGenerationReplaySource::SealedCodeGeneration(_));
        let metadata_manifest =
            metadata_manifest_from_source(&replay.publication, &source, &check)?;
        let metadata_only = metadata_manifest.is_some();
        let has_supplied_manifest = supplied_rows.is_some();
        let manifest = match supplied_rows {
            Some(rows) => {
                validate_supplied_rows_binding(&replay.publication, &rows, true, &check)?;
                rows
            }
            None => match metadata_manifest {
                Some(manifest) => manifest.into(),
                None => GraphGenerationRows::from_replay_source(
                    &replay.publication,
                    source,
                    self.inner.manifest_provider.as_ref(),
                    || replay_row_spill(&database, &replay.publication.key.projection),
                    &check,
                )?,
            },
        };
        let apply_native = !metadata_only;
        database.record_memory_checkpoint(crate::observe::GrafeoMemoryPhase::ReplayHydrated);
        // The identity and row counts are taken once, up front. Everything
        // after staging reads only these, so the bulk manifest can be handed
        // to staging and released there instead of living until this function
        // returns.
        let identity = manifest.identity();
        let (entity_rows, relation_rows) = manifest.row_counts();
        let direct_seal_eligible = direct_seal_source && identity.dependencies.is_empty();
        crate::observe::record_counts(entity_rows, relation_rows, 1, 0);
        crate::observe::record_hydration_source(if has_supplied_manifest {
            crate::observe::HydrationSource::Supplied
        } else if metadata_only {
            crate::observe::HydrationSource::Metadata
        } else {
            crate::observe::HydrationSource::Replay
        });
        let current = authority
            .verified_head(&publication_key.projection, context)
            .map_err(GraphDbError::from)?;
        if current != replay.publication.expected_prior_head {
            let historical_head = GraphVerifiedHeadV1::from_replay(
                &replay,
                replay.publication.expected_recovered_digest.clone(),
            )
            .map_err(|error| GraphDbError::Corrupt {
                message: format!("historical graph publication evidence is invalid: {error}"),
            })?;
            let relation = publication_head_relation(current.as_ref(), &replay, &historical_head);
            if matches!(
                relation,
                PublicationHeadRelationV1::OwnLinearizedHead
                    | PublicationHeadRelationV1::SupersededHistory
            ) {
                let is_current_head =
                    matches!(relation, PublicationHeadRelationV1::OwnLinearizedHead);
                let historical_head = if is_current_head {
                    current.clone().ok_or_else(|| GraphDbError::Corrupt {
                        message: "linearized graph publication head disappeared during seating"
                            .to_owned(),
                    })?
                } else {
                    historical_head
                };
                let locator = locator_from_key(&historical_head.key)?;
                // This exact mounted instance may already hold the verified
                // lease for this head: a racing publisher or an earlier
                // recover proved these stored rows against this same
                // recovered digest on this in-memory database moments ago.
                // Reuse is keyed on the exact instance, head, and recovered
                // digest (`lease.head == historical_head` compares all head
                // fields byte-exactly), the same trust decision the recover
                // fast path makes in `load_verified_head`. A fresh-from-disk
                // instance starts with an empty cache and pays the full
                // proof below, and a quarantined generation is deliberately
                // a cache miss here: this publication re-projects the rows
                // and re-proves the digest, which is the repair the
                // quarantine was waiting for.
                if let Some(lease) = database.republishable_verified_generation(&locator)?
                    && lease.head == historical_head
                {
                    operation.check(self, context)?;
                    let commit = database.generation_commit(&locator)?.ok_or_else(|| {
                        GraphDbError::GenerationMismatch {
                            namespace: locator.projection.namespace.to_string(),
                            projection: locator.projection.projection.to_string(),
                            generation: locator.generation.to_string(),
                            message: "verified generation rows disappeared under a live lease"
                                .to_owned(),
                        }
                    })?;
                    let recovered_digest = historical_head.recovered_digest.clone();
                    return seat_historical_verified_lease(
                        database,
                        lease,
                        historical_head,
                        is_current_head,
                        commit,
                        recovered_digest,
                    )
                    .map(|commit| GraphPublicationPreparationV1::Settled(Box::new(commit)));
                }
                // A durable projection quarantine blocks dependency hydration
                // too: a dependency walk is allowed to inspect only readable
                // generations. Repair the adopted head first, then load its
                // closure against the reopened, verified projection.
                let quarantined = quarantined_generation_requires_repair(&database, &identity)?;
                let mut visiting = BTreeSet::new();
                let dependencies = if quarantined {
                    BTreeMap::new()
                } else {
                    self.load_dependencies(
                        operation,
                        &database,
                        authority,
                        context,
                        &identity,
                        &mut visiting,
                    )?
                };
                // The journaled replay's expected recovered digest already
                // binds this exact manifest, so the durable generation proof
                // checks against it directly instead of re-canonicalizing the
                // full manifest.
                let sealed_digest = &replay.publication.expected_recovered_digest;
                let row_counts = (entity_rows, relation_rows);
                if quarantined {
                    if !is_current_head {
                        // A projection-level quarantine must only be cleared
                        // by the exact verified head that adopted it. A
                        // superseded generation cannot establish that
                        // ownership, even when its stored rows still prove.
                        return Err(GraphDbError::conflict_observed(
                            "publication.repair.adopted_head",
                            describe_verified_head(Some(&historical_head)),
                            describe_verified_head(current.as_ref()),
                        ));
                    }
                    // The initial corruption path records a durable
                    // projection quarantine, which correctly bars ordinary
                    // staging. First re-open and fully verify the exact
                    // adopted head. A sealed-only code generation has already
                    // released its duplicate staging rows, though: that proof
                    // truthfully reports a mismatch. Only then may the exact
                    // current head restore those rows from its canonical
                    // replay before retrying the checkpointed proof.
                    let repair_authority = RefCell::new(authority);
                    let repair_check = || {
                        operation.check(self, context)?;
                        let mut authority = repair_authority.try_borrow_mut().map_err(|_| {
                            GraphDbError::conflict("publication.repair.authority_reentrancy")
                        })?;
                        let observed = authority
                            .verified_head(&historical_head.key.projection, context)
                            .map_err(GraphDbError::from)?;
                        if observed.as_ref() != Some(&historical_head) {
                            return Err(GraphDbError::conflict_observed(
                                "publication.repair.adopted_head",
                                describe_verified_head(Some(&historical_head)),
                                describe_verified_head(observed.as_ref()),
                            ));
                        }
                        let replay = authority
                            .replay(&historical_head.key, context)
                            .map_err(GraphDbError::from)?;
                        let replay = require_active_replay_evidence(
                            replay,
                            "adopted graph head has no durable active replay",
                        )?;
                        require_head_replay(&historical_head, &replay)
                    };
                    let repaired = database.reopen_and_verify_existing_generation(
                        &identity,
                        sealed_digest,
                        row_counts,
                        &repair_check,
                    );
                    let (historical_commit, recovered_digest) = match repaired {
                        Ok(recovered) => recovered,
                        Err(GraphDbError::GenerationMismatch { .. })
                            if identity.dependencies.is_empty() =>
                        {
                            // Keep the durable marker in place while the
                            // canonical pages are restored. This process-local
                            // sealed-only lease only opens the existing exact
                            // staging path; readers still fail closed on the
                            // durable quarantine until the second full proof
                            // clears it through the checkpoint authority.
                            let repair_lease = generation_lease(
                                &identity,
                                historical_head.clone(),
                                BTreeMap::new(),
                            );
                            database.remember_sealed_only_generation(&repair_lease)?;
                            database.apply_generation_unverified_with_digest_and_work(
                                manifest.into_manifest(&repair_check)?,
                                sealed_digest,
                                &repair_check,
                                Some(&native_work),
                            )?;
                            database.reopen_and_verify_existing_generation(
                                &identity,
                                sealed_digest,
                                row_counts,
                                &repair_check,
                            )?
                        }
                        Err(error) => return Err(error),
                    };
                    // Quarantine invalidates the derived sealed artifact.
                    // Rebuild it only after the checkpointed staging proof
                    // has cleared the adopted marker.
                    database.ensure_sealed_generation_store(
                        &identity,
                        sealed_digest,
                        &repair_check,
                    )?;
                    let authority = repair_authority.into_inner();
                    let dependencies = self.load_dependencies(
                        operation,
                        &database,
                        authority,
                        context,
                        &identity,
                        &mut visiting,
                    )?;
                    operation.check(self, context)?;
                    let lease = generation_lease(&identity, historical_head.clone(), dependencies);
                    return seat_historical_verified_lease(
                        database,
                        lease,
                        historical_head,
                        true,
                        historical_commit,
                        recovered_digest,
                    )
                    .map(|commit| GraphPublicationPreparationV1::Settled(Box::new(commit)));
                }
                let (historical_commit, recovered_digest) =
                    match (apply_native, has_supplied_manifest) {
                        (true, _) => {
                            if let Some(commit) = direct_seal(
                                &database,
                                &manifest,
                                sealed_digest,
                                direct_seal_eligible,
                                &check,
                                Some(&native_work),
                            )? {
                                drop(manifest);
                                (commit, sealed_digest.clone())
                            } else {
                                let staged = database
                                    .apply_generation_unverified_with_digest_and_work(
                                        manifest.into_manifest(&check)?,
                                        sealed_digest,
                                        &check,
                                        Some(&native_work),
                                    )?;
                                match staged {
                                    GenerationStageOutcome::Applied(commit) => {
                                        // A repair that wrote missing native rows is
                                        // a new seal: build and prove its derived
                                        // artifact before seating it.
                                        let (_, recovered) = database
                                            .verify_generation_for_publication(
                                                &identity,
                                                sealed_digest,
                                                row_counts,
                                                true,
                                                &check,
                                            )?;
                                        (commit, recovered)
                                    }
                                    GenerationStageOutcome::Reseated(commit) => {
                                        // An already-complete generation is an
                                        // activation. Verify the staging authority
                                        // and adopt an existing sealed artifact, but
                                        // never construct a missing whole-generation
                                        // copy before the rows can serve.
                                        let recovered = database.verify_activated_generation(
                                            &identity,
                                            sealed_digest,
                                            &check,
                                        )?;
                                        database.open_sealed_generation_store_if_present(
                                            &identity,
                                            sealed_digest,
                                            &check,
                                        )?;
                                        (commit, recovered)
                                    }
                                }
                            }
                        }
                        (false, true) => {
                            drop(manifest);
                            database.verify_generation_for_publication(
                                &identity,
                                sealed_digest,
                                row_counts,
                                true,
                                &check,
                            )?
                        }
                        (false, false) => {
                            drop(manifest);
                            database.verify_generation_for_publication(
                                &identity,
                                sealed_digest,
                                row_counts,
                                false,
                                &check,
                            )?
                        }
                    };
                operation.check(self, context)?;
                // The digest proof above already streamed this generation's
                // stored rows against the head's journaled recovered digest
                // on this instance (`historical_head` carries exactly
                // `expected_recovered_digest`), and the dependency closure
                // was validated when it was loaded, so the verified lease is
                // built directly from that proof. Re-loading the head
                // through its replay would hydrate the manifest and stream
                // the rows a second time without adding durability. Seating
                // records this fresh proof and clears any prior quarantine;
                // the read-side quarantine guard must remain closed until
                // that proof-bearing lease is installed.
                let lease = generation_lease(&identity, historical_head.clone(), dependencies);
                return seat_historical_verified_lease(
                    database,
                    lease,
                    historical_head,
                    is_current_head,
                    historical_commit,
                    recovered_digest,
                )
                .map(|commit| GraphPublicationPreparationV1::Settled(Box::new(commit)));
            }
            let expected = replay.publication.expected_prior_head.as_ref();
            tracing::warn!(
                event = "graph_publication_prior_head_conflict",
                generation = replay.publication.key.generation.as_str(),
                replay_sequence = replay.sequence.get(),
                expected_prior_generation =
                    expected.map_or("none", |head| head.key.generation.as_str()),
                expected_prior_sequence = expected.map_or(0, |head| head.sequence.get()),
                current_generation = current
                    .as_ref()
                    .map_or("none", |head| head.key.generation.as_str()),
                current_sequence = current.as_ref().map_or(0, |head| head.sequence.get()),
                "journaled replay expects a different prior verified head and the current \
                 head is not newer; publication conflicts before the verified-head CAS"
            );
            return Err(GraphDbError::conflict_observed(
                "publication.prepare.expected_prior_head",
                describe_verified_head(replay.publication.expected_prior_head.as_ref()),
                describe_verified_head(current.as_ref()),
            ));
        }
        let mut visiting = BTreeSet::new();
        let dependencies = self.load_dependencies(
            operation,
            &database,
            authority,
            context,
            &identity,
            &mut visiting,
        )?;

        // The journaled replay's expected recovered digest already binds this
        // exact manifest (inline decode, sealed identity pin, or supplied-
        // manifest binding above), so the durable generation proof checks
        // against it directly instead of re-canonicalizing the full manifest
        // a second time.
        let sealed_digest = &replay.publication.expected_recovered_digest;
        let row_counts = (entity_rows, relation_rows);
        let verified = match (apply_native, has_supplied_manifest) {
            // A supplied manifest for a metadata-only replay carries the
            // native rows the canonical source omits; a first commit must
            // install them natively before verification.
            //
            // Staging consumes the manifest and releases its bulk rows at the
            // last durable page commit, so the artifact proof below runs
            // without them resident.
            (true, _) | (false, true) => {
                // A sealed-replay code generation seals straight from the
                // manifest; its reopen proof is the verification, so its
                // faults are retained exactly like the staging proof's.
                let direct = direct_seal(
                    &database,
                    &manifest,
                    sealed_digest,
                    direct_seal_eligible,
                    &check,
                    Some(&native_work),
                );
                match direct {
                    Ok(Some(commit)) => {
                        drop(manifest);
                        Ok((commit, sealed_digest.clone()))
                    }
                    Ok(None) => {
                        let staged = database.apply_generation_unverified_with_digest_and_work(
                            manifest.into_manifest(&check)?,
                            sealed_digest,
                            &check,
                            Some(&native_work),
                        )?;
                        let commit = staged.commit();
                        database
                            .verify_generation_for_publication(
                                &identity,
                                sealed_digest,
                                row_counts,
                                true,
                                &check,
                            )
                            .map(|(_, recovered)| (commit, recovered))
                    }
                    Err(error) => Err(error),
                }
            }
            (false, false) => {
                drop(manifest);
                database.verify_generation_for_publication(
                    &identity,
                    sealed_digest,
                    row_counts,
                    false,
                    &check,
                )
            }
        };
        let (commit, recovered_digest) = match verified {
            Ok(verified) => verified,
            Err(error) => {
                if super::retains_fault(&error)
                    && let Err(retain_error) =
                        self.retain_verification_fault_for_lease(operation.database(), &error)
                {
                    return Err(crate::error::rollback_failure(
                        "retain graph generation verification fault",
                        error,
                        retain_error,
                    ));
                }
                return Err(error);
            }
        };
        database.record_memory_checkpoint(crate::observe::GrafeoMemoryPhase::NativeVerified);
        operation.check(self, context)?;
        Ok(GraphPublicationPreparationV1::Proven(Box::new(
            ProvenGraphPublicationV1 {
                database,
                identity,
                dependencies,
                commit,
                recovered_digest,
                replay,
            },
        )))
    }

    /// The linearization phase of one verified publication: the relational
    /// verified-head compare-and-swap and the read-side lease install. This
    /// is the only publication phase that changes what readers observe, so a
    /// caller that gates publication against reads holds its gate across
    /// exactly this call.
    #[tracing::instrument(
        name = "graph_db.generation.publish.complete",
        level = "trace",
        skip_all
    )]
    fn complete_verified_publication_inner(
        &self,
        operation: &RegisteredGraphDbOperationV1,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        proven: ProvenGraphPublicationV1,
    ) -> Result<VerifiedGraphCommit, GraphDbError> {
        let ProvenGraphPublicationV1 {
            database,
            identity,
            dependencies,
            commit,
            recovered_digest,
            replay,
        } = proven;
        operation.check(self, context)?;
        operation.require_publication_binding(&replay.publication.key)?;
        // The proof is bound to the exact mounted instance it streamed; a
        // completion arriving through a different instance of the same store
        // must not install it.
        if !database.shares_runtime_with(operation.database()) {
            tracing::warn!(
                event = "graph_publication_instance_conflict",
                generation = replay.publication.key.generation.as_str(),
                "publication proof was bound to a different mounted graph instance; \
                 completion conflicts"
            );
            return Err(GraphDbError::conflict(
                "publication.complete.foreign_instance",
            ));
        }
        let cas = GraphVerifiedHeadCompareAndSwapV1 {
            publication_key: replay.publication.key.clone(),
            input_digest: replay.publication.input_digest.clone(),
            dependency_generation_closure_digest: replay
                .publication
                .dependency_generation_closure_digest
                .clone(),
            recovered_digest: recovered_digest.clone(),
            expected_prior_head: replay.publication.expected_prior_head.clone(),
        };
        let head = match authority
            .compare_and_swap_verified_head(&cas, context)
            .map_err(GraphDbError::from)?
        {
            GraphVerifiedHeadCasOutcomeV1::Advanced(head)
            | GraphVerifiedHeadCasOutcomeV1::ExactReplay(head) => head,
            GraphVerifiedHeadCasOutcomeV1::Conflict { actual } => {
                if let Some(head) = actual
                    .as_ref()
                    .filter(|head| head.key == cas.publication_key)
                    .cloned()
                {
                    // The live head is this publication: a twin publisher
                    // linearized the same journal, or the CAS observed its
                    // own write as a conflict. Seat that head instead of
                    // looping Conflict on the incumbent.
                    let lease = generation_lease(&identity, head.clone(), dependencies);
                    database.install_verified_generation(Arc::clone(&lease))?;
                    database.record_memory_checkpoint(crate::observe::GrafeoMemoryPhase::Published);
                    let mut closure = BTreeMap::new();
                    collect_closure(&lease, &mut closure)?;
                    return Ok(VerifiedGraphCommit {
                        commit,
                        recovered_digest: head.recovered_digest.clone(),
                        head,
                        snapshot: VerifiedGraphSnapshot::new(database, lease, closure),
                    });
                }
                let expected = cas.expected_prior_head.as_ref();
                tracing::warn!(
                    event = "graph_publication_cas_conflict",
                    generation = cas.publication_key.generation.as_str(),
                    expected_prior_generation =
                        expected.map_or("none", |head| head.key.generation.as_str()),
                    expected_prior_sequence = expected.map_or(0, |head| head.sequence.get()),
                    actual_generation = actual
                        .as_ref()
                        .map_or("none", |head| head.key.generation.as_str()),
                    actual_sequence = actual.as_ref().map_or(0, |head| head.sequence.get()),
                    "relational verified-head compare-and-swap observed a different \
                     current head"
                );
                return Err(GraphDbError::conflict_observed(
                    "publication.complete.cas_prior_head",
                    describe_verified_head(cas.expected_prior_head.as_ref()),
                    describe_verified_head(actual.as_ref()),
                ));
            }
            GraphVerifiedHeadCasOutcomeV1::ReplayInputConflict { existing } => {
                tracing::warn!(
                    event = "graph_publication_cas_replay_input_conflict",
                    generation = cas.publication_key.generation.as_str(),
                    existing_sequence = existing.sequence.get(),
                    "relational verified-head compare-and-swap found the journaled \
                     replay bound to different inputs"
                );
                return Err(GraphDbError::conflict_observed(
                    "publication.complete.cas_replay_inputs",
                    format!("replay input {}", cas.input_digest.as_str()),
                    format!(
                        "journaled input {}",
                        existing.publication.input_digest.as_str()
                    ),
                ));
            }
            GraphVerifiedHeadCasOutcomeV1::RecoveredDigestMismatch { expected, actual } => {
                return Err(GraphDbError::GenerationMismatch {
                    namespace: identity.projection.namespace.to_string(),
                    projection: identity.projection.projection.to_string(),
                    generation: identity.generation.to_string(),
                    message: format!(
                        "relational CAS expected recovered digest `{}`, observed `{}`",
                        expected.as_str(),
                        actual.as_str()
                    ),
                });
            }
            GraphVerifiedHeadCasOutcomeV1::MissingReplay => {
                return Err(GraphDbError::Corrupt {
                    message: "relational graph publication replay disappeared before CAS"
                        .to_owned(),
                });
            }
            GraphVerifiedHeadCasOutcomeV1::RetiredReplay(tombstone) => {
                tracing::warn!(
                    event = "graph_publication_cas_retired_replay",
                    generation = tombstone.key.generation.as_str(),
                    retired_sequence = tombstone.sequence.get(),
                    "the journaled replay was retired before the verified-head \
                     compare-and-swap"
                );
                return Err(GraphDbError::conflict(
                    "publication.complete.replay_retired",
                ));
            }
        };

        // Relational CAS is the linearization point. Caller cancellation is
        // deliberately not observed after it succeeds.
        let lease = generation_lease(&identity, head.clone(), dependencies);
        database.install_verified_generation(Arc::clone(&lease))?;
        database.record_memory_checkpoint(crate::observe::GrafeoMemoryPhase::Published);
        let mut closure = BTreeMap::new();
        collect_closure(&lease, &mut closure)?;
        Ok(VerifiedGraphCommit {
            commit,
            head,
            recovered_digest,
            snapshot: VerifiedGraphSnapshot::new(database, lease, closure),
        })
    }

    pub fn recover_verified_snapshot(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        projection: &GraphProjectionIdentityV1,
    ) -> Result<VerifiedGraphSnapshot, GraphDbError> {
        let operation = self.registered_operation(registration)?;
        self.recover_verified_snapshot_with_operation(&operation, authority, context, projection)
    }

    /// Recovers through an already-issued, registry-validated graph lease.
    ///
    /// The exact mounted binding, locator, and live owner token are checked
    /// before recovery begins; foreign, absent, and retiring leases remain
    /// typed failures rather than reconstructed registrations.
    pub fn recover_verified_snapshot_with_lease(
        &self,
        database: &GraphDbLeaseV1,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        projection: &GraphProjectionIdentityV1,
    ) -> Result<VerifiedGraphSnapshot, GraphDbError> {
        let operation = self.registered_operation_with_lease(database)?;
        self.recover_verified_snapshot_with_operation(&operation, authority, context, projection)
    }

    #[tracing::instrument(name = "graph_db.generation.recover", level = "trace", skip_all)]
    fn recover_verified_snapshot_with_operation(
        &self,
        operation: &RegisteredGraphDbOperationV1,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        projection: &GraphProjectionIdentityV1,
    ) -> Result<VerifiedGraphSnapshot, GraphDbError> {
        operation.check(self, context)?;
        operation.require_projection_binding(projection)?;
        let database = operation.database().clone();
        database.record_memory_checkpoint(crate::observe::GrafeoMemoryPhase::RecoveryStart);
        let head = authority
            .verified_head(projection, context)
            .map_err(GraphDbError::from)?
            .ok_or_else(|| {
                GraphDbError::unavailable("graph projection has no relational verified head")
            })?;
        let mut visiting = BTreeSet::new();
        let lease = self.load_verified_head(
            operation,
            &database,
            authority,
            context,
            head,
            &mut visiting,
        )?;
        database.install_verified_generation(Arc::clone(&lease))?;
        database.record_memory_checkpoint(crate::observe::GrafeoMemoryPhase::Recovered);
        operation.check(self, context)?;
        let mut closure = BTreeMap::new();
        collect_closure(&lease, &mut closure)?;
        Ok(VerifiedGraphSnapshot::new(database, lease, closure))
    }

    #[tracing::instrument(
        name = "graph_db.generation.recover.historical",
        level = "trace",
        skip_all
    )]
    pub fn verified_generation_snapshot(
        &self,
        registration: GraphDbRegistration,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        key: &GraphPublicationKeyV1,
    ) -> Result<VerifiedGraphSnapshot, GraphDbError> {
        let operation = self.registered_operation(registration)?;
        operation.check(self, context)?;
        operation.require_publication_binding(key)?;
        let database = operation.database().clone();
        let replay = authority.replay(key, context).map_err(GraphDbError::from)?;
        let replay = match replay {
            GraphPublicationReplayLookupV1::Active(replay) => replay,
            GraphPublicationReplayLookupV1::Retired(_) => {
                return Err(GraphDbError::conflict(
                    "publication.snapshot.replay_retired",
                ));
            }
            GraphPublicationReplayLookupV1::Missing => {
                return Err(GraphDbError::Corrupt {
                    message: "exact verified graph generation has no durable active replay"
                        .to_owned(),
                });
            }
        };
        let current = authority
            .verified_head(&key.projection, context)
            .map_err(GraphDbError::from)?
            .ok_or_else(|| {
                GraphDbError::unavailable("graph projection has no relational verified head")
            })?;
        if current.sequence < replay.sequence
            || (current.sequence == replay.sequence && current.key != replay.publication.key)
        {
            tracing::debug!(
                event = "graph_generation_snapshot_superseded",
                generation = replay.publication.key.generation.as_str(),
                replay_sequence = replay.sequence.get(),
                current_generation = current.key.generation.as_str(),
                current_sequence = current.sequence.get(),
                "exact verified generation lookup conflicts with the current verified head"
            );
            return Err(GraphDbError::conflict_observed(
                "publication.snapshot.replay_ahead_of_head",
                format!("head seq >= {}", replay.sequence.get()),
                describe_verified_head(Some(&current)),
            ));
        }
        let historical_head = GraphVerifiedHeadV1::from_replay(
            &replay,
            replay.publication.expected_recovered_digest.clone(),
        )
        .map_err(|error| GraphDbError::Corrupt {
            message: format!("exact verified generation evidence is invalid: {error}"),
        })?;
        let mut visiting = BTreeSet::new();
        let lease = self.load_verified_head(
            &operation,
            &database,
            authority,
            context,
            historical_head,
            &mut visiting,
        )?;
        let mut closure = BTreeMap::new();
        collect_closure(&lease, &mut closure)?;
        operation.check(self, context)?;
        Ok(VerifiedGraphSnapshot::new(database, lease, closure))
    }

    #[tracing::instrument(
        name = "graph_db.generation.load_dependencies",
        level = "trace",
        skip_all
    )]
    fn load_dependencies(
        &self,
        operation: &RegisteredGraphDbOperationV1,
        database: &GraphDb,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        identity: &GraphGenerationManifestIdentity,
        visiting: &mut BTreeSet<GenerationLocator>,
    ) -> Result<BTreeMap<GraphProjectionIdentity, Arc<VerifiedGenerationLease>>, GraphDbError> {
        let mut loaded = BTreeMap::new();
        for dependency in &identity.dependencies {
            let key = dependency_key_for_binding(operation.binding(), dependency)?;
            let replay = authority
                .replay(&key, context)
                .map_err(GraphDbError::from)?;
            let replay = require_active_replay_evidence(
                replay,
                &format!(
                    "dependency generation `{}/{}/{}` has no active relational replay",
                    dependency.projection.namespace,
                    dependency.projection.projection,
                    dependency.generation
                ),
            )?;
            let relational_head = authority
                .verified_head(&key.projection, context)
                .map_err(GraphDbError::from)?
                .ok_or_else(|| {
                    tracing::warn!(
                        event = "graph_dependency_head_missing",
                        dependency_generation = %dependency.generation,
                        "dependency projection has no relational verified head; \
                         publication conflicts"
                    );
                    GraphDbError::conflict("publication.dependencies.missing_verified_head")
                })?;
            if relational_head.sequence < replay.sequence {
                tracing::warn!(
                    event = "graph_dependency_head_stale",
                    dependency_generation = %dependency.generation,
                    head_sequence = relational_head.sequence.get(),
                    replay_sequence = replay.sequence.get(),
                    "dependency verified head is older than its replay; publication conflicts"
                );
                return Err(GraphDbError::conflict_observed(
                    "publication.dependencies.replay_ahead_of_head",
                    format!("head seq >= {}", replay.sequence.get()),
                    describe_verified_head(Some(&relational_head)),
                ));
            }
            if relational_head.sequence == replay.sequence
                && relational_head.key != replay.publication.key
            {
                return Err(GraphDbError::Corrupt {
                    message: "dependency replay sequence aliases a different verified head"
                        .to_owned(),
                });
            }
            let head = GraphVerifiedHeadV1::from_replay(
                &replay,
                replay.publication.expected_recovered_digest.clone(),
            )
            .map_err(|error| GraphDbError::Corrupt {
                message: format!("dependency verified evidence is invalid: {error}"),
            })?;
            let lease =
                self.load_verified_head(operation, database, authority, context, head, visiting)?;
            loaded.insert(dependency.projection.clone(), lease);
        }
        validate_exact_dependency_closure(identity, &loaded)?;
        Ok(loaded)
    }

    #[tracing::instrument(
        name = "graph_db.generation.load_verified_head",
        level = "trace",
        skip_all
    )]
    fn load_verified_head(
        &self,
        operation: &RegisteredGraphDbOperationV1,
        database: &GraphDb,
        authority: &mut dyn GraphPublicationStoreV1,
        context: &GraphPublicationOperationContextV1<'_>,
        head: GraphVerifiedHeadV1,
        visiting: &mut BTreeSet<GenerationLocator>,
    ) -> Result<Arc<VerifiedGenerationLease>, GraphDbError> {
        operation.check(self, context)?;
        let locator = locator_from_key(&head.key)?;
        if database.is_sealed_only_generation(&locator)? {
            let sealed = database.sealed_generation_reader(&locator).ok_or_else(|| {
                GraphDbError::ResetRequired {
                    message: "sealed-only graph generation lost its serving artifact; republish from the canonical manifest".to_owned(),
                }
            })?;
            if sealed.recovered_digest() != head.recovered_digest.as_str() {
                return Err(GraphDbError::ResetRequired {
                    message: "sealed-only graph generation artifact no longer matches its relational head; republish from the canonical manifest".to_owned(),
                });
            }
        }
        if let Some(lease) = database.verified_generation(&locator)?
            && lease.head == head
            && (!database.is_sealed_only_generation(&locator)?
                || database.sealed_generation_reader(&locator).is_some())
        {
            return Ok(lease);
        }
        let replay = authority
            .replay(&head.key, context)
            .map_err(GraphDbError::from)?;
        let replay = require_active_replay_evidence(
            replay,
            "verified graph head has no durable active replay",
        )?;
        require_head_replay(&head, &replay)?;
        let check = || operation.check(self, context);
        let source = crate::generation::checked_decode_replay_source(
            &replay.publication.canonical_replay_source,
            &check,
        )?;
        let sealed_code_generation =
            matches!(source, GraphGenerationReplaySource::SealedCodeGeneration(_));
        let metadata_manifest =
            metadata_manifest_from_source(&replay.publication, &source, &check)?;
        let manifest = match metadata_manifest {
            Some(manifest) => manifest.into(),
            None => GraphGenerationRows::from_replay_source(
                &replay.publication,
                source,
                self.inner.manifest_provider.as_ref(),
                || replay_row_spill(database, &replay.publication.key.projection),
                &check,
            )?,
        };
        // Only the identity is needed from here on: the closure walk, the
        // readability check, and the recovered-digest proof all read metadata
        // or stream stored rows. Releasing the decoded manifest here keeps a
        // dependency hydration from holding a second full row set alive while
        // the proof runs.
        let identity = manifest.identity();
        let expected_row_counts = manifest.row_counts();
        drop(manifest);
        let locator =
            GenerationLocator::new(identity.projection.clone(), identity.generation.clone());
        if let Some(lease) = database.verified_generation(&locator)?
            && (!database.is_sealed_only_generation(&locator)?
                || database.sealed_generation_reader(&locator).is_some())
        {
            return Ok(lease);
        }
        if !visiting.insert(locator.clone()) {
            return Err(GraphDbError::Corrupt {
                message: "verified graph dependency closure contains a cycle".to_owned(),
            });
        }
        let dependencies =
            self.load_dependencies(operation, database, authority, context, &identity, visiting)?;
        operation.check(self, context)?;
        // Present rows are not proof: releasing a sealed generation's
        // duplicate staging rows deletes bounded pages of arbitrary
        // identities, so an interrupted release leaves a *short* row set that
        // still answers "has rows". Serving it recovered a generation whose
        // rows no longer reproduce the head. Only the manifest's own counts
        // separate a complete staged row set from that hole; anything else
        // falls back to the sealed artifact, and a republication restages
        // every page.
        if sealed_code_generation
            && database.staging_generation_rows(&locator)? != expected_row_counts
        {
            if !dependencies.is_empty() {
                return Err(GraphDbError::ResetRequired {
                    message: "dependency-bearing graph generation lost its staging rows; republish from the canonical manifest".to_owned(),
                });
            }
            database.open_sealed_generation_store_if_present(
                &identity,
                &head.recovered_digest,
                &check,
            )?;
            let sealed = database.sealed_generation_reader(&locator).ok_or_else(|| {
                GraphDbError::ResetRequired {
                    message: "graph generation has neither a complete staged row set nor a usable sealed artifact; republish from the canonical manifest".to_owned(),
                }
            })?;
            if sealed.recovered_digest() != head.recovered_digest.as_str() {
                return Err(GraphDbError::ResetRequired {
                    message: "sealed-only graph generation artifact no longer matches its relational head; republish from the canonical manifest".to_owned(),
                });
            }
            let lease = generation_lease(&identity, head, BTreeMap::new());
            database.remember_sealed_only_generation(&lease)?;
            visiting.remove(&locator);
            return Ok(lease);
        }
        let physical_namespace = locator.physical_namespace()?;
        match database
            .ensure_projection_readable(&physical_namespace, &identity.projection.projection)
        {
            Ok(()) => {}
            Err(GraphDbError::ProjectionMismatch { message, .. }) => {
                return Err(GraphDbError::GenerationMismatch {
                    namespace: identity.projection.namespace.to_string(),
                    projection: identity.projection.projection.to_string(),
                    generation: identity.generation.to_string(),
                    message,
                });
            }
            Err(error) => return Err(error),
        }
        // `require_head_replay` pinned this head to its journaled replay, and
        // the manifest was proven to bind that replay's digests when it was
        // decoded above, so the stored rows verify directly against the head
        // digest without canonicalizing the full manifest a second time.
        // Through the marker-aware entry point, not the free function: an
        // open over container bytes an earlier open already proved resolves
        // by marker instead of re-streaming every row, and either outcome is
        // recorded. Corruption still fails here exactly as the full proof
        // would - `expected` comes from the relational head, never a marker.
        match database.verify_activated_generation(&identity, &head.recovered_digest, &check) {
            Ok(_) => {}
            Err(error @ GraphDbError::GenerationMismatch { .. }) => {
                database.quarantine_generation(&identity)?;
                return Err(error);
            }
            Err(error) => return Err(error),
        }
        // Recovery adopts a matching sealed compact artifact from disk when
        // one exists; anything stale or unreadable is discarded and reads
        // stay on the staging rows just verified above.
        database.open_sealed_generation_store_if_present(
            &identity,
            &head.recovered_digest,
            &check,
        )?;
        let lease = generation_lease(&identity, head, dependencies);
        database.remember_verified_generation(&lease)?;
        visiting.remove(&locator);
        Ok(lease)
    }
}

/// How a journaled replay relates to the live verified head.
///
/// Full-struct equality is not the linearization: a remount can reconstruct
/// the same publication key with a drifted digest field. Foreign and newer
/// markers stay conflicts so recovery never clears a marker it did not adopt.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PublicationHeadRelationV1 {
    /// Live head matches the journaled prior; first-publish apply may proceed.
    ExpectedPrior,
    /// This journaled publication already owns the head (CAS linearized it).
    OwnLinearizedHead,
    /// A later publication already won; seat this replay as history.
    SupersededHistory,
    /// A foreign or incomparable marker occupies the projection.
    ForeignMarker,
}

/// Whether this exact generation is still refused by the read-side
/// quarantine guard. The guard's mismatch is deliberately distinct from a
/// retirement or lease conflict: only a full replay of the adopted current
/// head can repair it.
fn quarantined_generation_requires_repair(
    database: &GraphDbLeaseV1,
    identity: &GraphGenerationManifestIdentity,
) -> Result<bool, GraphDbError> {
    let namespace = identity.physical_namespace()?;
    match database.ensure_projection_readable(&namespace, &identity.projection.projection) {
        Ok(_) => Ok(false),
        Err(GraphDbError::ProjectionMismatch { .. }) => Ok(true),
        Err(error) => Err(error),
    }
}

fn publication_head_relation(
    current: Option<&GraphVerifiedHeadV1>,
    replay: &GraphPublicationReplayRecordV1,
    historical_head: &GraphVerifiedHeadV1,
) -> PublicationHeadRelationV1 {
    let expected = replay.publication.expected_prior_head.as_ref();
    if current == expected {
        return PublicationHeadRelationV1::ExpectedPrior;
    }
    if current.is_some_and(|head| head.key == replay.publication.key)
        || current == Some(historical_head)
    {
        return PublicationHeadRelationV1::OwnLinearizedHead;
    }
    if current.is_some_and(|head| head.sequence > replay.sequence) {
        return PublicationHeadRelationV1::SupersededHistory;
    }
    PublicationHeadRelationV1::ForeignMarker
}

/// Compact operator-log rendering of one verified-head position, used as the
/// expected/actual evidence in conflict verdicts: the head sequence, the
/// generation it seats, and the input digest sealing its identity.
fn describe_verified_head(head: Option<&GraphVerifiedHeadV1>) -> String {
    match head {
        Some(head) => format!(
            "head seq {} generation `{}` input {}",
            head.sequence.get(),
            head.key.generation,
            head.input_digest.as_str(),
        ),
        None => "no verified head".to_owned(),
    }
}

/// Seals an eligible generation straight from its rows, bypassing the
/// staging database entirely; see [`GraphDb::seal_generation_directly`].
///
/// `Ok(None)` means the generation must be staged and proven the ordinary
/// way: it is not eligible (its rows have no durable home outside staging,
/// or it carries dependencies whose endpoints live there), or the sealed
/// lane cannot serve this database.
fn direct_seal(
    database: &GraphDbLeaseV1,
    rows: &GraphGenerationRows,
    expected: &GraphRecoveredGenerationDigestV1,
    eligible: bool,
    check: &dyn Fn() -> Result<(), GraphDbError>,
    observe: Option<&dyn Fn(tracedecay_store::runtime::GraphNativeWorkV1)>,
) -> Result<Option<GraphCommit>, GraphDbError> {
    if !eligible {
        return Ok(None);
    }
    database.seal_generation_directly(rows, expected, check, observe)
}

/// A row spill under `database`'s own scratch root for the generation a
/// journaled replay of `projection` publishes.
fn replay_row_spill(
    database: &GraphDb,
    projection: &GraphProjectionIdentityV1,
) -> Result<GraphGenerationRowSpill, GraphDbError> {
    database.generation_row_spill(GraphProjectionIdentity::new(
        GraphNamespace::new(projection.namespace.as_str())?,
        GraphProjectionId::new(projection.projection.as_str())?,
    ))
}

/// Seats a verified lease for a historical (already durably linearized)
/// publication and assembles its commit receipt.
///
/// The lease is either freshly built from a digest proof this call just ran,
/// or reused from this exact instance's verified-generation cache; both carry
/// the same instance-bound proof, so seating is identical.
#[tracing::instrument(
    name = "graph_db.generation.seat_historical",
    level = "trace",
    skip_all
)]
fn seat_historical_verified_lease(
    database: GraphDbLeaseV1,
    lease: Arc<VerifiedGenerationLease>,
    head: GraphVerifiedHeadV1,
    is_current_head: bool,
    commit: GraphCommit,
    recovered_digest: GraphRecoveredGenerationDigestV1,
) -> Result<VerifiedGraphCommit, GraphDbError> {
    if is_current_head {
        // The durable CAS already advanced the head to this exact
        // publication (an earlier publish crashed after its linearization
        // point, or a racing publisher won). Retrying it must seat the head
        // for reads, not file its own publication as history and leave the
        // projection without an installed verified head.
        database.install_verified_generation(Arc::clone(&lease))?;
    } else {
        database.remember_verified_generation(&lease)?;
    }
    database.record_memory_checkpoint(crate::observe::GrafeoMemoryPhase::Published);
    let mut closure = BTreeMap::new();
    collect_closure(&lease, &mut closure)?;
    Ok(VerifiedGraphCommit {
        commit,
        head,
        recovered_digest,
        snapshot: VerifiedGraphSnapshot::new(database, lease, closure),
    })
}

/// Unit tests live here (not in `tests/`) because they assert on the
/// crate-private, `cfg(test)`-only `RECOVERED_GENERATION_ENUMERATIONS`
/// counter, which counts full stored-row digest proofs.
#[cfg(test)]
mod historical_publication_reuse_tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    use tempfile::TempDir;
    use tracedecay_domain::UtcMicros;
    use tracedecay_domain::{CodeGenerationId, RepositoryId};
    use tracedecay_store::runtime::GraphReplayRetirementOutcomeV1;
    use tracedecay_store::{
        BrainId, GraphGenerationIdV1, GraphProjectionIdentityV1, GraphPublicationIdempotencyKeyV1,
        GraphPublicationInputDigestV1, GraphPublicationKeyV1, GraphPublicationOperationContextV1,
        GraphPublicationProjectionPageRequestV1, GraphPublicationProjectionPageV1,
        GraphPublicationReplayLookupV1, GraphPublicationReplayPageRequestV1,
        GraphPublicationReplayPageV1, GraphPublicationReplayRecordV1,
        GraphPublicationReplayRetirementV1, GraphPublicationReplayV1,
        GraphPublicationRetiredCleanupPageRequestV1, GraphPublicationRetiredCleanupPageV1,
        GraphPublicationSequenceV1, GraphPublicationStoreErrorV1, GraphPublicationStoreResultV1,
        GraphPublicationStoreV1, GraphReplayAppendOutcomeV1,
        GraphRetiredReplayCleanupFinalizeOutcomeV1, GraphVerifiedHeadCasOutcomeV1,
        GraphVerifiedHeadCompareAndSwapV1, GraphVerifiedHeadV1, ProjectId,
        RetainedGraphStoreLeaseV1, RetainedGraphStoreOwnerAttachmentV1,
        RetainedGraphStoreOwnerOperationLeaseErrorV1, RuntimeCancellationIdV1,
        RuntimeCancellationIdentityV1, RuntimeDeadlineIdV1, RuntimeDeadlineV1,
        RuntimeInterruptionV1, RuntimeRequestControlV1, RuntimeRequestProbeV1,
        StoreAuthorityEpochV1, StoreIncarnationV1, StoreRuntimeBindingV1, StoreShardIdV1,
        UserProfileId, VerifiedStoreLocatorV1, canonical_store_locator_digest,
    };

    use crate::generation::{
        recovered_generation_enumerations, reset_recovered_generation_enumerations,
        reset_sealed_copy_marker_hits, reset_sealed_copy_proofs, sealed_copy_marker_hits,
        sealed_copy_proofs,
    };
    use crate::lease::GenerationLocator;
    use crate::{
        GraphCancellation, GraphDbError, GraphDbOwnerRegistrationV1, GraphDbRegistration,
        GraphDbRegistry, GraphDbRegistryConfig, GraphEntity, GraphEntityId, GraphGenerationId,
        GraphGenerationManifest, GraphIdempotencyKey, GraphNamespace, GraphProjectionId,
        GraphProjectionIdentity, GraphProperty, GraphPropertyName, GraphWatermark,
        SourceGeneration,
    };
    use crate::{GraphProjectorRevision, SealedCodeGenerationReplay, SealedGraphStateDigest};

    #[derive(Debug)]
    struct TestCancellation;

    impl GraphCancellation for TestCancellation {
        fn is_cancelled(&self) -> bool {
            false
        }
    }

    #[derive(Debug)]
    struct TestGraphLease {
        binding: StoreRuntimeBindingV1,
        verified_locator: VerifiedStoreLocatorV1,
        canonical_path: PathBuf,
    }

    impl RetainedGraphStoreLeaseV1 for TestGraphLease {
        fn binding(&self) -> &StoreRuntimeBindingV1 {
            &self.binding
        }

        fn verified_locator(&self) -> &VerifiedStoreLocatorV1 {
            &self.verified_locator
        }

        fn canonical_path(&self) -> &Path {
            &self.canonical_path
        }
    }

    impl RetainedGraphStoreOwnerAttachmentV1 for TestGraphLease {
        fn binding(&self) -> &StoreRuntimeBindingV1 {
            &self.binding
        }

        fn verified_locator(&self) -> &VerifiedStoreLocatorV1 {
            &self.verified_locator
        }

        fn canonical_path(&self) -> &Path {
            &self.canonical_path
        }

        fn issue_operation_lease(
            &self,
        ) -> Result<Arc<dyn RetainedGraphStoreLeaseV1>, RetainedGraphStoreOwnerOperationLeaseErrorV1>
        {
            Ok(Arc::new(Self {
                binding: self.binding.clone(),
                verified_locator: self.verified_locator.clone(),
                canonical_path: self.canonical_path.clone(),
            }))
        }
    }

    struct TestProbe {
        cancellation: RuntimeCancellationIdentityV1,
        deadline: RuntimeDeadlineV1,
        commit_started: AtomicBool,
    }

    impl RuntimeRequestProbeV1 for TestProbe {
        fn cancellation_identity(&self) -> &RuntimeCancellationIdentityV1 {
            &self.cancellation
        }

        fn deadline_identity(&self) -> &RuntimeDeadlineV1 {
            &self.deadline
        }

        fn interruption(&self) -> Option<RuntimeInterruptionV1> {
            None
        }

        fn try_begin_commit(&self) -> bool {
            self.commit_started
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
        }
    }

    fn control_and_probe() -> (RuntimeRequestControlV1, TestProbe) {
        let cancellation = RuntimeCancellationIdentityV1 {
            cancellation_id: RuntimeCancellationIdV1::new("reuse-test-cancellation").unwrap(),
            generation: 1,
        };
        let deadline = RuntimeDeadlineV1 {
            deadline_id: RuntimeDeadlineIdV1::new("reuse-test-deadline").unwrap(),
        };
        (
            RuntimeRequestControlV1 {
                requested_at: UtcMicros(1),
                deadline: deadline.clone(),
                cancellation: cancellation.clone(),
            },
            TestProbe {
                cancellation,
                deadline,
                commit_started: AtomicBool::new(false),
            },
        )
    }

    /// Journal-and-head fake for the publish/recover flows under test. The
    /// replay-pool collection surfaces (pages, retirement, cleanup) answer a
    /// typed infrastructure failure so any unexpected reach into them fails
    /// the test loudly instead of succeeding vacuously.
    #[derive(Default)]
    struct RecordedAuthority {
        next_sequence: u64,
        records: BTreeMap<GraphPublicationKeyV1, GraphPublicationReplayRecordV1>,
        pending: BTreeMap<GraphProjectionIdentityV1, GraphPublicationReplayRecordV1>,
        heads: BTreeMap<GraphProjectionIdentityV1, GraphVerifiedHeadV1>,
    }

    impl RecordedAuthority {
        fn stage(
            &mut self,
            publication: GraphPublicationReplayV1,
        ) -> GraphPublicationReplayRecordV1 {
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

    impl GraphPublicationStoreV1 for RecordedAuthority {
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
            Ok(self.pending.get(projection).cloned())
        }

        fn replay(
            &mut self,
            key: &GraphPublicationKeyV1,
            _context: &GraphPublicationOperationContextV1,
        ) -> GraphPublicationStoreResultV1<GraphPublicationReplayLookupV1> {
            Ok(match self.records.get(key) {
                Some(record) => GraphPublicationReplayLookupV1::Active(record.clone()),
                None => GraphPublicationReplayLookupV1::Missing,
            })
        }

        fn replay_page(
            &mut self,
            _request: &GraphPublicationReplayPageRequestV1,
            _context: &GraphPublicationOperationContextV1,
        ) -> GraphPublicationStoreResultV1<GraphPublicationReplayPageV1> {
            Err(GraphPublicationStoreErrorV1::Infrastructure(
                "not supported by this test authority".to_owned(),
            ))
        }

        fn projection_page(
            &mut self,
            _request: &GraphPublicationProjectionPageRequestV1,
            _context: &GraphPublicationOperationContextV1,
        ) -> GraphPublicationStoreResultV1<GraphPublicationProjectionPageV1> {
            Err(GraphPublicationStoreErrorV1::Infrastructure(
                "not supported by this test authority".to_owned(),
            ))
        }

        fn retire_replay(
            &mut self,
            _request: &GraphPublicationReplayRetirementV1,
            _context: &GraphPublicationOperationContextV1,
        ) -> GraphPublicationStoreResultV1<GraphReplayRetirementOutcomeV1> {
            Err(GraphPublicationStoreErrorV1::Infrastructure(
                "not supported by this test authority".to_owned(),
            ))
        }

        fn retire_verified_head_replay(
            &mut self,
            _request: &GraphPublicationReplayRetirementV1,
            _expected_head: &GraphVerifiedHeadV1,
            _context: &GraphPublicationOperationContextV1,
        ) -> GraphPublicationStoreResultV1<GraphReplayRetirementOutcomeV1> {
            Err(GraphPublicationStoreErrorV1::Infrastructure(
                "not supported by this test authority".to_owned(),
            ))
        }

        fn discard_pending_replay(
            &mut self,
            _request: &tracedecay_store::runtime::GraphPendingReplayDiscardV1,
            _context: &GraphPublicationOperationContextV1,
        ) -> GraphPublicationStoreResultV1<
            tracedecay_store::runtime::GraphPendingReplayDiscardOutcomeV1,
        > {
            Err(GraphPublicationStoreErrorV1::Infrastructure(
                "not supported by this test authority".to_owned(),
            ))
        }

        fn retired_cleanup_page(
            &mut self,
            _request: &GraphPublicationRetiredCleanupPageRequestV1,
            _context: &GraphPublicationOperationContextV1,
        ) -> GraphPublicationStoreResultV1<GraphPublicationRetiredCleanupPageV1> {
            Err(GraphPublicationStoreErrorV1::Infrastructure(
                "not supported by this test authority".to_owned(),
            ))
        }

        fn finalize_retired_replay_cleanup(
            &mut self,
            _request: &GraphPublicationReplayRetirementV1,
            _context: &GraphPublicationOperationContextV1,
        ) -> GraphPublicationStoreResultV1<GraphRetiredReplayCleanupFinalizeOutcomeV1> {
            Err(GraphPublicationStoreErrorV1::Infrastructure(
                "not supported by this test authority".to_owned(),
            ))
        }

        fn verified_head(
            &mut self,
            projection: &GraphProjectionIdentityV1,
            _context: &GraphPublicationOperationContextV1,
        ) -> GraphPublicationStoreResultV1<Option<GraphVerifiedHeadV1>> {
            Ok(self.heads.get(projection).cloned())
        }

        fn compare_and_swap_verified_head(
            &mut self,
            request: &GraphVerifiedHeadCompareAndSwapV1,
            _context: &GraphPublicationOperationContextV1,
        ) -> GraphPublicationStoreResultV1<GraphVerifiedHeadCasOutcomeV1> {
            let record = self
                .records
                .get(&request.publication_key)
                .cloned()
                .ok_or_else(|| {
                    GraphPublicationStoreErrorV1::Infrastructure(
                        "unstaged test publication".to_owned(),
                    )
                })?;
            if self.heads.get(&request.publication_key.projection)
                != request.expected_prior_head.as_ref()
            {
                return Ok(GraphVerifiedHeadCasOutcomeV1::Conflict {
                    actual: self.heads.get(&request.publication_key.projection).cloned(),
                });
            }
            let head = GraphVerifiedHeadV1::from_replay(&record, request.recovered_digest.clone())
                .unwrap();
            self.heads
                .insert(request.publication_key.projection.clone(), head.clone());
            self.pending.remove(&request.publication_key.projection);
            Ok(GraphVerifiedHeadCasOutcomeV1::Advanced(head))
        }
    }

    fn binding() -> StoreRuntimeBindingV1 {
        StoreRuntimeBindingV1::new(
            StoreShardIdV1::project(
                BrainId::try_from("brain.publication-reuse".to_owned()).unwrap(),
                UserProfileId::try_from("profile.publication-reuse".to_owned()).unwrap(),
                ProjectId::try_from("project.publication-reuse".to_owned()).unwrap(),
            ),
            StoreIncarnationV1::new(1).unwrap(),
            StoreAuthorityEpochV1::new(1).unwrap(),
        )
    }

    fn registration(binding: StoreRuntimeBindingV1, root: &Path) -> GraphDbRegistration {
        let canonical_path = root.join("graph.grafeo");
        let verified_locator = VerifiedStoreLocatorV1::new(
            binding.shard_id.clone(),
            binding.incarnation,
            canonical_store_locator_digest(&canonical_path).unwrap(),
        );
        GraphDbRegistration {
            authority_lease: Arc::new(TestGraphLease {
                binding,
                verified_locator,
                canonical_path,
            }),
            cancellation: Arc::new(TestCancellation),
            lifecycle_cancellation: Arc::new(TestCancellation),
            deadline: Instant::now() + Duration::from_secs(30),
        }
    }

    fn mount(registry: &GraphDbRegistry, binding: &StoreRuntimeBindingV1, root: &Path) {
        let operation = registration(binding.clone(), root);
        let authority_attachment = Box::new(TestGraphLease {
            binding: operation.authority_lease.binding().clone(),
            verified_locator: operation.authority_lease.verified_locator().clone(),
            canonical_path: operation.authority_lease.canonical_path().to_path_buf(),
        });
        let attachment = registry
            .resolve_owner_attachment(GraphDbOwnerRegistrationV1 {
                operation,
                authority_attachment,
            })
            .unwrap();
        drop(attachment);
    }

    fn test_manifest(projection: GraphProjectionIdentity) -> GraphGenerationManifest {
        GraphGenerationManifest::new(
            projection,
            GraphGenerationId::new("reuse-g1").unwrap(),
            SourceGeneration::new("source:reuse-g1".to_owned()).unwrap(),
            GraphWatermark::new("watermark:reuse-g1".to_owned()).unwrap(),
            Vec::new(),
            vec![
                GraphEntity::new(
                    GraphEntityId::new("entity:reuse").unwrap(),
                    BTreeSet::new(),
                    BTreeMap::from([
                        (
                            GraphPropertyName::new("marker").unwrap(),
                            GraphProperty::String("reuse".to_owned()),
                        ),
                        // A Bytes property matches the serialized-record shape
                        // every production code graph takes, so these reuse
                        // and marker tests exercise the compact artifact form.
                        (
                            GraphPropertyName::new("payload").unwrap(),
                            GraphProperty::Bytes(vec![0x7d, 0x11, 0x03]),
                        ),
                    ]),
                )
                .unwrap(),
            ],
            Vec::new(),
        )
        .unwrap()
    }

    struct PublishedFixture {
        _temp: TempDir,
        registry: GraphDbRegistry,
        binding: StoreRuntimeBindingV1,
        root: PathBuf,
        authority: RecordedAuthority,
        key: GraphPublicationKeyV1,
        head: GraphVerifiedHeadV1,
        generation: GraphGenerationId,
        projection: GraphProjectionIdentity,
    }

    /// Publishes one inline-manifest generation and asserts its proof
    /// streamed the stored rows exactly once, so every later assertion on
    /// the enumeration counter is against a live, observed baseline.
    fn published_fixture() -> PublishedFixture {
        let temp = TempDir::new().unwrap();
        let root = temp.path().to_path_buf();
        let registry = GraphDbRegistry::new(GraphDbRegistryConfig { max_open: 1 }).unwrap();
        let binding = binding();
        mount(&registry, &binding, &root);
        let mut authority = RecordedAuthority::default();
        let projection = GraphProjectionIdentity::new(
            GraphNamespace::new("namespace:publication-reuse").unwrap(),
            GraphProjectionId::new("code").unwrap(),
        );
        let manifest = test_manifest(projection.clone());
        let record = authority.stage(
            manifest
                .relational_replay(
                    binding.shard_id.clone(),
                    GraphIdempotencyKey::new("publish:reuse-g1").unwrap(),
                    GraphPublicationInputDigestV1::new(format!("sha256:{}", "a".repeat(64)))
                        .unwrap(),
                    None,
                    &|| Ok(()),
                )
                .unwrap(),
        );
        let key = record.publication.key.clone();
        let (control, probe) = control_and_probe();
        let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
        reset_recovered_generation_enumerations();
        // Discard what the fixture's own publication proved; only the
        // operation under test is being counted.
        let _ = crate::take_graph_db_verification_counters();
        reset_sealed_copy_proofs();
        let first = registry
            .publish_verified(
                registration(binding.clone(), &root),
                &mut authority,
                &context,
                &key,
                None,
            )
            .unwrap();
        assert_eq!(
            recovered_generation_enumerations(),
            0,
            "the durable sealed proof must replace the staging proof"
        );
        // The sealed per-generation copy is proved after durable reopen,
        // before it can be installed or answer a read.
        assert_eq!(
            sealed_copy_proofs(),
            1,
            "a first seal proves the exact durable artifact before installation"
        );
        let head = first.head.clone();
        assert_eq!(first.snapshot.generation(), &manifest.generation);
        let generation = manifest.generation.clone();
        drop(first);
        PublishedFixture {
            _temp: temp,
            registry,
            binding,
            root,
            authority,
            key,
            head,
            generation,
            projection,
        }
    }

    /// A delayed batch destructor may run after hibernation reset the
    /// generation state or another retirement path replaced a reservation.
    /// Its old token must not withdraw the successor's reader fence.
    #[test]
    fn abandoned_retirement_batch_cannot_clear_a_successor_reservation() {
        let fixture = published_fixture();
        let database = fixture
            .registry
            .resolve(registration(fixture.binding.clone(), &fixture.root))
            .unwrap();
        let locator = GenerationLocator::new(fixture.projection.clone(), fixture.generation);
        let replay = fixture.authority.records[&fixture.key].clone();
        for reset in [false, true] {
            let old_reservation = Arc::new(());
            database
                .wait_verified_generations_write()
                .unwrap()
                .retiring
                .insert(locator.clone(), Arc::clone(&old_reservation));
            let abandoned = super::SupersededRetirementBatchV1 {
                database: &database,
                reservation: old_reservation,
                pending: vec![(locator.clone(), replay.clone())].into_iter(),
            };
            let successor = Arc::new(());
            {
                let mut state = database.wait_verified_generations_write().unwrap();
                if reset {
                    *state = crate::lease::VerifiedGenerationState::default();
                }
                state
                    .retiring
                    .insert(locator.clone(), Arc::clone(&successor));
            }
            drop(abandoned);
            assert!(
                database
                    .wait_verified_generations_write()
                    .unwrap()
                    .retiring
                    .get(&locator)
                    .is_some_and(|reservation| Arc::ptr_eq(reservation, &successor)),
                "an old batch cannot release a successor reservation (state reset: {reset})"
            );
            assert!(
                matches!(
                    database.verified_generation(&locator),
                    Err(GraphDbError::Conflict { .. })
                ),
                "the successor's fence must still refuse a new reader"
            );
        }
    }

    /// A panic while holding the reader-fence state poisons the lock.
    /// Explicit cleanup must report Unavailable; the destructor must not
    /// silently recover the poisoned state or withdraw its reservation.
    #[test]
    fn abandoned_retirement_cleanup_reports_poison_without_mutating_fences() {
        let fixture = published_fixture();
        let database = fixture
            .registry
            .resolve(registration(fixture.binding.clone(), &fixture.root))
            .unwrap();
        let locator = GenerationLocator::new(fixture.projection.clone(), fixture.generation);
        let reservation = Arc::new(());
        database
            .wait_verified_generations_write()
            .unwrap()
            .retiring
            .insert(locator.clone(), Arc::clone(&reservation));
        let mut abandoned = super::SupersededRetirementBatchV1 {
            database: &database,
            reservation: Arc::clone(&reservation),
            pending: vec![(
                locator.clone(),
                fixture.authority.records[&fixture.key].clone(),
            )]
            .into_iter(),
        };
        let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _state = database.inner.verified_generations.write().unwrap();
            panic!("poison generation-state lock during retirement");
        }));
        assert!(panic.is_err());
        assert!(matches!(
            abandoned.release_pending(),
            Err(GraphDbError::Unavailable { .. })
        ));
        drop(abandoned);
        assert!(matches!(
            database.wait_verified_generations_write(),
            Err(GraphDbError::Unavailable { .. })
        ));
        let poisoned = database
            .inner
            .verified_generations
            .read()
            .err()
            .expect("lock poisoned");
        assert!(
            poisoned
                .into_inner()
                .retiring
                .get(&locator)
                .is_some_and(|token| Arc::ptr_eq(token, &reservation))
        );
    }

    #[test]
    fn sealed_snapshot_recovers_without_opening_the_staging_registry() {
        let mut fixture = published_fixture();
        // Replace the fixture's inline replay with the production code-graph
        // replay shape. The sealed store was built from this exact manifest,
        // so its recovered digest and physical namespace stay unchanged while
        // the relational source now proves the direct-sealed route is the one
        // exercised below.
        let manifest = test_manifest(fixture.projection.clone());
        let replay = manifest
            .relational_sealed_replay(
                fixture.binding.shard_id.clone(),
                GraphIdempotencyKey::new("publish:reuse-g1").unwrap(),
                GraphPublicationInputDigestV1::new(format!("sha256:{}", "a".repeat(64))).unwrap(),
                None,
                SealedCodeGenerationReplay {
                    repository: RepositoryId::new("repository.publication-reuse").unwrap(),
                    generation: CodeGenerationId::new("code-generation.publication-reuse").unwrap(),
                    sealed_state_digest: SealedGraphStateDigest::try_from(format!(
                        "sha256:{}",
                        "b".repeat(64)
                    ))
                    .unwrap(),
                    projector_revision: GraphProjectorRevision::try_from(
                        "code-graph-projector.publication-reuse".to_owned(),
                    )
                    .unwrap(),
                },
                &|| Ok(()),
            )
            .unwrap();
        let record = GraphPublicationReplayRecordV1::new(fixture.head.sequence, replay).unwrap();
        fixture.key = record.publication.key.clone();
        fixture.head =
            GraphVerifiedHeadV1::from_replay(&record, fixture.head.recovered_digest.clone())
                .unwrap();
        fixture
            .authority
            .records
            .insert(fixture.key.clone(), record);
        fixture
            .authority
            .heads
            .insert(fixture.key.projection.clone(), fixture.head.clone());
        assert!(
            fixture
                .registry
                .close(&registration(fixture.binding.clone(), &fixture.root))
                .unwrap(),
            "the publishing runtime must close before cold direct recovery"
        );
        let unopened = GraphDbRegistry::new(GraphDbRegistryConfig { max_open: 1 }).unwrap();
        let (control, probe) = control_and_probe();
        let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
        let registration = registration(fixture.binding.clone(), &fixture.root);

        assert!(
            !unopened
                .shard_is_registered(&fixture.binding.shard_id)
                .unwrap()
        );
        let snapshot = unopened
            .recover_verified_sealed_snapshot(
                registration,
                &mut fixture.authority,
                &context,
                &fixture.key.projection,
            )
            .expect("the sealed artifact should recover without staging registration");

        assert_eq!(snapshot.verified_head(), &fixture.head);
        assert_eq!(snapshot.generation(), &fixture.generation);
        assert!(snapshot.serves_from_sealed_store());
        assert!(
            snapshot
                .entity(
                    &crate::GraphEntityRef::new(
                        fixture.projection.clone(),
                        crate::GraphEntityId::new("entity:reuse").unwrap(),
                    ),
                    Arc::new(TestCancellation),
                )
                .unwrap()
                .is_some()
        );
        assert!(
            !unopened
                .shard_is_registered(&fixture.binding.shard_id)
                .unwrap()
        );
    }

    #[test]
    fn direct_sealed_recovery_refuses_an_inline_replay() {
        let mut fixture = published_fixture();
        let unopened = GraphDbRegistry::new(GraphDbRegistryConfig { max_open: 1 }).unwrap();
        let (control, probe) = control_and_probe();
        let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();

        assert!(matches!(
            unopened.recover_verified_sealed_snapshot(
                registration(fixture.binding.clone(), &fixture.root),
                &mut fixture.authority,
                &context,
                &fixture.key.projection,
            ),
            Err(GraphDbError::Unavailable { message })
                if message == "graph replay has no sealed code-generation source"
        ));
        assert!(
            !unopened
                .shard_is_registered(&fixture.binding.shard_id)
                .unwrap()
        );
    }

    /// The recover-after-publish idempotent arm: republishing the exact
    /// journaled key whose verified head is already current must reuse the
    /// lease this same mounted instance proved moments earlier, zero
    /// additional stored-row enumerations, and still seat the head for
    /// reads. A follow-up recover on the same instance stays cache-served.
    #[test]
    fn recover_after_publish_reuses_the_instance_proof() {
        let mut fixture = published_fixture();
        let (control, probe) = control_and_probe();
        let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
        reset_recovered_generation_enumerations();
        // Discard what the fixture's own publication proved; only the
        // operation under test is being counted.
        let _ = crate::take_graph_db_verification_counters();
        reset_sealed_copy_proofs();
        let republished = fixture
            .registry
            .publish_verified(
                registration(fixture.binding.clone(), &fixture.root),
                &mut fixture.authority,
                &context,
                &fixture.key,
                None,
            )
            .unwrap();
        assert_eq!(republished.head, fixture.head);
        assert_eq!(republished.recovered_digest, fixture.head.recovered_digest);
        assert_eq!(republished.snapshot.generation(), &fixture.generation);
        assert_eq!(
            recovered_generation_enumerations(),
            0,
            "an idempotent republication on the proving instance must not re-enumerate the stored rows"
        );
        assert_eq!(
            sealed_copy_proofs(),
            0,
            "the installed sealed store is reused; no sealed copy is rebuilt or re-proven"
        );
        let seated = fixture
            .registry
            .verified_snapshot(
                registration(fixture.binding.clone(), &fixture.root),
                &fixture.projection,
            )
            .unwrap();
        assert_eq!(seated.generation(), &fixture.generation);
        drop(republished);
        drop(seated);

        reset_recovered_generation_enumerations();
        // Discard what the fixture's own publication proved; only the
        // operation under test is being counted.
        let _ = crate::take_graph_db_verification_counters();
        let recovered = fixture
            .registry
            .recover_verified_snapshot(
                registration(fixture.binding.clone(), &fixture.root),
                &mut fixture.authority,
                &context,
                &fixture.key.projection,
            )
            .unwrap();
        assert_eq!(recovered.generation(), &fixture.generation);
        assert_eq!(
            recovered_generation_enumerations(),
            0,
            "a recover on the proving instance must stay cache-served"
        );
    }

    /// A crash-recovery republication on a genuinely fresh-from-disk
    /// instance must pay the full recovered-digest proof, but exactly once.
    /// Before the duplicate-proof fix this path enumerated the stored rows
    /// twice: once for the close/reopen digest proof and once more re-loading
    /// the head it had just proven.
    #[test]
    fn fresh_instance_republication_streams_the_proof_exactly_once() {
        let mut fixture = published_fixture();
        assert!(
            fixture
                .registry
                .close(&registration(fixture.binding.clone(), &fixture.root))
                .unwrap()
        );
        mount(&fixture.registry, &fixture.binding, &fixture.root);
        let (control, probe) = control_and_probe();
        let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
        reset_recovered_generation_enumerations();
        // Discard what the fixture's own publication proved; only the
        // operation under test is being counted.
        let _ = crate::take_graph_db_verification_counters();
        let resumed = fixture
            .registry
            .publish_verified(
                registration(fixture.binding.clone(), &fixture.root),
                &mut fixture.authority,
                &context,
                &fixture.key,
                None,
            )
            .unwrap();
        assert_eq!(resumed.head, fixture.head);
        assert_eq!(resumed.snapshot.generation(), &fixture.generation);
        // One proof, whichever kind. Before the duplicate-proof fix this
        // enumerated the stored rows twice; since verify-once, an open over
        // unchanged container bytes settles it by marker instead. Either way the
        // invariant under test is that the work happens exactly once.
        let counters = crate::take_graph_db_verification_counters();
        assert_eq!(
            counters.full_verifications + counters.marker_hits,
            1,
            "a fresh-from-disk republication must prove the generation exactly once, not twice"
        );
        assert_eq!(
            recovered_generation_enumerations(),
            usize::from(counters.full_verifications == 1),
            "row enumeration must happen only when the proof was not inherited"
        );
    }

    /// A remount that recovers the generation adopts the on-disk sealed
    /// artifact through its verify-once marker: the artifact's bytes are the
    /// ones the build's post-reopen proof ran over, so adoption resolves by
    /// stat instead of re-streaming the sealed row proof, which is exactly
    /// the second half of the boot-from-sealed double verification.
    #[test]
    fn a_fresh_from_disk_recover_adopts_the_sealed_artifact_by_marker() {
        let mut fixture = published_fixture();
        assert!(
            fixture
                .registry
                .close(&registration(fixture.binding.clone(), &fixture.root))
                .unwrap()
        );
        mount(&fixture.registry, &fixture.binding, &fixture.root);
        let (control, probe) = control_and_probe();
        let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
        reset_sealed_copy_proofs();
        reset_sealed_copy_marker_hits();
        let recovered = fixture
            .registry
            .recover_verified_snapshot(
                registration(fixture.binding.clone(), &fixture.root),
                &mut fixture.authority,
                &context,
                &fixture.key.projection,
            )
            .unwrap();
        assert_eq!(recovered.generation(), &fixture.generation);
        assert_eq!(
            sealed_copy_proofs(),
            0,
            "adopting unchanged sealed bytes must not re-stream the sealed row proof"
        );
        assert_eq!(
            sealed_copy_marker_hits(),
            1,
            "the artifact's own verify-once marker resolves the adoption proof without re-streaming"
        );
    }

    /// The reuse never leaks across instances: a recover on a fresh
    /// re-mounted instance of the same store must run the full
    /// recovered-digest proof.
    #[test]
    fn a_fresh_from_disk_open_still_pays_the_recovered_digest_proof() {
        let mut fixture = published_fixture();
        assert!(
            fixture
                .registry
                .close(&registration(fixture.binding.clone(), &fixture.root))
                .unwrap()
        );
        mount(&fixture.registry, &fixture.binding, &fixture.root);
        let (control, probe) = control_and_probe();
        let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
        reset_recovered_generation_enumerations();
        // Discard what the fixture's own publication proved; only the
        // operation under test is being counted.
        let _ = crate::take_graph_db_verification_counters();
        let recovered = fixture
            .registry
            .recover_verified_snapshot(
                registration(fixture.binding.clone(), &fixture.root),
                &mut fixture.authority,
                &context,
                &fixture.key.projection,
            )
            .unwrap();
        assert_eq!(recovered.generation(), &fixture.generation);
        assert_eq!(recovered.verified_head(), &fixture.head);
        // A fresh-from-disk open must still *prove* the generation before
        // serving it. Since verify-once that proof may be inherited from a
        // marker over the same container bytes rather than re-streamed; what
        // must never happen is serving with no proof at all.
        let counters = crate::take_graph_db_verification_counters();
        assert_eq!(
            counters.full_verifications + counters.marker_hits,
            1,
            "a genuinely fresh-from-disk open must resolve the recovered-digest proof exactly once"
        );
        assert_eq!(
            recovered_generation_enumerations(),
            usize::from(counters.full_verifications == 1),
            "row enumeration must happen only when the proof was not inherited"
        );
    }

    #[test]
    fn corrupt_current_head_repair_clears_its_marker_across_restart() {
        let mut fixture = published_fixture();
        let manifest = Arc::new(test_manifest(fixture.projection.clone()));
        let identity = manifest.identity();
        let locator =
            GenerationLocator::new(identity.projection.clone(), identity.generation.clone());
        let database = fixture
            .registry
            .resolve(registration(fixture.binding.clone(), &fixture.root))
            .unwrap();
        database.quarantine_generation(&identity).unwrap();
        assert!(matches!(
            database.verified_generation(&locator),
            Err(GraphDbError::GenerationMismatch { .. })
        ));
        drop(database);
        assert!(
            fixture
                .registry
                .close(&registration(fixture.binding.clone(), &fixture.root))
                .unwrap(),
            "the quarantine must survive the restart before its exact-head repair"
        );
        mount(&fixture.registry, &fixture.binding, &fixture.root);

        let (control, probe) = control_and_probe();
        let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
        let repaired = fixture
            .registry
            .publish_verified(
                registration(fixture.binding.clone(), &fixture.root),
                &mut fixture.authority,
                &context,
                &fixture.key,
                Some(Arc::clone(&manifest).into()),
            )
            .unwrap();
        assert_eq!(repaired.head, fixture.head);
        assert_eq!(repaired.snapshot.generation(), &fixture.generation);
        assert_eq!(
            fixture.authority.heads[&fixture.key.projection],
            fixture.head
        );
        assert_eq!(
            fixture.authority.next_sequence, 1,
            "repairing a current quarantined head must not mint a successor replay"
        );
        drop(repaired);

        assert!(
            fixture
                .registry
                .close(&registration(fixture.binding.clone(), &fixture.root))
                .unwrap(),
            "the repaired marker must be checkpointed before another restart"
        );
        mount(&fixture.registry, &fixture.binding, &fixture.root);
        let database = fixture
            .registry
            .resolve(registration(fixture.binding.clone(), &fixture.root))
            .unwrap();
        assert!(
            !super::quarantined_generation_requires_repair(&database, &identity).unwrap(),
            "the exact-head repair must checkpoint the durable marker clear"
        );
        drop(database);
        let recovered = fixture
            .registry
            .recover_verified_snapshot(
                registration(fixture.binding.clone(), &fixture.root),
                &mut fixture.authority,
                &context,
                &fixture.key.projection,
            )
            .unwrap();
        assert_eq!(recovered.verified_head(), &fixture.head);
        assert_eq!(recovered.generation(), &fixture.generation);
    }

    #[test]
    fn corrupt_superseded_generation_cannot_clear_the_current_marker() {
        let mut fixture = published_fixture();
        let manifest = Arc::new(test_manifest(fixture.projection.clone()));
        let identity = manifest.identity();
        let database = fixture
            .registry
            .resolve(registration(fixture.binding.clone(), &fixture.root))
            .unwrap();
        database.quarantine_generation(&identity).unwrap();
        drop(database);

        let mut newer_head = fixture.head.clone();
        newer_head.sequence =
            GraphPublicationSequenceV1::new(fixture.head.sequence.get() + 1).unwrap();
        newer_head.key.generation = GraphGenerationIdV1::new("reuse-g2").unwrap();
        newer_head.key.idempotency_key =
            GraphPublicationIdempotencyKeyV1::new("publish:reuse-g2").unwrap();
        fixture
            .authority
            .heads
            .insert(fixture.key.projection.clone(), newer_head);

        let (control, probe) = control_and_probe();
        let context = GraphPublicationOperationContextV1::new(&control, &probe).unwrap();
        assert!(matches!(
            fixture.registry.publish_verified(
                registration(fixture.binding.clone(), &fixture.root),
                &mut fixture.authority,
                &context,
                &fixture.key,
                Some(manifest.into()),
            ),
            Err(GraphDbError::Conflict { .. })
        ));
        assert!(
            fixture
                .registry
                .close(&registration(fixture.binding.clone(), &fixture.root))
                .unwrap(),
            "a rejected superseded repair must leave the marker durable"
        );
        mount(&fixture.registry, &fixture.binding, &fixture.root);
        let database = fixture
            .registry
            .resolve(registration(fixture.binding.clone(), &fixture.root))
            .unwrap();
        assert!(super::quarantined_generation_requires_repair(&database, &identity).unwrap());
    }
}
