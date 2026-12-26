//! Sparse publication must preserve the cold graph and exact chunk delta,
//! including callers whose source did not change when a target was re-keyed.

use std::sync::Arc;

use sha2::{Digest, Sha256};
use tracedecay_code_index::{
    chunks::content_digest,
    incremental::plan_chunk_increment,
    production::{
        CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexProductionOwnerV1,
        CodeIndexPublishedGenerationV1,
    },
};
use tracedecay_domain::{
    CodeSnapshotFileV1, FileOccurrenceId, LanguageId, RelationEdgeKindV1,
    SnapshotFileDispositionV1, SymbolOccurrenceId,
};

use crate::{
    production_orchestration::{ActiveControl, config, request_with_source},
    support::id,
};

fn tree_request(util: &str, sealed_at: i64, phase: &str) -> CodeIndexBuildRequestV1 {
    let root = concat!(
        "pub mod consumer;\npub mod util;\npub mod other;\npub mod sibling;\n",
        "pub mod caller0;\npub mod caller1;\npub mod caller2;\npub mod caller3;\n",
    );
    let mut request = request_with_source(
        "file.sparse.seed",
        sealed_at,
        &format!("commit.sparse.{phase}"),
        &format!("tree.sparse.{phase}"),
        root,
    );
    let mut sources = vec![
        ("src/lib.rs".to_owned(), root.to_owned()),
        (
            "src/consumer.rs".to_owned(),
            "pub fn run() -> u32 { crate::util::helper() + crate::util::extra() }\n".to_owned(),
        ),
        (
            "src/sibling.rs".to_owned(),
            "pub fn second_caller() -> u32 { crate::util::helper() }\n".to_owned(),
        ),
        ("src/util.rs".to_owned(), util.to_owned()),
        (
            "src/other.rs".to_owned(),
            "pub fn new() -> u32 { 7 }\n".to_owned(),
        ),
    ];
    sources.extend((0..4).map(|n| {
        (
            format!("src/caller{n}.rs"),
            format!("pub fn caller{n}() {{ let _ = crate::other::new(); }}\n"),
        )
    }));
    sources.sort();
    request.snapshot.files.clear();
    request.captured_files.clear();
    request.changed_files.clear();
    let mut identity = Sha256::new();
    for (path, source) in sources {
        let digest = Sha256::digest([path.as_bytes(), b"\0", source.as_bytes()].concat());
        let occurrence = id::<FileOccurrenceId>(&format!(
            "file.sparse.{}",
            digest
                .iter()
                .take(12)
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        ));
        identity.update(digest);
        request.snapshot.files.push(CodeSnapshotFileV1 {
            file_occurrence_id: occurrence.clone(),
            logical_path: path.clone(),
            language: Some(id::<LanguageId>("rust")),
            content_digest: content_digest(source.as_bytes()),
            disposition: SnapshotFileDispositionV1::Present,
        });
        request.captured_files.push(CodeIndexCapturedFileV1 {
            file_occurrence_id: occurrence,
            source_bytes: Arc::from(source.as_bytes()),
        });
        request.changed_files.insert(path);
    }
    request.snapshot.content_identity = content_digest(&identity.finalize());
    request
}

fn symbol(generation: &CodeIndexPublishedGenerationV1, name: &str) -> SymbolOccurrenceId {
    let matches = generation
        .symbols()
        .symbols
        .iter()
        .filter(|symbol| symbol.qualified_name == name)
        .map(|symbol| symbol.occurrence.clone())
        .collect::<Vec<_>>();
    assert_eq!(matches.len(), 1, "fixture must have exactly one {name}");
    matches[0].clone()
}

fn assert_unrelated_calls(generation: &CodeIndexPublishedGenerationV1) {
    let target = symbol(generation, "src/other.rs::new");
    for n in 0..4 {
        let caller = symbol(generation, &format!("src/caller{n}.rs::caller{n}"));
        assert_eq!(
            generation
                .edges()
                .iter()
                .filter(|edge| {
                    edge.from_occurrence == caller
                        && edge.to_occurrence == target
                        && edge.kind == RelationEdgeKindV1::Calls
                })
                .count(),
            1,
            "caller{n} must bind the unrelated file, not just seal a descriptor"
        );
    }
}

#[test]
fn comment_successor_publishes_the_cold_chunk_delta() {
    let util = (0..8)
        .map(|n| {
            format!("pub struct Kind{n};\nimpl Kind{n} {{ pub fn new() -> Self {{ Kind{n} }} }}\n")
        })
        .collect::<String>()
        + "pub fn helper() -> u32 { 1 }\npub fn extra() -> u32 { 2 }\n";
    let owner = CodeIndexProductionOwnerV1::new(config()).unwrap();
    let parent = owner
        .build(
            tree_request(&util, 1_100_000, "before"),
            None,
            &ActiveControl,
        )
        .unwrap();
    let before = &parent;
    assert_unrelated_calls(before);
    let edited = format!("{util}// comment only\n");
    let cold_request = tree_request(&edited, 1_200_000, "after");
    let mut sparse_request = cold_request.clone();
    let edited_occurrence = sparse_request
        .snapshot
        .files
        .iter()
        .find(|file| file.logical_path == "src/util.rs")
        .expect("edited file")
        .file_occurrence_id
        .clone();
    sparse_request
        .captured_files
        .retain(|file| file.file_occurrence_id == edited_occurrence);
    assert_eq!(sparse_request.captured_files.len(), 1);
    sparse_request.changed_files = ["src/util.rs".to_owned()].into_iter().collect();
    let sparse = owner
        .build(sparse_request, Some(before), &ActiveControl)
        .expect("sparse successor publishes without recapturing callers");

    let after = &sparse;
    let expected = owner.build(cold_request, None, &ActiveControl).unwrap();
    assert_unrelated_calls(after);
    let expected_delta = plan_chunk_increment(Some(before.chunks()), expected.chunks())
        .expect("cold chunks define the complete expected delta");
    assert!(!expected_delta.added_or_changed.is_empty());
    assert!(expected_delta.reused_count > 0);
    // A cold seal starts at repository sequence one, while a real sparse
    // successor advances its parent's generation sequence. Their canonical
    // partitions must agree, but their seal/generation identities must not.
    let changes = &sparse.projection().request().changes;
    changes
        .validate()
        .expect("published chunk delta is canonical");
    assert_eq!(
        changes.from_generation.as_ref(),
        Some(&parent.manifest().generation_id)
    );
    assert_eq!(changes.to_generation, sparse.manifest().generation_id);
    assert_ne!(changes.to_generation, expected_delta.to_generation);
    assert_eq!(changes.added_or_changed, expected_delta.added_or_changed);
    assert_eq!(changes.deleted, expected_delta.deleted);
    assert_eq!(changes.reused_count, expected_delta.reused_count);
    let parent_replay = &parent
        .manifest()
        .source_commitments
        .as_ref()
        .expect("parent sealed its source")
        .full_replay_digest;
    let expected_reuse = tracedecay_domain::code_reused_partition_arc_share_digest(
        parent_replay,
        &parent.manifest().generation_id,
        &sparse.manifest().generation_id,
        expected_delta.reused_count,
    )
    .expect("sparse reuse binds the parent to the cold delta's unchanged chunks");
    assert_eq!(changes.reused_digest, expected_reuse);
    let corpus = |generation: &CodeIndexPublishedGenerationV1| {
        generation
            .chunks()
            .chunks()
            .iter()
            .map(|chunk| (chunk.id.clone(), chunk.content_digest.clone()))
            .collect::<Vec<_>>()
    };
    assert_eq!(corpus(after), corpus(&expected));
    assert_eq!(after.edges(), expected.edges());

    let old_helper = symbol(before, "src/util.rs::helper");
    let helper = symbol(after, "src/util.rs::helper");
    let old_other = symbol(before, "src/util.rs::extra");
    let other = symbol(after, "src/util.rs::extra");
    let run = symbol(after, "src/consumer.rs::run");
    let sibling = symbol(after, "src/sibling.rs::second_caller");
    assert_ne!(old_helper, helper, "comment edit re-keys its target");
    assert_ne!(old_other, other);
    assert_eq!(run, symbol(before, "src/consumer.rs::run"));
    assert_eq!(sibling, symbol(before, "src/sibling.rs::second_caller"));
    for (from, to) in [(&run, &helper), (&run, &other), (&sibling, &helper)] {
        assert_eq!(
            after
                .edges()
                .iter()
                .filter(|edge| &edge.from_occurrence == from && &edge.to_occurrence == to)
                .count(),
            1,
            "each carried caller must point to the new occurrence exactly once"
        );
    }
    assert!(after.edges().iter().all(|edge| {
        edge.from_occurrence != old_helper
            && edge.to_occurrence != old_helper
            && edge.from_occurrence != old_other
            && edge.to_occurrence != old_other
    }));
    assert_eq!(
        after
            .edges()
            .iter()
            .filter(|edge| edge.to_occurrence == helper)
            .count(),
        2,
        "target fan-in survives repointing"
    );
    assert_eq!(
        after
            .edges()
            .iter()
            .filter(|edge| edge.from_occurrence == run)
            .count(),
        2,
        "untouched caller fan-out survives repointing"
    );
}
