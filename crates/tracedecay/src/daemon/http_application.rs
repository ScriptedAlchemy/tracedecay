//! Daemon-owned loopback HTTP lifecycle for canonical application routers.
//!
//! This is intentionally independent of the optional dashboard server. The
//! outer service owns only local transport admission and project routing;
//! every mounted inner router remains the canonical application adapter.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::net::{Ipv4Addr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::RwLock as SyncRwLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::{Json, Path, Request, State};
use axum::http::header::{AUTHORIZATION, ORIGIN};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use constant_time_eq::constant_time_eq;
use serde::Deserialize;
use tokio::sync::{Mutex, Semaphore, oneshot};
use tokio::task::JoinHandle;
use tower::ServiceExt;
use tracedecay_application::http_agent::http_agent;
use tracedecay_contracts::remote::auth::RemoteEnrollmentAdmissionEvidenceV1;
use tracedecay_contracts::remote::capture::RemoteWriterAuthorityV1;
use tracedecay_contracts::remote::query::RemoteQueryPolicyRecordV1;
use tracedecay_contracts::remote::replay::RemoteReplayPolicyEvidenceV1;
use tracedecay_contracts::remote::status::RemoteOperationalStatusReadV1;
use tracedecay_contracts::{
    APPLICATION_REQUEST_ID_HEADER, ApplicationProblem, RequestId, RetryDirective, SafeDiagnostic,
};
use tracedecay_daemon_control::RemoteBrainTlsConfig;
use tracedecay_daemon_service::logging::unavailable_error;
use tracedecay_daemon_service::remote_http_transport::RemoteBrainTlsListener;
#[cfg(test)]
use tracedecay_daemon_service::remote_http_transport::{
    RemoteBrainTlsDeadlines, RemoteBrainTlsEgressObserver, RemoteBrainTlsEgressSnapshot,
    RemoteBrainTlsIngressSnapshot,
};
use tracedecay_dashboard_api::serve_loopback;
use tracedecay_domain::{BrainNodeId, EnrollmentGrantV1, ProjectId};
use tracedecay_runtime_core::native_runtime::{self, TimeoutError};
use tracedecay_rusqlite_runtime::remote::RemoteWriterPublicationErrorV1;
use tracedecay_store_runtime::RemoteNodeOperatorErrorV1;

use tracedecay_contracts::request_identity::{GlobalRequestSurface, mint_global_request_id};
use tracedecay_domain::errors::{Result, TraceDecayError};

const MAX_HTTP_APPLICATION_PROJECT_ROUTERS: usize = 8;
const MAX_HTTP_APPLICATION_COLD_RESOLUTIONS: usize = 8;
const HTTP_APPLICATION_COLD_RESOLUTION_DEADLINE: Duration = Duration::from_secs(5);

type ProjectRouterResolverFuture =
    Pin<Box<dyn Future<Output = Result<Option<Router>>> + Send + 'static>>;
type ProjectRouterResolver =
    Arc<dyn Fn(ProjectId) -> ProjectRouterResolverFuture + Send + Sync + 'static>;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProjectRouterResolutionError {
    Saturated,
    TimedOut,
    Unavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProjectRouterProblem {
    NotFoundOrNotAuthorized,
    Saturated,
    TimedOut,
    Unavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OuterApplicationRequestIdError {
    DuplicateHeader,
    InvalidHeader,
    DisallowedOperation,
}

#[derive(Default)]
struct ProjectRouterCache {
    routers: HashMap<String, Router>,
    least_recently_used: VecDeque<String>,
}

impl ProjectRouterCache {
    fn get(&mut self, project_id: &str) -> Option<Router> {
        let router = self.routers.get(project_id).cloned()?;
        self.touch(project_id);
        Some(router)
    }

    fn insert(&mut self, project_id: String, router: Router) {
        if !self.routers.contains_key(&project_id)
            && self.routers.len() >= MAX_HTTP_APPLICATION_PROJECT_ROUTERS
            && let Some(evicted) = self.least_recently_used.pop_front()
        {
            self.routers.remove(&evicted);
        }
        self.routers.insert(project_id.clone(), router);
        self.touch(&project_id);
    }

    fn touch(&mut self, project_id: &str) {
        self.least_recently_used
            .retain(|candidate| candidate != project_id);
        self.least_recently_used.push_back(project_id.to_owned());
    }

    fn remove(&mut self, project_id: &str) {
        self.routers.remove(project_id);
        self.least_recently_used
            .retain(|candidate| candidate != project_id);
    }

    fn clear(&mut self) {
        self.routers.clear();
        self.least_recently_used.clear();
    }
}

#[derive(Clone)]
struct RemoteHttpApplicationMount {
    router: Router,
    credentials: Arc<tracedecay_store_runtime::DaemonRemoteCredentialAuthorityV1>,
    runtime: Option<Arc<tracedecay_store_runtime::DaemonSessionRuntimeRegistryV1>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RemoteNodeProvisionRequestV1 {
    grant: EnrollmentGrantV1,
    admission: RemoteEnrollmentAdmissionEvidenceV1,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RemoteWriterAuthorityPublicationRequestV1 {
    node_id: BrainNodeId,
    writer: RemoteWriterAuthorityV1,
    replay_policy: RemoteReplayPolicyEvidenceV1,
    query_policy: RemoteQueryPolicyRecordV1,
}

#[derive(Clone)]
pub(super) struct DaemonHttpApplicationRegistry {
    routers: Arc<Mutex<ProjectRouterCache>>,
    resolver: Arc<SyncRwLock<Option<ProjectRouterResolver>>>,
    resolver_admission: Arc<Semaphore>,
    cold_resolution_deadline: Duration,
    remote: Arc<SyncRwLock<Option<RemoteHttpApplicationMount>>>,
    active: Arc<AtomicBool>,
    remote_deletion_runtime_owners:
        Arc<SyncRwLock<Option<super::remote_deletion::RemoteDeletionRuntimeOwners>>>,
}

impl Default for DaemonHttpApplicationRegistry {
    fn default() -> Self {
        Self {
            routers: Arc::new(Mutex::new(ProjectRouterCache::default())),
            resolver: Arc::new(SyncRwLock::new(None)),
            resolver_admission: Arc::new(Semaphore::new(MAX_HTTP_APPLICATION_COLD_RESOLUTIONS)),
            cold_resolution_deadline: HTTP_APPLICATION_COLD_RESOLUTION_DEADLINE,
            remote: Arc::new(SyncRwLock::new(None)),
            active: Arc::new(AtomicBool::new(false)),
            remote_deletion_runtime_owners: Arc::new(SyncRwLock::new(None)),
        }
    }
}

impl DaemonHttpApplicationRegistry {
    #[cfg(test)]
    pub(super) fn with_cold_resolution_deadline(mut self, deadline: Duration) -> Self {
        self.cold_resolution_deadline = deadline;
        self
    }

    pub(super) async fn mount(&self, project_id: &str, router: Router) -> Result<()> {
        let project_id =
            ProjectId::new(project_id.to_owned()).map_err(|error| TraceDecayError::Config {
                message: format!("daemon HTTP project identity is invalid: {error}"),
            })?;
        self.routers
            .lock()
            .await
            .insert(project_id.as_str().to_owned(), router);
        Ok(())
    }

    /// Drop every cached project application route before project servers are
    /// shut down. Axum routers own cloned server state, so retaining this
    /// cache past server detachment would also retain the project's graph
    /// leases. Remote application state is intentionally unaffected.
    pub(super) async fn drain_project_routes_for_shutdown(&self) {
        self.routers.lock().await.clear();
    }

    pub(super) fn install_resolver<F, Fut>(&self, resolver: F) -> Result<()>
    where
        F: Fn(ProjectId) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Option<Router>>> + Send + 'static,
    {
        let resolver: ProjectRouterResolver =
            Arc::new(move |project_id| Box::pin(resolver(project_id)));
        install_once(&self.resolver, resolver, "daemon HTTP project resolver")
    }

    pub(super) fn install_remote(
        &self,
        router: Router,
        credentials: Arc<tracedecay_store_runtime::DaemonRemoteCredentialAuthorityV1>,
        runtime: Option<Arc<tracedecay_store_runtime::DaemonSessionRuntimeRegistryV1>>,
    ) -> Result<()> {
        install_once(
            &self.remote,
            RemoteHttpApplicationMount {
                router,
                credentials,
                runtime,
            },
            "daemon HTTP Remote Brain router",
        )
    }

    pub(super) fn install_remote_deletion_runtime_owners(
        &self,
        owners: super::remote_deletion::RemoteDeletionRuntimeOwners,
    ) -> Result<()> {
        install_once(
            &self.remote_deletion_runtime_owners,
            owners,
            "daemon remote deletion executor",
        )
    }

    pub(super) fn remote_deletion_runtime_owners(
        &self,
    ) -> Result<Option<super::remote_deletion::RemoteDeletionRuntimeOwners>> {
        self.remote_deletion_runtime_owners
            .read()
            .map(|executor| executor.clone())
            .map_err(|_| TraceDecayError::Config {
                message: "daemon remote deletion executor lock is poisoned".to_owned(),
            })
    }

    pub(super) async fn forget_remote_deleted_routes(
        &self,
        target: super::remote_deletion::RemoteDeletionReceiptTarget,
        project_id: Option<&str>,
    ) {
        let mut routers = self.routers.lock().await;
        match target {
            super::remote_deletion::RemoteDeletionReceiptTarget::Account => routers.clear(),
            super::remote_deletion::RemoteDeletionReceiptTarget::Project => {
                if let Some(project_id) = project_id {
                    routers.remove(project_id);
                }
            }
        }
    }

    async fn resolve(
        &self,
        project_id: &str,
    ) -> std::result::Result<Option<Router>, ProjectRouterResolutionError> {
        let Ok(project_id) = ProjectId::new(project_id.to_owned()) else {
            return Ok(None);
        };
        if let Some(router) = self.routers.lock().await.get(project_id.as_str()) {
            return Ok(Some(router));
        }
        let resolver = {
            let slot = self
                .resolver
                .read()
                .map_err(|_| ProjectRouterResolutionError::Unavailable)?;
            slot.as_ref().cloned()
        };
        let Some(resolver) = resolver else {
            return Ok(None);
        };
        let _permit = Arc::clone(&self.resolver_admission)
            .try_acquire_owned()
            .map_err(|_| ProjectRouterResolutionError::Saturated)?;
        // A cold project route resolution can park on daemon project-open
        // work; bound it so an HTTP caller never waits unboundedly.
        let resolved = tracing::Instrument::instrument(
            native_runtime::timeout(self.cold_resolution_deadline, resolver(project_id.clone())),
            tracing::trace_span!("daemon.http.application.router_resolve"),
        )
        .await
        .map_err(|error| match error {
            TimeoutError::Elapsed => ProjectRouterResolutionError::TimedOut,
            TimeoutError::TimerUnavailable(_) => ProjectRouterResolutionError::Unavailable,
        })?
        .map_err(|_| ProjectRouterResolutionError::Unavailable)?;
        let Some(router) = resolved else {
            return Ok(None);
        };
        self.routers
            .lock()
            .await
            .insert(project_id.as_str().to_owned(), router.clone());
        Ok(Some(router))
    }

    #[tracing::instrument(
        name = "daemon.http.application.build_registry_router",
        level = "trace",
        skip_all
    )]
    fn router(
        self,
        admission: LocalHttpAdmission,
    ) -> Result<(
        Router,
        Option<Arc<tracedecay_store_runtime::DaemonRemoteCredentialAuthorityV1>>,
    )> {
        let local = Router::new()
            .route(
                "/projects/{project_id}/application/{*tail}",
                any(dispatch_project_application),
            )
            .route("/remote-nodes/provision", post(provision_remote_node))
            .route(
                "/remote-nodes/join",
                post(super::remote_join::join_remote_node),
            )
            .route(
                "/remote-nodes/drain",
                post(super::remote_drain::drain_remote_node),
            )
            .route(
                "/remote-nodes/writer-authority",
                post(publish_remote_writer_authority),
            )
            .route(
                "/remote-nodes/revoke",
                post(super::remote_revocation::revoke_remote_node),
            )
            .route("/remote-status", get(remote_operational_status))
            .route(
                "/remote-nodes/inventory",
                get(super::remote_export::remote_export_inventory),
            )
            .route(
                "/remote-nodes/export",
                post(super::remote_export::export_remote_node),
            )
            .route(
                "/remote-ledger",
                post(super::remote_export::read_remote_ledger),
            )
            // Deletion lifecycle intake. The upstream lanes mounted this at
            // `/remote/deletions`; at this tip `/remote` is a nest point for the
            // Remote Brain router, so the local admission surface uses the same
            // hyphenated convention as `/remote-nodes/provision` to stay
            // conflict-free with that nest.
            .route(
                "/remote-deletions",
                post(super::remote_deletion::dispatch_remote_deletion),
            )
            .with_state(self.clone())
            .layer(middleware::from_fn_with_state(
                admission,
                require_local_http_admission,
            ));
        let remote = self
            .remote
            .read()
            .map_err(|_| TraceDecayError::Config {
                message: "daemon HTTP Remote Brain router lock is poisoned".to_owned(),
            })?
            .clone();
        match remote {
            Some(remote) => Ok((
                local.merge(Router::new().nest("/remote", remote.router)),
                Some(remote.credentials),
            )),
            None => Ok((local, None)),
        }
    }

    fn remote_protocol_router(
        &self,
    ) -> Result<
        Option<(
            Router,
            Arc<tracedecay_store_runtime::DaemonRemoteCredentialAuthorityV1>,
        )>,
    > {
        let remote = self
            .remote
            .read()
            .map_err(|_| TraceDecayError::Config {
                message: "daemon HTTP Remote Brain router lock is poisoned".to_owned(),
            })?
            .clone();
        Ok(remote.map(|remote| (remote.router, remote.credentials)))
    }

    pub(super) fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    pub(super) fn remote_runtime(
        &self,
    ) -> Option<Arc<tracedecay_store_runtime::DaemonSessionRuntimeRegistryV1>> {
        self.remote.read().ok().and_then(|remote| {
            remote
                .as_ref()
                .and_then(|remote| remote.runtime.as_ref().map(Arc::clone))
        })
    }
}

/// Fills a write-once registry slot; a second install is a typed error.
fn install_once<T>(slot: &SyncRwLock<Option<T>>, value: T, name: &str) -> Result<()> {
    let mut slot = slot.write().map_err(|_| TraceDecayError::Config {
        message: format!("{name} lock is poisoned"),
    })?;
    if slot.is_some() {
        return Err(TraceDecayError::Config {
            message: format!("{name} is already installed"),
        });
    }
    *slot = Some(value);
    Ok(())
}

async fn provision_remote_node(
    State(registry): State<DaemonHttpApplicationRegistry>,
    Json(request): Json<RemoteNodeProvisionRequestV1>,
) -> Response {
    let Some(runtime) = registry.remote_runtime() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    // This listener serves on Tokio workers, and provisioning writes the node
    // store through synchronous storage ports that park their thread on the
    // writer, so it runs on a blocking-pool thread.
    let provision =
        native_runtime::NativeTask::spawn_off_native_thread(tracing::Instrument::instrument(
            async move {
                runtime
                    .provision_remote_node(request.grant, request.admission)
                    .await
            },
            tracing::trace_span!("daemon.http.application.remote_node_provision"),
        ));
    let Ok(provision) = provision else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match provision.wait().await {
        native_runtime::NativeTaskOutcome::Completed(Ok(())) => {
            StatusCode::NO_CONTENT.into_response()
        }
        native_runtime::NativeTaskOutcome::Completed(Err(error)) => {
            remote_node_operator_refusal(error)
        }
        native_runtime::NativeTaskOutcome::Cancelled
        | native_runtime::NativeTaskOutcome::Panicked(_) => {
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
    }
}

pub(super) fn remote_node_operator_refusal(error: RemoteNodeOperatorErrorV1) -> Response {
    tracing::warn!(%error, "remote node operator request refused");
    let status = match error {
        RemoteNodeOperatorErrorV1::InvalidRequest => StatusCode::BAD_REQUEST,
        RemoteNodeOperatorErrorV1::BrainIdentityConflict | RemoteNodeOperatorErrorV1::Conflict => {
            StatusCode::CONFLICT
        }
        RemoteNodeOperatorErrorV1::CapacityExceeded => StatusCode::TOO_MANY_REQUESTS,
        RemoteNodeOperatorErrorV1::AuthorityUnavailable
        | RemoteNodeOperatorErrorV1::AuthorityUnreachable => StatusCode::BAD_GATEWAY,
        RemoteNodeOperatorErrorV1::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
    };
    (status, Json(serde_json::json!({ "code": error }))).into_response()
}

async fn publish_remote_writer_authority(
    State(registry): State<DaemonHttpApplicationRegistry>,
    Json(request): Json<RemoteWriterAuthorityPublicationRequestV1>,
) -> Response {
    let Some(runtime) = registry.remote_runtime() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match tracing::Instrument::instrument(
        runtime.publish_remote_writer_authority(
            &request.node_id,
            request.writer,
            request.replay_policy,
            request.query_policy,
        ),
        tracing::trace_span!("daemon.http.application.remote_writer_authority_publish"),
    )
    .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => {
            tracing::warn!(%error, "remote writer authority publication refused");
            let status = match error {
                RemoteWriterPublicationErrorV1::InvalidWriter => StatusCode::BAD_REQUEST,
                RemoteWriterPublicationErrorV1::NodeNotRegistered => StatusCode::NOT_FOUND,
                RemoteWriterPublicationErrorV1::ScopeNotProvisioned => StatusCode::FORBIDDEN,
                RemoteWriterPublicationErrorV1::Conflict => StatusCode::CONFLICT,
                RemoteWriterPublicationErrorV1::Corruption => StatusCode::INTERNAL_SERVER_ERROR,
                RemoteWriterPublicationErrorV1::ProjectUnavailable
                | RemoteWriterPublicationErrorV1::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            };
            (status, Json(serde_json::json!({ "code": error }))).into_response()
        }
    }
}

#[tracing::instrument(
    name = "daemon.http.application.remote_status_read",
    level = "trace",
    skip_all
)]
async fn remote_operational_status(
    State(registry): State<DaemonHttpApplicationRegistry>,
) -> Response {
    let status = match registry.remote.read() {
        Ok(remote) => remote
            .as_ref()
            .and_then(|remote| remote.runtime.as_ref())
            .map_or(RemoteOperationalStatusReadV1::Unavailable, |runtime| {
                runtime.remote_operational_status()
            }),
        Err(_) => RemoteOperationalStatusReadV1::Unavailable,
    };
    Json(status).into_response()
}

const REMOTE_STATUS_HTTP_TIMEOUT: Duration = Duration::from_secs(5);

/// Reads the live daemon's mounted Remote Brain operational state over the
/// authenticated loopback HTTP application. Never opens a local store or
/// constructs a fresh in-process registry.
/// Status-read contract for the Remote Brain operator CLI.
///
/// The CLI must not open a local store or construct a fresh in-process
/// registry; this is the daemon's live mounted operational state.
pub fn live_remote_operational_status(
    profile: &tracedecay_runtime_core::config::ProfileRoot,
) -> Result<RemoteOperationalStatusReadV1> {
    let (origin, auth_token, agent) = live_local_http(profile)?;
    let url = format!("{origin}/remote-status");
    let mut response = agent
        .get(&url)
        .header("Authorization", format!("Bearer {auth_token}"))
        .header("Origin", origin)
        .call()
        .map_err(|_| live_daemon_unavailable(profile))?;
    if response.status().as_u16() != 200 {
        return Err(TraceDecayError::Config {
            message: format!(
                "TraceDecay daemon remote status returned HTTP {}. Start or restart the daemon.",
                response.status()
            ),
        });
    }
    {
        let _span = tracing::trace_span!("daemon.http.application.remote_status_decode").entered();
        {
            response
                .body_mut()
                .read_json()
                .map_err(|error| TraceDecayError::Config {
                    message: format!(
                        "TraceDecay daemon remote status was not a typed operational read: {error}"
                    ),
                })
        }
    }
}

/// Origin, bearer token and agent for an operator call to the running
/// daemon's authenticated loopback HTTP application.
pub(super) fn live_local_http(
    profile: &tracedecay_runtime_core::config::ProfileRoot,
) -> Result<(String, String, ureq::Agent)> {
    let connection = crate::daemon::core_client::current_profile_daemon_connection(profile)?;
    let Some(endpoint) = connection.http_application_endpoint() else {
        return Err(TraceDecayError::Config {
            message: "TraceDecay daemon HTTP application endpoint is not published. Start or restart the daemon.".to_owned(),
        });
    };
    let agent = http_agent(
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_global(Some(REMOTE_STATUS_HTTP_TIMEOUT))
            .build(),
    );
    Ok((
        format!("http://{endpoint}"),
        connection.auth_token().to_owned(),
        agent,
    ))
}

pub(super) fn live_daemon_unavailable(
    profile: &tracedecay_runtime_core::config::ProfileRoot,
) -> TraceDecayError {
    match tracedecay_daemon_control::default_socket_path(profile.data_dir()) {
        Ok(socket_path) => unavailable_error(profile, &socket_path),
        Err(error) => error,
    }
}

async fn dispatch_project_application(
    State(registry): State<DaemonHttpApplicationRegistry>,
    Path((project_id, tail)): Path<(String, String)>,
    mut request: Request<Body>,
) -> Response {
    let request_id = match outer_application_request_id(&tail, request.headers()) {
        Ok(request_id) => request_id,
        Err(_) => return invalid_request_control_response(),
    };
    let router = match registry.resolve(&project_id).await {
        Ok(Some(router)) => router,
        Ok(None) => {
            return project_router_problem_response(
                request_id,
                ProjectRouterProblem::NotFoundOrNotAuthorized,
            );
        }
        Err(ProjectRouterResolutionError::Saturated) => {
            return project_router_problem_response(request_id, ProjectRouterProblem::Saturated);
        }
        Err(ProjectRouterResolutionError::TimedOut) => {
            return project_router_problem_response(request_id, ProjectRouterProblem::TimedOut);
        }
        Err(ProjectRouterResolutionError::Unavailable) => {
            return project_router_problem_response(request_id, ProjectRouterProblem::Unavailable);
        }
    };
    let query = request
        .uri()
        .query()
        .map_or_else(String::new, |query| format!("?{query}"));
    let Ok(uri) = format!("/{tail}{query}").parse::<Uri>() else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    *request.uri_mut() = uri;
    request.extensions_mut().clear();
    match tracing::Instrument::instrument(
        router.oneshot(request),
        tracing::trace_span!("daemon.http.application.router_oneshot"),
    )
    .await
    {
        Ok(response) => response,
        Err(never) => match never {},
    }
}

fn outer_application_request_id(
    tail: &str,
    headers: &HeaderMap,
) -> std::result::Result<Option<RequestId>, OuterApplicationRequestIdError> {
    let mut values = headers.get_all(APPLICATION_REQUEST_ID_HEADER).iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(OuterApplicationRequestIdError::DuplicateHeader);
    }
    let curate_path = tracedecay_api::retained_route_path(
        tracedecay_contracts::retained_surfaces::RetainedSurfaceOperation::FactStoreCurate,
    );
    if curate_path.strip_prefix('/') != Some(tail) {
        return Err(OuterApplicationRequestIdError::DisallowedOperation);
    }
    let value = value
        .to_str()
        .map_err(|_| OuterApplicationRequestIdError::InvalidHeader)?;
    RequestId::new(value.to_owned())
        .map(Some)
        .map_err(|_| OuterApplicationRequestIdError::InvalidHeader)
}

fn invalid_request_control_response() -> Response {
    let Ok(request_id) = mint_global_request_id(GlobalRequestSurface::Http) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    tracedecay_api::retained_invalid_request_response(request_id)
}

fn project_router_problem_response(
    request_id: Option<RequestId>,
    problem: ProjectRouterProblem,
) -> Response {
    let problem = match problem {
        ProjectRouterProblem::NotFoundOrNotAuthorized => {
            ApplicationProblem::not_found_or_not_authorized(RetryDirective::Never)
        }
        ProjectRouterProblem::Saturated => {
            let Ok(diagnostic) = SafeDiagnostic::new(
                "http.project_router_saturated",
                "Project route resolution is saturated",
            ) else {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            };
            ApplicationProblem::saturated(diagnostic.code, diagnostic.message)
        }
        ProjectRouterProblem::TimedOut => ApplicationProblem::timed_out_before_admission(),
        ProjectRouterProblem::Unavailable => {
            let Ok(diagnostic) = SafeDiagnostic::new(
                "http.project_router_unavailable",
                "Project route resolution is unavailable",
            ) else {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            };
            ApplicationProblem::unavailable(diagnostic)
        }
    };
    transport_problem_response(request_id, problem)
}

fn transport_problem_response(
    request_id: Option<RequestId>,
    problem: ApplicationProblem,
) -> Response {
    let request_id = match request_id {
        Some(request_id) => request_id,
        None => {
            let Ok(request_id) = mint_global_request_id(GlobalRequestSurface::Http) else {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            };
            request_id
        }
    };
    tracedecay_api::adapter_problem_response(request_id, problem)
}

#[derive(Clone)]
struct LocalHttpAdmission {
    authorization: HeaderValue,
    origin: HeaderValue,
}

impl LocalHttpAdmission {
    fn new(auth_token: &str, endpoint: SocketAddr) -> Result<Self> {
        if auth_token.len() != 64 || !auth_token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(TraceDecayError::Config {
                message: "daemon HTTP authentication token is invalid".to_owned(),
            });
        }
        let authorization =
            HeaderValue::from_str(&format!("Bearer {auth_token}")).map_err(|_| {
                TraceDecayError::Config {
                    message: "daemon HTTP authentication token is not header-safe".to_owned(),
                }
            })?;
        let origin = HeaderValue::from_str(&format!("http://{endpoint}")).map_err(|_| {
            TraceDecayError::Config {
                message: "daemon HTTP loopback origin is not header-safe".to_owned(),
            }
        })?;
        Ok(Self {
            authorization,
            origin,
        })
    }
}

#[tracing::instrument(
    name = "daemon.http.application.local_admission",
    level = "trace",
    skip_all
)]
async fn require_local_http_admission(
    State(admission): State<LocalHttpAdmission>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let authorization_matches = request.headers().get(AUTHORIZATION).is_some_and(|actual| {
        let actual = actual.as_bytes();
        let expected = admission.authorization.as_bytes();
        actual.len() == expected.len() && constant_time_eq(actual, expected)
    });
    if !authorization_matches {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let origin_matches = request.headers().get(ORIGIN).is_some_and(|actual| {
        let actual = actual.as_bytes();
        let expected = admission.origin.as_bytes();
        actual.len() == expected.len() && constant_time_eq(actual, expected)
    });
    if !origin_matches {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(request).await
}

pub(super) struct DaemonHttpApplicationService {
    endpoint: SocketAddr,
    remote_tls_endpoint: Option<SocketAddr>,
    #[cfg(test)]
    origin: String,
    active: Arc<AtomicBool>,
    remote_credentials: Option<Arc<tracedecay_store_runtime::DaemonRemoteCredentialAuthorityV1>>,
    shutdown: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<()>>,
    remote_tls_shutdown: Option<oneshot::Sender<()>>,
    remote_tls_task: Option<native_runtime::NativeTask<std::result::Result<(), String>>>,
    #[cfg(test)]
    remote_tls_admission: Option<Arc<Semaphore>>,
    #[cfg(test)]
    remote_tls_egress: Option<Arc<RemoteBrainTlsEgressObserver>>,
}

struct RemoteBrainTlsServer {
    listener: RemoteBrainTlsListener,
    endpoint: SocketAddr,
    router: Router,
    #[cfg(test)]
    admission: Arc<Semaphore>,
    credentials: Arc<tracedecay_store_runtime::DaemonRemoteCredentialAuthorityV1>,
    #[cfg(test)]
    egress: Arc<RemoteBrainTlsEgressObserver>,
}

/// The canonical remote protocol router must exist before a TLS listener binds;
/// `publish_listener_serving` fires only after a successful bind.
async fn bind_remote_brain_tls_server(
    registry: &DaemonHttpApplicationRegistry,
    config: &RemoteBrainTlsConfig,
) -> Result<RemoteBrainTlsServer> {
    let Some((router, credentials)) = registry.remote_protocol_router()? else {
        return Err(TraceDecayError::Config {
            message: "Remote Brain TLS listener requires the canonical remote protocol router"
                .to_owned(),
        });
    };
    let listener = RemoteBrainTlsListener::bind(config).await?;
    credentials.publish_listener_serving();
    let endpoint = listener.bound_addr()?;
    #[cfg(test)]
    let admission = listener.admission();
    #[cfg(test)]
    let egress = listener.egress_observer();
    Ok(RemoteBrainTlsServer {
        listener,
        endpoint,
        router: Router::new().nest("/remote", router),
        #[cfg(test)]
        admission,
        credentials,
        #[cfg(test)]
        egress,
    })
}

impl DaemonHttpApplicationService {
    #[cfg(test)]
    pub(super) async fn bind(
        registry: DaemonHttpApplicationRegistry,
        auth_token: &str,
    ) -> Result<Self> {
        Self::bind_with_remote_tls(registry, auth_token, None).await
    }

    pub(super) async fn bind_with_remote_tls(
        registry: DaemonHttpApplicationRegistry,
        auth_token: &str,
        remote_tls: Option<&RemoteBrainTlsConfig>,
    ) -> Result<Self> {
        let remote_tls_server = match remote_tls {
            Some(config) => Some(bind_remote_brain_tls_server(&registry, config).await?),
            None => None,
        };
        Self::bind_serving_remote_tls(registry, auth_token, remote_tls_server).await
    }

    #[cfg(test)]
    pub(super) async fn bind_with_remote_tls_deadlines(
        registry: DaemonHttpApplicationRegistry,
        auth_token: &str,
        remote_tls: &RemoteBrainTlsConfig,
        deadlines: RemoteBrainTlsDeadlines,
    ) -> Result<Self> {
        let mut server = bind_remote_brain_tls_server(&registry, remote_tls).await?;
        server.listener = server.listener.with_deadlines(deadlines);
        Self::bind_serving_remote_tls(registry, auth_token, Some(server)).await
    }

    async fn bind_serving_remote_tls(
        registry: DaemonHttpApplicationRegistry,
        auth_token: &str,
        remote_tls_server: Option<RemoteBrainTlsServer>,
    ) -> Result<Self> {
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|error| TraceDecayError::Config {
                message: format!("failed to bind daemon HTTP loopback listener: {error}"),
            })?;
        let endpoint = listener
            .local_addr()
            .map_err(|error| TraceDecayError::Config {
                message: format!("failed to read daemon HTTP loopback address: {error}"),
            })?;
        let admission = LocalHttpAdmission::new(auth_token, endpoint)?;
        #[cfg(test)]
        let origin = admission
            .origin
            .to_str()
            .map_err(|_| TraceDecayError::Config {
                message: "daemon HTTP loopback origin is not text".to_owned(),
            })?;
        let runtime = native_runtime::tokio_handle("daemon.http_application.loopback_listener")
            .ok_or_else(|| TraceDecayError::Config {
                message: "daemon HTTP loopback listener found no Tokio runtime".to_owned(),
            })?;
        let active = Arc::clone(&registry.active);
        let (app, remote_credentials) = registry.router(admission.clone())?;
        active.store(true, Ordering::Release);
        let (shutdown, shutdown_requested) = oneshot::channel();
        let task_active = Arc::clone(&active);
        let task = runtime.spawn(tracing::Instrument::instrument(
            async move {
                serve_loopback(listener, app, async {
                    let _ = shutdown_requested.await;
                })
                .await;
                task_active.store(false, Ordering::Release);
            },
            tracing::trace_span!("daemon.http.application.listener"),
        ));
        let mut remote_tls_endpoint = None;
        let mut remote_tls_shutdown = None;
        let mut remote_tls_task = None;
        #[cfg(test)]
        let mut remote_tls_admission = None;
        #[cfg(test)]
        let mut remote_tls_egress = None;
        if let Some(server) = remote_tls_server {
            let (shutdown, shutdown_requested) = oneshot::channel();
            remote_tls_endpoint = Some(server.endpoint);
            remote_tls_shutdown = Some(shutdown);
            #[cfg(test)]
            {
                remote_tls_admission = Some(server.admission);
                remote_tls_egress = Some(server.egress);
            }
            let listener_state = server.credentials;
            // A `NativeTask` output must be `Clone`, so the error travels as text.
            let task = native_runtime::NativeTask::spawn(tracing::Instrument::instrument(
                async move {
                    let result = server
                        .listener
                        .serve(server.router, shutdown_requested)
                        .await;
                    match &result {
                        Ok(()) => listener_state.publish_listener_stopped(),
                        Err(_) => listener_state.publish_listener_degraded(),
                    }
                    result.map_err(|error| error.to_string())
                },
                tracing::trace_span!("daemon.http.application.remote_tls_listener"),
            ))
            .map_err(|error| TraceDecayError::Config {
                message: format!("Remote Brain TLS listener task could not start: {error}"),
            })?;
            remote_tls_task = Some(task);
        }
        Ok(Self {
            endpoint,
            remote_tls_endpoint,
            #[cfg(test)]
            origin: origin.to_owned(),
            active,
            remote_credentials,
            shutdown: Some(shutdown),
            task: Some(task),
            remote_tls_shutdown,
            remote_tls_task,
            #[cfg(test)]
            remote_tls_admission,
            #[cfg(test)]
            remote_tls_egress,
        })
    }

    pub(super) fn endpoint(&self) -> SocketAddr {
        self.endpoint
    }

    pub(super) fn remote_tls_endpoint(&self) -> Option<SocketAddr> {
        self.remote_tls_endpoint
    }

    #[cfg(test)]
    pub(super) fn remote_tls_available_admissions(&self) -> Option<usize> {
        self.remote_tls_admission
            .as_ref()
            .map(|admission| admission.available_permits())
    }

    #[cfg(test)]
    pub(super) fn remote_tls_admission(&self) -> Option<Arc<Semaphore>> {
        self.remote_tls_admission.as_ref().map(Arc::clone)
    }

    #[cfg(test)]
    pub(super) fn remote_tls_egress_snapshot(&self) -> Option<RemoteBrainTlsEgressSnapshot> {
        self.remote_tls_egress
            .as_ref()
            .map(|observer| observer.snapshot())
    }

    #[cfg(test)]
    pub(super) fn remote_tls_ingress_snapshot(&self) -> Option<RemoteBrainTlsIngressSnapshot> {
        self.remote_tls_egress
            .as_ref()
            .map(|observer| observer.ingress_snapshot())
    }

    #[cfg(test)]
    pub(super) fn origin(&self) -> &str {
        &self.origin
    }

    pub(super) async fn shutdown(mut self) -> Result<()> {
        self.active.store(false, Ordering::Release);
        if let Some(credentials) = self.remote_credentials.take() {
            credentials.cancel();
        }
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        if let Some(shutdown) = self.remote_tls_shutdown.take() {
            let _ = shutdown.send(());
        }
        let Some(task) = self.task.as_mut() else {
            return Ok(());
        };
        task.await.map_err(|error| TraceDecayError::Config {
            message: format!("daemon HTTP application service task failed: {error}"),
        })?;
        let Some(task) = self.remote_tls_task.as_ref() else {
            return Ok(());
        };
        let failure = match task.wait().await {
            native_runtime::NativeTaskOutcome::Completed(result) => result.err(),
            native_runtime::NativeTaskOutcome::Cancelled => Some("task cancelled".to_owned()),
            native_runtime::NativeTaskOutcome::Panicked(panic) => {
                Some(format!("task panicked: {panic}"))
            }
        };
        failure.map_or(Ok(()), |failure| {
            Err(TraceDecayError::Config {
                message: format!("Remote Brain TLS application service task failed: {failure}"),
            })
        })
    }
}

impl Drop for DaemonHttpApplicationService {
    fn drop(&mut self) {
        self.active.store(false, Ordering::Release);
        if let Some(credentials) = self.remote_credentials.take() {
            credentials.cancel();
        }
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        if let Some(shutdown) = self.remote_tls_shutdown.take() {
            let _ = shutdown.send(());
        }
        if let Some(task) = self.task.take() {
            task.abort();
        }
        if let Some(task) = self.remote_tls_task.take() {
            task.abort();
        }
    }
}
