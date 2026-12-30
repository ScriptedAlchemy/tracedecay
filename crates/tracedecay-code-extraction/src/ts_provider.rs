//! Tree-sitter grammar provider.
//!
//! Grammars are registered from the enabled `lang-*` / bundle features only.
//! Calling a bundle's `all_languages()` would keep every native parse table in
//! the final link; selective registration lets the linker drop unused ones.

use std::collections::HashMap;
use std::sync::LazyLock;
use tree_sitter::{Language, Tree};
use tree_sitter_language::LanguageFn;

use crate::incremental::{ParseError, ParseGrammar};

/// Patched Rust grammar.
pub mod rust_grammar {
    /// The Rust grammar with struct-pattern field attribute support, served by
    /// the git-pinned `tree-sitter-rust` fork in the workspace
    /// `[patch.crates-io]` table.
    pub use tree_sitter_rust::LANGUAGE;
}

// tree-sitter-wgsl 0.0.6 was built against tree-sitter 0.20, whose Language
// type is not assignment-compatible with 0.26. Re-declare the raw C symbol so
// we can construct a LanguageFn with the correct pointer type directly.
#[cfg(feature = "lang-wgsl")]
mod wgsl_grammar {
    use tree_sitter_language::LanguageFn;

    // Grammar compiled from vendor/tree-sitter-wgsl/src/ via build.rs.
    unsafe extern "C" {
        fn tree_sitter_wgsl() -> *const ();
    }
    pub const LANGUAGE: LanguageFn = unsafe { LanguageFn::from_raw(tree_sitter_wgsl) };
}

/// Markdown block and inline grammars. `tree-sitter-md` carries the same
/// generated parser/scanner sources the large bundle vendors, so every tier
/// parses Markdown identically without `lite` linking that bundle.
#[cfg(feature = "lang-markdown")]
pub(crate) mod markdown_grammar {
    pub use tree_sitter_md::{INLINE_LANGUAGE, LANGUAGE};
}

/// Native grammar entry points from the enabled language tiers. Each one is
/// named by its own feature, so an optional grammar in a linked bundle stays
/// out of the binary until its language is on.
static GRAMMARS: LazyLock<HashMap<&'static str, LanguageFn>> =
    LazyLock::new(|| crate::observe::measure_grammar_table_init(build_grammar_table));

fn build_grammar_table() -> HashMap<&'static str, LanguageFn> {
    #[cfg(feature = "large-grammars")]
    use tracedecay_large_treesitters::languages as large;
    #[cfg(feature = "medium-grammars")]
    use tracedecay_medium_treesitters::languages as medium;

    HashMap::from([
        #[cfg(feature = "medium-grammars")]
        ("python", medium::tree_sitter_python::LANGUAGE),
        #[cfg(feature = "medium-grammars")]
        ("javascript", medium::tree_sitter_javascript::LANGUAGE),
        #[cfg(feature = "medium-grammars")]
        (
            "typescript",
            medium::tree_sitter_typescript::LANGUAGE_TYPESCRIPT,
        ),
        #[cfg(feature = "medium-grammars")]
        ("tsx", medium::tree_sitter_typescript::LANGUAGE_TSX),
        #[cfg(feature = "medium-grammars")]
        ("go", medium::tree_sitter_go::LANGUAGE),
        #[cfg(feature = "medium-grammars")]
        ("java", medium::tree_sitter_java::LANGUAGE),
        #[cfg(feature = "medium-grammars")]
        ("c", medium::tree_sitter_c::LANGUAGE),
        #[cfg(feature = "medium-grammars")]
        ("cpp", medium::tree_sitter_cpp::LANGUAGE),
        #[cfg(feature = "medium-grammars")]
        ("c_sharp", medium::tree_sitter_c_sharp::LANGUAGE),
        #[cfg(feature = "medium-grammars")]
        ("swift", medium::tree_sitter_swift::LANGUAGE),
        #[cfg(feature = "medium-grammars")]
        ("scala", medium::tree_sitter_scala::LANGUAGE),
        #[cfg(feature = "medium-grammars")]
        ("kotlin", arborium_kotlin::language()),
        #[cfg(any(feature = "medium-grammars", feature = "large-grammars"))]
        ("rust", rust_grammar::LANGUAGE),
        #[cfg(feature = "lang-bash")]
        ("bash", medium::tree_sitter_bash::LANGUAGE),
        #[cfg(feature = "lang-dart")]
        ("dart", medium::tree_sitter_dart_orchard::LANGUAGE),
        #[cfg(feature = "lang-php")]
        ("php", medium::tree_sitter_php::LANGUAGE_PHP),
        #[cfg(feature = "lang-ruby")]
        ("ruby", medium::tree_sitter_ruby::LANGUAGE),
        #[cfg(feature = "lang-lua")]
        ("lua", medium::tree_sitter_lua::LANGUAGE),
        #[cfg(feature = "lang-pascal")]
        ("pascal", large::tree_sitter_pascal::LANGUAGE),
        #[cfg(feature = "lang-protobuf")]
        ("protobuf", tracedecay_large_treesitters::protobuf::LANGUAGE),
        #[cfg(feature = "lang-powershell")]
        ("powershell", large::tree_sitter_powershell::LANGUAGE),
        #[cfg(feature = "lang-nix")]
        ("nix", large::tree_sitter_nix::LANGUAGE),
        #[cfg(feature = "lang-vbnet")]
        ("vbnet", large::tree_sitter_vb_dotnet::LANGUAGE),
        #[cfg(feature = "lang-zig")]
        ("zig", large::tree_sitter_zig::LANGUAGE),
        #[cfg(feature = "lang-objc")]
        ("objc", large::tree_sitter_objc::LANGUAGE),
        #[cfg(feature = "lang-perl")]
        ("perl", large::tree_sitter_perl::LANGUAGE),
        #[cfg(feature = "lang-batch")]
        ("batch", large::tree_sitter_batch::LANGUAGE),
        #[cfg(feature = "lang-fortran")]
        ("fortran", large::tree_sitter_fortran::LANGUAGE),
        #[cfg(feature = "lang-cobol")]
        ("cobol", tracedecay_large_treesitters::cobol::LANGUAGE),
        #[cfg(feature = "lang-msbasic2")]
        ("msbasic2", large::tree_sitter_msbasic2::LANGUAGE),
        #[cfg(feature = "lang-gwbasic")]
        ("gwbasic", large::tree_sitter_gwbasic::LANGUAGE),
        #[cfg(feature = "lang-qbasic")]
        ("qbasic", large::tree_sitter_qbasic::LANGUAGE),
        #[cfg(feature = "lang-dockerfile")]
        (
            "dockerfile",
            tracedecay_large_treesitters::dockerfile::LANGUAGE,
        ),
        #[cfg(feature = "lang-glsl")]
        ("glsl", large::tree_sitter_glsl::LANGUAGE_GLSL),
        #[cfg(feature = "lang-r")]
        ("r", large::tree_sitter_r::LANGUAGE),
        #[cfg(feature = "lang-sql")]
        ("sql", large::tree_sitter_sequel::LANGUAGE),
        #[cfg(feature = "lang-julia")]
        ("julia", large::tree_sitter_julia::LANGUAGE),
        #[cfg(feature = "lang-haskell")]
        ("haskell", large::tree_sitter_haskell::LANGUAGE),
        #[cfg(feature = "lang-ocaml")]
        ("ocaml", large::tree_sitter_ocaml::LANGUAGE_OCAML),
        #[cfg(feature = "lang-clojure")]
        ("clojure", large::tree_sitter_clojure_orchard::LANGUAGE),
        #[cfg(feature = "lang-erlang")]
        ("erlang", large::tree_sitter_erlang::LANGUAGE),
        #[cfg(feature = "lang-elixir")]
        ("elixir", large::tree_sitter_elixir::LANGUAGE),
        #[cfg(feature = "lang-fsharp")]
        ("fsharp", large::tree_sitter_fsharp::LANGUAGE_FSHARP),
        #[cfg(feature = "lang-quint")]
        ("quint", tracedecay_large_treesitters::quint::LANGUAGE),
        #[cfg(feature = "lang-toml")]
        ("toml", large::tree_sitter_toml_ng::LANGUAGE),
        #[cfg(feature = "lang-lean")]
        ("lean", tracedecay_large_treesitters::lean::language()),
        #[cfg(feature = "lang-markdown")]
        ("markdown", markdown_grammar::LANGUAGE),
        #[cfg(feature = "lang-wgsl")]
        ("wgsl", wgsl_grammar::LANGUAGE),
        #[cfg(feature = "lang-json")]
        ("json", tree_sitter_json::LANGUAGE),
        #[cfg(feature = "lang-hlsl")]
        ("hlsl", tree_sitter_hlsl::LANGUAGE_HLSL),
    ])
}

unsafe extern "C" {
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

/// The grammar that parses `path` as the named language. A refusal is an
/// empty key, which every lookup reports as an unknown language.
pub(crate) fn grammar_key(language: &str, path: &str) -> String {
    let mut key = vec![0; MAX_RENAMED_KEY.max(language.len()).max(path.len())];
    // SAFETY: the inputs and the exclusive output are disjoint and borrowed
    // only for this call.
    let len = unsafe {
        td_parser_grammar(
            language.as_ptr(),
            language.len(),
            path.as_ptr(),
            path.len(),
            key.as_mut_ptr(),
            key.len(),
        )
    };
    key.truncate(len as usize);
    String::from_utf8(key).unwrap_or_default()
}

/// Returns the `tree_sitter::Language` for the given extractor language key.
pub fn try_language(key: &str) -> Result<Language, String> {
    try_grammar(key).map(Language::new)
}

pub(crate) fn try_grammar(key: &str) -> Result<LanguageFn, String> {
    GRAMMARS
        .get(key)
        .copied()
        .ok_or_else(|| format!("ts_provider: unknown language key '{key}'"))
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

    /// A gateway language whose feature is off must not appear even when the
    /// large bundle dependency is linked for other languages.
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

    /// A build without the large bundle registers none of its grammars, so a
    /// `lite` build that only wants Markdown cannot reach them.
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

    /// Optional medium grammars stay out of lite builds that only enable the
    /// medium bundle for the always-on product languages.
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
