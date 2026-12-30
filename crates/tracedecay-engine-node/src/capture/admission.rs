//! Reads JS source rows into Blood in the order of their paths.
use napi::bindgen_prelude::{Array, JsObjectValue, Object};
use napi::{JsString, Result};
use tracedecay_code_index::extract::MAX_EXTRACTION_SOURCE_BYTES;
use tracedecay_domain::ContentDigest;

use super::{
    MAX_PATH_BYTES, MAX_SOURCE_BYTES, OVERSIZED, SourceFile, Text, address, owned_string,
    validate_path,
};
use crate::{blood, invalid_input, native_error};

const NEW: u32 = 1;
const RETAINED: u32 = 3;

unsafe extern "C" {
    fn td_roster_fits(fresh: u64, retained: u64) -> bool;
    fn td_source_slot(
        files: *const SourceFile,
        files_len: usize,
        path: *const Text,
        path_len: usize,
    ) -> usize;
    fn td_charge_source(remaining: *mut u64, len: usize, bytes: u64, limit: u64) -> u32;
    fn td_open_source(
        kind: u32,
        rank: u32,
        ranked: bool,
        path: *const u8,
        path_len: usize,
        text: *const u8,
        text_len: usize,
        address: usize,
        file: *mut SourceFile,
        file_len: usize,
    ) -> bool;
}

pub(crate) fn source_files(
    files: Array<'_>,
    retained: Option<Array<'_>>,
) -> Result<Vec<SourceFile>> {
    let fresh = files.len();
    let reused = retained.as_ref().map_or(0, Array::len);
    // SAFETY: both arguments are plain counts.
    if !blood::checked(unsafe { td_roster_fits(fresh.into(), reused.into()) })? {
        return Err(invalid_input("source roster exceeds 512 files"));
    }
    let mut ordered = Vec::with_capacity((fresh + reused) as usize);
    let mut remaining = MAX_SOURCE_BYTES as u64;
    for index in 0..fresh {
        admit(&files, index, Some(&mut remaining), &mut ordered)?;
    }
    if let Some(files) = &retained {
        for index in 0..reused {
            admit(files, index, None, &mut ordered)?;
        }
    }
    Ok(ordered)
}

/// Admit one row. Only a new source, which has a budget, brings its text.
fn admit(
    files: &Array<'_>,
    index: u32,
    remaining: Option<&mut u64>,
    ordered: &mut Vec<SourceFile>,
) -> Result<()> {
    let row = files
        .get::<Object<'_>>(index)?
        .ok_or_else(|| invalid_input("source roster contains a missing row"))?;
    let path = owned_string(row.get_named_property("path")?, MAX_PATH_BYTES)?;
    validate_path(&path)?;
    let wanted = Text {
        address: path.as_ptr() as usize,
        length: path.len(),
    };
    // SAFETY: Blood reads the listed paths and this one during the call.
    let slot =
        blood::checked(unsafe { td_source_slot(ordered.as_ptr(), ordered.len(), &wanted, 1) })?;
    if slot == usize::MAX {
        return Err(invalid_input("source roster contains a duplicate path"));
    }
    let (kind, text) = match remaining {
        None => {
            let digest = owned_string(row.get_named_property("digest")?, 71)?;
            let digest = ContentDigest::new(digest).map_err(invalid_input)?;
            (RETAINED, digest.as_str().to_owned())
        }
        Some(remaining) => {
            let source = row.get_named_property::<JsString<'_>>("source")?;
            let bytes = source.utf8_len()? as u64;
            // SAFETY: Blood updates the one budget word during the call.
            match blood::checked(unsafe {
                td_charge_source(remaining, 1, bytes, MAX_EXTRACTION_SOURCE_BYTES as u64)
            })? {
                NEW => (NEW, source.into_utf8()?.into_owned()?),
                OVERSIZED => (OVERSIZED, String::new()),
                _ => return Err(invalid_input("source exceeds the 8 MiB roster limit")),
            }
        }
    };
    let rank = row.get_named_property::<Option<u32>>("pathRank")?;
    let mut file = SourceFile::default();
    // SAFETY: Blood copies both texts and makes `file` their first owner.
    if !blood::checked(unsafe {
        td_open_source(
            kind,
            rank.unwrap_or_default(),
            rank.is_some(),
            path.as_ptr(),
            path.len(),
            text.as_ptr(),
            text.len(),
            address as *const () as usize,
            &mut file,
            1,
        )
    })? {
        return Err(native_error("cannot allocate a source file"));
    }
    ordered.insert(slot, file);
    Ok(())
}
