//! Liveness-based retention for immutable code-index generations.
//!
//! The code-index store is derived, but a generation can still be live while
//! the active code pointer or a readable vector inventory names it. Collection
//! therefore uses conservative mark-and-sweep rather than refcounts: a missed
//! mark costs disk space, while a miscount could silently remove readable code
//! evidence. The mark set is the active generation named by the durable
//! publication pointer and every vector-readable source; nothing else is
//! retained beyond the pointer's byte-, time-, and count-bounded history.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use cap_fs_ext::DirExt;
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tracedecay_private_fs::capability_dir::{
    open_regular_nofollow, sync_directory as sync_capability_directory,
};
use tracedecay_private_fs::framed_log::{DirectorySyncPolicy, atomic_write};
// The census gates on the exact revision the publisher writes. A second copy of
// that number here let the writer be versioned to 3 while retention still
// demanded 1: every real sealed file was refused as "incompatible" and the store
// became uncollectable.
use tracedecay_code_index::production::SEALED_GENERATION_FORMAT_REVISION_V1;
use tracedecay_domain::canonical_text::encode_lowercase_hex;
/// Only the generation fixtures build tagged digests; production here works in
/// untagged hex, so importing this unconditionally is an unused-import error.
#[cfg(test)]
use tracedecay_domain::canonical_text::encode_tagged_lowercase_hex;
use tracedecay_domain::canonical_text::{is_lowercase_hex, sha256_hex};
use tracedecay_domain::{
    CodeGenerationId, ManifestDigest, UtcMicros, canonical_sha256, sha256_hex_suffix,
};

/// Temporary publication directories are protected by the shared project
/// segment lease. Only the exclusive segment sweep may reclaim abandoned ones.
pub const CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1: &str = ".code-index-preparation-";

mod file_quarantine;
#[cfg(any(test, feature = "test-helpers"))]
pub mod fixture;
mod generation_scan;
mod generation_transactions;
mod graph_replay_release;
mod journal;
mod locking;
mod receipt_store;
mod scope_quarantine;
mod scope_roots;
mod text_artifact_scan;
mod text_artifacts;
pub use graph_replay_release::{
    CodeGenerationGraphReplayReleasePageV1, CodeGenerationGraphReplayReleaseV1,
    code_generation_graph_replay_release_page, complete_code_generation_graph_replay_release,
};
pub use locking::{
    CodeGenerationStoreLockV1, acquire_code_generation_store_lock,
    acquire_generation_segments_publication_lock, try_acquire_code_generation_store_lock,
    try_acquire_code_generation_store_read_lock, wait_for_code_generation_store_release,
};
use locking::{
    acquire_code_generation_store_lock_checked, acquire_generation_segments_lock_checked,
};
#[cfg(all(any(test, feature = "test-helpers"), target_os = "linux"))]
pub use locking::{reset_store_lock_open_count, store_lock_open_count};
pub use scope_roots::{
    ActiveCodeScopeIdentityV1, CodeIndexScopeV1, RefusedCodeIndexScopeV1, SCOPE_ROOT_RECORD_FILE,
    ScopeRootAuthorityReceiptV1, ScopeRootLivenessProofV1, ScopeRootRetentionPlanV1,
    ScopeRootRetentionReceiptV1, ScopeRootRetentionReportV1, StrandedCodeIndexScopeV1,
    StrandedScopeRefusalV1, active_code_scope_identities, code_index_scope_directories,
    code_index_scope_store_root, code_index_scopes, code_index_store_root,
    execute_scope_root_retention, git_worktree_scope_root_inventory, insert_live_root_variants,
    plan_scope_root_retention, plan_scope_root_retention_with_liveness_proof,
    read_code_index_scope, record_scope_root, recover_scope_root_retention,
    resolve_live_code_index_roots, scope_root_liveness_proof,
};
pub use text_artifact_scan::CodeGenerationRetentionScanV1;
use text_artifact_scan::{TextArtifactPageProgressV1, TextArtifactPageV1};
pub use text_artifacts::{
    attach_verified_text_artifact_under_lock, find_shared_text_artifact,
    withdraw_verified_text_artifact_under_lock,
};

use generation_transactions::{
    GENERATION_RECEIPT_STORE, GENERATION_TRANSACTION_JOURNAL,
    acquire_graph_replay_pool_lock_checked, cleanup_committed_transaction,
    cleanup_committed_transaction_under_graph_replay_pool_lock,
    expose_staged_generations_under_graph_replay_pool_lock, open_file_sha256_hex_cancellable,
    path_still_names_open_file, regular_file_exists, rollback_staged_transaction,
    stage_collectable_generations, transaction_path,
};
#[cfg(test)]
use generation_transactions::{
    acquire_graph_replay_pool_lock, graph_replay_pool_acquire_observation,
    reset_graph_replay_pool_acquire_observation, transaction_stage_root,
    verify_existing_graph_replay_pool_entry,
};
use receipt_store::receipt_digest_file_component;
use scope_roots::is_code_index_scope_hash;
#[cfg(test)]
use scope_roots::{
    SCOPE_RECEIPT_STORE, SCOPE_TRANSACTION_JOURNAL, ScopeRootRetentionTransactionV1,
    build_scope_receipt, scope_receipt_digest, scope_receipt_path, scope_stage_root,
    scope_transaction_path, validate_scope_transaction,
};
use text_artifacts::{
    CommittedTextArtifactCleanupV1, TEXT_ARTIFACT_RECEIPT_STORE,
    execute_text_artifact_retention_under_store_lock,
    plan_collectable_text_artifacts_budgeted_page_cancellable,
    recover_pending_text_artifact_transaction_unlocked, text_artifact_transaction_path,
    total_text_artifact_bytes,
};
#[cfg(test)]
use text_artifacts::{
    TEXT_ARTIFACT_TRANSACTION_JOURNAL, build_text_artifact_receipt,
    plan_collectable_text_artifacts_budgeted_cancellable,
    plan_collectable_text_artifacts_cancellable, stage_collectable_text_artifacts,
};

use generation_scan::{read_generation_format_revision_from_file, read_generation_metadata};
#[cfg(test)]
use scope_quarantine::ScopeQuarantineAuthority;
use scope_quarantine::{directory_identity, open_optional_dir as open_optional_child_directory};

pub const MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1: usize = 32;
pub const MAX_DURABLE_GENERATION_INDEX_BYTES_V1: u64 = 8 * 1024 * 1024 * 1024;
pub const MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1: i64 = 7 * 24 * 60 * 60 * 1_000_000;
pub const MAX_DURABLE_PUBLICATION_POINTER_BYTES_V1: u64 = 512 * 1024;
pub const CODE_TEXT_ARTIFACTS_DIRECTORY_V1: &str = "code-text-artifacts-v1";
pub const CODE_TEXT_ARTIFACT_STAGING_DIRECTORY_V1: &str = "code-text-artifact-staging-v1";

/// How long a code-index scope root must have been untouched before it can be
/// classified as stranded and collected. A worktree can be unmounted, moved, or
/// temporarily unavailable; only a scope that has been quiet for this long is
/// treated as abandoned rather than idle.
pub const DEFAULT_STRANDED_SCOPE_MINIMUM_AGE_SECS: i64 = 7 * 24 * 60 * 60;

/// How long collection may poll a held graph-replay pool before deferring.
///
/// Publication hashes multi-GiB seals under this lock. Waiting that out
/// behind the daemon writer gate is the remaining TOCTOU after the outer
/// non-blocking probe: the executor must bound its own acquire instead of
/// falling back to a deadline-free blocking flock.
pub const GRAPH_REPLAY_POOL_ACQUIRE_BUDGET: Duration = Duration::from_millis(50);

/// Pause between non-blocking pool-lock probes while the acquire budget remains.
pub const GRAPH_REPLAY_POOL_ACQUIRE_POLL: Duration = Duration::from_millis(5);

const ACTIVE_POINTER_FILE: &str = "active-code-generation-v1.json";
const GENERATIONS_DIRECTORY: &str = "code-generations-v1";
const GENERATION_SEGMENTS_DIRECTORY: &str = "code-generation-segments-v1";
const RECEIPTS_DIRECTORY: &str = "code-generation-retention-receipts-v1";
const QUARANTINE_DIRECTORY: &str = ".code-generation-retention-quarantine-v1";
const STORE_LOCK_FILE: &str = ".code-generation-retention.lock";
/// Every receipt schema is this prefix plus a version number; a lower version
/// names a retired receipt shape.
const RECEIPT_SCHEMA_FAMILY: &str = "tracedecay.code-generation-retention-receipt.v";
const RECEIPT_SCHEMA: &str = "tracedecay.code-generation-retention-receipt.v2";
const TRANSACTION_FILE: &str = ".code-generation-retention-transaction-v1.json";
const TRANSACTION_SCHEMA: &str = "tracedecay.code-generation-retention-transaction.v1";
/// Write context for the durable index rewrite that precedes every unlink.
pub(crate) const RETENTION_POINTER_WRITE_CONTEXT: &str = "code-generation-retention-index-rewrite";
const TEXT_ARTIFACT_RECEIPTS_DIRECTORY: &str = "code-text-artifact-retention-receipts-v1";
const TEXT_ARTIFACT_QUARANTINE_DIRECTORY: &str = ".code-text-artifact-retention-quarantine-v1";
const TEXT_ARTIFACT_TRANSACTION_FILE: &str = ".code-text-artifact-retention-transaction-v1.json";
const TEXT_ARTIFACT_RECEIPT_SCHEMA: &str = "tracedecay.code-text-artifact-retention-receipt.v1";
const TEXT_ARTIFACT_TRANSACTION_SCHEMA: &str =
    "tracedecay.code-text-artifact-retention-transaction.v1";
const GRAPH_REPLAY_RELEASE_QUEUE_DIRECTORY: &str = "graph-replay-release-queue";
const GRAPH_REPLAY_RELEASE_SCHEMA: &str = "tracedecay.graph-replay-release.v1";

/// Scope-root reconciliation artifacts. They deliberately live in the *parent*
/// `code-index-v1/` directory rather than inside a scope: the scope directory is
/// what gets collected, so a receipt written inside it would vanish with the
/// evidence it certifies.
const SCOPE_RETENTION_LOCK_FILE: &str = ".code-index-scope-retention.lock";
const SCOPE_RETENTION_TRANSACTION_FILE: &str = ".code-index-scope-retention-transaction-v1.json";
const SCOPE_RETENTION_QUARANTINE_DIRECTORY: &str = ".code-index-scope-retention-quarantine-v1";
const SCOPE_RETENTION_RECEIPTS_DIRECTORY: &str = "code-index-scope-retention-receipts-v1";
const SCOPE_RETENTION_RECEIPT_SCHEMA: &str = "tracedecay.code-index-scope-retention-receipt.v2";
const SCOPE_RETENTION_TRANSACTION_SCHEMA: &str =
    "tracedecay.code-index-scope-retention-transaction.v2";
const SCOPE_ROOT_LIVENESS_PROOF_SCHEMA: &str = "tracedecay.code-index-scope-liveness-proof.v2";
const MAX_SCOPE_TRANSACTION_BYTES: u64 = 4 * 1024 * 1024;

const MAX_GENERATION_METADATA_PREFIX_BYTES: usize = 16 * 1024 * 1024;
const MAX_TRANSACTION_BYTES: u64 = 1024 * 1024;
pub const MAX_CODE_GENERATION_RETENTION_BATCH_V1: usize = 32;
/// One maintenance pass removes at most this many derived text-artifact files.
///
/// The bounded durable index can protect at most 32 completed artifacts and
/// the active generation can own one resumable staging file. The inventory
/// reads that fixed liveness window plus one removal page. Daemon maintenance
/// retains directory progress across ticks; preserved files do not bound how
/// far a later page may reach.
const MAX_CODE_TEXT_ARTIFACT_RETENTION_BATCH_V1: usize = 32;
const MAX_CODE_TEXT_ARTIFACT_INVENTORY_ENTRIES_V1: usize =
    MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1 + 1 + MAX_CODE_TEXT_ARTIFACT_RETENTION_BATCH_V1;

#[derive(Deserialize)]
struct SealedGenerationManifestMetadataV1 {
    generation_id: CodeGenerationId,
    seal: SealedGenerationSealMetadataV1,
}

#[derive(Deserialize)]
struct SealedGenerationSealMetadataV1 {
    sealed_at: UtcMicros,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DurableSealedCodeGenerationIdentityV1 {
    pub locator: String,
    pub digest: ManifestDigest,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DurableCodeTextArtifactDescriptorV1 {
    pub generation_id: CodeGenerationId,
    pub artifact_file: String,
    pub artifact_digest: ManifestDigest,
    pub artifact_size_bytes: u64,
    /// The key of the content the artifact was built from, which lets a
    /// sibling worktree sealing the same content adopt the artifact instead
    /// of rebuilding it.
    pub content_key: ManifestDigest,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DurableGenerationCardinalityV1 {
    pub file_count: u64,
    pub chunk_count: u64,
    pub symbol_count: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DurableGenerationIndexEntryV1 {
    pub generation_id: String,
    pub snapshot_content_identity: String,
    pub sealed_at_micros: i64,
    pub size_bytes: u64,
    pub segment_bytes: u64,
    pub generation_file: String,
    pub state_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_reference: Option<String>,
    pub source_revision: Option<String>,
    pub source_tree: Option<String>,
    pub cardinality: DurableGenerationCardinalityV1,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_artifact: Option<DurableCodeTextArtifactDescriptorV1>,
}

/// Apply the durable exact-generation history bounds in canonical oldest-first
/// order. The active generation is never evicted; every other generation,
/// including dirty snapshots without Git evidence, is subject to the same TTL,
/// byte, and count limits.
pub fn retain_bounded_generation_index(
    entries: &mut Vec<DurableGenerationIndexEntryV1>,
    active_generation_id: &str,
) -> usize {
    retain_bounded_generation_index_with_text_head(entries, active_generation_id, None)
}

/// Apply durable history bounds while preserving both independently published
/// heads. A newer sealed generation may become active before its text artifact
/// is rebuilt, so the generation named by the incumbent text head remains live
/// until that head advances.
pub fn retain_bounded_generation_index_with_text_head(
    entries: &mut Vec<DurableGenerationIndexEntryV1>,
    active_generation_id: &str,
    active_text_head_generation_id: Option<&str>,
) -> usize {
    retain_bounded_generation_index_accounted(
        entries,
        active_generation_id,
        active_text_head_generation_id,
    )
    .removed
}

/// Receipt of one bounded-history sweep: how many entries it evicted and how
/// many entry visits its byte accounting performed. The visit count is the
/// falsifiable cost contract, after the canonical sort it is linear in the
/// entry count, never proportional to entries × evictions.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct GenerationIndexRetentionSweepV1 {
    pub(crate) removed: usize,
    pub(crate) accounting_visits: usize,
}

/// The retention rule as one selection pass over canonical oldest-first
/// entries.
///
/// Evictions come off the oldest removable entry first until the count and
/// byte bounds both hold, so the survivors are always the protected entries
/// (active generation and active text head) plus the newest removable suffix.
/// Rather than recomputing the whole vector's bytes after every eviction, this
/// accumulates the byte total of each candidate suffix once, newest to oldest,
/// with shared text artifacts counted the first time they are seen, exactly
/// the deduped saturating total the whole-vector recomputation produced, and
/// then compacts the vector once.
pub(crate) fn retain_bounded_generation_index_accounted(
    entries: &mut Vec<DurableGenerationIndexEntryV1>,
    active_generation_id: &str,
    active_text_head_generation_id: Option<&str>,
) -> GenerationIndexRetentionSweepV1 {
    entries.sort_by(|left, right| {
        (left.sealed_at_micros, left.generation_id.as_str())
            .cmp(&(right.sealed_at_micros, right.generation_id.as_str()))
    });
    let original_len = entries.len();
    let active_sealed_at = entries
        .iter()
        .find(|entry| entry.generation_id == active_generation_id)
        .map_or(i64::MIN, |entry| entry.sealed_at_micros);
    let oldest_retained =
        active_sealed_at.saturating_sub(MAX_DURABLE_GENERATION_INDEX_TTL_MICROS_V1);
    let is_protected = |entry: &DurableGenerationIndexEntryV1| {
        entry.generation_id == active_generation_id
            || active_text_head_generation_id == Some(entry.generation_id.as_str())
    };
    entries.retain(|entry| is_protected(entry) || entry.sealed_at_micros >= oldest_retained);

    let mut protected_count = 0usize;
    let mut removable = Vec::new();
    let (suffix_bytes, accounting_visits) = {
        let mut accounting = GenerationIndexByteAccountingV1::default();
        let mut protected_bytes = 0_u64;
        for (index, entry) in entries.iter().enumerate() {
            if is_protected(entry) {
                protected_count += 1;
                protected_bytes = accounting.add(entry, protected_bytes);
            } else {
                removable.push(index);
            }
        }
        // `suffix_bytes[i]` is the deduped byte total of the protected entries
        // plus the removable entries from removable ordinal `i` onward, the
        // exact set that survives once the `i` oldest removable entries are
        // evicted.
        let mut suffix_bytes = vec![protected_bytes; removable.len() + 1];
        for ordinal in (0..removable.len()).rev() {
            suffix_bytes[ordinal] =
                accounting.add(&entries[removable[ordinal]], suffix_bytes[ordinal + 1]);
        }
        (suffix_bytes, accounting.visits)
    };
    let evicted_removables = (0..=removable.len())
        .find(|&evicted| {
            protected_count + (removable.len() - evicted) <= MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1
                && suffix_bytes[evicted] <= MAX_DURABLE_GENERATION_INDEX_BYTES_V1
        })
        .unwrap_or(removable.len());
    if evicted_removables > 0 {
        let first_survivor = removable
            .get(evicted_removables)
            .copied()
            .unwrap_or(entries.len());
        let mut index = 0usize;
        entries.retain(|entry| {
            let survives = is_protected(entry) || index >= first_survivor;
            index += 1;
            survives
        });
    }
    GenerationIndexRetentionSweepV1 {
        removed: original_len.saturating_sub(entries.len()),
        accounting_visits,
    }
}

/// Running deduped byte accounting for one retention sweep: every entry
/// contributes its generation and segment bytes, and a text artifact file
/// contributes its bytes the first time any entry names it.
#[derive(Default)]
struct GenerationIndexByteAccountingV1<'entries> {
    visits: usize,
    artifacts_seen: BTreeSet<&'entries str>,
}

impl<'entries> GenerationIndexByteAccountingV1<'entries> {
    fn add(&mut self, entry: &'entries DurableGenerationIndexEntryV1, total: u64) -> u64 {
        self.visits += 1;
        let total = total
            .saturating_add(entry.size_bytes)
            .saturating_add(entry.segment_bytes);
        match entry.text_artifact.as_ref() {
            Some(artifact) if self.artifacts_seen.insert(artifact.artifact_file.as_str()) => {
                total.saturating_add(artifact.artifact_size_bytes)
            }
            _ => total,
        }
    }
}

pub fn durable_generation_index_digest(
    entries: &[DurableGenerationIndexEntryV1],
    truncated: bool,
) -> Result<String, CodeGenerationRetentionErrorV1> {
    canonical_sha256(&(entries, truncated))
        .map(|digest| digest.as_str().to_owned())
        .map_err(|error| CodeGenerationRetentionErrorV1::UnsafeState(error.to_string()))
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DurablePublicationPointerV1 {
    pub generation_id: String,
    pub snapshot_content_identity: String,
    pub publication_digest: String,
    pub sealed_at_micros: i64,
    pub generation_file: String,
    pub state_digest: String,
    pub generation_index: Vec<DurableGenerationIndexEntryV1>,
    pub generation_index_truncated: bool,
    pub generation_index_digest: String,
}

#[derive(Debug, Error)]
pub enum CodeGenerationRetentionErrorV1 {
    #[error("code-generation retention storage failure: {0}")]
    Storage(String),
    #[error("code-generation retention refused unsafe state: {0}")]
    UnsafeState(String),
    #[error("code-generation retention conflict: {0}")]
    Conflict(String),
    #[error("code-generation retention cancelled")]
    Cancelled,
    #[error("code-generation retention entry budget exceeded")]
    EntryBudgetExceeded,
    #[error("code-generation retention deferred: graph replay pool is busy")]
    GraphReplayPoolBusy,
    #[error("code-generation retention deferred: generation store is busy")]
    GenerationStoreBusy,
    /// Another owner's live handle refused a quarantine rename or unlink;
    /// nothing was deleted and the durable journal retries it.
    #[error("code-generation retention deferred: {0}")]
    TargetHeld(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeGenerationRetentionModeV1 {
    DryRun,
    Apply,
}

/// How a retention attempt admits itself to an exclusive generation-store
/// lock.
///
/// `TryOnce` is the cheap census shape: a store somebody else holds is
/// reported as busy at once. `WaitUntil` is the maintenance shape: a busy
/// store is waited for until the caller's bounded deadline, so steady
/// publication pressure cannot starve collection forever. Both observe
/// cancellation between probes and never block in the kernel past the
/// deadline.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoreLockAdmissionV1 {
    TryOnce,
    WaitUntil(Instant),
}

impl StoreLockAdmissionV1 {
    fn acquire(
        self,
        store_root: &Path,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Result<CodeGenerationStoreLockV1, CodeGenerationRetentionErrorV1> {
        match self {
            Self::TryOnce => try_acquire_code_generation_store_lock(store_root)?
                .ok_or(CodeGenerationRetentionErrorV1::GenerationStoreBusy),
            Self::WaitUntil(deadline) => {
                acquire_code_generation_store_lock_checked(store_root, deadline, is_cancelled)
            }
        }
    }
}

/// How hard a census proves that a sealed generation file still matches the
/// content digest encoded in its name.
///
/// A single generation is routinely ~1 GiB, so [`Self::Full`] costs a whole-file
/// SHA-256 per generation. That is correct, and mandatory, before unlinking
/// anything, but it is far too expensive for an observability read, which is why
/// every byte-budget gate in front of Doctor and the storage report used to fail
/// closed on real profiles and report nothing at all. [`Self::MetadataOnly`]
/// reads the bounded manifest prefix plus `stat`, and takes the content digest
/// from the file name instead of recomputing it. It answers "how many superseded
/// generations, how many bytes, which are collectable" exactly; it does not
/// prove file integrity, so it can never authorize a deletion.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GenerationDigestVerificationV1 {
    /// Hash every byte of every generation and prove it matches its file name.
    Full,
    /// Read only the bounded metadata prefix; trust the name for the digest.
    MetadataOnly,
}

/// What a census learned about content-addressed generation segments.
///
/// Marking live segments means streaming every retained manifest end to end,
/// the same multi-gigabyte read [`GenerationDigestVerificationV1::MetadataOnly`]
/// exists to avoid, and one that fails closed when a manifest no longer matches
/// its content-addressed file name. A metadata-only census therefore refuses to
/// guess: it reports [`Self::NoneFound`] when the directory is absent or its
/// one-entry observation proves it empty, and [`Self::Unknown`] for any observed
/// entry without classifying its name. `Unknown` counts as collectable work so
/// the segment sweep is still reached, never skipped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GenerationSegmentCensusV1 {
    /// The mark-and-sweep proved no unreferenced segment exists, or the segment
    /// directory is absent or empty.
    NoneFound,
    /// The mark-and-sweep found at least one unreferenced segment.
    Present,
    /// The segment directory contains at least one unclassified entry. Only a
    /// full-verification census resolves whether it is collectable segment work.
    Unknown,
}

impl GenerationSegmentCensusV1 {
    /// Whether a retention pass still has segment work to reach.
    #[must_use]
    pub const fn may_have_collectable_segments(self) -> bool {
        matches!(self, Self::Present | Self::Unknown)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeGenerationRetentionGenerationV1 {
    pub generation_id: CodeGenerationId,
    pub generation_file: String,
    pub sealed_at_micros: i64,
    pub size_bytes: u64,
}

/// One derived text-artifact path collected by the retention transaction.
///
/// These are filesystem names below `code-text-artifacts-v1/`, never caller
/// supplied paths. A receipt retains the exact candidate kind and byte size so
/// recovery can roll back a staged unlink without widening the namespace.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CodeTextArtifactRetentionKindV1 {
    Completed,
    Staging,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeTextArtifactRetentionCandidateV1 {
    artifact_file: String,
    kind: CodeTextArtifactRetentionKindV1,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeGenerationRetentionPlanV1 {
    /// `None` plans an unpublished store: sealed files exist but no active
    /// publication pointer was ever written. The sealer holds the store lock
    /// across the sealed-file write and the pointer write, so under that same
    /// lock this state is crash debris from an interrupted publish, never a
    /// mid-flight seal.
    pub active_generation_id: Option<CodeGenerationId>,
    pub vector_readable_sources: BTreeSet<CodeGenerationId>,
    pub superseded_generations: Vec<CodeGenerationRetentionGenerationV1>,
    pub collectable_generations: Vec<CodeGenerationRetentionGenerationV1>,
    /// Derived text-artifact debris selected from one bounded canonical
    /// inventory. Descriptor-referenced and still-in-progress staging files
    /// are deliberately absent.
    collectable_text_artifacts: Vec<CodeTextArtifactRetentionCandidateV1>,
    /// Whether a fully content-addressed segment exists outside every retained
    /// generation manifest (and, when configured, the graph replay pool).
    /// This is a mark-phase wake signal only: execution recomputes the exact
    /// live set under the canonical store lock before unlinking anything.
    collectable_generation_segments: GenerationSegmentCensusV1,
    /// Unique bytes seen in the bounded text-artifact inventory: durable
    /// descriptor targets, the one resumable active staging file, and this
    /// pass's selected debris candidates. A descriptor shared by retained
    /// generations is counted once by its canonical artifact path.
    text_artifact_inventory_bytes: u64,
    /// The active generation already names a text artifact and its resumable
    /// staging file exists, so a successor build is in flight whose
    /// publication replaces that artifact and leaves it unreferenced.
    active_text_replacement_in_flight: bool,
    /// Enumeration progress only; current liveness and identity remain the
    /// sole deletion authority. The owner acknowledges this page after apply.
    text_artifact_page_progress: Option<TextArtifactPageProgressV1>,
    /// How thoroughly this plan proved generation integrity. Apply-mode
    /// execution refuses anything but [`GenerationDigestVerificationV1::Full`].
    pub verification: GenerationDigestVerificationV1,
    /// Present exactly when [`Self::active_generation_id`] is present; the
    /// execute-time compare-and-swap re-reads the pointer under the store
    /// lock and requires this exact value (including "still absent").
    active_pointer: Option<DurablePublicationPointerV1>,
}

impl CodeGenerationRetentionPlanV1 {
    #[must_use]
    pub fn active_generation_file(&self) -> Option<&str> {
        self.active_pointer
            .as_ref()
            .map(|pointer| pointer.generation_file.as_str())
    }

    #[must_use]
    pub fn superseded_generation_bytes(&self) -> u64 {
        total_bytes(&self.superseded_generations)
    }

    #[must_use]
    pub fn collectable_generation_bytes(&self) -> u64 {
        total_bytes(&self.collectable_generations)
    }

    /// Unreferenced text artifacts this plan collects.
    #[must_use]
    pub fn collectable_text_artifact_count(&self) -> usize {
        self.collectable_text_artifacts.len()
    }

    #[must_use]
    pub fn collectable_text_artifact_bytes(&self) -> u64 {
        total_text_artifact_bytes(&self.collectable_text_artifacts)
    }

    #[must_use]
    pub fn has_collectable_work(&self) -> bool {
        !self.collectable_generations.is_empty()
            || !self.collectable_text_artifacts.is_empty()
            || self
                .collectable_generation_segments
                .may_have_collectable_segments()
    }

    /// Whether a retained directory scan still has entries to inspect,
    /// including a page containing only preserved files.
    #[must_use]
    pub fn has_pending_text_artifact_inventory(&self) -> bool {
        self.text_artifact_page_progress
            .as_ref()
            .is_some_and(|progress| {
                progress.page.more || progress.consumed < progress.page.entries.len()
            })
    }

    /// What this plan proved about unreferenced generation segments.
    #[must_use]
    pub const fn generation_segment_census(&self) -> GenerationSegmentCensusV1 {
        self.collectable_generation_segments
    }

    /// Whether superseded bytes are held live only by a holder that lets go
    /// without waking maintenance: a superseded generation named by
    /// `transient_pins` (the serving and text slots, which move when the
    /// successor seats), or an in-flight replacement of the active
    /// generation's text artifact. Maintenance keeps its short cadence while
    /// this holds so the release is collected when it happens rather than at
    /// the next full interval.
    #[must_use]
    pub fn awaits_transient_release(&self, transient_pins: &BTreeSet<CodeGenerationId>) -> bool {
        self.active_text_replacement_in_flight
            || self
                .superseded_generations
                .iter()
                .any(|generation| transient_pins.contains(&generation.generation_id))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeGenerationRetentionReceiptV1 {
    pub schema: String,
    pub receipt_digest: String,
    /// `None` records an unpublished-store sweep (crash debris collected from
    /// a store whose pointer was never written).
    pub active_generation_id: Option<CodeGenerationId>,
    pub vector_readable_sources: BTreeSet<CodeGenerationId>,
    pub deleted_generations: Vec<CodeGenerationRetentionGenerationV1>,
    pub reclaimed_bytes: u64,
    pub completed_at_micros: i64,
}

/// Durable proof for a text-artifact-only sweep. It is intentionally separate
/// from generation deletion receipts: graph replay consumes only sealed
/// generation releases and must never mistake an artifact cleanup for one.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CodeTextArtifactRetentionReceiptV1 {
    schema: String,
    receipt_digest: String,
    /// Both are `None` exactly when the sweep ran against an unpublished
    /// store (no active pointer, so no durable index digest exists).
    active_generation_id: Option<CodeGenerationId>,
    active_generation_index_digest: Option<String>,
    deleted_artifacts: Vec<CodeTextArtifactRetentionCandidateV1>,
    inventory_bytes_before_collection: u64,
    pub reclaimed_bytes: u64,
    completed_at_micros: i64,
}

#[derive(Serialize)]
struct CodeGenerationRetentionReceiptMaterialV1<'a> {
    schema: &'static str,
    active_generation_id: Option<&'a CodeGenerationId>,
    vector_readable_sources: &'a BTreeSet<CodeGenerationId>,
    deleted_generations: &'a [CodeGenerationRetentionGenerationV1],
    reclaimed_bytes: u64,
    completed_at_micros: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct CodeGenerationRetentionTransactionV1 {
    schema: String,
    /// `None` journals an unpublished-store sweep; recovery re-proves the
    /// pointer is still absent before completing or rolling back.
    active_pointer: Option<DurablePublicationPointerV1>,
    receipt: CodeGenerationRetentionReceiptV1,
}

impl CodeGenerationRetentionTransactionV1 {
    /// The pointer this unit publishes before it unlinks anything: the same
    /// active generation with every collected id dropped from the durable
    /// `generation_index`. `None` means the index named none of the collected
    /// generations, so the pointer is untouched by this unit.
    ///
    /// Derived rather than journaled. The inputs -- the pre-collection pointer
    /// and the exact deleted set -- are already in the journal, and a second
    /// durable pointer copy would push the transaction past
    /// [`MAX_TRANSACTION_BYTES`] on a store whose pointer is near its own
    /// bound. Both states this unit can be observed in are therefore
    /// reconstructible from one journal, which is what makes the unlink
    /// recoverable in either direction.
    fn rewritten_pointer(
        &self,
    ) -> Result<Option<DurablePublicationPointerV1>, CodeGenerationRetentionErrorV1> {
        match self.active_pointer.as_ref() {
            Some(pointer) => {
                pointer_without_collected_generations(pointer, &self.receipt.deleted_generations)
            }
            None => Ok(None),
        }
    }

    /// The pointer the store must carry once the rewrite is durable.
    fn committed_pointer(
        &self,
    ) -> Result<Option<DurablePublicationPointerV1>, CodeGenerationRetentionErrorV1> {
        Ok(self
            .rewritten_pointer()?
            .or_else(|| self.active_pointer.clone()))
    }
}

#[derive(Serialize)]
struct CodeTextArtifactRetentionReceiptMaterialV1<'a> {
    schema: &'static str,
    active_generation_id: Option<&'a CodeGenerationId>,
    active_generation_index_digest: Option<&'a str>,
    deleted_artifacts: &'a [CodeTextArtifactRetentionCandidateV1],
    inventory_bytes_before_collection: u64,
    reclaimed_bytes: u64,
    completed_at_micros: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct CodeTextArtifactRetentionTransactionV1 {
    schema: String,
    /// `None` journals an unpublished-store sweep; recovery re-proves the
    /// pointer is still absent before completing or rolling back.
    active_pointer: Option<DurablePublicationPointerV1>,
    receipt: CodeTextArtifactRetentionReceiptV1,
}

#[derive(Debug)]
struct CodeTextArtifactRetentionInventoryV1 {
    scanned_entries: usize,
    candidates: Vec<CodeTextArtifactRetentionCandidateV1>,
    unique_bytes: u64,
    active_text_replacement_in_flight: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeGenerationRetentionReportV1 {
    pub plan: CodeGenerationRetentionPlanV1,
    pub deleted_generations: Vec<CodeGenerationRetentionGenerationV1>,
    pub receipt: Option<CodeGenerationRetentionReceiptV1>,
    pub deleted_text_artifacts: Vec<CodeTextArtifactRetentionCandidateV1>,
    /// Completed artifacts a concurrent publish relivened after the mark
    /// phase. They were quarantined and restored, never unlinked.
    pub restored_live_text_artifacts: Vec<String>,
    pub text_artifact_receipt: Option<CodeTextArtifactRetentionReceiptV1>,
    pub generation_segment_batch_exhausted: bool,
}

#[must_use]
pub fn scoped_code_index_store_root(store_root: &Path, canonical_project_root: &Path) -> PathBuf {
    store_root.join(code_index_scope_hash(canonical_project_root))
}

/// The directory that owns a store's content-addressed generation segments.
///
/// A store root named by its scope hash is one worktree's scope inside a
/// project's `code-index-v1/`, and its segments live beside every other scope
/// of that project, so worktrees that seal identical files store them once.
/// Any other store root is a project directory of its own. Writers, readers,
/// and the sweep resolve segments only through this.
#[must_use]
pub fn code_generation_segments_root(store_root: &Path) -> PathBuf {
    generation_segment_project_root(store_root).join(GENERATION_SEGMENTS_DIRECTORY)
}

fn generation_segment_project_root(store_root: &Path) -> &Path {
    match (
        store_root.file_name().and_then(|name| name.to_str()),
        store_root.parent(),
    ) {
        (Some(name), Some(project_root))
            if is_code_index_scope_hash(name) && !project_root.as_os_str().is_empty() =>
        {
            project_root
        }
        _ => store_root,
    }
}

/// Whether `store_root` shares its project's segments with sibling scopes.
fn shares_project_generation_segments(store_root: &Path) -> bool {
    generation_segment_project_root(store_root) != store_root
}

/// The directory that owns a store's completed, content-addressed text
/// artifacts: the project's, beside its shared generation segments, so
/// worktrees that seal identical trees store one artifact. Retention marks
/// every scope's descriptors before collecting one.
#[must_use]
pub fn code_text_artifacts_root(store_root: &Path) -> PathBuf {
    generation_segment_project_root(store_root).join(CODE_TEXT_ARTIFACTS_DIRECTORY_V1)
}

/// The directory that owns one scope's resumable text-artifact staging.
/// Staging is named by the scope's sealed generation, so it stays with the
/// scope that builds it.
#[must_use]
pub fn code_text_artifact_staging_root(store_root: &Path) -> PathBuf {
    store_root.join(CODE_TEXT_ARTIFACT_STAGING_DIRECTORY_V1)
}

pub fn code_text_artifact_path(
    store_root: &Path,
    descriptor: &DurableCodeTextArtifactDescriptorV1,
) -> Result<PathBuf, CodeGenerationRetentionErrorV1> {
    validate_text_artifact_descriptor(descriptor)?;
    Ok(code_text_artifacts_root(store_root).join(&descriptor.artifact_file))
}

/// The directory name `code-index-v1/` uses for one canonical project root.
///
/// Scope-root reconciliation compares directory names against this exact
/// derivation, so it must never diverge from
/// [`scoped_code_index_store_root`], a divergence would classify a live scope
/// as stranded.
#[must_use]
pub fn code_index_scope_hash(canonical_project_root: &Path) -> String {
    sha256_hex(canonical_project_root.to_string_lossy().as_bytes())
}

/// Plan retention with full digest verification. This is the only planner a
/// collection may be built from.
pub fn plan_code_generation_retention(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
) -> Result<CodeGenerationRetentionPlanV1, CodeGenerationRetentionErrorV1> {
    plan_code_generation_retention_with_verification(
        store_root,
        vector_readable_sources,
        GenerationDigestVerificationV1::Full,
    )
}

/// The same exact liveness census at a caller-chosen verification cost.
///
/// Observability callers pass [`GenerationDigestVerificationV1::MetadataOnly`]:
/// the counts, byte totals, and collectable set are identical, but no
/// multi-gigabyte file is re-hashed to produce them.
pub fn plan_code_generation_retention_with_verification(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    verification: GenerationDigestVerificationV1,
) -> Result<CodeGenerationRetentionPlanV1, CodeGenerationRetentionErrorV1> {
    plan_code_generation_retention_with_verification_cancellable(
        store_root,
        vector_readable_sources,
        verification,
        None,
        &|| false,
    )
}

/// A store directory that does not exist yet has nothing to collect. The
/// sealer creates that directory on open; until then the census is the same
/// unpublished plan an empty directory with no pointer produces.
fn unpublished_store_plan(
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
) -> CodeGenerationRetentionPlanV1 {
    CodeGenerationRetentionPlanV1 {
        active_generation_id: None,
        vector_readable_sources: vector_readable_sources.clone(),
        superseded_generations: Vec::new(),
        collectable_generations: Vec::new(),
        collectable_text_artifacts: Vec::new(),
        collectable_generation_segments: GenerationSegmentCensusV1::NoneFound,
        text_artifact_inventory_bytes: 0,
        active_text_replacement_in_flight: false,
        text_artifact_page_progress: None,
        verification: GenerationDigestVerificationV1::Full,
        active_pointer: None,
    }
}

/// Recover any bounded prior apply, then build the next fully verified
/// collection batch while preserving the caller's cancellation authority.
///
/// The batch is every collectable generation up to
/// [`MAX_CODE_GENERATION_RETENTION_BATCH_V1`], oldest first. One full digest
/// verification covers the whole store whatever the batch size, and the
/// executor journals the batch as one transaction whose recovery restores or
/// finishes every member, so a backlog drains in batch-count passes instead
/// of paying a full verification per generation.
///
/// Full verification checks `is_cancelled` between bounded read chunks, so
/// shutdown never waits for every byte in a multi-GiB store.
#[tracing::instrument(name = "usecases.retention.prepare", level = "trace", skip_all)]
pub fn prepare_next_code_generation_retention_cancellable(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    is_cancelled: &dyn Fn() -> bool,
    graph_replay_pool_root: Option<&Path>,
) -> Result<CodeGenerationRetentionPlanV1, CodeGenerationRetentionErrorV1> {
    prepare_next_code_generation_retention_page_cancellable(
        store_root,
        vector_readable_sources,
        is_cancelled,
        graph_replay_pool_root,
        None,
        StoreLockAdmissionV1::TryOnce,
    )
}

fn prepare_next_code_generation_retention_page_cancellable(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    is_cancelled: &dyn Fn() -> bool,
    graph_replay_pool_root: Option<&Path>,
    text_page: Option<&Arc<TextArtifactPageV1>>,
    admission: StoreLockAdmissionV1,
) -> Result<CodeGenerationRetentionPlanV1, CodeGenerationRetentionErrorV1> {
    if is_cancelled() {
        return Err(CodeGenerationRetentionErrorV1::Cancelled);
    }
    // The serving seat can name a generation before the scoped store
    // directory exists. Cold open creates it inside the worker, so a waiter
    // that only saw `latest_generation_id` plans against a path canonicalize
    // reports as `Storage(NotFound)`. That is an unpublished store, the same
    // typed state as a directory with no pointer. It is not
    // `GenerationStoreBusy` either. An absent root has no publisher to wait
    // for and stays absent until the project is first indexed, while the only
    // production caller turns that deferral into a failed maintenance tick on
    // the short retry delay, so a never-indexed project would report degraded
    // on every tick forever. The enumerate-then-open sites below keep the
    // deferral, where `read_dir` already proved the name existed.
    match std::fs::metadata(store_root) {
        Ok(metadata) if metadata.is_dir() => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(unpublished_store_plan(vector_readable_sources));
        }
        Ok(_) => {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "code-generation store '{}' is not a directory",
                store_root.display()
            )));
        }
        Err(error) => return Err(storage(error)),
    }
    recover_code_generation_retention_cancellable(
        store_root,
        vector_readable_sources,
        graph_replay_pool_root,
        admission,
        is_cancelled,
    )?;
    // Most maintenance ticks have no collectable work. Inventory those ticks
    // from bounded manifest metadata first, and pay the full digest cost only
    // when this exact census found bytes that may be unlinked. The executor
    // still refuses metadata-only plans, so no deletion can cross this gate
    // without the canonical full verification below.
    let mut census_remaining_entries = usize::MAX;
    let mut census = plan_code_generation_retention_page_cancellable(
        store_root,
        vector_readable_sources,
        GenerationDigestVerificationV1::MetadataOnly,
        graph_replay_pool_root,
        &mut census_remaining_entries,
        is_cancelled,
        text_page,
    )?;
    // The bounded census leaves segments typed unknown rather than paying the
    // mark phase. Resolve exactly that question with the sweep alone: a store
    // whose only possible work is segments must still reach them, and running
    // a whole full-digest plan to find out would cost a second pass over every
    // sealed byte on every quiet maintenance tick.
    if census.collectable_generations.is_empty()
        && census.collectable_text_artifacts.is_empty()
        && census.collectable_generation_segments == GenerationSegmentCensusV1::Unknown
    {
        census.collectable_generation_segments = if has_unreferenced_generation_segments(
            store_root,
            graph_replay_pool_root,
            is_cancelled,
        )? {
            GenerationSegmentCensusV1::Present
        } else {
            GenerationSegmentCensusV1::NoneFound
        };
    }
    if !census.has_collectable_work() {
        return Ok(census);
    }
    let mut plan_remaining_entries = usize::MAX;
    plan_code_generation_retention_page_cancellable(
        store_root,
        vector_readable_sources,
        GenerationDigestVerificationV1::Full,
        graph_replay_pool_root,
        &mut plan_remaining_entries,
        is_cancelled,
        text_page,
    )
}

/// Build a read-only retention plan while observing the caller's cancellation
/// authority between directory entries and bounded digest reads.
pub fn plan_code_generation_retention_with_verification_cancellable(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    verification: GenerationDigestVerificationV1,
    graph_replay_pool_root: Option<&Path>,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CodeGenerationRetentionPlanV1, CodeGenerationRetentionErrorV1> {
    let mut remaining_entries = usize::MAX;
    plan_code_generation_retention_with_verification_budgeted_cancellable(
        store_root,
        vector_readable_sources,
        verification,
        graph_replay_pool_root,
        &mut remaining_entries,
        is_cancelled,
    )
}

/// Build a read-only retention plan while sharing an entry budget with the
/// caller's surrounding filesystem census.
#[tracing::instrument(name = "usecases.retention.plan", level = "trace", skip_all)]
pub fn plan_code_generation_retention_with_verification_budgeted_cancellable(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    verification: GenerationDigestVerificationV1,
    graph_replay_pool_root: Option<&Path>,
    remaining_entries: &mut usize,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CodeGenerationRetentionPlanV1, CodeGenerationRetentionErrorV1> {
    plan_code_generation_retention_page_cancellable(
        store_root,
        vector_readable_sources,
        verification,
        graph_replay_pool_root,
        remaining_entries,
        is_cancelled,
        None,
    )
}

fn plan_code_generation_retention_page_cancellable(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    verification: GenerationDigestVerificationV1,
    graph_replay_pool_root: Option<&Path>,
    remaining_entries: &mut usize,
    is_cancelled: &dyn Fn() -> bool,
    text_page: Option<&Arc<TextArtifactPageV1>>,
) -> Result<CodeGenerationRetentionPlanV1, CodeGenerationRetentionErrorV1> {
    if is_cancelled() {
        return Err(CodeGenerationRetentionErrorV1::Cancelled);
    }
    if transaction_path(store_root).exists() || text_artifact_transaction_path(store_root).exists()
    {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "code-generation retention recovery is pending".to_owned(),
        ));
    }
    // An absent pointer is a typed unpublished store, not an error: the
    // sealer writes the sealed file and the pointer under one store-lock
    // hold, so a store with sealed bytes and no pointer is crash debris from
    // an interrupted publish and everything in it is collectable (modulo
    // vector pins, which are re-proven below like any other plan).
    let active_pointer = read_optional_active_pointer(store_root)?;
    let active_generation_id = active_pointer
        .as_ref()
        .map(|pointer| {
            validate_generation_file(&pointer.generation_file)?;
            validate_durable_generation_index(pointer)?;
            CodeGenerationId::new(pointer.generation_id.clone())
                .map_err(|error| CodeGenerationRetentionErrorV1::UnsafeState(error.to_string()))
        })
        .transpose()?;
    let generations_root = store_root.join(GENERATIONS_DIRECTORY);
    let entries = match std::fs::read_dir(&generations_root) {
        Ok(entries) => Some(entries),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && active_pointer.is_none() => {
            None
        }
        // A pointer is only durable once its generation directory is, so a
        // live pointer over an absent directory is loss, not a publisher
        // race, and must stay loud.
        Err(error) => return Err(storage(error)),
    };
    let mut generations = BTreeMap::new();
    let mut active_state_digest = None;

    for entry in entries.into_iter().flatten() {
        if is_cancelled() {
            return Err(CodeGenerationRetentionErrorV1::Cancelled);
        }
        if *remaining_entries == 0 {
            return Err(CodeGenerationRetentionErrorV1::EntryBudgetExceeded);
        }
        *remaining_entries -= 1;
        let entry = entry.map_err(storage)?;
        let path = entry.path();
        let Some(file_name) = generation_file_name(&path) else {
            continue;
        };
        let (format_revision, manifest, raw_state_digest, size_bytes) =
            read_generation_metadata(&path, verification, is_cancelled)?;
        let expected_file = format!(
            "generation-{}.json",
            sha256_hex_suffix(&raw_state_digest).unwrap_or(&raw_state_digest)
        );
        if file_name != expected_file {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "generation file '{}' does not match its content digest",
                path.display()
            )));
        }
        // Retention plans a file's lifetime from its identity and size, not
        // from a decoded graph, so a revision the readers have retired is
        // ordinary collectable history, the daemon rebuilds past it, and
        // refusing the whole plan here would leave a store that holds one
        // permanently uncollectable. Only a revision from a newer build is
        // unsafe: those bytes were written by a writer this one cannot
        // reason about, so it must not plan their removal.
        if format_revision > SEALED_GENERATION_FORMAT_REVISION_V1 {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "generation file '{}' has a newer format revision",
                path.display()
            )));
        }
        let generation_id = manifest.generation_id;
        let metadata = CodeGenerationRetentionGenerationV1 {
            generation_id: generation_id.clone(),
            generation_file: file_name.clone(),
            sealed_at_micros: manifest.seal.sealed_at.0,
            size_bytes,
        };
        if generations
            .insert(generation_id.clone(), metadata)
            .is_some()
        {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "generation identity '{}' appears in more than one sealed file",
                generation_id.as_str()
            )));
        }
        if let Some(pointer) = active_pointer.as_ref()
            && file_name == pointer.generation_file
        {
            active_state_digest = Some(raw_state_digest);
            if Some(&generation_id) != active_generation_id.as_ref() {
                return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                    "active pointer generation id does not match its sealed file".to_owned(),
                ));
            }
        }
    }

    if let Some(pointer) = active_pointer.as_ref() {
        if active_state_digest.as_deref() != Some(pointer.state_digest.as_str()) {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                "active generation file is missing or does not match the pointer digest".to_owned(),
            ));
        }
        // Referential integrity of the pointer's own history, not a liveness
        // mark: every entry must still name a present sealed file of the
        // recorded size, because the executor rewrites this index durably
        // before it unlinks anything.
        let pointer_generations = pointer
            .generation_index
            .iter()
            .map(|entry| {
                CodeGenerationId::new(entry.generation_id.clone())
                    .map_err(|error| CodeGenerationRetentionErrorV1::UnsafeState(error.to_string()))
            })
            .collect::<Result<BTreeSet<_>, _>>()?;
        let missing_pointer_generations = pointer_generations
            .iter()
            .filter(|generation| !generations.contains_key(*generation))
            .map(CodeGenerationId::as_str)
            .collect::<Vec<_>>();
        if !missing_pointer_generations.is_empty() {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "publication-pointer generations are missing: {}",
                missing_pointer_generations.join(", ")
            )));
        }
        for entry in &pointer.generation_index {
            let generation_id = CodeGenerationId::new(entry.generation_id.clone())
                .map_err(|error| CodeGenerationRetentionErrorV1::UnsafeState(error.to_string()))?;
            let Some(generation) = generations.get(&generation_id) else {
                continue;
            };
            if generation.size_bytes != entry.size_bytes {
                return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                    "publication-pointer generation '{}' has a mismatched byte size",
                    generation_id.as_str()
                )));
            }
        }
    }
    let missing_sources = vector_readable_sources
        .iter()
        .filter(|source| !generations.contains_key(*source))
        .map(tracedecay_domain::CodeGenerationId::as_str)
        .collect::<Vec<_>>();
    if !missing_sources.is_empty() {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
            "vector-readable source generations are missing: {}",
            missing_sources.join(", ")
        )));
    }

    let mut superseded_generations = generations
        .into_values()
        .filter(|generation| Some(&generation.generation_id) != active_generation_id.as_ref())
        .collect::<Vec<_>>();
    superseded_generations.sort_by(|left, right| {
        right
            .sealed_at_micros
            .cmp(&left.sealed_at_micros)
            .then_with(|| right.generation_id.cmp(&left.generation_id))
            .then_with(|| right.generation_file.cmp(&left.generation_file))
    });

    // Mark before sweeping. An omitted mark retains a derived file and costs
    // space; unlike refcounting, no accounting drift can silently delete a live
    // generation. The active generation and the vector-readable sources are
    // exact liveness; no superseded generation is reserved for rollback.
    //
    // Membership of the durable `generation_index` is deliberately *not* a
    // mark. That index is the pointer's own bounded history
    // (`MAX_DURABLE_GENERATION_INDEX_ENTRIES_V1` entries / the TTL), so
    // marking every entry moved the real retention floor onto those bounds:
    // an instrumented run observed `collectable=[]` with four superseded
    // generations all held live purely by the index. The index is a reference
    // the executor *rewrites* -- it drops every collected id from the active
    // pointer durably before a single file is unlinked -- rather than a
    // liveness claim retention must obey.
    let mut marked = BTreeSet::new();
    marked.extend(vector_readable_sources.iter().cloned());
    marked.extend(active_generation_id.clone());
    // Sweep from the oldest end. `superseded_generations` is newest-first so
    // reports read most-recent-first, but the collection batch is the
    // opposite question: which bytes may go first.
    // Reading the batch in the newest-first order made every bounded unit
    // name the newest collectable generation, so the oldest sealed
    // generation was never in a plan and a store that publishes at least as
    // fast as maintenance collects never released its floor.
    let collectable_generations = superseded_generations
        .iter()
        .rev()
        .filter(|generation| !marked.contains(&generation.generation_id))
        .take(MAX_CODE_GENERATION_RETENTION_BATCH_V1)
        .cloned()
        .collect::<Vec<_>>();
    let text_artifact_inventory = plan_collectable_text_artifacts_budgeted_page_cancellable(
        store_root,
        active_pointer.as_ref(),
        verification,
        remaining_entries,
        is_cancelled,
        text_page.map(Arc::as_ref),
    )?;
    // The segment mark phase streams every retained manifest end to end and
    // fails closed when one no longer matches its content-addressed name. That
    // is exactly the multi-gigabyte read a metadata-only census promises not to
    // pay, and paying it here made a bounded observability census error out on
    // stores whose generations are individually larger than any byte budget.
    // Metadata-only callers get the bounded directory answer plus a typed
    // unknown; `prepare_next_code_generation_retention_cancellable` resolves
    // that unknown with the sweep alone, so maintenance still reaches segments
    // without a second full-digest pass.
    let collectable_generation_segments = match verification {
        GenerationDigestVerificationV1::Full => {
            if has_unreferenced_generation_segments_budgeted(
                store_root,
                graph_replay_pool_root,
                is_cancelled,
                remaining_entries,
            )? {
                GenerationSegmentCensusV1::Present
            } else {
                GenerationSegmentCensusV1::NoneFound
            }
        }
        GenerationDigestVerificationV1::MetadataOnly => {
            if store_may_hold_generation_segments(store_root, is_cancelled, remaining_entries)? {
                GenerationSegmentCensusV1::Unknown
            } else {
                GenerationSegmentCensusV1::NoneFound
            }
        }
    };

    Ok(CodeGenerationRetentionPlanV1 {
        active_generation_id,
        vector_readable_sources: vector_readable_sources.clone(),
        superseded_generations,
        collectable_generations,
        collectable_text_artifacts: text_artifact_inventory.candidates,
        collectable_generation_segments,
        text_artifact_inventory_bytes: text_artifact_inventory.unique_bytes,
        active_text_replacement_in_flight: text_artifact_inventory
            .active_text_replacement_in_flight,
        text_artifact_page_progress: text_page.map(|page| TextArtifactPageProgressV1 {
            page: Arc::clone(page),
            consumed: text_artifact_inventory.scanned_entries,
        }),
        verification,
        active_pointer,
    })
}

fn generation_file_digest(file_name: &str) -> Option<&str> {
    file_name
        .strip_prefix("generation-")?
        .strip_suffix(".json")
        .filter(|digest| is_lowercase_hex(digest, 64))
}

struct CancellableGenerationManifestReaderV1<'a> {
    file: File,
    hasher: Sha256,
    is_cancelled: &'a dyn Fn() -> bool,
    cancelled: bool,
}

impl Read for CancellableGenerationManifestReaderV1<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if (self.is_cancelled)() {
            self.cancelled = true;
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "generation segment mark cancelled",
            ));
        }
        let read = self.file.read(buffer)?;
        self.hasher.update(&buffer[..read]);
        Ok(read)
    }
}

impl CancellableGenerationManifestReaderV1<'_> {
    fn digest_hex(&self) -> String {
        encode_lowercase_hex(&self.hasher.clone().finalize())
    }
}

#[tracing::instrument(
    name = "usecases.retention.segment_mark_sweep",
    level = "trace",
    skip_all
)]
fn sweep_unreferenced_generation_segments(
    store_root: &Path,
    graph_replay_pool_root: Option<&Path>,
    apply: bool,
    is_cancelled: &dyn Fn() -> bool,
    remaining_entries: Option<&mut usize>,
) -> Result<(bool, bool), CodeGenerationRetentionErrorV1> {
    let mut remaining_entries = remaining_entries;
    let segments_root = code_generation_segments_root(store_root);
    // Acquire the separately owned replay source before the collection target;
    // marking must not reopen its ambient pathname after retaining segments.
    let replay_pool = graph_replay_pool_root
        .map(file_quarantine::open_optional_dir)
        .transpose()?
        .flatten();
    if apply
        && replay_pool.is_none()
        && let Some(pool_root) = graph_replay_pool_root
    {
        if is_cancelled() {
            return Err(CodeGenerationRetentionErrorV1::Cancelled);
        }
        // Apply has already created and acquired this pool. Losing it
        // cannot authorize an empty mark set; first-use planning may
        // still observe an absent pool because it does not unlink.
        return Err(CodeGenerationRetentionErrorV1::Conflict(format!(
            "graph replay pool '{}' disappeared before segment collection",
            pool_root.display()
        )));
    }
    let Some(project) =
        file_quarantine::open_optional_dir(generation_segment_project_root(store_root))?
    else {
        return Ok((false, false));
    };
    let segments = match project.open_dir_nofollow(GENERATION_SEGMENTS_DIRECTORY) {
        Ok(segments) => segments,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((false, false)),
        Err(error) => return Err(storage(error)),
    };
    // Keep enumeration, inspection and reclamation under this held root.
    // A pathname rebind after the scan starts cannot authorize deleting
    // same-named segments or preparations in another directory.
    let entries = segments.read_dir(".").map_err(storage)?;
    let mut live_segments = BTreeSet::new();
    let mut mark_root = |directory: &Dir,
                         root: &Path,
                         replay_pool: bool,
                         remaining_entries: &mut Option<&mut usize>|
     -> Result<(), CodeGenerationRetentionErrorV1> {
        let manifests = directory.read_dir(".").map_err(storage)?;
        for manifest in manifests {
            if is_cancelled() {
                return Err(CodeGenerationRetentionErrorV1::Cancelled);
            }
            charge_entry_budget(remaining_entries)?;
            let manifest = manifest.map_err(storage)?;
            let name = manifest.file_name();
            let path = root.join(&name);
            let expected_digest = if replay_pool {
                let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
                    return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                        "graph replay pool entry '{}' has no UTF-8 file name",
                        path.display()
                    )));
                };
                if file_name == STORE_LOCK_FILE {
                    continue;
                }
                replay_generation_file_digest(file_name)
                    .ok_or_else(|| {
                        CodeGenerationRetentionErrorV1::UnsafeState(format!(
                            "graph replay pool entry '{}' is not a recognized generation",
                            path.display()
                        ))
                    })?
                    .to_owned()
            } else {
                // Admit the enumerated name without consulting its ambient
                // path. The held-directory open below proves the file type;
                // an enclosing rename must not hide a live manifest here.
                let Some(file_name) = name
                    .to_str()
                    .filter(|file_name| validate_generation_file(file_name).is_ok())
                else {
                    continue;
                };
                generation_file_digest(file_name)
                    .ok_or_else(|| {
                        CodeGenerationRetentionErrorV1::UnsafeState(format!(
                            "generation manifest '{}' has no content-addressed file name",
                            path.display()
                        ))
                    })?
                    .to_owned()
            };
            // The revision probe and full descriptor mark must observe the
            // same opened inode. Reopening here paid a second endpoint-security
            // authorization for every current-revision manifest and could read
            // different bytes if the pathname changed between the two opens.
            // Cancellation must win immediately before endpoint-authorized
            // open(), including when a listed generation disappeared meanwhile.
            if is_cancelled() {
                return Err(CodeGenerationRetentionErrorV1::Cancelled);
            }
            let mut file = open_regular_nofollow(directory, &name).map_err(|error| {
                if is_cancelled() {
                    CodeGenerationRetentionErrorV1::Cancelled
                } else {
                    deferred_if_absent(error)
                }
            })?;
            if read_generation_format_revision_from_file(&mut file, &path, is_cancelled)?
                != SEALED_GENERATION_FORMAT_REVISION_V1
            {
                continue;
            }
            file.seek(SeekFrom::Start(0)).map_err(storage)?;
            let mut reader = CancellableGenerationManifestReaderV1 {
                file,
                hasher: Sha256::new(),
                is_cancelled,
                cancelled: false,
            };
            let identities = {
                let buffered = BufReader::with_capacity(1024 * 1024, &mut reader);
                tracedecay_code_index::production::CodeIndexPublishedGenerationV1::partitioned_pack_identities_from_reader(
                    buffered,
                )
            };
            if reader.cancelled {
                return Err(CodeGenerationRetentionErrorV1::Cancelled);
            }
            if reader.digest_hex() != expected_digest {
                return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                    "generation manifest '{}' does not match its content-addressed file name",
                    path.display()
                )));
            }
            let identities = identities.map_err(|error| {
                CodeGenerationRetentionErrorV1::UnsafeState(format!(
                    "generation manifest '{}' cannot mark its segments: {error}",
                    path.display()
                ))
            })?;
            if let Some(identities) = identities {
                live_segments.extend(
                    identities
                        .into_iter()
                        .map(|identity| identity.digest.as_str().to_owned()),
                );
            }
        }
        Ok(())
    };
    visit_segment_manifest_directories(
        store_root,
        &project,
        &mut remaining_entries,
        is_cancelled,
        &mut |directory, path, remaining| mark_root(directory, path, false, remaining),
    )?;
    if let (Some(pool_root), Some(pool)) = (graph_replay_pool_root, replay_pool.as_ref()) {
        mark_root(pool, pool_root, true, &mut remaining_entries)?;
    }

    let mut found = false;
    let mut reclaimed = 0_u64;
    let mut reclaimed_segments = 0_usize;
    for entry in entries {
        if is_cancelled() {
            return Err(CodeGenerationRetentionErrorV1::Cancelled);
        }
        charge_entry_budget(&mut remaining_entries)?;
        let entry = entry.map_err(storage)?;
        let name = entry.file_name();
        let path = segments_root.join(&name);
        let Some(file_name) = name.to_str() else {
            continue;
        };
        if file_name.starts_with(CODE_INDEX_PREPARATION_DIRECTORY_PREFIX_V1) {
            let metadata = segments
                .symlink_metadata(&name)
                .map_err(deferred_if_absent)?;
            if !metadata.file_type().is_dir() {
                return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                    "generation preparation '{}' is not a regular directory",
                    path.display()
                )));
            }
            found = true;
            if !apply {
                return Ok((true, false));
            }
            // The caller holds the exclusive project segment lock, which
            // excludes every live preparation's shared lease. Runtime staging
            // is flat; inspect and unlink through the same no-follow child
            // handle even if the preparation's pathname is replaced.
            let staging = segments.open_dir_nofollow(&name).map_err(storage)?;
            let mut complete = true;
            for staged in staging.read_dir(".").map_err(storage)? {
                if is_cancelled() {
                    return Err(CodeGenerationRetentionErrorV1::Cancelled);
                }
                charge_entry_budget(&mut remaining_entries)?;
                let staged = staged.map_err(storage)?;
                let staged_name = staged.file_name();
                let metadata = staging
                    .symlink_metadata(&staged_name)
                    .map_err(deferred_if_absent)?;
                if !metadata.file_type().is_file() {
                    return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                        "generation preparation entry '{}' is not a regular file",
                        path.join(&staged_name).display()
                    )));
                }
                staging.remove_file(&staged_name).map_err(storage)?;
                reclaimed = reclaimed.saturating_add(metadata.len());
                reclaimed_segments += 1;
                if reclaimed_segments == MAX_CODE_GENERATION_RETENTION_BATCH_V1 {
                    complete = false;
                    break;
                }
            }
            if complete {
                if is_cancelled() {
                    return Err(CodeGenerationRetentionErrorV1::Cancelled);
                }
                // Do not search the preparation's new parent after a rename:
                // that would scan an unbounded sibling inventory under the
                // segment lock. Verify only its original parent/name binding.
                let current = match segments.open_dir_nofollow(&name) {
                    Ok(current) => current,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        return Err(CodeGenerationRetentionErrorV1::Conflict(format!(
                            "generation preparation '{}' moved during collection",
                            path.display()
                        )));
                    }
                    Err(error) => return Err(storage(error)),
                };
                if directory_identity(&current).map_err(storage)?
                    != directory_identity(&staging).map_err(storage)?
                {
                    return Err(CodeGenerationRetentionErrorV1::Conflict(format!(
                        "generation preparation '{}' changed during collection",
                        path.display()
                    )));
                }
                // Nonrecursive unlink cannot delete a replacement's payload.
                // Identity verification and unlink remain separate operations;
                // a later rename can still substitute an empty directory.
                // Drop our handles before removal for Windows sharing rules.
                drop(current);
                drop(staging);
                segments.remove_dir(&name).map_err(|error| {
                    file_quarantine::mutation_failed(
                        "preparation directory unlink",
                        &path.display().to_string(),
                        &error,
                    )
                })?;
                reclaimed_segments += 1;
            } else {
                sync_capability_directory(&staging).map_err(storage)?;
            }
            if reclaimed_segments >= MAX_CODE_GENERATION_RETENTION_BATCH_V1 {
                break;
            }
            continue;
        }
        let Some(digest) = file_name
            .strip_prefix("segment-")
            .and_then(|name| name.strip_suffix(".json"))
            .filter(|digest| is_lowercase_hex(digest, 64))
            .map(|digest| format!("sha256:{digest}"))
        else {
            continue;
        };
        if live_segments.contains(&digest) {
            continue;
        }
        let metadata = segments
            .symlink_metadata(&name)
            .map_err(deferred_if_absent)?;
        if !metadata.file_type().is_file() {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "generation segment '{}' is not a regular file",
                path.display()
            )));
        }
        found = true;
        if !apply {
            return Ok((true, false));
        }
        segments.remove_file(&name).map_err(storage)?;
        reclaimed = reclaimed.saturating_add(metadata.len());
        reclaimed_segments += 1;
        if reclaimed_segments == MAX_CODE_GENERATION_RETENTION_BATCH_V1 {
            break;
        }
    }
    if reclaimed > 0 || reclaimed_segments > 0 {
        sync_capability_directory(&segments).map_err(storage)?;
    }
    Ok((
        found,
        reclaimed_segments >= MAX_CODE_GENERATION_RETENTION_BATCH_V1,
    ))
}

fn charge_entry_budget(
    remaining_entries: &mut Option<&mut usize>,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    if let Some(remaining) = remaining_entries.as_deref_mut() {
        if *remaining == 0 {
            return Err(CodeGenerationRetentionErrorV1::EntryBudgetExceeded);
        }
        *remaining -= 1;
    }
    Ok(())
}

fn subdirectories(
    root: &Path,
    remaining_entries: &mut Option<&mut usize>,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<Vec<PathBuf>, CodeGenerationRetentionErrorV1> {
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(storage(error)),
    };
    let mut directories = Vec::new();
    for entry in entries {
        if is_cancelled() {
            return Err(CodeGenerationRetentionErrorV1::Cancelled);
        }
        charge_entry_budget(remaining_entries)?;
        let entry = entry.map_err(storage)?;
        if entry.file_type().map_err(storage)?.is_dir() {
            directories.push(entry.path());
        }
    }
    Ok(directories)
}

/// The scopes whose manifests can name the store's segments: the store alone,
/// or in a shared project every worktree scope, including scopes quarantined
/// by scope collection, which a recovery may still restore.
fn segment_scope_roots(
    store_root: &Path,
    remaining_entries: &mut Option<&mut usize>,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<Vec<PathBuf>, CodeGenerationRetentionErrorV1> {
    if !shares_project_generation_segments(store_root) {
        return Ok(vec![store_root.to_path_buf()]);
    }
    let project_root = generation_segment_project_root(store_root);
    let is_scope = |path: &PathBuf| {
        path.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(is_code_index_scope_hash)
    };
    let mut scopes = subdirectories(project_root, remaining_entries, is_cancelled)?
        .into_iter()
        .filter(is_scope)
        .collect::<Vec<_>>();
    for stage in subdirectories(
        &project_root.join(SCOPE_RETENTION_QUARANTINE_DIRECTORY),
        remaining_entries,
        is_cancelled,
    )? {
        scopes.extend(
            subdirectories(&stage, remaining_entries, is_cancelled)?
                .into_iter()
                .filter(is_scope),
        );
    }
    Ok(scopes)
}

/// Visits every manifest container through the project authority that owns
/// the held segment directory. Paths are diagnostic labels only; moving the
/// project cannot turn its still-live manifests into an empty mark set.
fn visit_segment_manifest_directories(
    store_root: &Path,
    project: &Dir,
    remaining_entries: &mut Option<&mut usize>,
    is_cancelled: &dyn Fn() -> bool,
    visit: &mut impl FnMut(
        &Dir,
        &Path,
        &mut Option<&mut usize>,
    ) -> Result<(), CodeGenerationRetentionErrorV1>,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    let mut visit_scope = |scope: &Dir, path: &Path, remaining: &mut Option<&mut usize>| {
        if let Some(generations) = open_optional_child_directory(scope, GENERATIONS_DIRECTORY)? {
            visit(&generations, &path.join(GENERATIONS_DIRECTORY), remaining)?;
        }
        if let Some(quarantine) = open_optional_child_directory(scope, QUARANTINE_DIRECTORY)? {
            visit_segment_subdirectories(
                &quarantine,
                &path.join(QUARANTINE_DIRECTORY),
                false,
                remaining,
                is_cancelled,
                visit,
            )?;
        }
        Ok(())
    };
    if !shares_project_generation_segments(store_root) {
        return visit_scope(project, store_root, remaining_entries);
    }
    let project_root = generation_segment_project_root(store_root);
    visit_segment_subdirectories(
        project,
        project_root,
        true,
        remaining_entries,
        is_cancelled,
        &mut visit_scope,
    )?;
    if let Some(quarantine) =
        open_optional_child_directory(project, SCOPE_RETENTION_QUARANTINE_DIRECTORY)?
    {
        visit_segment_subdirectories(
            &quarantine,
            &project_root.join(SCOPE_RETENTION_QUARANTINE_DIRECTORY),
            false,
            remaining_entries,
            is_cancelled,
            &mut |stage, path, remaining| {
                visit_segment_subdirectories(
                    stage,
                    path,
                    true,
                    remaining,
                    is_cancelled,
                    &mut visit_scope,
                )
            },
        )?;
    }
    Ok(())
}

/// Streams children so a large scope inventory does not retain an open
/// handle per directory. An enumerated directory that disappears must defer
/// collection; it cannot silently become proof that no live manifests exist.
fn visit_segment_subdirectories(
    parent: &Dir,
    path: &Path,
    scopes_only: bool,
    remaining_entries: &mut Option<&mut usize>,
    is_cancelled: &dyn Fn() -> bool,
    visit: &mut impl FnMut(
        &Dir,
        &Path,
        &mut Option<&mut usize>,
    ) -> Result<(), CodeGenerationRetentionErrorV1>,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    for entry in parent.read_dir(".").map_err(storage)? {
        if is_cancelled() {
            return Err(CodeGenerationRetentionErrorV1::Cancelled);
        }
        charge_entry_budget(remaining_entries)?;
        let entry = entry.map_err(storage)?;
        let name = entry.file_name();
        if scopes_only && !name.to_str().is_some_and(is_code_index_scope_hash) {
            continue;
        }
        if scopes_only || entry.file_type().map_err(storage)?.is_dir() {
            let directory = parent
                .open_dir_nofollow(&name)
                .map_err(deferred_if_absent)?;
            visit(&directory, &path.join(&name), remaining_entries)?;
        }
    }
    Ok(())
}

fn replay_generation_file_digest(file_name: &str) -> Option<&str> {
    generation_file_digest(file_name).or_else(|| {
        let (digest, suffix) = file_name
            .strip_prefix(".generation-")?
            .split_once(".unlink-")?;
        (!suffix.is_empty() && is_lowercase_hex(digest, 64)).then_some(digest)
    })
}

/// Whether the store may hold content-addressed segment work.
///
/// A one-entry directory observation: no manifest is opened, so this is the
/// only segment question a metadata-only census may answer. An empty or absent
/// directory proves there is nothing to collect; any observed entry, including
/// unrecognized crash debris, stays typed unknown until the mark-and-sweep
/// runs. Classifying names here would let arbitrary debris turn an operator
/// diagnostic into an exhaustive directory scan.
fn store_may_hold_generation_segments(
    store_root: &Path,
    is_cancelled: &dyn Fn() -> bool,
    remaining_entries: &mut usize,
) -> Result<bool, CodeGenerationRetentionErrorV1> {
    let mut entries = match std::fs::read_dir(code_generation_segments_root(store_root)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(storage(error)),
    };
    if is_cancelled() {
        return Err(CodeGenerationRetentionErrorV1::Cancelled);
    }
    let Some(_entry) = entries.next().transpose().map_err(storage)? else {
        return Ok(false);
    };
    if *remaining_entries == 0 {
        return Err(CodeGenerationRetentionErrorV1::EntryBudgetExceeded);
    }
    *remaining_entries -= 1;
    Ok(true)
}

fn has_unreferenced_generation_segments(
    store_root: &Path,
    graph_replay_pool_root: Option<&Path>,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<bool, CodeGenerationRetentionErrorV1> {
    let mut remaining_entries = usize::MAX;
    has_unreferenced_generation_segments_budgeted(
        store_root,
        graph_replay_pool_root,
        is_cancelled,
        &mut remaining_entries,
    )
}

fn has_unreferenced_generation_segments_budgeted(
    store_root: &Path,
    graph_replay_pool_root: Option<&Path>,
    is_cancelled: &dyn Fn() -> bool,
    remaining_entries: &mut usize,
) -> Result<bool, CodeGenerationRetentionErrorV1> {
    sweep_unreferenced_generation_segments(
        store_root,
        graph_replay_pool_root,
        false,
        is_cancelled,
        Some(remaining_entries),
    )
    .map(|(found, _)| found)
}

fn collect_unreferenced_generation_segments(
    store_root: &Path,
    graph_replay_pool_root: Option<&Path>,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<bool, CodeGenerationRetentionErrorV1> {
    sweep_unreferenced_generation_segments(
        store_root,
        graph_replay_pool_root,
        true,
        is_cancelled,
        None,
    )
    .map(|(_, batch_exhausted)| batch_exhausted)
}

/// `graph_replay_pool_root` is the project graph's replay pool. When present,
/// every retired generation survives retention as a hard-linked pool entry
/// until the graph projection durably confirms it is no longer needed (the
/// replay release queue's existing contract); `None` deletes retired files
/// outright and is only sound for stores with no graph projection.
pub fn execute_code_generation_retention(
    store_root: &Path,
    plan: CodeGenerationRetentionPlanV1,
    mode: CodeGenerationRetentionModeV1,
    completed_at: UtcMicros,
    graph_replay_pool_root: Option<&Path>,
) -> Result<CodeGenerationRetentionReportV1, CodeGenerationRetentionErrorV1> {
    execute_code_generation_retention_cancellable(
        store_root,
        plan,
        mode,
        completed_at,
        graph_replay_pool_root,
        &|| false,
    )
}

/// Apply a fully verified retention plan while preserving the caller's
/// cancellation authority through the bounded artifact re-verification step.
///
/// The plan is immutable evidence, but its content-addressed artifact files
/// are verified again under the store lock immediately before quarantine. A
/// shutdown must be able to stop that full-file read before any candidate is
/// renamed or any deletion receipt is published. Existing callers retain the
/// non-cancellable wrapper above until their control path is wired through.
#[tracing::instrument(name = "usecases.retention.execute", level = "trace", skip_all)]
pub fn execute_code_generation_retention_cancellable(
    store_root: &Path,
    plan: CodeGenerationRetentionPlanV1,
    mode: CodeGenerationRetentionModeV1,
    completed_at: UtcMicros,
    graph_replay_pool_root: Option<&Path>,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CodeGenerationRetentionReportV1, CodeGenerationRetentionErrorV1> {
    execute_code_generation_retention_with_admission(
        store_root,
        plan,
        mode,
        completed_at,
        graph_replay_pool_root,
        StoreLockAdmissionV1::TryOnce,
        is_cancelled,
    )
}

/// Apply a fully verified retention plan with the caller's lock admission.
///
/// Daemon maintenance passes [`StoreLockAdmissionV1::WaitUntil`] so a busy
/// publisher delays collection instead of failing every tick; one-off callers
/// keep the single-attempt shape above.
pub fn execute_code_generation_retention_with_admission(
    store_root: &Path,
    plan: CodeGenerationRetentionPlanV1,
    mode: CodeGenerationRetentionModeV1,
    completed_at: UtcMicros,
    graph_replay_pool_root: Option<&Path>,
    admission: StoreLockAdmissionV1,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CodeGenerationRetentionReportV1, CodeGenerationRetentionErrorV1> {
    if is_cancelled() {
        return Err(CodeGenerationRetentionErrorV1::Cancelled);
    }
    if mode == CodeGenerationRetentionModeV1::DryRun {
        return Ok(CodeGenerationRetentionReportV1 {
            plan,
            deleted_generations: Vec::new(),
            receipt: None,
            deleted_text_artifacts: Vec::new(),
            restored_live_text_artifacts: Vec::new(),
            text_artifact_receipt: None,
            generation_segment_batch_exhausted: false,
        });
    }
    // A metadata-only census trusts file names for content digests. That is
    // fine for reporting and never sufficient to unlink evidence.
    if plan.verification != GenerationDigestVerificationV1::Full {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "applied retention requires a fully digest-verified plan".to_owned(),
        ));
    }

    let vector_readable_sources = plan.vector_readable_sources.clone();
    let _store_lock = admission.acquire(store_root, is_cancelled)?;
    // Retiring manifests and sweeping segments both change which segments
    // are named; neither may interleave with another scope's publication,
    // retention, or scope collection over the shared segment directory.
    let _segments_lock =
        acquire_generation_segments_lock_checked(store_root, admission, is_cancelled)?;
    if is_cancelled() {
        return Err(CodeGenerationRetentionErrorV1::Cancelled);
    }
    if transaction_path(store_root).exists() || text_artifact_transaction_path(store_root).exists()
    {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "code-generation retention recovery is pending".to_owned(),
        ));
    }
    if read_optional_active_pointer(store_root)? != plan.active_pointer {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "active generation changed after the retention mark phase".to_owned(),
        ));
    }
    // Every active payload pass keeps its handles inside the shared store lease.
    // Acquiring this exclusive lease therefore also proves that no reader can
    // retain a payload inode while the following sweep retires its pathname.
    let mut generation_segment_batch_exhausted = if plan.collectable_generations.is_empty()
        && plan.collectable_generation_segments == GenerationSegmentCensusV1::Present
    {
        let graph_replay_pool_lock = match graph_replay_pool_root {
            Some(pool_root) => Some(acquire_graph_replay_pool_lock_checked(
                pool_root,
                Instant::now() + GRAPH_REPLAY_POOL_ACQUIRE_BUDGET,
                is_cancelled,
            )?),
            None => None,
        };
        let batch_exhausted = collect_unreferenced_generation_segments(
            store_root,
            graph_replay_pool_root,
            is_cancelled,
        )?;
        drop(graph_replay_pool_lock);
        batch_exhausted
    } else {
        false
    };
    let (deleted_generations, receipt) = if plan.collectable_generations.is_empty() {
        (Vec::new(), None)
    } else {
        let generations_root = store_root.join(GENERATIONS_DIRECTORY);
        for generation in &plan.collectable_generations {
            validate_generation_file(&generation.generation_file)?;
            let path = generations_root.join(&generation.generation_file);
            let metadata = std::fs::metadata(&path).map_err(storage)?;
            if metadata.len() != generation.size_bytes {
                return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                    "collectable generation '{}' changed after the mark phase",
                    generation.generation_file
                )));
            }
        }

        let deleted_generations = plan.collectable_generations.clone();
        let receipt = build_receipt(&plan, deleted_generations.clone(), completed_at)?;
        let transaction = CodeGenerationRetentionTransactionV1 {
            schema: TRANSACTION_SCHEMA.to_owned(),
            active_pointer: plan.active_pointer.clone(),
            receipt: receipt.clone(),
        };
        // The durable `generation_index` is a reference into the generation
        // directory, so a unit that unlinks a referenced file without first
        // dropping its entry leaves a pointer naming a missing generation --
        // a state every later census refuses as unsafe.
        let rewritten_pointer = transaction.rewritten_pointer()?;
        let committed_pointer = transaction.committed_pointer()?;
        // Canonical order is code-generation store first, then graph replay
        // pool. Hold the pool lock through durable release publication and
        // committed cleanup so the reconciler cannot race an orphaning unlink.
        // Acquire is checked and budget-capped: a publisher that took the
        // pool after the outer non-blocking probe must not park this
        // executor on a deadline-free flock while the daemon writer gate
        // stays held.
        let graph_replay_pool_lock = match graph_replay_pool_root {
            Some(pool_root) => Some(acquire_graph_replay_pool_lock_checked(
                pool_root,
                Instant::now() + GRAPH_REPLAY_POOL_ACQUIRE_BUDGET,
                is_cancelled,
            )?),
            None => None,
        };
        journal::persist_journal(store_root, &GENERATION_TRANSACTION_JOURNAL, &transaction)?;

        let result = (|| {
            // Durable before the first unlink: the pointer must never name a
            // generation this unit is about to move out of the directory.
            if let Some(rewritten) = rewritten_pointer.as_ref() {
                write_active_pointer(store_root, RETENTION_POINTER_WRITE_CONTEXT, rewritten)?;
            }
            stage_collectable_generations(store_root, &transaction)?;
            if read_optional_active_pointer(store_root)? != committed_pointer {
                return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                    "active generation changed while retention candidates were quarantined"
                        .to_owned(),
                ));
            }
            if let Some(pool_lock) = graph_replay_pool_lock.as_ref() {
                expose_staged_generations_under_graph_replay_pool_lock(
                    store_root,
                    &transaction,
                    pool_lock,
                )?;
            }
            // Release events must be durable before the deletion receipt so
            // the replay reconciler never observes a receipt whose pool
            // survival events are missing.
            graph_replay_release::write_events(store_root, &receipt)?;
            receipt_store::write_receipt(
                store_root,
                &GENERATION_RECEIPT_STORE,
                &receipt.receipt_digest,
                &receipt,
            )?;
            cleanup_committed_transaction_under_graph_replay_pool_lock(
                store_root,
                &transaction,
                &vector_readable_sources,
                graph_replay_pool_lock.as_ref(),
            )?;
            generation_segment_batch_exhausted = collect_unreferenced_generation_segments(
                store_root,
                graph_replay_pool_root,
                is_cancelled,
            )?;
            journal::clear_journal(store_root, &GENERATION_TRANSACTION_JOURNAL)
        })();
        if let Err(error) = result {
            drop(graph_replay_pool_lock);
            if !receipt_store::receipt_is_durable(
                store_root,
                &GENERATION_RECEIPT_STORE,
                &receipt.receipt_digest,
                &receipt,
            )? {
                rollback_staged_transaction(store_root, &transaction, graph_replay_pool_root)?;
                journal::clear_journal(store_root, &GENERATION_TRANSACTION_JOURNAL)?;
            }
            return Err(error);
        }
        (deleted_generations, Some(receipt))
    };

    let (deleted_text_artifacts, text_artifact_receipt, restored_live_text_artifacts) =
        if plan.collectable_text_artifacts.is_empty() {
            (Vec::new(), None, Vec::new())
        } else {
            // The generation phase above may have rewritten the durable index
            // out from under `plan.active_pointer`; the artifact phase's own
            // compare-and-swap has to bind the pointer the store carries now.
            let active_pointer = read_optional_active_pointer(store_root)?;
            let (_, receipt, cleanup) = execute_text_artifact_retention_under_store_lock(
                store_root,
                &plan,
                active_pointer.as_ref(),
                completed_at,
                is_cancelled,
            )?;
            let removed = plan
                .collectable_text_artifacts
                .iter()
                .filter(|candidate| {
                    cleanup
                        .removed
                        .iter()
                        .any(|removed| removed == &candidate.artifact_file)
                })
                .cloned()
                .collect();
            log_restored_live_text_artifacts(&cleanup);
            (removed, receipt, cleanup.restored_live)
        };

    Ok(CodeGenerationRetentionReportV1 {
        plan,
        deleted_generations,
        receipt,
        deleted_text_artifacts,
        restored_live_text_artifacts,
        text_artifact_receipt,
        generation_segment_batch_exhausted,
    })
}

#[cfg(test)]
fn recover_code_generation_retention(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    graph_replay_pool_root: Option<&Path>,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    recover_code_generation_retention_cancellable(
        store_root,
        vector_readable_sources,
        graph_replay_pool_root,
        StoreLockAdmissionV1::TryOnce,
        &|| false,
    )
}

/// Recover a prior retention transaction without converting cancellation into
/// a successful maintenance pass. Recovery is journaled, so a cancellation
/// before either transaction family starts leaves the durable journal for the
/// next attempt rather than clearing partial evidence.
#[tracing::instrument(name = "usecases.retention.recover", level = "trace", skip_all)]
fn recover_code_generation_retention_cancellable(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    graph_replay_pool_root: Option<&Path>,
    admission: StoreLockAdmissionV1,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    if is_cancelled() {
        return Err(CodeGenerationRetentionErrorV1::Cancelled);
    }
    let _store_lock = admission.acquire(store_root, is_cancelled)?;
    // Recovery may restore quarantined manifests into the generations
    // directory, which a concurrent sweep over shared segments must not miss.
    let _segments_lock =
        acquire_generation_segments_lock_checked(store_root, admission, is_cancelled)?;
    if is_cancelled() {
        return Err(CodeGenerationRetentionErrorV1::Cancelled);
    }
    recover_pending_transaction_unlocked(
        store_root,
        vector_readable_sources,
        graph_replay_pool_root,
        is_cancelled,
    )?;
    if is_cancelled() {
        return Err(CodeGenerationRetentionErrorV1::Cancelled);
    }
    let text_artifact_cleanup = recover_pending_text_artifact_transaction_unlocked(store_root)?;
    log_restored_live_text_artifacts(&text_artifact_cleanup);
    // Receipts are recovery evidence: a pending journal reads its own, and a
    // queued graph-replay release is validated against the generation receipt
    // it names. With every journal settled above, a receipt the release queue
    // does not name has no reader left, so one receipt per collection no
    // longer accumulates for the life of the store.
    receipt_store::prune_receipts(
        store_root,
        &GENERATION_RECEIPT_STORE,
        &graph_replay_release::queued_release_receipt_digests(store_root)?,
    )?;
    receipt_store::prune_receipts(store_root, &TEXT_ARTIFACT_RECEIPT_STORE, &BTreeSet::new())?;
    Ok(())
}

/// One relivened completed artifact no longer stalls its transaction: every
/// other candidate finishes and the restored name is operator-visible.
fn log_restored_live_text_artifacts(cleanup: &CommittedTextArtifactCleanupV1) {
    if cleanup.restored_live.is_empty() {
        return;
    }
    tracing::warn!(
        event = "code_text_artifact_retention_restored_live",
        artifacts = cleanup.restored_live.len(),
        names = ?cleanup.restored_live,
        "completed text artifacts relivened during retention were restored instead of collected"
    );
}

pub fn run_code_generation_retention(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    mode: CodeGenerationRetentionModeV1,
    completed_at: UtcMicros,
    graph_replay_pool_root: Option<&Path>,
) -> Result<CodeGenerationRetentionReportV1, CodeGenerationRetentionErrorV1> {
    run_code_generation_retention_cancellable(
        store_root,
        vector_readable_sources,
        mode,
        completed_at,
        graph_replay_pool_root,
        StoreLockAdmissionV1::TryOnce,
        &|| false,
    )
}

/// [`run_code_generation_retention`] with the caller's lock admission. Daemon
/// maintenance uses it to wait out a busy publisher within its own deadline.
pub fn run_code_generation_retention_with_admission(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    mode: CodeGenerationRetentionModeV1,
    completed_at: UtcMicros,
    graph_replay_pool_root: Option<&Path>,
    admission: StoreLockAdmissionV1,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CodeGenerationRetentionReportV1, CodeGenerationRetentionErrorV1> {
    run_code_generation_retention_cancellable(
        store_root,
        vector_readable_sources,
        mode,
        completed_at,
        graph_replay_pool_root,
        admission,
        is_cancelled,
    )
}

/// Plan, recover, and apply with one cancellation authority and lock
/// admission. `TryOnce` callers see a busy store immediately; maintenance
/// passes a bounded `WaitUntil`.
#[tracing::instrument(name = "usecases.retention.run", level = "trace", skip_all)]
fn run_code_generation_retention_cancellable(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    mode: CodeGenerationRetentionModeV1,
    completed_at: UtcMicros,
    graph_replay_pool_root: Option<&Path>,
    admission: StoreLockAdmissionV1,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CodeGenerationRetentionReportV1, CodeGenerationRetentionErrorV1> {
    // Apply sweeps the same census dry-run reports, bounded by the batch cap.
    let plan = match mode {
        CodeGenerationRetentionModeV1::Apply => {
            recover_code_generation_retention_cancellable(
                store_root,
                vector_readable_sources,
                graph_replay_pool_root,
                admission,
                is_cancelled,
            )?;
            plan_code_generation_retention_with_verification_cancellable(
                store_root,
                vector_readable_sources,
                GenerationDigestVerificationV1::Full,
                graph_replay_pool_root,
                is_cancelled,
            )?
        }
        CodeGenerationRetentionModeV1::DryRun => {
            plan_code_generation_retention_with_verification_cancellable(
                store_root,
                vector_readable_sources,
                GenerationDigestVerificationV1::Full,
                graph_replay_pool_root,
                is_cancelled,
            )?
        }
    };
    execute_code_generation_retention_with_admission(
        store_root,
        plan,
        mode,
        completed_at,
        graph_replay_pool_root,
        admission,
        is_cancelled,
    )
}

fn recover_pending_transaction_unlocked(
    store_root: &Path,
    vector_readable_sources: &BTreeSet<CodeGenerationId>,
    graph_replay_pool_root: Option<&Path>,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    let Some(transaction) = journal::load_journal(store_root, &GENERATION_TRANSACTION_JOURNAL)?
    else {
        return Ok(());
    };

    if receipt_store::receipt_is_durable(
        store_root,
        &GENERATION_RECEIPT_STORE,
        &transaction.receipt.receipt_digest,
        &transaction.receipt,
    )? {
        cleanup_committed_transaction(
            store_root,
            &transaction,
            vector_readable_sources,
            graph_replay_pool_root,
            is_cancelled,
        )?;
    } else {
        rollback_staged_transaction(store_root, &transaction, graph_replay_pool_root)?;
    }
    journal::clear_journal(store_root, &GENERATION_TRANSACTION_JOURNAL)
}

fn read_active_pointer(
    store_root: &Path,
) -> Result<DurablePublicationPointerV1, CodeGenerationRetentionErrorV1> {
    let path = store_root.join(ACTIVE_POINTER_FILE);
    // The publisher enforces a 512 KiB durable limit, but a corrupt store,
    // incomplete write, or substituted file need not honor that invariant.
    // Bind the type/length checks and read to one no-follow, nonblocking handle
    // before allocating any pointer bytes. The report's metadata-only mode
    // still reads this pointer and must not allocate an untrusted file.
    let bytes = match tracedecay_private_fs::framed_log::read_bounded(
        &path,
        MAX_DURABLE_PUBLICATION_POINTER_BYTES_V1 as usize,
    ) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                "active code-generation pointer disappeared during read".to_owned(),
            ));
        }
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::InvalidData
                    | std::io::ErrorKind::InvalidInput
                    | std::io::ErrorKind::IsADirectory
            ) =>
        {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
                "active code-generation pointer is not a bounded regular file: {error}"
            )));
        }
        Err(error) => return Err(storage(error)),
    };
    serde_json::from_slice(&bytes).map_err(|error| {
        CodeGenerationRetentionErrorV1::UnsafeState(format!(
            "active pointer '{}' is corrupt: {error}",
            path.display()
        ))
    })
}

/// A scope's active publication pointer and the path of the generation file
/// it names, or `None` when the scope never published. The generation file
/// name is validated before it is joined, so the path stays inside the
/// scope's canonical generations root.
pub fn read_active_generation(
    store_root: &Path,
) -> Result<Option<(DurablePublicationPointerV1, PathBuf)>, CodeGenerationRetentionErrorV1> {
    let Some(pointer) = read_optional_active_pointer(store_root)? else {
        return Ok(None);
    };
    if generation_file_digest(&pointer.generation_file).is_none() {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "active code-generation pointer names an invalid generation file".to_owned(),
        ));
    }
    let path = store_root
        .join(GENERATIONS_DIRECTORY)
        .join(&pointer.generation_file);
    Ok(Some((pointer, path)))
}

/// The one reader that distinguishes "no pointer was ever published" from a
/// readable pointer. Every other failure (corruption, permissions) stays an
/// error; only `NotFound` is the typed unpublished state.
fn read_optional_active_pointer(
    store_root: &Path,
) -> Result<Option<DurablePublicationPointerV1>, CodeGenerationRetentionErrorV1> {
    match std::fs::symlink_metadata(store_root.join(ACTIVE_POINTER_FILE)) {
        Ok(_) => read_active_pointer(store_root).map(Some),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(storage(error)),
    }
}

/// Durably replace the active publication pointer.
///
/// Every writer of this file re-validates the index it is about to publish and
/// refuses a pointer above its durable byte bound, so a caller cannot install
/// a pointer that the next reader would classify as corrupt.
pub(crate) fn write_active_pointer(
    store_root: &Path,
    write_context: &str,
    pointer: &DurablePublicationPointerV1,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    validate_durable_generation_index(pointer)?;
    let bytes = serde_json::to_vec(pointer).map_err(|error| {
        CodeGenerationRetentionErrorV1::UnsafeState(format!(
            "publication pointer serialization failed: {error}"
        ))
    })?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > MAX_DURABLE_PUBLICATION_POINTER_BYTES_V1 {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "publication pointer exceeds its durable byte bound".to_owned(),
        ));
    }
    atomic_write(
        &store_root.join(ACTIVE_POINTER_FILE),
        write_context,
        &bytes,
        DirectorySyncPolicy::Strict,
    )
    .map_err(storage)
}

/// The pointer this collection unit must publish before it unlinks anything.
///
/// Returns `None` when the durable index names none of the collected
/// generations, which is the only case where retention may unlink without
/// first rewriting the pointer.
fn pointer_without_collected_generations(
    pointer: &DurablePublicationPointerV1,
    collected: &[CodeGenerationRetentionGenerationV1],
) -> Result<Option<DurablePublicationPointerV1>, CodeGenerationRetentionErrorV1> {
    let collected_ids = collected
        .iter()
        .map(|generation| generation.generation_id.as_str())
        .collect::<BTreeSet<_>>();
    if !pointer
        .generation_index
        .iter()
        .any(|entry| collected_ids.contains(entry.generation_id.as_str()))
    {
        return Ok(None);
    }
    if collected_ids.contains(pointer.generation_id.as_str()) {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "retention would drop the active generation from its own pointer".to_owned(),
        ));
    }
    let mut rewritten = pointer.clone();
    rewritten
        .generation_index
        .retain(|entry| !collected_ids.contains(entry.generation_id.as_str()));
    // The retained history is no longer complete, and that is exactly what
    // this latch means: an absent entry stops proving the revision was never
    // indexed. Readers treat a truncated index as an ordinary miss.
    rewritten.generation_index_truncated = true;
    rewritten.generation_index_digest = durable_generation_index_digest(
        &rewritten.generation_index,
        rewritten.generation_index_truncated,
    )?;
    validate_durable_generation_index(&rewritten)?;
    Ok(Some(rewritten))
}

fn validate_durable_generation_index(
    pointer: &DurablePublicationPointerV1,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    let expected_digest = durable_generation_index_digest(
        &pointer.generation_index,
        pointer.generation_index_truncated,
    )?;
    if pointer.generation_index_digest != expected_digest {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "publication-pointer generation index digest does not match its entries".to_owned(),
        ));
    }
    let mut generation_ids = BTreeSet::new();
    let mut text_artifacts = BTreeMap::new();
    for entry in &pointer.generation_index {
        validate_generation_file(&entry.generation_file)?;
        if entry.size_bytes == 0 || !generation_ids.insert(entry.generation_id.as_str()) {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                "publication-pointer generation index contains an invalid or duplicate entry"
                    .to_owned(),
            ));
        }
        if let Some(artifact) = entry.text_artifact.as_ref() {
            validate_text_artifact_descriptor(artifact)?;
            if artifact.generation_id.as_str() != entry.generation_id {
                return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                    "publication-pointer text artifact names a different generation".to_owned(),
                ));
            }
            let identity = (
                artifact.artifact_digest.as_str(),
                artifact.artifact_size_bytes,
            );
            if text_artifacts
                .insert(artifact.artifact_file.as_str(), identity)
                .is_some_and(|prior| prior != identity)
            {
                return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                    "publication-pointer text artifact path has conflicting identity".to_owned(),
                ));
            }
        }
    }
    let Some(active_entry) = pointer
        .generation_index
        .iter()
        .find(|entry| entry.generation_id == pointer.generation_id)
    else {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "publication-pointer generation index does not contain its active generation"
                .to_owned(),
        ));
    };
    if active_entry.snapshot_content_identity != pointer.snapshot_content_identity
        || active_entry.sealed_at_micros != pointer.sealed_at_micros
        || active_entry.generation_file != pointer.generation_file
        || active_entry.state_digest != pointer.state_digest
    {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "publication-pointer active generation index entry does not match its pointer"
                .to_owned(),
        ));
    }
    let mut bounded = pointer.generation_index.clone();
    if retain_bounded_generation_index(&mut bounded, &pointer.generation_id) > 0
        || bounded != pointer.generation_index
    {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "publication-pointer generation index exceeds its retention bounds".to_owned(),
        ));
    }
    Ok(())
}

fn validate_sealed_generation_identity(
    identity: &DurableSealedCodeGenerationIdentityV1,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    validate_generation_file(&identity.locator)?;
    if identity.size_bytes == 0 {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "sealed generation identity has a zero byte size".to_owned(),
        ));
    }
    let digest = sha256_file_component(&identity.digest, "sealed generation")?;
    if identity.locator != format!("generation-{digest}.json") {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "sealed generation locator does not match its digest".to_owned(),
        ));
    }
    Ok(())
}

fn validate_text_artifact_descriptor(
    descriptor: &DurableCodeTextArtifactDescriptorV1,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    if descriptor.artifact_size_bytes == 0 {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "text artifact descriptor has a zero byte size".to_owned(),
        ));
    }
    let digest = sha256_file_component(&descriptor.artifact_digest, "text artifact")?;
    if descriptor.artifact_file != format!("text-artifact-{digest}.bin") {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "text artifact filename does not match its digest".to_owned(),
        ));
    }
    Ok(())
}

fn sha256_file_component<'a>(
    digest: &'a ManifestDigest,
    resource: &str,
) -> Result<&'a str, CodeGenerationRetentionErrorV1> {
    let Some(value) = sha256_hex_suffix(digest.as_str()) else {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
            "{resource} digest is not SHA-256"
        )));
    };
    if !is_lowercase_hex(value, 64) {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(format!(
            "{resource} digest is not lowercase SHA-256"
        )));
    }
    Ok(value)
}

fn generation_file_name(path: &Path) -> Option<String> {
    let file_name = path.file_name()?.to_str()?;
    (path.is_file()
        && file_name.starts_with("generation-")
        && file_name.ends_with(".json")
        && validate_generation_file(file_name).is_ok())
    .then(|| file_name.to_owned())
}

fn validate_generation_file(value: &str) -> Result<(), CodeGenerationRetentionErrorV1> {
    let path = Path::new(value);
    if value.is_empty()
        || value.contains(['/', '\\'])
        || path.file_name().and_then(|name| name.to_str()) != Some(value)
        || !value.starts_with("generation-")
        || !value.ends_with(".json")
    {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "generation file name is not a direct immutable generation artifact".to_owned(),
        ));
    }
    Ok(())
}

fn build_receipt(
    plan: &CodeGenerationRetentionPlanV1,
    deleted_generations: Vec<CodeGenerationRetentionGenerationV1>,
    completed_at: UtcMicros,
) -> Result<CodeGenerationRetentionReceiptV1, CodeGenerationRetentionErrorV1> {
    let reclaimed_bytes = total_bytes(&deleted_generations);
    let material = CodeGenerationRetentionReceiptMaterialV1 {
        schema: RECEIPT_SCHEMA,
        active_generation_id: plan.active_generation_id.as_ref(),
        vector_readable_sources: &plan.vector_readable_sources,
        deleted_generations: &deleted_generations,
        reclaimed_bytes,
        completed_at_micros: completed_at.0,
    };
    let digest = canonical_sha256(&material)
        .map_err(|error| CodeGenerationRetentionErrorV1::UnsafeState(error.to_string()))?;
    let receipt_digest = receipt_digest_file_component(&GENERATION_RECEIPT_STORE, digest.as_str())?;
    Ok(CodeGenerationRetentionReceiptV1 {
        schema: RECEIPT_SCHEMA.to_owned(),
        receipt_digest,
        active_generation_id: plan.active_generation_id.clone(),
        vector_readable_sources: plan.vector_readable_sources.clone(),
        deleted_generations,
        reclaimed_bytes,
        completed_at_micros: completed_at.0,
    })
}

fn sync_directory(path: &Path) -> Result<(), CodeGenerationRetentionErrorV1> {
    tracedecay_private_fs::framed_log::sync_directory(path, DirectorySyncPolicy::Strict)
        .map_err(storage)
}

/// Receipt of one scope-store reset: what was on disk before the derived
/// publication was deleted.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CodeIndexScopeStoreResetV1 {
    pub removed_entries: u64,
    pub removed_bytes: u64,
}

/// Delete every derived artifact in one worktree scope's generation store:
/// the active pointer, sealed generations, retention receipts, journals,
/// quarantines, staging files, and the scope-root record. Nothing here is
/// authoritative project data; all of it is rebuilt from source by the next
/// reconcile, so a pointer the reader classifies as corrupt is deleted
/// outright rather than repaired, migrated, or kept aside.
///
/// The exclusive store lock is the witness that no publisher or retention
/// pass is mid-write. The lock file itself stays: it is held open by `lock`,
/// and unlinking a held lock would let a second owner lock a fresh inode.
/// Content-addressed segments and text artifacts are project-level
/// authorities shared by every scope (and colocated only in a single-scope
/// store); they are left for the unreferenced sweep that already owns their
/// reclamation once nothing names them.
pub fn reset_code_index_scope_store(
    lock: &CodeGenerationStoreLockV1,
) -> Result<CodeIndexScopeStoreResetV1, CodeGenerationRetentionErrorV1> {
    let store_root = lock.generation_store_root()?;
    let mut receipt = CodeIndexScopeStoreResetV1::default();
    for entry in std::fs::read_dir(store_root).map_err(storage)? {
        let entry = entry.map_err(storage)?;
        let name = entry.file_name();
        if name == STORE_LOCK_FILE
            || name == GENERATION_SEGMENTS_DIRECTORY
            || name == CODE_TEXT_ARTIFACTS_DIRECTORY_V1
        {
            continue;
        }
        let path = entry.path();
        let metadata = std::fs::symlink_metadata(&path).map_err(storage)?;
        if metadata.is_dir() {
            receipt.removed_bytes = receipt
                .removed_bytes
                .saturating_add(directory_bytes(&path)?);
            std::fs::remove_dir_all(&path).map_err(storage)?;
        } else {
            receipt.removed_bytes = receipt.removed_bytes.saturating_add(metadata.len());
            std::fs::remove_file(&path).map_err(storage)?;
        }
        receipt.removed_entries += 1;
    }
    sync_directory(store_root)?;
    Ok(receipt)
}

fn directory_bytes(root: &Path) -> Result<u64, CodeGenerationRetentionErrorV1> {
    let mut total = 0_u64;
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory).map_err(storage)? {
            let entry = entry.map_err(storage)?;
            let metadata = entry.metadata().map_err(storage)?;
            if metadata.is_dir() {
                pending.push(entry.path());
            } else {
                total = total.saturating_add(metadata.len());
            }
        }
    }
    Ok(total)
}

fn total_bytes(generations: &[CodeGenerationRetentionGenerationV1]) -> u64 {
    generations.iter().fold(0_u64, |total, generation| {
        total.saturating_add(generation.size_bytes)
    })
}

fn storage(error: impl std::fmt::Display) -> CodeGenerationRetentionErrorV1 {
    CodeGenerationRetentionErrorV1::Storage(error.to_string())
}

/// A path that is not there yet, or that a peer unlinked after this census
/// listed it, is not a broken disk. The publisher creates the scope root and
/// the sealed files under the store lock, then drops that lock; a census that
/// does not hold the lock can observe the gap. The next tick sees a stable
/// tree. Every other I/O failure stays a storage error.
pub(super) fn deferred_if_absent(error: std::io::Error) -> CodeGenerationRetentionErrorV1 {
    if error.kind() == std::io::ErrorKind::NotFound {
        CodeGenerationRetentionErrorV1::GenerationStoreBusy
    } else {
        storage(error)
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod active_pointer_bounds_tests {
    #[cfg(unix)]
    use std::os::unix::ffi::OsStrExt;

    use super::*;

    #[test]
    fn oversized_json_pointer_is_refused_by_the_real_retention_planner() {
        let temp = tempfile::tempdir().unwrap();
        fixture::write_generation_store_fixture(temp.path(), 1);
        let path = temp.path().join(ACTIVE_POINTER_FILE);
        let original = std::fs::read(&path).unwrap();
        assert!(read_active_pointer(temp.path()).is_ok());

        // Trailing JSON whitespace made the previous unbounded read accept
        // an arbitrarily large but otherwise valid publication pointer.
        let mut padded = original;
        padded.resize(MAX_DURABLE_PUBLICATION_POINTER_BYTES_V1 as usize + 1, b' ');
        assert!(serde_json::from_slice::<DurablePublicationPointerV1>(&padded).is_ok());
        std::fs::write(&path, &padded).unwrap();

        assert!(matches!(
            read_active_pointer(temp.path()),
            Err(CodeGenerationRetentionErrorV1::UnsafeState(_))
        ));
        let mut remaining_entries = 128;
        assert!(matches!(
            plan_code_generation_retention_with_verification_budgeted_cancellable(
                temp.path(),
                &BTreeSet::new(),
                GenerationDigestVerificationV1::MetadataOnly,
                None,
                &mut remaining_entries,
                &|| false,
            ),
            Err(CodeGenerationRetentionErrorV1::UnsafeState(_))
        ));
        assert_eq!(
            remaining_entries, 128,
            "refusal must precede directory inventory"
        );
        assert_eq!(std::fs::read(&path).unwrap(), padded);
    }

    #[cfg(unix)]
    #[test]
    fn sparse_multigigabyte_pointer_and_foreign_symlink_fail_without_adoption() {
        let temp = tempfile::tempdir().unwrap();
        fixture::write_generation_store_fixture(temp.path(), 1);
        let path = temp.path().join(ACTIVE_POINTER_FILE);
        let foreign = temp.path().join("foreign-pointer.json");
        let genuine = std::fs::read(&path).unwrap();
        std::fs::rename(&path, &foreign).unwrap();
        std::os::unix::fs::symlink(&foreign, &path).unwrap();

        assert!(matches!(
            read_active_pointer(temp.path()),
            Err(CodeGenerationRetentionErrorV1::UnsafeState(_))
        ));
        assert_eq!(std::fs::read(&foreign).unwrap(), genuine);

        std::fs::remove_file(&path).unwrap();
        std::fs::File::create(&path)
            .unwrap()
            .set_len(15 * 1024 * 1024 * 1024)
            .unwrap();
        assert!(matches!(
            read_active_pointer(temp.path()),
            Err(CodeGenerationRetentionErrorV1::UnsafeState(_))
        ));

        // The same held-file reader opens nonblocking, so a substituted FIFO
        // cannot strand a retention or report worker waiting for a writer.
        std::fs::remove_file(&path).unwrap();
        let name = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        assert!(matches!(
            read_active_pointer(temp.path()),
            Err(CodeGenerationRetentionErrorV1::UnsafeState(_))
        ));
        assert_eq!(std::fs::read(&foreign).unwrap(), genuine);
    }
}
