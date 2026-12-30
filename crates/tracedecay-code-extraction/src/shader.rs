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
use crate::types::{EdgeKind, Node, NodeKind, Visibility};

const SH_FUNCTION: u32 = 1;
const SH_STRUCT: u32 = 2;
const SH_FIELD: u32 = 3;
const SH_CONST: u32 = 4;
const SH_STATIC: u32 = 5;
const SH_ALIAS: u32 = 6;
const SH_INCLUDE: u32 = 7;
const SH_CALL: u32 = 8;

const SH_PRIVATE: u32 = 1;
const SH_MEMBER: u32 = 2;
const SH_SIGNATURE: u32 = 4;
const SH_COMMENT: u32 = 8;
const SH_RAW: u32 = 16;

unsafe extern "C" {
    fn td_shader_item(
        cursor: *mut TSTreeCursor,
        dialect: u32,
        source: *const u8,
        source_len: usize,
        budget: u64,
        context: *mut c_void,
        emit: unsafe extern "C" fn(
            *mut c_void,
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
            *const u32,
            usize,
        ) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Debug, Error)]
enum ShaderError {
    #[error("Blood shader extraction failed (status {status}, trap {trap})")]
    Walk { status: u32, trap: i32 },
    #[error("Invalid Blood shader event: {0}")]
    Invalid(&'static str),
    #[error("Blood shader callback panicked")]
    Panicked,
    #[error(transparent)]
    Complexity(#[from] ComplexityError),
}

struct Sink<'a, 's> {
    state: &'a mut ExtractionState<'s>,
    tree: *const TSTree,
    function: Option<Node>,
    failure: Option<ShaderError>,
}

impl Sink<'_, '_> {
    // Keep the function outside the graph while its calls borrow its ID.
    fn finish_owner(&mut self) {
        if let Some(function) = self.function.take() {
            self.state.push_declaration(function);
        }
        self.state.node_stack.truncate(1);
    }

    fn record(
        &mut self,
        kind: u32,
        flags: u32,
        site: TsNode<'_>,
        [name, signature, doc]: [&str; 3],
        metrics: Option<ComplexityMetrics>,
    ) -> Result<(), ShaderError> {
        if (flags & SH_SIGNATURE == 0 && !signature.is_empty())
            || (!doc.is_empty() && (kind != SH_FUNCTION || flags & SH_COMMENT != 0))
        {
            return Err(ShaderError::Invalid(
                "unexpected signature or documentation",
            ));
        }
        let kind = match kind {
            SH_CALL if flags == 0 || flags == SH_RAW => {
                let owner = self
                    .function
                    .as_ref()
                    .ok_or(ShaderError::Invalid("call without function"))?;
                let name = if flags == SH_RAW {
                    Cow::Borrowed(name)
                } else {
                    bounded_call_name(name)
                };
                self.state
                    .push_reference(&owner.id, name, EdgeKind::Calls, site);
                return Ok(());
            }
            SH_INCLUDE if flags == 0 => {
                self.finish_owner();
                let file = self
                    .state
                    .parent_node_id()
                    .ok_or(ShaderError::Invalid("missing file"))?
                    .to_owned();
                self.state.push_reference(&file, name, EdgeKind::Uses, site);
                return Ok(());
            }
            SH_FUNCTION => NodeKind::Function,
            SH_STRUCT => NodeKind::Struct,
            SH_FIELD => NodeKind::Field,
            SH_CONST => NodeKind::Const,
            SH_STATIC => NodeKind::Static,
            SH_ALIAS => NodeKind::TypeAlias,
            _ => return Err(ShaderError::Invalid("kind or reference flags")),
        };
        if flags & !(SH_PRIVATE | SH_MEMBER | SH_SIGNATURE | SH_COMMENT) != 0 {
            return Err(ShaderError::Invalid("declaration flags"));
        }
        if flags & SH_MEMBER == 0 {
            self.finish_owner();
        } else if kind != NodeKind::Field || self.state.node_stack.len() != 2 {
            return Err(ShaderError::Invalid("member without struct"));
        }

        let state = &mut *self.state;
        let mut node = match metrics {
            Some(metrics) => state.measured_declaration(kind, name, site, metrics),
            None => state.declaration(kind, name, site),
        };
        if flags & SH_PRIVATE != 0 {
            node.visibility = Visibility::Private;
        }
        if flags & SH_SIGNATURE != 0 {
            node.signature = Some(signature.to_owned());
        }
        node.docstring = if flags & SH_COMMENT != 0 {
            docstring_from_preceding_comments(state.source, site, clean_c_comment)
        } else {
            (!doc.is_empty()).then(|| doc.to_owned())
        };
        match node.kind {
            NodeKind::Function => self.function = Some(node),
            NodeKind::Struct => {
                let frame = (node.name.clone(), node.id.clone());
                state.push_declaration(node);
                state.node_stack.push(frame);
            }
            _ => state.push_declaration(node),
        }
        Ok(())
    }
}

unsafe fn text<'a>(ptr: *const u8, len: usize) -> Result<&'a str, ShaderError> {
    if len == 0 {
        return Ok("");
    }
    if ptr.is_null() || len > isize::MAX as usize {
        return Err(ShaderError::Invalid("text slice"));
    }
    // SAFETY: Blood lends initialized bytes for the duration of emit.
    std::str::from_utf8(unsafe { std::slice::from_raw_parts(ptr, len) })
        .map_err(|_| ShaderError::Invalid("non-UTF-8 text"))
}

unsafe extern "C" fn emit(
    context: *mut c_void,
    kind: u32,
    flags: u32,
    sites: *const TSNode,
    site_count: usize,
    name: *const u8,
    name_len: usize,
    signature: *const u8,
    signature_len: usize,
    doc: *const u8,
    doc_len: usize,
    metrics: *const u32,
    metrics_len: usize,
) -> u32 {
    // SAFETY: td_shader_item passes back the exclusive sink address synchronously.
    let Some(sink) = (unsafe { context.cast::<Sink<'_, '_>>().as_mut() }) else {
        return 0;
    };
    if sink.failure.is_some() {
        return 0;
    }
    // SAFETY: Blood borrows one live node and initialized slices from this walk.
    // Only owned graph data survives this callback.
    let result = catch_unwind(AssertUnwindSafe(|| unsafe {
        if site_count != 1 || sites.is_null() || !sites.is_aligned() {
            return Err(ShaderError::Invalid("site slice"));
        }
        let site = *sites;
        if site.id.is_null() || site.tree != sink.tree {
            return Err(ShaderError::Invalid("foreign or missing site"));
        }
        let site = TsNode::from_raw(site);
        let metrics = match metrics_len {
            0 => None,
            8 if kind == SH_FUNCTION && !metrics.is_null() && metrics.is_aligned() => {
                let [counters @ .., status] = *metrics.cast::<[u32; 8]>();
                Some(decode_metrics(counters, status)?)
            }
            _ => return Err(ShaderError::Invalid("metrics slice")),
        };
        sink.record(
            kind,
            flags,
            site,
            [
                text(name, name_len)?,
                text(signature, signature_len)?,
                text(doc, doc_len)?,
            ],
            metrics,
        )
    }));
    sink.failure = Some(match result {
        Ok(Ok(())) => return 1,
        Ok(Err(error)) => error,
        Err(_) => ShaderError::Panicked,
    });
    0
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
        function: None,
        failure: None,
    };
    // SAFETY: The item, source and sink outlive the synchronous export. Rust
    // reclaims the cursor on all return paths, including a Blood trap.
    let (status, trap) = unsafe {
        let status = td_shader_item(
            &mut cursor,
            dialect,
            source.as_ptr(),
            source.len(),
            TRAVERSAL_BUDGET as u64,
            std::ptr::from_mut(&mut sink).cast(),
            emit,
        );
        let trap = blood_last_trap_code();
        drop(TreeCursor::from_raw(cursor));
        (status, trap)
    };
    let error = match (status, trap, sink.failure.take()) {
        (1, 0, None) => return sink.finish_owner(),
        (_, 0, Some(error)) => error,
        _ => ShaderError::Walk { status, trap },
    };
    state.nodes.clear();
    state.edges.clear();
    state.unresolved_refs.clear();
    state.errors.push(error.to_string());
}

macro_rules! shader_extractor {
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
shader_extractor!(
    GlslExtractor,
    1,
    "GLSL",
    &["glsl", "vert", "frag", "geom", "comp", "tesc", "tese"]
);
#[cfg(feature = "lang-hlsl")]
shader_extractor!(HlslExtractor, 2, "HLSL", &["hlsl", "fx"]);
#[cfg(feature = "lang-wgsl")]
shader_extractor!(WgslExtractor, 3, "WGSL", &["wgsl"]);
