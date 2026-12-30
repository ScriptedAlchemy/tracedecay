//! Snapshot intake: accept only one canonical repository snapshot.
//!
//! Filesystem watching, repository reads, and snapshot coalescing belong to
//! capture, not this boundary.

use tracedecay_domain::{
    CodeSnapshotV1, ContentDigest, ManifestDigest, SnapshotFileDispositionV1, canonical_sha256,
    validate_code_logical_path,
};

use super::blood::Text;
use super::languages::{LanguageRegistry, StaticLanguageRegistry};

/// Why intake rejected a snapshot. Reject before parsing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IntakeRejectionV1 {
    InvalidSnapshot,
    MixedSnapshot,
}

/// Domain separator for the canonical intake digest.
pub const INTAKE_DIGEST_SEPARATOR: &str = "tracedecay.code-index-intake.v1";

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
        // No capture omits a source from the rows, so nothing states a rule for one.
        if !snapshot.omitted_sources.is_empty() {
            return Err(IntakeRejectionV1::InvalidSnapshot);
        }
        let rows = snapshot
            .files
            .iter()
            .map(|file| SnapshotRow {
                path: file.logical_path.as_str().into(),
                occurrence: file.file_occurrence_id.as_str().into(),
                language: match &file.language {
                    _ if file.disposition != SnapshotFileDispositionV1::Present => 0,
                    None => 1,
                    Some(language) if registry.descriptor(language).is_none() => 2,
                    Some(_) => 3,
                },
                canonical: validate_code_logical_path(&file.logical_path).is_ok(),
            })
            .collect::<Vec<_>>();
        // SAFETY: the rows and the texts they name outlive this synchronous call.
        let (status, trap) = unsafe {
            let status = td_snapshot_intake(rows.as_ptr(), rows.len());
            (status, blood_last_trap_code())
        };
        match (status, trap) {
            (1, 0) => {}
            (2, 0) => return Err(IntakeRejectionV1::MixedSnapshot),
            _ => return Err(IntakeRejectionV1::InvalidSnapshot),
        }
        let digest = canonical_sha256(&(INTAKE_DIGEST_SEPARATOR, &snapshot))
            .map_err(|_| IntakeRejectionV1::InvalidSnapshot)?;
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

/// One file as Blood's intake reads it. `language` is 0 for a file that is only
/// listed, then 1 undeclared, 2 unknown and 3 registered.
#[repr(C)]
struct SnapshotRow {
    path: Text,
    occurrence: Text,
    language: u32,
    canonical: bool,
}

unsafe extern "C" {
    fn td_snapshot_intake(files: *const SnapshotRow, count: usize) -> u32;
    fn blood_last_trap_code() -> i32;
}
