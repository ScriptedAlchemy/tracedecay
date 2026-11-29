use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::{Value, json};
use tracedecay_contracts::retained_surfaces::{SdkRequestIdControlV1, SdkResultSemanticsV1};
use tracedecay_sdk::client::{
    CancellationStatus, Client, ClientError, ConnectionMode, McpToolTransport,
    OperationRequestOptions, StreamOptions, StreamResume,
};
use tracedecay_sdk::operations::{
    ApplicationFactStoreCurate, MultiRootScopeSetRead, OperationTransport, TypedOperation,
    WorkflowActivateDefinition, WorkflowListDefinitions,
};
use tracedecay_tool_catalog::TerminalState;

#[derive(Debug, Default)]
struct RecordingMcpTransport {
    calls: Mutex<Vec<(String, Value)>>,
    response: Mutex<Option<Value>>,
}

impl McpToolTransport for RecordingMcpTransport {
    fn call_tool(&self, tool_name: &str, request: &Value) -> Result<Value, ClientError> {
        self.calls
            .lock()
            .expect("test MCP calls lock")
            .push((tool_name.to_owned(), request.clone()));
        Ok(self
            .response
            .lock()
            .expect("test MCP response lock")
            .clone()
            .unwrap_or(json!({})))
    }
}

pub(super) fn request(stream: &mut impl Read) -> String {
    let mut reader = BufReader::new(stream);
    let mut request = String::new();
    loop {
        let mut line = String::new();
        assert!(
            reader.read_line(&mut line).unwrap() > 0,
            "request header ended early"
        );
        request.push_str(&line);
        if line == "\r\n" {
            break;
        }
    }
    let length = request
        .lines()
        .find_map(|line| {
            line.to_ascii_lowercase()
                .strip_prefix("content-length: ")?
                .parse()
                .ok()
        })
        .unwrap_or(0);
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    request.push_str(&String::from_utf8(body).unwrap());
    request
}

fn serve(responses: Vec<String>) -> (String, thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let task = thread::spawn(move || {
        let mut requests = Vec::new();
        for response in responses {
            let (mut stream, _) = listener.accept().unwrap();
            requests.push(request(&mut stream));
            stream.write_all(response.as_bytes()).unwrap();
        }
        requests
    });
    (format!("http://{address}"), task)
}

/// Serves one event stream whose body the client may abandon mid-frame, so a
/// refused oversized frame must not turn into a fixture write panic.
fn serve_abandonable_event_stream(body: String) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        request(&mut stream);
        let _ = stream.write_all(event_response(&body).as_bytes());
    });
    format!("http://{address}")
}

fn json_response(status: &str, value: serde_json::Value) -> String {
    let body = value.to_string();
    format!(
        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
}

fn event_response(body: &str) -> String {
    format!(
        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
}

fn list_definitions_success() -> serde_json::Value {
    json!({
        "kind": "success",
        "value": {
            "binding_id": "binding.http.workflow.list_definitions",
            "contract": {"schema_id": "schema.workflow.list_definitions.result", "schema_revision": 1},
            "request_id": "request.sdk",
            "scope": {},
            "outcome": {"outcome": "evidence", "value": {
                "temporal": {}, "authority": {}, "evidence_authorities": [],
                "coverage": {}, "omissions": [], "scores": [], "contributions": [],
                "page": {"sort_contract_id": "sort.workflow", "sort_revision": 1,
                    "total": 1, "returned": 1, "cursor": null, "expires_at": null},
                "execution": {"started_at": 1, "ended_at": 2,
                    "effective_deadline": {"expires_at": 3}, "cancellation": null,
                    "budget": {"units_consumed": 1, "bytes_consumed": 1,
                        "elapsed_micros": 1}, "termination": "completed"},
                "payload": {"not": "a workflow definition list"}
            }}
        }
    })
}

#[test]
fn local_and_remote_clients_preserve_auth_origin_without_query_paging() {
    let success = json_response(
        "200 OK",
        json!({
            "kind": "success",
            "value": {
                "binding_id": "binding.http.workflow.list_definitions",
                "contract": {"schema_id": "schema.workflow.list_definitions.result", "schema_revision": 1},
                "request_id": "request.sdk",
                "scope": {},
                "outcome": {"outcome": "evidence", "value": {
                    "temporal": {}, "authority": {}, "evidence_authorities": [],
                    "coverage": {}, "omissions": [], "scores": [], "contributions": [],
                    "page": {"sort_contract_id": "sort.workflow", "sort_revision": 1,
                        "total": 1, "returned": 1, "cursor": null, "expires_at": null},
                    "execution": {"started_at": 1, "ended_at": 2,
                        "effective_deadline": {"expires_at": 3}, "cancellation": null,
                        "budget": {"units_consumed": 1, "bytes_consumed": 1,
                            "elapsed_micros": 1}, "termination": "completed"},
                    "payload": [{
                        "definition_id": "workflow.sdk",
                        "definition_version": 1,
                        "pinned_catalog_digest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                        "pinned_configuration_digest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                        "pinned_policy_digest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                        "project_id": "project.sdk",
                        "steps": [{
                            "step_id": "step.sdk",
                            "operation": "operation.sdk",
                            "predecessors": [],
                            "inputs": [],
                            "outputs": [],
                            "fan_out": null
                        }]
                    }]
                }}
            }
        }),
    );
    let (base_url, server) = serve(vec![success.clone(), success]);
    let local = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let remote = Client::builder(ConnectionMode::remote(
        &base_url,
        "project.sdk",
        "sdk-token",
    ))
    .origin("https://client.example")
    .build()
    .unwrap();

    let request = serde_json::from_value(json!({})).unwrap();
    let local_result = local
        .execute_with_options::<WorkflowListDefinitions>(
            &request,
            OperationRequestOptions {
                deadline_micros: Some(1_800_000_000_000_001),
                ..OperationRequestOptions::default()
            },
        )
        .unwrap();
    let remote_result = remote
        .execute_with_options::<WorkflowListDefinitions>(
            &request,
            OperationRequestOptions {
                deadline_micros: Some(1_800_000_000_000_002),
                ..OperationRequestOptions::default()
            },
        )
        .unwrap();

    assert_eq!(
        local_result.envelope["outcome"]["value"]["execution"]["effective_deadline"]["expires_at"],
        3
    );
    assert_eq!(
        serde_json::to_value(&local_result.result).unwrap()[0]["definition_id"],
        "workflow.sdk"
    );
    assert_eq!(
        serde_json::to_value(&remote_result.result).unwrap()[0]["definition_id"],
        "workflow.sdk"
    );
    let requests = server.join().unwrap();
    assert!(requests[0].contains("authorization: Bearer sdk-token"));
    assert!(requests[0].contains(&format!("origin: {base_url}")));
    assert!(requests[0].contains("x-tracedecay-deadline-micros: 1800000000000001"));
    assert!(requests[0].contains("/application/workflow/list-definitions"));
    assert!(!requests[0].contains("/application/workflow/list-definitions?"));
    assert!(requests[1].contains("origin: https://client.example"));
    assert!(requests[1].contains("x-tracedecay-deadline-micros: 1800000000000002"));
}

#[test]
fn debug_output_redacts_bearer_and_userinfo_while_the_wire_keeps_the_bearer() {
    const TOKEN: &str = "marker-bearer-must-never-print-4c1e";
    const USERINFO: &str = "marker-userinfo-must-never-print-9b7d";
    let response = json_response("200 OK", json!({}));
    let (base_url, server) = serve(vec![response]);
    let credentialed_base = base_url.replacen("http://", &format!("http://ops:{USERINFO}@"), 1);
    for mode in [
        ConnectionMode::local(&credentialed_base, "project.sdk", TOKEN),
        ConnectionMode::remote(&credentialed_base, "project.sdk", TOKEN),
    ] {
        let mode_debug = format!("{mode:?}");
        assert!(!mode_debug.contains(TOKEN), "{mode_debug}");
        assert!(!mode_debug.contains(USERINFO), "{mode_debug}");
        assert!(mode_debug.contains("project.sdk"), "{mode_debug}");
        assert!(mode_debug.contains("[REDACTED]"), "{mode_debug}");
    }
    let builder = Client::builder(ConnectionMode::local(&base_url, "project.sdk", TOKEN));
    let builder_debug = format!("{builder:?}");
    assert!(!builder_debug.contains(TOKEN), "{builder_debug}");
    let client = builder.build().unwrap();
    let client_debug = format!("{client:?}");
    assert!(!client_debug.contains(TOKEN), "{client_debug}");
    assert!(
        client_debug.contains("Sensitive"),
        "authorization header must be marked sensitive: {client_debug}"
    );

    let request =
        serde_json::from_value::<<WorkflowListDefinitions as TypedOperation>::Request>(json!({}))
            .unwrap();
    let error = client
        .execute::<WorkflowListDefinitions>(&request)
        .unwrap_err();
    assert!(matches!(error, ClientError::Protocol { .. }));
    assert!(!format!("{error:?}").contains(TOKEN));
    let requests = server.join().unwrap();
    assert!(requests[0].contains(&format!("authorization: Bearer {TOKEN}\r\n")));
}

#[test]
fn cancellation_and_stream_resume_use_lifecycle_routes() {
    let cancellation = json_response("202 Accepted", json!({"status": "requested"}));
    let event_body = concat!(
        "event: open\n",
        "data: {\"event\":\"open\",\"data\":{\"correlation_id\":\"request.operation\",",
        "\"frontier\":{\"next_sequence\":7,\"retained_from_sequence\":7,",
        "\"resume_token\":\"resume.next\"}}}\n\n",
        "event: completed\n",
        "id: 7\n",
        "data: {\"event\":\"completed\",\"data\":{\"sequence\":7,\"terminal\":{",
        "\"termination\":\"completed\",\"receipt\":{\"started_at\":1,\"ended_at\":2,",
        "\"effective_deadline\":{\"expires_at\":3},\"cancellation\":null,",
        "\"budget\":{\"units_consumed\":1,\"bytes_consumed\":1,\"elapsed_micros\":1},",
        "\"termination\":\"completed\"}}}}\n\n"
    );
    let event_response = format!(
        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{event_body}",
        event_body.len()
    );
    let (base_url, server) = serve(vec![cancellation, event_response]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();

    assert_eq!(
        client.cancel_operation("request.operation").unwrap().status,
        CancellationStatus::Requested
    );
    let events = client
        .stream_operation(
            "request.operation",
            StreamOptions {
                resume: Some(StreamResume {
                    token: "resume.old".into(),
                    next_sequence: 7,
                }),
                max_reconnects: 0,
            },
        )
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();

    assert_eq!(events.len(), 2);
    assert!(events.last().unwrap().terminal());
    let requests = server.join().unwrap();
    assert!(requests[0].contains("/application/operations/request.operation/cancel"));
    assert!(requests[1].contains(
        "/application/operations/request.operation/events?next_sequence=7&resume_token=resume.old"
    ));
}

#[test]
fn hostile_identifiers_are_percent_encoded_into_single_path_segments() {
    const PROJECT_ID: &str = "proj?x=1#frag%2e..";
    const OPERATION_ID: &str = "op?cancel=no#x%2Fadmin";
    let cancellation = json_response("202 Accepted", json!({"status": "requested"}));
    let (base_url, server) = serve(vec![cancellation, json_response("200 OK", json!({}))]);
    let client = Client::builder(ConnectionMode::local(
        format!("{base_url}/prefix/"),
        PROJECT_ID,
        "sdk-token",
    ))
    .build()
    .unwrap();

    client.cancel_operation(OPERATION_ID).unwrap();
    let request =
        serde_json::from_value::<<WorkflowListDefinitions as TypedOperation>::Request>(json!({}))
            .unwrap();
    let _ = client.execute::<WorkflowListDefinitions>(&request);
    for dot_segment in [".", ".."] {
        assert!(matches!(
            client.cancel_operation(dot_segment).unwrap_err(),
            ClientError::InvalidRequest(_)
        ));
        assert!(matches!(
            Client::builder(ConnectionMode::local(&base_url, dot_segment, "sdk-token"))
                .build()
                .unwrap_err(),
            ClientError::InvalidRequest(_)
        ));
    }

    let requests = server.join().unwrap();
    assert_eq!(
        requests[0].lines().next().unwrap(),
        "POST /prefix/projects/proj%3Fx=1%23frag%252e../application/operations/op%3Fcancel=no%23x%252Fadmin/cancel HTTP/1.1"
    );
    assert_eq!(
        requests[1].lines().next().unwrap(),
        "POST /prefix/projects/proj%3Fx=1%23frag%252e../application/workflow/list-definitions HTTP/1.1"
    );
}

#[test]
fn invalid_typed_deadline_is_rejected_before_transport() {
    let client = Client::builder(ConnectionMode::local(
        "http://127.0.0.1:1",
        "project.sdk",
        "sdk-token",
    ))
    .build()
    .unwrap();
    let request = serde_json::from_value(json!({})).unwrap();

    let error = client
        .execute_with_options::<WorkflowListDefinitions>(
            &request,
            OperationRequestOptions {
                deadline_micros: Some(0),
                ..OperationRequestOptions::default()
            },
        )
        .unwrap_err();

    assert!(matches!(error, ClientError::InvalidRequest(_)));
}

#[test]
fn curate_requires_and_sends_the_stable_replay_handle() {
    let client = Client::builder(ConnectionMode::local(
        "http://127.0.0.1:1",
        "project.sdk",
        "sdk-token",
    ))
    .build()
    .unwrap();
    let request = tracedecay_contracts::retained_surfaces::FactStoreCurateRequestV1::default();

    assert!(matches!(
        client.execute::<ApplicationFactStoreCurate>(&request),
        Err(ClientError::InvalidRequest(_))
    ));

    let response = json_response("200 OK", json!({}));
    let (base_url, server) = serve(vec![response]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let error = client
        .execute_with_options::<ApplicationFactStoreCurate>(
            &request,
            OperationRequestOptions {
                request_id: Some(
                    tracedecay_contracts::RequestId::new("request.sdk.curate").expect("request id"),
                ),
                ..OperationRequestOptions::default()
            },
        )
        .expect_err("malformed response");
    assert!(matches!(error, ClientError::Protocol { .. }));
    assert!(server.join().unwrap()[0].contains("x-tracedecay-request-id: request.sdk.curate"));
}

#[test]
fn curate_rejects_a_problem_bound_to_a_foreign_replay_handle() {
    let response = json_response(
        "409 Conflict",
        json!({
            "kind": "problem",
            "value": {
                "binding_id": "binding.http.fact_store_curate.v1",
                "contract": {"schema_id": "schema.application.problem", "schema_revision": 1},
                "request_id": "request.foreign",
                "problem": {
                    "revision": 1, "kind": "conflict", "code": "retained.request_already_active",
                    "message": "conflict", "diagnostic": {"code": "retained.request_already_active", "message": "conflict"},
                    "detail": null,
                    "committed_receipt": null, "owning_layer": "adapter", "terminality": "pre_admission",
                    "retryable": true, "retry": "same_request", "retry_scope": "same_request",
                    "retry_after_millis": null, "cancellation_stage": null,
                    "unavailable_classification": null, "execution_failure_classification": null,
                    "request_id": "request.foreign", "trace_id": "trace.foreign", "details": [],
                    "legal_actions": ["retry"], "coverage": null
                }
            }
        }),
    );
    let (base_url, server) = serve(vec![response]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let request = tracedecay_contracts::retained_surfaces::FactStoreCurateRequestV1::default();
    let error = client
        .execute_with_options::<ApplicationFactStoreCurate>(
            &request,
            OperationRequestOptions {
                request_id: Some(
                    tracedecay_contracts::RequestId::new("request.sdk.curate").expect("request id"),
                ),
                ..OperationRequestOptions::default()
            },
        )
        .expect_err("foreign problem identity");
    assert!(matches!(error, ClientError::Protocol { .. }));
    assert_eq!(server.join().unwrap().len(), 1);
}

#[test]
fn typed_result_rejects_malformed_payloads() {
    let response = json_response("200 OK", list_definitions_success());
    let (base_url, server) = serve(vec![response]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();

    let request =
        serde_json::from_value::<<WorkflowListDefinitions as TypedOperation>::Request>(json!({}))
            .unwrap();
    let error = client
        .execute::<WorkflowListDefinitions>(&request)
        .unwrap_err();

    assert!(matches!(error, ClientError::Protocol { .. }));
    let requests = server.join().unwrap();
    assert!(
        requests[0]
            .contains("POST /projects/project.sdk/application/workflow/list-definitions HTTP/1.1")
    );
    assert!(!requests[0].contains("/application/workflow/list-definitions?"));
}

#[derive(Clone, Copy, Debug)]
struct NonSdkHttpOperation;

impl TypedOperation for NonSdkHttpOperation {
    type Request = <MultiRootScopeSetRead as TypedOperation>::Request;
    type Result = <MultiRootScopeSetRead as TypedOperation>::Result;

    const OPERATION_ID: &'static str = "operation.non_sdk.arbitrary";
    const TRANSPORT: OperationTransport = OperationTransport::Http {
        route: "/application/not-a-canonical-sdk-route",
    };
    const BINDING_ID: &'static str = "binding.http.non_sdk.arbitrary";
    const EFFECT: tracedecay_tool_catalog::EffectClass = MultiRootScopeSetRead::EFFECT;
    const IDEMPOTENCY: tracedecay_tool_catalog::IdempotencyContract =
        MultiRootScopeSetRead::IDEMPOTENCY;
    const CANCELLABLE: bool = MultiRootScopeSetRead::CANCELLABLE;
    const CANCELLATION_POINTS: &'static [tracedecay_tool_catalog::CancellationPoint] =
        MultiRootScopeSetRead::CANCELLATION_POINTS;
    const MAXIMUM_DEADLINE_MILLIS: u64 = MultiRootScopeSetRead::MAXIMUM_DEADLINE_MILLIS;
    const DEADLINE_BEHAVIOR: tracedecay_tool_catalog::DeadlineBehavior =
        MultiRootScopeSetRead::DEADLINE_BEHAVIOR;
    const RECONCILIATION: tracedecay_tool_catalog::ReconciliationContract =
        MultiRootScopeSetRead::RECONCILIATION;
    const RECEIPT: tracedecay_tool_catalog::ReceiptContract = MultiRootScopeSetRead::RECEIPT;
    const TERMINAL_STATES: &'static [tracedecay_tool_catalog::TerminalState] =
        MultiRootScopeSetRead::TERMINAL_STATES;
    const RESULT_SCHEMA_ID: &'static str = MultiRootScopeSetRead::RESULT_SCHEMA_ID;
    const RESULT_SCHEMA_REVISION: u32 = MultiRootScopeSetRead::RESULT_SCHEMA_REVISION;
    const REQUEST_ID_CONTROL: SdkRequestIdControlV1 = MultiRootScopeSetRead::REQUEST_ID_CONTROL;
    const RESULT_SEMANTICS: SdkResultSemanticsV1 = MultiRootScopeSetRead::RESULT_SEMANTICS;
}

#[test]
fn client_denies_an_arbitrary_route_absent_from_the_canonical_sdk_registry() {
    let client = Client::builder(ConnectionMode::local(
        "http://127.0.0.1:1",
        "project.sdk",
        "sdk-token",
    ))
    .build()
    .unwrap();
    let request = serde_json::from_value::<<NonSdkHttpOperation as TypedOperation>::Request>(
        json!({"scope_set_id": "scope-set.sdk"}),
    )
    .unwrap();

    let error = client.execute::<NonSdkHttpOperation>(&request).unwrap_err();

    assert!(matches!(error, ClientError::InvalidConfiguration(message)
            if message.contains("canonical SDK registry")));
}

#[test]
fn typed_result_rejects_a_terminal_outside_the_operation_contract() {
    let mut body = list_definitions_success();
    body["value"]["outcome"]["value"]["execution"]["termination"] = json!("effect_unknown");
    let response = json_response("200 OK", body);
    let (base_url, server) = serve(vec![response]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let request =
        serde_json::from_value::<<WorkflowListDefinitions as TypedOperation>::Request>(json!({}))
            .unwrap();

    let error = client
        .execute::<WorkflowListDefinitions>(&request)
        .unwrap_err();

    assert!(
        matches!(
            error,
            ClientError::Protocol { message, .. }
                if message.contains("outside the operation.workflow.list_definitions contract")
        ),
        "the generated operation terminal contract must reject illegal daemon outcomes"
    );
    server.join().unwrap();
}

#[test]
fn typed_result_rejects_a_cancellation_stage_outside_the_operation_contract() {
    let mut body = list_definitions_success();
    body["value"]["outcome"]["value"]["execution"]["termination"] = json!("cancelled");
    body["value"]["outcome"]["value"]["execution"]["cancellation"] = json!({
        "stage": "effect_in_flight",
        "observed_at": 2
    });
    let response = json_response("200 OK", body);
    let (base_url, server) = serve(vec![response]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let request =
        serde_json::from_value::<<WorkflowListDefinitions as TypedOperation>::Request>(json!({}))
            .unwrap();

    let error = client
        .execute::<WorkflowListDefinitions>(&request)
        .unwrap_err();

    assert!(
        matches!(
            error,
            ClientError::Protocol { message, .. }
                if message.contains("cancellation stage effect_in_flight outside")
        ),
        "the generated operation cancellation contract must reject illegal daemon evidence"
    );
    server.join().unwrap();
}

#[test]
fn a_timed_out_workflow_returns_its_receipt_without_a_payload() {
    let mut body = list_definitions_success();
    body["value"]["binding_id"] = json!(WorkflowActivateDefinition::BINDING_ID);
    body["value"]["contract"] = json!({
        "schema_id": WorkflowActivateDefinition::RESULT_SCHEMA_ID,
        "schema_revision": WorkflowActivateDefinition::RESULT_SCHEMA_REVISION,
    });
    body["value"]["outcome"] = json!({
        "outcome": "effect",
        "value": {
            "effect_id": "effect.workflow.sdk",
            "effect_class": "administrative",
            "idempotency_key": "workflow.idempotency.sdk",
            "authority": {},
            "expected_state": "workflow.revision.sdk",
            "reconciliation": "required",
            "receipt": {},
            "payload": null,
            "execution": {
                "started_at": 1, "ended_at": 2,
                "effective_deadline": {"expires_at": 2},
                "cancellation": {"stage": "before_effect", "observed_at": 2},
                "budget": {"units_consumed": 1, "bytes_consumed": 1, "elapsed_micros": 1},
                "termination": "timed_out",
            },
        },
    });
    let mut failed = body.clone();
    failed["value"]["outcome"]["value"]["execution"]["termination"] = json!("failed");
    let mut malformed = body.clone();
    malformed["value"]["outcome"]["value"]["execution"]["cancellation"]["stage"] =
        json!("not_a_stage");
    let (base_url, server) = serve(
        [body, failed, malformed]
            .into_iter()
            .map(|body| json_response("200 OK", body))
            .collect(),
    );
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let request = serde_json::from_value(json!({
        "definition_id": "workflow.sdk", "definition_version": 1, "expected_revision": 1,
    }))
    .unwrap();
    let response = client
        .execute::<WorkflowActivateDefinition>(&request)
        .unwrap();
    assert!(response.result.is_none());
    assert_eq!(
        response.envelope["outcome"]["value"]["execution"]["termination"],
        "timed_out",
    );
    for _ in 0..2 {
        assert!(matches!(
            client.execute::<WorkflowActivateDefinition>(&request),
            Err(ClientError::Protocol { .. }),
        ));
    }
    assert_eq!(server.join().unwrap().len(), 3);
}

#[test]
fn malformed_success_and_problem_fields_are_protocol_errors() {
    let mut missing_scope = list_definitions_success();
    missing_scope["value"]
        .as_object_mut()
        .unwrap()
        .remove("scope");
    let mut bad_outcome = list_definitions_success();
    bad_outcome["value"]["outcome"]["outcome"] = json!("future");
    let mut missing_receipt = list_definitions_success();
    missing_receipt["value"]["outcome"]["value"]["execution"]
        .as_object_mut()
        .unwrap()
        .remove("budget");
    let mut bad_contract = list_definitions_success();
    bad_contract["value"]["contract"]["schema_revision"] = json!("1");
    let mut missing_identity = list_definitions_success();
    missing_identity["value"]["request_id"] = Value::Null;
    let mut problem = json!({
        "kind": "problem",
        "value": {
            "binding_id": "binding.http.workflow.list_definitions",
            "contract": {"schema_id": "schema.application.problem", "schema_revision": 1},
            "request_id": "request.sdk",
            "problem": {
                "revision": 1, "kind": "unavailable", "code": "sdk.unavailable",
                "message": "unavailable", "diagnostic": null,
                "owning_layer": "application", "terminality": "terminal",
                "retryable": true, "retry": "after_delay",
                "retry_scope": "same_operation", "retry_after_millis": 1,
                "cancellation_stage": null, "unavailable_classification": "authority",
                "execution_failure_classification": null, "request_id": "request.sdk",
                "trace_id": "trace.sdk", "details": [], "legal_actions": ["retry"],
                "coverage": null
            }
        }
    });
    problem["value"]["problem"]
        .as_object_mut()
        .unwrap()
        .remove("retry");
    let responses = [
        missing_scope,
        bad_outcome,
        missing_receipt,
        bad_contract,
        missing_identity,
    ]
    .into_iter()
    .map(|value| json_response("200 OK", value))
    .chain([json_response("503 Service Unavailable", problem)])
    .collect::<Vec<_>>();
    let (base_url, server) = serve(responses);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let request =
        serde_json::from_value::<<WorkflowListDefinitions as TypedOperation>::Request>(json!({}))
            .unwrap();
    for _ in 0..6 {
        assert!(matches!(
            client.execute::<WorkflowListDefinitions>(&request),
            Err(ClientError::Protocol { .. })
        ));
    }
    assert_eq!(server.join().unwrap().len(), 6);
}

#[test]
fn malformed_sse_events_are_protocol_errors() {
    let open = concat!(
        "event: open\n",
        "data: {\"event\":\"open\",\"data\":{\"correlation_id\":\"request.operation\",",
        "\"frontier\":{\"next_sequence\":0,\"retained_from_sequence\":0,",
        "\"resume_token\":\"resume\"}}}\n\n"
    );
    let cases = [
        format!(
            "{open}event: future\nid: 0\ndata: {{\"event\":\"future\",\"data\":{{\"sequence\":0}}}}\n\n"
        ),
        open.replace("request.operation", "request.other"),
        format!(
            "{open}event: completed\nid: 0\ndata: {{\"event\":\"completed\",\"data\":{{\"sequence\":0,\"terminal\":{{\"termination\":\"completed\"}}}}}}\n\n"
        ),
        format!(
            "{open}event: completed\ndata: {{\"event\":\"completed\",\"data\":{{\"sequence\":0,\"terminal\":{{\"termination\":\"completed\",\"receipt\":{{}}}}}}}}\n\n"
        ),
    ];
    for body in cases {
        let (base_url, server) = serve(vec![event_response(&body)]);
        let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
            .build()
            .unwrap();
        let stream = client
            .stream_operation("request.operation", StreamOptions::default())
            .unwrap();
        assert!(matches!(
            stream.collect::<Result<Vec<_>, _>>(),
            Err(ClientError::Protocol { .. })
        ));
        server.join().unwrap();
    }
}

const SSE_FRAME_LIMIT_BYTES: usize = 64 * 1024;

const SSE_OPEN_FRAME: &str = concat!(
    "event: open\n",
    "data: {\"event\":\"open\",\"data\":{\"correlation_id\":\"request.operation\",",
    "\"frontier\":{\"next_sequence\":0,\"retained_from_sequence\":0,",
    "\"resume_token\":\"resume\"}}}\n\n"
);

#[test]
fn sse_framing_policy_matches_the_typescript_client() {
    #[derive(serde::Deserialize)]
    struct FramingCase {
        name: String,
        outcome: String,
        prefix: String,
        repeat: String,
        count: usize,
        suffix: String,
    }
    #[derive(serde::Deserialize)]
    struct FramingFixtures {
        limit_bytes: usize,
        cases: Vec<FramingCase>,
    }
    let fixtures: FramingFixtures =
        serde_json::from_str(include_str!("../fixtures/sse-framing.json")).unwrap();
    assert_eq!(fixtures.limit_bytes, SSE_FRAME_LIMIT_BYTES);
    for fixture in fixtures.cases {
        let fragment = format!(
            "{}{}{}",
            fixture.prefix,
            fixture.repeat.repeat(fixture.count),
            fixture.suffix
        );
        let body = if fixture.outcome == "valid_open" {
            fragment
        } else {
            format!("{SSE_OPEN_FRAME}{fragment}")
        };
        if fixture.outcome == "oversized" {
            let base_url = serve_abandonable_event_stream(body);
            let client =
                Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
                    .build()
                    .unwrap();
            let mut stream = client
                .stream_operation(
                    "request.operation",
                    StreamOptions {
                        resume: None,
                        max_reconnects: 3,
                    },
                )
                .unwrap();
            assert_eq!(stream.next().unwrap().unwrap().event, "open");
            assert!(
                matches!(
                    stream.next(),
                    Some(Err(ClientError::StreamFrameTooLarge {
                        limit_bytes: SSE_FRAME_LIMIT_BYTES
                    }))
                ),
                "{} must refuse before delivery",
                fixture.name
            );
            assert!(
                stream.next().is_none(),
                "{} must not reconnect",
                fixture.name
            );
        } else {
            let body = format!("{body}{}", terminal_frame("completed", "completed"));
            let (base_url, server) = serve(vec![event_response(&body)]);
            let client =
                Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
                    .build()
                    .unwrap();
            let events = client
                .stream_operation("request.operation", StreamOptions::default())
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap_or_else(|error| panic!("{}: {error}", fixture.name));
            assert_eq!(events.len(), 2, "{}", fixture.name);
            assert_eq!(events[0].event, "open", "{}", fixture.name);
            assert!(events[1].terminal(), "{}", fixture.name);
            server.join().unwrap();
        }
    }
}

#[test]
fn oversized_sse_lines_and_frames_are_refused_without_delivery_or_reconnect() {
    let single_line = format!(
        "{SSE_OPEN_FRAME}event: item\nid: 0\ndata: {}\n\n",
        "a".repeat(SSE_FRAME_LIMIT_BYTES)
    );
    let small_line = format!("data: {}\n", "b".repeat(1_024));
    let many_lines = format!(
        "{SSE_OPEN_FRAME}event: item\nid: 0\n{}\n",
        small_line.repeat(SSE_FRAME_LIMIT_BYTES / 1_024 + 1)
    );
    for body in [single_line, many_lines] {
        let base_url = serve_abandonable_event_stream(body);
        let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
            .build()
            .unwrap();
        let mut stream = client
            .stream_operation(
                "request.operation",
                StreamOptions {
                    resume: None,
                    max_reconnects: 3,
                },
            )
            .unwrap();

        let open = stream.next().unwrap().unwrap();
        assert_eq!(open.event, "open");
        assert!(matches!(
            stream.next(),
            Some(Err(ClientError::StreamFrameTooLarge {
                limit_bytes: SSE_FRAME_LIMIT_BYTES
            }))
        ));
        assert!(
            stream.next().is_none(),
            "a refused frame closes the stream instead of reconnecting or resuming"
        );
    }
}

#[test]
fn unterminated_sse_frames_stay_distinct_from_oversized_ones() {
    let unterminated = format!("{SSE_OPEN_FRAME}event: item\nid: 0\ndata: {{\"event\":\"item\"}}");
    let (base_url, server) = serve(vec![event_response(&unterminated)]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();

    let mut stream = client
        .stream_operation("request.operation", StreamOptions::default())
        .unwrap();

    assert_eq!(stream.next().unwrap().unwrap().event, "open");
    assert!(matches!(
        stream.next(),
        Some(Err(ClientError::Protocol { message, .. }))
            if message.contains("ended inside an SSE frame")
    ));
    server.join().unwrap();
}

#[test]
fn near_limit_multiline_sse_frames_still_decode() {
    let padding = "p".repeat(SSE_FRAME_LIMIT_BYTES - 256);
    let open_lines = [
        "{\"event\":\"open\",\"data\":{\"correlation_id\":\"request.operation\",".to_owned(),
        format!("\"padding\":\"{padding}\""),
        ",\"frontier\":{\"next_sequence\":0,\"retained_from_sequence\":0,\"resume_token\":\"resume\"}}}"
            .to_owned(),
    ];
    let retained = "open".len() + open_lines.iter().map(String::len).sum::<usize>() + 2;
    assert!(
        retained <= SSE_FRAME_LIMIT_BYTES && retained > SSE_FRAME_LIMIT_BYTES - 128,
        "fixture must sit just under the frame limit, got {retained}"
    );
    let body = format!(
        "event: open\n{}\n\n{}",
        open_lines
            .iter()
            .map(|line| format!("data: {line}\n"))
            .collect::<String>(),
        concat!(
            "event: completed\n",
            "id: 0\n",
            "data: {\"event\":\"completed\",\"data\":{\"sequence\":0,\"terminal\":{",
            "\"termination\":\"completed\",\"receipt\":{\"started_at\":1,\"ended_at\":2,",
            "\"effective_deadline\":{\"expires_at\":3},\"cancellation\":null,",
            "\"budget\":{\"units_consumed\":1,\"bytes_consumed\":1,\"elapsed_micros\":1},",
            "\"termination\":\"completed\"}}}}\n\n"
        )
    );
    let (base_url, server) = serve(vec![event_response(&body)]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();

    let events = client
        .stream_operation("request.operation", StreamOptions::default())
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();

    assert_eq!(events.len(), 2);
    assert_eq!(
        events[0].data["data"]["padding"].as_str().map(str::len),
        Some(padding.len())
    );
    assert!(events[1].terminal());
    server.join().unwrap();
}

fn terminal_frame(event: &str, receipt_termination: &str) -> String {
    terminal_frame_at(event, receipt_termination, 0)
}

fn terminal_frame_at(event: &str, receipt_termination: &str, sequence: u64) -> String {
    // The canonical receipt carries a cancellation observation exactly when
    // the operation was cancelled or timed out.
    let cancellation = if matches!(receipt_termination, "cancelled" | "timed_out") {
        r#"{"stage":"during_read","observed_at":2}"#
    } else {
        "null"
    };
    format!(
        concat!(
            "event: {event}\nid: {sequence}\n",
            "data: {{\"event\":\"{event}\",\"data\":{{\"sequence\":{sequence},\"terminal\":{{",
            "\"termination\":\"{event}\",\"receipt\":{{\"started_at\":1,\"ended_at\":2,",
            "\"effective_deadline\":{{\"expires_at\":3}},\"cancellation\":{cancellation},",
            "\"budget\":{{\"units_consumed\":1,\"bytes_consumed\":1,\"elapsed_micros\":1}},",
            "\"termination\":\"{receipt}\"}}}}}}}}\n\n"
        ),
        cancellation = cancellation,
        event = event,
        receipt = receipt_termination,
        sequence = sequence,
    )
}

fn cursor_open_frame(next_sequence: u64, retained: u64, token: &str) -> String {
    let event = json!({"event": "open", "data": {
        "correlation_id": "request.operation",
        "frontier": {"next_sequence": next_sequence,
            "retained_from_sequence": retained, "resume_token": token}
    }});
    format!("event: open\ndata: {event}\n\n")
}

fn cursor_item_frame(sequence: u64) -> String {
    let event = json!({"event": "item", "data": {
        "sequence": sequence, "item": {"kind": "accepted"}
    }});
    format!("event: item\nid: {sequence}\ndata: {event}\n\n")
}

fn cursor_gap_frame(sequence: u64, first: u64, last: u64, next: u64, retained: u64) -> String {
    let event = json!({"event": "resume_gap", "data": {
        "sequence": sequence,
        "gap": {"first_missing_sequence": first, "last_missing_sequence": last,
            "frontier": {"next_sequence": next, "retained_from_sequence": retained,
                "resume_token": "resume.gap"}}
    }});
    format!("event: resume_gap\nid: {sequence}\ndata: {event}\n\n")
}

#[test]
fn open_only_reconnects_keep_the_last_delivered_cursor() {
    for delivered_first in [false, true] {
        let open = cursor_open_frame(3, 0, "resume.initial");
        let first_item = cursor_item_frame(0);
        let last = format!(
            "{}{}",
            cursor_item_frame(1),
            terminal_frame_at("completed", "completed", 2)
        );
        let first = format!("{open}{}", if delivered_first { &first_item } else { "" });
        let final_body = format!(
            "{open}{}{last}",
            if delivered_first { "" } else { &first_item }
        );
        let (base_url, server) = serve(vec![
            event_response(&first),
            event_response(&open),
            event_response(&final_body),
        ]);
        let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
            .build()
            .unwrap();
        let events = client
            .stream_operation(
                "request.operation",
                StreamOptions {
                    resume: None,
                    max_reconnects: 2,
                },
            )
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            events
                .iter()
                .filter_map(|event| event.id.as_deref())
                .collect::<Vec<_>>(),
            ["0", "1", "2"]
        );
        let requests = server.join().unwrap();
        let cursor = if delivered_first { 1 } else { 0 };
        for request in &requests[1..] {
            assert!(
                request
                    .lines()
                    .next()
                    .unwrap()
                    .contains(&format!("next_sequence={cursor}"))
            );
        }
    }
}

#[test]
fn resume_gap_advances_past_all_missing_events_and_refreshes_its_token() {
    let open = cursor_open_frame(8, 5, "resume.initial");
    let first = format!("{open}{}", cursor_gap_frame(0, 0, 4, 8, 5));
    let last = format!(
        "{open}{}{}{}",
        cursor_item_frame(5),
        cursor_item_frame(6),
        terminal_frame_at("completed", "completed", 7)
    );
    let (base_url, server) = serve(vec![
        event_response(&first),
        event_response(&open),
        event_response(&last),
    ]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let events = client
        .stream_operation(
            "request.operation",
            StreamOptions {
                resume: None,
                max_reconnects: 2,
            },
        )
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        events
            .iter()
            .filter_map(|event| event.id.as_deref())
            .collect::<Vec<_>>(),
        ["0", "5", "6", "7"]
    );
    let requests = server.join().unwrap();
    assert!(
        requests[1]
            .lines()
            .next()
            .unwrap()
            .contains("next_sequence=5&resume_token=resume.gap")
    );
    assert!(
        requests[2]
            .lines()
            .next()
            .unwrap()
            .contains("next_sequence=5&resume_token=resume.initial")
    );
}

#[test]
fn terminal_replay_is_only_accepted_exactly_one_past_completion() {
    for terminal_sequence in [1, 2] {
        let body = format!(
            "{}{}",
            cursor_open_frame(3, 0, "resume.initial"),
            terminal_frame_at("completed", "completed", terminal_sequence)
        );
        let (base_url, server) = serve(vec![event_response(&body)]);
        let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
            .build()
            .unwrap();
        let mut stream = client
            .stream_operation(
                "request.operation",
                StreamOptions {
                    resume: Some(StreamResume {
                        token: "resume.caller".into(),
                        next_sequence: 3,
                    }),
                    max_reconnects: 2,
                },
            )
            .unwrap();
        assert_eq!(stream.next().unwrap().unwrap().event, "open");
        let terminal = stream.next().unwrap();
        if terminal_sequence == 2 {
            assert_eq!(terminal.unwrap().id.as_deref(), Some("2"));
        } else {
            assert!(matches!(terminal, Err(ClientError::Protocol { .. })));
        }
        assert!(stream.next().is_none());
        assert_eq!(server.join().unwrap().len(), 1);
    }
}

#[test]
fn an_explicit_delivery_cursor_survives_an_open_only_connection() {
    let open = cursor_open_frame(4, 0, "resume.initial");
    let body = format!(
        "{open}{}{}",
        cursor_item_frame(2),
        terminal_frame_at("completed", "completed", 3)
    );
    let (base_url, server) = serve(vec![event_response(&open), event_response(&body)]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let events = client
        .stream_operation(
            "request.operation",
            StreamOptions {
                resume: Some(StreamResume {
                    token: "resume.caller".into(),
                    next_sequence: 2,
                }),
                max_reconnects: 1,
            },
        )
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        events
            .iter()
            .filter_map(|event| event.id.as_deref())
            .collect::<Vec<_>>(),
        ["2", "3"]
    );
    for request in server.join().unwrap() {
        assert!(request.lines().next().unwrap().contains("next_sequence=2"));
    }
}

#[test]
fn an_event_cannot_skip_undelivered_history_without_a_gap() {
    let body = format!(
        "{}{}",
        cursor_open_frame(3, 0, "resume.initial"),
        cursor_item_frame(1)
    );
    let (base_url, server) = serve(vec![event_response(&body)]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let mut stream = client
        .stream_operation(
            "request.operation",
            StreamOptions {
                resume: None,
                max_reconnects: 2,
            },
        )
        .unwrap();
    assert_eq!(stream.next().unwrap().unwrap().event, "open");
    assert!(matches!(
        stream.next().unwrap(),
        Err(ClientError::Protocol { .. })
    ));
    assert!(stream.next().is_none());
    assert_eq!(server.join().unwrap().len(), 1);
}

#[test]
fn invalid_resume_gap_ranges_fail_closed_without_reconnecting() {
    for (sequence, first, last, next, retained) in [
        (0, 1, 4, 8, 5),
        (0, 0, 8, 8, 5),
        (0, 0, 4, 8, 9),
        (4, 4, 3, 8, 5),
    ] {
        let body = format!(
            "{}{}",
            cursor_open_frame(8, 0, "resume.initial"),
            cursor_gap_frame(sequence, first, last, next, retained)
        );
        let (base_url, server) = serve(vec![event_response(&body)]);
        let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
            .build()
            .unwrap();
        let mut stream = client
            .stream_operation(
                "request.operation",
                StreamOptions {
                    resume: None,
                    max_reconnects: 2,
                },
            )
            .unwrap();
        assert_eq!(stream.next().unwrap().unwrap().event, "open");
        assert!(matches!(
            stream.next().unwrap(),
            Err(ClientError::Protocol { .. })
        ));
        assert!(stream.next().is_none());
        assert_eq!(server.join().unwrap().len(), 1);
    }
}

#[test]
fn a_sequence_overflow_is_a_protocol_failure() {
    let body = format!(
        "{}{}",
        cursor_open_frame(u64::MAX, 0, "resume.initial"),
        terminal_frame_at("completed", "completed", u64::MAX)
    );
    let (base_url, server) = serve(vec![event_response(&body)]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let mut stream = client
        .stream_operation(
            "request.operation",
            StreamOptions {
                resume: Some(StreamResume {
                    token: "resume.caller".into(),
                    next_sequence: u64::MAX,
                }),
                max_reconnects: 2,
            },
        )
        .unwrap();
    assert_eq!(stream.next().unwrap().unwrap().event, "open");
    assert!(matches!(
        stream.next().unwrap(),
        Err(ClientError::Protocol { .. })
    ));
    assert!(stream.next().is_none());
    assert_eq!(server.join().unwrap().len(), 1);
}

#[test]
fn every_server_terminal_state_ends_the_stream_without_reconnecting() {
    for state in TerminalState::ALL {
        let name = state.as_str();
        let body = format!("{SSE_OPEN_FRAME}{}", terminal_frame(name, name));
        let (base_url, server) = serve(vec![event_response(&body)]);
        let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
            .build()
            .unwrap();
        let mut stream = client
            .stream_operation(
                "request.operation",
                StreamOptions {
                    resume: None,
                    max_reconnects: 3,
                },
            )
            .unwrap();

        assert_eq!(stream.next().unwrap().unwrap().event, "open");
        let terminal = stream.next().unwrap().unwrap();
        assert_eq!(terminal.event, name);
        assert!(terminal.terminal(), "{name} must be terminal");
        assert!(stream.next().is_none(), "{name} must end iteration");
        assert_eq!(server.join().unwrap().len(), 1, "{name} must not reconnect");
    }
}

/// Serves one scripted reply per connection: `Some` writes the response and
/// `None` reads the request and drops the connection, a transient transport
/// failure. Joins to the number of connections accepted.
fn serve_scripted(script: Vec<Option<String>>) -> (String, thread::JoinHandle<usize>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let task = thread::spawn(move || {
        let attempts = script.len();
        for reply in script {
            let (mut stream, _) = listener.accept().unwrap();
            request(&mut stream);
            if let Some(response) = reply {
                stream.write_all(response.as_bytes()).unwrap();
            }
        }
        attempts
    });
    (format!("http://{address}"), task)
}

fn scripted_stream(
    script: Vec<Option<String>>,
    max_reconnects: usize,
) -> (
    Result<tracedecay_sdk::client::OperationStream, ClientError>,
    thread::JoinHandle<usize>,
) {
    let (base_url, server) = serve_scripted(script);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let stream = client.stream_operation(
        "request.operation",
        StreamOptions {
            resume: None,
            max_reconnects,
        },
    );
    (stream, server)
}

fn open_then_eof() -> Option<String> {
    Some(event_response(SSE_OPEN_FRAME))
}

#[test]
fn dropped_reconnects_are_retried_within_the_budget() {
    let completed = terminal_frame("completed", "completed");
    let (stream, server) = scripted_stream(
        vec![
            open_then_eof(),
            None,
            None,
            Some(event_response(&completed)),
        ],
        3,
    );
    let events = stream
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .expect("two failed reconnects recover within three attempts");

    assert_eq!(
        events.iter().map(|e| e.event.as_str()).collect::<Vec<_>>(),
        ["open", "completed"]
    );
    assert_eq!(server.join().unwrap(), 4);
}

#[test]
fn exhausted_reconnect_budget_yields_one_error_then_ends() {
    let (stream, server) = scripted_stream(vec![open_then_eof(), None, None], 2);
    let mut stream = stream.unwrap();

    assert_eq!(stream.next().unwrap().unwrap().event, "open");
    assert!(matches!(
        stream.next(),
        Some(Err(ClientError::Transport(_)))
    ));
    assert!(stream.next().is_none(), "the error ends the iteration");
    assert!(stream.next().is_none());
    assert_eq!(server.join().unwrap(), 3);
}

#[test]
fn the_first_connection_is_not_retried() {
    let (stream, server) = scripted_stream(vec![None], 3);

    assert!(matches!(stream, Err(ClientError::Transport(_))));
    assert_eq!(server.join().unwrap(), 1);
}

#[test]
fn authentication_failures_on_reconnect_are_not_retried() {
    let denied = "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
    let (stream, server) = scripted_stream(vec![open_then_eof(), Some(denied.to_owned())], 3);
    let mut stream = stream.unwrap();

    assert_eq!(stream.next().unwrap().unwrap().event, "open");
    assert!(matches!(
        stream.next(),
        Some(Err(ClientError::Authentication(401)))
    ));
    assert!(stream.next().is_none());
    assert_eq!(server.join().unwrap(), 2);
}

#[test]
fn unavailable_terminal_with_a_disagreeing_receipt_is_a_protocol_error() {
    let body = format!(
        "{SSE_OPEN_FRAME}{}",
        terminal_frame("unavailable", "completed")
    );
    let (base_url, server) = serve(vec![event_response(&body)]);
    let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    let mut stream = client
        .stream_operation("request.operation", StreamOptions::default())
        .unwrap();
    assert_eq!(stream.next().unwrap().unwrap().event, "open");
    assert!(matches!(
        stream.next(),
        Some(Err(ClientError::Protocol { .. }))
    ));
    server.join().unwrap();
}

#[test]
fn http_operations_refuse_the_mcp_execution_path_with_a_typed_error() {
    let mcp = Arc::new(RecordingMcpTransport::default());
    let client = Client::builder(ConnectionMode::local(
        "http://127.0.0.1:43123",
        "project.sdk",
        "sdk-token",
    ))
    .mcp_transport(mcp.clone())
    .build()
    .expect("client configuration");

    let error = client
        .execute_mcp::<WorkflowListDefinitions>(
            &serde_json::from_value::<<WorkflowListDefinitions as TypedOperation>::Request>(json!(
                {}
            ))
            .unwrap(),
        )
        .expect_err("HTTP-bound operations must not reach the MCP bridge");
    assert!(matches!(
        error,
        ClientError::UnsupportedTransport { operation_id, .. }
            if operation_id == WorkflowListDefinitions::OPERATION_ID
    ));
    assert!(mcp.calls.lock().expect("test MCP calls lock").is_empty());
}

fn list_definitions_page(cursor: Value, started_at: u64, ended_at: u64) -> Value {
    let mut success = list_definitions_success();
    let value = &mut success["value"]["outcome"]["value"];
    value["payload"] = json!([]);
    value["page"]["cursor"] = cursor;
    value["execution"]["started_at"] = json!(started_at);
    value["execution"]["ended_at"] = json!(ended_at);
    success
}

fn problem_response(status: &str, kind: &str, retry: &str, binding_id: Option<&str>) -> String {
    // Canonically only a denial omits its diagnostic, and then its code and
    // message are the kind's own safe identity.
    let (diagnostic, code, message) = if kind == "not_found_or_not_authorized" {
        (
            Value::Null,
            kind,
            "The requested resource was not found or is not authorized",
        )
    } else {
        (
            json!({"code": "sdk.problem", "message": "problem"}),
            "sdk.problem",
            "problem",
        )
    };
    let retry_scope = match retry {
        "never" => Value::Null,
        "after_revalidate" => json!("fresh_request"),
        "after_reconcile" => json!("same_operation"),
        _ => json!("same_request"),
    };
    let mut value = json!({
        "contract": {"schema_id": "schema.application.problem", "schema_revision": 1},
        "request_id": "request.sdk",
        "problem": {
            "revision": 1, "kind": kind, "code": code, "message": message,
            "diagnostic": diagnostic, "detail": null, "committed_receipt": null,
            "owning_layer": "adapter",
            "terminality": "pre_admission", "retryable": retry != "never", "retry": retry,
            "retry_scope": retry_scope, "retry_after_millis": null, "cancellation_stage": null,
            "unavailable_classification": null, "execution_failure_classification": null,
            "request_id": "request.sdk", "trace_id": "request.sdk", "details": [],
            "legal_actions": [], "coverage": null
        }
    });
    if let Some(binding_id) = binding_id {
        value["binding_id"] = json!(binding_id);
    }
    json_response(status, json!({"kind": "problem", "value": value}))
}

fn list_definitions(
    base_url: &str,
    options: OperationRequestOptions,
) -> Result<
    tracedecay_sdk::client::TypedResponse<<WorkflowListDefinitions as TypedOperation>::Result>,
    ClientError,
> {
    let client = Client::builder(ConnectionMode::local(base_url, "project.sdk", "sdk-token"))
        .build()
        .unwrap();
    client.execute_with_options::<WorkflowListDefinitions>(
        &serde_json::from_value(json!({})).unwrap(),
        options,
    )
}

#[test]
fn page_options_reach_the_query_and_opaque_cursors_are_admitted() {
    let (base_url, server) = serve(vec![json_response(
        "200 OK",
        list_definitions_page(json!({"kind": "opaque", "cursor": "cursor.page-3"}), 1, 2),
    )]);
    let response = list_definitions(
        &base_url,
        OperationRequestOptions {
            page: Some(tracedecay_sdk::client::PageOptions {
                size: Some(5),
                cursor: Some("bc1/page-2".into()),
            }),
            ..OperationRequestOptions::default()
        },
    )
    .expect("an opaque continuation cursor is canonical");
    assert_eq!(
        response.envelope["outcome"]["value"]["page"]["cursor"],
        json!({"kind": "opaque", "cursor": "cursor.page-3"})
    );
    let requests = server.join().unwrap();
    assert!(
        requests[0].starts_with(
            "POST /projects/project.sdk/application/workflow/list-definitions?page_size=5&cursor=bc1%2Fpage-2 "
        ),
        "{}",
        requests[0]
    );
}

#[test]
fn non_canonical_page_cursors_are_protocol_failures() {
    for cursor in [
        json!("cursor.bare"),
        json!({"kind": "opaque"}),
        json!({"kind": "other", "cursor": "c"}),
    ] {
        let (base_url, server) = serve(vec![json_response(
            "200 OK",
            list_definitions_page(cursor.clone(), 1, 2),
        )]);
        let error = list_definitions(&base_url, OperationRequestOptions::default()).unwrap_err();
        assert!(
            matches!(error, ClientError::Protocol { .. }),
            "{cursor}: {error:?}"
        );
        server.join().unwrap();
    }
}

#[test]
fn page_options_outside_the_contract_are_refused_before_transport() {
    for page in [
        tracedecay_sdk::client::PageOptions {
            size: Some(0),
            cursor: None,
        },
        tracedecay_sdk::client::PageOptions {
            size: Some(1_001),
            cursor: None,
        },
        tracedecay_sdk::client::PageOptions {
            size: None,
            cursor: Some(" padded ".into()),
        },
        tracedecay_sdk::client::PageOptions {
            size: None,
            cursor: Some("x".repeat(4_097)),
        },
    ] {
        // Port 1 refuses connections, so reaching transport would surface as
        // a transport error rather than the typed request refusal.
        let error = list_definitions(
            "http://127.0.0.1:1",
            OperationRequestOptions {
                page: Some(page.clone()),
                ..OperationRequestOptions::default()
            },
        )
        .unwrap_err();
        assert!(
            matches!(error, ClientError::InvalidRequest(_)),
            "{page:?}: {error:?}"
        );
    }
}

#[test]
fn a_receipt_that_ends_before_it_starts_is_a_protocol_failure() {
    let (base_url, server) = serve(vec![json_response(
        "200 OK",
        list_definitions_page(Value::Null, 5, 2),
    )]);
    let error = list_definitions(&base_url, OperationRequestOptions::default()).unwrap_err();
    assert!(matches!(error, ClientError::Protocol { .. }), "{error:?}");
    server.join().unwrap();
}

#[test]
fn problems_must_be_bound_to_the_invoked_operation() {
    const BINDING: &str = "binding.http.workflow.list_definitions";
    let cases = [
        (
            "409 Conflict",
            "stale",
            "after_revalidate",
            Some(BINDING),
            true,
        ),
        (
            "409 Conflict",
            "stale",
            "after_revalidate",
            Some("binding.http.other"),
            false,
        ),
        ("409 Conflict", "stale", "after_revalidate", None, false),
        // A denial never discloses which binding it refused.
        (
            "404 Not Found",
            "not_found_or_not_authorized",
            "never",
            None,
            true,
        ),
        (
            "404 Not Found",
            "not_found_or_not_authorized",
            "never",
            Some(BINDING),
            false,
        ),
    ];
    for (status, kind, retry, binding, typed_problem) in cases {
        let (base_url, server) = serve(vec![problem_response(status, kind, retry, binding)]);
        let error = list_definitions(&base_url, OperationRequestOptions::default()).unwrap_err();
        let is_problem = matches!(&error, ClientError::Problem(problem) if problem.kind == kind);
        assert_eq!(
            is_problem, typed_problem,
            "{kind} bound to {binding:?}: {error:?}"
        );
        if !typed_problem {
            assert!(matches!(error, ClientError::Protocol { .. }), "{error:?}");
        }
        server.join().unwrap();
    }
}

/// The shared fixture the Node SDK suite builds detailed problem envelopes
/// from must stay the canonical derivation of each detail.
#[test]
fn shared_problem_detail_fixtures_are_the_canonical_derivation() {
    #[derive(serde::Deserialize)]
    struct Fixtures {
        problems: Vec<Value>,
    }
    let fixtures: Fixtures =
        serde_json::from_str(include_str!("../fixtures/problem-details.json")).unwrap();
    assert!(!fixtures.problems.is_empty());
    for fixture in fixtures.problems {
        let detail: tracedecay_contracts::ApplicationProblemDetailV1 =
            serde_json::from_value(fixture["detail"].clone()).unwrap();
        let problem = tracedecay_contracts::ApplicationProblem::from_detail(detail);
        let diagnostic = problem
            .diagnostic()
            .expect("detailed problems carry a diagnostic");
        let canonical = json!({
            "detail": fixture["detail"],
            "kind": problem.kind(),
            "code": diagnostic.code,
            "message": diagnostic.message,
            "retry": problem.retry(),
            "legal_actions": problem.legal_actions(),
        });
        assert_eq!(
            fixture, canonical,
            "update tests/fixtures/problem-details.json"
        );
    }
}

#[test]
fn application_redirects_preserve_the_admitted_endpoint() {
    for (status, surface, same_origin) in [
        (307, "operation", false),
        (308, "cancel", false),
        (302, "stream", false),
        (307, "operation", true),
    ] {
        let source = TcpListener::bind("127.0.0.1:0").unwrap();
        let destination = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}", source.local_addr().unwrap());
        let location = if same_origin {
            "/relocated".to_owned()
        } else {
            format!("http://{}/relocated", destination.local_addr().unwrap())
        };
        let (release, held) = std::sync::mpsc::channel();
        let server = thread::spawn(move || {
            let (mut socket, _) = source.accept().unwrap();
            socket
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            socket
                .set_write_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            let received = request(&mut socket);
            write!(
                socket,
                "HTTP/1.1 {status} Redirect\r\nLocation: {location}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            // Keep the body unfinished until the client refuses its head.
            let _ = held.recv_timeout(std::time::Duration::from_secs(5));
            (source, received)
        });
        let client = Client::builder(ConnectionMode::local(&base_url, "project.sdk", "sdk-token"))
            .timeout(std::time::Duration::from_secs(2))
            .build()
            .unwrap();
        let outcome = match surface {
            "operation" => client
                .execute::<WorkflowListDefinitions>(&serde_json::from_value(json!({})).unwrap())
                .map(|_| ()),
            "cancel" => client.cancel_operation("request.operation").map(|_| ()),
            "stream" => client
                .stream_operation(
                    "request.operation",
                    StreamOptions {
                        max_reconnects: 2,
                        ..StreamOptions::default()
                    },
                )
                .map(|_| ()),
            _ => unreachable!(),
        };
        let _ = release.send(());
        let (source, received) = server.join().unwrap();
        assert!(received.contains("authorization: Bearer sdk-token"));
        for listener in [source, destination] {
            listener.set_nonblocking(true).unwrap();
            match listener.accept() {
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {}
                Ok(_) => panic!("{surface} sent a redirected request"),
                Err(error) => panic!("redirect observer failed: {error}"),
            }
        }
        assert!(
            matches!(
                outcome,
                Err(ClientError::Protocol {
                    status: Some(received),
                    ref message,
                }) if received == status && message.contains("redirect")
            ),
            "{surface}: {outcome:?}"
        );
    }
}
