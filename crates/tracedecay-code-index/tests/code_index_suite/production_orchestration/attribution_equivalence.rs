use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt::Write;
use std::sync::Arc;

use tracedecay_code_index::production::CodeIndexProductionOwnerV1;
use tracedecay_code_index::provider::{
    GenerationProviderCoverageV1, GenerationProviderReadV1, GenerationTestAttributionJoinReadPort,
};
use tracedecay_code_index::test_attribution::{
    GenerationTestJoinCoverageV1, GenerationTestJoinDispositionV1,
    GenerationTestJoinPartialReasonV1, GenerationTestJoinRecordV1, GenerationTestJoinV1,
    TestAttributionJoinInputCoverageV1, TestAttributionOccurrenceV1, TestAttributionWatermarkV1,
};
use tracedecay_domain::{
    ComponentVersion, GenerationTestAttributionV1, ProviderEvaluationStateV1, RelationEdgeKindV1,
    TestAttributionEvidenceClassV1, canonical_sha256,
};

use super::{ActiveControl, config, request_with_source};
use crate::support::id;

#[test]
fn indexed_test_traversal_preserves_complete_authority_and_digest() {
    // Many tests share a cyclic component with overlapping paths. A separate
    // self-cycle and isolated test exercise closures with no shared neighbors.
    let mut source = String::new();
    for node in 0..32 {
        writeln!(
            source,
            "fn node_{node}() {{ node_{}(); node_{}(); node_{}(); }}",
            (node + 1) % 32,
            (node + 2) % 32,
            (node + 3) % 32,
        )
        .unwrap();
    }
    for test in 0..64 {
        writeln!(source, "#[test] fn shared_{test}() {{ node_0(); }}").unwrap();
    }
    source.push_str("#[test] fn self_cycle() { self_cycle(); }\n#[test] fn isolated() {}\n");

    let owner = CodeIndexProductionOwnerV1::new(config()).unwrap();
    let generation = owner
        .build(
            request_with_source(
                "file.attribution.equivalence",
                1_100_000,
                "commit.attribution.equivalence",
                "tree.attribution.equivalence",
                &source,
            ),
            None,
            &ActiveControl,
        )
        .unwrap();
    let authority = generation.prepare_test_attribution(&ActiveControl).unwrap();
    let stale = authority.read_test_attribution(&id("generation.other"));
    assert_eq!(stale.provider_state, ProviderEvaluationStateV1::Stale);
    assert_eq!(stale.coverage, GenerationProviderCoverageV1::Unavailable);
    assert!(stale.evidence.is_none());
    let actual = authority.read_test_attribution(&generation.manifest().generation_id);
    let actual_join = actual.evidence.as_ref().unwrap();
    assert_eq!(actual_join.records.len(), 66);
    let bits = authority.root_words();
    let prepared = generation.prepare_test_attribution(&ActiveControl).unwrap();
    assert!(Arc::ptr_eq(&bits, &prepared.root_words()));
    assert_eq!(
        authority.retained_bytes(),
        actual_join.retained_bytes() + size_of_val(bits.as_ref()) as u64
    );
    let mut expected_roots = BTreeSet::new();
    for (id, symbol) in generation.symbols().symbols.iter().enumerate() {
        let is_test = symbol.kind == "function"
            && (symbol.simple_name.starts_with("shared_")
                || matches!(symbol.simple_name.as_str(), "self_cycle" | "isolated"));
        assert_eq!(
            bits[id / 64] & (1 << (id % 64)) != 0,
            is_test,
            "{}",
            symbol.qualified_name
        );
        if is_test {
            expected_roots.insert(symbol.occurrence.clone());
        }
    }
    assert_eq!(
        actual_join
            .records
            .iter()
            .map(|record| record.attribution.test_occurrence.clone())
            .collect::<Vec<_>>(),
        expected_roots.iter().cloned().collect::<Vec<_>>()
    );
    let mut shared = BTreeMap::new();
    for record in &actual_join.records {
        for binding in &record.covered_occurrences {
            if let Some(previous) = shared.insert(&binding.occurrence_id, binding) {
                assert!(Arc::ptr_eq(previous, binding));
            }
        }
    }
    assert!(
        shared.len()
            < actual_join
                .records
                .iter()
                .map(|r| r.covered_occurrences.len())
                .sum::<usize>()
    );
    assert!(
        generation
            .edges()
            .iter()
            .any(|edge| edge.kind == RelationEdgeKindV1::Calls)
    );
    assert!(
        generation
            .edges()
            .iter()
            .any(|edge| edge.kind == RelationEdgeKindV1::Annotates)
    );

    let files = generation
        .snapshot()
        .files
        .iter()
        .map(|file| (&file.file_occurrence_id, &file.content_digest))
        .collect::<BTreeMap<_, _>>();
    let mut occurrences = BTreeMap::new();
    for chunk in generation.chunks().chunks() {
        if let Some(occurrence) = &chunk.anchor.symbol_occurrence_id {
            occurrences.insert(
                occurrence.clone(),
                TestAttributionOccurrenceV1 {
                    occurrence_id: occurrence.clone(),
                    file_occurrence_id: chunk.anchor.file_occurrence_id.clone(),
                    content_digest: (*files[&chunk.anchor.file_occurrence_id]).clone(),
                },
            );
        }
    }
    let mut outgoing = BTreeMap::<_, Vec<_>>::new();
    for edge in generation.edges() {
        if occurrences.contains_key(&edge.from_occurrence)
            && occurrences.contains_key(&edge.to_occurrence)
        {
            outgoing
                .entry(edge.from_occurrence.clone())
                .or_default()
                .push(edge.to_occurrence.clone());
        }
    }
    let manifest = generation.manifest();
    let snapshot = generation.snapshot();
    let revision: ComponentVersion = id("code-index.test-attribution.conservative.v1");
    let evidence_class = TestAttributionEvidenceClassV1::ConservativeDependencyCandidates;
    let mut records = Vec::new();
    for root in expected_roots {
        let mut covered = BTreeSet::from([root.clone()]);
        let mut pending = VecDeque::from([root.clone()]);
        while let Some(occurrence) = pending.pop_front() {
            for destination in outgoing.get(&occurrence).into_iter().flatten() {
                if covered.insert(destination.clone()) {
                    pending.push_back(destination.clone());
                }
            }
        }
        records.push(GenerationTestJoinRecordV1 {
            test_occurrence: Some(occurrences[&root].clone()),
            covered_occurrences: covered
                .iter()
                .map(|id| Arc::new(occurrences[id].clone()))
                .collect(),
            disposition: GenerationTestJoinDispositionV1::Current { evidence_class },
            attribution: GenerationTestAttributionV1 {
                generation_id: manifest.generation_id.clone(),
                source_revision: snapshot.source_revision.clone(),
                test_occurrence: root,
                covered_occurrences: covered.into_iter().collect(),
                evidence_class,
                attribution_revision: revision.clone(),
            },
        });
    }
    let file_coverage = generation.coverage();
    let unknown = generation.edge_abstentions().len() as u64
        + file_coverage.files_partial
        + file_coverage.files_unsupported
        + file_coverage.ranges_unsupported;
    let eligible = records.len() as u64;
    let (provider_state, coverage, input, joined) = if unknown == 0 {
        (
            ProviderEvaluationStateV1::SupportedCompletedComplete,
            GenerationProviderCoverageV1::Complete {
                examined: eligible,
                eligible,
                excluded: 0,
            },
            TestAttributionJoinInputCoverageV1::Complete,
            GenerationTestJoinCoverageV1::Complete,
        )
    } else {
        let reason = "canonical graph or source coverage is incomplete".to_owned();
        (
            ProviderEvaluationStateV1::Partial,
            GenerationProviderCoverageV1::Partial {
                examined: eligible + unknown,
                eligible,
                excluded: 0,
                unknown,
                capped: false,
            },
            TestAttributionJoinInputCoverageV1::Partial {
                reason: reason.clone(),
            },
            GenerationTestJoinCoverageV1::Partial {
                reasons: vec![GenerationTestJoinPartialReasonV1::InputPartial { reason }],
            },
        )
    };
    let digest = canonical_sha256(&serde_json::json!({
        "domain": "tracedecay.test-attribution-evidence.v1",
        "generation_id": manifest.generation_id,
        "snapshot_digest": manifest.snapshot_digest,
        "content_identity": snapshot.content_identity,
        "source_revision": snapshot.source_revision,
        "attribution_revision": revision,
        "coverage": input,
        "attributions": records.iter().map(|record| &record.attribution).collect::<Vec<_>>(),
        "occurrences": occurrences.into_values().collect::<Vec<_>>(),
    }))
    .unwrap();
    assert_eq!(actual_join.test_watermark.evidence_digest, digest);
    let expected = GenerationProviderReadV1 {
        provider_state,
        coverage,
        evidence: Some(GenerationTestJoinV1 {
            generation_id: manifest.generation_id.clone(),
            code_snapshot_digest: manifest.snapshot_digest.clone(),
            code_content_identity: snapshot.content_identity.clone(),
            records,
            coverage: joined,
            test_watermark: TestAttributionWatermarkV1 {
                generation_id: manifest.generation_id.clone(),
                snapshot_digest: manifest.snapshot_digest.clone(),
                content_identity: snapshot.content_identity.clone(),
                source_revision: snapshot.source_revision.clone(),
                attribution_revision: revision,
                evidence_digest: digest,
                coverage: input,
            },
        }),
    };
    assert_eq!(
        serde_json::to_vec(&*actual).unwrap(),
        serde_json::to_vec(&expected).unwrap()
    );
}
