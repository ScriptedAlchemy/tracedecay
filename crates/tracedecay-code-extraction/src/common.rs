//! The file root and the typed output shared by language extractors.
//!
//! Blood owns scopes and relations. Adapters collect its rows here, so every
//! extraction stamps the same file identity and observation time.

use std::time::{Instant, SystemTime, UNIX_EPOCH};

use tree_sitter::Tree;

use crate::types::{
    ComplexityAnalysisV1, Edge, ExtractionResult, Node, NodeKind, UnresolvedRef, Visibility,
    generate_node_id,
};

/// Seconds since the Unix epoch, stamped on every emitted node as `updated_at`.
pub(crate) fn unix_timestamp_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub(crate) struct ExtractionState {
    pub(crate) nodes: Vec<Node>,
    pub(crate) edges: Vec<Edge>,
    pub(crate) unresolved_refs: Vec<UnresolvedRef>,
    pub(crate) errors: Vec<String>,
    pub(crate) file_path: String,
    pub(crate) timestamp: u64,
}

impl ExtractionState {
    /// Starts with the file root as node zero, the parent of top-level items.
    pub(crate) fn new(file_path: &str, source: &str, tree: &Tree) -> Self {
        let timestamp = unix_timestamp_secs();
        Self {
            nodes: vec![file_node(file_path, source, tree, timestamp)],
            edges: Vec::new(),
            unresolved_refs: Vec::new(),
            errors: Vec::new(),
            file_path: file_path.to_string(),
            timestamp,
        }
    }

    /// Builds the final `ExtractionResult` from the accumulated state.
    pub(crate) fn into_result(self, start: Instant) -> ExtractionResult {
        ExtractionResult {
            nodes: self.nodes,
            edges: self.edges,
            unresolved_refs: self.unresolved_refs,
            errors: self.errors,
            duration_ms: start.elapsed().as_millis() as u64,
        }
    }
}

/// The canonical `File` root shared by every tree-sitter adapter.
///
/// Its identity is the line-zero file key, while its end span uses the same
/// `str::lines` row convention as every language extractor. `updated_at` is
/// the timestamp already minted for the traversal state so the root and all
/// nodes emitted in one extraction share one observation time.
fn file_node(file_path: &str, source: &str, tree: &Tree, updated_at: u64) -> Node {
    Node {
        id: generate_node_id(file_path, &NodeKind::File, file_path, 0),
        kind: NodeKind::File,
        name: file_path.to_string(),
        qualified_name: file_path.to_string(),
        file_path: file_path.to_string(),
        start_line: 0,
        attrs_start_line: 0,
        end_line: file_end_line(source, tree),
        start_column: 0,
        end_column: 0,
        signature: None,
        docstring: None,
        visibility: Visibility::Pub,
        is_async: false,
        branches: 0,
        loops: 0,
        returns: 0,
        max_nesting: 0,
        unsafe_blocks: 0,
        unchecked_calls: 0,
        assertions: 0,
        complexity_analysis: ComplexityAnalysisV1::Complete,
        updated_at,
        parent_id: None,
    }
}

/// `end_line` of the file root: the zero-based index of the file's last line
/// under the `str::lines` convention every extractor has always used, i.e.
/// `source.lines().count().saturating_sub(1)`. `lines` yields one line per
/// `\n` plus an unterminated tail, so the value is the newline count, minus one
/// when the source ends in `\n`.
///
/// The newline count is read off the parsed tree instead of rescanning the
/// source, which kept a changed-region walk of one tiny item paying for the
/// whole file. Tree-sitter advances a row only on `\n`, and the root node ends
/// at the EOF token, whose padding carries all trailing trivia, so
/// `root.end_position().row` is the file's newline count. Any bytes past the
/// root (none for a complete parse) are counted directly so the value is exact
/// even for a grammar whose root stops short. Composite adapters hand in their
/// mask, which preserves every `\n` byte and the length of the real source.
pub(crate) fn file_end_line(source: &str, tree: &Tree) -> u32 {
    let root = tree.root_node();
    let covered = root.end_byte().min(source.len());
    let newlines = root.end_position().row
        + source.as_bytes()[covered..]
            .iter()
            .filter(|byte| **byte == b'\n')
            .count();
    newlines.saturating_sub(usize::from(source.ends_with('\n'))) as u32
}

#[cfg(test)]
pub(crate) fn unparsed_file_end_line(source: &str) -> u32 {
    source.lines().count().saturating_sub(1) as u32
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use tree_sitter::{Parser, Tree};

    use super::{file_end_line, file_node, unparsed_file_end_line};
    use crate::{
        CppExtractor, LanguageExtractor, LanguageRegistry,
        incremental::ParseChangedRange,
        parsed_extraction::{ParsedExtractionDisposition, ParsedExtractionScope},
        ts_provider,
    };
    use tracedecay_domain::{ComplexityAnalysisV1, NodeKind, Visibility, generate_node_id};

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
    fn linked_grammar_keys() -> Vec<&'static str> {
        ["rust", "cpp", "python", "typescript", "markdown", "cobol"]
            .into_iter()
            .filter(|key| ts_provider::try_language(key).is_ok())
            .collect()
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
        let extracted = crate::LanguageExtractor::extract_parsed_artifact_prepared(
            &crate::CppExtractor,
            "calls.cpp",
            source,
            source,
            &tree,
            ParsedExtractionScope::FullDocument,
        );
        let result = extracted.artifact.result;
        assert_eq!(result.errors.len(), 1);
        assert!(result.nodes.is_empty());
        assert!(result.unresolved_refs.is_empty());
        assert!(result.edges.is_empty());
    }

    #[test]
    fn file_node_preserves_identity_span_timestamp_and_defaults() {
        let source = "fn first() {}\r\nfn second() {}\r\n";
        let tree = parse("rust", source);
        let node = file_node("root.rs", source, &tree, 123_456);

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
        assert_eq!(node.updated_at, 123_456);
        assert_eq!(node.parent_id, None);
        assert_eq!(node.complexity_analysis, ComplexityAnalysisV1::Complete);
    }

    #[test]
    fn document_walk_preserves_file_ownership_and_selected_spans() {
        let source = "void first() {}\n\nvoid second() {}\n";
        let tree = parse("cpp", source);
        let root = tree.root_node();
        let first = root.named_child(0).unwrap();
        let second = root.named_child(1).unwrap();
        let region = ParseChangedRange {
            start_byte: second.start_byte() + 1,
            end_byte: second.end_byte() - 1,
            start_position: second.start_position().into(),
            end_position: second.end_position().into(),
        };
        let ranges = [region];
        for (scope, disposition, expected, bytes) in [
            (
                ParsedExtractionScope::FullDocument,
                ParsedExtractionDisposition::FullDocument,
                &["first", "second"][..],
                first.byte_range().len() + second.byte_range().len(),
            ),
            (
                ParsedExtractionScope::ChangedRegions(&ranges),
                ParsedExtractionDisposition::ChangedRegions,
                &["second"][..],
                second.byte_range().len(),
            ),
        ] {
            let parsed = CppExtractor
                .extract_parsed_artifact_prepared("root.cpp", source, source, &tree, scope);
            assert_eq!(parsed.disposition, disposition);
            assert_eq!(parsed.metrics.visited_top_level_nodes, expected.len());
            assert_eq!(parsed.metrics.visited_bytes, bytes);
            let result = parsed.artifact.result;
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
    }

    #[test]
    fn blank_document_has_only_the_file_root() {
        let source = "\n";
        let tree = parse("cpp", source);
        let parsed = CppExtractor.extract_parsed_artifact_prepared(
            "root.cpp",
            source,
            source,
            &tree,
            ParsedExtractionScope::FullDocument,
        );
        assert_eq!(
            parsed.disposition,
            ParsedExtractionDisposition::FullDocument
        );
        assert_eq!(parsed.metrics.visited_top_level_nodes, 0);
        assert_eq!(parsed.metrics.visited_bytes, 0);
        let result = parsed.artifact.result;
        assert!(result.errors.is_empty());
        assert_eq!(result.nodes.len(), 1);
        assert_eq!(result.nodes[0].kind, NodeKind::File);
        assert_eq!(result.nodes[0].end_line, 0);
    }

    #[test]
    fn file_end_line_matches_the_lines_convention_for_every_line_ending_shape() {
        let keys = linked_grammar_keys();
        assert!(
            !keys.is_empty() || ts_provider::try_language("rust").is_err(),
            "a build with a grammar bundle must exercise at least one grammar"
        );
        for key in keys {
            for source in LINE_ENDING_SHAPES {
                let tree = parse(key, source);
                assert_eq!(
                    file_end_line(source, &tree),
                    unparsed_file_end_line(source),
                    "{key}: {source:?}"
                );
            }
        }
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
                let key = extractor.retained_grammar_key(name);
                if ts_provider::try_language(&key).is_err() {
                    continue;
                }
                let source = std::fs::read_to_string(&path).expect("read fixture");
                let mask = extractor.prepare_parse_source(&source).expect("mask");
                let tree = parse(&key, &mask);
                let expected = unparsed_file_end_line(&source);
                assert_eq!(
                    tree.root_node().end_byte(),
                    source.len(),
                    "{name}: the {key} root must end at EOF"
                );
                assert_eq!(file_end_line(&source, &tree), expected, "{name}");
                assert_eq!(file_end_line(&mask, &tree), expected, "{name} (mask)");
                checked.push(name.to_owned());
            }
        }
        assert!(
            !checked.is_empty() || ts_provider::try_language("rust").is_err(),
            "a build with a grammar bundle must exercise the fixtures"
        );
    }
}
