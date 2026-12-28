//! The one breadth-first walk over a sealed generation.
//!
//! File impact and every project-code operation follow edges through this
//! module, so they agree on which evidence is verified and in what order it
//! is visited.

use std::collections::HashMap;

use napi::Result;
use tracedecay_domain::{CanonicalRelationEdgeV1, EdgeAuthorityV1, RelationEdgeKindV1, SourceSpan};

use crate::Control;
use crate::selector::GenerationIndex;

#[cfg(blood_probe)]
mod probe;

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
    // A heuristic, observed or unsupported edge never carries a walk. The
    // shared reader labels heuristic candidates separately for display.
    fn admits_relation(self, edge: &CanonicalRelationEdgeV1) -> bool {
        matches!(
            edge.authority,
            EdgeAuthorityV1::SyntaxExact
                | EdgeAuthorityV1::NameResolved
                | EdgeAuthorityV1::CompilerOrLspResolved
        ) && match self {
            Self::Calls => edge.kind == RelationEdgeKindV1::Calls,
            Self::Dependencies => !matches!(
                edge.kind,
                RelationEdgeKindV1::Contains | RelationEdgeKindV1::Annotates
            ),
            // An attribute on a declaration is part of it, not a use of it.
            Self::Everything => edge.kind != RelationEdgeKindV1::Annotates,
        }
    }

    fn admits(self, edge: &Edge<'_>) -> bool {
        match edge.evidence {
            Evidence::Relation(row) => self.admits_relation(row),
            Evidence::Import { .. } | Evidence::Membership => self != Self::Calls,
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
    #[cfg(blood_probe)]
    compact: Option<(Follow, probe::Layout)>,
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
            #[cfg(blood_probe)]
            compact: None,
        };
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
        #[cfg(blood_probe)]
        {
            self.compact = None;
        }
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
        #[cfg(blood_probe)]
        return probe::compare(
            self,
            seeds.into_iter().collect(),
            follow,
            depth,
            budget,
            stop,
            control,
        );
        #[cfg(not(blood_probe))]
        self.native(seeds, follow, depth, budget, stop, control)
    }

    fn native(
        &mut self,
        seeds: impl IntoIterator<Item = Node>,
        follow: Follow,
        depth: u32,
        budget: usize,
        stop: Option<Node>,
        control: &Control,
    ) -> Result<Walk> {
        let mut walk = Walk {
            visited: Vec::new(),
            edges: Vec::new(),
            truncated: false,
            via: HashMap::new(),
        };
        for seed in seeds {
            if walk.via.insert(seed, None).is_none() {
                walk.visited.push(seed);
            }
        }
        let mut frontier = 0..walk.visited.len();
        for _ in 0..depth {
            if frontier.is_empty() || stop.is_some_and(|node| walk.reached(node)) {
                break;
            }
            let end = frontier.end;
            for position in frontier {
                control.checkpoint()?;
                let near = walk.visited[position];
                self.sort(near);
                for &id in self.at(near) {
                    control.checkpoint()?;
                    let edge = &self.edges[id];
                    if !follow.admits(edge) {
                        continue;
                    }
                    walk.edges.push(id);
                    let far = match self.direction {
                        Direction::Incoming => edge.source,
                        Direction::Outgoing => edge.target,
                    };
                    if walk.reached(far) {
                        continue;
                    }
                    if walk.visited.len() >= budget {
                        walk.truncated = true;
                        return Ok(walk);
                    }
                    walk.via.insert(far, Some(id));
                    walk.visited.push(far);
                    if stop == Some(far) {
                        return Ok(walk);
                    }
                }
            }
            frontier = end..walk.visited.len();
        }
        Ok(walk)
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
