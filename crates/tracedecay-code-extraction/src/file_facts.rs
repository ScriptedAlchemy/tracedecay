//! Read-only projection of the tables lent by Blood for one finished document.
use super::{
    IT_GO_EMBEDS, IT_GO_EMPTY, IT_GO_FIELD, IT_GO_GENERIC, IT_GO_METHOD, IT_GO_NAMED,
    IT_GO_PROMOTES, IT_GO_RECEIVER, IT_TS_FACTORY, IT_TS_INSTANCE, IT_TS_MODULE, IT_TS_NAMED,
    IT_TS_RETURN, ItemError, Sink, lent, text,
};
use crate::extraction_artifact::{
    CallableArityV1, ExtractedCallableArityV1, ExtractedGoMethodSetRowV1,
    ExtractedImportEvidenceV1, GoMethodSetRowV1, GoMethodSignatureV1, GoTypeTokenV1, GoTypeV1,
    ImportModuleKindV1, ImportNamespaceV1, ImportReexportScopeV1,
};
use crate::types::{
    Edge, EdgeKind, Node, NodeKind, UnmodeledImportShapeV1, UnresolvedRef, Visibility,
};
use crate::{ExtractedTypeScriptTypeRowV1, TypeScriptReceiverV1, TypeScriptTypeRowV1};
use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};
use tracedecay_domain::SourceSpan;

const IT_PRIVATE: u32 = 1;
const IT_PUB_CRATE: u32 = 131072;
const IT_PUB_SUPER: u32 = 262144;

/// An absent ordinal, or the ID column of a construct that begins its line.
const ABSENT: u32 = u32::MAX;

// Extraction tags are independent of enum order and persistence spellings.
fn node_kind(kind: u32) -> Result<NodeKind, ItemError> {
    Ok(match kind {
        1 => NodeKind::Function,
        2 => NodeKind::Struct,
        3 => NodeKind::Field,
        4 => NodeKind::Const,
        5 => NodeKind::Static,
        6 => NodeKind::TypeAlias,
        9 => NodeKind::Class,
        10 => NodeKind::Module,
        11 => NodeKind::Use,
        12 => NodeKind::Macro,
        13 => NodeKind::Method,
        14 => NodeKind::Enum,
        15 => NodeKind::EnumVariant,
        16 => NodeKind::Interface,
        19 => NodeKind::Constructor,
        20 => NodeKind::Library,
        21 => NodeKind::Extension,
        22 => NodeKind::Mixin,
        23 => NodeKind::Trait,
        24 => NodeKind::Impl,
        25 => NodeKind::Include,
        26 => NodeKind::PreprocessorDef,
        27 => NodeKind::Property,
        28 => NodeKind::Typedef,
        31 => NodeKind::AnnotationUsage,
        33 => NodeKind::AbstractMethod,
        34 => NodeKind::CaseClass,
        35 => NodeKind::CompanionObject,
        36 => NodeKind::DataClass,
        37 => NodeKind::GenericParam,
        38 => NodeKind::InnerClass,
        39 => NodeKind::KotlinObject,
        40 => NodeKind::KotlinPackage,
        41 => NodeKind::PascalProgram,
        42 => NodeKind::PascalRecord,
        43 => NodeKind::PascalUnit,
        44 => NodeKind::Procedure,
        45 => NodeKind::ScalaObject,
        46 => NodeKind::ScalaPackage,
        47 => NodeKind::SealedClass,
        48 => NodeKind::ValField,
        49 => NodeKind::VarField,
        51 => NodeKind::Union,
        52 => NodeKind::CSharpProperty,
        53 => NodeKind::Namespace,
        54 => NodeKind::Record,
        55 => NodeKind::Delegate,
        56 => NodeKind::Event,
        57 => NodeKind::Package,
        58 => NodeKind::InitBlock,
        59 => NodeKind::Annotation,
        67 => NodeKind::Template,
        70 => NodeKind::Decorator,
        76 => NodeKind::ProtoMessage,
        77 => NodeKind::ProtoService,
        78 => NodeKind::ProtoRpc,
        85 => NodeKind::GoPackage,
        87 => NodeKind::StructMethod,
        88 => NodeKind::StructTag,
        89 => NodeKind::InterfaceType,
        104 => NodeKind::MacroInvocation,
        107 => NodeKind::ArrowFunction,
        108 => NodeKind::Export,
        117 => NodeKind::File,
        _ => return Err(ItemError::Invalid("declaration kind")),
    })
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
pub(super) struct FactText {
    at: u64,
    len: u64,
}
#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct DeclarationFact {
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
pub(super) struct EdgeFact {
    external: FactText,
    owner: u32,
    target: u32,
    kind: u32,
    line: u32,
}
#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct ReferenceFact {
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
pub(super) struct ItemImportFact {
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
pub(super) struct ArityFact {
    owner: u32,
    parameters: u32,
    variadic: u32,
}
#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct FileMethod {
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
pub(super) struct TypeFact {
    name: FactText,
    imported: FactText,
    owner: u32,
    kind: u32,
    flag: u32,
    start: u32,
    end: u32,
}
#[repr(C)]
pub(super) struct ErrorFact {
    fragment: bool,
    message: FactText,
}

fn publish_errors<'a>(
    output: &mut Vec<String>,
    fragments: Vec<String>,
    errors: &[ErrorFact],
    get: impl Fn(FactText) -> Result<&'a str, ItemError>,
) -> Result<(), ItemError> {
    let mut fragments = fragments.into_iter();
    for row in errors {
        output.push(if row.fragment {
            fragments
                .next()
                .ok_or(ItemError::Invalid("missing fragment error"))?
        } else {
            get(row.message)?.to_owned()
        });
    }
    if fragments.len() != 0 {
        return Err(ItemError::Invalid("unreported fragment error"));
    }
    Ok(())
}

pub(super) type Publish = unsafe extern "C" fn(
    *mut c_void,
    *const u8,
    usize,
    *const DeclarationFact,
    usize,
    *const u32,
    usize,
    *const EdgeFact,
    usize,
    *const ReferenceFact,
    usize,
    *const ItemImportFact,
    usize,
    *const ArityFact,
    usize,
    *const FileMethod,
    usize,
    *const u32,
    usize,
    *const TypeFact,
    usize,
    *const ErrorFact,
    usize,
) -> u32;
pub(super) unsafe extern "C" fn publish(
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
    errors: *const ErrorFact,
    errors_len: usize,
) -> u32 {
    // SAFETY: The walk exclusively lends its sink and all initialized tables until return.
    let Some(sink) = (unsafe { context.cast::<Sink<'_>>().as_mut() }) else {
        return 0;
    };
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), ItemError> {
        // SAFETY: No slice or borrowed text escapes this callback.
        let text = unsafe { text(bytes, bytes_len)? };
        let get = |t: FactText| {
            text.get(t.at as usize..t.at.saturating_add(t.len) as usize)
                .ok_or(ItemError::Invalid("fact text"))
        };
        let path = sink.file_path;
        let a = &mut sink.artifact;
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
        // Only Rust interleaves fragment errors with visitor warnings.
        // Markdown inline errors already precede every published diagnostic.
        let fragments = if sink.dialect == super::MARKDOWN {
            Vec::new()
        } else {
            std::mem::take(&mut a.result.errors)
        };
        publish_errors(&mut a.result.errors, fragments, errors, get)?;
        a.result.nodes.reserve(order.len());
        for &ordinal in order {
            let n = nodes
                .get(ordinal as usize)
                .ok_or(ItemError::Invalid("node ordinal"))?;
            a.result.nodes.push(Node {
                id: get(n.id)?.to_owned(),
                kind: node_kind(n.kind)?,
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

#[cfg(test)]
mod tests {
    use super::{ErrorFact, FactText, publish_errors};

    #[test]
    fn fragment_errors_keep_their_walk_positions_and_must_all_be_accounted_for() {
        let fragment = || ErrorFact {
            fragment: true,
            message: FactText { at: 0, len: 0 },
        };
        let warning = ErrorFact {
            fragment: false,
            message: FactText { at: 0, len: 7 },
        };
        let mut output = Vec::new();
        publish_errors(
            &mut output,
            vec!["first macro".into(), "second macro".into()],
            &[warning, fragment(), fragment()],
            |_| Ok("warning"),
        )
        .unwrap();
        assert_eq!(output, ["warning", "first macro", "second macro"]);
        assert!(
            publish_errors(
                &mut Vec::new(),
                Vec::new(),
                &[fragment()],
                |_| unreachable!()
            )
            .is_err()
        );
        assert!(
            publish_errors(
                &mut Vec::new(),
                vec!["lost".into()],
                &[],
                |_| unreachable!()
            )
            .is_err()
        );
    }
}
