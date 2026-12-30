//! Projection execution and atomic publication handoff.
//!
//! Canonical receipt construction authenticates one immutable changed-chunk
//! request before preparing a publication handoff. Reused partitions remain
//! compact; projection-key replays require every current chunk to be explicit.
//! Store-owned transactions, active pointers, retries and scheduling remain
//! outside this module.

use std::sync::Arc;

use serde::ser::{Serialize, Serializer};
use thiserror::Error;
use tracedecay_domain::{
    CodeGenerationId, ManifestDigest, ProjectionBatchRequestV1, ProjectionKeyV1,
    projection_publication_digest_for_receipts,
};

pub use super::receipts::{
    ChunkProjectionDecisionV1, ProjectionReceiptErrorV1, batch_can_activate, build_batch_receipt,
    expected_request_digest, verify_batch_receipt,
};
use super::receipts::{ReplayBoundary, replay_rows, validate_request};

/// Why a projection batch cannot cross the atomic publication boundary.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum ProjectionPublicationErrorV1 {
    #[error(transparent)]
    Receipt(#[from] ProjectionReceiptErrorV1),
}

/// Canonical receipt rows replay from the immutable request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectionPublicationHandoffV1 {
    state: Arc<ProjectionPublicationStateV1>,
}

#[derive(Debug, PartialEq, Eq)]
struct ProjectionPublicationStateV1 {
    request: ProjectionBatchRequestV1,
    publication_digest: ManifestDigest,
}

impl ProjectionPublicationHandoffV1 {
    pub fn request(&self) -> &ProjectionBatchRequestV1 {
        &self.state.request
    }

    pub fn publication_digest(&self) -> &ManifestDigest {
        &self.state.publication_digest
    }

    pub fn request_digest(&self) -> &ManifestDigest {
        &self.state.request.request_digest
    }

    pub fn source_generation(&self) -> &CodeGenerationId {
        &self.state.request.changes.to_generation
    }

    pub fn source_manifest_digest(&self) -> &ManifestDigest {
        &self.state.request.changes.manifest_digest
    }

    pub fn target_projection_key(&self) -> &ProjectionKeyV1 {
        &self.state.request.target_projection_key
    }

    pub fn receipt_count(&self) -> usize {
        self.state.request.changes.added_or_changed.len() + self.state.request.changes.deleted.len()
    }

    pub fn reused_count(&self) -> u64 {
        self.state.request.changes.reused_count
    }

    /// Serialize the canonical receipt rows in chunk order without collecting
    /// them. The publication digest seals this same sequence.
    pub fn receipt_rows(&self) -> impl Serialize + '_ {
        ProjectionReceiptRowsV1 {
            request: &self.state.request,
        }
    }

    pub(crate) fn shared_value_size(&self) -> usize {
        std::mem::size_of::<ProjectionPublicationStateV1>()
    }
}

struct ProjectionReceiptRowsV1<'a> {
    request: &'a ProjectionBatchRequestV1,
}

impl Serialize for ProjectionReceiptRowsV1<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        replay_rows(self.request, serializer)
    }
}

/// Prepare one immutable changed-chunk request under the publication digest that
/// expanded evidence carries. The store still owns activation.
#[tracing::instrument(
    name = "code_index.build.project_publication",
    level = "trace",
    skip_all
)]
pub fn project_for_publication(
    request: ProjectionBatchRequestV1,
) -> Result<ProjectionPublicationHandoffV1, ProjectionPublicationErrorV1> {
    validate_request(&request, ReplayBoundary::Publication)?;
    let rows = ProjectionReceiptRowsV1 { request: &request };
    let publication_digest = projection_publication_digest_for_receipts(
        &request.target_projection_key,
        &request.request_digest,
        &request.changes.to_generation,
        &request.changes.manifest_digest,
        &rows,
        request.changes.reused_count,
    )
    .map_err(|error| ProjectionReceiptErrorV1::Contract(error.to_string()))?;
    Ok(ProjectionPublicationHandoffV1 {
        state: Arc::new(ProjectionPublicationStateV1 {
            request,
            publication_digest,
        }),
    })
}

#[cfg(test)]
mod tests;
