//! Daemon Hook V2 replay consumer.
//!
//! Owns the per-project sweep, delivery-receipt drain, and pending-work
//! admission. Host-spool replay itself lives in `tracedecay-hooks` and is
//! invoked with an already-admitted spool plus the project's wire identity.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, PoisonError, Weak};
use std::time::Duration;

use tracedecay_contracts::retrieval::{
    StatusHookReplayFailureV1, StatusHookReplaySpoolV1, StatusHookReplayV1,
};
use tracedecay_contracts::{ApplicationContractError, HookOrchestrationAdmissionV1};
use tracedecay_domain::NativeHostIdentityV1;
use tracedecay_domain::UtcMicros;
use tracedecay_domain::canonical_text::encode_lowercase_hex;
use tracedecay_global_db::DeliverySourceReceiptReadV1;
use tracedecay_hooks::{
    HookDeliveryReceiptSpoolV1, HookDeliverySourceReceiptV1, HookEventEnvelopeV2,
    HookReplayAdmissionOutcomeV1, HookReplayPassReportV1, HookScopeBindingV1, HookSpoolConfigV1,
    HookSpoolV1, admit_replayed_envelope_with_authoritative_session, drain_host_spool_once,
    envelope_identity_hash16, hook_v2_spool_root, published_hook_scope_binding,
};
use tracedecay_runtime_core::path_safety::{canonical_existing_identity, plain_host_path};
use tracedecay_runtime_core::{git_open, git_repository, scope_identity};

use tracedecay_mcp::handlers::hook_runtime::{
    HookV2AdmissionOutcomeV1, admit_hook_v2_replayed_envelope_with_lifecycle,
    hook_v2_pending_work_envelopes, supersede_hook_v2_pending_work,
};

mod spool_opener;
mod spool_watch;

#[cfg(not(unix))]
pub(in crate::daemon) use spool_opener::PortableSpoolOpenerOwners;
pub(in crate::daemon) use spool_opener::spawn_spooled_hook_opener;

/// The longest a retained record or receipt waits for its next delivery
/// attempt. Every append and receipt publication wakes the drain, and startup
/// opens every project holding either, so this sweep only retries work a pass
/// retained (for example a settlement the authority refused), a spool a pass
/// could not drain, or a wake the spool watch could not deliver.
const REPLAY_INTERVAL: Duration = Duration::from_secs(30);

/// Whether a spool root is absent. Only a missing root is an empty spool;
/// any other unreadable state is the drain's failure to report.
fn spool_root_absent(root: &Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(root) {
        Ok(_) => Ok(false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // Windows collapses ENOTDIR into ERROR_PATH_NOT_FOUND, so a path
            // through a regular file also reports NotFound; absence is only
            // honest once no existing ancestor is a non-directory.
            let mut ancestor = root.parent();
            while let Some(path) = ancestor {
                match std::fs::symlink_metadata(path) {
                    Ok(meta) if !meta.is_dir() => {
                        return Err(format!(
                            "hook spool root could not be inspected: {} is not a directory",
                            path.display()
                        ));
                    }
                    Ok(_) => return Ok(true),
                    Err(_) => ancestor = path.parent(),
                }
            }
            Ok(true)
        }
        Err(error) => Err(format!("hook spool root could not be inspected: {error}")),
    }
}

/// First redrive backoff (microseconds); doubles per unresolved attempt.
const PENDING_WORK_REDRIVE_BASE_MICROS: i64 = 30 * 1000 * 1000;
/// Maximum redrive backoff (microseconds).
const PENDING_WORK_REDRIVE_MAX_MICROS: i64 = 60 * 60 * 1000 * 1000;

/// The replay consumer owns pacing, while the admission ledger owns whether
/// work is still owed. Retiring the consumer releases its pacing state.
#[derive(Default)]
struct PendingWorkRedriveGate {
    state: BTreeMap<(NativeHostIdentityV1, [u8; 16]), PendingWorkRedriveState>,
}

struct PendingWorkRedriveState {
    attempts: u32,
    next_eligible_micros: i64,
    cause: &'static str,
}

fn pending_work_redrive_backoff(attempts: u32) -> i64 {
    let shift = attempts.saturating_sub(1).min(12);
    PENDING_WORK_REDRIVE_BASE_MICROS
        .saturating_mul(1_i64 << shift)
        .min(PENDING_WORK_REDRIVE_MAX_MICROS)
}

/// An admitted event whose orchestrator has not mounted yet. Production
/// registers one per open project once a complete code-index generation
/// exists, so this work waits rather than fails.
const AWAITING_ORCHESTRATOR: &str = "awaits the project's hook orchestrator. Open the originating checkout and run tracedecay sync to reconcile its code index.";

/// A complete Git census is required before absence can settle durable work.
/// The primary is independent of which sibling currently owns the shared
/// replay consumer.
struct ReplayWorktrees {
    repository: [u8; 16],
    primary: [u8; 16],
    linked: BTreeSet<[u8; 16]>,
    watch_linked: bool,
}

impl ReplayWorktrees {
    fn read(graph: &tracedecay_project::project::TraceDecay) -> Option<Self> {
        let root = canonical_existing_identity(graph.project_root()).ok()?;
        let root = root.as_path();
        let topology = git_repository::repository_topology(root).ok()?;
        if plain_host_path(topology.worktree_root.as_deref()?) != root {
            return None;
        }
        let primary = if topology.git_dir == topology.common_dir {
            root.to_path_buf()
        } else {
            tracedecay_runtime_core::worktree::primary_checkout_root(
                root,
                Some(&topology.common_dir),
            )?
        };
        let locator = |path: &Path| {
            scope_identity::worktree_id_for(path)
                .map(|id| envelope_identity_hash16("worktree", id.as_str()))
                .map_err(std::io::Error::other)
        };
        let primary = locator(&primary).ok()?;
        let repo = git_open::open(root).ok()?;
        let id = scope_identity::repository_id_for_common_dir(&topology.common_dir).ok()?;
        let mut linked = BTreeSet::new();
        git_open::visit_linked_worktrees(&repo, |_, path| {
            linked.insert(locator(path)?);
            Ok(())
        })
        .ok()?;
        Some(Self {
            repository: envelope_identity_hash16("repository", id.as_str()),
            primary,
            linked,
            watch_linked: graph.get_config().sync.watch_linked_worktrees,
        })
    }

    fn cannot_run(&self, envelope: &HookEventEnvelopeV2) -> bool {
        envelope.repository_id == self.repository
            && envelope.worktree_id != self.primary
            && (!self.watch_linked || !self.linked.contains(&envelope.worktree_id))
    }
}

async fn settle_obsolete_worktree_work(
    graph: &tracedecay_project::project::TraceDecay,
    host: NativeHostIdentityV1,
    now: UtcMicros,
    pending: Vec<HookEventEnvelopeV2>,
    sweep: &mut HookReplaySweepV1,
) -> Vec<HookEventEnvelopeV2> {
    if pending.is_empty() {
        return pending;
    }
    let Some(worktrees) = ReplayWorktrees::read(graph) else {
        return pending;
    };
    let (obsolete, retained): (Vec<_>, Vec<_>) = pending
        .into_iter()
        .partition(|envelope| worktrees.cannot_run(envelope));
    if !obsolete.is_empty() {
        let count = obsolete.len();
        let data_root = graph.hook_store_layout().data_root.clone();
        let settlement = tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
            supersede_hook_v2_pending_work(&data_root, host, &obsolete, now)
                .map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())
        .and_then(|result| result);
        match settlement {
            Ok(()) => tracing::debug!(
                host = host.hook_key(),
                count,
                "settled hook work for removed or disabled linked worktrees"
            ),
            Err(cause) => sweep.fail(host, StatusHookReplaySpoolV1::PendingWork, cause),
        }
    }
    retained
}

/// The cause a pending-work redrive left its producer work owed, or `None`
/// when the normal driver admitted or settled it.
fn unresolved_pending_work(outcome: &HookV2AdmissionOutcomeV1) -> Option<&'static str> {
    match outcome {
        HookV2AdmissionOutcomeV1::Admitted {
            orchestration: HookOrchestrationAdmissionV1::Backpressured,
            ..
        }
        | HookV2AdmissionOutcomeV1::Backpressured => Some("was backpressured"),
        HookV2AdmissionOutcomeV1::Admitted {
            orchestration: HookOrchestrationAdmissionV1::Unavailable,
            ..
        } => Some(AWAITING_ORCHESTRATOR),
        HookV2AdmissionOutcomeV1::Unavailable => Some("was unavailable"),
        HookV2AdmissionOutcomeV1::Admitted {
            orchestration:
                HookOrchestrationAdmissionV1::Enqueued
                | HookOrchestrationAdmissionV1::UnsupportedTrigger,
            ..
        }
        | HookV2AdmissionOutcomeV1::ExactDuplicate { .. } => None,
        HookV2AdmissionOutcomeV1::Conflict => Some("conflicted with an earlier admission"),
        HookV2AdmissionOutcomeV1::CatchupRequired => Some("requires binding catch-up"),
    }
}

fn replay_admission_outcome(outcome: HookV2AdmissionOutcomeV1) -> HookReplayAdmissionOutcomeV1 {
    match outcome {
        HookV2AdmissionOutcomeV1::Admitted { .. } => HookReplayAdmissionOutcomeV1::Admitted,
        HookV2AdmissionOutcomeV1::ExactDuplicate { .. } => {
            HookReplayAdmissionOutcomeV1::ExactDuplicate
        }
        HookV2AdmissionOutcomeV1::Conflict => HookReplayAdmissionOutcomeV1::Conflict,
        HookV2AdmissionOutcomeV1::CatchupRequired => HookReplayAdmissionOutcomeV1::CatchupRequired,
        HookV2AdmissionOutcomeV1::Backpressured => HookReplayAdmissionOutcomeV1::Backpressured,
        HookV2AdmissionOutcomeV1::Unavailable => HookReplayAdmissionOutcomeV1::Unavailable,
    }
}

/// Settles and releases one host's delivery receipts. The drain shares the
/// spool with hook callbacks, which write it while the daemon is down; a
/// drain woken by a publication waits out the publishing writer. A receipt
/// that is not settled stays durable for the next sweep, and the failure
/// names its cause. `Ok(true)` means a full batch settled and receipts
/// remain behind it.
#[tracing::instrument(name = "daemon.hook_replay.receipt_drain", level = "trace", skip_all)]
async fn drain_hook_delivery_receipts(
    data_root: &Path,
    host: NativeHostIdentityV1,
    authority: &tracedecay_application::observability::DeliverySettlementAuthorityV1,
) -> Result<bool, String> {
    let root = tracedecay_hooks::hook_delivery_receipt_spool_root(data_root, host);
    if spool_root_absent(&root)? {
        return Ok(false);
    }
    let batch = usize::from(tracedecay_hooks::MAX_REPLAY_BATCH_RECORDS);
    let open = || {
        HookDeliveryReceiptSpoolV1::open(&root, tracedecay_hooks::HOOK_SYNCHRONOUS_BUDGET)
            .map_err(|error| error.to_string())
    };
    let receipts = open()?.pending(batch).map_err(|error| error.to_string())?;
    let full_batch = receipts.len() >= batch;

    let mut settled = Vec::new();
    let mut unsettled = None;
    for receipt in receipts {
        let receipt_hex = encode_lowercase_hex(&receipt.receipt_id);
        let source_receipt_ref = format!("hook:delivery:{receipt_hex}");
        let settlement = async {
            // A retry after spool acknowledgement has fresh wall-clock evidence
            // but the same logical key. Replay the durable settlement, keeping
            // exact database identity and its first timestamps authoritative.
            if let Some(DeliverySourceReceiptReadV1::Settled(stored)) =
                authority.attempt_for_receipt(&source_receipt_ref).await?
            {
                let stored = HookDeliverySourceReceiptV1::new(stored)
                    .map_err(|error| ApplicationContractError::Domain(error.to_string()))?;
                if !stored.same_identity(&receipt) {
                    return Err(ApplicationContractError::Domain(
                        "hook delivery source receipt identity conflict".to_owned(),
                    ));
                }
                return authority.settle(&stored.settlement).await.map(drop);
            }
            authority
                .begin_receipted(&receipt.settlement.attempt, &source_receipt_ref)
                .await?;
            authority.settle(&receipt.settlement).await.map(drop)
        }
        .await;
        match settlement {
            // A successful durable settlement is enough to release the source
            // receipt.  Early recipients legitimately return `observability: None`
            // while their fan-out census is partial; only the final recipient
            // emits the complete owner fact.  Retaining those partial files would
            // replay immutable attempts forever after the database already owns
            // them.
            Ok(()) => settled.push(receipt.receipt_id),
            Err(error) => {
                unsettled.get_or_insert_with(|| format!("delivery settlement failed: {error}"));
            }
        }
    }
    if !settled.is_empty() {
        open()?
            .acknowledge_many(&settled)
            .map_err(|error| error.to_string())?;
    }
    if let Some(cause) = unsettled {
        return Err(cause);
    }
    if !full_batch {
        return Ok(false);
    }
    HookDeliveryReceiptSpoolV1::has_receipts(&root).map_err(|error| error.to_string())
}

/// What one sweep over every host left behind.
#[derive(Default)]
struct HookReplaySweepV1 {
    /// A pass settled a full batch of records or receipts, so the next sweep
    /// runs at once.
    more_pending: bool,
    failures: Vec<StatusHookReplayFailureV1>,
    /// Owed work that only waits for its orchestrator to mount.
    waiting: Vec<StatusHookReplayFailureV1>,
}

impl HookReplaySweepV1 {
    fn fail(&mut self, host: NativeHostIdentityV1, spool: StatusHookReplaySpoolV1, cause: String) {
        tracing::warn!(host = host.hook_key(), ?spool, %cause, "hook spool drain failed");
        self.failures
            .push(StatusHookReplayFailureV1 { host, spool, cause });
    }
}

#[tracing::instrument(name = "daemon.hook_replay.sweep", level = "trace", skip_all)]
async fn drain_all_hosts(
    graph: &tracedecay_project::project::TraceDecay,
    data_root: &Path,
    delivery_settlements: &tracedecay_application::observability::DeliverySettlementAuthorityV1,
    project_sessions: &tracedecay_global_db::RegisteredGlobalDb,
    background_cpu: &Arc<tracedecay_runtime_core::background_cpu::ProcessBackgroundCpuV1>,
    redrive_gate: &mut PendingWorkRedriveGate,
) -> HookReplaySweepV1 {
    let mut sweep = HookReplaySweepV1::default();
    let project_id =
        tracedecay_agent_hosts::hooks::hook_project_id_for_layout(graph.hook_store_layout());
    for host in tracedecay_agent_hosts::hooks::NATIVE_HOOK_HOSTS {
        let now = hook_replay_now();
        match drain_hook_delivery_receipts(data_root, *host, delivery_settlements).await {
            Ok(more) => sweep.more_pending |= more,
            Err(cause) => sweep.fail(*host, StatusHookReplaySpoolV1::DeliveryReceipts, cause),
        }
        // Retained admission order precedes richer, as-yet-unadmitted host records.
        // An event missing its own lifecycle remains owed until its spool copy
        // supplies that prerequisite.
        Box::pin(redrive_pending_work(
            graph,
            *host,
            now,
            &mut sweep,
            project_sessions,
            background_cpu,
            redrive_gate,
        ))
        .await;
        let report = match Box::pin(drain_admitted_host_spool(
            *host,
            project_id,
            now,
            graph,
            project_sessions,
            background_cpu,
        ))
        .await
        {
            Ok(report) => report,
            Err(cause) => {
                sweep.fail(*host, StatusHookReplaySpoolV1::Records, cause);
                None
            }
        };
        if let Some(report) = report
            && (report.committed > 0 || report.duplicates > 0 || report.tombstoned > 0)
        {
            tracing::debug!(
                event = "hook_v2_replay_pass",
                host = host.hook_key(),
                committed = report.committed,
                duplicates = report.duplicates,
                tombstoned = report.tombstoned,
                retained = report.retained,
                "hook V2 replay pass completed"
            );
            // A pass settles a bounded batch; records behind it replay now,
            // not a full interval later.
            match HookSpoolV1::has_records(&hook_v2_spool_root(data_root, *host)) {
                Ok(more) => sweep.more_pending |= more,
                Err(error) => {
                    sweep.fail(*host, StatusHookReplaySpoolV1::Records, error.to_string());
                }
            }
        }
    }
    sweep
}

/// Redrives the producer work `host`'s admission ledger still owes. Work a
/// redrive cannot admit stays owed, and the sweep names it.
async fn redrive_pending_work(
    graph: &tracedecay_project::project::TraceDecay,
    host: NativeHostIdentityV1,
    now: UtcMicros,
    sweep: &mut HookReplaySweepV1,
    project_sessions: &tracedecay_global_db::RegisteredGlobalDb,
    background_cpu: &Arc<tracedecay_runtime_core::background_cpu::ProcessBackgroundCpuV1>,
    redrive_gate: &mut PendingWorkRedriveGate,
) {
    let data_root = &graph.hook_store_layout().data_root;
    let project_id =
        tracedecay_agent_hosts::hooks::hook_project_id_for_layout(graph.hook_store_layout());
    let mut pending_work = match hook_v2_pending_work_envelopes(data_root, host, now) {
        Ok(pending_work) => pending_work,
        Err(error) => {
            sweep.fail(
                host,
                StatusHookReplaySpoolV1::PendingWork,
                error.to_string(),
            );
            return;
        }
    };
    pending_work
        .retain(|envelope| project_id.is_none_or(|project_id| envelope.project_id == project_id));
    let pending_work = if project_id.is_some() {
        settle_obsolete_worktree_work(graph, host, now, pending_work, sweep).await
    } else {
        pending_work
    };
    let pending_ids: BTreeSet<_> = pending_work
        .iter()
        .map(|envelope| envelope.event_id)
        .collect();
    redrive_gate
        .state
        .retain(|(entry_host, event_id), _| *entry_host != host || pending_ids.contains(event_id));
    let mut owed = 0_usize;
    let mut owed_cause = None;
    let mut only_awaiting_orchestrator = true;
    let mut attempted = false;
    for envelope in pending_work {
        let event_key = (host, envelope.event_id);
        if let Some(state) = redrive_gate.state.get(&event_key)
            && state.next_eligible_micros > now.0
        {
            // Backoff is unresolved work, not a drained ledger. Keep its last
            // typed cause visible without warning again before another attempt.
            owed += 1;
            owed_cause.get_or_insert(state.cause);
            only_awaiting_orchestrator &= state.cause == AWAITING_ORCHESTRATOR;
            continue;
        }
        attempted = true;
        // Transient prerequisites can recover during this consumer's lifetime.
        // Only the canonical driver/ledger can settle or expire the obligation.
        let outcome = admit_replayed_envelope_with_authoritative_session(
            envelope,
            None,
            |project_id, worktree_id, protected_session_id| async move {
                tracedecay_daemon_service::context_scout_lifecycle::lookup_registered_context_scout_native_session(
                    project_id,
                    worktree_id,
                    protected_session_id,
                )
                .await
            },
            |envelope, native_session_id| async move {
                admit_hook_v2_replayed_envelope_with_lifecycle(
                    graph, &envelope, native_session_id, None,
                    project_sessions, background_cpu, hook_replay_now(),
                ).await
            },
        )
        .await;
        if let Some(cause) = unresolved_pending_work(&outcome) {
            owed += 1;
            owed_cause.get_or_insert(cause);
            only_awaiting_orchestrator &= cause == AWAITING_ORCHESTRATOR;
            let state = redrive_gate
                .state
                .entry(event_key)
                .or_insert(PendingWorkRedriveState {
                    attempts: 0,
                    next_eligible_micros: now.0,
                    cause,
                });
            state.attempts = state.attempts.saturating_add(1);
            state.next_eligible_micros = now
                .0
                .saturating_add(pending_work_redrive_backoff(state.attempts));
            state.cause = cause;
        } else {
            redrive_gate.state.remove(&event_key);
        }
    }
    if let Some(cause) = owed_cause {
        let cause = format!(
            "{owed} pending producer work obligation(s) remain unresolved; the first {cause}"
        );
        if only_awaiting_orchestrator {
            sweep.waiting.push(StatusHookReplayFailureV1 {
                host,
                spool: StatusHookReplaySpoolV1::PendingWork,
                cause,
            });
        } else if attempted {
            sweep.fail(host, StatusHookReplaySpoolV1::PendingWork, cause);
        } else {
            sweep.failures.push(StatusHookReplayFailureV1 {
                host,
                spool: StatusHookReplaySpoolV1::PendingWork,
                cause,
            });
        }
    }
}

/// Replays one host's spooled records, or `None` when it holds none.
async fn drain_admitted_host_spool(
    host: NativeHostIdentityV1,
    project_id: Option<[u8; 16]>,
    now: UtcMicros,
    graph: &tracedecay_project::project::TraceDecay,
    project_sessions: &tracedecay_global_db::RegisteredGlobalDb,
    background_cpu: &Arc<tracedecay_runtime_core::background_cpu::ProcessBackgroundCpuV1>,
) -> Result<Option<HookReplayPassReportV1>, String> {
    let data_root = &graph.hook_store_layout().data_root;
    let root = hook_v2_spool_root(data_root, host);
    // An absent/empty records file needs neither recovery nor replay, so do
    // not acquire the cross-process writer lease merely to prove it again.
    // A hook that appends after this observation publishes its record and
    // wakes the next sweep; non-empty spools still take the lease before
    // interpreting acknowledgement or recovery state.
    if spool_root_absent(&root)?
        || !HookSpoolV1::has_records(&root).map_err(|error| error.to_string())?
    {
        return Ok(None);
    }
    let project_id =
        project_id.ok_or_else(|| "the project layout has no hook project identity".to_owned())?;
    // Sibling worktrees share this data root with their own bindings: resolve
    // each record against the binding its worktree published rather than this
    // graph's alone, caching the published lookup once per worktree per pass.
    let mut resolved_bindings =
        std::collections::HashMap::<[u8; 16], Option<HookScopeBindingV1>>::new();
    let mut resolve_binding = |worktree_id: [u8; 16]| {
        resolved_bindings
            .entry(worktree_id)
            .or_insert_with(|| published_hook_scope_binding(data_root, worktree_id, host, now))
            .clone()
    };
    let pass = Box::pin(drain_host_spool_once(
            &root,
            HookSpoolConfigV1::stock(host),
            project_id,
            &mut resolve_binding,
            now,
            |envelope, native_lifecycle| async move {
                let lifecycle_for_admission = native_lifecycle.clone();
                replay_admission_outcome(
                    admit_replayed_envelope_with_authoritative_session(
                        envelope,
                        native_lifecycle,
                        |project_id, worktree_id, protected_session_id| async move {
                            tracedecay_daemon_service::context_scout_lifecycle::lookup_registered_context_scout_native_session(
                                project_id,
                                worktree_id,
                                protected_session_id,
                            )
                            .await
                        },
                        |envelope, native_session_id| async move {
                            admit_hook_v2_replayed_envelope_with_lifecycle(
                                graph,
                                &envelope,
                                native_session_id,
                                lifecycle_for_admission,
                                project_sessions,
                                background_cpu,
                                hook_replay_now(),
                            )
                            .await
                        },
                    )
                    .await,
                )
            },
        ))
        .await;
    pass.map(Some).map_err(|error| error.to_string())
}

fn hook_replay_now() -> UtcMicros {
    UtcMicros(
        tracedecay_runtime_core::tracedecay::saturating_utc_now()
            .0
            .max(1),
    )
}

struct RegisteredReplayConsumer {
    graph: Weak<tracedecay_project::project::TraceDecay>,
    delivery_settlements:
        Weak<tracedecay_application::observability::DeliverySettlementAuthorityV1>,
    task: Option<tracedecay_runtime_core::native_runtime::NativeTask<()>>,
    /// This registration's spool wake; its identity is the registration's.
    wake: Arc<tokio::sync::Notify>,
    /// What the last finished sweep left; `None` before the first.
    last_sweep: Option<PublishedSweepV1>,
}

/// The failures and orchestrator waits of one finished sweep.
struct PublishedSweepV1 {
    failures: Vec<StatusHookReplayFailureV1>,
    waiting: Vec<StatusHookReplayFailureV1>,
}

fn registered_replay_roots() -> &'static StdMutex<BTreeMap<PathBuf, RegisteredReplayConsumer>> {
    static ROOTS: OnceLock<StdMutex<BTreeMap<PathBuf, RegisteredReplayConsumer>>> = OnceLock::new();
    ROOTS.get_or_init(|| StdMutex::new(BTreeMap::new()))
}

/// The replay drain of the project whose hook data root is `data_root`, as
/// its consumer's last sweep left it.
pub(crate) fn hook_replay_status(data_root: &Path) -> StatusHookReplayV1 {
    let roots = registered_replay_roots()
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    match roots.get(data_root).map(|consumer| &consumer.last_sweep) {
        None => StatusHookReplayV1::Unowned,
        Some(None) => StatusHookReplayV1::Starting,
        Some(Some(sweep)) if !sweep.failures.is_empty() => StatusHookReplayV1::Failed {
            failures: sweep.failures.clone(),
        },
        Some(Some(sweep)) if !sweep.waiting.is_empty() => StatusHookReplayV1::Waiting {
            waiting: sweep.waiting.clone(),
        },
        Some(Some(_)) => StatusHookReplayV1::Drained,
    }
}

fn publish_sweep(
    data_root: &Path,
    graph: &Weak<tracedecay_project::project::TraceDecay>,
    failures: Vec<StatusHookReplayFailureV1>,
    waiting: Vec<StatusHookReplayFailureV1>,
) {
    let mut roots = registered_replay_roots()
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if let Some(registered) = roots.get_mut(data_root)
        && Weak::ptr_eq(&registered.graph, graph)
    {
        registered.last_sweep = Some(PublishedSweepV1 { failures, waiting });
    }
}

#[cfg(test)]
pub(crate) fn hook_v2_replay_consumer_registered(data_root: &Path) -> bool {
    registered_replay_roots().lock().is_ok_and(|roots| {
        roots.get(data_root).is_some_and(|consumer| {
            consumer.graph.upgrade().is_some() && consumer.delivery_settlements.upgrade().is_some()
        })
    })
}

/// Start `graph`'s replay consumer for its hook data root. The newest owner
/// of a data root takes it over: a reopen can register while the retiring
/// owner's server still holds the older graph, and that graph's release must
/// not leave the reopened project without a consumer.
pub(crate) fn register_hook_v2_replay_consumer(
    graph: Arc<tracedecay_project::project::TraceDecay>,
    delivery_settlements: Arc<tracedecay_application::observability::DeliverySettlementAuthorityV1>,
    project_sessions: tracedecay_global_db::RegisteredGlobalDbLeaseV1,
    background_cpu: Arc<tracedecay_runtime_core::background_cpu::ProcessBackgroundCpuV1>,
) -> ReplayConsumerStart {
    let data_root = graph.hook_store_layout().data_root.clone();
    let project_root = graph.project_root().to_path_buf();
    let graph = Arc::downgrade(&graph);
    let delivery_settlements = Arc::downgrade(&delivery_settlements);
    let wake = Arc::new(tokio::sync::Notify::new());
    let task_data_root = data_root.clone();
    let task_graph = graph.clone();
    let task_delivery_settlements = delivery_settlements.clone();
    let task_project_sessions = project_sessions;
    let task_background_cpu = background_cpu;
    let task_wake = Arc::clone(&wake);
    // The task is spawned before the registry changes and held at `start`
    // until it is registered, so a runtime that refuses it leaves the data
    // root's running consumer in place.
    let (start, started) = tokio::sync::oneshot::channel::<()>();
    let consumer = async move {
        if started.await.is_err() {
            return;
        }
        let mut redrive_gate = PendingWorkRedriveGate::default();
        loop {
            let (Some(graph_owner), Some(delivery_settlements)) =
                (task_graph.upgrade(), task_delivery_settlements.upgrade())
            else {
                break;
            };
            let sweep = Box::pin(drain_all_hosts(
                &graph_owner,
                &task_data_root,
                delivery_settlements.as_ref(),
                &task_project_sessions,
                &task_background_cpu,
                &mut redrive_gate,
            ))
            .await;
            drop(graph_owner);
            drop(delivery_settlements);
            // A sweep that leaves a backlog for the next one is not a
            // finished drain; only its failures are worth publishing early.
            if !sweep.more_pending || !sweep.failures.is_empty() {
                publish_sweep(&task_data_root, &task_graph, sweep.failures, sweep.waiting);
            }
            if sweep.more_pending {
                tokio::task::yield_now().await;
                continue;
            }
            // Retained records and failed spools wait at most this interval
            // for their next attempt; a hook append wakes the drain sooner. Keep
            // the pacing WAIT separate from sweep WORK.
            let timer = tracing::Instrument::instrument(
                async {
                    tokio::select! {
                        slept = tracedecay_runtime_core::native_runtime::sleep_until(
                            std::time::Instant::now() + REPLAY_INTERVAL,
                        ) => slept,
                        () = task_wake.notified() => Ok(()),
                    }
                },
                tracing::trace_span!("daemon.hook_replay.interval_wait"),
            )
            .await;
            if let Err(error) = timer {
                // Without a timer every wait would return at once and spin.
                tracing::error!(event = "hook_replay_timer_unavailable", %error);
                break;
            }
        }
        release_replay_registration(&task_data_root, &task_wake);
    };
    let task = match tracedecay_runtime_core::native_runtime::NativeTask::spawn(consumer) {
        Ok(task) => task,
        Err(error) => {
            tracing::warn!(%error, data_root = %data_root.display(), "hook replay consumer not admitted");
            return ReplayConsumerStart::RuntimeUnavailable;
        }
    };
    let displaced = match registered_replay_roots().lock() {
        Ok(mut roots) => {
            // A provenance restamp keeps the graph but replaces its settlement
            // frontend. The consumer must follow both current owners.
            if roots.get(&data_root).is_some_and(|consumer| {
                Weak::ptr_eq(&consumer.graph, &graph)
                    && Weak::ptr_eq(&consumer.delivery_settlements, &delivery_settlements)
                    && consumer.graph.upgrade().is_some()
                    && consumer.delivery_settlements.upgrade().is_some()
            }) {
                return ReplayConsumerStart::AlreadyRunning;
            }
            roots.insert(
                data_root.clone(),
                RegisteredReplayConsumer {
                    graph,
                    delivery_settlements,
                    task: Some(task),
                    wake: Arc::clone(&wake),
                    last_sweep: None,
                },
            )
        }
        Err(_) => return ReplayConsumerStart::RegistryPoisoned,
    };
    if let Some(task) = displaced.and_then(|consumer| consumer.task) {
        task.abort();
    }
    spool_watch::attach_consumer(&data_root, &project_root, Arc::clone(&wake));
    let _ = start.send(());
    ReplayConsumerStart::Started
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ReplayConsumerStart {
    Started,
    /// This graph and settlement authority already drain the data root.
    AlreadyRunning,
    /// The native runtime refused the consumer; the registry is unchanged.
    RuntimeUnavailable,
    RegistryPoisoned,
}

/// Detaches the consumer woken by `wake` and drops its registration, unless a
/// newer consumer already took `data_root` over.
fn release_replay_registration(data_root: &Path, wake: &Arc<tokio::sync::Notify>) {
    spool_watch::detach_consumer(data_root, wake);
    if let Ok(mut roots) = registered_replay_roots().lock()
        && roots
            .get(data_root)
            .is_some_and(|registered| Arc::ptr_eq(&registered.wake, wake))
    {
        roots.remove(data_root);
    }
}

/// Stop and join whichever replay consumer owns `data_root`. For daemon
/// shutdown and project deletion, which end every owner of the data root.
pub(crate) async fn shutdown_hook_v2_replay_consumer(data_root: &Path) {
    stop_replay_consumer(data_root, None).await;
}

/// Stop and join `owner`'s replay consumer before releasing its graph. A
/// newer owner's consumer for the same data root keeps running.
pub(crate) async fn retire_hook_v2_replay_consumer(
    data_root: &Path,
    owner: &Weak<tracedecay_project::project::TraceDecay>,
) {
    stop_replay_consumer(data_root, Some(owner)).await;
}

async fn stop_replay_consumer(
    data_root: &Path,
    owner: Option<&Weak<tracedecay_project::project::TraceDecay>>,
) {
    let consumer = {
        let mut roots = registered_replay_roots()
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let owned = roots.get(data_root).is_some_and(|registered| {
            owner.is_none_or(|owner| Weak::ptr_eq(&registered.graph, owner))
        });
        owned.then(|| roots.remove(data_root)).flatten()
    };
    let Some(consumer) = consumer else {
        return;
    };
    spool_watch::detach_consumer(data_root, &consumer.wake);
    if let Some(task) = consumer.task {
        task.abort();
        let _ = task.await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_work_redrive_backoff_doubles_then_caps() {
        assert_eq!(pending_work_redrive_backoff(1), 30 * 1000 * 1000);
        assert_eq!(pending_work_redrive_backoff(2), 60 * 1000 * 1000);
        assert_eq!(pending_work_redrive_backoff(5), 480 * 1000 * 1000);
        assert_eq!(
            pending_work_redrive_backoff(40),
            PENDING_WORK_REDRIVE_MAX_MICROS,
            "the backoff must cap at the maximum"
        );
    }

    #[test]
    fn only_an_admitted_redrive_settles_pending_work() {
        let duplicate = HookV2AdmissionOutcomeV1::ExactDuplicate {
            context_scout_address: None,
            ready_guidance: serde_json::Value::Null,
        };
        assert_eq!(unresolved_pending_work(&duplicate), None);
        for (outcome, cause) in [
            (HookV2AdmissionOutcomeV1::Unavailable, "was unavailable"),
            (HookV2AdmissionOutcomeV1::Backpressured, "was backpressured"),
            (
                HookV2AdmissionOutcomeV1::CatchupRequired,
                "requires binding catch-up",
            ),
            (
                HookV2AdmissionOutcomeV1::Conflict,
                "conflicted with an earlier admission",
            ),
        ] {
            assert_eq!(unresolved_pending_work(&outcome), Some(cause));
        }
    }

    #[tokio::test]
    async fn replay_settles_removed_and_disabled_worktree_debt_and_retains_primary_debt() {
        use crate::test_support::git::git;
        use tracedecay_hooks::{
            HookAdmissionLedgerLimitsV1, HookAdmissionLedgerV1, HookBoundaryV1, HookEventV2,
            HookOrderingV1,
        };
        use tracedecay_mcp::handlers::hook_runtime::daemon_mint_hook_v2_envelope;

        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        let sibling = temp.path().join("sibling");
        let disabled = temp.path().join("disabled");
        std::fs::create_dir(&project).unwrap();
        git(&project, &["init", "-q", "-b", "main"]);
        git(&project, &["commit", "-q", "--allow-empty", "-m", "seed"]);
        for (branch, path) in [("sibling", &sibling), ("disabled", &disabled)] {
            git(
                &project,
                &[
                    "worktree",
                    "add",
                    "-q",
                    "-b",
                    branch,
                    path.to_str().unwrap(),
                ],
            );
        }
        let (fixture, graph, _) = replay_owner_fixture_at(temp, project.clone()).await;
        let data_root = &graph.hook_store_layout().data_root;
        let host = NativeHostIdentityV1::ClaudeCode;
        let now = hook_replay_now();
        let hook_runtime = crate::hook_runtime(tracedecay_runtime_core::config::ProfileRoot::new(
            fixture._temp.path().join("profile"),
        ));
        let mut sibling_layout = graph.hook_store_layout().clone();
        sibling_layout.project_root = sibling.clone();
        tracedecay_agent_hosts::hooks::publish_hook_bindings(&hook_runtime, &sibling_layout)
            .unwrap();
        let mut disabled_layout = sibling_layout.clone();
        disabled_layout.project_root = disabled;
        tracedecay_agent_hosts::hooks::publish_hook_bindings(&hook_runtime, &disabled_layout)
            .unwrap();
        let envelope = |layout, event_id| {
            let worktree =
                tracedecay_agent_hosts::hooks::hook_worktree_id_for_layout(&hook_runtime, layout)
                    .unwrap();
            let binding =
                published_hook_scope_binding(data_root, worktree, host, hook_replay_now()).unwrap();
            HookEventEnvelopeV2 {
                schema_version: tracedecay_hooks::HOOK_EVENT_SCHEMA_VERSION,
                event_id: [event_id; 16],
                producer: host,
                protected_session_id: [9; 32],
                project_id: binding.project_id,
                repository_id: binding.repository_id,
                worktree_id: binding.worktree_id,
                worktree_epoch: binding.worktree_epoch,
                binding_token: binding.binding_token,
                ordering: HookOrderingV1::Unknown,
                observed_at: now,
                event: HookEventV2::SessionBoundary {
                    boundary: HookBoundaryV1::TurnComplete,
                },
            }
        };
        let removed = envelope(&sibling_layout, 1);
        let primary = envelope(graph.hook_store_layout(), 2);
        let disabled = envelope(&disabled_layout, 3);
        {
            let (mut ledger, _) = HookAdmissionLedgerV1::open(
                data_root
                    .join(tracedecay_hooks::PROJECT_HOOK_ADMISSIONS_DIR)
                    .join(host.hook_key()),
                host,
                HookAdmissionLedgerLimitsV1::stock(),
                now,
            )
            .unwrap();
            for event in [&removed, &primary, &disabled] {
                ledger
                    .stage_admission(
                        &daemon_mint_hook_v2_envelope(event),
                        Some(event),
                        None,
                        Some(0),
                        now,
                    )
                    .unwrap()
                    .commit
                    .wait()
                    .unwrap();
            }
        }
        assert_eq!(
            hook_v2_pending_work_envelopes(data_root, host, hook_replay_now())
                .unwrap()
                .len(),
            3
        );
        git(&project, &["worktree", "remove", sibling.to_str().unwrap()]);
        let mut inventory = ReplayWorktrees::read(&graph).expect("complete Git worktree inventory");
        assert_eq!(inventory.repository, primary.repository_id);
        assert_eq!(inventory.primary, primary.worktree_id);
        assert!(!inventory.watch_linked);
        assert!(inventory.cannot_run(&disabled));
        inventory.watch_linked = true;
        assert!(inventory.cannot_run(&removed));
        assert!(!inventory.cannot_run(&disabled));

        let mut sweep = HookReplaySweepV1::default();
        redrive_pending_work(
            &graph,
            host,
            hook_replay_now(),
            &mut sweep,
            &fixture.project_sessions,
            &fixture.background_cpu,
            &mut PendingWorkRedriveGate::default(),
        )
        .await;
        assert!(sweep.failures.is_empty(), "{:?}", sweep.failures);
        assert_eq!(
            hook_v2_pending_work_envelopes(data_root, host, hook_replay_now()).unwrap(),
            vec![primary.clone()]
        );
        assert_eq!(sweep.waiting.len(), 1);
        assert!(sweep.waiting[0].cause.starts_with("1 pending"));
        for event in [&removed, &disabled] {
            assert!(matches!(
                admit_hook_v2_replayed_envelope_with_lifecycle(
                    &graph,
                    event,
                    None,
                    None,
                    &fixture.project_sessions,
                    &fixture.background_cpu,
                    hook_replay_now(),
                )
                .await,
                HookV2AdmissionOutcomeV1::ExactDuplicate { .. }
            ));
        }
        let next_disabled = HookEventEnvelopeV2 {
            event_id: [4; 16],
            ..disabled
        };
        assert!(matches!(
            admit_hook_v2_replayed_envelope_with_lifecycle(
                &graph,
                &next_disabled,
                None,
                None,
                &fixture.project_sessions,
                &fixture.background_cpu,
                hook_replay_now(),
            )
            .await,
            HookV2AdmissionOutcomeV1::Admitted { .. }
        ));
        assert_eq!(
            hook_v2_pending_work_envelopes(data_root, host, hook_replay_now()).unwrap(),
            vec![primary]
        );
    }

    #[tokio::test]
    async fn pending_edit_waits_for_the_lifecycle_spool_before_settling() {
        let (fixture, graph, _newer) = replay_owner_fixture().await;
        let data_root = &graph.hook_store_layout().data_root;
        let host = NativeHostIdentityV1::KimiCode;
        let project_id =
            tracedecay_agent_hosts::hooks::hook_project_id_for_layout(graph.hook_store_layout())
                .unwrap();
        let now = hook_replay_now();
        let hook_runtime = crate::hook_runtime(tracedecay_runtime_core::config::ProfileRoot::new(
            fixture._temp.path().join("profile"),
        ));
        let project = tracedecay_domain::ProjectId::new(
            graph
                .hook_store_layout()
                .identity
                .project_id
                .clone()
                .unwrap(),
        )
        .unwrap();
        let scope = (hook_runtime.scope_resolver)(graph.project_root(), &project).unwrap();
        let worktree_id = tracedecay_agent_hosts::hooks::hook_worktree_id_for_layout(
            &hook_runtime,
            graph.hook_store_layout(),
        )
        .unwrap();
        let binding = published_hook_scope_binding(data_root, worktree_id, host, now).unwrap();
        let admission_runtime = graph.test_runtime_for_test().unwrap();
        let project_sessions = admission_runtime
            .registered_database_arc(tracedecay_sessions::admission::HostAdmissionScope::Project)
            .unwrap();
        let background_cpu = admission_runtime.background_cpu();
        let mut redrive_gate = PendingWorkRedriveGate::default();
        let lifecycle = tracedecay_hooks::NativeContextScoutLifecycleV1::new(
            "session.replay.edit",
            "call.replay.edit",
            [8; 16],
        )
        .unwrap();
        let envelope = tracedecay_hooks::HookEventEnvelopeV2 {
            schema_version: tracedecay_hooks::HOOK_EVENT_SCHEMA_VERSION,
            event_id: lifecycle.event_id,
            producer: host,
            protected_session_id: tracedecay_agent_hosts::hooks::protected_native_session_id(
                lifecycle.session_id.as_str(),
            ),
            project_id,
            repository_id: binding.repository_id,
            worktree_id: binding.worktree_id,
            worktree_epoch: binding.worktree_epoch,
            binding_token: binding.binding_token,
            ordering: tracedecay_hooks::HookOrderingV1::Unknown,
            observed_at: now,
            event: tracedecay_hooks::HookEventV2::SavedEdit {
                file_id: [9; 16],
                changed_range_count: 1,
            },
        };
        assert_eq!(
            tracedecay_daemon_service::context_scout_lifecycle::register_context_scout_lifecycle_authority(
                project_id,
                binding.worktree_id,
                scope.project_id.clone(),
                scope.worktree_id.clone(),
                &project_sessions,
            ),
            tracedecay_daemon_service::context_scout_lifecycle::AuthorityRegistrationV1::Registered
        );
        let (ran, mut runs) = tokio::sync::mpsc::unbounded_channel();
        let runtime = tracedecay_daemon_service::BoundedHookOrchestratorV1::new(
            1,
            move |request: tracedecay_daemon_service::HookOrchestrationRequestV1, _| {
                let ran = ran.clone();
                async move {
                    if request.trigger
                        == tracedecay_daemon_service::HookOrchestrationTriggerV1::IntentBoundary
                    {
                        assert!(request.lifecycle.is_some());
                    } else {
                        assert_eq!(
                            request.trigger,
                            tracedecay_daemon_service::HookOrchestrationTriggerV1::SavedEdit
                        );
                        ran.send(request.lifecycle).unwrap();
                    }
                }
            },
        )
        .unwrap();
        assert!(
            tracedecay_daemon_service::register_hook_orchestration_runtime(
                project_id,
                binding.worktree_id,
                &runtime,
            )
        );
        // An earlier call establishes the session, but cannot supply this
        // edit's own native call identity when its spool copy is delayed.
        let mut prior_envelope = envelope.clone();
        prior_envelope.event_id = [7; 16];
        prior_envelope.event = tracedecay_hooks::HookEventV2::ToolLifecycle {
            tool_id: [7; 16],
            phase: tracedecay_hooks::HookLifecyclePhaseV1::Completed,
            effect_receipt_id: None,
        };
        let prior_lifecycle = tracedecay_hooks::NativeContextScoutLifecycleV1::new(
            lifecycle.session_id.as_str(),
            "call.replay.previous",
            prior_envelope.event_id,
        )
        .unwrap();
        assert!(matches!(
            admit_hook_v2_replayed_envelope_with_lifecycle(
                &graph,
                &prior_envelope,
                Some(prior_lifecycle.session_id.clone()),
                Some(prior_lifecycle.clone()),
                &project_sessions,
                &background_cpu,
                now,
            )
            .await,
            HookV2AdmissionOutcomeV1::Admitted { .. }
        ));
        assert_eq!(
            tracedecay_daemon_service::context_scout_lifecycle::lookup_registered_context_scout_native_session(
                project_id, binding.worktree_id, envelope.protected_session_id,
            ).await,
            Some(prior_lifecycle.session_id),
        );
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while runtime.active_tasks() != 0
                || !hook_v2_pending_work_envelopes(data_root, host, hook_replay_now())
                    .unwrap()
                    .is_empty()
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        // Commit the edit before its own lifecycle arrives, reproducing the
        // durable state left by a caller cancelled before lifecycle persistence.
        assert!(matches!(
            admit_hook_v2_replayed_envelope_with_lifecycle(
                &graph,
                &envelope,
                Some(lifecycle.session_id.clone()),
                None,
                &project_sessions,
                &background_cpu,
                now
            )
            .await,
            HookV2AdmissionOutcomeV1::Backpressured
        ));
        let pending =
            || hook_v2_pending_work_envelopes(data_root, host, hook_replay_now()).unwrap();
        assert_eq!(pending(), vec![envelope.clone()]);
        let sweep = drain_all_hosts(
            &graph,
            data_root,
            &fixture.settlements,
            &project_sessions,
            &background_cpu,
            &mut redrive_gate,
        )
        .await;
        assert!(
            sweep.failures.iter().any(|failure| failure.host == host
                && failure.spool == StatusHookReplaySpoolV1::PendingWork)
        );
        assert_eq!(pending(), vec![envelope.clone()]);
        assert!(
            runs.try_recv().is_err(),
            "ledger replay must not execute without lifecycle"
        );

        let deferred_sweep = drain_all_hosts(
            &graph,
            data_root,
            &fixture.settlements,
            &project_sessions,
            &background_cpu,
            &mut redrive_gate,
        )
        .await;
        assert!(deferred_sweep.failures.iter().any(|failure| {
            failure.host == host && failure.spool == StatusHookReplaySpoolV1::PendingWork
        }));
        assert_eq!(pending(), vec![envelope.clone()]);
        assert_eq!(redrive_gate.state[&(host, envelope.event_id)].attempts, 1);

        let root = hook_v2_spool_root(data_root, host);
        let (mut spool, _) = HookSpoolV1::open(&root, HookSpoolConfigV1::stock(host), now).unwrap();
        spool
            .append_with_native_lifecycle(envelope.clone(), Some(lifecycle.clone()), &binding, now)
            .unwrap();
        drop(spool);
        drain_all_hosts(
            &graph,
            data_root,
            &fixture.settlements,
            &project_sessions,
            &background_cpu,
            &mut redrive_gate,
        )
        .await;
        let mounted = tokio::time::timeout(Duration::from_secs(10), runs.recv())
            .await
            .unwrap()
            .unwrap()
            .expect("spool replay must mount lifecycle");
        assert_eq!(mounted.session_id, lifecycle.session_id);
        assert_eq!(
            mounted.logical_message_id.as_str(),
            lifecycle.call_id.as_str()
        );
        tokio::time::timeout(Duration::from_secs(10), async {
            while !pending().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("mounted work must settle its ledger obligation");
        assert!(
            runs.try_recv().is_err(),
            "the mounted edit executes exactly once"
        );
        // A known session is NOT proof that another edit's native lifecycle
        // reached the spool. This is the ledger-only redrive regression.
        assert_eq!(
            tracedecay_daemon_service::context_scout_lifecycle::lookup_registered_context_scout_native_session(
                project_id,
                binding.worktree_id,
                envelope.protected_session_id,
            )
            .await,
            Some(lifecycle.session_id.clone())
        );
        tracedecay_daemon_service::unregister_hook_orchestration_runtime(
            project_id,
            binding.worktree_id,
            &runtime,
        );
        let second_lifecycle = tracedecay_hooks::NativeContextScoutLifecycleV1::new(
            "session.replay.edit",
            "call.replay.second",
            [11; 16],
        )
        .unwrap();
        let second_edit = tracedecay_hooks::HookEventEnvelopeV2 {
            event_id: second_lifecycle.event_id,
            observed_at: hook_replay_now(),
            event: tracedecay_hooks::HookEventV2::SavedEdit {
                file_id: [11; 16],
                changed_range_count: 1,
            },
            ..envelope.clone()
        };
        assert!(matches!(
            admit_hook_v2_replayed_envelope_with_lifecycle(
                &graph,
                &second_edit,
                Some(second_lifecycle.session_id.clone()),
                None,
                &project_sessions,
                &background_cpu,
                hook_replay_now(),
            )
            .await,
            HookV2AdmissionOutcomeV1::Backpressured
        ));
        assert_eq!(pending(), vec![second_edit.clone()]);
        assert!(
            runs.try_recv().is_err(),
            "second edit remains owed before its lifecycle"
        );
        assert!(
            tracedecay_daemon_service::register_hook_orchestration_runtime(
                project_id,
                binding.worktree_id,
                &runtime,
            )
        );
        drain_all_hosts(
            &graph,
            data_root,
            &fixture.settlements,
            &project_sessions,
            &background_cpu,
            &mut redrive_gate,
        )
        .await;
        assert_eq!(pending(), vec![second_edit.clone()]);
        assert!(
            runs.try_recv().is_err(),
            "a known session must not settle an edit without its call evidence"
        );
        let (mut second_spool, _) =
            HookSpoolV1::open(&root, HookSpoolConfigV1::stock(host), hook_replay_now()).unwrap();
        second_spool
            .append_with_native_lifecycle(
                second_edit,
                Some(second_lifecycle.clone()),
                &binding,
                hook_replay_now(),
            )
            .unwrap();
        drop(second_spool);
        drain_all_hosts(
            &graph,
            data_root,
            &fixture.settlements,
            &project_sessions,
            &background_cpu,
            &mut redrive_gate,
        )
        .await;
        let second_mounted = tokio::time::timeout(Duration::from_secs(10), runs.recv())
            .await
            .unwrap()
            .unwrap()
            .expect("second spool record must mount its own lifecycle");
        assert_eq!(second_mounted.session_id, second_lifecycle.session_id);
        assert_eq!(
            second_mounted.logical_message_id.as_str(),
            second_lifecycle.call_id.as_str()
        );
        tokio::time::timeout(Duration::from_secs(10), async {
            while !pending().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("second mounted edit must settle its ledger debt");
        assert!(
            runs.try_recv().is_err(),
            "second edit executes exactly once"
        );
        superseded_edit_settles_after_newer_completion(
            &graph,
            &envelope,
            &lifecycle,
            &project_sessions,
            &background_cpu,
            &fixture.settlements,
            &mut runs,
        )
        .await;
        // Claude deliberately omits lifecycle writes while intent is disabled;
        // an acknowledged edit can therefore need ledger-only recovery.
        tracedecay_daemon_service::unregister_hook_orchestration_runtime(
            project_id,
            binding.worktree_id,
            &runtime,
        );
        let claude = NativeHostIdentityV1::ClaudeCode;
        let claude_binding =
            published_hook_scope_binding(data_root, binding.worktree_id, claude, hook_replay_now())
                .unwrap();
        let disabled_edit = tracedecay_hooks::HookEventEnvelopeV2 {
            event_id: [10; 16],
            producer: claude,
            protected_session_id: tracedecay_agent_hosts::hooks::protected_native_session_id(
                "session.replay.disabled-edit",
            ),
            project_id: claude_binding.project_id,
            repository_id: claude_binding.repository_id,
            worktree_id: claude_binding.worktree_id,
            worktree_epoch: claude_binding.worktree_epoch,
            binding_token: claude_binding.binding_token,
            ..envelope
        };
        assert!(matches!(
            admit_hook_v2_replayed_envelope_with_lifecycle(
                &graph,
                &disabled_edit,
                None,
                None,
                &project_sessions,
                &background_cpu,
                hook_replay_now(),
            )
            .await,
            HookV2AdmissionOutcomeV1::Admitted { .. }
        ));
        let disabled_pending =
            || hook_v2_pending_work_envelopes(data_root, claude, hook_replay_now()).unwrap();
        assert_eq!(disabled_pending(), vec![disabled_edit.clone()]);
        let event_key = (claude, disabled_edit.event_id);
        let mut redrive_at = hook_replay_now();
        for _ in 0..20 {
            let mut sweep = HookReplaySweepV1::default();
            redrive_pending_work(
                &graph,
                claude,
                redrive_at,
                &mut sweep,
                &project_sessions,
                &background_cpu,
                &mut redrive_gate,
            )
            .await;
            // An unmounted orchestrator is owed work that waits, not a failure.
            assert!(sweep.failures.is_empty(), "{:?}", sweep.failures);
            assert!(sweep.waiting.iter().any(|waiting| {
                waiting.host == claude
                    && waiting.spool == StatusHookReplaySpoolV1::PendingWork
                    && waiting.cause.contains(AWAITING_ORCHESTRATOR)
            }));
            assert_eq!(disabled_pending(), vec![disabled_edit.clone()]);
            assert!(runs.try_recv().is_err());
            redrive_at = UtcMicros(redrive_gate.state[&event_key].next_eligible_micros);
        }
        assert_eq!(redrive_gate.state[&event_key].attempts, 20);
        // The ledger is still live and has not been aged out. Restoring the
        // prerequisite must let this same consumer run it without a spool,
        // a restart, or a process-lifetime retry reset.
        assert_eq!(
            hook_v2_pending_work_envelopes(data_root, claude, redrive_at).unwrap(),
            vec![disabled_edit],
        );
        assert!(
            tracedecay_daemon_service::register_hook_orchestration_runtime(
                project_id,
                binding.worktree_id,
                &runtime,
            )
        );
        let mut recovered = HookReplaySweepV1::default();
        redrive_pending_work(
            &graph,
            claude,
            redrive_at,
            &mut recovered,
            &project_sessions,
            &background_cpu,
            &mut redrive_gate,
        )
        .await;
        assert_eq!(recovered.failures, Vec::new());
        assert!(!redrive_gate.state.contains_key(&event_key));
        assert!(
            tokio::time::timeout(Duration::from_secs(10), runs.recv())
                .await
                .unwrap()
                .unwrap()
                .is_none(),
            "disabled Claude edits settle without mounting a lifecycle"
        );
        tokio::time::timeout(Duration::from_secs(10), async {
            while !disabled_pending().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("disabled Claude work must settle without a spool");
        let settled = drain_all_hosts(
            &graph,
            data_root,
            &fixture.settlements,
            &project_sessions,
            &background_cpu,
            &mut redrive_gate,
        )
        .await;
        assert_eq!(settled.failures, Vec::new());
        assert!(redrive_gate.state.is_empty());
        assert!(runtime.shutdown().await);
        assert!(
            pending().is_empty(),
            "completed lifecycle work settles its durable obligation"
        );
        assert!(!HookSpoolV1::has_records(&root).unwrap());
        assert!(runs.try_recv().is_err(), "each edit executes exactly once");
        tracedecay_daemon_service::unregister_hook_orchestration_runtime(
            project_id,
            binding.worktree_id,
            &runtime,
        );
        assert!(tracedecay_daemon_service::context_scout_lifecycle::unregister_context_scout_lifecycle_authority(
            project_id, binding.worktree_id, &project_sessions,
        ));
    }

    /// A newer live admission can complete before the older host spool arrives.
    /// Canonical source order settles the old debt without running its producer.
    async fn superseded_edit_settles_after_newer_completion(
        graph: &tracedecay_project::project::TraceDecay,
        template: &tracedecay_hooks::HookEventEnvelopeV2,
        session: &tracedecay_hooks::NativeContextScoutLifecycleV1,
        project_sessions: &tracedecay_global_db::RegisteredGlobalDb,
        background_cpu: &Arc<tracedecay_runtime_core::background_cpu::ProcessBackgroundCpuV1>,
        settlements: &tracedecay_application::observability::DeliverySettlementAuthorityV1,
        runs: &mut tokio::sync::mpsc::UnboundedReceiver<Option<tracedecay_agent_hosts::agents::context_scout::address_registry::ContextScoutLifecycleAddressV1>>,
    ) {
        let data_root = &graph.hook_store_layout().data_root;
        let mut older = template.clone();
        older.event_id = [13; 16];
        let older_lifecycle = tracedecay_hooks::NativeContextScoutLifecycleV1::new(
            session.session_id.as_str(),
            "call.replay.older",
            older.event_id,
        )
        .unwrap();
        assert!(matches!(
            admit_hook_v2_replayed_envelope_with_lifecycle(
                graph,
                &older,
                Some(session.session_id.clone()),
                None,
                project_sessions,
                background_cpu,
                hook_replay_now()
            )
            .await,
            HookV2AdmissionOutcomeV1::Backpressured,
        ));
        let mut newer = template.clone();
        newer.event_id = [14; 16];
        let newer_lifecycle = tracedecay_hooks::NativeContextScoutLifecycleV1::new(
            session.session_id.as_str(),
            "call.replay.newer",
            newer.event_id,
        )
        .unwrap();
        assert!(matches!(
            admit_hook_v2_replayed_envelope_with_lifecycle(
                graph,
                &newer,
                Some(newer_lifecycle.session_id.clone()),
                Some(newer_lifecycle.clone()),
                project_sessions,
                background_cpu,
                hook_replay_now(),
            )
            .await,
            HookV2AdmissionOutcomeV1::Admitted { .. },
        ));
        let mounted = tokio::time::timeout(Duration::from_secs(10), runs.recv())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            mounted.logical_message_id.as_str(),
            newer_lifecycle.call_id.as_str()
        );
        let pending = || {
            hook_v2_pending_work_envelopes(data_root, older.producer, hook_replay_now()).unwrap()
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            while pending() != vec![older.clone()] {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("newer producer completed while older event remains owed");
        let binding = published_hook_scope_binding(
            data_root,
            older.worktree_id,
            older.producer,
            hook_replay_now(),
        )
        .unwrap();
        let root = hook_v2_spool_root(data_root, older.producer);
        let (mut spool, _) = HookSpoolV1::open(
            &root,
            HookSpoolConfigV1::stock(older.producer),
            hook_replay_now(),
        )
        .unwrap();
        spool
            .append_with_native_lifecycle(
                older.clone(),
                Some(older_lifecycle),
                &binding,
                hook_replay_now(),
            )
            .unwrap();
        drop(spool);
        drain_all_hosts(
            graph,
            data_root,
            settlements,
            project_sessions,
            background_cpu,
            &mut PendingWorkRedriveGate::default(),
        )
        .await;
        assert!(
            pending().is_empty(),
            "superseded old work settles instead of staying pending forever"
        );
        assert!(
            runs.try_recv().is_err(),
            "superseded old work must not invoke a producer"
        );
        let current = tracedecay_daemon_service::context_scout_lifecycle::lookup_registered_context_scout_lifecycle(
            newer.project_id, newer.worktree_id, &newer_lifecycle.session_id,
        ).await.unwrap();
        assert_eq!(
            current.logical_message_id.as_str(),
            newer_lifecycle.call_id.as_str()
        );
        assert!(!HookSpoolV1::has_records(&root).unwrap());
    }

    #[test]
    fn only_a_missing_spool_root_is_absent() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(spool_root_absent(&dir.path().join("missing")), Ok(true));
        assert_eq!(spool_root_absent(dir.path()), Ok(false));
        let file = dir.path().join("file");
        std::fs::write(&file, b"x").unwrap();
        assert_eq!(spool_root_absent(&file), Ok(false));
        assert!(spool_root_absent(&file.join("child")).is_err());
    }

    struct ReplayOwnerFixture {
        _temp: tempfile::TempDir,
        _settlement_runtime: tracedecay_global_db::tests::harness::RegisteredGlobalDbTestRuntime,
        project_sessions: tracedecay_global_db::RegisteredGlobalDbLeaseV1,
        settlements: Arc<tracedecay_application::observability::DeliverySettlementAuthorityV1>,
        background_cpu: Arc<tracedecay_runtime_core::background_cpu::ProcessBackgroundCpuV1>,
    }

    type ProjectGraph = Arc<tracedecay_project::project::TraceDecay>;

    /// Two owners of one project, so both resolve the same hook data root.
    async fn replay_owner_fixture() -> (ReplayOwnerFixture, ProjectGraph, ProjectGraph) {
        let temp = tempfile::tempdir().expect("replay owner fixture");
        let project = temp.path().join("project");
        replay_owner_fixture_at(temp, project).await
    }

    async fn replay_owner_fixture_at(
        temp: tempfile::TempDir,
        project: PathBuf,
    ) -> (ReplayOwnerFixture, ProjectGraph, ProjectGraph) {
        let profile = temp.path().join("profile");
        std::fs::create_dir_all(project.join("src")).expect("project source directory");
        std::fs::write(project.join("src/lib.rs"), "pub fn fixture() {}\n").expect("source");
        let options = tracedecay_project::project::TraceDecayOpenOptions {
            profile_root: Some(profile.clone()),
            global_db_path: Some(profile.join("global.db")),
        };
        let older = Arc::new(
            tracedecay_project::project::TraceDecay::init_with_options_for_test(
                &project,
                options.clone(),
            )
            .await
            .expect("older project owner"),
        );
        let newer = Arc::new(
            tracedecay_project::project::TraceDecay::open_with_options_for_test(&project, options)
                .await
                .expect("newer project owner"),
        );
        let project_id = tracedecay_domain::ProjectId::new("project.replay.owner").expect("id");
        let settlement_runtime =
            tracedecay_global_db::tests::harness::RegisteredGlobalDbTestRuntime::project(
                &temp.path().join("settlement-profile"),
                &project,
                project_id.clone(),
            )
            .await
            .expect("settlement runtime");
        let project_sessions = settlement_runtime
            .project_database_arc()
            .expect("project sessions database");
        let identity = tracedecay_application::observability::ObservabilityProducerIdentityV1 {
            authorized_scope_ref: project_id.as_str().to_owned(),
            process_boot_id: "boot:replay-owner".to_owned(),
            producer_revision: "replay-owner-producer.v1".to_owned(),
            configuration_revision: "replay-owner-config.v1".to_owned(),
            policy_revision: "replay-owner-policy.v1".to_owned(),
        };
        let producer = Arc::new(
            tracedecay_application::observability::BoundedObservabilityProducerV1::start(
                project_sessions.clone(),
                identity.clone(),
                8,
            )
            .expect("producer"),
        );
        let settlements = Arc::new(
            tracedecay_application::observability::DeliverySettlementAuthorityV1::new(
                project_sessions.clone(),
                producer,
                identity,
            )
            .expect("settlement authority"),
        );
        let fixture = ReplayOwnerFixture {
            _temp: temp,
            _settlement_runtime: settlement_runtime,
            project_sessions,
            settlements,
            background_cpu: Arc::new(
                tracedecay_runtime_core::background_cpu::ProcessBackgroundCpuV1::new(
                    std::num::NonZeroUsize::MIN,
                ),
            ),
        };
        (fixture, older, newer)
    }

    impl ReplayOwnerFixture {
        fn register(&self, graph: &ProjectGraph) -> ReplayConsumerStart {
            register_hook_v2_replay_consumer(
                Arc::clone(graph),
                Arc::clone(&self.settlements),
                self.project_sessions.clone(),
                Arc::clone(&self.background_cpu),
            )
        }
    }

    async fn assert_owner_keeps_replay(data_root: &Path, owner: &ProjectGraph) {
        let owner_task_running = registered_replay_roots()
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(data_root)
            .is_some_and(|registered| {
                Weak::ptr_eq(&registered.graph, &Arc::downgrade(owner))
                    && registered
                        .task
                        .as_ref()
                        .is_some_and(|task| !task.is_finished())
            });
        assert!(
            owner_task_running,
            "the owner must keep the data root's running replay consumer"
        );
        assert!(hook_v2_replay_consumer_registered(data_root));
        assert!(
            spool_watch::consumer_attached(data_root),
            "the owner's consumer must keep the spool wake"
        );
        shutdown_hook_v2_replay_consumer(data_root).await;
        assert!(!hook_v2_replay_consumer_registered(data_root));
    }

    /// The older owner's graph is gone by the time the project reopens, so
    /// the newer owner registers; the older owner's retirement then arrives.
    #[tokio::test]
    async fn a_late_retirement_leaves_the_newer_owners_replay_consumer_running() {
        let (fixture, older, newer) = replay_owner_fixture().await;
        let data_root = older.hook_store_layout().data_root.clone();
        assert_eq!(data_root, newer.hook_store_layout().data_root);
        assert_eq!(
            fixture.register(&older),
            ReplayConsumerStart::Started,
            "the older owner starts replay"
        );
        let older_owner = Arc::downgrade(&older);
        drop(older);
        assert_eq!(
            fixture.register(&newer),
            ReplayConsumerStart::Started,
            "the reopened owner starts replay"
        );

        retire_hook_v2_replay_consumer(&data_root, &older_owner).await;

        assert_owner_keeps_replay(&data_root, &newer).await;
    }

    /// The project reopens while its retiring owner's server still holds the
    /// older graph. The reopened owner must take over the data root, or the
    /// older graph's release leaves the project with no consumer at all.
    #[tokio::test]
    async fn a_reopen_takes_over_replay_from_an_owner_still_retiring() {
        let (fixture, older, newer) = replay_owner_fixture().await;
        let data_root = older.hook_store_layout().data_root.clone();
        assert_eq!(
            fixture.register(&older),
            ReplayConsumerStart::Started,
            "the older owner starts replay"
        );
        let newer_registered = fixture.register(&newer);

        retire_hook_v2_replay_consumer(&data_root, &Arc::downgrade(&older)).await;
        drop(older);

        assert_eq!(
            newer_registered,
            ReplayConsumerStart::Started,
            "the reopened owner's registration must be accepted"
        );
        assert_owner_keeps_replay(&data_root, &newer).await;
    }

    /// A remount may restamp the settlement frontend while an in-flight sweep
    /// still retains the old one. The unchanged graph must adopt the new owner.
    #[test]
    fn a_restamped_authority_takes_over_replay_for_the_same_graph() {
        tracedecay_runtime_core::native_runtime::default_builder()
            .build()
            .expect("native replay owner runtime")
            .block_on(async {
                let (mut fixture, graph, _other_graph) = replay_owner_fixture().await;
                let data_root = graph.hook_store_layout().data_root.clone();
                assert_eq!(fixture.register(&graph), ReplayConsumerStart::Started);
                assert_eq!(
                    fixture.register(&graph),
                    ReplayConsumerStart::AlreadyRunning,
                    "unchanged owners keep their consumer"
                );

                // Retain the old frontend through replacement, just as a sweep
                // does while awaiting a durable delivery settlement.
                let previous = Arc::clone(&fixture.settlements);
                let mut identity = previous.identity().clone();
                identity.policy_revision = "replay-owner-policy.v2".to_owned();
                fixture.settlements = Arc::new(
                    previous
                        .alias_with_policy_identity(identity)
                        .expect("restamped settlement authority"),
                );
                let registered = fixture.register(&graph);
                drop(previous);

                assert_eq!(
                    registered,
                    ReplayConsumerStart::Started,
                    "the current settlement frontend must take over a retained old frontend"
                );
                assert_eq!(
                    fixture.register(&graph),
                    ReplayConsumerStart::AlreadyRunning,
                    "the replacement consumer owns the current frontend"
                );
                assert_owner_keeps_replay(&data_root, &graph).await;
            });
    }

    /// A project open may register from a plain OS thread; the reopened
    /// owner must still take the data root over on the installed runtime.
    #[tokio::test]
    async fn a_registration_off_tokio_takes_over_replay() {
        let (fixture, older, newer) = replay_owner_fixture().await;
        let data_root = older.hook_store_layout().data_root.clone();
        assert_eq!(fixture.register(&older), ReplayConsumerStart::Started);

        let registered = std::thread::scope(|scope| {
            scope
                .spawn(|| fixture.register(&newer))
                .join()
                .expect("registration thread")
        });

        assert_eq!(registered, ReplayConsumerStart::Started);
        assert_owner_keeps_replay(&data_root, &newer).await;
    }
}
