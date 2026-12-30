use tracedecay_code_extraction::AstroExtractor;
use tracedecay_code_extraction::graph::*;

#[test]
fn test_astro_file_node() {
    let source = "---\nconst x = 1;\n---\n<h1>hi</h1>";
    let result = AstroExtractor.extract_artifact("page.astro", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let files: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::File)
        .collect();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].name, "page.astro");
}

#[test]
fn test_astro_frontmatter_function_extracted() {
    let source = r#"---
export function formatTitle(t: string): string {
    return t.toUpperCase();
}
---
<html></html>"#;
    let result = AstroExtractor.extract_artifact("page.astro", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fmt = result
        .nodes
        .iter()
        .find(|n| n.name == "formatTitle")
        .unwrap();
    assert_eq!(fmt.visibility, Visibility::Pub);
}

#[test]
fn test_astro_line_numbers_are_original_file_positions() {
    // `greet` is on line 2 (0-indexed) in the full .astro file.
    let source = "---\n\nexport function greet(): void {}\n---\n<p>hi</p>";
    let result = AstroExtractor
        .extract_artifact("greet.astro", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let greet = result.nodes.iter().find(|n| n.name == "greet").unwrap();
    assert_eq!(
        greet.start_line, 2,
        "expected greet on line 2, got {}",
        greet.start_line
    );
}

#[test]
fn test_astro_no_frontmatter_returns_file_node_only() {
    let source = "<html><body><h1>Static</h1></body></html>";
    let result = AstroExtractor
        .extract_artifact("static.astro", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    assert_eq!(kinds_and_names(&result), [(NodeKind::File, "static.astro")]);
}

fn kinds_and_names(result: &ExtractionResult) -> Vec<(NodeKind, &str)> {
    result
        .nodes
        .iter()
        .map(|n| (n.kind.clone(), n.name.as_str()))
        .collect()
}

#[test]
fn test_astro_template_markup_does_not_produce_symbols() {
    // HTML after the closing `---` must not leak TypeScript symbols.
    let source = "---\nconst greeting = 'hello';\n---\n<p class=\"text-lg\">{greeting}</p>\n<script>window.foo = 1;</script>";
    let result = AstroExtractor.extract_artifact("page.astro", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    assert_eq!(
        kinds_and_names(&result),
        [
            (NodeKind::File, "page.astro"),
            (NodeKind::Const, "greeting")
        ]
    );
}

#[test]
fn test_astro_fixture() {
    let source = include_str!("../../fixtures/sample.astro");
    let result = AstroExtractor
        .extract_artifact("sample.astro", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let names: Vec<_> = result.nodes.iter().map(|n| n.name.as_str()).collect();
    assert!(
        names.contains(&"formatTitle"),
        "expected formatTitle in {:?}",
        names
    );
    assert!(
        names.contains(&"Props"),
        "expected Props interface in {:?}",
        names
    );
    assert!(
        names.contains(&"greeting"),
        "expected greeting const in {:?}",
        names
    );
}

#[test]
fn test_astro_reads_only_the_script_at_its_own_lines() {
    let source = "---\nconst title = \"界\";\nexport function read() { load(); }\n---\n<h1>界 { other(); }</h1>\n";
    let result = AstroExtractor.extract_artifact("page.astro", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let nodes = result
        .nodes
        .iter()
        .map(|node| (node.name.as_str(), node.start_line))
        .collect::<Vec<_>>();
    let calls = result
        .unresolved_refs
        .iter()
        .map(|reference| (reference.reference_name.as_str(), reference.line))
        .collect::<Vec<_>>();
    assert_eq!(nodes, [("page.astro", 0), ("title", 1), ("read", 2)]);
    assert_eq!(calls, [("load", 2)]);
}
