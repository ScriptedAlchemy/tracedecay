//! One file's parse and extraction.
//!
//! Blood owns the parser and its limits. The tree lives only as long as the
//! extraction that reads it.

use std::borrow::Cow;

use thiserror::Error;
use tree_sitter::{Point, Tree};

use crate::parsed_extraction::{SyntaxRecoveryV1, syntax_recovery};
use crate::{ExtractionArtifactV1, LanguageExtractor, ts_provider};

pub(crate) mod native;
pub(crate) use native::Grammar as ParseGrammar;

/// Leaf-owned byte row/column point. Columns are bytes, matching Tree-sitter;
/// LSP UTF-16 conversion remains in the gateway.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(C)]
pub struct ParsePoint {
    pub row: usize,
    pub column: usize,
}

impl From<Point> for ParsePoint {
    fn from(point: Point) -> Self {
        Self {
            row: point.row,
            column: point.column,
        }
    }
}

/// Why a tree does not cover its whole source.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParsePartialReason {
    SyntaxErrors,
    /// Part of the source lies past the nesting limit and was not read.
    NestedTooDeeply,
}

#[derive(Clone, Debug, Error, Eq, PartialEq)]
pub enum ParseError {
    #[error("no bundled Tree-sitter grammar is available for language {language_id}")]
    UnsupportedLanguage { language_id: String },
    #[error("prepared parser source does not preserve original byte/newline positions")]
    PreparedSourceShapeMismatch,
    #[error("Tree-sitter rejected the bundled grammar for {language_id}: {detail}")]
    GrammarRejected { language_id: String, detail: String },
    /// The caller refused to continue, or a syntax read ran out of time.
    #[error("Tree-sitter parsing was stopped")]
    TimedOut,
    #[error("parser admission callback failed")]
    AdmissionFailed,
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
    /// Empty when the tree covers the whole source.
    pub incomplete: Vec<ParsePartialReason>,
    /// Where the tree departs from its grammar.
    pub syntax: SyntaxRecoveryV1,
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
/// `language` names the file's language in a refusal. `admitted` is polled
/// while parsing, and a refusal stops the parse.
pub fn parse_and_extract(
    extractor: &dyn LanguageExtractor,
    language: &str,
    path: &str,
    source: &str,
    admitted: &dyn Fn() -> bool,
) -> Result<ParsedFile, ParseError> {
    let prepared = prepare(extractor, source)?;
    let key = extractor.grammar_key(path)?;
    let grammar =
        crate::observe::measure_language(|| ts_provider::try_grammar(&key)).map_err(|_| {
            ParseError::UnsupportedLanguage {
                language_id: language.to_owned(),
            }
        })?;
    let (tree, cut) = crate::observe::measure_parse_file(|| {
        native::parse(
            ParseGrammar::new(language, grammar),
            &key,
            &prepared,
            Some(admitted),
        )
    })?;
    let syntax = syntax_recovery(&tree)?;
    let errors = tree
        .root_node()
        .has_error()
        .then_some(ParsePartialReason::SyntaxErrors);
    let artifact = crate::observe::measure_extract_file(|| {
        extractor.extract_parsed_artifact_prepared(path, source, &prepared, &tree)
    });
    Ok(ParsedFile {
        artifact,
        incomplete: errors.into_iter().chain(cut).collect(),
        syntax,
    })
}

/// Discovery and full extraction use the same work bound and repairs as indexing.
pub(crate) fn parse_fresh(
    grammar: ParseGrammar<'_>,
    key: &str,
    source: &str,
) -> Result<Tree, ParseError> {
    crate::observe::measure_parse_file(|| native::parse(grammar, key, source, None))
        .map(|(tree, _)| tree)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "lang-objc")]
    #[test]
    fn objc_limits_open_blocks_but_ignores_comments_and_literals() {
        let grammar = ts_provider::try_grammar("objc").unwrap();
        let parser = ParseGrammar::new("objc", grammar);
        let nested = "{-".repeat(5000);
        assert!(matches!(
            parse_fresh(parser, "objc", &nested),
            Err(ParseError::WorkLimit)
        ));
        let source = format!("/* {nested} */\n// {nested}\nconst char *text = \"{nested}\";");
        let tree = parse_fresh(parser, "objc", &source).unwrap();
        assert!(!tree.root_node().has_error());
        assert_eq!(tree.root_node().end_byte(), source.len());
    }

    #[cfg(feature = "lang-elixir")]
    #[test]
    fn elixir_blank_prefix_preserves_positions_and_does_not_survive_reuse() {
        let grammar = ts_provider::try_grammar("elixir").unwrap();
        let parser = ParseGrammar::new("elixir", grammar);
        let prefix = "  \r\n".repeat(16_384);
        let source = format!("{prefix}  defmodule Tiny do end\n");
        let tree = parse_fresh(parser, "elixir", &source).unwrap();
        let item = tree.root_node().named_child(0).unwrap();
        assert_eq!(item.start_byte(), prefix.len() + 2);
        assert_eq!(item.start_position(), Point::new(16_384, 2));
        let empty = parse_fresh(parser, "elixir", &prefix).unwrap();
        assert_eq!(empty.root_node().named_child_count(), 0);
        let next = parse_fresh(parser, "elixir", "defmodule Next do end").unwrap();
        assert_eq!(next.root_node().named_child(0).unwrap().start_byte(), 0);
    }
}
