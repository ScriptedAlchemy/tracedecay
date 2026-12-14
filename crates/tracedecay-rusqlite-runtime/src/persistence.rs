//! Stateless bridge from the writer's request savepoint to native execution
//! and ledger persistence.

use rusqlite::{Savepoint, Transaction};
use tracedecay_store::{
    CorruptionClassV1, IdempotencyIdentityV1, RuntimeSubmitRequestV1, StorageRuntimeErrorV1,
    StoreAuthorityEpochV1, StoreCommitReceiptV1, StoreRuntimeBindingV1,
};

use crate::{
    ledger::{self, LedgerDisposition, LedgerError},
    operation::{self, StorageOperationError, StorageOperationExecutor, StorageOperationOutput},
};

#[derive(Debug)]
pub(crate) struct AppliedRecord {
    pub(crate) receipt: StoreCommitReceiptV1,
    pub(crate) output: StorageOperationOutput,
}

pub(crate) struct RuntimeWriterPersistence<E> {
    executor: E,
    ledger_schema_ready: bool,
}

impl<E> RuntimeWriterPersistence<E> {
    pub(crate) const fn new(executor: E) -> Self {
        Self {
            executor,
            ledger_schema_ready: false,
        }
    }

    /// The first request may create the ledger inside its outer transaction.
    /// A rollback must invalidate that observation before another request.
    pub(crate) fn transaction_rolled_back(&mut self, schema_was_ready: bool) {
        self.ledger_schema_ready = schema_was_ready;
    }

    pub(crate) fn ledger_schema_ready(&self) -> bool {
        self.ledger_schema_ready
    }

    fn ensure_ledger_schema(
        &mut self,
        transaction: &Transaction<'_>,
    ) -> Result<(), StorageRuntimeErrorV1> {
        if self.ledger_schema_ready {
            return Ok(());
        }
        ledger::initialize_schema(transaction).map_err(map_ledger_error)?;
        self.ledger_schema_ready = true;
        Ok(())
    }
}

impl<E: StorageOperationExecutor> RuntimeWriterPersistence<E> {
    pub(crate) fn lookup_idempotency(
        &mut self,
        transaction: &Transaction<'_>,
        binding: &StoreRuntimeBindingV1,
        idempotency: &IdempotencyIdentityV1,
    ) -> Result<Option<StoreCommitReceiptV1>, StorageRuntimeErrorV1> {
        self.ensure_ledger_schema(transaction)?;
        ledger::lookup_receipt(transaction, binding, idempotency).map_err(map_ledger_error)
    }

    pub(crate) fn apply_and_record(
        &mut self,
        savepoint: &mut Savepoint<'_>,
        binding: &StoreRuntimeBindingV1,
        request: &RuntimeSubmitRequestV1,
    ) -> Result<AppliedRecord, ApplyRecordError> {
        if binding != request.binding() {
            return Err(infrastructure("apply-and-record binding mismatch").into());
        }
        let output = operation::execute(savepoint, request, &mut self.executor)
            .map_err(map_operation_error)?;
        let disposition = match ledger::record_runtime_commit(
            savepoint,
            &request.envelope().metadata,
            request.transaction_scope(),
            &request.envelope().payload,
        ) {
            Ok(disposition) => disposition,
            Err(LedgerError::StaleAuthority {
                persisted,
                requested,
            }) => {
                return Err(ApplyRecordError::Fenced {
                    requested,
                    persisted,
                });
            }
            Err(error) => return Err(map_ledger_error(error).into()),
        };
        match disposition {
            LedgerDisposition::Committed(receipt) => Ok(AppliedRecord { receipt, output }),
            LedgerDisposition::Replay(receipt) | LedgerDisposition::Conflict(receipt) => {
                drop(receipt);
                Err(
                    infrastructure("idempotency disposition changed after the writer lookup")
                        .into(),
                )
            }
            LedgerDisposition::New => {
                Err(infrastructure("runtime ledger did not record the applied operation").into())
            }
        }
    }
}

/// Why one request could not be applied and recorded in its savepoint.
///
/// A fence is a submit decision, not a storage failure: the ledger already
/// holds a newer writer authority for this shard and incarnation, so the same
/// request can never commit through this writer.
#[derive(Debug)]
pub(crate) enum ApplyRecordError {
    Fenced {
        requested: StoreAuthorityEpochV1,
        persisted: StoreAuthorityEpochV1,
    },
    Storage(StorageRuntimeErrorV1),
}

impl From<StorageRuntimeErrorV1> for ApplyRecordError {
    fn from(error: StorageRuntimeErrorV1) -> Self {
        Self::Storage(error)
    }
}

fn map_ledger_error(error: LedgerError) -> StorageRuntimeErrorV1 {
    match error {
        LedgerError::Corrupt { .. } => StorageRuntimeErrorV1::Corrupt {
            class: CorruptionClassV1::Authoritative,
        },
        error => infrastructure(format!("runtime ledger: {error}")),
    }
}

fn map_operation_error(error: StorageOperationError) -> StorageRuntimeErrorV1 {
    match error {
        StorageOperationError::ObservationSourceCursorConflict { expected, actual } => {
            StorageRuntimeErrorV1::ObservationSourceCursorConflict { expected, actual }
        }
        StorageOperationError::ObservationCursorAdvanceCollision => {
            StorageRuntimeErrorV1::ObservationCursorAdvanceCollision
        }
        StorageOperationError::SanitizationReceiptCollision => {
            StorageRuntimeErrorV1::SanitizationReceiptCollision
        }
        StorageOperationError::CursorAdvanceLedgerDisagreement { disagreement } => {
            StorageRuntimeErrorV1::ObservationCursorAdvanceLedgerDisagreement { disagreement }
        }
        error => infrastructure(format!("closed native operation: {error}")),
    }
}

fn infrastructure(operation: impl Into<String>) -> StorageRuntimeErrorV1 {
    StorageRuntimeErrorV1::Infrastructure {
        operation: operation.into(),
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;
    use tracedecay_domain::{
        ObservationOrderingDomainV1, ObservationScopeV1, ObservationSourceGenerationV1,
        ObservationSourceIdentityV1, ObservationSourceRangeV1, ProviderId, SessionId,
    };
    use tracedecay_store::{
        CursorAdvanceLedgerDisagreementV1, CursorAdvanceLedgerIdentityV1,
        ObservationCoverageReason, ObservationCoverageV1, RepositoryWritePayloadV1,
    };

    use super::*;
    use crate::test_support::{metadata, request};

    #[derive(Default)]
    struct MarkerExecutor;

    impl StorageOperationExecutor for MarkerExecutor {
        fn execute(
            &mut self,
            savepoint: &Savepoint<'_>,
            _payload: &RepositoryWritePayloadV1,
        ) -> rusqlite::Result<()> {
            savepoint.execute_batch(
                "CREATE TABLE IF NOT EXISTS operation_marker (value INTEGER NOT NULL)",
            )?;
            savepoint.execute("INSERT INTO operation_marker(value) VALUES (1)", [])?;
            Ok(())
        }
    }

    #[test]
    fn immutable_cursor_advance_ledger_disagreement_survives_runtime_error_mapping() {
        let source = ObservationSourceIdentityV1::for_provider(
            ProviderId::new("cursor").unwrap(),
            SessionId::new("session.fixture").unwrap(),
        )
        .unwrap();
        let coverage = ObservationCoverageV1::new(
            ObservationSourceGenerationV1::new(7).unwrap(),
            ObservationOrderingDomainV1::FileBytes,
            ObservationSourceRangeV1::new(10, 20).unwrap(),
        );
        let disagreement = CursorAdvanceLedgerDisagreementV1::new(
            source,
            ObservationScopeV1::Profile,
            coverage,
            CursorAdvanceLedgerIdentityV1::new(ObservationCoverageReason::BlankFrame, None),
            CursorAdvanceLedgerIdentityV1::new(ObservationCoverageReason::OutOfScope, None),
        );

        let mapped = map_operation_error(StorageOperationError::CursorAdvanceLedgerDisagreement {
            disagreement: Box::new(disagreement),
        });

        assert!(matches!(
            mapped,
            StorageRuntimeErrorV1::ObservationCursorAdvanceLedgerDisagreement { disagreement }
                if matches!(
                    disagreement.stored().reason(),
                    tracedecay_store::CursorAdvanceLedgerReasonV1::Known(
                        ObservationCoverageReason::BlankFrame
                    )
                ) && matches!(
                    disagreement.candidate().reason(),
                    tracedecay_store::CursorAdvanceLedgerReasonV1::Known(
                        ObservationCoverageReason::OutOfScope
                    )
                )
                    && disagreement.coverage() == coverage
        ));
    }

    #[test]
    fn apply_and_record_returns_the_receipt_from_the_same_savepoint() {
        let mut connection = Connection::open_in_memory().unwrap();
        let request = request(metadata("operation.atomic", "key.atomic", 'a'));
        let binding = request.binding().clone();
        let mut first = RuntimeWriterPersistence::new(MarkerExecutor);
        let mut transaction = connection.transaction().unwrap();
        assert!(
            first
                .lookup_idempotency(
                    &transaction,
                    &binding,
                    &request.envelope().metadata.idempotency,
                )
                .unwrap()
                .is_none()
        );
        let mut savepoint = transaction.savepoint().unwrap();
        let receipt = first
            .apply_and_record(&mut savepoint, &binding, &request)
            .unwrap()
            .receipt;
        assert_eq!(
            receipt.commit_sequence,
            tracedecay_store::CommitSequenceV1(1)
        );
        assert_eq!(
            ledger::lookup_receipt(
                &savepoint,
                &binding,
                &request.envelope().metadata.idempotency,
            )
            .unwrap(),
            Some(receipt.clone())
        );
        savepoint.rollback().unwrap();
        drop(savepoint);
        transaction.commit().unwrap();

        let marker_exists: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'operation_marker'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(marker_exists, 0);
    }

    fn deny_schema_change(
        context: rusqlite::hooks::AuthContext<'_>,
    ) -> rusqlite::hooks::Authorization {
        match context.action {
            rusqlite::hooks::AuthAction::CreateTable { .. }
            | rusqlite::hooks::AuthAction::CreateIndex { .. }
            | rusqlite::hooks::AuthAction::CreateTempTable { .. }
            | rusqlite::hooks::AuthAction::CreateTempIndex { .. } => {
                rusqlite::hooks::Authorization::Deny
            }
            _ => rusqlite::hooks::Authorization::Allow,
        }
    }

    #[test]
    fn lookup_after_schema_install_does_not_run_ddl() {
        let mut connection = Connection::open_in_memory().unwrap();
        let request = request(metadata("operation.schema.once", "key.schema.once", 's'));
        let binding = request.binding().clone();
        let mut persistence = RuntimeWriterPersistence::new(MarkerExecutor);
        {
            let transaction = connection.transaction().unwrap();
            assert!(
                persistence
                    .lookup_idempotency(
                        &transaction,
                        &binding,
                        &request.envelope().metadata.idempotency,
                    )
                    .unwrap()
                    .is_none()
            );
            transaction.commit().unwrap();
        }

        connection.authorizer(Some(deny_schema_change)).unwrap();
        let transaction = connection.transaction().unwrap();
        assert!(
            persistence
                .lookup_idempotency(
                    &transaction,
                    &binding,
                    &request.envelope().metadata.idempotency,
                )
                .unwrap()
                .is_none()
        );
        transaction.commit().unwrap();
    }

    #[test]
    fn a_writer_behind_the_persisted_authority_is_fenced_not_failed() {
        let mut connection = Connection::open_in_memory().unwrap();
        let newer = request(metadata("operation.newer", "key.newer", 'a'));
        let mut stale_metadata = metadata("operation.stale", "key.stale", 'b');
        stale_metadata.authority_epoch = StoreAuthorityEpochV1::new(2).unwrap();
        let stale = request(stale_metadata);
        let mut persistence = RuntimeWriterPersistence::new(MarkerExecutor);
        let mut transaction = connection.transaction().unwrap();
        assert!(
            persistence
                .lookup_idempotency(
                    &transaction,
                    newer.binding(),
                    &newer.envelope().metadata.idempotency,
                )
                .unwrap()
                .is_none()
        );
        {
            let mut savepoint = transaction.savepoint().unwrap();
            persistence
                .apply_and_record(&mut savepoint, newer.binding(), &newer)
                .unwrap();
            savepoint.commit().unwrap();
        }

        let mut savepoint = transaction.savepoint().unwrap();
        let fenced = persistence
            .apply_and_record(&mut savepoint, stale.binding(), &stale)
            .unwrap_err();

        assert!(
            matches!(
                fenced,
                ApplyRecordError::Fenced {
                    requested,
                    persisted,
                } if requested.get() == 2 && persisted.get() == 7
            ),
            "a stale writer is fenced, not failed: {fenced:?}"
        );
    }
}
