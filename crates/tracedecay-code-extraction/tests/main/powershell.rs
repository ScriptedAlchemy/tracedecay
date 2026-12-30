use tracedecay_code_extraction::LanguageExtractor;
use tracedecay_code_extraction::PowerShellExtractor;
use tracedecay_domain::*;

#[test]
fn test_powershell_call_sites() {
    let source = std::fs::read_to_string("../../tests/fixtures/sample.ps1").unwrap();
    let extractor = PowerShellExtractor;
    let result = extractor.extract_artifact("sample.ps1", &source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let call_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Calls)
        .collect();
    assert!(
        call_refs.iter().any(|r| r.reference_name == "Write-Host"),
        "should find Write-Host call"
    );
    assert!(
        call_refs.iter().any(|r| r.reference_name == "Write-Log"),
        "should find Write-Log call"
    );
    assert!(
        call_refs
            .iter()
            .any(|r| r.reference_name == "Test-Connection"),
        "should find Test-Connection call"
    );
    assert!(
        call_refs.iter().any(|r| r.reference_name == "Test-Config"),
        "should find Test-Config call"
    );
}
