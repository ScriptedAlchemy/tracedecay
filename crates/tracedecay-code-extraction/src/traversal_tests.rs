use crate::types::{EdgeKind, ExtractionResult};
use crate::{LanguageExtractor, TypeScriptExtractor};

fn call_names_for_owner(result: &ExtractionResult, owner_name: &str) -> Vec<String> {
    let owner = result
        .nodes
        .iter()
        .find(|node| node.name == owner_name)
        .unwrap_or_else(|| panic!("owner {owner_name} should be extracted"));
    let mut names = result
        .unresolved_refs
        .iter()
        .filter(|reference| {
            reference.reference_kind == EdgeKind::Calls && reference.from_node_id == owner.id
        })
        .map(|reference| reference.reference_name.clone())
        .collect::<Vec<_>>();
    names.sort();
    names
}

#[test]
fn rust_nested_parameter_bindings_shadow_calls() {
    let source = r#"
fn f((left, (right, deep), [_, rest @ ..]): (u8, (u8, u8), [u8; 3])) {
    left(); right(); deep(); rest(); live();
}
"#;
    let result = crate::LanguageRegistry
        .extractor_for_file("bindings.rs")
        .unwrap()
        .extract_artifact("bindings.rs", source)
        .result;
    assert!(result.errors.is_empty(), "{result:?}");
    assert_eq!(call_names_for_owner(&result, "f"), ["live"]);
}

#[test]
fn typescript_nested_parameter_bindings_shadow_calls() {
    let source = r#"
function f({ left: left, right: right, nested: [deep], ...rest }: Props) {
    left(); right(); deep(); rest(); live();
}
"#;
    let result = TypeScriptExtractor
        .extract_artifact("bindings.ts", source)
        .result;
    assert!(result.errors.is_empty(), "{result:?}");
    assert_eq!(call_names_for_owner(&result, "f"), ["live"]);
}

#[test]
fn rust_extraction_filters_shadowed_references_and_keeps_legitimate_nested_calls() {
    let source = r#"
fn shadowed_calls() {
    retained(shadowed_value(nested_call()));
    let shadowed_value = 1;
    shadowed_value();
    let café = 1;
    café();
    let (first, [second], Point { third: third }) = pattern;
    first();
    second();
    third();
}

fn legitimate_calls() {
    retained(helper(nested_call()));
    helper();
}

fn retained() {}
fn helper() {}
fn nested_call() {}
"#;
    let result = crate::LanguageRegistry
        .extractor_for_file("shadowing.rs")
        .unwrap()
        .extract_artifact("shadowing.rs", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {result:?}");

    // A `let` hides the item only from its own statement on.
    assert_eq!(
        call_names_for_owner(&result, "shadowed_calls"),
        vec![
            "nested_call".to_owned(),
            "retained".to_owned(),
            "shadowed_value".to_owned(),
        ]
    );
    assert_eq!(
        call_names_for_owner(&result, "legitimate_calls"),
        vec![
            "helper".to_owned(),
            "helper".to_owned(),
            "nested_call".to_owned(),
            "retained".to_owned(),
        ]
    );
}

#[test]
fn typescript_extraction_filters_shadowed_references_and_keeps_legitimate_nested_calls() {
    let source = r#"
function shadowedCalls() {
  retained(shadowedValue(nestedCall()));
  const shadowedValue = 1;
  shadowedValue();
  const café = 1;
  café();
  const { first: first, nested: [second], ...rest } = input;
  first();
  second();
  rest();
}

function legitimateCalls(value: Worker) {
  retained(helper(nestedCall()));
  helper();
  value.run();
}

function retained() {}
function helper() {}
function nestedCall() {}
"#;
    let result = TypeScriptExtractor
        .extract_artifact("shadowing.ts", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {result:?}");

    assert_eq!(
        call_names_for_owner(&result, "shadowedCalls"),
        vec!["nestedCall".to_owned(), "retained".to_owned()]
    );
    assert_eq!(
        call_names_for_owner(&result, "legitimateCalls"),
        vec![
            "helper".to_owned(),
            "helper".to_owned(),
            "nestedCall".to_owned(),
            "retained".to_owned(),
            "value.run".to_owned(),
        ]
    );
}
