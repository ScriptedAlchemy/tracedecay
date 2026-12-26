//! Authenticated generation metadata and the interruption check every build
//! phase shares.

use tracedecay_domain::CodeGenerationSourceCommitmentsV1;

use crate::{capabilities::expected_seal_digest, intake::INTAKE_DIGEST_SEPARATOR};

use super::resident_bytes::{ARC_HEADER_BYTES, compact_metadata_bytes};
use super::*;

/// Authenticated metadata of one sealed generation.
///
/// The full sealed generation can be gigabytes. This projection retains only
/// the manifest, snapshot, and statistics the partitioned manifest
/// carries; the manifest is authenticated before this value is observable.
#[derive(Clone, Debug)]
pub struct VerifiedSealedTextGenerationMetadataV1 {
    manifest: CodeGenerationManifestV1,
    snapshot: CodeSnapshotV1,
    statistics: CodeIndexGenerationStatisticsV1,
    sources: SealedGenerationSourcesV1,
}

/// The source inputs a sealed generation was built from beside its
/// snapshot: the repository parse identity and the ignored sources admitted
/// into it.
#[derive(Clone, Debug)]
pub(super) struct SealedGenerationSourcesV1 {
    pub(super) repository_parse_identity: CodeIndexRepositoryParseIdentityV1,
    pub(super) ignored_source_admissions: Vec<CodeIndexIgnoredSourceAdmissionV1>,
    pub(super) ignored_source_admissions_digest: ManifestDigest,
}

impl VerifiedSealedTextGenerationMetadataV1 {
    /// The value and its owned allocations, excluding an enclosing Arc header.
    pub fn retained_bytes(&self) -> usize {
        compact_metadata_bytes(self).saturating_sub(ARC_HEADER_BYTES)
    }

    pub(super) fn from_partitioned_manifest(
        manifest: CodeGenerationManifestV1,
        snapshot: CodeSnapshotV1,
        statistics: CodeIndexGenerationStatisticsV1,
        sources: SealedGenerationSourcesV1,
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        if manifest.source_commitments.is_none() {
            return Err(super::missing_source_commitments());
        }
        snapshot
            .validate()
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        let snapshot_digest = canonical_sha256(&(INTAKE_DIGEST_SEPARATOR, &snapshot))
            .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?;
        if snapshot_digest != manifest.snapshot_digest
            || expected_seal_digest(&manifest)
                .map_err(|error| CodeIndexProductionErrorV1::Contract(error.to_string()))?
                != manifest.seal.expected_digest
        {
            return Err(CodeIndexProductionErrorV1::Contract(
                "partitioned sealed text metadata does not verify".to_owned(),
            ));
        }
        Ok(Self {
            manifest,
            snapshot,
            statistics,
            sources,
        })
    }

    pub fn sealed_scope(&self) -> CodeIndexGenerationScopeV1 {
        CodeIndexGenerationScopeV1::for_snapshot(&self.snapshot)
    }

    pub fn repository_parse_identity(&self) -> &CodeIndexRepositoryParseIdentityV1 {
        &self.sources.repository_parse_identity
    }

    pub fn ignored_source_admissions(&self) -> &[CodeIndexIgnoredSourceAdmissionV1] {
        &self.sources.ignored_source_admissions
    }

    pub(super) fn ignored_source_admissions_capacity(&self) -> usize {
        self.sources.ignored_source_admissions.capacity()
    }

    pub fn ignored_source_admissions_digest(&self) -> &ManifestDigest {
        &self.sources.ignored_source_admissions_digest
    }

    pub fn manifest(&self) -> &CodeGenerationManifestV1 {
        &self.manifest
    }

    /// Compare every owner-controlled input this sealed generation was
    /// built under, including the policy census of its chunks.
    pub fn compatibility_with(
        &self,
        config: &CodeIndexProductionConfigV1,
    ) -> CodeIndexGenerationCompatibilityV1 {
        let mut compatibility = CodeIndexGenerationCompatibilityV1::for_metadata(
            &self.manifest,
            &self.snapshot,
            config,
        );
        compatibility.observe_submodule_policy(self.repository_parse_identity(), config);
        compatibility
    }

    pub fn source_commitments(
        &self,
    ) -> Result<&CodeGenerationSourceCommitmentsV1, CodeIndexProductionErrorV1> {
        self.manifest
            .source_commitments
            .as_ref()
            .ok_or_else(super::missing_source_commitments)
    }

    pub fn snapshot(&self) -> &CodeSnapshotV1 {
        &self.snapshot
    }

    pub fn generation_statistics(&self) -> &CodeIndexGenerationStatisticsV1 {
        &self.statistics
    }
}

pub(super) fn checkpoint(
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), CodeIndexProductionErrorV1> {
    if control.is_cancelled() {
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::Cancelled,
        ))
    } else if control.is_deadline_exceeded() {
        Err(CodeIndexProductionErrorV1::Interrupted(
            CodeIndexInterruptionV1::DeadlineExceeded,
        ))
    } else {
        Ok(())
    }
}
