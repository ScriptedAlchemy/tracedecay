use crate::TypeScriptExtractor;

/// A long call keeps only a qualified member. A bare one could bind to an
/// unrelated local function, so nothing else in its text may bind.
#[test]
fn an_oversized_callee_keeps_only_its_member() {
    let long = "é".repeat(1024);
    for (path, callee, expected) in [
        ("a.ts", format!("{long}.run"), "….run"),
        ("a.ts", format!("{long}?.run"), "….run"),
        ("a.ts", format!("{long}\n  . run"), "….run"),
        ("a.cpp", format!("{long}->run"), "…->run"),
        ("a.cpp", format!("{long}::run"), "…::run"),
        ("a.ts", long.clone(), "…"),
        ("a.ts", format!("(() => {{ a.run('{long}') }})"), "…"),
        ("a.ts", format!("a.{long}"), "…"),
    ] {
        let head = if path == "a.ts" { "function" } else { "void" };
        let result = crate::LanguageRegistry
            .extractor_for_file(path)
            .unwrap()
            .extract_artifact(path, &format!("{head} f() {{ {callee}(); }}\n"))
            .result;
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let calls = result
            .unresolved_refs
            .iter()
            .filter(|reference| reference.reference_kind == tracedecay_domain::EdgeKind::Calls)
            .map(|reference| reference.reference_name.as_str())
            .filter(|name| *name != "a.run")
            .collect::<Vec<_>>();
        assert_eq!(calls, [expected], "{path}");
    }
    let longest = "a".repeat(1024);
    let result = TypeScriptExtractor
        .extract_artifact("a.ts", &format!("function f() {{ {longest}(); }}\n"))
        .result;
    assert_eq!(result.unresolved_refs[0].reference_name, longest);
}

#[test]
fn every_link_of_a_call_chain_keeps_its_own_callee() {
    let result = TypeScriptExtractor
        .extract_artifact("chain.ts", "function f() { é().b().c(); }\n")
        .result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let mut names = result
        .unresolved_refs
        .iter()
        .filter(|reference| reference.reference_kind == tracedecay_domain::EdgeKind::Calls)
        .map(|reference| reference.reference_name.as_str())
        .collect::<Vec<_>>();
    names.sort_unstable();
    assert_eq!(names, ["é", "é().b", "é().b().c"]);
}

#[cfg(feature = "lang-clojure")]
#[test]
fn closing_a_nested_namespace_restores_the_enclosing_path() {
    let source = "(ns a (ns b (defn f [] 1)) (defn g [] 2))\n(defn h [] 3)\n";
    let result = crate::LanguageRegistry
        .extractor_for_file("x.clj")
        .unwrap()
        .extract_artifact("x.clj", source)
        .result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let names = result
        .nodes
        .iter()
        .map(|node| node.qualified_name.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        names,
        [
            "x.clj",
            "x.clj::a",
            "x.clj::b",
            "x.clj::a::b::f",
            "x.clj::a::g",
            "x.clj::h"
        ]
    );
}
