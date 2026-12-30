//! Declaration names for discovery. Blood decides how many fit the budget.
use tracedecay_code_index::production::discover_declarations;

use super::{MAX_SOURCE_BYTES, OVERSIZED, SourceFile};
use crate::tape::{Answer, Rows, Shape, Tape, flag, record};
use crate::{Control, Result, blood, native_error, production_error};

unsafe extern "C" {
    fn td_name_prefix(
        lengths: *const u64,
        len: usize,
        overhead: u64,
        remaining: *mut u64,
        remaining_len: usize,
    ) -> usize;
}

pub(crate) fn discover(files: Vec<SourceFile>, control: &Control) -> Result<Answer> {
    let readable = files
        .iter()
        .filter(|file| file.kind != OVERSIZED)
        .map(|file| Ok((file.path.text()?, file.text.text()?)))
        .collect::<Result<Vec<_>>>()?;
    let mut parsed = discover_declarations(&readable, control)
        .map_err(production_error)?
        .into_iter();
    let mut remaining = MAX_SOURCE_BYTES as u64;
    let mut tape = Tape::default();
    let mut rows = Rows::default();
    for file in &files {
        control.checkpoint()?;
        let oversized = file.kind == OVERSIZED;
        let found = if oversized {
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
            let cells = [path, names, flag(oversized), language];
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
