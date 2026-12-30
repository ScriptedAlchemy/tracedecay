//! Snapshot intake: accept only one canonical repository snapshot.
//!
//! Filesystem watching, repository reads, and snapshot coalescing belong to
//! capture, not this boundary.

use std::panic::{AssertUnwindSafe, catch_unwind};

use tracedecay_domain::{
    CodeSnapshotV1, ContentDigest, DomainError, ManifestDigest, SnapshotFileDispositionV1,
    canonical_sha256,
};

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
        let input = (&snapshot, registry);
        // SAFETY: Blood borrows the snapshot and registry synchronously and
        // calls snapshot_fact with them. No pointer escapes.
        let (status, trap) = unsafe {
            let status = td_snapshot_intake(
                snapshot.files.len(),
                std::ptr::from_ref(&input) as usize,
                snapshot_fact as *const () as usize,
            );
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

unsafe extern "C" {
    fn td_snapshot_intake(files: usize, context: usize, read: usize) -> u32;
    fn blood_last_trap_code() -> i32;
}

unsafe extern "C" fn snapshot_fact(context: usize, field: u32, index: usize) -> u32 {
    // SAFETY: validate_snapshot lends this pair for the duration of the walk.
    let (snapshot, registry) =
        unsafe { &*(context as *const (&CodeSnapshotV1, &StaticLanguageRegistry)) };
    catch_unwind(AssertUnwindSafe(|| match field {
        1 => match snapshot.validate() {
            Ok(()) => 1,
            Err(DomainError::DuplicateId { .. }) => 2,
            Err(DomainError::NonCanonical {
                field: "snapshot file order",
            }) => 2,
            Err(_) => 0,
        },
        2 => match snapshot.files.get(index) {
            Some(file) if file.disposition == SnapshotFileDispositionV1::Present => 1,
            Some(_) => 2,
            None => 0,
        },
        3 => u32::from(
            snapshot
                .files
                .get(index)
                .and_then(|file| file.language.as_ref())
                .and_then(|language| registry.descriptor(language))
                .is_some(),
        ),
        _ => 0,
    }))
    .unwrap_or(0)
}
