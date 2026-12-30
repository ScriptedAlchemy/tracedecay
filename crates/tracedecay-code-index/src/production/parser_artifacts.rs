//! Parse one admitted source into the rows its language extractor emits.

use tracedecay_code_extraction::ExtractionArtifactV1;
use tracedecay_code_extraction::incremental::{ParseError, parse_and_extract};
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
    let parsed = parse_and_extract(parser, language, &file.logical_path, prefix, control.job());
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
            parsed.artifact.result.errors.extend(parsed.incomplete);
            (parsed.artifact, prefix.len())
        }
    };
    fit_extraction(artifact, parsed_len, source.len(), operation, control)
}
