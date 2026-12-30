//! Tree-sitter language extraction leaf for TraceDecay code indexing.
//!
//! This crate owns parser acquisition and language-specific extraction only.
//! Sanitized intake capabilities, generation authority, exact admission, and
//! publication remain in `tracedecay-code-index`.

use std::borrow::Cow;
use std::collections::HashMap;
use std::ffi::{CStr, c_char};
use std::sync::LazyLock;

mod item_extraction;
mod typescript_extractor;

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
    ExtractedImportEvidenceV1, ExtractedTypeScriptTypeRowV1, ExtractionArtifactV1,
    GoMethodSetRowV1, GoMethodSignatureV1, GoTypeTokenV1, GoTypeV1, ImportModuleKindV1,
    ImportNamespaceV1, ImportReexportScopeV1, TypeScriptReceiverV1, TypeScriptTypeRowV1,
};
pub use typescript_extractor::is_test_framework_call_signature;

macro_rules! extractors {
    (
        always { $($module:ident::$extractor:ident = $ordinal:literal,)* }
        gated { $($feature:tt => $gated_module:ident::$gated:ident = $optional:literal,)* }
    ) => {
        $(pub use $module::$extractor;)*
        $(#[cfg(feature = $feature)] pub use $gated_module::$gated;)*

        /// Only feature selection lives here. The ordinals address Blood's table.
        pub const ENABLED_LANGUAGES: &[u32] = &[
            $($ordinal,)*
            $(#[cfg(feature = $feature)] $optional,)*
        ];
    };
}

extractors! {
    always {
        item_extraction::RustExtractor = 1,
        item_extraction::GoExtractor = 2,
        item_extraction::JavaExtractor = 3,
        item_extraction::ScalaExtractor = 4,
        typescript_extractor::TypeScriptExtractor = 5,
        item_extraction::PythonExtractor = 6,
        item_extraction::CExtractor = 7,
        item_extraction::CppExtractor = 8,
        item_extraction::CSharpExtractor = 9,
        item_extraction::KotlinExtractor = 10,
        item_extraction::SwiftExtractor = 11,
        typescript_extractor::SvelteExtractor = 12,
        typescript_extractor::AstroExtractor = 13,
    }
    gated {
        "lang-dart" => item_extraction::DartExtractor = 14,
        "lang-pascal" => item_extraction::PascalExtractor = 15,
        "lang-php" => item_extraction::PhpExtractor = 16,
        "lang-ruby" => item_extraction::RubyExtractor = 17,
        "lang-bash" => item_extraction::BashExtractor = 18,
        "lang-protobuf" => item_extraction::ProtoExtractor = 19,
        "lang-powershell" => item_extraction::PowerShellExtractor = 20,
        "lang-nix" => item_extraction::NixExtractor = 21,
        "lang-vbnet" => item_extraction::VbNetExtractor = 22,
        "lang-lua" => item_extraction::LuaExtractor = 23,
        "lang-zig" => item_extraction::ZigExtractor = 24,
        "lang-objc" => item_extraction::ObjcExtractor = 25,
        "lang-perl" => item_extraction::PerlExtractor = 26,
        "lang-batch" => item_extraction::BatchExtractor = 27,
        "lang-fortran" => item_extraction::FortranExtractor = 28,
        "lang-cobol" => item_extraction::CobolExtractor = 29,
        "lang-msbasic2" => item_extraction::MsBasic2Extractor = 30,
        "lang-gwbasic" => item_extraction::GwBasicExtractor = 31,
        "lang-qbasic" => item_extraction::QBasicExtractor = 32,
        "lang-qbasic" => item_extraction::QuickBasicExtractor = 33,
        "lang-quint" => item_extraction::QuintExtractor = 34,
        "lang-dockerfile" => item_extraction::DockerfileExtractor = 35,
        "lang-glsl" => item_extraction::GlslExtractor = 36,
        "lang-wgsl" => item_extraction::WgslExtractor = 37,
        "lang-hlsl" => item_extraction::HlslExtractor = 38,
        "lang-metal" => item_extraction::MetalExtractor = 39,
        "lang-markdown" => markdown_extractor::MarkdownExtractor = 40,
        "lang-json" => item_extraction::JsonExtractor = 41,
        "lang-r" => item_extraction::RExtractor = 42,
        "lang-sql" => item_extraction::SqlExtractor = 43,
        "lang-julia" => item_extraction::JuliaExtractor = 44,
        "lang-haskell" => item_extraction::HaskellExtractor = 45,
        "lang-ocaml" => item_extraction::OcamlExtractor = 46,
        "lang-clojure" => item_extraction::ClojureExtractor = 47,
        "lang-erlang" => item_extraction::ErlangExtractor = 48,
        "lang-elixir" => item_extraction::ElixirExtractor = 49,
        "lang-fsharp" => item_extraction::FSharpExtractor = 50,
        "lang-lean" => item_extraction::LeanExtractor = 51,
        "lang-toml" => item_extraction::TomlExtractor = 52,
    }
}

use crate::types::ExtractionResult;
use incremental::ParseError;
use std::time::Instant;
use tracedecay_domain::code_intelligence as types;
use tree_sitter::Tree;

/// Trait for language-specific source code extractors.
///
/// Each implementation handles a single programming language,
/// using tree-sitter to parse source and emit graph nodes and edges.
pub trait LanguageExtractor: Send + Sync {
    /// File extensions this extractor handles (without leading dot).
    fn extensions(&self) -> &[&str] {
        registered(self.language_name()).map_or(&[], |row| &row.extensions)
    }

    /// Human-readable language name.
    fn language_name(&self) -> &str;

    /// Grammar key used by the shared parser for this path.
    fn grammar_key(&self, file_path: &str) -> Result<String, ParseError> {
        ts_provider::grammar_key(self.language_name(), file_path)
    }

    /// Source presented to the grammar. Composite adapters may mask
    /// non-code bytes, but must preserve exact byte length and newline offsets
    /// so source positions remain authoritative. A refusal is
    /// the document's parse error.
    fn prepare_parse_source<'a>(&self, source: &'a str) -> Result<Cow<'a, str>, ParseError> {
        Ok(Cow::Borrowed(source))
    }

    /// Walk the parsed document once. Composite grammars receive their
    /// position-preserving mask so the extractor need not prepare it again.
    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        parsed_source: &str,
        tree: &Tree,
    ) -> ExtractionArtifactV1;

    /// Extract declarations for callers that do not need full graph evidence.
    fn extract_declarations(&self, file_path: &str, source: &str) -> ExtractionArtifactV1 {
        self.extract_artifact(file_path, source)
    }

    /// Parse a prepared document for both extraction and name accounting.
    fn parse_prepared(&self, path: &str, source: &str) -> Result<Tree, String> {
        ts_provider::parse_extractor_source(
            &self.grammar_key(path).map_err(|error| error.to_string())?,
            self.language_name(),
            source,
        )
    }

    /// Parse `source` with this extractor's own grammar and extract the whole
    /// document. Source that cannot be prepared or parsed yields an artifact
    /// carrying only that error.
    fn extract_artifact(&self, file_path: &str, source: &str) -> ExtractionArtifactV1 {
        crate::observe::measure_extract_file(|| {
            let started = Instant::now();
            let prepared = incremental::prepare(self, source);
            let parsed = prepared
                .map_err(|error| error.to_string())
                .and_then(|text| {
                    let tree = self.parse_prepared(file_path, &text)?;
                    Ok((text, tree))
                });
            match parsed {
                Ok((parsed_source, tree)) => {
                    self.extract_parsed_artifact_prepared(file_path, source, &parsed_source, &tree)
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

struct Visitor {
    name: String,
    id: String,
    ordinal: u32,
    dialect: u32,
    sites: bool,
    extensions: Vec<&'static str>,
}

impl Visitor {
    // Only composite or whole-document adapters need special handling.
    fn extractor(&self) -> &dyn LanguageExtractor {
        match self.ordinal {
            5 => &TypeScriptExtractor,
            12 => &SvelteExtractor,
            13 => &AstroExtractor,
            #[cfg(feature = "lang-markdown")]
            40 => &MarkdownExtractor,
            _ => self,
        }
    }
}

impl LanguageExtractor for Visitor {
    fn extensions(&self) -> &[&str] {
        &self.extensions
    }

    fn language_name(&self) -> &str {
        &self.name
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
    ) -> ExtractionArtifactV1 {
        item_extraction::extract_items(file_path, source, tree, self.dialect)
    }
}

unsafe extern "C" {
    fn td_import_module_kind(
        language: *const u8,
        len: usize,
        specifier: *const u8,
        size: usize,
    ) -> u32;
    fn td_register_parsers(
        enabled: *const u32,
        count: usize,
        context: usize,
        register: unsafe extern "C" fn(
            usize,
            *const u8,
            usize,
            *const u8,
            usize,
            u32,
            u32,
            bool,
            *const c_char,
        ) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

pub fn import_module_kind(language: &str, specifier: &str) -> Option<ImportModuleKindV1> {
    // SAFETY: both strings are borrowed only for this classification.
    match unsafe {
        td_import_module_kind(
            language.as_ptr(),
            language.len(),
            specifier.as_ptr(),
            specifier.len(),
        )
    } {
        1 => Some(ImportModuleKindV1::BareModule),
        2 => Some(ImportModuleKindV1::ProjectRelative),
        _ => None,
    }
}

unsafe extern "C" fn register(
    context: usize,
    name: *const u8,
    name_len: usize,
    id: *const u8,
    id_len: usize,
    ordinal: u32,
    dialect: u32,
    sites: bool,
    extension: *const c_char,
) -> u32 {
    if context == 0 || name.is_null() || id.is_null() || extension.is_null() {
        return 0;
    }
    // SAFETY: Blood lends the strings and exclusive dispatch for the callback.
    // Only the extension, a cstr_static literal, lives beyond this call.
    let (dispatch, name, id, extension) = unsafe {
        (
            &mut *(context as *mut Dispatch),
            std::slice::from_raw_parts(name, name_len),
            std::slice::from_raw_parts(id, id_len),
            CStr::from_ptr(extension),
        )
    };
    let (Ok(name), Ok(id), Ok(extension)) = (
        std::str::from_utf8(name),
        std::str::from_utf8(id),
        extension.to_str(),
    ) else {
        return 0;
    };
    if dispatch
        .visitors
        .last()
        .is_none_or(|row| row.ordinal != ordinal)
    {
        dispatch.visitors.push(Visitor {
            name: name.to_owned(),
            id: id.to_owned(),
            ordinal,
            dialect,
            sites,
            extensions: Vec::new(),
        });
    }
    let index = dispatch.visitors.len() - 1;
    dispatch.visitors[index].extensions.push(extension);
    u32::from(dispatch.by_extension.insert(extension, index).is_none())
}

#[derive(Default)]
struct Dispatch {
    visitors: Vec<Visitor>,
    by_extension: HashMap<&'static str, usize>,
}

static DISPATCH: LazyLock<Result<Dispatch, i32>> = LazyLock::new(|| {
    let mut dispatch = Dispatch::default();
    // SAFETY: registration is synchronous and retains no pointers to dispatch.
    let (status, trap) = unsafe {
        let status = td_register_parsers(
            ENABLED_LANGUAGES.as_ptr(),
            ENABLED_LANGUAGES.len(),
            std::ptr::from_mut(&mut dispatch) as usize,
            register,
        );
        (status, blood_last_trap_code())
    };
    if status == 1 && trap == 0 && dispatch.visitors.len() == ENABLED_LANGUAGES.len() {
        Ok(dispatch)
    } else {
        Err(trap)
    }
});

fn registered(name: &str) -> Option<&'static Visitor> {
    DISPATCH
        .as_ref()
        .ok()?
        .visitors
        .iter()
        .find(|row| row.name == name)
}

pub fn canonical_language_id(name: &str) -> String {
    registered(name).map_or_else(|| name.to_lowercase(), |row| row.id.clone())
}

#[derive(Default)]
pub struct LanguageRegistry;

impl LanguageRegistry {
    pub fn new() -> Self {
        Self
    }

    pub fn check(&self) -> Result<(), i32> {
        DISPATCH.as_ref().map(|_| ()).map_err(|e| *e)
    }

    fn visitor(&self, path: &str) -> Option<&'static Visitor> {
        let table = DISPATCH.as_ref().ok()?;
        table
            .visitors
            .get(*table.by_extension.get(path.rsplit('.').next()?)?)
    }

    pub fn extractor_for_file(&self, path: &str) -> Option<&dyn LanguageExtractor> {
        Some(self.visitor(path)?.extractor())
    }

    pub fn supported_extensions(&self) -> Vec<&str> {
        DISPATCH
            .iter()
            .flat_map(|table| &table.visitors)
            .flat_map(|row| row.extensions.iter().copied())
            .collect()
    }
}
