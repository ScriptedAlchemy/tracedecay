//! The catalog, syntax and import evidence behind a generation's facts.
//! Byte spans refer exclusively to the file digest returned with them.

use std::ffi::c_void;

use napi::Result;
use napi::bindgen_prelude::Uint32Array;
use napi_derive::napi;
use tracedecay_code_index::chunks::CodeIndexImportEvidenceV1;
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_code_index::lineage::LineageSymbolRecordV1;
use tracedecay_domain::{CodeSnapshotFileV1, SourceSpan, SymbolOccurrenceId};

use crate::capture::{PreparedFile, Roster};
use crate::selector::{Answer, GenerationIndex};
use crate::{Control, blood, native_error, production_error};

#[napi(object, object_from_js = false)]
pub struct Language {
    pub name: String,
    pub extensions: Vec<String>,
}

#[napi(object, object_from_js = false)]
pub struct Catalog {
    pub revision: String,
    pub languages: Vec<Language>,
}

#[napi]
pub fn catalog() -> Result<Catalog> {
    let registry = StaticLanguageRegistry::try_new().map_err(native_error)?;
    Ok(Catalog {
        revision: registry.registry_revision().to_string(),
        languages: registry
            .descriptors()
            .into_iter()
            .map(|descriptor| Language {
                name: descriptor.language.to_string(),
                extensions: descriptor.extensions.clone(),
            })
            .collect(),
    })
}

#[napi(object, object_from_js = false)]
pub struct File {
    pub path: String,
    pub digest: String,
    pub language: String,
}

#[napi(object, object_from_js = false)]
pub struct Symbol {
    pub id: String,
    pub identity: String,
    pub name: String,
    pub qualified_name: String,
    pub kind: String,
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub start_byte: u32,
    pub end_byte: u32,
    pub signature: Option<String>,
    pub visibility: String,
    pub test: bool,
}

/// The parsed tree of one indexed file. `nodes` holds five numbers per node in
/// preorder: `kind * 2 + named`, field, start byte, end byte and the row after
/// the subtree. Kinds and fields index `names`. A state other than `rows`
/// carries no nodes.
#[napi(object, object_from_js = false)]
pub struct Syntax {
    pub state: String,
    pub digest: Option<String>,
    pub names: Vec<String>,
    pub nodes: Uint32Array,
}

type FinishSyntax = unsafe extern "C" fn(
    *mut c_void,
    *const u8,
    usize,
    *const u8,
    usize,
    *const u64,
    usize,
    *const u32,
    usize,
) -> u32;

unsafe extern "C" {
    fn td_read_syntax(
        indexed: bool,
        language: *const u8,
        language_len: usize,
        source: *const u8,
        source_len: usize,
        job: usize,
        context: *mut c_void,
        finish: FinishSyntax,
    ) -> u32;
}

/// The state of a read or the text of its refusal, with the rows of a complete
/// tree. Blood never sends a prefix.
#[derive(Default)]
struct SyntaxRows {
    text: String,
    names: Vec<String>,
    nodes: Vec<u32>,
}

/// # Safety
/// A nonempty slice must stay initialized and unmodified for `'a`.
unsafe fn lent<'a, T>(start: *const T, len: usize) -> &'a [T] {
    if len == 0 {
        &[]
    } else {
        // SAFETY: the caller upholds this for every nonempty slice.
        unsafe { std::slice::from_raw_parts(start, len) }
    }
}

unsafe extern "C" fn finish_syntax(
    context: *mut c_void,
    text: *const u8,
    text_len: usize,
    names: *const u8,
    names_len: usize,
    ends: *const u64,
    ends_len: usize,
    nodes: *const u32,
    nodes_len: usize,
) -> u32 {
    // SAFETY: Blood lends the tables and `syntax` its rows for this one call.
    let (rows, text, names, ends, nodes) = unsafe {
        (
            &mut *context.cast::<SyntaxRows>(),
            lent(text, text_len),
            lent(names, names_len),
            lent(ends, ends_len),
            lent(nodes, nodes_len),
        )
    };
    let (Ok(text), Ok(names)) = (std::str::from_utf8(text), std::str::from_utf8(names)) else {
        return 0;
    };
    let mut start = 0;
    let names = ends
        .iter()
        .map(|&end| {
            let name = names.get(start..end as usize)?.to_owned();
            start = end as usize;
            Some(name)
        })
        .collect::<Option<Vec<_>>>();
    let Some(names) = names else { return 0 };
    *rows = SyntaxRows {
        text: text.to_owned(),
        names,
        nodes: nodes.to_vec(),
    };
    1
}

pub(crate) fn syntax(prepared: Option<&PreparedFile>, control: &Control) -> Result<Syntax> {
    let indexed =
        prepared.and_then(|row| Some((row, row.captured.as_ref()?, row.file.language.as_ref()?)));
    let file = match indexed {
        Some((_, captured, language)) => Some((
            language.as_str(),
            std::str::from_utf8(&captured.source_bytes).map_err(native_error)?,
        )),
        None => None,
    };
    let (language, source) = file.unwrap_or_default();
    let mut rows = SyntaxRows::default();
    // SAFETY: the texts, the rows and the job's cell all outlive this call.
    let status = blood::checked(unsafe {
        td_read_syntax(
            file.is_some(),
            language.as_ptr(),
            language.len(),
            source.as_ptr(),
            source.len(),
            control.cell.address(),
            std::ptr::from_mut(&mut rows).cast(),
            finish_syntax,
        )
    })?;
    match status {
        1 => {}
        2 => {
            control.checkpoint()?;
            return Err(native_error("syntax read stopped without a refusal"));
        }
        3 => return Err(native_error(rows.text)),
        _ => return Err(native_error("invalid Blood syntax read")),
    }
    let digest = indexed
        .filter(|_| !rows.nodes.is_empty())
        .map(|(row, ..)| row.file.content_digest.to_string());
    Ok(Syntax {
        state: rows.text,
        digest,
        names: rows.names,
        nodes: Uint32Array::new(rows.nodes),
    })
}

pub(crate) fn file(row: &CodeSnapshotFileV1) -> Result<File> {
    let language = row
        .language
        .as_ref()
        .ok_or_else(|| native_error("missing file language"))?;
    Ok(File {
        path: row.logical_path.clone(),
        digest: row.content_digest.to_string(),
        language: language.to_string(),
    })
}

pub(crate) fn symbol(
    row: &LineageSymbolRecordV1,
    path: &str,
    span: SourceSpan,
    test: bool,
) -> Symbol {
    Symbol {
        id: row.occurrence.to_string(),
        identity: row.identity.to_string(),
        name: row.simple_name.clone(),
        qualified_name: row.qualified_name.clone(),
        kind: row.kind.clone(),
        path: path.to_owned(),
        start_line: row.start_line + 1,
        end_line: row.start_line + row.line_span,
        start_byte: span.start_byte as u32,
        end_byte: span.end_byte as u32,
        signature: row.signature.clone(),
        visibility: row.visibility.clone(),
        test,
    }
}

pub(crate) struct ImportRow<'a> {
    pub row: &'a CodeIndexImportEvidenceV1,
    pub checked: bool,
    /// The language of a checked import and the statement around it.
    pub language: Option<&'a str>,
    pub enclosing: Option<SourceSpan>,
    pub target_path: Option<&'a str>,
    pub target_symbol: Option<SymbolOccurrenceId>,
}

/// Sealed import rows with their targets, when the caller asks to resolve them.
pub(crate) fn imports<'a>(
    index: &'a GenerationIndex,
    prepared: &'a Roster,
    resolve: bool,
    control: &'a Control,
) -> Result<impl Iterator<Item = Result<ImportRow<'a>>>> {
    let sealed = &index.sealed;
    let mut targets = if resolve && !sealed.imports().is_empty() {
        Some(sealed.import_targets(control).map_err(production_error)?)
    } else {
        None
    };
    Ok(sealed.imports().iter().map(move |row| {
        let target = targets
            .as_mut()
            .and_then(Iterator::next)
            .transpose()
            .map_err(production_error)?
            .flatten();
        let checked = target.is_some();
        let file = checked.then(|| prepared.get(&row.logical_path)).flatten();
        Ok(ImportRow {
            row,
            checked,
            language: file.and_then(|file| Some(file.file.language.as_ref()?.as_str())),
            enclosing: file.and_then(|file| file.import_statement(row.span)),
            target_path: target.as_ref().and_then(|target| target.path),
            target_symbol: target.and_then(|target| target.symbol),
        })
    }))
}

// Truncating a file's census would silently turn ambiguous names into hits, so
// a file is read whole or named as left out.
pub(crate) fn read(
    index: &GenerationIndex,
    prepared: &Roster,
    control: &Control,
    resolve_imports: bool,
) -> Result<Answer> {
    index.facts(prepared, resolve_imports, control)
}
