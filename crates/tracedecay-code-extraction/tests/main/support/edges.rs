// Shared edge assertions for the extractor test suite.
//

/// Edges of `kind` as `(source name, target name)` pairs in emission order.
pub fn edge_pairs(
    result: &tracedecay_code_extraction::graph::ExtractionResult,
    kind: tracedecay_code_extraction::graph::EdgeKind,
) -> Vec<(&str, &str)> {
    let name_of = |id: &str| {
        result.nodes.iter().find(|n| n.id == id).map_or_else(
            || panic!("edge endpoint {id} is not an extracted node"),
            |n| n.name.as_str(),
        )
    };
    result
        .edges
        .iter()
        .filter(|e| e.kind == kind)
        .map(|e| (name_of(&e.source), name_of(&e.target)))
        .collect()
}
