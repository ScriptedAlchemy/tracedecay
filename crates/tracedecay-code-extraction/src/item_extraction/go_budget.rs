use super::{TRAVERSAL_BUDGET, walk_items};
use crate::ts_provider;

#[test]
fn refused_type_expansion_discards_prior_graph_and_evidence() {
    let source = r#"package demo
import "fmt"
type Record struct { Value int }
func before() { fmt.Println(1) }
type Writer interface { Write(x, y int) }
"#;
    let tree = ts_provider::parse_extractor_source("go", "Go", source).unwrap();
    assert!(!tree.root_node().has_error());
    let extract = |budget| walk_items("example.go", source, &tree, 45, budget, true);
    let complete = extract(TRAVERSAL_BUDGET);
    assert!(
        complete.result.errors.is_empty(),
        "{:?}",
        complete.result.errors
    );
    assert!(!complete.imports.is_empty());
    assert!(!complete.go_method_sets.is_empty());
    assert!(!complete.result.unresolved_refs.is_empty());
    assert!(!complete.result.edges.is_empty());

    let refused = extract(0);
    assert_eq!(
        refused.result.errors,
        [super::ItemError::GoTypeLimit.to_string()]
    );
    assert!(refused.result.nodes.is_empty());
    assert!(refused.result.edges.is_empty());
    assert!(refused.result.unresolved_refs.is_empty());
    assert!(refused.imports.is_empty());
    assert!(refused.go_method_sets.is_empty());
}
