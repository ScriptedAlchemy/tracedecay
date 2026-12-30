//! Language descriptors and edge authority.

use serde::{Deserialize, Serialize};

use super::identity::{ExtractorRevision, GrammarRevision, LanguageId};

/// The part of a language's descriptor that Rust still reads. Blood owns the
/// registry, its rules and its revision.
#[derive(Clone, Debug, Deserialize)]
pub struct LanguageDescriptorV1 {
    /// The language's place in Blood's parser table.
    pub ordinal: u32,
    pub language: LanguageId,
    pub grammar_revision: GrammarRevision,
    pub extractor_revision: ExtractorRevision,
    /// Lowercase file extensions without the leading dot, in order.
    pub extensions: Vec<String>,
    /// Whether the language's declarations identify stable member spans.
    pub stable_member_spans: bool,
}

/// Edge-authority classes recorded on every extracted relationship
/// (`syntax_exact | name_resolved | compiler_or_lsp_resolved |
/// dynamic_observed | heuristic_candidate | unknown_unsupported`). Every
/// graph path preserves its weakest edge authority.
#[derive(
    Clone,
    Copy,
    Debug,
    Serialize,
    Deserialize,
    schemars::JsonSchema,
    PartialEq,
    Eq,
    PartialOrd,
    Ord,
    Hash,
)]
#[serde(rename_all = "snake_case")]
pub enum EdgeAuthorityV1 {
    SyntaxExact,
    NameResolved,
    CompilerOrLspResolved,
    DynamicObserved,
    HeuristicCandidate,
    UnknownUnsupported,
}
