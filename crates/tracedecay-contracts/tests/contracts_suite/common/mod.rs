#![allow(dead_code)]

use std::collections::BTreeSet;

use tracedecay_contracts::{
    ApplicationOperation, AuthorityReceipt, CancellationContext, CapabilityGrantSnapshot, Deadline,
    EvidenceCoverage, EvidenceDomain, PageState, PolicyDecisionRef, RequestContext, RequestId,
    ResolvedScope, ResultContractRef, RetrievalEvidence, TemporalState,
};
use tracedecay_domain::{
    ActorId, ComponentVersion, ManifestDigest, ProjectId, RefId, RepositoryId, UtcMicros,
    WorktreeId,
};
use tracedecay_tool_catalog::{CapabilityId, SchemaId, SortContractId, UseCaseId};

pub const SHA256_A: &str =
    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
pub const SHA256_B: &str =
    "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

pub use tracedecay_domain::test_fixtures::fixture_abs_root;
pub use tracedecay_domain::test_fixtures::id;

pub fn digest(value: &str) -> ManifestDigest {
    ManifestDigest::new(value).expect("fixture digest is canonical")
}

pub fn result_contract() -> ResultContractRef {
    ResultContractRef::new(
        SchemaId::new("schema.application.fixture.result").unwrap(),
        1,
    )
    .unwrap()
}

pub fn operation() -> ApplicationOperation {
    ApplicationOperation::new(
        CapabilityId::new("capability.application.symbol-search").unwrap(),
        UseCaseId::new("use-case.application.symbol-search").unwrap(),
        result_contract(),
        true,
    )
}

pub fn scope() -> ResolvedScope {
    ResolvedScope::new(
        id::<ProjectId>("project.fixture"),
        id::<RepositoryId>("repository.fixture"),
        id::<WorktreeId>("worktree.fixture"),
        Some(id::<RefId>("refs/heads/main")),
    )
    .unwrap()
}

pub fn context(operation: &ApplicationOperation) -> RequestContext {
    granted_context(operation, "grant.fixture", SHA256_A, "request.fixture")
}

pub fn next_request_context(operation: &ApplicationOperation) -> RequestContext {
    granted_context(
        operation,
        "grant.fixture.next-request",
        SHA256_B,
        "request.fixture.next",
    )
}

fn granted_context(
    operation: &ApplicationOperation,
    grant_id: &str,
    grant_digest: &str,
    request_id: &str,
) -> RequestContext {
    let scope = scope();
    let grant = CapabilityGrantSnapshot::new(
        id(grant_id),
        1,
        digest(grant_digest),
        id::<ActorId>("actor.issuer"),
        UtcMicros(1),
        UtcMicros(1_000),
        scope.clone(),
        BTreeSet::from([operation.capability_id().clone()]),
        BTreeSet::from([operation.use_case_id().clone()]),
        tracedecay_contracts::DisclosureClass::Evidence,
    )
    .unwrap();
    RequestContext::new(
        id::<ActorId>("actor.requester"),
        scope,
        grant,
        RequestId::new(request_id).unwrap(),
        Deadline::new(UtcMicros(500)).unwrap(),
        CancellationContext::active("cancel.fixture").unwrap(),
    )
    .unwrap()
}

pub fn authority(context: &RequestContext) -> AuthorityReceipt {
    AuthorityReceipt::from_context(
        context,
        PolicyDecisionRef::new(
            "policy.fixture",
            1,
            digest(SHA256_B),
            ComponentVersion::new("policy.evaluator.v1").unwrap(),
        )
        .unwrap(),
        UtcMicros(2),
    )
    .unwrap()
}

pub fn evidence<T>(payload: T) -> RetrievalEvidence<T> {
    RetrievalEvidence {
        payload: Some(payload),
        temporal: TemporalState::current(UtcMicros(2)),
        evidence_authorities: Vec::new(),
        coverage: EvidenceCoverage::complete(vec![EvidenceDomain::Symbol], 1, 1, 1).unwrap(),
        omissions: Vec::new(),
        scores: Vec::new(),
        contributions: Vec::new(),
        page: PageState::first_page(
            SortContractId::new("sort.symbol.fixture.v1").unwrap(),
            1,
            Some(1),
            1,
        )
        .unwrap(),
        finished_at: UtcMicros(3),
        budget: Default::default(),
        cancellation: None,
        cost: None,
    }
}
