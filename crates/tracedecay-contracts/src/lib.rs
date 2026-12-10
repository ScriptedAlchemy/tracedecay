//! Transport-neutral ports and contracts for TraceDecay.
//!
//! This bottom layer defines request and result types, service contracts, and
//! the traits implemented by storage and runtime crates.
//! `tracedecay-application` depends on these contracts to orchestrate product
//! workflows; this crate never depends on that orchestration layer.
//!
//! Dependencies stay limited to `tracedecay-domain`, `tracedecay-policy`, and
//! `tracedecay-tool-catalog`. This crate owns no storage, transport, provider
//! runtime, UI, model runtime, Git mutation, scheduler, or process composition.
//! [`catalog_composition`] assembles the capability catalog from the operation
//! descriptors declared here, which is metadata assembly rather than
//! dependency construction.

#![forbid(unsafe_code)]

pub mod advisory;
mod application_catalog_projection;
pub mod authorization;
pub mod automation;
pub mod branch_snapshots;
mod capability_manifest;
pub mod catalog_composition;
pub mod clock;
pub mod code_index_freshness;
pub mod configuration;
pub mod context;
pub mod context_scout;
pub mod diagnostics;
pub mod doctor;
pub mod external_source;
pub mod feedback;
pub mod git;
pub mod graph_tool;
pub mod handlers;
pub mod hint_outcomes;
pub mod historical_query;
mod hook_orchestration;
mod identity;
pub mod invocation;
pub mod lsp_context_catalog;
mod mcp_catalog;
pub mod memory;
pub mod multi_root;
pub mod observability;
pub mod observatory_surface;
pub mod policy;
mod profile_identity;
pub mod project_open;
pub mod project_registry;
pub mod remote;
pub mod request_identity;
pub mod result;
pub mod retained_receipts;
pub mod retained_surfaces;
pub mod retrieval;
mod schema_bodies;
pub mod sdk_catalog;
pub mod session_sync;
mod session_temporal_refresh;
pub mod settings_preview;
pub mod source_edit;
pub mod storage;

mod error;
mod surface_binding;
pub mod surface_contracts;

pub(crate) use surface_binding::{current_application_bindings, current_bindings, surface_name};

pub use advisory::{
    AdvisoryFindingContributionBatchV1, AdvisoryFindingContributorV1,
    AdvisoryFindingValidityWindowV1, CiCallerRelationV1, CiFailureBranchEvidenceV1,
    CiFailureCallerEvidenceV1, CiFailureCoverageV1, CiFailureGenerationEvidenceV1, CiFailureKindV1,
    CiFailureLocalizationResultV1, CiFailureLocalizationStateV1, CiFailureParserIdentityV1,
    CiFailureRunIdentityV1, CiFailureSymbolEvidenceV1, CiFailureTestEvidenceV1, CiInertRerunHintV1,
    CiInertRerunTargetV1, GitHubPullRequestIdV1, GitHubReviewAuthorClassV1,
    GitHubReviewCommentIdV1, GitHubReviewCoverageV1, GitHubReviewCurrentBranchRemapV1,
    GitHubReviewCursorV1, GitHubReviewEtagV1, GitHubReviewIdV1, GitHubReviewImmutableAnchorV1,
    GitHubReviewIngressProviderOutcomeV1, GitHubReviewIngressResultV1, GitHubReviewItemV1,
    GitHubReviewLifecycleV1, GitHubReviewRateLimitCheckpointV1, GitHubReviewReadCheckpointV1,
    GitHubReviewReadOperationV1, GitHubReviewRemapStateV1, GitHubReviewStateV1,
    GitHubReviewThreadIdV1, MAX_CI_FAILURE_CALLER_EVIDENCE_V1, MAX_CI_FAILURE_RERUN_HINTS_V1,
    MAX_CI_FAILURE_TEST_EVIDENCE_V1, PROXIMITY_RELATIONSHIP_HINTS_SETTING_KEY_V1,
    ProximityAddressV1, ProximityContributionIdV1, ProximityContributionV1, ProximityCoverageV1,
    ProximityInclusionV1, ProximityObservationIdV1, ProximityRelationPathKindV1,
    ProximityRelationPathV1, ProximityWarningClassV1,
};
pub use authorization::AuthorizationRequest;
pub use clock::{ClockError, now_micros, try_now_micros};
pub use configuration::{
    ActivationDriftV1, ComponentConfigurationState, ConfigurationAuditPage,
    ConfigurationAuditRequestV1, ConfigurationBatchRequestV1, ConfigurationDirectMutationRequestV1,
    ConfigurationGetRequestV1, ConfigurationListRequestV1, ConfigurationMutationReceipt,
    ConfigurationObservedStateRequestV1, ConfigurationProtectedApplyRequestV1,
    ConfigurationProtectedPreviewRequestV1, ConfigurationRollbackPreviewRequestV1,
    ConfigurationSetRequestV1, ConfigurationUnsetRequestV1, ConfigurationWireRequestV1,
    ResolvedSetting, SettingSummary, configuration_surface_catalog_contribution,
    configuration_surface_handler_descriptors, configuration_surface_operation,
    configuration_surface_request_schema, configuration_surface_result_schema,
    configuration_wire_request_from_invocation_payload,
};
pub use context::{
    APPLICATION_REQUEST_ID_HEADER, ApplicationRequestControlV1, CancellationContext,
    CancellationSignal, CancellationState, CancellationTokenId, CapabilityGrantId,
    CapabilityGrantSnapshot, Deadline, DisclosureClass, REMOTE_ENROLLMENT_CREDENTIAL_HEADER,
    RequestAdmission, RequestContext, RequestId, ResolvedScope,
};
pub use context_scout::{
    context_scout_surface_catalog_contribution, context_scout_surface_handler_descriptors,
    context_scout_surface_operation,
};
pub use diagnostics::{
    AnalyzerAdmittedDiagnosticProviderV1, CurrentDiagnosticsRequest, DiagnosticProviderDescriptor,
    DiagnosticProviderFuture, DiagnosticProviderIdentity, DiagnosticProviderIdentityParts,
    DiagnosticProviderPort, DiagnosticProviderResult, DiagnosticProviderState,
    GenerationDiagnosticHistoryPort, GenerationDiagnosticHistoryRequest, ProviderCoverage,
    ProviderDocumentIdentity, ProviderFreshness, ProviderOrigin, ProviderProvenance,
    ProviderSourceIdentity, RevisionDigest,
};
pub use doctor::{
    AdvisoryFeedbackDoctorPort, AdvisoryFeedbackFindingReadV1, AdvisoryFeedbackReadV1,
    AdvisoryFeedbackSummaryReadV1, CodeIndexMountDoctorPort, CodeIndexMountReadV1,
    CodeIndexMountStateV1, ConfigurationAuthorityDoctorPort, ConfigurationAuthorityReadV1,
    ConfigurationDriftV1, DOCTOR_FINDING_FAMILIES, DaemonRuntimeHealthSignalV1,
    DoctorCoverageCompletenessV1, DoctorCoverageStatementV1, DoctorEvidenceRefV1,
    DoctorEvidenceReferenceV1, DoctorEvidenceStateV1, DoctorFamilyConsultationV1,
    DoctorFamilyCoverageV1, DoctorFamilyUnavailableReasonV1, DoctorFindingFamilyV1,
    DoctorFindingV1, DoctorKernelInputsV1, DoctorReportComposerV1, DoctorReportCoverageV1,
    DoctorReportEntryV1, DoctorReportV1, DoctorSourceFuture, DoctorStorageFamilyReadV1,
    DoctorStorageFindingKindV1, DoctorStorageFindingV1, GitHubSourceDoctorPort, GitHubSourceReadV1,
    GitHubSourceStateV1, HostComponentDriftV1, HostConformanceV1, HostIntegrationDoctorPort,
    HostIntegrationReadV1, IngestRefusalCensusReadV1, IngestRefusalV1,
    LanguageServerAnalyzerStateV1, LanguageServerAnalyzerV1, LanguageServerDoctorPort,
    LanguageServerReadV1, LanguageServerStateV1, ObservabilityDoctorPort, ObservabilityReadV1,
    ObservabilityStateV1, OperationalAuditDoctorPort, OperationalAuditReadV1,
    ProfileAuthorityReadV1, RemoteAuthorityReadV1, RemoteListenerReadV1, RemoteOperationalReadV1,
    ResidentMemoryDoctorPort, ResidentMemoryHolderReadV1, ResidentMemoryOwnerReadV1,
    ResidentMemoryReadV1, RuntimeHealthDoctorPort, RuntimeHealthReadV1, RuntimeLivenessV1,
    StorageDoctorPort, advisory_feedback_findings, advisory_feedback_read_from_publication,
    code_index_finding, configuration_finding, doctor_finding_family_label, github_source_finding,
    host_integration_finding, ingest_refusal_finding, language_server_finding, merge_storage_reads,
    observability_finding, operational_audit_findings, resident_memory_findings,
    runtime_health_finding, runtime_health_read, storage_family_read,
};
pub use error::ApplicationContractError;
pub use external_source::{
    MAX_SOURCE_OBSERVATIONS_PER_ADMISSION_V1, SourceAdmissionAuthorityV1, SourceAuthorityContextV1,
    SourceCanonicalRefetchAuthorityV1, SourceCaptureAdmissionErrorV1, SourceCaptureAdmissionV1,
    SourceCaptureApplicationV1, SourceEventAdmissionContextV1, SourceEventAdmissionV1,
    SourceSanitizationAuthorityV1,
};
pub use feedback::{
    FeedbackExpandRequestV1, FeedbackExpandResultV1, FeedbackGetRequestV1, FeedbackGetResultV1,
    FeedbackHandleRequestV1, FeedbackListRequestV1, FeedbackListResultV1, FeedbackObservationPort,
    FeedbackReadService, feedback_surface_catalog_contribution,
    feedback_surface_handler_descriptors, feedback_surface_operation,
};
pub use git::{
    GIT_HISTORICAL_BLOB_MAX_BYTES, GIT_HISTORY_MAX_COUNT_LIMIT, GIT_QUERY_DEFAULT_MAX_BYTES,
    GIT_QUERY_DEFAULT_MAX_ENTRIES, GitBlameRequest, GitHistoricalBlobReadPort,
    GitHistoricalBlobRequestV1, GitHistoricalBlobV1, GitHistoryRequest, GitIndexApplyPortResultV1,
    GitIndexApplyRequestV1, GitIndexEffectProofV1, GitIndexOperationBindingV1,
    GitIndexPreviewPortResultV1, GitIndexPreviewRequestV1, GitIndexRecoveryRequestV1,
    GitIndexTransactionApplicationError, GitIndexTransactionPort, GitIndexTransactionPortError,
    GitIndexTransactionService, GitIntelligenceError, GitReadPort,
    NATIVE_INTEGRATION_APPLY_OPERATION, NATIVE_INTEGRATION_CANCEL_OPERATION,
    NATIVE_INTEGRATION_PREFLIGHT_OPERATION, NATIVE_INTEGRATION_STACK_SNAPSHOT_OPERATION,
    NATIVE_INTEGRATION_STATUS_OPERATION, NativeIntegrationApplyRequestV1,
    NativeIntegrationApplySurfaceRequest, NativeIntegrationCancelDispositionV1,
    NativeIntegrationCancelRequestV1, NativeIntegrationCancelSurfaceRequest,
    NativeIntegrationCancellationProjectionV1, NativeIntegrationContractError,
    NativeIntegrationPort, NativeIntegrationPortError, NativeIntegrationPreflightOutcomeV1,
    NativeIntegrationPreflightRequestV1, NativeIntegrationPreflightSurfaceRequest,
    NativeIntegrationPreviewProjectionV1, NativeIntegrationReceiptProjectionV1,
    NativeIntegrationRecoveryRequestV1, NativeIntegrationSealedStackSnapshotProjectionV1,
    NativeIntegrationSealedStackSnapshotV1, NativeIntegrationSelectionBindingV1,
    NativeIntegrationSelectionDeclarationV1, NativeIntegrationService,
    NativeIntegrationSnapshotProjectionV1, NativeIntegrationStackResolutionOutcomeV1,
    NativeIntegrationStackResolutionPort, NativeIntegrationStackResolutionRequestV1,
    NativeIntegrationStackSnapshotService, NativeIntegrationStackSnapshotSurfaceRequest,
    NativeIntegrationStatusProjectionV1, NativeIntegrationStatusRequestV1,
    NativeIntegrationStatusSurfaceRequest, NativeIntegrationSurfaceResultV1,
    NativeIntegrationSurfaceUnavailableV1, NativeWorktreeService, NativeWorktreeSurfaceRequest,
    NativeWorktreeSurfaceResultV1, WorktreeContractError, git_index_catalog_contribution,
    git_index_effect_class, git_index_handler_descriptors, git_surface_catalog_contribution,
    git_surface_handler_descriptors, is_canonical_repository_relative_path,
    native_integration_surface_catalog_contribution,
    native_integration_surface_handler_descriptors, native_integration_surface_operation,
};
pub use handlers::{
    ApplicationHandlerDescriptor, ApplicationHandlerDescriptors, ApplicationOperation,
    application_handler_descriptors,
};
pub use hint_outcomes::{
    HintEmission, HintOutcomeCorrelationPort, HintOutcomeObservation, HintOutcomePortError,
    HintOutcomePortFuture, HintOutcomePortOperation, HintOutcomeResolution, HintToolActivity,
};
pub use hook_orchestration::HookOrchestrationAdmissionV1;
pub use invocation::{
    ApplicationInvocation, ApplicationInvocationBinding, ApplicationInvocationContext,
    ApplicationInvocationExecutor, ApplicationInvocationFuture, ApplicationRequest,
    ApplicationResponse, ApplicationStream, ApplicationStreamResponse, InvocationCancellation,
    InvocationError, InvocationTarget,
};
pub use lsp_context_catalog::{lsp_context_catalog_contribution, lsp_context_handler_descriptors};
pub use mcp_catalog::mcp_executable_binding_registry;
pub use multi_root::{
    AuthorizedMultiRootQueryService, AuthorizedRoot, AuthorizedRootAdmission, AuthorizedScopeSet,
    AuthorizedScopeSetAuthority, AuthorizedScopeSetError, MultiRootCollectionResolutionV1,
    MultiRootCollectionSelectorV1, MultiRootCollectionUnavailableV1, MultiRootContinuationV1,
    MultiRootExecuteRequestV1, MultiRootOperationV1, MultiRootQueryError, MultiRootQueryPageV1,
    MultiRootQueryPort, MultiRootQueryRequestV1, MultiRootRootPageV1,
    MultiRootScopeSetCasRequestV1, MultiRootScopeSetCasResultV1, MultiRootScopeSetCasStatusV1,
    MultiRootScopeSetReadRequestV1, RegisteredRootLocatorV1, RegisteredRootSelectorV1,
    SharedProfileStoreLocatorV1,
};
pub use observability::{
    AGGREGATE_SHARE_MAX_CELLS_V1, AGGREGATE_SHARE_MAX_DIMENSIONS_V1,
    AGGREGATE_SHARE_MIN_CONTRIBUTION_WINDOWS_V1, AggregateCapabilityV1, AggregateOsFamilyV1,
    AggregateOutcomeV1, AggregateShareCellV1, AggregateShareDimensionV1,
    AggregateShareExportRequestV1, AggregateShareMetricV1, AggregateSharePacketV1,
    AggregateShareUnitV1, AnalyticsModeReadModelV1, ComparisonDispositionV1, CostsReadModelV1,
    LatencyDistributionReadModelV1, MetricCalibrationV1, MetricCohortV1, MetricCoverageV1,
    MetricEvidenceClassV1, MetricProvenanceV1, MetricSourceV1, MetricTemporalV1,
    MetricUncertaintyV1, MetricValueV1, ObservabilityAggregateExportApplicationV1,
    ObservabilityAggregateExportPort, ObservabilityApplicationV1, ObservabilityFuture,
    ObservabilityHorizonV1, ObservabilityPageV1, ObservabilityQueryPort, ObservabilityQueryV1,
    ObservabilityRecordPort, ObservatoryReadModelV1, PerformanceComparisonReadModelV1,
    ProviderLatencyReadModelV1, RejectedArgumentAnalyticsV1, RejectedArgumentGroupV1,
};
pub use observatory_surface::{
    OBSERVATORY_READ_OPERATION, ObservatoryReadRequestV1, ObservatoryReadResultV1,
    observatory_read_catalog_contribution, observatory_read_handler_descriptor,
    observatory_read_operation, observatory_read_request_schema, observatory_read_result_schema,
};
pub use policy::{
    PolicyConsumerV1, PolicyEvaluationContextV1, PolicyEvaluationV1, PolicyEvaluatorCompositionV1,
    PolicyEvidenceAgreementV1, PolicyEvidenceFrontierV1, PolicyEvidenceHorizonV1,
    RegisteredPolicyCapabilityV1,
};
pub use profile_identity::ProfileIdentityReadPort;
pub use project_registry::{
    ProjectRegistryContextCommand, ProjectRegistryContextFuture, ProjectRegistryContextOutcome,
    ProjectRegistryContextView, ProjectRegistryEntry, ProjectRegistryListingCommand,
    ProjectRegistryListingFuture, ProjectRegistryListingScope, ProjectRegistryListingView,
    ProjectRegistryReadPort, ProjectRegistrySelector, ProjectRegistrySummary, ProjectRegistryView,
    ProjectRepoGroup, PublicCodeProject, render_project_registry_view,
};
pub use remote::status::RemoteOperationalStatusReaderV1;
pub use result::{
    APPLICATION_PROBLEM_REVISION, ApplicationEnvelope, ApplicationExecutionFailureClassV1,
    ApplicationOutcome, ApplicationProblem, ApplicationProblemDetailV1, ApplicationProblemEnvelope,
    ApplicationProblemKind, ApplicationProblemRecord, ApplicationResult,
    ApplicationUnavailableClassV1, AuthorityReceipt, BudgetClass, CancellationObservation,
    CancellationStage, ContextMemoryAnalyticsV1, CoverageCompleteness, CoverageDomainState,
    DaemonServiceUnitObservationV1, DiagnosticsSearchedTsconfigV1, EffectId, EffectReceipt,
    EffectResult, EffectTermination, EvidenceAuthority, EvidenceCoverage, EvidenceDomain,
    EvidenceIdentity, EvidencePacket, EvidenceScore, EvidenceScoreKind, EvidenceScoreValue,
    FreshnessState, IdempotencyKey, InvocationAnalyticsV1, LegalAction, Omission, OmissionReason,
    OpaqueCursor, OperationBudgetUsage, OperationReceipt, OperationTermination, PageCursor,
    PageState, PolicyDecisionRef, PrContextAnalyticsV1, PrContextStageTimingsV1, PreviewId,
    PreviewResult, ProblemOwningLayer, ProblemTerminality, RUNTIME_MOUNTING_REASON_CODE,
    ReconciliationState, RequestCostReceiptV1, ResultContractRef, ResumeToken, RetrievalEvidence,
    RetrieverContribution, RetrieverContributionState, RetryDirective, RetryScope, SafeDiagnostic,
    ScoreId, StorePointReadsV1, StreamEvent, StreamEventKind, StreamFrontier, StreamGap,
    StreamTermination, StreamValidationError, TemporalState, validate_stream,
};
pub use retained_receipts::{
    PreparedRetainedEffect, authority_receipt, effective_memory_deadline, evidence_outcome,
    measured_budget, memory_expiry_partial, prepare_retained_effect,
    session_refresh_effect_outcome,
};
pub use retained_surfaces::{
    RetainedLcmExecutionPortV1, RetainedLcmRequestV1, RetainedMemoryExecutionPortV1,
    RetainedMemoryRequestV1, RetainedSessionExecutionPortV1, RetainedSessionRequestV1,
    RetainedSurfaceExecutionContextV1, RetainedSurfaceExecutionErrorV1,
    RetainedSurfaceExecutionFutureV1, RetainedSurfaceOperation, RetainedSurfacePortsV1,
    RetainedSurfaceServiceV1, retained_surface_application_operation,
    retained_surface_catalog_contribution, retained_surface_execution_problem,
    retained_surface_handler_descriptors, retained_surface_operation_is_effect,
    retained_surface_outcome_matches_terminal, retained_surface_problem_matches_terminal,
};
pub use retrieval::catalog::{
    APPLICATION_ADMINISTRATIVE_PROFILE_ID, APPLICATION_COMPACT_PROFILE_ID,
    APPLICATION_DEFAULT_PROFILE_ID, APPLICATION_HOST_LIMITED_PROFILE_ID,
    application_catalog_contributions, application_operation_default_page_size,
};
pub use retrieval::{
    AffectedTestsRequest, AffectedTestsRetrievalPort, AnchorExpandRequest, AnchorExpandResult,
    CALLABLE_CODE_OPERATION_COUNT, CallableCodeAuthorizationFuture, CallableCodeAuthorizationPort,
    CallableCodeOperationKind, CallableCodeOperations, CallableCodeQueryFuture,
    CallableCodeQueryPort, CallableCodeQueryService, CodeFacetDimension, CodeFacetRecord,
    CodeFacetRequest, CodeHierarchyRequest, CodeImpactRequest, CodeImplementationsRequest,
    CodeLexicalField, CodeLexicalFieldFilter, CodeNavigationRequest, CodeOccurrenceRecord,
    CodeQueryPage, CodeQueryScope, CodeRelationRequest, CodeSignatureRequest,
    CodeSymbolSearchRequest, CodeTimelineRecord, CodeTimelineRequest, ExactOccurrenceRecord,
    ExactOccurrenceRequest, GraphImpactResult, HealthDeltaCoverageV1, HealthDeltaCurrentnessV1,
    HealthDeltaPointV1, HealthDeltaRequest, HealthDeltaResult, HealthDeltaScopeV1,
    HealthDimensionDeltaV1, HealthDimensionPointV1, HealthReadRequest, LexicalOccurrenceRecord,
    MAX_APPLICATION_PAGE_SIZE, ModuleApiRequest, OperationalRetrievalPort, PageRequest,
    PhraseSearchRequest, QualifiedNameRequest, ResultProjection, RetrievalOrder,
    RetrievalPortContext, RetrievalPortOutcome, RetrievalRequestMeta, SessionLookupRequest,
    SourceLinesRequest, SourceLinesResult, SourceMetadataRecord, SourceMetadataRequest,
    SourceRetrievalPort, TemporalRetrievalPort, UNPINNED_LATEST_GENERATION_SENTINEL,
    callable_code_catalog_contribution, callable_code_handler_descriptors, callable_code_operation,
    callable_code_operations, callable_code_request_schema, callable_code_result_schema,
};
pub use sdk_catalog::{
    application_http_executable_binding_registry, application_http_route_path,
    sdk_executable_binding_registry,
};
pub use session_temporal_refresh::{
    SessionTemporalRefreshWakeFuture, SessionTemporalRefreshWakePort,
    UnavailableSessionTemporalRefreshWake,
};
pub use settings_preview::{
    ProjectSettingsPatchInputV1, SettingsValidationIssueV1, validate_project_settings_patch,
};
pub use source_edit::{
    RenameDispositionCountsV1, RenameFileEditV1, RenameHazardKindV1, RenameHazardV1,
    RenameImpactV1, RenamePreviewAcceptanceV1, RenamePreviewNodeV1, RenamePreviewResultV1,
    RenamePreviewSurfaceRequestV1, RenameProtectedValueCategoryV1, RenameProtectedValueV1,
    RenameResult, RenameSiteDispositionV1, RenameSiteKindV1, RenameSiteV1, RenameSymbolBindingV1,
    RenameSymbolSurfaceRequestV1, SourceEditAuthorizationAdmissionV1,
    SourceEditAuthorizationFuture, SourceEditAuthorizationPort, SourceEditDiagnosticV1,
    SourceEditEffectProofV1, SourceEditEffectRequestV1, SourceEditInvocationV1, SourceEditKind,
    SourceEditReconciliationDispositionV1, SourceEditReconciliationInvocationV1,
    SourceEditReconciliationRequestV1, SourceEditRequest, SourceEditVerificationStateV1,
    SourceEditVerificationV1, source_edit_catalog_contribution, source_edit_handler_descriptors,
    source_edit_operation, source_edit_reconciliation_operation,
};
pub use storage::{
    CompactionDecisionV1, CompactionPlacementV1, CompactionTriggerPolicyV1, FreePageRatioV1,
    IncidentDebrisArtifactV1, IncidentDebrisKindV1, IncidentDebrisScanV1, OrphanStoreRecordV1,
    RelativeArtifactPathV1, RetentionBacklogRecordV1, StorageByteSizeV1, StorageTelemetryFuture,
    StorageTelemetryReadV1, StoreBudgetEvaluationV1, StoreKeyV1, StoreSizeBudgetV1,
    StoreSizeSampleV1, StoreSizeTelemetryPort, TableGrowthSampleV1, TableNameV1,
    incident_debris_finding, orphan_store_finding, over_budget_finding, retention_backlog_finding,
};
pub use surface_contracts::{
    CallableCodeSurfaceMeta, CallableCodeSurfaceRequest, CodeCalleesSurfaceRequest,
    CodeCallersSurfaceRequest, CodeExactOccurrenceSurfaceRequest, CodeFacetSurfaceRequest,
    CodeImplementationsSurfaceRequest, CodeNavigationSurfaceRequest,
    CodePhraseSearchSurfaceRequest, CodeSignatureSearchSurfaceRequest,
    CodeSymbolSearchSurfaceRequest, CodeTimelineSurfaceRequest, CodeTypeHierarchySurfaceRequest,
    NativeIntegrationSurfaceRequest, PrimitiveCodeSurfaceRequest, primitive_code_into_primitive,
};
