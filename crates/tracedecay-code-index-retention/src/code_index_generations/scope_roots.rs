//! Liveness-based retention for whole code-index scope roots.
//!
//! Generation retention operates *within* one scope root
//! (`code-index-v1/<sha256(canonical_project_root)>/`). Every process opens
//! exactly one scope from the project root it was handed, so no journey ever
//! enumerates the siblings. A profile therefore accumulates scope trees
//! belonging to project roots that no longer exist, and those bytes are
//! unreachable by generation retention and uncounted by any report.
//!
//! This module closes that gap under the same discipline as generation
//! retention: journal, quarantine, durable receipt, then unlink. It is
//! deliberately harder to trigger than generation retention, because the unit
//! of collection is an entire directory tree rather than one superseded file.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use tracedecay_domain::canonical_text::is_lowercase_hex;
use tracedecay_domain::{ManifestDigest, UtcMicros, canonical_sha256};

#[cfg(test)]
use super::SCOPE_RETENTION_QUARANTINE_DIRECTORY;
use super::generation_transactions::entry_exists;
use super::journal::{
    BoundedJournalSpec, clear_journal, journal_path, load_journal, persist_journal,
};
use super::locking::{
    acquire_scope_retention_lock, try_acquire_code_generation_store_lock_during_scope_retention,
};
use super::receipt_store;
use super::receipt_store::{ReceiptStoreSpec, receipt_digest_file_component};
use super::scope_quarantine::{ScopeDirectoryIdentityV1, ScopeQuarantineAuthority};
use super::{
    CodeGenerationRetentionErrorV1, CodeGenerationRetentionModeV1, MAX_SCOPE_TRANSACTION_BYTES,
    SCOPE_RETENTION_RECEIPT_SCHEMA, SCOPE_RETENTION_RECEIPTS_DIRECTORY,
    SCOPE_RETENTION_TRANSACTION_FILE, SCOPE_RETENTION_TRANSACTION_SCHEMA,
    SCOPE_ROOT_LIVENESS_PROOF_SCHEMA, STORE_LOCK_FILE, TRANSACTION_FILE, code_index_scope_hash,
    storage,
};

pub(super) const SCOPE_TRANSACTION_JOURNAL: BoundedJournalSpec<ScopeRootRetentionTransactionV1> =
    BoundedJournalSpec {
        file_name: SCOPE_RETENTION_TRANSACTION_FILE,
        max_bytes: MAX_SCOPE_TRANSACTION_BYTES,
        label: "scope reconciliation transaction",
        write_context: "code-index-scope-retention-transaction",
        validate: validate_scope_transaction,
    };

pub(super) const SCOPE_RECEIPT_STORE: ReceiptStoreSpec = ReceiptStoreSpec {
    directory: SCOPE_RETENTION_RECEIPTS_DIRECTORY,
    label: "scope reconciliation receipt",
};

/// The scope's canonical project root, recorded by the scheduler that opened
/// it. The scope directory name is only the root's hash, so without this
/// record reconciliation cannot tell a checkout that was deleted from one it
/// simply has not seen registered, and must wait out the stranding age for
/// both. With it, a root that is gone from disk is collectable at once.
pub const SCOPE_ROOT_RECORD_FILE: &str = "scope-root.v1";

/// Record `canonical_project_root` inside its scope directory. Idempotent:
/// an identical record is left untouched so it never bumps the scope mtime.
pub fn record_scope_root(scope_root: &Path, canonical_project_root: &Path) -> std::io::Result<()> {
    let path = scope_root.join(SCOPE_ROOT_RECORD_FILE);
    // The same lossy string the scope hash is derived from, so the record
    // verifies against the directory name byte for byte.
    let recorded = canonical_project_root.to_string_lossy();
    if std::fs::read(&path).is_ok_and(|existing| existing == recorded.as_bytes()) {
        return Ok(());
    }
    let temporary = scope_root.join(format!("{SCOPE_ROOT_RECORD_FILE}.tmp"));
    std::fs::write(&temporary, recorded.as_bytes())?;
    std::fs::rename(&temporary, &path)
}

/// One `code-index-v1/<scope hash>/` directory with the canonical root its
/// scope-root record proves, if any.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeIndexScopeV1 {
    pub store_root: PathBuf,
    /// `None` when the scope has no record, or its record does not hash to
    /// the directory name.
    pub recorded_root: Option<PathBuf>,
}

/// Every scope directory under one project data root, in name order.
///
/// A missing `code-index-v1/` is an empty inventory. Entries that are not
/// scope-hash directories (the shared segment and text-artifact directories)
/// are not scopes. This census does not open individual scope-root records;
/// bounded maintenance reads only the record of the scope selected to run.
pub fn code_index_scope_directories(
    data_root: &Path,
) -> Result<Vec<PathBuf>, CodeGenerationRetentionErrorV1> {
    let parent = code_index_scope_store_root(data_root);
    let entries = match std::fs::read_dir(&parent) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(storage(error)),
    };
    let mut scopes = Vec::new();
    for entry in entries {
        let entry = entry.map_err(storage)?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !is_code_index_scope_hash(&name) || !entry.file_type().map_err(storage)?.is_dir() {
            continue;
        }
        scopes.push(entry.path());
    }
    scopes.sort();
    Ok(scopes)
}

/// Read current root evidence for one directory from the canonical census.
/// A missing, unreadable, empty, or mismatched record proves no checkout.
pub fn read_code_index_scope(store_root: PathBuf) -> CodeIndexScopeV1 {
    let recorded_root = std::fs::read_to_string(store_root.join(SCOPE_ROOT_RECORD_FILE))
        .ok()
        .filter(|recorded| {
            !recorded.is_empty()
                && store_root
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| code_index_scope_hash(Path::new(recorded)) == name)
        })
        .map(PathBuf::from);
    CodeIndexScopeV1 {
        store_root,
        recorded_root,
    }
}

/// Every scope and its current recorded root, for callers needing a full census.
pub fn code_index_scopes(
    data_root: &Path,
) -> Result<Vec<CodeIndexScopeV1>, CodeGenerationRetentionErrorV1> {
    code_index_scope_directories(data_root)
        .map(|scopes| scopes.into_iter().map(read_code_index_scope).collect())
}

/// Whether the scope's recorded canonical root has left the filesystem.
///
/// `true` only when a record exists, hashes to `scope_hash` (so a stray or
/// tampered record cannot condemn a different scope), and the path is
/// definitively absent. Any other observation, no record, a mismatch, a
/// present root, or an unreadable one, is `false`: the age gate decides.
fn recorded_scope_root_missing(scope_root: &Path, scope_hash: &str) -> bool {
    let Ok(recorded) = std::fs::read_to_string(scope_root.join(SCOPE_ROOT_RECORD_FILE)) else {
        return false;
    };
    if recorded.is_empty() || code_index_scope_hash(Path::new(&recorded)) != scope_hash {
        return false;
    }
    matches!(
        std::fs::symlink_metadata(Path::new(&recorded)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
    )
}

/// One `code-index-v1/` scope directory whose scope hash matches no live
/// canonical project root.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct StrandedCodeIndexScopeV1 {
    /// The directory name, which is `hex(sha256(canonical_project_root))`.
    pub scope_hash: String,
    /// Total payload bytes under the scope, excluding retention lock files.
    pub size_bytes: u64,
    /// Newest mtime anywhere in the scope, in unix seconds. Drives the age gate.
    pub newest_mtime_secs: i64,
    /// The recorded canonical root is gone from disk, so the age gate does
    /// not apply: nothing can publish into this scope again under that root.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub root_missing: bool,
}
/// Why a stranded scope was left alone even though nothing live names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StrandedScopeRefusalV1 {
    /// The scope has an unfinished generation-retention journal. Recovering it
    /// belongs to that scope's own owner; collecting it here would destroy the
    /// evidence that recovery needs.
    PendingGenerationRetention,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RefusedCodeIndexScopeV1 {
    pub scope: StrandedCodeIndexScopeV1,
    pub refusal: StrandedScopeRefusalV1,
}

/// The reconciliation decision for one `code-index-v1/` store root.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopeRootRetentionPlanV1 {
    /// Scope hashes derived from the live canonical roots the caller proved.
    pub live_scope_hashes: BTreeSet<String>,
    /// Scope directories on disk that matched a live root.
    pub live_scope_count: usize,
    /// Directory entries that are not scope roots at all (receipts, quarantine,
    /// lock files). Reported so an unexpected layout is visible rather than
    /// silently swept into "stranded".
    pub unrecognized_entry_count: usize,
    pub minimum_stranding_age_secs: i64,
    /// Stranded, past the age gate, and free of a pending journal.
    pub collectable_scopes: Vec<StrandedCodeIndexScopeV1>,
    /// Stranded but touched too recently to be called abandoned.
    pub retained_immature_scopes: Vec<StrandedCodeIndexScopeV1>,
    /// Stranded but structurally refused.
    pub refused_scopes: Vec<RefusedCodeIndexScopeV1>,
    /// Present only when the canonical production authorities sealed this plan
    /// for Apply. Raw-root observation plans deliberately leave it absent.
    liveness_proof: Option<ScopeRootLivenessProofV1>,
}

impl ScopeRootRetentionPlanV1 {
    #[must_use]
    pub fn liveness_proof(&self) -> Option<&ScopeRootLivenessProofV1> {
        self.liveness_proof.as_ref()
    }

    /// Every scope no live root names, whatever this pass decided to do about
    /// it. This is the number a storage report or Doctor finding must publish:
    /// the gap is "unreachable bytes", not "bytes we happened to collect".
    #[must_use]
    pub fn stranded_scope_count(&self) -> u64 {
        (self.collectable_scopes.len()
            + self.retained_immature_scopes.len()
            + self.refused_scopes.len()) as u64
    }

    #[must_use]
    pub fn stranded_scope_bytes(&self) -> u64 {
        self.collectable_scopes
            .iter()
            .chain(self.retained_immature_scopes.iter())
            .chain(self.refused_scopes.iter().map(|refused| &refused.scope))
            .fold(0_u64, |total, scope| total.saturating_add(scope.size_bytes))
    }

    #[must_use]
    pub fn collectable_scope_bytes(&self) -> u64 {
        total_scope_bytes(&self.collectable_scopes)
    }
}

/// Terminal receipt for one bounded liveness authority. `revision` identifies
/// the exact snapshot while `digest` covers every row in that snapshot.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ScopeRootAuthorityReceiptV1 {
    pub revision: String,
    pub terminal_count: u64,
    pub digest: String,
}

/// The shared `code-index-v1/` parent that holds every scope root for one
/// repository.
#[must_use]
pub fn code_index_scope_store_root(data_root: &Path) -> PathBuf {
    data_root.join("code-index-v1")
}

/// The exact per-project code-index store root this cadence sweeps.
///
/// This must stay the scoped root the scheduler publishes into and Doctor
/// reports on. A cadence pointed at any other directory would find no sealed
/// generations and silently reclaim nothing, which is the failure this pass
/// exists to end.
#[must_use]
pub fn code_index_store_root(data_root: &Path, project_root: &Path) -> PathBuf {
    super::scoped_code_index_store_root(&code_index_scope_store_root(data_root), project_root)
}

/// Complete, fail-closed inventory of every worktree root registered by Git.
/// Worktree metadata is visited one entry at a time. Retain only the roots
/// needed by the caller and fixed-size entry digests, so a busy repository
/// cannot permanently disable retention by crossing a worktree-count limit.
pub fn git_worktree_scope_root_inventory(
    project_root: &Path,
) -> Result<(BTreeSet<PathBuf>, ScopeRootAuthorityReceiptV1), &'static str> {
    let repository = tracedecay_runtime_core::git_open::open(project_root)
        .map_err(|_| "git_repository_unavailable")?;
    let mut exact_roots = BTreeSet::from([project_root.to_path_buf()]);
    let main = repository
        .main_repo()
        .map_err(|_| "git_repository_unavailable")?;
    if let Some(worktree) = main.worktree() {
        exact_roots.insert(worktree.base().to_path_buf());
    }
    let mut linked_material = BTreeSet::new();
    tracedecay_runtime_core::git_open::visit_linked_worktrees(&repository, |git_dir, base| {
        let entry = canonical_sha256(&(git_dir.to_string_lossy(), base.to_string_lossy()))
            .map_err(|error| std::io::Error::other(error.to_string()))?;
        linked_material.insert(entry.as_str().to_owned());
        exact_roots.insert(base.to_path_buf());
        Ok(())
    })
    .map_err(|_| "git_worktree_inventory_unavailable")?;
    let terminal_count =
        u64::try_from(exact_roots.len()).map_err(|_| "git_worktree_count_overflow")?;
    let material = (
        "tracedecay.git-worktree-root-inventory.v2",
        repository.common_dir().to_string_lossy().into_owned(),
        linked_material,
        exact_roots
            .iter()
            .map(|root| root.to_string_lossy().into_owned())
            .collect::<Vec<_>>(),
    );
    let digest = canonical_sha256(&material).map_err(|_| "git_worktree_inventory_digest_failed")?;
    let receipt = ScopeRootAuthorityReceiptV1 {
        revision: digest.as_str().to_owned(),
        terminal_count,
        digest: digest.as_str().to_owned(),
    };
    let mut roots = BTreeSet::new();
    for root in exact_roots {
        insert_live_root_variants(&mut roots, &root);
    }
    Ok((roots, receipt))
}

/// Apply never uses this projection by itself: scope collection seals the
/// Git inventory and the mounted roots in one [`ScopeRootLivenessProofV1`].
///
/// Every failure is an `Err`, never a smaller set: a truncated live set is
/// indistinguishable from stranding and would authorize deletion.
pub fn resolve_live_code_index_roots(
    project_root: &Path,
) -> Result<BTreeSet<PathBuf>, &'static str> {
    git_worktree_scope_root_inventory(project_root).map(|(roots, _)| roots)
}

/// Record both the literal path and its symlink-resolved form. The scope hash
/// is taken over the canonical root string recorded at publication time, and a
/// live root spelled differently must never be mistaken for a dead one.
pub fn insert_live_root_variants(roots: &mut BTreeSet<PathBuf>, root: &Path) {
    roots.insert(root.to_path_buf());
    if let Ok(resolved) = std::fs::canonicalize(root) {
        roots.insert(resolved);
    }
}

/// Complete, revision-bound proof used by scope collection: the scope hashes
/// of every root Git registers as a worktree of the repository and every root
/// the daemon has mounted. Collection re-derives it immediately before
/// quarantine and requires an exact match, so a worktree added or mounted in
/// between aborts the pass instead of losing its scope.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ScopeRootLivenessProofV1 {
    pub schema: String,
    pub proof_digest: String,
    pub live_scope_hashes: BTreeSet<String>,
    pub git_worktrees: ScopeRootAuthorityReceiptV1,
}

#[derive(Serialize)]
pub(super) struct ScopeRootLivenessProofMaterialV1<'a> {
    schema: &'static str,
    live_scope_hashes: &'a BTreeSet<String>,
    git_worktrees: &'a ScopeRootAuthorityReceiptV1,
}

impl ScopeRootLivenessProofV1 {
    pub fn new(
        live_scope_hashes: BTreeSet<String>,
        git_worktrees: ScopeRootAuthorityReceiptV1,
    ) -> Result<Self, CodeGenerationRetentionErrorV1> {
        let mut proof = Self {
            schema: SCOPE_ROOT_LIVENESS_PROOF_SCHEMA.to_owned(),
            proof_digest: String::new(),
            live_scope_hashes,
            git_worktrees,
        };
        proof.refresh_digest()?;
        validate_scope_root_liveness_proof(&proof)?;
        Ok(proof)
    }

    pub(super) fn refresh_digest(&mut self) -> Result<(), CodeGenerationRetentionErrorV1> {
        self.proof_digest = scope_root_liveness_proof_digest(self)?;
        Ok(())
    }
}

/// Derive the liveness proof for the repository `project_root` belongs to.
///
/// Every mounted root is live even once it is gone from disk: its scheduler
/// can still write into its scope until the owner is retired and joined.
pub fn scope_root_liveness_proof(
    project_root: &Path,
    mounted_roots: &BTreeSet<PathBuf>,
) -> Result<ScopeRootLivenessProofV1, &'static str> {
    let (mut live_roots, git_worktrees) = git_worktree_scope_root_inventory(project_root)?;
    for root in mounted_roots {
        insert_live_root_variants(&mut live_roots, root);
    }
    ScopeRootLivenessProofV1::new(
        live_roots
            .iter()
            .map(|root| code_index_scope_hash(root))
            .collect(),
        git_worktrees,
    )
    .map_err(|_| "scope_liveness_proof_invalid")
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ScopeRootRetentionReceiptV1 {
    pub schema: String,
    pub receipt_digest: String,
    /// The exact live set the decision was made against, so a receipt can be
    /// audited without re-deriving it.
    pub live_scope_hashes: BTreeSet<String>,
    pub liveness_proof: ScopeRootLivenessProofV1,
    pub minimum_stranding_age_secs: i64,
    pub collected_scopes: Vec<StrandedCodeIndexScopeV1>,
    pub reclaimed_bytes: u64,
    pub completed_at_micros: i64,
}

#[derive(Serialize)]
pub(super) struct ScopeReceiptMaterial<'a> {
    schema: &'static str,
    live_scope_hashes: &'a BTreeSet<String>,
    liveness_proof: &'a ScopeRootLivenessProofV1,
    minimum_stranding_age_secs: i64,
    collected_scopes: &'a [StrandedCodeIndexScopeV1],
    reclaimed_bytes: u64,
    completed_at_micros: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct ScopeRootRetentionTransactionV1 {
    pub(super) schema: String,
    pub(super) receipt: ScopeRootRetentionReceiptV1,
    pub(super) scope_identities: BTreeMap<String, ScopeDirectoryIdentityV1>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopeRootRetentionReportV1 {
    pub plan: ScopeRootRetentionPlanV1,
    pub collected_scopes: Vec<StrandedCodeIndexScopeV1>,
    pub receipt: Option<ScopeRootRetentionReceiptV1>,
}

/// Read-only classification of every scope directory under one
/// `code-index-v1/` store root against caller-supplied roots.
///
/// This API never seals an Apply-capable plan. Production collection uses
/// [`plan_scope_root_retention_with_liveness_proof`] after the canonical
/// authorities have produced a complete revision-bound receipt.
#[tracing::instrument(name = "usecases.retention.plan_scope", level = "trace", skip_all)]
pub fn plan_scope_root_retention(
    store_root: &Path,
    live_canonical_roots: &BTreeSet<PathBuf>,
    minimum_stranding_age_secs: i64,
    now_secs: i64,
) -> Result<ScopeRootRetentionPlanV1, CodeGenerationRetentionErrorV1> {
    if live_canonical_roots.is_empty() {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "code-index scope reconciliation refused an empty live-root set".to_owned(),
        ));
    }
    let live_scope_hashes = live_canonical_roots
        .iter()
        .map(|root| code_index_scope_hash(root))
        .collect::<BTreeSet<_>>();
    plan_scope_root_retention_from_hashes(
        store_root,
        &live_scope_hashes,
        minimum_stranding_age_secs,
        now_secs,
    )
}

/// Plan an Apply-capable scope pass from the complete canonical liveness proof.
/// The physical executor will require the exact proof again immediately before
/// quarantine, which turns every authority revision into a compare-and-swap.
pub fn plan_scope_root_retention_with_liveness_proof(
    store_root: &Path,
    liveness_proof: ScopeRootLivenessProofV1,
    minimum_stranding_age_secs: i64,
    now_secs: i64,
) -> Result<ScopeRootRetentionPlanV1, CodeGenerationRetentionErrorV1> {
    validate_scope_root_liveness_proof(&liveness_proof)?;
    let mut plan = plan_scope_root_retention_from_hashes(
        store_root,
        &liveness_proof.live_scope_hashes,
        minimum_stranding_age_secs,
        now_secs,
    )?;
    plan.liveness_proof = Some(liveness_proof);
    Ok(plan)
}

pub(super) fn plan_scope_root_retention_from_hashes(
    store_root: &Path,
    live_scope_hashes: &BTreeSet<String>,
    minimum_stranding_age_secs: i64,
    now_secs: i64,
) -> Result<ScopeRootRetentionPlanV1, CodeGenerationRetentionErrorV1> {
    if live_scope_hashes.is_empty() {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "code-index scope reconciliation refused an empty live-root set".to_owned(),
        ));
    }
    if scope_transaction_path(store_root).exists() {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "code-index scope reconciliation recovery is pending".to_owned(),
        ));
    }

    let entries = std::fs::read_dir(store_root).map_err(storage)?;
    let mut plan = ScopeRootRetentionPlanV1 {
        live_scope_hashes: live_scope_hashes.clone(),
        live_scope_count: 0,
        unrecognized_entry_count: 0,
        minimum_stranding_age_secs,
        collectable_scopes: Vec::new(),
        retained_immature_scopes: Vec::new(),
        refused_scopes: Vec::new(),
        liveness_proof: None,
    };

    for entry in entries {
        let entry = entry.map_err(storage)?;
        let file_type = entry.file_type().map_err(storage)?;
        if !file_type.is_dir() {
            continue;
        }
        let Some(scope_hash) = entry.file_name().to_str().map(str::to_owned) else {
            plan.unrecognized_entry_count = plan.unrecognized_entry_count.saturating_add(1);
            continue;
        };
        // Only a directory literally named `hex(sha256(root))` is a scope. This
        // is what keeps the receipts and quarantine directories, and anything
        // else a future layout adds, structurally uncollectable.
        if !is_code_index_scope_hash(&scope_hash) {
            plan.unrecognized_entry_count = plan.unrecognized_entry_count.saturating_add(1);
            continue;
        }
        if live_scope_hashes.contains(&scope_hash) {
            plan.live_scope_count = plan.live_scope_count.saturating_add(1);
            continue;
        }

        let scope_root = entry.path();
        let (size_bytes, newest_mtime_secs) = measure_scope_tree(&scope_root)?;
        let root_missing = recorded_scope_root_missing(&scope_root, &scope_hash);
        let scope = StrandedCodeIndexScopeV1 {
            scope_hash,
            size_bytes,
            newest_mtime_secs,
            root_missing,
        };
        if scope_root.join(TRANSACTION_FILE).exists() {
            plan.refused_scopes.push(RefusedCodeIndexScopeV1 {
                scope,
                refusal: StrandedScopeRefusalV1::PendingGenerationRetention,
            });
            continue;
        }
        // A checkout that was deleted can never publish into this scope
        // again, so its index is debris the moment the root is gone. The age
        // gate exists for the other case: a root that still exists but no
        // authority currently names.
        if !root_missing && now_secs.saturating_sub(newest_mtime_secs) < minimum_stranding_age_secs
        {
            plan.retained_immature_scopes.push(scope);
            continue;
        }
        plan.collectable_scopes.push(scope);
    }

    plan.collectable_scopes
        .sort_by(|left, right| left.scope_hash.cmp(&right.scope_hash));
    plan.retained_immature_scopes
        .sort_by(|left, right| left.scope_hash.cmp(&right.scope_hash));
    plan.refused_scopes
        .sort_by(|left, right| left.scope.scope_hash.cmp(&right.scope.scope_hash));
    Ok(plan)
}

/// Collect every stranded scope a proof-bound plan names, under the journal →
/// quarantine → durable receipt → unlink ordering generation retention uses.
#[tracing::instrument(name = "usecases.retention.execute_scope", level = "trace", skip_all)]
pub fn execute_scope_root_retention(
    store_root: &Path,
    plan: ScopeRootRetentionPlanV1,
    revalidated_liveness_proof: &ScopeRootLivenessProofV1,
    mode: CodeGenerationRetentionModeV1,
    now_secs: i64,
    completed_at: UtcMicros,
) -> Result<ScopeRootRetentionReportV1, CodeGenerationRetentionErrorV1> {
    if mode == CodeGenerationRetentionModeV1::DryRun || plan.collectable_scopes.is_empty() {
        return Ok(ScopeRootRetentionReportV1 {
            plan,
            collected_scopes: Vec::new(),
            receipt: None,
        });
    }

    validate_scope_root_liveness_proof(revalidated_liveness_proof)?;
    let planned_liveness_proof = plan.liveness_proof.as_ref().ok_or_else(|| {
        CodeGenerationRetentionErrorV1::UnsafeState(
            "scope Apply requires a canonical proof-bound plan".to_owned(),
        )
    })?;
    if planned_liveness_proof != revalidated_liveness_proof {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope liveness authority changed before quarantine".to_owned(),
        ));
    }

    let pass_lock = acquire_scope_retention_lock(store_root)?;
    recover_pending_scope_transaction_unlocked(store_root)?;

    // Re-verify every candidate under the pass lock, and hold each scope's own
    // generation-retention lock while doing so, so a concurrent generation pass
    // in that scope cannot be running.
    let mut scope_locks = Vec::with_capacity(plan.collectable_scopes.len());
    let mut collected = Vec::with_capacity(plan.collectable_scopes.len());
    for scope in &plan.collectable_scopes {
        if plan.live_scope_hashes.contains(&scope.scope_hash) {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                "code-index scope reconciliation planned a live scope for collection".to_owned(),
            ));
        }
        let scope_root = scope_root_path(store_root, &scope.scope_hash)?;
        if !entry_exists(
            &scope_root,
            std::fs::FileType::is_dir,
            "code-index scope path",
            "directory",
        )? {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "stranded scope '{}' disappeared after the reconciliation mark phase",
                scope.scope_hash
            )));
        }
        scope_locks.push(
            try_acquire_code_generation_store_lock_during_scope_retention(&scope_root, &pass_lock)?
                .ok_or(CodeGenerationRetentionErrorV1::GenerationStoreBusy)?,
        );
        if scope_root.join(TRANSACTION_FILE).exists() {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "stranded scope '{}' has a pending generation-retention journal",
                scope.scope_hash
            )));
        }
        let (size_bytes, newest_mtime_secs) = measure_scope_tree(&scope_root)?;
        if size_bytes != scope.size_bytes || newest_mtime_secs != scope.newest_mtime_secs {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "stranded scope '{}' changed after the reconciliation mark phase",
                scope.scope_hash
            )));
        }
        // The plan's age bypass must still hold at execution: a root that
        // reappeared since the mark phase is no longer provably abandoned.
        let root_missing =
            scope.root_missing && recorded_scope_root_missing(&scope_root, &scope.scope_hash);
        if !root_missing
            && now_secs.saturating_sub(newest_mtime_secs) < plan.minimum_stranding_age_secs
        {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "stranded scope '{}' is younger than the minimum stranding age",
                scope.scope_hash
            )));
        }
        collected.push(scope.clone());
    }

    let receipt = build_scope_receipt(&plan, collected.clone(), completed_at)?;
    let mut quarantine =
        ScopeQuarantineAuthority::prepare(store_root, &receipt.receipt_digest, &collected)?;
    let transaction = ScopeRootRetentionTransactionV1 {
        schema: SCOPE_RETENTION_TRANSACTION_SCHEMA.to_owned(),
        receipt: receipt.clone(),
        scope_identities: quarantine.scope_identities().clone(),
    };
    persist_journal(store_root, &SCOPE_TRANSACTION_JOURNAL, &transaction)?;

    #[cfg(windows)]
    {
        // Windows cannot rename a scope while its generation lock file is
        // open inside it. The durable parent journal is now the fence: every
        // new generation lock checks it after acquisition and defers until
        // this collection finishes or recovery removes the journal.
        scope_locks.clear();
    }

    let result = (|| {
        quarantine.stage(&transaction.receipt.collected_scopes)?;
        receipt_store::write_receipt(
            store_root,
            &SCOPE_RECEIPT_STORE,
            &receipt.receipt_digest,
            &receipt,
        )?;
        quarantine.cleanup_committed(&transaction.receipt.collected_scopes)?;
        clear_journal(store_root, &SCOPE_TRANSACTION_JOURNAL)
    })();
    if let Err(error) = result {
        if !receipt_store::receipt_is_durable(
            store_root,
            &SCOPE_RECEIPT_STORE,
            &receipt.receipt_digest,
            &receipt,
        )? {
            quarantine.rollback(&transaction.receipt.collected_scopes)?;
            clear_journal(store_root, &SCOPE_TRANSACTION_JOURNAL)?;
        }
        return Err(error);
    }

    drop(scope_locks);
    Ok(ScopeRootRetentionReportV1 {
        plan,
        collected_scopes: collected,
        receipt: Some(receipt),
    })
}

/// Finish or undo an interrupted scope-reconciliation transaction.
#[tracing::instrument(name = "usecases.retention.recover_scope", level = "trace", skip_all)]
pub fn recover_scope_root_retention(
    store_root: &Path,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    if !store_root.is_dir() {
        return Ok(());
    }
    let _pass_lock = acquire_scope_retention_lock(store_root)?;
    recover_pending_scope_transaction_unlocked(store_root)
}

pub(super) fn recover_pending_scope_transaction_unlocked(
    store_root: &Path,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    let Some(transaction) = load_journal(store_root, &SCOPE_TRANSACTION_JOURNAL)? else {
        return Ok(());
    };
    let mut quarantine = ScopeQuarantineAuthority::recover(
        store_root,
        &transaction.receipt.receipt_digest,
        transaction.scope_identities.clone(),
    )?;
    if receipt_store::receipt_is_durable(
        store_root,
        &SCOPE_RECEIPT_STORE,
        &transaction.receipt.receipt_digest,
        &transaction.receipt,
    )? {
        quarantine.cleanup_committed(&transaction.receipt.collected_scopes)?;
    } else {
        quarantine.rollback(&transaction.receipt.collected_scopes)?;
    }
    clear_journal(store_root, &SCOPE_TRANSACTION_JOURNAL)
}

pub(super) fn scope_transaction_path(store_root: &Path) -> PathBuf {
    journal_path(store_root, &SCOPE_TRANSACTION_JOURNAL)
}

#[cfg(test)]
pub(super) fn scope_stage_root(
    store_root: &Path,
    receipt: &ScopeRootRetentionReceiptV1,
) -> PathBuf {
    store_root
        .join(SCOPE_RETENTION_QUARANTINE_DIRECTORY)
        .join(&receipt.receipt_digest)
}

#[cfg(test)]
pub(super) fn scope_receipt_path(
    store_root: &Path,
    receipt: &ScopeRootRetentionReceiptV1,
) -> PathBuf {
    receipt_store::receipt_path(store_root, &SCOPE_RECEIPT_STORE, &receipt.receipt_digest)
}

/// Join a scope hash onto the store root, refusing anything that is not a bare
/// 64-character hex component. Every destructive path in this section is built
/// through here, so no journal value can escape the store root.
pub(super) fn scope_root_path(
    store_root: &Path,
    scope_hash: &str,
) -> Result<PathBuf, CodeGenerationRetentionErrorV1> {
    if !is_code_index_scope_hash(scope_hash) {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "code-index scope name is not a SHA-256 path component".to_owned(),
        ));
    }
    Ok(store_root.join(scope_hash))
}

pub(super) fn is_code_index_scope_hash(value: &str) -> bool {
    is_lowercase_hex(value, 64)
}

/// Payload bytes and newest mtime for one scope tree.
///
/// Retention lock files and the scope root's own directory mtime are excluded
/// deliberately: acquiring the scope lock creates that file and stamps that
/// directory, so including them would make the execution-time "nothing changed
/// since the mark phase" fence unsatisfiable. Symlinks are refused outright,
/// nothing in a code-index scope creates them, and a tree that is about to be
/// renamed and unlinked is the wrong place to start interpreting them.
pub(super) fn measure_scope_tree(
    scope_root: &Path,
) -> Result<(u64, i64), CodeGenerationRetentionErrorV1> {
    let mut total_bytes = 0_u64;
    let mut newest_mtime = i64::MIN;
    let mut pending = vec![scope_root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        if directory != scope_root {
            newest_mtime = newest_mtime.max(directory_mtime_secs(&directory)?);
        }
        for entry in std::fs::read_dir(&directory).map_err(storage)? {
            let entry = entry.map_err(storage)?;
            let file_type = entry.file_type().map_err(storage)?;
            if file_type.is_symlink() {
                return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                    "code-index scope '{}' contains a symlink",
                    scope_root.display()
                )));
            }
            if file_type.is_dir() {
                pending.push(entry.path());
                continue;
            }
            if !file_type.is_file() {
                return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                    "code-index scope '{}' contains a non-regular file",
                    scope_root.display()
                )));
            }
            if entry.file_name().to_str() == Some(STORE_LOCK_FILE) {
                continue;
            }
            let metadata = entry.metadata().map_err(storage)?;
            total_bytes = total_bytes.saturating_add(metadata.len());
            newest_mtime = newest_mtime.max(mtime_secs(&metadata)?);
        }
    }
    Ok((
        total_bytes,
        if newest_mtime == i64::MIN {
            0
        } else {
            newest_mtime
        },
    ))
}

pub(super) fn directory_mtime_secs(path: &Path) -> Result<i64, CodeGenerationRetentionErrorV1> {
    mtime_secs(&std::fs::symlink_metadata(path).map_err(storage)?)
}

pub(super) fn mtime_secs(
    metadata: &std::fs::Metadata,
) -> Result<i64, CodeGenerationRetentionErrorV1> {
    let modified = metadata.modified().map_err(storage)?;
    let seconds = match modified.duration_since(UNIX_EPOCH) {
        Ok(elapsed) => i64::try_from(elapsed.as_secs()).unwrap_or(i64::MAX),
        Err(before) => -i64::try_from(before.duration().as_secs()).unwrap_or(i64::MAX),
    };
    Ok(seconds)
}

pub(super) fn total_scope_bytes(scopes: &[StrandedCodeIndexScopeV1]) -> u64 {
    scopes
        .iter()
        .fold(0_u64, |total, scope| total.saturating_add(scope.size_bytes))
}

pub(super) fn build_scope_receipt(
    plan: &ScopeRootRetentionPlanV1,
    collected_scopes: Vec<StrandedCodeIndexScopeV1>,
    completed_at: UtcMicros,
) -> Result<ScopeRootRetentionReceiptV1, CodeGenerationRetentionErrorV1> {
    let liveness_proof = plan.liveness_proof.clone().ok_or_else(|| {
        CodeGenerationRetentionErrorV1::UnsafeState(
            "scope receipt requires a canonical liveness proof".to_owned(),
        )
    })?;
    validate_scope_root_liveness_proof(&liveness_proof)?;
    let reclaimed_bytes = total_scope_bytes(&collected_scopes);
    let mut receipt = ScopeRootRetentionReceiptV1 {
        schema: SCOPE_RETENTION_RECEIPT_SCHEMA.to_owned(),
        receipt_digest: String::new(),
        live_scope_hashes: plan.live_scope_hashes.clone(),
        liveness_proof,
        minimum_stranding_age_secs: plan.minimum_stranding_age_secs,
        collected_scopes,
        reclaimed_bytes,
        completed_at_micros: completed_at.0,
    };
    receipt.receipt_digest = scope_receipt_digest(&receipt)?;
    Ok(receipt)
}

pub(super) fn scope_receipt_digest(
    receipt: &ScopeRootRetentionReceiptV1,
) -> Result<String, CodeGenerationRetentionErrorV1> {
    let material = ScopeReceiptMaterial {
        schema: SCOPE_RETENTION_RECEIPT_SCHEMA,
        live_scope_hashes: &receipt.live_scope_hashes,
        liveness_proof: &receipt.liveness_proof,
        minimum_stranding_age_secs: receipt.minimum_stranding_age_secs,
        collected_scopes: &receipt.collected_scopes,
        reclaimed_bytes: receipt.reclaimed_bytes,
        completed_at_micros: receipt.completed_at_micros,
    };
    let digest = canonical_sha256(&material)
        .map_err(|error| CodeGenerationRetentionErrorV1::UnsafeState(error.to_string()))?;
    receipt_digest_file_component(&SCOPE_RECEIPT_STORE, digest.as_str())
}

pub(super) fn validate_scope_receipt(
    receipt: &ScopeRootRetentionReceiptV1,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    if receipt.schema != SCOPE_RETENTION_RECEIPT_SCHEMA {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope reconciliation receipt has an incompatible schema".to_owned(),
        ));
    }
    // Every writer emits lowercase digests, so mixed case is forgery or
    // corruption, never a legitimate receipt.
    if !is_lowercase_hex(&receipt.receipt_digest, 64) {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope reconciliation receipt digest is not a SHA-256 file component".to_owned(),
        ));
    }
    if receipt.receipt_digest != scope_receipt_digest(receipt)? {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope reconciliation receipt digest does not match its contents".to_owned(),
        ));
    }
    if receipt.live_scope_hashes.is_empty() {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope reconciliation transaction records an empty live-root set".to_owned(),
        ));
    }
    validate_scope_root_liveness_proof(&receipt.liveness_proof)?;
    if receipt.live_scope_hashes != receipt.liveness_proof.live_scope_hashes {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope reconciliation receipt liveness set does not match its proof".to_owned(),
        ));
    }
    let mut seen = BTreeSet::new();
    for scope in &receipt.collected_scopes {
        if !is_code_index_scope_hash(&scope.scope_hash) {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                "scope reconciliation transaction names a non-scope directory".to_owned(),
            ));
        }
        if !seen.insert(scope.scope_hash.clone()) {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                "scope reconciliation transaction has duplicate scopes".to_owned(),
            ));
        }
    }
    if seen.is_empty()
        || !seen.is_disjoint(&receipt.live_scope_hashes)
        || receipt.reclaimed_bytes != total_scope_bytes(&receipt.collected_scopes)
    {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope reconciliation transaction violates liveness or byte invariants".to_owned(),
        ));
    }
    Ok(())
}

pub(super) fn validate_scope_transaction(
    transaction: &ScopeRootRetentionTransactionV1,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    if transaction.schema != SCOPE_RETENTION_TRANSACTION_SCHEMA {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope reconciliation transaction has an incompatible schema".to_owned(),
        ));
    }
    validate_scope_receipt(&transaction.receipt)?;
    let collected = transaction
        .receipt
        .collected_scopes
        .iter()
        .map(|scope| scope.scope_hash.as_str())
        .collect::<BTreeSet<_>>();
    let fenced = transaction
        .scope_identities
        .keys()
        .map(String::as_str)
        .collect::<BTreeSet<_>>();
    if collected != fenced {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope reconciliation transaction does not fence every collected scope identity"
                .to_owned(),
        ));
    }
    // A zero or sentinel file-id pair proves nothing about the directory, and
    // recovery must not restore or unlink on timestamps alone.
    for (scope_hash, identity) in &transaction.scope_identities {
        if !identity.has_durable_file_id() {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "scope reconciliation transaction carries no durable filesystem identity for \
                 '{scope_hash}'; the quarantine must be rebuilt from a fresh proof"
            )));
        }
    }
    Ok(())
}

pub(super) fn scope_root_liveness_proof_digest(
    proof: &ScopeRootLivenessProofV1,
) -> Result<String, CodeGenerationRetentionErrorV1> {
    canonical_sha256(&ScopeRootLivenessProofMaterialV1 {
        schema: SCOPE_ROOT_LIVENESS_PROOF_SCHEMA,
        live_scope_hashes: &proof.live_scope_hashes,
        git_worktrees: &proof.git_worktrees,
    })
    .map(|digest| digest.as_str().to_owned())
    .map_err(|error| CodeGenerationRetentionErrorV1::UnsafeState(error.to_string()))
}

pub(super) fn validate_scope_root_liveness_proof(
    proof: &ScopeRootLivenessProofV1,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    if proof.schema != SCOPE_ROOT_LIVENESS_PROOF_SCHEMA
        || proof.live_scope_hashes.is_empty()
        || proof
            .live_scope_hashes
            .iter()
            .any(|scope_hash| !is_code_index_scope_hash(scope_hash))
        || proof.git_worktrees.revision.is_empty()
        || ManifestDigest::new(proof.git_worktrees.digest.clone()).is_err()
    {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope liveness proof violates its structural authority contract".to_owned(),
        ));
    }
    if proof.git_worktrees.terminal_count == 0
        || ManifestDigest::new(proof.proof_digest.clone()).is_err()
        || proof.proof_digest != scope_root_liveness_proof_digest(proof)?
    {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope liveness proof is incomplete or its digest does not match".to_owned(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod worktree_inventory_tests {
    use std::process::Command;

    use super::*;
    use crate::code_index_generations::code_index_scope_hash;

    fn run_git(root: &Path, args: &[&str]) {
        let status = Command::new(
            tracedecay_runtime_core::git::try_git_program()
                .expect("absolute git executable should resolve"),
        )
        .current_dir(root)
        // A canonicalized Windows fixture root is `\\?\`-verbatim, which git
        // refuses as a path argument; spell it plainly for the child process.
        .args(tracedecay_runtime_core::path_safety::plain_git_args(args))
        .status()
        .expect("run git fixture command");
        assert!(status.success(), "git fixture command failed: {args:?}");
    }

    /// A committed repository at `<base>/primary` with a linked worktree at
    /// `<base>/linked`.
    fn repository_with_linked_worktree(base: &Path) -> (PathBuf, PathBuf) {
        let primary = base.join("primary");
        let linked = base.join("linked");
        std::fs::create_dir_all(&primary).expect("create primary checkout");
        run_git(&primary, &["init", "-q", "-b", "main"]);
        run_git(&primary, &["config", "user.name", "TraceDecay Test"]);
        run_git(
            &primary,
            &["config", "user.email", "tracedecay@example.invalid"],
        );
        std::fs::write(primary.join("README.md"), b"fixture").expect("seed repository file");
        run_git(&primary, &["add", "."]);
        run_git(&primary, &["commit", "-qm", "fixture"]);
        let linked_arg = linked.to_str().expect("worktree path");
        run_git(
            &primary,
            &["worktree", "add", "-q", "-b", "linked", linked_arg],
        );
        (primary, linked)
    }

    #[test]
    fn live_roots_cover_every_linked_worktree() {
        let temporary = tempfile::TempDir::new().expect("repository root");
        let (primary, linked) = repository_with_linked_worktree(temporary.path());

        let roots = resolve_live_code_index_roots(&primary)
            .expect("git's own worktree registry is readable");
        let hashes = roots
            .iter()
            .map(|root| code_index_scope_hash(root))
            .collect::<BTreeSet<_>>();
        for root in [&primary, &linked] {
            let canonical = std::fs::canonicalize(root).expect("canonical worktree root");
            assert!(
                hashes.contains(&code_index_scope_hash(&canonical)),
                "every live worktree root must be represented: {}",
                canonical.display()
            );
        }
    }

    #[test]
    fn large_worktree_inventory_retains_complete_liveness_and_tracks_removal() {
        const ADMITTED_ROOTS: usize = 256;
        const EXPANDED_ROOTS: usize = 331;

        let temporary = tempfile::TempDir::new().expect("repository root");
        let base = std::fs::canonicalize(temporary.path()).expect("canonical root");
        let (primary, _) = repository_with_linked_worktree(&base);
        let add_worktree = |ordinal| {
            let linked = base.join(format!("linked-{ordinal}"));
            run_git(
                &primary,
                &[
                    "worktree",
                    "add",
                    "-q",
                    "--detach",
                    "--no-checkout",
                    linked.to_str().expect("worktree path"),
                ],
            );
            linked
        };
        // The main checkout and the fixture's linked checkout already exist.
        for ordinal in 1..ADMITTED_ROOTS - 1 {
            add_worktree(ordinal);
        }
        let (admitted_roots, receipt) =
            git_worktree_scope_root_inventory(&primary).expect("the complete bound is admissible");
        assert_eq!(receipt.terminal_count, ADMITTED_ROOTS as u64);

        let excess = (ADMITTED_ROOTS - 1..EXPANDED_ROOTS - 1)
            .map(add_worktree)
            .collect::<Vec<_>>();
        let (expanded_roots, expanded_receipt) =
            git_worktree_scope_root_inventory(&primary).expect("large complete inventory");
        assert_eq!(expanded_receipt.terminal_count, EXPANDED_ROOTS as u64);
        assert!(admitted_roots.is_subset(&expanded_roots));
        let proof = scope_root_liveness_proof(&primary, &BTreeSet::new())
            .expect("large inventories still authorize retention");
        for root in &excess {
            assert!(expanded_roots.contains(root));
            assert!(
                proof
                    .live_scope_hashes
                    .contains(&code_index_scope_hash(root))
            );
        }
        assert_eq!(
            expanded_receipt,
            git_worktree_scope_root_inventory(&primary)
                .expect("stable inventory")
                .1,
            "filesystem enumeration order cannot change the proof"
        );
        assert_ne!(receipt, expanded_receipt);

        let store_root = base.join("code-index-v1");
        let live_scope = store_root.join(code_index_scope_hash(&primary));
        let missing_root = base.join("removed-worktree");
        let stranded_hash = code_index_scope_hash(&missing_root);
        let stranded_scope = store_root.join(&stranded_hash);
        for scope in [&live_scope, &stranded_scope] {
            std::fs::create_dir_all(scope).expect("scope directory");
            std::fs::write(scope.join("payload"), b"retained code").expect("scope payload");
        }
        record_scope_root(&stranded_scope, &missing_root).expect("record missing root");
        let plan = plan_scope_root_retention_with_liveness_proof(&store_root, proof, i64::MAX, 0)
            .expect("missing roots are collectible despite the age gate");
        let revalidated =
            scope_root_liveness_proof(&primary, &BTreeSet::new()).expect("revalidated proof");
        let report = execute_scope_root_retention(
            &store_root,
            plan,
            &revalidated,
            CodeGenerationRetentionModeV1::Apply,
            0,
            UtcMicros(1),
        )
        .expect("large repository reclaims a stranded scope");
        assert_eq!(report.collected_scopes.len(), 1);
        assert_eq!(report.collected_scopes[0].scope_hash, stranded_hash);
        assert!(!stranded_scope.exists());
        assert!(live_scope.join("payload").is_file());

        for linked in excess {
            run_git(
                &primary,
                &[
                    "worktree",
                    "remove",
                    "--force",
                    linked.to_str().expect("worktree path"),
                ],
            );
        }
        let (recovered_roots, receipt) = git_worktree_scope_root_inventory(&primary)
            .expect("removal refreshes the complete inventory");
        assert_eq!(receipt.terminal_count, ADMITTED_ROOTS as u64);
        assert_eq!(recovered_roots, admitted_roots);
    }

    #[test]
    fn invalid_worktree_metadata_refuses_the_entire_inventory() {
        let temporary = tempfile::TempDir::new().expect("repository root");
        // The inventory reports resolved roots; on macOS the temp dir sits
        // behind the `/var` -> `/private/var` symlink.
        let base = std::fs::canonicalize(temporary.path()).expect("canonical root");
        let (primary, linked) = repository_with_linked_worktree(&base);
        let repository = tracedecay_runtime_core::git_open::open(&linked).expect("linked repo");
        let gitdir = repository.git_dir().join("gitdir");
        let valid = std::fs::read(&gitdir).expect("worktree metadata");
        std::fs::write(&gitdir, b"").expect("damage worktree metadata");
        assert!(git_worktree_scope_root_inventory(&primary).is_err());
        std::fs::remove_file(&gitdir).expect("remove worktree metadata");
        assert!(
            git_worktree_scope_root_inventory(&primary).is_err(),
            "a live metadata directory cannot be silently omitted"
        );
        std::fs::write(gitdir, valid).expect("restore worktree metadata");
        let (roots, receipt) = git_worktree_scope_root_inventory(&primary).expect("recovered");
        assert!(roots.contains(&linked));
        assert_eq!(receipt.terminal_count, 2);
    }

    #[test]
    fn liveness_proof_drops_a_removed_worktree_only_once_nothing_mounts_it() {
        let temporary = tempfile::TempDir::new().expect("repository root");
        let base = std::fs::canonicalize(temporary.path()).expect("canonical root");
        let (primary, linked) = repository_with_linked_worktree(&base);
        let linked_arg = linked.to_str().expect("worktree path");
        let mounted_elsewhere = base.join("mounted-elsewhere");
        let vanished = base.join("vanished");
        std::fs::create_dir_all(&mounted_elsewhere).expect("create mounted root");
        let mounted = BTreeSet::from([mounted_elsewhere.clone(), vanished.clone()]);
        let mut linked_mounted = mounted.clone();
        linked_mounted.insert(linked.clone());

        let before = scope_root_liveness_proof(&primary, &mounted).expect("proof");
        run_git(&primary, &["worktree", "remove", "--force", linked_arg]);
        let after = scope_root_liveness_proof(&primary, &mounted).expect("proof");
        let still_mounted = scope_root_liveness_proof(&primary, &linked_mounted).expect("proof");

        let hash = |root: &Path| code_index_scope_hash(root);
        assert!(before.live_scope_hashes.contains(&hash(&linked)));
        assert!(!after.live_scope_hashes.contains(&hash(&linked)));
        assert!(still_mounted.live_scope_hashes.contains(&hash(&linked)));
        for proof in [&before, &after, &still_mounted] {
            assert!(proof.live_scope_hashes.contains(&hash(&primary)));
            assert!(proof.live_scope_hashes.contains(&hash(&mounted_elsewhere)));
            assert!(proof.live_scope_hashes.contains(&hash(&vanished)));
        }
        assert_ne!(before.git_worktrees, after.git_worktrees);
        assert_ne!(before.proof_digest, after.proof_digest);
    }

    #[test]
    fn live_roots_fail_closed_outside_a_repository() {
        let temporary = tempfile::TempDir::new().expect("non-repository root");
        assert_eq!(
            resolve_live_code_index_roots(temporary.path()).expect_err("non-repository"),
            "git_repository_unavailable",
            "an unresolvable repository must never produce a smaller live set"
        );
    }

    #[test]
    fn generation_root_is_scoped_below_the_shared_parent() {
        let data_root = PathBuf::from("/profile/projects/alpha");
        let project_root = PathBuf::from("/work/alpha");
        let parent = code_index_scope_store_root(&data_root);
        let scoped = code_index_store_root(&data_root, &project_root);

        assert_eq!(parent, data_root.join("code-index-v1"));
        assert_eq!(scoped.parent(), Some(parent.as_path()));
        assert_ne!(scoped, parent);
    }
}

#[cfg(test)]
mod scope_inventory_tests {
    use super::{
        SCOPE_ROOT_RECORD_FILE, code_index_scope_directories, code_index_store_root,
        read_code_index_scope, record_scope_root,
    };

    #[test]
    fn selected_scope_reads_current_record_after_directory_inventory() {
        let temporary = tempfile::tempdir().expect("scope inventory fixture");
        let data_root = temporary.path().join("store");
        let checkout = temporary.path().join("checkout");
        let foreign = temporary.path().join("foreign");
        let scope = code_index_store_root(&data_root, &checkout);
        std::fs::create_dir_all(&scope).expect("scope directory");
        record_scope_root(&scope, &checkout).expect("record checkout");
        let inventory = code_index_scope_directories(&data_root).expect("directory inventory");
        assert_eq!(inventory.as_slice(), std::slice::from_ref(&scope));

        record_scope_root(&scope, &foreign).expect("replace root record");
        assert_eq!(
            read_code_index_scope(inventory[0].clone()).recorded_root,
            None,
            "a record replaced after selection cannot authorize a foreign checkout"
        );
        std::fs::remove_file(scope.join(SCOPE_ROOT_RECORD_FILE)).expect("remove root record");
        assert_eq!(read_code_index_scope(scope.clone()).recorded_root, None);
        record_scope_root(&scope, &checkout).expect("restore exact root");
        assert_eq!(read_code_index_scope(scope).recorded_root, Some(checkout));
    }

    #[cfg(target_os = "linux")]
    mod record_open_counts {
        use std::ffi::CString;
        use std::fs::File;
        use std::io::{ErrorKind, Read};
        use std::mem::size_of;
        use std::os::fd::{AsRawFd, FromRawFd};
        use std::os::unix::ffi::OsStrExt;
        use std::path::PathBuf;
        use std::ptr::read_unaligned;

        use super::{
            SCOPE_ROOT_RECORD_FILE, code_index_scope_directories, code_index_store_root,
            read_code_index_scope, record_scope_root,
        };
        use crate::code_index_generations::code_index_scopes;

        struct RecordOpenWatch {
            reader: File,
        }

        impl RecordOpenWatch {
            fn new(scopes: &[PathBuf]) -> Self {
                // SAFETY: inotify_init1 accepts only flags and returns an owned fd.
                let descriptor =
                    unsafe { libc::inotify_init1(libc::IN_CLOEXEC | libc::IN_NONBLOCK) };
                assert!(descriptor >= 0, "create file-open observation");
                // SAFETY: descriptor was just created and has no other owner.
                let reader = unsafe { File::from_raw_fd(descriptor) };
                for scope in scopes {
                    let record = scope.join(SCOPE_ROOT_RECORD_FILE);
                    let path = CString::new(record.as_os_str().as_bytes())
                        .expect("record path without NUL");
                    // SAFETY: reader owns a live inotify fd and path is NUL-terminated.
                    let watch = unsafe {
                        libc::inotify_add_watch(reader.as_raw_fd(), path.as_ptr(), libc::IN_OPEN)
                    };
                    assert!(watch >= 0, "watch the real scope-root record");
                }
                Self { reader }
            }

            fn drain_opens(&mut self) -> usize {
                let mut opens = 0;
                let mut bytes = [0_u8; 8192];
                loop {
                    let count = match self.reader.read(&mut bytes) {
                        Ok(0) => panic!("inotify ended before the observation finished"),
                        Ok(count) => count,
                        Err(error) if error.kind() == ErrorKind::WouldBlock => return opens,
                        Err(error) => panic!("read file-open observations: {error}"),
                    };
                    let event_bytes = size_of::<libc::inotify_event>();
                    assert_eq!(count % event_bytes, 0, "file watches have no name payload");
                    for event in bytes[..count].chunks_exact(event_bytes) {
                        // SAFETY: the chunk holds one complete event; its byte buffer
                        // is not required to have the alignment of inotify_event.
                        let event =
                            unsafe { read_unaligned(event.as_ptr().cast::<libc::inotify_event>()) };
                        assert_eq!(event.len, 0, "a file watch has no name payload");
                        assert_eq!(
                            event.mask,
                            libc::IN_OPEN,
                            "lost or unexpected events cannot count as measured opens"
                        );
                        opens += 1;
                    }
                }
            }
        }

        #[test]
        fn scope_round_opens_only_selected_records_in_a_large_inventory() {
            const SCOPES: usize = 331;
            let temporary = tempfile::tempdir().expect("large scope inventory");
            let data_root = temporary.path().join("store");
            for index in 0..SCOPES {
                let checkout = temporary.path().join(format!("checkout-{index}"));
                let scope = code_index_store_root(&data_root, &checkout);
                std::fs::create_dir_all(&scope).expect("scope directory");
                record_scope_root(&scope, &checkout).expect("root record");
            }
            let scopes = code_index_scope_directories(&data_root).expect("initial inventory");
            assert_eq!(scopes.len(), SCOPES);
            let mut observations = RecordOpenWatch::new(&scopes);
            let mut eager_opens = 0;
            let mut selected_opens = 0;
            for selected in &scopes {
                // Separate file watches distinguish every record in a pass.
                // Drain after every pass so adjacent rounds cannot coalesce
                // events or accumulate a quadratic inotify queue.
                assert_eq!(
                    code_index_scopes(&data_root).expect("eager census").len(),
                    SCOPES
                );
                let opens = observations.drain_opens();
                assert_eq!(opens, SCOPES);
                eager_opens += opens;

                assert_eq!(
                    code_index_scope_directories(&data_root).expect("fresh inventory"),
                    scopes
                );
                assert_eq!(
                    observations.drain_opens(),
                    0,
                    "the complete directory census must not reopen root records"
                );
                assert!(
                    read_code_index_scope(selected.clone())
                        .recorded_root
                        .is_some()
                );
                let opens = observations.drain_opens();
                assert_eq!(opens, 1);
                selected_opens += opens;
            }
            assert_eq!(eager_opens, SCOPES * SCOPES);
            assert_eq!(selected_opens, SCOPES);
        }
    }
}

/// The checkout a code-index scope's active generation was captured from:
/// the repository, worktree, and reference the code graph shard it publishes
/// into is derived from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveCodeScopeIdentityV1 {
    pub repository_id: tracedecay_domain::RepositoryId,
    pub worktree_id: tracedecay_domain::WorktreeId,
    pub reference: Option<tracedecay_domain::RefId>,
}

/// The active generation identity of every published code-index scope of the
/// project store at `data_root`. A scope that never published has no active
/// generation and contributes nothing.
///
/// Only the sealed manifest is authenticated, against the scope's pointer;
/// no segment is decoded. Any scope this build cannot prove (an unreadable
/// pointer or manifest, a generation the pointer does not name, a snapshot
/// without a worktree) fails the whole census, so a caller never mistakes an
/// unproven scope for an absent one.
pub fn active_code_scope_identities(
    data_root: &Path,
) -> Result<Vec<ActiveCodeScopeIdentityV1>, CodeGenerationRetentionErrorV1> {
    let mut identities = Vec::new();
    for scope_root in code_index_scope_directories(data_root)? {
        let Some((pointer, generation_path)) = super::read_active_generation(&scope_root)? else {
            continue;
        };
        let bytes = tracedecay_private_fs::framed_log::read_bounded(
            &generation_path,
            usize::try_from(tracedecay_code_index::production::MAX_SEALED_CODE_GENERATION_BYTES_V1)
                .unwrap_or(usize::MAX),
        )
        .map_err(storage)?
        .ok_or_else(|| {
            CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "active code generation '{}' is missing",
                generation_path.display()
            ))
        })?;
        let metadata =
            tracedecay_code_index::production::CodeIndexPublishedGenerationV1::partitioned_text_metadata(
                &bytes,
            )
            .map_err(|error| {
                CodeGenerationRetentionErrorV1::UnsafeState(format!(
                    "active code generation '{}' is unreadable: {error}",
                    generation_path.display()
                ))
            })?;
        if metadata.manifest().generation_id.as_str() != pointer.generation_id {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                "active code-generation pointer does not match its sealed generation".to_owned(),
            ));
        }
        let snapshot = metadata.snapshot();
        let worktree_id = snapshot.worktree.clone().ok_or_else(|| {
            CodeGenerationRetentionErrorV1::UnsafeState(
                "active code generation was captured without a worktree".to_owned(),
            )
        })?;
        identities.push(ActiveCodeScopeIdentityV1 {
            repository_id: snapshot.repository.clone(),
            worktree_id,
            reference: snapshot.reference.clone(),
        });
    }
    Ok(identities)
}

#[cfg(test)]
mod active_scope_identity_tests {
    use super::{
        CodeGenerationRetentionErrorV1, active_code_scope_identities, code_index_store_root,
    };

    /// A scope that never published owns no head, so it adds nothing to the
    /// census and proves nothing about other scopes.
    #[test]
    fn unpublished_scope_contributes_no_identity() {
        let temporary = tempfile::tempdir().expect("scope fixture");
        let data_root = temporary.path().join("store");
        let scope = code_index_store_root(&data_root, &temporary.path().join("checkout"));
        std::fs::create_dir_all(&scope).expect("scope directory");
        assert_eq!(
            active_code_scope_identities(&data_root).unwrap(),
            Vec::new()
        );
    }

    /// One scope whose active generation cannot be authenticated fails the
    /// whole census: an unproven scope must never read as absent, or its
    /// shard's head would look unreachable.
    #[test]
    fn unauthenticated_active_generation_fails_the_whole_census() {
        let temporary = tempfile::tempdir().expect("scope fixture");
        let data_root = temporary.path().join("store");
        let unpublished = code_index_store_root(&data_root, &temporary.path().join("idle"));
        std::fs::create_dir_all(&unpublished).expect("unpublished scope");
        let published = code_index_store_root(&data_root, &temporary.path().join("checkout"));
        crate::code_index_generations::fixture::write_generation_store_fixture(&published, 1);
        assert!(matches!(
            active_code_scope_identities(&data_root),
            Err(CodeGenerationRetentionErrorV1::UnsafeState(_))
        ));
    }
}
