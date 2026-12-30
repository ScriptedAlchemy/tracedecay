//! A one-file edit must publish the cold graph, including callers whose source
//! did not change when their target's occurrence did.

use tracedecay_code_index::chunks::content_digest;
use tracedecay_code_index::production::{CodeIndexBuildRequestV1, CodeIndexPublishedGenerationV1};
use tracedecay_domain::{RelationEdgeKindV1, SymbolOccurrenceId};

use crate::production_orchestration::{ActiveControl, applying_owner};
use crate::support::{capture_only, request};

const ROOT: &str = "pub mod consumer;\npub mod util;\npub mod other;\npub mod sibling;\n\
                    pub mod caller0;\npub mod caller1;\npub mod caller2;\npub mod caller3;\n";

fn tree_request(util: &str) -> CodeIndexBuildRequestV1 {
    let mut sources = vec![
        ("src/lib.rs".to_owned(), ROOT.to_owned()),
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
    let occurrences = sources
        .iter()
        .map(|(path, source)| {
            let digest = content_digest(format!("{path}\0{source}").as_bytes());
            format!("file.sparse.{}", digest.as_str().replace(':', "."))
        })
        .collect::<Vec<_>>();
    let rows = sources
        .iter()
        .zip(&occurrences)
        .map(|((path, source), occurrence)| (&**occurrence, &**path, "rust", &**source))
        .collect::<Vec<_>>();
    request(&rows)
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
            "caller{n} must bind the unrelated file"
        );
    }
}

#[test]
fn a_comment_repoints_every_carried_caller_to_the_new_occurrence() {
    let util = (0..8)
        .map(|n| {
            format!("pub struct Kind{n};\nimpl Kind{n} {{ pub fn new() -> Self {{ Kind{n} }} }}\n")
        })
        .collect::<String>()
        + "pub fn helper() -> u32 { 1 }\npub fn extra() -> u32 { 2 }\n";
    let owner = applying_owner();
    let before = owner
        .build(tree_request(&util), None, &ActiveControl)
        .unwrap();
    assert_unrelated_calls(&before);
    let edited = format!("{util}// comment only\n");
    let cold_request = tree_request(&edited);
    let mut sparse_request = cold_request.clone();
    capture_only(&mut sparse_request, &["src/util.rs"]);
    assert_eq!(sparse_request.captured_files.len(), 1);
    let after = owner
        .build(sparse_request, Some(&before), &ActiveControl)
        .expect("the successor publishes without recapturing callers");
    assert_unrelated_calls(&after);
    let cold = owner.build(cold_request, None, &ActiveControl).unwrap();
    assert_eq!(after.symbols(), cold.symbols());
    assert_eq!(after.edges(), cold.edges());

    let old_helper = symbol(&before, "src/util.rs::helper");
    let helper = symbol(&after, "src/util.rs::helper");
    let old_extra = symbol(&before, "src/util.rs::extra");
    let extra = symbol(&after, "src/util.rs::extra");
    let run = symbol(&after, "src/consumer.rs::run");
    let sibling = symbol(&after, "src/sibling.rs::second_caller");
    assert_ne!(
        old_helper, helper,
        "an edit changes the target's occurrence"
    );
    assert_ne!(old_extra, extra);
    assert_eq!(run, symbol(&before, "src/consumer.rs::run"));
    assert_eq!(sibling, symbol(&before, "src/sibling.rs::second_caller"));
    let mut calls = after
        .edges()
        .iter()
        .filter(|edge| [&run, &sibling].contains(&&edge.from_occurrence))
        .map(|edge| (&edge.from_occurrence, &edge.to_occurrence))
        .collect::<Vec<_>>();
    calls.sort();
    let mut expected = vec![(&run, &helper), (&run, &extra), (&sibling, &helper)];
    expected.sort();
    assert_eq!(calls, expected);
    assert!(after.edges().iter().all(|edge| {
        [&old_helper, &old_extra]
            .iter()
            .all(|old| edge.from_occurrence != **old && edge.to_occurrence != **old)
    }));
}
