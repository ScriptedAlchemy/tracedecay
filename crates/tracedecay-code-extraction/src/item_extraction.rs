use std::ffi::c_void;
use std::time::Instant;

use thiserror::Error;
use tree_sitter::Tree;
use tree_sitter::ffi::TSTree;

use crate::extraction_artifact::ExtractionArtifactV1;

#[path = "file_facts.rs"]
mod file_facts;
use file_facts::{Publish, publish};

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

unsafe extern "C" {
    fn td_extract_document(
        tree: *const TSTree,
        dialect: u32,
        path: *const u8,
        path_len: usize,
        text: *const u8,
        text_len: usize,
        context: *mut c_void,
        publish: Publish,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Debug, Error)]
enum ItemError {
    #[error("Blood item extraction failed (status {status}, trap {trap})")]
    Walk { status: u32, trap: i32 },
    #[error("Invalid Blood item event: {0}")]
    Invalid(&'static str),
    #[error("Blood item callback panicked")]
    Panicked,
}

struct Sink<'a> {
    file_path: &'a str,
    artifact: ExtractionArtifactV1,
    failure: Option<ItemError>,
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

/// The rows Blood finds in a document that was parsed from `source`.
pub(crate) fn extract_items(
    file_path: &str,
    source: &str,
    tree: &Tree,
    dialect: u32,
) -> ExtractionArtifactV1 {
    let start = Instant::now();
    let mut sink = Sink {
        file_path,
        artifact: ExtractionArtifactV1::empty(),
        failure: None,
    };
    let (status, trap) = {
        let _span = tracedecay_domain::telemetry::span("code_extraction.query");
        // SAFETY: Blood borrows the live tree, both texts and the sink for this
        // synchronous call. It owns every cursor and embedded tree it opens.
        unsafe {
            let status = td_extract_document(
                tree.root_node().into_raw().tree,
                dialect,
                file_path.as_ptr(),
                file_path.len(),
                source.as_ptr(),
                source.len(),
                std::ptr::from_mut(&mut sink).cast(),
                publish,
            );
            (status, blood_last_trap_code())
        }
    };
    let mut artifact = match (status, trap, sink.failure) {
        (1, 0, None) => sink.artifact,
        (_, 0, Some(error)) => ExtractionArtifactV1::unread(error.to_string()),
        _ => ExtractionArtifactV1::unread(ItemError::Walk { status, trap }.to_string()),
    };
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
