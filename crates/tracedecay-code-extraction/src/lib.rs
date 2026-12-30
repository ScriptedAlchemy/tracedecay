//! Tree-sitter language extraction leaf for TraceDecay code indexing.
//!
//! Blood parses and reads every document. This crate holds the row types that
//! `tracedecay-code-index` still uses, and the harness of the extraction tests:
//! `Language` reads a file and copies Blood's facts into comparable rows.

use std::sync::LazyLock;

mod extraction_artifact;
mod facts;
#[cfg(test)]
mod tests;

pub use extraction_artifact::{
    CallableArityV1, ExtractedCallableArityV1, ExtractedGoMethodSetRowV1,
    ExtractedImportEvidenceV1, ExtractedTypeScriptTypeRowV1, ExtractionArtifactV1,
    GoMethodSetRowV1, GoMethodSignatureV1, GoTypeTokenV1, GoTypeV1, ImportModuleKindV1,
    ImportNamespaceV1, ImportReexportScopeV1, TypeScriptReceiverV1, TypeScriptTypeRowV1,
};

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

/// One language of Blood's parser registry, by its ordinal.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Language(u32);

#[allow(non_upper_case_globals)]
mod named {
    use super::Language;

    pub const TypeScriptExtractor: Language = Language(5);
    pub const SvelteExtractor: Language = Language(12);
    pub const AstroExtractor: Language = Language(13);
    #[cfg(feature = "lang-markdown")]
    pub const MarkdownExtractor: Language = Language(40);
}
pub use named::*;

impl Language {
    fn row(self) -> &'static LanguageRow {
        let row = LANGUAGES.iter().find(|row| row.language == self);
        row.expect("an enabled language")
    }

    /// The name that people read, such as "C++".
    pub fn language_name(self) -> &'static str {
        &self.row().name
    }

    /// Mask, parse and read a whole file. The second value says what the parse
    /// lost. A refused parse is the error text. `job` is the address of a
    /// control cell that can stop the parse, or zero.
    pub fn read(
        self,
        path: &str,
        source: &str,
        job: usize,
    ) -> Result<(ExtractionArtifactV1, Option<String>), String> {
        let document = facts::read(self.0, false, path, source, job)?;
        let lost = Some(document.line).filter(|line| !line.is_empty());
        Ok((document.artifact, lost))
    }

    /// Read a file that nothing stops. One that cannot be parsed yields an
    /// artifact carrying only that error.
    pub fn extract_artifact(self, file_path: &str, source: &str) -> ExtractionArtifactV1 {
        self.read(file_path, source, 0)
            .map_or_else(ExtractionArtifactV1::unread, |(artifact, _)| artifact)
    }

    /// Read a document for its declarations. Calls may be left out.
    pub fn extract_declarations(self, file_path: &str, source: &str) -> ExtractionArtifactV1 {
        facts::read(self.0, true, file_path, source, 0)
            .map_or_else(ExtractionArtifactV1::unread, |document| document.artifact)
    }
}

unsafe extern "C" {
    fn td_parser_language(ordinal: u32, text: *mut u8, text_len: usize) -> usize;
    fn td_ts_test_signature(signature: *const u8, len: usize) -> u32;
}

struct LanguageRow {
    language: Language,
    name: String,
    extensions: Vec<String>,
}

/// The enabled rows of Blood's registry.
static LANGUAGES: LazyLock<Vec<LanguageRow>> = LazyLock::new(|| {
    let row = |&ordinal: &u32| {
        let mut text = vec![0; 256];
        // SAFETY: Blood writes at most the length it is given.
        let len = unsafe { td_parser_language(ordinal, text.as_mut_ptr(), text.len()) };
        // One line each for the name and every extension.
        let text = std::str::from_utf8(&text[..len]).expect("a UTF-8 row");
        let mut lines = text.lines().map(str::to_owned);
        LanguageRow {
            language: Language(ordinal),
            name: lines.next().expect("a registered ordinal"),
            extensions: lines.collect(),
        }
    };
    ENABLED_LANGUAGES.iter().map(row).collect()
});

#[derive(Default)]
pub struct LanguageRegistry;

impl LanguageRegistry {
    pub fn new() -> Self {
        Self
    }

    pub fn extractor_for_file(&self, path: &str) -> Option<&'static Language> {
        let extension = path.rsplit('.').next()?;
        LANGUAGES
            .iter()
            .find(|row| row.extensions.iter().any(|claimed| claimed == extension))
            .map(|row| &row.language)
    }

    pub fn supported_extensions(&self) -> Vec<&'static str> {
        LANGUAGES
            .iter()
            .flat_map(|row| row.extensions.iter().map(String::as_str))
            .collect()
    }
}

pub fn is_test_framework_call_signature(signature: &str) -> bool {
    // SAFETY: Blood borrows the signature only for this call.
    unsafe { td_ts_test_signature(signature.as_ptr(), signature.len()) == 1 }
}
