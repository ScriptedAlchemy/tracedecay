use std::collections::HashMap;
use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::Instant;

use thiserror::Error;
use tracedecay_domain::{SourceSpan, bounded_call_name, generate_node_id, generate_node_id_at};
use tree_sitter::ffi::{TSNode, TSTree, TSTreeCursor};
use tree_sitter::{Node as TsNode, Range, Tree, TreeCursor};

use crate::common::ExtractionState;
use crate::complexity::{ComplexityError, TRAVERSAL_BUDGET, decode_metrics};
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
    Edge, EdgeKind, Node, NodeKind, UnmodeledImportShapeV1, UnresolvedRef, Visibility,
};
use crate::{
    ExtractedTypeScriptTypeRowV1, LanguageExtractor, TypeScriptReceiverV1, TypeScriptTypeRowV1,
};

const IT_FUNCTION: u32 = 1;
const IT_STRUCT: u32 = 2;
const IT_FIELD: u32 = 3;
const IT_CONST: u32 = 4;
const IT_STATIC: u32 = 5;
const IT_ALIAS: u32 = 6;
const IT_CALL: u32 = 8;
const IT_CLASS: u32 = 9;
const IT_MODULE: u32 = 10;
const IT_USE: u32 = 11;
const IT_MACRO: u32 = 12;
const IT_METHOD: u32 = 13;
const IT_ENUM: u32 = 14;
const IT_VARIANT: u32 = 15;
const IT_INTERFACE: u32 = 16;
const IT_EXTENDS: u32 = 17;
const IT_CONSTRUCTOR: u32 = 19;
const IT_LIBRARY: u32 = 20;
const IT_EXTENSION: u32 = 21;
const IT_MIXIN: u32 = 22;
const IT_TRAIT: u32 = 23;
const IT_IMPL: u32 = 24;
const IT_INCLUDE_DECL: u32 = 25;
const IT_PREPROCESSOR_DEF: u32 = 26;
const IT_PROPERTY: u32 = 27;
const IT_TYPEDEF: u32 = 28;
const IT_USES: u32 = 29;
const IT_IMPLEMENTS: u32 = 30;
const IT_ANNOTATION: u32 = 31;
const IT_ABSTRACT_METHOD: u32 = 33;
const IT_CASE_CLASS: u32 = 34;
const IT_COMPANION_OBJECT: u32 = 35;
const IT_DATA_CLASS: u32 = 36;
const IT_GENERIC_PARAM: u32 = 37;
const IT_INNER_CLASS: u32 = 38;
const IT_KOTLIN_OBJECT: u32 = 39;
const IT_KOTLIN_PACKAGE: u32 = 40;
const IT_PASCAL_PROGRAM: u32 = 41;
const IT_PASCAL_RECORD: u32 = 42;
const IT_PASCAL_UNIT: u32 = 43;
const IT_PROCEDURE: u32 = 44;
const IT_SCALA_OBJECT: u32 = 45;
const IT_SCALA_PACKAGE: u32 = 46;
const IT_SEALED_CLASS: u32 = 47;
const IT_VAL_FIELD: u32 = 48;
const IT_VAR_FIELD: u32 = 49;
const IT_RECEIVES: u32 = 50;

const IT_UNION: u32 = 51;
const IT_CSHARP_PROPERTY: u32 = 52;
const IT_NAMESPACE: u32 = 53;
const IT_RECORD: u32 = 54;
const IT_DELEGATE: u32 = 55;
const IT_EVENT: u32 = 56;
const IT_PACKAGE: u32 = 57;
const IT_INIT_BLOCK: u32 = 58;
const IT_ANNOTATION_TYPE: u32 = 59;
const IT_IMPORT_NAMED: u32 = 62;
const IT_IMPORT_GLOB: u32 = 63;
const IT_IMPORT_SIDE_EFFECT: u32 = 64;
const IT_ARITY: u32 = 65;
const IT_TEMPLATE: u32 = 67;
const IT_SCRIPT: u32 = 68;
const IT_IMPORT_NAMESPACE: u32 = 69;
const IT_DECORATOR: u32 = 70;
const IT_PROTO_MESSAGE: u32 = 76;
const IT_PROTO_SERVICE: u32 = 77;
const IT_PROTO_RPC: u32 = 78;
const IT_MESSAGE_FACT: u32 = 79;
const IT_SERVICE_FACT: u32 = 80;
const IT_FIELD_FACT: u32 = 81;
const IT_RPC_FACT: u32 = 82;
const IT_SQL_CHANGE: u32 = 83;
const IT_SCHEMA_ISSUE: u32 = 84;
const SC_PARSE: u32 = 1;
const SC_DYNAMIC: u32 = 2;
const SC_UNSUPPORTED: u32 = 3;
const IT_GO_PACKAGE: u32 = 85;
const IT_STRUCT_METHOD: u32 = 87;
const IT_STRUCT_TAG: u32 = 88;
const IT_INTERFACE_TYPE: u32 = 89;
const IT_GO_FIELD: u32 = 90;
const IT_GO_NAMED: u32 = 91;
const IT_GO_EMPTY: u32 = 92;
const IT_GO_GENERIC: u32 = 93;
const IT_GO_RECEIVER: u32 = 94;
const IT_GO_METHOD: u32 = 95;
const IT_GO_PROMOTES: u32 = 96;
const IT_GO_EMBEDS: u32 = 97;
const IT_TYPE_OF: u32 = 99;
const IT_RETURNS: u32 = 100;
const IT_DERIVES: u32 = 101;
const IT_MACRO_INVOCATION: u32 = 104;
const IT_RS_INCOMPLETE: u32 = 105;
const IT_ARROW_FUNCTION: u32 = 107;
const IT_EXPORT: u32 = 108;
const IT_TS_INSTANCE: u32 = 109;
const IT_TS_RETURN: u32 = 110;
const IT_TS_NAMED: u32 = 111;
const IT_TS_FACTORY: u32 = 112;
const IT_TS_MODULE: u32 = 113;
const IT_VALUE: u32 = 2097152;
const IT_VARIADIC: u32 = 4194304;
const IT_CONTAINS: u32 = 115;
const IT_ANNOTATES: u32 = 116;
const IT_FILE_ROOT: u32 = 117;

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
    #[error(transparent)]
    Complexity(#[from] ComplexityError),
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

fn node_kind(kind: u32) -> Result<NodeKind, ItemError> {
    Ok(match kind {
        IT_FILE_ROOT => NodeKind::File,
        IT_ANNOTATION => NodeKind::AnnotationUsage,
        IT_DECORATOR => NodeKind::Decorator,
        IT_ARROW_FUNCTION => NodeKind::ArrowFunction,
        IT_EXPORT => NodeKind::Export,
        IT_MACRO_INVOCATION => NodeKind::MacroInvocation,
        IT_PROTO_MESSAGE => NodeKind::ProtoMessage,
        IT_PROTO_SERVICE => NodeKind::ProtoService,
        IT_PROTO_RPC => NodeKind::ProtoRpc,
        IT_GO_PACKAGE => NodeKind::GoPackage,
        IT_STRUCT_METHOD => NodeKind::StructMethod,
        IT_STRUCT_TAG => NodeKind::StructTag,
        IT_INTERFACE_TYPE => NodeKind::InterfaceType,
        IT_FUNCTION => NodeKind::Function,
        IT_STRUCT => NodeKind::Struct,
        IT_FIELD => NodeKind::Field,
        IT_CONST => NodeKind::Const,
        IT_STATIC => NodeKind::Static,
        IT_ALIAS => NodeKind::TypeAlias,
        IT_CLASS => NodeKind::Class,
        IT_MODULE | IT_SCRIPT => NodeKind::Module,
        IT_TEMPLATE => NodeKind::Template,
        IT_USE => NodeKind::Use,
        IT_MACRO => NodeKind::Macro,
        IT_METHOD => NodeKind::Method,
        IT_ENUM => NodeKind::Enum,
        IT_VARIANT => NodeKind::EnumVariant,
        IT_INTERFACE => NodeKind::Interface,
        IT_CONSTRUCTOR => NodeKind::Constructor,
        IT_LIBRARY => NodeKind::Library,
        IT_EXTENSION => NodeKind::Extension,
        IT_MIXIN => NodeKind::Mixin,
        IT_TRAIT => NodeKind::Trait,
        IT_IMPL => NodeKind::Impl,
        IT_INCLUDE_DECL => NodeKind::Include,
        IT_PREPROCESSOR_DEF => NodeKind::PreprocessorDef,
        IT_PROPERTY => NodeKind::Property,
        IT_TYPEDEF => NodeKind::Typedef,
        IT_ABSTRACT_METHOD => NodeKind::AbstractMethod,
        IT_CASE_CLASS => NodeKind::CaseClass,
        IT_COMPANION_OBJECT => NodeKind::CompanionObject,
        IT_DATA_CLASS => NodeKind::DataClass,
        IT_GENERIC_PARAM => NodeKind::GenericParam,
        IT_INNER_CLASS => NodeKind::InnerClass,
        IT_KOTLIN_OBJECT => NodeKind::KotlinObject,
        IT_KOTLIN_PACKAGE => NodeKind::KotlinPackage,
        IT_PASCAL_PROGRAM => NodeKind::PascalProgram,
        IT_PASCAL_RECORD => NodeKind::PascalRecord,
        IT_PASCAL_UNIT => NodeKind::PascalUnit,
        IT_PROCEDURE => NodeKind::Procedure,
        IT_SCALA_OBJECT => NodeKind::ScalaObject,
        IT_SCALA_PACKAGE => NodeKind::ScalaPackage,
        IT_SEALED_CLASS => NodeKind::SealedClass,
        IT_VAL_FIELD => NodeKind::ValField,
        IT_VAR_FIELD => NodeKind::VarField,
        IT_UNION => NodeKind::Union,
        IT_CSHARP_PROPERTY => NodeKind::CSharpProperty,
        IT_NAMESPACE => NodeKind::Namespace,
        IT_RECORD => NodeKind::Record,
        IT_DELEGATE => NodeKind::Delegate,
        IT_EVENT => NodeKind::Event,
        IT_PACKAGE => NodeKind::Package,
        IT_INIT_BLOCK => NodeKind::InitBlock,
        IT_ANNOTATION_TYPE => NodeKind::Annotation,
        _ => return Err(ItemError::Invalid("declaration kind")),
    })
}

fn edge_kind(kind: u32) -> Result<EdgeKind, ItemError> {
    Ok(match kind {
        IT_CONTAINS => EdgeKind::Contains,
        IT_ANNOTATES => EdgeKind::Annotates,
        IT_CALL => EdgeKind::Calls,
        IT_USES => EdgeKind::Uses,
        IT_EXTENDS => EdgeKind::Extends,
        IT_IMPLEMENTS => EdgeKind::Implements,
        IT_RECEIVES => EdgeKind::Receives,
        IT_TYPE_OF => EdgeKind::TypeOf,
        IT_RETURNS => EdgeKind::Returns,
        IT_DERIVES => EdgeKind::DerivesMacro,
        _ => return Err(ItemError::Invalid("relation kind")),
    })
}

#[derive(Default)]
struct Evidence {
    imports: Vec<ExtractedImportEvidenceV1>,
    arities: Vec<ExtractedCallableArityV1>,
    typescript_types: Vec<ExtractedTypeScriptTypeRowV1>,
    go_method_sets: Vec<ExtractedGoMethodSetRowV1>,
    schema: Option<ExtractedSchemaEvidenceV1>,
}

impl Evidence {
    fn for_document(dialect: u32, file_path: &str) -> Self {
        let language = match dialect {
            43 => SchemaEvidenceLanguageV1::Protobuf,
            44 => SchemaEvidenceLanguageV1::Sql,
            _ => return Self::default(),
        };
        Self {
            schema: Some(ExtractedSchemaEvidenceV1 {
                logical_path: file_path.to_owned(),
                language,
                status: SchemaEvidenceStatusV1::Complete,
                issues: Vec::new(),
                facts: Vec::new(),
            }),
            ..Self::default()
        }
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
            .schema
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
    evidence: &'a mut Evidence,
    state: &'a mut ExtractionState,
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
            generate_node_id(&self.state.file_path, kind, name, line)
        } else {
            generate_node_id_at(&self.state.file_path, kind, name, line, column)
        }
    }

    fn owner(&self, ordinal: u32) -> Result<String, ItemError> {
        self.state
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
        let Some((
            &[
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
            ],
            metrics,
        )) = row.split_first_chunk::<13>()
        else {
            return Err(ItemError::Invalid("node row"));
        };
        let [counters @ .., status]: [u32; 8] = if metrics.is_empty() {
            [0, 0, 0, 0, 0, 0, 0, 1]
        } else {
            metrics
                .try_into()
                .map_err(|_| ItemError::Invalid("metrics slice"))?
        };
        let metrics = decode_metrics(counters, status)?;
        let identity = if by_signature == 1 { signature } else { name };
        let node = Node {
            id: self.node_id(&kind, identity, id_line, id_column),
            kind,
            name: name.to_owned(),
            qualified_name: qualified.to_owned(),
            file_path: self.state.file_path.clone(),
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
            branches: metrics.branches,
            loops: metrics.loops,
            returns: metrics.returns,
            max_nesting: metrics.max_nesting,
            unsafe_blocks: metrics.unsafe_blocks,
            unchecked_calls: metrics.unchecked_calls,
            assertions: metrics.assertions,
            complexity_analysis: metrics.analysis,
            updated_at: self.state.timestamp,
            parent_id: match parent {
                ABSENT => None,
                ordinal => Some(self.owner(ordinal)?),
            },
        };
        self.state.nodes.push(node);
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
        self.state.edges.push(edge);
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
                2 => {
                    let callee = self
                        .source
                        .get(start as usize..end as usize)
                        .ok_or(ItemError::Invalid("callee span"))?;
                    bounded_call_name(callee).into_owned()
                }
                _ => return Err(ItemError::Invalid("reference spelling")),
            },
            reference_kind: edge_kind(kind)?,
            line,
            column,
            file_path: self.state.file_path.clone(),
            unmodeled_import: match glob {
                0 => None,
                1 => Some(UnmodeledImportShapeV1::BlockGlob),
                2 => Some(UnmodeledImportShapeV1::InlineModuleGlob),
                _ => return Err(ItemError::Invalid("glob scope")),
            },
            argument_count: (counted == 1).then_some(arguments),
        };
        self.state.unresolved_refs.push(reference);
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
                self.evidence.schema_event(kind, flags, detail, span, texts)
            }
            IT_TS_INSTANCE..=IT_TS_MODULE => {
                let node_id = self.owner(owner)?;
                let row = typescript_row(kind, flags, span, name, signature)?;
                self.evidence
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
                self.evidence
                    .go_method_sets
                    .push(ExtractedGoMethodSetRowV1 { node_id, row });
                Ok(())
            }
            IT_ARITY => {
                let node_id = self.owner(owner)?;
                self.evidence.arities.push(ExtractedCallableArityV1 {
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
            &self.state.file_path,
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
                self.evidence.imports.push(row);
            }
            Err(error) => self.state.errors.push(error),
        }
        Ok(())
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
                sink.state.errors.push(error.to_string());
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
                if kind != IT_RS_INCOMPLETE || sink.state.errors.is_empty() {
                    sink.state.errors.push(texts[0].to_owned());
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
    let (artifact, reset, metrics) = walk_items(file_path, source, tree, scope, dialect);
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
) -> (ExtractionArtifactV1, bool, ParsedTraversalMetrics) {
    let start = Instant::now();
    let mut state = ExtractionState::new(file_path, source, tree);
    let mut evidence = Evidence::for_document(dialect, file_path);
    let mut sink = Sink {
        source,
        evidence: &mut evidence,
        state: &mut state,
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
                    TRAVERSAL_BUDGET as u64,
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
    let failure = match (status, trap, sink.failure.take()) {
        (_, 0, Some(error)) => Some(error),
        (1 | 3, 0, None) if counts[3] == 0 => None,
        (_, 0, None) => graph_fault(counts[3]).or(Some(ItemError::Walk { status, trap })),
        _ => Some(ItemError::Walk { status, trap }),
    };
    if let Some(error) = failure {
        evidence = Evidence::default();
        state.nodes.clear();
        state.edges.clear();
        state.unresolved_refs.clear();
        state.errors.push(error.to_string());
    }
    let mut artifact =
        ExtractionArtifactV1::with_imports(state.into_result(start), evidence.imports);
    artifact.callable_arities = evidence.arities;
    artifact.typescript_types = evidence.typescript_types;
    artifact.go_method_sets = evidence.go_method_sets;
    artifact.schema_evidence = evidence.schema.map(|mut schema| {
        if !schema.issues.is_empty() {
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
        schema
    });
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
mod tests {
    use std::collections::HashMap;

    use tracedecay_domain::{ELIDED_CALL_TEXT, MAX_CALL_NAME_BYTES};

    use super::{ABSENT, Evidence, IT_CALL, Sink, graph_fault};
    use crate::common::ExtractionState;
    use crate::{LanguageExtractor, TypeScriptExtractor};

    /// The names one reference row per callee span produces, or the first refusal.
    fn callee_names(source: &str, spans: &[(usize, usize)]) -> Result<Vec<String>, String> {
        let tree = TypeScriptExtractor::parse_source(source, "ts").expect("parse");
        let mut state = ExtractionState::new("calls.ts", source, &tree);
        let mut evidence = Evidence::default();
        let mut sink = Sink {
            source,
            evidence: &mut evidence,
            state: &mut state,
            tree: tree.root_node().into_raw().tree,
            embedded: HashMap::new(),
            dialect: 47,
            failure: None,
        };
        for &(start, end) in spans {
            let row = [0, 0, 0, 0, 0, 2, start as u32, end as u32, 0, 0, 0, ABSENT];
            sink.reference(IT_CALL, &row, "", "")
                .map_err(|error| error.to_string())?;
        }
        Ok(state
            .unresolved_refs
            .into_iter()
            .map(|reference| reference.reference_name)
            .collect())
    }

    #[test]
    fn a_callee_is_read_from_its_source_span() {
        let source = "é().run();";
        assert_eq!(
            callee_names(source, &[(0, 2), (0, 8)]),
            Ok(vec!["é".to_owned(), "é().run".to_owned()])
        );
        for span in [(1, 8), (0, 1), (8, 0), (0, source.len() + 1)] {
            assert_eq!(
                callee_names(source, &[span]),
                Err("Invalid Blood item event: callee span".to_owned()),
                "{span:?}"
            );
        }
    }

    #[test]
    fn an_oversized_callee_keeps_only_its_member() {
        let source = format!("{}.run();", "x".repeat(MAX_CALL_NAME_BYTES));
        let end = source.len() - "();".len();
        assert_eq!(
            callee_names(&source, &[(0, end)]),
            Ok(vec![format!("{ELIDED_CALL_TEXT}.run")])
        );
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
