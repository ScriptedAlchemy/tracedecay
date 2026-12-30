use tracedecay_code_index::chunks::IndexedFileV1;
use tracedecay_code_index::extract::{MAX_EXTRACTION_SOURCE_BYTES, ParseOutcomeV1};
use tracedecay_domain::SourceSpan;

use crate::production_orchestration::{ActiveControl, applying_owner};
use crate::support::{RUST_SOURCE, request};

fn indexed(source: &str) -> IndexedFileV1 {
    let generation = applying_owner()
        .build(
            request(&[("file.fixture", "src/lib.rs", "rust", source)]),
            None,
            &ActiveControl,
        )
        .expect("bounded extraction succeeds");
    let (_, file) = generation.analysis_coverage().next().expect("one file");
    file.clone()
}

fn partial_reason(file: &IndexedFileV1) -> &str {
    match &file.parse_outcome {
        ParseOutcomeV1::Partial { reason } => reason,
        other => panic!("expected partial evidence, found {other:?}"),
    }
}

/// The cap falls inside `é`, so parsing stops one byte earlier.
#[test]
fn a_source_over_the_cap_is_read_up_to_a_whole_character() {
    let mut source = RUST_SOURCE.replace('\n', "\r\n");
    source.push_str("// ");
    let parsed_end = MAX_EXTRACTION_SOURCE_BYTES - 1;
    source.push_str(&"x".repeat(parsed_end - source.len()));
    source.push_str("é\r\npub fn omitted_suffix() {}\r\n");
    assert!(!source.is_char_boundary(MAX_EXTRACTION_SOURCE_BYTES));

    let file = indexed(&source);
    assert!(file.truncated);
    assert!(partial_reason(&file).contains("source byte cap"));

    let import = file
        .imports
        .iter()
        .find(|row| row.imported_name.as_deref() == Some("HashMap"))
        .expect("eligible import evidence");
    assert_eq!(
        import.span,
        SourceSpan {
            start_byte: 33,
            end_byte: 58,
        }
    );
    assert!(file.symbols.iter().any(|symbol| {
        symbol.simple_name == "alpha" && symbol.start_line == 5 && symbol.line_span == 3
    }));
    assert!(file.symbols.iter().all(|symbol| {
        symbol.simple_name != "omitted_suffix" && symbol.span.end_byte <= parsed_end as u64
    }));
}

#[test]
fn a_file_over_the_facts_budget_keeps_the_part_that_fits() {
    let source = RUST_SOURCE.repeat((MAX_EXTRACTION_SOURCE_BYTES / RUST_SOURCE.len()) + 2);
    let file = indexed(&source);
    assert!(partial_reason(&file).contains("facts"));
    assert!(file.symbols.len() > 1000);
    assert!(file.edges.len() > 1000);
}
