//! Concrete one-shot feedback-cycle composition over existing authorities.

use std::future::Future;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Instant;

use crate::diagnostics_publication::{CodeIndexPublicationIdentityPortV1, code_index_logical_path};
use thiserror::Error;
use tracedecay_code_index::graph_projection::CodeGraphInteractiveReader;
use tracedecay_contracts::diagnostics::{
    DiagnosticProviderIdentity, DiagnosticProviderIdentityParts,
    FeedbackDiagnosticProviderAdmissionV1, ProviderDocumentIdentity, ProviderFreshness,
    ProviderSourceIdentity,
};
use tracedecay_contracts::feedback::observations::{
    FeedbackDeliveryRouteV1, FeedbackLspMethodClassV1, FeedbackLspStateV1, FeedbackOperationV1,
    FeedbackOutcomeV1, FeedbackSourceEventV1,
};
use tracedecay_contracts::feedback::{
    FeedbackCycleAdvisoryV1, FeedbackCycleExecutionRequest, FeedbackCycleExecutionResult,
    FeedbackCycleService, FeedbackDiagnosticsReadRequestV1, FeedbackExpandRequestV1,
    FeedbackImpactPort, FeedbackImpactPortOutcome, FeedbackImpactRequest, FeedbackObservationPort,
    FeedbackPortFuture, FeedbackRuntimeStatePort, GenerationBoundFeedbackDiagnosticsAdapter,
};
use tracedecay_contracts::retrieval::{
    AffectedTestsRequest, AffectedTestsResult, AffectedTestsRetrievalPort, AnchorExpandRequest,
    PageRequest, ResultProjection, RetrievalOrder, RetrievalPortContext, RetrievalPortOutcome,
    RetrievalRequestMeta,
};
use tracedecay_contracts::{
    ApplicationContractError, ApplicationOperation, CoverageCompleteness, FreshnessState,
    RequestAdmission, RequestContext,
};
use tracedecay_domain::feedback::{
    FeedbackDurabilityV1, FeedbackFindingId, FeedbackFindingV1, FeedbackImpactStateV1,
    FeedbackImpactV1, FeedbackTriggerV1,
};
use tracedecay_domain::{
    ContentDigest, FileOccurrenceId, RelationEdgeKindV1, RetrievalAnchorId, SymbolOccurrenceId,
    UtcMicros, canonical_sha256,
};
use tracedecay_graph_query::{
    CodeGraphProjectionReadPort, CodeGraphReadError, CodeGraphReadRequest, map_projection_error,
    request_graph_cancellation,
};
use tracedecay_lsp::{
    DiagnosticTrigger, FeedbackCycleRequest, FeedbackCycleRuntimePort, LspRuntimeFailure,
    LspRuntimeFuture,
};
use tracedecay_runtime_core::db::Database;

use super::concrete::{
    FeedbackRuntime, FeedbackRuntimeError, ProjectFeedbackRouteAuthorization, ProjectFeedbackStore,
};
use super::diagnostics::DiagnosticStoreFeedbackProvider;
use super::observations::FeedbackObservationEmitterV1;
use crate::diagnostics_store::DiagnosticsStore;

const FEEDBACK_IMPACT_DEPTH_V1: u32 = 3;
const FEEDBACK_IMPACT_MAX_SYMBOLS_V1: usize = 1_000;
const FEEDBACK_IMPACT_MAX_RELATIONS_PER_HOP_V1: usize = 10_000;

/// Resolves one LSP request; the caller owns identity, cancellation, and budget.
pub type FeedbackCycleLspInput = Arc<
    dyn Fn(
            FeedbackCycleRequest,
        ) -> LspRuntimeFuture<Result<FeedbackCycleInvocation, LspRuntimeFailure>>
        + Send
        + Sync,
>;

/// Complete input for exactly one canonical feedback-cycle invocation.
#[derive(Clone)]
pub struct FeedbackCycleInvocation {
    pub context: RequestContext,
    pub request: FeedbackCycleExecutionRequest,
}

impl FeedbackCycleInvocation {
    pub fn new(
        context: RequestContext,
        request: FeedbackCycleExecutionRequest,
    ) -> Result<Self, FeedbackCycleRuntimeError> {
        let invocation = Self { context, request };
        invocation.validate()?;
        Ok(invocation)
    }

    pub fn validate(&self) -> Result<(), FeedbackCycleRuntimeError> {
        self.context.validate()?;
        self.request.validate()?;
        if !matches!(
            self.request.input.request.trigger,
            FeedbackTriggerV1::PostEditHook
                | FeedbackTriggerV1::DocumentSave
                | FeedbackTriggerV1::ExplicitDiagnostics
                | FeedbackTriggerV1::AgentStopGate
        ) {
            return Err(FeedbackCycleRuntimeError::UnsupportedTrigger);
        }
        Ok(())
    }
}

/// Short-lived handles that re-enter the authoritative feedback read owner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FeedbackFindingHandlesV1 {
    pub finding_id: FeedbackFindingId,
    pub retrieval_anchor_id: Option<RetrievalAnchorId>,
    pub get_handle: String,
    pub expansion_handle: Option<String>,
}

/// Short-lived handles for reads over the committed cycle publication. Both
/// resolve until `expires_at`, the expiry recorded with each minted handle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FeedbackCycleReadHandlesV1 {
    pub diagnostics_handle: String,
    pub list_handle: String,
    pub expires_at: UtcMicros,
}

/// Transport-neutral result retaining reference-only evidence and read handles.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanonicalFeedbackResultV1 {
    pub execution: FeedbackCycleExecutionResult,
    pub read_handles: Option<FeedbackCycleReadHandlesV1>,
    pub finding_handles: Vec<FeedbackFindingHandlesV1>,
}

impl CanonicalFeedbackResultV1 {
    fn new(
        execution: FeedbackCycleExecutionResult,
        read_handles: Option<FeedbackCycleReadHandlesV1>,
        finding_handles: Vec<FeedbackFindingHandlesV1>,
    ) -> Result<Self, ApplicationContractError> {
        let result = Self {
            execution,
            read_handles,
            finding_handles,
        };
        result.validate()?;
        Ok(result)
    }

    pub fn validate(&self) -> Result<(), ApplicationContractError> {
        self.execution.cycle.validate()?;
        if let Some(publication) = &self.execution.publication {
            publication.validate()?;
            if publication.result != self.execution.cycle
                || self.execution.dedupe_key.as_ref() != Some(&publication.dedupe_key)
                || self.execution.authority.as_ref() != Some(&publication.authority)
            {
                return Err(ApplicationContractError::Inconsistent {
                    field: "canonical feedback publication",
                });
            }
        }
        let durable = self.execution.cycle.durability == FeedbackDurabilityV1::Durable;
        if !durable
            && (self.execution.dedupe_key.is_some()
                || self.execution.authority.is_some()
                || self.execution.publication.is_some()
                || self.read_handles.is_some()
                || !self.finding_handles.is_empty())
        {
            return Err(ApplicationContractError::Inconsistent {
                field: "overlay feedback durable output",
            });
        }
        if self.execution.publication.is_none()
            && (self.read_handles.is_some() || !self.finding_handles.is_empty())
        {
            return Err(ApplicationContractError::Inconsistent {
                field: "unpublished feedback read handles",
            });
        }
        if self.execution.publication.is_some()
            && self.read_handles.as_ref().is_none_or(|handles| {
                handles.diagnostics_handle.is_empty() || handles.list_handle.is_empty()
            })
        {
            return Err(ApplicationContractError::Inconsistent {
                field: "feedback cycle read handles",
            });
        }
        if self.execution.publication.is_some()
            && (self.finding_handles.len() != self.execution.cycle.findings.len()
                || self
                    .finding_handles
                    .iter()
                    .zip(&self.execution.cycle.findings)
                    .any(|(handles, finding)| {
                        handles.finding_id != finding.finding_id
                            || handles.retrieval_anchor_id != finding.retrieval_anchor_id
                            || handles.get_handle.is_empty()
                            || handles.expansion_handle.is_some()
                                != finding.retrieval_anchor_id.is_some()
                    }))
        {
            return Err(ApplicationContractError::Inconsistent {
                field: "feedback expansion handles",
            });
        }
        Ok(())
    }
}

impl Deref for CanonicalFeedbackResultV1 {
    type Target = FeedbackCycleExecutionResult;

    fn deref(&self) -> &Self::Target {
        &self.execution
    }
}

#[derive(Debug, Error)]
pub enum FeedbackCycleRuntimeError {
    #[error("feedback cycle contract is invalid")]
    Contract(#[from] ApplicationContractError),
    #[error("feedback cycle runtime failed")]
    Runtime(#[from] FeedbackRuntimeError),
    #[error("feedback cycle requires at least one managed diagnostic provider")]
    NoManagedDiagnosticProviders,
    #[error("feedback cycle request provider identities differ from its admission set")]
    ProviderSetMismatch,
    #[error("feedback cycle trigger is not supported by the feedback cycle runtime")]
    UnsupportedTrigger,
}

impl FeedbackCycleRuntimeError {
    pub fn lsp_failure_class(&self) -> &'static str {
        match self {
            Self::Contract(_) => "feedback-cycle-contract",
            Self::Runtime(_) => "feedback-cycle-runtime",
            Self::NoManagedDiagnosticProviders => "feedback-cycle-provider-missing",
            Self::ProviderSetMismatch => "feedback-cycle-provider-mismatch",
            Self::UnsupportedTrigger => "feedback-cycle-trigger-unsupported",
        }
    }
}

type ProductionFeedbackCycleService = FeedbackCycleService<
    Arc<dyn FeedbackRuntimeStatePort + Send + Sync>,
    GenerationBoundFeedbackDiagnosticsAdapter<
        DiagnosticStoreFeedbackProvider<DiagnosticsStore<'static>>,
    >,
    DirectFeedbackImpactAdapter,
    ProjectFeedbackStore,
    Arc<dyn FeedbackObservationPort + Send + Sync>,
    ProjectFeedbackRouteAuthorization,
>;

/// Concrete runtime whose durable service alone publishes terminal results.
#[derive(Clone)]
pub struct FeedbackCycleRuntime {
    feedback: Arc<FeedbackRuntime>,
    publications: ProjectFeedbackStore,
    service: Arc<ProductionFeedbackCycleService>,
    lsp_input: FeedbackCycleLspInput,
    publication_selector: Arc<DiagnosticStoreFeedbackProvider<DiagnosticsStore<'static>>>,
    provider_admissions: Vec<FeedbackDiagnosticProviderAdmissionV1>,
    source_observations: Arc<dyn FeedbackObservationEmitterV1 + Send + Sync>,
}

/// Opens one cycle owner from already-open graph, test, and feedback authorities.
#[allow(clippy::too_many_arguments)]
#[tracing::instrument(name = "usecases.feedback.open_cycle", level = "trace", skip_all)]
pub fn open_feedback_cycle_runtime(
    database: Database,
    feedback: Arc<FeedbackRuntime>,
    runtime_state: Arc<dyn FeedbackRuntimeStatePort + Send + Sync>,
    provider_admissions: Vec<FeedbackDiagnosticProviderAdmissionV1>,
    project_root: PathBuf,
    code_graph: Arc<dyn CodeGraphProjectionReadPort>,
    affected_tests: Arc<dyn AffectedTestsRetrievalPort + Send + Sync>,
    observations: Arc<dyn FeedbackObservationPort + Send + Sync>,
    operation: ApplicationOperation,
    graph_operation: ApplicationOperation,
    tests_operation: ApplicationOperation,
    lsp_input: FeedbackCycleLspInput,
    code_index_identity: Option<Arc<dyn CodeIndexPublicationIdentityPortV1>>,
) -> Result<Arc<FeedbackCycleRuntime>, FeedbackCycleRuntimeError> {
    if provider_admissions.is_empty() {
        return Err(FeedbackCycleRuntimeError::NoManagedDiagnosticProviders);
    }

    let publications = feedback.publication_store();
    let source_observations = feedback.source_observation_port();
    let publication_selector = Arc::new(DiagnosticStoreFeedbackProvider::new(
        DiagnosticsStore::new(database.clone()),
    ));
    let diagnostics = GenerationBoundFeedbackDiagnosticsAdapter::new(
        DiagnosticStoreFeedbackProvider::new(DiagnosticsStore::new(database)),
        provider_admissions.clone(),
    )?;
    let source_lsp_input = lsp_input;
    let lsp_publication_selector = Arc::clone(&publication_selector);
    let lsp_input: FeedbackCycleLspInput = Arc::new(move |request| {
        let source_lsp_input = Arc::clone(&source_lsp_input);
        let publication_selector = Arc::clone(&lsp_publication_selector);
        Box::pin(async move {
            let mut invocation = source_lsp_input(request).await?;
            let selected = publication_selector
                .current_publication_providers(
                    &invocation.request.providers,
                    &invocation.request.input,
                )
                .await
                .map_err(|()| LspRuntimeFailure::new("feedback-diagnostic-publication-read"))?;
            if !selected.is_empty() {
                invocation.request.providers = selected;
                invocation
                    .validate()
                    .map_err(|_| LspRuntimeFailure::new("feedback-provider-selection"))?;
            }
            Ok(invocation)
        })
    });
    let route_authorization = feedback.route_authorization();
    let impact = DirectFeedbackImpactAdapter::new(
        project_root,
        code_graph,
        affected_tests,
        route_authorization.clone(),
        graph_operation,
        tests_operation,
        code_index_identity,
    );
    let service = FeedbackCycleService::new(
        runtime_state,
        diagnostics,
        impact,
        publications.clone(),
        observations,
        route_authorization,
        operation,
    );

    Ok(Arc::new(FeedbackCycleRuntime {
        feedback,
        publications,
        service: Arc::new(service),
        lsp_input,
        publication_selector,
        provider_admissions,
        source_observations,
    }))
}

impl FeedbackCycleRuntime {
    pub fn feedback_runtime(&self) -> Arc<FeedbackRuntime> {
        Arc::clone(&self.feedback)
    }

    /// The same durable store used by the publication and completed-dedupe port.
    pub fn publication_store(&self) -> ProjectFeedbackStore {
        self.publications.clone()
    }

    pub fn source_observation_port(&self) -> Arc<dyn FeedbackObservationEmitterV1 + Send + Sync> {
        Arc::clone(&self.source_observations)
    }

    /// The request builder selected with this runtime's admitted providers.
    /// Its document identity is resolved per invocation, while analyzer,
    /// configuration, and policy admission remain the immutable runtime pin.
    pub fn lsp_input(&self) -> FeedbackCycleLspInput {
        Arc::clone(&self.lsp_input)
    }

    /// Runs exactly one bounded feedback cycle and returns its terminal,
    /// canonical result. It never schedules retries or follow-up work.
    #[tracing::instrument(name = "usecases.feedback.run_once", level = "trace", skip_all)]
    pub async fn run_once(
        &self,
        invocation: FeedbackCycleInvocation,
    ) -> Result<CanonicalFeedbackResultV1, FeedbackCycleRuntimeError> {
        invocation.validate()?;
        let admitted: Pin<Box<dyn Future<Output = bool> + Send + '_>> =
            Box::pin(self.admits_current_provider_set(&invocation.request));
        if !admitted.await || !self.admits_provider_set(&invocation.request.providers) {
            return Err(FeedbackCycleRuntimeError::ProviderSetMismatch);
        }
        let FeedbackCycleInvocation { context, request } = invocation;
        let requested_durability = request.input.request.durability();
        let execution: Pin<
            Box<
                dyn Future<
                        Output = Result<
                            tracedecay_contracts::feedback::FeedbackCycleExecutionResult,
                            tracedecay_contracts::ApplicationContractError,
                        >,
                    > + Send
                    + '_,
            >,
        > = Box::pin(self.service.execute(&context, request));
        let execution = execution.await?;
        compose_canonical_result(&self.feedback, execution, requested_durability).await
    }

    /// Runs one canonical feedback cycle with source-backed advisory findings.
    /// It reuses this runtime's authorization, diagnostics, impact, and single
    /// durable publication/dedupe path.
    #[tracing::instrument(
        name = "usecases.feedback.run_once_advisory",
        level = "trace",
        skip_all
    )]
    pub async fn run_once_with_advisory(
        &self,
        context: &RequestContext,
        request: FeedbackCycleExecutionRequest,
        advisory: FeedbackCycleAdvisoryV1,
    ) -> Result<CanonicalFeedbackResultV1, FeedbackCycleRuntimeError> {
        if !self.admits_current_provider_set(&request).await
            || !self.admits_provider_set(&request.providers)
        {
            return Err(ApplicationContractError::Inconsistent {
                field: "feedback cycle provider set",
            }
            .into());
        }
        let requested_durability = request.input.request.durability();
        let execution = self
            .service
            .execute_with_advisory(context, request, advisory)
            .await?;
        compose_canonical_result(&self.feedback, execution, requested_durability).await
    }

    fn admits_provider_set(&self, providers: &[DiagnosticProviderIdentity]) -> bool {
        !providers.is_empty()
            && !providers
                .iter()
                .enumerate()
                .any(|(index, identity)| providers[index.saturating_add(1)..].contains(identity))
            && providers.iter().all(|identity| {
                self.provider_admissions
                    .iter()
                    .filter(|admission| admission.admits_identity(identity))
                    .count()
                    == 1
            })
    }

    async fn admits_current_provider_set(&self, request: &FeedbackCycleExecutionRequest) -> bool {
        let Some(admitted) = self.providers_for_input(&request.input) else {
            let analyzer_admissions = self
                .provider_admissions
                .iter()
                .filter(|admission| {
                    matches!(
                        admission,
                        FeedbackDiagnosticProviderAdmissionV1::Analyzer(_)
                    )
                })
                .count();
            return matches!(
                request.input.request.content,
                tracedecay_domain::feedback::FeedbackContentIdentityV1::EphemeralOverlay { .. }
            ) && request.providers.len() == analyzer_admissions;
        };
        match self
            .publication_selector
            .current_publication_providers(&admitted, &request.input)
            .await
        {
            Ok(selected) if selected.is_empty() => admitted == request.providers,
            Ok(selected) => selected == request.providers,
            Err(()) => false,
        }
    }

    fn providers_for_input(
        &self,
        input: &tracedecay_domain::feedback::FeedbackEvaluationInputV1,
    ) -> Option<Vec<DiagnosticProviderIdentity>> {
        let tracedecay_domain::feedback::FeedbackContentIdentityV1::SavedContent {
            file_digest,
            ..
        } = &input.request.content
        else {
            return None;
        };
        let generation = input.target.generation_id.clone()?;
        let content_digest = ContentDigest::new(file_digest.as_str().to_owned()).ok()?;
        self.provider_admissions
            .iter()
            .map(|admission| {
                let provider = admission.identity();
                DiagnosticProviderIdentity::new(DiagnosticProviderIdentityParts {
                    scope: provider.scope.clone(),
                    source: ProviderSourceIdentity::CleanGeneration {
                        generation: generation.clone(),
                    },
                    document: ProviderDocumentIdentity {
                        file: input.target.file.clone(),
                        content_digest: content_digest.clone(),
                        document_version: None,
                    },
                    producer: provider.producer.clone(),
                    requested_capability: provider.requested_capability.clone(),
                    freshness: ProviderFreshness::current(),
                    coverage: provider.coverage.clone(),
                    provenance: provider.provenance.clone(),
                    configuration: provider.configuration.clone(),
                    policy: provider.policy.clone(),
                })
                .ok()
            })
            .collect()
    }
}

pub(crate) async fn compose_canonical_result(
    feedback: &FeedbackRuntime,
    execution: FeedbackCycleExecutionResult,
    requested_durability: FeedbackDurabilityV1,
) -> Result<CanonicalFeedbackResultV1, FeedbackCycleRuntimeError> {
    if execution.cycle.durability != requested_durability {
        return Err(ApplicationContractError::Inconsistent {
            field: "feedback result durability",
        }
        .into());
    }
    if execution.cycle.durability != FeedbackDurabilityV1::Durable
        || execution.publication.is_none()
    {
        return Ok(CanonicalFeedbackResultV1::new(execution, None, Vec::new())?);
    }

    let observed_at = execution.usage.completed_at;
    let read_handles = FeedbackCycleReadHandlesV1 {
        diagnostics_handle: feedback
            .mint_diagnostics(
                feedback_cycle_handle_request_id("diagnostics", &execution)?,
                FeedbackDiagnosticsReadRequestV1 {
                    head_commit_id: execution.cycle.scope.head_commit_id.clone(),
                },
                observed_at,
            )
            .await?,
        list_handle: feedback
            .mint_list(
                feedback_cycle_handle_request_id("list", &execution)?,
                Some(execution.cycle.scope.head_commit_id.clone()),
                execution
                    .publication
                    .as_ref()
                    .map(|publication| publication.input.target.file.clone()),
                100,
                observed_at,
            )
            .await?,
        expires_at: feedback.request_expiry_at(observed_at)?,
    };
    let mut finding_handles = Vec::with_capacity(execution.cycle.findings.len());
    for finding in &execution.cycle.findings {
        let get_handle = feedback
            .mint_get(
                feedback_handle_request_id("get", &execution, finding)?,
                finding.finding_id.clone(),
                observed_at,
            )
            .await?;
        let expansion_handle = if let Some(request) = feedback_expansion_request(finding)? {
            Some(
                feedback
                    .mint_expand(
                        feedback_handle_request_id("expand", &execution, finding)?,
                        request,
                        observed_at,
                    )
                    .await?,
            )
        } else {
            None
        };
        finding_handles.push(FeedbackFindingHandlesV1 {
            finding_id: finding.finding_id.clone(),
            retrieval_anchor_id: finding.retrieval_anchor_id.clone(),
            get_handle,
            expansion_handle,
        });
    }
    Ok(CanonicalFeedbackResultV1::new(
        execution,
        Some(read_handles),
        finding_handles,
    )?)
}

fn feedback_cycle_handle_request_id(
    operation: &'static str,
    execution: &FeedbackCycleExecutionResult,
) -> Result<String, ApplicationContractError> {
    let digest = canonical_sha256(&(
        "tracedecay.feedback.canonical-cycle-handle-request.v1",
        operation,
        &execution.cycle.result_id,
    ))?;
    Ok(format!("feedback.{operation}.{}", digest.as_str()))
}

fn feedback_handle_request_id(
    operation: &'static str,
    execution: &FeedbackCycleExecutionResult,
    finding: &FeedbackFindingV1,
) -> Result<String, ApplicationContractError> {
    let digest = canonical_sha256(&(
        "tracedecay.feedback.canonical-handle-request.v1",
        operation,
        &execution.cycle.result_id,
        &finding.finding_id,
    ))?;
    Ok(format!("feedback.{operation}.{}", digest.as_str()))
}

fn feedback_expansion_request(
    finding: &FeedbackFindingV1,
) -> Result<Option<FeedbackExpandRequestV1>, ApplicationContractError> {
    let Some(anchor) = finding.retrieval_anchor_id.clone() else {
        return Ok(None);
    };
    Ok(Some(FeedbackExpandRequestV1 {
        finding_id: finding.finding_id.clone(),
        expansion: AnchorExpandRequest {
            anchor,
            meta: RetrievalRequestMeta::current(
                PageRequest::first(100)?,
                ResultProjection::ReferencesOnly,
                RetrievalOrder::StableIdentity,
            ),
        },
    }))
}

impl FeedbackCycleRuntimePort for FeedbackCycleRuntime {
    fn execute(
        &self,
        request: FeedbackCycleRequest,
    ) -> LspRuntimeFuture<Result<(), LspRuntimeFailure>> {
        let runtime = self.clone();
        Box::pin(async move {
            let started_at = Instant::now();
            let trigger = request.trigger;
            let invocation = (runtime.lsp_input)(request).await?;
            if !lsp_trigger_matches_invocation(trigger, &invocation) {
                let duration_micros =
                    tracedecay_runtime_core::tracedecay::saturating_duration_micros(
                        started_at.elapsed(),
                    );
                runtime.source_observations.observe_source_event(
                    &invocation.request.input,
                    FeedbackSourceEventV1::ArgumentRejected {
                        operation: FeedbackOperationV1::LspSession,
                        outcome: FeedbackOutcomeV1::Rejected,
                    },
                );
                runtime.source_observations.observe_source_event(
                    &invocation.request.input,
                    lsp_method_state_event(
                        FeedbackLspStateV1::MethodRejected,
                        FeedbackOutcomeV1::Rejected,
                        0,
                        duration_micros,
                    ),
                );
                return Err(LspRuntimeFailure::new("feedback-cycle-trigger-mismatch"));
            }
            let input = invocation.request.input.clone();
            let admission_duration_micros =
                tracedecay_runtime_core::tracedecay::saturating_duration_micros(
                    started_at.elapsed(),
                );
            runtime.source_observations.observe_source_event(
                &input,
                lsp_method_state_event(
                    FeedbackLspStateV1::MethodAdmitted,
                    FeedbackOutcomeV1::Admitted,
                    1,
                    admission_duration_micros,
                ),
            );
            let result: Pin<
                Box<
                    dyn Future<
                            Output = Result<CanonicalFeedbackResultV1, FeedbackCycleRuntimeError>,
                        > + Send,
                >,
            > = Box::pin(runtime.run_once(invocation));
            let result = result.await;
            let duration_micros = tracedecay_runtime_core::tracedecay::saturating_duration_micros(
                started_at.elapsed(),
            );
            let outcome = if result.is_ok() {
                FeedbackOutcomeV1::Completed
            } else {
                FeedbackOutcomeV1::Failed
            };
            runtime.source_observations.observe_source_event(
                &input,
                lsp_method_state_event(
                    FeedbackLspStateV1::MethodCompleted,
                    outcome,
                    u32::from(result.is_ok()),
                    duration_micros,
                ),
            );
            runtime.source_observations.observe_source_event(
                &input,
                FeedbackSourceEventV1::Delivery {
                    operation: FeedbackOperationV1::FeedbackCycle,
                    route: FeedbackDeliveryRouteV1::Lsp,
                    outcome,
                    item_count: u32::from(result.is_ok()),
                    duration_micros: Some(duration_micros),
                },
            );
            result
                .map(|_| ())
                .map_err(|error| LspRuntimeFailure::new(error.lsp_failure_class()))
        })
    }
}

struct DirectFeedbackImpactAdapter {
    project_root: PathBuf,
    code_graph: Arc<dyn CodeGraphProjectionReadPort>,
    tests: Arc<dyn AffectedTestsRetrievalPort + Send + Sync>,
    authorization: ProjectFeedbackRouteAuthorization,
    graph_operation: ApplicationOperation,
    tests_operation: ApplicationOperation,
    /// The code-index generation authority, the single mint for
    /// `file.daemon.<digest>` file identity. Absent for runtimes opened outside
    /// the daemon, where the adapter reports no affected files rather than
    /// minting raw-path identities the rest of the system cannot match.
    code_index_identity: Option<Arc<dyn CodeIndexPublicationIdentityPortV1>>,
}

impl DirectFeedbackImpactAdapter {
    fn new(
        project_root: PathBuf,
        code_graph: Arc<dyn CodeGraphProjectionReadPort>,
        tests: Arc<dyn AffectedTestsRetrievalPort + Send + Sync>,
        authorization: ProjectFeedbackRouteAuthorization,
        graph_operation: ApplicationOperation,
        tests_operation: ApplicationOperation,
        code_index_identity: Option<Arc<dyn CodeIndexPublicationIdentityPortV1>>,
    ) -> Self {
        Self {
            project_root,
            code_graph,
            tests,
            authorization,
            graph_operation,
            tests_operation,
            code_index_identity,
        }
    }

    async fn resolved_affected_files(
        &self,
        generation: &tracedecay_domain::CodeGenerationId,
        file_paths: &[String],
    ) -> ResolvedAffectedFiles {
        resolve_affected_files_for_published_generation(
            self.code_index_identity.as_deref(),
            &self.project_root,
            generation,
            file_paths,
        )
        .await
    }
}

async fn resolve_affected_files_for_published_generation(
    resolver: Option<&dyn CodeIndexPublicationIdentityPortV1>,
    root: &Path,
    generation: &tracedecay_domain::CodeGenerationId,
    file_paths: &[String],
) -> ResolvedAffectedFiles {
    let Some(resolver) = resolver else {
        return ResolvedAffectedFiles::IdentityUnavailable;
    };
    let Some(identity) = resolver.resolve(root.to_path_buf()).await else {
        return ResolvedAffectedFiles::IdentityUnavailable;
    };
    if identity.generation_id() != generation {
        return ResolvedAffectedFiles::GenerationMismatch;
    }
    let mut resolved_every_path = true;
    let mut files = Vec::with_capacity(file_paths.len());
    for path in file_paths {
        let file = code_index_logical_path(root, path)
            .and_then(|logical| identity.file(&logical).map(|(file, _)| file.clone()));
        match file {
            Some(file) => files.push(file),
            None => resolved_every_path = false,
        }
    }
    files.sort();
    files.dedup();
    if resolved_every_path {
        ResolvedAffectedFiles::Complete(files)
    } else {
        ResolvedAffectedFiles::Partial(files)
    }
}

enum ResolvedAffectedFiles {
    Complete(Vec<FileOccurrenceId>),
    Partial(Vec<FileOccurrenceId>),
    IdentityUnavailable,
    GenerationMismatch,
}

fn graph_read_failure(error: CodeGraphReadError) -> FeedbackImpactPortOutcome {
    match error {
        CodeGraphReadError::Cancelled => FeedbackImpactPortOutcome::Cancelled,
        CodeGraphReadError::TimedOut => FeedbackImpactPortOutcome::TimedOut,
        CodeGraphReadError::Stale { .. } => FeedbackImpactPortOutcome::Stale,
        CodeGraphReadError::MissingRegistry
        | CodeGraphReadError::Unavailable { .. }
        | CodeGraphReadError::Rewarming { .. }
        | CodeGraphReadError::Refused { .. }
        | CodeGraphReadError::ResetRequired { .. }
        | CodeGraphReadError::BudgetExhausted { .. }
        | CodeGraphReadError::Denied
        | CodeGraphReadError::InvalidRequest { .. }
        | CodeGraphReadError::Corrupt { .. }
        | CodeGraphReadError::Parked { .. } => FeedbackImpactPortOutcome::Unavailable,
    }
}

struct VerifiedImpactEvidenceV1 {
    seed_symbols: Vec<SymbolOccurrenceId>,
    file_paths: Vec<String>,
    affected_callers: Vec<SymbolOccurrenceId>,
    complete: bool,
}

#[tracing::instrument(name = "usecases.feedback.impact_evidence", level = "trace", skip_all)]
fn read_verified_impact_evidence_v1(
    reader: &CodeGraphInteractiveReader,
    file: &FileOccurrenceId,
    symbol: Option<&SymbolOccurrenceId>,
    cancellation: Arc<dyn tracedecay_graph_db::GraphCancellation>,
) -> Result<Option<VerifiedImpactEvidenceV1>, CodeGraphReadError> {
    let (mut seeds, seeds_complete) = if let Some(symbol) = symbol {
        let Some(seed) = reader
            .symbol_summary(symbol, Arc::clone(&cancellation))
            .map_err(map_projection_error)?
        else {
            return Ok(None);
        };
        if seed.binding.as_ref().map(|binding| &binding.file) != Some(file) {
            return Ok(None);
        }
        (vec![seed], true)
    } else {
        let mut seeds = reader
            .symbols_in_file(
                file,
                FEEDBACK_IMPACT_MAX_SYMBOLS_V1.saturating_add(1),
                Arc::clone(&cancellation),
            )
            .map_err(map_projection_error)?;
        if seeds.is_empty() {
            return Ok(None);
        }
        let complete = seeds.len() <= FEEDBACK_IMPACT_MAX_SYMBOLS_V1;
        seeds.truncate(FEEDBACK_IMPACT_MAX_SYMBOLS_V1);
        (seeds, complete)
    };
    seeds.sort_by(|left, right| left.occurrence.cmp(&right.occurrence));
    seeds.dedup_by(|left, right| left.occurrence == right.occurrence);
    let seed_symbols = seeds
        .iter()
        .map(|seed| seed.occurrence.clone())
        .collect::<Vec<_>>();
    let graph_impact = reader
        .impact(
            &seed_symbols,
            &[RelationEdgeKindV1::Calls, RelationEdgeKindV1::Uses],
            FEEDBACK_IMPACT_DEPTH_V1,
            FEEDBACK_IMPACT_MAX_SYMBOLS_V1,
            FEEDBACK_IMPACT_MAX_RELATIONS_PER_HOP_V1,
            Arc::clone(&cancellation),
        )
        .map_err(map_projection_error)?;
    let caller_impact = reader
        .impact(
            &seed_symbols,
            &[RelationEdgeKindV1::Calls],
            FEEDBACK_IMPACT_DEPTH_V1,
            FEEDBACK_IMPACT_MAX_SYMBOLS_V1,
            FEEDBACK_IMPACT_MAX_RELATIONS_PER_HOP_V1,
            cancellation,
        )
        .map_err(map_projection_error)?;
    let impacted_summaries = seeds
        .iter()
        .chain(graph_impact.impacted.iter().map(|node| &node.summary))
        .collect::<Vec<_>>();
    let mut file_paths = impacted_summaries
        .iter()
        .filter_map(|node| {
            node.binding
                .as_ref()
                .and_then(|binding| binding.logical_path.clone())
        })
        .collect::<Vec<_>>();
    let bindings_complete = file_paths.len() == impacted_summaries.len();
    file_paths.sort();
    file_paths.dedup();
    let mut affected_callers = caller_impact
        .impacted
        .iter()
        .map(|node| node.summary.occurrence.clone())
        .collect::<Vec<_>>();
    affected_callers.sort();
    affected_callers.dedup();
    Ok(Some(VerifiedImpactEvidenceV1 {
        seed_symbols,
        file_paths,
        affected_callers,
        complete: seeds_complete
            && graph_impact.complete
            && caller_impact.complete
            && bindings_complete,
    }))
}

fn combined_affected_tests_state(states: &[FeedbackImpactStateV1]) -> FeedbackImpactStateV1 {
    if states.is_empty()
        || states
            .iter()
            .all(|state| *state == FeedbackImpactStateV1::Unavailable)
    {
        FeedbackImpactStateV1::Unavailable
    } else if states
        .iter()
        .all(|state| *state == FeedbackImpactStateV1::Complete)
    {
        FeedbackImpactStateV1::Complete
    } else {
        FeedbackImpactStateV1::Partial
    }
}

impl FeedbackImpactPort for DirectFeedbackImpactAdapter {
    fn impact<'a>(
        &'a self,
        context: &'a RequestContext,
        request: &'a FeedbackImpactRequest,
    ) -> FeedbackPortFuture<'a, FeedbackImpactPortOutcome> {
        Box::pin(tracing::Instrument::instrument(
            async move {
                if request.validate().is_err() {
                    return FeedbackImpactPortOutcome::Unavailable;
                }
                match context.admission_at(request.input.observed_at) {
                    RequestAdmission::Admitted => {}
                    RequestAdmission::Cancelled => return FeedbackImpactPortOutcome::Cancelled,
                    RequestAdmission::TimedOut => return FeedbackImpactPortOutcome::TimedOut,
                    RequestAdmission::GrantExpired => {
                        return FeedbackImpactPortOutcome::Unavailable;
                    }
                }
                if !self.authorization.allows(
                    context,
                    &self.graph_operation,
                    request.input.observed_at,
                ) {
                    return FeedbackImpactPortOutcome::Unavailable;
                }
                let Some(generation) = request.input.target.generation_id.clone() else {
                    return FeedbackImpactPortOutcome::Unavailable;
                };
                let graph = match self
                    .code_graph
                    .open(CodeGraphReadRequest::from_context(
                        context,
                        request.input.observed_at,
                    ))
                    .await
                {
                    Ok(graph) if graph.generation() == &generation => graph,
                    Ok(_) => return FeedbackImpactPortOutcome::Stale,
                    Err(error) => return graph_read_failure(error),
                };
                let cancellation = request_graph_cancellation(context);
                let reader = match graph.reader_with_cancellation(
                    context,
                    request.input.observed_at,
                    Arc::clone(&cancellation),
                ) {
                    Ok(reader) => reader,
                    Err(error) => return graph_read_failure(error),
                };
                let evidence = match read_verified_impact_evidence_v1(
                    &reader,
                    &request.input.target.file,
                    request.input.target.symbol.as_ref(),
                    Arc::clone(&cancellation),
                ) {
                    Ok(Some(evidence)) => evidence,
                    Ok(None) => return FeedbackImpactPortOutcome::Unavailable,
                    Err(error) => return graph_read_failure(error),
                };
                let (mut affected_files, graph_state) = match self
                    .resolved_affected_files(&generation, &evidence.file_paths)
                    .await
                {
                    ResolvedAffectedFiles::Complete(files) if evidence.complete => {
                        (files, FeedbackImpactStateV1::Complete)
                    }
                    ResolvedAffectedFiles::Complete(files) => {
                        (files, FeedbackImpactStateV1::Partial)
                    }
                    ResolvedAffectedFiles::Partial(files) => {
                        (files, FeedbackImpactStateV1::Partial)
                    }
                    ResolvedAffectedFiles::IdentityUnavailable => {
                        (Vec::new(), FeedbackImpactStateV1::Partial)
                    }
                    ResolvedAffectedFiles::GenerationMismatch => {
                        return FeedbackImpactPortOutcome::Stale;
                    }
                };
                affected_files.push(request.input.target.file.clone());
                affected_files.sort();
                affected_files.dedup();
                match context.admission_at(request.input.observed_at) {
                    RequestAdmission::Admitted => {}
                    RequestAdmission::Cancelled => return FeedbackImpactPortOutcome::Cancelled,
                    RequestAdmission::TimedOut => return FeedbackImpactPortOutcome::TimedOut,
                    RequestAdmission::GrantExpired => {
                        return FeedbackImpactPortOutcome::Unavailable;
                    }
                }
                let affected_callers = evidence.affected_callers;
                let seed_symbols = evidence.seed_symbols;

                let Ok(page) = PageRequest::first(100) else {
                    return FeedbackImpactPortOutcome::Unavailable;
                };
                let meta = RetrievalRequestMeta::current(
                    page,
                    ResultProjection::ReferencesOnly,
                    RetrievalOrder::StableIdentity,
                );
                match context.admission_at(request.input.observed_at) {
                    RequestAdmission::Admitted => {}
                    RequestAdmission::Cancelled => return FeedbackImpactPortOutcome::Cancelled,
                    RequestAdmission::TimedOut => return FeedbackImpactPortOutcome::TimedOut,
                    RequestAdmission::GrantExpired => {
                        return FeedbackImpactPortOutcome::Unavailable;
                    }
                }
                if !self.authorization.allows(
                    context,
                    &self.tests_operation,
                    request.input.observed_at,
                ) {
                    return FeedbackImpactPortOutcome::Unavailable;
                }
                let mut affected_tests = Vec::new();
                let mut affected_tests_states = Vec::with_capacity(seed_symbols.len());
                let test_requests = seed_symbols
                    .into_iter()
                    .map(|symbol| AffectedTestsRequest {
                        symbol,
                        generation: generation.clone(),
                        meta: meta.clone(),
                    })
                    .collect::<Vec<_>>();
                let outcomes = self.tests.affected_tests(
                    &RetrievalPortContext {
                        request: context,
                        operation: &self.tests_operation,
                    },
                    &test_requests,
                );
                if outcomes.len() != test_requests.len() {
                    return FeedbackImpactPortOutcome::Unavailable;
                }
                for tests in outcomes {
                    match context.admission_at(request.input.observed_at) {
                        RequestAdmission::Admitted => {}
                        RequestAdmission::Cancelled => return FeedbackImpactPortOutcome::Cancelled,
                        RequestAdmission::TimedOut => return FeedbackImpactPortOutcome::TimedOut,
                        RequestAdmission::GrantExpired => {
                            return FeedbackImpactPortOutcome::Unavailable;
                        }
                    }
                    match affected_tests_outcome(tests) {
                        DirectAffectedTestsOutcome::Evidence { tests, state } => {
                            affected_tests.extend(tests);
                            affected_tests_states.push(state);
                        }
                        DirectAffectedTestsOutcome::Cancelled => {
                            return FeedbackImpactPortOutcome::Cancelled;
                        }
                        DirectAffectedTestsOutcome::TimedOut => {
                            return FeedbackImpactPortOutcome::TimedOut;
                        }
                        DirectAffectedTestsOutcome::Stale => {
                            return FeedbackImpactPortOutcome::Stale;
                        }
                    }
                }
                affected_tests.sort();
                affected_tests.dedup();
                let tests_within_bound = affected_tests.len() <= FEEDBACK_IMPACT_MAX_SYMBOLS_V1;
                affected_tests.truncate(FEEDBACK_IMPACT_MAX_SYMBOLS_V1);
                let mut affected_tests_state =
                    combined_affected_tests_state(&affected_tests_states);
                if !tests_within_bound && affected_tests_state == FeedbackImpactStateV1::Complete {
                    affected_tests_state = FeedbackImpactStateV1::Partial;
                }

                // The impact is complete only when both the graph and the
                // affected-test evidence report complete coverage.
                // `evidence_anchors` stays empty because this runtime binds no
                // anchor authority, the graph traversal yields nodes, not
                // retrieval anchors, and an invented anchor would be worse than
                // none.
                let state = if graph_state == FeedbackImpactStateV1::Complete
                    && affected_tests_state == FeedbackImpactStateV1::Complete
                {
                    FeedbackImpactStateV1::Complete
                } else {
                    FeedbackImpactStateV1::Partial
                };
                let impact = FeedbackImpactV1 {
                    target: request.input.target.clone(),
                    affected_files,
                    affected_callers,
                    affected_tests,
                    evidence_anchors: Vec::new(),
                    state,
                    affected_tests_state,
                };
                if impact.validate().is_err() {
                    return FeedbackImpactPortOutcome::Unavailable;
                }
                match state {
                    FeedbackImpactStateV1::Complete => FeedbackImpactPortOutcome::Complete(impact),
                    FeedbackImpactStateV1::Partial => FeedbackImpactPortOutcome::Partial(impact),
                    FeedbackImpactStateV1::Stale | FeedbackImpactStateV1::Unavailable => {
                        FeedbackImpactPortOutcome::Unavailable
                    }
                }
            },
            tracing::trace_span!("usecases.feedback.impact"),
        ))
    }
}

enum DirectAffectedTestsOutcome {
    Evidence {
        tests: Vec<SymbolOccurrenceId>,
        state: FeedbackImpactStateV1,
    },
    Cancelled,
    TimedOut,
    Stale,
}

fn affected_tests_outcome(
    outcome: RetrievalPortOutcome<AffectedTestsResult>,
) -> DirectAffectedTestsOutcome {
    match outcome {
        RetrievalPortOutcome::Completed(evidence) => {
            if evidence.temporal.freshness == FreshnessState::Stale {
                return DirectAffectedTestsOutcome::Stale;
            }
            let state = if evidence.coverage.completeness == CoverageCompleteness::Complete
                && evidence.payload.is_some()
            {
                FeedbackImpactStateV1::Complete
            } else if evidence.payload.is_some() {
                FeedbackImpactStateV1::Partial
            } else {
                FeedbackImpactStateV1::Unavailable
            };
            DirectAffectedTestsOutcome::Evidence {
                tests: evidence
                    .payload
                    .map_or_else(Vec::new, |result| result.current_tests()),
                state,
            }
        }
        RetrievalPortOutcome::Partial(evidence) => {
            if evidence.temporal.freshness == FreshnessState::Stale {
                return DirectAffectedTestsOutcome::Stale;
            }
            DirectAffectedTestsOutcome::Evidence {
                tests: evidence
                    .payload
                    .map_or_else(Vec::new, |result| result.current_tests()),
                state: FeedbackImpactStateV1::Partial,
            }
        }
        RetrievalPortOutcome::Cancelled(_) => DirectAffectedTestsOutcome::Cancelled,
        RetrievalPortOutcome::TimedOut(_) => DirectAffectedTestsOutcome::TimedOut,
        RetrievalPortOutcome::Failed(_)
        | RetrievalPortOutcome::Unavailable(_)
        | RetrievalPortOutcome::Refused(..) => DirectAffectedTestsOutcome::Evidence {
            tests: Vec::new(),
            state: FeedbackImpactStateV1::Unavailable,
        },
    }
}

fn lsp_trigger_matches_invocation(
    trigger: DiagnosticTrigger,
    invocation: &FeedbackCycleInvocation,
) -> bool {
    matches!(
        (trigger, invocation.request.input.request.trigger),
        (
            DiagnosticTrigger::DocumentSave,
            FeedbackTriggerV1::DocumentSave
        ) | (
            DiagnosticTrigger::ExplicitDocumentDiagnostics,
            FeedbackTriggerV1::ExplicitDiagnostics
        )
    )
}

fn lsp_method_state_event(
    state: FeedbackLspStateV1,
    outcome: FeedbackOutcomeV1,
    item_count: u32,
    duration_micros: u64,
) -> FeedbackSourceEventV1 {
    FeedbackSourceEventV1::LspState {
        state,
        method: Some(FeedbackLspMethodClassV1::Diagnostics),
        outcome,
        item_count,
        duration_micros: Some(duration_micros),
    }
}

#[cfg(test)]
#[path = "cycle_runtime/tests.rs"]
mod tests;
