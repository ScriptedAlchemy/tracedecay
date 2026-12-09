//! Shared invocation response constructors for typed application problems.

use super::*;

pub(super) fn application_problem(
    request_id: String,
    problem: ApplicationProblem,
) -> DaemonInvocationResponse {
    DaemonInvocationResponse::with_outcome(
        request_id,
        DaemonInvocationOutcome::ApplicationProblem { problem },
    )
}

pub(super) fn concealed_application_problem(request_id: String) -> DaemonInvocationResponse {
    application_problem(
        request_id,
        ApplicationProblem::not_found_or_not_authorized(RetryDirective::Never),
    )
}

/// Retryable state for an admitted project whose runtime is still mounting.
pub(super) fn runtime_mounting_problem(request_id: String) -> DaemonInvocationResponse {
    application_problem(request_id, ApplicationProblem::runtime_mounting())
}

/// Permanent owner-publication failure. This is not warming: retrying the
/// same request against this server cannot grow the missing owner.
pub(super) fn runtime_publication_failed_problem(request_id: String) -> DaemonInvocationResponse {
    let problem =
        crate::project_runtime::ProjectRuntimePublicationStateV1::Failed.missing_owner_problem();
    match problem {
        Ok(problem) => application_problem(request_id, problem),
        Err(_) => DaemonInvocationResponse::problem(
            request_id,
            DaemonInvocationProblem::ApplicationContractViolation,
        ),
    }
}

pub(super) fn missing_registered_owner_problem(
    publication: Option<crate::project_runtime::ProjectRuntimePublicationStateV1>,
    request_id: String,
) -> DaemonInvocationResponse {
    match publication.unwrap_or_default().missing_owner_problem() {
        Ok(problem) => application_problem(request_id, problem),
        Err(_) => DaemonInvocationResponse::problem(
            request_id,
            DaemonInvocationProblem::ApplicationContractViolation,
        ),
    }
}
