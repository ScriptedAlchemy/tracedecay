use std::collections::HashMap;
use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use thiserror::Error;
use tracedecay_domain::{SourceSpan, bounded_call_name, generate_node_id, generate_node_id_at};
use tree_sitter::ffi::{TSNode, TSTree, TSTreeCursor};
use tree_sitter::{Node as TsNode, Range, Tree, TreeCursor};

use crate::extraction_artifact::{
    CallableArityV1, ExtractedCallableArityV1, ExtractedGoMethodSetRowV1,
    ExtractedImportEvidenceV1, ExtractedSchemaEvidenceV1, ExtractedSchemaFactV1,
    ExtractionArtifactV1, GoMethodSetRowV1, GoMethodSignatureV1, GoTypeTokenV1, GoTypeV1,
    ImportBindingV1, ImportNamespaceV1, ImportReexportScopeV1, SchemaEvidenceIssueV1,
    SchemaEvidenceLanguageV1, SchemaEvidenceStatusV1, SqlSchemaActionV1, SqlSchemaObjectKindV1,
};
use crate::incremental::{ParseGrammar, native};
use crate::parsed_extraction::{
    ParsedExtractionArtifactV1, ParsedExtractionResetReason, ParsedExtractionScope,
    ParsedTraversalMetrics,
};
use crate::types::{
    ComplexityAnalysisV1, Edge, EdgeKind, Node, NodeKind, UnmodeledImportShapeV1, UnresolvedRef,
    Visibility,
};
use crate::{
    ExtractedTypeScriptTypeRowV1, LanguageExtractor, TypeScriptReceiverV1, TypeScriptTypeRowV1,
};

/// Per-body visit limit shared by complexity and Go type expansion.
pub(crate) const TRAVERSAL_BUDGET: u64 = 500_000;

const IT_IMPORT_NAMED: u32 = 62;
const IT_IMPORT_GLOB: u32 = 63;
const IT_IMPORT_SIDE_EFFECT: u32 = 64;
const IT_ARITY: u32 = 65;
const IT_IMPORT_NAMESPACE: u32 = 69;
const IT_MESSAGE_FACT: u32 = 79;
const IT_SERVICE_FACT: u32 = 80;
const IT_FIELD_FACT: u32 = 81;
const IT_RPC_FACT: u32 = 82;
const IT_SQL_CHANGE: u32 = 83;
const IT_SCHEMA_ISSUE: u32 = 84;
const SC_PARSE: u32 = 1;
const SC_DYNAMIC: u32 = 2;
const SC_UNSUPPORTED: u32 = 3;
const IT_GO_FIELD: u32 = 90;
const IT_GO_NAMED: u32 = 91;
const IT_GO_EMPTY: u32 = 92;
const IT_GO_GENERIC: u32 = 93;
const IT_GO_RECEIVER: u32 = 94;
const IT_GO_METHOD: u32 = 95;
const IT_GO_PROMOTES: u32 = 96;
const IT_GO_EMBEDS: u32 = 97;
const IT_RS_INCOMPLETE: u32 = 105;
const IT_TS_INSTANCE: u32 = 109;
const IT_TS_RETURN: u32 = 110;
const IT_TS_NAMED: u32 = 111;
const IT_TS_FACTORY: u32 = 112;
const IT_TS_MODULE: u32 = 113;
const IT_VALUE: u32 = 2097152;
const IT_VARIADIC: u32 = 4194304;

const IT_PRIVATE: u32 = 1;
const IT_PUB_CRATE: u32 = 131072;
const IT_PUB_SUPER: u32 = 262144;

const RECORD_NODE: u32 = 1;
const RECORD_EDGE: u32 = 2;
const RECORD_REFERENCE: u32 = 3;
const RECORD_ERROR: u32 = 4;
const RECORD_EVIDENCE: u32 = 5;
const RECORD_DISCARD: u32 = 6;

/// An absent ordinal, or the ID column of a construct that begins its line.
const ABSENT: u32 = u32::MAX;

/// The Markdown dialect, which Blood walks through `td_markdown`.
pub(crate) const MARKDOWN: u32 = 49;

type Parse = unsafe extern "C" fn(*mut c_void, *const TSNode, usize, *mut TSNode, usize) -> u32;
type Emit = unsafe extern "C" fn(
    *mut c_void,
    u32,
    u32,
    *const u32,
    usize,
    *const TSNode,
    usize,
    *const u8,
    usize,
    *const u8,
    usize,
    *const u8,
    usize,
    *const u8,
    usize,
) -> u32;

unsafe extern "C" {
    fn td_markdown(
        document: *mut TSTreeCursor,
        scratch: *mut TSTreeCursor,
        source: *const u8,
        source_len: usize,
        path: *const u8,
        path_len: usize,
        context: *mut c_void,
        parse: Parse,
        emit: Emit,
        lower: unsafe extern "C" fn(*mut c_void, *const u8, usize, *mut u8, usize) -> usize,
    ) -> u32;
    fn td_extract_document(
        document: *mut TSTreeCursor,
        cursor: *mut TSTreeCursor,
        dialect: u32,
        source: *const u8,
        source_len: usize,
        path: *const u8,
        path_len: usize,
        budget: u64,
        context: *mut c_void,
        properties: extern "C" fn(u32) -> u32,
        parse: Parse,
        emit: Emit,
        full: u32,
        ranges: *const u64,
        range_words: usize,
        metrics: *mut u64,
        metric_words: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Debug, Error)]
enum ItemError {
    #[error("Blood item extraction failed (status {status}, trap {trap})")]
    Walk { status: u32, trap: i32 },
    #[error("Go type expansion exceeds the traversal budget")]
    GoTypeLimit,
    #[error("Invalid Blood item event: {0}")]
    Invalid(&'static str),
    #[error("Blood item callback panicked")]
    Panicked,
}

/// Names a fault that Blood reported for the document's graph.
fn graph_fault(code: u64) -> Option<ItemError> {
    Some(ItemError::Invalid(match code {
        2 => "foreign or missing site",
        3 => "foreign TypeScript event",
        4 => "foreign Rust event",
        5 => "foreign Go event",
        6 => return Some(ItemError::GoTypeLimit),
        7 => "missing Go type owner",
        8 => "Go signature event",
        9 => "Go method owner",
        10 => "Go manifest event",
        11 => "TypeScript owner index",
        12 => "end line without module",
        13 => "reference line outside declaration",
        14 => "missing declaration span",
        15 => "metrics slice",
        16 => "missing TypeScript call owner",
        17 => "missing module declaration",
        18 => "module outside its enclosing scope",
        19 => "use target",
        20 => "arity without a declaration",
        21 => "callable arity",
        22 => "scope without a declaration",
        23 => "annotation without a declaration",
        24 => "attribute without a declaration",
        25 => "attribute target",
        26 => "cannot close the file scope",
        27 => "reference flags",
        28 => "reference without an owner",
        29 => "malformed comment",
        30 => "missing reference line",
        31 => "reference line overflow",
        32 => "conflicting glob scopes",
        33 => "declaration kind",
        34 => "declaration flags",
        35 => "missing comment wrapper",
        36 => "conflicting visibility flags",
        37 => "parameter without a declaration",
        38 => "missing file parent",
        39 => "unclosed scope",
        40 => "TypeScript declaration index",
        41 => "foreign macro body",
        42 => "non-UTF-8 text",
        _ => return None,
    }))
}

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

impl ExtractionArtifactV1 {
    fn for_document(dialect: u32, file_path: &str) -> Self {
        let mut artifact = Self::empty();
        let language = match dialect {
            43 => SchemaEvidenceLanguageV1::Protobuf,
            44 => SchemaEvidenceLanguageV1::Sql,
            _ => return artifact,
        };
        artifact.schema_evidence = Some(ExtractedSchemaEvidenceV1 {
            logical_path: file_path.to_owned(),
            language,
            status: SchemaEvidenceStatusV1::Complete,
            issues: Vec::new(),
            facts: Vec::new(),
        });
        artifact
    }

    fn schema_event(
        &mut self,
        kind: u32,
        flags: u32,
        detail: u32,
        span: SourceSpan,
        [qualified, name, value, response]: [&str; 4],
    ) -> Result<(), ItemError> {
        let schema = self
            .schema_evidence
            .as_mut()
            .ok_or(ItemError::Invalid("unexpected schema evidence"))?;
        if kind == IT_SCHEMA_ISSUE {
            schema.issues.push(match flags {
                SC_PARSE => SchemaEvidenceIssueV1::ParseError,
                SC_DYNAMIC => SchemaEvidenceIssueV1::DynamicIdentity,
                SC_UNSUPPORTED => SchemaEvidenceIssueV1::UnsupportedSyntax,
                _ => return Err(ItemError::Invalid("schema issue")),
            });
            return Ok(());
        }
        schema.facts.push(match (schema.language, kind, flags) {
            (SchemaEvidenceLanguageV1::Protobuf, IT_MESSAGE_FACT, 0) => {
                ExtractedSchemaFactV1::ProtobufMessage {
                    qualified_name: qualified.to_owned(),
                    span,
                }
            }
            (SchemaEvidenceLanguageV1::Protobuf, IT_SERVICE_FACT, 0) => {
                ExtractedSchemaFactV1::ProtobufService {
                    qualified_name: qualified.to_owned(),
                    span,
                }
            }
            (SchemaEvidenceLanguageV1::Protobuf, IT_FIELD_FACT, 0) => {
                ExtractedSchemaFactV1::ProtobufField {
                    message_qualified_name: qualified.to_owned(),
                    name: name.to_owned(),
                    type_name: value.to_owned(),
                    tag: detail,
                    span,
                }
            }
            (SchemaEvidenceLanguageV1::Protobuf, IT_RPC_FACT, 0) => {
                ExtractedSchemaFactV1::ProtobufRpc {
                    service_qualified_name: qualified.to_owned(),
                    name: name.to_owned(),
                    request_type: value.to_owned(),
                    response_type: response.to_owned(),
                    span,
                }
            }
            (SchemaEvidenceLanguageV1::Sql, IT_SQL_CHANGE, _) => {
                ExtractedSchemaFactV1::SqlObjectChange {
                    statement_order: detail,
                    action: match flags & 15 {
                        1 => SqlSchemaActionV1::Alter,
                        2 => SqlSchemaActionV1::Create,
                        3 => SqlSchemaActionV1::Drop,
                        _ => return Err(ItemError::Invalid("SQL action")),
                    },
                    object_kind: match flags >> 4 {
                        1 => SqlSchemaObjectKindV1::Function,
                        2 => SqlSchemaObjectKindV1::Procedure,
                        3 => SqlSchemaObjectKindV1::Table,
                        4 => SqlSchemaObjectKindV1::View,
                        _ => return Err(ItemError::Invalid("SQL object")),
                    },
                    qualified_name: qualified.to_owned(),
                    span,
                }
            }
            _ => return Err(ItemError::Invalid("schema fact")),
        });
        Ok(())
    }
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

struct Sink<'a> {
    source: &'a str,
    file_path: &'a str,
    timestamp: u64,
    artifact: ExtractionArtifactV1,
    tree: *const TSTree,
    embedded: HashMap<*const TSTree, Tree>,
    dialect: u32,
    failure: Option<ItemError>,
}

impl Sink<'_> {
    fn owns(&self, site: &TSNode) -> bool {
        !site.id.is_null() && (site.tree == self.tree || self.embedded.contains_key(&site.tree))
    }

    fn node_id(&self, kind: &NodeKind, name: &str, line: u32, column: u32) -> String {
        if *kind == NodeKind::File {
            generate_node_id(name, kind, name, line)
        } else if column == ABSENT {
            generate_node_id(self.file_path, kind, name, line)
        } else {
            generate_node_id_at(self.file_path, kind, name, line, column)
        }
    }

    fn owner(&self, ordinal: u32) -> Result<String, ItemError> {
        self.artifact
            .result
            .nodes
            .get(ordinal as usize)
            .map(|node| node.id.clone())
            .ok_or(ItemError::Invalid("node ordinal"))
    }

    fn endpoint(
        &self,
        [ordinal, kind, line, column]: [u32; 4],
        name: &str,
    ) -> Result<String, ItemError> {
        if ordinal == ABSENT {
            Ok(self.node_id(&node_kind(kind)?, name, line, column))
        } else {
            self.owner(ordinal)
        }
    }

    fn node(
        &mut self,
        kind: u32,
        row: &[u32],
        [name, qualified, signature, doc]: [&str; 4],
    ) -> Result<(), ItemError> {
        let kind = node_kind(kind)?;
        let &[
            id_line,
            id_column,
            by_signature,
            start_line,
            attrs_start_line,
            end_line,
            start_column,
            end_column,
            visibility,
            is_async,
            signed,
            documented,
            parent,
            branches,
            loops,
            returns,
            max_nesting,
            unsafe_blocks,
            unchecked_calls,
            assertions,
            analysis,
        ] = row
        else {
            return Err(ItemError::Invalid("node row"));
        };
        if (kind == NodeKind::File) != self.artifact.result.nodes.is_empty() {
            return Err(ItemError::Invalid("file ordinal"));
        }
        if (by_signature | is_async | signed | documented) > 1 {
            return Err(ItemError::Invalid("node flags"));
        }
        let identity = if by_signature == 1 { signature } else { name };
        let node = Node {
            id: self.node_id(&kind, identity, id_line, id_column),
            kind,
            name: name.to_owned(),
            qualified_name: qualified.to_owned(),
            file_path: self.file_path.to_owned(),
            start_line,
            attrs_start_line,
            end_line,
            start_column,
            end_column,
            signature: (signed == 1).then(|| signature.to_owned()),
            docstring: (documented == 1).then(|| doc.to_owned()),
            visibility: match visibility {
                0 => Visibility::Pub,
                IT_PRIVATE => Visibility::Private,
                IT_PUB_CRATE => Visibility::PubCrate,
                IT_PUB_SUPER => Visibility::PubSuper,
                _ => return Err(ItemError::Invalid("node visibility")),
            },
            is_async: is_async == 1,
            branches,
            loops,
            returns,
            max_nesting,
            unsafe_blocks,
            unchecked_calls,
            assertions,
            complexity_analysis: match analysis {
                1 => ComplexityAnalysisV1::Complete,
                2 => ComplexityAnalysisV1::TraversalBudgetExhausted,
                _ => return Err(ItemError::Invalid("complexity analysis")),
            },
            updated_at: self.timestamp,
            parent_id: match parent {
                ABSENT => None,
                ordinal => Some(self.owner(ordinal)?),
            },
        };
        self.artifact.result.nodes.push(node);
        Ok(())
    }

    fn edge(&mut self, kind: u32, row: &[u32], name: &str) -> Result<(), ItemError> {
        let &[from, line, ordinal, target, target_line, target_column] = row else {
            return Err(ItemError::Invalid("edge row"));
        };
        let edge = Edge {
            source: self.owner(from)?,
            target: self.endpoint([ordinal, target, target_line, target_column], name)?,
            kind: edge_kind(kind)?,
            line: Some(line),
        };
        self.artifact.result.edges.push(edge);
        Ok(())
    }

    fn reference(
        &mut self,
        kind: u32,
        row: &[u32],
        name: &str,
        owner: &str,
    ) -> Result<(), ItemError> {
        let &[
            line,
            column,
            counted,
            arguments,
            glob,
            spelling,
            start,
            end,
            ordinal,
            from,
            from_line,
            from_column,
        ] = row
        else {
            return Err(ItemError::Invalid("reference row"));
        };
        let reference = UnresolvedRef {
            from_node_id: self.endpoint([ordinal, from, from_line, from_column], owner)?,
            reference_name: match spelling {
                0 => name.to_owned(),
                1 => bounded_call_name(name).into_owned(),
                // Slicing checks only the two ends. Validating the text again
                // would rescan every earlier link of a call chain.
                2 => callee_name(self.source, start as usize, end as usize)?,
                _ => return Err(ItemError::Invalid("reference spelling")),
            },
            reference_kind: edge_kind(kind)?,
            line,
            column,
            file_path: self.file_path.to_owned(),
            unmodeled_import: match glob {
                0 => None,
                1 => Some(UnmodeledImportShapeV1::BlockGlob),
                2 => Some(UnmodeledImportShapeV1::InlineModuleGlob),
                _ => return Err(ItemError::Invalid("glob scope")),
            },
            argument_count: (counted == 1).then_some(arguments),
        };
        self.artifact.result.unresolved_refs.push(reference);
        Ok(())
    }

    fn evidence(
        &mut self,
        kind: u32,
        row: &[u32],
        sites: &[TSNode],
        texts: [&str; 4],
    ) -> Result<(), ItemError> {
        let Some((&[flags, detail, owner, start, end], tokens)) = row.split_first_chunk::<5>()
        else {
            return Err(ItemError::Invalid("evidence row"));
        };
        let [name, signature, doc, suffix] = texts;
        let span = SourceSpan {
            start_byte: u64::from(start),
            end_byte: u64::from(end),
        };
        match kind {
            IT_MESSAGE_FACT..=IT_SCHEMA_ISSUE => {
                self.artifact.schema_event(kind, flags, detail, span, texts)
            }
            IT_TS_INSTANCE..=IT_TS_MODULE => {
                let node_id = self.owner(owner)?;
                let row = typescript_row(kind, flags, span, name, signature)?;
                self.artifact
                    .typescript_types
                    .push(ExtractedTypeScriptTypeRowV1 { node_id, row });
                Ok(())
            }
            IT_GO_FIELD..=IT_GO_EMBEDS => {
                let node_id = self.owner(owner)?;
                let row = match kind {
                    IT_GO_FIELD => GoMethodSetRowV1::Field {
                        name: name.to_owned(),
                    },
                    IT_GO_EMPTY => GoMethodSetRowV1::EmptyInterface,
                    IT_GO_NAMED => GoMethodSetRowV1::NamedType,
                    IT_GO_GENERIC => GoMethodSetRowV1::GenericInterface,
                    _ => go_method_row(kind, flags, detail, name, signature, doc, tokens)?,
                };
                self.artifact
                    .go_method_sets
                    .push(ExtractedGoMethodSetRowV1 { node_id, row });
                Ok(())
            }
            IT_ARITY => {
                let node_id = self.owner(owner)?;
                self.artifact
                    .callable_arities
                    .push(ExtractedCallableArityV1 {
                        node_id,
                        arity: CallableArityV1 {
                            parameters: detail,
                            variadic: flags == IT_VARIADIC,
                        },
                    });
                Ok(())
            }
            _ => {
                let &[site] = sites else {
                    return Err(ItemError::Invalid("import site"));
                };
                // SAFETY: The caller checked that this node belongs to a tree held
                // for the document.
                let site = unsafe { TsNode::from_raw(site) };
                self.import(kind, flags, site, [name, signature, doc, suffix])
            }
        }
    }

    fn import(
        &mut self,
        kind: u32,
        flags: u32,
        site: TsNode<'_>,
        [module, imported, local, scope]: [&str; 4],
    ) -> Result<(), ItemError> {
        let (language, namespace) = match (self.dialect, kind, flags) {
            (47 | 48, IT_IMPORT_SIDE_EFFECT, 0) => ("typescript", ImportNamespaceV1::SideEffect),
            (47 | 48, IT_IMPORT_NAMED | IT_IMPORT_GLOB, f) if f & !(IT_VALUE | 1) == 0 => (
                "typescript",
                if f & IT_VALUE == 0 {
                    ImportNamespaceV1::Type
                } else {
                    ImportNamespaceV1::Value
                },
            ),
            (46, IT_IMPORT_NAMED | IT_IMPORT_GLOB, 0..=5) => ("rust", ImportNamespaceV1::Value),
            (27, IT_IMPORT_NAMED | IT_IMPORT_GLOB, 0) => ("java", ImportNamespaceV1::Type),
            (27, IT_IMPORT_NAMED | IT_IMPORT_GLOB, IT_VALUE) => ("java", ImportNamespaceV1::Value),
            (45, IT_IMPORT_NAMESPACE | IT_IMPORT_GLOB | IT_IMPORT_SIDE_EFFECT, IT_VALUE) => {
                ("go", ImportNamespaceV1::Value)
            }
            (28, IT_IMPORT_SIDE_EFFECT, 0) => ("ruby", ImportNamespaceV1::SideEffect),
            (34, IT_IMPORT_NAMESPACE | IT_IMPORT_NAMED | IT_IMPORT_GLOB, IT_VALUE) => {
                ("python", ImportNamespaceV1::Value)
            }
            _ => return Err(ItemError::Invalid("import language or namespace")),
        };
        let binding = match kind {
            IT_IMPORT_NAMED => ImportBindingV1::Named { imported, local },
            IT_IMPORT_NAMESPACE => ImportBindingV1::Namespace { local },
            IT_IMPORT_GLOB => ImportBindingV1::Glob,
            IT_IMPORT_SIDE_EFFECT => ImportBindingV1::SideEffect,
            _ => return Err(ItemError::Invalid("import binding")),
        };
        match ExtractedImportEvidenceV1::private_binding(
            self.file_path,
            language,
            module,
            binding,
            namespace,
            site,
        ) {
            Ok(mut row) => {
                if matches!(self.dialect, 47 | 48) {
                    row.is_public = flags & 1 != 0;
                } else if self.dialect == 46 {
                    row.is_public = flags == 1;
                    row.reexport_scope = match flags {
                        0 | 1 => None,
                        2 => Some(ImportReexportScopeV1::Crate),
                        3 => Some(ImportReexportScopeV1::Super),
                        4 => Some(ImportReexportScopeV1::SelfModule),
                        5 if !scope.is_empty() => {
                            Some(ImportReexportScopeV1::Module(scope.to_owned()))
                        }
                        _ => return Err(ItemError::Invalid("Rust import visibility")),
                    };
                }
                self.artifact.imports.push(row);
            }
            Err(error) => self.artifact.result.errors.push(error),
        }
        Ok(())
    }
}

fn callee_name(source: &str, start: usize, end: usize) -> Result<String, ItemError> {
    let callee = source
        .get(start..end)
        .ok_or(ItemError::Invalid("callee span"))?;
    Ok(bounded_call_name(callee).into_owned())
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

unsafe fn text<'a>(ptr: *const u8, len: usize) -> Result<&'a str, ItemError> {
    // SAFETY: The caller passes a slice lent to this callback.
    std::str::from_utf8(unsafe { lent(ptr, len) }?)
        .map_err(|_| ItemError::Invalid("non-UTF-8 text"))
}

/// Parses a Rust macro body or the inline text of one Markdown block.
unsafe extern "C" fn parse_fragment(
    context: *mut c_void,
    sites: *const TSNode,
    count: usize,
    out: *mut TSNode,
    capacity: usize,
) -> u32 {
    // SAFETY: Only the synchronous document walk holds this sink and the two slices.
    let Some(sink) = (unsafe { context.cast::<Sink<'_>>().as_mut() }) else {
        return 0;
    };
    if sink.failure.is_some() {
        return 0;
    }
    let result = catch_unwind(AssertUnwindSafe(|| {
        if capacity != 1 || out.is_null() || !out.is_aligned() {
            return Err(ItemError::Invalid("fragment parse slices"));
        }
        // SAFETY: The visitor lends live nodes in original file coordinates.
        let sites = unsafe { lent(sites, count) }?;
        if !sites.iter().all(|node| sink.owns(node)) {
            return Err(ItemError::Invalid("foreign fragment site"));
        }
        let (grammar, range) = match (sink.dialect, sites) {
            (46, &[open, close]) if open.tree == close.tree => {
                // SAFETY: Both nodes belong to trees held for this document.
                let (open, close) = unsafe { (TsNode::from_raw(open), TsNode::from_raw(close)) };
                let range = Range {
                    start_byte: open.end_byte(),
                    end_byte: close.start_byte(),
                    start_point: open.end_position(),
                    end_point: close.start_position(),
                };
                if range.start_byte >= range.end_byte {
                    return Err(ItemError::Invalid("macro parse range"));
                }
                let language = crate::ts_provider::rust_grammar::LANGUAGE;
                (ParseGrammar::new("rust", language), range)
            }
            #[cfg(feature = "lang-markdown")]
            (MARKDOWN, &[block]) if block.tree == sink.tree => {
                // Nothing reads an inline tree once Blood asks for the next one.
                sink.embedded.clear();
                let language = crate::ts_provider::markdown_grammar::INLINE_LANGUAGE;
                // SAFETY: The block tree outlives the walk.
                let range = unsafe { TsNode::from_raw(block) }.range();
                (ParseGrammar::new("markdown inline", language), range)
            }
            _ => return Err(ItemError::Invalid("fragment parse sites")),
        };
        if range.end_byte > sink.source.len() {
            return Err(ItemError::Invalid("fragment parse range"));
        }
        match native::parse_embedded(grammar, sink.source.as_bytes(), range) {
            Ok(Some(tree)) => {
                let root = tree.root_node().into_raw();
                sink.embedded.insert(root.tree, tree);
                // SAFETY: The output slot is exclusive and the tree outlives both cursors.
                unsafe { out.write(root) };
                Ok(1)
            }
            Ok(None) => Ok(2),
            Err(error) => {
                sink.artifact.result.errors.push(error.to_string());
                Ok(2)
            }
        }
    }));
    sink.failure = Some(match result {
        Ok(Ok(status)) => return status,
        Ok(Err(error)) => error,
        Err(_) => ItemError::Panicked,
    });
    0
}

unsafe extern "C" fn emit(
    context: *mut c_void,
    record: u32,
    kind: u32,
    row: *const u32,
    row_len: usize,
    sites: *const TSNode,
    site_count: usize,
    name: *const u8,
    name_len: usize,
    qualified: *const u8,
    qualified_len: usize,
    signature: *const u8,
    signature_len: usize,
    doc: *const u8,
    doc_len: usize,
) -> u32 {
    // SAFETY: Blood passes back the exclusive sink address synchronously.
    let Some(sink) = (unsafe { context.cast::<Sink<'_>>().as_mut() }) else {
        return 0;
    };
    if sink.failure.is_some() {
        return 0;
    }
    // SAFETY: Blood lends live nodes and initialized slices from this walk.
    // Only owned graph data survives this callback.
    let result = catch_unwind(AssertUnwindSafe(|| unsafe {
        let row = lent(row, row_len)?;
        let sites = lent(sites, site_count)?;
        if !sites.iter().all(|site| sink.owns(site)) {
            return Err(ItemError::Invalid("foreign or missing site"));
        }
        let texts = [
            text(name, name_len)?,
            text(qualified, qualified_len)?,
            text(signature, signature_len)?,
            text(doc, doc_len)?,
        ];
        match record {
            RECORD_NODE => sink.node(kind, row, texts),
            RECORD_EDGE => sink.edge(kind, row, texts[0]),
            RECORD_REFERENCE => sink.reference(kind, row, texts[0], texts[1]),
            RECORD_ERROR => {
                // One incomplete call target is enough to mark the file, and an
                // earlier error already does.
                if kind != IT_RS_INCOMPLETE || sink.artifact.result.errors.is_empty() {
                    sink.artifact.result.errors.push(texts[0].to_owned());
                }
                Ok(())
            }
            RECORD_EVIDENCE => sink.evidence(kind, row, sites, texts),
            RECORD_DISCARD => {
                // The scratch cursor has left this rejected body. No retained module
                // anchor or document cursor can refer to it.
                let &[body] = sites else {
                    return Err(ItemError::Invalid("macro body site"));
                };
                sink.embedded
                    .remove(&body.tree)
                    .map(drop)
                    .ok_or(ItemError::Invalid("foreign macro body"))
            }
            _ => Err(ItemError::Invalid("record kind")),
        }
    }));
    sink.failure = Some(match result {
        Ok(Ok(())) => return 1,
        Ok(Err(error)) => error,
        Err(_) => ItemError::Panicked,
    });
    0
}

// Blood 0.0.25 only has ASCII predicates for these character classes.
extern "C" fn unicode_properties(codepoint: u32) -> u32 {
    char::from_u32(codepoint).map_or(0, |ch| {
        u32::from(ch.is_uppercase()) | (u32::from(ch.is_alphanumeric()) << 1)
    })
}

// Whole-string Unicode lowercasing preserves context-sensitive final sigma.
unsafe extern "C" fn lower(
    _: *mut c_void,
    label: *const u8,
    len: usize,
    out: *mut u8,
    capacity: usize,
) -> usize {
    catch_unwind(|| {
        // SAFETY: Blood lends the label until this callback returns.
        let Ok(label) = (unsafe { text(label, len) }) else {
            return usize::MAX;
        };
        let value = label.to_lowercase();
        if out.is_null() || value.len() > capacity {
            return usize::MAX;
        }
        // SAFETY: Blood grants exclusive access to capacity bytes, apart from the label.
        unsafe { std::ptr::copy_nonoverlapping(value.as_ptr(), out, value.len()) };
        value.len()
    })
    .unwrap_or(usize::MAX)
}

pub(crate) fn extract_items(
    file_path: &str,
    source: &str,
    tree: &Tree,
    scope: ParsedExtractionScope<'_>,
    dialect: u32,
) -> ParsedExtractionArtifactV1 {
    let (artifact, reset, metrics) =
        walk_items(file_path, source, tree, scope, dialect, TRAVERSAL_BUDGET);
    if reset {
        return ParsedExtractionArtifactV1::reset(
            artifact,
            ParsedExtractionResetReason::ChangedRootIdentity,
            source.len(),
        );
    }
    ParsedExtractionArtifactV1::complete(artifact, scope, metrics)
}

/// Walks one document and keeps its rows in emission order. The flag reports
/// that the walk covered the whole document whatever `scope` asked for.
pub(crate) fn walk_items(
    file_path: &str,
    source: &str,
    tree: &Tree,
    scope: ParsedExtractionScope<'_>,
    dialect: u32,
    budget: u64,
) -> (ExtractionArtifactV1, bool, ParsedTraversalMetrics) {
    let start = Instant::now();
    let timestamp = match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_secs(),
        Err(error) => {
            return (
                ExtractionArtifactV1::unread(error.to_string()),
                false,
                ParsedTraversalMetrics::default(),
            );
        }
    };
    let mut sink = Sink {
        source,
        file_path,
        timestamp,
        artifact: ExtractionArtifactV1::for_document(dialect, file_path),
        tree: tree.root_node().into_raw().tree,
        embedded: HashMap::new(),
        dialect,
        failure: None,
    };
    let mut ranges = Vec::new();
    if let ParsedExtractionScope::ChangedRegions(changes) = scope {
        ranges.reserve(changes.len() * 2);
        for range in changes {
            ranges.extend([range.start_byte as u64, range.end_byte as u64]);
        }
    }
    let mut counts = [0u64; 4];
    let (status, trap) = crate::observe::measure_query(|| {
        let mut document = tree.walk().into_raw();
        let mut scratch = tree.walk().into_raw();
        // SAFETY: Both cursors borrow this live tree exclusively for the synchronous
        // walk. Rust reclaims them even when a visitor traps.
        unsafe {
            let context = std::ptr::from_mut(&mut sink).cast();
            let status = if dialect == MARKDOWN {
                td_markdown(
                    &mut document,
                    &mut scratch,
                    source.as_ptr(),
                    source.len(),
                    file_path.as_ptr(),
                    file_path.len(),
                    context,
                    parse_fragment,
                    emit,
                    lower,
                )
            } else {
                td_extract_document(
                    &mut document,
                    &mut scratch,
                    dialect,
                    source.as_ptr(),
                    source.len(),
                    file_path.as_ptr(),
                    file_path.len(),
                    budget,
                    context,
                    unicode_properties,
                    parse_fragment,
                    emit,
                    u32::from(matches!(scope, ParsedExtractionScope::FullDocument)),
                    ranges.as_ptr(),
                    ranges.len(),
                    counts.as_mut_ptr(),
                    counts.len(),
                )
            };
            let trap = blood_last_trap_code();
            drop(TreeCursor::from_raw(scratch));
            drop(TreeCursor::from_raw(document));
            (status, trap)
        }
    });
    #[cfg(test)]
    if matches!(dialect, 47 | 48) {
        crate::typescript_extractor::SCOPE_LOOKUP_NODE_VISITS
            .with(|visits| visits.set(counts[2] as usize));
    }
    let mut artifact = sink.artifact;
    let failure = match (status, trap, sink.failure) {
        (_, 0, Some(error)) => Some(error),
        (1 | 3, 0, None) if counts[3] == 0 => artifact
            .result
            .nodes
            .is_empty()
            .then_some(ItemError::Invalid("missing file root")),
        (_, 0, None) => graph_fault(counts[3]).or(Some(ItemError::Walk { status, trap })),
        _ => Some(ItemError::Walk { status, trap }),
    };
    if let Some(error) = failure {
        let mut errors = artifact.result.errors;
        errors.push(error.to_string());
        artifact = ExtractionArtifactV1::empty();
        artifact.result.errors = errors;
    } else if let Some(schema) = &mut artifact.schema_evidence
        && !schema.issues.is_empty()
    {
        schema.status = if schema.language == SchemaEvidenceLanguageV1::Sql
            && schema.facts.is_empty()
            && schema
                .issues
                .contains(&SchemaEvidenceIssueV1::UnsupportedSyntax)
        {
            SchemaEvidenceStatusV1::Unsupported
        } else {
            SchemaEvidenceStatusV1::Partial
        };
    }
    artifact.result.duration_ms = start.elapsed().as_millis() as u64;
    let metrics = ParsedTraversalMetrics {
        visited_top_level_nodes: counts[0] as usize,
        visited_bytes: counts[1] as usize,
    };
    (artifact, matches!(status, 2 | 3) && trap == 0, metrics)
}

macro_rules! item_extractor {
    ($extractor:ident, $dialect:literal, $name:literal, $extensions:expr) => {
        pub struct $extractor;

        impl LanguageExtractor for $extractor {
            fn extensions(&self) -> &[&str] {
                $extensions
            }

            fn language_name(&self) -> &'static str {
                $name
            }

            fn extract_parsed_artifact_prepared(
                &self,
                file_path: &str,
                source: &str,
                _parsed_source: &str,
                tree: &Tree,
                scope: ParsedExtractionScope<'_>,
            ) -> ParsedExtractionArtifactV1 {
                extract_items(file_path, source, tree, scope, $dialect)
            }
        }
    };
}

#[cfg(feature = "lang-glsl")]
item_extractor!(
    GlslExtractor,
    1,
    "GLSL",
    &["glsl", "vert", "frag", "geom", "comp", "tesc", "tese"]
);
#[cfg(feature = "lang-hlsl")]
item_extractor!(HlslExtractor, 2, "HLSL", &["hlsl", "fx"]);
#[cfg(feature = "lang-wgsl")]
item_extractor!(WgslExtractor, 3, "WGSL", &["wgsl"]);

#[cfg(feature = "lang-fsharp")]
item_extractor!(FSharpExtractor, 4, "F#", &["fs", "fsi", "fsx"]);

#[cfg(feature = "lang-ocaml")]
item_extractor!(OcamlExtractor, 5, "OCaml", &["ml", "mli"]);

#[cfg(feature = "lang-haskell")]
item_extractor!(HaskellExtractor, 6, "Haskell", &["hs", "lhs"]);

#[cfg(feature = "lang-elixir")]
item_extractor!(ElixirExtractor, 7, "Elixir", &["ex", "exs"]);

#[cfg(feature = "lang-erlang")]
item_extractor!(ErlangExtractor, 8, "Erlang", &["erl", "hrl"]);

#[cfg(feature = "lang-clojure")]
item_extractor!(ClojureExtractor, 9, "Clojure", &["clj", "cljs", "cljc"]);

#[cfg(feature = "lang-julia")]
item_extractor!(JuliaExtractor, 10, "Julia", &["jl"]);

#[cfg(feature = "lang-r")]
item_extractor!(RExtractor, 11, "R", &["r", "R"]);

#[cfg(feature = "lang-powershell")]
item_extractor!(PowerShellExtractor, 12, "PowerShell", &["ps1", "psm1"]);

#[cfg(feature = "lang-fortran")]
item_extractor!(
    FortranExtractor,
    13,
    "Fortran",
    &["f90", "f95", "f03", "f08", "f18", "f", "for"]
);

#[cfg(feature = "lang-zig")]
item_extractor!(ZigExtractor, 14, "Zig", &["zig"]);

#[cfg(feature = "lang-dart")]
item_extractor!(DartExtractor, 15, "Dart", &["dart"]);

#[cfg(feature = "lang-php")]
item_extractor!(PhpExtractor, 16, "PHP", &["php"]);

#[cfg(feature = "lang-objc")]
item_extractor!(ObjcExtractor, 17, "Objective-C", &["m", "mm"]);

#[cfg(feature = "lang-lua")]
item_extractor!(LuaExtractor, 18, "Lua", &["lua"]);

#[cfg(feature = "lang-nix")]
item_extractor!(NixExtractor, 19, "Nix", &["nix"]);

item_extractor!(KotlinExtractor, 20, "Kotlin", &["kt", "kts"]);

item_extractor!(ScalaExtractor, 21, "Scala", &["scala", "sc"]);

item_extractor!(SwiftExtractor, 22, "Swift", &["swift"]);

#[cfg(feature = "lang-vbnet")]
item_extractor!(VbNetExtractor, 23, "VB.NET", &["vb"]);

#[cfg(feature = "lang-pascal")]
item_extractor!(PascalExtractor, 24, "Pascal", &["pas", "pp", "dpr", "lpr"]);

item_extractor!(CExtractor, 25, "C", &["c", "h"]);
item_extractor!(CSharpExtractor, 26, "C#", &["cs"]);
item_extractor!(JavaExtractor, 27, "Java", &["java"]);

#[cfg(feature = "lang-ruby")]
item_extractor!(RubyExtractor, 28, "Ruby", &["rb"]);

#[cfg(feature = "lang-cobol")]
item_extractor!(CobolExtractor, 29, "COBOL", &["cob", "cbl", "cpy"]);

item_extractor!(
    CppExtractor,
    30,
    "C++",
    &["cpp", "cc", "cxx", "hpp", "hxx", "hh"]
);
#[cfg(feature = "lang-metal")]
item_extractor!(MetalExtractor, 30, "Metal", &["metal"]);
#[cfg(feature = "lang-bash")]
item_extractor!(BashExtractor, 31, "Bash", &["sh", "bash"]);
#[cfg(feature = "lang-batch")]
item_extractor!(BatchExtractor, 32, "Batch", &["bat", "cmd"]);
#[cfg(feature = "lang-perl")]
item_extractor!(PerlExtractor, 33, "Perl", &["pl", "pm"]);

item_extractor!(PythonExtractor, 34, "Python", &["py"]);

#[cfg(feature = "lang-json")]
item_extractor!(JsonExtractor, 35, "JSON", &["json"]);

#[cfg(feature = "lang-toml")]
item_extractor!(TomlExtractor, 36, "TOML", &["toml"]);

#[cfg(feature = "lang-lean")]
item_extractor!(LeanExtractor, 37, "Lean", &["lean"]);
#[cfg(feature = "lang-quint")]
item_extractor!(QuintExtractor, 38, "Quint", &["qnt"]);
#[cfg(feature = "lang-dockerfile")]
item_extractor!(
    DockerfileExtractor,
    39,
    "Dockerfile",
    &["dockerfile", "Dockerfile"]
);
#[cfg(feature = "lang-qbasic")]
item_extractor!(QBasicExtractor, 40, "QBasic", &["qb"]);
#[cfg(feature = "lang-qbasic")]
item_extractor!(QuickBasicExtractor, 40, "QuickBASIC", &["bi", "bm"]);

#[cfg(feature = "lang-gwbasic")]
item_extractor!(GwBasicExtractor, 41, "GW-BASIC", &["gw"]);
#[cfg(feature = "lang-msbasic2")]
item_extractor!(MsBasic2Extractor, 42, "MS BASIC 2.0", &["bas"]);
#[cfg(feature = "lang-protobuf")]
item_extractor!(ProtoExtractor, 43, "Protobuf", &["proto"]);
#[cfg(feature = "lang-sql")]
item_extractor!(SqlExtractor, 44, "SQL", &["sql"]);

item_extractor!(GoExtractor, 45, "Go", &["go", "mod"]);

item_extractor!(RustExtractor, 46, "Rust", &["rs"]);

#[cfg(test)]
mod complexity_budget;
#[cfg(test)]
mod file_root;

#[cfg(test)]
mod tests {
    use tracedecay_domain::MAX_CALL_NAME_BYTES;

    use super::{ItemError, callee_name, graph_fault};
    use crate::{LanguageExtractor, TypeScriptExtractor};

    #[test]
    fn a_callee_is_read_from_its_source_span() {
        let source = "é().run();";
        assert_eq!(callee_name(source, 0, 2).unwrap(), "é");
        assert_eq!(callee_name(source, 0, 8).unwrap(), "é().run");
        for (start, end) in [(1, 8), (0, 1), (8, 0), (0, source.len() + 1)] {
            assert!(matches!(
                callee_name(source, start, end),
                Err(ItemError::Invalid("callee span"))
            ));
        }
    }

    #[test]
    fn an_oversized_callee_keeps_only_its_member() {
        let receiver = "x".repeat(MAX_CALL_NAME_BYTES);
        let source = format!("function f() {{ {receiver}.run(); }}\n");
        let result = TypeScriptExtractor
            .extract_artifact("long.ts", &source)
            .result;
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let calls = result
            .unresolved_refs
            .iter()
            .filter(|reference| reference.reference_kind == crate::types::EdgeKind::Calls)
            .map(|reference| reference.reference_name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(calls, ["….run"]);
    }

    #[test]
    fn every_link_of_a_call_chain_keeps_its_own_callee() {
        let result = TypeScriptExtractor
            .extract_artifact("chain.ts", "function f() { é().b().c(); }\n")
            .result;
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let mut names = result
            .unresolved_refs
            .iter()
            .filter(|reference| reference.reference_kind == crate::types::EdgeKind::Calls)
            .map(|reference| reference.reference_name.as_str())
            .collect::<Vec<_>>();
        names.sort_unstable();
        assert_eq!(names, ["é", "é().b", "é().b().c"]);
    }

    #[test]
    fn a_malformed_comment_is_a_typed_failure() {
        assert_eq!(
            graph_fault(29).map(|error| error.to_string()),
            Some("Invalid Blood item event: malformed comment".to_owned())
        );
    }

    #[cfg(feature = "lang-clojure")]
    #[test]
    fn closing_a_nested_namespace_restores_the_enclosing_path() {
        let source = "(ns a (ns b (defn f [] 1)) (defn g [] 2))\n(defn h [] 3)\n";
        let result = super::ClojureExtractor
            .extract_artifact("x.clj", source)
            .result;
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let names = result
            .nodes
            .iter()
            .map(|node| node.qualified_name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            names,
            [
                "x.clj",
                "x.clj::a",
                "x.clj::b",
                "x.clj::a::b::f",
                "x.clj::a::g",
                "x.clj::h"
            ]
        );
    }
}
