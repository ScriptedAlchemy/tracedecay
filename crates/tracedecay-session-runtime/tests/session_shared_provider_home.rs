//! What the standalone history pass reads and writes when T3 Code runs the
//! same providers on this machine.
//!
//! T3 launches Claude with `CLAUDE_CODE_ENTRYPOINT=t3-code` and Codex with the
//! `T3 Code` originator, and records every turn those processes run in its own
//! thread history. The hosted plugin reads only those T3 records, so the only
//! component that can read a provider home twice is this standalone pass. The
//! fixture writes T3 and standalone sessions, plus a T3 session continued in
//! the Claude CLI, into disposable homes. It counts the files the pass walks,
//! the bytes it reads, the records it offers, its durable writes and the
//! retained records per session, with T3 sharing the daemon's home and with
//! T3 configured for its own provider home.

#![cfg(target_os = "linux")]

#[path = "support/session_store_read_cost.rs"]
pub mod support;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};
use support::{DrainFixture, process_read_bytes, session_store_path};
use tracedecay_contracts::ProfileIdentityReadPort;
use tracedecay_domain::{BrainId, UserProfileId};
use tracedecay_global_db::tests::harness::writer_telemetry;
use tracedecay_private_fs::RewriteWitness;
use tracedecay_process_resources::background_cpu::ProcessBackgroundCpuV1;
use tracedecay_process_resources::resident_memory::{
    DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1, ProcessResidentMemoryV1,
};
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_session_runtime::session_temporal_refresh_scheduler::ProjectSessionHistoricalIngestor;
use tracedecay_session_runtime::session_temporal_refresh_scheduler::history::{
    SessionHistoricalIngestOutcome, SessionHistoricalIngestor,
};
use tracedecay_sessions::admission::HostAdmissionScope;
use tracedecay_sessions::runtime::hosts::codex::CodexDiscoveryHub;

const T3_CLAUDE: &str = "0b8a7f8e-0000-4000-8000-000000000001";
const CLI_CLAUDE: &str = "0b8a7f8e-0000-4000-8000-000000000002";
const RESUMED_CLAUDE: &str = "0b8a7f8e-0000-4000-8000-000000000003";
const T3_CODEX: &str = "019a0000-0000-7000-8000-000000000001";
const CLI_CODEX: &str = "019a0000-0000-7000-8000-000000000002";
const T3_LINES: usize = 64;
/// A separate T3 home holds more text than the whole pass otherwise reads,
/// so reading any of it would show in the process's read bytes.
const SEPARATE_T3_LINES: usize = 4_096;
const T3_LINE_BYTES: usize = 16 * 1024;
const CLI_LINES: usize = 3;
const RESUMED_T3_LINES: usize = 2;
const RESUMED_CLI_LINES: usize = 3;
const MAX_PASSES: usize = 64;

fn claude_line(session: &str, index: usize, cwd: &Path, entrypoint: &str, text: &str) -> Value {
    json!({
        "type": "user",
        "sessionId": session,
        "uuid": format!("{session}-{index:04}"),
        "timestamp": format!("2026-01-01T00:{:02}:{:02}.000Z", index / 60, index % 60),
        "cwd": cwd,
        "entrypoint": entrypoint,
        "message": {"role": "user", "content": text},
    })
}

fn write_lines(path: &Path, lines: impl IntoIterator<Item = Value>) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let body: String = lines.into_iter().map(|line| format!("{line}\n")).collect();
    std::fs::write(path, body).unwrap();
}

fn claude_transcript(home: &Path, session: &str) -> PathBuf {
    home.join(".claude/projects/fixture-project")
        .join(format!("{session}.jsonl"))
}

fn codex_rollout(home: &Path, session: &str) -> PathBuf {
    home.join(".codex/sessions/2026/01/01")
        .join(format!("rollout-2026-01-01T00-00-00-{session}.jsonl"))
}

fn write_t3_sessions(home: &Path, cwd: &Path, lines: usize) {
    let filler = "t".repeat(T3_LINE_BYTES);
    write_lines(
        &claude_transcript(home, T3_CLAUDE),
        (0..lines).map(|index| {
            claude_line(
                T3_CLAUDE,
                index,
                cwd,
                "t3-code",
                &format!("{index} {filler}"),
            )
        }),
    );
    write_codex(home, T3_CODEX, cwd, "T3 Code");
}

fn write_standalone_sessions(home: &Path, cwd: &Path) {
    write_lines(
        &claude_transcript(home, CLI_CLAUDE),
        (0..CLI_LINES)
            .map(|index| claude_line(CLI_CLAUDE, index, cwd, "cli", &format!("cli {index}"))),
    );
    write_codex(home, CLI_CODEX, cwd, "codex_cli_rs");
}

/// A session started in T3 and continued with `claude --resume` in a
/// terminal. Claude appends the CLI turns to the same transcript under its
/// own entrypoint, and T3 never records them.
fn write_resumed_session(home: &Path, cwd: &Path) {
    let t3 = (0..RESUMED_T3_LINES).map(|index| {
        claude_line(
            RESUMED_CLAUDE,
            index,
            cwd,
            "t3-code",
            &format!("in t3 {index}"),
        )
    });
    let cli = (RESUMED_T3_LINES..RESUMED_T3_LINES + RESUMED_CLI_LINES).map(|index| {
        claude_line(
            RESUMED_CLAUDE,
            index,
            cwd,
            "cli",
            &format!("continued outside t3 {index}"),
        )
    });
    write_lines(&claude_transcript(home, RESUMED_CLAUDE), t3.chain(cli));
}

fn write_codex(home: &Path, session: &str, cwd: &Path, originator: &str) {
    let at = |second: usize| format!("2026-01-01T00:00:{second:02}.000Z");
    write_lines(
        &codex_rollout(home, session),
        [
            json!({"timestamp": at(0), "type": "session_meta", "payload": {
                "id": session, "cwd": cwd, "originator": originator, "model_provider": "openai"}}),
            json!({"timestamp": at(1), "type": "event_msg",
                   "payload": {"type": "user_message", "message": format!("prompt {originator}")}}),
            json!({"timestamp": at(2), "type": "event_msg",
                   "payload": {"type": "agent_message", "message": format!("reply {originator}")}}),
        ],
    );
}

fn files_under(root: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries {
            let path = entry.unwrap().path();
            if path.is_dir() {
                pending.push(path);
            } else {
                files.push(path);
            }
        }
    }
    files
}

/// Backdate every transcript and wait until the discovery witness vouches
/// for it, so each pass observes the same corpus on every filesystem.
fn settle(home: &Path) {
    let settled_at = SystemTime::now() - Duration::from_secs(24 * 60 * 60);
    for path in files_under(home) {
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(settled_at)
            .unwrap();
    }
    let deadline = Instant::now() + Duration::from_secs(30);
    while files_under(home).iter().any(|path| {
        !RewriteWitness::NATIVE
            .vouches_for_unchanged_bytes(&std::fs::symlink_metadata(path).unwrap())
    }) {
        assert!(
            Instant::now() < deadline,
            "transcripts under {} never settled",
            home.display()
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[derive(Debug, Default)]
struct Measurement {
    /// Transcript files under the daemon's home: what discovery walks.
    files_walked: usize,
    passes: usize,
    read_bytes: u64,
    /// Provider runs projected into the store.
    records_offered: u64,
    durable_transactions: u64,
    /// Retained observations per provider session.
    retained: BTreeMap<String, i64>,
}

struct FixtureIdentity {
    profile_root: PathBuf,
    brain_id: BrainId,
    profile_id: UserProfileId,
}

impl ProfileIdentityReadPort for FixtureIdentity {
    fn profile_root(&self) -> &Path {
        &self.profile_root
    }
    fn brain_id(&self) -> &BrainId {
        &self.brain_id
    }
    fn profile_id(&self) -> &UserProfileId {
        &self.profile_id
    }
}

/// The daemon's project history ingestor over `daemon_home`, with the
/// process-wide resources it mounts at bootstrap. Each call is a fresh
/// daemon process over the same store.
fn daemon(fixture: &DrainFixture, daemon_home: &Path) -> ProjectSessionHistoricalIngestor {
    let database = fixture
        .runtime
        .registered_database_lease(HostAdmissionScope::Project)
        .unwrap();
    let cpu = Arc::new(ProcessBackgroundCpuV1::new(
        std::num::NonZeroUsize::new(4).unwrap(),
    ));
    let hub = Arc::new(CodexDiscoveryHub::default());
    hub.configure_preparation_resources(
        Arc::new(ProcessResidentMemoryV1::new(
            DEFAULT_PROCESS_RESIDENT_MEMORY_LIMIT_V1,
        )),
        Arc::clone(&cpu),
    )
    .unwrap();
    let shard = &database.binding().shard_id;
    ProjectSessionHistoricalIngestor::new(
        database.clone(),
        Arc::new(FixtureIdentity {
            profile_root: fixture._tmp.path().join("profile"),
            brain_id: shard.brain_id.clone(),
            profile_id: shard.profile_id.clone(),
        }),
        fixture.project.clone(),
        fixture.project_id.clone(),
        ProfileRoot::under_home(daemon_home),
        hub,
        cpu,
    )
}

/// Runs a fresh daemon's history passes until history completes.
async fn standalone(fixture: &DrainFixture, daemon_home: &Path) -> Measurement {
    let database = fixture
        .runtime
        .registered_database_lease(HostAdmissionScope::Project)
        .unwrap();
    let ingestor = daemon(fixture, daemon_home);
    let mut measurement = Measurement {
        files_walked: files_under(daemon_home).len(),
        ..Measurement::default()
    };
    let read_before = process_read_bytes();
    let writes_before = writer_telemetry(&database)
        .transactions
        .committed_transactions;
    loop {
        measurement.passes += 1;
        assert!(
            measurement.passes <= MAX_PASSES,
            "history never completed: {measurement:?}"
        );
        let pass = ingestor.run_pass().await;
        measurement.records_offered += pass
            .provider_units
            .values()
            .map(|units| units.units_projected)
            .sum::<u64>();
        match pass.outcome {
            SessionHistoricalIngestOutcome::Complete => break,
            SessionHistoricalIngestOutcome::Pending { .. }
            | SessionHistoricalIngestOutcome::Retryable { .. } => {}
            outcome => panic!("history pass failed: {outcome:?}"),
        }
    }
    ingestor.cancel();
    measurement.read_bytes = process_read_bytes() - read_before;
    measurement.durable_transactions = writer_telemetry(&database)
        .transactions
        .committed_transactions
        - writes_before;
    measurement.retained = retained_by_session(fixture);
    measurement
}

fn retained_by_session(fixture: &DrainFixture) -> BTreeMap<String, i64> {
    let Ok(connection) = rusqlite::Connection::open_with_flags(
        session_store_path(fixture),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) else {
        return BTreeMap::new();
    };
    connection
        .prepare(
            "SELECT json_extract(observation_json, '$.identity.source.session_id'), COUNT(*)
             FROM observations GROUP BY 1",
        )
        .unwrap()
        .query_map([], |row| {
            let session: Option<String> = row.get(0)?;
            Ok((session.unwrap_or_default(), row.get(1)?))
        })
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

fn expected(sessions: &[(&str, usize)]) -> BTreeMap<String, i64> {
    sessions
        .iter()
        .map(|(session, records)| ((*session).to_owned(), i64::try_from(*records).unwrap()))
        .collect()
}

/// Codex keeps `session_meta` as a record beside its two messages.
const CODEX_RECORDS: usize = 3;
const T3_TRANSCRIPT_BYTES: u64 = (T3_LINES * T3_LINE_BYTES) as u64;
const SEPARATE_T3_TRANSCRIPT_BYTES: u64 = (SEPARATE_T3_LINES * T3_LINE_BYTES) as u64;

/// T3 and the daemon share `~/.claude` and `~/.codex`. The pass reads T3's
/// transcripts, so the walk and its I/O overlap T3's own records, but it
/// retains each provider record exactly once in the daemon's session store.
/// A restart writes nothing, and the turns continued outside T3 are retained.
/// The hosted plugin keeps its records in T3's storage and never opens this
/// store, so this test does not claim anything about hosted writes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shared_home_retains_each_t3_and_standalone_record_once() {
    let fixture = DrainFixture::open().await;
    let home = fixture._tmp.path().join("home");
    write_t3_sessions(&home, &fixture.project, T3_LINES);
    write_standalone_sessions(&home, &fixture.project);
    write_resumed_session(&home, &fixture.project);
    settle(&home);

    let both = standalone(&fixture, &home).await;
    let restart = standalone(&fixture, &home).await;
    eprintln!("shared provider home: both={both:?} restart={restart:?}");

    let records = expected(&[
        (T3_CLAUDE, T3_LINES),
        (CLI_CLAUDE, CLI_LINES),
        (RESUMED_CLAUDE, RESUMED_T3_LINES + RESUMED_CLI_LINES),
        (T3_CODEX, CODEX_RECORDS),
        (CLI_CODEX, CODEX_RECORDS),
    ]);
    assert_eq!(
        both.retained, records,
        "each record is retained exactly once"
    );
    assert_eq!(restart.retained, records, "a restart retains no duplicate");
    assert_eq!(restart.durable_transactions, 0, "a restart writes nothing");
    assert!(
        both.read_bytes >= T3_TRANSCRIPT_BYTES,
        "a shared home makes the pass read at least T3's transcript: {both:?}"
    );
}

/// T3 runs its provider instances with their own `CLAUDE_CONFIG_DIR` and
/// `CODEX_HOME`. The pass never walks that home, so it reads and writes
/// nothing T3 wrote, and standalone sessions are captured as before.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_separate_t3_home_is_never_walked() {
    let fixture = DrainFixture::open().await;
    let daemon_home = fixture._tmp.path().join("home");
    let t3_home = fixture._tmp.path().join("t3-provider-home");
    write_t3_sessions(&t3_home, &fixture.project, SEPARATE_T3_LINES);
    write_standalone_sessions(&daemon_home, &fixture.project);
    settle(&daemon_home);
    settle(&t3_home);

    let standalone_only = standalone(&fixture, &daemon_home).await;
    eprintln!("separate provider homes: standalone={standalone_only:?}");

    assert_eq!(
        standalone_only.retained,
        expected(&[(CLI_CLAUDE, CLI_LINES), (CLI_CODEX, CODEX_RECORDS)]),
    );
    assert_eq!(standalone_only.files_walked, 2);
    assert!(
        standalone_only.read_bytes < SEPARATE_T3_TRANSCRIPT_BYTES,
        "the pass must not read T3's separate home: {standalone_only:?}"
    );
}
