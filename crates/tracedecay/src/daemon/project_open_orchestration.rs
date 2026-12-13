//! Orchestration of a project open, from route registration through warm-up.
//!
//! Covers the lifecycle-guarded open used by the Unix broker and the portable
//! cached-open, warm-up and request paths, so a single route never opens twice
//! and a draining daemon never starts a new one.

use super::branch_admin::StoreAdministration;
use super::core_admission::park_admission;
use std::path::{Path, PathBuf};
use std::sync::Arc;
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::time::Instant;
use tokio::time::Duration;
use tracedecay_daemon_service::shutdown::DaemonLifecycle;
use tracedecay_domain::errors::{Result, TraceDecayError};
use tracedecay_mcp::{JsonRpcRequest, JsonRpcResponse};
use tracedecay_runtime_core::cancellation::CancellationToken;
use tracedecay_runtime_core::logging::log_daemon_event;
use tracedecay_runtime_core::native_runtime::{self, TimeoutError};
use tracedecay_runtime_core::path_safety::{plain_host_path, same_canonical_path};

/// Bounds how long a foreground request waits for a route's background open.
/// The open task itself is deliberately left running after the deadline.
pub(super) async fn wait_for_project_open_publication<Publication, Output>(
    project_path: &Path,
    deadline: Instant,
    publication: Publication,
) -> Result<Output>
where
    Publication: std::future::Future<Output = Result<Output>>,
{
    // The bound is a plain deadline, measured from the open claim. A waiter
    // resumed after it elapsed may still be inside `route_bound_project_server`
    // and would otherwise answer warming for a refusal already on the watch.
    // Callers repair that with `prefer_recorded_open_failure` against the
    // claim's own watch channel instead of weakening the bound.
    tracing::Instrument::instrument(
        native_runtime::timeout_at(deadline, publication),
        tracing::trace_span!("daemon.project.open.publication_wait"),
    )
    .await
    .map_err(|error| match error {
        TimeoutError::Elapsed => {
            crate::daemon::project_routing::project_warming_error(project_path)
        }
        TimeoutError::TimerUnavailable(_) => TraceDecayError::Config {
            message: error.to_string(),
        },
    })?
}

/// Foreground project admission: claim the route's open, ride it out for one
/// bounded publication wait, and re-claim once when an explicit-init request
/// met a missing index.
///
/// Foreground requests must never pin a connection while a cold project
/// warm-up runs; the open task stays tracked and continues in the background
/// after the wait expires. `claim` errors propagate without a retry, while a
/// refused claim is the request's outcome and may still earn the init retry.
pub(super) async fn await_project_open_for_request<
    Claim,
    ClaimFuture,
    Published,
    PublishedFuture,
    Ready,
    ReadyFuture,
>(
    tasks: &crate::daemon::project_open_admission::ProjectOpenTasks,
    route: &crate::daemon::project_open_admission::ProjectRouteKey,
    project_path: &Path,
    allow_init: bool,
    claim: Claim,
    published: Published,
    ready: Ready,
) -> Result<Arc<crate::mcp::McpServer>>
where
    Claim: Fn() -> ClaimFuture,
    ClaimFuture: std::future::Future<
            Output = Result<crate::daemon::project_open_admission::ProjectOpenTaskClaim>,
        >,
    Published: Fn() -> PublishedFuture,
    PublishedFuture: std::future::Future<Output = Result<Option<Arc<crate::mcp::McpServer>>>>,
    Ready: Fn() -> ReadyFuture,
    ReadyFuture: std::future::Future<Output = Result<Option<Arc<crate::mcp::McpServer>>>>,
{
    let mut retry_init = allow_init;
    loop {
        let claim = claim().await?;
        // The bound starts here, after the open is claimed. Starting it at
        // connection arrival let route enrollment spend it, and the request
        // then answered warming for a refusal already on the watch.
        let publication_deadline = crate::daemon::project_open_publication_deadline(Instant::now());
        let result = match claim.in_flight() {
            Ok(state) => {
                await_open_publication(
                    state,
                    project_path,
                    publication_deadline,
                    &published,
                    &ready,
                )
                .await
            }
            Err(refusal) => Err(refusal),
        };
        if tasks
            .admit_explicit_init_retry(
                route,
                &mut retry_init,
                result.as_ref().err(),
                publication_deadline,
            )
            .await?
        {
            continue;
        }
        return result;
    }
}

/// Ride out one claimed project open for the bounded publication wait.
///
/// `published` probes for the published server on every iteration. `ready`
/// is the final cache check once the open reports Ready: the open task
/// publishes the server before it flips to Ready, but the waiter read the
/// cache before it read the state, so a publication that raced the iteration
/// is honored instead of answering a spurious failure.
async fn await_open_publication<Published, PublishedFuture, Ready, ReadyFuture>(
    state: tokio::sync::watch::Receiver<
        crate::daemon::project_open_admission::ProjectOpenTaskState,
    >,
    project_path: &Path,
    publication_deadline: Instant,
    published: &Published,
    ready: &Ready,
) -> Result<Arc<crate::mcp::McpServer>>
where
    Published: Fn() -> PublishedFuture,
    PublishedFuture: std::future::Future<Output = Result<Option<Arc<crate::mcp::McpServer>>>>,
    Ready: Fn() -> ReadyFuture,
    ReadyFuture: std::future::Future<Output = Result<Option<Arc<crate::mcp::McpServer>>>>,
{
    let recorded = state.clone();
    let publication = async {
        let mut state = state;
        loop {
            if let Some(server) = published().await? {
                return Ok(server);
            }
            let current = state.borrow().clone();
            match current {
                crate::daemon::project_open_admission::ProjectOpenTaskState::Opening => {
                    tokio::select! {
                        changed = state.changed() => {
                            changed.map_err(|_| TraceDecayError::Config {
                                message: "project open task ended before reporting an outcome"
                                    .to_string(),
                            })?;
                        }
                        slept = native_runtime::sleep_until(Instant::now() + Duration::from_millis(25)) => {
                            slept.map_err(|message| TraceDecayError::Config { message })?;
                        }
                    }
                }
                crate::daemon::project_open_admission::ProjectOpenTaskState::Ready => {
                    if let Some(server) = ready().await? {
                        return Ok(server);
                    }
                    return Err(TraceDecayError::Config {
                        message: "project open completed without publishing a server".to_string(),
                    });
                }
                crate::daemon::project_open_admission::ProjectOpenTaskState::Failed(failure) => {
                    return Err(failure.to_error());
                }
            }
        }
    };
    // Riding out an open is a park, not work: the admission slot is
    // released for the wait's duration so a tool that needs no project
    // owner is never shed by a queue of warming clients. The wait stays
    // bounded by PROJECT_OPEN_REQUEST_DEADLINE inside the helper.
    crate::daemon::project_routing::prefer_recorded_open_failure(
        park_admission(wait_for_project_open_publication(
            project_path,
            publication_deadline,
            publication,
        ))
        .await,
        &recorded,
    )
}

#[tracing::instrument(name = "daemon.project.orchestrate.start", level = "trace", skip_all)]
pub(super) async fn start_lifecycle_project_open<OpenOperation, OpenFuture>(
    tasks: &crate::daemon::project_open_admission::ProjectOpenTasks,
    lifecycle: DaemonLifecycle,
    route: crate::daemon::project_open_admission::ProjectRouteKey,
    project_path: PathBuf,
    initialize_request: Option<JsonRpcRequest>,
    open_project_server: OpenOperation,
) -> crate::daemon::project_open_admission::ProjectOpenTaskClaim
where
    OpenOperation: FnOnce(CancellationToken) -> OpenFuture + Send + 'static,
    OpenFuture: std::future::Future<Output = Result<Arc<crate::mcp::McpServer>>> + Send + 'static,
{
    if !lifecycle.accepting() {
        return crate::daemon::project_open_admission::ProjectOpenTaskClaim::Failed(
            crate::daemon::project_open_admission::ProjectOpenFailure::untyped(
                "daemon is draining before project warm-up".to_string(),
            ),
        );
    }
    tasks.start_cancellable(route, move |cancellation| async move {
        let Some(activity) = lifecycle.try_enter() else {
            return Err(TraceDecayError::Config {
                message: "daemon is draining before project warm-up".to_string(),
            });
        };
        let _activity = activity;
        // Once admitted, warm-up may be inside a schema migration. The
        // cancellation token is observed only at explicit boundaries around
        // those transactionally safe units; dropping this future on drain
        // would untrack the database owner and can interrupt SQLite
        // mid-statement. The lifecycle activity remains held until the task
        // reports its terminal outcome and shutdown explicitly joins it.
        let result = Box::pin(open_project_server(cancellation.clone())).await;
        if cancellation.is_cancelled() {
            log_daemon_event(
                "project_server_warmup",
                &[
                    ("outcome", "cancelled".to_string()),
                    ("project", project_path.display().to_string()),
                ],
            );
            return Err(result
                .err()
                .unwrap_or_else(crate::daemon::project_routing::project_open_cancellation_error));
        }
        match result {
            Ok(server) => {
                if let Some(initialize_request) = initialize_request {
                    // Preserve the regular initialize side effect that records
                    // the negotiated MCP client name on the real server.
                    let initialize: std::pin::Pin<
                        Box<dyn std::future::Future<Output = Option<JsonRpcResponse>> + Send + '_>,
                    > = Box::pin(server.handle_request(&initialize_request));
                    let _ = initialize.await;
                }
                Ok(())
            }
            Err(error) => {
                log_daemon_event(
                    "project_server_warmup",
                    &[
                        ("outcome", "error".to_string()),
                        ("project", project_path.display().to_string()),
                        ("error", error.to_string()),
                    ],
                );
                Err(error)
            }
        }
    })
}

#[cfg_attr(not(unix), allow(dead_code))] // used by unix-only daemon serving paths
pub(super) fn spawn_lifecycle_automation_scheduler_activation<ActivationFuture>(
    lifecycle: DaemonLifecycle,
    activation: ActivationFuture,
) where
    ActivationFuture: std::future::Future<Output = ()> + Send + 'static,
{
    let Some(activity) = lifecycle.try_enter() else {
        return;
    };
    // Detached: draining ends it, and its activity permit holds idle until then.
    let started = native_runtime::NativeTask::spawn(tracing::Instrument::instrument(
        async move {
            let _activity = activity;
            tokio::select! {
                biased;
                () = lifecycle.wait_for_draining() => {}
                () = activation => {}
            }
        },
        tracing::trace_span!("daemon.project.activate.automation"),
    ));
    if let Err(error) = started {
        log_daemon_event(
            "automation_scheduler_activation",
            &[
                ("outcome", "runtime_unavailable".to_string()),
                ("error", error),
            ],
        );
    }
}

#[tracing::instrument(name = "daemon.project.enroll.route", level = "trace", skip_all)]
#[expect(
    clippy::too_many_lines,
    reason = "Registered route ensure is one lookup-or-open for the admitted project."
)]
pub(super) async fn ensure_registered_project_route(
    store_administration: &StoreAdministration,
    project_path: &Path,
    allow_init: bool,
) -> Result<()> {
    let registry = store_administration.registered_profile_database().await?;
    let profile_id = store_administration
        .profile_identity()?
        .profile_id()
        .as_str();
    if registry
        .remote_account_deletion_tombstone(profile_id)
        .await?
        .is_some()
    {
        return Err(remote_deleted_project_route_error(
            "the authenticated account",
        ));
    }
    // Repository discovery is bounded: an unresolved identity is uncertainty,
    // not absence, so it defers the route instead of silently registering the
    // requested path as its own repository root.
    let mut repository_common_dir = None;
    let mut requested_path_is_repository_root = true;
    let context = match registry
        .project_registry_context_by_alias(project_path)
        .await?
    {
        Some(context) => Some(context),
        None => {
            let repository_root = match super::core_proxy::bounded_repository_identity(
                project_path,
                super::core_proxy::repository_discovery_parent_deadline(),
            )
            .await
            {
                tracedecay_runtime_core::git_discovery::GitRepositoryIdentityOutcome::Resolved(
                    identity,
                ) => {
                    requested_path_is_repository_root =
                        same_canonical_path(&identity.worktree_root, project_path);
                    repository_common_dir = Some(identity.common_dir);
                    identity.worktree_root
                }
                tracedecay_runtime_core::git_discovery::GitRepositoryIdentityOutcome::NotRepository => {
                    project_path.to_path_buf()
                }
                tracedecay_runtime_core::git_discovery::GitRepositoryIdentityOutcome::Unknown(
                    reason,
                ) => {
                    return Err(super::core_proxy::repository_discovery_deferred(
                        project_path,
                        reason,
                    ));
                }
            };
            registry
                .project_registry_context_by_identity(
                    &repository_root,
                    repository_common_dir.as_deref(),
                )
                .await?
        }
    };
    let Some(context) = context else {
        let project_path =
            project_path
                .canonicalize()
                .map_err(|error| TraceDecayError::Config {
                    message: format!(
                        "could not canonicalize project route '{}': {error}",
                        project_path.display()
                    ),
                })?;
        let profile_root = store_administration
            .profile_identity()?
            .profile_root()
            .to_path_buf();
        let probe_path = project_path.clone();
        if let Some(layout) = tracedecay_runtime_core::git_discovery::bounded_repository_probe(
            &project_path,
            super::core_proxy::repository_discovery_parent_deadline(),
            move || {
                tracedecay_runtime_core::storage::resolve_persisted_layout(
                    &probe_path,
                    &profile_root,
                )
            },
        )
        .await
        .map_err(|reason| {
            super::core_proxy::repository_discovery_deferred(&project_path, reason)
        })?? {
            let project_id =
                layout
                    .identity
                    .project_id
                    .as_deref()
                    .ok_or_else(|| TraceDecayError::Config {
                        message:
                            "persisted project enrollment has no authoritative project identity"
                                .to_owned(),
                    })?;
            if registry
                .remote_deletion_tombstone_for_project(profile_id, project_id)
                .await?
                .is_some()
            {
                return Err(remote_deleted_project_route_error(project_id));
            }
        }
        if durable_enrollment_resolves_existing_store(store_administration, &project_path).await? {
            return Ok(());
        }
        // Explicit initialization is valid from the root of any checkout,
        // including a linked worktree. The first-touch resolver binds the
        // identity through the shared Git common directory, and registration
        // pins the canonical project root to the primary checkout. Requiring
        // this path to own that repository identity makes daemon-first init
        // impossible from the linked worktrees used by normal development and
        // CI, even though the authenticated profile remains the sole store
        // authority.
        if allow_init && requested_path_is_repository_root {
            return Ok(());
        }
        return Err(unenrolled_project_route_error(&project_path));
    };
    if registry
        .remote_deletion_tombstone_for_project(profile_id, &context.project.project_id)
        .await?
        .is_some()
    {
        return Err(remote_deleted_project_route_error(
            &context.project.project_id,
        ));
    }
    Ok(())
}

fn remote_deleted_project_route_error(identity: &str) -> TraceDecayError {
    TraceDecayError::project_route(
        "remote_deleted",
        false,
        format!("project route is permanently deleted by remote tombstone: {identity}"),
    )
}

/// Whether this route's durable on-disk enrollment already resolves a real
/// profile store, so admitting it mounts recovered data rather than
/// manufacturing a new identity.
///
/// The profile registry is a *derived* index: the authoritative identity chain
/// in [`tracedecay_project::project::TraceDecay::resolve_registered_configuration_layout`]
/// consults the project's own enrollment marker (and the repository-identity
/// marker) BEFORE it ever asks the registry, and a successful open republishes
/// the registry rows via `tracedecay_global_db::register_project_store`. A guard
/// that admits strictly less than the resolver behind it therefore refuses
/// projects whose data is entirely intact.
///
/// That is exactly what strands a profile after an interrupted migration:
/// recovery can bring the daemon up on a fresh registry while
/// every project keeps its in-repo enrollment marker and its profile store, and
/// the first daemon-brokered call, including the post-update startup-health
/// probe, which cannot pass `allow_init`, was rejected as "not enrolled". The
/// existing store is required to be present on disk, so an ambient directory
/// (a bare `$HOME`, a checkout whose store really is gone) is still rejected
/// and no path-derived authority is minted here.
/// Resolving the layout reads the repository identity marker through `gix`
/// discovery and then stats the store files, so it runs off the async workers
/// under the shared repository-probe bound; a probe that outlives it is
/// deferred discovery, never "this project is not enrolled".
pub(super) async fn durable_enrollment_resolves_existing_store(
    store_administration: &StoreAdministration,
    project_path: &Path,
) -> Result<bool> {
    let Ok(identity) = store_administration.profile_identity() else {
        return Ok(false);
    };
    let profile_root = identity.profile_root().to_path_buf();
    let probe_path = project_path.to_path_buf();
    tracedecay_runtime_core::git_discovery::bounded_repository_probe(
        project_path,
        super::core_proxy::repository_discovery_parent_deadline(),
        move || {
            let Ok(Some(layout)) = tracedecay_runtime_core::storage::resolve_persisted_layout(
                &probe_path,
                &profile_root,
            ) else {
                return false;
            };
            layout.graph_db_path.is_file()
                || layout.sessions_db_path.is_file()
                || layout
                    .manifest_path
                    .as_deref()
                    .is_some_and(std::path::Path::is_file)
        },
    )
    .await
    .map_err(|reason| super::core_proxy::repository_discovery_deferred(project_path, reason))
}

fn unenrolled_project_route_error(project_path: &Path) -> TraceDecayError {
    TraceDecayError::project_route(
        tracedecay_daemon_protocol::PROJECT_NOT_ENROLLED_REASON_CODE,
        false,
        format!(
            "no TraceDecay index found at '{}': project is not enrolled in the authenticated \
             profile; run 'tracedecay init' in that directory, or start the MCP server with \
             'tracedecay serve --path <project>'",
            plain_host_path(project_path).display()
        ),
    )
}

#[cfg(any(not(unix), test))]
#[tracing::instrument(name = "daemon.project.orchestrate.cached", level = "trace", skip_all)]
pub(super) async fn portable_cached_project_server(
    store_administration: &StoreAdministration,
    canonical_project_path: &Path,
    handshake: &tracedecay_daemon_protocol::DaemonHandshake,
    requirement: crate::daemon::project_open_admission::ProjectServerRequirement,
) -> Result<Option<Arc<crate::mcp::McpServer>>> {
    let route = crate::daemon::project_open_admission::ProjectRouteKey::from_handshake(
        canonical_project_path,
        handshake,
    )?;
    let server = {
        let mut servers = store_administration.project_servers().lock().await;
        servers
            .get_route_and_touch_for(&route, requirement)
            .map(|(key, server)| (key.clone(), Arc::clone(server)))
    };
    let Some((key, server)) = server else {
        return Ok(None);
    };
    super::project_open_handshake::check_named_adoption_identity(
        canonical_project_path,
        handshake,
        key.owner.project_id.as_deref(),
    )?;
    // Boxed for the same reason as the callers: the registration route is a
    // mega-future whose by-value frame overflows perf-profile worker stacks.
    Box::pin(ensure_registered_project_route(
        store_administration,
        canonical_project_path,
        handshake.allow_init,
    ))
    .await?;
    Ok(Some(server))
}

#[cfg(any(not(unix), test))]
// Cohesive route-open context; a params struct would only move the same ownership bundle.
#[allow(clippy::too_many_arguments)]
#[tracing::instrument(name = "daemon.project.orchestrate.begin", level = "trace", skip_all)]
async fn begin_portable_project_open(
    lifecycle: DaemonLifecycle,
    store_administration: StoreAdministration,
    project_open_gates: Arc<
        tokio::sync::Mutex<crate::daemon::project_open_admission::ProjectOpenGates>,
    >,
    invocation: crate::daemon::invocation_state::DaemonInvocationState,
    http_application_registry: crate::daemon::http_application::DaemonHttpApplicationRegistry,
    handshake: tracedecay_daemon_protocol::DaemonHandshake,
    canonical_project_path: PathBuf,
    route: crate::daemon::project_open_admission::ProjectRouteKey,
    initialize_request: Option<JsonRpcRequest>,
    #[cfg(test)] project_open_attempts: Option<Arc<AtomicUsize>>,
) -> crate::daemon::project_open_admission::ProjectOpenTaskClaim {
    let tasks =
        crate::daemon::project_routing::project_open_tasks(project_open_gates.as_ref()).await;
    let open_project_path = canonical_project_path.clone();
    let open_gates = Arc::clone(&project_open_gates);
    Box::pin(start_lifecycle_project_open(
        &tasks,
        lifecycle,
        route,
        canonical_project_path,
        initialize_request,
        move |cancellation| async move {
            crate::daemon::project_composition::production_project_server(
                &store_administration,
                open_gates.as_ref(),
                &invocation,
                &http_application_registry,
                &open_project_path,
                &handshake,
                crate::daemon::project_composition::ProductionProjectCompositionRuntime::Portable {
                    startup_catch_up: true,
                },
                &cancellation,
                #[cfg(test)]
                project_open_attempts.as_ref(),
            )
            .await
            .map(|composition| composition.server)
        },
    ))
    .await
}

#[cfg(any(not(unix), test))]
#[tracing::instrument(name = "daemon.project.orchestrate.warmup", level = "trace", skip_all)]
#[allow(
    clippy::too_many_arguments,
    reason = "Warmup retains the independent daemon owners across the background handoff; the extra argument is a test probe."
)]
pub(super) async fn schedule_portable_project_server_warmup(
    lifecycle: DaemonLifecycle,
    store_administration: StoreAdministration,
    project_open_gates: Arc<
        tokio::sync::Mutex<crate::daemon::project_open_admission::ProjectOpenGates>,
    >,
    invocation: crate::daemon::invocation_state::DaemonInvocationState,
    http_application_registry: crate::daemon::http_application::DaemonHttpApplicationRegistry,
    handshake: tracedecay_daemon_protocol::DaemonHandshake,
    initialize_request: Option<JsonRpcRequest>,
    #[cfg(test)] project_open_attempts: Option<Arc<AtomicUsize>>,
) -> Result<()> {
    let (canonical_project_path, route) =
        crate::daemon::project_routing::project_route_for_handshake(
            &handshake,
            store_administration.owner_home()?,
        )?;
    if portable_cached_project_server(
        &store_administration,
        &canonical_project_path,
        &handshake,
        crate::daemon::project_open_admission::ProjectServerRequirement::Core,
    )
    .await?
    .is_some()
    {
        return Ok(());
    }
    Box::pin(begin_portable_project_open(
        lifecycle,
        store_administration,
        project_open_gates,
        invocation,
        http_application_registry,
        handshake,
        canonical_project_path,
        route,
        initialize_request,
        #[cfg(test)]
        project_open_attempts,
    ))
    .await
    .in_flight()?;
    Ok(())
}

#[cfg(any(not(unix), test))]
#[tracing::instrument(name = "daemon.project.orchestrate.request", level = "trace", skip_all)]
#[allow(
    clippy::too_many_arguments,
    reason = "Foreground admission borrows the handshake while retaining independent daemon owners; the extra argument is a test probe."
)]
pub(super) async fn portable_project_server_for_request(
    lifecycle: DaemonLifecycle,
    store_administration: StoreAdministration,
    project_open_gates: Arc<
        tokio::sync::Mutex<crate::daemon::project_open_admission::ProjectOpenGates>,
    >,
    invocation: crate::daemon::invocation_state::DaemonInvocationState,
    http_application_registry: crate::daemon::http_application::DaemonHttpApplicationRegistry,
    handshake: &tracedecay_daemon_protocol::DaemonHandshake,
    requirement: crate::daemon::project_open_admission::ProjectServerRequirement,
    #[cfg(test)] project_open_attempts: Option<Arc<AtomicUsize>>,
) -> Result<Arc<crate::mcp::McpServer>> {
    let (canonical_project_path, route) =
        crate::daemon::project_routing::project_route_for_handshake(
            handshake,
            store_administration.owner_home()?,
        )?;
    // Heap-allocate the cached-server probe: this future is embedded by value
    // in every connection-serving composition, and its resident frame
    // overflows the worker stack in perf-profile layouts when inlined.
    if let Some(server) = Box::pin(portable_cached_project_server(
        &store_administration,
        &canonical_project_path,
        handshake,
        requirement,
    ))
    .await?
    {
        return Ok(server);
    }
    let tasks =
        crate::daemon::project_routing::project_open_tasks(project_open_gates.as_ref()).await;
    let probe = || {
        portable_cached_project_server(
            &store_administration,
            &canonical_project_path,
            handshake,
            requirement,
        )
    };
    await_project_open_for_request(
        &tasks,
        &route,
        &canonical_project_path,
        handshake.allow_init,
        || {
            let claim = Box::pin(begin_portable_project_open(
                lifecycle.clone(),
                store_administration.clone(),
                Arc::clone(&project_open_gates),
                invocation.clone(),
                http_application_registry.clone(),
                handshake.clone(),
                canonical_project_path.clone(),
                route.clone(),
                None,
                #[cfg(test)]
                project_open_attempts.clone(),
            ));
            async move { Ok::<_, TraceDecayError>(claim.await) }
        },
        probe,
        probe,
    )
    .await
}

#[cfg(any(not(unix), test))]
pub(super) async fn portable_cached_project_open_failure(
    project_open_gates: &tokio::sync::Mutex<
        crate::daemon::project_open_admission::ProjectOpenGates,
    >,
    handshake: &tracedecay_daemon_protocol::DaemonHandshake,
    owner_home: Option<&Path>,
) -> Result<Option<crate::daemon::project_open_admission::ProjectOpenFailure>> {
    let (_, route) =
        crate::daemon::project_routing::project_route_for_handshake(handshake, owner_home)?;
    let tasks = crate::daemon::project_routing::project_open_tasks(project_open_gates).await;
    Ok(tasks.cached_failure(&route))
}
