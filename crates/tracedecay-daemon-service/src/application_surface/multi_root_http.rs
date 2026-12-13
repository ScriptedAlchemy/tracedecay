//! HTTP ownership for the canonical multi-root scope-set operations.
//!
//! The API crate owns route decoding. This owner performs no scope discovery of
//! its own: it forwards the typed request to the authenticated daemon
//! invocation owner and lets the shared registered-HTTP path project the
//! application envelope and the problem taxonomy. The catalog is the single
//! statement of which routes exist, so the mount refuses to come up unless the
//! catalog advertises every multi-root operation at the path this build
//! answers on.

use std::sync::Arc;

use super::registered_http::{RegisteredHttpOperation, invoke_registered_http};
use super::require_public_catalog_route;
use axum::response::Response;
use tracedecay_contracts::multi_root::{
    MultiRootApplicationOperation, multi_root_executable_binding_registry,
};
use tracedecay_contracts::{
    ApplicationProblem, AuthorizedScopeSet, MultiRootExecuteRequestV1, MultiRootQueryPageV1,
    MultiRootScopeSetCasRequestV1, MultiRootScopeSetCasResultV1, MultiRootScopeSetReadRequestV1,
    RequestId, SafeDiagnostic,
};
use tracedecay_daemon_protocol::ApplicationSurfaceAdapterError;
use tracedecay_daemon_protocol::DaemonInvocationExecutor;
use tracedecay_daemon_protocol::{DaemonInvocationOutcome, DaemonInvocationRequest};

pub(super) fn router_with_executor(
    executor: Arc<dyn DaemonInvocationExecutor>,
) -> Result<axum::Router, ApplicationSurfaceAdapterError> {
    validate_catalog_bindings()?;
    Ok(tracedecay_api::multi_root_application_router(
        MultiRootExecutorOwner { executor },
    ))
}

/// Refuse to mount multi-root unless the catalog advertises every operation at
/// exactly the path this build answers on.
pub(super) fn validate_catalog_bindings() -> Result<(), ApplicationSurfaceAdapterError> {
    let registry = multi_root_executable_binding_registry()
        .map_err(ApplicationSurfaceAdapterError::CatalogValidation)?;
    for operation in MultiRootApplicationOperation::ALL {
        let operation_id =
            tracedecay_tool_catalog::OperationId::new(operation.operation_id().to_owned())
                .map_err(ApplicationSurfaceAdapterError::Identifier)?;
        require_public_catalog_route(&registry, &operation_id, operation.application_route_path())?;
    }
    Ok(())
}

impl RegisteredHttpOperation for MultiRootApplicationOperation {
    fn operation_id(self) -> String {
        self.operation_id().to_owned()
    }

    fn problem_family(self) -> &'static str {
        "multi_root"
    }

    fn display_family(self) -> &'static str {
        "Multi-root"
    }

    fn registry(
        self,
    ) -> Result<
        std::borrow::Cow<'static, tracedecay_tool_catalog::ExecutableBindingRegistryV1>,
        ApplicationSurfaceAdapterError,
    > {
        multi_root_executable_binding_registry()
            .map(std::borrow::Cow::Owned)
            .map_err(ApplicationSurfaceAdapterError::CatalogValidation)
    }
}

#[derive(Clone)]
struct MultiRootExecutorOwner {
    executor: Arc<dyn DaemonInvocationExecutor>,
}

impl tracedecay_api::MultiRootApplicationOwner for MultiRootExecutorOwner {
    fn invoke_multi_root(
        &self,
        request: tracedecay_api::MultiRootHttpRequest,
    ) -> tracedecay_api::MultiRootInvocationFuture {
        Box::pin(invoke_operation(Arc::clone(&self.executor), request))
    }
}

#[tracing::instrument(
    name = "application_surface.multi_root.http_invoke",
    level = "trace",
    skip_all
)]
async fn invoke_operation(
    executor: Arc<dyn DaemonInvocationExecutor>,
    request: tracedecay_api::MultiRootHttpRequest,
) -> Response {
    let tracedecay_api::MultiRootHttpRequest {
        operation,
        request_id,
        controls,
        body,
    } = request;
    let observed_at = tracedecay_contracts::now_micros();
    match operation {
        MultiRootApplicationOperation::ScopeSetRead => {
            let Ok(decoded) = serde_json::from_value::<MultiRootScopeSetReadRequestV1>(body) else {
                return invalid_request_response(request_id);
            };
            let invocation = DaemonInvocationRequest::multi_root_scope_set_read(
                request_id.as_str(),
                decoded,
                observed_at,
                controls.deadline.clone(),
                controls.cancellation.context(),
            );
            invoke_registered_http::<Option<AuthorizedScopeSet>, _>(
                executor.as_ref(),
                operation,
                request_id,
                controls,
                invocation,
                |outcome| match outcome {
                    DaemonInvocationOutcome::MultiRootScopeSetRead { scope, outcome } => {
                        Some((scope, outcome))
                    }
                    _ => None,
                },
            )
            .await
        }
        MultiRootApplicationOperation::ScopeSetCompareAndSwap => {
            let Ok(decoded) = serde_json::from_value::<MultiRootScopeSetCasRequestV1>(body) else {
                return invalid_request_response(request_id);
            };
            let invocation = DaemonInvocationRequest::multi_root_scope_set_compare_and_swap(
                request_id.as_str(),
                decoded,
                observed_at,
                controls.deadline.clone(),
                controls.cancellation.context(),
            );
            invoke_registered_http::<MultiRootScopeSetCasResultV1, _>(
                executor.as_ref(),
                operation,
                request_id,
                controls,
                invocation,
                |outcome| match outcome {
                    DaemonInvocationOutcome::MultiRootScopeSetCompareAndSwap { scope, outcome } => {
                        Some((scope, outcome))
                    }
                    _ => None,
                },
            )
            .await
        }
        MultiRootApplicationOperation::Execute => {
            let Ok(decoded) = serde_json::from_value::<MultiRootExecuteRequestV1>(body) else {
                return invalid_request_response(request_id);
            };
            let invocation = DaemonInvocationRequest::multi_root_execute(
                request_id.as_str(),
                decoded,
                observed_at,
                controls.deadline.clone(),
                controls.cancellation.context(),
            );
            invoke_registered_http::<MultiRootQueryPageV1<serde_json::Value>, _>(
                executor.as_ref(),
                operation,
                request_id,
                controls,
                invocation,
                |outcome| match outcome {
                    DaemonInvocationOutcome::MultiRootQueryPage { scope, outcome } => {
                        Some((scope, outcome))
                    }
                    _ => None,
                },
            )
            .await
        }
    }
}

fn invalid_request_response(request_id: RequestId) -> Response {
    let diagnostic = SafeDiagnostic {
        code: "multi_root.invalid_request".to_owned(),
        message: "The multi-root application request is invalid".to_owned(),
    };
    tracedecay_api::adapter_problem_response(
        request_id,
        ApplicationProblem::invalid_request(diagnostic.code, diagnostic.message),
    )
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use serde_json::json;
    use tower::ServiceExt;
    use tracedecay_domain::ProjectId;

    use crate::application_surface::http_application_router_with_executor;
    use tracedecay_application::operation_stream::OperationEventAuthority;

    /// Records the daemon operation every mounted multi-root route reaches,
    /// then refuses it. The refusal is the point: it proves the HTTP path
    /// crossed into the controlled daemon invocation owner rather than being
    /// answered in-process or not being mounted at all.
    #[derive(Default)]
    struct RecordingMultiRootExecutor {
        operations: Mutex<Vec<tracedecay_daemon_protocol::DaemonInvocationOperation>>,
    }

    impl tracedecay_contracts::ApplicationInvocationExecutor for RecordingMultiRootExecutor {
        fn invoke(
            &self,
            _invocation: tracedecay_contracts::ApplicationInvocation,
        ) -> tracedecay_contracts::ApplicationInvocationFuture<
            '_,
            std::result::Result<
                tracedecay_contracts::ApplicationResponse,
                tracedecay_contracts::InvocationError,
            >,
        > {
            Box::pin(async { Err(tracedecay_contracts::InvocationError::Unavailable) })
        }
    }

    impl tracedecay_daemon_protocol::DaemonInvocationExecutor for RecordingMultiRootExecutor {
        fn invoke_controlled(
            &self,
            request: tracedecay_daemon_protocol::DaemonInvocationRequest,
            _deadline: tracedecay_contracts::Deadline,
            _cancellation: tracedecay_contracts::CancellationSignal,
            _policy: tracedecay_daemon_protocol::InvocationCancellationPolicy,
        ) -> tracedecay_daemon_protocol::DaemonInvocationExecutorFuture<
            '_,
            std::result::Result<
                tracedecay_daemon_protocol::DaemonInvocationResponse,
                tracedecay_daemon_protocol::DaemonInvocationError,
            >,
        > {
            self.operations
                .lock()
                .expect("recorded daemon operations")
                .push(request.operation());
            Box::pin(async { Err(tracedecay_daemon_protocol::DaemonInvocationError::Unavailable) })
        }

        fn observe_feedback(
            &self,
            _subject_digest: tracedecay_domain::ManifestDigest,
            _observed_at: tracedecay_domain::UtcMicros,
            _event: tracedecay_contracts::feedback::observations::FeedbackSourceEventV1,
        ) -> tracedecay_daemon_protocol::DaemonInvocationExecutorFuture<
            '_,
            tracedecay_domain::errors::Result<()>,
        > {
            Box::pin(async { Ok(()) })
        }
    }

    #[test]
    fn catalog_advertises_every_mounted_multi_root_route() {
        super::validate_catalog_bindings().expect("multi-root catalog bindings");
    }

    fn mounted_multi_root_cases() -> Vec<(
        String,
        serde_json::Value,
        tracedecay_daemon_protocol::DaemonInvocationOperation,
    )> {
        use tracedecay_contracts::multi_root::MultiRootApplicationOperation;

        [
            (
                MultiRootApplicationOperation::ScopeSetRead.route_path(),
                json!({"scope_set_id": "scope-set.http"}),
                tracedecay_daemon_protocol::DaemonInvocationOperation::MultiRootScopeSetRead,
            ),
            (
                MultiRootApplicationOperation::ScopeSetCompareAndSwap.route_path(),
                json!({
                    "scope_set_id": "scope-set.http",
                    "expected_revision": null,
                    "roots": [{"project_id": "project.http-root", "root": "/project/http-root"}]
                }),
                tracedecay_daemon_protocol::DaemonInvocationOperation::MultiRootScopeSetCompareAndSwap,
            ),
            (
                MultiRootApplicationOperation::Execute.route_path(),
                json!({
                    "scope_set_id": "scope-set.http",
                    "scope_set_revision": 1,
                    "scope_set_digest": format!("sha256:{}", "a".repeat(64)),
                    "operation": {"kind": "query", "request": {}},
                    "page": 0,
                    "continuation": null
                }),
                tracedecay_daemon_protocol::DaemonInvocationOperation::MultiRootExecute,
            ),
        ]
        .into_iter()
        .map(|(path, body, operation)| (path.to_owned(), body, operation))
        .collect()
    }

    #[tokio::test]
    async fn production_http_router_mounts_all_multi_root_operations() {
        let executor = Arc::new(RecordingMultiRootExecutor::default());
        let application_executor: Arc<dyn tracedecay_daemon_protocol::DaemonInvocationExecutor> =
            executor.clone();
        let router = http_application_router_with_executor(
            application_executor,
            OperationEventAuthority::default(),
            ProjectId::new("project.http-multi-root").expect("project"),
        )
        .expect("HTTP application router");
        let cases = mounted_multi_root_cases();

        for (path, body, expected_operation) in cases {
            let response = router
                .clone()
                .oneshot(
                    Request::post(path.as_str())
                        .header("content-type", "application/json")
                        .body(Body::from(body.to_string()))
                        .expect("HTTP request"),
                )
                .await
                .expect("HTTP response");
            assert_eq!(
                response.status(),
                StatusCode::SERVICE_UNAVAILABLE,
                "{path} must reach the controlled daemon invocation owner"
            );
            assert_eq!(
                executor
                    .operations
                    .lock()
                    .expect("recorded daemon operations")
                    .last(),
                Some(&expected_operation),
                "{path} must dispatch the catalog operation"
            );
        }

        assert_eq!(
            *executor
                .operations
                .lock()
                .expect("recorded daemon operations"),
            vec![
                tracedecay_daemon_protocol::DaemonInvocationOperation::MultiRootScopeSetRead,
                tracedecay_daemon_protocol::DaemonInvocationOperation::MultiRootScopeSetCompareAndSwap,
                tracedecay_daemon_protocol::DaemonInvocationOperation::MultiRootExecute,
            ]
        );
    }

    #[tokio::test]
    async fn production_http_router_rejects_invalid_multi_root_bodies_before_daemon() {
        let executor = Arc::new(RecordingMultiRootExecutor::default());
        let application_executor: Arc<dyn tracedecay_daemon_protocol::DaemonInvocationExecutor> =
            executor.clone();
        let router = http_application_router_with_executor(
            application_executor,
            OperationEventAuthority::default(),
            ProjectId::new("project.http-multi-root").expect("project"),
        )
        .expect("HTTP application router");

        for (path, _valid_body, _expected_operation) in mounted_multi_root_cases() {
            let response = router
                .clone()
                .oneshot(
                    Request::post(path.as_str())
                        .header("content-type", "application/json")
                        .body(Body::from(json!({"unexpected": true}).to_string()))
                        .expect("HTTP request"),
                )
                .await
                .expect("HTTP response");
            assert_eq!(
                response.status(),
                StatusCode::BAD_REQUEST,
                "{path} must validate its canonical request body"
            );
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .expect("response body");
            let problem: serde_json::Value =
                serde_json::from_slice(&body).expect("problem envelope");
            assert_eq!(
                problem["value"]["problem"]["code"], "multi_root.invalid_request",
                "{path} must preserve the multi-root validation code"
            );
        }

        assert!(
            executor
                .operations
                .lock()
                .expect("recorded daemon operations")
                .is_empty(),
            "invalid bodies must not reach the daemon"
        );
    }

    #[tokio::test]
    async fn production_http_router_rejects_malformed_multi_root_json_as_invalid_body() {
        let executor = Arc::new(RecordingMultiRootExecutor::default());
        let application_executor: Arc<dyn tracedecay_daemon_protocol::DaemonInvocationExecutor> =
            executor.clone();
        let router = http_application_router_with_executor(
            application_executor,
            OperationEventAuthority::default(),
            ProjectId::new("project.http-multi-root").expect("project"),
        )
        .expect("HTTP application router");

        for (path, _valid_body, _expected_operation) in mounted_multi_root_cases() {
            let response = router
                .clone()
                .oneshot(
                    Request::post(path.as_str())
                        .header("content-type", "application/json")
                        .body(Body::from("{not-json"))
                        .expect("HTTP request"),
                )
                .await
                .expect("HTTP response");
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{path}");
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .expect("response body");
            let problem: serde_json::Value =
                serde_json::from_slice(&body).expect("problem envelope");
            assert_eq!(
                problem["value"]["problem"]["code"], "multi_root.invalid_body",
                "{path} must preserve the body-admission code"
            );
        }

        assert!(
            executor
                .operations
                .lock()
                .expect("recorded daemon operations")
                .is_empty(),
            "malformed bodies must not reach the daemon"
        );
    }
}
