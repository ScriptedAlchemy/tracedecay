#[cfg(unix)]
use std::os::unix::fs::MetadataExt as _;
use std::path::{Path, PathBuf};

use tracedecay_domain::ObservationSourceGenerationV1;
use tracedecay_private_fs::{ChangeClockReading, RewriteWitness};

use super::opencode::scan_error;
use crate::runtime::host_scan::HostScanBudget;
use crate::runtime::source::{
    HostCoverageReason, TranscriptIngestError, TranscriptIngestResult, canonical_framed_sha256,
    content_hash64,
};

const PROVIDER: &str = "opencode";
/// A verified snapshot establishes the physical source identity before admission.
/// Content changes are identified by each record's existing payload digest.
pub(super) struct OpenCodeDatabase {
    pub(super) reader: tracedecay_rusqlite_runtime::VerifiedReader,
    pub(super) generation: ObservationSourceGenerationV1,
    pub(super) source_file_identity: u64,
    /// Only equal settled witnesses of the main database and WAL can certify
    /// an unchanged family across processes. Physical identity alone cannot.
    pub(super) settled_generation: Option<u64>,
}

pub(super) enum OpenedOpenCodeDatabase {
    /// The opened snapshot. Boxed so a refusal or a stopped scan does not
    /// carry the verified reader's SQLite connection.
    Ready(Box<OpenCodeDatabase>),
    Refused(HostCoverageReason),
    /// The open budget ended before a source decision (cancellation or deadline).
    Stopped,
}

pub(super) async fn open_database(
    database_path: PathBuf,
    budget: HostScanBudget,
) -> TranscriptIngestResult<(OpenedOpenCodeDatabase, HostScanBudget)> {
    let inspected = tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
        inspect_database(&database_path, budget)
    })
    .await
    .map_err(|_| TranscriptIngestError::BlockingScanTaskFailed { provider: PROVIDER })??;
    Ok(inspected)
}

fn inspect_database(
    path: &Path,
    mut budget: HostScanBudget,
) -> TranscriptIngestResult<(OpenedOpenCodeDatabase, HostScanBudget)> {
    for (index, member) in [
        path.to_path_buf(),
        sqlite_sidecar(path, "-wal"),
        sqlite_sidecar(path, "-shm"),
    ]
    .into_iter()
    .enumerate()
    {
        if !budget.try_charge_unit() {
            return Ok((OpenedOpenCodeDatabase::Stopped, budget));
        }
        match std::fs::symlink_metadata(&member) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(scan_error(
                    "stat OpenCode database",
                    &member,
                    std::io::Error::other(
                        "OpenCode database family members must not be symbolic links",
                    ),
                ));
            }
            Ok(metadata) if metadata.is_file() => {}
            Ok(_) if index == 0 => {
                return Ok((
                    OpenedOpenCodeDatabase::Refused(HostCoverageReason::DatabaseNotAFile),
                    budget,
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && index == 0 => {
                return Ok((
                    OpenedOpenCodeDatabase::Refused(HostCoverageReason::DatabaseMissing),
                    budget,
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(scan_error("stat OpenCode database", path, error)),
        }
    }

    if !budget.checkpoint() {
        return Ok((OpenedOpenCodeDatabase::Stopped, budget));
    }
    let before = family_witness(path, &mut budget)?;
    let reader = match tracedecay_rusqlite_runtime::open_verified_read_snapshot(path) {
        Ok(reader) => reader,
        Err(error) => {
            let reason = match error {
                tracedecay_rusqlite_runtime::VerifiedReaderError::Identity(_) => {
                    HostCoverageReason::SourceIdentityUnavailable
                }
                _ => HostCoverageReason::DatabaseUnreadable,
            };
            return Ok((OpenedOpenCodeDatabase::Refused(reason), budget));
        }
    };
    let after = family_witness(path, &mut budget)?;
    if !budget.checkpoint() {
        return Ok((OpenedOpenCodeDatabase::Stopped, budget));
    }
    let settled_generation = before
        .filter(|before| Some(before) == after.as_ref())
        .map(|witness| content_hash64(&witness).max(1));
    let identity = reader.file_identity();
    let generation =
        ObservationSourceGenerationV1::new(identity).map_err(TranscriptIngestError::from)?;
    Ok((
        OpenedOpenCodeDatabase::Ready(Box::new(OpenCodeDatabase {
            reader,
            generation,
            source_file_identity: identity,
            settled_generation,
        })),
        budget,
    ))
}

fn family_witness(
    path: &Path,
    budget: &mut HostScanBudget,
) -> TranscriptIngestResult<Option<String>> {
    // Never open or close a raw descriptor for SQLite family members here:
    // closing it could release another connection's process-owned locks.
    // The native metadata witness proves change only where its no-open
    // contract is available; other platforms conservatively reconcile.
    let mut fields = Vec::new();
    for member in [path.to_path_buf(), sqlite_sidecar(path, "-wal")] {
        if !budget.try_charge_unit() {
            return Ok(None);
        }
        let reading = ChangeClockReading::now();
        fields.push(member.as_os_str().as_encoded_bytes().to_vec());
        match std::fs::symlink_metadata(&member) {
            Ok(metadata) if metadata.is_file() => {
                let changed = RewriteWitness::NATIVE.stamp(&metadata, reading);
                if !changed.is_settled() {
                    return Ok(None);
                }
                fields.push(vec![1]);
                fields.push(metadata.len().to_le_bytes().to_vec());
                fields.push(changed.to_le_bytes().to_vec());
                #[cfg(unix)]
                {
                    fields.push(metadata.dev().to_le_bytes().to_vec());
                    fields.push(metadata.ino().to_le_bytes().to_vec());
                }
            }
            Ok(_) => return Ok(None),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fields.push(vec![0]);
            }
            Err(error) => {
                return Err(scan_error("stat OpenCode change witness", &member, error));
            }
        }
    }
    // SHM contains lock state rather than committed database content.
    let fields: Vec<&[u8]> = fields.iter().map(Vec::as_slice).collect();
    Ok(Some(canonical_framed_sha256(
        b"tracedecay.opencode.settled-family.v1",
        &fields,
    )))
}

fn sqlite_sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut value = path.as_os_str().to_os_string();
    value.push(suffix);
    PathBuf::from(value)
}
