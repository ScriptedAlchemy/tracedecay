//! Mounted incremental-index lifecycle through the shipped daemon process.
//!
//! One journey exercises the production project composition, host hook ingress,
//! Git watcher, scheduler publication, query admission, graceful cancellation,
//! retained generation store, and physical daemon restart in their user-visible
//! order. Every indexing wait is bounded by a typed status/search/cadence
//! receipt; no elapsed-time sleep stands in for readiness.

use std::fmt::Write as _;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tracedecay::daemon::call_tool;
use tracedecay_code_index::production::{
    CodeIndexPublishedGenerationV1, SealedGenerationSegmentReadV1, SharedDecodedContentPoolV1,
};
use tracedecay_code_index_retention::code_index_generations::{
    DurablePublicationPointerV1, code_generation_segments_root, scoped_code_index_store_root,
};
use tracedecay_daemon_protocol::DaemonHandshake;
use tracedecay_domain::sha256_hex_suffix;

use crate::code_index_journey::{
    ExactIndexIdentity, RECEIPT_TIMEOUT, assert_exact_identity, assert_project_identity,
    commit_all, daemon_log_for_failure, deliver_save, exact_identity, git, initialize_tracedecay,
    result_paths, search, status, stop_daemon_gracefully, tool, wait_for_readiness,
    wait_for_terminal_generation,
};
use crate::common::{
    IsolatedHome, daemon_socket_path, poll_until, spawn_tracedecay_daemon_logged,
    spawn_tracedecay_daemon_with,
};
use tracedecay_runtime_core::path_safety::canonical_existing_identity;

fn initialize_repository(project: &Path) -> (String, String) {
    fs::create_dir_all(project.join("src")).expect("fixture source directory");
    fs::write(
        project.join("Cargo.toml"),
        "[package]\nname = \"incremental-lifecycle\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    )
    .expect("fixture manifest");
    fs::write(
        project.join("src/lib.rs"),
        "pub fn lifecycle_main_symbol() -> &'static str { \"main\" }\n",
    )
    .expect("fixture main source");
    git(project, &["init", "--quiet", "--initial-branch=main"]);
    let main_revision = commit_all(project, "initial main fixture");

    git(project, &["checkout", "--quiet", "-b", "feature/lifecycle"]);
    fs::write(
        project.join("src/branch.rs"),
        "pub fn lifecycle_branch_symbol() -> &'static str { \"feature\" }\n",
    )
    .expect("fixture branch source");
    let feature_revision = commit_all(project, "feature fixture");
    git(project, &["checkout", "--quiet", "main"]);
    (main_revision, feature_revision)
}

fn initialize_ignored_dependency_repository(project: &Path) -> String {
    fs::create_dir_all(project.join("src")).expect("fixture source directory");
    fs::create_dir_all(project.join("node_modules/pkg")).expect("dependency package directory");
    fs::create_dir_all(project.join("node_modules/unrelated"))
        .expect("unrelated package directory");
    fs::write(project.join(".gitignore"), "node_modules/\n").expect("fixture ignore rules");
    fs::write(
        project.join("src/app.ts"),
        "import type { LifecycleIgnoredDependency } from \"pkg\";\nexport function LifecycleGenerationAnchor(value: LifecycleIgnoredDependency) { return value; }\n",
    )
    .expect("fixture importer");
    fs::write(
        project.join("node_modules/pkg/index.d.ts"),
        "export interface LifecycleIgnoredDependency { value: string }\n",
    )
    .expect("dependency entrypoint");
    fs::write(
        project.join("node_modules/pkg/internal.ts"),
        "export interface BroadPackageLeak { leaked: true }\n",
    )
    .expect("ignored package sibling");
    fs::write(
        project.join("node_modules/unrelated/index.d.ts"),
        "export interface UnrelatedDependency { leaked: true }\n",
    )
    .expect("unrelated ignored package");
    git(project, &["init", "--quiet", "--initial-branch=main"]);
    commit_all(project, "ignored dependency fixture")
}

async fn inject_overflow(socket: &Path, handshake: &DaemonHandshake) {
    let receipt = tool(
        socket,
        handshake,
        "tracedecay_admin_sync",
        json!({ "format": "json" }),
    )
    .await;
    assert_eq!(receipt["status"], "queued", "overflow receipt: {receipt}");
    assert_eq!(
        receipt["reconcile_scope"], "authoritative_project",
        "overflow must route to the mounted project authority: {receipt}"
    );
}

async fn wait_for_overflow_cadence_receipt(log_path: &Path) {
    let mut last = String::new();
    tokio::time::timeout(RECEIPT_TIMEOUT, async {
        loop {
            last = fs::read_to_string(log_path).unwrap_or_default();
            let terminal_overflow = last.lines().any(|line| {
                line.contains("code_index_event_to_ready")
                    && (line.contains("trigger=overflow") || line.contains("trigger=\"overflow\""))
                    && line.contains("overflow_reconciled=true")
            });
            if terminal_overflow {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("overflow omitted its terminal cadence receipt; log={last}"));
}

/// The cancelled refresh parks on `TRACEDECAY_TEST_HOLD_AFTER_COLD_EXTRACTION`
/// until SIGTERM cancels it, so the batch needs only the one probe the
/// assertions name.
fn write_cancellation_batch(project: &Path, scratch: &Path) {
    let batch = scratch.join("cancelled_batch_staging");
    fs::create_dir_all(&batch).expect("cancellation batch directory");
    fs::write(
        batch.join("file_0000.rs"),
        "pub fn cancellation_probe_0000_000(input: u32) -> u32 { input }\n",
    )
    .expect("write cancellation source");
    fs::rename(&batch, project.join("src/cancelled_batch"))
        .expect("atomically install cancellation batch");
}

async fn wait_for_refreshing_old_generation(
    socket: &Path,
    handshake: &DaemonHandshake,
    project: &Path,
    identity: &ExactIndexIdentity,
    expected_reference: &str,
    expected_revision: Option<&str>,
    old_generation: &str,
) -> Value {
    let mut last = Value::Null;
    tokio::time::timeout(RECEIPT_TIMEOUT, async {
        loop {
            last = status(socket, handshake).await;
            let worktree = &last["code_index_freshness"]["worktree"];
            if last["code_index_freshness"]["status"] == "warming"
                && worktree["latest_generation_id"] == old_generation
                && worktree["staleness_state"] == "refreshing"
                && worktree["coverage"] == "partial_refresh_in_progress"
            {
                assert_exact_identity(
                    &last,
                    project,
                    identity,
                    expected_reference,
                    expected_revision,
                );
                assert_project_identity(socket, handshake, project, identity).await;
                return last.clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("refresh never exposed its truthful in-flight receipt: {last}"))
}

fn read_active_generation(home: &Path, project: &Path) -> CodeIndexPublishedGenerationV1 {
    let layout =
        tracedecay_runtime_core::storage::resolve_layout(project, &home.join(".tracedecay"))
            .expect("profile-sharded project layout");
    let scope = scoped_code_index_store_root(&layout.data_root.join("code-index-v1"), project);
    let pointer: DurablePublicationPointerV1 = serde_json::from_slice(
        &fs::read(scope.join("active-code-generation-v1.json"))
            .expect("active code generation pointer"),
    )
    .expect("valid active code generation pointer");
    let sealed = fs::read(
        scope
            .join("code-generations-v1")
            .join(pointer.generation_file),
    )
    .expect("sealed active code generation");
    // The daemon publishes partitioned manifests whose physical payload packs
    // live beside the generations directory. Read only each requested extent.
    let segments_root = code_generation_segments_root(&scope);
    CodeIndexPublishedGenerationV1::decode_partitioned_sealed(
        &sealed,
        &SharedDecodedContentPoolV1::default(),
        |request, buffer| {
            let (digest, size_bytes, offset, length) = match request {
                SealedGenerationSegmentReadV1::Whole { digest, size_bytes } => {
                    (digest, size_bytes, 0, size_bytes)
                }
                SealedGenerationSegmentReadV1::Range {
                    digest,
                    size_bytes,
                    offset,
                    length,
                } => (digest, size_bytes, offset, length),
            };
            let digest_hex =
                sha256_hex_suffix(digest.as_str()).expect("sealed segment digest is sha256");
            let mut segment =
                fs::File::open(segments_root.join(format!("segment-{digest_hex}.json")))
                    .expect("sealed generation payload pack");
            assert_eq!(
                segment.metadata().expect("payload pack metadata").len(),
                size_bytes,
                "segment size matches manifest"
            );
            let end = offset.checked_add(length).expect("segment range");
            assert!(
                end <= size_bytes,
                "segment range stays within its payload pack"
            );
            let length = usize::try_from(length).expect("segment length");
            buffer.clear();
            buffer.resize(length, 0);
            segment
                .seek(SeekFrom::Start(offset))
                .expect("seek payload range");
            segment.read_exact(buffer).expect("read payload range");
            Ok(())
        },
        // This process decodes daemon output as an oracle; daemon admission runs in the child.
        &mut |_| Ok(()),
    )
    .expect("active generation must be sealed and compatible")
}

fn assert_sealed_generation_identity(
    generation: &CodeIndexPublishedGenerationV1,
    identity: &ExactIndexIdentity,
    reference: &str,
    revision: Option<&str>,
    generation_id: &str,
) {
    assert_eq!(
        generation.manifest().project_id.as_str(),
        identity.project_id.as_str()
    );
    assert_eq!(generation.manifest().generation_id.as_str(), generation_id);
    assert_eq!(
        generation.snapshot().repository.as_str(),
        identity.repository_id.as_str()
    );
    assert_eq!(
        generation
            .snapshot()
            .worktree
            .as_ref()
            .map(|worktree| worktree.as_str()),
        Some(identity.worktree_id.as_str())
    );
    assert_eq!(
        generation
            .snapshot()
            .reference
            .as_ref()
            .map(|reference| reference.as_str()),
        Some(reference)
    );
    assert_eq!(
        generation
            .snapshot()
            .source_revision
            .as_ref()
            .map(|revision| revision.as_str()),
        revision
    );
}

fn assert_exact_ignored_dependency_roster(generation: &CodeIndexPublishedGenerationV1) {
    assert_eq!(
        generation
            .ignored_source_admissions()
            .iter()
            .map(|admission| admission.logical_path.as_str())
            .collect::<Vec<_>>(),
        ["node_modules/pkg/index.d.ts"],
        "only the verified package entrypoint may enter the durable roster"
    );
    assert_eq!(
        generation
            .snapshot()
            .files
            .iter()
            .filter(|file| file.logical_path.starts_with("node_modules/"))
            .map(|file| file.logical_path.as_str())
            .collect::<Vec<_>>(),
        ["node_modules/pkg/index.d.ts"],
        "lazy admission must not widen to package siblings or unrelated dependencies"
    );
    assert!(generation.symbols().symbols.iter().any(|symbol| {
        symbol.simple_name == "LifecycleIgnoredDependency"
            && symbol
                .qualified_name
                .ends_with("LifecycleIgnoredDependency")
    }));
    assert!(generation.symbols().symbols.iter().all(|symbol| {
        symbol.simple_name != "BroadPackageLeak" && symbol.simple_name != "UnrelatedDependency"
    }));
}

/// A first generation has no sealed identity while the extraction worker is
/// paused. Killing that daemon must not turn its attempt into a completed
/// generation; the next daemon must build, seal and verify its own native graph.
#[tokio::test]
async fn hard_killed_cold_preseal_attempt_recovers_a_verified_native_graph() {
    let (environment, project) = IsolatedHome::new();
    let project = canonical_existing_identity(&project).expect("canonical fixture project");
    let (main_revision, _) = initialize_repository(&project);
    let hold = environment.scratch().join("hold-initial-cold-extraction");
    let entered = PathBuf::from(format!("{}.entered", hold.display()));
    fs::write(&hold, b"hold").expect("arm cold extraction hold");
    let socket = daemon_socket_path(environment.home());
    let mut daemon = spawn_tracedecay_daemon_with(environment.home(), |command| {
        command.env("TRACEDECAY_TEST_HOLD_AFTER_COLD_EXTRACTION", &hold);
    });
    let project_id = initialize_tracedecay(environment.home(), &project);
    let identity = exact_identity(&project, project_id);
    tracedecay_project::product_runtime::register_fixture_product_runtime();
    let handshake = crate::common::handshake_for_current_client(
        environment.profile(),
        Some(project.clone()),
        None,
        false,
        false,
    )
    .expect("production daemon handshake");
    poll_until(
        Instant::now() + RECEIPT_TIMEOUT,
        Duration::from_millis(20),
        || entered.is_file().then_some(()),
        || "the cold capture never reached its post-extraction hold".to_owned(),
    );

    // This status comes from the physical daemon while the parser-backed
    // segments are prepared, before any sealed generation can exist.
    let in_flight = tokio::time::timeout(RECEIPT_TIMEOUT, async {
        loop {
            let receipt = status(&socket, &handshake).await;
            let attempt = &receipt["code_index_freshness"]["worktree"]["preseal_attempt"];
            if attempt["active"] == true
                && attempt["phase"] == "parse_evidence"
                && attempt["completed_items"].as_u64().is_some_and(|count| {
                    count > 0 && attempt["total_items"].as_u64() == Some(count)
                })
            {
                let repeat = status(&socket, &handshake).await;
                let repeated_attempt =
                    &repeat["code_index_freshness"]["worktree"]["preseal_attempt"];
                // Init may still deliver its queued reconcile after a cold
                // attempt enters the hold. The arrival marker survives that
                // attempt's cancellation; compare observations of one owner.
                if [
                    "daemon_incarnation",
                    "producer_incarnation",
                    "attempt_sequence",
                ]
                .into_iter()
                .all(|field| repeated_attempt[field] == attempt[field])
                {
                    assert_eq!(
                        repeated_attempt, attempt,
                        "status polling under a paused producer must not invent new work"
                    );
                    return receipt;
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("cold daemon never reported real pre-seal parser work");
    let cold = &in_flight["code_index_freshness"]["worktree"];
    let attempt = &cold["preseal_attempt"];
    assert_eq!(
        cold["latest_generation_id"],
        json!(null),
        "unsealed capture cannot claim an immutable generation: {in_flight}"
    );
    assert_eq!(cold["progress"], json!(null));
    assert_eq!(cold["native_graph_progress"], json!(null));
    assert!(
        attempt.get("generation_id").is_none() && attempt.get("sealed_source_digest").is_none(),
        "pre-seal attempt cannot claim a nonexistent sealed authority: {in_flight}"
    );
    assert!(
        attempt["last_progress_micros"]
            .as_i64()
            .is_some_and(|micros| micros > 0),
        "a positive parse count must carry its original work timestamp: {in_flight}"
    );
    assert!(
        attempt["progress_epoch"]
            .as_u64()
            .is_some_and(|epoch| epoch > 0),
        "the active attempt must have an observed work epoch: {in_flight}"
    );
    let killed = daemon.kill_and_wait().expect("hard-kill the cold daemon");
    assert!(
        !killed.success(),
        "cold interruption must be a real process kill"
    );

    // The hold is deliberately not propagated to the new daemon. It has to
    // capture, parse, seal, and publish from the surviving real Git tree.
    daemon = spawn_tracedecay_daemon_with(environment.home(), |_| {});
    let recovered = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/main",
        Some(&main_revision),
        None,
        "lifecycle_main_symbol",
        Some("src/lib.rs"),
    )
    .await;
    let mut last = Value::Null;
    let completed_status = tokio::time::timeout(RECEIPT_TIMEOUT, async {
        loop {
            last = status(&socket, &handshake).await;
            let native = &last["code_index_freshness"]["worktree"]["native_graph_progress"];
            if native["generation_id"].as_str() == Some(recovered.generation_id.as_str())
                && native["committed_compact_segments"] == 1
                && native["active"] == false
            {
                return last.clone();
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("restarted native graph progress missing: {last}"));
    let native = &completed_status["code_index_freshness"]["worktree"]["native_graph_progress"];
    assert!(
        native["committed_compact_bytes"]
            .as_u64()
            .is_some_and(|bytes| bytes > 0),
        "native completion must name nonzero installed bytes: {native}"
    );
    assert!(
        native["last_progress_micros"]
            .as_i64()
            .is_some_and(|micros| micros > 0),
        "verified native completion must preserve its genuine work time: {native}"
    );

    let sealed = read_active_generation(environment.home(), &project);
    assert_sealed_generation_identity(
        &sealed,
        &identity,
        "refs/heads/main",
        Some(&main_revision),
        &recovered.generation_id,
    );
    stop_daemon_gracefully(&mut daemon);
}

#[tokio::test]
async fn ignored_dependency_admission_survives_physical_daemon_restart_without_widening() {
    let (environment, project) = IsolatedHome::new();
    let project = canonical_existing_identity(&project).expect("canonical fixture project");
    let revision = initialize_ignored_dependency_repository(&project);
    let socket = daemon_socket_path(environment.home());
    let mut daemon = spawn_tracedecay_daemon_with(environment.home(), |_| {});
    let project_id = initialize_tracedecay(environment.home(), &project);
    let identity = exact_identity(&project, project_id);
    tracedecay_project::product_runtime::register_fixture_product_runtime();
    let handshake = crate::common::handshake_for_current_client(
        environment.profile(),
        Some(project.clone()),
        None,
        false,
        false,
    )
    .expect("production daemon handshake");

    let baseline = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/main",
        Some(&revision),
        None,
        "LifecycleGenerationAnchor",
        Some("src/app.ts"),
    )
    .await;
    let absent = search(&socket, &handshake, "LifecycleIgnoredDependency").await;
    assert!(
        !result_paths(&absent).contains(&"node_modules/pkg/index.d.ts"),
        "dependency starts outside the index: {absent}"
    );

    // A ready generation may serve without its decoded seat; the first
    // admission demands that decode and asks for a retry until it seats.
    let refusal = tokio::time::timeout(RECEIPT_TIMEOUT, async {
        loop {
            let refusal = call_tool(
                &socket,
                &handshake,
                "tracedecay_code_symbol_search",
                json!({
                    "query": "LifecycleIgnoredDependency",
                    "scope": {"path_prefix": null},
                    "meta": {"projection": "summary", "order": "relevance"},
                    "format": "json",
                    "lazy_index_ignored_dependencies": true,
                }),
            )
            .await
            .expect("the owner answers lazy admission as a tool result");
            if refusal["structuredContent"]["problem"]["code"]
                != "application.symbol-graph.ignored-dependency-scheduler-unavailable"
            {
                break refusal;
            }
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
    })
    .await
    .expect("lazy admission timed out");
    let problem = &refusal["structuredContent"]["problem"];
    assert_eq!(
        (
            &refusal["isError"],
            &problem["code"],
            &problem["message"],
            &problem["legal_actions"],
        ),
        (
            &json!(true),
            &json!("application.symbol-graph.ignored-dependency-generation-advanced"),
            &json!("ignored dependency indexing advanced the graph generation; retry the request"),
            &json!(["refresh"]),
        ),
        "generation-advancing admission must require a retry: {refusal}"
    );
    let advanced = read_active_generation(environment.home(), &project);
    assert_ne!(
        advanced.manifest().generation_id.as_str(),
        baseline.generation_id
    );
    assert_exact_ignored_dependency_roster(&advanced);
    let admitted = search(&socket, &handshake, "LifecycleIgnoredDependency").await;
    assert!(
        result_paths(&admitted).contains(&"node_modules/pkg/index.d.ts"),
        "retry must find the admitted dependency: {admitted}"
    );
    let sealed = read_active_generation(environment.home(), &project);
    assert_eq!(
        sealed.manifest().generation_id.as_str(),
        advanced.manifest().generation_id.as_str(),
        "a positive retry must not schedule another generation"
    );
    assert_exact_ignored_dependency_roster(&sealed);

    let signal_result = unsafe { libc::kill(daemon.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(signal_result, 0, "stop daemon before physical restart");
    assert!(
        daemon
            .wait_for_exit(RECEIPT_TIMEOUT)
            .expect("wait for daemon shutdown")
            .expect("daemon exits after SIGTERM")
            .success()
    );
    daemon = spawn_tracedecay_daemon_with(environment.home(), |_| {});
    let restored = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/main",
        None,
        None,
        "LifecycleIgnoredDependency",
        Some("node_modules/pkg/index.d.ts"),
    )
    .await;
    let retry_without_readmission = search(&socket, &handshake, "LifecycleIgnoredDependency").await;
    assert!(result_paths(&retry_without_readmission).contains(&"node_modules/pkg/index.d.ts"));
    let sealed = read_active_generation(environment.home(), &project);
    assert_eq!(
        sealed.manifest().generation_id.as_str(),
        restored.generation_id
    );
    assert_exact_ignored_dependency_roster(&sealed);

    let signal_result = unsafe { libc::kill(daemon.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(signal_result, 0, "stop restarted daemon");
    assert!(
        daemon
            .wait_for_exit(RECEIPT_TIMEOUT)
            .expect("wait for restarted daemon shutdown")
            .expect("restarted daemon exits after SIGTERM")
            .success()
    );
}

#[tokio::test]
async fn one_line_append_publishes_fresh_generation_with_carried_clone_bodies() {
    let (environment, project) = IsolatedHome::new();
    let project = canonical_existing_identity(&project).expect("canonical fixture project");
    fs::create_dir_all(project.join("src")).expect("fixture source directory");
    fs::write(
        project.join("Cargo.toml"),
        "[package]\nname = \"incremental-clone-carry\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    )
    .expect("fixture manifest");
    let mut carried_source = String::new();
    for index in 0..16 {
        writeln!(
            carried_source,
            "pub fn carried_clone_{index:02}(value: usize) -> usize {{ value + {index} }}"
        )
        .expect("carried clone source");
    }
    fs::write(project.join("src/carried.rs"), carried_source).expect("carried source");
    fs::write(
        project.join("src/edited.rs"),
        "pub fn append_anchor() -> usize { 1 }\n",
    )
    .expect("edited source");
    git(&project, &["init", "--quiet", "--initial-branch=main"]);
    let revision = commit_all(&project, "initial clone carry fixture");

    let socket = daemon_socket_path(environment.home());
    let log_path = environment.scratch().join("incremental-clone-carry.log");
    let mut daemon = spawn_tracedecay_daemon_logged(environment.home(), &log_path, |command| {
        command.env(
            "RUST_LOG",
            "tracedecay_code_index_runtime::code_index_scheduler::registry=debug",
        );
    });
    let project_id = initialize_tracedecay(environment.home(), &project);
    let identity = exact_identity(&project, project_id);
    tracedecay_project::product_runtime::register_fixture_product_runtime();
    let handshake = crate::common::handshake_for_current_client(
        environment.profile(),
        Some(project.clone()),
        None,
        false,
        false,
    )
    .expect("production daemon handshake");

    let initial = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/main",
        Some(&revision),
        None,
        "carried_clone_00",
        Some("src/carried.rs"),
    )
    .await;

    let mut edited = fs::read_to_string(project.join("src/edited.rs")).expect("edited source");
    writeln!(edited, "pub fn appended_once() -> usize {{ 2 }}").expect("append source line");
    fs::write(project.join("src/edited.rs"), edited).expect("write appended source");
    deliver_save(environment.profile(), &project, &["src/edited.rs"]).await;
    let refreshed = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/main",
        None,
        Some(&initial.generation_id),
        "appended_once",
        Some("src/edited.rs"),
    )
    .await;

    assert_ne!(refreshed.generation_id, initial.generation_id);
    let carried = search(&socket, &handshake, "carried_clone_00").await;
    assert_eq!(
        carried["code_generation"], refreshed.generation_id,
        "carried clone did not rebind to the fresh generation: {carried}"
    );
    assert!(
        result_paths(&carried).contains(&"src/carried.rs"),
        "the unchanged carried source stopped serving: {carried}"
    );
    stop_daemon_gracefully(&mut daemon);
}

/// `tracedecay_status` `wait_for` holds the read across a saved edit's
/// reconcile and returns `reached` with the edit's generation already in the
/// same payload.
#[tokio::test]
async fn status_wait_for_returns_reached_with_the_saved_edit_generation() {
    let (environment, project) = IsolatedHome::new();
    let project = canonical_existing_identity(&project).expect("canonical fixture project");
    fs::create_dir_all(project.join("src")).expect("fixture source directory");
    fs::write(
        project.join("Cargo.toml"),
        "[package]\nname = \"status-wait\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    )
    .expect("fixture manifest");
    fs::write(
        project.join("src/lib.rs"),
        "pub fn before_wait() -> usize { 1 }\n",
    )
    .expect("fixture source");
    git(&project, &["init", "--quiet", "--initial-branch=main"]);
    commit_all(&project, "status wait fixture");
    let socket = daemon_socket_path(environment.home());
    let log_path = environment.scratch().join("status-wait.log");
    let mut daemon = spawn_tracedecay_daemon_logged(environment.home(), &log_path, |_| {});
    initialize_tracedecay(environment.home(), &project);
    tracedecay_project::product_runtime::register_fixture_product_runtime();
    let handshake = crate::common::handshake_for_current_client(
        environment.profile(),
        Some(project.clone()),
        None,
        false,
        false,
    )
    .expect("production daemon handshake");

    let initial = wait_for_readiness(&socket, &handshake, "fresh", RECEIPT_TIMEOUT).await;
    let initial_generation = initial["code_index_freshness"]["worktree"]["latest_generation_id"]
        .as_str()
        .expect("initial generation")
        .to_owned();

    fs::write(
        project.join("src/lib.rs"),
        "pub fn before_wait() -> usize { 1 }\npub fn after_wait() -> usize { 2 }\n",
    )
    .expect("edit source");
    deliver_save(environment.profile(), &project, &["src/lib.rs"]).await;
    let waited = wait_for_readiness(&socket, &handshake, "fresh", RECEIPT_TIMEOUT).await;
    assert_eq!(
        waited["code_index_freshness"]["status"], "current",
        "{waited}"
    );
    let waited_generation = waited["code_index_freshness"]["worktree"]["latest_generation_id"]
        .as_str()
        .expect("waited generation");
    assert_ne!(waited_generation, initial_generation, "{waited}");
    let found = search(&socket, &handshake, "after_wait").await;
    assert_eq!(
        found["code_generation"].as_str(),
        Some(waited_generation),
        "{found}"
    );
    assert_eq!(result_paths(&found), vec!["src/lib.rs"], "{found}");
    stop_daemon_gracefully(&mut daemon);
}

#[tokio::test]
async fn mounted_incremental_lifecycle_preserves_only_complete_compatible_generations() {
    let (environment, project) = IsolatedHome::new();
    let project = canonical_existing_identity(&project).expect("canonical fixture project");
    let (main_revision, feature_revision) = initialize_repository(&project);
    let socket = daemon_socket_path(environment.home());
    let log_path = environment
        .scratch()
        .join("incremental-lifecycle-daemon.log");
    let refresh_hold = environment.scratch().join("hold-after-cold-extraction");
    let refresh_entered = PathBuf::from(format!("{}.entered", refresh_hold.display()));
    let mut daemon = spawn_tracedecay_daemon_logged(environment.home(), &log_path, |command| {
        command
            .env(
                "RUST_LOG",
                "tracedecay_code_index_runtime::code_index_scheduler::registry=debug",
            )
            .env("TRACEDECAY_TEST_HOLD_AFTER_COLD_EXTRACTION", &refresh_hold);
    });
    let project_id = initialize_tracedecay(environment.home(), &project);
    let identity = exact_identity(&project, project_id);
    tracedecay_project::product_runtime::register_fixture_product_runtime();
    let handshake = crate::common::handshake_for_current_client(
        environment.profile(),
        Some(project.clone()),
        None,
        false,
        false,
    )
    .expect("production daemon handshake");

    let initial = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/main",
        Some(&main_revision),
        None,
        "lifecycle_main_symbol",
        Some("src/lib.rs"),
    )
    .await;

    fs::write(
        project.join("src/saved.rs"),
        "pub fn lifecycle_saved_symbol() -> &'static str { \"saved\" }\n",
    )
    .expect("save source file");
    deliver_save(environment.profile(), &project, &["src/saved.rs"]).await;
    // Dirty worktree generations keep ref/worktree identity but must not claim
    // HEAD as source_revision, that field is exact-commit evidence only.
    let saved = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/main",
        None,
        Some(&initial.generation_id),
        "lifecycle_saved_symbol",
        Some("src/saved.rs"),
    )
    .await;

    fs::rename(project.join("src/saved.rs"), project.join("src/renamed.rs"))
        .expect("rename source file");
    deliver_save(
        environment.profile(),
        &project,
        &["src/saved.rs", "src/renamed.rs"],
    )
    .await;
    let renamed = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/main",
        None,
        Some(&saved.generation_id),
        "lifecycle_saved_symbol",
        Some("src/renamed.rs"),
    )
    .await;
    assert!(
        !result_paths(&renamed.search).contains(&"src/saved.rs"),
        "rename retained the deleted logical path: {}",
        renamed.search
    );

    fs::remove_file(project.join("src/renamed.rs")).expect("delete renamed source file");
    deliver_save(environment.profile(), &project, &["src/renamed.rs"]).await;
    let deleted = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/main",
        Some(&main_revision),
        Some(&renamed.generation_id),
        "lifecycle_saved_symbol",
        None,
    )
    .await;

    git(&project, &["checkout", "--quiet", "feature/lifecycle"]);
    // External checkout is not a hooked file-edit, and shell hooks are a typed
    // noop. Other ref-switch journeys request the same authoritative reconcile
    // the production CLI uses after an out-of-band git operation.
    inject_overflow(&socket, &handshake).await;
    let switched = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/feature/lifecycle",
        Some(&feature_revision),
        Some(&deleted.generation_id),
        "lifecycle_branch_symbol",
        Some("src/branch.rs"),
    )
    .await;

    fs::write(
        project.join("src/overflow.rs"),
        "pub fn lifecycle_overflow_symbol() -> &'static str { \"overflow\" }\n",
    )
    .expect("overflow source file");
    inject_overflow(&socket, &handshake).await;
    let overflowed = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/feature/lifecycle",
        None,
        Some(&switched.generation_id),
        "lifecycle_overflow_symbol",
        Some("src/overflow.rs"),
    )
    .await;
    wait_for_overflow_cadence_receipt(&log_path).await;

    fs::write(&refresh_hold, b"hold").expect("arm the refresh hold");
    write_cancellation_batch(&project, environment.scratch());
    inject_overflow(&socket, &handshake).await;
    poll_until(
        Instant::now() + RECEIPT_TIMEOUT,
        Duration::from_millis(20),
        || refresh_entered.is_file().then_some(()),
        || "the cancellation refresh never reached its extraction hold".to_owned(),
    );
    let refreshing = wait_for_refreshing_old_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/feature/lifecycle",
        None,
        &overflowed.generation_id,
    )
    .await;
    assert_eq!(
        refreshing["code_index_freshness"]["worktree"]["latest_generation_id"],
        overflowed.generation_id,
        "a partial refresh must not replace the serving generation"
    );
    let stale = search(&socket, &handshake, "lifecycle_overflow_symbol").await;
    assert_eq!(
        stale["code_generation"], overflowed.generation_id,
        "in-flight refresh must serve the last complete generation: {stale}"
    );
    assert!(
        result_paths(&stale).contains(&"src/overflow.rs"),
        "last complete generation stopped serving during refresh: {stale}"
    );
    assert_eq!(
        stale["coverage"]["recall"], "partial",
        "serve-old query must report truthful partial recall: {stale}"
    );
    for lane in ["exact", "lexical", "graph"] {
        assert_eq!(
            stale["coverage"][lane]["status"], "stale",
            "{lane} lane did not report stale during refresh: {stale}"
        );
        assert_eq!(
            stale["coverage"][lane]["generation"], overflowed.generation_id,
            "{lane} lane attributed stale data to the wrong generation: {stale}"
        );
    }
    let pre_cancel = wait_for_refreshing_old_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/feature/lifecycle",
        None,
        &overflowed.generation_id,
    )
    .await;
    assert_eq!(
        pre_cancel["code_index_freshness"]["worktree"]["latest_generation_id"],
        overflowed.generation_id,
        "cancellation must intersect the observed in-flight refresh"
    );

    let signal_result = unsafe { libc::kill(daemon.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(signal_result, 0, "send graceful cancellation to daemon");
    let exit = daemon
        .wait_for_exit(RECEIPT_TIMEOUT)
        .expect("wait for cancelled daemon")
        .unwrap_or_else(|| {
            panic!(
                "daemon must exit after SIGTERM; daemon_log={}",
                daemon_log_for_failure()
            )
        });
    assert!(
        exit.success(),
        "daemon cancellation was not graceful: {exit}"
    );

    let retained = read_active_generation(environment.home(), &project);
    assert_sealed_generation_identity(
        &retained,
        &identity,
        "refs/heads/feature/lifecycle",
        None,
        &overflowed.generation_id,
    );
    assert!(
        retained
            .symbols()
            .symbols
            .iter()
            .all(|symbol| !symbol.simple_name.starts_with("cancellation_probe_")),
        "cancelled partial work leaked into the active sealed generation"
    );

    daemon = spawn_tracedecay_daemon_logged(environment.home(), &log_path, |command| {
        command.env(
            "RUST_LOG",
            "tracedecay_code_index_runtime::code_index_scheduler::registry=debug",
        );
    });
    let restarted = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/feature/lifecycle",
        None,
        Some(&overflowed.generation_id),
        "cancellation_probe_0000_000",
        Some("src/cancelled_batch/file_0000.rs"),
    )
    .await;
    assert_eq!(
        restarted.status["code_index_freshness"]["status"], "current",
        "restart must publish only a current complete generation"
    );
    let recovered = read_active_generation(environment.home(), &project);
    assert_sealed_generation_identity(
        &recovered,
        &identity,
        "refs/heads/feature/lifecycle",
        None,
        &restarted.generation_id,
    );
    assert!(
        recovered.symbols().symbols.iter().any(|symbol| {
            symbol.simple_name == "cancellation_probe_0000_000"
                && symbol
                    .qualified_name
                    .ends_with("cancellation_probe_0000_000")
        }),
        "restart did not seal the recovered cancellation batch"
    );

    let killed = daemon
        .kill_and_wait()
        .expect("hard-kill the graph-serving daemon");
    assert!(
        !killed.success(),
        "hard-kill fault injection must not become a graceful daemon exit"
    );
    daemon = spawn_tracedecay_daemon_logged(environment.home(), &log_path, |command| {
        command.env(
            "RUST_LOG",
            "tracedecay_code_index_runtime::code_index_scheduler::registry=debug",
        );
    });
    let hard_restarted = wait_for_terminal_generation(
        &socket,
        &handshake,
        &project,
        &identity,
        "refs/heads/feature/lifecycle",
        None,
        None,
        "cancellation_probe_0000_000",
        Some("src/cancelled_batch/file_0000.rs"),
    )
    .await;
    let runtime = tool(
        &socket,
        &handshake,
        "tracedecay_runtime",
        json!({ "format": "json" }),
    )
    .await;
    let census = &runtime["database"]["generation_census"];
    assert_eq!(
        census["state"], "observed",
        "hard-kill restart status must match the serving graph generation: {census}"
    );
    assert_eq!(
        census["generation_id"], hard_restarted.generation_id,
        "hard-kill restart census attributed the serving graph to another generation: {census}"
    );
    assert_eq!(
        census["freshness"]["state"], "current",
        "hard-kill restart census must report the current serving projection: {census}"
    );

    let signal_result = unsafe { libc::kill(daemon.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(signal_result, 0, "stop restarted daemon");
    let exit = daemon
        .wait_for_exit(RECEIPT_TIMEOUT)
        .expect("wait for restarted daemon")
        .expect("restarted daemon must exit after SIGTERM");
    assert!(
        exit.success(),
        "restarted daemon did not stop cleanly: {exit}"
    );
}
