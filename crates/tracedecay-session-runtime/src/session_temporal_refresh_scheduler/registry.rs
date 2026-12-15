use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::PoisonError;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use super::history::SharedSessionHistoricalIngestor;
use super::projector::{
    CanonicalSessionTemporalProjector, SessionTemporalRefreshPolicy,
    SessionTemporalRefreshProjector,
};
use super::wake::{SessionTemporalRefreshWake, SessionTemporalRefreshWakeState};
#[cfg(any(test, feature = "test-helpers"))]
use super::wake::{SessionTemporalRefreshWorkerStatus, enabled_idle_notification};
use super::worker::run_session_temporal_refresh_scheduler;
use crate::StoreOwnerKey;
use tracedecay_domain::SessionId;
use tracedecay_global_db::RegisteredGlobalDbLeaseV1;
use tracedecay_process_resources::background_cpu::ProcessBackgroundCpuV1;
use tracedecay_runtime_core::native_runtime::{self, NativeTask, NativeTaskOutcome};
use tracedecay_sessions::admission::session_ingest_disabled;
use tracedecay_sessions::serving::{
    SessionProjectionWorkerBlocker, SessionProjectionWorkerRetryClass,
};

#[cfg(test)]
#[path = "registry_tests.rs"]
mod registry_tests;

macro_rules! define_pass_report {
    ($visibility:vis) => {
        #[derive(Default, Debug, Eq, PartialEq)]
        $visibility struct SessionTemporalRefreshPassReport {
            $visibility begun: usize,
            $visibility joined: usize,
            $visibility projected_batches: usize,
            $visibility completed: usize,
            $visibility failed: usize,
            $visibility failed_sessions: HashSet<SessionId>,
            $visibility cancelled: usize,
            $visibility deferred: usize,
            $visibility retryable_errors: usize,
            $visibility terminal_errors: usize,
            $visibility deadline_errors: usize,
            $visibility saturated: bool,
            $visibility discovery_advanced: bool,
            $visibility backlog: Option<usize>,
            $visibility retry_class: Option<SessionProjectionWorkerRetryClass>,
            $visibility last_error: Option<String>,
        }
    };
}

#[cfg(any(test, feature = "test-helpers"))]
define_pass_report!(pub);
#[cfg(not(any(test, feature = "test-helpers")))]
define_pass_report!(pub(crate));

impl SessionTemporalRefreshPassReport {
    pub(crate) fn observe_retry(&mut self, class: SessionProjectionWorkerRetryClass) {
        let rank = |candidate| match candidate {
            SessionProjectionWorkerRetryClass::Storage => 1,
            SessionProjectionWorkerRetryClass::Projector => 2,
            SessionProjectionWorkerRetryClass::Deadline => 3,
        };
        if self
            .retry_class
            .is_none_or(|current| rank(class) > rank(current))
        {
            self.retry_class = Some(class);
        }
    }
}

/// Bounded daemon-wide concurrency for historical session-ingest passes.
///
/// Every mounted project scheduler plus the profile scheduler owns one worker
/// task, so a daemon serving N registered projects would otherwise run N + 1
/// historical catch-up passes concurrently at startup, each pass is bounded,
/// but the aggregate grew with the number of projects (the 11.6 GB catch-up
/// incident). Daemon readiness never waits on this admission: catch-up is
/// background work, and a worker that cannot acquire a permit defers its
/// history pass as typed retryable state while projection serving continues.
///
/// Two rather than one for the same reason as the code-index reconcile bound:
/// a pass is not pure CPU, discovery, store writes, and projection drains are
/// I/O and lock phases that overlap a second pass's parsing at negligible
/// cost, while race-to-idle finishes each backlog sooner than interleaving
/// all of them.
const MAX_CONCURRENT_HISTORICAL_INGEST_PASSES: usize = 2;

fn bounded_historical_ingest_permits() -> usize {
    std::thread::available_parallelism().map_or(1, |cores| {
        cores.get().min(MAX_CONCURRENT_HISTORICAL_INGEST_PASSES)
    })
}

struct SessionTemporalRefreshSchedulerEntry {
    state: Arc<SessionTemporalRefreshWakeState>,
    wake: SessionTemporalRefreshWake,
    /// Every other route callers hold for this owner, rebound to `state`
    /// so their `wake()` lands here. A rekey collects the complete set —
    /// `wake` plus these — into the handoff it owes the new owner.
    extra_routes: Vec<SessionTemporalRefreshWake>,
    history: Arc<std::sync::RwLock<Option<SharedSessionHistoricalIngestor>>>,
    /// `None` when the native runtime refused the supervisor; the entry then
    /// counts as finished, so the next `ensure_*` replaces it.
    supervisor: Option<NativeTask<()>>,
}

fn cancel_supervisor(
    state: &SessionTemporalRefreshWakeState,
    history: &std::sync::RwLock<Option<SharedSessionHistoricalIngestor>>,
) {
    if let Some(history) = history
        .read()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()
    {
        history.cancel();
    }
    state.cancel();
}

impl SessionTemporalRefreshSchedulerEntry {
    fn wake_with_history(&self, history: Option<SharedSessionHistoricalIngestor>) {
        let Some(history) = history else {
            self.wake.wake();
            return;
        };
        let mut retained = self.history.write().unwrap_or_else(PoisonError::into_inner);
        let installed = retained.is_none();
        let resume_history = installed && self.state.history_needs_continuation();
        if installed {
            *retained = Some(history);
            if self.state.automatic_history_import_enabled || resume_history {
                self.state.mark_history_pending();
            }
        }
        let blocked = !installed && self.state.history_is_blocked();
        drop(retained);
        if !blocked && (self.state.automatic_history_import_enabled || resume_history) {
            // Publish both kinds of work before notifying the worker.
            self.state.requeue_projection();
            self.state.wake_history();
        } else {
            self.wake.wake();
        }
    }

    fn cancel(&self) {
        cancel_supervisor(&self.state, &self.history);
    }

    /// Every route callers hold for this entry, oldest first and ending
    /// with its primary wake.
    fn routes(&self) -> impl Iterator<Item = &SessionTemporalRefreshWake> {
        self.extra_routes.iter().chain(std::iter::once(&self.wake))
    }

    fn supervisor_finished(&self) -> bool {
        self.supervisor.as_ref().is_none_or(NativeTask::is_finished)
    }
}

/// A spawned supervisor's cancel surface. It is weak so the registry never
/// keeps a settled supervisor's state alive.
struct SessionTemporalRefreshLiveCancel {
    state: std::sync::Weak<SessionTemporalRefreshWakeState>,
    history: std::sync::Weak<std::sync::RwLock<Option<SharedSessionHistoricalIngestor>>>,
}

#[derive(Clone, PartialEq, Eq)]
enum SessionTemporalRefreshOwner {
    Project(StoreOwnerKey),
    Profile(std::path::PathBuf),
}

type RetiredSessionTemporalRefreshEntry = (
    SessionTemporalRefreshOwner,
    SessionTemporalRefreshSchedulerEntry,
);
type RetiredSessionTemporalRefreshEntries =
    std::sync::Mutex<Vec<RetiredSessionTemporalRefreshEntry>>;

/// Owns entries removed from the registry until their supervisors settle.
/// Construction cancels every entry, and dropping the join (a shared shutdown
/// deadline) returns unfinished entries to the registry, so a later drain or a
/// readmission of the same owner joins those supervisors instead of detaching
/// lease-owning workers.
struct SessionTemporalRefreshRetirement<'a> {
    retired: &'a RetiredSessionTemporalRefreshEntries,
    entries: Vec<RetiredSessionTemporalRefreshEntry>,
}

impl<'a> SessionTemporalRefreshRetirement<'a> {
    fn new(
        retired: &'a RetiredSessionTemporalRefreshEntries,
        entries: Vec<RetiredSessionTemporalRefreshEntry>,
    ) -> Self {
        for (_, entry) in &entries {
            entry.cancel();
        }
        Self { retired, entries }
    }

    /// Each supervisor bounds its own drain grace and joins its aborted
    /// workers, so awaiting it proves the worker released its leases.
    async fn join(mut self) {
        while let Some((_, entry)) = self.entries.last() {
            if let Some(supervisor) = &entry.supervisor {
                supervisor.wait().await;
            }
            self.entries.pop();
        }
    }
}

impl Drop for SessionTemporalRefreshRetirement<'_> {
    fn drop(&mut self) {
        self.entries
            .retain(|(_, entry)| !entry.supervisor_finished());
        self.retired
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .append(&mut self.entries);
    }
}

/// The obligation a `rekey_project` owes the new owner, retained across a
/// dropped join: every route that reached the retired owner plus the
/// requests every retired worker's state still held when this attempt
/// took it, and whatever `staging` already collected. A later rekey
/// lands all of it on the new owner's state. `staging` is cancelled
/// whenever no attempt owns it, so a parked handoff's routes report no
/// live target until a retry binds a worker.
#[derive(Clone)]
struct SessionTemporalRefreshRekeyHandoff {
    /// Every route owed to the new owner, oldest first: the parked
    /// routes plus any distinct live route a re-admitted owner's entry
    /// carried when a retry retired it again.
    routes: Vec<SessionTemporalRefreshWake>,
    staging: Arc<SessionTemporalRefreshWakeState>,
    pending_states: Vec<Arc<SessionTemporalRefreshWakeState>>,
}

/// Cancels a rekey attempt's live staging when the attempt's future is
/// dropped: the handoff it leaves parked keeps the route and queued
/// requests while reporting no live target until a retry binds a worker.
struct SessionTemporalRefreshStagingPark {
    staging: Arc<SessionTemporalRefreshWakeState>,
}

impl Drop for SessionTemporalRefreshStagingPark {
    fn drop(&mut self) {
        self.staging.cancel();
    }
}

pub struct SessionTemporalRefreshSchedulerRegistry {
    project: tokio::sync::Mutex<HashMap<StoreOwnerKey, SessionTemporalRefreshSchedulerEntry>>,
    profile: tokio::sync::Mutex<HashMap<std::path::PathBuf, SessionTemporalRefreshSchedulerEntry>>,
    retired: RetiredSessionTemporalRefreshEntries,
    /// Every live supervisor's cancel surface, behind a synchronous lock
    /// so `cancel_supervisors` reaches workers without waiting on the
    /// lifecycle or map locks a stuck retired-owner join may hold.
    live: std::sync::Mutex<Vec<SessionTemporalRefreshLiveCancel>>,
    /// Rekey obligations a dropped `rekey_project` left behind, keyed by
    /// the retired owner, until a retry lands them on the new owner.
    rekey_handoffs: std::sync::Mutex<HashMap<StoreOwnerKey, SessionTemporalRefreshRekeyHandoff>>,
    projector: Arc<dyn SessionTemporalRefreshProjector>,
    policy: SessionTemporalRefreshPolicy,
    shutting_down: AtomicBool,
    shutdown_guard: tokio::sync::Mutex<()>,
    project_lifecycle: tokio::sync::Mutex<()>,
    retired_project_owners: std::sync::Mutex<HashSet<StoreOwnerKey>>,
    codex_discovery: Arc<tracedecay_sessions::runtime::hosts::codex::CodexDiscoveryHub>,
    /// The process background CPU authority mounted by
    /// [`Self::configure_codex_preparation_resources`]; retained so historical
    /// ingest compositions built through this registry inject the same
    /// authority Codex page preparation meters against.
    background_cpu: std::sync::OnceLock<Arc<ProcessBackgroundCpuV1>>,
    /// Profile configuration is pinned by daemon bootstrap before mounting
    /// any session owner. A settings commit takes effect on the next daemon.
    automatic_history_import: std::sync::OnceLock<bool>,
    historical_ingest_admission: Arc<tokio::sync::Semaphore>,
}

impl Default for SessionTemporalRefreshSchedulerRegistry {
    fn default() -> Self {
        Self {
            project: tokio::sync::Mutex::new(HashMap::new()),
            profile: tokio::sync::Mutex::new(HashMap::new()),
            retired: std::sync::Mutex::new(Vec::new()),
            live: std::sync::Mutex::new(Vec::new()),
            rekey_handoffs: std::sync::Mutex::new(HashMap::new()),
            projector: Arc::new(CanonicalSessionTemporalProjector),
            policy: SessionTemporalRefreshPolicy::default(),
            shutting_down: AtomicBool::new(false),
            shutdown_guard: tokio::sync::Mutex::new(()),
            project_lifecycle: tokio::sync::Mutex::new(()),
            retired_project_owners: std::sync::Mutex::new(HashSet::new()),
            codex_discovery: Arc::new(
                tracedecay_sessions::runtime::hosts::codex::CodexDiscoveryHub::default(),
            ),
            background_cpu: std::sync::OnceLock::new(),
            automatic_history_import: std::sync::OnceLock::new(),
            historical_ingest_admission: Arc::new(tokio::sync::Semaphore::new(
                bounded_historical_ingest_permits(),
            )),
        }
    }
}

impl Drop for SessionTemporalRefreshSchedulerRegistry {
    fn drop(&mut self) {
        self.shutting_down.store(true, Ordering::Release);
        self.cancel_supervisors();
    }
}

impl SessionTemporalRefreshSchedulerRegistry {
    /// Pin the profile's restart-applied import policy once for this daemon.
    pub fn pin_automatic_history_import(&self, enabled: bool) -> bool {
        *self.automatic_history_import.get_or_init(|| enabled)
    }

    /// An unconfigured registry uses the canonical enabled default. Daemon
    /// bootstrap resolves the persisted profile before any owner is mounted.
    pub fn automatic_history_import_enabled(&self) -> bool {
        self.automatic_history_import.get().copied().unwrap_or(true)
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub(crate) fn configure_for_test(
        &mut self,
        projector: Arc<dyn SessionTemporalRefreshProjector>,
        policy: SessionTemporalRefreshPolicy,
    ) {
        self.projector = projector;
        self.policy = policy;
    }

    /// The bounded historical-ingest admission, so a test can occupy its
    /// permits and assert that saturated workers defer their history pass
    /// instead of running an unbounded aggregate.
    #[cfg(any(test, feature = "test-helpers"))]
    pub fn historical_ingest_admission(&self) -> Arc<tokio::sync::Semaphore> {
        Arc::clone(&self.historical_ingest_admission)
    }

    /// Mount the process resources session preparation meters against. The
    /// first mount wins, matching the process-wide Codex preparation authority
    /// it configures, so a later fixture reopen rejoins the retained CPU
    /// authority instead of shadowing it.
    pub fn configure_codex_preparation_resources(
        &self,
        memory: Arc<tracedecay_process_resources::resident_memory::ProcessResidentMemoryV1>,
        background_cpu: Arc<ProcessBackgroundCpuV1>,
    ) -> tracedecay_sessions::runtime::source::TranscriptIngestResult<()> {
        self.codex_discovery
            .configure_preparation_resources(memory, Arc::clone(&background_cpu))?;
        let _ = self.background_cpu.set(background_cpu);
        Ok(())
    }

    /// The retained process background CPU authority, or `None` before
    /// [`Self::configure_codex_preparation_resources`] ran.
    pub fn background_cpu(&self) -> Option<Arc<ProcessBackgroundCpuV1>> {
        self.background_cpu.get().map(Arc::clone)
    }

    pub fn codex_discovery(
        &self,
    ) -> Arc<tracedecay_sessions::runtime::hosts::codex::CodexDiscoveryHub> {
        Arc::clone(&self.codex_discovery)
    }

    fn spawn_entry(
        &self,
        database: RegisteredGlobalDbLeaseV1,
        route: Option<SessionTemporalRefreshWake>,
        history: Option<SharedSessionHistoricalIngestor>,
        resume_history: bool,
    ) -> SessionTemporalRefreshSchedulerEntry {
        let state = Arc::new(
            SessionTemporalRefreshWakeState::with_automatic_history_import(
                self.automatic_history_import_enabled(),
            ),
        );
        if resume_history || (history.is_some() && state.automatic_history_import_enabled) {
            state.mark_history_pending();
            state.wake_history();
        }
        let history = Arc::new(std::sync::RwLock::new(history));
        let wake = route.unwrap_or_else(|| state.handle());
        wake.bind(&state);
        state.mark_running();
        {
            let mut live = self.live.lock().unwrap_or_else(PoisonError::into_inner);
            live.retain(|supervisor| supervisor.state.strong_count() > 0);
            live.push(SessionTemporalRefreshLiveCancel {
                state: Arc::downgrade(&state),
                history: Arc::downgrade(&history),
            });
        }
        let worker_state = Arc::clone(&state);
        let projector = Arc::clone(&self.projector);
        let worker_history = Arc::clone(&history);
        let history_admission = Arc::clone(&self.historical_ingest_admission);
        let policy = self.policy;
        state.wake();
        let supervisor = tracing::Instrument::instrument(
            async move {
                if session_ingest_disabled() {
                    // Dev/profiling switch: leave the scheduler mounted but run
                    // no ingest workers, so code indexing can be measured
                    // without transcript ingestion competing for the writer.
                    worker_state.mark_stopped();
                    return;
                }
                let mut panic_attempt = 0u32;
                loop {
                    let worker = match NativeTask::spawn(tracing::Instrument::instrument(
                        run_session_temporal_refresh_scheduler(
                            database.clone(),
                            Arc::clone(&worker_state),
                            Arc::clone(&projector),
                            Arc::clone(&worker_history),
                            Arc::clone(&history_admission),
                            policy,
                        ),
                        tracing::trace_span!("daemon.scheduler.session_temporal.worker"),
                    )) {
                        Ok(worker) => worker,
                        Err(error) => {
                            tracing::error!(%error, "session temporal refresh worker did not start");
                            worker_state.mark_stopped();
                            return;
                        }
                    };
                    let outcome = tokio::select! {
                        outcome = tracing::Instrument::instrument(
                            worker.wait(),
                            tracing::trace_span!("daemon.scheduler.session_temporal.worker_join_wait"),
                        ) => outcome,
                        () = async {
                            worker_state.wait_for_cancellation().await;
                            let grace = Instant::now() + crate::DAEMON_CLIENT_DRAIN_DEADLINE;
                            if let Err(error) = native_runtime::sleep_until(grace).await {
                                tracing::warn!(%error, "session temporal refresh workers abort without a drain grace");
                            }
                        } => {
                            // An abort only requests cancellation; waiting on
                            // the aborted worker proves its lease clones dropped.
                            worker.abort();
                            worker.wait().await;
                            worker_state.mark_stopped();
                            return;
                        }
                    };
                    match outcome {
                        NativeTaskOutcome::Panicked(payload)
                            if !worker_state.cancelled.load(Ordering::Acquire) =>
                        {
                            tracing::warn!(%payload, "session temporal refresh worker panicked");
                            panic_attempt = panic_attempt.saturating_add(1);
                            worker_state.mark_worker_idle();
                            worker_state.mark_recovering(
                                SessionProjectionWorkerBlocker::WorkerPanicked,
                                SessionProjectionWorkerRetryClass::Projector,
                            );
                            worker_state.requeue_projection();
                            worker_state.recover_history_after_worker_panic();
                            tokio::select! {
                                () = tracing::Instrument::instrument(worker_state.wait_for_cancellation(), tracing::trace_span!("daemon.scheduler.session_temporal.supervisor_retry_cancel")) => return,
                                fired = tracing::Instrument::instrument(native_runtime::sleep_until(Instant::now() + session_refresh_retry_delay(
                                        SessionProjectionWorkerRetryClass::Projector,
                                        panic_attempt,
                                    )), tracing::trace_span!("daemon.scheduler.session_temporal.supervisor_retry_wait")) => {
                                    // Without a timer a panicking worker would restart in a tight loop.
                                    if let Err(error) = fired {
                                        tracing::error!(%error, "session temporal refresh supervisor stopped without a native timer");
                                        worker_state.mark_stopped();
                                        return;
                                    }
                                }
                            }
                        }
                        NativeTaskOutcome::Completed(())
                        | NativeTaskOutcome::Cancelled
                        | NativeTaskOutcome::Panicked(_) => {
                            worker_state.mark_stopped();
                            return;
                        }
                    }
                }
            },
            tracing::trace_span!("daemon.scheduler.session_temporal.supervisor"),
        );
        let supervisor = NativeTask::spawn(supervisor)
            .inspect_err(|error| {
                tracing::error!(%error, "session temporal refresh supervisor did not start");
                state.mark_stopped();
            })
            .ok();
        SessionTemporalRefreshSchedulerEntry {
            state,
            wake,
            extra_routes: Vec::new(),
            history,
            supervisor,
        }
    }

    fn retire<'a>(
        &'a self,
        entries: Vec<RetiredSessionTemporalRefreshEntry>,
    ) -> SessionTemporalRefreshRetirement<'a> {
        SessionTemporalRefreshRetirement::new(&self.retired, entries)
    }

    /// Signals every live supervisor without taking the lifecycle or map
    /// locks, so cancellation still reaches workers while a readmission or
    /// retirement holds a lock across a retired worker's join.
    pub fn cancel_supervisors(&self) {
        for supervisor in self
            .live
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
        {
            if let (Some(state), Some(history)) =
                (supervisor.state.upgrade(), supervisor.history.upgrade())
            {
                cancel_supervisor(&state, &history);
            }
        }
    }

    /// Removes `owner`'s unfinished retired entries so the caller can join
    /// them under the retirement guard's cancellation-safe ownership.
    fn take_retired(
        &self,
        owner: &SessionTemporalRefreshOwner,
    ) -> Vec<RetiredSessionTemporalRefreshEntry> {
        let mut retired = self.retired.lock().unwrap_or_else(PoisonError::into_inner);
        let (owned, others) = std::mem::take(&mut *retired)
            .into_iter()
            .partition(|(retired_owner, _)| retired_owner == owner);
        *retired = others;
        owned
    }

    /// Joins an unfinished retirement of `owner`, so the owner never runs a
    /// fresh supervisor beside one that still holds its leases.
    async fn settle_retired(&self, owner: &SessionTemporalRefreshOwner) {
        self.retire(self.take_retired(owner)).join().await;
    }

    /// Resumes the handoff a dropped rekey parked for `old_owner`, or
    /// stages a fresh one from `entries` before this attempt's first join
    /// await, so a dropped rekey cannot strand the old route or the
    /// requests still queued on the retired worker's state.
    ///
    /// A parked handoff's staging was cancelled when its attempt dropped;
    /// the retry rebinds the route to a live staging that takes over the
    /// parked requests until this attempt's drop or completion.
    fn rekey_handoff(
        &self,
        old_owner: &StoreOwnerKey,
        entries: &[RetiredSessionTemporalRefreshEntry],
    ) -> Option<SessionTemporalRefreshRekeyHandoff> {
        let mut handoffs = self
            .rekey_handoffs
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(stored) = handoffs.get_mut(old_owner) {
            for (_, entry) in entries {
                if !stored
                    .pending_states
                    .iter()
                    .any(|state| Arc::ptr_eq(state, &entry.state))
                {
                    stored.pending_states.push(Arc::clone(&entry.state));
                }
            }
            if let Some((_, entry)) = entries.last() {
                // A re-admitted owner can run under routes its parked
                // handoff does not hold (a dropped A-to-B, then a C-to-A
                // readmission installs C's route as A's live wake): keep
                // every route the live entry carries so none of its
                // callers is stranded on a cancelled state.
                for route in entry.routes() {
                    if !stored.routes.iter().any(|held| held.same_route(route)) {
                        stored.routes.push(route.clone());
                    }
                }
            }
            let staging = Arc::new(
                SessionTemporalRefreshWakeState::with_automatic_history_import(
                    self.automatic_history_import_enabled(),
                ),
            );
            for route in &stored.routes {
                route.bind(&staging);
            }
            stored.staging.transfer_requests_to(&staging);
            stored.staging = Arc::clone(&staging);
            return Some(stored.clone());
        }
        let (_, entry) = entries.last()?;
        let staging = Arc::new(
            SessionTemporalRefreshWakeState::with_automatic_history_import(
                self.automatic_history_import_enabled(),
            ),
        );
        let handoff = SessionTemporalRefreshRekeyHandoff {
            routes: entry.routes().cloned().collect(),
            staging: Arc::clone(&staging),
            pending_states: entries
                .iter()
                .map(|(_, entry)| Arc::clone(&entry.state))
                .collect(),
        };
        for route in &handoff.routes {
            route.bind(&staging);
        }
        handoffs.insert(old_owner.clone(), handoff.clone());
        Some(handoff)
    }

    /// The retained handoff's route and requests reached the new owner, so
    /// its record is released.
    fn complete_rekey_handoff(&self, old_owner: &StoreOwnerKey) {
        self.rekey_handoffs
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(old_owner);
    }

    pub async fn ensure_project(
        &self,
        owner: StoreOwnerKey,
        database: RegisteredGlobalDbLeaseV1,
    ) -> SessionTemporalRefreshWake {
        self.ensure_project_with_retained_history(owner, database, None)
            .await
    }

    async fn ensure_project_with_retained_history(
        &self,
        owner: StoreOwnerKey,
        database: RegisteredGlobalDbLeaseV1,
        history: Option<SharedSessionHistoricalIngestor>,
    ) -> SessionTemporalRefreshWake {
        if self.shutting_down.load(Ordering::Acquire) {
            return inert_session_temporal_refresh_wake();
        }
        let _lifecycle = self.project_lifecycle.lock().await;
        if self
            .retired_project_owners
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .contains(&owner)
        {
            return inert_session_temporal_refresh_wake();
        }
        let mut project = self.project.lock().await;
        if self.shutting_down.load(Ordering::Acquire) {
            return inert_session_temporal_refresh_wake();
        }
        let retired_owner = SessionTemporalRefreshOwner::Project(owner.clone());
        let finished = project
            .get(&owner)
            .is_some_and(SessionTemporalRefreshSchedulerEntry::supervisor_finished)
            .then(|| project.remove(&owner))
            .flatten();
        if let Some(finished) = finished {
            let route = finished.wake.clone();
            let extra_routes = finished.extra_routes.clone();
            let resume_history = finished.state.history_needs_continuation();
            // Taking the retained ingestor before retirement avoids cancelling
            // the same instance the replacement worker is about to retain.
            let retained_history = finished
                .history
                .write()
                .unwrap_or_else(PoisonError::into_inner)
                .take();
            let history = retained_history.or(history);
            self.retire(vec![(retired_owner.clone(), finished)])
                .join()
                .await;
            if self.shutting_down.load(Ordering::Acquire) {
                return inert_session_temporal_refresh_wake();
            }
            self.settle_retired(&retired_owner).await;
            let mut entry = self.spawn_entry(database, Some(route), history, resume_history);
            entry.extra_routes = extra_routes;
            for extra in &entry.extra_routes {
                extra.bind(&entry.state);
            }
            let wake = entry.wake.clone();
            project.insert(owner, entry);
            return wake;
        }
        if let Some(entry) = project.get(&owner) {
            // Install history before any wake can start a summary-only pass.
            entry.wake_with_history(history);
            return entry.wake.clone();
        }
        self.settle_retired(&retired_owner).await;
        let entry = self.spawn_entry(database, None, history, false);
        let wake = entry.wake.clone();
        project.insert(owner, entry);
        wake
    }

    pub async fn ensure_profile(
        &self,
        database_path: std::path::PathBuf,
        database: RegisteredGlobalDbLeaseV1,
    ) -> SessionTemporalRefreshWake {
        self.ensure_profile_with_retained_history(database_path, database, None)
            .await
    }

    async fn ensure_profile_with_retained_history(
        &self,
        database_path: std::path::PathBuf,
        database: RegisteredGlobalDbLeaseV1,
        history: Option<SharedSessionHistoricalIngestor>,
    ) -> SessionTemporalRefreshWake {
        if self.shutting_down.load(Ordering::Acquire) {
            return inert_session_temporal_refresh_wake();
        }
        let mut profile = self.profile.lock().await;
        if self.shutting_down.load(Ordering::Acquire) {
            return inert_session_temporal_refresh_wake();
        }
        let retired_owner = SessionTemporalRefreshOwner::Profile(database_path.clone());
        let finished = profile
            .get(&database_path)
            .is_some_and(SessionTemporalRefreshSchedulerEntry::supervisor_finished)
            .then(|| profile.remove(&database_path))
            .flatten();
        if let Some(finished) = finished {
            let route = finished.wake.clone();
            let resume_history = finished.state.history_needs_continuation();
            let retained_history = finished
                .history
                .write()
                .unwrap_or_else(PoisonError::into_inner)
                .take();
            let history = retained_history.or(history);
            self.retire(vec![(retired_owner.clone(), finished)])
                .join()
                .await;
            if self.shutting_down.load(Ordering::Acquire) {
                return inert_session_temporal_refresh_wake();
            }
            self.settle_retired(&retired_owner).await;
            let entry = self.spawn_entry(database, Some(route), history, resume_history);
            let wake = entry.wake.clone();
            profile.insert(database_path, entry);
            return wake;
        }
        if let Some(entry) = profile.get(&database_path) {
            entry.wake_with_history(history);
            return entry.wake.clone();
        }
        self.settle_retired(&retired_owner).await;
        let entry = self.spawn_entry(database, None, history, false);
        let wake = entry.wake.clone();
        profile.insert(database_path, entry);
        wake
    }

    pub async fn ensure_project_with_history(
        &self,
        owner: StoreOwnerKey,
        database: RegisteredGlobalDbLeaseV1,
        history: SharedSessionHistoricalIngestor,
    ) -> SessionTemporalRefreshWake {
        let history = (!session_ingest_disabled()).then_some(history);
        self.ensure_project_with_retained_history(owner, database, history)
            .await
    }

    pub async fn ensure_profile_with_history(
        &self,
        database_path: std::path::PathBuf,
        database: RegisteredGlobalDbLeaseV1,
        history: SharedSessionHistoricalIngestor,
    ) -> SessionTemporalRefreshWake {
        let history = (!session_ingest_disabled()).then_some(history);
        self.ensure_profile_with_retained_history(database_path, database, history)
            .await
    }

    pub async fn rekey_project(
        &self,
        old_owner: &StoreOwnerKey,
        new_owner: StoreOwnerKey,
        database: RegisteredGlobalDbLeaseV1,
    ) {
        if old_owner == &new_owner {
            self.ensure_project(new_owner, database).await;
            return;
        }
        let _lifecycle = self.project_lifecycle.lock().await;
        {
            let mut retired = self
                .retired_project_owners
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            retired.insert(old_owner.clone());
            retired.remove(&new_owner);
        }
        let old_key = SessionTemporalRefreshOwner::Project(old_owner.clone());
        // The map lock is taken before `take_retired`, so a drop while
        // waiting on it cannot detach entries already taken from `retired`.
        let mut project = self.project.lock().await;
        // A dropped attempt returned its entry to `retired`; a retry joins it
        // again and recovers its route and queued requests.
        let mut entries = self.take_retired(&old_key);
        entries.extend(project.remove(old_owner).map(|entry| (old_key, entry)));
        drop(project);
        // A dropped attempt can leave its entries already joined — a retry
        // then finds nothing in `retired` or the map. The handoff owns the
        // route and the retired states' queued requests until one lands
        // them on the new owner.
        let handoff = self.rekey_handoff(old_owner, &entries);
        // Dropping this attempt cancels the staging it bound, so the parked
        // handoff reports no live target while keeping the route and every
        // request staged for the new owner.
        let _staging_park = handoff
            .as_ref()
            .map(|handoff| SessionTemporalRefreshStagingPark {
                staging: Arc::clone(&handoff.staging),
            });
        self.retire(entries).join().await;
        if let Some(handoff) = &handoff {
            for state in &handoff.pending_states {
                state.transfer_requests_to(&handoff.staging);
            }
        }
        if self.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let mut project = self.project.lock().await;
        if let Some(existing) = project.get_mut(&new_owner) {
            if let Some(handoff) = &handoff {
                for route in &handoff.routes {
                    route.bind(&existing.state);
                    // A route merged into an existing destination stays
                    // associated with that owner so its later rekey
                    // transfers the complete set too.
                    if !existing.routes().any(|held| held.same_route(route)) {
                        existing.extra_routes.push(route.clone());
                    }
                }
                handoff.staging.cancel();
                handoff.staging.transfer_requests_to(&existing.state);
            }
            self.complete_rekey_handoff(old_owner);
            existing.wake.wake();
            return;
        }
        self.settle_retired(&SessionTemporalRefreshOwner::Project(new_owner.clone()))
            .await;
        let mut entry = self.spawn_entry(
            database,
            handoff
                .as_ref()
                .and_then(|handoff| handoff.routes.last().cloned()),
            None,
            false,
        );
        if let Some(handoff) = &handoff {
            for route in &handoff.routes {
                route.bind(&entry.state);
                if !route.same_route(&entry.wake) {
                    entry.extra_routes.push(route.clone());
                }
            }
            handoff.staging.cancel();
            handoff.staging.transfer_requests_to(&entry.state);
        }
        project.insert(new_owner, entry);
        self.complete_rekey_handoff(old_owner);
    }

    pub async fn retire_project(&self, owner: &StoreOwnerKey) {
        let _lifecycle = self.project_lifecycle.lock().await;
        let retired_owner = SessionTemporalRefreshOwner::Project(owner.clone());
        // Taken under the map lock for the same reason as in `rekey_project`.
        let mut project = self.project.lock().await;
        // A dropped retirement returned its entry to `retired`; callers treat
        // this return as permission to release the owner's stores, so that
        // worker is joined too.
        let mut entries = self.take_retired(&retired_owner);
        entries.extend(project.remove(owner).map(|entry| (retired_owner, entry)));
        drop(project);
        // Retiring the owner abandons a rekey handoff it still owes: its
        // route reports no live target and the staged requests die with it.
        if let Some(handoff) = self
            .rekey_handoffs
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(owner)
        {
            handoff.staging.cancel();
        }
        self.retire(entries).join().await;
    }

    pub async fn cancel_historical_ingest(&self) {
        let project = self.project.lock().await;
        let profile = self.profile.lock().await;
        for entry in project.values().chain(profile.values()) {
            if let Some(history) = entry
                .history
                .read()
                .unwrap_or_else(PoisonError::into_inner)
                .as_ref()
            {
                history.cancel();
            }
        }
    }

    pub async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::Release);
        // Cancellation must not wait on the locks below: a readmission or
        // retirement can hold the lifecycle lock across a retired worker's
        // unbounded join, and the shared deadline would expire with every
        // other worker still running.
        self.cancel_supervisors();
        let _guard = self.shutdown_guard.lock().await;
        let _project_lifecycle = self.project_lifecycle.lock().await;
        let mut project = self.project.lock().await;
        let mut profile = self.profile.lock().await;
        // Removal and retirement share one poll: no await separates an entry
        // leaving its map from the retirement that cancels and owns it.
        let mut entries =
            std::mem::take(&mut *self.retired.lock().unwrap_or_else(PoisonError::into_inner));
        for handoff in std::mem::take(
            &mut *self
                .rekey_handoffs
                .lock()
                .unwrap_or_else(PoisonError::into_inner),
        )
        .into_values()
        {
            handoff.staging.cancel();
        }
        entries.extend(
            project
                .drain()
                .map(|(owner, entry)| (SessionTemporalRefreshOwner::Project(owner), entry)),
        );
        entries.extend(
            profile
                .drain()
                .map(|(path, entry)| (SessionTemporalRefreshOwner::Profile(path), entry)),
        );
        let retirement = self.retire(entries);
        drop((project, profile));
        retirement.join().await;
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub async fn project_state(
        &self,
        owner: &StoreOwnerKey,
    ) -> Option<Arc<SessionTemporalRefreshWakeState>> {
        self.project
            .lock()
            .await
            .get(owner)
            .map(|entry| Arc::clone(&entry.state))
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub async fn profile_worker_status(
        &self,
        database_path: &std::path::Path,
    ) -> SessionTemporalRefreshWorkerStatus {
        self.profile.lock().await.get(database_path).map_or_else(
            || SessionTemporalRefreshWake::unavailable().status(),
            |entry| entry.wake.status(),
        )
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub async fn project_worker_count(&self) -> usize {
        self.project.lock().await.len()
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub async fn profile_worker_count(&self) -> usize {
        self.profile.lock().await.len()
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub async fn profile_pass_count(&self, database_path: &std::path::Path) -> usize {
        self.profile
            .lock()
            .await
            .get(database_path)
            .map_or(0, |entry| entry.state.pass_count.load(Ordering::Acquire))
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub async fn wait_profile_idle(&self, database_path: &std::path::Path) {
        let state = self
            .profile
            .lock()
            .await
            .get(database_path)
            .map(|entry| Arc::clone(&entry.state));
        if let Some(state) = state {
            wait_idle(&state).await;
        }
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub async fn wait_project_idle(&self, owner: &StoreOwnerKey) {
        if let Some(state) = self.project_state(owner).await {
            wait_idle(&state).await;
        }
    }
}

#[cfg(any(test, feature = "test-helpers"))]
async fn wait_idle(state: &SessionTemporalRefreshWakeState) {
    loop {
        let idle = enabled_idle_notification(state);
        if state.is_idle() {
            return;
        }
        idle.await;
    }
}

fn inert_session_temporal_refresh_wake() -> SessionTemporalRefreshWake {
    SessionTemporalRefreshWake::unavailable()
}

pub(crate) fn session_refresh_retry_delay(
    class: SessionProjectionWorkerRetryClass,
    attempt: u32,
) -> Duration {
    let shift_cap = match class {
        SessionProjectionWorkerRetryClass::Storage => 5,
        SessionProjectionWorkerRetryClass::Projector => 16,
        SessionProjectionWorkerRetryClass::Deadline => 6,
    };
    tracedecay_host_admission::replay_backoff(attempt, shift_cap)
}
