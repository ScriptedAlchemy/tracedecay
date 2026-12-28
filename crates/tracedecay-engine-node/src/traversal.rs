//! The one breadth-first walk over a sealed generation.
//!
//! File impact and every project-code operation follow edges through this
//! module, so they agree on which evidence is verified and in what order it
//! is visited.

use std::collections::HashMap;
use std::slice::Iter;

use napi::Result;
use tracedecay_domain::{CanonicalRelationEdgeV1, EdgeAuthorityV1, RelationEdgeKindV1, SourceSpan};

use crate::selector::GenerationIndex;
use crate::{Control, blood, native_error};

// Blood's graph arrays use 64-bit words on every supported native target.
const _: () = assert!(usize::BITS == u64::BITS);

unsafe extern "C" {
    fn td_relations(view_kind: u32) -> u32;
    fn td_graph_construct(
        keys: *const u64,
        keys_len: usize,
        order: *const usize,
        order_len: usize,
        base: u64,
        offsets: *mut usize,
        offsets_len: usize,
        ids: *mut usize,
        ids_len: usize,
        context: u64,
        check: u64,
    ) -> u32;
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
    // Blood builds the compressed rows. New evidence follows those rows in
    // insertion order until the next walk, so direct reads can see it too.
    base: u64,
    offsets: Vec<usize>,
    ids: Vec<usize>,
}

pub(crate) struct Adjacent<'g, 'a> {
    row: Iter<'g, usize>,
    pending: Iter<'g, usize>,
    edges: &'g [Edge<'a>],
    direction: Direction,
    near: Node,
}

impl<'g> Iterator for Adjacent<'g, '_> {
    type Item = &'g usize;

    fn next(&mut self) -> Option<Self::Item> {
        self.row.next().or_else(|| {
            self.pending
                .find(|&&id| self.direction.near(self.edges[id]) == self.near)
        })
    }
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

pub(crate) struct Walk {
    /// Every visited node in discovery order, starting with the seeds.
    pub visited: Vec<Node>,
    /// Every followed edge, including edges back into visited nodes.
    pub edges: Vec<usize>,
    pub truncated: bool,
    via: HashMap<Node, Option<usize>>,
}

impl Walk {
    pub(crate) fn reached(&self, node: Node) -> bool {
        self.via.contains_key(&node)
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
        admit: impl Fn(usize) -> bool,
        control: &Control,
    ) -> Result<Self> {
        let mut graph = Self {
            index,
            direction,
            edges: Vec::new(),
            base: 0,
            offsets: vec![0],
            ids: Vec::new(),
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
        self.ids.push(id);
        self.edges.push(edge);
        id
    }

    pub(crate) fn edge(&self, id: usize) -> Edge<'a> {
        self.edges[id]
    }

    pub(crate) fn at(&self, node: Node) -> Adjacent<'_, 'a> {
        let indexed = self.offsets[self.offsets.len() - 1];
        let row = match node.key().checked_sub(self.base).map(|row| row as usize) {
            Some(row) if row < self.offsets.len() - 1 => {
                &self.ids[self.offsets[row]..self.offsets[row + 1]]
            }
            _ => &[],
        };
        Adjacent {
            row: row.iter(),
            pending: self.ids[indexed..].iter(),
            edges: &self.edges,
            direction: self.direction,
            near: node,
        }
    }

    fn construct(&mut self, control: &Control) -> Result<()> {
        if self.offsets[self.offsets.len() - 1] == self.ids.len() {
            return Ok(());
        }
        let mut keys = Vec::with_capacity(self.edges.len());
        let mut min_key = u64::MAX;
        let mut max_key = 0;
        for block in self.edges.chunks(1024) {
            control.checkpoint()?;
            for &edge in block {
                let key = self.direction.near(edge).key();
                min_key = min_key.min(key);
                max_key = max_key.max(key);
                keys.push(key);
            }
        }
        let mut offsets = vec![0; (max_key - min_key) as usize + 2];
        let mut ids = vec![0; self.ids.len()];
        let mut checkpoint = Checkpoint {
            control,
            error: None,
        };
        // SAFETY: Both inputs and outputs are disjoint, and the synchronous
        // check callback only borrows the checkpoint.
        let status = blood::checked(unsafe {
            td_graph_construct(
                keys.as_ptr(),
                keys.len(),
                self.ids.as_ptr(),
                self.ids.len(),
                min_key,
                offsets.as_mut_ptr(),
                offsets.len(),
                ids.as_mut_ptr(),
                ids.len(),
                std::ptr::from_mut(&mut checkpoint) as u64,
                check_build as *const () as u64,
            )
        })?;
        if let Some(error) = checkpoint.error {
            return Err(error);
        }
        if status != 1 {
            return Err(native_error("Blood graph construction failed"));
        }
        self.base = min_key;
        self.offsets = offsets;
        self.ids = ids;
        Ok(())
    }

    /// Visit nodes breadth first. A predecessor is kept only for the first
    /// visit, so routes are shortest within the visit budget.
    pub(crate) fn walk(
        &mut self,
        seeds: impl IntoIterator<Item = Node>,
        follow: Follow,
        depth: u32,
        budget: usize,
        stop: Option<Node>,
        control: &Control,
    ) -> Result<Walk> {
        let seeds = seeds.into_iter().map(Node::key).collect::<Vec<_>>();
        let follow = follow.relations()?;
        self.construct(control)?;
        let mut cursor = Cursor {
            index: self.index,
            direction: self.direction,
            edges: &self.edges,
            ids: &mut self.ids,
            checkpoint: Checkpoint {
                control,
                error: None,
            },
            follow,
            walk: Walk {
                visited: Vec::new(),
                edges: Vec::new(),
                truncated: false,
                via: HashMap::new(),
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
                stop.map_or(u64::MAX, Node::key),
                self.base,
                self.offsets.as_ptr(),
                self.offsets.len(),
                std::ptr::from_mut(&mut cursor) as u64,
                prepare as *const () as u64,
                inspect as *const () as u64,
                check_walk as *const () as u64,
                visit as *const () as u64,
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

    /// The edges from a seed to `node`, nearest the seed first.
    pub(crate) fn route(&self, walk: &Walk, node: Node) -> Vec<usize> {
        let mut route = Vec::new();
        let mut cursor = node;
        while let Some(&Some(id)) = walk.via.get(&cursor) {
            route.push(id);
            cursor = self.direction.near(self.edges[id]);
        }
        route.reverse();
        route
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
    walk: Walk,
}

unsafe extern "C" fn check_build(context: u64) -> u32 {
    // SAFETY: The constructor returns its caller's live checkpoint.
    let checkpoint = unsafe { &mut *(context as *mut Checkpoint<'_>) };
    u32::from(checkpoint.check())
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

unsafe extern "C" fn visit(context: u64, key: u64, via: u64) -> u32 {
    // SAFETY: td_walk invokes this callback only on its caller's stack.
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    let node = Node::from_key(key);
    cursor.walk.visited.push(node);
    cursor
        .walk
        .via
        .insert(node, (via != u64::MAX).then_some(via as usize));
    1
}
