//! What a parse says about its file, and the small reads that need a parser
//! but no index.

use tracedecay_code_extraction::{LanguageRegistry, canonical_language_id};

/// Parse outcome; bounded traversal or extraction caps propagate as partial.
/// Extraction never invents successful structure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ParseOutcomeV1 {
    Complete,
    Partial { reason: String },
    NotRead { reason: String },
}

/// The largest source that is parsed whole. Blood cuts a longer one.
pub const MAX_EXTRACTION_SOURCE_BYTES: usize = 1024 * 1024;

/// Hints for choosing which files to seal. They carry no occurrence IDs,
/// source positions or relation evidence.
pub struct DeclarationNames {
    pub language: String,
    pub names: Vec<String>,
    pub partial: bool,
}

pub fn is_declaration_kind(kind: &str) -> bool {
    !matches!(
        kind,
        "file" | "use" | "annotation_usage" | "include" | "decorator" | "export"
    )
}

/// Use the same language dispatch and declaration kinds as symbol lookup.
/// Names can prioritize a file, but only a sealed selection can cite it.
pub(crate) fn declaration_names(path: &str, source: &str) -> Option<DeclarationNames> {
    let parser = LanguageRegistry.extractor_for_file(path)?;
    let result = parser.extract_declarations(path, source).result;
    let mut names = result
        .nodes
        .into_iter()
        .filter(|node| is_declaration_kind(node.kind.as_str()) && !node.name.is_empty())
        .map(|node| node.name)
        .collect::<Vec<_>>();
    names.sort_unstable();
    names.dedup();
    Some(DeclarationNames {
        language: canonical_language_id(parser.language_name()),
        names,
        partial: !result.errors.is_empty(),
    })
}

#[cfg(test)]
mod tests;
