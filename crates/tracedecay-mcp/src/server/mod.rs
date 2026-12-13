//! Transport-owned MCP request protocol and dispatch envelope.

mod connection;
mod dispatch;
mod live_transcript_refresh;
mod project_host_admission_replay;
mod protocol;
mod read_coalescing;
mod rmcp;
mod session;
mod settlement;

pub use crate::lifecycle::{
    McpBackgroundTaskOwner, ProjectServerResponseLifecycle, StartupCatchUpMachineV1,
};
pub use connection::{
    McpConnectionContext, McpConnectionState, McpResponseLease, await_route_with_cancellation,
};
pub use dispatch::{
    McpDispatchParams, McpDispatchRequest, ToolCallParams, dispatch_is_independent_read,
    needs_lazy_sync_before_dispatch,
};
pub use live_transcript_refresh::{
    LiveTranscriptRefreshJoin, hook_ingest_refresh_session, join_hook_ingest_refresh,
    join_required_live_transcript_refresh,
};
pub use project_host_admission_replay::{
    ProjectHostAdmissionReplayTask, ProjectHostAdmissionReplayWorker,
};
pub use protocol::{
    McpMethod, classify_mcp_method, initialize_result, local_path_from_mcp_root_uri,
    negotiate_protocol_version, request_protocol_version, resources_list_result, speaks_2026_07_28,
    stamp_2026_07_28_result,
};
pub use read_coalescing::{
    IdenticalReadCoalescer, ReadCoalescingSnapshot, ReadFlight, ReadFlightClaim, ReadFlightLeader,
    tool_allows_identical_read_coalescing,
};
pub use rmcp::{
    RmcpConnectionAdapter, RmcpInitializeResponseDecorator, RmcpSelectedProjectResponseAuthority,
    attach_stateless_request_context, await_dispatch_with_cancellation, opens_rmcp_session,
    project_server_retired_error, rmcp_response_result,
};
pub use session::MAX_PENDING_REQUESTS;
pub use settlement::{
    ApplicationCancellationRegistration, DispatchControl, DispatchControlRequest, DispatchFailure,
    DispatchSettlement, DispatchToolPolicy, PreparedDispatchControl, RetainedDispatchAuthority,
    RetainedDispatchOutcome, RetainedDispatchRegistry, dispatch_cancelled_error,
};

#[cfg(test)]
mod freshness_tests;

#[cfg(test)]
mod staleness_banner_tests;
