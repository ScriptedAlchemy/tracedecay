//! One file's parse and extraction.
//!
//! Blood owns the parser and its limits. The tree lives only as long as the
//! extraction that reads it.

use std::borrow::Cow;

use thiserror::Error;
use tracedecay_domain::telemetry;
use tree_sitter::Tree;

use crate::{ExtractionArtifactV1, LanguageExtractor, ts_provider};

pub(crate) mod native;
pub(crate) use native::Grammar as ParseGrammar;

/// Stack for a thread that extracts. At Blood's nesting limit the Rust extractor
/// uses close to 3 MiB, more than a default worker has. Only the pages a thread
/// touches are ever backed by memory.
pub const EXTRACTION_STACK_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, Error, Eq, PartialEq)]
pub enum ParseError {
    #[error("no bundled Tree-sitter grammar is available for language {language_id}")]
    UnsupportedLanguage { language_id: String },
    #[error("prepared parser source does not preserve original byte/newline positions")]
    PreparedSourceShapeMismatch,
    #[error("Tree-sitter rejected the bundled grammar for {language_id}: {detail}")]
    GrammarRejected { language_id: String, detail: String },
    /// The job behind the parse was cancelled or ran out of time.
    #[error("Tree-sitter parsing was stopped")]
    TimedOut,
    #[error("parser work limit exceeded")]
    WorkLimit,
    #[error("Blood syntax depth walk failed (status {status}, trap {trap})")]
    DepthWalkFailed { status: u32, trap: i32 },
    #[error("Blood grammar fitting failed (status {status}, trap {trap})")]
    GrammarFitFailed { status: u32, trap: i32 },
    #[error("Blood syntax recovery failed (status {status}, trap {trap})")]
    RecoveryFailed { status: u32, trap: i32 },
    #[error("Tree-sitter did not produce a syntax tree")]
    ParseFailed,
}

/// The canonical rows of one file and what its parse could not cover.
#[derive(Debug)]
pub struct ParsedFile {
    pub artifact: ExtractionArtifactV1,
    /// The line that says what the parse lost, or none.
    pub incomplete: Option<String>,
}

/// Source positions from a composite grammar also address the original text.
pub(crate) fn prepare<'a>(
    extractor: &(impl LanguageExtractor + ?Sized),
    source: &'a str,
) -> Result<Cow<'a, str>, ParseError> {
    let prepared = extractor.prepare_parse_source(source)?;
    if prepared.len() != source.len()
        || (prepared.as_ptr() != source.as_ptr()
            && !prepared.match_indices('\n').eq(source.match_indices('\n')))
    {
        return Err(ParseError::PreparedSourceShapeMismatch);
    }
    Ok(prepared)
}

/// Parse one file with its extractor's grammar and extract the whole document.
/// `language` is the ID of the file's language. `job` is the address of the
/// control cell that can stop the parse, or zero.
pub fn parse_and_extract(
    extractor: &dyn LanguageExtractor,
    language: &str,
    path: &str,
    source: &str,
    job: usize,
) -> Result<ParsedFile, ParseError> {
    let prepared = prepare(extractor, source)?;
    let key = extractor.grammar_key(path)?;
    let grammar = {
        let _span = telemetry::span("code_extraction.language");
        ts_provider::try_grammar(&key).map_err(|_| ParseError::UnsupportedLanguage {
            language_id: language.to_owned(),
        })?
    };
    let (tree, cut) = {
        let _span = telemetry::span("code_extraction.parse_file");
        native::parse(ParseGrammar::new(language, grammar), &key, &prepared, job)?
    };
    let artifact = {
        let _span = telemetry::span("code_extraction.traverse_file");
        extractor.extract_parsed_artifact_prepared(path, source, &prepared, &tree)
    };
    let incomplete = native::incomplete_reason(language, &tree, cut, &artifact.result.nodes)?;
    Ok(ParsedFile {
        artifact,
        incomplete,
    })
}

/// Discovery and full extraction use the same work bound and repairs as indexing.
pub(crate) fn parse_fresh(
    grammar: ParseGrammar<'_>,
    key: &str,
    source: &str,
) -> Result<Tree, ParseError> {
    let _span = telemetry::span("code_extraction.parse_file");
    native::parse(grammar, key, source, 0).map(|(tree, _)| tree)
}
