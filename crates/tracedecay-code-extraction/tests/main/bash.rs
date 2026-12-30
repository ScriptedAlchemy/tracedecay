use tracedecay_code_extraction::BashExtractor;
use tracedecay_code_extraction::LanguageExtractor;
use tracedecay_domain::*;

#[test]
fn test_bash_call_sites() {
    let source = std::fs::read_to_string("../../tests/fixtures/sample.sh").unwrap();
    let extractor = BashExtractor;
    let result = extractor.extract_artifact("sample.sh", &source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let call_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Calls)
        .collect();
    let script = result
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::Module && node.name == "sample")
        .expect("script execution scope");
    assert!(
        call_refs.iter().any(|r| r.reference_name == "echo"),
        "should find echo call"
    );
    assert!(
        call_refs.iter().any(|r| r.reference_name == "log"),
        "should find log call"
    );
    assert!(
        call_refs.iter().any(|r| r.reference_name == "curl"),
        "should find curl call"
    );
    assert!(
        call_refs
            .iter()
            .any(|r| r.reference_name == "validate_config"),
        "should find validate_config call"
    );
    assert_eq!(
        call_refs
            .iter()
            .filter(|r| r.reference_name == "validate_config")
            .count(),
        1,
        "script-level extraction must skip commands inside function definitions"
    );
    assert!(
        call_refs
            .iter()
            .any(|r| { r.reference_name == "main" && r.from_node_id == script.id })
    );
    assert_eq!(
        result
            .edges
            .iter()
            .filter(|edge| {
                edge.kind == EdgeKind::Contains
                    && edge.source == script.id
                    && result
                        .nodes
                        .iter()
                        .any(|node| node.kind == NodeKind::Function && node.id == edge.target)
            })
            .count(),
        5
    );
}

#[test]
fn test_bash_script_scope_owns_only_its_own_calls() {
    let source =
        "kept() { echo kept; }\noldfn() { echo old; }\nnewfn() { echo new; }\nkept\nnewfn\n";
    let result = BashExtractor.extract_artifact("usage.sh", source).result;
    let script = result
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::Module)
        .expect("script module");
    let mut functions = result
        .nodes
        .iter()
        .filter(|node| node.kind == NodeKind::Function)
        .map(|node| node.name.as_str())
        .collect::<Vec<_>>();
    functions.sort_unstable();
    assert_eq!(functions, ["kept", "newfn", "oldfn"]);
    let top_level_calls = result
        .unresolved_refs
        .iter()
        .filter(|reference| reference.from_node_id == script.id)
        .map(|reference| reference.reference_name.as_str())
        .collect::<Vec<_>>();
    assert!(top_level_calls.contains(&"kept"));
    assert!(top_level_calls.contains(&"newfn"));
    assert!(!top_level_calls.contains(&"oldfn"));
}
