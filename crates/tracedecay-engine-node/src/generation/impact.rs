//! File and symbol impact. Blood selects, walks, bounds and lists. This side
//! borrows the sealed rows, lends display labels and hydrates the answer.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

use napi::Result;

use super::{Entry, Generation, Impact};
use crate::declarations::Anchor;
use crate::selector::{GenerationIndex, Selector};
use crate::{Control, blood, native_error};

unsafe extern "C" {
    fn td_impact(
        named: bool,
        seeds: *const u32,
        seeds_len: usize,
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
        label: usize,
        emit: usize,
    ) -> u32;
}

struct Answer<'a> {
    index: &'a GenerationIndex,
    result: &'a mut Impact,
    error: Option<napi::Error>,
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

unsafe extern "C" fn label(context: usize, slot: usize, words: *mut u64, len: usize) -> u32 {
    // SAFETY: Blood calls back serially while `impact` holds the answer.
    let answer = unsafe { &mut *(context as *mut Answer<'_>) };
    let Some((_, name, line)) = key(answer.index, slot).filter(|_| !words.is_null() && len == 3)
    else {
        answer.error.get_or_insert_with(|| {
            native_error("sealed relation references an unavailable symbol anchor")
        });
        return 0;
    };
    // SAFETY: Blood lends three exclusive words for the duration of the call.
    // The name stays in the sealed generation until the walk returns.
    unsafe {
        words
            .cast::<[u64; 3]>()
            .write([name.as_ptr() as u64, name.len() as u64, line.into()]);
    }
    1
}

/// # Safety
/// A nonempty list must be initialized and live for this call.
unsafe fn entries(index: &GenerationIndex, slots: *const usize, len: usize) -> Result<Vec<Entry>> {
    let slots = if len == 0 {
        // Empty Blood vectors may use null pointers.
        &[]
    } else {
        // SAFETY: guaranteed by the caller.
        unsafe { slice::from_raw_parts(slots, len) }
    };
    slots
        .iter()
        .map(|&slot| {
            let (path, name, line) =
                key(index, slot).ok_or_else(|| native_error("invalid Blood impact ordinal"))?;
            Ok(Entry {
                path: path.to_owned(),
                name: name.to_owned(),
                line,
            })
        })
        .collect()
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
        }
        .to_owned();
        result.coverage.result_limit_reached |= limited;
        // SAFETY: Blood lends its completed lists until this callback returns.
        unsafe {
            result.symbols = entries(index, symbols, symbols_len)?;
            result.callers = entries(index, callers, callers_len)?;
            result.tests = entries(index, tests, tests_len)?;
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

/// Run the walk over `seeds`, the declarations the selector matched.
fn answer(
    index: &GenerationIndex,
    seeds: &[u32],
    named: bool,
    control: &Control,
    result: &mut Impact,
) -> Result<()> {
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
            named,
            seeds.as_ptr(),
            seeds.len(),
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
            label as *const () as usize,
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
    ) -> Result<Impact> {
        let (generation, coverage) = self.report.coverage()?;
        let mut result = Impact {
            generation,
            path: path.to_owned(),
            source_digest: None,
            selection: "file_not_indexed".to_owned(),
            symbols: Vec::new(),
            callers: Vec::new(),
            tests: Vec::new(),
            coverage,
        };
        let Some(index) = self.sealed.as_index() else {
            return Ok(result);
        };
        let Some(file) = self
            .prepared
            .get(path)
            .map(|row| &row.file)
            .filter(|_| index.admitted(path))
        else {
            return Ok(result);
        };
        result.source_digest = Some(file.content_digest.to_string());

        // The display cap never restricts ambiguity checks or traversal seeds.
        let selector = Selector {
            path: Some(path.to_owned()),
            name: name.map(str::to_owned),
            line: None,
        };
        index.with_candidates(&selector, None, usize::MAX, control, |seeds, _| {
            answer(index, seeds, name.is_some(), control, &mut result)
        })?;
        Ok(result)
    }
}
