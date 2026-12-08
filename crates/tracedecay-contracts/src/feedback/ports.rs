use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tracedecay_domain::feedback::{
    FeedbackAuthoritativeRuntimeStateV1, FeedbackCycleObservationV1, FeedbackCycleResultV1,
    FeedbackCycleTerminationV1, FeedbackDedupeKeyV1, FeedbackDiagnosticBaselineV1,
    FeedbackDiagnosticV1, FeedbackDurabilityV1, FeedbackEvaluationInputV1, FeedbackImpactV1,
};
use tracedecay_domain::{CodeGenerationId, UtcMicros};

use crate::context::{RequestContext, ResolvedScope};
use crate::diagnostics::{DiagnosticProviderIdentity, DiagnosticProviderResult};
use crate::error::ApplicationContractError;
use crate::handlers::ApplicationOperation;
use crate::result::{ApplicationProblem, AuthorityReceipt};

pub type FeedbackPortFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// One daemon-route authorization decision shared by feedback reads and the
/// one-shot cycle. The route owner retains its admission receipt and reloads
/// current authority immediately before publication; the feedback service
/// never invents or reconstructs that receipt.
pub trait FeedbackRouteAuthorizationPort {
    fn admit(
        &self,
        context: &RequestContext,
        operation: &ApplicationOperation,
        observed_at: UtcMicros,
    ) -> Result<AuthorityReceipt, ApplicationProblem>;

    fn recheck_publication(
        &self,
        context: &RequestContext,
        operation: &ApplicationOperation,
        admission: &AuthorityReceipt,
        observed_at: UtcMicros,
    ) -> Result<AuthorityReceipt, ApplicationProblem>;
}

/// Runtime state resolved by a daemon-owned authority. The current clean
/// generation is intentionally separate from the domain runtime snapshot:
/// generation identity is needed to reject an otherwise identical request
/// whose graph/diagnostic generation has drifted.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FeedbackRuntimeStateV1 {
    pub authoritative: FeedbackAuthoritativeRuntimeStateV1,
    pub generation_id: Option<CodeGenerationId>,
}

impl FeedbackRuntimeStateV1 {
    pub fn new(
        authoritative: FeedbackAuthoritativeRuntimeStateV1,
        generation_id: Option<CodeGenerationId>,
    ) -> Result<Self, ApplicationContractError> {
        authoritative.snapshot.validate()?;
        authoritative.runtime_watermark.validate()?;
        match (&authoritative.snapshot.content, &generation_id) {
            (
                tracedecay_domain::feedback::FeedbackContentIdentityV1::SavedContent { .. },
                Some(id),
            ) => {
                id.validate()?;
            }
            (tracedecay_domain::feedback::FeedbackContentIdentityV1::SavedContent { .. }, None) => {
                return Err(ApplicationContractError::Inconsistent {
                    field: "feedback runtime generation",
                });
            }
            (
                tracedecay_domain::feedback::FeedbackContentIdentityV1::EphemeralOverlay { .. },
                None,
            ) => {}
            (
                tracedecay_domain::feedback::FeedbackContentIdentityV1::EphemeralOverlay { .. },
                Some(_),
            ) => {
                return Err(ApplicationContractError::Inconsistent {
                    field: "overlay feedback runtime generation",
                });
            }
        }
        Ok(Self {
            authoritative,
            generation_id,
        })
    }

    pub fn validate_for(
        &self,
        input: &FeedbackEvaluationInputV1,
    ) -> Result<(), ApplicationContractError> {
        self.authoritative.validate_for(input)?;
        Self::new(self.authoritative.clone(), self.generation_id.clone())?;
        Ok(())
    }

    pub fn has_same_root(&self, input: &FeedbackEvaluationInputV1) -> bool {
        self.authoritative.snapshot.has_same_root(&input.request)
    }

    pub fn is_current_for(&self, input: &FeedbackEvaluationInputV1) -> bool {
        self.authoritative.snapshot.is_current_for(&input.request)
            && self.generation_id == input.target.generation_id
    }
}

/// Authoritative current-state boundary for feedback orchestration. The
/// request caller supplies an intended immutable input, never current runtime
/// truth. Implementations resolve scope/content/generation/policy/configuration
/// and prior baseline state against the admitted request context. `None` means
/// the authority is unavailable; a saved runtime with no prior baseline is a
/// resolved state whose `baseline_horizon` is `None`.
pub trait FeedbackRuntimeStatePort {
    fn resolve<'a>(
        &'a self,
        context: &'a RequestContext,
        input: &'a FeedbackEvaluationInputV1,
    ) -> FeedbackPortFuture<'a, Option<FeedbackRuntimeStateV1>>;
}

impl FeedbackRuntimeStatePort for Arc<dyn FeedbackRuntimeStatePort + Send + Sync> {
    fn resolve<'a>(
        &'a self,
        context: &'a RequestContext,
        input: &'a FeedbackEvaluationInputV1,
    ) -> FeedbackPortFuture<'a, Option<FeedbackRuntimeStateV1>> {
        (**self).resolve(context, input)
    }
}

/// Immutable diagnostics request supplied to one admitted feedback cycle.
/// The owning provider runtime remains responsible for execution, freshness,
/// and canonical diagnostic storage.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FeedbackDiagnosticsRequest {
    pub input: FeedbackEvaluationInputV1,
    pub providers: Vec<DiagnosticProviderIdentity>,
}

impl FeedbackDiagnosticsRequest {
    pub fn validate(&self) -> Result<(), ApplicationContractError> {
        self.input.validate()?;
        for provider in &self.providers {
            provider.validate()?;
        }
        if self
            .providers
            .iter()
            .enumerate()
            .any(|(index, provider)| self.providers[index.saturating_add(1)..].contains(provider))
        {
            return Err(ApplicationContractError::Duplicate {
                field: "feedback diagnostic provider identity",
            });
        }
        Ok(())
    }
}

/// Narrow adapter boundary for authoritative current diagnostics and their
/// diagnostics-history baselines. Saved results reuse canonical generation
/// diagnostics; dirty overlays use a structurally session-only payload. The
/// baseline method is never called for an overlay.
pub trait FeedbackDiagnosticsPort {
    fn diagnostics<'a>(
        &'a self,
        context: &'a RequestContext,
        request: &'a FeedbackDiagnosticsRequest,
    ) -> FeedbackPortFuture<'a, Vec<DiagnosticProviderResult<Vec<FeedbackDiagnosticV1>>>>;

    fn diagnostic_history<'a>(
        &'a self,
        context: &'a RequestContext,
        request: &'a FeedbackDiagnosticsRequest,
        runtime: &'a FeedbackRuntimeStateV1,
    ) -> FeedbackPortFuture<'a, Vec<FeedbackDiagnosticBaselineV1>>;
}

/// Typed graph/test request. The graph/query owner resolves all callers,
/// files, tests, anchors, coverage, and staleness.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FeedbackImpactRequest {
    pub input: FeedbackEvaluationInputV1,
}

impl FeedbackImpactRequest {
    pub fn validate(&self) -> Result<(), ApplicationContractError> {
        self.input.validate()?;
        Ok(())
    }
}

/// Graph/test truth remains explicit even when a provider completed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FeedbackImpactPortOutcome {
    Complete(FeedbackImpactV1),
    Partial(FeedbackImpactV1),
    Stale,
    Cancelled,
    TimedOut,
    Unavailable,
}

/// Narrow port into Plan-05-owned impact and affected-test evidence.
pub trait FeedbackImpactPort {
    fn impact<'a>(
        &'a self,
        context: &'a RequestContext,
        request: &'a FeedbackImpactRequest,
    ) -> FeedbackPortFuture<'a, FeedbackImpactPortOutcome>;
}

/// Exact source-level dedupe outcome. This port owns any restart-safe
/// implementation; the feedback service holds no dedupe storage itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FeedbackCycleDedupeState {
    Unique,
    Duplicate,
    Cancelled,
    TimedOut,
    Unavailable,
}

/// Exact durable publication proposed after the service has completed its
/// final authorization and runtime checks. It is intentionally complete
/// enough for a daemon-owned ledger to atomically compare the key, guard on
/// the authoritative runtime and authorization state, and make the inspectable
/// result visible in one transaction.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FeedbackPublicationV1 {
    pub input: FeedbackEvaluationInputV1,
    pub dedupe_key: FeedbackDedupeKeyV1,
    pub result: FeedbackCycleResultV1,
    pub runtime: FeedbackRuntimeStateV1,
    pub authorized_scope: ResolvedScope,
    pub authority: AuthorityReceipt,
}

impl FeedbackPublicationV1 {
    pub fn new(
        input: FeedbackEvaluationInputV1,
        dedupe_key: FeedbackDedupeKeyV1,
        result: FeedbackCycleResultV1,
        runtime: FeedbackRuntimeStateV1,
        authorized_scope: ResolvedScope,
        authority: AuthorityReceipt,
    ) -> Result<Self, ApplicationContractError> {
        let publication = Self {
            input,
            dedupe_key,
            result,
            runtime,
            authorized_scope,
            authority,
        };
        publication.validate()?;
        Ok(publication)
    }

    /// Two incomplete evaluations can share the same committed evidence even
    /// when their cycle and result identities differ. No provider, authorization,
    /// finding, runtime or policy evidence may be dropped to make that true.
    ///
    /// Authorization is compared by what it admits: the authorized scope, the
    /// actor, the grant revision, the disclosure class, and the policy
    /// decision. The grant id and digest are not: each request mints its own
    /// time-bounded grant, so an identical re-evaluation always carries a new
    /// one. Reuse returns the committed record with its original receipt; the
    /// stored identity is never rebound to the new grant.
    pub fn same_incomplete_evidence(&self, current: &Self) -> bool {
        let left = &self.result;
        let right = &current.result;
        self.dedupe_key == current.dedupe_key
            && self.runtime == current.runtime
            && self.authorized_scope == current.authorized_scope
            && self.authority.grant_revision == current.authority.grant_revision
            && self.authority.disclosure == current.authority.disclosure
            && self.authority.policy == current.authority.policy
            && self.input.request.trigger == current.input.request.trigger
            && self.input.request.budget == current.input.request.budget
            && self.input.target == current.input.target
            && self.input.actor == current.input.actor
            && left.termination == FeedbackCycleTerminationV1::IncompleteCoverage
            && right.termination == FeedbackCycleTerminationV1::IncompleteCoverage
            && left.scope == right.scope
            && left.content_identity == right.content_identity
            && left.durability == right.durability
            && left.policy_digest == right.policy_digest
            && left.configuration_digest == right.configuration_digest
            && left.provider_states == right.provider_states
            && left.advisory_provider_states == right.advisory_provider_states
            && left.baseline_states == right.baseline_states
            && left.impact == right.impact
            && left.impact_state == right.impact_state
            && left.affected_tests_state == right.affected_tests_state
            && left.findings == right.findings
            && left.total_findings == right.total_findings
            && left.returned_findings == right.returned_findings
            && left.omitted_findings == right.omitted_findings
            && left.advisory_only == right.advisory_only
    }

    pub fn validate(&self) -> Result<(), ApplicationContractError> {
        self.input.validate()?;
        self.input.saved()?;
        self.dedupe_key.validate()?;
        self.result.validate()?;
        self.runtime.validate_for(&self.input)?;
        self.authorized_scope.validate()?;
        self.authority.validate_for(&self.authorized_scope)?;
        if !self.runtime.is_current_for(&self.input)
            || self.authorized_scope.project_id != self.input.request.scope.project_id
            || self.authorized_scope.repository_id != self.input.request.scope.repository_id
            || self.authorized_scope.worktree_id != self.input.request.scope.worktree_id
            || self
                .authorized_scope
                .reference
                .as_ref()
                .map(|reference| reference.as_str())
                != Some(self.input.request.scope.branch_ref.as_str())
            || self.result.durability != FeedbackDurabilityV1::Durable
            || self.result.cycle_id != self.input.request.cycle_id
            || self.result.scope != self.input.request.scope
            || self.result.policy_digest != self.input.request.policy_digest
            || self.result.configuration_digest != self.input.request.configuration_digest
            || !matches!(
                self.result.termination,
                FeedbackCycleTerminationV1::Clean
                    | FeedbackCycleTerminationV1::Blocked
                    | FeedbackCycleTerminationV1::IncompleteCoverage
            )
            || (self.result.termination == FeedbackCycleTerminationV1::Blocked
                && self.result.total_findings == 0)
        {
            return Err(ApplicationContractError::Inconsistent {
                field: "feedback publication",
            });
        }
        Ok(())
    }
}

/// Result of the daemon-serialized publication compare-and-insert.
/// `Duplicate` is reserved for a completed result or its exact replay.
/// `Reused` carries the committed incomplete result, preserving its
/// read handles without inserting a false identity or claiming remote success.
/// Cancellation, timeout and unavailable states do not write a publication.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FeedbackPublicationRecordState {
    Recorded,
    Reused(Box<FeedbackPublicationV1>),
    Duplicate,
    Cancelled,
    TimedOut,
    Unavailable,
}

pub trait FeedbackCycleDedupePort {
    /// Looks up only previously completed publication for `key` in the
    /// daemon-owned restart-safe ledger. It must not consume or reserve the key:
    /// doing so before the final authorization/watermark check would turn a
    /// failed attempt into a false replay. Both this lookup and
    /// `record_publication` are linearized by the same daemon/store authority.
    fn lookup_completed<'a>(
        &'a self,
        context: &'a RequestContext,
        key: &'a FeedbackDedupeKeyV1,
    ) -> FeedbackPortFuture<'a, FeedbackCycleDedupeState>;

    /// Atomically records a validated inspectable publication. The
    /// implementation rechecks the supplied runtime and authorization guards
    /// in the same serialized operation as its insert/CAS. Only clean and
    /// blocked publications consume the completed-result dedupe key.
    fn record_publication<'a>(
        &'a self,
        context: &'a RequestContext,
        publication: &'a FeedbackPublicationV1,
    ) -> FeedbackPortFuture<'a, FeedbackPublicationRecordState>;
}

/// Authorized read of the newest already-committed publication in the exact
/// request scope. Implementations must not return pending, uncommitted, stale,
/// differently scoped, or no-longer-authorized evidence.
pub trait FeedbackPublicationReadPort {
    fn latest_committed<'a>(
        &'a self,
        context: &'a RequestContext,
        observed_at: UtcMicros,
    ) -> FeedbackPortFuture<'a, Option<FeedbackPublicationV1>>;
}

/// Best-effort, privacy-safe observation emission. Observation delivery can
/// never alter cycle truth or trigger another feedback cycle. Implementations
/// must submit to a bounded non-blocking sink rather than synchronously write
/// telemetry on the feedback path.
pub trait FeedbackObservationPort {
    fn observe(&self, input: &FeedbackEvaluationInputV1, observation: FeedbackCycleObservationV1);
}

impl FeedbackObservationPort for Arc<dyn FeedbackObservationPort + Send + Sync> {
    fn observe(&self, input: &FeedbackEvaluationInputV1, observation: FeedbackCycleObservationV1) {
        (**self).observe(input, observation);
    }
}
