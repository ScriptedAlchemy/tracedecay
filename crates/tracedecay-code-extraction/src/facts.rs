//! Copies one document's facts out of Blood, for callers that compare whole
//! rows. Blood lends its tables to one callback.

use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::Instant;

use thiserror::Error;
use tracedecay_domain::{
    Edge, EdgeKind, Node, NodeKind, SourceSpan, UnmodeledImportShapeV1, UnresolvedRef, Visibility,
};
use tree_sitter::{Tree, ffi::TSTree};

use crate::extraction_artifact::*;

unsafe extern "C" {
    fn td_extract_document(
        tree: *const TSTree,
        language: u32,
        path: *const u8,
        path_len: usize,
        text: *const u8,
        text_len: usize,
        context: *mut c_void,
        publish: *const c_void,
    ) -> u32;
    fn td_read_document(
        language: u32,
        declarations: bool,
        path: *const u8,
        path_len: usize,
        source: *const u8,
        source_len: usize,
        job: usize,
        context: *mut c_void,
        publish: *const c_void,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

const IT_PRIVATE: u32 = 1;
const IT_PUB_CRATE: u32 = 131072;
const IT_PUB_SUPER: u32 = 262144;

const IT_GO_FIELD: u32 = 90;
const IT_GO_NAMED: u32 = 91;
const IT_GO_EMPTY: u32 = 92;
const IT_GO_GENERIC: u32 = 93;
const IT_GO_RECEIVER: u32 = 94;
const IT_GO_METHOD: u32 = 95;
const IT_GO_PROMOTES: u32 = 96;
const IT_GO_EMBEDS: u32 = 97;

const IT_TS_INSTANCE: u32 = 109;
const IT_TS_RETURN: u32 = 110;
const IT_TS_NAMED: u32 = 111;
const IT_TS_FACTORY: u32 = 112;
const IT_TS_MODULE: u32 = 113;

/// The ordinal of a declaration outside the document.
const ABSENT: u32 = u32::MAX;

#[derive(Debug, Error)]
enum ItemError {
    #[error("Blood item extraction failed (status {status}, trap {trap})")]
    Walk { status: u32, trap: i32 },
    #[error("Invalid Blood item event: {0}")]
    Invalid(&'static str),
    #[error("Blood item callback panicked")]
    Panicked,
}

/// One document's rows, and what else Blood said about it.
pub(crate) struct Document {
    pub(crate) artifact: ExtractionArtifactV1,
    /// What the parse lost, or why it was refused.
    pub(crate) line: String,
    /// Nodes that TypeScript scope lookups read.
    pub(crate) visits: u64,
}

struct Sink<'a> {
    file_path: &'a str,
    document: Document,
    failure: Option<ItemError>,
}

/// Mask, parse and read a whole file. A refused parse is the error text.
/// `job` is the address of the control cell that can stop the parse, or zero.
pub(crate) fn read(
    language: u32,
    declarations: bool,
    path: &str,
    source: &str,
    job: usize,
) -> Result<Document, String> {
    let _span = tracedecay_domain::telemetry::span("code_extraction.traverse_file");
    let (status, document) = receive(path, |context, publish| {
        // SAFETY: Blood borrows both texts, the cell and the sink for this call.
        unsafe {
            td_read_document(
                language,
                declarations,
                path.as_ptr(),
                path.len(),
                source.as_ptr(),
                source.len(),
                job,
                context,
                publish,
            )
        }
    });
    if status == 2 {
        return Err(document.line);
    }
    Ok(document)
}

/// Read a document that was parsed from `text`.
pub(crate) fn walk(language: u32, path: &str, text: &str, tree: &Tree) -> ExtractionArtifactV1 {
    let _span = tracedecay_domain::telemetry::span("code_extraction.query");
    let (_, document) = receive(path, |context, publish| {
        // SAFETY: Blood borrows the live tree, both texts and the sink for
        // this call. It owns every cursor and embedded tree it opens.
        unsafe {
            td_extract_document(
                tree.root_node().into_raw().tree,
                language,
                path.as_ptr(),
                path.len(),
                text.as_ptr(),
                text.len(),
                context,
                publish,
            )
        }
    });
    document.artifact
}

fn receive(
    file_path: &str,
    run: impl FnOnce(*mut c_void, *const c_void) -> u32,
) -> (u32, Document) {
    let start = Instant::now();
    let mut sink = Sink {
        file_path,
        document: Document {
            artifact: ExtractionArtifactV1::empty(),
            line: String::new(),
            visits: 0,
        },
        failure: None,
    };
    let status = run(
        std::ptr::from_mut(&mut sink).cast(),
        publish as *const c_void,
    );
    // SAFETY: reads this thread's result of the call above.
    let trap = unsafe { blood_last_trap_code() };
    let failure = match (status, trap, sink.failure) {
        (1 | 2, 0, None) => None,
        (_, 0, Some(error)) => Some(error),
        _ => Some(ItemError::Walk { status, trap }),
    };
    let mut document = sink.document;
    if let Some(error) = failure {
        document.artifact = ExtractionArtifactV1::unread(error.to_string());
    }
    document.artifact.result.duration_ms = start.elapsed().as_millis() as u64;
    (status, document)
}

/// Borrows a slice that Blood lends for the duration of one callback.
unsafe fn lent<'a, T>(ptr: *const T, len: usize) -> Result<&'a [T], ItemError> {
    if len == 0 {
        return Ok(&[]);
    }
    if ptr.is_null() || !ptr.is_aligned() || len > isize::MAX as usize / size_of::<T>() {
        return Err(ItemError::Invalid("lent slice"));
    }
    // SAFETY: Blood lends initialized elements for the duration of the callback.
    Ok(unsafe { std::slice::from_raw_parts(ptr, len) })
}

fn edge_kind(kind: u32) -> Result<EdgeKind, ItemError> {
    Ok(match kind {
        8 => EdgeKind::Calls,
        17 => EdgeKind::Extends,
        29 => EdgeKind::Uses,
        30 => EdgeKind::Implements,
        50 => EdgeKind::Receives,
        99 => EdgeKind::TypeOf,
        100 => EdgeKind::Returns,
        101 => EdgeKind::DerivesMacro,
        115 => EdgeKind::Contains,
        116 => EdgeKind::Annotates,
        _ => return Err(ItemError::Invalid("relation kind")),
    })
}

fn go_method_row(
    kind: u32,
    flags: u32,
    parameters: u32,
    name: &str,
    receiver: &str,
    text: &str,
    rows: &[u32],
) -> Result<GoMethodSetRowV1, ItemError> {
    let malformed = ItemError::Invalid("Go type token");
    if !rows.len().is_multiple_of(3) || flags > 1 {
        return Err(malformed);
    }
    let mut types = Vec::new();
    let mut tokens = GoTypeV1::new();
    let mut start = 0;
    for &[tag, middle, end] in rows.as_chunks::<3>().0 {
        let end = end as usize;
        let middle = middle as usize;
        let token = text
            .get(start..end)
            .ok_or(ItemError::Invalid("Go token span"))?;
        match (tag, middle) {
            (0, 0) if token.is_empty() => types.push(std::mem::take(&mut tokens)),
            (1, 0) => tokens.push(GoTypeTokenV1::Text(token.to_owned())),
            (2, 0) => tokens.push(GoTypeTokenV1::Local(token.to_owned())),
            (3, split) if (start..=end).contains(&split) && text.is_char_boundary(split) => {
                tokens.push(GoTypeTokenV1::Qualified {
                    package: text[start..split].to_owned(),
                    name: text[split..end].to_owned(),
                });
            }
            _ => return Err(malformed),
        }
        start = end;
    }
    if start != text.len() || !tokens.is_empty() || parameters as usize > types.len() {
        return Err(malformed);
    }
    if matches!(kind, IT_GO_EMBEDS | IT_GO_PROMOTES) {
        if flags != 0 || parameters != 1 {
            return Err(malformed);
        }
        let [embedded]: [GoTypeV1; 1] = types
            .try_into()
            .map_err(|_| ItemError::Invalid("Go embedded type"))?;
        return Ok(if kind == IT_GO_EMBEDS {
            GoMethodSetRowV1::Embeds { embedded }
        } else {
            GoMethodSetRowV1::Promotes { embedded }
        });
    }
    let results = types.split_off(parameters as usize);
    let method = GoMethodSignatureV1 {
        name: name.to_owned(),
        params: types,
        results,
    };
    match kind {
        IT_GO_RECEIVER => Ok(GoMethodSetRowV1::Receiver {
            type_name: receiver.to_owned(),
            method,
            generic: flags != 0,
        }),
        IT_GO_METHOD if flags == 0 => Ok(GoMethodSetRowV1::InterfaceMethod { method }),
        _ => Err(ItemError::Invalid("Go method kind")),
    }
}

fn typescript_row(
    kind: u32,
    flags: u32,
    span: SourceSpan,
    name: &str,
    imported: &str,
) -> Result<TypeScriptTypeRowV1, ItemError> {
    let receiver = match kind {
        IT_TS_INSTANCE if flags == 0 => return Ok(TypeScriptTypeRowV1::InstanceMethod),
        IT_TS_RETURN if flags <= 1 => {
            return Ok(TypeScriptTypeRowV1::CallableReturn {
                name: name.to_owned(),
                promise: flags == 1,
            });
        }
        IT_TS_NAMED if flags <= 1 => TypeScriptReceiverV1::Named {
            name: name.to_owned(),
            constructor: flags == 1,
        },
        IT_TS_FACTORY if flags == 0 => TypeScriptReceiverV1::AwaitedFactory {
            name: name.to_owned(),
        },
        IT_TS_MODULE if flags == 0 => TypeScriptReceiverV1::ModuleExport {
            module_specifier: name.to_owned(),
            imported_name: imported.to_owned(),
        },
        _ => return Err(ItemError::Invalid("TypeScript receiver")),
    };
    Ok(TypeScriptTypeRowV1::ReceiverCall { span, receiver })
}

#[repr(C)]
#[derive(Clone, Copy)]
struct FactText {
    at: u64,
    len: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct DeclarationFact {
    id: FactText,
    name: FactText,
    qualified: FactText,
    signature: FactText,
    kind: u32,
    parent: u32,
    line: u32,
    column: u32,
    end: u32,
    end_column: u32,
    visibility: u32,
    async_fn: u32,
    signed: u32,
    attrs: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct EdgeFact {
    external: FactText,
    owner: u32,
    target: u32,
    kind: u32,
    line: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct ReferenceFact {
    external: FactText,
    name: FactText,
    owner: u32,
    kind: u32,
    line: u32,
    column: u32,
    glob: u32,
    counted: u32,
    arguments: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct ItemImportFact {
    module: FactText,
    imported: FactText,
    local: FactText,
    scope: FactText,
    start: u32,
    end: u32,
    line: u32,
    column: u32,
    namespace_id: u32,
    relative: u32,
    public: u32,
    restriction: u32,
    glob: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct ArityFact {
    owner: u32,
    parameters: u32,
    variadic: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct FileMethod {
    name: FactText,
    receiver: FactText,
    text: FactText,
    first: u64,
    limit: u64,
    owner: u32,
    kind: u32,
    generic: u32,
    parameters: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct TypeFact {
    name: FactText,
    imported: FactText,
    owner: u32,
    kind: u32,
    flag: u32,
    start: u32,
    end: u32,
}

unsafe extern "C" fn publish(
    context: *mut c_void,
    bytes: *const u8,
    bytes_len: usize,
    nodes: *const DeclarationFact,
    nodes_len: usize,
    order: *const u32,
    order_len: usize,
    edges: *const EdgeFact,
    edges_len: usize,
    refs: *const ReferenceFact,
    refs_len: usize,
    imports: *const ItemImportFact,
    imports_len: usize,
    arities: *const ArityFact,
    arities_len: usize,
    methods: *const FileMethod,
    methods_len: usize,
    tokens: *const u32,
    tokens_len: usize,
    types: *const TypeFact,
    types_len: usize,
    errors: *const FactText,
    errors_len: usize,
    visits: u64,
    line: *const u8,
    line_len: usize,
) -> u32 {
    // SAFETY: The walk exclusively lends its sink and all initialized tables until return.
    let Some(sink) = (unsafe { context.cast::<Sink<'_>>().as_mut() }) else {
        return 0;
    };
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), ItemError> {
        // SAFETY: No slice or borrowed text escapes this callback.
        let utf8 =
            |bytes| std::str::from_utf8(bytes).map_err(|_| ItemError::Invalid("non-UTF-8 text"));
        let text = utf8(unsafe { lent(bytes, bytes_len)? })?;
        let get = |t: FactText| {
            text.get(t.at as usize..t.at.saturating_add(t.len) as usize)
                .ok_or(ItemError::Invalid("fact text"))
        };
        let path = sink.file_path;
        sink.document.visits = visits;
        sink.document.line = utf8(unsafe { lent(line, line_len)? })?.to_owned();
        let a = &mut sink.document.artifact;
        let nodes = unsafe { lent(nodes, nodes_len)? };
        let order = unsafe { lent(order, order_len)? };
        let edges = unsafe { lent(edges, edges_len)? };
        let refs = unsafe { lent(refs, refs_len)? };
        let imports = unsafe { lent(imports, imports_len)? };
        let arities = unsafe { lent(arities, arities_len)? };
        let methods = unsafe { lent(methods, methods_len)? };
        let tokens = unsafe { lent(tokens, tokens_len)? };
        let types = unsafe { lent(types, types_len)? };
        let errors = unsafe { lent(errors, errors_len)? };
        let owner = |n: u32| {
            get(nodes
                .get(n as usize)
                .ok_or(ItemError::Invalid("node ordinal"))?
                .id)
            .map(str::to_owned)
        };
        let endpoint = |n, external| {
            if n == ABSENT {
                get(external).map(str::to_owned)
            } else {
                owner(n)
            }
        };
        for &error in errors {
            a.result.errors.push(get(error)?.to_owned());
        }
        a.result.nodes.reserve(order.len());
        for &ordinal in order {
            let n = nodes
                .get(ordinal as usize)
                .ok_or(ItemError::Invalid("node ordinal"))?;
            a.result.nodes.push(Node {
                id: get(n.id)?.to_owned(),
                // An ID starts with its declaration's kind.
                kind: get(n.id)?
                    .split_once(':')
                    .and_then(|(kind, _)| NodeKind::from_wire(kind))
                    .ok_or(ItemError::Invalid("declaration kind"))?,
                name: get(n.name)?.to_owned(),
                qualified_name: get(n.qualified)?.to_owned(),
                file_path: path.to_owned(),
                start_line: n.line,
                start_column: n.column,
                end_line: n.end,
                end_column: n.end_column,
                signature: if n.signed != 0 {
                    Some(get(n.signature)?.to_owned())
                } else {
                    None
                },
                parent_id: if n.parent == ABSENT {
                    None
                } else {
                    Some(owner(n.parent)?)
                },
                visibility: match n.visibility {
                    0 => Visibility::Pub,
                    IT_PRIVATE => Visibility::Private,
                    IT_PUB_CRATE => Visibility::PubCrate,
                    IT_PUB_SUPER => Visibility::PubSuper,
                    _ => return Err(ItemError::Invalid("node visibility")),
                },
                is_async: n.async_fn != 0,
                attrs_start_line: n.attrs,
            });
        }
        a.result.edges.reserve(edges.len());
        for r in edges {
            a.result.edges.push(Edge {
                source: owner(r.owner)?,
                target: endpoint(r.target, r.external)?,
                kind: edge_kind(r.kind)?,
                line: Some(r.line),
            });
        }
        a.result.unresolved_refs.reserve(refs.len());
        for r in refs {
            a.result.unresolved_refs.push(UnresolvedRef {
                from_node_id: endpoint(r.owner, r.external)?,
                reference_name: get(r.name)?.to_owned(),
                reference_kind: edge_kind(r.kind)?,
                line: r.line,
                column: r.column,
                file_path: path.to_owned(),
                argument_count: (r.counted != 0).then_some(r.arguments),
                unmodeled_import: match r.glob {
                    0 => None,
                    1 => Some(UnmodeledImportShapeV1::BlockGlob),
                    2 => Some(UnmodeledImportShapeV1::InlineModuleGlob),
                    _ => return Err(ItemError::Invalid("glob scope")),
                },
            });
        }
        let span = |start: u32, end: u32| SourceSpan {
            start_byte: start.into(),
            end_byte: end.into(),
        };
        for r in imports {
            a.imports.push(ExtractedImportEvidenceV1 {
                logical_path: path.to_owned(),
                module_specifier: get(r.module)?.to_owned(),
                imported_name: (r.namespace_id != 2)
                    .then_some(get(r.imported)?)
                    .map(str::to_owned),
                local_name: (r.namespace_id != 2 && r.glob == 0)
                    .then_some(get(r.local)?)
                    .map(str::to_owned),
                is_public: r.public != 0,
                is_glob: r.glob != 0,
                reexport_scope: match r.restriction {
                    0 => None,
                    2 => Some(ImportReexportScopeV1::Crate),
                    3 => Some(ImportReexportScopeV1::Super),
                    4 => Some(ImportReexportScopeV1::SelfModule),
                    5 => Some(ImportReexportScopeV1::Module(get(r.scope)?.to_owned())),
                    _ => return Err(ItemError::Invalid("Rust import visibility")),
                },
                namespace: match r.namespace_id {
                    0 => ImportNamespaceV1::Value,
                    1 => ImportNamespaceV1::Type,
                    2 => ImportNamespaceV1::SideEffect,
                    _ => return Err(ItemError::Invalid("import namespace")),
                },
                module_kind: if r.relative != 0 {
                    ImportModuleKindV1::ProjectRelative
                } else {
                    ImportModuleKindV1::BareModule
                },
                span: span(r.start, r.end),
                start_line: r.line,
                start_column: r.column,
            });
        }
        for r in arities {
            a.callable_arities.push(ExtractedCallableArityV1 {
                node_id: owner(r.owner)?,
                arity: CallableArityV1 {
                    parameters: r.parameters,
                    variadic: r.variadic != 0,
                },
            });
        }
        for r in methods {
            let name = get(r.name)?;
            let row = match r.kind {
                IT_GO_FIELD => GoMethodSetRowV1::Field {
                    name: name.to_owned(),
                },
                IT_GO_EMPTY => GoMethodSetRowV1::EmptyInterface,
                IT_GO_NAMED => GoMethodSetRowV1::NamedType,
                IT_GO_GENERIC => GoMethodSetRowV1::GenericInterface,
                _ => go_method_row(
                    r.kind,
                    r.generic,
                    r.parameters,
                    name,
                    get(r.receiver)?,
                    get(r.text)?,
                    tokens
                        .get(r.first as usize..r.limit as usize)
                        .ok_or(ItemError::Invalid("Go type token"))?,
                )?,
            };
            a.go_method_sets.push(ExtractedGoMethodSetRowV1 {
                node_id: owner(r.owner)?,
                row,
            });
        }
        for r in types {
            a.typescript_types.push(ExtractedTypeScriptTypeRowV1 {
                node_id: owner(r.owner)?,
                row: typescript_row(
                    r.kind,
                    r.flag,
                    span(r.start, r.end),
                    get(r.name)?,
                    get(r.imported)?,
                )?,
            });
        }
        Ok(())
    }));
    sink.failure = match result {
        Ok(Ok(())) => return 1,
        Ok(Err(error)) => Some(error),
        Err(_) => Some(ItemError::Panicked),
    };
    0
}
