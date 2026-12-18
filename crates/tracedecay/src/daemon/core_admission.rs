//! Daemon client admission: shared client deadlines, capacity admission, and
//! typed saturation rejections.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracedecay_daemon_protocol::{
    BrokerStream, DaemonAuthPreface, DaemonHandshake, parse_daemon_invocation_request,
};

use super::AuthenticatedFirstRequest;
use crate::daemon::branch_admin::StoreAdministration;
use crate::daemon::core_handshake::binary_version;
use crate::daemon::wire_io::{read_line_handling_wire_oversized, write_daemon_response};
use tracedecay_contracts::ApplicationProblem;
use tracedecay_daemon_protocol::DAEMON_SHUTDOWN_METHOD;
use tracedecay_domain::errors::Result;
use tracedecay_mcp::ErrorCode;
use tracedecay_mcp::server::{McpMethod, classify_mcp_method};
use tracedecay_mcp::{BrokerStreamTransport, JsonRpcResponse};
use tracedecay_runtime_core::logging::log_daemon_event;
use tracedecay_runtime_core::native_runtime;
use tracedecay_runtime_core::weak_registry::WeakRegistry;

pub(crate) const MAX_CONCURRENT_DAEMON_CLIENTS: usize = 64;
pub(crate) const RESERVED_DAEMON_CONTROL_CLIENTS: usize = 4;
/// Allows one proxy meaningful parallelism while preventing it from occupying
/// more than 8 of the 60 general slots.
pub(crate) const MAX_CONCURRENT_REQUESTS_PER_DAEMON_CLIENT: usize = 8;
pub(crate) const DAEMON_SATURATION_RESPONSE_DEADLINE: Duration = Duration::from_millis(250);

/// One monotonic wall-clock budget shared across daemon client connect, write,
/// read, and decode stages. Outer CLI wrappers pass their Instant so a timeout
/// cancels the in-flight stage rather than starting a fresh Duration clock.
#[derive(Clone, Copy, Debug)]
pub(crate) struct DaemonClientDeadline {
    started: Instant,
    deadline: Instant,
}

impl DaemonClientDeadline {
    pub(crate) fn until(deadline: Instant) -> Result<Self> {
        let started = Instant::now();
        if started >= deadline {
            return Err(tracedecay_daemon_protocol::daemon_response_stalled(
                Duration::ZERO,
            ));
        }
        Ok(Self { started, deadline })
    }

    pub(crate) fn remaining(&self) -> Result<Duration> {
        self.deadline
            .checked_duration_since(Instant::now())
            .filter(|remaining| !remaining.is_zero())
            .ok_or_else(|| {
                tracedecay_daemon_protocol::daemon_response_stalled(self.started.elapsed())
            })
    }

    pub(crate) async fn run<F, T>(
        &self,
        stage: &'static str,
        request_label: &str,
        fut: F,
    ) -> Result<T>
    where
        F: std::future::Future<Output = Result<T>>,
    {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(remaining, fut).await {
            Ok(result) => result,
            Err(_) => Err(tracedecay_daemon_protocol::daemon_response_stalled_during(
                stage,
                request_label,
                self.started.elapsed(),
            )),
        }
    }

    /// Run one client stage under `deadline` when the caller carries one.
    pub(crate) async fn run_optional<F, T>(
        deadline: Option<Self>,
        stage: &'static str,
        request_label: &str,
        fut: F,
    ) -> Result<T>
    where
        F: std::future::Future<Output = Result<T>>,
    {
        match deadline {
            Some(deadline) => deadline.run(stage, request_label, fut).await,
            None => fut.await,
        }
    }
}

#[derive(Clone)]
pub(crate) struct DaemonClientAdmission {
    general_permits: Arc<tokio::sync::Semaphore>,
    reserved_permits: Arc<tokio::sync::Semaphore>,
    capacity: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DaemonClientAdmissionClass {
    General,
    ReservedControl,
}

/// The admission slot one accepted connection currently holds.
///
/// Live defect this exists for: the 60 general admission slots were held by
/// requests *parked* on warm-up, on the writer gate, or on a generation decode
/// while the reader pool sat completely idle. Every arriving request, including
/// tools that need no generation at all, was then shed with the retryable
/// `bulk_capacity_reached`. Admission must bound concurrent *work*, and a
/// request asleep on a barrier is not work.
///
/// The permit therefore lives here behind a lock instead of inside the connection
/// future, so [`park_admission`] can take it out for the duration of a park and
/// put it back afterwards.
pub(crate) struct ParkableConnectionAdmission {
    permits: Arc<tokio::sync::Semaphore>,
    held: std::sync::Mutex<Option<tokio::sync::OwnedSemaphorePermit>>,
}

impl tracedecay_code_index_runtime::AdmissionParkLeaseV1 for ParkableConnectionAdmission {
    fn release(&self) -> bool {
        ParkableConnectionAdmission::release(self)
    }

    fn reacquire(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(ParkableConnectionAdmission::reacquire(self))
    }
}

impl ParkableConnectionAdmission {
    fn new(
        permits: Arc<tokio::sync::Semaphore>,
        permit: tokio::sync::OwnedSemaphorePermit,
    ) -> Self {
        Self {
            permits,
            held: std::sync::Mutex::new(Some(permit)),
        }
    }

    /// Surrender the slot. Reports whether this call is the one that released it,
    /// so a nested park leaves the outer park's re-acquisition as the only one.
    fn release(&self) -> bool {
        self.held
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .is_some()
    }

    /// Re-take a slot after the park ended.
    ///
    /// The wait is fair and unbounded on purpose. It cannot deadlock: no park in
    /// this daemon completes by way of another *admitted* request, project opens
    /// and generation rebuilds run on their own background tasks, so the permits
    /// this caller waits on are held only by requests that are actively finishing.
    /// Tokio hands a released permit to a queued waiter before any newly arriving
    /// `try_acquire`, so a request resuming from a park is served ahead of a fresh
    /// connection rather than being starved by the load that made it park.
    async fn reacquire(&self) {
        let Ok(permit) = Arc::clone(&self.permits).acquire_owned().await else {
            return;
        };
        let mut held = self
            .held
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if held.is_none() {
            *held = Some(permit);
        }
    }
}

tokio::task_local! {
    static CONNECTION_ADMISSION: Arc<ParkableConnectionAdmission>;
}

async fn with_dual_connection_admission_scope<F>(
    lease: Arc<ParkableConnectionAdmission>,
    future: F,
) -> F::Output
where
    F: Future,
{
    let runtime_lease: Arc<dyn tracedecay_code_index_runtime::AdmissionParkLeaseV1> = lease.clone();
    CONNECTION_ADMISSION
        .scope(
            lease,
            tracedecay_code_index_runtime::CONNECTION_ADMISSION.scope(runtime_lease, future),
        )
        .await
}

/// Run `future` without holding a general admission slot across a long park.
///
/// Wrap the wait, never the work. The grace, release, and reacquire live in
/// [`tracedecay_code_index_runtime::park_admission`], which reads the runtime
/// task-local [`with_dual_connection_admission_scope`] installs beside this
/// module's lease. Nesting is safe, the innermost park that still finds a
/// held permit releases and re-acquires it.
///
/// Outside a connection scope (tests, background tasks, reserved-control
/// clients) this is a transparent passthrough.
pub(crate) async fn park_admission<F>(future: F) -> F::Output
where
    F: std::future::Future,
{
    tracedecay_code_index_runtime::park_admission(future).await
}

/// Serve one accepted connection under its admission permit.
///
/// General clients run inside the parkable scope so every [`park_admission`]
/// site below them can hand the slot back. Reserved-control clients answer
/// catalog and status traffic that touches no barrier, so they simply hold their
/// permit for the connection.
pub(crate) async fn with_connection_admission<F>(permit: DaemonClientPermit, future: F) -> F::Output
where
    F: std::future::Future,
{
    if permit.class == DaemonClientAdmissionClass::General {
        let lease = Arc::clone(&permit.lease);
        return with_dual_connection_admission_scope(lease, async move {
            let _permit = permit;
            future.await
        })
        .await;
    }
    let _permit = permit;
    future.await
}

pub(crate) struct DaemonClientPermit {
    lease: Arc<ParkableConnectionAdmission>,
    class: DaemonClientAdmissionClass,
}

impl DaemonClientPermit {
    pub(crate) fn class(&self) -> DaemonClientAdmissionClass {
        self.class
    }
}

pub(crate) enum DaemonClientAdmissionOutcome {
    Admitted(DaemonClientPermit),
    Saturated(DaemonClientSaturationResponse),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct DaemonClientFairnessKey {
    profile_root: PathBuf,
    global_db_path: PathBuf,
    client_instance_id: String,
}

#[derive(Clone)]
pub(crate) struct DaemonPerClientAdmission {
    /// Weak entries retain no client state after the last in-flight lease.
    /// Reconnects with the same validated process id reuse the live semaphore.
    clients: Arc<WeakRegistry<DaemonClientFairnessKey, tokio::sync::Semaphore>>,
    capacity: usize,
}

#[derive(Debug)]
pub(crate) struct DaemonPerClientPermit {
    _permit: Option<tokio::sync::OwnedSemaphorePermit>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DaemonClientSaturationResponse {
    pub(crate) kind: DaemonClientSaturationKind,
    pub(crate) retryable: bool,
    pub(crate) capacity: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(clippy::enum_variant_names)]
pub(crate) enum DaemonClientSaturationKind {
    ClientCapacityReached,
    PerClientCapacityReached,
    BulkCapacityReached,
}

impl Default for DaemonPerClientAdmission {
    fn default() -> Self {
        Self::new(MAX_CONCURRENT_REQUESTS_PER_DAEMON_CLIENT)
    }
}

impl DaemonPerClientAdmission {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            clients: Arc::new(WeakRegistry::new()),
            capacity,
        }
    }

    pub(crate) fn try_admit(
        &self,
        handshake: &DaemonHandshake,
    ) -> std::result::Result<DaemonPerClientPermit, DaemonClientSaturationResponse> {
        let key = DaemonClientFairnessKey {
            profile_root: handshake.client_identity.profile_root.clone(),
            global_db_path: handshake.client_identity.global_db_path.clone(),
            client_instance_id: handshake.client_instance_id.clone(),
        };
        let capacity = self.capacity;
        let (semaphore, _hit) = self
            .clients
            .get_or_insert_with(key, || Arc::new(tokio::sync::Semaphore::new(capacity)));
        Arc::clone(&semaphore)
            .try_acquire_owned()
            .map(|permit| DaemonPerClientPermit {
                _permit: Some(permit),
            })
            .map_err(|_| DaemonClientSaturationResponse {
                kind: DaemonClientSaturationKind::PerClientCapacityReached,
                retryable: true,
                capacity: self.capacity,
            })
    }

    pub(crate) fn try_admit_request(
        &self,
        handshake: &DaemonHandshake,
        request: &AuthenticatedFirstRequest,
    ) -> std::result::Result<DaemonPerClientPermit, DaemonClientSaturationResponse> {
        if is_reserved_control_request(request) {
            return Ok(DaemonPerClientPermit { _permit: None });
        }
        self.try_admit(handshake)
    }
}

pub(crate) fn valid_client_instance_id(client_instance_id: &str) -> bool {
    let bytes = client_instance_id.as_bytes();
    (bytes.len() == 32
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte)))
        || client_instance_id.strip_prefix("mcp-").is_some_and(|tail| {
            !tail.is_empty() && tail.len() <= 20 && tail.bytes().all(|byte| byte.is_ascii_digit())
        })
}

impl DaemonClientAdmission {
    pub(crate) fn new(capacity: usize) -> Self {
        let reserved = if capacity == 0 {
            0
        } else {
            RESERVED_DAEMON_CONTROL_CLIENTS.min(capacity)
        };
        Self::with_reserved_capacity(capacity, reserved)
    }

    pub(crate) fn with_reserved_capacity(capacity: usize, reserved: usize) -> Self {
        let reserved = reserved.min(capacity);
        Self {
            general_permits: Arc::new(tokio::sync::Semaphore::new(capacity - reserved)),
            reserved_permits: Arc::new(tokio::sync::Semaphore::new(reserved)),
            capacity,
        }
    }

    /// General slots currently free. Test probe for "the park gave its slot
    /// back" and for permit-leak assertions.
    #[cfg(test)]
    pub(crate) fn available_general_permits(&self) -> usize {
        self.general_permits.available_permits()
    }

    pub(crate) fn try_admit(&self) -> DaemonClientAdmissionOutcome {
        if let Ok(permit) = Arc::clone(&self.general_permits).try_acquire_owned() {
            return DaemonClientAdmissionOutcome::Admitted(DaemonClientPermit {
                lease: Arc::new(ParkableConnectionAdmission::new(
                    Arc::clone(&self.general_permits),
                    permit,
                )),
                class: DaemonClientAdmissionClass::General,
            });
        }
        if let Ok(permit) = Arc::clone(&self.reserved_permits).try_acquire_owned() {
            return DaemonClientAdmissionOutcome::Admitted(DaemonClientPermit {
                lease: Arc::new(ParkableConnectionAdmission::new(
                    Arc::clone(&self.reserved_permits),
                    permit,
                )),
                class: DaemonClientAdmissionClass::ReservedControl,
            });
        }
        DaemonClientAdmissionOutcome::Saturated(DaemonClientSaturationResponse {
            kind: DaemonClientSaturationKind::ClientCapacityReached,
            retryable: true,
            capacity: self.capacity,
        })
    }
}

impl DaemonClientSaturationKind {
    /// The refusal's `reason_code`, identical on the JSON-RPC and invocation
    /// wires so a client keys retry on one code whichever path it used.
    fn reason_code(self) -> &'static str {
        match self {
            Self::ClientCapacityReached => "daemon_client_capacity_saturated",
            Self::PerClientCapacityReached => "daemon_per_client_capacity_saturated",
            Self::BulkCapacityReached => "daemon_bulk_capacity_saturated",
        }
    }

    fn detail(self) -> &'static str {
        match self {
            Self::ClientCapacityReached => "daemon client capacity reached",
            Self::PerClientCapacityReached => {
                "daemon per-client capacity reached; retry after this client's active requests finish"
            }
            Self::BulkCapacityReached => {
                "daemon bulk capacity reached; reserved capacity is limited to health and status"
            }
        }
    }
}

impl DaemonClientSaturationResponse {
    pub(crate) fn into_json_rpc_with_id(self, id: serde_json::Value) -> JsonRpcResponse {
        let reason_code = self.kind.reason_code();
        let detail = self.kind.detail();
        JsonRpcResponse::error_with_data(
            id,
            ErrorCode::InternalError,
            detail.to_string(),
            Some(serde_json::json!({
                "reason_code": reason_code,
                "retryable": self.retryable,
                "detail": detail,
                "kind": reason_code,
                "capacity": self.capacity,
            })),
        )
    }
}

fn invocation_saturation_response(
    request_line: &str,
    saturation: &DaemonClientSaturationResponse,
) -> Option<tracedecay_daemon_protocol::DaemonInvocationResponse> {
    let request = parse_daemon_invocation_request(request_line)?.ok()?;
    Some(
        tracedecay_daemon_protocol::DaemonInvocationResponse::application_problem(
            request.request_id,
            ApplicationProblem::saturated(
                saturation.kind.reason_code(),
                "The owning TraceDecay daemon has no request capacity",
            ),
        )
        .closing_stream(),
    )
}

async fn write_invocation_response(
    transport: &mut impl tracedecay_mcp::McpTransport,
    response: &tracedecay_daemon_protocol::DaemonInvocationResponse,
) -> Result<()> {
    transport
        .write_line(&serde_json::to_string(response)?)
        .await?;
    transport.write_line("\n").await?;
    transport.flush().await?;
    Ok(())
}

/// MCP handshake and catalog-discovery methods.
///
/// These are the only requests whose rejection costs a client its entire tool
/// registry rather than one call, so admission treats them as control traffic.
pub(crate) fn is_mcp_discovery_method(method: &str) -> bool {
    matches!(
        classify_mcp_method(method),
        McpMethod::Initialize | McpMethod::InitializedAck | McpMethod::ToolsList
    )
}

pub(crate) fn is_reserved_control_request(request: &AuthenticatedFirstRequest) -> bool {
    if tracedecay_daemon_protocol::parse_daemon_invocation_cancellation_request(request.raw())
        .is_some()
    {
        return true;
    }
    let Some(request) = request.parsed() else {
        return false;
    };
    if request.method == DAEMON_SHUTDOWN_METHOD {
        return request.id.as_ref().is_some_and(|id| !id.is_null());
    }
    // MCP discovery and handshake are reserved, never bulk. They render the
    // immutable tool catalog and touch no store, so they cost O(catalog) and
    // cannot be what saturated the daemon. Rejecting them is uniquely
    // unrecoverable: a host caches `tools/list` for the whole session, so one
    // saturation rejection leaves that client with *zero* tracedecay tools
    // until it restarts, while a rejected `tools/call` is merely retried.
    if is_mcp_discovery_method(&request.method) {
        return true;
    }
    if request.method != "tools/call" {
        return false;
    }
    let Ok((tool_name, _)) =
        crate::daemon::projectless::projectless_tool_call(request.params.as_ref())
    else {
        return false;
    };
    matches!(
        tool_name,
        "tracedecay_status"
            | "tracedecay_storage_status"
            | "tracedecay_runtime"
            | "tracedecay_health"
            | "tracedecay_diagnostics"
            | "tracedecay_diagnose"
            | "tracedecay_memory_status"
            | "tracedecay_lcm_status"
            | "tracedecay_lcm_doctor"
    )
}

#[cfg(any(not(unix), test))]
pub(crate) fn daemon_shutdown_response(
    request: &AuthenticatedFirstRequest,
) -> Option<JsonRpcResponse> {
    let request = request.parsed()?;
    let id = request.id.clone().filter(|id| !id.is_null())?;
    (request.method == DAEMON_SHUTDOWN_METHOD)
        .then(|| JsonRpcResponse::success(id, serde_json::json!({"accepted": true})))
}

pub(crate) async fn reject_reserved_bulk_request(
    transport: &mut impl tracedecay_mcp::McpTransport,
    request: &AuthenticatedFirstRequest,
    capacity: usize,
) -> Result<()> {
    reject_admitted_request(
        transport,
        request,
        DaemonClientSaturationResponse {
            kind: DaemonClientSaturationKind::BulkCapacityReached,
            retryable: true,
            capacity,
        },
    )
    .await
}

#[tracing::instrument(
    name = "daemon.engine.admission.reject_request",
    level = "trace",
    skip_all
)]
pub(crate) async fn reject_admitted_request(
    transport: &mut impl tracedecay_mcp::McpTransport,
    request: &AuthenticatedFirstRequest,
    saturation: DaemonClientSaturationResponse,
) -> Result<()> {
    let outcome = match saturation.kind {
        DaemonClientSaturationKind::ClientCapacityReached => "client_capacity_reached",
        DaemonClientSaturationKind::PerClientCapacityReached => "per_client_capacity_reached",
        DaemonClientSaturationKind::BulkCapacityReached => "bulk_capacity_reached",
    };
    if let Some(response) = invocation_saturation_response(request.raw(), &saturation) {
        write_invocation_response(transport, &response).await?;
    } else {
        // A notification (a well-formed request carrying no id) must never be
        // answered: JSON-RPC 2.0 forbids it, and a stray null-id error frame
        // desynchronizes strict MCP clients mid-handshake. Only an
        // unparseable line falls back to a null-id error, which is the
        // correct reply for a malformed request.
        let notification = request.parsed().is_some_and(|request| request.id.is_none());
        if !notification {
            let request_id = request
                .parsed()
                .and_then(|request| request.id.clone())
                .unwrap_or(serde_json::Value::Null);
            let response = saturation.into_json_rpc_with_id(request_id);
            write_daemon_response(transport, &response).await?;
        }
    }
    log_daemon_event("daemon_client", &[("outcome", outcome.to_string())]);
    Ok(())
}

/// The request line a saturation rejection should answer, or `None` when this
/// connection has already been answered or closed without one.
async fn saturated_request_line(transport: &mut BrokerStreamTransport) -> Result<Option<String>> {
    // A broker client sends an auth preface and a handshake before its
    // JSON-RPC request. Consume those frames so the rejection uses the request
    // ID instead of being discarded as a notification.
    let Some(preface_line) = read_line_handling_wire_oversized(transport).await? else {
        return Ok(None);
    };
    if DaemonAuthPreface::from_line(&preface_line).is_err() {
        super::connection_serving::refuse_unauthenticated_client(transport, binary_version()?)
            .await;
        return Ok(None);
    }
    let Some(handshake_line) = read_line_handling_wire_oversized(transport).await? else {
        return Ok(None);
    };
    let Ok(handshake) = DaemonHandshake::from_line(&handshake_line) else {
        // Saturation is not a reason to hide wire skew. Propagating the parse
        // failure here dropped the socket with the client's pipelined request
        // still unread, which the kernel reports as `Connection reset by peer`
        //, indistinguishable from a daemon crash. Answer with the same typed
        // refusal frame the served path uses (#753).
        super::connection_serving::refuse_unparseable_handshake(
            transport,
            &handshake_line,
            binary_version()?,
        )
        .await;
        return Ok(None);
    };
    if super::connection_serving::refuse_incompatible_handshake(transport, &handshake).await? {
        return Ok(None);
    }
    read_line_handling_wire_oversized(transport).await
}

#[tracing::instrument(
    name = "daemon.engine.admission.reject_saturated",
    level = "trace",
    skip_all
)]
pub(crate) async fn reject_saturated_daemon_client(
    stream: BrokerStream,
    response: DaemonClientSaturationResponse,
) {
    let mut transport = BrokerStreamTransport::new(stream);
    let response = async {
        // `None` means the connection was already answered with a typed
        // handshake refusal, or closed before it sent a request.
        let Some(request_line) = saturated_request_line(&mut transport).await? else {
            return Ok(());
        };
        if let Some(invocation) = invocation_saturation_response(&request_line, &response) {
            write_invocation_response(&mut transport, &invocation).await
        } else {
            let parsed_request = serde_json::from_str::<serde_json::Value>(&request_line).ok();
            let is_notification = parsed_request
                .as_ref()
                .is_some_and(|request| request.is_object() && request.get("id").is_none());
            if is_notification {
                return Ok(());
            }
            let request_id = parsed_request
                .as_ref()
                .and_then(|request| request.get("id"))
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            write_daemon_response(&mut transport, &response.into_json_rpc_with_id(request_id)).await
        }
    };
    match native_runtime::timeout(DAEMON_SATURATION_RESPONSE_DEADLINE, response).await {
        Ok(Ok(())) => log_daemon_event(
            "daemon_client",
            &[("outcome", "client_capacity_reached".to_string())],
        ),
        Ok(Err(error)) => log_daemon_event(
            "daemon_client",
            &[
                ("outcome", "saturation_response_failed".to_string()),
                ("error", error.to_string()),
            ],
        ),
        Err(error) => log_daemon_event(
            "daemon_client",
            &[
                ("outcome", "saturation_response_timeout".to_string()),
                ("error", error.to_string()),
            ],
        ),
    }
}

pub(super) fn coordinated_dashboard_automation_writer(
    administration: StoreAdministration,
) -> tracedecay_dashboard_api::DashboardAutomationWriter {
    Arc::new(move |operation| {
        let administration = administration.clone();
        Box::pin(async move { administration.with_writer(operation).await })
    })
}

#[cfg(test)]
mod saturation_response_tests {
    use super::{
        AuthenticatedFirstRequest, DaemonClientSaturationKind, DaemonClientSaturationResponse,
        reject_admitted_request,
    };
    use tracedecay_contracts::{
        ApplicationProblem, CancellationContext, Deadline, MultiRootScopeSetReadRequestV1,
    };
    use tracedecay_daemon_protocol::{
        DaemonInvocationOutcome, DaemonInvocationRequest, DaemonInvocationResponse,
        DaemonInvocationStream,
    };
    use tracedecay_domain::{ScopeSetId, UtcMicros};
    use tracedecay_mcp::transport::ChannelTransport;
    use tracedecay_runtime_core::native_runtime;

    #[test]
    fn native_admission_refusals_mark_the_stream_closing() {
        let request = DaemonInvocationRequest::multi_root_scope_set_read(
            "request.admission.saturated",
            MultiRootScopeSetReadRequestV1::new(
                ScopeSetId::new("scope-set.absent").expect("scope set id"),
            )
            .expect("scope set read"),
            UtcMicros(1),
            Deadline::new(UtcMicros(5_000_000)).expect("deadline"),
            CancellationContext::active("cancel.admission.saturated").expect("cancellation"),
        );
        let first_request = AuthenticatedFirstRequest::new(
            serde_json::to_string(&request).expect("invocation wire"),
        );
        for (kind, reason) in [
            (
                DaemonClientSaturationKind::ClientCapacityReached,
                "daemon_client_capacity_saturated",
            ),
            (
                DaemonClientSaturationKind::PerClientCapacityReached,
                "daemon_per_client_capacity_saturated",
            ),
            (
                DaemonClientSaturationKind::BulkCapacityReached,
                "daemon_bulk_capacity_saturated",
            ),
        ] {
            let (mut transport, _input, mut output) = ChannelTransport::new();
            native_runtime::block_on(reject_admitted_request(
                &mut transport,
                &first_request,
                DaemonClientSaturationResponse {
                    kind,
                    retryable: true,
                    capacity: 1,
                },
            ))
            .expect("native runtime runs the admission refusal")
            .expect("admission refusal reaches the client");
            let wire: String = std::iter::from_fn(|| output.try_recv().ok()).collect();
            let response: DaemonInvocationResponse =
                serde_json::from_str(&wire).expect("native saturation refusal");
            assert_eq!(response.request_id, request.request_id);
            assert_eq!(response.stream, DaemonInvocationStream::Closing);
            let DaemonInvocationOutcome::ApplicationProblem { problem } = response.outcome else {
                panic!("admission saturation must remain a typed application problem");
            };
            assert_eq!(
                problem,
                ApplicationProblem::saturated(
                    reason,
                    "The owning TraceDecay daemon has no request capacity",
                )
            );
        }
    }
}
