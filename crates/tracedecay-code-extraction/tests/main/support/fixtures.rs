// Shared sample loader for the extractor test suite.

/// Extracts `tests/fixtures/<name>`, which must parse without errors.
pub fn extract_fixture(name: &str) -> tracedecay_code_extraction::graph::ExtractionResult {
    let source = std::fs::read_to_string(format!("../../tests/fixtures/{name}"))
        .unwrap_or_else(|error| panic!("fixture {name}: {error}"));
    let result = crate::extract(name, &source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    result
}
