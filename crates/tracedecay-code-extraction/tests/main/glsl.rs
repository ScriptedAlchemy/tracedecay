#![cfg(feature = "lang-glsl")]

use tracedecay_code_extraction::graph::*;

include!("support/edges.rs");
include!("support/fixtures.rs");
include!("support/names.rs");

/// Uniforms, defines and global constants are `Const` nodes. Stage inputs and
/// outputs are `Field` nodes beside the struct members.
#[test]
fn test_glsl_declarations_by_kind() {
    let result = extract_fixture("sample.glsl");
    let expected: [(NodeKind, &[&str]); 5] = [
        (NodeKind::File, &["sample.glsl"]),
        (
            NodeKind::Function,
            &[
                "fresnelSchlick",
                "distributionGGX",
                "geometrySchlickGGX",
                "calculatePointLight",
                "main",
            ],
        ),
        (NodeKind::Struct, &["PointLight", "Material"]),
        (
            NodeKind::Field,
            &[
                "aPosition",
                "aNormal",
                "aTexCoord",
                "vWorldPos",
                "vNormal",
                "vTexCoord",
                "position",
                "color",
                "intensity",
                "radius",
                "albedo",
                "metallic",
                "roughness",
            ],
        ),
        (
            NodeKind::Const,
            &[
                "MAX_LIGHTS",
                "uModelMatrix",
                "uViewMatrix",
                "uProjectionMatrix",
                "uTime",
                "uLights",
                "uNumLights",
                "uMaterial",
                "PI",
            ],
        ),
    ];
    for (kind, expected) in expected {
        assert_eq!(names(&result, kind), expected);
    }
}

#[test]
fn test_glsl_function_signatures() {
    let result = extract_fixture("sample.glsl");
    let dist = result
        .nodes
        .iter()
        .find(|n| n.name == "distributionGGX")
        .unwrap();
    let sig = dist.signature.as_ref().unwrap();
    assert!(
        sig.contains("float"),
        "signature should include return type: {sig}"
    );
    assert!(
        sig.contains("vec3 N"),
        "signature should include params: {sig}"
    );
}

#[test]
fn test_glsl_contains_edges() {
    let result = extract_fixture("sample.glsl");
    let contains = edge_pairs(&result, EdgeKind::Contains);
    let nested: Vec<_> = contains
        .iter()
        .filter(|(parent, _)| *parent != "sample.glsl")
        .copied()
        .collect();
    assert_eq!(
        nested,
        [
            ("PointLight", "position"),
            ("PointLight", "color"),
            ("PointLight", "intensity"),
            ("PointLight", "radius"),
            ("Material", "albedo"),
            ("Material", "metallic"),
            ("Material", "roughness"),
        ]
    );
    let top_level: Vec<&str> = contains
        .iter()
        .filter(|(parent, _)| *parent == "sample.glsl")
        .map(|(_, child)| *child)
        .collect();
    assert_eq!(
        top_level,
        [
            "MAX_LIGHTS",
            "aPosition",
            "aNormal",
            "aTexCoord",
            "vWorldPos",
            "vNormal",
            "vTexCoord",
            "uModelMatrix",
            "uViewMatrix",
            "uProjectionMatrix",
            "uTime",
            "PointLight",
            "Material",
            "uLights",
            "uNumLights",
            "uMaterial",
            "PI",
            "fresnelSchlick",
            "distributionGGX",
            "geometrySchlickGGX",
            "calculatePointLight",
            "main",
        ]
    );
}

#[test]
fn test_glsl_call_sites() {
    let result = extract_fixture("sample.glsl");
    let calls: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Calls)
        .collect();
    let call_names: Vec<_> = calls.iter().map(|r| r.reference_name.as_str()).collect();
    assert!(
        call_names.contains(&"fresnelSchlick"),
        "calls: {call_names:?}"
    );
    assert!(
        call_names.contains(&"distributionGGX"),
        "calls: {call_names:?}"
    );
    assert!(
        call_names.contains(&"geometrySchlickGGX"),
        "calls: {call_names:?}"
    );
    assert!(
        call_names.contains(&"calculatePointLight"),
        "calls: {call_names:?}"
    );
}
