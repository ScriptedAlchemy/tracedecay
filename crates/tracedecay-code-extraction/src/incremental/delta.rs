//! Blood decides what one edit invalidates and where retained imports moved.

use std::collections::HashMap;

use tracedecay_domain::{Node, NodeKind, SourceSpan};

use super::edits::EDIT_WORDS;
use super::{ParseError, ParseInputEdit};
use crate::extraction_artifact::{ExtractedImportEvidenceV1, ExtractionArtifactV1};

const ABSENT: u64 = u64::MAX;

#[repr(C)]
struct DeltaNode {
    id: u64,
    parent: u64,
    start_row: u32,
    start_column: u32,
    end_row: u32,
    end_column: u32,
    kind: u64,
}

impl DeltaNode {
    fn new(node: &Node, id: u64, parent: u64) -> Self {
        Self {
            id,
            parent,
            start_row: node.start_line,
            start_column: node.start_column,
            end_row: node.end_line,
            end_column: node.end_column,
            kind: match node.kind {
                NodeKind::File => 1,
                NodeKind::Use => 2,
                NodeKind::Struct => 3,
                NodeKind::StructMethod => 4,
                _ => 0,
            },
        }
    }
}

#[repr(C)]
struct DeltaImport {
    start_byte: u64,
    end_byte: u64,
    row: u32,
    column: u32,
    kept: u64,
}

impl DeltaImport {
    fn rows(artifact: &ExtractionArtifactV1) -> Vec<Self> {
        artifact
            .imports
            .iter()
            .map(|row| Self {
                start_byte: row.span.start_byte,
                end_byte: row.span.end_byte,
                row: row.start_line,
                column: row.start_column,
                kept: 0,
            })
            .collect()
    }
}

unsafe extern "C" {
    fn td_bindings_changed(
        language: u32,
        previous: *const DeltaNode,
        previous_len: usize,
        delta: *const DeltaNode,
        delta_len: usize,
        edit: *const u64,
        edit_len: usize,
        imports: *const DeltaImport,
        imports_len: usize,
        new_imports: bool,
    ) -> u32;
    fn td_extraction_delta(
        previous: *const DeltaNode,
        previous_len: usize,
        delta: *const DeltaNode,
        delta_len: usize,
        edit: *const u64,
        edit_len: usize,
        removed: *mut u8,
        removed_len: usize,
        imports: *mut DeltaImport,
        imports_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

pub(super) enum ExtractionDelta<'a> {
    /// The edit can rebind names used by declarations it does not touch.
    ModuleBindingsChanged,
    /// The re-extracted regions cannot be merged into the prior artifact.
    ChangedRoot,
    Merge(RetainedRows<'a>),
}

/// What survives of the prior artifact, at its position after the edit.
pub(super) struct RetainedRows<'a> {
    pub(super) previous: &'a ExtractionArtifactV1,
    pub(super) superseded: HashMap<&'a str, usize>,
    imports: Vec<DeltaImport>,
}

impl RetainedRows<'_> {
    pub(super) fn owned<T: Clone>(&self, rows: &[T], node_id: impl Fn(&T) -> &str) -> Vec<T> {
        rows.iter()
            .filter(|row| !self.superseded.contains_key(node_id(row)))
            .cloned()
            .collect()
    }

    pub(super) fn imports(&self) -> Vec<ExtractedImportEvidenceV1> {
        self.previous
            .imports
            .iter()
            .zip(&self.imports)
            .filter(|(_, moved)| moved.kept == 1)
            .map(|(row, moved)| ExtractedImportEvidenceV1 {
                span: SourceSpan {
                    start_byte: moved.start_byte,
                    end_byte: moved.end_byte,
                },
                start_column: moved.column,
                ..row.clone()
            })
            .collect()
    }
}

/// Whether an edit can rebind names in declarations it does not touch. Each
/// language supplies only the rows Blood reads for it, without interned IDs.
fn bindings_changed(
    language_id: &str,
    previous: &ExtractionArtifactV1,
    delta: &ExtractionArtifactV1,
    edit: &ParseInputEdit,
) -> Result<bool, ParseError> {
    let binding_nodes = |artifact: &ExtractionArtifactV1| {
        artifact
            .result
            .nodes
            .iter()
            .filter(|node| {
                matches!(
                    node.kind,
                    NodeKind::Use | NodeKind::Struct | NodeKind::StructMethod
                )
            })
            .map(|node| DeltaNode::new(node, ABSENT, ABSENT))
            .collect::<Vec<_>>()
    };
    let (language, prior, incoming, imports) = match language_id {
        "python" => (1, Vec::new(), Vec::new(), DeltaImport::rows(previous)),
        "go" => (2, binding_nodes(previous), binding_nodes(delta), Vec::new()),
        _ => return Ok(false),
    };
    // SAFETY: The repr(C) rows have no padding and the edit has the word layout
    // asserted beside EDIT_WORDS. Blood only reads them during this call.
    let (status, trap) = unsafe {
        let status = td_bindings_changed(
            language,
            prior.as_ptr(),
            prior.len(),
            incoming.as_ptr(),
            incoming.len(),
            std::ptr::from_ref(edit).cast(),
            EDIT_WORDS,
            imports.as_ptr(),
            imports.len(),
            !delta.imports.is_empty(),
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Ok(false),
        (2, 0) => Ok(true),
        _ => Err(ParseError::ExtractionDeltaFailed { status, trap }),
    }
}

/// Each distinct prior ID has one bit of membership, even when several
/// previous rows share it. New IDs and absent parents have no prior slot.
pub(super) fn plan<'a>(
    language_id: &str,
    previous: &'a ExtractionArtifactV1,
    delta: &ExtractionArtifactV1,
    edit: &ParseInputEdit,
) -> Result<ExtractionDelta<'a>, ParseError> {
    if bindings_changed(language_id, previous, delta, edit)? {
        return Ok(ExtractionDelta::ModuleBindingsChanged);
    }
    let nodes = &previous.result.nodes;
    let mut slots = HashMap::with_capacity(nodes.len());
    let mut prior = Vec::with_capacity(nodes.len());
    for node in nodes {
        let next = slots.len();
        let id = *slots.entry(node.id.as_str()).or_insert(next);
        prior.push(DeltaNode::new(node, id as u64, ABSENT));
    }
    let lookup = |id: &str| slots.get(id).map_or(ABSENT, |&i| i as u64);
    for (row, node) in prior.iter_mut().zip(nodes) {
        if let Some(parent) = node.parent_id.as_deref() {
            row.parent = lookup(parent);
        }
    }
    let incoming = delta
        .result
        .nodes
        .iter()
        .map(|node| DeltaNode::new(node, lookup(&node.id), ABSENT))
        .collect::<Vec<_>>();
    let mut imports = DeltaImport::rows(previous);
    let mut removed = vec![0u8; slots.len()];
    // SAFETY: The repr(C) rows have no padding and the edit has the word layout
    // asserted beside EDIT_WORDS. The inputs are immutable, both outputs
    // are disjoint, and no buffer outlives this synchronous call.
    let (status, trap) = unsafe {
        let status = td_extraction_delta(
            prior.as_ptr(),
            prior.len(),
            incoming.as_ptr(),
            incoming.len(),
            std::ptr::from_ref(edit).cast(),
            EDIT_WORDS,
            removed.as_mut_ptr(),
            removed.len(),
            imports.as_mut_ptr(),
            imports.len(),
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Ok(ExtractionDelta::ChangedRoot),
        (2, 0)
            if removed.iter().all(|&flag| flag <= 1) && imports.iter().all(|row| row.kept <= 1) =>
        {
            slots.retain(|_, slot| removed[*slot] == 1);
            Ok(ExtractionDelta::Merge(RetainedRows {
                previous,
                superseded: slots,
                imports,
            }))
        }
        _ => Err(ParseError::ExtractionDeltaFailed { status, trap }),
    }
}
