//! File and symbol impact. Blood selects, walks, bounds and lists. This side
//! borrows the sealed rows and hydrates the answer.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

use super::{Coverage, Generation};
use crate::declarations::{Anchor, Declaration, QueryWindow, SymbolLabel};
use crate::selector::GenerationIndex;
use crate::tape::{Answer as Published, Rows, Shape, Tape, number, record};
use crate::{Control, Result, blood, native_error};

unsafe extern "C" {
    fn td_impact(
        window: &QueryWindow<'_>,
        declarations: *const Declaration,
        declared: usize,
        labels: *const SymbolLabel,
        symbol_count: usize,
        pairs: *const u64,
        pairs_len: usize,
        classes: *const u8,
        classes_len: usize,
        anchors: *const Anchor,
        anchors_len: usize,
        tests: *const u64,
        tests_len: usize,
        control: usize,
        check: usize,
        context: usize,
        emit: usize,
    ) -> u32;
}

struct Impact {
    tape: Tape,
    coverage: Coverage,
    selection: &'static str,
    symbols: Rows,
    callers: Rows,
    tests: Rows,
}

struct Answer<'a> {
    index: &'a GenerationIndex,
    result: &'a mut Impact,
    error: Option<crate::Error>,
}

/// The path, name and line that identify a listed declaration. Blood lends
/// symbols as one-based slots.
fn key(index: &GenerationIndex, slot: usize) -> Option<(&str, &str, u32)> {
    let ordinal = slot.checked_sub(1)?;
    let (path, _) = index.location(ordinal)?;
    let row = index.sealed.symbols().symbols.get(ordinal)?;
    Some((
        path,
        row.simple_name.as_str(),
        row.start_line.saturating_add(1),
    ))
}

/// # Safety
/// A nonempty list must be initialized and live for this call.
unsafe fn entries(
    index: &GenerationIndex,
    tape: &mut Tape,
    slots: *const usize,
    len: usize,
) -> Result<Rows> {
    let slots = if len == 0 {
        // Empty Blood vectors may use null pointers.
        &[]
    } else {
        // SAFETY: guaranteed by the caller.
        unsafe { slice::from_raw_parts(slots, len) }
    };
    let mut rows = Rows::default();
    for &slot in slots {
        let (path, name, line) =
            key(index, slot).ok_or_else(|| native_error("invalid Blood impact ordinal"))?;
        let cells = [tape.text(path), tape.text(name), number(line)];
        rows.push(&record(Shape::Entry, &cells));
    }
    Ok(rows)
}

unsafe extern "C" fn emit(
    context: usize,
    selection: u32,
    limited: bool,
    symbols: *const usize,
    symbols_len: usize,
    callers: *const usize,
    callers_len: usize,
    tests: *const usize,
    tests_len: usize,
) -> u32 {
    // SAFETY: Blood calls back serially while `impact` holds the answer.
    let answer = unsafe { &mut *(context as *mut Answer<'_>) };
    let Answer {
        index,
        result,
        error,
    } = answer;
    let hydrated = catch_unwind(AssertUnwindSafe(|| -> Result<()> {
        result.selection = match selection {
            1 | 2 => "file",
            3 => "symbol_not_found",
            4 => "symbol",
            5 => "symbol_ambiguous",
            _ => return Err(native_error("invalid Blood impact selection")),
        };
        result.coverage.result_limit_reached |= limited;
        // SAFETY: Blood lends its completed lists until this callback returns.
        unsafe {
            result.symbols = entries(index, &mut result.tape, symbols, symbols_len)?;
            result.callers = entries(index, &mut result.tape, callers, callers_len)?;
            result.tests = entries(index, &mut result.tape, tests, tests_len)?;
        }
        Ok(())
    }))
    .unwrap_or_else(|_| Err(native_error("impact result provider panicked")));
    match hydrated {
        Ok(()) => 1,
        Err(cause) => {
            *error = Some(cause);
            0
        }
    }
}

fn answer(
    index: &GenerationIndex,
    window: &QueryWindow<'_>,
    control: &Control,
    result: &mut Impact,
) -> Result<()> {
    control.checkpoint()?;
    let declarations = index.declarations();
    let labels = index.labels();
    let (pairs, classes, anchors) = index.graph_inputs();
    let tests = index.tests.routes();
    let mut answer = Answer {
        index,
        result,
        error: None,
    };
    // SAFETY: every slice borrows the generation or the active selection, and
    // Blood retains neither them nor the answer after returning.
    let status = blood::checked(unsafe {
        td_impact(
            window,
            declarations.as_ptr(),
            declarations.len(),
            labels.as_ptr(),
            labels.len(),
            pairs.as_ptr(),
            pairs.len(),
            classes.as_ptr(),
            classes.len(),
            anchors.as_ptr(),
            anchors.len(),
            tests.as_ptr(),
            tests.len(),
            control as *const Control as usize,
            blood::check_control as *const () as usize,
            std::ptr::from_mut(&mut answer) as usize,
            emit as *const () as usize,
        )
    })?;
    if let Some(error) = answer.error {
        return Err(error);
    }
    match status {
        1 => Ok(()),
        2 => Err(native_error("invalid generation relation endpoint")),
        3 => Err(native_error(
            "sealed relation references an unavailable symbol anchor",
        )),
        4 => Err(native_error("invalid Blood graph view")),
        _ => {
            control.checkpoint()?;
            Err(native_error("Blood impact query failed"))
        }
    }
}

impl Generation {
    pub(crate) fn impact(
        &self,
        path: &str,
        name: Option<&str>,
        control: &Control,
    ) -> Result<Published> {
        let (generation, coverage) = self.report.coverage()?;
        let mut result = Impact {
            tape: Tape::default(),
            coverage,
            selection: "file_not_indexed",
            symbols: Rows::default(),
            callers: Rows::default(),
            tests: Rows::default(),
        };
        let mut digest = None;
        if let Some(index) = self.sealed.as_index()
            && let Some(file) = index.file(path).filter(|&id| index.admitted_file(id))
        {
            let listed = &index.sealed.snapshot().files[file];
            digest = Some(listed.content_digest.as_str());
            let file = u32::try_from(file).map_err(native_error)?;
            let window = QueryWindow::new(file, 0, name, false);
            answer(index, &window, control, &mut result)?;
        }
        let Impact { mut tape, .. } = result;
        let cells = [
            vec![
                tape.text(&generation),
                tape.text(path),
                tape.text(result.selection),
                tape.list(&result.symbols),
                tape.list(&result.callers),
                tape.list(&result.tests),
            ],
            result.coverage.cells(&mut tape),
            vec![tape.optional(digest)],
        ]
        .concat();
        tape.publish(&record(Shape::Impact, &cells))
    }
}
