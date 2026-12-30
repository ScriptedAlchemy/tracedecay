//! The catalog, syntax and import evidence behind a generation's facts.
//! Byte spans refer exclusively to the file digest returned with them.

use tracedecay_code_index::chunks::CodeIndexImportEvidenceV1;
use tracedecay_code_index::lineage::LineageSymbolRecordV1;
use tracedecay_domain::{CodeSnapshotFileV1, SourceSpan, SymbolOccurrenceId};

use crate::capture::Roster;
use crate::selector::GenerationIndex;
use crate::tape::{ABSENT, Answer, Shape, Tape, flag, number, record};
use crate::{Control, Result, blood, native_error, production_error};

unsafe extern "C" {
    fn td_catalog(answer: &mut u64) -> bool;
}

pub(crate) fn catalog() -> Result<Answer> {
    let mut answer = 0;
    // SAFETY: Blood writes the one handle, and this value becomes its owner.
    blood::checked(unsafe { td_catalog(&mut answer) })?;
    Answer::adopt(answer)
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
