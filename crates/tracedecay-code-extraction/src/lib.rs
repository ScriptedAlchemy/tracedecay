//! Tree-sitter language extraction leaf for TraceDecay code indexing.
//!
//! This crate owns parser acquisition and language-specific extraction only.
//! Sanitized intake capabilities, generation authority, exact admission, and
//! publication remain in `tracedecay-code-index`.

use std::borrow::Cow;
use std::collections::HashMap;

mod types;

// Lite. Always available (no cfg needed)
mod astro_extractor;
mod c_extractor;
mod clone_body;
mod cpp_extractor;
mod csharp_extractor;
mod go_extractor;
mod java_extractor;
mod kotlin_extractor;
mod python_extractor;
mod rust_extractor;
mod scala_extractor;
mod svelte_extractor;
mod swift_extractor;
mod typescript_extractor;

pub(crate) mod annotations;
#[cfg(any(feature = "lang-gwbasic", feature = "lang-msbasic2"))]
pub(crate) mod basic_common;
pub(crate) mod common;
pub mod complexity;
pub mod depth;
mod extraction_artifact;
mod grammar_limits;
pub mod incremental;
pub mod name_sites;
pub(crate) mod observe;
pub mod parsed_extraction;
pub mod source_mask;
pub mod syntax;
pub(crate) mod traversal;
pub mod ts_provider;

#[cfg(feature = "lang-bash")]
mod bash_extractor;

// Medium
#[cfg(feature = "lang-dart")]
mod dart_extractor;
#[cfg(feature = "lang-nix")]
mod nix_extractor;
#[cfg(feature = "lang-pascal")]
mod pascal_extractor;
#[cfg(feature = "lang-php")]
mod php_extractor;
#[cfg(feature = "lang-powershell")]
mod powershell_extractor;
#[cfg(feature = "lang-protobuf")]
mod proto_extractor;
#[cfg(feature = "lang-ruby")]
mod ruby_extractor;
#[cfg(feature = "lang-vbnet")]
mod vbnet_extractor;

// Full
#[cfg(feature = "lang-batch")]
mod batch_extractor;
#[cfg(feature = "lang-clojure")]
mod clojure_extractor;
#[cfg(feature = "lang-cobol")]
mod cobol_extractor;
#[cfg(feature = "lang-dockerfile")]
mod dockerfile_extractor;
#[cfg(feature = "lang-elixir")]
mod elixir_extractor;
#[cfg(feature = "lang-erlang")]
mod erlang_extractor;
#[cfg(feature = "lang-fortran")]
mod fortran_extractor;
#[cfg(feature = "lang-fsharp")]
mod fsharp_extractor;
#[cfg(feature = "lang-glsl")]
mod glsl_extractor;
#[cfg(feature = "lang-gwbasic")]
mod gwbasic_extractor;
#[cfg(feature = "lang-haskell")]
mod haskell_extractor;
#[cfg(feature = "lang-hlsl")]
mod hlsl_extractor;
#[cfg(feature = "lang-json")]
mod json_extractor;
#[cfg(feature = "lang-julia")]
mod julia_extractor;
#[cfg(feature = "lang-lean")]
mod lean_extractor;
#[cfg(feature = "lang-lua")]
mod lua_extractor;
#[cfg(feature = "lang-markdown")]
mod markdown_extractor;
#[cfg(feature = "lang-metal")]
mod metal_extractor;
#[cfg(feature = "lang-msbasic2")]
mod msbasic2_extractor;
#[cfg(feature = "lang-objc")]
mod objc_extractor;
#[cfg(feature = "lang-ocaml")]
mod ocaml_extractor;
#[cfg(feature = "lang-perl")]
mod perl_extractor;
#[cfg(feature = "lang-qbasic")]
pub(crate) mod qbasic_extractor;
#[cfg(feature = "lang-qbasic")]
mod quickbasic_extractor;
#[cfg(feature = "lang-quint")]
mod quint_extractor;
#[cfg(feature = "lang-r")]
mod r_extractor;
#[cfg(feature = "lang-sql")]
mod sql_extractor;
#[cfg(feature = "lang-toml")]
mod toml_extractor;
#[cfg(feature = "lang-wgsl")]
mod wgsl_extractor;
#[cfg(feature = "lang-zig")]
mod zig_extractor;

// Lite. Always available (no cfg needed)
pub use astro_extractor::AstroExtractor;
pub use c_extractor::CExtractor;
pub use clone_body::{
    CONSERVATIVE_CLONE_NORMALIZATION_REVISION_V1, CloneBodyEligibilityV1, CloneBodyRenameIssueV1,
    CloneBodyRenameStatusV1, CloneBodyTokenizationIssueV1, CloneBodyTokenizationStatusV1,
    CloneTokenIterV1, CloneTokenStreamErrorV1, CloneTokenStreamV1, ConservativeCloneTokenV1,
    ExtractedCloneBodyV1, MAX_AUTOMATIC_CLONE_BODY_BYTES_V1, MAX_AUTOMATIC_CLONE_BODY_TOKENS_V1,
    MIN_AUTOMATIC_CLONE_BODY_TOKENS_V1, RENAME_CLONE_NORMALIZATION_REVISION_V1,
};
pub use cpp_extractor::CppExtractor;
pub use csharp_extractor::CSharpExtractor;
pub use extraction_artifact::{
    CallableArityV1, ExtractedCallableArityV1, ExtractedGoMethodSetRowV1,
    ExtractedImportEvidenceV1, ExtractedSchemaEvidenceV1, ExtractedSchemaFactV1,
    ExtractedTypeScriptTypeRowV1, ExtractionArtifactV1, GoMethodSetRowV1, GoMethodSignatureV1,
    GoTypeTokenV1, GoTypeV1, ImportModuleKindV1, ImportNamespaceV1, ImportReexportScopeV1,
    SchemaEvidenceIssueV1, SchemaEvidenceLanguageV1, SchemaEvidenceStatusV1, SqlSchemaActionV1,
    SqlSchemaObjectKindV1, TypeScriptReceiverV1, TypeScriptTypeRowV1, import_module_kind,
};
pub use go_extractor::GoExtractor;
pub use java_extractor::JavaExtractor;
pub use kotlin_extractor::KotlinExtractor;
pub use python_extractor::PythonExtractor;
pub use rust_extractor::RustExtractor;
pub use scala_extractor::ScalaExtractor;
pub use svelte_extractor::SvelteExtractor;
pub use swift_extractor::SwiftExtractor;
pub use typescript_extractor::{
    TypeScriptExtractor, TypeScriptModuleReference, TypeScriptModuleReferenceKind,
    TypeScriptModuleReferences, TypeScriptModuleSpecifier, is_test_framework_call_signature,
};

// Medium
#[cfg(feature = "lang-bash")]
pub use bash_extractor::BashExtractor;
#[cfg(feature = "lang-dart")]
pub use dart_extractor::DartExtractor;
#[cfg(feature = "lang-nix")]
pub use nix_extractor::NixExtractor;
#[cfg(feature = "lang-pascal")]
pub use pascal_extractor::PascalExtractor;
#[cfg(feature = "lang-php")]
pub use php_extractor::PhpExtractor;
#[cfg(feature = "lang-powershell")]
pub use powershell_extractor::PowerShellExtractor;
#[cfg(feature = "lang-protobuf")]
pub use proto_extractor::ProtoExtractor;
#[cfg(feature = "lang-ruby")]
pub use ruby_extractor::RubyExtractor;
#[cfg(feature = "lang-vbnet")]
pub use vbnet_extractor::VbNetExtractor;

// Full
#[cfg(feature = "lang-batch")]
pub use batch_extractor::BatchExtractor;
#[cfg(feature = "lang-clojure")]
pub use clojure_extractor::ClojureExtractor;
#[cfg(feature = "lang-cobol")]
pub use cobol_extractor::CobolExtractor;
#[cfg(feature = "lang-dockerfile")]
pub use dockerfile_extractor::DockerfileExtractor;
#[cfg(feature = "lang-elixir")]
pub use elixir_extractor::ElixirExtractor;
#[cfg(feature = "lang-erlang")]
pub use erlang_extractor::ErlangExtractor;
#[cfg(feature = "lang-fortran")]
pub use fortran_extractor::FortranExtractor;
#[cfg(feature = "lang-fsharp")]
pub use fsharp_extractor::FSharpExtractor;
#[cfg(feature = "lang-glsl")]
pub use glsl_extractor::GlslExtractor;
#[cfg(feature = "lang-gwbasic")]
pub use gwbasic_extractor::GwBasicExtractor;
#[cfg(feature = "lang-haskell")]
pub use haskell_extractor::HaskellExtractor;
#[cfg(feature = "lang-hlsl")]
pub use hlsl_extractor::HlslExtractor;
#[cfg(feature = "lang-json")]
pub use json_extractor::JsonExtractor;
#[cfg(feature = "lang-julia")]
pub use julia_extractor::JuliaExtractor;
#[cfg(feature = "lang-lean")]
pub use lean_extractor::LeanExtractor;
#[cfg(feature = "lang-lua")]
pub use lua_extractor::LuaExtractor;
#[cfg(feature = "lang-markdown")]
pub use markdown_extractor::{HEADING_PATH_SEPARATOR, MarkdownExtractor};
#[cfg(feature = "lang-metal")]
pub use metal_extractor::MetalExtractor;
#[cfg(feature = "lang-msbasic2")]
pub use msbasic2_extractor::MsBasic2Extractor;
#[cfg(feature = "lang-objc")]
pub use objc_extractor::ObjcExtractor;
#[cfg(feature = "lang-ocaml")]
pub use ocaml_extractor::OcamlExtractor;
#[cfg(feature = "lang-perl")]
pub use perl_extractor::PerlExtractor;
#[cfg(feature = "lang-qbasic")]
pub use qbasic_extractor::QBasicExtractor;
#[cfg(feature = "lang-qbasic")]
pub use quickbasic_extractor::QuickBasicExtractor;
#[cfg(feature = "lang-quint")]
pub use quint_extractor::QuintExtractor;
#[cfg(feature = "lang-r")]
pub use r_extractor::RExtractor;
#[cfg(feature = "lang-sql")]
pub use sql_extractor::SqlExtractor;
#[cfg(feature = "lang-toml")]
pub use toml_extractor::TomlExtractor;
#[cfg(feature = "lang-wgsl")]
pub use wgsl_extractor::WgslExtractor;
#[cfg(feature = "lang-zig")]
pub use zig_extractor::ZigExtractor;

use crate::types::ExtractionResult;
use parsed_extraction::{ParsedExtractionArtifactV1, ParsedExtractionScope};
use std::time::Instant;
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
        match self.language_name() {
            "Astro" | "Svelte" => "typescript".to_owned(),
            "C#" => "c_sharp".to_owned(),
            "C++" | "Metal" => "cpp".to_owned(),
            "F#" => "fsharp".to_owned(),
            "GW-BASIC" => "gwbasic".to_owned(),
            "MS BASIC 2.0" => "msbasic2".to_owned(),
            "Objective-C" => "objc".to_owned(),
            "QuickBASIC" => "qbasic".to_owned(),
            "TypeScript" => TypeScriptExtractor::grammar_for_extension(
                file_path.rsplit('.').next().unwrap_or("ts"),
            )
            .0
            .to_owned(),
            "VB.NET" => "vbnet".to_owned(),
            language => language.to_ascii_lowercase(),
        }
    }

    /// Source presented to the retained grammar. Composite adapters may mask
    /// non-code bytes, but must preserve exact byte length and newline offsets
    /// so InputEdit and source positions remain authoritative.
    fn prepare_parse_source<'a>(&self, source: &'a str) -> Cow<'a, str> {
        Cow::Borrowed(source)
    }

    /// Extract graph and source-bound clone facts from one parser-owned tree.
    fn extract_parsed_artifact(
        &self,
        file_path: &str,
        source: &str,
        parsed_source: &str,
        tree: &Tree,
        scope: ParsedExtractionScope<'_>,
    ) -> ParsedExtractionArtifactV1 {
        self.extract_parsed_artifact_prepared(file_path, source, parsed_source, tree, scope)
            .with_conservative_clone_bodies(
                tree,
                parsed_source,
                &self.retained_grammar_key(file_path),
                file_path,
            )
    }

    /// Extract from a retained tree together with the text before any
    /// position-preserving grammar repair (the [`LanguageExtractor::prepare_parse_source`] output the
    /// retained document already holds). This is the one required entry
    /// point: implementations traverse only the requested complete top-level
    /// regions and never acquire a parser.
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

    /// Parse `source` with this extractor's own grammar and extract the whole
    /// document. A grammar that fails to load or parse yields an artifact
    /// carrying only that error.
    fn extract_artifact(&self, file_path: &str, source: &str) -> ExtractionArtifactV1 {
        self.extract_document(file_path, source, true)
    }

    /// The same graph facts without clone bodies, for a caller that only
    /// reads declarations.
    fn extract_declarations(&self, file_path: &str, source: &str) -> ExtractionArtifactV1 {
        self.extract_document(file_path, source, false)
    }

    #[doc(hidden)]
    fn extract_document(
        &self,
        file_path: &str,
        source: &str,
        clone_bodies: bool,
    ) -> ExtractionArtifactV1 {
        crate::observe::measure_extract_file(|| {
            let started = Instant::now();
            let parsed_source = self.prepare_parse_source(source);
            let parsed = match self.language_name() {
                "TypeScript" | "Astro" | "Svelte" => TypeScriptExtractor::parse_source(
                    &parsed_source,
                    file_path.rsplit('.').next().unwrap_or("ts"),
                ),
                language => ts_provider::parse_extractor_source(
                    &self.retained_grammar_key(file_path),
                    language,
                    &parsed_source,
                ),
            };
            match parsed {
                Ok(tree) => {
                    let extract = if clone_bodies {
                        Self::extract_parsed_artifact
                    } else {
                        Self::extract_parsed_artifact_prepared
                    };
                    extract(
                        self,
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

/// An extractor without the clone fingerprints of callable bodies, for a build
/// whose reader only follows the graph.
pub struct WithoutCloneBodies<'a>(pub &'a dyn LanguageExtractor);

impl LanguageExtractor for WithoutCloneBodies<'_> {
    fn extensions(&self) -> &[&str] {
        self.0.extensions()
    }

    fn language_name(&self) -> &str {
        self.0.language_name()
    }

    fn indexes_configuration(&self) -> bool {
        self.0.indexes_configuration()
    }

    fn retained_grammar_key(&self, file_path: &str) -> String {
        self.0.retained_grammar_key(file_path)
    }

    fn prepare_parse_source<'a>(&self, source: &'a str) -> Cow<'a, str> {
        self.0.prepare_parse_source(source)
    }

    fn extract_parsed_artifact(
        &self,
        file_path: &str,
        source: &str,
        parsed_source: &str,
        tree: &Tree,
        scope: ParsedExtractionScope<'_>,
    ) -> ParsedExtractionArtifactV1 {
        self.extract_parsed_artifact_prepared(file_path, source, parsed_source, tree, scope)
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        parsed_source: &str,
        tree: &Tree,
        scope: ParsedExtractionScope<'_>,
    ) -> ParsedExtractionArtifactV1 {
        self.0
            .extract_parsed_artifact_prepared(file_path, source, parsed_source, tree, scope)
    }

    fn extract_document(
        &self,
        file_path: &str,
        source: &str,
        _clone_bodies: bool,
    ) -> ExtractionArtifactV1 {
        self.0.extract_document(file_path, source, false)
    }
}

/// Registry of all available language extractors.
///
/// Dispatches to the correct extractor based on file extension.
pub struct LanguageRegistry {
    extractors: Vec<Box<dyn LanguageExtractor>>,
    /// Extension → index into `extractors`, built once so per-file lookup is
    /// one hash probe instead of a linear scan across every extractor.
    /// First-registered extractor wins, matching the previous scan order.
    by_extension: HashMap<String, usize>,
}

/// Required by `clippy::new_without_default` because `new` takes no arguments.
impl Default for LanguageRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl LanguageRegistry {
    /// Creates a new registry with all built-in language extractors.
    pub fn new() -> Self {
        #[allow(unused_mut)]
        let mut extractors: Vec<Box<dyn LanguageExtractor>> = vec![
            // Lite. Always available
            Box::new(RustExtractor),
            Box::new(GoExtractor),
            Box::new(JavaExtractor),
            Box::new(ScalaExtractor),
            Box::new(TypeScriptExtractor),
            Box::new(PythonExtractor),
            Box::new(CExtractor),
            Box::new(CppExtractor),
            Box::new(CSharpExtractor),
            Box::new(KotlinExtractor),
            Box::new(SwiftExtractor),
            Box::new(SvelteExtractor),
            Box::new(AstroExtractor),
        ];

        // Medium
        #[cfg(feature = "lang-dart")]
        extractors.push(Box::new(DartExtractor));
        #[cfg(feature = "lang-pascal")]
        extractors.push(Box::new(PascalExtractor));
        #[cfg(feature = "lang-php")]
        extractors.push(Box::new(PhpExtractor));
        #[cfg(feature = "lang-ruby")]
        extractors.push(Box::new(RubyExtractor));
        #[cfg(feature = "lang-bash")]
        extractors.push(Box::new(BashExtractor));
        #[cfg(feature = "lang-protobuf")]
        extractors.push(Box::new(ProtoExtractor));
        #[cfg(feature = "lang-powershell")]
        extractors.push(Box::new(PowerShellExtractor));
        #[cfg(feature = "lang-nix")]
        extractors.push(Box::new(NixExtractor));
        #[cfg(feature = "lang-vbnet")]
        extractors.push(Box::new(VbNetExtractor));

        // Full
        #[cfg(feature = "lang-lua")]
        extractors.push(Box::new(LuaExtractor));
        #[cfg(feature = "lang-zig")]
        extractors.push(Box::new(ZigExtractor));
        #[cfg(feature = "lang-objc")]
        extractors.push(Box::new(ObjcExtractor));
        #[cfg(feature = "lang-perl")]
        extractors.push(Box::new(PerlExtractor));
        #[cfg(feature = "lang-batch")]
        extractors.push(Box::new(BatchExtractor));
        #[cfg(feature = "lang-fortran")]
        extractors.push(Box::new(FortranExtractor));
        #[cfg(feature = "lang-cobol")]
        extractors.push(Box::new(CobolExtractor));
        #[cfg(feature = "lang-msbasic2")]
        extractors.push(Box::new(MsBasic2Extractor));
        #[cfg(feature = "lang-gwbasic")]
        extractors.push(Box::new(GwBasicExtractor));
        #[cfg(feature = "lang-qbasic")]
        extractors.push(Box::new(QBasicExtractor));
        #[cfg(feature = "lang-qbasic")]
        extractors.push(Box::new(QuickBasicExtractor));
        #[cfg(feature = "lang-quint")]
        extractors.push(Box::new(QuintExtractor));
        #[cfg(feature = "lang-dockerfile")]
        extractors.push(Box::new(DockerfileExtractor));
        #[cfg(feature = "lang-glsl")]
        extractors.push(Box::new(GlslExtractor));
        #[cfg(feature = "lang-wgsl")]
        extractors.push(Box::new(WgslExtractor));
        #[cfg(feature = "lang-hlsl")]
        extractors.push(Box::new(HlslExtractor));
        #[cfg(feature = "lang-metal")]
        extractors.push(Box::new(MetalExtractor));
        #[cfg(feature = "lang-markdown")]
        extractors.push(Box::new(MarkdownExtractor));
        #[cfg(feature = "lang-json")]
        extractors.push(Box::new(JsonExtractor));
        #[cfg(feature = "lang-r")]
        extractors.push(Box::new(RExtractor));
        #[cfg(feature = "lang-sql")]
        extractors.push(Box::new(SqlExtractor));
        #[cfg(feature = "lang-julia")]
        extractors.push(Box::new(JuliaExtractor));
        #[cfg(feature = "lang-haskell")]
        extractors.push(Box::new(HaskellExtractor));
        #[cfg(feature = "lang-ocaml")]
        extractors.push(Box::new(OcamlExtractor));
        #[cfg(feature = "lang-clojure")]
        extractors.push(Box::new(ClojureExtractor));
        #[cfg(feature = "lang-erlang")]
        extractors.push(Box::new(ErlangExtractor));
        #[cfg(feature = "lang-elixir")]
        extractors.push(Box::new(ElixirExtractor));
        #[cfg(feature = "lang-fsharp")]
        extractors.push(Box::new(FSharpExtractor));
        #[cfg(feature = "lang-lean")]
        extractors.push(Box::new(LeanExtractor));
        #[cfg(feature = "lang-toml")]
        extractors.push(Box::new(TomlExtractor));

        Self::from_extractors(extractors)
    }

    fn from_extractors(extractors: Vec<Box<dyn LanguageExtractor>>) -> Self {
        let mut by_extension = HashMap::new();
        for (index, extractor) in extractors.iter().enumerate() {
            for extension in extractor.extensions() {
                by_extension.entry((*extension).to_owned()).or_insert(index);
            }
        }
        Self {
            extractors,
            by_extension,
        }
    }

    /// Returns the extractor for a file path based on its extension.
    pub fn extractor_for_file(&self, path: &str) -> Option<&dyn LanguageExtractor> {
        path.rsplit('.').next().and_then(|ext| {
            self.by_extension
                .get(ext)
                .map(|&index| self.extractors[index].as_ref())
        })
    }

    /// Whether `path` is a configuration document rather than code.
    pub fn is_configuration_file(&self, path: &str) -> bool {
        self.extractor_for_file(path)
            .is_some_and(|extractor| extractor.indexes_configuration())
    }

    /// Returns all supported file extensions across all extractors.
    pub fn supported_extensions(&self) -> Vec<&str> {
        self.extractors
            .iter()
            .flat_map(|e| e.extensions().iter().copied())
            .collect()
    }
}
