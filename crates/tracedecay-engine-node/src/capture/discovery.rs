//! Declaration names for discovery. Blood decides how many fit the budget.
use tracedecay_code_index::production::discover_declarations;

use super::Inputs;
use crate::tape::{Answer, Rows, Shape, Tape, flag, record};
use crate::{Control, Result, blood, native_error, production_error};

/// Room for the names of one call, as Blood charges them.
const MAX_NAME_BYTES: u64 = 8 * 1024 * 1024;

unsafe extern "C" {
    fn td_name_prefix(
        lengths: *const u64,
        len: usize,
        overhead: u64,
        remaining: *mut u64,
        remaining_len: usize,
    ) -> usize;
}

pub(crate) fn discover(inputs: Inputs, control: &Control) -> Result<Answer> {
    let files = inputs.rows()?;
    let readable = files
        .iter()
        .filter(|file| !file.oversized)
        .map(|file| Ok((file.path.text()?, file.text.text()?)))
        .collect::<Result<Vec<_>>>()?;
    let mut parsed = discover_declarations(&readable, control)
        .map_err(production_error)?
        .into_iter();
    let mut remaining = MAX_NAME_BYTES;
    let mut tape = Tape::default();
    let mut rows = Rows::default();
    for file in &files {
        control.checkpoint()?;
        let found = if file.oversized {
            None
        } else {
            parsed
                .next()
                .ok_or_else(|| native_error("missing discovery result"))?
        };
        let path = tape.text(file.path.text()?);
        let Some(found) = found else {
            let names = tape.texts::<&str>(&[]);
            let language = tape.optional(None);
            let cells = [path, names, flag(file.oversized), language];
            rows.push(&record(Shape::Discovery, &cells));
            continue;
        };
        let lengths = found
            .names
            .iter()
            .map(|name| name.len() as u64)
            .collect::<Vec<_>>();
        // SAFETY: Blood reads the lengths and updates the one budget word.
        let accepted = blood::checked(unsafe {
            td_name_prefix(
                lengths.as_ptr(),
                lengths.len(),
                size_of::<String>() as u64,
                &mut remaining,
                1,
            )
        })?;
        let names = tape.texts(&found.names[..accepted.min(lengths.len())]);
        let partial = flag(found.partial || accepted < lengths.len());
        let language = tape.text(&found.language);
        rows.push(&record(Shape::Discovery, &[path, names, partial, language]));
    }
    let rows = tape.list(&rows);
    tape.publish(&[rows])
}
