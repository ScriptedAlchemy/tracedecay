use std::fmt::Debug;

use tracedecay_code_index::lineage::{
    ABSTAIN_AMBIGUOUS_CONTENT_MATCH, ABSTAIN_CANDIDATE_COUNT_MISMATCH, GenerationSymbolIndexV1,
    LineageSymbolRecordV1, SymbolLineageResolver,
};
use tracedecay_code_index::lineage::{LineageConfidenceKindV1, LineageKindV1, LineageMethodV1};
use tracedecay_domain::{
    CodeGenerationId, ComplexityAnalysisV1, ContentDigest, FileIdentityDigest,
    SymbolIdentityDigest, SymbolOccurrenceId,
};

use tracedecay_domain::test_fixtures::id;

fn digest<T>(byte: char) -> T
where
    T: TryFrom<String>,
    <T as TryFrom<String>>::Error: Debug,
{
    id(&format!("sha256:{}", byte.to_string().repeat(64)))
}

fn generation(sequence: u64) -> CodeGenerationId {
    id(&format!("generation.v1.aaaaaaaa.{sequence:08}"))
}

fn symbol(
    occurrence: &str,
    identity: char,
    qualified_name: &str,
    file_identity: char,
    content: char,
) -> LineageSymbolRecordV1 {
    LineageSymbolRecordV1 {
        occurrence: id::<SymbolOccurrenceId>(occurrence),
        identity: digest::<SymbolIdentityDigest>(identity),
        qualified_name: qualified_name.to_owned(),
        simple_name: qualified_name
            .rsplit("::")
            .next()
            .unwrap_or(qualified_name)
            .to_owned(),
        kind: "function".to_owned(),
        visibility: "private".to_owned(),
        branches: 0,
        loops: 0,
        max_nesting: 0,
        complexity_analysis: ComplexityAnalysisV1::Complete,
        line_span: 1,
        start_line: 0,
        signature: None,
        docstring: None,
        is_async: false,
        derives: Vec::new(),
        skip_test_coverage: false,
        file_identity: digest::<FileIdentityDigest>(file_identity),
        content_digest: digest::<ContentDigest>(content),
    }
}

fn index(sequence: u64, symbols: Vec<LineageSymbolRecordV1>) -> GenerationSymbolIndexV1 {
    GenerationSymbolIndexV1::new(
        generation(sequence),
        symbols.into_iter().map(std::sync::Arc::new).collect(),
    )
    .expect("canonical symbol index")
}

#[test]
fn content_digest_without_continuity_abstains() {
    let prior = index(
        1,
        vec![symbol(
            "symbol.prior",
            'a',
            "crate::unrelated_prior",
            'f',
            '0',
        )],
    );
    let current = index(
        2,
        vec![symbol(
            "symbol.current",
            'b',
            "crate::unrelated_current",
            'e',
            '0',
        )],
    );

    let candidates = SymbolLineageResolver::new()
        .resolve(&prior, &current)
        .expect("lineage resolution remains explicit");

    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].method, LineageMethodV1::DeclaredAbstention);
    assert_eq!(candidates[0].confidence, LineageConfidenceKindV1::Abstained);
    assert!(candidates[0].evidence.prior_digest.is_none());
}

#[test]
fn possible_split_abstains_for_each_current_symbol_instead_of_consuming_one_ancestor() {
    let prior = index(
        1,
        vec![symbol("symbol.prior", 'a', "crate::shared", 'f', '0')],
    );
    let current = index(
        2,
        vec![
            symbol("symbol.current.one", 'b', "crate::shared", 'f', '1'),
            symbol("symbol.current.two", 'c', "crate::shared", 'f', '2'),
        ],
    );

    let candidates = SymbolLineageResolver::new()
        .resolve(&prior, &current)
        .expect("lineage resolves");

    assert_eq!(candidates.len(), 2);
    for candidate in candidates {
        assert_eq!(candidate.method, LineageMethodV1::DeclaredAbstention);
        assert_eq!(candidate.confidence, LineageConfidenceKindV1::Abstained);
        assert_ne!(candidate.kind, LineageKindV1::Split);
        let abstention = candidate.abstention.expect("abstention evidence");
        assert_eq!(abstention.reason, ABSTAIN_CANDIDATE_COUNT_MISMATCH);
        assert_eq!(abstention.candidate_count, 2);
        assert!(candidate.evidence.prior_digest.is_none());
    }
}

#[test]
fn possible_merge_abstains_with_all_prior_alternatives() {
    let prior = index(
        1,
        vec![
            symbol("symbol.prior.one", 'a', "crate::shared", 'f', '0'),
            symbol("symbol.prior.two", 'b', "crate::shared", 'f', '1'),
        ],
    );
    let current = index(
        2,
        vec![symbol("symbol.current", 'c', "crate::shared", 'f', '2')],
    );

    let candidates = SymbolLineageResolver::new()
        .resolve(&prior, &current)
        .expect("lineage resolves");

    assert_eq!(candidates.len(), 1);
    let candidate = &candidates[0];
    assert_eq!(candidate.method, LineageMethodV1::DeclaredAbstention);
    assert_eq!(candidate.confidence, LineageConfidenceKindV1::Abstained);
    assert_ne!(candidate.kind, LineageKindV1::Merged);
    assert_eq!(candidate.alternatives.len(), 1);
    let abstention = candidate.abstention.as_ref().expect("abstention evidence");
    assert_eq!(abstention.reason, ABSTAIN_CANDIDATE_COUNT_MISMATCH);
    assert_eq!(abstention.candidate_count, 2);
}

#[test]
fn same_name_precedes_same_file_and_consumes_each_content_prior_once() {
    let prior = index(
        1,
        vec![
            symbol("symbol.prior.name", 'a', "crate::shared", '1', '0'),
            symbol("symbol.prior.file", 'b', "crate::renamed", '2', '0'),
        ],
    );
    let current = index(
        2,
        vec![
            symbol("symbol.current.two", 'd', "crate::shared", '2', '0'),
            symbol("symbol.current.one", 'c', "crate::shared", '2', '0'),
        ],
    );

    let candidates = SymbolLineageResolver::new()
        .resolve(&prior, &current)
        .expect("lineage resolves");

    assert_eq!(candidates.len(), 2);
    let by_name = &candidates[0];
    assert_eq!(by_name.current_occurrence.as_str(), "symbol.current.one");
    assert_eq!(by_name.prior_occurrence.as_str(), "symbol.prior.name");
    assert_eq!(by_name.kind, LineageKindV1::Moved);
    assert_eq!(by_name.method, LineageMethodV1::ContentDigestMatch);
    assert_eq!(by_name.confidence, LineageConfidenceKindV1::Structural);
    assert_eq!(
        by_name.alternatives,
        vec![id::<SymbolOccurrenceId>("symbol.prior.file")]
    );
    assert!(by_name.abstention.is_none());

    let by_file = &candidates[1];
    assert_eq!(by_file.current_occurrence.as_str(), "symbol.current.two");
    assert_eq!(by_file.prior_occurrence.as_str(), "symbol.prior.file");
    assert_eq!(by_file.kind, LineageKindV1::Renamed);
    assert_eq!(by_file.method, LineageMethodV1::ContentDigestMatch);
    assert_eq!(by_file.confidence, LineageConfidenceKindV1::Exact);
    assert!(by_file.alternatives.is_empty());
    assert!(by_file.abstention.is_none());
}

#[test]
fn same_file_rename_with_other_content_matches_is_structural() {
    let prior = index(
        1,
        vec![
            symbol("symbol.prior.c", 'c', "crate::third", '3', '0'),
            symbol("symbol.prior.b", 'b', "crate::old", '2', '0'),
            symbol("symbol.prior.a", 'a', "crate::first", '1', '0'),
        ],
    );
    let current = index(
        2,
        vec![symbol("symbol.current", 'd', "crate::new", '2', '0')],
    );

    let candidates = SymbolLineageResolver::new()
        .resolve(&prior, &current)
        .unwrap();

    assert_eq!(candidates.len(), 1);
    let renamed = &candidates[0];
    assert_eq!(renamed.prior_occurrence.as_str(), "symbol.prior.b");
    assert_eq!(renamed.kind, LineageKindV1::Renamed);
    assert_eq!(renamed.method, LineageMethodV1::ContentDigestMatch);
    assert_eq!(renamed.confidence, LineageConfidenceKindV1::Structural);
    assert_eq!(
        renamed.alternatives,
        ["symbol.prior.a", "symbol.prior.c"].map(id::<SymbolOccurrenceId>)
    );
    assert!(renamed.abstention.is_none());
}

#[test]
fn earlier_content_match_consumes_the_prior_of_a_later_exact_match() {
    let prior = index(1, vec![symbol("symbol.prior", 'a', "crate::old", 'f', '0')]);
    let current = index(
        2,
        vec![
            symbol("symbol.current.two", 'a', "crate::old", 'f', '0'),
            symbol("symbol.current.one", 'b', "crate::new", 'f', '0'),
        ],
    );

    let candidates = SymbolLineageResolver::new()
        .resolve(&prior, &current)
        .unwrap();

    assert_eq!(candidates.len(), 1);
    let renamed = &candidates[0];
    assert_eq!(renamed.current_occurrence.as_str(), "symbol.current.one");
    assert_eq!(renamed.prior_occurrence.as_str(), "symbol.prior");
    assert_eq!(renamed.method, LineageMethodV1::ContentDigestMatch);
    assert_eq!(renamed.kind, LineageKindV1::Renamed);
    assert_eq!(renamed.confidence, LineageConfidenceKindV1::Exact);
    assert_eq!(renamed.evidence.prior_digest, Some(digest('0')));
    assert!(renamed.alternatives.is_empty());
}

#[test]
fn count_mismatch_includes_the_already_consumed_prior() {
    let prior = index(
        1,
        vec![
            symbol("symbol.prior.c", 'c', "crate::shared", 'f', '2'),
            symbol("symbol.prior.b", 'b', "crate::shared", 'f', '1'),
            symbol("symbol.prior.a", 'a', "crate::shared", 'f', '0'),
        ],
    );
    let current = index(
        2,
        vec![
            symbol("symbol.current.two", 'd', "crate::shared", 'f', '3'),
            symbol("symbol.current.one", 'b', "crate::shared", 'f', '4'),
        ],
    );

    let candidates = SymbolLineageResolver::new()
        .resolve(&prior, &current)
        .unwrap();

    assert_eq!(candidates.len(), 2);
    let exact = &candidates[0];
    assert_eq!(exact.current_occurrence.as_str(), "symbol.current.one");
    assert_eq!(exact.prior_occurrence.as_str(), "symbol.prior.b");
    assert_eq!(exact.method, LineageMethodV1::ExactIdentityTuple);
    assert_eq!(exact.confidence, LineageConfidenceKindV1::Exact);
    assert_eq!(exact.evidence.prior_digest, Some(digest('1')));
    assert_eq!(exact.evidence.current_digest, Some(digest('4')));
    assert!(exact.alternatives.is_empty());

    let mismatch = &candidates[1];
    assert_eq!(mismatch.current_occurrence.as_str(), "symbol.current.two");
    assert_eq!(mismatch.prior_occurrence.as_str(), "symbol.prior.a");
    assert_eq!(
        mismatch.alternatives,
        ["symbol.prior.b", "symbol.prior.c"].map(id::<SymbolOccurrenceId>)
    );
    let abstention = mismatch.abstention.as_ref().unwrap();
    assert_eq!(abstention.reason, ABSTAIN_CANDIDATE_COUNT_MISMATCH);
    assert_eq!(abstention.candidate_count, 3);
    assert!(mismatch.evidence.prior_digest.is_none());
    assert_eq!(mismatch.evidence.current_digest, Some(digest('3')));
}

#[test]
fn repeated_content_ambiguity_leaves_both_priors_available() {
    let prior = index(
        1,
        vec![
            symbol("symbol.prior.two", 'b', "crate::two", 'f', '0'),
            symbol("symbol.prior.one", 'a', "crate::one", 'f', '0'),
        ],
    );
    let current = index(
        2,
        vec![
            symbol("symbol.current.two", 'd', "crate::other", 'f', '0'),
            symbol("symbol.current.one", 'c', "crate::new", 'f', '0'),
        ],
    );

    let candidates = SymbolLineageResolver::new()
        .resolve(&prior, &current)
        .unwrap();

    assert_eq!(candidates.len(), 2);
    for (candidate, occurrence) in candidates
        .iter()
        .zip(["symbol.current.one", "symbol.current.two"])
    {
        assert_eq!(candidate.current_occurrence.as_str(), occurrence);
        assert_eq!(candidate.prior_occurrence.as_str(), "symbol.prior.one");
        assert_eq!(
            candidate.alternatives,
            [id::<SymbolOccurrenceId>("symbol.prior.two")]
        );
        assert_eq!(candidate.method, LineageMethodV1::DeclaredAbstention);
        let abstention = candidate.abstention.as_ref().unwrap();
        assert_eq!(abstention.reason, ABSTAIN_AMBIGUOUS_CONTENT_MATCH);
        assert_eq!(abstention.candidate_count, 2);
        assert!(candidate.evidence.prior_digest.is_none());
        assert_eq!(candidate.evidence.current_digest, Some(digest('0')));
    }
}
