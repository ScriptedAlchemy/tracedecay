//! The catalog, syntax and import evidence behind a generation's facts.
//! Byte spans refer exclusively to the file digest returned with them.

use std::ffi::c_void;

use tracedecay_code_index::chunks::CodeIndexImportEvidenceV1;
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_code_index::lineage::LineageSymbolRecordV1;
use tracedecay_domain::{CodeSnapshotFileV1, SourceSpan, SymbolOccurrenceId};

use crate::capture::Roster;
use crate::selector::GenerationIndex;
use crate::tape::{ABSENT, Answer, Rows, Shape, Tape, flag, number, record};
use crate::{Control, Result, blood, native_error, production_error};

pub(crate) fn catalog() -> Result<Answer> {
    let registry = StaticLanguageRegistry::try_new().map_err(native_error)?;
    let mut tape = Tape::default();
    let mut languages = Rows::default();
    for descriptor in registry.descriptors() {
        let name = tape.text(descriptor.language.as_str());
        let extensions = tape.texts(&descriptor.extensions);
        languages.push(&record(Shape::Language, &[name, extensions]));
    }
    let revision = tape.text(registry.registry_revision().as_str());
    let languages = tape.list(&languages);
    tape.publish(&record(Shape::Catalog, &[revision, languages]))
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

/// The parsed tree of one indexed file. `nodes` holds five numbers per node in
/// preorder: `kind * 2 + named`, field, start byte, end byte and the row after
/// the subtree. Kinds and fields index `names`. A state other than `rows`
/// carries no nodes.
///
/// `indexed` is the position in the roster of a file that the index admits.
pub(crate) fn syntax(
    prepared: &Roster,
    indexed: Option<usize>,
    control: &Control,
) -> Result<Answer> {
    let files = prepared.files()?;
    let indexed =
        indexed.and_then(|file| Some((&files[file], files[file].file.language.as_ref()?)));
    let file = match indexed {
        Some((row, language)) => Some((
            language.as_str(),
            std::str::from_utf8(row.source).map_err(native_error)?,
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
        .map(|(row, ..)| row.file.content_digest.as_str());
    let mut tape = Tape::default();
    let cells = [
        tape.text(&rows.text),
        tape.texts(&rows.names),
        tape.words(rows.nodes),
        tape.optional(digest),
    ];
    tape.publish(&record(Shape::Syntax, &cells))
}

pub(crate) fn file(tape: &mut Tape, row: &CodeSnapshotFileV1) -> Result<Vec<u64>> {
    let language = row
        .language
        .as_ref()
        .ok_or_else(|| native_error("missing file language"))?;
    let cells = [
        tape.text(&row.logical_path),
        tape.text(row.content_digest.as_str()),
        tape.text(language.as_str()),
    ];
    Ok(record(Shape::File, &cells))
}

pub(crate) fn symbol(
    tape: &mut Tape,
    row: &LineageSymbolRecordV1,
    path: &str,
    span: SourceSpan,
    test: bool,
) -> Vec<u64> {
    let cells = [
        tape.text(row.occurrence.as_str()),
        tape.text(row.identity.as_str()),
        tape.text(&row.simple_name),
        tape.text(&row.qualified_name),
        tape.text(&row.kind),
        tape.text(path),
        number(row.start_line + 1),
        number(row.start_line + row.line_span),
        number(span.start_byte as u32),
        number(span.end_byte as u32),
        tape.text(&row.visibility),
        flag(test),
        tape.optional(row.signature.as_deref()),
        ABSENT,
    ];
    record(Shape::Symbol, &cells)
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
        let file = checked.then(|| index.file(&row.logical_path)).flatten();
        let enclosing = match file {
            Some(file) => prepared.import_statement(file, row.span)?,
            None => None,
        };
        let snapshot = &index.sealed.snapshot().files;
        Ok(ImportRow {
            row,
            checked,
            language: file.and_then(|file| Some(snapshot[file].language.as_ref()?.as_str())),
            enclosing,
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
