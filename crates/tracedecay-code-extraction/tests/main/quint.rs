use tracedecay_code_extraction::LanguageExtractor;
use tracedecay_code_extraction::QuintExtractor;
use tracedecay_domain::*;

fn extract(source: &str) -> ExtractionResult {
    QuintExtractor.extract_artifact("spec.qnt", source).result
}

fn names_of(result: &ExtractionResult, kind: NodeKind) -> Vec<String> {
    result
        .nodes
        .iter()
        .filter(|n| n.kind == kind)
        .map(|n| n.name.clone())
        .collect()
}

#[test]
fn extracts_top_level_module() {
    let source = "module Counter {\n  val x = 0\n}\n";
    let result = extract(source);
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let modules = names_of(&result, NodeKind::Module);
    assert_eq!(modules, vec!["Counter".to_string()]);
}

#[test]
fn extracts_def_as_function() {
    let source = "module M {\n  def add(x: int, y: int): int = x + y\n}\n";
    let result = extract(source);
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let funcs = names_of(&result, NodeKind::Function);
    assert_eq!(funcs, vec!["add".to_string()]);
}

#[test]
fn pure_def_is_function() {
    let source = "module M {\n  pure def f(x: int): int = x\n}\n";
    let result = extract(source);
    let funcs = names_of(&result, NodeKind::Function);
    assert_eq!(funcs, vec!["f".to_string()]);
}

#[test]
fn val_is_const() {
    let source = "module M {\n  val pi = 3\n}\n";
    let result = extract(source);
    let consts = names_of(&result, NodeKind::Const);
    assert_eq!(consts, vec!["pi".to_string()]);
}

#[test]
fn var_is_static() {
    let source = "module M {\n  var counter: int\n}\n";
    let result = extract(source);
    let statics = names_of(&result, NodeKind::Static);
    assert_eq!(statics, vec!["counter".to_string()]);
}

#[test]
fn type_is_type_alias() {
    let source = "module M {\n  type State = int\n}\n";
    let result = extract(source);
    let types = names_of(&result, NodeKind::TypeAlias);
    assert_eq!(types, vec!["State".to_string()]);
}

#[test]
fn action_temporal_run_are_functions() {
    let source = "module M {\n\
                  action step = x' = x + 1\n\
                  temporal alwaysPositive = always(x > 0)\n\
                  run myRun = init.then(step)\n\
                  }\n";
    let result = extract(source);
    let funcs = names_of(&result, NodeKind::Function);
    assert_eq!(
        funcs,
        vec![
            "step".to_string(),
            "alwaysPositive".to_string(),
            "myRun".to_string()
        ]
    );
}

#[test]
fn nested_modules_parent_correctly() {
    let source = "module Outer {\n\
                  val a = 1\n\
                  module Inner {\n\
                  val b = 2\n\
                  }\n\
                  val c = 3\n\
                  }\n";
    let result = extract(source);
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let outer = result.nodes.iter().find(|n| n.name == "Outer").unwrap();
    let inner = result.nodes.iter().find(|n| n.name == "Inner").unwrap();
    let a = result.nodes.iter().find(|n| n.name == "a").unwrap();
    let b = result.nodes.iter().find(|n| n.name == "b").unwrap();
    let c = result.nodes.iter().find(|n| n.name == "c").unwrap();

    let contains: Vec<_> = result
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::Contains)
        .collect();

    // Outer contains Inner, a, c (but not b)
    assert!(
        contains
            .iter()
            .any(|e| e.source == outer.id && e.target == inner.id)
    );
    assert!(
        contains
            .iter()
            .any(|e| e.source == outer.id && e.target == a.id)
    );
    assert!(
        contains
            .iter()
            .any(|e| e.source == outer.id && e.target == c.id)
    );
    assert!(
        !contains
            .iter()
            .any(|e| e.source == outer.id && e.target == b.id)
    );

    // Inner contains b (only)
    assert!(
        contains
            .iter()
            .any(|e| e.source == inner.id && e.target == b.id)
    );
}

#[test]
fn inner_braces_do_not_pop_module_scope() {
    // Set/record literals use `{}` too. They must not trick the brace
    // counter into popping the module scope.
    let source = "module M {\n\
                  val s = Set(1, 2, 3)\n\
                  val r = { a: 1, b: 2 }\n\
                  val after = 42\n\
                  }\n";
    let result = extract(source);
    let m = result.nodes.iter().find(|n| n.name == "M").unwrap();
    let after = result.nodes.iter().find(|n| n.name == "after").unwrap();
    assert!(
        result
            .edges
            .iter()
            .any(|e| e.source == m.id && e.target == after.id && e.kind == EdgeKind::Contains)
    );
}

#[test]
fn comments_do_not_break_pending_kind() {
    let source = "module M {\n\
                  /* doc */ def f(x: int): int = x\n\
                  val // line comment\n\
                  y = 2\n\
                  }\n";
    let result = extract(source);
    assert!(names_of(&result, NodeKind::Function).contains(&"f".to_string()));
    assert!(names_of(&result, NodeKind::Const).contains(&"y".to_string()));
}

#[test]
fn empty_file_produces_only_file_node() {
    let result = extract("");
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    assert_eq!(result.nodes.len(), 1);
    assert_eq!(result.nodes[0].kind, NodeKind::File);
}

/// Every `Uses` edge as `(source node name, imported module path id)`.
fn uses_edges(result: &ExtractionResult) -> Vec<(&str, &str)> {
    result
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::Uses)
        .map(|e| {
            let source = result
                .nodes
                .iter()
                .find(|n| n.id == e.source)
                .expect("uses edge source is an extracted node");
            (source.name.as_str(), e.target.as_str())
        })
        .collect()
}

/// `expected` names each edge as `(source node name, imported module path)`.
fn assert_uses(result: &ExtractionResult, expected: &[(&str, &str)]) {
    let ids: Vec<String> = expected
        .iter()
        .map(|(_, path)| generate_node_id(path, &NodeKind::File, path, 0))
        .collect();
    let expected: Vec<(&str, &str)> = expected
        .iter()
        .zip(&ids)
        .map(|((source, _), id)| (*source, id.as_str()))
        .collect();
    assert_eq!(uses_edges(result), expected);
}

#[test]
fn import_from_clause_terminates_path() {
    // `import path.* from "spells"`. The `from` keyword should commit
    // the path before reaching the string literal. The `*` is an
    // operator, currently dropped (we only join identifiers and `.`).
    let source = "import basicSpells.* from \"spells/basicSpells\"\n\nmodule M { }\n";
    assert_uses(&extract(source), &[("spec.qnt", "basicSpells")]);
}

#[test]
fn multiple_imports_produce_multiple_edges() {
    let source = "import a\nimport b.c\nimport d as e\n\nmodule M { }\n";
    assert_uses(
        &extract(source),
        &[("spec.qnt", "a"), ("spec.qnt", "b.c"), ("spec.qnt", "d")],
    );
}

#[test]
fn import_inside_module_attributes_to_module() {
    // Quint allows imports inside a module body. The Uses edge should
    // come from the enclosing module, not the file.
    let source = "module M {\n  import Helpers\n  val x = 1\n}\n";
    assert_uses(&extract(source), &[("M", "Helpers")]);
}

#[test]
fn bare_import_keyword_with_no_path_emits_nothing() {
    // Defensive: malformed `import` with no following identifier shouldn't
    // panic or emit a phantom edge, while the same line with a path does.
    assert_uses(&extract("import\n\nmodule M { }\n"), &[]);
    assert_uses(
        &extract("import Helpers\n\nmodule M { }\n"),
        &[("spec.qnt", "Helpers")],
    );
}

#[test]
fn late_module_brace_keeps_the_declaration_path() {
    let result = extract("module A { module B } { val x = 1 }");
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let module = result.nodes.iter().find(|node| node.name == "B").unwrap();
    let value = result.nodes.iter().find(|node| node.name == "x").unwrap();
    assert_eq!(value.qualified_name, "spec.qnt::A::B::x");
    assert!(
        result
            .edges
            .iter()
            .any(|edge| edge.kind == EdgeKind::Contains
                && edge.source == module.id
                && edge.target == value.id)
    );
}
