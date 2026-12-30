//! What a parse says about its file, and the small reads that need a parser
//! but no index.

use tracedecay_code_extraction::{LanguageRegistry, TypeScriptExtractor, canonical_language_id};
use tracedecay_domain::SourceSpan;

/// Binding spans identify individual imported names. File relationships also
/// need the whole statement, including multiline clauses and the terminator.
/// Keep these presentation spans separate from the sealed binding authority.
pub fn import_statements(source: &str, extension: &str) -> Result<Vec<SourceSpan>, String> {
    let tree = if extension.eq_ignore_ascii_case("py") {
        tracedecay_code_extraction::ts_provider::parse_extractor_source("python", "Python", source)?
    } else {
        TypeScriptExtractor::parse_source(source, extension)?
    };
    let root = tree.root_node();
    let mut cursor = root.walk();
    Ok(root
        .named_children(&mut cursor)
        .filter(|node| {
            matches!(node.kind(), "import_statement" | "import_from_statement") && !node.has_error()
        })
        .map(|node| SourceSpan {
            start_byte: node.start_byte() as u64,
            end_byte: node.end_byte() as u64,
        })
        .collect())
}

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
