//! Bounded read of the same sealed occurrences and relations used by impact.
//! Byte spans refer exclusively to the sanitized file digest returned with them.

use std::collections::{BTreeMap, HashMap, HashSet};

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::chunks::CodeIndexUnresolvedReferenceV1;
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_code_index::lineage::LineageSymbolRecordV1;
use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;
use tracedecay_code_index::test_attribution::GenerationTestJoinDispositionV1;
use tracedecay_domain::{
    CanonicalRelationEdgeV1, RelationEdgeKindV1, SanitizedCodeFileV1, SnapshotFileDispositionV1,
    SourceSpan, SymbolOccurrenceId,
};

use crate::capture::PreparedFile;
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

type ReferenceKey<'a> = (&'a SymbolOccurrenceId, RelationEdgeKindV1, SourceSpan);

pub(crate) fn bound_references<'a>(
    sealed: &'a CodeIndexPublishedGenerationV1,
    control: &Control,
) -> Result<HashSet<ReferenceKey<'a>>> {
    let mut bound = HashSet::new();
    for edge in sealed.edges() {
        control.checkpoint()?;
        bound.insert((&edge.from_occurrence, edge.kind, edge.evidence_span));
    }
    Ok(bound)
}

pub(crate) fn is_bound(
    bound: &HashSet<ReferenceKey<'_>>,
    row: &CodeIndexUnresolvedReferenceV1,
) -> bool {
    bound.contains(&(&row.from_occurrence, row.kind, row.evidence_span))
}

// Refuse an oversized intermediate read as a unit. Truncating the census
// before selector resolution would silently turn ambiguous names into hits.
pub(crate) fn read(
    sealed: &CodeIndexPublishedGenerationV1,
    prepared: &BTreeMap<String, PreparedFile>,
    control: &Control,
    resolve_imports: bool,
    test_attribution_limited: bool,
) -> Result<Facts> {
    let mut bytes = 8_usize * 1024 * 1024;
    let mut charge = |size: usize| -> Result<()> {
        control.checkpoint()?;
        bytes = bytes
            .checked_sub(size)
            .ok_or_else(|| native_error("sealed fact read exceeds the transfer budget"))?;
        Ok(())
    };
    let mut files = Vec::new();
    let mut paths = HashMap::new();
    for row in &sealed.snapshot().files {
        if row.disposition != SnapshotFileDispositionV1::Present {
            continue;
        }
        charge(128 + row.logical_path.len())?;
        paths.insert(&row.file_occurrence_id, row.logical_path.as_str());
        files.push(file(row)?);
    }
    let mut spans = HashMap::new();
    for chunk in sealed.chunks().chunks() {
        control.checkpoint()?;
        let anchor = &chunk.anchor;
        if let Some(id) = &anchor.symbol_occurrence_id {
            let path = paths
                .get(&anchor.file_occurrence_id)
                .ok_or_else(|| native_error("missing sealed file"))?;
            let (_, span) = spans.entry(id).or_insert((*path, anchor.source_span));
            span.start_byte = span.start_byte.min(anchor.source_span.start_byte);
            span.end_byte = span.end_byte.max(anchor.source_span.end_byte);
        }
    }
    let provider = sealed.test_attribution_read();
    let mut tests = HashSet::new();
    if let Some(evidence) = &provider.evidence {
        for record in &evidence.records {
            control.checkpoint()?;
            if matches!(
                record.disposition,
                GenerationTestJoinDispositionV1::Current { .. }
            ) {
                tests.insert(&record.attribution.test_occurrence);
            }
        }
    }
    let roots = test_attribution_limited
        .then(|| crate::generation::potential_test_roots(sealed, control))
        .transpose()?;
    let mut symbols = Vec::new();
    for row in &sealed.symbols().symbols {
        let &(path, span) = spans
            .get(&row.occurrence)
            .ok_or_else(|| native_error("missing sealed symbol span"))?;
        charge(
            256 + path.len()
                + row.simple_name.len()
                + row.qualified_name.len()
                + row.signature.as_ref().map_or(0, String::len),
        )?;
        let mut entry = symbol(row, path, span, tests.contains(&row.occurrence));
        entry.potential_test = roots.as_ref().map(|ids| ids.contains(&row.occurrence));
        symbols.push(entry);
    }
    let mut relations = Vec::new();
    let mut bound = HashSet::new();
    for edge in sealed.edges() {
        charge(256)?;
        bound.insert((&edge.from_occurrence, edge.kind, edge.evidence_span));
        relations.push(relation(edge)?);
    }
    let mut unresolved = Vec::new();
    for (_, row) in sealed.unresolved_references() {
        control.checkpoint()?;
        if is_bound(&bound, row) {
            continue;
        }
        charge(160 + row.reference_name.len())?;
        unresolved.push(reference(row));
    }
    let mut imports = Vec::new();
    let mut targets = if resolve_imports && !sealed.imports().is_empty() {
        Some(sealed.import_targets(control).map_err(production_error)?)
    } else {
        None
    };
    for row in sealed.imports() {
        let target = targets
            .as_mut()
            .and_then(Iterator::next)
            .transpose()
            .map_err(production_error)?
            .flatten();
        let module_checked = target.is_some();
        let statement = prepared
            .get(&row.logical_path)
            .filter(|_| module_checked)
            .and_then(|file| file.import_statement(row.span));
        let target_path = target.as_ref().and_then(|row| row.path);
        let target_symbol = target.and_then(|row| row.symbol);
        charge(
            192 + row.logical_path.len()
                + row.module_specifier.len()
                + target_path.map_or(0, str::len)
                + target_symbol.as_ref().map_or(0, |id| id.as_str().len())
                + row.imported_name.as_ref().map_or(0, String::len),
        )?;
        imports.push(Import {
            path: row.logical_path.clone(),
            specifier: row.module_specifier.clone(),
            module_checked,
            target_path: target_path.map(str::to_owned),
            target_symbol: target_symbol.map(|id| id.to_string()),
            imported_name: row.imported_name.clone(),
            statement_start: statement.map(|span| span.start_byte as u32),
            statement_end: statement.map(|span| span.end_byte as u32),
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
