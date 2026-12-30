use tracedecay_code_extraction::BatchExtractor;
use tracedecay_code_extraction::LanguageExtractor;
use tracedecay_domain::*;

#[test]
fn test_batch_call_sites() {
    let source = std::fs::read_to_string("../../tests/fixtures/sample.bat").unwrap();
    let extractor = BatchExtractor;
    let result = extractor.extract_artifact("sample.bat", &source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let call_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Calls)
        .collect();
    assert!(
        call_refs.iter().any(|r| r.reference_name == "Log"),
        "should find Log call"
    );
    assert!(
        call_refs
            .iter()
            .any(|r| r.reference_name == "ValidateConfig"),
        "should find ValidateConfig call"
    );
    assert!(
        call_refs.iter().any(|r| r.reference_name == "Connect"),
        "should find Connect call"
    );
    assert!(
        call_refs.iter().any(|r| r.reference_name == "Disconnect"),
        "should find Disconnect call"
    );
}
