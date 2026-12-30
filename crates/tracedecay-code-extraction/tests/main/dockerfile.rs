#![cfg(feature = "lang-dockerfile")]

use tracedecay_code_extraction::DockerfileExtractor;
use tracedecay_code_extraction::LanguageExtractor;
use tracedecay_domain::*;

include!("support/edges.rs");

#[test]
fn test_dockerfile_file_node_is_root() {
    let source = std::fs::read_to_string("../../tests/fixtures/sample.dockerfile").unwrap();
    let result = DockerfileExtractor
        .extract_artifact("sample.dockerfile", &source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let files: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::File)
        .collect();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].name, "sample.dockerfile");
}

#[test]
fn test_dockerfile_extract_from_stages() {
    let source = std::fs::read_to_string("../../tests/fixtures/sample.dockerfile").unwrap();
    let result = DockerfileExtractor
        .extract_artifact("sample.dockerfile", &source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let modules: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Module)
        .collect();
    assert!(
        modules.iter().any(|n| n.name == "builder"),
        "should have 'builder' stage"
    );
    assert!(
        modules.iter().any(|n| n.name == "runtime"),
        "should have 'runtime' stage"
    );
}

#[test]
fn test_dockerfile_extract_env_vars() {
    let source = std::fs::read_to_string("../../tests/fixtures/sample.dockerfile").unwrap();
    let result = DockerfileExtractor
        .extract_artifact("sample.dockerfile", &source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let consts: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Const)
        .collect();
    assert!(
        consts.iter().any(|n| n.name == "CARGO_HOME"),
        "consts: {:?}",
        consts.iter().map(|n| &n.name).collect::<Vec<_>>()
    );
    assert!(consts.iter().any(|n| n.name == "APP_PORT"));
    assert!(consts.iter().any(|n| n.name == "LOG_LEVEL"));
}

#[test]
fn test_dockerfile_extract_arg_vars() {
    let source = std::fs::read_to_string("../../tests/fixtures/sample.dockerfile").unwrap();
    let result = DockerfileExtractor
        .extract_artifact("sample.dockerfile", &source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let consts: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Const)
        .collect();
    assert!(
        consts.iter().any(|n| n.name == "APP_VERSION"),
        "ARG should be extracted as Const"
    );
}

#[test]
fn test_dockerfile_extract_expose_ports() {
    let source = std::fs::read_to_string("../../tests/fixtures/sample.dockerfile").unwrap();
    let result = DockerfileExtractor
        .extract_artifact("sample.dockerfile", &source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    // EXPOSE -> Field node (port declaration)
    let fields: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Field)
        .collect();
    assert!(
        fields.iter().any(|n| n.name == "8080"),
        "EXPOSE 8080 should create a Field node"
    );
}

#[test]
fn test_dockerfile_extract_labels() {
    let source = std::fs::read_to_string("../../tests/fixtures/sample.dockerfile").unwrap();
    let result = DockerfileExtractor
        .extract_artifact("sample.dockerfile", &source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fields: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Field)
        .collect();
    assert!(
        fields.iter().any(|n| n.name == "maintainer"),
        "LABEL maintainer should be Field node, got: {:?}",
        fields.iter().map(|n| &n.name).collect::<Vec<_>>()
    );
}

#[test]
fn test_dockerfile_contains_edges() {
    let source = std::fs::read_to_string("../../tests/fixtures/sample.dockerfile").unwrap();
    let result = DockerfileExtractor
        .extract_artifact("sample.dockerfile", &source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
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
    let source = std::fs::read_to_string("../../tests/fixtures/sample.dockerfile").unwrap();
    let result = DockerfileExtractor
        .extract_artifact("sample.dockerfile", &source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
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
    let result = DockerfileExtractor
        .extract_artifact("Dockerfile", source)
        .result;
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
    let result = DockerfileExtractor
        .extract_artifact("Dockerfile", source)
        .result;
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
    let result = DockerfileExtractor
        .extract_artifact("Dockerfile", source)
        .result;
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
