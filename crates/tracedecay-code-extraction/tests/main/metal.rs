#![cfg(feature = "lang-metal")]

//! Metal rides on the C++ grammar the medium bundle ships, so a build with
//! only `lang-metal` enabled must extract real Metal Shading Language through
//! both its own parse and the one that indexing makes.

use tracedecay_code_extraction::LanguageExtractor;
use tracedecay_code_extraction::MetalExtractor;
use tracedecay_code_extraction::incremental::parse_and_extract;
use tracedecay_domain::*;

const SHADER: &str = r#"#include <metal_stdlib>
using namespace metal;

struct VertexIn {
    float3 position [[attribute(0)]];
    float2 uv [[attribute(1)]];
};

struct VertexOut {
    float4 position [[position]];
    float2 uv;
};

namespace lighting {
    float lambert(float3 normal, float3 light) {
        return max(dot(normal, light), 0.0f);
    }
}

class Material {
public:
    float roughness;
    float shade(float3 normal, float3 light) const {
        return lighting::lambert(normal, light) * (1.0f - roughness);
    }
};
"#;

fn extract() -> ExtractionResult {
    let result = MetalExtractor
        .extract_artifact("shader.metal", SHADER)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    result
}

fn names(result: &ExtractionResult, kind: NodeKind) -> Vec<&str> {
    result
        .nodes
        .iter()
        .filter(|node| node.kind == kind)
        .map(|node| node.name.as_str())
        .collect()
}

#[test]
fn metal_dispatches_on_its_extension() {
    let registry = tracedecay_code_extraction::LanguageRegistry::new();
    let extractor = registry
        .extractor_for_file("shaders/lit.metal")
        .expect("Metal extension registered");
    assert_eq!(extractor.language_name(), "Metal");
    assert_eq!(extractor.grammar_key("shaders/lit.metal").unwrap(), "cpp");
}

#[test]
fn metal_extracts_cpp_structure_through_the_medium_bundle_grammar() {
    let result = extract();

    let files = names(&result, NodeKind::File);
    assert_eq!(files, ["shader.metal"]);

    let structs = names(&result, NodeKind::Struct);
    assert!(structs.contains(&"VertexIn"), "structs: {structs:?}");
    assert!(structs.contains(&"VertexOut"), "structs: {structs:?}");

    let fields = names(&result, NodeKind::Field);
    assert!(fields.contains(&"position"), "fields: {fields:?}");
    assert!(fields.contains(&"uv"), "fields: {fields:?}");
    assert!(fields.contains(&"roughness"), "fields: {fields:?}");

    assert_eq!(names(&result, NodeKind::Namespace), ["lighting"]);
    assert_eq!(names(&result, NodeKind::Function), ["lambert"]);
    assert_eq!(names(&result, NodeKind::Class), ["Material"]);
    assert_eq!(names(&result, NodeKind::Method), ["shade"]);

    let shade = result
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::Method && node.name == "shade")
        .expect("shade method");
    assert_eq!(shade.qualified_name, "shader.metal::Material::shade");
    assert!(
        result.unresolved_refs.iter().any(|reference| {
            reference.from_node_id == shade.id
                && reference.reference_kind == EdgeKind::Calls
                && reference.reference_name.ends_with("lambert")
        }),
        "shade must call lambert: {:?}",
        result.unresolved_refs
    );
}

/// Indexing resolves Metal to the `cpp` grammar key and yields the same rows
/// as an extraction that parses for itself.
#[test]
fn metal_indexes_the_rows_of_its_own_extraction() {
    let parsed = parse_and_extract(&MetalExtractor, "metal", "shader.metal", SHADER, &|| true)
        .expect("metal parses through the cpp grammar");
    let mut own = extract();
    let mut indexed = parsed.artifact.result;
    for result in [&mut own, &mut indexed] {
        result.duration_ms = 0;
    }
    assert_eq!(
        serde_json::to_value(&own).expect("serialize own rows"),
        serde_json::to_value(&indexed).expect("serialize indexed rows")
    );
}
