use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::common;
use crate::common::{
    canonical_existing_path, hermetic_path, spawn_tracedecay_daemon, tracedecay_command_with_home,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tracedecay_contracts::retained_surfaces::RetainedSurfaceRequestV1;
use tracedecay_contracts::{
    ApplicationProblem, RUNTIME_MOUNTING_REASON_CODE, ResolvedScope, SafeDiagnostic,
};
use tracedecay_daemon_identity::authority::DaemonAuthority;
use tracedecay_daemon_protocol::{
    DAEMON_INVOCATION_PROTOCOL, DaemonAuthPreface, DaemonEndpoint, DaemonInvocationPayload,
    DaemonInvocationRequest, DaemonInvocationResponse, SOCKET_ENV,
};
use tracedecay_domain::NativeHostIdentityV1;
use tracedecay_domain::UtcMicros;
use tracedecay_domain::{FactCategoryV1, ProjectId, RepositoryId, WorktreeId};
use tracedecay_hooks::{HookEventV2, HookSpoolConfigV1, HookSpoolV1};
use tracedecay_runtime_core::storage::{
    SESSIONS_DB_FILENAME, default_profile_project_id, pin_fixture_repository_identity,
    profile_sharded_data_root, profile_sharded_layout,
};
#[cfg(target_os = "linux")]
use tracedecay_runtime_core::test_executable::write_executable_script;

/// Bound for waits that depend on spawning and running the real `tracedecay`
/// CLI as a child process: connecting to the fake daemon socket and forwarding
/// the observed request back to the test thread. Under nextest's
/// process-per-test parallelism the fork/exec + init of that child can be
/// scheduled slowly on a loaded runner, so a 2s bound false-fires. This is a
/// generous ceiling that still fails fast on a genuine hang (the CLI normally
/// connects in well under a second).
const CLI_ROUNDTRIP_TIMEOUT: Duration = Duration::from_secs(20);

/// Bound for local, in-process readiness signals from a prepared server
/// thread. These do not perform durable fixture setup or spawn external
/// processes, but the thread can still be scheduled slowly under load.
const LOCAL_READY_TIMEOUT: Duration = Duration::from_secs(10);

/// Outer kill ceiling for CLI children under hang-regression tests. Product
/// deadlines (for example `TRACEDECAY_STATUS_DEADLINE_MS`) must expire first.
const CLI_CHILD_KILL_TIMEOUT: Duration = Duration::from_secs(12);

/// Spawn a CLI child with stdin closed and drain stdout/stderr on dedicated
/// threads so a large or stalled response cannot deadlock the pipe buffers.
fn run_command_with_timeout(command: Command, timeout: Duration) -> Output {
    common::output_with_timeout(command, timeout)
}

/// Transcript admission and its temporal projection publish separately. The
/// fixture follows only the typed same-request publication retry; its stable
/// message identities make a replay preserve the already-admitted transcript.
fn ingest_transcript_until_published(command: &mut Command) -> Output {
    let deadline = Instant::now() + CLI_ROUNDTRIP_TIMEOUT;
    loop {
        let output = command.output().expect("transcript ingest should run");
        let response = serde_json::from_slice::<Value>(&output.stdout).ok();
        let problem = response
            .as_ref()
            .map(|value| &value["structuredContent"]["problem"]);
        let publication_pending = problem.is_some_and(|problem| {
            problem["code"] == "temporal_refresh_unavailable"
                && problem["retryable"] == true
                && problem["terminality"] == "pre_admission"
                && problem["retry_scope"] == "same_request"
                && problem["retry"] == "after_delay"
        });
        if output.status.success() || !publication_pending {
            return output;
        }
        let delay = Duration::from_millis(
            problem.unwrap()["retry_after_millis"]
                .as_u64()
                .expect("publication retry must name its delay"),
        );
        assert!(
            Instant::now() + delay < deadline,
            "transcript projection did not publish before the fixture deadline: {}",
            String::from_utf8_lossy(&output.stdout)
        );
        std::thread::sleep(delay);
    }
}

enum FakeDaemonResponse {
    Complete { text: String },
    HoldOpen,
}

/// The self-identifying version of the compiled CLI under test, as its
/// `--version` flag reports it. The fake daemon echoes this so the readiness
/// probe sees a daemon that matches the client instead of a version skew.
fn cli_build_version() -> &'static str {
    static VERSION: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    VERSION.get_or_init(|| {
        let output = Command::new(crate::tracedecay_exe())
            .arg("--version")
            .output()
            .expect("the built tracedecay binary should run");
        assert!(output.status.success(), "`tracedecay --version` failed");
        let printed = String::from_utf8_lossy(&output.stdout).trim().to_string();
        printed
            .strip_prefix("tracedecay ")
            .unwrap_or_else(|| panic!("unexpected `--version` output: {printed:?}"))
            .to_string()
    })
}

/// Publishes the authority record beside `socket_path` that the CLI resolves
/// a fake daemon through: the record `TRACEDECAY_DAEMON_SOCKET` routes read
/// or, for a fake bound on the profile's own socket, the profile record the
/// typed retained route reads. Hold it for as long as the fake daemon serves.
fn seed_fake_daemon_authority(socket_path: &Path) -> DaemonAuthority {
    DaemonAuthority::acquire(
        socket_path.parent().expect("socket parent"),
        &DaemonEndpoint::Unix(socket_path.to_path_buf()),
        "fake-daemon",
    )
    .expect("seed fake daemon authority")
}

/// Prepare the durable profile identity and authority record before the
/// thread-readiness wait. Their file and directory syncs are fixture setup;
/// the readiness signal acknowledges that the prepared server is running.
fn bind_scripted_daemon(socket_path: &Path) -> (DaemonAuthority, UnixListener) {
    let _ = std::fs::remove_file(socket_path);
    let authority = seed_fake_daemon_authority(socket_path);
    let listener = UnixListener::bind(socket_path).expect("bind fake daemon socket");
    listener
        .set_nonblocking(true)
        .expect("set listener nonblocking");
    (authority, listener)
}

fn spawn_scripted_daemon(
    socket_path: PathBuf,
    expected_tool_name: &'static str,
    response: FakeDaemonResponse,
) -> mpsc::Receiver<Value> {
    let (authority, listener) = bind_scripted_daemon(&socket_path);
    let (ready_tx, ready_rx) = mpsc::channel();
    let (request_tx, request_rx) = mpsc::channel();

    std::thread::spawn(move || {
        ready_tx.send(()).expect("notify fake daemon readiness");

        // The CLI may open preliminary connections before the scripted tool
        // call (for example the startup readiness probe's `initialize`
        // roundtrip), so the fake daemon serves accepted connections in a
        // loop until the expected `tools/call` arrives.
        let deadline = Instant::now() + CLI_ROUNDTRIP_TIMEOUT;
        loop {
            let (stream, _) = common::poll_until(
                deadline,
                Duration::from_millis(10),
                || match listener.accept() {
                    Ok(accepted) => Some(accepted),
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => None,
                    Err(e) => panic!("accept fake daemon client: {e}"),
                },
                || "timed out waiting for tool CLI to connect to fake daemon".to_string(),
            );
            stream
                .set_nonblocking(false)
                .expect("set accepted stream blocking");
            stream
                .set_write_timeout(Some(CLI_ROUNDTRIP_TIMEOUT))
                .expect("write timeout");
            let _ = stream.set_read_timeout(Some(CLI_ROUNDTRIP_TIMEOUT));

            let mut reader = BufReader::new(stream.try_clone().expect("clone fake daemon stream"));
            // Skip preamble lines (auth preface, handshake) until the first
            // JSON-RPC frame carrying a `method`; a connection that closes
            // without one is ignored.
            let request = loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break None,
                    Ok(_) => {}
                }
                if let Ok(preface) = DaemonAuthPreface::from_line(line.trim()) {
                    assert!(
                        preface.authenticate(authority.auth_token()),
                        "the CLI must present the daemon token"
                    );
                    continue;
                }
                let value: Value =
                    serde_json::from_str(line.trim()).expect("fake daemon preamble JSON");
                if value.get("method").is_some() {
                    break Some(value);
                }
            };
            let Some(request) = request else {
                continue;
            };

            if request["method"] == "initialize" {
                // Answer the readiness probe with this build's identity so
                // the CLI proceeds to the scripted tool call.
                let response = json!({
                    "jsonrpc": "2.0",
                    "id": request["id"].clone(),
                    "result": {
                        "serverInfo": {
                            "name": "tracedecay",
                            "version": cli_build_version(),
                        }
                    }
                });
                let mut writer = stream;
                writeln!(writer, "{}", serde_json::to_string(&response).unwrap())
                    .expect("write fake daemon initialize response");
                continue;
            }

            assert_eq!(request["method"], "tools/call");
            assert_eq!(request["params"]["name"], expected_tool_name);
            request_tx
                .send(request.clone())
                .expect("send observed JSON-RPC request");

            match response {
                FakeDaemonResponse::Complete { text } => {
                    let response = json!({
                        "jsonrpc": "2.0",
                        "id": request["id"].clone(),
                        "result": {
                            "content": [{
                                "type": "text",
                                "text": text
                            }]
                        }
                    });
                    let mut writer = stream;
                    writeln!(writer, "{}", serde_json::to_string(&response).unwrap())
                        .expect("write fake daemon response");
                }
                FakeDaemonResponse::HoldOpen => {
                    // Keep the accepted socket open without writing a matching response.
                    std::thread::sleep(CLI_CHILD_KILL_TIMEOUT + Duration::from_secs(2));
                }
            }
            break;
        }
    });

    ready_rx
        .recv_timeout(LOCAL_READY_TIMEOUT)
        .expect("fake daemon should become ready");
    request_rx
}

fn minimal_status_payload() -> String {
    serde_json::to_string(&json!({
        "node_count": 1,
        "edge_count": 0,
        "file_count": 1,
        "nodes_by_kind": {},
        "edges_by_kind": {},
        "db_size_bytes": 128,
        "last_updated": 1,
        "total_source_bytes": 32,
        "files_by_language": { "Rust": 1 },
        "last_sync_at": 1,
        "last_full_sync_at": 1,
        "last_sync_duration_ms": 1,
        "serving_branch": "master",
        "graph_statistics": {
            "state": "unavailable",
            "reason": "authority_unavailable",
        },
    }))
    .expect("status payload")
}

fn init_project_with_cli(home: &Path, project: &Path) {
    std::fs::create_dir_all(project.join("src")).unwrap();
    std::fs::write(
        project.join("src/lib.rs"),
        "pub fn answer() -> u32 { 42 }\n",
    )
    .unwrap();

    crate::common::initialize_tracedecay_cli_project(home, project);
}

/// [`init_project_with_cli`] over a committed repository.
///
/// The daemon's project-scoped retained authorities (LCM, sessions) and its
/// code index are all git-backed: a project that is not a committed repository
/// opens with those authorities unmounted, and `init` reports that code
/// indexing is unavailable rather than requesting reconciliation. Journeys
/// whose subject is one of those authorities need the repository, or they only
/// ever observe the degraded open.
fn init_committed_git_project_with_cli(home: &Path, project: &Path) {
    init_committed_git_project_with_source(home, project, "pub fn answer() -> u32 { 42 }\n");
}

fn init_committed_git_project_with_source(home: &Path, project: &Path, lib_rs: &str) {
    std::fs::create_dir_all(project.join("src")).unwrap();
    std::fs::write(project.join("src/lib.rs"), lib_rs).unwrap();
    git(project, &["init", "-b", "main"]);
    git(project, &["add", "."]);
    git(
        project,
        &[
            "-c",
            "user.name=TraceDecay Tests",
            "-c",
            "user.email=tests@tracedecay.local",
            "commit",
            "-m",
            "seed committed project fixture",
        ],
    );

    crate::common::initialize_tracedecay_cli_project(home, project);
}

fn git(project: &Path, args: &[&str]) {
    let git = crate::common::git_program();
    // Retry a transient spawn ENOENT under heavy parallel load.
    let mut last_err: Option<std::io::Error> = None;
    let mut output = None;
    for attempt in 0..5 {
        match std::process::Command::new(&git)
            .args(args)
            .current_dir(project)
            .output()
        {
            Ok(out) => {
                output = Some(out);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && attempt < 4 => {
                last_err = Some(e);
                std::thread::sleep(Duration::from_millis(20 * (attempt + 1)));
            }
            Err(e) => panic!("git {args:?} should run (program {git:?}): {e}"),
        }
    }
    let output =
        output.unwrap_or_else(|| panic!("git {args:?} should run after retries: {last_err:?}"));
    assert!(
        output.status.success(),
        "git {:?} failed\nstdout:\n{}\nstderr:\n{}",
        args,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn daemon_first_init_enrolls_a_clean_profile_from_a_linked_worktree() {
    let home = TempDir::new().unwrap();
    let repository = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let primary = repository.path().join("primary");
    let linked = repository.path().join("linked");
    std::fs::create_dir_all(primary.join("src")).unwrap();
    git(&primary, &["init", "-b", "main"]);
    std::fs::write(
        primary.join("src/lib.rs"),
        "pub fn daemon_first_init_fixture() {}\n",
    )
    .unwrap();
    git(&primary, &["add", "."]);
    git(
        &primary,
        &[
            "-c",
            "user.name=TraceDecay Tests",
            "-c",
            "user.email=tests@tracedecay.local",
            "commit",
            "-m",
            "seed linked worktree fixture",
        ],
    );
    let linked_arg = linked.to_string_lossy().into_owned();
    git(
        &primary,
        &["worktree", "add", "-b", "linked-init", &linked_arg],
    );
    let linked = canonical_existing_path(&linked);

    // Match the production dogfood journey exactly: the profile is empty,
    // daemon authority starts first, then the public CLI initializes the
    // checkout through that already-running daemon.
    let _daemon = spawn_tracedecay_daemon(&home_path);
    let initialized = run_command_with_timeout(
        {
            let mut command = tracedecay_command_with_home(&home_path);
            command.arg("init").current_dir(&linked);
            command
        },
        CLI_ROUNDTRIP_TIMEOUT,
    );
    assert!(
        initialized.status.success(),
        "daemon-first init from a linked worktree must enroll the authenticated profile\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&initialized.stdout),
        String::from_utf8_lossy(&initialized.stderr)
    );
    let init_stderr = String::from_utf8_lossy(&initialized.stderr);
    assert!(
        init_stderr.contains("first generation not ready")
            && init_stderr.contains("code_index_reconciliation_requested"),
        "successful init must return a typed not-ready receipt: {init_stderr}"
    );

    let linked_arg = linked.to_string_lossy().into_owned();
    let status = run_command_with_timeout(
        {
            let mut command = tracedecay_command_with_home(&home_path);
            command
                .args(["tool", "--project", &linked_arg, "status", "--json"])
                .current_dir(&linked);
            command
        },
        CLI_ROUNDTRIP_TIMEOUT,
    );
    assert!(
        status.status.success(),
        "the initialized linked worktree must remain enrolled for a normal daemon call\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&status.stdout),
        String::from_utf8_lossy(&status.stderr)
    );
}

/// Arguments for a daemon-owned multi-root read. The scope set is absent, so
/// the admitted project's multi-root owner answers its concealed not-found
/// problem.
const SCOPE_SET_PROBE: [&str; 4] = [
    "multi_root_scope_set_read",
    "--scope-set-id",
    "scope-set.absent",
    "--json",
];

/// Asserts `output` is the multi-root owner's concealed not-found answer to
/// [`SCOPE_SET_PROBE`], which only an admitted project server gives.
fn assert_scope_set_probe_answered(output: &Output, context: &str) {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let result: Value = serde_json::from_str(stdout.trim())
        .unwrap_or_else(|error| panic!("{context}: {error}\nstdout:\n{stdout}\nstderr:\n{stderr}"));
    let text = result["content"][0]["text"]
        .as_str()
        .unwrap_or_else(|| panic!("{context}: no probe text\nstdout:\n{stdout}"));
    let payload: Value = serde_json::from_str(text).expect("probe payload json");
    assert_eq!(
        (
            &result["isError"],
            &payload["application"]["problem"]["kind"]
        ),
        (&json!(true), &json!("not_found_or_not_authorized")),
        "{context}\nstdout:\n{stdout}\nstderr:\n{stderr}"
    );
}

/// Sends one MCP `tools/call` (`tracedecay status`) through the daemon's
/// project server, then reads
/// that server's tool-call counter from its typed status. Until the full
/// project server takes over from the core, the call and the status can land
/// on different servers with independent counters. Wait for the status
/// server's project session authority and a counted call after that handoff.
fn wait_for_tool_status_server_tool_calls(home: &Path, project: &Path) -> u64 {
    let project_arg = project.to_string_lossy().to_string();
    let deadline = Instant::now() + CLI_ROUNDTRIP_TIMEOUT;
    loop {
        let counted = tracedecay_command_with_home(home)
            .current_dir(project)
            .args(["status", "--json"])
            .output()
            .expect("tracedecay status should run");
        assert!(
            counted.status.success(),
            "the status call must reach the project server\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&counted.stdout),
            String::from_utf8_lossy(&counted.stderr)
        );
        let output = tracedecay_command_with_home(home)
            .current_dir(project)
            .args([
                "tool",
                "--project",
                &project_arg,
                "status",
                "--json",
                "--format",
                "json",
            ])
            .output()
            .expect("tracedecay tool status should run");
        assert!(
            output.status.success(),
            "status should succeed\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let result: Value = serde_json::from_slice(&output.stdout).expect("tool result json");
        let text = result["content"][0]["text"]
            .as_str()
            .expect("status result text");
        let payload: Value = serde_json::from_str(text).expect("status payload json");
        let tool_calls = payload["server"]["tool_calls"]
            .as_u64()
            .unwrap_or_else(|| panic!("typed status must carry its server counters: {payload}"));
        let project_sessions_mounted =
            payload["server"]["retained_state_proxy"]["database_authorities"]["project_sessions"]
                .as_bool()
                .unwrap_or_else(|| {
                    panic!("typed status must carry its mounted authorities: {payload}")
                });
        if project_sessions_mounted && tool_calls >= 1 {
            return tool_calls;
        }
        assert!(
            Instant::now() < deadline,
            "the full status server never mounted project sessions and counted a tool call before the CLI roundtrip deadline: {payload}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn configuration_tool_success(
    home: &Path,
    project: &Path,
    tool_name: &str,
    arguments: Value,
) -> Value {
    let project_arg = project.to_string_lossy().to_string();
    let arguments = serde_json::to_string(&arguments).expect("configuration arguments");
    let deadline = Instant::now() + CLI_ROUNDTRIP_TIMEOUT;
    loop {
        let mut command = tracedecay_command_with_home(home);
        command.current_dir(project).args([
            "tool",
            "--project",
            project_arg.as_str(),
            tool_name,
            "--args",
            arguments.as_str(),
            "--json",
        ]);
        let output = run_command_with_timeout(command, CLI_ROUNDTRIP_TIMEOUT);
        let payload: Value = serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
            panic!(
                "{tool_name} returned invalid JSON: {error}\nstdout:\n{}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            )
        });
        if payload["structuredContent"].get("outcome").is_some() {
            assert!(
                output.status.success(),
                "{tool_name} returned an outcome with a failing status\nstdout:\n{}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return payload["structuredContent"].clone();
        }
        if Instant::now() >= deadline {
            panic!(
                "{tool_name} never became available\nstdout:\n{}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Enroll a project for the native hook capture contract: an enrollment
/// marker binds the project root to a profile shard, and a daemon-issued
/// hook configuration binding is published under that shard's data root so
/// `run_native_capture` resolves `Bound` instead of `Unbound`.
fn enroll_native_capture_project(home: &Path, project: &Path, project_id: &str) -> PathBuf {
    pin_fixture_repository_identity(project, project_id).unwrap();
    // An enrolled project always belongs to an installed profile: the prompt
    // callbacks stay quiet without a profile identity, so the fixture installs
    // it through the canonical authority before the project store exists.
    let profile_root = home.join(".tracedecay");
    tracedecay_daemon_identity::profile_identity::load_or_create(&profile_root)
        .expect("install fixture profile identity");
    let layout = profile_sharded_layout(project, &profile_root, project_id).unwrap();
    tracedecay_agent_hosts::hooks::publish_hook_bindings(
        &tracedecay::hook_runtime(tracedecay_runtime_core::config::ProfileRoot::under_home(
            home,
        )),
        &layout,
    )
    .unwrap();
    layout.data_root
}

fn capture_test_now() -> UtcMicros {
    let elapsed = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    UtcMicros(i64::try_from(elapsed.as_micros()).unwrap())
}

fn run_native_capture_hook(
    home: &Path,
    project: &Path,
    command_arg: &str,
    event: &Value,
) -> Output {
    let event = event.to_string();
    tracedecay_command_with_home(home)
        .env_remove("RUST_LOG")
        .current_dir(project)
        .arg(command_arg)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .and_then(|mut child| {
            child
                .stdin
                .as_mut()
                .expect("stdin should be piped")
                .write_all(event.as_bytes())?;
            child.wait_with_output()
        })
        .expect("hook command should run")
}

fn native_capture_spool_root(data_root: &Path, host: NativeHostIdentityV1) -> PathBuf {
    data_root.join("hook-v2-spool").join(host.hook_key())
}

fn native_capture_pending_records(data_root: &Path, host: NativeHostIdentityV1) -> u32 {
    HookSpoolV1::open(
        native_capture_spool_root(data_root, host),
        HookSpoolConfigV1::stock(host),
        capture_test_now(),
    )
    .expect("open native capture spool")
    .1
    .pending_records
}

/// Assert the transport-only response contract shared by every native
/// capture outcome: `{}` on stdout, nothing on stderr, and the exit code the
/// `NativeHookCaptureOutcomeV1` mapping assigns to the outcome.
fn assert_capture_transport_response(label: &str, output: &Output, expected_exit: i32) {
    assert_eq!(
        output.status.code(),
        Some(expected_exit),
        "{label}: unexpected exit\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"{}\n", "{label}: {output:?}");
    // A landed capture is silent on stderr; a refused one must name its
    // refusal there rather than exit 1 with nothing to act on.
    if expected_exit == 0 {
        assert!(output.stderr.is_empty(), "{label}: {output:?}");
    } else {
        assert!(
            output.stderr.starts_with(b"tracedecay hook: "),
            "{label}: refusal must be named on stderr: {output:?}"
        );
    }
}

#[test]
fn native_capture_does_not_recreate_spools_during_profile_maintenance() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let host = NativeHostIdentityV1::CursorDesktop;
    let data_root =
        enroll_native_capture_project(&home_path, &project_path, "proj_capture_maintenance");
    let lease = tracedecay_runtime_core::lifecycle_lease::acquire_exclusive_for_profile(
        &home_path.join(".tracedecay"),
        "wipe",
    )
    .unwrap();
    let spool_root = native_capture_spool_root(&data_root, host);
    std::fs::remove_dir_all(&spool_root).unwrap();
    let event = json!({
        "conversation_id": "conv-maintenance",
        "generation_id": "gen-maintenance",
        "hook_event_name": "stop",
        "model": "auto",
        "status": "completed",
        "loop_count": 0,
        "workspace_roots": [project_path],
    });
    let output = run_native_capture_hook(&home_path, &project_path, "hook-cursor-stop", &event);
    assert_capture_transport_response("maintenance capture", &output, 1);
    assert!(String::from_utf8_lossy(&output.stderr).contains("profile maintenance"));
    assert!(!spool_root.exists());

    drop(lease);
    let output = run_native_capture_hook(&home_path, &project_path, "hook-cursor-stop", &event);
    assert_capture_transport_response("capture after maintenance", &output, 0);
    assert_eq!(native_capture_pending_records(&data_root, host), 1);
}

#[test]
fn native_capture_is_quiet_by_default_and_emits_requested_span_timings() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let data_root =
        enroll_native_capture_project(&home_path, &project_path, "proj_native_capture_logging");
    std::fs::create_dir_all(project_path.join("src")).unwrap();
    std::fs::write(
        project_path.join("src/lib.rs"),
        "pub fn answer() -> u32 { 43 }\n",
    )
    .unwrap();
    let mut event: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../tracedecay-hooks/fixtures/host_events/cursor/after-file-edit.json"
    )))
    .unwrap();
    event["file_path"] = json!(project_path.join("src/lib.rs"));
    event["workspace_roots"] = json!([&project_path]);
    event["transcript_path"] = json!(home_path.join("transcripts/session.jsonl"));
    for trace_enabled in [false, true] {
        event["generation_id"] = json!(format!("generation-{trace_enabled}"));
        let mut command = tracedecay_command_with_home(&home_path);
        command
            .env_remove("RUST_LOG")
            .env_remove("TRACEDECAY_SPAN_TIMINGS");
        if trace_enabled {
            command
                .env("RUST_LOG", "tracedecay_hooks=trace")
                .env("TRACEDECAY_SPAN_TIMINGS", "1");
        }
        let mut child = command
            .current_dir(&project_path)
            .arg("hook-cursor-after-file-edit")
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
        assert!(output.status.success(), "{output:?}");
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "{}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        if trace_enabled {
            assert!(stderr.contains("hooks.capture.native_event"), "{stderr}");
            assert!(stderr.contains("time.busy="), "{stderr}");
            assert!(stderr.contains("hooks.spool.commit"), "{stderr}");
        } else {
            assert!(
                stderr.is_empty(),
                "default hook logging must be quiet: {stderr}"
            );
        }
    }
    assert_eq!(
        native_capture_pending_records(&data_root, NativeHostIdentityV1::CursorDesktop),
        2,
        "both logging modes must durably capture their event"
    );
}

#[test]
fn cursor_after_file_edit_hook_captures_bound_spool_record() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let host = NativeHostIdentityV1::CursorDesktop;
    let data_root = enroll_native_capture_project(
        &home_path,
        &project_path,
        "proj_cursor_after_file_edit_capture",
    );
    std::fs::create_dir_all(project_path.join("src")).unwrap();
    let edited = project_path.join("src/lib.rs");
    std::fs::write(&edited, "pub fn answer() -> u32 { 43 }\n").unwrap();

    // A payload without Cursor's documented identity fields (edits,
    // conversation/generation/session identity) is typed Rejected: exit 1,
    // transport-only `{}` response, and no spool artifact.
    let rejected = run_native_capture_hook(
        &home_path,
        &project_path,
        "hook-cursor-after-file-edit",
        &json!({
            "hook_event_name": "afterFileEdit",
            "file_path": edited,
            "workspace_roots": [project_path],
        }),
    );
    assert_capture_transport_response("afterFileEdit rejected", &rejected, 1);
    assert_eq!(
        native_capture_pending_records(&data_root, host),
        0,
        "rejected payload must not enqueue a spool record"
    );

    // The authentic Cursor afterFileEdit shape (mirroring the checked-in
    // host fixture) is Captured into the bounded replay spool.
    let output = run_native_capture_hook(
        &home_path,
        &project_path,
        "hook-cursor-after-file-edit",
        &json!({
            "conversation_id": "conv-1",
            "generation_id": "gen-1",
            "model": "test-model",
            "file_path": edited,
            "edits": [{
                "old_string": "pub fn answer() -> u32 { 42 }",
                "new_string": "pub fn answer() -> u32 { 43 }",
            }],
            "session_id": "session-1",
            "hook_event_name": "afterFileEdit",
            "cursor_version": "1.7.0",
            "workspace_roots": [project_path],
            "user_email": "dev@example.com",
            "transcript_path": home_path.join("transcripts/session-1.jsonl"),
        }),
    );
    assert_capture_transport_response("afterFileEdit captured", &output, 0);

    let (mut spool, report) = HookSpoolV1::open(
        native_capture_spool_root(&data_root, host),
        HookSpoolConfigV1::stock(host),
        capture_test_now(),
    )
    .expect("open captured spool");
    assert_eq!(report.pending_records, 1, "captured record must be spooled");
    let batches = spool
        .claim_replay_batches(capture_test_now(), 1)
        .expect("claim spooled batch");
    assert_eq!(batches.len(), 1);
    assert_eq!(batches[0].records.len(), 1);
    assert_eq!(batches[0].records[0].envelope.producer, host);
    assert!(
        matches!(
            batches[0].records[0].envelope.event,
            HookEventV2::SavedEdit { .. }
        ),
        "afterFileEdit must capture a SavedEdit envelope: {:?}",
        batches[0].records[0].envelope.event
    );
}

/// Cursor sends the edited text inline, so rewriting a large file produces an
/// `afterFileEdit` payload far above the content-free envelope it spools.
#[test]
fn cursor_after_file_edit_hook_captures_a_large_edit() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let host = NativeHostIdentityV1::CursorDesktop;
    let data_root =
        enroll_native_capture_project(&home_path, &project_path, "proj_cursor_large_edit_capture");
    std::fs::create_dir_all(project_path.join("src")).unwrap();
    let edited = project_path.join("src/lib.rs");
    let rewritten = "pub fn answer() -> u32 { 43 }\n".repeat(2_000);
    std::fs::write(&edited, &rewritten).unwrap();

    let output = run_native_capture_hook(
        &home_path,
        &project_path,
        "hook-cursor-after-file-edit",
        &json!({
            "conversation_id": "conv-large",
            "generation_id": "gen-large",
            "model": "test-model",
            "file_path": edited,
            "edits": [{"old_string": "", "new_string": rewritten}],
            "session_id": "session-large",
            "hook_event_name": "afterFileEdit",
            "cursor_version": "1.7.0",
            "workspace_roots": [project_path],
            "user_email": "dev@example.com",
            "transcript_path": home_path.join("transcripts/session-large.jsonl"),
        }),
    );

    assert_capture_transport_response("large afterFileEdit captured", &output, 0);
    assert_eq!(native_capture_pending_records(&data_root, host), 1);
}

#[test]
fn cursor_after_shell_hook_is_typed_unsupported_without_spool_record() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let host = NativeHostIdentityV1::CursorDesktop;
    // Bind every family Cursor natively supports so the absence of a spool
    // record is attributable to the unsupported event, not a missing binding.
    let data_root =
        enroll_native_capture_project(&home_path, &project_path, "proj_cursor_after_shell_capture");

    let output = run_native_capture_hook(
        &home_path,
        &project_path,
        "hook-cursor-after-shell",
        &json!({
            "hook_event_name": "afterShellExecution",
            "command": "git pull --rebase",
            "cwd": project_path,
            "workspace_roots": [project_path],
        }),
    );

    // Shell events have no native capture family for Cursor (ToolLifecycle
    // is typed Unavailable), so the outcome is Unsupported: fail-open exit 0
    // and no spool artifact, command text can never enter the spool.
    assert_capture_transport_response("afterShellExecution unsupported", &output, 0);
    assert_eq!(
        native_capture_pending_records(&data_root, host),
        0,
        "unsupported shell event must not enqueue a spool record"
    );
}

#[test]
fn cursor_after_shell_missing_daemon_exits_promptly_without_children() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let socket_dir = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);
    let event = json!({
        "hook_event_name": "afterShellExecution",
        "command": "git status",
        "cwd": project_path,
        "workspace_roots": [project_path],
    })
    .to_string();
    let run_hook = |daemon_socket: &Path| {
        let output = tracedecay_command_with_home(&home_path)
            .current_dir(&project_path)
            .env("TRACEDECAY_DAEMON_SOCKET", daemon_socket)
            .arg("hook-cursor-after-shell")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .and_then(|mut child| {
                child
                    .stdin
                    .as_mut()
                    .expect("stdin should be piped")
                    .write_all(event.as_bytes())?;
                #[cfg(target_os = "linux")]
                {
                    let children =
                        std::fs::read_to_string(format!("/proc/{0}/task/{0}/children", child.id()))
                            .unwrap_or_default();
                    assert!(
                        children.trim().is_empty(),
                        "after-shell hook spawned unexpected children: {children}"
                    );
                }
                child.wait_with_output()
            })
            .expect("after-shell hook command should run");
        assert!(
            output.status.success(),
            "after-shell hook must fail open\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    };

    run_hook(&socket_dir.path().join("missing.sock"));

    // Promptness is measured by what the hook waits on, not by a wall clock
    // that host load stretches: it never dials the daemon, so a missing or
    // unresponsive daemon cannot delay it. This daemon's authority is
    // published but it never answers, so a dial would sit in its backlog.
    let unresponsive_socket = socket_dir.path().join("unresponsive.sock");
    let _authority = seed_fake_daemon_authority(&unresponsive_socket);
    let unresponsive = UnixListener::bind(&unresponsive_socket).unwrap();
    unresponsive.set_nonblocking(true).unwrap();
    run_hook(&unresponsive_socket);
    let dial = unresponsive.accept();
    assert!(
        dial.as_ref()
            .is_err_and(|error| error.kind() == std::io::ErrorKind::WouldBlock),
        "after-shell hook dialed the daemon socket: {dial:?}"
    );
}

#[test]
fn kiro_hooks_capture_prompt_boundary() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let host = NativeHostIdentityV1::Kiro;
    let data_root = enroll_native_capture_project(&home_path, &project_path, "proj_kiro_capture");
    let prompt_submit = run_native_capture_hook(
        &home_path,
        &project_path,
        "hook-kiro-prompt-submit",
        &json!({
            "hook_event_name": "userPromptSubmit",
            "session_id": "session-1",
            "cwd": project_path,
            "prompt": "redacted prompt text",
        }),
    );
    // PromptBoundary now live-dispatches (counter reset). Without a daemon the
    // hook still fail-opens at exit 0 / `{}`. The diagnostic goes to tracing,
    // which the hook entry point keeps silent by default: Kiro reads stderr
    // as its block-reason channel and Codex treats unexpected stderr as a
    // hook failure, so a daemon-unavailable note must not appear there.
    assert_eq!(
        prompt_submit.status.code(),
        Some(0),
        "Kiro userPromptSubmit captured: unexpected exit\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&prompt_submit.stdout),
        String::from_utf8_lossy(&prompt_submit.stderr)
    );
    assert_eq!(prompt_submit.stdout, b"{}\n", "{prompt_submit:?}");
    let prompt_stderr = String::from_utf8_lossy(&prompt_submit.stderr);
    assert!(
        prompt_stderr.is_empty(),
        "live PromptBoundary dispatch must keep the daemon-unavailable diagnostic off the host stderr: {prompt_submit:?}"
    );

    let (mut spool, report) = HookSpoolV1::open(
        native_capture_spool_root(&data_root, host),
        HookSpoolConfigV1::stock(host),
        capture_test_now(),
    )
    .expect("open captured spool");
    assert_eq!(report.pending_records, 1, "prompt boundary must be spooled");
    let batches = spool
        .claim_replay_batches(capture_test_now(), 1)
        .expect("claim spooled batch");
    assert_eq!(batches.len(), 1);
    assert_eq!(batches[0].records.len(), 1);
    assert_eq!(batches[0].records[0].envelope.producer, host);
    assert!(
        matches!(
            batches[0].records[0].envelope.event,
            HookEventV2::PromptBoundary
        ),
        "userPromptSubmit must capture a PromptBoundary envelope: {:?}",
        batches[0].records[0].envelope.event
    );
}

fn run_native_hook_with_stdin(home: &Path, cwd: &Path, command_arg: &str, stdin: &[u8]) -> Output {
    tracedecay_command_with_home(home)
        .env_remove("RUST_LOG")
        .current_dir(cwd)
        .arg(command_arg)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .and_then(|mut child| {
            let mut stdin_pipe = child.stdin.take().expect("stdin should be piped");
            // An oversized payload may be refused before it is fully read;
            // the refusal, not the write, is what the test observes.
            let _ = stdin_pipe.write_all(stdin);
            drop(stdin_pipe);
            child.wait_with_output()
        })
        .expect("hook command should run")
}

fn hook_analytics_rows(path: &Path) -> Vec<Value> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).expect("analytics row is JSON"))
        .collect()
}

/// The `(event, agent, hook_name, session_id, disposition.reason_code)` of
/// every row, the attribution a reader of `hook_analytics.jsonl` sees.
fn hook_row_attribution(rows: &[Value]) -> Vec<(String, String, String, Value, Value)> {
    rows.iter()
        .filter(|row| {
            matches!(
                row["event"].as_str(),
                Some("hook_invoked" | "hook_completed")
            )
        })
        .map(|row| {
            (
                row["event"].as_str().unwrap_or_default().to_owned(),
                row["agent"].as_str().unwrap_or_default().to_owned(),
                row["hook_name"].as_str().unwrap_or_default().to_owned(),
                row["session_id"].clone(),
                row["disposition"]["reason_code"].clone(),
            )
        })
        .collect()
}

fn attribution(
    event: &str,
    agent: &str,
    hook_name: &str,
    session_id: Value,
    reason_code: Value,
) -> (String, String, String, Value, Value) {
    (
        event.to_owned(),
        agent.to_owned(),
        hook_name.to_owned(),
        session_id,
        reason_code,
    )
}

#[test]
fn capture_hook_rows_name_host_event_and_session_whatever_the_payload() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let data_root =
        enroll_native_capture_project(&home_path, &project_path, "proj_capture_attribution");
    let analytics = data_root.join("hook_analytics.jsonl");

    let stop = run_native_capture_hook(
        &home_path,
        &project_path,
        "hook-cursor-stop",
        &json!({
            "conversation_id": "conv-attribution",
            "generation_id": "gen-attribution",
            "hook_event_name": "stop",
            "model": "auto",
            "status": "completed",
            "loop_count": 0,
            "workspace_roots": [project_path],
        }),
    );
    assert_capture_transport_response("cursor stop", &stop, 0);
    let empty = run_native_hook_with_stdin(&home_path, &project_path, "hook-cursor-stop", b"");
    assert_eq!(empty.status.code(), Some(1), "{empty:?}");
    let oversized = run_native_hook_with_stdin(
        &home_path,
        &project_path,
        "hook-codex-subagent-start",
        &vec![b' '; tracedecay_framing::MAX_WIRE_MESSAGE_BYTES + 1],
    );
    assert_eq!(oversized.status.code(), Some(1), "{oversized:?}");

    assert_eq!(
        hook_row_attribution(&hook_analytics_rows(&analytics)),
        vec![
            attribution(
                "hook_invoked",
                "cursor",
                "stop",
                json!("conv-attribution"),
                Value::Null
            ),
            attribution(
                "hook_completed",
                "cursor",
                "stop",
                json!("conv-attribution"),
                json!("hook_v2_spooled"),
            ),
            attribution("hook_invoked", "cursor", "stop", Value::Null, Value::Null),
            attribution(
                "hook_completed",
                "cursor",
                "stop",
                Value::Null,
                json!("native_capture_rejected"),
            ),
            attribution(
                "hook_invoked",
                "codex",
                "SubagentStart",
                Value::Null,
                Value::Null
            ),
            attribution(
                "hook_completed",
                "codex",
                "SubagentStart",
                Value::Null,
                json!("hook_stdin_oversized"),
            ),
        ]
    );
}

#[test]
fn unenrolled_kimi_and_opencode_hooks_record_their_host_event_and_session() {
    let home = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let workspace_path = canonical_existing_path(workspace.path());
    let profile_root = home_path.join(".tracedecay");
    tracedecay_daemon_identity::profile_identity::load_or_create(&profile_root)
        .expect("install fixture profile identity");

    let kimi = run_native_capture_hook(
        &home_path,
        &workspace_path,
        "hook-kimi-event",
        &json!({
            "hook_event_name": "PostToolUse",
            "session_id": "kimi-session",
            "cwd": workspace_path,
            "tool_name": "WriteFile",
        }),
    );
    assert_eq!(kimi.status.code(), Some(0), "{kimi:?}");
    let opencode = run_native_capture_hook(
        &home_path,
        &workspace_path,
        "hook-opencode-event",
        &json!({
            "id": "evt_opencode",
            "created": 0,
            "type": "session.execution.succeeded",
            "data": {"sessionID": "ses_opencode"},
        }),
    );
    assert_eq!(opencode.status.code(), Some(0), "{opencode:?}");
    let tool_after = run_native_capture_hook(
        &home_path,
        &workspace_path,
        "hook-opencode-tool-after",
        &json!({
            "tool": "edit",
            "sessionID": "ses_tool",
            "id": "call-1",
            "input": {"path": "src/lib.rs"},
            "status": "completed",
            "result": {"content": []},
        }),
    );
    assert_eq!(tool_after.status.code(), Some(0), "{tool_after:?}");

    let invoked = hook_row_attribution(&hook_analytics_rows(
        &profile_root.join("hook_analytics.jsonl"),
    ))
    .into_iter()
    .filter(|row| row.0 == "hook_invoked")
    .collect::<Vec<_>>();
    assert_eq!(
        invoked,
        vec![
            attribution(
                "hook_invoked",
                "kimi",
                "PostToolUse",
                json!("kimi-session"),
                Value::Null
            ),
            attribution(
                "hook_invoked",
                "opencode",
                "session.execution.succeeded",
                json!("ses_opencode"),
                Value::Null
            ),
            attribution(
                "hook_invoked",
                "opencode",
                "tool.execute.after",
                json!("ses_tool"),
                Value::Null,
            ),
        ]
    );
}

#[test]
fn capture_spool_refusal_names_its_typed_cause_on_stderr() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let host = NativeHostIdentityV1::CursorDesktop;
    let data_root =
        enroll_native_capture_project(&home_path, &project_path, "proj_capture_typed_cause");
    // A directory where the spool's records file belongs is a spool the hook
    // must refuse; the refusal must say which spool fault it hit.
    let records_path = native_capture_spool_root(&data_root, host).join("records.v1.bin");
    std::fs::remove_file(&records_path).unwrap();
    std::fs::create_dir(&records_path).unwrap();

    let output = run_native_capture_hook(
        &home_path,
        &project_path,
        "hook-cursor-stop",
        &json!({
            "conversation_id": "conv-typed-cause",
            "generation_id": "gen-typed-cause",
            "hook_event_name": "stop",
            "model": "auto",
            "status": "completed",
            "loop_count": 0,
            "workspace_roots": [project_path],
        }),
    );

    assert_capture_transport_response("stop refused", &output, 1);
    assert_eq!(
        String::from_utf8_lossy(&output.stderr),
        "tracedecay hook: native capture did not land: \
         Unavailable(UnsafePath: hook spool root or member path is unsafe)\n"
    );
}

#[test]
fn delivery_receipt_refusal_after_the_event_spooled_is_not_a_failed_capture() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let host = NativeHostIdentityV1::CursorDesktop;
    let data_root =
        enroll_native_capture_project(&home_path, &project_path, "proj_capture_receipt_refused");
    // The receipt spool root is a regular file, so its writer cannot open.
    let receipt_root = tracedecay_hooks::hook_delivery_receipt_spool_root(&data_root, host);
    if receipt_root.exists() {
        std::fs::remove_dir_all(&receipt_root).unwrap();
    }
    std::fs::create_dir_all(receipt_root.parent().unwrap()).unwrap();
    std::fs::write(&receipt_root, b"not a spool").unwrap();

    let output = run_native_capture_hook(
        &home_path,
        &project_path,
        "hook-cursor-stop",
        &json!({
            "conversation_id": "conv-receipt",
            "generation_id": "gen-receipt",
            "hook_event_name": "stop",
            "model": "auto",
            "status": "completed",
            "loop_count": 0,
            "workspace_roots": [project_path],
        }),
    );

    assert_capture_transport_response("stop spooled without receipt", &output, 0);
    assert_eq!(native_capture_pending_records(&data_root, host), 1);
    assert_eq!(
        completed_capture_rows(&data_root),
        vec![attribution(
            "hook_completed",
            "cursor",
            "stop",
            json!("conv-receipt"),
            json!("hook_v2_spooled_delivery_receipt_failed_unsafe_path"),
        )]
    );
}

#[test]
fn a_full_delivery_receipt_spool_refuses_the_receipt_of_a_spooled_event() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let host = NativeHostIdentityV1::CursorDesktop;
    let data_root =
        enroll_native_capture_project(&home_path, &project_path, "proj_capture_receipt_full");
    let receipt_root = tracedecay_hooks::hook_delivery_receipt_spool_root(&data_root, host);
    drop(
        tracedecay_hooks::HookDeliveryReceiptWriterV1::open_within(
            &receipt_root,
            tracedecay_hooks::HOOK_SYNCHRONOUS_BUDGET,
        )
        .unwrap(),
    );
    for index in 0..1_024_u32 {
        std::fs::write(
            receipt_root.join(format!("{index:032x}.delivery.v1.json")),
            b"{}",
        )
        .unwrap();
    }

    let output = run_native_capture_hook(
        &home_path,
        &project_path,
        "hook-cursor-stop",
        &json!({
            "conversation_id": "conv-receipt-full",
            "generation_id": "gen-receipt-full",
            "hook_event_name": "stop",
            "model": "auto",
            "status": "completed",
            "loop_count": 0,
            "workspace_roots": [project_path],
        }),
    );

    assert_capture_transport_response("stop spooled with a full receipt spool", &output, 0);
    assert_eq!(native_capture_pending_records(&data_root, host), 1);
    assert_eq!(
        completed_capture_rows(&data_root),
        vec![attribution(
            "hook_completed",
            "cursor",
            "stop",
            json!("conv-receipt-full"),
            json!("hook_v2_spooled_delivery_receipt_refused_full"),
        )]
    );
}

fn completed_capture_rows(data_root: &Path) -> Vec<(String, String, String, Value, Value)> {
    hook_row_attribution(&hook_analytics_rows(
        &data_root.join("hook_analytics.jsonl"),
    ))
    .into_iter()
    .filter(|row| row.0 == "hook_completed")
    .collect()
}

/// Connects an authenticated project client and completes `initialize`,
/// which starts the project open in the background.
fn connect_initialized_project_client(home_path: &Path, project_path: &Path) -> UnixStream {
    let socket_path = common::daemon_socket_path(home_path);
    let mut client = UnixStream::connect(&socket_path).expect("client should connect to daemon");
    let mut reader = BufReader::new(client.try_clone().expect("clone daemon client stream"));
    let authority: Value = serde_json::from_slice(
        &std::fs::read(home_path.join(".tracedecay/daemon-authority.json"))
            .expect("read daemon authority"),
    )
    .expect("parse daemon authority");
    let auth_token = authority["auth_token"]
        .as_str()
        .expect("daemon authority auth token");
    writeln!(
        client,
        "{}",
        json!({
            "protocol": "tracedecay-daemon-v1",
            "auth_token": auth_token
        })
    )
    .expect("write daemon auth preface");
    let handshake = json!({
        "project_path": project_path,
        "scope_prefix": null,
        "timings": false,
        "allow_init": false,
        "allow_initialize_root_routing": false,
        "client_identity": {
            "profile_root": home_path.join(".tracedecay"),
            "global_db_path": home_path.join(".tracedecay/global.db")
        },
        "client_version": cli_build_version(),
        "client_instance_id": "0000000000000000000000000000d001",
        "tool_list_changed_capable": false,
        "catalog_version": "",
        "moved_store_adoption": "never"
    });
    writeln!(client, "{handshake}").expect("write daemon handshake");
    writeln!(
        client,
        "{}",
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {}
        })
    )
    .expect("write initialize request");
    let mut response = String::new();
    reader
        .read_line(&mut response)
        .expect("read initialize response");
    assert!(
        response.contains("\"id\":1"),
        "daemon should answer initialize before SIGTERM, got: {response}"
    );
    client
}

fn send_sigterm(daemon: &common::DaemonProcess) {
    let pid = daemon.id().to_string();
    let status = std::process::Command::new("kill")
        .args(["-TERM", pid.as_str()])
        .status()
        .expect("send SIGTERM to daemon");
    assert!(status.success(), "kill -TERM should succeed");
}

#[test]
fn daemon_sigterm_exits_while_authenticated_project_client_is_connected() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);

    common::stop_managed_daemon(&home_path);
    let mut daemon = spawn_tracedecay_daemon(&home_path);
    let _client = connect_initialized_project_client(&home_path, &project_path);

    send_sigterm(&daemon);

    assert!(
        daemon
            .wait_for_exit(Duration::from_secs(3))
            .expect("daemon status should be readable")
            .is_some(),
        "daemon should exit on SIGTERM even with a connected project client"
    );
}

/// A replacement daemon is spawned only once its stopped predecessor's
/// authority lock is free. A child the predecessor forked keeps a copy of the
/// lock's open file description until it execs or exits, so a group `SIGKILL`
/// that reaps only the leader can return while the lock is still held.
///
/// Fails if the replacement is spawned while the lock is held: it exits with
/// "daemon authority for profile '..' is already held: operation would block"
/// instead of the harness refusing to replace the holder.
#[test]
fn a_replacement_daemon_waits_for_its_predecessors_authority_lock() {
    let home = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    common::ensure_tracedecay_daemon(&home_path);
    common::stop_managed_daemon(&home_path);

    // Stands in for the predecessor's child that has not exited yet.
    let lock = std::fs::File::open(
        home_path
            .join(".tracedecay")
            .join(tracedecay_runtime_core::storage::DAEMON_AUTHORITY_LOCK_FILE),
    )
    .unwrap();
    lock.try_lock().unwrap();
    let Err(refusal) = std::panic::catch_unwind(|| spawn_tracedecay_daemon(&home_path)) else {
        panic!("a held authority lock must keep the replacement from spawning");
    };
    assert_eq!(
        refusal.downcast_ref::<String>().map(String::as_str),
        Some(
            format!(
                "a stopped test daemon still owns an endpoint or authority lock in {}",
                home_path.join(".tracedecay").display()
            )
            .as_str()
        )
    );

    lock.unlock().unwrap();
    let _daemon = spawn_tracedecay_daemon(&home_path);
}

#[test]
fn stop_managed_daemon_refuses_a_child_held_authority_lock() {
    const HOLDER_HOME: &str = "TRACEDECAY_TEST_AUTHORITY_HOLDER_HOME";
    if let Some(home) = std::env::var_os(HOLDER_HOME) {
        let lock = std::fs::File::open(
            PathBuf::from(home)
                .join(".tracedecay")
                .join(tracedecay_runtime_core::storage::DAEMON_AUTHORITY_LOCK_FILE),
        )
        .unwrap();
        lock.try_lock().unwrap();
        // The fork inherits the lock's open file description. Closing the
        // parent's handle must not unlock it before the child exits.
        let pid = unsafe { libc::fork() };
        assert!(pid >= 0, "authority holder must fork");
        if pid == 0 {
            let mut release = 0_u8;
            // SAFETY: Only async-signal-safe operations run after fork. The
            // byte lives until read returns, and _exit runs no Rust cleanup.
            unsafe {
                let read = libc::read(libc::STDIN_FILENO, (&raw mut release).cast(), 1);
                libc::_exit(if read == 1 { 0 } else { 1 });
            }
        }
        drop(lock);
        println!("\nauthority held");
        std::io::stdout().flush().unwrap();
        let mut status = 0;
        assert_eq!(unsafe { libc::waitpid(pid, &raw mut status, 0) }, pid);
        assert_eq!(status, 0);
        return;
    }

    let home = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    common::ensure_tracedecay_daemon(&home_path);
    spawn_tracedecay_daemon(&home_path).kill_and_wait().unwrap();
    common::wait_for_stopped_daemon(&home_path);

    let mut command = Command::new(std::env::current_exe().unwrap());
    common::apply_tracedecay_home_env(&mut command, &home_path);
    command
        .args([
            "--exact",
            "tool_daemon_test::stop_managed_daemon_refuses_a_child_held_authority_lock",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(HOLDER_HOME, &home_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    let mut child = command.spawn().unwrap();
    let mut readiness = BufReader::new(child.stdout.take().unwrap());
    let mut holder = common::TestChildProcess::new(child);
    let mut line = String::new();
    loop {
        assert_ne!(readiness.read_line(&mut line).unwrap(), 0);
        if line.trim() == "authority held" {
            break;
        }
        line.clear();
    }
    let lock_path = home_path
        .join(".tracedecay")
        .join(tracedecay_runtime_core::storage::DAEMON_AUTHORITY_LOCK_FILE);
    assert!(matches!(
        std::fs::File::open(&lock_path).unwrap().try_lock(),
        Err(std::fs::TryLockError::WouldBlock)
    ));

    let refusal = std::panic::catch_unwind(|| common::stop_managed_daemon(&home_path));
    assert!(
        refusal.is_err(),
        "stopping must not return while a child still owns the authority lock"
    );
    assert_eq!(
        refusal.unwrap_err().downcast_ref::<String>(),
        Some(&format!(
            "a stopped test daemon still owns an endpoint or authority lock in {}",
            home_path.join(".tracedecay").display()
        ))
    );
    holder.stdin_mut().unwrap().write_all(b"release\n").unwrap();
    assert!(
        holder
            .wait_for_exit(LOCAL_READY_TIMEOUT)
            .unwrap()
            .expect("released authority holder should exit")
            .success()
    );
    common::stop_managed_daemon(&home_path);
    let lock = std::fs::File::open(lock_path).unwrap();
    lock.try_lock().unwrap();
    lock.unlock().unwrap();
}

/// A draining daemon waits only for the store mount an in-flight open is
/// inside. Once that mount returns, the open stops before opening the
/// project graph instead of running on to its next composition phase.
#[test]
fn daemon_sigterm_stops_an_in_flight_open_at_the_next_store_boundary() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);

    common::stop_managed_daemon(&home_path);
    let hold = home_path.join("hold-after-project-sessions");
    std::fs::write(&hold, b"hold").unwrap();
    let entered = PathBuf::from(format!("{}.entered", hold.display()));
    let log = home_path.join("daemon.log");
    let mut daemon = common::spawn_tracedecay_daemon_logged(&home_path, &log, {
        let hold = hold.clone();
        move |command| {
            command.env("TRACEDECAY_TEST_HOLD_AFTER_PROJECT_SESSIONS", &hold);
        }
    });
    let _client = connect_initialized_project_client(&home_path, &project_path);
    common::poll_until(
        Instant::now() + Duration::from_secs(30),
        Duration::from_millis(20),
        || entered.is_file().then_some(()),
        || "the project open never mounted its session database".to_owned(),
    );

    send_sigterm(&daemon);
    // Shutdown cancels every admitted open before it starts draining clients.
    common::poll_until(
        Instant::now() + Duration::from_secs(10),
        Duration::from_millis(20),
        || {
            std::fs::read_to_string(&log)
                .unwrap_or_default()
                .contains("outcome=client_drain_start")
                .then_some(())
        },
        || "the daemon never started draining".to_owned(),
    );
    std::fs::remove_file(&hold).unwrap();

    assert!(
        daemon
            .wait_for_exit(Duration::from_secs(3))
            .expect("daemon status should be readable")
            .is_some(),
        "daemon should exit once the held store mount returns"
    );
    let log = std::fs::read_to_string(&log).expect("read daemon log");
    assert!(
        log.contains("event=project_server_warmup outcome=cancelled"),
        "the open must end cancelled: {log}"
    );
    assert!(
        !log.contains("phase=graph_admitted"),
        "a cancelled open must not go on to open the project graph: {log}"
    );
}

#[test]
fn daemon_socket_is_owner_only() {
    let home = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let socket_path = common::daemon_socket_path(&home_path);
    let mut daemon = common::spawn_tracedecay_daemon_with(&home_path, |command| {
        command.arg("--socket").arg(&socket_path);
    });
    let mode = std::fs::metadata(&socket_path)
        .expect("socket metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o600, "daemon socket should be owner-only");

    let pid = daemon.id().to_string();
    let status = std::process::Command::new("kill")
        .args(["-TERM", pid.as_str()])
        .status()
        .expect("send SIGTERM to daemon");
    assert!(status.success(), "kill -TERM should succeed");

    assert!(
        daemon
            .wait_for_exit(Duration::from_secs(3))
            .expect("daemon status should be readable")
            .is_some(),
        "daemon should exit after socket permission test"
    );
}

/// A retained store tool travels to the profile's daemon as one typed
/// invocation: the explicit `--project` rides the handshake with first-touch
/// init allowed, and the decoded request carries the caller's exact fields.
#[test]
fn fact_store_cli_routes_exact_tool_through_daemon() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());

    let daemon = spawn_scripted_retained_daemon(
        &home_path,
        vec![ApplicationProblem::unavailable(
            SafeDiagnostic::new(
                "application.retained.authority-unavailable",
                "first-touch daemon response",
            )
            .expect("diagnostic"),
        )],
    );
    let project_arg = project_path.to_string_lossy().to_string();
    let output = tracedecay_command_with_home(&home_path)
        .current_dir(&project_path)
        .args([
            "tool",
            "--project",
            &project_arg,
            "fact_store_add",
            "--json",
            "--args",
            r#"{"content":"first touch via daemon","category":"decision"}"#,
        ])
        .output()
        .expect("tracedecay tool should run");

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("first-touch daemon response"),
        "tool CLI should print the daemon's answer, got:\n{stdout}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let (handshake, request) = daemon
        .requests
        .recv_timeout(CLI_ROUNDTRIP_TIMEOUT)
        .expect("fake daemon should receive the first-touch invocation");
    assert_eq!(
        handshake["project_path"],
        json!(project_path.to_string_lossy()),
        "{handshake}"
    );
    assert_eq!(handshake["allow_init"], true, "{handshake}");
    let DaemonInvocationPayload::RetainedApplication {
        request: RetainedSurfaceRequestV1::FactStoreAdd(add),
        ..
    } = &request.payload
    else {
        panic!("fact_store_add must travel as a retained invocation: {request:?}");
    };
    assert_eq!(add.content, "first touch via daemon");
    assert_eq!(add.category, Some(FactCategoryV1::Decision));
}

/// Runs `tracedecay tool <name>` against the live daemon and returns the
/// tool's JSON body with the process exit status.
fn live_tool_json(home: &Path, cwd: &Path, tool: &str, args: Value) -> (bool, Value) {
    let mut args = args;
    args["format"] = json!("json");
    let output = tracedecay_command_with_home(home)
        .current_dir(cwd)
        .args(["tool", tool, "--json", "--args", &args.to_string()])
        .output()
        .expect("tracedecay tool should run");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let printed: Value = serde_json::from_str(&stdout).unwrap_or_else(|error| {
        panic!(
            "{tool} printed non-JSON ({error}):\n{stdout}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stderr)
        )
    });
    let body = match printed["content"][0]["text"].as_str() {
        Some(text) => serde_json::from_str(text).expect("tool text JSON"),
        None => printed,
    };
    (output.status.success(), body)
}

/// A graph reader's `project_selector` answers from that exact registered
/// project, not the project the CLI runs in, and an unknown selector is the
/// typed not-found refusal with a failing exit.
#[test]
fn graph_tool_project_selector_answers_from_the_selected_registered_project() {
    let home = TempDir::new().unwrap();
    let active = TempDir::new().unwrap();
    let other = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let active_path = canonical_existing_path(active.path());
    let other_path = canonical_existing_path(other.path());
    init_committed_git_project_with_cli(&home_path, &active_path);
    init_committed_git_project_with_source(
        &home_path,
        &other_path,
        "pub const OTHER_MARKER: u32 = 7;\n",
    );
    let other_id = default_profile_project_id(&other_path);
    let _daemon = spawn_tracedecay_daemon(&home_path);
    let grep = |selector: Option<&str>| {
        let mut args = json!({ "pattern": "OTHER_MARKER", "fixed_strings": true });
        if let Some(project_id) = selector {
            args["project_selector"] = json!({ "project_id": project_id });
        }
        live_tool_json(&home_path, &active_path, "grep", args)
    };

    let (ok, body) = grep(None);
    assert!(ok, "{body}");
    assert_eq!(body["match_count"], 0, "{body}");

    let (ok, body) = grep(Some(&other_id));
    assert!(ok, "{body}");
    assert_eq!(body["match_count"], 1, "{body}");
    assert_eq!(body["results"][0]["file"], "src/lib.rs", "{body}");

    let output = tracedecay_command_with_home(&home_path)
        .current_dir(&active_path)
        .args([
            "tool",
            "grep",
            "--args",
            &json!({
                "pattern": "OTHER_MARKER",
                "project_selector": { "project_id": "proj_unregistered" }
            })
            .to_string(),
        ])
        .output()
        .expect("tracedecay tool should run");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains(
            "project route error (project_route_not_found): registered project not found for project_selector.project_id=proj_unregistered"
        ),
        "{stderr}"
    );
}

/// A fact write's `project_selector` lands in that registered project's
/// store, not the project the CLI runs in.
#[test]
fn fact_store_project_selector_writes_into_the_selected_registered_project() {
    let home = TempDir::new().unwrap();
    let active = TempDir::new().unwrap();
    let other = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let active_path = canonical_existing_path(active.path());
    let other_path = canonical_existing_path(other.path());
    init_committed_git_project_with_cli(&home_path, &active_path);
    init_committed_git_project_with_cli(&home_path, &other_path);
    let other_id = default_profile_project_id(&other_path);
    let _daemon = spawn_tracedecay_daemon(&home_path);

    let (added, body) = live_tool_json(
        &home_path,
        &active_path,
        "fact_store_add",
        json!({
            "content": "Selected beacon: the corpus ships nightly",
            "category": "decision",
            "project_selector": { "project_id": other_id }
        }),
    );
    assert!(added, "{body}");

    let decisions = |cwd: &Path| {
        let (listed, body) = live_tool_json(
            &home_path,
            cwd,
            "fact_store_list",
            json!({ "category": "decision", "min_trust": 0.0 }),
        );
        assert!(listed, "{body}");
        body["outcome"]["value"]["payload"]["facts"]
            .as_array()
            .unwrap_or_else(|| panic!("fact_store_list returned no facts: {body}"))
            .iter()
            .map(|projection| projection["fact"]["content"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        decisions(&other_path),
        vec![json!("Selected beacon: the corpus ships nightly")]
    );
    assert_eq!(decisions(&active_path), Vec::<Value>::new());
}

/// Removing or superseding an unknown fact id is the same typed not-found
/// refusal, with a failing exit, that getting it is.
#[test]
fn fact_store_effects_on_an_unknown_fact_id_refuse_like_get() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_committed_git_project_with_cli(&home_path, &project_path);
    let _daemon = spawn_tracedecay_daemon(&home_path);

    let (added, body) = live_tool_json(
        &home_path,
        &project_path,
        "fact_store_add",
        json!({ "content": "Known beacon: builds run on push", "category": "decision" }),
    );
    assert!(added, "{body}");
    let known = body["outcome"]["value"]["payload"]["result"]["fact"]["fact"]["fact_id"]
        .as_str()
        .unwrap_or_else(|| panic!("fact_store_add returned no fact id: {body}"))
        .to_owned();
    let mut unknown = known.clone();
    let last = unknown.pop().expect("fact id is not empty");
    unknown.push(if last == '0' { '1' } else { '0' });

    for (tool, args) in [
        ("fact_store_get", json!({ "fact_id": unknown })),
        ("fact_store_remove", json!({ "fact_id": unknown })),
        (
            "fact_store_supersede",
            json!({ "fact_id": unknown, "superseded_by": known }),
        ),
    ] {
        let (succeeded, body) = live_tool_json(&home_path, &project_path, tool, args);
        assert!(!succeeded, "{tool} of an unknown fact id exited 0: {body}");
        assert_eq!(
            body["problem"]["code"], "not_found_or_not_authorized",
            "{tool}: {body}"
        );
    }
}

/// Retained memory and LCM calls answer through the daemon's typed owner on
/// both targets: the profile target from a directory outside any project, and
/// the project target. `fact_store_related` shares its page shape with
/// `fact_store_probe`, so it proves the client decodes the named variant.
#[test]
fn retained_tool_calls_answer_through_the_live_daemon_owner() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);
    let _daemon = spawn_tracedecay_daemon(&home_path);
    let nowhere = home_path.join("nowhere");
    std::fs::create_dir_all(&nowhere).unwrap();

    let (added, body) = live_tool_json(
        &home_path,
        &nowhere,
        "fact_store_add",
        json!({
            "content": "Profile beacon: the operator prefers terse answers",
            "category": "user_pref",
            "memory_scope": "user"
        }),
    );
    assert!(added, "{body}");
    let (searched, body) = live_tool_json(
        &home_path,
        &nowhere,
        "fact_store_search",
        json!({ "query": "terse answers", "memory_scope": "user" }),
    );
    assert!(searched, "{body}");
    let payload = &body["outcome"]["value"]["payload"];
    assert_eq!(payload["owner"], json!({"kind": "profile"}), "{body}");
    assert_eq!(
        payload["hits"][0]["fact"]["content"], "Profile beacon: the operator prefers terse answers",
        "{body}"
    );

    let (related, body) = live_tool_json(
        &home_path,
        &nowhere,
        "fact_store_related",
        json!({ "entity": "operator", "memory_scope": "user" }),
    );
    assert!(related, "{body}");
    assert_eq!(body["outcome"]["outcome"], "evidence", "{body}");
    assert_eq!(
        body["outcome"]["value"]["payload"]["owner"],
        json!({"kind": "profile"}),
        "{body}"
    );

    let (status_ok, body) = live_tool_json(
        &home_path,
        &nowhere,
        "lcm_status",
        json!({ "storage_scope": "user" }),
    );
    assert!(status_ok, "{body}");
    assert_eq!(
        body["outcome"]["value"]["payload"]["lcm"]["summary_convergence"],
        json!({
            "pending_session_count": 0,
            "retryable_session_count": 0,
            "current_session_count": 0,
            "unavailable_session_count": 0,
            "permanent_session_count": 0,
            "reasons": []
        }),
        "{body}"
    );
    assert!(
        body["scope"]["project_id"]
            .as_str()
            .is_some_and(|id| id.starts_with("tracedecay.profile-session.profile.")),
        "{body}"
    );

    let (added, body) = live_tool_json(
        &home_path,
        &project_path,
        "fact_store_add",
        json!({
            "content": "Project beacon: releases ship on Thursdays",
            "category": "decision"
        }),
    );
    assert!(added, "{body}");
    let (related, body) = live_tool_json(
        &home_path,
        &project_path,
        "fact_store_related",
        json!({ "entity": "releases" }),
    );
    assert!(related, "{body}");
    assert_eq!(body["outcome"]["outcome"], "evidence", "{body}");
    assert_eq!(
        body["outcome"]["value"]["payload"]["owner"]["kind"], "project",
        "{body}"
    );
}

#[test]
fn configuration_tool_cli_persists_effects_and_fails_on_stale_cas() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);
    let daemon = spawn_tracedecay_daemon(&home_path);

    let initial = configuration_tool_success(
        &home_path,
        &project_path,
        "configuration_get",
        json!({ "key": "telemetry.timings.v1" }),
    );
    let project_id = initial["scope"]["project_id"]
        .as_str()
        .expect("configuration scope project id")
        .to_owned();
    let initial_revision = initial["outcome"]["value"]["payload"]["revision_id"]
        .as_str()
        .expect("configuration get revision")
        .to_owned();
    let initial_value = initial["outcome"]["value"]["payload"]["effective_value"]["value"]
        .as_bool()
        .expect("initial telemetry timings value");
    let next_value = !initial_value;
    let mutation = json!({
        "layer": {
            "kind": "project",
            "project_id": project_id,
        },
        "key": "telemetry.timings.v1",
        "value": {
            "kind": "boolean",
            "value": next_value,
        },
        "expected_revision": initial_revision,
        "idempotency_key": "configuration.idempotency.cli-restart-survival",
    });

    configuration_tool_success(
        &home_path,
        &project_path,
        "configuration_set",
        mutation.clone(),
    );
    let advanced = configuration_tool_success(
        &home_path,
        &project_path,
        "configuration_observed_state",
        json!({}),
    );
    let advanced_revision = advanced["outcome"]["value"]["payload"][0]["desired_revision_id"]
        .as_str()
        .expect("advanced configuration revision")
        .to_owned();
    assert_ne!(advanced_revision, initial_revision);

    drop(daemon);
    let _restarted_daemon = spawn_tracedecay_daemon(&home_path);
    let reloaded = configuration_tool_success(
        &home_path,
        &project_path,
        "configuration_get",
        json!({ "key": "telemetry.timings.v1" }),
    );
    assert_eq!(
        reloaded["outcome"]["value"]["payload"]["effective_value"]["value"], next_value,
        "the CLI mutation must survive a daemon restart and affect the resolved setting"
    );
    assert_eq!(
        reloaded["outcome"]["value"]["payload"]["revision_id"], advanced_revision,
        "configuration get must return the revision accepted by the next mutation CAS"
    );

    let stale_mutation = json!({
        "layer": {
            "kind": "project",
            "project_id": project_id,
        },
        "key": "telemetry.timings.v1",
        "value": {
            "kind": "boolean",
            "value": initial_value,
        },
        "expected_revision": initial_revision,
        // A distinct key from the accepted write above: sharing one key would
        // make this a replay of that effect, so the revision-CAS conflict this
        // case asserts could never be observed.
        "idempotency_key": "configuration.idempotency.cli-stale-revision-cas",
    });
    let project_arg = project_path.to_string_lossy().to_string();
    let stale_arguments = serde_json::to_string(&stale_mutation).unwrap();
    let mut command = tracedecay_command_with_home(&home_path);
    command.current_dir(&project_path).args([
        "tool",
        "--project",
        project_arg.as_str(),
        "configuration_set",
        "--args",
        stale_arguments.as_str(),
        "--json",
    ]);
    let stale = run_command_with_timeout(command, CLI_ROUNDTRIP_TIMEOUT);
    assert!(
        !stale.status.success(),
        "a stale configuration write must fail the shell gate\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&stale.stdout),
        String::from_utf8_lossy(&stale.stderr)
    );
    let stale_payload: Value =
        serde_json::from_slice(&stale.stdout).expect("stale write problem JSON");
    assert_eq!(
        stale_payload["structuredContent"]["problem"]["kind"],
        "conflict"
    );
    assert_eq!(
        stale_payload["structuredContent"]["problem"]["code"],
        "configuration.conflict"
    );
}

#[test]
fn automation_config_patch_rejects_stale_revision_after_disjoint_update() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);
    let daemon = spawn_tracedecay_daemon(&home_path);

    let initial_automation = configuration_tool_success(
        &home_path,
        &project_path,
        "configuration_get",
        json!({ "key": "automation.settings.v1" }),
    );
    let project_id = initial_automation["scope"]["project_id"]
        .as_str()
        .expect("configuration scope project id")
        .to_owned();
    let initial_revision = initial_automation["outcome"]["value"]["payload"]["revision_id"]
        .as_str()
        .expect("initial automation revision")
        .to_owned();

    let initial_telemetry = configuration_tool_success(
        &home_path,
        &project_path,
        "configuration_get",
        json!({ "key": "telemetry.timings.v1" }),
    );
    let telemetry_enabled =
        initial_telemetry["outcome"]["value"]["payload"]["effective_value"]["value"]
            .as_bool()
            .expect("initial telemetry timings value");
    let disjoint_value = !telemetry_enabled;

    let mut applied_command = tracedecay_command_with_home(&home_path);
    applied_command.current_dir(&project_path).args([
        "automation",
        "config",
        "set",
        "--timeout-secs",
        "90",
    ]);
    let applied = run_command_with_timeout(applied_command, CLI_ROUNDTRIP_TIMEOUT);
    assert!(
        applied.status.success(),
        "the first automation patch should succeed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&applied.stdout),
        String::from_utf8_lossy(&applied.stderr)
    );
    let applied_payload: Value =
        serde_json::from_slice(&applied.stdout).expect("automation set JSON");
    assert_eq!(applied_payload["effective"]["timeout_secs"], 90);
    assert!(
        String::from_utf8_lossy(&applied.stderr).contains("Receipt:"),
        "a changed automation patch must report its durable receipt\nstderr:\n{}",
        String::from_utf8_lossy(&applied.stderr)
    );

    let applied_automation = configuration_tool_success(
        &home_path,
        &project_path,
        "configuration_get",
        json!({ "key": "automation.settings.v1" }),
    );
    let success_revision = applied_automation["outcome"]["value"]["payload"]["revision_id"]
        .as_str()
        .expect("applied automation revision")
        .to_owned();
    assert_ne!(success_revision, initial_revision);

    let race_proxy = spawn_automation_revision_race_proxy(&home_path, &project_id, disjoint_value);
    let mut raced_command = tracedecay_command_with_home(&home_path);
    raced_command
        .env(SOCKET_ENV, race_proxy.socket_path())
        .current_dir(&project_path)
        .args(["automation", "config", "set", "--timeout-secs", "120"]);
    let raced = run_command_with_timeout(raced_command, CLI_ROUNDTRIP_TIMEOUT);
    let raced_stderr = String::from_utf8_lossy(&raced.stderr);
    assert!(
        !raced.status.success(),
        "the automation patch must lose the deterministic disjoint CAS race\nstdout:\n{}\nstderr:\n{raced_stderr}",
        String::from_utf8_lossy(&raced.stdout)
    );
    assert!(
        raced_stderr.contains("configuration.conflict"),
        "the stale automation patch must surface the typed conflict\nstderr:\n{raced_stderr}"
    );
    assert!(
        race_proxy.injection_error().is_none(),
        "the proxy's disjoint update must commit: {:?}",
        race_proxy.injection_error()
    );
    drop(race_proxy);

    let final_automation = configuration_tool_success(
        &home_path,
        &project_path,
        "configuration_get",
        json!({ "key": "automation.settings.v1" }),
    );
    let final_revision = final_automation["outcome"]["value"]["payload"]["revision_id"]
        .as_str()
        .expect("final automation revision")
        .to_owned();
    assert_ne!(
        final_revision, success_revision,
        "the disjoint update must advance the global configuration revision"
    );
    assert_eq!(
        final_automation["outcome"]["value"]["payload"]["effective_value"]["value"]["timeout_secs"],
        90,
        "the rejected stale automation patch must not overwrite the earlier value"
    );

    let final_telemetry = configuration_tool_success(
        &home_path,
        &project_path,
        "configuration_get",
        json!({ "key": "telemetry.timings.v1" }),
    );
    assert_eq!(
        final_telemetry["outcome"]["value"]["payload"]["effective_value"]["value"], disjoint_value,
        "the disjoint update must survive the rejected automation CAS"
    );

    let mut noop_command = tracedecay_command_with_home(&home_path);
    noop_command.current_dir(&project_path).args([
        "automation",
        "config",
        "set",
        "--timeout-secs",
        "90",
    ]);
    let noop = run_command_with_timeout(noop_command, CLI_ROUNDTRIP_TIMEOUT);
    assert!(
        noop.status.success(),
        "the current automation value should remain a successful no-op\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&noop.stdout),
        String::from_utf8_lossy(&noop.stderr)
    );
    assert!(
        !String::from_utf8_lossy(&noop.stderr).contains("Receipt:"),
        "a no-op must not emit another receipt\nstderr:\n{}",
        String::from_utf8_lossy(&noop.stderr)
    );
    let noop_automation = configuration_tool_success(
        &home_path,
        &project_path,
        "configuration_get",
        json!({ "key": "automation.settings.v1" }),
    );
    assert_eq!(
        noop_automation["outcome"]["value"]["payload"]["revision_id"], final_revision,
        "the no-op must not advance the configuration revision"
    );

    drop(daemon);
}

struct AutomationRevisionRaceProxy {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
    _temp_dir: TempDir,
    proxy_path: PathBuf,
    authority_path: PathBuf,
    original_authority: Vec<u8>,
    injection_errors: mpsc::Receiver<String>,
}

impl AutomationRevisionRaceProxy {
    fn socket_path(&self) -> &Path {
        &self.proxy_path
    }

    fn injection_error(&self) -> Option<String> {
        self.injection_errors.try_recv().ok()
    }
}

impl Drop for AutomationRevisionRaceProxy {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        let _ = std::fs::remove_file(&self.proxy_path);
        let _ = std::fs::write(&self.authority_path, &self.original_authority);
    }
}

fn spawn_automation_revision_race_proxy(
    home: &Path,
    project_id: &str,
    disjoint_value: bool,
) -> AutomationRevisionRaceProxy {
    let real_socket = common::daemon_socket_path(home);
    let authority_path = crate::common::daemon_authority_path(&home.join(".tracedecay"));
    let original_authority =
        std::fs::read(&authority_path).expect("daemon authority record should exist");
    let mut authority: Value =
        serde_json::from_slice(&original_authority).expect("daemon authority record JSON");
    let auth_token = authority["auth_token"]
        .as_str()
        .expect("daemon auth token")
        .to_owned();

    let temp_dir = TempDir::new().expect("race proxy temp directory");
    let proxy_path = temp_dir.path().join("daemon.sock");
    let listener = UnixListener::bind(&proxy_path).expect("bind race proxy socket");
    listener
        .set_nonblocking(true)
        .expect("set race proxy listener nonblocking");

    authority["endpoint"] = json!({
        "kind": "unix",
        "address": proxy_path.to_string_lossy(),
    });
    std::fs::write(
        &authority_path,
        serde_json::to_vec(&authority).expect("authority JSON"),
    )
    .expect("rewrite authority endpoint for race proxy");

    let (error_tx, injection_errors) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let accept_stop = Arc::clone(&stop);
    let automation_gets = Arc::new(AtomicU32::new(0));
    let thread = std::thread::spawn(move || {
        while !accept_stop.load(Ordering::Acquire) {
            match listener.accept() {
                Ok((client, _)) => {
                    let real_socket = real_socket.clone();
                    let auth_token = auth_token.clone();
                    let project_id = project_id.to_owned();
                    let error_tx = error_tx.clone();
                    let automation_gets = Arc::clone(&automation_gets);
                    std::thread::spawn(move || {
                        handle_automation_race_connection(
                            client,
                            &real_socket,
                            &auth_token,
                            &project_id,
                            disjoint_value,
                            automation_gets,
                            error_tx,
                        );
                    });
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("race proxy accept failed: {error}"),
            }
        }
    });

    AutomationRevisionRaceProxy {
        stop,
        thread: Some(thread),
        _temp_dir: temp_dir,
        proxy_path,
        authority_path,
        original_authority,
        injection_errors,
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_automation_race_connection(
    client: UnixStream,
    real_socket: &Path,
    auth_token: &str,
    project_id: &str,
    disjoint_value: bool,
    automation_gets: Arc<AtomicU32>,
    error_tx: mpsc::Sender<String>,
) {
    let mut client_reader = BufReader::new(client.try_clone().expect("clone client stream"));
    let mut client_writer = client;
    let server = UnixStream::connect(real_socket).expect("connect race proxy to daemon");
    let mut server_reader = BufReader::new(server.try_clone().expect("clone daemon stream"));
    let mut server_writer = server;
    let mut auth_line = None;
    let mut handshake_line = None;
    let mut request_line = String::new();

    loop {
        request_line.clear();
        let read = client_reader
            .read_line(&mut request_line)
            .expect("read race proxy client request");
        if read == 0 {
            break;
        }
        let trimmed = request_line.trim();
        server_writer
            .write_all(request_line.as_bytes())
            .expect("forward race proxy request");
        server_writer.flush().expect("flush race proxy request");

        if DaemonAuthPreface::from_line(trimmed).is_ok() {
            auth_line = Some(trimmed.to_owned());
            continue;
        }
        let request: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(_) => {
                handshake_line = Some(trimmed.to_owned());
                continue;
            }
        };
        if request.get("protocol").and_then(Value::as_str) != Some(DAEMON_INVOCATION_PROTOCOL) {
            handshake_line = Some(trimmed.to_owned());
            continue;
        }

        let mut response_line = String::new();
        server_reader
            .read_line(&mut response_line)
            .expect("read race proxy daemon response");
        let response: Value =
            serde_json::from_str(&response_line).expect("decode race proxy daemon response");

        let is_apply_snapshot_get = request["operation"].as_str() == Some("configuration")
            && request["surface_operation"].as_str() == Some("configuration_get")
            && request["request"]["operation"].as_str() == Some("get")
            && request["request"]["request"]["key"].as_str() == Some("automation.settings.v1")
            && automation_gets.fetch_add(1, Ordering::AcqRel) == 1;
        if is_apply_snapshot_get {
            if let Err(error) = inject_automation_race_disjoint_update(
                real_socket,
                auth_token,
                &auth_line,
                &handshake_line,
                &request,
                &response,
                project_id,
                disjoint_value,
            ) {
                let _ = error_tx.send(error);
            }
        }

        client_writer
            .write_all(response_line.as_bytes())
            .expect("forward race proxy response");
        client_writer.flush().expect("flush race proxy response");
    }
}

fn inject_automation_race_disjoint_update(
    real_socket: &Path,
    auth_token: &str,
    auth_line: &Option<String>,
    handshake_line: &Option<String>,
    get_request: &Value,
    get_response: &Value,
    project_id: &str,
    disjoint_value: bool,
) -> Result<(), String> {
    let revision = get_response
        .pointer("/outcome/outcome/value/payload/revision_id")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("automation read omitted revision: {get_response}"))?;
    let request_id = get_request["request_id"]
        .as_str()
        .unwrap_or("automation-race");
    let mut injected = get_request.clone();
    injected["request_id"] = json!(format!("{request_id}-disjoint-race"));
    injected["surface_operation"] = json!("configuration_set");
    injected["request"] = json!({
        "operation": "set",
        "request": {
            "layer": {
                "kind": "project",
                "project_id": project_id,
            },
            "key": "telemetry.timings.v1",
            "value": {
                "kind": "boolean",
                "value": disjoint_value,
            },
            "expected_revision": revision,
            "idempotency_key": "configuration.idempotency.automation-race-disjoint-update",
        },
    });

    let mut stream = UnixStream::connect(real_socket).map_err(|error| error.to_string())?;
    let preface = auth_line
        .clone()
        .unwrap_or_else(|| DaemonAuthPreface::new(auth_token).to_line().unwrap());
    writeln!(stream, "{preface}").map_err(|error| error.to_string())?;
    if let Some(handshake) = handshake_line {
        writeln!(stream, "{handshake}").map_err(|error| error.to_string())?;
    }
    writeln!(stream, "{injected}").map_err(|error| error.to_string())?;
    stream.flush().map_err(|error| error.to_string())?;

    let mut reader = BufReader::new(stream.try_clone().map_err(|error| error.to_string())?);
    let mut response_line = String::new();
    reader
        .read_line(&mut response_line)
        .map_err(|error| error.to_string())?;
    let response: Value = serde_json::from_str(&response_line)
        .map_err(|error| format!("invalid disjoint update response: {error}; {response_line}"))?;
    if response.get("problem").is_some()
        || response
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|status| status == "application_problem")
    {
        return Err(response_line);
    }
    Ok(())
}

#[test]
fn daemon_reuses_project_engine_across_tool_clients() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_committed_git_project_with_cli(&home_path, &project_path);
    let _daemon = spawn_tracedecay_daemon(&home_path);

    let first_tool_calls = wait_for_tool_status_server_tool_calls(&home_path, &project_path);
    let second_tool_calls = wait_for_tool_status_server_tool_calls(&home_path, &project_path);

    // `init` is brokered through the daemon now (`tracedecay_status` then
    // `tracedecay_admin_sync`), so the fixture has already spent tool calls on
    // this engine and the first counted call here is no longer call number one.
    // What this test is about survives that: the counter is the engine's, so
    // the first client's call is counted and a second client's call is exactly
    // one more on the same engine.
    assert!(
        first_tool_calls >= 1,
        "the first client's tool call should be counted, got {first_tool_calls}"
    );
    assert_eq!(
        second_tool_calls,
        first_tool_calls + 1,
        "the second client should reuse the daemon engine and see exactly one more tool call"
    );
}

#[test]
fn doctor_keeps_live_daemon_database_healthy_without_compaction() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    // Doctor's CodeIndex family reports an unmounted code index as an
    // issue, and `doctor` exits nonzero on any issue. The index is git-backed,
    // so a non-repository fixture would fail this journey on the fixture's own
    // shape rather than on anything doctor did to the live database.
    init_committed_git_project_with_cli(&home_path, &project_path);

    let data_root = profile_sharded_data_root(
        &home_path.join(".tracedecay"),
        &default_profile_project_id(&project_path),
    );
    let db_path = data_root.join(tracedecay_runtime_core::config::DB_FILENAME);
    // The init daemon keeps publishing into the store after init returns, so
    // seed between daemons. Dropping the probe table frees its pages and keeps
    // the exact schema the next daemon requires on open.
    common::stop_managed_daemon(&home_path);
    common::create_runtime().block_on(async {
        let (db, _) = crate::common::open_test_database(&db_path)
            .await
            .expect("open graph database");
        db.execute_write_batch(
            "seed doctor daemon reclaimable pages fixture",
            "CREATE TABLE doctor_daemon_probe (payload BLOB);\
                 WITH RECURSIVE count(x) AS (\
                     VALUES(1) UNION ALL SELECT x + 1 FROM count WHERE x < 128\
                 )\
                 INSERT INTO doctor_daemon_probe SELECT zeroblob(8192) FROM count;\
                 DROP TABLE doctor_daemon_probe;",
        )
        .await
        .expect("seed reclaimable pages");
        db.checkpoint().await.expect("checkpoint fixture");
    });

    let _daemon = spawn_tracedecay_daemon(&home_path);
    let first_tool_calls = wait_for_tool_status_server_tool_calls(&home_path, &project_path);
    let output = tracedecay_command_with_home(&home_path)
        .arg("doctor")
        .current_dir(&project_path)
        .output()
        .expect("doctor should run");
    assert!(
        output.status.success(),
        "doctor failed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        !stderr.contains("Compacting database") && !stderr.contains("VACUUM"),
        "doctor must stay read-only while daemon owns the database:\n{stderr}"
    );

    let second_tool_calls = wait_for_tool_status_server_tool_calls(&home_path, &project_path);
    assert!(
        second_tool_calls > first_tool_calls,
        "daemon project engine must remain usable after doctor"
    );
}

#[test]
fn doctor_reports_an_unenrolled_project_without_recovery_guidance() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let _daemon = spawn_tracedecay_daemon(&home_path);

    let output = tracedecay_command_with_home(&home_path)
        .arg("doctor")
        .current_dir(&project_path)
        .output()
        .expect("doctor should run");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("not enrolled"),
        "doctor did not report the project as not enrolled:\n{stderr}"
    );
    assert!(
        stderr.contains("tracedecay init"),
        "doctor did not name the enroll command:\n{stderr}"
    );
    assert!(
        !stderr.contains("daemon closed the connection"),
        "doctor treated not-enrolled as a closed connection:\n{stderr}"
    );
    assert!(
        !stderr.contains("Preserve this recovery set") && !stderr.contains("WAL:"),
        "doctor printed store-recovery guidance for an unenrolled project:\n{stderr}"
    );
}

const INGEST_COVERAGE_FINDING: &str = "observability: durable ingest coverage records no refused \
     source records (observability.ingest-coverage.converged)";
const PROFILE_AUTHORITY_FINDING: &str = "storage_runtime: the exact registered profile and \
     profile-session authorities are attached (profile.authority.registered)";

fn doctor_json(home: &Path, project: &Path) -> (Option<i32>, Value, String) {
    let output = tracedecay_command_with_home(home)
        .args(["doctor", "--json"])
        .current_dir(project)
        .output()
        .expect("doctor --json should run");
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let document = serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!(
            "doctor --json stdout is not one JSON document ({error}):\n{}\nstderr:\n{stderr}",
            String::from_utf8_lossy(&output.stdout)
        )
    });
    for report_line in ["tracedecay doctor v", "Binary: ", "\x1b["] {
        assert!(
            !stderr.contains(report_line),
            "doctor --json must not also write the human report to stderr:\n{stderr}"
        );
    }
    (output.status.code(), document, stderr)
}

/// The identity of each projected finding: family, state, and evidence.
/// Statements carry live measurements (resident MiB), so equality across two
/// reads is judged on identity plus the surrounding coverage record.
fn doctor_finding_identities(payload: &Value) -> Vec<Value> {
    payload["entries"]
        .as_array()
        .unwrap_or_else(|| panic!("findings payload has no entries array: {payload}"))
        .iter()
        .map(|entry| {
            json!([
                entry["finding"]["family"],
                entry["finding"]["state"],
                entry["finding"]["evidence"],
            ])
        })
        .collect()
}

fn doctor_route_findings(url: &str) -> Value {
    ureq::get(url)
        .call()
        .unwrap_or_else(|error| panic!("GET {url} failed: {error}"))
        .into_body()
        .read_json()
        .unwrap_or_else(|error| panic!("GET {url} returned no JSON envelope: {error}"))
}

/// One doctor: the CLI asks the running daemon for its canonical findings and
/// renders them with the daemon's own statements, and `--json` carries the
/// findings `/api/doctor/findings` serves, projected by the same authority.
#[test]
fn doctor_renders_the_daemon_canonical_findings_the_dashboard_serves() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_committed_git_project_with_cli(&home_path, &project_path);
    let _daemon = spawn_tracedecay_daemon(&home_path);
    // A freshly started daemon answers Doctor with the typed mounting state
    // until the project runtime that owns the report has mounted.
    wait_for_tool_status_server_tool_calls(&home_path, &project_path);

    let doctor = tracedecay_command_with_home(&home_path)
        .arg("doctor")
        .current_dir(&project_path)
        .output()
        .expect("doctor should run");
    let stderr = String::from_utf8_lossy(&doctor.stderr);
    assert_eq!(doctor.status.code(), Some(0), "doctor exit:\n{stderr}");
    for statement in [INGEST_COVERAGE_FINDING, PROFILE_AUTHORITY_FINDING] {
        assert!(
            stderr.contains(statement),
            "doctor omitted the daemon finding `{statement}`:\n{stderr}"
        );
    }
    assert!(
        stderr.contains(" language_server: "),
        "doctor omitted the daemon's language-server finding:\n{stderr}"
    );

    // `lsp servers` takes the same runtime read Doctor does, so it resolves
    // analyzer availability through the daemon instead of this shell's PATH.
    let lsp = tracedecay_command_with_home(&home_path)
        .args(["lsp", "servers", "--json"])
        .current_dir(&project_path)
        .output()
        .expect("lsp servers should run");
    let lsp_inventory: Value = serde_json::from_slice(&lsp.stdout).unwrap_or_else(|error| {
        panic!(
            "lsp servers --json printed no JSON ({error}):\n{}",
            String::from_utf8_lossy(&lsp.stderr)
        )
    });
    assert_eq!(
        (
            &lsp_inventory["resolution"],
            &lsp_inventory["daemon_unavailable"]
        ),
        (&json!("daemon"), &Value::Null),
        "{lsp_inventory}"
    );

    let dashboard = tracedecay_command_with_home(&home_path)
        .args(["dashboard", "--host", "127.0.0.1", "--port", "0"])
        .current_dir(&project_path)
        .output()
        .expect("dashboard should start");
    let stdout = String::from_utf8_lossy(&dashboard.stdout);
    let launch_url = stdout
        .lines()
        .find_map(|line| line.strip_prefix("tracedecay dashboard listening on "))
        .unwrap_or_else(|| {
            panic!(
                "dashboard announced no URL:\n{stdout}\n{}",
                String::from_utf8_lossy(&dashboard.stderr)
            )
        });
    // The launch URL (`http://ADDR/?token=T`) carries the API token; as
    // userinfo, ureq sends it as the Basic password.
    let (origin, token) = launch_url
        .trim()
        .split_once("/?token=")
        .unwrap_or_else(|| panic!("dashboard launch URL carries no token: {launch_url}"));
    let authority = origin
        .strip_prefix("http://")
        .unwrap_or_else(|| panic!("dashboard launch URL is not loopback HTTP: {launch_url}"));
    let findings_url = format!("http://tracedecay:{token}@{authority}/api/doctor/findings");

    // Live producers (table-growth sampling) may settle between reads, so the
    // comparison is taken once the route answers the same identity on both
    // sides of the CLI read.
    for _ in 0..3 {
        let before = doctor_route_findings(&findings_url);
        let (code, document, stderr) = doctor_json(&home_path, &project_path);
        let after = doctor_route_findings(&findings_url);
        if doctor_finding_identities(&before["payload"])
            != doctor_finding_identities(&after["payload"])
        {
            continue;
        }
        assert_eq!(code, Some(0), "doctor --json exit:\n{stderr}");
        assert_eq!(document["outcome"], "healthy", "{document}");
        let findings = &document["daemon_findings"];
        assert_eq!(findings["state"], "observed", "{document}");
        assert_eq!(findings["domain_state"], before["domain_state"]);
        assert_eq!(findings["coverage"], before["coverage"]);
        let (cli, route) = (&findings["payload"], &before["payload"]);
        assert_eq!(
            doctor_finding_identities(cli),
            doctor_finding_identities(route)
        );
        for field in [
            "family_filter",
            "report_coverage",
            "known_families",
            "schema_convergences",
            "storage_kind_statuses",
            "note",
        ] {
            assert_eq!(cli[field], route[field], "`{field}` differs");
        }
        let ingest_statement = |payload: &Value| {
            payload["entries"]
                .as_array()
                .and_then(|entries| {
                    entries.iter().find(|entry| {
                        entry["finding"]["evidence"][0]["reference"]
                            == "observability.ingest-coverage.converged"
                    })
                })
                .map(|entry| entry["finding"]["coverage"]["statement"].clone())
        };
        assert_eq!(
            ingest_statement(cli),
            Some(json!(
                "durable ingest coverage records no refused source records"
            ))
        );
        assert_eq!(ingest_statement(cli), ingest_statement(route));
        assert!(
            document["checks"]
                .as_array()
                .is_some_and(|checks| checks.contains(&json!({
                    "level": "pass",
                    "message": INGEST_COVERAGE_FINDING,
                }))),
            "{document}"
        );
        return;
    }
    panic!("/api/doctor/findings never answered the same findings twice in a row");
}

/// With no daemon listening, Doctor still runs its binary-local checks and
/// names the typed `daemon_unavailable` state as the operator's pending step.
#[test]
fn doctor_without_a_daemon_reports_daemon_unavailable_as_pending() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());

    let output = tracedecay_command_with_home(&home_path)
        .arg("doctor")
        .current_dir(&project_path)
        .output()
        .expect("doctor should run");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(75), "doctor exit:\n{stderr}");
    assert!(
        stderr.contains(
            "daemon_unavailable: no TraceDecay daemon is listening for this profile, so the \
             daemon's canonical Doctor findings were not read and only binary-local checks ran. \
             Pending operator action: start the daemon (`tracedecay daemon start` for the \
             managed service, or `tracedecay daemon run`), then re-run `tracedecay doctor`"
        ),
        "{stderr}"
    );
    assert!(
        stderr.contains("Version: "),
        "binary-local checks must still run:\n{stderr}"
    );

    let (code, document, stderr) = doctor_json(&home_path, &project_path);
    assert_eq!(code, Some(75), "doctor --json exit:\n{stderr}");
    assert_eq!(document["outcome"], "pending_operator_action");
    assert_eq!(
        document["daemon_findings"],
        json!({"state": "daemon_unavailable"})
    );
    assert_eq!(document["issues"], 0, "{document}");
    assert!(
        document["checks"]
            .as_array()
            .is_some_and(|checks| checks.iter().any(|check| check["message"]
                .as_str()
                .is_some_and(|m| m.starts_with("Binary: ")))),
        "the quiet report must still record every check line: {document}"
    );
}

#[test]
fn daemon_project_handshake_uses_client_profile_identity() {
    let daemon_home = TempDir::new().unwrap();
    let client_home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let daemon_home_path = canonical_existing_path(daemon_home.path());
    let client_home_path = canonical_existing_path(client_home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&client_home_path, &project_path);
    let _daemon = spawn_tracedecay_daemon(&daemon_home_path);

    let project_arg = project_path.to_string_lossy().to_string();
    let output = tracedecay_command_with_home(&client_home_path)
        .current_dir(&project_path)
        .env(
            "TRACEDECAY_DAEMON_SOCKET",
            common::daemon_socket_path(&daemon_home_path),
        )
        .args(["tool", "--project", &project_arg])
        .args(SCOPE_SET_PROBE)
        .output()
        .expect("tracedecay tool multi_root_scope_set_read should run");

    assert_scope_set_probe_answered(
        &output,
        "daemon should open the client's profile-sharded project",
    );
}

/// Retained tools reach the daemon through the client profile's own authority
/// record, so the daemon serving that profile sees the profile's stale
/// `config.json` and must neither read it into the configuration authority
/// nor rewrite it.
#[test]
fn daemon_first_touch_uses_registered_runtime_without_rewriting_legacy_config() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);

    let project_id = default_profile_project_id(&project_path);
    let config_path = home_path
        .join(".tracedecay/projects")
        .join(project_id)
        .join("config.json");
    std::fs::write(&config_path, b"{not json").unwrap();

    let _daemon = spawn_tracedecay_daemon(&home_path);
    let project_arg = project_path.to_string_lossy().to_string();
    let output = tracedecay_command_with_home(&home_path)
        .current_dir(&project_path)
        .args([
            "tool",
            "--project",
            &project_arg,
            "fact_store_add",
            "--json",
            "--args",
            r#"{"content":"do not hide config errors","category":"decision"}"#,
        ])
        .output()
        .expect("tracedecay tool should run");

    assert!(
        output.status.success(),
        "daemon dispatch must use the registered configuration revision instead of re-entering \
         legacy first-touch migration\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Status: `success`") && stdout.contains("fact_store_add"),
        "registered runtime should execute the requested tool\nstdout:\n{stdout}"
    );
    assert_eq!(
        std::fs::read_to_string(config_path).unwrap(),
        "{not json",
        "bad config should remain unchanged after rejected first-touch init"
    );
}

#[test]
fn daemon_project_handshake_uses_registry_backed_profile_store_without_marker() {
    let client_home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let client_home_path = canonical_existing_path(client_home.path());
    let project_path = canonical_existing_path(project.path());

    std::fs::create_dir_all(project_path.join("src")).unwrap();
    std::fs::write(
        project_path.join("src/lib.rs"),
        "pub fn answer() -> u32 { 42 }\n",
    )
    .unwrap();
    pin_fixture_repository_identity(&project_path, "proj_daemon_registry").unwrap();

    crate::common::initialize_tracedecay_cli_project(&client_home_path, &project_path);
    // Repository identity lives in the git common dir now, so the fixture no
    // longer plants a repo-local marker directory. "No marker" is exactly the
    // shape this test needs, so an already-absent directory is the modeled
    // state rather than a setup failure.
    crate::cli_non_interactive_test::remove_repo_local_marker_dir_if_present(&project_path);

    let _daemon = spawn_tracedecay_daemon(&client_home_path);
    let project_arg = project_path.to_string_lossy().to_string();
    let output = tracedecay_command_with_home(&client_home_path)
        .current_dir(&project_path)
        .args(["tool", "--project", &project_arg, "active_project"])
        .output()
        .expect("tracedecay tool active_project should run");

    assert!(
        output.status.success(),
        "daemon should open registry-backed profile store without a checkout marker\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("proj_daemon_registry"),
        "active_project should report the registered profile store id\nstdout:\n{stdout}"
    );
}

#[test]
fn daemon_project_handshake_uses_registered_remote_store_after_rename() {
    let client_home = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    let client_home_path = canonical_existing_path(client_home.path());
    let original_path = workspace.path().join("repo-before-rename");
    let renamed_path = workspace.path().join("repo-after-rename");

    std::fs::create_dir_all(&original_path).unwrap();
    git(&original_path, &["init"]);
    git(
        &original_path,
        &[
            "remote",
            "add",
            "origin",
            "git@github.com:ScriptedAlchemy/tracedecay.git",
        ],
    );
    init_project_with_cli(&client_home_path, &original_path);
    let original_project_id = default_profile_project_id(&canonical_existing_path(&original_path));
    std::fs::rename(&original_path, &renamed_path).unwrap();
    let renamed_path = canonical_existing_path(&renamed_path);

    let _daemon = spawn_tracedecay_daemon(&client_home_path);
    let project_arg = renamed_path.to_string_lossy().to_string();
    let output = tracedecay_command_with_home(&client_home_path)
        .current_dir(&renamed_path)
        .args(["tool", "--project", &project_arg, "active_project"])
        .output()
        .expect("tracedecay tool active_project should run");

    assert!(
        output.status.success(),
        "daemon should open renamed checkout through the registered git remote store\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        client_home_path
            .join(".tracedecay/projects")
            .join(&original_project_id)
            .join("tracedecay.db")
            .exists(),
        "original profile shard should remain the selected initialized store"
    );
    assert!(
        !client_home_path
            .join(".tracedecay/projects")
            .join(default_profile_project_id(&renamed_path))
            .join("tracedecay.db")
            .exists(),
        "daemon must not create a second path-hash profile shard for the renamed checkout"
    );
}

#[test]
fn daemon_project_cache_is_scoped_by_client_identity() {
    let daemon_home = TempDir::new().unwrap();
    let client_a_home = TempDir::new().unwrap();
    let client_b_home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let daemon_home_path = canonical_existing_path(daemon_home.path());
    let client_a_home_path = canonical_existing_path(client_a_home.path());
    let client_b_home_path = canonical_existing_path(client_b_home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&client_a_home_path, &project_path);
    let _daemon = spawn_tracedecay_daemon(&daemon_home_path);

    // Both clients use one daemon socket; only handshake identity should
    // distinguish project cache entries.
    let socket_path = common::daemon_socket_path(&daemon_home_path);
    assert_ne!(socket_path, common::daemon_socket_path(&client_a_home_path));
    assert_ne!(socket_path, common::daemon_socket_path(&client_b_home_path));
    let project_arg = project_path.to_string_lossy().to_string();
    let client_a_output = tracedecay_command_with_home(&client_a_home_path)
        .current_dir(&project_path)
        .env("TRACEDECAY_DAEMON_SOCKET", &socket_path)
        .args(["tool", "--project", &project_arg])
        .args(SCOPE_SET_PROBE)
        .output()
        .expect("client A tool multi_root_scope_set_read should run");
    assert_scope_set_probe_answered(
        &client_a_output,
        "client A should open its initialized project through the shared daemon",
    );

    let client_b_output = tracedecay_command_with_home(&client_b_home_path)
        .current_dir(&project_path)
        .env("TRACEDECAY_DAEMON_SOCKET", &socket_path)
        .args(["tool", "--project", &project_arg])
        .args(SCOPE_SET_PROBE)
        .output()
        .expect("client B tool multi_root_scope_set_read should run");
    assert!(
        !client_b_output.status.success(),
        "client B should not reuse client A's cached project server\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&client_b_output.stdout),
        String::from_utf8_lossy(&client_b_output.stderr)
    );
    let stdout = String::from_utf8_lossy(&client_b_output.stdout);
    let result: Value = serde_json::from_str(stdout.trim()).unwrap_or_else(|error| {
        panic!("client B refusal is not one JSON result ({error}): {stdout}")
    });
    let payload: Value = serde_json::from_str(
        result["content"][0]["text"]
            .as_str()
            .unwrap_or_else(|| panic!("client B refusal carries no text: {result}")),
    )
    .expect("client B refusal payload");
    let problem = &payload["application"]["problem"];
    assert_eq!(
        (&result["isError"], &problem["code"]),
        (&json!(true), &json!("project_not_enrolled")),
        "client B's profile has not initialized the project, so the shared daemon must refuse it: {result}"
    );
    assert!(
        problem["message"]
            .as_str()
            .is_some_and(|message| message.contains(project_path.to_string_lossy().as_ref())),
        "the refusal must name the project client B asked for: {result}"
    );
}

#[test]
fn tool_cli_without_daemon_socket_reports_daemon_unavailable() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let socket_dir = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);

    let missing_socket = socket_dir.path().join("missing.sock");
    let project_arg = project_path.to_string_lossy().to_string();
    // Every typed `tracedecay tool` route resolves the same socket: a
    // daemon-owned multi-root read and an owner-served graph tool alike.
    let status_probe: [&str; 2] = ["status", "--json"];
    for probe in [&SCOPE_SET_PROBE[..], &status_probe[..]] {
        let output = tracedecay_command_with_home(&home_path)
            .current_dir(&project_path)
            .env("TRACEDECAY_DAEMON_SOCKET", &missing_socket)
            .args(["tool", "--project", &project_arg])
            .args(probe)
            .output()
            .expect("tracedecay tool should run");

        // Scripted callers (the Pi extension) branch on this typed status
        // rather than on the error text.
        assert_eq!(
            output.status.code(),
            Some(i32::from(
                tracedecay_daemon_identity::DAEMON_UNREACHABLE_EXIT_CODE
            )),
            "{probe:?}: {output:?}"
        );
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("TraceDecay daemon socket") && stderr.contains("is not available"),
            "{probe:?}: expected explicit daemon-unavailable error, got:\n{stderr}"
        );
    }
}

fn stdout_problem(output: &std::process::Output) -> Value {
    let document: Value = serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!("--json refusal must be one JSON document ({error}): {output:?}")
    });
    document["problem"].clone()
}

#[test]
fn json_command_refusals_print_a_typed_problem_on_stdout() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let socket_dir = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);

    let output = tracedecay_command_with_home(&home_path)
        .current_dir(&project_path)
        .env(
            "TRACEDECAY_DAEMON_SOCKET",
            socket_dir.path().join("missing.sock"),
        )
        .args(["status", "--json"])
        .output()
        .expect("tracedecay status should run");
    assert_eq!(
        output.status.code(),
        Some(i32::from(
            tracedecay_daemon_identity::DAEMON_UNREACHABLE_EXIT_CODE
        )),
        "{output:?}"
    );
    let problem = stdout_problem(&output);
    assert_eq!(problem["kind"], json!("unavailable"), "{problem}");
    assert_eq!(problem["retryable"], json!(true), "{problem}");

    let _daemon = spawn_tracedecay_daemon(&home_path);
    let output = tracedecay_command_with_home(&home_path)
        .current_dir(&project_path)
        .args(["projects", "context", "proj_doesnotexist", "--json"])
        .output()
        .expect("tracedecay projects context should run");
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let problem = stdout_problem(&output);
    assert_eq!(
        problem["kind"],
        json!("not_found_or_not_authorized"),
        "{problem}"
    );
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("project_route_not_found"),
        "{output:?}"
    );
}

/// A project-routed client reads the managed unit from the caller's own home,
/// so a held daemon is named as held and a missing unit as not installed.
#[cfg(target_os = "linux")]
#[test]
fn project_routed_tool_names_a_held_managed_daemon() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    std::fs::create_dir_all(project_path.join("src")).unwrap();
    std::fs::write(
        project_path.join("src/lib.rs"),
        "pub fn answer() -> u32 { 42 }\n",
    )
    .unwrap();
    // The test command names the profile socket through TRACEDECAY_DAEMON_SOCKET.
    let socket = home_path.join(".tracedecay/daemon.sock");
    let socket = socket.display();
    let not_installed = format!(
        "TraceDecay daemon socket '{socket}' named by TRACEDECAY_DAEMON_SOCKET is not available. No managed TraceDecay daemon service is installed. Run `tracedecay daemon install-service` only if you want a managed daemon."
    );
    let unit_dir = home_path.join(".config/systemd/user");
    let held = format!(
        "TraceDecay daemon socket '{socket}' named by TRACEDECAY_DAEMON_SOCKET is not available. The managed TraceDecay daemon service is installed at '{}' and serves this socket; it may be intentionally held, and passive clients do not start it. Check `tracedecay daemon status`, and run `tracedecay daemon start` only if you want it running.",
        unit_dir.join("tracedecay.service").display()
    );
    let project_arg = project_path.to_string_lossy().to_string();
    let search_probe = [
        "tool",
        "--project",
        &project_arg,
        "search",
        "--args",
        r#"{"query":"answer"}"#,
    ];
    let status_probe = ["tool", "--project", &project_arg, "status", "--json"];

    assert_unreachable_advice_follows_the_unit(
        &home_path,
        &project_path,
        &[&search_probe, &status_probe],
        &not_installed,
        &held,
    );
}

/// Runs each probe with no daemon, first without and then with a managed unit
/// file, and requires the matching unreachable-daemon advice on stderr.
#[cfg(target_os = "linux")]
fn assert_unreachable_advice_follows_the_unit(
    home_path: &Path,
    project_path: &Path,
    probes: &[&[&str]],
    not_installed: &str,
    held: &str,
) {
    let unit_dir = home_path.join(".config/systemd/user");
    for (unit_installed, expected) in [(false, not_installed), (true, held)] {
        if unit_installed {
            std::fs::create_dir_all(&unit_dir).unwrap();
            std::fs::write(
                unit_dir.join("tracedecay.service"),
                "[Service]\nExecStart=/bin/false\n",
            )
            .unwrap();
        }
        for probe in probes {
            let output = tracedecay_command_with_home(home_path)
                .current_dir(project_path)
                .args(*probe)
                .stdin(Stdio::null())
                .output()
                .expect("tracedecay client should run");
            assert_eq!(
                output.status.code(),
                Some(i32::from(
                    tracedecay_daemon_identity::DAEMON_UNREACHABLE_EXIT_CODE
                )),
                "{probe:?}: {output:?}"
            );
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(
                stderr.contains(expected),
                "{probe:?} (unit installed: {unit_installed}): expected\n{expected}\ngot:\n{stderr}"
            );
        }
    }
}

#[cfg(target_os = "linux")]
#[test]
fn authority_routed_clients_name_a_held_managed_daemon() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let record = home_path.join(".tracedecay/daemon-authority.json");
    let record = record.display();
    let not_installed = format!(
        "TraceDecay daemon is not available: no authority record at '{record}'. No managed TraceDecay daemon service is installed. Run `tracedecay daemon install-service` only if you want a managed daemon."
    );
    let held = format!(
        "TraceDecay daemon is not available: no authority record at '{record}'. The managed TraceDecay daemon service is installed at '{}' and serves this socket; it may be intentionally held, and passive clients do not start it. Check `tracedecay daemon status`, and run `tracedecay daemon start` only if you want it running.",
        home_path
            .join(".config/systemd/user/tracedecay.service")
            .display()
    );
    let project_arg = project_path.to_string_lossy().to_string();
    let lsp_probe = ["lsp", "bridge", "--stdio", "--project", &project_arg];
    assert_unreachable_advice_follows_the_unit(
        &home_path,
        &project_path,
        &[&lsp_probe],
        &not_installed,
        &held,
    );
}

/// A missing `TRACEDECAY_DAEMON_SOCKET` is reported as that socket being
/// unavailable, and the installed managed service is reported as observed
/// beside it rather than denied.
#[cfg(target_os = "linux")]
#[test]
fn tool_cli_reports_a_missing_override_socket_apart_from_the_installed_service() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let socket_dir = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    let unit = home_path.join(".config/systemd/user/tracedecay.service");
    std::fs::create_dir_all(unit.parent().unwrap()).unwrap();
    std::fs::write(
        &unit,
        "[Service]\nExecStart=/usr/local/bin/tracedecay daemon run\n",
    )
    .unwrap();
    let missing_socket = socket_dir.path().join("missing.sock");

    let output = tracedecay_command_with_home(&home_path)
        .current_dir(&project_path)
        .env("TRACEDECAY_DAEMON_SOCKET", &missing_socket)
        .args(["tool", "status", "--json"])
        .output()
        .expect("tracedecay tool should run");

    assert_eq!(
        output.status.code(),
        Some(i32::from(
            tracedecay_daemon_identity::DAEMON_UNREACHABLE_EXIT_CODE
        )),
        "{output:?}"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    let expected = format!(
        "TraceDecay daemon socket '{}' named by TRACEDECAY_DAEMON_SOCKET is not available. \
         The managed TraceDecay daemon service is installed at '{}' and serves '{}', not this \
         socket.",
        missing_socket.display(),
        unit.display(),
        home_path.join(".tracedecay/daemon.sock").display(),
    );
    assert!(stderr.contains(&expected), "{stderr}");
}

#[test]
fn status_json_requests_compact_daemon_payload_noninteractively() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let socket_dir = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);

    let socket_path = socket_dir.path().join("tracedecay.sock");
    let observed = spawn_scripted_daemon(
        socket_path.clone(),
        "tracedecay_status",
        FakeDaemonResponse::Complete {
            text: minimal_status_payload(),
        },
    );
    let project_arg = project_path.to_string_lossy().to_string();
    let mut command = tracedecay_command_with_home(&home_path);
    command
        .current_dir(&project_path)
        .env("TRACEDECAY_DAEMON_SOCKET", &socket_path)
        .env("TERM", "dumb")
        // Positional path avoids a preliminary registry admin_cli round-trip
        // through --project-path / --project-id resolution.
        .args(["status", "--json", project_arg.as_str()]);
    let output = run_command_with_timeout(command, CLI_ROUNDTRIP_TIMEOUT);

    assert!(
        output.status.success(),
        "status --json should succeed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        !stdout.contains('\u{1b}'),
        "noninteractive status --json must not emit ANSI, got:\n{stdout}"
    );
    let payload: Value = serde_json::from_slice(&output.stdout).expect("one JSON status object");
    assert_eq!(payload["node_count"], 1);
    assert_ne!(payload.get("truncated"), Some(&json!(true)));

    let request = observed
        .recv_timeout(CLI_ROUNDTRIP_TIMEOUT)
        .expect("fake daemon should receive tools/call request");
    assert_eq!(request["params"]["name"], "tracedecay_status");
    let args = &request["params"]["arguments"];
    assert_eq!(args["format"], "json");
    assert_eq!(args["include_branch_diagnostics"], false);
    assert_eq!(args["include_storage_health"], false);
    assert_eq!(args["include_session_ingest"], false);
    assert_eq!(args["include_staleness"], false);
}

#[test]
fn status_plain_renders_from_tracedecay_status_only() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let socket_dir = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);

    let socket_path = socket_dir.path().join("tracedecay.sock");
    let observed = spawn_scripted_daemon(
        socket_path.clone(),
        "tracedecay_status",
        FakeDaemonResponse::Complete {
            text: minimal_status_payload(),
        },
    );
    let project_arg = project_path.to_string_lossy().to_string();
    let mut command = tracedecay_command_with_home(&home_path);
    command
        .current_dir(&project_path)
        .env("TRACEDECAY_DAEMON_SOCKET", &socket_path)
        .env("TERM", "dumb")
        .args(["status", project_arg.as_str()]);
    let output = run_command_with_timeout(command, CLI_ROUNDTRIP_TIMEOUT);

    assert!(
        output.status.success(),
        "plain status should succeed from tracedecay_status alone\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("TraceDecay v"),
        "plain status must render the version row, got:\n{stdout}"
    );
    assert!(
        stdout.contains("code index freshness unavailable"),
        "plain status must name the absent freshness reading, got:\n{stdout}"
    );
    assert!(
        stdout.contains("Branch: master"),
        "plain status must render the serving branch, got:\n{stdout}"
    );
    assert!(
        stdout.contains("graph census unavailable: authority_unavailable"),
        "plain status must render the daemon census, got:\n{stdout}"
    );
    assert!(
        !stdout.contains("Saved ~"),
        "plain status must not invent a tokens row, got:\n{stdout}"
    );

    let request = observed
        .recv_timeout(CLI_ROUNDTRIP_TIMEOUT)
        .expect("fake daemon should receive tools/call request");
    assert_eq!(request["params"]["name"], "tracedecay_status");
    assert!(
        observed.try_recv().is_err(),
        "plain status must not issue a second daemon RPC"
    );
}

#[test]
fn status_command_times_out_when_daemon_never_replies() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let socket_dir = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    init_project_with_cli(&home_path, &project_path);

    let socket_path = socket_dir.path().join("tracedecay.sock");
    let _observed = spawn_scripted_daemon(
        socket_path.clone(),
        "tracedecay_status",
        FakeDaemonResponse::HoldOpen,
    );
    let project_arg = project_path.to_string_lossy().to_string();
    let mut command = tracedecay_command_with_home(&home_path);
    command
        .current_dir(&project_path)
        .env("TRACEDECAY_DAEMON_SOCKET", &socket_path)
        .env("TRACEDECAY_STATUS_DEADLINE_MS", "2000")
        .args(["status", "--json", project_arg.as_str()]);
    let started = Instant::now();
    let output = run_command_with_timeout(command, CLI_CHILD_KILL_TIMEOUT);
    let elapsed = started.elapsed();

    assert!(
        !output.status.success(),
        "stalled daemon must not succeed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        elapsed < Duration::from_secs(10),
        "status should fail under the absolute deadline, took {elapsed:?}"
    );
    let stderr = String::from_utf8_lossy(&output.stderr).to_lowercase();
    assert!(
        stderr.contains("timed out") || stderr.contains("deadline"),
        "expected deadline diagnostic, got:\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// The handshake and typed invocation each request a
/// [`spawn_scripted_retained_daemon`] observed. Dropping it stops the daemon
/// thread.
struct ScriptedRetainedDaemon {
    requests: mpsc::Receiver<(Value, DaemonInvocationRequest)>,
    stop: Arc<AtomicBool>,
}

impl Drop for ScriptedRetainedDaemon {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

/// A fake daemon serving `home`'s profile on that profile's own socket and
/// authority record, speaking the typed invocation protocol the CLI's
/// retained tools use. It answers every invocation with the next scripted
/// problem as the retained owner's completed answer, repeating the last one
/// once the script is exhausted, so a test can hand the CLI a typed
/// retryable state for as many attempts as it makes and then the answer.
///
/// The CLI pools its invocation connection, so one accepted stream keeps
/// serving requests until the client releases it.
fn spawn_scripted_retained_daemon(
    home: &Path,
    problems: Vec<ApplicationProblem>,
) -> ScriptedRetainedDaemon {
    let socket_path = common::daemon_socket_path(home);
    let (authority, listener) = bind_scripted_daemon(&socket_path);
    let scope = ResolvedScope::new(
        ProjectId::new("project.scripted-daemon").expect("project id"),
        RepositoryId::new("repository.scripted-daemon").expect("repository id"),
        WorktreeId::new("worktree.scripted-daemon").expect("worktree id"),
        None,
    )
    .expect("scripted daemon scope");
    let (ready_tx, ready_rx) = mpsc::channel();
    let (request_tx, request_rx) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let daemon_stop = Arc::clone(&stop);

    std::thread::spawn(move || {
        ready_tx.send(()).expect("notify fake daemon readiness");
        let mut problems = problems.into_iter();
        let mut current = problems.next().expect("at least one scripted problem");

        while !daemon_stop.load(Ordering::Acquire) {
            let stream = match listener.accept() {
                Ok((stream, _)) => stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                }
                Err(e) => panic!("accept fake daemon client: {e}"),
            };
            stream
                .set_nonblocking(false)
                .expect("set accepted stream blocking");
            stream
                .set_write_timeout(Some(CLI_ROUNDTRIP_TIMEOUT))
                .expect("write timeout");
            let _ = stream.set_read_timeout(Some(CLI_ROUNDTRIP_TIMEOUT));
            let mut reader = BufReader::new(stream.try_clone().expect("clone fake daemon stream"));
            let mut writer = stream;
            let mut handshake: Option<Value> = None;
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let line = line.trim();
                if let Ok(preface) = DaemonAuthPreface::from_line(line) {
                    assert!(
                        preface.authenticate(authority.auth_token()),
                        "the CLI must present the daemon token"
                    );
                    continue;
                }
                let frame: Value = serde_json::from_str(line).expect("fake daemon frame JSON");
                if frame["protocol"] != DAEMON_INVOCATION_PROTOCOL {
                    handshake = Some(frame);
                    continue;
                }
                let request: DaemonInvocationRequest =
                    serde_json::from_value(frame).expect("typed daemon invocation request");
                let request_id = request.request_id.clone();
                let observed_handshake = handshake
                    .clone()
                    .expect("the handshake precedes every invocation");
                if request_tx.send((observed_handshake, request)).is_err() {
                    return;
                }
                let response = DaemonInvocationResponse::retained_application_problem(
                    request_id,
                    scope.clone(),
                    current.clone(),
                );
                if let Some(next) = problems.next() {
                    current = next;
                }
                writeln!(
                    writer,
                    "{}",
                    serde_json::to_string(&response).expect("response JSON")
                )
                .expect("write fake daemon response");
            }
        }
    });

    ready_rx
        .recv_timeout(LOCAL_READY_TIMEOUT)
        .expect("fake daemon should become ready");
    ScriptedRetainedDaemon {
        requests: request_rx,
        stop,
    }
}

/// The retained owner's refusal while it is still mounting behind the core
/// publication; the CLI re-sends the same request after the delay the daemon
/// side's problem record names.
fn mounting_owner_problem() -> ApplicationProblem {
    ApplicationProblem::runtime_mounting()
}

/// A completed authority problem: the owner's answer, carrying its own
/// `after_delay` directive for the caller.
fn completed_authority_problem(message: &str) -> ApplicationProblem {
    ApplicationProblem::unavailable(
        SafeDiagnostic::new("application.retained.authority-unavailable", message)
            .expect("diagnostic"),
    )
}

fn fact_store_add_args() -> String {
    json!({
        "category": "project",
        "content": "the fact store answers once its owner has mounted",
        "format": "json",
        "source_label": "retry-directive-journey",
        "trust": 0.3,
    })
    .to_string()
}

fn fact_store_add_command(home: &Path, project: &Path, deadline_ms: &str) -> Command {
    let project_arg = project.to_string_lossy().to_string();
    let mut command = tracedecay_command_with_home(home);
    command
        .current_dir(project)
        .env("TRACEDECAY_TOOL_DEADLINE_MS", deadline_ms)
        .args([
            "tool",
            "--project",
            &project_arg,
            "tracedecay_fact_store_add",
            "--json",
            "--args",
            &fact_store_add_args(),
        ]);
    command
}

/// A one-shot `tracedecay tool` call holds a deadline, so a typed
/// `retry: after_delay` unavailable from an owner still mounting is progress
/// to wait through on the delay the problem record names, not the answer. The
/// owner's eventual answer here is a completed typed problem, which the CLI
/// returns on first observation exactly like a success.
#[test]
fn tool_waits_through_an_after_delay_unavailable_within_its_deadline() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());

    let daemon = spawn_scripted_retained_daemon(
        &home_path,
        vec![
            mounting_owner_problem(),
            mounting_owner_problem(),
            mounting_owner_problem(),
            mounting_owner_problem(),
            completed_authority_problem("mounted-answer: history is not available"),
        ],
    );
    let started = Instant::now();
    let output = run_command_with_timeout(
        fact_store_add_command(&home_path, &project_path, "10000"),
        CLI_ROUNDTRIP_TIMEOUT,
    );
    let elapsed = started.elapsed();

    assert!(
        !output.status.success(),
        "the owner's completed problem must fail typed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let printed: Value = serde_json::from_str(&stdout).unwrap_or_else(|error| {
        panic!(
            "the owner's typed answer must be printed as JSON ({error}):\n{stdout}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stderr)
        )
    });
    assert_eq!(
        printed["structuredContent"]["problem"]["code"],
        "application.retained.authority-unavailable",
        "stdout must carry the mounted owner's answer, got:\n{stdout}"
    );
    assert!(
        stdout.contains("mounted-answer"),
        "stdout must carry the mounted owner's answer, got:\n{stdout}"
    );
    assert!(
        !stdout.contains(RUNTIME_MOUNTING_REASON_CODE),
        "a ridden-out mounting state must not reach the caller, got:\n{stdout}"
    );
    let attempts = std::iter::from_fn(|| daemon.requests.try_recv().ok()).count();
    assert_eq!(
        attempts, 5,
        "the CLI must re-send the same mounting request until the owner answers"
    );
    // The mounting refusal and the final answer are both `after_delay`
    // problems built by the one problem-record authority, so the printed
    // delay is the delay each ridden-out refusal waited.
    let retry_after_millis = printed["structuredContent"]["problem"]["retry_after_millis"]
        .as_u64()
        .expect("an after_delay problem names its delay");
    assert!(
        elapsed >= Duration::from_millis(4 * retry_after_millis),
        "each retry must wait the delay the directive names, took {elapsed:?}"
    );
}

/// A completed authority unavailable is the daemon's answer. Its `after_delay`
/// directive is for the caller; the CLI must not reconnect on it.
#[test]
fn tool_returns_a_completed_authority_result_without_resending() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());

    let daemon = spawn_scripted_retained_daemon(
        &home_path,
        vec![completed_authority_problem(
            "The retained operation authority is unavailable: history is not available",
        )],
    );
    let started = Instant::now();
    let output = run_command_with_timeout(
        fact_store_add_command(&home_path, &project_path, "10000"),
        CLI_CHILD_KILL_TIMEOUT,
    );
    let elapsed = started.elapsed();

    assert!(
        !output.status.success(),
        "a completed authority unavailable must fail typed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let printed: Value = serde_json::from_str(&stdout).unwrap_or_else(|error| {
        panic!("the typed daemon result must be printed as JSON ({error}):\n{stdout}")
    });
    assert_eq!(printed["isError"], true);
    assert_eq!(
        printed["structuredContent"]["problem"]["code"],
        "application.retained.authority-unavailable",
        "the daemon's completed answer must be surfaced, got:\n{stdout}"
    );
    assert_eq!(
        printed["structuredContent"]["problem"]["retry"],
        "after_delay"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(
        stderr.lines().last(),
        Some(
            "Error: tracedecay_fact_store_add refused the request \
             (application.retained.authority-unavailable): The retained operation authority is \
             unavailable: history is not available"
        ),
        "the process must name the typed refusal, got:\n{stderr}"
    );
    let attempts = std::iter::from_fn(|| daemon.requests.try_recv().ok()).count();
    assert_eq!(
        attempts, 1,
        "a completed authority result must not be resent"
    );
    assert!(
        elapsed < Duration::from_secs(5),
        "the CLI must return the completed answer well before the 10s deadline, took {elapsed:?}"
    );
}

/// Hermes sends a user-scope transcript with cwd=/ so its home is never
/// mistaken for a project: the CLI handshakes projectless and asks the
/// daemon's profile owner, not a project, for the ingest.
#[test]
fn user_scoped_transcript_ingest_handshakes_projectless_from_filesystem_root_cwd() {
    let home = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let daemon = spawn_scripted_retained_daemon(
        &home_path,
        vec![completed_authority_problem(
            "profile session store is unavailable",
        )],
    );
    let args = json!({
        "action": "ingest_transcript",
        "provider": "hermes",
        "session_id": "stock-check-session",
        "user_scope": true,
        "messages": [
            {"role": "user", "content": "hello", "id": "m1"},
            {"role": "assistant", "content": "hi there", "id": "m2"}
        ],
    });

    let output = run_command_with_timeout(
        {
            let mut command = tracedecay_command_with_home(&home_path);
            command.current_dir(std::path::Path::new("/")).args([
                "tool",
                "tracedecay_hook_runtime",
                "--json",
                "--args",
                args.to_string().as_str(),
            ]);
            command
        },
        CLI_ROUNDTRIP_TIMEOUT,
    );

    let (handshake, request) = daemon
        .requests
        .recv_timeout(CLI_ROUNDTRIP_TIMEOUT)
        .unwrap_or_else(|_| {
            panic!(
                "the daemon must receive the ingest\nstdout:\n{}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            )
        });
    assert_eq!(
        handshake.get("project_path").unwrap_or(&Value::Null),
        &Value::Null,
        "Hermes user scope must not invent project=/; handshake was {handshake}"
    );
    let DaemonInvocationPayload::ProfileGraphTool {
        surface_operation,
        arguments,
        ..
    } = request.payload
    else {
        panic!("user-scope ingest must reach the profile owner: {request:?}");
    };
    assert_eq!(
        surface_operation,
        tracedecay_tool_catalog::ApplicationSurfaceOperation::HookRuntime
    );
    assert_eq!(Value::Object(arguments), args);
}

fn ingest_sqlite_reader_fixture(home: &Path, project: &Path, ordinal: u32) {
    let message = json!({
        "role": if ordinal % 2 == 1 { "user" } else { "assistant" },
        "content": format!("WAL reader fixture message {ordinal}"),
        "id": format!("wal-reader-message-{ordinal}"),
        "timestamp": ordinal,
        "associated_project_roots": [project],
    });
    let args = json!({
        "action": "ingest_transcript",
        "provider": "hermes",
        "session_id": "wal-reader-session",
        "user_scope": false,
        "messages": [message],
    })
    .to_string();
    let output = ingest_transcript_until_published(
        tracedecay_command_with_home(home)
            .current_dir(project)
            .args(["tool", "--project"])
            .arg(project)
            .args(["tracedecay_hook_runtime", "--json", "--args", &args]),
    );
    assert!(
        output.status.success(),
        "admitting fixture message {ordinal} failed: {}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

// A real external process uses the system SQLite build, not the bundled
// library or its process-local inode bookkeeping. No immutable URI: this
// reader must participate in WAL locking and see committed frames.
fn sqlite_read_only(home: &Path, database: &Path) -> Command {
    let mut command = Command::new("sqlite3");
    command
        .process_group(0)
        .env_clear()
        .env("PATH", hermetic_path::<&Path>(&[]))
        .env("HOME", home)
        .env("TMPDIR", home)
        .current_dir(home)
        .args(["-batch", "-bail", "-readonly", "-init", "/dev/null"])
        .arg(database);
    command
}

const WAL_READER_ROWS: &str = "SELECT message_id, content FROM lcm_raw_messages
    WHERE provider = 'hermes' AND message_id GLOB 'wal-reader-message-*'
    ORDER BY message_id;";

#[test]
fn external_sqlite_read_only_snapshot_survives_live_sessions_writes_and_daemon_restart() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home = canonical_existing_path(home.path());
    let project = canonical_existing_path(project.path());
    init_committed_git_project_with_cli(&home, &project);
    let mut daemon = spawn_tracedecay_daemon(&home);
    ingest_sqlite_reader_fixture(&home, &project, 1);

    let database = profile_sharded_data_root(
        &home.join(".tracedecay"),
        &default_profile_project_id(&project),
    )
    .join(SESSIONS_DB_FILENAME);
    let snapshot_output = home.join("sqlite-snapshot.out");
    let mut reader = common::TestChildProcess::new(
        sqlite_read_only(&home, &database)
            .stdin(Stdio::piped())
            .stdout(std::fs::File::create(&snapshot_output).unwrap())
            .stderr(Stdio::piped())
            .spawn()
            .expect("the external sqlite3 CLI must be installed for the storage journey"),
    );
    let first_row = "wal-reader-message-1|WAL reader fixture message 1\n";
    let second_row = "wal-reader-message-2|WAL reader fixture message 2\n";
    writeln!(
        reader.stdin_mut().unwrap(),
        "PRAGMA journal_mode;\nBEGIN;\n{WAL_READER_ROWS}"
    )
    .unwrap();
    common::poll_until(
        Instant::now() + CLI_ROUNDTRIP_TIMEOUT,
        Duration::from_millis(25),
        || {
            if reader.try_wait().unwrap().is_some() {
                let output = reader.wait_with_output(CLI_ROUNDTRIP_TIMEOUT).unwrap();
                panic!("sqlite3 exited before acquiring a snapshot: {output:?}");
            }
            (std::fs::read_to_string(&snapshot_output).unwrap() == format!("wal\n{first_row}"))
                .then_some(())
        },
        || "external sqlite3 did not read the first committed row in WAL mode".to_owned(),
    );

    ingest_sqlite_reader_fixture(&home, &project, 2);
    writeln!(
        reader.stdin_mut().unwrap(),
        "{WAL_READER_ROWS}\nCOMMIT;\n{WAL_READER_ROWS}\nPRAGMA quick_check;"
    )
    .unwrap();
    let output = reader.wait_with_output(CLI_ROUNDTRIP_TIMEOUT).unwrap();
    assert!(
        output.status.success(),
        "external sqlite3 failed: {output:?}"
    );
    assert_eq!(
        std::fs::read_to_string(snapshot_output).unwrap(),
        format!("wal\n{first_row}{first_row}{first_row}{second_row}ok\n"),
        "only the new snapshot may see the concurrent commit"
    );

    assert!(daemon.try_wait().unwrap().is_none());
    daemon
        .kill_and_wait()
        .expect("stop daemon before reopening the live store");
    let _restarted = spawn_tracedecay_daemon(&home);
    ingest_sqlite_reader_fixture(&home, &project, 3);
    let mut integrity = sqlite_read_only(&home, &database);
    integrity.arg(format!("{WAL_READER_ROWS} PRAGMA integrity_check;"));
    let output = run_command_with_timeout(integrity, CLI_ROUNDTRIP_TIMEOUT);
    assert!(
        output.status.success(),
        "reopened sqlite3 failed: {output:?}"
    );
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        format!("{first_row}{second_row}wal-reader-message-3|WAL reader fixture message 3\nok\n"),
        "the restarted writer must preserve both earlier commits and admit a new one"
    );
}

#[test]
fn hermes_read_only_preflight_keeps_project_lcm_grep_available() {
    // A user-scoped read-only preflight from cwd=/ must not detach the
    // independently mounted project-scoped LCM read authority.
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let project_path = canonical_existing_path(project.path());
    // The project-scoped LCM read authority this test must keep attached only
    // mounts for a committed repository; without one it is never mounted and
    // `lcm_grep` answers `application.retained.authority-unavailable` whether
    // or not the user-scoped preflight detached anything.
    init_committed_git_project_with_cli(&home_path, &project_path);
    let _daemon = spawn_tracedecay_daemon(&home_path);
    let project_arg = project_path.to_string_lossy().to_string();
    let socket = common::daemon_socket_path(&home_path);

    let user_args = json!({
        "action": "ingest_transcript",
        "provider": "hermes",
        "session_id": "stock-check-session",
        "user_scope": true,
        "messages": [
            {
                "role": "user",
                "content": "hello",
                "id": "tracedecay_sync_1_user",
                "timestamp": 1.0,
                "associated_project_roots": [project_arg],
            },
            {
                "role": "assistant",
                "content": "hi there",
                "id": "tracedecay_sync_1_assistant",
                "timestamp": 1.0,
                "associated_project_roots": [project_arg],
            }
        ],
    })
    .to_string();
    let user_output = ingest_transcript_until_published(
        tracedecay_command_with_home(&home_path)
            .current_dir(std::path::Path::new("/"))
            .env("TRACEDECAY_DAEMON_SOCKET", &socket)
            .args([
                "tool",
                "tracedecay_hook_runtime",
                "--json",
                "--args",
                user_args.as_str(),
            ]),
    );
    assert!(
        user_output.status.success(),
        "user-scoped Hermes transcript ingest must succeed projectless\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&user_output.stdout),
        String::from_utf8_lossy(&user_output.stderr)
    );

    let project_args = json!({
        "action": "ingest_transcript",
        "provider": "hermes",
        "session_id": "stock-check-session",
        "user_scope": false,
        "messages": [
            {
                "role": "user",
                "content": "hello",
                "id": "tracedecay_sync_1_user",
                "timestamp": 1.0,
                "associated_project_roots": [project_arg],
            },
            {
                "role": "assistant",
                "content": "hi there",
                "id": "tracedecay_sync_1_assistant",
                "timestamp": 1.0,
                "associated_project_roots": [project_arg],
            }
        ],
    })
    .to_string();
    let project_output = ingest_transcript_until_published(
        tracedecay_command_with_home(&home_path)
            .current_dir(&project_path)
            .env("TRACEDECAY_DAEMON_SOCKET", &socket)
            .args([
                "tool",
                "--project",
                &project_arg,
                "tracedecay_hook_runtime",
                "--json",
                "--args",
                project_args.as_str(),
            ]),
    );
    assert!(
        project_output.status.success(),
        "project-scoped Hermes transcript ingest must succeed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&project_output.stdout),
        String::from_utf8_lossy(&project_output.stderr)
    );

    let grep_args = json!({
        "provider": "hermes",
        "session_id": "stock-check-session",
        "query": "hello",
        "scope": "all",
    })
    .to_string();
    let grep_output = tracedecay_command_with_home(&home_path)
        .current_dir(&project_path)
        .env("TRACEDECAY_DAEMON_SOCKET", &socket)
        .args([
            "tool",
            "--project",
            &project_arg,
            "tracedecay_lcm_grep",
            "--json",
            "--args",
            grep_args.as_str(),
        ])
        .output()
        .expect("project-scoped lcm_grep should run");
    assert!(
        grep_output.status.success(),
        "lcm_grep after sync_turn must succeed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&grep_output.stdout),
        String::from_utf8_lossy(&grep_output.stderr)
    );
    let grep: Value = serde_json::from_slice(&grep_output.stdout).unwrap_or_else(|error| {
        panic!(
            "lcm_grep should return JSON ({error}): {}",
            String::from_utf8_lossy(&grep_output.stdout)
        )
    });
    let payload = grep
        .pointer("/content/0/text")
        .and_then(Value::as_str)
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .unwrap_or(grep);
    assert!(
        payload.get("error").is_none(),
        "Hermes regression: grep must remain available after preflight, got {payload}"
    );
    assert_ne!(
        payload.get("status").and_then(Value::as_str),
        Some("unavailable"),
        "stock Hermes regression: temporal store must stay attached, got {payload}"
    );
}

#[tokio::test]
async fn daemon_reopens_retained_receipts_without_reset() {
    let home = TempDir::new().unwrap();
    let db_path = home.path().join(".tracedecay/global.db");
    common::write_empty_global_db_schema(&db_path).await;
    {
        let db = rusqlite::Connection::open(&db_path).unwrap();
        // Older schema versions are refused with typed reset-required at
        // admission; this seeds the final shape and proves reopen retains
        // receipts without reset.
        db.execute_batch(
            "INSERT INTO session_temporal_generations (
                session_id, generation, state, frozen_watermarks_json, created_at
             ) VALUES ('retained-upgrade', 1, 'building', '{}', 100);
             INSERT INTO session_relation_receipts (
                session_id, generation, scope_kind, scope_id, expected_graph_watermark,
                state, graph_watermark, created_at, applied_at,
                recovery_state, recovery_failure_code, recovery_failure_count,
                recovery_next_attempt_at
             ) VALUES ('retained-upgrade', 1, 'project_sessions', 'project-a',
                       'watermark-1', 'applied', 'watermark-1', 101, 102,
                       'pending', NULL, 0, 0);
             INSERT INTO session_relation_effect_journal (
                session_id, generation, projection_json, created_at
             ) VALUES ('retained-upgrade', 1, '{\"effects\":1}', 102);",
        )
        .unwrap();
        let version: i64 = db
            .query_row(
                "SELECT version FROM tracedecay_schema_version WHERE component = 'session-temporal'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            version,
            tracedecay_session_temporal_store::SESSION_TEMPORAL_SCHEMA_VERSION
        );
    }
    for _ in 0..2 {
        let daemon = spawn_tracedecay_daemon(home.path());
        let db = rusqlite::Connection::open_with_flags(
            &db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let retained: (String, String, i64, i64, Option<String>, i64, i64) = db
            .query_row(
                "SELECT state, recovery_state, created_at, applied_at, recovery_failure_code,
                    recovery_failure_count, recovery_next_attempt_at
             FROM session_relation_receipts WHERE session_id = 'retained-upgrade'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            retained,
            ("applied".into(), "pending".into(), 101, 102, None, 0, 0)
        );
        let journal: String = db
            .query_row(
                "SELECT projection_json FROM session_relation_effect_journal
             WHERE session_id = 'retained-upgrade'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(journal, r#"{"effects":1}"#);
        drop(db);
        drop(daemon);
    }
}

#[test]
fn daemon_status_exits_nonzero_for_a_stopped_daemon_without_starting_it() {
    let home = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let output = tracedecay_command_with_home(&home_path)
        .args(["daemon", "status"])
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(output.status.code(), Some(1), "{stdout}");
    assert!(stdout.starts_with("state: stopped\n"), "{stdout}");
    let profile = tracedecay_runtime_core::config::ProfileRoot::new(&home_path);
    let socket = tracedecay_daemon_control::default_socket_path(profile.data_dir()).unwrap();
    assert!(!socket.exists(), "status must stay passive");
}

#[test]
fn daemon_status_exits_successfully_for_a_ready_foreground_daemon() {
    let home = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let _daemon = spawn_tracedecay_daemon(&home_path);
    let output = tracedecay_command_with_home(&home_path)
        .args(["daemon", "status"])
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success(), "{stdout}");
    assert!(stdout.starts_with("state: running\n"), "{stdout}");
    assert!(stdout.contains("protocol: Ready"), "{stdout}");
}

/// A shell that cannot reach the systemd user manager still reads the serving
/// daemon's own state as the headline; the manager is a separate line.
#[cfg(target_os = "linux")]
#[test]
fn daemon_status_headline_is_the_daemon_when_the_service_manager_is_unreachable() {
    let home = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let _daemon = spawn_tracedecay_daemon(&home_path);
    let fake_bin = home_path.join("fake-bin");
    std::fs::create_dir_all(&fake_bin).unwrap();
    let systemctl = fake_bin.join("systemctl");
    write_executable_script(
        &systemctl,
        "#!/bin/sh\necho 'Failed to connect to bus: No medium found' >&2\nexit 1\n",
    )
    .unwrap();

    let output = tracedecay_command_with_home(&home_path)
        .args(["daemon", "status"])
        .env("PATH", hermetic_path(&[&fake_bin]))
        .output()
        .unwrap();

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success(),
        "stdout:\n{stdout}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines.first(), Some(&"state: running"), "{stdout}");
    assert!(
        lines.contains(
            &"service manager: unreachable from this shell (check XDG_RUNTIME_DIR and \
              DBUS_SESSION_BUS_ADDRESS): systemctl --user show --property=FragmentPath \
              tracedecay.service failed (exit status: 1): Failed to connect to bus: No medium found"
        ),
        "{stdout}"
    );
    assert!(lines.contains(&"protocol: Ready"), "{stdout}");
}

/// Headless Linux without a user bus names the foreground fallback instead of
/// `journalctl --user`, and still exits 1 for a stopped daemon.
#[cfg(target_os = "linux")]
#[test]
fn daemon_status_names_foreground_fallback_when_user_manager_is_unreachable() {
    let home = TempDir::new().unwrap();
    let home_path = canonical_existing_path(home.path());
    let fake_bin = home_path.join("fake-bin");
    std::fs::create_dir_all(&fake_bin).unwrap();
    write_executable_script(
        &fake_bin.join("systemctl"),
        "#!/bin/sh\necho 'Failed to connect to bus: No medium found' >&2\nexit 1\n",
    )
    .unwrap();

    let output = tracedecay_command_with_home(&home_path)
        .args(["daemon", "status"])
        .env("PATH", hermetic_path(&[&fake_bin]))
        .output()
        .unwrap();

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(
        output.status.code(),
        Some(1),
        "stopped daemon status must exit 1\nstdout:\n{stdout}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(stdout.lines().next() == Some("state: stopped"), "{stdout}");
    assert!(
        stdout.contains("tracedecay daemon run"),
        "stopped status must name the foreground fallback, got:\n{stdout}"
    );
    assert!(
        !stdout.contains("journalctl --user"),
        "unreachable user journal must not be the log hint, got:\n{stdout}"
    );
}

/// A JSON request the daemon refuses because no project is in reach still
/// prints the typed problem on stdout, and the process exits non-zero, on
/// the owner-answered `search` and the daemon-owned multi-root read alike.
#[test]
fn projectless_json_tool_call_prints_the_typed_refusal() {
    let home = TempDir::new().unwrap();
    let home = canonical_existing_path(home.path());
    let outside = TempDir::new().unwrap();
    let _daemon = spawn_tracedecay_daemon(&home);
    let run = |args: &[&str]| {
        let output = tracedecay_command_with_home(&home)
            .current_dir(outside.path())
            .arg("tool")
            .args(args)
            .stdin(Stdio::null())
            .output()
            .expect("tracedecay tool should run");
        assert_eq!(output.status.code(), Some(1), "{output:?}");
        serde_json::from_slice::<Value>(&output.stdout).unwrap_or_else(|error| {
            panic!(
                "stdout is not one JSON document ({error}): {}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            )
        })
    };

    let search = run(&["search", "--query", "daemon", "--format", "json"]);
    let problem = &search["problem"];
    assert_eq!(
        (
            &problem["kind"],
            &problem["code"],
            &problem["detail"],
            &problem["retryable"],
            &problem["legal_actions"],
        ),
        (
            &json!("invalid_request"),
            &json!("project_required"),
            &Value::Null,
            &json!(false),
            &json!(["correct_request"]),
        ),
        "{search}"
    );
    assert_eq!(
        problem["message"],
        "this operation needs a TraceDecay project, and the request named none; run it \
         inside an initialized project or pass --project <path>"
    );

    let multi_root = run(&[
        "multi_root_scope_set_read",
        "--scope-set-id",
        "scope-set.absent",
        "--json",
    ]);
    let payload: Value = serde_json::from_str(
        multi_root["content"][0]["text"]
            .as_str()
            .unwrap_or_else(|| panic!("multi-root refusal carries no text: {multi_root}")),
    )
    .expect("multi-root refusal payload");
    let problem = &payload["application"]["problem"];
    assert_eq!(
        (
            &multi_root["isError"],
            &problem["kind"],
            &problem["code"],
            &problem["message"],
        ),
        (
            &json!(true),
            &json!("invalid_request"),
            &json!("project_required"),
            &json!(
                "this operation needs a TraceDecay project, and the request named none; run \
                 it inside an initialized project or pass --project <path>"
            ),
        ),
        "{multi_root}"
    );
}

fn configuration_get_from(home: &Path, cwd: &Path, key: &str) -> (Option<i32>, Value) {
    let output = tracedecay_command_with_home(home)
        .current_dir(cwd)
        .args(["tool", "configuration_get", "--json", "--args"])
        .arg(json!({ "key": key }).to_string())
        .stdin(Stdio::null())
        .output()
        .expect("tracedecay tool should run");
    let body = serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!(
            "configuration_get printed non-JSON ({error}):\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    });
    (output.status.code(), body)
}

/// A user-scoped setting belongs to the profile, so it resolves wherever the
/// command runs: the same value is reported inside and outside any project. A
/// project-scoped key still needs a project.
#[test]
fn user_settings_resolve_from_the_profile_outside_any_project() {
    let home = TempDir::new().unwrap();
    let project = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let home = canonical_existing_path(home.path());
    let project = canonical_existing_path(project.path());
    let outside = canonical_existing_path(outside.path());
    init_committed_git_project_with_cli(&home, &project);
    let _daemon = spawn_tracedecay_daemon(&home);

    for cwd in [&outside, &project] {
        let (code, hints) = configuration_get_from(&home, cwd, "user.repeated_query_hints.v1");
        assert_eq!(code, Some(0), "{hints}");
        assert_eq!(
            hints["structuredContent"]["outcome"]["value"]["payload"]["effective_value"],
            json!({ "kind": "boolean", "value": false }),
            "the profile setting must resolve from {}: {hints}",
            cwd.display()
        );
    }

    let (code, refused) = configuration_get_from(&home, &outside, "index.max_file_size.v1");
    assert_eq!(code, Some(1), "{refused}");
    assert_eq!(
        (
            &refused["structuredContent"]["problem"]["kind"],
            &refused["structuredContent"]["problem"]["code"]
        ),
        (&json!("invalid_request"), &json!("project_required")),
        "{refused}"
    );
}
