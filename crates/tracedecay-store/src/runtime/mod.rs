//! Identity, interruption and graph-publication contracts.
//!
//! These types contain no database-driver values, executors, or
//! connection-opening behavior. Canonical domain identities are re-exported
//! instead of copied.

mod error;
mod graph_publication;
mod identity;
mod request;

pub use error::StorageRuntimeContractErrorV1;
pub use graph_publication::{
    GraphCanonicalReplaySourceDigestV1, GraphDependencyGenerationClosureDigestV1,
    GraphDependencyGenerationIdentityV1, GraphGenerationIdV1, GraphNamespaceV1,
    GraphNativeWorkKindV1, GraphNativeWorkObserverV1, GraphNativeWorkV1,
    GraphPendingReplayDiscardOutcomeV1, GraphPendingReplayDiscardV1, GraphProjectionIdV1,
    GraphProjectionIdentityV1, GraphPublicationIdempotencyKeyV1, GraphPublicationInputDigestV1,
    GraphPublicationKeyV1, GraphPublicationOperationContextV1,
    GraphPublicationProjectionPageRequestV1, GraphPublicationProjectionPageV1,
    GraphPublicationReplayCursorV1, GraphPublicationReplayLookupV1,
    GraphPublicationReplayPageRequestV1, GraphPublicationReplayPageV1,
    GraphPublicationReplayRecordV1, GraphPublicationReplayRetirementV1,
    GraphPublicationReplayTombstoneV1, GraphPublicationReplayV1,
    GraphPublicationRetiredCleanupPageRequestV1, GraphPublicationRetiredCleanupPageV1,
    GraphPublicationSequenceV1, GraphPublicationStoreErrorV1, GraphPublicationStoreResultV1,
    GraphPublicationStoreV1, GraphRecoveredGenerationDigestV1, GraphReplayAppendOutcomeV1,
    GraphReplayRetirementOutcomeV1, GraphRetiredReplayCleanupFinalizeOutcomeV1,
    GraphVerifiedHeadCasOutcomeV1, GraphVerifiedHeadCompareAndSwapV1, GraphVerifiedHeadV1,
    MAX_GRAPH_PUBLICATION_PROJECTION_PAGE_RECORDS_V1, MAX_GRAPH_REPLAY_DIRECT_DEPENDENCIES_V1,
    MAX_GRAPH_REPLAY_DIRECT_DEPENDENCY_BYTES_V1, MAX_GRAPH_REPLAY_PAGE_RECORDS_V1,
    MAX_GRAPH_REPLAY_PAGE_SOURCE_BYTES_V1, MAX_GRAPH_REPLAY_SOURCE_BYTES_V1,
};
pub use identity::{
    AuthorityEpoch, BrainId, BrainNodeId, CodeShardScopeV1, LocatorDigest, ProjectId, RefId,
    RepositoryId, RetainedGraphStoreLeaseV1, RetainedGraphStoreOwnerAttachmentV1,
    RetainedGraphStoreOwnerOperationLeaseErrorV1, StoreAuthorityEpochV1, StoreIncarnationV1,
    StoreRuntimeBindingV1, StoreShardIdV1, StoreShardScopeV1, StoreSnapshotIdV1, UserProfileId,
    VerifiedStoreLocatorV1, WorktreeId, canonical_store_locator_digest,
};
pub use request::{
    RuntimeCancellationIdV1, RuntimeCancellationIdentityV1, RuntimeDeadlineIdV1, RuntimeDeadlineV1,
    RuntimeInterruptionV1, RuntimeRequestControlV1, RuntimeRequestProbeV1,
};
