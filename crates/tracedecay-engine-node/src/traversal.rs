//! The one breadth-first walk over a sealed generation.
//!
//! File impact and every project-code operation follow edges through this
//! module, so they agree on which evidence is verified and in what order it
//! is visited.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

use napi::Result;
use tracedecay_domain::{CanonicalRelationEdgeV1, SourceSpan};

use crate::declarations::Anchor;
use crate::selector::GenerationIndex;
use crate::{Control, blood, native_error};

// Blood's graph arrays use 64-bit words on every supported native target.
const _: () = assert!(usize::BITS == u64::BITS);

unsafe extern "C" {
    fn td_select_relations(
        view: *const GraphView,
        view_len: usize,
        pairs: *const u64,
        pairs_len: usize,
        classes: *const u8,
        classes_len: usize,
        anchors: *const Anchor,
        anchors_len: usize,
        context: u64,
        check: u64,
        result: *mut usize,
        result_len: usize,
    ) -> u32;
    fn td_seed_buffer(count: u64) -> u64;
    fn td_free_seeds(address: u64);
    fn td_release_projection(table: *mut u32);
    fn td_join_imports(
        rows: *mut ImportFact,
        len: usize,
        anchors: *const Anchor,
        symbols: usize,
        modules: bool,
        context: u64,
        check: u64,
        result: *mut usize,
        result_len: usize,
    ) -> u32;
    fn td_release_imports(table: *mut ImportLink);
    fn td_graph_query(
        pairs: *const u64,
        pairs_len: usize,
        selected: *const u32,
        selected_len: usize,
        incoming: bool,
        imports: *const ImportLink,
        imports_len: usize,
        context: u64,
        check: u64,
        query: u64,
    ) -> u32;
    fn td_walk(
        seeds: *const u64,
        seeds_len: usize,
        mode: u32,
        total: usize,
        depth: u32,
        budget: u64,
        stop: u64,
        tests: *const u64,
        tests_len: usize,
        base: u64,
        offsets: *const usize,
        offsets_len: usize,
        context: u64,
        prepare: u64,
        inspect: u64,
        check: u64,
        emit: u64,
        path: u64,
    ) -> u32;
}

/// Symbols and files are addressed by their ordinal in the sealed generation.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Node {
    Symbol(usize),
    File(usize),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Direction {
    Incoming,
    Outgoing,
}

/// Which verified evidence a walk may follow.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Follow {
    Calls,
    Dependencies,
    References(usize),
}

pub(crate) enum GraphScope {
    Anchored,
    Published,
}

#[repr(C)]
struct GraphView {
    near: usize,
    reference: usize,
    kind: u32,
    incoming: bool,
    anchored: bool,
}

#[derive(Clone, Copy)]
pub(crate) enum Evidence<'a> {
    Relation(&'a CanonicalRelationEdgeV1),
    /// `module` distinguishes an importing statement from one of its bindings.
    Import {
        start: u64,
        name: Option<&'a str>,
        module: bool,
        /// The file only passes the name on, as `export { name } from` does, or
        /// takes no more than its type.
        forwards: bool,
    },
    Membership,
}

#[derive(Clone, Copy)]
pub(crate) struct Edge<'a> {
    pub source: Node,
    pub target: Node,
    pub evidence: Evidence<'a>,
}

#[repr(C)]
#[derive(Default)]
pub(crate) struct ImportFact {
    pub(crate) source: usize,
    pub(crate) file: usize,
    pub(crate) symbol: usize,
    pub(crate) start: u64,
    pub(crate) units: usize,
    pub(crate) module_units: usize,
    pub(crate) statement: bool,
    pub(crate) public_binding: bool,
    pub(crate) type_only: bool,
    pub(crate) binding: bool,
    pub(crate) module: bool,
    pub(crate) forwards: bool,
    pub(crate) show_module: bool,
}

#[repr(C)]
struct ImportLink {
    source: u64,
    target: u64,
    ordinal: usize,
    start: u64,
    forwards: bool,
    named: bool,
}

pub(crate) struct Graph<'a> {
    index: &'a GenerationIndex,
    direction: Direction,
    pairs: &'a [u64],
    selected: usize,
    count: usize,
    follow_imports: bool,
    imports: usize,
    imports_len: usize,
    membership: Option<Edge<'a>>,
}

// Blood owns both slices. Their borrow ends before the query callback returns.
pub(crate) struct Rows<'g, 'a> {
    pub(crate) graph: &'g Graph<'a>,
    base: u64,
    offsets: &'g [usize],
    ids: &'g mut [usize],
}

struct Query<'g, 'a, F, T> {
    graph: &'g Graph<'a>,
    checkpoint: Checkpoint<'g>,
    run: Option<F>,
    result: Option<Result<T>>,
}

impl Direction {
    fn far(self, edge: Edge<'_>) -> Node {
        match self {
            Self::Incoming => edge.source,
            Self::Outgoing => edge.target,
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Routes<'a> {
    None,
    To(Node),
    Reached { accounting: bool, total: usize },
    Tests(&'a [u64]),
}

pub(crate) struct Walk {
    /// Every visited node in discovery order, starting with the seeds.
    pub visited: Vec<(Node, u32)>,
    /// Every followed edge, including edges back into visited nodes.
    pub edges: Vec<usize>,
    pub truncated: bool,
    pub routes: Vec<(Node, Vec<usize>)>,
}

impl<'a> Graph<'a> {
    /// Collect admitted relations. `near` limits collection to edges that
    /// touch one symbol, for walks that never leave it.
    pub(crate) fn collect(
        index: &'a GenerationIndex,
        direction: Direction,
        follow: Follow,
        near: Option<usize>,
        scope: GraphScope,
        control: &Control,
    ) -> Result<Self> {
        control.checkpoint()?;
        let (pairs, classes, anchors) = index.graph_inputs();
        let view = GraphView {
            near: near.map_or(0, |id| id + 1),
            reference: match follow {
                Follow::References(id) => id + 1,
                _ => 0,
            },
            kind: match follow {
                Follow::Calls => 1,
                Follow::Dependencies => 2,
                Follow::References(_) => 3,
            },
            incoming: direction == Direction::Incoming,
            anchored: matches!(scope, GraphScope::Anchored),
        };
        let mut result = [0; 4];
        // SAFETY: all inputs belong to the borrowed generation. Blood transfers
        // an immutable array of canonical relation IDs only on success.
        let status = blood::checked(unsafe {
            td_select_relations(
                &view,
                1,
                pairs.as_ptr(),
                pairs.len(),
                classes.as_ptr(),
                classes.len(),
                anchors.as_ptr(),
                anchors.len(),
                control as *const Control as u64,
                blood::check_control as *const () as u64,
                result.as_mut_ptr(),
                result.len(),
            )
        })?;
        match status {
            1 => Ok(Self {
                index,
                direction,
                pairs,
                selected: result[0],
                count: result[1],
                follow_imports: result[2] == 1,
                imports: 0,
                imports_len: 0,
                membership: result[3].checked_sub(1).map(|file| Edge {
                    source: Node::File(file),
                    target: Node::Symbol(view.reference - 1),
                    evidence: Evidence::Membership,
                }),
            }),
            2 => Err(native_error("invalid generation relation endpoint")),
            3 => {
                control.checkpoint()?;
                Err(native_error("interrupted graph selection"))
            }
            4 => Err(native_error("cannot allocate graph selection")),
            _ => Err(native_error("invalid Blood graph view")),
        }
    }

    fn selected(&self) -> &[u32] {
        if self.count == 0 {
            return &[];
        }
        // SAFETY: the graph keeps the selection alive until Drop.
        unsafe { slice::from_raw_parts(self.selected as *const u32, self.count) }
    }

    fn len(&self) -> usize {
        self.count + self.imports_len
    }

    pub(crate) fn join_imports(
        &mut self,
        rows: &mut [ImportFact],
        modules: bool,
        control: &Control,
    ) -> Result<()> {
        if self.imports != 0 {
            return Err(native_error("duplicate import projection"));
        }
        let (_, _, anchors) = self.index.graph_inputs();
        let mut result = [0; 2];
        // SAFETY: rows and result are exclusive. The graph adopts the table
        // before checking cancellation so that unwinding always releases it.
        let status = blood::checked(unsafe {
            td_join_imports(
                rows.as_mut_ptr(),
                rows.len(),
                anchors.as_ptr(),
                anchors.len(),
                modules,
                control as *const Control as u64,
                blood::check_control as *const () as u64,
                result.as_mut_ptr(),
                result.len(),
            )
        })?;
        if status == 1 {
            self.imports = result[0];
            self.imports_len = result[1];
        }
        control.checkpoint()?;
        match status {
            1 => Ok(()),
            2 => Err(native_error("cannot allocate import projection")),
            _ => Err(native_error("invalid import projection")),
        }
    }

    fn imports(&self) -> &[ImportLink] {
        if self.imports_len == 0 {
            return &[];
        }
        // SAFETY: Blood initialized the full table and releases it only on Drop.
        unsafe { slice::from_raw_parts(self.imports as *const ImportLink, self.imports_len) }
    }

    // Membership follows all walk evidence and never consumes a visit.
    pub(crate) fn membership(&self) -> Option<usize> {
        self.membership.map(|_| self.len())
    }

    pub(crate) fn edge(&self, id: usize) -> Edge<'a> {
        if id == self.len()
            && let Some(edge) = self.membership
        {
            return edge;
        }
        if id >= self.count {
            let link = &self.imports()[id - self.count];
            let row = &self.index.sealed.imports()[link.ordinal];
            let target = Node::from_key(link.target);
            let module = matches!(target, Node::File(_));
            return Edge {
                source: Node::from_key(link.source),
                target,
                evidence: Evidence::Import {
                    start: if module {
                        link.start
                    } else {
                        row.span.start_byte
                    },
                    name: if module {
                        link.named.then_some(row.module_specifier.as_str())
                    } else {
                        row.imported_name.as_deref()
                    },
                    module,
                    forwards: link.forwards,
                },
            };
        }
        let ordinal = self.selected()[id] as usize;
        let pair = self.pairs[ordinal];
        Edge {
            source: Node::Symbol(pair as u32 as usize - 1),
            target: Node::Symbol((pair >> 32) as usize - 1),
            evidence: Evidence::Relation(&self.index.sealed.edges()[ordinal]),
        }
    }

    pub(crate) fn with_rows<T, F>(&self, control: &Control, run: F) -> Result<T>
    where
        F: FnOnce(&mut Rows<'_, 'a>) -> Result<T>,
    {
        control.checkpoint()?;
        let mut query = Query {
            graph: self,
            checkpoint: Checkpoint {
                control,
                error: None,
            },
            run: Some(run),
            result: None,
        };
        // SAFETY: Blood calls these callbacks serially, within this stack frame.
        // The closure's result cannot borrow the temporary adjacency slices.
        let status = blood::checked(unsafe {
            td_graph_query(
                self.pairs.as_ptr(),
                self.pairs.len(),
                self.selected().as_ptr(),
                self.count,
                self.direction == Direction::Incoming,
                self.imports().as_ptr(),
                self.imports_len,
                std::ptr::from_mut(&mut query) as u64,
                check_build::<F, T> as *const () as u64,
                run_query::<F, T> as *const () as u64,
            )
        })?;
        if let Some(error) = query.checkpoint.error {
            return Err(error);
        }
        match query.result {
            Some(Err(error)) => Err(error),
            Some(Ok(value)) if status == 1 => Ok(value),
            _ => Err(native_error("Blood graph query failed")),
        }
    }
}

impl Drop for Graph<'_> {
    fn drop(&mut self) {
        if self.imports != 0 {
            // SAFETY: all row and evidence borrows end before graph destruction.
            unsafe { td_release_imports(self.imports as *mut ImportLink) }
        }
        if self.selected != 0 {
            // SAFETY: the query and all walks ended before the graph is dropped.
            unsafe { td_release_projection(self.selected as *mut u32) }
        }
    }
}

impl Rows<'_, '_> {
    pub(crate) fn at(&self, node: Node) -> impl Iterator<Item = usize> + '_ {
        let row = match node.key().checked_sub(self.base).map(|row| row as usize) {
            Some(row) if row < self.offsets.len() - 1 => {
                &self.ids[self.offsets[row]..self.offsets[row + 1]]
            }
            _ => &[],
        };
        row.iter().copied()
    }

    /// Visit nodes breadth first. A predecessor is kept only for the first
    /// visit, so routes are shortest within the visit budget.
    pub(crate) fn walk<I>(
        &mut self,
        seeds: I,
        depth: u32,
        budget: usize,
        routes: Routes<'_>,
        control: &Control,
    ) -> Result<Walk>
    where
        I: IntoIterator<Item = Node>,
        I::IntoIter: ExactSizeIterator,
    {
        let seeds = SeedBuffer::pack(seeds.into_iter())?;
        let tests = match routes {
            Routes::Tests(bits) => bits,
            _ => &[],
        };
        let (mode, total) = match routes {
            Routes::Reached { accounting, total } => (if accounting { 2 } else { 1 }, total),
            _ => (0, 0),
        };
        let mut cursor = Cursor {
            collect_edges: mode == 0,
            graph: self.graph,
            ids: self.ids,
            checkpoint: Checkpoint {
                control,
                error: None,
            },
            walk: Walk {
                visited: Vec::new(),
                edges: Vec::new(),
                truncated: false,
                routes: Vec::new(),
            },
        };
        // SAFETY: Blood borrows the offsets and calls synchronously. Only
        // the cursor borrows the disjoint ID storage during the call.
        let state = blood::checked(unsafe {
            td_walk(
                seeds.pointer,
                seeds.len,
                mode,
                total,
                depth,
                budget as u64,
                match routes {
                    Routes::To(node) => node.key(),
                    _ => u64::MAX,
                },
                tests.as_ptr(),
                tests.len(),
                self.base,
                self.offsets.as_ptr(),
                self.offsets.len(),
                std::ptr::from_mut(&mut cursor) as u64,
                prepare as *const () as u64,
                inspect as *const () as u64,
                check_walk as *const () as u64,
                visit as *const () as u64,
                path as *const () as u64,
            )
        })?;
        if let Some(error) = cursor.checkpoint.error {
            return Err(error);
        }
        cursor.walk.truncated = match state {
            1 => false,
            2 => true,
            _ => return Err(native_error("Blood graph callback failed")),
        };
        Ok(cursor.walk)
    }
}

/// One Blood-owned packed seed buffer. Keys are written through raw pointers;
/// no Rust reference is formed over uninitialized storage.
struct SeedBuffer {
    address: u64,
    pointer: *mut u64,
    len: usize,
}

impl SeedBuffer {
    fn pack(mut seeds: impl ExactSizeIterator<Item = Node>) -> Result<Self> {
        let len = seeds.len();
        if len == 0 {
            return Ok(Self {
                address: 0,
                pointer: std::ptr::NonNull::<u64>::dangling().as_ptr(),
                len: 0,
            });
        }
        let count =
            u64::try_from(len).map_err(|_| native_error("too many Blood traversal seeds"))?;
        // SAFETY: the count is the exact remaining length of the iterator.
        let address = blood::checked(unsafe { td_seed_buffer(count) })?;
        if address == 0 {
            return Err(native_error("cannot allocate Blood seed buffer"));
        }
        let buffer = Self {
            address,
            pointer: address as *mut u64,
            len,
        };
        // ExactSizeIterator is safe to implement, so its length cannot prove memory safety.
        for position in 0..len {
            let node = seeds
                .next()
                .ok_or_else(|| native_error("missing traversal seed"))?;
            // SAFETY: Blood allocated len slots and each position is written once.
            unsafe { buffer.pointer.add(position).write(node.key()) };
        }
        if seeds.next().is_some() {
            return Err(native_error("unexpected traversal seed"));
        }
        Ok(buffer)
    }
}

impl Drop for SeedBuffer {
    fn drop(&mut self) {
        if self.address == 0 {
            return;
        }
        // SAFETY: the buffer still owns the live allocation until this call.
        unsafe { td_free_seeds(self.address) }
    }
}

// Ordinals index in-memory arrays and therefore fit in 63 bits.
impl Node {
    pub(crate) fn key(self) -> u64 {
        match self {
            Self::Symbol(i) => (i as u64) << 1,
            Self::File(i) => ((i as u64) << 1) | 1,
        }
    }

    fn from_key(key: u64) -> Self {
        let i = (key >> 1) as usize;
        if key & 1 == 0 {
            Self::Symbol(i)
        } else {
            Self::File(i)
        }
    }
}

// Source order depends only on supplied paths and bytes. Sealed order
// follows occurrence digests and changes with the project identity.
fn order<'a>(index: &'a GenerationIndex, edge: Edge<'_>) -> impl Ord + use<'a> {
    let (span, authority) = match edge.evidence {
        Evidence::Relation(row) => (Some(row.evidence_span), Some(row.authority)),
        Evidence::Import { start, .. } => (
            Some(SourceSpan {
                start_byte: start,
                end_byte: start,
            }),
            None,
        ),
        Evidence::Membership => (None, None),
    };
    (
        !matches!(edge.evidence, Evidence::Relation(_)),
        index.place(edge.source),
        span,
        index.declaration(edge.source),
        authority,
        index.place(edge.target),
        index.declaration(edge.target),
    )
}

struct Checkpoint<'a> {
    control: &'a Control,
    error: Option<napi::Error>,
}

impl Checkpoint<'_> {
    fn check(&mut self) -> bool {
        match self.control.checkpoint() {
            Ok(()) => true,
            Err(error) => {
                self.error = Some(error);
                false
            }
        }
    }
}

struct Cursor<'g, 'a> {
    collect_edges: bool,
    graph: &'g Graph<'a>,
    ids: &'g mut [usize],
    checkpoint: Checkpoint<'g>,
    walk: Walk,
}

unsafe extern "C" fn check_build<F, T>(context: u64) -> u32 {
    // SAFETY: with_rows keeps the matching query alive through construction.
    let query = unsafe { &mut *(context as *mut Query<'_, '_, F, T>) };
    u32::from(query.checkpoint.check())
}

unsafe extern "C" fn run_query<'a, F, T>(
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
    if offsets.is_null()
        || offsets_len == 0
        || ids_len != query.graph.len()
        || (ids_len != 0 && ids.is_null())
    {
        return 0;
    }
    let offsets = unsafe { slice::from_raw_parts(offsets, offsets_len) };
    let ids = if ids_len == 0 {
        &mut []
    } else {
        unsafe { slice::from_raw_parts_mut(ids, ids_len) }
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

unsafe extern "C" fn check_walk(context: u64) -> u32 {
    // SAFETY: The walk returns its caller's live cursor.
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    u32::from(cursor.checkpoint.check())
}

unsafe extern "C" fn prepare(context: u64, start: u64, end: u64) -> u32 {
    // SAFETY: The walk returns its caller's live cursor.
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    if !cursor.checkpoint.check() {
        return 0;
    }
    let Some(ids) = cursor.ids.get_mut(start as usize..end as usize) else {
        return 0;
    };
    ids.sort_by_key(|&id| order(cursor.graph.index, cursor.graph.edge(id)));
    1
}

unsafe extern "C" fn inspect(context: u64, position: u64, out: *mut u64, len: usize) -> u32 {
    // SAFETY: The walk returns its caller's live cursor and a disjoint
    // two-word output slice.
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    if !cursor.checkpoint.check() || len != 2 || out.is_null() {
        return 0;
    }
    let Some(&id) = cursor.ids.get(position as usize) else {
        return 0;
    };
    if id >= cursor.graph.count && !cursor.graph.follow_imports {
        return 2;
    }
    let edge = cursor.graph.edge(id);
    if cursor.collect_edges {
        cursor.walk.edges.push(id);
    }
    // SAFETY: The output has two words as checked above.
    unsafe {
        out.cast::<[u64; 2]>()
            .write([cursor.graph.direction.far(edge).key(), id as u64]);
    }
    3
}

unsafe extern "C" fn visit(context: u64, key: u64, hops: u32) -> u32 {
    // SAFETY: td_walk invokes this callback only on its caller's stack.
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    let node = Node::from_key(key);
    cursor.walk.visited.push((node, hops));
    1
}

unsafe extern "C" fn path(context: u64, key: u64, ids: *const usize, len: usize) -> u32 {
    // SAFETY: Blood lends one complete route during this synchronous callback.
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    let route = if len == 0 {
        Vec::new()
    } else {
        if ids.is_null() {
            return 0;
        }
        // SAFETY: Blood initialized all len words before delivery.
        unsafe { slice::from_raw_parts(ids, len) }.to_vec()
    };
    if route.iter().any(|&id| id >= cursor.graph.len()) {
        return 0;
    }
    cursor.walk.routes.push((Node::from_key(key), route));
    1
}
