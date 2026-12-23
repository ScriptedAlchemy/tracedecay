//! Tree-sitter grammar provider.
//!
//! Grammars are registered from the enabled `lang-*` / bundle features only.
//! Calling a bundle's `all_languages()` would keep every native parse table in
//! the final link; selective registration lets the linker drop unused ones.

use std::collections::HashMap;
use std::sync::LazyLock;
use tree_sitter::{Language, Parser, Tree};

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

/// Cached map of language key -> `Language` built once from the enabled grammar tiers.
static LANGUAGES: LazyLock<HashMap<&'static str, Language>> =
    LazyLock::new(|| crate::observe::measure_grammar_table_init(build_language_table));

fn build_language_table() -> HashMap<&'static str, Language> {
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

        languages.insert("python", tree_sitter_python::LANGUAGE.into());
        languages.insert("javascript", tree_sitter_javascript::LANGUAGE.into());
        languages.insert(
            "typescript",
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        );
        languages.insert("tsx", tree_sitter_typescript::LANGUAGE_TSX.into());
        languages.insert("go", tree_sitter_go::LANGUAGE.into());
        languages.insert("java", tree_sitter_java::LANGUAGE.into());
        languages.insert("c", tree_sitter_c::LANGUAGE.into());
        languages.insert("cpp", tree_sitter_cpp::LANGUAGE.into());
        languages.insert("c_sharp", tree_sitter_c_sharp::LANGUAGE.into());
        languages.insert("swift", tree_sitter_swift::LANGUAGE.into());
        languages.insert("scala", tree_sitter_scala::LANGUAGE.into());
    }

    #[cfg(feature = "medium-grammars")]
    languages.insert("kotlin", arborium_kotlin::language().into());

    if has_grammar_bundle() {
        languages.insert("rust", rust_grammar::LANGUAGE.into());
    }

    #[cfg(feature = "lang-bash")]
    languages.insert(
        "bash",
        tracedecay_medium_treesitters::languages::tree_sitter_bash::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-dart")]
    languages.insert(
        "dart",
        tracedecay_medium_treesitters::languages::tree_sitter_dart_orchard::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-php")]
    languages.insert(
        "php",
        tracedecay_medium_treesitters::languages::tree_sitter_php::LANGUAGE_PHP.into(),
    );
    #[cfg(feature = "lang-ruby")]
    languages.insert(
        "ruby",
        tracedecay_medium_treesitters::languages::tree_sitter_ruby::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-lua")]
    languages.insert(
        "lua",
        tracedecay_medium_treesitters::languages::tree_sitter_lua::LANGUAGE.into(),
    );

    #[cfg(feature = "lang-pascal")]
    languages.insert(
        "pascal",
        tracedecay_large_treesitters::languages::tree_sitter_pascal::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-protobuf")]
    languages.insert(
        "protobuf",
        tracedecay_large_treesitters::protobuf::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-powershell")]
    languages.insert(
        "powershell",
        tracedecay_large_treesitters::languages::tree_sitter_powershell::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-nix")]
    languages.insert(
        "nix",
        tracedecay_large_treesitters::languages::tree_sitter_nix::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-vbnet")]
    languages.insert(
        "vbnet",
        tracedecay_large_treesitters::languages::tree_sitter_vb_dotnet::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-zig")]
    languages.insert(
        "zig",
        tracedecay_large_treesitters::languages::tree_sitter_zig::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-objc")]
    languages.insert(
        "objc",
        tracedecay_large_treesitters::languages::tree_sitter_objc::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-perl")]
    languages.insert(
        "perl",
        tracedecay_large_treesitters::languages::tree_sitter_perl::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-batch")]
    languages.insert(
        "batch",
        tracedecay_large_treesitters::languages::tree_sitter_batch::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-fortran")]
    languages.insert(
        "fortran",
        tracedecay_large_treesitters::languages::tree_sitter_fortran::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-cobol")]
    languages.insert(
        "cobol",
        tracedecay_large_treesitters::cobol::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-msbasic2")]
    languages.insert(
        "msbasic2",
        tracedecay_large_treesitters::languages::tree_sitter_msbasic2::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-gwbasic")]
    languages.insert(
        "gwbasic",
        tracedecay_large_treesitters::languages::tree_sitter_gwbasic::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-qbasic")]
    languages.insert(
        "qbasic",
        tracedecay_large_treesitters::languages::tree_sitter_qbasic::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-dockerfile")]
    languages.insert(
        "dockerfile",
        tracedecay_large_treesitters::dockerfile::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-glsl")]
    languages.insert(
        "glsl",
        tracedecay_large_treesitters::languages::tree_sitter_glsl::LANGUAGE_GLSL.into(),
    );
    #[cfg(feature = "lang-r")]
    languages.insert(
        "r",
        tracedecay_large_treesitters::languages::tree_sitter_r::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-sql")]
    languages.insert(
        "sql",
        tracedecay_large_treesitters::languages::tree_sitter_sequel::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-julia")]
    languages.insert(
        "julia",
        tracedecay_large_treesitters::languages::tree_sitter_julia::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-haskell")]
    languages.insert(
        "haskell",
        tracedecay_large_treesitters::languages::tree_sitter_haskell::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-ocaml")]
    languages.insert(
        "ocaml",
        tracedecay_large_treesitters::languages::tree_sitter_ocaml::LANGUAGE_OCAML.into(),
    );
    #[cfg(feature = "lang-clojure")]
    languages.insert(
        "clojure",
        tracedecay_large_treesitters::languages::tree_sitter_clojure_orchard::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-erlang")]
    languages.insert(
        "erlang",
        tracedecay_large_treesitters::languages::tree_sitter_erlang::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-elixir")]
    languages.insert(
        "elixir",
        tracedecay_large_treesitters::languages::tree_sitter_elixir::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-fsharp")]
    languages.insert(
        "fsharp",
        tracedecay_large_treesitters::languages::tree_sitter_fsharp::LANGUAGE_FSHARP.into(),
    );
    #[cfg(feature = "lang-quint")]
    languages.insert(
        "quint",
        tracedecay_large_treesitters::quint::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-toml")]
    languages.insert(
        "toml",
        tracedecay_large_treesitters::languages::tree_sitter_toml_ng::LANGUAGE.into(),
    );
    #[cfg(feature = "lang-lean")]
    languages.insert(
        "lean",
        tracedecay_large_treesitters::lean::language().into(),
    );

    #[cfg(feature = "lang-markdown")]
    languages.insert("markdown", markdown_grammar::LANGUAGE.into());

    #[cfg(feature = "lang-wgsl")]
    languages.insert("wgsl", wgsl_grammar::LANGUAGE.into());

    #[cfg(feature = "lang-json")]
    languages.insert("json", tree_sitter_json::LANGUAGE.into());

    // HLSL uses the newer LanguageFn API.
    #[cfg(feature = "lang-hlsl")]
    languages.insert("hlsl", tree_sitter_hlsl::LANGUAGE_HLSL.into());

    languages
}

/// Every distinct node-kind name of every registered grammar, as the grammar's
/// own `&'static str`, numbered. The numbers are process-local: clone token
/// streams hold them in memory and always write the name.
struct GrammarNodeKinds {
    ids: HashMap<&'static str, u32>,
    names: Vec<&'static str>,
}

static GRAMMAR_NODE_KINDS: LazyLock<GrammarNodeKinds> = LazyLock::new(|| {
    let mut kinds = GrammarNodeKinds {
        ids: HashMap::new(),
        names: Vec::new(),
    };
    for language in LANGUAGES.values() {
        for id in 0..u16::try_from(language.node_kind_count()).unwrap_or(u16::MAX) {
            let Some(name) = language.node_kind_for_id(id) else {
                continue;
            };
            let Ok(next) = u32::try_from(kinds.names.len()) else {
                break;
            };
            kinds.ids.entry(name).or_insert_with(|| {
                kinds.names.push(name);
                next
            });
        }
    }
    kinds
});

/// The number of the grammar node kind named `name`, when some registered
/// grammar declares one.
pub(crate) fn grammar_kind_id(name: &str) -> Option<u32> {
    GRAMMAR_NODE_KINDS.ids.get(name).copied()
}

/// The grammar's static name for kind number `id`.
pub(crate) fn grammar_kind_name(id: u32) -> Option<&'static str> {
    usize::try_from(id)
        .ok()
        .and_then(|id| GRAMMAR_NODE_KINDS.names.get(id))
        .copied()
}

/// Returns the `tree_sitter::Language` for the given extractor language key.
pub fn try_language(key: &str) -> Result<Language, String> {
    LANGUAGES
        .get(key)
        .cloned()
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
        let mut parser = Parser::new();
        let language = try_language(language_key).map_err(|error| {
            if label_lookup_error {
                format!("failed to load {grammar_label} grammar: {error}")
            } else {
                error
            }
        })?;
        parser
            .set_language(&language)
            .map_err(|e| format!("failed to load {grammar_label} grammar: {e}"))?;
        Ok::<_, String>(parser)
    })?;
    crate::observe::measure_parse_file(|| {
        let grammar = crate::incremental::recovery::Grammar::for_key(language_key);
        let fitted = crate::grammar_limits::fit(grammar, source);
        let source = fitted.as_ref().map_or(source, |fit| fit.text.as_str());
        let mut parse = |text: &str| {
            parser
                .parse(text, None)
                .ok_or_else(|| "tree-sitter parse returned None".to_string())
        };
        let tree = parse(source)?;
        let (tree, _) = grammar.retry(source, tree, &mut parse)?;
        crate::depth::limit(source, tree, parse).map(|(tree, _)| tree)
    })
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

    /// Grammar symbol names outside ASCII keep their exact UTF-8 spelling, so
    /// the node-kind table builds and round-trips them.
    #[test]
    #[cfg(all(feature = "lang-lean", feature = "lang-haskell"))]
    fn non_ascii_grammar_node_kinds_round_trip_as_utf8() {
        for name in ["\u{b7}", "\u{3bb}", "\u{2192}", "\u{2200}"] {
            let id = super::grammar_kind_id(name)
                .unwrap_or_else(|| panic!("grammar node kind {name:?} must be registered"));
            assert_eq!(super::grammar_kind_name(id), Some(name));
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
