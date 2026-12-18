//! Listener-free operator reads of Remote Brain records.
//!
//! The ledger read returns a project's committed observations with their
//! receipts, replay provenance and writer fences. The node export pages every
//! node-store table verbatim. Both run on the authenticated loopback HTTP
//! application, so they serve with the Remote Brain TLS listener disabled and
//! need no enrollment credential, trust root or query policy.

use axum::extract::{Json, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use tracedecay_domain::BrainNodeId;
use tracedecay_domain::errors::{Result, TraceDecayError};
use tracedecay_global_db::RemoteDeletionTombstone;
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_rusqlite_runtime::remote::{
    RemoteNodeExportErrorV1, RemoteNodeExportPageV1, remote_node_export_tables,
};
use tracedecay_store_runtime::remote_ledger::{
    RemoteLedgerPageV1, RemoteLedgerReadErrorV1, RemoteLedgerReadRequestV1,
};

use super::http_application::{
    DaemonHttpApplicationRegistry, live_daemon_unavailable, live_local_http,
};

/// What a full export must cover on this daemon.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteExportInventoryV1 {
    pub profile_id: String,
    pub deletion_tombstones: Vec<RemoteDeletionTombstone>,
    pub nodes: Vec<BrainNodeId>,
    pub tables: Vec<String>,
    /// Projects whose session store is mounted as a replay target now.
    pub mounted_projects: Vec<tracedecay_domain::ProjectId>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteNodeExportRequestV1 {
    pub node_id: BrainNodeId,
    pub table: String,
    pub after_rowid: i64,
    pub limit: u16,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum RemoteExportRefusalV1 {
    NodeNotRegistered,
    InvalidRequest,
    ProjectNotMounted,
    Corruption,
    Unavailable,
}

impl IntoResponse for RemoteExportRefusalV1 {
    fn into_response(self) -> Response {
        let status = match self {
            Self::NodeNotRegistered => StatusCode::NOT_FOUND,
            Self::InvalidRequest => StatusCode::BAD_REQUEST,
            Self::Corruption => StatusCode::INTERNAL_SERVER_ERROR,
            Self::ProjectNotMounted | Self::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
        };
        (status, Json(serde_json::json!({ "code": self }))).into_response()
    }
}

impl From<RemoteLedgerReadErrorV1> for RemoteExportRefusalV1 {
    fn from(error: RemoteLedgerReadErrorV1) -> Self {
        match error {
            RemoteLedgerReadErrorV1::InvalidRequest => Self::InvalidRequest,
            RemoteLedgerReadErrorV1::ProjectNotMounted => Self::ProjectNotMounted,
            RemoteLedgerReadErrorV1::Corruption => Self::Corruption,
            RemoteLedgerReadErrorV1::Unavailable => Self::Unavailable,
        }
    }
}

impl From<RemoteNodeExportErrorV1> for RemoteExportRefusalV1 {
    fn from(error: RemoteNodeExportErrorV1) -> Self {
        match error {
            RemoteNodeExportErrorV1::InvalidRequest => Self::InvalidRequest,
            RemoteNodeExportErrorV1::Corruption => Self::Corruption,
            RemoteNodeExportErrorV1::Unavailable => Self::Unavailable,
        }
    }
}

#[tracing::instrument(
    name = "daemon.http.application.remote_export_inventory",
    level = "trace",
    skip_all
)]
pub(super) async fn remote_export_inventory(
    State(registry): State<DaemonHttpApplicationRegistry>,
) -> Response {
    let Some(runtime) = registry.remote_runtime() else {
        return RemoteExportRefusalV1::Unavailable.into_response();
    };
    let Ok(nodes) = runtime.remote_credential_authority().registered_node_ids() else {
        return RemoteExportRefusalV1::Unavailable.into_response();
    };
    let Ok(mounted_projects) = runtime.remote_replay_transaction().registered_project_ids() else {
        return RemoteExportRefusalV1::Unavailable.into_response();
    };
    let profile_id = runtime.profile_id().as_str();
    let Ok(database) = runtime.profile_database().await else {
        return RemoteExportRefusalV1::Unavailable.into_response();
    };
    let deletion_tombstones = match database.remote_deletion_tombstones(profile_id).await {
        Ok(records) => records,
        Err(error) => {
            tracing::warn!(%error, "cannot read profile deletion records for remote export");
            return RemoteExportRefusalV1::Unavailable.into_response();
        }
    };
    Json(RemoteExportInventoryV1 {
        profile_id: profile_id.to_owned(),
        deletion_tombstones,
        nodes,
        tables: remote_node_export_tables()
            .iter()
            .map(|table| (*table).to_owned())
            .collect(),
        mounted_projects,
    })
    .into_response()
}

#[tracing::instrument(
    name = "daemon.http.application.remote_node_export",
    level = "trace",
    skip_all
)]
pub(super) async fn export_remote_node(
    State(registry): State<DaemonHttpApplicationRegistry>,
    Json(request): Json<RemoteNodeExportRequestV1>,
) -> Response {
    let Some(runtime) = registry.remote_runtime() else {
        return RemoteExportRefusalV1::Unavailable.into_response();
    };
    let storage = match runtime
        .remote_credential_authority()
        .registered_node_storage(&request.node_id)
    {
        Ok(Some(storage)) => storage,
        Ok(None) => return RemoteExportRefusalV1::NodeNotRegistered.into_response(),
        Err(_) => return RemoteExportRefusalV1::Unavailable.into_response(),
    };
    // The node store answers through synchronous exact-SQL reads.
    let page = tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
        storage.export_records_page(&request.table, request.after_rowid, request.limit)
    })
    .await;
    match page {
        Ok(Ok(page)) => Json(page).into_response(),
        Ok(Err(error)) => RemoteExportRefusalV1::from(error).into_response(),
        Err(_) => RemoteExportRefusalV1::Unavailable.into_response(),
    }
}

#[tracing::instrument(
    name = "daemon.http.application.remote_ledger_read",
    level = "trace",
    skip_all
)]
pub(super) async fn read_remote_ledger(
    State(registry): State<DaemonHttpApplicationRegistry>,
    Json(request): Json<RemoteLedgerReadRequestV1>,
) -> Response {
    let Some(runtime) = registry.remote_runtime() else {
        return RemoteExportRefusalV1::Unavailable.into_response();
    };
    let ledger = runtime.remote_replay_transaction();
    let mut read = ledger.read_remote_ledger(&request).await;
    if matches!(read, Err(RemoteLedgerReadErrorV1::ProjectNotMounted)) {
        // Mounting the registered project's session store registers it as
        // the replay target the ledger reads. A project whose session
        // authority this daemon has not opened yet stays unmounted.
        match runtime
            .mount_registered_project_sessions(request.project_id.clone())
            .await
        {
            Ok(lease) => {
                drop(lease);
                read = ledger.read_remote_ledger(&request).await;
            }
            Err(error) => {
                tracing::warn!(%error, "remote ledger project session store did not mount");
            }
        }
    }
    match read {
        Ok(page) => Json(page).into_response(),
        Err(error) => RemoteExportRefusalV1::from(error).into_response(),
    }
}

/// Reads one ledger page through the running daemon. Never opens a store.
pub fn live_remote_ledger(
    profile: &ProfileRoot,
    request: &RemoteLedgerReadRequestV1,
) -> Result<RemoteLedgerPageV1> {
    live_remote_export_call(profile, "/remote-ledger", Some(request), "remote ledger")
}

/// The node stores, tables and mounted projects the running daemon holds.
pub fn live_remote_export_inventory(profile: &ProfileRoot) -> Result<RemoteExportInventoryV1> {
    live_remote_export_call::<(), _>(
        profile,
        "/remote-nodes/inventory",
        None,
        "remote export inventory",
    )
}

/// Reads one verbatim node-store page through the running daemon.
pub fn live_remote_node_export(
    profile: &ProfileRoot,
    request: &RemoteNodeExportRequestV1,
) -> Result<RemoteNodeExportPageV1> {
    live_remote_export_call(
        profile,
        "/remote-nodes/export",
        Some(request),
        "remote node export",
    )
}

fn live_remote_export_call<B: Serialize, T: serde::de::DeserializeOwned>(
    profile: &ProfileRoot,
    path: &str,
    body: Option<&B>,
    operation: &str,
) -> Result<T> {
    let (origin, auth_token, agent) = live_local_http(profile)?;
    let url = format!("{origin}{path}");
    let sent = match body {
        Some(body) => agent
            .post(&url)
            .header("Authorization", format!("Bearer {auth_token}"))
            .header("Origin", origin)
            .send_json(body),
        None => agent
            .get(&url)
            .header("Authorization", format!("Bearer {auth_token}"))
            .header("Origin", origin)
            .call(),
    };
    let mut response = sent.map_err(|_| live_daemon_unavailable(profile))?;
    let status = response.status().as_u16();
    if status != 200 {
        let body = response.body_mut().read_to_string().unwrap_or_default();
        return Err(TraceDecayError::tool_refused(
            operation.to_owned(),
            serde_json::from_str::<serde_json::Value>(&body)
                .ok()
                .and_then(|value| value["code"].as_str().map(str::to_owned)),
            Some(format!("TraceDecay daemon answered HTTP {status}")),
        ));
    }
    response
        .body_mut()
        .read_json()
        .map_err(|error| TraceDecayError::Config {
            message: format!("TraceDecay daemon {operation} was not a typed page: {error}"),
        })
}
