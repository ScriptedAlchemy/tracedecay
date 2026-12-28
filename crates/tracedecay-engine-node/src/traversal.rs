//! The one breadth-first walk over a sealed generation.
//!
//! File impact and every project-code operation follow edges through this
//! module, so they agree on which evidence is verified and in what order it
//! is visited.

use std::collections::HashMap;

use napi::Result;
use tracedecay_domain::{CanonicalRelationEdgeV1, EdgeAuthorityV1, RelationEdgeKindV1, SourceSpan};

use crate::selector::GenerationIndex;
use crate::{Control, blood, native_error};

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
        match blood::checked(unsafe { blood::td_relations(kind) })? {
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
    adjacent: HashMap<Node, Vec<usize>>,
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
            adjacent: HashMap::new(),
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
        let near = match self.direction {
            Direction::Incoming => edge.target,
            Direction::Outgoing => edge.source,
        };
        self.adjacent.entry(near).or_default().push(id);
        self.edges.push(edge);
        id
    }

    pub(crate) fn edge(&self, id: usize) -> Edge<'a> {
        self.edges[id]
    }

    pub(crate) fn at(&self, node: Node) -> &[usize] {
        self.adjacent.get(&node).map_or(&[], Vec::as_slice)
    }

    // Source order depends only on supplied paths and bytes. Sealed order
    // follows occurrence digests and changes with the project identity.
    fn sort(&mut self, node: Node) {
        let Some(mut ids) = self.adjacent.remove(&node) else {
            return;
        };
        ids.sort_by(|&a, &b| self.order(a).cmp(&self.order(b)));
        self.adjacent.insert(node, ids);
    }

    fn order(&self, id: usize) -> impl Ord + use<'a> {
        let edge = self.edges[id];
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
            self.index.place(edge.source),
            span,
            self.index.declaration(edge.source),
            authority,
            self.index.place(edge.target),
            self.index.declaration(edge.target),
        )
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
        let mut cursor = Cursor {
            graph: self,
            control,
            follow: follow.relations()?,
            walk: Walk {
                visited: Vec::new(),
                edges: Vec::new(),
                truncated: false,
                via: HashMap::new(),
            },
            error: None,
        };
        // SAFETY: callbacks are synchronous and serialized, the cursor stays
        // live for the entire call, and the immutable seeds never alias it.
        let state = blood::checked(unsafe {
            blood::td_walk(
                seeds.as_ptr(),
                seeds.len(),
                depth,
                budget as u64,
                stop.map_or(u64::MAX, Node::key),
                std::ptr::from_mut(&mut cursor) as u64,
                pull as *const () as u64,
                visit as *const () as u64,
            )
        })?;
        if let Some(error) = cursor.error {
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
            cursor = match self.direction {
                Direction::Incoming => self.edges[id].target,
                Direction::Outgoing => self.edges[id].source,
            };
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

struct Cursor<'g, 'a> {
    graph: &'g mut Graph<'a>,
    control: &'g Control,
    follow: Relations,
    walk: Walk,
    error: Option<napi::Error>,
}

unsafe extern "C" fn pull(
    context: u64,
    near: u64,
    position: u64,
    out: *mut u64,
    len: usize,
) -> u32 {
    // SAFETY: td_walk returns our cursor and a disjoint two-word Blood slice.
    let cursor = unsafe { &mut *(context as *mut Cursor<'_, '_>) };
    if len != 2 || out.is_null() {
        return 0;
    }
    if let Err(error) = cursor.control.checkpoint() {
        cursor.error = Some(error);
        return 0;
    }
    let node = Node::from_key(near);
    if position == 0 {
        cursor.graph.sort(node);
    }
    let Some(&id) = cursor.graph.at(node).get(position as usize) else {
        return 1;
    };
    let edge = cursor.graph.edge(id);
    if !cursor.follow.admits(&edge) {
        return 2;
    }
    cursor.walk.edges.push(id);
    let far = match cursor.graph.direction {
        Direction::Incoming => edge.source,
        Direction::Outgoing => edge.target,
    };
    // SAFETY: length checked above. Blood does not alias mutable slices.
    unsafe {
        out.cast::<[u64; 2]>().write([far.key(), id as u64]);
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
