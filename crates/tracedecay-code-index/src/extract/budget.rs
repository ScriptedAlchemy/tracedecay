//! Compact observations for files that exceed the facts transfer allowance.
use std::collections::{HashMap, HashSet};

use tracedecay_code_extraction::{ExtractedImportEvidenceV1, ExtractionArtifactV1};
use tracedecay_domain::{EdgeKind, Node, UnresolvedRef};

use super::ExtractionFailureV1;

#[repr(C)]
#[derive(Clone, Copy)]
struct ExtractionBudgetCost {
    ordinal: u64,
    cost: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct ExtractionBudgetEdge {
    ordinal: u64,
    source: u64,
    target: u64,
    contains: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct ExtractionBudgetCall {
    ordinal: u64,
    source: u64,
    cost: u64,
}

unsafe extern "C" {
    fn td_file_facts_fit(total: u64) -> u32;
    fn td_fit_extraction_budget(
        declarations: *const ExtractionBudgetCost,
        declarations_len: usize,
        edges: *const ExtractionBudgetEdge,
        edges_len: usize,
        imports: *const ExtractionBudgetCost,
        imports_len: usize,
        calls: *const ExtractionBudgetCall,
        calls_len: usize,
        declaration_decisions: *mut u8,
        declaration_decisions_len: usize,
        edge_decisions: *mut u8,
        edge_decisions_len: usize,
        import_decisions: *mut u8,
        import_decisions_len: usize,
        call_decisions: *mut u8,
        call_decisions_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

fn file_budget_error(message: impl Into<String>) -> ExtractionFailureV1 {
    ExtractionFailureV1::ParseFailed {
        detail: format!("file fact budget: {}", message.into()),
    }
}

fn declaration_fact_cost(node: &Node) -> usize {
    256 + node.file_path.len()
        + node.name.len()
        + node.qualified_name.len()
        + node.signature.as_ref().map_or(0, String::len)
}

fn import_fact_cost(row: &ExtractedImportEvidenceV1) -> usize {
    512 + row.logical_path.len()
        + row.module_specifier.len()
        + row.imported_name.as_ref().map_or(0, String::len)
}

fn call_fact_cost(row: &UnresolvedRef) -> usize {
    256 + row.reference_name.len()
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
/// edges, imports and then calls take what remains.
pub(super) fn fit_file_budget(
    artifact: &mut ExtractionArtifactV1,
) -> Result<bool, ExtractionFailureV1> {
    let result = &mut artifact.result;
    let total = result
        .nodes
        .iter()
        .map(declaration_fact_cost)
        .sum::<usize>()
        + result.edges.len() * 256
        + artifact.imports.iter().map(import_fact_cost).sum::<usize>()
        + result
            .unresolved_refs
            .iter()
            .map(call_fact_cost)
            .sum::<usize>();
    // SAFETY: scalar inputs only. Avoid preparing ordinal tables for ordinary files.
    let (status, trap) = unsafe {
        let status = td_file_facts_fit(total as u64);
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

    let node_count = result.nodes.len();
    let mut declarations = result
        .nodes
        .iter()
        .enumerate()
        .map(|(ordinal, node)| ExtractionBudgetCost {
            ordinal: ordinal as u64,
            cost: declaration_fact_cost(node) as u64,
        })
        .collect::<Vec<_>>();
    declarations.sort_by_key(|row| {
        let node = &result.nodes[row.ordinal as usize];
        (node.start_line, node.start_column)
    });

    // Selection is a prefix. For repeated IDs the first declaration in
    // source order determines membership, just as it does for the kept set.
    let mut ordinals = HashMap::with_capacity(node_count);
    for row in &declarations {
        ordinals
            .entry(result.nodes[row.ordinal as usize].id.as_str())
            .or_insert(row.ordinal);
    }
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
        .enumerate()
        .map(|(ordinal, row)| ExtractionBudgetCost {
            ordinal: ordinal as u64,
            cost: import_fact_cost(row) as u64,
        })
        .collect::<Vec<_>>();
    result
        .unresolved_refs
        .sort_by_key(|row| (row.line, row.column));
    let calls = result
        .unresolved_refs
        .iter()
        .enumerate()
        .map(|(ordinal, row)| ExtractionBudgetCall {
            ordinal: ordinal as u64,
            source: endpoint(&row.from_node_id),
            cost: call_fact_cost(row) as u64,
        })
        .collect::<Vec<_>>();
    drop(ordinals);

    let mut declaration_decisions = vec![0; node_count];
    let mut edge_decisions = vec![0; edges.len()];
    let mut import_decisions = vec![0; imports.len()];
    let mut call_decisions = vec![0; calls.len()];
    // SAFETY: every row and decision buffer is initialized and outlives this
    // synchronous call. Blood retains no pointers and writes only decisions.
    let (status, trap) = unsafe {
        let status = td_fit_extraction_budget(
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
        );
        (status, blood_last_trap_code())
    };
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
    let kept = result
        .nodes
        .iter()
        .zip(declaration_decisions.iter())
        .filter(|(_, decision)| **decision == 1)
        .map(|(node, _)| node.id.clone())
        .collect::<HashSet<_>>();
    result.nodes.retain(|node| kept.contains(&node.id));
    retain_selected(&mut result.edges, &edge_decisions);
    retain_selected(&mut artifact.imports, &import_decisions);
    retain_selected(&mut result.unresolved_refs, &call_decisions);
    result.canonicalize_order();
    artifact
        .callable_arities
        .retain(|row| kept.contains(&row.node_id));
    artifact
        .go_method_sets
        .retain(|row| kept.contains(&row.node_id));
    artifact
        .typescript_types
        .retain(|row| kept.contains(&row.node_id));
    Ok(true)
}
