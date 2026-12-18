//! Opening a project for one handshake, and how open failures are reported.
//!
//! Classifies the failure modes that first-touch bootstrap may repair -
//! never-enrolled identity and a missing index - apart from genuine
//! conflicts, and renders the client-visible refusal.

use super::AuthenticatedFirstRequest;
use super::branch_admin::StoreAdministration;
use super::project_open_capacity_limit;
use super::project_open_retryable_reason;
use super::project_routing::project_open_cancellation_checkpoint;
use super::wire_io::write_daemon_response;
#[cfg(any(test, feature = "test-helpers"))]
use crate::test_support::hold_after_project_sessions_for_test;
use serde_json::json;
use std::path::Path;
use std::sync::Arc;
use tracedecay_daemon_protocol::{
    DaemonHandshake, MovedStoreAdoption, PROJECT_NOT_ENROLLED_REASON_CODE,
    error_is_project_not_enrolled,
};
use tracedecay_domain::errors::{ProjectOpenFailureKind, Result, TraceDecayError};
use tracedecay_mcp::server::{McpMethod, classify_mcp_method};
use tracedecay_mcp::{ErrorCode, JsonRpcRequest, JsonRpcResponse, McpTransport};
use tracedecay_runtime_core::cancellation::CancellationToken;

/// Each store it mounts is one transactionally safe unit that cannot observe
/// `cancellation` from inside; the token is checked between them so a
/// draining daemon waits for at most the unit in flight, not the whole open.
#[tracing::instrument(name = "daemon.project.handshake.open", level = "trace", skip_all)]
pub(super) async fn open_project_for_handshake(
    project_path: &Path,
    handshake: &DaemonHandshake,
    store_administration: &StoreAdministration,
    cancellation: &CancellationToken,
) -> Result<tracedecay_project::project::TraceDecay> {
    let open_options = crate::daemon::core_handshake::handshake_open_options(handshake);
    let registry_database = store_administration.registered_profile_database().await?;
    let (store_layout, first_touch) = match Box::pin(
        tracedecay_project::project::TraceDecay::resolve_registered_configuration_layout(
            project_path,
            &open_options,
            registry_database.as_ref(),
        ),
    )
    .await
    {
        Ok(layout) => (layout, false),
        // A brand-new project has no enrollment marker or registry match,
        // so identity resolution fails closed. When the client
        // explicitly asked to initialize (first-touch `tracedecay init`),
        // mint a fresh path-derived identity and let the missing-index
        // fallback below bootstrap it.
        Err(err) if handshake.allow_init && is_unregistered_identity_error(&err) => {
            (
                Box::pin(
                    tracedecay_project::project::TraceDecay::resolve_first_touch_configuration_layout_with_adoption(
                        project_path,
                        &open_options,
                        registry_database.as_ref(),
                        &handshake.moved_store_adoption,
                    ),
                )
                .await?,
                true,
            )
        }
        Err(err) if is_unregistered_identity_error(&err) => {
            return Err(TraceDecayError::project_open(
                ProjectOpenFailureKind::IndexMissing,
                format!(
                    "no TraceDecay index found at '{}'; run 'tracedecay init' first",
                    project_path.display()
                ),
            ));
        }
        Err(err) => return Err(err),
    };
    let project_id =
        store_layout
            .identity
            .project_id
            .as_deref()
            .ok_or_else(|| TraceDecayError::Config {
                message: "registered project open requires an authoritative project identity"
                    .to_owned(),
            })?;
    check_named_adoption_identity(project_path, handshake, Some(project_id))?;
    project_open_cancellation_checkpoint(cancellation)?;
    // First-touch enrollment: persist the minted identity in the `.git/`
    // repository identity marker so a subsequent open resolves the same
    // identity before the registry row lands. A non-git root persists
    // nothing, its identity is deterministic from the canonical path and
    // the registry registration below is its durable home. TraceDecay never
    // creates files inside a project's working tree.
    if first_touch {
        tracedecay_runtime_core::storage::claim_repository_identity_marker(
            project_path,
            project_id,
            &handshake.client_identity.profile_root,
        )?;
    }
    let configuration_database = Box::pin(
        store_administration.registered_project_configuration_database(project_path, &store_layout),
    )
    .await?;
    #[cfg(any(test, feature = "test-helpers"))]
    {
        Box::pin(hold_after_project_sessions_for_test()).await?;
    }
    project_open_cancellation_checkpoint(cancellation)?;
    let runtime_registry = store_administration.registered_runtime_registry().await?;
    // The retired relational graph health/index lane is never spent on the
    // admission path. Opening establishes the exact registered configuration
    // and durable store authority; project composition schedules the maintained
    // bounded code-index owner after publication.
    let open_result = Box::pin(
        tracedecay_project::project::TraceDecay::open_with_registered_configuration(
            project_path,
            open_options.clone(),
            store_layout.clone(),
            configuration_database.clone(),
            registry_database.clone(),
            Arc::clone(&runtime_registry),
        ),
    )
    .await;
    match open_result {
        Ok(cg) => Ok(cg),
        Err(open_err) if handshake.allow_init && is_missing_index_error(&open_err) => {
            // First-touch bootstrap creates the final registered store and
            // exact configuration authority only. The bounded code-index
            // activation owner performs indexing after admission, so opening a
            // project never waits for a repository scan or rebuild.
            Box::pin(
                tracedecay_project::project::TraceDecay::init_with_registered_configuration(
                    project_path,
                    open_options,
                    store_layout,
                    configuration_database,
                    registry_database,
                    runtime_registry,
                ),
            )
            .await
        }
        Err(open_err) => Err(open_err),
    }
}

/// Cold opens and retained route owners must honor the same exact requested
/// identity. Checking the owner returned by a cache lookup also covers a
/// named request that joined another client's in-flight open.
pub(super) fn check_named_adoption_identity(
    project_path: &Path,
    handshake: &DaemonHandshake,
    project_id: Option<&str>,
) -> Result<()> {
    if let MovedStoreAdoption::AdoptNamed(requested) = &handshake.moved_store_adoption
        && project_id != Some(requested.as_str())
    {
        return Err(TraceDecayError::Config {
            message: format!(
                "cannot adopt project '{requested}' onto root '{}': its resolved \
                 project identity is {project_id:?}",
                project_path.display(),
            ),
        });
    }
    Ok(())
}

/// Whether `err` is the specific fail-closed error raised when identity
/// resolution finds no enrollment marker or registry match for a project.
fn is_unregistered_identity_error(err: &TraceDecayError) -> bool {
    err.project_open_failure_kind() == Some(ProjectOpenFailureKind::IdentityUnregistered)
}

pub(super) fn is_missing_index_error(err: &TraceDecayError) -> bool {
    err.project_open_failure_kind() == Some(ProjectOpenFailureKind::IndexMissing)
}

pub(super) async fn write_project_open_error(
    transport: &mut impl McpTransport,
    first_request: &AuthenticatedFirstRequest,
    connection_scope: &str,
    error: &TraceDecayError,
) -> Result<()> {
    let request = first_request.parsed();
    if request.is_some_and(|request| request.id.is_none()) {
        return Ok(());
    }
    let response = request
        .and_then(|request| tool_call_open_refusal_response(request, connection_scope, error))
        .unwrap_or_else(|| {
            let id = request
                .and_then(|request| request.id.clone())
                .unwrap_or(serde_json::Value::Null);
            project_open_error_response(id, error)
        });
    write_daemon_response(transport, &response).await
}

/// A `tools/call` refused at project open answers on the MCP tool interface
/// when the refusal is the reset-required terminal, matching the canonical
/// problem envelope CLI and HTTP callers receive for the same operation.
/// Non-application tools and every other open failure keep the raw shape.
pub(super) fn tool_call_open_refusal_response(
    request: &JsonRpcRequest,
    connection_scope: &str,
    error: &TraceDecayError,
) -> Option<JsonRpcResponse> {
    if !matches!(classify_mcp_method(&request.method), McpMethod::ToolsCall) {
        return None;
    }
    let detail = tracedecay_mcp::reset_required_detail(error)?;
    let id = request.id.clone()?;
    let tool_name = request.params.as_ref()?.get("name")?.as_str()?;
    let request_id =
        tracedecay_contracts::request_identity::mcp_connection_request_id(&id, connection_scope)?;
    let (_, envelope) = tracedecay_daemon_service::application_surface::settled_tool_refusal(
        tracedecay_tool_catalog::BindingSurface::Mcp,
        tool_name,
        request_id,
        tracedecay_contracts::ApplicationProblem::from_detail(detail),
    )?;
    let text = serde_json::to_string(&envelope).ok()?;
    let structured_content =
        tracedecay_mcp::tool_errors::problem_structured_content(&envelope.problem).ok()?;
    Some(JsonRpcResponse::success(
        id,
        json!({
            "content": [{ "type": "text", "text": text }],
            "isError": true,
            "structuredContent": structured_content,
        }),
    ))
}

/// Which route-admission failures turn an MCP `initialize` into an error.
///
/// A route the profile has not enrolled is the client's state, not an open
/// failure: the handshake completes (the host sees the catalog) and every
/// later `tools/call` re-derives the typed [`PROJECT_NOT_ENROLLED_REASON_CODE`]
/// refusal until `tracedecay init` or a corrected `--path` makes admission
/// succeed. Propagating it here used to close the connection with no
/// response, which the proxy could only report as an unknown transport
/// outcome. Every other refusal (deferred discovery, remote deletion, reset
/// required) still answers `initialize` as the typed open error it is.
pub(super) fn initialize_project_open_error(error: TraceDecayError) -> Option<TraceDecayError> {
    (!error_is_project_not_enrolled(&error)).then_some(error)
}

pub(crate) fn project_open_error_response(
    id: serde_json::Value,
    error: &TraceDecayError,
) -> JsonRpcResponse {
    match error {
        TraceDecayError::ProjectRoute {
            reason_code,
            retryable,
            detail,
            ..
        } if project_open_retryable_reason(reason_code)
            || reason_code == PROJECT_NOT_ENROLLED_REASON_CODE =>
        {
            let mut data = json!({
                "reason_code": reason_code,
                "retryable": retryable,
                "detail": detail,
                "kind": reason_code,
            });
            if let Some(capacity) = project_open_capacity_limit(reason_code)
                && let Some(object) = data.as_object_mut()
            {
                object.insert("capacity".to_owned(), json!(capacity));
            }
            JsonRpcResponse::error_with_data(
                id,
                ErrorCode::InternalError,
                detail.clone(),
                Some(data),
            )
        }
        TraceDecayError::ProjectOpen {
            kind: ProjectOpenFailureKind::BackedOff { retry_after_ms },
            detail,
        } => JsonRpcResponse::error_with_data(
            id,
            ErrorCode::InternalError,
            detail.clone(),
            Some(json!({
                "reason_code": "project_route_open_backoff",
                "retryable": true,
                "detail": detail,
                "kind": "project_route_open_backoff",
                "retry_after_ms": retry_after_ms,
            })),
        ),
        _ => match tracedecay_mcp::reset_required_context(error) {
            Some((authority, reason)) => JsonRpcResponse::error_with_data(
                id,
                ErrorCode::InternalError,
                error.to_string(),
                Some(json!({
                    "kind": "reset_required",
                    "retryable": false,
                    "authority": authority,
                    "reason": reason,
                })),
            ),
            None => JsonRpcResponse::error(id, ErrorCode::InternalError, error.to_string()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_required_tools_call_answers_with_the_canonical_problem_envelope() {
        let request: JsonRpcRequest = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "tracedecay_storage_status", "arguments": {} },
        }))
        .expect("canonical tools/call request");
        let error = TraceDecayError::reset_required("project store", "schema v26 is incompatible");

        let response = tool_call_open_refusal_response(&request, "connection.test", &error)
            .expect("an application tools/call refusal must answer on the tool surface");

        assert!(response.error.is_none(), "the refusal is a tool result");
        let result = response.result.expect("tool result payload");
        assert_eq!(result["isError"], serde_json::json!(true));
        assert_eq!(result.get("problem"), None);
        assert_eq!(
            result["structuredContent"]["problem"]["kind"],
            "reset_required"
        );
        assert_eq!(
            result["structuredContent"]["problem"]["legal_actions"],
            serde_json::json!(["reset"])
        );
        let text = result["content"][0]["text"]
            .as_str()
            .expect("rendered envelope text");
        let envelope: serde_json::Value =
            serde_json::from_str(text).expect("machine-readable envelope");
        assert_eq!(envelope["problem"]["kind"], "reset_required");
        assert_eq!(
            envelope["problem"]["legal_actions"],
            serde_json::json!(["reset"])
        );
        let message = envelope["problem"]["diagnostic"]["message"]
            .as_str()
            .expect("diagnostic message");
        assert!(
            message.contains("schema v26 is incompatible"),
            "the refusal must carry the store's own reason: {envelope}"
        );
        assert!(
            message.contains("tracedecay storage reset-project-store"),
            "the refusal must name the exact reset command: {envelope}"
        );
    }

    #[test]
    fn non_application_tools_and_other_failures_keep_the_raw_refusal_shape() {
        let reset = TraceDecayError::reset_required("project store", "incompatible shape");
        let unknown_tool: JsonRpcRequest = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "tracedecay_not_an_application_tool", "arguments": {} },
        }))
        .expect("tools/call request");
        assert!(
            tool_call_open_refusal_response(&unknown_tool, "connection.test", &reset).is_none(),
            "a tool without a mounted application binding keeps the raw refusal"
        );

        let initialize: JsonRpcRequest = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {},
        }))
        .expect("initialize request");
        assert!(
            tool_call_open_refusal_response(&initialize, "connection.test", &reset).is_none(),
            "protocol bootstrap requests keep the raw refusal"
        );

        let storage_status: JsonRpcRequest = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "tracedecay_storage_status", "arguments": {} },
        }))
        .expect("tools/call request");
        let config = TraceDecayError::Config {
            message: "unrelated open failure".to_owned(),
        };
        assert!(
            tool_call_open_refusal_response(&storage_status, "connection.test", &config).is_none(),
            "non-terminal open failures keep the raw refusal"
        );
    }

    #[test]
    fn reset_required_project_open_is_serialized_as_a_non_retryable_typed_failure() {
        let response = project_open_error_response(
            serde_json::json!(41),
            &TraceDecayError::reset_required("graph store", "schema v26 is incompatible"),
        );
        let data = response
            .error
            .expect("project-open refusal")
            .data
            .expect("typed reset-required data");

        assert_eq!(data["kind"], "reset_required");
        assert_eq!(data["retryable"], false);
        assert_eq!(data["authority"], "graph store");
        assert_eq!(data["reason"], "schema v26 is incompatible");
    }
}
