//! `tracedecay_dashboard` through the production MCP server and the project's
//! graph-tool owner, plus a live HTTP probe of /api/capabilities on the
//! returned URL.

#![cfg(feature = "test-transport")]

use std::time::Duration;

use serde_json::{Value, json};

use crate::common::http_agent;
use crate::support::{extract_text, handle_real_server_tool_call, production_composition_fixture};
use tracedecay_application::operation_stream::OperationKind;
use tracedecay_contracts::{
    CancellationContext, CancellationObservation, CancellationStage, CapabilityGrantId,
    CapabilityGrantSnapshot, Deadline, DisclosureClass, OperationBudgetUsage, OperationReceipt,
    OperationTermination, RequestContext, RequestId, now_micros,
};
use tracedecay_domain::{ActorId, ManifestDigest, ProjectId, UtcMicros};
use tracedecay_tool_catalog::{CapabilityId, UseCaseId};

/// The dashboard manager is process-global (one dashboard per MCP server
/// process), so these tests must not run concurrently: serialize them.
pub(crate) static TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn dashboard_refusal(
    fixture: &crate::support::ProductionCompositionFixture,
    arguments: Value,
) -> String {
    dashboard_problem(fixture, arguments).await["message"]
        .as_str()
        .expect("problem message")
        .to_owned()
}

async fn dashboard_problem(
    fixture: &crate::support::ProductionCompositionFixture,
    mut arguments: Value,
) -> Value {
    arguments["format"] = json!("json");
    let response = fixture
        .harness
        .call_tool(&fixture.project_root, "tracedecay_dashboard", arguments)
        .await
        .expect("production dashboard invocation");
    let result = serde_json::to_value(response.result.expect("refusal result")).unwrap();
    assert_eq!(result["isError"], json!(true), "{result}");
    let envelope: Value =
        serde_json::from_str(result["content"][0]["text"].as_str().expect("refusal text"))
            .expect("problem envelope JSON");
    envelope["problem"].clone()
}

// Multi-thread runtime: the blocking ureq probe must not starve the spawned
// axum server task (same reason dashboard_api_test.rs builds a 2-worker runtime).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tracedecay_dashboard_tool_refuses_without_starting() {
    let _guard = TEST_LOCK.lock().await;
    let fixture = production_composition_fixture().await;
    let server = fixture
        .harness
        .server(&fixture.project_root)
        .expect("production project server");

    let missing = dashboard_problem(&fixture, json!({ "port": 0 })).await;
    assert_eq!(
        missing["diagnostic"]["code"], "dashboard_missing",
        "{missing}"
    );
    assert!(
        missing["message"]
            .as_str()
            .unwrap()
            .contains("@tracedecay/dashboard@"),
        "{missing}"
    );

    let wildcard = dashboard_refusal(&fixture, json!({ "host": "0.0.0.0", "port": 0 })).await;
    assert!(
        wildcard.contains("loopback-only"),
        "unexpected error: {wildcard}"
    );
    assert_eq!(
        dashboard_refusal(&fixture, json!({ "bind": "127.0.0.1", "port": 0 })).await,
        "invalid arguments for tracedecay_dashboard: unknown field `bind`, expected one of `action`, `host`, `port`"
    );
    assert_eq!(
        dashboard_refusal(&fixture, json!({ "port": 70000 })).await,
        "invalid arguments for tracedecay_dashboard: invalid value: integer `70000`, expected u16"
    );

    let stop_res =
        handle_real_server_tool_call(&server, "tracedecay_dashboard", json!({ "action": "stop" }))
            .await;
    assert_eq!(extract_text(&stop_res), r#"{"status":"not_running"}"#);
    fixture.harness.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tracedecay_dashboard_tool_starts_and_returns_url_and_serves_capabilities() {
    let _guard = TEST_LOCK.lock().await;
    let fixture = production_composition_fixture().await;
    crate::dashboard_package::install_dashboard_package(fixture.harness.profile_root());
    let server = fixture
        .harness
        .server(&fixture.project_root)
        .expect("production project server");

    // Start via the MCP dispatch (uses current cg's project)
    let res = handle_real_server_tool_call(
        &server,
        "tracedecay_dashboard",
        json!({ "host": "127.0.0.1", "port": 0, "format": "json" }),
    )
    .await;

    let content_text = res
        .get("content")
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
        .and_then(|t| t.get("text"))
        .and_then(|s| s.as_str())
        .expect("text result");

    let payload: Value = serde_json::from_str(content_text).expect("dashboard payload");
    let port = payload["port"].as_u64().expect("bound port");
    assert_ne!(port, 0, "an ephemeral request reports the port it bound");
    let launch_url = payload["url"].as_str().expect("dashboard url").to_owned();
    let token = launch_url
        .strip_prefix(&format!("http://127.0.0.1:{port}/?token="))
        .unwrap_or_else(|| panic!("the returned URL is the listener's launch URL: {launch_url}"));
    assert!(
        token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()),
        "the launch token is 32 random bytes in hex: {token}"
    );
    assert_eq!(
        payload,
        json!({
            "status": "started",
            "url": launch_url,
            "host": "127.0.0.1",
            "port": port,
        })
    );

    // Any local account can reach the loopback port; without the token the
    // dashboard must refuse reads and mutations alike.
    let anonymous = http_agent();
    let origin = format!("http://127.0.0.1:{port}");
    let mut refused = anonymous
        .get(&format!("{origin}/api/capabilities"))
        .call()
        .expect("unauthenticated capabilities response");
    assert_eq!(refused.status().as_u16(), 401);
    let refusal: Value =
        serde_json::from_str(&refused.body_mut().read_to_string().unwrap()).unwrap();
    assert_eq!(refusal["error"], json!("dashboard_request_unauthenticated"));
    let mutation = anonymous
        .post(&format!("{origin}/api/automation/scheduler/pause"))
        .send_json(json!({}))
        .expect("unauthenticated mutation response");
    assert_eq!(mutation.status().as_u16(), 401);
    let forged = anonymous
        .get(&format!("{origin}/?token={}", "0".repeat(64)))
        .call()
        .expect("forged launch response");
    assert!(
        forged.headers().get("location").is_none() && forged.headers().get("set-cookie").is_none(),
        "a forged launch URL earns no redirect and no credential"
    );

    // A browser opening the launch URL is redirected to the tokenless path
    // with the token in the URL fragment, never in a cookie that other loopback
    // ports would receive; the page then sends it as a request header.
    let agent = tracedecay_application::http_agent::http_agent(
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(4)))
            .build(),
    );
    let launched = agent.get(&launch_url).call().expect("launch URL response");
    assert_eq!(launched.status().as_u16(), 303);
    assert_eq!(
        launched.headers()["location"],
        format!("/#token={token}").as_str()
    );
    assert!(launched.headers().get("set-cookie").is_none());
    let cap_url = format!(
        "{}/api/capabilities",
        crate::common::dashboard_api_base_url(&launch_url)
    );
    // Give the background server a moment to accept (rarely needed but robust)
    for _ in 0..40 {
        if let Ok(mut resp) = agent.get(&cap_url).call()
            && resp.status().as_u16() == 200
        {
            let raw = resp.body_mut().read_to_string().unwrap_or_default();
            let body: Value = serde_json::from_str(&raw).unwrap_or(json!({}));
            assert_eq!(body.get("name"), Some(&json!("tracedecay-dashboard")));
            assert!(body.get("features").is_some());
            // success, now stop it via tool for cleanup
            let _stop = handle_real_server_tool_call(
                &server,
                "tracedecay_dashboard",
                json!({ "action": "stop" }),
            )
            .await;
            fixture.harness.shutdown().await;
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("dashboard at {origin} did not serve /api/capabilities in time");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tracedecay_dashboard_mount_uses_daemon_operation_authority() {
    let _guard = TEST_LOCK.lock().await;
    let fixture = production_composition_fixture().await;
    crate::dashboard_package::install_dashboard_package(fixture.harness.profile_root());
    let server = fixture
        .harness
        .server(&fixture.project_root)
        .expect("production project server");
    let project_id = ProjectId::new(
        fixture
            .harness
            .project_id(&fixture.project_root)
            .await
            .expect("registered project identity"),
    )
    .expect("valid project id");
    let scope = tracedecay_code_index_runtime::resolved_scope_for_project(
        &fixture.project_root,
        &project_id,
    )
    .expect("exact project scope");
    let observed_at = now_micros();
    let deadline =
        Deadline::new(UtcMicros(observed_at.0.saturating_add(60_000_000))).expect("deadline");
    let grant = CapabilityGrantSnapshot::new(
        CapabilityGrantId::new("grant.dashboard-operation-mount").expect("grant id"),
        1,
        ManifestDigest::new(format!("sha256:{}", "a".repeat(64))).expect("digest"),
        ActorId::new("actor.dashboard-operation-mount").expect("actor"),
        observed_at,
        deadline.expires_at,
        scope.clone(),
        std::collections::BTreeSet::from([
            CapabilityId::new("capability.dashboard-operation").expect("capability")
        ]),
        std::collections::BTreeSet::from([
            UseCaseId::new("use-case.dashboard-operation").expect("use case")
        ]),
        DisclosureClass::Metadata,
    )
    .expect("grant");
    let request_id = RequestId::new("request.dashboard-operation-mount").expect("request id");
    let context = RequestContext::new(
        ActorId::new("actor.dashboard-operation-client").expect("client actor"),
        scope,
        grant,
        request_id.clone(),
        deadline,
        CancellationContext::active("cancel.dashboard-operation-mount").expect("cancellation"),
    )
    .expect("operation context");
    let authority = fixture
        .harness
        .operation_events()
        .expect("daemon authority");
    let emitter = authority
        .begin(&context, OperationKind::GitPreview, observed_at)
        .await
        .expect("retained operation begins");

    let response = handle_real_server_tool_call(
        &server,
        "tracedecay_dashboard",
        json!({ "host": "127.0.0.1", "port": 0, "format": "json" }),
    )
    .await;
    let content_text = response
        .get("content")
        .and_then(|content| content.as_array())
        .and_then(|content| content.first())
        .and_then(|item| item.get("text"))
        .and_then(|text| text.as_str())
        .expect("dashboard start text");
    let payload: Value = serde_json::from_str(content_text).expect("dashboard payload");
    let launch_url = payload["url"].as_str().expect("launch url").to_owned();
    let base_url = crate::common::dashboard_api_base_url(&launch_url);
    let operation_path = format!("{base_url}/api/application/operations/{request_id}");

    let agent = http_agent();
    let mut cancel = agent
        .post(&format!("{operation_path}/cancel"))
        .send_empty()
        .expect("authenticated cancel response");
    assert_eq!(cancel.status().as_u16(), 202);
    let cancel_body = cancel.body_mut().read_to_string().expect("cancel body");
    assert!(
        cancel_body.contains("\"status\":\"requested\""),
        "{cancel_body}"
    );
    assert!(emitter.is_cancelled());

    let terminal = OperationReceipt {
        started_at: UtcMicros(observed_at.0.saturating_sub(1)),
        ended_at: observed_at,
        effective_deadline: context.deadline().clone(),
        cancellation: Some(CancellationObservation {
            stage: CancellationStage::DuringRead,
            observed_at,
        }),
        budget: OperationBudgetUsage::default(),
        termination: OperationTermination::Cancelled,
    };
    terminal.validate().expect("cancelled receipt");
    emitter.terminal(terminal).await.expect("terminal event");

    let events = agent
        .get(&format!("{operation_path}/events?next_sequence=0"))
        .call()
        .expect("SSE response");
    assert_eq!(events.status().as_u16(), 200);
    assert_eq!(events.headers()["content-type"], "text/event-stream");
    let body = events.into_body().read_to_string().expect("SSE body");
    assert!(body.contains("event: open"), "{body}");
    assert!(body.contains("event: cancelled"), "{body}");
    assert!(body.contains("request.dashboard-operation-mount"), "{body}");

    let _stop =
        handle_real_server_tool_call(&server, "tracedecay_dashboard", json!({ "action": "stop" }))
            .await;
    fixture.harness.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tracedecay_dashboard_tool_is_idempotent_and_supports_stop() {
    let _guard = TEST_LOCK.lock().await;
    let fixture = production_composition_fixture().await;
    crate::dashboard_package::install_dashboard_package(fixture.harness.profile_root());
    let server = fixture
        .harness
        .server(&fixture.project_root)
        .expect("production project server");

    let res1 =
        handle_real_server_tool_call(&server, "tracedecay_dashboard", json!({"port": 0})).await;
    let text1 = extract_text(&res1);
    let url1 = extract_url(text1);

    // second start returns same (already)
    let res2 =
        handle_real_server_tool_call(&server, "tracedecay_dashboard", json!({"port": 0})).await;
    let text2 = extract_text(&res2);
    assert!(
        text2.contains("already_running"),
        "second should be already: {}",
        text2
    );
    let url2 = extract_url(text2);
    assert_eq!(url1, url2, "idempotent url");

    // stop
    let stop_res =
        handle_real_server_tool_call(&server, "tracedecay_dashboard", json!({"action": "stop"}))
            .await;
    let stop_text = extract_text(&stop_res);
    assert!(
        stop_text.contains("stopped"),
        "stop should report stopped: {}",
        stop_text
    );

    // stop again is not_running
    let stop2 =
        handle_real_server_tool_call(&server, "tracedecay_dashboard", json!({"action": "stop"}))
            .await;
    assert!(extract_text(&stop2).contains("not_running"));
    fixture.harness.shutdown().await;
}

fn extract_url(text: &str) -> String {
    if let Some(start) = text.find("http://") {
        let rest = &text[start..];
        let end = rest.find(['"', ' ', '\n', '}']).unwrap_or(rest.len());
        let mut u = rest[..end].to_string();
        if !u.ends_with('/') {
            u.push('/');
        }
        return u;
    }
    "".into()
}
