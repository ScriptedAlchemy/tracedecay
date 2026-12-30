use std::path::Path;

use tree_sitter::{Parser, Tree};

use crate::{LanguageExtractor, LanguageRegistry, ts_provider};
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

fn file_end_line(
    extractor: &dyn LanguageExtractor,
    name: &str,
    source: &str,
    parsed_source: &str,
    tree: &Tree,
) -> u32 {
    let result = extractor
        .extract_parsed_artifact_prepared(name, source, parsed_source, tree)
        .result;
    let file = result
        .nodes
        .first()
        .unwrap_or_else(|| panic!("missing root for {name}: {:?}", result.errors));
    assert_eq!(file.kind, NodeKind::File);
    file.end_line
}

fn parse(grammar_key: &str, source: &str) -> Tree {
    let mut parser = Parser::new();
    parser
        .set_language(&ts_provider::try_language(grammar_key).expect("registered grammar"))
        .expect("configure parser");
    parser.parse(source, None).expect("parse")
}

#[test]
fn stale_tree_cannot_publish_partial_calls() {
    let source = "void a() { keep(); } void b() { discard(); ";
    let tree = parse("cpp", &format!("{source}missing(); }}"));
    let extracted = LanguageRegistry
        .extractor_for_file("calls.cpp")
        .unwrap()
        .extract_parsed_artifact_prepared("calls.cpp", source, source, &tree);
    let result = extracted.result;
    assert_eq!(result.errors.len(), 1);
    assert!(result.nodes.is_empty());
    assert!(result.unresolved_refs.is_empty());
    assert!(result.edges.is_empty());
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
    let tree = parse("cpp", source);
    let expected = ["first", "second"];
    let parsed = LanguageRegistry
        .extractor_for_file("root.cpp")
        .unwrap()
        .extract_parsed_artifact_prepared("root.cpp", source, source, &tree);
    let result = parsed.result;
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
    let tree = parse("cpp", source);
    let parsed = LanguageRegistry
        .extractor_for_file("root.cpp")
        .unwrap()
        .extract_parsed_artifact_prepared("root.cpp", source, source, &tree);
    let result = parsed.result;
    assert!(result.errors.is_empty());
    assert_eq!(result.nodes.len(), 1);
    assert_eq!(result.nodes[0].kind, NodeKind::File);
    assert_eq!(result.nodes[0].end_line, 0);
}

#[test]
fn file_end_line_includes_uncovered_trailing_trivia() {
    let source = "fn f() {}";
    let tree = parse("rust", source);
    let extractor = LanguageRegistry.extractor_for_file("root.rs").unwrap();
    for tail in ["\n", "\r\n\n", "\n  \n ", "\n\n\n"] {
        let full = format!("{source}{tail}");
        assert_eq!(
            file_end_line(extractor, "root.rs", &full, &full, &tree),
            full.lines().count().saturating_sub(1) as u32
        );
    }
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
    let registry = LanguageRegistry::new();
    let mut exercised = false;
    for name in [
        "root.rs", "root.cpp", "root.py", "root.ts", "root.md", "root.cob",
    ] {
        let Some(extractor) = registry.extractor_for_file(name) else {
            continue;
        };
        let key = extractor.grammar_key(name).unwrap();
        if ts_provider::try_language(&key).is_err() {
            continue;
        }
        exercised = true;
        for source in LINE_ENDING_SHAPES {
            let tree = parse(&key, source);
            assert_eq!(
                file_end_line(extractor, name, source, source, &tree),
                source.lines().count().saturating_sub(1) as u32,
                "{key}: {source:?}"
            );
        }
    }
    assert!(exercised || ts_provider::try_language("rust").is_err());
}

/// The tree-derived value must equal the source scan for every checked-in
/// extraction fixture, through the grammar its extractor really selects,
/// and the root must end at EOF so no trailing bytes are ever rescanned.
/// Composite adapters are checked against both the real source and the
/// mask their retained tree was parsed from.
#[test]
fn file_end_line_matches_the_lines_convention_for_every_checked_in_fixture() {
    let registry = LanguageRegistry::new();
    let mut checked = Vec::new();
    for directory in ["../../tests/fixtures", "fixtures"] {
        let mut entries = std::fs::read_dir(Path::new(directory))
            .unwrap_or_else(|error| panic!("{directory}: {error}"))
            .map(|entry| entry.expect("fixture entry").path())
            .filter(|path| path.is_file())
            .collect::<Vec<_>>();
        entries.sort();
        for path in entries {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .expect("fixture file name");
            let Some(extractor) = registry.extractor_for_file(name) else {
                continue;
            };
            let key = extractor.grammar_key(name).unwrap();
            if ts_provider::try_language(&key).is_err() {
                continue;
            }
            let source = std::fs::read_to_string(&path).expect("read fixture");
            let mask = extractor.prepare_parse_source(&source).expect("mask");
            let tree = parse(&key, &mask);
            let expected = source.lines().count().saturating_sub(1) as u32;
            assert_eq!(
                tree.root_node().end_byte(),
                source.len(),
                "{name}: the {key} root must end at EOF"
            );
            let end_line = file_end_line(extractor, name, &source, &mask, &tree);
            assert_eq!(end_line, expected, "{name}");
            if mask.as_ref() != source.as_str() {
                assert_eq!(
                    end_line,
                    mask.lines().count().saturating_sub(1) as u32,
                    "{name} (mask)"
                );
            }
            checked.push(name.to_owned());
        }
    }
    assert!(
        !checked.is_empty() || ts_provider::try_language("rust").is_err(),
        "a build with a grammar bundle must exercise the fixtures"
    );
}
