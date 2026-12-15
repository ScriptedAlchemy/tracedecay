//! Seat-gate port over `session_registry/code_graph`.
//!
//! The code-index scheduler seats a sealed generation by retaining a code-graph
//! runtime and then publishing/loading through that lease. Those two calls used
//! to name `DaemonSessionRuntimeRegistryV1` and `RetainedCodeGraphRuntimeV1` on
//! the scheduler side.
//!
//! This crate owns the port:
//! - [`CodeGraphSeatRuntimePortV1`] is what the scheduler mounts and activates
//!   through.
//! - [`CodeGraphSeatLeaseV1`] is the short-lived activation handle the port
//!   returns.
//! - [`CodeGraphReplayBindingV1`] is the retain input.
//!
//! The root registry implements these traits. Recovery/CAS marker semantics
//! stay on the registry implementation and are not restated here.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, atomic::AtomicBool};

use tracedecay_code_index::production::CodeGraphBuildBoundV1;
use tracedecay_domain::errors::Result;
use tracedecay_domain::{CodeGenerationId, ProjectId, RefId, RepositoryId, WorktreeId};
use tracedecay_graph_db::{GraphDbError, SealedGraphStateDigest, VerifiedGraphSnapshot};
use tracedecay_process_resources::resident_memory::ProcessResidentMemoryV1;
use tracedecay_runtime_core::db::Database;
use tracedecay_runtime_core::shard_runtime::registry::CanonicalCodeGraphStoreLeaseV1;
use tracedecay_store::GraphNativeWorkObserverV1;

/// Sealed-generation replay identity the seat port needs to retain a runtime.
#[derive(Clone, Debug)]
pub struct CodeGraphReplayBindingV1 {
    pub generations_root: PathBuf,
    pub sealed_state_digest: SealedGraphStateDigest,
    /// The publication owner's existing process ledger, retained by every replay route.
    pub resident_memory: Arc<ProcessResidentMemoryV1>,
}

impl PartialEq for CodeGraphReplayBindingV1 {
    fn eq(&self, other: &Self) -> bool {
        self.generations_root == other.generations_root
            && self.sealed_state_digest == other.sealed_state_digest
            && Arc::ptr_eq(&self.resident_memory, &other.resident_memory)
    }
}

impl Eq for CodeGraphReplayBindingV1 {}

/// Process-memory admission authority invoked after a sealed build has
/// selected its cold or changed-page plan and before it materializes a page.
pub trait CodeGraphBuildAdmissionV1: Send + Sync {
    fn admit(
        &self,
        bound: CodeGraphBuildBoundV1,
    ) -> std::result::Result<Box<dyn Send>, GraphDbError>;
}

/// Short-lived activation lease returned by [`CodeGraphSeatRuntimePortV1`].
///
/// The serving slot keeps [`Self::authority`]; the activation lease itself is
/// released once the verified snapshot is installed.
pub trait CodeGraphSeatLeaseV1: Send {
    fn authority(&self) -> Arc<CanonicalCodeGraphStoreLeaseV1>;

    /// Publishes the retained sealed generation's graph head, building its
    /// rows from the sealed segments when the head has not landed yet.
    fn publish_verified_snapshot(
        &self,
        request_cancelled: Arc<AtomicBool>,
        native_work: GraphNativeWorkObserverV1,
    ) -> std::result::Result<VerifiedGraphSnapshot, GraphDbError>;

    fn publish_verified_snapshot_admitted(
        &self,
        request_cancelled: Arc<AtomicBool>,
        admission: Arc<dyn CodeGraphBuildAdmissionV1>,
        native_work: GraphNativeWorkObserverV1,
    ) -> std::result::Result<VerifiedGraphSnapshot, GraphDbError>;

    fn recover_verified_snapshot_from_head(
        &self,
        request_cancelled: Arc<AtomicBool>,
    ) -> std::result::Result<VerifiedGraphSnapshot, GraphDbError>;

    fn recover_verified_generation(
        &self,
        request_cancelled: Arc<AtomicBool>,
    ) -> std::result::Result<VerifiedGraphSnapshot, GraphDbError>;
}

/// Registry-side seat gate the code-index scheduler consumes.
///
/// Object-safe so `CodeGraphActivationAuthorityV1::Persistent` can hold one
/// `Arc<dyn …>` instead of the whole session-registry aggregate.
/// Boxed lease future returned by [`CodeGraphSeatRuntimePortV1`].
pub type CodeGraphSeatLeaseFutureV1<'a> =
    Pin<Box<dyn Future<Output = Result<Box<dyn CodeGraphSeatLeaseV1 + Send>>> + Send + 'a>>;

pub trait CodeGraphSeatRuntimePortV1: Send + Sync {
    fn retain_code_graph_runtime(
        &self,
        project_id: ProjectId,
        repository_id: RepositoryId,
        worktree_id: WorktreeId,
        reference: Option<RefId>,
        generation_id: CodeGenerationId,
        project_database: Arc<Database>,
        replay_binding: CodeGraphReplayBindingV1,
    ) -> CodeGraphSeatLeaseFutureV1<'_>;
}
