use tracedecay_code_index::chunks::DeterministicCodeChunker;
use tracedecay_code_index::extract::fixture::ExtractionFixture;
use tracedecay_code_index::extract::{MAX_EXTRACTION_SOURCE_BYTES, NeverCancelled, ParseOutcomeV1};
use tracedecay_code_index::production::{
    CodeIndexExecutionControlV1, CodeIndexInterruptionV1, CodeIndexProductionErrorV1,
    UninterruptibleCodeIndexControlV1,
};
use tracedecay_domain::{ChunkerRevision, RepositoryId, SourceSpan};

use crate::support::{
    RUST_SOURCE, id, rust_descriptor, rust_source_with_unsupported_tail, validated_rust_file,
};

struct AlwaysCancelled;

impl CodeIndexExecutionControlV1 for AlwaysCancelled {
    fn is_deadline_exceeded(&self) -> bool {
        false
    }

    fn is_cancelled(&self) -> bool {
        true
    }
}

#[test]
fn extraction_reports_cancellation_after_intake() {
    let extractor = ExtractionFixture::new().unwrap();
    let descriptor = rust_descriptor();
    let source = validated_rust_file(RUST_SOURCE.as_bytes());

    assert!(matches!(
        extractor.parse(&source, &descriptor, &AlwaysCancelled),
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::Cancelled
        ))
    ));
}

#[test]
fn extraction_caps_large_sources_as_partial_evidence() {
    let extractor = ExtractionFixture::new().unwrap();
    let descriptor = rust_descriptor();
    let source = rust_source_with_unsupported_tail();
    let file = validated_rust_file(source.as_bytes());

    let extraction = extractor
        .parse(&file, &descriptor, &UninterruptibleCodeIndexControlV1)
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
fn partial_extraction_snaps_utf8_and_isolates_the_crlf_suffix() {
    let mut source = RUST_SOURCE.replace('\n', "\r\n");
    source.push_str("// ");
    let filler = MAX_EXTRACTION_SOURCE_BYTES - 1 - source.len();
    source.push_str(&"x".repeat(filler));
    assert_eq!(source.len(), MAX_EXTRACTION_SOURCE_BYTES - 1);
    source.push('é');
    source.push_str("\r\npub fn omitted_suffix() {}\r\n");

    let file = validated_rust_file(source.as_bytes());
    let descriptor = rust_descriptor();
    let extraction = ExtractionFixture::new()
        .unwrap()
        .parse(&file, &descriptor, &UninterruptibleCodeIndexControlV1)
        .expect("bounded extraction succeeds");
    let batch = extraction.batch();
    let parsed_end = MAX_EXTRACTION_SOURCE_BYTES - 1;

    assert!(matches!(
        &batch.parse_outcome,
        ParseOutcomeV1::Partial { reason } if reason.contains("source byte cap")
    ));
    assert_eq!(
        batch.parsed_ranges,
        vec![SourceSpan {
            start_byte: 0,
            end_byte: parsed_end as u64,
        }]
    );
    assert_eq!(
        batch.unsupported_ranges,
        vec![SourceSpan {
            start_byte: parsed_end as u64,
            end_byte: source.len() as u64,
        }]
    );
    assert_eq!(batch.coverage.parsed_bytes, parsed_end as u64);
    assert_eq!(
        batch.coverage.unsupported_bytes,
        (source.len() - parsed_end) as u64
    );
    assert!(source.is_char_boundary(parsed_end));
    assert_eq!(&source[parsed_end..], "é\r\npub fn omitted_suffix() {}\r\n");
    assert!(!source.is_char_boundary(MAX_EXTRACTION_SOURCE_BYTES));

    let artifacts = DeterministicCodeChunker::new(
        file.generation_id.clone(),
        id::<RepositoryId>("repo.fixture"),
        id::<ChunkerRevision>("chunker.v1"),
    )
    .index_file_with_authority_from_extraction(&file, &extraction, &descriptor, &NeverCancelled)
    .expect("index bounded extraction")
    .0;

    let import = artifacts
        .imports
        .iter()
        .find(|row| row.imported_name.as_deref() == Some("HashMap"))
        .expect("eligible import evidence");
    assert_eq!(import.start_line, 2);
    assert_eq!(import.start_column, 4);
    assert_eq!(
        import.span,
        SourceSpan {
            start_byte: 33,
            end_byte: 58,
        }
    );
    assert!(artifacts.symbols.iter().any(|symbol| {
        symbol.simple_name == "alpha" && symbol.start_line == 5 && symbol.line_span == 3
    }));
    assert!(
        artifacts
            .symbols
            .iter()
            .all(|symbol| symbol.simple_name != "omitted_suffix")
    );
    assert!(artifacts.chunks.chunks.iter().all(|chunk| {
        chunk.anchor.source_span.end_byte <= parsed_end as u64
            && !chunk.text.as_str().contains("omitted_suffix")
    }));
}

#[test]
fn a_file_over_the_facts_budget_keeps_the_part_that_fits() {
    let source = RUST_SOURCE.repeat((MAX_EXTRACTION_SOURCE_BYTES / RUST_SOURCE.len()) + 2);
    let file = validated_rust_file(source.as_bytes());
    let extraction = ExtractionFixture::new()
        .unwrap()
        .parse(
            &file,
            &rust_descriptor(),
            &UninterruptibleCodeIndexControlV1,
        )
        .expect("bounded extraction succeeds");
    let batch = extraction.batch();
    assert!(matches!(
        &batch.parse_outcome,
        ParseOutcomeV1::Partial { reason } if reason.contains("facts")
    ));
    assert!(batch.coverage.symbols_extracted > 1000);
    assert!(batch.coverage.relations_extracted > 1000);
}
