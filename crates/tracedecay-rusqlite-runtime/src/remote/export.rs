//! Verbatim operator export of one Remote-node store's records.
//!
//! An export reads the fixed node-local tables in rowid order through the
//! store's own registered handle, one bounded page at a time, and returns each
//! cell exactly as stored. It never decrypts the spool and never writes, so it
//! serves while the Remote Brain listener is disabled and after revocation.

use std::fmt::Write as _;

use super::*;

/// Most rows one export page returns.
pub const MAX_REMOTE_NODE_EXPORT_PAGE_ROWS: u16 = 500;

/// The node-local tables an export covers, in a stable order.
#[must_use]
pub fn remote_node_export_tables() -> &'static [&'static str] {
    super::schema::REMOTE_NODE_LOCAL_TABLES
}

/// One stored SQLite cell. Blobs, such as spool nonces and ciphertext, are
/// lowercase hex of the stored bytes.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum RemoteNodeExportCellV1 {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    BlobHex(String),
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteNodeExportRowV1 {
    pub rowid: i64,
    /// One cell per column of [`RemoteNodeExportPageV1::columns`].
    pub cells: Vec<RemoteNodeExportCellV1>,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteNodeExportPageV1 {
    pub table: String,
    pub columns: Vec<String>,
    pub rows: Vec<RemoteNodeExportRowV1>,
    /// The rowid to resume after, or `None` once the table is exhausted.
    pub next_after_rowid: Option<i64>,
}

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, thiserror::Error, serde::Serialize, serde::Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum RemoteNodeExportErrorV1 {
    #[error("remote node export names no exported table or an invalid page")]
    InvalidRequest,
    #[error("remote node store is corrupt")]
    Corruption,
    #[error("remote node store is unavailable")]
    Unavailable,
}

impl RemoteSqliteStorageV1 {
    /// Up to `limit` rows of `table` after `after_rowid`, in rowid order.
    #[tracing::instrument(name = "remote.node_export_page", level = "trace", skip_all)]
    pub fn export_records_page(
        &self,
        table: &str,
        after_rowid: i64,
        limit: u16,
    ) -> Result<RemoteNodeExportPageV1, RemoteNodeExportErrorV1> {
        let Some(table) = remote_node_export_tables()
            .iter()
            .copied()
            .find(|candidate| *candidate == table)
        else {
            return Err(RemoteNodeExportErrorV1::InvalidRequest);
        };
        if limit == 0 || limit > MAX_REMOTE_NODE_EXPORT_PAGE_ROWS || after_rowid < 0 {
            return Err(RemoteNodeExportErrorV1::InvalidRequest);
        }
        // `table` is one of the fixed schema names above, never caller text.
        let ExactSqlRows { columns, rows } = query(
            self.handle(),
            &format!(
                "SELECT rowid AS export_rowid, * FROM {table}
                 WHERE rowid > ?1 ORDER BY rowid LIMIT ?2"
            ),
            vec![
                ExactSqlValue::Integer(after_rowid),
                ExactSqlValue::Integer(i64::from(limit)),
            ],
        )
        .map_err(map_export_error)?;
        let columns: Vec<String> = columns.into_iter().skip(1).collect();
        let mut exported = Vec::with_capacity(rows.len());
        for row in rows {
            let mut values = row.values.into_iter();
            let Some(ExactSqlValue::Integer(rowid)) = values.next() else {
                return Err(RemoteNodeExportErrorV1::Corruption);
            };
            let cells: Vec<RemoteNodeExportCellV1> = values.map(export_cell).collect();
            if cells.len() != columns.len() || rowid <= after_rowid {
                return Err(RemoteNodeExportErrorV1::Corruption);
            }
            exported.push(RemoteNodeExportRowV1 { rowid, cells });
        }
        let next_after_rowid = if exported.len() == usize::from(limit) {
            exported.last().map(|row| row.rowid)
        } else {
            None
        };
        Ok(RemoteNodeExportPageV1 {
            table: table.to_owned(),
            columns,
            rows: exported,
            next_after_rowid,
        })
    }
}

fn export_cell(value: ExactSqlValue) -> RemoteNodeExportCellV1 {
    match value {
        ExactSqlValue::Null => RemoteNodeExportCellV1::Null,
        ExactSqlValue::Integer(value) => RemoteNodeExportCellV1::Integer(value),
        ExactSqlValue::Real(value) => RemoteNodeExportCellV1::Real(value),
        ExactSqlValue::Text(value) => RemoteNodeExportCellV1::Text(value),
        ExactSqlValue::Blob(bytes) => {
            let mut hex = String::with_capacity(bytes.len() * 2);
            for byte in bytes {
                let _ = write!(hex, "{byte:02x}");
            }
            RemoteNodeExportCellV1::BlobHex(hex)
        }
    }
}

fn map_export_error(error: RemoteSqliteStorageErrorV1) -> RemoteNodeExportErrorV1 {
    match error {
        RemoteSqliteStorageErrorV1::Corruption
        | RemoteSqliteStorageErrorV1::BindingMismatch
        | RemoteSqliteStorageErrorV1::ResetRequired => RemoteNodeExportErrorV1::Corruption,
        _ => RemoteNodeExportErrorV1::Unavailable,
    }
}
