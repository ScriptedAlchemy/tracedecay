use std::collections::BTreeSet;
use std::sync::Arc;

use tracedecay_code_index::capabilities::expected_seal_digest;
use tracedecay_code_index::chunks::content_digest;
use tracedecay_code_index::generations::RebuildTriggerV1;
use tracedecay_code_index::production::{
    CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexInputErrorV1,
    CodeIndexProductionConfigV1, CodeIndexProductionErrorV1, CodeIndexProductionOwnerV1,
    CodeIndexPublishedGenerationV1, CodeIndexRepositoryParseIdentityV1,
    UninterruptibleCodeIndexControlV1,
};
use tracedecay_domain::{
    CodeSnapshotFileV1, CodeSnapshotV1, FileOccurrenceId, ProjectionKeyV1, ProjectionKindV1,
    RepositoryDirtyStateV1, SnapshotFileDispositionV1, UtcMicros,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

use crate::support::id;

const A: (&str, &str) = ("src/a.rs", "pub fn alpha() -> u32 { 1 }\n");
const B: (&str, &str) = ("src/b.rs", "pub fn beta() -> u32 { 2 }\n");
const C: (&str, &str) = ("src/c.rs", "pub fn gamma() -> u32 { 3 }\n");
const D: (&str, &str) = ("src/d.rs", "pub fn delta() -> u32 { 4 }\n");

fn occurrence(path: &str) -> FileOccurrenceId {
    id(&format!("file.{}", path.replace('/', ".")))
}

/// An owner with empty caches, so its counters describe one build.
fn owner(chunker: &str) -> CodeIndexProductionOwnerV1 {
    CodeIndexProductionOwnerV1::new(CodeIndexProductionConfigV1 {
        include_submodules: false,
        project_id: id("project.incremental"),
        repository: id("repository.incremental"),
        chunker_revision: id(chunker),
        max_snapshot_age_micros: None,
    })
    .expect("production owner")
}

fn request(files: &[(&str, &str)], sealed_at: i64) -> CodeIndexBuildRequestV1 {
    let identity = files
        .iter()
        .map(|(path, source)| format!("{path}\0{source}\0"))
        .collect::<String>();
    CodeIndexBuildRequestV1 {
        resident_memory: Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
        snapshot: CodeSnapshotV1 {
            repository: id("repository.incremental"),
            worktree: None,
            reference: None,
            source_revision: None,
            content_identity: content_digest(identity.as_bytes()),
            captured_at: UtcMicros(1_000),
            files: files
                .iter()
                .map(|(path, source)| CodeSnapshotFileV1 {
                    file_occurrence_id: occurrence(path),
                    logical_path: (*path).to_owned(),
                    language: Some(id("rust")),
                    content_digest: content_digest(source.as_bytes()),
                    disposition: SnapshotFileDispositionV1::Present,
                })
                .collect(),
            omitted_sources: Vec::new(),
        },
        captured_files: files
            .iter()
            .map(|(path, source)| CodeIndexCapturedFileV1 {
                file_occurrence_id: occurrence(path),
                source_bytes: Arc::from(source.as_bytes()),
            })
            .collect(),
        changed_files: BTreeSet::new(),
        invalidations: BTreeSet::new(),
        ignored_source_admissions: Vec::new(),
        repository_parse_identity: CodeIndexRepositoryParseIdentityV1 {
            include_submodules: false,
            tree: None,
            dirty: RepositoryDirtyStateV1::Dirty,
        },
        sealed_at: UtcMicros(sealed_at),
        target_projection_key: ProjectionKeyV1 {
            kind: ProjectionKindV1::Lexical,
            schema_revision: "lexical.v1".to_owned(),
            profile_digest: id(&format!("sha256:{}", "e".repeat(64))),
        },
    }
}

fn build(
    owner: &CodeIndexProductionOwnerV1,
    request: CodeIndexBuildRequestV1,
    parent: Option<&CodeIndexPublishedGenerationV1>,
) -> CodeIndexPublishedGenerationV1 {
    owner
        .build(request, parent, &UninterruptibleCodeIndexControlV1)
        .expect("generation publishes")
}

/// Whether every chunk of `path` is the parent's own allocation.
fn shares_file(
    parent: &CodeIndexPublishedGenerationV1,
    child: &CodeIndexPublishedGenerationV1,
    path: &str,
) -> bool {
    let file = occurrence(path);
    let chunks = child
        .chunks()
        .chunks()
        .iter()
        .filter(|chunk| chunk.anchor.file_occurrence_id == file)
        .collect::<Vec<_>>();
    assert!(!chunks.is_empty(), "{path} publishes chunks");
    chunks.iter().all(|chunk| {
        parent
            .chunks()
            .chunks()
            .iter()
            .any(|prior| Arc::ptr_eq(prior, chunk))
    })
}

#[test]
fn immutable_generation_seals_are_deterministic_and_parent_bound() {
    let first = build(&owner("chunker.v2"), request(&[A], 3_000), None);
    let replay = build(&owner("chunker.v2"), request(&[A], 3_000), None);
    let child = build(&owner("chunker.v2"), request(&[A], 3_000), Some(&first));
    let grandchild = build(&owner("chunker.v2"), request(&[A], 5_000), Some(&child));

    assert_eq!(first.manifest(), replay.manifest());
    for generation in [&first, &child, &grandchild] {
        assert_eq!(
            generation.manifest().seal.expected_digest,
            expected_seal_digest(generation.manifest()).expect("seal recomputes")
        );
    }
    let (first, child, grandchild) = (first.manifest(), child.manifest(), grandchild.manifest());
    assert_eq!(first.parent_generation, None);
    assert_eq!(child.parent_generation, Some(first.generation_id.clone()));
    assert_eq!(
        grandchild.parent_generation,
        Some(child.generation_id.clone())
    );
    assert_ne!(child.seal.expected_digest, first.seal.expected_digest);
    assert!(first.generation_id < child.generation_id);
    assert!(child.generation_id < grandchild.generation_id);
}

/// Content decides reuse. The hint names an identical file and omits the
/// edited one.
#[test]
fn an_increment_extracts_only_new_and_edited_present_files() {
    let parent = build(&owner("chunker.v2"), request(&[A, C, D], 3_000), None);
    let edited = (D.0, "pub fn delta_edited() -> u32 { 40 }\n");
    let mut next = request(&[A, B, C, edited], 4_000);
    next.snapshot.files[2].disposition = SnapshotFileDispositionV1::Ignored;
    next.captured_files
        .retain(|file| file.file_occurrence_id != occurrence(C.0));
    next.changed_files.insert(A.0.to_owned());
    let mut hinted_only = next.clone();
    hinted_only
        .captured_files
        .retain(|file| file.file_occurrence_id != occurrence(D.0));
    next.captured_files
        .retain(|file| file.file_occurrence_id != occurrence(A.0));

    assert!(matches!(
        owner("chunker.v2").build(
            hinted_only,
            Some(&parent),
            &UninterruptibleCodeIndexControlV1
        ),
        Err(CodeIndexProductionErrorV1::Input(
            CodeIndexInputErrorV1::MissingCapturedFile
        ))
    ));

    let incremental = owner("chunker.v2");
    let child = build(&incremental, next, Some(&parent));
    assert_eq!(incremental.retained_parse_stats().full_extractions, 2);
    assert!(shares_file(&parent, &child, A.0));
    assert!(!shares_file(&parent, &child, B.0));
    assert!(!shares_file(&parent, &child, D.0));
    assert_eq!(
        child
            .symbols()
            .symbols
            .iter()
            .map(|symbol| symbol.qualified_name.as_str())
            .collect::<BTreeSet<_>>(),
        BTreeSet::from([
            "src/a.rs::alpha",
            "src/b.rs::beta",
            "src/d.rs::delta_edited"
        ])
    );
}

#[test]
fn a_declared_invalidation_extracts_unchanged_files_under_its_own_identity() {
    let parent = build(&owner("chunker.v2"), request(&[A, B], 3_000), None);
    let mut unchanged = request(&[A, B], 4_000);
    unchanged.captured_files.clear();
    let mut declared = request(&[A, B], 4_000);
    declared
        .invalidations
        .insert(RebuildTriggerV1::ChunkerRevision);

    let incremental = owner("chunker.v2");
    let ordinary = build(&incremental, unchanged, Some(&parent));
    assert_eq!(incremental.retained_parse_stats().full_extractions, 0);
    assert!(!ordinary.lineage().is_empty());

    let mut without_sources = declared.clone();
    without_sources.captured_files.clear();
    assert!(matches!(
        owner("chunker.v2").build(
            without_sources,
            Some(&parent),
            &UninterruptibleCodeIndexControlV1
        ),
        Err(CodeIndexProductionErrorV1::Input(
            CodeIndexInputErrorV1::MissingCapturedFile
        ))
    ));

    let rebuilding = owner("chunker.v2");
    let rebuilt = build(&rebuilding, declared.clone(), Some(&parent));
    let replay = build(&owner("chunker.v2"), declared, Some(&parent));
    assert_eq!(rebuilding.retained_parse_stats().full_extractions, 2);
    assert!(rebuilt.lineage().is_empty());
    for path in [A.0, B.0] {
        assert!(shares_file(&parent, &ordinary, path));
        assert!(!shares_file(&parent, &rebuilt, path));
    }

    let (ordinary, rebuilt) = (ordinary.manifest(), rebuilt.manifest());
    for sibling in [ordinary, rebuilt] {
        assert_eq!(
            sibling.parent_generation.as_ref(),
            Some(&parent.manifest().generation_id)
        );
    }
    assert_ne!(ordinary.invalidation_digest, rebuilt.invalidation_digest);
    assert_ne!(ordinary.generation_id, rebuilt.generation_id);
    assert_ne!(ordinary.seal.expected_digest, rebuilt.seal.expected_digest);
    assert_eq!(rebuilt, replay.manifest());
}

#[test]
fn a_new_projection_key_replays_every_chunk_without_recapturing_unchanged_files() {
    let parent = build(&owner("chunker.v2"), request(&[A, B], 3_000), None);
    let mut next = request(&[A, B], 4_000);
    next.captured_files.clear();
    next.target_projection_key.schema_revision = "lexical.v2".to_owned();
    let target = next.target_projection_key.clone();
    let child = build(&owner("chunker.v2"), next, Some(&parent));
    assert_eq!(
        child.manifest().parent_generation.as_ref(),
        Some(&parent.manifest().generation_id)
    );
    for path in [A.0, B.0] {
        assert!(shares_file(&parent, &child, path));
    }
    let projection = child.projection().request();
    assert_eq!(projection.target_projection_key, target);
    assert_eq!(projection.changes.reused_count, 0);
    assert_eq!(
        projection.changes.added_or_changed.len(),
        child.chunks().chunks().len()
    );
    assert!(projection.changes.deleted.is_empty());
}

/// A generation sealed by an older chunker cannot be a parent at all.
#[test]
fn a_chunker_upgrade_starts_a_new_chain_and_extracts_every_file() {
    let parent = build(&owner("chunker.v2"), request(&[A, B], 3_000), None);
    let upgraded = owner("chunker.v3");
    let generation = build(&upgraded, request(&[A, B], 4_000), Some(&parent));

    assert_eq!(upgraded.retained_parse_stats().full_extractions, 2);
    assert_eq!(generation.manifest().parent_generation, None);
    assert_eq!(generation.manifest().chunker_revision, id("chunker.v3"));
    for path in [A.0, B.0] {
        assert!(!shares_file(&parent, &generation, path));
    }
}
