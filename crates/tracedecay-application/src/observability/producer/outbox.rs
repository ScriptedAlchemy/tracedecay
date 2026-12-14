use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tokio::sync::{Mutex as AsyncMutex, mpsc};
use tracedecay_contracts::ApplicationContractError;
use tracedecay_domain::{CoverageStateV1, ObservabilityEnvelopeV1};
use tracedecay_global_db::{
    AnalyticsEventInsert, ObservabilityEmissionClaimV1, ObservabilityEmissionOutboxRecordV1,
    ObservabilityOwnerEmissionWriteOutcomeV1, ObservabilityOwnerEmissionWriteV1,
    PreparedObservabilityEmissionV1, RegisteredGlobalDb,
};
use tracedecay_runtime_core::native_runtime::{TimeoutError, timeout};

use super::{
    BoundedObservabilityProducerV1, MAX_PRODUCER_CAPACITY, ObservabilityEmissionOutcomeV1,
    ObservabilityOwnerEmissionOutcomeV1, ObservabilityProducerIdentityV1, ProducerWorkerProgress,
    QueuedObservation, QueuedOwnerFact, prepare_delivery_with_identity,
};

impl BoundedObservabilityProducerV1 {
    /// Offer one owner fact without waiting for storage. The worker claims the
    /// exact normalized fact before settlement; queue pressure is represented
    /// by the producer's ordinary drop carrier.
    pub fn try_emit_owner_fact(
        &self,
        envelope: ObservabilityEnvelopeV1,
    ) -> Result<ObservabilityEmissionOutcomeV1, &'static str> {
        let _emission_guard = self
            .core
            .emission_lock
            .lock()
            .map_err(|_| "observability_producer_lock_poisoned")?;
        self.validate_admission(&envelope)?;
        self.prepare_delivery(envelope.clone(), 1, false)?;
        let owner_fact_json = normalized_owner_fact_json(&envelope)
            .map_err(|_| "observability_owner_fact_serialization")?;
        self.offer_unclaimed_owner(envelope, owner_fact_json)
    }

    /// Offer a bounded owner batch synchronously. No storage or task spawn
    /// occurs on the caller's product-response path.
    pub fn try_emit_owner_facts(
        &self,
        envelopes: Vec<ObservabilityEnvelopeV1>,
    ) -> Result<Vec<ObservabilityEmissionOutcomeV1>, &'static str> {
        if envelopes.is_empty() || envelopes.len() > MAX_PRODUCER_CAPACITY {
            return Err("observability_owner_batch_bounds");
        }
        let _emission_guard = self
            .core
            .emission_lock
            .lock()
            .map_err(|_| "observability_producer_lock_poisoned")?;
        let mut prepared = Vec::with_capacity(envelopes.len());
        for envelope in envelopes {
            self.validate_admission(&envelope)?;
            self.prepare_delivery(envelope.clone(), 1, false)?;
            let owner_fact_json = normalized_owner_fact_json(&envelope)
                .map_err(|_| "observability_owner_fact_serialization")?;
            prepared.push((envelope, owner_fact_json));
        }
        prepared
            .into_iter()
            .map(|(envelope, owner_fact_json)| {
                self.offer_unclaimed_owner(envelope, owner_fact_json)
            })
            .collect()
    }

    fn offer_unclaimed_owner(
        &self,
        envelope: ObservabilityEnvelopeV1,
        owner_fact_json: String,
    ) -> Result<ObservabilityEmissionOutcomeV1, &'static str> {
        match self.core.data.try_send(QueuedObservation {
            envelope,
            carried_drops: Vec::new(),
            owner_fact: Some(QueuedOwnerFact {
                json: owner_fact_json,
                durable_claimed: false,
                emission_identity: self.identity.clone(),
            }),
        }) {
            Ok(()) => Ok(ObservabilityEmissionOutcomeV1::Enqueued),
            Err(mpsc::error::TrySendError::Full(_)) => {
                let sequence = self.core.next_sequence.fetch_add(1, Ordering::AcqRel);
                self.record_capacity_drop(sequence)?;
                Ok(ObservabilityEmissionOutcomeV1::DroppedAtCapacity)
            }
            Err(mpsc::error::TrySendError::Closed(_)) => Err("observability_producer_closed"),
        }
    }

    /// Durably admit one owner-derived fact before offering its exact delivery
    /// to the bounded worker. Replays leave pending deliveries with the worker
    /// or restart recovery, so two carriers cannot race to settle one fact.
    pub fn emit_owner_fact(
        &self,
        envelope: ObservabilityEnvelopeV1,
    ) -> Pin<
        Box<
            dyn Future<
                    Output = Result<ObservabilityOwnerEmissionOutcomeV1, ApplicationContractError>,
                > + Send
                + '_,
        >,
    > {
        let persistence = self.core.deadlines.persistence;
        Box::pin(async move {
            timeout(persistence, self.emit_owner_fact_unbounded(envelope))
                .await
                .map_err(|_| {
                    ApplicationContractError::Domain(
                        "observability_outbox_admission_deadline".to_owned(),
                    )
                })?
        })
    }

    async fn emit_owner_fact_unbounded(
        &self,
        envelope: ObservabilityEnvelopeV1,
    ) -> Result<ObservabilityOwnerEmissionOutcomeV1, ApplicationContractError> {
        let _durable_guard = self.core.durable_emission_lock.lock().await;
        self.validate_admission(&envelope)
            .map_err(|error| ApplicationContractError::Domain(error.to_owned()))?;
        let owner_fact_json = normalized_owner_fact_json(&envelope).map_err(|error| {
            ApplicationContractError::Domain(format!(
                "observability owner fact serialization failed: {error}"
            ))
        })?;
        let owner_event_id = envelope.idempotency_key.clone();
        if self
            .core
            .db
            .observability_emission_claim(
                &self.identity.authorized_scope_ref,
                &owner_event_id,
                &owner_fact_json,
            )
            .await
            .map_err(ApplicationContractError::Domain)?
            .is_some()
        {
            return Ok(ObservabilityOwnerEmissionOutcomeV1::Replayed);
        }

        let permit = self.core.data.try_reserve().ok();
        let delayed = permit.is_none();
        let sequence = self.core.next_sequence.fetch_add(1, Ordering::AcqRel);
        let delivery = self
            .prepare_delivery(envelope, sequence, delayed)
            .map_err(|error| ApplicationContractError::Domain(error.to_owned()))?;
        let delivery_envelope_json = serde_json::to_string(&delivery).map_err(|error| {
            ApplicationContractError::Domain(format!(
                "observability delivery serialization failed: {error}"
            ))
        })?;
        let claim = self
            .core
            .db
            .claim_observability_emission(
                &self.identity.authorized_scope_ref,
                &owner_event_id,
                &owner_fact_json,
                &delivery_envelope_json,
            )
            .await
            .map_err(ApplicationContractError::Domain)?;
        match claim {
            ObservabilityEmissionClaimV1::Claimed { .. } => match permit {
                Some(permit) => {
                    permit.send(QueuedObservation {
                        envelope: delivery,
                        carried_drops: Vec::new(),
                        owner_fact: Some(QueuedOwnerFact {
                            json: owner_fact_json,
                            durable_claimed: true,
                            emission_identity: self.identity.clone(),
                        }),
                    });
                    Ok(ObservabilityOwnerEmissionOutcomeV1::Enqueued)
                }
                None => Ok(ObservabilityOwnerEmissionOutcomeV1::DeferredDurable),
            },
            ObservabilityEmissionClaimV1::Pending { .. }
            | ObservabilityEmissionClaimV1::Settled { .. } => {
                drop(permit);
                Ok(ObservabilityOwnerEmissionOutcomeV1::Replayed)
            }
        }
    }
}

#[tracing::instrument(
    name = "usecases.observability.outbox.claim_settle",
    level = "trace",
    skip_all
)]
pub(super) async fn claim_and_settle_owner_run(
    db: &RegisteredGlobalDb,
    next_sequence: &AtomicU64,
    run: Vec<(ObservabilityEnvelopeV1, QueuedOwnerFact)>,
    progress: &mut ProducerWorkerProgress,
    persistence_deadline: Duration,
) {
    let emissions = run
        .iter()
        .map(|(envelope, owner)| ObservabilityOwnerEmissionWriteV1 {
            project_id: envelope.scope_ref.clone(),
            owner_event_id: envelope.idempotency_key.clone(),
            owner_fact_json: owner.json.clone(),
        })
        .collect::<Vec<_>>();
    let prepare_new = |index: usize| {
        let (envelope, owner) = &run[index];
        // Allocate only after the registered lookup has shown this fact is new.
        let sequence = next_sequence.fetch_add(1, Ordering::AcqRel);
        let envelope = prepare_delivery_with_identity(
            &owner.emission_identity,
            envelope.clone(),
            sequence,
            false,
        )
        .map_err(|error| error.to_owned())?;
        let delivery_envelope_json = serde_json::to_string(&envelope)
            .map_err(|error| format!("observability delivery serialization failed: {error}"))?;
        let event = analytics_event_for_delivery(&envelope, delivery_envelope_json.clone());
        Ok(PreparedObservabilityEmissionV1 {
            delivery_envelope_json,
            event,
        })
    };
    let result = timeout(
        persistence_deadline,
        db.claim_and_settle_observability_emissions(&emissions, prepare_new),
    )
    .await;
    let Some(outcomes) = progress.record_outbox_result(result, "claim_settle") else {
        return;
    };
    for outcome in outcomes {
        match outcome {
            ObservabilityOwnerEmissionWriteOutcomeV1::Settled { .. } => {
                progress.persisted = progress.persisted.saturating_add(1);
            }
            ObservabilityOwnerEmissionWriteOutcomeV1::Rejected { error } => {
                progress
                    .first_error
                    .get_or_insert(ApplicationContractError::Domain(error));
            }
            ObservabilityOwnerEmissionWriteOutcomeV1::Replayed => {}
        }
    }
}

#[tracing::instrument(
    name = "usecases.observability.outbox.recover_pending",
    level = "trace",
    skip_all
)]
pub(super) async fn recover_pending(
    db: &RegisteredGlobalDb,
    identity: &ObservabilityProducerIdentityV1,
    data: &mpsc::Receiver<QueuedObservation>,
    durable_emission_lock: &AsyncMutex<()>,
    progress: &mut ProducerWorkerProgress,
    persistence_deadline: Duration,
) {
    // Admission holds this lock through queue handoff. An empty queue under
    // the lock ensures recovery cannot relabel a newly queued claim as delayed.
    let _durable_guard = durable_emission_lock.lock().await;
    if !data.is_empty() {
        return;
    }
    let result = timeout(
        persistence_deadline,
        db.pending_observability_emissions(&identity.authorized_scope_ref, MAX_PRODUCER_CAPACITY),
    )
    .await;
    let Some(pending) = progress.record_outbox_result(result, "pending_read") else {
        return;
    };
    for pending in pending {
        recover_pending_record(db, pending, progress, persistence_deadline).await;
    }
}

#[tracing::instrument(
    name = "usecases.observability.outbox.recover_record",
    level = "trace",
    skip_all
)]
async fn recover_pending_record(
    db: &RegisteredGlobalDb,
    pending: ObservabilityEmissionOutboxRecordV1,
    progress: &mut ProducerWorkerProgress,
    persistence_deadline: Duration,
) {
    let Some(delayed) =
        progress.retain_result(delayed_delivery_json(&pending.delivery_envelope_json))
    else {
        return;
    };
    let result = timeout(
        persistence_deadline,
        db.delay_observability_emission(
            &pending.project_id,
            &pending.owner_event_id,
            &pending.owner_fact_json,
            &pending.delivery_envelope_json,
            &delayed,
        ),
    )
    .await;
    let Some(ObservabilityEmissionClaimV1::Pending {
        delivery_envelope_json,
    }) = progress.record_outbox_result(result, "delay_claim")
    else {
        return;
    };
    let Some(envelope) = progress.retain_result(decode_pending_delivery(&delivery_envelope_json))
    else {
        return;
    };
    settle_durable(
        db,
        envelope,
        pending.owner_fact_json,
        progress,
        persistence_deadline,
    )
    .await;
}

#[tracing::instrument(
    name = "usecases.observability.outbox.settle",
    level = "trace",
    skip_all
)]
async fn settle_durable(
    db: &RegisteredGlobalDb,
    envelope: ObservabilityEnvelopeV1,
    owner_fact_json: String,
    progress: &mut ProducerWorkerProgress,
    persistence_deadline: Duration,
) {
    let delivery = serde_json::to_string(&envelope).map_err(|error| {
        ApplicationContractError::Domain(format!(
            "observability delivery serialization failed: {error}"
        ))
    });
    let Some(delivery_envelope_json) = progress.retain_result(delivery) else {
        return;
    };
    let event = analytics_event_for_delivery(&envelope, delivery_envelope_json.clone());
    let result = timeout(
        persistence_deadline,
        db.settle_observability_emission(
            &envelope.scope_ref,
            &envelope.idempotency_key,
            &owner_fact_json,
            &delivery_envelope_json,
            &event,
        ),
    )
    .await;
    if progress
        .record_outbox_result(result, "settle_delivery")
        .is_some()
    {
        progress.persisted = progress.persisted.saturating_add(1);
    }
}

/// Settles a queue carrier from the canonical outbox envelope. Recovery may
/// have changed a pending claim to its delayed representation after admission
/// handed the original carrier to the queue; the stored CAS value wins.
#[tracing::instrument(
    name = "usecases.observability.outbox.settle_claimed",
    level = "trace",
    skip_all
)]
pub(super) async fn settle_claimed_durable(
    db: &RegisteredGlobalDb,
    envelope: ObservabilityEnvelopeV1,
    owner_fact_json: String,
    progress: &mut ProducerWorkerProgress,
    persistence_deadline: Duration,
) {
    let result = timeout(
        persistence_deadline,
        db.observability_emission_claim(
            &envelope.scope_ref,
            &envelope.idempotency_key,
            &owner_fact_json,
        ),
    )
    .await;
    let Some(claim) = progress.record_outbox_result(result, "read_claim") else {
        return;
    };
    let delivery_envelope_json = match claim {
        Some(ObservabilityEmissionClaimV1::Pending {
            delivery_envelope_json,
        }) => delivery_envelope_json,
        Some(ObservabilityEmissionClaimV1::Settled { .. }) => return,
        Some(ObservabilityEmissionClaimV1::Claimed { .. }) => {
            progress.first_error.get_or_insert_with(|| {
                ApplicationContractError::Domain(
                    "observability claimed delivery state is invalid".to_owned(),
                )
            });
            return;
        }
        None => {
            progress.first_error.get_or_insert_with(|| {
                ApplicationContractError::Domain(
                    "observability claimed delivery is unavailable".to_owned(),
                )
            });
            return;
        }
    };
    let Some(canonical_envelope) =
        progress.retain_result(decode_pending_delivery(&delivery_envelope_json))
    else {
        return;
    };
    settle_durable(
        db,
        canonical_envelope,
        owner_fact_json,
        progress,
        persistence_deadline,
    )
    .await;
}

fn analytics_event_for_delivery(
    envelope: &ObservabilityEnvelopeV1,
    metadata_json: String,
) -> AnalyticsEventInsert {
    AnalyticsEventInsert {
        provider: "tracedecay-observability".to_owned(),
        project_id: envelope.scope_ref.clone(),
        session_id: None,
        timestamp: envelope.event_time_micros.div_euclid(1_000_000),
        event_kind: envelope.event_kind.clone(),
        hook_name: None,
        tool_name: None,
        tool_category: None,
        skill_name: None,
        hint_category: None,
        hint_id: Some(envelope.idempotency_key.clone()),
        outcome: envelope
            .terminal_result
            .map(|result| format!("{result:?}").to_ascii_lowercase()),
        metadata_json: Some(metadata_json),
    }
}

impl ProducerWorkerProgress {
    fn retain_result<T>(&mut self, result: Result<T, ApplicationContractError>) -> Option<T> {
        match result {
            Ok(value) => Some(value),
            Err(error) => {
                self.first_error.get_or_insert(error);
                None
            }
        }
    }

    fn record_outbox_result<T>(
        &mut self,
        result: Result<Result<T, String>, TimeoutError>,
        operation: &'static str,
    ) -> Option<T> {
        let result = match result {
            Ok(result) => result,
            Err(error) => {
                tracing::warn!(%error, operation, "observability persistence failed");
                Err("observability_persistence_deadline".to_owned())
            }
        };
        self.retain_result(result.map_err(ApplicationContractError::Domain))
    }
}

fn normalized_owner_fact_json(
    envelope: &ObservabilityEnvelopeV1,
) -> Result<String, serde_json::Error> {
    let mut owner = envelope.clone();
    owner.producer_revision = "producer-owned".to_owned();
    owner.configuration_revision = "producer-owned".to_owned();
    owner.policy_revision = "producer-owned".to_owned();
    owner.watermark = "producer-owned".to_owned();
    owner.process_boot_id = "producer-owned".to_owned();
    owner.producer_sequence = 0;
    serde_json::to_string(&owner)
}

pub(super) fn mark_delivery_delayed(envelope: &mut ObservabilityEnvelopeV1) {
    envelope.delayed_count = envelope.emitted_count;
    if matches!(
        envelope.coverage,
        CoverageStateV1::Known | CoverageStateV1::Sampled
    ) {
        envelope.coverage = CoverageStateV1::Partial;
        envelope.sampling_probability = None;
    }
}

fn delayed_delivery_json(delivery: &str) -> Result<String, ApplicationContractError> {
    let mut envelope = decode_pending_delivery(delivery)?;
    mark_delivery_delayed(&mut envelope);
    envelope
        .validate()
        .map_err(|error| ApplicationContractError::Domain(error.to_owned()))?;
    serde_json::to_string(&envelope).map_err(|error| {
        ApplicationContractError::Domain(format!(
            "observability delayed delivery serialization failed: {error}"
        ))
    })
}

fn decode_pending_delivery(
    delivery: &str,
) -> Result<ObservabilityEnvelopeV1, ApplicationContractError> {
    serde_json::from_str(delivery).map_err(|error| {
        ApplicationContractError::Domain(format!(
            "observability pending delivery decode failed: {error}"
        ))
    })
}
