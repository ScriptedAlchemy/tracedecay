use std::borrow::Borrow;
use std::cell::Cell;
use std::sync::Arc;

use tracedecay_code_index::generations::GenerationPlanner;
use tracedecay_code_index::intake::{CodeIndexIntake, SnapshotCodeIntake};
use tracedecay_code_index::languages::StaticLanguageRegistry;
use tracedecay_code_index::production::UninterruptibleCodeIndexControlV1;
use tracedecay_code_index::provider::{
    GenerationProviderContractErrorV1, GenerationProviderCoverageV1, GenerationProviderReadV1,
};
use tracedecay_code_index::test_attribution::{
    GenerationTestJoinCoverageV1, GenerationTestJoinDispositionV1, GenerationTestJoinErrorV1,
    GenerationTestJoinV1, TestAttributionClaimV1, TestAttributionJoinInputCoverageV1,
    TestAttributionOccurrenceV1, TestAttributionSealV1, TestAttributionWatermarkV1,
};
use tracedecay_domain::{
    CodeGenerationManifestV1, CodeSnapshotFileV1, CodeSnapshotV1, ContentDigest,
    GenerationTestAttributionV1, ManifestDigest, ProviderEvaluationStateV1,
    SnapshotFileDispositionV1, TestAttributionEvidenceClassV1, UtcMicros,
};

use super::support::{id, registry, rust_descriptor};
use tracedecay_code_index::intake::ValidatedCodeSnapshotV1;

fn content(byte: char) -> ContentDigest {
    id(&format!("sha256:{}", byte.to_string().repeat(64)))
}

fn manifest_digest(byte: char) -> ManifestDigest {
    id(&format!("sha256:{}", byte.to_string().repeat(64)))
}

fn generation() -> (ValidatedCodeSnapshotV1, CodeGenerationManifestV1) {
    let snapshot = CodeSnapshotV1 {
        repository: id("repository.fixture"),
        worktree: Some(id("worktree.fixture")),
        reference: Some(id("ref.main")),
        source_revision: Some(id("commit.fixture")),
        content_identity: content('f'),
        captured_at: UtcMicros(10),
        files: vec![
            CodeSnapshotFileV1 {
                file_occurrence_id: id("file.source"),
                logical_path: "src/lib.rs".to_owned(),
                language: Some(id("rust")),
                content_digest: content('a'),
                disposition: SnapshotFileDispositionV1::Present,
            },
            CodeSnapshotFileV1 {
                file_occurrence_id: id("file.test"),
                logical_path: "tests/lib_test.rs".to_owned(),
                language: Some(id("rust")),
                content_digest: content('b'),
                disposition: SnapshotFileDispositionV1::Present,
            },
        ],
        omitted_sources: Vec::new(),
    };
    let intake = SnapshotCodeIntake::new(registry(), UtcMicros(20));
    let validated = intake
        .validate(snapshot)
        .expect("validated fixture snapshot");
    let (manifest, _) = GenerationPlanner::new(
        id("project.fixture"),
        id("repository.fixture"),
        StaticLanguageRegistry::try_from_descriptors(vec![rust_descriptor()]).unwrap(),
        id("chunker.v1"),
    )
    .plan_build(
        &validated,
        None,
        &Default::default(),
        UtcMicros(30),
        &UninterruptibleCodeIndexControlV1,
    )
    .expect("sealed fixture generation");
    (validated, manifest)
}

fn watermark(
    snapshot: &ValidatedCodeSnapshotV1,
    manifest: &CodeGenerationManifestV1,
    coverage: TestAttributionJoinInputCoverageV1,
    attributions: &[GenerationTestAttributionV1],
    occurrences: &[TestAttributionOccurrenceV1],
) -> TestAttributionWatermarkV1 {
    produce(
        manifest,
        snapshot,
        attributions,
        occurrences,
        TestAttributionSealV1::Issue {
            revision: id("test-map.v1"),
            coverage,
        },
    )
    .unwrap()
    .test_watermark
}

fn produce(
    manifest: &CodeGenerationManifestV1,
    snapshot: &ValidatedCodeSnapshotV1,
    claims: &[GenerationTestAttributionV1],
    occurrences: &[TestAttributionOccurrenceV1],
    seal: TestAttributionSealV1<'_>,
) -> Result<GenerationTestJoinV1, GenerationTestJoinErrorV1> {
    let ordinal = |id: &tracedecay_domain::SymbolOccurrenceId| {
        occurrences.iter().position(|row| &row.occurrence_id == id)
    };
    let claims = claims
        .iter()
        .map(|claim| TestAttributionClaimV1 {
            attribution: claim.clone(),
            test_row: ordinal(&claim.test_occurrence),
            covered_rows: claim
                .covered_occurrences
                .iter()
                .filter_map(ordinal)
                .collect(),
        })
        .collect();
    let rows = occurrences
        .iter()
        .cloned()
        .map(Arc::new)
        .collect::<Vec<_>>();
    GenerationTestJoinV1::produce(manifest, snapshot, claims, &rows, seal, &|| false)
}

fn join(
    manifest: &CodeGenerationManifestV1,
    snapshot: &ValidatedCodeSnapshotV1,
    claims: &[GenerationTestAttributionV1],
    occurrences: &[TestAttributionOccurrenceV1],
    mark: &TestAttributionWatermarkV1,
) -> Result<GenerationTestJoinV1, GenerationTestJoinErrorV1> {
    produce(
        manifest,
        snapshot,
        claims,
        occurrences,
        TestAttributionSealV1::Verify(mark),
    )
}

fn occurrences() -> Vec<TestAttributionOccurrenceV1> {
    vec![
        TestAttributionOccurrenceV1 {
            occurrence_id: id("symbol.source"),
            file_occurrence_id: id("file.source"),
            content_digest: content('a'),
        },
        TestAttributionOccurrenceV1 {
            occurrence_id: id("symbol.test"),
            file_occurrence_id: id("file.test"),
            content_digest: content('b'),
        },
    ]
}

fn attribution(
    generation: &CodeGenerationManifestV1,
    evidence_class: TestAttributionEvidenceClassV1,
) -> GenerationTestAttributionV1 {
    GenerationTestAttributionV1 {
        generation_id: generation.generation_id.clone(),
        source_revision: Some(id("commit.fixture")),
        test_occurrence: id("symbol.test"),
        covered_occurrences: vec![id("symbol.source")],
        evidence_class,
        attribution_revision: id("test-map.v1"),
    }
}

#[test]
fn every_declared_attribution_evidence_class_stays_typed() {
    let (snapshot, manifest) = generation();
    let classes = [
        TestAttributionEvidenceClassV1::ConservativeDependencyCandidates,
        TestAttributionEvidenceClassV1::ObservedCoverageCandidates,
        TestAttributionEvidenceClassV1::PredictiveRankedCandidates,
        TestAttributionEvidenceClassV1::StaleEvidence,
        TestAttributionEvidenceClassV1::UnknownUnsupported,
    ];
    let attributions: Vec<_> = classes
        .iter()
        .copied()
        .map(|class| attribution(&manifest, class))
        .collect();
    let occurrence_evidence = occurrences();

    let joined = join(
        &manifest,
        &snapshot,
        &attributions,
        &occurrence_evidence,
        &watermark(
            &snapshot,
            &manifest,
            TestAttributionJoinInputCoverageV1::Complete,
            &attributions,
            &occurrence_evidence,
        ),
    )
    .expect("all evidence classes remain representable");

    assert_eq!(joined.records.len(), classes.len());
    assert_eq!(
        joined
            .records
            .iter()
            .filter(|record| matches!(
                record.disposition,
                GenerationTestJoinDispositionV1::Current { .. }
            ))
            .count(),
        3
    );
    assert!(joined.records.iter().any(|record| matches!(
        record.disposition,
        GenerationTestJoinDispositionV1::StaleEvidence
    )));
    assert!(joined.records.iter().any(|record| matches!(
        record.disposition,
        GenerationTestJoinDispositionV1::UnknownUnsupported
    )));
    assert!(matches!(
        joined.coverage,
        GenerationTestJoinCoverageV1::Partial { .. }
    ));
}

#[test]
fn tampered_evidence_digest_never_binds_attribution_as_current() {
    let (snapshot, manifest) = generation();
    let attributions = vec![attribution(
        &manifest,
        TestAttributionEvidenceClassV1::ObservedCoverageCandidates,
    )];
    let occurrence_evidence = occurrences();
    let mut evidence = watermark(
        &snapshot,
        &manifest,
        TestAttributionJoinInputCoverageV1::Complete,
        &attributions,
        &occurrence_evidence,
    );
    let mut altered = occurrence_evidence.clone();
    altered[0].content_digest = content('c');
    assert_eq!(
        join(&manifest, &snapshot, &attributions, &altered, &evidence),
        Err(GenerationTestJoinErrorV1::StaleAttributionWatermark)
    );
    let mut unsealed = manifest.clone();
    unsealed.seal.expected_digest = manifest_digest('8');
    assert_eq!(
        join(
            &unsealed,
            &snapshot,
            &attributions,
            &occurrence_evidence,
            &evidence
        ),
        Err(GenerationTestJoinErrorV1::StaleGenerationWatermark)
    );
    evidence.evidence_digest = manifest_digest('8');

    assert_eq!(
        join(
            &manifest,
            &snapshot,
            &attributions,
            &occurrence_evidence,
            &evidence,
        ),
        Err(GenerationTestJoinErrorV1::StaleAttributionWatermark)
    );
}

#[test]
fn attribution_evidence_digest_is_canonical_across_input_order() {
    let (snapshot, manifest) = generation();
    let attributions = vec![
        attribution(
            &manifest,
            TestAttributionEvidenceClassV1::ObservedCoverageCandidates,
        ),
        attribution(
            &manifest,
            TestAttributionEvidenceClassV1::ConservativeDependencyCandidates,
        ),
    ];
    let occurrences = occurrences();
    let watermark = watermark(
        &snapshot,
        &manifest,
        TestAttributionJoinInputCoverageV1::Complete,
        &attributions,
        &occurrences,
    );
    let mut owned_reference = attributions.clone();
    owned_reference.sort_by_key(|attribution| attribution.evidence_class);
    let legacy_digest = tracedecay_domain::canonical_sha256(&serde_json::json!({
        "domain": "tracedecay.test-attribution-evidence.v1",
        "generation_id": watermark.generation_id,
        "snapshot_digest": watermark.snapshot_digest,
        "content_identity": watermark.content_identity,
        "source_revision": watermark.source_revision,
        "attribution_revision": watermark.attribution_revision,
        "coverage": watermark.coverage,
        "attributions": owned_reference,
        "occurrences": occurrences,
    }))
    .unwrap();
    assert_eq!(watermark.evidence_digest, legacy_digest);
    let mut reversed_attributions = attributions.clone();
    reversed_attributions.reverse();
    let mut reversed_occurrences = occurrences.clone();
    reversed_occurrences.reverse();

    let joined = join(
        &manifest,
        &snapshot,
        &attributions,
        &occurrences,
        &watermark,
    )
    .unwrap();
    let reversed = join(
        &manifest,
        &snapshot,
        &reversed_attributions,
        &reversed_occurrences,
        &watermark,
    )
    .unwrap();
    assert_eq!(
        serde_json::to_vec(&joined).unwrap(),
        serde_json::to_vec(&reversed).unwrap()
    );
    assert_eq!(joined.test_watermark.evidence_digest, legacy_digest);
    assert_eq!(reversed.test_watermark.evidence_digest, legacy_digest);
    assert_eq!(joined.retained_bytes(), reversed.retained_bytes());
}

#[test]
fn generation_source_and_content_drift_are_typed_partial_not_current() {
    let (snapshot, manifest) = generation();
    let mut stale_generation = attribution(
        &manifest,
        TestAttributionEvidenceClassV1::ConservativeDependencyCandidates,
    );
    stale_generation.generation_id = id("generation.other");
    let mut stale_source = attribution(
        &manifest,
        TestAttributionEvidenceClassV1::ObservedCoverageCandidates,
    );
    stale_source.source_revision = Some(id("commit.other"));
    let current = attribution(
        &manifest,
        TestAttributionEvidenceClassV1::PredictiveRankedCandidates,
    );
    let mut wrong_revision = current.clone();
    wrong_revision.attribution_revision = id("test-map.v2");
    let mut occurrence_evidence = occurrences();
    occurrence_evidence[0].content_digest = content('c');
    let attributions = vec![stale_generation, stale_source, wrong_revision, current];

    let joined = join(
        &manifest,
        &snapshot,
        &attributions,
        &occurrence_evidence,
        &watermark(
            &snapshot,
            &manifest,
            TestAttributionJoinInputCoverageV1::Partial {
                reason: "coverage collector truncated".to_owned(),
            },
            &attributions,
            &occurrence_evidence,
        ),
    )
    .expect("drift remains typed evidence");

    assert!(matches!(
        joined.coverage,
        GenerationTestJoinCoverageV1::Partial { .. }
    ));
    assert!(joined.records.iter().any(|record| matches!(
        record.disposition,
        GenerationTestJoinDispositionV1::StaleGeneration { .. }
    )));
    assert!(joined.records.iter().any(|record| matches!(
        record.disposition,
        GenerationTestJoinDispositionV1::StaleSourceRevision { .. }
    )));
    assert!(joined.records.iter().any(|record| matches!(
        &record.disposition,
        GenerationTestJoinDispositionV1::AttributionRevisionMismatch { expected, observed }
            if expected.as_str() == "test-map.v1" && observed.as_str() == "test-map.v2"
    )));
    assert!(joined.records.iter().any(|record| matches!(
        &record.disposition,
        GenerationTestJoinDispositionV1::StaleContent { occurrence_id, expected, observed }
            if occurrence_id.as_str() == "symbol.source" && *expected == content('a') && *observed == content('c')
    )));
    assert!(joined.records.iter().all(|record| !matches!(
        record.disposition,
        GenerationTestJoinDispositionV1::Current { .. }
    )));
}

#[test]
fn records_covering_one_occurrence_share_a_single_resident_copy() {
    let (snapshot, manifest) = generation();
    let attributions = vec![
        attribution(
            &manifest,
            TestAttributionEvidenceClassV1::ObservedCoverageCandidates,
        ),
        attribution(
            &manifest,
            TestAttributionEvidenceClassV1::ConservativeDependencyCandidates,
        ),
    ];
    let occurrence_evidence = occurrences();
    let joined = join(
        &manifest,
        &snapshot,
        &attributions,
        &occurrence_evidence,
        &watermark(
            &snapshot,
            &manifest,
            TestAttributionJoinInputCoverageV1::Complete,
            &attributions,
            &occurrence_evidence,
        ),
    )
    .expect("joined attribution");

    let mut changed = joined.clone();
    let claim = &mut changed.records[0].attribution;
    let old = claim.generation_id.as_str().len()
        + claim.source_revision.as_ref().unwrap().as_str().len()
        + claim.attribution_revision.as_str().len();
    claim.generation_id = id("generation.changed");
    claim.source_revision = None;
    claim.attribution_revision = id("test-map.revision.changed");
    let new = "generation.changed".len() + "test-map.revision.changed".len();
    assert_eq!(
        changed.retained_bytes() + old as u64,
        joined.retained_bytes() + new as u64
    );

    let covered = |record: usize| -> &TestAttributionOccurrenceV1 {
        joined.records[record].covered_occurrences[0].borrow()
    };
    assert_eq!(covered(0).occurrence_id, covered(1).occurrence_id);
    assert!(
        std::ptr::eq(covered(0), covered(1)),
        "every test covering an occurrence must share it; a transitive closure \
         copied per test makes the join quadratic in resident memory"
    );
}

#[test]
fn join_preserves_first_duplicate_and_first_stale_covered_occurrence() {
    let (snapshot, manifest) = generation();
    let mut attribution = attribution(
        &manifest,
        TestAttributionEvidenceClassV1::ObservedCoverageCandidates,
    );
    attribution.covered_occurrences.push(id("symbol.z-missing"));
    let attributions = vec![attribution];
    let mut evidence = occurrences();
    evidence[0].content_digest = content('c');
    let watermark = watermark(
        &snapshot,
        &manifest,
        TestAttributionJoinInputCoverageV1::Complete,
        &attributions,
        &evidence,
    );
    evidence.reverse();
    let joined = join(&manifest, &snapshot, &attributions, &evidence, &watermark).unwrap();
    assert!(matches!(
        &joined.records[0].disposition,
        GenerationTestJoinDispositionV1::StaleContent { occurrence_id, .. }
            if occurrence_id.as_str() == "symbol.source"
    ));
    evidence.extend(evidence.clone());
    assert_eq!(
        join(&manifest, &snapshot, &attributions, &evidence, &watermark),
        Err(GenerationTestJoinErrorV1::DuplicateOccurrence(id(
            "symbol.test"
        ))),
    );
}

#[test]
fn join_checks_missing_test_and_covered_occurrences_without_content_drift() {
    let (snapshot, manifest) = generation();
    let attributions = vec![attribution(
        &manifest,
        TestAttributionEvidenceClassV1::ObservedCoverageCandidates,
    )];
    for missing in ["symbol.source", "symbol.test"] {
        let mut evidence = occurrences();
        evidence.retain(|occurrence| occurrence.occurrence_id.as_str() != missing);
        let watermark = watermark(
            &snapshot,
            &manifest,
            TestAttributionJoinInputCoverageV1::Complete,
            &attributions,
            &evidence,
        );
        let joined = join(&manifest, &snapshot, &attributions, &evidence, &watermark).unwrap();
        assert_eq!(
            joined.records[0].disposition,
            GenerationTestJoinDispositionV1::MissingOccurrence {
                occurrence_id: id(missing),
            },
        );
    }
}

#[test]
fn missing_file_precedes_unsupported_evidence_and_keeps_known_bindings() {
    let (snapshot, manifest) = generation();
    let mut claim = attribution(
        &manifest,
        TestAttributionEvidenceClassV1::UnknownUnsupported,
    );
    claim.covered_occurrences.push(id("symbol.test"));
    let mut rows = occurrences();
    rows[0].file_occurrence_id = id("file.absent");
    let joined = produce(
        &manifest,
        &snapshot,
        &[claim],
        &rows,
        TestAttributionSealV1::Issue {
            revision: id("test-map.v1"),
            coverage: TestAttributionJoinInputCoverageV1::Complete,
        },
    )
    .unwrap();
    let record = &joined.records[0];
    assert_eq!(
        record.disposition,
        GenerationTestJoinDispositionV1::MissingOccurrence {
            occurrence_id: id("symbol.source")
        },
    );
    assert_eq!(record.test_occurrence.as_ref(), Some(&rows[1]));
    assert!(record.covered_occurrences.iter().map(Arc::as_ref).eq(&rows));
}

#[test]
fn missing_ordinal_is_valid_only_for_an_absent_identity() {
    let (snapshot, manifest) = generation();
    let mut claim = attribution(&manifest, TestAttributionEvidenceClassV1::StaleEvidence);
    claim.covered_occurrences.insert(0, id("symbol.absent"));
    let rows = occurrences().into_iter().map(Arc::new).collect::<Vec<_>>();
    let issue = |test_row, covered_rows| {
        GenerationTestJoinV1::produce(
            &manifest,
            &snapshot,
            vec![TestAttributionClaimV1 {
                attribution: claim.clone(),
                test_row,
                covered_rows,
            }],
            &rows,
            TestAttributionSealV1::Issue {
                revision: claim.attribution_revision.clone(),
                coverage: TestAttributionJoinInputCoverageV1::Complete,
            },
            &|| false,
        )
    };
    let joined = issue(Some(1), vec![0]).unwrap();
    let record = &joined.records[0];
    assert_eq!(
        record.disposition,
        GenerationTestJoinDispositionV1::MissingOccurrence {
            occurrence_id: id("symbol.absent"),
        }
    );
    assert_eq!(record.covered_occurrences, rows[..1]);
    for (test, covered) in [(None, vec![0]), (Some(1), vec![]), (Some(1), vec![1])] {
        assert!(matches!(
            issue(test, covered),
            Err(GenerationTestJoinErrorV1::Contract(_))
        ));
    }
}

#[test]
fn drift_precedes_missing_evidence_and_retains_the_original_source() {
    let (snapshot, manifest) = generation();
    let mut claim = attribution(
        &manifest,
        TestAttributionEvidenceClassV1::UnknownUnsupported,
    );
    claim.source_revision = None;
    claim.attribution_revision = id("test-map.other");
    let mut other = claim.clone();
    other.generation_id = id("generation.other");
    let joined = produce(
        &manifest,
        &snapshot,
        &[claim, other],
        &[],
        TestAttributionSealV1::Issue {
            revision: id("test-map.v1"),
            coverage: TestAttributionJoinInputCoverageV1::Complete,
        },
    )
    .unwrap();
    assert!(joined.records.iter().any(|record| record.disposition
        == GenerationTestJoinDispositionV1::StaleSourceRevision {
            expected: Some(id("commit.fixture")),
            observed: None,
        }));
    assert!(joined.records.iter().any(|record| record.disposition
        == GenerationTestJoinDispositionV1::StaleGeneration {
            record_generation: id("generation.other"),
        }));
}

#[test]
fn attribution_stops_within_a_long_claim_and_refuses_invalid_bindings() {
    let (snapshot, manifest) = generation();
    let mut claim = attribution(
        &manifest,
        TestAttributionEvidenceClassV1::ObservedCoverageCandidates,
    );
    let mut rows = occurrences().into_iter().map(Arc::new).collect::<Vec<_>>();
    let revision = claim.attribution_revision.clone();
    let seal = || TestAttributionSealV1::Issue {
        revision: revision.clone(),
        coverage: TestAttributionJoinInputCoverageV1::Complete,
    };
    let invalid = TestAttributionClaimV1 {
        attribution: claim.clone(),
        test_row: Some(1),
        covered_rows: vec![rows.len()],
    };
    assert!(matches!(
        GenerationTestJoinV1::produce(&manifest, &snapshot, vec![invalid], &rows, seal(), &|| {
            false
        }),
        Err(GenerationTestJoinErrorV1::Contract(_))
    ));
    for index in 0..4096 {
        rows.push(Arc::new(TestAttributionOccurrenceV1 {
            occurrence_id: id(&format!("symbol.z{index:04}")),
            ..rows[0].as_ref().clone()
        }));
    }
    claim.covered_occurrences = rows.iter().map(|row| row.occurrence_id.clone()).collect();
    let long = TestAttributionClaimV1 {
        attribution: claim,
        test_row: Some(1),
        covered_rows: (0..rows.len()).collect(),
    };
    let cancelled = Cell::new(false);
    let cancel = || {
        assert!(!cancelled.get(), "must stop after cancellation");
        if Arc::strong_count(&rows[0]) > 1 {
            assert_eq!(Arc::strong_count(rows.last().unwrap()), 1);
            cancelled.set(true);
        }
        cancelled.get()
    };
    assert_eq!(
        GenerationTestJoinV1::produce(&manifest, &snapshot, vec![long], &rows, seal(), &cancel),
        Err(GenerationTestJoinErrorV1::Interrupted)
    );
    assert!(cancelled.get());
    assert!(rows.iter().all(|row| Arc::strong_count(row) == 1));
}

#[test]
fn provider_read_state_cannot_overclaim_coverage_or_evidence() {
    let complete = GenerationProviderCoverageV1::Complete {
        examined: 1,
        eligible: 1,
        excluded: 0,
    };
    for (state, coverage, evidence) in [
        (
            ProviderEvaluationStateV1::SupportedCompletedComplete,
            complete.clone(),
            None,
        ),
        (
            ProviderEvaluationStateV1::Partial,
            complete.clone(),
            Some(()),
        ),
        (
            ProviderEvaluationStateV1::Unavailable,
            GenerationProviderCoverageV1::Unavailable,
            Some(()),
        ),
    ] {
        assert_eq!(
            GenerationProviderReadV1::new(state, coverage, evidence),
            Err(GenerationProviderContractErrorV1::StateCoverageMismatch),
            "{state:?} must not claim more than its coverage and evidence prove"
        );
    }
    assert_eq!(
        GenerationProviderReadV1::new(
            ProviderEvaluationStateV1::SupportedCompletedComplete,
            GenerationProviderCoverageV1::Complete {
                examined: 2,
                eligible: 1,
                excluded: 0,
            },
            Some(()),
        ),
        Err(GenerationProviderContractErrorV1::InvalidCoverage)
    );
    assert!(
        GenerationProviderReadV1::new(
            ProviderEvaluationStateV1::SupportedCompletedComplete,
            complete,
            Some(())
        )
        .is_ok()
    );
}
