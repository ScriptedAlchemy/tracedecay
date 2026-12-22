//! Bounded read of the same sealed occurrences and relations used by impact.
//! Byte spans refer exclusively to the sanitized file digest returned with them.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use napi::Result;
use napi::bindgen_prelude::Uint32Array;
use napi_derive::napi;
use tracedecay_code_index::chunks::{CodeIndexImportEvidenceV1, CodeIndexUnresolvedReferenceV1};
use tracedecay_code_index::extract::{SyntaxRead, syntax_rows};
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_code_index::lineage::LineageSymbolRecordV1;
use tracedecay_domain::{
    CanonicalRelationEdgeV1, SanitizedCodeFileV1, SnapshotFileDispositionV1, SourceSpan,
    SymbolOccurrenceId,
};

use crate::capture::PreparedFile;
use crate::selector::GenerationIndex;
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
pub fn catalog() -> Catalog {
    let registry = StaticLanguageRegistry::new();
    Catalog {
        revision: registry.registry_revision().to_string(),
        languages: registry
            .descriptors()
            .into_iter()
            .map(|descriptor| Language {
                name: descriptor.language.to_string(),
                extensions: descriptor.extensions.clone(),
            })
            .collect(),
    }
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
pub struct Facts {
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

pub(crate) fn syntax(
    prepared: &BTreeMap<String, PreparedFile>,
    path: &str,
    control: &Control,
) -> Result<Syntax> {
    let unread = |state: &str| Syntax {
        state: state.to_owned(),
        digest: None,
        names: Vec::new(),
        nodes: Uint32Array::new(Vec::new()),
    };
    let Some((row, captured, language)) = prepared
        .get(path)
        .and_then(|row| Some((row, row.captured.as_ref()?, row.file.language.as_ref()?)))
    else {
        return Ok(unread("not-indexed"));
    };
    let source = std::str::from_utf8(&captured.sanitized_bytes).map_err(native_error)?;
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

pub(crate) fn file(row: &SanitizedCodeFileV1) -> Result<File> {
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

/// Sealed import rows with their targets, when the caller asks to resolve them.
pub(crate) fn imports<'a>(
    index: &'a GenerationIndex,
    prepared: &'a BTreeMap<String, PreparedFile>,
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
        Ok(ImportRow {
            row,
            checked,
            statement: prepared
                .get(&row.logical_path)
                .filter(|_| checked)
                .and_then(|file| file.import_statement(row.span)),
            target_path: target.as_ref().and_then(|target| target.path),
            target_symbol: target.and_then(|target| target.symbol),
        })
    }))
}

// Refuse an oversized intermediate read as a unit. Truncating the census
// before selector resolution would silently turn ambiguous names into hits.
pub(crate) fn read(
    index: &GenerationIndex,
    prepared: &BTreeMap<String, PreparedFile>,
    control: &Control,
    resolve_imports: bool,
) -> Result<Facts> {
    let sealed = &index.sealed;
    let mut bytes = 8_usize * 1024 * 1024;
    let mut charge = |size: usize| -> Result<()> {
        control.checkpoint()?;
        bytes = bytes
            .checked_sub(size)
            .ok_or_else(|| native_error("sealed fact read exceeds the transfer budget"))?;
        Ok(())
    };
    let mut files = Vec::new();
    for row in &sealed.snapshot().files {
        if row.disposition != SnapshotFileDispositionV1::Present {
            continue;
        }
        charge(128 + row.logical_path.len())?;
        files.push(file(row)?);
    }
    let tests = index.tests(control)?;
    let mut symbols = Vec::new();
    for (ordinal, row) in sealed.symbols().symbols.iter().enumerate() {
        let (path, span) = index
            .location(ordinal)
            .ok_or_else(|| native_error("missing sealed symbol span"))?;
        charge(
            256 + path.len()
                + row.simple_name.len()
                + row.qualified_name.len()
                + row.signature.as_ref().map_or(0, String::len),
        )?;
        let mut entry = symbol(row, path, span, tests.contains(&ordinal));
        entry.potential_test = index
            .limited_test_roots
            .as_ref()
            .map(|flags| flags[ordinal]);
        symbols.push(entry);
    }
    let mut relations = Vec::new();
    for edge in sealed.edges() {
        charge(256)?;
        relations.push(relation(edge)?);
    }
    let mut unresolved = Vec::new();
    for row in index.unbound(control) {
        let row = row?;
        charge(160 + row.reference_name.len())?;
        unresolved.push(reference(row));
    }
    let mut imports = Vec::new();
    for import in self::imports(index, prepared, resolve_imports, control)? {
        let import = import?;
        let row = import.row;
        charge(
            192 + row.logical_path.len()
                + row.module_specifier.len()
                + import.target_path.map_or(0, str::len)
                + import
                    .target_symbol
                    .as_ref()
                    .map_or(0, |id| id.as_str().len())
                + row.imported_name.as_ref().map_or(0, String::len),
        )?;
        imports.push(Import {
            path: row.logical_path.clone(),
            specifier: row.module_specifier.clone(),
            module_checked: import.checked,
            target_path: import.target_path.map(str::to_owned),
            target_symbol: import.target_symbol.map(|id| id.to_string()),
            imported_name: row.imported_name.clone(),
            statement_start: import.statement.map(|span| span.start_byte as u32),
            statement_end: import.statement.map(|span| span.end_byte as u32),
            start_byte: row.span.start_byte as u32,
        });
    }
    Ok(Facts {
        files,
        symbols,
        relations,
        imports,
        unresolved,
    })
}
