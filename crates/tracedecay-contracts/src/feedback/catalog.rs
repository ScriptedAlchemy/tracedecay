//! Public feedback read bindings for Plan 21 / Plan 37 surfaces.
//!
//! These bindings project the feedback-cycle result. They never create a
//! second finding store and never execute follow-up work.

use schemars::JsonSchema;
use tracedecay_tool_catalog::{
    ApplicationSurfaceOperation, AvailabilityContract, BindingId, BindingSurface,
    CancellationContract, CancellationPoint, CapabilityId, CapabilityManifestV1,
    CatalogContributionInputV1, CatalogContributionV1, ContributionId, DeadlineBehavior,
    DeadlineContract, DeniedDisclosurePolicy, EffectClass, ExecutableSchemaAuthority,
    LifecycleClass, PaginationContract, PrivacyClass, RevalidationContract, RevalidationPoint,
    RoutingContractV1, SchemaId, SchemaRef, ScopeDimension, ScopeRequirement, StreamingContract,
    TerminalState, TerminalStateContract, UseCaseId,
};

use crate::capability_manifest::{
    ApplicationCapabilityManifestInput, application_capability_manifest,
};
use crate::error::ApplicationContractError;
use crate::handlers::{
    ApplicationHandlerDescriptor, ApplicationOperation, capability_executable_schema,
};
use crate::result::ResultContractRef;
use crate::retrieval::catalog::{
    APPLICATION_COMPACT_PROFILE_ID, APPLICATION_DEFAULT_PROFILE_ID, application_profile_ids,
};
use crate::schema_bodies::{SchemaBodyMaterialization, attach_schema_bodies};
use crate::{current_application_bindings, current_bindings};

use super::read::{
    CanonicalAffectedTestsProjectionV1, CanonicalFeedbackImpactProjectionV1,
    FeedbackDiagnosticsReadResultV1, FeedbackExpandResultV1, FeedbackGetResultV1,
    FeedbackHandleRequestV1, FeedbackListResultV1, TestResultsResultV1,
    TestResultsSurfaceRequestV1,
};
use super::{
    ADVISORY_CYCLE_CAPABILITY_ID_V1, ADVISORY_CYCLE_USE_CASE_ID_V1,
    CI_FAILURE_LOCALIZE_CAPABILITY_ID_V1, CI_FAILURE_LOCALIZE_USE_CASE_ID_V1,
    FEEDBACK_DIAGNOSTICS_CAPABILITY_ID_V1, FEEDBACK_DIAGNOSTICS_USE_CASE_ID_V1,
    FEEDBACK_EXPAND_CAPABILITY_ID_V1, FEEDBACK_EXPAND_USE_CASE_ID_V1,
    FEEDBACK_GET_CAPABILITY_ID_V1, FEEDBACK_GET_USE_CASE_ID_V1, FEEDBACK_LIST_CAPABILITY_ID_V1,
    FEEDBACK_LIST_USE_CASE_ID_V1, FeedbackProximityReadRequestV1, FeedbackProximityReadResultV1,
    FeedbackReadOperationsV1, GITHUB_REVIEW_INGEST_CAPABILITY_ID_V1,
    GITHUB_REVIEW_INGEST_USE_CASE_ID_V1, PROXIMITY_CAPABILITY_ID_V1, PROXIMITY_USE_CASE_ID_V1,
};
use super::{FeedbackAdvisoryCycleSurfaceRequestV1, FeedbackAdvisoryCycleSurfaceResultV1};

struct FeedbackSurfaceSpec {
    capability: &'static str,
    use_case: &'static str,
    request_schema: &'static str,
    result_schema: &'static str,
    result_revision: u32,
    operation: &'static str,
    summary: &'static str,
    description: &'static str,
    example: &'static str,
    paginated: bool,
    surfaces: &'static [BindingSurface],
}

/// Canonical feedback reads retain their primitive transports and gain the
/// dashboard adapter without changing the application owner.
const FEEDBACK_READ_SURFACES: [BindingSurface; 4] = [
    BindingSurface::Cli,
    BindingSurface::Mcp,
    BindingSurface::Http,
    BindingSurface::Dashboard,
];

/// Feedback reads with no dashboard dispatch tail keep the callable
/// transports only. The dashboard adapter's closed route table answers just
/// `get`, `expand`, `list`, and `proximity`; a Dashboard binding for a read
/// outside that table is an unmounted mount claim.
const CALLABLE_FEEDBACK_READ_SURFACES: [BindingSurface; 3] = [
    BindingSurface::Cli,
    BindingSurface::Mcp,
    BindingSurface::Http,
];

/// Advisory producers retain the shared callable transports. Their LSP/native
/// delivery is an internal event path, not a JSON-RPC method binding. Hook
/// delivery is likewise host-registration metadata rather than a callable
/// catalog surface. Dashboard consumes their results through the canonical
/// feedback readers above rather than advertising producer operations it
/// cannot invoke.
const ADVISORY_SURFACES: [BindingSurface; 3] = [
    BindingSurface::Cli,
    BindingSurface::Mcp,
    BindingSurface::Http,
];

/// Producer contributions are application-callable only through the combined
/// cycle. They remain visible capability metadata for LSP/native projection,
/// but do not create three independent network orchestration paths.
const ADVISORY_PROVIDER_CONTRIBUTION_SURFACES: [BindingSurface; 0] = [];

const PROXIMITY_READ_SURFACES: [BindingSurface; 4] = [
    BindingSurface::Cli,
    BindingSurface::Mcp,
    BindingSurface::Http,
    BindingSurface::Dashboard,
];

const FEEDBACK_SPECS: [FeedbackSurfaceSpec; 11] = [
    FeedbackSurfaceSpec {
        capability: FEEDBACK_DIAGNOSTICS_CAPABILITY_ID_V1,
        use_case: FEEDBACK_DIAGNOSTICS_USE_CASE_ID_V1,
        request_schema: "schema.application.feedback.diagnostics.request",
        result_schema: "schema.application.feedback.diagnostics.result",
        result_revision: 1,
        operation: "feedback_diagnostics",
        summary: "Read feedback diagnostics",
        description: "Read the canonical completed feedback cycle for the authorized branch head.",
        example: "Read diagnostics from the current branch feedback cycle",
        paginated: false,
        surfaces: &CALLABLE_FEEDBACK_READ_SURFACES,
    },
    FeedbackSurfaceSpec {
        capability: FEEDBACK_GET_CAPABILITY_ID_V1,
        use_case: FEEDBACK_GET_USE_CASE_ID_V1,
        request_schema: "schema.application.feedback.get.request",
        result_schema: "schema.application.feedback.get.result",
        result_revision: 2,
        operation: "feedback_get",
        summary: "Get a feedback finding",
        description: "Fetch one authorized feedback finding by durable identity.",
        example: "Get this feedback finding",
        paginated: false,
        surfaces: &FEEDBACK_READ_SURFACES,
    },
    FeedbackSurfaceSpec {
        capability: FEEDBACK_EXPAND_CAPABILITY_ID_V1,
        use_case: FEEDBACK_EXPAND_USE_CASE_ID_V1,
        request_schema: "schema.application.feedback.expand.request",
        result_schema: "schema.application.feedback.expand.result",
        result_revision: 2,
        operation: "feedback_expand",
        summary: "Expand feedback evidence",
        description: "Expand authorized anchors and evidence for one feedback finding.",
        example: "Expand this feedback finding",
        paginated: false,
        surfaces: &FEEDBACK_READ_SURFACES,
    },
    FeedbackSurfaceSpec {
        capability: FEEDBACK_LIST_CAPABILITY_ID_V1,
        use_case: FEEDBACK_LIST_USE_CASE_ID_V1,
        request_schema: "schema.application.feedback.list.request",
        result_schema: "schema.application.feedback.list.result",
        result_revision: 2,
        operation: "feedback_list",
        summary: "List feedback findings",
        description: "List authorized feedback findings with stable cursors.",
        example: "List feedback findings for this branch",
        paginated: true,
        surfaces: &FEEDBACK_READ_SURFACES,
    },
    FeedbackSurfaceSpec {
        capability: "capability.application.feedback.impact",
        use_case: "use-case.application.feedback.impact",
        request_schema: "schema.application.feedback.impact.request",
        result_schema: "schema.application.feedback.impact.result",
        result_revision: 1,
        operation: "feedback_impact",
        summary: "Read feedback impact",
        description: "Project the canonical impact and affected-test state from an authorized completed feedback cycle.",
        example: "Read impact from the current branch feedback cycle",
        paginated: false,
        surfaces: &CALLABLE_FEEDBACK_READ_SURFACES,
    },
    FeedbackSurfaceSpec {
        capability: "capability.application.feedback.affected-tests",
        use_case: "use-case.application.feedback.affected-tests",
        request_schema: "schema.application.feedback.affected-tests.request",
        result_schema: "schema.application.feedback.affected-tests.result",
        result_revision: 1,
        operation: "affected_tests",
        summary: "Read affected tests",
        description: "Project affected-test state from an authorized completed feedback cycle.",
        example: "Read affected tests from this feedback cycle",
        paginated: true,
        surfaces: &CALLABLE_FEEDBACK_READ_SURFACES,
    },
    FeedbackSurfaceSpec {
        capability: "capability.application.feedback.test-results",
        use_case: "use-case.application.feedback.test-results",
        request_schema: "schema.application.feedback.test-results.request",
        result_schema: "schema.application.feedback.test-results.result",
        result_revision: 1,
        operation: "test_results",
        summary: "Read recent test results",
        description: "Read the latest daemon-retained managed test result for the admitted project root.",
        example: "Read the latest managed test results",
        paginated: false,
        surfaces: &CALLABLE_FEEDBACK_READ_SURFACES,
    },
    FeedbackSurfaceSpec {
        capability: ADVISORY_CYCLE_CAPABILITY_ID_V1,
        use_case: ADVISORY_CYCLE_USE_CASE_ID_V1,
        request_schema: "schema.application.feedback.advisory-cycle.request",
        result_schema: "schema.application.feedback.advisory-cycle.result",
        result_revision: 1,
        operation: "feedback_advisory_cycle",
        summary: "Run the advisory feedback cycle",
        description: "Run one authorized four-pillar feedback cycle and return a daemon-minted canonical read handle.",
        example: "Run the complete advisory cycle for this saved document",
        paginated: false,
        surfaces: &ADVISORY_SURFACES,
    },
    FeedbackSurfaceSpec {
        capability: GITHUB_REVIEW_INGEST_CAPABILITY_ID_V1,
        use_case: GITHUB_REVIEW_INGEST_USE_CASE_ID_V1,
        request_schema: "schema.application.feedback.github-review-ingest.request",
        result_schema: "schema.application.feedback.github-review-ingest.result",
        result_revision: 1,
        operation: "github_review_ingest",
        summary: "Ingest existing GitHub review evidence",
        description: "Contribute allowlisted existing GitHub review comments and threads to feedback_advisory_cycle without an independent write or orchestration path.",
        example: "Read existing review threads for this pull request",
        paginated: true,
        surfaces: &ADVISORY_PROVIDER_CONTRIBUTION_SURFACES,
    },
    FeedbackSurfaceSpec {
        capability: CI_FAILURE_LOCALIZE_CAPABILITY_ID_V1,
        use_case: CI_FAILURE_LOCALIZE_USE_CASE_ID_V1,
        request_schema: "schema.application.feedback.ci-failure-localize.request",
        result_schema: "schema.application.feedback.ci-failure-localize.result",
        result_revision: 1,
        operation: "ci_failure_localize",
        summary: "Localize a reported CI failure",
        description: "Contribute anchored CI localization to feedback_advisory_cycle without running CI or exposing an independent orchestration path.",
        example: "Localize this reported CI failure",
        paginated: false,
        surfaces: &ADVISORY_PROVIDER_CONTRIBUTION_SURFACES,
    },
    FeedbackSurfaceSpec {
        capability: PROXIMITY_CAPABILITY_ID_V1,
        use_case: PROXIMITY_USE_CASE_ID_V1,
        request_schema: "schema.application.feedback.proximity.request",
        result_schema: "schema.application.feedback.proximity.result",
        result_revision: 1,
        operation: "feedback_proximity",
        summary: "Inspect advisory concurrent-work proximity",
        description: "Contribute immediate or configured-threshold proximity evidence to feedback_advisory_cycle without locks, scheduling, continuation, or an independent orchestration path.",
        example: "Inspect concurrent-work proximity for this branch",
        paginated: false,
        surfaces: &PROXIMITY_READ_SURFACES,
    },
];

pub fn feedback_surface_catalog_contribution()
-> Result<CatalogContributionV1, ApplicationContractError> {
    feedback_surface_catalog_contribution_with(SchemaBodyMaterialization::Materialize)
}

pub(crate) fn feedback_surface_catalog_contribution_with(
    materialize: SchemaBodyMaterialization,
) -> Result<CatalogContributionV1, ApplicationContractError> {
    let mut capabilities = Vec::with_capacity(FEEDBACK_SPECS.len());
    let mut bindings =
        Vec::with_capacity(FEEDBACK_SPECS.iter().map(|spec| spec.surfaces.len()).sum());

    for spec in &FEEDBACK_SPECS {
        let capability_id = CapabilityId::new(spec.capability)?;
        let (spec_bindings, binding_ids) =
            match ApplicationSurfaceOperation::from_catalog_name(spec.operation) {
                Some(operation) => current_application_bindings(
                    &capability_id,
                    operation,
                    spec.surfaces.iter().copied(),
                )?,
                None => current_bindings(
                    &capability_id,
                    spec.operation,
                    spec.surfaces.iter().copied(),
                )?,
            };
        bindings.extend(spec_bindings);
        capabilities.push(capability(spec, capability_id, binding_ids)?);
    }

    let contribution = CatalogContributionV1::new(CatalogContributionInputV1::new(
        ContributionId::new("contribution.application.feedback-surface")?,
        Vec::new(),
        capabilities,
        bindings,
    ))?;
    attach_schema_bodies(contribution, materialize, feedback_executable_schemas)
}

/// Rust-owned request/result schema bodies for the eight mounted feedback
/// operations.
///
/// Handle-based reads admit one daemon-minted opaque handle
/// ([`FeedbackHandleRequestV1`]); `test_results` has its own exact empty wire
/// request because the admitted project scope selects the retained run. Each
/// registered pair is the exact payload type that its mounted runtime
/// serializes.
fn feedback_executable_schemas(
    contribution: &CatalogContributionV1,
) -> Result<Vec<ExecutableSchemaAuthority>, ApplicationContractError> {
    let mut schemas = Vec::new();
    macro_rules! add {
        ($capability:expr, $request:ty, $result:ty) => {
            schemas.push(feedback_executable_schema::<$request, $result>(
                contribution,
                $capability,
                concat!("tracedecay_contracts::feedback::", stringify!($request)),
                concat!("tracedecay_contracts::feedback::", stringify!($result)),
            )?)
        };
    }
    add!(
        FEEDBACK_DIAGNOSTICS_CAPABILITY_ID_V1,
        FeedbackHandleRequestV1,
        FeedbackDiagnosticsReadResultV1
    );
    add!(
        FEEDBACK_GET_CAPABILITY_ID_V1,
        FeedbackHandleRequestV1,
        FeedbackGetResultV1
    );
    add!(
        FEEDBACK_EXPAND_CAPABILITY_ID_V1,
        FeedbackHandleRequestV1,
        FeedbackExpandResultV1
    );
    add!(
        FEEDBACK_LIST_CAPABILITY_ID_V1,
        FeedbackHandleRequestV1,
        FeedbackListResultV1
    );
    add!(
        "capability.application.feedback.impact",
        FeedbackHandleRequestV1,
        CanonicalFeedbackImpactProjectionV1
    );
    add!(
        "capability.application.feedback.affected-tests",
        FeedbackHandleRequestV1,
        CanonicalAffectedTestsProjectionV1
    );
    add!(
        "capability.application.feedback.test-results",
        TestResultsSurfaceRequestV1,
        TestResultsResultV1
    );
    add!(
        ADVISORY_CYCLE_CAPABILITY_ID_V1,
        FeedbackAdvisoryCycleSurfaceRequestV1,
        FeedbackAdvisoryCycleSurfaceResultV1
    );
    add!(
        PROXIMITY_CAPABILITY_ID_V1,
        FeedbackProximityReadRequestV1,
        FeedbackProximityReadResultV1
    );
    Ok(schemas)
}

fn feedback_executable_schema<Request, Response>(
    contribution: &CatalogContributionV1,
    capability: &str,
    request_rust_type_path: &'static str,
    result_rust_type_path: &'static str,
) -> Result<ExecutableSchemaAuthority, ApplicationContractError>
where
    Request: JsonSchema,
    Response: JsonSchema,
{
    capability_executable_schema::<Request, Response>(
        contribution,
        &CapabilityId::new(capability)?,
        "feedback schema capability",
        request_rust_type_path,
        result_rust_type_path,
    )
}

pub fn feedback_surface_handler_descriptors()
-> Result<Vec<ApplicationHandlerDescriptor>, ApplicationContractError> {
    FEEDBACK_SPECS.iter().map(handler_descriptor).collect()
}

pub fn feedback_surface_operation(
    name: &str,
) -> Result<Option<ApplicationOperation>, ApplicationContractError> {
    FEEDBACK_SPECS
        .iter()
        .find(|spec| spec.operation == name)
        .map(application_operation)
        .transpose()
}

/// Exact feedback-read operation set consumed by `FeedbackReadService`.
pub fn feedback_read_operations() -> Result<FeedbackReadOperationsV1, ApplicationContractError> {
    FeedbackReadOperationsV1::new(
        application_operation(&FEEDBACK_SPECS[0])?,
        application_operation(&FEEDBACK_SPECS[1])?,
        application_operation(&FEEDBACK_SPECS[2])?,
        application_operation(&FEEDBACK_SPECS[3])?,
    )
}

fn capability(
    spec: &FeedbackSurfaceSpec,
    capability_id: CapabilityId,
    binding_ids: Vec<BindingId>,
) -> Result<CapabilityManifestV1, ApplicationContractError> {
    Ok(application_capability_manifest(
        ApplicationCapabilityManifestInput {
            capability_id,
            use_case_id: UseCaseId::new(spec.use_case)?,
            routing: RoutingContractV1::new(
                1,
                spec.summary,
                spec.description,
                vec![spec.example.to_owned()],
            )?,
            request_schema: schema(spec.request_schema, 1)?,
            result_schema: schema(spec.result_schema, spec.result_revision)?,
            effect: EffectClass::Read,
            scope: ScopeRequirement::new(vec![ScopeDimension::Project, ScopeDimension::Branch])?,
            denied_disclosure: DeniedDisclosurePolicy::Indistinguishable,
            privacy: PrivacyClass::ScopedMetadata,
            lifecycle: LifecycleClass::Resumable,
            streaming: StreamingContract::Unsupported,
            cancellation: CancellationContract::cooperative(vec![
                CancellationPoint::BeforeAdmission,
                CancellationPoint::BeforeRead,
                CancellationPoint::DuringRead,
            ])?,
            deadline: DeadlineContract::new(15_000, DeadlineBehavior::ReturnOperationReceipt)?,
            pagination: if spec.paginated {
                Some(PaginationContract::new(10, 100, 60_000)?)
            } else {
                None
            },
            inverse: None,
            authority_revalidation: RevalidationContract::required(vec![
                RevalidationPoint::Authority,
                RevalidationPoint::Scope,
                RevalidationPoint::Policy,
                RevalidationPoint::Configuration,
            ])?,
            terminal_states: TerminalStateContract::new(vec![
                TerminalState::Completed,
                TerminalState::Cancelled,
                TerminalState::TimedOut,
                TerminalState::Failed,
                TerminalState::Unavailable,
                TerminalState::Partial,
            ])?,
            availability: AvailabilityContract::Available,
            binding_ids,
            profile_eligibility: if !spec.surfaces.is_empty() {
                application_profile_ids(if spec.operation == "test_results" {
                    &[
                        APPLICATION_DEFAULT_PROFILE_ID,
                        APPLICATION_COMPACT_PROFILE_ID,
                    ]
                } else {
                    &[APPLICATION_DEFAULT_PROFILE_ID]
                })?
            } else {
                Vec::new()
            },
            required_features: Vec::new(),
        },
    )?)
}

fn handler_descriptor(
    spec: &FeedbackSurfaceSpec,
) -> Result<ApplicationHandlerDescriptor, ApplicationContractError> {
    let result_schema = schema(spec.result_schema, spec.result_revision)?;
    ApplicationHandlerDescriptor::for_catalog_operation(
        spec.operation,
        if spec.operation == "test_results" {
            "service.application.primitive"
        } else {
            "service.application.feedback"
        },
        application_operation(spec)?,
        schema(spec.request_schema, 1)?,
        result_schema,
    )
}

fn application_operation(
    spec: &FeedbackSurfaceSpec,
) -> Result<ApplicationOperation, ApplicationContractError> {
    let result_schema = schema(spec.result_schema, spec.result_revision)?;
    Ok(ApplicationOperation::new(
        CapabilityId::new(spec.capability)?,
        UseCaseId::new(spec.use_case)?,
        ResultContractRef::from_schema(&result_schema),
        true,
    ))
}

fn schema(id: &str, revision: u32) -> Result<SchemaRef, ApplicationContractError> {
    Ok(SchemaRef::new(SchemaId::new(id)?, revision)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn property_keys(body: &Value) -> Vec<&str> {
        let mut keys = body["properties"]
            .as_object()
            .map_or_default(|properties| properties.keys().map(String::as_str).collect::<Vec<_>>());
        keys.sort_unstable();
        keys
    }

    #[test]
    fn mounted_test_results_and_advisory_cycle_have_exact_executable_schemas() {
        let contribution = feedback_surface_catalog_contribution().expect("contribution");
        for (capability, request_title, request_keys, result_title, result_keys) in [
            (
                "capability.application.feedback.test-results",
                "TestResultsSurfaceRequestV1",
                vec![],
                "TestResultsResultV1",
                vec![
                    "available_results",
                    "code_generation_id",
                    "completed",
                    "exit_code",
                    "failed",
                    "finished_at",
                    "head_commit_id",
                    "ignored",
                    "operation_id",
                    "passed",
                    "receipt",
                    "result_offset",
                    "results",
                    "session_id",
                    "started_at",
                    "termination",
                    "total",
                ],
            ),
            (
                ADVISORY_CYCLE_CAPABILITY_ID_V1,
                "FeedbackAdvisoryCycleSurfaceRequestV1",
                vec!["document_uri"],
                "FeedbackAdvisoryCycleSurfaceResultV1",
                vec!["cycle", "finding_handles", "read_handles"],
            ),
        ] {
            let capability = CapabilityId::new(capability).expect("capability ID");
            let schema = contribution
                .executable_schema(&capability)
                .unwrap_or_else(|| panic!("{capability} requires the exact mounted wire schema"));
            let request = schema.request_schema().body();
            let result = schema.result_schema().body();
            assert_eq!(request["title"], request_title, "{capability}");
            assert_eq!(property_keys(request), request_keys, "{capability}");
            assert_eq!(result["title"], result_title, "{capability}");
            assert_eq!(property_keys(result), result_keys, "{capability}");
        }
    }
}
