use tracedecay_code_extraction::incremental::{
    ParseCompleteness, ParseDocumentIdentity, ParseError, ParsePartialReason,
};
use tracedecay_code_extraction::{
    ExtractionArtifactV1, LanguageExtractor as ParserLanguageExtractor, SchemaEvidenceIssueV1,
};
use tracedecay_domain::{CodeSnapshotFileV1, ExtractorRevision};

use crate::retained_parse::SharedRetainedParsePool;

use super::{CodeIndexCapturedFileV1, CodeIndexExecutionControlV1, CodeIndexProductionErrorV1};

#[allow(clippy::too_many_arguments)]
#[tracing::instrument(name = "code_index.extract.parser_artifact", level = "trace", skip_all)]
pub(super) fn parse_for_indexing(
    retained_parses: &SharedRetainedParsePool,
    retain_parse: bool,
    identity: ParseDocumentIdentity,
    file: &CodeSnapshotFileV1,
    captured: &CodeIndexCapturedFileV1,
    parser: &dyn ParserLanguageExtractor,
    extractor_revision: &ExtractorRevision,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(ExtractionArtifactV1, usize), CodeIndexProductionErrorV1> {
    let language = file.language.as_ref().ok_or_else(|| {
        CodeIndexProductionErrorV1::Contract(
            "present snapshot file has no declared language".to_owned(),
        )
    })?;
    let source = std::str::from_utf8(&captured.source_bytes).map_err(|error| {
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
