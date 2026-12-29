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
        len: usize,
        provider: u64,
        fill: u64,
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
        request: *const WalkRequest,
        seeds: *const u64,
        seeds_len: usize,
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
        compare: u64,
        check: u64,
        finish: u64,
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

struct ImportSource<'a> {
    rows: &'a mut dyn Iterator<Item = Result<ImportFact>>,
    error: Option<napi::Error>,
}

unsafe extern "C" fn fill_imports(provider: u64, batch: *mut ImportFact, len: usize) -> u32 {
    // SAFETY: Blood lends one initialized, exclusive batch at a time to
    // the synchronous provider. No row borrows from the source iterator.
    let source = unsafe { &mut *(provider as *mut ImportSource<'_>) };
    if batch.is_null() || len > isize::MAX as usize / size_of::<ImportFact>() {
        return 0;
    }
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        for slot in unsafe { slice::from_raw_parts_mut(batch, len) } {
            *slot = source
                .rows
                .next()
                .ok_or_else(|| native_error("missing sealed import"))??;
        }
        Ok(())
    }))
    .unwrap_or_else(|_| Err(native_error("import provider panicked")));
    match outcome {
        Ok(()) => 1,
        Err(error) => {
            source.error = Some(error);
            0
        }
    }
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

#[derive(Clone, Copy)]
pub(crate) enum Report<'a> {
    Edges,
    Dependencies,
    To(Node),
    Reached { accounting: bool, total: usize },
    Tests(&'a [u64]),
    Impact(&'a [u64]),
}

#[repr(C)]
struct WalkRequest {
    mode: u32,
    depth: u32,
    budget: usize,
    total: usize,
    stop: u64,
    incoming: bool,
    follow_imports: bool,
}

#[repr(C)]
struct Visit {
    key: u64,
    hops: u64,
}

#[repr(C)]
struct Route {
    key: u64,
    start: usize,
    end: usize,
}

/// Slices are valid only inside the synchronous Blood completion callback.
pub(crate) struct Walk<'w> {
    pub truncated: bool,
    pub count: usize,
    pub edges: &'w [usize],
    pub direct: &'w [usize],
    visits: &'w [Visit],
    routes: &'w [Route],
    steps: &'w [usize],
}

impl Walk<'_> {
    pub(crate) fn visited(&self) -> impl ExactSizeIterator<Item = (Node, u32)> + '_ {
        self.visits
            .iter()
            .map(|row| (Node::from_key(row.key), row.hops as u32))
    }

    pub(crate) fn routes(&self) -> impl Iterator<Item = (Node, &[usize])> {
        self.routes
            .iter()
            .map(|path| (Node::from_key(path.key), &self.steps[path.start..path.end]))
    }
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
        mut rows: impl Iterator<Item = Result<ImportFact>>,
        modules: bool,
        control: &Control,
    ) -> Result<()> {
        if self.imports != 0 {
            return Err(native_error("duplicate import projection"));
        }
        let (_, _, anchors) = self.index.graph_inputs();
        let mut result = [0; 2];
        let mut source = ImportSource {
            rows: &mut rows,
            error: None,
        };
        // SAFETY: source and result are exclusive. The graph adopts the table
        // before checking cancellation so that unwinding always releases it.
        let status = blood::checked(unsafe {
            td_join_imports(
                self.index.sealed.imports().len(),
                &mut source as *mut ImportSource<'_> as u64,
                fill_imports as *const () as u64,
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
        if let Some(error) = source.error {
            return Err(error);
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
    pub(crate) fn with_walk<I, T>(
        &mut self,
        seeds: I,
        depth: u32,
        budget: usize,
        report: Report<'_>,
        control: &Control,
        run: impl FnOnce(Walk<'_>) -> Result<T>,
    ) -> Result<T>
    where
        I: IntoIterator<Item = Node>,
        I::IntoIter: ExactSizeIterator,
    {
        let seeds = SeedBuffer::pack(seeds.into_iter())?;
        let graph = self.graph;
        let (mode, total) = match report {
            Report::Edges => (0, 0),
            Report::Reached { accounting, total } => (if accounting { 2 } else { 1 }, total),
            Report::Tests(_) => (3, 0),
            Report::To(_) => (4, 0),
            Report::Impact(_) => (5, 0),
            Report::Dependencies => (6, 0),
        };
        let request = WalkRequest {
            mode,
            depth,
            budget,
            total,
            stop: match report {
                Report::To(node) => node.key(),
                _ => u64::MAX,
            },
            incoming: graph.direction == Direction::Incoming,
            follow_imports: graph.follow_imports,
        };
        let tests = match report {
            Report::Tests(bits) | Report::Impact(bits) => bits,
            _ => &[],
        };
        let mut result = None;
        let mut run = Some(run);
        let mut cursor = Cursor {
            graph,
            checkpoint: Checkpoint {
                control,
                error: None,
            },
            complete: &mut |walk| {
                let consume = run
                    .take()
                    .ok_or_else(|| native_error("duplicate graph completion"))?;
                result = Some(consume(walk)?);
                Ok(())
            },
        };
        let (_, _, anchors) = graph.index.graph_inputs();
        // SAFETY: the ID permutation is disjoint from the immutable evidence.
        // Only the synchronous completion callback borrows the walk output.
        let state = blood::checked(unsafe {
            td_walk(
                &request,
                seeds.pointer,
                seeds.len,
                tests.as_ptr(),
                tests.len(),
                self.base,
                self.offsets.as_ptr(),
                self.offsets.len(),
                self.ids.as_mut_ptr(),
                self.ids.len(),
                graph.pairs.as_ptr(),
                graph.pairs.len(),
                graph.selected().as_ptr(),
                graph.count,
                graph.imports().as_ptr(),
                graph.imports_len,
                anchors.as_ptr(),
                anchors.len(),
                std::ptr::from_mut(&mut cursor) as u64,
                compare as *const () as u64,
                check_walk as *const () as u64,
                finish as *const () as u64,
            )
        })?;
        if let Some(error) = cursor.checkpoint.error {
            return Err(error);
        }
        result
            .filter(|_| state == 1)
            .ok_or_else(|| native_error("Blood graph walk failed"))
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
    graph: &'g Graph<'a>,
    checkpoint: Checkpoint<'g>,
    complete: &'g mut dyn FnMut(Walk<'_>) -> Result<()>,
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

unsafe extern "C" fn compare(context: u64, left: usize, right: usize) -> u32 {
    // SAFETY: Blood lends back the cursor during the active walk only.
    let graph = unsafe { &*(context as *const Cursor<'_, '_>) }.graph;
    if left >= graph.len() || right >= graph.len() {
        return 0;
    }
    let key = |id| order(graph.index, graph.edge(id));
    match key(left).cmp(&key(right)) {
        std::cmp::Ordering::Less => 1,
        std::cmp::Ordering::Equal => 2,
        std::cmp::Ordering::Greater => 3,
    }
}

unsafe extern "C" fn finish(
    context: u64,
    truncated: bool,
    count: usize,
    visits: *const Visit,
    visit_count: usize,
    edges: *const usize,
    edge_count: usize,
    routes: *const Route,
    route_count: usize,
    steps: *const usize,
    step_count: usize,
    direct: *const usize,
    direct_count: usize,
) -> u32 {
    // SAFETY: the walk lends its initialized slices until this function returns.
    // Empty Blood vectors may use null pointers.
    unsafe fn borrow<'a, T>(ptr: *const T, len: usize) -> Result<&'a [T]> {
        if len == 0 {
            return Ok(&[]);
        }
        if ptr.is_null() || len > isize::MAX as usize / size_of::<T>() {
            return Err(native_error("invalid Blood walk storage"));
        }
        Ok(unsafe { slice::from_raw_parts(ptr, len) })
    }
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        let walk = unsafe {
            Walk {
                truncated,
                count,
                visits: borrow(visits, visit_count)?,
                edges: borrow(edges, edge_count)?,
                routes: borrow(routes, route_count)?,
                steps: borrow(steps, step_count)?,
                direct: borrow(direct, direct_count)?,
            }
        };
        if walk
            .routes
            .iter()
            .any(|r| r.start > r.end || r.end > step_count)
            || walk.steps.iter().any(|&id| id >= cursor.graph.len())
        {
            return Err(native_error("invalid Blood route"));
        }
        (cursor.complete)(walk)
    }))
    .unwrap_or_else(|_| Err(native_error("graph result provider panicked")));
    match outcome {
        Ok(()) => 1,
        Err(error) => {
            cursor.checkpoint.error = Some(error);
            0
        }
    }
}
