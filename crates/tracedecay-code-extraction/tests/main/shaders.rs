#[cfg(feature = "lang-hlsl")]
use tracedecay_code_extraction::HlslExtractor;
use tracedecay_code_extraction::LanguageExtractor;
#[cfg(feature = "lang-wgsl")]
use tracedecay_code_extraction::WgslExtractor;
use tracedecay_domain::{EdgeKind, ExtractionResult, NodeKind};

include!("support/calls.rs");
include!("support/edges.rs");

fn declarations(result: &ExtractionResult) -> Vec<(&str, &str, Option<&str>)> {
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    result
        .nodes
        .iter()
        .filter(|node| node.kind != NodeKind::File)
        .map(|n| (n.kind.as_str(), n.name.as_str(), n.signature.as_deref()))
        .collect()
}

#[cfg(feature = "lang-hlsl")]
#[test]
fn hlsl_keeps_struct_fields_and_body_calls_with_their_owners() {
    let source = r#"struct Light { float3 tint; float weights[2]; };
float shade(float x);
float shade(float x) { return saturate(abs(x)); }
[numthreads(8, 1, 1)]
void main() { shade(1.0); }
"#;
    let result = HlslExtractor.extract_artifact("light.hlsl", source).result;
    assert_eq!(
        declarations(&result),
        [
            ("struct", "Light", None),
            ("field", "tint", Some("float3 tint")),
            ("field", "weights", Some("float weights[2]")),
            ("function", "shade", Some("float shade(float x)")),
            (
                "function",
                "main",
                Some("[numthreads(8, 1, 1)]\nvoid main()")
            ),
        ]
    );
    assert_eq!(
        edge_pairs(&result, EdgeKind::Contains),
        [
            ("light.hlsl", "Light"),
            ("Light", "tint"),
            ("Light", "weights"),
            ("light.hlsl", "shade"),
            ("light.hlsl", "main"),
        ]
    );
    assert_eq!(
        calls_by_owner(&result),
        [
            ("function", "shade", 2, vec!["saturate", "abs"]),
            ("function", "main", 3, vec!["shade"]),
        ]
    );
}

#[cfg(feature = "lang-wgsl")]
#[test]
fn wgsl_keeps_attribute_arguments_in_signatures_and_names_in_docs() {
    let source = r#"type Scalar = f32;
struct Params { gain: Scalar, }
@group(0) @binding(1) var<uniform> params: Params;
fn prepare(gain: Scalar) { workgroupBarrier(); }
@compute
@workgroup_size(8) fn main() { prepare(abs(params.gain)); }
"#;
    let result = WgslExtractor.extract_artifact("work.wgsl", source).result;
    assert_eq!(
        declarations(&result),
        [
            ("type_alias", "Scalar", Some("type Scalar = f32")),
            ("struct", "Params", None),
            (
                "static",
                "params",
                Some("@group(0) @binding(1) var<uniform> params: Params")
            ),
            ("function", "prepare", Some("fn prepare(gain: Scalar)")),
            (
                "function",
                "main",
                Some("@compute\n@workgroup_size(8) fn main()")
            ),
        ]
    );
    let docs: Vec<_> = result
        .nodes
        .iter()
        .filter_map(|node| Some((node.name.as_str(), node.docstring.as_deref()?)))
        .collect();
    assert_eq!(docs, [("main", "@compute @workgroup_size")]);
    assert_eq!(
        edge_pairs(&result, EdgeKind::Contains),
        [
            ("work.wgsl", "Scalar"),
            ("work.wgsl", "Params"),
            ("work.wgsl", "params"),
            ("work.wgsl", "prepare"),
            ("work.wgsl", "main"),
        ]
    );
    assert_eq!(
        calls_by_owner(&result),
        [
            ("function", "prepare", 3, vec!["workgroupBarrier"]),
            ("function", "main", 4, vec!["prepare"]),
        ]
    );
}
