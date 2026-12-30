use crate::LanguageRegistry;

/// Function types nested in grouped parameters. Each of the `levels` doubles
/// the type inside it when the signature is spelled out.
fn nested_groups(levels: usize) -> String {
    (0..levels).fold("int".to_owned(), |inner, _| format!("func(a, b {inner})"))
}

#[test]
fn refused_type_expansion_discards_prior_graph_and_evidence() {
    let extract = |parameters: &str| {
        let source = format!(
            r#"package demo
import "fmt"
type Record struct {{ Value int }}
func before() {{ fmt.Println(1) }}
type Writer interface {{ Write({parameters}) }}
"#
        );
        LanguageRegistry
            .extractor_for_file("example.go")
            .unwrap()
            .extract_artifact("example.go", &source)
    };
    for parameters in ["x, y int".to_owned(), format!("x {}", nested_groups(4))] {
        let complete = extract(&parameters);
        assert!(
            complete.result.errors.is_empty(),
            "{:?}",
            complete.result.errors
        );
        assert!(!complete.imports.is_empty());
        assert!(!complete.go_method_sets.is_empty());
        assert!(!complete.result.unresolved_refs.is_empty());
        assert!(!complete.result.edges.is_empty());
    }

    let refused = extract(&format!("x {}", nested_groups(20)));
    assert_eq!(
        refused.result.errors,
        ["Go type expansion exceeds the traversal budget"]
    );
    assert!(refused.result.nodes.is_empty());
    assert!(refused.result.edges.is_empty());
    assert!(refused.result.unresolved_refs.is_empty());
    assert!(refused.imports.is_empty());
    assert!(refused.go_method_sets.is_empty());
}
