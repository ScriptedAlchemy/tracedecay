//! Lend one file's extraction and canonical identities to the Blood resolver.
use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use tracedecay_code_extraction::{
    ExtractedImportEvidenceV1, ImportNamespaceV1, TypeScriptReceiverV1, TypeScriptTypeRowV1,
};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, ELIDED_CALL_TEXT, EdgeAuthorityV1, NodeKind,
    RelationEdgeKindV1 as Kind, SourceSpan, UnresolvedRef,
};

use super::{
    ChunkingFailureV1, CodeIndexTypeScriptTypeRowV1, CodeIndexUnresolvedReferenceV1, SymbolRow,
    TYPESCRIPT_COMPUTED_RECEIVER, canonical_relation_kind,
    cross_file_reference_name_is_blocklisted, is_module_constant, is_typescript_family,
    module_import_language_path, nominal_rust_impl_owner, relation_target_kind_is_compatible,
    rust_type_path_alias_for_trait_impl_method, typescript_expression_member,
    typescript_family_path, typescript_member_call_path,
};

#[repr(C)]
struct BindingSymbol {
    node: usize,
    occurrence: usize,
    name: usize,
    qualified: usize,
    kind: usize,
    nominal: usize,
    alias: usize,
    signature: usize,
    start: u64,
    end: u64,
    parent: usize,
    arity: u64,
    compatible: u64,
    variadic: bool,
    constant: bool,
}

#[repr(C)]
struct BindingRef {
    node: usize,
    name: usize,
    kind: u64,
    line: u64,
    column: u64,
    arguments: u64,
    computed: usize,
    path: u32,
    blocked: bool,
    project_blocked: bool,
    member: bool,
    elided: bool,
}

#[repr(C)]
struct BindingImport {
    name: usize,
    start: u64,
    end: u64,
    space: u32,
}

#[repr(C)]
struct BindingReceiver {
    occurrence: usize,
    start: u64,
    end: u64,
    scoped: bool,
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
        refs: *const BindingRef,
        refs_len: usize,
        imports: *const BindingImport,
        imports_len: usize,
        receivers: *const BindingReceiver,
        receivers_len: usize,
        keep: *mut u8,
        keep_len: usize,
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

const KINDS: [Kind; 9] = [
    Kind::Calls,
    Kind::Uses,
    Kind::TypeOf,
    Kind::Contains,
    Kind::Implements,
    Kind::Extends,
    Kind::Annotates,
    Kind::Returns,
    Kind::Receives,
];
const _: () = {
    let mut i = 0;
    while i < KINDS.len() {
        assert!(KINDS[i] as usize == i);
        i += 1;
    }
};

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
    unresolved: &[UnresolvedRef],
    symbols: &[SymbolRow],
    imports: &[ExtractedImportEvidenceV1],
    typescript_types: &mut Vec<CodeIndexTypeScriptTypeRowV1>,
) -> Result<Relations, ChunkingFailureV1> {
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
    let mut shapes = HashMap::new();
    let declarations: Vec<_> = symbols
        .iter()
        .map(|s| {
            let relative = s
                .qualified_name
                .split_once("::")
                .map_or(s.qualified_name.as_str(), |(_, n)| n);
            let nominal = if language == 1
                && s.kind == NodeKind::Method.as_str()
                && let Some((owner, method)) = relative.rsplit_once("::")
                && let Some(base) = nominal_rust_impl_owner(owner)
                && base != owner
            {
                format!("{base}::{method}")
            } else {
                String::new()
            };
            let compatible = *shapes.entry(s.kind.as_str()).or_insert_with(|| {
                KINDS.into_iter().fold(0u64, |bits, k| {
                    bits | (u64::from(relation_target_kind_is_compatible(k, &s.kind)) << k as u64)
                })
            });
            BindingSymbol {
                node: word(&s.node_id),
                occurrence: word(s.occurrence.as_str()),
                name: word(&s.name),
                qualified: word(&s.qualified_name),
                kind: word(&s.kind),
                nominal: word(&nominal),
                alias: word(
                    rust_type_path_alias_for_trait_impl_method(relative)
                        .as_deref()
                        .unwrap_or(""),
                ),
                signature: word(if language == 4 {
                    s.signature.as_deref().unwrap_or("")
                } else {
                    ""
                }),
                start: s.span.start_byte,
                end: s.span.end_byte,
                parent: s.parent.unwrap_or(usize::MAX),
                arity: s.arity.map_or(u64::MAX, |a| a.parameters.into()),
                compatible,
                variadic: s.arity.is_some_and(|a| a.variadic),
                constant: is_module_constant(&s.kind, &s.qualified_name),
            }
        })
        .collect();
    let refs: Vec<_> = unresolved
        .iter()
        .map(|r| {
            let file = &r.file_path;
            let path = if file.ends_with(".rs") {
                1
            } else if file.ends_with(".swift") {
                2
            } else if file.ends_with(".py") {
                3
            } else if module_import_language_path(file) {
                4
            } else if typescript_family_path(file) {
                5
            } else {
                0
            };
            let name = &r.reference_name;
            let member = path == 5 && typescript_member_call_path(name).is_some();
            BindingRef {
                node: word(&r.from_node_id),
                name: word(name),
                kind: canonical_relation_kind(&r.reference_kind).map_or(9, |k| k as u64),
                line: r.line.into(),
                column: r.column.into(),
                arguments: r.argument_count.map_or(u64::MAX, u64::from),
                computed: if path == 5 && !member {
                    typescript_expression_member(name).map_or(0, str::len)
                } else {
                    0
                },
                path,
                blocked: cross_file_reference_name_is_blocklisted(name, false),
                project_blocked: path == 1 && cross_file_reference_name_is_blocklisted(name, true),
                member,
                elided: name.starts_with(ELIDED_CALL_TEXT),
            }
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
    let receivers: Vec<_> = typescript_types
        .iter()
        .filter_map(|r| {
            let TypeScriptTypeRowV1::ReceiverCall { span, receiver } = &r.row else {
                return None;
            };
            Some(BindingReceiver {
                occurrence: word(r.occurrence.as_str()),
                start: span.start_byte,
                end: span.end_byte,
                scoped: matches!(receiver, TypeScriptReceiverV1::ModuleExport { .. }),
            })
        })
        .collect();
    let mut keep = vec![u8::MAX; receivers.len()];
    let mut out = Output {
        symbols,
        references: unresolved,
        source,
        relations: None,
    };
    // SAFETY: all slices are live, the mask is disjoint, and finish is synchronous.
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
            refs.as_ptr(),
            refs.len(),
            bindings.as_ptr(),
            bindings.len(),
            receivers.as_ptr(),
            receivers.len(),
            keep.as_mut_ptr(),
            keep.len(),
            std::ptr::from_mut(&mut out) as usize,
            finish,
        );
        (status, blood_last_trap_code())
    };
    let Some(relations) = out
        .relations
        .filter(|_| status == 1 && trap == 0 && keep.iter().all(|b| *b <= 1))
    else {
        return Err(ChunkingFailureV1::Contract(format!(
            "Blood file resolution failed (status {status}, trap {trap})"
        )));
    };
    let mut mask = keep.into_iter();
    typescript_types.retain(|r| {
        !matches!(r.row, TypeScriptTypeRowV1::ReceiverCall { .. }) || mask.next() == Some(1)
    });
    Ok(relations)
}
