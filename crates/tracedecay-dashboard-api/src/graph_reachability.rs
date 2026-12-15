//! On-demand reachability evidence. The graph and the worktree have separate
//! read grants and different notions of reachability.
use axum::Json;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::path::Path;
use tracedecay_code_index::graph_projection::CodeGraphSymbolSummaryV1;
use tracedecay_code_index::source_walk::source_walk;
use tracedecay_code_index::unmounted_files::{EcosystemStatus, ProjectAudit, audit_project};
use tracedecay_contracts::{RequestAdmission, now_micros};
use tracedecay_domain::code_intelligence::NodeKind;
use tracedecay_domain::{IndexPathPolicyV1, validate_code_logical_path};
use tracedecay_graph_query::{CodeGraphReadAdmissionRequest, CodeGraphReadError};
use tracedecay_runtime_core::native_runtime;
use tracedecay_session_memory::context::{RequestInterruption, run_deadline_signal_interruptible};
use tracedecay_tool_catalog::ApplicationSurfaceOperation;

use super::StructureReadV1;
use crate::graph_service::{GraphReadAdmissionOperation, admitted_graph, graph_query_read_error};
use crate::read_model::{
    DashboardCoverageCompletenessV1, DashboardCoverageV1, DashboardDomainStateV1,
    DashboardEnvelopeV1, DashboardFreshnessV1, DashboardScopeV1, DashboardVersionV1,
};
use crate::util::JsonQuery;
use crate::{DashboardHttpRequestControlV1, DashboardState, RequestControl};

const INVENTORY_LIMIT: usize = 1_000;
const AUDIT_MAX_ENTRIES: usize = 100_000;
const AUDIT_MAX_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Deserialize)]
pub(super) struct ReachabilityParams {
    project_id: Option<String>,
}

#[derive(Debug, Serialize, JsonSchema)]
struct ReachabilityCandidateV1 {
    id: String,
    path: String,
    name: String,
    #[schemars(range(min = 1))]
    line: u32,
}

#[derive(Debug, Serialize, JsonSchema)]
struct UnmountedFileV1 {
    path: String,
    package: String,
    manifest: String,
    ecosystem: String,
}

#[derive(Debug, Serialize, JsonSchema)]
pub(crate) struct ReachabilityMeasurementV1 {
    graph_generation: String,
    #[schemars(length(max = INVENTORY_LIMIT))]
    candidates: Vec<ReachabilityCandidateV1>,
    #[schemars(length(max = INVENTORY_LIMIT))]
    unmounted: Vec<UnmountedFileV1>,
    limitations: Vec<String>,
}

#[tracing::instrument(name = "dashboard_api.graph.reachability", level = "trace", skip_all)]
pub(super) async fn reachability(
    State(state): State<DashboardState>,
    RequestControl(control): RequestControl,
    JsonQuery(params): JsonQuery<ReachabilityParams>,
) -> Response {
    // The store's host path is not part of a public source address.
    let scope = DashboardScopeV1 {
        project_id: state.project_id.clone(),
        storage_mode: state.storage_mode.clone(),
        store_root: String::new(),
    };
    let result = run_deadline_signal_interruptible(
        &control.deadline(),
        control.cancellation(),
        measure(&state, &control, params),
    )
    .await;
    let result = match result {
        Ok(result) => result,
        Err(RequestInterruption::Cancelled) => Err(CodeGraphReadError::Cancelled),
        Err(RequestInterruption::DeadlineExceeded) => {
            control.cancellation().cancel(now_micros());
            Err(CodeGraphReadError::TimedOut)
        }
    };
    let (status, envelope) = match result {
        Ok(measurement) => {
            let graph_version = Some(measurement.graph_generation.clone());
            // Neither a row count nor a zero establishes a denominator for
            // static reachability across all languages and external callers.
            let coverage = DashboardCoverageV1 {
                completeness: DashboardCoverageCompletenessV1::Partial,
                omission_reasons: measurement.limitations.clone(),
                ..DashboardCoverageV1::unknown()
            };
            let envelope = DashboardEnvelopeV1::new(
                scope,
                DashboardDomainStateV1::Partial,
                coverage,
                DashboardFreshnessV1::fresh_now(),
                StructureReadV1::Measured { measurement },
            )
            .with_version(DashboardVersionV1 {
                graph_version,
                entity_version: None,
            });
            (StatusCode::OK, envelope)
        }
        Err(error) => refusal(scope, error),
    };
    (
        status,
        [(header::CACHE_CONTROL, "no-store")],
        Json(envelope),
    )
        .into_response()
}

fn refusal(
    scope: DashboardScopeV1,
    error: CodeGraphReadError,
) -> (
    StatusCode,
    DashboardEnvelopeV1<StructureReadV1<ReachabilityMeasurementV1>>,
) {
    // Storage and source diagnostics can include absolute checkout paths.
    let (status, reason, detail) = match error {
        CodeGraphReadError::Denied => {
            return (
                StatusCode::FORBIDDEN,
                DashboardEnvelopeV1::denied(
                    scope,
                    StructureReadV1::Unmeasured {
                        reason: "graph_read_denied",
                        detail: "Reachability is not authorized for this project.".to_owned(),
                    },
                ),
            );
        }
        CodeGraphReadError::Cancelled => (
            StatusCode::REQUEST_TIMEOUT,
            "graph_request_cancelled",
            "The reachability request was cancelled.",
        ),
        CodeGraphReadError::TimedOut => (
            StatusCode::GATEWAY_TIMEOUT,
            "graph_request_timed_out",
            "The reachability scan exceeded its deadline.",
        ),
        CodeGraphReadError::BudgetExhausted { .. } => (
            StatusCode::SERVICE_UNAVAILABLE,
            "graph_read_budget_exhausted",
            "The verified graph exceeds the reachability scan budget.",
        ),
        CodeGraphReadError::Stale { .. } => (
            StatusCode::SERVICE_UNAVAILABLE,
            "graph_generation_stale",
            "The graph is stale. Refresh after indexing completes.",
        ),
        CodeGraphReadError::Corrupt { .. } | CodeGraphReadError::ResetRequired { .. } => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                DashboardEnvelopeV1::new(
                    scope,
                    DashboardDomainStateV1::Error,
                    DashboardCoverageV1::unknown(),
                    DashboardFreshnessV1::unknown(),
                    StructureReadV1::Failed {
                        code: "reachability_read_failed",
                        detail:
                            "The verified graph needs repair before reachability can be measured."
                                .to_owned(),
                        retryable: false,
                    },
                ),
            );
        }
        _ => (
            StatusCode::SERVICE_UNAVAILABLE,
            "graph_authority_unavailable",
            "The selected project's verified graph or reachability evidence is unavailable.",
        ),
    };
    (
        status,
        DashboardEnvelopeV1::new(
            scope,
            DashboardDomainStateV1::Unknown,
            DashboardCoverageV1::unknown(),
            DashboardFreshnessV1::unknown(),
            StructureReadV1::Unmeasured {
                reason,
                detail: detail.to_owned(),
            },
        ),
    )
}

async fn measure(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
    params: ReachabilityParams,
) -> Result<ReachabilityMeasurementV1, CodeGraphReadError> {
    let scope = state
        .resolved_scope
        .as_ref()
        .ok_or(CodeGraphReadError::MissingRegistry)?;
    if state.project_id.as_deref() != Some(scope.project_id.as_str())
        || params
            .project_id
            .as_deref()
            .is_some_and(|id| id != scope.project_id.as_str())
    {
        return Err(CodeGraphReadError::Denied);
    }
    let graph = admitted_graph(state, control, ApplicationSurfaceOperation::DeadCode).await?;
    if !graph
        .request_context()
        .scope()
        .identifies_same_checkout(scope)
    {
        return Err(CodeGraphReadError::Denied);
    }
    if graph.freshness().is_stale() {
        return Err(CodeGraphReadError::Stale {
            detail: "last complete generation".to_owned(),
        });
    }
    let graph_generation = graph.generation().as_str().to_owned();
    let symbols = native_runtime::on_blocking_pool(async move {
        graph
            .find_dead_code(
                &[NodeKind::Function, NodeKind::Method],
                true,
                None,
                INVENTORY_LIMIT,
            )
            .await
    })
    .await
    .map_err(|detail| CodeGraphReadError::Unavailable { detail })?
    .map_err(graph_query_read_error)?;
    let mut measurement = ReachabilityMeasurementV1 {
        graph_generation,
        candidates: Vec::new(),
        unmounted: Vec::new(),
        limitations: vec![
            "Static candidates lack indexed incoming references. Unresolved calls, dynamic dispatch and external users can change the result. This cannot prove code is dead.".to_owned(),
        ],
    };
    if symbols.len() == INVENTORY_LIMIT {
        measurement.limitations.push(format!(
            "Candidate limit of {INVENTORY_LIMIT} reached. Additional candidates may exist."
        ));
    }
    let reported = symbols.len();
    measurement.candidates = symbols.into_iter().filter_map(candidate).collect();
    if measurement.candidates.len() < reported {
        measurement.limitations.push(
            "Candidates without safe project-relative source locations were omitted.".to_owned(),
        );
    }
    match audit(state, control).await {
        Ok(audit) => measurement.add_audit(audit),
        Err(reason) => measurement.limitations.push(reason.to_owned()),
    }
    Ok(measurement)
}

fn relative(path: &str) -> bool {
    validate_code_logical_path(path).is_ok() && !path.contains(":/")
}

fn candidate(symbol: CodeGraphSymbolSummaryV1) -> Option<ReachabilityCandidateV1> {
    let path = symbol.binding?.logical_path?;
    let metadata = symbol.metadata?;
    if !relative(&path)
        || metadata.simple_name.starts_with(['/', '\\'])
        || metadata.simple_name.contains(":\\")
        || metadata.simple_name.contains(":/")
    {
        return None;
    }
    Some(ReachabilityCandidateV1 {
        id: symbol.occurrence.as_str().to_owned(),
        path,
        name: metadata.simple_name,
        line: metadata.start_line.checked_add(1)?,
    })
}

async fn audit(
    state: &DashboardState,
    control: &DashboardHttpRequestControlV1,
) -> Result<ProjectAudit, &'static str> {
    const UNAVAILABLE: &str =
        "Unmounted files were not audited because project source authority is unavailable.";
    const DENIED: &str = "Access to the unmounted file inventory was denied for this project.";
    let admission = state
        .code_graph_read_admission
        .as_ref()
        .ok_or(UNAVAILABLE)?;
    let operation = GraphReadAdmissionOperation::from(ApplicationSurfaceOperation::UnmountedFiles)
        .resolve()
        .map_err(|_| UNAVAILABLE)?;
    let context = admission
        .admit(CodeGraphReadAdmissionRequest::new(
            &operation,
            control.request_id(),
            control.deadline(),
            control.cancellation(),
            now_micros(),
        ))
        .await
        .map_err(|error| match error {
            CodeGraphReadError::Denied => DENIED,
            _ => UNAVAILABLE,
        })?;
    if !context.allows(operation.capability_id(), operation.use_case_id())
        || !state
            .resolved_scope
            .as_ref()
            .is_some_and(|scope| context.scope().identifies_same_checkout(scope))
        || context.admission_at(now_micros()) != RequestAdmission::Admitted
    {
        return Err(DENIED);
    }
    let pin = state
        .cached_runtime_configuration()
        .map_err(|_| UNAVAILABLE)?;
    if pin.target().project_id != context.scope().project_id
        || pin.target().project_root != state.project_root
    {
        return Err(DENIED);
    }
    let revision = pin.revision_id().clone();
    let control = control.clone();
    let report = native_runtime::spawn_blocking(move || {
        bounded_audit(
            &pin.target().project_root,
            &pin.config().index_paths,
            &control,
        )
    })
    .await
    .map_err(|_| "The unmounted file audit worker failed.")??;
    if context.admission_at(now_micros()) != RequestAdmission::Admitted
        || state
            .cached_runtime_configuration()
            .map_err(|_| UNAVAILABLE)?
            .revision_id()
            != &revision
    {
        return Err(
            "Unmounted files withheld because project access or configuration changed during the scan.",
        );
    }
    Ok(report)
}

// A partial walk can hide an entry point and turn a live file into a false
// finding. Admit or refuse the entire inventory before the package audit.
fn bounded_audit(
    root: &Path,
    policy: &IndexPathPolicyV1,
    control: &DashboardHttpRequestControlV1,
) -> Result<ProjectAudit, &'static str> {
    const INCOMPLETE: &str =
        "The unmounted file audit could not read the complete project inventory.";
    const OVER_BUDGET: &str = "Unmounted files were not audited because the inventory exceeds 100,000 entries or 512 MiB.";
    let walk = source_walk(root, None, policy).map_err(|_| INCOMPLETE)?;
    let mut bytes = 0_u64;
    for (index, entry) in walk.enumerate() {
        if control.cancellation().is_cancelled() || control.deadline().is_elapsed_at(now_micros()) {
            return Err("The unmounted file audit was interrupted.");
        }
        if index >= AUDIT_MAX_ENTRIES {
            return Err(OVER_BUDGET);
        }
        let entry = entry.map_err(|_| INCOMPLETE)?;
        if entry.file_type().is_some_and(|kind| kind.is_file()) {
            bytes = bytes.saturating_add(entry.metadata().map_err(|_| INCOMPLETE)?.len());
            if bytes > AUDIT_MAX_BYTES {
                return Err(OVER_BUDGET);
            }
        }
    }
    audit_project(root, policy).map_err(|_| INCOMPLETE)
}

impl ReachabilityMeasurementV1 {
    fn add_audit(&mut self, audit: ProjectAudit) {
        self.limitations.push("Unmounted files come from a separate working tree scan of static declarations and entry points. Generated or dynamic imports may be missed.".to_owned());
        let mut omissions = false;
        for section in audit.ecosystems {
            let ecosystem = section.ecosystem;
            if section.status == EcosystemStatus::Unsupported {
                self.limitations.push(format!(
                    "The unmounted file audit does not support {ecosystem}."
                ));
            } else if section.status == EcosystemStatus::Partial
                || section.note.is_some()
                || section.unclaimed_file_count > 0
                || !section.excluded_globs.is_empty()
            {
                self.limitations.push(format!("The {ecosystem} audit has incomplete inputs, exclusions or files outside known packages."));
            }
            for entry in section.unmounted {
                if self.unmounted.len() == INVENTORY_LIMIT {
                    self.limitations.push(format!(
                        "Unmounted file inventory capped at {INVENTORY_LIMIT}."
                    ));
                    return;
                }
                if !relative(&entry.file) || !relative(&entry.manifest) || !relative(&entry.package)
                {
                    omissions = true;
                } else {
                    self.unmounted.push(UnmountedFileV1 {
                        path: entry.file,
                        package: entry.package,
                        manifest: entry.manifest,
                        ecosystem: ecosystem.to_owned(),
                    });
                }
            }
        }
        if omissions {
            self.limitations.push(
                "Some unmounted files lacked safe project-relative addresses and were omitted."
                    .to_owned(),
            );
        }
    }
}

#[cfg(test)]
#[path = "graph_reachability_tests.rs"]
mod tests;
