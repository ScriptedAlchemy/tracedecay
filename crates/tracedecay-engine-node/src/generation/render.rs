use std::panic::{AssertUnwindSafe, catch_unwind};
use std::ptr;
use std::slice;
use std::str;

use napi::Result;

use super::report::{Counts, Row};
use super::{Coverage, NotRead};
use crate::{blood, native_error};

unsafe extern "C" {
    fn td_render_report(
        handle: usize,
        context: usize,
        header: usize,
        omission: usize,
        partial: usize,
    ) -> bool;
    fn td_render_outline(
        provider: *const u8,
        provider_len: usize,
        rows: *const Row<'_>,
        len: usize,
        context: usize,
        header: usize,
        omission: usize,
        partial: usize,
    ) -> bool;
}

/// Owned copies of one report. An outline has an empty `generation`.
pub(super) struct Rendered {
    pub(super) generation: String,
    pub(super) partial_paths: Vec<String>,
    pub(super) coverage: Coverage,
}

struct Context {
    report: Option<Rendered>,
    expected_omissions: Option<usize>,
}

fn copy_text(data: *const u8, len: usize) -> Option<String> {
    if len > isize::MAX as usize {
        return None;
    }
    let bytes = if len == 0 {
        &[]
    } else {
        if data.is_null() {
            return None;
        }
        // SAFETY: the callback ABI provides a readable slice for `len` bytes.
        unsafe { slice::from_raw_parts(data, len) }
    };
    str::from_utf8(bytes).ok().map(str::to_owned)
}

unsafe extern "C" fn header(
    context: usize,
    id: *const u8,
    id_len: usize,
    provider: *const u8,
    provider_len: usize,
    counts: *const Counts,
    count: usize,
    omissions: usize,
) -> u32 {
    // Unwinding across the C ABI is forbidden. Zero explicitly refuses the callback.
    catch_unwind(AssertUnwindSafe(|| {
        if context == 0 || count != 1 || counts.is_null() {
            return 0;
        }
        // SAFETY: the renderer passes the address of its stack context.
        let context = unsafe { &mut *(context as *mut Context) };
        if context.report.is_some() {
            return 0;
        }
        let Some(id) = copy_text(id, id_len) else {
            return 0;
        };
        let Some(provider) = copy_text(provider, provider_len) else {
            return 0;
        };
        // SAFETY: the callback ABI requires a readable one-element count slice.
        let counts = unsafe { ptr::read(counts) };
        let not_read = if omissions <= counts.listed as usize {
            Vec::with_capacity(omissions)
        } else {
            return 0;
        };
        context.report = Some(Rendered {
            generation: id,
            partial_paths: Vec::new(),
            coverage: Coverage {
                not_read,
                state: "partial".to_owned(),
                scope: "supplied_files".to_owned(),
                relation_semantics: "static_candidates".to_owned(),
                files_listed: counts.listed,
                files_indexed: counts.indexed,
                files_partial: counts.partial,
                files_unsupported: counts.unsupported,
                edge_abstentions: counts.abstentions,
                test_provider_state: provider,
                test_attribution_limited: counts.limited,
                result_limit_reached: false,
            },
        });
        context.expected_omissions = Some(omissions);
        1
    }))
    .unwrap_or_default()
}

unsafe extern "C" fn omission(
    context: usize,
    path: *const u8,
    path_len: usize,
    reason: *const u8,
    reason_len: usize,
) -> u32 {
    // Unwinding across the C ABI is forbidden. Zero explicitly refuses the callback.
    catch_unwind(AssertUnwindSafe(|| {
        if context == 0 {
            return 0;
        }
        // SAFETY: the renderer passes the address of its stack context.
        let context = unsafe { &mut *(context as *mut Context) };
        let Some(expected) = context.expected_omissions else {
            return 0;
        };
        let Some(report) = context.report.as_mut() else {
            return 0;
        };
        if report.coverage.not_read.len() >= expected {
            return 0;
        }
        let Some(path) = copy_text(path, path_len) else {
            return 0;
        };
        let Some(reason) = copy_text(reason, reason_len) else {
            return 0;
        };
        report.coverage.not_read.push(NotRead { path, reason });
        1
    }))
    .unwrap_or_default()
}

unsafe extern "C" fn partial(context: usize, path: *const u8, path_len: usize) -> u32 {
    // Unwinding across the C ABI is forbidden. Zero explicitly refuses the callback.
    catch_unwind(AssertUnwindSafe(|| {
        if context == 0 {
            return 0;
        }
        // SAFETY: the renderer passes the address of its stack context.
        let context = unsafe { &mut *(context as *mut Context) };
        let Some(report) = context.report.as_mut() else {
            return 0;
        };
        let Some(path) = copy_text(path, path_len) else {
            return 0;
        };
        report.partial_paths.push(path);
        1
    }))
    .unwrap_or_default()
}

/// Lend `send` the context and its header, omission and partial callbacks.
/// The partial callback is zero unless the caller wants the paths.
fn collect(list_partial: bool, send: impl FnOnce([usize; 4]) -> bool) -> Result<Rendered> {
    let mut context = Context {
        report: None,
        expected_omissions: None,
    };
    let rendered = blood::checked(send([
        (&mut context as *mut Context) as usize,
        header as *const () as usize,
        omission as *const () as usize,
        if list_partial {
            partial as *const () as usize
        } else {
            0
        },
    ]))?;
    if !rendered {
        return Err(native_error("Blood report renderer refused"));
    }
    let report = context
        .report
        .ok_or_else(|| native_error("missing Blood report header"))?;
    let expected = context
        .expected_omissions
        .ok_or_else(|| native_error("missing Blood report omission count"))?;
    if report.coverage.not_read.len() != expected {
        return Err(native_error("Blood report omission count mismatch"));
    }
    let expected_partial = if list_partial {
        report.coverage.files_partial as usize
    } else {
        0
    };
    if report.partial_paths.len() != expected_partial {
        return Err(native_error("Blood report partial count mismatch"));
    }
    Ok(report)
}

pub(super) fn read(handle: usize, list_partial: bool) -> Result<Rendered> {
    let report = collect(list_partial, |[context, header, omission, partial]| {
        // SAFETY: the callbacks and their context live through this call.
        unsafe { td_render_report(handle, context, header, omission, partial) }
    })?;
    if report.generation.is_empty() {
        return Err(native_error("Blood report has no generation ID"));
    }
    Ok(report)
}

/// Coverage and partial paths of files that no generation seals.
pub(super) fn outline(rows: &[Row<'_>]) -> Result<(Coverage, Vec<String>)> {
    let provider = "unavailable";
    let report = collect(true, |[context, header, omission, partial]| {
        // SAFETY: the rows, callbacks and context live through this call.
        unsafe {
            td_render_outline(
                provider.as_ptr(),
                provider.len(),
                rows.as_ptr(),
                rows.len(),
                context,
                header,
                omission,
                partial,
            )
        }
    })?;
    if !report.generation.is_empty() {
        return Err(native_error("Blood outline names a generation"));
    }
    Ok((report.coverage, report.partial_paths))
}
