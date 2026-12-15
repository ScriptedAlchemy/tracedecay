pub(crate) use std::fs;
pub(crate) use std::path::{Path, PathBuf};
pub(crate) use std::process::Command;
pub(crate) use std::sync::Arc;
use std::sync::{Once, OnceLock};
pub(crate) use std::thread;
pub(crate) use std::time::{Duration, Instant};

use tracing_subscriber::filter::Targets;
use tracing_subscriber::fmt::format::FmtSpan;
use tracing_subscriber::layer::SubscriberExt;

pub(crate) use crate::common::{
    MessageRecordBuilder, create_runtime, fake_codex_bin, get_json, http_agent,
    http_agent_with_timeout, install_fake_codex_launcher, response_to_json, tempdir_or_panic,
    wait_for_dashboard,
};
pub(crate) use crate::runtime::DashboardTestRuntimeV1;
pub(crate) use serde_json::Value;
pub(crate) use tempfile::TempDir;
pub(crate) use tracedecay::dashboard;
use tracedecay_domain::forward_slash_path;
pub(crate) use tracedecay_domain::{
    ActorId, Confidence, FactCategoryV1, FactEventId, FactId, ProjectId,
};
pub(crate) use tracedecay_lcm::{LcmSourceRef, LcmSummaryNodeDraft};
pub(crate) use tracedecay_project::project::TraceDecay;
pub(crate) use tracedecay_runtime_core::config::ProfileRoot;
pub(crate) use tracedecay_runtime_core::path_safety::canonical_existing_identity;
pub(crate) use tracedecay_sessions::admission::HostAdmissionScope;
pub(crate) use tracedecay_sessions::runtime::{SessionMessageRecord, SessionRecord};

pub(crate) fn dashboard_asset_router() -> axum::Router {
    static ROUTER: OnceLock<axum::Router> = OnceLock::new();
    ROUTER
        .get_or_init(|| {
            let profile = tempfile::tempdir().expect("isolated dashboard package profile");
            crate::dashboard_package::install_dashboard_package(profile.path());
            let assets = tracedecay_api::DashboardAssets::load(
                profile.path(),
                tracedecay_project::version::PACKAGE_VERSION,
            )
            .expect("verified npm dashboard assets");
            tracedecay_api::static_dashboard_router(assets)
        })
        .clone()
}

pub(crate) fn trace_dashboard_requests() {
    static INITIALIZED: Once = Once::new();
    INITIALIZED.call_once(|| {
        let mut targets = Targets::new()
            .with_target(
                "tracedecay_dashboard_api::automation_skills_api",
                tracing::Level::TRACE,
            )
            .with_target(
                "tracedecay_dashboard_api::automation_run_service",
                tracing::Level::TRACE,
            )
            .with_target(
                "tracedecay::daemon::dashboard_automation",
                tracing::Level::TRACE,
            )
            .with_target(
                "tracedecay_automation_runtime::automation::managed_skills",
                tracing::Level::TRACE,
            )
            .with_target(
                "tracedecay_automation_runtime::automation::skill_usage",
                tracing::Level::TRACE,
            )
            .with_target("dashboard_test_configuration", tracing::Level::TRACE)
            .with_target(
                "tracedecay_daemon_service::invocation::configuration",
                tracing::Level::TRACE,
            );
        if std::env::var_os("TRACEDECAY_SPAN_TIMINGS").is_some_and(|value| value == "1") {
            targets = targets
                .with_target(
                    "tracedecay_dashboard_api::http_admission",
                    tracing::Level::TRACE,
                )
                .with_target("tracedecay_api::http", tracing::Level::TRACE);
        }
        // Dashboard requests cross the test, server, and blocking-worker threads.
        let timings = tracing_subscriber::fmt::layer()
            .with_ansi(false)
            .with_writer(std::io::stderr)
            .with_thread_ids(true)
            .with_span_events(FmtSpan::NEW | FmtSpan::CLOSE);
        tracing::subscriber::set_global_default(
            tracing_subscriber::registry()
                .with(targets)
                .with(timings)
                .with(ConfigurationPhaseLayer(Arc::clone(configuration_phases()))),
        )
        .expect("install dashboard request timings");
    });
}

/// Each dashboard runs on a separate runtime. Its HTTP handlers can move
/// between worker threads while the other dashboards serve concurrent tests.
struct ConfigurationPhase {
    runtime: tokio::runtime::Id,
    name: &'static str,
    opened: Instant,
    closed: Option<Instant>,
    span: u64,
}

#[derive(Default)]
pub(crate) struct ConfigurationPhases {
    log: std::sync::Mutex<Vec<ConfigurationPhase>>,
}

impl ConfigurationPhases {
    pub(crate) fn diagnose(
        &self,
        runtime: tokio::runtime::Id,
        sent: Instant,
        failed: Instant,
    ) -> String {
        let phases = self.log.lock().expect("configuration phases");
        let observed = phases
            .iter()
            .filter(|phase| {
                phase.runtime == runtime && phase.opened >= sent && phase.opened <= failed
            })
            .map(|phase| {
                let name = phase.name;
                match phase.closed.filter(|at| *at <= failed) {
                    Some(end) => format!("{name} took {:?}", end - phase.opened),
                    None => format!("{name} open for {:?}", failed - phase.opened),
                }
            })
            .collect::<Vec<_>>();
        if observed.is_empty() {
            "no configuration phase observed on this dashboard during the request, check HTTP admission and dispatch".to_owned()
        } else {
            format!("dashboard configuration phases [{}]", observed.join(", "))
        }
    }
}

pub(crate) struct ConfigurationPhaseLayer(pub(crate) Arc<ConfigurationPhases>);

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for ConfigurationPhaseLayer {
    fn on_new_span(
        &self,
        attributes: &tracing::span::Attributes<'_>,
        span: &tracing::span::Id,
        _: tracing_subscriber::layer::Context<'_, S>,
    ) {
        let Some(name) = attributes
            .metadata()
            .name()
            .strip_prefix("daemon.service.configuration.")
        else {
            return;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let mut phases = self.0.log.lock().expect("configuration phases");
        if phases.len() >= 64
            && let Some(index) = phases.iter().position(|phase| phase.closed.is_some())
        {
            phases.remove(index);
        }
        phases.push(ConfigurationPhase {
            runtime: runtime.id(),
            name,
            opened: Instant::now(),
            closed: None,
            span: span.into_u64(),
        });
    }

    fn on_close(&self, span: tracing::span::Id, _: tracing_subscriber::layer::Context<'_, S>) {
        let mut phases = self.0.log.lock().expect("configuration phases");
        if let Some(phase) = phases
            .iter_mut()
            .rev()
            .find(|phase| phase.span == span.into_u64() && phase.closed.is_none())
        {
            phase.closed = Some(Instant::now());
        }
    }
}

fn configuration_phases() -> &'static Arc<ConfigurationPhases> {
    static PHASES: std::sync::OnceLock<Arc<ConfigurationPhases>> = std::sync::OnceLock::new();
    PHASES.get_or_init(Arc::default)
}

/// CPU count and, where the platform reports it, the load average when a
/// request stalled.
fn host_load() -> String {
    let cpus = thread::available_parallelism().map_or(0, std::num::NonZeroUsize::get);
    let load = fs::read_to_string("/proc/loadavg").ok().map(|load| {
        load.split_whitespace()
            .take(3)
            .collect::<Vec<_>>()
            .join(" ")
    });
    format!(
        "cpus={cpus}, loadavg={}",
        load.as_deref().unwrap_or("unavailable")
    )
}

/// A dashboard application-configuration POST. A client timeout names the
/// daemon configuration phase the request stalled in and the host load at
/// that moment; the timeout itself is the agent's, unchanged.
pub(crate) fn post_configuration_json(
    agent: &ureq::Agent,
    url: &str,
    body: &Value,
    runtime: tokio::runtime::Id,
) -> (u16, Value) {
    let endpoint = url.rsplit_once('@').map_or(url, |(_, address)| address);
    let label = format!("POST {endpoint} (with body)");
    let response = crate::common::http_call_with_retry(&label, || {
        let sent = Instant::now();
        agent.post(url).send_json(body).inspect_err(|error| {
            if matches!(error, ureq::Error::Timeout(_)) {
                let failed = Instant::now();
                panic!(
                    "{label} failed: {error} after {:?}; {}; {}",
                    failed - sent,
                    configuration_phases().diagnose(runtime, sent, failed),
                    host_load(),
                );
            }
        })
    });
    response_to_json(response)
}

pub(crate) fn test_fact_write_control() -> tracedecay_store::FactWriteControl {
    use std::sync::atomic::{AtomicBool, Ordering};

    let interrupted = Arc::new(AtomicBool::new(false));
    let commit_started = Arc::new(AtomicBool::new(false));
    tracedecay_store::FactWriteControl::new(
        {
            let interrupted = Arc::clone(&interrupted);
            Arc::new(move || interrupted.load(Ordering::Acquire))
        },
        Arc::new(move || {
            commit_started
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
        }),
    )
}

pub(crate) struct MessageDetails<'a> {
    pub(crate) timestamp: i64,
    pub(crate) model: Option<&'a str>,
    pub(crate) metadata_json: Option<&'a str>,
}

pub(crate) fn message(
    message_id: &str,
    session_id: &str,
    role: &str,
    ordinal: i64,
    text: &str,
    details: MessageDetails<'_>,
) -> SessionMessageRecord {
    MessageRecordBuilder::new(
        "cursor", message_id, session_id, role, ordinal, text, "message",
    )
    .with_timestamp(Some(details.timestamp))
    .with_model(details.model)
    .with_metadata(details.metadata_json)
    .build()
}

/// Longer than 200 chars on purpose: list/projection payloads truncate
/// `content` at 200, so this fact proves the `/fact/{id}` detail endpoint
/// returns the full text.
pub(crate) const LONG_FACT_CONTENT: &str = "LCM dashboard empty states need explicit copy. \
The drawer, search results, charts, and overview panels must each explain why \
they are empty and what action will populate them, because first-run users \
otherwise assume the integration is broken when the store simply has no rows yet.";

pub(crate) struct DashboardFixture {
    pub(crate) _tmp: TempDir,
    pub(crate) project_id: String,
    pub(crate) global_db_path: std::path::PathBuf,
    pub(crate) base_url: String,
    pub(crate) project_root: std::path::PathBuf,
    pub(crate) host_runtime: Arc<DashboardTestRuntimeV1>,
    pub(crate) project_graphs: tracedecay_dashboard_api::DashboardTestProjectGraphsV1,
    pub(crate) server: DashboardServer,
}

impl Drop for DashboardFixture {
    fn drop(&mut self) {
        self.server.stop();
    }
}

pub(crate) struct DashboardServer {
    runtime_id: tokio::runtime::Id,
    pub(crate) shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    pub(crate) thread: Option<thread::JoinHandle<()>>,
}

impl DashboardServer {
    pub(crate) fn stop(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        if let Some(thread) = self.thread.take()
            && let Err(panic) = thread.join()
            && !thread::panicking()
        {
            std::panic::resume_unwind(panic);
        }
    }
}

impl Drop for DashboardServer {
    fn drop(&mut self) {
        self.stop();
    }
}

pub(crate) async fn dashboard_endpoint()
-> (tracedecay_dashboard_api::DashboardTestEndpointV1, String) {
    let access = tracedecay_dashboard_api::DashboardAccessToken::mint()
        .expect("mint dashboard access token");
    let endpoint = tracedecay_dashboard_api::DashboardTestEndpointV1::bind("127.0.0.1", 0, access)
        .await
        .expect("bind fixture dashboard");
    let base_url = crate::common::dashboard_api_base_url(&endpoint.launch_url());
    (endpoint, base_url)
}

pub(crate) fn spawn_dashboard_server_with_host_runtime(
    cg: TraceDecay,
    host_runtime: Arc<DashboardTestRuntimeV1>,
    project_graphs: tracedecay_dashboard_api::DashboardTestProjectGraphsV1,
    endpoint: tracedecay_dashboard_api::DashboardTestEndpointV1,
) -> DashboardServer {
    spawn_dashboard_server_with_runner(
        cg,
        Some((host_runtime, project_graphs)),
        false,
        None,
        None,
        None,
        endpoint,
    )
}

pub(crate) fn spawn_dashboard_server_with_configuration_runtime(
    cg: TraceDecay,
    host_runtime: Arc<DashboardTestRuntimeV1>,
    project_graphs: tracedecay_dashboard_api::DashboardTestProjectGraphsV1,
    endpoint: tracedecay_dashboard_api::DashboardTestEndpointV1,
) -> DashboardServer {
    spawn_dashboard_server_with_runner(
        cg,
        Some((host_runtime, project_graphs)),
        true,
        None,
        None,
        None,
        endpoint,
    )
}

type ProjectOpenPublicationSlot = (
    tokio::sync::watch::Sender<tracedecay_dashboard_api::DashboardSessionResolutionV1>,
    tracedecay_dashboard_api::DashboardSessionAuthoritiesV1,
);

/// The daemon's side of a dashboard started while its project is opening:
/// the fixture attaches the project's publication channel and the session
/// authorities the open will admit, and the test publishes the outcome.
#[derive(Clone, Default)]
pub(crate) struct ProjectOpenPublication(Arc<std::sync::Mutex<Option<ProjectOpenPublicationSlot>>>);

impl ProjectOpenPublication {
    fn attach(
        &self,
        publication: tokio::sync::watch::Sender<
            tracedecay_dashboard_api::DashboardSessionResolutionV1,
        >,
        admitted: tracedecay_dashboard_api::DashboardSessionAuthoritiesV1,
    ) {
        *self.0.lock().unwrap() = Some((publication, admitted));
    }

    /// The open published the full server with its session store.
    pub(crate) fn publish_ready(&self) {
        let slot = self.0.lock().unwrap();
        let (publication, admitted) = slot.as_ref().expect("dashboard attached its publication");
        publication.send_replace(
            tracedecay_dashboard_api::DashboardSessionResolutionV1::Ready(admitted.clone()),
        );
    }

    /// The open finished without session authorities.
    pub(crate) fn publish_unavailable(&self) {
        let slot = self.0.lock().unwrap();
        let (publication, _) = slot.as_ref().expect("dashboard attached its publication");
        publication
            .send_replace(tracedecay_dashboard_api::DashboardSessionResolutionV1::Unavailable);
    }
}

/// Test-only mount point for a fake `DashboardDeliveryReadPortV1` and a fake
/// code-index freshness reader. Proximity join is a method on that same port,
/// not a second authority.
pub(crate) struct FakeDeliveryAuthority {
    pub(crate) delivery_read_authority:
        Arc<dyn tracedecay_dashboard_api::DashboardDeliveryReadPortV1>,
    pub(crate) code_index_freshness_reader:
        tracedecay_contracts::code_index_freshness::CodeIndexFreshnessReader,
}

fn spawn_dashboard_server_with_runner(
    cg: TraceDecay,
    host_authority: Option<(
        Arc<DashboardTestRuntimeV1>,
        tracedecay_dashboard_api::DashboardTestProjectGraphsV1,
    )>,
    mount_configuration_runtime: bool,
    delivery_authority: Option<FakeDeliveryAuthority>,
    git_correlation_authority: Option<
        Arc<dyn tracedecay_dashboard_api::DashboardGitCorrelationReadPortV1>,
    >,
    project_open: Option<ProjectOpenPublication>,
    endpoint: tracedecay_dashboard_api::DashboardTestEndpointV1,
) -> DashboardServer {
    let (shutdown, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let runtime = create_runtime();
    let runtime_id = runtime.handle().id();
    let thread = thread::spawn(move || {
        runtime.block_on(async move {
            let cg = Arc::new(cg);
            let (host_runtime, project_graphs) = match host_authority {
                Some(authority) => authority,
                None => (
                    open_dashboard_host_runtime(&cg).await,
                    tracedecay_dashboard_api::DashboardTestProjectGraphsV1::default(),
                ),
            };
            let authority = if mount_configuration_runtime {
                host_runtime
                    .dashboard_test_authority_with_configuration(&cg)
                    .await
            } else {
                host_runtime
                    .dashboard_test_authority_with_session_reads(&cg)
                    .await
            }
            .expect("dashboard test authority");
            let authority = match delivery_authority {
                Some(FakeDeliveryAuthority {
                    delivery_read_authority,
                    code_index_freshness_reader,
                }) => authority
                    .with_delivery_read_authority(delivery_read_authority)
                    .with_code_index_freshness_reader(code_index_freshness_reader),
                None => authority,
            };
            let authority = match git_correlation_authority {
                Some(git_correlation) => {
                    authority.with_git_correlation_read_authority(git_correlation)
                }
                None => authority,
            };
            let authority = match project_open {
                Some(project_open) => {
                    let (publication, receiver) = tokio::sync::watch::channel(
                        tracedecay_dashboard_api::DashboardSessionResolutionV1::Opening,
                    );
                    project_open.attach(publication, authority.project_session_authorities());
                    authority.with_opening_project_sessions(receiver)
                }
                None => authority,
            };
            let result = dashboard::run_until_shutdown_for_tests_with_host_admission(
                cg.clone(),
                host_runtime.profile(),
                Some(host_runtime.profile_sessions_database()),
                authority,
                project_graphs,
                endpoint,
                tracedecay_project::product_runtime::register_fixture_product_runtime()
                    .build_version(),
                crate::dashboard_api_support::dashboard_asset_router(),
                async move {
                    let _ = shutdown_rx.await;
                },
            )
            .await;
            let _ = cg.checkpoint().await;
            result.expect("serve fixture dashboard");
        });
    });
    DashboardServer {
        runtime_id,
        shutdown: Some(shutdown),
        thread: Some(thread),
    }
}

pub(crate) fn write_file(path: &Path, content: &str) {
    if let Some(parent) = path.parent()
        && let Err(err) = fs::create_dir_all(parent)
    {
        panic!("failed to create {}: {err}", parent.display());
    }
    if let Err(err) = fs::write(path, content) {
        panic!("failed to write {}: {err}", path.display());
    }
}

/// Ground-truth paths for a whole-word search. Matches `rg -l -w` on ASCII
/// identifiers without requiring a host `rg` in the Bazel sandbox.
pub(crate) fn rg_word_paths(root: &Path, query: &str) -> Vec<String> {
    let mut paths = Vec::new();
    collect_whole_word_paths(root, root, query, &mut paths);
    paths.sort();
    paths
}

fn is_ascii_word_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn contains_whole_word(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return false;
    }
    let haystack = haystack.as_bytes();
    let needle = needle.as_bytes();
    let mut start = 0;
    while start + needle.len() <= haystack.len() {
        let Some(rel) = haystack[start..]
            .windows(needle.len())
            .position(|window| window == needle)
        else {
            break;
        };
        let idx = start + rel;
        let before_ok = idx == 0 || !is_ascii_word_char(haystack[idx - 1]);
        let after = idx + needle.len();
        let after_ok = after == haystack.len() || !is_ascii_word_char(haystack[after]);
        if before_ok && after_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

fn collect_whole_word_paths(root: &Path, dir: &Path, query: &str, out: &mut Vec<String>) {
    let entries = fs::read_dir(dir).unwrap_or_else(|error| {
        panic!("read {}: {error}", dir.display());
    });
    for entry in entries {
        let entry = entry.unwrap_or_else(|error| {
            panic!("read {} entry: {error}", dir.display());
        });
        if entry.file_name() == ".git" {
            continue;
        }
        let path = entry.path();
        let file_type = entry.file_type().unwrap_or_else(|error| {
            panic!("stat {}: {error}", path.display());
        });
        if file_type.is_dir() {
            collect_whole_word_paths(root, &path, query, out);
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let Ok(contents) = fs::read_to_string(&path) else {
            continue;
        };
        if contains_whole_word(&contents, query) {
            out.push(forward_slash_path(
                path.strip_prefix(root)
                    .expect("fixture search file remains under its root"),
            ));
        }
    }
}

pub(crate) async fn setup_project(
    profile: &ProfileRoot,
    project_root: &Path,
) -> (TraceDecay, Arc<DashboardTestRuntimeV1>) {
    write_file(
        &project_root.join("src/lib.rs"),
        "pub fn seed_fixture() -> &'static str { \"dashboard\" }\n",
    );
    let project_id =
        tracedecay_runtime_core::storage::read_repository_identity_marker(project_root)
            .unwrap_or_else(|error| panic!("read dashboard fixture identity: {error}"))
            .and_then(|marker| ProjectId::new(marker.project_id).ok())
            .unwrap_or_else(|| {
                let suffix = project_root
                    .file_name()
                    .and_then(std::ffi::OsStr::to_str)
                    .unwrap_or("project")
                    .replace(|character: char| !character.is_ascii_alphanumeric(), "_");
                ProjectId::new(format!("dashboard_fixture_{suffix}"))
                    .unwrap_or_else(|error| panic!("mint dashboard fixture identity: {error}"))
            });
    let open_options = tracedecay_project::project::TraceDecayOpenOptions::for_profile(profile);
    let runtime = Arc::new(
        DashboardTestRuntimeV1::project(profile, project_root, project_id)
            .await
            .unwrap_or_else(|error| panic!("open dashboard fixture authority: {error}")),
    );
    let graph = runtime
        .initialize_project_graph_for_test(project_root, open_options)
        .await
        .unwrap_or_else(|error| panic!("initialize dashboard fixture graph: {error}"));
    (graph, runtime)
}

pub(crate) async fn open_dashboard_host_runtime(cg: &TraceDecay) -> Arc<DashboardTestRuntimeV1> {
    let project_id = cg
        .store_layout()
        .identity
        .project_id
        .as_deref()
        .and_then(|project_id| ProjectId::new(project_id.to_owned()).ok())
        .unwrap_or_else(|| panic!("dashboard fixture requires an authoritative project id"));
    let project_id_text = project_id.as_str().to_owned();
    let profile = ProfileRoot::new(
        cg.profile_root()
            .unwrap_or_else(|error| panic!("resolve dashboard test profile root: {error}")),
    );
    let runtime = Arc::new(
        DashboardTestRuntimeV1::project(&profile, cg.project_root(), project_id)
            .await
            .unwrap_or_else(|error| panic!("open dashboard host-admission runtime: {error}")),
    );
    runtime
        .upsert_code_project(&project_id_text, cg.project_root(), None, None, None)
        .await
        .unwrap_or_else(|error| panic!("register dashboard fixture project: {error}"));
    runtime
}

pub(crate) struct DashboardAutomaticFactReceipt {
    pub(crate) apply_id: String,
    pub(crate) fact_id: String,
}

fn dashboard_fixture_project_owner(cg: &TraceDecay) -> tracedecay_domain::FactOwnerV1 {
    let raw_project_id = cg
        .store_layout()
        .identity
        .project_id
        .as_deref()
        .unwrap_or_else(|| panic!("dashboard fixture requires an authoritative project id"));
    let project_id = tracedecay_domain::ProjectId::new(raw_project_id.to_owned())
        .unwrap_or_else(|error| panic!("invalid dashboard fixture project id: {error}"));
    tracedecay_domain::FactOwnerV1::Project { project_id }
}

/// Records an automatic fact effect through the canonical receipt authority.
/// No sidecar JSON participates in this fixture.
pub(crate) async fn record_dashboard_automatic_fact(
    cg: &TraceDecay,
    run_id: &str,
    content: &str,
) -> DashboardAutomaticFactReceipt {
    use tracedecay_automation_runtime::automation::AutomationRunControl;
    use tracedecay_automation_runtime::automation::automatic_facts::{
        AdmittedAutomaticFact, AutomaticFactState, record_session_automatic_facts,
    };
    use tracedecay_session_memory::fact_store::DatabaseFactStore;
    use tracedecay_session_memory::memory::MemoryApplication;

    let owner = dashboard_fixture_project_owner(cg);
    let memory = MemoryApplication::new(owner, DatabaseFactStore::new(cg.db()))
        .unwrap_or_else(|error| panic!("initialize outcome memory application: {error}"));
    let request = tracedecay_session_memory::memory::ProjectMemoryFactAddRequest {
        content: content.to_string(),
        category: FactCategoryV1::Project,
        source_label: Some("dashboard-outcome-test".to_string()),
        tags: vec!["automation".to_string(), "outcome".to_string()],
        entities: vec!["TraceDecay".to_string()],
        trust: Some(
            Confidence::new(0.9)
                .unwrap_or_else(|error| panic!("build automatic fact trust: {error}")),
        ),
        metadata: serde_json::json!({"origin": "dashboard-outcome-test"}),
    };
    let run_control = AutomationRunControl::from_interrupted(Arc::new(|| false));
    let batch = record_session_automatic_facts(
        &memory,
        &run_control,
        run_id,
        Some("dashboard-outcome-test"),
        &[AdmittedAutomaticFact {
            add_fact_request: request,
            item: None,
            validation: Some(serde_json::json!({ "fixture": "dashboard-outcome-test" })),
        }],
    )
    .await
    .unwrap_or_else(|error| panic!("record outcome automatic fact receipt: {error}"));
    assert!(
        batch.retry_error.is_none(),
        "outcome automatic fact receipt must not require retry: {:?}",
        batch.retry_error
    );
    let receipt = batch
        .receipts
        .into_iter()
        .next()
        .unwrap_or_else(|| panic!("outcome automatic fact application must return a receipt"));
    assert_eq!(receipt.state, AutomaticFactState::Applied);
    DashboardAutomaticFactReceipt {
        apply_id: receipt.apply_id,
        fact_id: receipt.applied_fact_id.unwrap_or_else(|| {
            panic!("applied outcome automatic fact receipt needs canonical fact identity")
        }),
    }
}

pub(crate) async fn delete_dashboard_automatic_fact(
    cg: &TraceDecay,
    receipt: &DashboardAutomaticFactReceipt,
) {
    use tracedecay_session_memory::fact_store::DatabaseFactStore;
    use tracedecay_session_memory::memory::{MemoryApplication, MemoryOperationContext};

    let owner = dashboard_fixture_project_owner(cg);
    let memory = MemoryApplication::new(owner.clone(), DatabaseFactStore::new(cg.db()))
        .unwrap_or_else(|error| panic!("initialize outcome memory application: {error}"));
    let context = MemoryOperationContext::from_request_id(
        &owner,
        "dashboard-outcome-test-delete",
        &receipt.apply_id,
        None,
    )
    .unwrap_or_else(|error| panic!("derive outcome deletion identity: {error}"));
    let canonical_fact_id = FactId::new(receipt.fact_id.clone())
        .unwrap_or_else(|error| panic!("parse outcome canonical fact identity: {error}"));
    assert!(
        memory
            .remove_canonical_fact(canonical_fact_id, context, &test_fact_write_control(),)
            .await
            .unwrap_or_else(|error| panic!("delete outcome fact: {error:?}"))
            .was_removed()
    );
}

pub(crate) struct DashboardMemoryFixture {
    pub(crate) near_duplicate_fact_id: FactId,
    pub(crate) near_duplicate_last_event_id: FactEventId,
}

pub(crate) async fn seed_dashboard_fact(
    cg: &TraceDecay,
    content: &str,
    category: FactCategoryV1,
    trust: f64,
    tags: &[&str],
    entities: &[&str],
) -> FactId {
    use tracedecay_session_memory::fact_store::DatabaseFactStore;
    use tracedecay_session_memory::memory::{
        MemoryApplication, ProjectMemoryFactAddRequest, ProjectMemoryFactAddRequestOutcome,
    };
    use tracedecay_store::ProjectMemoryFactProjectionV1;

    let owner = dashboard_fixture_project_owner(cg);
    let memory = MemoryApplication::new(owner.clone(), DatabaseFactStore::new(cg.db()))
        .unwrap_or_else(|error| panic!("initialize dashboard memory fixture: {error}"));
    let request = ProjectMemoryFactAddRequest {
        content: content.to_owned(),
        category,
        source_label: Some("dashboard-fixture".to_owned()),
        tags: tags.iter().map(|tag| (*tag).to_owned()).collect(),
        entities: entities.iter().map(|entity| (*entity).to_owned()).collect(),
        trust: Some(
            Confidence::new(trust)
                .unwrap_or_else(|error| panic!("dashboard fixture trust: {error}")),
        ),
        metadata: serde_json::json!({}),
    };
    let actor = ActorId::new("actor.dashboard-fixture".to_owned())
        .unwrap_or_else(|error| panic!("build dashboard fixture actor: {error}"));
    let preflight = memory
        .preflight_project_memory_fact_add(request, Some(actor))
        .unwrap_or_else(|error| panic!("preflight dashboard fact: {error}"));
    let write_control = test_fact_write_control();
    let outcome = memory
        .add_preflighted_project_memory_fact(preflight, &write_control)
        .await
        .unwrap_or_else(|error| panic!("seed dashboard fact: {error}"));
    let ProjectMemoryFactAddRequestOutcome::Applied(outcome) = outcome else {
        panic!("dashboard fixture fact was rejected by the privacy authority: {content}");
    };
    let ProjectMemoryFactProjectionV1::Available(fact) = outcome.fact() else {
        panic!("dashboard fixture fact payload is unavailable: {content}");
    };
    assert_eq!(fact.content(), content);
    fact.fact_id().clone()
}

pub(crate) async fn seed_memory_fixture(cg: &TraceDecay) -> DashboardMemoryFixture {
    // Seed through the canonical application preflight and write authorities
    // so fixture facts use the same sanitization and commit path as production.
    let fixtures = [
        (
            "Cache invalidation policy must be explicit",
            FactCategoryV1::Project,
            0.97,
            vec!["cache", "policy"],
            vec!["CachePolicy"],
        ),
        (
            "Cache invalidation policy must stay explicit",
            FactCategoryV1::Project,
            0.95,
            vec!["cache", "policy"],
            vec!["CachePolicy"],
        ),
        (
            LONG_FACT_CONTENT,
            FactCategoryV1::Tool,
            0.71,
            vec!["lcm", "ux"],
            vec!["LCMTab", "SimilarityView"],
        ),
    ];
    let mut fact_ids = Vec::with_capacity(fixtures.len());
    for (content, category, trust, tags, entities) in fixtures {
        fact_ids.push(seed_dashboard_fact(cg, content, category, trust, &tags, &entities).await);
    }
    let tool_fact_id = fact_ids[2].clone();
    for (action, note) in [
        (
            tracedecay_store::ProjectMemoryFactFeedbackActionV1::Helpful,
            Some("confirmed durable".to_string()),
        ),
        (
            tracedecay_store::ProjectMemoryFactFeedbackActionV1::Unhelpful,
            None,
        ),
    ] {
        use tracedecay_session_memory::fact_store::DatabaseFactStore;
        use tracedecay_session_memory::memory::{MemoryApplication, MemoryOperationContext};
        use tracedecay_store::{ProjectMemoryFactFeedbackCommandV1, ProjectMemoryFactIdV1};

        let owner = dashboard_fixture_project_owner(cg);
        let memory = MemoryApplication::new(owner.clone(), DatabaseFactStore::new(cg.db()))
            .unwrap_or_else(|error| panic!("initialize dashboard feedback fixture: {error}"));
        let context = MemoryOperationContext::from_logical_effect(
            &owner,
            "dashboard-fixture-feedback",
            &serde_json::json!({
                "fact_id": tool_fact_id.as_str(),
                "action": format!("{action:?}"),
            }),
            None,
        )
        .unwrap_or_else(|error| panic!("derive dashboard feedback identity: {error}"));
        memory
            .record_project_memory_fact_feedback(
                ProjectMemoryFactFeedbackCommandV1::new(
                    ProjectMemoryFactIdV1::new(owner, tool_fact_id.clone())
                        .unwrap_or_else(|error| panic!("dashboard feedback target: {error}")),
                    context.operation_id().clone(),
                    None,
                    action,
                    None,
                    Some("dashboard-test".to_owned()),
                    note,
                )
                .unwrap_or_else(|error| panic!("dashboard feedback command: {error}")),
                &test_fact_write_control(),
            )
            .await
            .unwrap_or_else(|error| panic!("seed dashboard feedback: {error:?}"));
    }
    use tracedecay_session_memory::fact_store::DatabaseFactStore;
    use tracedecay_session_memory::memory::MemoryApplication;
    use tracedecay_store::{FactReadControl, ProjectMemoryFactIdV1, ProjectMemoryFactProjectionV1};
    let near_duplicate_fact_id = fact_ids[1].clone();
    let owner = dashboard_fixture_project_owner(cg);
    let memory = MemoryApplication::new(owner.clone(), DatabaseFactStore::new(cg.db()))
        .unwrap_or_else(|error| panic!("initialize dashboard memory fixture: {error}"));
    let projection = memory
        .get_project_memory_fact(
            ProjectMemoryFactIdV1::new(owner, near_duplicate_fact_id.clone())
                .unwrap_or_else(|error| panic!("dashboard fixture target: {error}")),
            &FactReadControl::new(Arc::new(|| false)),
        )
        .await
        .unwrap_or_else(|error| panic!("read dashboard fixture target: {error}"))
        .unwrap_or_else(|| panic!("dashboard fixture target disappeared"));
    let ProjectMemoryFactProjectionV1::Available(projection) = projection else {
        panic!("dashboard fixture target payload unavailable");
    };
    DashboardMemoryFixture {
        near_duplicate_fact_id,
        near_duplicate_last_event_id: projection.last_event_id().clone(),
    }
}

/// Resolve a seeded fact through the served dashboard instead of coupling
/// tests to legacy numeric IDs or storage rows.
pub(crate) fn fixture_fact_id(
    agent: &ureq::Agent,
    fixture: &DashboardFixture,
    content_prefix: &str,
) -> FactId {
    let (status, overview) = get_json(
        agent,
        &format!("{}/api/plugins/holographic?limit=100", fixture.base_url),
    );
    assert_eq!(status, 200, "dashboard fixture overview must succeed");
    overview["payload"]["holographic"]["facts"]
        .as_array()
        .and_then(|facts| {
            facts.iter().find_map(|fact| {
                fact.get("content")
                    .and_then(Value::as_str)
                    .filter(|content| content.starts_with(content_prefix))
                    .and_then(|_| fact.get("fact_id").and_then(Value::as_str))
                    .and_then(|fact_id| FactId::new(fact_id.to_owned()).ok())
            })
        })
        .unwrap_or_else(|| panic!("seeded dashboard fact not found for prefix: {content_prefix}"))
}

pub(crate) async fn seed_lcm_fixture(runtime: &DashboardTestRuntimeV1, project_path: &Path) {
    let session = SessionRecord {
        provider: "cursor".to_string(),
        session_id: "sess-dashboard-1".to_string(),
        // Production registers project sessions under the registered project
        // identity; the canonical observation projection reconciles its
        // session row against this one, so a divergent ad-hoc key would be
        // an output collision, not a merge.
        project_key: runtime.project_id().as_str().to_string(),
        project_path: project_path.display().to_string(),
        title: Some("Dashboard fixture session".to_string()),
        started_at: Some(1_700_001_000),
        ended_at: None,
        transcript_path: None,
        metadata_json: None,
        parent_session_id: None,
        is_subagent: false,
        agent_id: None,
        parent_tool_use_id: None,
    };
    if !runtime
        .upsert_session_for_test(HostAdmissionScope::Project, &session)
        .await
        .unwrap_or_else(|error| panic!("failed to upsert session fixture: {error}"))
    {
        panic!("failed to upsert session fixture");
    }

    let messages = [
        SessionMessageRecord {
            provider: "cursor".to_string(),
            message_id: "msg-1".to_string(),
            session_id: "sess-dashboard-1".to_string(),
            role: "user".to_string(),
            timestamp: Some(1_700_001_010),
            ordinal: 1,
            text: "Need a vector projection for memory similarity.".to_string(),
            kind: Some("chat".to_string()),
            model: Some("gpt".to_string()),
            tool_names: None,
            source_path: None,
            source_offset: None,
            metadata_json: None,
        },
        SessionMessageRecord {
            provider: "cursor".to_string(),
            message_id: "msg-2".to_string(),
            session_id: "sess-dashboard-1".to_string(),
            role: "assistant".to_string(),
            timestamp: Some(1_700_001_020),
            ordinal: 2,
            text: "Similarity pair detected for cache policy facts.".to_string(),
            kind: Some("chat".to_string()),
            model: Some("gpt".to_string()),
            tool_names: Some("tracedecay_search".to_string()),
            source_path: None,
            source_offset: None,
            metadata_json: None,
        },
        SessionMessageRecord {
            provider: "cursor".to_string(),
            message_id: "msg-3".to_string(),
            session_id: "sess-dashboard-1".to_string(),
            role: "assistant".to_string(),
            timestamp: Some(1_700_001_030),
            ordinal: 3,
            text: "LCM tab should render non-empty overview cards.".to_string(),
            kind: Some("chat".to_string()),
            model: Some("gpt".to_string()),
            tool_names: Some("tracedecay_lcm_status".to_string()),
            source_path: None,
            source_offset: None,
            metadata_json: None,
        },
    ];

    for message in messages {
        // Production ingest persists every message as a canonical durable
        // observation whose projection is the sole writer of its
        // `lcm_raw_messages` row. A second raw write of the same message would
        // make that projection an output collision with no temporal output,
        // and the session-temporal refresh discovers sessions only from
        // output-producing observation effects.
        runtime
            .seed_session_message_observations_for_test(&[
                tracedecay::dashboard::observation_seed::DashboardSessionMessageSeedV1 {
                    project_id: runtime.project_id().as_str(),
                    provider: &message.provider,
                    session_id: &message.session_id,
                    message_id: &message.message_id,
                    role: &message.role,
                    content: &message.text,
                    model: message.model.as_deref(),
                    timestamp: message.timestamp.unwrap_or_else(|| {
                        panic!("fixture message {} has no timestamp", message.message_id)
                    }),
                    ordinal: u64::try_from(message.ordinal).unwrap_or_else(|_| {
                        panic!(
                            "fixture message {} has a negative ordinal",
                            message.message_id
                        )
                    }),
                },
            ])
            .await
            .unwrap_or_else(|error| {
                panic!(
                    "failed to seed canonical observation for {}: {error}",
                    message.message_id
                )
            });
    }
    let msg_1 = match runtime
        .lcm_raw_store_id_for_test(HostAdmissionScope::Project, "cursor", "msg-1")
        .await
        .unwrap_or_else(|error| panic!("load seeded message msg-1: {error}"))
    {
        Some(store_id) => store_id,
        None => panic!("missing seeded message msg-1"),
    };
    let msg_2 = match runtime
        .lcm_raw_store_id_for_test(HostAdmissionScope::Project, "cursor", "msg-2")
        .await
        .unwrap_or_else(|error| panic!("load seeded message msg-2: {error}"))
    {
        Some(store_id) => store_id,
        None => panic!("missing seeded message msg-2"),
    };

    let draft = LcmSummaryNodeDraft {
        provider: "cursor".to_string(),
        conversation_id: "conv-dashboard".to_string(),
        session_id: "sess-dashboard-1".to_string(),
        depth: 1,
        summary_text: "Vector projection summary for cache policy similarities.".to_string(),
        source_refs: vec![
            LcmSourceRef::RawMessage { store_id: msg_1 },
            LcmSourceRef::RawMessage { store_id: msg_2 },
        ],
        source_token_count: 180,
        summary_token_count: 72,
        source_time_start: Some(1_700_001_010),
        source_time_end: Some(1_700_001_030),
        expand_hint: Some("Use summary detail drawer".to_string()),
        metadata_json: Some(
            "{\"category\":\"analysis\",\"tags\":[\"vector\"],\"entities\":[\"cache\"]}"
                .to_string(),
        ),
    };
    if let Err(err) = runtime
        .lcm_insert_summary_node_for_test(HostAdmissionScope::Project, draft)
        .await
    {
        panic!("failed to insert summary node fixture: {err}");
    }
    // Materialize AFTER every seeded write (messages and the summary node):
    // the frozen temporal generation serves reads, so anything published
    // after materialization would be invisible to generation-bound reads.
    runtime
        .materialize_session_temporal_refresh_for_test("sess-dashboard-1")
        .await
        .unwrap_or_else(|error| {
            panic!("failed to materialize LCM fixture session refresh: {error}")
        });
}

pub(crate) fn post_json(agent: &ureq::Agent, url: &str) -> (u16, Value) {
    let response = crate::common::http_call_with_retry(&format!("POST {url}"), || {
        agent.post(url).send_empty()
    });
    response_to_json(response)
}

pub(crate) fn post_json_body(agent: &ureq::Agent, url: &str, body: &Value) -> (u16, Value) {
    let response = crate::common::http_call_with_retry(&format!("POST {url} (with body)"), || {
        agent.post(url).send_json(body)
    });
    response_to_json(response)
}

pub(crate) fn post_explorer_stream(
    agent: &ureq::Agent,
    url: &str,
    body: &Value,
) -> (u16, Vec<Value>) {
    let mut response = crate::common::http_call_with_retry(&format!("POST {url} (stream)"), || {
        agent.post(url).send_json(body)
    });
    let status = response.status().as_u16();
    let text = response
        .body_mut()
        .read_to_string()
        .expect("explorer stream body");
    let frames = text
        .lines()
        .filter_map(|line| line.strip_prefix("data: "))
        .map(|data| serde_json::from_str(data).expect("explorer event JSON"))
        .collect();
    (status, frames)
}

/// Binds `codex_bin` as the project's configured `codex` summarizer through
/// the dashboard's application configuration routes: the automation backend
/// spawns only the executable `lcm.summarizer_executables.v1` names.
pub(crate) fn configure_codex_summarizer(
    server: &DashboardServer,
    agent: &ureq::Agent,
    base_url: &str,
    project_id: &str,
    codex_bin: &Path,
) {
    trace_dashboard_requests();
    let key = tracedecay_domain::configuration::LCM_SUMMARIZER_EXECUTABLES_SETTING_KEY;
    let configuration_url = format!("{base_url}/api/application/configuration");
    let endpoint = base_url.rsplit('@').next().expect("dashboard address");
    let request = |operation, body: &Value| {
        tracing::trace_span!(
            target: "dashboard_test_configuration",
            "dashboard.test.summarizer_configuration",
            operation,
            endpoint,
        )
        .in_scope(|| {
            post_configuration_json(
                agent,
                &format!("{configuration_url}/{operation}"),
                body,
                server.runtime_id,
            )
        })
    };
    let (status, current) = request("configuration_get", &serde_json::json!({ "key": key }));
    assert_eq!(status, 200, "configuration read failed: {current}");
    let expected_revision = current
        .pointer("/value/outcome/value/payload/revision_id")
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("configuration revision: {current}"))
        .to_owned();
    let (status, receipt) = request(
        "configuration_set",
        &serde_json::json!({
            "layer": {"kind": "project", "project_id": project_id},
            "key": key,
            "value": {
                "kind": "lcm_summarizer_executables",
                "value": {
                    "codex": {"state": "configured", "canonical_path": codex_bin},
                },
            },
            "expected_revision": expected_revision,
            "idempotency_key": "configuration.idempotency.dashboard-codex-summarizer",
        }),
    );
    assert_eq!(status, 200, "codex summarizer binding failed: {receipt}");
    assert_eq!(
        receipt["value"]["outcome"]["outcome"], "effect",
        "codex summarizer binding must commit: {receipt}"
    );
}

pub(crate) fn patch_json_body(agent: &ureq::Agent, url: &str, body: &Value) -> (u16, Value) {
    let response = crate::common::http_call_with_retry(&format!("PATCH {url} (with body)"), || {
        agent.patch(url).send_json(body)
    });
    response_to_json(response)
}

pub(crate) fn delete_json(agent: &ureq::Agent, url: &str) -> (u16, Value) {
    let response =
        crate::common::http_call_with_retry(&format!("DELETE {url}"), || agent.delete(url).call());
    response_to_json(response)
}

pub(crate) struct FakeCodexAppServer {
    pub(crate) _temp: TempDir,
    pub(crate) bin: PathBuf,
}

impl FakeCodexAppServer {
    pub(crate) fn new_memory_curator(fact_id: FactId, last_event_id: FactEventId) -> Self {
        let server = Self::new_memory_curator_held(fact_id, last_event_id);
        server.release_turn();
        server
    }

    /// A curator backend whose answer waits for the test's explicit release.
    pub(crate) fn new_memory_curator_held(fact_id: FactId, last_event_id: FactEventId) -> Self {
        let temp = tempdir_or_panic();
        let script_path = temp.path().join("codex.py");
        let bin = fake_codex_bin(temp.path());
        let script = r#"#!/usr/bin/env python3
import json
import os
import sys
import time

if len(sys.argv) != 2 or sys.argv[1] != "app-server":
    sys.exit(42)
if os.environ.get("TRACEDECAY_CODEX_SUMMARY_CHILD") != "1":
    sys.exit(43)
fact_id = __FACT_ID__
last_event_id = __LAST_EVENT_ID__

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"id": msg.get("id"), "result": {}}), flush=True)
    elif method == "thread/start":
        print(json.dumps({
            "id": msg.get("id"),
            "result": {"thread": {"id": "thread-dashboard", "model": "dashboard-fake-model"}}
        }), flush=True)
    elif method == "turn/start":
        with open(__TURN_STARTED__, "w") as started:
            started.write("started")
        while not os.path.exists(__TURN_RELEASE__):
            if not os.path.isdir(os.path.dirname(__TURN_RELEASE__)):
                sys.exit(44)
            time.sleep(0.01)
        payload = {
            "ops": [{
                "op": "normalize_tags",
                "target": {
                    "fact_id": fact_id,
                    "expected_last_event_id": last_event_id,
                },
                "tags": ["cache", "curated", "policy"],
                "evidence_facts": [{
                    "fact_id": fact_id,
                    "expected_last_event_id": last_event_id,
                }],
                "confidence": 0.98
            }]
        }
        print(json.dumps({
            "method": "item/agentMessage/delta",
            "params": {"delta": json.dumps(payload), "model": "dashboard-fake-model"}
        }), flush=True)
        print(json.dumps({"method": "turn/completed"}), flush=True)
        break
"#
        .replace(
            "__FACT_ID__",
            &serde_json::to_string(fact_id.as_str())
                .unwrap_or_else(|error| panic!("encode fake curator fact id: {error}")),
        )
        .replace(
            "__LAST_EVENT_ID__",
            &serde_json::to_string(last_event_id.as_str())
                .unwrap_or_else(|error| panic!("encode fake curator event id: {error}")),
        )
        .replace(
            "__TURN_STARTED__",
            &serde_json::to_string(&temp.path().join("turn-started")).unwrap(),
        )
        .replace(
            "__TURN_RELEASE__",
            &serde_json::to_string(&temp.path().join("turn-release")).unwrap(),
        );
        write_file(&script_path, &script);
        install_fake_codex_launcher(&script_path, &bin);
        Self { _temp: temp, bin }
    }

    pub(crate) fn wait_for_turn(&self) {
        crate::common::poll_until(
            Instant::now() + Duration::from_secs(60),
            Duration::from_millis(25),
            || {
                self._temp
                    .path()
                    .join("turn-started")
                    .try_exists()
                    .expect("read curator turn marker")
                    .then_some(())
            },
            || "curator did not reach its held turn".to_owned(),
        );
    }

    pub(crate) fn release_turn(&self) {
        write_file(&self._temp.path().join("turn-release"), "release");
    }
}

pub(crate) async fn start_dashboard_fixture(seed_lcm: bool) -> DashboardFixture {
    start_dashboard_fixture_with_options(seed_lcm, true, false).await
}

pub(crate) async fn start_dashboard_seeded_lcm_fixture() -> DashboardFixture {
    start_dashboard_fixture_with_options(true, false, false).await
}

pub(crate) async fn start_dashboard_fixture_without_memory() -> DashboardFixture {
    start_dashboard_fixture_with_options(false, false, false).await
}

pub(crate) async fn start_dashboard_configuration_fixture() -> DashboardFixture {
    start_dashboard_fixture_with_options(false, false, true).await
}

/// Starts a dashboard fixture with a fake `DashboardDeliveryReadPortV1` and
/// code-index freshness reader mounted, proving the admitted-PR HTTP path
/// (`GET /api/delivery/inbox`) joins the provider read with an indexed head
/// end-to-end rather than only through the application unit tests.
pub(crate) async fn start_dashboard_fixture_with_delivery_authority(
    delivery_authority: FakeDeliveryAuthority,
) -> DashboardFixture {
    start_dashboard_fixture_with_options_and_delivery(
        false,
        false,
        false,
        Some(delivery_authority),
        None,
        None,
    )
    .await
}

/// Starts a session-read fixture composed the way the
/// daemon composes a dashboard whose project is still opening: its session
/// authorities mount once `project_open` publishes them.
pub(crate) async fn start_dashboard_fixture_while_opening(
    project_open: ProjectOpenPublication,
    seed_lcm: bool,
) -> DashboardFixture {
    start_dashboard_fixture_with_options_and_delivery(
        seed_lcm,
        false,
        false,
        None,
        None,
        Some(project_open),
    )
    .await
}

/// Starts a session-read fixture whose Loom git-correlation read goes through
/// `git_correlation_authority` instead of the registered graph adapter.
pub(crate) async fn start_dashboard_fixture_with_git_correlation_authority(
    git_correlation_authority: Arc<dyn tracedecay_dashboard_api::DashboardGitCorrelationReadPortV1>,
) -> DashboardFixture {
    start_dashboard_fixture_with_options_and_delivery(
        false,
        false,
        false,
        None,
        Some(git_correlation_authority),
        None,
    )
    .await
}

async fn start_dashboard_fixture_with_options(
    seed_lcm: bool,
    seed_memory: bool,
    mount_configuration_runtime: bool,
) -> DashboardFixture {
    start_dashboard_fixture_with_options_and_delivery(
        seed_lcm,
        seed_memory,
        mount_configuration_runtime,
        None,
        None,
        None,
    )
    .await
}

async fn start_dashboard_fixture_with_options_and_delivery(
    seed_lcm: bool,
    seed_memory: bool,
    mount_configuration_runtime: bool,
    delivery_authority: Option<FakeDeliveryAuthority>,
    git_correlation_authority: Option<
        Arc<dyn tracedecay_dashboard_api::DashboardGitCorrelationReadPortV1>,
    >,
    project_open: Option<ProjectOpenPublication>,
) -> DashboardFixture {
    let tmp = tempdir_or_panic();
    let tmp_root = canonical_existing_identity(tmp.path())
        .unwrap_or_else(|err| panic!("failed to canonicalize temp root: {err}"));
    let project_root = tmp_root.join("project");
    let profile_root = tmp_root.join("profile").join(".tracedecay");
    let requested_global_db_path = profile_root.join("global.db");
    // Skill lifecycle endpoints re-export managed skills into agent configs
    // under the profile's home; the fixture's own home keeps tests away from
    // the developer's real agent installations.
    let home = tmp_root.join("home");
    std::fs::create_dir_all(&home)
        .unwrap_or_else(|err| panic!("failed to create fixture home: {err}"));
    let profile = ProfileRoot::new(&profile_root)
        .with_home(&home)
        .with_global_db_override(&requested_global_db_path);
    std::fs::create_dir_all(&project_root)
        .unwrap_or_else(|err| panic!("failed to create fixture project root: {err}"));
    // Every fixture pins the same project id in its own profile, as one
    // checkout registered in two profiles does; concurrent fixtures prove
    // that owners sharing a project id never alias.
    let project_id = "dashboard_fixture_project".to_owned();
    if let Err(err) = tracedecay_runtime_core::storage::pin_fixture_repository_identity(
        &project_root,
        &project_id,
    ) {
        panic!("failed to enroll dashboard fixture in profile storage: {err}");
    }

    // Root composition retains the exact graph and registered database
    // authorities for the server lifetime.
    let (cg, host_runtime) = setup_project(&profile, &project_root).await;
    let global_db_path = host_runtime
        .database_path(HostAdmissionScope::Profile)
        .expect("dashboard fixture profile database path")
        .to_path_buf();
    if seed_memory {
        seed_memory_fixture(&cg).await;
    }

    let project_graphs = tracedecay_dashboard_api::DashboardTestProjectGraphsV1::default();
    if seed_lcm {
        seed_lcm_fixture(&host_runtime, &project_root).await;
    }
    let (endpoint, base_url) = dashboard_endpoint().await;
    let server = spawn_dashboard_server_with_runner(
        cg,
        Some((Arc::clone(&host_runtime), project_graphs.clone())),
        mount_configuration_runtime,
        delivery_authority,
        git_correlation_authority,
        project_open,
        endpoint,
    );

    let agent = http_agent();
    wait_for_dashboard(&agent, &base_url).await;

    DashboardFixture {
        _tmp: tmp,
        project_id,
        global_db_path,
        base_url,
        project_root,
        host_runtime,
        project_graphs,
        server,
    }
}

pub(crate) fn git(project: &Path, args: &[&str]) {
    assert!(
        project.is_dir(),
        "git cwd {project:?} should exist before running git {args:?}"
    );
    let git = crate::common::git_program();
    // Retry a transient spawn ENOENT: under heavy parallel test load the
    // initial fork/exec can spuriously fail with "No such file or directory".
    let mut last_err: Option<std::io::Error> = None;
    let mut output = None;
    for attempt in 0..5 {
        match Command::new(&git).args(args).current_dir(project).output() {
            Ok(out) => {
                output = Some(out);
                break;
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound && attempt < 4 => {
                last_err = Some(err);
                thread::sleep(std::time::Duration::from_millis(20 * (attempt + 1)));
            }
            Err(err) => panic!("failed to run git {args:?} (program {git:?}): {err}"),
        }
    }
    let output = output.unwrap_or_else(|| {
        panic!("failed to run git {args:?} (program {git:?}) after retries: {last_err:?}")
    });
    assert!(
        output.status.success(),
        "git {args:?} failed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

pub(crate) fn commit_all(project: &Path, message: &str) {
    git(project, &["add", "."]);
    git(
        project,
        &[
            "-c",
            "user.name=TraceDecay Test",
            "-c",
            "user.email=tracedecay-test@example.com",
            "commit",
            "-m",
            message,
        ],
    );
}

#[test]
fn rg_word_paths_match_identifier_boundaries_and_skip_git() {
    let tmp = tempdir_or_panic();
    let root = tmp.path();
    write_file(&root.join("src/a.rs"), "fn dashboard() {}\n");
    write_file(&root.join("src/b.rs"), "fn dashboards() {}\n");
    write_file(&root.join(".git/config"), "dashboard\n");
    assert_eq!(
        rg_word_paths(root, "dashboard"),
        vec!["src/a.rs".to_owned()]
    );
    assert!(rg_word_paths(root, "connectGateway").is_empty());
}
