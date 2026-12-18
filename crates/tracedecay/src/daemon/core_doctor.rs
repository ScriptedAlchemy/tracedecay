//! Read-only doctor runtime telemetry: cold store probes and typed
//! `tracedecay_runtime` responses served without opening project stores.

use serde_json::json;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tracedecay_daemon_protocol::DaemonHandshake;
use tracedecay_runtime_core::native_runtime::timeout;

use crate::daemon::projectless::projectless_tool_call;
use crate::daemon::wire_io::write_daemon_response;
use tracedecay_contracts::project_open::{ProjectOpenStatusStateV1, ProjectOpenStatusV1};
use tracedecay_daemon_service::shutdown::DaemonActivity;
use tracedecay_domain::errors::Result;
use tracedecay_mcp::{JsonRpcRequest, JsonRpcResponse, McpTransport};
use tracedecay_session_temporal_store::SessionTemporalAccess;

#[path = "core_doctor_schema.rs"]
mod schema;

use schema::{DoctorGraphSchemaState, doctor_graph_schema_state};

#[cfg(all(test, unix))]
#[path = "core_doctor_truthful_tests.rs"]
mod truthful_tests;

#[derive(Debug)]
pub(crate) struct DoctorRuntimeRequest {
    id: Option<serde_json::Value>,
    startup_health_only: bool,
    doctor_report_requested: bool,
}

pub(super) struct CoreDoctorStatusV1 {
    pub project_open: Option<ProjectOpenStatusV1>,
    /// Exact open failure when `project_open` is stalled. Status and Doctor
    /// must answer this as a typed JSON-RPC error, not a successful snapshot.
    pub stalled_failure: Option<crate::daemon::project_open_admission::ProjectOpenFailure>,
    pub git_watcher_health: Option<serde_json::Value>,
}

impl DoctorRuntimeRequest {
    pub(crate) fn doctor_report_requested(&self) -> bool {
        self.doctor_report_requested
    }

    pub(crate) fn should_serve_from_core(&self, doctor_report_ready: bool) -> bool {
        !self.doctor_report_requested || !doctor_report_ready
    }
}

pub(crate) fn doctor_runtime_request(
    request: Option<&JsonRpcRequest>,
) -> Option<DoctorRuntimeRequest> {
    let request = request?;
    if request.method != "tools/call" {
        return None;
    }
    let (tool_name, arguments) = projectless_tool_call(request.params.as_ref()).ok()?;
    if tool_name != "tracedecay_runtime"
        || arguments.get("format").and_then(serde_json::Value::as_str) != Some("json")
    {
        return None;
    }
    let startup_health_only = arguments
        .get("startup_health")
        .and_then(serde_json::Value::as_bool)
        == Some(true);
    let full_doctor = arguments
        .get("authority_audit")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
        && arguments
            .get("session_ingest_health")
            .and_then(serde_json::Value::as_bool)
            == Some(true);
    let doctor_report_requested = arguments
        .get("doctor_report")
        .and_then(serde_json::Value::as_bool)
        == Some(true);
    if !startup_health_only && !full_doctor && !doctor_report_requested {
        return None;
    }
    Some(DoctorRuntimeRequest {
        id: request.id.clone(),
        startup_health_only,
        doctor_report_requested,
    })
}

fn core_status_request_id(request: Option<&JsonRpcRequest>) -> Option<serde_json::Value> {
    let request = request?;
    if request.method != "tools/call" {
        return None;
    }
    let (tool_name, arguments) = projectless_tool_call(request.params.as_ref()).ok()?;
    // A `wait_for` read asks to be held until the index is ready, so it rides
    // the project open instead of taking the core's converging snapshot.
    (tool_name == "tracedecay_status"
        && arguments
            .get("include_branch_diagnostics")
            .and_then(serde_json::Value::as_bool)
            != Some(true)
        && arguments
            .get("wait_for")
            .is_none_or(serde_json::Value::is_null))
    .then(|| request.id.clone())
    .flatten()
}

fn project_open_status_value(
    handshake: &DaemonHandshake,
    project_open: &ProjectOpenStatusV1,
    reset_required_stores: &[tracedecay_domain::errors::StoreResetRequiredV1],
) -> serde_json::Value {
    json!({
        "project_root": handshake.project_path,
        "graph_statistics": {
            "state": "unavailable",
            "reason": "exact_scope_generation_not_ready",
        },
        "project_open": project_open,
        "schema_convergence": {
            "status": "unavailable",
            "findings": [],
        },
        "reset_required_stores": reset_required_stores,
    })
}

/// A store authority the read-only doctor snapshot could not observe.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum DoctorRuntimeUnavailableReason {
    ProjectPathMissing,
    ProjectStoreSchemaUnsupported,
    ProjectStoreAuthorityUnavailable,
    ProjectStoreMissing,
    ProjectStoreUnavailable,
    ProjectSchemaUnavailable,
    SessionHealthSerializationFailed,
    SessionHealthTimedOut,
    SessionStoreUnavailable,
    SessionStoreMissing,
}

fn doctor_runtime_temporal_unavailable(
    reason: DoctorRuntimeUnavailableReason,
) -> serde_json::Value {
    json!({
        "status": "unavailable",
        "reason": reason,
    })
}

fn doctor_runtime_temporal_report(
    report: tracedecay_session_temporal_store::SessionTemporalHealthReport,
) -> serde_json::Value {
    serde_json::to_value(report).unwrap_or_else(|_| {
        doctor_runtime_temporal_unavailable(
            DoctorRuntimeUnavailableReason::SessionHealthSerializationFailed,
        )
    })
}

fn doctor_runtime_unavailable(
    build_version: &str,
    project_path: Option<&Path>,
    reason: DoctorRuntimeUnavailableReason,
) -> serde_json::Value {
    json!({
        "tracedecay_version": build_version,
        "database": {
            "project_root": project_path,
            "quick_check_ok": null,
            "quick_check_error": reason,
            "authority_audit_ok": null,
            "authority_audit_reason": "authority_audit_not_run",
            "authority_audit_error": null,
        },
        "doctor_runtime": {
            "status": "unavailable",
            "reason": reason,
            "read_only": true,
        },
        "session_temporal_health": doctor_runtime_temporal_unavailable(reason),
        "cursor_session_ingest": {
            "status": "unavailable",
            "reason": "session_store_unavailable",
        },
    })
}

pub(crate) fn doctor_runtime_tool_result(value: serde_json::Value) -> serde_json::Value {
    let text = serde_json::to_string(&value).unwrap_or_else(|_| {
        r#"{"doctor_runtime":{"status":"unavailable","reason":"serialization_failed","read_only":true}}"#
            .to_string()
    });
    // The runtime snapshot is machine-read (doctor CLI, tests, dashboards);
    // expose it as MCP structured content beside the human-readable text so
    // consumers do not have to re-parse an escaped JSON string.
    json!({
        "content": [{
            "type": "text",
            "text": text,
        }],
        "structuredContent": value,
    })
}

fn doctor_runtime_store_layout(
    project_path: &Path,
    profile_root: &Path,
) -> std::result::Result<(PathBuf, PathBuf), DoctorRuntimeUnavailableReason> {
    let layout = tracedecay_runtime_core::storage::resolve_layout(project_path, profile_root)
        .map_err(|_| DoctorRuntimeUnavailableReason::ProjectStoreSchemaUnsupported)?;
    Ok((layout.graph_db_path, layout.sessions_db_path))
}

async fn doctor_literal_workspace_placeholder_paths(
    database: &tracedecay_global_db::RegisteredGlobalDb,
    limit: usize,
) -> Vec<String> {
    if limit == 0 {
        return Vec::new();
    }
    let Ok(mut rows) = database
        .read_connection()
        .query(
            "SELECT DISTINCT transcript_path FROM sessions
             WHERE transcript_path IS NOT NULL
               AND transcript_path != ''
               AND (transcript_path LIKE '%${workspaceFolder}%'
                    OR transcript_path LIKE '%$workspaceFolder%')
             ORDER BY transcript_path
             LIMIT ?1",
            [i64::try_from(limit).unwrap_or(i64::MAX)],
        )
        .await
    else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    while let Ok(Some(row)) = rows.next().await {
        if let Ok(path) = row.get::<String>(0) {
            paths.push(path);
        }
    }
    paths
}

fn doctor_runtime_coverage(startup_health_only: bool) -> Option<serde_json::Value> {
    startup_health_only.then(|| {
        json!({
            "status": "partial",
            "reason": "startup_health_only",
        })
    })
}

async fn doctor_runtime_value(
    handshake: &DaemonHandshake,
    store_administration: &crate::daemon::branch_admin::StoreAdministration,
    project_open: Option<ProjectOpenStatusV1>,
    startup_health_only: bool,
    git_watcher_health: Option<serde_json::Value>,
    build_version: &str,
) -> serde_json::Value {
    let mut value = Box::pin(doctor_runtime_value_inner(
        handshake,
        Some(store_administration),
        startup_health_only,
        build_version,
    ))
    .await;
    value["project_open"] = project_open.map_or(serde_json::Value::Null, |status| json!(status));
    value["git_watcher"] = git_watcher_health.unwrap_or_else(|| {
        json!({
            "status": "unavailable",
            "coverage": null,
            "reason": "watcher_runtime_unavailable",
        })
    });
    value
}

#[tracing::instrument(name = "daemon.engine.doctor.runtime", level = "trace", skip_all)]
#[expect(
    clippy::too_many_lines,
    reason = "A missing graph, session, or observation authority is a named unavailable reason in one snapshot; Doctor never fabricates a healthy runtime."
)]
async fn doctor_runtime_value_inner(
    handshake: &DaemonHandshake,
    store_administration: Option<&crate::daemon::branch_admin::StoreAdministration>,
    startup_health_only: bool,
    build_version: &str,
) -> serde_json::Value {
    let Some(project_path) = handshake.project_path.as_deref() else {
        return doctor_runtime_unavailable(
            build_version,
            None,
            DoctorRuntimeUnavailableReason::ProjectPathMissing,
        );
    };
    let (expected_graph_path, session_path) =
        match doctor_runtime_store_layout(project_path, &handshake.client_identity.profile_root) {
            Ok(paths) => paths,
            Err(reason) => {
                return doctor_runtime_unavailable(build_version, Some(project_path), reason);
            }
        };
    let Some(store_administration) = store_administration else {
        let reason = if expected_graph_path.is_file() {
            DoctorRuntimeUnavailableReason::ProjectStoreAuthorityUnavailable
        } else {
            DoctorRuntimeUnavailableReason::ProjectStoreMissing
        };
        return doctor_runtime_unavailable(build_version, Some(project_path), reason);
    };
    let canonical_project_path = project_path
        .canonicalize()
        .unwrap_or_else(|_| project_path.to_path_buf());
    let graph = Box::pin(store_administration.mounted_project_graphs())
        .await
        .into_iter()
        .find(|graph| {
            graph
                .project_root()
                .canonicalize()
                .unwrap_or_else(|_| graph.project_root().to_path_buf())
                == canonical_project_path
        });
    let Some(graph) = graph else {
        let reason = if expected_graph_path.is_file() {
            DoctorRuntimeUnavailableReason::ProjectStoreAuthorityUnavailable
        } else {
            DoctorRuntimeUnavailableReason::ProjectStoreMissing
        };
        return doctor_runtime_unavailable(build_version, Some(project_path), reason);
    };
    let graph_path = graph.db_path();
    let canonical_graph_path = graph_path
        .canonicalize()
        .unwrap_or_else(|_| graph_path.clone());
    // A retained admission bool is not a store observation. If the file the
    // route was opened against is gone, say so, do not project "live".
    let route_retained = {
        let servers = store_administration.project_servers().lock().await;
        servers.servers.iter().any(|(key, entry)| {
            key.project_root == canonical_project_path
                && entry.server.project_route_live() == Some(true)
        })
    };
    if route_retained && !graph_path.is_file() {
        return doctor_runtime_unavailable(
            build_version,
            Some(project_path),
            DoctorRuntimeUnavailableReason::ProjectStoreMissing,
        );
    }
    // Skip the SQLite integrity probes on a retained route, but do not call
    // that skip liveness. Status stays `retained` until quick_check and the
    // schema pragma are actually read.
    let route_live = route_retained;
    let (quick_check_ok, quick_check_error) = if route_live {
        (None, None)
    } else {
        match Box::pin(graph.quick_check_report()).await {
            Ok(None) => (Some(true), None),
            Ok(Some(problem)) => (Some(false), Some(problem)),
            Err(_) => {
                return doctor_runtime_unavailable(
                    build_version,
                    Some(project_path),
                    DoctorRuntimeUnavailableReason::ProjectStoreUnavailable,
                );
            }
        }
    };
    let page_counts = if route_live {
        None
    } else {
        Box::pin(graph.storage_page_counts()).await.ok()
    };
    let db_size_bytes = match page_counts {
        Some((page_size, page_count, _)) => Some(page_size.saturating_mul(page_count)),
        // Filesystem metadata, not a SQLite probe, sizes the live store.
        None => std::fs::metadata(&graph_path)
            .ok()
            .map(|metadata| metadata.len()),
    };
    let page_size = page_counts.map(|(page_size, _, _)| page_size);
    let expected_schema_version = tracedecay_runtime_core::db::migrations::SCHEMA_VERSION;
    let schema_version = if route_live {
        // Retained admission is not a schema observation. Leave the stamp
        // unread rather than inventing the compiled version.
        None
    } else {
        match Box::pin(tracedecay_runtime_core::db::schema_version::read_version(
            &graph.db().read_connection(),
            tracedecay_runtime_core::db::schema_version::GRAPH_COMPONENT,
        ))
        .await
        {
            Ok(version) => Some(version.unwrap_or(0)),
            Err(_) => {
                return doctor_runtime_unavailable(
                    build_version,
                    Some(project_path),
                    DoctorRuntimeUnavailableReason::ProjectSchemaUnavailable,
                );
            }
        }
    };
    let schema_state = schema_version.map(doctor_graph_schema_state);
    let schema_drift = schema_state.map(|state| state != DoctorGraphSchemaState::Current);
    let mut value = json!({
        "tracedecay_version": build_version,
        "process": {
            "pid": std::process::id(),
        },
        "database": {
            "project_root": project_path,
            "db_path": graph_path,
            "canonical_db_path": canonical_graph_path,
            "db_size_bytes": db_size_bytes,
            "page_size": page_size,
            "quick_check_ok": quick_check_ok,
            "quick_check_error": quick_check_error,
            "schema_version": schema_version,
            "expected_schema_version": expected_schema_version,
            "schema_state": schema_state,
            "schema_drift": schema_drift,
        },
        "doctor_runtime": {
            "status": if route_live { "retained" } else { "complete" },
            "reason": if route_live {
                serde_json::Value::String("storage_integrity_not_reobserved".to_owned())
            } else {
                serde_json::Value::Null
            },
            "read_only": true,
        },
    });
    if let Some(coverage) = doctor_runtime_coverage(startup_health_only) {
        value["doctor_runtime"]["coverage"] = coverage;
        return value;
    }

    let registry = Box::pin(store_administration.registered_profile_database())
        .await
        .ok();
    // Doctor asked for the exhaustive observation-authority audit, so run it.
    // A retained registry handle only proves the schema contract held at
    // publication; it is not evidence that the invariant pass ran now.
    let (authority_ok, authority_reason, authority_detail) = match registry.as_ref() {
        Some(registry) => {
            let audit = Box::pin(registry.observation_authority_audit()).await;
            (audit.verdict(), audit.reason(), audit.detail())
        }
        None if handshake.client_identity.global_db_path.is_file() => {
            (None, Some("authority_store_unavailable"), None)
        }
        None => (None, Some("authority_store_missing"), None),
    };
    value["database"]["authority_audit_ok"] = json!(authority_ok);
    value["database"]["authority_audit_reason"] = json!(authority_reason);
    value["database"]["authority_audit_error"] = json!(authority_detail);

    let canonical_session_path = session_path
        .canonicalize()
        .unwrap_or_else(|_| session_path.clone());
    let session_db = Box::pin(store_administration.mounted_registered_session_databases())
        .await
        .into_iter()
        .find(|database| {
            database
                .db_path()
                .canonicalize()
                .unwrap_or_else(|_| database.db_path().to_path_buf())
                == canonical_session_path
        });
    if let Some(db) = session_db.as_ref() {
        let health_budget = Duration::from_secs(8);
        let session_temporal = SessionTemporalAccess::new(&**db);
        let (temporal, cursor_ingest, placeholder_paths) = tokio::join!(
            Box::pin(timeout(
                health_budget,
                session_temporal.session_temporal_doctor_health()
            )),
            Box::pin(timeout(health_budget, db.cursor_session_ingest_health())),
            Box::pin(timeout(
                health_budget,
                doctor_literal_workspace_placeholder_paths(db, 10)
            )),
        );
        value["session_temporal_health"] = match temporal {
            Ok(report) => doctor_runtime_temporal_report(report),
            Err(_) => doctor_runtime_temporal_unavailable(
                DoctorRuntimeUnavailableReason::SessionHealthTimedOut,
            ),
        };
        value["cursor_session_ingest"] = match cursor_ingest {
            Ok(Ok(health)) => serde_json::to_value(health).unwrap_or_else(|error| {
                json!({
                    "status": "unavailable",
                    "reason": "session_ingest_serialization_failed",
                    "message": error.to_string(),
                })
            }),
            Ok(Err(error)) => json!({
                "status": "unavailable",
                "reason": "session_ingest_query_failed",
                "message": error,
            }),
            Err(_) => json!({
                "status": "unavailable",
                "reason": "session_ingest_timed_out",
            }),
        };
        value["cursor_session_placeholder_paths"] = match placeholder_paths {
            Ok(paths) => json!(paths),
            Err(_) => json!([]),
        };
    } else {
        value["session_temporal_health"] = if session_path.is_file() {
            doctor_runtime_temporal_unavailable(
                DoctorRuntimeUnavailableReason::SessionStoreUnavailable,
            )
        } else {
            doctor_runtime_temporal_unavailable(DoctorRuntimeUnavailableReason::SessionStoreMissing)
        };
        value["cursor_session_ingest"] = json!({
            "status": "unavailable",
            "reason": "session_store_unavailable",
        });
        value["cursor_session_placeholder_paths"] = json!([]);
    }
    value
}

#[cfg(test)]
pub(crate) async fn cold_doctor_runtime_value(handshake: &DaemonHandshake) -> serde_json::Value {
    // Owned stores are never path-opened as a fallback. Without the daemon's
    // retained runtime authority Doctor reports explicit unavailability.
    let build_version =
        tracedecay_project::product_runtime::register_fixture_product_runtime().build_version();
    doctor_runtime_value_inner(handshake, None, false, build_version).await
}

#[tracing::instrument(name = "daemon.engine.doctor.runtime_write", level = "trace", skip_all)]
pub(in crate::daemon) async fn write_doctor_runtime_response(
    transport: &mut impl McpTransport,
    handshake: &DaemonHandshake,
    store_administration: &crate::daemon::branch_admin::StoreAdministration,
    project_open: Option<ProjectOpenStatusV1>,
    request: DoctorRuntimeRequest,
    git_watcher_health: Option<serde_json::Value>,
) -> Result<()> {
    let Some(id) = request.id.clone() else {
        return Ok(());
    };
    let build_version = tracedecay_project::version::build_version()?;
    let mut value = Box::pin(doctor_runtime_value(
        handshake,
        store_administration,
        project_open,
        request.startup_health_only,
        git_watcher_health,
        build_version,
    ))
    .await;
    if request.doctor_report_requested() && value.get("doctor_report").is_none() {
        value["doctor_report"] = json!({
            "kind": "unknown",
            "reason": tracedecay_daemon_protocol::DOCTOR_REPORT_OWNER_WARMING_REASON,
            "table_growth_evidence": [],
        });
    }
    let result = doctor_runtime_tool_result(value);
    Box::pin(write_daemon_response(
        transport,
        &JsonRpcResponse::success(id, result),
    ))
    .await
}

async fn project_open_status_response(
    handshake: &DaemonHandshake,
    store_administration: &crate::daemon::branch_admin::StoreAdministration,
    project_open: &ProjectOpenStatusV1,
    stalled_failure: Option<&crate::daemon::project_open_admission::ProjectOpenFailure>,
    id: serde_json::Value,
) -> Result<JsonRpcResponse> {
    if project_open.state == ProjectOpenStatusStateV1::Stalled {
        let error = stalled_failure.map_or_else(
            || tracedecay_daemon_service::stalled_project_open_error(project_open),
            crate::daemon::project_open_admission::ProjectOpenFailure::to_error,
        );
        return Ok(super::project_open_handshake::project_open_error_response(
            id, &error,
        ));
    }
    let reset_required_stores = Box::pin(store_administration.session_runtime_registry())
        .await?
        .reset_required_stores();
    let result = doctor_runtime_tool_result(project_open_status_value(
        handshake,
        project_open,
        &reset_required_stores,
    ));
    Ok(JsonRpcResponse::success(id, result))
}

/// Serve a Doctor runtime request from the daemon core while the routed
/// project owner has not published its Doctor report. Both broker paths share
/// this route; only the cached-server fetch differs, so the caller supplies it
/// as a probe. Returns the activity guard when the request falls through to
/// the broker's regular routing, or `None` once the core response has been
/// written and the connection is complete.
#[tracing::instrument(name = "daemon.engine.doctor.serve", level = "trace", skip_all)]
pub(super) async fn serve_core_doctor_runtime_request<T, Probe, ProbeFuture>(
    transport: &mut T,
    handshake: &DaemonHandshake,
    store_administration: &crate::daemon::branch_admin::StoreAdministration,
    status: CoreDoctorStatusV1,
    setup_activity: DaemonActivity,
    first_request: &super::AuthenticatedFirstRequest,
    doctor_report_ready: Probe,
) -> Result<Option<DaemonActivity>>
where
    T: McpTransport,
    Probe: FnOnce() -> ProbeFuture,
    ProbeFuture: std::future::Future<Output = Result<bool>>,
{
    if let Some(id) = core_status_request_id(first_request.parsed())
        && let Some(project_open) = status.project_open.as_ref()
        && project_open.state != ProjectOpenStatusStateV1::Completed
    {
        // Full host admission can still be opening after the graph core is
        // published. Its owner, rather than the admission task, answers status.
        if let Some(project_path) = handshake.project_path.as_deref() {
            let route = crate::daemon::project_open_admission::ProjectRouteKey::from_handshake(
                project_path,
                handshake,
            )?;
            if store_administration
                .project_servers()
                .lock()
                .await
                .get_route(&route)
                .is_some()
            {
                return Ok(Some(setup_activity));
            }
        }
        drop(setup_activity);
        let response = Box::pin(project_open_status_response(
            handshake,
            store_administration,
            project_open,
            status.stalled_failure.as_ref(),
            id,
        ))
        .await?;
        Box::pin(write_daemon_response(transport, &response)).await?;
        return Ok(None);
    }
    let Some(request) = doctor_runtime_request(first_request.parsed()) else {
        return Ok(Some(setup_activity));
    };
    let Some(request_id) = request.id.clone() else {
        return Ok(None);
    };
    if request.doctor_report_requested()
        && let Some(project_open) = status.project_open.as_ref()
        && project_open.state == ProjectOpenStatusStateV1::Stalled
    {
        drop(setup_activity);
        let error = status.stalled_failure.as_ref().map_or_else(
            || tracedecay_daemon_service::stalled_project_open_error(project_open),
            crate::daemon::project_open_admission::ProjectOpenFailure::to_error,
        );
        Box::pin(write_daemon_response(
            transport,
            &super::project_open_handshake::project_open_error_response(request_id.clone(), &error),
        ))
        .await?;
        return Ok(None);
    }
    let report_ready = if request.doctor_report_requested() {
        match Box::pin(doctor_report_ready()).await {
            Ok(ready) => ready,
            // Enrollment, warming, a blocked repository walk, capacity, and a
            // reset-required store are client or operator states. Dropping
            // the socket before any frame made Doctor report a closed
            // connection and then print store-recovery guidance.
            Err(error)
                if tracedecay_daemon_protocol::error_is_project_not_enrolled(&error)
                    || tracedecay_daemon_protocol::error_is_project_warming(&error)
                    || super::error_is_repository_discovery_deferred(&error)
                    || super::error_is_project_open_retryable(&error)
                    || tracedecay_mcp::reset_required_context(&error).is_some() =>
            {
                drop(setup_activity);
                Box::pin(write_daemon_response(
                    transport,
                    &super::project_open_handshake::project_open_error_response(request_id, &error),
                ))
                .await?;
                return Ok(None);
            }
            Err(error) => return Err(error),
        }
    } else {
        false
    };
    if !request.should_serve_from_core(report_ready) {
        return Ok(Some(setup_activity));
    }
    drop(setup_activity);
    Box::pin(write_doctor_runtime_response(
        transport,
        handshake,
        store_administration,
        status.project_open,
        request,
        status.git_watcher_health,
    ))
    .await?;
    Ok(None)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod doctor_runtime_route_tests {
    use std::path::{Path, PathBuf};
    #[cfg(unix)]
    use std::sync::Arc;
    #[cfg(unix)]
    use std::sync::atomic::AtomicBool;
    use std::sync::atomic::{AtomicU64, Ordering};

    use rusqlite::Connection;

    use super::{core_status_request_id, doctor_runtime_coverage};
    use crate::daemon::AuthenticatedFirstRequest;
    use crate::daemon::branch_admin::StoreAdministration;
    use crate::daemon::core_doctor::{
        CoreDoctorStatusV1, cold_doctor_runtime_value, doctor_runtime_request,
        serve_core_doctor_runtime_request,
    };
    use crate::daemon::project_open_admission::ProjectOpenFailure;
    use crate::mcp::McpServer;
    use crate::mcp::server::McpServerConstructionContext;
    use tracedecay_contracts::project_open::{
        ProjectOpenStatusReasonV1, ProjectOpenStatusStateV1, ProjectOpenStatusV1,
    };
    use tracedecay_daemon_protocol::DaemonClientIdentity;
    use tracedecay_daemon_protocol::DaemonHandshake;
    use tracedecay_daemon_service::shutdown::DaemonLifecycle;
    use tracedecay_mcp::McpTransport;
    use tracedecay_project::project::{TraceDecay, TraceDecayOpenOptions};
    use tracedecay_runtime_core::cancellation::CancellationToken;
    use tracedecay_rusqlite_runtime::has_sqlite_database_header;

    static REGISTERED_RUNTIME_NONCE: AtomicU64 = AtomicU64::new(1);

    fn parse_doctor_runtime_request(
        line: &str,
    ) -> Option<crate::daemon::core_doctor::DoctorRuntimeRequest> {
        let request = AuthenticatedFirstRequest::new(line.to_owned());
        doctor_runtime_request(request.parsed())
    }

    struct DoctorRouteTransport {
        lifecycle: DaemonLifecycle,
        output: String,
        idle_before_write: bool,
    }

    impl McpTransport for DoctorRouteTransport {
        fn read_line(
            &mut self,
        ) -> impl std::future::Future<Output = std::io::Result<Option<String>>> {
            std::future::ready(Ok(None))
        }

        async fn write_line(&mut self, line: &str) -> std::io::Result<()> {
            self.idle_before_write = tokio::time::timeout(
                std::time::Duration::from_secs(1),
                self.lifecycle.wait_for_idle(),
            )
            .await
            .is_ok();
            self.output.push_str(line);
            Ok(())
        }

        fn flush(&mut self) -> impl std::future::Future<Output = std::io::Result<()>> {
            std::future::ready(Ok(()))
        }
    }

    pub(super) async fn initialize_test_project(
        project_root: &Path,
        profile_root: &Path,
    ) -> tracedecay_runtime_core::storage::StoreLayout {
        crate::register_runtime_ports().expect("runtime port registration");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(profile_root, std::fs::Permissions::from_mode(0o700))
                .expect("secure fixture profile root");
        }
        let options = TraceDecayOpenOptions {
            profile_root: Some(profile_root.to_path_buf()),
            global_db_path: Some(profile_root.join("registry.db")),
        };
        let lifecycle = tracedecay_runtime_core::lifecycle_lease::acquire_exclusive_for_profile(
            profile_root,
            "core Doctor fixture initialization",
        )
        .expect("acquire fixture lifecycle authority");
        let _database_scope = tracedecay_runtime_core::db::enter_maintenance_database_scope(
            &lifecycle,
            profile_root,
            "core Doctor fixture initialization",
        )
        .expect("enter fixture maintenance database scope");
        let initialized =
            TraceDecay::init_with_exclusive_maintenance(project_root, options, &lifecycle)
                .await
                .expect("initialize core Doctor fixture");
        let layout = initialized.store_layout().clone();
        initialized.close();
        layout
    }

    fn handshake(
        project_path: PathBuf,
        profile_root: PathBuf,
        global_db_path: PathBuf,
    ) -> DaemonHandshake {
        // The doctor route serves the daemon's version from the product
        // runtime; route tests never pass through the binary's registration.
        tracedecay_project::product_runtime::register_fixture_product_runtime();
        DaemonHandshake {
            project_path: Some(project_path),
            scope_prefix: None,
            timings: false,
            allow_init: false,
            allow_initialize_root_routing: false,
            client_identity: DaemonClientIdentity {
                profile_root,
                global_db_path,
            },
            client_version: env!("CARGO_PKG_VERSION").to_string(),
            client_instance_id: "doctor-runtime-test".to_string(),
            tool_list_changed_capable: false,
            catalog_version: String::new(),
            moved_store_adoption: tracedecay_project::project::MovedStoreAdoption::Never,
        }
    }

    fn doctor_report_request_line() -> String {
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {
                "name": "tracedecay_runtime",
                "arguments": {
                    "format": "json",
                    "authority_audit": true,
                    "doctor_report": true,
                    "session_ingest_health": false,
                },
            },
        })
        .to_string()
    }

    fn status_request_line() -> String {
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "tracedecay_status",
                "arguments": { "format": "json" },
            },
        })
        .to_string()
    }

    #[test]
    fn status_with_explicit_branch_diagnostics_waits_for_project_owner() {
        let request = AuthenticatedFirstRequest::new(
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "tracedecay_status",
                    "arguments": { "include_branch_diagnostics": true },
                },
            })
            .to_string(),
        );
        let plain_status = AuthenticatedFirstRequest::new(status_request_line());

        assert_eq!(core_status_request_id(request.parsed()), None);
        assert_eq!(
            core_status_request_id(plain_status.parsed()),
            Some(serde_json::json!(10))
        );
    }

    #[test]
    fn status_wait_for_rides_the_project_open_instead_of_the_core_snapshot() {
        let status = |arguments: serde_json::Value| {
            AuthenticatedFirstRequest::new(
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 12,
                    "method": "tools/call",
                    "params": { "name": "tracedecay_status", "arguments": arguments },
                })
                .to_string(),
            )
        };
        let plain = status(serde_json::json!({ "format": "json" }));
        assert_eq!(
            core_status_request_id(plain.parsed()),
            Some(serde_json::json!(12))
        );
        let waiting = status(serde_json::json!({
            "format": "json",
            "wait_for": { "state": "fresh", "timeout_ms": 1000 },
        }));
        assert_eq!(core_status_request_id(waiting.parsed()), None);
    }

    fn filesystem_manifest(root: &Path) -> Vec<(PathBuf, Vec<u8>)> {
        fn visit(root: &Path, current: &Path, entries: &mut Vec<(PathBuf, Vec<u8>)>) {
            let mut children = std::fs::read_dir(current)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .collect::<Vec<_>>();
            children.sort();
            for path in children {
                let relative = path.strip_prefix(root).unwrap().to_path_buf();
                if path.is_dir() {
                    entries.push((relative, Vec::new()));
                    visit(root, &path, entries);
                } else {
                    entries.push((relative, std::fs::read(&path).unwrap()));
                }
            }
        }

        let mut entries = Vec::new();
        visit(root, root, &mut entries);
        entries
    }

    #[test]
    fn startup_health_coverage_is_explicitly_partial() {
        assert_eq!(
            doctor_runtime_coverage(true),
            Some(serde_json::json!({
                "status": "partial",
                "reason": "startup_health_only",
            }))
        );
        assert_eq!(doctor_runtime_coverage(false), None);
    }

    #[test]
    fn only_explicit_doctor_runtime_requests_take_the_safe_route() {
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "tracedecay_runtime",
                "arguments": {
                    "format": "json",
                    "authority_audit": true,
                    "session_ingest_health": true,
                },
            },
        })
        .to_string();
        let parsed = parse_doctor_runtime_request(&request).expect("doctor runtime request");
        assert_eq!(parsed.id, Some(serde_json::json!(7)));
        assert!(!parsed.startup_health_only);
        assert!(!parsed.doctor_report_requested());
        assert!(parsed.should_serve_from_core(true));

        let ordinary = request.replace("\"authority_audit\":true", "\"authority_audit\":false");
        assert!(parse_doctor_runtime_request(&ordinary).is_none());

        let startup = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "tracedecay_runtime",
                "arguments": {
                    "format": "json",
                    "startup_health": true,
                },
            },
        })
        .to_string();
        let parsed =
            parse_doctor_runtime_request(&startup).expect("startup health runtime request");
        assert_eq!(parsed.id, Some(serde_json::json!(8)));
        assert!(parsed.startup_health_only);
        assert!(!parsed.doctor_report_requested());
    }

    #[test]
    fn requested_doctor_report_uses_core_only_until_the_ready_owner_is_published() {
        let request = doctor_report_request_line();
        let parsed = parse_doctor_runtime_request(&request).expect("Doctor report request");

        assert!(parsed.doctor_report_requested());
        assert!(parsed.should_serve_from_core(false));
        assert!(!parsed.should_serve_from_core(true));
    }

    #[tokio::test]
    async fn status_returns_typed_project_open_state_without_waiting_for_owner() {
        let root = tempfile::TempDir::new().expect("fixture root");
        let profile = root.path().join("profile");
        let handshake = handshake(
            root.path().join("project"),
            profile.clone(),
            profile.join("registry.db"),
        );
        let lifecycle = DaemonLifecycle::default();
        let setup_activity = lifecycle.try_enter().expect("setup activity");
        let mut transport = DoctorRouteTransport {
            lifecycle,
            output: String::new(),
            idle_before_write: false,
        };
        std::fs::create_dir_all(&profile).expect("fixture profile root");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&profile, std::fs::Permissions::from_mode(0o700))
                .expect("secure fixture profile root");
        }
        let store_administration = StoreAdministration::default().with_profile_identity(
            tracedecay_daemon_identity::profile_identity::load_or_create(&profile)
                .expect("load fixture profile identity"),
        );
        let _database_scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
            &profile,
            REGISTERED_RUNTIME_NONCE.fetch_add(1, Ordering::Relaxed),
            "core-doctor-status-project-open",
        )
        .expect("enter daemon database scope");
        let first_request = AuthenticatedFirstRequest::new(status_request_line());
        let project_open = ProjectOpenStatusV1 {
            state: ProjectOpenStatusStateV1::Converging,
            reason: ProjectOpenStatusReasonV1::DeferredRepositoryDiscovery,
            retry_after_ms: Some(250),
            detail: Some("repository discovery is deferred".to_owned()),
        };

        let outcome = serve_core_doctor_runtime_request(
            &mut transport,
            &handshake,
            &store_administration,
            CoreDoctorStatusV1 {
                project_open: Some(project_open),
                stalled_failure: None,
                git_watcher_health: None,
            },
            setup_activity,
            &first_request,
            || async { panic!("status must not probe the project owner") },
        )
        .await
        .expect("serve core status response");

        assert!(outcome.is_none());
        assert!(
            transport
                .output
                .contains(r#""reason":"deferred_repository_discovery""#)
        );
        assert!(transport.output.contains(r#""retry_after_ms":250"#));
        assert!(
            transport.output.contains(r#""reset_required_stores":[]"#),
            "{}",
            transport.output
        );
    }

    #[tokio::test]
    async fn status_uses_only_the_exact_published_core_during_full_admission() {
        let root = tempfile::TempDir::new().expect("fixture root");
        let project = root.path().join("project");
        let profile = root.path().join("profile");
        std::fs::create_dir_all(&project).expect("fixture project");
        std::fs::create_dir_all(&profile).expect("fixture profile");
        initialize_test_project(&project, &profile).await;
        let handshake = handshake(
            project.clone(),
            profile.clone(),
            profile.join("registry.db"),
        );
        let administration = StoreAdministration::default().with_profile_identity(
            tracedecay_daemon_identity::profile_identity::load_or_create(&profile)
                .expect("fixture profile identity"),
        );
        let _database_scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
            &profile,
            REGISTERED_RUNTIME_NONCE.fetch_add(1, Ordering::Relaxed),
            "status-published-core",
        )
        .expect("fixture daemon authority");
        let graph = crate::daemon::project_open_handshake::open_project_for_handshake(
            &project,
            &handshake,
            &administration,
            &CancellationToken::new(),
        )
        .await
        .expect("fixture project graph");
        let key = crate::daemon::project_open_admission::ProjectServerKey::from_open_project(
            &graph, &handshake,
        )
        .expect("fixture server identity");
        let route = crate::daemon::project_open_admission::ProjectRouteKey::from_handshake(
            &project, &handshake,
        )
        .expect("fixture route identity");
        let server =
            McpServer::new_with_context(McpServerConstructionContext::direct(graph, None)).await;
        administration
            .project_servers()
            .lock()
            .await
            .insert_pending_route(route, key.clone(), server);

        for stage in ["pending", "published", "foreign_scope", "retired"] {
            let mut selected = handshake.clone();
            match stage {
                "published" => {
                    assert!(
                        administration
                            .project_servers()
                            .lock()
                            .await
                            .mark_ready(&key)
                    );
                }
                "foreign_scope" => selected.scope_prefix = Some("other".to_owned()),
                "retired" => {
                    assert_eq!(
                        administration
                            .project_servers()
                            .lock()
                            .await
                            .remove_owner(&key.owner)
                            .len(),
                        1,
                    );
                }
                _ => {}
            }
            let lifecycle = DaemonLifecycle::default();
            let activity = lifecycle.try_enter().expect("status activity");
            let mut transport = DoctorRouteTransport {
                lifecycle,
                output: String::new(),
                idle_before_write: false,
            };
            let result = serve_core_doctor_runtime_request(
                &mut transport,
                &selected,
                &administration,
                CoreDoctorStatusV1 {
                    project_open: Some(ProjectOpenStatusV1 {
                        state: ProjectOpenStatusStateV1::Converging,
                        reason: ProjectOpenStatusReasonV1::Converging,
                        retry_after_ms: Some(50),
                        detail: None,
                    }),
                    stalled_failure: None,
                    git_watcher_health: None,
                },
                activity,
                &AuthenticatedFirstRequest::new(status_request_line()),
                || async { panic!("status must not open or audit the project") },
            )
            .await
            .expect("typed status routing");
            if stage == "published" {
                assert!(
                    result.is_some(),
                    "published graph status must reach its owner"
                );
                assert!(
                    transport.output.is_empty(),
                    "core must not fabricate unavailable status"
                );
            } else {
                assert!(
                    result.is_none(),
                    "{stage} must not borrow another serving route"
                );
                assert!(
                    transport
                        .output
                        .contains("exact_scope_generation_not_ready")
                );
            }
        }
    }

    #[tokio::test]
    async fn stalled_project_open_status_returns_typed_error_not_success() {
        let root = tempfile::TempDir::new().expect("fixture root");
        let profile = root.path().join("profile");
        let handshake = handshake(
            root.path().join("project"),
            profile.clone(),
            profile.join("registry.db"),
        );
        let lifecycle = DaemonLifecycle::default();
        let setup_activity = lifecycle.try_enter().expect("setup activity");
        let mut transport = DoctorRouteTransport {
            lifecycle,
            output: String::new(),
            idle_before_write: false,
        };
        std::fs::create_dir_all(&profile).expect("fixture profile root");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&profile, std::fs::Permissions::from_mode(0o700))
                .expect("secure fixture profile root");
        }
        let store_administration = StoreAdministration::default().with_profile_identity(
            tracedecay_daemon_identity::profile_identity::load_or_create(&profile)
                .expect("load fixture profile identity"),
        );
        let _database_scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
            &profile,
            REGISTERED_RUNTIME_NONCE.fetch_add(1, Ordering::Relaxed),
            "core-doctor-status-stalled-project-open",
        )
        .expect("enter daemon database scope");
        let first_request = AuthenticatedFirstRequest::new(status_request_line());
        let detail = "daemon project server capacity reached (capacity=8); retiring idle project 'project.capacity' is blocked: ClientLeases { count: 1 } / ProjectSessions";
        let project_open = ProjectOpenStatusV1 {
            state: ProjectOpenStatusStateV1::Stalled,
            reason: ProjectOpenStatusReasonV1::RetryBackoff,
            retry_after_ms: Some(1_000),
            detail: Some(detail.to_owned()),
        };

        let outcome = serve_core_doctor_runtime_request(
            &mut transport,
            &handshake,
            &store_administration,
            CoreDoctorStatusV1 {
                project_open: Some(project_open),
                stalled_failure: None,
                git_watcher_health: None,
            },
            setup_activity,
            &first_request,
            || async { panic!("stalled status must not probe the project owner") },
        )
        .await
        .expect("serve stalled status as a typed error");

        assert!(outcome.is_none());
        // `retry_backoff` is a coarse bucket: with no recorded failure the
        // honest fallback is the typed backoff, not a fabricated capacity
        // verdict.
        assert!(
            transport
                .output
                .contains(r#""kind":"project_route_open_backoff""#),
            "stalled status must be a typed backoff error: {}",
            transport.output
        );
        assert!(
            !transport
                .output
                .contains(r#""reason_code":"project_server_capacity_reached""#),
            "a retry_backoff stall must not fabricate a capacity verdict: {}",
            transport.output
        );
        assert!(
            transport.output.contains(r#""error""#),
            "stalled status must be a JSON-RPC error, not a success snapshot: {}",
            transport.output
        );
        assert!(
            !transport.output.contains(r#""state":"stalled""#),
            "stalled status must not exit as a successful project_open snapshot: {}",
            transport.output
        );
    }

    #[tokio::test]
    async fn stalled_project_open_doctor_report_returns_typed_error_not_closed_connection() {
        let root = tempfile::TempDir::new().expect("fixture root");
        let profile = root.path().join("profile");
        let handshake = handshake(
            root.path().join("project"),
            profile.clone(),
            profile.join("registry.db"),
        );
        let lifecycle = DaemonLifecycle::default();
        let setup_activity = lifecycle.try_enter().expect("setup activity");
        let mut transport = DoctorRouteTransport {
            lifecycle,
            output: String::new(),
            idle_before_write: false,
        };
        std::fs::create_dir_all(&profile).expect("fixture profile root");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&profile, std::fs::Permissions::from_mode(0o700))
                .expect("secure fixture profile root");
        }
        let store_administration = StoreAdministration::default().with_profile_identity(
            tracedecay_daemon_identity::profile_identity::load_or_create(&profile)
                .expect("load fixture profile identity"),
        );
        let _database_scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
            &profile,
            REGISTERED_RUNTIME_NONCE.fetch_add(1, Ordering::Relaxed),
            "core-doctor-report-stalled-project-open",
        )
        .expect("enter daemon database scope");
        let first_request = AuthenticatedFirstRequest::new(doctor_report_request_line());
        let detail = "daemon project server capacity reached (capacity=8); retiring idle project 'project.capacity' is blocked: ClientLeases { count: 1 } / ProjectSessions";
        let project_open = ProjectOpenStatusV1 {
            state: ProjectOpenStatusStateV1::Stalled,
            reason: ProjectOpenStatusReasonV1::RetryBackoff,
            retry_after_ms: Some(1_000),
            detail: Some(detail.to_owned()),
        };
        let stalled_failure = ProjectOpenFailure::from_error(
            &tracedecay_domain::errors::TraceDecayError::project_route(
                tracedecay_daemon_protocol::PROJECT_SERVER_CAPACITY_REASON_CODE,
                true,
                detail.to_owned(),
            ),
        );

        let outcome = serve_core_doctor_runtime_request(
            &mut transport,
            &handshake,
            &store_administration,
            CoreDoctorStatusV1 {
                project_open: Some(project_open),
                stalled_failure: Some(stalled_failure),
                git_watcher_health: None,
            },
            setup_activity,
            &first_request,
            || async { panic!("stalled doctor must not open the project owner") },
        )
        .await
        .expect("stalled doctor must answer with a frame");

        assert!(outcome.is_none());
        assert!(
            transport
                .output
                .contains(r#""reason_code":"project_server_capacity_reached""#),
            "stalled doctor must be a typed capacity error, not a closed connection: {}",
            transport.output
        );
    }

    #[tokio::test]
    async fn unix_doctor_probe_drops_activity_before_core_response_write() {
        let root = tempfile::TempDir::new().expect("fixture root");
        let profile = root.path().join("profile");
        let mut handshake = handshake(
            root.path().join("project"),
            profile.clone(),
            profile.join("registry.db"),
        );
        handshake.project_path = None;
        let lifecycle = DaemonLifecycle::default();
        let setup_activity = lifecycle.try_enter().expect("setup activity");
        lifecycle.begin_draining();
        let mut transport = DoctorRouteTransport {
            lifecycle,
            output: String::new(),
            idle_before_write: false,
        };
        let store_administration = StoreAdministration::default();

        let first_request = AuthenticatedFirstRequest::new(doctor_report_request_line());
        let outcome = serve_core_doctor_runtime_request(
            &mut transport,
            &handshake,
            &store_administration,
            CoreDoctorStatusV1 {
                project_open: None,
                stalled_failure: None,
                git_watcher_health: Some(serde_json::json!({
                    "status": "degraded",
                    "coverage": "degraded_poll",
                    "reason": "watch_capacity_reached",
                })),
            },
            setup_activity,
            &first_request,
            || async { Ok(false) },
        )
        .await
        .expect("serve core Doctor response");

        assert!(outcome.is_none());
        assert!(transport.idle_before_write);
        assert_ne!(transport.output, "");
        assert!(transport.output.contains(r#""kind":"unknown""#));
        assert!(
            transport
                .output
                .contains(r#""reason":"doctor_report_owner_warming""#)
        );
        assert!(
            transport.output.contains("git_watcher") && transport.output.contains("degraded_poll"),
            "the production core Doctor response must expose watcher health"
        );
    }

    #[tokio::test]
    async fn doctor_report_probe_answers_project_not_enrolled_without_closing() {
        let root = tempfile::TempDir::new().expect("fixture root");
        let profile = root.path().join("profile");
        let handshake = handshake(
            root.path().join("project"),
            profile.clone(),
            profile.join("registry.db"),
        );
        let lifecycle = DaemonLifecycle::default();
        let setup_activity = lifecycle.try_enter().expect("setup activity");
        lifecycle.begin_draining();
        let mut transport = DoctorRouteTransport {
            lifecycle,
            output: String::new(),
            idle_before_write: false,
        };
        let store_administration = StoreAdministration::default();
        let first_request = AuthenticatedFirstRequest::new(doctor_report_request_line());
        let detail = "no TraceDecay index found at '/tmp/unenrolled'; run 'tracedecay init'";

        let outcome = serve_core_doctor_runtime_request(
            &mut transport,
            &handshake,
            &store_administration,
            CoreDoctorStatusV1 {
                project_open: None,
                stalled_failure: None,
                git_watcher_health: None,
            },
            setup_activity,
            &first_request,
            || async {
                Err(tracedecay_domain::errors::TraceDecayError::project_route(
                    tracedecay_daemon_protocol::PROJECT_NOT_ENROLLED_REASON_CODE,
                    false,
                    detail,
                ))
            },
        )
        .await
        .expect("not-enrolled is a response, not a closed connection");

        assert!(outcome.is_none());
        assert!(
            transport
                .output
                .contains(r#""reason_code":"project_not_enrolled""#),
            "doctor probe response: {}",
            transport.output
        );
        assert!(
            transport.output.contains(r#""retryable":false"#),
            "doctor probe response: {}",
            transport.output
        );
        assert!(
            !transport
                .output
                .contains(r#""reason":"doctor_report_owner_warming""#),
            "not-enrolled must not be reported as a warming owner: {}",
            transport.output
        );
    }

    #[tokio::test]
    async fn doctor_report_probe_answers_discovery_blocked_without_closing() {
        let root = tempfile::TempDir::new().expect("fixture root");
        let profile = root.path().join("profile");
        let project = root.path().join("blocked");
        let handshake = handshake(
            project.clone(),
            profile.clone(),
            profile.join("registry.db"),
        );
        let lifecycle = DaemonLifecycle::default();
        let setup_activity = lifecycle.try_enter().expect("setup activity");
        let mut transport = DoctorRouteTransport {
            lifecycle,
            output: String::new(),
            idle_before_write: false,
        };
        let store_administration = StoreAdministration::default();
        let first_request = AuthenticatedFirstRequest::new(doctor_report_request_line());
        let detail = format!("repository discovery blocked on {}", project.display());

        let outcome = serve_core_doctor_runtime_request(
            &mut transport,
            &handshake,
            &store_administration,
            CoreDoctorStatusV1 {
                project_open: None,
                stalled_failure: None,
                git_watcher_health: None,
            },
            setup_activity,
            &first_request,
            {
                let detail = detail.clone();
                move || async move {
                    Err(tracedecay_domain::errors::TraceDecayError::project_route(
                        tracedecay_runtime_core::git_discovery::REPOSITORY_DISCOVERY_DEFERRED_REASON_CODE,
                        true,
                        detail,
                    ))
                }
            },
        )
        .await
        .expect("discovery-blocked is a response, not a closed connection");

        assert!(outcome.is_none());
        assert!(
            transport
                .output
                .contains(r#""reason_code":"repository_discovery_deferred""#),
            "doctor probe response: {}",
            transport.output
        );
        assert!(
            transport.output.contains("repository discovery blocked on"),
            "doctor probe response: {}",
            transport.output
        );
        assert!(
            !transport.output.contains("daemon closed the connection"),
            "discovery-blocked must not be reported as a closed connection: {}",
            transport.output
        );
    }

    #[tokio::test]
    async fn doctor_report_probe_still_propagates_other_readiness_errors() {
        let root = tempfile::TempDir::new().expect("fixture root");
        let profile = root.path().join("profile");
        let handshake = handshake(
            root.path().join("project"),
            profile.clone(),
            profile.join("registry.db"),
        );
        let lifecycle = DaemonLifecycle::default();
        let setup_activity = lifecycle.try_enter().expect("setup activity");
        let mut transport = DoctorRouteTransport {
            lifecycle,
            output: String::new(),
            idle_before_write: false,
        };
        let store_administration = StoreAdministration::default();
        let first_request = AuthenticatedFirstRequest::new(doctor_report_request_line());

        let outcome = serve_core_doctor_runtime_request(
            &mut transport,
            &handshake,
            &store_administration,
            CoreDoctorStatusV1 {
                project_open: None,
                stalled_failure: None,
                git_watcher_health: None,
            },
            setup_activity,
            &first_request,
            || async {
                Err(tracedecay_domain::errors::TraceDecayError::Config {
                    message: "project route probe failed".to_string(),
                })
            },
        )
        .await;

        let Err(error) = outcome else {
            panic!("non-enrollment probe errors still close as typed failures");
        };
        assert!(error.to_string().contains("project route probe failed"));
        assert!(
            transport.output.is_empty(),
            "an unrelated probe error must not be rewritten as a doctor report"
        );
    }

    #[tokio::test]
    async fn portable_doctor_probe_preserves_activity_for_ready_owner_fallthrough() {
        let root = tempfile::TempDir::new().expect("fixture root");
        let profile = root.path().join("profile");
        let handshake = handshake(
            root.path().join("project"),
            profile.clone(),
            profile.join("registry.db"),
        );
        let lifecycle = DaemonLifecycle::default();
        let setup_activity = lifecycle.try_enter().expect("setup activity");
        let mut transport = DoctorRouteTransport {
            lifecycle: lifecycle.clone(),
            output: String::new(),
            idle_before_write: false,
        };
        let store_administration = StoreAdministration::default();

        let first_request = AuthenticatedFirstRequest::new(doctor_report_request_line());
        let outcome = serve_core_doctor_runtime_request(
            &mut transport,
            &handshake,
            &store_administration,
            CoreDoctorStatusV1 {
                project_open: None,
                stalled_failure: None,
                git_watcher_health: None,
            },
            setup_activity,
            &first_request,
            || async { Ok(true) },
        )
        .await
        .expect("fall through to ready owner");

        assert!(outcome.is_some());
        assert_eq!(transport.output, "");
        drop(outcome);
        lifecycle.begin_draining();
        tokio::time::timeout(std::time::Duration::from_secs(1), lifecycle.wait_for_idle())
            .await
            .expect("fallthrough activity drops with caller ownership");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fast_runtime_snapshot_uses_retained_liveness_without_storage_audit() {
        let root = tempfile::TempDir::new().unwrap();
        let project = root.path().join("project");
        let profile = root.path().join("profile");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&profile).unwrap();
        initialize_test_project(&project, &profile).await;
        let handshake = handshake(
            project.clone(),
            profile.clone(),
            profile.join("registry.db"),
        );
        let store_administration = StoreAdministration::default().with_profile_identity(
            tracedecay_daemon_identity::profile_identity::load_or_create(&profile)
                .expect("load fixture profile identity"),
        );
        let _database_scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
            &profile,
            REGISTERED_RUNTIME_NONCE.fetch_add(1, Ordering::Relaxed),
            "core-doctor-fast-runtime-health",
        )
        .expect("enter daemon database scope");
        let graph = crate::daemon::project_open_handshake::open_project_for_handshake(
            &project,
            &handshake,
            &store_administration,
            &CancellationToken::new(),
        )
        .await
        .expect("open retained project graph");
        let key = crate::daemon::project_open_admission::ProjectServerKey::from_open_project(
            &graph, &handshake,
        )
        .expect("project server key");
        let route_live = Arc::new(AtomicBool::new(true));
        let server = McpServer::new_with_context(
            McpServerConstructionContext::direct(graph, None)
                .with_project_server_live(Arc::clone(&route_live)),
        )
        .await;
        store_administration
            .project_servers()
            .lock()
            .await
            .insert(key, server);
        let build_version =
            tracedecay_project::product_runtime::register_fixture_product_runtime().build_version();
        let value = super::doctor_runtime_value(
            &handshake,
            &store_administration,
            None,
            false,
            None,
            build_version,
        )
        .await;

        assert_eq!(
            value.pointer("/doctor_runtime/status"),
            Some(&serde_json::json!("retained")),
            "a skipped integrity probe must not be reported as live"
        );
        assert_eq!(
            value.pointer("/doctor_runtime/reason"),
            Some(&serde_json::json!("storage_integrity_not_reobserved")),
            "retained admission must name the observation it skipped"
        );
        assert_eq!(
            value.pointer("/database/quick_check_ok"),
            Some(&serde_json::Value::Null),
            "the core runtime snapshot must not run quick_check"
        );
        assert!(
            value.pointer("/database/wal_size_bytes").is_none()
                && value.pointer("/database/shm_size_bytes").is_none(),
            "runtime health must not expose SQLite sidecar implementation details"
        );
    }

    #[tokio::test]
    async fn cold_missing_store_reports_unavailable_without_creating_files() {
        let root = tempfile::TempDir::new().unwrap();
        let project = root.path().join("project");
        let profile = root.path().join("profile");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&profile).unwrap();
        let handshake = handshake(project, profile.clone(), profile.join("registry.db"));
        let before = filesystem_manifest(root.path());

        let value = cold_doctor_runtime_value(&handshake).await;

        assert_eq!(filesystem_manifest(root.path()), before);
        assert_eq!(
            value.pointer("/doctor_runtime/reason"),
            Some(&serde_json::json!("project_store_missing"))
        );
        assert_eq!(
            value.pointer("/session_temporal_health/status"),
            Some(&serde_json::json!("unavailable"))
        );
        assert_eq!(
            value.pointer("/session_temporal_health/findings"),
            None,
            "a missing current store is an unavailable state, not a migration finding"
        );
    }

    #[tokio::test]
    async fn malformed_store_returns_fixed_safe_error_without_mutation() {
        let root = tempfile::TempDir::new().unwrap();
        let project = root.path().join("project");
        let profile = root.path().join("profile");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&profile).unwrap();
        let layout = initialize_test_project(&project, &profile).await;
        let db_path = layout.graph_db_path;
        std::fs::write(&db_path, b"malformed doctor fixture").unwrap();
        let handshake = handshake(project, profile.clone(), profile.join("registry.db"));
        let before = filesystem_manifest(root.path());

        let value = cold_doctor_runtime_value(&handshake).await;

        assert_eq!(filesystem_manifest(root.path()), before);
        assert_eq!(
            value.pointer("/doctor_runtime/reason"),
            Some(&serde_json::json!("project_store_authority_unavailable"))
        );
        assert_eq!(
            value.pointer("/database/quick_check_error"),
            Some(&serde_json::json!("project_store_authority_unavailable"))
        );
        assert!(!value.to_string().contains("malformed doctor fixture"));
    }

    #[tokio::test]
    async fn locked_store_returns_fixed_reason_without_filesystem_changes() {
        let root = tempfile::TempDir::new().unwrap();
        let project = root.path().join("project");
        let profile = root.path().join("profile");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&profile).unwrap();
        let layout = initialize_test_project(&project, &profile).await;
        let db_path = layout.graph_db_path;
        let connection = Connection::open(&db_path).unwrap();
        connection
            .execute_batch("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;")
            .unwrap();
        let handshake = handshake(project, profile.clone(), profile.join("registry.db"));
        let before = filesystem_manifest(root.path());

        let value = cold_doctor_runtime_value(&handshake).await;

        assert_eq!(filesystem_manifest(root.path()), before);
        assert_eq!(
            value.pointer("/doctor_runtime/reason"),
            Some(&serde_json::json!("project_store_authority_unavailable"))
        );
        assert_eq!(
            value.pointer("/doctor_runtime/status"),
            Some(&serde_json::json!("unavailable"))
        );
        assert!(!value.to_string().contains(&db_path.display().to_string()));
        connection.execute("ROLLBACK", ()).unwrap();
    }

    #[tokio::test]
    async fn cold_uninitialized_sessions_store_reports_fixed_reason_without_artifacts() {
        let root = tempfile::TempDir::new().unwrap();
        let project = root.path().join("project");
        let profile = root.path().join("profile");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&profile).unwrap();
        let registry_path = profile.join("registry.db");
        let layout = initialize_test_project(&project, &profile).await;
        let session_path = layout.sessions_db_path;
        std::fs::create_dir_all(session_path.parent().unwrap()).unwrap();
        std::fs::write(&session_path, []).unwrap();
        assert!(
            session_path.is_file(),
            "fixture must provide an uninitialized sessions placeholder"
        );
        assert!(
            !has_sqlite_database_header(&session_path).unwrap_or(true),
            "sessions placeholder must not be a SQLite database yet"
        );
        let handshake = handshake(project, profile.clone(), registry_path);
        let before = filesystem_manifest(root.path());

        let value = cold_doctor_runtime_value(&handshake).await;

        assert_eq!(filesystem_manifest(root.path()), before);
        assert_eq!(
            value.pointer("/doctor_runtime/status"),
            Some(&serde_json::json!("unavailable"))
        );
        assert_eq!(
            value.pointer("/session_temporal_health/status"),
            Some(&serde_json::json!("unavailable"))
        );
        assert_eq!(
            value.pointer("/session_temporal_health/reason"),
            Some(&serde_json::json!("project_store_authority_unavailable"))
        );
    }
}
