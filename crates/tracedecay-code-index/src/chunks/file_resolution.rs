//! Lend one file's extraction and canonical identities to the Blood resolver.
use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use tracedecay_code_extraction::{
    ExtractedCallableArityV1, ExtractedGoMethodSetRowV1, ExtractedImportEvidenceV1,
    ExtractedTypeScriptTypeRowV1, ImportNamespaceV1, TypeScriptReceiverV1, TypeScriptTypeRowV1,
};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, Edge, EdgeAuthorityV1, SourceSpan, UnresolvedRef,
};

use super::{
    ChunkingFailureV1, CodeIndexCallableArityV1, CodeIndexEdgeAbstentionReasonV1,
    CodeIndexEdgeAbstentionV1, CodeIndexGoMethodSetRowV1, CodeIndexTypeScriptTypeRowV1,
    CodeIndexUnresolvedReferenceV1, ExtractionCancellation, SymbolRow,
    TYPESCRIPT_COMPUTED_RECEIVER, canonical_edge_key, canonical_relation_kind, edge_abstention,
    is_module_constant, is_typescript_family,
};

#[repr(C)]
struct BindingSymbol {
    node: usize,
    occurrence: usize,
    name: usize,
    qualified: usize,
    kind: usize,
    signature: usize,
    start: u64,
    end: u64,
    parent: usize,
    constant: bool,
}

#[repr(C)]
struct BindingRef {
    node: usize,
    name: usize,
    path_index: usize,
    kind: u64,
    line: u64,
    column: u64,
    arguments: u64,
}

#[repr(C)]
struct BindingImport {
    name: usize,
    start: u64,
    end: u64,
    space: u32,
}

#[repr(C)]
struct BindingRecord {
    node: usize,
    target: usize,
    tag: u64,
    start: u64,
    end: u64,
    flag: bool,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct BindingResult {
    symbol: usize,
    target: usize,
}

#[repr(C)]
struct FileDecision {
    input: usize,
    caller: usize,
    target: usize,
    start: u64,
    end: u64,
    member: usize,
    ambiguous: bool,
}

unsafe extern "C" {
    fn td_file_resolution(
        language: u32,
        source: *const u8,
        source_len: usize,
        offsets: *const u64,
        offsets_len: usize,
        text: *const u8,
        text_len: usize,
        symbols: *const BindingSymbol,
        symbols_len: usize,
        path_ends: *const usize,
        path_ends_len: usize,
        refs: *const BindingRef,
        refs_len: usize,
        imports: *const BindingImport,
        imports_len: usize,
        records: *const BindingRecord,
        records_len: usize,
        results: *mut BindingResult,
        results_len: usize,
        context: usize,
        finish: unsafe extern "C" fn(
            usize,
            *const FileDecision,
            usize,
            *const FileDecision,
            usize,
        ) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Default)]
pub(super) struct FileInputs<'a> {
    pub(super) cancellation: Option<&'a dyn ExtractionCancellation>,
    pub(super) edges: &'a [Edge],
    pub(super) callable_arities: &'a [ExtractedCallableArityV1],
    pub(super) go_method_sets: &'a [ExtractedGoMethodSetRowV1],
    pub(super) typescript_types: &'a [ExtractedTypeScriptTypeRowV1],
    pub(super) imports: &'a [ExtractedImportEvidenceV1],
    pub(super) unresolved: &'a [UnresolvedRef],
}

#[derive(Debug, Default)]
pub(super) struct FileGraph {
    pub(super) edges: Vec<CanonicalRelationEdgeV1>,
    pub(super) edge_abstentions: Vec<CodeIndexEdgeAbstentionV1>,
    pub(super) unresolved_references: Vec<CodeIndexUnresolvedReferenceV1>,
    pub(super) callable_arities: Vec<CodeIndexCallableArityV1>,
    pub(super) go_method_sets: Vec<CodeIndexGoMethodSetRowV1>,
    pub(super) typescript_types: Vec<CodeIndexTypeScriptTypeRowV1>,
}

enum Record<'a> {
    Syntax(&'a Edge),
    Arity(&'a ExtractedCallableArityV1),
    Go(&'a ExtractedGoMethodSetRowV1),
    TypeScript(&'a ExtractedTypeScriptTypeRowV1),
}

impl Record<'_> {
    fn node(&self) -> &str {
        match self {
            Self::Syntax(edge) => &edge.source,
            Self::Arity(row) => &row.node_id,
            Self::Go(row) => &row.node_id,
            Self::TypeScript(row) => &row.node_id,
        }
    }

    fn pack(&self, word: &mut impl FnMut(&str) -> usize) -> BindingRecord {
        let node = word(self.node());
        let (target, tag, start, end, flag) = match self {
            Self::Syntax(edge) => (
                word(&edge.target),
                0,
                0,
                0,
                canonical_relation_kind(&edge.kind).is_some(),
            ),
            Self::Arity(row) => (node, 1, row.arity.parameters.into(), 0, row.arity.variadic),
            Self::Go(_) => (node, 2, 0, 0, false),
            Self::TypeScript(row) => match &row.row {
                TypeScriptTypeRowV1::ReceiverCall { span, receiver } => (
                    node,
                    4,
                    span.start_byte,
                    span.end_byte,
                    matches!(receiver, TypeScriptReceiverV1::ModuleExport { .. }),
                ),
                _ => (node, 3, 0, 0, false),
            },
        };
        BindingRecord {
            node,
            target,
            tag,
            start,
            end,
            flag,
        }
    }
}

impl FileInputs<'_> {
    // Both directions traverse extraction order, including duplicates and filtered rows.
    fn records(&self) -> impl Iterator<Item = Record<'_>> {
        self.edges
            .iter()
            .map(Record::Syntax)
            .chain(self.callable_arities.iter().map(Record::Arity))
            .chain(self.go_method_sets.iter().map(Record::Go))
            .chain(self.typescript_types.iter().map(Record::TypeScript))
    }

    fn materialize(
        &self,
        symbols: &[SymbolRow],
        results: &[BindingResult],
        (resolved, unresolved_references): Relations,
    ) -> Option<FileGraph> {
        let mut graph = FileGraph {
            unresolved_references,
            ..FileGraph::default()
        };
        for (record, result) in self.records().zip(results) {
            if result.symbol == usize::MAX {
                if result.target != usize::MAX {
                    return None;
                }
                if let Record::Syntax(edge) = record {
                    graph.edge_abstentions.push(edge_abstention(
                        edge,
                        CodeIndexEdgeAbstentionReasonV1::MissingSymbolEndpoint,
                    ));
                }
                continue;
            }
            if result.symbol == usize::MAX - 1 {
                let Record::Syntax(edge) = record else {
                    return None;
                };
                if result.target != usize::MAX || canonical_relation_kind(&edge.kind).is_some() {
                    return None;
                }
                graph.edge_abstentions.push(edge_abstention(
                    edge,
                    CodeIndexEdgeAbstentionReasonV1::UnsupportedRelationKind,
                ));
                continue;
            }
            let symbol = symbols
                .get(result.symbol)
                .filter(|s| s.node_id == record.node())?;
            let occurrence = symbol.occurrence.clone();
            match (record, result.target) {
                (Record::Syntax(edge), index) => {
                    let target = symbols.get(index).filter(|s| s.node_id == edge.target)?;
                    graph.edges.push(CanonicalRelationEdgeV1 {
                        from_occurrence: occurrence,
                        to_occurrence: target.occurrence.clone(),
                        kind: canonical_relation_kind(&edge.kind)?,
                        authority: EdgeAuthorityV1::SyntaxExact,
                        evidence_span: symbol.span,
                    });
                }
                (Record::Arity(row), usize::MAX) => {
                    graph.callable_arities.push(CodeIndexCallableArityV1 {
                        occurrence,
                        arity: row.arity,
                    })
                }
                (Record::Go(row), usize::MAX) => {
                    graph.go_method_sets.push(CodeIndexGoMethodSetRowV1 {
                        occurrence,
                        span: symbol.span,
                        row: row.row.clone(),
                    })
                }
                (Record::TypeScript(row), usize::MAX) => {
                    graph.typescript_types.push(CodeIndexTypeScriptTypeRowV1 {
                        occurrence,
                        row: row.row.clone(),
                    })
                }
                _ => return None,
            }
        }
        graph.edges.extend(resolved);
        graph
            .edges
            .sort_by(|left, right| canonical_edge_key(left).cmp(&canonical_edge_key(right)));
        graph.edge_abstentions.sort();
        graph.callable_arities.sort();
        graph.go_method_sets.sort();
        graph.typescript_types.sort();
        graph.typescript_types.dedup();
        Some(graph)
    }
}

type Relations = (
    Vec<CanonicalRelationEdgeV1>,
    Vec<CodeIndexUnresolvedReferenceV1>,
);
struct Output<'a> {
    symbols: &'a [SymbolRow],
    references: &'a [UnresolvedRef],
    source: &'a str,
    relations: Option<Relations>,
}

impl Output<'_> {
    fn decode(&self, edges: &[FileDecision], retained: &[FileDecision]) -> Option<Relations> {
        let mut resolved = Vec::with_capacity(edges.len());
        let mut open = Vec::with_capacity(retained.len());
        for (rows, bound) in [(edges, true), (retained, false)] {
            for row in rows {
                let reference = self.references.get(row.input)?;
                let caller = self.symbols.get(row.caller)?;
                let kind = canonical_relation_kind(&reference.reference_kind)?;
                if caller.node_id != reference.from_node_id
                    || self
                        .source
                        .get(row.start as usize..row.end as usize)
                        .is_none()
                {
                    return None;
                }
                let evidence_span = SourceSpan {
                    start_byte: row.start,
                    end_byte: row.end,
                };
                if bound {
                    let target = self.symbols.get(row.target)?;
                    if row.member != 0 || row.ambiguous {
                        return None;
                    }
                    resolved.push(CanonicalRelationEdgeV1 {
                        from_occurrence: caller.occurrence.clone(),
                        to_occurrence: target.occurrence.clone(),
                        kind,
                        authority: EdgeAuthorityV1::SyntaxExact,
                        evidence_span,
                    });
                } else {
                    if row.target != usize::MAX {
                        return None;
                    }
                    let name = &reference.reference_name;
                    let reference_name = if row.member == 0 {
                        name.clone()
                    } else {
                        let member = name.get(name.len().checked_sub(row.member)?..)?;
                        format!("{TYPESCRIPT_COMPUTED_RECEIVER}{member}")
                    };
                    open.push(CodeIndexUnresolvedReferenceV1 {
                        from_occurrence: caller.occurrence.clone(),
                        reference_name,
                        kind,
                        evidence_span,
                        unmodeled_import: reference.unmodeled_import,
                        argument_count: reference.argument_count,
                        ambiguous_local: row.ambiguous,
                    });
                }
            }
        }
        Some((resolved, open))
    }
}

unsafe extern "C" fn finish(
    context: usize,
    edges: *const FileDecision,
    n: usize,
    retained: *const FileDecision,
    m: usize,
) -> u32 {
    if context == 0 {
        return 0;
    }
    // SAFETY: td_file_resolution borrows this context exclusively during the callback.
    let out = unsafe { &mut *(context as *mut Output<'_>) };
    if out.relations.is_some()
        || m > out.references.len()
        || n > out.references.len().saturating_mul(out.symbols.len())
    {
        return 0;
    }
    let decode = || {
        let rows = |p: *const FileDecision, len: usize| {
            if len == 0 {
                return Some(&[][..]);
            }
            if p.is_null()
                || !p.is_aligned()
                || len > isize::MAX as usize / size_of::<FileDecision>()
            {
                return None;
            }
            // SAFETY: Blood lends initialized decisions until finish returns.
            Some(unsafe { std::slice::from_raw_parts(p, len) })
        };
        out.decode(rows(edges, n)?, rows(retained, m)?)
    };
    out.relations = catch_unwind(AssertUnwindSafe(decode)).ok().flatten();
    u32::from(out.relations.is_some())
}

pub(super) fn resolve_file_references(
    language: &str,
    source: &str,
    offsets: &[u64],
    symbols: &[SymbolRow],
    inputs: FileInputs<'_>,
) -> Result<FileGraph, ChunkingFailureV1> {
    let unresolved = inputs.unresolved;
    let imports = inputs.imports;
    let language = match language {
        "rust" => 1,
        "java" => 2,
        "swift" => 3,
        name if is_typescript_family(name) => 4,
        "python" => 5,
        "go" | "php" => 6,
        _ => 0,
    };
    // Every string ends at a byte offset in the same append-only buffer.
    let mut text = Vec::new();
    let mut word = |value: &str| {
        text.extend_from_slice(value.as_bytes());
        text.len()
    };
    let declarations: Vec<_> = symbols
        .iter()
        .map(|s| BindingSymbol {
            node: word(&s.node_id),
            occurrence: word(s.occurrence.as_str()),
            name: word(&s.name),
            qualified: word(&s.qualified_name),
            kind: word(&s.kind),
            signature: word(if language == 4 {
                s.signature.as_deref().unwrap_or("")
            } else {
                ""
            }),
            start: s.span.start_byte,
            end: s.span.end_byte,
            parent: s.parent.unwrap_or(usize::MAX),
            constant: is_module_constant(&s.kind, &s.qualified_name),
        })
        .collect();
    let mut path_ends = Vec::new();
    let mut paths = HashMap::new();
    let path_indices: Vec<_> = unresolved
        .iter()
        .map(|r| {
            *paths.entry(r.file_path.as_str()).or_insert_with(|| {
                let index = path_ends.len();
                path_ends.push(word(&r.file_path));
                index
            })
        })
        .collect();
    let refs: Vec<_> = unresolved
        .iter()
        .zip(path_indices)
        .map(|(r, path_index)| BindingRef {
            node: word(&r.from_node_id),
            name: word(&r.reference_name),
            path_index,
            kind: canonical_relation_kind(&r.reference_kind).map_or(9, |k| k as u64),
            line: r.line.into(),
            column: r.column.into(),
            arguments: r.argument_count.map_or(u64::MAX, u64::from),
        })
        .collect();
    let bindings: Vec<_> = imports
        .iter()
        .filter(|i| !i.is_public)
        .filter_map(|i| {
            Some(BindingImport {
                name: word(i.local_name.as_deref()?),
                start: i.span.start_byte,
                end: i.span.end_byte,
                space: match i.namespace {
                    ImportNamespaceV1::SideEffect => 0,
                    ImportNamespaceV1::Value => 1,
                    ImportNamespaceV1::Type => 2,
                },
            })
        })
        .collect();
    let records: Vec<_> = inputs.records().map(|row| row.pack(&mut word)).collect();
    // An unwritten slot must fail decoding, even when the input has no symbol.
    let mut results = vec![
        BindingResult {
            symbol: usize::MAX,
            target: 0
        };
        records.len()
    ];
    let mut out = Output {
        symbols,
        references: unresolved,
        source,
        relations: None,
    };
    // SAFETY: all slices are live, the results buffer is disjoint, and finish is synchronous.
    let (status, trap) = unsafe {
        let status = td_file_resolution(
            language,
            source.as_ptr(),
            source.len(),
            offsets.as_ptr(),
            offsets.len(),
            text.as_ptr(),
            text.len(),
            declarations.as_ptr(),
            declarations.len(),
            path_ends.as_ptr(),
            path_ends.len(),
            refs.as_ptr(),
            refs.len(),
            bindings.as_ptr(),
            bindings.len(),
            records.as_ptr(),
            records.len(),
            results.as_mut_ptr(),
            results.len(),
            std::ptr::from_mut(&mut out) as usize,
            finish,
        );
        (status, blood_last_trap_code())
    };
    let Some(relations) = out.relations.filter(|_| status == 1 && trap == 0) else {
        return Err(ChunkingFailureV1::Contract(format!(
            "Blood file resolution failed (status {status}, trap {trap})"
        )));
    };
    if inputs
        .cancellation
        .is_some_and(ExtractionCancellation::is_cancelled)
    {
        return Err(ChunkingFailureV1::Cancelled);
    }
    inputs
        .materialize(symbols, &results, relations)
        .ok_or_else(|| {
            ChunkingFailureV1::Contract("Blood returned invalid file graph bindings".into())
        })
}
