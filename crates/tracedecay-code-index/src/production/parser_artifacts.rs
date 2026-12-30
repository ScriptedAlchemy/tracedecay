//! Parse one admitted source into the rows its language extractor emits.

use tracedecay_code_extraction::ExtractionArtifactV1;
use tracedecay_code_extraction::incremental::{ParseError, ParsePartialReason, parse_and_extract};
use tracedecay_domain::{CodeSnapshotFileV1, LanguageDescriptorV1};
use tracedecay_process_resources::resident_memory::ResidentMemoryOperationV1;

use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, checkpoint};
use crate::extract::{
    ExtractedCodeFileV1, MAX_EXTRACTION_SOURCE_BYTES, TreeSitterExtractor, fit_extraction,
};

pub(crate) fn parse_for_indexing(
    extractor: &TreeSitterExtractor,
    file: &CodeSnapshotFileV1,
    source: &str,
    descriptor: &LanguageDescriptorV1,
    operation: &ResidentMemoryOperationV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<ExtractedCodeFileV1, CodeIndexProductionErrorV1> {
    checkpoint(control)?;
    let _span = tracedecay_domain::telemetry::span("code_index.extract.parser_artifact");
    let parser = extractor
        .resolve_parser(file, descriptor)
        .map_err(CodeIndexProductionErrorV1::Extraction)?;
    let language = descriptor.language.as_str();
    let prefix = &source[..source.floor_char_boundary(MAX_EXTRACTION_SOURCE_BYTES)];
    let admitted = || !control.is_cancelled() && !control.is_deadline_exceeded();
    let parsed = parse_and_extract(parser, language, &file.logical_path, prefix, &admitted);
    let (artifact, parsed_len) = match parsed {
        Err(error @ (ParseError::WorkLimit | ParseError::ParseFailed)) => {
            (ExtractionArtifactV1::unread(error.to_string()), 0)
        }
        Err(error) => {
            // A refused parse is scheduling state, never unsupported evidence.
            checkpoint(control)?;
            return Err(error.into());
        }
        Ok(mut parsed) => {
            let reasons = &parsed.incomplete;
            if !reasons.is_empty() {
                // A statement terminator the parser inserted inside an extracted
                // callable loses no declaration and no call owner. Report every
                // other recovery with its first site.
                let unaccounted = parsed
                    .syntax
                    .first_unaccounted(&parsed.artifact.result.nodes)?;
                // Only the C family uses statement macros with this recovery.
                // Other grammars keep their existing incomplete-file contract.
                let syntax_only = matches!(language, "c" | "cpp")
                    && !parsed.syntax.inserted_terminators.is_empty()
                    && reasons
                        .iter()
                        .all(|reason| *reason == ParsePartialReason::SyntaxErrors);
                if unaccounted.is_some() || !syntax_only {
                    let site = unaccounted.map_or_else(String::new, |site| {
                        format!(
                            "; first {:?} at {}:{}",
                            site.kind,
                            site.start.row + 1,
                            site.start.column + 1
                        )
                    });
                    parsed
                        .artifact
                        .result
                        .errors
                        .push(format!("retained parse incomplete: {reasons:?}{site}"));
                }
            }
            (parsed.artifact, prefix.len())
        }
    };
    fit_extraction(artifact, parsed_len, source.len(), operation, control)
}
