#![cfg(feature = "lang-dockerfile")]

use tracedecay_code_extraction::graph::*;

include!("support/edges.rs");
include!("support/fixtures.rs");
include!("support/names.rs");

/// Stages are modules, `ENV` and `ARG` are constants, and `EXPOSE` and `LABEL`
/// are fields.
#[test]
fn test_dockerfile_declarations_by_kind() {
    let result = extract_fixture("sample.dockerfile");
    let expected: [(NodeKind, &[&str]); 4] = [
        (NodeKind::File, &["sample.dockerfile"]),
        (NodeKind::Module, &["builder", "runtime"]),
        (
            NodeKind::Const,
            &["APP_VERSION", "CARGO_HOME", "APP_PORT", "LOG_LEVEL"],
        ),
        (NodeKind::Field, &["8080", "maintainer", "version"]),
    ];
    for (kind, expected) in expected {
        assert_eq!(names(&result, kind), expected);
    }
}

#[test]
fn test_dockerfile_contains_edges() {
    let result = extract_fixture("sample.dockerfile");
    assert_eq!(
        edge_pairs(&result, EdgeKind::Contains),
        [
            ("sample.dockerfile", "builder"),
            ("builder", "APP_VERSION"),
            ("builder", "CARGO_HOME"),
            ("builder", "8080"),
            ("sample.dockerfile", "runtime"),
            ("runtime", "maintainer"),
            ("runtime", "version"),
            ("runtime", "APP_PORT"),
            ("runtime", "LOG_LEVEL")
        ]
    );
}

#[test]
fn test_dockerfile_copy_from_creates_uses_edge() {
    let result = extract_fixture("sample.dockerfile");
    let builder = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::Module && n.name == "builder")
        .unwrap_or_else(|| panic!("expected builder stage module"));
    // COPY --from=builder creates a Uses edge referencing the actual builder stage node.
    let uses_edges: Vec<_> = result
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::Uses && e.target == builder.id)
        .collect();
    assert_eq!(uses_edges.len(), 1);
}

#[test]
fn test_dockerfile_copy_from_numeric_stage_uses_unnamed_stage_node() {
    let source = r#"
FROM alpine
RUN apk add --no-cache curl
FROM scratch
COPY --from=0 /bin/curl /bin/curl
"#;
    let result = crate::extract("Dockerfile", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let first_stage = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::Module && n.name == "stage0")
        .unwrap_or_else(|| panic!("expected unnamed stage representation"));
    assert_eq!(
        first_stage.signature.as_deref(),
        Some("FROM alpine"),
        "numeric COPY --from should target the stage, not the base image"
    );
    assert!(
        result
            .edges
            .iter()
            .any(|e| e.kind == EdgeKind::Uses && e.target == first_stage.id),
        "COPY --from=0 should create a Uses edge to the unnamed stage node"
    );
    assert!(
        !result.edges.iter().any(|e| e.kind == EdgeKind::Uses
            && result
                .nodes
                .iter()
                .any(|n| n.id == e.target && n.kind == NodeKind::Use && n.name == "alpine")),
        "COPY --from=0 should not use the base image node directly"
    );
}

#[test]
fn test_dockerfile_copy_from_external_image_creates_backed_use_node() {
    let source = r#"
FROM alpine AS runtime
COPY --from=nginx:alpine /etc/nginx/nginx.conf /tmp/nginx.conf
"#;
    let result = crate::extract("Dockerfile", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let external = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::Use && n.name == "nginx:alpine")
        .unwrap_or_else(|| panic!("expected external COPY --from image use node"));
    assert_eq!(
        external.start_line, 2,
        "external COPY --from image should be located on the COPY line"
    );
    assert!(
        result
            .edges
            .iter()
            .any(|e| e.kind == EdgeKind::Uses && e.target == external.id),
        "COPY --from external image should use the explicit external node"
    );
}

#[test]
fn copy_resolves_the_latest_alias_and_keeps_earlier_stage_indices() {
    let source = "FROM one AS build\nFROM two AS build\nFROM scratch\nCOPY --from=build /a /b\nCOPY --from=0 /x /y\n";
    let result = crate::extract("Dockerfile", source).result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let stage = |line| {
        result
            .nodes
            .iter()
            .find(|node| node.kind == NodeKind::Module && node.start_line == line)
            .unwrap()
    };
    for (line, target) in [(3, 1), (4, 0)] {
        assert!(result.edges.iter().any(|edge| edge.kind == EdgeKind::Uses
            && edge.source == stage(2).id
            && edge.target == stage(target).id
            && edge.line == Some(line)));
    }
}
