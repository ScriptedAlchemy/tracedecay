use tracedecay_code_extraction::graph::*;

include!("support/fixtures.rs");

#[test]
fn test_batch_call_sites() {
    let result = extract_fixture("sample.bat");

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
