//! Snapshot intake: accept only one canonical repository snapshot.
//!
//! Filesystem watching, repository reads, and snapshot coalescing belong to
//! capture, not this boundary.

use tracedecay_domain::{
    CodeSnapshotV1, CommitId, ContentDigest, LanguageId, ManifestDigest, SnapshotFileDispositionV1,
    WorktreeId,
};

use super::blood::Text;
use super::languages::{LanguageRegistry, StaticLanguageRegistry};

/// Why intake rejected a snapshot. Reject before parsing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IntakeRejectionV1 {
    InvalidSnapshot,
    MixedSnapshot,
}

/// Content digest over byte-exact source.
pub fn content_digest(bytes: &[u8]) -> ContentDigest {
    ContentDigest::of_bytes(bytes)
}

/// A snapshot with canonical structure whose present files all have a
/// registered language. Only [`Self::admit`] makes one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdmittedSnapshotV1 {
    snapshot: CodeSnapshotV1,
    digest: ManifestDigest,
}

impl AdmittedSnapshotV1 {
    pub fn admit(
        snapshot: CodeSnapshotV1,
        registry: &StaticLanguageRegistry,
    ) -> Result<Self, IntakeRejectionV1> {
        let _span = tracedecay_domain::telemetry::span("code_index.intake.admission");
        // Blood hashes only what a capture fills in.
        if !snapshot.omitted_sources.is_empty() || snapshot.reference.is_some() {
            return Err(IntakeRejectionV1::InvalidSnapshot);
        }
        let scope = SnapshotScope {
            repository: snapshot.repository.as_str().into(),
            worktree: snapshot.worktree.as_ref().map(WorktreeId::as_str).into(),
            commit: (snapshot.source_revision.as_ref())
                .map(CommitId::as_str)
                .into(),
            content: snapshot.content_identity.as_str().into(),
            captured_at: u64::try_from(snapshot.captured_at.0)
                .map_err(|_| IntakeRejectionV1::InvalidSnapshot)?,
        };
        let rows = snapshot
            .files
            .iter()
            .map(|file| {
                let declared = (file.language.as_ref())
                    .filter(|_| file.disposition == SnapshotFileDispositionV1::Present);
                SnapshotRow {
                    path: file.logical_path.as_str().into(),
                    occurrence: file.file_occurrence_id.as_str().into(),
                    digest: file.content_digest.as_str().into(),
                    language: declared.map(LanguageId::as_str).into(),
                    state: match declared {
                        Some(language) if registry.descriptor(language).is_some() => 3,
                        Some(_) => 2,
                        None if file.disposition == SnapshotFileDispositionV1::Present => 1,
                        None => 0,
                    },
                }
            })
            .collect::<Vec<_>>();
        let mut digest = [0; 71];
        // SAFETY: every text outlives this synchronous call, and the output is
        // an exclusive array of a digest's length.
        let (status, trap) = unsafe {
            let status = td_snapshot_intake(
                &scope,
                rows.as_ptr(),
                rows.len(),
                digest.as_mut_ptr(),
                digest.len(),
            );
            (status, blood_last_trap_code())
        };
        match (status, trap) {
            (1, 0) => {}
            (2, 0) => return Err(IntakeRejectionV1::MixedSnapshot),
            _ => return Err(IntakeRejectionV1::InvalidSnapshot),
        }
        let digest = str::from_utf8(&digest)
            .ok()
            .and_then(|digest| ManifestDigest::new(digest).ok())
            .ok_or(IntakeRejectionV1::InvalidSnapshot)?;
        Ok(Self { snapshot, digest })
    }

    pub fn snapshot(&self) -> &CodeSnapshotV1 {
        &self.snapshot
    }

    pub(crate) fn digest(&self) -> &ManifestDigest {
        &self.digest
    }

    pub(crate) fn into_snapshot(self) -> CodeSnapshotV1 {
        self.snapshot
    }
}

#[repr(C)]
struct SnapshotScope {
    repository: Text,
    worktree: Text,
    commit: Text,
    content: Text,
    captured_at: u64,
}

/// One file as Blood's intake reads it. `state` is 0 for a file that is only
/// listed, then 1 undeclared, 2 unknown and 3 registered.
#[repr(C)]
struct SnapshotRow {
    path: Text,
    occurrence: Text,
    digest: Text,
    language: Text,
    state: u32,
}

unsafe extern "C" {
    fn td_snapshot_intake(
        scope: &SnapshotScope,
        files: *const SnapshotRow,
        count: usize,
        digest: *mut u8,
        digest_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}
