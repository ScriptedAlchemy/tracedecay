//! Codex CLI transcript source.
//!
//! Codex appends one JSON object per line to
//! `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (sessions archived from the
//! picker move to a flat `~/.codex/archived_sessions/rollout-*.jsonl`). Each
//! line is `{"timestamp": "<iso8601>", "type": "<kind>", "payload": {…}}`. The
//! relevant kinds for conversation text are:
//!
//! * `session_meta`, first line; `payload.cwd`, session `id`. Real rollouts
//!   carry no `model` here (only `model_provider`); the active model is on
//!   `turn_context` lines and can change mid-session.
//! * `event_msg` with `payload.type == "item_completed"` and
//!   `payload.item.type == "UserMessage"`, a current Codex user prompt
//!   (`payload.item.content`). The stable item id is retained as message
//!   identity.
//! * `event_msg` with `payload.type == "agent_message"`, a real assistant reply
//!   (`payload.message`).
//! * `event_msg` with `payload.type == "token_count"`, provider usage captured
//!   by the canonical observation path, not conversational message metadata.
//! * `event_msg` with `payload.type == "thread_goal_updated"`, the structured
//!   session goal and its lifecycle (`payload.goal.{objective,status,tokensUsed,
//!   timeUsedSeconds,createdAt,updatedAt}`). `TraceDecay` records each state as a
//!   compact `goal` row (objective as text, the rest in `metadata_json`) so the
//!   session's goal and whether it is still active is searchable. `status` is
//!   stored verbatim, real rollouts emit `active`/`paused`, but any future
//!   value (e.g. `completed`) is carried through unchanged rather than mapped to
//!   a fixed enum. Consecutive events that repeat the same `(objective, status)`
//!   within one parse pass are deduped; each genuine transition keeps its row.
//! * `compacted`. Codex context-compression boundary. The rollout stores the
//!   replacement history and an encrypted compaction body, so `TraceDecay` records
//!   the boundary/provenance as a summary record without claiming plaintext
//!   access to Codex's private summary.
//! * `response_item` with `payload.type == "message"` and role `user` or
//!   `assistant`, a conversational turn. When the `event_msg` written right
//!   after it records the same message in the same turn, projection keeps the
//!   event and retires this echo. Goal-context user messages are still
//!   cataloged as compact goal-context rows from that message text, because
//!   real rollouts often record the active goal only in this form. Other
//!   roles stay unsupported injected context.
//! * subagent rollouts, separate `rollout-*.jsonl` files whose leading
//!   `session_meta` has `thread_source == "subagent"` and parent ids in
//!   `forked_from_id` / `source.subagent.thread_spawn.parent_thread_id`.
//!
//! This append-only JSONL is admitted as canonical observations by
//! [`observation`], scoped per turn by the latest Codex cwd context.

mod context;
mod meta;
mod observation;
#[cfg(test)]
mod tests;

/// Current Codex `item_completed/UserMessage` payload; the item id is derived
/// from the text, so identical prompts share one message identity.
#[cfg(test)]
pub(crate) fn user_message_payload(text: impl AsRef<str>) -> serde_json::Value {
    let text = text.as_ref();
    let id = text.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    });
    serde_json::json!({
        "type": "item_completed",
        "item": {
            "type": "UserMessage",
            "id": format!("user-item-{id:016x}"),
            "content": [{"type": "text", "text": text}],
        },
    })
}

use std::cmp::Reverse;
use std::collections::{BTreeSet, BinaryHeap, HashMap, HashSet, VecDeque};
use std::ops::Bound;
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, OnceLock, PoisonError};

use sha2::{Digest, Sha256};
use tokio::sync::watch;
use tracedecay_private_fs::{ChangeClockReading, ChangeStamp, RewriteWitness};
use tracedecay_process_resources::background_cpu::ProcessBackgroundCpuV1;
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, ProcessSharedMemoryReservationV1,
};
use tracedecay_store::ParseOffset;

use meta::session_meta;

use crate::runtime::ingest::quarantine::{SourceKey, SourceLedger, Witness, stat_if_present};
use crate::runtime::jsonl_observation_admission::{
    SharedJsonlPathPin, install_shared_jsonl_preparation_authority, pin_shared_jsonl_paths,
    reserve_shared_jsonl_bytes,
};
use crate::runtime::shared::{ProjectMembership, ProjectRootMatcherCache, TranscriptScopeMatcher};
use crate::runtime::source::{
    FileDiscoveryLimit, FileDiscoveryReport, TranscriptDiscoveryBounds, TranscriptIngestError,
    TranscriptIngestResult,
};

#[cfg(test)]
pub(crate) use context::evict_prior_context_for_test;
#[cfg(test)]
pub(crate) use meta::session_meta_read_count_for_test;
pub use meta::{CodexMeta, session_meta_from_record, turn_context_from_record};
pub use observation::codex_observation_source_v2;
pub(crate) use observation::try_admit_codex_jsonl_observations_for_project_window;
pub use observation::{
    CODEX_HOOK_MAX_NEW_BYTES, CodexJsonlAdmissionProgress,
    try_admit_codex_jsonl_observations_for_profile_with_admission,
    try_admit_codex_jsonl_observations_for_profile_with_admission_and_cancellation,
    try_admit_codex_jsonl_observations_for_project_with_admission,
    try_admit_codex_jsonl_observations_for_project_with_admission_and_cancellation,
};

/// Project membership from a rollout's leading `session_meta` cwd.
///
/// `None` means the header could not be read. Callers may leave a rollout for
/// a later pass only on a definitive [`ProjectMembership::NoMatch`]; an
/// `Unknown` git timeout stays in the current pass.
pub(crate) fn codex_rollout_project_membership(
    path: &Path,
    project_root: &Path,
) -> Option<ProjectMembership> {
    let meta = session_meta(path)?;
    Some(
        TranscriptScopeMatcher::project_cached(project_root, &CODEX_SCOPE_MATCHERS)
            .membership(Some(&meta.cwd)),
    )
}

/// Every Codex consumer shares profile-scoped root and cwd identities across
/// rollout windows. Unchanged Git topology reuses identity resolution after
/// filesystem revalidation; non-Git enrollment is checked live. A timed-out
/// (`Unknown`) identity still re-resolves after the cache's cooldown.
static CODEX_SCOPE_MATCHERS: LazyLock<ProjectRootMatcherCache> =
    LazyLock::new(ProjectRootMatcherCache::default);

const PROVIDER: &str = "codex";
/// `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`: the date directories add depth.
const MAX_SCAN_DEPTH: u8 = 6;
/// Bound on enumerated transcript directories (a decade of daily Codex
/// directories is ~3700; this cap only guards against pathological trees).
const MAX_BUCKET_DIRS: usize = 8192;
/// Unchanged idle probes use cheap retained identities on every scheduler
/// tick. A full emit-suppressed sweep is intentionally much less frequent so
/// old-file rewrites are eventually detected without continuously rereading
/// the entire corpus while idle.
const IDLE_FULL_VALIDATION_CYCLES: u16 = 256;
/// Retained directories revalidated on *every* idle poll, ahead of the
/// round-robin rotation.
///
/// Creating or removing a transcript changes exactly one directory identity,
/// its parent. A uniform rotation over the whole retained authority therefore
/// hides a brand-new session behind an O(corpus) rotation, so recent-first
/// discovery would only notice today's session after several scheduler ticks
/// on a large corpus. Retained directories are ordered newest-first, so the
/// newest bucket plus its ancestor chain (bounded by [`MAX_SCAN_DEPTH`]) is
/// probed every poll; everything older still rotates.
const IDLE_HOT_DIRECTORIES: usize = MAX_SCAN_DEPTH as usize + 2;

/// Process-retained bounded directory traversal for Codex discovery.
///
/// Durable frontiers are committed only after a whole sweep. This state keeps
/// open `ReadDir` iterators between scheduler ticks, so an oversized directory
/// continues at the next entry without rescanning its prefix. Losing the state
/// on restart merely repeats the unfinished sweep at least once.
#[derive(Default)]
pub struct CodexDiscoveryState {
    scan: Option<CodexRetainedScan>,
    pending: Option<CodexPendingPass>,
    idle: Option<CodexIdleProbe>,
}

#[derive(Clone)]
pub struct CodexDiscoveryHub {
    inner: std::sync::Arc<Mutex<CodexDiscoveryHubState>>,
    scan_released: std::sync::Arc<watch::Sender<u64>>,
}

impl Default for CodexDiscoveryHub {
    fn default() -> Self {
        Self {
            inner: std::sync::Arc::default(),
            scan_released: std::sync::Arc::new(watch::channel(0).0),
        }
    }
}

#[derive(Default)]
struct CodexDiscoveryHubState {
    discovery: CodexDiscoveryState,
    discovery_scanning: bool,
    /// Shared scans started so far. A queued pass carries the count of the
    /// scan that produced it.
    shared_scans: u64,
    /// A consumer was told to wait for a scan in progress; the next scan to
    /// finish releases it.
    scan_waited: bool,
    source_key: Option<CodexDiscoverySourceKey>,
    frontier: Option<CodexDiscoveryFrontier>,
    consumers: HashMap<String, CodexDiscoveryConsumerState>,
    replay_indexes: HashMap<CodexDiscoverySourceKey, CodexReplayIndex>,
}

struct CodexDiscoveryConsumerState {
    registrations: usize,
    source_key: Option<CodexDiscoverySourceKey>,
    mode: CodexDiscoveryConsumerMode,
    awaiting_ack: Option<CodexQueuedDiscoveryPass>,
    _memory: Option<ProcessSharedMemoryReservationV1>,
    sources: SourceLedger,
}

enum CodexDiscoveryConsumerMode {
    Shared {
        /// Each pass with the shared scan that produced it.
        queue: VecDeque<(u64, CodexQueuedDiscoveryPass)>,
    },
    Replay {
        generation: u128,
        position: Option<CodexIndexedPath>,
        observed_probe_revision: u128,
    },
}

#[derive(Clone)]
struct CodexQueuedDiscoveryPass {
    base: CodexDiscoveryFrontier,
    pass: std::sync::Arc<CodexDiscoveryPass>,
    indexed_ack: Option<(u128, Option<CodexIndexedPath>, u128)>,
    continues_scan: bool,
}

enum CodexDiscoveryWork {
    Shared {
        state: CodexDiscoveryState,
        frontier: CodexDiscoveryFrontier,
    },
    Replay {
        source_key: CodexDiscoverySourceKey,
        state: CodexDiscoveryState,
        frontier: CodexDiscoveryFrontier,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct CodexIndexedPath {
    root_order: u8,
    path: PathBuf,
}

impl Ord for CodexIndexedPath {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.root_order
            .cmp(&other.root_order)
            .then_with(|| match self.root_order {
                0 => other.path.cmp(&self.path),
                _ => self.path.cmp(&other.path),
            })
    }
}

impl PartialOrd for CodexIndexedPath {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

struct CodexReplayIndex {
    generation: u128,
    building_generation: u128,
    discovery: Option<CodexDiscoveryState>,
    frontier: CodexDiscoveryFrontier,
    scanning: bool,
    retire_when_idle: bool,
    complete: bool,
    rebuilding: bool,
    probe_revision: u128,
    paths: BTreeSet<CodexIndexedPath>,
    building_paths: BTreeSet<CodexIndexedPath>,
    _memory: Vec<ProcessSharedMemoryReservationV1>,
    _building_memory: Vec<ProcessSharedMemoryReservationV1>,
    _scanner_memory: Option<ProcessSharedMemoryReservationV1>,
    completed_enumerations: u64,
    files_considered: u64,
}

impl Default for CodexReplayIndex {
    fn default() -> Self {
        Self {
            generation: 1,
            building_generation: 1,
            discovery: Some(CodexDiscoveryState::default()),
            frontier: CodexDiscoveryFrontier::initial(),
            scanning: false,
            retire_when_idle: false,
            complete: false,
            rebuilding: true,
            probe_revision: 0,
            paths: BTreeSet::new(),
            building_paths: BTreeSet::new(),
            _memory: Vec::new(),
            _building_memory: Vec::new(),
            _scanner_memory: None,
            completed_enumerations: 0,
            files_considered: 0,
        }
    }
}

#[cfg(test)]
thread_local! {
    /// Per-thread, because `indexed_replay_pass` runs entirely on its caller's
    /// thread and the one test that measures B-tree traversal shares the
    /// process with every other test replaying an index in parallel. A global
    /// counter measures the whole suite's traversal, not this pass's.
    static CODEX_REPLAY_INDEX_ENTRIES_VISITED: std::cell::Cell<u64> =
        const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn reset_replay_index_entries_visited_for_test() {
    CODEX_REPLAY_INDEX_ENTRIES_VISITED.with(|visited| visited.set(0));
}

#[cfg(test)]
fn replay_index_entries_visited_for_test() -> u64 {
    CODEX_REPLAY_INDEX_ENTRIES_VISITED.with(std::cell::Cell::get)
}

fn indexed_replay_pass(
    index: &CodexReplayIndex,
    bounds: TranscriptDiscoveryBounds,
    frontier: CodexDiscoveryFrontier,
    position: Option<&CodexIndexedPath>,
) -> TranscriptIngestResult<(CodexDiscoveryPass, Option<CodexIndexedPath>)> {
    let mut paths = Vec::new();
    let mut bytes_charged = 0_u64;
    let mut more = false;
    let mut next_position = position.cloned();
    let lower = position.map_or(Bound::Unbounded, Bound::Excluded);
    for indexed in index.paths.range((lower, Bound::Unbounded)) {
        #[cfg(test)]
        CODEX_REPLAY_INDEX_ENTRIES_VISITED
            .with(|visited| visited.set(visited.get().saturating_add(1)));
        let path_bytes =
            u64::try_from(crate::runtime::source::path_byte_len(&indexed.path)).unwrap_or(u64::MAX);
        if paths.len() >= bounds.max_files.max(1)
            || (!paths.is_empty()
                && bytes_charged.saturating_add(path_bytes) > bounds.max_discovery_bytes)
        {
            more = true;
            break;
        }
        bytes_charged = bytes_charged.saturating_add(path_bytes);
        paths.push(indexed.path.clone());
        next_position = Some(indexed.clone());
    }
    let complete = index.complete && !more;
    let next_frontier = if complete {
        index.frontier
    } else {
        frontier.for_coverage(false)
    };
    Ok((
        CodexDiscoveryPass {
            report: FileDiscoveryReport {
                paths,
                truncated: (!complete).then_some(FileDiscoveryLimit::FileCount),
                skipped_oversized_entries: 0,
                bytes_charged,
                files_considered: 0,
            },
            next_frontier,
            selected_sources: Vec::new(),
            _shared_page_pin: None,
        },
        next_position,
    ))
}

const MAX_CONSUMER_DISCOVERY_BACKLOG: usize = 1;

pub(crate) enum CodexDiscoveryDelivery {
    Ready(std::sync::Arc<CodexDiscoveryPass>),
    Pending(CodexScanProgress),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CodexScanProgress {
    /// A different consumer owns the scanner.
    Waiting,
    /// This consumer finished a bounded step of the shared replay scan.
    Advanced,
}

impl CodexDiscoveryHub {
    /// Mount the process resources shared JSONL preparation meters against:
    /// the resident-memory authority page reservations charge and the
    /// background CPU authority parse workers are admitted through. The
    /// composition root calls this once the process worker plan exists.
    pub fn configure_preparation_resources(
        &self,
        memory: std::sync::Arc<ProcessResidentMemoryV1>,
        background_cpu: std::sync::Arc<ProcessBackgroundCpuV1>,
    ) -> TranscriptIngestResult<()> {
        install_shared_jsonl_preparation_authority(memory, background_cpu)
    }

    /// Advances each time a discovery scan step ends, releasing the scanner a
    /// consumer reported `Waiting` behind.
    pub(crate) fn subscribe_scan_release(&self) -> watch::Receiver<u64> {
        self.scan_released.subscribe()
    }

    pub fn register(&self, consumer: &str, source_home: Option<&Path>) {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        let source_key = source_home
            .map(CodexSource::with_home)
            .or_else(CodexSource::new)
            .map(|source| source.discovery_key());
        if let Some(source_key) = &source_key
            && let Some(index) = inner.replay_indexes.get_mut(source_key)
        {
            index.retire_when_idle = false;
        }
        if let Some(existing) = inner.consumers.get_mut(consumer) {
            existing.registrations = existing.registrations.saturating_add(1);
            return;
        }
        let mode = if inner.frontier.is_none() {
            CodexDiscoveryConsumerMode::Shared {
                queue: VecDeque::new(),
            }
        } else {
            // A consumer joining after shared discovery began must replay from
            // its own durable frontier; inheriting the hub's idle Complete
            // watermark would silently skip its historical corpus.
            CodexDiscoveryConsumerMode::Replay {
                generation: 0,
                position: None,
                observed_probe_revision: 0,
            }
        };
        inner.consumers.insert(
            consumer.to_owned(),
            CodexDiscoveryConsumerState {
                registrations: 1,
                source_key,
                mode,
                awaiting_ack: None,
                _memory: None,
                sources: SourceLedger::default(),
            },
        );
    }

    pub fn deregister(&self, consumer: &str) {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        let remove = match inner.consumers.get_mut(consumer) {
            Some(state) if state.registrations > 1 => {
                state.registrations -= 1;
                false
            }
            Some(_) => true,
            None => false,
        };
        if !remove {
            return;
        }
        let source_key = inner
            .consumers
            .remove(consumer)
            .and_then(|state| state.source_key);
        if let Some(source_key) = source_key {
            let source_is_live = inner
                .consumers
                .values()
                .any(|state| state.source_key.as_ref() == Some(&source_key));
            if !source_is_live {
                let scanning = inner
                    .replay_indexes
                    .get(&source_key)
                    .is_some_and(|index| index.scanning);
                if scanning {
                    if let Some(index) = inner.replay_indexes.get_mut(&source_key) {
                        index.retire_when_idle = true;
                    }
                } else {
                    inner.replay_indexes.remove(&source_key);
                }
            }
        }
    }

    pub(crate) async fn discover(
        &self,
        consumer: &str,
        source: &CodexSource,
        bounds: TranscriptDiscoveryBounds,
        frontier: CodexDiscoveryFrontier,
    ) -> TranscriptIngestResult<CodexDiscoveryDelivery> {
        let hub = self.clone();
        let consumer = consumer.to_owned();
        let source = source.clone();
        let (delivery, prefetch) =
            tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
                let delivery = hub.discover_blocking(&consumer, &source, bounds, frontier)?;
                let prefetch = match &delivery {
                    CodexDiscoveryDelivery::Ready(pass) if pass._shared_page_pin.is_some() => {
                        hub.paths_needing_source_read(&consumer, &pass.report.paths)?
                    }
                    _ => Vec::new(),
                };
                Ok::<_, TranscriptIngestError>((delivery, prefetch))
            })
            .await
            .map_err(|_| TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                detail: "Codex discovery blocking task failed",
            })??;
        if let CodexDiscoveryDelivery::Ready(pass) = &delivery
            && let Some(pin) = &pass._shared_page_pin
        {
            pin.start_prefetches(&prefetch);
        }
        Ok(delivery)
    }

    fn discover_blocking(
        &self,
        consumer: &str,
        source: &CodexSource,
        bounds: TranscriptDiscoveryBounds,
        frontier: CodexDiscoveryFrontier,
    ) -> TranscriptIngestResult<CodexDiscoveryDelivery> {
        let mut scans_before_poll = None;
        loop {
            let work = {
                let mut inner = self.inner.lock().map_err(|_| {
                    TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                        detail: "Codex discovery hub lock is poisoned",
                    }
                })?;
                let scans_before_poll = *scans_before_poll.get_or_insert(inner.shared_scans);
                let source_key = source.discovery_key();
                let replay = {
                    let consumer_state = inner.consumers.get_mut(consumer).ok_or(
                        TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                            detail: "Codex discovery consumer is not registered",
                        },
                    )?;
                    match &consumer_state.source_key {
                        Some(registered) if registered != &source_key => {
                            return Err(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                                detail: "Codex discovery consumer changed source authority",
                            });
                        }
                        Some(_) => {}
                        None => consumer_state.source_key = Some(source_key.clone()),
                    }
                    if let Some(awaiting) = &consumer_state.awaiting_ack {
                        return Ok(CodexDiscoveryDelivery::Ready(std::sync::Arc::clone(
                            &awaiting.pass,
                        )));
                    }
                    let replay = matches!(
                        consumer_state.mode,
                        CodexDiscoveryConsumerMode::Replay { .. }
                    );
                    if replay && consumer_state._memory.is_none() {
                        consumer_state._memory = reserve_shared_jsonl_bytes(
                            u64::try_from(std::mem::size_of::<CodexDiscoveryConsumerState>())
                                .unwrap_or(u64::MAX)
                                .saturating_add(4096),
                            "Codex replay consumer state capacity",
                        )?;
                    }
                    replay
                };
                if replay {
                    let ready = inner
                        .replay_indexes
                        .get(&source_key)
                        .is_some_and(|index| index.complete && !index.rebuilding);
                    if ready {
                        let (consumer_generation, consumer_position, observed_probe_revision) =
                            inner
                                .consumers
                                .get(consumer)
                                .and_then(|state| match &state.mode {
                                    CodexDiscoveryConsumerMode::Replay {
                                        generation,
                                        position,
                                        observed_probe_revision,
                                    } => Some((
                                        *generation,
                                        position.clone(),
                                        *observed_probe_revision,
                                    )),
                                    CodexDiscoveryConsumerMode::Shared { .. } => None,
                                })
                                .ok_or(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                                    detail: "Codex replay consumer registration disappeared",
                                })?;
                        let index = inner.replay_indexes.get(&source_key).ok_or(
                            TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                                detail: "Codex replay index disappeared before delivery",
                            },
                        )?;
                        let effective_position =
                            if frontier.is_complete() && frontier == index.frontier {
                                index.paths.last().cloned()
                            } else {
                                (consumer_generation == index.generation)
                                    .then_some(consumer_position)
                                    .flatten()
                            };
                        let index_generation = index.generation;
                        let lower = effective_position
                            .as_ref()
                            .map_or(Bound::Unbounded, Bound::Excluded);
                        let has_remaining = index
                            .paths
                            .range((lower, Bound::Unbounded))
                            .next()
                            .is_some();
                        let start_probe = !has_remaining
                            && frontier.is_complete()
                            && observed_probe_revision == index.probe_revision;
                        if !start_probe {
                            let index_probe_revision = index.probe_revision;
                            let (pass, next_position) = indexed_replay_pass(
                                index,
                                bounds,
                                frontier,
                                effective_position.as_ref(),
                            )?;
                            drop(inner);
                            let pass = std::sync::Arc::new(pass.with_page_pin());
                            let mut inner = self.inner.lock().map_err(|_| {
                                TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                                    detail: "Codex discovery hub lock is poisoned",
                                }
                            })?;
                            let state = inner.consumers.get_mut(consumer).ok_or(
                                TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                                    detail: "Codex replay consumer registration disappeared",
                                },
                            )?;
                            // Another poll may have delivered while the pages
                            // were pinned; an unacknowledged pass is redelivered.
                            if let Some(awaiting) = &state.awaiting_ack {
                                return Ok(CodexDiscoveryDelivery::Ready(std::sync::Arc::clone(
                                    &awaiting.pass,
                                )));
                            }
                            let CodexDiscoveryConsumerMode::Replay {
                                generation,
                                position,
                                observed_probe_revision: _,
                            } = &mut state.mode
                            else {
                                continue;
                            };
                            if *generation != index_generation {
                                *generation = index_generation;
                                *position = None;
                            }
                            state.awaiting_ack = Some(CodexQueuedDiscoveryPass {
                                base: frontier,
                                pass: std::sync::Arc::clone(&pass),
                                continues_scan: pass.report.is_truncated()
                                    && next_position != effective_position,
                                indexed_ack: Some((
                                    index_generation,
                                    next_position,
                                    index_probe_revision,
                                )),
                            });
                            return Ok(CodexDiscoveryDelivery::Ready(pass));
                        }
                    }
                    let index = inner.replay_indexes.entry(source_key.clone()).or_default();
                    if index.scanning {
                        inner.scan_waited = true;
                        return Ok(CodexDiscoveryDelivery::Pending(CodexScanProgress::Waiting));
                    }
                    if index._scanner_memory.is_none() {
                        index._scanner_memory = reserve_shared_jsonl_bytes(
                            bounds.max_discovery_bytes.saturating_mul(2).saturating_add(
                                u64::try_from(std::mem::size_of::<CodexReplayIndex>())
                                    .unwrap_or(u64::MAX),
                            ),
                            "Codex shared replay scanner state capacity",
                        )?;
                    }
                    let Some(state) = index.discovery.take() else {
                        return Ok(CodexDiscoveryDelivery::Pending(CodexScanProgress::Waiting));
                    };
                    index.scanning = true;
                    CodexDiscoveryWork::Replay {
                        source_key,
                        state,
                        frontier: index.frontier,
                    }
                } else {
                    let consumer_state = inner.consumers.get_mut(consumer).ok_or(
                        TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                            detail: "Codex discovery consumer registration disappeared",
                        },
                    )?;
                    let queued = match &mut consumer_state.mode {
                        CodexDiscoveryConsumerMode::Shared { queue } => queue.pop_front(),
                        CodexDiscoveryConsumerMode::Replay { .. } => None,
                    };
                    if let Some((scan, queued)) = queued {
                        // An empty pass from a scan that began before this
                        // poll proves nothing about changes since, so the
                        // consumer scans again instead of converging on it.
                        if scan <= scans_before_poll
                            && queued.pass.report.paths.is_empty()
                            && queued.pass.selected_sources.is_empty()
                            && queued.pass.next_frontier == queued.base
                        {
                            continue;
                        }
                        if queued.base == frontier {
                            consumer_state.awaiting_ack = Some(queued.clone());
                            return Ok(CodexDiscoveryDelivery::Ready(queued.pass));
                        }
                        consumer_state.mode = CodexDiscoveryConsumerMode::Replay {
                            generation: 0,
                            position: None,
                            observed_probe_revision: 0,
                        };
                        continue;
                    }
                    let shared_frontier = *inner.frontier.get_or_insert(frontier);
                    let shared_source = inner.source_key.get_or_insert(source_key.clone());
                    if shared_frontier != frontier || *shared_source != source_key {
                        let consumer_state = inner.consumers.get_mut(consumer).ok_or(
                            TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                                detail: "Codex discovery consumer registration disappeared",
                            },
                        )?;
                        consumer_state.mode = CodexDiscoveryConsumerMode::Replay {
                            generation: 0,
                            position: None,
                            observed_probe_revision: 0,
                        };
                        continue;
                    }
                    if inner.discovery_scanning {
                        inner.scan_waited = true;
                        return Ok(CodexDiscoveryDelivery::Pending(CodexScanProgress::Waiting));
                    }
                    inner.discovery_scanning = true;
                    inner.shared_scans += 1;
                    CodexDiscoveryWork::Shared {
                        state: std::mem::take(&mut inner.discovery),
                        frontier: shared_frontier,
                    }
                }
            };

            let (mut discovery, base, replay_source) = match work {
                CodexDiscoveryWork::Shared { state, frontier } => (state, frontier, None),
                CodexDiscoveryWork::Replay {
                    source_key,
                    state,
                    frontier,
                } => (state, frontier, Some(source_key)),
            };
            // Page preparation capacity bounds concurrent JSONL reservations
            // and prefetch workers. It must not shrink this retained scan.
            // Clamping `max_files` to that width spends the structural budget
            // on directory entries, so a large Codex profile cannot emit any
            // rollout until the dated tree has been re-walked in capacity-sized
            // slices.
            let mut result =
                source.discover_transcript_paths_with_state(bounds, base, &mut discovery);
            if replay_source.is_none() {
                result = result.map(CodexDiscoveryPass::with_page_pin);
            }
            let mut inner = self.inner.lock().map_err(|_| {
                TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "Codex discovery hub lock is poisoned",
                }
            })?;
            if std::mem::take(&mut inner.scan_waited) {
                self.scan_released
                    .send_modify(|epoch| *epoch = epoch.wrapping_add(1));
            }
            let Some(source_key) = replay_source else {
                inner.discovery_scanning = false;
                inner.discovery = discovery;
                let pass = result?;
                inner.discovery.acknowledge();
                inner.frontier = Some(pass.next_frontier);
                let pass = std::sync::Arc::new(pass);
                let queued = CodexQueuedDiscoveryPass {
                    base,
                    pass: std::sync::Arc::clone(&pass),
                    indexed_ack: None,
                    continues_scan: inner.discovery.scan.is_some(),
                };
                let shared_source_key = inner.source_key.clone();
                let scan = inner.shared_scans;
                for state in inner.consumers.values_mut() {
                    let CodexDiscoveryConsumerMode::Shared { queue } = &mut state.mode else {
                        continue;
                    };
                    if state.source_key.as_ref() != shared_source_key.as_ref() {
                        continue;
                    }
                    if queue.len() >= MAX_CONSUMER_DISCOVERY_BACKLOG {
                        state.mode = CodexDiscoveryConsumerMode::Replay {
                            generation: 0,
                            position: None,
                            observed_probe_revision: 0,
                        };
                        state.awaiting_ack = None;
                    } else {
                        queue.push_back((scan, queued.clone()));
                    }
                }
                drop(inner);
                continue;
            };
            let retire_source = inner
                .replay_indexes
                .get(&source_key)
                .is_some_and(|index| index.retire_when_idle)
                && !inner
                    .consumers
                    .values()
                    .any(|state| state.source_key.as_ref() == Some(&source_key));
            if retire_source {
                inner.replay_indexes.remove(&source_key);
                return Err(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "Codex replay source retired while scanning",
                });
            }
            let index = inner.replay_indexes.get_mut(&source_key).ok_or(
                TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "Codex replay index disappeared while scanning",
                },
            )?;
            // Only the scanner holding `scanning` advances the index
            // generation, and a source deregistered mid-scan is retired above
            // rather than removed, so the index is still the one it scanned.
            index.scanning = false;
            index.discovery = Some(discovery);
            let pass = result?;
            let changed = pass.next_frontier != index.frontier;
            let emitting_changed_corpus = index
                .discovery
                .as_ref()
                .and_then(|state| state.scan.as_ref())
                .is_some_and(|scan| !scan.validation);
            if !index.rebuilding && (changed || emitting_changed_corpus) {
                index.building_generation = index.generation.checked_add(1).ok_or(
                    TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                        detail: "Codex replay index generation exhausted",
                    },
                )?;
                index.rebuilding = true;
                index.building_paths.clear();
                index._building_memory.clear();
            }
            let additions = pass
                .report
                .paths
                .iter()
                .map(|path| CodexIndexedPath {
                    root_order: if path.starts_with(&source.sessions_dir) {
                        0
                    } else {
                        1
                    },
                    path: path.clone(),
                })
                .filter(|path| index.rebuilding && !index.building_paths.contains(path))
                .collect::<Vec<_>>();
            let retained_bytes = additions.iter().fold(0_u64, |total, path| {
                total.saturating_add(
                    u64::try_from(crate::runtime::source::path_byte_len(&path.path))
                        .unwrap_or(u64::MAX)
                        .saturating_add(
                            u64::try_from(std::mem::size_of::<CodexIndexedPath>())
                                .unwrap_or(u64::MAX),
                        ),
                )
            });
            if retained_bytes != 0 {
                let reservation = reserve_shared_jsonl_bytes(
                    retained_bytes,
                    "Codex shared replay path index capacity",
                )?
                .ok_or(TranscriptIngestError::BackgroundResourceUnavailable {
                    provider: PROVIDER,
                    resource: "Codex shared replay path index capacity",
                })?;
                index._building_memory.push(reservation);
            }
            index.building_paths.extend(additions);
            index
                .discovery
                .as_mut()
                .ok_or(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "Codex replay discovery state disappeared before acknowledgement",
                })?
                .acknowledge();
            let completed_probe_cycle = index
                .discovery
                .as_ref()
                .and_then(|state| state.idle.as_ref())
                .is_some_and(|idle| idle.next == 0);
            let completed_sweep = index
                .discovery
                .as_ref()
                .is_some_and(|state| state.scan.is_none() && state.idle.is_some());
            index.frontier = pass.next_frontier;
            if pass.next_frontier.is_complete() && completed_sweep {
                if index.rebuilding {
                    std::mem::swap(&mut index.paths, &mut index.building_paths);
                    std::mem::swap(&mut index._memory, &mut index._building_memory);
                    index.building_paths.clear();
                    index._building_memory.clear();
                    index.generation = index.building_generation;
                    index.rebuilding = false;
                    index.complete = true;
                    index.completed_enumerations = index
                        .completed_enumerations
                        .checked_add(1)
                        .ok_or(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                            detail: "Codex replay enumeration count exhausted",
                        })?;
                    index.files_considered = pass.report.files_considered;
                } else if !completed_probe_cycle {
                    return Ok(CodexDiscoveryDelivery::Pending(CodexScanProgress::Advanced));
                }
                index.probe_revision = index.probe_revision.checked_add(1).ok_or(
                    TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                        detail: "Codex replay probe revision exhausted",
                    },
                )?;
                // Deliver the completed index in this poll. Only an unfinished
                // scan needs another provider sweep.
                continue;
            }
            let progress = if completed_sweep {
                // The scan exhausted its candidates with incomplete coverage.
                // Only a source change or a later idle probe can unblock it.
                CodexScanProgress::Waiting
            } else {
                CodexScanProgress::Advanced
            };
            return Ok(CodexDiscoveryDelivery::Pending(progress));
        }
    }

    pub(crate) fn source_ledger(&self, consumer: &str) -> Option<SourceLedger> {
        self.inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .consumers
            .get(consumer)
            .map(|state| state.sources.clone())
    }

    /// The delivered paths `consumer` would still read, in delivery order, so
    /// speculative page reads never open a rollout admission will skip.
    fn paths_needing_source_read(
        &self,
        consumer: &str,
        paths: &[PathBuf],
    ) -> TranscriptIngestResult<Vec<PathBuf>> {
        let Some(ledger) = self.source_ledger(consumer) else {
            return Ok(paths.to_vec());
        };
        let mut needed = Vec::with_capacity(paths.len());
        for path in paths {
            let witness = match stat_if_present(path, "stat transcript for convergence")? {
                Some(metadata) => Witness::settled_file(path, &metadata)?,
                None => None,
            };
            if !witness.is_some_and(|witness| ledger.holds(&SourceKey::file(path), witness)) {
                needed.push(path.clone());
            }
        }
        Ok(needed)
    }

    /// Whether consuming this page advances a bounded scan that still needs work.
    pub(crate) fn acknowledge(&self, consumer: &str) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        let shared_frontier = inner.frontier;
        let shared_source_key = inner.source_key.clone();
        let Some(state) = inner.consumers.get_mut(consumer) else {
            return false;
        };
        let Some(acknowledged) = state.awaiting_ack.take() else {
            return false;
        };
        if let Some((generation, position, probe_revision)) = acknowledged.indexed_ack
            && let CodexDiscoveryConsumerMode::Replay {
                generation: consumer_generation,
                position: consumer_position,
                observed_probe_revision,
            } = &mut state.mode
            && *consumer_generation == generation
        {
            *consumer_position = position;
            *observed_probe_revision = probe_revision;
            if acknowledged.pass.next_frontier.is_complete()
                && shared_frontier == Some(acknowledged.pass.next_frontier)
                && state.source_key == shared_source_key
            {
                state.mode = CodexDiscoveryConsumerMode::Shared {
                    queue: VecDeque::new(),
                };
            }
        }
        acknowledged.continues_scan
    }
}

struct CodexPendingPass {
    pass: CodexDiscoveryPass,
    sources: Vec<CodexFileIdentity>,
}

struct CodexIdleProbe {
    directories: Vec<CodexDirectoryIdentity>,
    active_files: Vec<CodexFileIdentity>,
    next: usize,
    epoch: CodexCorpusEpoch,
    complete: bool,
    completed_probe_cycles: u16,
}

struct CodexRetainedScan {
    phase: CodexScanPhase,
    directories: Vec<CodexDirectoryIdentity>,
    epoch: CodexCorpusEpoch,
    complete: bool,
    skipped_oversized_entries: u64,
    files_considered: u64,
    active_files: BinaryHeap<Reverse<CodexFileIdentity>>,
    directory_bytes: u64,
    validation: bool,
}

enum CodexScanPhase {
    Directories {
        queued: VecDeque<(PathBuf, u8, u8, u64)>,
        current: Option<Box<CodexDirectoryListing>>,
    },
    Files {
        next_directory: usize,
        current: Option<Box<(usize, std::fs::ReadDir)>>,
        verification: Option<Box<(usize, std::fs::ReadDir, CodexDirectoryEntryFingerprint)>>,
        deferred: Option<Box<(PathBuf, std::fs::Metadata)>>,
        resume_directories: Option<CodexDirectoryResume>,
    },
}

struct CodexDirectoryResume {
    queued: VecDeque<(PathBuf, u8, u8, u64)>,
    current: Option<Box<CodexDirectoryListing>>,
}

/// Retain both the native iterator and its unfinished name witness across
/// budgeted discovery passes; neither can be reconstructed from an offset.
struct CodexDirectoryListing {
    path: PathBuf,
    depth: u8,
    root_order: u8,
    entries: std::fs::ReadDir,
    opening_stat: [u8; 32],
    fingerprint: Option<CodexDirectoryEntryFingerprint>,
    directory_index: usize,
}

#[derive(Clone, Copy)]
struct CodexDirectoryWitness {
    stat: [u8; 32],
    stable_stat: [u8; 32],
    entries: Option<[u8; 32]>,
}

#[derive(Clone)]
struct CodexDirectoryIdentity {
    path: PathBuf,
    root_order: u8,
    identity: Option<CodexDirectoryWitness>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct CodexFileIdentity {
    path: PathBuf,
    identity: [u8; 32],
}

impl Ord for CodexFileIdentity {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.path.cmp(&other.path)
    }
}

impl PartialOrd for CodexFileIdentity {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl CodexDiscoveryState {
    pub fn acknowledge(&mut self) {
        self.pending = None;
    }

    fn reset(&mut self, source: &CodexSource) {
        self.reset_for(source, false);
    }

    fn reset_for(&mut self, source: &CodexSource, validation: bool) {
        self.scan = Some(CodexRetainedScan::new(source, validation));
        self.pending = None;
        self.idle = None;
    }
}

impl CodexRetainedScan {
    fn new(source: &CodexSource, validation: bool) -> Self {
        Self {
            phase: CodexScanPhase::Directories {
                queued: VecDeque::from([
                    (source.sessions_dir.clone(), 0, 0, 0),
                    (source.archived_sessions_dir.clone(), 0, 1, 0),
                ]),
                current: None,
            },
            directories: Vec::new(),
            epoch: CodexCorpusEpoch::under_rollout_source_reading(),
            complete: true,
            skipped_oversized_entries: 0,
            files_considered: 0,
            active_files: BinaryHeap::new(),
            directory_bytes: 0,
            validation,
        }
    }
}

#[derive(Clone)]
pub struct CodexSource {
    sessions_dir: PathBuf,
    archived_sessions_dir: PathBuf,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct CodexDiscoverySourceKey {
    sessions_dir: PathBuf,
    archived_sessions_dir: PathBuf,
}

const EXACT_HOOK_DISCOVERY_UNITS_PER_CALL: usize = 64;
const MAX_EXACT_HOOK_SOURCE_AUTHORITIES: usize = 8;
const MAX_EXACT_HOOK_SESSION_REQUESTS: usize = 64;

pub(crate) struct CodexExactSessionLookupOutcome {
    pub paths: Vec<PathBuf>,
    pub source_deferred: bool,
    #[cfg(test)]
    pub files_considered: u64,
}

struct CodexExactSessionPathAuthority {
    sources: VecDeque<CodexExactSessionSourceState>,
    next_lease: u128,
}

struct CodexExactSessionSourceState {
    key: CodexDiscoverySourceKey,
    lease: u128,
    discovery: Option<CodexDiscoveryState>,
    frontier: CodexDiscoveryFrontier,
    indexed_targets: HashSet<PathBuf>,
    indexed_by_session: HashMap<String, Vec<PathBuf>>,
    indexed_path_bytes: u64,
    requested: VecDeque<CodexExactSessionRequest>,
    _memory: Option<ProcessSharedMemoryReservationV1>,
}

struct CodexExactSessionRequest {
    session_id: String,
    lease: u128,
    paths: Vec<PathBuf>,
    completed: bool,
    _memory: Option<ProcessSharedMemoryReservationV1>,
}

static CODEX_EXACT_SESSION_PATH_AUTHORITY: OnceLock<Mutex<CodexExactSessionPathAuthority>> =
    OnceLock::new();

impl Default for CodexExactSessionPathAuthority {
    fn default() -> Self {
        Self {
            sources: VecDeque::new(),
            next_lease: 1,
        }
    }
}

impl CodexExactSessionPathAuthority {
    fn issue_lease(&mut self) -> TranscriptIngestResult<u128> {
        let lease = self.next_lease;
        self.next_lease = self.next_lease.checked_add(1).ok_or(
            TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                detail: "exact Codex lookup lease authority exhausted",
            },
        )?;
        Ok(lease)
    }

    fn source_for_lease_mut(
        &mut self,
        key: &CodexDiscoverySourceKey,
        lease: u128,
        detail: &'static str,
    ) -> TranscriptIngestResult<&mut CodexExactSessionSourceState> {
        self.sources
            .iter_mut()
            .find(|entry| &entry.key == key && entry.lease == lease)
            .ok_or(TranscriptIngestError::InvalidCodexDiscoveryFrontier { detail })
    }

    fn source_index_or_admit(
        &mut self,
        key: CodexDiscoverySourceKey,
    ) -> TranscriptIngestResult<usize> {
        if let Some(index) = self.sources.iter().position(|entry| entry.key == key) {
            return Ok(index);
        }
        if self.sources.len() >= MAX_EXACT_HOOK_SOURCE_AUTHORITIES {
            let Some(completed) = self.sources.iter().position(|source| {
                !source.requested.is_empty()
                    && source.requested.iter().all(|request| request.completed)
            }) else {
                return Err(TranscriptIngestError::BackgroundResourceUnavailable {
                    provider: PROVIDER,
                    resource: "exact-session source lookup capacity",
                });
            };
            self.sources.remove(completed);
        }
        let source_bytes =
            TranscriptDiscoveryBounds::from_discovered_units(EXACT_HOOK_DISCOVERY_UNITS_PER_CALL)
                .max_discovery_bytes
                .saturating_mul(2)
                .saturating_add(
                    u64::try_from(std::mem::size_of::<CodexExactSessionSourceState>())
                        .unwrap_or(u64::MAX),
                );
        let memory = reserve_shared_jsonl_bytes(
            source_bytes,
            "exact-session source lookup resident-memory capacity",
        )?;
        let lease = self.issue_lease()?;
        self.sources.push_back(CodexExactSessionSourceState {
            key,
            lease,
            discovery: Some(CodexDiscoveryState::default()),
            frontier: CodexDiscoveryFrontier::initial(),
            indexed_targets: HashSet::new(),
            indexed_by_session: HashMap::new(),
            indexed_path_bytes: 0,
            requested: VecDeque::new(),
            _memory: memory,
        });
        Ok(self.sources.len().saturating_sub(1))
    }

    fn request_index_or_admit(
        &mut self,
        source_index: usize,
        session_id: String,
    ) -> TranscriptIngestResult<usize> {
        let source = self.sources.get_mut(source_index).ok_or(
            TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                detail: "exact Codex source authority disappeared",
            },
        )?;
        if let Some(index) = source
            .requested
            .iter()
            .position(|request| request.session_id == session_id)
        {
            return Ok(index);
        }
        if source.requested.len() >= MAX_EXACT_HOOK_SESSION_REQUESTS {
            let Some(completed) = source
                .requested
                .iter()
                .position(|request| request.completed)
            else {
                return Err(TranscriptIngestError::BackgroundResourceUnavailable {
                    provider: PROVIDER,
                    resource: "exact-session request lookup capacity",
                });
            };
            source.requested.remove(completed);
        }
        let request_bytes =
            TranscriptDiscoveryBounds::from_discovered_units(EXACT_HOOK_DISCOVERY_UNITS_PER_CALL)
                .max_discovery_bytes
                .saturating_add(u64::try_from(session_id.capacity()).unwrap_or(u64::MAX))
                .saturating_add(
                    u64::try_from(std::mem::size_of::<CodexExactSessionRequest>())
                        .unwrap_or(u64::MAX),
                );
        let memory = reserve_shared_jsonl_bytes(
            request_bytes,
            "exact-session request lookup resident-memory capacity",
        )?;
        let lease = self.issue_lease()?;
        let source = self.sources.get_mut(source_index).ok_or(
            TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                detail: "exact Codex source authority disappeared",
            },
        )?;
        let paths = source
            .indexed_by_session
            .get(&session_id)
            .cloned()
            .unwrap_or_default();
        source.requested.push_back(CodexExactSessionRequest {
            session_id,
            lease,
            completed: !paths.is_empty() || source.frontier.is_complete(),
            paths,
            _memory: memory,
        });
        Ok(source.requested.len().saturating_sub(1))
    }
}

impl CodexSource {
    fn discovery_key(&self) -> CodexDiscoverySourceKey {
        CodexDiscoverySourceKey {
            sessions_dir: self.sessions_dir.clone(),
            archived_sessions_dir: self.archived_sessions_dir.clone(),
        }
    }

    /// Advances one bounded retained discovery slice and resolves the exact
    /// rollout filename used by a Codex hook event. Repeated calls continue the
    /// same iterator instead of rereading the corpus prefix.
    #[tracing::instrument(name = "sessions.hosts.codex.find_session", level = "trace", skip_all)]
    pub(crate) fn find_session_transcript_paths_bounded(
        &self,
        session_id: &str,
    ) -> TranscriptIngestResult<CodexExactSessionLookupOutcome> {
        let authority = CODEX_EXACT_SESSION_PATH_AUTHORITY
            .get_or_init(|| Mutex::new(CodexExactSessionPathAuthority::default()));
        let key = self.discovery_key();
        let (source_lease, request_lease, cached_paths) = {
            let mut authority = authority.lock().map_err(|_| {
                TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "exact Codex session path authority lock is poisoned",
                }
            })?;
            let index = authority.source_index_or_admit(key.clone())?;
            let request_index = authority.request_index_or_admit(index, session_id.to_owned())?;
            let state = authority.sources.get_mut(index).ok_or(
                TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "exact Codex source authority disappeared",
                },
            )?;
            let request = state.requested.get_mut(request_index).ok_or(
                TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "exact Codex request authority disappeared",
                },
            )?;
            (state.lease, request.lease, request.paths.clone())
        };
        if !cached_paths.is_empty() {
            let existing = cached_paths
                .iter()
                .filter(|path| path.exists())
                .cloned()
                .collect::<HashSet<_>>();
            let cached = cached_paths.into_iter().collect::<HashSet<_>>();
            let mut authority = authority.lock().map_err(|_| {
                TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "exact Codex session path authority lock is poisoned",
                }
            })?;
            let state = authority.source_for_lease_mut(
                &key,
                source_lease,
                "exact Codex source lease expired during cached-path validation",
            )?;
            let request = state
                .requested
                .iter_mut()
                .find(|request| request.session_id == session_id && request.lease == request_lease)
                .ok_or(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "exact Codex request lease expired during cached-path validation",
                })?;
            request
                .paths
                .retain(|path| !cached.contains(path) || existing.contains(path));
            if !request.paths.is_empty() {
                return Ok(CodexExactSessionLookupOutcome {
                    paths: request.paths.clone(),
                    source_deferred: false,
                    #[cfg(test)]
                    files_considered: 0,
                });
            }
            request.completed = false;
        }
        let (mut discovery, frontier) = {
            let mut authority = authority.lock().map_err(|_| {
                TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "exact Codex session path authority lock is poisoned",
                }
            })?;
            let state = authority.source_for_lease_mut(
                &key,
                source_lease,
                "exact Codex source lease expired before scanning",
            )?;
            let request = state
                .requested
                .iter_mut()
                .find(|request| request.session_id == session_id && request.lease == request_lease)
                .ok_or(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "exact Codex request lease expired before scanning",
                })?;
            request.completed = false;
            let Some(discovery) = state.discovery.take() else {
                return Ok(CodexExactSessionLookupOutcome {
                    paths: Vec::new(),
                    source_deferred: true,
                    #[cfg(test)]
                    files_considered: 0,
                });
            };
            (discovery, state.frontier)
        };

        let bounds =
            TranscriptDiscoveryBounds::from_discovered_units(EXACT_HOOK_DISCOVERY_UNITS_PER_CALL);
        #[cfg(test)]
        let files_considered_before = discovery
            .scan
            .as_ref()
            .map_or(0, |scan| scan.files_considered);
        let result = self.discover_transcript_paths_with_state(bounds, frontier, &mut discovery);
        let pass = match result {
            Ok(pass) => pass,
            Err(error) => {
                let mut authority = authority.lock().map_err(|_| {
                    TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                        detail: "exact Codex session path authority lock is poisoned",
                    }
                })?;
                if let Ok(state) = authority.source_for_lease_mut(
                    &key,
                    source_lease,
                    "exact Codex source lease expired while restoring failed scan",
                ) {
                    state.discovery = Some(discovery);
                }
                return Err(error);
            }
        };
        let canonical_candidates = pass
            .report
            .paths
            .iter()
            .filter_map(|path| {
                path.file_name()
                    .and_then(|value| value.to_str())
                    .map(|name| (name.to_owned(), path))
            })
            .map(|(name, path)| {
                std::fs::canonicalize(path)
                    .map(|canonical| (name, canonical))
                    .map_err(|source| TranscriptIngestError::ScanIo {
                        operation: "resolve exact Codex session candidate",
                        path: path.clone(),
                        source,
                    })
            })
            .collect::<TranscriptIngestResult<Vec<_>>>();
        let canonical_candidates = match canonical_candidates {
            Ok(candidates) => candidates,
            Err(error) => {
                let mut authority = authority.lock().map_err(|_| {
                    TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                        detail: "exact Codex session path authority lock is poisoned",
                    }
                })?;
                if let Ok(state) = authority.source_for_lease_mut(
                    &key,
                    source_lease,
                    "exact Codex source lease expired while restoring canonicalization failure",
                ) {
                    state.discovery = Some(discovery);
                }
                return Err(error);
            }
        };
        let mut authority =
            authority
                .lock()
                .map_err(|_| TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "exact Codex session path authority lock is poisoned",
                })?;
        let state = authority.source_for_lease_mut(
            &key,
            source_lease,
            "exact Codex source lease expired while scanning",
        )?;
        let request_bounds =
            TranscriptDiscoveryBounds::from_discovered_units(EXACT_HOOK_DISCOVERY_UNITS_PER_CALL);
        let mut indexed_additions: Vec<(PathBuf, Vec<String>)> = Vec::new();
        let mut indexed_addition_targets = HashSet::new();
        let mut indexed_path_bytes = state.indexed_path_bytes;
        let mut additions: Vec<(usize, PathBuf)> = Vec::new();
        for (name, canonical) in canonical_candidates {
            if !state.indexed_targets.contains(&canonical)
                && indexed_addition_targets.insert(canonical.clone())
            {
                let path_bytes = u64::try_from(crate::runtime::source::path_byte_len(&canonical))
                    .unwrap_or(u64::MAX);
                let next_indexed_path_bytes = indexed_path_bytes.saturating_add(path_bytes);
                if next_indexed_path_bytes > request_bounds.max_discovery_bytes {
                    state.discovery = Some(discovery);
                    return Err(TranscriptIngestError::BackgroundResourceUnavailable {
                        provider: PROVIDER,
                        resource: "exact-session source path index capacity",
                    });
                }
                indexed_path_bytes = next_indexed_path_bytes;
                let mut session_keys = Vec::new();
                if let Some(stem) = name
                    .strip_prefix("rollout-")
                    .and_then(|value| value.strip_suffix(".jsonl"))
                {
                    session_keys.push(stem.to_owned());
                    if stem.len() >= 36 {
                        let candidate = &stem[stem.len() - 36..];
                        if candidate.as_bytes().get(8) == Some(&b'-')
                            && candidate.as_bytes().get(13) == Some(&b'-')
                            && candidate.as_bytes().get(18) == Some(&b'-')
                            && candidate.as_bytes().get(23) == Some(&b'-')
                            && candidate != stem
                        {
                            session_keys.push(candidate.to_owned());
                        }
                    }
                }
                indexed_additions.push((canonical.clone(), session_keys));
            }
            let matching = state
                .requested
                .iter()
                .enumerate()
                .filter_map(|(index, request)| name.contains(&request.session_id).then_some(index))
                .collect::<Vec<_>>();
            for request_index in matching {
                let request = state.requested.get(request_index).ok_or(
                    TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                        detail: "exact Codex request authority disappeared while matching",
                    },
                )?;
                if request.paths.contains(&canonical)
                    || additions
                        .iter()
                        .any(|(index, path)| *index == request_index && path == &canonical)
                {
                    continue;
                }
                let retained_paths = request
                    .paths
                    .iter()
                    .map(|path| crate::runtime::source::path_byte_len(path))
                    .chain(additions.iter().filter_map(|(index, path)| {
                        (*index == request_index)
                            .then_some(crate::runtime::source::path_byte_len(path))
                    }))
                    .fold(0_usize, usize::saturating_add);
                let next_path_bytes = retained_paths
                    .saturating_add(crate::runtime::source::path_byte_len(&canonical));
                let retained_count = request.paths.len().saturating_add(
                    additions
                        .iter()
                        .filter(|(index, _)| *index == request_index)
                        .count(),
                );
                if retained_count >= request_bounds.max_files
                    || u64::try_from(next_path_bytes).unwrap_or(u64::MAX)
                        > request_bounds.max_discovery_bytes
                {
                    state.discovery = Some(discovery);
                    return Err(TranscriptIngestError::BackgroundResourceUnavailable {
                        provider: PROVIDER,
                        resource: "exact-session retained path capacity",
                    });
                }
                additions.push((request_index, canonical.clone()));
            }
        }
        for (canonical, session_keys) in indexed_additions {
            state.indexed_targets.insert(canonical.clone());
            for session_key in session_keys {
                let paths = state.indexed_by_session.entry(session_key).or_default();
                if let Err(index) = paths.binary_search(&canonical) {
                    paths.insert(index, canonical.clone());
                }
            }
        }
        state.indexed_path_bytes = indexed_path_bytes;
        for (request_index, canonical) in additions {
            let request = state.requested.get_mut(request_index).ok_or(
                TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                    detail: "exact Codex request authority disappeared while publishing",
                },
            )?;
            if let Err(index) = request.paths.binary_search(&canonical) {
                request.paths.insert(index, canonical);
            }
            request.completed = true;
        }
        discovery.acknowledge();
        state.frontier = pass.next_frontier;
        state.discovery = Some(discovery);
        if pass.next_frontier.is_complete() {
            for request in &mut state.requested {
                request.completed = true;
            }
        }
        let paths = state
            .requested
            .iter()
            .find(|request| request.session_id == session_id && request.lease == request_lease)
            .ok_or(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                detail: "exact Codex request lease expired while publishing",
            })?
            .paths
            .clone();
        Ok(CodexExactSessionLookupOutcome {
            source_deferred: paths.is_empty() && !pass.next_frontier.is_complete(),
            paths,
            #[cfg(test)]
            files_considered: pass
                .report
                .files_considered
                .saturating_sub(files_considered_before),
        })
    }

    /// Source rooted at the real `~/.codex`. Returns `None` when the
    /// home directory cannot be resolved.
    pub fn new() -> Option<Self> {
        let home = crate::runtime::home_dir()?;
        Some(Self::with_home(&home))
    }

    /// Source rooted at `<home>/.codex` (used by tests).
    pub fn with_home(home: &Path) -> Self {
        let codex_home = home.join(".codex");
        Self {
            sessions_dir: codex_home.join("sessions"),
            archived_sessions_dir: codex_home.join("archived_sessions"),
        }
    }

    /// Bounded discovery for long-lived schedulers. The caller must
    /// acknowledge only after every returned path was dispositioned and any
    /// advanced durable frontier was persisted.
    #[tracing::instrument(name = "sessions.hosts.codex.discover", level = "trace", skip_all)]
    pub(crate) fn discover_transcript_paths_with_state(
        &self,
        bounds: TranscriptDiscoveryBounds,
        frontier: CodexDiscoveryFrontier,
        state: &mut CodexDiscoveryState,
    ) -> TranscriptIngestResult<CodexDiscoveryPass> {
        if let Some(pending) = &state.pending {
            let mut valid = true;
            for source in &pending.sources {
                let metadata = match std::fs::metadata(&source.path) {
                    Ok(metadata) => metadata,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        valid = false;
                        break;
                    }
                    Err(source_error) => {
                        return Err(TranscriptIngestError::ScanIo {
                            operation: "revalidate pending Codex transcript",
                            path: source.path.clone(),
                            source: source_error,
                        });
                    }
                };
                if !metadata.is_file()
                    || codex_corpus_identity(
                        &source.path,
                        &metadata,
                        change_stamp(&source.path, &metadata),
                    )? != source.identity
                {
                    valid = false;
                    break;
                }
            }
            if valid {
                let mut pass = pending.pass.clone();
                if !pass.next_frontier.is_complete() {
                    pass.next_frontier = frontier.for_coverage(false);
                }
                return Ok(pass);
            }
            state.reset(self);
        }
        let work_limit = bounds.max_files.max(1);
        let mut restart_idle = None;
        if let Some(idle) = &mut state.idle {
            let mut changed = false;
            let mut completed_cycle = false;
            let authority_len = idle
                .directories
                .len()
                .saturating_add(idle.active_files.len());
            // Hot prefix first: the newest bucket and its ancestors are where a
            // new session lands. A settled directory timestamp proves no entry
            // was added; inside the kernel's coarse timestamp quantum that
            // timestamp can stay put across a create, so the entry names are
            // the witness. Rotation alone would defer that discovery by a
            // whole cycle, so probe the hot prefix on every poll.
            let hot = idle.directories.len().min(IDLE_HOT_DIRECTORIES);
            for directory in idle.directories.iter().take(hot) {
                if codex_directory_changed(&directory.path, directory.identity)? {
                    changed = true;
                    break;
                }
            }
            let probes = if changed {
                0
            } else {
                // Stop at the cycle boundary so a bounded replay probe can
                // publish its completed revision before starting another lap.
                work_limit.min(authority_len.saturating_sub(idle.next))
            };
            for _ in 0..probes {
                let index = idle.next % authority_len;
                idle.next = if index + 1 == authority_len {
                    completed_cycle = true;
                    0
                } else {
                    index + 1
                };
                // The hot prefix was already checked earlier in this tick.
                // Advance the rotating cursor through it without repeating
                // directory stats or unsettled entry-name fingerprint scans.
                if index < hot {
                    continue;
                }
                if let Some(directory) = idle.directories.get(index) {
                    if codex_directory_changed(&directory.path, directory.identity)? {
                        changed = true;
                        break;
                    }
                } else {
                    let file = &idle.active_files[index - idle.directories.len()];
                    let metadata = match std::fs::metadata(&file.path) {
                        Ok(metadata) => metadata,
                        Err(source) if source.kind() == std::io::ErrorKind::NotFound => {
                            changed = true;
                            break;
                        }
                        Err(source) => {
                            return Err(TranscriptIngestError::ScanIo {
                                operation: "stat retained Codex active transcript",
                                path: file.path.clone(),
                                source,
                            });
                        }
                    };
                    if !metadata.is_file()
                        || codex_corpus_identity(
                            &file.path,
                            &metadata,
                            change_stamp(&file.path, &metadata),
                        )? != file.identity
                    {
                        changed = true;
                        break;
                    }
                }
            }
            if !changed {
                if completed_cycle {
                    idle.completed_probe_cycles = idle.completed_probe_cycles.saturating_add(1);
                    if idle.completed_probe_cycles >= IDLE_FULL_VALIDATION_CYCLES {
                        restart_idle = Some(true);
                    } else {
                        let next_frontier = if idle.complete {
                            CodexDiscoveryFrontier::complete(idle.epoch)
                        } else {
                            CodexDiscoveryFrontier::in_progress(idle.epoch)
                        };
                        return Ok(CodexDiscoveryPass {
                            report: FileDiscoveryReport {
                                paths: Vec::new(),
                                truncated: (!idle.complete)
                                    .then_some(FileDiscoveryLimit::FileCount),
                                skipped_oversized_entries: 0,
                                bytes_charged: 0,
                                files_considered: 0,
                            },
                            next_frontier,
                            selected_sources: Vec::new(),
                            _shared_page_pin: None,
                        });
                    }
                } else {
                    let next_frontier = if idle.complete {
                        CodexDiscoveryFrontier::complete(idle.epoch)
                    } else {
                        CodexDiscoveryFrontier::in_progress(idle.epoch)
                    };
                    return Ok(CodexDiscoveryPass {
                        report: FileDiscoveryReport {
                            paths: Vec::new(),
                            truncated: (!idle.complete).then_some(FileDiscoveryLimit::FileCount),
                            skipped_oversized_entries: 0,
                            bytes_charged: 0,
                            files_considered: 0,
                        },
                        next_frontier,
                        selected_sources: Vec::new(),
                        _shared_page_pin: None,
                    });
                }
            } else {
                // The probe only proves *that* the corpus moved, not *where*.
                // Restarting straight into an emit sweep hands back whatever
                // the first `max_files` directory entries happen to be, so a
                // session created in a bucket that already holds more files
                // than the pass cap could be starved behind arbitrary
                // same-bucket siblings. Restart into a validation sweep: it
                // measures the whole corpus and reports the newest retained
                // window, and the emit sweep it hands off to still covers the
                // rest across later passes.
                restart_idle = Some(true);
            }
        }
        if let Some(validation) = restart_idle {
            state.reset_for(self, validation);
        }
        if state.scan.is_none() {
            state.reset_for(self, frontier.is_complete());
        }
        let pass = retained_scan_step(self, state, bounds, frontier)?;
        let sources = pass.selected_sources.clone();
        state.pending = Some(CodexPendingPass {
            pass: pass.clone(),
            sources,
        });
        Ok(pass)
    }

    /// One bounded standalone discovery pass.
    ///
    /// Standalone callers intentionally do not claim durable completion when a
    /// tree exceeds one pass. Long-lived schedulers use
    /// [`Self::discover_transcript_paths_with_state`] to retain the directory
    /// iterators and converge without rescanning a prefix.
    pub(crate) fn discover_transcript_paths_with_frontier(
        &self,
        bounds: TranscriptDiscoveryBounds,
        frontier: CodexDiscoveryFrontier,
    ) -> TranscriptIngestResult<CodexDiscoveryPass> {
        let mut state = CodexDiscoveryState::default();
        self.discover_transcript_paths_with_state(bounds, frontier, &mut state)
    }

    /// One standalone bounded discovery pass from the initial sweep frontier.
    ///
    /// Hook admission has no durable discovery frontier of its own. The typed
    /// pass retains truncation and filesystem failures instead of collapsing
    /// them to an empty path list.
    pub fn discover_transcript_paths_bounded(
        &self,
        bounds: TranscriptDiscoveryBounds,
    ) -> TranscriptIngestResult<CodexDiscoveryPass> {
        self.discover_transcript_paths_with_frontier(bounds, CodexDiscoveryFrontier::initial())
    }

    pub(crate) async fn discover_transcript_paths_with_frontier_async(
        &self,
        bounds: TranscriptDiscoveryBounds,
        frontier: CodexDiscoveryFrontier,
    ) -> TranscriptIngestResult<CodexDiscoveryPass> {
        let source = self.clone();
        crate::runtime::source::run_blocking_transcript_section("codex", move || {
            source.discover_transcript_paths_with_frontier(bounds, frontier)
        })
        .await?
    }

    /// Runs a bounded standalone discovery slice on the native blocking
    /// pool used by the historical project provider.
    pub async fn discover_transcript_paths_bounded_async(
        &self,
        bounds: TranscriptDiscoveryBounds,
    ) -> TranscriptIngestResult<CodexDiscoveryPass> {
        self.discover_transcript_paths_with_frontier_async(
            bounds,
            CodexDiscoveryFrontier::initial(),
        )
        .await
    }
}

/// Bump when a rollout file's observation source mapping changes; every
/// completion claim recorded under the old reading then misses once.
const CODEX_ROLLOUT_SOURCE_READING: &[u8] = b"tracedecay.codex.rollout-source-reading.v2\0";
const CODEX_FRONTIER_SWEEPING_V2: u64 = 2;
const CODEX_FRONTIER_COMPLETE_V2: u64 = 3;

/// Versioned durable Codex discovery authority.
///
/// The frontier and epoch use separate `ParseOffset` records. The frontier's
/// numeric fields are zero and `file_id` is the V2 sweep discriminant. The
/// epoch record is an independent 128-bit commutative corpus digest plus exact
/// file count. No authority field is packed, wrapped, masked, or clamped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CodexDiscoveryFrontier {
    epoch: CodexCorpusEpoch,
    state: CodexDiscoverySweep,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CodexDiscoverySweep {
    InProgress,
    Complete,
}

impl CodexDiscoveryFrontier {
    pub(crate) const fn initial() -> Self {
        Self {
            epoch: CodexCorpusEpoch::initial(),
            state: CodexDiscoverySweep::InProgress,
        }
    }

    const fn in_progress(epoch: CodexCorpusEpoch) -> Self {
        Self {
            epoch,
            state: CodexDiscoverySweep::InProgress,
        }
    }

    const fn complete(epoch: CodexCorpusEpoch) -> Self {
        Self {
            epoch,
            state: CodexDiscoverySweep::Complete,
        }
    }

    pub(crate) const fn is_complete(self) -> bool {
        matches!(self.state, CodexDiscoverySweep::Complete)
    }

    pub(crate) const fn for_coverage(self, coverage_complete: bool) -> Self {
        if self.is_complete() && !coverage_complete {
            Self::in_progress(self.epoch)
        } else {
            self
        }
    }

    pub(crate) fn from_parse_offsets(
        frontier: ParseOffset,
        epoch: ParseOffset,
    ) -> TranscriptIngestResult<Self> {
        let epoch = CodexCorpusEpoch::from_parse_offset(epoch);
        let decoded = match frontier.file_id {
            0 if frontier == ParseOffset::default() => Ok(Self::initial()),
            CODEX_FRONTIER_SWEEPING_V2 if frontier.byte_offset == 0 && frontier.mtime == 0 => {
                Ok(Self::in_progress(epoch))
            }
            CODEX_FRONTIER_COMPLETE_V2 if frontier.byte_offset == 0 && frontier.mtime == 0 => {
                Ok(Self::complete(epoch))
            }
            _ => Err(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                detail: "unknown durable frontier version or state",
            }),
        }?;
        Ok(decoded)
    }

    pub(crate) const fn into_parse_offsets(self) -> (ParseOffset, ParseOffset) {
        if self.epoch.is_initial() && matches!(self.state, CodexDiscoverySweep::InProgress) {
            return (
                ParseOffset {
                    byte_offset: 0,
                    mtime: 0,
                    file_id: 0,
                },
                ParseOffset {
                    byte_offset: 0,
                    mtime: 0,
                    file_id: 0,
                },
            );
        }
        let state = match self.state {
            CodexDiscoverySweep::InProgress => CODEX_FRONTIER_SWEEPING_V2,
            CodexDiscoverySweep::Complete => CODEX_FRONTIER_COMPLETE_V2,
        };
        (
            ParseOffset {
                byte_offset: 0,
                mtime: 0,
                file_id: state,
            },
            self.epoch.into_parse_offset(),
        )
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct CodexCorpusEpoch {
    high: u64,
    low: u64,
    files: u64,
}

impl CodexCorpusEpoch {
    const fn initial() -> Self {
        Self {
            high: 0,
            low: 0,
            files: 0,
        }
    }

    const fn is_initial(self) -> bool {
        self.high == 0 && self.low == 0 && self.files == 0
    }

    fn under_rollout_source_reading() -> Self {
        let mut epoch = Self::initial();
        epoch.fold(Sha256::digest(CODEX_ROLLOUT_SOURCE_READING).into());
        epoch
    }

    const fn from_parse_offset(offset: ParseOffset) -> Self {
        Self {
            high: offset.byte_offset,
            low: offset.mtime,
            files: offset.file_id,
        }
    }

    const fn into_parse_offset(self) -> ParseOffset {
        ParseOffset {
            byte_offset: self.high,
            mtime: self.low,
            file_id: self.files,
        }
    }

    fn fold(&mut self, digest: [u8; 32]) {
        let mut high = [0u8; 8];
        let mut low = [0u8; 8];
        high.copy_from_slice(&digest[..8]);
        low.copy_from_slice(&digest[8..16]);
        self.high ^= u64::from_be_bytes(high);
        self.low ^= u64::from_be_bytes(low);
    }

    fn observe(&mut self, digest: [u8; 32]) -> TranscriptIngestResult<()> {
        self.fold(digest);
        self.files = self.files.checked_add(1).ok_or(
            TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                detail: "Codex corpus file count overflowed",
            },
        )?;
        Ok(())
    }
}

/// Outcome of one recent-first Codex discovery pass.
#[derive(Clone, Debug)]
pub struct CodexDiscoveryPass {
    pub report: FileDiscoveryReport,
    pub(crate) next_frontier: CodexDiscoveryFrontier,
    selected_sources: Vec<CodexFileIdentity>,
    _shared_page_pin: Option<std::sync::Arc<SharedJsonlPathPin>>,
}

impl CodexDiscoveryPass {
    /// Pinning canonicalizes every path. The hub pins outside its lock
    /// because native ingest workers read their source ledgers under it.
    fn with_page_pin(mut self) -> Self {
        self._shared_page_pin = Some(std::sync::Arc::new(pin_shared_jsonl_paths(
            &self.report.paths,
        )));
        self
    }
}

fn retained_scan_step(
    source: &CodexSource,
    state: &mut CodexDiscoveryState,
    bounds: TranscriptDiscoveryBounds,
    frontier: CodexDiscoveryFrontier,
) -> TranscriptIngestResult<CodexDiscoveryPass> {
    let scan = state
        .scan
        .as_mut()
        .ok_or(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
            detail: "retained Codex scan state is missing",
        })?;
    let work_limit = bounds.max_files.max(1);
    // The structural walk and the candidate walk are distinct bounded budgets.
    // Charging both against one counter lets a deep-but-small tree spend the
    // whole pass discovering its own bucket layout, leaving nothing to retain
    // candidates with. A corpus far under `max_files` then reports truncation
    // forever. Each phase is bounded independently.
    // Reaching one candidate can require walking every component of its dated
    // bucket path. Scale structural work with the requested candidate slice
    // and the accepted depth, rather than raising every call to the global
    // retained-directory ceiling.
    let directory_work_limit =
        work_limit.saturating_mul(usize::from(MAX_SCAN_DEPTH).saturating_add(2));
    let mut directory_work = 0usize;
    // Flat archived directories can contain thousands of non-transcript
    // entries. Retain their ReadDir cursor across turns, just as for child
    // directories, instead of enumerating the whole archive in one call.
    let mut directory_entries = 0usize;
    let mut file_work = 0usize;
    let mut paths = Vec::new();
    let mut selected_sources = Vec::new();
    let mut bytes_charged = 0u64;
    let metadata_charge = std::mem::size_of::<std::fs::Metadata>() as u64;
    let mut discovery_limit = None;

    loop {
        match &mut scan.phase {
            CodexScanPhase::Directories { queued, current } => {
                if directory_work >= directory_work_limit {
                    break;
                }
                if !scan.directories.is_empty()
                    && (scan.directories.len().saturating_add(queued.len()) >= MAX_BUCKET_DIRS
                        || scan.directory_bytes >= bounds.max_discovery_bytes)
                {
                    let resume_directories = CodexDirectoryResume {
                        queued: std::mem::take(queued),
                        current: current.take(),
                    };
                    scan.phase = CodexScanPhase::Files {
                        next_directory: 0,
                        current: None,
                        verification: None,
                        deferred: None,
                        resume_directories: Some(resume_directories),
                    };
                    continue;
                }
                if current.is_none() {
                    let Some((path, depth, root_order, retained_charge)) = queued.pop_front()
                    else {
                        scan.directories.sort_unstable_by(|left, right| {
                            left.root_order.cmp(&right.root_order).then_with(|| {
                                if left.root_order == 0 {
                                    right.path.cmp(&left.path)
                                } else {
                                    left.path.cmp(&right.path)
                                }
                            })
                        });
                        scan.phase = CodexScanPhase::Files {
                            next_directory: 0,
                            current: None,
                            verification: None,
                            deferred: None,
                            resume_directories: None,
                        };
                        continue;
                    };
                    directory_work += 1;
                    let charge = if retained_charge == 0 {
                        candidate_charge(&path, metadata_charge)?
                    } else {
                        retained_charge
                    };
                    if path_byte_len(&path) > bounds.max_path_bytes
                        || metadata_charge > bounds.max_metadata_bytes
                    {
                        // Unrepresentable under these bounds: the directory can
                        // never be retained, so the sweep is genuinely partial.
                        scan.complete = false;
                        discovery_limit = Some(FileDiscoveryLimit::DiscoveryBytes);
                        continue;
                    }
                    if retained_charge == 0
                        && scan
                            .directory_bytes
                            .checked_add(charge)
                            .is_none_or(|total| total > bounds.max_discovery_bytes)
                    {
                        // Merely out of retention bytes for this chunk. Dropping
                        // the directory here permanently poisoned `complete`, so
                        // a tight byte budget could cover every file and still
                        // never earn the sweep-complete watermark. Defer it the
                        // same way an over-budget child directory is deferred:
                        // drain what is retained, then resume from this entry.
                        if scan.directories.is_empty() {
                            return Err(TranscriptIngestError::ScanIo {
                                operation: "retain Codex transcript directory authority",
                                path,
                                source: std::io::Error::new(
                                    std::io::ErrorKind::InvalidInput,
                                    "Codex discovery byte budget cannot retain one directory",
                                ),
                            });
                        }
                        queued.push_front((path, depth, root_order, 0));
                        let resume_directories = CodexDirectoryResume {
                            queued: std::mem::take(queued),
                            current: current.take(),
                        };
                        scan.phase = CodexScanPhase::Files {
                            next_directory: 0,
                            current: None,
                            verification: None,
                            deferred: None,
                            resume_directories: Some(resume_directories),
                        };
                        continue;
                    }
                    if retained_charge == 0 {
                        scan.directory_bytes = scan.directory_bytes.checked_add(charge).ok_or(
                            TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                                detail: "Codex retained-directory charge overflowed",
                            },
                        )?;
                    }
                    // Do not enumerate a potentially huge unsettled archive
                    // just to obtain its witness before the bounded iterator.
                    let stat = directory_scan_witness(&path)?;
                    let identity = stat.as_ref().map(|witness| CodexDirectoryWitness {
                        stat: witness.stat,
                        stable_stat: witness.stable_stat,
                        entries: None,
                    });
                    let directory_index = scan.directories.len();
                    scan.directories.push(CodexDirectoryIdentity {
                        path: path.clone(),
                        root_order,
                        identity,
                    });
                    let Some(opening_stat) = identity.map(|witness| witness.stable_stat) else {
                        continue;
                    };
                    let listed = std::fs::read_dir(&path).map_err(|source| {
                        TranscriptIngestError::ScanIo {
                            operation: "enumerate Codex transcript directories",
                            path: path.clone(),
                            source,
                        }
                    })?;
                    *current = Some(Box::new(CodexDirectoryListing {
                        path,
                        depth,
                        root_order,
                        entries: listed,
                        opening_stat,
                        fingerprint: stat
                            .filter(|witness| !witness.settled)
                            .map(|_| CodexDirectoryEntryFingerprint::default()),
                        directory_index,
                    }));
                    continue;
                }
                let directory = current.as_deref_mut().ok_or(
                    TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                        detail: "retained Codex directory iterator disappeared",
                    },
                )?;
                if directory_entries >= directory_work_limit {
                    break;
                }
                match directory.entries.next() {
                    Some(entry) => {
                        directory_entries += 1;
                        let entry = entry.map_err(|source| TranscriptIngestError::ScanIo {
                            operation: "read Codex transcript directory entry",
                            path: directory.path.clone(),
                            source,
                        })?;
                        let file_type =
                            entry
                                .file_type()
                                .map_err(|source| TranscriptIngestError::ScanIo {
                                    operation: "read Codex transcript entry type",
                                    path: entry.path(),
                                    source,
                                })?;
                        if let Some(fingerprint) = directory.fingerprint.as_mut() {
                            fingerprint.observe(&entry.file_name(), file_type)?;
                        }
                        // Rollout files are not structural work. Charging them
                        // here spends the pass on names that are not child
                        // directories, so the newest sessions are not emitted
                        // until every older day has been listed.
                        if file_type.is_dir() && !file_type.is_symlink() {
                            directory_work += 1;
                            if directory.depth >= MAX_SCAN_DEPTH {
                                return Err(TranscriptIngestError::ScanIo {
                                    operation: "traverse Codex transcript directory depth",
                                    path: entry.path(),
                                    source: std::io::Error::new(
                                        std::io::ErrorKind::InvalidData,
                                        "Codex transcript directory exceeds maximum depth",
                                    ),
                                });
                            } else {
                                let child = entry.path();
                                let charge = candidate_charge(&child, metadata_charge)?;
                                if path_byte_len(&child) > bounds.max_path_bytes
                                    || metadata_charge > bounds.max_metadata_bytes
                                {
                                    return Err(TranscriptIngestError::ScanIo {
                                        operation: "retain Codex transcript directory authority",
                                        path: child,
                                        source: std::io::Error::new(
                                            std::io::ErrorKind::InvalidInput,
                                            "Codex discovery bounds cannot represent directory",
                                        ),
                                    });
                                }
                                let charged = scan.directory_bytes.checked_add(charge).ok_or(
                                    TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                                        detail: "Codex retained-directory charge overflowed",
                                    },
                                )?;
                                if charged > bounds.max_discovery_bytes {
                                    if scan.directories.is_empty() {
                                        return Err(TranscriptIngestError::ScanIo {
                                            operation: "retain Codex transcript directory authority",
                                            path: child,
                                            source: std::io::Error::new(
                                                std::io::ErrorKind::InvalidInput,
                                                "Codex discovery byte budget cannot retain one directory",
                                            ),
                                        });
                                    }
                                    queued.push_front((
                                        child,
                                        directory.depth.checked_add(1).ok_or(
                                            TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                                                detail: "Codex transcript directory depth overflowed",
                                            },
                                        )?,
                                        directory.root_order,
                                        0,
                                    ));
                                    let resume_directories = CodexDirectoryResume {
                                        queued: std::mem::take(queued),
                                        current: current.take(),
                                    };
                                    scan.phase = CodexScanPhase::Files {
                                        next_directory: 0,
                                        current: None,
                                        verification: None,
                                        deferred: None,
                                        resume_directories: Some(resume_directories),
                                    };
                                    continue;
                                }
                                scan.directory_bytes = charged;
                                queued.push_front((
                                    child,
                                    directory.depth.checked_add(1).ok_or(
                                        TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                                            detail: "Codex transcript directory depth overflowed",
                                        },
                                    )?,
                                    directory.root_order,
                                    charge,
                                ));
                            }
                        }
                    }
                    None => {
                        // A budgeted ReadDir can span many scheduler turns.
                        // If the directory changed while we held it, the
                        // iterator may omit new entries. Never publish a
                        // complete corpus frontier from that mixed snapshot.
                        let closing_stat = directory_scan_witness(&directory.path)?;
                        if closing_stat.as_ref().map(|stat| stat.stable_stat)
                            != Some(directory.opening_stat)
                        {
                            scan.complete = false;
                        }
                        // Chunks can retire their directory identity while
                        // retaining the unfinished iterator. The opening
                        // witness still fences coverage in that case.
                        if let Some(identity) = scan
                            .directories
                            .get_mut(directory.directory_index)
                            .filter(|item| {
                                item.path == directory.path
                                    && item.root_order == directory.root_order
                            })
                            .and_then(|item| item.identity.as_mut())
                        {
                            if let Some(fingerprint) = directory.fingerprint.take() {
                                identity.entries = Some(fingerprint.finish());
                            }
                            // Commit the closing witness so the idle probe
                            // compares against the state this sweep actually
                            // certified, not a stale unsettled sample.
                            if let Some(closing) = closing_stat {
                                identity.stat = closing.stat;
                                identity.stable_stat = closing.stable_stat;
                            }
                        }
                        *current = None;
                    }
                }
            }
            CodexScanPhase::Files {
                next_directory,
                current,
                verification,
                deferred,
                resume_directories,
            } => {
                // Validation retains its iterator and epoch across calls just
                // like an emit sweep. It emits no candidates, but must still
                // obey the per-call work budget so a large Codex history cannot
                // monopolize one scheduler turn.
                if paths.len() >= bounds.max_files || file_work >= work_limit {
                    break;
                }
                let candidate = if let Some(candidate) = deferred.take() {
                    Some(*candidate)
                } else {
                    loop {
                        // An unsettled directory's native timestamp can alias
                        // a new entry while a file iterator is suspended.
                        // Verify eligible names through a fresh, bounded walk.
                        if let Some((directory_index, entries, fingerprint)) =
                            verification.as_deref_mut()
                        {
                            if file_work >= work_limit {
                                break None;
                            }
                            match entries.next() {
                                Some(entry) => {
                                    file_work += 1;
                                    let entry =
                                        entry.map_err(|source| TranscriptIngestError::ScanIo {
                                            operation: "verify Codex transcript directory entry",
                                            path: scan.directories[*directory_index].path.clone(),
                                            source,
                                        })?;
                                    let file_type = entry.file_type().map_err(|source| {
                                        TranscriptIngestError::ScanIo {
                                            operation: "verify Codex transcript entry type",
                                            path: entry.path(),
                                            source,
                                        }
                                    })?;
                                    fingerprint.observe(&entry.file_name(), file_type)?;
                                    continue;
                                }
                                None => {
                                    let directory_index = *directory_index;
                                    let closing = {
                                        let directory = &scan.directories[directory_index];
                                        directory_scan_witness(&directory.path)?
                                    };
                                    let identity = scan.directories[directory_index].identity;
                                    // The verification iterator may itself span
                                    // the coarse timestamp window. Its opening
                                    // witness must not gain settled authority
                                    // from a closing stat after that window.
                                    if closing.as_ref().map(|stamp| stamp.stat)
                                        != identity.map(|identity| identity.stat)
                                        || identity.and_then(|identity| identity.entries)
                                            != Some(std::mem::take(fingerprint).finish())
                                    {
                                        scan.complete = false;
                                        // Force the next idle probe to restart
                                        // discovery; the failed name witness
                                        // cannot certify the closing snapshot.
                                        scan.directories[directory_index].identity = None;
                                    }
                                    // Commit the closing witness so the idle
                                    // probe compares against the state this
                                    // sweep certified.
                                    if let Some(closing) = closing
                                        && let Some(identity) =
                                            scan.directories[directory_index].identity.as_mut()
                                    {
                                        identity.stat = closing.stat;
                                        identity.stable_stat = closing.stable_stat;
                                    }
                                    *verification = None;
                                    continue;
                                }
                            }
                        }
                        if current.is_none() {
                            let Some(directory) = scan.directories.get(*next_directory) else {
                                break None;
                            };
                            *next_directory += 1;
                            if directory.identity.is_none() {
                                continue;
                            }
                            let listed = std::fs::read_dir(&directory.path).map_err(|source| {
                                TranscriptIngestError::ScanIo {
                                    operation: "enumerate Codex transcript bucket",
                                    path: directory.path.clone(),
                                    source,
                                }
                            })?;
                            *current = Some(Box::new((*next_directory - 1, listed)));
                        }
                        let (directory_index, listed) = current.as_deref_mut().ok_or(
                            TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                                detail: "retained Codex file iterator disappeared",
                            },
                        )?;
                        if file_work >= work_limit {
                            break None;
                        }
                        match listed.next() {
                            Some(entry) => {
                                file_work += 1;
                                let entry =
                                    entry.map_err(|source| TranscriptIngestError::ScanIo {
                                        operation: "read Codex transcript directory entry",
                                        path: scan.directories[*directory_index].path.clone(),
                                        source,
                                    })?;
                                let path = entry.path();
                                if path.extension().and_then(|value| value.to_str())
                                    != Some("jsonl")
                                {
                                    continue;
                                }
                                let metadata = std::fs::metadata(&path).map_err(|source| {
                                    TranscriptIngestError::ScanIo {
                                        operation: "stat Codex transcript candidate",
                                        path: path.clone(),
                                        source,
                                    }
                                })?;
                                if metadata.is_file() {
                                    break Some((path, metadata));
                                }
                            }
                            None => {
                                // This file iterator is retained across
                                // scheduler turns. A new directory entry can
                                // arrive after the structural walk but before
                                // file enumeration finishes. Recheck its native
                                // identity before granting full coverage: a
                                // stale ReadDir may have omitted that entry.
                                let directory_index = *directory_index;
                                let closing = {
                                    let directory = &scan.directories[directory_index];
                                    directory_scan_witness(&directory.path)?
                                };
                                let identity = scan.directories[directory_index].identity;
                                if closing.as_ref().map(|stat| stat.stable_stat)
                                    != identity.map(|identity| identity.stable_stat)
                                {
                                    scan.complete = false;
                                } else if identity.and_then(|identity| identity.entries).is_some() {
                                    // This initially unsettled listing needs an
                                    // independent current-name check, even if the
                                    // filesystem clock settled during the walk.
                                    let path = scan.directories[directory_index].path.clone();
                                    let reopened = std::fs::read_dir(&path).map_err(|source| {
                                        TranscriptIngestError::ScanIo {
                                            operation: "verify Codex transcript bucket",
                                            path,
                                            source,
                                        }
                                    })?;
                                    *verification = Some(Box::new((
                                        directory_index,
                                        reopened,
                                        CodexDirectoryEntryFingerprint::default(),
                                    )));
                                } else if closing.as_ref().is_some_and(|stamp| !stamp.settled)
                                    || closing.as_ref().map(|stamp| stamp.stat)
                                        != identity.map(|identity| identity.stat)
                                {
                                    // Neither an unsettled native stat nor a
                                    // transition to settled authority can vouch
                                    // for a retained listing without a name
                                    // witness, even if structural work resumes.
                                    scan.complete = false;
                                    scan.directories[directory_index].identity = None;
                                }
                                // Commit the closing witness so the idle probe
                                // compares against the state this sweep actually
                                // certified, not a stale unsettled sample.
                                if let Some(closing) = closing
                                    && let Some(identity) =
                                        scan.directories[directory_index].identity.as_mut()
                                {
                                    identity.stat = closing.stat;
                                    identity.stable_stat = closing.stable_stat;
                                }
                                *current = None;
                            }
                        }
                    }
                };
                let Some((path, metadata)) = candidate else {
                    if *next_directory >= scan.directories.len()
                        && current.is_none()
                        && verification.is_none()
                    {
                        if let Some(resume) = resume_directories.take() {
                            scan.directories.clear();
                            scan.directory_bytes = 0;
                            scan.phase = CodexScanPhase::Directories {
                                queued: resume.queued,
                                current: resume.current,
                            };
                            continue;
                        }
                        if scan.validation && scan.epoch != frontier.epoch {
                            // Report the newest retained window rather than the
                            // readdir-order prefix: `active_files` is the
                            // bounded top-`max_files` set by path, and Codex
                            // rollout names are timestamp-ordered, so this is
                            // the recent-first slice within a bucket as well as
                            // across buckets.
                            selected_sources = scan
                                .active_files
                                .clone()
                                .into_sorted_vec()
                                .into_iter()
                                .map(|Reverse(file)| file)
                                .collect();
                            paths = selected_sources
                                .iter()
                                .map(|file| file.path.clone())
                                .collect();
                            let report = FileDiscoveryReport {
                                paths,
                                truncated: Some(FileDiscoveryLimit::FileCount),
                                skipped_oversized_entries: scan.skipped_oversized_entries,
                                bytes_charged,
                                files_considered: scan.files_considered,
                            };
                            let observed = scan.epoch;
                            *scan = CodexRetainedScan::new(source, false);
                            return Ok(CodexDiscoveryPass {
                                report,
                                // The sweep observed the whole corpus, so the
                                // observed epoch is the authority now. Keeping
                                // the contradicted incoming epoch left the
                                // frontier unable to advance across a
                                // same-path/same-size replacement.
                                next_frontier: CodexDiscoveryFrontier::in_progress(observed),
                                selected_sources,
                                _shared_page_pin: None,
                            });
                        }
                        // A frontier that already claimed completion at epoch E
                        // is contradicted by a sweep that observes E' != E: the
                        // corpus grew or was rewritten under the watermark, and
                        // this pass emitted at most `max_files` of it. Keep
                        // catch-up scheduled rather than re-claiming completion
                        // on the spot; the next pass, entering in-progress, may
                        // claim it once a sweep observes no further change.
                        let grew_under_watermark =
                            frontier.is_complete() && scan.epoch != frontier.epoch;
                        let next_frontier = if scan.complete && !grew_under_watermark {
                            CodexDiscoveryFrontier::complete(scan.epoch)
                        } else {
                            CodexDiscoveryFrontier::in_progress(scan.epoch)
                        };
                        let idle = CodexIdleProbe {
                            directories: scan.directories.clone(),
                            active_files: scan
                                .active_files
                                .iter()
                                .map(|Reverse(file)| file.clone())
                                .collect(),
                            next: 0,
                            epoch: scan.epoch,
                            complete: scan.complete,
                            completed_probe_cycles: 0,
                        };
                        let skipped_oversized_entries = scan.skipped_oversized_entries;
                        let files_considered = scan.files_considered;
                        let pass = CodexDiscoveryPass {
                            report: FileDiscoveryReport {
                                paths,
                                truncated: (!next_frontier.is_complete()).then_some(
                                    discovery_limit.unwrap_or(FileDiscoveryLimit::FileCount),
                                ),
                                skipped_oversized_entries,
                                bytes_charged,
                                files_considered,
                            },
                            next_frontier,
                            selected_sources,
                            _shared_page_pin: None,
                        };
                        state.idle = Some(idle);
                        state.scan = None;
                        return Ok(pass);
                    }
                    break;
                };
                scan.files_considered = scan.files_considered.checked_add(1).ok_or(
                    TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                        detail: "Codex considered-file count overflowed",
                    },
                )?;
                let path_bytes = path_byte_len(&path);
                if path_bytes > bounds.max_path_bytes || metadata_charge > bounds.max_metadata_bytes
                {
                    scan.complete = false;
                    scan.skipped_oversized_entries = scan
                        .skipped_oversized_entries
                        .checked_add(1)
                        .ok_or(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                            detail: "Codex oversized-entry count overflowed",
                        })?;
                    discovery_limit = Some(if path_bytes > bounds.max_path_bytes {
                        FileDiscoveryLimit::PathBytes
                    } else {
                        FileDiscoveryLimit::MetadataBytes
                    });
                    continue;
                }
                let charge = candidate_charge(&path, metadata_charge)?;
                let charged = bytes_charged.checked_add(charge).ok_or(
                    TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                        detail: "selected discovery charge overflowed",
                    },
                )?;
                if !scan.validation && charged > bounds.max_discovery_bytes {
                    *deferred = Some(Box::new((path, metadata)));
                    discovery_limit = Some(FileDiscoveryLimit::DiscoveryBytes);
                    break;
                }
                let identity =
                    codex_corpus_identity(&path, &metadata, change_stamp(&path, &metadata))?;
                scan.epoch.observe(identity)?;
                retain_active_file(
                    &mut scan.active_files,
                    CodexFileIdentity {
                        path: path.clone(),
                        identity,
                    },
                    bounds.max_files,
                );
                if !scan.validation {
                    bytes_charged = charged;
                    paths.push(path.clone());
                    selected_sources.push(CodexFileIdentity { path, identity });
                }
            }
        }
    }

    Ok(CodexDiscoveryPass {
        report: FileDiscoveryReport {
            paths,
            truncated: Some(discovery_limit.unwrap_or(FileDiscoveryLimit::FileCount)),
            skipped_oversized_entries: scan.skipped_oversized_entries,
            bytes_charged,
            files_considered: scan.files_considered,
        },
        // This pass ran out of budget mid-sweep. Echoing a Complete frontier
        // back would let a truncated pass keep a sweep-complete watermark the
        // sweep has not earned, so coverage stays in-progress until a pass
        // finishes the walk.
        next_frontier: frontier.for_coverage(false),
        selected_sources,
        _shared_page_pin: None,
    })
}

fn retain_active_file(
    files: &mut BinaryHeap<Reverse<CodexFileIdentity>>,
    candidate: CodexFileIdentity,
    limit: usize,
) {
    if limit == 0 {
        return;
    }
    if files.len() < limit {
        files.push(Reverse(candidate));
        return;
    }
    if files
        .peek()
        .is_some_and(|Reverse(oldest)| candidate.path > oldest.path)
    {
        files.pop();
        files.push(Reverse(candidate));
    }
}

struct DirectoryStatWitness {
    stat: [u8; 32],
    settled: bool,
}

/// A directory witness for a budgeted sweep. `stable_stat` drops the
/// settled/unsettled encoding so a directory that settles mid-sweep is not
/// mistaken for a changed one; its name witness still describes the same
/// entries.
struct DirectoryScanWitness {
    stat: [u8; 32],
    stable_stat: [u8; 32],
    settled: bool,
}

fn codex_directory_changed(
    path: &Path,
    stored: Option<CodexDirectoryWitness>,
) -> TranscriptIngestResult<bool> {
    codex_directory_changed_since(path, directory_stat_witness(path)?, stored)
}

fn codex_directory_changed_since(
    path: &Path,
    current: Option<DirectoryStatWitness>,
    stored: Option<CodexDirectoryWitness>,
) -> TranscriptIngestResult<bool> {
    let Some(current) = current else {
        return Ok(stored.is_some());
    };
    let Some(stored) = stored else {
        return Ok(true);
    };
    // A different native identity proves the directory changed, even while
    // the filesystem change clock is unsettled. Do not enumerate and sort its
    // entries (or miss a metadata-only change with identical entry names).
    if current.stat != stored.stat {
        return Ok(true);
    }
    // A settled, identical stat proves no directory mutation.
    if current.settled {
        return Ok(false);
    }
    // An older settled directory did not need an entry-name witness.
    // If its stat becomes unsettled, conservatively revalidate it rather
    // than assuming that newly added rollouts were already discovered.
    let Some(entries) = stored.entries else {
        return Ok(true);
    };
    Ok(directory_entry_fingerprint(path)? != entries)
}

#[cfg(test)]
fn codex_directory_witness(path: &Path) -> TranscriptIngestResult<Option<CodexDirectoryWitness>> {
    let Some(current) = directory_scan_witness(path)? else {
        return Ok(None);
    };
    Ok(Some(CodexDirectoryWitness {
        stat: current.stat,
        stable_stat: current.stable_stat,
        // In the settled case, a later stat comparison proves stability.
        // Avoid eagerly listing and sorting all historical rollout names;
        // an entry-name witness is needed only for a coarse-clock window.
        entries: if current.settled {
            None
        } else {
            Some(directory_entry_fingerprint(path)?)
        },
    }))
}

fn stat_directory(path: &Path) -> TranscriptIngestResult<Option<std::fs::Metadata>> {
    let Some(metadata) = stat_if_present(path, "stat Codex transcript directory")? else {
        return Ok(None);
    };
    if !metadata.is_dir() {
        return Err(TranscriptIngestError::ScanIo {
            operation: "open Codex transcript root as a directory",
            path: path.to_path_buf(),
            source: std::io::Error::new(
                std::io::ErrorKind::NotADirectory,
                "Codex transcript root is not a directory",
            ),
        });
    }
    Ok(Some(metadata))
}

fn directory_stat_witness(path: &Path) -> TranscriptIngestResult<Option<DirectoryStatWitness>> {
    let Some(metadata) = stat_directory(path)? else {
        return Ok(None);
    };
    let changed = change_stamp(path, &metadata);
    Ok(Some(DirectoryStatWitness {
        stat: codex_directory_stat_identity(path, &metadata, changed)?,
        settled: changed.is_settled(),
    }))
}

fn directory_scan_witness(path: &Path) -> TranscriptIngestResult<Option<DirectoryScanWitness>> {
    let Some(metadata) = stat_directory(path)? else {
        return Ok(None);
    };
    let changed = change_stamp(path, &metadata);
    Ok(Some(DirectoryScanWitness {
        stat: codex_directory_stat_identity(path, &metadata, changed)?,
        stable_stat: codex_directory_stable_identity(path, &metadata)?,
        settled: changed.is_settled(),
    }))
}

/// The directory identity without the settled/unsettled encoding. A budgeted
/// sweep compares this across slices: a directory that settles mid-sweep has
/// not changed, and its name witness still describes the same entries.
fn codex_directory_stable_identity(
    path: &Path,
    metadata: &std::fs::Metadata,
) -> TranscriptIngestResult<[u8; 32]> {
    let native_change_time = RewriteWitness::NATIVE
        .change_time_nanos(metadata)
        .map_or(0, |time| u128::from_le_bytes(time.to_le_bytes()));
    codex_corpus_identity(path, metadata, ChangeStamp::Unvouched(native_change_time))
}

// An unsettled ChangeStamp has a different random sample token on *every*
// stat, even when the directory has not changed. That token is appropriate
// for file-content authority, but would make an unchanged hot Codex directory
// look modified on every idle poll, restarting the whole discovery sweep.
// For directory change detection only, retain the native change-time value
// instead. Equality is not proof of stability while unsettled: callers still
// compare the directory's entry-name fingerprint in that case.
fn codex_directory_stat_identity(
    path: &Path,
    metadata: &std::fs::Metadata,
    changed: ChangeStamp,
) -> TranscriptIngestResult<[u8; 32]> {
    let stat_change = match changed {
        ChangeStamp::Unvouched(_) => {
            let native_change_time = RewriteWitness::NATIVE
                .change_time_nanos(metadata)
                .map_or(0, |time| u128::from_le_bytes(time.to_le_bytes()));
            ChangeStamp::Unvouched(native_change_time)
        }
        settled => settled,
    };
    codex_corpus_identity(path, metadata, stat_change)
}

/// Order-independent bounded-memory set witness. Directory entries are
/// unique names, so their separately domain-hashed names can be combined
/// without storing and sorting an unbounded filename list.
#[derive(Default)]
struct CodexDirectoryEntryFingerprint {
    names: u64,
    xor: [u8; 32],
}

impl CodexDirectoryEntryFingerprint {
    fn observe(
        &mut self,
        name: &std::ffi::OsStr,
        file_type: std::fs::FileType,
    ) -> TranscriptIngestResult<()> {
        if !file_type.is_dir()
            && Path::new(name).extension().and_then(|ext| ext.to_str()) != Some("jsonl")
        {
            return Ok(());
        }
        let tag = if file_type.is_symlink() {
            2_u8
        } else if file_type.is_dir() {
            1
        } else {
            0
        };
        let mut hasher = Sha256::new();
        hasher.update(b"tracedecay-codex-directory-entry-v2");
        hasher.update([tag]);
        hash_directory_name(&mut hasher, name);
        let digest: [u8; 32] = hasher.finalize().into();
        for (accumulator, byte) in self.xor.iter_mut().zip(digest) {
            *accumulator ^= byte;
        }
        self.names = self.names.checked_add(1).ok_or(
            TranscriptIngestError::InvalidCodexDiscoveryFrontier {
                detail: "Codex directory fingerprint entry count overflowed",
            },
        )?;
        Ok(())
    }

    fn finish(self) -> [u8; 32] {
        let mut hasher = Sha256::new();
        // These witnesses are process-local, not durable corpus identities.
        hasher.update(b"tracedecay-codex-directory-entries-v2");
        hasher.update(self.names.to_le_bytes());
        hasher.update(self.xor);
        hasher.finalize().into()
    }
}

fn directory_entry_fingerprint(path: &Path) -> TranscriptIngestResult<[u8; 32]> {
    let listed = std::fs::read_dir(path).map_err(|source| TranscriptIngestError::ScanIo {
        operation: "fingerprint Codex transcript directory",
        path: path.to_path_buf(),
        source,
    })?;
    let mut fingerprint = CodexDirectoryEntryFingerprint::default();
    for entry in listed {
        let entry = entry.map_err(|source| TranscriptIngestError::ScanIo {
            operation: "fingerprint Codex transcript directory entry",
            path: path.to_path_buf(),
            source,
        })?;
        let file_type = entry
            .file_type()
            .map_err(|source| TranscriptIngestError::ScanIo {
                operation: "fingerprint Codex transcript entry type",
                path: entry.path(),
                source,
            })?;
        fingerprint.observe(&entry.file_name(), file_type)?;
    }
    Ok(fingerprint.finish())
}

fn hash_directory_name(hasher: &mut Sha256, name: &std::ffi::OsStr) {
    #[cfg(unix)]
    hasher.update(name.as_bytes());
    #[cfg(windows)]
    {
        for unit in name.encode_wide() {
            hasher.update(unit.to_le_bytes());
        }
    }
    #[cfg(not(any(unix, windows)))]
    hasher.update(name.to_string_lossy().as_bytes());
}

pub(crate) fn candidate_charge(path: &Path, metadata_charge: u64) -> TranscriptIngestResult<u64> {
    u64::try_from(path_byte_len(path))
        .map_err(|_| TranscriptIngestError::InvalidCodexDiscoveryFrontier {
            detail: "candidate path size exceeds discovery accounting range",
        })?
        .checked_add(metadata_charge)
        .ok_or(TranscriptIngestError::InvalidCodexDiscoveryFrontier {
            detail: "candidate discovery charge overflowed",
        })
}

/// The change stamp a corpus identity carries, settled against the clock now:
/// after the stat, before any read of the bytes the identity stands for.
pub(crate) fn change_stamp(path: &Path, metadata: &std::fs::Metadata) -> ChangeStamp {
    RewriteWitness::native_path_stamp(path, metadata, ChangeClockReading::now())
}

/// Discovery skips re-delivering a file whose identity is unchanged, so an
/// identity carrying an unsettled stamp matches no later one.
pub(crate) fn codex_corpus_identity(
    path: &Path,
    metadata: &std::fs::Metadata,
    changed: ChangeStamp,
) -> TranscriptIngestResult<[u8; 32]> {
    let mut hasher = Sha256::new();
    hasher.update(b"tracedecay-codex-discovery-identity-v3");
    hash_path(&mut hasher, path);
    hasher.update(metadata.len().to_le_bytes());
    hasher.update(changed.to_le_bytes());
    #[cfg(unix)]
    {
        hasher.update(metadata.dev().to_le_bytes());
        hasher.update(metadata.ino().to_le_bytes());
        hasher.update(metadata.mtime().to_le_bytes());
        hasher.update(metadata.mtime_nsec().to_le_bytes());
        // Ext4 reuses the inode number inside one coarse timestamp quantum,
        // and a caller can restore mtime. The generation is what the kernel
        // keeps unique next to the inode number across such a reuse; alone it
        // witnesses nothing (ZFS stamps it per transaction, not per file).
        hash_linux_inode_generation(&mut hasher, path)?;
    }
    #[cfg(windows)]
    {
        hasher.update(metadata.file_attributes().to_le_bytes());
        hasher.update(metadata.creation_time().to_le_bytes());
        hasher.update(metadata.last_write_time().to_le_bytes());
    }
    #[cfg(not(any(unix, windows)))]
    {
        hash_system_time(
            &mut hasher,
            path,
            "read Codex transcript modification time",
            metadata.modified(),
        )?;
        hash_system_time(
            &mut hasher,
            path,
            "read Codex transcript creation time",
            metadata.created(),
        )?;
    }
    Ok(hasher.finalize().into())
}

#[cfg(unix)]
fn hash_linux_inode_generation(hasher: &mut Sha256, path: &Path) -> TranscriptIngestResult<()> {
    #[cfg(target_os = "linux")]
    {
        let file = std::fs::File::open(path).map_err(|source| TranscriptIngestError::ScanIo {
            operation: "open Codex transcript for inode generation",
            path: path.to_path_buf(),
            source,
        })?;
        let generation = tracedecay_private_fs::inode_generation(&file).map_err(|source| {
            TranscriptIngestError::ScanIo {
                operation: "read Codex transcript inode generation",
                path: path.to_path_buf(),
                source,
            }
        })?;
        match generation {
            Some(generation) => {
                hasher.update([1]);
                hasher.update(generation.to_le_bytes());
            }
            None => hasher.update([0]),
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (hasher, path);
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn hash_system_time(
    hasher: &mut Sha256,
    path: &Path,
    operation: &'static str,
    time: std::io::Result<std::time::SystemTime>,
) -> TranscriptIngestResult<()> {
    let duration = time
        .and_then(|time| {
            time.duration_since(std::time::UNIX_EPOCH)
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))
        })
        .map_err(|source| TranscriptIngestError::ScanIo {
            operation,
            path: path.to_path_buf(),
            source,
        })?;
    hasher.update(duration.as_nanos().to_le_bytes());
    Ok(())
}

fn path_byte_len(path: &Path) -> usize {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        path.as_os_str().as_bytes().len()
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        path.as_os_str()
            .encode_wide()
            .count()
            .saturating_mul(std::mem::size_of::<u16>())
    }
    #[cfg(not(any(unix, windows)))]
    {
        path.as_os_str().len()
    }
}

fn hash_path(hasher: &mut Sha256, path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        hasher.update(path.as_os_str().as_bytes());
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        for unit in path.as_os_str().encode_wide() {
            hasher.update(unit.to_le_bytes());
        }
    }
    #[cfg(not(any(unix, windows)))]
    hasher.update(path.as_os_str().as_encoded_bytes());
    hasher.update([0]);
}
