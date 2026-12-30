//! Declaration names for discovery. Blood decides how many fit the budget.
use napi::Result;
use tracedecay_code_index::production::discover_declarations;

use super::Inputs;
use crate::{Control, blood, native_error, production_error};

#[napi_derive::napi(object, object_from_js = false)]
pub struct DiscoveryFile {
    pub path: String,
    pub language: Option<String>,
    pub names: Vec<String>,
    pub partial: bool,
}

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

pub(crate) fn discover(inputs: Inputs, control: &Control) -> Result<Vec<DiscoveryFile>> {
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
    let mut rows = Vec::with_capacity(files.len());
    for file in &files {
        control.checkpoint()?;
        let mut row = DiscoveryFile {
            path: file.path.text()?.to_owned(),
            language: None,
            names: Vec::new(),
            partial: file.oversized,
        };
        if !row.partial
            && let Some(found) = parsed
                .next()
                .ok_or_else(|| native_error("missing discovery result"))?
        {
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
            row.language = Some(found.language);
            row.partial = found.partial || accepted < lengths.len();
            row.names = found.names;
            row.names.truncate(accepted);
        }
        rows.push(row);
    }
    Ok(rows)
}
