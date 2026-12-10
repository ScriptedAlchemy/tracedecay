//! Deterministic, side-effect-free policy evaluators for TraceDecay V2.
//!
//! This crate receives immutable snapshots and produces typed decisions. It
//! never opens storage, reads configuration, invokes a provider, starts an
//! analyzer, executes Git, renders a transport response, or performs a clock
//! lookup. Every time-dependent fact is an explicit input.

#![forbid(unsafe_code)]

pub mod analyzer;
pub mod configuration;
pub mod curation;
pub mod diagnostic_curation;
pub mod git;
pub mod hint_delivery;
pub mod identity;
pub mod intent_action_facts;
pub mod intent_catalog;
pub mod intent_decision;
pub mod routing;
pub mod shell;

pub use curation::{
    CurationApplyAuthorityV1, CurationApplyDecisionV1, CurationApplyDispositionV1,
    CurationApplyPolicyInputV1, CurationApplySubjectV1, CurationValidationDispositionV1,
    evaluate_curation_apply,
};
pub use git::{
    GitConflictRiskV1, GitEffectAuthorizationV1, GitEffectClassificationInputV1,
    GitEffectClassifier, GitEffectClassifierV1, GitEffectDispositionV1, GitIndexEffectV1,
    GitPreviewPreconditionV1, GitRepositoryStateFactV1,
};
pub use routing::{
    CapabilityAvailabilityV1, CapabilityEffectClassV1, CapabilityRoutingDecisionV1, ScopeMatchV1,
    TruthFreshnessRequirementV1, TruthSourceStateV1,
};
