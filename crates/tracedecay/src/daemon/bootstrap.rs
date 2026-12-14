//! Foreground daemon bootstrap: `run_foreground` entry points, the Unix
//! accept/serve loop, socket preparation, and client-task draining.

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::path::PathBuf;
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use futures_util::TryFutureExt;

#[cfg(unix)]
use tracedecay_code_index_runtime::{GitWatchMaintenanceWakeV1, git_watch};
use tracedecay_daemon_control::RemoteBrainTlsConfig;
use tracedecay_daemon_identity::authority;
use tracedecay_domain::errors::{Result, TraceDecayError};
use tracedecay_runtime_core::DAEMON_SHUTDOWN_DEADLINE;
use tracedecay_runtime_core::native_runtime::{self, NativeTaskOutcome};

use super::bootstrap_route::prewarm_daemon_bootstrap_catalog;
use super::branch_admin::StoreAdministration;
#[cfg(unix)]
use super::connection_serving::serve_authenticated_socket_client_with_class;
#[cfg(not(unix))]
use super::connection_serving::serve_windows_broker_client_with_class_and_invocation;
#[cfg(not(unix))]
use super::core_admission::{
    DaemonClientAdmission, DaemonClientAdmissionOutcome, DaemonPerClientAdmission,
    MAX_CONCURRENT_DAEMON_CLIENTS, reject_saturated_daemon_client, with_connection_admission,
};
use super::core_handshake::binary_version;
#[cfg(unix)]
use super::engine::DaemonEngine;
use super::hook_v2_replay_consumer;
use super::http_application;
use super::http_application_router::{
    install_http_application_cold_resolver, install_remote_http_application_router,
};
use super::invocation_state::DaemonInvocationState;
use super::legacy_pr_retirement;
use super::maintenance;
#[cfg(not(unix))]
use super::project_open_admission::ProjectOpenGates;
#[cfg(not(unix))]
use super::project_routing::project_open_tasks;
#[cfg(not(unix))]
use super::project_server_lifecycle::{cancel_retained_session_history, shutdown_project_servers};
use super::remote_deletion;
#[cfg(unix)]
use tokio::net::UnixStream;
#[cfg(unix)]
use tracedecay_daemon_protocol::ensure_private_socket_parent;
#[cfg(not(unix))]
use tracedecay_daemon_protocol::{BrokerListener, default_loopback_endpoint};
#[cfg(unix)]
use tracedecay_daemon_service::bounded_stderr_log::BoundedStderrLog;
use tracedecay_daemon_service::shutdown::DAEMON_CLIENT_DRAIN_DEADLINE;
#[cfg(not(unix))]
use tracedecay_daemon_service::shutdown::{DaemonLifecycle, ShutdownStatus};
use tracedecay_runtime_core::logging::log_daemon_event;

/// The shutdown budget handed to the coordinator: the daemon deadline less the
/// slice reserved for writing the terminal shutdown receipts to the daemon log
/// after the coordinator returns.
const DAEMON_SHUTDOWN_COORDINATION_DEADLINE: std::time::Duration =
    DAEMON_SHUTDOWN_DEADLINE.saturating_sub(std::time::Duration::from_millis(100));

/// Exit status (`EX_NOINPUT`) of a daemon whose profile was deleted or
/// replaced under it. It is non-zero so a supervisor that restarts only after
/// a failed exit (launchd with `SuccessfulExit=false`) starts it again on
/// whatever profile is at the path.
pub const PROFILE_LOST_EXIT_CODE: i32 = 66;

/// How a foreground daemon run ended after a clean shutdown.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DaemonRunEnd {
    Stopped,
    /// The profile was deleted or replaced; the process should exit with
    /// [`PROFILE_LOST_EXIT_CODE`].
    ProfileLost,
}

/// How a client connection task ended. The error is rendered because a
/// native task's outcome must be `Clone`.
pub(super) type ClientOutcome = NativeTaskOutcome<std::result::Result<(), String>>;

/// The accepted client connections. Dropping the set aborts every connection
/// still running.
pub(super) type ClientTasks = native_runtime::NativeTaskSet<std::result::Result<(), String>>;

#[tracing::instrument(name = "daemon.bootstrap.catalog_prewarm", level = "trace", skip_all)]
fn prewarm_static_daemon_bootstrap_catalog(bootstrap_started: Instant) {
    log_startup_phase(bootstrap_started, "prewarm_catalog");
    if let Err(error) = prewarm_daemon_bootstrap_catalog() {
        tracing::warn!(
            %error,
            "static MCP bootstrap catalog prewarm failed; tools/list will return a typed error"
        );
    }
    log_startup_phase(bootstrap_started, "catalog_prewarm_finished");
}

fn log_catalog_prewarm_task(result: std::result::Result<(), String>) {
    if let Err(error) = result {
        tracing::warn!(
            %error,
            "static MCP bootstrap catalog prewarm task failed; tools/list will retry lazily"
        );
    }
}

fn log_startup_phase(started: Instant, phase: &str) {
    log_daemon_event(
        "daemon_startup",
        &[
            ("pid", std::process::id().to_string()),
            ("phase", phase.to_owned()),
            ("elapsed_ms", started.elapsed().as_millis().to_string()),
        ],
    );
}

/// How often a startup phase that has not finished reports itself again.
const STARTUP_PROGRESS_INTERVAL: Duration = Duration::from_secs(30);

/// Progress must continue when a synchronous bootstrap step blocks a runtime
/// worker. The reporter exits when the bootstrap drops its only sender.
struct StartupProgress {
    started: Instant,
    phases: Option<mpsc::Sender<(&'static str, Instant)>>,
    reporter: Option<std::thread::JoinHandle<()>>,
}

impl StartupProgress {
    fn start() -> Self {
        Self::with_reporter(STARTUP_PROGRESS_INTERVAL, |fields| {
            log_daemon_event("daemon_startup_progress", fields);
        })
    }

    fn with_reporter(
        interval: Duration,
        report: impl Fn(&[(&str, String)]) + Send + 'static,
    ) -> Self {
        let started = Instant::now();
        let (phases, updates) = mpsc::channel::<(&'static str, Instant)>();
        let reporter = std::thread::Builder::new()
            .name("tracedecay-startup-progress".to_owned())
            .spawn(move || {
                let Ok(mut current) = updates.recv() else {
                    return;
                };
                loop {
                    match updates.recv_timeout(interval) {
                        Ok(next) => {
                            current = next;
                            continue;
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                    }
                    let (phase, phase_started) = current;
                    report(&[
                        ("pid", std::process::id().to_string()),
                        ("phase", phase.to_owned()),
                        (
                            "phase_elapsed_ms",
                            phase_started.elapsed().as_millis().to_string(),
                        ),
                        ("elapsed_ms", started.elapsed().as_millis().to_string()),
                    ]);
                }
            })
            .inspect_err(|error| {
                log_daemon_event(
                    "daemon_startup_progress_unavailable",
                    &[("error", error.to_string())],
                );
            })
            .ok();
        Self {
            started,
            phases: reporter.as_ref().map(|_| phases),
            reporter,
        }
    }

    fn enter(&self, phase: &'static str) {
        if let Some(phases) = &self.phases {
            let _ = phases.send((phase, Instant::now()));
        }
        log_startup_phase(self.started, phase);
    }
}

impl Drop for StartupProgress {
    fn drop(&mut self) {
        drop(self.phases.take());
        if let Some(reporter) = self.reporter.take()
            && reporter.join().is_err()
        {
            log_daemon_event("daemon_startup_progress_failed", &[]);
        }
    }
}

#[cfg(unix)]
pub fn run_foreground(
    profile: tracedecay_runtime_core::config::ProfileRoot,
    socket_path: PathBuf,
    remote_tls: Option<RemoteBrainTlsConfig>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<DaemonRunEnd>> + Send>> {
    Box::pin(tracing::Instrument::instrument(
        run_foreground_unix(profile, socket_path, remote_tls),
        tracing::trace_span!("daemon.bootstrap.run_foreground"),
    ))
}

#[cfg(not(unix))]
pub fn run_foreground(
    profile: tracedecay_runtime_core::config::ProfileRoot,
    socket_path: PathBuf,
    remote_tls: Option<RemoteBrainTlsConfig>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<DaemonRunEnd>> + Send>> {
    Box::pin(tracing::Instrument::instrument(
        run_foreground_loopback(profile, socket_path, remote_tls)
            .map_ok(|()| DaemonRunEnd::Stopped),
        tracing::trace_span!("daemon.bootstrap.run_foreground"),
    ))
}

#[cfg(not(unix))]
async fn run_foreground_loopback(
    profile: tracedecay_runtime_core::config::ProfileRoot,
    _socket_path: PathBuf,
    remote_tls: Option<RemoteBrainTlsConfig>,
) -> Result<()> {
    let startup = StartupProgress::start();
    let bootstrap_started = startup.started;
    startup.enter("acquire_lifecycle_lease");
    let profile_root = profile.data_dir().to_path_buf();
    let catalog_prewarm = native_runtime::spawn_blocking(move || {
        prewarm_static_daemon_bootstrap_catalog(bootstrap_started);
    });
    let requested = default_loopback_endpoint();
    let _lifecycle_lease = {
        let _span = tracing::trace_span!("daemon.bootstrap.lifecycle_lease").entered();
        {
            tracedecay_runtime_core::lifecycle_lease::acquire_shared_for_profile(
                &profile_root,
                "managed daemon database ownership",
            )
        }
    }?;
    startup.enter("acquire_daemon_authority");
    let mut authority =
        authority::DaemonAuthority::acquire(&profile_root, &requested, binary_version()?)?;
    startup.enter("prepare_profile_owners");
    let _database_scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
        &profile_root,
        authority.record().epoch,
        &authority.record().process_run_id,
    )?;
    let store_administration = StoreAdministration::default()
        .with_profile_identity(authority.profile_identity().clone())
        .with_owner_profile(profile.clone());
    let project_open_gates = Arc::new(tokio::sync::Mutex::new(ProjectOpenGates::default()));
    let invocation = DaemonInvocationState::with_progress_producer_incarnation(
        authority.record().epoch,
        profile.home(),
    );
    invocation.configure_github_read_only_credentials(authority.profile_identity());
    store_administration.install_remote_recovery_project_lifecycle()?;
    let deletion_owners = remote_deletion::RemoteDeletionRuntimeOwners {
        administration: store_administration.clone(),
        invocation: invocation.clone(),
        project_open_gates: Arc::clone(&project_open_gates),
    };
    if !Box::pin(prepare_profile(&deletion_owners, catalog_prewarm, &startup)).await? {
        return Ok(());
    }
    startup.enter("bind_daemon_endpoint");
    let listener = bind_loopback_listener(&mut authority, bootstrap_started).await?;
    startup.enter("bind_http_application");
    let (http_application_registry, http_application_service) =
        bind_loopback_http_application(&mut authority, &deletion_owners, remote_tls.as_ref())
            .await?;
    startup.enter("start_runtime_owners");
    let lifecycle = DaemonLifecycle::default();
    let maintenance = spawn_loopback_maintenance(&profile_root, &deletion_owners).await;
    let lateness_canary = spawn_lateness_canary();
    let spooled_hook_opener = hook_v2_replay_consumer::spawn_spooled_hook_opener(
        hook_v2_replay_consumer::PortableSpoolOpenerOwners {
            lifecycle: lifecycle.clone(),
            store_administration: store_administration.clone(),
            project_open_gates: Arc::clone(&project_open_gates),
            invocation: invocation.clone(),
            http_application_registry: http_application_registry.clone(),
        },
        profile.clone(),
    );
    let shutdown_signals = ShutdownSignals::listen()?;
    drop(startup);
    log_daemon_event(
        "daemon_ready",
        &[(
            "bootstrap_elapsed_ms",
            bootstrap_started.elapsed().as_millis().to_string(),
        )],
    );
    let clients = accept_loopback_clients(
        &listener,
        &authority,
        &lifecycle,
        &deletion_owners,
        &http_application_registry,
        shutdown_signals,
    )
    .await;
    lifecycle.begin_draining();
    tracedecay_daemon_service::shutdown::arm_shutdown_exit_bound();
    drop(listener);
    if let Some(opener) = spooled_hook_opener {
        opener.abort();
    }
    if let Some(canary) = lateness_canary {
        canary.abort();
    }
    cancel_retained_session_history(&store_administration).await;
    let shutdown_deadline = Instant::now() + DAEMON_SHUTDOWN_COORDINATION_DEADLINE;
    let endpoint_cleanup = authority.cleanup_owned_endpoint();
    shutdown_loopback_owners(
        lifecycle,
        maintenance,
        deletion_owners,
        http_application_registry,
        http_application_service,
        clients,
        shutdown_deadline,
    )
    .await;
    endpoint_cleanup
}

#[cfg(not(unix))]
async fn spawn_loopback_maintenance(
    profile_root: &std::path::Path,
    owners: &remote_deletion::RemoteDeletionRuntimeOwners,
) -> maintenance::MaintenanceCoordinator {
    let sync_config = tracedecay_configuration::SyncConfig::default();
    maintenance::MaintenanceCoordinator::spawn(
        profile_root.to_path_buf(),
        owners.administration.clone(),
        owners.invocation.code_index_schedulers.clone(),
        sync_config.retention.clone(),
        maintenance::BranchStoreGcCadenceV1 {
            branch_gc_days: sync_config.branch_gc_days,
        },
    )
    .await
}

async fn prepare_profile(
    owners: &remote_deletion::RemoteDeletionRuntimeOwners,
    catalog_prewarm: futures_util::future::BoxFuture<'static, std::result::Result<(), String>>,
    startup: &StartupProgress,
) -> Result<bool> {
    startup.enter("check_remote_account_deletion");
    if let remote_deletion::RemoteDeletionBootMode::DeletionOnly(receipt) =
        remote_deletion::resume_remote_account_deletion_for_boot(owners).await?
    {
        startup.enter("wait_for_catalog_prewarm");
        log_catalog_prewarm_task(catalog_prewarm.await);
        log_daemon_event(
            "remote_account_deletion_resume",
            &[("outcome", format!("{:?}", receipt.status))],
        );
        return Ok(false);
    }
    startup.enter("load_profile_session_worker_plan");
    let (worker_plan, catalog_prewarm) = tokio::join!(
        async {
            let result =
                install_profile_worker_plan(&owners.administration, &owners.invocation).await;
            log_startup_phase(startup.started, "profile_session_worker_plan_finished");
            startup.enter("wait_for_catalog_prewarm");
            result
        },
        catalog_prewarm
    );
    worker_plan?;
    log_catalog_prewarm_task(catalog_prewarm);
    Ok(true)
}

#[cfg(not(unix))]
async fn bind_loopback_listener(
    authority: &mut authority::DaemonAuthority,
    bootstrap_started: Instant,
) -> Result<BrokerListener> {
    let (listener, endpoint) = tracing::Instrument::instrument(
        BrokerListener::bind(authority.endpoint()),
        tracing::trace_span!("daemon.bootstrap.listener_bind"),
    )
    .await?;
    authority.publish_endpoint(&endpoint)?;
    log_daemon_event(
        "daemon_listening",
        &[
            ("endpoint", endpoint.to_string()),
            (
                "elapsed_ms",
                bootstrap_started.elapsed().as_millis().to_string(),
            ),
        ],
    );

    Ok(listener)
}

#[cfg(not(unix))]
async fn bind_loopback_http_application(
    authority: &mut authority::DaemonAuthority,
    owners: &remote_deletion::RemoteDeletionRuntimeOwners,
    remote_tls: Option<&RemoteBrainTlsConfig>,
) -> Result<(
    http_application::DaemonHttpApplicationRegistry,
    http_application::DaemonHttpApplicationService,
)> {
    let http_application_registry = http_application::DaemonHttpApplicationRegistry::default();
    install_http_application_cold_resolver(
        &http_application_registry,
        owners.administration.clone(),
        owners.invocation.clone(),
        Arc::clone(&owners.project_open_gates),
    )?;
    install_remote_http_application_router(
        &http_application_registry,
        &owners.administration,
        &owners.invocation,
    )
    .await?;
    let http_application_service = tracing::Instrument::instrument(
        http_application::DaemonHttpApplicationService::bind_with_remote_tls(
            http_application_registry.clone(),
            authority.auth_token(),
            remote_tls,
        ),
        tracing::trace_span!("daemon.bootstrap.http_bind"),
    )
    .await?;
    authority.publish_http_application_endpoint(http_application_service.endpoint())?;
    if let Some(endpoint) = http_application_service.remote_tls_endpoint() {
        authority.publish_remote_brain_tls_endpoint(endpoint)?;
    }
    log_daemon_event(
        "daemon_http_application_listening",
        &[("endpoint", http_application_service.endpoint().to_string())],
    );
    if let Some(endpoint) = http_application_service.remote_tls_endpoint() {
        log_daemon_event(
            "daemon_remote_brain_tls_listening",
            &[("endpoint", format!("https://{endpoint}/remote/"))],
        );
    }
    Ok((http_application_registry, http_application_service))
}

#[cfg(not(unix))]
async fn accept_loopback_clients(
    listener: &BrokerListener,
    authority: &authority::DaemonAuthority,
    lifecycle: &DaemonLifecycle,
    owners: &remote_deletion::RemoteDeletionRuntimeOwners,
    http_application_registry: &http_application::DaemonHttpApplicationRegistry,
    mut shutdown_signals: ShutdownSignals,
) -> ClientTasks {
    let admission = DaemonClientAdmission::new(MAX_CONCURRENT_DAEMON_CLIENTS);
    let per_client_admission = DaemonPerClientAdmission::default();
    let mut clients = ClientTasks::default();
    loop {
        let stream = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(stream) => stream,
                Err(error) => {
                    log_accept_error_and_backoff(&error).await;
                    continue;
                }
            },
            completed = clients.join_next(), if !clients.is_empty() => {
                if let Some(completed) = completed {
                    log_client_task_result(completed);
                }
                continue;
            },
            () = lifecycle.wait_for_draining() => break,
            () = shutdown_signals.recv() => break,
        };
        let permit = match admission.try_admit() {
            DaemonClientAdmissionOutcome::Admitted(permit) => permit,
            DaemonClientAdmissionOutcome::Saturated(response) => {
                reject_saturated_daemon_client(stream, response).await;
                continue;
            }
        };
        let admission_class = permit.class();
        let auth_token = authority.auth_token().to_string();
        let client_lifecycle = lifecycle.clone();
        let store_administration = owners.administration.clone();
        let project_open_gates = Arc::clone(&owners.project_open_gates);
        let invocation = owners.invocation.clone();
        let http_application_registry = http_application_registry.clone();
        let per_client_admission = per_client_admission.clone();
        let spawned = clients.spawn(
            tracing::Instrument::instrument(
                with_connection_admission(permit, async move {
                    Box::pin(serve_windows_broker_client_with_class_and_invocation(
                        stream,
                        &auth_token,
                        &client_lifecycle,
                        store_administration,
                        project_open_gates,
                        invocation,
                        http_application_registry,
                        per_client_admission,
                        admission_class,
                        #[cfg(test)]
                        None,
                    ))
                    .await
                }),
                tracing::trace_span!("daemon.bootstrap.broker_connection"),
            )
            .map_err(|error| error.to_string()),
        );
        if let Err(error) = spawned {
            log_client_spawn_refusal(error);
        }
    }
    clients
}

#[cfg(not(unix))]
async fn loopback_shutdown_owner_phases(
    maintenance: maintenance::MaintenanceCoordinator,
    store_administration: &StoreAdministration,
    project_open_gates: &tokio::sync::Mutex<ProjectOpenGates>,
    invocation: &DaemonInvocationState,
    http_application_service: http_application::DaemonHttpApplicationService,
) -> Vec<Vec<tracedecay_daemon_service::shutdown::ShutdownOwner>> {
    let maintenance_join = maintenance.clone();
    let project_open = project_open_tasks(project_open_gates).await;
    let session_refresh = Arc::clone(store_administration.session_temporal_refresh_schedulers());
    let replay_join = store_administration.clone();
    let invocation_join = invocation.clone();
    let mut owner_phases = vec![
        vec![
            tracedecay_daemon_service::shutdown::ShutdownOwner::new(
                "maintenance",
                {
                    let maintenance_cancel = maintenance.clone();
                    move || maintenance_cancel.cancel()
                },
                async move {
                    maintenance_join.shutdown().await;
                },
            ),
            tracedecay_daemon_service::shutdown::ShutdownOwner::with_deadline_result(
                "http_application",
                || {},
                move |_| async move { http_application_service.shutdown().await },
            ),
            hosted_dashboard_shutdown_owner(),
            tracedecay_daemon_service::shutdown::ShutdownOwner::with_deadline_status(
                "project_open",
                || {},
                move |_| async move {
                    if project_open.shutdown().await {
                        ShutdownStatus::Clean
                    } else {
                        ShutdownStatus::TimedOut
                    }
                },
            ),
            tracedecay_daemon_service::shutdown::ShutdownOwner::new(
                "session_temporal_refresh",
                {
                    let session_refresh = Arc::clone(&session_refresh);
                    move || session_refresh.cancel_supervisors()
                },
                async move {
                    session_refresh.shutdown().await;
                },
            ),
            tracedecay_daemon_service::shutdown::ShutdownOwner::new(
                "host_admission_replay",
                {
                    let replay_cancel = store_administration.clone();
                    move || replay_cancel.cancel_host_admission_replay()
                },
                async move {
                    replay_join.shutdown_host_admission_replay().await;
                },
            ),
        ],
        // Client setup and in-flight requests may create schedulers, project
        // servers, or provider executions. Sweep the invocation registry only
        // after the producer owners settle, so nothing can admit a provider
        // process after the execution registry is emptied and leave it
        // running past shutdown.
        vec![
            tracedecay_daemon_service::shutdown::ShutdownOwner::with_deadline_status(
                "invocation",
                {
                    let invocation_cancel = invocation.clone();
                    move || invocation_cancel.cancel_admissions()
                },
                move |deadline| async move { invocation_join.shutdown(Some(deadline)).await },
            ),
        ],
    ];
    owner_phases.extend(loopback_store_shutdown_owner_phases(store_administration));
    owner_phases
}

#[cfg(not(unix))]
fn loopback_store_shutdown_owner_phases(
    store_administration: &StoreAdministration,
) -> Vec<Vec<tracedecay_daemon_service::shutdown::ShutdownOwner>> {
    let session_sync_join = store_administration.clone();
    let git_transactions_join = Arc::clone(store_administration.git_index_transaction_services());
    let native_integration_join = Arc::clone(store_administration.native_integration_services());
    vec![
        vec![tracedecay_daemon_service::shutdown::ShutdownOwner::new(
            "session_sync",
            || {},
            async move {
                session_sync_join.shutdown_session_sync().await;
            },
        )],
        vec![
            tracedecay_daemon_service::shutdown::ShutdownOwner::with_deadline_result(
                "git_index_transactions",
                || {},
                move |_| async move {
                    git_transactions_join
                        .shutdown()
                        .await
                        .map(|_| ())
                        .map_err(|error| format!("{error:?}"))
                },
            ),
            tracedecay_daemon_service::shutdown::ShutdownOwner::with_deadline_result(
                "native_integration_transactions",
                || {},
                move |_| async move {
                    native_integration_join
                        .shutdown()
                        .await
                        .map(|_| ())
                        .map_err(|error| format!("{error:?}"))
                },
            ),
        ],
    ]
}

#[cfg(not(unix))]
async fn shutdown_loopback_owners(
    lifecycle: DaemonLifecycle,
    maintenance: maintenance::MaintenanceCoordinator,
    owners: remote_deletion::RemoteDeletionRuntimeOwners,
    http_application_registry: http_application::DaemonHttpApplicationRegistry,
    http_application_service: http_application::DaemonHttpApplicationService,
    clients: ClientTasks,
    shutdown_deadline: Instant,
) {
    let store_administration = owners.administration;
    let project_open_gates = owners.project_open_gates;
    let invocation = owners.invocation;
    let owner_phases = loopback_shutdown_owner_phases(
        maintenance,
        &store_administration,
        project_open_gates.as_ref(),
        &invocation,
        http_application_service,
    )
    .await;
    let memory_graph_reconciliation_join = store_administration.clone();
    let memory_graph_reconciliation =
        tracedecay_daemon_service::shutdown::ShutdownOwner::with_deadline_result(
            "memory_graph_reconciliation",
            || {},
            move |deadline| async move {
                memory_graph_reconciliation_join
                    .close_stores_for_shutdown(deadline)
                    .await
            },
        );
    let server_store_administration = store_administration.clone();
    let shutdown = tracedecay_daemon_service::shutdown::coordinate_daemon_shutdown(
        &lifecycle,
        shutdown_deadline,
        async move {
            tracedecay_daemon_service::shutdown::DaemonShutdownPlan::new(
                owner_phases,
                move |project_server_deadline| async move {
                    shutdown_project_servers(
                        project_server_deadline,
                        &server_store_administration,
                        &http_application_registry,
                    )
                    .await
                },
            )
            .with_clients(client_shutdown_owner(clients))
            .with_terminal_owner_phases(vec![vec![memory_graph_reconciliation]])
        },
    )
    .await;
    log_client_drain_shutdown_receipt(&shutdown);
    log_background_shutdown_receipt(&shutdown.background);
    log_project_server_shutdown_receipt(&shutdown.project_servers);
    log_runtime_hazards();
}

fn log_client_drain_shutdown_receipt(
    receipt: &tracedecay_daemon_service::shutdown::DaemonShutdownReceipt,
) {
    if receipt.in_flight.is_clean() && receipt.clients.is_clean() {
        return;
    }
    log_daemon_event(
        "daemon_shutdown",
        &[
            ("outcome", "client_drain_timeout".to_string()),
            (
                "deadline_secs",
                DAEMON_CLIENT_DRAIN_DEADLINE.as_secs().to_string(),
            ),
            (
                "checkpoint",
                "skipped_active_clients_were_aborted".to_string(),
            ),
        ],
    );
}

fn log_background_shutdown_receipt(receipt: &tracedecay_daemon_service::shutdown::ShutdownReceipt) {
    for lost in &receipt.lost_work {
        log_daemon_event(
            "daemon_shutdown",
            &[
                ("outcome", "background_task_lost_work".to_string()),
                ("owner", lost.owner.to_string()),
                ("detail", lost.work.clone()),
            ],
        );
    }
    for owner in receipt.unfinished() {
        // The receipt keeps each owner's typed status; the log must carry it
        // too, or every unfinished owner reads as the same anonymous hang.
        let detail = receipt
            .owners
            .iter()
            .find(|entry| entry.name == *owner)
            .map_or_else(
                || "unreported".to_owned(),
                |entry| match &entry.status {
                    tracedecay_daemon_service::shutdown::ShutdownStatus::Clean => {
                        "clean".to_owned()
                    }
                    tracedecay_daemon_service::shutdown::ShutdownStatus::Failed(error) => {
                        error.clone()
                    }
                    tracedecay_daemon_service::shutdown::ShutdownStatus::TimedOut => {
                        "timed_out".to_owned()
                    }
                },
            );
        log_daemon_event(
            "daemon_shutdown",
            &[
                ("outcome", "background_task_unfinished".to_string()),
                ("owner", (*owner).to_string()),
                ("detail", detail),
            ],
        );
    }
}

/// The daemon's lifetime count of Tokio-only paths skipped for want of a Tokio
/// runtime, and of writer and reader waits that parked a native thread. Zero
/// is the only healthy value for each. Long native polls are listed by spawn
/// site, and the lateness canary reports timer wakes that ran late.
fn log_runtime_hazards() {
    let long_native_polls = native_runtime::long_native_polls()
        .into_iter()
        .map(|(site, polls)| format!("{site}={polls}"))
        .collect::<Vec<_>>()
        .join(",");
    let lateness = native_runtime::scheduling_lateness();
    log_daemon_event(
        "daemon_runtime_hazards",
        &[
            (
                "tokio_runtime_missing",
                native_runtime::tokio_runtime_missing_total().to_string(),
            ),
            (
                "native_thread_writer_waits",
                native_runtime::native_thread_writer_waits().to_string(),
            ),
            (
                "native_thread_reader_waits",
                tracedecay_rusqlite_runtime::exact_sql::native_thread_reader_waits().to_string(),
            ),
            ("long_native_polls", long_native_polls),
            ("late_timer_wakes", lateness.late_ticks.to_string()),
            (
                "worst_timer_lateness_ms",
                lateness.worst.as_millis().to_string(),
            ),
        ],
    );
}

/// Measures, for the daemon's lifetime, how late native timer wakes run.
fn spawn_lateness_canary() -> Option<native_runtime::NativeTask<()>> {
    native_runtime::spawn_lateness_canary()
        .inspect_err(|error| {
            log_daemon_event(
                "daemon_lateness_canary_unavailable",
                &[("error", error.clone())],
            );
        })
        .ok()
}

fn log_project_server_shutdown_receipt(receipt: &tracedecay_store_runtime::ShutdownTaskReceipt) {
    if receipt.is_clean() {
        return;
    }
    log_daemon_event(
        "daemon_shutdown",
        &[
            ("outcome", "project_server_shutdown_incomplete".to_string()),
            ("failed", receipt.failed_count().to_string()),
            ("timed_out", receipt.timed_out_count().to_string()),
        ],
    );
    for outcome in &receipt.outcomes {
        let status = match outcome.status {
            tracedecay_store_runtime::ShutdownStatus::Clean => continue,
            tracedecay_store_runtime::ShutdownStatus::Failed(_) => "failed",
            tracedecay_store_runtime::ShutdownStatus::TimedOut => "timed_out",
        };
        log_daemon_event(
            "daemon_shutdown",
            &[
                ("outcome", "project_server_task_unfinished".to_string()),
                ("owner", outcome.owner.clone()),
                ("status", status.to_string()),
            ],
        );
    }
}

/// Aborts the accepted client connections and joins them. An aborted client is
/// clean; a client that failed or panicked is reported.
pub(super) fn client_shutdown_owner(
    mut clients: ClientTasks,
) -> tracedecay_daemon_service::shutdown::ShutdownOwner {
    tracedecay_daemon_service::shutdown::ShutdownOwner::with_deadline_result(
        "clients",
        || {},
        move |_| async move {
            clients.abort_all();
            let mut failures = Vec::new();
            while let Some(completed) = clients.join_next().await {
                if let Some(failure) = client_failure(completed) {
                    failures.push(failure);
                }
            }
            if failures.is_empty() {
                Ok(())
            } else {
                Err(failures.join("; "))
            }
        },
    )
}

fn hosted_dashboard_shutdown_owner() -> tracedecay_daemon_service::shutdown::ShutdownOwner {
    tracedecay_daemon_service::shutdown::ShutdownOwner::with_deadline_result(
        "hosted_dashboard",
        || {},
        move |_| async move {
            crate::mcp::tools::handlers::dashboard::shutdown_dashboard()
                .await
                .map_err(|error| error.to_string())
        },
    )
}

#[cfg(unix)]
#[expect(
    clippy::too_many_lines,
    reason = "Foreground Unix bootstrap is one ordered authority-acquire, engine-wire, and serve sequence."
)]
async fn run_foreground_unix(
    profile: tracedecay_runtime_core::config::ProfileRoot,
    socket_path: PathBuf,
    remote_tls: Option<RemoteBrainTlsConfig>,
) -> Result<DaemonRunEnd> {
    let startup = StartupProgress::start();
    let bootstrap_started = startup.started;
    startup.enter("acquire_lifecycle_lease");
    let profile_root = profile.data_dir().to_path_buf();
    let catalog_prewarm = native_runtime::spawn_blocking(move || {
        prewarm_static_daemon_bootstrap_catalog(bootstrap_started);
    });
    let endpoint = tracedecay_daemon_protocol::DaemonEndpoint::Unix(socket_path);
    let _lifecycle = {
        let _span = tracing::trace_span!("daemon.bootstrap.lifecycle_lease").entered();
        {
            tracedecay_runtime_core::lifecycle_lease::acquire_shared_for_profile(
                &profile_root,
                "managed daemon database ownership",
            )
        }
    }?;
    startup.enter("acquire_daemon_authority");
    let mut authority =
        authority::DaemonAuthority::acquire(&profile_root, &endpoint, binary_version()?)?;
    startup.enter("prepare_profile_owners");
    let _database_scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
        &profile_root,
        authority.record().epoch,
        &authority.record().process_run_id,
    )?;
    let http_application_registry = http_application::DaemonHttpApplicationRegistry::default();
    let engine = DaemonEngine::default()
        .with_progress_producer_incarnation(authority.record().epoch, profile.home())
        .with_profile_identity(authority.profile_identity().clone())
        .with_owner_profile(profile.clone())
        .with_http_application_registry(http_application_registry.clone());
    engine
        .store_administration
        .install_remote_recovery_project_lifecycle()?;
    let deletion_owners = remote_deletion::RemoteDeletionRuntimeOwners {
        administration: engine.store_administration.clone(),
        invocation: engine.invocation.clone(),
        project_open_gates: Arc::clone(&engine.project_open_gates),
    };
    if !Box::pin(prepare_profile(&deletion_owners, catalog_prewarm, &startup)).await? {
        return Ok(DaemonRunEnd::Stopped);
    }
    startup.enter("prepare_socket");
    let socket_path = match authority.endpoint() {
        tracedecay_daemon_protocol::DaemonEndpoint::Unix(path) => path.clone(),
        tracedecay_daemon_protocol::DaemonEndpoint::Loopback(_) => {
            return Err(TraceDecayError::Config {
                message: "Unix daemon requires a Unix socket endpoint".to_string(),
            });
        }
    };
    if let Some(parent) = socket_path.parent() {
        match tracedecay_private_fs::create_private_directory(parent) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                tracedecay_private_fs::validate_private_directory(parent).map_err(|error| {
                    TraceDecayError::Config {
                        message: format!(
                            "refusing daemon socket directory '{}': {error}",
                            parent.display()
                        ),
                    }
                })?;
            }
            Err(error) => {
                return Err(TraceDecayError::Config {
                    message: format!(
                        "failed to create private socket directory '{}': {error}",
                        parent.display()
                    ),
                });
            }
        }
    }
    prepare_socket_path(&authority).await?;

    startup.enter("bind_daemon_endpoint");
    let (listener, bound_endpoint) = tracing::Instrument::instrument(
        tracedecay_daemon_protocol::BrokerListener::bind(authority.endpoint()),
        tracing::trace_span!("daemon.bootstrap.listener_bind"),
    )
    .await?;
    authority.publish_endpoint(&bound_endpoint)?;
    set_owner_only_permissions(&socket_path, 0o600)?;
    log_daemon_event(
        "daemon_listening",
        &[
            ("endpoint", bound_endpoint.to_string()),
            (
                "elapsed_ms",
                bootstrap_started.elapsed().as_millis().to_string(),
            ),
        ],
    );
    startup.enter("bind_http_application");
    install_http_application_cold_resolver(
        &http_application_registry,
        engine.store_administration.clone(),
        engine.invocation.clone(),
        Arc::clone(&engine.project_open_gates),
    )?;
    install_remote_http_application_router(
        &http_application_registry,
        &engine.store_administration,
        &engine.invocation,
    )
    .await?;
    let http_application_service = tracing::Instrument::instrument(
        http_application::DaemonHttpApplicationService::bind_with_remote_tls(
            http_application_registry.clone(),
            authority.auth_token(),
            remote_tls.as_ref(),
        ),
        tracing::trace_span!("daemon.bootstrap.http_bind"),
    )
    .await?;
    authority.publish_http_application_endpoint(http_application_service.endpoint())?;
    if let Some(endpoint) = http_application_service.remote_tls_endpoint() {
        authority.publish_remote_brain_tls_endpoint(endpoint)?;
    }
    log_daemon_event(
        "daemon_http_application_listening",
        &[("endpoint", http_application_service.endpoint().to_string())],
    );
    if let Some(endpoint) = http_application_service.remote_tls_endpoint() {
        log_daemon_event(
            "daemon_remote_brain_tls_listening",
            &[("endpoint", format!("https://{endpoint}/remote/"))],
        );
    }
    startup.enter("start_runtime_owners");
    let sync_config = tracedecay_configuration::SyncConfig::default();
    let maintenance = maintenance::MaintenanceCoordinator::spawn(
        profile_root.clone(),
        engine.store_administration.clone(),
        engine.invocation.code_index_schedulers.clone(),
        sync_config.retention.clone(),
        maintenance::BranchStoreGcCadenceV1 {
            branch_gc_days: sync_config.branch_gc_days,
        },
    )
    .await;
    // Install the daemon-wide git-metadata owner. Individual projects provide
    // every watcher setting from the pinned configuration already held by
    // their retained server; bootstrap never supplies activation authority.
    let git_watcher = git_watch::GitWatcher::new_with_canonical_scheduler(
        profile.home().map(Path::to_path_buf),
        GitWatchMaintenanceWakeV1::new({
            let maintenance = maintenance.clone();
            move || maintenance.wake()
        }),
        engine.invocation.code_index_schedulers.clone(),
    );
    if matches!(
        git_watcher.spawn().await,
        git_watch::GitWatcherStart::ShuttingDown
    ) {
        log_daemon_event(
            "git_watch_start_rejected",
            &[("reason", "shutting_down".to_string())],
        );
    }
    // Retire only the exact artifacts recorded by the former automatic PR
    // owner. This one-shot pass performs no discovery and creates no checkouts.
    let legacy_pr_retirement_task = legacy_pr_retirement::spawn_with_administration(
        engine.store_administration.clone(),
        engine.invocation.code_index_schedulers.clone(),
    )
    .inspect_err(|error| {
        log_daemon_event(
            "legacy_pr_retirement",
            &[
                ("action", "start".to_string()),
                ("outcome", "runtime_unavailable".to_string()),
                ("reason", error.clone()),
            ],
        );
    })
    .ok();
    let engine = engine
        .with_git_watcher(git_watcher)
        .with_maintenance_coordinator(maintenance)
        .with_legacy_pr_retirement_task(legacy_pr_retirement_task)
        .await;
    let mut shutdown_signals = ShutdownSignals::listen()?;
    let mut run_end = DaemonRunEnd::Stopped;
    let lateness_canary = spawn_lateness_canary();
    let spooled_hook_opener =
        hook_v2_replay_consumer::spawn_spooled_hook_opener(engine.clone(), profile.clone());
    let admission = crate::daemon::core_admission::DaemonClientAdmission::new(
        crate::daemon::core_admission::MAX_CONCURRENT_DAEMON_CLIENTS,
    );
    let mut client_tasks = ClientTasks::default();
    // launchd appends this daemon's stderr to a plain file with no rotation
    // of its own; the journal (systemd) or a terminal is not a regular file
    // and is left alone. Detection is truthful about what fd 2 is, so a
    // failure to inspect it is reported, not treated as "not a file".
    let stderr_log_rotation = match BoundedStderrLog::detect() {
        Ok(Some(log)) => log.spawn_rotation(),
        Ok(None) => None,
        Err(error) => {
            log_daemon_event(
                "daemon_stderr_log_unbounded",
                &[("error", error.to_string())],
            );
            None
        }
    };
    let profile_watch = super::profile_watch::ProfileIdentityWatch::pin(&profile_root)
        .inspect_err(|error| {
            log_daemon_event("profile_watch_unavailable", &[("error", error.to_string())]);
        })
        .ok();
    let mut profile_lost = std::pin::pin!(async {
        match &profile_watch {
            Some(watch) => watch.profile_lost().await,
            None => std::future::pending::<()>().await,
        }
    });
    drop(startup);
    log_daemon_event(
        "daemon_ready",
        &[(
            "bootstrap_elapsed_ms",
            bootstrap_started.elapsed().as_millis().to_string(),
        )],
    );

    loop {
        let stream = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(stream) => stream,
                Err(error) => {
                    log_accept_error_and_backoff(&error).await;
                    continue;
                }
            },
            completed = client_tasks.join_next(), if !client_tasks.is_empty() => {
                if let Some(completed) = completed {
                    log_client_task_result(completed);
                }
                continue;
            },
            () = shutdown_signals.recv() => break,
            () = &mut profile_lost => {
                log_daemon_event(
                    "daemon_shutdown",
                    &[
                        ("outcome", "profile_lost".to_owned()),
                        ("profile", profile_root.display().to_string()),
                    ],
                );
                run_end = DaemonRunEnd::ProfileLost;
                break;
            },
        };
        let permit = match admission.try_admit() {
            crate::daemon::core_admission::DaemonClientAdmissionOutcome::Admitted(permit) => permit,
            crate::daemon::core_admission::DaemonClientAdmissionOutcome::Saturated(response) => {
                crate::daemon::core_admission::reject_saturated_daemon_client(stream, response)
                    .await;
                continue;
            }
        };
        let admission_class = permit.class();
        let engine = engine.clone();
        let auth_token = authority.auth_token().to_string();
        let client: std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<()>> + Send + 'static>,
        > = Box::pin(serve_authenticated_socket_client_with_class(
            stream,
            engine,
            auth_token,
            admission_class,
        ));
        if let Err(error) = client_tasks.spawn(
            tracing::Instrument::instrument(
                crate::daemon::core_admission::with_connection_admission(permit, client),
                tracing::trace_span!("daemon.bootstrap.socket_connection"),
            )
            .map_err(|error| error.to_string()),
        ) {
            log_client_spawn_refusal(error);
        }
    }
    engine.lifecycle.begin_draining();
    tracedecay_daemon_service::shutdown::arm_shutdown_exit_bound();
    if let Some(opener) = spooled_hook_opener {
        opener.abort();
    }
    if let Some(rotation) = stderr_log_rotation {
        rotation.abort();
    }
    if let Some(canary) = lateness_canary {
        canary.abort();
    }
    // Stop accepting and unlink the socket before draining so clients that
    // connect during shutdown get NotFound/ConnectionRefused (which they retry
    // through the daemon restart-grace connect kernel) instead of a queued
    // connection that will never be served.
    drop(listener);
    let endpoint_cleanup = authority.cleanup_owned_endpoint();
    crate::daemon::project_server_lifecycle::cancel_retained_session_history(
        &engine.store_administration,
    )
    .await;
    let shutdown_deadline = Instant::now() + DAEMON_SHUTDOWN_COORDINATION_DEADLINE;
    // Keep auxiliary process creation blocked until every scheduler and client
    // task is drained or abandoned. A killed app-server call may retry before
    // unwinding, so a shorter guard leaves a shutdown-time respawn race. The
    // coordinator owns every spawned shutdown task and applies one deadline to
    // each of them; awaiting its receipt keeps this fence active until those
    // owners have either joined or reported a typed timeout.
    let _codex_shutdown =
        tracedecay_sessions::runtime::hosts::codex_app_server::begin_codex_app_server_shutdown();
    log_daemon_event(
        "daemon_shutdown",
        &[("socket", socket_path.display().to_string())],
    );
    let shutdown_lifecycle = engine.lifecycle.clone();
    let shutdown_engine = engine.clone();
    let shutdown = tracedecay_daemon_service::shutdown::coordinate_daemon_shutdown(
        &shutdown_lifecycle,
        shutdown_deadline,
        async move {
            let mut owner_phases = shutdown_engine.shutdown_owner_phases().await;
            let memory_graph_reconciliation =
                shutdown_engine.memory_graph_reconciliation_shutdown_owner();
            let http_application_owner =
                tracedecay_daemon_service::shutdown::ShutdownOwner::with_deadline_result(
                    "http_application",
                    || {},
                    move |_| async move { http_application_service.shutdown().await },
                );
            let hosted_dashboard_owner = hosted_dashboard_shutdown_owner();
            match owner_phases.first_mut() {
                Some(producers) => {
                    producers.push(http_application_owner);
                    producers.push(hosted_dashboard_owner);
                }
                None => owner_phases.push(vec![http_application_owner, hosted_dashboard_owner]),
            }
            let server_engine = shutdown_engine.clone();
            tracedecay_daemon_service::shutdown::DaemonShutdownPlan::new(
                owner_phases,
                move |project_server_deadline| async move {
                    server_engine
                        .shutdown_servers(project_server_deadline)
                        .await
                },
            )
            .with_clients(client_shutdown_owner(client_tasks))
            .with_terminal_owner_phases(vec![vec![memory_graph_reconciliation]])
        },
    )
    .await;
    log_client_drain_shutdown_receipt(&shutdown);
    log_background_shutdown_receipt(&shutdown.background);
    log_project_server_shutdown_receipt(&shutdown.project_servers);
    log_runtime_hazards();
    endpoint_cleanup.map(|()| run_end)
}

/// Install the daemon-wide worker authority from the profile's exact
/// `ProfileSessions` configuration before publishing a transport endpoint,
/// then mount the process resources session preparation meters against: the
/// daemon's resident-memory authority and the background CPU authority the
/// worker plan just installed. Account-deletion-only boots return before this
/// point and never start projectless capture work.
#[tracing::instrument(name = "daemon.bootstrap.worker_plan", level = "trace", skip_all)]
async fn install_profile_worker_plan(
    store_administration: &StoreAdministration,
    invocation: &DaemonInvocationState,
) -> Result<()> {
    let profile_id = store_administration
        .profile_identity()?
        .profile_id()
        .clone();
    let database = match store_administration
        .registered_profile_session_database()
        .await
    {
        Ok(database) => database,
        // A reset-required profile store is served as that typed state, not a
        // dead daemon. Its persisted worker selection is unreadable, so the
        // plan runs on the selection a reset profile initializes to until the
        // operator resets it.
        Err(error) if error.is_store_reset_required() => {
            log_daemon_event(
                "profile_worker_plan_reset_required",
                &[
                    ("selection", "automatic".to_owned()),
                    ("error", error.to_string()),
                ],
            );
            invocation.install_worker_selection(
                store_administration,
                tracedecay_domain::configuration::CodeIndexWorkerSelectionV1::default(),
            )?;
            return Ok(());
        }
        Err(error) => return Err(error),
    };
    invocation
        .install_profile_worker_plan(store_administration, database, &profile_id)
        .await?;
    Ok(())
}

/// How long the accept loop pauses after a non-connection accept failure so a
/// persistently failing listener degrades loudly instead of spinning a core.
const DAEMON_ACCEPT_ERROR_BACKOFF: std::time::Duration = std::time::Duration::from_millis(250);

/// One failed accept must never end the daemon. `accept(2)` legitimately
/// fails for per-connection reasons, a client that resets before accept
/// surfaces `ECONNABORTED` on macOS/BSD, and reachability probes connect and
/// drop immediately, and for transient resource pressure (`EMFILE`).
/// Returning the error exited the whole daemon, which a service supervisor
/// then restarts: one aborted connection became a daemon flap.
async fn log_accept_error_and_backoff(error: &TraceDecayError) {
    log_daemon_event(
        "daemon_accept",
        &[
            ("outcome", "error".to_string()),
            ("error", error.to_string()),
        ],
    );
    let connection_scoped = matches!(
        error,
        TraceDecayError::Io(io_error) if matches!(
            io_error.kind(),
            std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::Interrupted
        )
    );
    if !connection_scoped
        && let Err(error) =
            native_runtime::sleep_until(Instant::now() + DAEMON_ACCEPT_ERROR_BACKOFF).await
    {
        tracing::warn!(%error, "daemon accept backoff timer unavailable");
    }
}

/// Registered once before the accept loop. A signal delivered between polls
/// remains pending for the next receive; repeated deliveries may coalesce.
#[cfg(unix)]
struct ShutdownSignals(Vec<tokio::signal::unix::Signal>);

#[cfg(unix)]
impl ShutdownSignals {
    fn listen() -> std::io::Result<Self> {
        [
            tokio::signal::unix::SignalKind::interrupt(),
            tokio::signal::unix::SignalKind::terminate(),
            tokio::signal::unix::SignalKind::quit(),
            tokio::signal::unix::SignalKind::hangup(),
        ]
        .into_iter()
        .map(tokio::signal::unix::signal)
        .collect::<std::io::Result<_>>()
        .map(Self)
    }

    async fn recv(&mut self) {
        futures_util::future::select_all(self.0.iter_mut().map(|signal| Box::pin(signal.recv())))
            .await;
    }
}

#[cfg(windows)]
struct ShutdownSignals {
    interrupt: tokio::signal::windows::CtrlC,
    terminate: tokio::signal::windows::CtrlBreak,
    close: tokio::signal::windows::CtrlClose,
    shutdown: tokio::signal::windows::CtrlShutdown,
}

#[cfg(windows)]
impl ShutdownSignals {
    fn listen() -> std::io::Result<Self> {
        Ok(Self {
            interrupt: tokio::signal::windows::ctrl_c()?,
            terminate: tokio::signal::windows::ctrl_break()?,
            close: tokio::signal::windows::ctrl_close()?,
            shutdown: tokio::signal::windows::ctrl_shutdown()?,
        })
    }

    async fn recv(&mut self) {
        tokio::select! {
            _ = self.interrupt.recv() => {}
            _ = self.terminate.recv() => {}
            _ = self.close.recv() => {}
            _ = self.shutdown.recv() => {}
        }
    }
}

/// A client that failed or panicked; an aborted client is clean.
fn client_failure(completed: ClientOutcome) -> Option<String> {
    match completed {
        NativeTaskOutcome::Completed(Ok(())) | NativeTaskOutcome::Cancelled => None,
        NativeTaskOutcome::Completed(Err(error)) => Some(error),
        NativeTaskOutcome::Panicked(panic) => Some(panic.to_string()),
    }
}

fn log_client_task_result(completed: ClientOutcome) {
    if let Some(error) = client_failure(completed) {
        log_daemon_event(
            "daemon_client",
            &[("outcome", "error".to_string()), ("error", error)],
        );
    }
}

/// The native runtime refused the connection's task, so the accepted stream
/// is closed unserved.
fn log_client_spawn_refusal(error: String) {
    log_daemon_event(
        "daemon_client",
        &[
            ("outcome", "runtime_unavailable".to_string()),
            ("error", error),
        ],
    );
}

#[cfg(unix)]
pub(super) fn set_owner_only_permissions(path: &Path, mode: u32) -> Result<()> {
    let permissions = std::fs::Permissions::from_mode(mode);
    std::fs::set_permissions(path, permissions).map_err(|e| TraceDecayError::Config {
        message: format!(
            "failed to restrict permissions on '{}': {e}",
            path.display()
        ),
    })
}

#[cfg(unix)]
fn remove_stale_socket(socket_path: &Path) -> Result<()> {
    match std::fs::remove_file(socket_path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(TraceDecayError::Config {
            message: format!(
                "failed to remove stale daemon socket '{}': {error}",
                socket_path.display()
            ),
        }),
    }
}

#[cfg(unix)]
#[tracing::instrument(name = "daemon.bootstrap.prepare_socket", level = "trace", skip_all)]
async fn prepare_socket_path(authority: &authority::DaemonAuthority) -> Result<()> {
    authority.ensure_current()?;
    let socket_path = match authority.endpoint() {
        tracedecay_daemon_protocol::DaemonEndpoint::Unix(path) => path,
        tracedecay_daemon_protocol::DaemonEndpoint::Loopback(_) => {
            return Err(TraceDecayError::Config {
                message: "Unix daemon requires a Unix socket endpoint".to_string(),
            });
        }
    };
    ensure_private_socket_parent(socket_path)?;
    match UnixStream::connect(socket_path).await {
        Ok(_) => Err(TraceDecayError::Config {
            message: format!(
                "daemon socket '{}' is already in use",
                socket_path.display()
            ),
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => remove_stale_socket(socket_path),
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use super::*;

    #[test]
    fn a_long_startup_phase_keeps_reporting_until_startup_ends() {
        use std::sync::mpsc;
        use std::time::Duration;

        let (send, reports) = mpsc::channel();
        let startup =
            super::StartupProgress::with_reporter(Duration::from_millis(10), move |fields| {
                let report = fields
                    .iter()
                    .map(|(name, value)| ((*name).to_owned(), value.clone()))
                    .collect::<std::collections::HashMap<_, _>>();
                send.send(report).unwrap();
            });
        startup.enter("load_profile_session_worker_plan");
        let mut previous = 0;
        for _ in 0..2 {
            let report = reports
                .recv_timeout(Duration::from_secs(10))
                .expect("progress");
            assert_eq!(report["phase"], "load_profile_session_worker_plan");
            assert_eq!(report["pid"], std::process::id().to_string());
            let phase_elapsed = report["phase_elapsed_ms"].parse::<u128>().unwrap();
            let elapsed = report["elapsed_ms"].parse::<u128>().unwrap();
            assert!(
                previous < phase_elapsed && phase_elapsed <= elapsed,
                "{report:?}"
            );
            previous = phase_elapsed;
        }
        drop(startup);
        while reports.try_recv().is_ok() {}
        assert_eq!(reports.try_recv(), Err(mpsc::TryRecvError::Disconnected));
    }

    #[cfg(unix)]
    #[test]
    fn foreground_bootstrap_future_is_heap_bounded() {
        let future = run_foreground(
            tracedecay_runtime_core::config::ProfileRoot::new("/tmp/unused-tracedecay-profile"),
            PathBuf::from("/tmp/unused-tracedecay.sock"),
            None,
        );

        assert_eq!(
            std::mem::size_of_val(&future),
            std::mem::size_of::<
                std::pin::Pin<Box<dyn std::future::Future<Output = Result<DaemonRunEnd>> + Send>>,
            >(),
        );
    }

    /// The signal lands after registration but before anything awaits `recv`,
    /// as it does when the accept loop is between `select!` polls.
    #[cfg(any(target_os = "macos", all(target_os = "linux", target_env = "gnu")))]
    #[test]
    fn a_shutdown_signal_delivered_between_polls_is_not_lost() {
        let mut signals = native_runtime::block_on(async { ShutdownSignals::listen() })
            .expect("process runtime")
            .expect("shutdown signal streams");
        // SAFETY: `raise` only sends SIGHUP to this thread, and the streams
        // above installed its handler, so the process keeps running.
        assert_eq!(unsafe { libc::raise(libc::SIGHUP) }, 0, "raise SIGHUP");

        let received = native_runtime::block_on(native_runtime::timeout(
            std::time::Duration::from_secs(10),
            signals.recv(),
        ))
        .expect("native runtime");

        assert_eq!(
            received,
            Ok(()),
            "a signal delivered while nothing awaited recv must still stop the daemon"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn insecure_socket_parent_rejection_preserves_stale_socket() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().expect("temporary fixture root");
        let profile_root = root.path().join("profile");
        std::fs::create_dir_all(&profile_root).expect("profile root");
        std::fs::set_permissions(&profile_root, std::fs::Permissions::from_mode(0o700))
            .expect("private profile root");
        let socket_parent = root.path().join("public");
        std::fs::create_dir_all(&socket_parent).expect("socket parent");
        std::fs::set_permissions(&socket_parent, std::fs::Permissions::from_mode(0o755))
            .expect("public socket parent");
        let socket = socket_parent.join("daemon.sock");
        // Bound but never listening: a dropped listener stays connectable while
        // a sibling test's forked child still holds the inherited descriptor.
        socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)
            .expect("stale socket")
            .bind(&socket2::SockAddr::unix(&socket).expect("stale socket address"))
            .expect("bind stale socket");

        let endpoint = tracedecay_daemon_protocol::DaemonEndpoint::Unix(socket.clone());
        let authority = authority::DaemonAuthority::acquire(&profile_root, &endpoint, "test")
            .expect("daemon authority");
        let error = prepare_socket_path(&authority)
            .await
            .expect_err("public socket parent must be rejected before stale cleanup");

        assert!(matches!(error, TraceDecayError::Config { .. }), "{error}");
        assert!(error.to_string().contains("private directory"), "{error}");
        assert!(socket.exists(), "rejection must preserve the stale socket");
    }
}
