//! The sealed declaration directory is allocated, ordered and queried by Blood.
//! Names stay in the extraction records. Only ordinal batches cross the ABI.
use std::slice;
use std::sync::Arc;

use napi::Result;
use tracedecay_code_index::lineage::LineageSymbolRecordV1;

use crate::selector::LineRange;
use crate::{Control, blood, native_error};

#[repr(C)]
struct Declaration {
    id: u32,
    file: u32,
    start: u32,
    span: u32,
}

#[repr(C)]
pub(crate) struct Positioned {
    row: Declaration,
    rank: u32,
    offset: u64,
}

impl Positioned {
    pub(crate) fn new(
        id: usize,
        row: &LineageSymbolRecordV1,
        file: usize,
        rank: u32,
        offset: u64,
    ) -> Result<Self> {
        Ok(Self {
            row: Declaration {
                id: u32::try_from(id).map_err(native_error)?,
                file: u32::try_from(file).map_err(native_error)?,
                start: row.start_line,
                span: row.line_span,
            },
            rank,
            offset,
        })
    }
}

#[repr(C)]
pub(crate) struct QueryWindow {
    pub file: u32,
    pub line: u32,
    pub limit: usize,
    pub restricted: bool,
}

unsafe extern "C" {
    fn td_declarations(rows: *mut Positioned, count: usize) -> usize;
    fn td_release_declarations(table: *mut Declaration);
    fn td_candidates(
        rows: *const Declaration,
        count: usize,
        query: &QueryWindow,
        ranges: *const LineRange,
        len: usize,
        context: usize,
        names: usize,
        emit: usize,
    ) -> u32;
}

pub(crate) struct Directory {
    address: usize,
    count: usize,
}

impl Directory {
    pub(crate) fn seal(mut rows: Vec<Positioned>) -> Result<Self> {
        let count = rows.len();
        let address = if count == 0 {
            0
        } else {
            // SAFETY: Blood sorts the exclusive slice and retains only its own allocation.
            let address = blood::checked(unsafe { td_declarations(rows.as_mut_ptr(), count) })?;
            if address == 0 {
                return Err(native_error("cannot allocate declaration directory"));
            }
            address
        };
        Ok(Self { address, count })
    }

    pub(crate) fn bytes(&self) -> usize {
        self.count * size_of::<Declaration>()
    }

    pub(crate) fn select(
        &self,
        symbols: &[Arc<LineageSymbolRecordV1>],
        name: Option<&str>,
        window: QueryWindow,
        ranges: &[LineRange],
        control: &Control,
    ) -> Result<(Vec<usize>, usize)> {
        control.checkpoint()?;
        let mut search = Search {
            symbols,
            name,
            control,
            error: None,
            result: None,
        };
        // SAFETY: the generation owns the immutable table and all callbacks
        // finish on this stack before the search or range slice expires.
        let status = blood::checked(unsafe {
            td_candidates(
                self.address as *const Declaration,
                self.count,
                &window,
                ranges.as_ptr(),
                ranges.len(),
                std::ptr::from_mut(&mut search) as usize,
                names as *const () as usize,
                emit as *const () as usize,
            )
        })?;
        if let Some(error) = search.error {
            return Err(error);
        }
        match (status, search.result) {
            (1, Some(result)) => Ok(result),
            _ => Err(native_error("invalid Blood declaration selection")),
        }
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        if self.address != 0 {
            // SAFETY: this unique handle outlives every query borrowing its table.
            unsafe { td_release_declarations(self.address as *mut Declaration) }
        }
    }
}

struct Search<'a> {
    symbols: &'a [Arc<LineageSymbolRecordV1>],
    name: Option<&'a str>,
    control: &'a Control,
    error: Option<napi::Error>,
    result: Option<(Vec<usize>, usize)>,
}

unsafe extern "C" fn names(context: usize, ids: *mut u32, len: usize) -> u32 {
    // SAFETY: the synchronous callback has exclusive access to this search.
    let search = unsafe { &mut *(context as *mut Search<'_>) };
    if let Err(error) = search.control.checkpoint() {
        search.error = Some(error);
        return 0;
    }
    if len == 0 {
        return 1;
    }
    if ids.is_null() || len > 256 {
        return 0;
    }
    if let Some(name) = search.name {
        // SAFETY: Blood lends the initialized prefix of its scratch batch.
        for id in unsafe { slice::from_raw_parts_mut(ids, len) } {
            let Some(row) = search.symbols.get(*id as usize) else {
                return 0;
            };
            if row.simple_name != name && row.qualified_name != name {
                *id = u32::MAX;
            }
        }
    }
    1
}

unsafe extern "C" fn emit(context: usize, ids: *const u32, len: usize, total: usize) -> u32 {
    // SAFETY: Blood lends the final prefix only for the duration of this call.
    let search = unsafe { &mut *(context as *mut Search<'_>) };
    if len > total || total > search.symbols.len() || (len != 0 && ids.is_null()) {
        return 0;
    }
    let ids = if len == 0 {
        &[]
    } else {
        // SAFETY: all len entries have been initialized by select_declarations.
        unsafe { slice::from_raw_parts(ids, len) }
    };
    if ids.iter().any(|&id| id as usize >= search.symbols.len()) {
        return 0;
    }
    search.result = Some((ids.iter().map(|&id| id as usize).collect(), total));
    1
}
