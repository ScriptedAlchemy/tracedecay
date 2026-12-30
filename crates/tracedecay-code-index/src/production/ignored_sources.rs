use std::collections::BTreeSet;
use std::sync::Arc;

use tracedecay_process_resources::resident_memory::ProcessResidentMemoryV1;

use serde::{Deserialize, Serialize};
use tracedecay_domain::{
    CodeSnapshotV1, DomainError, ManifestDigest, ProjectionKeyV1, RepositoryDirtyStateV1,
    SnapshotFileDispositionV1, TreeId, UtcMicros, canonical_sha256, validate_code_logical_path,
};

use super::{CodeIndexCapturedFileV1, CodeIndexProductionErrorV1, CodeIndexPublishedGenerationV1};
use crate::generations::RebuildTriggerV1;

const IGNORED_SOURCE_ROSTER_DIGEST_DOMAIN: &str = "tracedecay.code-index.ignored-source-roster.v1";

/// One source path that a dirty-worktree capture explicitly admitted
/// despite ordinary ignore policy.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeIndexIgnoredSourceAdmissionV1 {
    pub logical_path: String,
}

/// Inputs for one complete immutable code-index generation.
#[derive(Clone, Debug)]
pub struct CodeIndexBuildRequestV1 {
    /// The invoking process's canonical ledger and pressure authority. Source,
    /// bounded extraction scratch, and retained construction facts share it.
    pub resident_memory: Arc<ProcessResidentMemoryV1>,
    pub snapshot: CodeSnapshotV1,
    pub captured_files: Vec<CodeIndexCapturedFileV1>,
    /// Capture-reported paths are evidence only; digest equality remains the
    /// sole reuse authority.
    pub changed_files: BTreeSet<String>,
    /// Additional conservative invalidations that the application boundary,
    /// rather than the snapshot, is authoritative to report.
    pub invalidations: BTreeSet<RebuildTriggerV1>,
    /// Exact Git tree and dirty-state evidence paired with the snapshot's
    /// repository/worktree/ref/commit identity. Missing tree is truthful for
    /// unborn or unavailable Git state and never replaced with a digest.
    pub repository_parse_identity: CodeIndexRepositoryParseIdentityV1,
    /// Canonical paths admitted from ignored source roots for this exact dirty
    /// snapshot. The roster is required even when empty.
    pub ignored_source_admissions: Vec<CodeIndexIgnoredSourceAdmissionV1>,
    pub sealed_at: UtcMicros,
    pub target_projection_key: ProjectionKeyV1,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeIndexRepositoryParseIdentityV1 {
    /// Every sealed generation records its admission policy explicitly.
    /// Missing policy evidence is an incompatible persisted shape, not default-off.
    pub include_submodules: bool,
    pub tree: Option<TreeId>,
    pub dirty: RepositoryDirtyStateV1,
}

#[derive(Serialize)]
struct IgnoredSourceRosterDigestInputV1<'a> {
    domain: &'static str,
    admissions: &'a [CodeIndexIgnoredSourceAdmissionV1],
}

#[derive(Clone, Debug)]
pub(super) struct IgnoredSourceRosterV1 {
    admissions: Vec<CodeIndexIgnoredSourceAdmissionV1>,
    digest: ManifestDigest,
}

unsafe extern "C" {
    fn td_ignored_sources(
        dirty: bool,
        pinned: bool,
        admissions: usize,
        files: usize,
        context: usize,
        load: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

struct Paths<'a> {
    snapshot: &'a CodeSnapshotV1,
    admissions: &'a [CodeIndexIgnoredSourceAdmissionV1],
    error: Option<DomainError>,
}

unsafe extern "C" fn load_path(
    context: usize,
    admission: bool,
    index: usize,
    slot: *mut [usize; 2],
    len: usize,
) -> u32 {
    // SAFETY: the walk lends Paths exclusively for each synchronous callback.
    let paths = unsafe { &mut *(context as *mut Paths<'_>) };
    if slot.is_null() || len != 2 {
        return 0;
    }
    let (path, present) = if admission {
        let Some(row) = paths.admissions.get(index) else {
            return 0;
        };
        if let Err(error) = validate_code_logical_path(&row.logical_path) {
            paths.error = Some(error);
            return 0;
        }
        (&row.logical_path, true)
    } else {
        let Some(row) = paths.snapshot.files.get(index) else {
            return 0;
        };
        (
            &row.logical_path,
            row.disposition == SnapshotFileDispositionV1::Present,
        )
    };
    // SAFETY: SourceProvider lends two writable words. The immutable inputs
    // own the path bytes through the entire walk.
    unsafe { slot.write([path.as_ptr() as usize, path.len()]) };
    if present { 1 } else { 2 }
}

impl IgnoredSourceRosterV1 {
    pub(super) fn admit(
        snapshot: &CodeSnapshotV1,
        repository_parse_identity: &CodeIndexRepositoryParseIdentityV1,
        admissions: &[CodeIndexIgnoredSourceAdmissionV1],
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        Ok(Self {
            digest: Self::checked_digest(snapshot, repository_parse_identity, admissions)?,
            admissions: admissions.to_vec(),
        })
    }

    pub(super) fn validate(
        &self,
        snapshot: &CodeSnapshotV1,
        repository_parse_identity: &CodeIndexRepositoryParseIdentityV1,
    ) -> Result<(), CodeIndexProductionErrorV1> {
        if Self::checked_digest(snapshot, repository_parse_identity, &self.admissions)?
            != self.digest
        {
            return Err(CodeIndexProductionErrorV1::Contract(
                "ignored-source roster digest does not match its admissions".to_owned(),
            ));
        }
        Ok(())
    }

    fn checked_digest(
        snapshot: &CodeSnapshotV1,
        identity: &CodeIndexRepositoryParseIdentityV1,
        admissions: &[CodeIndexIgnoredSourceAdmissionV1],
    ) -> Result<ManifestDigest, CodeIndexProductionErrorV1> {
        const { assert!(size_of::<usize>() == size_of::<u64>()) };
        let mut paths = Paths {
            snapshot,
            admissions,
            error: None,
        };
        // SAFETY: Blood calls load_path serially and retains no borrowed path.
        let (status, trap) = unsafe {
            let status = td_ignored_sources(
                identity.dirty == RepositoryDirtyStateV1::Dirty,
                snapshot.source_revision.is_some(),
                admissions.len(),
                snapshot.files.len(),
                std::ptr::from_mut(&mut paths) as usize,
                load_path as *const () as usize,
            );
            (status, blood_last_trap_code())
        };
        if let Some(error) = paths.error {
            return Err(CodeIndexProductionErrorV1::Contract(error.to_string()));
        }
        let reject = |reason: &str| Err(CodeIndexProductionErrorV1::Contract(reason.to_owned()));
        match (status, trap) {
            (1, 0) => canonical_sha256(&IgnoredSourceRosterDigestInputV1 {
                domain: IGNORED_SOURCE_ROSTER_DIGEST_DOMAIN,
                admissions,
            })
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string())),
            (2, 0) => {
                reject("ignored-source admissions require an unpinned dirty repository snapshot")
            }
            (3, 0) => reject("ignored-source admissions must be ordered and unique"),
            (4, 0) => reject("ignored-source admission is absent from the snapshot"),
            (5, 0) => {
                reject("ignored-source admission must identify exactly one present snapshot file")
            }
            _ => Err(CodeIndexProductionErrorV1::Contract(format!(
                "ignored-source validation failed ({status}, trap {trap})"
            ))),
        }
    }
}

impl CodeIndexPublishedGenerationV1 {
    pub fn repository_parse_identity(&self) -> &CodeIndexRepositoryParseIdentityV1 {
        &self.repository_parse_identity
    }

    pub fn ignored_source_admissions(&self) -> &[CodeIndexIgnoredSourceAdmissionV1] {
        &self.ignored_source_roster.admissions
    }
}

#[cfg(test)]
mod parse_identity_tests {
    use super::CodeIndexRepositoryParseIdentityV1;
    use tracedecay_domain::RepositoryDirtyStateV1;

    #[test]
    fn sealed_parse_identity_requires_an_explicit_submodule_policy() {
        for include_submodules in [false, true] {
            let identity = CodeIndexRepositoryParseIdentityV1 {
                include_submodules,
                tree: None,
                dirty: RepositoryDirtyStateV1::Clean,
            };
            let serialized = serde_json::to_value(&identity).expect("serialize parse identity");
            assert_eq!(
                serialized
                    .get("include_submodules")
                    .and_then(serde_json::Value::as_bool),
                Some(include_submodules)
            );
            let restored: CodeIndexRepositoryParseIdentityV1 =
                serde_json::from_value(serialized.clone()).expect("explicit policy round trip");
            assert_eq!(restored, identity);

            let mut missing_policy = serialized;
            missing_policy
                .as_object_mut()
                .expect("parse identity object")
                .remove("include_submodules");
            let refused: Result<CodeIndexRepositoryParseIdentityV1, _> =
                serde_json::from_value(missing_policy);
            assert!(
                refused
                    .unwrap_err()
                    .to_string()
                    .contains("include_submodules"),
                "missing policy must be rejected"
            );
        }
    }
}
