use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use tracedecay_code_index::graph_projection::{
    CodeGraphProjectionStore, HermeticCodeGraphProjectionStore,
};
use tracedecay_code_index::lineage::GenerationSymbolIndexV1;
use tracedecay_contracts::{
    CallableCodeOperationKind, CancellationSignal, CapabilityGrantId, CapabilityGrantSnapshot,
    Deadline, DisclosureClass, RequestContext, RequestId, ResolvedScope, callable_code_operation,
};
use tracedecay_domain::{
    ActorId, CodeGenerationId, ContentDigest, FileOccurrenceId, LanguageId, ProjectId, RefId,
    RepositoryId, SanitizedCodeFileV1, SnapshotFileDispositionV1, UtcMicros, WorktreeId,
};
use tracedecay_graph_db::NeverCancelled;
use tracedecay_graph_query::{
    CodeGraphReadAdmissionFuture, CodeGraphReadFreshnessV1, CodeGraphReadFuture,
    VerifiedCodeGraphRead,
};
use tracedecay_lsp::analyzer as lsp;
use tracedecay_lsp::analyzer::adapters::{DiagnosticMode, LspAdapterDefinition};
use tracedecay_runtime_core::native_runtime::block_on;

use super::*;

const FAKE_ANALYZER: &str = r#"
import json
import sys

def read_message():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            return None
        if line in (b"\r\n", b"\n"):
            break
        name, value = line.decode("ascii").split(":", 1)
        headers[name.lower()] = value.strip()
    return json.loads(sys.stdin.buffer.read(int(headers["content-length"])).decode("utf-8"))

def send(payload):
    body = json.dumps(payload).encode("utf-8")
    sys.stdout.buffer.write(b"Content-Length: " + str(len(body)).encode("ascii") + b"\r\n\r\n" + body)
    sys.stdout.buffer.flush()

while True:
    message = read_message()
    if message is None:
        break
    method = message.get("method")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": message["id"], "result": {"capabilities": {"textDocumentSync": 1}}})
    elif method in ("textDocument/didOpen", "textDocument/didChange"):
        send({"jsonrpc": "2.0", "method": "textDocument/publishDiagnostics", "params": {
            "uri": message["params"]["textDocument"]["uri"],
            "diagnostics": [{
                "range": {"start": {"line": 0, "character": 4}, "end": {"line": 0, "character": 8}},
                "severity": 1,
                "source": "fake-ls",
                "message": "fake type error",
            }],
        }})
"#;

fn scope() -> ResolvedScope {
    ResolvedScope::new(
        ProjectId::new("project.native-diagnostics").expect("project"),
        RepositoryId::new("repository.native-diagnostics").expect("repository"),
        WorktreeId::new("worktree.native-diagnostics").expect("worktree"),
        Some(RefId::new("refs/heads/native-diagnostics").expect("reference")),
    )
    .expect("scope")
}

struct FixtureAdmission;

impl CodeGraphReadAdmissionPort for FixtureAdmission {
    fn admit<'a>(
        &'a self,
        request: CodeGraphReadAdmissionRequest<'a>,
    ) -> CodeGraphReadAdmissionFuture<'a> {
        Box::pin(async move {
            let actor = ActorId::new("actor.native-diagnostics").expect("actor");
            let grant = CapabilityGrantSnapshot::new(
                CapabilityGrantId::new("grant.native-diagnostics").expect("grant"),
                1,
                ManifestDigest::new(format!("sha256:{}", "a".repeat(64))).expect("digest"),
                actor.clone(),
                request.observed_at,
                UtcMicros(i64::MAX),
                scope(),
                BTreeSet::from([request.operation.capability_id().clone()]),
                BTreeSet::from([request.operation.use_case_id().clone()]),
                DisclosureClass::Evidence,
            )
            .expect("grant");
            Ok(RequestContext::new(
                actor,
                scope(),
                grant,
                request.request_id.clone(),
                request.deadline.clone(),
                request.cancellation.context(),
            )
            .expect("context"))
        })
    }
}

struct FixtureProjection(Arc<CodeGraphProjectionStore>);

impl CodeGraphProjectionReadPort for FixtureProjection {
    fn open<'a>(&'a self, _request: CodeGraphReadRequest<'a>) -> CodeGraphReadFuture<'a> {
        let store = Arc::clone(&self.0);
        Box::pin(async move {
            VerifiedCodeGraphRead::new(scope(), store, CodeGraphReadFreshnessV1::Current, None)
        })
    }
}

fn graph_with_file(logical_path: &str) -> Arc<CodeGraphProjectionStore> {
    let cancellation = CancellationSignal::active("cancel.native-diagnostics").expect("signal");
    let projection = HermeticCodeGraphProjectionStore::memory(&cancellation).expect("projection");
    let generation = CodeGenerationId::new("generation.native-diagnostics.1").expect("generation");
    let file = SanitizedCodeFileV1 {
        file_occurrence_id: FileOccurrenceId::new(format!("file:native:{logical_path}"))
            .expect("file occurrence"),
        logical_path: logical_path.to_owned(),
        language: Some(LanguageId::new("rust").expect("language")),
        content_digest: ContentDigest::new(format!("sha256:{}", "b".repeat(64)))
            .expect("content digest"),
        disposition: SnapshotFileDispositionV1::Present,
    };
    let symbols = GenerationSymbolIndexV1::new(generation.clone(), Vec::new()).expect("symbols");
    projection
        .publish_indexed_with_cancellation(
            &generation,
            &[],
            &[],
            &[file],
            &symbols,
            Arc::new(NeverCancelled),
        )
        .expect("publish");
    Arc::new(projection.verified_store(&generation).expect("store"))
}

fn python() -> &'static str {
    if std::path::Path::new("/usr/bin/python3").is_file() {
        "/usr/bin/python3"
    } else {
        "python3"
    }
}

/// Warm the analyzer interpreter before a test measures the refresh.
///
/// The first interpreter spawn in a test process costs materially more than
/// every later one: measured in this target, the first `StdioLspClient` start
/// against the fixture took 0.49-1.66s while the second and third took 27-90ms
/// for the same script. That one-time cost is unrelated to the diagnostics path
/// under test, and on a loaded host it consumed the refresh's 5s initialize
/// budget, which is what produced `initialize timed out after 5000 ms`.
/// Paying it once here, before the authority is built, keeps both assertions
/// timing the refresh instead of the process's first spawn.
fn warm_analyzer_interpreter() {
    static WARMED: std::sync::Once = std::sync::Once::new();
    WARMED.call_once(|| {
        // Import what the fixture analyzer imports, so the warm-up exercises
        // the same interpreter startup work. It exits at EOF, no handshake.
        let _ = std::process::Command::new(python())
            .arg("-c")
            .arg("import json, sys")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    });
}

/// A dashboard authority over a one-file project whose fake analyzer reports
/// one type error.
fn fake_analyzer_authority(project: &std::path::Path) -> DashboardDiagnosticsAuthorityV1 {
    warm_analyzer_interpreter();
    std::fs::create_dir_all(project.join("src")).expect("source dir");
    std::fs::write(project.join("src/lib.fake"), "let nope\n").expect("source");
    let analyzer = project.join("fake_analyzer.py");
    std::fs::write(&analyzer, FAKE_ANALYZER).expect("analyzer script");
    let settings = CodeDiagnosticsSettings {
        custom_adapters: vec![LspAdapterDefinition {
            language: "fake".to_owned(),
            language_id: "fake".to_owned(),
            command: python().to_owned(),
            args: vec![analyzer.display().to_string()],
            extensions: vec!["fake".to_owned()],
            root_markers: Vec::new(),
            install_options: Vec::new(),
            diagnostics: DiagnosticMode::Push,
        }],
        ..CodeDiagnosticsSettings::default()
    };
    DashboardDiagnosticsAuthorityV1::new(
        project.to_path_buf(),
        project.to_path_buf(),
        Arc::new(FixtureAdmission),
        Arc::new(FixtureProjection(graph_with_file("src/lib.fake"))),
        Arc::new(Mutex::new(diagnostic_broker(
            project.to_path_buf(),
            settings,
        ))),
    )
}

fn graph_request() -> DashboardDiagnosticsGraphRequestV1 {
    DashboardDiagnosticsGraphRequestV1::new(
        callable_code_operation(CallableCodeOperationKind::SourceMetadata).expect("operation"),
        RequestId::new("request.native-diagnostics").expect("request"),
        Deadline::new(UtcMicros(i64::MAX)).expect("deadline"),
        CancellationSignal::active("cancel.native-diagnostics.request").expect("signal"),
        tracedecay_contracts::now_micros(),
    )
}

fn reported(snapshot: &DiagnosticsSnapshot) -> Vec<(&str, &str)> {
    snapshot
        .diagnostics
        .iter()
        .map(|diagnostic| (diagnostic.file.as_str(), diagnostic.message.as_str()))
        .collect()
}

fn fake_lsp_document(
    relative_path: &str,
    text: &str,
) -> tracedecay_lsp::analyzer::client::LspDocument {
    tracedecay_lsp::analyzer::client::LspDocument {
        language: "fake".to_owned(),
        language_id: "fake".to_owned(),
        relative_path: relative_path.to_owned(),
        text: text.to_owned(),
        snapshot: None,
    }
}

#[test]
fn language_refresh_settles_diagnostics_from_a_plain_thread() {
    let project = tempfile::tempdir().expect("project root");
    let authority = fake_analyzer_authority(project.path());
    let request = graph_request();

    assert!(tokio::runtime::Handle::try_current().is_err());
    let snapshot = block_on(authority.refresh_language(&request, "fake"))
        .expect("native runtime")
        .expect("the refresh settles on the process runtime");

    assert_eq!(
        reported(&snapshot),
        vec![("src/lib.fake", "fake type error")]
    );
}

#[test]
fn stale_dashboard_refresh_cannot_update_newer_backfill_progress() {
    let project = tempfile::tempdir().expect("project root");
    let authority = fake_analyzer_authority(project.path());
    let broker = authority.inner.broker.clone();
    block_on(async {
        broker
            .lock()
            .await
            .update_project_languages(BTreeSet::from(["fake".to_owned()]));
    })
    .expect("native runtime");

    let stale = block_on(async {
        broker
            .lock()
            .await
            .prepare_refresh("fake", vec![fake_lsp_document("src/stale.fake", "stale")])
            .await
            .expect("stale preparation succeeds")
            .expect("stale refresh is active")
    })
    .expect("native runtime");
    let latest = block_on(async {
        broker
            .lock()
            .await
            .prepare_refresh("fake", vec![fake_lsp_document("src/latest.fake", "latest")])
            .await
            .expect("latest preparation succeeds")
            .expect("latest refresh is active")
    })
    .expect("native runtime");

    let latest_completed = block_on(latest.collect_diagnostics_with_timeouts(
        lsp::client::LspRefreshTimeouts::new(
            Duration::from_millis(150),
            Duration::from_secs(10),
            Duration::from_secs(10),
            Duration::from_millis(150),
        ),
    ))
    .expect("native runtime");
    assert!(latest_completed.is_ok());
    let latest_snapshot = block_on(async {
        let mut broker = broker.lock().await;
        DashboardDiagnosticsAuthorityV1::settle_refresh_completion(
            &mut broker,
            "fake",
            1,
            latest_completed,
            |_| async { Vec::new() },
        )
        .await
        .expect("latest refresh applies");
        broker.snapshot()
    })
    .expect("native runtime");
    assert!(
        latest_snapshot
            .backfill
            .get("fake")
            .is_some_and(|progress| progress.queued_files == 1
                && progress.opened_files == 1
                && progress.last_completed_sweep.is_some()),
        "the newer refresh owns the completed progress: {:?}",
        latest_snapshot.backfill.get("fake")
    );
    // Give the newer owner a distinctive progress receipt so a stale write is
    // detectable even when both completions land in the same wall-clock second.
    block_on(async {
        broker
            .lock()
            .await
            .record_backfill_progress("fake", 7, 6, 5, Some(123));
    })
    .expect("native runtime");
    let newer_progress =
        block_on(async { broker.lock().await.snapshot().backfill["fake"].clone() })
            .expect("native runtime");

    let stale_completed = block_on(stale.collect_diagnostics_with_timeouts(
        lsp::client::LspRefreshTimeouts::new(
            Duration::from_millis(150),
            Duration::from_secs(10),
            Duration::from_secs(10),
            Duration::from_millis(150),
        ),
    ))
    .expect("native runtime");
    assert!(stale_completed.is_ok());
    let stale_node_lookups = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let lookup_counter = Arc::clone(&stale_node_lookups);
    block_on(async {
        let mut broker = broker.lock().await;
        DashboardDiagnosticsAuthorityV1::settle_refresh_completion(
            &mut broker,
            "fake",
            1,
            stale_completed,
            move |_| {
                let lookup_counter = Arc::clone(&lookup_counter);
                async move {
                    lookup_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Vec::new()
                }
            },
        )
        .await
    })
    .expect("native runtime")
    .expect("a superseded completion is not an error");
    assert_eq!(
        stale_node_lookups.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "a superseded refresh must not resolve nodes"
    );

    let final_snapshot =
        block_on(async { broker.lock().await.snapshot() }).expect("native runtime");
    assert_eq!(
        final_snapshot.backfill.get("fake"),
        Some(&newer_progress),
        "the stale completion must not overwrite the newer owner's progress"
    );
    assert!(
        final_snapshot
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.file == "src/latest.fake"),
        "the newer committed diagnostics remain visible"
    );
    assert!(
        !final_snapshot
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.file == "src/stale.fake"),
        "the stale epoch must not commit its diagnostics"
    );
}

#[test]
fn idle_backfill_settles_diagnostics_from_a_plain_thread() {
    let project = tempfile::tempdir().expect("project root");
    let authority = fake_analyzer_authority(project.path());
    let request = graph_request();

    assert!(tokio::runtime::Handle::try_current().is_err());
    let backfilled = block_on(async {
        let overview = authority
            .overview(request.clone())
            .await
            .expect("the overview settles on the process runtime");
        assert!(
            overview.diagnostics.is_empty(),
            "the overview answers before the backfill runs"
        );
        let hang_guard = std::time::Instant::now() + std::time::Duration::from_secs(30);
        loop {
            let snapshot = authority
                .snapshot(&request)
                .await
                .expect("the snapshot settles on the process runtime");
            if !snapshot.diagnostics.is_empty() {
                break snapshot;
            }
            assert!(
                std::time::Instant::now() < hang_guard,
                "the idle backfill never published diagnostics"
            );
            std::thread::yield_now();
        }
    })
    .expect("native runtime");

    assert_eq!(
        reported(&backfilled),
        vec![("src/lib.fake", "fake type error")]
    );
}
