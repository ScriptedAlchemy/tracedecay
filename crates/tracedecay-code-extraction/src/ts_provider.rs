//! Blood resolves extractor keys against the immutable C parser table that
//! Bazel links for this crate's enabled feature set.

use std::ffi::c_void;

use tree_sitter::{Language, Tree};
use tree_sitter_language::LanguageFn;

use crate::incremental::{ParseError, ParseGrammar};

/// Rust macro fragments use the same patched parser as whole Rust files.
pub mod rust_grammar {
    use tree_sitter_language::LanguageFn;

    unsafe extern "C" {
        fn tree_sitter_rust() -> *const ();
    }

    // SAFETY: The pinned generated parser returns a static TSLanguage.
    pub const LANGUAGE: LanguageFn = unsafe { LanguageFn::from_raw(tree_sitter_rust) };
}

#[cfg(feature = "lang-markdown")]
pub(crate) mod markdown_grammar {
    use tree_sitter_language::LanguageFn;

    unsafe extern "C" {
        fn tree_sitter_markdown_inline() -> *const ();
    }

    // SAFETY: The inline parser is built alongside the Markdown block parser.
    pub const INLINE_LANGUAGE: LanguageFn =
        unsafe { LanguageFn::from_raw(tree_sitter_markdown_inline) };
}

unsafe extern "C" {
    static td_grammars: c_void;
    static td_grammar_count: usize;
    fn td_resolve_grammar(
        key: *const u8,
        key_len: usize,
        grammars: *const c_void,
        count: usize,
    ) -> u64;
    fn blood_last_trap_code() -> i32;
    fn td_parser_grammar(
        language: *const u8,
        language_len: usize,
        path: *const u8,
        path_len: usize,
        key: *mut u8,
        key_len: usize,
    ) -> u64;
}

/// Longest key Blood substitutes for a language name or an extension.
const MAX_RENAMED_KEY: usize = "typescript".len();

/// The grammar that parses `path` as the named language.
pub(crate) fn grammar_key(language: &str, path: &str) -> Result<String, ParseError> {
    let mut key = vec![0; MAX_RENAMED_KEY.max(language.len()).max(path.len())];
    // SAFETY: the inputs and the exclusive output are disjoint and borrowed
    // only for this call.
    let (len, trap) = unsafe {
        let len = td_parser_grammar(
            language.as_ptr(),
            language.len(),
            path.as_ptr(),
            path.len(),
            key.as_mut_ptr(),
            key.len(),
        );
        (len as usize, blood_last_trap_code())
    };
    let rejected = |detail| ParseError::GrammarRejected {
        language_id: language.to_owned(),
        detail,
    };
    if trap != 0 || len > key.len() {
        return Err(rejected(format!(
            "invalid grammar key (length {len}, trap {trap})"
        )));
    }
    key.truncate(len);
    String::from_utf8(key).map_err(|error| rejected(error.to_string()))
}

/// Returns the `tree_sitter::Language` for the given extractor language key.
pub fn try_language(key: &str) -> Result<Language, String> {
    try_grammar(key).map(Language::new)
}

pub(crate) fn try_grammar(key: &str) -> Result<LanguageFn, String> {
    // SAFETY: The linker supplies a static array of GrammarEntry records and
    // its matching count. Blood borrows the key only during this lookup.
    let (entry, trap) = unsafe {
        let entry = td_resolve_grammar(
            key.as_ptr(),
            key.len(),
            &raw const td_grammars,
            td_grammar_count,
        );
        (entry, blood_last_trap_code())
    };
    if trap != 0 {
        return Err(format!("ts_provider: grammar lookup trapped ({trap})"));
    }
    if entry == 0 {
        return Err(format!("ts_provider: unknown language key '{key}'"));
    }
    // SAFETY: Every nonzero result is a generated Tree-sitter function
    // address from the linked table, using the same ABI as native::entry.
    let function =
        unsafe { std::mem::transmute::<u64, unsafe extern "C" fn() -> *const ()>(entry) };
    Ok(unsafe { LanguageFn::from_raw(function) })
}

/// Parse one file with the shared grammar table.
///
/// Grammar lookup runs in `code_extraction.language`. Blood installs it when parsing.
/// The tree-sitter parse itself is the existing `code_extraction.parse_file`
/// span. Callers keep their grammar-key and error-label strings so failure
/// text stays byte-identical.
pub fn parse_extractor_source(
    language_key: &str,
    grammar_label: &str,
    source: &str,
) -> Result<Tree, String> {
    let language = crate::observe::measure_language(|| try_grammar(language_key))?;
    let grammar = ParseGrammar::new(grammar_label, language);
    crate::incremental::parse_fresh(grammar, language_key, source).map_err(|error| match error {
        ParseError::GrammarRejected { detail, .. } => {
            format!("failed to load {grammar_label} grammar: {detail}")
        }
        other => other.to_string(),
    })
}

/// Names the grammar in a failed lookup too, for callers that chose the key.
pub(crate) fn parse_extractor_source_with_labeled_lookup(
    language_key: &str,
    grammar_label: &str,
    source: &str,
) -> Result<Tree, String> {
    try_grammar(language_key)
        .map_err(|error| format!("failed to load {grammar_label} grammar: {error}"))?;
    parse_extractor_source(language_key, grammar_label, source)
}

#[cfg(test)]
mod tests {
    #[test]
    fn try_language_reports_unknown_key() -> Result<(), String> {
        let Err(err) = super::try_language("definitely-not-registered") else {
            return Err("unknown key should return an error".to_string());
        };
        assert!(err.contains("unknown language key"));
        Ok(())
    }

    #[test]
    #[cfg(feature = "lang-markdown")]
    fn only_the_block_parser_is_selectable_by_key() {
        assert!(super::try_grammar("markdown").is_ok());
        for key in ["markdow", "markdown_inline", "markdown\0", "Markdown"] {
            assert!(super::try_grammar(key).is_err(), "{key:?}");
        }
    }

    #[test]
    fn labeled_parser_preserves_the_extractor_lookup_error_context() {
        let error = super::parse_extractor_source_with_labeled_lookup(
            "definitely-not-registered",
            "fixture",
            "",
        )
        .expect_err("an unknown extractor grammar must fail before parsing");
        assert_eq!(
            error,
            "failed to load fixture grammar: ts_provider: unknown language key \
             'definitely-not-registered'"
        );
    }

    /// A shared tier never enables a language without its own feature.
    #[test]
    #[cfg(all(feature = "large-grammars", not(feature = "lang-cobol")))]
    fn cobol_is_not_registered_without_its_lang_feature() -> Result<(), String> {
        let Err(err) = super::try_language("cobol") else {
            return Err("cobol should not be registered without lang-cobol".into());
        };
        assert!(err.contains("unknown language key"));
        Ok(())
    }

    /// Shipping `full` keeps niche languages such as COBOL registered.
    #[test]
    #[cfg(feature = "lang-cobol")]
    fn full_tier_registers_cobol() -> Result<(), String> {
        super::try_language("cobol")
            .map(|_| ())
            .map_err(|err| format!("cobol must stay registered in the shipping full tier: {err}"))
    }

    /// Shipping tiers keep Kotlin via arborium-kotlin (not a second sg table).
    #[test]
    #[cfg(feature = "medium-grammars")]
    fn shipping_tiers_register_kotlin() -> Result<(), String> {
        super::try_language("kotlin")
            .map(|_| ())
            .map_err(|err| format!("kotlin must stay registered: {err}"))
    }

    /// A build without large grammars cannot resolve any of their keys.
    #[test]
    #[cfg(not(feature = "large-grammars"))]
    fn large_bundle_keys_are_not_registered_without_the_bundle() -> Result<(), String> {
        for key in ["powershell", "cobol", "protobuf", "zig"] {
            let Err(err) = super::try_language(key) else {
                return Err(format!(
                    "grammar key '{key}' should not be registered when its bundle is disabled"
                ));
            };
            assert!(err.contains("unknown language key"));
        }
        Ok(())
    }

    #[test]
    #[cfg(not(feature = "lang-markdown"))]
    fn markdown_is_not_registered_without_its_feature() -> Result<(), String> {
        let Err(err) = super::try_language("markdown") else {
            return Err("markdown should not be registered when lang-markdown is disabled".into());
        };
        assert!(err.contains("unknown language key"));
        Ok(())
    }

    /// Optional medium grammars stay out of lite builds.
    #[test]
    #[cfg(all(feature = "medium-grammars", not(feature = "lang-lua")))]
    fn lua_is_not_registered_without_its_lang_feature() -> Result<(), String> {
        let Err(err) = super::try_language("lua") else {
            return Err("lua should not be registered without lang-lua".into());
        };
        assert!(err.contains("unknown language key"));
        Ok(())
    }
}
