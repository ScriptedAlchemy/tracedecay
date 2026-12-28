//! The one breadth-first walk over a sealed generation.
//!
//! File impact and every project-code operation follow edges through this
//! module, so they agree on which evidence is verified and in what order it
//! is visited.

use std::collections::HashSet;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

use napi::Result;
use tracedecay_domain::{CanonicalRelationEdgeV1, EdgeAuthorityV1, RelationEdgeKindV1, SourceSpan};

use crate::selector::GenerationIndex;
use crate::{Control, blood, native_error};

// Blood's graph arrays use 64-bit words on every supported native target.
const _: () = assert!(usize::BITS == u64::BITS);

unsafe extern "C" {
    fn td_relations(view_kind: u32) -> u32;
    fn td_graph_query(count: usize, context: u64, supply: u64, check: u64, query: u64) -> u32;
    fn td_walk(
        seeds: *const u64,
        seeds_len: usize,
        depth: u32,
        budget: u64,
        stop: u64,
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
    Everything,
}

impl Follow {
    fn relations(self) -> Result<Relations> {
        let kind = match self {
            Self::Calls => 1,
            Self::Dependencies => 2,
            Self::Everything => 3,
        };
        // SAFETY: the view is a scalar and the returned mask is validated.
        match blood::checked(unsafe { td_relations(kind) })? {
            mask @ 1..=7 => Ok(Relations(mask)),
            _ => Err(native_error("invalid Blood graph view")),
        }
    }
}

struct Relations(u32);

impl Relations {
    fn admits_relation(&self, edge: &CanonicalRelationEdgeV1) -> bool {
        if !matches!(
            edge.authority,
            EdgeAuthorityV1::SyntaxExact
                | EdgeAuthorityV1::NameResolved
                | EdgeAuthorityV1::CompilerOrLspResolved
        ) {
            return false;
        }
        let class = match edge.kind {
            RelationEdgeKindV1::Calls => 1,
            RelationEdgeKindV1::Contains => 4,
            RelationEdgeKindV1::Annotates => 0,
            _ => 2,
        };
        self.0 & class != 0
    }

    fn admits(&self, edge: &Edge<'_>) -> bool {
        match edge.evidence {
            Evidence::Relation(row) => self.admits_relation(row),
            Evidence::Import { .. } | Evidence::Membership => self.0 & 2 != 0,
        }
    }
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

pub(crate) struct Graph<'a> {
    index: &'a GenerationIndex,
    direction: Direction,
    edges: Vec<Edge<'a>>,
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
    fn near(self, edge: Edge<'_>) -> Node {
        match self {
            Self::Incoming => edge.target,
            Self::Outgoing => edge.source,
        }
    }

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
    Tests(&'a HashSet<usize>),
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
        admit: impl Fn(usize) -> bool,
        control: &Control,
    ) -> Result<Self> {
        let mut graph = Self {
            index,
            direction,
            edges: Vec::new(),
        };
        let follow = follow.relations()?;
        let near = near.map(|id| &index.sealed.symbols().symbols[id].occurrence);
        for row in index.sealed.edges() {
            control.checkpoint()?;
            let start = match direction {
                Direction::Incoming => &row.to_occurrence,
                Direction::Outgoing => &row.from_occurrence,
            };
            if !follow.admits_relation(row) || near.is_some_and(|id| id != start) {
                continue;
            }
            if let (Some(source), Some(target)) = (
                index.ordinal(&row.from_occurrence),
                index.ordinal(&row.to_occurrence),
            ) && admit(source)
                && admit(target)
            {
                graph.insert(Edge {
                    source: Node::Symbol(source),
                    target: Node::Symbol(target),
                    evidence: Evidence::Relation(row),
                });
            }
        }
        Ok(graph)
    }

    pub(crate) fn insert(&mut self, edge: Edge<'a>) -> usize {
        let id = self.edges.len();
        self.edges.push(edge);
        id
    }

    pub(crate) fn edge(&self, id: usize) -> Edge<'a> {
        self.edges[id]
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
                self.edges.len(),
                std::ptr::from_mut(&mut query) as u64,
                supply_keys::<F, T> as *const () as u64,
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
    pub(crate) fn walk(
        &mut self,
        seeds: impl IntoIterator<Item = Node>,
        follow: Follow,
        depth: u32,
        budget: usize,
        routes: Routes<'_>,
        control: &Control,
    ) -> Result<Walk> {
        let seeds = seeds.into_iter().map(Node::key).collect::<Vec<_>>();
        let follow = follow.relations()?;
        let mut cursor = Cursor {
            index: self.graph.index,
            direction: self.graph.direction,
            edges: &self.graph.edges,
            ids: self.ids,
            checkpoint: Checkpoint {
                control,
                error: None,
            },
            follow,
            routes,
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
                seeds.as_ptr(),
                seeds.len(),
                depth,
                budget as u64,
                match routes {
                    Routes::To(node) => node.key(),
                    _ => u64::MAX,
                },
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

// Ordinals index in-memory arrays and therefore fit in 63 bits.
impl Node {
    fn key(self) -> u64 {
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
    index: &'a GenerationIndex,
    direction: Direction,
    edges: &'g [Edge<'a>],
    ids: &'g mut [usize],
    checkpoint: Checkpoint<'g>,
    follow: Relations,
    routes: Routes<'g>,
    walk: Walk,
}

unsafe extern "C" fn check_build<F, T>(context: u64) -> u32 {
    // SAFETY: with_rows keeps the matching query alive through construction.
    let query = unsafe { &mut *(context as *mut Query<'_, '_, F, T>) };
    u32::from(query.checkpoint.check())
}

unsafe extern "C" fn supply_keys<F, T>(context: u64, keys: *mut u64, len: usize) -> u32 {
    // SAFETY: Blood lends its initialized key buffer exclusively for this call.
    let query = unsafe { &mut *(context as *mut Query<'_, '_, F, T>) };
    if keys.is_null() || len != query.graph.edges.len() {
        return 0;
    }
    let keys = unsafe { slice::from_raw_parts_mut(keys, len) };
    for (block, edges) in keys.chunks_mut(1024).zip(query.graph.edges.chunks(1024)) {
        if !query.checkpoint.check() {
            return 0;
        }
        for (key, &edge) in block.iter_mut().zip(edges) {
            *key = query.graph.direction.near(edge).key();
        }
    }
    1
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
        || ids_len != query.graph.edges.len()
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
    ids.sort_by_key(|&id| order(cursor.index, cursor.edges[id]));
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
    let edge = cursor.edges[id];
    if !cursor.follow.admits(&edge) {
        return 2;
    }
    cursor.walk.edges.push(id);
    // SAFETY: The output has two words as checked above.
    unsafe {
        out.cast::<[u64; 2]>()
            .write([cursor.direction.far(edge).key(), id as u64]);
    }
    3
}

unsafe extern "C" fn visit(context: u64, key: u64, hops: u32) -> u32 {
    // SAFETY: td_walk invokes this callback only on its caller's stack.
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    let node = Node::from_key(key);
    cursor.walk.visited.push((node, hops));
    let wanted = match cursor.routes {
        Routes::None => false,
        Routes::To(stop) => stop == node,
        Routes::Tests(tests) => {
            hops != 0 && matches!(node, Node::Symbol(id) if tests.contains(&id))
        }
    };
    if wanted { 2 } else { 1 }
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
    if route.iter().any(|&id| id >= cursor.edges.len()) {
        return 0;
    }
    cursor.walk.routes.push((Node::from_key(key), route));
    1
}
