use tracedecay_code_index::intake::{AdmittedSnapshotV1, IntakeRejectionV1};
use tracedecay_code_index::languages::StaticLanguageRegistry;
use tracedecay_domain::{CodeSnapshotFileV1, CodeSnapshotV1, SnapshotFileDispositionV1};

use crate::support::{id, request};

/// A snapshot of `(occurrence, path, language)` rows.
fn snapshot(files: &[(&str, &str, &str)]) -> CodeSnapshotV1 {
    let rows = files
        .iter()
        .map(|&(occurrence, path, _)| (occurrence, path, "rust", ""))
        .collect::<Vec<_>>();
    let mut snapshot = request(&rows).snapshot;
    for (file, (.., language)) in snapshot.files.iter_mut().zip(files) {
        file.language = Some(id(language));
    }
    snapshot
}

fn admit(snapshot: CodeSnapshotV1) -> Result<(), IntakeRejectionV1> {
    AdmittedSnapshotV1::admit(snapshot, &StaticLanguageRegistry::try_new().unwrap()).map(|_| ())
}

#[test]
fn a_snapshot_with_repeated_or_unordered_files_is_mixed() {
    let pair = snapshot(&[
        ("file.one", "src/a.rs", "rust"),
        ("file.two", "src/b.rs", "rust"),
    ]);
    assert_eq!(admit(pair.clone()), Ok(()));

    let mut occurrence = pair.clone();
    occurrence.files[1].file_occurrence_id = id("file.one");
    let mut path = pair.clone();
    path.files[1].logical_path = "src/a.rs".to_owned();
    let mut order = pair;
    order.files.reverse();
    // An unknown language does not hide the structure around it.
    let mut unknown = order.clone();
    unknown.files[0].language = Some(id("unknown"));
    for mixed in [occurrence, path, order, unknown] {
        assert_eq!(admit(mixed), Err(IntakeRejectionV1::MixedSnapshot));
    }
}

#[test]
fn a_present_file_needs_a_canonical_path_and_a_registered_language() {
    let one = snapshot(&[("file.one", "src/main.rs", "rust")]);
    let mut absolute = one.clone();
    absolute.files[0].logical_path = "/absolute/main.rs".to_owned();
    let mut undeclared = one.clone();
    undeclared.files[0].language = None;
    let unknown = snapshot(&[("file.one", "src/main.rs", "not-a-language")]);
    for invalid in [absolute, undeclared, unknown] {
        assert_eq!(admit(invalid), Err(IntakeRejectionV1::InvalidSnapshot));
    }

    // Capture states why it did not read a file, so no language is needed.
    for disposition in [
        SnapshotFileDispositionV1::Deleted,
        SnapshotFileDispositionV1::Renamed,
        SnapshotFileDispositionV1::Ignored,
        SnapshotFileDispositionV1::Binary,
        SnapshotFileDispositionV1::Generated,
        SnapshotFileDispositionV1::UnsupportedLanguage,
    ] {
        let mut unread = one.clone();
        unread.files[0] = CodeSnapshotFileV1 {
            language: None,
            disposition,
            ..unread.files[0].clone()
        };
        assert_eq!(admit(unread), Ok(()), "{disposition:?}");
    }
}
