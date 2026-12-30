//! Bind Blood's declaration plan to canonical symbol identities.
use tracedecay_domain::{
    EdgeKind, FileIdentityDigest, FileOccurrenceId, Node, SourceSpan, SymbolIdentityDigest,
    UnresolvedRef,
};

use super::{
    ChunkingFailureV1, SYMBOL_IDENTITY_SEPARATOR, SymbolRow, canonical_digest, symbol_occurrence_id,
};

#[repr(C)]
struct SymbolInput {
    node: usize,
    qualified: usize,
    kind: usize,
    docs: *const u8,
    docs_len: usize,
    attributes: u32,
    line: u32,
    column: u32,
    last: u32,
    last_column: u32,
}

#[repr(C)]
struct DeriveInput {
    node: usize,
    name: usize,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct PlannedSymbol {
    original: usize,
    parent: usize,
    occurrence: u64,
    start: u64,
    end: u64,
    first: usize,
    limit: usize,
    skip_tests: bool,
}

unsafe extern "C" {
    fn td_plan_symbols(
        length: u64,
        offsets: *const u64,
        offsets_len: usize,
        text: *const u8,
        text_len: usize,
        nodes: *const SymbolInput,
        nodes_len: usize,
        derives: *const DeriveInput,
        derives_len: usize,
        order: *mut usize,
        order_len: usize,
        plan: *mut PlannedSymbol,
        plan_len: usize,
    ) -> usize;
    fn blood_last_trap_code() -> i32;
}

fn invalid() -> ChunkingFailureV1 {
    ChunkingFailureV1::Contract("invalid Blood declaration plan".into())
}

pub(super) fn symbol_rows(
    file_occurrence_id: &FileOccurrenceId,
    file_identity: &FileIdentityDigest,
    nodes: &[Node],
    unresolved_refs: &[UnresolvedRef],
    offsets: &[u64],
    len: u64,
) -> Result<Vec<SymbolRow>, ChunkingFailureV1> {
    let mut text = Vec::new();
    let mut word = |s: &str| {
        text.extend_from_slice(s.as_bytes());
        text.len()
    };
    let inputs: Vec<_> = nodes
        .iter()
        .map(|n| SymbolInput {
            node: word(&n.id),
            qualified: word(&n.qualified_name),
            kind: word(n.kind.as_str()),
            docs: n
                .docstring
                .as_ref()
                .map_or(std::ptr::null(), |s| s.as_ptr()),
            docs_len: n.docstring.as_ref().map_or(0, String::len),
            attributes: n.attrs_start_line,
            line: n.start_line,
            column: n.start_column,
            last: n.end_line,
            last_column: n.end_column,
        })
        .collect();
    let references: Vec<_> = unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::DerivesMacro)
        .collect();
    let derives: Vec<_> = references
        .iter()
        .map(|r| DeriveInput {
            node: word(&r.from_node_id),
            name: word(&r.reference_name),
        })
        .collect();
    let mut order = vec![usize::MAX; derives.len()];
    let mut plan = vec![PlannedSymbol::default(); nodes.len()];
    // SAFETY: All slices are live for this synchronous call, with independent
    // output storage bounded by the declaration and derive counts.
    let (count, trap) = unsafe {
        let count = td_plan_symbols(
            len,
            offsets.as_ptr(),
            offsets.len(),
            text.as_ptr(),
            text.len(),
            inputs.as_ptr(),
            inputs.len(),
            derives.as_ptr(),
            derives.len(),
            order.as_mut_ptr(),
            order.len(),
            plan.as_mut_ptr(),
            plan.len(),
        );
        (count, blood_last_trap_code())
    };
    drop((text, inputs, derives));
    if trap != 0 || count > plan.len() {
        return Err(ChunkingFailureV1::Contract(format!(
            "Blood declaration planning failed (count {count}, trap {trap})"
        )));
    }
    let mut available: Vec<_> = nodes.iter().map(Some).collect();
    let mut rows = Vec::<SymbolRow>::with_capacity(count);
    for row in &plan[..count] {
        let node = available
            .get_mut(row.original)
            .and_then(Option::take)
            .ok_or_else(invalid)?;
        let parent = (row.parent != usize::MAX).then_some(row.parent);
        if row.start >= row.end
            || row.end > len
            || parent.is_some_and(|p| {
                rows.get(p)
                    .is_none_or(|r| r.span.start_byte > row.start || r.span.end_byte < row.end)
            })
        {
            return Err(invalid());
        }
        let derives = order
            .get(row.first..row.limit)
            .ok_or_else(invalid)?
            .iter()
            .map(|&i| {
                references
                    .get(i)
                    .filter(|r| r.from_node_id == node.id)
                    .map(|r| r.reference_name.clone())
                    .ok_or_else(invalid)
            })
            .collect::<Result<_, _>>()?;
        let occurrence_index = u32::try_from(row.occurrence).map_err(|_| invalid())?;
        let digest = canonical_digest(
            SYMBOL_IDENTITY_SEPARATOR,
            &(
                file_identity.as_str(),
                node.qualified_name.as_str(),
                node.kind.as_str(),
                occurrence_index,
            ),
        )?;
        let identity = SymbolIdentityDigest::new(digest).map_err(|error| {
            ChunkingFailureV1::NonCanonicalIdentity(crate::noncanonical::noncanonical_from_domain(
                error,
            ))
        })?;
        let occurrence = symbol_occurrence_id(file_occurrence_id, &identity)?;
        rows.push(SymbolRow {
            node_id: node.id.clone(),
            span: SourceSpan {
                start_byte: row.start,
                end_byte: row.end,
            },
            name: node.name.clone(),
            qualified_name: node.qualified_name.clone(),
            kind: node.kind.as_str().to_owned(),
            visibility: node.visibility.as_str().to_owned(),
            branches: node.branches,
            loops: node.loops,
            max_nesting: node.max_nesting,
            complexity_analysis: node.complexity_analysis,
            line_span: node
                .end_line
                .saturating_sub(node.start_line)
                .saturating_add(1),
            start_line: node.start_line,
            signature: node.signature.clone(),
            docstring: node.docstring.clone(),
            is_async: node.is_async,
            derives,
            skip_test_coverage: row.skip_tests,
            parent,
            identity,
            occurrence,
        });
    }
    Ok(rows)
}
