use tracedecay_code_extraction::LanguageExtractor;
use tracedecay_code_extraction::SvelteExtractor;
use tracedecay_code_extraction::TypeScriptExtractor;
use tracedecay_code_extraction::parsed_extraction::ParsedExtractionScope;
use tracedecay_domain::*;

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
fn test_svelte_cold_extraction_matches_prepared_traversal_with_original_clone_spans() {
    let source = "<h1>界</h1>\n<script lang=\"ts\">\nconst title = \"界\";\nexport function read() { load(); }\n</script>\n<p>{ other(); }</p>\n";
    let extractor = SvelteExtractor;
    let cold = extractor.extract_artifact("page.svelte", source);
    assert!(
        cold.result.errors.is_empty(),
        "errors: {:?}",
        cold.result.errors
    );

    let prepared_source = extractor.prepare_parse_source(source);
    let tree = TypeScriptExtractor::parse_source(&prepared_source, "svelte").unwrap();
    let prepared = extractor
        .extract_parsed_artifact(
            "page.svelte",
            source,
            &prepared_source,
            &tree,
            ParsedExtractionScope::FullDocument,
        )
        .artifact;

    let normalize = |mut nodes: Vec<Node>| {
        nodes.iter_mut().for_each(|node| node.updated_at = 0);
        nodes
    };
    assert_eq!(
        normalize(cold.result.nodes.clone()),
        normalize(prepared.result.nodes)
    );
    assert_eq!(cold.result.edges, prepared.result.edges);
    assert_eq!(cold.result.unresolved_refs, prepared.result.unresolved_refs);
    assert_eq!(cold.clone_bodies, prepared.clone_bodies);

    // The clone body binds to the original file's bytes, past multibyte text
    // that the mask replaced byte-for-byte.
    let body = cold.clone_bodies.first().expect("clone body for read");
    let start = source.find("{ load(); }").unwrap();
    assert_eq!(
        (
            body.body_span.start_byte as usize,
            body.body_span.end_byte as usize
        ),
        (start, start + "{ load(); }".len())
    );
    assert_eq!(body.language, "typescript");
    assert_eq!(body.logical_path, "page.svelte");
}
