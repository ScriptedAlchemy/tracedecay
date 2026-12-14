use serde_json::json;
use tracedecay_contracts::retained_surfaces::{
    AutomationCommittedReceiptV1, AutomationRunRequestV1, AutomationTaskRequestV1,
    AutomationTaskV1, FactCommitDispositionV1, FactCommitOwnerV1,
    MemoryAutomationCurationOperationEffectV1, MemoryAutomationCurationReceiptV1,
    MemoryCuratorRunInputV1,
};
use tracedecay_domain::{
    FactAssertionId, FactEventId, FactId, FactIdentityMaterialV1, FactIdentitySourceV1,
    FactOwnerV1, ProjectId, ProvenanceId, RunId, canonical_sha256,
};
use tracedecay_session_memory::memory_mapping::commit_receipt;
use tracedecay_store::{
    FactCommitReceipt, ProjectMemoryFactCurationOperationEffectV1,
    ProjectMemoryFactCurationReceiptV1, ProjectMemoryFactIdV1,
};

use super::{project_committed_receipts, project_curation_receipt, project_run_summary};
use crate::automation::AutomationCommittedReceipt;

fn fact(owner: &FactOwnerV1, operation: &str) -> FactId {
    FactId::derive(
        &FactIdentityMaterialV1::new(
            owner.clone(),
            FactIdentitySourceV1::Application {
                operation_id: ProvenanceId::new(operation).expect("operation id"),
            },
        )
        .expect("identity material"),
    )
    .expect("owner-bound fact id")
}

#[test]
fn all_noop_curation_projects_accepted_effects_without_mutation_or_anchors() {
    let owner = FactOwnerV1::Profile;
    let run_id = RunId::new("run.projection.all-noop").expect("run id");
    let duplicate = fact(&owner, "operation.projection.all-noop.duplicate");
    let absent = fact(&owner, "operation.projection.all-noop.absent");
    let receipt: ProjectMemoryFactCurationReceiptV1 = serde_json::from_value(json!({
        "owner": owner,
        "operation_id": ProvenanceId::new("operation.projection.all-noop").expect("operation id"),
        "input_digest": "a".repeat(64),
        "automation_run_id": run_id,
        "operation_effects": [{
            "kind": "add",
            "fact_id": duplicate,
            "disposition": "near_duplicate",
            "closest_fact_id": duplicate,
            "similarity_millionths": 1_000_000,
            "commit": null,
        }, {
            "kind": "remove",
            "target_fact_id": absent,
            "disposition": "not_found",
            "remaining_fact_count": 0,
            "commit": null,
        }],
        "replay_fact_id": null,
        "replay_event_id": null,
        "changed_fact_ids": [],
        "accepted_operations": 2,
        "facts_added": 0,
        "facts_updated": 0,
        "facts_merged": 0,
        "facts_removed": 0,
        "normalized_tags": 0,
        "facts_linked": 0,
    }))
    .expect("canonical all-noop store receipt");

    let projected = project_curation_receipt(&receipt, receipt.replayed())
        .expect("project canonical all-noop receipt");
    assert_eq!(projected.accepted_operations, 2);
    assert_eq!(projected.facts_added, 0);
    assert_eq!(projected.facts_removed, 0);
    assert_eq!(projected.changed_fact_ids.len(), 0);
    assert!(projected.replay_fact_id.is_none());
    assert!(projected.replay_event_id.is_none());

    let canonical_digest =
        canonical_sha256(&("tracedecay.automation-run.curation-receipt.v1", &projected))
            .expect("canonical digest");
    let summary = project_run_summary(
        AutomationTaskV1::MemoryCurator,
        &[AutomationCommittedReceiptV1::Curation(
            MemoryAutomationCurationReceiptV1 {
                receipt: projected,
                canonical_digest,
            },
        )],
    )
    .expect("all-noop summary");

    assert_eq!(summary.reviewed_count, 2);
    assert_eq!(summary.accepted_count, 2);
    assert_eq!(summary.rejected_count, 0);
}

fn committed_curation_receipt(
    owner: &FactOwnerV1,
    run_id: &RunId,
    replayed: bool,
) -> ProjectMemoryFactCurationReceiptV1 {
    let fact_id = fact(owner, "operation.projection.committed");
    let fact_event =
        FactEventId::new("event.projection.committed.fact".to_owned()).expect("fact event id");
    let provenance_event = FactEventId::new("event.projection.committed.provenance".to_owned())
        .expect("provenance event id");
    let assertion_id =
        FactAssertionId::new("assertion.projection.committed".to_owned()).expect("assertion id");
    let commit = FactCommitReceipt::new(
        fact_id.clone(),
        owner.clone(),
        vec![fact_event, provenance_event.clone()],
        provenance_event,
        Some(assertion_id),
    )
    .expect("canonical commit receipt");
    let receipt = ProjectMemoryFactCurationReceiptV1::new(
        owner.clone(),
        ProvenanceId::new("operation.projection.committed".to_owned()).expect("operation id"),
        "c".repeat(64),
        Some(run_id.clone()),
        vec![
            ProjectMemoryFactCurationOperationEffectV1::normalize_tags(
                ProjectMemoryFactIdV1::new(owner.clone(), fact_id.clone()).expect("owned fact id"),
                commit,
            )
            .expect("normalize-tags effect"),
        ],
        vec![ProjectMemoryFactIdV1::new(owner.clone(), fact_id).expect("owned changed fact")],
    )
    .expect("canonical committed store receipt");
    if replayed {
        receipt.into_replayed()
    } else {
        receipt
    }
}

/// The projected commit receipt is the canonical memory mapper's receipt, so
/// ownership, event order, and assertion identity cannot drift between the
/// retained memory surface and the automation terminal that reports it.
#[test]
fn committed_curation_projects_the_canonical_commit_receipt_for_each_owner() {
    let run_id = RunId::new("run.projection.committed").expect("run id");
    let request = AutomationRunRequestV1 {
        run_id: run_id.clone(),
        task: AutomationTaskRequestV1::MemoryCurator(MemoryCuratorRunInputV1 {
            fact_review_limit: 24,
            min_confidence_millionths: 720_000,
        }),
    };
    let project_owner = FactOwnerV1::Project {
        project_id: ProjectId::new("project.projection.committed".to_owned()).expect("project id"),
    };

    for (owner, expected_owner) in [
        (FactOwnerV1::Profile, FactCommitOwnerV1::Profile),
        (
            project_owner.clone(),
            FactCommitOwnerV1::Project {
                project_id: ProjectId::new("project.projection.committed".to_owned())
                    .expect("project id"),
            },
        ),
    ] {
        for (replayed, expected_disposition) in [
            (false, FactCommitDispositionV1::Committed),
            (true, FactCommitDispositionV1::IdempotentReplay),
        ] {
            let store_receipt = committed_curation_receipt(&owner, &run_id, replayed);
            let store_commit = match store_receipt.operation_effects() {
                [ProjectMemoryFactCurationOperationEffectV1::NormalizeTags { commit, .. }] => {
                    commit
                }
                _ => panic!("normalize-tags fixture"),
            };
            let projected = project_committed_receipts(
                &request,
                &AutomationCommittedReceipt::MemoryCuration(store_receipt.clone()),
            )
            .expect("project committed curation receipt");
            let [AutomationCommittedReceiptV1::Curation(sealed)] = projected.as_slice() else {
                panic!("one sealed curation receipt")
            };

            assert_eq!(sealed.receipt.owner, expected_owner, "owner is preserved");
            assert_eq!(
                sealed.receipt.replay_fact_id.as_ref(),
                Some(store_commit.fact_id()),
                "the replay anchor names the committed fact"
            );
            assert_eq!(
                sealed.receipt.replay_event_id.as_ref(),
                Some(store_commit.last_event_id()),
                "the replay anchor names the last committed event"
            );
            let [MemoryAutomationCurationOperationEffectV1::NormalizeTags { commit, .. }] =
                sealed.receipt.operation_effects.as_slice()
            else {
                panic!("projected normalize-tags effect")
            };
            assert_eq!(commit.disposition, expected_disposition);
            assert_eq!(commit.owner, expected_owner);
            assert_eq!(commit.fact_id, store_commit.fact_id().clone());
            assert_eq!(
                commit.committed_event_ids,
                store_commit.committed_event_ids().to_vec(),
                "committed events keep their durable order"
            );
            assert_eq!(commit.last_event_id, store_commit.last_event_id().clone());
            assert_eq!(
                commit.active_assertion_id.as_ref(),
                store_commit.active_assertion_id(),
                "the active assertion identity is preserved"
            );
            assert_eq!(
                commit,
                &commit_receipt(store_commit, replayed),
                "the terminal carries exactly the canonical memory commit receipt"
            );
            assert_eq!(
                sealed.canonical_digest,
                canonical_sha256(&(
                    "tracedecay.automation-run.curation-receipt.v1",
                    &sealed.receipt
                ))
                .expect("canonical digest"),
                "the journal digest still binds the same domain label and receipt"
            );
        }
    }
}

#[test]
fn curation_receipt_without_its_outer_run_is_refused() {
    let owner = FactOwnerV1::Profile;
    let run_id = RunId::new("run.projection.unbound").expect("run id");
    let request = AutomationRunRequestV1 {
        run_id: RunId::new("run.projection.admitted").expect("admitted run id"),
        task: AutomationTaskRequestV1::MemoryCurator(MemoryCuratorRunInputV1 {
            fact_review_limit: 24,
            min_confidence_millionths: 720_000,
        }),
    };
    let error = project_committed_receipts(
        &request,
        &AutomationCommittedReceipt::MemoryCuration(committed_curation_receipt(
            &owner, &run_id, false,
        )),
    )
    .expect_err("a receipt bound to another run must be refused");
    assert_eq!(
        error.to_string(),
        "config error: automation application contract is invalid: memory curation receipt is not bound to its admitted outer run"
    );
}
