//! Handler for the `tracedecay_dashboard` MCP tool.
//!
//! Starts (or stops) a project dashboard HTTP server as a managed background
//! tokio task inside the running daemon process. One daemon process can serve
//! several distinct enrolled projects, so dashboards are tracked per
//! canonicalized project root: idempotent per project (returns the existing
//! URL if already running for that project's root), and a second project
//! binds its own listener rather than silently reusing the first project's
//! server. Supports optional `stop` action to shut down the calling project's
//! previously-started instance.

mod code_reads;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tracedecay_api::{DASHBOARD_PACKAGE_NAME, DashboardAssets, static_dashboard_router};
use tracedecay_contracts::retrieval::{
    DashboardActionV1, DashboardBoundV1, DashboardResultV1, DashboardSurfaceRequestV1,
};
use tracedecay_contracts::{
    ApplicationProblem, ApplicationProblemEnvelope, RequestId, SafeDiagnostic,
};
use tracedecay_domain::ProjectId;
use tracedecay_domain::configuration::{
    CodeIndexWorkerSelectionV1, ConfigurationIdempotencyKey, ConfigurationRevisionId, UserProfileId,
};
use tracedecay_global_db::configuration::contracts::types::DirectConfigurationMutation;
use tracedecay_tool_catalog::ApplicationSurfaceOperation;

use tokio::sync::watch;
use tracedecay_daemon_service::{ProjectRuntimePublicationStateV1, ProjectRuntimeRegistryV1};
use tracedecay_domain::errors::{Result, TraceDecayError};
use tracedecay_global_db::RegisteredGlobalDbLeaseV1;
use tracedecay_project::project::TraceDecay;
use tracedecay_runtime_core::native_runtime::{self, NativeTask, NativeTaskOutcome};

use tracedecay_mcp::handlers::dashboard_lcm::DashboardLcmReadAdapter;

use code_reads::DashboardCodeReadAdapter;
use tracedecay_dashboard_api::{
    AutomationSchedulerReconciler, DEFAULT_PORT, DashboardApplicationRouters,
    DashboardApplicationRuntime, DashboardAutomationWriter,
    DashboardCodeIndexWorkerConfigurationV1, DashboardCodeIndexWorkerSettingsCommitFuture,
    DashboardCodeIndexWorkerSettingsCommitV1, DashboardCodeIndexWorkerSettingsErrorV1,
    DashboardCodeIndexWorkerSettingsFuture, DashboardConfigurationApplyError,
    DashboardConfigurationApplyFuture, DashboardDaemonReadUnavailableV1,
    DashboardHttpRequestControlV1, DashboardProfileCodeIndexWorkerSettingsPort,
    DashboardScopeSetReadFuture, DashboardSessionAuthoritiesV1, DashboardSessionMountV1,
    DashboardSessionResolutionV1, DashboardStateCompositionV1, bind_dashboard,
    build_state_with_automation_reconciler, router, serve_loopback, validate_dashboard_host,
};

#[derive(Clone)]
struct DashboardProfileCodeIndexWorkerSettingsAdapter {
    database: RegisteredGlobalDbLeaseV1,
    profile_id: UserProfileId,
    project_root: PathBuf,
    registrar: tracedecay_daemon_service::DaemonConfigurationRuntimeRegistrar,
}

impl DashboardProfileCodeIndexWorkerSettingsAdapter {
    fn new(
        database: RegisteredGlobalDbLeaseV1,
        profile_id: UserProfileId,
        project_root: PathBuf,
        service: &tracedecay_daemon_service::DaemonInvocationService,
    ) -> Self {
        Self {
            database,
            profile_id,
            project_root,
            registrar: tracedecay_daemon_service::DaemonConfigurationRuntimeRegistrar::new(service),
        }
    }
}

pub(crate) fn compose_dashboard_profile_code_index_worker_settings(
    database: RegisteredGlobalDbLeaseV1,
    profile_id: UserProfileId,
    project_root: PathBuf,
    service: &tracedecay_daemon_service::DaemonInvocationService,
) -> Arc<dyn DashboardProfileCodeIndexWorkerSettingsPort> {
    Arc::new(DashboardProfileCodeIndexWorkerSettingsAdapter::new(
        database,
        profile_id,
        project_root,
        service,
    ))
}

impl DashboardProfileCodeIndexWorkerSettingsPort
    for DashboardProfileCodeIndexWorkerSettingsAdapter
{
    fn read(&self) -> DashboardCodeIndexWorkerSettingsFuture<'_> {
        let database = self.database.clone();
        let profile_id = self.profile_id.clone();
        Box::pin(async move {
            tracedecay_project::config::read_or_initialize_profile_code_index_worker_configuration(
                database,
                &profile_id,
            )
            .await
            .map(dashboard_code_index_worker_configuration)
            .map_err(|_| DashboardCodeIndexWorkerSettingsErrorV1::Unavailable)
        })
    }

    fn commit(
        &self,
        selection: CodeIndexWorkerSelectionV1,
        expected_revision: ConfigurationRevisionId,
        idempotency_key: ConfigurationIdempotencyKey,
    ) -> DashboardCodeIndexWorkerSettingsCommitFuture<'_> {
        let database = self.database.clone();
        let profile_id = self.profile_id.clone();
        let project_root = self.project_root.clone();
        let registrar = self.registrar.clone();
        Box::pin(async move {
            let request_id = tracedecay_contracts::request_identity::mint_global_request_id(
                tracedecay_contracts::request_identity::GlobalRequestSurface::DashboardSettings,
            )
            .map_err(|_| DashboardCodeIndexWorkerSettingsErrorV1::Unavailable)?;
            let committed = registrar
                .commit_profile_code_index_worker_selection(
                    &project_root,
                    database.clone(),
                    &profile_id,
                    request_id.as_str(),
                    selection,
                    expected_revision.clone(),
                    idempotency_key,
                )
                .await;
            match committed {
                Ok(committed) => Ok(DashboardCodeIndexWorkerSettingsCommitV1 {
                    current: dashboard_code_index_worker_configuration(committed.current),
                }),
                Err(_) => {
                    let current =
                        tracedecay_project::config::read_or_initialize_profile_code_index_worker_configuration(
                            database,
                            &profile_id,
                        )
                        .await
                        .map_err(|_| DashboardCodeIndexWorkerSettingsErrorV1::Unavailable)?;
                    if current.revision_id != expected_revision {
                        Err(DashboardCodeIndexWorkerSettingsErrorV1::RevisionConflict {
                            actual_revision_id: current.revision_id.as_str().to_owned(),
                        })
                    } else {
                        Err(DashboardCodeIndexWorkerSettingsErrorV1::Unavailable)
                    }
                }
            }
        })
    }
}

fn dashboard_code_index_worker_configuration(
    configuration: tracedecay_global_db::configuration::ProfileCodeIndexWorkerConfigurationV1,
) -> DashboardCodeIndexWorkerConfigurationV1 {
    DashboardCodeIndexWorkerConfigurationV1 {
        configuration_snapshot_id: configuration.snapshot_id.as_str().to_owned(),
        configuration_revision_id: configuration.revision_id.as_str().to_owned(),
        code_index_workers: configuration.selection,
    }
}

struct DashboardInvocationExecutorAdapter {
    executor: Arc<dyn tracedecay_daemon_protocol::DaemonInvocationExecutor>,
    operation_events: tracedecay_application::operation_stream::OperationEventAuthority,
    configuration_batch_contract: tracedecay_contracts::ResultContractRef,
    user_profile_id: Option<UserProfileId>,
    daemon_profile: Option<tracedecay_runtime_core::config::ProfileRoot>,
}

impl DashboardInvocationExecutorAdapter {
    fn new(
        executor: Arc<dyn tracedecay_daemon_protocol::DaemonInvocationExecutor>,
        operation_events: tracedecay_application::operation_stream::OperationEventAuthority,
        user_profile_id: Option<UserProfileId>,
        daemon_profile: Option<tracedecay_runtime_core::config::ProfileRoot>,
    ) -> Result<Self> {
        let operation =
            tracedecay_contracts::configuration_surface_operation("configuration_batch")
                .map_err(|error| TraceDecayError::Config {
                    message: format!(
                        "dashboard configuration batch application contract is invalid: {error}"
                    ),
                })?
                .ok_or_else(|| TraceDecayError::Config {
                    message:
                        "dashboard configuration batch application operation is not registered"
                            .to_owned(),
                })?;
        Ok(Self {
            executor,
            operation_events,
            configuration_batch_contract: operation.result_contract().clone(),
            user_profile_id,
            daemon_profile,
        })
    }
}

impl DashboardApplicationRuntime for DashboardInvocationExecutorAdapter {
    fn user_profile_id(&self) -> Option<&UserProfileId> {
        self.user_profile_id.as_ref()
    }

    fn for_project_root(
        &self,
        project_root: &std::path::Path,
    ) -> std::result::Result<Arc<dyn DashboardApplicationRuntime>, String> {
        let profile = self
            .daemon_profile
            .as_ref()
            .ok_or_else(|| "dashboard application runtime has no daemon profile".to_owned())?;
        let handshake = crate::daemon::handshake_for_current_client(
            profile,
            Some(project_root.to_path_buf()),
            None,
            false,
            false,
        )
        .map_err(|error| error.to_string())?;
        let executor: Arc<dyn tracedecay_daemon_protocol::DaemonInvocationExecutor> = Arc::new(
            crate::daemon::invocation_client_for_current(profile, handshake)
                .map_err(|error| error.to_string())?,
        );
        Self::new(
            executor,
            self.operation_events.clone(),
            self.user_profile_id.clone(),
            self.daemon_profile.clone(),
        )
        .map(|runtime| Arc::new(runtime) as Arc<dyn DashboardApplicationRuntime>)
        .map_err(|error| error.to_string())
    }

    fn routers(
        &self,
        active_project_id: ProjectId,
    ) -> std::result::Result<DashboardApplicationRouters, String> {
        let http =
            tracedecay_daemon_service::application_surface::assemble_http_application_router(
                Arc::clone(&self.executor),
                self.operation_events.clone(),
                active_project_id,
            )
            .map_err(|error| error.to_string())?;
        let configuration =
            tracedecay_daemon_service::application_surface::dashboard_configuration_application_router_with_executor(
                Arc::clone(&self.executor),
            )
            .map_err(|error| error.to_string())?;
        let feedback =
            tracedecay_daemon_service::application_surface::dashboard_feedback_application_router_with_executor(
                Arc::clone(&self.executor),
            )
            .map_err(|error| error.to_string())?;
        Ok(DashboardApplicationRouters {
            http,
            configuration,
            feedback,
        })
    }

    fn apply_configuration_batch(
        &self,
        request_id: RequestId,
        mutations: Vec<DirectConfigurationMutation>,
        expected_revision: ConfigurationRevisionId,
        idempotency_key: ConfigurationIdempotencyKey,
    ) -> DashboardConfigurationApplyFuture<'_> {
        let executor = Arc::clone(&self.executor);
        let configuration_batch_contract = self.configuration_batch_contract.clone();
        let mut direct_mutations = Vec::new();
        for mutation in mutations {
            append_direct_configuration_mutations(mutation, &mut direct_mutations);
        }
        Box::pin(async move {
            let error_request_id = request_id.clone();
            match tracedecay_daemon_service::application_surface::resolve_dashboard_application_surface(
                ApplicationSurfaceOperation::ConfigurationBatch,
                request_id,
                tracedecay_daemon_protocol::ApplicationSurfaceRequest::Configuration(
                    tracedecay_contracts::ConfigurationWireRequestV1::Batch(
                        tracedecay_contracts::ConfigurationBatchRequestV1 {
                            mutations: direct_mutations,
                            expected_revision,
                            idempotency_key,
                        },
                    ),
                ),
                tracedecay_daemon_protocol::RequestedOutputFormat::Json,
                Some(executor.as_ref()),
            )
            .await
            {
                Ok(result) => result
                    .result
                    .map(|envelope| envelope.outcome)
                    .map_err(DashboardConfigurationApplyError::ApplicationProblem),
                Err(_) => match dashboard_configuration_unavailable(
                    configuration_batch_contract,
                    error_request_id,
                ) {
                    Ok(problem) => Err(DashboardConfigurationApplyError::ApplicationProblem(
                        problem,
                    )),
                    Err(error) => {
                        Err(DashboardConfigurationApplyError::ApplicationContractViolation(error))
                    }
                },
            }
        })
    }

    fn read_multi_root_scope_set(
        &self,
        control: DashboardHttpRequestControlV1,
        scope_set_id: tracedecay_domain::ScopeSetId,
    ) -> DashboardScopeSetReadFuture<'_> {
        let executor = Arc::clone(&self.executor);
        Box::pin(async move {
            let request = tracedecay_contracts::MultiRootScopeSetReadRequestV1::new(scope_set_id)
                .map_err(|error| DashboardDaemonReadUnavailableV1 {
                detail: error.to_string(),
            })?;
            let invocation =
                tracedecay_daemon_protocol::DaemonInvocationRequest::multi_root_scope_set_read(
                    control.request_id().as_str(),
                    request,
                    control.observed_at(),
                    control.deadline(),
                    control.cancellation().context(),
                );
            let response = executor
                .invoke_controlled(
                    invocation,
                    control.deadline(),
                    control.cancellation().clone(),
                    tracedecay_daemon_protocol::InvocationCancellationPolicy::ReadOnly,
                )
                .await
                .map_err(|error| DashboardDaemonReadUnavailableV1 {
                    detail: format!("the daemon multi-root read transport failed: {error:?}"),
                })?;
            match response.outcome {
                tracedecay_daemon_protocol::DaemonInvocationOutcome::MultiRootScopeSetRead {
                    outcome: tracedecay_contracts::ApplicationOutcome::Evidence(packet),
                    ..
                } => packet
                    .payload
                    .ok_or_else(|| DashboardDaemonReadUnavailableV1 {
                        detail: "the daemon multi-root read returned no evidence payload"
                            .to_owned(),
                    }),
                tracedecay_daemon_protocol::DaemonInvocationOutcome::ApplicationProblem {
                    problem,
                } => Err(DashboardDaemonReadUnavailableV1 {
                    detail: format!(
                        "the daemon rejected the multi-root read: {}",
                        problem.safe_message()
                    ),
                }),
                tracedecay_daemon_protocol::DaemonInvocationOutcome::Problem { problem } => {
                    Err(DashboardDaemonReadUnavailableV1 {
                        detail: format!("the daemon refused the multi-root read: {problem:?}"),
                    })
                }
                _ => Err(DashboardDaemonReadUnavailableV1 {
                    detail: "the daemon multi-root read answered with a foreign outcome".to_owned(),
                }),
            }
        })
    }

    fn native_integration_status(
        &self,
        control: DashboardHttpRequestControlV1,
        transaction_id: tracedecay_domain::NativeIntegrationTransactionId,
    ) -> tracedecay_dashboard_api::DashboardNativeIntegrationStatusFuture<'_> {
        let executor = Arc::clone(&self.executor);
        Box::pin(async move {
            dashboard_native_integration_status(executor.as_ref(), &control, transaction_id).await
        })
    }
}

/// Resolves one native-integration status read over the catalog-bound
/// dashboard surface, answering the same application result CLI and MCP
/// project.
#[tracing::instrument(
    name = "mcp.dashboard.native_integration.status",
    level = "trace",
    skip_all
)]
pub(crate) async fn dashboard_native_integration_status(
    executor: &dyn tracedecay_daemon_protocol::DaemonInvocationExecutor,
    control: &tracedecay_dashboard_api::DashboardHttpRequestControlV1,
    transaction_id: tracedecay_domain::NativeIntegrationTransactionId,
) -> std::result::Result<
    tracedecay_contracts::NativeIntegrationSurfaceResultV1,
    tracedecay_dashboard_api::DashboardDaemonReadUnavailableV1,
> {
    use tracedecay_dashboard_api::DashboardDaemonReadUnavailableV1;

    let request = tracedecay_daemon_protocol::DaemonInvocationRequest::native_integration(
        control.request_id().as_str(),
        ApplicationSurfaceOperation::NativeIntegrationStatus,
        tracedecay_daemon_service::application_surface::NativeIntegrationSurfaceRequest::Status(
            tracedecay_contracts::NativeIntegrationStatusSurfaceRequest { transaction_id },
        ),
        control.observed_at(),
        control.deadline(),
        control.cancellation().context(),
    );
    let response = executor
        .invoke_controlled(
            request,
            control.deadline(),
            control.cancellation().clone(),
            tracedecay_daemon_protocol::InvocationCancellationPolicy::ReadOnly,
        )
        .await
        .map_err(|error| DashboardDaemonReadUnavailableV1 {
            detail: format!("the dashboard native-integration transport failed: {error:?}"),
        })?;
    let payload = match response.outcome {
        tracedecay_daemon_protocol::DaemonInvocationOutcome::NativeIntegration {
            outcome: tracedecay_contracts::ApplicationOutcome::Evidence(packet),
            ..
        } => packet
            .payload
            .ok_or_else(|| DashboardDaemonReadUnavailableV1 {
                detail: "the native-integration status read returned no evidence payload"
                    .to_owned(),
            })?,
        tracedecay_daemon_protocol::DaemonInvocationOutcome::ApplicationProblem { problem } => {
            return Err(DashboardDaemonReadUnavailableV1 {
                detail: format!(
                    "the daemon rejected the native-integration status read: {}",
                    problem.safe_message()
                ),
            });
        }
        tracedecay_daemon_protocol::DaemonInvocationOutcome::Problem { problem } => {
            return Err(DashboardDaemonReadUnavailableV1 {
                detail: format!(
                    "the daemon refused the native-integration status read: {problem:?}"
                ),
            });
        }
        _ => {
            return Err(DashboardDaemonReadUnavailableV1 {
                detail: "the native-integration status read answered with a foreign outcome"
                    .to_owned(),
            });
        }
    };
    serde_json::from_value(payload).map_err(|_| DashboardDaemonReadUnavailableV1 {
        detail: "the native-integration status payload violated its wire contract".to_owned(),
    })
}

fn append_direct_configuration_mutations(
    mutation: DirectConfigurationMutation,
    direct_mutations: &mut Vec<tracedecay_contracts::ConfigurationDirectMutationRequestV1>,
) {
    match mutation {
        DirectConfigurationMutation::Set { layer, key, value } => {
            direct_mutations.push(
                tracedecay_contracts::ConfigurationDirectMutationRequestV1::Set {
                    layer,
                    key,
                    value,
                },
            );
        }
        DirectConfigurationMutation::Unset { layer, key } => {
            direct_mutations.push(
                tracedecay_contracts::ConfigurationDirectMutationRequestV1::Unset { layer, key },
            );
        }
        DirectConfigurationMutation::Batch { mutations } => {
            for mutation in mutations {
                append_direct_configuration_mutations(mutation, direct_mutations);
            }
        }
    }
}

fn dashboard_configuration_unavailable(
    contract: tracedecay_contracts::ResultContractRef,
    request_id: RequestId,
) -> std::result::Result<ApplicationProblemEnvelope, tracedecay_contracts::ApplicationContractError>
{
    ApplicationProblemEnvelope::new(
        contract,
        request_id,
        ApplicationProblem::unavailable(SafeDiagnostic {
            code: "application.surface.unavailable".to_owned(),
            message: "The dashboard configuration application service is unavailable".to_owned(),
        }),
    )
}

/// Internal handle for a managed dashboard instance.
struct RunningDashboard {
    url: String,
    addr: std::net::SocketAddr,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    task: Arc<NativeTask<()>>,
    completed: Arc<tokio::sync::Semaphore>,
}

impl RunningDashboard {
    fn request_shutdown(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
    }
}

/// Closes [`RunningDashboard::completed`] when the serving task's body is
/// dropped, whether it returned or was cancelled.
///
/// The signal is level triggered on purpose. A `Notify::notify_waiters` only
/// wakes the waiters already registered, and the drop runs strictly before
/// the runtime marks the task finished, so a stop that registered in
/// between observed neither the wake nor `is_finished` and then slept until
/// its deadline. A closed semaphore is observable by every later waiter:
/// `is_closed` reports it synchronously and `acquire` resolves at once.
struct DashboardTaskCompletion(Arc<tokio::sync::Semaphore>);

impl Drop for DashboardTaskCompletion {
    fn drop(&mut self) {
        self.0.close();
    }
}

/// Global manager for the daemon's hosted dashboards, keyed by each
/// project's canonicalized root. One daemon process routes tool calls for
/// several enrolled projects, so a single un-keyed slot here would make a
/// second project's `start` silently answer with the first project's URL
/// (see the module doc comment). Uses `OnceLock` + inner `Mutex` so it can be
/// initialized on first use from async.
static DASHBOARD_MANAGER: std::sync::OnceLock<
    tokio::sync::Mutex<HashMap<PathBuf, RunningDashboard>>,
> = std::sync::OnceLock::new();

/// Tests that start hosted dashboards or assert on the whole process manager
/// share this lock, including the production-composition HTTP journey.
#[cfg(test)]
pub(crate) static DASHBOARD_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn get_manager() -> &'static tokio::sync::Mutex<HashMap<PathBuf, RunningDashboard>> {
    DASHBOARD_MANAGER.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

async fn take_finished_dashboard_for(project_root: &Path) -> Option<RunningDashboard> {
    let mut manager = get_manager().lock().await;
    if manager
        .get(project_root)
        .is_some_and(|dashboard| dashboard.completed.is_closed())
    {
        manager.remove(project_root)
    } else {
        None
    }
}

async fn join_dashboard(
    addr: std::net::SocketAddr,
    task: &NativeTask<()>,
    exceeded_deadline: bool,
) -> Result<()> {
    let url = format!("http://{addr}/");
    match task.wait().await {
        NativeTaskOutcome::Completed(()) if !exceeded_deadline => Ok(()),
        NativeTaskOutcome::Completed(()) => Err(TraceDecayError::Config {
            message: format!("dashboard '{url}' exceeded its shutdown deadline"),
        }),
        NativeTaskOutcome::Cancelled if exceeded_deadline => Err(TraceDecayError::Config {
            message: format!("dashboard '{url}' was aborted after its shutdown deadline"),
        }),
        NativeTaskOutcome::Cancelled => Err(TraceDecayError::Config {
            message: format!("dashboard '{url}' task failed: task was cancelled"),
        }),
        NativeTaskOutcome::Panicked(payload) => Err(TraceDecayError::Config {
            message: format!("dashboard '{url}' task failed: {payload:?}"),
        }),
    }
}

/// Stops one project's dashboard and joins its serving task. Once the
/// deadline expires the task is aborted, but its handle stays retained until
/// the cancellation has actually joined.
pub(crate) async fn shutdown_dashboard_for_until(
    project_root: &Path,
    deadline: std::time::Instant,
) -> Result<()> {
    let (addr, task, completed) = {
        let mut manager = get_manager().lock().await;
        let Some(dashboard) = manager.get_mut(project_root) else {
            return Ok(());
        };
        dashboard.request_shutdown();
        (
            dashboard.addr,
            Arc::clone(&dashboard.task),
            Arc::clone(&dashboard.completed),
        )
    };

    // A concurrent start can reap this completed dashboard and install a
    // replacement while this stop is suspended. Wait, abort, and join only
    // the captured task; the retained Arc also prevents identity reuse.
    let mut exceeded_deadline = false;
    if !completed.is_closed() {
        tokio::select! {
            biased;
            _ = completed.acquire() => {}
            fired = tracedecay_runtime_core::native_runtime::sleep_until(deadline) => {
                // Without a timer the wait could not end at the deadline, so
                // the stop takes the deadline path now.
                if let Err(error) = fired {
                    tracing::warn!(%error, "dashboard stop deadline timer unavailable");
                }
                task.abort();
                exceeded_deadline = true;
                let _ = completed.acquire().await;
            }
        }
    }
    {
        let mut manager = get_manager().lock().await;
        if manager
            .get(project_root)
            .is_some_and(|dashboard| Arc::ptr_eq(&dashboard.task, &task))
        {
            manager.remove(project_root);
        }
    }
    join_dashboard(addr, task.as_ref(), exceeded_deadline).await
}

pub(crate) async fn shutdown_dashboard_for(project_root: &Path) -> Result<()> {
    shutdown_dashboard_for_until(
        project_root,
        std::time::Instant::now() + tracedecay_runtime_core::DAEMON_SHUTDOWN_DEADLINE,
    )
    .await
}

/// Stops every dashboard currently hosted by this daemon process, regardless
/// of which project started it. Used for whole-daemon shutdown; per-project
/// requests (the `tracedecay_dashboard` `stop` action) use
/// [`shutdown_dashboard_for`] instead so one project's stop never takes down
/// another project's dashboard.
pub(crate) async fn shutdown_dashboard_until(deadline: std::time::Instant) -> Result<()> {
    let (project_roots, _abort_unjoined) = {
        let manager = get_manager().lock().await;
        (
            manager.keys().cloned().collect::<Vec<_>>(),
            AbortDashboardsOnDrop(
                manager
                    .values()
                    .map(|dashboard| Arc::clone(&dashboard.task))
                    .collect(),
            ),
        )
    };
    let mut first_error = None;
    for project_root in project_roots {
        if let Err(error) = shutdown_dashboard_for_until(&project_root, deadline).await
            && first_error.is_none()
        {
            first_error = Some(error);
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// Aborts every dashboard task it holds when a whole-daemon stop is dropped
/// before joining them.
struct AbortDashboardsOnDrop(Vec<Arc<NativeTask<()>>>);

impl Drop for AbortDashboardsOnDrop {
    fn drop(&mut self) {
        for task in &self.0 {
            task.abort();
        }
    }
}

pub(crate) async fn shutdown_dashboard() -> Result<()> {
    shutdown_dashboard_until(
        std::time::Instant::now() + tracedecay_runtime_core::DAEMON_SHUTDOWN_DEADLINE,
    )
    .await
}

/// The session authorities a project server admits; `None` for the core
/// server of a project whose session store is not admitted yet.
fn dashboard_session_authorities(
    project_sessions: Option<RegisteredGlobalDbLeaseV1>,
    retrieval: Option<(
        Arc<dyn tracedecay_session_runtime::session_retrieval::SessionApplicationRetrievalPortV1>,
        tracedecay_session_memory::context::ResolvedSessionIdentity,
    )>,
) -> Option<DashboardSessionAuthoritiesV1> {
    let project_sessions = project_sessions?;
    let lcm_read_authority = retrieval
        .and_then(|(retrieval, identity)| DashboardLcmReadAdapter::new(retrieval, identity))
        .map(|adapter| {
            Arc::new(adapter) as Arc<dyn tracedecay_dashboard_api::DashboardLcmReadPortV1>
        });
    // Loom's git sources read the session Git evidence rows of the same
    // registered store.
    let git_correlation_read_authority = Arc::new(
        tracedecay_mcp::handlers::dashboard_git_correlation::DashboardGitCorrelationReadAdapter::new(
            project_sessions.clone(),
        ),
    ) as Arc<dyn tracedecay_dashboard_api::DashboardGitCorrelationReadPortV1>;
    Some(DashboardSessionAuthoritiesV1 {
        project_sessions,
        lcm_read_authority,
        git_correlation_read_authority: Some(git_correlation_read_authority),
    })
}

/// The session authorities of a project whose open is still publishing.
///
/// One task waits on the project's publication and resolves the retained
/// server once; the dashboard reads the result and never re-asks.
fn opening_project_sessions(
    resolver: crate::mcp::server::RetainedProjectServerResolver,
    project_runtimes: ProjectRuntimeRegistryV1,
    project_root: PathBuf,
) -> watch::Receiver<DashboardSessionResolutionV1> {
    let (publication, receiver) = watch::channel(DashboardSessionResolutionV1::Opening);
    let spawned = tracedecay_runtime_core::native_runtime::NativeTask::spawn(async move {
        tokio::select! {
            resolution = project_sessions_once_published(resolver, &project_runtimes, project_root) => {
                publication.send_replace(resolution);
            }
            () = publication.closed() => {}
        }
    });
    match spawned {
        Ok(_detached) => receiver,
        Err(error) => {
            tracing::error!(%error, "dashboard session resolution could not start");
            watch::channel(DashboardSessionResolutionV1::Unavailable).1
        }
    }
}

async fn project_sessions_once_published(
    resolver: crate::mcp::server::RetainedProjectServerResolver,
    project_runtimes: &ProjectRuntimeRegistryV1,
    project_root: PathBuf,
) -> DashboardSessionResolutionV1 {
    loop {
        let (state, mut changed) = project_runtimes.publication_view(&project_root);
        match state {
            Some(ProjectRuntimePublicationStateV1::Warming) => {
                if changed.changed().await.is_err() {
                    return DashboardSessionResolutionV1::Unavailable;
                }
            }
            Some(ProjectRuntimePublicationStateV1::Ready) => break,
            Some(
                ProjectRuntimePublicationStateV1::Failed
                | ProjectRuntimePublicationStateV1::ResetRequired(_),
            )
            | None => return DashboardSessionResolutionV1::Unavailable,
        }
    }
    let request =
        tracedecay_dashboard_api::project_graph::RetainedProjectGraphRequest::for_mounted_root(
            project_root,
        );
    match resolver(request).await {
        Ok(Some(server)) => dashboard_session_authorities(
            server.project_session_db(),
            server.project_session_retrieval(),
        )
        .map_or(
            DashboardSessionResolutionV1::Unavailable,
            DashboardSessionResolutionV1::Ready,
        ),
        Ok(None) | Err(_) => DashboardSessionResolutionV1::Unavailable,
    }
}

#[tracing::instrument(name = "mcp.dashboard.open.total", level = "trace", skip_all)]
#[allow(
    clippy::too_many_arguments,
    reason = "Dashboard mounting composes independently optional provider authorities; their absence must remain explicit"
)]
#[expect(
    clippy::too_many_lines,
    reason = "Dashboard handling is one action match onto the composed dashboard readers."
)]
pub(super) async fn compute_dashboard(
    cg: &TraceDecay,
    request: DashboardSurfaceRequestV1,
    retained_project_server_resolver: Option<crate::mcp::server::RetainedProjectServerResolver>,
    code_graph_read_admission: Option<crate::mcp::server::CodeGraphReadAdmissionPort>,
    code_graph_projection_read_port: Option<crate::mcp::server::CodeGraphProjectionReadPort>,
    registered_project_session_db: Option<RegisteredGlobalDbLeaseV1>,
    registered_profile_session_db: Option<RegisteredGlobalDbLeaseV1>,
    daemon_user_profile_id: Option<UserProfileId>,
    daemon_profile: Option<tracedecay_runtime_core::config::ProfileRoot>,
    session_retrieval: Option<
        Arc<dyn tracedecay_session_runtime::session_retrieval::SessionApplicationRetrievalPortV1>,
    >,
    session_identity: Option<tracedecay_session_memory::context::ResolvedSessionIdentity>,
    registered_savings_db: Option<RegisteredGlobalDbLeaseV1>,
    automation_scheduler_reconciler: Option<AutomationSchedulerReconciler>,
    automation_writer: DashboardAutomationWriter,
    doctor_report_reader: Option<tracedecay_dashboard_api::DoctorReportReader>,
    remote_operational_status: Option<tracedecay_contracts::RemoteOperationalStatusReaderV1>,
    code_index_freshness_reader: Option<
        tracedecay_contracts::code_index_freshness::CodeIndexFreshnessReader,
    >,
    feedback_status_reader: Option<tracedecay_dashboard_api::feedback_api::FeedbackStatusReader>,
    code_diagnostics_broker: Option<
        Arc<tokio::sync::Mutex<tracedecay_lsp::analyzer::broker::DiagnosticBroker>>,
    >,
    application_invocation_executor: Option<
        Arc<dyn tracedecay_daemon_protocol::DaemonInvocationExecutor>,
    >,
    delivery_settlement_authority: Option<
        Arc<tracedecay_application::observability::DeliverySettlementAuthorityV1>,
    >,
    daemon_invocation_service: Option<tracedecay_daemon_service::DaemonInvocationService>,
) -> Result<DashboardResultV1> {
    match request.action.unwrap_or_default() {
        DashboardActionV1::Stop => {
            let project_root =
                cg.project_root()
                    .canonicalize()
                    .map_err(|error| TraceDecayError::Config {
                        message: format!(
                            "dashboard project root '{}' is unavailable: {error}",
                            cg.project_root().display()
                        ),
                    })?;
            let previous_url = {
                let manager = get_manager().lock().await;
                manager
                    .get(&project_root)
                    .map(|dashboard| format!("http://{}/", dashboard.addr))
            };
            let Some(previous_url) = previous_url else {
                return Ok(DashboardResultV1::NotRunning);
            };
            tracing::Instrument::instrument(
                shutdown_dashboard_for(&project_root),
                tracing::trace_span!("mcp.dashboard.open.stop"),
            )
            .await?;
            Ok(DashboardResultV1::Stopped { previous_url })
        }
        DashboardActionV1::Start => {
            // Canonicalized once up front: it is both the manager key (each
            // enrolled project gets its own dashboard slot) and, later, the
            // invariant check against the retained project server's root.
            let requested_root =
                cg.project_root()
                    .canonicalize()
                    .map_err(|error| TraceDecayError::Config {
                        message: format!(
                            "dashboard project root '{}' is unavailable: {error}",
                            cg.project_root().display()
                        ),
                    })?;
            if let Some(finished) = take_finished_dashboard_for(&requested_root).await {
                join_dashboard(finished.addr, finished.task.as_ref(), false).await?;
            }
            let host = request
                .host
                .as_deref()
                .map(validate_dashboard_host)
                .transpose()?
                .unwrap_or("127.0.0.1")
                .to_string();
            let port = request.port.unwrap_or(DEFAULT_PORT);

            let manager = get_manager();
            let mut guard = manager.lock().await;

            if let Some(handle) = guard.get(&requested_root) {
                // The lookup is keyed by this project's own canonicalized
                // root, so the reused server always serves *this* project,
                // only the host/port the caller asked for may differ from
                // what is actually bound. `port == 0` means "any port is
                // fine", so it can never be dishonored.
                let bound = DashboardBoundV1 {
                    url: handle.url.clone(),
                    host: handle.addr.ip().to_string(),
                    port: handle.addr.port(),
                    requested_host: host,
                    requested_port: port,
                    requested_port_honored: port == 0 || port == handle.addr.port(),
                };
                return Ok(if handle.shutdown.is_some() {
                    DashboardResultV1::AlreadyRunning(bound)
                } else {
                    DashboardResultV1::Stopping(bound)
                });
            }

            // Shared construction with the CLI path: resolved LCM/session store
            // selection included. No catch-up ingest spawn here, the host
            // MCP server already swept hookless transcripts at startup.
            let retained_server_resolver =
                retained_project_server_resolver.as_ref().ok_or_else(|| {
                    TraceDecayError::Config {
                        message: "retained dashboard project server resolver is unavailable"
                            .to_string(),
                    }
                })?;
            let retained_server = retained_server_resolver(
                tracedecay_dashboard_api::project_graph::RetainedProjectGraphRequest::for_mounted_root(
                    cg.project_root().to_path_buf(),
                ),
            )
            .await?
            .ok_or_else(|| TraceDecayError::Config {
                message: "retained dashboard project server is unavailable".to_string(),
            })?;
            if let Some(expected_profile_id) = daemon_user_profile_id.as_ref()
                && retained_server
                    .profile_identity()
                    .is_none_or(|identity| identity.profile_id() != expected_profile_id)
            {
                return Err(TraceDecayError::project_route(
                    "project_route_not_authorized",
                    false,
                    "retained dashboard project belongs to another profile",
                ));
            }
            let retained_graph = retained_server.cg_snapshot().await;
            let retained_root = retained_graph
                .project_root()
                .canonicalize()
                .map_err(|error| TraceDecayError::Config {
                    message: format!(
                        "retained dashboard project root '{}' is unavailable: {error}",
                        retained_graph.project_root().display()
                    ),
                })?;
            if retained_root != requested_root {
                return Err(TraceDecayError::project_route(
                    "project_route_unavailable",
                    true,
                    "retained dashboard project server resolved a different root",
                ));
            }
            let product_runtime = tracedecay_project::product_runtime::product_runtime()?;
            let profile_data_dir = daemon_profile
                .as_ref()
                .ok_or_else(|| TraceDecayError::Config {
                    message: "the serving dashboard profile is unavailable".to_owned(),
                })?
                .data_dir()
                .to_path_buf();
            let release_version = product_runtime.release_version();
            let assets = native_runtime::spawn_blocking(move || {
                DashboardAssets::load(&profile_data_dir, release_version).map_err(|error| {
                    let prefix = profile_data_dir.join("dashboard");
                    TraceDecayError::project_route(
                        error.code(),
                        false,
                        format!(
                            "{error}. Install {DASHBOARD_PACKAGE_NAME}@{release_version} from the matching release archive with npm install --offline --ignore-scripts --prefix '{}' ./tracedecay-dashboard.tgz",
                            prefix.to_string_lossy().replace('\'', "'\\''")
                        ),
                    )
                })
            })
            .await
            .map_err(|error| TraceDecayError::Config {
                message: format!("dashboard package loading failed: {error}"),
            })??;
            let retained_cg = Arc::new(tracedecay_project::dashboard::dashboard_project_context(
                &retained_graph,
                daemon_profile.as_ref(),
                retained_server.profile_session_db(),
            )?);
            let dashboard_project_graph_resolver = retained_project_server_resolver
                .clone()
                .zip(daemon_user_profile_id.clone())
                .map(|(resolver, profile_id)| {
                    crate::mcp::server::dashboard_retained_project_graph_resolver(
                        resolver, profile_id,
                    )
                });
            let automation_observation = daemon_invocation_service
                .clone()
                .map(crate::daemon::dashboard_automation::dashboard_automation_observation_port);
            let automation_authority = match (
                daemon_profile
                    .as_ref()
                    .map(|profile| profile.data_dir().to_path_buf()),
                daemon_user_profile_id.clone(),
                retained_project_server_resolver.clone(),
                daemon_invocation_service.clone(),
            ) {
                (
                    Some(profile_root),
                    Some(profile_id),
                    Some(project_graph_resolver),
                    Some(invocation_service),
                ) => Some(
                    crate::daemon::dashboard_automation::compose_dashboard_automation_authority(
                        profile_root,
                        profile_id,
                        project_graph_resolver,
                        Arc::clone(&automation_writer),
                        invocation_service,
                    )?,
                ),
                (None, None, _, None) => None,
                _ => {
                    return Err(TraceDecayError::Config {
                        message: "dashboard automation requires one complete daemon profile and project authority"
                            .to_owned(),
                    });
                }
            };
            let profile_code_index_worker_settings = registered_profile_session_db
                .zip(daemon_user_profile_id.clone())
                .zip(daemon_invocation_service.clone())
                .map(|((database, profile_id), service)| {
                    compose_dashboard_profile_code_index_worker_settings(
                        database,
                        profile_id,
                        retained_cg.store_layout.project_root.clone(),
                        &service,
                    )
                });
            // The profile write resolves its configuration layer through the
            // profile identity the daemon handshake bound, which every
            // daemon-owned server carries. Reading it from the project-session
            // store instead withheld every profile mutation on the core server
            // that answers tool calls before the session authorities mount.
            let application_invocation_executor = application_invocation_executor
                .zip(daemon_invocation_service.as_ref())
                .map(|(executor, service)| {
                    DashboardInvocationExecutorAdapter::new(
                        executor,
                        service.operation_events(),
                        daemon_user_profile_id,
                        daemon_profile.clone(),
                    )
                    .map(|adapter| Arc::new(adapter) as Arc<dyn DashboardApplicationRuntime>)
                })
                .transpose()?;
            // A request answered by the core server of a project that is still
            // opening carries no session store; the full server's publication
            // then mounts it.
            let project_sessions = match (
                dashboard_session_authorities(
                    registered_project_session_db,
                    session_retrieval.zip(session_identity),
                ),
                daemon_invocation_service.as_ref(),
            ) {
                (Some(authorities), _) => DashboardSessionMountV1::Ready(authorities),
                (None, Some(service)) => {
                    DashboardSessionMountV1::Opening(opening_project_sessions(
                        Arc::clone(retained_server_resolver),
                        service.project_runtimes.clone(),
                        requested_root.clone(),
                    ))
                }
                (None, None) => DashboardSessionMountV1::Unavailable,
            };
            let code_read_authority = retained_server
                .admitted_project_scope()
                .zip(retained_server.code_index_search_authority())
                .zip(retained_server.code_index_similar_executor())
                .zip(daemon_invocation_service.clone())
                .map(
                    |(((scope, search_authority), similar_executor), invocation_service)| {
                        Arc::new(DashboardCodeReadAdapter::new(
                            retained_cg.store_layout.project_root.clone(),
                            scope,
                            search_authority,
                            similar_executor,
                            invocation_service,
                        ))
                            as tracedecay_dashboard_api::code_read_api::DashboardCodeReadAuthorityV1
                    },
                );
            let delivery_read_authority = daemon_invocation_service.clone().map(|service| {
                let adapter =
                    tracedecay_mcp::handlers::dashboard_delivery::DashboardDeliveryReadAdapter::new(
                        service,
                    );
                Arc::new(adapter) as Arc<dyn tracedecay_dashboard_api::DashboardDeliveryReadPortV1>
            });
            tracedecay_agent_hosts::hooks::install_hook_readiness_projection()?;
            let state = build_state_with_automation_reconciler(
                retained_cg.clone(),
                DashboardStateCompositionV1 {
                    build_version: product_runtime.build_version(),
                    project_graph_resolver: dashboard_project_graph_resolver,
                    project_route_live: retained_server.project_route_liveness(),
                    code_graph_read_admission,
                    code_graph_projection_read_port,
                    code_read_authority,
                    project_sessions,
                    profile_code_index_worker_settings,
                    delivery_read_authority,
                    registered_savings_db,
                    automation_scheduler_reconciler,
                    scheduler_reset_census_reader: Some({
                        let registry = cg.retained_store_runtime_registry();
                        let project_id = cg.store_layout().identity.project_id.clone();
                        Arc::new(move || registry.reset_required_stores().into_iter().filter(|refusal| {
                            match tracedecay_domain::errors::ResettableStoreV1::from_label(&refusal.store) {
                                Some(tracedecay_domain::errors::ResettableStoreV1::ProjectSessions { project_id: target }
                                | tracedecay_domain::errors::ResettableStoreV1::ProjectHookAdmissions { project_id: target }) => project_id.as_deref() == Some(target.as_str()),
                                _ => true,
                            }
                        }).collect())
                    }),
                    automation_authority,
                    automation_observation,
                    automation_writer,
                    doctor_report_reader,
                    remote_operational_status_reader: remote_operational_status,
                    code_index_freshness_reader,
                    feedback_status_reader,
                    code_diagnostics_broker,
                    application_invocation_executor,
                    delivery_settlement_authority,
                },
            )
            .await?;

            let app = router(retained_cg.as_ref(), state, static_dashboard_router(assets)).await?;
            let (listener, addr) = bind_dashboard(&host, port).await?;
            let access = tracedecay_dashboard_api::DashboardAccessToken::mint()?;
            let url = access.launch_url(addr);
            let app = tracedecay_dashboard_api::with_dashboard_http_admission(app, addr, access);

            let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
            let completed = Arc::new(tokio::sync::Semaphore::new(0));
            let task_completion = DashboardTaskCompletion(Arc::clone(&completed));
            let task = NativeTask::spawn(async move {
                let _completion = task_completion;
                serve_loopback(listener, app, async move {
                    let _ = shutdown_rx.await;
                })
                .await;
            })
            .map_err(|error| TraceDecayError::Config {
                message: format!("the hosted dashboard could not start: {error}"),
            })?;

            guard.insert(
                requested_root,
                RunningDashboard {
                    url: url.clone(),
                    addr,
                    shutdown: Some(shutdown_tx),
                    task: Arc::new(task),
                    completed,
                },
            );

            Ok(DashboardResultV1::Started {
                url,
                host,
                port: addr.port(),
            })
        }
    }
}

#[cfg(test)]
mod tests;
