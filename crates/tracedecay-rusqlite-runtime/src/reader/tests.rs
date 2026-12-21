use std::{
    path::PathBuf,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicU8, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use rusqlite::{Connection, Transaction};
use tracedecay_store::{
    AdmissionConfigV1, LocatorDigest, OperationPriorityV1, RuntimeCancellationIdentityV1,
    RuntimeDeadlineV1, RuntimeInterruptionV1, RuntimeReadCoverageV1, RuntimeReadOutcomeV1,
    RuntimeReadRequestV1, RuntimeReadResultV1, RuntimeRequestProbeV1, StorageRuntimeErrorV1,
    StoreRuntimeBindingV1, VerifiedStoreLocatorV1,
};

use super::pool::FOREGROUND_RESERVED_GENERAL_WORKERS;
use super::*;
use crate::checkpoint::CheckpointBlockerSource;
#[cfg(unix)]
use crate::connection::OpenedDatabaseFile;
use crate::exact_sql::MemoryReleaseOutcome;

#[derive(Clone)]
pub(super) struct CountExecutor;

impl ReaderQueryExecutor for CountExecutor {
    fn execute_read(
        &mut self,
        snapshot: &Transaction<'_>,
        _request: &RuntimeReadRequestV1,
    ) -> Result<RuntimeReadOutcomeV1, StorageRuntimeErrorV1> {
        let count: i64 = snapshot
            .query_row("SELECT count(*) FROM markers", [], |row| row.get(0))
            .map_err(|error| StorageRuntimeErrorV1::Infrastructure {
                operation: format!("count markers: {error}"),
            })?;
        RuntimeReadOutcomeV1::new(
            Some(RuntimeReadResultV1::GraphQuickCheck {
                healthy: count == 1,
            }),
            RuntimeReadCoverageV1::Latest { observed: None },
        )
        .map_err(|error| StorageRuntimeErrorV1::Infrastructure {
            operation: format!("build test read: {error}"),
        })
    }
}

/// A one-way latch threads synchronize on without polling: `set` flips it
/// under the lock and notifies, `wait` parks on the condvar until the gate is
/// set or the bound lapses.
#[derive(Clone, Default)]
pub(super) struct Gate {
    state: Arc<(Mutex<bool>, Condvar)>,
}

impl Gate {
    pub(super) fn set(&self) {
        let (set, changed) = &*self.state;
        *set.lock().unwrap() = true;
        changed.notify_all();
    }

    /// Returns whether the gate was set within the bound.
    pub(super) fn wait(&self, bound: Duration) -> bool {
        let (set, changed) = &*self.state;
        let (set, _) = changed
            .wait_timeout_while(set.lock().unwrap(), bound, |set| !*set)
            .unwrap();
        *set
    }
}

/// An executor that parks inside the read until the test releases it, so a
/// test can assert ordering against a worker that is provably still running
/// instead of racing a wall-clock bound.
#[derive(Clone, Default)]
pub(super) struct GateExecutor {
    pub(super) entered: Gate,
    pub(super) release: Gate,
    finished: Arc<AtomicU8>,
}

impl ReaderQueryExecutor for GateExecutor {
    fn execute_read(
        &mut self,
        snapshot: &Transaction<'_>,
        request: &RuntimeReadRequestV1,
    ) -> Result<RuntimeReadOutcomeV1, StorageRuntimeErrorV1> {
        self.entered.set();
        // The bound is a harness guard, not a timing assumption: every test
        // opens the gate, directly or through its watchdog.
        self.release.wait(Duration::from_secs(60));
        let outcome = CountExecutor.execute_read(snapshot, request);
        self.finished.store(1, Ordering::SeqCst);
        outcome
    }
}

pub(super) struct TestStore {
    _directory: tempfile::TempDir,
    path: PathBuf,
    pub(super) binding: StoreRuntimeBindingV1,
}

impl TestStore {
    pub(super) fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("reader.db");
        let connection = Connection::open(&path).unwrap();
        connection
            .pragma_update(None, "journal_mode", "WAL")
            .unwrap();
        connection
            .execute_batch("CREATE TABLE markers(value INTEGER NOT NULL);")
            .unwrap();
        let binding = serde_json::from_value(serde_json::json!({
            "shard_id": {
                "brain_id": "brain.reader",
                "profile_id": "profile.reader",
                "scope": { "kind": "project", "project_id": "project.reader" }
            },
            "incarnation": 1,
            "authority_epoch": 7
        }))
        .unwrap();
        Self {
            _directory: directory,
            path,
            binding,
        }
    }

    pub(super) fn locator(&self) -> ExistingReaderLocator {
        self.locator_at(self.path.clone())
    }

    fn locator_at(&self, path: PathBuf) -> ExistingReaderLocator {
        let locator = VerifiedStoreLocatorV1::new(
            self.binding.shard_id.clone(),
            self.binding.incarnation,
            LocatorDigest::new(format!("sha256:{}", "d".repeat(64))).unwrap(),
        );
        ExistingReaderLocator::new(self.binding.clone(), locator, path).unwrap()
    }
}

pub(super) struct Probe {
    cancellation: RuntimeCancellationIdentityV1,
    deadline: RuntimeDeadlineV1,
    interruption: Arc<AtomicU8>,
}

impl Probe {
    pub(super) fn for_request(request: &RuntimeReadRequestV1) -> Self {
        Self {
            cancellation: request.control().cancellation.clone(),
            deadline: request.control().deadline.clone(),
            interruption: Arc::new(AtomicU8::new(0)),
        }
    }

    fn cancel(&self) {
        self.interruption.store(1, Ordering::SeqCst);
    }
}

impl RuntimeRequestProbeV1 for Probe {
    fn cancellation_identity(&self) -> &RuntimeCancellationIdentityV1 {
        &self.cancellation
    }
    fn deadline_identity(&self) -> &RuntimeDeadlineV1 {
        &self.deadline
    }
    fn interruption(&self) -> Option<RuntimeInterruptionV1> {
        match self.interruption.load(Ordering::SeqCst) {
            0 => None,
            1 => Some(RuntimeInterruptionV1::Cancelled),
            _ => Some(RuntimeInterruptionV1::DeadlineExceeded),
        }
    }

    fn try_begin_commit(&self) -> bool {
        false
    }
}

enum SecondPollAction {
    Cancel,
    Release(ReaderLease<CountExecutor>),
}

struct SecondPollProbe {
    base: Probe,
    polls: AtomicU8,
    action: Mutex<Option<SecondPollAction>>,
}

impl SecondPollProbe {
    fn cancelling(request: &RuntimeReadRequestV1) -> Self {
        Self {
            base: Probe::for_request(request),
            polls: AtomicU8::new(0),
            action: Mutex::new(Some(SecondPollAction::Cancel)),
        }
    }

    fn releasing(request: &RuntimeReadRequestV1, lease: ReaderLease<CountExecutor>) -> Self {
        Self {
            base: Probe::for_request(request),
            polls: AtomicU8::new(0),
            action: Mutex::new(Some(SecondPollAction::Release(lease))),
        }
    }
}

impl RuntimeRequestProbeV1 for SecondPollProbe {
    fn cancellation_identity(&self) -> &RuntimeCancellationIdentityV1 {
        self.base.cancellation_identity()
    }

    fn deadline_identity(&self) -> &RuntimeDeadlineV1 {
        self.base.deadline_identity()
    }

    fn interruption(&self) -> Option<RuntimeInterruptionV1> {
        if self.polls.fetch_add(1, Ordering::SeqCst) > 0 {
            match self.action.lock().unwrap().take() {
                Some(SecondPollAction::Cancel) => self.base.cancel(),
                Some(SecondPollAction::Release(lease)) => drop(lease),
                None => {}
            }
        }
        self.base.interruption()
    }

    fn try_begin_commit(&self) -> bool {
        false
    }
}

pub(super) fn request(
    binding: &StoreRuntimeBindingV1,
    priority: OperationPriorityV1,
) -> RuntimeReadRequestV1 {
    let priority = match priority {
        OperationPriorityV1::Health => "health",
        OperationPriorityV1::Foreground => "foreground",
        OperationPriorityV1::Background => "background",
    };
    serde_json::from_value(serde_json::json!({
        "binding": binding,
        "consistency": { "kind": "latest_available" },
        "operation": { "kind": "graph_quick_check" },
        "priority": priority,
        "admission_bytes": 64,
        "control": {
            "requested_at": 1,
            "deadline": { "deadline_id": "deadline.reader" },
            "cancellation": { "cancellation_id": "cancellation.reader", "generation": 1 }
        }
    }))
    .unwrap()
}

fn healthy(outcome: &RuntimeReadOutcomeV1) -> bool {
    matches!(
        outcome.value(),
        Some(RuntimeReadResultV1::GraphQuickCheck { healthy: true })
    )
}

pub(super) fn two_reader_budget() -> tracedecay_store::ReaderBudgetV1 {
    let mut budget = AdmissionConfigV1::default().readers;
    budget.min_per_hot_shard = 2;
    budget.max_per_hot_shard = 2;
    budget
}

#[test]
fn reader_startup_recovers_a_retained_wal_before_reporting_ready() {
    let store = TestStore::new();
    let writer = crate::connection::open(&store.path, crate::connection::ConnectionMode::Writer)
        .expect("open policy writer");
    writer
        .execute("INSERT INTO markers VALUES (1)", [])
        .expect("write retained WAL frame");
    drop(writer);
    let mut shm = store.path.as_os_str().to_os_string();
    shm.push("-shm");
    let shm = PathBuf::from(shm);
    std::fs::remove_file(&shm).expect("remove stale WAL index");

    let _pool = ReaderPool::start(
        store.locator(),
        AdmissionConfigV1::default().readers,
        CountExecutor,
    )
    .expect("start readers over retained WAL");

    assert!(
        shm.exists(),
        "ready readers must have completed the first WAL-backed schema read"
    );
}

#[test]
fn reader_startup_defers_schema_parsing_to_the_first_read() {
    let store = TestStore::new();
    // A schema entry SQLite cannot parse makes every schema load fail, so it
    // shows exactly when a reader parses the schema.
    Connection::open(&store.path)
        .unwrap()
        .execute_batch(
            "PRAGMA writable_schema = ON;
             UPDATE sqlite_schema SET sql = 'CREATE TABLE markers(' WHERE name = 'markers';",
        )
        .unwrap();

    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor)
        .expect("starting a reader must not parse the schema");

    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    let mut lease = pool
        .acquire(&read, &probe, Duration::from_millis(20))
        .unwrap();
    let error = lease
        .begin_snapshot()
        .unwrap()
        .execute(read.clone(), &probe)
        .expect_err("the first read parses the schema");
    let error = format!("{error:?}");
    assert!(error.contains("malformed database schema"), "{error}");
}

#[cfg(unix)]
#[test]
fn pinned_reader_accepts_an_equivalent_hard_link_spelling() {
    let store = TestStore::new();
    let alias = store._directory.path().join("reader-alias.db");
    std::fs::hard_link(&store.path, &alias).unwrap();
    let opened = OpenedDatabaseFile::pin(&store.path).unwrap();
    let identity = opened.identity();
    let locator = store.locator_at(alias).with_opened_database(opened);

    let pool = ReaderPool::start(locator, AdmissionConfigV1::default().readers, CountExecutor)
        .expect("reader startup is bound by file identity, not pathname spelling");

    assert_eq!(pool.opened_file_identity(), Some(identity));
}

#[test]
fn checkpoint_pressure_blocks_general_reads_but_preserves_health() {
    let store = TestStore::new();
    let (pressure_tx, pressure_rx) =
        tokio::sync::watch::channel(crate::CheckpointPressure::BlockGeneral {
            wal: crate::CheckpointWal {
                frames: 64,
                bytes: 256 * 1024 * 1024,
            },
            blockers: crate::CheckpointBlockers::default(),
        });
    let pool = ReaderPool::start_with_checkpoint_pressure(
        store.locator(),
        two_reader_budget(),
        CountExecutor,
        Some(pressure_rx),
    )
    .unwrap();
    let general = request(&store.binding, OperationPriorityV1::Foreground);
    let general_probe = Probe::for_request(&general);
    assert!(matches!(
        pool.acquire(&general, &general_probe, Duration::from_millis(20)),
        Err(ReaderAcquireError::Saturated { .. })
    ));

    let health = request(&store.binding, OperationPriorityV1::Health);
    let health_probe = Probe::for_request(&health);
    {
        let mut lease = pool
            .acquire(&health, &health_probe, Duration::from_millis(20))
            .unwrap();
        let mut snapshot = lease.begin_snapshot().unwrap();
        assert!(matches!(
            snapshot
                .execute(health.clone(), &health_probe)
                .unwrap()
                .value(),
            Some(RuntimeReadResultV1::GraphQuickCheck { .. })
        ));
    }

    pressure_tx
        .send(crate::CheckpointPressure::Open)
        .expect("reader holds pressure receiver");
    let mut lease = pool
        .acquire(&general, &general_probe, Duration::from_millis(20))
        .unwrap();
    let mut snapshot = lease.begin_snapshot().unwrap();
    assert!(matches!(
        snapshot
            .execute(general.clone(), &general_probe)
            .unwrap()
            .value(),
        Some(RuntimeReadResultV1::GraphQuickCheck { .. })
    ));
}

#[test]
fn reserved_health_reader_reports_exact_store_size_pragmas() {
    let store = TestStore::new();
    let pool = ReaderPool::start(
        store.locator(),
        AdmissionConfigV1::default().readers,
        CountExecutor,
    )
    .unwrap();

    let sample = pool
        .read_store_size(Duration::MAX, || None)
        .expect("store size sample");

    assert!(sample.page_size_bytes > 0);
    assert!(sample.page_count > 0);
    assert!(sample.freelist_pages <= sample.page_count);
    let table_sizes = pool
        .read_table_sizes(Duration::MAX, || None)
        .expect("table size samples");
    assert!(
        table_sizes
            .iter()
            .any(|sample| sample.table_name == "markers" && sample.bytes == 0),
        "an empty table has zero payload bytes rather than one page of fabricated payload"
    );
    pool.wait_until_quiescent();
    let snapshot = pool.snapshot();
    assert_eq!(snapshot.leased_health, 0);
    assert_eq!(
        snapshot.available_health, snapshot.health_workers,
        "every health worker must be back in the lane"
    );
}

#[derive(Clone, Default)]
struct MeteredReader(Arc<AtomicUsize>);

impl ReaderQueryExecutor for MeteredReader {
    fn execute_read(
        &mut self,
        snapshot: &Transaction<'_>,
        request: &RuntimeReadRequestV1,
    ) -> Result<RuntimeReadOutcomeV1, StorageRuntimeErrorV1> {
        let steps = Arc::clone(&self.0);
        snapshot
            .progress_handler(
                1,
                Some(move || {
                    steps.fetch_add(1, Ordering::Relaxed);
                    false
                }),
            )
            .unwrap();
        CountExecutor.execute_read(snapshot, request)
    }
}

#[test]
fn table_census_reuses_the_leased_reader_until_memory_release_or_replacement() {
    let store = TestStore::new();
    let writer = Connection::open(&store.path).unwrap();
    writer
        .execute_batch(
            "CREATE TABLE payload(body BLOB);
             INSERT INTO payload VALUES (zeroblob(1048576)), (zeroblob(24));",
        )
        .unwrap();
    let meter = MeteredReader::default();
    let open = || {
        let pool = ReaderPool::start(store.locator(), two_reader_budget(), meter.clone()).unwrap();
        let read = request(&store.binding, OperationPriorityV1::Foreground);
        let probe = Probe::for_request(&read);
        {
            let mut lease = pool.acquire(&read, &probe, Duration::MAX).unwrap();
            lease
                .begin_snapshot()
                .unwrap()
                .execute(read, &probe)
                .unwrap();
        }
        pool.wait_until_quiescent();
        pool
    };
    let census = |pool: &ReaderPool<MeteredReader>, writer: &Connection| {
        let expected: i64 = writer
            .query_row(
                "SELECT sum(payload) FROM dbstat WHERE name='payload'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        meter.0.store(0, Ordering::Relaxed);
        let sizes = pool.read_table_sizes(Duration::MAX, || None).unwrap();
        pool.wait_until_quiescent();
        let steps = meter.0.load(Ordering::Relaxed);
        assert_eq!(
            sizes,
            [
                TableSizeTelemetrySample {
                    table_name: "markers".into(),
                    bytes: 0
                },
                TableSizeTelemetrySample {
                    table_name: "payload".into(),
                    bytes: u64::try_from(expected).unwrap()
                },
            ]
        );
        steps
    };

    let pool = open();
    let cold = census(&pool, &writer);
    let warm = census(&pool, &writer);
    assert!(warm > 0 && cold > warm * 10, "cold={cold} warm={warm}");
    for _ in 0..5 {
        assert!(census(&pool, &writer) < cold / 10);
    }
    let release = || {
        assert!(matches!(
            pool.release_connection_memory().unwrap(),
            MemoryReleaseOutcome::Released { writer: false, .. }
        ));
    };
    release();
    assert!(census(&pool, &writer) > warm * 10);
    {
        let read = request(&store.binding, OperationPriorityV1::Foreground);
        let mut lease = pool
            .acquire(&read, &Probe::for_request(&read), Duration::MAX)
            .unwrap();
        let _snapshot = lease.begin_snapshot().unwrap();
        release();
    }
    pool.wait_until_quiescent();
    assert!(census(&pool, &writer) > warm * 10);
    drop(pool);

    writer
        .execute("UPDATE payload SET body=zeroblob(48) WHERE rowid=2", [])
        .unwrap();
    let replacement = open();
    assert!(census(&replacement, &writer) > warm * 10);
    assert!(census(&replacement, &writer) < cold / 10);
    writer
        .execute("DELETE FROM payload WHERE rowid=1", [])
        .unwrap();
    census(&replacement, &writer);
    writer.execute_batch("VACUUM").unwrap();
    census(&replacement, &writer);
    drop(replacement);
    drop(writer);
    let reopened = Connection::open(&store.path).unwrap();
    census(&open(), &reopened);
}

/// The table-payload census reads every page of the store, which on a
/// multi-gigabyte store is tens of seconds of cold I/O. It is background
/// maintenance, so it must not occupy, or wait behind, the lane's single
/// reserved health reader that keeps health reads answerable.
#[test]
fn table_size_census_runs_beside_a_held_health_reader() {
    let store = TestStore::new();
    let pool = ReaderPool::start(
        store.locator(),
        AdmissionConfigV1::default().readers,
        CountExecutor,
    )
    .unwrap();
    let health = request(&store.binding, OperationPriorityV1::Health);
    let health_probe = Probe::for_request(&health);
    let held_health = pool
        .acquire(&health, &health_probe, Duration::from_millis(20))
        .expect("hold the reserved health reader");

    let table_sizes = pool
        .read_table_sizes(Duration::from_millis(500), || None)
        .expect("the census does not need the reserved health reader");
    assert!(
        table_sizes
            .iter()
            .any(|sample| sample.table_name == "markers")
    );
    drop(held_health);
    pool.wait_until_quiescent();
    assert_eq!(pool.snapshot().leased_general, 0);
}

#[test]
fn a_pool_task_is_refused_snapshot_calls_instead_of_parked() {
    use crate::exact_sql::{ExactSqlError, ExactSqlStatement, ExactSqlStatementBudget};

    let store = TestStore::new();
    let spawned = super::worker::spawn(
        store.locator(),
        CountExecutor,
        Arc::new(crate::telemetry::ReaderAdmissionRecorder::default()),
    )
    .expect("spawn reader worker");
    spawned
        .client
        .begin(super::READ_SNAPSHOT_LIFETIME)
        .expect("begin read snapshot");
    let client = spawned.client.clone();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let (report, refused) = std::sync::mpsc::channel();
    crate::storage_pool::spawn(async move {
        let probe = Probe::for_request(&read);
        let query = ExactSqlStatement::new("SELECT 1".to_owned(), Vec::new()).unwrap();
        let _ = report.send((
            client.pin_exact_sql(),
            client.execute(read, &probe).map(|_| ()),
            client
                .execute_exact_sql_query(query, ExactSqlStatementBudget::Request)
                .map(|_| ()),
        ));
    })
    .unwrap_or_else(|_| panic!("the storage pool must start"));

    let (pin, execute, query) = refused
        .recv_timeout(Duration::from_secs(10))
        .expect("a pool task's snapshot calls must return, not park");
    let unavailable = || {
        Err(ExactSqlError::ReaderUnavailable(
            ReaderWorkerError::WorkerClosed.to_string(),
        ))
    };
    assert_eq!(pin, unavailable(), "a pool task's pin must refuse");
    assert!(
        matches!(execute, Err(ReaderWorkerError::WorkerClosed)),
        "a pool task's read must refuse, got {execute:?}"
    );
    assert_eq!(
        query,
        unavailable(),
        "a pool task's exact query must refuse"
    );
    spawned.client.shutdown();
    spawned.join.join().unwrap();
}

/// Table-size telemetry walks `dbstat` for the whole store, so on a
/// multi-gigabyte database the scan runs for minutes. A caller that cannot
/// get its reply within the bound must receive a typed deadline error and
/// interrupt the worker instead of being captured for the scan's duration,
/// captured callers on runtime workers are what starved the daemon shutdown
/// drain of its own deadlines.
#[test]
fn busy_snapshot_worker_bounds_the_table_sizes_reply() {
    let store = TestStore::new();
    let executor = GateExecutor::default();
    let entered = executor.entered.clone();
    let release = executor.release.clone();
    let spawned = super::worker::spawn(
        store.locator(),
        executor,
        Arc::new(crate::telemetry::ReaderAdmissionRecorder::default()),
    )
    .expect("spawn reader worker");
    let client = spawned.client.clone();
    client
        .begin(super::READ_SNAPSHOT_LIFETIME)
        .expect("begin read snapshot");

    // Park the worker inside an executor read so the table-sizes command
    // queues behind provably in-flight work.
    let busy = std::thread::spawn({
        let client = spawned.client.clone();
        let request = request(&store.binding, OperationPriorityV1::Foreground);
        move || {
            let probe = Probe::for_request(&request);
            // The parked read may finish either way once the gate opens; the
            // assertion under test is the bounded telemetry reply below.
            let _ = client.execute(request, &probe);
        }
    });
    assert!(
        entered.wait(Duration::from_secs(10)),
        "the busy read must be running before the bounded reply is measured"
    );

    let started = Instant::now();
    let result = client.table_sizes(Duration::from_millis(100));
    let elapsed = started.elapsed();
    release.set();
    assert!(
        matches!(
            result,
            Err(ReaderWorkerError::Interrupted {
                reason: tracedecay_store::UnavailableReasonV1::DeadlineExceeded,
            })
        ),
        "a busy worker must produce a typed deadline error, got {result:?}"
    );
    assert!(
        elapsed < Duration::from_secs(5),
        "the reply bound must hold while the worker is busy (waited {elapsed:?})"
    );

    busy.join().expect("join busy reader");
    client.shutdown();
    spawned.join.join().expect("join reader worker");
}

#[test]
fn deferred_snapshot_excludes_uncommitted_and_later_committed_rows() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    let mut lease = pool.acquire(&read, &probe, Duration::ZERO).unwrap();
    let mut snapshot = lease.begin_snapshot().unwrap();

    let mut writer = Connection::open(&store.path).unwrap();
    let transaction = writer.transaction().unwrap();
    transaction
        .execute("INSERT INTO markers(value) VALUES (1)", [])
        .unwrap();
    assert!(!healthy(&snapshot.execute(read.clone(), &probe).unwrap()));
    transaction.commit().unwrap();
    assert!(
        !healthy(&snapshot.execute(read.clone(), &probe).unwrap()),
        "one lease must remain on its first-read snapshot"
    );
    drop(snapshot);

    let mut next = lease.begin_snapshot().unwrap();
    assert!(healthy(&next.execute(read, &probe).unwrap()));
}

/// Step 6: a snapshot held past its lifetime ends on its own. The worker rolls
/// the read back, so the WAL restarts behind it, and the snapshot's next read
/// fails instead of reading an old view.
#[test]
fn a_snapshot_held_past_its_lifetime_releases_the_wal_and_stops_reading() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let count = || {
        crate::exact_sql::ExactSqlStatement::new("SELECT COUNT(*) FROM markers".to_owned(), vec![])
            .unwrap()
    };
    // The snapshot starts with frames in the WAL, so it holds a read mark the
    // log cannot restart behind.
    let writer = Connection::open(&store.path).unwrap();
    // A busy checkpoint must answer at once, not wait out the lifetime.
    writer.busy_timeout(Duration::ZERO).unwrap();
    writer
        .execute("INSERT INTO markers(value) VALUES (1)", [])
        .unwrap();
    let snapshot = pool
        .begin_exact_sql_snapshot(
            OperationPriorityV1::Foreground,
            Duration::from_secs(1),
            Duration::from_secs(2),
        )
        .unwrap();
    snapshot.query(count()).unwrap();
    writer
        .execute("INSERT INTO markers(value) VALUES (2)", [])
        .unwrap();
    let restart = |connection: &Connection| {
        connection
            .query_row("PRAGMA wal_checkpoint(RESTART)", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
    };
    assert_eq!(
        restart(&writer),
        1,
        "the open snapshot holds its WAL read slot"
    );

    std::thread::sleep(Duration::from_millis(2_500));
    assert_eq!(
        restart(&writer),
        0,
        "the expired snapshot no longer holds the WAL"
    );
    assert!(
        snapshot.query(count()).is_err(),
        "an expired snapshot does not keep reading"
    );
}

#[test]
fn snapshot_admissions_count_only_successful_exact_sql_snapshot_starts() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let before = pool.snapshot().snapshot_admissions;

    let first = pool
        .begin_exact_sql_snapshot(
            OperationPriorityV1::Foreground,
            Duration::ZERO,
            super::READ_SNAPSHOT_LIFETIME,
        )
        .expect("first snapshot admission");
    let second = pool
        .begin_exact_sql_snapshot(
            OperationPriorityV1::Foreground,
            Duration::ZERO,
            super::READ_SNAPSHOT_LIFETIME,
        )
        .expect("second snapshot admission");
    assert!(
        matches!(
            pool.begin_exact_sql_snapshot(
                OperationPriorityV1::Foreground,
                Duration::ZERO,
                super::READ_SNAPSHOT_LIFETIME,
            ),
            Err(crate::exact_sql::ExactSqlError::ReaderRefused(
                crate::exact_sql::ExactSqlReaderRefusalV1::Saturated
            ))
        ),
        "a full lane declines the lease, which is not a reader that failed"
    );

    assert_eq!(
        pool.snapshot().snapshot_admissions,
        before + 2,
        "a rejected reader lease is not a snapshot admission"
    );
    drop((first, second));
}

#[test]
fn reader_admission_records_acquire_wait_saturation_and_release() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let before = pool.telemetry_snapshot();

    let first = pool
        .begin_exact_sql_snapshot(
            OperationPriorityV1::Foreground,
            Duration::ZERO,
            super::READ_SNAPSHOT_LIFETIME,
        )
        .expect("first snapshot admission");
    let second = pool
        .begin_exact_sql_snapshot(
            OperationPriorityV1::Foreground,
            Duration::ZERO,
            super::READ_SNAPSHOT_LIFETIME,
        )
        .expect("second snapshot admission");
    assert!(
        pool.begin_exact_sql_snapshot(
            OperationPriorityV1::Foreground,
            Duration::ZERO,
            super::READ_SNAPSHOT_LIFETIME,
        )
        .is_err(),
        "the reserved health worker is not a general-lane overflow valve"
    );

    let held = pool.telemetry_snapshot();
    assert_eq!(held.acquire_events, before.acquire_events + 2);
    assert_eq!(held.release_events, before.release_events);
    assert_eq!(held.saturated_events, before.saturated_events + 1);

    drop((first, second));
    let released = pool.telemetry_snapshot();
    assert_eq!(released.release_events, before.release_events + 2);
}

#[test]
fn saturated_general_lane_does_not_consume_reserved_health_reader() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let regular = request(&store.binding, OperationPriorityV1::Foreground);
    let regular_probe = Probe::for_request(&regular);
    let _first = pool
        .acquire(&regular, &regular_probe, Duration::ZERO)
        .unwrap();
    let _second = pool
        .acquire(&regular, &regular_probe, Duration::ZERO)
        .unwrap();
    assert!(matches!(
        pool.acquire(&regular, &regular_probe, Duration::ZERO),
        Err(ReaderAcquireError::Saturated {
            scope: tracedecay_store::SaturationScopeV1::ReaderPool
        })
    ));

    let health = request(&store.binding, OperationPriorityV1::Health);
    let health_probe = Probe::for_request(&health);
    let _health = pool
        .acquire(&health, &health_probe, Duration::ZERO)
        .unwrap();
    let snapshot = pool.snapshot();
    assert_eq!((snapshot.leased_general, snapshot.leased_health), (2, 1));
}

#[test]
fn dispatch_acquisition_grace_admits_after_transient_lease_release() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let occupancy_probe = Probe::for_request(&read);
    let _first = pool
        .acquire(&read, &occupancy_probe, Duration::ZERO)
        .unwrap();
    let second = pool
        .acquire(&read, &occupancy_probe, Duration::ZERO)
        .unwrap();
    let dispatch_probe = SecondPollProbe::releasing(&read, second);

    let _replacement = pool
        .acquire_for_dispatch(&read, &dispatch_probe)
        .expect("one dispatch grace quantum should absorb a lease handoff");

    assert_eq!(pool.snapshot().leased_general, 2);
}

#[test]
fn dispatch_acquisition_grace_observes_cancellation_while_waiting() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let occupancy_probe = Probe::for_request(&read);
    let _first = pool
        .acquire(&read, &occupancy_probe, Duration::ZERO)
        .unwrap();
    let _second = pool
        .acquire(&read, &occupancy_probe, Duration::ZERO)
        .unwrap();
    let dispatch_probe = SecondPollProbe::cancelling(&read);
    let before = pool.snapshot();

    assert!(matches!(
        pool.acquire_for_dispatch(&read, &dispatch_probe),
        Err(ReaderAcquireError::Interrupted {
            reason: tracedecay_store::UnavailableReasonV1::Cancelled
        })
    ));
    assert_eq!(pool.snapshot(), before);
}

#[test]
fn dispatch_acquisition_grace_keeps_true_saturation_bounded() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    let _first = pool.acquire(&read, &probe, Duration::ZERO).unwrap();
    let _second = pool.acquire(&read, &probe, Duration::ZERO).unwrap();

    let started = Instant::now();
    assert!(matches!(
        pool.acquire_for_dispatch(&read, &probe),
        Err(ReaderAcquireError::Saturated {
            scope: tracedecay_store::SaturationScopeV1::ReaderPool
        })
    ));
    let elapsed = started.elapsed();
    assert!(elapsed >= pool::ACQUISITION_POLL_QUANTUM);
    assert!(elapsed < Duration::from_secs(1));
}

#[test]
fn drain_rejects_new_general_acquisitions_but_preserves_existing_and_health_leases() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let regular = request(&store.binding, OperationPriorityV1::Foreground);
    let regular_probe = Probe::for_request(&regular);
    let mut existing = pool
        .acquire(&regular, &regular_probe, Duration::ZERO)
        .unwrap();

    pool.begin_drain();

    assert_eq!(pool.snapshot().state, ReaderPoolState::Draining);
    assert!(matches!(
        pool.acquire(&regular, &regular_probe, Duration::ZERO),
        Err(ReaderAcquireError::Interrupted {
            reason: tracedecay_store::UnavailableReasonV1::Draining
        })
    ));
    let mut snapshot = existing.begin_snapshot().unwrap();
    assert!(!healthy(
        &snapshot.execute(regular.clone(), &regular_probe).unwrap()
    ));

    let health = request(&store.binding, OperationPriorityV1::Health);
    let health_probe = Probe::for_request(&health);
    let _health = pool
        .acquire(&health, &health_probe, Duration::ZERO)
        .unwrap();
}

#[test]
fn cancellation_preempts_acquisition_without_changing_accounting() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    probe.cancel();
    let before = pool.snapshot();
    assert!(matches!(
        pool.acquire(&read, &probe, Duration::from_secs(1)),
        Err(ReaderAcquireError::Interrupted {
            reason: tracedecay_store::UnavailableReasonV1::Cancelled
        })
    ));
    assert_eq!(pool.snapshot(), before);
}

#[test]
fn retirement_is_elapsed_time_modelled_and_never_retires_the_floor() {
    let store = TestStore::new();
    let mut budget = two_reader_budget();
    budget.max_per_hot_shard = 3;
    let pool = ReaderPool::start(store.locator(), budget, CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    let leases = (0..3)
        .map(|_| pool.acquire(&read, &probe, Duration::ZERO).unwrap())
        .collect::<Vec<_>>();
    drop(leases);

    assert_eq!(pool.snapshot().general_workers, 3);
    assert_eq!(
        pool.retire_idle_at(Instant::now() + Duration::from_secs(60)),
        1
    );
    assert_eq!(pool.snapshot().general_workers, 2);
}

#[test]
fn serial_reads_after_a_burst_reuse_one_reader_and_let_the_burst_retire() {
    let store = TestStore::new();
    let mut budget = two_reader_budget();
    budget.max_per_hot_shard = 4;
    let retire_after = Duration::from_millis(budget.idle_burst_retire_ms);
    let pool = ReaderPool::start(store.locator(), budget, CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    let mut burst = (0..4)
        .map(|_| pool.acquire(&read, &probe, Duration::ZERO).unwrap())
        .collect::<Vec<_>>();
    for lease in &mut burst {
        let mut snapshot = lease.begin_snapshot().unwrap();
        assert!(!healthy(&snapshot.execute(read.clone(), &probe).unwrap()));
    }
    drop(burst);
    // A snapshot end that outruns its grace returns its worker later, from
    // the deferred-return thread, stamped idle as of that return.
    pool.wait_until_quiescent();
    let burst_released = Instant::now();
    Connection::open(&store.path)
        .unwrap()
        .execute("INSERT INTO markers(value) VALUES (1)", [])
        .unwrap();

    // Reusing a warm connection must never reuse its snapshot: every serial
    // read begins after the commit and observes it.
    for _ in 0..8 {
        {
            let mut lease = pool.acquire(&read, &probe, Duration::ZERO).unwrap();
            let mut snapshot = lease.begin_snapshot().unwrap();
            assert!(healthy(&snapshot.execute(read.clone(), &probe).unwrap()));
        }
        pool.wait_until_quiescent();
    }

    // At this instant only workers untouched since the burst have been idle
    // for the whole retirement window. Serial reads must keep landing on the
    // same warm worker rather than rotating through the burst, or no burst
    // worker would ever age out and the lane would never shrink to its floor.
    // A burst worker written off at the deferred-end bound, or retired by an
    // acquisition once a stalled host let the window lapse, has already left
    // the lane, so the floor, not the retired count, is the contract.
    pool.retire_idle_at(burst_released + retire_after);
    let state = pool.snapshot();
    assert_eq!(state.general_workers, 2);
    assert_eq!(state.available_general, 2);
    let mut lease = pool.acquire(&read, &probe, Duration::ZERO).unwrap();
    let mut snapshot = lease.begin_snapshot().unwrap();
    assert!(healthy(&snapshot.execute(read.clone(), &probe).unwrap()));
}

#[test]
fn dropping_snapshot_and_reader_lease_restores_capacity() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    {
        let mut lease = pool.acquire(&read, &probe, Duration::ZERO).unwrap();
        let snapshot = lease.begin_snapshot().unwrap();
        drop(snapshot);
        assert_eq!(pool.snapshot().leased_general, 1);
    }
    assert_eq!(pool.snapshot().leased_general, 0);
    // A worker whose rollback is still unacknowledged is replaced, so the
    // whole lane serves again at once either way.
    let _first = pool
        .acquire(&read, &probe, Duration::ZERO)
        .expect("first worker after the lease returned");
    let _second = pool
        .acquire(&read, &probe, Duration::ZERO)
        .expect("second worker after the lease returned");
}

#[test]
fn cancellation_bounds_query_return_even_when_the_executor_is_still_running() {
    let store = TestStore::new();
    let executor = GateExecutor::default();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), executor.clone()).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    let cancellation = Arc::clone(&probe.interruption);
    let entered = executor.entered.clone();
    let mut lease = pool.acquire(&read, &probe, Duration::ZERO).unwrap();
    let mut snapshot = lease.begin_snapshot().unwrap();
    // Cancel only once the worker is provably inside the executor, so the
    // return below can only be explained by the cancellation observation and
    // never by the executor completing first.
    std::thread::spawn(move || {
        entered.wait(Duration::from_secs(30));
        cancellation.store(1, Ordering::SeqCst);
    });
    let outcome = snapshot.execute(read, &probe).unwrap();
    assert_eq!(
        executor.finished.load(Ordering::SeqCst),
        0,
        "the query must return on cancellation while the executor is still running"
    );
    assert!(matches!(
        outcome.coverage(),
        RuntimeReadCoverageV1::Unavailable {
            reason: tracedecay_store::UnavailableReasonV1::Cancelled,
            ..
        }
    ));

    drop(snapshot);
    drop(lease);
    assert_eq!(
        executor.finished.load(Ordering::SeqCst),
        0,
        "snapshot and lease teardown must not wait for the abandoned executor"
    );
    executor.release.set();
}

#[test]
fn acquire_drives_burst_worker_retirement_on_entry() {
    // `acquire_lane` no longer retires on every bounded poll tick, only on entry
    // and after a notified wake. This guards that the entry retirement still
    // fires: a burst worker aged past the idle window must be shed when the next
    // acquisition walks the pool, shrinking back toward the floor.
    let store = TestStore::new();
    let mut budget = two_reader_budget();
    budget.max_per_hot_shard = 3;
    budget.idle_burst_retire_ms = 1;
    let pool = ReaderPool::start(store.locator(), budget, CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);

    let leases = (0..3)
        .map(|_| pool.acquire(&read, &probe, Duration::ZERO).unwrap())
        .collect::<Vec<_>>();
    drop(leases);
    assert_eq!(pool.snapshot().general_workers, 3);
    // Let the returned burst worker age past the 1ms idle window.
    std::thread::sleep(Duration::from_millis(10));

    // A fresh acquisition retires the aged burst worker on entry, then leases a
    // survivor. The floor (min_per_hot_shard = 2) is never breached.
    let lease = pool.acquire(&read, &probe, Duration::ZERO).unwrap();
    let state = pool.snapshot();
    assert_eq!(state.general_workers, 2);
    assert_eq!(state.leased_general, 1);
    drop(lease);
}

#[test]
fn saturated_general_lane_recovers_when_long_held_leases_release() {
    // Live defect probe: under store-scale load every general worker is held by
    // a long-lived snapshot and concurrent acquirers report
    // `Saturated { ReaderPool }`. Recovery must not depend on the acquisition
    // loop retiring idle burst workers on every poll tick, retirement is gated
    // to entry and notified wakes, and a waiter parked on a timed-out poll must
    // still be woken and served the moment a lease is returned.
    let store = TestStore::new();
    let mut budget = two_reader_budget();
    // An aggressive idle window makes the gated retirement path run on the
    // notified wake that hands the released worker over.
    budget.idle_burst_retire_ms = 1;
    let pool = ReaderPool::start(store.locator(), budget, CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);

    let held = (0..2)
        .map(|_| pool.acquire(&read, &probe, Duration::ZERO).unwrap())
        .collect::<Vec<_>>();
    assert!(matches!(
        pool.acquire(&read, &probe, Duration::ZERO),
        Err(ReaderAcquireError::Saturated {
            scope: tracedecay_store::SaturationScopeV1::ReaderPool
        })
    ));

    let waiting = Arc::new(std::sync::Barrier::new(2));
    let waiter_ready = Arc::clone(&waiting);
    let waiter_pool = pool.clone();
    let waiter_binding = store.binding.clone();
    let waiter = std::thread::spawn(move || {
        let read = request(&waiter_binding, OperationPriorityV1::Foreground);
        let probe = Probe::for_request(&read);
        waiter_ready.wait();
        let started = Instant::now();
        let lease = waiter_pool.acquire(&read, &probe, Duration::from_secs(5));
        (lease.is_ok(), started.elapsed())
    });

    waiting.wait();
    // Park the waiter across several timed-out poll quanta so recovery has to
    // come from the release notification rather than from an entry scan.
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(pool.snapshot().leased_general, 2);
    drop(held);

    let (acquired, waited) = waiter.join().unwrap();
    assert!(acquired, "released capacity must wake the parked acquirer");
    assert!(
        waited < Duration::from_secs(5),
        "recovery must not depend on the acquisition deadline expiring: {waited:?}"
    );
    // The waiter dropped its lease as it returned, so the lane must be idle and
    // immediately re-admitting rather than stuck reporting saturation.
    let _after = pool
        .acquire(&read, &probe, Duration::ZERO)
        .expect("lane must admit immediately once the burst has drained");
    assert_eq!(pool.snapshot().leased_general, 1);
}

#[test]
fn single_statement_reads_release_their_worker_while_pinned_snapshots_hold_it() {
    // The live saturation came from point lookups on the shared registered store
    // opening a *pinned* read snapshot for one statement. A pinned snapshot owns
    // its general worker for its whole life; a one-shot query must hand the
    // worker straight back. This locks the difference the callers depend on.
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let statement = || {
        crate::exact_sql::ExactSqlStatement::new(
            "SELECT count(*) FROM markers".to_owned(),
            Vec::new(),
        )
        .unwrap()
    };

    pool.execute_exact_sql_query(
        statement(),
        OperationPriorityV1::Foreground,
        Duration::from_millis(200),
    )
    .unwrap();
    assert_eq!(
        pool.snapshot().leased_general,
        0,
        "a one-shot query must not retain its general worker"
    );

    let first = pool
        .begin_exact_sql_snapshot(
            OperationPriorityV1::Foreground,
            Duration::from_millis(200),
            super::READ_SNAPSHOT_LIFETIME,
        )
        .unwrap();
    let second = pool
        .begin_exact_sql_snapshot(
            OperationPriorityV1::Foreground,
            Duration::from_millis(200),
            super::READ_SNAPSHOT_LIFETIME,
        )
        .unwrap();
    assert_eq!(pool.snapshot().leased_general, 2);
    assert!(
        pool.execute_exact_sql_query(
            statement(),
            OperationPriorityV1::Foreground,
            Duration::from_millis(20)
        )
        .is_err(),
        "pinned snapshots starve concurrent short reads once they fill the lane"
    );

    drop(first);
    drop(second);
    pool.execute_exact_sql_query(
        statement(),
        OperationPriorityV1::Foreground,
        Duration::from_secs(2),
    )
    .expect("releasing the pinned snapshots must restore short-read capacity");
}

/// Foreground and background share the general lane, so without a reservation
/// a bulk sweep that opens `max_per_hot_shard` concurrent reads leaves nothing
/// for interactive queries. Background acquisitions must stop short.
#[test]
fn saturating_background_readers_never_block_a_foreground_read() {
    let store = TestStore::new();
    let budget = AdmissionConfigV1::default().readers;
    let ceiling = budget.max_per_hot_shard - FOREGROUND_RESERVED_GENERAL_WORKERS;
    let pool = ReaderPool::start(store.locator(), budget, CountExecutor).unwrap();

    let background = request(&store.binding, OperationPriorityV1::Background);
    let background_probe = Probe::for_request(&background);
    let held = (0..ceiling)
        .map(|index| {
            pool.acquire(&background, &background_probe, Duration::from_secs(2))
                .unwrap_or_else(|error| panic!("background lease {index} must admit: {error}"))
        })
        .collect::<Vec<_>>();
    assert_eq!(pool.snapshot().leased_general, ceiling);

    // The lane has unspawned headroom left, but it belongs to the reservation.
    assert!(
        matches!(
            pool.acquire(&background, &background_probe, Duration::from_millis(20)),
            Err(ReaderAcquireError::Saturated { .. })
        ),
        "background must not admit past the reservation"
    );

    let foreground = request(&store.binding, OperationPriorityV1::Foreground);
    let foreground_probe = Probe::for_request(&foreground);
    let lease = pool
        .acquire(&foreground, &foreground_probe, Duration::ZERO)
        .expect("a foreground read must never queue behind saturating background readers");
    assert_eq!(pool.snapshot().leased_general, ceiling + 1);

    drop(lease);
    drop(held);
}

#[test]
fn concurrent_background_reader_opens_preserve_foreground_capacity() {
    #[derive(Default)]
    struct OpenState {
        armed: bool,
        entered: u16,
        released: bool,
    }

    struct OpeningExecutor(Arc<(Mutex<OpenState>, Condvar)>);

    impl Clone for OpeningExecutor {
        fn clone(&self) -> Self {
            let (state, changed) = &*self.0;
            let mut state = state.lock().unwrap();
            if state.armed {
                state.entered += 1;
                changed.notify_all();
                // Park the four background opens after the pool reserves
                // their capacity, before they become checked-out workers.
                if state.entered <= 4 {
                    drop(changed.wait_while(state, |state| !state.released).unwrap());
                }
            }
            Self(Arc::clone(&self.0))
        }
    }

    impl ReaderQueryExecutor for OpeningExecutor {
        fn execute_read(
            &mut self,
            snapshot: &Transaction<'_>,
            request: &RuntimeReadRequestV1,
        ) -> Result<RuntimeReadOutcomeV1, StorageRuntimeErrorV1> {
            CountExecutor.execute_read(snapshot, request)
        }
    }

    struct ReleaseOpens(Arc<(Mutex<OpenState>, Condvar)>);

    impl Drop for ReleaseOpens {
        fn drop(&mut self) {
            let (state, changed) = &*self.0;
            state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .released = true;
            changed.notify_all();
        }
    }

    let store = TestStore::new();
    let mut budget = AdmissionConfigV1::default().readers;
    budget.min_per_hot_shard = 2;
    budget.max_per_hot_shard = 8;
    let opening = Arc::new((Mutex::new(OpenState::default()), Condvar::new()));
    let pool = ReaderPool::start(
        store.locator(),
        budget,
        OpeningExecutor(Arc::clone(&opening)),
    )
    .unwrap();
    let background = request(&store.binding, OperationPriorityV1::Background);
    let background_probe = Probe::for_request(&background);
    let warm = (0..2)
        .map(|_| {
            pool.acquire(&background, &background_probe, Duration::ZERO)
                .unwrap()
        })
        .collect::<Vec<_>>();
    opening.0.lock().unwrap().armed = true;
    let release = ReleaseOpens(Arc::clone(&opening));
    let growing = (0..4)
        .map(|_| {
            let pool = pool.clone();
            let background = background.clone();
            std::thread::spawn(move || {
                let probe = Probe::for_request(&background);
                pool.acquire(&background, &probe, Duration::ZERO).unwrap()
            })
        })
        .collect::<Vec<_>>();
    let (state, changed) = &*opening;
    let state = changed
        .wait_while(state.lock().unwrap(), |state| state.entered < 4)
        .unwrap();
    assert_eq!(state.entered, 4, "all four reader opens must overlap");
    drop(state);

    assert!(matches!(
        pool.acquire(&background, &background_probe, Duration::ZERO),
        Err(ReaderAcquireError::Saturated { .. })
    ));
    let foreground = request(&store.binding, OperationPriorityV1::Foreground);
    let foreground_probe = Probe::for_request(&foreground);
    let mut reserved = pool
        .acquire(&foreground, &foreground_probe, Duration::ZERO)
        .expect("foreground must admit while background connections are opening");
    reserved
        .begin_snapshot()
        .unwrap()
        .execute(foreground.clone(), &foreground_probe)
        .unwrap();
    let other_reserved = pool
        .acquire(&foreground, &foreground_probe, Duration::ZERO)
        .expect("both reserved foreground workers must remain reachable");

    drop(release);
    let grown = growing
        .into_iter()
        .map(|thread| thread.join().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(pool.snapshot().leased_general, 8);
    drop((reserved, other_reserved, grown, warm));
    assert_eq!(pool.snapshot().leased_general, 0);
}

/// The reservation is a share of the lane, never the whole lane: with the
/// smallest legal budget background work must still admit.
#[test]
fn foreground_reservation_leaves_background_at_least_one_worker() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();

    let background = request(&store.binding, OperationPriorityV1::Background);
    let background_probe = Probe::for_request(&background);
    let held = pool
        .acquire(&background, &background_probe, Duration::from_secs(2))
        .expect("a two-worker budget must still admit background work");

    assert!(matches!(
        pool.acquire(&background, &background_probe, Duration::from_millis(20)),
        Err(ReaderAcquireError::Saturated { .. })
    ));

    let foreground = request(&store.binding, OperationPriorityV1::Foreground);
    let foreground_probe = Probe::for_request(&foreground);
    let reserved = pool
        .acquire(&foreground, &foreground_probe, Duration::from_secs(2))
        .expect("the reserved worker must remain reachable by foreground reads");

    drop(reserved);
    drop(held);
}

/// Occupancy alone cannot tell a busy lane from a starving one. The pool has
/// to report blocked acquisitions too, and release the count on every exit
/// path, including the saturated one, which is exactly when it is read.
#[test]
fn a_blocked_acquisition_is_reported_as_a_waiter_and_released() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();

    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    let held = (0..2)
        .map(|_| pool.acquire(&read, &probe, Duration::from_secs(2)).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(pool.snapshot().waiting_general, 0);

    let blocked_read = request(&store.binding, OperationPriorityV1::Foreground);
    let blocked_probe = Probe::for_request(&blocked_read);
    let cancel_blocked = Arc::clone(&blocked_probe.interruption);
    let blocked = {
        let pool = pool.clone();
        std::thread::spawn(move || pool.acquire(&blocked_read, &blocked_probe, Duration::MAX))
    };

    pool.wait_until_waiting_general();
    assert_eq!(pool.snapshot().waiting_general, 1);
    assert_eq!(pool.snapshot().waiting_health, 0);

    cancel_blocked.store(1, Ordering::SeqCst);
    assert!(matches!(
        blocked.join().unwrap(),
        Err(ReaderAcquireError::Interrupted { .. })
    ));
    assert_eq!(
        pool.snapshot().waiting_general,
        0,
        "an interrupted acquisition must release its waiter count"
    );

    // A waiter that gives up on its own bound must not leak the count either.
    assert!(matches!(
        pool.acquire(&read, &probe, Duration::from_millis(20)),
        Err(ReaderAcquireError::Saturated { .. })
    ));
    assert_eq!(
        pool.snapshot().waiting_general,
        0,
        "a saturated acquisition must release its waiter count"
    );
    drop(held);
}

/// A snapshot end that outruns its 5ms grace leaves the worker neither
/// available nor leased. That state has to be counted: an unaccounted worker
/// silently shrinks the lane and lets shutdown declare quiescence with a
/// rollback still in flight.
#[test]
fn a_deferred_snapshot_end_is_counted_replaceable_and_bounded() {
    let store = TestStore::new();
    let executor = GateExecutor::default();
    let entered = executor.entered.clone();
    let checkpoint_blockers = ReaderCheckpointBlockers::default();
    let pool = ReaderPool::start_with_checkpoint_control(
        store.locator(),
        two_reader_budget(),
        executor.clone(),
        None,
        checkpoint_blockers.clone(),
    )
    .unwrap();

    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    let cancel = Arc::clone(&probe.interruption);
    let mut lease = pool.acquire(&read, &probe, Duration::ZERO).unwrap();
    {
        let mut snapshot = lease.begin_snapshot().unwrap();
        // Cancel only once the read is inside the executor: a probe cancelled
        // before the read is sent never reaches the worker at all.
        std::thread::spawn(move || {
            entered.wait(Duration::from_secs(30));
            cancel.store(1, Ordering::SeqCst);
        });
        // The probe releases the caller while the worker stays parked inside
        // the executor, so the snapshot end queued behind that read cannot be
        // acknowledged within its grace period.
        let _ = snapshot.execute(read.clone(), &probe);
    }
    drop(lease);

    let stranded = pool.snapshot();
    assert_eq!(
        stranded.limbo_general, 1,
        "a worker that missed its snapshot-end grace must be counted as limbo"
    );
    assert_eq!(
        stranded.leased_general, 0,
        "the lease is over even though the worker has not come back"
    );
    assert!(
        !pool.is_quiescent(),
        "quiescence must not be reported while a rollback is in flight"
    );
    assert_eq!(
        checkpoint_blockers.checkpoint_blockers().count(),
        1,
        "a rollback still in flight must remain a live checkpoint blocker"
    );

    // One worker is stuck, but the lane must not run degraded: it can grow a
    // replacement rather than serve `max_per_hot_shard - 1` until it resolves.
    let replacement_probe = Probe::for_request(&read);
    let first = pool
        .acquire(&read, &replacement_probe, Duration::ZERO)
        .expect("the untouched worker must still serve");
    let second = pool
        .acquire(&read, &replacement_probe, Duration::ZERO)
        .expect("the lane must replace the limbo worker instead of running short");
    drop(first);
    drop(second);

    // The worker never answers, yet the deferred return is bounded: it
    // writes the worker off and the pool still reaches quiescence.
    pool.wait_until_quiescent();
    assert_eq!(
        pool.snapshot().limbo_general,
        0,
        "the limbo worker was never reclaimed or replaced"
    );
    assert_eq!(
        checkpoint_blockers.checkpoint_blockers().count(),
        1,
        "a written-off worker still holds its snapshot until its thread exits"
    );

    executor.release.set();
    checkpoint_blockers.wait_until_released_snapshots_finish();
    assert!(
        checkpoint_blockers.checkpoint_blockers().is_clear(),
        "the blocker must clear once the written-off worker exits"
    );
}

#[test]
fn a_worker_spawned_while_the_pool_closes_for_a_lost_file_exits() {
    let store = TestStore::new();
    let mut budget = two_reader_budget();
    budget.max_per_hot_shard = 3;
    let pool = ReaderPool::start(store.locator(), budget, CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    let _held: Vec<_> = (0..2)
        .map(|_| pool.acquire(&read, &probe, Duration::ZERO).unwrap())
        .collect();
    let closing = pool.clone();
    pool.run_once_after_spawn(move || closing.close_for_lost_file());

    assert!(matches!(
        pool.acquire(&read, &probe, Duration::ZERO),
        Err(ReaderAcquireError::Interrupted {
            reason: tracedecay_store::UnavailableReasonV1::FileLost
        })
    ));

    let deadline = Instant::now() + Duration::from_secs(10);
    while !pool.workers_exited() {
        assert!(
            Instant::now() < deadline,
            "a worker registered after the lost-file sweep must still be shut down"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn an_acquire_blocked_when_the_file_is_lost_reports_file_lost() {
    let store = TestStore::new();
    let pool = ReaderPool::start(store.locator(), two_reader_budget(), CountExecutor).unwrap();
    let read = request(&store.binding, OperationPriorityV1::Foreground);
    let probe = Probe::for_request(&read);
    let _held: Vec<_> = (0..2)
        .map(|_| pool.acquire(&read, &probe, Duration::ZERO).unwrap())
        .collect();
    let waiter_pool = pool.clone();
    let waiting_read = read.clone();
    let waiter = std::thread::spawn(move || {
        waiter_pool.acquire(
            &waiting_read,
            &Probe::for_request(&waiting_read),
            Duration::from_secs(30),
        )
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    while pool.snapshot().waiting_general == 0 {
        assert!(Instant::now() < deadline, "the acquire never blocked");
        std::thread::sleep(Duration::from_millis(5));
    }

    pool.close_for_lost_file();

    assert!(matches!(
        waiter.join().unwrap(),
        Err(ReaderAcquireError::Interrupted {
            reason: tracedecay_store::UnavailableReasonV1::FileLost
        })
    ));
}
