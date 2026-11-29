//! A bounded snapshot of canonical ownership decisions for native session
//! directories. It is a pass-local view, not a second ownership authority.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;

use rusqlite::{Connection, params};

use crate::observation::ObservationCancellation;
use crate::runtime::host_scan::{HOST_SCAN_WINDOW, HostScanBudget};
use crate::runtime::shared::ProjectMembership;
use crate::runtime::snapshot_observation::MAX_SNAPSHOT_METADATA_BYTES;
use crate::runtime::source::{TranscriptIngestError, TranscriptIngestResult};

use super::{
    MAX_ID_BYTES, MAX_MESSAGES_PER_PASS, OpenCodeScanSource, install_progress_handler,
    invalid_frame, scan_error, sql_text,
};

pub(super) type MembershipSnapshot = Arc<BTreeMap<String, bool>>;

pub(super) async fn sample(
    source: &OpenCodeScanSource,
    reader: Option<tracedecay_rusqlite_runtime::VerifiedReader>,
    source_file_identity: u64,
    cancellation: &ObservationCancellation,
) -> TranscriptIngestResult<Option<MembershipSnapshot>> {
    let source = source.clone();
    let cancellation = cancellation.clone();
    tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
        let reader = match reader {
            Some(reader) => reader,
            None => tracedecay_rusqlite_runtime::open_verified_read_snapshot(&source.source_path)
                .map_err(|error| {
                    scan_error("open OpenCode scope snapshot", &source.source_path, error)
                })?,
        };
        if reader.file_identity() != source_file_identity {
            return Err(TranscriptIngestError::ScanGenerationChanged {
                path: source.source_path.clone(),
            });
        }
        // Scope metadata has its own bound, so an uncertified census cannot
        // consume the transcript grant and starve durable row progress.
        let mut budget = HostScanBudget::new(
            MAX_SNAPSHOT_METADATA_BYTES,
            MAX_MESSAGES_PER_PASS,
            Instant::now() + HOST_SCAN_WINDOW,
            cancellation,
        );
        read_membership(reader.connection(), &source, &mut budget)
    })
    .await
    .map_err(|_| TranscriptIngestError::BlockingScanTaskFailed {
        provider: "opencode",
    })?
}

fn read_membership(
    connection: &Connection,
    source: &OpenCodeScanSource,
    budget: &mut HostScanBudget,
) -> TranscriptIngestResult<Option<MembershipSnapshot>> {
    install_progress_handler(connection, &source.source_path, budget)?;
    let matcher = source.scope_matcher();
    let mut statement = connection
        .prepare(
            "SELECT DISTINCT CASE WHEN length(directory) <= ?1 THEN directory ELSE NULL END
             FROM session ORDER BY 1 LIMIT ?2",
        )
        .map_err(|error| {
            scan_error("prepare OpenCode scope census", &source.source_path, error)
        })?;
    let mut rows = match statement.query(params![
        MAX_ID_BYTES,
        i64::try_from(MAX_MESSAGES_PER_PASS + 1).map_err(|_| invalid_frame())?
    ]) {
        Ok(rows) => rows,
        Err(_) if !budget.checkpoint() => return Ok(None),
        Err(error) => {
            return Err(scan_error(
                "query OpenCode scope census",
                &source.source_path,
                error,
            ));
        }
    };
    let mut membership = BTreeMap::new();
    loop {
        if !budget.checkpoint() {
            return Ok(None);
        }
        let row = match rows.next() {
            Ok(Some(row)) => row,
            Ok(None) => return Ok(Some(Arc::new(membership))),
            Err(_) if !budget.checkpoint() => return Ok(None),
            Err(error) => {
                return Err(scan_error(
                    "read OpenCode scope census",
                    &source.source_path,
                    error,
                ));
            }
        };
        if !budget.try_charge_unit() {
            return Ok(None);
        }
        let Some(directory) = sql_text(row, 0, &source.source_path, "decode scope directory")?
        else {
            return Ok(None);
        };
        if !budget.try_charge_input(directory.len() as u64) {
            return Ok(None);
        }
        let accepted = match matcher.membership(Some(std::path::Path::new(&directory))) {
            ProjectMembership::Match => true,
            ProjectMembership::NoMatch => false,
            ProjectMembership::Unknown => return Ok(None),
        };
        membership.insert(directory, accepted);
    }
}
