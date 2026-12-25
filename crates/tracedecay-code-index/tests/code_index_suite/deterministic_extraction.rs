use tracedecay_code_index::extract::{
    ExtractionCancellation, LanguageExtractor, MAX_EXTRACTION_SOURCE_BYTES, NeverCancelled,
    TreeSitterExtractor,
};

use crate::support::{
    RUST_SOURCE, rust_descriptor, rust_source_with_unsupported_tail, validated_rust_file,
};
use tracedecay_code_index::extract::{ExtractionFailureV1, ParseOutcomeV1};

struct AlwaysCancelled;

impl ExtractionCancellation for AlwaysCancelled {
    fn is_cancelled(&self) -> bool {
        true
    }
}

#[test]
fn extraction_reports_cancellation_after_intake() {
    let extractor = TreeSitterExtractor::new();
    let descriptor = rust_descriptor();
    let source = validated_rust_file(RUST_SOURCE.as_bytes());

    assert!(matches!(
        extractor.extract(&source, &descriptor, &AlwaysCancelled),
        Err(ExtractionFailureV1::Cancelled)
    ));
}

#[test]
fn extraction_caps_large_sources_as_partial_evidence() {
    let extractor = TreeSitterExtractor::new();
    let descriptor = rust_descriptor();
    let source = rust_source_with_unsupported_tail();
    let file = validated_rust_file(source.as_bytes());

    let extraction = extractor
        .extract(&file, &descriptor, &NeverCancelled)
        .expect("bounded extraction succeeds");
    let batch = extraction.batch();

    assert!(matches!(
        &batch.parse_outcome,
        ParseOutcomeV1::Partial { reason } if reason.contains("source byte cap")
    ));
    assert_eq!(batch.parsed_ranges.len(), 1);
    assert_eq!(
        batch.coverage.parsed_bytes,
        MAX_EXTRACTION_SOURCE_BYTES as u64
    );
    assert!(batch.coverage.symbols_extracted > 0);
    assert_eq!(batch.unsupported_ranges.len(), 1);
    assert_eq!(
        batch.parsed_ranges[0].end_byte,
        batch.unsupported_ranges[0].start_byte
    );
    assert_eq!(batch.unsupported_ranges[0].end_byte, source.len() as u64);
    assert_eq!(
        batch.coverage.parsed_bytes + batch.coverage.unsupported_bytes,
        source.len() as u64
    );
}

#[test]
fn exceeding_the_facts_budget_withholds_even_a_capped_prefix() {
    let source = RUST_SOURCE.repeat((MAX_EXTRACTION_SOURCE_BYTES / RUST_SOURCE.len()) + 2);
    let file = validated_rust_file(source.as_bytes());
    let extraction = TreeSitterExtractor::new()
        .extract(&file, &rust_descriptor(), &NeverCancelled)
        .expect("bounded extraction succeeds");
    let batch = extraction.batch();
    assert!(matches!(
        &batch.parse_outcome,
        ParseOutcomeV1::NotRead { reason } if reason.contains("facts")
    ));
    assert!(batch.parsed_ranges.is_empty());
    assert_eq!(batch.coverage.unsupported_bytes, source.len() as u64);
    assert_eq!(batch.coverage.symbols_extracted, 0);
    assert_eq!(batch.coverage.relations_extracted, 0);
}
