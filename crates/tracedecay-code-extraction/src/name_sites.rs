//! Parser-owned trees lend one cursor to Blood. The worker keeps only the
//! completed syntax rows until the account query has observed this file.

use std::borrow::Cow;
use std::panic::{AssertUnwindSafe, catch_unwind};

use thiserror::Error;
use tree_sitter::{Tree, TreeCursor, ffi::TSTreeCursor};

use crate::{LanguageRegistry, TypeScriptExtractor, ts_provider};

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SourceSite {
    pub start: usize,
    pub end: usize,
    pub group: usize,
    pub original: usize,
    pub role: u8,
    pub default_export: bool,
    pub top: bool,
    pub spelling_start: usize,
    pub spelling_end: usize,
    pub root_start: usize,
    pub root_end: usize,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ModuleSpan {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct NameSites {
    pub sites: Vec<SourceSite>,
    pub modules: Vec<ModuleSpan>,
    pub open_import: bool,
    pub broken: bool,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum NameSiteError {
    #[error("name-site walk cancelled")]
    Cancelled,
    #[error("name-site callback failed")]
    Callback,
    #[error("name-site walk failed (status {status}, trap {trap})")]
    Walk { status: u32, trap: i32 },
}

unsafe extern "C" {
    fn td_name_sites(
        cursor: *mut TSTreeCursor,
        source: *const u8,
        source_len: usize,
        words: *const u8,
        words_len: usize,
        ends: *const usize,
        count: usize,
        context: usize,
        check: unsafe extern "C" fn(usize) -> u32,
        finish: unsafe extern "C" fn(
            usize,
            *const SourceSite,
            usize,
            *const ModuleSpan,
            usize,
            bool,
        ) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// Markup and data are read by their words alone.
fn parse<'s>(
    parsers: &LanguageRegistry,
    path: &str,
    source: &'s str,
) -> Option<(Cow<'s, str>, Tree)> {
    let parser = parsers.extractor_for_file(path)?;
    if parser.indexes_configuration()
        || matches!(parser.language_name(), "Svelte" | "Astro" | "Markdown")
    {
        return None;
    }
    let parsed = parser.prepare_parse_source(source).ok()?;
    let tree = match parser.language_name() {
        "TypeScript" => {
            TypeScriptExtractor::parse_source(&parsed, path.rsplit('.').next().unwrap_or("ts"))
        }
        language => ts_provider::parse_extractor_source(
            &parser.retained_grammar_key(path),
            language,
            &parsed,
        ),
    }
    .ok()?;
    Some((parsed, tree))
}

struct Worker<'a> {
    proceed: &'a mut dyn FnMut() -> bool,
    batch: Option<Result<NameSites, NameSiteError>>,
}

unsafe extern "C" fn checkpoint(context: usize) -> u32 {
    // SAFETY: The walk borrows this worker exclusively until return.
    let worker = unsafe { &mut *(context as *mut Worker<'_>) };
    match catch_unwind(AssertUnwindSafe(&mut worker.proceed)) {
        Ok(true) if worker.batch.is_none() => return 1,
        Ok(false) => worker.batch = Some(Err(NameSiteError::Cancelled)),
        _ => worker.batch = Some(Err(NameSiteError::Callback)),
    }
    0
}

// SAFETY: Blood lends count initialized rows for this callback only.
unsafe fn copy_rows<T: Copy>(ptr: *const T, count: usize) -> Result<Vec<T>, NameSiteError> {
    if count == 0 {
        return Ok(Vec::new());
    }
    if ptr.is_null() || !ptr.is_aligned() || count > isize::MAX as usize / size_of::<T>() {
        return Err(NameSiteError::Callback);
    }
    Ok(unsafe { std::slice::from_raw_parts(ptr, count) }.to_vec())
}

unsafe extern "C" fn finish(
    context: usize,
    sites: *const SourceSite,
    site_count: usize,
    modules: *const ModuleSpan,
    module_count: usize,
    open_import: bool,
) -> u32 {
    // SAFETY: the same exclusive worker receives at most one complete batch.
    let worker = unsafe { &mut *(context as *mut Worker<'_>) };
    if worker.batch.is_some() {
        worker.batch = Some(Err(NameSiteError::Callback));
        return 0;
    }
    let result = catch_unwind(|| {
        // SAFETY: both vectors live in the calling Blood frame until we return.
        Ok(NameSites {
            sites: unsafe { copy_rows(sites, site_count)? },
            modules: unsafe { copy_rows(modules, module_count)? },
            open_import,
            broken: false,
        })
    })
    .unwrap_or(Err(NameSiteError::Callback));
    let ok = result.is_ok();
    worker.batch = Some(result);
    u32::from(ok)
}

pub fn name_sites(
    parsers: &LanguageRegistry,
    path: &str,
    source: &str,
    words: &[u8],
    ends: &[usize],
    proceed: &mut dyn FnMut() -> bool,
) -> Result<Option<NameSites>, NameSiteError> {
    if !catch_unwind(AssertUnwindSafe(&mut *proceed)).map_err(|_| NameSiteError::Callback)? {
        return Err(NameSiteError::Cancelled);
    }
    let Some((parsed, tree)) = parse(parsers, path, source) else {
        return Ok(None);
    };
    if tree.root_node().has_error() {
        return Ok(Some(NameSites {
            broken: true,
            ..NameSites::default()
        }));
    }
    let mut cursor = tree.walk().into_raw();
    let mut worker = Worker {
        proceed,
        batch: None,
    };
    // SAFETY: All inputs live through this synchronous walk. Reclaim the cursor
    // even if the visitor traps or a checkpoint rejects further work.
    let (status, trap) = unsafe {
        let status = td_name_sites(
            &mut cursor,
            parsed.as_ptr(),
            parsed.len(),
            words.as_ptr(),
            words.len(),
            ends.as_ptr(),
            ends.len(),
            std::ptr::from_mut(&mut worker) as usize,
            checkpoint,
            finish,
        );
        let trap = blood_last_trap_code();
        drop(TreeCursor::from_raw(cursor));
        (status, trap)
    };
    match (status, trap, worker.batch) {
        (1, 0, Some(Ok(batch))) => Ok(Some(batch)),
        (_, 0, Some(Err(error))) => Err(error),
        _ => Err(NameSiteError::Walk { status, trap }),
    }
}

#[cfg(test)]
mod tests;
