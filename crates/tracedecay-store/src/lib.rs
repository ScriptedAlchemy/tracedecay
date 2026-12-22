//! Graph-store contracts for TraceDecay.
//!
//! The graph engine names stores, leases and publication records through these
//! types. This crate opens no store and owns no transaction or recovery policy.

pub mod runtime;

pub use runtime::{
    AuthorityEpoch, BrainId, BrainNodeId, CodeShardScopeV1, GraphCanonicalReplaySourceDigestV1,
    GraphDependencyGenerationClosureDigestV1, GraphDependencyGenerationIdentityV1,
    GraphGenerationIdV1, GraphNamespaceV1, GraphNativeWorkKindV1, GraphNativeWorkObserverV1,
    GraphNativeWorkV1, GraphPendingReplayDiscardOutcomeV1, GraphPendingReplayDiscardV1,
    GraphProjectionIdV1, GraphProjectionIdentityV1, GraphPublicationIdempotencyKeyV1,
    GraphPublicationInputDigestV1, GraphPublicationKeyV1, GraphPublicationOperationContextV1,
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
    LocatorDigest, MAX_GRAPH_PUBLICATION_PROJECTION_PAGE_RECORDS_V1,
    MAX_GRAPH_REPLAY_DIRECT_DEPENDENCIES_V1, MAX_GRAPH_REPLAY_DIRECT_DEPENDENCY_BYTES_V1,
    MAX_GRAPH_REPLAY_PAGE_RECORDS_V1, MAX_GRAPH_REPLAY_PAGE_SOURCE_BYTES_V1,
    MAX_GRAPH_REPLAY_SOURCE_BYTES_V1, ProjectId, RefId, RepositoryId, RetainedGraphStoreLeaseV1,
    RetainedGraphStoreOwnerAttachmentV1, RetainedGraphStoreOwnerOperationLeaseErrorV1,
    RuntimeCancellationIdV1, RuntimeCancellationIdentityV1, RuntimeDeadlineIdV1, RuntimeDeadlineV1,
    RuntimeInterruptionV1, RuntimeRequestControlV1, RuntimeRequestProbeV1,
    StorageRuntimeContractErrorV1, StoreAuthorityEpochV1, StoreIncarnationV1,
    StoreRuntimeBindingV1, StoreShardIdV1, StoreShardScopeV1, StoreSnapshotIdV1, UserProfileId,
    VerifiedStoreLocatorV1, WorktreeId, canonical_store_locator_digest,
};
