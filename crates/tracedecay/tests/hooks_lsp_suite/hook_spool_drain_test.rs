//! Capture-only hook callbacks append to the per-host spool, publish their
//! delivery receipts, and exit without contacting the daemon. These journeys
//! pin that a spooled event or receipt reaches the daemon promptly: while the
//! project is open, and after a daemon restart that left it behind, without
//! any other client opening the project.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::json;
use tracedecay_domain::canonical_text::sha256_hex;
use tracedecay_domain::{
    DeliveryChannelIdentityV1, DeliveryEventClassV1, DeliverySettlementAttemptV1,
    DeliverySettlementOutcomeV1, DeliverySettlementV1, DeliverySurfaceFamilyV1,
    NativeHostIdentityV1,
};
use tracedecay_hooks::{
    HOOK_SYNCHRONOUS_BUDGET, HookDeliveryReceiptWriterV1, HookDeliveryRetentionV1,
    HookDeliverySourceReceiptV1, hook_delivery_receipt_spool_root,
};
use tracedecay_runtime_core::config::DB_FILENAME;
use tracedecay_runtime_core::logging::format_daemon_log_line;
use tracedecay_runtime_core::path_safety::{canonical_existing_identity, plain_host_path};
use tracedecay_runtime_core::storage::{STORE_MANIFEST_FILENAME, default_profile_sharded_layout};

use crate::common::{
    git_program, spawn_tracedecay_daemon, spawn_tracedecay_daemon_logged,
    tracedecay_command_with_home,
};

/// Well under the replay consumer's 30 s interval sweep, so a drain inside it
/// can only come from the append wake or the startup open.
const PROMPT_DRAIN: Duration = Duration::from_secs(10);

fn init_git_project(home: &Path) -> PathBuf {
    let project = home.join("project");
    std::fs::create_dir_all(project.join("src")).unwrap();
    std::fs::write(
        project.join("Cargo.toml"),
        "[package]\nname = \"spool-drain-fixture\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    )
    .unwrap();
    std::fs::write(project.join("src/lib.rs"), "pub fn drained() {}\n").unwrap();
    let git = git_program();
    for args in [
        &["init", "-q", "-b", "main"][..],
        &["config", "user.email", "test@tracedecay.dev"][..],
        &["config", "user.name", "TraceDecay Test"][..],
        &["add", "."][..],
        &["commit", "-q", "-m", "fixture"][..],
    ] {
        assert!(
            Command::new(&git)
                .args(args)
                .current_dir(&project)
                .status()
                .unwrap()
                .success()
        );
    }
    project
}

fn tracedecay(home: &Path, project: &Path, args: &[&str]) {
    let output = tracedecay_command_with_home(home)
        .args(args)
        .current_dir(project)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "tracedecay {args:?} failed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

/// One Cursor `afterFileEdit` through the capture fast path, as the host
/// invokes it.
fn capture_edit(home: &Path, project: &Path, generation: &str) {
    let event = json!({
        "hook_event_name": "afterFileEdit",
        "conversation_id": "spool-drain-conversation",
        "generation_id": generation,
        "model": "auto",
        "session_id": "spool-drain-conversation",
        "cursor_version": "1.7.0",
        "transcript_path": project.join(".cursor-transcript.jsonl"),
        "file_path": project.join("src/lib.rs"),
        "edits": [{ "old_string": "pub fn drained() {}", "new_string": generation }],
        "workspace_roots": [project],
    });
    run_hook(home, project, "hook-cursor-after-file-edit", &event);
}

/// Runs `command` as the host invokes it and requires it to succeed.
fn run_hook(home: &Path, project: &Path, command: &str, event: &serde_json::Value) {
    let mut child = tracedecay_command_with_home(home)
        .arg(command)
        .current_dir(project)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(event.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert_eq!(
        output.status.code(),
        Some(0),
        "{command} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// One Cursor `stop` through the capture fast path; it spools the event and
/// publishes the hook's delivery receipt.
fn capture_stop(home: &Path, project: &Path, generation: &str) {
    let event = json!({
        "conversation_id": "spool-drain-conversation",
        "generation_id": generation,
        "hook_event_name": "stop",
        "model": "auto",
        "status": "completed",
        "loop_count": 0,
        "workspace_roots": [project],
    });
    run_hook(home, project, "hook-cursor-stop", &event);
}

fn published_receipts(receipts: &Path) -> Vec<PathBuf> {
    let mut published = std::fs::read_dir(receipts).map_or_default(|entries| {
        entries
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.ends_with(".delivery.v1.json"))
            })
            .collect::<Vec<_>>()
    });
    published.sort();
    published
}

/// Seconds until the Cursor receipt spool is empty again, or `None` when it
/// still holds a receipt at `limit`.
fn receipt_drain_latency(receipts: &Path, limit: Duration) -> Option<Duration> {
    latency_until(limit, || published_receipts(receipts).is_empty())
}

fn publish(receipts: &Path, receipt: &HookDeliverySourceReceiptV1) {
    assert_eq!(
        HookDeliveryReceiptWriterV1::open_within(receipts, HOOK_SYNCHRONOUS_BUDGET)
            .unwrap()
            .retain(receipt),
        Ok(HookDeliveryRetentionV1::Published)
    );
}

fn spooled_bytes(records: &Path) -> u64 {
    std::fs::metadata(records).map_or(0, |metadata| metadata.len())
}

/// Seconds until the Cursor spool's records file is empty again, or `None`
/// when it is still holding records at `limit`.
fn drain_latency(records: &Path, limit: Duration) -> Option<Duration> {
    latency_until(limit, || spooled_bytes(records) == 0)
}

/// The project's `hook_replay` status section, read through the daemon as
/// an agent reads it.
fn hook_replay_status(home: &Path, project: &Path) -> serde_json::Value {
    let output = tracedecay_command_with_home(home)
        .args(["tool", "tracedecay_status", "--json"])
        .current_dir(project)
        .output()
        .unwrap();
    let envelope: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap_or_else(|_| {
        panic!(
            "tracedecay_status must answer JSON\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    });
    envelope["structuredContent"]["hook_replay"].clone()
}

/// The `hook_replay` status once it reads `expected`, or the last reading
/// at `limit`.
fn await_hook_replay_status(
    home: &Path,
    project: &Path,
    expected: &serde_json::Value,
    limit: Duration,
) -> serde_json::Value {
    let started = Instant::now();
    loop {
        let status = hook_replay_status(home, project);
        if &status == expected || started.elapsed() >= limit {
            return status;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn latency_until(limit: Duration, drained: impl Fn() -> bool) -> Option<Duration> {
    let started = Instant::now();
    while started.elapsed() < limit {
        if drained() {
            return Some(started.elapsed());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}

#[test]
fn spooled_capture_events_drain_promptly_while_open_and_after_a_restart() {
    let home = tempfile::TempDir::new().unwrap();
    let home = home.path().canonicalize().unwrap();
    let project = init_git_project(&home);
    let daemon = spawn_tracedecay_daemon(&home);
    tracedecay(&home, &project, &["init"]);
    let layout = default_profile_sharded_layout(&project, &home.join(".tracedecay")).unwrap();
    let records = layout
        .data_root
        .join("hook-v2-spool/cursor-desktop/records.v1.bin");

    // Open project: the consumer drains on the append wake, not the sweep.
    capture_edit(&home, &project, "open-1");
    capture_edit(&home, &project, "open-2");
    assert!(
        drain_latency(&records, PROMPT_DRAIN).is_some(),
        "spooled events on an open project must drain within {PROMPT_DRAIN:?}, not the 30 s sweep"
    );

    // Daemon down: captures still land in the spool.
    drop(daemon);
    for index in 0..5 {
        capture_edit(&home, &project, &format!("restart-{index}"));
    }
    assert!(
        spooled_bytes(&records) > 0,
        "captures made while the daemon was down must spool"
    );

    // Restart with no client opening the project: the daemon opens it itself.
    let _daemon = spawn_tracedecay_daemon(&home);
    assert!(
        drain_latency(&records, PROMPT_DRAIN).is_some(),
        "records spooled across a restart must drain within {PROMPT_DRAIN:?} without another client"
    );

    // The project the daemon opened for its spool keeps draining new appends.
    capture_edit(&home, &project, "after-restart");
    assert!(
        drain_latency(&records, PROMPT_DRAIN).is_some(),
        "an append after the restart must drain within {PROMPT_DRAIN:?}"
    );
}

#[test]
fn graphless_stores_are_opened_only_when_they_hold_spooled_hooks() {
    let home = tempfile::TempDir::new().unwrap();
    let home = home.path().canonicalize().unwrap();
    let profile = home.join(".tracedecay");
    let project = init_git_project(&home);
    let empty = home.join("empty");
    std::fs::create_dir_all(empty.join("src")).unwrap();
    std::fs::write(empty.join("src/lib.rs"), "pub fn empty() {}\n").unwrap();
    let daemon = spawn_tracedecay_daemon(&home);
    tracedecay(&home, &project, &["init"]);
    tracedecay(&home, &empty, &["init"]);
    let data_root = default_profile_sharded_layout(&project, &profile)
        .unwrap()
        .data_root;
    let empty_data_root = default_profile_sharded_layout(&empty, &profile)
        .unwrap()
        .data_root;
    assert!(
        empty_data_root.is_dir(),
        "init must create the second project's store before it is removed"
    );
    let records = data_root.join("hook-v2-spool/cursor-desktop/records.v1.bin");

    drop(daemon);
    for index in 0..3 {
        capture_edit(&home, &project, &format!("graphless-{index}"));
    }
    assert!(
        spooled_bytes(&records) > 0,
        "captures made while the daemon was down must spool"
    );
    for entry in std::fs::read_dir(&data_root).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap();
        if name.starts_with(DB_FILENAME) || name == STORE_MANIFEST_FILENAME {
            std::fs::remove_file(&path).unwrap();
        }
    }
    std::fs::remove_dir_all(&empty_data_root).unwrap();

    let log = home.join("daemon.log");
    let _daemon = spawn_tracedecay_daemon_logged(&home, &log, |_| {});
    let refused = |log: &str| {
        log.lines().any(|line| {
            line.contains("event=project_server_warmup outcome=error")
                && line.contains(&format!("project={}", project.display()))
                && line.contains("run 'tracedecay init' first")
        })
    };
    assert!(
        latency_until(PROMPT_DRAIN, || {
            refused(&std::fs::read_to_string(&log).unwrap_or_default())
        })
        .is_some(),
        "the daemon must open a graphless store holding spooled hooks and report why it cannot drain: {}",
        std::fs::read_to_string(&log).unwrap()
    );
    assert!(
        spooled_bytes(&records) > 0,
        "a refused open must leave the spooled records in place"
    );
    assert!(
        !empty_data_root.exists(),
        "a registered store with no graph, manifest, or spooled hook must not be recreated"
    );

    tracedecay(&home, &project, &["init"]);
    assert!(
        drain_latency(&records, PROMPT_DRAIN).is_some(),
        "records spooled for a graphless store must drain within {PROMPT_DRAIN:?} once init restores its graph"
    );
}

#[test]
fn a_failed_receipt_drain_is_reported_on_status_and_clears_when_the_spool_drains() {
    let home = tempfile::TempDir::new().unwrap();
    let home = home.path().canonicalize().unwrap();
    let project = init_git_project(&home);
    let daemon = spawn_tracedecay_daemon(&home);
    tracedecay(&home, &project, &["init"]);
    drop(daemon);
    let layout = default_profile_sharded_layout(&project, &home.join(".tracedecay")).unwrap();
    let receipts =
        hook_delivery_receipt_spool_root(&layout.data_root, NativeHostIdentityV1::CursorDesktop);
    drop(HookDeliveryReceiptWriterV1::open_within(&receipts, HOOK_SYNCHRONOUS_BUDGET).unwrap());
    let corrupt = receipts.join(format!("{:032x}.delivery.v1.json", 7));
    std::fs::write(&corrupt, b"not a delivery receipt").unwrap();

    // Keep replay running while the dependent orchestrator is unmounted:
    // otherwise the Stop can settle before its waiting status is observed.
    let hold = home.join("hold-after-independent-owners");
    let entered = PathBuf::from(format!("{}.entered", hold.display()));
    std::fs::write(&hold, b"hold").unwrap();
    let log = home.join("daemon.log");
    let mut daemon = spawn_tracedecay_daemon_logged(&home, &log, |command| {
        command.env("TRACEDECAY_TEST_HOLD_AFTER_INDEPENDENT_OWNERS", &hold);
    });
    // Owner mounting is fixture preparation, like daemon readiness. The
    // test timeout bounds a stalled mount; the drain waits below measure
    // replay behavior only after its existing owner gate has been reached.
    while !entered.is_file() {
        let status = daemon.try_wait().unwrap();
        assert!(
            status.is_none(),
            "daemon exited before replay mounted ({status:?}): {}",
            std::fs::read_to_string(&log).unwrap()
        );
        std::thread::sleep(Duration::from_millis(50));
    }

    let failed = json!({
        "status": "failed",
        "failures": [{
            "host": "cursor_desktop",
            "spool": "delivery_receipts",
            "cause": "hook delivery receipt spool is corrupt",
        }],
    });
    assert_eq!(
        await_hook_replay_status(&home, &project, &failed, PROMPT_DRAIN),
        failed
    );
    assert!(
        corrupt.is_file(),
        "a receipt the drain could not settle stays durable"
    );

    // Once the spool is readable again, the next publication drains it and
    // the failure clears.
    std::fs::remove_file(&corrupt).unwrap();
    capture_stop(&home, &project, "after-repair");
    let repair_started = Instant::now();
    // Status describes the last sweep, which may precede this receipt's publication.
    assert!(
        receipt_drain_latency(&receipts, PROMPT_DRAIN).is_some(),
        "the receipt published after repair must drain within {PROMPT_DRAIN:?}"
    );
    // The stop's receipt settles, but its producer work still awaits this
    // fixture's unmounted hook orchestrator.
    let recovered = json!({
        "status": "waiting",
        "waiting": [{
            "host": "cursor_desktop",
            "spool": "pending_work",
            "cause": "1 pending producer work obligation(s) remain unresolved; the first awaits the project's hook orchestrator. Open the originating checkout and run tracedecay sync to reconcile its code index.",
        }],
    });
    assert_eq!(
        await_hook_replay_status(
            &home,
            &project,
            &recovered,
            PROMPT_DRAIN.saturating_sub(repair_started.elapsed()),
        ),
        recovered
    );
    assert_eq!(published_receipts(&receipts), Vec::<PathBuf>::new());
    std::fs::remove_file(&hold).unwrap();
}

#[test]
fn a_receipt_spool_root_that_is_not_a_directory_is_reported_on_status() {
    let home = tempfile::TempDir::new().unwrap();
    let home = home.path().canonicalize().unwrap();
    let project = init_git_project(&home);
    let _daemon = spawn_tracedecay_daemon(&home);
    tracedecay(&home, &project, &["init"]);
    // The initial sweep opens spool lock files. Replace the directory only
    // after replay has completed that sweep on the mounted project.
    let drained = json!({ "status": "drained" });
    assert_eq!(
        await_hook_replay_status(&home, &project, &drained, PROMPT_DRAIN),
        drained
    );
    let layout = default_profile_sharded_layout(&project, &home.join(".tracedecay")).unwrap();
    let receipts =
        hook_delivery_receipt_spool_root(&layout.data_root, NativeHostIdentityV1::CursorDesktop);
    if receipts.exists() {
        std::fs::remove_dir_all(&receipts).unwrap();
    }
    std::fs::create_dir_all(receipts.parent().unwrap()).unwrap();
    std::fs::write(&receipts, b"not a receipt spool").unwrap();
    capture_edit(&home, &project, "after-unsafe-root");

    let failed = json!({
        "status": "failed",
        "failures": [{
            "host": "cursor_desktop",
            "spool": "delivery_receipts",
            "cause": "hook delivery receipt spool path is unsafe",
        }],
    });
    assert_eq!(
        await_hook_replay_status(&home, &project, &failed, PROMPT_DRAIN),
        failed
    );
    assert!(
        receipts.is_file(),
        "the drain must not replace the unusable root"
    );
}

/// A receipt backlog larger than one drain batch settles in back-to-back
/// sweeps, and status reads `drained` only once none is left. Stage valid
/// receipt-only deliveries so unrelated end-of-turn producer backpressure
/// cannot turn a receipt-batch regression into a producer-work retry test.
#[test]
fn a_receipt_backlog_beyond_one_batch_drains_without_waiting_for_the_sweep() {
    const BACKLOG: usize = 65;
    let home = tempfile::TempDir::new().unwrap();
    let home = home.path().canonicalize().unwrap();
    let project = init_git_project(&home);
    let daemon = spawn_tracedecay_daemon(&home);
    tracedecay(&home, &project, &["init"]);
    drop(daemon);

    let layout = default_profile_sharded_layout(&project, &home.join(".tracedecay")).unwrap();
    let receipts =
        hook_delivery_receipt_spool_root(&layout.data_root, NativeHostIdentityV1::CursorDesktop);
    let now = tracedecay_runtime_core::tracedecay::utc_now_or_one();
    let held = (0..BACKLOG)
        .map(|index| {
            HookDeliverySourceReceiptV1::new(DeliverySettlementV1 {
                attempt: DeliverySettlementAttemptV1 {
                    owner_event_id: format!("hook:native:receipt-backlog-{index}"),
                    event_class: DeliveryEventClassV1::Activity,
                    channel: DeliveryChannelIdentityV1 {
                        surface: DeliverySurfaceFamilyV1::Hook,
                        channel_ref: "hook:cursor_desktop:receipt-backlog".to_owned(),
                    },
                    eligible: 1,
                    valid_at: now,
                    attempted_at: now,
                },
                outcome: DeliverySettlementOutcomeV1::Delivered,
                settled_at: now,
                drop_reason: None,
            })
            .expect("valid hook delivery receipt")
        })
        .collect::<Vec<_>>();
    let unique = held
        .iter()
        .map(|receipt| receipt.receipt_id)
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        unique.len(),
        BACKLOG,
        "every receipt has a distinct identity"
    );
    for receipt in &held {
        publish(&receipts, receipt);
    }
    assert_eq!(
        published_receipts(&receipts).len(),
        BACKLOG,
        "all receipts must be durable before the daemon restarts"
    );

    let log = home.join("receipt-backlog-daemon.log");
    let _daemon = spawn_tracedecay_daemon_logged(&home, &log, |_| {});
    assert!(
        receipt_drain_latency(&receipts, PROMPT_DRAIN).is_some(),
        "a {BACKLOG}-receipt backlog must drain within {PROMPT_DRAIN:?}, not one batch per 30 s sweep; {} left\ndaemon log:\n{}",
        published_receipts(&receipts).len(),
        std::fs::read_to_string(&log).unwrap()
    );
    let drained = json!({ "status": "drained" });
    assert_eq!(
        await_hook_replay_status(&home, &project, &drained, PROMPT_DRAIN),
        drained,
        "daemon log:\n{}",
        std::fs::read_to_string(&log).unwrap()
    );
}

#[test]
fn delivery_receipts_drain_promptly_after_the_last_append_and_after_a_restart() {
    let home = tempfile::TempDir::new().unwrap();
    let home = home.path().canonicalize().unwrap();
    let project = init_git_project(&home);
    let daemon = spawn_tracedecay_daemon(&home);
    tracedecay(&home, &project, &["init"]);
    let layout = default_profile_sharded_layout(&project, &home.join(".tracedecay")).unwrap();
    let records = layout
        .data_root
        .join("hook-v2-spool/cursor-desktop/records.v1.bin");
    let receipts =
        hook_delivery_receipt_spool_root(&layout.data_root, NativeHostIdentityV1::CursorDesktop);

    // Two real stops while the daemon is down; their receipts are held back
    // so each can be published when no capture append will follow it.
    drop(daemon);
    capture_stop(&home, &project, "receipt-open");
    capture_stop(&home, &project, "receipt-restart");
    let held = published_receipts(&receipts)
        .into_iter()
        .map(|path| {
            let receipt = serde_json::from_slice::<HookDeliverySourceReceiptV1>(
                &std::fs::read(&path).unwrap(),
            )
            .unwrap();
            std::fs::remove_file(&path).unwrap();
            receipt
        })
        .collect::<Vec<_>>();
    assert_eq!(held.len(), 2, "each stop publishes one delivery receipt");

    // The restart drains the stops' events; the consumer then idles.
    let daemon = spawn_tracedecay_daemon(&home);
    assert!(
        drain_latency(&records, PROMPT_DRAIN).is_some(),
        "the stops' events must drain within {PROMPT_DRAIN:?}"
    );
    std::thread::sleep(Duration::from_secs(1));

    // A receipt published after the last append wakes the drain itself.
    publish(&receipts, &held[0]);
    assert!(
        receipt_drain_latency(&receipts, PROMPT_DRAIN).is_some(),
        "a receipt published after the last append must drain within {PROMPT_DRAIN:?}, not the 30 s sweep"
    );

    // A receipt left over a restart, with no spooled event beside it, opens
    // its project at startup.
    drop(daemon);
    publish(&receipts, &held[1]);
    let _daemon = spawn_tracedecay_daemon(&home);
    assert!(
        receipt_drain_latency(&receipts, PROMPT_DRAIN).is_some(),
        "a receipt spooled across a restart must drain within {PROMPT_DRAIN:?} without another client"
    );

    // The native output writer can see the same event after its receipt was
    // acknowledged. Its logical key survives, while the new callback time
    // must not replace the durable settlement's first timestamps.
    let mut retry = held[0].settlement.clone();
    retry.attempt.valid_at.0 += 1;
    retry.attempt.attempted_at.0 += 1;
    retry.settled_at.0 += 1;
    let retry = HookDeliverySourceReceiptV1::new(retry).unwrap();
    assert_eq!(retry.receipt_id, held[0].receipt_id);
    publish(&receipts, &retry);
    assert!(
        receipt_drain_latency(&receipts, PROMPT_DRAIN).is_some(),
        "an acknowledged exact output retry must replay its durable settlement"
    );
    // Receipts and records drain. Admitted edits' producer work waits for the
    // hook orchestrator, which mounts only once a code-index generation is
    // complete: before then the sweep reports waiting, afterwards it drains.
    // Which one a run sees, and how many edits are owed, depends on timing, so
    // either outcome passes and only the shape of the waiting entries is
    // asserted.
    let settled = |status: &serde_json::Value| {
        status["status"] == "drained"
            || (status["status"] == "waiting"
                && status["waiting"].as_array().is_some_and(|entries| {
                    !entries.is_empty()
                        && entries.iter().all(|entry| {
                            entry["host"] == "cursor_desktop"
                                && entry["spool"] == "pending_work"
                                && entry["cause"].as_str().is_some_and(|cause| {
                                    cause.contains("awaits the project's hook orchestrator")
                                        && cause.ends_with(
                                            "run tracedecay sync to reconcile its code index.",
                                        )
                                })
                        })
                }))
    };
    let started = Instant::now();
    let status = loop {
        let status = hook_replay_status(&home, &project);
        if settled(&status) || started.elapsed() >= PROMPT_DRAIN {
            break status;
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    assert!(settled(&status), "{status}");
}

/// One Claude `PostToolUse` Write of `src/lib.rs` in `checkout`, as the host
/// invokes it, and the `hook_completed` disposition reason it recorded.
fn claude_edit(home: &Path, checkout: &Path, data_root: &Path, tool_use_id: &str) -> String {
    let mut event: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../crates/tracedecay-hooks/fixtures/host_events/claude/post_tool_use_write.json"
    ))
    .unwrap();
    let file = checkout.join("src/lib.rs");
    event["cwd"] = json!(checkout);
    event["tool_use_id"] = json!(tool_use_id);
    event["prompt_id"] = json!(tool_use_id);
    event["tool_input"]["file_path"] = json!(file);
    event["tool_response"]["filePath"] = json!(file);
    run_hook(home, checkout, "hook-claude-post-tool-use", &event);
    let rows = std::fs::read_to_string(data_root.join("hook_analytics.jsonl")).unwrap();
    let completed = rows
        .lines()
        .rev()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
        .find(|row| row["event"] == "hook_completed" && row["hook_name"] == "PostToolUse")
        .expect("the edit hook records its completion");
    completed["disposition"]["reason_code"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn bound_worktrees(data_root: &Path) -> usize {
    std::fs::read_dir(data_root.join("hook-configurations")).map_or(0, Iterator::count)
}

fn admitted_edit_sequence(log: &str, root: &Path) -> Option<u64> {
    let marker = format_daemon_log_line(
        "hook_file_edit_admitted",
        &[
            ("project", root.display().to_string()),
            (
                "paths_digest",
                sha256_hex(format!("{:?}", [Path::new("src").join("lib.rs")]).as_bytes()),
            ),
        ],
    );
    let prefix = format!("{marker} seq=");
    log.lines()
        .filter_map(|line| line.strip_prefix(prefix.as_str())?.parse::<u64>().ok())
        .find(|sequence| *sequence > 0)
}

#[test]
fn an_edit_in_a_never_opened_linked_worktree_binds_it_and_reaches_the_daemon() {
    let home = tempfile::TempDir::new().unwrap();
    let home = home.path().canonicalize().unwrap();
    let project = init_git_project(&home);
    let daemon = spawn_tracedecay_daemon(&home);
    tracedecay(&home, &project, &["init"]);
    let data_root = default_profile_sharded_layout(&project, &home.join(".tracedecay"))
        .unwrap()
        .data_root;
    let worktree = project.join(".claude/worktrees/agent-x");
    let other_worktree = project.join(".claude/worktrees/agent-y");
    for (root, branch) in [(&worktree, "agent-x"), (&other_worktree, "agent-y")] {
        assert!(
            Command::new(git_program())
                .args(["worktree", "add", "-q", "-b", branch])
                .arg(plain_host_path(root))
                .current_dir(&project)
                .status()
                .unwrap()
                .success()
        );
        std::fs::write(root.join("src/lib.rs"), "pub fn edited_in_worktree() {}\n").unwrap();
    }
    let canonical_roots =
        [&worktree, &other_worktree].map(|root| canonical_existing_identity(root).unwrap());
    assert_eq!(
        bound_worktrees(&data_root),
        1,
        "only the main checkout is bound"
    );

    drop(daemon);
    let hold = home.join("hold-after-core");
    let entered = PathBuf::from(format!("{}.entered", hold.display()));
    std::fs::write(&hold, b"hold").unwrap();
    let log = home.join("daemon.log");
    let _daemon = spawn_tracedecay_daemon_logged(&home, &log, |command| {
        command.env("TRACEDECAY_TEST_HOLD_AFTER_CORE_PUBLISH", &hold);
    });
    let first = claude_edit(&home, &worktree, &data_root, "toolu_unbound_first");
    assert!(
        matches!(
            first.as_str(),
            "hook_v2_accepted" | "hook_v2_catchup_required"
        ),
        "the unbound callback must report its acknowledgement outcome, got {first}: {}\n{}",
        std::fs::read_to_string(&log).unwrap(),
        std::fs::read_to_string(data_root.join("hook_analytics.jsonl")).unwrap()
    );
    assert!(
        latency_until(PROMPT_DRAIN, || entered.is_file()).is_some(),
        "the ordinary project open must reach the existing core publication hold: {}",
        std::fs::read_to_string(&log).unwrap()
    );
    assert!(
        hold.is_file(),
        "the first edit reached core publication while full publication is held"
    );
    let completion_deadline = Instant::now() + PROMPT_DRAIN;
    let second = claude_edit(
        &home,
        &other_worktree,
        &data_root,
        "toolu_other_unbound_first",
    );
    assert!(
        matches!(
            second.as_str(),
            "hook_v2_accepted" | "hook_v2_catchup_required"
        ),
        "the second unbound callback must report its acknowledgement outcome, got {second}"
    );
    // A callback's fixed acknowledgement budget can expire while the daemon
    // still commits its already-received event. Do not resubmit either edit:
    // require its exact root/path receipt from the canonical broker before
    // releasing full publication. Bindings alone cannot prove admission.
    assert!(
        latency_until(
            completion_deadline.saturating_duration_since(Instant::now()),
            || {
                let admitted = std::fs::read_to_string(&log).unwrap();
                canonical_roots
                    .iter()
                    .all(|root| admitted_edit_sequence(&admitted, root).is_some())
            },
        )
        .is_some(),
        "both first edits must have exact durable receipts before releasing publication (first={first}, second={second}): {}",
        std::fs::read_to_string(&log).unwrap(),
    );
    let admitted = std::fs::read_to_string(&log).unwrap();
    for line in admitted
        .lines()
        .filter(|line| line.contains("event=hook_file_edit_admitted"))
    {
        assert!(
            !line.contains("src/lib.rs"),
            "admission evidence must not expose edited filenames: {line}"
        );
    }
    let sequences = canonical_roots
        .each_ref()
        .map(|root| admitted_edit_sequence(&admitted, root).unwrap());
    assert_ne!(
        sequences[0], sequences[1],
        "each linked-worktree edit must have its own committed broker record"
    );
    // The first open retains process-wide capacity admission through full
    // publication. The other edit must commit its durable receipt above while
    // waiting for that admission; its binding follows once the hold releases.
    assert_eq!(
        bound_worktrees(&data_root),
        2,
        "only the main checkout and the first core-published worktree are bound while publication is held"
    );
    let full_markers = canonical_roots.each_ref().map(|root| {
        format_daemon_log_line(
            "project_open_phase",
            &[
                ("project", root.display().to_string()),
                ("phase", "full_published".to_owned()),
            ],
        )
    });
    let held_log = std::fs::read_to_string(&log).unwrap();
    for marker in &full_markers {
        assert!(
            !held_log.contains(marker),
            "full publication escaped its hold: {held_log}"
        );
    }
    std::fs::remove_file(&hold).unwrap();
    assert!(
        latency_until(
            completion_deadline.saturating_duration_since(Instant::now()),
            || {
                let published = std::fs::read_to_string(&log).unwrap();
                bound_worktrees(&data_root) == 3
                    && full_markers.iter().all(|marker| published.contains(marker))
            }
        )
        .is_some(),
        "delivering that edit opens the worktree and publishes its binding: {}",
        std::fs::read_to_string(&log).unwrap()
    );
    assert_eq!(bound_worktrees(&data_root), 3);
    let next = claude_edit(&home, &worktree, &data_root, "toolu_unbound_next");
    assert!(
        matches!(next.as_str(), "hook_v2_accepted" | "hook_v2_spooled"),
        "later edits admit through the worktree's own binding, got {next}"
    );
}

/// A linked worktree without the `sync.watch_linked_worktrees` opt-in opens
/// as `code_index=linked_worktree_disabled`, so the daemon never mounts a
/// hook orchestrator for it. Producer work admitted there could never run,
/// and before this journey it piled up in the ledger until it aged out while
/// `tracedecay_status` reported the drain as `failed`. Admission must not
/// owe work for a checkout whose orchestrator can never mount.
#[test]
fn a_linked_worktree_without_the_watch_opt_in_never_owes_producer_work() {
    let home = tempfile::TempDir::new().unwrap();
    let home = home.path().canonicalize().unwrap();
    let project = init_git_project(&home);
    let worktree = home.join("project-linked");
    let git = git_program();
    let added = Command::new(&git)
        .args([
            "worktree",
            "add",
            "-q",
            "-b",
            "feature/linked-worktree-hooks",
            worktree.to_str().unwrap(),
            "HEAD",
        ])
        .current_dir(&project)
        .output()
        .unwrap();
    assert!(
        added.status.success(),
        "git worktree add failed: {}",
        String::from_utf8_lossy(&added.stderr)
    );
    assert!(
        tracedecay_runtime_core::worktree::is_linked_worktree(&worktree),
        "the fixture must be a linked worktree"
    );

    let _daemon = spawn_tracedecay_daemon(&home);
    tracedecay(&home, &project, &["init"]);
    // The default policy is off, so this worktree's code index is disabled
    // and no orchestrator will ever register for it.
    tracedecay(&home, &worktree, &["init"]);

    // A Stop owes producer work on a primary checkout. Here it must settle
    // at admission instead of waiting for an orchestrator that never mounts.
    capture_stop(&home, &worktree, "linked-worktree-stop");
    let layout = default_profile_sharded_layout(&worktree, &home.join(".tracedecay")).unwrap();
    let records = layout
        .data_root
        .join("hook-v2-spool/cursor-desktop/records.v1.bin");
    assert!(
        drain_latency(&records, PROMPT_DRAIN).is_some(),
        "the spooled Stop must drain within {PROMPT_DRAIN:?}"
    );

    let settled = json!({"status": "drained"});
    let status = await_hook_replay_status(&home, &worktree, &settled, PROMPT_DRAIN);
    assert_eq!(
        status, settled,
        "a linked worktree that can never mount an orchestrator must not report owed or failed producer work"
    );
}
