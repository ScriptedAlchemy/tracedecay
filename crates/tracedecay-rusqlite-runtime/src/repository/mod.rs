//! Concrete adapters over already-open canonical SQLite shards.
//!
//! These executors are mounted in production. The shard-runtime registry
//! attaches every non-code shard through
//! [`RepositoryPhysicalAttachmentFactory`], which builds a
//! [`ConcreteRepositoryWriteExecutor`] and a
//! [`ConcreteRepositoryReadExecutor`]; see
//! `crates/tracedecay-runtime-core/src/shard_runtime/registry/ports.rs`. The
//! executors still contain no
//! locator, opener, migration installer, registry binding, or
//! generic SQL surface, the attachment supplies all of those.
//!
//! Which operations are live is a separate question from whether the executors
//! are mounted. Every payload and read operation an application actually
//! constructs today routes through here: facts, observations and cursor
//! advances, diagnostics, evidence assembly, external sources, retrieval-anchor
//! dispositions and derivatives. The profile/configuration family
//! ([`RepositoryWritePayloadV1::Configuration`] and every
//! [`RepositoryReadOperationV1::Profile`] operation) is wired and tested here,
//! and writes the same receipt and desired-state SQL as
//! `crates/tracedecay-global-db/src/configuration/store.rs`.
//!
//! Git-index operations need a domain this attachment does not own, so that
//! arm rejects them.

mod attachment;
mod configuration;
mod configuration_projection;
mod configuration_receipt;
mod diagnostics;
mod external_source;
mod fact;
mod graph_publication;
mod observation;
mod remote;
mod retained_exact_sql;
mod retrieval_anchor;
mod scope_set;
mod support;

use rusqlite::{Savepoint, Transaction};
use tracedecay_store::{AnchoredObservationWrite, RepositoryWritePayloadV1};

use crate::StorageOperationExecutor;
use crate::operation::{StorageOperationError, StorageOperationOutput};

pub use attachment::{
    InitializationFiles, RepositoryAttachmentStartError, RepositoryDispatchError,
    RepositoryInitializationStartFailure, RepositoryPhysicalAttachmentFactory,
    RepositoryRuntimePhysicalAttachment, RepositoryRuntimePhysicalSnapshot,
    RepositoryWriterRuntimeSnapshot,
};
pub use configuration::ConfigurationExecutor;
pub use configuration_projection::configuration_projection_statements;
pub use configuration_receipt::{
    ADVANCE_COMPONENT_DESIRED_STATE_SQL, CONFIGURATION_ACTIVATION_DESIRED_RECORDED,
    CONFIGURATION_PLAN_PAYLOAD_SCHEMA_VERSION, INSERT_CONFIGURATION_MUTATION_RECEIPT_SQL,
    LATEST_COMPONENT_ACTIVATION_STATES_SQL, STORED_CHANGE_PLAN_SQL, StoredChangePlanColumns,
    StoredComponentActivationState, StoredConfigurationPlanPayload,
    StoredConfigurationProtectedOperationV1, advance_component_desired_state,
    configuration_entry_layer, decode_stored_change_plan_row, decode_stored_change_plan_rows,
    insert_mutation_receipt, validate_activation_error_code, validate_component_name,
};
pub use diagnostics::DiagnosticExecutor;
pub use external_source::{EXTERNAL_SOURCE_SCHEMA_V1, ExternalSourceExecutor};
pub use fact::FactExecutor;
pub use graph_publication::{
    GRAPH_PUBLICATION_SCHEMA_V1, GraphPublicationExactSqlStorage, GraphPublicationSchemaObjectV1,
    canonical_graph_publication_schema_inventory,
};
pub use observation::cursor_authority as observation_cursor_authority;
pub use observation::{
    ObservationExecutor, REPOSITORY_PROVENANCE_CAPTURE_JOIN, REPOSITORY_PROVENANCE_HYDRATED_COLUMNS,
};
pub use retained_exact_sql::RetainedExactSqlCapability;
pub use retrieval_anchor::RetrievalAnchorExecutor;
pub use scope_set::{
    AUTHORIZED_SCOPE_SET_SCHEMA_V1, AuthorizedScopeSetExecutor, AuthorizedScopeSetSqliteStorage,
    AuthorizedScopeSetStoreError,
};

pub use tracedecay_store::{
    CodeReadOperationV1, CodeReadResultV1, DiagnosticReadOperationV1, DiagnosticReadResultV1,
    ExternalSourceReadOperationV1, ExternalSourceReadResultV1, FactReadOperationV1,
    FactReadResultV1, ObservationReadOperationV1, ObservationReadResultV1, ProfileReadOperationV1,
    ProfileReadResultV1, ProjectReadOperationV1, ProjectReadResultV1, RepositoryReadOperationV1,
    RepositoryReadResultV1, StoredObservationRowV1,
};

#[derive(Default)]
pub struct ConcreteRepositoryWriteExecutor {
    configuration: ConfigurationExecutor,
    fact: FactExecutor,
    observation: ObservationExecutor,
    diagnostics: DiagnosticExecutor,
    external_source: ExternalSourceExecutor,
    retrieval_anchor: RetrievalAnchorExecutor,
}

impl ConcreteRepositoryWriteExecutor {
    fn execute_observation_write(
        &mut self,
        savepoint: &Savepoint<'_>,
        write: &AnchoredObservationWrite,
    ) -> Result<(), StorageOperationError> {
        self.observation.execute_write(savepoint, write)?;
        // Rows are staged and the enclosing transaction is still open: this is
        // the only place the daemon-crash harness can prove that killing a
        // writer here leaves no partially visible authority behind.
        #[cfg(tracedecay_observation_fault_harness)]
        tracedecay_store::fault_harness::wait_at_observation_persist_barrier(
            tracedecay_store::fault_harness::ObservationPersistBarrierStageV1::PostWritePreCommit,
            write.observation().source().session_id().as_str(),
        )
        .map_err(|(operation, detail)| {
            rusqlite::Error::InvalidParameterName(format!("{operation}: {detail}"))
        })?;
        Ok(())
    }
}

impl StorageOperationExecutor for ConcreteRepositoryWriteExecutor {
    #[tracing::instrument(name = "rusqlite.repository.execute_write", level = "trace", skip_all)]
    fn execute(
        &mut self,
        savepoint: &Savepoint<'_>,
        payload: &RepositoryWritePayloadV1,
    ) -> rusqlite::Result<()> {
        match self.execute_closed(savepoint, payload) {
            Ok(_) => Ok(()),
            Err(StorageOperationError::Native(error)) => Err(error),
            Err(error) => Err(rusqlite::Error::InvalidParameterName(error.to_string())),
        }
    }

    fn execute_closed(
        &mut self,
        savepoint: &Savepoint<'_>,
        payload: &RepositoryWritePayloadV1,
    ) -> Result<StorageOperationOutput, StorageOperationError> {
        match payload {
            RepositoryWritePayloadV1::Configuration(commit) => {
                self.configuration.execute_write(savepoint, commit)?;
            }
            RepositoryWritePayloadV1::Fact(batch) => {
                self.fact.execute_write(savepoint, batch)?;
            }
            RepositoryWritePayloadV1::Observation(write) => {
                self.execute_observation_write(savepoint, write)?;
            }
            RepositoryWritePayloadV1::ObservationBatch(writes) => {
                for write in writes {
                    self.execute_observation_write(savepoint, write)?;
                }
            }
            RepositoryWritePayloadV1::ObservationCursorAdvance(advance) => {
                self.observation
                    .execute_cursor_advance(savepoint, advance)?;
            }
            RepositoryWritePayloadV1::RemoteObservationReplay(write) => {
                remote::verify_and_seed_writer_fence(savepoint, write)?;
                self.execute_observation_write(savepoint, &write.observation)?;
                remote::persist_remote_observation_event(savepoint, write)?;
            }
            RepositoryWritePayloadV1::RemoteWriterFenceInstall(install) => {
                remote::install_writer_fence(savepoint, install)?;
            }
            RepositoryWritePayloadV1::Diagnostics(snapshot) => {
                self.diagnostics.execute_write(savepoint, snapshot)?;
            }
            RepositoryWritePayloadV1::ExternalSource(commit) => {
                self.external_source.execute_write(savepoint, commit)?;
            }
            RepositoryWritePayloadV1::ExternalSourceBatch(commits) => {
                for commit in commits {
                    self.external_source.execute_write(savepoint, commit)?;
                }
            }
            RepositoryWritePayloadV1::ExternalSourceProjectionBatch(batch) => {
                let projected = self
                    .external_source
                    .execute_projection_batch(savepoint, batch)?;
                return Ok(StorageOperationOutput::ExternalSourceProjection { projected });
            }
            RepositoryWritePayloadV1::ExternalSourceAcquisition(command) => {
                self.external_source
                    .execute_acquisition_state_cas(savepoint, command)?;
            }
            RepositoryWritePayloadV1::RetrievalAnchorDisposition(record) => {
                self.retrieval_anchor
                    .execute_disposition_write(savepoint, record)?;
            }
            RepositoryWritePayloadV1::RetrievalAnchorDerivative(derivative) => {
                self.retrieval_anchor
                    .execute_derivative_write(savepoint, derivative)?;
            }
            RepositoryWritePayloadV1::GitIndexTransaction(_) => {
                return Err(rusqlite::Error::InvalidParameterName(format!(
                    "repository attachment does not own {}",
                    payload.name()
                ))
                .into());
            }
        }
        Ok(StorageOperationOutput::None)
    }
}

#[derive(Clone, Default)]
pub struct ConcreteRepositoryReadExecutor {
    configuration: ConfigurationExecutor,
    fact: FactExecutor,
    observation: ObservationExecutor,
    diagnostics: DiagnosticExecutor,
    external_source: ExternalSourceExecutor,
    retrieval_anchor: RetrievalAnchorExecutor,
}

impl ConcreteRepositoryReadExecutor {
    #[tracing::instrument(name = "rusqlite.repository.execute_read", level = "trace", skip_all)]
    pub fn execute(
        &mut self,
        snapshot: &Transaction<'_>,
        operation: &RepositoryReadOperationV1,
    ) -> rusqlite::Result<RepositoryReadResultV1> {
        match operation {
            RepositoryReadOperationV1::Profile(operation) => self
                .configuration
                .execute_read(snapshot, operation)
                .map(RepositoryReadResultV1::Profile),
            RepositoryReadOperationV1::Project(operation) => self
                .execute_project_read(snapshot, operation)
                .map(|result| RepositoryReadResultV1::Project(Box::new(result))),
            RepositoryReadOperationV1::ExternalSource(operation) => self
                .external_source
                .execute_read(snapshot, operation)
                .map(RepositoryReadResultV1::ExternalSource),
            RepositoryReadOperationV1::Code(_) => Err(rusqlite::Error::InvalidParameterName(
                "repository attachment does not own code reads".to_owned(),
            )),
        }
    }

    fn execute_project_read(
        &mut self,
        snapshot: &Transaction<'_>,
        operation: &ProjectReadOperationV1,
    ) -> rusqlite::Result<ProjectReadResultV1> {
        match operation {
            ProjectReadOperationV1::Fact(operation) => self
                .fact
                .execute_read(snapshot, operation)
                .map(ProjectReadResultV1::Fact),
            ProjectReadOperationV1::Observation(operation) => self
                .observation
                .execute_read(snapshot, operation)
                .map(ProjectReadResultV1::Observation),
            ProjectReadOperationV1::Diagnostics(operation) => self
                .diagnostics
                .execute_read(snapshot, operation)
                .map(ProjectReadResultV1::Diagnostics),
            ProjectReadOperationV1::RetrievalAnchor(operation) => self
                .retrieval_anchor
                .execute_read(snapshot, operation)
                .map(ProjectReadResultV1::RetrievalAnchor),
        }
    }
}
