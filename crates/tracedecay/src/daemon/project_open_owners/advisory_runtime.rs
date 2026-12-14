//! Project-open composition for the canonical feedback and advisory owners.

use std::fmt::Write as _;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::watch;
use tracedecay_application::advisory::github_runtime::{
    ConfiguredGitHubSourceAccessAuthorityV1, GitHubDiscoveryControlV1,
    GitHubExactCommitDiscoveryOutcomeV1, GitHubProviderLifecycleV1, GitHubSourceAccessAuthorityV1,
    GitHubSourceReadingReceiptV1, GitHubSourceReadingV1, GitHubSourceStatusV1,
    GitHubSourceUnobservedV1, ProfileGitHubReadOnlyCredentialMountOutcomeV1,
    RegisteredGitHubReadOnlyCredentialV1, discover_exact_commit_pull_request_v1,
    github_repository_from_remote_v1, public_repository_read_credential_v1,
    record_github_source_reading_v1, resolve_registered_github_read_only_credential_v1,
};
use tracedecay_application::advisory::{
    AdvisoryCycleControl, AdvisoryCycleOutcome, AdvisoryCycleRequest, AdvisoryHookDeliveryV1,
    AdvisoryHookNoticeQueueV1, AdvisoryProductionOpenV1, AdvisoryProductionStartupRegistrationV1,
    AdvisoryRemoteEvidenceV1, AdvisoryRuntimeOpenV1, CiCodeAnchorStoreV1,
    CiRetainedProviderObservationAuthorityV1, CiSourceAccessAuthorityV1,
    GitHubCiRepositoryTargetV1, GitHubHttpReadConfigV1, GitHubReadOnlyCredentialV1,
    GitHubReadPermissionV1, GitHubRepositoryTargetV1, GitHubReviewProviderIdentityV1,
    GitHubReviewRefreshOutcomeV1, GitHubReviewRuntimeOwnerConfigV1,
    ProductionCiFailureDiscoveryOutcomeV1, ProductionCiProviderConfigV1,
    ProjectCiCodeAnchorStoreV1, ProjectCiRetainedObservationStoreV1,
    discover_production_ci_failure_request_v1, github_anchor_authorities_arc_v1,
    open_advisory_production_authorities, register_advisory_daemon_startup,
    register_advisory_hook_notice_queue, unregister_advisory_hook_notice_queue,
};
use tracedecay_application::advisory::{
    FeedbackProximityReadRuntimeV1, production_feedback_proximity_read_runtime_v1,
};
use tracedecay_application::delivery::{
    ProjectDeliveryProviderMountGateV1, ProjectDeliveryReadAuthorityOpenOutcomeV1,
    ProjectDeliveryReadHandleV1, ProjectDeliveryReadOpenV1, ProjectDeliveryReviewBodySourceV1,
    gated_project_delivery_read_handle_v1, open_project_delivery_read_authority_v1,
};
use tracedecay_application::feedback::observations::FeedbackObservationEmitterV1;
use tracedecay_application::feedback::{
    FeedbackCycleInvocation, FeedbackCycleRuntime, ProductionFeedbackCycleAuthorizationFuture,
    ProductionFeedbackCycleAuthorizationPort, ProductionFeedbackCycleOpenV1,
    ProductionFeedbackRuntimeStateV1, resolve_production_feedback_cycle_parts,
    resolve_project_feedback_scope_v1,
};
use tracedecay_application::lsp_runtime::DaemonLspSessionFactory;
use tracedecay_application::operation_stream::OperationKind;
use tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1;
use tracedecay_code_index_runtime::project_reads::code_index_disabled_for_scope;
use tracedecay_contracts::context_scout::{
    ContextScoutDeliveryOutcomeV1, ContextScoutServiceStateV1, ContextScoutSuppressionV1,
};
use tracedecay_contracts::feedback::observations::{
    FeedbackDeliveryRouteV1, FeedbackOperationV1, FeedbackOutcomeV1, FeedbackSourceEventV1,
};
use tracedecay_contracts::feedback::{
    FeedbackPortFuture, FeedbackRuntimeStatePort, GITHUB_REVIEW_INGEST_CAPABILITY_ID_V1,
    GITHUB_REVIEW_INGEST_USE_CASE_ID_V1, GitHubReviewReadRequestV1, PROXIMITY_CAPABILITY_ID_V1,
    PROXIMITY_USE_CASE_ID_V1, ProximityEvaluationRequestV1,
};
use tracedecay_contracts::{
    ApplicationProblem, CancellationContext, CapabilityGrantId, CapabilityGrantSnapshot, Deadline,
    DisclosureClass, LegalAction, RequestContext, RetryDirective, SafeDiagnostic, now_micros,
};
use tracedecay_domain::GitHeadStateV1;
use tracedecay_domain::canonical_text::encode_lowercase_hex;
use tracedecay_domain::feedback::{
    CiFailureParserIdentityV1, FeedbackScopeV1, FeedbackTriggerV1, GitHubPullRequestIdV1,
    GitHubReviewReadOperationV1,
};
use tracedecay_domain::{
    CommitId, ConfigurationRevisionId, HostKindV1, ManifestDigest, ProviderId, UtcMicros,
    canonical_sha256, sha256_prefix16,
};
use tracedecay_global_db::configuration::OwnedGlobalDbConfigurationControlStore;
use tracedecay_global_db::configuration::contracts::ports::ConfigurationCurrentStateV1;
use tracedecay_hooks::{
    HookConfigurationFileReaderV1, HookConfigurationReadOutcomeV1, HookConfigurationSubscriberV1,
    HookFeedbackRollbackSwitchV1, hook_configuration_path,
};
use tracedecay_lsp::analyzer::broker::AdmittedLspProvider;
use tracedecay_lsp::{
    DiagnosticTrigger, FeedbackCycleRequest, FeedbackCycleRuntimePort, LspRuntimeFailure,
    LspRuntimeFuture,
};
use tracedecay_runtime_core::cancellation::MonotonicDeadline;

use super::{POLICY_REVISION_V1, register_project_query_authority};
use crate::daemon::invocation_state::DaemonInvocationState;
use crate::mcp::McpServer;
use tracedecay_agent_hosts::agents::context_scout::address_registry::{
    ContextScoutAuthorityPinV1, ContextScoutCanonicalInputAssemblerV1,
    ContextScoutConfigurationPinV1, ProjectContextScoutAddressRegistryV1,
};
use tracedecay_agent_hosts::agents::context_scout::intent_pass::{
    ContextScoutIntentAnalyticsV1, ContextScoutIntentPassOutcomeV1, ContextScoutIntentPassV1,
    run_context_scout_intent_pass,
};
use tracedecay_agent_hosts::agents::context_scout::owner::ProjectContextScoutOwnerV1;
use tracedecay_agent_hosts::agents::context_scout::{
    ContextScoutDeliverySelectionInputV1, ContextScoutRuntimeOutcomeV1, ContextScoutTriggerV1,
};
use tracedecay_daemon_service::RegisteredDeliveryReadAuthorityV1;
use tracedecay_daemon_service::context_scout_lifecycle::{
    AuthorityRegistrationV1, register_context_scout_lifecycle_authority,
    unregister_context_scout_lifecycle_authority,
};
use tracedecay_daemon_service::{
    BoundedHookOrchestratorV1, ConfigurationRuntimeRefreshFuture, ConfigurationRuntimeRefreshPort,
    DaemonAdvisoryCycleInvocationFuture, DaemonAdvisoryCycleInvocationOwner,
    DaemonAdvisoryCycleInvocationPort, DaemonAdvisoryCycleInvocationRequest,
    DaemonAdvisoryCycleMountFuture, DaemonAdvisoryCycleMountV1,
    DaemonFeedbackProximityInvocationFuture, DaemonFeedbackProximityInvocationRequest,
    HookOrchestrationRequestV1, HookOrchestrationTriggerV1, HookOrchestrationWorkOutcomeV1,
    advisory_cycle_invocation_result, daemon_owned_project_source_access_at,
    feedback_proximity_invocation_result, project_open_source_access_authority,
    register_hook_orchestration_runtime, unregister_hook_orchestration_runtime,
};
use tracedecay_domain::errors::{Result, TraceDecayError};
use tracedecay_mcp::handlers::hook_runtime::daemon_mint_hook_v2_file_id;

mod deferred;
mod model;

use deferred::{AdvisoryMountPublisherV1, AdvisoryMountStateV1};
pub(crate) use model::ProjectOpenDependentOwnerState;
use model::advisory_monotonic_deadline;
#[cfg(test)]
mod scout_journey_tests;
#[cfg(test)]
mod tests;

#[derive(Clone)]
struct ProjectOpenAdvisoryFeedbackCycleV1 {
    producer: Arc<ProjectOpenScoutProducerV1>,
    operation_events: tracedecay_application::operation_stream::OperationEventAuthority,
    root_uri: String,
    ci_discovery_config: Option<ProductionCiProviderConfigV1>,
    hook_config_root: std::path::PathBuf,
    hook_worktree_id: [u8; 16],
}

struct ProjectOpenAdvisoryCycleExecutionV1 {
    context: RequestContext,
    outcome: AdvisoryCycleOutcome,
    configuration_digest: ManifestDigest,
    feedback_cycle: Arc<FeedbackCycleRuntime>,
    feedback_scope: FeedbackScopeV1,
}

/// Editor and hook feedback reads retained remote evidence only; the explicit
/// advisory operation refreshes GitHub and discovers and localizes CI.
#[derive(Clone, Copy)]
enum AdvisoryRemoteReadMode {
    LocalFeedback,
    ExplicitRefresh,
}

/// Everything one feedback cycle binds to a configuration revision and to the
/// checkout's branch and head commit. A cycle reads one pin, so its feedback
/// request, advisory registration, remote evidence, proximity read, and hook
/// notice all agree on the same scope.
#[derive(Clone)]
struct ProjectOpenFeedbackCyclePinV1 {
    revision_id: ConfigurationRevisionId,
    feedback_scope: FeedbackScopeV1,
    runtime: Arc<FeedbackCycleRuntime>,
    registration: Arc<AdvisoryProductionStartupRegistrationV1>,
    advisory_production: AdvisoryProductionOpenV1,
    github: Option<GitHubReviewRuntimeOwnerConfigV1>,
    github_review_read: Option<(GitHubPullRequestIdV1, GitHubReviewReadOperationV1)>,
    proximity_read: FeedbackProximityReadRuntimeV1,
}

struct PublishedAdvisoryRuntimeV1 {
    _registration: Arc<AdvisoryProductionStartupRegistrationV1>,
    _hook_notices: AdvisoryHookNoticeRegistrationV1,
    _scout_hooks: ScoutHookRegistrationV1,
}

struct AdvisoryHookNoticeRegistrationV1 {
    hook_project_id: [u8; 16],
    hook_worktree_id: [u8; 16],
    hook_notices: Arc<AdvisoryHookNoticeQueueV1>,
}

impl Drop for AdvisoryHookNoticeRegistrationV1 {
    fn drop(&mut self) {
        unregister_advisory_hook_notice_queue(
            self.hook_project_id,
            self.hook_worktree_id,
            &self.hook_notices,
        );
    }
}

/// Retains this runtime's hook-cycle registrations: the bounded orchestrator
/// published under the authenticated hook locators and, when this setup
/// installed it, the Scout lifecycle authority. Dropping the lease removes
/// exactly this runtime's entries; an incumbent registered by a live peer is
/// never swept.
struct ScoutHookRegistrationV1 {
    hook_project_id: [u8; 16],
    hook_worktree_id: [u8; 16],
    lifecycle_sessions: tracedecay_global_db::RegisteredGlobalDbLeaseV1,
    lifecycle_registered_here: bool,
    orchestrator: Arc<BoundedHookOrchestratorV1>,
}

impl Drop for ScoutHookRegistrationV1 {
    fn drop(&mut self) {
        unregister_hook_orchestration_runtime(
            self.hook_project_id,
            self.hook_worktree_id,
            &self.orchestrator,
        );
        if self.lifecycle_registered_here {
            unregister_context_scout_lifecycle_authority(
                self.hook_project_id,
                self.hook_worktree_id,
                &self.lifecycle_sessions,
            );
        }
    }
}

impl ProjectOpenAdvisoryFeedbackCycleV1 {
    /// Builds the request through the input authority selected with this
    /// runtime's admitted providers. That authority resolves the requested
    /// document against the current sealed generation on every invocation,
    /// and the pin is first moved to the checkout's current head commit.
    async fn run_cycle(
        &self,
        request: FeedbackCycleRequest,
        deadline: MonotonicDeadline,
        agent_stop_gate: bool,
        expected_generation: Option<&tracedecay_domain::CodeGenerationId>,
        remote_mode: AdvisoryRemoteReadMode,
    ) -> std::result::Result<ProjectOpenAdvisoryCycleExecutionV1, LspRuntimeFailure> {
        let pin = current_feedback_pin(&self.producer).await?;
        let lsp_input = pin.runtime.lsp_input();
        let invocation = lsp_input(request).await?;
        if expected_generation.is_some_and(|expected| {
            invocation.request.input.target.generation_id.as_ref() != Some(expected)
        }) {
            return Err(LspRuntimeFailure::new(
                "feedback-cycle-generation-superseded",
            ));
        }
        // Demand decoded attribution without joining background preparation.
        // Retain an already seated generation for the cache-only join read.
        let _attribution_generation = self
            .producer
            .code_index_schedulers
            .latest_complete_fresh_for_scope(&self.producer.scope)
            .await
            .filter(|latest| {
                Some(&latest.generation().manifest().generation_id)
                    == invocation.request.input.target.generation_id.as_ref()
            });
        self.run_cycle_with_invocation(pin, invocation, deadline, agent_stop_gate, remote_mode)
            .await
    }

    async fn run_cycle_with_invocation(
        &self,
        pin: ProjectOpenFeedbackCyclePinV1,
        mut invocation: FeedbackCycleInvocation,
        deadline: MonotonicDeadline,
        agent_stop_gate: bool,
        remote_mode: AdvisoryRemoteReadMode,
    ) -> std::result::Result<ProjectOpenAdvisoryCycleExecutionV1, LspRuntimeFailure> {
        if agent_stop_gate {
            invocation.request.input.request.trigger = FeedbackTriggerV1::AgentStopGate;
            invocation = FeedbackCycleInvocation::new(invocation.context, invocation.request)
                .map_err(|_| LspRuntimeFailure::new("feedback-cycle-advisory-stop-gate"))?;
        }
        let observed_at = invocation.request.input.observed_at;
        let configuration_digest = invocation
            .request
            .input
            .request
            .configuration_digest
            .clone();
        let github = github_review_request(&pin);
        let remote = match remote_mode {
            // Editor and hook feedback never starts a provider read: a held,
            // denied or failing remote cannot consume its deadline or cancel
            // its independently authorized diagnostics.
            AdvisoryRemoteReadMode::LocalFeedback => AdvisoryRemoteEvidenceV1::Retained {
                github,
                ci_configured: self.ci_discovery_config.is_some(),
            },
            AdvisoryRemoteReadMode::ExplicitRefresh => AdvisoryRemoteEvidenceV1::Refresh {
                github,
                ci: match self.ci_discovery_config.as_ref() {
                    Some(config) => {
                        discover_production_ci_failure_request_v1(
                            &invocation.context,
                            config,
                            &pin.feedback_scope,
                        )
                        .await
                    }
                    None => ProductionCiFailureDiscoveryOutcomeV1::NotConfigured,
                },
            },
        };
        let expires_at = UtcMicros(observed_at.0.saturating_add(5 * 60 * 1_000_000));
        let operation = self
            .operation_events
            .begin(
                &invocation.context,
                OperationKind::FeedbackDiagnostics,
                observed_at,
            )
            .await
            .map_err(|error| {
                tracing::warn!(
                    target: "tracedecay::feedback_advisory_cycle",
                    project_id = pin.feedback_scope.project_id.as_str(),
                    worktree_id = pin.feedback_scope.worktree_id.as_str(),
                    %error,
                    "advisory feedback cycle could not begin its operation event"
                );
                LspRuntimeFailure::new("feedback-cycle-advisory-operation")
            })?;
        let outcome = pin
            .registration
            .runtime()
            .run_once(
                &invocation.context,
                AdvisoryCycleControl {
                    operation,
                    deadline,
                },
                AdvisoryCycleRequest {
                    feedback: invocation.request,
                    remote,
                    proximity: Some(ProximityEvaluationRequestV1 {
                        scope: pin.feedback_scope.clone(),
                        observed_at,
                    }),
                    validity: tracedecay_contracts::AdvisoryFindingValidityWindowV1 {
                        valid_at: observed_at,
                        expires_at,
                    },
                },
            )
            .await
            .map_err(|error| {
                tracing::warn!(
                    target: "tracedecay::feedback_advisory_cycle",
                    project_id = pin.feedback_scope.project_id.as_str(),
                    worktree_id = pin.feedback_scope.worktree_id.as_str(),
                    ?error,
                    "advisory feedback cycle execution failed"
                );
                LspRuntimeFailure::new(error.lsp_failure_class())
            })?;
        if outcome.publication().is_some() {
            self.deliver_completed_publication(&pin, &outcome);
        }
        Ok(ProjectOpenAdvisoryCycleExecutionV1 {
            context: invocation.context,
            outcome,
            configuration_digest,
            feedback_cycle: pin.runtime,
            feedback_scope: pin.feedback_scope,
        })
    }

    /// Drives the mounted host-delivery half for one atomically recorded
    /// publication: the content-free Hook V2 lookup notice is enqueued for the
    /// bound hosts' next admission, while MCP/CLI/LSP callers keep reading the
    /// same publication store. Every non-delivered state stays typed and
    /// reported; none of them fails the already-completed cycle.
    fn deliver_completed_publication(
        &self,
        pin: &ProjectOpenFeedbackCyclePinV1,
        outcome: &AdvisoryCycleOutcome,
    ) {
        let registration = &pin.registration;
        let project_id = pin.feedback_scope.project_id.as_str();
        let worktree_id = pin.feedback_scope.worktree_id.as_str();
        let Some((host, rollback)) = advisory_hook_notice_dispatch(
            &self.hook_config_root,
            self.hook_worktree_id,
            now_micros(),
        ) else {
            tracing::warn!(
                target: "tracedecay::feedback_advisory_cycle",
                project_id,
                worktree_id,
                "advisory hook notice delivery is unavailable: no live daemon hook binding"
            );
            return;
        };
        match registration.consume_completed_publication(host, outcome, rollback) {
            // The daemon retains the LSP session factory itself, so the
            // returned provider-bundle mount is already owned by the live LSP
            // sessions; only the hook delivery outcome needs reporting here.
            Ok(delivery) => match delivery.hook {
                AdvisoryHookDeliveryV1::Delivered { outcome, .. } => {
                    tracing::debug!(
                        target: "tracedecay::feedback_advisory_cycle",
                        project_id,
                        worktree_id,
                        ?outcome,
                        "advisory hook lookup notice delivered for a completed publication"
                    );
                }
                AdvisoryHookDeliveryV1::Reused => {
                    tracing::debug!(
                        target: "tracedecay::feedback_advisory_cycle",
                        project_id,
                        worktree_id,
                        "cycle reused an announced publication; no hook notice is needed"
                    );
                }
                AdvisoryHookDeliveryV1::NoFindings => {
                    tracing::debug!(
                        target: "tracedecay::feedback_advisory_cycle",
                        project_id,
                        worktree_id,
                        "completed publication has no findings; no hook notice is needed"
                    );
                }
                AdvisoryHookDeliveryV1::SinkUnavailable => {
                    tracing::warn!(
                        target: "tracedecay::feedback_advisory_cycle",
                        project_id,
                        worktree_id,
                        "advisory hook notice sink is unavailable for a completed publication"
                    );
                }
                AdvisoryHookDeliveryV1::Unavailable(reason) => {
                    tracing::warn!(
                        target: "tracedecay::feedback_advisory_cycle",
                        project_id,
                        worktree_id,
                        ?reason,
                        "advisory hook route is unavailable for a completed publication"
                    );
                }
            },
            Err(error) => {
                tracing::warn!(
                    target: "tracedecay::feedback_advisory_cycle",
                    project_id,
                    worktree_id,
                    %error,
                    "advisory host delivery failed for a completed publication"
                );
            }
        }
    }
}

fn github_review_request(pin: &ProjectOpenFeedbackCyclePinV1) -> Option<GitHubReviewReadRequestV1> {
    pin.github_review_read
        .clone()
        .map(|(pull_request_id, operation)| GitHubReviewReadRequestV1 {
            operation,
            scope: pin.feedback_scope.clone(),
            pull_request_id,
        })
}

/// Selects the daemon-published hook binding that authorizes one Hook V2
/// lookup-notice delivery. Project admission publishes bindings for every
/// native hook host together, so the first live binding carries the daemon's
/// current hook configuration revision. `None` is the typed unbound state
/// (expired or never-published bindings) under which no host could
/// acknowledge a notice.
fn advisory_hook_notice_dispatch(
    hook_config_root: &Path,
    worktree_id: [u8; 16],
    now: UtcMicros,
) -> Option<(HostKindV1, HookFeedbackRollbackSwitchV1)> {
    tracedecay_agent_hosts::hooks::NATIVE_HOOK_HOSTS
        .iter()
        .find_map(|host| {
            let subscriber =
                HookConfigurationSubscriberV1::new(HookConfigurationFileReaderV1::new(
                    hook_configuration_path(hook_config_root, worktree_id, *host),
                ));
            match subscriber.load_current(*host, now) {
                HookConfigurationReadOutcomeV1::Bound(snapshot) => Some((
                    host.host_kind(),
                    HookFeedbackRollbackSwitchV1 {
                        configuration_revision: snapshot.revision,
                    },
                )),
                _ => None,
            }
        })
}

impl FeedbackCycleRuntimePort for ProjectOpenAdvisoryFeedbackCycleV1 {
    fn execute(
        &self,
        request: FeedbackCycleRequest,
    ) -> LspRuntimeFuture<std::result::Result<(), LspRuntimeFailure>> {
        let owner = self.clone();
        Box::pin(async move {
            owner
                .run_cycle(
                    request,
                    MonotonicDeadline::at(Instant::now() + Duration::from_secs(5)),
                    false,
                    None,
                    AdvisoryRemoteReadMode::LocalFeedback,
                )
                .await?;
            Ok(())
        })
    }
}

impl DaemonAdvisoryCycleInvocationPort for ProjectOpenAdvisoryFeedbackCycleV1 {
    fn refresh_github<'a>(
        &'a self,
        context: &'a RequestContext,
        expected_head_commit_id: &'a CommitId,
    ) -> FeedbackPortFuture<'a, GitHubReviewRefreshOutcomeV1> {
        Box::pin(async move {
            if context.cancellation().is_cancelled() {
                return GitHubReviewRefreshOutcomeV1::Cancelled;
            }
            if context.scope() != &self.producer.scope {
                return GitHubReviewRefreshOutcomeV1::Denied;
            }
            if context.deadline().is_elapsed_at(now_micros()) {
                return GitHubReviewRefreshOutcomeV1::Unavailable;
            }
            let Ok(pin) = current_feedback_pin(&self.producer).await else {
                return GitHubReviewRefreshOutcomeV1::Unavailable;
            };
            if expected_head_commit_id != &pin.feedback_scope.head_commit_id {
                return GitHubReviewRefreshOutcomeV1::Stale;
            }
            let Some((pull_request_id, inline_operation)) = pin.github_review_read.as_ref() else {
                return GitHubReviewRefreshOutcomeV1::Unavailable;
            };
            let Some(github) = pin.registration.runtime().github_owner() else {
                return GitHubReviewRefreshOutcomeV1::Unavailable;
            };
            // Identity is useful before the larger review collections finish.
            // Every operation shares the caller's grant, deadline, and the
            // configured PR owner; no feedback evaluation is invoked here.
            for operation in [
                GitHubReviewReadOperationV1::RestGetPullRequest,
                GitHubReviewReadOperationV1::RestListPullRequestReviews,
                GitHubReviewReadOperationV1::RestListPullRequestConversationComments,
            ] {
                let request = GitHubReviewReadRequestV1 {
                    operation,
                    scope: pin.feedback_scope.clone(),
                    pull_request_id: pull_request_id.clone(),
                };
                let outcome = github.refresh(context, &request).await;
                if !outcome.has_usable_observation() {
                    return outcome;
                }
            }
            github
                .refresh(
                    context,
                    &GitHubReviewReadRequestV1 {
                        operation: *inline_operation,
                        scope: pin.feedback_scope.clone(),
                        pull_request_id: pull_request_id.clone(),
                    },
                )
                .await
        })
    }

    fn invoke(
        &self,
        request: DaemonAdvisoryCycleInvocationRequest,
    ) -> DaemonAdvisoryCycleInvocationFuture<'_> {
        let owner = self.clone();
        Box::pin(async move {
            if request.cancellation.is_cancelled() {
                return Err(ApplicationProblem::cancelled_before_admission());
            }
            let monotonic_deadline = advisory_monotonic_deadline(&request.deadline, now_micros())?;
            let execution = owner
                .run_cycle(
                    FeedbackCycleRequest {
                        root_uri: owner.root_uri.clone(),
                        document_uri: request.document_uri,
                        trigger: DiagnosticTrigger::ExplicitDocumentDiagnostics,
                    },
                    monotonic_deadline,
                    false,
                    None,
                    AdvisoryRemoteReadMode::ExplicitRefresh,
                )
                .await
                .map_err(|failure| {
                    if failure.is_invalid_request() {
                        return ApplicationProblem::invalid_request(
                            "feedback.advisory-cycle.invalid-request",
                            format!(
                                "The advisory feedback cycle request is invalid ({})",
                                failure.class()
                            ),
                        );
                    }
                    ApplicationProblem::unavailable(SafeDiagnostic {
                        code: "feedback.advisory-cycle.execution".to_owned(),
                        message: format!(
                            "The advisory feedback cycle could not execute ({})",
                            failure.class()
                        ),
                    })
                })?;
            advisory_cycle_invocation_result(
                &execution.context,
                request.observed_at,
                request.deadline,
                request.cancellation,
                execution.outcome,
            )
        })
    }

    fn invoke_proximity(
        &self,
        request: DaemonFeedbackProximityInvocationRequest,
    ) -> DaemonFeedbackProximityInvocationFuture<'_> {
        Box::pin(async move {
            let pin = current_feedback_pin(&self.producer)
                .await
                .map_err(|failure| {
                    ApplicationProblem::unavailable(SafeDiagnostic {
                        code: "feedback.proximity.scope-unavailable".to_owned(),
                        message: format!("Feedback scope is unavailable ({})", failure.class()),
                    })
                })?;
            invoke_feedback_proximity(
                &self.producer.graph,
                &self.producer.scope,
                &self.producer.project_root,
                &pin.feedback_scope,
                &pin.proximity_read,
                request,
            )
            .await
        })
    }
}

/// The one proximity read both the advisory cycle owner and the
/// proximity-only owner answer with.
fn invoke_feedback_proximity<'a>(
    graph: &'a tracedecay_project::project::TraceDecay,
    scope: &'a tracedecay_contracts::ResolvedScope,
    project_root: &'a Path,
    feedback_scope: &'a FeedbackScopeV1,
    proximity_read: &'a FeedbackProximityReadRuntimeV1,
    request: DaemonFeedbackProximityInvocationRequest,
) -> DaemonFeedbackProximityInvocationFuture<'a> {
    Box::pin(async move {
        if request.cancellation.is_cancelled() {
            return Err(ApplicationProblem::cancelled_before_admission());
        }
        if request.deadline.is_elapsed_at(request.request.observed_at)
            || request.deadline.is_elapsed_at(now_micros())
        {
            return Err(ApplicationProblem::timed_out_before_admission());
        }
        let configuration = graph
            .configuration_runtime()
            .client()
            .current()
            .await
            .map_err(|_| {
                ApplicationProblem::unavailable(SafeDiagnostic {
                    code: "feedback.proximity.configuration".to_owned(),
                    message: "The feedback proximity configuration is unavailable".to_owned(),
                })
            })?;
        let access = daemon_owned_project_source_access_at(
            scope,
            project_root,
            &configuration,
            request.request.observed_at,
        )
        .map_err(|_| {
            ApplicationProblem::not_found_or_not_authorized(
                tracedecay_contracts::RetryDirective::Never,
            )
        })?;
        let context = proximity_authorization_context(
            &access,
            feedback_scope,
            request.request.observed_at,
            request.request_id,
            request.deadline.clone(),
            request.cancellation.clone(),
        )
        .ok_or_else(|| {
            ApplicationProblem::not_found_or_not_authorized(
                tracedecay_contracts::RetryDirective::Never,
            )
        })?;
        let result = proximity_read.read(&context, &request.request).await;
        feedback_proximity_invocation_result(
            &context,
            request.request.observed_at,
            request.deadline,
            request.cancellation,
            result,
        )
    })
}

fn proximity_authorization_context(
    access: &tracedecay_application::source_authorization::ProjectSourceAccessSnapshot,
    feedback_scope: &FeedbackScopeV1,
    observed_at: UtcMicros,
    request_id: tracedecay_contracts::RequestId,
    deadline: Deadline,
    cancellation: CancellationContext,
) -> Option<RequestContext> {
    project_open_authorization_context(
        access,
        feedback_scope,
        observed_at,
        ProjectOpenGrantV1 {
            domain: "tracedecay.project-open.feedback-proximity-grant.v1",
            grant_prefix: "grant.tracedecay-daemon.feedback-proximity",
            capability: tracedecay_tool_catalog::CapabilityId::new(
                PROXIMITY_CAPABILITY_ID_V1.to_owned(),
            )
            .ok()?,
            use_case: tracedecay_tool_catalog::UseCaseId::new(PROXIMITY_USE_CASE_ID_V1.to_owned())
                .ok()?,
            request_id,
            deadline,
            cancellation,
        },
    )
}

/// One single-capability grant the daemon mints over project-open access.
struct ProjectOpenGrantV1 {
    domain: &'static str,
    grant_prefix: &'static str,
    capability: tracedecay_tool_catalog::CapabilityId,
    use_case: tracedecay_tool_catalog::UseCaseId,
    request_id: tracedecay_contracts::RequestId,
    deadline: Deadline,
    cancellation: CancellationContext,
}

fn project_open_authorization_context(
    access: &tracedecay_application::source_authorization::ProjectSourceAccessSnapshot,
    feedback_scope: &FeedbackScopeV1,
    observed_at: UtcMicros,
    grant: ProjectOpenGrantV1,
) -> Option<RequestContext> {
    let ProjectOpenGrantV1 {
        domain,
        grant_prefix,
        capability,
        use_case,
        request_id,
        deadline,
        cancellation,
    } = grant;
    if feedback_scope.validate().is_err()
        || access.scope.project_id != feedback_scope.project_id
        || access.scope.repository_id != feedback_scope.repository_id
        || access.scope.worktree_id != feedback_scope.worktree_id
        || access
            .scope
            .reference
            .as_ref()
            .map(tracedecay_domain::RefId::as_str)
            != Some(feedback_scope.branch_ref.as_str())
        || observed_at >= access.grant_expires_at
        || !access.effective_capabilities.contains(&capability)
    {
        return None;
    }
    let expires_at = std::cmp::min(deadline.expires_at, access.grant_expires_at);
    let grant_digest = canonical_sha256(&(
        domain,
        &access.scope,
        &access.requester,
        &access.configuration_digest,
        &feedback_scope.head_commit_id,
        observed_at,
        expires_at,
    ))
    .ok()?;
    let grant = CapabilityGrantSnapshot::new(
        CapabilityGrantId::new(format!(
            "{grant_prefix}.{}",
            grant_digest.as_str().trim_start_matches("sha256:")
        ))
        .ok()?,
        POLICY_REVISION_V1,
        grant_digest,
        access.requester.clone(),
        observed_at,
        expires_at,
        access.scope.clone(),
        std::collections::BTreeSet::from([capability]),
        std::collections::BTreeSet::from([use_case]),
        DisclosureClass::Evidence,
    )
    .ok()?;
    RequestContext::new(
        access.requester.clone(),
        access.scope.clone(),
        grant,
        request_id,
        Deadline::new(expires_at).ok()?,
        cancellation,
    )
    .ok()
}

struct ProjectOpenFeedbackCycleAuthorizationV1 {
    project_root: std::path::PathBuf,
    scope: tracedecay_contracts::ResolvedScope,
    configuration: Arc<tracedecay_configuration::ProjectConfigurationRuntime>,
}

impl ProductionFeedbackCycleAuthorizationPort for ProjectOpenFeedbackCycleAuthorizationV1 {
    fn authorize(&self, observed_at: UtcMicros) -> ProductionFeedbackCycleAuthorizationFuture<'_> {
        Box::pin(async move {
            let current = self
                .configuration
                .client()
                .current()
                .await
                .map_err(|_| LspRuntimeFailure::new("feedback-cycle-authorization"))?;
            daemon_owned_project_source_access_at(
                &self.scope,
                &self.project_root,
                &current,
                observed_at,
            )
            .map_err(|_| LspRuntimeFailure::new("feedback-cycle-authorization"))
        })
    }
}

async fn install_project_open_context_scout_configuration(
    owner: &ProjectContextScoutOwnerV1,
    pin: ContextScoutConfigurationPinV1,
    model_config: tracedecay_agent_hosts::agents::context_scout::model::ContextScoutModelConfig<'_>,
) -> Result<()> {
    let admitted_model_config = pin.control().model_path.and_then(|expected| {
        (tracedecay_agent_hosts::agents::context_scout::model::context_scout_backend_from_automation_config(
            model_config.automation,
        ) == expected)
            .then_some(model_config)
    });
    owner
        .install_configuration(pin, admitted_model_config)
        .await
        .map_err(|error| TraceDecayError::Config {
            message: format!("project-open Context Scout configuration failed: {error}"),
        })
}

/// Producer inputs retained for the bounded hook cycle: the durable Scout
/// owner and address registry, the committed-publication read port, and the
/// exact current-generation authority that maps saved-edit hooks back to
/// indexed documents.
struct ProjectOpenScoutProducerV1 {
    graph: Arc<tracedecay_project::project::TraceDecay>,
    scout_owner: Arc<ProjectContextScoutOwnerV1>,
    scout_registry: Arc<ProjectContextScoutAddressRegistryV1>,
    feedback_cycle: tokio::sync::RwLock<ProjectOpenFeedbackCyclePinV1>,
    feedback_refresh: tokio::sync::Mutex<()>,
    feedback_builder: tracedecay_daemon_service::FeedbackCycleRuntimeBuilderV1,
    feedback_router: Arc<tracedecay_daemon_service::SwitchableFeedbackCycleRuntimeV1>,
    hook_notices: Arc<AdvisoryHookNoticeQueueV1>,
    lsp_session_factory: Arc<DaemonLspSessionFactory>,
    database: tracedecay_runtime_core::db::Database,
    session_db: tracedecay_global_db::RegisteredGlobalDbLeaseV1,
    code_graph: Arc<dyn tracedecay_graph_query::CodeGraphProjectionReadPort>,
    requester: tracedecay_domain::ActorId,
    diagnostic_broker: Arc<tokio::sync::Mutex<tracedecay_lsp::analyzer::broker::DiagnosticBroker>>,
    project_root: std::path::PathBuf,
    scope: tracedecay_contracts::ResolvedScope,
    code_index_schedulers:
        tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1,
}

/// Sorted logical paths from the current sealed code-index generation,
/// resolved per cycle. The one-time project-open census is never retained, so
/// files sealed by later generations map saved-edit hooks and mount providers
/// without a project reopen. `None` is the typed no-sealed-generation state.
async fn current_indexed_files(
    producer: &ProjectOpenScoutProducerV1,
) -> Option<(
    tracedecay_code_index_runtime::code_index_scheduler::LatestCodeTextGenerationV1,
    Vec<String>,
)> {
    let selection = producer
        .code_index_schedulers
        .latest_feedback_generation_for_scope(&producer.project_root, &producer.scope)
        .await?;
    let mut indexed_files = selection
        .metadata()
        .snapshot()
        .files
        .iter()
        .map(|file| file.logical_path.clone())
        .collect::<Vec<_>>();
    indexed_files.sort();
    Some((selection, indexed_files))
}

async fn selected_feedback_generation(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    scope: &tracedecay_contracts::ResolvedScope,
) -> Option<tracedecay_code_index_runtime::code_index_scheduler::LatestCodeTextGenerationV1> {
    invocation
        .code_index_schedulers
        .latest_feedback_generation_for_scope(project_root, scope)
        .await
}

/// The checkout's current feedback scope when HEAD is attached and readable.
/// Project, repository, and worktree identities stay fixed; the branch label
/// is mutable and follows a switch within the same worktree.
fn followable_checkout_scope(producer: &ProjectOpenScoutProducerV1) -> Option<FeedbackScopeV1> {
    followable_checkout_scope_at(&producer.project_root, &producer.scope)
}

fn followable_checkout_scope_at(
    project_root: &Path,
    scope: &tracedecay_contracts::ResolvedScope,
) -> Option<FeedbackScopeV1> {
    // The resolved scope identifies the physical project/repository/worktree.
    // Its branch label is deliberately not identity: `ResolvedScope` itself
    // documents that a branch switch moves the label under the same checkout.
    // Refreshing to the live HEAD lets a switched branch be served by the
    // current checkout instead of leaving the hook pinned to the old branch.
    resolve_project_feedback_scope_v1(project_root, scope).ok()
}

/// A failed refresh leaves the old registration alive for its existing users,
/// but a new request must never use that registration for a different HEAD.
async fn current_feedback_pin(
    producer: &ProjectOpenScoutProducerV1,
) -> std::result::Result<ProjectOpenFeedbackCyclePinV1, LspRuntimeFailure> {
    let current = producer
        .graph
        .configuration_runtime()
        .client()
        .current()
        .await
        .map_err(|_| LspRuntimeFailure::new("feedback-cycle-current-configuration"))?;
    let scope = followable_checkout_scope(producer)
        .ok_or_else(|| LspRuntimeFailure::new("feedback-cycle-current-head"))?;
    let matches = |pin: &ProjectOpenFeedbackCyclePinV1| {
        &pin.revision_id == current.revision_id() && pin.feedback_scope == scope
    };
    {
        let pin = producer.feedback_cycle.read().await;
        if matches(&pin) {
            return Ok(pin.clone());
        }
    }
    refresh_feedback_cycle(
        producer,
        ConfigurationCurrentStateV1 {
            revision_id: current.revision_id().clone(),
            snapshot: current.snapshot().clone(),
        },
    )
    .await
    .inspect_err(|error| {
        tracing::warn!(
            target: "tracedecay::feedback_advisory_cycle",
            project = %producer.project_root.display(),
            reason = error.class(),
            "feedback scope could not follow the checkout head"
        );
    })?;
    let pin = producer.feedback_cycle.read().await;
    if !matches(&pin) {
        return Err(LspRuntimeFailure::new("feedback-cycle-scope-superseded"));
    }
    Ok(pin.clone())
}

#[expect(
    clippy::too_many_lines,
    reason = "Feedback refresh is one advisory cycle over the mounted project owners."
)]
async fn refresh_feedback_cycle(
    producer: &ProjectOpenScoutProducerV1,
    current: ConfigurationCurrentStateV1,
) -> std::result::Result<(), LspRuntimeFailure> {
    let pin_is_current = |pinned: &ProjectOpenFeedbackCyclePinV1| {
        pinned.revision_id == current.revision_id
            && followable_checkout_scope(producer).is_none_or(|live| live == pinned.feedback_scope)
    };
    if pin_is_current(&*producer.feedback_cycle.read().await) {
        return Ok(());
    }
    let _refresh = producer.feedback_refresh.lock().await;
    let desired = producer
        .graph
        .configuration_runtime()
        .client()
        .current()
        .await
        .map_err(|_| LspRuntimeFailure::new("feedback-cycle-current-configuration"))?;
    if desired.revision_id() != &current.revision_id {
        return Ok(());
    }
    let pinned = producer.feedback_cycle.read().await.clone();
    if pin_is_current(&pinned) {
        return Ok(());
    }
    let (indexed_generation, indexed_files) = current_indexed_files(producer)
        .await
        .ok_or_else(|| LspRuntimeFailure::new("feedback-cycle-current-census"))?;
    let mounted_providers = producer
        .diagnostic_broker
        .lock()
        .await
        .admitted_providers_for_files(&indexed_files)
        .await
        .iter()
        .filter_map(AdmittedLspProvider::mounted)
        .collect();
    let provider_seed =
        tracedecay_code_index_runtime::code_index_scheduler::feedback_document_identity_from_generation(
            indexed_generation,
            &producer.project_root,
            None,
        )?;
    let document_identity =
        tracedecay_code_index_runtime::code_index_scheduler::ScopedFeedbackDocumentIdentityV1::new(
            producer.code_index_schedulers.clone(),
            &producer.project_root,
            producer.scope.clone(),
        )
        .ok_or_else(|| LspRuntimeFailure::new("feedback-cycle-current-identity"))?;
    let configuration_digest = current.snapshot.effective_behavior_digest.clone();
    let policy_digest = canonical_sha256(&(
        "tracedecay.project-open.policy.v1",
        &configuration_digest,
        POLICY_REVISION_V1,
    ))
    .map_err(|_| LspRuntimeFailure::new("feedback-cycle-current-policy"))?;
    let runtime_state: Arc<dyn FeedbackRuntimeStatePort + Send + Sync> =
        Arc::new(ProductionFeedbackRuntimeStateV1::new(
            Arc::clone(&producer.code_graph),
            configuration_digest,
            policy_digest,
        ));
    let authorization: Arc<dyn ProductionFeedbackCycleAuthorizationPort> =
        Arc::new(ProjectOpenFeedbackCycleAuthorizationV1 {
            project_root: producer.project_root.clone(),
            scope: producer.scope.clone(),
            configuration: Arc::clone(producer.graph.configuration_runtime()),
        });
    let parts = resolve_production_feedback_cycle_parts(ProductionFeedbackCycleOpenV1 {
        project_root: producer.project_root.clone(),
        scope: producer.scope.clone(),
        access_configuration: current.clone(),
        requester: producer.requester.clone(),
        authorization,
        code_graph: Arc::clone(&producer.code_graph),
        project_runtime_db: producer.session_db.clone(),
        runtime_state,
        provider_seed,
        document_identity: Arc::new(document_identity),
        code_index_identity: Arc::new(producer.code_index_schedulers.clone()),
        test_attribution: Arc::new(producer.code_index_schedulers.clone()),
        mounted_providers,
    })
    .await
    .map_err(|_| LspRuntimeFailure::new("feedback-cycle-current-parts"))?;
    let feedback_scope = parts.feedback_scope.clone();
    let scope_moved = feedback_scope != pinned.feedback_scope;
    let (advisory_production, github, github_review_read, proximity_read) = if scope_moved {
        let (ci_retained, ci_code_anchors) = production_ci_observation_stores(
            &producer.database,
            &producer.project_root,
            &producer.code_graph,
            &producer.code_index_schedulers,
            &feedback_scope,
        )
        .ok_or_else(|| LspRuntimeFailure::new("feedback-cycle-current-ci"))?;
        let advisory_production = AdvisoryProductionOpenV1 {
            feedback_scope: feedback_scope.clone(),
            ci_retained,
            ci_code_anchors,
            ..pinned.advisory_production.clone()
        };
        // The review identity is the pull request whose head is the exact
        // commit project open discovered. Another head has no such review
        // until discovery runs again, exactly as a fresh open would find.
        let github = pinned
            .github
            .clone()
            .filter(|github| github.identity.head_commit_id == feedback_scope.head_commit_id);
        let github_review_read = pinned
            .github_review_read
            .clone()
            .filter(|_| github.is_some());
        let proximity_read = production_feedback_proximity_read_runtime_v1(
            producer.session_db.clone(),
            Arc::clone(&producer.code_graph),
            feedback_scope.clone(),
            producer.project_root.clone(),
            Arc::new(producer.code_index_schedulers.clone()),
        )
        .ok_or_else(|| LspRuntimeFailure::new("feedback-cycle-current-proximity"))?;
        (
            advisory_production,
            github,
            github_review_read,
            proximity_read,
        )
    } else {
        (
            pinned.advisory_production.clone(),
            pinned.github.clone(),
            pinned.github_review_read.clone(),
            pinned.proximity_read.clone(),
        )
    };
    let (runtime, production_input) = producer
        .feedback_builder
        .build(
            &producer.project_root,
            producer.database.clone(),
            Arc::clone(&producer.code_graph),
            parts,
        )
        .map_err(|_| LspRuntimeFailure::new("feedback-cycle-current-publication"))?;
    let authorities = open_advisory_production_authorities(advisory_production.clone())
        .map_err(|_| LspRuntimeFailure::new("feedback-cycle-current-advisory"))?;
    let (providers, hook_delivery_port) = authorities.into_registrar_parts();
    let registration = Arc::new(
        register_advisory_daemon_startup(
            AdvisoryRuntimeOpenV1 {
                database: producer.database.clone(),
                project_root: producer.project_root.clone(),
                resolved_scope: producer.scope.clone(),
                feedback_scope: feedback_scope.clone(),
                github: github.clone(),
                feedback_cycle: Arc::clone(&runtime),
            },
            providers,
            Arc::clone(&producer.lsp_session_factory),
            hook_delivery_port,
        )
        .map_err(|_| LspRuntimeFailure::new("feedback-cycle-current-advisory"))?,
    );
    let pin = ProjectOpenFeedbackCyclePinV1 {
        revision_id: current.revision_id,
        feedback_scope: feedback_scope.clone(),
        runtime: Arc::clone(&runtime),
        registration,
        advisory_production,
        github,
        github_review_read,
        proximity_read,
    };
    let mut published = producer.feedback_cycle.write().await;
    producer.feedback_router.replace(production_input)?;
    if scope_moved && !producer.hook_notices.rebind(feedback_scope) {
        return Err(LspRuntimeFailure::new(
            "feedback-cycle-current-hook-notices",
        ));
    }
    *published = pin;
    Ok(())
}

struct ProjectOpenFeedbackConfigurationRefreshV1 {
    cycle: std::sync::Weak<ProjectOpenAdvisoryFeedbackCycleV1>,
}

impl ConfigurationRuntimeRefreshPort for ProjectOpenFeedbackConfigurationRefreshV1 {
    fn refresh(&self, current: ConfigurationCurrentStateV1) -> ConfigurationRuntimeRefreshFuture {
        let cycle = self.cycle.upgrade();
        Box::pin(async move {
            let cycle = cycle.ok_or_else(|| {
                "project-open feedback configuration owner is unavailable".to_owned()
            })?;
            refresh_feedback_cycle(&cycle.producer, current)
                .await
                .map_err(|error| error.class().to_owned())
        })
    }
}

/// The Scout producer tail is detached background work. Every refusal in it
/// ends the cycle with no claim authority mounted, so the host never receives a
/// Scout address and nothing in the request path reports why. Name each typed
/// outcome on the operator event stream, the same way the deferred advisory
/// mount names its own attempts.
fn log_scout_producer_outcome(project_root: &Path, outcome: &str) {
    tracedecay_runtime_core::logging::log_daemon_event(
        "context_scout_producer_work",
        &[
            ("project", project_root.display().to_string()),
            ("outcome", outcome.to_owned()),
        ],
    );
}

/// The advisory half runs for every admitted boundary whatever the Scout
/// state, so its refusals are named apart from Scout producer work.
fn log_advisory_hook_cycle_outcome(project_root: &Path, outcome: &str, error_class: Option<&str>) {
    let mut fields = vec![
        ("project", project_root.display().to_string()),
        ("outcome", outcome.to_owned()),
    ];
    if let Some(error_class) = error_class {
        fields.push(("error_class", error_class.to_owned()));
    }
    tracedecay_runtime_core::logging::log_daemon_event("advisory_hook_cycle_work", &fields);
}

/// One admitted hook boundary's advisory-and-Scout cycle: the one-shot
/// advisory/hook-notice run, then, unless Context Scout is disabled, the Scout
/// producer tail: canonical input assembly from the latest committed
/// publication, daemon-side delivery selection, `prepare_configured`, and a
/// claim-authority mount for the enqueued generation. Every early return is a
/// typed fail-closed state; none of them invents guidance.
#[expect(
    clippy::too_many_lines,
    reason = "Production hook cycle is one ingest-and-advise pass for the opened project."
)]
async fn run_production_hook_cycle(
    cycle: Arc<ProjectOpenAdvisoryFeedbackCycleV1>,
    request: HookOrchestrationRequestV1,
    work_cancellation: tracedecay_runtime_core::cancellation::CancellationToken,
) -> HookOrchestrationWorkOutcomeV1 {
    let Some(diagnostic_trigger) = feedback_diagnostic_trigger(request.trigger) else {
        return Box::pin(run_production_intent_cycle(
            cycle,
            request,
            work_cancellation,
        ))
        .await;
    };
    if work_cancellation.is_cancelled() {
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    }
    let producer = Arc::clone(&cycle.producer);
    let observation_pin = producer.feedback_cycle.read().await.clone();
    let observations = &observation_pin
        .registration
        .host_delivery
        .source_observations;
    let Some(indexed_generation) = producer
        .code_index_schedulers
        .latest_feedback_generation_for_scope(&producer.project_root, &producer.scope)
        .await
    else {
        observe_hook_feedback_cycle_terminal(
            observations,
            &request,
            FeedbackOutcomeV1::Unavailable,
        );
        log_advisory_hook_cycle_outcome(&producer.project_root, "indexed_files_unavailable", None);
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    let boundary_diagnostics = if matches!(
        request.hook.envelope().event,
        tracedecay_hooks::HookEventV2::SavedEdit { .. }
    ) {
        Vec::new()
    } else {
        stop_boundary_diagnostics(
            &producer,
            &indexed_generation.metadata().manifest().generation_id,
        )
        .await
    };
    let Some(document_uri) = hook_feedback_document_uri_or_observe(
        &producer.project_root,
        &indexed_generation.metadata().snapshot().files,
        &boundary_diagnostics,
        &request,
        observations,
    ) else {
        log_advisory_hook_cycle_outcome(&producer.project_root, "document_uri_unavailable", None);
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    // Retain this wait in the existing hook owner: cancellation, duplicate
    // suppression, and the admitted event identity remain unchanged.
    let attribution_state = producer
        .code_index_schedulers
        .await_test_attribution_for_scope(
            &producer.project_root,
            &producer.scope,
            &indexed_generation.metadata().manifest().generation_id,
            &work_cancellation,
        )
        .await;
    if !matches!(
        attribution_state,
        tracedecay_domain::ProviderEvaluationStateV1::SupportedCompletedComplete
            | tracedecay_domain::ProviderEvaluationStateV1::Partial
    ) {
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    }
    let execution = match cycle
        .run_cycle(
            FeedbackCycleRequest {
                root_uri: cycle.root_uri.clone(),
                document_uri,
                trigger: diagnostic_trigger,
            },
            MonotonicDeadline::at(Instant::now() + Duration::from_secs(5)),
            request.trigger == HookOrchestrationTriggerV1::Stop,
            Some(&indexed_generation.metadata().manifest().generation_id),
            AdvisoryRemoteReadMode::LocalFeedback,
        )
        .await
    {
        Ok(execution) => execution,
        // An invalid request, such as a document no analyzer supports, fails
        // the same way on every redrive. It settles the boundary instead of
        // leaving its work owed; a later edit is a new boundary.
        Err(error) if error.is_invalid_request() => {
            observe_hook_feedback_cycle_terminal(
                observations,
                &request,
                FeedbackOutcomeV1::Rejected,
            );
            log_advisory_hook_cycle_outcome(
                &producer.project_root,
                "feedback_cycle_unfeasible",
                Some(error.class()),
            );
            return HookOrchestrationWorkOutcomeV1::Completed;
        }
        Err(error) => {
            observe_hook_feedback_cycle_terminal(
                observations,
                &request,
                FeedbackOutcomeV1::Unavailable,
            );
            log_advisory_hook_cycle_outcome(
                &producer.project_root,
                "feedback_cycle_failed",
                Some(error.class()),
            );
            return HookOrchestrationWorkOutcomeV1::RetryableFailure;
        }
    };
    if work_cancellation.is_cancelled() {
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    }
    // The Scout tail re-pins the current configuration: a revision that
    // landed while the advisory half ran must not produce guidance under the
    // superseded control state, and a disabled Scout owes no work at all.
    let Ok(pinned_configuration) = producer
        .graph
        .configuration_runtime()
        .client()
        .current()
        .await
    else {
        log_scout_producer_outcome(&producer.project_root, "configuration_unavailable");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    let current_configuration = ConfigurationCurrentStateV1 {
        revision_id: pinned_configuration.revision_id().clone(),
        snapshot: pinned_configuration.snapshot().clone(),
    };
    let Some(scout_configuration) =
        ContextScoutConfigurationPinV1::from_current(&current_configuration)
    else {
        log_scout_producer_outcome(&producer.project_root, "configuration_pin_unavailable");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    if scout_configuration.control().state == ContextScoutServiceStateV1::Disabled {
        return HookOrchestrationWorkOutcomeV1::Completed;
    }
    if scout_configuration.configuration_digest() != &execution.configuration_digest {
        log_scout_producer_outcome(&producer.project_root, "configuration_superseded");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    }
    // The feedback publication revalidates its authority while the cycle is
    // running. Scout evidence must use a real observation made after that
    // publication, while the hook event keeps its original observation time.
    let Some(observed_at) = admit_context_scout_observed_at(
        now_micros(),
        execution
            .outcome
            .publication()
            .map(|publication| publication.authority.revalidated_at),
    ) else {
        log_scout_producer_outcome(&producer.project_root, "observation_time_unavailable");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    if install_project_open_context_scout_configuration(
        producer.scout_owner.as_ref(),
        scout_configuration.clone(),
        tracedecay_agent_hosts::agents::context_scout::model::ContextScoutModelConfig {
            automation: &pinned_configuration.config().automation,
            codex: &pinned_configuration.config().lcm_summarizers.codex,
        },
    )
    .await
    .is_err()
    {
        log_scout_producer_outcome(&producer.project_root, "configuration_install_failed");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    }
    let Some(lifecycle) = request.lifecycle else {
        log_scout_producer_outcome(&producer.project_root, "lifecycle_absent");
        return HookOrchestrationWorkOutcomeV1::AwaitingLifecycle;
    };
    let Some(pin) = ContextScoutAuthorityPinV1::new(
        &execution.context,
        execution.feedback_scope.clone(),
        scout_configuration,
        observed_at,
    ) else {
        log_scout_producer_outcome(&producer.project_root, "authority_pin_unavailable");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    let feedback_runtime = execution.feedback_cycle.feedback_runtime();
    let assembler = ContextScoutCanonicalInputAssemblerV1::new(
        producer.scout_registry.as_ref(),
        feedback_runtime.as_ref(),
    );
    let Some(canonical) = assembler
        .bind_and_assemble(
            &request.hook,
            &pin,
            lifecycle.clone(),
            &execution.context,
            observed_at,
        )
        .await
    else {
        log_scout_producer_outcome(&producer.project_root, "canonical_input_unavailable");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    let trigger = match request.trigger {
        HookOrchestrationTriggerV1::SavedEdit => ContextScoutTriggerV1::SavedEdit,
        HookOrchestrationTriggerV1::Stop => ContextScoutTriggerV1::StopBoundary,
        HookOrchestrationTriggerV1::Explicit => ContextScoutTriggerV1::ExplicitRequest,
        HookOrchestrationTriggerV1::IntentBoundary => ContextScoutTriggerV1::IntentBoundary,
    };
    let recent = producer
        .scout_owner
        .recent_exact(canonical.address, 32)
        .await
        .ok();
    let has_recent_delivery = recent
        .as_ref()
        .is_some_and(|recent| !recent.deliveries.is_empty());
    let has_unresolved_interaction = recent.as_ref().is_some_and(|recent| {
        !recent.pending.is_empty()
            || recent.deliveries.iter().any(|delivery| {
                delivery.feedback.is_none()
                    && matches!(
                        delivery.receipt.outcome,
                        ContextScoutDeliveryOutcomeV1::Attempted
                            | ContextScoutDeliveryOutcomeV1::Delayed
                            | ContextScoutDeliveryOutcomeV1::Displayed
                            | ContextScoutDeliveryOutcomeV1::Expanded
                            | ContextScoutDeliveryOutcomeV1::Unknown
                    )
            })
    });
    let Some(selection) = canonical.selection_input(
        &request.hook,
        observed_at,
        ContextScoutDeliverySelectionInputV1 {
            trigger,
            quiet_mode: canonical.control.state != ContextScoutServiceStateV1::Active,
            has_recent_delivery,
            has_unresolved_interaction,
            critical_safety_evidence: false,
            delivered_dedupe_keys: recent
                .as_ref()
                .into_iter()
                .flat_map(|recent| recent.deliveries.iter())
                .map(|delivery| delivery.entry.envelope.candidate.dedupe_key)
                .collect(),
        },
    ) else {
        // An empty selection is the one refusal with two distinct causes: no
        // authorized committed publication matched this pin, or the publication
        // carried no Scout-projectable finding. Carry both counts so the
        // operator does not have to guess which.
        tracedecay_runtime_core::logging::log_daemon_event(
            "context_scout_producer_work",
            &[
                ("project", producer.project_root.display().to_string()),
                ("outcome", "no_selection_candidates".to_owned()),
                (
                    "findings",
                    canonical.latest_publication.as_ref().map_or_else(
                        || "unmatched".to_owned(),
                        |publication| publication.result.findings.len().to_string(),
                    ),
                ),
                ("candidates", canonical.candidates.len().to_string()),
            ],
        );
        return HookOrchestrationWorkOutcomeV1::Completed;
    };
    let outcome = producer
        .scout_owner
        .prepare_configured(
            &selection,
            MonotonicDeadline::at(Instant::now() + Duration::from_secs(5)),
            work_cancellation.clone(),
        )
        .await;
    match outcome {
        Ok(ContextScoutRuntimeOutcomeV1::Enqueued { .. }) => {
            let mounted = producer
                .graph
                .mount_current_context_scout_claim_authority(
                    Arc::clone(&producer.scout_registry),
                    &request.hook,
                    request.hook_configuration_revision,
                    pin,
                    execution.context,
                    lifecycle,
                    canonical.address,
                    selection.input_watermark,
                    observed_at,
                )
                .await;
            if mounted {
                log_scout_producer_outcome(&producer.project_root, "mounted");
                HookOrchestrationWorkOutcomeV1::Completed
            } else {
                log_scout_producer_outcome(&producer.project_root, "claim_mount_refused");
                HookOrchestrationWorkOutcomeV1::RetryableFailure
            }
        }
        Ok(ContextScoutRuntimeOutcomeV1::Suppressed { .. }) => {
            log_scout_producer_outcome(&producer.project_root, "suppressed");
            HookOrchestrationWorkOutcomeV1::Completed
        }
        Ok(ContextScoutRuntimeOutcomeV1::Unavailable) | Err(_) => {
            log_scout_producer_outcome(&producer.project_root, "runtime_unavailable");
            HookOrchestrationWorkOutcomeV1::RetryableFailure
        }
    }
}

/// The feedback cycle a boundary runs, `None` for the intent pass, which runs
/// no feedback cycle.
const fn feedback_diagnostic_trigger(
    trigger: HookOrchestrationTriggerV1,
) -> Option<DiagnosticTrigger> {
    match trigger {
        HookOrchestrationTriggerV1::SavedEdit => Some(DiagnosticTrigger::DocumentSave),
        HookOrchestrationTriggerV1::Stop | HookOrchestrationTriggerV1::Explicit => {
            Some(DiagnosticTrigger::ExplicitDocumentDiagnostics)
        }
        HookOrchestrationTriggerV1::IntentBoundary => None,
    }
}

fn log_scout_intent_outcome(
    project_root: &Path,
    request: &HookOrchestrationRequestV1,
    outcome: &str,
) {
    tracedecay_runtime_core::logging::log_daemon_event(
        "context_scout_intent_work",
        &[
            ("project", project_root.display().to_string()),
            ("outcome", outcome.to_owned()),
            (
                "protected_session_id",
                encode_lowercase_hex(&request.hook.envelope().protected_session_id),
            ),
            (
                "event_id",
                encode_lowercase_hex(&request.hook.envelope().event_id),
            ),
            (
                "lifecycle_supplied",
                request.lifecycle.is_some().to_string(),
            ),
        ],
    );
}

// Evidence that is not caught up or could not be evaluated is still owed.
// Hard policy and token limits are terminal refusals, not produced suggestions.
fn intent_pass_work_outcome(
    outcome: &ContextScoutIntentPassOutcomeV1,
) -> HookOrchestrationWorkOutcomeV1 {
    let terminal = match outcome {
        ContextScoutIntentPassOutcomeV1::Disabled
        | ContextScoutIntentPassOutcomeV1::ProviderUnsupported
        | ContextScoutIntentPassOutcomeV1::NoCandidate => true,
        ContextScoutIntentPassOutcomeV1::CodeGenerationUnavailable
        | ContextScoutIntentPassOutcomeV1::AddressUnavailable
        | ContextScoutIntentPassOutcomeV1::WindowUnavailable
        | ContextScoutIntentPassOutcomeV1::WindowEmpty
        | ContextScoutIntentPassOutcomeV1::WindowStale
        | ContextScoutIntentPassOutcomeV1::Cancelled
        | ContextScoutIntentPassOutcomeV1::Unavailable
        // Enqueue alone is insufficient: the caller must mount its exact claim.
        | ContextScoutIntentPassOutcomeV1::Enqueued { .. } => false,
        ContextScoutIntentPassOutcomeV1::Suppressed { reason, .. } => match reason {
            ContextScoutSuppressionV1::Disabled
            | ContextScoutSuppressionV1::Paused
            | ContextScoutSuppressionV1::QuietOrUnreceptive
            | ContextScoutSuppressionV1::Duplicate
            | ContextScoutSuppressionV1::PendingSibling
            | ContextScoutSuppressionV1::NoEligibleCandidate => true,
            ContextScoutSuppressionV1::DirtyOverlay
            | ContextScoutSuppressionV1::Expired
            | ContextScoutSuppressionV1::EvidenceUnavailable
            | ContextScoutSuppressionV1::EvidenceStale
            | ContextScoutSuppressionV1::EvidencePartial
            | ContextScoutSuppressionV1::Cancelled
            | ContextScoutSuppressionV1::ModelOutputInvalid => false,
        },
    };
    if terminal {
        HookOrchestrationWorkOutcomeV1::Completed
    } else {
        HookOrchestrationWorkOutcomeV1::RetryableFailure
    }
}

/// One admitted boundary's session intent pass. A Tool or Prompt boundary
/// retains its durable debt until the pass evaluates or truthfully refuses it.
/// Stop companions use this same pass without a durable completion callback.
/// The pass pins the current configuration, mints the project's hook-runtime
/// authority, derives deterministic action facts from the session window, and
/// mounts the claim authority of the suggestion it enqueued.
#[expect(
    clippy::too_many_lines,
    reason = "The intent cycle is one pinned, authorized pass over the opened project."
)]
async fn run_production_intent_cycle(
    cycle: Arc<ProjectOpenAdvisoryFeedbackCycleV1>,
    request: HookOrchestrationRequestV1,
    work_cancellation: tracedecay_runtime_core::cancellation::CancellationToken,
) -> HookOrchestrationWorkOutcomeV1 {
    let producer = Arc::clone(&cycle.producer);
    let project_root = producer.project_root.as_path();
    if work_cancellation.is_cancelled() {
        log_scout_intent_outcome(project_root, &request, "cancelled");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    }
    let Ok(pinned_configuration) = producer
        .graph
        .configuration_runtime()
        .client()
        .current()
        .await
    else {
        log_scout_intent_outcome(project_root, &request, "configuration_unavailable");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    let current_configuration = ConfigurationCurrentStateV1 {
        revision_id: pinned_configuration.revision_id().clone(),
        snapshot: pinned_configuration.snapshot().clone(),
    };
    let Some(scout_configuration) =
        ContextScoutConfigurationPinV1::from_current(&current_configuration)
    else {
        log_scout_intent_outcome(project_root, &request, "configuration_pin_unavailable");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    // Disabled or absent: no window read, fact derivation, or authority.
    if !scout_configuration
        .intent_settings()
        .is_some_and(|settings| settings.enabled)
        || scout_configuration.control().state == ContextScoutServiceStateV1::Disabled
    {
        log_scout_intent_outcome(
            project_root,
            &request,
            ContextScoutIntentPassOutcomeV1::Disabled.as_str(),
        );
        return HookOrchestrationWorkOutcomeV1::Completed;
    }
    if install_project_open_context_scout_configuration(
        producer.scout_owner.as_ref(),
        scout_configuration.clone(),
        tracedecay_agent_hosts::agents::context_scout::model::ContextScoutModelConfig {
            automation: &pinned_configuration.config().automation,
            codex: &pinned_configuration.config().lcm_summarizers.codex,
        },
    )
    .await
    .is_err()
    {
        log_scout_intent_outcome(project_root, &request, "configuration_install_failed");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    }
    let envelope = request.hook.envelope();
    let lifecycle = match request.lifecycle.clone() {
        Some(lifecycle) => Some(lifecycle),
        None => match tracedecay_daemon_service::context_scout_lifecycle::lookup_registered_context_scout_native_session(
            envelope.project_id,
            envelope.worktree_id,
            envelope.protected_session_id,
        )
        .await
        {
            Some(session_id) => {
                tracedecay_daemon_service::context_scout_lifecycle::lookup_registered_context_scout_lifecycle(
                    envelope.project_id,
                    envelope.worktree_id,
                    &session_id,
                )
                .await
            }
            None => None,
        },
    };
    let Some(lifecycle) = lifecycle else {
        log_scout_intent_outcome(project_root, &request, "lifecycle_absent");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    let observed_at = now_micros();
    let Ok(feedback) = current_feedback_pin(&producer).await else {
        log_scout_intent_outcome(project_root, &request, "feedback_scope_unavailable");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    let feedback_scope = feedback.feedback_scope;
    let Some(context) = daemon_owned_project_source_access_at(
        &producer.scope,
        project_root,
        &pinned_configuration,
        observed_at,
    )
    .ok()
    .and_then(|access| {
        intent_authorization_context(&access, &feedback_scope, envelope, observed_at)
    }) else {
        log_scout_intent_outcome(project_root, &request, "authority_unavailable");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    let Some(pin) =
        ContextScoutAuthorityPinV1::new(&context, feedback_scope, scout_configuration, observed_at)
    else {
        log_scout_intent_outcome(project_root, &request, "authority_pin_unavailable");
        return HookOrchestrationWorkOutcomeV1::RetryableFailure;
    };
    let code_generation_id = producer
        .code_index_schedulers
        .latest_feedback_generation_for_scope(project_root, &producer.scope)
        .await
        .map(|generation| generation.metadata().manifest().generation_id.clone());
    let deadline = pin
        .configuration()
        .intent_settings()
        .map_or(Duration::ZERO, |settings| {
            Duration::from_millis(u64::from(settings.window.freshen_budget_ms))
        })
        .saturating_add(INTENT_PASS_STORE_BUDGET);
    let project_key = tracedecay_global_db::RegisteredGlobalDb::canonical_project_key(project_root);
    let outcome = run_context_scout_intent_pass(ContextScoutIntentPassV1 {
        owner: producer.scout_owner.as_ref(),
        registry: producer.scout_registry.as_ref(),
        sessions: producer.session_db.as_ref(),
        analytics: Some(ContextScoutIntentAnalyticsV1 {
            analytics: producer.graph.profile_database().as_ref(),
            project_key: &project_key,
        }),
        hook: &request.hook,
        pin: &pin,
        context: &context,
        lifecycle: &lifecycle,
        code_generation_id,
        observed_at,
        deadline: MonotonicDeadline::at(Instant::now() + deadline),
        cancellation: work_cancellation,
    })
    .await;
    let settlement = intent_pass_work_outcome(&outcome);
    let ContextScoutIntentPassOutcomeV1::Enqueued {
        entry,
        lifecycle: intent_lifecycle,
    } = outcome
    else {
        log_scout_intent_outcome(project_root, &request, outcome.as_str());
        return settlement;
    };
    let mounted = producer
        .graph
        .mount_current_context_scout_claim_authority(
            Arc::clone(&producer.scout_registry),
            &request.hook,
            request.hook_configuration_revision,
            pin,
            context,
            *intent_lifecycle,
            entry.work.address,
            entry.work.input_watermark,
            observed_at,
        )
        .await;
    log_scout_intent_outcome(
        project_root,
        &request,
        if mounted {
            "mounted"
        } else {
            "claim_mount_refused"
        },
    );
    if mounted {
        HookOrchestrationWorkOutcomeV1::Completed
    } else {
        HookOrchestrationWorkOutcomeV1::RetryableFailure
    }
}

/// Store reads and writes the intent pass performs around its freshen wait
/// and engine exchange.
const INTENT_PASS_STORE_BUDGET: Duration = Duration::from_secs(1);

/// The request context one intent pass acts under: the daemon-owned project
/// source access, granted only the hook-runtime operation the suggestion is
/// produced for, and valid for the access grant's horizon so the mounted
/// claim authority resolves at the session's later boundaries.
fn intent_authorization_context(
    access: &tracedecay_application::source_authorization::ProjectSourceAccessSnapshot,
    feedback_scope: &FeedbackScopeV1,
    envelope: &tracedecay_hooks::HookEventEnvelopeV2,
    observed_at: UtcMicros,
) -> Option<RequestContext> {
    let operation = tracedecay_contracts::retrieval::catalog::primitive_read_handler_descriptors()
        .ok()?
        .into_iter()
        .find(|descriptor| {
            descriptor.surface_operation()
                == Some(tracedecay_tool_catalog::ApplicationSurfaceOperation::HookRuntime)
        })?
        .operation()
        .clone();
    let event = envelope
        .event_id
        .iter()
        .fold(String::with_capacity(32), |mut event, byte| {
            let _ = write!(event, "{byte:02x}");
            event
        });
    project_open_authorization_context(
        access,
        feedback_scope,
        observed_at,
        ProjectOpenGrantV1 {
            domain: "tracedecay.project-open.context-scout-intent-grant.v1",
            grant_prefix: "grant.tracedecay-daemon.context-scout-intent",
            capability: operation.capability_id().clone(),
            use_case: operation.use_case_id().clone(),
            request_id: tracedecay_contracts::RequestId::new(format!(
                "request.context-scout.intent.{event}"
            ))
            .ok()?,
            deadline: Deadline::new(access.grant_expires_at).ok()?,
            cancellation: CancellationContext::active(format!(
                "cancel.context-scout.intent.{event}"
            ))
            .ok()?,
        },
    )
}

fn admit_context_scout_observed_at(
    observed_at: UtcMicros,
    publication_revalidated_at: Option<UtcMicros>,
) -> Option<UtcMicros> {
    publication_revalidated_at
        .is_none_or(|revalidated_at| revalidated_at <= observed_at)
        .then_some(observed_at)
}

fn observe_hook_feedback_cycle_terminal(
    observations: &Arc<dyn FeedbackObservationEmitterV1 + Send + Sync>,
    request: &HookOrchestrationRequestV1,
    outcome: FeedbackOutcomeV1,
) {
    let envelope = request.hook.envelope();
    let trigger = match request.trigger {
        HookOrchestrationTriggerV1::SavedEdit => "saved_edit",
        HookOrchestrationTriggerV1::Stop => "stop",
        HookOrchestrationTriggerV1::Explicit => "explicit",
        HookOrchestrationTriggerV1::IntentBoundary => "intent",
    };
    let Ok(subject) = canonical_sha256(&(
        "tracedecay.feedback.accepted-hook-cycle.v1",
        envelope.event_id,
        envelope.project_id,
        envelope.repository_id,
        envelope.worktree_id,
        &request.hook_configuration_revision,
        trigger,
    )) else {
        return;
    };
    observations.observe_source_event_for_subject(
        subject,
        envelope.observed_at,
        FeedbackSourceEventV1::Delivery {
            operation: FeedbackOperationV1::FeedbackCycle,
            route: FeedbackDeliveryRouteV1::HookV2,
            outcome,
            item_count: 0,
            duration_micros: None,
        },
    );
}

fn hook_feedback_document_uri_or_observe(
    project_root: &Path,
    indexed_files: &[tracedecay_domain::SanitizedCodeFileV1],
    diagnostics: &[tracedecay_domain::GenerationDiagnosticV1],
    request: &HookOrchestrationRequestV1,
    observations: &Arc<dyn FeedbackObservationEmitterV1 + Send + Sync>,
) -> Option<String> {
    let document_uri =
        hook_feedback_document_uri(project_root, indexed_files, diagnostics, request);
    if document_uri.is_none() {
        observe_hook_feedback_cycle_terminal(
            observations,
            request,
            if indexed_files.is_empty() {
                FeedbackOutcomeV1::Unavailable
            } else {
                FeedbackOutcomeV1::Partial
            },
        );
    }
    document_uri
}

fn hook_feedback_document_uri(
    project_root: &Path,
    indexed_files: &[tracedecay_domain::SanitizedCodeFileV1],
    diagnostics: &[tracedecay_domain::GenerationDiagnosticV1],
    request: &HookOrchestrationRequestV1,
) -> Option<String> {
    let logical_path = match &request.hook.envelope().event {
        tracedecay_hooks::HookEventV2::SavedEdit { file_id, .. } => indexed_files
            .iter()
            .map(|file| file.logical_path.as_str())
            .find(|logical_path| {
                let logical_file_id = daemon_mint_hook_v2_file_id(
                    request.hook.envelope(),
                    sha256_prefix16(logical_path.as_bytes()),
                );
                let absolute_file_id = daemon_mint_hook_v2_file_id(
                    request.hook.envelope(),
                    sha256_prefix16(project_root.join(logical_path).to_string_lossy().as_bytes()),
                );
                logical_file_id == *file_id || absolute_file_id == *file_id
            })?,
        _ => stop_boundary_document(indexed_files, diagnostics)?,
    };
    url::Url::from_file_path(project_root.join(logical_path))
        .ok()
        .map(Into::into)
}

/// A stop boundary names no document, and stored diagnostics are read per
/// document, so the cycle runs over the file whose current diagnostics are
/// most severe; the first sorted path breaks ties and covers a clean checkout.
/// A diagnostic counts only for the exact content the generation sealed. A
/// file sealed without a language, such as `.gitignore` sorting ahead of every
/// source file, can never form a request.
fn stop_boundary_document<'a>(
    indexed_files: &'a [tracedecay_domain::SanitizedCodeFileV1],
    diagnostics: &[tracedecay_domain::GenerationDiagnosticV1],
) -> Option<&'a str> {
    let mut most_severe = std::collections::HashMap::new();
    for diagnostic in diagnostics {
        most_severe
            .entry((&diagnostic.file_occurrence_id, &diagnostic.content_digest))
            .and_modify(|severity: &mut tracedecay_domain::DiagnosticSeverityV1| {
                *severity = (*severity).min(diagnostic.severity);
            })
            .or_insert(diagnostic.severity);
    }
    indexed_files
        .iter()
        .filter(|file| file.language.is_some())
        .min_by_key(|file| {
            let severity = most_severe
                .get(&(&file.file_occurrence_id, &file.content_digest))
                .copied();
            (severity.is_none(), severity, file.logical_path.as_str())
        })
        .map(|file| file.logical_path.as_str())
}

/// The worktree's current diagnostics in the hook's sealed generation. A
/// failed read leaves the stop boundary on its sorted-path document instead
/// of failing the boundary.
async fn stop_boundary_diagnostics(
    producer: &ProjectOpenScoutProducerV1,
    generation: &tracedecay_domain::CodeGenerationId,
) -> Vec<tracedecay_domain::GenerationDiagnosticV1> {
    let store =
        tracedecay_application::diagnostics_store::DiagnosticsStore::new(producer.database.clone());
    let mut diagnostics =
        tracedecay_store::DiagnosticStore::current_diagnostics(&store, generation)
            .await
            .unwrap_or_default();
    diagnostics
        .retain(|diagnostic| diagnostic.worktree.as_ref() == Some(&producer.scope.worktree_id));
    diagnostics
}

#[tracing::instrument(name = "daemon.project.owners.advisory", level = "trace", skip_all)]
pub(super) async fn register_production_feedback_and_advisory(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    state: &mut ProjectOpenDependentOwnerState,
    lsp_session_factory: Arc<DaemonLspSessionFactory>,
    indexed_generation: tracedecay_code_index_runtime::code_index_scheduler::LatestCodeTextGenerationV1,
) -> Result<()> {
    let (feedback_cycle, feedback_scope) =
        register_production_feedback_cycle(invocation, project_root, state, indexed_generation)
            .await?;
    register_production_advisory_owner(
        invocation,
        project_root,
        state,
        feedback_cycle,
        feedback_scope,
        lsp_session_factory,
    )
    .await
}

async fn refresh_project_open_feedback_configuration(
    state: &mut ProjectOpenDependentOwnerState,
) -> Result<()> {
    let configuration = state
        .graph
        .configuration_runtime()
        .client()
        .current()
        .await
        .map_err(|error| TraceDecayError::Config {
            message: format!("project-open feedback configuration is unavailable: {error}"),
        })?;
    let access = daemon_owned_project_source_access_at(
        &state.scope,
        state.graph.project_root(),
        &configuration,
        now_micros(),
    )
    .map_err(|error| TraceDecayError::Config {
        message: format!("project-open feedback source access is unavailable: {error}"),
    })?;
    state.scout_configuration = ConfigurationCurrentStateV1 {
        revision_id: configuration.revision_id().clone(),
        snapshot: configuration.snapshot().clone(),
    };
    state.access = access;
    Ok(())
}

/// Registers owners whose exact authority depends on a mounted code index.
#[tracing::instrument(name = "daemon.project.owners.dependent", level = "trace", skip_all)]
#[expect(
    clippy::too_many_lines,
    reason = "Dependent-owner registration is one follow-on bind after production owners exist."
)]
pub(in crate::daemon) async fn register_project_open_dependent_owners(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    server: &McpServer,
    state: ProjectOpenDependentOwnerState,
) -> Result<()> {
    let mut state = state;
    let head_unobserved =
        match tracedecay_application::git_intelligence::NativeGitIntelligence::new(
            project_root,
            state.scope.repository_id.clone(),
            state.scope.worktree_id.clone(),
        )
        .head()
        {
            Ok(GitHeadStateV1::Attached { .. }) => None,
            Ok(GitHeadStateV1::Detached { .. }) => Some(GitHubSourceUnobservedV1::DetachedHead),
            Ok(GitHeadStateV1::Unborn { .. }) => Some(GitHubSourceUnobservedV1::UnbornHead),
            Err(_) => Some(GitHubSourceUnobservedV1::HeadUnavailable),
        };
    if let Some(head_unobserved) = head_unobserved {
        let github_origin = tracedecay_runtime_core::git::git_remote_url(project_root)
            .as_deref()
            .and_then(github_repository_from_remote_v1)
            .is_some();
        let cause = if github_origin {
            head_unobserved
        } else {
            GitHubSourceUnobservedV1::NoGitHubOrigin
        };
        record_github_source_reading_v1(project_root, GitHubSourceReadingV1::unobserved(cause));
        register_project_query_authority(
            invocation,
            project_root,
            server,
            state.session_db.clone(),
            state.scope,
        )
        .await;
        tracing::info!(
            event = "project_open_owner_phase",
            project = %project_root.display(),
            phase = "feedback_advisory_unavailable",
            reason = cause.reason(),
        );
        return Ok(());
    }
    let github_source_reading =
        register_project_delivery_read_authority(invocation, project_root, &state).await?;
    let (mount_publisher, mount_state) = AdvisoryMountPublisherV1::channel(github_source_reading);
    // Proximity is a typed read over session/git correlation and the current
    // code graph. Like Delivery, it must be available before a sealed
    // generation mounts the full advisory cycle, otherwise HTTP
    // `/api/feedback/proximity` answers `feedback.proximity.unavailable`
    // while the application surface is already serving.
    register_project_proximity_read_authority(invocation, project_root, &state, mount_state)
        .await?;
    let indexed_generation =
        selected_feedback_generation(invocation, project_root, &state.scope).await;
    if let (Some(lsp_session_factory), Some(indexed_generation)) =
        (state.lsp_session_factory.clone(), indexed_generation)
    {
        if let Err(error) = register_production_feedback_and_advisory(
            invocation,
            project_root,
            &mut state,
            lsp_session_factory,
            indexed_generation,
        )
        .await
        {
            tracing::warn!(
                event = "feedback_advisory_mount",
                outcome = "deferred",
                project = %project_root.display(),
                reason = %error,
                "initial advisory mount raced its generation authority"
            );
            register_project_query_authority(
                invocation,
                project_root,
                server,
                state.session_db.clone(),
                state.scope.clone(),
            )
            .await;
            let _deferred_advisory_admitted = deferred::spawn(
                server,
                invocation.clone(),
                project_root.to_path_buf(),
                state,
                mount_publisher,
            );
            return Ok(());
        }
        mount_publisher.publish(AdvisoryMountStateV1::Mounted);
        tracing::info!(
            event = "project_open_owner_phase",
            project = %project_root.display(),
            phase = "feedback_advisory_registered",
        );
        let query_authority_started = Instant::now();
        register_project_query_authority(
            invocation,
            project_root,
            server,
            state.session_db.clone(),
            state.scope.clone(),
        )
        .await;
        tracing::info!(
            event = "project_open_owner_phase",
            project = %project_root.display(),
            phase = "query_authority_resolved",
            elapsed_ms = query_authority_started.elapsed().as_millis(),
        );
        return Ok(());
    }

    let query_authority_started = Instant::now();
    register_project_query_authority(
        invocation,
        project_root,
        server,
        state.session_db.clone(),
        state.scope.clone(),
    )
    .await;
    tracing::info!(
        event = "project_open_owner_phase",
        project = %project_root.display(),
        phase = "query_authority_resolved",
        elapsed_ms = query_authority_started.elapsed().as_millis(),
    );
    tracing::info!(
        event = "project_open_owner_phase",
        project = %project_root.display(),
        phase = "feedback_advisory_deferred",
        reason = "current sealed code-index generation is unavailable",
    );
    let _deferred_advisory_admitted = deferred::spawn(
        server,
        invocation.clone(),
        project_root.to_path_buf(),
        state,
        mount_publisher,
    );
    Ok(())
}

async fn register_production_feedback_cycle(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    state: &mut ProjectOpenDependentOwnerState,
    indexed_generation: tracedecay_code_index_runtime::code_index_scheduler::LatestCodeTextGenerationV1,
) -> Result<(Arc<FeedbackCycleRuntime>, FeedbackScopeV1)> {
    refresh_project_open_feedback_configuration(state).await?;
    let configuration_digest = &state.scout_configuration.snapshot.effective_behavior_digest;
    let policy_digest = tracedecay_domain::canonical_sha256(&(
        "tracedecay.project-open.policy.v1",
        configuration_digest,
        POLICY_REVISION_V1,
    ))
    .map_err(|error| TraceDecayError::Config {
        message: format!("project-open feedback policy digest failed: {error}"),
    })?;
    let runtime_state: Arc<dyn FeedbackRuntimeStatePort + Send + Sync> =
        Arc::new(ProductionFeedbackRuntimeStateV1::new(
            Arc::clone(&state.code_graph),
            configuration_digest.clone(),
            policy_digest,
        ));
    let authorization: Arc<dyn ProductionFeedbackCycleAuthorizationPort> =
        Arc::new(ProjectOpenFeedbackCycleAuthorizationV1 {
            project_root: project_root.to_path_buf(),
            scope: state.scope.clone(),
            configuration: Arc::clone(state.graph.configuration_runtime()),
        });
    let provider_identity_failed = |error: LspRuntimeFailure| TraceDecayError::Config {
        message: format!(
            "project-open provider code-index identity failed: {}",
            error.class()
        ),
    };
    let provider_seed =
        tracedecay_code_index_runtime::code_index_scheduler::feedback_document_identity_from_generation(
            indexed_generation,
            project_root,
            None,
        )
        .map_err(provider_identity_failed)?;
    let document_identity =
        tracedecay_code_index_runtime::code_index_scheduler::ScopedFeedbackDocumentIdentityV1::new(
            invocation.code_index_schedulers.clone(),
            project_root,
            state.scope.clone(),
        )
        .ok_or_else(|| TraceDecayError::Config {
            message: "project-open feedback document identity is unavailable".to_owned(),
        })?;
    let parts = resolve_production_feedback_cycle_parts(ProductionFeedbackCycleOpenV1 {
        project_root: project_root.to_path_buf(),
        scope: state.scope.clone(),
        access_configuration: state.scout_configuration.clone(),
        requester: state.requester.clone(),
        authorization,
        code_graph: Arc::clone(&state.code_graph),
        project_runtime_db: state.session_db.clone(),
        runtime_state,
        provider_seed,
        document_identity: Arc::new(document_identity),
        code_index_identity: Arc::new(invocation.code_index_schedulers.clone()),
        test_attribution: Arc::new(invocation.code_index_schedulers.clone()),
        mounted_providers: state.mounted_providers.clone(),
    })
    .await
    .map_err(|error| TraceDecayError::Config {
        message: format!("project-open feedback cycle parts failed: {error}"),
    })?;
    let feedback_scope = parts.feedback_scope.clone();
    if let Some(runtime) = invocation.service.feedback_cycle(Some(project_root)).await {
        return Ok((runtime, feedback_scope));
    }
    let runtime = invocation
        .feedback_runtime_registrar()
        .open_cycle_and_register(
            project_root.to_path_buf(),
            state.database.clone(),
            Arc::clone(&state.code_graph),
            parts,
        )
        .await
        .map_err(|error| TraceDecayError::Config {
            message: format!("project-open feedback cycle registration failed: {error}"),
        })?;
    Ok((runtime, feedback_scope))
}

/// Retained CI store and CI anchor store are built for the same feedback scope
/// GitHub resolved; `None` is a rejected scope, which callers report as typed
/// unavailability rather than a silent absence.
fn production_ci_observation_stores(
    database: &tracedecay_runtime_core::db::Database,
    project_root: &Path,
    code_graph: &Arc<dyn tracedecay_graph_query::CodeGraphProjectionReadPort>,
    code_index_schedulers: &tracedecay_code_index_runtime::code_index_scheduler::CodeIndexSchedulerRegistryV1,
    feedback_scope: &FeedbackScopeV1,
) -> Option<(
    Arc<dyn CiRetainedProviderObservationAuthorityV1>,
    Arc<dyn CiCodeAnchorStoreV1>,
)> {
    let ci_retained = Arc::new(ProjectCiRetainedObservationStoreV1::new(
        database.clone(),
        feedback_scope.clone(),
    )?) as _;
    let ci_code_anchors = Arc::new(ProjectCiCodeAnchorStoreV1::new_with_code_index_identity(
        project_root.to_path_buf(),
        feedback_scope.clone(),
        Arc::clone(code_graph),
        Arc::new(code_index_schedulers.clone()),
    )?) as _;
    Some((ci_retained, ci_code_anchors))
}

#[expect(
    clippy::too_many_lines,
    reason = "The Context Scout owner, configuration, feedback cycle, and LSP session factory are bound in one pass so an advisory owner is never registered with a partially wired dependency set."
)]
async fn register_production_advisory_owner(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    state: &ProjectOpenDependentOwnerState,
    feedback_cycle: Arc<FeedbackCycleRuntime>,
    feedback_scope: FeedbackScopeV1,
    lsp_session_factory: Arc<DaemonLspSessionFactory>,
) -> Result<()> {
    let scout_owner = state
        .graph
        .context_scout_owner()
        .ok_or_else(|| TraceDecayError::Config {
            message: "project-open Context Scout owner is unavailable".to_owned(),
        })?;
    let configuration = state
        .graph
        .configuration_runtime()
        .client()
        .current()
        .await
        .map_err(|error| TraceDecayError::Config {
            message: format!("project-open automation configuration is unavailable: {error}"),
        })?;
    let current_configuration = ConfigurationCurrentStateV1 {
        revision_id: configuration.revision_id().clone(),
        snapshot: configuration.snapshot().clone(),
    };
    // The control pin and the model configuration are read from the same
    // current snapshot: a settings PATCH that landed after project open (a
    // deferred mount, or the user enabling the Context Scout checkbox)
    // mounts the updated state here instead of failing until reopen.
    let scout_configuration = ContextScoutConfigurationPinV1::from_current(&current_configuration)
        .ok_or_else(|| TraceDecayError::Config {
            message: "project-open Context Scout configuration is unavailable".to_owned(),
        })?;
    install_project_open_context_scout_configuration(
        scout_owner.as_ref(),
        scout_configuration,
        tracedecay_agent_hosts::agents::context_scout::model::ContextScoutModelConfig {
            automation: &configuration.config().automation,
            codex: &configuration.config().lcm_summarizers.codex,
        },
    )
    .await?;
    let scout_registry = invocation
        .context_scout_runtime_registrar()
        .get(
            &state.session_db.binding().shard_id.profile_id,
            &state.scope.project_id,
            project_root,
        )
        .await
        .ok_or_else(|| TraceDecayError::Config {
            message: "project-open Context Scout address registry is unavailable".to_owned(),
        })?;
    let remote =
        resolve_production_github_provider_config(invocation, project_root, state, &feedback_scope)
            .await;
    let (github, github_source_access, ci_config) = remote.map_or((None, None, None), |remote| {
        (remote.github, Some(remote.github_source_access), remote.ci)
    });
    // GitHub's GraphQL API refuses anonymous reads, so an anonymously read
    // public repository ingests its review comments through REST.
    let github_review_read = github.as_ref().map(|github| {
        let operation = if github.credential.is_anonymous() {
            GitHubReviewReadOperationV1::RestListPullRequestReviewComments
        } else {
            GitHubReviewReadOperationV1::GraphQlQueryPullRequestReviewThreads
        };
        (github.target.pull_request_id.clone(), operation)
    });
    let ci_discovery_config = ci_config.clone();
    let (ci_retained, ci_code_anchors) = production_ci_observation_stores(
        &state.database,
        project_root,
        &state.code_graph,
        &invocation.code_index_schedulers,
        &feedback_scope,
    )
    .ok_or_else(|| TraceDecayError::Config {
        message: "project-open CI stores rejected the feedback scope".to_owned(),
    })?;
    let hook_notices = AdvisoryHookNoticeQueueV1::new(feedback_scope.clone());
    let (hook_project_id, hook_worktree_id) =
        tracedecay_agent_hosts::hooks::hook_scope_locators(&state.scope);
    if !register_advisory_hook_notice_queue(hook_project_id, hook_worktree_id, &hook_notices) {
        return Err(TraceDecayError::Config {
            message: "project-open advisory hook notice authority is unavailable".to_owned(),
        });
    }
    let hook_notice_registration = AdvisoryHookNoticeRegistrationV1 {
        hook_project_id,
        hook_worktree_id,
        hook_notices: Arc::clone(&hook_notices),
    };
    let input = AdvisoryRuntimeOpenV1 {
        database: state.database.clone(),
        project_root: project_root.to_path_buf(),
        resolved_scope: state.scope.clone(),
        feedback_scope: feedback_scope.clone(),
        github: github.clone(),
        feedback_cycle: Arc::clone(&feedback_cycle),
    };
    let production = AdvisoryProductionOpenV1 {
        project_runtime_db: state.session_db.clone(),
        database: state.database.clone(),
        code_graph: Arc::clone(&state.code_graph),
        code_index_identity: Arc::new(invocation.code_index_schedulers.clone()),
        project_root: project_root.to_path_buf(),
        feedback_scope: feedback_scope.clone(),
        ci_config,
        github_source_access,
        ci_retained,
        ci_code_anchors,
        hook_v2: hook_notices.sink(),
    };
    let proximity_read = production_feedback_proximity_read_runtime_v1(
        production.project_runtime_db.clone(),
        Arc::clone(&production.code_graph),
        production.feedback_scope.clone(),
        production.project_root.clone(),
        Arc::clone(&production.code_index_identity),
    )
    .ok_or_else(|| TraceDecayError::Config {
        message: "project-open feedback proximity read authority is unavailable".to_owned(),
    })?;
    let registration = invocation
        .advisory_runtime_registrar()
        .build_production(
            project_root,
            input,
            production.clone(),
            Arc::clone(&lsp_session_factory),
        )
        .await
        .map_err(|error| TraceDecayError::Config {
            message: format!("project-open advisory runtime construction failed: {error}"),
        })?;
    let feedback_registrar = invocation.feedback_runtime_registrar();
    let feedback_builder = feedback_registrar
        .refresh_builder(project_root)
        .await
        .ok_or_else(|| TraceDecayError::Config {
            message: "project-open feedback runtime builder is unavailable".to_owned(),
        })?;
    let feedback_router = feedback_registrar
        .feedback_router(project_root)
        .await
        .ok_or_else(|| TraceDecayError::Config {
            message: "project-open feedback runtime router is unavailable".to_owned(),
        })?;
    let producer = Arc::new(ProjectOpenScoutProducerV1 {
        graph: Arc::clone(&state.graph),
        scout_owner,
        scout_registry,
        feedback_cycle: tokio::sync::RwLock::new(ProjectOpenFeedbackCyclePinV1 {
            revision_id: current_configuration.revision_id.clone(),
            feedback_scope: feedback_scope.clone(),
            runtime: Arc::clone(&feedback_cycle),
            registration: Arc::clone(&registration),
            advisory_production: production,
            github,
            github_review_read,
            proximity_read,
        }),
        feedback_refresh: tokio::sync::Mutex::new(()),
        feedback_builder,
        feedback_router,
        hook_notices: Arc::clone(&hook_notices),
        lsp_session_factory,
        database: state.database.clone(),
        session_db: state.session_db.clone(),
        code_graph: Arc::clone(&state.code_graph),
        requester: state.requester.clone(),
        diagnostic_broker: Arc::clone(&state.diagnostic_broker),
        project_root: project_root.to_path_buf(),
        scope: state.scope.clone(),
        code_index_schedulers: invocation.code_index_schedulers.clone(),
    });
    let advisory_cycle = Arc::new(ProjectOpenAdvisoryFeedbackCycleV1 {
        producer,
        operation_events: invocation.service.operation_events(),
        root_uri: state.admitted_root_uri.clone(),
        ci_discovery_config,
        hook_config_root: state.graph.hook_store_layout().data_root.clone(),
        hook_worktree_id,
    });
    let work_cycle = Arc::clone(&advisory_cycle);
    let work =
        move |request: HookOrchestrationRequestV1,
              work_cancellation: tracedecay_runtime_core::cancellation::CancellationToken| {
            let cycle = Arc::clone(&work_cycle);
            async move { Box::pin(run_production_hook_cycle(cycle, request, work_cancellation)).await }
        };
    let orchestrator =
        BoundedHookOrchestratorV1::new(1, work).ok_or_else(|| TraceDecayError::Config {
            message: "project-open hook orchestration capacity is invalid".to_owned(),
        })?;
    let lifecycle_registration = register_context_scout_lifecycle_authority(
        hook_project_id,
        hook_worktree_id,
        feedback_scope.project_id.clone(),
        feedback_scope.worktree_id.clone(),
        &state.session_db,
    );
    let lifecycle_registered_here = match lifecycle_registration {
        AuthorityRegistrationV1::Registered => true,
        AuthorityRegistrationV1::AlreadyRegistered => false,
        // A live authority already owns this hook locator pair under a
        // *different* native identity: the incumbent keeps serving lookups,
        // so this setup must fail rather than silently route Scout lifecycle
        // resolution at another project or worktree.
        AuthorityRegistrationV1::Conflict => {
            return Err(TraceDecayError::Config {
                message: "Context Scout lifecycle authority conflicts with the admitted hook scope"
                    .to_owned(),
            });
        }
        AuthorityRegistrationV1::Rejected(reason) => {
            return Err(TraceDecayError::Config {
                message: format!(
                    "Context Scout lifecycle authority registration failed: {}",
                    reason.as_str()
                ),
            });
        }
    };
    let scout_hook_registration = ScoutHookRegistrationV1 {
        hook_project_id,
        hook_worktree_id,
        lifecycle_sessions: state.session_db.clone(),
        lifecycle_registered_here,
        orchestrator: Arc::clone(&orchestrator),
    };
    if !register_hook_orchestration_runtime(hook_project_id, hook_worktree_id, &orchestrator) {
        return Err(TraceDecayError::Config {
            message: "project-open hook orchestration authority is unavailable".to_owned(),
        });
    }
    let published_registration: Arc<dyn std::any::Any + Send + Sync> =
        Arc::new(PublishedAdvisoryRuntimeV1 {
            _registration: Arc::clone(&registration),
            _hook_notices: hook_notice_registration,
            _scout_hooks: scout_hook_registration,
        });
    let invocation_owner = DaemonAdvisoryCycleInvocationOwner::new(
        feedback_scope.project_id,
        Arc::clone(&advisory_cycle) as Arc<dyn DaemonAdvisoryCycleInvocationPort>,
    );
    invocation
        .advisory_runtime_registrar()
        .publish(
            project_root,
            published_registration,
            orchestrator,
            invocation_owner,
            Arc::clone(&advisory_cycle) as Arc<dyn FeedbackCycleRuntimePort>,
        )
        .await
        .map_err(|error| TraceDecayError::Config {
            message: format!("project-open advisory runtime publication failed: {error}"),
        })?;
    invocation
        .configuration_runtime_registrar()
        .install_feedback_refresh(
            project_root,
            Arc::new(ProjectOpenFeedbackConfigurationRefreshV1 {
                cycle: Arc::downgrade(&advisory_cycle),
            }),
        )
        .await?;
    let catch_up = state
        .graph
        .configuration_runtime()
        .client()
        .current()
        .await
        .map_err(|error| TraceDecayError::Config {
            message: format!("project-open feedback configuration catch-up failed: {error}"),
        })?;
    refresh_feedback_cycle(
        &advisory_cycle.producer,
        ConfigurationCurrentStateV1 {
            revision_id: catch_up.revision_id().clone(),
            snapshot: catch_up.snapshot().clone(),
        },
    )
    .await
    .map_err(|error| TraceDecayError::Config {
        message: format!(
            "project-open feedback configuration refresh failed: {}",
            error.class()
        ),
    })
}

/// Registers the daemon-owned Delivery read authority for this admitted
/// checkout as its own project-open component, before and independent of the
/// feedback/advisory owners whose mounts can stay deferred behind a sealed
/// code-index generation. A provider mount gate is retained as a typed
/// Delivery answer so the dashboard can tell an unmountable provider apart
/// from a broken one even while the advisory chain never mounts.
async fn register_project_delivery_read_authority(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    state: &ProjectOpenDependentOwnerState,
) -> Result<Option<GitHubSourceReadingReceiptV1>> {
    let feedback_scope = match resolve_project_feedback_scope_v1(project_root, &state.scope) {
        Ok(scope) => scope,
        Err(error) => {
            // The admitted checkout raced away from its attached-branch
            // identity; without an exact feedback scope no Delivery authority
            // (ready or gated) can truthfully exist, so the dashboard keeps
            // its typed not-mounted answer.
            tracing::warn!(
                event = "delivery_read_mount",
                outcome = "unavailable",
                project = %project_root.display(),
                reason = %error,
                "project-open delivery read has no resolvable feedback scope"
            );
            return Ok(None);
        }
    };
    let (handle, github_source_reading) = match resolve_production_github_provider_access(
        invocation,
        project_root,
        state,
    )
    .await
    {
        Ok(access) => {
            let receipt = record_github_source_reading_v1(
                project_root,
                GitHubSourceReadingV1::unobserved(GitHubSourceUnobservedV1::AwaitingAdvisoryOwner),
            );
            let review_bodies = github_anchor_authorities_arc_v1(
                state.database.clone(),
                project_root.to_path_buf(),
                feedback_scope.clone(),
                Arc::clone(&state.code_graph),
                Arc::new(invocation.code_index_schedulers.clone()),
            )
            .map(|authorities| ProjectDeliveryReviewBodySourceV1 {
                evidence: authorities.github_anchors,
                source_access: Arc::clone(&access.source_access),
            });
            let handle = match open_project_delivery_read_authority_v1(ProjectDeliveryReadOpenV1 {
                database: state.database.clone(),
                profile_id: state.session_db.binding().shard_id.profile_id.clone(),
                resolved_scope: state.scope.clone(),
                feedback_scope: feedback_scope.clone(),
                github_target: access.target.clone(),
                github_http: access.http.clone(),
                github_source_access: Arc::clone(&access.source_access),
                review_bodies,
            }) {
                ProjectDeliveryReadAuthorityOpenOutcomeV1::Ready(handle) => {
                    tracing::info!(
                        event = "delivery_read_mount",
                        outcome = "ready",
                        project = %project_root.display(),
                    );
                    handle
                }
                ProjectDeliveryReadAuthorityOpenOutcomeV1::Unavailable => {
                    tracing::warn!(
                        event = "delivery_read_mount",
                        outcome = "unavailable",
                        project = %project_root.display(),
                        "project-open delivery read authority could not open its retained stores"
                    );
                    return Ok(Some(receipt));
                }
            };
            (handle, Some(receipt))
        }
        Err(gate) => {
            tracing::info!(
                event = "delivery_read_mount",
                outcome = "gated",
                project = %project_root.display(),
                gate = ?gate,
            );
            (
                gated_project_delivery_read_handle_v1(feedback_scope, gate),
                None,
            )
        }
    };
    publish_project_delivery_read_authority(invocation, project_root, state, handle).await?;
    Ok(github_source_reading)
}

async fn publish_project_delivery_read_authority(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    state: &ProjectOpenDependentOwnerState,
    handle: ProjectDeliveryReadHandleV1,
) -> Result<()> {
    let source_access =
        project_open_source_access_authority().map_err(|error| TraceDecayError::Config {
            message: format!("project-open delivery source access is invalid: {error}"),
        })?;
    invocation
        .advisory_runtime_registrar()
        .publish_delivery_read(
            project_root,
            RegisteredDeliveryReadAuthorityV1::new(
                project_root.to_path_buf(),
                state.scope.clone(),
                Arc::clone(state.graph.configuration_runtime()),
                handle,
                Arc::new(source_access),
            ),
        )
        .await
        .map_err(|error| TraceDecayError::Config {
            message: format!("project-open delivery read registration failed: {error}"),
        })?;
    Ok(())
}

/// Registers the feedback-proximity read owner for this admitted checkout as
/// its own early project-open component, before and independent of the full
/// advisory cycle whose mount can stay deferred behind a sealed code-index
/// generation. Full advisory publication later replaces this owner under the
/// same `advisory_cycle` slot.
async fn register_project_proximity_read_authority(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    state: &ProjectOpenDependentOwnerState,
    mount_state: watch::Receiver<AdvisoryMountStateV1>,
) -> Result<()> {
    let feedback_scope = match resolve_project_feedback_scope_v1(project_root, &state.scope) {
        Ok(scope) => scope,
        Err(error) => {
            tracing::warn!(
                event = "feedback_proximity_mount",
                outcome = "unavailable",
                project = %project_root.display(),
                reason = %error,
                "project-open proximity read has no resolvable feedback scope"
            );
            return Ok(());
        }
    };
    let proximity_read = match production_feedback_proximity_read_runtime_v1(
        state.session_db.clone(),
        Arc::clone(&state.code_graph),
        feedback_scope.clone(),
        project_root.to_path_buf(),
        Arc::new(invocation.code_index_schedulers.clone()),
    ) {
        Some(runtime) => runtime,
        None => {
            tracing::warn!(
                event = "feedback_proximity_mount",
                outcome = "unavailable",
                project = %project_root.display(),
                "project-open proximity read authority could not be constructed"
            );
            return Ok(());
        }
    };
    let owner = DaemonAdvisoryCycleInvocationOwner::new(
        feedback_scope.project_id.clone(),
        Arc::new(ProjectOpenProximityReadOwnerV1 {
            graph: Arc::clone(&state.graph),
            scope: state.scope.clone(),
            project_root: project_root.to_path_buf(),
            feedback_scope,
            proximity_read,
            code_index_schedulers: invocation.code_index_schedulers.clone(),
            mount_state,
        }) as Arc<dyn DaemonAdvisoryCycleInvocationPort>,
    );
    invocation
        .advisory_runtime_registrar()
        .publish_proximity_owner(project_root, owner)
        .await
        .map_err(|error| TraceDecayError::Config {
            message: format!("project-open proximity read registration failed: {error}"),
        })?;
    tracing::info!(
        event = "feedback_proximity_mount",
        outcome = "ready",
        project = %project_root.display(),
    );
    Ok(())
}

/// Early proximity-only owner: serves `feedback_proximity` before the sealed
/// generation mounts the full advisory cycle. Advisory-cycle invocations name
/// why no generation can mount it until that upgrade replaces this owner.
#[derive(Clone)]
struct ProjectOpenProximityReadOwnerV1 {
    graph: Arc<tracedecay_project::project::TraceDecay>,
    scope: tracedecay_contracts::ResolvedScope,
    project_root: std::path::PathBuf,
    feedback_scope: FeedbackScopeV1,
    proximity_read: FeedbackProximityReadRuntimeV1,
    code_index_schedulers: CodeIndexSchedulerRegistryV1,
    mount_state: watch::Receiver<AdvisoryMountStateV1>,
}

impl DaemonAdvisoryCycleInvocationPort for ProjectOpenProximityReadOwnerV1 {
    fn invoke(
        &self,
        _request: DaemonAdvisoryCycleInvocationRequest,
    ) -> DaemonAdvisoryCycleInvocationFuture<'_> {
        Box::pin(async move {
            let without_generation =
                |code: &str, message: &str, legal_action| ApplicationProblem::Unsupported {
                    diagnostic: SafeDiagnostic {
                        code: code.to_owned(),
                        message: message.to_owned(),
                    },
                    retry: RetryDirective::Never,
                    legal_actions: vec![legal_action],
                    detail: None,
                };
            if code_index_disabled_for_scope(&self.code_index_schedulers, &self.scope) {
                return Err(without_generation(
                    "feedback.advisory-cycle.code-index-disabled",
                    "The code index is disabled for this checkout, so no generation can mount the advisory feedback cycle",
                    LegalAction::CorrectRequest,
                ));
            }
            if let AdvisoryMountStateV1::Failed(failure) = *self.mount_state.borrow() {
                return Err(failure.problem());
            }
            if self
                .code_index_schedulers
                .reconciled_without_generation_for_scope(&self.scope)
                .await
            {
                return Err(without_generation(
                    "feedback.advisory-cycle.no-indexable-source",
                    "The checkout has no indexable source files, so no generation can mount the advisory feedback cycle",
                    LegalAction::Reconcile,
                ));
            }
            Err(ApplicationProblem::unavailable(SafeDiagnostic {
                code: "feedback.advisory-cycle.unavailable".to_owned(),
                message: "The advisory feedback cycle mounts once the first code-index generation is sealed".to_owned(),
            }))
        })
    }

    /// While the project-open mount is upgrading this owner a request waits
    /// for that publication instead of taking the retryable warming answer;
    /// a mount still awaiting its first generation, or one that failed,
    /// answers at once.
    fn mount(&self) -> DaemonAdvisoryCycleMountFuture<'_> {
        let mut mount_state = self.mount_state.clone();
        Box::pin(async move {
            let state = *mount_state.borrow_and_update();
            match state {
                AdvisoryMountStateV1::AwaitingGeneration | AdvisoryMountStateV1::Failed(_) => {
                    return DaemonAdvisoryCycleMountV1::Answers;
                }
                AdvisoryMountStateV1::Mounting | AdvisoryMountStateV1::Mounted => {}
            }
            DaemonAdvisoryCycleMountV1::Mounting(Box::pin(async move {
                // Only a `Mounted` publisher closes without a later state; the
                // replacement owner's publication wakes that waiter instead.
                if mount_state.changed().await.is_err() {
                    std::future::pending::<()>().await;
                }
            }))
        })
    }

    fn invoke_proximity(
        &self,
        request: DaemonFeedbackProximityInvocationRequest,
    ) -> DaemonFeedbackProximityInvocationFuture<'_> {
        invoke_feedback_proximity(
            &self.graph,
            &self.scope,
            &self.project_root,
            &self.feedback_scope,
            &self.proximity_read,
            request,
        )
    }
}

struct ProductionGitHubProviderConfigV1 {
    github: Option<GitHubReviewRuntimeOwnerConfigV1>,
    github_source_access: Arc<dyn GitHubSourceAccessAuthorityV1>,
    ci: Option<ProductionCiProviderConfigV1>,
}

/// Locally resolved GitHub provider access for this admitted checkout: the
/// remote identity, mounted read-only credential, and source-access
/// authorities. Resolution is bounded local work (no network discovery), so
/// the Delivery read registration can consume it during project open.
struct ProductionGitHubProviderAccessV1 {
    owner: String,
    repository: String,
    credential: GitHubReadOnlyCredentialV1,
    source_access: Arc<dyn GitHubSourceAccessAuthorityV1>,
    ci_source_access: Arc<dyn CiSourceAccessAuthorityV1>,
    target: GitHubCiRepositoryTargetV1,
    http: GitHubHttpReadConfigV1,
}

/// Resolves the provider access and records the gate that refused it as this
/// project's GitHub source reading.
async fn resolve_production_github_provider_access(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    state: &ProjectOpenDependentOwnerState,
) -> std::result::Result<ProductionGitHubProviderAccessV1, ProjectDeliveryProviderMountGateV1> {
    let access = open_production_github_provider_access(invocation, project_root, state).await;
    if let Err(gate) = &access {
        record_github_source_reading_v1(
            project_root,
            GitHubSourceReadingV1::unobserved((*gate).into()),
        );
    }
    access
}

async fn open_production_github_provider_access(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    state: &ProjectOpenDependentOwnerState,
) -> std::result::Result<ProductionGitHubProviderAccessV1, ProjectDeliveryProviderMountGateV1> {
    let blocking_invocation = invocation.clone();
    let blocking_root = project_root.to_path_buf();
    let profile_id = state.session_db.binding().shard_id.profile_id.clone();
    let (owner, repository, credential) =
        tracedecay_runtime_core::native_runtime::spawn_owned_blocking(move || {
            resolve_github_repository_read_credential(
                &blocking_invocation,
                &blocking_root,
                &profile_id,
            )
        })
        .await
        .unwrap_or_else(|error| {
            tracing::warn!(
                event = "github_provider_access",
                outcome = "unavailable",
                project = %project_root.display(),
                reason = %error,
                "GitHub read credential resolution did not finish"
            );
            Err(ProjectDeliveryProviderMountGateV1::GitHubSourceAccessUnavailable)
        })?;
    let configuration = OwnedGlobalDbConfigurationControlStore::from_registered_project_runtime_db(
        state.session_db.clone(),
    );
    let Some(configured_source_access) = ConfiguredGitHubSourceAccessAuthorityV1::new(
        configuration,
        state.scope.clone(),
        &owner,
        &repository,
    ) else {
        return Err(ProjectDeliveryProviderMountGateV1::GitHubSourceAccessUnavailable);
    };
    let configured_source_access = Arc::new(configured_source_access);
    let source_access: Arc<dyn GitHubSourceAccessAuthorityV1> = configured_source_access.clone();
    let ci_source_access: Arc<dyn CiSourceAccessAuthorityV1> = configured_source_access;
    let target = GitHubCiRepositoryTargetV1 {
        owner: owner.clone(),
        repository: repository.clone(),
    };
    Ok(ProductionGitHubProviderAccessV1 {
        owner,
        repository,
        credential,
        source_access,
        ci_source_access,
        target,
        http: GitHubHttpReadConfigV1::default(),
    })
}

/// Resolves `origin`'s GitHub repository and the credential that reads it.
///
/// Blocking: the remote lookup may spawn `git`, and the public-repository
/// fallback probes `gh` and the git credential helper, each for seconds.
/// It also mounts the credential authority process-wide, so the open owns it
/// and is not drained until it returns.
fn resolve_github_repository_read_credential(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    profile_id: &tracedecay_domain::UserProfileId,
) -> std::result::Result<
    (String, String, GitHubReadOnlyCredentialV1),
    ProjectDeliveryProviderMountGateV1,
> {
    let Some(remote_url) = tracedecay_runtime_core::git::git_remote_url(project_root) else {
        return Err(ProjectDeliveryProviderMountGateV1::NoGitRemote);
    };
    let Some((owner, repository)) = github_repository_from_remote_v1(&remote_url) else {
        return Err(ProjectDeliveryProviderMountGateV1::NoGitRemote);
    };
    let credential = match invocation.mount_github_read_only_credential_authority_for_project(
        profile_id,
        &owner,
        &repository,
    ) {
        // A repository the profile does not name is read as the `origin`
        // project-open bound: with the local GitHub login when there is one,
        // anonymously otherwise.
        ProfileGitHubReadOnlyCredentialMountOutcomeV1::Public
        | ProfileGitHubReadOnlyCredentialMountOutcomeV1::NotConfigured => {
            public_repository_read_credential_v1(&owner, &repository)
        }
        ProfileGitHubReadOnlyCredentialMountOutcomeV1::Rejected => {
            return Err(ProjectDeliveryProviderMountGateV1::GitHubAccessRefused);
        }
        ProfileGitHubReadOnlyCredentialMountOutcomeV1::Mounted => {
            match resolve_registered_github_read_only_credential_v1(&owner, &repository) {
                RegisteredGitHubReadOnlyCredentialV1::Verified(credential) => credential,
                RegisteredGitHubReadOnlyCredentialV1::Missing
                | RegisteredGitHubReadOnlyCredentialV1::Rejected => {
                    return Err(ProjectDeliveryProviderMountGateV1::GitHubAccessRefused);
                }
            }
        }
    };
    Ok((owner, repository, credential))
}

async fn resolve_production_github_provider_config(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    state: &ProjectOpenDependentOwnerState,
    feedback_scope: &FeedbackScopeV1,
) -> std::result::Result<ProductionGitHubProviderConfigV1, ProjectDeliveryProviderMountGateV1> {
    let ProductionGitHubProviderAccessV1 {
        owner,
        repository,
        credential,
        source_access,
        ci_source_access,
        target,
        http,
    } = resolve_production_github_provider_access(invocation, project_root, state).await?;
    let ci = if credential.permits(GitHubReadPermissionV1::Actions)
        && credential.permits(GitHubReadPermissionV1::Checks)
    {
        production_ci_provider_config(&target, &credential, &http, ci_source_access)
    } else {
        None
    };
    let stack_observability =
        resolve_github_stack_observability(invocation, project_root, state, &owner, &repository)
            .await;
    let discovery = discover_production_pull_request(
        project_root,
        state,
        feedback_scope,
        source_access.as_ref(),
        &owner,
        &repository,
        &credential,
    )
    .await;
    // The review owner joins the registration project open mounted. Without
    // that registration no provider read is authorized and no observation may
    // be published, so the lane stays unmounted rather than reconstructing a
    // second scope authority.
    let github = match (discovery, state.stack_scope.clone()) {
        (Some(GitHubExactCommitDiscoveryOutcomeV1::Found(pull)), Some(stack_scope)) => {
            let target = pull.target.clone();
            resolve_production_github_identity(project_root, feedback_scope, &target, pull).map(
                |identity| GitHubReviewRuntimeOwnerConfigV1 {
                    database: state.database.clone(),
                    resolved_scope: state.scope.clone(),
                    feedback_scope: feedback_scope.clone(),
                    target,
                    credential,
                    http: GitHubHttpReadConfigV1::default(),
                    identity,
                    stack_coordinator: invocation.github_stack_coordinator(),
                    stack_scope,
                    stack_anchor_db: state.session_db.clone(),
                    stack_observability,
                },
            )
        }
        _ => None,
    };
    Ok(ProductionGitHubProviderConfigV1 {
        github,
        github_source_access: source_access,
        ci,
    })
}

/// Resolves the pull request whose head is this checkout's branch at its exact
/// commit, and records why when none is admitted. `None` means discovery was
/// not attempted: GitHub source access is not granted for this scope.
async fn discover_production_pull_request(
    project_root: &Path,
    state: &ProjectOpenDependentOwnerState,
    feedback_scope: &FeedbackScopeV1,
    source_access: &dyn GitHubSourceAccessAuthorityV1,
    owner: &str,
    repository: &str,
    credential: &GitHubReadOnlyCredentialV1,
) -> Option<GitHubExactCommitDiscoveryOutcomeV1> {
    let authorization_context =
        github_discovery_authorization_context(&state.access, feedback_scope);
    let discovery_request = github_discovery_source_access_request(feedback_scope);
    let source_access_lifecycle = match authorization_context
        .as_ref()
        .zip(discovery_request.as_ref())
    {
        Some((context, request)) => source_access.authorize(context, request).await,
        None => GitHubProviderLifecycleV1::Denied,
    };
    let head_ref_name = feedback_scope.branch_ref.strip_prefix("refs/heads/");
    let discovery = match (source_access_lifecycle, head_ref_name) {
        (GitHubProviderLifecycleV1::Ready, Some(head_ref_name)) => {
            let owner = owner.to_owned();
            let repository = repository.to_owned();
            let head_ref_name = head_ref_name.to_owned();
            let head_commit_id = feedback_scope.head_commit_id.clone();
            let credential = credential.clone();
            let control =
                GitHubDiscoveryControlV1::bounded(Instant::now() + Duration::from_secs(15));
            let blocking_control = control.clone();
            tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
                discover_exact_commit_pull_request_v1(
                    &owner,
                    &repository,
                    &head_ref_name,
                    &head_commit_id,
                    &GitHubHttpReadConfigV1::default(),
                    &credential,
                    &blocking_control,
                )
            })
            .await
            .ok()
        }
        _ => None,
    };
    let source = GitHubSourceStatusV1::observed(owner, repository, credential, discovery.as_ref());
    tracing::info!(
        event = "github_source",
        state = ?source.state,
        repository = %source.repository,
        project = %project_root.display(),
    );
    record_github_source_reading_v1(project_root, GitHubSourceReadingV1::Observed(source));
    match &discovery {
        Some(GitHubExactCommitDiscoveryOutcomeV1::Found(pull)) => tracing::info!(
            event = "github_pull_request_discovery",
            outcome = "found",
            project = %project_root.display(),
            pull_request = pull.target.pull_request_number,
            head_repository = %format!("{}/{}", pull.head_repository_owner, pull.head_repository_name),
        ),
        Some(outcome) => tracing::info!(
            event = "github_pull_request_discovery",
            outcome = ?outcome,
            project = %project_root.display(),
        ),
        None => tracing::info!(
            event = "github_pull_request_discovery",
            outcome = "not_attempted",
            source_access = ?source_access_lifecycle,
            project = %project_root.display(),
        ),
    }
    discovery
}

/// Mounts the canonical Observatory lane for GitHub stack observations.
/// Telemetry mounting failure is logged and yields `None`, the review
/// refresh owner keeps its product path either way.
async fn resolve_github_stack_observability(
    invocation: &DaemonInvocationState,
    project_root: &Path,
    state: &ProjectOpenDependentOwnerState,
    github_owner: &str,
    github_repository: &str,
) -> Option<tracedecay_application::advisory::GitHubStackObservabilityV1> {
    let unavailable = |reason: &str, detail: String| {
        tracing::warn!(
            event = "github_stack_observability_mount",
            outcome = "unavailable",
            reason,
            detail,
            project = %project_root.display(),
            "GitHub stack observability lane is not mounted"
        );
    };
    let review_policy =
        match tracedecay_configuration::config::git_review::resolved_git_review_policy(
            &state.scout_configuration.snapshot,
        ) {
            Ok(policy) => policy.clone(),
            Err(error) => {
                unavailable("git_review_policy", format!("{error:?}"));
                return None;
            }
        };
    let probe_owner = match tracedecay_application::observability::GitHubStackProbeOwnerV1::mount(
        state.scope.clone(),
        review_policy,
        github_owner,
        github_repository,
    ) {
        Ok(probe_owner) => probe_owner,
        Err(error) => {
            unavailable("probe_owner", format!("{error:?}"));
            return None;
        }
    };
    let Some(producer) = invocation
        .service
        .observability_producer(Some(project_root))
        .await
    else {
        unavailable("producer_unmounted", String::new());
        return None;
    };
    Some(
        tracedecay_application::advisory::GitHubStackObservabilityV1 {
            probe_owner,
            producer,
            observation_db: state.session_db.clone(),
        },
    )
}

/// Assembles the CI provider config for a credential that already proved
/// Actions and Checks read permissions. `None` covers only the statically
/// impossible identity-constant failures, never a permission decision.
fn production_ci_provider_config(
    target: &GitHubCiRepositoryTargetV1,
    credential: &GitHubReadOnlyCredentialV1,
    http: &GitHubHttpReadConfigV1,
    source_access: Arc<dyn CiSourceAccessAuthorityV1>,
) -> Option<ProductionCiProviderConfigV1> {
    Some(ProductionCiProviderConfigV1 {
        provider: ProviderId::new("provider.github-actions").ok()?,
        parser: CiFailureParserIdentityV1 {
            parser_id: "parser.github-actions.v1".to_owned(),
            parser_version: "1".to_owned(),
        },
        target: target.clone(),
        credential: credential.clone(),
        http: http.clone(),
        source_access,
    })
}

fn github_discovery_source_access_request(
    feedback_scope: &FeedbackScopeV1,
) -> Option<GitHubReviewReadRequestV1> {
    Some(GitHubReviewReadRequestV1 {
        operation: GitHubReviewReadOperationV1::GraphQlQueryPullRequestReviewThreads,
        scope: feedback_scope.clone(),
        pull_request_id: GitHubPullRequestIdV1::new(format!(
            "discovery.commit.{}",
            feedback_scope.head_commit_id.as_str()
        ))
        .ok()?,
    })
}

fn github_discovery_authorization_context(
    access: &tracedecay_application::source_authorization::ProjectSourceAccessSnapshot,
    feedback_scope: &FeedbackScopeV1,
) -> Option<RequestContext> {
    let observed_at = now_micros();
    if feedback_scope.validate().is_err()
        || access.scope.project_id != feedback_scope.project_id
        || access.scope.repository_id != feedback_scope.repository_id
        || access.scope.worktree_id != feedback_scope.worktree_id
        || access
            .scope
            .reference
            .as_ref()
            .map(tracedecay_domain::RefId::as_str)
            != Some(feedback_scope.branch_ref.as_str())
        || observed_at >= access.grant_expires_at
    {
        return None;
    }
    let capability = tracedecay_tool_catalog::CapabilityId::new(
        GITHUB_REVIEW_INGEST_CAPABILITY_ID_V1.to_owned(),
    )
    .ok()?;
    let use_case =
        tracedecay_tool_catalog::UseCaseId::new(GITHUB_REVIEW_INGEST_USE_CASE_ID_V1.to_owned())
            .ok()?;
    if !access.effective_capabilities.contains(&capability) {
        return None;
    }
    let grant_digest = canonical_sha256(&(
        "tracedecay.project-open.github-discovery-grant.v1",
        &access.scope,
        &access.requester,
        &access.configuration_digest,
        &feedback_scope.head_commit_id,
        observed_at,
        access.grant_expires_at,
    ))
    .ok()?;
    let grant = CapabilityGrantSnapshot::new(
        CapabilityGrantId::new(format!(
            "grant.tracedecay-daemon.project-open.github-discovery.{}",
            grant_digest.as_str().trim_start_matches("sha256:")
        ))
        .ok()?,
        POLICY_REVISION_V1,
        grant_digest,
        access.requester.clone(),
        observed_at,
        access.grant_expires_at,
        access.scope.clone(),
        std::collections::BTreeSet::from([capability]),
        std::collections::BTreeSet::from([use_case]),
        DisclosureClass::Evidence,
    )
    .ok()?;
    let request_id = tracedecay_contracts::request_identity::mint_global_request_id(
        tracedecay_contracts::request_identity::GlobalRequestSurface::ProjectOpenGithubDiscovery,
    )
    .ok()?;
    RequestContext::new(
        access.requester.clone(),
        access.scope.clone(),
        grant,
        request_id.clone(),
        Deadline::new(access.grant_expires_at).ok()?,
        CancellationContext::active(format!("cancel.{}", request_id.as_str())).ok()?,
    )
    .ok()
}

fn resolve_production_github_identity(
    project_root: &Path,
    feedback_scope: &FeedbackScopeV1,
    target: &GitHubRepositoryTargetV1,
    pull: tracedecay_application::advisory::github_runtime::GitHubExactCommitPullRequestV1,
) -> Option<GitHubReviewProviderIdentityV1> {
    let base = pull.base_commit_id;
    let head = pull.head_commit_id;
    if pull.target != *target || head != feedback_scope.head_commit_id {
        return None;
    }
    let git = tracedecay_runtime_core::git::try_git_program().ok()?;
    let merge_base = Command::new(git)
        .args([
            "-C",
            &project_root.to_string_lossy(),
            "merge-base",
            base.as_str(),
            head.as_str(),
        ])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|value| value.trim().to_owned())
        .filter(|value| {
            matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
        })?;
    let identity = GitHubReviewProviderIdentityV1 {
        provider: ProviderId::new("provider.github").ok()?,
        repository_owner: target.owner.clone(),
        repository_name: target.repository.clone(),
        pull_request_number: target.pull_request_number,
        base_commit_id: base,
        head_commit_id: head,
        merge_base_commit_id: CommitId::new(merge_base).ok()?,
    };
    identity.validate().then_some(identity)
}
