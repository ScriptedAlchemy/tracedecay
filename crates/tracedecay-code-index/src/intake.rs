//! Snapshot intake: accept only a single, current, canonical repository
//! snapshot, and bind each file's bytes to it before parsing.
//!
//! Filesystem watching, repository reads, and snapshot coalescing belong to
//! capture, not this boundary.

use std::ops::Deref;

use serde::{Deserialize, Serialize};
use tracedecay_domain::{
    CodeSnapshotV1, ContentDigest, DomainError, ManifestDigest, ProjectId, RepositoryId,
    SnapshotFileDispositionV1, UtcMicros, ValidatedCodeFileV1, canonical_sha256,
};

use super::languages::LanguageRegistry;

/// A snapshot that passed intake validation. Constructed only by [`CodeIndexIntake::validate`].
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ValidatedCodeSnapshotV1 {
    pub snapshot: CodeSnapshotV1,
    pub intake_digest: ManifestDigest,
    pub validated_at: UtcMicros,
}

/// Why intake rejected a snapshot. Reject before parsing.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(tag = "rejection", content = "detail", rename_all = "snake_case")]
pub enum IntakeRejectionV1 {
    InvalidSnapshot,
    StaleSnapshot,
    MixedSnapshot,
}

/// The intake validation contract (Plan 25 phase 2). This is the only legal
/// entry into the indexer: architecture tests construct the indexer through
/// `CodeIndexIntake` and the projection sink only.
pub trait CodeIndexIntake {
    /// Validate one snapshot, rejecting stale, mixed, or invalid
    /// input before any parsing occurs.
    fn validate(
        &self,
        snapshot: CodeSnapshotV1,
    ) -> Result<ValidatedCodeSnapshotV1, IntakeRejectionV1>;

    /// Mint an opaque capability for one admitted snapshot.
    fn admit(&self, snapshot: CodeSnapshotV1) -> Result<AdmittedSnapshotV1, IntakeRejectionV1>;

    /// Bind one raw extraction input to an admitted snapshot capability.
    fn bind_file(
        &self,
        capability: &AdmittedSnapshotV1,
        project_id: &ProjectId,
        file: ValidatedCodeFileV1,
    ) -> Result<BoundCodeFileV1, IntakeRejectionV1>;
}

/// Domain separator for the canonical intake digest (Plan 25: digests are
/// domain-separated so cross-contract collisions are impossible).
pub const INTAKE_DIGEST_SEPARATOR: &str = "tracedecay.code-index-intake.v1";

/// Content digest over byte-exact source.
pub fn content_digest(bytes: &[u8]) -> ContentDigest {
    ContentDigest::of_bytes(bytes)
}

/// Opaque proof that [`CodeIndexIntake::admit`] accepted one exact
/// snapshot. It is intentionally neither deserializable nor publicly
/// constructible: only the intake boundary can mint source authority.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdmittedSnapshotV1 {
    snapshot: ValidatedCodeSnapshotV1,
}

impl AdmittedSnapshotV1 {
    /// The immutable validated snapshot bound to this capability.
    pub fn snapshot(&self) -> &ValidatedCodeSnapshotV1 {
        &self.snapshot
    }
}

/// Opaque extraction input whose bytes, file digest, and snapshot digest were
/// bound by [`CodeIndexIntake::bind_file`].
///
/// It names repository content, never the worktree or branch holding it:
/// linked worktrees sealing identical files hold identical file pages, and
/// each generation binds its own snapshot's worktree and reference.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BoundCodeFileAuthorityV1 {
    pub project_id: ProjectId,
    pub repository_id: RepositoryId,
    pub logical_path: String,
    pub content_digest: ContentDigest,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoundCodeFileV1 {
    file: ValidatedCodeFileV1,
    authority: BoundCodeFileAuthorityV1,
}

impl BoundCodeFileV1 {
    /// The byte-exact source authorized for extraction and chunking.
    pub fn source_bytes(&self) -> &[u8] {
        &self.file.source_bytes
    }

    pub fn authority(&self) -> &BoundCodeFileAuthorityV1 {
        &self.authority
    }

    pub(crate) fn validated_file(&self) -> &ValidatedCodeFileV1 {
        &self.file
    }
}

impl Deref for BoundCodeFileV1 {
    type Target = ValidatedCodeFileV1;

    fn deref(&self) -> &Self::Target {
        &self.file
    }
}

/// Registry-backed intake validator.
///
/// Admission checks, in order:
///
/// 1. `StaleSnapshot`, the snapshot is older than the configured maximum
///    age relative to the validator's reference time (only when a staleness
///    bound is configured).
/// 2. `MixedSnapshot`, the snapshot fails single-snapshot canonical
///    structure: duplicate file occurrence
///    identities or logical paths, or non-canonical file ordering (the
///    domain contract's snapshot validation owns these rules).
/// 3. `InvalidSnapshot`, the snapshot fails file canonical
///    structure (empty or non-canonical logical path, a `Present` file with
///    no declared language), or a `Present` file declares a language the
///    language registry does not know, capture must mark such files
///    `UnsupportedLanguage`, `Ignored`, `Binary`, or `Generated` instead of
///    presenting them as source.
///
/// The validator is pure: `reference_time` is supplied at construction so
/// validation is deterministic for a given validator instance.
pub struct SnapshotCodeIntake<R: LanguageRegistry> {
    registry: R,
    reference_time: UtcMicros,
    max_snapshot_age_micros: Option<i64>,
}

impl<R: LanguageRegistry> SnapshotCodeIntake<R> {
    /// Create an intake validator with no staleness bound.
    pub fn new(registry: R, reference_time: UtcMicros) -> Self {
        Self {
            registry,
            reference_time,
            max_snapshot_age_micros: None,
        }
    }

    /// Pin a staleness bound: snapshots captured more than
    /// `max_age_micros` before the reference time are rejected as stale.
    #[must_use]
    pub fn with_max_snapshot_age_micros(mut self, max_age_micros: i64) -> Self {
        self.max_snapshot_age_micros = Some(max_age_micros);
        self
    }

    /// The language registry backing admission decisions.
    pub fn registry(&self) -> &R {
        &self.registry
    }

    fn validate_snapshot(
        &self,
        snapshot: CodeSnapshotV1,
    ) -> Result<ValidatedCodeSnapshotV1, IntakeRejectionV1> {
        if let Some(max_age) = self.max_snapshot_age_micros {
            let age = self.reference_time.0.saturating_sub(snapshot.captured_at.0);
            if age > max_age {
                return Err(IntakeRejectionV1::StaleSnapshot);
            }
        }

        // Single-snapshot canonical structure and per-file form
        // are owned by the domain contract; map its errors to typed
        // rejections.
        snapshot.validate().map_err(|error| rejection_for(&error))?;

        // Registry-backed admission: every presented source file must
        // declare a language this build can extract.
        let admitted = snapshot.files.iter().all(|file| {
            file.disposition != SnapshotFileDispositionV1::Present
                || file
                    .language
                    .as_ref()
                    .is_some_and(|language| self.registry.descriptor(language).is_some())
        });
        if !admitted {
            return Err(IntakeRejectionV1::InvalidSnapshot);
        }

        let intake_digest = canonical_sha256(&(INTAKE_DIGEST_SEPARATOR, &snapshot))
            .expect("snapshots serialize canonically");
        Ok(ValidatedCodeSnapshotV1 {
            snapshot,
            intake_digest,
            validated_at: self.reference_time,
        })
    }
}

/// Map a domain snapshot-validation error to the typed intake rejection.
fn rejection_for(error: &DomainError) -> IntakeRejectionV1 {
    match error {
        // Duplicate or non-canonically-ordered occurrences or
        // paths mean the input mixes snapshots.
        DomainError::DuplicateId { .. } => IntakeRejectionV1::MixedSnapshot,
        DomainError::NonCanonical { field } if *field == "snapshot file order" => {
            IntakeRejectionV1::MixedSnapshot
        }
        // Everything else (logical-path form, present-without-language,
        // non-canonical identities) is invalid input.
        _ => IntakeRejectionV1::InvalidSnapshot,
    }
}

impl<R: LanguageRegistry> CodeIndexIntake for SnapshotCodeIntake<R> {
    fn validate(
        &self,
        snapshot: CodeSnapshotV1,
    ) -> Result<ValidatedCodeSnapshotV1, IntakeRejectionV1> {
        {
            let _span = tracing::trace_span!("code_index.intake.validation").entered();
            self.validate_snapshot(snapshot)
        }
    }

    fn admit(&self, snapshot: CodeSnapshotV1) -> Result<AdmittedSnapshotV1, IntakeRejectionV1> {
        {
            let _span = tracing::trace_span!("code_index.intake.admission").entered();
            self.validate_snapshot(snapshot)
                .map(|snapshot| AdmittedSnapshotV1 { snapshot })
        }
    }

    fn bind_file(
        &self,
        capability: &AdmittedSnapshotV1,
        project_id: &ProjectId,
        file: ValidatedCodeFileV1,
    ) -> Result<BoundCodeFileV1, IntakeRejectionV1> {
        crate::observe::measure_hot_loop!("code_index.intake.bind_file", {
            if project_id.validate().is_err() {
                return Err(IntakeRejectionV1::InvalidSnapshot);
            }
            if file.snapshot_digest != capability.snapshot.intake_digest
                || file.file.disposition != SnapshotFileDispositionV1::Present
                || content_digest(&file.source_bytes) != file.file.content_digest
                || std::str::from_utf8(&file.source_bytes).is_err()
            {
                return Err(IntakeRejectionV1::InvalidSnapshot);
            }
            let snapshot = &capability.snapshot.snapshot;
            // Admission validates unique paths in canonical order. Full row
            // equality also binds the occurrence and language at that path.
            let admitted_file = snapshot
                .files
                .binary_search_by(|admitted| admitted.logical_path.cmp(&file.file.logical_path))
                .ok()
                .map(|index| &snapshot.files[index]);
            if admitted_file != Some(&file.file) {
                return Err(IntakeRejectionV1::InvalidSnapshot);
            }
            let authority = BoundCodeFileAuthorityV1 {
                project_id: project_id.clone(),
                repository_id: snapshot.repository.clone(),
                logical_path: file.file.logical_path.clone(),
                content_digest: file.file.content_digest.clone(),
            };
            Ok(BoundCodeFileV1 { file, authority })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracedecay_domain::{
        CodeSnapshotFileV1, CommitId, ContentDigest, FileOccurrenceId, LanguageId, RefId,
        RepositoryId, WorktreeId,
    };

    use crate::languages::StaticLanguageRegistry;

    fn digest(byte: char) -> ContentDigest {
        ContentDigest::new(format!("sha256:{}", byte.to_string().repeat(64))).expect("valid digest")
    }

    fn lang(name: &str) -> LanguageId {
        LanguageId::new(name).expect("valid language id")
    }

    fn present_file(occurrence: &str, path: &str, language: &str) -> CodeSnapshotFileV1 {
        CodeSnapshotFileV1 {
            file_occurrence_id: FileOccurrenceId::new(format!("file.{occurrence}"))
                .expect("valid occurrence id"),
            logical_path: path.to_owned(),
            language: Some(lang(language)),
            content_digest: digest('a'),
            disposition: SnapshotFileDispositionV1::Present,
        }
    }

    fn snapshot(mut files: Vec<CodeSnapshotFileV1>) -> CodeSnapshotV1 {
        files.sort_by(|left, right| {
            (&left.logical_path, &left.file_occurrence_id)
                .cmp(&(&right.logical_path, &right.file_occurrence_id))
        });
        CodeSnapshotV1 {
            repository: RepositoryId::new("repo.fixture").expect("valid repo id"),
            worktree: Some(WorktreeId::new("worktree.fixture").expect("valid worktree id")),
            reference: Some(RefId::new("refs/heads/main").expect("valid ref id")),
            source_revision: Some(CommitId::new("commit.fixture").expect("valid commit id")),
            content_identity: digest('b'),
            captured_at: UtcMicros(1_000_000),
            files,
            omitted_sources: Vec::new(),
        }
    }

    fn intake() -> SnapshotCodeIntake<StaticLanguageRegistry> {
        SnapshotCodeIntake::new(StaticLanguageRegistry::new(), UtcMicros(2_000_000))
    }

    #[test]
    fn rejects_stale_snapshots_only_when_bounded() {
        let bounded = intake().with_max_snapshot_age_micros(500_000);
        let stale = snapshot(vec![present_file("one", "src/main.rs", "rust")]);
        assert_eq!(
            bounded.validate(stale.clone()),
            Err(IntakeRejectionV1::StaleSnapshot)
        );
        // The same snapshot passes without a staleness bound, and a fresh
        // snapshot passes the bound.
        intake().validate(stale).expect("unbounded admits");
        let mut fresh = snapshot(vec![present_file("one", "src/main.rs", "rust")]);
        fresh.captured_at = UtcMicros(1_800_000);
        bounded.validate(fresh).expect("fresh snapshot admitted");
    }

    #[test]
    fn rejects_mixed_snapshots() {
        // Duplicate file occurrence identity.
        let duplicate_occurrence = snapshot(vec![
            present_file("one", "src/a.rs", "rust"),
            present_file("one", "src/b.rs", "rust"),
        ]);
        assert_eq!(
            intake().validate(duplicate_occurrence),
            Err(IntakeRejectionV1::MixedSnapshot)
        );
        // Duplicate logical path.
        let duplicate_path = snapshot(vec![
            present_file("one", "src/a.rs", "rust"),
            present_file("two", "src/a.rs", "rust"),
        ]);
        assert_eq!(
            intake().validate(duplicate_path),
            Err(IntakeRejectionV1::MixedSnapshot)
        );
    }

    #[test]
    fn rejects_invalid_present_files_and_admits_explicit_dispositions() {
        // A present file without a declared language is invalid input.
        let mut no_language = present_file("one", "src/main.rs", "rust");
        no_language.language = None;
        assert_eq!(
            intake().validate(snapshot(vec![no_language])),
            Err(IntakeRejectionV1::InvalidSnapshot)
        );
        // A present file declaring an unregistered language must have been
        // marked unsupported by capture; presenting it is invalid input.
        let unknown_language = present_file("one", "src/main.rs", "not-a-language");
        assert_eq!(
            intake().validate(snapshot(vec![unknown_language])),
            Err(IntakeRejectionV1::InvalidSnapshot)
        );
        // A non-canonical logical path is invalid input.
        let mut bad_path = present_file("one", "src/main.rs", "rust");
        bad_path.logical_path = "/absolute/main.rs".to_owned();
        assert_eq!(
            intake().validate(snapshot(vec![bad_path])),
            Err(IntakeRejectionV1::InvalidSnapshot)
        );
        // Explicit capture dispositions for an unresolvable file admit.
        for disposition in [
            SnapshotFileDispositionV1::Deleted,
            SnapshotFileDispositionV1::Renamed,
            SnapshotFileDispositionV1::Ignored,
            SnapshotFileDispositionV1::Binary,
            SnapshotFileDispositionV1::Generated,
            SnapshotFileDispositionV1::UnsupportedLanguage,
        ] {
            let file = CodeSnapshotFileV1 {
                language: None,
                disposition,
                ..present_file("one", "src/main.unknownext", "rust")
            };
            intake()
                .validate(snapshot(vec![file]))
                .unwrap_or_else(|_| panic!("{disposition:?} admitted explicitly"));
        }
    }
}
