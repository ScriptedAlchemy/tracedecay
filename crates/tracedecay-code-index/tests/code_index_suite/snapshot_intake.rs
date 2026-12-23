use tracedecay_code_index::chunks::content_digest as source_digest;
use tracedecay_code_index::intake::{CodeIndexIntake, SnapshotCodeIntake};
use tracedecay_domain::{
    CodeGenerationId, CodeSnapshotFileV1, CodeSnapshotV1, CommitId, ContentDigest,
    FileOccurrenceId, LanguageId, ProjectId, RefId, RepositoryId, SnapshotFileDispositionV1,
    UtcMicros, ValidatedCodeFileV1, WorktreeId,
};

use crate::support::{id, registry};
use tracedecay_code_index::intake::IntakeRejectionV1;

fn content_digest(byte: char) -> ContentDigest {
    id(&format!("sha256:{}", byte.to_string().repeat(64)))
}

fn file(
    occurrence: &str,
    path: &str,
    language: Option<&str>,
    disposition: SnapshotFileDispositionV1,
) -> CodeSnapshotFileV1 {
    CodeSnapshotFileV1 {
        file_occurrence_id: id::<FileOccurrenceId>(occurrence),
        logical_path: path.to_owned(),
        language: language.map(id::<LanguageId>),
        content_digest: content_digest('a'),
        disposition,
    }
}

fn snapshot(mut files: Vec<CodeSnapshotFileV1>) -> CodeSnapshotV1 {
    files.sort_by(|left, right| {
        (&left.logical_path, &left.file_occurrence_id)
            .cmp(&(&right.logical_path, &right.file_occurrence_id))
    });
    CodeSnapshotV1 {
        repository: id::<RepositoryId>("repo.fixture"),
        worktree: Some(id::<WorktreeId>("worktree.fixture")),
        reference: Some(id::<RefId>("refs/heads/main")),
        source_revision: Some(id::<CommitId>("commit.fixture")),
        content_identity: content_digest('b'),
        captured_at: UtcMicros(1_000_000),
        files,
        omitted_sources: Vec::new(),
    }
}

fn intake() -> SnapshotCodeIntake<tracedecay_code_index::languages::StaticLanguageRegistry> {
    SnapshotCodeIntake::new(registry(), UtcMicros(2_000_000))
}

#[test]
fn admitted_snapshot_binds_bytes_digest_and_identity() {
    let bytes = b"pub fn admitted() {}\n";
    let mut source = file(
        "file.source",
        "src/lib.rs",
        Some("rust"),
        SnapshotFileDispositionV1::Present,
    );
    source.content_digest = source_digest(bytes);

    let admission = intake();
    let alternate_source = CodeSnapshotFileV1 {
        file_occurrence_id: id("file.alternate"),
        logical_path: "src/alternate.rs".to_owned(),
        ..source.clone()
    };
    let capability = admission
        .admit(snapshot(vec![source.clone(), alternate_source.clone()]))
        .expect("admitted snapshot");
    let candidate = ValidatedCodeFileV1 {
        generation_id: id::<CodeGenerationId>("generation.fixture"),
        file: source.clone(),
        snapshot_digest: capability.snapshot().intake_digest.clone(),
        source_bytes: bytes.to_vec(),
    };
    let project_id = id::<ProjectId>("project.fixture");
    let bound = admission
        .bind_file(&capability, &project_id, candidate.clone())
        .expect("matching file is bound");
    assert_eq!(bound.source_bytes(), bytes);

    let mut wrong_occurrence = candidate.clone();
    wrong_occurrence.file.file_occurrence_id = alternate_source.file_occurrence_id.clone();
    assert_eq!(
        admission.bind_file(&capability, &project_id, wrong_occurrence),
        Err(IntakeRejectionV1::InvalidSnapshot)
    );

    let mut wrong_path = candidate.clone();
    wrong_path.file.logical_path = alternate_source.logical_path.clone();
    assert_eq!(
        admission.bind_file(&capability, &project_id, wrong_path),
        Err(IntakeRejectionV1::InvalidSnapshot)
    );

    let mut forged_bytes = candidate.clone();
    forged_bytes.source_bytes = b"pub fn forged() {}\n".to_vec();
    assert!(matches!(
        admission.bind_file(&capability, &project_id, forged_bytes),
        Err(IntakeRejectionV1::InvalidSnapshot)
    ));

    let mut forged_utf8 = candidate.clone();
    forged_utf8.source_bytes = vec![b'f', b'n', b' ', 0xff];
    forged_utf8.file.content_digest = source_digest(&forged_utf8.source_bytes);
    assert!(matches!(
        admission.bind_file(&capability, &project_id, forged_utf8),
        Err(IntakeRejectionV1::InvalidSnapshot)
    ));

    let mut forged_snapshot = candidate.clone();
    forged_snapshot.snapshot_digest = id(&format!("sha256:{}", "f".repeat(64)));
    assert!(matches!(
        admission.bind_file(&capability, &project_id, forged_snapshot),
        Err(IntakeRejectionV1::InvalidSnapshot)
    ));

    let mut alternate_snapshot = snapshot(vec![source, alternate_source]);
    alternate_snapshot.content_identity = content_digest('c');
    let alternate_capability = admission
        .admit(alternate_snapshot)
        .expect("independently admitted snapshot");
    let mut foreign_snapshot = candidate;
    foreign_snapshot.snapshot_digest = alternate_capability.snapshot().intake_digest.clone();
    assert!(matches!(
        admission.bind_file(&capability, &project_id, foreign_snapshot),
        Err(IntakeRejectionV1::InvalidSnapshot)
    ));
}

#[test]
fn intake_rejects_stale_mixed_and_invalid_snapshots() {
    let source = file(
        "file.source",
        "src/lib.rs",
        Some("rust"),
        SnapshotFileDispositionV1::Present,
    );

    assert_eq!(
        intake()
            .with_max_snapshot_age_micros(500_000)
            .validate(snapshot(vec![source.clone()])),
        Err(IntakeRejectionV1::StaleSnapshot)
    );

    let mixed = snapshot(vec![
        source.clone(),
        file(
            "file.source",
            "src/other.rs",
            Some("rust"),
            SnapshotFileDispositionV1::Present,
        ),
    ]);
    assert_eq!(
        intake().validate(mixed),
        Err(IntakeRejectionV1::MixedSnapshot)
    );

    let unknown = file(
        "file.source",
        "src/lib.unknown",
        Some("unknown-language"),
        SnapshotFileDispositionV1::Present,
    );
    assert_eq!(
        intake().validate(snapshot(vec![unknown])),
        Err(IntakeRejectionV1::InvalidSnapshot)
    );
}

#[test]
fn stale_snapshot_check_handles_extreme_timestamps_without_overflow() {
    let source = file(
        "file.source",
        "src/lib.rs",
        Some("rust"),
        SnapshotFileDispositionV1::Present,
    );
    let mut stale = snapshot(vec![source]);
    stale.captured_at = UtcMicros(i64::MIN);

    assert_eq!(
        intake().with_max_snapshot_age_micros(1).validate(stale),
        Err(IntakeRejectionV1::StaleSnapshot)
    );
}
