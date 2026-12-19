//! Batched write coverage and diagnostic cost measurements for the production
//! profile history import (`user-sessions.db`, the `profile_sessions` shard).
//! #4756 reports 125-160 ms per write on a 1.3 GB store and an unconfirmed
//! relationship between write cost and store size.
//!
//! It drives the production `ProfileSessionHistoricalIngestor` over a
//! generated Codex corpus and samples the writer's telemetry after every pass:
//! committed transactions, transaction and writer-lock elapsed time, writer
//! SQLite work, and database/WAL file sizes. Timing is diagnostic: one run
//! cannot establish store-size independence or separate CPU, scheduling, and
//! I/O costs. Writer telemetry also does not measure the projection-head read.
//! This probe owns its process so the telemetry includes only its own work.
//!
//! The corpus has 16 rollouts per generated day and 193 frames per rollout.
//! The default four days check complete admission, projection, and batching.
//! A larger run is
//! `bazel test //crates/tracedecay-session-runtime:session_profile_history_write_cost --test_env=TRACEDECAY_PROFILE_COST_DAYS=20 --test_output=all --test_arg=--nocapture --nocache_test_results`.
//! Runs of at least 20 days additionally require 1,000,000,000 logical database
//! bytes (`page_count * page_size`), excluding duplicate page versions in the
//! WAL. Database and WAL file lengths are reported separately.
//!
//! The profile store owns the sessions no registered project claims: a rollout
//! whose `cwd` falls under a registered root belongs to that project's store.
//! The corpus runs in an unregistered directory beside a registered one. It
//! covers generated Codex JSONL import, not the incident's complete provider
//! corpus or compressed inputs. A separate fresh-process regression resumes a
//! partially admitted rollout, verifies completed profile coverage across a
//! second restart, and admits appends. Another covers 2,010 small rollouts,
//! including an idle restart after the append. Neither models the incident's
//! full mixed-provider import or durable mid-directory discovery continuation.
//!
//! The restart phases count work per ingest stage from existing production
//! spans and events: provider passes, convergence calls, admissions, reader
//! passes and bytes, capture batches, and frames. An idle restart must leave
//! every stage after the provider pass at zero, and an append must read only
//! the bytes its cursors advanced and admit its frame through one capture.
//! `convergence_calls` counts claim hand-offs, each of which may stat many
//! rollouts against the source ledger. After an append it grows with the
//! corpus, so it is not a count of files opened. Physical opens and stats have
//! no span or event, so this probe cannot count them.

#![cfg(unix)]

#[path = "support/session_mixed_history_restart.rs"]
mod mixed_restart;

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime};

use serde_json::json;
use tracedecay_daemon_identity::profile_identity::{
    LocalProfileIdentityAuthorityV1, load_or_create,
};
use tracedecay_domain::{ObservationScopeV1, ObservationSourceCursorV1};
use tracedecay_global_db::RegisteredGlobalDbLeaseV1;
use tracedecay_global_db::tests::harness::writer_telemetry;
use tracedecay_host_admission::session_ingest_authority::GlobalDbSessionIngestAuthority;
use tracedecay_private_fs::RewriteWitness;
use tracedecay_process_resources::background_cpu::ProcessBackgroundCpuV1;
use tracedecay_process_resources::resident_memory::{
    DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1, ProcessResidentMemoryV1,
};
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_runtime_core::db::{DaemonDatabaseScope, enter_daemon_database_scope};
use tracedecay_session_runtime::session_temporal_refresh_scheduler::history::{
    ProfileSessionHistoricalIngestor, SessionHistoricalIngestOutcome, SessionHistoricalIngestor,
};
use tracedecay_sessions::observation::ObservationCancellation;
use tracedecay_sessions::runtime::hosts::codex::{CodexDiscoveryHub, CodexSource};
use tracedecay_sessions::runtime::ingest::test_support::{
    default_ingest_pass_bounds, ingest_user_global_sources_for_provider_with_roots_bounded,
};
use tracedecay_sessions::runtime::source::TranscriptDiscoveryBounds;
use tracedecay_sessions::runtime::{SessionProvider, with_transcript_source_profile};
use tracedecay_store_runtime::DaemonSessionRuntimeRegistryV1;

/// Allow many bounded Codex units while keeping a stalled history import
/// from looping forever.
const MAX_PASSES: usize = 4_096;
/// Rollouts per generated day directory.
const ROLLOUTS_PER_DAY: usize = 16;
/// Messages per rollout: enough for several capture windows per file.
const MESSAGES_PER_ROLLOUT: usize = 96;
/// Repeated words per message. Real rollouts carry kilobytes of text per
/// record; this keeps the generated rows in that shape.
const MESSAGE_WORDS: usize = 400;

/// The daemon's profile composition: one durable profile identity mounts
/// both the profile authority store, whose project registry bounds what
/// profile import admits, and the profile session store the import writes.
/// The startup sweep refuses a registry minted under any other identity.
struct ProfileStores {
    identity: LocalProfileIdentityAuthorityV1,
    database: RegisteredGlobalDbLeaseV1,
    registry: RegisteredGlobalDbLeaseV1,
    _runtime: DaemonSessionRuntimeRegistryV1,
    _scope: DaemonDatabaseScope,
}

impl ProfileStores {
    async fn open(profile_root: &Path) -> Self {
        let identity = load_or_create(profile_root).unwrap();
        let scope =
            enter_daemon_database_scope(identity.profile_root(), 1, "profile history write cost")
                .unwrap();
        let runtime = DaemonSessionRuntimeRegistryV1::open(identity.clone())
            .await
            .unwrap();
        let registry = runtime.profile_database().await.unwrap();
        let database = runtime.profile_sessions().await.unwrap();
        // Await the session relation graph the mount opens in the background
        // so the first pass does not race its warming window.
        runtime.settle_profile_session_graph().await.unwrap();
        Self {
            identity,
            database,
            registry,
            _runtime: runtime,
            _scope: scope,
        }
    }
}

/// A settled rollout whose records have the shape production admits:
/// `session_meta`, then alternating user and assistant `response_item`s and
/// `event_msg`s with kilobyte-scale text. Its mtime is a day old, as on a
/// daemon re-importing history after a store reset.
fn write_rollout(home: &Path, cwd: &Path, day: usize, index: usize) -> u64 {
    write_rollout_with_shape(home, cwd, day, index, MESSAGES_PER_ROLLOUT, MESSAGE_WORDS)
}

fn write_rollout_with_shape(
    home: &Path,
    cwd: &Path,
    day: usize,
    index: usize,
    messages: usize,
    message_words: usize,
) -> u64 {
    let dir = home.join(format!(".codex/sessions/2026/01/{:02}", day + 1));
    std::fs::create_dir_all(&dir).unwrap();
    let session = format!("019a0000-0000-7000-8000-{day:04}{index:08}");
    let at = |second: usize| {
        format!(
            "2026-01-{:02}T00:{:02}:{:02}.000Z",
            day + 1,
            second / 60,
            second % 60
        )
    };
    let prose = "context ".repeat(message_words);
    let mut body = String::new();
    body.push_str(
        &json!({"timestamp": at(0), "type": "session_meta",
                "payload": {"id": session, "cwd": cwd, "model_provider": "openai"}})
        .to_string(),
    );
    body.push('\n');
    for message in 0..messages {
        let second = message + 1;
        let (role, kind, text) = if message % 2 == 0 {
            (
                "user",
                "user_message",
                format!("prompt {day}/{index}/{message} {prose}"),
            )
        } else {
            (
                "assistant",
                "agent_message",
                format!("reply {day}/{index}/{message} {prose}"),
            )
        };
        body.push_str(
            &json!({"timestamp": at(second), "type": "response_item",
                    "payload": {"type": "message", "role": role,
                                "content": [{"type": "input_text", "text": text}]}})
            .to_string(),
        );
        body.push('\n');
        body.push_str(
            &json!({"timestamp": at(second), "type": "event_msg",
                    "payload": {"type": kind, "message": text}})
            .to_string(),
        );
        body.push('\n');
    }
    let path = dir.join(format!(
        "rollout-2026-01-{:02}T00-00-00-{session}.jsonl",
        day + 1
    ));
    let bytes = u64::try_from(body.len()).unwrap();
    std::fs::write(&path, body).unwrap();
    let settled = SystemTime::now() - Duration::from_secs(24 * 60 * 60);
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(settled)
        .unwrap();
    bytes
}

/// A process-wide discovery hub with the preparation resources the daemon
/// mounts at bootstrap.
fn mounted_hub(cpu: &Arc<ProcessBackgroundCpuV1>) -> Arc<CodexDiscoveryHub> {
    let hub = Arc::new(CodexDiscoveryHub::default());
    hub.configure_preparation_resources(
        Arc::new(ProcessResidentMemoryV1::new(
            DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1,
        )),
        Arc::clone(cpu),
    )
    .unwrap();
    hub
}

fn ingestor(
    stores: &ProfileStores,
    home: &Path,
    hub: &Arc<CodexDiscoveryHub>,
    cpu: &Arc<ProcessBackgroundCpuV1>,
) -> ProfileSessionHistoricalIngestor {
    ProfileSessionHistoricalIngestor::new(
        stores.database.clone(),
        stores.registry.clone(),
        Arc::new(stores.identity.clone()),
        ProfileRoot::under_home(home),
        Arc::clone(hub),
        Arc::clone(cpu),
    )
}

/// The writer's cumulative work on the profile store.
#[derive(Clone, Copy, Debug, Default)]
struct WriterWork {
    committed: u64,
    rolled_back: u64,
    transaction_micros: u64,
    lock_held_micros: u64,
    commands: u64,
    rows: u64,
    statements: u64,
    fullscan_steps: u64,
    sort_steps: u64,
    vm_steps: u64,
}

impl WriterWork {
    fn read(database: &RegisteredGlobalDbLeaseV1) -> Self {
        let writer = writer_telemetry(database);
        Self {
            committed: writer.transactions.committed_transactions,
            rolled_back: writer.transactions.rolled_back_transactions,
            transaction_micros: writer.transactions.transaction_micros,
            lock_held_micros: writer.transactions.lock_held_micros,
            commands: writer.transactions.commands,
            rows: writer.transactions.rows,
            statements: writer.sqlite_vm.statements,
            fullscan_steps: writer.sqlite_vm.fullscan_steps,
            sort_steps: writer.sqlite_vm.sort_steps,
            vm_steps: writer.sqlite_vm.vm_steps,
        }
    }

    fn since(self, earlier: Self) -> Self {
        Self {
            committed: self.committed - earlier.committed,
            rolled_back: self.rolled_back - earlier.rolled_back,
            transaction_micros: self.transaction_micros - earlier.transaction_micros,
            lock_held_micros: self.lock_held_micros - earlier.lock_held_micros,
            commands: self.commands - earlier.commands,
            rows: self.rows - earlier.rows,
            statements: self.statements - earlier.statements,
            fullscan_steps: self.fullscan_steps - earlier.fullscan_steps,
            sort_steps: self.sort_steps - earlier.sort_steps,
            vm_steps: self.vm_steps - earlier.vm_steps,
        }
    }
}

/// One pass's writer work beside the store size it ran against.
#[derive(Clone, Copy, Debug)]
struct PassSample {
    pass: usize,
    database_file_bytes: u64,
    wal_file_bytes: u64,
    work: WriterWork,
}

fn wal_file_bytes(path: &Path) -> u64 {
    match std::fs::metadata(path.with_extension("db-wal")) {
        Ok(metadata) => metadata.len(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        Err(error) => panic!("cannot measure WAL file: {error}"),
    }
}

/// A per-transaction average over the committed transactions in `work`;
/// zero when nothing committed, so an idle pass reports no cost rather than
/// dividing by zero.
fn per_transaction(total: u64, work: &WriterWork) -> u64 {
    total.checked_div(work.committed).unwrap_or(0)
}

fn micros_per_transaction(work: &WriterWork) -> u64 {
    per_transaction(work.transaction_micros, work)
}

/// Runs passes until history completes, sampling the writer after each.
async fn run_to_completion(
    ingestor: &ProfileSessionHistoricalIngestor,
    database: &RegisteredGlobalDbLeaseV1,
    store: &Path,
) -> (Vec<PassSample>, WriterWork) {
    let start = WriterWork::read(database);
    let mut previous = start;
    let mut samples = Vec::new();
    let mut passes = 0;
    loop {
        passes += 1;
        let pass = ingestor.run_pass().await;
        assert!(
            passes <= MAX_PASSES,
            "history never completed; last pass {:?} units {:?}",
            pass.outcome,
            pass.provider_units
        );
        let now = WriterWork::read(database);
        eprintln!(
            "profile history pass {passes}: outcome={:?} progress={} units={:?}",
            pass.outcome, pass.made_progress, pass.provider_units
        );
        samples.push(PassSample {
            pass: passes,
            database_file_bytes: std::fs::metadata(store).unwrap().len(),
            wal_file_bytes: wal_file_bytes(store),
            work: now.since(previous),
        });
        previous = now;
        match pass.outcome {
            SessionHistoricalIngestOutcome::Complete => break,
            SessionHistoricalIngestOutcome::Pending { .. }
            | SessionHistoricalIngestOutcome::Retryable { .. } => {}
            outcome => panic!("history pass failed: {outcome:?}"),
        }
    }
    (samples, WriterWork::read(database).since(start))
}

/// Register the fixture project as an exclusion boundary for profile import.
/// The generated corpus uses a separate, unregistered cwd.
async fn register_project_root(registry: &RegisteredGlobalDbLeaseV1, project: &Path) {
    registry
        .try_upsert_project_tokens(project, 0)
        .await
        .unwrap();
    let roots = registry.try_list_project_paths().await.unwrap();
    eprintln!(
        "registered roots: {roots:?}; fixture project: {}; canonical: {:?}",
        project.display(),
        std::fs::canonicalize(project)
    );
}

/// Rollouts run in a scratch directory no project registered, as the
/// sessions the profile store owns do.
fn write_corpus(root: &Path, home: &Path, days: usize) -> (usize, u64) {
    let scratch = root.join("unregistered-scratch");
    std::fs::create_dir_all(&scratch).unwrap();
    let mut bytes = 0;
    for day in 0..days {
        for index in 0..ROLLOUTS_PER_DAY {
            bytes += write_rollout(home, &scratch, day, index);
        }
    }
    (days * ROLLOUTS_PER_DAY, bytes)
}

/// What the import left in the store, read back through SQLite: the rows
/// each table holds, so a run that admits less than its corpus says so
/// instead of measuring a smaller import.
struct StoreCensus {
    observations: u64,
    source_mutations: u64,
    projected_objects: u64,
    unprojected_mutations: u64,
    pending_projections: u64,
    projection_publications: u64,
    logical_database_bytes: u64,
}

fn census(store: &Path) -> StoreCensus {
    let connection =
        rusqlite::Connection::open_with_flags(store, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    let count = |table: &str| -> u64 {
        connection
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
            .try_into()
            .unwrap()
    };
    let page_count: u64 = connection
        .pragma_query_value(None, "page_count", |row| row.get::<_, i64>(0))
        .unwrap()
        .try_into()
        .unwrap();
    let page_size: u64 = connection
        .pragma_query_value(None, "page_size", |row| row.get::<_, i64>(0))
        .unwrap()
        .try_into()
        .unwrap();
    StoreCensus {
        observations: count("observations"),
        source_mutations: count("external_source_mutations_v1"),
        projected_objects: count("external_source_projected_objects_v2"),
        // Each generated frame has one native object and one revision. Check
        // the exact projected digest, not just two equal aggregate counts.
        unprojected_mutations: connection
            .query_row(
                "SELECT COUNT(*)
                 FROM external_source_mutations_v1 AS source
                 LEFT JOIN external_source_projected_objects_v2 AS projected
                   ON projected.binding_id = source.binding_id
                  AND projected.native_object_digest = source.native_object_digest
                  AND projected.mutation_digest = source.mutation_digest
                 WHERE projected.binding_id IS NULL",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
            .try_into()
            .unwrap(),
        pending_projections: count("external_source_pending_projections_v1"),
        projection_publications: count("external_source_projection_publications_v2"),
        logical_database_bytes: page_count.checked_mul(page_size).unwrap(),
    }
}

/// Every generated frame reaches the profile store and its projection with
/// batched transactions. Cost by import phase remains diagnostic output.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn profile_history_write_cost_covers_complete_batched_import() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().canonicalize().unwrap();
    let profile_root = root.join("profile");
    let home = root.join("home");
    let project = root.join("registered-project");
    std::fs::create_dir_all(&project).unwrap();
    let stores = ProfileStores::open(&profile_root).await;
    let database = &stores.database;
    register_project_root(&stores.registry, &project).await;
    let cpu = Arc::new(ProcessBackgroundCpuV1::new(
        std::num::NonZeroUsize::new(4).unwrap(),
    ));
    let days: usize = match std::env::var("TRACEDECAY_PROFILE_COST_DAYS") {
        Ok(value) => value.parse().expect("profile cost days must be an integer"),
        Err(std::env::VarError::NotPresent) => 4,
        Err(error) => panic!("cannot read profile cost days: {error}"),
    };
    assert!(
        (1..=31).contains(&days),
        "profile cost days must fit the generated January corpus"
    );
    let (rollouts, corpus_bytes) = write_corpus(&root, &home, days);
    let store = profile_root.join("user-sessions.db");

    let ingestor = ingestor(&stores, &home, &mounted_hub(&cpu), &cpu);
    let started = Instant::now();
    let (samples, total) = run_to_completion(&ingestor, database, &store).await;
    let import_elapsed = started.elapsed();
    ingestor.cancel();
    drop(ingestor);
    let census = census(&store);
    eprintln!(
        "store after import: observations={} source_mutations={} projected_objects={} \
         unprojected_mutations={} pending_projections={} projection_publications={} \
         logical_database_bytes={} database_file_bytes={} wal_file_bytes={} corpus_bytes={}",
        census.observations,
        census.source_mutations,
        census.projected_objects,
        census.unprojected_mutations,
        census.pending_projections,
        census.projection_publications,
        census.logical_database_bytes,
        std::fs::metadata(&store).unwrap().len(),
        wal_file_bytes(&store),
        corpus_bytes,
    );
    for sample in &samples {
        let work = &sample.work;
        eprintln!(
            "profile history pass {:>3}: database_file={:>10} B wal_file={:>10} B \
             committed={:>4} {:>6} elapsed_us/txn \
             lock={:>6} us/txn cmds={:>5}/txn rows={:>6}/txn vm={:>8}/txn fullscan={:>7}/txn sort={:>6}/txn",
            sample.pass,
            sample.database_file_bytes,
            sample.wal_file_bytes,
            work.committed,
            micros_per_transaction(work),
            per_transaction(work.lock_held_micros, work),
            per_transaction(work.commands, work),
            per_transaction(work.rows, work),
            per_transaction(work.vm_steps, work),
            per_transaction(work.fullscan_steps, work),
            per_transaction(work.sort_steps, work),
        );
    }
    eprintln!(
        "profile history import over {rollouts} rollouts: passes={} committed={} rolled_back={} \
         import_elapsed_ms={} transaction_elapsed_us={} elapsed_us/txn={}",
        samples.len(),
        total.committed,
        total.rolled_back,
        import_elapsed.as_millis(),
        total.transaction_micros,
        micros_per_transaction(&total),
    );

    // The corpus must have landed: every rollout's records are in the store
    // and every projection head settled, or the probe measured a smaller
    // import than it generated.
    let frames_per_rollout = u64::try_from(2 * MESSAGES_PER_ROLLOUT + 1).unwrap();
    let rollouts = u64::try_from(rollouts).unwrap();
    let records = rollouts * frames_per_rollout;
    assert_eq!(
        census.observations, records,
        "every generated frame must be admitted"
    );
    assert_eq!(
        census.source_mutations, records,
        "every generated frame must have a source mutation"
    );
    assert_eq!(
        census.projected_objects, records,
        "every generated frame must have a projected object"
    );
    assert_eq!(
        census.unprojected_mutations, 0,
        "every source mutation must have its exact digest projected"
    );
    assert_eq!(
        census.pending_projections, 0,
        "the import must settle every projection head"
    );
    assert!(total.committed > 0, "the import must commit its rollouts");
    assert_eq!(total.rolled_back, 0, "every import transaction must commit");
    if days >= 20 {
        assert!(
            census.logical_database_bytes >= 1_000_000_000,
            "the incident-scale run must reach 1 GB of database pages, excluding WAL copies; got {} bytes",
            census.logical_database_bytes
        );
    }

    // Batching: the projection drain settles up to 32 heads per writer
    // transaction, so the import's transactions must stay a small fraction
    // of the records it projected, not one per record.
    let txns_per_record = total.committed as f64 / records as f64;
    eprintln!("transactions per projected record: {txns_per_record:.4}");
    assert!(
        total.committed <= records / 16,
        "projection replay is not batched: {} transactions for {records} records",
        total.committed
    );

    // Compare the first and last thirds of committing passes as diagnostics.
    // These phases can contain different work and encounter different host
    // load or checkpoint I/O; their elapsed-time ratio is not an acceptance
    // gate or proof of store-size independence. Idle passes are omitted.
    let committing: Vec<&PassSample> = samples
        .iter()
        .filter(|sample| sample.work.committed > 0)
        .collect();
    let third = committing.len() / 3;
    let (mut early, mut late) = (WriterWork::default(), WriterWork::default());
    for (index, sample) in committing.iter().enumerate() {
        if index < third {
            early.committed += sample.work.committed;
            early.transaction_micros += sample.work.transaction_micros;
            early.vm_steps += sample.work.vm_steps;
        } else if index >= committing.len() - third {
            late.committed += sample.work.committed;
            late.transaction_micros += sample.work.transaction_micros;
            late.vm_steps += sample.work.vm_steps;
        }
    }
    let (early_us, late_us) = (
        micros_per_transaction(&early),
        micros_per_transaction(&late),
    );
    eprintln!(
        "diagnostic early third: {} commits, {} elapsed_us/txn, {} writer_vm/txn; \
         late third: {} commits, {} elapsed_us/txn, {} writer_vm/txn",
        early.committed,
        early_us,
        per_transaction(early.vm_steps, &early),
        late.committed,
        late_us,
        per_transaction(late.vm_steps, &late),
    );
}

/// Work each Codex ingest stage did in this process, read from production
/// spans and events. The stages narrow from provider pass to store write.
/// Physical opens and stats are not instrumented, so none of these counts is
/// a syscall count.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct CodexStageWork {
    /// `sessions.ingest.user.codex`: provider passes that ran.
    provider_passes: u64,
    /// `...codex.convergence_check`: calls that hand the loop its next
    /// pending claim. One call can stat many rollouts against the source
    /// ledger, so this is not a count of files opened or read.
    convergence_calls: u64,
    /// `...codex.admit`: claims handed to JSONL admission.
    admit_calls: u64,
    /// `transcript_admission_batch` capturing events: admissions whose
    /// reader pass finished, including zero-byte ones.
    reader_batches: u64,
    /// Bytes those reader passes consumed past their resume offsets.
    read_bytes: u64,
    /// `...admit_jsonl.capture_batch`: store writes through the admission
    /// boundary. Empty frame windows never reach it.
    capture_batches: u64,
    /// Frames the reader passes handed to admission.
    captured_frames: u64,
}

#[derive(Default)]
struct CodexPassCounts {
    next_span: AtomicU64,
    provider_passes: AtomicU64,
    convergence_calls: AtomicU64,
    admit_calls: AtomicU64,
    reader_batches: AtomicU64,
    read_bytes: AtomicU64,
    capture_batches: AtomicU64,
    captured_frames: AtomicU64,
}

impl CodexPassCounts {
    fn snapshot(&self) -> CodexStageWork {
        CodexStageWork {
            provider_passes: self.provider_passes.load(Ordering::Relaxed),
            convergence_calls: self.convergence_calls.load(Ordering::Relaxed),
            admit_calls: self.admit_calls.load(Ordering::Relaxed),
            reader_batches: self.reader_batches.load(Ordering::Relaxed),
            read_bytes: self.read_bytes.load(Ordering::Relaxed),
            capture_batches: self.capture_batches.load(Ordering::Relaxed),
            captured_frames: self.captured_frames.load(Ordering::Relaxed),
        }
    }
}

/// Count the existing production stage spans and reader events. Store writes
/// alone cannot tell an idle restart from one that re-offered, re-read, and
/// re-admitted every rollout without changing a byte.
struct CodexPassSubscriber(Arc<CodexPassCounts>);

#[derive(Default)]
struct JsonlCaptureEvent {
    admission_batch: bool,
    capturing: bool,
    bytes_consumed: Option<u64>,
    total_frames: u64,
}

impl tracing::field::Visit for JsonlCaptureEvent {
    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        match field.name() {
            "event" => self.admission_batch = value == "transcript_admission_batch",
            "phase" => self.capturing = value == "capturing",
            _ => {}
        }
    }

    fn record_u64(&mut self, field: &tracing::field::Field, value: u64) {
        match field.name() {
            "bytes_consumed" => self.bytes_consumed = Some(value),
            "total_frames" => self.total_frames = value,
            _ => {}
        }
    }

    fn record_debug(&mut self, _: &tracing::field::Field, _: &dyn std::fmt::Debug) {}
}

impl tracing::Subscriber for CodexPassSubscriber {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        metadata.is_event()
            || matches!(
                metadata.name(),
                "sessions.ingest.user.codex"
                    | "sessions.ingest.user.codex.convergence_check"
                    | "sessions.ingest.user.codex.admit"
                    | "sessions.observation.admit_jsonl.capture_batch"
            )
    }

    fn new_span(&self, attributes: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        match attributes.metadata().name() {
            "sessions.ingest.user.codex" => &self.0.provider_passes,
            "sessions.ingest.user.codex.convergence_check" => &self.0.convergence_calls,
            "sessions.ingest.user.codex.admit" => &self.0.admit_calls,
            "sessions.observation.admit_jsonl.capture_batch" => &self.0.capture_batches,
            name => panic!("unexpected counted span: {name}"),
        }
        .fetch_add(1, Ordering::Relaxed);
        tracing::span::Id::from_u64(self.0.next_span.fetch_add(1, Ordering::Relaxed) + 1)
    }

    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        let mut fields = JsonlCaptureEvent::default();
        event.record(&mut fields);
        // The batch-start event owns the byte extent. Progress events repeat
        // total_frames, but report completed_frames instead of bytes_consumed.
        if let Some(bytes) = fields
            .bytes_consumed
            .filter(|_| fields.admission_batch && fields.capturing)
        {
            self.0.reader_batches.fetch_add(1, Ordering::Relaxed);
            self.0.read_bytes.fetch_add(bytes, Ordering::Relaxed);
            self.0
                .captured_frames
                .fetch_add(fields.total_frames, Ordering::Relaxed);
        }
    }
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
}

fn settle_rollout_tree(home: &Path) {
    fn settled(path: &Path) -> bool {
        let metadata = std::fs::symlink_metadata(path).unwrap();
        RewriteWitness::NATIVE.vouches_for_unchanged_bytes(&metadata)
            && (!metadata.is_dir()
                || std::fs::read_dir(path)
                    .unwrap()
                    .all(|entry| settled(&entry.unwrap().path())))
    }
    let deadline = Instant::now() + Duration::from_secs(30);
    while !settled(&home.join(".codex")) {
        assert!(
            Instant::now() < deadline,
            "Codex change witnesses never settled"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn committed_observations(store: &Path) -> BTreeMap<String, String> {
    let connection =
        rusqlite::Connection::open_with_flags(store, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    connection
        .prepare("SELECT observation_id, observation_json FROM observations")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

fn committed_cursors(store: &Path) -> BTreeMap<String, ObservationSourceCursorV1> {
    let connection =
        rusqlite::Connection::open_with_flags(store, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    let mut cursors = BTreeMap::new();
    for row in connection
        .prepare("SELECT cursor_json FROM source_cursors")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
    {
        let cursor: ObservationSourceCursorV1 = serde_json::from_str(&row.unwrap()).unwrap();
        assert_eq!(cursor.source().provider().as_str(), "codex");
        assert_eq!(cursor.scope(), &ObservationScopeV1::Profile);
        assert!(
            cursors
                .insert(cursor.source().session_id().as_str().to_owned(), cursor)
                .is_none(),
            "each rollout must retain exactly one source cursor"
        );
    }
    cursors
}

/// Each phase runs in a new process over the same registered profile store.
/// A replacement ingestor in this process would inherit the startup cooldown
/// and could report success without checking durable coverage at all.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn profile_codex_restart_resumes_partial_import_and_skips_completed_rollouts() {
    profile_codex_restart(8, MESSAGES_PER_ROLLOUT, MESSAGE_WORDS, true).await;
}

/// Exercise the reported rollout count through a fresh profile process. Small
/// records keep the probe focused on per-file discovery and cursor overhead;
/// the separate write-cost test retains its kilobyte-scale message corpus.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn profile_codex_restart_skips_a_large_unchanged_corpus() {
    profile_codex_restart(2_010, 1, 4, false).await;
}

async fn profile_codex_restart(
    rollouts: usize,
    messages_per_rollout: usize,
    message_words: usize,
    begin_with_partial: bool,
) {
    const ROOT: &str = "TRACEDECAY_PROFILE_RESTART_TEST_ROOT";
    const PHASE: &str = "TRACEDECAY_PROFILE_RESTART_TEST_PHASE";
    const FIRST_SESSION: &str = "019a0000-0000-7000-8000-000000000000";
    const APPENDED_MESSAGE: &str = "appended after the idle profile restart";

    if let Some(root) = std::env::var_os(ROOT) {
        let root = PathBuf::from(root);
        let phase = std::env::var(PHASE).unwrap();
        let counts = Arc::new(CodexPassCounts::default());
        tracing::subscriber::set_global_default(CodexPassSubscriber(Arc::clone(&counts))).unwrap();
        let profile_root = root.join("profile");
        let home = root.join("home");
        let stores = ProfileStores::open(&profile_root).await;
        let database = &stores.database;
        let registry = &stores.registry;
        if matches!(phase.as_str(), "partial" | "import") {
            register_project_root(registry, &root.join("registered-project")).await;
        }
        let cpu = Arc::new(ProcessBackgroundCpuV1::new(
            std::num::NonZeroUsize::new(4).unwrap(),
        ));
        let hub = mounted_hub(&cpu);
        let store = profile_root.join("user-sessions.db");
        if phase == "partial" {
            // Exercise the existing bounded provider entry point so this
            // process exits after committing only a prefix of one rollout.
            // No production budget or cursor is changed by the fixture.
            let rollouts = CodexSource::with_home(&home)
                .discover_transcript_paths_bounded(TranscriptDiscoveryBounds::default_walk())
                .expect("bounded Codex fixture discovery")
                .report
                .paths;
            let first_rollout = std::fs::read(rollouts.first().unwrap()).unwrap();
            // The reader finishes a valid record across a nominal byte cap.
            // Align the grant to a record boundary in the generated rollouts;
            // discovery need not emit them in the same directory order.
            let partial_bytes = first_rollout
                .iter()
                .enumerate()
                .find_map(|(offset, byte)| {
                    (offset + 1 >= 64 * 1024 && *byte == b'\n').then_some(offset + 1)
                })
                .unwrap();
            assert!(
                rollouts.iter().all(|path| {
                    let rollout = std::fs::read(path).unwrap();
                    partial_bytes < rollout.len() && rollout[partial_bytes - 1] == b'\n'
                }),
                "every rollout must share the complete partial-byte boundary"
            );
            let mut bounds = default_ingest_pass_bounds();
            bounds.bytes_per_unit = u64::try_from(partial_bytes).unwrap();
            bounds.bytes_per_pass = bounds.bytes_per_unit;
            let authority = GlobalDbSessionIngestAuthority::new(database.clone())
                .with_background_cpu(Arc::clone(&cpu));
            let shard = &database.binding().shard_id;
            let pass = with_transcript_source_profile(
                ProfileRoot::under_home(&home),
                ingest_user_global_sources_for_provider_with_roots_bounded(
                    (&shard.brain_id, &shard.profile_id, &authority),
                    &profile_root,
                    Some(SessionProvider::Codex),
                    registry.try_list_project_paths().await.unwrap(),
                    bounds,
                    &ObservationCancellation::default(),
                    None,
                ),
            )
            .await;
            assert_eq!(pass.failures.len(), 1, "partial import failed: {pass:?}");
            assert_eq!(pass.failures[0].reason_code, "ingest_pass_backpressured");
            assert!(pass.failures[0].retryable);
            assert!(!pass.coverage.is_complete());
            assert!(pass.byte_bounds_enforced);
            let partial = census(&store);
            assert!(
                partial.observations > 0
                    && partial.observations < (2 * messages_per_rollout + 1) as u64,
                "the first process must commit a strict prefix of one rollout"
            );
            assert_eq!(partial.source_mutations, partial.observations);
            assert_eq!(partial.projected_objects, partial.observations);
            assert_eq!(partial.unprojected_mutations, 0);
            assert_eq!(partial.pending_projections, 0);
            let stages = counts.snapshot();
            assert_eq!(
                stages.captured_frames, partial.observations,
                "the bounded pass must capture only its committed prefix"
            );
            assert!(
                stages.capture_batches > 0 && stages.capture_batches <= stages.captured_frames,
                "the committed prefix must reach the store through capture batches: {stages:?}"
            );
            let cursors = committed_cursors(&store);
            assert_eq!(cursors.len(), 1);
            assert!(cursors.values().all(|cursor| cursor.position() > 0));
            assert!(stages.provider_passes > 0);
            return;
        }
        let retained_observations = committed_observations(&store);
        let retained_count = u64::try_from(retained_observations.len()).unwrap();
        let retained_cursors = committed_cursors(&store);
        let retained_position: u64 = retained_cursors
            .values()
            .map(ObservationSourceCursorV1::position)
            .sum();
        if phase == "resume" {
            assert!(
                !retained_observations.is_empty()
                    && retained_observations.len() < 2 * messages_per_rollout + 1,
                "the second process must reopen the committed partial import"
            );
            assert_eq!(retained_cursors.len(), 1);
        }
        let ingestor = ingestor(&stores, &home, &hub, &cpu);
        let started = Instant::now();
        let (_, work) = run_to_completion(&ingestor, database, &store).await;
        let elapsed = started.elapsed();
        ingestor.cancel();

        let stages = counts.snapshot();
        let captured = stages.captured_frames;
        assert!(
            stages.provider_passes > 0,
            "the {phase} process must execute the Codex provider"
        );
        assert!(
            stages.capture_batches <= captured && stages.admit_calls <= stages.convergence_calls,
            "each capture batch carries a frame and each admission follows a claim: {stages:?}"
        );
        eprintln!(
            "profile restart phase={phase} rollouts={rollouts} stages={stages:?} \
             elapsed_ms={} writer={work:?}",
            elapsed.as_millis()
        );
        assert_eq!(work.rolled_back, 0, "no {phase} transaction may roll back");
        if matches!(phase.as_str(), "restart" | "restart_after_append") {
            // A durably complete profile must stop before every stage, not
            // just before the store: no claim, no admission, no reader pass,
            // no bytes, no capture, and so no write.
            assert_eq!(
                stages,
                CodexStageWork {
                    provider_passes: stages.provider_passes,
                    ..CodexStageWork::default()
                },
                "an unchanged restart must not touch any rollout"
            );
            assert_eq!(
                work.committed, 0,
                "an unchanged restart must commit nothing"
            );
        } else {
            assert!(matches!(phase.as_str(), "import" | "resume" | "append"));
            assert!(
                stages.convergence_calls > 0 && stages.capture_batches > 0 && work.committed > 0,
                "the {phase} process must admit real work: {stages:?}"
            );
        }
        let census = census(&store);
        let has_append = matches!(phase.as_str(), "append" | "restart_after_append");
        let expected = u64::try_from(rollouts * (2 * messages_per_rollout + 1)).unwrap()
            + u64::from(has_append);
        assert_eq!(
            captured,
            expected - retained_count,
            "the fresh process must capture only frames beyond its durable cursors"
        );
        assert_eq!(census.observations, expected);
        assert_eq!(census.source_mutations, expected);
        assert_eq!(census.projected_objects, expected);
        assert_eq!(census.unprojected_mutations, 0);
        assert_eq!(census.pending_projections, 0);
        let observations = committed_observations(&store);
        for (id, retained) in retained_observations {
            assert_eq!(
                observations.get(&id),
                Some(&retained),
                "restart must preserve the exact previously committed observation"
            );
        }
        let cursors = committed_cursors(&store);
        assert_eq!(cursors.len(), rollouts);
        if matches!(
            phase.as_str(),
            "restart" | "append" | "restart_after_append"
        ) {
            // The readers must consume exactly the bytes the durable cursors
            // advanced: a re-read of the settled prefix would show here even
            // when it admits no frame.
            let advanced = cursors
                .values()
                .map(ObservationSourceCursorV1::position)
                .sum::<u64>()
                .checked_sub(retained_position)
                .expect("durable cursors never move backward");
            assert_eq!(
                stages.read_bytes, advanced,
                "the {phase} readers must consume only the bytes beyond the cursors"
            );
        }
        if phase == "append" {
            assert_eq!(
                (captured, stages.capture_batches),
                (1, 1),
                "one appended frame must be admitted through exactly one capture"
            );
        }
        for (session, retained) in retained_cursors {
            let cursor = cursors.get(&session).unwrap();
            assert!(cursor.checked_cmp(&retained).unwrap().is_ge());
            assert_eq!(cursor.file_identity(), retained.file_identity());
            if phase == "resume" {
                assert!(cursor.position() > retained.position());
            }
        }
        for index in 0..rollouts {
            let day = index % 2;
            let session = format!("019a0000-0000-7000-8000-{day:04}{index:08}");
            let path = home.join(format!(
                ".codex/sessions/2026/01/{:02}/rollout-2026-01-{:02}T00-00-00-{session}.jsonl",
                day + 1,
                day + 1
            ));
            assert_eq!(
                cursors.get(&session).unwrap().position(),
                std::fs::metadata(path).unwrap().len(),
                "every rollout must finish at its own exact byte frontier"
            );
        }
        let connection = rusqlite::Connection::open_with_flags(
            &store,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let appended: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM lcm_raw_messages
             WHERE provider = 'codex' AND session_id = ?1 AND content = ?2",
                rusqlite::params![FIRST_SESSION, APPENDED_MESSAGE],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            appended,
            i64::from(has_append),
            "the appended text must project exactly once into its own session"
        );
        return;
    }

    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().canonicalize().unwrap();
    let home = root.join("home");
    let scratch = root.join("unregistered-scratch");
    std::fs::create_dir_all(&scratch).unwrap();
    std::fs::create_dir_all(root.join("registered-project")).unwrap();
    for index in 0..rollouts {
        write_rollout_with_shape(
            &home,
            &scratch,
            index % 2,
            index,
            messages_per_rollout,
            message_words,
        );
    }
    settle_rollout_tree(&home);
    let thread = std::thread::current();
    let test = thread.name().unwrap();
    let phases = if begin_with_partial {
        ["partial", "resume", "restart", "append"]
    } else {
        ["import", "restart", "append", "restart_after_append"]
    };
    for phase in phases {
        if phase == "append" {
            let path = home.join(format!(
                ".codex/sessions/2026/01/01/rollout-2026-01-01T00-00-00-{FIRST_SESSION}.jsonl"
            ));
            let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
            writeln!(
                file,
                "{}",
                json!({"timestamp": "2026-01-01T00:05:00.000Z", "type": "event_msg",
                "payload": {"type": "agent_message", "message": APPENDED_MESSAGE}})
            )
            .unwrap();
            drop(file);
            settle_rollout_tree(&home);
        }
        let output = Command::new(std::env::current_exe().unwrap())
            .args([test, "--exact", "--test-threads=1", "--nocapture"])
            .env(ROOT, &root)
            .env(PHASE, phase)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "profile history {phase} failed:\n{stdout}\n{stderr}"
        );
        eprintln!("{stderr}");
    }
}
