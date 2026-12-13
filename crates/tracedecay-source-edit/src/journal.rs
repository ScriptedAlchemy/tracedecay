use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tracedecay_contracts::{
    CancellationObservation, EffectId, EffectResult, SourceEditVerificationStateV1,
    SourceEditVerificationV1,
};
use tracedecay_domain::{ManifestDigest, UtcMicros, canonical_sha256};
use tracedecay_private_fs::framed_log::{DirectorySyncPolicy, sync_parent_directory};
use tracedecay_private_fs::{FileLease, LockAdmissionError, lock_until};

use tracedecay_domain::errors::{Result, TraceDecayError};

use super::JOURNAL_VERSION;
use super::digest::{load_record, persist_record};
use super::outcome::{SourceEditApplicationResult, SourceEditDurableOutcomeV1, SourceEditOutcome};
use super::plan::PlannedSourceEditFile;
use super::port::SourceEditRuntime;
use super::verify::{application_contract_error, config_error, domain_error, io_error};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "state")]
pub(super) enum SourceEditJournalStateV1 {
    Prepared,
    Reconciled {
        original: Box<SourceEditDurableResultV1>,
        attempt: Box<SourceEditDurableResultV1>,
    },
    Applied {
        outcome: SourceEditDurableOutcomeV1,
        committed_state: ManifestDigest,
        ended_at: UtcMicros,
        control_observation: Option<CancellationObservation>,
        verification_state: Option<SourceEditVerificationStateV1>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SourceEditJournalV1 {
    pub(super) version: u8,
    pub(super) effect_id: EffectId,
    pub(super) input_digest: ManifestDigest,
    pub(super) expected_state: ManifestDigest,
    /// `None` only on in-memory pre-effect records; every persisted journal
    /// carries the exact previewed postimage digest.
    pub(super) predicted_state: Option<ManifestDigest>,
    pub(super) candidate_files: Vec<String>,
    pub(super) request: SourceEditDurableRequestV1,
    pub(super) state: SourceEditJournalStateV1,
}

impl SourceEditJournalV1 {
    fn validate_persisted(&self) -> Result<()> {
        if self.predicted_state.is_none() {
            return Err(config_error(
                "unsupported source edit journal: it carries no predicted state",
            ));
        }
        if self.version != JOURNAL_VERSION {
            return Err(config_error(
                "unsupported source edit transaction journal version",
            ));
        }
        if let SourceEditJournalStateV1::Reconciled { original, attempt } = &self.state {
            original.validate_authority()?;
            attempt.validate_authority()?;
            if original.input_digest != self.input_digest
                || original.effect.effect_id != self.effect_id
                || original.effect.receipt.operation != self.request.operation
                || original.effect.idempotency_key != self.request.idempotency_key
                || original.effect.receipt.actor != self.request.actor
                || original.effect.receipt.scope != self.request.scope
                || original.authority_proof != self.request.authority_proof
                || !same_source_edit_authority(&original.effect.authority, &self.request.authority)
                || original.effect.reconciliation
                    != tracedecay_contracts::ReconciliationState::Reconciled
                || original.effect.receipt.outcome
                    == tracedecay_contracts::EffectTermination::EffectUnknown
                || attempt.effect.receipt.operation
                    != *tracedecay_contracts::source_edit_reconciliation_operation()
                        .map_err(application_contract_error)?
                        .use_case_id()
                || attempt.effect.receipt.actor != self.request.actor
                || attempt.effect.receipt.scope != self.request.scope
                || attempt.effect.expected_state != self.expected_state
                || attempt.effect.idempotency_key == self.request.idempotency_key
                || attempt.effect.receipt.outcome
                    != tracedecay_contracts::EffectTermination::Completed
                || attempt.outcome.observed_state.is_some()
            {
                return Err(config_error(
                    "source edit reconciliation journal receipt identity is inconsistent",
                ));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SourceEditDurableRequestV1 {
    pub(super) operation: tracedecay_tool_catalog::UseCaseId,
    pub(super) request_id: tracedecay_contracts::RequestId,
    pub(super) actor: tracedecay_domain::ActorId,
    pub(super) scope: tracedecay_contracts::ResolvedScope,
    pub(super) authority: tracedecay_contracts::AuthorityReceipt,
    pub(super) authority_proof: tracedecay_contracts::SourceEditEffectProofV1,
    pub(super) idempotency_key: tracedecay_contracts::IdempotencyKey,
    pub(super) deadline: tracedecay_contracts::Deadline,
    pub(super) started_at: UtcMicros,
    pub(super) dry_run: bool,
    pub(super) verification_requested: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SourceEditDurableResultV1 {
    pub(super) version: u8,
    pub(super) input_digest: ManifestDigest,
    pub(super) authority_proof: tracedecay_contracts::SourceEditEffectProofV1,
    pub(super) dry_run: bool,
    pub(super) predicted_state: Option<ManifestDigest>,
    pub(super) outcome: SourceEditDurableOutcomeV1,
    pub(super) effect: EffectResult<Value>,
}

pub(super) struct SourceEditDurability {
    pub(super) root: PathBuf,
}

pub(super) struct ResolvedSourceEditPreview {
    pub(super) outcome: SourceEditOutcome,
    pub(super) candidate_files: Vec<String>,
    pub(super) expected_state: Option<ManifestDigest>,
    pub(super) predicted_state: Option<ManifestDigest>,
    pub(super) planned_files: Vec<PlannedSourceEditFile>,
}

/// One durable receipt family: where its receipts live and the labels that
/// name it in staging file names and errors.
///
/// The original-effect and reconciliation-attempt families are the same
/// record under the same key; only this identity differs, and it must stay
/// distinct so an attempt receipt can never be read back as its original.
struct ReceiptFamily {
    /// Digest-domain tag separating the two families' file names.
    key_domain: &'static str,
    directory: &'static str,
    /// Label of a record read from this family.
    load_kind: &'static str,
    /// Label of a record published to this family.
    persist_kind: &'static str,
    /// Message refusing a record written by another journal version.
    unsupported_version: &'static str,
}

const ORIGINAL_RECEIPT: ReceiptFamily = ReceiptFamily {
    key_domain: "tracedecay.source-edit-receipt-key.v1",
    directory: "receipts",
    load_kind: "source edit receipt",
    persist_kind: "source-edit-receipt",
    unsupported_version: "unsupported source edit durable receipt version",
};

const RECONCILIATION_RECEIPT: ReceiptFamily = ReceiptFamily {
    key_domain: "tracedecay.source-edit-reconciliation-receipt-key.v1",
    directory: "reconciliation-receipts",
    load_kind: "source edit reconciliation receipt",
    persist_kind: "source-edit-reconciliation-receipt",
    unsupported_version: "unsupported source edit reconciliation receipt version",
};

/// Same-project callers queue this long for the store before the edit fails
/// with a typed lock-deadline error.
const SOURCE_EDIT_ADMISSION_DEADLINE: Duration = Duration::from_secs(30);

/// Held for one edit: the in-process queue position and the cross-process
/// lock file, released together on drop.
pub(super) struct SourceEditLease {
    _file: FileLease,
    _queued: tokio::sync::OwnedMutexGuard<()>,
}

/// The daemon's single owner per source-edit store root.
// ponytail: entries are never evicted; one empty mutex per project store this
// process has edited, bounded by its registered projects.
fn source_edit_owner(root: &Path) -> Arc<tokio::sync::Mutex<()>> {
    static OWNERS: OnceLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    let mut owners = OWNERS
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    Arc::clone(owners.entry(root.to_path_buf()).or_default())
}

impl SourceEditDurability {
    pub(super) fn for_graph(graph: &SourceEditRuntime) -> Self {
        Self {
            root: graph
                .store_layout()
                .data_root
                .join("source-edit-transactions-v1"),
        }
    }

    /// Serializes every preview, apply, and reconciliation on this
    /// store. The daemon owns the store: same-project callers queue on its
    /// in-process owner, and the lock file fences any other process. Both
    /// waits share one admission deadline, past which the edit fails with a
    /// typed, retryable lock-deadline error.
    #[tracing::instrument(name = "usecases.edit.lock", level = "trace", skip_all)]
    pub(super) async fn lock(&self) -> Result<SourceEditLease> {
        let deadline = Instant::now() + SOURCE_EDIT_ADMISSION_DEADLINE;
        let lock_path = self.root.join("source-edit.lock");
        let deadline_error = || TraceDecayError::LockDeadline {
            resource: "source-edit writer lock",
            deadline_ms: u64::try_from(SOURCE_EDIT_ADMISSION_DEADLINE.as_millis())
                .unwrap_or(u64::MAX),
        };
        let queued = tokio::time::timeout(
            deadline.saturating_duration_since(Instant::now()),
            source_edit_owner(&self.root).lock_owned(),
        )
        .await
        .map_err(|_| deadline_error())?;
        fs::create_dir_all(&self.root)
            .map_err(|error| io_error("create source edit root", error))?;
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)
            .map_err(|error| io_error("open source edit lock", error))?;
        let file = tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
            lock_until(&file, deadline).map(|()| file)
        })
        .await
        .map_err(|error| config_error(format!("source edit lock admission task failed: {error}")))?
        .map_err(|error| match error {
            LockAdmissionError::TimedOut => deadline_error(),
            LockAdmissionError::Io(error) => io_error("acquire source edit lock", error),
        })?;
        let lease = SourceEditLease {
            _file: FileLease::held(file, "source_edit.writer"),
            _queued: queued,
        };
        self.load_journal()?;
        Ok(lease)
    }

    pub(super) fn journal_path(&self) -> PathBuf {
        self.root.join("active.json")
    }

    pub(super) fn receipt_path(
        &self,
        key: &tracedecay_contracts::IdempotencyKey,
    ) -> Result<PathBuf> {
        self.receipt_family_path(&ORIGINAL_RECEIPT, key)
    }

    fn receipt_family_path(
        &self,
        family: &ReceiptFamily,
        key: &tracedecay_contracts::IdempotencyKey,
    ) -> Result<PathBuf> {
        let digest = canonical_sha256(&(family.key_domain, key.as_str())).map_err(domain_error)?;
        Ok(self.root.join(family.directory).join(format!(
            "{}.json",
            digest.as_str().trim_start_matches("sha256:")
        )))
    }

    pub(super) fn load_journal(&self) -> Result<Option<SourceEditJournalV1>> {
        let Some(journal) =
            load_record::<SourceEditJournalV1>(&self.journal_path(), "source edit journal")?
        else {
            return Ok(None);
        };
        validate_durable_authority(&journal.request.authority, &journal.request.authority_proof)?;
        journal.validate_persisted()?;
        Ok(Some(journal))
    }

    pub(super) fn persist_journal(&self, journal: &SourceEditJournalV1) -> Result<()> {
        persist_record(&self.journal_path(), "source-edit-journal", journal)
    }

    pub(super) fn clear_journal(&self) -> Result<()> {
        let path = self.journal_path();
        match fs::remove_file(&path) {
            Ok(()) => sync_parent_directory(&path, DirectorySyncPolicy::Strict)
                .map_err(|error| io_error("sync source edit journal removal", error)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(io_error("remove source edit journal", error)),
        }
    }

    pub(super) fn load_receipt(
        &self,
        key: &tracedecay_contracts::IdempotencyKey,
    ) -> Result<Option<SourceEditDurableResultV1>> {
        self.load_receipt_family(&ORIGINAL_RECEIPT, key)
    }

    pub(super) fn persist_receipt(&self, receipt: &SourceEditDurableResultV1) -> Result<()> {
        self.persist_receipt_family(&ORIGINAL_RECEIPT, receipt)
    }

    pub(super) fn load_reconciliation_receipt(
        &self,
        key: &tracedecay_contracts::IdempotencyKey,
    ) -> Result<Option<SourceEditDurableResultV1>> {
        self.load_receipt_family(&RECONCILIATION_RECEIPT, key)
    }

    pub(super) fn persist_reconciliation_receipt(
        &self,
        receipt: &SourceEditDurableResultV1,
    ) -> Result<()> {
        self.persist_receipt_family(&RECONCILIATION_RECEIPT, receipt)
    }

    fn load_receipt_family(
        &self,
        family: &ReceiptFamily,
        key: &tracedecay_contracts::IdempotencyKey,
    ) -> Result<Option<SourceEditDurableResultV1>> {
        let receipt = load_record::<SourceEditDurableResultV1>(
            &self.receipt_family_path(family, key)?,
            family.load_kind,
        )?;
        if receipt
            .as_ref()
            .is_some_and(|receipt| receipt.version != JOURNAL_VERSION)
        {
            return Err(config_error(family.unsupported_version));
        }
        if let Some(receipt) = &receipt {
            receipt.validate_authority()?;
        }
        Ok(receipt)
    }

    fn persist_receipt_family(
        &self,
        family: &ReceiptFamily,
        receipt: &SourceEditDurableResultV1,
    ) -> Result<()> {
        persist_record(
            &self.receipt_family_path(family, &receipt.effect.idempotency_key)?,
            family.persist_kind,
            receipt,
        )
    }
}

impl SourceEditDurableResultV1 {
    fn validate_authority(&self) -> Result<()> {
        validate_durable_authority(&self.effect.authority, &self.authority_proof)?;
        let receipt = &self.effect.receipt;
        if receipt.policy_digest != self.authority_proof.policy_digest
            || receipt.configuration_digest != self.authority_proof.configuration_digest
            || receipt.catalog_digest != self.authority_proof.catalog_digest
            || receipt.privacy_digest != self.authority_proof.privacy_digest
            || receipt.external_proof != self.authority_proof.external_proof
        {
            return Err(config_error(
                "source edit durable receipt authority proof is inconsistent",
            ));
        }
        Ok(())
    }

    pub(super) fn into_application_result(self, replayed: bool) -> SourceEditApplicationResult {
        SourceEditApplicationResult {
            outcome: SourceEditOutcome::DurableMetadata(self.outcome),
            dry_run: self.dry_run,
            expected_state: self.effect.expected_state.clone(),
            predicted_state: self.predicted_state,
            verification: None,
            effect: Some(self.effect),
            replayed,
        }
    }

    pub(super) fn into_live_application_result(
        self,
        outcome: SourceEditOutcome,
        verification: Option<SourceEditVerificationV1>,
    ) -> SourceEditApplicationResult {
        SourceEditApplicationResult {
            outcome,
            dry_run: self.dry_run,
            expected_state: self.effect.expected_state.clone(),
            predicted_state: self.predicted_state,
            verification,
            effect: Some(self.effect),
            replayed: false,
        }
    }
}

fn validate_durable_authority(
    authority: &tracedecay_contracts::AuthorityReceipt,
    proof: &tracedecay_contracts::SourceEditEffectProofV1,
) -> Result<()> {
    proof
        .validate_for(authority)
        .map_err(application_contract_error)
}

pub(super) fn same_source_edit_authority(
    left: &tracedecay_contracts::AuthorityReceipt,
    right: &tracedecay_contracts::AuthorityReceipt,
) -> bool {
    left.grant_id == right.grant_id
        && left.grant_revision == right.grant_revision
        && left.grant_digest == right.grant_digest
        && left.authorized_scope_digest == right.authorized_scope_digest
        && left.disclosure == right.disclosure
        && left.policy == right.policy
}
