//! Fresh-process coverage of the native providers named in #4756.
//!
//! The bounded fixture complements the large Codex writer-cost probe. It
//! proves durable continuation and quiet restarts without pretending to
//! reproduce the reporter's compressed or historical provider corpus.

use std::io::Write as _;
use std::sync::Mutex;

use super::*;

const CLAUDE_SESSION: &str = "mixed-claude";
const PI_SESSION: &str = "5f0c2a8e-3b1d-4c7e-9a2f-6d8e1b4c7a90";
const OPENCODE_SESSION: &str = "ses_mixed";
const CODEX_SESSION: &str = "019a0000-0000-7000-8000-000000000000";
const APPEND_MARKER: &str = "fresh native message after mixed history restart";
const PROVIDERS: [&str; 4] = ["claude", "codex", "opencode", "pi"];

#[derive(Default)]
struct AdmissionCounts {
    next_span: AtomicU64,
    passes: Mutex<BTreeMap<String, u64>>,
    records: Mutex<BTreeMap<String, u64>>,
}

struct AdmissionSubscriber(Arc<AdmissionCounts>);

#[derive(Default)]
struct CaptureFields {
    provider: Option<String>,
    records: u64,
}

impl tracing::field::Visit for CaptureFields {
    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        if field.name() == "provider" {
            self.provider = Some(value.to_owned());
        }
    }

    fn record_u64(&mut self, field: &tracing::field::Field, value: u64) {
        if field.name() == "records" {
            self.records = value;
        }
    }

    fn record_debug(&mut self, _: &tracing::field::Field, _: &dyn std::fmt::Debug) {}
}

impl tracing::Subscriber for AdmissionSubscriber {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        matches!(
            metadata.name(),
            "usecases.admission.capture_observation"
                | "usecases.admission.capture_observations"
                | "sessions.ingest.user.claude"
                | "sessions.ingest.user.codex"
                | "sessions.ingest.user.opencode"
                | "sessions.ingest.user.pi"
        )
    }

    fn new_span(&self, attributes: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        let name = attributes.metadata().name();
        if let Some(provider) = name.strip_prefix("sessions.ingest.user.") {
            *self
                .0
                .passes
                .lock()
                .unwrap()
                .entry(provider.to_owned())
                .or_default() += 1;
        } else {
            let mut fields = CaptureFields::default();
            attributes.record(&mut fields);
            if fields.records > 0 {
                let provider = fields.provider.expect("capture identifies its provider");
                assert!(PROVIDERS.contains(&provider.as_str()), "{provider}");
                *self.0.records.lock().unwrap().entry(provider).or_default() += fields.records;
            }
        }
        tracing::span::Id::from_u64(self.0.next_span.fetch_add(1, Ordering::Relaxed) + 1)
    }

    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn event(&self, _: &tracing::Event<'_>) {}
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
}

fn jsonl_paths(home: &Path, cwd: &Path) -> [(&'static str, PathBuf); 3] {
    let pi_directory = format!(
        "--{}--",
        cwd.to_string_lossy()
            .trim_start_matches('/')
            .replace(['/', '\\', ':'], "-")
    );
    [
        (
            "claude",
            home.join(".claude/projects/project-scope")
                .join(format!("{CLAUDE_SESSION}.jsonl")),
        ),
        (
            "codex",
            home.join(".codex/sessions/2026/01/01")
                .join(format!("rollout-2026-01-01T00-00-00-{CODEX_SESSION}.jsonl")),
        ),
        (
            "pi",
            home.join(".pi/agent/sessions")
                .join(pi_directory)
                .join(format!("2026-01-01T00-00-00-000Z_{PI_SESSION}.jsonl")),
        ),
    ]
}

fn opencode_path(home: &Path) -> PathBuf {
    home.join(if cfg!(target_os = "macos") {
        "Library/Application Support/opencode/opencode.db"
    } else {
        ".local/share/opencode/opencode.db"
    })
}

fn claude_record(cwd: &Path, index: usize, text: &str) -> serde_json::Value {
    json!({
        "type": "user",
        "sessionId": CLAUDE_SESSION,
        "uuid": format!("mixed-claude-{index:04}"),
        "timestamp": "2026-01-01T00:00:01.000Z",
        "cwd": cwd,
        "message": {"role": "user", "content": text},
    })
}

fn pi_record(index: usize, text: &str) -> serde_json::Value {
    json!({
        "type": "message",
        "id": format!("e{index:07x}"),
        "parentId": index.checked_sub(1).map(|previous| format!("e{previous:07x}")),
        "timestamp": "2026-01-01T00:00:01.000Z",
        "message": {"role": "user", "content": text, "timestamp": 1767225601000_i64},
    })
}

fn insert_opencode_message(connection: &rusqlite::Connection, index: usize, text: &str) {
    let message = format!("msg_mixed_{index:04}");
    let created = i64::try_from(index + 1).unwrap();
    connection
        .execute(
            "INSERT INTO message(id, session_id, time_created, data) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![
                message,
                OPENCODE_SESSION,
                created,
                json!({"role": "user", "time": {"created": created}}).to_string()
            ],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO part(id, message_id, session_id, data) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![
                format!("part_mixed_{index:04}"),
                message,
                OPENCODE_SESSION,
                json!({"type": "text", "text": text}).to_string()
            ],
        )
        .unwrap();
}

fn write_native_inputs(home: &Path, cwd: &Path) {
    // Reuse the same native shapes exercised by the provider golden fixtures.
    write_rollout(home, cwd, 0, 0);
    for (provider, path) in jsonl_paths(home, cwd) {
        if provider == "codex" {
            continue;
        }
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = std::fs::File::create(path).unwrap();
        if provider == "pi" {
            writeln!(
                file,
                "{}",
                json!({
                    "type": "session", "version": 3, "id": PI_SESSION,
                    "timestamp": "2026-01-01T00:00:00.000Z", "cwd": cwd,
                })
            )
            .unwrap();
        }
        for index in 0..MESSAGES_PER_ROLLOUT {
            let text = format!(
                "mixed {provider} {index:04} {}",
                "context ".repeat(MESSAGE_WORDS)
            );
            let record = if provider == "claude" {
                claude_record(cwd, index, &text)
            } else {
                pi_record(index, &text)
            };
            writeln!(file, "{record}").unwrap();
        }
    }

    let path = opencode_path(home);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut connection = rusqlite::Connection::open(path).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE session (
                id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL
             );
             CREATE TABLE message (
                id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
                time_created INTEGER NOT NULL, data BLOB NOT NULL
             );
             CREATE INDEX message_session_time_created_id_idx
                ON message(session_id, time_created, id);
             CREATE TABLE part (
                id TEXT PRIMARY KEY, message_id TEXT NOT NULL,
                session_id TEXT NOT NULL, data BLOB NOT NULL
             );
             CREATE INDEX part_message_id_id_idx ON part(message_id, id);",
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO session(id, directory) VALUES (?1, ?2)",
            rusqlite::params![OPENCODE_SESSION, cwd.to_string_lossy()],
        )
        .unwrap();
    let transaction = connection.transaction().unwrap();
    for index in 0..MESSAGES_PER_ROLLOUT {
        let text = format!(
            "mixed opencode {index:04} {}",
            "context ".repeat(MESSAGE_WORDS)
        );
        insert_opencode_message(&transaction, index, &text);
    }
    transaction.commit().unwrap();
    connection.close().unwrap();
}

fn append_native_inputs(home: &Path, cwd: &Path) {
    for (provider, path) in jsonl_paths(home, cwd) {
        let record = match provider {
            "claude" => claude_record(cwd, MESSAGES_PER_ROLLOUT, APPEND_MARKER),
            "pi" => pi_record(MESSAGES_PER_ROLLOUT, APPEND_MARKER),
            "codex" => json!({
                "timestamp": "2026-01-01T00:05:00.000Z", "type": "event_msg",
                "payload": {
                    "type": "item_completed",
                    "item": {
                        "type": "UserMessage", "id": "mixed-codex-append",
                        "content": [{"type": "text", "text": APPEND_MARKER}],
                    },
                },
            }),
            _ => unreachable!(),
        };
        let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
        writeln!(file, "{record}").unwrap();
    }
    let mut connection = rusqlite::Connection::open(opencode_path(home)).unwrap();
    let transaction = connection.transaction().unwrap();
    insert_opencode_message(&transaction, MESSAGES_PER_ROLLOUT, APPEND_MARKER);
    transaction.commit().unwrap();
    connection.close().unwrap();
}

fn settle_native_inputs(home: &Path, cwd: &Path) {
    settle_rollout_tree(home);
    let mut paths: Vec<PathBuf> = jsonl_paths(home, cwd)
        .into_iter()
        .map(|(_, path)| path)
        .collect();
    paths.push(opencode_path(home));
    let deadline = Instant::now() + Duration::from_secs(30);
    while paths.iter().any(|path| {
        let metadata = std::fs::symlink_metadata(path).unwrap();
        !RewriteWitness::native_path_stamp(
            path,
            &metadata,
            tracedecay_private_fs::ChangeClockReading::now(),
        )
        .is_settled()
    }) {
        assert!(
            Instant::now() < deadline,
            "native source witnesses never settled"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn expected_records(appended: bool) -> BTreeMap<String, u64> {
    let messages = u64::try_from(MESSAGES_PER_ROLLOUT).unwrap();
    [
        ("claude", messages),
        ("codex", 2 * messages + 1),
        ("opencode", messages),
        ("pi", messages + 1),
    ]
    .into_iter()
    .map(|(provider, records)| (provider.to_owned(), records + u64::from(appended)))
    .collect()
}

fn observation_counts(observations: &BTreeMap<String, String>) -> BTreeMap<String, u64> {
    let mut counts = BTreeMap::new();
    for record in observations.values() {
        let record: serde_json::Value = serde_json::from_str(record).unwrap();
        let provider = record["identity"]["source"]["provider"].as_str().unwrap();
        *counts.entry(provider.to_owned()).or_default() += 1;
    }
    counts
}

fn provider_cursors(store: &Path) -> BTreeMap<String, ObservationSourceCursorV1> {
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
        assert_eq!(cursor.scope(), &ObservationScopeV1::Profile);
        assert!(
            cursors
                .insert(cursor.source().provider().as_str().to_owned(), cursor)
                .is_none(),
            "the fixture has exactly one source per provider"
        );
    }
    cursors
}

fn assert_complete_native_frontiers(store: &Path, home: &Path, cwd: &Path, appended: bool) {
    let cursors = provider_cursors(store);
    assert_eq!(cursors.len(), PROVIDERS.len());
    for (provider, path) in jsonl_paths(home, cwd) {
        assert_eq!(
            cursors[provider].position(),
            std::fs::metadata(path).unwrap().len(),
            "{provider} must finish at its exact byte frontier"
        );
    }
    let connection =
        rusqlite::Connection::open_with_flags(store, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    for key in [
        "host-frontier://opencode/sql-rowid/v1",
        "host-frontier://opencode/part-rowid/v1",
    ] {
        let frontier: i64 = connection
            .query_row(
                "SELECT byte_offset FROM parse_offsets WHERE file_path = ?1",
                [key],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            u64::try_from(frontier).unwrap(),
            MESSAGES_PER_ROLLOUT as u64 + u64::from(appended)
        );
    }
    let rewrite: i64 = connection
        .query_row(
            "SELECT byte_offset FROM parse_offsets
             WHERE file_path = 'host-frontier://opencode/rewrite-rowid/v1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        rewrite, -1,
        "the registered SQLite store must retain completion"
    );
    for provider in PROVIDERS {
        let coverage: (i64, i64) = connection
            .query_row(
                "SELECT file_id, byte_offset FROM parse_offsets WHERE file_path = ?1",
                [format!("host-coverage://{provider}/v1")],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(coverage, (1, 0), "{provider} must have complete coverage");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mixed_profile_history_resumes_and_stays_idle_after_restart() {
    const ROOT: &str = "TRACEDECAY_MIXED_RESTART_TEST_ROOT";
    const PHASE: &str = "TRACEDECAY_MIXED_RESTART_TEST_PHASE";
    if let Some(root) = std::env::var_os(ROOT) {
        let root = PathBuf::from(root);
        let phase = std::env::var(PHASE).unwrap();
        let counts = Arc::new(AdmissionCounts::default());
        tracing::subscriber::set_global_default(AdmissionSubscriber(Arc::clone(&counts))).unwrap();
        let profile_root = root.join("profile");
        let home = root.join("home");
        let cwd = root.join("unregistered-scratch");
        let runtime = HostAdmissionTestRuntimeV1::profile(&profile_root)
            .await
            .unwrap();
        let database = runtime
            .registered_database_lease(HostAdmissionScope::Profile)
            .unwrap();
        let registry = runtime.profile_registry_lease();
        let store = profile_root.join("user-sessions.db");
        let cpu = Arc::new(ProcessBackgroundCpuV1::new(
            std::num::NonZeroUsize::new(4).unwrap(),
        ));
        let hub = mounted_hub(&cpu);
        if phase == "partial" {
            register_project_root(&registry, &root.join("registered-project")).await;
            let authority = GlobalDbSessionIngestAuthority::new(database.clone())
                .with_background_cpu(Arc::clone(&cpu));
            let shard = &database.binding().shard_id;
            for (name, provider) in [
                ("claude", SessionProvider::Claude),
                ("codex", SessionProvider::Codex),
                ("opencode", SessionProvider::OpenCode),
                ("pi", SessionProvider::Pi),
            ] {
                let grant = jsonl_paths(&home, &cwd)
                    .into_iter()
                    .find(|(provider, _)| *provider == name)
                    .map_or(64 * 1024, |(_, path)| {
                        std::fs::read(path)
                            .unwrap()
                            .iter()
                            .enumerate()
                            .find_map(|(offset, byte)| {
                                (offset + 1 >= 64 * 1024 && *byte == b'\n').then_some(offset + 1)
                            })
                            .unwrap()
                    });
                let mut bounds = default_ingest_pass_bounds();
                bounds.bytes_per_unit = u64::try_from(grant).unwrap();
                bounds.bytes_per_pass = bounds.bytes_per_unit;
                let before = WriterWork::read(&database);
                let pass = with_transcript_source_profile(
                    ProfileRoot::under_home(&home),
                    ingest_user_global_sources_for_provider_with_roots_bounded(
                        (&shard.brain_id, &shard.profile_id, &authority),
                        &profile_root,
                        Some(provider),
                        registry.try_list_project_paths().await.unwrap(),
                        bounds,
                        &ObservationCancellation::default(),
                        None,
                    ),
                )
                .await;
                assert!(!pass.coverage.is_complete(), "{name}: {pass:?}");
                assert!(pass.byte_bounds_enforced);
                assert!(
                    pass.failures.iter().all(|failure| {
                        failure.retryable && failure.reason_code == "ingest_pass_backpressured"
                    }),
                    "{name}: {pass:?}"
                );
                let observed = observation_counts(&committed_observations(&store));
                let committed = observed.get(name).copied().unwrap_or(0);
                assert!(committed > 0 && committed < expected_records(false)[name]);
                assert_eq!(
                    counts
                        .records
                        .lock()
                        .unwrap()
                        .get(name)
                        .copied()
                        .unwrap_or(0),
                    committed,
                    "{name} must admit only its committed prefix"
                );
                eprintln!(
                    "mixed partial provider={name} records={committed} writer={:?}",
                    WriterWork::read(&database).since(before)
                );
            }
            let partial = census(&store);
            assert_eq!(partial.source_mutations, partial.observations);
            assert_eq!(partial.projected_objects, partial.observations);
            assert_eq!(partial.unprojected_mutations, 0);
            assert_eq!(partial.pending_projections, 0);
            assert_eq!(provider_cursors(&store).len(), PROVIDERS.len());
            return;
        }

        let retained = committed_observations(&store);
        let prior_counts = observation_counts(&retained);
        let prior_cursors = provider_cursors(&store);
        assert_eq!(prior_counts.len(), PROVIDERS.len());
        let ingestor = ingestor(&profile_root, &database, &registry, &home, &hub, &cpu);
        let started = Instant::now();
        let (_, work) = run_to_completion(&ingestor, &database, &store).await;
        ingestor.cancel();
        let records = counts.records.lock().unwrap().clone();
        let passes = counts.passes.lock().unwrap().clone();
        eprintln!(
            "mixed phase={phase} elapsed_ms={} passes={passes:?} records={records:?} writer={work:?}",
            started.elapsed().as_millis()
        );
        assert_eq!(work.rolled_back, 0);
        let idle = matches!(phase.as_str(), "restart" | "restart_after_append");
        let appended = matches!(phase.as_str(), "append" | "restart_after_append");
        let expected = expected_records(appended);
        for provider in PROVIDERS {
            assert!(passes.get(provider).copied().unwrap_or(0) > 0);
            let captured = records.get(provider).copied().unwrap_or(0);
            let new_records = expected[provider] - prior_counts[provider];
            if phase == "append" && provider == "opencode" {
                // Changed native content still reconciles old records.
                // Duplicate batches can require one scalar CAS-recovery
                // replay because duplicates do not advance the cursor.
                let bound = new_records + 2 * prior_counts[provider];
                assert!(captured >= new_records && captured <= bound);
            } else {
                assert_eq!(
                    captured, new_records,
                    "{provider} must not replay its durable prefix in phase {phase}"
                );
            }
        }
        if idle {
            assert_eq!(work.committed, 0, "an unchanged restart must write nothing");
        } else {
            assert!(matches!(phase.as_str(), "resume" | "append"));
            assert!(work.committed > 0);
        }
        let observations = committed_observations(&store);
        assert_eq!(observation_counts(&observations), expected);
        for (id, content) in retained {
            assert_eq!(observations.get(&id), Some(&content));
        }
        let complete = census(&store);
        let expected_total: u64 = expected.values().sum();
        assert_eq!(complete.observations, expected_total);
        assert_eq!(complete.source_mutations, expected_total);
        assert_eq!(complete.projected_objects, expected_total);
        assert_eq!(complete.unprojected_mutations, 0);
        assert_eq!(complete.pending_projections, 0);
        assert_complete_native_frontiers(&store, &home, &cwd, appended);
        let cursors = provider_cursors(&store);
        for (provider, before) in prior_cursors {
            let after = &cursors[&provider];
            assert_eq!(after.source(), before.source());
            if idle {
                assert_eq!(after, &before);
            } else if provider == "opencode" {
                assert!(after.position() >= before.position());
            } else {
                assert!(after.checked_cmp(&before).unwrap().is_gt());
                assert_eq!(after.file_identity(), before.file_identity());
            }
        }
        let connection = rusqlite::Connection::open_with_flags(
            &store,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        for (provider, session) in [
            ("claude", CLAUDE_SESSION),
            ("codex", CODEX_SESSION),
            ("opencode", OPENCODE_SESSION),
            ("pi", PI_SESSION),
        ] {
            let matches: i64 = connection
                .query_row(
                    "SELECT COUNT(*) FROM lcm_raw_messages
                     WHERE provider = ?1 AND session_id = ?2 AND content = ?3",
                    rusqlite::params![provider, session, APPEND_MARKER],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(matches, i64::from(appended), "{provider} append is exact");
        }
        return;
    }

    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().canonicalize().unwrap();
    let home = root.join("home");
    let cwd = root.join("unregistered-scratch");
    std::fs::create_dir_all(&cwd).unwrap();
    std::fs::create_dir_all(root.join("registered-project")).unwrap();
    write_native_inputs(&home, &cwd);
    settle_native_inputs(&home, &cwd);
    let thread = std::thread::current();
    let test = thread.name().unwrap();
    for phase in [
        "partial",
        "resume",
        "restart",
        "append",
        "restart_after_append",
    ] {
        if phase == "append" {
            append_native_inputs(&home, &cwd);
            settle_native_inputs(&home, &cwd);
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
            "mixed history {phase} failed:\n{stdout}\n{stderr}"
        );
        eprintln!("{stderr}");
    }
}
