use std::{collections::BTreeSet, sync::Arc};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

use tracedecay_code_index::{
    chunks::content_digest,
    parallelism,
    production::{
        CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexProductionOwnerV1,
        CodeIndexPublishedGenerationV1, CodeIndexRepositoryParseIdentityV1,
    },
};
use tracedecay_domain::{
    CodeSnapshotFileV1, CodeSnapshotV1, EdgeAuthorityV1, FileOccurrenceId, LanguageId,
    RepositoryDirtyStateV1, RepositoryId, SnapshotFileDispositionV1, UtcMicros,
};

use super::{ActiveControl, config, projection_key};
use crate::support::{RUST_SOURCE, id};

/// One module's source: a body whose size varies with `index`, so per-file
/// parse and chunk cost varies widely, plus a uniquely named helper and an
/// imported call into the next module's helper.
fn module_source(index: usize, file_count: usize) -> String {
    let body = RUST_SOURCE.repeat(1 + (index % 7));
    let neighbour = (index + 1) % file_count;
    format!(
        "{body}\n\
         use crate::equivalence::module_{neighbour:04}::equivalence_helper_{neighbour:04};\n\
         pub fn equivalence_helper_{index:04}() {{}}\n\
         pub fn equivalence_caller_{index:04}() {{ equivalence_helper_{neighbour:04}(); }}\n\
         // file {index}\n"
    )
}

/// Multi-file build request whose files differ in content and in cost, so a
/// parallel sweep genuinely reorders completion relative to snapshot order,
/// and whose modules cross-reference each other, so sealing has real cross-file
/// references to resolve against the whole file set.
fn multi_file_request(file_count: usize, sealed_at: i64) -> CodeIndexBuildRequestV1 {
    let mut files = Vec::with_capacity(file_count);
    let mut captured = Vec::with_capacity(file_count);
    for index in 0..file_count {
        let bytes = module_source(index, file_count).into_bytes();
        let occurrence = id::<FileOccurrenceId>(&format!("file.equivalence.{index:04}"));
        files.push(CodeSnapshotFileV1 {
            file_occurrence_id: occurrence.clone(),
            logical_path: format!("src/equivalence/module_{index:04}.rs"),
            language: Some(id::<LanguageId>("rust")),
            content_digest: content_digest(&bytes),
            disposition: SnapshotFileDispositionV1::Present,
        });
        captured.push(CodeIndexCapturedFileV1 {
            file_occurrence_id: occurrence,
            source_bytes: Arc::from(bytes),
        });
    }
    let identity = content_digest(
        files
            .iter()
            .map(|file| file.logical_path.clone())
            .collect::<Vec<_>>()
            .join("\n")
            .as_bytes(),
    );

    CodeIndexBuildRequestV1 {
        resident_memory: std::sync::Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
        snapshot: CodeSnapshotV1 {
            repository: id::<RepositoryId>("repository.production"),
            worktree: None,
            reference: None,
            source_revision: None,
            content_identity: identity,
            captured_at: UtcMicros(1_000_000),
            files,
            omitted_sources: Vec::new(),
        },
        captured_files: captured,
        changed_files: BTreeSet::new(),
        invalidations: BTreeSet::new(),
        ignored_source_admissions: Vec::new(),
        repository_parse_identity: CodeIndexRepositoryParseIdentityV1 {
            include_submodules: false,
            tree: None,
            dirty: RepositoryDirtyStateV1::Dirty,
        },
        sealed_at: UtcMicros(sealed_at),
        target_projection_key: projection_key(),
    }
}

fn at_width<R>(
    width: usize,
    file_count: usize,
    read: impl FnOnce(&CodeIndexPublishedGenerationV1) -> R,
) -> R {
    parallelism::force_indexing_workers_for_test(width);

    let owner = CodeIndexProductionOwnerV1::new(config()).expect("production owner");
    let generation = owner
        .build(
            multi_file_request(file_count, 1_100_000),
            None,
            &ActiveControl,
        )
        .expect("equivalence generation publishes");

    let read = read(&generation);
    parallelism::clear_forced_indexing_workers_for_test();
    read
}
/// Every cross-file edge sealing bound, in the generation's own edge order.
fn name_resolved_edges(generation: &CodeIndexPublishedGenerationV1) -> Vec<String> {
    generation
        .edges()
        .iter()
        .filter(|edge| edge.authority == EdgeAuthorityV1::NameResolved)
        .map(|edge| {
            format!(
                "{}|{}|{:?}|{}..{}",
                edge.from_occurrence.as_str(),
                edge.to_occurrence.as_str(),
                edge.kind,
                edge.evidence_span.start_byte,
                edge.evidence_span.end_byte,
            )
        })
        .collect()
}

/// Cross-file references only resolve at sealing, where every file's symbols
/// finally exist together, and that resolution now fans out per file. A memo
/// that leaked between files, or a concatenation that lost file order, would
/// change which edges bind or where they sort, so the resolved edge vector
/// must be identical at width 1 and at full machine width. The count is pinned
/// so a fixture that stopped producing cross-file references cannot make this
/// pass by comparing two empty vectors.
pub(super) fn assert_cross_file_resolution_is_width_invariant() {
    const FILES: usize = 64;

    let sequential = at_width(1, FILES, name_resolved_edges);
    let parallel = at_width(
        parallelism::indexing_worker_target(64),
        FILES,
        name_resolved_edges,
    );

    assert_eq!(
        sequential.len(),
        FILES,
        "fixture stopped exercising cross-file resolution: {sequential:?}"
    );
    assert_eq!(
        sequential, parallel,
        "cross-file reference resolution changed with indexing width"
    );
}
