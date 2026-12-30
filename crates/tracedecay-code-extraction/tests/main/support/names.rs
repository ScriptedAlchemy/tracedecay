// Shared name listing for the extractor test suite.

/// Names of the nodes of `kind`, in emission order.
pub fn names(
    result: &tracedecay_domain::ExtractionResult,
    kind: tracedecay_domain::NodeKind,
) -> Vec<&str> {
    result
        .nodes
        .iter()
        .filter(|node| node.kind == kind)
        .map(|node| node.name.as_str())
        .collect()
}
