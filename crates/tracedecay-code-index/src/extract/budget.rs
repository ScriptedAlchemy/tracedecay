//! Lends the rows of one file to Blood's fact budget and applies its decisions.
use std::panic::{AssertUnwindSafe, catch_unwind};

use tracedecay_code_extraction::{ExtractedImportEvidenceV1, ExtractionArtifactV1};
use tracedecay_domain::{EdgeKind, Node};
use tracedecay_process_resources::resident_memory::ResidentMemoryOperationV1;

use super::{ExtractionFailureV1, ParseOutcomeV1};
use crate::blood::{RowStream, Text};
use crate::production::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, ConstructionMemoryV1, checkpoint,
};

#[repr(C)]
struct HostFact {
    kind: u32,
    owner: Text,
    target: Text,
    text: u64,
}

unsafe extern "C" {
    fn td_facts_workspace(
        text: u64,
        declarations: u64,
        edges: u64,
        imports: u64,
        calls: u64,
    ) -> u64;
    fn td_cut_facts(
        facts: &RowStream<'_>,
        kept: *mut bool,
        count: usize,
        context: usize,
        check: usize,
    ) -> u32;
    fn td_facts_outcome(
        cut: bool,
        errors: u64,
        first: *const u8,
        first_len: usize,
        parsed: u64,
        source: u64,
        context: usize,
        state: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

fn refused(operation: &str, status: u32, trap: i32) -> CodeIndexProductionErrorV1 {
    CodeIndexProductionErrorV1::Extraction(ExtractionFailureV1::ParseFailed {
        detail: format!("file fact budget: {operation} refused (status {status}, trap {trap})"),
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

/// The rows of a file in the order in which the budget decides them.
fn host_facts(artifact: &ExtractionArtifactV1) -> impl Iterator<Item = HostFact> + '_ {
    let row = |kind, owner: &str, target: &str, text: usize| HostFact {
        kind,
        owner: owner.into(),
        target: target.into(),
        text: text as u64,
    };
    let result = &artifact.result;
    let evidence = (artifact.callable_arities.iter().map(|row| &row.node_id))
        .chain(artifact.go_method_sets.iter().map(|row| &row.node_id))
        .chain(artifact.typescript_types.iter().map(|row| &row.node_id));
    (result.nodes.iter())
        .map(move |node| row(1, &node.id, "", declaration_text_bytes(node)))
        .chain(result.edges.iter().map(move |edge| {
            let kind = if edge.kind == EdgeKind::Contains {
                2
            } else {
                3
            };
            row(kind, &edge.source, &edge.target, 0)
        }))
        .chain(
            (artifact.imports.iter()).map(move |import| row(4, "", "", import_text_bytes(import))),
        )
        .chain(
            (result.unresolved_refs.iter())
                .map(move |call| row(5, &call.from_node_id, "", call.reference_name.len())),
        )
        .chain(evidence.map(move |owner| row(6, owner, "", 0)))
}

/// Cut a file's facts to its budget, before any row is hashed, chunked or
/// resolved. Returns whether anything was left out. The rows must be in the
/// canonical order that extraction gives them, and they keep it. An oversized
/// file reserves the selection's workspace before Blood allocates it.
pub(super) fn fit_file_budget(
    artifact: &mut ExtractionArtifactV1,
    operation: &ResidentMemoryOperationV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<bool, CodeIndexProductionErrorV1> {
    let result = &artifact.result;
    let text = (result.nodes.iter().map(declaration_text_bytes))
        .chain(artifact.imports.iter().map(import_text_bytes))
        .chain((result.unresolved_refs.iter()).map(|row| row.reference_name.len()))
        .sum::<usize>();
    // SAFETY: scalar inputs only.
    let (workspace, trap) = unsafe {
        let workspace = td_facts_workspace(
            text as u64,
            result.nodes.len() as u64,
            result.edges.len() as u64,
            artifact.imports.len() as u64,
            result.unresolved_refs.len() as u64,
        );
        (workspace, blood_last_trap_code())
    };
    if trap != 0 {
        return Err(refused("admission", 0, trap));
    }
    if workspace == 0 {
        return Ok(false);
    }

    checkpoint(control)?;
    let mut rows = host_facts(artifact);
    let mut kept = vec![false; host_facts(artifact).count()];
    let mut memory = ConstructionMemoryV1::new(operation.clone())?;
    memory.resize(workspace.saturating_add(kept.len() as u64))?;
    let mut selecting = Selecting {
        control,
        interruption: None,
    };
    // SAFETY: the rows, the decisions and the exclusively lent context outlive
    // this synchronous call, and Blood retains none of them.
    let (status, trap) = unsafe {
        let status = td_cut_facts(
            &RowStream::new(&mut rows),
            kept.as_mut_ptr(),
            kept.len(),
            std::ptr::from_mut(&mut selecting) as usize,
            check as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    drop(rows);
    if let Some(interruption) = selecting.interruption {
        return Err(interruption);
    }
    if (status, trap) != (1, 0) {
        return Err(refused("selection", status, trap));
    }
    let mut kept = kept.into_iter();
    let mut keep = || kept.next().unwrap_or(false);
    artifact.result.nodes.retain(|_| keep());
    artifact.result.edges.retain(|_| keep());
    artifact.imports.retain(|_| keep());
    artifact.result.unresolved_refs.retain(|_| keep());
    artifact.callable_arities.retain(|_| keep());
    artifact.go_method_sets.retain(|_| keep());
    artifact.typescript_types.retain(|_| keep());
    Ok(true)
}

unsafe extern "C" fn receive_reason(context: usize, reason: *const u8, len: usize) -> u32 {
    if len == 0 {
        return 1;
    }
    if reason.is_null() || len > isize::MAX as usize {
        return 0;
    }
    // SAFETY: Blood lends the reason and the exclusive destination for this call only.
    let (output, reason) = unsafe {
        (
            &mut *(context as *mut String),
            std::slice::from_raw_parts(reason, len),
        )
    };
    match std::str::from_utf8(reason) {
        Ok(reason) => {
            output.push_str(reason);
            1
        }
        Err(_) => 0,
    }
}

/// What the file's errors, the cut of its facts and the extent of its parse say.
pub(super) fn parse_outcome(
    cut: bool,
    errors: &[String],
    parsed_len: usize,
    source_len: usize,
) -> Result<ParseOutcomeV1, CodeIndexProductionErrorV1> {
    let first = errors.first().map_or("", String::as_str);
    let mut reason = String::new();
    // SAFETY: Blood borrows the text and calls the receiver synchronously.
    let (status, trap) = unsafe {
        let status = td_facts_outcome(
            cut,
            errors.len() as u64,
            first.as_ptr(),
            first.len(),
            parsed_len as u64,
            source_len as u64,
            std::ptr::from_mut(&mut reason) as usize,
            receive_reason as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Ok(ParseOutcomeV1::NotRead { reason }),
        (3, 0) => Ok(ParseOutcomeV1::Complete),
        (4, 0) => Ok(ParseOutcomeV1::Partial { reason }),
        _ => Err(refused("outcome", status, trap)),
    }
}
