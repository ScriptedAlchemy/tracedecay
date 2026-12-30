//! Tree-sitter language extraction leaf for TraceDecay code indexing.
//!
//! This crate owns parser acquisition and language-specific extraction only.
//! Sanitized intake capabilities, generation authority, exact admission, and
//! publication remain in `tracedecay-code-index`.

use std::borrow::Cow;
use std::collections::HashMap;

mod item_extraction;
mod typescript_extractor;

pub(crate) mod common;
pub mod complexity;
pub mod depth;
mod extraction_artifact;
mod grammar_limits;
pub mod incremental;
pub mod name_sites;
pub(crate) mod observe;
pub mod parsed_extraction;
pub mod syntax;
#[cfg(test)]
mod traversal_tests;
pub mod ts_provider;

#[cfg(feature = "lang-markdown")]
mod markdown_extractor;

pub use extraction_artifact::{
    CallableArityV1, ExtractedCallableArityV1, ExtractedGoMethodSetRowV1,
    ExtractedImportEvidenceV1, ExtractedSchemaEvidenceV1, ExtractedSchemaFactV1,
    ExtractedTypeScriptTypeRowV1, ExtractionArtifactV1, GoMethodSetRowV1, GoMethodSignatureV1,
    GoTypeTokenV1, GoTypeV1, ImportModuleKindV1, ImportNamespaceV1, ImportReexportScopeV1,
    SchemaEvidenceIssueV1, SchemaEvidenceLanguageV1, SchemaEvidenceStatusV1, SqlSchemaActionV1,
    SqlSchemaObjectKindV1, TypeScriptReceiverV1, TypeScriptTypeRowV1, import_module_kind,
};
pub use typescript_extractor::is_test_framework_call_signature;

macro_rules! extractors {
    (
        always { $($module:ident::$extractor:ident,)* }
        gated { $($feature:tt => $gated_module:ident::$gated:ident,)* }
    ) => {
        $(pub use $module::$extractor;)*
        $(#[cfg(feature = $feature)] pub use $gated_module::$gated;)*

        /// Every extractor in this build. The first to claim an extension reads it.
        static EXTRACTORS: &[&dyn LanguageExtractor] = &[
            $(&$extractor,)*
            $(#[cfg(feature = $feature)] &$gated,)*
        ];
    };
}

extractors! {
    always {
        item_extraction::RustExtractor,
        item_extraction::GoExtractor,
        item_extraction::JavaExtractor,
        item_extraction::ScalaExtractor,
        typescript_extractor::TypeScriptExtractor,
        item_extraction::PythonExtractor,
        item_extraction::CExtractor,
        item_extraction::CppExtractor,
        item_extraction::CSharpExtractor,
        item_extraction::KotlinExtractor,
        item_extraction::SwiftExtractor,
        typescript_extractor::SvelteExtractor,
        typescript_extractor::AstroExtractor,
    }
    gated {
        "lang-dart" => item_extraction::DartExtractor,
        "lang-pascal" => item_extraction::PascalExtractor,
        "lang-php" => item_extraction::PhpExtractor,
        "lang-ruby" => item_extraction::RubyExtractor,
        "lang-bash" => item_extraction::BashExtractor,
        "lang-protobuf" => item_extraction::ProtoExtractor,
        "lang-powershell" => item_extraction::PowerShellExtractor,
        "lang-nix" => item_extraction::NixExtractor,
        "lang-vbnet" => item_extraction::VbNetExtractor,
        "lang-lua" => item_extraction::LuaExtractor,
        "lang-zig" => item_extraction::ZigExtractor,
        "lang-objc" => item_extraction::ObjcExtractor,
        "lang-perl" => item_extraction::PerlExtractor,
        "lang-batch" => item_extraction::BatchExtractor,
        "lang-fortran" => item_extraction::FortranExtractor,
        "lang-cobol" => item_extraction::CobolExtractor,
        "lang-msbasic2" => item_extraction::MsBasic2Extractor,
        "lang-gwbasic" => item_extraction::GwBasicExtractor,
        "lang-qbasic" => item_extraction::QBasicExtractor,
        "lang-qbasic" => item_extraction::QuickBasicExtractor,
        "lang-quint" => item_extraction::QuintExtractor,
        "lang-dockerfile" => item_extraction::DockerfileExtractor,
        "lang-glsl" => item_extraction::GlslExtractor,
        "lang-wgsl" => item_extraction::WgslExtractor,
        "lang-hlsl" => item_extraction::HlslExtractor,
        "lang-metal" => item_extraction::MetalExtractor,
        "lang-markdown" => markdown_extractor::MarkdownExtractor,
        "lang-json" => item_extraction::JsonExtractor,
        "lang-r" => item_extraction::RExtractor,
        "lang-sql" => item_extraction::SqlExtractor,
        "lang-julia" => item_extraction::JuliaExtractor,
        "lang-haskell" => item_extraction::HaskellExtractor,
        "lang-ocaml" => item_extraction::OcamlExtractor,
        "lang-clojure" => item_extraction::ClojureExtractor,
        "lang-erlang" => item_extraction::ErlangExtractor,
        "lang-elixir" => item_extraction::ElixirExtractor,
        "lang-fsharp" => item_extraction::FSharpExtractor,
        "lang-lean" => item_extraction::LeanExtractor,
        "lang-toml" => item_extraction::TomlExtractor,
    }
}

use crate::types::ExtractionResult;
use incremental::ParseError;
use parsed_extraction::{ParsedExtractionArtifactV1, ParsedExtractionScope};
use std::time::Instant;
use tracedecay_domain::code_intelligence as types;
use tree_sitter::Tree;

/// Trait for language-specific source code extractors.
///
/// Each implementation handles a single programming language,
/// using tree-sitter to parse source and emit graph nodes and edges.
pub trait LanguageExtractor: Send + Sync {
    /// File extensions this extractor handles (without leading dot).
    fn extensions(&self) -> &[&str];

    /// Human-readable language name.
    fn language_name(&self) -> &str;

    /// Whether this extractor indexes configuration documents: manifest and
    /// settings keys that resolvers read, not executable code that calls or
    /// is called.
    fn indexes_configuration(&self) -> bool {
        matches!(self.language_name(), "JSON" | "TOML")
    }

    /// Grammar key used by the shared retained parser for this path.
    fn retained_grammar_key(&self, file_path: &str) -> String {
        ts_provider::grammar_key(self.language_name(), file_path)
    }

    /// Source presented to the retained grammar. Composite adapters may mask
    /// non-code bytes, but must preserve exact byte length and newline offsets
    /// so InputEdit and source positions remain authoritative. A refusal is
    /// the document's parse error.
    fn prepare_parse_source<'a>(&self, source: &'a str) -> Result<Cow<'a, str>, ParseError> {
        Ok(Cow::Borrowed(source))
    }

    /// Extract from a retained tree together with the text before any
    /// position-preserving grammar repair (the [`LanguageExtractor::prepare_parse_source`] output the
    /// retained document already holds). This is the one required entry
    /// point: implementations traverse only the requested complete top-level
    /// regions or report a reset. Embedded grammars may parse subranges.
    ///
    /// `parsed_source` is byte-identical to `source` for plain grammars;
    /// composite adapters receive their own mask back and must not re-mask.
    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        parsed_source: &str,
        tree: &Tree,
        scope: ParsedExtractionScope<'_>,
    ) -> ParsedExtractionArtifactV1;

    /// Extract declarations for callers that do not need full graph evidence.
    fn extract_declarations(&self, file_path: &str, source: &str) -> ExtractionArtifactV1 {
        self.extract_artifact(file_path, source)
    }

    /// Parse `source` with this extractor's own grammar and extract the whole
    /// document. Source that cannot be prepared or parsed yields an artifact
    /// carrying only that error.
    fn extract_artifact(&self, file_path: &str, source: &str) -> ExtractionArtifactV1 {
        crate::observe::measure_extract_file(|| {
            let started = Instant::now();
            let prepared = self.prepare_parse_source(source);
            let parsed = prepared
                .map_err(|error| error.to_string())
                .and_then(|text| {
                    let tree = match self.language_name() {
                        "TypeScript" | "Astro" | "Svelte" => {
                            TypeScriptExtractor::parse_source(&text, file_path)
                        }
                        language => ts_provider::parse_extractor_source(
                            &self.retained_grammar_key(file_path),
                            language,
                            &text,
                        ),
                    }?;
                    Ok((text, tree))
                });
            match parsed {
                Ok((parsed_source, tree)) => {
                    self.extract_parsed_artifact_prepared(
                        file_path,
                        source,
                        &parsed_source,
                        &tree,
                        ParsedExtractionScope::FullDocument,
                    )
                    .artifact
                }
                Err(error) => ExtractionArtifactV1::from_result(ExtractionResult {
                    nodes: Vec::new(),
                    edges: Vec::new(),
                    unresolved_refs: Vec::new(),
                    errors: vec![error],
                    duration_ms: started.elapsed().as_millis() as u64,
                }),
            }
        })
    }
}

/// Finds the extractor for a file by its extension.
pub struct LanguageRegistry {
    by_extension: HashMap<&'static str, &'static dyn LanguageExtractor>,
}

/// Required by `clippy::new_without_default` because `new` takes no arguments.
impl Default for LanguageRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl LanguageRegistry {
    /// Creates a registry of every extractor in this build.
    pub fn new() -> Self {
        let mut by_extension = HashMap::new();
        for &extractor in EXTRACTORS {
            for &extension in extractor.extensions() {
                by_extension.entry(extension).or_insert(extractor);
            }
        }
        Self { by_extension }
    }

    /// Returns the extractor for a file path based on its extension.
    pub fn extractor_for_file(&self, path: &str) -> Option<&dyn LanguageExtractor> {
        let extension = path.rsplit('.').next()?;
        self.by_extension.get(extension).copied()
    }

    /// Returns all supported file extensions across all extractors.
    pub fn supported_extensions(&self) -> Vec<&str> {
        EXTRACTORS
            .iter()
            .flat_map(|extractor| extractor.extensions().iter().copied())
            .collect()
    }
}
