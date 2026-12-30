//! The catalog, syntax and import evidence behind a generation's facts.
//! Byte spans refer exclusively to the file digest returned with them.

use napi::Result;
use napi::bindgen_prelude::Uint32Array;
use napi_derive::napi;
use tracedecay_code_index::chunks::CodeIndexImportEvidenceV1;
use tracedecay_code_index::extract::{SyntaxFailure, read_syntax};
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_code_index::lineage::LineageSymbolRecordV1;
use tracedecay_domain::{CodeSnapshotFileV1, SourceSpan, SymbolOccurrenceId};

use crate::capture::Roster;
use crate::selector::{Answer, GenerationIndex};
use crate::{Control, native_error, production_error};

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

/// `indexed` is the position in the roster of a file that the index admits.
pub(crate) fn syntax(
    prepared: &Roster,
    indexed: Option<usize>,
    control: &Control,
) -> Result<Syntax> {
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
    let admitted = || control.checkpoint().is_ok();
    let read = read_syntax(file, &admitted).map_err(|failure| match failure {
        SyntaxFailure::Interrupted => control
            .checkpoint()
            .err()
            .unwrap_or_else(|| native_error("syntax read stopped without a refusal")),
        SyntaxFailure::Parse(error) => native_error(error),
        SyntaxFailure::Failed(reason) => native_error(reason),
    })?;
    let digest = match (&read.rows, indexed) {
        (Some(_), Some((row, ..))) => Some(row.file.content_digest.to_string()),
        _ => None,
    };
    let rows = read.rows.unwrap_or_default();
    Ok(Syntax {
        state: read.state,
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
