//! The per-hot-shard reader worker pool.
//!
//! This module owns capacity: how many workers exist per lane, who is holding
//! one, and when an idle one retires. The siblings own the two things that hang
//! off it, [`lease`] the RAII checkout that always returns a worker, and
//! [`outcome`] the result vocabulary an acquisition reports in.

use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::{Arc, Condvar, Mutex, Weak},
    time::{Duration, Instant},
};

use tokio::sync::watch;
use tracedecay_store::{
    OperationPriorityV1, ReaderBudgetV1, RuntimeReadRequestV1, RuntimeRequestProbeV1,
    SaturationScopeV1, StoreRuntimeBindingV1, UnavailableReasonV1,
};

use super::{ExistingReaderLocator, ReaderQueryExecutor, ReaderStartError, worker};
use crate::checkpoint::CheckpointBlockerSource;
use crate::exact_sql::{
    ExactSqlError, ExactSqlReadSnapshot, ExactSqlReaderRefusalV1, ExactSqlRows, ExactSqlStatement,
    MemoryReleaseNoOpReason, MemoryReleaseOutcome,
};
use crate::telemetry::{ReaderAdmissionRecorder, ReaderAdmissionSnapshot};
use crate::{CheckpointBlocker, CheckpointBlockers, CheckpointPressure};
use worker::SnapshotRevoker;

mod lease;
mod outcome;
mod shutdown;

pub use lease::{ReaderLease, SnapshotLease};
pub use outcome::{ReaderAcquireError, ReaderPoolSnapshot, ReaderPoolState};
use outcome::{interruption, validate_probe};

/// Classifies a lane acquisition failure for the exact-SQL entry points.
///
/// `acquire_lane` answers two different kinds of question. The lane can
/// decline to admit this request, which says nothing about the store, or a
/// reader can fail, which says the store cannot be read here. Reporting both
/// as [`ExactSqlError::ReaderUnavailable`] left the difference legible only in
/// the `Display` text, so a caller that wanted to route a declined request
/// onto another lane had to either match that text or route around every
/// failure, including a reader that had actually broken.
fn map_reader_acquire_error(error: ReaderAcquireError) -> ExactSqlError {
    match error {
        ReaderAcquireError::Saturated { .. } => {
            ExactSqlError::ReaderRefused(ExactSqlReaderRefusalV1::Saturated)
        }
        ReaderAcquireError::Interrupted {
            reason: UnavailableReasonV1::Draining,
        } => ExactSqlError::ReaderRefused(ExactSqlReaderRefusalV1::Draining),
        error => ExactSqlError::ReaderUnavailable(error.to_string()),
    }
}

pub(super) const ACQUISITION_POLL_QUANTUM: Duration = Duration::from_millis(5);
pub(super) const SNAPSHOT_END_GRACE: Duration = Duration::from_millis(5);

/// How long a worker that outran [`SNAPSHOT_END_GRACE`] has to confirm its
/// rollback before the pool writes it off and replaces it.
///
/// This must stay comfortably below the attachment drain timeout (5s): a
/// shutdown that starts while a worker is in limbo has to be able to wait the
/// limbo out and still converge.
pub(super) const DEFERRED_SNAPSHOT_END_LIMIT: Duration = Duration::from_secs(2);

/// General-lane workers reachable only by interactive acquisitions.
///
/// Foreground and background reads share one lane of workers, so without a
/// reservation a bulk sweep that opens `max_per_hot_shard` concurrent reads
/// occupies the lane completely and every interactive read waits out its
/// deadline and reports `Saturated`. Background acquisitions therefore admit
/// against `max_per_hot_shard` minus this reservation.
pub(super) const FOREGROUND_RESERVED_GENERAL_WORKERS: u16 = 2;
const MAX_CHECKPOINT_BLOCKERS: usize = 16;

/// One open snapshot: when it began, and how the checkpoint fence ends it.
struct ActiveSnapshot {
    started: Instant,
    revoker: SnapshotRevoker,
}

#[derive(Clone, Default)]
pub(crate) struct ReaderCheckpointBlockers {
    active: Arc<Mutex<BTreeMap<u64, ActiveSnapshot>>>,
    /// Active snapshots whose lease already ended: the worker's rollback
    /// outran [`SNAPSHOT_END_GRACE`] and is finishing on a return task.
    released: Arc<(Mutex<BTreeSet<u64>>, Condvar)>,
    finished: Arc<tokio::sync::Notify>,
}

impl ReaderCheckpointBlockers {
    pub(super) fn begin(&self, reader_id: u64, revoker: SnapshotRevoker) -> bool {
        let mut active = self
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if active.contains_key(&reader_id) {
            return false;
        }
        active.insert(
            reader_id,
            ActiveSnapshot {
                started: Instant::now(),
                revoker,
            },
        );
        true
    }

    pub(super) fn release(&self, reader_id: u64) {
        self.released
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(reader_id);
    }

    pub(super) fn finish(&self, reader_id: u64) {
        self.active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&reader_id);
        let (released, settled) = &*self.released;
        if released
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&reader_id)
        {
            settled.notify_all();
            self.finished.notify_waiters();
        }
    }

    /// Test-only: block until every released snapshot has finished, with no
    /// bound, unlike the checkpoint's own [`Self::await_released_snapshots`].
    #[cfg(test)]
    pub(crate) fn wait_until_released_snapshots_finish(&self) {
        let (released, settled) = &*self.released;
        let released = released
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        drop(
            settled
                .wait_while(released, |released| !released.is_empty())
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
    }
}

impl CheckpointBlockerSource for ReaderCheckpointBlockers {
    fn checkpoint_blockers(&self) -> CheckpointBlockers {
        let now = Instant::now();
        let active = self
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // A revoked snapshot its worker already rolled back holds no WAL read
        // slot, though its lease is still out.
        let holding = active
            .iter()
            .filter(|(_, snapshot)| !snapshot.revoker.rolled_back())
            .collect::<Vec<_>>();
        let blockers = holding
            .iter()
            .take(MAX_CHECKPOINT_BLOCKERS)
            .map(|(reader_id, snapshot)| CheckpointBlocker::PhysicalReader {
                reader_id: **reader_id,
                age: now.saturating_duration_since(snapshot.started),
            })
            .collect();
        CheckpointBlockers {
            blockers,
            omitted: holding.len().saturating_sub(MAX_CHECKPOINT_BLOCKERS),
        }
    }

    fn revoke_snapshots_older_than(&self, age: Duration) -> usize {
        let now = Instant::now();
        let active = self
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut revoked = 0;
        for snapshot in active.values() {
            if now.saturating_duration_since(snapshot.started) >= age {
                snapshot.revoker.revoke();
                revoked += 1;
            }
        }
        revoked
    }

    /// A return task writes off a worker that misses
    /// [`DEFERRED_SNAPSHOT_END_LIMIT`], so the wait shares that bound; a
    /// reader still pinned past it is reported by the checkpoint itself.
    fn await_released_snapshots(&self) -> futures_util::future::BoxFuture<'static, ()> {
        let released = Arc::clone(&self.released);
        let finished = Arc::clone(&self.finished);
        let awaited = released
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        Box::pin(async move {
            let settled = async {
                loop {
                    let notified = finished.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    if released
                        .0
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .is_disjoint(&awaited)
                    {
                        return;
                    }
                    notified.await;
                }
            };
            let _ = crate::storage_pool::timeout(DEFERRED_SNAPSHOT_END_LIMIT, settled).await;
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ReaderLane {
    General,
    ReservedHealth,
}

/// Which lane an acquisition enters, and whether it admits against the
/// reserved-interactive slice of that lane or only the unreserved remainder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct LaneAdmission {
    lane: ReaderLane,
    background: bool,
}

impl LaneAdmission {
    fn for_priority(priority: OperationPriorityV1) -> Self {
        match priority {
            OperationPriorityV1::Health => Self {
                lane: ReaderLane::ReservedHealth,
                background: false,
            },
            OperationPriorityV1::Foreground => Self {
                lane: ReaderLane::General,
                background: false,
            },
            OperationPriorityV1::Background => Self {
                lane: ReaderLane::General,
                background: true,
            },
        }
    }

    const fn interactive(lane: ReaderLane) -> Self {
        Self {
            lane,
            background: false,
        }
    }
}

pub(super) struct WorkerRecord {
    pub(super) client: worker::WorkerClient,
    pub(super) join: Option<crate::storage_pool::PoolTask>,
    lane: ReaderLane,
}

pub(super) fn join_worker(record: &mut WorkerRecord) {
    if let Some(join) = record.join.take() {
        let _ = join.join();
    }
}

#[derive(Clone)]
pub(super) struct AvailableWorker {
    pub(super) id: u64,
    pub(super) client: worker::WorkerClient,
    pub(super) idle_since: Instant,
}

pub(super) struct PoolState {
    lifecycle: ReaderPoolState,
    health_admission_open: bool,
    next_id: u64,
    opening_general: u16,
    opening_health: u16,
    pub(super) records: BTreeMap<u64, WorkerRecord>,
    /// Idle workers ordered oldest-released first. Checkout takes the back:
    /// `SQLite` keeps a connection's page cache across read transactions until
    /// a commit lands after that connection's last read. The most recently
    /// released worker is the likeliest to have read since the last commit;
    /// handing out a longer-idle one re-reads every B-tree path it touches.
    /// The front therefore holds the longest-idle burst workers, which is
    /// where [`ReaderPool::retire_idle_at`] looks for retirees.
    general: VecDeque<AvailableWorker>,
    health: VecDeque<AvailableWorker>,
    pub(super) leased_general: u16,
    pub(super) leased_health: u16,
    /// Workers whose snapshot end outran [`SNAPSHOT_END_GRACE`].
    ///
    /// Their lease has ended but the worker has not confirmed its rollback, so
    /// it is neither available nor leased. It is still counted here, a limbo
    /// worker that vanished from the accounting would silently shrink the lane
    /// and let a shutdown declare quiescence with work still in flight.
    pub(super) limbo_general: u16,
    pub(super) limbo_health: u16,
    /// Acquisitions currently blocked waiting for capacity in each lane.
    ///
    /// Occupancy alone cannot distinguish a lane that is merely busy from one
    /// that is turning callers away: a full lane with no waiters is working,
    /// a full lane with waiters is the saturation users report.
    pub(super) waiting_general: u16,
    pub(super) waiting_health: u16,
    /// Successful exact-SQL snapshot admissions across both lanes.
    snapshot_admissions: u64,
    /// Set by [`ReaderPool::close_for_lost_file`]: every worker, including one
    /// still being spawned, must exit and none may stay idle.
    lost: bool,
}

impl PoolState {
    /// Why an acquisition refused by a draining pool is turned away.
    const fn draining_reason(&self) -> UnavailableReasonV1 {
        if self.lost {
            UnavailableReasonV1::FileLost
        } else {
            UnavailableReasonV1::Draining
        }
    }

    fn workers(&self, lane: ReaderLane) -> u16 {
        self.records
            .values()
            .filter(|record| record.lane == lane)
            .count() as u16
    }

    /// Workers this lane can actually hand out: its records minus the ones
    /// stuck finishing a snapshot. Excluding limbo lets the lane spawn a
    /// replacement instead of running degraded until the straggler resolves.
    fn serviceable_workers(&self, lane: ReaderLane) -> u16 {
        self.workers(lane).saturating_sub(self.limbo(lane))
    }

    pub(super) const fn limbo(&self, lane: ReaderLane) -> u16 {
        match lane {
            ReaderLane::General => self.limbo_general,
            ReaderLane::ReservedHealth => self.limbo_health,
        }
    }

    pub(super) const fn limbo_mut(&mut self, lane: ReaderLane) -> &mut u16 {
        match lane {
            ReaderLane::General => &mut self.limbo_general,
            ReaderLane::ReservedHealth => &mut self.limbo_health,
        }
    }

    const fn waiting(&self, lane: ReaderLane) -> u16 {
        match lane {
            ReaderLane::General => self.waiting_general,
            ReaderLane::ReservedHealth => self.waiting_health,
        }
    }

    const fn waiting_mut(&mut self, lane: ReaderLane) -> &mut u16 {
        match lane {
            ReaderLane::General => &mut self.waiting_general,
            ReaderLane::ReservedHealth => &mut self.waiting_health,
        }
    }

    pub(super) fn available(&mut self, lane: ReaderLane) -> &mut VecDeque<AvailableWorker> {
        match lane {
            ReaderLane::General => &mut self.general,
            ReaderLane::ReservedHealth => &mut self.health,
        }
    }

    fn opening(&self, lane: ReaderLane) -> u16 {
        match lane {
            ReaderLane::General => self.opening_general,
            ReaderLane::ReservedHealth => self.opening_health,
        }
    }

    fn opening_mut(&mut self, lane: ReaderLane) -> &mut u16 {
        match lane {
            ReaderLane::General => &mut self.opening_general,
            ReaderLane::ReservedHealth => &mut self.opening_health,
        }
    }

    fn leased_mut(&mut self, lane: ReaderLane) -> &mut u16 {
        match lane {
            ReaderLane::General => &mut self.leased_general,
            ReaderLane::ReservedHealth => &mut self.leased_health,
        }
    }
}

/// Counts one acquisition as a waiter for as long as it is blocked.
///
/// The count is armed the first time the acquisition has to wait and released
/// on every exit path, including the interrupted and saturated ones. Declaring
/// it before the state guard inside the loop means the guard is always dropped
/// first, so re-locking here can never deadlock.
struct WaitingGuard<'pool, E: ReaderQueryExecutor> {
    inner: &'pool PoolInner<E>,
    lane: ReaderLane,
    counted: bool,
}

impl<'pool, E: ReaderQueryExecutor> WaitingGuard<'pool, E> {
    const fn new(inner: &'pool PoolInner<E>, lane: ReaderLane) -> Self {
        Self {
            inner,
            lane,
            counted: false,
        }
    }

    const fn was_counted(&self) -> bool {
        self.counted
    }

    fn arm(&mut self, state: &mut PoolState) {
        if !self.counted {
            self.counted = true;
            *state.waiting_mut(self.lane) += 1;
            // Arming is an observable state change: waiters on
            // `capacity_changed` (tests watching for a blocked acquisition)
            // must see it as an event rather than having to poll `snapshot`.
            self.inner.capacity_changed.notify_all();
        }
    }
}

impl<E: ReaderQueryExecutor> Drop for WaitingGuard<'_, E> {
    fn drop(&mut self) {
        if !self.counted {
            return;
        }
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *state.waiting_mut(self.lane) = state.waiting(self.lane).saturating_sub(1);
    }
}

pub(super) struct PoolInner<E: ReaderQueryExecutor> {
    pub(super) binding: StoreRuntimeBindingV1,
    locator: ExistingReaderLocator,
    budget: ReaderBudgetV1,
    idle_burst_retire: Duration,
    executor: E,
    checkpoint_pressure: Option<watch::Receiver<CheckpointPressure>>,
    pub(super) checkpoint_blockers: ReaderCheckpointBlockers,
    pub(super) state: Mutex<PoolState>,
    pub(super) capacity_changed: Condvar,
    pub(super) admission: Arc<ReaderAdmissionRecorder>,
    /// Test-only: runs once between a growing acquire's worker spawn and its
    /// registration.
    #[cfg(test)]
    after_spawn: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Test-only: runs between the quiescence observation and ownership claim.
    #[cfg(test)]
    before_shutdown_claim: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl<E: ReaderQueryExecutor> Drop for PoolInner<E> {
    fn drop(&mut self) {
        let records = {
            let state = self
                .state
                .get_mut()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            std::mem::take(&mut state.records)
        };
        for record in records.values() {
            record.client.shutdown();
        }
        for mut record in records.into_values() {
            join_worker(&mut record);
        }
    }
}

/// Per-hot-shard reader façade. General readers scale from the contract's 2-8
/// budget; one separately-accounted health worker remains available even when
/// every general reader is leased.
pub struct ReaderPool<E: ReaderQueryExecutor> {
    inner: Arc<PoolInner<E>>,
}

pub(crate) struct WeakReaderPool<E: ReaderQueryExecutor> {
    inner: Weak<PoolInner<E>>,
}

impl<E: ReaderQueryExecutor> Clone for WeakReaderPool<E> {
    fn clone(&self) -> Self {
        Self {
            inner: self.inner.clone(),
        }
    }
}

impl<E: ReaderQueryExecutor> WeakReaderPool<E> {
    pub(crate) fn upgrade(&self) -> Option<ReaderPool<E>> {
        self.inner.upgrade().map(|inner| ReaderPool { inner })
    }
}

impl<E: ReaderQueryExecutor> Clone for ReaderPool<E> {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}

impl<E: ReaderQueryExecutor> ReaderPool<E> {
    pub fn start(
        locator: ExistingReaderLocator,
        budget: ReaderBudgetV1,
        executor: E,
    ) -> Result<Self, ReaderStartError> {
        Self::start_with_checkpoint_control(
            locator,
            budget,
            executor,
            None,
            ReaderCheckpointBlockers::default(),
        )
    }

    pub(crate) fn start_with_checkpoint_pressure(
        locator: ExistingReaderLocator,
        budget: ReaderBudgetV1,
        executor: E,
        checkpoint_pressure: Option<watch::Receiver<CheckpointPressure>>,
    ) -> Result<Self, ReaderStartError> {
        Self::start_with_checkpoint_control(
            locator,
            budget,
            executor,
            checkpoint_pressure,
            ReaderCheckpointBlockers::default(),
        )
    }

    pub(crate) fn start_with_checkpoint_control(
        locator: ExistingReaderLocator,
        budget: ReaderBudgetV1,
        executor: E,
        checkpoint_pressure: Option<watch::Receiver<CheckpointPressure>>,
        checkpoint_blockers: ReaderCheckpointBlockers,
    ) -> Result<Self, ReaderStartError> {
        budget
            .validate()
            .map_err(ReaderStartError::InvalidReaderBudget)?;
        let inner = Arc::new(PoolInner {
            binding: locator.binding().clone(),
            locator,
            idle_burst_retire: Duration::from_millis(budget.idle_burst_retire_ms),
            budget,
            executor,
            checkpoint_pressure,
            checkpoint_blockers,
            state: Mutex::new(PoolState {
                lifecycle: ReaderPoolState::Ready,
                health_admission_open: true,
                next_id: 1,
                opening_general: 0,
                opening_health: 0,
                records: BTreeMap::new(),
                general: VecDeque::new(),
                health: VecDeque::new(),
                leased_general: 0,
                leased_health: 0,
                limbo_general: 0,
                limbo_health: 0,
                waiting_general: 0,
                waiting_health: 0,
                snapshot_admissions: 0,
                lost: false,
            }),
            capacity_changed: Condvar::new(),
            admission: Arc::new(ReaderAdmissionRecorder::default()),
            #[cfg(test)]
            after_spawn: Mutex::new(None),
            #[cfg(test)]
            before_shutdown_claim: Mutex::new(None),
        });
        let pool = Self { inner };
        for _ in 0..pool.inner.budget.min_per_hot_shard {
            pool.add_idle_worker(ReaderLane::General)?;
        }
        pool.add_idle_worker(ReaderLane::ReservedHealth)?;
        Ok(pool)
    }

    pub fn binding(&self) -> &StoreRuntimeBindingV1 {
        &self.inner.binding
    }

    pub(crate) fn verified_locator(&self) -> &tracedecay_store::VerifiedStoreLocatorV1 {
        self.inner.locator.verified_locator()
    }

    pub(crate) fn path(&self) -> &std::path::Path {
        self.inner.locator.path()
    }

    pub(crate) fn opened_file_identity(&self) -> Option<u64> {
        self.inner.locator.expected_file_identity()
    }

    pub(crate) fn downgrade(&self) -> WeakReaderPool<E> {
        WeakReaderPool {
            inner: Arc::downgrade(&self.inner),
        }
    }

    /// Run one exact-SQL query under the caller's declared priority.
    ///
    /// The priority is the caller's, not a pool default: a bulk sweep that
    /// declares `Background` admits against the unreserved slice of the
    /// general lane and cannot displace interactive reads.
    pub(crate) fn execute_exact_sql_query(
        &self,
        statement: ExactSqlStatement,
        priority: OperationPriorityV1,
        max_wait: Duration,
    ) -> Result<ExactSqlRows, ExactSqlError> {
        let mut lease = self
            .acquire_lane(LaneAdmission::for_priority(priority), max_wait, || None)
            .map_err(map_reader_acquire_error)?;
        lease.execute_exact_sql_query(statement)
    }

    pub(crate) fn begin_exact_sql_snapshot(
        &self,
        priority: OperationPriorityV1,
        max_wait: Duration,
        lifetime: Duration,
    ) -> Result<ExactSqlReadSnapshot, ExactSqlError> {
        let mut lease = self
            .acquire_lane(LaneAdmission::for_priority(priority), max_wait, || None)
            .map_err(map_reader_acquire_error)?;
        lease.begin_exact_sql_snapshot(lifetime)?;
        self.record_snapshot_admission();
        Ok(ExactSqlReadSnapshot::new(move |statement, budget| {
            lease.execute_active_exact_sql_query(statement, budget)
        }))
    }

    pub(crate) fn begin_exact_sql_health_snapshot(
        &self,
        max_wait: Duration,
    ) -> Result<ExactSqlReadSnapshot, ExactSqlError> {
        let mut lease = self
            .acquire_lane(
                LaneAdmission::interactive(ReaderLane::ReservedHealth),
                max_wait,
                || None,
            )
            .map_err(map_reader_acquire_error)?;
        lease.retire_after_snapshot();
        lease.begin_exact_sql_snapshot(super::READ_SNAPSHOT_LIFETIME)?;
        self.record_snapshot_admission();
        Ok(ExactSqlReadSnapshot::new(move |statement, budget| {
            lease.execute_active_exact_sql_query(statement, budget)
        }))
    }

    pub fn read_store_size<F>(
        &self,
        max_wait: Duration,
        interrupted: F,
    ) -> Result<worker::StoreSizeTelemetrySample, ReaderAcquireError>
    where
        F: FnMut() -> Option<UnavailableReasonV1>,
    {
        let mut lease = self.acquire_lane(
            LaneAdmission::interactive(ReaderLane::ReservedHealth),
            max_wait,
            interrupted,
        )?;
        // `max_wait` bounds the lane acquisition above and, separately, the
        // worker reply below, so one call blocks at most twice that budget.
        lease.read_store_size(max_wait)
    }

    /// The census reads every page of the store, so it runs as background
    /// work on the general lane: holding the single reserved health reader
    /// for a multi-gigabyte walk would leave health reads unanswerable.
    pub fn read_table_sizes<F>(
        &self,
        max_wait: Duration,
        interrupted: F,
    ) -> Result<Vec<worker::TableSizeTelemetrySample>, ReaderAcquireError>
    where
        F: FnMut() -> Option<UnavailableReasonV1>,
    {
        let mut lease = self.acquire_lane(
            LaneAdmission::for_priority(OperationPriorityV1::Background),
            max_wait,
            interrupted,
        )?;
        // `max_wait` bounds the lane acquisition above and, separately, the
        // worker reply below, so one call blocks at most twice that budget.
        lease.read_table_sizes(max_wait)
    }

    /// Releases page cache on every live reader worker this pool owns.
    ///
    /// Each worker connection keeps its own SQLite cache. Dispatching
    /// `PRAGMA shrink_memory` through the writer actor would shrink the
    /// wrong connection (or fail when no writer is attached).
    pub(crate) fn release_connection_memory(&self) -> Result<MemoryReleaseOutcome, ExactSqlError> {
        let (lifecycle, clients) = {
            let state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            (
                state.lifecycle,
                state
                    .records
                    .values()
                    .map(|record| record.client.clone())
                    .collect::<Vec<_>>(),
            )
        };
        if lifecycle == ReaderPoolState::Draining {
            return Ok(MemoryReleaseOutcome::NoOp {
                reason: MemoryReleaseNoOpReason::ReaderPoolDraining,
            });
        }
        if clients.is_empty() {
            return Ok(MemoryReleaseOutcome::NoOp {
                reason: MemoryReleaseNoOpReason::NoLiveConnections,
            });
        }
        let total = clients.len();
        aggregate_worker_memory_releases(
            clients.iter().map(|client| client.release_memory()),
            total,
        )
    }

    pub fn snapshot(&self) -> ReaderPoolSnapshot {
        let state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        ReaderPoolSnapshot {
            state: state.lifecycle,
            general_workers: state.workers(ReaderLane::General),
            available_general: state.general.len() as u16,
            health_workers: state.workers(ReaderLane::ReservedHealth),
            available_health: state.health.len() as u16,
            leased_general: state.leased_general,
            leased_health: state.leased_health,
            limbo_general: state.limbo_general,
            limbo_health: state.limbo_health,
            waiting_general: state.waiting_general,
            waiting_health: state.waiting_health,
            snapshot_admissions: state.snapshot_admissions,
        }
    }

    pub fn telemetry_snapshot(&self) -> ReaderAdmissionSnapshot {
        self.inner.admission.snapshot()
    }

    fn record_snapshot_admission(&self) {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.snapshot_admissions = state.snapshot_admissions.saturating_add(1);
    }

    /// Stop general admission and wake every waiter. Already-leased workers
    /// continue until their RAII lease ends. The independently-accounted
    /// health lane remains available for drain/health policy checks.
    pub fn begin_drain(&self) {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.lifecycle == ReaderPoolState::Ready {
            state.lifecycle = ReaderPoolState::Draining;
            drop(state);
            self.inner.capacity_changed.notify_all();
        }
    }

    /// Stop all reader admission for final attachment shutdown.
    ///
    /// Unlike `begin_drain`, this also fences the reserved health lane. The
    /// health lane remains available during ordinary maintenance drains, but
    /// retaining it during physical eviction would allow new work to race the
    /// final close.
    pub(crate) fn begin_shutdown_drain(&self) {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.lifecycle = ReaderPoolState::Draining;
        state.health_admission_open = false;
        drop(state);
        self.inner.capacity_changed.notify_all();
    }

    /// Fences admission and tells every worker to interrupt its statement
    /// and exit. The shared inode pin must outlive every SQLite connection:
    /// closing it here could release process-wide POSIX locks while another
    /// worker is still shutting down. Never waits, so a pool task may call it.
    pub(crate) fn close_for_lost_file(&self) {
        // Draining and `lost` flip under one lock, so a waiter the wake below
        // releases never sees the pool draining without the file being lost.
        let clients: Vec<_> = {
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.lifecycle = ReaderPoolState::Draining;
            state.health_admission_open = false;
            state.lost = true;
            state
                .records
                .values()
                .map(|record| record.client.clone())
                .collect()
        };
        self.inner.capacity_changed.notify_all();
        for client in clients {
            client.shutdown();
        }
    }

    /// Test-only: run `hook` once, between the next growing acquire's worker
    /// spawn and its registration.
    #[cfg(test)]
    pub(crate) fn run_once_after_spawn(&self, hook: impl FnOnce() + Send + 'static) {
        *self
            .inner
            .after_spawn
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Box::new(hook));
    }

    /// Whether every worker has exited, so no connection to the file is open.
    /// Meaningful after [`Self::close_for_lost_file`], which stops new workers.
    pub(crate) fn workers_exited(&self) -> bool {
        let state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.opening_general == 0
            && state.opening_health == 0
            && state.records.values().all(|record| {
                record
                    .join
                    .as_ref()
                    .is_none_or(crate::storage_pool::PoolTask::is_finished)
            })
    }

    pub(crate) fn is_quiescent(&self) -> bool {
        let state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.opening_general == 0
            && state.opening_health == 0
            && state.leased_general == 0
            && state.leased_health == 0
            // A worker still finishing a deferred snapshot end is in flight
            // even though nothing holds its lease. Dropping the pool now would
            // join a worker mid-rollback with no bound.
            && state.limbo_general == 0
            && state.limbo_health == 0
            && Arc::strong_count(&self.inner) == 1
    }

    /// Test-only: block until a general-lane acquisition is counted as a
    /// waiter.
    ///
    /// Arming a waiter notifies `capacity_changed`, so this observes the
    /// event directly instead of polling `snapshot`.
    #[cfg(test)]
    pub(crate) fn wait_until_waiting_general(&self) {
        let state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        drop(
            self.inner
                .capacity_changed
                .wait_while(state, |state| state.waiting_general == 0)
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
    }

    /// Test-only: block until the pool is quiescent.
    ///
    /// Every lane-state transition that feeds quiescence (lease returns,
    /// opens, limbo resolution) notifies `capacity_changed`, so the wait is
    /// event-driven. The one exception is the final strong-count handoff:
    /// the deferred-return task drops its pool reference immediately after
    /// its notification, and that drop has no event, so the tail of this wait
    /// yields across a window of a few instructions.
    ///
    /// There is no bound: a deferred return always resolves its limbo, and a
    /// host under load can stall that task for tens of seconds.
    #[cfg(test)]
    pub(crate) fn wait_until_quiescent(&self) {
        fn lanes_busy(state: &PoolState) -> bool {
            state.opening_general != 0
                || state.opening_health != 0
                || state.leased_general != 0
                || state.leased_health != 0
                || state.limbo_general != 0
                || state.limbo_health != 0
        }
        loop {
            let state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let state = self
                .inner
                .capacity_changed
                .wait_while(state, |state| lanes_busy(state))
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            drop(state);
            if Arc::strong_count(&self.inner) == 1 {
                return;
            }
            std::thread::yield_now();
        }
    }

    /// Acquire within a caller-selected bound on the time spent waiting for
    /// capacity, counted from when the lane is first found blocked. The
    /// caller-owned probe remains the sole cancellation/deadline authority and
    /// is checked before every capacity decision and bounded condvar wait.
    pub fn acquire(
        &self,
        request: &RuntimeReadRequestV1,
        probe: &dyn RuntimeRequestProbeV1,
        max_wait: Duration,
    ) -> Result<ReaderLease<E>, ReaderAcquireError> {
        request
            .validate()
            .map_err(ReaderAcquireError::InvalidRequest)?;
        if request.binding() != &self.inner.binding {
            return Err(ReaderAcquireError::BindingMismatch);
        }
        validate_probe(request, probe)?;
        let admission = LaneAdmission::for_priority(request.priority());
        self.acquire_lane(admission, max_wait, || interruption(probe))
    }

    /// How many concurrent leases this acquisition may hold in its lane.
    ///
    /// A background acquisition stops short of `max_per_hot_shard` so the
    /// remainder stays reachable by interactive reads. The reservation never
    /// shrinks background below one worker: with the smallest legal budget
    /// (`max_per_hot_shard == 2`) maintenance would otherwise never admit.
    fn lease_ceiling(&self, admission: LaneAdmission) -> u16 {
        match admission.lane {
            ReaderLane::ReservedHealth => 1,
            ReaderLane::General if admission.background => self
                .inner
                .budget
                .max_per_hot_shard
                .saturating_sub(FOREGROUND_RESERVED_GENERAL_WORKERS)
                .max(1),
            ReaderLane::General => self.inner.budget.max_per_hot_shard,
        }
    }

    /// Give a direct dispatch one bounded poll quantum to absorb a transient
    /// lease handoff instead of reporting saturation immediately.
    pub(crate) fn acquire_for_dispatch(
        &self,
        request: &RuntimeReadRequestV1,
        probe: &dyn RuntimeRequestProbeV1,
    ) -> Result<ReaderLease<E>, ReaderAcquireError> {
        self.acquire(request, probe, ACQUISITION_POLL_QUANTUM)
    }

    #[tracing::instrument(
        name = "rusqlite_runtime.reader.acquire_lane",
        level = "trace",
        skip_all
    )]
    fn acquire_lane<F>(
        &self,
        admission: LaneAdmission,
        max_wait: Duration,
        mut interrupted: F,
    ) -> Result<ReaderLease<E>, ReaderAcquireError>
    where
        F: FnMut() -> Option<UnavailableReasonV1>,
    {
        if crate::storage_pool::on_pool() {
            return Err(ReaderAcquireError::Worker(
                worker::ReaderWorkerError::WorkerClosed,
            ));
        }
        let lane = admission.lane;
        let lease_ceiling = self.lease_ceiling(admission);
        let mut waiting = WaitingGuard::new(&self.inner, lane);
        let started = Instant::now();
        // `max_wait` bounds the time spent waiting for capacity, so it starts
        // when the lane is first found blocked. Measured from entry, a
        // scheduler stall before the first capacity check would spend the
        // whole bound and report saturation without ever waiting for a release.
        let mut blocked_since: Option<Instant> = None;
        // Retiring burst workers walks and rebuilds the idle deque under the
        // state lock; it only has anything to do when the idle set has actually
        // changed. Run it on entry and after a notified wake, never on every
        // bounded poll tick, a timed-out wait leaves the idle set untouched, so
        // repeating the scan each 5ms merely adds lock traffic to the hot path.
        let mut retire_pending = true;

        loop {
            if let Some(reason) = interrupted() {
                self.inner.admission.interrupted();
                return Err(ReaderAcquireError::Interrupted { reason });
            }
            if std::mem::take(&mut retire_pending) {
                self.retire_idle_at(Instant::now());
            }
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.lifecycle == ReaderPoolState::Draining
                && (lane == ReaderLane::General || !state.health_admission_open)
            {
                let reason = state.draining_reason();
                drop(state);
                self.inner.admission.interrupted();
                return Err(ReaderAcquireError::Interrupted { reason });
            }
            if lane == ReaderLane::General
                && self
                    .inner
                    .checkpoint_pressure
                    .as_ref()
                    .is_some_and(|pressure| {
                        matches!(&*pressure.borrow(), CheckpointPressure::BlockGeneral { .. })
                    })
            {
                let blocked = blocked_since.get_or_insert_with(Instant::now).elapsed();
                if blocked >= max_wait {
                    self.inner
                        .admission
                        .saturated(started.elapsed(), waiting.was_counted());
                    return Err(ReaderAcquireError::Saturated {
                        scope: SaturationScopeV1::ReaderPool,
                    });
                }
                let wait = (max_wait - blocked).min(ACQUISITION_POLL_QUANTUM);
                waiting.arm(&mut state);
                let (_state, wait_result) = self
                    .inner
                    .capacity_changed
                    .wait_timeout(state, wait)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                retire_pending = !wait_result.timed_out();
                continue;
            }
            // Foreground reservation. A background acquisition holding fewer
            // than `lease_ceiling` leases may take or grow a worker; at the
            // ceiling it waits here instead, leaving the rest of the lane,
            // both idle workers and unspawned headroom, for interactive
            // reads. Foreground acquisitions see the whole lane.
            let leased = match lane {
                ReaderLane::General => state.leased_general,
                ReaderLane::ReservedHealth => state.leased_health,
            };
            // A worker being opened already owns its future lease. Counting
            // only checked-out workers lets simultaneous background opens
            // consume the foreground reservation before any open completes.
            if leased.saturating_add(state.opening(lane)) < lease_ceiling {
                if let Some(worker) = state.available(lane).pop_back() {
                    match lane {
                        ReaderLane::General => state.leased_general += 1,
                        ReaderLane::ReservedHealth => state.leased_health += 1,
                    }
                    drop(state);
                    self.inner
                        .admission
                        .acquired(started.elapsed(), waiting.was_counted());
                    return Ok(ReaderLease::checkout(Arc::clone(&self.inner), lane, worker));
                }
                // The reserved-health lane must be able to grow too. Its single
                // worker is otherwise only ever spawned in `start`, and a
                // transient snapshot-end failure retires it permanently: from
                // then on every health acquisition spins to `max_wait` and
                // reports Saturated for the life of the attachment, while
                // `snapshot()` still says Ready.
                let lane_capacity = match lane {
                    ReaderLane::General => self.inner.budget.max_per_hot_shard,
                    ReaderLane::ReservedHealth => 1,
                };
                if state
                    .serviceable_workers(lane)
                    .saturating_add(state.opening(lane))
                    < lane_capacity
                {
                    *state.opening_mut(lane) += 1;
                    drop(state);
                    let spawned = worker::spawn(
                        self.inner.locator.clone(),
                        self.inner.executor.clone(),
                        Arc::clone(&self.inner.admission),
                    )
                    .and_then(|spawned| self.validate_worker_identity(spawned));
                    #[cfg(test)]
                    if let Some(pause) = self
                        .inner
                        .after_spawn
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .take()
                    {
                        pause();
                    }
                    let mut state = self
                        .inner
                        .state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    *state.opening_mut(lane) -= 1;
                    let spawned = spawned.map_err(ReaderAcquireError::WorkerStart)?;
                    let id = state.next_id;
                    state.next_id += 1;
                    let client = spawned.client.clone();
                    state.records.insert(
                        id,
                        WorkerRecord {
                            client: spawned.client,
                            join: Some(spawned.join),
                            lane,
                        },
                    );
                    if state.lifecycle == ReaderPoolState::Draining {
                        // The lost-file sweep ran before this worker existed.
                        if state.lost {
                            client.shutdown();
                        }
                        let reason = state.draining_reason();
                        state.available(lane).push_back(AvailableWorker {
                            id,
                            client,
                            idle_since: Instant::now(),
                        });
                        drop(state);
                        self.inner.capacity_changed.notify_all();
                        self.inner.admission.interrupted();
                        return Err(ReaderAcquireError::Interrupted { reason });
                    }
                    *state.leased_mut(lane) += 1;
                    drop(state);
                    self.inner
                        .admission
                        .acquired(started.elapsed(), waiting.was_counted());
                    return Ok(ReaderLease::checkout(
                        Arc::clone(&self.inner),
                        lane,
                        AvailableWorker {
                            id,
                            client,
                            idle_since: Instant::now(),
                        },
                    ));
                }
            }
            let blocked = blocked_since.get_or_insert_with(Instant::now).elapsed();
            if blocked >= max_wait {
                self.inner
                    .admission
                    .saturated(started.elapsed(), waiting.was_counted());
                return Err(ReaderAcquireError::Saturated {
                    scope: SaturationScopeV1::ReaderPool,
                });
            }
            let wait = (max_wait - blocked).min(ACQUISITION_POLL_QUANTUM);
            waiting.arm(&mut state);
            let (_state, wait_result) = self
                .inner
                .capacity_changed
                .wait_timeout(state, wait)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            retire_pending = !wait_result.timed_out();
        }
    }

    /// Opportunistically retire burst workers. This method performs no sleep;
    /// tests and maintenance callers can supply a deterministic monotonic time.
    pub fn retire_idle_at(&self, now: Instant) -> usize {
        let mut retired = Vec::new();
        {
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut active = state.workers(ReaderLane::General);
            let minimum = self.inner.budget.min_per_hot_shard;
            let retire_after = self.inner.idle_burst_retire;
            let mut kept = VecDeque::new();
            while let Some(worker) = state.general.pop_front() {
                let idle = now
                    .checked_duration_since(worker.idle_since)
                    .unwrap_or_default();
                if active > minimum && idle >= retire_after {
                    active -= 1;
                    if let Some(record) = state.records.remove(&worker.id) {
                        retired.push(record);
                    }
                } else {
                    kept.push_back(worker);
                }
            }
            state.general = kept;
        }
        for record in &retired {
            record.client.shutdown();
        }
        for record in &mut retired {
            join_worker(record);
        }
        retired.len()
    }

    fn add_idle_worker(&self, lane: ReaderLane) -> Result<(), ReaderStartError> {
        let spawned = worker::spawn(
            self.inner.locator.clone(),
            self.inner.executor.clone(),
            Arc::clone(&self.inner.admission),
        )
        .and_then(|spawned| self.validate_worker_identity(spawned))?;
        let now = Instant::now();
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let id = state.next_id;
        state.next_id += 1;
        let client = spawned.client.clone();
        state.records.insert(
            id,
            WorkerRecord {
                client: spawned.client,
                join: Some(spawned.join),
                lane,
            },
        );
        state.available(lane).push_back(AvailableWorker {
            id,
            client,
            idle_since: now,
        });
        Ok(())
    }

    fn validate_worker_identity(
        &self,
        spawned: worker::SpawnedWorker,
    ) -> Result<worker::SpawnedWorker, ReaderStartError> {
        let Some(expected) = self.opened_file_identity() else {
            return Ok(spawned);
        };
        if spawned.opened_file_identity == expected {
            return Ok(spawned);
        }
        let actual = spawned.opened_file_identity;
        spawned.client.shutdown();
        let _ = spawned.join.join();
        Err(ReaderStartError::OpenedDatabaseIdentityMismatch { expected, actual })
    }
}

/// Folds per-worker release results into one truthful pool outcome.
///
/// A worker fault, the pragma itself reporting a SQLite error, propagates
/// as `Err` carrying the partial-release count, so the caller's degraded log
/// fires instead of the failure vanishing into a "pool closed" no-op. Workers
/// that were skipped (terminated, or busy inside a retained snapshot) are not
/// failures: the release reports only the connections it actually shrank.
fn aggregate_worker_memory_releases(
    results: impl Iterator<Item = Result<worker::WorkerMemoryRelease, worker::ReaderWorkerError>>,
    total: usize,
) -> Result<MemoryReleaseOutcome, ExactSqlError> {
    let mut released = 0usize;
    let mut snapshot_busy = 0usize;
    for result in results {
        match result {
            Ok(worker::WorkerMemoryRelease::Released) => released += 1,
            Ok(worker::WorkerMemoryRelease::SnapshotBusy) => snapshot_busy += 1,
            Ok(worker::WorkerMemoryRelease::Closed) => {}
            Err(error) => {
                return Err(ExactSqlError::Sqlite {
                    operation: "release reader connection memory",
                    code: None,
                    extended_code: None,
                    message: format!(
                        "released {released} of {total} reader connections before a worker \
                         release failed: {error}"
                    ),
                });
            }
        }
    }
    if released > 0 {
        return Ok(MemoryReleaseOutcome::Released {
            reader_connections: released,
            writer: false,
        });
    }
    if snapshot_busy > 0 {
        return Ok(MemoryReleaseOutcome::NoOp {
            reason: MemoryReleaseNoOpReason::ReaderConnectionsBusy,
        });
    }
    Ok(MemoryReleaseOutcome::NoOp {
        reason: MemoryReleaseNoOpReason::NoLiveConnections,
    })
}

#[cfg(test)]
mod memory_release_tests {
    use tracedecay_store::StorageRuntimeErrorV1;

    use super::worker::{ReaderWorkerError, WorkerMemoryRelease};
    use super::{
        ExactSqlError, MemoryReleaseNoOpReason, MemoryReleaseOutcome,
        aggregate_worker_memory_releases,
    };

    fn storage_failure() -> ReaderWorkerError {
        ReaderWorkerError::Storage(StorageRuntimeErrorV1::Infrastructure {
            operation: "release reader connection memory: disk I/O error".to_owned(),
        })
    }

    #[test]
    fn worker_release_failure_propagates_with_partial_count() {
        let error = aggregate_worker_memory_releases(
            [
                Ok(WorkerMemoryRelease::Released),
                Err(storage_failure()),
                Ok(WorkerMemoryRelease::Released),
            ]
            .into_iter(),
            3,
        )
        .expect_err("a worker storage fault must never fold into a no-op");
        match error {
            ExactSqlError::Sqlite {
                operation, message, ..
            } => {
                assert_eq!(operation, "release reader connection memory");
                assert!(
                    message.contains("released 1 of 3"),
                    "partial release must be reported truthfully, got {message}"
                );
                assert!(
                    message.contains("disk I/O error"),
                    "the underlying SQLite fault must survive, got {message}"
                );
            }
            other => panic!("expected a typed SQLite error, got {other:?}"),
        }
    }

    #[test]
    fn skipped_workers_are_not_counted_as_released() {
        let outcome = aggregate_worker_memory_releases(
            [
                Ok(WorkerMemoryRelease::Released),
                Ok(WorkerMemoryRelease::Closed),
                Ok(WorkerMemoryRelease::SnapshotBusy),
            ]
            .into_iter(),
            3,
        )
        .expect("skips are not failures");
        assert_eq!(
            outcome,
            MemoryReleaseOutcome::Released {
                reader_connections: 1,
                writer: false,
            }
        );
    }

    #[test]
    fn all_busy_workers_report_a_busy_noop_not_no_connections() {
        let outcome = aggregate_worker_memory_releases(
            [
                Ok(WorkerMemoryRelease::SnapshotBusy),
                Ok(WorkerMemoryRelease::SnapshotBusy),
            ]
            .into_iter(),
            2,
        )
        .expect("busy workers are a typed no-op");
        assert_eq!(
            outcome,
            MemoryReleaseOutcome::NoOp {
                reason: MemoryReleaseNoOpReason::ReaderConnectionsBusy,
            }
        );
    }

    #[test]
    fn all_closed_workers_report_no_live_connections() {
        let outcome = aggregate_worker_memory_releases(
            [
                Ok(WorkerMemoryRelease::Closed),
                Ok(WorkerMemoryRelease::Closed),
            ]
            .into_iter(),
            2,
        )
        .expect("terminated workers have nothing to release");
        assert_eq!(
            outcome,
            MemoryReleaseOutcome::NoOp {
                reason: MemoryReleaseNoOpReason::NoLiveConnections,
            }
        );
    }
}
