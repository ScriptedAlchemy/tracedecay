use std::path::Path;

use crate::LanguageRegistry;
use tracedecay_domain::{NodeKind, Visibility, generate_node_id};

/// Sources on which a raw newline count and `str::lines` disagree: empty,
/// terminated, unterminated, blank-only, repeated trailing blank lines,
/// bare `\r`, CRLF, and multi-byte text.
const LINE_ENDING_SHAPES: &[&str] = &[
    "",
    "\n",
    "\n\n",
    "\r",
    "\r\n",
    " \n\t\n",
    "x",
    "x\n",
    "x\n\n",
    "x\n\n\n",
    "x\ny",
    "x\ny\n",
    "x\r\ny",
    "x\r\ny\r\n",
    "x\r\ny\r\n\r\n",
    "x\ry\n",
    "é\n界",
    "é\n界\n",
    "é\r\n界\r\n",
    "x // é界\ny\n",
];

fn file_end_line(name: &str, source: &str) -> Option<u32> {
    let result = LanguageRegistry
        .extractor_for_file(name)?
        .extract_artifact(name, source)
        .result;
    let file = result
        .nodes
        .first()
        .unwrap_or_else(|| panic!("missing root for {name}: {:?}", result.errors));
    assert_eq!(file.kind, NodeKind::File);
    Some(file.end_line)
}

#[test]
fn file_node_preserves_identity_span_and_defaults() {
    let source = "fn first() {}\r\nfn second() {}\r\n";
    let result = LanguageRegistry
        .extractor_for_file("root.rs")
        .unwrap()
        .extract_artifact("root.rs", source)
        .result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    assert_eq!(result.nodes.len(), 3);
    let node = &result.nodes[0];

    assert_eq!(
        node.id,
        generate_node_id("root.rs", &NodeKind::File, "root.rs", 0)
    );
    assert_eq!(node.kind, NodeKind::File);
    assert_eq!(node.name, "root.rs");
    assert_eq!(node.qualified_name, "root.rs");
    assert_eq!(node.file_path, "root.rs");
    assert_eq!((node.start_line, node.start_column), (0, 0));
    assert_eq!(node.attrs_start_line, 0);
    assert_eq!((node.end_line, node.end_column), (1, 0));
    assert_eq!(node.visibility, Visibility::Pub);
    assert_eq!(node.parent_id, None);
}

#[test]
fn document_walk_preserves_file_ownership_and_containment() {
    let source = "void first() {}\n\nvoid second() {}\n";
    let expected = ["first", "second"];
    let result = LanguageRegistry
        .extractor_for_file("root.cpp")
        .unwrap()
        .extract_artifact("root.cpp", source)
        .result;
    assert!(result.errors.is_empty());
    let file = &result.nodes[0];
    assert_eq!(file.kind, NodeKind::File);
    assert_eq!(file.parent_id, None);
    assert_eq!(
        result.nodes[1..]
            .iter()
            .map(|node| node.name.as_str())
            .collect::<Vec<_>>(),
        expected
    );
    for node in &result.nodes[1..] {
        assert_eq!(node.qualified_name, format!("root.cpp::{}", node.name));
        assert!(result.edges.iter().any(|edge| edge.source == file.id
            && edge.target == node.id
            && edge.kind == tracedecay_domain::EdgeKind::Contains));
    }
}

#[test]
fn blank_document_has_only_the_file_root() {
    let source = "\n";
    let result = LanguageRegistry
        .extractor_for_file("root.cpp")
        .unwrap()
        .extract_artifact("root.cpp", source)
        .result;
    assert!(result.errors.is_empty());
    assert_eq!(result.nodes.len(), 1);
    assert_eq!(result.nodes[0].kind, NodeKind::File);
    assert_eq!(result.nodes[0].end_line, 0);
}

/// Grammars with distinct end-of-input behaviour: plain lexers (`rust`,
/// `cpp`), an indentation scanner that synthesizes tokens at EOF
/// (`python`), the grammar composite adapters parse their masks with
/// (`typescript`), the Markdown block grammar, and `cobol`, whose external
/// scanner skips the sequence-number area and used to spin at EOF on every
/// shape here shorter than six columns (#1104). Grammars a feature set
/// does not link are skipped; the caller decides whether that is vacuous.
/// Degenerate inputs are not fed to every bundled grammar because an
/// external scanner that never terminates on them cannot be interrupted by
/// any parse deadline.
#[test]
fn file_end_line_matches_the_lines_convention_for_every_line_ending_shape() {
    let mut exercised = 0;
    for name in [
        "root.rs", "root.cpp", "root.py", "root.ts", "root.md", "root.cob",
    ] {
        for source in LINE_ENDING_SHAPES {
            let Some(end_line) = file_end_line(name, source) else {
                continue;
            };
            assert_eq!(
                end_line,
                source.lines().count().saturating_sub(1) as u32,
                "{name}: {source:?}"
            );
            exercised += 1;
        }
    }
    assert!(exercised >= LINE_ENDING_SHAPES.len());
}

/// The end line must equal the source scan for every checked-in extraction
/// fixture, through the grammar its extractor really selects.
#[test]
fn file_end_line_matches_the_lines_convention_for_every_checked_in_fixture() {
    let mut checked = 0;
    for directory in ["../../tests/fixtures", "fixtures"] {
        let entries = std::fs::read_dir(Path::new(directory))
            .unwrap_or_else(|error| panic!("{directory}: {error}"))
            .map(|entry| entry.expect("fixture entry").path())
            .filter(|path| path.is_file());
        for path in entries {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .expect("fixture file name");
            if LanguageRegistry.extractor_for_file(name).is_none() {
                continue;
            }
            let source = std::fs::read_to_string(&path).expect("read fixture");
            assert_eq!(
                file_end_line(name, &source),
                Some(source.lines().count().saturating_sub(1) as u32),
                "{name}"
            );
            checked += 1;
        }
    }
    assert!(checked > 0, "the fixtures must be exercised");
}
