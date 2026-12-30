use std::borrow::Cow;
use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};

use thiserror::Error;
use tracedecay_domain::bounded_call_name;
use tree_sitter::ffi::{TSNode, TSTree, TSTreeCursor};
use tree_sitter::{Node as TsNode, Tree, TreeCursor};

use crate::LanguageExtractor;
use crate::common::{
    ExtractionState, clean_c_comment, docstring_from_preceding_comments, extract_root_children,
};
use crate::complexity::{ComplexityError, ComplexityMetrics, TRAVERSAL_BUDGET, decode_metrics};
use crate::parsed_extraction::{ParsedExtractionArtifactV1, ParsedExtractionScope};
use crate::types::{EdgeKind, NodeKind, Visibility};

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
    fn td_extract_item(
        cursor: *mut TSTreeCursor,
        dialect: u32,
        source: *const u8,
        source_len: usize,
        path: *const u8,
        path_len: usize,
        budget: u64,
        context: *mut c_void,
        uppercase: extern "C" fn(u32) -> u32,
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
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Debug, Error)]
enum ItemError {
    #[error("Blood item extraction failed (status {status}, trap {trap})")]
    Walk { status: u32, trap: i32 },
    #[error("Invalid Blood item event: {0}")]
    Invalid(&'static str),
    #[error("Blood item callback panicked")]
    Panicked,
    #[error(transparent)]
    Complexity(#[from] ComplexityError),
}

struct Sink<'a, 's> {
    state: &'a mut ExtractionState<'s>,
    tree: *const TSTree,
    latest: Option<usize>,
    failure: Option<ItemError>,
}

impl Sink<'_, '_> {
    fn record(
        &mut self,
        kind: u32,
        flags: u32,
        (site, span, row_offset): (TsNode<'_>, Option<TsNode<'_>>, u32),
        [name, signature, doc, suffix]: [&str; 4],
        metrics: Option<ComplexityMetrics>,
    ) -> Result<(), ItemError> {
        let state = &mut *self.state;
        let latest = self.latest.and_then(|index| state.nodes.get(index));
        if kind == IT_OPEN {
            let owner = latest.ok_or(ItemError::Invalid("scope without a declaration"))?;
            state
                .node_stack
                .push((owner.name.clone(), owner.id.clone()));
            return Ok(());
        }
        if kind == IT_ANNOTATION {
            let target = latest.ok_or(ItemError::Invalid("annotation without a declaration"))?;
            let id = target.id.clone();
            state.push_annotation(name.to_owned(), signature.to_owned(), site, &id);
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
            IT_CALL | IT_INCLUDE | IT_EXTENDS | IT_USES | IT_IMPLEMENTS | IT_RECEIVES
        ) {
            if flags & !(IT_RAW | IT_PARENT | IT_ZERO_COLUMNS | IT_OWNER_LINE) != 0 {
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
                IT_RECEIVES => EdgeKind::Receives,
                IT_IMPLEMENTS => EdgeKind::Implements,
                IT_EXTENDS => EdgeKind::Extends,
                _ => EdgeKind::Calls,
            };
            let name = if kind == IT_CALL && flags & IT_RAW == 0 {
                bounded_call_name(name)
            } else {
                Cow::Borrowed(name)
            };
            let start = site.start_position();
            let column = if flags & IT_ZERO_COLUMNS != 0 {
                0
            } else {
                start.column as u32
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
            state.push_reference_at(owner, name, edge, line, column);
            return Ok(());
        }
        let kind = match kind {
            IT_FUNCTION => NodeKind::Function,
            IT_STRUCT => NodeKind::Struct,
            IT_FIELD => NodeKind::Field,
            IT_CONST => NodeKind::Const,
            IT_STATIC => NodeKind::Static,
            IT_ALIAS => NodeKind::TypeAlias,
            IT_CLASS => NodeKind::Class,
            IT_MODULE => NodeKind::Module,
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
            _ => return Err(ItemError::Invalid("declaration kind")),
        };
        if flags
            & !(IT_PRIVATE
                | IT_PUB_CRATE
                | IT_PUB_SUPER
                | IT_AUX
                | IT_ANNOTATED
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
        let name = if flags & IT_OWNER_NAME != 0 {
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
        node.is_async = flags & IT_ASYNC != 0;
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
            state.push_declaration(node);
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

unsafe extern "C" fn emit(
    context: *mut c_void,
    kind: u32,
    flags: u32,
    row_offset: u32,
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
    // SAFETY: td_extract_item passes back the exclusive sink address synchronously.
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
        if sites.iter().any(|s| s.id.is_null() || s.tree != sink.tree) {
            return Err(ItemError::Invalid("foreign or missing site"));
        }
        let site = TsNode::from_raw(sites[0]);
        if row_offset != 0
            && (!matches!(kind, IT_EXTENDS | IT_IMPLEMENTS)
                || flags != IT_ZERO_COLUMNS
                || row_offset as usize > site.end_position().row - site.start_position().row)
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
                IT_FUNCTION | IT_METHOD | IT_CONSTRUCTOR | IT_PROCEDURE | IT_ABSTRACT_METHOD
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
            (site, span, row_offset),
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
        Ok(Ok(())) => return 1,
        Ok(Err(error)) => error,
        Err(_) => ItemError::Panicked,
    });
    0
}

// Blood 0.0.25 exposes case conversion but only an ASCII uppercase predicate.
extern "C" fn unicode_uppercase(codepoint: u32) -> u32 {
    u32::from(char::from_u32(codepoint).is_some_and(char::is_uppercase))
}

fn visit(state: &mut ExtractionState<'_>, item: TsNode<'_>, dialect: u32) {
    if !state.errors.is_empty() {
        return;
    }
    let source = state.source;
    let mut cursor = item.walk().into_raw();
    let mut sink = Sink {
        state,
        tree: item.into_raw().tree,
        latest: None,
        failure: None,
    };
    // SAFETY: The item, source and sink outlive the synchronous export. Rust
    // reclaims the cursor on all return paths, including a Blood trap.
    let (status, trap) = unsafe {
        let status = td_extract_item(
            &mut cursor,
            dialect,
            source.as_ptr(),
            source.len(),
            sink.state.file_path.as_ptr(),
            sink.state.file_path.len(),
            TRAVERSAL_BUDGET as u64,
            std::ptr::from_mut(&mut sink).cast(),
            unicode_uppercase,
            emit,
        );
        let trap = blood_last_trap_code();
        drop(TreeCursor::from_raw(cursor));
        (status, trap)
    };
    let error = match (status, trap, sink.failure.take()) {
        (1, 0, None) if sink.state.node_stack.len() == 1 => return,
        (1, 0, None) => ItemError::Invalid("unclosed scope"),
        (_, 0, Some(error)) => error,
        _ => ItemError::Walk { status, trap },
    };
    state.nodes.clear();
    state.edges.clear();
    state.unresolved_refs.clear();
    state.errors.push(error.to_string());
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
                ParsedExtractionArtifactV1::from_parsed(extract_root_children(
                    file_path,
                    source,
                    tree,
                    scope,
                    |state, item| visit(state, item, $dialect),
                ))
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
