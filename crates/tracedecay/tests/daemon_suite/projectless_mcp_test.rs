use std::time::Duration;

use serde_json::json;
use tokio::io::{AsyncWriteExt, BufReader};
use tracedecay_daemon_control::handshake_for_current_client;
use tracedecay_daemon_identity::current_daemon_connection;
use tracedecay_daemon_protocol::{
    DaemonClientReadHalf, DaemonClientWriteHalf, RESET_REQUIRED_STORES_META_KEY,
    connect_to_daemon_connection, write_daemon_preamble,
};
use tracedecay_framing::BoundedLineReader;
use tracedecay_mcp::application_output::tool_result::tool_result_refusal;
use tracedecay_mcp::server::attach_stateless_request_context;
use tracedecay_mcp::{ErrorCode, JsonRpcRequest, JsonRpcResponse};
use tracedecay_runtime_core::config::ProfileRoot;

use crate::common::{canonical_existing_path, spawn_tracedecay_daemon, tempdir_or_panic};

async fn broker_request(
    reader: &mut BoundedLineReader<BufReader<DaemonClientReadHalf>>,
    writer: &mut DaemonClientWriteHalf,
    mut request: JsonRpcRequest,
) -> JsonRpcResponse {
    attach_stateless_request_context(&mut request);
    let frame = serde_json::to_string(&request).expect("encode request");
    writer
        .write_all(format!("{frame}\n").as_bytes())
        .await
        .expect("write broker request");
    let line = tokio::time::timeout(Duration::from_secs(60), reader.read_mcp_line())
        .await
        .unwrap_or_else(|_| panic!("broker request timed out: {}", request.method))
        .expect("read broker response")
        .expect("broker connection closed before responding");
    let response: JsonRpcResponse = serde_json::from_str(&line).expect("JSON-RPC response");
    assert_eq!(Some(&response.id), request.id.as_ref(), "{line}");
    response
}

#[tokio::test]
async fn initialize_on_an_open_projectless_broker_connection_negotiates_the_protocol() {
    let home = tempdir_or_panic();
    let _daemon = spawn_tracedecay_daemon(home.path());
    let profile = ProfileRoot::under_home(canonical_existing_path(home.path()));
    let connection = current_daemon_connection(profile.data_dir())
        .expect("published daemon authority")
        .into_protocol();
    let version = connection.daemon_version.as_deref().expect("daemon build");
    let handshake = handshake_for_current_client(&profile, version, None, None, false, false)
        .expect("projectless handshake");

    let search = JsonRpcRequest::decode(
        r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"tracedecay_search","arguments":{"query":"test","format":"json"}}}"#,
    )
    .expect("stateless tool request");
    for (requested, expected) in [
        (Some("2024-11-05"), "2024-11-05"),
        (Some("2025-06-18"), "2025-06-18"),
        (Some("2025-11-25"), "2025-11-25"),
        (Some("2026-07-28"), "2025-11-25"),
        (Some("2099-01-01"), "2025-11-25"),
        (None, "2025-11-25"),
    ] {
        let (reader, mut writer) = connect_to_daemon_connection(&connection)
            .await
            .expect("connect to daemon")
            .into_split();
        write_daemon_preamble(&mut writer, &connection, &handshake)
            .await
            .expect("authenticate broker connection");
        let mut reader = BoundedLineReader::new(BufReader::new(reader));

        // The first call binds the connection to the projectless dispatcher.
        let search = broker_request(&mut reader, &mut writer, search.clone()).await;
        let refusal = tool_result_refusal(&search.result.expect("tool refusal result"))
            .expect("projectless search refusal");
        assert_eq!(
            refusal.project_route_context().map(|(code, _, _)| code),
            Some("project_required")
        );

        let mut params = json!({
            "capabilities": {},
            "clientInfo": {"name": "projectless-broker-test", "version": "1"}
        });
        if let Some(requested) = requested {
            params["protocolVersion"] = json!(requested);
        }
        let initialize = JsonRpcRequest {
            jsonrpc: "2.0".to_owned(),
            id: Some(json!(2)),
            method: "initialize".to_owned(),
            params: Some(params),
        };
        let response = broker_request(&mut reader, &mut writer, initialize).await;
        let result = response
            .result
            .unwrap_or_else(|| panic!("initialize failed: {:?}", response.error));
        assert_eq!(result["protocolVersion"], expected, "{requested:?}");
        assert_eq!(
            result["capabilities"],
            json!({"tools": {"listChanged": true}})
        );
        assert_eq!(
            result["serverInfo"],
            json!({"name": "tracedecay", "version": version})
        );
        assert!(result["_meta"][RESET_REQUIRED_STORES_META_KEY].is_array());

        let resources = JsonRpcRequest {
            jsonrpc: "2.0".to_owned(),
            id: Some(json!(3)),
            method: "resources/list".to_owned(),
            params: None,
        };
        let response = broker_request(&mut reader, &mut writer, resources).await;
        assert_eq!(
            response.error.map(|error| error.code),
            Some(ErrorCode::MethodNotFound.as_i32())
        );
    }
}
