use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tracedecay_domain::UtcMicros;
use tracedecay_graph_db::{
    GraphDbError, GraphDbOwnerRegistrationV1, GraphDbRegistration, GraphDbRegistry,
    GraphDbRegistryConfig, GraphGenerationManifest, GraphGenerationRows, GraphIdempotencyKey,
    GraphPublicationPreparationV1, NeverCancelled, VerifiedGraphCommit, VerifiedGraphSnapshot,
};
use tracedecay_rusqlite_runtime::{
    ExactSqlOnlyStorageOperationV1, ExistingWriterLocator, PersistentWriter,
    exact_sql::{ExactSqlError, ExactSqlHandle, ExactSqlWriteAuthority, ExactSqlWriteIntent},
    reader::{ExactSqlOnlyReaderV1, ExistingReaderLocator, ReaderPool},
    repository::{GRAPH_PUBLICATION_SCHEMA_V1, GraphPublicationExactSqlStorage},
};
use tracedecay_store::{
    AdmissionConfigV1, BrainId, GraphProjectionIdentityV1, GraphPublicationInputDigestV1,
    GraphPublicationKeyV1, GraphPublicationOperationContextV1, GraphPublicationStoreV1, ProjectId,
    RetainedGraphStoreLeaseV1, RetainedGraphStoreOwnerAttachmentV1,
    RetainedGraphStoreOwnerOperationLeaseErrorV1, RuntimeCancellationIdV1,
    RuntimeCancellationIdentityV1, RuntimeDeadlineIdV1, RuntimeDeadlineV1, RuntimeInterruptionV1,
    RuntimeRequestControlV1, RuntimeRequestProbeV1, StoreAuthorityEpochV1, StoreIncarnationV1,
    StoreRuntimeBindingV1, StoreShardIdV1, UserProfileId, VerifiedStoreLocatorV1,
    canonical_store_locator_digest,
};

#[derive(Debug)]
struct BenchmarkGraphLease {
    binding: StoreRuntimeBindingV1,
    verified_locator: VerifiedStoreLocatorV1,
    canonical_path: PathBuf,
}

impl RetainedGraphStoreLeaseV1 for BenchmarkGraphLease {
    fn binding(&self) -> &StoreRuntimeBindingV1 {
        &self.binding
    }

    fn verified_locator(&self) -> &VerifiedStoreLocatorV1 {
        &self.verified_locator
    }

    fn canonical_path(&self) -> &Path {
        &self.canonical_path
    }
}

impl RetainedGraphStoreOwnerAttachmentV1 for BenchmarkGraphLease {
    fn binding(&self) -> &StoreRuntimeBindingV1 {
        &self.binding
    }

    fn verified_locator(&self) -> &VerifiedStoreLocatorV1 {
        &self.verified_locator
    }

    fn canonical_path(&self) -> &Path {
        &self.canonical_path
    }

    fn issue_operation_lease(
        &self,
    ) -> Result<Arc<dyn RetainedGraphStoreLeaseV1>, RetainedGraphStoreOwnerOperationLeaseErrorV1>
    {
        Ok(Arc::new(Self {
            binding: self.binding.clone(),
            verified_locator: self.verified_locator.clone(),
            canonical_path: self.canonical_path.clone(),
        }))
    }
}

struct AlwaysAuthorized;

impl ExactSqlWriteAuthority for AlwaysAuthorized {
    fn verify(&self, _intent: ExactSqlWriteIntent) -> Result<(), ExactSqlError> {
        Ok(())
    }
}

pub(super) struct BenchmarkProbe {
    cancellation: RuntimeCancellationIdentityV1,
    deadline: RuntimeDeadlineV1,
}

impl RuntimeRequestProbeV1 for BenchmarkProbe {
    fn cancellation_identity(&self) -> &RuntimeCancellationIdentityV1 {
        &self.cancellation
    }

    fn deadline_identity(&self) -> &RuntimeDeadlineV1 {
        &self.deadline
    }

    fn interruption(&self) -> Option<RuntimeInterruptionV1> {
        None
    }

    fn try_begin_commit(&self) -> bool {
        true
    }
}

/// Drives one verified publication through the production prepare and
/// complete phases with no serving gate between them.
pub(super) fn publish_through_phases(
    registry: &GraphDbRegistry,
    registration: GraphDbRegistration,
    authority: &mut dyn GraphPublicationStoreV1,
    context: &GraphPublicationOperationContextV1<'_>,
    publication_key: &GraphPublicationKeyV1,
    supplied_rows: Option<GraphGenerationRows>,
) -> Result<VerifiedGraphCommit, GraphDbError> {
    match registry.prepare_verified_publication(
        registration.clone(),
        authority,
        context,
        publication_key,
        supplied_rows,
    )? {
        GraphPublicationPreparationV1::Settled(commit) => Ok(*commit),
        GraphPublicationPreparationV1::Proven(proven) => {
            registry.complete_verified_publication(registration, authority, context, *proven)
        }
    }
}

pub(super) fn operation_control(sequence: usize) -> (RuntimeRequestControlV1, BenchmarkProbe) {
    let cancellation = RuntimeCancellationIdentityV1 {
        cancellation_id: RuntimeCancellationIdV1::new(format!("benchmark-cancel:{sequence}"))
            .expect("benchmark cancellation identity is valid"),
        generation: 1,
    };
    let deadline = RuntimeDeadlineV1 {
        deadline_id: RuntimeDeadlineIdV1::new(format!("benchmark-deadline:{sequence}"))
            .expect("benchmark deadline identity is valid"),
    };
    (
        RuntimeRequestControlV1 {
            requested_at: UtcMicros(sequence as i64),
            deadline: deadline.clone(),
            cancellation: cancellation.clone(),
        },
        BenchmarkProbe {
            cancellation,
            deadline,
        },
    )
}

pub struct PersistentBenchmarkGraph {
    _writer: PersistentWriter,
    _readers: ReaderPool<ExactSqlOnlyReaderV1>,
    pub(super) registry: GraphDbRegistry,
    pub(super) binding: StoreRuntimeBindingV1,
    graph_path: PathBuf,
    pub(super) authority: GraphPublicationExactSqlStorage,
    pub(super) latest_head: Option<tracedecay_store::GraphVerifiedHeadV1>,
    latest_projection: Option<GraphProjectionIdentityV1>,
    /// Verified heads per projection, for benches that publish many
    /// projections into the same store (`publish_new_projection`).
    projection_heads: BTreeMap<String, tracedecay_store::GraphVerifiedHeadV1>,
    pub(super) sequence: usize,
    _root: TempDir,
}

impl PersistentBenchmarkGraph {
    pub fn new() -> Self {
        let root = TempDir::new().expect("benchmark temporary directory exists");
        let binding = StoreRuntimeBindingV1::new(
            StoreShardIdV1::project(
                BrainId::try_from("brain.graph-benchmark".to_owned())
                    .expect("benchmark brain identity is valid"),
                UserProfileId::try_from("profile.graph-benchmark".to_owned())
                    .expect("benchmark profile identity is valid"),
                ProjectId::try_from("project.graph-benchmark".to_owned())
                    .expect("benchmark project identity is valid"),
            ),
            StoreIncarnationV1::new(1).expect("benchmark incarnation is valid"),
            StoreAuthorityEpochV1::new(1).expect("benchmark authority epoch is valid"),
        );
        let relational_path = root.path().join("publication.sqlite3");
        OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(&relational_path)
            .expect("benchmark publication database is created");
        let relational_path = relational_path
            .canonicalize()
            .expect("benchmark publication database path is canonical");
        let relational_locator = VerifiedStoreLocatorV1::new(
            binding.shard_id.clone(),
            binding.incarnation,
            canonical_store_locator_digest(&relational_path)
                .expect("benchmark relational locator digest is valid"),
        );
        let writer = PersistentWriter::start(
            ExistingWriterLocator::new(
                binding.clone(),
                relational_locator.clone(),
                relational_path.clone(),
            )
            .expect("benchmark writer locator is valid"),
            AdmissionConfigV1::default(),
            ExactSqlOnlyStorageOperationV1,
        )
        .expect("benchmark publication writer starts");
        let readers = ReaderPool::start(
            ExistingReaderLocator::new(binding.clone(), relational_locator, relational_path)
                .expect("benchmark reader locator is valid"),
            AdmissionConfigV1::default().readers,
            ExactSqlOnlyReaderV1,
        )
        .expect("benchmark publication readers start");
        let handle =
            ExactSqlHandle::attach(&writer, &readers).expect("benchmark exact SQL handle attaches");
        handle
            .execute_batch(GRAPH_PUBLICATION_SCHEMA_V1.to_owned())
            .expect("benchmark graph publication schema installs");
        let handle = handle
            .with_write_authority(Arc::new(AlwaysAuthorized))
            .expect("benchmark exact SQL write authority attaches");
        let graph = Self {
            registry: GraphDbRegistry::new(GraphDbRegistryConfig { max_open: 1 })
                .expect("benchmark graph registry config is valid"),
            authority: GraphPublicationExactSqlStorage::from_authorized_handle(handle)
                .expect("benchmark graph publication authority attaches"),
            binding,
            graph_path: root.path().join("publication.grafeo"),
            _writer: writer,
            _readers: readers,
            latest_head: None,
            latest_projection: None,
            projection_heads: BTreeMap::new(),
            sequence: 0,
            _root: root,
        };
        graph.mount_runtime();
        graph
    }

    /// Mounts the shard's graph runtime: publication and recovery resolve
    /// the owner attachment first, exactly as the production store registry
    /// does. `GraphDbRegistry::close` unmounts, so flows that close and then
    /// publish or recover again must re-mount.
    pub(crate) fn mount_runtime(&self) {
        let attachment = self
            .registry
            .resolve_owner_attachment(GraphDbOwnerRegistrationV1 {
                operation: self.registration(),
                authority_attachment: Box::new(BenchmarkGraphLease {
                    binding: self.binding.clone(),
                    verified_locator: self.verified_locator(),
                    canonical_path: self.graph_path.clone(),
                }),
            })
            .expect("benchmark graph runtime mounts");
        drop(attachment);
    }

    /// Publishes `manifest` against its own projection's verified head, so
    /// many projections can accumulate in the same store, the shape of the
    /// real code graph's shard-by-shard build.
    #[allow(dead_code)] // Each bench binary compiles this module separately.
    pub fn publish_new_projection(
        &mut self,
        manifest: GraphGenerationManifest,
    ) -> VerifiedGraphSnapshot {
        let key = format!(
            "{}/{}",
            manifest.projection.namespace.as_str(),
            manifest.projection.projection.as_str()
        );
        self.latest_head = self.projection_heads.get(&key).cloned();
        let snapshot = self.publish(manifest, None);
        if let Some(head) = self.latest_head.clone() {
            self.projection_heads.insert(key, head);
        }
        snapshot
    }

    pub fn publish(
        &mut self,
        manifest: GraphGenerationManifest,
        lifecycle: Option<(&AtomicBool, &AtomicBool)>,
    ) -> VerifiedGraphSnapshot {
        let completion = lifecycle.map(|(_, completed)| CompletionSignal(completed));
        if let Some((started, _)) = lifecycle {
            started.store(true, Ordering::Release);
        }
        self.sequence += 1;
        let (append_control, append_probe) = operation_control(self.sequence);
        let append_context =
            GraphPublicationOperationContextV1::new(&append_control, &append_probe)
                .expect("benchmark replay append context is valid");
        let input_digest = GraphPublicationInputDigestV1::new(format!(
            "sha256:{}",
            hex::encode(Sha256::digest(
                serde_json::to_vec(&manifest).expect("benchmark manifest serializes")
            ))
        ))
        .expect("benchmark publication input digest is valid");
        let replay = manifest
            .relational_metadata_replay(
                self.binding.shard_id.clone(),
                GraphIdempotencyKey::new(format!("benchmark-publication:{}", self.sequence))
                    .expect("benchmark idempotency identity is valid"),
                input_digest,
                self.latest_head.clone(),
                &|| Ok(()),
            )
            .expect("benchmark replay is valid");
        let key = replay.key.clone();
        self.authority
            .append_replay(&replay, &append_context)
            .expect("benchmark replay persists");
        self.sequence += 1;
        let (publish_control, publish_probe) = operation_control(self.sequence);
        let publish_context =
            GraphPublicationOperationContextV1::new(&publish_control, &publish_probe)
                .expect("benchmark publication context is valid");
        let registration = self.registration();
        let commit = publish_through_phases(
            &self.registry,
            registration,
            &mut self.authority,
            &publish_context,
            &key,
            Some(manifest.into()),
        )
        .expect("benchmark generation publishes and verifies");
        drop(completion);
        self.latest_head = Some(commit.head);
        self.latest_projection = Some(key.projection);
        commit.snapshot
    }

    /// Closes the shard's store through the registry, the same path every
    /// production close takes, and re-mounts the runtime so later
    /// operations can reopen it. Separated from [`Self::recover_snapshot`]
    /// so benches can time the close in isolation.
    #[allow(dead_code)] // Each bench binary compiles this module separately.
    pub fn close_store(&self) {
        let registration = self.registration();
        self.registry
            .close(&registration)
            .expect("benchmark graph store closes");
        self.mount_runtime();
    }

    #[allow(dead_code)] // Each bench binary compiles this module separately.
    pub fn recover_snapshot(&mut self) -> VerifiedGraphSnapshot {
        let registration = self.registration();
        self.registry
            .close(&registration)
            .expect("benchmark graph store closes");
        self.mount_runtime();
        self.sequence += 1;
        let (control, probe) = operation_control(self.sequence);
        let context = GraphPublicationOperationContextV1::new(&control, &probe)
            .expect("benchmark recovery context is valid");
        let registration = self.registration();
        let latest_projection = self
            .latest_projection
            .clone()
            .expect("benchmark has a published projection");
        self.registry
            .recover_verified_snapshot(
                registration,
                &mut self.authority,
                &context,
                &latest_projection,
            )
            .expect("benchmark verified snapshot recovers")
    }

    fn verified_locator(&self) -> VerifiedStoreLocatorV1 {
        VerifiedStoreLocatorV1::new(
            self.binding.shard_id.clone(),
            self.binding.incarnation,
            canonical_store_locator_digest(&self.graph_path)
                .expect("benchmark graph locator digest is valid"),
        )
    }

    pub(super) fn registration(&self) -> GraphDbRegistration {
        let canonical_path = self.graph_path.clone();
        let verified_locator = self.verified_locator();
        GraphDbRegistration {
            authority_lease: Arc::new(BenchmarkGraphLease {
                binding: self.binding.clone(),
                verified_locator,
                canonical_path,
            }),
            cancellation: Arc::new(NeverCancelled),
            lifecycle_cancellation: Arc::new(NeverCancelled),
            deadline: Instant::now() + Duration::from_secs(3_600),
        }
    }
}

struct CompletionSignal<'a>(&'a AtomicBool);

impl Drop for CompletionSignal<'_> {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}
