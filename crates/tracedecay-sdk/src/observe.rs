//! Tracing spans for the blocking SDK HTTP client.
//!
//! reqwest's `blocking::Client` has no middleware hook, so header/connection
//! time and body/decode time are split with explicit spans around `.send()`
//! and `.json()` / decode.
//!
//! Execute-boundary time is a separate static span: `sdk.mcp.execute` covers
//! encode / tool-call / decode on the MCP path; `sdk.http.execute` covers the
//! typed HTTP execute (encode, admission, request, contract checks). Nested
//! `sdk.http.headers` / `sdk.http.body_decode` remain the send vs decode split.
//! Span names are static, never a URL, tool name, operation id, or payload.
//!
//! Error class is the typed [`ClientError`] / [`RemoteClientError`] variant,
//! or a closed [`ApplicationProblemKind`] name, never an unbounded message.

use crate::client::ClientError;
#[cfg(feature = "remote-brain")]\nuse crate::remote_client::RemoteClientError;

pub(crate) fn headers<T, E>(send: impl FnOnce() -> Result<T, E>) -> Result<T, E> {
    {
        let _span = tracing::trace_span!("sdk.http.headers").entered();
        send()
    }
}

pub(crate) fn body_decode<T, E>(decode: impl FnOnce() -> Result<T, E>) -> Result<T, E> {
    {
        let _span = tracing::trace_span!("sdk.http.body_decode").entered();
        decode()
    }
}

pub(crate) fn mcp_execute<T>(
    run: impl FnOnce() -> Result<T, ClientError>,
) -> Result<T, ClientError> {
    {
        let _span = tracing::trace_span!("sdk.mcp.execute").entered();
        finish(run())
    }
}

pub(crate) fn http_execute<T>(
    run: impl FnOnce() -> Result<T, ClientError>,
) -> Result<T, ClientError> {
    {
        let _span = tracing::trace_span!("sdk.http.execute").entered();
        finish(run())
    }
}

#[inline(always)]
pub(crate) fn finish<T>(result: Result<T, ClientError>) -> Result<T, ClientError> {
    if let Err(error) = &result {
        record_client_error(error);
    }
    result
}

#[cfg(feature = "remote-brain")]
#[inline(always)]
pub(crate) fn finish_remote<T>(
    result: Result<T, RemoteClientError>,
) -> Result<T, RemoteClientError> {
    if let Err(error) = &result {
        record_remote_error(error);
    }
    result
}

pub(crate) fn record_client_error(error: &ClientError) {
    let class = match error {
        ClientError::InvalidConfiguration(_) => "invalid_configuration",
        ClientError::InvalidRequest(_) => "invalid_request",
        ClientError::Transport(_) => "transport",
        ClientError::MissingMcpTransport { .. } => "missing_mcp_transport",
        ClientError::UnsupportedTransport { .. } => "unsupported_transport",
        ClientError::Authentication(_) => "authentication",
        ClientError::Protocol { .. } => "protocol",
        ClientError::StreamFrameTooLarge { .. } => "stream_frame_too_large",
        ClientError::Problem(problem) => problem_kind_name(&problem.kind),
    };
    tracing::trace!(name: "sdk.http.error_class", value = ?class);
}

#[cfg(feature = "remote-brain")]
pub(crate) fn record_remote_error(error: &RemoteClientError) {
    let class = match error {
        RemoteClientError::Configuration(_) => "configuration",
        RemoteClientError::Transport(_) => "transport",
        RemoteClientError::Protocol(_) => "protocol",
        RemoteClientError::Problem(problem) => problem_kind_name(&problem.kind),
    };
    tracing::trace!(name: "sdk.http.error_class", value = ?class);
}

fn problem_kind_name(kind: &str) -> &'static str {
    match kind {
        "invalid_request" => "invalid_request",
        "not_found_or_not_authorized" => "not_found_or_not_authorized",
        "conflict" => "conflict",
        "partial_effect" => "partial_effect",
        "stale" => "stale",
        "unsupported" => "unsupported",
        "unavailable" => "unavailable",
        "execution_failed" => "execution_failed",
        "reset_required" => "reset_required",
        "saturated" => "saturated",
        "cancelled" => "cancelled",
        "timed_out" => "timed_out",
        _ => "problem",
    }
}

#[cfg(test)]
mod tests {
    use super::problem_kind_name;

    #[test]
    fn unknown_wire_kind_collapses_to_typed_problem_class() {
        assert_eq!(problem_kind_name("invalid_request"), "invalid_request");
        assert_eq!(problem_kind_name("not a taxonomy member"), "problem");
    }
}
