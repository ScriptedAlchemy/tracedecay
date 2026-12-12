//! Public read-only Git intelligence and preview/apply surface bindings.
//!
//! Internal `stage_hunks` / `unstage_hunks` capabilities remain
//! application-only (no surface bindings). Adapters expose only `git_preview`
//! and `git_apply`; query status/diff/history/blame/hunk reads are callable
//! independently and expose no mutation capability.

use schemars::JsonSchema;
use tracedecay_domain::{GitIndexPreviewV1, GitIndexTransactionReceiptV1};
use tracedecay_tool_catalog::{
    ApplicationSurfaceOperation, AvailabilityContract, BindingId, BindingSurface,
    CancellationContract, CapabilityId, CapabilityManifestV1, CatalogContributionInputV1,
    CatalogContributionV1, ContributionId, DeadlineContract, DeniedDisclosurePolicy, EffectClass,
    ExecutableSchemaAuthority, LifecycleClass, PrivacyClass, ProfileId, RevalidationContract,
    RevalidationPoint, RoutingContractV1, SchemaId, SchemaRef, ScopeDimension, ScopeRequirement,
    StreamingContract, TerminalStateContract, UseCaseId,
};

use super::effect_surface::{cancellation_points, deadline_behavior, terminal_states};
use crate::capability_manifest::{
    ApplicationCapabilityManifestInput, application_capability_manifest,
};
use crate::current_application_bindings;
use crate::error::ApplicationContractError;
use crate::git::{
    GITHUB_STACK_SIGNAL_EXPAND_OPERATION, GitApplySurfaceRequest, GitBlameSurfaceRequest,
    GitDiffSurfaceRequest, GitHistorySurfaceRequest, GitHubStackSignalExpandSurfaceRequest,
    GitHubStackSignalExpandSurfaceResultV1, GitHunksSurfaceRequest, GitPreviewSurfaceRequest,
    GitReadResultV1, GitStatusSurfaceRequest,
};
use crate::handlers::{
    ApplicationHandlerDescriptor, ApplicationOperation, capability_executable_schema,
};
use crate::result::ResultContractRef;
use crate::retrieval::catalog::APPLICATION_DEFAULT_PROFILE_ID;
use crate::schema_bodies::{SchemaBodyMaterialization, attach_schema_bodies};

pub(super) struct SurfaceSpec {
    pub(super) operation: &'static str,
    pub(super) capability: &'static str,
    pub(super) use_case: &'static str,
    pub(super) request_schema: &'static str,
    pub(super) result_schema: &'static str,
    pub(super) effect: EffectClass,
    pub(super) summary: &'static str,
    pub(super) description: &'static str,
    pub(super) example: &'static str,
    pub(super) surfaces: &'static [BindingSurface],
}

pub(super) fn surface_capability(
    spec: &SurfaceSpec,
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
            request_schema: surface_schema(spec.request_schema)?,
            result_schema: surface_schema(spec.result_schema)?,
            effect: spec.effect,
            scope: ScopeRequirement::new(vec![
                ScopeDimension::Project,
                ScopeDimension::Repository,
                ScopeDimension::Worktree,
            ])?,
            denied_disclosure: DeniedDisclosurePolicy::Indistinguishable,
            privacy: PrivacyClass::ScopedMetadata,
            lifecycle: LifecycleClass::Resumable,
            streaming: StreamingContract::Unsupported,
            cancellation: CancellationContract::cooperative(cancellation_points(spec.effect))?,
            deadline: DeadlineContract::new(30_000, deadline_behavior(spec.effect))?,
            pagination: None,
            inverse: None,
            // Each spec remains a separate capability; sharing this manifest
            // construction never merges grants or effects between operations.
            authority_revalidation: RevalidationContract::required(vec![
                RevalidationPoint::Authority,
                RevalidationPoint::Scope,
                RevalidationPoint::Policy,
                RevalidationPoint::Configuration,
                RevalidationPoint::ExpectedState,
            ])?,
            terminal_states: TerminalStateContract::new(terminal_states(spec.effect))?,
            availability: AvailabilityContract::Available,
            binding_ids,
            profile_eligibility: vec![ProfileId::new(APPLICATION_DEFAULT_PROFILE_ID)?],
            required_features: Vec::new(),
        },
    )?)
}

pub(super) fn surface_handler_descriptor(
    spec: &SurfaceSpec,
    service_id: &'static str,
) -> Result<ApplicationHandlerDescriptor, ApplicationContractError> {
    let result_schema = surface_schema(spec.result_schema)?;
    ApplicationHandlerDescriptor::for_catalog_operation(
        spec.operation,
        service_id,
        ApplicationOperation::new(
            CapabilityId::new(spec.capability)?,
            UseCaseId::new(spec.use_case)?,
            ResultContractRef::from_schema(&result_schema),
            true,
        ),
        surface_schema(spec.request_schema)?,
        result_schema,
    )
}

pub(super) fn surface_operation(
    specs: &[SurfaceSpec],
    name: &str,
) -> Result<Option<ApplicationOperation>, ApplicationContractError> {
    specs
        .iter()
        .find(|spec| spec.operation == name)
        .map(|spec| {
            let result_schema = surface_schema(spec.result_schema)?;
            Ok(ApplicationOperation::new(
                CapabilityId::new(spec.capability)?,
                UseCaseId::new(spec.use_case)?,
                ResultContractRef::from_schema(&result_schema),
                true,
            ))
        })
        .transpose()
}

pub(super) fn surface_schema(id: &str) -> Result<SchemaRef, ApplicationContractError> {
    Ok(SchemaRef::new(SchemaId::new(id)?, 1)?)
}

pub(super) fn surface_spec<'a>(
    specs: &'a [SurfaceSpec],
    operation: &str,
    missing_field: &'static str,
) -> Result<&'a SurfaceSpec, ApplicationContractError> {
    specs.iter().find(|spec| spec.operation == operation).ok_or(
        ApplicationContractError::Inconsistent {
            field: missing_field,
        },
    )
}

pub(super) fn surface_executable_schema<Request, Response>(
    specs: &[SurfaceSpec],
    contribution: &CatalogContributionV1,
    operation: &str,
    missing_field: &'static str,
    capability_field: &'static str,
    request_rust_type_path: &'static str,
    result_rust_type_path: &'static str,
) -> Result<ExecutableSchemaAuthority, ApplicationContractError>
where
    Request: JsonSchema,
    Response: JsonSchema,
{
    let spec = surface_spec(specs, operation, missing_field)?;
    capability_executable_schema::<Request, Response>(
        contribution,
        &CapabilityId::new(spec.capability)?,
        capability_field,
        request_rust_type_path,
        result_rust_type_path,
    )
}

const CLI_MCP_SURFACES: [BindingSurface; 2] = [BindingSurface::Cli, BindingSurface::Mcp];
const TRANSPORT_SURFACES: [BindingSurface; 3] = [
    BindingSurface::Cli,
    BindingSurface::Mcp,
    BindingSurface::Http,
];
const SURFACE_SPECS: [SurfaceSpec; 8] = [
    SurfaceSpec {
        capability: "capability.application.git.status",
        use_case: "use-case.application.git.status",
        request_schema: "schema.application.git.status.request",
        result_schema: "schema.application.git.status.result",
        operation: "git_status",
        effect: EffectClass::Read,
        summary: "Read typed Git status",
        description: "Read bounded typed status for one exact admitted project worktree.",
        example: "Show typed Git status for this project",
        surfaces: &TRANSPORT_SURFACES,
    },
    SurfaceSpec {
        capability: "capability.application.git.diff",
        use_case: "use-case.application.git.diff",
        request_schema: "schema.application.git.diff.request",
        result_schema: "schema.application.git.diff.result",
        operation: "git_diff",
        effect: EffectClass::Read,
        summary: "Read a typed Git diff",
        description: "Read one bounded working-tree, staged, or exact commit-range diff.",
        example: "Show the typed staged Git diff",
        surfaces: &TRANSPORT_SURFACES,
    },
    SurfaceSpec {
        capability: "capability.application.git.history",
        use_case: "use-case.application.git.history",
        request_schema: "schema.application.git.history.request",
        result_schema: "schema.application.git.history.result",
        operation: "git_history",
        effect: EffectClass::Read,
        summary: "Read bounded Git history",
        description: "Read bounded typed commit history for one exact admitted project worktree.",
        example: "Show recent typed Git history",
        surfaces: &TRANSPORT_SURFACES,
    },
    SurfaceSpec {
        capability: "capability.application.git.blame",
        use_case: "use-case.application.git.blame",
        request_schema: "schema.application.git.blame.request",
        result_schema: "schema.application.git.blame.result",
        operation: "git_blame",
        effect: EffectClass::Read,
        summary: "Read typed Git blame",
        description: "Read bounded typed line provenance for one admitted path.",
        example: "Show typed Git blame for this file",
        surfaces: &TRANSPORT_SURFACES,
    },
    SurfaceSpec {
        capability: "capability.application.git.hunks",
        use_case: "use-case.application.git.hunks",
        request_schema: "schema.application.git.hunks.request",
        result_schema: "schema.application.git.hunks.result",
        operation: "git_hunks",
        effect: EffectClass::Read,
        summary: "Read typed Git hunk references",
        description: "Mint bounded HunkRef evidence from one working-tree or staged diff.",
        example: "List typed hunk references for the staged diff",
        surfaces: &TRANSPORT_SURFACES,
    },
    SurfaceSpec {
        capability: "capability.application.git.preview",
        use_case: "use-case.application.git.preview",
        request_schema: "schema.application.git.preview.request",
        result_schema: "schema.application.git.preview.result",
        operation: "git_preview",
        effect: EffectClass::Preview,
        summary: "Preview Git index mutations",
        description: "Build an immutable preview for selected index mutations with CAS evidence.",
        example: "Preview staging these hunks",
        surfaces: &CLI_MCP_SURFACES,
    },
    SurfaceSpec {
        capability: "capability.application.git.apply",
        use_case: "use-case.application.git.apply",
        request_schema: "schema.application.git.apply.request",
        result_schema: "schema.application.git.apply.result",
        operation: "git_apply",
        // Public apply is a facade over preview-bound stage/unstage/commit.
        // The exact Git-index effect class is fixed by the preview identity.
        effect: EffectClass::Administrative,
        summary: "Apply a Git index preview",
        description: "Apply one exact preview identity through daemon-serialized index transactions.",
        example: "Apply the previewed Git index mutation",
        surfaces: &CLI_MCP_SURFACES,
    },
    SurfaceSpec {
        capability: "capability.application.github-stack.signal-expand",
        use_case: "use-case.application.github-stack.signal-expand",
        request_schema: "schema.application.github-stack.signal-expand.request",
        result_schema: "schema.application.github-stack.signal-expand.result",
        operation: GITHUB_STACK_SIGNAL_EXPAND_OPERATION,
        effect: EffectClass::Read,
        summary: "Expand one admitted GitHub stack signal",
        description: "Authorize and expand an exact durable GitHub stack signal, or select the oldest pending signal for the admitted actor and scope, with an optional delivery-watermark guard.",
        example: "Expand this admitted GitHub stack signal",
        surfaces: &TRANSPORT_SURFACES,
    },
];

/// Catalog contribution for public Git read and preview/apply bindings.
pub fn git_surface_catalog_contribution() -> Result<CatalogContributionV1, ApplicationContractError>
{
    git_surface_catalog_contribution_with(SchemaBodyMaterialization::Materialize)
}

pub(crate) fn git_surface_catalog_contribution_with(
    materialize: SchemaBodyMaterialization,
) -> Result<CatalogContributionV1, ApplicationContractError> {
    let mut capabilities = Vec::with_capacity(SURFACE_SPECS.len());
    let mut bindings = Vec::new();

    for spec in &SURFACE_SPECS {
        let capability_id = CapabilityId::new(spec.capability)?;
        let operation = ApplicationSurfaceOperation::from_catalog_name(spec.operation).ok_or(
            ApplicationContractError::Inconsistent {
                field: "Git surface operation",
            },
        )?;
        let (spec_bindings, binding_ids) =
            current_application_bindings(&capability_id, operation, spec.surfaces.iter().copied())?;
        bindings.extend(spec_bindings);
        capabilities.push(surface_capability(spec, capability_id, binding_ids)?);
    }

    let contribution = CatalogContributionV1::new(CatalogContributionInputV1::new(
        ContributionId::new("contribution.application.git-surface")?,
        Vec::new(),
        capabilities,
        bindings,
    ))?;
    attach_schema_bodies(contribution, materialize, git_executable_schemas)
}

/// Rust-owned request/result schema bodies for every public Git surface.
///
/// The shared `public_wire` types are the single wire authority: root
/// transport parsing admits them and SDK generation emits them, so neither
/// can drift from the other.
fn git_executable_schemas(
    contribution: &CatalogContributionV1,
) -> Result<Vec<ExecutableSchemaAuthority>, ApplicationContractError> {
    let mut schemas = Vec::with_capacity(SURFACE_SPECS.len());
    macro_rules! add {
        ($operation:literal, $request:ty, GitIndexPreviewV1) => {
            schemas.push(surface_executable_schema::<$request, GitIndexPreviewV1>(
                &SURFACE_SPECS,
                contribution,
                $operation,
                "git schema operation",
                "git schema capability",
                concat!("tracedecay_contracts::git::", stringify!($request)),
                "tracedecay_domain::GitIndexPreviewV1",
            )?)
        };
        ($operation:literal, $request:ty, GitIndexTransactionReceiptV1) => {
            schemas.push(surface_executable_schema::<
                $request,
                GitIndexTransactionReceiptV1,
            >(
                &SURFACE_SPECS,
                contribution,
                $operation,
                "git schema operation",
                "git schema capability",
                concat!("tracedecay_contracts::git::", stringify!($request)),
                "tracedecay_domain::GitIndexTransactionReceiptV1",
            )?)
        };
        ($operation:literal, $request:ty, $result:ty) => {
            schemas.push(surface_executable_schema::<$request, $result>(
                &SURFACE_SPECS,
                contribution,
                $operation,
                "git schema operation",
                "git schema capability",
                concat!("tracedecay_contracts::git::", stringify!($request)),
                concat!("tracedecay_contracts::git::", stringify!($result)),
            )?)
        };
    }
    add!("git_status", GitStatusSurfaceRequest, GitReadResultV1);
    add!("git_diff", GitDiffSurfaceRequest, GitReadResultV1);
    add!("git_history", GitHistorySurfaceRequest, GitReadResultV1);
    add!("git_blame", GitBlameSurfaceRequest, GitReadResultV1);
    add!("git_hunks", GitHunksSurfaceRequest, GitReadResultV1);
    add!("git_preview", GitPreviewSurfaceRequest, GitIndexPreviewV1);
    add!(
        "git_apply",
        GitApplySurfaceRequest,
        GitIndexTransactionReceiptV1
    );
    add!(
        "github_stack_signal_expand",
        GitHubStackSignalExpandSurfaceRequest,
        GitHubStackSignalExpandSurfaceResultV1
    );
    Ok(schemas)
}

pub fn git_surface_handler_descriptors()
-> Result<Vec<ApplicationHandlerDescriptor>, ApplicationContractError> {
    SURFACE_SPECS
        .iter()
        .map(|spec| surface_handler_descriptor(spec, "service.application.git"))
        .collect()
}
/// Resolve one public Git-surface operation to the exact capability and use
/// case a daemon-minted request grant must name.
pub fn git_surface_operation(
    name: &str,
) -> Result<Option<ApplicationOperation>, ApplicationContractError> {
    surface_operation(&SURFACE_SPECS, name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_git_bindings_include_reads_and_exclude_internal_index_steps() {
        let contribution = git_surface_catalog_contribution().expect("contribution");
        let operations: Vec<_> = contribution
            .bindings()
            .iter()
            .map(|binding| binding.operation().as_str().to_owned())
            .collect();
        for expected in [
            "git_status",
            "git_diff",
            "git_history",
            "git_blame",
            "git_hunks",
            "git_preview",
            "git_apply",
        ] {
            assert!(operations.iter().any(|name| name == expected), "{expected}");
        }
        assert!(
            !operations
                .iter()
                .any(|name| { name.contains("stage_hunks") || name.contains("unstage_hunks") })
        );
        assert!(contribution.bindings().iter().all(|binding| {
            binding.surface() != BindingSurface::Http
                || !matches!(binding.operation().as_str(), "git_preview" | "git_apply")
        }));
        for operation in [
            "git_status",
            "git_diff",
            "git_history",
            "git_blame",
            "git_hunks",
        ] {
            assert!(contribution.bindings().iter().any(|binding| {
                binding.operation().as_str() == operation
                    && binding.surface() == BindingSurface::Http
            }));
        }
    }

    #[test]
    fn handler_descriptors_keep_git_service_and_declaration_order() {
        let contribution = git_surface_catalog_contribution().expect("contribution");
        let descriptors = git_surface_handler_descriptors().expect("descriptors");
        assert_eq!(descriptors.len(), SURFACE_SPECS.len());
        assert_eq!(contribution.capabilities().len(), SURFACE_SPECS.len());

        for (descriptor, spec) in descriptors.iter().zip(SURFACE_SPECS.iter()) {
            assert_eq!(
                descriptor.service_id().expect("service id").as_str(),
                "service.application.git"
            );
            assert_eq!(
                descriptor.operation().capability_id().as_str(),
                spec.capability
            );
            let capability_id = CapabilityId::new(spec.capability).expect("capability id");
            let capability = contribution
                .capabilities()
                .iter()
                .find(|capability| capability.capability_id() == &capability_id)
                .expect("catalog capability");
            assert_eq!(capability.effect(), spec.effect);
            assert!(capability.availability().is_callable());
        }
    }
}
