//! Bounded read of the same sealed occurrences and relations used by impact.
//! Byte spans refer exclusively to the sanitized file digest returned with them.

use std::collections::{HashMap, HashSet};

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};
use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;
use tracedecay_code_index::test_attribution::GenerationTestJoinDispositionV1;
use tracedecay_domain::{SnapshotFileDispositionV1, SourceSpan};

use crate::{Control, native_error};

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
}

#[napi(object, object_from_js = false)]
pub struct Relation {
    pub source: String,
    pub target: String,
    pub kind: String,
    pub authority: String,
    pub start_byte: u32,
    pub end_byte: u32,
}

#[napi(object, object_from_js = false)]
pub struct Import {
    pub path: String,
    pub specifier: String,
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

// Refuse an oversized intermediate read as a unit. Truncating the census
// before selector resolution would silently turn ambiguous names into hits.
pub(crate) fn read(sealed: &CodeIndexPublishedGenerationV1, control: &Control) -> Result<Facts> {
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
    for file in &sealed.snapshot().files {
        if file.disposition != SnapshotFileDispositionV1::Present {
            continue;
        }
        let language = file
            .language
            .as_ref()
            .ok_or_else(|| native_error("missing file language"))?;
        charge(128 + file.logical_path.len())?;
        paths.insert(&file.file_occurrence_id, file.logical_path.as_str());
        files.push(File {
            path: file.logical_path.clone(),
            digest: file.content_digest.to_string(),
            language: language.to_string(),
        });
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
        symbols.push(Symbol {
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
            test: tests.contains(&row.occurrence),
        });
    }
    let mut relations = Vec::new();
    let mut bound = HashSet::new();
    for edge in sealed.edges() {
        charge(256)?;
        bound.insert((&edge.from_occurrence, edge.kind, edge.evidence_span));
        relations.push(Relation {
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
        });
    }
    let mut unresolved = Vec::new();
    for (_, reference) in sealed.unresolved_references() {
        control.checkpoint()?;
        if bound.contains(&(
            &reference.from_occurrence,
            reference.kind,
            reference.evidence_span,
        )) {
            continue;
        }
        charge(160 + reference.reference_name.len())?;
        let SourceSpan {
            start_byte,
            end_byte,
        } = reference.evidence_span;
        unresolved.push(Reference {
            source: reference.from_occurrence.to_string(),
            name: reference.reference_name.clone(),
            kind: reference.kind.as_str().to_owned(),
            start_byte: start_byte as u32,
            end_byte: end_byte as u32,
        });
    }
    let mut imports = Vec::new();
    for row in sealed.imports() {
        charge(64 + row.logical_path.len() + row.module_specifier.len())?;
        imports.push(Import {
            path: row.logical_path.clone(),
            specifier: row.module_specifier.clone(),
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
