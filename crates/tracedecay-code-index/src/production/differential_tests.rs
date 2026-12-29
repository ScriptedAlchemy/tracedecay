use super::worker_tests::{worker_config, worker_id, worker_request_with_source};
use super::*;
use std::path::Path;
use tracedecay_domain::LanguageId;

pub(super) const FIXTURE_ROOT: &str = "../tracedecay-code-extraction/fixtures/cross-file-calls";

/// Every file under `root`, path-sorted, as `(root-relative path, source)`.
pub(super) fn fixture_files(root: &Path) -> Vec<(String, String)> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, String)>) {
        let mut entries = std::fs::read_dir(dir)
            .expect("fixture directory")
            .map(|entry| entry.expect("fixture entry").path())
            .collect::<Vec<_>>();
        entries.sort();
        for path in entries {
            if path.is_dir() {
                walk(root, &path, out);
            } else {
                let relative = path
                    .strip_prefix(root)
                    .expect("fixture path under root")
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push((
                    relative,
                    std::fs::read_to_string(&path).expect("fixture source"),
                ));
            }
        }
    }
    let mut files = Vec::new();
    walk(root, root, &mut files);
    files
}

pub(super) fn language_for(path: &str) -> &'static str {
    match path.rsplit('.').next() {
        Some("py") => "python",
        Some("go" | "mod") => "go",
        Some("java") => "java",
        Some("rb") => "ruby",
        Some("rs") => "rust",
        Some("toml") => "toml",
        Some("ts") => "typescript",
        Some("json") => "json",
        other => panic!("fixture file {path} has an unexpected extension {other:?}"),
    }
}
fn fixture_request(
    files: &[(String, String)],
    fresh: Option<usize>,
    over_parent: bool,
    sealed_at: i64,
) -> CodeIndexBuildRequestV1 {
    let mut request = worker_request_with_source("file.changed.seed", sealed_at, b"");
    request.snapshot.files.clear();
    request.captured_files.clear();
    let mut identity = Vec::new();
    for (ordinal, (path, source)) in files.iter().enumerate() {
        let edit = if fresh == Some(ordinal) {
            format!(".edited.{sealed_at}")
        } else {
            String::new()
        };
        let file_occurrence_id =
            worker_id::<FileOccurrenceId>(&format!("file.changed.{ordinal:03}{edit}"));
        let bytes = source.as_bytes();
        request.snapshot.files.push(CodeSnapshotFileV1 {
            file_occurrence_id: file_occurrence_id.clone(),
            logical_path: path.clone(),
            language: Some(worker_id::<LanguageId>(language_for(path))),
            content_digest: content_digest(bytes),
            disposition: SnapshotFileDispositionV1::Present,
        });
        if !over_parent || fresh == Some(ordinal) {
            request.captured_files.push(CodeIndexCapturedFileV1 {
                file_occurrence_id,
                source_bytes: Arc::from(bytes),
            });
        }
        identity.extend_from_slice(path.as_bytes());
        identity.push(0);
        identity.extend_from_slice(bytes);
    }
    if let Some(fresh) = fresh {
        request.changed_files.insert(files[fresh].0.clone());
    }
    request.snapshot.content_identity = content_digest(&identity);
    request
}

/// `source` with every whole-identifier `name` renamed to `renamed`.
fn rename_identifier(source: &str, name: &str, renamed: &str) -> String {
    let is_identifier = |character: char| character.is_alphanumeric() || character == '_';
    let mut out = String::with_capacity(source.len());
    let mut rest = source;
    while let Some(at) = rest.find(name) {
        let before = rest[..at].chars().next_back();
        let after = rest[at + name.len()..].chars().next();
        out.push_str(&rest[..at]);
        if before.is_some_and(is_identifier) || after.is_some_and(is_identifier) {
            out.push_str(name);
        } else {
            out.push_str(renamed);
        }
        rest = &rest[at + name.len()..];
    }
    out.push_str(rest);
    out
}

#[derive(Default)]
struct DifferentialCounts {
    edits: usize,
    moved: usize,
}
fn assert_seals_like_cold(
    base_tree: &[(String, String)],
    base_fresh: Option<usize>,
    edited_tree: &[(String, String)],
    index: usize,
    counts: &mut DifferentialCounts,
) {
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let control = &UninterruptibleCodeIndexControlV1;
    let parent = owner
        .build(
            fixture_request(base_tree, base_fresh, false, 1100000),
            None,
            control,
        )
        .unwrap();
    let edited = owner
        .build(
            fixture_request(edited_tree, Some(index), true, 1200000),
            Some(&parent),
            control,
        )
        .unwrap();
    let cold = CodeIndexProductionOwnerV1::new(worker_config())
        .unwrap()
        .build(
            fixture_request(edited_tree, Some(index), false, 1200000),
            None,
            control,
        )
        .unwrap();
    assert_eq!(edited.edges(), cold.edges());
    assert_eq!(edited.unresolved_calls(), cold.unresolved_calls());
    assert_eq!(edited.statistics, cold.statistics);
    assert_eq!(edited.coverage, cold.coverage);
    assert_eq!(edited.imports(), cold.imports());
    for file in edited.files.iter() {
        let prior = parent
            .files
            .iter()
            .find(|f| f.authority.logical_path == file.authority.logical_path)
            .unwrap();
        if file.authority.logical_path != edited_tree[index].0 {
            assert!(Arc::ptr_eq(file, prior));
        }
    }
    counts.edits += 1;
    if edited.edges() != parent.edges() || edited.unresolved_calls() != parent.unresolved_calls() {
        counts.moved += 1;
    }
}
fn differential_counts(language: &str) -> DifferentialCounts {
    let tree = fixture_files(&Path::new(FIXTURE_ROOT).join(language));

    let base = CodeIndexProductionOwnerV1::new(worker_config())
        .unwrap()
        .build(
            fixture_request(&tree, None, false, 1000000),
            None,
            &UninterruptibleCodeIndexControlV1,
        )
        .unwrap();
    let mut counts = DifferentialCounts::default();
    for index in 0..tree.len() {
        let (path, source) = &tree[index];
        if matches!(language_for(path), "toml" | "json") || path.ends_with("go.mod") {
            continue;
        }
        let mut shifted = tree.clone();
        shifted[index].1 = format!("\n\n{source}");
        assert_seals_like_cold(&tree, None, &shifted, index, &mut counts);

        let file = base
            .files
            .iter()
            .find(|file| &file.authority.logical_path == path)
            .expect("fixture file sealed");
        let mut names = file
            .artifacts
            .symbols
            .iter()
            .map(|symbol| symbol.simple_name.clone())
            .filter(|name| {
                name.chars()
                    .all(|character| character.is_alphanumeric() || character == '_')
            })
            .collect::<Vec<_>>();
        names.sort();
        names.dedup();
        for name in names {
            let mut renamed = tree.clone();
            renamed[index].1 = rename_identifier(source, &name, &format!("{name}Renamed"));
            assert_seals_like_cold(&tree, None, &renamed, index, &mut counts);
            assert_seals_like_cold(&renamed, Some(index), &tree, index, &mut counts);
        }
    }
    counts
}

#[test]
fn incremental_answers_match_fresh_builds_for_shifted_and_renamed_symbols() {
    for language in ["rust", "typescript", "python", "go", "java", "ruby"] {
        let counts = differential_counts(language);
        assert!(
            counts.edits > 0 && counts.moved > 0,
            "no changed answers for {language}"
        );
    }
}
