use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::Instant;

use tree_sitter::ffi::{TSNode, TSTree, TSTreeCursor};
use tree_sitter::{Node as TsNode, Tree, TreeCursor};

use crate::common::ExtractionState;
use crate::incremental::{ParseGrammar, native};
use crate::parsed_extraction::{
    ParsedExtractionArtifactV1, ParsedExtractionResetReason, ParsedExtractionScope,
};
use crate::types::{Edge, EdgeKind, ExtractionResult, NodeKind, generate_node_id};
use crate::{ExtractionArtifactV1, LanguageExtractor};

pub struct MarkdownExtractor;

unsafe extern "C" {
    fn td_markdown(
        cursor: *mut TSTreeCursor,
        source: *const u8,
        len: usize,
        path: *const u8,
        path_len: usize,
        context: *mut c_void,
        parse: unsafe extern "C" fn(*mut c_void, *const TSNode, usize) -> usize,
        emit: unsafe extern "C" fn(
            *mut c_void,
            *const TSNode,
            usize,
            usize,
            u32,
            u32,
            *const u8,
            usize,
            *const u8,
            usize,
            *const u8,
            usize,
        ) -> u32,
        lower: unsafe extern "C" fn(*mut c_void, *const u8, usize, *mut u8, usize) -> usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

struct Inline {
    cursor: TSTreeCursor,
    _tree: Tree,
}

impl Drop for Inline {
    fn drop(&mut self) {
        // SAFETY: The cursor is owned here and released before its tree.
        unsafe { drop(TreeCursor::from_raw(self.cursor)) }
    }
}

struct Host<'s> {
    state: ExtractionState<'s>,
    block: *const TSTree,
    inline: Option<Inline>,
}

impl Host<'_> {
    unsafe fn site(&self, ptr: *const TSNode, count: usize) -> Option<TsNode<'_>> {
        if count != 1 || ptr.is_null() || !ptr.is_aligned() {
            return None;
        }
        // SAFETY: Blood lends one initialized block node for this callback.
        let site = unsafe { *ptr };
        if site.tree != self.block || site.id.is_null() {
            return None;
        }
        // SAFETY: The block tree stays live for the complete walk.
        Some(unsafe { TsNode::from_raw(site) })
    }
}

unsafe extern "C" fn inline(ctx: *mut c_void, ptr: *const TSNode, count: usize) -> usize {
    catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: The synchronous visitor relinquishes the previous cursor before every parse.
        let host = unsafe { &mut *ctx.cast::<Host<'_>>() };
        let Some(site) = (unsafe { host.site(ptr, count) }) else {
            return 0;
        };
        let range = site.range();
        if range.end_byte > host.state.source.len() {
            return 0;
        }
        host.inline = None;
        let grammar = ParseGrammar::new(
            "markdown inline",
            crate::ts_provider::markdown_grammar::INLINE_LANGUAGE,
        );
        match native::parse_embedded(grammar, host.state.source, range) {
            Ok(Some(tree)) => {
                let cursor = tree.walk().into_raw();
                let slot = host.inline.insert(Inline {
                    cursor,
                    _tree: tree,
                });
                std::ptr::from_mut(&mut slot.cursor) as usize
            }
            Ok(None) => 1,
            Err(error) => {
                host.state.errors.push(error.to_string());
                1
            }
        }
    }))
    .unwrap_or(0)
}

unsafe fn text<'a>(ptr: *const u8, len: usize) -> Option<&'a str> {
    if len == 0 {
        return Some("");
    }
    if ptr.is_null() || len > isize::MAX as usize {
        return None;
    }
    // SAFETY: Blood lends initialized bytes until the callback returns.
    std::str::from_utf8(unsafe { std::slice::from_raw_parts(ptr, len) }).ok()
}

// Whole-string Unicode lowercasing preserves context-sensitive final sigma.
unsafe extern "C" fn lower(
    _: *mut c_void,
    ptr: *const u8,
    len: usize,
    out: *mut u8,
    capacity: usize,
) -> usize {
    catch_unwind(|| {
        // SAFETY: Input and output are distinct Blood allocations.
        let Some(label) = (unsafe { text(ptr, len) }) else {
            return usize::MAX;
        };
        let value = label.to_lowercase();
        if out.is_null() || value.len() > capacity {
            return usize::MAX;
        }
        // SAFETY: The caller grants exclusive access to capacity bytes.
        unsafe { std::ptr::copy_nonoverlapping(value.as_ptr(), out, value.len()) };
        value.len()
    })
    .unwrap_or(usize::MAX)
}

unsafe extern "C" fn emit(
    ctx: *mut c_void,
    site: *const TSNode,
    count: usize,
    owner: usize,
    line: u32,
    column: u32,
    name: *const u8,
    len: usize,
    qualified: *const u8,
    qualified_len: usize,
    signature: *const u8,
    signature_len: usize,
) -> u32 {
    // SAFETY: Blood lends the exclusive context and live event fields during this call.
    let result = catch_unwind(AssertUnwindSafe(|| unsafe {
        let host = &mut *ctx.cast::<Host<'_>>();
        let source = host.state.nodes.get(owner)?.id.clone();
        let name = text(name, len)?;
        if name.is_empty() {
            return None;
        }
        let (target, kind, line) = if count == 0 {
            (
                generate_node_id(name, &NodeKind::File, name, 0),
                EdgeKind::Uses,
                line,
            )
        } else {
            let node = host.site(site, count)?;
            let mut heading = host.state.declaration(NodeKind::Module, name, node);
            if line < heading.start_line {
                return None;
            }
            heading.qualified_name = text(qualified, qualified_len)?.to_owned();
            heading.signature = Some(text(signature, signature_len)?.to_owned());
            heading.end_line = line;
            heading.end_column = column;
            let row = (heading.id.clone(), EdgeKind::Contains, heading.start_line);
            host.state.nodes.push(heading);
            row
        };
        host.state.edges.push(Edge {
            source,
            target,
            kind,
            line: Some(line),
        });
        Some(())
    }));
    u32::from(matches!(result, Ok(Some(()))))
}

fn extract(path: &str, source: &str, tree: &Tree) -> ExtractionResult {
    let start = Instant::now();
    let mut host = Host {
        state: ExtractionState::new(path, source),
        block: tree.root_node().into_raw().tree,
        inline: None,
    };
    host.state.open_file(source, tree);
    let (status, trap) = crate::observe::measure_query(|| {
        let mut cursor = tree.walk().into_raw();
        // SAFETY: The block tree, source and host outlive the walk. Each inline
        // cursor is borrowed until the next parse replaces its owning tree.
        unsafe {
            let status = td_markdown(
                &mut cursor,
                source.as_ptr(),
                source.len(),
                path.as_ptr(),
                path.len(),
                std::ptr::from_mut(&mut host).cast(),
                inline,
                emit,
                lower,
            );
            let trap = blood_last_trap_code();
            drop(TreeCursor::from_raw(cursor));
            (status, trap)
        }
    });
    if status != 1 || trap != 0 {
        host.state.nodes.clear();
        host.state.edges.clear();
        if host.state.errors.is_empty() {
            host.state.errors.push(format!(
                "Blood Markdown extraction failed (status {status}, trap {trap})"
            ));
        }
    }
    host.state.into_result(start)
}

impl MarkdownExtractor {
    pub fn extract_markdown(file_path: &str, source: &str) -> ExtractionResult {
        match crate::ts_provider::parse_extractor_source_with_labeled_lookup(
            "markdown", "markdown", source,
        ) {
            Ok(tree) => extract(file_path, source, &tree),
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
        let artifact = ExtractionArtifactV1::from_result(extract(file_path, source, tree));
        // A changed reference definition can affect every other block.
        ParsedExtractionArtifactV1::reset(
            artifact,
            ParsedExtractionResetReason::CompositeGrammar,
            source.len(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Node;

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
