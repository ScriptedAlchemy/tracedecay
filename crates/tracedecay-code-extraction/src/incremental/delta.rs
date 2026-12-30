//! Blood chooses the extraction step for each parse report, what one edit
//! invalidates and where retained imports moved. Rust holds the typed rows.

use std::collections::HashMap;

use tracedecay_domain::{ExtractionResult, Node, NodeKind, SourceSpan};

use super::edits::EDIT_WORDS;
use super::{
    ParseCompleteness, ParseError, ParseInputEdit, ParseReport, ParseResetReason, ParseReuse,
};
use crate::extraction_artifact::{ExtractedImportEvidenceV1, ExtractionArtifactV1};
use crate::parsed_extraction::ParsedExtractionResetReason;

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
    fn td_extraction_step(
        reuse: u32,
        complete: bool,
        has_previous: bool,
        edit: *const u64,
        edit_len: usize,
    ) -> u32;
    fn td_delta_admission(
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
        faulted: bool,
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

pub(super) enum ExtractionStep {
    Full,
    /// The prior artifact already describes this tree.
    Retain,
    ChangedRegions,
    Reset(ParsedExtractionResetReason),
}

/// The one reading of the step codes shared by the Blood exports.
fn decode_step(status: u32, trap: i32) -> Result<ExtractionStep, ParseError> {
    use ParsedExtractionResetReason as Reason;
    let reason = match (status, trap) {
        (1, 0) => return Ok(ExtractionStep::Full),
        (2, 0) => return Ok(ExtractionStep::Retain),
        (3, 0) => return Ok(ExtractionStep::ChangedRegions),
        (4, 0) => Reason::FullReplacement,
        (5, 0) => Reason::LanguageChanged,
        (6, 0) => Reason::MissingPriorExtraction,
        (7, 0) => Reason::PartialParse,
        (8, 0) => Reason::MultilineEdit,
        (9, 0) => Reason::ModuleBindingsChanged,
        (10, 0) => Reason::ChangedRootIdentity,
        _ => return Err(ParseError::ExtractionDeltaFailed { status, trap }),
    };
    Ok(ExtractionStep::Reset(reason))
}

/// A delta either merges or resets. No other step answers a merge question.
fn decode_merge(
    status: u32,
    trap: i32,
) -> Result<Result<(), ParsedExtractionResetReason>, ParseError> {
    match decode_step(status, trap)? {
        ExtractionStep::ChangedRegions => Ok(Ok(())),
        ExtractionStep::Reset(reason) => Ok(Err(reason)),
        ExtractionStep::Full | ExtractionStep::Retain => {
            Err(ParseError::ExtractionDeltaFailed { status, trap })
        }
    }
}

/// Choose the work for one report before any extraction runs.
pub(super) fn step(report: &ParseReport, has_previous: bool) -> Result<ExtractionStep, ParseError> {
    let reuse = match report.reuse {
        ParseReuse::Initial => 1,
        ParseReuse::Reset {
            reason: ParseResetReason::FullReplacement,
        } => 2,
        ParseReuse::Reset {
            reason: ParseResetReason::LanguageChanged,
        } => 3,
        ParseReuse::Noop => 4,
        ParseReuse::Incremental => 5,
    };
    let edit = report.applied_edit.as_slice();
    // SAFETY: The edit has the word layout asserted beside EDIT_WORDS. Blood
    // only reads it during this call, and an absent edit has no words.
    let (status, trap) = unsafe {
        let status = td_extraction_step(
            reuse,
            matches!(report.completeness, ParseCompleteness::Complete),
            has_previous,
            edit.as_ptr().cast(),
            edit.len() * EDIT_WORDS,
        );
        (status, blood_last_trap_code())
    };
    decode_step(status, trap)
}

/// What survives of the prior artifact, at its position after the edit.
pub(super) struct RetainedRows<'a> {
    previous: &'a ExtractionArtifactV1,
    superseded: HashMap<&'a str, usize>,
    imports: Vec<DeltaImport>,
}

/// Retained rows precede added ones, so the stable canonical sort keeps the
/// prior row first when two rows share an order key.
fn joined<T: Clone>(rows: &[T], keep: impl Fn(&T) -> bool, added: Vec<T>) -> Vec<T> {
    let mut joined: Vec<T> = rows.iter().filter(|row| keep(row)).cloned().collect();
    joined.extend(added);
    joined
}

impl RetainedRows<'_> {
    /// Combine the surviving rows with the re-extracted ones in canonical order.
    pub(super) fn merge(&self, delta: ExtractionArtifactV1) -> ExtractionArtifactV1 {
        let previous = self.previous;
        let keeps = |id: &str| !self.superseded.contains_key(id);
        let mut imports = self.imports();
        imports.extend(delta.imports);
        let mut artifact = ExtractionArtifactV1 {
            result: ExtractionResult {
                nodes: joined(
                    &previous.result.nodes,
                    |node| node.kind != NodeKind::File && keeps(&node.id),
                    delta.result.nodes,
                ),
                edges: joined(
                    &previous.result.edges,
                    |edge| keeps(&edge.source) && keeps(&edge.target),
                    delta.result.edges,
                ),
                unresolved_refs: joined(
                    &previous.result.unresolved_refs,
                    |reference| keeps(&reference.from_node_id),
                    delta.result.unresolved_refs,
                ),
                // Blood admits a merge only when neither side has errors.
                errors: Vec::new(),
                duration_ms: delta.result.duration_ms,
            },
            imports,
            schema_evidence: None,
            callable_arities: joined(
                &previous.callable_arities,
                |row| keeps(&row.node_id),
                delta.callable_arities,
            ),
            go_method_sets: joined(
                &previous.go_method_sets,
                |row| keeps(&row.node_id),
                delta.go_method_sets,
            ),
            // Extractors that emit these rows reset every changed-region request.
            typescript_types: delta.typescript_types,
        };
        artifact.result.sanitize();
        artifact.canonicalize_order();
        artifact
    }

    fn imports(&self) -> Vec<ExtractedImportEvidenceV1> {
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

/// Refuse a merge that the edit or a failed extraction rules out before any ID
/// is interned. Each language supplies only the rows its rebinding rule reads.
fn admit(
    language_id: &str,
    previous: &ExtractionArtifactV1,
    delta: &ExtractionArtifactV1,
    edit: &ParseInputEdit,
) -> Result<Result<(), ParsedExtractionResetReason>, ParseError> {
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
        _ => (0, Vec::new(), Vec::new(), Vec::new()),
    };
    // SAFETY: The repr(C) rows have no padding and the edit has the word layout
    // asserted beside EDIT_WORDS. Blood only reads them during this call.
    let (status, trap) = unsafe {
        let status = td_delta_admission(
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
            !previous.result.errors.is_empty() || !delta.result.errors.is_empty(),
        );
        (status, blood_last_trap_code())
    };
    decode_merge(status, trap)
}

/// Each distinct prior ID has one bit of membership, even when several
/// previous rows share it. New IDs and absent parents have no prior slot.
pub(super) fn plan<'a>(
    language_id: &str,
    previous: &'a ExtractionArtifactV1,
    delta: &ExtractionArtifactV1,
    edit: &ParseInputEdit,
) -> Result<Result<RetainedRows<'a>, ParsedExtractionResetReason>, ParseError> {
    if let Err(reason) = admit(language_id, previous, delta, edit)? {
        return Ok(Err(reason));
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
    if let Err(reason) = decode_merge(status, trap)? {
        return Ok(Err(reason));
    }
    if removed.iter().any(|&flag| flag > 1) || imports.iter().any(|row| row.kept > 1) {
        return Err(ParseError::ExtractionDeltaFailed { status, trap });
    }
    slots.retain(|_, slot| removed[*slot] == 1);
    Ok(Ok(RetainedRows {
        previous,
        superseded: slots,
        imports,
    }))
}
