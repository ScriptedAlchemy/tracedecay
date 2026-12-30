//! Bounded read of the same sealed occurrences and relations used by impact.
//! Byte spans refer exclusively to the file digest returned with them.

mod transfer;

use std::time::{Duration, Instant};

use napi::Result;
use napi::bindgen_prelude::Uint32Array;
use napi_derive::napi;
use tracedecay_code_index::ImportNamespaceV1;
use tracedecay_code_index::chunks::{CodeIndexImportEvidenceV1, CodeIndexUnresolvedReferenceV1};
use tracedecay_code_index::extract::{SyntaxRead, syntax_rows};
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_code_index::lineage::LineageSymbolRecordV1;
use tracedecay_domain::{
    CanonicalRelationEdgeV1, CodeSnapshotFileV1, SourceSpan, SymbolOccurrenceId,
};

use crate::capture::{PreparedFile, Roster};
use crate::generation::NotRead;
use crate::selector::GenerationIndex;
use crate::{Control, blood, native_error, production_error};
pub(crate) use transfer::read;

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
    // Only available when the transitive join was too expensive. This is
    // an exclusion for negative evidence, never proof of test reachability.
    pub potential_test: Option<bool>,
}

#[napi(object, object_from_js = false)]
pub struct Relation {
    pub source: String,
    pub target: String,
    pub kind: String,
    pub authority: String,
    pub start_byte: u32,
    pub end_byte: u32,
    pub name: Option<String>,
}

#[napi(object, object_from_js = false)]
pub struct Import {
    pub path: String,
    pub specifier: String,
    pub module_checked: bool,
    pub target_path: Option<String>,
    pub target_symbol: Option<String>,
    pub imported_name: Option<String>,
    pub statement_start: Option<u32>,
    pub statement_end: Option<u32>,
    pub start_byte: u32,
}

#[napi(object, object_from_js = false)]
pub struct Reference {
    pub source: String,
    pub name: String,
    pub kind: String,
    pub start_byte: u32,
    pub end_byte: u32,
}

#[napi(object, object_from_js = false)]
#[derive(Default)]
pub struct Facts {
    /// Indexed files left out of this read because they did not fit.
    pub not_read: Vec<NotRead>,
    pub files: Vec<File>,
    pub symbols: Vec<Symbol>,
    pub relations: Vec<Relation>,
    pub imports: Vec<Import>,
    pub unresolved: Vec<Reference>,
}

// One file at a time. The largest admitted source stays well inside both.
const MAX_SYNTAX_NODES: usize = 400_000;
const MAX_SYNTAX_TIME: Duration = Duration::from_secs(5);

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

pub(crate) fn syntax(prepared: Option<&PreparedFile>, control: &Control) -> Result<Syntax> {
    let unread = |state: &str| Syntax {
        state: state.to_owned(),
        digest: None,
        names: Vec::new(),
        nodes: Uint32Array::new(Vec::new()),
    };
    let Some((row, captured, language)) =
        prepared.and_then(|row| Some((row, row.captured.as_ref()?, row.file.language.as_ref()?)))
    else {
        return Ok(unread("not-indexed"));
    };
    let source = std::str::from_utf8(&captured.source_bytes).map_err(native_error)?;
    let started = Instant::now();
    let proceed = || control.checkpoint().is_ok() && started.elapsed() < MAX_SYNTAX_TIME;
    let Some(read) = syntax_rows(source, language, MAX_SYNTAX_NODES, &proceed) else {
        return Ok(unread("unsupported"));
    };
    let read = read.map_err(native_error)?;
    control.checkpoint()?;
    Ok(match read {
        SyntaxRead::Rows(rows) => Syntax {
            state: "rows".to_owned(),
            digest: Some(row.file.content_digest.to_string()),
            names: rows.names,
            nodes: Uint32Array::new(rows.nodes),
        },
        SyntaxRead::TooLarge => unread("too-large"),
        SyntaxRead::Stopped => unread("timed-out"),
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
        potential_test: None,
    }
}

pub(crate) fn relation(edge: &CanonicalRelationEdgeV1) -> Result<Relation> {
    Ok(Relation {
        source: edge.from_occurrence.to_string(),
        target: edge.to_occurrence.to_string(),
        kind: edge.kind.as_str().to_owned(),
        authority: serde_json::to_value(edge.authority)
            .map_err(native_error)?
            .as_str()
            .ok_or_else(|| native_error("invalid relation authority"))?
            .to_owned(),
        start_byte: edge.evidence_span.start_byte as u32,
        end_byte: edge.evidence_span.end_byte as u32,
        name: None,
    })
}

pub(crate) fn reference(row: &CodeIndexUnresolvedReferenceV1) -> Reference {
    Reference {
        source: row.from_occurrence.to_string(),
        name: row.reference_name.clone(),
        kind: row.kind.as_str().to_owned(),
        start_byte: row.evidence_span.start_byte as u32,
        end_byte: row.evidence_span.end_byte as u32,
    }
}

pub(crate) struct ImportRow<'a> {
    pub row: &'a CodeIndexImportEvidenceV1,
    pub checked: bool,
    pub statement: Option<SourceSpan>,
    pub target_path: Option<&'a str>,
    pub target_symbol: Option<SymbolOccurrenceId>,
}

unsafe extern "C" {
    fn td_import_statement(
        enclosed: bool,
        side_effect: bool,
        language: *const u8,
        len: usize,
    ) -> u32;
}

/// The statement Blood shows for a checked import.
fn statement(file: &PreparedFile, row: &CodeIndexImportEvidenceV1) -> Result<Option<SourceSpan>> {
    let enclosing = file.import_statement(row.span);
    let language = file.file.language.as_ref().map_or("", |id| id.as_str());
    // SAFETY: Blood borrows the language bytes only for this call.
    match blood::checked(unsafe {
        td_import_statement(
            enclosing.is_some(),
            row.namespace == ImportNamespaceV1::SideEffect,
            language.as_ptr(),
            language.len(),
        )
    })? {
        0 => Ok(None),
        1 => Ok(enclosing),
        2 => Ok(Some(row.span)),
        _ => Err(native_error("invalid Blood import statement")),
    }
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
        let statement = match checked.then(|| prepared.get(&row.logical_path)).flatten() {
            Some(file) => statement(file, row)?,
            None => None,
        };
        Ok(ImportRow {
            row,
            checked,
            statement,
            target_path: target.as_ref().and_then(|target| target.path),
            target_symbol: target.and_then(|target| target.symbol),
        })
    }))
}
