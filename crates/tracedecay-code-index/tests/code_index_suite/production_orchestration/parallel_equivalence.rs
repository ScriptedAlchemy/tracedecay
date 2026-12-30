use tracedecay_code_index::{
    parallelism,
    production::{CodeIndexBuildRequestV1, CodeIndexPublishedGenerationV1},
};
use tracedecay_domain::EdgeAuthorityV1;

use super::{ActiveControl, applying_owner};
use crate::support::{RUST_SOURCE, request};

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
fn multi_file_request(file_count: usize) -> CodeIndexBuildRequestV1 {
    let files = (0..file_count)
        .map(|index| {
            (
                format!("file.equivalence.{index:04}"),
                format!("src/equivalence/module_{index:04}.rs"),
                module_source(index, file_count),
            )
        })
        .collect::<Vec<_>>();
    let rows = files
        .iter()
        .map(|(occurrence, path, source)| (&**occurrence, &**path, "rust", &**source))
        .collect::<Vec<_>>();
    request(&rows)
}

fn at_width<R>(
    width: usize,
    file_count: usize,
    read: impl FnOnce(&CodeIndexPublishedGenerationV1) -> R,
) -> R {
    parallelism::force_indexing_workers_for_test(width);

    let generation = applying_owner()
        .build(multi_file_request(file_count), None, &ActiveControl)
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
