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

#[cfg(feature = "lang-markdown")]
pub use markdown_extractor::MarkdownExtractor;
pub use typescript_extractor::{AstroExtractor, SvelteExtractor, TypeScriptExtractor};

/// Feature selection for the stable ordinals in Blood's parser registry.
pub const ENABLED_LANGUAGES: &[u32] = &[
    1,
    2,
    3,
    4,
    5,
    6,
    7,
    8,
    9,
    10,
    11,
    12,
    13,
    #[cfg(feature = "lang-dart")]
    14,
    #[cfg(feature = "lang-pascal")]
    15,
    #[cfg(feature = "lang-php")]
    16,
    #[cfg(feature = "lang-ruby")]
    17,
    #[cfg(feature = "lang-bash")]
    18,
    #[cfg(feature = "lang-protobuf")]
    19,
    #[cfg(feature = "lang-powershell")]
    20,
    #[cfg(feature = "lang-nix")]
    21,
    #[cfg(feature = "lang-vbnet")]
    22,
    #[cfg(feature = "lang-lua")]
    23,
    #[cfg(feature = "lang-zig")]
    24,
    #[cfg(feature = "lang-objc")]
    25,
    #[cfg(feature = "lang-perl")]
    26,
    #[cfg(feature = "lang-batch")]
    27,
    #[cfg(feature = "lang-fortran")]
    28,
    #[cfg(feature = "lang-cobol")]
    29,
    #[cfg(feature = "lang-msbasic2")]
    30,
    #[cfg(feature = "lang-gwbasic")]
    31,
    #[cfg(feature = "lang-qbasic")]
    32,
    #[cfg(feature = "lang-qbasic")]
    33,
    #[cfg(feature = "lang-quint")]
    34,
    #[cfg(feature = "lang-dockerfile")]
    35,
    #[cfg(feature = "lang-glsl")]
    36,
    #[cfg(feature = "lang-wgsl")]
    37,
    #[cfg(feature = "lang-hlsl")]
    38,
    #[cfg(feature = "lang-metal")]
    39,
    #[cfg(feature = "lang-markdown")]
    40,
    #[cfg(feature = "lang-json")]
    41,
    #[cfg(feature = "lang-r")]
    42,
    #[cfg(feature = "lang-sql")]
    43,
    #[cfg(feature = "lang-julia")]
    44,
    #[cfg(feature = "lang-haskell")]
    45,
    #[cfg(feature = "lang-ocaml")]
    46,
    #[cfg(feature = "lang-clojure")]
    47,
    #[cfg(feature = "lang-erlang")]
    48,
    #[cfg(feature = "lang-elixir")]
    49,
    #[cfg(feature = "lang-fsharp")]
    50,
    #[cfg(feature = "lang-lean")]
    51,
    #[cfg(feature = "lang-toml")]
    52,
];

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
