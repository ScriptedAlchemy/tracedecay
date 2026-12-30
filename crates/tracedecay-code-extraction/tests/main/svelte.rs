use tracedecay_code_extraction::SvelteExtractor;
use tracedecay_code_extraction::graph::*;

#[test]
fn test_svelte_file_node() {
    let source = r#"<script lang="ts">
export function greet(): void {}
</script>
<h1>Hello</h1>"#;
    let result = SvelteExtractor
        .extract_artifact("Page.svelte", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let files: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::File)
        .collect();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].name, "Page.svelte");
}

#[test]
fn test_svelte_exported_function_is_pub() {
    let source = r#"<script lang="ts">
export function increment(n: number): number {
    return n + 1;
}

function internal(): void {}
</script>"#;
    let result = SvelteExtractor
        .extract_artifact("Counter.svelte", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 2);
    let inc = fns.iter().find(|f| f.name == "increment").unwrap();
    assert_eq!(inc.visibility, Visibility::Pub);
    let internal = fns.iter().find(|f| f.name == "internal").unwrap();
    assert_eq!(internal.visibility, Visibility::Private);
}

#[test]
fn test_svelte_line_numbers_are_original_file_positions() {
    // `greet` is on line 2 (0-indexed) in the full .svelte file.
    let source = "<script lang=\"ts\">\n\nexport function greet(): void {}\n</script>\n<h1>hi</h1>";
    let result = SvelteExtractor
        .extract_artifact("greet.svelte", source)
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
fn test_svelte_no_script_block_returns_file_node_only() {
    let source = "<h1>Hello</h1>\n<p>World</p>";
    let result = SvelteExtractor
        .extract_artifact("Static.svelte", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    // Only the File node. No symbols to extract.
    let nodes: Vec<_> = result
        .nodes
        .iter()
        .map(|n| (n.kind.clone(), n.name.as_str()))
        .collect();
    assert_eq!(nodes, [(NodeKind::File, "Static.svelte")]);
}

#[test]
fn test_svelte_fixture() {
    let source = include_str!("../../fixtures/sample.svelte");
    let result = SvelteExtractor
        .extract_artifact("sample.svelte", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let names: Vec<_> = result.nodes.iter().map(|n| n.name.as_str()).collect();
    assert!(
        names.contains(&"increment"),
        "expected increment in {:?}",
        names
    );
    assert!(
        names.contains(&"fetchData"),
        "expected fetchData in {:?}",
        names
    );
    assert!(
        names.contains(&"prerender"),
        "expected prerender const in {:?}",
        names
    );
    assert!(
        names.contains(&"Props"),
        "expected Props interface in {:?}",
        names
    );
}

#[test]
fn test_svelte_reads_only_the_script_at_its_own_lines() {
    let source = "<h1>界</h1>\n<script lang=\"ts\">\nconst title = \"界\";\nexport function read() { load(); }\n</script>\n<p>{ other(); }</p>\n";
    let result = SvelteExtractor
        .extract_artifact("page.svelte", source)
        .result;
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
    assert_eq!(nodes, [("page.svelte", 0), ("title", 2), ("read", 3)]);
    assert_eq!(calls, [("load", 3)]);
}
