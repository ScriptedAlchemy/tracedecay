use tracedecay_code_extraction::incremental::{
    ParseCompleteness, ParseDocumentIdentity, ParseError, ParsePartialReason,
};
use tracedecay_code_extraction::{
    ExtractionArtifactV1, LanguageExtractor as ParserLanguageExtractor, SchemaEvidenceIssueV1,
};
use tracedecay_domain::{ExtractorRevision, LanguageDescriptorV1};
use tracedecay_process_resources::resident_memory::ResidentMemoryOperationV1;

use crate::extract::{ExtractedCodeFileV1, TreeSitterExtractor, seal_extraction};
use crate::intake::BoundCodeFileV1;
use crate::retained_parse::SharedRetainedParsePool;

use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, checkpoint};

/// Parse and seal the admitted source through the same path for cold and retained trees.
#[allow(clippy::too_many_arguments)]
pub(crate) fn parse_for_indexing(
    extractor: &TreeSitterExtractor,
    retained_parses: &SharedRetainedParsePool,
    retain_parse: bool,
    identity: ParseDocumentIdentity,
    bound: &BoundCodeFileV1,
    descriptor: &LanguageDescriptorV1,
    operation: &ResidentMemoryOperationV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<ExtractedCodeFileV1, CodeIndexProductionErrorV1> {
    checkpoint(control)?;
    if identity.logical_path() != bound.authority().logical_path {
        return Err(CodeIndexProductionErrorV1::Contract(
            "parse document path differs from the bound file".to_owned(),
        ));
    }
    let parser = extractor
        .resolve_parser(bound, descriptor)
        .map_err(CodeIndexProductionErrorV1::Extraction)?;
    let (artifact, parsed_len) = match parse_artifact(
        retained_parses,
        retain_parse,
        identity,
        bound,
        parser,
        &descriptor.extractor_revision,
        control,
    ) {
        // A parse quantum is scheduling state, never unsupported evidence.
        Err(error @ CodeIndexProductionErrorV1::RetainedParse(ParseError::TimedOut { .. })) => {
            checkpoint(control)?;
            return Err(error);
        }
        result => result?,
    };
    seal_extraction(bound, descriptor, artifact, parsed_len, operation, control)
}

fn parse_artifact(
    retained_parses: &SharedRetainedParsePool,
    retain_parse: bool,
    identity: ParseDocumentIdentity,
    bound: &BoundCodeFileV1,
    parser: &dyn ParserLanguageExtractor,
    extractor_revision: &ExtractorRevision,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(ExtractionArtifactV1, usize), CodeIndexProductionErrorV1> {
    let _span = tracedecay_domain::telemetry::span("code_index.extract.parser_artifact");
    let language = bound.file.language.as_ref().ok_or_else(|| {
        CodeIndexProductionErrorV1::Contract(
            "present snapshot file has no declared language".to_owned(),
        )
    })?;
    let source = std::str::from_utf8(bound.source_bytes()).map_err(|error| {
        CodeIndexProductionErrorV1::Contract(format!("admitted source is not UTF-8: {error}"))
    })?;
    let parsed_len = crate::chunks::snap_down(
        source,
        source
            .len()
            .min(crate::extract::MAX_EXTRACTION_SOURCE_BYTES),
    );
    let admitted = || !control.is_cancelled() && !control.is_deadline_exceeded();
    let source = &source[..parsed_len];
    let parsed = if retain_parse {
        retained_parses.parse_and_extract_artifact_for_revision_with_control(
            identity,
            language.as_str(),
            source,
            parser,
            extractor_revision,
            Some(&admitted),
        )
    } else {
        retained_parses.parse_and_extract_artifact_unretained_with_control(
            identity,
            language.as_str(),
            source,
            parser,
            Some(&admitted),
        )
    };
    let (report, mut extraction) = match parsed {
        Ok(parsed) => parsed,
        Err(
            error @ (ParseError::WorkLimit
            | ParseError::ParseFailed
            | ParseError::SourceTooLarge { .. }),
        ) => {
            return Ok((ExtractionArtifactV1::unread(error.to_string()), 0));
        }
        Err(error) => return Err(error.into()),
    };
    if let ParseCompleteness::Partial { reasons } = report.completeness {
        // A statement terminator the parser inserted inside an extracted
        // callable loses no declaration and no call owner. Report every other
        // recovery with its first site.
        let unaccounted = report
            .syntax
            .first_unaccounted(&extraction.artifact.result.nodes)?;
        // Only the C family uses statement macros with this recovery.
        // Other grammars keep their existing incomplete-file contract.
        let syntax_only = matches!(language.as_str(), "c" | "cpp")
            && !report.syntax.inserted_terminators.is_empty()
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
            extraction
                .artifact
                .result
                .errors
                .push(format!("retained parse incomplete: {reasons:?}{site}"));
            if let Some(evidence) = &mut extraction.artifact.schema_evidence {
                evidence.mark_partial(SchemaEvidenceIssueV1::ParseError);
            }
        }
    }
    Ok((extraction.artifact, parsed_len))
}
