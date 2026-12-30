//! Observes sealed rows for Blood's fact transfer and renders the ones it
//! selects. Blood owns paging, per-file accounting, the transfer budget,
//! omission and emission order.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

use napi::Result;
use tracedecay_code_index::chunks::CodeIndexUnresolvedReferenceV1;
use tracedecay_domain::CodeSnapshotFileV1;

use super::{Facts, Import, ImportRow};
use crate::capture::Roster;
use crate::declarations::Anchor;
use crate::generation::NotRead;
use crate::selector::GenerationIndex;
use crate::{Control, blood, native_error};

// The row kinds of fact_transfer.blood.
const FILES: u32 = 1;
const LEFT_OUT: u32 = 2;
const SYMBOLS: u32 = 3;
const RELATIONS: u32 = 4;
const REFERENCES: u32 = 5;
const IMPORTS: u32 = 6;

/// The strings of one row by UTF-8 length. Blood charges them.
#[repr(C)]
#[derive(Default)]
struct Observation {
    slot: u64,
    name: u64,
    qualifier: u64,
    detail: u64,
    target: u64,
    admitted: bool,
}

unsafe extern "C" {
    fn td_read_facts(
        files: u64,
        symbols: u64,
        relations: u64,
        references: u64,
        imports: u64,
        anchors: *const Anchor,
        anchor_count: usize,
        pairs: *const u64,
        pair_count: usize,
        slots: *const u64,
        slot_count: usize,
        context: u64,
        check: u64,
        measure: u64,
        emit: u64,
    ) -> bool;
}

struct Host<'a> {
    index: &'a GenerationIndex,
    control: &'a Control,
    references: Vec<&'a CodeIndexUnresolvedReferenceV1>,
    /// Imports not yet measured. Resolving their targets is sequential.
    pending: Box<dyn Iterator<Item = Result<ImportRow<'a>>> + 'a>,
    imports: Vec<ImportRow<'a>>,
    facts: Facts,
    error: Option<napi::Error>,
}

fn length(text: &str) -> u64 {
    text.len() as u64
}

fn missing() -> napi::Error {
    native_error("missing sealed fact row")
}

impl<'a> Host<'a> {
    // Neither an error nor a panic may unwind through Blood.
    fn answer(&mut self, work: impl FnOnce(&mut Self) -> Result<()>) -> u32 {
        match catch_unwind(AssertUnwindSafe(|| work(self)))
            .unwrap_or_else(|_| Err(native_error("fact provider panicked")))
        {
            Ok(()) => 1,
            Err(error) => {
                self.error.get_or_insert(error);
                0
            }
        }
    }

    fn file_row(&self, ordinal: usize) -> Result<&'a CodeSnapshotFileV1> {
        let files = &self.index.sealed.snapshot().files;
        files.get(ordinal).ok_or_else(missing)
    }

    fn measure(&mut self, kind: u32, start: usize, rows: &mut [Observation]) -> Result<()> {
        let index = self.index;
        for (ordinal, out) in (start..).zip(rows) {
            *out = match kind {
                FILES => Observation {
                    name: length(&self.file_row(ordinal)?.logical_path),
                    admitted: index.admitted_file(ordinal),
                    ..Observation::default()
                },
                SYMBOLS => {
                    let symbols = &index.sealed.symbols().symbols;
                    let row = symbols.get(ordinal).ok_or_else(missing)?;
                    Observation {
                        name: length(&row.simple_name),
                        qualifier: length(&row.qualified_name),
                        detail: row.signature.as_deref().map_or(0, length),
                        ..Observation::default()
                    }
                }
                REFERENCES => {
                    let row = self.references.get(ordinal).ok_or_else(missing)?;
                    Observation {
                        name: length(&row.reference_name),
                        ..Observation::default()
                    }
                }
                IMPORTS => {
                    let import = self.pending.next().ok_or_else(missing)??;
                    let row = import.row;
                    let file = index
                        .file(&row.logical_path)
                        .ok_or_else(|| native_error("sealed import names a missing file"))?;
                    let observation = Observation {
                        slot: file as u64 + 1,
                        name: row.imported_name.as_deref().map_or(0, length),
                        qualifier: length(&row.module_specifier),
                        detail: import.target_path.map_or(0, length),
                        target: import
                            .target_symbol
                            .as_ref()
                            .map_or(0, |id| length(id.as_str())),
                        admitted: false,
                    };
                    self.imports.push(import);
                    observation
                }
                _ => return Err(native_error("unknown fact row kind")),
            };
        }
        Ok(())
    }

    fn emit(&mut self, kind: u32, ordinals: &[u64]) -> Result<()> {
        let index = self.index;
        let sealed = &index.sealed;
        for &ordinal in ordinals {
            let ordinal = ordinal as usize;
            match kind {
                FILES => {
                    let row = self.file_row(ordinal)?;
                    self.facts.files.push(super::file(row)?);
                }
                LEFT_OUT => {
                    let path = self.file_row(ordinal)?.logical_path.clone();
                    self.facts.not_read.push(NotRead {
                        path,
                        reason: "its facts did not fit the 8 MiB transfer budget".to_owned(),
                    });
                }
                SYMBOLS => {
                    let row = sealed.symbols().symbols.get(ordinal).ok_or_else(missing)?;
                    let (path, span) = index
                        .location(ordinal)
                        .ok_or_else(|| native_error("missing sealed symbol span"))?;
                    let mut entry = super::symbol(row, path, span, index.tests.confirmed(ordinal));
                    entry.potential_test = index.tests.potential(ordinal);
                    self.facts.symbols.push(entry);
                }
                RELATIONS => {
                    let edge = sealed.edges().get(ordinal).ok_or_else(missing)?;
                    self.facts.relations.push(super::relation(edge)?);
                }
                REFERENCES => {
                    let row = self.references.get(ordinal).ok_or_else(missing)?;
                    self.facts.unresolved.push(super::reference(row));
                }
                IMPORTS => {
                    let import = self.imports.get(ordinal).ok_or_else(missing)?;
                    let row = import.row;
                    self.facts.imports.push(Import {
                        path: row.logical_path.clone(),
                        specifier: row.module_specifier.clone(),
                        module_checked: import.checked,
                        // The target can be a file this read left out. It still exists.
                        target_path: import.target_path.map(str::to_owned),
                        target_symbol: import.target_symbol.as_ref().map(ToString::to_string),
                        imported_name: row.imported_name.clone(),
                        statement_start: import.statement.map(|span| span.start_byte as u32),
                        statement_end: import.statement.map(|span| span.end_byte as u32),
                        start_byte: row.span.start_byte as u32,
                    });
                }
                _ => return Err(native_error("unknown fact row kind")),
            }
        }
        Ok(())
    }
}

// `read` lends its Host to one synchronous call, and Blood calls these three
// one at a time on that thread.
unsafe fn host<'h, 'a>(context: u64) -> &'h mut Host<'a> {
    // SAFETY: the caller is one of those callbacks.
    unsafe { &mut *(context as *mut Host<'a>) }
}

unsafe extern "C" fn check(context: u64) -> u32 {
    // SAFETY: see `host`.
    let host = unsafe { host(context) };
    host.answer(|host| host.control.checkpoint())
}

unsafe extern "C" fn measure(
    context: u64,
    kind: u32,
    start: u64,
    rows: *mut Observation,
    len: usize,
) -> u32 {
    // SAFETY: see `host`. Blood lends a nonempty initialized page for this call.
    let (host, rows) = unsafe { (host(context), slice::from_raw_parts_mut(rows, len)) };
    host.answer(|host| host.measure(kind, start as usize, rows))
}

unsafe extern "C" fn emit(context: u64, kind: u32, ordinals: *const u64, len: usize) -> u32 {
    // SAFETY: see `host`. Blood lends a nonempty selection for this call.
    let (host, ordinals) = unsafe { (host(context), slice::from_raw_parts(ordinals, len)) };
    host.answer(|host| host.emit(kind, ordinals))
}

// Truncating a file's census would silently turn ambiguous names into hits, so
// a file is read whole or named as left out.
pub(crate) fn read(
    index: &GenerationIndex,
    prepared: &Roster,
    control: &Control,
    resolve_imports: bool,
) -> Result<Facts> {
    let sealed = &index.sealed;
    let mut host = Host {
        index,
        control,
        references: sealed.unresolved_references().map(|(_, row)| row).collect(),
        pending: Box::new(super::imports(index, prepared, resolve_imports, control)?),
        imports: Vec::new(),
        facts: Facts::default(),
        error: None,
    };
    let (pairs, _, anchors) = index.graph_inputs();
    let slots = index.reference_slots();
    // SAFETY: Blood borrows the immutable generation and calls the providers
    // only before it returns.
    let complete = blood::checked(unsafe {
        td_read_facts(
            sealed.snapshot().files.len() as u64,
            sealed.symbols().symbols.len() as u64,
            sealed.edges().len() as u64,
            host.references.len() as u64,
            sealed.imports().len() as u64,
            anchors.as_ptr(),
            anchors.len(),
            pairs.as_ptr(),
            pairs.len(),
            slots.as_ptr(),
            slots.len(),
            &raw mut host as u64,
            check as *const () as u64,
            measure as *const () as u64,
            emit as *const () as u64,
        )
    })?;
    match host.error {
        Some(error) => Err(error),
        None if complete => Ok(host.facts),
        None => Err(native_error("invalid sealed fact evidence")),
    }
}
