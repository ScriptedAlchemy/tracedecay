use std::borrow::Cow;
use std::collections::HashMap;
use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::time::Instant;

use thiserror::Error;
use tracedecay_domain::{SourceSpan, bounded_call_name, generate_node_id};
use tree_sitter::ffi::{TSNode, TSTree, TSTreeCursor};
use tree_sitter::{Node as TsNode, Range, Tree, TreeCursor};

use crate::common::{
    ExtractionState, clean_c_comment, docstring_from_preceding_comments, local_node_id,
};
use crate::complexity::{ComplexityError, ComplexityMetrics, TRAVERSAL_BUDGET, decode_metrics};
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
use crate::types::{Edge, EdgeKind, NodeKind, UnmodeledImportShapeV1, Visibility};
use crate::{
    ExtractedTypeScriptTypeRowV1, LanguageExtractor, TypeScriptReceiverV1, TypeScriptTypeRowV1,
};

const IT_FUNCTION: u32 = 1;
const IT_STRUCT: u32 = 2;
const IT_FIELD: u32 = 3;
const IT_CONST: u32 = 4;
const IT_STATIC: u32 = 5;
const IT_ALIAS: u32 = 6;
const IT_INCLUDE: u32 = 7;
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
const IT_CLOSE: u32 = 18;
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
const IT_OPEN: u32 = 32;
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
const IT_ATTRIBUTE: u32 = 60;
const IT_LOOSE_ATTRIBUTE: u32 = 61;
const IT_IMPORT_NAMED: u32 = 62;
const IT_IMPORT_GLOB: u32 = 63;
const IT_IMPORT_SIDE_EFFECT: u32 = 64;
const IT_ARITY: u32 = 65;
const IT_COUNTED_CALL: u32 = 66;
const IT_TEMPLATE: u32 = 67;
const IT_SCRIPT: u32 = 68;
const IT_IMPORT_NAMESPACE: u32 = 69;
const IT_DECORATOR: u32 = 70;
const IT_LOOSE_DECORATOR: u32 = 71;
const IT_FILE_USE: u32 = 72;
const IT_STAGE_USE: u32 = 73;
const IT_EXTERNAL_USE: u32 = 74;
const IT_OPEN_MODULE: u32 = 75;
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
const IT_GO_MANIFEST: u32 = 86;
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
const IT_GO_TYPE_LIMIT: u32 = 98;
const IT_TYPE_OF: u32 = 99;
const IT_RETURNS: u32 = 100;
const IT_DERIVES: u32 = 101;
const IT_RS_USE: u32 = 102;
const IT_RS_ANNOTATION: u32 = 103;
const IT_MACRO_INVOCATION: u32 = 104;
const IT_RS_INCOMPLETE: u32 = 105;
const IT_RS_DISCARD: u32 = 106;
const IT_ARROW_FUNCTION: u32 = 107;
const IT_EXPORT: u32 = 108;
const IT_TS_INSTANCE: u32 = 109;
const IT_TS_RETURN: u32 = 110;
const IT_TS_NAMED: u32 = 111;
const IT_TS_FACTORY: u32 = 112;
const IT_TS_MODULE: u32 = 113;
const IT_TS_LITERAL_ERROR: u32 = 114;
const IT_RS_ATTRS: u32 = 33554432;
const IT_BLOCK_GLOB: u32 = 67108864;
const IT_MODULE_GLOB: u32 = 134217728;
const IT_PARENT_ID: u32 = 8388608;
const IT_END_LINE: u32 = 16777216;
const IT_VALUE: u32 = 2097152;
const IT_VARIADIC: u32 = 4194304;

const IT_PRIVATE: u32 = 1;
const IT_SCOPE: u32 = 2;
const IT_SIGNATURE: u32 = 4;
const IT_COMMENT: u32 = 8;
const IT_RAW: u32 = 16;
const IT_FILE: u32 = 32;
const IT_ZERO_COLUMNS: u32 = 64;
const IT_SELF_PARENT: u32 = 128;
const IT_OWNER_NAME: u32 = 256;
const IT_PARENT: u32 = 512;
const IT_DOC: u32 = 1024;
const IT_ASYNC: u32 = 2048;
const IT_OWNER_LINE: u32 = 4096;
const IT_END_BODY: u32 = 8192;
const IT_OUTER_NAME: u32 = 16384;
const IT_PARENT_COMMENT: u32 = 32768;
const IT_OUTER_SCOPE: u32 = 65536;
const IT_PUB_CRATE: u32 = 131072;
const IT_PUB_SUPER: u32 = 262144;
const IT_AUX: u32 = 524288;
const IT_ANNOTATED: u32 = 1048576;

unsafe extern "C" {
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
        parse: unsafe extern "C" fn(*mut c_void, *const TSNode, usize, *mut TSNode, usize) -> u32,
        emit: unsafe extern "C" fn(
            *mut c_void,
            u32,
            u32,
            u32,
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
            *const u32,
            usize,
        ) -> u32,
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

fn declaration_kind(kind: u32) -> Result<NodeKind, ItemError> {
    Ok(match kind {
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
        site: TsNode<'_>,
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
        let span = SourceSpan {
            start_byte: site.start_byte() as u64,
            end_byte: site.end_byte() as u64,
        };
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

struct Sink<'a, 's> {
    source: &'s str,
    evidence: &'a mut Evidence,
    state: &'a mut ExtractionState<'s>,
    tree: *const TSTree,
    embedded: HashMap<*const TSTree, Tree>,
    dialect: u32,
    latest: Option<usize>,
    failure: Option<ItemError>,
}

impl Sink<'_, '_> {
    fn owns(&self, site: &TSNode) -> bool {
        !site.id.is_null() && (site.tree == self.tree || self.embedded.contains_key(&site.tree))
    }

    fn record(
        &mut self,
        kind: u32,
        flags: u32,
        (site, span, detail): (TsNode<'_>, Option<TsNode<'_>>, u32),
        [name, signature, doc, suffix]: [&str; 4],
        metrics: Option<ComplexityMetrics>,
    ) -> Result<(), ItemError> {
        if (IT_MESSAGE_FACT..=IT_SCHEMA_ISSUE).contains(&kind) {
            return self.evidence.schema_event(
                kind,
                flags,
                detail,
                site,
                [name, signature, doc, suffix],
            );
        }
        let state = &mut *self.state;
        let latest = self.latest.and_then(|index| state.nodes.get(index));
        if kind == IT_TS_LITERAL_ERROR {
            let start = site.start_position();
            state.errors.push(format!(
                "TypeScript import literal at {}:{}: {name}",
                start.row + 1,
                start.column + 1
            ));
            return Ok(());
        }
        if (IT_TS_INSTANCE..=IT_TS_MODULE).contains(&kind) {
            let owner = latest.ok_or(ItemError::Invalid("missing TypeScript call owner"))?;
            let row = match kind {
                IT_TS_INSTANCE if flags == 0 => TypeScriptTypeRowV1::InstanceMethod,
                IT_TS_RETURN if flags <= 1 => TypeScriptTypeRowV1::CallableReturn {
                    name: name.to_owned(),
                    promise: flags == 1,
                },
                _ => {
                    let receiver = match kind {
                        IT_TS_NAMED if flags <= 1 => TypeScriptReceiverV1::Named {
                            name: name.to_owned(),
                            constructor: flags == 1,
                        },
                        IT_TS_FACTORY if flags == 0 => TypeScriptReceiverV1::AwaitedFactory {
                            name: name.to_owned(),
                        },
                        IT_TS_MODULE if flags == 0 => TypeScriptReceiverV1::ModuleExport {
                            module_specifier: name.to_owned(),
                            imported_name: signature.to_owned(),
                        },
                        _ => return Err(ItemError::Invalid("TypeScript receiver")),
                    };
                    TypeScriptTypeRowV1::ReceiverCall {
                        span: SourceSpan {
                            start_byte: site.start_byte() as u64,
                            end_byte: site.end_byte() as u64,
                        },
                        receiver,
                    }
                }
            };
            self.evidence
                .typescript_types
                .push(ExtractedTypeScriptTypeRowV1 {
                    node_id: owner.id.clone(),
                    row,
                });
            return Ok(());
        }
        if kind == IT_RS_INCOMPLETE {
            if state.errors.is_empty() {
                state.errors.push("incomplete Rust call target".to_owned());
            }
            return Ok(());
        }
        if kind == IT_RS_USE {
            let declaration = span.ok_or(ItemError::Invalid("missing module declaration"))?;
            let id = local_node_id(
                &state.file_path,
                self.source.as_bytes(),
                &NodeKind::Module,
                signature,
                declaration,
            );
            state.push_reference(&id, name, EdgeKind::Uses, site);
            return Ok(());
        }
        if kind == IT_GO_MANIFEST {
            let mut node = state.declaration(NodeKind::Module, name, site);
            node.id = generate_node_id(&state.file_path, &node.kind, name, flags);
            node.start_line = flags;
            node.attrs_start_line = flags;
            node.end_line = flags;
            node.start_column = 0;
            node.end_column = detail;
            node.signature = Some(signature.to_owned());
            state.push_declaration(node);
            return Ok(());
        }
        if matches!(
            kind,
            IT_GO_FIELD | IT_GO_EMPTY | IT_GO_NAMED | IT_GO_GENERIC
        ) {
            let row = match kind {
                IT_GO_FIELD => GoMethodSetRowV1::Field {
                    name: name.to_owned(),
                },
                IT_GO_EMPTY => GoMethodSetRowV1::EmptyInterface,
                IT_GO_NAMED => GoMethodSetRowV1::NamedType,
                IT_GO_GENERIC => GoMethodSetRowV1::GenericInterface,
                _ => return Err(ItemError::Invalid("Go type row")),
            };
            self.evidence
                .go_method_sets
                .push(ExtractedGoMethodSetRowV1 {
                    node_id: state
                        .parent_node_id()
                        .ok_or(ItemError::Invalid("missing Go declaration"))?
                        .to_owned(),
                    row,
                });
            return Ok(());
        }
        if matches!(
            kind,
            IT_IMPORT_NAMED | IT_IMPORT_GLOB | IT_IMPORT_SIDE_EFFECT | IT_IMPORT_NAMESPACE
        ) {
            let (language, namespace) = match (self.dialect, kind, flags) {
                (47 | 48, IT_IMPORT_SIDE_EFFECT, 0) => {
                    ("typescript", ImportNamespaceV1::SideEffect)
                }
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
                (27, IT_IMPORT_NAMED | IT_IMPORT_GLOB, IT_VALUE) => {
                    ("java", ImportNamespaceV1::Value)
                }
                (45, IT_IMPORT_NAMESPACE | IT_IMPORT_GLOB | IT_IMPORT_SIDE_EFFECT, IT_VALUE) => {
                    ("go", ImportNamespaceV1::Value)
                }
                (28, IT_IMPORT_SIDE_EFFECT, 0) => ("ruby", ImportNamespaceV1::SideEffect),
                (34, IT_IMPORT_NAMESPACE | IT_IMPORT_NAMED | IT_IMPORT_GLOB, IT_VALUE) => {
                    ("python", ImportNamespaceV1::Value)
                }
                _ => return Err(ItemError::Invalid("import language or namespace")),
            };
            let (module, imported, local) = (name, signature, doc);
            let binding = match kind {
                IT_IMPORT_NAMED => ImportBindingV1::Named { imported, local },
                IT_IMPORT_NAMESPACE => ImportBindingV1::Namespace { local },
                IT_IMPORT_GLOB => ImportBindingV1::Glob,
                IT_IMPORT_SIDE_EFFECT => ImportBindingV1::SideEffect,
                _ => return Err(ItemError::Invalid("import binding")),
            };
            match ExtractedImportEvidenceV1::private_binding(
                &state.file_path,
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
                            5 if !suffix.is_empty() => {
                                Some(ImportReexportScopeV1::Module(suffix.to_owned()))
                            }
                            _ => return Err(ItemError::Invalid("Rust import visibility")),
                        };
                    }
                    self.evidence.imports.push(row);
                }
                Err(error) => state.errors.push(error),
            }
            return Ok(());
        }
        if kind == IT_OPEN_MODULE {
            // A recovered brace can open a module after its parent has closed.
            // Use the declaration's original path even across intervening items.
            let module = state
                .nodes
                .iter()
                .rfind(|node| node.kind == NodeKind::Module)
                .filter(|node| {
                    node.name == name
                        && node.start_line == site.start_position().row as u32
                        && node.start_column == site.start_position().column as u32
                })
                .ok_or(ItemError::Invalid("missing module declaration"))?;
            let relative = module
                .qualified_name
                .strip_prefix(&state.qualified_prefix())
                .and_then(|path| path.strip_prefix("::"))
                .ok_or(ItemError::Invalid("module outside its enclosing scope"))?;
            state
                .node_stack
                .push((relative.to_owned(), module.id.clone()));
            return Ok(());
        }
        if matches!(kind, IT_FILE_USE | IT_STAGE_USE | IT_EXTERNAL_USE) {
            let source = state
                .parent_node_id()
                .ok_or(ItemError::Invalid("use without scope"))?
                .to_owned();
            let target = match (kind, span) {
                (IT_FILE_USE, None) => generate_node_id(name, &NodeKind::File, name, 0),
                (IT_STAGE_USE, Some(stage)) => local_node_id(
                    &state.file_path,
                    state.source,
                    &NodeKind::Module,
                    name,
                    stage,
                ),
                (IT_EXTERNAL_USE, None) => {
                    let mut usage = state.declaration(NodeKind::Use, name, site);
                    usage.signature = Some(signature.to_owned());
                    let id = usage.id.clone();
                    state.nodes.push(usage);
                    id
                }
                _ => return Err(ItemError::Invalid("use target")),
            };
            state.edges.push(Edge {
                source,
                target,
                kind: EdgeKind::Uses,
                line: Some(site.start_position().row as u32),
            });
            return Ok(());
        }
        if kind == IT_ARITY {
            let owner = latest.ok_or(ItemError::Invalid("arity without a declaration"))?;
            if !matches!(
                owner.kind,
                NodeKind::Function
                    | NodeKind::Struct
                    | NodeKind::Method
                    | NodeKind::AbstractMethod
                    | NodeKind::Constructor
            ) || !matches!(flags, 0 | IT_VARIADIC)
            {
                return Err(ItemError::Invalid("callable arity"));
            }
            self.evidence.arities.push(ExtractedCallableArityV1 {
                node_id: owner.id.clone(),
                arity: CallableArityV1 {
                    parameters: detail,
                    variadic: flags == IT_VARIADIC,
                },
            });
            return Ok(());
        }
        if kind == IT_OPEN {
            let owner = latest.ok_or(ItemError::Invalid("scope without a declaration"))?;
            let scope = if name.is_empty() { &owner.name } else { name };
            state.node_stack.push((scope.to_owned(), owner.id.clone()));
            return Ok(());
        }
        if kind == IT_ANNOTATION {
            let target = latest.ok_or(ItemError::Invalid("annotation without a declaration"))?;
            let id = target.id.clone();
            state.push_annotation(name.to_owned(), signature.to_owned(), site, &id);
            return Ok(());
        }
        if matches!(
            kind,
            IT_ATTRIBUTE
                | IT_LOOSE_ATTRIBUTE
                | IT_DECORATOR
                | IT_LOOSE_DECORATOR
                | IT_RS_ANNOTATION
        ) {
            let decorator = matches!(kind, IT_DECORATOR | IT_LOOSE_DECORATOR);
            let usage_kind = if decorator {
                NodeKind::Decorator
            } else {
                NodeKind::AnnotationUsage
            };
            let mut usage = state.declaration(usage_kind, name, site);
            if decorator {
                usage.visibility = Visibility::Private;
            }
            usage.qualified_name = format!("{}::@{name}", state.qualified_prefix());
            usage.signature = Some(signature.to_owned());
            let target = if kind == IT_LOOSE_DECORATOR {
                None
            } else if matches!(kind, IT_ATTRIBUTE | IT_DECORATOR | IT_RS_ANNOTATION) {
                Some(
                    latest
                        .ok_or(ItemError::Invalid("attribute without a declaration"))?
                        .id
                        .clone(),
                )
            } else {
                usage.visibility = Visibility::Private;
                state.push_reference(&usage.id, name, EdgeKind::Annotates, site);
                match (span, detail) {
                    (None, 0) => None,
                    (Some(target), tag) => Some(local_node_id(
                        &state.file_path,
                        state.source,
                        &declaration_kind(tag)?,
                        suffix,
                        target,
                    )),
                    _ => return Err(ItemError::Invalid("attribute target")),
                }
            };
            if kind == IT_RS_ANNOTATION {
                usage.visibility = Visibility::Private;
                usage.attrs_start_line = detail;
                state.push_reference(&usage.id, name, EdgeKind::Annotates, site);
            }
            if let Some(target) = target {
                state.edges.push(Edge {
                    source: usage.id.clone(),
                    target,
                    kind: EdgeKind::Annotates,
                    line: Some(usage.start_line),
                });
            }
            if kind == IT_ATTRIBUTE {
                state.push_declaration(usage);
            } else {
                state.nodes.push(usage);
            }
            return Ok(());
        }
        if kind == IT_CLOSE {
            if state.node_stack.len() <= 1 {
                return Err(ItemError::Invalid("cannot close the file scope"));
            }
            state.node_stack.pop();
            return Ok(());
        }
        if matches!(
            kind,
            IT_CALL
                | IT_COUNTED_CALL
                | IT_INCLUDE
                | IT_EXTENDS
                | IT_USES
                | IT_IMPLEMENTS
                | IT_RECEIVES
                | IT_TYPE_OF
                | IT_RETURNS
                | IT_DERIVES
        ) {
            if flags
                & !(IT_RAW
                    | IT_PARENT
                    | IT_ZERO_COLUMNS
                    | IT_OWNER_LINE
                    | IT_BLOCK_GLOB
                    | IT_MODULE_GLOB)
                != 0
            {
                return Err(ItemError::Invalid("reference flags"));
            }
            let owner = if kind == IT_INCLUDE || flags & IT_PARENT != 0 {
                state.parent_node_id()
            } else {
                latest.map(|n| n.id.as_str())
            }
            .ok_or(ItemError::Invalid("reference without an owner"))?
            .to_owned();
            let edge = match kind {
                IT_INCLUDE | IT_USES => EdgeKind::Uses,
                IT_TYPE_OF => EdgeKind::TypeOf,
                IT_RETURNS => EdgeKind::Returns,
                IT_DERIVES => EdgeKind::DerivesMacro,
                IT_RECEIVES => EdgeKind::Receives,
                IT_IMPLEMENTS => EdgeKind::Implements,
                IT_EXTENDS => EdgeKind::Extends,
                _ => EdgeKind::Calls,
            };
            let name = if kind == IT_CALL && flags & IT_RAW == 0 {
                let spelling = match span {
                    Some(callee) => self
                        .source
                        .get(callee.byte_range())
                        .ok_or(ItemError::Invalid("callee span"))?,
                    None => name,
                };
                bounded_call_name(spelling)
            } else {
                Cow::Borrowed(name)
            };
            let start = site.start_position();
            let column = if flags & IT_ZERO_COLUMNS != 0 {
                0
            } else {
                start.column as u32
            };
            let (row_offset, argument_count) = if kind == IT_COUNTED_CALL {
                (0, Some(detail))
            } else {
                (detail, None)
            };
            let line = if flags & IT_OWNER_LINE != 0 {
                latest
                    .ok_or(ItemError::Invalid("missing reference line"))?
                    .start_line
            } else {
                (start.row as u32)
                    .checked_add(row_offset)
                    .ok_or(ItemError::Invalid("reference line overflow"))?
            };
            if kind == IT_RECEIVES
                && let Some(declaration) = span
            {
                state.edges.push(Edge {
                    source: owner.clone(),
                    target: local_node_id(
                        &state.file_path,
                        state.source,
                        &NodeKind::Struct,
                        &name,
                        declaration,
                    ),
                    kind: EdgeKind::Receives,
                    line: Some(line),
                });
            }
            state.push_reference_at(owner, name, edge, line, column, argument_count);
            if flags & (IT_BLOCK_GLOB | IT_MODULE_GLOB) != 0 {
                let reference = state
                    .unresolved_refs
                    .last_mut()
                    .ok_or(ItemError::Invalid("missing glob reference"))?;
                reference.unmodeled_import = Some(match flags & (IT_BLOCK_GLOB | IT_MODULE_GLOB) {
                    IT_BLOCK_GLOB => UnmodeledImportShapeV1::BlockGlob,
                    IT_MODULE_GLOB => UnmodeledImportShapeV1::InlineModuleGlob,
                    _ => return Err(ItemError::Invalid("conflicting glob scopes")),
                });
            }
            return Ok(());
        }
        let script = kind == IT_SCRIPT;
        let kind = declaration_kind(kind)?;
        if flags
            & !(IT_PRIVATE
                | IT_PUB_CRATE
                | IT_PUB_SUPER
                | IT_AUX
                | IT_ANNOTATED
                | IT_PARENT_ID
                | IT_END_LINE
                | IT_RS_ATTRS
                | IT_SCOPE
                | IT_SIGNATURE
                | IT_COMMENT
                | IT_FILE
                | IT_ZERO_COLUMNS
                | IT_SELF_PARENT
                | IT_OWNER_NAME
                | IT_ASYNC
                | IT_OUTER_SCOPE
                | IT_PARENT_COMMENT
                | IT_OUTER_NAME
                | IT_END_BODY
                | IT_DOC)
            != 0
            || flags & IT_SIGNATURE == 0 && !signature.is_empty()
            || flags & IT_COMMENT != 0 && !doc.is_empty()
        {
            return Err(ItemError::Invalid("declaration flags"));
        }
        let name = if script {
            Path::new(&state.file_path)
                .file_stem()
                .and_then(|stem| stem.to_str())
                .filter(|stem| !stem.is_empty())
                .unwrap_or(&state.file_path)
        } else if flags & IT_OWNER_NAME != 0 {
            state
                .node_stack
                .last()
                .ok_or(ItemError::Invalid("missing scope"))?
                .0
                .as_str()
        } else {
            name
        };
        let mut node = match metrics {
            Some(metrics) => state.measured_declaration(kind, name, site, metrics),
            None => state.declaration(kind, name, site),
        };
        if flags & IT_RS_ATTRS != 0 {
            node.attrs_start_line = detail;
        }
        if node.kind == NodeKind::Export {
            node.id = local_node_id(&state.file_path, state.source, &node.kind, signature, site);
        }
        node.is_async = flags & IT_ASYNC != 0;
        if flags & IT_PARENT_ID != 0 {
            node.parent_id = Some(
                state
                    .parent_node_id()
                    .ok_or(ItemError::Invalid("missing parent"))?
                    .to_owned(),
            );
        }
        if flags & IT_END_LINE != 0 {
            node.end_line = detail;
            node.end_column = 0;
        }
        if let Some(span) = span {
            if flags & IT_END_BODY == 0 {
                let start = span.start_position();
                node.start_line = start.row as u32;
                if flags & IT_ANNOTATED == 0 {
                    node.attrs_start_line = node.start_line;
                }
                node.start_column = start.column as u32;
            }
            if flags & IT_ANNOTATED == 0 {
                let end = span.end_position();
                node.end_line = end.row as u32;
                node.end_column = end.column as u32;
            }
        }
        if flags & IT_ZERO_COLUMNS != 0 {
            node.start_column = 0;
            node.end_column = 0;
        }
        if flags & IT_FILE != 0 {
            let local = if suffix.is_empty() { name } else { suffix };
            node.qualified_name = format!("{}::{local}", state.file_path);
        } else if flags & (IT_OUTER_NAME | IT_OUTER_SCOPE) != 0 {
            let (_, outer) = state
                .node_stack
                .split_last()
                .ok_or(ItemError::Invalid("missing parent scope"))?;
            let prefix = outer
                .iter()
                .map(|(name, _)| name.as_str())
                .collect::<Vec<_>>()
                .join("::");
            node.qualified_name = format!("{prefix}::{name}");
        } else if !suffix.is_empty() {
            node.qualified_name = format!("{}::{suffix}", state.qualified_prefix());
        }
        node.visibility = match flags & (IT_PRIVATE | IT_PUB_CRATE | IT_PUB_SUPER) {
            0 => Visibility::Pub,
            IT_PRIVATE => Visibility::Private,
            IT_PUB_CRATE => Visibility::PubCrate,
            IT_PUB_SUPER => Visibility::PubSuper,
            _ => return Err(ItemError::Invalid("conflicting visibility flags")),
        };
        if flags & IT_SIGNATURE != 0 {
            node.signature = Some(signature.to_owned());
        }
        node.docstring = if flags & IT_COMMENT != 0 {
            let anchor = if flags & IT_PARENT_COMMENT != 0 {
                site.parent()
                    .ok_or(ItemError::Invalid("missing comment wrapper"))?
            } else {
                site
            };
            docstring_from_preceding_comments(state.source, anchor, clean_c_comment)
        } else {
            (flags & IT_DOC != 0 || !doc.is_empty()).then(|| doc.to_owned())
        };
        if flags & IT_AUX != 0 {
            let owner = latest.ok_or(ItemError::Invalid("parameter without a declaration"))?;
            state
                .node_stack
                .push((owner.name.clone(), owner.id.clone()));
            state.push_declaration(node);
            state.node_stack.pop();
            return Ok(());
        }
        self.latest = Some(state.nodes.len());
        if flags & IT_OUTER_SCOPE != 0 {
            let frame = state
                .node_stack
                .pop()
                .ok_or(ItemError::Invalid("missing outer scope"))?;
            state.push_declaration(node);
            state.node_stack.push(frame);
        } else if flags & IT_SELF_PARENT != 0 {
            state.node_stack.push((node.name.clone(), node.id.clone()));
            state.push_declaration(node);
            state.node_stack.pop();
        } else {
            let scope = (flags & IT_SCOPE != 0).then(|| (node.name.clone(), node.id.clone()));
            if script {
                state.edges.push(Edge {
                    source: node
                        .parent_id
                        .clone()
                        .ok_or(ItemError::Invalid("missing file parent"))?,
                    target: node.id.clone(),
                    kind: EdgeKind::Contains,
                    line: Some(0),
                });
                state.nodes.push(node);
            } else {
                state.push_declaration(node);
            }
            if let Some(frame) = scope {
                state.node_stack.push(frame);
            }
        }
        Ok(())
    }
}

unsafe fn text<'a>(ptr: *const u8, len: usize) -> Result<&'a str, ItemError> {
    if len == 0 {
        return Ok("");
    }
    if ptr.is_null() || len > isize::MAX as usize {
        return Err(ItemError::Invalid("text slice"));
    }
    // SAFETY: Blood lends initialized bytes for the duration of emit.
    std::str::from_utf8(unsafe { std::slice::from_raw_parts(ptr, len) })
        .map_err(|_| ItemError::Invalid("non-UTF-8 text"))
}

unsafe extern "C" fn parse_rust_body(
    context: *mut c_void,
    sites: *const TSNode,
    count: usize,
    out: *mut TSNode,
    capacity: usize,
) -> u32 {
    // SAFETY: Only the synchronous document walk holds this sink and the two slices.
    let Some(sink) = (unsafe { context.cast::<Sink<'_, '_>>().as_mut() }) else {
        return 0;
    };
    if sink.failure.is_some() {
        return 0;
    }
    let result = catch_unwind(AssertUnwindSafe(|| {
        if sink.dialect != 46
            || count != 2
            || capacity != 1
            || sites.is_null()
            || !sites.is_aligned()
            || out.is_null()
            || !out.is_aligned()
        {
            return Err(ItemError::Invalid("macro parse slices"));
        }
        // SAFETY: The visitor supplied two live delimiters in original file coordinates.
        let sites = unsafe { std::slice::from_raw_parts(sites, count) };
        if sites[0].tree != sites[1].tree || !sites.iter().all(|node| sink.owns(node)) {
            return Err(ItemError::Invalid("foreign macro delimiter"));
        }
        // SAFETY: Both nodes belong to trees held for this document.
        let (open, close) = unsafe { (TsNode::from_raw(sites[0]), TsNode::from_raw(sites[1])) };
        let range = Range {
            start_byte: open.end_byte(),
            end_byte: close.start_byte(),
            start_point: open.end_position(),
            end_point: close.start_position(),
        };
        if range.start_byte >= range.end_byte || range.end_byte > sink.source.len() {
            return Err(ItemError::Invalid("macro parse range"));
        }
        let grammar = ParseGrammar::new("rust", crate::ts_provider::rust_grammar::LANGUAGE);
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
    kind: u32,
    flags: u32,
    detail: u32,
    sites: *const TSNode,
    site_count: usize,
    name: *const u8,
    name_len: usize,
    signature: *const u8,
    signature_len: usize,
    doc: *const u8,
    doc_len: usize,
    suffix: *const u8,
    suffix_len: usize,
    metrics: *const u32,
    metrics_len: usize,
) -> u32 {
    // SAFETY: td_extract_document passes back the exclusive sink address synchronously.
    let Some(sink) = (unsafe { context.cast::<Sink<'_, '_>>().as_mut() }) else {
        return 0;
    };
    if sink.failure.is_some() {
        return 0;
    }
    // SAFETY: Blood lends live nodes and initialized slices from this walk.
    // Only owned graph data survives this callback.
    let result = catch_unwind(AssertUnwindSafe(|| unsafe {
        if !(1..=2).contains(&site_count) || sites.is_null() || !sites.is_aligned() {
            return Err(ItemError::Invalid("site slice"));
        }
        let sites = std::slice::from_raw_parts(sites, site_count);
        if !sites.iter().all(|site| sink.owns(site)) {
            return Err(ItemError::Invalid("foreign or missing site"));
        }
        if kind == IT_RS_DISCARD {
            // The scratch cursor has left this rejected body. No retained module
            // anchor or document cursor can refer to it.
            if sink.dialect != 46
                || site_count != 1
                || sink.embedded.remove(&sites[0].tree).is_none()
            {
                return Err(ItemError::Invalid("foreign macro body"));
            }
            return Ok(());
        }
        let site = TsNode::from_raw(sites[0]);
        let typescript = matches!(sink.dialect, 47 | 48);
        if !typescript && (IT_ARROW_FUNCTION..=IT_TS_LITERAL_ERROR).contains(&kind) {
            return Err(ItemError::Invalid("foreign TypeScript event"));
        }
        if sink.dialect != 46
            && ((IT_RETURNS..=IT_RS_INCOMPLETE).contains(&kind)
                || kind == IT_TYPE_OF && !typescript
                || flags & (IT_RS_ATTRS | IT_BLOCK_GLOB | IT_MODULE_GLOB) != 0
                    && kind != IT_GO_MANIFEST)
        {
            return Err(ItemError::Invalid("foreign Rust event"));
        }
        if (IT_GO_PACKAGE..=IT_GO_TYPE_LIMIT).contains(&kind) && sink.dialect != 45 {
            return Err(ItemError::Invalid("foreign Go event"));
        }
        if kind == IT_GO_TYPE_LIMIT {
            return Err(ItemError::GoTypeLimit);
        }
        if matches!(
            kind,
            IT_GO_FIELD
                | IT_GO_NAMED
                | IT_GO_EMPTY
                | IT_GO_GENERIC
                | IT_GO_METHOD
                | IT_GO_PROMOTES
                | IT_GO_EMBEDS
        ) && sink.state.node_stack.len() != 2
        {
            return Err(ItemError::Invalid("missing Go type owner"));
        }
        if matches!(
            kind,
            IT_GO_PROMOTES | IT_GO_EMBEDS | IT_GO_RECEIVER | IT_GO_METHOD
        ) {
            if flags > 1 || site_count != 1 {
                return Err(ItemError::Invalid("Go signature event"));
            }
            let rows = if metrics_len == 0 {
                &[]
            } else if metrics.is_null()
                || !metrics.is_aligned()
                || metrics_len > isize::MAX as usize / 4
            {
                return Err(ItemError::Invalid("Go type slice"));
            } else {
                std::slice::from_raw_parts(metrics, metrics_len)
            };
            let owner = if kind == IT_GO_RECEIVER {
                sink.latest
                    .and_then(|index| sink.state.nodes.get(index))
                    .filter(|node| node.kind == NodeKind::StructMethod)
                    .map(|node| node.id.as_str())
            } else {
                sink.state.parent_node_id()
            }
            .ok_or(ItemError::Invalid("Go method owner"))?;
            let row = go_method_row(
                kind,
                flags,
                detail,
                text(name, name_len)?,
                text(signature, signature_len)?,
                text(doc, doc_len)?,
                rows,
            )?;
            sink.evidence
                .go_method_sets
                .push(ExtractedGoMethodSetRowV1 {
                    node_id: owner.to_owned(),
                    row,
                });
            return Ok(());
        }
        if kind == IT_GO_MANIFEST {
            if site_count != 1 || metrics_len != 0 {
                return Err(ItemError::Invalid("Go manifest event"));
            }
            return sink.record(
                kind,
                flags,
                (site, None, detail),
                [
                    text(name, name_len)?,
                    text(signature, signature_len)?,
                    "",
                    "",
                ],
                None,
            );
        }
        // Deferred references and parent-owned statements can follow nested declarations.
        // Blood returns the original declaration's index in this document, never a graph ID.
        let detail = if typescript
            && (matches!(
                kind,
                IT_OPEN
                    | IT_CALL
                    | IT_USES
                    | IT_TYPE_OF
                    | IT_EXTENDS
                    | IT_IMPLEMENTS
                    | IT_DECORATOR
            ) || (IT_TS_INSTANCE..=IT_TS_MODULE).contains(&kind))
        {
            if detail == 0 || detail as usize >= sink.state.nodes.len() {
                return Err(ItemError::Invalid("TypeScript owner index"));
            }
            sink.latest = Some(detail as usize);
            0
        } else {
            detail
        };
        if flags & IT_END_LINE != 0 && kind != IT_MODULE {
            return Err(ItemError::Invalid("end line without module"));
        }
        if detail != 0
            && flags & (IT_END_LINE | IT_RS_ATTRS) == 0
            && !matches!(
                kind,
                IT_ARITY | IT_COUNTED_CALL | IT_LOOSE_ATTRIBUTE | IT_FIELD_FACT | IT_SQL_CHANGE
            )
            && (!matches!(kind, IT_EXTENDS | IT_IMPLEMENTS)
                || flags != IT_ZERO_COLUMNS
                || detail as usize > site.end_position().row - site.start_position().row)
        {
            return Err(ItemError::Invalid("reference line outside declaration"));
        }
        let span = sites.get(1).map(|s| TsNode::from_raw(*s));
        if flags & (IT_END_BODY | IT_ANNOTATED) != 0 && span.is_none() {
            return Err(ItemError::Invalid("missing declaration span"));
        }
        let metrics = match metrics_len {
            0 => None,
            8 if matches!(
                kind,
                IT_FUNCTION
                    | IT_ARROW_FUNCTION
                    | IT_STRUCT_METHOD
                    | IT_METHOD
                    | IT_CONSTRUCTOR
                    | IT_PROCEDURE
                    | IT_ABSTRACT_METHOD
            ) && !metrics.is_null()
                && metrics.is_aligned() =>
            {
                let [counters @ .., status] = *metrics.cast::<[u32; 8]>();
                Some(decode_metrics(counters, status)?)
            }
            _ => return Err(ItemError::Invalid("metrics slice")),
        };
        sink.record(
            kind,
            flags,
            (site, span, detail),
            [
                text(name, name_len)?,
                text(signature, signature_len)?,
                text(doc, doc_len)?,
                text(suffix, suffix_len)?,
            ],
            metrics,
        )
    }));
    sink.failure = Some(match result {
        Ok(Ok(())) if matches!(sink.dialect, 47 | 48) && declaration_kind(kind).is_ok() => {
            if let Some(index) = sink.latest.and_then(|i| u32::try_from(i).ok()) {
                return index;
            }
            ItemError::Invalid("TypeScript declaration index")
        }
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

pub(crate) fn extract_items(
    file_path: &str,
    source: &str,
    tree: &Tree,
    scope: ParsedExtractionScope<'_>,
    dialect: u32,
) -> ParsedExtractionArtifactV1 {
    let start = Instant::now();
    let mut state = ExtractionState::new(file_path, source);
    state.open_file(source, tree);
    let mut evidence = Evidence::for_document(dialect, file_path);
    let mut sink = Sink {
        source,
        evidence: &mut evidence,
        state: &mut state,
        tree: tree.root_node().into_raw().tree,
        embedded: HashMap::new(),
        dialect,
        latest: None,
        failure: None,
    };
    let mut ranges = Vec::new();
    if let ParsedExtractionScope::ChangedRegions(changes) = scope {
        ranges.reserve(changes.len() * 2);
        for range in changes {
            ranges.extend([range.start_byte as u64, range.end_byte as u64]);
        }
    }
    let mut counts = [0u64; 3];
    let (status, trap) = crate::observe::measure_query(|| {
        let mut document = tree.walk().into_raw();
        let mut scratch = tree.walk().into_raw();
        // SAFETY: Both cursors borrow this live tree exclusively for the synchronous
        // walk. Rust reclaims them even when a visitor traps.
        unsafe {
            let status = td_extract_document(
                &mut document,
                &mut scratch,
                dialect,
                source.as_ptr(),
                source.len(),
                file_path.as_ptr(),
                file_path.len(),
                TRAVERSAL_BUDGET as u64,
                std::ptr::from_mut(&mut sink).cast(),
                unicode_properties,
                parse_rust_body,
                emit,
                u32::from(matches!(scope, ParsedExtractionScope::FullDocument)),
                ranges.as_ptr(),
                ranges.len(),
                counts.as_mut_ptr(),
                counts.len(),
            );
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
        (1 | 3, 0, None) if sink.state.node_stack.len() == 1 => None,
        (1 | 3, 0, None) => Some(ItemError::Invalid("unclosed scope")),
        (_, 0, Some(error)) => Some(error),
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
    if matches!(status, 2 | 3) && trap == 0 {
        return ParsedExtractionArtifactV1::reset(
            artifact,
            ParsedExtractionResetReason::ChangedRootIdentity,
            source.len(),
        );
    }
    let metrics = ParsedTraversalMetrics {
        visited_top_level_nodes: counts[0] as usize,
        visited_bytes: counts[1] as usize,
    };
    ParsedExtractionArtifactV1::complete(artifact, scope, metrics)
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
