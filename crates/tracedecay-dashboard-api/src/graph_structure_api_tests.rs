use axum::http::StatusCode;
use axum::response::Response;
use serde_json::{Value, json};
use std::sync::Arc;
use tracedecay_domain::errors::TraceDecayError;

use super::{graph_error_response, graph_query_error_response};
use crate::DashboardHttpRequestControlV1;
use crate::authority_tests::DashboardStateFixture;
use crate::graph::{CodeGraphReadError, GraphQueryError};

async fn response_body(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let body = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .expect("response body");
    (
        status,
        serde_json::from_slice(&body).expect("JSON response"),
    )
}

#[tokio::test]
async fn query_refusal_preserves_the_open_response_and_original_detail() {
    let fixture = DashboardStateFixture::open("project.dashboard-graph-query-error").await;
    let error = CodeGraphReadError::Stale {
        detail: "the served generation changed during the read".to_owned(),
    };
    let (open_status, open) =
        response_body(graph_error_response::<Value>(&fixture.state, error.clone())).await;
    let (query_status, query) = response_body(graph_query_error_response::<Value>(
        &fixture.state,
        GraphQueryError::Read(error),
    ))
    .await;

    assert_eq!(open_status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(query_status, open_status);
    assert_eq!(query["payload"], open["payload"]);
    assert_eq!(query["domain_state"], open["domain_state"]);
    assert_eq!(query["coverage"], open["coverage"]);
    assert_eq!(query["scope"], open["scope"]);
    assert_eq!(
        query["payload"],
        json!({
            "status": "unmeasured",
            "reason": "graph_generation_stale",
            "detail": "the served generation changed during the read",
        })
    );
}

#[tokio::test]
async fn unrelated_query_route_is_failed_instead_of_graph_unavailability() {
    let fixture = DashboardStateFixture::open("project.dashboard-graph-runtime-error").await;
    let error = TraceDecayError::project_route(
        "unrelated-query-failure",
        false,
        "the query could not read its runtime state",
    );
    let detail = error.to_string();
    let (status, response) = response_body(graph_query_error_response::<Value>(
        &fixture.state,
        GraphQueryError::Runtime(error),
    ))
    .await;

    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(response["domain_state"], "error");
    assert_eq!(
        response["payload"],
        json!({
            "status": "failed",
            "code": "strata_read_failed",
            "detail": detail,
            "retryable": false,
        })
    );
}

#[tokio::test]
async fn incomplete_test_evidence_is_unmeasured_instead_of_failed() {
    let fixture = DashboardStateFixture::open("project.dashboard-incomplete-evidence").await;
    let symbol = tracedecay_code_index::graph_projection::CodeGraphSymbolSummaryV1 {
        occurrence: tracedecay_domain::SymbolOccurrenceId::new("symbol.incomplete")
            .expect("symbol occurrence"),
        binding: None,
        metadata: None,
    };
    let error = tracedecay_graph_query::test_risk::verified_test_symbol_parts(&symbol)
        .expect_err("test evidence requires extraction metadata");
    let (status, response) =
        response_body(graph_query_error_response::<Value>(&fixture.state, error)).await;

    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response["domain_state"], "unknown");
    assert_eq!(
        response["payload"],
        json!({
            "status": "unmeasured",
            "reason": "graph_authority_unavailable",
            "detail": "verified test evidence is missing extraction metadata",
        })
    );
}

#[tokio::test]
async fn missing_graph_authority_keeps_the_structure_unavailable_response() {
    let fixture =
        DashboardStateFixture::open("project.dashboard-structure-missing-authority").await;
    let control =
        DashboardHttpRequestControlV1::test_fixture("dashboard-structure-missing-authority");

    let response = super::admitted_structure_graph::<Value>(
        &fixture.state,
        &control,
        tracedecay_contracts::CallableCodeOperationKind::Facets,
    )
    .await
    .err()
    .expect("missing structure authority must remain a response");
    let (status, body) = response_body(*response).await;

    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["domain_state"], "unknown");
    assert_eq!(
        body["payload"],
        json!({
            "status": "unmeasured",
            "reason": "graph_authority_unavailable",
            "detail": "the exact-project verified code graph authority is unavailable",
        })
    );
}

#[derive(Clone)]
struct TypedAdmission {
    error: CodeGraphReadError,
}

impl crate::graph::CodeGraphReadAdmissionPort for TypedAdmission {
    fn admit<'a>(
        &'a self,
        _request: crate::graph::CodeGraphReadAdmissionRequest<'a>,
    ) -> crate::graph::CodeGraphReadAdmissionFuture<'a> {
        let error = self.error.clone();
        Box::pin(async move { Err(error) })
    }
}

struct UnusedProjection;

impl crate::graph::CodeGraphProjectionReadPort for UnusedProjection {
    fn open<'a>(
        &'a self,
        _request: crate::graph::CodeGraphReadRequest<'a>,
    ) -> crate::graph::CodeGraphReadFuture<'a> {
        Box::pin(async {
            Err(CodeGraphReadError::Unavailable {
                detail: "the failing admission must prevent projection open".to_owned(),
            })
        })
    }
}

#[tokio::test]
async fn structure_interruptions_keep_their_typed_http_responses() {
    for (error, status, reason) in [
        (
            CodeGraphReadError::Cancelled,
            StatusCode::REQUEST_TIMEOUT,
            "graph_request_cancelled",
        ),
        (
            CodeGraphReadError::TimedOut,
            StatusCode::GATEWAY_TIMEOUT,
            "graph_request_timed_out",
        ),
    ] {
        let mut fixture =
            DashboardStateFixture::open("project.dashboard-structure-interruptions").await;
        fixture.state.code_graph_read_admission = Some(Arc::new(TypedAdmission {
            error: error.clone(),
        }));
        fixture.state.code_graph_projection_read_port = Some(Arc::new(UnusedProjection));
        let control =
            DashboardHttpRequestControlV1::test_fixture("dashboard-structure-interruptions");

        let response = super::admitted_structure_graph::<Value>(
            &fixture.state,
            &control,
            tracedecay_contracts::CallableCodeOperationKind::Facets,
        )
        .await
        .err()
        .expect("typed interruption must become a response");
        let (actual_status, body) = response_body(*response).await;

        assert_eq!(actual_status, status);
        assert_eq!(body["domain_state"], "unknown");
        assert_eq!(body["payload"]["status"], "unmeasured");
        assert_eq!(body["payload"]["reason"], reason);
    }
}
