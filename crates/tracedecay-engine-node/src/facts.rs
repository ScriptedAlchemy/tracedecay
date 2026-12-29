//! Bounded read of the same sealed occurrences and relations used by impact.
//! Byte spans refer exclusively to the file digest returned with them.

use std::slice;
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
use crate::declarations::Anchor;
use crate::generation::NotRead;
use crate::selector::GenerationIndex;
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
        Ok(ImportRow {
            row,
            checked,
            statement: prepared
                .get(&row.logical_path)
                .filter(|_| checked)
                .and_then(|file| {
                    // A module load inside a function has no top-level statement.
                    // An unbound import already spans the entire expression.
                    file.import_statement(row.span).or_else(|| {
                        (row.namespace == ImportNamespaceV1::SideEffect
                            && file.file.language.as_ref().is_some_and(|language| {
                                matches!(
                                    language.as_str(),
                                    "typescript" | "tsx" | "javascript" | "astro" | "svelte"
                                )
                            }))
                        .then_some(row.span)
                    })
                }),
            target_path: target.as_ref().and_then(|target| target.path),
            target_symbol: target.and_then(|target| target.symbol),
        })
    }))
}

#[repr(C)]
#[derive(Default)]
struct FactInput {
    text: usize,
    symbols: usize,
    references: usize,
    imports: usize,
    admitted: bool,
}

unsafe extern "C" {
    fn td_fact_workspace(count: u64) -> usize;
    fn td_release_fact_workspace(address: usize);
    fn td_fact_rows(
        kind: u32,
        evidence: *const u64,
        count: usize,
        anchors: *const Anchor,
        symbols: usize,
        fits: *const u8,
        files: usize,
        selected: *mut u8,
        rows: usize,
    ) -> bool;
    fn td_plan_facts(
        files: *const FactInput,
        count: usize,
        pairs: *const u64,
        edges: usize,
        anchors: *const Anchor,
        symbols: usize,
        fits: *mut u8,
        len: usize,
        context: u64,
        check: u64,
    ) -> bool;
}

enum FactRows<'a> {
    Symbols,
    Relations(&'a [u64]),
    References(&'a [u64]),
}

impl FactRows<'_> {
    fn render<T>(
        self,
        anchors: &[Anchor],
        flags: &[u8],
        control: &Control,
        mut rows: impl Iterator<Item = T>,
        mut emit: impl FnMut(usize, T) -> Result<()>,
    ) -> Result<()> {
        let (kind, count) = match self {
            Self::Symbols => (1, anchors.len()),
            Self::Relations(pairs) => (2, pairs.len()),
            Self::References(slots) => (3, slots.len()),
        };
        let mut page = [0u8; 256];
        for start in (0..count).step_by(page.len()) {
            control.checkpoint()?;
            let len = (count - start).min(page.len());
            let range = start..start + len;
            let (evidence, symbols): (&[u64], _) = match self {
                Self::Symbols => (&[], &anchors[range]),
                Self::Relations(values) | Self::References(values) => (&values[range], anchors),
            };
            // SAFETY: the immutable evidence belongs to this generation and
            // Blood writes only the borrowed prefix of the local page.
            if !blood::checked(unsafe {
                td_fact_rows(
                    kind,
                    evidence.as_ptr(),
                    evidence.len(),
                    symbols.as_ptr(),
                    symbols.len(),
                    flags.as_ptr(),
                    flags.len(),
                    page.as_mut_ptr(),
                    len,
                )
            })? {
                return Err(native_error("invalid sealed fact evidence"));
            }
            for (offset, &selected) in page[..len].iter().enumerate() {
                let row = rows
                    .next()
                    .ok_or_else(|| native_error("missing sealed fact row"))?;
                if selected == 1 {
                    emit(start + offset, row)?;
                }
            }
        }
        if rows.next().is_some() {
            return Err(native_error("missing sealed fact evidence"));
        }
        Ok(())
    }
}

struct FactWorkspace {
    address: usize,
    count: usize,
}

impl FactWorkspace {
    fn new(count: usize) -> Result<Self> {
        if count == 0 {
            return Ok(Self {
                address: 0,
                count: 0,
            });
        }
        let requested = u64::try_from(count).map_err(native_error)?;
        // SAFETY: Blood allocates one zeroed block sized for these counts.
        let address = blood::checked(unsafe { td_fact_workspace(requested) })?;
        if address == 0 {
            return Err(native_error("cannot allocate generation fact workspace"));
        }
        Ok(Self { address, count })
    }

    fn parts(&mut self) -> (&mut [FactInput], &mut [u8]) {
        if self.count == 0 {
            return (&mut [], &mut []);
        }
        let costs = self.address as *mut FactInput;
        // SAFETY: Blood sized the zeroed block as count FactInput rows followed
        // by count flag bytes. The two regions are disjoint and tied to self.
        let flags = unsafe { costs.add(self.count) }.cast::<u8>();
        // SAFETY: both regions are initialized zeroed storage owned by self.
        unsafe {
            (
                slice::from_raw_parts_mut(costs, self.count),
                slice::from_raw_parts_mut(flags, self.count),
            )
        }
    }
}

impl Drop for FactWorkspace {
    fn drop(&mut self) {
        if self.address != 0 {
            // SAFETY: Blood owns the allocation and this workspace releases it once.
            unsafe { td_release_fact_workspace(self.address) }
        }
    }
}

// Admit or leave out each file as a unit. Truncating its census would silently
// turn ambiguous names into hits, so every file left out is named in the result.
pub(crate) fn read(
    index: &GenerationIndex,
    prepared: &Roster,
    control: &Control,
    resolve_imports: bool,
) -> Result<Facts> {
    let sealed = &index.sealed;
    let snapshot = &sealed.snapshot().files;
    let mut workspace = FactWorkspace::new(snapshot.len())?;
    let (costs, flags) = workspace.parts();
    for (file, row) in snapshot.iter().enumerate() {
        control.checkpoint()?;
        costs[file] = FactInput {
            text: row.logical_path.len(),
            admitted: index.admitted_file(file),
            ..FactInput::default()
        };
    }
    for (ordinal, row) in sealed.symbols().symbols.iter().enumerate() {
        control.checkpoint()?;
        let file = index
            .file_of(ordinal)
            .ok_or_else(|| native_error("missing sealed symbol span"))?;
        costs[file].symbols += 1;
        costs[file].text += snapshot[file].logical_path.len()
            + row.simple_name.len()
            + row.qualified_name.len()
            + row.signature.as_ref().map_or(0, String::len);
    }
    for row in index.unbound(control) {
        let (row, source) = row?;
        if let Some(file) = source.and_then(|id| index.file_of(id)) {
            costs[file].references += 1;
            costs[file].text += row.reference_name.len();
        }
    }
    let mut bindings = Vec::new();
    for import in self::imports(index, prepared, resolve_imports, control)? {
        control.checkpoint()?;
        let import = import?;
        let row = import.row;
        let file = index
            .file(&row.logical_path)
            .ok_or_else(|| native_error("sealed import names a missing file"))?;
        costs[file].imports += 1;
        costs[file].text += row.logical_path.len()
            + row.module_specifier.len()
            + import.target_path.map_or(0, str::len)
            + import
                .target_symbol
                .as_ref()
                .map_or(0, |id| id.as_str().len())
            + row.imported_name.as_ref().map_or(0, String::len);
        bindings.push((import, file));
    }

    let (pairs, _, anchors) = index.graph_inputs();
    // SAFETY: Blood borrows the immutable generation and fills one byte per file.
    let valid = blood::checked(unsafe {
        td_plan_facts(
            costs.as_ptr(),
            costs.len(),
            pairs.as_ptr(),
            pairs.len(),
            anchors.as_ptr(),
            anchors.len(),
            flags.as_mut_ptr(),
            flags.len(),
            control as *const Control as u64,
            blood::check_control as *const () as u64,
        )
    })?;
    control.checkpoint()?;
    if !valid {
        return Err(native_error("invalid generation fact plan"));
    }
    let fits = |file: usize| flags[file] == 1;
    let mut facts = Facts::default();
    for (file, row) in snapshot.iter().enumerate() {
        if fits(file) {
            facts.files.push(self::file(row)?);
        } else if costs[file].admitted {
            facts.not_read.push(NotRead {
                path: row.logical_path.clone(),
                reason: "its facts did not fit the 8 MiB transfer budget".to_owned(),
            });
        }
    }
    FactRows::Symbols.render(
        anchors,
        flags,
        control,
        sealed.symbols().symbols.iter(),
        |ordinal, row| {
            let (path, span) = index
                .location(ordinal)
                .ok_or_else(|| native_error("missing sealed symbol span"))?;
            let mut entry = symbol(row, path, span, index.tests.confirmed(ordinal));
            entry.potential_test = index.tests.potential(ordinal);
            facts.symbols.push(entry);
            Ok(())
        },
    )?;
    FactRows::Relations(pairs).render(
        anchors,
        flags,
        control,
        sealed.edges().iter(),
        |_, edge| {
            facts.relations.push(relation(edge)?);
            Ok(())
        },
    )?;
    FactRows::References(index.reference_slots()).render(
        anchors,
        flags,
        control,
        sealed.unresolved_references(),
        |_, (_, row)| {
            facts.unresolved.push(reference(row));
            Ok(())
        },
    )?;
    for (import, file) in bindings {
        control.checkpoint()?;
        if !fits(file) {
            continue;
        }
        let row = import.row;
        facts.imports.push(Import {
            path: row.logical_path.clone(),
            specifier: row.module_specifier.clone(),
            module_checked: import.checked,
            // The target can be a file this read left out. It still exists.
            target_path: import.target_path.map(str::to_owned),
            target_symbol: import.target_symbol.map(|id| id.to_string()),
            imported_name: row.imported_name.clone(),
            statement_start: import.statement.map(|span| span.start_byte as u32),
            statement_end: import.statement.map(|span| span.end_byte as u32),
            start_byte: row.span.start_byte as u32,
        });
    }
    Ok(facts)
}
