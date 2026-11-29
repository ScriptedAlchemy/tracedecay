//! The core owner project open publishes before the session stores mount:
//! a call whose tool declares the project session stores answers the typed
//! `mounting` problem, while a graph-only call is answered.

use std::sync::Arc;

use serde_json::{Value, json};

use super::McpServer;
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

    // The same connection retains its core server. Register the production
    // publisher after the read, then prove a later read can publish through it.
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
        tracedecay_mcp::response_handles::ResponseHandleStore::registered(session_database);
    tracedecay_daemon_service::DaemonFeedbackRuntimeRegistrar::new(&transport.service)
        .open_and_register(
            graph.db().clone(),
            root.clone(),
            handles.clone(),
            scope.clone(),
            access,
            Arc::new(
                tracedecay_daemon_service::DaemonCallableCodeAuthorizationSource::production(
                    root.clone(),
                    scope,
                    Arc::clone(graph.configuration_runtime()),
                ),
            ),
        )
        .await
        .expect("registered response publisher");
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
    let handle = envelope["handle"]
        .as_str()
        .expect("registered retrieval handle");
    let stored = handles
        .lookup(
            handle,
            tracedecay_runtime_core::tracedecay::current_timestamp(),
        )
        .await
        .expect("read registered handle");
    let tracedecay_mcp::response_handles::ResponseHandleLookup::Found(record) = stored else {
        panic!("registered status body must be retrievable");
    };
    let complete: Value = serde_json::from_str(&record.content).expect("complete status JSON");
    assert_eq!(complete["branch_diagnostics"]["tracked_branch_count"], 302);
    let branches = complete["branch_diagnostics"]["branches"]
        .as_array()
        .expect("complete branch diagnostic rows");
    assert_eq!(branches.len(), 302);
    assert!(branches.iter().any(|branch| {
        branch["name"] == "feature/branch-299-with-enough-detail-to-exceed-status-bounds"
    }));
}
