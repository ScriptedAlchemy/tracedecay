//! The host side of an account of names. Blood reads and parses the files and
//! explains each place (engine/blood/account_answer.blood). This side lends the
//! sealed relations and imports that Rust still owns.

use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

use napi::Result;
use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;
use tracedecay_code_index::blood::Text;

use crate::capture::Roster;
use crate::declarations::{Anchor, SymbolLabel, kind_bit};
use crate::selector::{Answer, GenerationIndex, Operation, Query};
use crate::{Control, blood, facts, native_error};

/// An invocation-scoped host read, including paths whose bytes were withheld.
#[napi(object)]
pub struct CheckoutSource {
    pub path: String,
    pub bytes: Option<Uint8Array>,
    pub version: Option<String>,
    pub size: u32,
    pub missing: bool,
}

#[repr(C)]
struct AccountSource {
    path: Text,
    text: Text,
    slot: usize,
}

#[repr(C)]
struct HostedSource {
    path: Text,
    bytes: Text,
}

#[repr(C)]
struct AccountHost {
    context: usize,
    control: usize,
    check: usize,
    spans: usize,
    imports: usize,
}

#[repr(C)]
struct AccountSpan {
    start: u64,
    end: u64,
    kind: u64,
}

#[repr(C)]
struct AccountImport {
    file: usize,
    start: u64,
    end: u64,
    target: usize,
    local: Text,
}

unsafe extern "C" {
    static td_grammars: c_void;
    static td_grammar_count: usize;
    fn td_account(
        truncated: bool,
        calls: bool,
        reached: *mut usize,
        reached_len: usize,
        anchors: *const Anchor,
        anchors_len: usize,
        labels: *const SymbolLabel,
        labels_len: usize,
        pairs: *const u64,
        pairs_len: usize,
        classes: *const u8,
        classes_len: usize,
        sources: *const AccountSource,
        sources_len: usize,
        others: *const Text,
        others_len: usize,
        hosted: *const HostedSource,
        hosted_len: usize,
        supplied: bool,
        root: *const u8,
        root_len: usize,
        available: usize,
        grammars: *const c_void,
        grammars_len: usize,
        host: *const AccountHost,
        answer: *mut usize,
    ) -> i32;
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn account(
    index: &GenerationIndex,
    prepared: &Roster,
    query: &Query,
    sources: &[(String, String)],
    root: &str,
    others: &[String],
    hosted: Option<&[CheckoutSource]>,
    control: &Control,
) -> Result<Answer> {
    let (truncated, mut reached) = index.followed(query, control)?;
    let supplied = hosted.is_some();
    let sources: Vec<_> = sources
        .iter()
        .map(|(path, text)| AccountSource {
            path: path.as_str().into(),
            text: text.as_str().into(),
            slot: index.file(path).map_or(0, |file| file + 1),
        })
        .collect();
    let others: Vec<Text> = others.iter().map(|path| path.as_str().into()).collect();
    let hosted: Vec<_> = hosted
        .unwrap_or_default()
        .iter()
        .map(|file| HostedSource {
            path: file.path.as_str().into(),
            bytes: file.bytes.as_deref().into(),
        })
        .collect();
    let (pairs, classes, anchors) = index.graph_inputs();
    let labels = index.labels();
    let available = std::thread::available_parallelism().map_err(native_error)?;
    let mut context = AccountContext {
        index,
        prepared,
        imports: None,
        control,
        error: None,
    };
    let host = AccountHost {
        context: std::ptr::from_mut(&mut context) as usize,
        control: std::ptr::from_ref(control) as usize,
        check: blood::check_control as *const () as usize,
        spans: read_spans as *const () as usize,
        imports: read_imports as *const () as usize,
    };
    let mut tape = 0;
    // SAFETY: the provider and all its inputs outlive this synchronous query,
    // which joins its readers. The linker supplies the grammar table and count.
    let status = blood::checked(unsafe {
        td_account(
            truncated,
            !matches!(query.operation, Operation::References | Operation::Impact),
            reached.as_mut_ptr(),
            reached.len(),
            anchors.as_ptr(),
            anchors.len(),
            labels.as_ptr(),
            labels.len(),
            pairs.as_ptr(),
            pairs.len(),
            classes.as_ptr(),
            classes.len(),
            sources.as_ptr(),
            sources.len(),
            others.as_ptr(),
            others.len(),
            hosted.as_ptr(),
            hosted.len(),
            supplied,
            root.as_ptr(),
            root.len(),
            available.get(),
            &raw const td_grammars,
            td_grammar_count,
            &host,
            &mut tape,
        )
    })?;
    if let Some(error) = context.error.take() {
        return Err(error);
    }
    match status {
        1 => Ok(Answer::sealed(tape)),
        0 => {
            control.checkpoint()?;
            Err(native_error("invalid accounting directory"))
        }
        trap => Err(native_error(format!("Blood engine trapped ({})", -trap))),
    }
}

struct AccountContext<'a> {
    index: &'a GenerationIndex,
    prepared: &'a Roster,
    /// Imports are resolved on the first read, which a refused run never makes.
    imports: Option<Box<dyn Iterator<Item = Result<AccountImport>> + 'a>>,
    control: &'a Control,
    error: Option<napi::Error>,
}

/// Lend one batch. Neither an error nor a panic may unwind through Blood.
///
/// # Safety
/// `context` is the live `AccountContext` of the current synchronous call, and
/// `out` names `len` initialized rows that only this callback uses.
unsafe fn lend<T, R>(
    context: usize,
    out: *mut T,
    len: usize,
    failure: R,
    work: impl FnOnce(&mut AccountContext<'_>, &mut [T]) -> Result<R>,
) -> R {
    // SAFETY: see above.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    let lent = catch_unwind(AssertUnwindSafe(|| {
        ctx.control.checkpoint()?;
        if out.is_null() || len == 0 {
            return Err(native_error("invalid accounting batch"));
        }
        // SAFETY: see above.
        work(ctx, unsafe { slice::from_raw_parts_mut(out, len) })
    }))
    .unwrap_or_else(|_| Err(native_error("accounting provider panicked")));
    lent.unwrap_or_else(|error| {
        ctx.error = Some(error);
        failure
    })
}

unsafe extern "C" fn read_spans(
    context: usize,
    first: usize,
    out: *mut AccountSpan,
    len: usize,
) -> u32 {
    // SAFETY: Blood lends the exclusive initialized scratch batch until return.
    unsafe {
        lend(context, out, len, 0, |ctx, out| {
            let edges = ctx.index.sealed.edges().get(first..);
            let edges = edges.ok_or_else(|| native_error("invalid accounting relation"))?;
            for (slot, edge) in out.iter_mut().zip(edges) {
                *slot = AccountSpan {
                    start: edge.evidence_span.start_byte,
                    end: edge.evidence_span.end_byte,
                    kind: kind_bit(edge.kind),
                };
            }
            Ok(1)
        })
    }
}

unsafe extern "C" fn read_imports(context: usize, out: *mut AccountImport, len: usize) -> usize {
    // SAFETY: Blood lends the exclusive initialized scratch batch until return.
    unsafe {
        lend(context, out, len, usize::MAX, |ctx, out| {
            let imports = match &mut ctx.imports {
                Some(imports) => imports,
                empty => empty.insert(Box::new(import_rows(ctx.index, ctx.prepared, ctx.control)?)),
            };
            for (i, slot) in out.iter_mut().enumerate() {
                let Some(row) = imports.next() else {
                    return Ok(i);
                };
                *slot = row?;
            }
            Ok(len)
        })
    }
}

fn import_rows<'a>(
    index: &'a GenerationIndex,
    prepared: &'a Roster,
    control: &'a Control,
) -> Result<impl Iterator<Item = Result<AccountImport>> + 'a> {
    Ok(
        facts::imports(index, prepared, true, control)?.map(|import| {
            let import = import?;
            let target = import
                .target_symbol
                .as_ref()
                .and_then(|id| index.ordinal(id));
            Ok(AccountImport {
                file: index
                    .file(&import.row.logical_path)
                    .map_or(0, |file| file + 1),
                start: import.row.span.start_byte,
                end: import.row.span.end_byte,
                target: target.map_or(0, |target| target + 1),
                local: import.row.local_name.as_deref().into(),
            })
        }),
    )
}
