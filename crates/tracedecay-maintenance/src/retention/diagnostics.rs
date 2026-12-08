//! Read-only retention diagnostics owned beside the retention kernels.

use std::collections::BTreeSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;

use tracedecay_contracts::doctor::{
    DoctorCoverageCompletenessV1, DoctorCoverageStatementV1, DoctorEvidenceRefV1,
    DoctorEvidenceReferenceV1, DoctorEvidenceStateV1, DoctorFindingFamilyV1, DoctorFindingV1,
    DoctorStorageFamilyReadV1, DoctorStorageFindingKindV1, DoctorStorageFindingV1,
    storage_family_read,
};
use tracedecay_contracts::storage::{StoreKeyV1, retention_backlog_finding};
use tracedecay_global_db::RegisteredGlobalDb;
use tracedecay_lcm::LcmRetentionConfig;
use tracedecay_runtime_core::native_runtime;

use super::orphan_stores::{
    OrphanStoreFinding, StoreDisposition, UnregisteredStoreFinding, UnverifiableReason,
};

const MAX_SYNCHRONOUS_SCAN_BYTES: u64 = 64 * 1024 * 1024;
const MAX_SYNCHRONOUS_EXHAUSTIVE_SCAN_ENTRIES: usize = 4_096;
const DOCTOR_TEXT_LIMIT: usize = 512;

/// Reads the configured session-retention backlog without acquiring a writer
/// or turning incomplete coverage into a healthy empty result.
///
/// The read is an indexed lookup driven by the summarized raw rows it visits,
/// so the store's file size is not a proxy for its cost: on real 4 GB and
/// 5.7 GB session stores it answered in 20 ms, and a cold aggregate over every
/// raw row of the 5.7 GB store took 6.6 s. A failed read reports `Unknown`.
#[tracing::instrument(
    name = "maintenance.diagnostics.session_retention",
    level = "trace",
    skip_all
)]
pub async fn collect_session_retention_findings(
    sessions: &RegisteredGlobalDb,
    retention: &LcmRetentionConfig,
    observed_at_secs: i64,
) -> DoctorStorageFamilyReadV1 {
    let Some(file_name) = sessions
        .db_path()
        .file_name()
        .and_then(|name| name.to_str())
    else {
        return DoctorStorageFamilyReadV1::Unknown;
    };
    let Ok(store) = StoreKeyV1::new(file_name.to_owned()) else {
        return DoctorStorageFamilyReadV1::Unknown;
    };
    let Ok(snapshot) = sessions.read_snapshot().await else {
        return DoctorStorageFamilyReadV1::Unknown;
    };
    let Ok(records) = tracedecay_lcm::retention::read_session_retention_backlog(
        &snapshot,
        store,
        retention,
        observed_at_secs,
    )
    .await
    else {
        return DoctorStorageFamilyReadV1::Unknown;
    };
    let mut findings = Vec::with_capacity(records.len());
    for record in records {
        let Ok(finding) =
            retention_backlog_finding(&record, DoctorCoverageCompletenessV1::Complete)
        else {
            return DoctorStorageFamilyReadV1::Unknown;
        };
        findings.push(finding);
    }
    storage_family_read(findings)
}

pub struct ProfileStorageFindingsV1 {
    pub orphan_stores: DoctorStorageFamilyReadV1,
    pub unregistered_stores: DoctorStorageFamilyReadV1,
    pub incident_debris: DoctorStorageFamilyReadV1,
}

#[tracing::instrument(
    name = "maintenance.diagnostics.profile_storage",
    level = "trace",
    skip_all
)]
pub async fn collect_profile_storage_findings(
    global_db: &RegisteredGlobalDb,
    profile_root: &Path,
    owner_roots: &BTreeSet<PathBuf>,
    retention_secs: i64,
    observed_at_secs: i64,
) -> ProfileStorageFindingsV1 {
    let scan_root = profile_root.join("projects");
    let permitted_scan: Pin<Box<dyn Future<Output = Result<bool, String>> + Send>> =
        Box::pin(native_runtime::spawn_blocking(move || {
            let _span = tracing::trace_span!("maintenance.diagnostics.profile_scan").entered();
            permits_synchronous_exhaustive_scan(&scan_root)
        }));
    let permitted = permitted_scan.await.is_ok_and(|permitted| permitted);
    if !permitted {
        return ProfileStorageFindingsV1::unknown();
    }
    let census: Pin<
        Box<
            dyn Future<
                    Output = tracedecay_domain::errors::Result<
                        Vec<super::orphan_stores::StoreCensusEntry>,
                    >,
                > + Send
                + '_,
        >,
    > = Box::pin(super::orphan_stores::build_store_census(
        global_db,
        profile_root,
    ));
    let unregistered_findings: Pin<
        Box<dyn Future<Output = DoctorStorageFamilyReadV1> + Send + '_>,
    > = Box::pin(collect_unregistered_store_findings(
        global_db,
        profile_root,
        retention_secs,
        observed_at_secs,
    ));
    let (registered_census, unregistered) = futures_util::join!(census, unregistered_findings);
    let (orphan_stores, incident_debris) = registered_census.as_deref().map_or(
        (
            DoctorStorageFamilyReadV1::Unknown,
            DoctorStorageFamilyReadV1::Unknown,
        ),
        |census| {
            (
                orphan_store_findings_from_census(
                    census,
                    owner_roots,
                    retention_secs,
                    observed_at_secs,
                ),
                incident_debris_findings_from_census(census, profile_root, observed_at_secs),
            )
        },
    );
    ProfileStorageFindingsV1 {
        orphan_stores,
        unregistered_stores: unregistered,
        incident_debris,
    }
}

impl ProfileStorageFindingsV1 {
    fn unknown() -> Self {
        Self {
            orphan_stores: DoctorStorageFamilyReadV1::Unknown,
            unregistered_stores: DoctorStorageFamilyReadV1::Unknown,
            incident_debris: DoctorStorageFamilyReadV1::Unknown,
        }
    }
}

fn orphan_store_findings_from_census(
    census: &[super::orphan_stores::StoreCensusEntry],
    owner_roots: &BTreeSet<PathBuf>,
    retention_secs: i64,
    now: i64,
) -> DoctorStorageFamilyReadV1 {
    let classified = super::orphan_stores::classify_stores(census, now, owner_roots);
    let plan = super::orphan_stores::plan_collection(classified, retention_secs);
    storage_family_read(
        plan.collect
            .iter()
            .chain(plan.retained_immature.iter())
            .chain(plan.relink.iter())
            .filter_map(orphan_store_doctor_finding)
            .collect(),
    )
}

async fn collect_unregistered_store_findings(
    global_db: &RegisteredGlobalDb,
    profile_root: &Path,
    retention_secs: i64,
    now: i64,
) -> DoctorStorageFamilyReadV1 {
    let report = super::orphan_stores::sweep_unregistered_stores(
        global_db,
        profile_root,
        retention_secs,
        now,
        false,
    )
    .await;
    let Ok(report) = report else {
        return DoctorStorageFamilyReadV1::Unknown;
    };
    storage_family_read(
        report
            .plan
            .collect
            .iter()
            .chain(report.plan.retained_immature.iter())
            .filter_map(unregistered_store_doctor_finding)
            .collect(),
    )
}

fn incident_debris_findings_from_census(
    census: &[super::orphan_stores::StoreCensusEntry],
    profile_root: &Path,
    observed_at_secs: i64,
) -> DoctorStorageFamilyReadV1 {
    let mut findings = Vec::new();
    for entry in census {
        let Ok(scan) =
            super::incident_debris::scan_incident_debris(entry, profile_root, observed_at_secs)
        else {
            return DoctorStorageFamilyReadV1::Unknown;
        };
        let Ok(finding) = tracedecay_contracts::storage::incident_debris_finding(&scan) else {
            return DoctorStorageFamilyReadV1::Unknown;
        };
        findings.push(finding);
    }
    storage_family_read(findings)
}

fn permits_synchronous_exhaustive_scan(root: &Path) -> bool {
    let mut pending = vec![root.to_path_buf()];
    let mut observed_bytes = 0_u64;
    let mut observed_entries = 0_usize;
    while let Some(path) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(path) else {
            return false;
        };
        for entry in entries {
            let Ok(entry) = entry else {
                return false;
            };
            observed_entries = observed_entries.saturating_add(1);
            if observed_entries > MAX_SYNCHRONOUS_EXHAUSTIVE_SCAN_ENTRIES {
                return false;
            }
            let Ok(file_type) = entry.file_type() else {
                return false;
            };
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                pending.push(entry.path());
                continue;
            }
            if !file_type.is_file() {
                return false;
            }
            let Ok(metadata) = entry.metadata() else {
                return false;
            };
            observed_bytes = observed_bytes.saturating_add(metadata.len());
            if observed_bytes > MAX_SYNCHRONOUS_SCAN_BYTES {
                return false;
            }
        }
    }
    true
}

pub(super) fn bounded_statement(statement: &str) -> String {
    let cleaned = tracedecay_domain::fold_control_characters(statement);
    let cleaned = cleaned.trim();
    if cleaned.len() <= DOCTOR_TEXT_LIMIT {
        return cleaned.to_string();
    }
    tracedecay_domain::utf8_prefix_at_or_before(cleaned, DOCTOR_TEXT_LIMIT)
        .trim()
        .to_string()
}

fn orphan_store_doctor_finding(finding: &OrphanStoreFinding) -> Option<DoctorStorageFindingV1> {
    let (state, statement) = match &finding.disposition {
        StoreDisposition::Live => return None,
        StoreDisposition::Unverifiable { reason } => (
            DoctorEvidenceStateV1::Unknown,
            format!(
                "store '{}' (project '{}') has unverifiable liveness ({}): {} bytes, not collectable",
                finding.store_id,
                finding.project_id,
                match reason {
                    UnverifiableReason::RootInspectionFailed => "a root could not be inspected",
                    UnverifiableReason::ManifestUnreadable =>
                        "the store manifest is missing or malformed",
                },
                finding.size_bytes
            ),
        ),
        StoreDisposition::Orphaned => (
            DoctorEvidenceStateV1::Degraded,
            format!(
                "orphan store '{}' (project '{}') has no live root: {} bytes, idle {}s",
                finding.store_id, finding.project_id, finding.size_bytes, finding.age_secs
            ),
        ),
        StoreDisposition::Relinkable { live_root } => (
            DoctorEvidenceStateV1::Stale,
            format!(
                "store '{}' (project '{}') is re-linkable to live root '{}': {} bytes",
                finding.store_id,
                finding.project_id,
                live_root.display(),
                finding.size_bytes
            ),
        ),
    };
    let reference = DoctorEvidenceReferenceV1::new(finding.store_id.clone()).ok()?;
    let evidence = DoctorEvidenceRefV1::new(DoctorFindingFamilyV1::Storage, reference);
    let completeness = if matches!(finding.disposition, StoreDisposition::Unverifiable { .. }) {
        DoctorCoverageCompletenessV1::Unknown
    } else {
        DoctorCoverageCompletenessV1::Complete
    };
    let coverage =
        DoctorCoverageStatementV1::new(completeness, bounded_statement(&statement)).ok()?;
    let core = DoctorFindingV1::new(
        DoctorFindingFamilyV1::Storage,
        state,
        vec![evidence],
        coverage,
    )
    .ok()?;
    DoctorStorageFindingV1::new(DoctorStorageFindingKindV1::OrphanStore, core).ok()
}

fn unregistered_store_doctor_finding(
    finding: &UnregisteredStoreFinding,
) -> Option<DoctorStorageFindingV1> {
    let statement = format!(
        "unregistered store directory '{}' has no registry row at all: {} bytes, idle {}s",
        finding.project_dir_name, finding.size_bytes, finding.age_secs
    );
    let reference = DoctorEvidenceReferenceV1::new(finding.project_dir_name.clone()).ok()?;
    let evidence = DoctorEvidenceRefV1::new(DoctorFindingFamilyV1::Storage, reference);
    let coverage = DoctorCoverageStatementV1::new(
        DoctorCoverageCompletenessV1::Complete,
        bounded_statement(&statement),
    )
    .ok()?;
    let core = DoctorFindingV1::new(
        DoctorFindingFamilyV1::Storage,
        DoctorEvidenceStateV1::Degraded,
        vec![evidence],
        coverage,
    )
    .ok()?;
    DoctorStorageFindingV1::new(DoctorStorageFindingKindV1::OrphanStore, core).ok()
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::super::orphan_stores::{
        StoreContentFence, StoreDirectoryFence, UnregisteredStoreFinding,
    };
    use super::*;

    /// The backlog read is an indexed lookup over summarized raw rows, so its
    /// cost does not follow the session store's file size. Every real session
    /// store is gigabytes; refusing by size made this read, and with it the
    /// whole storage doctor family, permanently `unknown`.
    #[tokio::test]
    async fn session_retention_backlog_reads_a_store_past_the_scan_byte_budget() {
        use tracedecay_global_db::tests::harness::{
            HostAdmissionScope, HostAdmissionTestRuntimeV1,
        };

        let temporary = tempfile::tempdir().expect("session retention fixture");
        let runtime = HostAdmissionTestRuntimeV1::profile(temporary.path().join("profile"))
            .await
            .expect("profile session runtime");
        let sessions = runtime
            .registered_database(HostAdmissionScope::Profile)
            .expect("profile session store");
        let rows = MAX_SYNCHRONOUS_SCAN_BYTES / (1024 * 1024) + 8;
        sessions
            .writer_connection()
            .expect("session writer")
            .execute_batch(&format!(
                "INSERT INTO sessions(provider, session_id, project_key, project_path)
                 VALUES ('codex', 'session-a', 'project-a', '/project-a');
                 WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < {rows})
                 INSERT INTO lcm_raw_messages(
                    provider, message_id, session_id, store_id, role, ordinal, timestamp,
                    content, content_hash, storage_kind, metadata_json
                 )
                 SELECT 'codex', 'message-' || x, 'session-a', x, 'assistant', x, 1,
                        printf('%.*c', 1048576, 'x'), 'hash-' || x, 'inline', NULL
                 FROM n;"
            ))
            .await
            .expect("grow the session store past the scan budget");
        let family_bytes: u64 = ["", "-wal", "-shm"]
            .into_iter()
            .filter_map(|suffix| {
                let mut path = sessions.db_path().as_os_str().to_os_string();
                path.push(suffix);
                std::fs::metadata(PathBuf::from(path)).ok()
            })
            .map(|metadata| metadata.len())
            .sum();
        assert!(
            family_bytes > MAX_SYNCHRONOUS_SCAN_BYTES,
            "the fixture must exceed the former byte gate"
        );

        let read = collect_session_retention_findings(
            sessions,
            &LcmRetentionConfig {
                enabled: true,
                offload_after_days: Some(30),
                drop_after_days: Some(180),
                ..LcmRetentionConfig::default()
            },
            1_800_000_000,
        )
        .await;
        let DoctorStorageFamilyReadV1::Observed { findings } = read else {
            panic!("a large session store must still report its retention backlog: {read:?}");
        };
        assert_eq!(findings.len(), 1);
    }

    #[test]
    fn unregistered_store_maps_to_orphan_store_finding() {
        let finding = UnregisteredStoreFinding {
            project_dir_name: "proj_ghost".to_owned(),
            data_root: PathBuf::from("/tmp/does-not-exist/proj_ghost"),
            age_secs: 1_000_000,
            size_bytes: 4096,
            expected_payload_mtime_secs: 0,
            expected_data_root_fence: StoreDirectoryFence::Unverifiable,
            expected_content_fence: StoreContentFence::Unverifiable,
            abandoned_root: false,
        };
        let typed = unregistered_store_doctor_finding(&finding)
            .expect("unregistered directory produces a typed finding");
        assert_eq!(typed.kind(), DoctorStorageFindingKindV1::OrphanStore);
    }

    #[test]
    fn bounded_statement_clamps_over_long_paths() {
        let long = "x".repeat(DOCTOR_TEXT_LIMIT * 2);
        let clamped = bounded_statement(&long);
        assert!(clamped.len() <= DOCTOR_TEXT_LIMIT);
        assert!(!bounded_statement("a\nb").contains('\n'));
    }

    #[test]
    fn synchronous_exhaustive_scans_are_bounded_before_work_starts() {
        let temporary = tempfile::TempDir::new().expect("scan budget");
        let small = temporary.path().join("small");
        std::fs::create_dir(&small).expect("small root");
        std::fs::write(small.join("payload"), b"small").expect("small payload");
        assert!(permits_synchronous_exhaustive_scan(&small));

        let large = temporary.path().join("large");
        std::fs::create_dir(&large).expect("large root");
        std::fs::File::create(large.join("payload"))
            .expect("large payload")
            .set_len(MAX_SYNCHRONOUS_SCAN_BYTES + 1)
            .expect("oversized payload");
        assert!(!permits_synchronous_exhaustive_scan(&large));
    }
}
