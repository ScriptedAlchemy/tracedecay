//! Stdio MCP proxy: forwards host traffic to the daemon over the broker
//! transport, tracking initialize-route and tool-catalog metadata.

use std::borrow::Cow;
use std::collections::VecDeque;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tracedecay_daemon_protocol::{DaemonHandshake, PROJECT_SERVER_RESPONSE_REVOKED_REASON_CODE};
use tracedecay_runtime_core::git_discovery::REPOSITORY_DISCOVERY_DEFERRED_REASON_CODE;
use tracedecay_runtime_core::path_safety::canonical_existing_identity;

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;

use super::repeat_reads::RepeatReads;
use super::repeated_queries::RepeatedQueries;
use super::tool_surface::ToolSurface;
use super::{
    PROJECT_OPEN_RETRY_GRACE, PROJECT_OPEN_RETRY_INTERVAL, PROJECT_WARMING_RETRY_HINT,
    json_rpc_error_is_project_open_retryable,
};
use crate::daemon::core_admission::DaemonClientDeadline;
use crate::daemon::core_client::{
    connect_to_current_daemon_within, next_daemon_response_line, write_daemon_preamble,
};
use tracedecay_contracts::catalog_composition::CatalogProfileName;
#[cfg(unix)]
use tracedecay_daemon_identity::client_connection;
use tracedecay_daemon_protocol::connection::{DAEMON_RESTART_GRACE, DAEMON_RESTART_POLL_INTERVAL};
use tracedecay_daemon_protocol::{DAEMON_TOOL_LIVENESS_POLL_INTERVAL, DAEMON_TOOL_RESPONSE_GRACE};
use tracedecay_domain::errors::{Result, TraceDecayError};
use tracedecay_mcp::JsonRpcRequest;
use tracedecay_mcp::server::{McpMethod, attach_stateless_request_context, classify_mcp_method};
use tracedecay_mcp::transport::StdioTransport;
use tracedecay_mcp::transport::{McpDuplexTransport, McpTransportReader, McpTransportWriter};
use tracedecay_mcp::{ErrorCode, JsonRpcResponse};
use tracedecay_runtime_core::logging::log_daemon_event;

/// Decides at `tracedecay serve` startup whether to proxy to the daemon.
///
/// A missing socket usually means "no daemon", but an explicit restart or an
/// update of a service that was already running unlinks the socket before the
/// replacement daemon rebinds it. A serve process starting inside that window
/// would otherwise silently commit to in-process mode for its whole lifetime.
/// When a service unit names this exact socket, wait for one bounded restart
/// grace before falling back. This probe never starts or changes the service;
/// an intentionally stopped service remains stopped.
#[cfg(unix)]
pub async fn should_proxy_serve_to_daemon(
    profile: &tracedecay_runtime_core::config::ProfileRoot,
    socket_path: &Path,
) -> bool {
    let installed_socket = tracedecay_daemon_control::installed_service_socket_path(profile)
        .ok()
        .flatten();
    should_proxy_serve_to_daemon_with(
        profile.data_dir(),
        socket_path,
        installed_socket.as_deref(),
        DAEMON_RESTART_GRACE,
        DAEMON_RESTART_POLL_INTERVAL,
    )
    .await
}

/// Non-Unix clients reach the daemon only through the loopback endpoint its
/// authority record publishes, so a profile without that record has no daemon
/// to proxy to. A present but unreadable record still proxies, so the request
/// reports the record's own failure.
#[cfg(not(unix))]
#[allow(clippy::unused_async)] // Preserve parity with the Unix async routing probe.
pub async fn should_proxy_serve_to_daemon(
    profile: &tracedecay_runtime_core::config::ProfileRoot,
    socket_path: &Path,
) -> bool {
    !matches!(
        tracedecay_daemon_identity::client_connection(profile.data_dir(), socket_path),
        Err(error) if super::core_client::authority_absent(&error)
    )
}

/// `full_tool_list` serves the daemon's catalog unchanged; otherwise tools the
/// catalog does not mark always-loaded are listed as stubs. `catalog_profile`
/// omits the tools that profile excludes; `None` lists the default profile.
#[tracing::instrument(name = "daemon.engine.proxy.stdio", level = "trace", skip_all)]
pub async fn proxy_stdio_to_daemon(
    socket_path: &Path,
    handshake: &DaemonHandshake,
    replay_line: Option<String>,
    full_tool_list: bool,
    catalog_profile: Option<&CatalogProfileName>,
    repeated_query_hints: tokio::sync::watch::Receiver<bool>,
) -> Result<()> {
    let surface = ToolSurface::new(full_tool_list, catalog_profile)?;
    let mut transport = StdioTransport::new()?;
    proxy_transport_to_daemon_with_drain_bound(
        socket_path,
        handshake,
        replay_line,
        &mut transport,
        None,
        surface,
        repeated_query_hints,
    )
    .await
}

#[derive(Default)]
pub(crate) struct ProxyInitializeMetadata {
    daemon_version: Option<String>,
    tool_list_changed: bool,
    route: Option<InitializeRouteMetadata>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InitializeRouteMetadata {
    pub(super) project_path: PathBuf,
    pub(super) allow_init: bool,
}

#[cfg(unix)]
pub(crate) async fn should_proxy_serve_to_daemon_with(
    profile_root: &Path,
    socket_path: &Path,
    installed_service_socket: Option<&Path>,
    grace: Duration,
    poll_interval: Duration,
) -> bool {
    if socket_path.exists() {
        return true;
    }
    // Only wait when an installed service is expected to rebind this exact
    // socket; otherwise in-process startup must stay instant.
    if installed_service_socket != Some(socket_path) {
        return false;
    }
    tracedecay_daemon_protocol::connect_with_restart_grace_resolving(
        || client_connection(profile_root, socket_path),
        super::core_client::authority_absent,
        grace,
        poll_interval,
    )
    .await
    .is_ok()
}

#[cfg(any(test, feature = "test-transport"))]
pub async fn proxy_transport_to_daemon(
    socket_path: &Path,
    handshake: &DaemonHandshake,
    replay_line: Option<String>,
    transport: &mut impl McpDuplexTransport,
) -> Result<()> {
    proxy_transport_to_daemon_with_drain_bound(
        socket_path,
        handshake,
        replay_line,
        transport,
        None,
        ToolSurface::new(true, None)?,
        tokio::sync::watch::channel(false).1,
    )
    .await
}

/// `drain_bound` overrides the per-request bound derived by
/// [`disconnect_drain_bound`]; production passes `None` and always derives it.
#[tracing::instrument(name = "daemon.engine.proxy.transport", level = "trace", skip_all)]
pub(crate) async fn proxy_transport_to_daemon_with_drain_bound(
    socket_path: &Path,
    handshake: &DaemonHandshake,
    replay_line: Option<String>,
    transport: &mut impl McpDuplexTransport,
    drain_bound: Option<Duration>,
    surface: ToolSurface,
    repeated_query_hints: tokio::sync::watch::Receiver<bool>,
) -> Result<()> {
    let (mut reader, mut writer) = transport.split();
    let (input_tx, mut input_rx) = tokio::sync::mpsc::unbounded_channel();
    let (eof_tx, mut eof_rx) = tokio::sync::watch::channel(false);
    // Keep a Sender alive for the whole proxy lifetime. `read_host` only
    // marks EOF; if it owned the sole Sender, dropping it on host close would
    // make later `eof.changed()` calls fail as "monitor closed" and abort
    // before the in-flight daemon response could be drained to the host.
    let eof_signal = eof_tx.clone();

    let read_host = async move {
        loop {
            match reader.read_line().await {
                Ok(Some(line)) => {
                    if input_tx.send(line).is_err() {
                        return Ok(());
                    }
                }
                Ok(None) => {
                    let _ = eof_signal.send(true);
                    return Ok(());
                }
                Err(error) => return Err(error.into()),
            }
        }
    };
    let proxy = proxy_host_input_to_daemon(
        socket_path,
        handshake,
        replay_line,
        &mut input_rx,
        &mut eof_rx,
        &mut writer,
        drain_bound,
        surface,
        RepeatedQueries::new(repeated_query_hints),
        RepeatReads::from_env()?,
    );
    let result = tokio::try_join!(read_host, proxy);
    drop(eof_tx);
    result?;
    Ok(())
}

/// How long a disconnected session may still wait for the daemon to settle the
/// request it has already been handed.
///
/// This is *not* a timeout invented here: it is the daemon's own published
/// dispatch ceiling for that exact request, "nothing may run unbounded", per
/// [`tool_dispatch_ceiling`](tracedecay_mcp::tools::dispatch_ceiling::tool_dispatch_ceiling)
///, plus
/// [`DAEMON_TOOL_RESPONSE_GRACE`](tracedecay_daemon_protocol::DAEMON_TOOL_RESPONSE_GRACE), the grace
/// this crate already keeps reading for beyond a request deadline. A daemon
/// honouring its own contract always answers first, so the bound cannot cut
/// short correct work, including a slow `tools/call` from a batch client. Only a
/// daemon that has already blown its own ceiling reaches it, and by then the
/// client that would have received the answer is gone.
///
/// A line that is not a `tools/call` (initialize, tools/list, resources/*) has
/// no tool of its own and takes the unnamed-tool default ceiling
/// ([`tool_dispatch_ceiling`](tracedecay_mcp::tools::dispatch_ceiling::tool_dispatch_ceiling)
/// with an empty name), not a named catalog tool's possibly shorter deadline.
struct DaemonProxyRequest<'a> {
    raw: Cow<'a, str>,
    parsed: Option<JsonRpcRequest>,
}

impl<'a> DaemonProxyRequest<'a> {
    /// Every host request after `initialize` travels on its own daemon
    /// connection, so it carries this proxy's SEP-2575 per-request context
    /// instead of an `initialize` session.
    fn new(raw: &'a str) -> Self {
        let mut parsed = JsonRpcRequest::decode(raw.trim()).ok();
        let attached = parsed
            .as_mut()
            .is_some_and(attach_stateless_request_context);
        let raw = match parsed.as_ref() {
            Some(request) if attached => {
                serde_json::to_string(request).map_or(Cow::Borrowed(raw), Cow::Owned)
            }
            _ => Cow::Borrowed(raw),
        };
        Self { raw, parsed }
    }

    fn is_matching_cancellation(&self, line: &str) -> bool {
        let Some(id) = self.parsed.as_ref().and_then(|request| request.id.as_ref()) else {
            return false;
        };
        JsonRpcRequest::decode(line.trim()).is_ok_and(|notification| {
            notification.id.is_none()
                && notification.method == "notifications/cancelled"
                && notification
                    .params
                    .as_ref()
                    .and_then(|params| params.get("requestId"))
                    == Some(id)
        })
    }
}

fn disconnect_drain_bound(request: &DaemonProxyRequest<'_>) -> Duration {
    let ceiling = request_tool_name(request.parsed.as_ref())
        .and_then(|tool| {
            tracedecay_mcp::tools::binding::canonical_tool_dispatch_ceiling(&tool).ok()
        })
        .unwrap_or_else(|| tracedecay_mcp::tools::dispatch_ceiling::tool_dispatch_ceiling(""));
    ceiling.saturating_add(DAEMON_TOOL_RESPONSE_GRACE)
}

/// The tool a `tools/call` line names, or `None` for any other method.
fn request_tool_name(request: Option<&JsonRpcRequest>) -> Option<String> {
    let request = request?;
    if request.method != "tools/call" {
        return None;
    }
    request
        .params
        .as_ref()?
        .get("name")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
}

/// Await an in-flight daemon request *after* the owning MCP client has already
/// disconnected (EOF on stdin, or the host input channel closing).
///
/// The wait itself is still required: a batch client (`echo request |
/// tracedecay serve`) closes stdin the instant it finishes writing, and its
/// response must still be produced. What must not survive is an *ownerless*
/// `tracedecay serve` waiting forever on a daemon that never answers, that is
/// how a disconnected session turns into a long-lived orphan holding its fds
/// and daemon connection.
#[tracing::instrument(name = "daemon.engine.proxy.drain", level = "trace", skip_all)]
async fn drain_daemon_request_after_disconnect(
    daemon_request: impl Future<Output = Result<Vec<String>>>,
    drain_bound: Duration,
) -> Result<Vec<String>> {
    tokio::time::timeout(drain_bound, daemon_request)
        .await
        .unwrap_or_else(|_| {
            Err(TraceDecayError::Config {
                message: format!(
                    "the owning MCP client disconnected and the daemon did not settle the \
                     in-flight request within {drain_bound:?}; shutting down rather than \
                     outliving the client, and the request outcome is unknown"
                ),
            })
        })
}

#[allow(clippy::too_many_arguments)]
#[tracing::instrument(name = "daemon.engine.proxy.host_input", level = "trace", skip_all)]
async fn proxy_host_input_to_daemon(
    socket_path: &Path,
    handshake: &DaemonHandshake,
    replay_line: Option<String>,
    input: &mut tokio::sync::mpsc::UnboundedReceiver<String>,
    eof: &mut tokio::sync::watch::Receiver<bool>,
    writer: &mut impl McpTransportWriter,
    drain_bound: Option<Duration>,
    mut surface: ToolSurface,
    mut repeated_queries: RepeatedQueries,
    mut repeat_reads: Option<RepeatReads>,
) -> Result<()> {
    let mut routed_handshake = handshake.clone();
    let mut deferred_route: DeferredInitializeRoute = None;
    let mut pending = VecDeque::new();
    if let Some(line) = replay_line {
        pending.push_back(line);
    }

    loop {
        drain_host_input(input, &mut pending);
        if *eof.borrow() && pending.is_empty() {
            return Ok(());
        }
        let line = match pending.pop_front() {
            Some(line) => line,
            None => {
                tokio::select! {
                    changed = eof.changed() => {
                        changed.map_err(|error| TraceDecayError::Config {
                            message: format!("host EOF monitor closed unexpectedly: {error}"),
                        })?;
                        if *eof.borrow() {
                            drain_host_input(input, &mut pending);
                            if pending.is_empty() {
                                return Ok(());
                            }
                        }
                        continue;
                    }
                    line = input.recv() => {
                        let Some(line) = line else {
                            return Ok(());
                        };
                        line
                    }
                }
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        let request = DaemonProxyRequest::new(&line);
        reset_proxy_handshake_for_initialize_request(
            handshake,
            &mut routed_handshake,
            request.parsed.as_ref(),
        );
        repeated_queries.reset_for_initialize(request.parsed.as_ref());

        let (cancellation_tx, mut cancellation_rx) = tokio::sync::watch::channel(None);
        for queued in std::mem::take(&mut pending) {
            route_host_line(&request, queued, &cancellation_tx, &mut pending);
        }
        let result = {
            let daemon_request = send_routed_host_request(
                &mut surface,
                &mut repeated_queries,
                repeat_reads.as_mut(),
                socket_path,
                &mut routed_handshake,
                &mut deferred_route,
                &request,
                &mut cancellation_rx,
            );
            tokio::pin!(daemon_request);
            // The catalog-backed drain ceiling is only meaningful after the
            // owning client is gone. Computing it eagerly would stall every
            // live `tools/call` on catalog load before the daemon is even
            // contacted.
            let disconnect_bound =
                || drain_bound.unwrap_or_else(|| disconnect_drain_bound(&request));
            loop {
                if *eof.borrow() {
                    while let Ok(next) = input.try_recv() {
                        route_host_line(&request, next, &cancellation_tx, &mut pending);
                    }
                    break drain_daemon_request_after_disconnect(
                        &mut daemon_request,
                        disconnect_bound(),
                    )
                    .await;
                }
                tokio::select! {
                    result = &mut daemon_request => break result,
                    changed = eof.changed() => {
                        changed.map_err(|error| TraceDecayError::Config {
                            message: format!("host EOF monitor closed unexpectedly: {error}"),
                        })?;
                    }
                    next = input.recv() => {
                        let Some(next) = next else {
                            // The host input channel closed: the client is gone
                            // for the same reason stdin EOF says it is.
                            break drain_daemon_request_after_disconnect(
                                &mut daemon_request,
                                disconnect_bound(),
                            )
                            .await;
                        };
                        route_host_line(&request, next, &cancellation_tx, &mut pending);
                    }
                }
            }
        };
        let metadata = write_proxy_request_result(&request, result, writer).await?;
        apply_proxy_initialize_metadata(&mut routed_handshake, metadata);
    }
}

/// Queues every already-received host line behind the in-flight request.
fn drain_host_input(
    input: &mut tokio::sync::mpsc::UnboundedReceiver<String>,
    pending: &mut VecDeque<String>,
) {
    while let Ok(line) = input.try_recv() {
        pending.push_back(line);
    }
}

/// A host cancellation of the in-flight request goes to that request's daemon
/// connection; every other line waits its turn.
fn route_host_line(
    request: &DaemonProxyRequest<'_>,
    line: String,
    cancellation: &tokio::sync::watch::Sender<Option<String>>,
    pending: &mut VecDeque<String>,
) {
    if request.is_matching_cancellation(&line) {
        cancellation.send_replace(Some(line));
    } else {
        pending.push_back(line);
    }
}

pub(crate) fn apply_proxy_initialize_metadata(
    handshake: &mut DaemonHandshake,
    metadata: ProxyInitializeMetadata,
) {
    if let Some(route) = metadata.route {
        if handshake.project_path.as_deref() != Some(route.project_path.as_path()) {
            handshake.scope_prefix = None;
        }
        handshake.project_path = Some(route.project_path);
        handshake.allow_init = route.allow_init;
    }
    if metadata.tool_list_changed {
        handshake.tool_list_changed_capable = true;
        if let Some(version) = metadata.daemon_version {
            handshake.catalog_version = version;
        }
    }
}

#[cfg(test)]
#[cfg(unix)]
pub(crate) fn reset_proxy_handshake_for_initialize(
    base_handshake: &DaemonHandshake,
    handshake: &mut DaemonHandshake,
    line: &str,
) {
    let request = DaemonProxyRequest::new(line);
    reset_proxy_handshake_for_initialize_request(
        base_handshake,
        handshake,
        request.parsed.as_ref(),
    );
}

fn reset_proxy_handshake_for_initialize_request(
    base_handshake: &DaemonHandshake,
    handshake: &mut DaemonHandshake,
    request: Option<&JsonRpcRequest>,
) {
    let Some(request) = request else {
        return;
    };
    if request.method != "initialize" {
        return;
    }
    *handshake = base_handshake.clone();
}

#[tracing::instrument(
    name = "daemon.engine.proxy.initialize_route",
    level = "trace",
    skip_all
)]
pub(crate) async fn resolve_daemon_initialize_route(
    profile: &tracedecay_runtime_core::config::ProfileRoot,
    params: Option<&serde_json::Value>,
    registry: Option<&tracedecay_global_db::RegisteredGlobalDb>,
) -> tracedecay_domain::errors::Result<Option<InitializeRouteMetadata>> {
    let roots = crate::mcp::server::initialize_root_paths(params);
    // One parent discovery budget for the whole initialize request, not N×
    // REPOSITORY_DISCOVERY_DEADLINE across roots / registry then fallback loops.
    let discovery_deadline = repository_discovery_parent_deadline();
    if let Some(registry) = registry {
        for root in &roots {
            let mut candidate = canonical_existing_identity(root).unwrap_or_else(|_| root.clone());
            loop {
                if registry
                    .project_registry_context_by_alias(&candidate)
                    .await?
                    .is_some()
                {
                    return Ok(Some(InitializeRouteMetadata {
                        project_path: candidate,
                        allow_init: false,
                    }));
                }
                if !candidate.pop() {
                    break;
                }
            }
            match bounded_repository_identity(root, discovery_deadline).await {
                tracedecay_runtime_core::git_discovery::GitRepositoryIdentityOutcome::Resolved(
                    identity,
                ) => {
                    if registry
                        .project_registry_context_by_identity(
                            &identity.worktree_root,
                            Some(&identity.common_dir),
                        )
                        .await?
                        .is_some()
                    {
                        return Ok(Some(InitializeRouteMetadata {
                            project_path: identity.worktree_root,
                            allow_init: false,
                        }));
                    }
                }
                tracedecay_runtime_core::git_discovery::GitRepositoryIdentityOutcome::NotRepository => {}
                tracedecay_runtime_core::git_discovery::GitRepositoryIdentityOutcome::Unknown(
                    reason,
                ) => return Err(repository_discovery_deferred(root, reason)),
            }
        }
    }
    for root in roots {
        let repository_identity = bounded_repository_identity(&root, discovery_deadline).await;
        if let tracedecay_runtime_core::git_discovery::GitRepositoryIdentityOutcome::Unknown(
            reason,
        ) = &repository_identity
        {
            // Deferred is uncertainty, not a decided root, never fall through
            // to discover_project_root / Resolved admission.
            return Err(repository_discovery_deferred(&root, *reason));
        }
        if let Some(project_path) = profile.discover_project_root(&root) {
            return Ok(Some(InitializeRouteMetadata {
                project_path,
                allow_init: false,
            }));
        }
        match repository_identity {
            tracedecay_runtime_core::git_discovery::GitRepositoryIdentityOutcome::Resolved(
                identity,
            ) => {
                // An initialize route has no retained configuration authority.
                // A fresh repo with no published snapshot follows the schema
                // default (auto-init enabled), not fail-closed: treating a
                // missing snapshot as "disabled" contradicted the config
                // default and left explicit initialize-roots repos unable to
                // open at all.
                let allow_init = tracedecay_project::config::cached_runtime_configuration(
                    profile.data_dir(),
                    &identity.worktree_root,
                )
                .map_or_else(
                    |_| tracedecay_configuration::SyncConfig::default().auto_init,
                    |configuration| configuration.config().sync.auto_init,
                );
                return Ok(Some(InitializeRouteMetadata {
                    project_path: identity.worktree_root,
                    allow_init,
                }));
            }
            tracedecay_runtime_core::git_discovery::GitRepositoryIdentityOutcome::NotRepository => {
            }
            tracedecay_runtime_core::git_discovery::GitRepositoryIdentityOutcome::Unknown(_) => {}
        }
    }
    Ok(None)
}

/// Parent deadline for one daemon/MCP composition edge's repository discovery.
pub(super) fn repository_discovery_parent_deadline()
-> tracedecay_runtime_core::cancellation::MonotonicDeadline {
    tracedecay_runtime_core::cancellation::MonotonicDeadline::at(
        std::time::Instant::now() + super::REPOSITORY_DISCOVERY_DEADLINE,
    )
}

#[tracing::instrument(
    name = "daemon.engine.proxy.repository_identity",
    level = "trace",
    skip_all
)]
pub(super) async fn bounded_repository_identity(
    path: &Path,
    deadline: tracedecay_runtime_core::cancellation::MonotonicDeadline,
) -> tracedecay_runtime_core::git_discovery::GitRepositoryIdentityOutcome {
    tracedecay_runtime_core::git_discovery::discover_repository_identity(
        path,
        deadline,
        &tracedecay_runtime_core::cancellation::CancellationToken::new(),
    )
    .await
}

/// A deadline-limited discovery is uncertainty, not failure: the route stays
/// unresolved and the caller retries within its own budget, exactly like a
/// warming project open. Spawn and probe failures are terminal because retrying
/// them until the caller's budget expires only hides the actionable error.
///
/// A deferral names the checkout whose walk is blocked and when to come back.
/// The in-flight identity slot is optional: a probe can be parked in `open()`
/// without that slot, and the refusal still has to name the path so status
/// and doctor can tell this project from every other one.
pub(super) fn repository_discovery_deferred(
    path: &Path,
    reason: tracedecay_runtime_core::git_discovery::GitDiscoveryUnknown,
) -> TraceDecayError {
    let deferred = matches!(
        reason,
        tracedecay_runtime_core::git_discovery::GitDiscoveryUnknown::DeadlineExceeded
    );
    let progress = if deferred {
        let retry_after_ms = super::REPOSITORY_DISCOVERY_DEADLINE.as_millis();
        let blocked = format!("repository discovery blocked on {}", path.display());
        match tracedecay_runtime_core::git_discovery::identity_resolution_elapsed(path) {
            Some(elapsed) => format!(
                "; {blocked} for {:.1}s; retry after {retry_after_ms}ms",
                elapsed.as_secs_f64()
            ),
            None => format!("; {blocked}; retry after {retry_after_ms}ms"),
        }
    } else {
        String::new()
    };
    let detail = format!(
        "repository discovery for '{}' is deferred ({reason:?}){progress}; the project route {}",
        path.display(),
        if deferred {
            PROJECT_WARMING_RETRY_HINT
        } else {
            "cannot be resolved"
        }
    );
    if deferred {
        TraceDecayError::project_route(REPOSITORY_DISCOVERY_DEFERRED_REASON_CODE, true, detail)
    } else {
        TraceDecayError::Config { message: detail }
    }
}

async fn write_proxy_request_result(
    request: &DaemonProxyRequest<'_>,
    result: Result<Vec<String>>,
    writer: &mut impl McpTransportWriter,
) -> Result<ProxyInitializeMetadata> {
    match result {
        Ok(responses) => {
            let metadata =
                proxy_initialize_metadata_for_request(request.parsed.as_ref(), &responses);
            for response in responses {
                writer.write_line(&response).await?;
                if !response.ends_with('\n') {
                    writer.write_line("\n").await?;
                }
            }
            writer.flush().await?;
            Ok(metadata)
        }
        Err(err) => {
            if let Some(response) = daemon_proxy_error_response(request.parsed.as_ref(), &err) {
                let json_line = serde_json::to_string(&response)?;
                writer.write_line(&json_line).await?;
                writer.write_line("\n").await?;
                writer.flush().await?;
            } else {
                log_daemon_event(
                    "daemon_proxy_drop",
                    &[
                        ("outcome", "dropped_notification".to_string()),
                        ("error", err.to_string()),
                    ],
                );
            }
            Ok(ProxyInitializeMetadata::default())
        }
    }
}

#[cfg(test)]
#[cfg(unix)]
pub(crate) async fn send_daemon_request_line(
    socket_path: &Path,
    handshake: &DaemonHandshake,
    line: &str,
) -> Result<Vec<String>> {
    send_daemon_request_line_with_liveness_poll(
        socket_path,
        handshake,
        line,
        DAEMON_TOOL_LIVENESS_POLL_INTERVAL,
        None,
    )
    .await
}

fn responses_are_retryable_for_request(
    request: &DaemonProxyRequest<'_>,
    responses: &[String],
) -> bool {
    let [response] = responses else {
        return false;
    };
    let Ok(response) = serde_json::from_str::<serde_json::Value>(response) else {
        return false;
    };
    let Some(error) = response.get("error") else {
        return false;
    };
    if error
        .pointer("/data/retryable")
        .and_then(serde_json::Value::as_bool)
        != Some(true)
    {
        return false;
    }
    if json_rpc_error_is_project_open_retryable(error) {
        return true;
    }
    if error
        .pointer("/data/reason_code")
        .and_then(serde_json::Value::as_str)
        != Some(PROJECT_SERVER_RESPONSE_REVOKED_REASON_CODE)
    {
        return false;
    }
    // A retired response may follow a committed effect. Each connection has a
    // new request scope, so only canonical reads can be replayed here.
    request_tool_name(request.parsed.as_ref()).is_some_and(|tool| {
        tracedecay_mcp::tools::binding::mcp_dispatch_contract(&tool)
            .is_ok_and(tracedecay_tool_catalog::McpDispatchContractV1::read_only)
    })
}

/// Sends one host request and fits the daemon's answer to this session's tool
/// surface; a call to a stubbed tool also hydrates its full schema, a
/// repeated identical read answers with a pointer, and a near-repeat of a
/// recent tool call carries a hint.
async fn send_host_request(
    surface: &mut ToolSurface,
    repeated_queries: &mut RepeatedQueries,
    repeat_reads: Option<&mut RepeatReads>,
    socket_path: &Path,
    handshake: &DaemonHandshake,
    request: &DaemonProxyRequest<'_>,
    cancellation: &mut tokio::sync::watch::Receiver<Option<String>>,
) -> Result<Vec<String>> {
    let mut responses =
        send_daemon_request_with_project_open_retry(socket_path, handshake, request, cancellation)
            .await?;
    fit_host_responses(
        surface,
        repeated_queries,
        repeat_reads,
        request,
        &mut responses,
    );
    Ok(responses)
}

fn fit_host_responses(
    surface: &mut ToolSurface,
    repeated_queries: &mut RepeatedQueries,
    repeat_reads: Option<&mut RepeatReads>,
    request: &DaemonProxyRequest<'_>,
    responses: &mut Vec<String>,
) {
    surface.rewrite(request.parsed.as_ref(), responses);
    surface.hydrate_called_stub(request.parsed.as_ref(), responses);
    let pointed = repeat_reads
        .is_some_and(|repeat_reads| repeat_reads.rewrite(request.parsed.as_ref(), responses));
    repeated_queries.rewrite(request.parsed.as_ref(), responses, pointed);
}

/// The host's `initialize` whose initialize-root route the daemon could not
/// resolve yet, kept so the route is retried before each later project call.
type DeferredInitializeRoute = Option<String>;

/// [`send_host_request`] for a session that may route by its `initialize`
/// roots.
///
/// The `initialize` answer is static, but resolving its roots runs Git
/// discovery, which a just-restarted daemon may still be blocked on. Retrying
/// that deferral for the project-open grace outlasts an MCP host's connect
/// timeout, and a host that sees `initialize` fail caches the whole server as
/// failed. So a deferred route answers the host with the unrouted static
/// `initialize`, and each later project call first retries the route: it is
/// served once the route resolves, and until then answered with the daemon's
/// own typed retryable error rather than served for a project the host did
/// not name. Bootstrap methods (`tools/list`, acknowledgements) are never held.
#[allow(clippy::too_many_arguments)]
async fn send_routed_host_request(
    surface: &mut ToolSurface,
    repeated_queries: &mut RepeatedQueries,
    repeat_reads: Option<&mut RepeatReads>,
    socket_path: &Path,
    handshake: &mut DaemonHandshake,
    deferred_route: &mut DeferredInitializeRoute,
    request: &DaemonProxyRequest<'_>,
    cancellation: &mut tokio::sync::watch::Receiver<Option<String>>,
) -> Result<Vec<String>> {
    let method = request
        .parsed
        .as_ref()
        .map(|parsed| classify_mcp_method(&parsed.method));
    if method == Some(McpMethod::Initialize) {
        *deferred_route = None;
        if handshake.allow_initialize_root_routing {
            let mut responses =
                send_daemon_request(socket_path, handshake, request, cancellation).await?;
            if cancellation.borrow().is_none()
                && responses_are_retryable_for_request(request, &responses)
            {
                *deferred_route = Some(request.raw.clone().into_owned());
                let mut unrouted = handshake.clone();
                unrouted.allow_initialize_root_routing = false;
                responses = send_daemon_request_with_project_open_retry(
                    socket_path,
                    &unrouted,
                    request,
                    cancellation,
                )
                .await?;
            }
            fit_host_responses(
                surface,
                repeated_queries,
                repeat_reads,
                request,
                &mut responses,
            );
            return Ok(responses);
        }
    } else if let Some(initialize) = deferred_route.clone()
        && !matches!(
            method,
            Some(McpMethod::InitializedAck | McpMethod::TrivialAck | McpMethod::ToolsList)
        )
    {
        let initialize = DaemonProxyRequest::new(&initialize);
        let (_no_cancellation, mut route_cancellation) = tokio::sync::watch::channel(None);
        // A transport failure here is left to the request's own send, which
        // reports it under the request's id.
        if let Ok(responses) =
            send_daemon_request(socket_path, handshake, &initialize, &mut route_cancellation).await
        {
            if responses_are_retryable_for_request(&initialize, &responses) {
                if let Some(deferral) = rekeyed_route_deferral(request, &responses) {
                    return Ok(vec![deferral]);
                }
            } else {
                apply_proxy_initialize_metadata(
                    handshake,
                    proxy_initialize_metadata_for_request(initialize.parsed.as_ref(), &responses),
                );
                *deferred_route = None;
            }
        }
    }
    send_host_request(
        surface,
        repeated_queries,
        repeat_reads,
        socket_path,
        handshake,
        request,
        cancellation,
    )
    .await
}

/// The daemon's route-deferral error, answered under `request`'s own id.
/// `None` for a notification, which has no id to answer.
fn rekeyed_route_deferral(
    request: &DaemonProxyRequest<'_>,
    responses: &[String],
) -> Option<String> {
    let id = request.parsed.as_ref()?.id.clone()?;
    let error = serde_json::from_str::<serde_json::Value>(responses.first()?)
        .ok()?
        .get("error")?
        .clone();
    serde_json::to_string(&serde_json::json!({"jsonrpc": "2.0", "id": id, "error": error}))
        .ok()
        .map(|line| format!("{line}\n"))
}

#[tracing::instrument(name = "daemon.engine.proxy.request_retry", level = "trace", skip_all)]
async fn send_daemon_request_with_project_open_retry(
    socket_path: &Path,
    handshake: &DaemonHandshake,
    request: &DaemonProxyRequest<'_>,
    cancellation: &mut tokio::sync::watch::Receiver<Option<String>>,
) -> Result<Vec<String>> {
    let deadline = Instant::now() + PROJECT_OPEN_RETRY_GRACE;
    let mut responses = send_daemon_request(socket_path, handshake, request, cancellation).await?;
    while cancellation.borrow().is_none()
        && responses_are_retryable_for_request(request, &responses)
    {
        let Some(remaining) = deadline
            .checked_duration_since(Instant::now())
            .filter(|remaining| !remaining.is_zero())
        else {
            break;
        };
        tokio::time::sleep(remaining.min(PROJECT_OPEN_RETRY_INTERVAL)).await;
        if cancellation.borrow().is_some() {
            break;
        }
        responses = send_daemon_request(socket_path, handshake, request, cancellation).await?;
    }
    Ok(responses)
}

#[cfg(test)]
#[cfg(unix)]
pub(crate) async fn send_daemon_request_line_with_liveness_poll(
    socket_path: &Path,
    handshake: &DaemonHandshake,
    line: &str,
    liveness_poll_interval: Duration,
    client_deadline: Option<DaemonClientDeadline>,
) -> Result<Vec<String>> {
    let request = DaemonProxyRequest::new(line);
    let (_cancellation_tx, mut cancellation_rx) = tokio::sync::watch::channel(None);
    send_daemon_request_with_liveness_poll(
        socket_path,
        handshake,
        &request,
        liveness_poll_interval,
        client_deadline,
        &mut cancellation_rx,
    )
    .await
}

async fn send_daemon_request(
    socket_path: &Path,
    handshake: &DaemonHandshake,
    request: &DaemonProxyRequest<'_>,
    cancellation: &mut tokio::sync::watch::Receiver<Option<String>>,
) -> Result<Vec<String>> {
    send_daemon_request_with_liveness_poll(
        socket_path,
        handshake,
        request,
        DAEMON_TOOL_LIVENESS_POLL_INTERVAL,
        None,
        cancellation,
    )
    .await
}

#[tracing::instrument(name = "daemon.engine.proxy.request", level = "trace", skip_all)]
async fn send_daemon_request_with_liveness_poll(
    socket_path: &Path,
    handshake: &DaemonHandshake,
    request: &DaemonProxyRequest<'_>,
    liveness_poll_interval: Duration,
    client_deadline: Option<DaemonClientDeadline>,
    cancellation: &mut tokio::sync::watch::Receiver<Option<String>>,
) -> Result<Vec<String>> {
    let request_id = request
        .parsed
        .as_ref()
        .and_then(|request| request.id.clone());
    let request_label = request
        .parsed
        .as_ref()
        .map_or("daemon request", |request| request.method.as_str())
        .to_string();
    let profile_root = &handshake.client_identity.profile_root;
    let (connection, stream) = DaemonClientDeadline::run_optional(
        client_deadline,
        "connect",
        &request_label,
        connect_to_current_daemon_within(profile_root, socket_path, client_deadline),
    )
    .await?;
    let (reader, mut writer) = stream.into_split();
    let mut reader = tracedecay_framing::BoundedLineReader::new(tokio::io::BufReader::new(reader));

    let write = async {
        write_daemon_preamble(&mut writer, &connection, handshake).await?;
        writer.write_all(request.raw.as_bytes()).await?;
        if !request.raw.ends_with('\n') {
            writer.write_all(b"\n").await?;
        }
        writer.flush().await?;
        Ok(())
    };
    let written =
        DaemonClientDeadline::run_optional(client_deadline, "write", &request_label, write);
    tracedecay_daemon_protocol::refusal_behind_failed_write(written.await, &mut reader, handshake)
        .await?;

    let mut responses = Vec::new();
    let mut matched_response = request_id.is_none();
    let mut cancellation_open = true;
    loop {
        let read = next_daemon_response_line(
            &mut reader,
            &connection,
            &request_label,
            liveness_poll_interval,
        );
        let read =
            DaemonClientDeadline::run_optional(client_deadline, "read", &request_label, read);
        let response_line =
            read_forwarding_cancellation(read, cancellation, &mut cancellation_open, &mut writer)
                .await?;
        let Some(response_line) = response_line else {
            break;
        };
        if response_line.trim().is_empty() {
            continue;
        }
        if let Some(refusal) =
            tracedecay_daemon_protocol::DaemonHandshakeRefusal::from_line(&response_line)
        {
            return Err(tracedecay_daemon_protocol::handshake_refusal_error(
                &refusal, handshake,
            ));
        }
        let is_matching_response =
            DaemonClientDeadline::run_optional(client_deadline, "decode", &request_label, async {
                Ok(request_id.as_ref().is_some_and(|id| {
                    serde_json::from_str::<serde_json::Value>(&response_line)
                        .ok()
                        .and_then(|value| value.get("id").cloned())
                        .as_ref()
                        == Some(id)
                }))
            })
            .await?;
        responses.push(format!("{response_line}\n"));
        if is_matching_response {
            matched_response = true;
            break;
        }
    }
    if !matched_response {
        return Err(TraceDecayError::Config {
            message: "daemon closed the connection after the request was sent but before returning a matching response; the outcome is unknown and the request was not retried"
                .to_string(),
        });
    }
    Ok(responses)
}

/// Cancellation belongs to the running request's RMCP connection, so it is
/// written there while the response read stays alive.
async fn read_forwarding_cancellation<W>(
    read: impl Future<Output = Result<Option<String>>>,
    cancellation: &mut tokio::sync::watch::Receiver<Option<String>>,
    cancellation_open: &mut bool,
    writer: &mut W,
) -> Result<Option<String>>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    tokio::pin!(read);
    loop {
        tokio::select! {
            response = &mut read => return response,
            changed = cancellation.changed(), if *cancellation_open => {
                if changed.is_err() {
                    *cancellation_open = false;
                    continue;
                }
                let notification = cancellation.borrow_and_update().clone();
                if let Some(notification) = notification {
                    writer.write_all(notification.as_bytes()).await?;
                    if !notification.ends_with('\n') {
                        writer.write_all(b"\n").await?;
                    }
                    writer.flush().await?;
                }
            }
        }
    }
}

/// Extracts the daemon's advertised version from a proxied `initialize`
/// response (`result.serverInfo.version`).
#[cfg(test)]
#[cfg(unix)]
pub(crate) fn proxy_initialize_metadata(
    request_line: &str,
    responses: &[String],
) -> ProxyInitializeMetadata {
    let request = DaemonProxyRequest::new(request_line);
    proxy_initialize_metadata_for_request(request.parsed.as_ref(), responses)
}

fn proxy_initialize_metadata_for_request(
    request: Option<&JsonRpcRequest>,
    responses: &[String],
) -> ProxyInitializeMetadata {
    let Some(request) = request else {
        return ProxyInitializeMetadata::default();
    };
    if request.method != "initialize" {
        return ProxyInitializeMetadata::default();
    }
    let mut metadata = ProxyInitializeMetadata::default();
    for line in responses {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if metadata.daemon_version.is_none() {
            metadata.daemon_version = value
                .pointer("/result/serverInfo/version")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string);
        }
        metadata.tool_list_changed |= value
            .pointer("/result/capabilities/tools/listChanged")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        if metadata.route.is_none() {
            metadata.route = value
                .pointer("/result/_meta/tracedecayInitializeRoute")
                .cloned()
                .and_then(|route| serde_json::from_value(route).ok());
        }
    }
    metadata
}

fn daemon_proxy_error_response(
    request: Option<&JsonRpcRequest>,
    err: &TraceDecayError,
) -> Option<JsonRpcResponse> {
    let request = request?;
    request.id.clone().map(|id| {
        JsonRpcResponse::error(
            id,
            ErrorCode::InternalError,
            format!("TraceDecay daemon connection failed: {err}"),
        )
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{DaemonProxyRequest, responses_are_retryable_for_request};

    #[test]
    fn project_open_retry_accepts_warming_and_capacity_errors() {
        let request = DaemonProxyRequest::new(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#);
        let retryable = [
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "error": {
                    "code": -32603,
                    "message": "project is warming in the background; retry the same tool shortly",
                    "data": {
                        "reason_code": "project_warming",
                        "retryable": true,
                        "detail": "project is warming in the background; retry the same tool shortly",
                        "kind": "project_warming"
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "error": {
                    "code": -32603,
                    "message": "daemon project open task capacity reached",
                    "data": {
                        "reason_code": "project_open_task_capacity_reached",
                        "kind": "project_open_task_capacity_reached",
                        "retryable": true,
                        "capacity": 8
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "error": {
                    "code": -32603,
                    "message": "daemon project server capacity reached",
                    "data": {
                        "reason_code": "project_server_capacity_reached",
                        "kind": "project_server_capacity_reached",
                        "retryable": true,
                        "capacity": 8
                    }
                }
            }),
        ];

        for response in retryable {
            assert!(responses_are_retryable_for_request(
                &request,
                &[response.to_string()]
            ));
        }
        assert!(!responses_are_retryable_for_request(
            &request,
            &[json!({
                "jsonrpc": "2.0",
                "id": 4,
                "error": {
                    "code": -32603,
                    "message": "permanent project open failure",
                    "data": {
                        "kind": "project_open_failed",
                        "retryable": false
                    }
                }
            })
            .to_string()]
        ));
        assert!(
            !responses_are_retryable_for_request(
                &request,
                &[json!({
                    "jsonrpc": "2.0",
                    "id": 5,
                    "error": {
                        "code": -32603,
                        "message": "daemon project server capacity reached",
                        "data": {
                            "kind": "project_server_capacity_reached",
                            "retryable": true,
                            "capacity": 8
                        }
                    }
                })
                .to_string()]
            ),
            "capacity prose and kind without reason_code must not decide proxy retry"
        );
    }

    #[test]
    fn retired_responses_require_read_only_contract_and_retry_permission() {
        assert!(
            !tracedecay_mcp::tools::binding::mcp_dispatch_contract("tracedecay_fact_store_curate")
                .expect("curation has a canonical dispatch contract")
                .read_only()
        );
        for (tool, reason, retryable, expected) in [
            (
                "tracedecay_search",
                "project_server_response_revoked",
                true,
                true,
            ),
            (
                "tracedecay_fact_store_curate",
                "project_server_response_revoked",
                true,
                false,
            ),
            (
                "unknown_tool",
                "project_server_response_revoked",
                true,
                false,
            ),
            (
                "tracedecay_search",
                "project_server_response_revoked",
                false,
                false,
            ),
            (
                "tracedecay_search",
                "tool_dispatch_effect_unknown",
                false,
                false,
            ),
            ("tracedecay_search", "tool_dispatch_cancelled", false, false),
        ] {
            let line = json!({
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": { "name": tool, "arguments": {} },
            })
            .to_string();
            let response = json!({
                "jsonrpc": "2.0", "id": 1,
                "error": {
                    "code": -32603, "message": "route refusal",
                    "data": { "reason_code": reason, "retryable": retryable },
                },
            })
            .to_string();
            assert_eq!(
                responses_are_retryable_for_request(&DaemonProxyRequest::new(&line), &[response]),
                expected,
                "{tool}: {reason}, retryable={retryable}",
            );
        }
    }

    /// The post-disconnect drain must never cut short work the daemon is still
    /// entitled to be doing, a batch client closes stdin immediately, so every
    /// one of its requests drains under this bound.
    #[test]
    fn disconnect_drain_bound_always_outlives_the_daemon_dispatch_ceiling() {
        use super::{DaemonProxyRequest, disconnect_drain_bound, request_tool_name};

        let long = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "tracedecay_run_affected_tests", "arguments": {} }
        })
        .to_string();
        let interactive = json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": { "name": "tracedecay_context", "arguments": {} }
        })
        .to_string();
        let non_tool = json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }).to_string();
        let long = DaemonProxyRequest::new(&long);
        let interactive = DaemonProxyRequest::new(&interactive);
        let non_tool = DaemonProxyRequest::new(&non_tool);

        for line in [&long, &interactive] {
            let tool =
                request_tool_name(line.parsed.as_ref()).expect("a tools/call names its tool");
            let ceiling = tracedecay_mcp::tools::binding::canonical_tool_dispatch_ceiling(&tool)
                .expect("every tool has a dispatch ceiling");
            assert!(
                disconnect_drain_bound(line) > ceiling,
                "{tool}: the drain must outlive the daemon's own ceiling"
            );
        }

        // Unnamed methods resolve the unnamed-tool default
        // (`tool_dispatch_ceiling("")`), not a named catalog tool such as
        // `tracedecay_context`. The drain must outlive that resolved ceiling,
        // the longest bound that actually applies to this request, rather
        // than a hardcoded catalog value.
        assert_eq!(request_tool_name(non_tool.parsed.as_ref()), None);
        let unnamed_ceiling = tracedecay_mcp::tools::dispatch_ceiling::tool_dispatch_ceiling("");
        assert!(
            disconnect_drain_bound(&non_tool) > unnamed_ceiling,
            "tools/list must drain past the unnamed-tool default ceiling {unnamed_ceiling:?}"
        );

        // A tool the daemon lets run longer drains for longer.
        assert!(disconnect_drain_bound(&long) > disconnect_drain_bound(&interactive));
    }
}
