//! Parser selection and the per-file fact budget.

mod budget;

use budget::fit_file_budget;

use tracedecay_code_extraction::{ExtractionArtifactV1, TypeScriptExtractor};
use tracedecay_domain::{CodeSnapshotFileV1, LanguageDescriptorV1, LanguageId, SourceSpan};
use tracedecay_process_resources::resident_memory::ResidentMemoryOperationV1;

use super::{
    languages::canonical_language_id,
    production::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, checkpoint},
};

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

pub use tracedecay_code_extraction::syntax::{SyntaxFailure, read_syntax};

/// Parse outcome; bounded traversal or extraction caps propagate as partial.
/// Extraction never invents successful structure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ParseOutcomeV1 {
    Complete,
    Partial { reason: String },
    NotRead { reason: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExtractionFailureV1 {
    GrammarUnavailable { language: LanguageId },
    ParseFailed { detail: String },
    IncompatibleDescriptor { detail: String },
}

/// The parser rows of one file, within its fact budget.
#[derive(Debug)]
pub struct ExtractedCodeFileV1 {
    pub(crate) artifact: ExtractionArtifactV1,
    pub(crate) parse_outcome: ParseOutcomeV1,
    /// How much of the source the parser read.
    pub(crate) parsed_len: usize,
}

/// Pinned maximum source prefix parsed by one extraction operation. Bytes
/// beyond the cap remain explicit unsupported evidence in the batch.
pub const MAX_EXTRACTION_SOURCE_BYTES: usize = 1024 * 1024;

/// Parser registry shared by declaration discovery and indexed extraction.
pub struct TreeSitterExtractor {
    parsers: tracedecay_code_extraction::LanguageRegistry,
}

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

impl TreeSitterExtractor {
    /// Create the adapter over a freshly built extraction registry.
    pub fn new() -> Self {
        Self {
            parsers: tracedecay_code_extraction::LanguageRegistry::new(),
        }
    }

    /// Use the same language dispatch and declaration kinds as symbol lookup.
    /// Names can prioritize a file, but only a sealed selection can cite it.
    pub(crate) fn declaration_names(&self, path: &str, source: &str) -> Option<DeclarationNames> {
        let parser = self.parsers.extractor_for_file(path)?;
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

    /// Resolve the parser for one file, falling back to the descriptor's
    /// declared extensions when the logical path carries no (recognized)
    /// extension.
    pub(crate) fn resolve_parser(
        &self,
        file: &CodeSnapshotFileV1,
        descriptor: &LanguageDescriptorV1,
    ) -> Result<&dyn tracedecay_code_extraction::LanguageExtractor, ExtractionFailureV1> {
        if let Some(declared) = &file.language
            && declared != &descriptor.language
        {
            return Err(ExtractionFailureV1::IncompatibleDescriptor {
                detail: format!(
                    "file declares language {} but descriptor is {}",
                    declared, descriptor.language
                ),
            });
        }
        let parser = self
            .parsers
            .extractor_for_file(&file.logical_path)
            .or_else(|| {
                descriptor.extensions.iter().find_map(|extension| {
                    self.parsers
                        .extractor_for_file(&format!("probe.{extension}"))
                })
            })
            .ok_or_else(|| ExtractionFailureV1::GrammarUnavailable {
                language: descriptor.language.clone(),
            })?;
        if canonical_language_id(parser.language_name()) != descriptor.language.as_str() {
            return Err(ExtractionFailureV1::IncompatibleDescriptor {
                detail: format!(
                    "descriptor {} resolved to a {} parser",
                    descriptor.language,
                    parser.language_name()
                ),
            });
        }
        Ok(parser)
    }
}

impl Default for TreeSitterExtractor {
    fn default() -> Self {
        Self::new()
    }
}

/// Cut the parser's rows to the file budget and state what they cover.
pub(crate) fn fit_extraction(
    mut artifact: ExtractionArtifactV1,
    parsed_len: usize,
    source_len: usize,
    operation: &ResidentMemoryOperationV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<ExtractedCodeFileV1, CodeIndexProductionErrorV1> {
    let _span = tracedecay_domain::telemetry::span("code_index.extract.fit");
    checkpoint(control)?;
    let source_was_capped = parsed_len < source_len;
    if fit_file_budget(&mut artifact, operation, control)? {
        artifact
            .result
            .errors
            .insert(0, "extracted facts exceed the per-file budget".to_owned());
    }
    artifact.result.sanitize();
    checkpoint(control)?;

    let result = &artifact.result;
    let parse_outcome = match (source_was_capped, result.errors.first()) {
        (_, Some(reason)) if parsed_len == 0 => ParseOutcomeV1::NotRead {
            reason: reason.clone(),
        },
        (false, None) => ParseOutcomeV1::Complete,
        (true, None) => ParseOutcomeV1::Partial {
            reason: format!(
                "source byte cap {MAX_EXTRACTION_SOURCE_BYTES} reached; remaining bytes unsupported"
            ),
        },
        (was_capped, Some(first)) => {
            let first: String = first.chars().take(200).collect();
            let cap_reason = if was_capped {
                format!(
                    "; source byte cap {MAX_EXTRACTION_SOURCE_BYTES} reached; remaining bytes unsupported"
                )
            } else {
                String::new()
            };
            ParseOutcomeV1::Partial {
                reason: format!(
                    "{} extraction error(s); first: {first}{cap_reason}",
                    result.errors.len()
                ),
            }
        }
    };
    Ok(ExtractedCodeFileV1 {
        artifact,
        parse_outcome,
        parsed_len,
    })
}

#[cfg(test)]
mod tests;
