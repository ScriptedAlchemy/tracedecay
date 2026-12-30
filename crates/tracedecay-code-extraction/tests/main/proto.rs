use tracedecay_domain::*;

include!("support/fixtures.rs");
include!("support/names.rs");

#[test]
fn test_proto_declarations_by_kind() {
    let result = extract_fixture("sample.proto");
    let expected: [(NodeKind, &[&str]); 7] = [
        (
            NodeKind::Use,
            &[
                "google/protobuf/timestamp.proto",
                "google/protobuf/empty.proto",
            ],
        ),
        (
            NodeKind::ProtoMessage,
            &[
                "Endpoint",
                "ConnectionConfig",
                "AuthConfig",
                "ConnectionStatus",
                "DisconnectRequest",
                "HealthCheckRequest",
                "HealthCheckResponse",
            ],
        ),
        (NodeKind::Enum, &["LogLevel"]),
        (
            NodeKind::EnumVariant,
            &[
                "LOG_LEVEL_UNSPECIFIED",
                "LOG_LEVEL_DEBUG",
                "LOG_LEVEL_INFO",
                "LOG_LEVEL_WARNING",
                "LOG_LEVEL_ERROR",
            ],
        ),
        (NodeKind::ProtoService, &["ConnectionService"]),
        (
            NodeKind::ProtoRpc,
            &["Connect", "Disconnect", "HealthCheck"],
        ),
        (
            NodeKind::Field,
            &[
                "host",
                "port",
                "tls",
                "endpoint",
                "max_retries",
                "timeout_ms",
                "log_level",
                "token",
                "username",
                "auth",
                "round_robin",
                "least_connections",
                "connected",
                "connection_id",
                "connection_id",
                "connection_id",
                "healthy",
                "latency_ms",
            ],
        ),
    ];
    for (kind, expected) in expected {
        assert_eq!(names(&result, kind), expected);
    }
}

#[test]
fn test_proto_nested_message() {
    let result = extract_fixture("sample.proto");
    let auth = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::ProtoMessage && n.name == "AuthConfig");
    assert!(auth.is_some(), "nested AuthConfig message not found");

    let conn_config = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::ProtoMessage && n.name == "ConnectionConfig")
        .unwrap();
    let auth_config = auth.unwrap();
    assert!(
        result.edges.iter().any(|e| e.source == conn_config.id
            && e.target == auth_config.id
            && e.kind == EdgeKind::Contains),
        "expected Contains edge from ConnectionConfig to AuthConfig"
    );
}

/// The visitor recurses once for each nested message.
#[test]
fn deeply_nested_messages_keep_the_next_declaration() {
    const LEVELS: usize = 2_000;
    let source = format!(
        "syntax = \"proto3\";\n{}{}\nmessage After {{}}\n",
        "message M { ".repeat(LEVELS),
        "}".repeat(LEVELS)
    );
    let nodes = std::thread::Builder::new()
        .stack_size(tracedecay_code_extraction::depth::EXTRACTION_STACK_BYTES / 4)
        .spawn(move || crate::extract("deep.proto", &source).result.nodes)
        .unwrap()
        .join()
        .unwrap();
    assert!(nodes.iter().filter(|node| node.name == "M").count() > 100);
    assert!(nodes.iter().any(|node| node.name == "After"));
}

#[test]
fn test_proto_field_signature() {
    let result = extract_fixture("sample.proto");
    let host = result
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::Field && node.name == "host")
        .unwrap();
    assert!(
        host.signature.as_ref().unwrap().contains("string"),
        "host signature should contain type"
    );
    assert!(
        host.signature.as_ref().unwrap().contains("1"),
        "host signature should contain field number"
    );
}

#[test]
fn test_proto_service_contains_rpcs() {
    let result = extract_fixture("sample.proto");
    let service = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::ProtoService && n.name == "ConnectionService")
        .unwrap();
    let rpcs: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::ProtoRpc)
        .collect();
    for rpc in &rpcs {
        assert!(
            result.edges.iter().any(|e| e.source == service.id
                && e.target == rpc.id
                && e.kind == EdgeKind::Contains),
            "expected Contains edge from service to rpc '{}'",
            rpc.name
        );
    }
}
