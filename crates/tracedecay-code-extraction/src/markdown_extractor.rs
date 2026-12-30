use tree_sitter::Tree;

use crate::item_extraction::{MARKDOWN, TRAVERSAL_BUDGET, walk_items};
use crate::parsed_extraction::{
    ParsedExtractionArtifactV1, ParsedExtractionResetReason, ParsedExtractionScope,
};
use crate::types::ExtractionResult;
use crate::{ExtractionArtifactV1, LanguageExtractor};

pub struct MarkdownExtractor;

fn extract(path: &str, source: &str, tree: &Tree) -> ExtractionArtifactV1 {
    walk_items(
        path,
        source,
        tree,
        ParsedExtractionScope::FullDocument,
        MARKDOWN,
        TRAVERSAL_BUDGET,
    )
    .0
}

impl MarkdownExtractor {
    pub fn extract_markdown(file_path: &str, source: &str) -> ExtractionResult {
        match crate::ts_provider::parse_extractor_source_with_labeled_lookup(
            "markdown", "markdown", source,
        ) {
            Ok(tree) => extract(file_path, source, &tree).result,
            Err(error) => ExtractionArtifactV1::unread(error).result,
        }
    }
}

impl LanguageExtractor for MarkdownExtractor {
    fn extensions(&self) -> &[&str] {
        &["md", "markdown"]
    }
    fn language_name(&self) -> &'static str {
        "Markdown"
    }

    fn extract_artifact(&self, file_path: &str, source: &str) -> ExtractionArtifactV1 {
        crate::observe::measure_extract_file(|| {
            ExtractionArtifactV1::from_result(Self::extract_markdown(file_path, source))
        })
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        _scope: ParsedExtractionScope<'_>,
    ) -> ParsedExtractionArtifactV1 {
        // A changed reference definition can affect every other block.
        ParsedExtractionArtifactV1::reset(
            extract(file_path, source, tree),
            ParsedExtractionResetReason::CompositeGrammar,
            source.len(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{EdgeKind, Node, NodeKind, generate_node_id};

    fn extract(source: &str) -> ExtractionResult {
        MarkdownExtractor::extract_markdown("docs/plans/x.md", source)
    }

    fn modules(result: &ExtractionResult) -> Vec<&Node> {
        result
            .nodes
            .iter()
            .filter(|node| node.kind == NodeKind::Module)
            .collect()
    }

    #[test]
    fn atx_and_setext_headings_become_modules() {
        let source = "\
Setext One
==========

## ATX Two

Setext Two
----------
";
        let result = extract(source);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let names: Vec<&str> = modules(&result)
            .iter()
            .map(|node| node.name.as_str())
            .collect();
        assert_eq!(names, vec!["Setext One", "ATX Two", "Setext Two"]);
        assert_eq!(
            modules(&result)[1].qualified_name,
            "docs/plans/x.md > Setext One > ATX Two"
        );
    }

    #[test]
    fn heading_path_qualified_names_include_file_and_ancestors() {
        let source = "# H1\n\n## H2\n\n### H3\n";
        let result = extract(source);
        let qualified: Vec<&str> = modules(&result)
            .iter()
            .map(|node| node.qualified_name.as_str())
            .collect();
        assert_eq!(
            qualified,
            vec![
                "docs/plans/x.md > H1",
                "docs/plans/x.md > H1 > H2",
                "docs/plans/x.md > H1 > H2 > H3",
            ]
        );
    }

    #[test]
    fn section_span_covers_body_until_next_same_or_higher_heading() {
        let source = "\
# Alpha

alpha body

## Nested

nested body

# Beta

beta body
";
        let result = extract(source);
        let headings = modules(&result);
        let alpha = headings
            .iter()
            .find(|node| node.name == "Alpha")
            .expect("Alpha");
        let nested = headings
            .iter()
            .find(|node| node.name == "Nested")
            .expect("Nested");
        let beta = headings
            .iter()
            .find(|node| node.name == "Beta")
            .expect("Beta");
        assert_eq!(alpha.start_line, 0);
        assert_eq!(alpha.end_line, nested.end_line);
        assert!(alpha.end_line < beta.start_line);
        assert_eq!(nested.start_line, 4);
        assert!(nested.end_line < beta.start_line);
        assert_eq!(beta.start_line, 8);
        assert_eq!(beta.end_line, 10);
    }

    #[test]
    fn fenced_code_hash_lines_are_not_headings() {
        let source = "\
# Real

```markdown
# Fake heading
```

## Still real
";
        let result = extract(source);
        let headings = modules(&result);
        let names: Vec<&str> = headings.iter().map(|node| node.name.as_str()).collect();
        assert_eq!(names, vec!["Real", "Still real"]);
        let real = headings
            .iter()
            .find(|node| node.name == "Real")
            .expect("Real");
        assert!(real.end_line >= 4, "fenced body stays inside the section");
    }

    #[test]
    fn duplicate_heading_titles_keep_unique_ids() {
        let source = "# Repeat\n\n## Child\n\n# Repeat\n";
        let result = extract(source);
        let repeats: Vec<&Node> = modules(&result)
            .into_iter()
            .filter(|node| node.name == "Repeat")
            .collect();
        assert_eq!(repeats.len(), 2);
        assert_ne!(repeats[0].id, repeats[1].id);
        assert_eq!(repeats[0].qualified_name, repeats[1].qualified_name);
    }

    #[test]
    fn reference_style_links_emit_uses_edges() {
        let source = "\
# Docs

See [entry][main] and [src/lib.rs][] plus [src/main.rs].

[main]: src/main.rs
[src/lib.rs]: src/lib.rs
[src/main.rs]: src/main.rs
";
        let result = extract(source);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let uses: Vec<&String> = result
            .edges
            .iter()
            .filter(|edge| edge.kind == EdgeKind::Uses)
            .map(|edge| &edge.target)
            .collect();
        let main_id = generate_node_id("src/main.rs", &NodeKind::File, "src/main.rs", 0);
        let lib_id = generate_node_id("src/lib.rs", &NodeKind::File, "src/lib.rs", 0);
        assert_eq!(
            uses.len(),
            3,
            "full, collapsed, and shortcut refs: {uses:?}"
        );
        assert_eq!(uses.iter().filter(|target| **target == &main_id).count(), 2);
        assert_eq!(uses.iter().filter(|target| **target == &lib_id).count(), 1);
    }
}
