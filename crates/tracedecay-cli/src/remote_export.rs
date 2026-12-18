//! CLI for the listener-free Remote Brain ledger read and full export.

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::fs::File;
use std::io::Write as _;
use std::path::Path;

use serde::Serialize;
use sha2::{Digest, Sha256};
use tracedecay::daemon::{
    RemoteNodeExportRequestV1, live_remote_export_inventory, live_remote_ledger,
    live_remote_node_export,
};
use tracedecay_domain::errors::{Result, TraceDecayError};
use tracedecay_domain::{BrainNodeId, CanonicalObservationIdV1, ProjectId};
use tracedecay_global_db::RemoteDeletionTombstone;
use tracedecay_private_fs::create_private_file;
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_rusqlite_runtime::remote::{
    MAX_REMOTE_NODE_EXPORT_PAGE_ROWS, RemoteNodeExportCellV1, RemoteNodeExportPageV1,
};
use tracedecay_store_runtime::remote_ledger::{
    MAX_REMOTE_LEDGER_PAGE_OBSERVATIONS, RemoteLedgerPageV1, RemoteLedgerReadRequestV1,
    RemoteLedgerSelectionV1,
};

use crate::remote_command::{canonical_json_line, emit_remote};

/// Format identity of a `tracedecay remote export` file.
pub const REMOTE_EXPORT_FORMAT: &str = "tracedecay.remote-brain-export.v2";

#[tracing::instrument(name = "serve.remote.ledger", level = "trace", skip_all)]
pub fn run_ledger(
    profile: &ProfileRoot,
    project_id: &str,
    observation_id: Option<String>,
    after_sequence: Option<u64>,
    limit: u16,
    json: bool,
) -> Result<()> {
    let selection = match observation_id {
        Some(observation_id) => RemoteLedgerSelectionV1::Exact {
            observation_id: CanonicalObservationIdV1::new(observation_id).map_err(|error| {
                TraceDecayError::Config {
                    message: format!(
                        "Remote Brain --observation-id is not a canonical observation identity: {error}"
                    ),
                }
            })?,
        },
        None => RemoteLedgerSelectionV1::After {
            after_sequence: after_sequence.unwrap_or(0),
            limit,
        },
    };
    let request = RemoteLedgerReadRequestV1 {
        project_id: project_identity(project_id)?,
        selection,
    };
    request.validate().map_err(|_| TraceDecayError::Config {
        message: format!(
            "Remote Brain ledger --limit must be between 1 and {MAX_REMOTE_LEDGER_PAGE_OBSERVATIONS}"
        ),
    })?;
    let page = live_remote_ledger(profile, &request)?;
    emit_remote(&page, json, render_ledger_human)
}

fn project_identity(project_id: &str) -> Result<ProjectId> {
    ProjectId::new(project_id.to_owned()).map_err(|error| TraceDecayError::Config {
        message: format!("Remote Brain --project-id is not a project identity: {error}"),
    })
}

fn render_ledger_human(page: &RemoteLedgerPageV1) -> String {
    let mut rendered = format!(
        "Project: {}\nCommitted through sequence: {}\nWriter fences: {}\n",
        page.project_id.as_str(),
        page.high_sequence,
        page.writer_fences.len()
    );
    if page.observations.is_empty() {
        rendered.push_str("Observations: none\n");
    }
    for observation in &page.observations {
        let source = match &observation.remote_event {
            Some(event) => format!(
                "replayed event {} (node {}, capture sequence {})",
                event.event_id, event.node_id, event.capture_sequence
            ),
            None => "committed locally".to_owned(),
        };
        let _ = writeln!(
            rendered,
            "Observation {} at sequence {}: {source}",
            observation.observation_id, observation.sequence
        );
    }
    if let Some(next) = page.next_after_sequence {
        let _ = writeln!(rendered, "More: --after-sequence {next}");
    }
    rendered
}

#[derive(Serialize)]
#[serde(tag = "record", rename_all = "snake_case")]
enum ExportRecordV2<'a> {
    Header {
        format: &'static str,
        exported_at_micros: i64,
        nodes: &'a [BrainNodeId],
        tables: &'a [String],
        projects: &'a BTreeSet<ProjectId>,
    },
    ProfileDeletions {
        profile_id: &'a str,
        tombstones: &'a [RemoteDeletionTombstone],
    },
    NodePage {
        node_id: &'a BrainNodeId,
        page: &'a RemoteNodeExportPageV1,
    },
    LedgerPage {
        page: &'a RemoteLedgerPageV1,
    },
    Trailer {
        summary: &'a RemoteExportSummaryV2,
        /// SHA-256 of every byte before this line.
        sha256: String,
    },
}

/// What one export wrote.
#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
pub struct RemoteExportSummaryV2 {
    pub profile_deletion_tombstones: u64,
    pub nodes: u64,
    pub node_rows: u64,
    pub pending_spool_frames: u64,
    pub quarantined_spool_frames: u64,
    pub projects: u64,
    pub observations: u64,
    pub replayed_observations: u64,
    pub writer_fences: u64,
}

#[tracing::instrument(name = "serve.remote.export", level = "trace", skip_all)]
pub fn run_export(
    profile: &ProfileRoot,
    output: &Path,
    project_ids: &[String],
    json: bool,
) -> Result<()> {
    let projects = project_ids
        .iter()
        .map(|id| project_identity(id))
        .collect::<Result<BTreeSet<_>>>()?;
    let writer = ExportWriter::create(output)?;
    let summary = write_export(profile, writer, projects).inspect_err(|_| {
        // Only remove a partial export after exclusive creation succeeded.
        if let Err(error) = std::fs::remove_file(output) {
            tracing::warn!(%error, "could not remove incomplete Remote Brain export");
        }
    })?;
    emit_remote(&summary, json, |summary| {
        render_summary_human(output, summary)
    })
}

struct ExportWriter {
    file: File,
    digest: Sha256,
}

impl ExportWriter {
    fn create(output: &Path) -> Result<Self> {
        let file = create_private_file(output).map_err(|error| TraceDecayError::File {
            message: format!("failed to create Remote Brain export file: {error}"),
            path: output.display().to_string(),
        })?;
        Ok(Self {
            file,
            digest: Sha256::new(),
        })
    }

    fn record(&mut self, record: &ExportRecordV2<'_>) -> Result<()> {
        let line = canonical_json_line(record)?;
        self.digest.update(line.as_bytes());
        self.file.write_all(line.as_bytes())?;
        Ok(())
    }

    fn finish(mut self, summary: &RemoteExportSummaryV2) -> Result<()> {
        let trailer = ExportRecordV2::Trailer {
            summary,
            sha256: hex::encode(self.digest.finalize()),
        };
        self.file
            .write_all(canonical_json_line(&trailer)?.as_bytes())?;
        self.file.sync_all()?;
        Ok(())
    }
}

fn visit_node_table(
    profile: &ProfileRoot,
    node_id: &BrainNodeId,
    table: &str,
    mut visit: impl FnMut(RemoteNodeExportPageV1) -> Result<()>,
) -> Result<()> {
    let mut after_rowid = 0;
    loop {
        let page = live_remote_node_export(
            profile,
            &RemoteNodeExportRequestV1 {
                node_id: node_id.clone(),
                table: table.to_owned(),
                after_rowid,
                limit: MAX_REMOTE_NODE_EXPORT_PAGE_ROWS,
            },
        )?;
        let next = page.next_after_rowid;
        if page.table != table || next.is_some_and(|id| id <= after_rowid) {
            return Err(corrupt_export(&page));
        }
        visit(page)?;
        let Some(id) = next else { return Ok(()) };
        after_rowid = id;
    }
}

fn write_export(
    profile: &ProfileRoot,
    mut writer: ExportWriter,
    mut projects: BTreeSet<ProjectId>,
) -> Result<RemoteExportSummaryV2> {
    let inventory = live_remote_export_inventory(profile)?;
    if inventory.profile_id.is_empty()
        || inventory
            .deletion_tombstones
            .iter()
            .any(|row| row.profile_id != inventory.profile_id)
    {
        return Err(TraceDecayError::Config {
            message: "Remote Brain export returned inconsistent profile deletion ownership"
                .to_owned(),
        });
    }
    let mut summary = RemoteExportSummaryV2 {
        profile_deletion_tombstones: u64::try_from(inventory.deletion_tombstones.len())
            .unwrap_or(u64::MAX),
        nodes: u64::try_from(inventory.nodes.len()).unwrap_or(u64::MAX),
        ..RemoteExportSummaryV2::default()
    };
    // The header needs the projects named by published writers. Retain only
    // those authority pages and stream the potentially large spool separately.
    let mut authorities = Vec::new();
    projects.extend(inventory.mounted_projects);
    for node_id in &inventory.nodes {
        visit_node_table(profile, node_id, "remote_authorities", |page| {
            count_node_page(&page, &mut summary, &mut projects)?;
            authorities.push((node_id, page));
            Ok(())
        })?;
    }
    summary.projects = u64::try_from(projects.len()).unwrap_or(u64::MAX);

    writer.record(&ExportRecordV2::Header {
        format: REMOTE_EXPORT_FORMAT,
        exported_at_micros: tracedecay_contracts::clock::now_micros().0,
        nodes: &inventory.nodes,
        tables: &inventory.tables,
        projects: &projects,
    })?;
    writer.record(&ExportRecordV2::ProfileDeletions {
        profile_id: &inventory.profile_id,
        tombstones: &inventory.deletion_tombstones,
    })?;
    for (node_id, page) in authorities {
        writer.record(&ExportRecordV2::NodePage {
            node_id,
            page: &page,
        })?;
    }
    for node_id in &inventory.nodes {
        for table in &inventory.tables {
            if table == "remote_authorities" {
                continue;
            }
            visit_node_table(profile, node_id, table, |page| {
                count_node_page(&page, &mut summary, &mut projects)?;
                writer.record(&ExportRecordV2::NodePage {
                    node_id,
                    page: &page,
                })
            })?;
        }
    }
    for project_id in &projects {
        let mut after_sequence = 0;
        let mut high_sequence = None;
        loop {
            let page = live_remote_ledger(
                profile,
                &RemoteLedgerReadRequestV1 {
                    project_id: project_id.clone(),
                    selection: RemoteLedgerSelectionV1::After {
                        after_sequence,
                        limit: MAX_REMOTE_LEDGER_PAGE_OBSERVATIONS,
                    },
                },
            )?;
            // Each call takes its own snapshot. Never seal a file that mixes
            // different project frontiers or follows a non-advancing cursor.
            if page.project_id != *project_id
                || high_sequence.is_some_and(|high| high != page.high_sequence)
                || page.next_after_sequence.is_some_and(|next| {
                    next <= after_sequence
                        || next > page.high_sequence
                        || page.observations.last().map(|row| row.sequence) != Some(next)
                })
            {
                return Err(TraceDecayError::Config {
                    message: format!(
                        "Remote Brain ledger changed or returned an invalid page for {}. Pause writes and retry the export.",
                        project_id.as_str()
                    ),
                });
            }
            high_sequence = Some(page.high_sequence);
            summary.observations += u64::try_from(page.observations.len()).unwrap_or(u64::MAX);
            summary.replayed_observations += u64::try_from(
                page.observations
                    .iter()
                    .filter(|observation| observation.remote_event.is_some())
                    .count(),
            )
            .unwrap_or(u64::MAX);
            if page.next_after_sequence.is_none() {
                summary.writer_fences +=
                    u64::try_from(page.writer_fences.len()).unwrap_or(u64::MAX);
            }
            writer.record(&ExportRecordV2::LedgerPage { page: &page })?;
            match page.next_after_sequence {
                Some(next) => after_sequence = next,
                None => break,
            }
        }
    }
    writer.finish(&summary)?;
    Ok(summary)
}

/// Counts one node page and adds every project a published writer names.
fn count_node_page(
    page: &RemoteNodeExportPageV1,
    summary: &mut RemoteExportSummaryV2,
    projects: &mut BTreeSet<ProjectId>,
) -> Result<()> {
    summary.node_rows += u64::try_from(page.rows.len()).unwrap_or(u64::MAX);
    let column = |name: &str| page.columns.iter().position(|column| column == name);
    match page.table.as_str() {
        "remote_spool_frames" => {
            let Some(state) = column("state") else {
                return Err(corrupt_export(page));
            };
            for row in &page.rows {
                match row.cells.get(state) {
                    Some(RemoteNodeExportCellV1::Text(state)) if state == "pending" => {
                        summary.pending_spool_frames += 1;
                    }
                    Some(RemoteNodeExportCellV1::Text(state)) if state == "quarantined" => {
                        summary.quarantined_spool_frames += 1;
                    }
                    Some(RemoteNodeExportCellV1::Text(_)) => {}
                    _ => return Err(corrupt_export(page)),
                }
            }
        }
        "remote_authorities" => {
            let Some(writer) = column("writer_json") else {
                return Err(corrupt_export(page));
            };
            for row in &page.rows {
                let Some(RemoteNodeExportCellV1::Text(writer)) = row.cells.get(writer) else {
                    return Err(corrupt_export(page));
                };
                let project_id = serde_json::from_str::<serde_json::Value>(writer)
                    .ok()
                    .and_then(|writer| writer["project_id"].as_str().map(str::to_owned))
                    .ok_or_else(|| corrupt_export(page))?;
                projects.insert(project_identity(&project_id)?);
            }
        }
        _ => {}
    }
    Ok(())
}

fn corrupt_export(page: &RemoteNodeExportPageV1) -> TraceDecayError {
    TraceDecayError::Config {
        message: format!(
            "Remote Brain node table {} did not export in its stored shape",
            page.table
        ),
    }
}

fn render_summary_human(output: &Path, summary: &RemoteExportSummaryV2) -> String {
    let mut rendered = format!(
        "Exported to {}\nProfile deletion tombstones: {}\nNode stores: {} ({} rows)\nProjects: {}\nObservations: {} ({} replayed)\nWriter fences: {}\n",
        output.display(),
        summary.profile_deletion_tombstones,
        summary.nodes,
        summary.node_rows,
        summary.projects,
        summary.observations,
        summary.replayed_observations,
        summary.writer_fences,
    );
    if summary.pending_spool_frames > 0 || summary.quarantined_spool_frames > 0 {
        let _ = writeln!(
            rendered,
            "Encrypted spool frames not replayed: {} pending, {} quarantined. \
Drain and replay them, or keep the listener and credentials, before retiring.",
            summary.pending_spool_frames, summary.quarantined_spool_frames
        );
    }
    rendered
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracedecay_rusqlite_runtime::remote::RemoteNodeExportRowV1;

    fn page(
        table: &str,
        columns: &[&str],
        rows: Vec<Vec<RemoteNodeExportCellV1>>,
    ) -> RemoteNodeExportPageV1 {
        RemoteNodeExportPageV1 {
            table: table.to_owned(),
            columns: columns.iter().map(|column| (*column).to_owned()).collect(),
            rows: rows
                .into_iter()
                .enumerate()
                .map(|(index, cells)| RemoteNodeExportRowV1 {
                    rowid: i64::try_from(index).unwrap() + 1,
                    cells,
                })
                .collect(),
            next_after_rowid: None,
        }
    }

    #[test]
    fn node_pages_count_unreplayed_frames_and_name_writer_projects() {
        let mut summary = RemoteExportSummaryV2::default();
        let mut projects = BTreeSet::new();
        let text = |value: &str| RemoteNodeExportCellV1::Text(value.to_owned());
        count_node_page(
            &page(
                "remote_spool_frames",
                &["event_id", "state"],
                vec![
                    vec![text("event.1"), text("acknowledged")],
                    vec![text("event.2"), text("quarantined")],
                    vec![text("event.3"), text("pending")],
                ],
            ),
            &mut summary,
            &mut projects,
        )
        .unwrap();
        count_node_page(
            &page(
                "remote_authorities",
                &["brain_id", "writer_json"],
                vec![vec![
                    text("brain.export"),
                    text(r#"{"project_id":"project.export-writer","scope":{}}"#),
                ]],
            ),
            &mut summary,
            &mut projects,
        )
        .unwrap();

        assert_eq!(
            (
                summary.node_rows,
                summary.pending_spool_frames,
                summary.quarantined_spool_frames
            ),
            (4, 1, 1)
        );
        assert_eq!(
            projects.into_iter().collect::<Vec<_>>(),
            vec![ProjectId::new("project.export-writer").unwrap()]
        );
    }

    #[test]
    fn a_node_page_missing_its_stored_shape_is_refused() {
        let mut summary = RemoteExportSummaryV2::default();
        let mut projects = BTreeSet::new();
        assert!(
            count_node_page(
                &page(
                    "remote_authorities",
                    &["brain_id", "writer_json"],
                    vec![vec![
                        RemoteNodeExportCellV1::Text("brain.export".to_owned()),
                        RemoteNodeExportCellV1::Null,
                    ]],
                ),
                &mut summary,
                &mut projects,
            )
            .is_err()
        );
    }

    #[test]
    fn export_seals_the_exact_json_lines_before_the_trailer() {
        let directory = tempfile::TempDir::new().unwrap();
        let output = directory.path().join("export.jsonl");
        let mut writer = ExportWriter::create(&output).unwrap();
        writer
            .record(&ExportRecordV2::Header {
                format: REMOTE_EXPORT_FORMAT,
                exported_at_micros: 123,
                nodes: &[],
                tables: &[],
                projects: &BTreeSet::new(),
            })
            .unwrap();
        writer.finish(&RemoteExportSummaryV2::default()).unwrap();

        tracedecay_private_fs::validate_private_file(&output).unwrap();
        let contents = std::fs::read_to_string(output).unwrap();
        let (body, trailer) = contents.split_once('\n').unwrap();
        let trailer: serde_json::Value = serde_json::from_str(trailer).unwrap();
        assert_eq!(trailer["record"], "trailer");
        assert_eq!(
            trailer["sha256"],
            hex::encode(Sha256::digest(format!("{body}\n")))
        );
    }

    #[test]
    fn export_refuses_to_overwrite_an_existing_file() {
        let directory = tempfile::TempDir::new().unwrap();
        let output = directory.path().join("export.jsonl");
        std::fs::write(&output, "operator data\n").unwrap();
        assert!(ExportWriter::create(&output).is_err());
        assert_eq!(std::fs::read_to_string(&output).unwrap(), "operator data\n");
    }
}
