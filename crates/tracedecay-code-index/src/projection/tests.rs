use std::fmt::Debug;

use super::{
    ProjectionPublicationErrorV1, ProjectionPublicationHandoffV1, ProjectionReceiptErrorV1,
    expected_request_digest, project_for_publication,
};
use tracedecay_domain::{
    ChangedCodeChunkSetV1, ChangedCodeChunkV1, CodeChunkProjectionReceiptV1, CodeGenerationId,
    CodeSearchChunkId, ContentDigest, DomainError, ManifestDigest, ProjectionBatchRequestV1,
    ProjectionKeyV1, ProjectionKindV1, ProjectionOperationV1, ProjectionOutcomeV1,
    ProjectionReplayReasonV1, projection_publication_digest_for_receipts,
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

fn chunk(name: &str) -> CodeSearchChunkId {
    id(&format!("chunk.v1.{name}"))
}

fn change(name: &str, prior: Option<char>, current: Option<char>) -> ChangedCodeChunkV1 {
    ChangedCodeChunkV1 {
        chunk_id: chunk(name),
        prior_digest: prior.map(digest),
        current_digest: current.map(digest),
    }
}

fn projection_key() -> ProjectionKeyV1 {
    ProjectionKeyV1 {
        kind: ProjectionKindV1::Lexical,
        schema_revision: "lexical.v1".to_owned(),
        profile_digest: digest('e'),
    }
}

/// Write both request seals over whatever the request now holds, as a forger
/// who can recompute public digests would.
fn seal(request: &mut ProjectionBatchRequestV1) {
    request.changes.manifest_digest = request.changes.compute_digest().expect("changeset digest");
    request.request_digest = expected_request_digest(request).expect("request digest");
}

fn request_for(
    added_or_changed: Vec<ChangedCodeChunkV1>,
    deleted: Vec<ChangedCodeChunkV1>,
    reused: &[(CodeSearchChunkId, ContentDigest)],
) -> ProjectionBatchRequestV1 {
    let (reused_count, reused_digest) =
        ChangedCodeChunkSetV1::seal_reused_partition(reused).expect("reused seal");
    let mut request = ProjectionBatchRequestV1 {
        request_digest: digest('0'),
        changes: ChangedCodeChunkSetV1 {
            from_generation: Some(generation(1)),
            to_generation: generation(2),
            manifest_digest: digest('0'),
            added_or_changed,
            deleted,
            reused_count,
            reused_digest,
        },
        previous_projection_key: Some(projection_key()),
        target_projection_key: projection_key(),
        replay_reason: ProjectionReplayReasonV1::SourceEdit,
    };
    seal(&mut request);
    request
}

fn reused_chunk() -> [(CodeSearchChunkId, ContentDigest); 1] {
    [(chunk("reused"), digest('c'))]
}

/// One updated chunk and one reused chunk.
fn request() -> ProjectionBatchRequestV1 {
    request_for(
        vec![change("updated", Some('a'), Some('b'))],
        vec![],
        &reused_chunk(),
    )
}

/// One added, one deleted, one updated and one reused chunk.
fn mixed_request() -> ProjectionBatchRequestV1 {
    request_for(
        vec![
            change("added", None, Some('a')),
            change("updated", Some('a'), Some('b')),
        ],
        vec![change("deleted", Some('f'), None)],
        &reused_chunk(),
    )
}

fn replayed_rows(handoff: &ProjectionPublicationHandoffV1) -> Vec<CodeChunkProjectionReceiptV1> {
    let bytes = serde_json::to_vec(&handoff.receipt_rows()).expect("rows serialize");
    serde_json::from_slice(&bytes).expect("rows decode")
}

fn refusal(request: ProjectionBatchRequestV1) -> ProjectionReceiptErrorV1 {
    match project_for_publication(request) {
        Err(ProjectionPublicationErrorV1::Receipt(error)) => error,
        Ok(_) => panic!("the request was published"),
    }
}

fn contract(message: &str) -> ProjectionReceiptErrorV1 {
    ProjectionReceiptErrorV1::Contract(message.to_owned())
}

/// Independent sorted-key JSON encodings of the shipped tuple and object
/// shapes pin the request, publication and row identities.
#[test]
fn publication_preserves_canonical_golden_digests() {
    let request = request();
    assert_eq!(
        request.changes.manifest_digest.as_str(),
        "sha256:7f5affa869319ff9fb26b465b7984f30e1aef8752e9e4bf1e3adf2d95884c61d"
    );
    assert_eq!(
        request.request_digest.as_str(),
        "sha256:c3d7b067e610231dccac800666c91bf00e85f601624733a6ab4ddb8452a5dee1"
    );
    assert_eq!(
        tracedecay_domain::code_source_parent_delta_digest(Some(&digest('d')), &request.changes)
            .expect("source commitment")
            .as_str(),
        "sha256:6dc071a64c5b1bbce8e98b35d8bfdd6ac062353ff2c11893e11394620cb4ee57",
    );
    let handoff = project_for_publication(request.clone()).expect("publication");
    assert_eq!(
        handoff.publication_digest().as_str(),
        "sha256:394e937efe9c192a732ffcba79c5cf97145e4639803373ea6cd8ac3c8949b898"
    );
    assert_eq!(handoff.receipt_count(), 1);
    assert_eq!(handoff.reused_count(), 1);
    assert_eq!(
        replayed_rows(&handoff),
        vec![CodeChunkProjectionReceiptV1 {
            projection_key: projection_key(),
            request_digest: request.request_digest,
            prior_generation: Some(generation(1)),
            source_generation: generation(2),
            source_manifest_digest: request.changes.manifest_digest,
            chunk_id: chunk("updated"),
            prior_chunk_digest: Some(digest('a')),
            current_chunk_digest: Some(digest('b')),
            operation: ProjectionOperationV1::Updated,
            outcome: ProjectionOutcomeV1::Applied,
            output_digest: Some(digest('b')),
        }]
    );
}

#[test]
fn rows_record_additions_updates_and_deletions() {
    let handoff = project_for_publication(mixed_request()).expect("mixed publication");
    let operations: Vec<_> = replayed_rows(&handoff)
        .into_iter()
        .map(|row| (row.chunk_id, row.operation, row.output_digest))
        .collect();
    assert_eq!(
        operations,
        vec![
            (
                chunk("added"),
                ProjectionOperationV1::Added,
                Some(digest('a'))
            ),
            (chunk("deleted"), ProjectionOperationV1::Deleted, None),
            (
                chunk("updated"),
                ProjectionOperationV1::Updated,
                Some(digest('b'))
            ),
        ]
    );
    assert_eq!(handoff.reused_count(), 1);
}

#[test]
fn unchanged_generation_publishes_no_rows() {
    let request = request_for(
        vec![],
        vec![],
        &[(chunk("alpha"), digest('a')), (chunk("beta"), digest('b'))],
    );
    let first = project_for_publication(request.clone()).expect("noop publication");
    assert_eq!(first.reused_count(), 2);
    assert_eq!(first.receipt_count(), 0);
    assert_eq!(replayed_rows(&first), vec![]);
    assert_eq!(
        project_for_publication(request).expect("repeat noop publication"),
        first,
    );
}

/// Editing a sealed request without resealing it is refused whichever field
/// moved.
#[test]
fn edits_under_an_old_request_digest_are_refused() {
    let edits: [fn(&mut ProjectionBatchRequestV1); 7] = [
        |request| request.request_digest = digest('9'),
        |request| request.changes.added_or_changed.clear(),
        |request| request.changes.reused_count += 1,
        |request| request.changes.to_generation = generation(3),
        |request| request.changes.manifest_digest = digest('9'),
        |request| request.target_projection_key.kind = ProjectionKindV1::Graph,
        |request| request.replay_reason = ProjectionReplayReasonV1::VerificationReplay,
    ];
    for (index, edit) in edits.into_iter().enumerate() {
        let mut forged = request();
        edit(&mut forged);
        assert_eq!(
            refusal(forged),
            ProjectionReceiptErrorV1::DigestMismatch,
            "edit {index}"
        );
    }
}

/// Resealing only the outer request leaves the change set's own seal behind.
#[test]
fn edits_under_an_old_changeset_digest_are_refused() {
    let edits: [fn(&mut ChangedCodeChunkSetV1); 4] = [
        |changes| changes.added_or_changed.clear(),
        |changes| changes.reused_count += 1,
        |changes| changes.to_generation = generation(3),
        |changes| changes.manifest_digest = digest('9'),
    ];
    for (index, edit) in edits.into_iter().enumerate() {
        let mut forged = request();
        edit(&mut forged.changes);
        forged.request_digest = expected_request_digest(&forged).expect("request digest");
        assert_eq!(
            refusal(forged),
            contract(&DomainError::DigestMismatch.to_string()),
            "edit {index}"
        );
    }
}

/// Correct digests do not admit partitions that would replay repeated,
/// reordered, misfiled or cross-generation rows.
#[test]
fn resealed_malformed_partitions_are_refused() {
    const UPSERTS: DomainError = DomainError::NonCanonical {
        field: "added or changed chunk order",
    };
    const DELETIONS: DomainError = DomainError::NonCanonical {
        field: "deleted chunk order",
    };
    type Edit = fn(&mut ChangedCodeChunkSetV1);
    let edits: [(Edit, DomainError); 8] = [
        (|changes| changes.added_or_changed.reverse(), UPSERTS),
        (
            |changes| {
                let repeated = changes.added_or_changed[0].clone();
                changes.added_or_changed.insert(0, repeated);
            },
            UPSERTS,
        ),
        (
            |changes| changes.added_or_changed[0].current_digest = None,
            UPSERTS,
        ),
        (
            |changes| changes.added_or_changed[1].prior_digest = Some(digest('b')),
            UPSERTS,
        ),
        (
            |changes| changes.deleted[0].current_digest = Some(digest('d')),
            DELETIONS,
        ),
        (|changes| changes.deleted[0].prior_digest = None, DELETIONS),
        (
            |changes| changes.deleted[0].chunk_id = chunk("added"),
            DomainError::DuplicateId {
                field: "changed chunk partitions",
            },
        ),
        (
            |changes| changes.from_generation = Some(generation(2)),
            DomainError::SnapshotMismatch {
                field: "changed chunk generations",
            },
        ),
    ];
    for (index, (edit, expected)) in edits.into_iter().enumerate() {
        let mut forged = mixed_request();
        edit(&mut forged.changes);
        seal(&mut forged);
        assert_eq!(
            refusal(forged),
            contract(&expected.to_string()),
            "edit {index}"
        );
    }
}

/// The publication digest covers every row and header, so a reader that
/// recomputes it over altered evidence finds a different digest.
#[test]
fn publication_digest_exposes_altered_rows_and_headers() {
    let handoff = project_for_publication(mixed_request()).expect("mixed publication");
    let rows = replayed_rows(&handoff);
    let sealed = |rows: &[CodeChunkProjectionReceiptV1], reused_count: u64| {
        projection_publication_digest_for_receipts(
            handoff.target_projection_key(),
            handoff.request_digest(),
            handoff.source_generation(),
            handoff.source_manifest_digest(),
            &rows,
            reused_count,
        )
        .expect("publication digest")
    };
    assert_eq!(&sealed(&rows, 1), handoff.publication_digest());
    assert_ne!(&sealed(&rows, 2), handoff.publication_digest());

    let edits: [fn(&mut Vec<CodeChunkProjectionReceiptV1>); 11] = [
        |rows| drop(rows.remove(0)),
        |rows| rows.insert(0, rows[0].clone()),
        |rows| rows.reverse(),
        |rows| rows[0].chunk_id = chunk("alien"),
        |rows| rows[0].projection_key.kind = ProjectionKindV1::Graph,
        |rows| rows[0].request_digest = digest('9'),
        |rows| rows[0].source_generation = generation(3),
        |rows| rows[0].operation = ProjectionOperationV1::Updated,
        |rows| rows[0].outcome = ProjectionOutcomeV1::Reused,
        |rows| {
            rows[0].outcome = ProjectionOutcomeV1::Failed {
                reason: "projector unavailable".to_owned(),
            };
        },
        |rows| rows[0].output_digest = None,
    ];
    for (index, edit) in edits.into_iter().enumerate() {
        let mut altered = rows.clone();
        edit(&mut altered);
        assert_ne!(
            &sealed(&altered, 1),
            handoff.publication_digest(),
            "edit {index}"
        );
    }

    let foreign: [(
        ProjectionKeyV1,
        ManifestDigest,
        CodeGenerationId,
        ManifestDigest,
    ); 4] = [
        (
            ProjectionKeyV1 {
                kind: ProjectionKindV1::Graph,
                ..projection_key()
            },
            handoff.request_digest().clone(),
            generation(2),
            handoff.source_manifest_digest().clone(),
        ),
        (
            projection_key(),
            digest('9'),
            generation(2),
            handoff.source_manifest_digest().clone(),
        ),
        (
            projection_key(),
            handoff.request_digest().clone(),
            generation(3),
            handoff.source_manifest_digest().clone(),
        ),
        (
            projection_key(),
            handoff.request_digest().clone(),
            generation(2),
            digest('9'),
        ),
    ];
    for (index, (key, request_digest, generation, manifest)) in foreign.into_iter().enumerate() {
        let altered = projection_publication_digest_for_receipts(
            &key,
            &request_digest,
            &generation,
            &manifest,
            &rows,
            1,
        )
        .expect("publication digest");
        assert_ne!(&altered, handoff.publication_digest(), "header {index}");
    }
}

#[test]
fn request_without_a_prior_key_requires_the_initial_replay_reason() {
    let mut initial = request_for(vec![change("initial", None, Some('a'))], vec![], &[]);
    initial.changes.from_generation = None;
    initial.previous_projection_key = None;
    seal(&mut initial);
    assert_eq!(
        refusal(initial.clone()),
        contract("a request without a prior projection key requires initial_projection replay")
    );

    initial.replay_reason = ProjectionReplayReasonV1::InitialProjection;
    seal(&mut initial);
    let handoff = project_for_publication(initial).expect("initial publication");
    let rows = replayed_rows(&handoff);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].prior_generation, None);
    assert_eq!(rows[0].operation, ProjectionOperationV1::Added);
}

#[test]
fn projection_key_replay_requires_expanded_chunks_and_binds_the_new_key() {
    let unexpanded =
        contract("projection profile change must arrive pre-expanded without a reused complement");
    let rekeyed = |mut request: ProjectionBatchRequestV1, reason| {
        request.target_projection_key.schema_revision = "lexical.v2".to_owned();
        request.replay_reason = reason;
        seal(&mut request);
        request
    };
    let listed = || {
        request_for(
            vec![
                change("alpha", None, Some('a')),
                change("beta", None, Some('b')),
            ],
            vec![],
            &[],
        )
    };

    assert_eq!(
        refusal(rekeyed(request(), ProjectionReplayReasonV1::SourceEdit)),
        ProjectionReceiptErrorV1::ProjectionKeyReplayRequiresAppliedWork
    );
    assert_eq!(
        refusal(rekeyed(
            request(),
            ProjectionReplayReasonV1::ProjectionProfileChange
        )),
        unexpanded
    );
    let mut deleting = listed();
    deleting
        .changes
        .deleted
        .push(change("gone", Some('f'), None));
    assert_eq!(
        refusal(rekeyed(
            deleting,
            ProjectionReplayReasonV1::ProjectionProfileChange
        )),
        unexpanded
    );
    assert_eq!(
        refusal(rekeyed(listed(), ProjectionReplayReasonV1::SourceEdit)),
        contract("a projection-key change requires projection_profile_change replay")
    );

    let handoff = project_for_publication(rekeyed(
        listed(),
        ProjectionReplayReasonV1::ProjectionProfileChange,
    ))
    .expect("expanded replay");
    let rows = replayed_rows(&handoff);
    assert_eq!(
        rows.iter().map(|row| &row.chunk_id).collect::<Vec<_>>(),
        vec![&chunk("alpha"), &chunk("beta")]
    );
    assert!(
        rows.iter()
            .all(|row| row.projection_key.schema_revision == "lexical.v2")
    );
}

#[test]
fn replayed_rows_merge_interleaved_partitions_in_chunk_order() {
    let request = request_for(
        ["b", "c", "f"]
            .map(|name| change(name, None, Some('a')))
            .into(),
        ["a", "d", "e", "g"]
            .map(|name| change(name, Some('f'), None))
            .into(),
        &reused_chunk(),
    );
    let handoff = project_for_publication(request).expect("mixed handoff");
    let rows = replayed_rows(&handoff);
    assert_eq!(
        rows.iter().map(|row| &row.chunk_id).collect::<Vec<_>>(),
        ["a", "b", "c", "d", "e", "f", "g"]
            .map(chunk)
            .iter()
            .collect::<Vec<_>>()
    );
    assert_eq!(rows.len(), handoff.receipt_count());
}

#[test]
fn a_full_row_writer_reports_its_own_error() {
    let handoff = project_for_publication(mixed_request()).expect("mixed publication");
    // The opening bracket fits, so the first row fails inside the replay.
    let mut storage = [0u8; 64];
    let error = serde_json::to_writer(storage.as_mut_slice(), &handoff.receipt_rows())
        .expect_err("the rows exceed the writer");
    assert!(error.is_io(), "{error}");
    assert_eq!(storage[0], b'[');
}

#[test]
fn cloned_publications_share_the_immutable_request_and_replay_identical_rows() {
    let publication = project_for_publication(request()).expect("verified publication");
    let cloned = publication.clone();
    assert!(std::ptr::eq(publication.request(), cloned.request()));
    let rows = replayed_rows(&publication);
    assert_eq!(rows.len(), 1);
    drop(publication);
    assert_eq!(replayed_rows(&cloned), rows);
}
