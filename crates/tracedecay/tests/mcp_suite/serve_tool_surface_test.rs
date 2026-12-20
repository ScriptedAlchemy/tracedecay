//! What one `tracedecay serve` session lists, what that handshake costs, and
//! that every tool stays callable from a plain MCP stdio client.

use std::collections::BTreeSet;
use std::io::Write;
use std::path::Path;
use std::process::{Output, Stdio};
use std::time::Duration;

use serde_json::{Value, json};
use tempfile::TempDir;
use tracedecay_tokenizer::count_ordinary_tokens;

use crate::common::{self, TestChildProcess, tracedecay_command_with_home};
use crate::serve_harness::{ServeSession, init_project_with_file, json_rpc_response, profile_root};

const LIST_CHANGED: &str = "notifications/tools/list_changed";
const ALWAYS_LOAD: &str = "anthropic/alwaysLoad";
const FULL_TOOL_LIST: &str = "--full-tool-list";
const COMPACT_PROFILE: &str = "--catalog-profile=compact";
const SERVE_TIMEOUT: Duration = Duration::from_secs(120);

fn serve_command(home: &Path, project: &Path, extra_args: &[&str]) -> std::process::Command {
    let mut command = tracedecay_command_with_home(home);
    command
        .arg("serve")
        .args(extra_args)
        .arg("--path")
        .arg(project)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

fn run_serve(home: &Path, project: &Path, extra_args: &[&str], requests: &[Value]) -> Output {
    let mut child = TestChildProcess::new(
        serve_command(home, project, extra_args)
            .spawn()
            .expect("tracedecay serve should start"),
    );
    {
        let stdin = child.stdin_mut().expect("stdin should be piped");
        for request in requests {
            writeln!(stdin, "{request}").expect("write MCP request");
        }
    }
    child
        .wait_with_output(SERVE_TIMEOUT)
        .expect("tracedecay serve should exit after stdin closes")
}

fn initialize() -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": { "name": "tool-surface-test", "version": "1" }
        }
    })
}

fn tools_list(id: i64) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/list" })
}

fn tool_call(id: i64, name: &str, arguments: &Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": { "name": name, "arguments": arguments }
    })
}

fn tool_named<'a>(tools: &'a [Value], name: &str) -> &'a Value {
    tools
        .iter()
        .find(|tool| tool["name"] == name)
        .unwrap_or_else(|| panic!("missing tool {name} in {tools:?}"))
}

fn has_full_schema(tool: &Value) -> bool {
    tool["inputSchema"]["properties"].is_object()
}

fn always_loaded(tool: &Value) -> bool {
    tool["_meta"][ALWAYS_LOAD] == json!(true)
}

/// A definition's annotations without the display title, which stubs omit.
fn approval_hints(tool: &Value) -> Value {
    let mut hints = tool["annotations"].clone();
    if let Some(map) = hints.as_object_mut() {
        map.remove("title");
        if map.is_empty() {
            return Value::Null;
        }
    }
    hints
}

/// Each active agent-adoption scenario's acceptable TraceDecay first routes.
/// Read relative to the crate directory, like [`plugin_agent_pins`].
fn adoption_first_routes() -> Vec<(String, Vec<String>)> {
    let scenarios = Path::new("../../evals/agent_adoption/scenarios");
    let mut routed = Vec::new();
    for entry in std::fs::read_dir(scenarios)
        .unwrap_or_else(|error| panic!("read {}: {error}", scenarios.display()))
    {
        let path = entry.expect("scenario entry").path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let scenario: Value = serde_json::from_str(
            &std::fs::read_to_string(&path)
                .unwrap_or_else(|error| panic!("read {}: {error}", path.display())),
        )
        .unwrap_or_else(|error| panic!("parse {}: {error}", path.display()));
        if scenario["status"] != json!("active") {
            continue;
        }
        let routes: Vec<String> = scenario["expected_tools"]["required_first"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|name| name.starts_with("tracedecay_"))
            .map(str::to_owned)
            .collect();
        if !routes.is_empty() {
            routed.push((scenario["id"].as_str().expect("id").to_owned(), routes));
        }
    }
    routed.sort();
    routed
}

/// One `tools/list` result: its tools and the `o200k_base` token count of its
/// compact JSON, counted with the shipped tokenizer.
struct ServedList {
    tools: Vec<Value>,
    bytes: usize,
    tokens: u64,
}

impl ServedList {
    fn from_stdout(stdout: &[u8], id: i64) -> Self {
        let response = json_rpc_response(stdout, id);
        let result = &response["result"];
        let compact = serde_json::to_string(result).expect("tools/list result serializes");
        Self {
            tools: result["tools"]
                .as_array()
                .unwrap_or_else(|| panic!("tools/list {id} carried no tool array: {response}"))
                .clone(),
            bytes: compact.len(),
            tokens: count_ordinary_tokens(&compact)
                .unwrap_or_else(|error| panic!("o200k_base must count tools/list: {error}")),
        }
    }

    fn names(&self) -> BTreeSet<String> {
        self.tools
            .iter()
            .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
            .collect()
    }
}

fn plugin_agent_pins() -> BTreeSet<String> {
    // Relative to the crate directory both Cargo and the Bazel launcher run
    // from: a compile-time manifest path names the build's execroot instead.
    let agents = Path::new("../../plugin/agents");
    let mut pins = BTreeSet::new();
    for entry in std::fs::read_dir(agents)
        .unwrap_or_else(|error| panic!("read {}: {error}", agents.display()))
    {
        let path = entry.expect("agent entry").path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("md") {
            continue;
        }
        let raw = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
        let tools = raw
            .lines()
            .find_map(|line| line.strip_prefix("tools: "))
            .unwrap_or_else(|| panic!("{} is missing a tools: frontmatter line", path.display()));
        for entry in tools.split(',') {
            if let Some(name) = entry
                .trim()
                .strip_prefix("mcp__tracedecay__")
                .or_else(|| entry.trim().strip_prefix("mcp__plugin_tracedecay_graph__"))
            {
                pins.insert(name.to_owned());
            }
        }
    }
    assert!(
        !pins.is_empty(),
        "plugin/agents must pin at least one TraceDecay tool"
    );
    pins
}

#[tokio::test]
async fn default_serve_stubs_deferred_tools_and_keeps_every_name() {
    let home = TempDir::new().unwrap();
    let project = init_project_with_file(home.path(), "pub fn tool_surface_marker() {}\n").await;
    let _daemon = common::spawn_tracedecay_daemon(home.path());

    let stubbed = run_serve(
        home.path(),
        project.path(),
        &[],
        &[initialize(), tools_list(2)],
    );
    assert!(stubbed.status.success(), "{stubbed:?}");
    let full = run_serve(
        home.path(),
        project.path(),
        &[FULL_TOOL_LIST],
        &[initialize(), tools_list(2)],
    );
    assert!(full.status.success(), "{full:?}");
    let stubbed_list = ServedList::from_stdout(&stubbed.stdout, 2);
    let full_list = ServedList::from_stdout(&full.stdout, 2);

    assert_eq!(
        stubbed_list.names(),
        full_list.names(),
        "stubbing must keep every catalog name on the list"
    );
    let always: Vec<&Value> = full_list
        .tools
        .iter()
        .filter(|tool| always_loaded(tool))
        .collect();
    for name in [
        "tracedecay_grep",
        "tracedecay_retrieve",
        "tracedecay_status",
    ] {
        assert!(
            always_loaded(tool_named(&full_list.tools, name)),
            "{name} must be always-loaded in the catalog"
        );
    }
    for tool in &stubbed_list.tools {
        let name = tool["name"].as_str().expect("name");
        let full_tool = tool_named(&full_list.tools, name);
        assert!(
            full_tool["_meta"]["tracedecay/dispatch"].is_object(),
            "--full-tool-list must carry the dispatch contract for {name}"
        );
        if always_loaded(full_tool) {
            assert_eq!(
                tool, full_tool,
                "always-loaded {name} must keep its full definition"
            );
        } else {
            assert!(
                !has_full_schema(tool),
                "{name} is not always-loaded and must be a stub: {tool}"
            );
            assert_eq!(
                tool["annotations"],
                approval_hints(full_tool),
                "stubbing must preserve approval hints for {name}"
            );
        }
    }
    assert!(
        has_full_schema(tool_named(&full_list.tools, "tracedecay_signature")),
        "--full-tool-list must keep every schema"
    );
    let missing: Vec<String> = plugin_agent_pins()
        .difference(&stubbed_list.names())
        .cloned()
        .collect();
    assert!(
        missing.is_empty(),
        "plugin agent pins must resolve: {missing:?}"
    );
    // Hosts that reject unlisted names can still make every fixture's first
    // call: at least one acceptable route of each active scenario is listed.
    let routed = adoption_first_routes();
    assert!(
        !routed.is_empty(),
        "the adoption fixtures must declare first routes"
    );
    let uncovered: Vec<&str> = routed
        .iter()
        .filter(|(_, routes)| {
            !routes
                .iter()
                .any(|route| stubbed_list.names().contains(route))
        })
        .map(|(id, _)| id.as_str())
        .collect();
    assert!(
        uncovered.is_empty(),
        "the default list must name a first route for every active fixture: {uncovered:?}"
    );
    assert!(
        stubbed_list.tokens < full_list.tokens,
        "the stubbed handshake must cost less than the full list"
    );
    eprintln!(
        "tools/list handshake: {} fixtures covered; default {} tools ({} full schemas) / {} \
         bytes / {} o200k; --full-tool-list {} tools / {} bytes / {} o200k",
        routed.len(),
        stubbed_list.tools.len(),
        always.len(),
        stubbed_list.bytes,
        stubbed_list.tokens,
        full_list.tools.len(),
        full_list.bytes,
        full_list.tokens,
    );

    let instructions = json_rpc_response(&stubbed.stdout, 1)["result"]["instructions"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    assert!(
        instructions.contains("Call a stub by name"),
        "initialize must say how to use a stub: {instructions}"
    );
    let stderr = String::from_utf8_lossy(&stubbed.stderr);
    assert!(
        stderr.contains("mcp_tool_list_roster") && stderr.contains("sha256:"),
        "each served list must log a hash of the sorted tool names: {stderr}"
    );
}

/// A plain MCP stdio client lists, calls a stub by name, receives
/// `notifications/tools/list_changed`, and re-lists the full schema.
#[tokio::test]
async fn plain_mcp_client_calls_a_stub_and_receives_its_schema() {
    let home = TempDir::new().unwrap();
    let project = init_project_with_file(home.path(), "pub fn plain_mcp_stdio_marker() {}\n").await;
    let _daemon = common::spawn_tracedecay_daemon(home.path());
    let mut client = ServeSession::start(serve_command(home.path(), project.path(), &[]));

    let initialized = client.request(initialize());
    assert!(initialized.get("error").is_none(), "{initialized}");
    client.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
    client.await_project_ready();

    let first = client.request(tools_list(2));
    let runtime = tool_named(
        first["result"]["tools"].as_array().expect("tools"),
        "tracedecay_runtime",
    );
    assert!(
        !has_full_schema(runtime),
        "runtime starts as a stub: {runtime}"
    );

    client.send(&tool_call(
        3,
        "tracedecay_runtime",
        &json!({ "format": "json" }),
    ));
    let frames = client.wait_until(|frames| {
        frames.iter().any(|frame| frame["id"] == 3)
            && frames.iter().any(|frame| frame["method"] == LIST_CHANGED)
    });
    let answer = frames
        .iter()
        .find(|frame| frame["id"] == 3)
        .expect("call answer");
    assert!(
        answer.get("error").is_none() && answer["result"]["isError"] != json!(true),
        "a stub must answer tools/call by name: {answer}"
    );

    let second = client.request(tools_list(4));
    let runtime = tool_named(
        second["result"]["tools"].as_array().expect("tools"),
        "tracedecay_runtime",
    );
    assert!(
        has_full_schema(runtime),
        "the tools/list after list_changed must carry the full schema: {runtime}"
    );
    let signature = tool_named(
        second["result"]["tools"].as_array().expect("tools"),
        "tracedecay_signature",
    );
    assert!(
        !has_full_schema(signature),
        "uncalled stubs stay stubs: {signature}"
    );
    assert!(
        signature["description"]
            .as_str()
            .is_some_and(|description| description.contains("Errors include full input schema")),
        "the listing must explain recovery without initialize instructions: {signature}"
    );

    // Recover the exact schema using only the stub and the rejected response.
    let guessed = client.request(tool_call(5, "tracedecay_signature", &json!({})));
    let schema_prefix = "Full input schema for tracedecay_signature: ";
    let schema_text = guessed["result"]["content"]
        .as_array()
        .and_then(|content| {
            content
                .iter()
                .find_map(|block| block["text"].as_str()?.strip_prefix(schema_prefix))
        })
        .or_else(|| {
            guessed["error"]["message"]
                .as_str()?
                .split_once(schema_prefix)
                .map(|(_, schema)| schema)
        })
        .unwrap_or_else(|| panic!("a rejected stub call must return its schema: {guessed}"));
    let recovered: Value = serde_json::from_str(schema_text).expect("recovered schema JSON");
    assert!(
        recovered["properties"].get("node_id").is_some(),
        "{recovered}"
    );
    let third = client.request(tools_list(6));
    let promoted = tool_named(
        third["result"]["tools"].as_array().expect("tools"),
        "tracedecay_signature",
    );
    assert_eq!(promoted["inputSchema"], recovered);
}

fn removed_orchestration_names() -> [&'static str; 6] {
    [
        "tracedecay_work_create",
        "tracedecay_work_views",
        "tracedecay_workflow_register_definition",
        "tracedecay_workflow_list_definitions",
        "tracedecay_workflow_start_run",
        "tracedecay_workflow_handoff_issue",
    ]
}

fn is_removed_orchestration_name(name: &str) -> bool {
    removed_orchestration_names().contains(&name)
}

/// Daemon-owned runtime state that changes on its own while a session runs:
/// code-index generations, dashboard automation spools, the shared and
/// per-project databases (`tracedecay.grafeo`, `tracedecay.sealed`, the replay
/// log) with their delivery spools, and the daemon's own
/// authority, socket, and mmap files. A catalog profile never writes these, so
/// the profile-state comparison skips every entry whose name starts with one.
const DAEMON_OWNED_PREFIXES: &[&str] = &[
    "code-index-v1",
    "dashboard",
    "daemon",
    "global.db",
    "hook_analytics",
    "lcm-payloads",
    "maintenance",
    "monitor.mmap",
    "response-handles",
    "sessions.db",
    "tracedecay.",
    "user-sessions",
];

/// Lock, WAL, SHM, and host-admission sidecars, and the `.tmp` staging files
/// of the daemon's atomic writes, including the hidden ones.
const DAEMON_OWNED_SUFFIXES: &[&str] =
    &[".lock", "-wal", "-shm", ".wal", ".host-admission", ".tmp"];

fn is_daemon_owned(name: &str) -> bool {
    DAEMON_OWNED_PREFIXES
        .iter()
        .any(|prefix| name.starts_with(prefix))
        || DAEMON_OWNED_SUFFIXES
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

/// The state a catalog profile selection could write: the bytes of
/// `config.toml` and `profile-identity.json`, and every other path under the
/// profile data directory except the daemon-owned runtime state above.
fn profile_state(home: &Path) -> (Vec<Option<Vec<u8>>>, BTreeSet<std::path::PathBuf>) {
    let root = profile_root(home);
    let pinned = ["config.toml", "profile-identity.json"]
        .map(|name| std::fs::read(root.join(name)).ok())
        .to_vec();
    let mut files = BTreeSet::new();
    let mut pending = vec![root.clone()];
    while let Some(dir) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if is_daemon_owned(&entry.file_name().to_string_lossy()) {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                pending.push(path.clone());
            }
            files.insert(path.strip_prefix(&root).expect("under root").to_path_buf());
        }
    }
    (pinned, files)
}

/// Lists past readiness, calls a removed tool, and returns its typed answer.
fn list_call_answer(mut session: ServeSession, tool: &str) -> (Vec<Value>, Value) {
    let initialized = session.request(initialize());
    assert!(initialized.get("error").is_none(), "{initialized}");
    session.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
    session.await_project_ready();
    let first = session.request(tools_list(2))["result"]["tools"]
        .as_array()
        .expect("tools")
        .clone();
    let answer = session.request(tool_call(3, tool, &json!({})));
    drop(session.finish(SERVE_TIMEOUT));
    (first, answer)
}

#[tokio::test]
async fn removed_work_and_workflow_tools_are_absent_from_default_and_compact_lists() {
    let home = TempDir::new().unwrap();
    let project = init_project_with_file(home.path(), "pub fn catalog_profile_marker() {}\n").await;
    let _daemon = common::spawn_tracedecay_daemon(home.path());

    let default = run_serve(
        home.path(),
        project.path(),
        &[],
        &[initialize(), tools_list(2)],
    );
    assert!(default.status.success(), "{default:?}");
    let default_tools = ServedList::from_stdout(&default.stdout, 2).tools;
    let default_names = default_tools
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .map(str::to_owned)
        .collect::<BTreeSet<_>>();
    for name in removed_orchestration_names() {
        assert!(!default_names.contains(name), "{name} must be removed");
    }
    assert!(
        default_names.contains("tracedecay_workflows"),
        "retained workflow-run history must remain advertised"
    );
    assert!(
        default_names.contains("tracedecay_diagnose"),
        "retained compiler diagnostics must remain advertised"
    );

    let before = profile_state(home.path());
    for extra in [
        &[COMPACT_PROFILE][..],
        &[COMPACT_PROFILE, FULL_TOOL_LIST][..],
    ] {
        let compact = run_serve(
            home.path(),
            project.path(),
            extra,
            &[initialize(), tools_list(2)],
        );
        assert!(compact.status.success(), "{extra:?}: {compact:?}");
        let compact_names = ServedList::from_stdout(&compact.stdout, 2).names();
        let leaked: Vec<&String> = compact_names
            .iter()
            .filter(|name| is_removed_orchestration_name(name))
            .collect();
        assert!(
            leaked.is_empty(),
            "{extra:?} must list no removed tools: {leaked:?}"
        );
        assert!(
            !compact_names.is_empty() && compact_names.is_subset(&default_names),
            "{extra:?} lists a non-empty subset of the default list"
        );
    }

    let (_, answer) = list_call_answer(
        ServeSession::start(serve_command(home.path(), project.path(), &[])),
        "tracedecay_work_views",
    );
    assert!(
        answer["error"].is_object() || answer["result"]["isError"] == json!(true),
        "removed Work tool must not execute: {answer}"
    );

    let after = profile_state(home.path());
    assert_eq!(
        after.0, before.0,
        "catalog profile selection rewrote identity/config"
    );
    let appeared: Vec<_> = after.1.difference(&before.1).collect();
    let vanished: Vec<_> = before.1.difference(&after.1).collect();
    assert!(
        appeared.is_empty() && vanished.is_empty(),
        "profile listing stores nothing"
    );
}

#[test]
fn an_unknown_catalog_profile_fails_before_serving() {
    let home = TempDir::new().unwrap();
    let output = tracedecay_command_with_home(home.path())
        .args(["serve", "--catalog-profile=bogus"])
        .stdin(Stdio::null())
        .output()
        .expect("run tracedecay serve");
    assert!(!output.status.success(), "{output:?}");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains(r#"unknown catalog profile "bogus""#)
            && ["default", "compact", "administrative", "host-limited"]
                .iter()
                .all(|name| stderr.contains(name)),
        "{stderr}"
    );
}
