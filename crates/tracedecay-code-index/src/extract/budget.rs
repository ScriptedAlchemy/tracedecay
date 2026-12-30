//! Compact observations for files that exceed the facts transfer allowance.
use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};

use tracedecay_code_extraction::{ExtractedImportEvidenceV1, ExtractionArtifactV1};
use tracedecay_domain::{EdgeKind, Node};
use tracedecay_process_resources::resident_memory::ResidentMemoryOperationV1;

use super::ExtractionFailureV1;
use crate::production::resident_bytes::{hash_table_bytes, hash_table_capacity};
use crate::production::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, ConstructionMemoryV1, checkpoint,
};

#[repr(C)]
#[derive(Clone, Copy)]
struct ExtractionSite {
    line: u32,
    column: u32,
    source: u64,
    text: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct ExtractionBudgetEdge {
    ordinal: u64,
    source: u64,
    target: u64,
    contains: u64,
}

unsafe extern "C" {
    fn td_admit_file_facts(
        text: u64,
        declarations: u64,
        edges: u64,
        imports: u64,
        calls: u64,
    ) -> u32;
    fn td_select_file_facts(
        declarations: *const ExtractionSite,
        declarations_len: usize,
        edges: *const ExtractionBudgetEdge,
        edges_len: usize,
        imports: *const u64,
        imports_len: usize,
        calls: *const ExtractionSite,
        calls_len: usize,
        declaration_decisions: *mut u8,
        declaration_decisions_len: usize,
        edge_decisions: *mut u8,
        edge_decisions_len: usize,
        import_decisions: *mut u8,
        import_decisions_len: usize,
        call_decisions: *mut u8,
        call_decisions_len: usize,
        context: usize,
        check: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

fn file_budget_error(message: impl Into<String>) -> CodeIndexProductionErrorV1 {
    CodeIndexProductionErrorV1::Extraction(ExtractionFailureV1::ParseFailed {
        detail: format!("file fact budget: {}", message.into()),
    })
}

struct Selecting<'a> {
    control: &'a dyn CodeIndexExecutionControlV1,
    interruption: Option<CodeIndexProductionErrorV1>,
}

unsafe extern "C" fn check(context: usize) -> u32 {
    // SAFETY: Blood calls back serially on this thread while the caller's
    // exclusively lent context is alive.
    let selecting = unsafe { &mut *(context as *mut Selecting<'_>) };
    match catch_unwind(AssertUnwindSafe(|| checkpoint(selecting.control))) {
        Ok(Ok(())) => 1,
        Ok(Err(interruption)) => {
            selecting.interruption = Some(interruption);
            0
        }
        Err(_) => 0,
    }
}

/// Both sides of the selection: ordinals, rows and decisions here, then
/// Blood's cost rows with the larger of its two sort buffers.
fn selection_workspace_bytes(
    ordinals: usize,
    nodes: usize,
    edges: usize,
    imports: usize,
    calls: usize,
) -> usize {
    const COST_BYTES: usize = 16;
    const CALL_BYTES: usize = 24;
    let rows = |count: usize, bytes: usize| count.saturating_mul(bytes);
    [
        hash_table_bytes::<(&str, u64)>(ordinals),
        rows(nodes, size_of::<ExtractionSite>()),
        rows(edges, size_of::<ExtractionBudgetEdge>()),
        rows(imports, size_of::<u64>()),
        rows(calls, size_of::<ExtractionSite>()),
        nodes,
        edges,
        imports,
        calls,
        rows(nodes, COST_BYTES),
        rows(imports, COST_BYTES),
        rows(calls, CALL_BYTES),
        rows(nodes, COST_BYTES).max(rows(calls, CALL_BYTES)),
    ]
    .into_iter()
    .fold(0, usize::saturating_add)
}

fn declaration_text_bytes(node: &Node) -> usize {
    node.file_path.len()
        + node.name.len()
        + node.qualified_name.len()
        + node.signature.as_ref().map_or(0, String::len)
}

fn import_text_bytes(row: &ExtractedImportEvidenceV1) -> usize {
    row.logical_path.len()
        + row.module_specifier.len()
        + row.imported_name.as_ref().map_or(0, String::len)
}

fn retain_selected<T>(rows: &mut Vec<T>, decisions: &[u8]) {
    let mut ordinal = 0;
    rows.retain(|_| {
        let keep = decisions[ordinal] == 1;
        ordinal += 1;
        keep
    });
}

/// Cut a file's facts to its budget, before any row is hashed, chunked or
/// resolved. Returns whether anything was left out.
///
/// Declarations come first in source order, each with the edge that says what
/// contains it, so a declaration never loses the one that encloses it. Other
/// edges, imports and then calls take what remains. An oversized file reserves
/// the selection workspace before allocating any of it.
pub(super) fn fit_file_budget(
    artifact: &mut ExtractionArtifactV1,
    operation: &ResidentMemoryOperationV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<bool, CodeIndexProductionErrorV1> {
    let result = &mut artifact.result;
    let text = result
        .nodes
        .iter()
        .map(declaration_text_bytes)
        .sum::<usize>()
        + artifact
            .imports
            .iter()
            .map(import_text_bytes)
            .sum::<usize>()
        + result
            .unresolved_refs
            .iter()
            .map(|row| row.reference_name.len())
            .sum::<usize>();
    // SAFETY: scalar inputs only. Avoid preparing ordinal tables for ordinary files.
    let (status, trap) = unsafe {
        let status = td_admit_file_facts(
            text as u64,
            result.nodes.len() as u64,
            result.edges.len() as u64,
            artifact.imports.len() as u64,
            result.unresolved_refs.len() as u64,
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => return Ok(false),
        (2, 0) => {}
        _ => {
            return Err(file_budget_error(format!(
                "admission refused ({status}, trap {trap})"
            )));
        }
    }

    checkpoint(control)?;
    let mut memory = ConstructionMemoryV1::new(operation.clone())?;
    let capacity = hash_table_capacity::<(&str, u64)>(result.nodes.len())?;
    memory.resize(selection_workspace_bytes(
        capacity,
        result.nodes.len(),
        result.edges.len(),
        artifact.imports.len(),
        result.unresolved_refs.len(),
    ) as u64)?;
    let mut ordinals = HashMap::with_capacity(capacity);
    let declarations = result
        .nodes
        .iter()
        .enumerate()
        .map(|(ordinal, node)| ExtractionSite {
            line: node.start_line,
            column: node.start_column,
            source: *ordinals.entry(node.id.as_str()).or_insert(ordinal as u64),
            text: declaration_text_bytes(node) as u64,
        })
        .collect::<Vec<_>>();
    let endpoint = |id: &str| ordinals.get(id).copied().unwrap_or(u64::MAX);
    let edges = result
        .edges
        .iter()
        .enumerate()
        .map(|(ordinal, edge)| ExtractionBudgetEdge {
            ordinal: ordinal as u64,
            source: endpoint(&edge.source),
            target: endpoint(&edge.target),
            contains: u64::from(edge.kind == EdgeKind::Contains),
        })
        .collect::<Vec<_>>();
    let imports = artifact
        .imports
        .iter()
        .map(|row| import_text_bytes(row) as u64)
        .collect::<Vec<_>>();
    let calls = result
        .unresolved_refs
        .iter()
        .map(|row| ExtractionSite {
            line: row.line,
            column: row.column,
            source: endpoint(&row.from_node_id),
            text: row.reference_name.len() as u64,
        })
        .collect::<Vec<_>>();

    let mut declaration_decisions = vec![0; declarations.len()];
    let mut edge_decisions = vec![0; edges.len()];
    let mut import_decisions = vec![0; imports.len()];
    let mut call_decisions = vec![0; calls.len()];
    let mut selecting = Selecting {
        control,
        interruption: None,
    };
    // SAFETY: every row and decision buffer is initialized and outlives this
    // synchronous call, as does the exclusively lent context. Blood retains no
    // pointers and writes only decisions.
    let (status, trap) = unsafe {
        let status = td_select_file_facts(
            declarations.as_ptr(),
            declarations.len(),
            edges.as_ptr(),
            edges.len(),
            imports.as_ptr(),
            imports.len(),
            calls.as_ptr(),
            calls.len(),
            declaration_decisions.as_mut_ptr(),
            declaration_decisions.len(),
            edge_decisions.as_mut_ptr(),
            edge_decisions.len(),
            import_decisions.as_mut_ptr(),
            import_decisions.len(),
            call_decisions.as_mut_ptr(),
            call_decisions.len(),
            std::ptr::from_mut(&mut selecting) as usize,
            check as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    if let Some(interruption) = selecting.interruption.take() {
        return Err(interruption);
    }
    if trap != 0 {
        return Err(file_budget_error(format!(
            "Blood file budget trapped ({trap})"
        )));
    }
    if status != 2
        || declaration_decisions
            .iter()
            .chain(&edge_decisions)
            .chain(&import_decisions)
            .chain(&call_decisions)
            .any(|&decision| decision > 1)
    {
        return Err(file_budget_error(format!(
            "invalid selection (status {status})"
        )));
    }
    let kept = |id: &str| {
        ordinals
            .get(id)
            .is_some_and(|&ordinal| declaration_decisions[ordinal as usize] == 1)
    };
    artifact.callable_arities.retain(|row| kept(&row.node_id));
    artifact.go_method_sets.retain(|row| kept(&row.node_id));
    artifact.typescript_types.retain(|row| kept(&row.node_id));
    retain_selected(&mut result.nodes, &declaration_decisions);
    retain_selected(&mut result.edges, &edge_decisions);
    retain_selected(&mut artifact.imports, &import_decisions);
    retain_selected(&mut result.unresolved_refs, &call_decisions);
    result.canonicalize_order();
    Ok(true)
}
