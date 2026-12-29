//! The one breadth-first walk over a sealed generation.
//!
//! File impact and every project-code operation follow edges through this
//! module, so they agree on which evidence is verified and in what order it
//! is visited. Blood selects, stores, orders and walks the graph. This side
//! names the view to open and hydrates the evidence IDs a walk returns.

mod bridge;

use napi::Result;
use tracedecay_domain::CanonicalRelationEdgeV1;

use crate::selector::GenerationIndex;
use crate::{Control, blood, native_error};
use bridge::{
    Checkpoint, Cursor, GraphState, GraphView, ImportSource, Query, Route, Visit, WalkInput,
};

// Blood's graph arrays use 64-bit words on every supported native target.
const _: () = assert!(usize::BITS == u64::BITS);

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

pub(crate) struct Graph<'a> {
    index: &'a GenerationIndex,
    pairs: &'a [u64],
    state: GraphState,
}

// Blood owns both slices. Their borrow ends before the query callback returns.
pub(crate) struct Rows<'g, 'a> {
    pub(crate) graph: &'g Graph<'a>,
    base: u64,
    offsets: &'g [usize],
    ids: &'g mut [usize],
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

impl<'a> Report<'a> {
    // The report code, its one scalar argument and the attribution bitmap.
    fn encode(self) -> (u32, u64, &'a [u64]) {
        match self {
            Self::Edges => (0, 0, &[]),
            Self::Reached { accounting, total } => (1 + u32::from(accounting), total as u64, &[]),
            Self::Tests(bits) => (3, 0, bits),
            Self::To(node) => (4, node.key(), &[]),
            Self::Impact(bits) => (5, 0, bits),
            Self::Dependencies => (6, 0, &[]),
        }
    }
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
        let mut state = GraphState::default();
        // SAFETY: all inputs belong to the borrowed generation. The state owns
        // whatever Blood stored in it, including after a trap.
        let status = blood::checked(unsafe {
            bridge::td_open_graph(
                &view,
                pairs.as_ptr(),
                pairs.len(),
                classes.as_ptr(),
                classes.len(),
                anchors.as_ptr(),
                anchors.len(),
                control as *const Control as u64,
                blood::check_control as *const () as u64,
                &mut state,
            )
        })?;
        match status {
            1 => Ok(Self {
                index,
                pairs,
                state,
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

    fn len(&self) -> usize {
        self.state.selected().len() + self.state.imports().len()
    }

    pub(crate) fn join_imports(
        &mut self,
        mut rows: impl Iterator<Item = Result<ImportFact>>,
        modules: bool,
        control: &Control,
    ) -> Result<()> {
        let (_, _, anchors) = self.index.graph_inputs();
        let mut source = ImportSource {
            rows: &mut rows,
            error: None,
        };
        // SAFETY: source and state are exclusive. The state adopts the table
        // before checking cancellation so that unwinding always releases it.
        let status = blood::checked(unsafe {
            bridge::td_attach_imports(
                &mut self.state,
                self.index.sealed.imports().len(),
                &mut source as *mut ImportSource<'_> as u64,
                bridge::fill_imports as *const () as u64,
                anchors.as_ptr(),
                anchors.len(),
                modules,
                control as *const Control as u64,
                blood::check_control as *const () as u64,
            )
        })?;
        if let Some(error) = source.error {
            return Err(error);
        }
        control.checkpoint()?;
        match status {
            1 => Ok(()),
            2 => Err(native_error("cannot allocate import projection")),
            3 => Err(native_error("duplicate import projection")),
            _ => Err(native_error("invalid import projection")),
        }
    }

    // Membership follows all walk evidence and never consumes a visit.
    pub(crate) fn membership(&self) -> Option<usize> {
        (self.state.member_source != 0).then(|| self.len())
    }

    /// Borrow the sealed row behind an evidence ID that Blood returned.
    pub(crate) fn edge(&self, id: usize) -> Edge<'a> {
        if Some(id) == self.membership() {
            return Edge {
                source: Node::from_key(self.state.member_source),
                target: Node::from_key(self.state.member_target),
                evidence: Evidence::Membership,
            };
        }
        let selected = self.state.selected();
        if id >= selected.len() {
            let link = &self.state.imports()[id - selected.len()];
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
        let ordinal = selected[id] as usize;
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
            checkpoint: Checkpoint::new(control),
            run: Some(run),
            result: None,
        };
        let (selected, imports) = (self.state.selected(), self.state.imports());
        // SAFETY: Blood calls these callbacks serially, within this stack frame.
        // The closure's result cannot borrow the temporary adjacency slices.
        let status = blood::checked(unsafe {
            bridge::td_graph_query(
                &self.state,
                self.pairs.as_ptr(),
                self.pairs.len(),
                selected.as_ptr(),
                selected.len(),
                imports.as_ptr(),
                imports.len(),
                std::ptr::from_mut(&mut query) as u64,
                bridge::check_build::<F, T> as *const () as u64,
                bridge::run_query::<F, T> as *const () as u64,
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
        let mut seeds = seeds.into_iter();
        let graph = self.graph;
        let (report, argument, tests) = report.encode();
        let input = WalkInput {
            report,
            depth,
            budget,
            seeds: seeds.len(),
            argument,
        };
        let mut result = None;
        let mut run = Some(run);
        let mut cursor = Cursor {
            graph,
            checkpoint: Checkpoint::new(control),
            seeds: &mut seeds,
            complete: &mut |walk| {
                let consume = run
                    .take()
                    .ok_or_else(|| native_error("duplicate graph completion"))?;
                result = Some(consume(walk)?);
                Ok(())
            },
        };
        let (_, _, anchors) = graph.index.graph_inputs();
        let (selected, imports) = (graph.state.selected(), graph.state.imports());
        // SAFETY: the ID permutation is disjoint from the immutable evidence.
        // Only the synchronous completion callback borrows the walk output.
        let state = blood::checked(unsafe {
            bridge::td_walk(
                &input,
                &graph.state,
                tests.as_ptr(),
                tests.len(),
                self.base,
                self.offsets.as_ptr(),
                self.offsets.len(),
                self.ids.as_mut_ptr(),
                self.ids.len(),
                graph.pairs.as_ptr(),
                graph.pairs.len(),
                selected.as_ptr(),
                selected.len(),
                imports.as_ptr(),
                imports.len(),
                anchors.as_ptr(),
                anchors.len(),
                std::ptr::from_mut(&mut cursor) as u64,
                bridge::fill_seeds as *const () as u64,
                bridge::describe as *const () as u64,
                bridge::compare_names as *const () as u64,
                bridge::check_walk as *const () as u64,
                bridge::finish as *const () as u64,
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
