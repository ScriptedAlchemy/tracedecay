//! The sealed declaration directory is allocated, ordered and queried by Blood.
//! Source bytes and chunk spans are borrowed during sealing. Queries borrow names by ordinal.
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;
use std::sync::Arc;

use napi::Result;
use tracedecay_code_index::extract::is_declaration_kind;
use tracedecay_code_index::lineage::LineageSymbolRecordV1;
use tracedecay_domain::SourceSpan;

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
struct FileEntry {
    rank: u32,
    admitted: u32,
}

#[repr(C)]
pub(crate) struct Anchor {
    file_slot: u32,
    start: u32,
    end: u32,
    site_slot: u32,
    after_last: u32,
}

impl Anchor {
    pub(crate) fn file(&self) -> usize {
        (self.file_slot - 1) as usize
    }
    pub(crate) fn span(&self) -> SourceSpan {
        SourceSpan {
            start_byte: self.start.into(),
            end_byte: self.end.into(),
        }
    }
    pub(crate) fn renderable(&self) -> bool {
        self.site_slot != 0
    }
    pub(crate) fn has_site(&self, span: SourceSpan) -> bool {
        self.renderable()
            && span.start_byte > u64::from(self.start)
            && span.end_byte < u64::from(self.end)
            && span.start_byte >= u64::from(self.site_slot)
            && (self.after_last == 0 || span.start_byte < u64::from(self.after_last))
    }
}

#[repr(C)]
pub(crate) struct SymbolInfo {
    start: u32,
    span: u32,
    simple_units: u32,
    qualified_units: u32,
    declaration: bool,
}

impl From<&LineageSymbolRecordV1> for SymbolInfo {
    fn from(row: &LineageSymbolRecordV1) -> Self {
        Self {
            start: row.start_line,
            span: row.line_span,
            simple_units: row.simple_name.encode_utf16().take(513).count() as u32,
            qualified_units: row.qualified_name.encode_utf16().take(2049).count() as u32,
            declaration: is_declaration_kind(&row.kind),
        }
    }
}

#[repr(C)]
pub(crate) struct Chunk {
    id: u32,
    start: u32,
    end: u32,
}

impl Chunk {
    pub(crate) fn new(id: usize, span: SourceSpan) -> Result<Self> {
        Ok(Self {
            id: u32::try_from(id).map_err(native_error)?,
            start: u32::try_from(span.start_byte).map_err(native_error)?,
            end: u32::try_from(span.end_byte).map_err(native_error)?,
        })
    }
}

pub(crate) struct Layout {
    address: usize,
    files: usize,
    symbols: usize,
}

impl Layout {
    pub(crate) fn new(files: usize, symbols: usize) -> Result<Self> {
        // SAFETY: Blood validates the counts and returns one zeroed allocation.
        let address = blood::checked(unsafe { td_layout(files, symbols) })?;
        if address == 0 {
            return Err(native_error("cannot allocate generation layout"));
        }
        Ok(Self {
            address,
            files,
            symbols,
        })
    }

    fn entries(&self) -> *mut FileEntry {
        self.address as *mut FileEntry
    }
    fn anchors(&self) -> *mut Anchor {
        self.entries().wrapping_add(self.files).cast()
    }

    pub(crate) fn bytes(&self) -> usize {
        self.files * size_of::<FileEntry>() + self.symbols * size_of::<Anchor>()
    }

    pub(crate) fn source(
        &mut self,
        file: usize,
        rank: u32,
        bytes: Option<&[u8]>,
        chunks: &[Chunk],
        symbols: &[SymbolInfo],
    ) -> Result<()> {
        let source = bytes.unwrap_or_default();
        // SAFETY: exclusive construction access, with disjoint file and anchor
        // regions. No source, chunk or symbol pointer survives the call.
        let status = blood::checked(unsafe {
            td_source(
                self.entries(),
                self.files,
                self.anchors(),
                self.symbols,
                file,
                rank,
                bytes.is_some(),
                source.as_ptr(),
                source.len(),
                chunks.as_ptr(),
                chunks.len(),
                symbols.as_ptr(),
                symbols.len(),
            )
        })?;
        if status != 1 {
            return Err(native_error("invalid sealed source anchors"));
        }
        Ok(())
    }

    fn file(&self, id: usize) -> &FileEntry {
        // SAFETY: the file prefix has exactly self.files initialized entries.
        &(unsafe { slice::from_raw_parts(self.entries(), self.files) })[id]
    }
    pub(crate) fn rank(&self, id: usize) -> u32 {
        self.file(id).rank
    }
    pub(crate) fn admitted(&self, id: usize) -> bool {
        self.file(id).admitted == 1
    }

    pub(crate) fn anchor_slots(&self) -> &[Anchor] {
        // SAFETY: the zeroed suffix contains one slot per symbol, including missing anchors.
        unsafe { slice::from_raw_parts(self.anchors(), self.symbols) }
    }

    pub(crate) fn anchor(&self, id: usize) -> Option<&Anchor> {
        self.anchor_slots().get(id).filter(|row| row.file_slot != 0)
    }
}

impl Drop for Layout {
    fn drop(&mut self) {
        // SAFETY: a unique generation drops its layout after its last read.
        unsafe { td_release_layout(self.address) }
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
    fn td_layout(files: usize, symbols: usize) -> usize;
    fn td_release_layout(address: usize);
    fn td_source(
        files: *mut FileEntry,
        file_count: usize,
        anchors: *mut Anchor,
        anchor_count: usize,
        file: usize,
        rank: u32,
        admitted: bool,
        source: *const u8,
        source_len: usize,
        chunks: *const Chunk,
        chunk_count: usize,
        symbols: *const SymbolInfo,
        count: usize,
    ) -> u32;
    fn td_declarations(
        files: *const FileEntry,
        file_count: usize,
        anchors: *const Anchor,
        anchor_count: usize,
        symbols: *const SymbolInfo,
        count: usize,
        result: *mut usize,
        len: usize,
    ) -> u32;
    fn td_release_declarations(table: *mut Declaration);
    fn td_groups(ids: *mut u32, len: usize, context: usize, visit: usize) -> bool;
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
    pub(crate) fn seal(layout: &Layout, symbols: &[SymbolInfo]) -> Result<Self> {
        let mut result = [0; 2];
        // SAFETY: Blood borrows the completed layout and returns a separate directory.
        let status = blood::checked(unsafe {
            td_declarations(
                layout.entries(),
                layout.files,
                layout.anchors(),
                layout.symbols,
                symbols.as_ptr(),
                symbols.len(),
                result.as_mut_ptr(),
                result.len(),
            )
        })?;
        let [address, count] = result;
        if status != 1 || count > symbols.len() || (address == 0) != (count == 0) {
            return Err(native_error("invalid declaration directory"));
        }
        Ok(Self { address, count })
    }

    pub(crate) fn bytes(&self) -> usize {
        self.count * size_of::<Declaration>()
    }

    pub(crate) fn select<T, F: FnOnce(&mut [u32], usize) -> Result<T>>(
        &self,
        symbols: &[Arc<LineageSymbolRecordV1>],
        name: Option<&str>,
        window: QueryWindow,
        ranges: &[LineRange],
        control: &Control,
        consume: F,
    ) -> Result<T> {
        control.checkpoint()?;
        let mut search = Search::<T, F> {
            symbols,
            name,
            control,
            error: None,
            consume: Some(consume),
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
                names::<T, F> as *const () as usize,
                emit::<T, F> as *const () as usize,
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

pub(crate) enum GroupAction {
    Admit,
    Callers,
    Imports,
}

pub(crate) fn groups(
    ids: &mut [u32],
    mut visit: impl FnMut(GroupAction, usize) -> Result<bool>,
) -> Result<()> {
    struct Context<'a> {
        visit: &'a mut dyn FnMut(GroupAction, usize) -> Result<bool>,
        error: Option<napi::Error>,
    }
    unsafe extern "C" fn dispatch(context: usize, phase: u32, id: u32) -> u32 {
        // SAFETY: the group driver calls synchronously with its borrowed context.
        let ctx = unsafe { &mut *(context as *mut Context<'_>) };
        let action = match phase {
            1 => GroupAction::Admit,
            2 => GroupAction::Callers,
            3 => GroupAction::Imports,
            _ => return 0,
        };
        match catch_unwind(AssertUnwindSafe(|| (ctx.visit)(action, id as usize)))
            .unwrap_or_else(|_| Err(native_error("group provider panicked")))
        {
            Ok(true) => 1,
            Ok(false) => 2,
            Err(error) => {
                ctx.error = Some(error);
                0
            }
        }
    }
    let mut ctx = Context {
        visit: &mut visit,
        error: None,
    };
    // SAFETY: only Blood mutates the candidate slice during dispatch.
    let ok = blood::checked(unsafe {
        td_groups(
            ids.as_mut_ptr(),
            ids.len(),
            std::ptr::from_mut(&mut ctx) as usize,
            dispatch as *const () as usize,
        )
    })?;
    if ok {
        Ok(())
    } else {
        Err(ctx
            .error
            .unwrap_or_else(|| native_error("invalid group selection")))
    }
}

struct Search<'a, T, F> {
    symbols: &'a [Arc<LineageSymbolRecordV1>],
    name: Option<&'a str>,
    control: &'a Control,
    error: Option<napi::Error>,
    consume: Option<F>,
    result: Option<T>,
}

unsafe extern "C" fn names<T, F>(context: usize, ids: *mut u32, len: usize) -> u32 {
    // SAFETY: the synchronous callback has exclusive access to this search.
    let search = unsafe { &mut *(context as *mut Search<'_, T, F>) };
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

unsafe extern "C" fn emit<T, F: FnOnce(&mut [u32], usize) -> Result<T>>(
    context: usize,
    ids: *mut u32,
    len: usize,
    total: usize,
) -> u32 {
    // SAFETY: Blood lends the final prefix only for the duration of this call.
    let search = unsafe { &mut *(context as *mut Search<'_, T, F>) };
    if len > total || total > search.symbols.len() || (len != 0 && ids.is_null()) {
        return 0;
    }
    let ids = if len == 0 {
        &mut []
    } else {
        // SAFETY: the final prefix is exclusively borrowed until emit returns.
        unsafe { slice::from_raw_parts_mut(ids, len) }
    };
    if ids.iter().any(|&id| id as usize >= search.symbols.len()) {
        return 0;
    }
    let Some(consume) = search.consume.take() else {
        return 0;
    };
    match catch_unwind(AssertUnwindSafe(|| consume(ids, total)))
        .unwrap_or_else(|_| Err(native_error("declaration consumer panicked")))
    {
        Ok(value) => {
            search.result = Some(value);
            1
        }
        Err(error) => {
            search.error = Some(error);
            0
        }
    }
}

#[repr(C)]
pub(crate) struct Site {
    pub source: usize,
    pub kind: u64,
    pub start: u64,
    pub end: u64,
}

#[repr(C)]
pub(crate) struct RelationInput {
    pub site: Site,
    pub target: usize,
    pub authority: u32,
    pub role: u32,
}

unsafe extern "C" {
    fn td_evidence_storage(edges: usize, references: usize) -> usize;
    fn td_bind_sites(
        symbols: usize,
        edges: *const RelationInput,
        edges_len: usize,
        references: *const Site,
        references_len: usize,
        rows: *mut u64,
        rows_len: usize,
        classes: *mut u8,
        classes_len: usize,
        context: u64,
        check: u64,
        pending: *mut usize,
        pending_len: usize,
    ) -> u32;
}

pub(crate) struct EvidenceTable {
    address: usize,
    edges: usize,
    len: usize,
}

impl EvidenceTable {
    pub(crate) fn bind(
        symbols: usize,
        edges: &[RelationInput],
        references: &[Site],
        control: &Control,
    ) -> Result<(Self, u32)> {
        let len = edges
            .len()
            .checked_add(references.len())
            .filter(|n| *n <= (isize::MAX as usize - edges.len()) / size_of::<u64>())
            .ok_or_else(|| native_error("evidence table too large"))?;
        // SAFETY: Blood allocates the word prefix and a class byte per edge.
        let address =
            blood::checked(unsafe { td_evidence_storage(edges.len(), references.len()) })?;
        if address == 0 {
            return Err(native_error("cannot allocate generation evidence"));
        }
        let table = Self {
            address,
            edges: edges.len(),
            len,
        };
        let mut pending = 0;
        // SAFETY: only the join can write the new allocation. All inputs remain
        // borrowed through the callback and Drop retires even a partial result.
        let status = blood::checked(unsafe {
            td_bind_sites(
                symbols,
                edges.as_ptr(),
                edges.len(),
                references.as_ptr(),
                references.len(),
                address as *mut u64,
                len,
                table.classes_ptr(),
                edges.len(),
                control as *const Control as u64,
                blood::check_control as *const () as u64,
                &mut pending,
                1,
            )
        })?;
        control.checkpoint()?;
        if status != 1 || pending > references.len() {
            return Err(native_error("invalid generation evidence join"));
        }
        Ok((table, u32::try_from(pending).map_err(native_error)?))
    }

    pub(crate) fn bytes(&self) -> usize {
        self.len.max(1) * size_of::<u64>() + self.edges
    }

    fn classes_ptr(&self) -> *mut u8 {
        (self.address as *mut u64)
            .wrapping_add(self.len.max(1))
            .cast()
    }

    pub(crate) fn classes(&self) -> &[u8] {
        // SAFETY: binding wrote the trailing class byte for each canonical edge.
        unsafe { slice::from_raw_parts(self.classes_ptr(), self.edges) }
    }

    pub(crate) fn pairs(&self) -> &[u64] {
        &self.rows()[..self.edges]
    }

    fn rows(&self) -> &[u64] {
        // SAFETY: the completed table is immutable for this generation's lifetime.
        unsafe { slice::from_raw_parts(self.address as *const u64, self.len) }
    }

    pub(crate) fn endpoints(&self) -> impl Iterator<Item = (Option<usize>, Option<usize>)> {
        self.pairs().iter().map(|&pair| {
            (
                (pair as u32 as usize).checked_sub(1),
                ((pair >> 32) as usize).checked_sub(1),
            )
        })
    }

    pub(crate) fn reference_slots(&self) -> &[u64] {
        &self.rows()[self.edges..]
    }

    pub(crate) fn references(&self) -> impl Iterator<Item = Option<Option<usize>>> {
        self.reference_slots()
            .iter()
            .map(|&slot| (slot != u64::MAX).then(|| (slot as usize).checked_sub(1)))
    }
}

impl Drop for EvidenceTable {
    fn drop(&mut self) {
        // SAFETY: both tables use Blood's IndexMemory allocator.
        unsafe { td_release_layout(self.address) }
    }
}
