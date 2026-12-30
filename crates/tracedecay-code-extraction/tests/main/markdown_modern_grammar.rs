//! Migration smoke tests for `tree-sitter-grammars/tree-sitter-markdown`.
//!
//! Pre-migration these inputs caused the markdown extractor to hang or
//! segfault because the old `ikatyang/tree-sitter-markdown` grammar parsed
//! YAML frontmatter as ambiguous markdown (GLR fork explosion). The new
//! grammar produces an opaque `(minus_metadata)` node so the body's
//! markdown rules never see the YAML.
use std::time::{Duration, Instant};
use tracedecay_code_extraction::MarkdownExtractor;
use tracedecay_code_extraction::graph::{Edge, EdgeKind, NodeKind, generate_node_id};

fn timed_extract(source: String, timeout: Duration) -> Option<(f64, Vec<(NodeKind, String)>)> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let t0 = Instant::now();
        let res = MarkdownExtractor.extract_artifact("t.md", &source).result;
        let nodes = res.nodes.into_iter().map(|n| (n.kind, n.name)).collect();
        let _ = tx.send((t0.elapsed().as_secs_f64(), nodes));
    });
    rx.recv_timeout(timeout).ok()
}

/// 4.4 KB / 113-line YAML-frontmatter-heavy file that hung the old grammar
/// indefinitely. With the new grammar it must parse in well under a second.
/// The fixture's frontmatter is never closed, so the whole file is metadata
/// and its YAML list items must not surface as document structure.
#[test]
fn yaml_frontmatter_hang_reproducer() {
    let path = "../../tests/fixtures/markdown_yaml_frontmatter_hang.md";
    let src = std::fs::read_to_string(path).expect("fixture missing");
    let Some((t, nodes)) = timed_extract(src, Duration::from_secs(5)) else {
        panic!("hang reproducer still hung > 5s");
    };
    assert!(t < 1.0, "should parse fast, took {t:.3}s");
    assert_eq!(nodes, vec![(NodeKind::File, "t.md".to_owned())]);
}

#[test]
fn frontmatter_is_opaque() {
    // YAML frontmatter content that would otherwise look like markdown
    // (a `# heading`-like line, a `- list item`) must NOT produce Module
    // nodes. It's metadata, not document structure.
    let src = "---\ntitle: My Doc\n# this is yaml comment style\n- bogus\n---\n\n# Real Heading\n";
    let res = MarkdownExtractor.extract_artifact("doc.md", src).result;
    let module_names: Vec<&str> = res
        .nodes
        .iter()
        .filter(|n| matches!(n.kind, NodeKind::Module))
        .map(|n| n.name.as_str())
        .collect();
    assert_eq!(
        module_names,
        vec!["Real Heading"],
        "frontmatter content should not produce Module nodes"
    );
}

#[test]
fn local_link_keeps_the_exact_path_after_removing_file_scheme() {
    let src = "[source](<file:../src/My File.R>) [remote](https://example.org/main.rs) [data](x.r)";
    let result = MarkdownExtractor
        .extract_artifact("docs/index.md", src)
        .result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let path = "../src/My File.R";
    assert_eq!(
        result.edges,
        [Edge {
            source: generate_node_id("docs/index.md", &NodeKind::File, "docs/index.md", 0),
            target: generate_node_id(path, &NodeKind::File, path, 0),
            kind: EdgeKind::Uses,
            line: Some(0),
        }]
    );
}

#[test]
fn unicode_reference_keeps_its_nested_owner_when_defined_in_another_section() {
    let src = concat!(
        "# First\n## Details\n[entry][ΟΣ\u{2003}  CAFÉ]\n",
        "# Second\n## Details\n[other](src/lib.rs)\n\n",
        "[ος café]: src/main.rs\n",
    );
    let result = MarkdownExtractor.extract_artifact("doc.md", src).result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let uses: Vec<_> = result
        .edges
        .iter()
        .filter(|edge| edge.kind == EdgeKind::Uses)
        .map(|edge| {
            let owner = result.nodes.iter().find(|n| n.id == edge.source).unwrap();
            (owner.qualified_name.as_str(), edge.line, &edge.target)
        })
        .collect();
    let main = generate_node_id("src/main.rs", &NodeKind::File, "src/main.rs", 0);
    let lib = generate_node_id("src/lib.rs", &NodeKind::File, "src/lib.rs", 0);
    assert_eq!(
        uses,
        [
            ("doc.md > First > Details", Some(2), &main),
            ("doc.md > Second > Details", Some(5), &lib),
        ]
    );
}

#[test]
fn crlf_sections_trim_blank_lines_and_count_body_bytes() {
    let src = "# Top\r\n## One\r\ncafé  \r\n \t\r\n## Two\r\n終\r\n\r\n# Next\r\n";
    let result = MarkdownExtractor.extract_artifact("doc.md", src).result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let spans: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Module)
        .map(|n| (n.name.as_str(), n.start_line, n.end_line, n.end_column))
        .collect();
    assert_eq!(
        spans,
        [
            ("Top", 0, 5, 3),
            ("One", 1, 2, 7),
            ("Two", 4, 5, 3),
            ("Next", 7, 7, 6),
        ]
    );
}

#[test]
fn carriage_return_headings_retain_the_shared_source_row() {
    let result = MarkdownExtractor
        .extract_artifact("doc.md", "# A\r# B\n")
        .result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let headings: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Module)
        .map(|n| (n.name.as_str(), n.end_line, n.end_column))
        .collect();
    assert_eq!(headings, [("A", 0, 7), ("B", 0, 7)]);
}
