//! The synchronous boundary between a Blood graph and its sealed rows.
//!
//! Blood owns every table and scratch buffer. Callbacks fill lent storage
//! with sealed evidence, lend declaration text and consume a reach report.
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

use napi::Result;

use super::{Graph, ImportFact, Node, Rows, Walk};
use crate::declarations::Anchor;
use crate::selector::SelectionHost;
use crate::{Control, native_error};

unsafe extern "C" {
    pub(super) fn td_open_graph(
        view: *const GraphView,
        pairs: *const u64,
        pairs_len: usize,
        classes: *const u8,
        classes_len: usize,
        anchors: *const Anchor,
        anchors_len: usize,
        context: u64,
        check: u64,
        graph: *mut GraphState,
    ) -> u32;
    pub(super) fn td_attach_imports(
        graph: *mut GraphState,
        len: usize,
        provider: u64,
        fill: u64,
        anchors: *const Anchor,
        anchors_len: usize,
        modules: bool,
        context: u64,
        check: u64,
    ) -> u32;
    pub(super) fn td_close_graph(graph: *mut GraphState);
    pub(super) fn td_graph_query(
        incoming: bool,
        pairs: *const u64,
        pairs_len: usize,
        selected: *const u32,
        selected_len: usize,
        imports: *const ImportLink,
        imports_len: usize,
        context: u64,
        check: u64,
        query: u64,
    ) -> u32;
    pub(super) fn td_walk(
        input: *const WalkInput,
        base: u64,
        offsets: *const usize,
        offsets_len: usize,
        ids: *mut usize,
        ids_len: usize,
        pairs: *const u64,
        pairs_len: usize,
        selected: *const u32,
        selected_len: usize,
        imports: *const ImportLink,
        imports_len: usize,
        anchors: *const Anchor,
        anchors_len: usize,
        context: u64,
        seeds: u64,
        describe: u64,
        titles: u64,
        check: u64,
        finish: u64,
    ) -> u32;
    pub(super) fn td_selection_report(
        host: &SelectionHost,
        step: *const SelectionWalk,
        tests: *const u64,
        tests_len: usize,
        base: u64,
        offsets: *const usize,
        offsets_len: usize,
        ids: *mut usize,
        ids_len: usize,
        pairs: *const u64,
        pairs_len: usize,
        selected: *const u32,
        selected_len: usize,
        imports: *const ImportLink,
        imports_len: usize,
        anchors: *const Anchor,
        anchors_len: usize,
        context: u64,
        describe: u64,
        titles: u64,
        check: u64,
        storage: *mut u64,
        storage_len: usize,
    ) -> u32;
}

#[repr(C)]
pub(super) struct GraphView {
    pub(super) near: usize,
    pub(super) reference: usize,
    pub(super) kind: u32,
    pub(super) incoming: bool,
    pub(super) anchored: bool,
}

/// Written only by Blood. A zero member source means no file membership.
#[repr(C)]
#[derive(Default)]
pub(super) struct GraphState {
    selected: usize,
    selected_count: usize,
    imports: usize,
    import_count: usize,
    pub(super) member_source: u64,
    pub(super) member_target: u64,
    pub(super) incoming: bool,
    pub(super) dependencies: bool,
}

impl GraphState {
    pub(super) fn selected(&self) -> &[u32] {
        if self.selected_count == 0 {
            return &[];
        }
        // SAFETY: Blood initialized the table and releases it only on close.
        unsafe { slice::from_raw_parts(self.selected as *const u32, self.selected_count) }
    }

    pub(super) fn imports(&self) -> &[ImportLink] {
        if self.import_count == 0 {
            return &[];
        }
        // SAFETY: Blood initialized the table and releases it only on close.
        unsafe { slice::from_raw_parts(self.imports as *const ImportLink, self.import_count) }
    }
}

impl Drop for GraphState {
    fn drop(&mut self) {
        // SAFETY: every borrow of either table ended before the state.
        unsafe { td_close_graph(self) }
    }
}

#[repr(C)]
pub(super) struct ImportLink {
    pub(super) source: u64,
    pub(super) target: u64,
    pub(super) ordinal: usize,
    pub(super) start: u64,
    forwards: bool,
    pub(super) named: bool,
}

#[repr(C)]
pub(super) struct WalkInput {
    pub(super) report: u32,
    pub(super) depth: u32,
    pub(super) budget: usize,
    pub(super) seeds: usize,
    pub(super) argument: u64,
    pub(super) incoming: bool,
    pub(super) dependencies: bool,
}

/// One walk from a single symbol that Blood admits into a selection.
#[repr(C)]
pub(super) struct SelectionWalk {
    pub(super) seed: usize,
    pub(super) argument: u64,
    pub(super) budget: usize,
    pub(super) report: u32,
    pub(super) direct: bool,
    pub(super) incoming: bool,
    pub(super) dependencies: bool,
}

/// Blood supplies the varying endpoint and its file key for this row.
#[repr(C)]
pub(super) struct EdgeKey {
    id: usize,
    ordinal: usize,
    node: u64,
    file: u64,
    start: u64,
    end: u64,
    rank: u32,
    authority: u32,
    imported: bool,
}

#[repr(C)]
pub(super) struct Spelling {
    address: usize,
    length: usize,
}

#[repr(C)]
pub(super) struct Visit {
    pub(super) key: u64,
    pub(super) hops: u64,
}

pub(super) struct ImportSource<'a> {
    pub(super) rows: &'a mut dyn Iterator<Item = Result<ImportFact>>,
    pub(super) error: Option<napi::Error>,
}

pub(super) struct Query<'g, 'a, F, T> {
    pub(super) graph: &'g Graph<'a>,
    pub(super) checkpoint: Checkpoint<'g>,
    pub(super) run: Option<F>,
    pub(super) result: Option<Result<T>>,
}

/// The sealed evidence any walk may ask about.
pub(super) struct Cursor<'g, 'a> {
    pub(super) graph: &'g Graph<'a>,
    pub(super) checkpoint: Checkpoint<'g>,
}

/// A reach report also borrows its seeds and hands the visits back. The
/// cursor comes first so that evidence callbacks can share its address.
#[repr(C)]
pub(super) struct ReachCursor<'g, 'a> {
    pub(super) cursor: Cursor<'g, 'a>,
    pub(super) seeds: &'g mut dyn Iterator<Item = Node>,
    pub(super) complete: &'g mut dyn FnMut(Walk<'_>) -> Result<()>,
}

pub(super) struct Checkpoint<'a> {
    control: &'a Control,
    pub(super) error: Option<napi::Error>,
}

impl<'a> Checkpoint<'a> {
    pub(super) fn new(control: &'a Control) -> Self {
        Self {
            control,
            error: None,
        }
    }

    fn check(&mut self) -> u32 {
        match self.control.checkpoint() {
            Ok(()) => 1,
            Err(error) => {
                self.error = Some(error);
                0
            }
        }
    }
}

// Neither a panic nor an error may cross the C boundary. Blood sees only
// a refusal, and the caller recovers the cause after the export returns.
fn settle(
    error: &mut Option<napi::Error>,
    panicked: &'static str,
    run: impl FnOnce() -> Result<()>,
) -> u32 {
    match catch_unwind(AssertUnwindSafe(run)).unwrap_or_else(|_| Err(native_error(panicked))) {
        Ok(()) => 1,
        Err(cause) => {
            *error = Some(cause);
            0
        }
    }
}

/// # Safety
/// A nonempty slice must be initialized and live for `'a`.
unsafe fn lent<'a, T>(ptr: *const T, len: usize) -> Result<&'a [T]> {
    if len == 0 {
        // Empty Blood vectors may use null pointers.
        return Ok(&[]);
    }
    if ptr.is_null() || len > isize::MAX as usize / size_of::<T>() {
        return Err(native_error("invalid Blood graph storage"));
    }
    Ok(unsafe { slice::from_raw_parts(ptr, len) })
}

/// # Safety
/// A nonempty slice must be initialized, exclusive and live for `'a`.
unsafe fn lent_mut<'a, T>(ptr: *mut T, len: usize) -> Result<&'a mut [T]> {
    if len == 0 {
        return Ok(&mut []);
    }
    if ptr.is_null() || len > isize::MAX as usize / size_of::<T>() {
        return Err(native_error("invalid Blood graph storage"));
    }
    Ok(unsafe { slice::from_raw_parts_mut(ptr, len) })
}

pub(super) unsafe extern "C" fn fill_imports(
    provider: u64,
    batch: *mut ImportFact,
    len: usize,
) -> u32 {
    // SAFETY: Blood lends one initialized, exclusive batch at a time to
    // the synchronous provider. No row borrows from the source iterator.
    let ImportSource { rows, error } = unsafe { &mut *(provider as *mut ImportSource<'_>) };
    settle(error, "import provider panicked", || {
        for slot in unsafe { lent_mut(batch, len) }? {
            *slot = rows
                .next()
                .ok_or_else(|| native_error("missing sealed import"))??;
        }
        Ok(())
    })
}

pub(super) unsafe extern "C" fn check_build<F, T>(context: u64) -> u32 {
    // SAFETY: with_rows keeps the matching query alive through construction.
    let query = unsafe { &mut *(context as *mut Query<'_, '_, F, T>) };
    query.checkpoint.check()
}

pub(super) unsafe extern "C" fn run_query<'a, F, T>(
    context: u64,
    base: u64,
    offsets: *const usize,
    offsets_len: usize,
    ids: *mut usize,
    ids_len: usize,
) -> u32
where
    F: FnOnce(&mut Rows<'_, 'a>) -> Result<T>,
{
    // SAFETY: Blood supplies disjoint live vectors, with a sentinel even for
    // the empty graph. Only this callback may reorder the evidence IDs.
    let query = unsafe { &mut *(context as *mut Query<'_, 'a, F, T>) };
    let Some(run) = query.run.take() else {
        return 0;
    };
    if offsets_len == 0 || ids_len != query.graph.len() {
        return 0;
    }
    let (Ok(offsets), Ok(ids)) = (unsafe { (lent(offsets, offsets_len), lent_mut(ids, ids_len)) })
    else {
        return 0;
    };
    let mut rows = Rows {
        graph: query.graph,
        base,
        offsets,
        ids,
    };
    let result = catch_unwind(AssertUnwindSafe(|| run(&mut rows)))
        .unwrap_or_else(|_| Err(native_error("native graph query panicked")));
    let success = result.is_ok();
    query.result = Some(result);
    u32::from(success)
}

pub(super) unsafe extern "C" fn fill_seeds(context: u64, keys: *mut u64, len: usize) -> u32 {
    // SAFETY: only td_walk calls this, with the reach cursor it was lent and
    // one initialized buffer.
    let reach = unsafe { &mut *(context as *mut ReachCursor<'_, '_>) };
    settle(
        &mut reach.cursor.checkpoint.error,
        "traversal seed provider panicked",
        || {
            // ExactSizeIterator is safe to implement, so its length is only a claim.
            for key in unsafe { lent_mut(keys, len) }? {
                *key = reach
                    .seeds
                    .next()
                    .ok_or_else(|| native_error("missing traversal seed"))?
                    .key();
            }
            if reach.seeds.next().is_some() {
                return Err(native_error("unexpected traversal seed"));
            }
            Ok(())
        },
    )
}

pub(super) unsafe extern "C" fn check_walk(context: u64) -> u32 {
    // SAFETY: the walk returns its caller's live cursor.
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    cursor.checkpoint.check()
}

pub(super) unsafe extern "C" fn describe(context: u64, rows: *mut EdgeKey, len: usize) -> u32 {
    // SAFETY: Blood lends one initialized, exclusive batch from its sort buffer.
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    let index = cursor.graph.index;
    settle(
        &mut cursor.checkpoint.error,
        "graph evidence provider panicked",
        || {
            for row in unsafe { lent_mut(rows, len) }? {
                if row.file != 0 {
                    row.rank = index
                        .place(Node::from_key(row.file))
                        .ok_or_else(|| native_error("missing traversal file"))?
                        .0;
                }
                if row.imported {
                    row.start = index.sealed.imports()[row.ordinal].span.start_byte;
                } else {
                    let edge = &index.sealed.edges()[row.ordinal];
                    row.start = edge.evidence_span.start_byte;
                    row.end = edge.evidence_span.end_byte;
                    row.authority = edge.authority as u32;
                }
            }
            Ok(())
        },
    )
}

pub(super) unsafe extern "C" fn titles(
    context: u64,
    left: usize,
    right: usize,
    fields: *mut Spelling,
    len: usize,
) -> u32 {
    // SAFETY: the walk exclusively lends four slots. The symbols and their
    // strings belong to the generation borrowed until the walk returns.
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    let index = cursor.graph.index;
    settle(
        &mut cursor.checkpoint.error,
        "graph name provider panicked",
        || {
            let fields = unsafe { lent_mut(fields, len) }?;
            let [left_name, left_kind, right_name, right_kind] = fields else {
                return Err(native_error("invalid traversal name storage"));
            };
            let spelling = |text: &str| Spelling {
                address: text.as_ptr() as usize,
                length: text.len(),
            };
            for (id, name, kind) in [
                (left, left_name, left_kind),
                (right, right_name, right_kind),
            ] {
                let (_, qualified, category) = index
                    .declaration(Node::Symbol(id))
                    .ok_or_else(|| native_error("missing traversal declaration"))?;
                *name = spelling(qualified);
                *kind = spelling(category);
            }
            Ok(())
        },
    )
}

pub(super) unsafe extern "C" fn finish(
    context: u64,
    truncated: bool,
    visits: *const Visit,
    visit_count: usize,
) -> u32 {
    // SAFETY: only td_walk calls this, with the reach cursor it was lent. The
    // visits stay initialized until this function returns.
    let reach = unsafe { &mut *(context as *mut ReachCursor<'_, '_>) };
    settle(
        &mut reach.cursor.checkpoint.error,
        "graph result provider panicked",
        || {
            let visits = unsafe { lent(visits, visit_count) }?;
            (reach.complete)(Walk { truncated, visits })
        },
    )
}
