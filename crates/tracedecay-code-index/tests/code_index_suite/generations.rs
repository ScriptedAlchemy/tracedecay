use std::collections::BTreeSet;

use tracedecay_code_index::production::{
    CodeIndexInputErrorV1, CodeIndexProductionErrorV1, CodeIndexPublishedGenerationV1,
};
use tracedecay_domain::SnapshotFileDispositionV1;

use crate::production_orchestration::{ActiveControl, applying_owner};
use crate::support::{capture_only, file_symbols, request};

type File = (&'static str, &'static str, &'static str, &'static str);

const A: File = (
    "file.a",
    "src/a.rs",
    "rust",
    "pub fn alpha() -> u32 { 1 }\n",
);
const B: File = ("file.b", "src/b.rs", "rust", "pub fn beta() -> u32 { 2 }\n");
const C: File = (
    "file.c",
    "src/c.rs",
    "rust",
    "pub fn gamma() -> u32 { 3 }\n",
);
const D: File = (
    "file.d",
    "src/d.rs",
    "rust",
    "pub fn delta() -> u32 { 4 }\n",
);

/// Whether every symbol of `file` is the parent's own allocation.
fn shares_file(
    parent: &CodeIndexPublishedGenerationV1,
    child: &CodeIndexPublishedGenerationV1,
    file: &str,
) -> bool {
    let symbols = file_symbols(child, file);
    assert!(!symbols.is_empty(), "{file} publishes symbols");
    let before = file_symbols(parent, file);
    symbols.iter().all(|after| {
        before
            .iter()
            .any(|before| std::ptr::eq(&***before, &***after))
    })
}

/// Content decides reuse. An unchanged file needs no capture, and an edited one
/// cannot do without it.
#[test]
fn an_increment_extracts_only_new_and_edited_present_files() {
    let parent = applying_owner()
        .build(request(&[A, C, D]), None, &ActiveControl)
        .unwrap();
    let edited = (D.0, D.1, D.2, "pub fn delta_edited() -> u32 { 40 }\n");
    let mut next = request(&[A, B, C, edited]);
    next.snapshot.files[2].disposition = SnapshotFileDispositionV1::UnsupportedLanguage;
    let mut without_edit = next.clone();
    capture_only(&mut without_edit, &[A.1, B.1]);
    assert!(matches!(
        applying_owner().build(without_edit, Some(&parent), &ActiveControl),
        Err(CodeIndexProductionErrorV1::Input(
            CodeIndexInputErrorV1::MissingCapturedFile
        ))
    ));

    capture_only(&mut next, &[B.1, D.1]);
    let child = applying_owner()
        .build(next, Some(&parent), &ActiveControl)
        .unwrap();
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
