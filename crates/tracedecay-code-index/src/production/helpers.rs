//! Capture binding and the typed relation tables of a sealed generation.

use std::collections::BTreeMap;
use std::sync::Arc;

use tracedecay_domain::{
    CanonicalRelationEdgeV1, CodeSnapshotV1, FileOccurrenceId, SnapshotFileDispositionV1,
};

use super::records::Records;
use super::{
    CodeIndexCapturedFileV1, CodeIndexExecutionControlV1, CodeIndexInputErrorV1,
    CodeIndexProductionErrorV1, checkpoint,
};
use crate::chunks::{CodeIndexEdgeAbstentionV1, IndexedFileV1, content_digest};
use crate::stored::{FileRow, StoredEdge};

/// Bind each capture to its admitted file. An interrupted build stops before
/// hashing the next one.
pub(super) fn captured_files(
    snapshot: &CodeSnapshotV1,
    captured: Vec<CodeIndexCapturedFileV1>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<BTreeMap<FileOccurrenceId, CodeIndexCapturedFileV1>, CodeIndexProductionErrorV1> {
    let present = snapshot
        .files
        .iter()
        .filter(|file| file.disposition == SnapshotFileDispositionV1::Present)
        .map(|file| (file.file_occurrence_id.clone(), file))
        .collect::<BTreeMap<_, _>>();
    let mut captured_files = BTreeMap::new();
    for captured in captured {
        checkpoint(control)?;
        let Some(file) = present.get(&captured.file_occurrence_id) else {
            return Err(CodeIndexInputErrorV1::UnexpectedCapturedFile.into());
        };
        if content_digest(&captured.source_bytes) != file.content_digest {
            return Err(CodeIndexInputErrorV1::ContentDigestMismatch.into());
        }
        if captured_files
            .insert(captured.file_occurrence_id.clone(), captured)
            .is_some()
        {
            return Err(CodeIndexInputErrorV1::DuplicateCapturedFile.into());
        }
    }
    Ok(captured_files)
}

pub(super) struct RelationTables {
    pub(super) edges: Arc<Records<CanonicalRelationEdgeV1>>,
    pub(super) abstentions: Arc<Records<CodeIndexEdgeAbstentionV1>>,
}

/// The relation tables in the order Blood sealed.
pub(super) fn edge_evidence(
    files: &[Arc<IndexedFileV1>],
    order: &[FileRow],
    sealed: &[StoredEdge],
) -> Result<RelationTables, CodeIndexProductionErrorV1> {
    let abstention_count = files
        .iter()
        .fold(0usize, |n, f| n.saturating_add(f.edge_abstentions.len()));
    let occurrence = |symbol: usize| {
        let at = order[symbol];
        files[at.file()].symbols[at.row()].occurrence.clone()
    };
    let edges = Records::seal(
        sealed.len(),
        sealed.iter().map(|edge| {
            let [from_occurrence, to_occurrence] = edge.ends().map(occurrence);
            CanonicalRelationEdgeV1 {
                from_occurrence,
                to_occurrence,
                kind: edge.kind(),
                authority: edge.authority(),
                evidence_span: edge.span(),
            }
        }),
        |_| {},
    )?;
    let abstentions = Records::seal(
        abstention_count,
        files
            .iter()
            .flat_map(|file| file.edge_abstentions.iter().cloned()),
        |rows| rows.sort(),
    )?;
    Ok(RelationTables { edges, abstentions })
}
