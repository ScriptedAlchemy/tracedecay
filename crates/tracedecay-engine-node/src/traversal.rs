//! The one breadth-first walk over a sealed generation.
//!
//! Every project-code operation follows edges through this module, so they
//! agree on which evidence is verified and in what order it is visited.
//! Blood selects, stores, orders and walks the graph. This side names the
//! view to open and hydrates the evidence IDs that Blood asks about.

mod bridge;

use napi::Result;
use tracedecay_domain::CanonicalRelationEdgeV1;

use crate::selector::{GenerationIndex, SelectionHost};
use crate::{Control, blood, native_error};
use bridge::{
    Checkpoint, Cursor, GraphState, GraphView, ImportSource, Query, ReachCursor, SelectionWalk,
    Visit, WalkInput,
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

/// What a selection takes from a walk that starts at one symbol.
#[derive(Clone, Copy)]
pub(crate) enum Report<'a> {
    Edges,
    Dependencies,
    To(Node),
    /// Every attributed test reached and, when asked, the direct callers.
    Tests {
        attributed: &'a [u64],
        direct: bool,
    },
}

/// Which visits a reach report returns. `total` counts the seeds before any
/// limit shortened their list.
#[derive(Clone, Copy)]
pub(crate) struct Reach {
    pub accounting: bool,
    pub total: usize,
}

/// The visits are valid only inside the synchronous completion callback.
pub(crate) struct Walk<'w> {
    pub truncated: bool,
    visits: &'w [Visit],
}

impl Walk<'_> {
    pub(crate) fn visited(&self) -> impl ExactSizeIterator<Item = (Node, u32)> + '_ {
        self.visits
            .iter()
            .map(|row| (Node::from_key(row.key), row.hops as u32))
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
            anchored: true,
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
                self.state.incoming,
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

    /// Visit nodes breadth first and lend the visits to `run`.
    pub(crate) fn with_walk<I, T>(
        &mut self,
        seeds: I,
        depth: u32,
        budget: usize,
        reach: Reach,
        control: &Control,
        run: impl FnOnce(Walk<'_>) -> Result<T>,
    ) -> Result<T>
    where
        I: IntoIterator<Item = Node>,
        I::IntoIter: ExactSizeIterator,
    {
        let mut seeds = seeds.into_iter();
        let graph = self.graph;
        let input = WalkInput {
            report: 1 + u32::from(reach.accounting),
            depth,
            budget,
            seeds: seeds.len(),
            argument: reach.total as u64,
            incoming: graph.state.incoming,
            dependencies: graph.state.dependencies,
        };
        let mut result = None;
        let mut run = Some(run);
        let mut lent = ReachCursor {
            cursor: Cursor {
                graph,
                checkpoint: Checkpoint::new(control),
            },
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
                std::ptr::from_mut(&mut lent) as u64,
                bridge::fill_seeds as *const () as u64,
                bridge::describe as *const () as u64,
                bridge::titles as *const () as u64,
                bridge::check_walk as *const () as u64,
                bridge::finish as *const () as u64,
            )
        })?;
        if let Some(error) = lent.cursor.checkpoint.error {
            return Err(error);
        }
        result
            .filter(|_| state == 1)
            .ok_or_else(|| native_error("Blood graph walk failed"))
    }

    /// Walk from one symbol and let Blood admit the report into `storage`. A
    /// predecessor is kept only for the first visit, so routes are shortest
    /// within the visit budget. Returns Blood's status. The host keeps any
    /// failure of its own.
    pub(crate) fn select(
        &mut self,
        host: &SelectionHost,
        seed: usize,
        budget: usize,
        report: Report<'_>,
        control: &Control,
        storage: &mut [u64],
    ) -> Result<u32> {
        let graph = self.graph;
        // Codes 1 and 2 belong to reach reports.
        let (report, argument, tests, direct): (_, _, &[u64], _) = match report {
            Report::Edges => (0, 0, &[], false),
            Report::Tests { attributed, direct } => (3, 0, attributed, direct),
            Report::To(node) => (4, node.key(), &[], false),
            Report::Dependencies => (6, 0, &[], false),
        };
        let step = SelectionWalk {
            seed,
            argument,
            budget,
            report,
            direct,
            incoming: graph.state.incoming,
            dependencies: graph.state.dependencies,
        };
        let mut cursor = Cursor {
            graph,
            checkpoint: Checkpoint::new(control),
        };
        let (_, _, anchors) = graph.index.graph_inputs();
        let (selected, imports) = (graph.state.selected(), graph.state.imports());
        // SAFETY: the ID permutation and the result storage are disjoint from
        // each other and from the immutable evidence. Every callback is serial
        // and ends with this call.
        let status = blood::checked(unsafe {
            bridge::td_selection_report(
                host,
                &step,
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
                bridge::describe as *const () as u64,
                bridge::titles as *const () as u64,
                bridge::check_walk as *const () as u64,
                storage.as_mut_ptr(),
                storage.len(),
            )
        })?;
        match cursor.checkpoint.error {
            Some(error) => Err(error),
            None => Ok(status),
        }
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
