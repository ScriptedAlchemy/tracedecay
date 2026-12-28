//! Tree-sitter grammar provider.
//!
//! Grammars are registered from the enabled `lang-*` / bundle features only.
//! Calling a bundle's `all_languages()` would keep every native parse table in
//! the final link; selective registration lets the linker drop unused ones.

use std::collections::HashMap;
use std::sync::LazyLock;
use thiserror::Error;
use tree_sitter::ffi::TSParser;
use tree_sitter::{
    LANGUAGE_VERSION, Language, LanguageError, MIN_COMPATIBLE_LANGUAGE_VERSION, Parser, Tree,
};
use tree_sitter_language::LanguageFn;

unsafe extern "C" {
    fn td_set_grammar(
        parser: *mut TSParser,
        entry: u64,
        min: u32,
        max: u32,
        rejected_version: *mut u32,
        rejected_version_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Debug, Error)]
pub(crate) enum GrammarSetupError {
    #[error(transparent)]
    Language(#[from] LanguageError),
    #[error("Blood grammar setup trapped ({0})")]
    Trap(i32),
    #[error("Tree-sitter refused grammar installation")]
    Refused,
    #[error("invalid Blood grammar setup status ({0})")]
    InvalidStatus(u32),
}

pub(crate) fn configured_parser(language: LanguageFn) -> Result<Parser, GrammarSetupError> {
    let parser = Parser::new().into_raw();
    let mut rejected_version = [0];
    // SAFETY: the entry point returns the static grammar from the linked
    // provider. Blood borrows the parser and the one-element output only
    // during this call. Reclaim the parser even when installation fails.
    let (status, trap, parser) = unsafe {
        let status = td_set_grammar(
            parser,
            language.into_raw() as *const () as u64,
            MIN_COMPATIBLE_LANGUAGE_VERSION as u32,
            LANGUAGE_VERSION as u32,
            rejected_version.as_mut_ptr(),
            rejected_version.len(),
        );
        (status, blood_last_trap_code(), Parser::from_raw(parser))
    };
    if trap != 0 {
        return Err(GrammarSetupError::Trap(trap));
    }
    match status {
        1 => Ok(parser),
        2 => Err(LanguageError::Version(rejected_version[0] as usize).into()),
        3 => Err(LanguageError::NotParseable.into()),
        4 => Err(GrammarSetupError::Refused),
        _ => Err(GrammarSetupError::InvalidStatus(status)),
    }
}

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

/// Whether any grammar bundle is linked; the patched Rust grammar is
/// registered alongside the bundles, never on its own.
fn has_grammar_bundle() -> bool {
    cfg!(any(feature = "medium-grammars", feature = "large-grammars"))
}

/// Native grammar entry points from the enabled language tiers.
static GRAMMARS: LazyLock<HashMap<&'static str, LanguageFn>> =
    LazyLock::new(|| crate::observe::measure_grammar_table_init(build_grammar_table));

fn build_grammar_table() -> HashMap<&'static str, LanguageFn> {
    let mut languages = HashMap::new();

    // Always-on product languages when the medium bundle is linked (lite tier).
    // Registered individually so optional medium grammars (lua, php, …) are not
    // pulled into the binary unless their `lang-*` feature is on.
    #[cfg(feature = "medium-grammars")]
    {
        use tracedecay_medium_treesitters::languages::{
            tree_sitter_c, tree_sitter_c_sharp, tree_sitter_cpp, tree_sitter_go, tree_sitter_java,
            tree_sitter_javascript, tree_sitter_python, tree_sitter_scala, tree_sitter_swift,
            tree_sitter_typescript,
        };

        languages.insert("python", tree_sitter_python::LANGUAGE);
        languages.insert("javascript", tree_sitter_javascript::LANGUAGE);
        languages.insert("typescript", tree_sitter_typescript::LANGUAGE_TYPESCRIPT);
        languages.insert("tsx", tree_sitter_typescript::LANGUAGE_TSX);
        languages.insert("go", tree_sitter_go::LANGUAGE);
        languages.insert("java", tree_sitter_java::LANGUAGE);
        languages.insert("c", tree_sitter_c::LANGUAGE);
        languages.insert("cpp", tree_sitter_cpp::LANGUAGE);
        languages.insert("c_sharp", tree_sitter_c_sharp::LANGUAGE);
        languages.insert("swift", tree_sitter_swift::LANGUAGE);
        languages.insert("scala", tree_sitter_scala::LANGUAGE);
    }

    #[cfg(feature = "medium-grammars")]
    languages.insert("kotlin", arborium_kotlin::language());

    if has_grammar_bundle() {
        languages.insert("rust", rust_grammar::LANGUAGE);
    }

    #[cfg(feature = "lang-bash")]
    languages.insert(
        "bash",
        tracedecay_medium_treesitters::languages::tree_sitter_bash::LANGUAGE,
    );
    #[cfg(feature = "lang-dart")]
    languages.insert(
        "dart",
        tracedecay_medium_treesitters::languages::tree_sitter_dart_orchard::LANGUAGE,
    );
    #[cfg(feature = "lang-php")]
    languages.insert(
        "php",
        tracedecay_medium_treesitters::languages::tree_sitter_php::LANGUAGE_PHP,
    );
    #[cfg(feature = "lang-ruby")]
    languages.insert(
        "ruby",
        tracedecay_medium_treesitters::languages::tree_sitter_ruby::LANGUAGE,
    );
    #[cfg(feature = "lang-lua")]
    languages.insert(
        "lua",
        tracedecay_medium_treesitters::languages::tree_sitter_lua::LANGUAGE,
    );

    #[cfg(feature = "lang-pascal")]
    languages.insert(
        "pascal",
        tracedecay_large_treesitters::languages::tree_sitter_pascal::LANGUAGE,
    );
    #[cfg(feature = "lang-protobuf")]
    languages.insert("protobuf", tracedecay_large_treesitters::protobuf::LANGUAGE);
    #[cfg(feature = "lang-powershell")]
    languages.insert(
        "powershell",
        tracedecay_large_treesitters::languages::tree_sitter_powershell::LANGUAGE,
    );
    #[cfg(feature = "lang-nix")]
    languages.insert(
        "nix",
        tracedecay_large_treesitters::languages::tree_sitter_nix::LANGUAGE,
    );
    #[cfg(feature = "lang-vbnet")]
    languages.insert(
        "vbnet",
        tracedecay_large_treesitters::languages::tree_sitter_vb_dotnet::LANGUAGE,
    );
    #[cfg(feature = "lang-zig")]
    languages.insert(
        "zig",
        tracedecay_large_treesitters::languages::tree_sitter_zig::LANGUAGE,
    );
    #[cfg(feature = "lang-objc")]
    languages.insert(
        "objc",
        tracedecay_large_treesitters::languages::tree_sitter_objc::LANGUAGE,
    );
    #[cfg(feature = "lang-perl")]
    languages.insert(
        "perl",
        tracedecay_large_treesitters::languages::tree_sitter_perl::LANGUAGE,
    );
    #[cfg(feature = "lang-batch")]
    languages.insert(
        "batch",
        tracedecay_large_treesitters::languages::tree_sitter_batch::LANGUAGE,
    );
    #[cfg(feature = "lang-fortran")]
    languages.insert(
        "fortran",
        tracedecay_large_treesitters::languages::tree_sitter_fortran::LANGUAGE,
    );
    #[cfg(feature = "lang-cobol")]
    languages.insert("cobol", tracedecay_large_treesitters::cobol::LANGUAGE);
    #[cfg(feature = "lang-msbasic2")]
    languages.insert(
        "msbasic2",
        tracedecay_large_treesitters::languages::tree_sitter_msbasic2::LANGUAGE,
    );
    #[cfg(feature = "lang-gwbasic")]
    languages.insert(
        "gwbasic",
        tracedecay_large_treesitters::languages::tree_sitter_gwbasic::LANGUAGE,
    );
    #[cfg(feature = "lang-qbasic")]
    languages.insert(
        "qbasic",
        tracedecay_large_treesitters::languages::tree_sitter_qbasic::LANGUAGE,
    );
    #[cfg(feature = "lang-dockerfile")]
    languages.insert(
        "dockerfile",
        tracedecay_large_treesitters::dockerfile::LANGUAGE,
    );
    #[cfg(feature = "lang-glsl")]
    languages.insert(
        "glsl",
        tracedecay_large_treesitters::languages::tree_sitter_glsl::LANGUAGE_GLSL,
    );
    #[cfg(feature = "lang-r")]
    languages.insert(
        "r",
        tracedecay_large_treesitters::languages::tree_sitter_r::LANGUAGE,
    );
    #[cfg(feature = "lang-sql")]
    languages.insert(
        "sql",
        tracedecay_large_treesitters::languages::tree_sitter_sequel::LANGUAGE,
    );
    #[cfg(feature = "lang-julia")]
    languages.insert(
        "julia",
        tracedecay_large_treesitters::languages::tree_sitter_julia::LANGUAGE,
    );
    #[cfg(feature = "lang-haskell")]
    languages.insert(
        "haskell",
        tracedecay_large_treesitters::languages::tree_sitter_haskell::LANGUAGE,
    );
    #[cfg(feature = "lang-ocaml")]
    languages.insert(
        "ocaml",
        tracedecay_large_treesitters::languages::tree_sitter_ocaml::LANGUAGE_OCAML,
    );
    #[cfg(feature = "lang-clojure")]
    languages.insert(
        "clojure",
        tracedecay_large_treesitters::languages::tree_sitter_clojure_orchard::LANGUAGE,
    );
    #[cfg(feature = "lang-erlang")]
    languages.insert(
        "erlang",
        tracedecay_large_treesitters::languages::tree_sitter_erlang::LANGUAGE,
    );
    #[cfg(feature = "lang-elixir")]
    languages.insert(
        "elixir",
        tracedecay_large_treesitters::languages::tree_sitter_elixir::LANGUAGE,
    );
    #[cfg(feature = "lang-fsharp")]
    languages.insert(
        "fsharp",
        tracedecay_large_treesitters::languages::tree_sitter_fsharp::LANGUAGE_FSHARP,
    );
    #[cfg(feature = "lang-quint")]
    languages.insert("quint", tracedecay_large_treesitters::quint::LANGUAGE);
    #[cfg(feature = "lang-toml")]
    languages.insert(
        "toml",
        tracedecay_large_treesitters::languages::tree_sitter_toml_ng::LANGUAGE,
    );
    #[cfg(feature = "lang-lean")]
    languages.insert("lean", tracedecay_large_treesitters::lean::language());

    #[cfg(feature = "lang-markdown")]
    languages.insert("markdown", markdown_grammar::LANGUAGE);

    #[cfg(feature = "lang-wgsl")]
    languages.insert("wgsl", wgsl_grammar::LANGUAGE);

    #[cfg(feature = "lang-json")]
    languages.insert("json", tree_sitter_json::LANGUAGE);

    #[cfg(feature = "lang-hlsl")]
    languages.insert("hlsl", tree_sitter_hlsl::LANGUAGE_HLSL);

    languages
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
/// Language load and `set_language` are the `code_extraction.language` phase.
/// The tree-sitter parse itself is the existing `code_extraction.parse_file`
/// span. Callers keep their grammar-key and error-label strings so failure
/// text stays byte-identical.
pub fn parse_extractor_source(
    language_key: &str,
    grammar_label: &str,
    source: &str,
) -> Result<Tree, String> {
    parse_extractor_source_inner(language_key, grammar_label, source, false)
}

pub(crate) fn parse_extractor_source_with_labeled_lookup(
    language_key: &str,
    grammar_label: &str,
    source: &str,
) -> Result<Tree, String> {
    parse_extractor_source_inner(language_key, grammar_label, source, true)
}

fn parse_extractor_source_inner(
    language_key: &str,
    grammar_label: &str,
    source: &str,
    label_lookup_error: bool,
) -> Result<Tree, String> {
    let mut parser = crate::observe::measure_language(|| {
        let language = try_grammar(language_key).map_err(|error| {
            if label_lookup_error {
                format!("failed to load {grammar_label} grammar: {error}")
            } else {
                error
            }
        })?;
        configured_parser(language)
            .map_err(|e| format!("failed to load {grammar_label} grammar: {e}"))
    })?;
    crate::incremental::parse_fresh(&mut parser, language_key, source)
        .map_err(|error| error.to_string())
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
