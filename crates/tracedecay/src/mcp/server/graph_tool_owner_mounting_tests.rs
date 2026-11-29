//! The core owner project open publishes before the session stores mount:
//! a call whose tool declares the project session stores answers the typed
//! `mounting` problem, while a graph-only call is answered.

use std::sync::Arc;

use serde_json::{Value, json};

use super::{McpServer, McpServerConstructionContext};
use crate::daemon::retained_test_support::{
    project_retained_owner_transport, register_project_retained_owner_for_test,
};
use tracedecay_code_index_runtime::CodeIndexSchedulerRegistryV1;
use tracedecay_code_index_runtime::project_reads::project_code_graph_projection_read_port;
use tracedecay_daemon_service::DaemonCodeGraphReadAdmission;
use tracedecay_domain::errors::TraceDecayError;
use tracedecay_graph_query::admitted_verified_graph_query_port_with_source;
use tracedecay_mcp::transport::JsonRpcRequest;
use tracedecay_runtime_core::branch_meta::{BranchMeta, save_branch_meta};
use tracedecay_session_memory::response_handles::response_handle_for;

async fn call_tool(server: &McpServer, name: &str, arguments: Value) -> Value {
    let request = JsonRpcRequest {
        jsonrpc: "2.0".to_string(),
        id: Some(json!(1)),
        method: "tools/call".to_string(),
        params: Some(json!({"name": name, "arguments": arguments})),
    };
    let response = server
        .handle_request(&request)
        .await
        .expect("tool call should produce a response");
    response
        .result
        .unwrap_or_else(|| panic!("{name} JSON-RPC error: {:?}", response.error))
}

async fn retrieve_body(server: &McpServer, envelope: &Value) -> String {
    let handle = envelope["handle"].as_str().expect("retrieval handle");
    let original_chars = envelope["original_chars"].as_u64().expect("body size");
    let mut offset = 0_u64;
    let mut body = String::new();
    let mut pages = 0;
    loop {
        let retrieved = call_tool(
            server,
            "tracedecay_retrieve",
            json!({"handle": handle, "offset": offset, "format": "json"}),
        )
        .await;
        assert_ne!(retrieved["isError"], true, "{retrieved}");
        let page: Value = serde_json::from_str(
            retrieved["content"][0]["text"]
                .as_str()
                .expect("retrieve JSON"),
        )
        .expect("retrieved page");
        assert_eq!(page["handle"], handle);
        assert_eq!(page["offset"], offset);
        assert_eq!(page["original_chars"], original_chars);
        let content = page["content"].as_str().expect("page content");
        let end = offset + content.chars().count() as u64;
        assert!(end <= original_chars);
        body.push_str(content);
        pages += 1;
        match page["next_offset"].as_u64() {
            Some(next) => {
                assert_eq!(page["has_more"], true);
                assert_eq!(next, end);
                assert!(next > offset, "retrieval must advance");
                offset = next;
            }
            None => {
                assert_eq!(page["has_more"], false);
                assert_eq!(end, original_chars);
                break;
            }
        }
    }
    assert!(pages > 1, "oversized status must span retrieval pages");
    assert_eq!(body.chars().count() as u64, original_chars);
    assert_eq!(response_handle_for(&body), handle);
    body
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_store_tool_on_the_core_owner_is_mounting_while_graph_tools_answer() {
    let (mut context, dir, _profile) =
        crate::test_support::host_admission::registered_git_project_context_for_test(
            "project.core-owner",
        )
        .await;
    // Core composition publishes real graph authority before the session
    // stores mount. An unseated scheduler represents an unavailable index.
    let scope = context
        .admitted_project_scope
        .clone()
        .expect("registered project scope");
    let graph_admission: super::CodeGraphReadAdmissionPort =
        Arc::new(DaemonCodeGraphReadAdmission::production(
            context.cg.project_root().to_path_buf(),
            scope.clone(),
            Arc::clone(context.cg.configuration_runtime()),
        ));
    let graph_projection = project_code_graph_projection_read_port(
        CodeIndexSchedulerRegistryV1::new(1),
        context.cg.project_root().to_path_buf(),
        scope,
    );
    let graph_query = admitted_verified_graph_query_port_with_source(
        Arc::clone(&graph_admission),
        Arc::clone(&graph_projection),
        context.cg.source_read_context(),
    );
    context = context
        .with_code_graph_read_admission_port(graph_admission)
        .with_code_graph_projection_read_port(graph_projection)
        .with_verified_graph_query_port(graph_query);
    let branch_meta_root = context.cg.store_layout().data_root.clone();
    let mut branch_meta = BranchMeta::new("main");
    branch_meta.add_branch("feature/login", "main");
    save_branch_meta(&branch_meta_root, &branch_meta).expect("tracked branches");
    // The core owner serves before the project session store mounts.
    let session_database = context
        .project_session_db
        .clone()
        .expect("registered session store");
    context.project_session_db = None;
    let transport = project_retained_owner_transport(&context).expect("core-owner transport");
    let server = McpServer::new_with_context(
        context
            .with_application_invocation_executor(Arc::clone(&transport.executor))
            .with_daemon_invocation_service(transport.service.clone()),
    )
    .await;
    register_project_retained_owner_for_test(&transport.service, &server)
        .await
        .expect("core-owner registration");

    let pr_context = call_tool(
        &server,
        "tracedecay_pr_context",
        json!({"view": "symbols", "base_ref": "main", "head_ref": "HEAD", "cursor": "continuation"}),
    )
    .await;
    assert_eq!(
        pr_context["structuredContent"]["problem"]["code"],
        json!("application.runtime.mounting"),
        "{pr_context}"
    );

    let branch_status = call_tool(
        &server,
        "tracedecay_status",
        json!({"format": "json", "include_branch_diagnostics": true}),
    )
    .await;
    let status: Value = serde_json::from_str(
        branch_status["content"][0]["text"]
            .as_str()
            .expect("status JSON"),
    )
    .expect("inline status");
    assert_eq!(
        status["branch_diagnostics"]["tracked_branch_count"], 2,
        "{branch_status}"
    );

    let brief = call_tool(
        &server,
        "tracedecay_pr_context",
        json!({"base_ref": "HEAD", "head_ref": "HEAD", "format": "json"}),
    )
    .await;
    let text = brief["content"][0]["text"]
        .as_str()
        .expect("brief tool text");
    let served: tracedecay_contracts::retrieval::PrContextBriefV1 =
        serde_json::from_str(text).unwrap_or_else(|error| panic!("{error}: {brief}"));
    let head = std::process::Command::new(
        tracedecay_runtime_core::git::try_git_program().expect("git executable"),
    )
    .args(["rev-parse", "HEAD"])
    .current_dir(dir.path())
    .output()
    .expect("fixture HEAD");
    assert!(head.status.success());
    assert_eq!(
        served.head_oid,
        String::from_utf8(head.stdout).unwrap().trim()
    );
    assert_eq!(served.base_oid, served.head_oid);
    assert_eq!(served.files_changed, 0);
    assert_eq!(
        served.source_analysis.state,
        tracedecay_contracts::retrieval::PrContextSourceStateV1::Ready
    );
    assert_eq!(
        served.graph_analysis.state,
        tracedecay_contracts::retrieval::PrContextSourceStateV1::Unavailable
    );
    assert!(served.freshness.is_none());

    let active = call_tool(
        &server,
        "tracedecay_active_project",
        json!({"format": "json"}),
    )
    .await;
    let text = active["content"][0]["text"].as_str().expect("tool text");
    let answer: Value = serde_json::from_str(text).expect("active project JSON");
    assert_eq!(
        answer["project_id"],
        json!("project.core-owner"),
        "{answer}"
    );
    // The reported root is spelled for the host (plain vs verbatim, 8.3
    // aliases); assert it identifies the fixture dir, not a spelling.
    let reported_root = answer["project_root"]
        .as_str()
        .expect("project_root string");
    assert!(
        tracedecay_runtime_core::path_safety::same_canonical_path(
            std::path::Path::new(reported_root),
            dir.path()
        ),
        "{answer}"
    );

    // A core retained after a failed full upgrade must stop telling Doctor
    // to wait for a reader that will never publish on this attempt.
    let root = dir.path().canonicalize().expect("registered project root");
    let publication = transport
        .service
        .project_runtimes
        .begin_publication(&root)
        .expect("core-owner publication");
    assert!(
        transport
            .service
            .project_runtimes
            .mark_publication_failed(&publication)
    );
    let failed = call_tool(
        &server,
        "tracedecay_runtime",
        json!({"doctor_report": true, "format": "json"}),
    )
    .await;
    assert_eq!(
        failed["structuredContent"]["problem"]["code"],
        json!("application.runtime.owner_failed"),
        "{failed}"
    );
    assert_eq!(failed["structuredContent"]["problem"]["retry"], "never");
    let branch_status = call_tool(
        &server,
        "tracedecay_status",
        json!({"format": "json", "include_branch_diagnostics": true}),
    )
    .await;
    let status: Value = serde_json::from_str(
        branch_status["content"][0]["text"]
            .as_str()
            .expect("status JSON"),
    )
    .expect("inline status after failed upgrade");
    assert_eq!(
        status["branch_diagnostics"]["tracked_branch_count"], 2,
        "{branch_status}"
    );

    // If reader composition fails after session admission names a reset,
    // preserve the exact reset refusal instead of inventing more warming.
    let publication = transport
        .service
        .project_runtimes
        .begin_publication(&root)
        .expect("core-owner retry publication");
    let refusal = tracedecay_mcp::reset_required_detail(&TraceDecayError::reset_required(
        "observations",
        "session observation authority is stale",
    ))
    .expect("typed observation reset detail");
    assert!(
        transport
            .service
            .project_runtimes
            .mark_publication_reset_required(&publication, refusal.clone())
    );
    let reset = call_tool(
        &server,
        "tracedecay_runtime",
        json!({"doctor_report": true, "format": "json"}),
    )
    .await;
    assert_eq!(
        reset["structuredContent"]["problem"]["code"], "application.reset-required",
        "{reset}"
    );
    assert_eq!(
        reset["structuredContent"]["problem"]["detail"],
        serde_json::to_value(&refusal).expect("reset detail JSON"),
        "{reset}"
    );

    let branch_status = call_tool(
        &server,
        "tracedecay_status",
        json!({"format": "json", "include_branch_diagnostics": true}),
    )
    .await;
    let status: Value = serde_json::from_str(
        branch_status["content"][0]["text"]
            .as_str()
            .expect("status JSON"),
    )
    .expect("inline status during session reset");
    assert_eq!(
        status["branch_diagnostics"]["tracked_branch_count"], 2,
        "{branch_status}"
    );

    for index in 0..300 {
        branch_meta.add_branch(
            &format!("feature/branch-{index:03}-with-enough-detail-to-exceed-status-bounds"),
            "main",
        );
    }
    save_branch_meta(&branch_meta_root, &branch_meta).expect("large branch listing");
    let oversized = call_tool(
        &server,
        "tracedecay_status",
        json!({"format": "json", "include_branch_diagnostics": true}),
    )
    .await;
    assert_eq!(
        oversized["structuredContent"]["problem"]["code"], "application.reset-required",
        "{oversized}"
    );
    assert_eq!(
        oversized["structuredContent"]["problem"]["detail"],
        serde_json::to_value(&refusal).expect("reset detail"),
        "{oversized}"
    );
    let markdown = call_tool(
        &server,
        "tracedecay_status",
        json!({"include_branch_diagnostics": true}),
    )
    .await;
    assert_ne!(markdown["isError"], true, "{markdown}");
    assert!(
        markdown["content"][0]["text"]
            .as_str()
            .expect("markdown status")
            .contains("Project Status")
    );

    let publication = transport
        .service
        .project_runtimes
        .begin_publication(&root)
        .expect("retry publication");
    let warming = call_tool(
        &server,
        "tracedecay_status",
        json!({"format": "json", "include_branch_diagnostics": true}),
    )
    .await;
    assert_eq!(
        warming["structuredContent"]["problem"]["code"], "application.runtime.mounting",
        "{warming}"
    );

    // A profile-session reset can leave the project publisher registered
    // while the retained core still has no store for handle retrieval.
    let graph = server.cg_snapshot().await;
    let scope = server
        .admitted_project_scope()
        .expect("admitted project scope");
    let configuration = graph
        .configuration_runtime()
        .client()
        .current()
        .await
        .expect("configuration");
    let access = tracedecay_daemon_service::daemon_owned_project_source_access_at(
        &scope,
        &root,
        &configuration,
        tracedecay_contracts::now_micros(),
    )
    .expect("project source access");
    let handles =
        tracedecay_mcp::response_handles::ResponseHandleStore::registered(session_database.clone());
    tracedecay_daemon_service::DaemonFeedbackRuntimeRegistrar::new(&transport.service)
        .open_and_register(
            graph.db().clone(),
            root.clone(),
            handles,
            scope.clone(),
            access,
            Arc::new(
                tracedecay_daemon_service::DaemonCallableCodeAuthorizationSource::production(
                    root.clone(),
                    scope.clone(),
                    Arc::clone(graph.configuration_runtime()),
                ),
            ),
        )
        .await
        .expect("registered response publisher");
    let warming = call_tool(
        &server,
        "tracedecay_status",
        json!({"format": "json", "include_branch_diagnostics": true}),
    )
    .await;
    assert_eq!(
        warming["structuredContent"]["problem"]["code"], "application.runtime.mounting",
        "{warming}"
    );
    assert!(
        transport
            .service
            .project_runtimes
            .mark_publication_reset_required(&publication, refusal.clone())
    );
    let reset = call_tool(
        &server,
        "tracedecay_status",
        json!({"format": "json", "include_branch_diagnostics": true}),
    )
    .await;
    assert_eq!(
        reset["structuredContent"]["problem"]["code"], "application.reset-required",
        "{reset}"
    );
    assert_eq!(
        reset["structuredContent"]["problem"]["detail"],
        serde_json::to_value(&refusal).expect("reset detail"),
        "{reset}"
    );
    assert_eq!(reset["isError"], true);
    let reset_body: Value =
        serde_json::from_str(reset["content"][0]["text"].as_str().expect("reset JSON"))
            .expect("typed reset body");
    assert!(reset_body.get("handle").is_none());
    let publication = transport
        .service
        .project_runtimes
        .begin_publication(&root)
        .expect("failed retry publication");
    assert!(
        transport
            .service
            .project_runtimes
            .mark_publication_failed(&publication)
    );
    let failed = call_tool(
        &server,
        "tracedecay_status",
        json!({"format": "json", "include_branch_diagnostics": true}),
    )
    .await;
    assert_eq!(
        failed["structuredContent"]["problem"]["code"], "application.runtime.owner_failed",
        "{failed}"
    );
    assert_eq!(failed["structuredContent"]["problem"]["retry"], "never");

    // Full composition installs a graph owner with the same registered store
    // before it marks Ready. The original core connection then invokes that
    // current owner for retrieval, just as the branch-list CLI does.
    let publication = transport
        .service
        .project_runtimes
        .begin_publication(&root)
        .expect("full retry publication");
    let full_server = McpServer::new_with_context(
        McpServerConstructionContext::direct(Arc::clone(&graph), None)
            .with_direct_databases(None, None, Some(session_database), None)
            .with_admitted_project_scope(scope.clone())
            .with_application_invocation_executor(Arc::clone(&transport.executor))
            .with_daemon_invocation_service(transport.service.clone()),
    )
    .await;
    full_server
        .register_graph_tool_owner_on(&transport.service, &root, scope)
        .await
        .expect("full graph owner with retrieval authority");
    assert!(
        transport
            .service
            .project_runtimes
            .mark_publication_ready(&publication)
    );
    let recovered = call_tool(
        &server,
        "tracedecay_status",
        json!({"format": "json", "include_branch_diagnostics": true}),
    )
    .await;
    let envelope: Value = serde_json::from_str(
        recovered["content"][0]["text"]
            .as_str()
            .expect("truncated status JSON"),
    )
    .expect("truncation envelope");
    assert_eq!(envelope["truncated"], true, "{recovered}");
    let body = retrieve_body(&server, &envelope).await;
    let complete: Value = serde_json::from_str(&body).expect("complete status JSON");
    assert_eq!(complete["branch_diagnostics"]["tracked_branch_count"], 302);
    let branches = complete["branch_diagnostics"]["branches"]
        .as_array()
        .expect("complete branch diagnostic rows");
    assert_eq!(branches.len(), 302);
    assert!(branches.iter().any(|branch| {
        branch["name"] == "feature/branch-299-with-enough-detail-to-exceed-status-bounds"
    }));
}
