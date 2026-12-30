use std::collections::BTreeMap;

use tracedecay_code_index::chunks::{CodeFileIndexArtifactsV1, DeterministicCodeChunker};
use tracedecay_code_index::extract::NeverCancelled;
use tracedecay_code_index::extract::fixture::ExtractionFixture;
use tracedecay_code_index::production::UninterruptibleCodeIndexControlV1;
use tracedecay_domain::{
    ChunkerRevision, CodeSearchChunkGrainV1, CodeSearchChunkV1, ContentDigest, RepositoryId,
    SourceSpan, SymbolOccurrenceId,
};

use crate::support::{id, rust_descriptor, validated_rust_file};

const SOURCE: &str = r#"fn source_edit_execution_problem(error: String) -> Result<String, String> {
    Ok(error)
}

/// Convert a typed source-edit execution failure into its daemon response.
#[inline]
fn map_source_edit_execution_error(
    request_id: String,
    error: String,
) -> Result<String, String> {
    match source_edit_execution_problem(error) {
        Ok(problem) => Ok(format!("{request_id}:{problem}")),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
fn following_function() {}
"#;

const NESTED_SOURCE: &str = r#"mod outer {
    mod inner {
        struct Repeated;
        #[cfg(unix)]
        impl Repeated {
            fn run() {}
        }
        #[cfg(not(unix))]
        impl Repeated {
            fn run() {}
        }
    }
}
"#;

fn index_rust_source(source: &str) -> CodeFileIndexArtifactsV1 {
    let file = validated_rust_file(source.as_bytes());
    let descriptor = rust_descriptor();
    let extraction = ExtractionFixture::new()
        .unwrap()
        .parse(&file, &descriptor, &UninterruptibleCodeIndexControlV1)
        .expect("extract Rust source");
    DeterministicCodeChunker::new(
        file.generation_id.clone(),
        id::<RepositoryId>("repo.fixture"),
        id::<ChunkerRevision>("chunker.v1"),
    )
    .index_file_with_authority_from_extraction(&file, &extraction, &descriptor, &NeverCancelled)
    .expect("index Rust source")
    .0
}

fn published_symbol_spans(
    artifacts: &CodeFileIndexArtifactsV1,
) -> BTreeMap<SymbolOccurrenceId, SourceSpan> {
    let mut published_spans = BTreeMap::<SymbolOccurrenceId, SourceSpan>::new();
    for chunk in &artifacts.chunks.chunks {
        let Some(symbol) = &chunk.anchor.symbol_occurrence_id else {
            continue;
        };
        published_spans
            .entry(symbol.clone())
            .and_modify(|span| {
                span.start_byte = span.start_byte.min(chunk.anchor.source_span.start_byte);
                span.end_byte = span.end_byte.max(chunk.anchor.source_span.end_byte);
            })
            .or_insert(chunk.anchor.source_span);
    }
    published_spans
}

fn assert_symbol_digests_cover_published_spans(source: &str, artifacts: &CodeFileIndexArtifactsV1) {
    let published_spans = published_symbol_spans(artifacts);
    assert!(!artifacts.symbols.is_empty(), "fixture publishes symbols");
    for symbol in &artifacts.symbols {
        let span = published_spans
            .get(&symbol.occurrence)
            .unwrap_or_else(|| panic!("{} has a published source span", symbol.qualified_name));
        let observed = ContentDigest::of_bytes(
            &source.as_bytes()[span.start_byte as usize..span.end_byte as usize],
        );
        assert_eq!(
            observed, symbol.content_digest,
            "{} digest must cover its recorded source span {span:?}",
            symbol.qualified_name
        );
    }
}

#[test]
fn published_symbol_digests_cover_their_recorded_source_spans() {
    assert_symbol_digests_cover_published_spans(SOURCE, &index_rust_source(SOURCE));
}

fn bodies(artifacts: &CodeFileIndexArtifactsV1) -> Vec<&CodeSearchChunkV1> {
    artifacts
        .chunks
        .chunks
        .iter()
        .filter(|chunk| {
            matches!(
                chunk.anchor.grain,
                CodeSearchChunkGrainV1::SymbolBody | CodeSearchChunkGrainV1::SymbolMember
            )
        })
        .map(|chunk| chunk.as_ref())
        .collect()
}

#[test]
fn nested_symbol_identities_and_parent_spans_survive_leading_line_shift() {
    let shifted_source = format!("\n{NESTED_SOURCE}");
    let base = index_rust_source(NESTED_SOURCE);
    let shifted = index_rust_source(&shifted_source);
    for (source, artifacts) in [(NESTED_SOURCE, &base), (shifted_source.as_str(), &shifted)] {
        assert_symbol_digests_cover_published_spans(source, artifacts);
        let chunks = bodies(artifacts);
        let [
            outer,
            inner,
            _,
            first_impl,
            first_attribute,
            first_method,
            second_impl,
            second_attribute,
            second_method,
        ] = chunks.as_slice()
        else {
            panic!(
                "expected nine nested declarations and attributes, got {}",
                chunks.len()
            );
        };
        for (parent, child) in [
            (outer, inner),
            (inner, first_impl),
            (inner, second_impl),
            (first_impl, first_attribute),
            (first_impl, first_method),
            (second_impl, second_attribute),
            (second_impl, second_method),
        ] {
            assert_eq!(child.anchor.grain, CodeSearchChunkGrainV1::SymbolMember);
            assert_eq!(child.anchor.parent_chunk_id.as_ref(), Some(&parent.id));
            assert!(parent.anchor.source_span.start_byte <= child.anchor.source_span.start_byte);
            assert!(child.anchor.source_span.end_byte <= parent.anchor.source_span.end_byte);
        }
        for (kind, name) in [
            ("impl", "src/lib.rs::outer::inner::Repeated"),
            ("method", "src/lib.rs::outer::inner::Repeated::run"),
        ] {
            let matches = artifacts
                .symbols
                .iter()
                .filter(|s| s.kind == kind && s.qualified_name == name)
                .collect::<Vec<_>>();
            assert_eq!(matches.len(), 2, "{name}");
            assert_ne!(matches[0].occurrence, matches[1].occurrence);
            assert_ne!(matches[0].identity, matches[1].identity);
        }
    }
    assert_eq!(base.symbols.len(), shifted.symbols.len());
    for (before, after) in base.symbols.iter().zip(&shifted.symbols) {
        assert_eq!(before.occurrence, after.occurrence);
        assert_eq!(before.identity, after.identity);
        assert_eq!(before.content_digest, after.content_digest);
        assert_eq!(before.start_line + 1, after.start_line);
        assert_eq!(before.line_span, after.line_span);
    }
    for (before, after) in bodies(&base).into_iter().zip(bodies(&shifted)) {
        assert_eq!(before.id, after.id);
        assert_eq!(
            before.anchor.source_span.start_byte + 1,
            after.anchor.source_span.start_byte
        );
        assert_eq!(
            before.anchor.source_span.end_byte + 1,
            after.anchor.source_span.end_byte
        );
    }
}

#[test]
fn unicode_whitespace_widens_only_the_abutting_body_and_preserves_chunk_ids() {
    let first = "fn first(&self) {}";
    let second = "fn second(&self) {}";
    let third = "fn third() {}";
    let implementation = format!("impl Inner {{\n        {first}\n        {second}\n    }}");
    let outer = format!("mod outer {{\n    {implementation}\n}}\u{2003}\u{00a0}\u{3000}");
    let next = format!("mod next {{\n    {third}\n}}");
    let source = format!("{outer}{next}");
    let trailing = "\u{2028}\u{2029}";
    let base = index_rust_source(&source);
    let changed = index_rust_source(&format!("{source}{trailing}"));
    for artifacts in [&base, &changed] {
        artifacts.chunks.validate().expect("valid chunks");
        assert!(
            artifacts
                .chunks
                .chunks
                .iter()
                .all(|chunk| chunk.anchor.grain != CodeSearchChunkGrainV1::FileWindow)
        );
    }
    let expected = [
        outer.as_str(),
        implementation.as_str(),
        first,
        second,
        next.as_str(),
        third,
    ];
    let original = bodies(&base);
    assert_eq!(original.len(), expected.len());
    for (body, text) in original.iter().zip(expected) {
        let start = source.find(text).unwrap() as u64;
        assert_eq!(body.text.as_str(), text);
        assert_eq!(
            body.anchor.source_span,
            SourceSpan {
                start_byte: start,
                end_byte: start + text.len() as u64
            }
        );
    }
    let widened = &original[4].id;
    let by_id = changed
        .chunks
        .chunks
        .iter()
        .map(|row| (&row.id, row))
        .collect::<BTreeMap<_, _>>();
    assert_eq!(by_id.len(), base.chunks.chunks.len());
    for chunk in &base.chunks.chunks {
        let after = by_id[&chunk.id];
        let mut expected = chunk.anchor.source_span;
        if &chunk.id == widened {
            expected.end_byte += trailing.len() as u64;
            assert_eq!(after.text.as_str(), format!("{next}{trailing}"));
        }
        assert_eq!(chunk.anchor.grain, after.anchor.grain);
        assert_eq!(after.anchor.source_span, expected);
    }
}
