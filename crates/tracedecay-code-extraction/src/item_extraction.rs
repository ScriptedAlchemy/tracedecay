use std::collections::HashMap;
use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::Instant;

use thiserror::Error;
use tree_sitter::ffi::{TSNode, TSTree, TSTreeCursor};
use tree_sitter::{Node as TsNode, Range, Tree, TreeCursor};

use crate::extraction_artifact::ExtractionArtifactV1;
use crate::incremental::{ParseGrammar, native};

#[path = "file_facts.rs"]
mod file_facts;
use file_facts::{Publish, publish};

/// Visit limit for Go type expansion.
pub(crate) const TRAVERSAL_BUDGET: u64 = 500_000;

const IT_GO_FIELD: u32 = 90;
const IT_GO_NAMED: u32 = 91;
const IT_GO_EMPTY: u32 = 92;
const IT_GO_GENERIC: u32 = 93;
const IT_GO_RECEIVER: u32 = 94;
const IT_GO_METHOD: u32 = 95;
const IT_GO_PROMOTES: u32 = 96;
const IT_GO_EMBEDS: u32 = 97;

const IT_TS_INSTANCE: u32 = 109;
const IT_TS_RETURN: u32 = 110;
const IT_TS_NAMED: u32 = 111;
const IT_TS_FACTORY: u32 = 112;
const IT_TS_MODULE: u32 = 113;
/// The Markdown dialect, which Blood walks through `td_markdown`.
pub(crate) const MARKDOWN: u32 = 49;

type Parse = unsafe extern "C" fn(*mut c_void, *const TSNode, usize, *mut TSNode, usize) -> u32;
unsafe extern "C" {
    fn td_markdown(
        document: *mut TSTreeCursor,
        scratch: *mut TSTreeCursor,
        source: *const u8,
        source_len: usize,
        path: *const u8,
        path_len: usize,
        context: *mut c_void,
        parse: Parse,
        publish: Publish,
        lower: unsafe extern "C" fn(*mut c_void, *const u8, usize, *mut u8, usize) -> usize,
        canonical_edges: bool,
    ) -> u32;
    fn td_extract_document(
        document: *mut TSTreeCursor,
        cursor: *mut TSTreeCursor,
        dialect: u32,
        source: *const u8,
        source_len: usize,
        path: *const u8,
        path_len: usize,
        budget: u64,
        context: *mut c_void,
        properties: extern "C" fn(u32) -> u32,
        parse: Parse,
        publish: Publish,
        metrics: *mut u64,
        metric_words: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Debug, Error)]
enum ItemError {
    #[error("Blood item extraction failed (status {status}, trap {trap})")]
    Walk { status: u32, trap: i32 },
    #[error("Go type expansion exceeds the traversal budget")]
    GoTypeLimit,
    #[error("Invalid Blood item event: {0}")]
    Invalid(&'static str),
    #[error("Blood item callback panicked")]
    Panicked,
}

/// Names a fault that Blood reported for the document's graph.
fn graph_fault(code: u64) -> Option<ItemError> {
    Some(ItemError::Invalid(match code {
        2 => "foreign or missing site",
        3 => "foreign TypeScript event",
        4 => "foreign Rust event",
        5 => "foreign Go event",
        6 => return Some(ItemError::GoTypeLimit),
        7 => "missing Go type owner",
        8 => "Go signature event",
        9 => "Go method owner",
        10 => "Go manifest event",
        11 => "TypeScript owner index",
        12 => "end line without module",
        13 => "reference line outside declaration",
        14 => "missing declaration span",
        15 => "metrics slice",
        16 => "missing TypeScript call owner",
        17 => "missing module declaration",
        18 => "module outside its enclosing scope",
        19 => "use target",
        20 => "arity without a declaration",
        21 => "callable arity",
        22 => "scope without a declaration",
        23 => "annotation without a declaration",
        24 => "attribute without a declaration",
        25 => "attribute target",
        26 => "cannot close the file scope",
        27 => "reference flags",
        28 => "reference without an owner",
        30 => "missing reference line",
        31 => "reference line overflow",
        32 => "conflicting glob scopes",
        33 => "declaration kind",
        34 => "declaration flags",
        36 => "conflicting visibility flags",
        37 => "parameter without a declaration",
        38 => "missing file parent",
        39 => "unclosed scope",
        40 => "TypeScript declaration index",
        41 => "foreign macro body",
        42 => "non-UTF-8 text",
        43 => "callee span",
        _ => return None,
    }))
}

struct Sink<'a> {
    source: &'a str,
    file_path: &'a str,
    artifact: ExtractionArtifactV1,
    tree: *const TSTree,
    embedded: HashMap<*const TSTree, Tree>,
    dialect: u32,
    failure: Option<ItemError>,
}

impl Sink<'_> {
    fn owns(&self, site: &TSNode) -> bool {
        !site.id.is_null() && (site.tree == self.tree || self.embedded.contains_key(&site.tree))
    }
}

/// Borrows a slice that Blood lends for the duration of one callback.
unsafe fn lent<'a, T>(ptr: *const T, len: usize) -> Result<&'a [T], ItemError> {
    if len == 0 {
        return Ok(&[]);
    }
    if ptr.is_null() || !ptr.is_aligned() || len > isize::MAX as usize / size_of::<T>() {
        return Err(ItemError::Invalid("lent slice"));
    }
    // SAFETY: Blood lends initialized elements for the duration of the callback.
    Ok(unsafe { std::slice::from_raw_parts(ptr, len) })
}

unsafe fn text<'a>(ptr: *const u8, len: usize) -> Result<&'a str, ItemError> {
    // SAFETY: The caller passes a slice lent to this callback.
    std::str::from_utf8(unsafe { lent(ptr, len) }?)
        .map_err(|_| ItemError::Invalid("non-UTF-8 text"))
}

/// Parses a Rust macro body or the inline text of one Markdown block.
unsafe extern "C" fn parse_fragment(
    context: *mut c_void,
    sites: *const TSNode,
    count: usize,
    out: *mut TSNode,
    capacity: usize,
) -> u32 {
    // SAFETY: Only the synchronous document walk holds this sink and the two slices.
    let Some(sink) = (unsafe { context.cast::<Sink<'_>>().as_mut() }) else {
        return 0;
    };
    if sink.failure.is_some() {
        return 0;
    }
    let result = catch_unwind(AssertUnwindSafe(|| {
        if sink.dialect == 46 && count == 1 {
            // SAFETY: The scratch cursor has left this rejected macro body.
            let body = unsafe { lent(sites, count)? }[0];
            sink.embedded
                .remove(&body.tree)
                .ok_or(ItemError::Invalid("foreign macro body"))?;
            return Ok(1);
        }
        if capacity != 1 || out.is_null() || !out.is_aligned() {
            return Err(ItemError::Invalid("fragment parse slices"));
        }
        // SAFETY: The visitor lends live nodes in original file coordinates.
        let sites = unsafe { lent(sites, count) }?;
        if !sites.iter().all(|node| sink.owns(node)) {
            return Err(ItemError::Invalid("foreign fragment site"));
        }
        let (grammar, range) = match (sink.dialect, sites) {
            (46, &[open, close]) if open.tree == close.tree => {
                // SAFETY: Both nodes belong to trees held for this document.
                let (open, close) = unsafe { (TsNode::from_raw(open), TsNode::from_raw(close)) };
                let range = Range {
                    start_byte: open.end_byte(),
                    end_byte: close.start_byte(),
                    start_point: open.end_position(),
                    end_point: close.start_position(),
                };
                if range.start_byte >= range.end_byte {
                    return Err(ItemError::Invalid("macro parse range"));
                }
                let language = crate::ts_provider::rust_grammar::LANGUAGE;
                (ParseGrammar::new("rust", language), range)
            }
            #[cfg(feature = "lang-markdown")]
            (MARKDOWN, &[block]) if block.tree == sink.tree => {
                // Nothing reads an inline tree once Blood asks for the next one.
                sink.embedded.clear();
                let language = crate::ts_provider::markdown_grammar::INLINE_LANGUAGE;
                // SAFETY: The block tree outlives the walk.
                let range = unsafe { TsNode::from_raw(block) }.range();
                (ParseGrammar::new("markdown inline", language), range)
            }
            _ => return Err(ItemError::Invalid("fragment parse sites")),
        };
        if range.end_byte > sink.source.len() {
            return Err(ItemError::Invalid("fragment parse range"));
        }
        match native::parse_embedded(grammar, sink.source.as_bytes(), range) {
            Ok(Some(tree)) => {
                let root = tree.root_node().into_raw();
                sink.embedded.insert(root.tree, tree);
                // SAFETY: The output slot is exclusive and the tree outlives both cursors.
                unsafe { out.write(root) };
                Ok(1)
            }
            Ok(None) => Ok(2),
            Err(error) => {
                sink.artifact.result.errors.push(error.to_string());
                // Rust interleaves macro parsing and call diagnostics. Blood
                // reserves a position for this message before walking on.
                Ok(if sink.dialect == MARKDOWN { 2 } else { 3 })
            }
        }
    }));
    sink.failure = Some(match result {
        Ok(Ok(status)) => return status,
        Ok(Err(error)) => error,
        Err(_) => ItemError::Panicked,
    });
    0
}

// Blood 0.0.25 only has ASCII predicates for these character classes.
extern "C" fn unicode_properties(codepoint: u32) -> u32 {
    char::from_u32(codepoint).map_or(0, |ch| {
        u32::from(ch.is_uppercase()) | (u32::from(ch.is_alphanumeric()) << 1)
    })
}

// Whole-string Unicode lowercasing preserves context-sensitive final sigma.
unsafe extern "C" fn lower(
    _: *mut c_void,
    label: *const u8,
    len: usize,
    out: *mut u8,
    capacity: usize,
) -> usize {
    catch_unwind(|| {
        // SAFETY: Blood lends the label until this callback returns.
        let Ok(label) = (unsafe { text(label, len) }) else {
            return usize::MAX;
        };
        let value = label.to_lowercase();
        if out.is_null() || value.len() > capacity {
            return usize::MAX;
        }
        // SAFETY: Blood grants exclusive access to capacity bytes, apart from the label.
        unsafe { std::ptr::copy_nonoverlapping(value.as_ptr(), out, value.len()) };
        value.len()
    })
    .unwrap_or(usize::MAX)
}

pub(crate) fn extract_items(
    file_path: &str,
    source: &str,
    tree: &Tree,
    dialect: u32,
) -> ExtractionArtifactV1 {
    walk_items(file_path, source, tree, dialect, TRAVERSAL_BUDGET, true)
}

/// Receives the canonical tables once for the entire document.
pub(crate) fn walk_items(
    file_path: &str,
    source: &str,
    tree: &Tree,
    dialect: u32,
    budget: u64,
    canonical_edges: bool,
) -> ExtractionArtifactV1 {
    let start = Instant::now();
    let mut sink = Sink {
        source,
        file_path,
        artifact: ExtractionArtifactV1::empty(),
        tree: tree.root_node().into_raw().tree,
        embedded: HashMap::new(),
        dialect,
        failure: None,
    };
    let mut counts = [0u64; 2];
    let (status, trap) = crate::observe::measure_query(|| {
        let mut document = tree.walk().into_raw();
        let mut scratch = tree.walk().into_raw();
        // SAFETY: Both cursors borrow this live tree exclusively for the synchronous
        // walk. Rust reclaims them even when a visitor traps.
        unsafe {
            let context = std::ptr::from_mut(&mut sink).cast();
            let status = if dialect == MARKDOWN {
                td_markdown(
                    &mut document,
                    &mut scratch,
                    source.as_ptr(),
                    source.len(),
                    file_path.as_ptr(),
                    file_path.len(),
                    context,
                    parse_fragment,
                    publish,
                    lower,
                    canonical_edges,
                )
            } else {
                td_extract_document(
                    &mut document,
                    &mut scratch,
                    dialect,
                    source.as_ptr(),
                    source.len(),
                    file_path.as_ptr(),
                    file_path.len(),
                    budget,
                    context,
                    unicode_properties,
                    parse_fragment,
                    publish,
                    counts.as_mut_ptr(),
                    counts.len(),
                )
            };
            let trap = blood_last_trap_code();
            drop(TreeCursor::from_raw(scratch));
            drop(TreeCursor::from_raw(document));
            (status, trap)
        }
    });
    #[cfg(test)]
    if matches!(dialect, 47 | 48) {
        crate::typescript_extractor::SCOPE_LOOKUP_NODE_VISITS
            .with(|visits| visits.set(counts[0] as usize));
    }
    let mut artifact = sink.artifact;
    let failure = match (status, trap, sink.failure) {
        (_, 0, Some(error)) => Some(error),
        (1, 0, None) if counts[1] == 0 => artifact
            .result
            .nodes
            .is_empty()
            .then_some(ItemError::Invalid("missing file root")),
        (_, 0, None) => graph_fault(counts[1]).or(Some(ItemError::Walk { status, trap })),
        _ => Some(ItemError::Walk { status, trap }),
    };
    if let Some(error) = failure {
        let mut errors = artifact.result.errors;
        errors.push(error.to_string());
        artifact = ExtractionArtifactV1::empty();
        artifact.result.errors = errors;
    }
    artifact.result.duration_ms = start.elapsed().as_millis() as u64;
    artifact
}

#[cfg(test)]
mod file_root;
#[cfg(test)]
mod go_budget;

#[cfg(test)]
mod tests {
    use crate::{LanguageExtractor, TypeScriptExtractor};

    /// A long call keeps only a qualified member. A bare one could bind to an
    /// unrelated local function, so nothing else in its text may bind.
    #[test]
    fn an_oversized_callee_keeps_only_its_member() {
        let long = "é".repeat(1024);
        for (path, callee, expected) in [
            ("a.ts", format!("{long}.run"), "….run"),
            ("a.ts", format!("{long}?.run"), "….run"),
            ("a.ts", format!("{long}\n  . run"), "….run"),
            ("a.cpp", format!("{long}->run"), "…->run"),
            ("a.cpp", format!("{long}::run"), "…::run"),
            ("a.ts", long.clone(), "…"),
            ("a.ts", format!("(() => {{ a.run('{long}') }})"), "…"),
            ("a.ts", format!("a.{long}"), "…"),
        ] {
            let head = if path == "a.ts" { "function" } else { "void" };
            let result = crate::LanguageRegistry
                .extractor_for_file(path)
                .unwrap()
                .extract_artifact(path, &format!("{head} f() {{ {callee}(); }}\n"))
                .result;
            assert!(result.errors.is_empty(), "{:?}", result.errors);
            let calls = result
                .unresolved_refs
                .iter()
                .filter(|reference| reference.reference_kind == crate::types::EdgeKind::Calls)
                .map(|reference| reference.reference_name.as_str())
                .filter(|name| *name != "a.run")
                .collect::<Vec<_>>();
            assert_eq!(calls, [expected], "{path}");
        }
        let longest = "a".repeat(1024);
        let result = TypeScriptExtractor
            .extract_artifact("a.ts", &format!("function f() {{ {longest}(); }}\n"))
            .result;
        assert_eq!(result.unresolved_refs[0].reference_name, longest);
    }

    #[test]
    fn every_link_of_a_call_chain_keeps_its_own_callee() {
        let result = TypeScriptExtractor
            .extract_artifact("chain.ts", "function f() { é().b().c(); }\n")
            .result;
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let mut names = result
            .unresolved_refs
            .iter()
            .filter(|reference| reference.reference_kind == crate::types::EdgeKind::Calls)
            .map(|reference| reference.reference_name.as_str())
            .collect::<Vec<_>>();
        names.sort_unstable();
        assert_eq!(names, ["é", "é().b", "é().b().c"]);
    }

    #[cfg(feature = "lang-clojure")]
    #[test]
    fn closing_a_nested_namespace_restores_the_enclosing_path() {
        let source = "(ns a (ns b (defn f [] 1)) (defn g [] 2))\n(defn h [] 3)\n";
        let result = crate::LanguageRegistry
            .extractor_for_file("x.clj")
            .unwrap()
            .extract_artifact("x.clj", source)
            .result;
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let names = result
            .nodes
            .iter()
            .map(|node| node.qualified_name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            names,
            [
                "x.clj",
                "x.clj::a",
                "x.clj::b",
                "x.clj::a::b::f",
                "x.clj::a::g",
                "x.clj::h"
            ]
        );
    }
}
