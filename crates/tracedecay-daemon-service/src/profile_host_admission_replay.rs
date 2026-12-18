//! Coalesced per-profile host-admission replay.
//!
//! Handshake paths must only kick this worker. Replay never runs under a
//! client permit wait, and concurrent kicks collapse into one bounded pass.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use tokio::sync::Notify;
#[cfg(test)]
use tokio::task::JoinSet;

use tracedecay_daemon_identity::authority;
use tracedecay_host_admission::{
    REPLAY_BACKOFF_SHIFT_CAP, ReplayPassDecision, SharedHostAdmissionBroker, classify_replay_pass,
    replay_backoff,
};
use tracedecay_runtime_core::native_runtime::{self, NativeTask};
use tracedecay_sessions::admission::HostAdmissionOutcome;
use tracing::instrument::WithSubscriber as _;

const IDLE_EVICTION_AFTER: Duration = Duration::from_secs(30);
const BOOTSTRAP_RUNNING: u8 = 0;
const BOOTSTRAP_READY: u8 = 1;
const BOOTSTRAP_TERMINAL: u8 = 2;
const BOOTSTRAP_CANCELLED: u8 = 3;
const BOOTSTRAP_READY_CACHE_FOR: Duration = Duration::from_secs(30);
const BOOTSTRAP_TERMINAL_CACHE_FOR: Duration = Duration::from_secs(2);
/// Total wall-clock a bootstrap worker may spend retrying one profile before
/// giving up.
///
/// Retry backoff caps at two seconds, so a permanently retryable failure, a
/// broker that never opens, a profile root that never becomes readable, spins
/// a task forever at 0.5 Hz for the daemon's whole life, and every retry logs
/// nothing after the first. Bounding the total turns that into one warned
/// give-up. It is not a permanent refusal: a terminal worker is evicted after
/// `bootstrap_terminal_cache_for`, so the next admission that needs this
/// profile starts a fresh worker, and a daemon restart always retries.
const BOOTSTRAP_RETRY_BUDGET: Duration = Duration::from_mins(1);

/// Resolve the spelling the bootstrap registry keys a profile by.
///
/// Handshake callers already canonicalize, but a test (or any caller holding
/// the operator's own spelling) hands over the raw path. On macOS the two
/// differ, `/var/folders/...` versus `/private/var/folders/...`, so keying
/// on the raw path silently splits one profile into two registry entries and
/// turns every lookup into a miss. Resolving on both the storing and the
/// reading side makes the registry answer for the profile, not the spelling.
/// A path that cannot be resolved keeps its literal form so an unresolvable
/// root still coalesces with itself.
fn bootstrap_key(profile_root: &Path) -> PathBuf {
    authority::canonical_identity_path(profile_root).unwrap_or_else(|_| profile_root.to_path_buf())
}

/// Outcome of waiting for a bootstrap worker to publish a terminal state.
///
/// `Missing` is distinct from `TimedOut` on purpose: a lookup that finds no
/// worker is an absence of evidence, not a completed bootstrap, and reporting
/// it as success turned a keying bug into a passing assertion.
#[cfg(any(test, feature = "test-helpers"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BootstrapCompletion {
    Completed,
    TimedOut,
    Missing,
}

pub type ProfileHostAdmissionBootstrapOperation = Arc<
    dyn Fn() -> Pin<Box<dyn Future<Output = tracedecay_domain::errors::Result<()>> + Send>>
        + Send
        + Sync,
>;

/// Owner-installed replay pass. MCP replay stays in the composition root.
pub type ProfileHostAdmissionReplayPass = Arc<
    dyn Fn(
            SharedHostAdmissionBroker,
            PathBuf,
        ) -> Pin<Box<dyn Future<Output = HostAdmissionOutcome> + Send>>
        + Send
        + Sync,
>;

#[cfg(test)]
type ReplayPassOverride = Arc<
    dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = HostAdmissionOutcome> + Send>>
        + Send
        + Sync,
>;

#[cfg(test)]
type PendingReplayCountOverride =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = usize> + Send>> + Send + Sync>;

pub struct ProfileHostAdmissionReplayRegistry {
    workers: Arc<tokio::sync::Mutex<HashMap<PathBuf, ReplayWorkerEntry>>>,
    bootstrap_workers:
        Arc<tokio::sync::Mutex<HashMap<PathBuf, ProfileHostAdmissionBootstrapEntry>>>,
    cancellation: Arc<ProfileHostAdmissionCancellation>,
    shutting_down: AtomicBool,
    idle_eviction_after: Duration,
    bootstrap_ready_cache_for: Duration,
    bootstrap_terminal_cache_for: Duration,
    bootstrap_retry_budget: Duration,
    replay_pass: Option<ProfileHostAdmissionReplayPass>,
}

struct ReplayWorkerEntry {
    worker: Arc<ProfileHostAdmissionReplayWorker>,
    task: NativeTask<()>,
}

/// A dropped entry aborts its worker, so a shutdown owner timed out while
/// joining the registry leaves no replay task running.
impl Drop for ReplayWorkerEntry {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct ProfileHostAdmissionBootstrapEntry {
    worker: Arc<ProfileHostAdmissionBootstrapWorker>,
    task: NativeTask<()>,
}

impl Drop for ProfileHostAdmissionBootstrapEntry {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct ProfileHostAdmissionBootstrapWorker {
    state: AtomicU8,
    attempt_count: AtomicUsize,
    backoff_count: AtomicUsize,
    terminal_error: std::sync::Mutex<Option<Arc<tracedecay_domain::errors::TraceDecayError>>>,
    completed_at: std::sync::Mutex<Option<Instant>>,
    completed: Notify,
    cancellation: Arc<ProfileHostAdmissionCancellation>,
    retry_budget: Duration,
}

#[derive(Clone)]
pub enum ProfileHostAdmissionBootstrapStatus {
    Running,
    Ready,
    Terminal(Arc<tracedecay_domain::errors::TraceDecayError>),
    Cancelled,
}

struct ProfileHostAdmissionCancellation {
    cancelled: AtomicBool,
    notification: Notify,
}

struct ProfileHostAdmissionReplayWorker {
    broker: SharedHostAdmissionBroker,
    profile_root: PathBuf,
    dirty: AtomicBool,
    busy: AtomicBool,
    pass_count: AtomicUsize,
    backoff_count: AtomicUsize,
    idle: Notify,
    cancellation: Arc<ProfileHostAdmissionCancellation>,
    replay_pass: Option<ProfileHostAdmissionReplayPass>,
    #[cfg(test)]
    pass_override: Option<ReplayPassOverride>,
    #[cfg(test)]
    pending_count_override: Option<PendingReplayCountOverride>,
}

impl Default for ProfileHostAdmissionReplayRegistry {
    fn default() -> Self {
        Self {
            workers: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            bootstrap_workers: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            cancellation: Arc::new(ProfileHostAdmissionCancellation::new()),
            shutting_down: AtomicBool::new(false),
            idle_eviction_after: IDLE_EVICTION_AFTER,
            bootstrap_ready_cache_for: BOOTSTRAP_READY_CACHE_FOR,
            bootstrap_terminal_cache_for: BOOTSTRAP_TERMINAL_CACHE_FOR,
            bootstrap_retry_budget: BOOTSTRAP_RETRY_BUDGET,
            replay_pass: None,
        }
    }
}

impl Drop for ProfileHostAdmissionReplayRegistry {
    fn drop(&mut self) {
        self.shutting_down.store(true, Ordering::Release);
        self.cancellation.cancel();
    }
}

impl ProfileHostAdmissionReplayRegistry {
    pub fn with_replay_pass(replay_pass: ProfileHostAdmissionReplayPass) -> Self {
        let mut registry = Self::default();
        registry.replay_pass = Some(replay_pass);
        registry
    }

    pub async fn ensure_bootstrap(
        &self,
        profile_root: &Path,
        operation: ProfileHostAdmissionBootstrapOperation,
    ) {
        if self.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let profile_root = bootstrap_key(profile_root);
        let mut workers = self.bootstrap_workers.lock().await;
        if self.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let now = Instant::now();
        workers.retain(|_, entry| {
            let state = entry.worker.state.load(Ordering::Acquire);
            match state {
                BOOTSTRAP_RUNNING => !entry.task.is_finished(),
                BOOTSTRAP_READY => entry
                    .worker
                    .cache_valid(now, self.bootstrap_ready_cache_for),
                BOOTSTRAP_TERMINAL => entry
                    .worker
                    .cache_valid(now, self.bootstrap_terminal_cache_for),
                _ => false,
            }
        });
        if workers.contains_key(&profile_root) {
            return;
        }

        let worker = Arc::new(ProfileHostAdmissionBootstrapWorker::new(
            Arc::clone(&self.cancellation),
            self.bootstrap_retry_budget,
        ));
        let task_worker = Arc::clone(&worker);
        let run = tracing::Instrument::instrument(
            async move {
                task_worker.run(operation).await;
            },
            tracing::trace_span!("daemon.authority.host_admission.bootstrap.run"),
        );
        // The worker's events go to the caller's subscriber, the one its span
        // was created under, whichever native thread polls it.
        let task = match NativeTask::spawn(run.with_current_subscriber()) {
            Ok(task) => task,
            Err(error) => {
                tracing::error!(%error, "profile host-admission bootstrap worker was not started");
                return;
            }
        };
        workers.insert(
            profile_root,
            ProfileHostAdmissionBootstrapEntry { worker, task },
        );
    }

    pub async fn bootstrap_status(
        &self,
        profile_root: &Path,
    ) -> Option<ProfileHostAdmissionBootstrapStatus> {
        let profile_root = bootstrap_key(profile_root);
        let workers = self.bootstrap_workers.lock().await;
        workers
            .get(&profile_root)
            .and_then(|entry| entry.worker.status())
    }

    pub async fn ensure(
        &self,
        broker_path: &Path,
        profile_root: &Path,
        broker: &SharedHostAdmissionBroker,
    ) {
        if self.replay_pass.is_none() {
            return;
        }
        let worker = Arc::new(ProfileHostAdmissionReplayWorker::new(
            broker,
            profile_root,
            Arc::clone(&self.cancellation),
            self.replay_pass.clone(),
            #[cfg(test)]
            None,
            #[cfg(test)]
            None,
        ));
        self.ensure_worker(broker_path, worker).await;
    }

    #[cfg(test)]
    pub async fn ensure_with_pass_override(
        &self,
        broker_path: &Path,
        profile_root: &Path,
        broker: &SharedHostAdmissionBroker,
        pass_override: ReplayPassOverride,
    ) {
        let worker = Arc::new(ProfileHostAdmissionReplayWorker::new(
            broker,
            profile_root,
            Arc::clone(&self.cancellation),
            None,
            Some(pass_override),
            None,
        ));
        self.ensure_worker(broker_path, worker).await;
    }

    async fn ensure_worker(
        &self,
        broker_path: &Path,
        candidate: Arc<ProfileHostAdmissionReplayWorker>,
    ) {
        if self.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let mut workers = self.workers.lock().await;
        if self.shutting_down.load(Ordering::Acquire) {
            return;
        }
        if let Some(existing) = workers.get(broker_path) {
            existing.worker.kick();
            return;
        }

        candidate.kick();
        let worker = Arc::clone(&candidate);
        let worker_path = broker_path.to_path_buf();
        let workers_weak = Arc::downgrade(&self.workers);
        let idle_eviction_after = self.idle_eviction_after;
        let task = NativeTask::spawn(tracing::Instrument::instrument(
            async move {
                worker.run(idle_eviction_after).await;
                let Some(workers) = workers_weak.upgrade() else {
                    return;
                };
                let mut workers = workers.lock().await;
                if workers
                    .get(&worker_path)
                    .is_some_and(|entry| Arc::ptr_eq(&entry.worker, &worker))
                {
                    workers.remove(&worker_path);
                }
            },
            tracing::trace_span!("daemon.authority.host_admission.replay.run"),
        ));
        let task = match task {
            Ok(task) => task,
            Err(error) => {
                tracing::error!(%error, "profile host-admission replay worker was not started");
                return;
            }
        };
        workers.insert(
            broker_path.to_path_buf(),
            ReplayWorkerEntry {
                worker: candidate,
                task,
            },
        );
    }

    /// Stop further passes without joining. Prepare-time shutdown cancel must
    /// be synchronous so an in-flight replay starts unwinding before this
    /// owner's join is polled. Does not latch `shutting_down`: that flag is
    /// the single-flight for `shutdown`'s drain-and-join.
    pub fn cancel(&self) {
        self.cancellation.cancel();
    }

    pub async fn shutdown(&self) {
        if self.shutting_down.swap(true, Ordering::AcqRel) {
            return;
        }
        let replay_entries = {
            let mut workers = self.workers.lock().await;
            workers.drain().map(|(_, entry)| entry).collect::<Vec<_>>()
        };
        let bootstrap_entries = {
            let mut workers = self.bootstrap_workers.lock().await;
            workers.drain().map(|(_, entry)| entry).collect::<Vec<_>>()
        };
        self.cancellation.cancel();
        for entry in replay_entries {
            entry.task.wait().await;
        }
        for entry in bootstrap_entries {
            entry.task.wait().await;
        }
    }

    pub async fn wait_idle(&self, broker_path: &Path, timeout: Duration) -> bool {
        if self.shutting_down.load(Ordering::Acquire)
            || self.cancellation.cancelled.load(Ordering::Acquire)
        {
            return false;
        }
        let worker = {
            let workers = self.workers.lock().await;
            workers
                .get(broker_path)
                .map(|entry| Arc::clone(&entry.worker))
        };
        let Some(worker) = worker else {
            return !self.shutting_down.load(Ordering::Acquire)
                && !self.cancellation.cancelled.load(Ordering::Acquire);
        };
        let deadline = Instant::now() + timeout;
        loop {
            if Instant::now() >= deadline {
                return false;
            }
            let idle_notified = worker.idle.notified();
            tokio::pin!(idle_notified);
            idle_notified.as_mut().enable();
            let idle = tokio::select! {
                () = self.cancellation.wait() => return false,
                _ = native_runtime::sleep_until(deadline) => return false,
                () = idle_notified.as_mut() => continue,
                idle = worker.is_idle() => idle,
            };
            if idle {
                return !self.shutting_down.load(Ordering::Acquire)
                    && !self.cancellation.cancelled.load(Ordering::Acquire);
            }
            tokio::select! {
                () = self.cancellation.wait() => return false,
                () = idle_notified.as_mut() => {}
                _ = native_runtime::sleep_until(deadline) => return false,
            }
        }
    }

    #[cfg(test)]
    pub async fn pass_count(&self, broker_path: &Path) -> usize {
        let workers = self.workers.lock().await;
        workers
            .get(broker_path)
            .map_or(0, |entry| entry.worker.pass_count.load(Ordering::Acquire))
    }

    #[cfg(test)]
    pub async fn backoff_count(&self, broker_path: &Path) -> usize {
        let workers = self.workers.lock().await;
        workers.get(broker_path).map_or(0, |entry| {
            entry.worker.backoff_count.load(Ordering::Acquire)
        })
    }

    #[cfg(test)]
    async fn worker_count(&self) -> usize {
        self.workers.lock().await.len()
    }

    #[cfg(test)]
    async fn bootstrap_worker_count(&self) -> usize {
        self.bootstrap_workers.lock().await.len()
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub async fn bootstrap_attempt_count(&self, profile_root: &Path) -> usize {
        self.bootstrap_workers
            .lock()
            .await
            .get(&bootstrap_key(profile_root))
            .map_or(0, |entry| {
                entry.worker.attempt_count.load(Ordering::Acquire)
            })
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub async fn bootstrap_backoff_count(&self, profile_root: &Path) -> usize {
        self.bootstrap_workers
            .lock()
            .await
            .get(&bootstrap_key(profile_root))
            .map_or(0, |entry| {
                entry.worker.backoff_count.load(Ordering::Acquire)
            })
    }

    #[cfg(any(test, feature = "test-helpers"))]
    pub async fn wait_bootstrap_completed(
        &self,
        profile_root: &Path,
        timeout: Option<Duration>,
    ) -> BootstrapCompletion {
        let worker = {
            let workers = self.bootstrap_workers.lock().await;
            workers
                .get(&bootstrap_key(profile_root))
                .map(|entry| Arc::clone(&entry.worker))
        };
        let Some(worker) = worker else {
            return BootstrapCompletion::Missing;
        };
        let completed = async {
            loop {
                let completed = worker.completed.notified();
                if worker.state.load(Ordering::Acquire) != BOOTSTRAP_RUNNING {
                    return;
                }
                completed.await;
            }
        };
        match timeout {
            Some(timeout) => native_runtime::timeout(timeout, completed)
                .await
                .map_or(BootstrapCompletion::TimedOut, |()| {
                    BootstrapCompletion::Completed
                }),
            None => {
                completed.await;
                BootstrapCompletion::Completed
            }
        }
    }

    #[cfg(test)]
    fn with_idle_eviction_after(idle_eviction_after: Duration) -> Self {
        let mut registry = Self::default();
        registry.idle_eviction_after = idle_eviction_after;
        registry
    }

    #[cfg(test)]
    fn with_bootstrap_cache_for(ready: Duration, terminal: Duration) -> Self {
        let mut registry = Self::default();
        registry.bootstrap_ready_cache_for = ready;
        registry.bootstrap_terminal_cache_for = terminal;
        registry
    }

    #[cfg(test)]
    fn with_bootstrap_retry_budget(budget: Duration) -> Self {
        let mut registry = Self::default();
        registry.bootstrap_retry_budget = budget;
        registry
    }
}

impl ProfileHostAdmissionBootstrapWorker {
    fn new(cancellation: Arc<ProfileHostAdmissionCancellation>, retry_budget: Duration) -> Self {
        Self {
            state: AtomicU8::new(BOOTSTRAP_RUNNING),
            attempt_count: AtomicUsize::new(0),
            backoff_count: AtomicUsize::new(0),
            terminal_error: std::sync::Mutex::new(None),
            completed_at: std::sync::Mutex::new(None),
            completed: Notify::new(),
            cancellation,
            retry_budget,
        }
    }

    fn finish(&self, state: u8) {
        *self
            .completed_at
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
        self.state.store(state, Ordering::Release);
        self.completed.notify_waiters();
    }

    fn finish_terminal(&self, error: tracedecay_domain::errors::TraceDecayError) {
        *self
            .terminal_error
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Arc::new(error));
        self.finish(BOOTSTRAP_TERMINAL);
    }

    fn status(&self) -> Option<ProfileHostAdmissionBootstrapStatus> {
        match self.state.load(Ordering::Acquire) {
            BOOTSTRAP_RUNNING => Some(ProfileHostAdmissionBootstrapStatus::Running),
            BOOTSTRAP_READY => Some(ProfileHostAdmissionBootstrapStatus::Ready),
            BOOTSTRAP_TERMINAL => self
                .terminal_error
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .as_ref()
                .map(|error| ProfileHostAdmissionBootstrapStatus::Terminal(Arc::clone(error))),
            BOOTSTRAP_CANCELLED => Some(ProfileHostAdmissionBootstrapStatus::Cancelled),
            _ => None,
        }
    }

    fn cache_valid(&self, now: Instant, cache_for: Duration) -> bool {
        self.completed_at
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some_and(|completed_at| now.saturating_duration_since(completed_at) < cache_for)
    }

    async fn wait_for_cancellation(&self) {
        self.cancellation.wait().await;
    }

    async fn run(&self, operation: ProfileHostAdmissionBootstrapOperation) {
        let mut consecutive_retryable = 0u32;
        let started = Instant::now();
        loop {
            self.attempt_count.fetch_add(1, Ordering::AcqRel);
            let result = tokio::select! {
                () = self.wait_for_cancellation() => {
                    self.finish(BOOTSTRAP_CANCELLED);
                    return;
                }
                result = operation() => result,
            };
            match result {
                Ok(()) => {
                    if consecutive_retryable > 0 {
                        tracing::warn!(
                            event = "profile_host_admission_bootstrap_recovered",
                            attempts = consecutive_retryable + 1,
                        );
                    }
                    self.finish(BOOTSTRAP_READY);
                    return;
                }
                Err(error) => {
                    let (reason_code, retryable) = bootstrap_error_disposition(&error);
                    if !retryable {
                        tracing::warn!(
                            event = "profile_host_admission_bootstrap_stopped",
                            reason_code,
                            "profile host admission bootstrap stopped on a terminal failure",
                        );
                        self.finish_terminal(error);
                        return;
                    }
                    consecutive_retryable = consecutive_retryable.saturating_add(1);
                    self.backoff_count.fetch_add(1, Ordering::AcqRel);
                    if consecutive_retryable == 1 {
                        tracing::warn!(
                            event = "profile_host_admission_bootstrap_retry",
                            reason_code,
                        );
                    }
                    // Retryable does not mean retry forever. Once the budget is
                    // spent, stop and say so; the entry is evicted shortly after
                    // and the next admission (or a restart) resumes the attempt.
                    let elapsed = started.elapsed();
                    if elapsed >= self.retry_budget {
                        tracing::warn!(
                            event = "profile_host_admission_bootstrap_exhausted",
                            reason_code,
                            attempts = consecutive_retryable,
                            elapsed_ms =
                                tracedecay_runtime_core::tracedecay::saturating_duration_millis(
                                    elapsed,
                                ),
                            budget_ms =
                                tracedecay_runtime_core::tracedecay::saturating_duration_millis(
                                    self.retry_budget,
                                ),
                            "profile host admission bootstrap gave up after its retry budget; \
                             it resumes on the next admission or daemon restart"
                        );
                        self.finish_terminal(error);
                        return;
                    }
                    tokio::select! {
                        () = self.wait_for_cancellation() => {
                            self.finish(BOOTSTRAP_CANCELLED);
                            return;
                        }
                        slept = native_runtime::sleep_until(
                            Instant::now() + profile_replay_backoff(consecutive_retryable),
                        ) => {
                            // Retrying without the delay would spin; give up
                            // like a spent budget instead.
                            if let Err(timer_error) = slept {
                                tracing::warn!(
                                    event = "profile_host_admission_bootstrap_timer_unavailable",
                                    reason_code,
                                    %timer_error,
                                );
                                self.finish_terminal(error);
                                return;
                            }
                        }
                    }
                }
            }
        }
    }
}

fn bootstrap_error_disposition(error: &tracedecay_domain::errors::TraceDecayError) -> (&str, bool) {
    if error.reset_required_context().is_some() {
        ("reset_required", false)
    } else if let Some((reason_code, retryable, _)) = error.hook_runtime_context() {
        (reason_code, retryable)
    } else if let Some((reason_code, retryable, _)) = error.project_route_context() {
        (reason_code, retryable)
    } else {
        ("bootstrap_operation_failed", false)
    }
}

impl ProfileHostAdmissionCancellation {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            notification: Notify::new(),
        }
    }

    fn cancel(&self) {
        if !self.cancelled.swap(true, Ordering::AcqRel) {
            self.notification.notify_waiters();
        }
    }

    async fn wait(&self) {
        loop {
            let notified = self.notification.notified();
            if self.cancelled.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }
}

impl ProfileHostAdmissionReplayWorker {
    fn new(
        broker: &SharedHostAdmissionBroker,
        profile_root: &Path,
        cancellation: Arc<ProfileHostAdmissionCancellation>,
        replay_pass: Option<ProfileHostAdmissionReplayPass>,
        #[cfg(test)] pass_override: Option<ReplayPassOverride>,
        #[cfg(test)] pending_count_override: Option<PendingReplayCountOverride>,
    ) -> Self {
        Self {
            broker: Arc::clone(broker),
            profile_root: profile_root.to_path_buf(),
            dirty: AtomicBool::new(false),
            busy: AtomicBool::new(false),
            pass_count: AtomicUsize::new(0),
            backoff_count: AtomicUsize::new(0),
            idle: Notify::new(),
            cancellation,
            replay_pass,
            #[cfg(test)]
            pass_override,
            #[cfg(test)]
            pending_count_override,
        }
    }

    fn kick(&self) {
        self.dirty.store(true, Ordering::Release);
        self.broker.request_replay();
    }

    async fn is_idle(&self) -> bool {
        if self.busy.load(Ordering::Acquire) || self.dirty.load(Ordering::Acquire) {
            return false;
        }
        self.has_pending_replay_or_cancelled().await == Some(false)
            && !self.busy.load(Ordering::Acquire)
            && !self.dirty.load(Ordering::Acquire)
    }

    async fn wait_for_cancellation(&self) {
        self.cancellation.wait().await;
    }

    async fn pending_replay_count_or_cancelled(&self) -> Option<usize> {
        #[cfg(test)]
        if let Some(pending_count_override) = &self.pending_count_override {
            return tokio::select! {
                () = self.wait_for_cancellation() => None,
                pending = pending_count_override() => Some(pending),
            };
        }
        tokio::select! {
            () = self.wait_for_cancellation() => None,
            pending = self.broker.pending_replay_count() => Some(pending.unwrap_or(0)),
        }
    }

    async fn has_pending_replay_or_cancelled(&self) -> Option<bool> {
        self.pending_replay_count_or_cancelled()
            .await
            .map(|pending| pending > 0)
    }

    fn mark_idle(&self) {
        self.busy.store(false, Ordering::Release);
        self.idle.notify_waiters();
    }

    async fn run(&self, idle_eviction_after: Duration) {
        let mut consecutive_retryable = 0u32;
        loop {
            if self.cancellation.cancelled.load(Ordering::Acquire) {
                self.mark_idle();
                return;
            }
            // Drain work that arrived before this wait (broker create / admit kicks).
            loop {
                let has_work = if self.dirty.load(Ordering::Acquire) {
                    true
                } else {
                    let Some(has_pending) = self.has_pending_replay_or_cancelled().await else {
                        self.mark_idle();
                        return;
                    };
                    has_pending
                };
                if !has_work {
                    break;
                }
                self.busy.store(true, Ordering::Release);
                let _ = self.dirty.swap(false, Ordering::AcqRel);
                self.broker.clear_replay_request();
                self.pass_count.fetch_add(1, Ordering::AcqRel);
                let Some(pending_before) = self.pending_replay_count_or_cancelled().await else {
                    self.mark_idle();
                    return;
                };
                let outcome = tokio::select! {
                    () = self.wait_for_cancellation() => {
                        self.mark_idle();
                        return;
                    },
                    outcome = self.run_pass() => outcome,
                };
                let Some(pending_after) = self.pending_replay_count_or_cancelled().await else {
                    self.mark_idle();
                    return;
                };
                match classify_replay_pass(pending_before, pending_after, &outcome) {
                    ReplayPassDecision::ProgressPending => {
                        consecutive_retryable = 0;
                        tokio::task::yield_now().await;
                    }
                    ReplayPassDecision::Backoff => {
                        consecutive_retryable = consecutive_retryable.saturating_add(1);
                        self.backoff_count.fetch_add(1, Ordering::AcqRel);
                        self.dirty.store(true, Ordering::Release);
                        tokio::select! {
                            () = self.wait_for_cancellation() => {
                                self.mark_idle();
                                return;
                            },
                            slept = native_runtime::sleep_until(
                                Instant::now() + profile_replay_backoff(consecutive_retryable),
                            ) => if slept.is_err() {
                                // Retrying without the delay would spin; the
                                // next kick starts a fresh worker.
                                self.mark_idle();
                                return;
                            },
                        }
                    }
                    ReplayPassDecision::Stop => {
                        consecutive_retryable = 0;
                        tracing::warn!(
                            event = "profile_host_admission_replay_stopped",
                            reason_code =
                                outcome.reason_code.unwrap_or("host_admission_unavailable"),
                            "profile host admission replay stopped on a terminal failure",
                        );
                        // Non-retryable failure: stop until the next explicit kick.
                        break;
                    }
                    ReplayPassDecision::TerminalNoop => {
                        consecutive_retryable = 0;
                        break;
                    }
                    ReplayPassDecision::Requeue => {
                        consecutive_retryable = 0;
                    }
                }
            }
            self.mark_idle();
            tokio::select! {
                () = self.wait_for_cancellation() => return,
                () = self.broker.wait_for_replay_request() => {}
                slept = native_runtime::sleep_until(Instant::now() + idle_eviction_after) => {
                    // Without a timer the idle wait cannot be bounded; exit so
                    // the next kick starts a fresh worker.
                    if slept.is_err() {
                        return;
                    }
                    let Some(has_pending) = self.has_pending_replay_or_cancelled().await else {
                        return;
                    };
                    if !self.dirty.load(Ordering::Acquire)
                        && !has_pending
                        && Arc::strong_count(&self.broker) <= 2 {
                        return;
                    }
                }
            }
        }
    }

    async fn run_pass(&self) -> HostAdmissionOutcome {
        #[cfg(test)]
        if let Some(pass_override) = &self.pass_override {
            return pass_override().await;
        }
        if let Some(replay_pass) = &self.replay_pass {
            return replay_pass(self.broker.clone(), self.profile_root.clone()).await;
        }
        HostAdmissionOutcome::degraded("replay_pass_uninstalled")
    }
}

pub fn profile_replay_backoff(attempt: u32) -> Duration {
    replay_backoff(attempt, REPLAY_BACKOFF_SHIFT_CAP)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn simultaneous_bootstrap_ensures_coalesce_and_cache_readiness() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let registry = Arc::new(ProfileHostAdmissionReplayRegistry::default());
        let attempts = Arc::new(AtomicUsize::new(0));
        let operation_attempts = Arc::clone(&attempts);
        let operation: ProfileHostAdmissionBootstrapOperation = Arc::new(move || {
            let attempts = Arc::clone(&operation_attempts);
            Box::pin(async move {
                attempts.fetch_add(1, Ordering::AcqRel);
                native_runtime::sleep_until(Instant::now() + Duration::from_millis(40))
                    .await
                    .expect("native timer");
                Ok(())
            })
        });

        let mut tasks = JoinSet::new();
        for _ in 0..8 {
            let registry = Arc::clone(&registry);
            let profile_root = profile_root.clone();
            let operation = Arc::clone(&operation);
            tasks.spawn(async move {
                registry.ensure_bootstrap(&profile_root, operation).await;
            });
        }
        while tasks.join_next().await.is_some() {}
        assert_eq!(
            registry.wait_bootstrap_completed(&profile_root, None).await,
            BootstrapCompletion::Completed,
            "coalesced bootstrap must complete"
        );
        assert_eq!(attempts.load(Ordering::Acquire), 1);
        assert_eq!(registry.bootstrap_worker_count().await, 1);

        registry
            .ensure_bootstrap(&profile_root, Arc::clone(&operation))
            .await;
        assert_eq!(registry.bootstrap_attempt_count(&profile_root).await, 1);
        assert_eq!(attempts.load(Ordering::Acquire), 1);
        registry.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn completed_bootstrap_cache_expires_and_revalidates() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let registry = ProfileHostAdmissionReplayRegistry::with_bootstrap_cache_for(
            Duration::ZERO,
            Duration::ZERO,
        );
        let attempts = Arc::new(AtomicUsize::new(0));
        let operation_attempts = Arc::clone(&attempts);
        let operation: ProfileHostAdmissionBootstrapOperation = Arc::new(move || {
            let attempts = Arc::clone(&operation_attempts);
            Box::pin(async move {
                attempts.fetch_add(1, Ordering::AcqRel);
                Ok(())
            })
        });

        registry
            .ensure_bootstrap(&profile_root, Arc::clone(&operation))
            .await;
        assert_eq!(
            registry.wait_bootstrap_completed(&profile_root, None).await,
            BootstrapCompletion::Completed,
        );
        registry.ensure_bootstrap(&profile_root, operation).await;
        assert_eq!(
            registry.wait_bootstrap_completed(&profile_root, None).await,
            BootstrapCompletion::Completed,
        );
        assert_eq!(attempts.load(Ordering::Acquire), 2);
        assert_eq!(registry.bootstrap_worker_count().await, 1);
        registry.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn terminal_bootstrap_cache_allows_later_repair() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let mut registry = ProfileHostAdmissionReplayRegistry::with_bootstrap_cache_for(
            Duration::MAX,
            Duration::MAX,
        );
        let attempts = Arc::new(AtomicUsize::new(0));
        let operation_attempts = Arc::clone(&attempts);
        let operation: ProfileHostAdmissionBootstrapOperation = Arc::new(move || {
            let attempts = Arc::clone(&operation_attempts);
            Box::pin(async move {
                attempts.fetch_add(1, Ordering::AcqRel);
                Err(tracedecay_domain::errors::TraceDecayError::project_route(
                    "test_bootstrap_terminal",
                    false,
                    "repair required",
                ))
            })
        });

        registry
            .ensure_bootstrap(&profile_root, Arc::clone(&operation))
            .await;
        assert_eq!(
            registry.wait_bootstrap_completed(&profile_root, None).await,
            BootstrapCompletion::Completed,
        );
        registry
            .ensure_bootstrap(&profile_root, Arc::clone(&operation))
            .await;
        assert_eq!(attempts.load(Ordering::Acquire), 1);

        registry.bootstrap_terminal_cache_for = Duration::ZERO;
        registry.ensure_bootstrap(&profile_root, operation).await;
        assert_eq!(
            registry.wait_bootstrap_completed(&profile_root, None).await,
            BootstrapCompletion::Completed,
        );
        assert_eq!(attempts.load(Ordering::Acquire), 2);
        registry.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reset_required_bootstrap_is_typed_terminal_without_retry_or_backoff() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let registry = ProfileHostAdmissionReplayRegistry::default();
        let attempts = Arc::new(AtomicUsize::new(0));
        let operation_attempts = Arc::clone(&attempts);
        let operation: ProfileHostAdmissionBootstrapOperation = Arc::new(move || {
            let attempts = Arc::clone(&operation_attempts);
            Box::pin(async move {
                attempts.fetch_add(1, Ordering::AcqRel);
                Err(tracedecay_domain::errors::TraceDecayError::reset_required(
                    "host-admission spool",
                    "future spool version 3 is incompatible with required version 2",
                ))
            })
        });

        registry.ensure_bootstrap(&profile_root, operation).await;
        assert_eq!(
            registry.wait_bootstrap_completed(&profile_root, None).await,
            BootstrapCompletion::Completed,
        );

        assert_eq!(attempts.load(Ordering::Acquire), 1);
        assert_eq!(registry.bootstrap_attempt_count(&profile_root).await, 1);
        assert_eq!(registry.bootstrap_backoff_count(&profile_root).await, 0);
        let Some(ProfileHostAdmissionBootstrapStatus::Terminal(error)) =
            registry.bootstrap_status(&profile_root).await
        else {
            panic!("reset-required bootstrap must retain its typed terminal error");
        };
        assert_eq!(
            error.reset_required_context(),
            Some((
                "host-admission spool",
                "future spool version 3 is incompatible with required version 2",
            ))
        );
        assert!(error.project_route_context().is_none());
        registry.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bootstrap_preserves_hook_runtime_retry_dispositions() {
        let temp = tempfile::TempDir::new().unwrap();
        let retryable_profile = temp.path().join("retryable");
        let terminal_profile = temp.path().join("terminal");
        std::fs::create_dir_all(&retryable_profile).unwrap();
        std::fs::create_dir_all(&terminal_profile).unwrap();
        let registry = ProfileHostAdmissionReplayRegistry::default();

        let retryable_attempts = Arc::new(AtomicUsize::new(0));
        let operation_attempts = Arc::clone(&retryable_attempts);
        let retryable_operation: ProfileHostAdmissionBootstrapOperation = Arc::new(move || {
            let attempts = Arc::clone(&operation_attempts);
            Box::pin(async move {
                if attempts.fetch_add(1, Ordering::AcqRel) == 0 {
                    Err(tracedecay_domain::errors::TraceDecayError::hook_runtime(
                        "spool_io_failed",
                        true,
                        "host-admission spool open failed",
                    ))
                } else {
                    Ok(())
                }
            })
        });
        registry
            .ensure_bootstrap(&retryable_profile, retryable_operation)
            .await;
        assert_eq!(
            registry
                .wait_bootstrap_completed(&retryable_profile, None)
                .await,
            BootstrapCompletion::Completed,
        );
        assert_eq!(retryable_attempts.load(Ordering::Acquire), 2);
        assert_eq!(
            registry.bootstrap_backoff_count(&retryable_profile).await,
            1
        );
        assert!(matches!(
            registry.bootstrap_status(&retryable_profile).await,
            Some(ProfileHostAdmissionBootstrapStatus::Ready)
        ));

        let terminal_operation: ProfileHostAdmissionBootstrapOperation = Arc::new(move || {
            Box::pin(async move {
                Err(tracedecay_domain::errors::TraceDecayError::hook_runtime(
                    "spool_corrupted",
                    false,
                    "host-admission spool is corrupted",
                ))
            })
        });
        registry
            .ensure_bootstrap(&terminal_profile, terminal_operation)
            .await;
        assert_eq!(
            registry
                .wait_bootstrap_completed(&terminal_profile, None)
                .await,
            BootstrapCompletion::Completed,
        );
        assert_eq!(registry.bootstrap_attempt_count(&terminal_profile).await, 1);
        assert_eq!(registry.bootstrap_backoff_count(&terminal_profile).await, 0);
        let Some(ProfileHostAdmissionBootstrapStatus::Terminal(error)) =
            registry.bootstrap_status(&terminal_profile).await
        else {
            panic!("corruption must remain a distinct nonretryable terminal");
        };
        assert_eq!(
            error.hook_runtime_context(),
            Some((
                "spool_corrupted",
                false,
                "host-admission spool is corrupted",
            ))
        );
        registry.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bootstrap_gives_up_terminally_once_its_retry_budget_is_spent() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let registry = ProfileHostAdmissionReplayRegistry::with_bootstrap_retry_budget(
            Duration::from_millis(60),
        );
        let attempts = Arc::new(AtomicUsize::new(0));
        let operation_attempts = Arc::clone(&attempts);
        // Always retryable: without a budget this loops for the daemon's life.
        let operation: ProfileHostAdmissionBootstrapOperation = Arc::new(move || {
            let attempts = Arc::clone(&operation_attempts);
            Box::pin(async move {
                attempts.fetch_add(1, Ordering::AcqRel);
                Err(tracedecay_domain::errors::TraceDecayError::project_route(
                    "test_bootstrap_unavailable",
                    true,
                    "permanently retryable test failure",
                ))
            })
        });

        registry.ensure_bootstrap(&profile_root, operation).await;
        assert_eq!(
            registry.wait_bootstrap_completed(&profile_root, None).await,
            BootstrapCompletion::Completed,
            "a permanently retryable bootstrap must still terminate"
        );
        let Some(ProfileHostAdmissionBootstrapStatus::Terminal(error)) =
            registry.bootstrap_status(&profile_root).await
        else {
            panic!("spending the retry budget must retain the terminal error");
        };
        assert_eq!(
            error.project_route_context(),
            Some((
                "test_bootstrap_unavailable",
                true,
                "permanently retryable test failure",
            ))
        );
        let observed = attempts.load(Ordering::Acquire);
        assert!(observed >= 2, "the budget must allow real retries first");
        while !registry
            .bootstrap_workers
            .lock()
            .await
            .get(&bootstrap_key(&profile_root))
            .expect("bootstrap worker")
            .task
            .is_finished()
        {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            attempts.load(Ordering::Acquire),
            observed,
            "a terminal worker must stop retrying entirely"
        );
        registry.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bootstrap_shutdown_cancels_and_joins_in_flight_operation() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let registry = ProfileHostAdmissionReplayRegistry::default();
        let started = Arc::new(Notify::new());
        let operation_started = Arc::clone(&started);
        let operation: ProfileHostAdmissionBootstrapOperation = Arc::new(move || {
            let started = Arc::clone(&operation_started);
            Box::pin(async move {
                started.notify_one();
                std::future::pending::<tracedecay_domain::errors::Result<()>>().await
            })
        });

        registry.ensure_bootstrap(&profile_root, operation).await;
        started.notified().await;
        tokio::time::timeout(Duration::from_secs(1), registry.shutdown())
            .await
            .expect("shutdown must cancel and join bootstrap workers");
        assert_eq!(registry.bootstrap_worker_count().await, 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn simultaneous_ensures_coalesce_to_one_pass() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(&profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        let registry = ProfileHostAdmissionReplayRegistry::default();
        let passes = Arc::new(AtomicUsize::new(0));
        let passes_for_override = Arc::clone(&passes);
        let pass_override: Arc<
            dyn Fn() -> std::pin::Pin<
                    Box<dyn std::future::Future<Output = HostAdmissionOutcome> + Send>,
                > + Send
                + Sync,
        > = Arc::new(move || {
            let passes = Arc::clone(&passes_for_override);
            Box::pin(async move {
                passes.fetch_add(1, Ordering::AcqRel);
                // The worker runs on the native runtime, where Tokio timers
                // have no driver.
                let _ =
                    native_runtime::sleep_until(Instant::now() + Duration::from_millis(40)).await;
                HostAdmissionOutcome::accepted_for_replay()
            })
        });

        registry
            .ensure_with_pass_override(&db_path, &profile_root, &broker, pass_override)
            .await;

        tokio::time::sleep(Duration::from_millis(5)).await;
        let mut kick_tasks = JoinSet::new();
        for _ in 0..8 {
            let registry_workers = {
                let workers = registry.workers.lock().await;
                Arc::clone(&workers.get(&db_path).expect("worker").worker)
            };
            kick_tasks.spawn(async move {
                registry_workers.kick();
            });
        }
        while kick_tasks.join_next().await.is_some() {}
        settled(&registry, &db_path).await;
        let observed = registry.pass_count(&db_path).await;
        assert!(
            observed <= 3,
            "simultaneous kicks must coalesce; observed {observed} passes"
        );
        assert!(observed >= 1);
        assert_eq!(passes.load(Ordering::Acquire), observed);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn installed_replay_pass_runs_on_ensure() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(&profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        let passes = Arc::new(AtomicUsize::new(0));
        let pass_calls = Arc::clone(&passes);
        let registry = ProfileHostAdmissionReplayRegistry::with_replay_pass(Arc::new(
            move |_broker, _profile_root| {
                let pass_calls = Arc::clone(&pass_calls);
                Box::pin(async move {
                    pass_calls.fetch_add(1, Ordering::AcqRel);
                    HostAdmissionOutcome::accepted_for_replay()
                })
            },
        ));

        registry.ensure(&db_path, &profile_root, &broker).await;
        settled(&registry, &db_path).await;
        assert_eq!(passes.load(Ordering::Acquire), 1);
        registry.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unconfigured_registry_does_not_start_retry_worker_for_pending_record() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let (db_path, broker) = open_test_broker(&profile_root);
        let payload = b"historical-hermes-event";
        broker.admit("hermes:historical", payload).await.unwrap();

        let registry = ProfileHostAdmissionReplayRegistry::default();
        registry.ensure(&db_path, &profile_root, &broker).await;

        assert_eq!(registry.worker_count().await, 0);
        assert_eq!(registry.pass_count(&db_path).await, 0);
        assert_eq!(broker.pending_count().await, 1);
        assert!(
            broker
                .pending_replay_matches(|record| Ok(record == payload))
                .unwrap()
        );
        registry.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn retryable_failures_apply_bounded_backoff() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(&profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        let registry = ProfileHostAdmissionReplayRegistry::default();
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_for_override = Arc::clone(&attempts);
        let pass_override: Arc<
            dyn Fn() -> std::pin::Pin<
                    Box<dyn std::future::Future<Output = HostAdmissionOutcome> + Send>,
                > + Send
                + Sync,
        > = Arc::new(move || {
            let attempts = Arc::clone(&attempts_for_override);
            Box::pin(async move {
                let n = attempts.fetch_add(1, Ordering::AcqRel);
                if n < 2 {
                    HostAdmissionOutcome::retained_unavailable("test_retryable")
                } else {
                    HostAdmissionOutcome::accepted_for_replay()
                }
            })
        });

        let started = Instant::now();
        registry
            .ensure_with_pass_override(&db_path, &profile_root, &broker, pass_override)
            .await;
        settled(&registry, &db_path).await;
        let elapsed = started.elapsed();
        assert!(
            registry.backoff_count(&db_path).await >= 2,
            "retryable outcomes must count backoff sleeps"
        );
        assert!(
            elapsed >= Duration::from_millis(25 + 50),
            "retryable backoff must delay at least the first two intervals; elapsed={elapsed:?}"
        );
        assert_eq!(attempts.load(Ordering::Acquire), 3);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pending_no_progress_passes_apply_bounded_backoff() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(&profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        broker.admit("test:pending", b"pending").await.unwrap();
        let registry = ProfileHostAdmissionReplayRegistry::default();
        let pass_override = Arc::new(|| {
            Box::pin(async { HostAdmissionOutcome::accepted_for_replay() })
                as std::pin::Pin<Box<dyn std::future::Future<Output = HostAdmissionOutcome> + Send>>
        });

        registry
            .ensure_with_pass_override(&db_path, &profile_root, &broker, pass_override)
            .await;
        let worker = worker(&registry, &db_path).await;
        while worker.backoff_count.load(Ordering::Acquire) < 2
            && worker.pass_count.load(Ordering::Acquire) <= 3
        {
            tokio::task::yield_now().await;
        }
        let passes = worker.pass_count.load(Ordering::Acquire);
        let backoffs = worker.backoff_count.load(Ordering::Acquire);
        assert!(
            backoffs >= 2 && passes <= backoffs + 1,
            "pending no-progress replay must back off before every retry instead of spinning; \
             passes={passes} backoffs={backoffs}"
        );
        registry.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn not_applicable_pending_record_does_not_back_off() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(&profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        broker.admit("test:pending", b"pending").await.unwrap();
        let registry = ProfileHostAdmissionReplayRegistry::default();
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let pass_override: ReplayPassOverride = {
            let started = Arc::clone(&started);
            let release = Arc::clone(&release);
            Arc::new(move || {
                let started = Arc::clone(&started);
                let release = Arc::clone(&release);
                Box::pin(async move {
                    started.notify_one();
                    release.notified().await;
                    HostAdmissionOutcome::not_applicable("code_index_not_applicable")
                })
            })
        };

        registry
            .ensure_with_pass_override(&db_path, &profile_root, &broker, pass_override)
            .await;
        started.notified().await;
        // The admission and the ensure each raised a replay request before
        // this pass began. One left pending wakes the idle worker into a
        // second pass over the same not-applicable record.
        let stale_request = std::pin::pin!(broker.wait_for_replay_request())
            .poll(&mut std::task::Context::from_waker(std::task::Waker::noop()))
            .is_ready();
        assert!(
            !stale_request,
            "a running pass must answer every replay request raised before it began"
        );
        release.notify_one();

        let worker = worker(&registry, &db_path).await;
        while worker.busy.load(Ordering::Acquire)
            && worker.backoff_count.load(Ordering::Acquire) == 0
        {
            tokio::task::yield_now().await;
        }
        assert_eq!(worker.backoff_count.load(Ordering::Acquire), 0);
        assert_eq!(worker.pass_count.load(Ordering::Acquire), 1);
        registry.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn shutdown_cancels_and_joins_an_in_flight_pass() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(&profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        let registry = ProfileHostAdmissionReplayRegistry::default();
        let started = Arc::new(Notify::new());
        let started_for_override = Arc::clone(&started);
        let pass_override = Arc::new(move || {
            let started = Arc::clone(&started_for_override);
            Box::pin(async move {
                started.notify_one();
                std::future::pending::<HostAdmissionOutcome>().await
            })
                as std::pin::Pin<Box<dyn std::future::Future<Output = HostAdmissionOutcome> + Send>>
        });

        registry
            .ensure_with_pass_override(&db_path, &profile_root, &broker, pass_override)
            .await;
        started.notified().await;
        tokio::time::timeout(Duration::from_secs(1), registry.shutdown())
            .await
            .expect("shutdown must cancel and join replay workers");

        assert_eq!(registry.worker_count().await, 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn timed_out_shutdown_owner_aborts_the_replay_task_it_was_joining() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(&profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        let registry = Arc::new(ProfileHostAdmissionReplayRegistry::default());
        let worker = Arc::new(ProfileHostAdmissionReplayWorker::new(
            &broker,
            &profile_root,
            Arc::clone(&registry.cancellation),
            None,
            None,
            None,
        ));
        let (alive, task_dropped) = std::sync::mpsc::channel::<()>();
        let task = NativeTask::spawn(async move {
            let _alive = alive;
            std::future::pending::<()>().await;
        })
        .expect("native replay task");
        registry
            .workers
            .lock()
            .await
            .insert(db_path, ReplayWorkerEntry { worker, task });

        let join_registry = Arc::clone(&registry);
        let receipt = crate::shutdown::join_shutdown_owners(
            Instant::now() + Duration::from_millis(100),
            vec![crate::shutdown::ShutdownOwner::new(
                "host_admission_replay",
                || {},
                async move { join_registry.shutdown().await },
            )],
        )
        .await;

        assert_eq!(
            receipt.owners[0].status,
            crate::shutdown::ShutdownStatus::TimedOut
        );
        assert_eq!(
            task_dropped.recv_timeout(Duration::from_secs(5)),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected),
            "a timed-out owner must not leave the replay task it was joining running"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pending_probe_deadline_and_shutdown_are_cancellable() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(&profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        let registry = ProfileHostAdmissionReplayRegistry::default();
        let probe_started = Arc::new(Notify::new());
        let override_started = Arc::clone(&probe_started);
        let pending_count_override: PendingReplayCountOverride = Arc::new(move || {
            let started = Arc::clone(&override_started);
            Box::pin(async move {
                started.notify_one();
                std::future::pending::<usize>().await
            })
        });
        let worker = Arc::new(ProfileHostAdmissionReplayWorker::new(
            &broker,
            &profile_root,
            Arc::clone(&registry.cancellation),
            None,
            None,
            Some(pending_count_override),
        ));
        let task_worker = Arc::clone(&worker);
        let task = NativeTask::spawn(async move {
            task_worker.run(Duration::from_secs(30)).await;
        })
        .expect("native replay task");
        registry.workers.lock().await.insert(
            db_path.clone(),
            ReplayWorkerEntry {
                worker: Arc::clone(&worker),
                task,
            },
        );
        probe_started.notified().await;

        // The probe never answers and nothing cancels before shutdown, so
        // only the caller's grace can end this wait.
        assert!(
            !registry
                .wait_idle(&db_path, Duration::from_millis(20))
                .await,
            "blocked pending probe must respect the caller's replay grace"
        );
        registry.shutdown().await;
        assert_eq!(registry.worker_count().await, 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn idle_notification_during_probe_is_not_lost() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(&profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        let registry = Arc::new(ProfileHostAdmissionReplayRegistry::default());
        let probe_started = Arc::new(Notify::new());
        let release_probe = Arc::new(Notify::new());
        let probe_calls = Arc::new(AtomicUsize::new(0));
        let pending_count_override: PendingReplayCountOverride = {
            let probe_started = Arc::clone(&probe_started);
            let release_probe = Arc::clone(&release_probe);
            let probe_calls = Arc::clone(&probe_calls);
            Arc::new(move || {
                let probe_started = Arc::clone(&probe_started);
                let release_probe = Arc::clone(&release_probe);
                let probe_calls = Arc::clone(&probe_calls);
                Box::pin(async move {
                    if probe_calls.fetch_add(1, Ordering::AcqRel) == 0 {
                        probe_started.notify_one();
                        release_probe.notified().await;
                        1
                    } else {
                        0
                    }
                })
            })
        };
        let worker = Arc::new(ProfileHostAdmissionReplayWorker::new(
            &broker,
            &profile_root,
            Arc::clone(&registry.cancellation),
            None,
            None,
            Some(pending_count_override),
        ));
        let cancellation = Arc::clone(&registry.cancellation);
        let task = NativeTask::spawn(async move {
            cancellation.wait().await;
        })
        .expect("native replay task");
        registry.workers.lock().await.insert(
            db_path.clone(),
            ReplayWorkerEntry {
                worker: Arc::clone(&worker),
                task,
            },
        );

        let wait_registry = Arc::clone(&registry);
        let wait_db_path = db_path.clone();
        // The grace never ends this wait: a lost idle notification leaves it
        // parked until the harness timeout.
        let wait = tokio::spawn(async move {
            wait_registry
                .wait_idle(&wait_db_path, Duration::from_hours(1))
                .await
        });
        probe_started.notified().await;
        worker.mark_idle();
        release_probe.notify_one();

        assert!(
            wait.await.expect("wait task"),
            "a fresh idle probe must observe the completed replay"
        );
        registry.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn kick_during_pending_probe_keeps_worker_non_idle() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(&profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        let cancellation = Arc::new(ProfileHostAdmissionCancellation::new());
        let probe_started = Arc::new(Notify::new());
        let release_probe = Arc::new(Notify::new());
        let pending_count_override: PendingReplayCountOverride = {
            let probe_started = Arc::clone(&probe_started);
            let release_probe = Arc::clone(&release_probe);
            Arc::new(move || {
                let probe_started = Arc::clone(&probe_started);
                let release_probe = Arc::clone(&release_probe);
                Box::pin(async move {
                    probe_started.notify_one();
                    release_probe.notified().await;
                    0
                })
            })
        };
        let worker = Arc::new(ProfileHostAdmissionReplayWorker::new(
            &broker,
            &profile_root,
            cancellation,
            None,
            None,
            Some(pending_count_override),
        ));

        let probe_worker = Arc::clone(&worker);
        let probe = tokio::spawn(async move { probe_worker.is_idle().await });
        probe_started.notified().await;
        worker.kick();
        release_probe.notify_one();

        assert!(
            !probe.await.expect("idle probe task"),
            "a concurrent kick must keep replay readiness non-idle"
        );
    }

    #[tokio::test]
    async fn shutdown_never_reports_replay_ready() {
        let registry = ProfileHostAdmissionReplayRegistry::default();
        registry.shutdown().await;

        assert!(
            !registry
                .wait_idle(
                    Path::new("missing-user-sessions.db"),
                    Duration::from_secs(1)
                )
                .await,
            "shutdown replay authority must never report ready"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn idle_worker_is_evicted_after_the_bound() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(&profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        let registry =
            ProfileHostAdmissionReplayRegistry::with_idle_eviction_after(Duration::from_millis(20));
        let pass_override = Arc::new(|| {
            Box::pin(async { HostAdmissionOutcome::accepted_for_replay() })
                as std::pin::Pin<Box<dyn std::future::Future<Output = HostAdmissionOutcome> + Send>>
        });

        registry
            .ensure_with_pass_override(&db_path, &profile_root, &broker, pass_override)
            .await;
        while registry.worker_count().await != 0 {
            tokio::task::yield_now().await;
        }
    }

    async fn worker(
        registry: &ProfileHostAdmissionReplayRegistry,
        broker_path: &Path,
    ) -> Arc<ProfileHostAdmissionReplayWorker> {
        let workers = registry.workers.lock().await;
        Arc::clone(&workers.get(broker_path).expect("replay worker").worker)
    }

    /// `wait_idle` without its grace: the worker's idle transition is the
    /// signal, and a worker that never settles fails at the harness timeout.
    async fn settled(registry: &ProfileHostAdmissionReplayRegistry, broker_path: &Path) {
        let worker = worker(registry, broker_path).await;
        loop {
            let idle = worker.idle.notified();
            tokio::pin!(idle);
            idle.as_mut().enable();
            if worker.is_idle().await {
                return;
            }
            idle.await;
        }
    }

    fn open_test_broker(profile_root: &Path) -> (PathBuf, SharedHostAdmissionBroker) {
        let db_path = tracedecay_sessions::runtime::user_sessions_db_path(profile_root);
        let (runtime, _) =
            tracedecay_host_admission::HostAdmissionRuntime::open_for_database(&db_path).unwrap();
        let broker = Arc::new(tracedecay_host_admission::HostAdmissionBroker::new(runtime));
        (db_path, broker)
    }

    /// A replay worker ensured by a caller with no Tokio runtime runs its
    /// passes on the native runtime, and shutdown joins it there.
    #[test]
    fn a_worker_ensured_off_tokio_replays_and_joins() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let (db_path, broker) = open_test_broker(&profile_root);
        let registry = ProfileHostAdmissionReplayRegistry::default();
        let replayed = Arc::new(Notify::new());
        let pass_override: ReplayPassOverride = {
            let replayed = Arc::clone(&replayed);
            Arc::new(move || {
                let replayed = Arc::clone(&replayed);
                Box::pin(async move {
                    replayed.notify_one();
                    HostAdmissionOutcome::accepted_for_replay()
                })
            })
        };
        let writer_waits = tracedecay_rusqlite_runtime::exact_sql::native_thread_writer_waits();

        native_runtime::block_on(async {
            assert!(tokio::runtime::Handle::try_current().is_ok());
            registry
                .ensure_with_pass_override(&db_path, &profile_root, &broker, pass_override)
                .await;
            native_runtime::timeout(Duration::from_secs(10), replayed.notified())
                .await
                .expect("the native worker runs a replay pass");
            native_runtime::timeout(Duration::from_secs(10), registry.shutdown())
                .await
                .expect("shutdown cancels and joins the native worker");
            assert_eq!(registry.worker_count().await, 0);
        })
        .expect("native runtime");
        assert_eq!(
            tracedecay_rusqlite_runtime::exact_sql::native_thread_writer_waits(),
            writer_waits
        );
    }

    /// A bootstrap ensured by a caller with no Tokio runtime runs its
    /// operation on the native runtime, and shutdown joins it there.
    #[test]
    fn a_bootstrap_ensured_off_tokio_completes_and_joins() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let registry = ProfileHostAdmissionReplayRegistry::default();
        let ran_on_tokio = Arc::new(AtomicBool::new(false));
        let operation_ran_on_tokio = Arc::clone(&ran_on_tokio);
        let operation: ProfileHostAdmissionBootstrapOperation = Arc::new(move || {
            let ran_on_tokio = Arc::clone(&operation_ran_on_tokio);
            Box::pin(async move {
                ran_on_tokio.store(
                    tokio::runtime::Handle::try_current().is_ok(),
                    Ordering::Release,
                );
                Ok(())
            })
        });

        native_runtime::block_on(async {
            assert!(tokio::runtime::Handle::try_current().is_ok());
            registry.ensure_bootstrap(&profile_root, operation).await;
            assert_eq!(
                registry.wait_bootstrap_completed(&profile_root, None).await,
                BootstrapCompletion::Completed
            );
            assert!(matches!(
                registry.bootstrap_status(&profile_root).await,
                Some(ProfileHostAdmissionBootstrapStatus::Ready)
            ));
            native_runtime::timeout(Duration::from_secs(10), registry.shutdown())
                .await
                .expect("shutdown joins the native bootstrap worker");
        })
        .expect("native runtime");
        assert!(ran_on_tokio.load(Ordering::Acquire));
    }

    #[test]
    fn workers_back_off_and_evict_with_no_tokio_runtime_entered() {
        assert!(tokio::runtime::Handle::try_current().is_err());
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let (_, broker) = open_test_broker(&profile_root);
        let cancellation = Arc::new(ProfileHostAdmissionCancellation::new());
        let passes = Arc::new(AtomicUsize::new(0));
        let pass_override: ReplayPassOverride = {
            let passes = Arc::clone(&passes);
            Arc::new(move || {
                let passes = Arc::clone(&passes);
                Box::pin(async move {
                    if passes.fetch_add(1, Ordering::AcqRel) < 2 {
                        HostAdmissionOutcome::retained_unavailable("test_retryable")
                    } else {
                        HostAdmissionOutcome::accepted_for_replay()
                    }
                })
            })
        };
        let replay = ProfileHostAdmissionReplayWorker::new(
            &broker,
            &profile_root,
            Arc::clone(&cancellation),
            None,
            Some(pass_override),
            None,
        );
        replay.kick();
        let idle_eviction_after = Duration::from_millis(20);

        let started = Instant::now();
        native_runtime::block_on(native_runtime::timeout(
            Duration::from_secs(5),
            replay.run(idle_eviction_after),
        ))
        .expect("native runtime")
        .expect("an idle replay worker must evict itself on its native timer");
        let elapsed = started.elapsed();
        assert_eq!(passes.load(Ordering::Acquire), 3);
        assert_eq!(replay.backoff_count.load(Ordering::Acquire), 2);
        let floor = profile_replay_backoff(1) + profile_replay_backoff(2) + idle_eviction_after;
        assert!(
            elapsed >= floor,
            "two backoffs and the idle bound must all wait; elapsed={elapsed:?} floor={floor:?}"
        );

        let bootstrap =
            ProfileHostAdmissionBootstrapWorker::new(cancellation, Duration::from_millis(60));
        let operation: ProfileHostAdmissionBootstrapOperation = Arc::new(|| {
            Box::pin(async {
                Err(tracedecay_domain::errors::TraceDecayError::project_route(
                    "test_bootstrap_unavailable",
                    true,
                    "permanently retryable test failure",
                ))
            })
        });
        native_runtime::block_on(native_runtime::timeout(
            Duration::from_secs(5),
            bootstrap.run(operation),
        ))
        .expect("native runtime")
        .expect("a retryable bootstrap must spend its budget on native backoff timers");
        let attempts = bootstrap.attempt_count.load(Ordering::Acquire);
        assert!(
            (2..=3).contains(&attempts),
            "backoff must space retries across the 60 ms budget; attempts={attempts}"
        );
        assert!(matches!(
            bootstrap.status(),
            Some(ProfileHostAdmissionBootstrapStatus::Terminal(_))
        ));
    }

    #[test]
    fn registry_deadlines_fire_with_no_tokio_runtime_entered() {
        let tokio_runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let temp = tempfile::TempDir::new().unwrap();
        let profile_root = temp.path().join("profile");
        std::fs::create_dir_all(&profile_root).unwrap();
        let (db_path, broker) = open_test_broker(&profile_root);
        let registry = ProfileHostAdmissionReplayRegistry::default();
        let probe_started = Arc::new(Notify::new());
        let pending_count_override: PendingReplayCountOverride = {
            let probe_started = Arc::clone(&probe_started);
            Arc::new(move || {
                let probe_started = Arc::clone(&probe_started);
                Box::pin(async move {
                    probe_started.notify_one();
                    std::future::pending::<usize>().await
                })
            })
        };
        let worker = Arc::new(ProfileHostAdmissionReplayWorker::new(
            &broker,
            &profile_root,
            Arc::clone(&registry.cancellation),
            None,
            None,
            Some(pending_count_override),
        ));
        let task_worker = Arc::clone(&worker);
        let task = NativeTask::spawn(async move {
            task_worker.run(Duration::from_secs(30)).await;
        })
        .expect("native replay task");
        registry
            .workers
            .try_lock()
            .unwrap()
            .insert(db_path.clone(), ReplayWorkerEntry { worker, task });
        let operation: ProfileHostAdmissionBootstrapOperation =
            Arc::new(|| Box::pin(std::future::pending()));
        tokio_runtime.block_on(registry.ensure_bootstrap(&profile_root, operation));
        assert!(tokio::runtime::Handle::try_current().is_err());

        native_runtime::block_on(async {
            probe_started.notified().await;
            let grace = Duration::from_millis(20);
            let started = Instant::now();
            assert!(
                !registry.wait_idle(&db_path, grace).await,
                "a blocked pending probe must end at the caller's deadline"
            );
            assert_eq!(
                registry
                    .wait_bootstrap_completed(&profile_root, Some(grace))
                    .await,
                BootstrapCompletion::TimedOut
            );
            let elapsed = started.elapsed();
            assert!(
                elapsed >= grace && elapsed < Duration::from_secs(1),
                "both deadlines must fire on time; elapsed={elapsed:?}"
            );
        })
        .expect("native runtime");
        tokio_runtime.block_on(registry.shutdown());
    }
}
