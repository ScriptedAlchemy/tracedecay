//! Projection request authentication and canonical receipt rows.
//!
//! One [`ProjectionBatchRequestV1`] yields one applied receipt per added,
//! changed or deleted chunk. The rows replay from the authenticated request
//! and never arrive from outside, so none can be missing, repeated, foreign or
//! out of order. Unchanged chunks are authenticated by the request digest and
//! summarized by `reused_count` without rows. Equal requests replay equal rows
//! under an equal publication digest.

mod native;

use thiserror::Error;
use tracedecay_domain::{DomainError, ManifestDigest, ProjectionBatchRequestV1, canonical_sha256};

pub(crate) use native::{change_at, compare_chunks, read_change, replay_rows};

/// Domain separator for the canonical projection-batch-request digest.
const PROJECTION_REQUEST_SEPARATOR: &str = "tracedecay.projection-batch-request.v1";

/// Why a request cannot be replayed into receipts.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum ProjectionReceiptErrorV1 {
    #[error("a projection-key replay must apply every retained chunk under the target key")]
    ProjectionKeyReplayRequiresAppliedWork,
    #[error("the request digest does not recompute")]
    DigestMismatch,
    #[error("contract violation: {0}")]
    Contract(String),
}

/// The canonical request digest: every request field except the digest
/// itself, under the request domain separator.
pub fn expected_request_digest(
    request: &ProjectionBatchRequestV1,
) -> Result<ManifestDigest, DomainError> {
    canonical_sha256(&(
        PROJECTION_REQUEST_SEPARATOR,
        &request.changes,
        &request.previous_projection_key,
        &request.target_projection_key,
        request.replay_reason,
    ))
}

/// Authenticate the request and its partitions, then check that the replay
/// reason matches how the projection key moved.
pub(crate) fn validate_request(
    request: &ProjectionBatchRequestV1,
) -> Result<(), ProjectionReceiptErrorV1> {
    let expected = expected_request_digest(request)
        .map_err(|error| ProjectionReceiptErrorV1::Contract(error.to_string()))?;
    if request.request_digest != expected {
        return Err(ProjectionReceiptErrorV1::DigestMismatch);
    }
    request
        .changes
        .validate()
        .map_err(|error| ProjectionReceiptErrorV1::Contract(error.to_string()))?;
    native::check_replay(request)
}
