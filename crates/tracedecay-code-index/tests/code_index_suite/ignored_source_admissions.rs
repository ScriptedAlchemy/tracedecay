use std::sync::Arc;

use tracedecay_code_index::{
    chunks::content_digest,
    production::{
        CodeIndexBuildRequestV1, CodeIndexIgnoredSourceAdmissionV1, CodeIndexProductionOwnerV1,
        CodeIndexPublishedGenerationV1,
    },
};
use tracedecay_domain::{CommitId, RepositoryDirtyStateV1, SnapshotFileDispositionV1};

use crate::{
    production_orchestration::{
        ActiveControl, add_present_typescript_file, applying_owner, config, request_with_source,
    },
    support::id,
};

const PRIMARY_IGNORED_PATH: &str = "node_modules/alpha/index.ts";
const SECONDARY_IGNORED_PATH: &str = "node_modules/zeta/index.ts";
const PRIMARY_IGNORED_SOURCE: &str = "export interface Alpha { value: string }\n";
const SECONDARY_IGNORED_SOURCE: &str = "export const zeta = 2;\n";

fn admission(logical_path: &str) -> CodeIndexIgnoredSourceAdmissionV1 {
    CodeIndexIgnoredSourceAdmissionV1 {
        logical_path: logical_path.to_owned(),
    }
}

fn request_with_ignored_sources(
    ignored_source_admissions: Vec<CodeIndexIgnoredSourceAdmissionV1>,
) -> CodeIndexBuildRequestV1 {
    let mut request = request_with_source(
        "file.ignored-roster.root",
        1_700_000,
        "commit.ignored-roster",
        "tree.ignored-roster",
        "pub fn root() -> u32 { 1 }\n",
    );
    add_present_typescript_file(
        &mut request,
        "file.ignored-roster.alpha",
        PRIMARY_IGNORED_PATH,
        PRIMARY_IGNORED_SOURCE,
    );
    add_present_typescript_file(
        &mut request,
        "file.ignored-roster.zeta",
        SECONDARY_IGNORED_PATH,
        SECONDARY_IGNORED_SOURCE,
    );
    request.snapshot.files.sort_by(|left, right| {
        (&left.logical_path, &left.file_occurrence_id)
            .cmp(&(&right.logical_path, &right.file_occurrence_id))
    });
    let complete_content = request
        .captured_files
        .iter()
        .flat_map(|file| file.source_bytes.iter().copied())
        .collect::<Vec<_>>();
    request.snapshot.content_identity = content_digest(&complete_content);
    request.snapshot.source_revision = None;
    request.ignored_source_admissions = ignored_source_admissions;
    request
        .snapshot
        .validate()
        .expect("ignored-source fixture snapshot is canonical");
    request
}

fn publish(request: CodeIndexBuildRequestV1) -> Arc<CodeIndexPublishedGenerationV1> {
    let owner = applying_owner();
    Arc::new(
        owner
            .build(request, None, &ActiveControl)
            .expect("ignored-source generation publishes"),
    )
}

fn assert_rejected_before_publication(request: CodeIndexBuildRequestV1) {
    let owner = CodeIndexProductionOwnerV1::new(config()).expect("production owner");

    owner
        .build(request, None, &ActiveControl)
        .expect_err("invalid ignored-source admission must be rejected");
}
#[test]
fn sorted_unique_ignored_source_roster_round_trips_with_present_snapshot_membership() {
    let generation = publish(request_with_ignored_sources(vec![
        admission(PRIMARY_IGNORED_PATH),
        admission(SECONDARY_IGNORED_PATH),
    ]));

    assert_eq!(
        generation
            .ignored_source_admissions()
            .iter()
            .map(|entry| entry.logical_path.as_str())
            .collect::<Vec<_>>(),
        vec![PRIMARY_IGNORED_PATH, SECONDARY_IGNORED_PATH]
    );
    assert_eq!(
        generation.repository_parse_identity().dirty,
        RepositoryDirtyStateV1::Dirty
    );
    for entry in generation.ignored_source_admissions() {
        assert!(generation.snapshot().files.iter().any(|file| {
            file.logical_path.as_str() == entry.logical_path.as_str()
                && file.disposition == SnapshotFileDispositionV1::Present
        }));
    }
}

#[test]
fn ignored_source_roster_requires_dirty_repository_evidence() {
    for dirty in [
        RepositoryDirtyStateV1::Clean,
        RepositoryDirtyStateV1::Conflicted,
    ] {
        let mut request = request_with_ignored_sources(vec![admission(PRIMARY_IGNORED_PATH)]);
        request.repository_parse_identity.dirty = dirty;
        assert_rejected_before_publication(request);
    }
}

#[test]
fn ignored_source_roster_requires_snapshot_without_source_revision() {
    let mut request = request_with_ignored_sources(vec![admission(PRIMARY_IGNORED_PATH)]);
    request.snapshot.source_revision = Some(id::<CommitId>("commit.must-not-pin"));

    assert_rejected_before_publication(request);
}

#[test]
fn ignored_source_roster_rejects_duplicate_paths_before_publication() {
    let request = request_with_ignored_sources(vec![
        admission(PRIMARY_IGNORED_PATH),
        admission(PRIMARY_IGNORED_PATH),
    ]);

    assert_rejected_before_publication(request);
}

#[test]
fn ignored_source_roster_rejects_unsorted_paths_before_publication() {
    let request = request_with_ignored_sources(vec![
        admission(SECONDARY_IGNORED_PATH),
        admission(PRIMARY_IGNORED_PATH),
    ]);

    assert_rejected_before_publication(request);
}

#[test]
fn ignored_source_roster_rejects_noncanonical_paths_before_publication() {
    let request =
        request_with_ignored_sources(vec![admission("node_modules/alpha/../alpha/index.ts")]);

    assert_rejected_before_publication(request);
}

#[test]
fn ignored_source_roster_rejects_paths_missing_from_the_snapshot() {
    let mut request = request_with_ignored_sources(vec![admission(SECONDARY_IGNORED_PATH)]);
    let missing_occurrence = request
        .snapshot
        .files
        .iter()
        .find(|file| file.logical_path == SECONDARY_IGNORED_PATH)
        .map(|file| file.file_occurrence_id.clone())
        .expect("secondary ignored source exists in the fixture");
    request
        .snapshot
        .files
        .retain(|file| file.file_occurrence_id != missing_occurrence);
    request
        .captured_files
        .retain(|file| file.file_occurrence_id != missing_occurrence);
    request.changed_files.remove(SECONDARY_IGNORED_PATH);

    assert_rejected_before_publication(request);
}

#[test]
fn ignored_source_roster_rejects_snapshot_membership_that_is_not_present() {
    let mut request = request_with_ignored_sources(vec![admission(SECONDARY_IGNORED_PATH)]);
    let admitted_occurrence = request
        .snapshot
        .files
        .iter_mut()
        .find(|file| file.logical_path == SECONDARY_IGNORED_PATH)
        .map(|file| {
            file.disposition = SnapshotFileDispositionV1::Ignored;
            file.file_occurrence_id.clone()
        })
        .expect("secondary ignored source exists in the fixture");
    request
        .captured_files
        .retain(|file| file.file_occurrence_id != admitted_occurrence);

    assert_rejected_before_publication(request);
}
