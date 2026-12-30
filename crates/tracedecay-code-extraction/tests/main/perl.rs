use tracedecay_code_extraction::graph::*;

include!("support/fixtures.rs");

#[test]
fn test_perl_call_sites() {
    let result = extract_fixture("sample.pl");

    let call_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Calls)
        .collect();
    // connect method calls main::log_message (qualified call)
    assert!(
        call_refs
            .iter()
            .any(|r| r.reference_name == "main::log_message"),
        "should find main::log_message call, got: {:?}",
        call_refs
            .iter()
            .map(|r| &r.reference_name)
            .collect::<Vec<_>>()
    );

    assert!(
        call_refs
            .iter()
            .any(|r| r.reference_name == "Connection->new"),
        "should find Connection->new call, got: {:?}",
        call_refs
            .iter()
            .map(|r| &r.reference_name)
            .collect::<Vec<_>>()
    );

    assert!(
        call_refs
            .iter()
            .any(|r| r.reference_name == "$conn->connect"),
        "should find $conn->connect call, got: {:?}",
        call_refs
            .iter()
            .map(|r| &r.reference_name)
            .collect::<Vec<_>>()
    );

    assert!(
        call_refs.iter().any(|r| r.reference_name == "croak"),
        "should find croak call, got: {:?}",
        call_refs
            .iter()
            .map(|r| &r.reference_name)
            .collect::<Vec<_>>()
    );
}

#[test]
fn test_perl_signatures() {
    let result = extract_fixture("sample.pl");

    let log_fn = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::Function && n.name == "log_message")
        .expect("log_message function not found");
    let sig = log_fn.signature.as_ref().unwrap();
    assert!(
        sig.contains("sub") && sig.contains("log_message"),
        "log_message signature should contain sub and name, got: {}",
        sig
    );
}
